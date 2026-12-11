// UK postcode handling. Free-text addresses are NOT geocoded; we only use a postcode when the user typed a valid-looking one.

const RE = /\b([A-Z]{1,2}[0-9][A-Z0-9]?)\s*([0-9][A-Z]{2})\b/i;

/** Extracts a UK postcode from free text and returns it normalised ("SW1A 2AA"), or null. Format check only: it may not exist. */
export function extractPostcode(text: string | null | undefined): string | null {
  const m = text ? RE.exec(text.toUpperCase()) : null;
  return m ? `${m[1]} ${m[2]}` : null;
}

/** Outward code only ("SW1A") — used where a precise location must not be sent or stored. */
export const outwardCode = (postcode: string): string => postcode.split(" ")[0]!;
