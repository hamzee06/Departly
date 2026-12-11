import "server-only";
import { sendViaSmtp, smtpConfigFromEnv } from "@/modules/notifications/smtp";

export interface Email {
  to: string;
  subject: string;
  text: string;
}

/**
 * Sends through SMTP when SMTP_HOST is set (works with the local dev inbox `npm run mail:dev`, or any free/paid
 * SMTP provider). Without SMTP_HOST: development logs to the server console; production refuses to send so that
 * links are never silently dropped.
 */
export async function sendEmail(e: Email): Promise<void> {
  const cfg = smtpConfigFromEnv();
  if (cfg) return sendViaSmtp(cfg, e);
  if (process.env.NODE_ENV === "production") {
    throw new Error("SMTP is not configured (set SMTP_HOST etc.; see .env.example). Refusing to send.");
  }
  console.log(`\n[dev email — SMTP not configured] to=${e.to}\nsubject: ${e.subject}\n${e.text}\n`);
}

export const appUrl = () => process.env.APP_URL ?? "http://localhost:3000";
