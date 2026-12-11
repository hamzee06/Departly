// Local DEVELOPMENT mail catcher. SMTP on :1025 (no auth, accepts anything), web inbox on http://localhost:8025.
// Messages are kept in memory only and bound to 127.0.0.1. Never use outside local development.
import { createServer } from "node:http";
import { simpleParser } from "mailparser";
import { SMTPServer } from "smtp-server";

interface Msg { id: number; at: Date; from: string; to: string; subject: string; text: string }
const inbox: Msg[] = [];
let nextId = 1;

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const linkify = (s: string) => esc(s).replace(/(https?:\/\/[^\s&]+(?:&amp;[^\s&]+)*)/g, '<a href="$1">$1</a>');

const smtp = new SMTPServer({
  authOptional: true,
  disabledCommands: ["STARTTLS"],
  onAuth: (_a, _s, cb) => cb(null, { user: "dev" }),
  onData(stream, _session, cb) {
    simpleParser(stream)
      .then((m) => {
        inbox.unshift({ id: nextId++, at: new Date(), from: m.from?.text ?? "", to: Array.isArray(m.to) ? m.to.map((t) => t.text).join(", ") : (m.to?.text ?? ""), subject: m.subject ?? "", text: m.text ?? "" });
        cb();
      })
      .catch(cb);
  },
});
smtp.listen(1025, "127.0.0.1", () => console.log("SMTP catcher on 127.0.0.1:1025"));

createServer((req, res) => {
  if (req.method === "POST" && req.url === "/clear") { inbox.length = 0; res.writeHead(303, { Location: "/" }).end(); return; }
  res.writeHead(200, { "content-type": "text/html; charset=utf-8", "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'" });
  res.end(`<!doctype html><meta charset=utf-8><title>LeaveBy dev inbox</title>
<style>body{font:15px system-ui;max-width:760px;margin:2rem auto;padding:0 1rem}article{border:1px solid #ccc;border-radius:8px;padding:12px;margin:12px 0}pre{white-space:pre-wrap;word-break:break-all}</style>
<h1>Dev inbox <small>(${inbox.length})</small></h1><form method=post action=/clear><button>Clear</button></form>
${inbox.map((m) => `<article><b>${esc(m.subject)}</b><br><small>to ${esc(m.to)} · ${m.at.toISOString()}</small><pre>${linkify(m.text)}</pre></article>`).join("") || "<p>No messages yet.</p>"}`);
}).listen(8025, "127.0.0.1", () => console.log("Inbox on http://localhost:8025"));
