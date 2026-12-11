// Transport poller: turns provider snapshots into a durable incident history.
// Rules that keep the data honest:
//  * A FAILED poll changes nothing (we never infer "resolved" from missing data).
//  * An incident is resolved only after it is absent from TWO consecutive successful polls (provider flapping must not
//    produce resolve + reopen pairs, which would cause duplicate alerts).
//  * Lines missing from a snapshot are left untouched (partial responses do not resolve anything).
//  * Only disruptions are stored as incidents (not "good" or info-only statuses).
//  * Fingerprint = provider|line|severity: a severity change is a NEW incident (a meaningful change); a reason-text
//    update on the same severity is just an update.
// Network I/O happens before the DB transaction; a Postgres advisory lock serialises concurrent pollers.
import { SYSTEM_USER_ID } from "../audit/audit";
import { withTenant } from "../tenancy/withTenant";
import { isAlertable, isDisruption } from "./severity";
import { TransportError, type SeverityCategory, type StatusSnapshot, type TransportAdapter } from "./types";

const RESOLVE_AFTER_MISSED_POLLS = 2;
export const STALE_AFTER_MS = 15 * 60_000;

export interface IncidentEvent {
  type: "opened" | "resolved" | "updated";
  provider: string;
  lineId: string;
  lineName: string;
  incidentId: string;
  fingerprint: string;
  category: SeverityCategory;
  description: string;
  reason: string | null;
  alertable: boolean;
}

export interface PollResult {
  ok: boolean;
  errorCode?: string;
  linesSeen: number;
  events: IncidentEvent[];
}

const sys = { userId: SYSTEM_USER_ID, organisationId: null, orgRole: "system" as const };

export async function pollTransport(adapter: TransportAdapter, now: Date = new Date()): Promise<PollResult> {
  const started = new Date();
  let snap: StatusSnapshot;
  try {
    snap = await adapter.fetchLineStatuses();
  } catch (e) {
    const code = e instanceof TransportError ? e.code : "unavailable";
    await withTenant(sys, (tx) =>
      tx.query("INSERT INTO transport_poll_runs (provider, started_at, finished_at, ok, error_code) VALUES ($1,$2,$3,false,$4)", [adapter.id, started, new Date(), code]),
    );
    return { ok: false, errorCode: code, linesSeen: 0, events: [] };
  }

  return withTenant(sys, async (tx) => {
    await tx.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`transport_poll:${adapter.id}`]);
    const events: IncidentEvent[] = [];
    // A line only counts as 'seen' if the provider gave at least one USABLE status for it. A line with an empty or
    // unrecognised status list is unknown, not good, so its incidents must not be resolved by it (QA DEF-013).
    const seenLineIds = new Set(snap.lines.filter((l) => l.statuses.some((s) => s.category !== "unknown")).map((l) => l.lineId));

    for (const l of snap.lines) {
      await tx.query(
        `INSERT INTO transport_lines (provider, line_id, name, mode, last_seen_at) VALUES ($1,$2,$3,$4,$5)
         ON CONFLICT (provider, line_id) DO UPDATE SET name = EXCLUDED.name, mode = EXCLUDED.mode, last_seen_at = EXCLUDED.last_seen_at`,
        [l.provider, l.lineId, l.name, l.mode, now],
      );
    }

    const open = (await tx.query("SELECT * FROM transport_incidents WHERE provider=$1 AND resolved_at IS NULL FOR UPDATE", [adapter.id])).rows;
    const openByFp = new Map<string, (typeof open)[number]>(open.map((r) => [r.fingerprint as string, r]));
    const current = new Set<string>();
    let opened = 0, resolved = 0;

    for (const line of snap.lines) {
      for (const st of line.statuses) {
        if (!isDisruption(st.category)) continue;
        const fp = `${line.provider}|${line.lineId}|${st.rawSeverity}`;
        if (current.has(fp)) continue; // two entries with the same severity on one line = one incident
        current.add(fp);
        const base = { provider: line.provider, lineId: line.lineId, lineName: line.name, fingerprint: fp, category: st.category, description: st.description, reason: st.reason, alertable: isAlertable(st.category) };
        const existing = openByFp.get(fp);
        if (existing) {
          const changed = existing.reason !== st.reason || existing.description !== st.description;
          await tx.query("UPDATE transport_incidents SET last_seen_at=$2, missing_polls=0, reason=$3, description=$4 WHERE id=$1", [existing.id, now, st.reason, st.description]);
          if (changed) events.push({ type: "updated", incidentId: existing.id, ...base });
        } else {
          const r = await tx.query(
            `INSERT INTO transport_incidents (provider, line_id, fingerprint, raw_severity, category, description, reason, first_seen_at, last_seen_at)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$8) ON CONFLICT DO NOTHING RETURNING id`,
            [line.provider, line.lineId, fp, st.rawSeverity, st.category, st.description, st.reason, now],
          );
          if (r.rowCount) { opened++; events.push({ type: "opened", incidentId: r.rows[0].id, ...base }); }
        }
      }
    }

    const names = new Map(snap.lines.map((l) => [l.lineId, l.name]));
    for (const inc of open) {
      if (current.has(inc.fingerprint)) continue;
      if (!seenLineIds.has(inc.line_id)) continue; // line absent from the snapshot: unknown, leave untouched
      const missed = (inc.missing_polls as number) + 1;
      if (missed >= RESOLVE_AFTER_MISSED_POLLS) {
        await tx.query("UPDATE transport_incidents SET resolved_at=$2, missing_polls=$3 WHERE id=$1", [inc.id, now, missed]);
        resolved++;
        events.push({ type: "resolved", provider: inc.provider, lineId: inc.line_id, lineName: names.get(inc.line_id) ?? inc.line_id, incidentId: inc.id,
          fingerprint: inc.fingerprint, category: inc.category, description: inc.description, reason: inc.reason, alertable: isAlertable(inc.category) });
      } else {
        await tx.query("UPDATE transport_incidents SET missing_polls=$2 WHERE id=$1", [inc.id, missed]);
      }
    }

    await tx.query(
      "INSERT INTO transport_poll_runs (provider, started_at, finished_at, ok, lines_seen, opened, resolved) VALUES ($1,$2,$3,true,$4,$5,$6)",
      [adapter.id, started, new Date(), snap.lines.length, opened, resolved],
    );
    return { ok: true, linesSeen: snap.lines.length, events };
  });
}

// ---------------------------------------------------------------------------
// Read side (used by dashboards): what is wrong right now, and how fresh is that knowledge?
// ---------------------------------------------------------------------------
export type Freshness = "fresh" | "stale" | "unavailable";
export interface ActiveIncident {
  id: string; provider: string; lineId: string; lineName: string; mode: string;
  category: SeverityCategory; description: string; reason: string | null; firstSeenAt: Date;
}
export interface TransportStatus {
  provider: string;
  freshness: Freshness;
  lastSuccessAt: Date | null;
  lastError: { code: string; at: Date } | null;
  incidents: ActiveIncident[];
}

export async function getTransportStatus(provider: string, userId: string, now: Date = new Date()): Promise<TransportStatus> {
  return withTenant({ userId, organisationId: null }, async (tx) => {
    const ok = (await tx.query("SELECT finished_at FROM transport_poll_runs WHERE provider=$1 AND ok ORDER BY finished_at DESC LIMIT 1", [provider])).rows[0];
    const bad = (await tx.query("SELECT finished_at, error_code FROM transport_poll_runs WHERE provider=$1 AND NOT ok ORDER BY finished_at DESC LIMIT 1", [provider])).rows[0];
    const inc = (await tx.query(
      `SELECT i.id, i.provider, i.line_id, COALESCE(l.name, i.line_id) AS name, COALESCE(l.mode, 'unknown') AS mode, i.category, i.description, i.reason, i.first_seen_at
       FROM transport_incidents i LEFT JOIN transport_lines l ON l.provider = i.provider AND l.line_id = i.line_id
       WHERE i.provider=$1 AND i.resolved_at IS NULL ORDER BY l.name`, [provider])).rows;
    const last = ok?.finished_at as Date | undefined;
    const freshness: Freshness = !last ? "unavailable" : now.getTime() - last.getTime() > STALE_AFTER_MS ? "stale" : "fresh";
    return {
      provider, freshness, lastSuccessAt: last ?? null,
      lastError: bad && (!last || bad.finished_at > last) ? { code: bad.error_code, at: bad.finished_at } : null,
      incidents: inc.map((r) => ({ id: r.id, provider: r.provider, lineId: r.line_id, lineName: r.name, mode: r.mode, category: r.category, description: r.description, reason: r.reason, firstSeenAt: r.first_seen_at })),
    };
  });
}

export async function listTransportLines(provider: string, userId: string): Promise<{ lineId: string; name: string; mode: string }[]> {
  return withTenant({ userId, organisationId: null }, async (tx) =>
    (await tx.query("SELECT line_id, name, mode FROM transport_lines WHERE provider=$1 ORDER BY mode, name", [provider])).rows.map((r) => ({ lineId: r.line_id, name: r.name, mode: r.mode })),
  );
}
