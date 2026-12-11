import { describe, expect, it } from "vitest";
import { CsvError, csvCell, IMPORT_LIMITS, parseCsv, toCsv, validateImport } from "../../src/modules/employees/csv";

const none = new Set<string>();

describe("parseCsv", () => {
  it("handles quotes, escaped quotes, embedded commas/newlines, CRLF and BOM", () => {
    const rows = parseCsv('﻿email,department\r\n"a@x.test","Sales, EMEA"\r\n"b@x.test","He said ""hi""\nthere"\r\n');
    expect(rows).toEqual([["email", "department"], ["a@x.test", "Sales, EMEA"], ["b@x.test", 'He said "hi"\nthere']]);
  });
  it("drops blank lines and rejects an unclosed quote", () => {
    expect(parseCsv("a,b\n\n,\nc,d")).toEqual([["a", "b"], ["c", "d"]]);
    expect(() => parseCsv('a,"b')).toThrow(CsvError);
  });
});

describe("delimiter detection (QA DEF-004)", () => {
  it("accepts semicolon- and tab-separated files as saved by Excel", () => {
    expect(parseCsv("email;department\r\na@x.test;Sales")).toEqual([["email", "department"], ["a@x.test", "Sales"]]);
    expect(parseCsv("email\tdepartment\na@x.test\tSales")).toEqual([["email", "department"], ["a@x.test", "Sales"]]);
    expect(validateImport("Email;Department\na@x.test;Ops", none, none)[0]).toMatchObject({ email: "a@x.test", department: "Ops", status: "valid" });
  });
  it("a comma inside a quoted header does not fool detection; single-column files still work", () => {
    expect(parseCsv('"a,b";c\n1;2')).toEqual([["a,b", "c"], ["1", "2"]]);
    expect(validateImport("email\na@x.test", none, none)).toHaveLength(1);
  });
});

describe("validateImport", () => {
  it("classifies each row", () => {
    const rows = validateImport(
      "Email,Department\nok@x.test,Sales\nnot-an-email,Sales\nOK@x.test,Ops\nmember@x.test,\ninvited@x.test,\n,Sales",
      new Set(["member@x.test"]),
      new Set(["invited@x.test"]),
    );
    expect(rows.map((r) => r.status)).toEqual(["valid", "invalid_email", "duplicate_in_file", "already_member", "already_invited", "invalid_email"]);
    expect(rows[0]).toMatchObject({ email: "ok@x.test", department: "Sales", line: 2 });
  });
  it("normalises case and trims", () => {
    expect(validateImport("email\n  Mixed@Case.TEST ", none, none)[0]).toMatchObject({ email: "mixed@case.test", status: "valid" });
  });
  it("works without a department column", () => {
    expect(validateImport("email\na@x.test", none, none)[0]!.department).toBeNull();
  });
  it("rejects a file with no email header, no rows, or too many rows", () => {
    expect(() => validateImport("name\nbob", none, none)).toThrow(/email/);
    expect(() => validateImport("email\n", none, none)).toThrow(/no employee rows/);
    const big = "email\n" + Array.from({ length: IMPORT_LIMITS.maxRows + 1 }, (_, i) => `u${i}@x.test`).join("\n");
    expect(() => validateImport(big, none, none)).toThrow(/Too many rows/);
  });
  it("rejects oversized files", () => {
    expect(() => validateImport("email\n" + "a".repeat(IMPORT_LIMITS.maxBytes + 1), none, none)).toThrow(/too large/);
  });
  it("rejects header-injection style addresses", () => {
    const r = validateImport('email\n"a@x.test, b@x.test"\n"a@x.test\nbcc:b@x.test"', none, none);
    expect(r.every((x) => x.status === "invalid_email")).toBe(true);
  });
});

describe("csv output safety", () => {
  it("neutralises spreadsheet formulas", () => {
    for (const evil of ["=HYPERLINK(\"http://evil\")", "+1+1", "-2+3", "@SUM(A1)", "\tcmd"]) {
      expect(csvCell(evil).replace(/^"/, "").startsWith("'")).toBe(true);
    }
  });
  it("quotes cells containing separators and doubles quotes", () => {
    expect(csvCell('a,"b"')).toBe('"a,""b"""');
    expect(csvCell(null)).toBe("");
    expect(toCsv(["h"], [["x"]])).toBe("h\r\nx\r\n");
  });
});
