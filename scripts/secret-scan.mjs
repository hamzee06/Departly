// Fails if a tracked (or staged) file looks like it contains a real secret. Dependency-free.
//   node scripts/secret-scan.mjs            scans every tracked file (CI)
//   node scripts/secret-scan.mjs --staged   scans only staged files (pre-commit hook)
// Known development placeholders are allow-listed. This is a tripwire, not a replacement for a secret manager.
import { execSync } from "node:child_process";
import { readFileSync, statSync } from "node:fs";

const staged = process.argv.includes("--staged");
const files = execSync(staged ? "git diff --cached --name-only --diff-filter=ACM" : "git ls-files", { encoding: "utf8" }).split("\n").filter(Boolean);

const RULES = [
  ["private key", /-----BEGIN (?:RSA |EC |OPENSSH |DSA |PGP )?PRIVATE KEY-----/],
  ["AWS access key id", /\bAKIA[0-9A-Z]{16}\b/],
  ["GitHub token", /\bgh[pousr]_[A-Za-z0-9]{36,}\b/],
  ["Slack token", /\bxox[abprs]-[A-Za-z0-9-]{10,}\b/],
  ["Stripe live key", /\b[sr]k_live_[A-Za-z0-9]{16,}\b/],
  ["LeaveBy API key", /\blbk_[A-Za-z0-9_-]{40,}\b/],
  ["LeaveBy webhook secret", /\bwhsec_[A-Za-z0-9_-]{30,}\b/],
  ["Google API key", /\bAIza[0-9A-Za-z_-]{35}\b/],
];
const URL_PW = /postgres(?:ql)?:\/\/[^:\s/@]+:([^@\s]+)@/g;
const OK_PW = new Set(["dev_owner_password_change_me", "dev_app_password_change_me", "owner_pw", "app_pw", "postgres", "password", "PASSWORD", "YOUR_PASSWORD", "ci_owner_pw", "ci_app_pw"]);
const SKIP = /(^|\/)(package-lock\.json|scripts\/secret-scan\.mjs)$|\.(png|jpg|ico|woff2?)$/;

const hits = [];
for (const f of files) {
  if (SKIP.test(f)) continue;
  try { if (statSync(f).size > 1_500_000) continue; } catch { continue; }
  if (/(^|\/)\.env$/.test(f) || (/(^|\/)\.env\./.test(f) && !f.endsWith(".env.example"))) { hits.push(`${f}: environment file must never be committed`); continue; }
  const text = readFileSync(f, "utf8");
  for (const [name, re] of RULES) if (re.test(text)) hits.push(`${f}: looks like a ${name}`);
  for (const m of text.matchAll(URL_PW)) if (!OK_PW.has(m[1]) && !/^\$|^\{|^<|^\*+$/.test(m[1])) hits.push(`${f}: database URL with a non-placeholder password`);
}
if (hits.length) { console.error("Possible secrets found:\n" + hits.map((h) => "  - " + h).join("\n") + "\nRemove them (use environment variables / a secret manager). If it is a false positive, adjust scripts/secret-scan.mjs deliberately."); process.exit(1); }
console.log(`secret scan: ${files.length} files checked, nothing suspicious`);
