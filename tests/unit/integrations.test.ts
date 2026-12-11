import { describe, expect, it } from "vitest";
import { decryptSecret, encryptSecret } from "../../src/modules/integrations/crypto";
import { diffRoster, normaliseRoster } from "../../src/modules/integrations/hr";
import { signPayload, verifySignature } from "../../src/modules/integrations/signing";
import { assertSafeWebhookUrl, isBlockedAddress } from "../../src/modules/integrations/urlGuard";
import { bearerFrom } from "../../src/modules/integrations/apiKeys";

describe("secret encryption", () => {
  it("round-trips and never repeats a ciphertext", () => {
    const a = encryptSecret("whsec_abc"), b = encryptSecret("whsec_abc");
    expect(a).not.toBe(b);
    expect(a).not.toContain("whsec_abc");
    expect(decryptSecret(a)).toBe("whsec_abc");
  });
  it("detects tampering", () => {
    const parts = encryptSecret("whsec_abc").split(".");
    parts[3] = Buffer.from("tampered!!!!").toString("base64url");
    expect(() => decryptSecret(parts.join("."))).toThrow();
    expect(() => decryptSecret("garbage")).toThrow();
  });
});

describe("webhook signatures", () => {
  const body = JSON.stringify({ id: "1", type: "member.joined" });
  const now = 1_800_000_000;
  it("verifies a good signature", () => expect(verifySignature("s", body, signPayload("s", body, now), now)).toBe(true));
  it("rejects a wrong secret, a changed body and malformed headers", () => {
    const h = signPayload("s", body, now);
    expect(verifySignature("other", body, h, now)).toBe(false);
    expect(verifySignature("s", body + " ", h, now)).toBe(false);
    for (const bad of [null, undefined, "", "t=1", "v1=abc", `t=${now},v1=zz`, `t=abc,v1=${"0".repeat(64)}`]) expect(verifySignature("s", body, bad as string, now)).toBe(false);
  });
  it("rejects replays outside the tolerance window (both directions)", () => {
    const h = signPayload("s", body, now);
    expect(verifySignature("s", body, h, now + 299)).toBe(true);
    expect(verifySignature("s", body, h, now + 301)).toBe(false);
    expect(verifySignature("s", body, h, now - 301)).toBe(false);
  });
});

describe("SSRF guard", () => {
  it.each(["127.0.0.1", "10.1.2.3", "172.16.0.1", "172.31.255.255", "192.168.1.1", "169.254.169.254", "100.64.0.1", "0.0.0.0", "224.0.0.1", "::1", "fe80::1", "fd00::1", "::ffff:127.0.0.1", "::ffff:10.0.0.1"])("blocks %s", (ip) => expect(isBlockedAddress(ip)).toBe(true));
  it.each(["8.8.8.8", "1.1.1.1", "172.32.0.1", "2606:4700:4700::1111"])("allows public %s", (ip) => expect(isBlockedAddress(ip)).toBe(false));
  it.each([
    "http://example.com/hook", "https://user:pw@example.com/", "https://localhost/hook", "https://127.0.0.1/x", "https://169.254.169.254/latest",
    "https://intranet/hook", "https://thing.internal/x", "https://printer.local/x", "https://[::1]/x", "ftp://example.com", "not a url", "https://example.com/#frag",
  ])("rejects %s", (u) => expect(() => assertSafeWebhookUrl(u)).toThrow());
  it("accepts an ordinary https URL", () => expect(assertSafeWebhookUrl("https://hr.example.com/hooks/leaveby?x=1").hostname).toBe("hr.example.com"));
});

describe("roster handling", () => {
  it("normalises emails and rejects bad input", () => {
    expect(normaliseRoster([{ email: " A@B.com ", department: " Ops " }])).toEqual([{ email: "a@b.com", department: "Ops" }]);
    expect(() => normaliseRoster([{ email: "nope" }])).toThrow(/Person 1/);
    expect(() => normaliseRoster("x")).toThrow();
    expect(() => normaliseRoster(new Array(5001).fill({ email: "a@b.com" }))).toThrow();
  });
  it("diffs without ever proposing removal", () => {
    const d = diffRoster(
      [{ email: "new@x.com" }, { email: "member@x.com" }, { email: "pending@x.com" }],
      [{ email: "Member@x.com", status: "active" }, { email: "gone@x.com", status: "active" }, { email: "old@x.com", status: "removed" }],
      ["PENDING@x.com"],
    );
    expect(d).toEqual({ toInvite: ["new@x.com"], alreadyMembers: ["member@x.com"], alreadyInvited: ["pending@x.com"], inLeaveByNotInHr: ["gone@x.com"] });
  });
});

describe("bearer parsing", () => {
  it("accepts only a well-formed Bearer header", () => {
    expect(bearerFrom("Bearer lbk_abc")).toBe("lbk_abc");
    expect(bearerFrom("bearer lbk_abc")).toBe("lbk_abc");
    for (const bad of [null, "", "Basic abc", "Bearer", "Bearer a b", "lbk_abc"]) expect(bearerFrom(bad)).toBeNull();
  });
});
