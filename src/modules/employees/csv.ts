// Pure CSV helpers: RFC 4180 parser, import validation, and spreadsheet-injection-safe output.

export const IMPORT_LIMITS = { maxBytes: 256 * 1024, maxRows: 200 } as const;

/** Minimal RFC 4180 parser: quoted fields, escaped quotes (""), CRLF/LF, embedded newlines, UTF-8 BOM. */
export function parseCsv(input: string, delimiter?: string): string[][] {
  const text = input.charCodeAt(0) === 0xfeff ? input.slice(1) : input;
  const sep = delimiter ?? detectDelimiter(text);
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let inQuotes = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (inQuotes) {
      if (c === '"') {
        if (text[i + 1] === '"') { field += '"'; i++; } else inQuotes = false;
      } else field += c;
    } else if (c === '"' && field === "") inQuotes = true;
    else if (c === sep) { row.push(field); field = ""; }
    else if (c === "\n" || c === "\r") {
      if (c === "\r" && text[i + 1] === "\n") i++;
      row.push(field); field = "";
      rows.push(row); row = [];
    } else field += c;
  }
  if (inQuotes) throw new CsvError("The file has an unclosed quote.");
  if (field !== "" || row.length) { row.push(field); rows.push(row); }
  return rows.filter((r) => r.some((c) => c.trim() !== ""));
}

export class CsvError extends Error {}

/** Excel in many locales saves "CSV" with ; or tabs. Pick whichever appears most in the header line (outside quotes). */
export function detectDelimiter(text: string): string {
  const firstLine = text.split(/\r?\n/, 1)[0] ?? "";
  const counts = new Map<string, number>([[",", 0], [";", 0], ["\t", 0]]);
  let inQuotes = false;
  for (const ch of firstLine) {
    if (ch === '"') inQuotes = !inQuotes;
    else if (!inQuotes && counts.has(ch)) counts.set(ch, counts.get(ch)! + 1);
  }
  const [best, n] = [...counts.entries()].sort((a, b) => b[1] - a[1])[0]!;
  return n > 0 ? best : ",";
}

export type RowStatus = "valid" | "invalid_email" | "duplicate_in_file" | "already_member" | "already_invited";

export interface ParsedRow {
  line: number; // 1-based line in the file (header = 1)
  email: string;
  department: string | null;
  status: RowStatus;
}

const EMAIL_RE = /^[^\s@<>()[\]\\,;:"]+@[^\s@<>()[\]\\,;:"]+\.[^\s@<>()[\]\\,;:"]{2,}$/;

/**
 * Validates an uploaded employee CSV. Required column: email. Optional: department.
 * `existingMembers` / `pendingInvites` are lowercase email sets supplied by the caller (tenant-scoped).
 */
export function validateImport(
  text: string,
  existingMembers: ReadonlySet<string>,
  pendingInvites: ReadonlySet<string>,
): ParsedRow[] {
  if (Buffer.byteLength(text, "utf8") > IMPORT_LIMITS.maxBytes) throw new CsvError("File is too large (limit 256 KB).");
  const rows = parseCsv(text);
  if (rows.length === 0) throw new CsvError("The file is empty.");
  const header = rows[0]!.map((h) => h.trim().toLowerCase());
  const emailIdx = header.indexOf("email");
  if (emailIdx === -1) throw new CsvError('The file needs a header row with an "email" column.');
  const deptIdx = header.indexOf("department");
  const body = rows.slice(1);
  if (body.length === 0) throw new CsvError("The file has no employee rows.");
  if (body.length > IMPORT_LIMITS.maxRows) throw new CsvError(`Too many rows (limit ${IMPORT_LIMITS.maxRows} per import).`);

  const seen = new Set<string>();
  return body.map((cells, i) => {
    const email = (cells[emailIdx] ?? "").trim().toLowerCase();
    const dept = deptIdx >= 0 ? (cells[deptIdx] ?? "").trim().slice(0, 80) : "";
    let status: RowStatus = "valid";
    if (!email || email.length > 254 || !EMAIL_RE.test(email)) status = "invalid_email";
    else if (seen.has(email)) status = "duplicate_in_file";
    else if (existingMembers.has(email)) status = "already_member";
    else if (pendingInvites.has(email)) status = "already_invited";
    if (email) seen.add(email);
    return { line: i + 2, email, department: dept || null, status };
  });
}

/** Neutralises spreadsheet formula injection (=, +, -, @, tab, CR) and quotes cells when required. */
export function csvCell(value: unknown): string {
  let s = value === null || value === undefined ? "" : String(value);
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export function toCsv(header: string[], rows: unknown[][]): string {
  return [header, ...rows].map((r) => r.map(csvCell).join(",")).join("\r\n") + "\r\n";
}
