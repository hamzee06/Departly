"use client";
import { useActionState, useState } from "react";
import { importConfirmAction, importPreviewAction, type ImportState } from "../../actions";

const LABEL: Record<string, string> = {
  valid: "Will be invited",
  invalid_email: "Invalid email",
  duplicate_in_file: "Duplicate in file",
  already_member: "Already a member",
  already_invited: "Already invited",
};

export function ImportWizard() {
  const [text, setText] = useState("");
  const [fileError, setFileError] = useState<string | null>(null);
  const [previewState, previewAction, previewing] = useActionState<ImportState, FormData>(importPreviewAction, {});
  const [confirmState, confirmAction, confirming] = useActionState<ImportState, FormData>(importConfirmAction, {});
  const preview = confirmState.preview ?? previewState.preview;
  const done = confirmState.outcomes;

  async function onFile(f: File | undefined) {
    setFileError(null);
    if (!f) return;
    if (f.size > 256 * 1024) return setFileError("File is too large (limit 256 KB).");
    setText(await f.text());
  }

  return (
    <div className="stack">
      {!done && (
        <form action={previewAction} className="card stack">
          <h2>1. Upload your CSV</h2>
          <p className="muted" style={{ margin: 0 }}>
            One header row with an <code>email</code> column and, optionally, a <code>department</code> column. Up to 200 rows. Nothing is sent until you confirm.
          </p>
          <input type="file" accept=".csv,text/csv" onChange={(e) => onFile(e.target.files?.[0])} aria-label="CSV file" />
          {fileError && <p role="alert" className="alert alert-error">{fileError}</p>}
          <label className="field"><span>Or paste CSV</span>
            <textarea name="csv" rows={6} value={text} onChange={(e) => setText(e.target.value)} placeholder={"email,department\nalex@example.com,Sales"} required
              style={{ font: "inherit", fontFamily: "monospace", padding: ".6rem", border: "1px solid var(--border)", borderRadius: 8, background: "var(--surface)", color: "var(--text)" }} />
          </label>
          {previewState.error && <p role="alert" className="alert alert-error">{previewState.error}</p>}
          <button className="btn btn-primary" disabled={previewing || !text.trim()}>{previewing ? "Checking…" : "Preview"}</button>
        </form>
      )}

      {preview && !done && (
        <div className="card stack">
          <h2>2. Review</h2>
          <div className="row">
            <span className="badge">{preview.counts.valid} to invite</span>
            {preview.counts.invalid_email > 0 && <span className="badge" style={{ background: "var(--err-soft)", color: "var(--err)" }}>{preview.counts.invalid_email} invalid</span>}
            {preview.counts.duplicate_in_file > 0 && <span className="badge" style={{ background: "var(--warn-soft)", color: "var(--warn)" }}>{preview.counts.duplicate_in_file} duplicate</span>}
            {preview.counts.already_member > 0 && <span className="badge">{preview.counts.already_member} already members</span>}
            {preview.counts.already_invited > 0 && <span className="badge">{preview.counts.already_invited} already invited</span>}
          </div>
          {preview.departmentsToCreate.length > 0 && <p className="alert alert-warn">New departments will be created: {preview.departmentsToCreate.join(", ")}.</p>}
          {preview.exceedsLicences && <p className="alert alert-warn">You have {preview.licencesAvailable} free licence(s) but are inviting {preview.counts.valid} people. Invitations can be sent, but people can only join while licences are available.</p>}
          <div className="table-wrap"><table>
            <thead><tr><th>Line</th><th>Email</th><th>Department</th><th>Result</th></tr></thead>
            <tbody>{preview.rows.map((r) => (
              <tr key={r.line}><td>{r.line}</td><td>{r.email || "—"}</td><td>{r.department ?? "—"}</td>
                <td style={{ color: r.status === "valid" ? "var(--ok)" : "var(--err)" }}>{LABEL[r.status]}</td></tr>
            ))}</tbody>
          </table></div>
          {confirmState.error && <p role="alert" className="alert alert-error">{confirmState.error}</p>}
          <form action={confirmAction}>
            <input type="hidden" name="csv" value={text} />
            <button className="btn btn-primary" disabled={confirming || preview.counts.valid === 0}>
              {confirming ? "Sending…" : `3. Send ${preview.counts.valid} invitation${preview.counts.valid === 1 ? "" : "s"}`}
            </button>
          </form>
        </div>
      )}

      {done && (
        <div className="card stack">
          <h2>Import complete</h2>
          <p role="status" className="alert alert-ok">
            {done.filter((o) => o.outcome === "sent").length} sent · {done.filter((o) => o.outcome === "send_failed").length} failed to send · {done.filter((o) => o.outcome === "skipped").length} skipped
          </p>
          {done.some((o) => o.outcome === "send_failed") && <p className="alert alert-warn">Failed invitations were saved. Use <strong>Resend</strong> on the Employees page.</p>}
          <div className="table-wrap"><table>
            <thead><tr><th>Email</th><th>Outcome</th></tr></thead>
            <tbody>{done.map((o, i) => <tr key={i}><td>{o.email || "—"}</td><td>{o.outcome === "sent" ? "Sent" : o.outcome === "send_failed" ? "Failed to send" : `Skipped (${LABEL[o.reason ?? ""] ?? o.reason})`}</td></tr>)}</tbody>
          </table></div>
          <a className="btn btn-primary" href="/company/employees">Back to employees</a>
        </div>
      )}
    </div>
  );
}
