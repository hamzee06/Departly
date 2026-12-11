// Text hygiene for user-supplied strings. Built from char codes (no escape sequences in the source).
// Why: PostgreSQL cannot store NUL (0x00) in text, and control characters in single-line fields (titles, email subjects)
// enable header injection or break layouts.
const range = (a: number, b: number) => `${String.fromCharCode(a)}-${String.fromCharCode(b)}`;
const TAB = 9, LF = 10, CR = 13;

/** C0 controls except TAB / LF / CR, plus DEL. Safe for multi-line text. */
const BAD_MULTILINE = new RegExp(`[${range(0, 8)}${range(11, 12)}${range(14, 31)}${String.fromCharCode(127)}]`, "g");
/** Every control character (including TAB / LF / CR). For single-line text. */
const ANY_CONTROL = new RegExp(`[${range(0, 31)}${String.fromCharCode(127)}]`, "g");

/** Multi-line text: removes NUL and other unprintable controls, keeps tabs and line breaks. */
export const cleanText = (s: string): string => s.replace(BAD_MULTILINE, "");

/** Single-line text: control characters (including line breaks) become one space; runs of spaces collapse. */
export const cleanLine = (s: string): string => s.replace(ANY_CONTROL, " ").replace(/ {2,}/g, " ").trim();

export const KEEP = { TAB, LF, CR };
