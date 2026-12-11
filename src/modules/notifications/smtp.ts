import nodemailer from "nodemailer";

export interface SmtpConfig {
  host: string;
  port: number;
  secure: boolean;
  user?: string;
  pass?: string;
  from: string;
}

/** Reads SMTP_* env vars. Returns null when SMTP_HOST is not set. Secrets only ever come from the environment. */
export function smtpConfigFromEnv(env: NodeJS.ProcessEnv = process.env): SmtpConfig | null {
  if (!env.SMTP_HOST) return null;
  const port = Number(env.SMTP_PORT ?? 587);
  return {
    host: env.SMTP_HOST,
    port,
    secure: env.SMTP_SECURE ? env.SMTP_SECURE === "true" : port === 465,
    user: env.SMTP_USER || undefined,
    pass: env.SMTP_PASS || undefined,
    from: env.SMTP_FROM ?? "LeaveBy <no-reply@leaveby.local>",
  };
}

export async function sendViaSmtp(cfg: SmtpConfig, m: { to: string; subject: string; text: string }): Promise<void> {
  const transport = nodemailer.createTransport({
    host: cfg.host,
    port: cfg.port,
    secure: cfg.secure,
    auth: cfg.user ? { user: cfg.user, pass: cfg.pass } : undefined,
    // Real providers must use TLS; only the local dev catcher (localhost, no auth) is allowed plaintext.
    requireTLS: !cfg.secure && !!cfg.user,
    connectionTimeout: 10_000,
    socketTimeout: 15_000,
  });
  try {
    await transport.sendMail({ from: cfg.from, to: m.to, subject: m.subject, text: m.text });
  } finally {
    transport.close();
  }
}
