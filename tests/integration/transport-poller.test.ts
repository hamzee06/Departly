import { readFileSync } from "node:fs";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { registerUser } from "../../src/modules/auth/auth";
import { closeAppPool } from "../../src/db/pool";
import { getTransportStatus, listTransportLines, pollTransport, STALE_AFTER_MS } from "../../src/modules/transport/poller";
import { parseLineStatuses } from "../../src/modules/transport/tfl";
import { TransportError, type LineStatus, type StatusSnapshot, type TransportAdapter } from "../../src/modules/transport/types";
import { withTenant } from "../../src/modules/tenancy/withTenant";

const run = Date.now();
const PW = "correct horse battery staple";
let owner: pg.Client;
let user: string;

const realLines = parseLineStatuses(JSON.parse(readFileSync("tests/fixtures/tfl-line-status.json", "utf8")), new Date()).lines;

/** A controllable adapter built from the REAL recorded TfL response, on an isolated provider id. */
function fake(provider: string) {
  let lines: LineStatus[] = realLines.map((l) => ({ ...l, provider, statuses: l.statuses.map((s) => ({ ...s })) }));
  let fail: TransportError | null = null;
  const adapter: TransportAdapter = {
    id: provider, displayName: "Test", attribution: "test",
    async fetchLineStatuses(): Promise<StatusSnapshot> {
      if (fail) throw fail;
      return { provider, fetchedAt: new Date(), lines: lines.map((l) => ({ ...l })) };
    },
    async listLines() { return lines.map((l) => ({ lineId: l.lineId, name: l.name, mode: l.mode })); },
  };
  return {
    adapter,
    setLines: (fn: (l: LineStatus[]) => LineStatus[]) => { lines = fn(lines); },
    failWith: (e: TransportError | null) => { fail = e; },
    lineWith: (cat: string) => lines.find((l) => l.statuses.some((s) => s.category === cat))!,
    good: () => lines.find((l) => l.statuses.every((s) => s.category === "good"))!,
  };
}
const incidents = async (p: string, open = true) =>
  (await owner.query(`SELECT * FROM transport_incidents WHERE provider=$1 ${open ? "AND resolved_at IS NULL" : ""} ORDER BY line_id`, [p])).rows;
const setCat = (l: LineStatus, rawSeverity: number, category: LineStatus["statuses"][number]["category"], description: string) =>
  ({ ...l, statuses: [{ ...l.statuses[0]!, rawSeverity, category, description }] });

beforeAll(async () => {
  owner = new pg.Client({ connectionString: process.env.DATABASE_OWNER_URL });
  await owner.connect();
  user = (await registerUser({ email: `poll-user-${run}@example.test`, password: PW, fullName: "Poll User" })).userId;
});
afterAll(async () => {
  await owner.end();
  await closeAppPool();
});

describe("poller: opening incidents from a real TfL snapshot", () => {
  const P = `t-open-${run}`;
  const f = fake(P);

  it("stores lines and ONLY disruptions as incidents; records the run", async () => {
    const r = await pollTransport(f.adapter, new Date());
    expect(r.ok).toBe(true);
    expect(r.linesSeen).toBe(20);
    // distinct (line, severity) pairs: a line can carry two disruption statuses at once
    const disrupted = new Set(realLines.flatMap((l) => l.statuses.filter((s) => ["minor", "severe", "part_suspended"].includes(s.category)).map((s) => `${l.lineId}|${s.rawSeverity}`))).size;
    expect(disrupted).toBe(7);
    const open = await incidents(P);
    expect(open).toHaveLength(disrupted);
    expect(open.every((i) => !["good", "info", "unknown"].includes(i.category))).toBe(true);
    expect(r.events.filter((e) => e.type === "opened")).toHaveLength(disrupted);
    expect(r.events.filter((e) => e.type === "opened" && e.alertable).length).toBe(open.filter((i) => ["severe", "part_suspended"].includes(i.category)).length); // minor is not pushed
    expect((await owner.query("SELECT count(*)::int n FROM transport_lines WHERE provider=$1", [P])).rows[0].n).toBe(20);
    expect((await owner.query("SELECT ok, lines_seen FROM transport_poll_runs WHERE provider=$1", [P])).rows).toEqual([{ ok: true, lines_seen: 20 }]);
  });

  it("is idempotent: polling the same data again changes nothing and emits no events", async () => {
    const before = (await incidents(P)).length;
    const r = await pollTransport(f.adapter, new Date());
    expect(r.events).toEqual([]);
    expect((await incidents(P)).length).toBe(before);
  });

  it("a changed reason on the same severity is an UPDATE, not a new incident", async () => {
    const target = f.lineWith("severe");
    f.setLines((ls) => ls.map((l) => (l.lineId === target.lineId ? { ...l, statuses: l.statuses.map((s) => (s.category === "severe" ? { ...s, reason: "Updated reason: signal failure at Stratford." } : s)) } : l)));
    const before = (await incidents(P)).length;
    const r = await pollTransport(f.adapter, new Date());
    expect(r.events.map((e) => e.type)).toEqual(["updated"]);
    expect((await incidents(P)).length).toBe(before);
    expect((await incidents(P)).find((i) => i.line_id === target.lineId && i.category === "severe").reason).toMatch(/signal failure/);
  });

  it("a severity change is a NEW incident (a meaningful change that may alert again)", async () => {
    const g = f.good();
    f.setLines((ls) => ls.map((l) => (l.lineId === g.lineId ? setCat(l, 2, "suspended", "Suspended") : l)));
    const r = await pollTransport(f.adapter, new Date());
    const ev = r.events.find((e) => e.lineId === g.lineId)!;
    expect(ev).toMatchObject({ type: "opened", category: "suspended", alertable: true });
    f.setLines((ls) => ls.map((l) => (l.lineId === g.lineId ? setCat(l, 6, "severe", "Severe Delays") : l)));
    await pollTransport(f.adapter, new Date()); // escalation de-escalated: severe opens, suspended is missing once
    const r2 = await pollTransport(f.adapter, new Date()); // second absence: suspended resolves
    expect(r2.events.find((e) => e.lineId === g.lineId)).toMatchObject({ type: "resolved", category: "suspended" });
    expect((await incidents(P)).filter((i) => i.line_id === g.lineId).map((i) => i.category)).toEqual(["severe"]);
  });
});

describe("poller: resolution is conservative", () => {
  const P = `t-res-${run}`;
  const f = fake(P);
  let lineId: string;

  it("resolves only after TWO consecutive successful polls without the incident", async () => {
    await pollTransport(f.adapter, new Date());
    lineId = f.lineWith("severe").lineId;
    f.setLines((ls) => ls.map((l) => (l.lineId === lineId ? setCat(l, 10, "good", "Good Service") : l)));
    const r1 = await pollTransport(f.adapter, new Date());
    expect(r1.events.filter((e) => e.lineId === lineId)).toEqual([]);
    expect((await incidents(P)).some((i) => i.line_id === lineId)).toBe(true);
    const r2 = await pollTransport(f.adapter, new Date());
    expect(r2.events.find((e) => e.lineId === lineId)?.type).toBe("resolved");
    expect((await incidents(P)).some((i) => i.line_id === lineId)).toBe(false);
    expect((await incidents(P, false)).find((i) => i.line_id === lineId).resolved_at).not.toBeNull(); // history is kept
  });

  it("flapping (gone for one poll, back the next) does NOT create a duplicate incident or event", async () => {
    const g = f.lineWith("part_suspended");
    const original = g.statuses.map((s) => ({ ...s }));
    f.setLines((ls) => ls.map((l) => (l.lineId === g.lineId ? { ...l, statuses: [{ ...original[0]!, rawSeverity: 10, category: "good" as const, description: "Good Service" }] } : l)));
    await pollTransport(f.adapter, new Date());
    f.setLines((ls) => ls.map((l) => (l.lineId === g.lineId ? { ...l, statuses: original } : l)));
    const r = await pollTransport(f.adapter, new Date());
    expect(r.events.filter((e) => e.lineId === g.lineId)).toEqual([]);
    const rows = (await incidents(P, false)).filter((i) => i.line_id === g.lineId && i.raw_severity === original[0]!.rawSeverity);
    expect(rows).toHaveLength(1);
    expect(rows[0].missing_polls).toBe(0);
  });

  it("a FAILED poll never resolves or changes anything, and is recorded", async () => {
    const before = await incidents(P);
    f.failWith(new TransportError("unavailable", "down"));
    const r = await pollTransport(f.adapter, new Date());
    expect(r).toMatchObject({ ok: false, errorCode: "unavailable", events: [] });
    f.failWith(new TransportError("rate_limited", "slow"));
    expect((await pollTransport(f.adapter, new Date())).errorCode).toBe("rate_limited");
    expect(await incidents(P)).toEqual(before);
    f.failWith(null);
  });

  it("lines missing from a (partial) snapshot are left untouched", async () => {
    const before = (await incidents(P)).length;
    expect(before).toBeGreaterThan(0);
    const keep = f.good();
    f.setLines(() => [keep]); // snapshot now contains one line only
    for (let i = 0; i < 3; i++) await pollTransport(f.adapter, new Date());
    expect((await incidents(P)).length).toBe(before); // nothing resolved by absence of the OTHER lines
  });
});

describe("poller: concurrency and permissions", () => {
  it("simultaneous pollers create each incident exactly once", async () => {
    const P = `t-conc-${run}`;
    const f = fake(P);
    const results = await Promise.all([1, 2, 3, 4].map(() => pollTransport(f.adapter, new Date())));
    expect(results.every((r) => r.ok)).toBe(true);
    const open = await incidents(P);
    expect(new Set(open.map((i) => i.fingerprint)).size).toBe(open.length);
    expect(results.flatMap((r) => r.events.filter((e) => e.type === "opened")).length).toBe(open.length); // alerts would fire once each
  });

  it("ordinary users can READ transport data but cannot write it (only the system context can)", async () => {
    const P = `t-perm-${run}`;
    await pollTransport(fake(P).adapter, new Date());
    await withTenant({ userId: user, organisationId: null }, async (tx) => {
      expect((await tx.query("SELECT 1 FROM transport_incidents WHERE provider=$1", [P])).rowCount).toBeGreaterThan(0);
    });
    await expect(withTenant({ userId: user, organisationId: null }, (tx) =>
      tx.query("INSERT INTO transport_incidents (provider,line_id,fingerprint,raw_severity,category,description,first_seen_at,last_seen_at) VALUES ('x','y','z',6,'severe','fake',now(),now())"))).rejects.toThrow(/row-level security/);
    await withTenant({ userId: user, organisationId: null }, async (tx) => {
      expect((await tx.query("UPDATE transport_incidents SET resolved_at = now() WHERE provider=$1", [P])).rowCount).toBe(0);
    });
    await expect(withTenant({ userId: user, organisationId: null }, (tx) => tx.query("DELETE FROM transport_incidents"))).rejects.toThrow(/permission denied/);
  });
});

describe("status for dashboards: freshness is honest", () => {
  const P = `t-fresh-${run}`;
  const f = fake(P);

  it("unavailable before any successful poll", async () => {
    const s = await getTransportStatus(P, user);
    expect(s).toMatchObject({ freshness: "unavailable", lastSuccessAt: null, incidents: [] });
  });
  it("fresh after a poll, stale after 15 minutes, and surfaces the latest failure", async () => {
    await pollTransport(f.adapter, new Date());
    const s = await getTransportStatus(P, user);
    expect(s.freshness).toBe("fresh");
    expect(s.incidents.length).toBeGreaterThan(0);
    expect(s.incidents[0]).toMatchObject({ lineName: expect.any(String), mode: expect.any(String) });
    expect((await getTransportStatus(P, user, new Date(Date.now() + STALE_AFTER_MS + 60_000))).freshness).toBe("stale");
    f.failWith(new TransportError("unavailable", "down"));
    await pollTransport(f.adapter, new Date());
    const failed = await getTransportStatus(P, user);
    expect(failed.lastError?.code).toBe("unavailable");
    expect(failed.freshness).toBe("fresh"); // last SUCCESS was moments ago; the failure is reported alongside
  });
  it("lists known lines for the line picker", async () => {
    const lines = await listTransportLines(P, user);
    expect(lines).toHaveLength(20);
    expect(lines.some((l) => l.lineId === "elizabeth" || l.name.includes("Elizabeth"))).toBe(true);
  });
});

describe("QA DEF-013: a line with no usable status never resolves its incidents", () => {
  const P = `t-qa13-${run}`;
  const f = fake(P);

  it("empty or unrecognised status lists mean 'unknown', not 'good': incidents stay open however many polls pass", async () => {
    await pollTransport(f.adapter, new Date());
    const sev = f.lineWith("severe");
    const before = (await incidents(P)).filter((i) => i.line_id === sev.lineId).length;
    expect(before).toBeGreaterThan(0);
    f.setLines((ls) => ls.map((l) => (l.lineId === sev.lineId ? { ...l, statuses: [] } : l)));
    for (let i = 0; i < 4; i++) await pollTransport(f.adapter, new Date());
    expect((await incidents(P)).filter((i) => i.line_id === sev.lineId)).toHaveLength(before);
    f.setLines((ls) => ls.map((l) => (l.lineId === sev.lineId ? { ...l, statuses: [{ ...sev.statuses[0]!, rawSeverity: 999, category: "unknown" as const, description: "?" }] } : l)));
    for (let i = 0; i < 4; i++) await pollTransport(f.adapter, new Date());
    expect((await incidents(P)).filter((i) => i.line_id === sev.lineId)).toHaveLength(before);
    // a CLEAR "good service" does resolve it (after two polls), so the guard is not just disabling resolution
    f.setLines((ls) => ls.map((l) => (l.lineId === sev.lineId ? { ...l, statuses: [{ ...sev.statuses[0]!, rawSeverity: 10, category: "good" as const, description: "Good Service" }] } : l)));
    await pollTransport(f.adapter, new Date());
    await pollTransport(f.adapter, new Date());
    expect((await incidents(P)).filter((i) => i.line_id === sev.lineId)).toHaveLength(0);
  });
});
