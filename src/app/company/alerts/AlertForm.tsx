"use client";
import { useState } from "react";
import { sendAlertAction } from "./actions";

export interface LineOption { lineId: string; name: string; disrupted: boolean }

/** Plain form + one convenience: choosing a disrupted line pre-fills the suggested wording (editable). */
export function AlertForm({ lines }: { lines: LineOption[] }) {
  const [title, setTitle] = useState("");
  const [body, setBody] = useState("");
  const [line, setLine] = useState("");

  function pick(id: string) {
    setLine(id);
    const l = lines.find((x) => x.lineId === id);
    if (l && !body.trim()) {
      setTitle((t) => t || `${l.name} disruption`);
      setBody(`Major ${l.name} disruption detected this morning. Your usual commute may be affected. Open LeaveBy to check your recommended alternative route and updated departure time.`);
    }
  }

  return (
    <form action={sendAlertAction} className="stack">
      <label className="field"><span>Who should receive it?</span>
        <select name="lineId" value={line} onChange={(e) => pick(e.target.value)}>
          <option value="">Everyone who opted in to workplace alerts</option>
          {lines.map((l) => <option key={l.lineId} value={l.lineId}>Only people who use {l.name}{l.disrupted ? " (currently disrupted)" : ""}</option>)}
        </select>
        <small>Line targeting is only allowed when at least 5 employees use that line. You will never see who they are.</small>
      </label>
      <label className="field"><span>Title</span><input name="title" value={title} onChange={(e) => setTitle(e.target.value)} required maxLength={120} /></label>
      <label className="field"><span>Message</span>
        <textarea name="body" value={body} onChange={(e) => setBody(e.target.value)} required maxLength={1000} rows={4}
          style={{ font: "inherit", padding: ".6rem", border: "1px solid var(--border)", borderRadius: 8, background: "var(--surface)", color: "var(--text)" }} />
        <small>Do not include anyone&apos;s personal details. The message is sent as written.</small>
      </label>
      <div><button className="btn btn-primary">Send alert</button></div>
    </form>
  );
}
