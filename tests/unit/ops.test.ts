import { afterEach, describe, expect, it, vi } from "vitest";
import { log, redact, reportError } from "../../src/modules/ops/logger";
import { buildCsp } from "../../src/proxy";

describe("log redaction", () => {
  it("hides secrets by key name at any depth, and truncates long strings", () => {
    const out = redact({ ok: 1, password: "p", nested: { apiKey: "k", Authorization: "Bearer x", token: "t", cookie: "c", home_address: "7 Lane", fine: "yes" }, list: [{ secret: "s" }], long: "x".repeat(500) }) as Record<string, unknown>;
    const s = JSON.stringify(out);
    for (const bad of ["Bearer x", "7 Lane", '"p"', '"k"', '"t"', '"s"']) expect(s).not.toContain(bad);
    expect(s).toContain("[redacted]");
    expect((out.nested as Record<string, string>).fine).toBe("yes");
    expect((out.long as string).length).toBeLessThan(310);
  });
});

describe("error reporting", () => {
  afterEach(() => { vi.restoreAllMocks(); delete process.env.ERROR_WEBHOOK_URL; });
  it("logs without a sink configured, never throws, and strips query strings", async () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    await expect(reportError(new Error("boom"), { where: "t", path: "/app/x?token=secret" })).resolves.toBeUndefined();
    const line = String(spy.mock.calls[0]?.[0]);
    expect(line).toContain('"path":"/app/x"');
    expect(line).not.toContain("secret");
    await expect(reportError("a string", { where: "t" })).resolves.toBeUndefined();
  });
  it("forwards to an https sink once per minute per distinct error, and survives sink failure", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    process.env.ERROR_WEBHOOK_URL = "https://errors.example.test/in";
    const f = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("sink down"));
    const t = Date.now();
    await reportError(new Error("same"), { where: "dup" }, t);
    await reportError(new Error("same"), { where: "dup" }, t + 1000);
    await reportError(new Error("other"), { where: "dup" }, t + 2000);
    expect(f).toHaveBeenCalledTimes(2);
    const body = JSON.parse((f.mock.calls[0]![1] as RequestInit).body as string);
    expect(Object.keys(body).sort()).toEqual(["app", "at", "env", "message", "stack", "where"]);
    process.env.ERROR_WEBHOOK_URL = "http://insecure.example.test";
    f.mockClear();
    await reportError(new Error("x2"), { where: "w" }, t + 5000);
    expect(f).not.toHaveBeenCalled();                      // plain http sinks are refused
  });
  it("log() writes one JSON line", () => {
    const s = vi.spyOn(console, "log").mockImplementation(() => {});
    log("info", "hello", { password: "p", n: 1 });
    const o = JSON.parse(String(s.mock.calls[0]![0]));
    expect(o).toMatchObject({ level: "info", msg: "hello", n: 1, password: "[redacted]" });
    vi.restoreAllMocks();
  });
});

describe("content security policy", () => {
  it("production: nonce scripts only, no unsafe-inline/eval for scripts or style elements, no framing, no plugins", () => {
    const csp = buildCsp("abc123", false);
    expect(csp).toContain("script-src 'self' 'nonce-abc123'");
    expect(csp).not.toMatch(/script-src[^;]*(unsafe-(inline|eval)|strict-dynamic)/);
    expect(csp).not.toMatch(/style-src 'self'[^;]*unsafe-inline/);
    expect(csp).toContain("style-src-attr 'unsafe-inline'");
    for (const d of ["object-src 'none'", "frame-ancestors 'none'", "base-uri 'self'", "form-action 'self'", "upgrade-insecure-requests", "default-src 'self'"]) expect(csp).toContain(d);
  });
  it("development only adds what hot reload needs", () => {
    const csp = buildCsp("n", true);
    expect(csp).toContain("'unsafe-eval'");
    expect(csp).not.toContain("upgrade-insecure-requests");
  });
});
