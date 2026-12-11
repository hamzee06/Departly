import { simpleParser } from "mailparser";
import { SMTPServer } from "smtp-server";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { sendViaSmtp, smtpConfigFromEnv } from "../../src/modules/notifications/smtp";

let server: SMTPServer;
let port = 0;
const received: { to: string; subject: string; text: string }[] = [];

beforeAll(async () => {
  server = new SMTPServer({
    authOptional: true,
    disabledCommands: ["STARTTLS"],
    onData(stream, _s, cb) {
      simpleParser(stream).then((m) => {
        received.push({ to: Array.isArray(m.to) ? m.to[0]!.text : (m.to?.text ?? ""), subject: m.subject ?? "", text: m.text ?? "" });
        cb();
      }, cb);
    },
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  port = (server.server.address() as { port: number }).port;
});
afterAll(() => new Promise<void>((r) => server.close(() => r())));

describe("smtp sender", () => {
  it("delivers a message through a real SMTP conversation", async () => {
    await sendViaSmtp(
      { host: "127.0.0.1", port, secure: false, from: "LeaveBy <no-reply@leaveby.local>" },
      { to: "new.hire@example.test", subject: "Invite", text: "Accept: http://localhost:3000/invite/abc" },
    );
    expect(received).toHaveLength(1);
    expect(received[0]).toMatchObject({ to: "new.hire@example.test", subject: "Invite" });
    expect(received[0]!.text).toContain("/invite/abc");
  });

  it("rejects (does not silently succeed) when the server is unreachable", async () => {
    await expect(
      sendViaSmtp({ host: "127.0.0.1", port: 1, secure: false, from: "x@y.test" }, { to: "a@b.test", subject: "s", text: "t" }),
    ).rejects.toThrow();
  });

  it("config: null without SMTP_HOST; TLS inferred for 465; secrets come from env only", () => {
    expect(smtpConfigFromEnv({} as NodeJS.ProcessEnv)).toBeNull();
    const c = smtpConfigFromEnv({ SMTP_HOST: "smtp.example.test", SMTP_PORT: "465", SMTP_USER: "u", SMTP_PASS: "p" } as unknown as NodeJS.ProcessEnv);
    expect(c).toMatchObject({ host: "smtp.example.test", port: 465, secure: true, user: "u", pass: "p" });
  });
});
