import { describe, expect, it } from "vitest";
import { cleanLine, cleanText } from "../../src/modules/text";

const c = (...codes: number[]) => String.fromCharCode(...codes);

describe("text hygiene (QA DEF-015)", () => {
  it("cleanText removes NUL and unprintable controls but keeps tabs and line breaks", () => {
    expect(cleanText(`a${c(0)}b${c(7)}c${c(27)}d${c(127)}e`)).toBe("abcde");
    expect(cleanText(`line1${c(10)}line2${c(13, 10)}line3${c(9)}tab`)).toBe(`line1${c(10)}line2${c(13, 10)}line3${c(9)}tab`);
    expect(cleanText("plain text, émojis 🚇 and ünïcode are untouched")).toBe("plain text, émojis 🚇 and ünïcode are untouched");
  });
  it("cleanLine turns every control character (including line breaks) into one space", () => {
    expect(cleanLine(`Hello${c(13, 10)}Bcc: x@y.test${c(0)} done`)).toBe("Hello Bcc: x@y.test done");
    expect(cleanLine(`  spaced    out ${c(9)} tabs  `)).toBe("spaced out tabs");
    expect(cleanLine(c(0, 1, 2))).toBe("");
  });
  it("is idempotent", () => {
    const once = cleanLine(`x${c(0)}${c(10)}y`);
    expect(cleanLine(once)).toBe(once);
  });
});
