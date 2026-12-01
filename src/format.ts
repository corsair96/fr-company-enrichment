/** Small deterministic formatting helpers (no inference, no external calls). */

const SMALL_WORDS = new Set([
  "de",
  "du",
  "des",
  "le",
  "la",
  "les",
  "l",
  "d",
  "et",
  "sur",
  "sous",
  "au",
  "en",
]);

/** Turns registry ALL-CAPS text into readable title case. */
export function titleCase(input: string | null | undefined): string | null {
  if (!input) return null;

  const words = input.toLowerCase().split(/([ \-'])/);
  let firstWord = true;

  const out = words.map((chunk) => {
    if (/^[ \-']$/.test(chunk) || chunk === "") return chunk;
    const lower = chunk;
    if (!firstWord && SMALL_WORDS.has(lower)) return lower;
    firstWord = false;
    return lower.charAt(0).toUpperCase() + lower.slice(1);
  });

  return out.join("");
}

/** SIRENE employee-count bracket code → human-readable range. */
const EMPLOYEE_RANGES: Readonly<Record<string, string>> = {
  NN: "0",
  "00": "0",
  "01": "1-2",
  "02": "3-5",
  "03": "6-9",
  "11": "10-19",
  "12": "20-49",
  "21": "50-99",
  "22": "100-199",
  "31": "200-249",
  "32": "250-499",
  "41": "500-999",
  "42": "1000-1999",
  "51": "2000-4999",
  "52": "5000-9999",
  "53": "10000+",
};

export function employeesRange(code: string | null | undefined): string | null {
  if (!code) return null;
  return EMPLOYEE_RANGES[code] ?? null;
}

/** French intra-community VAT number derived from a SIREN. */
export function frenchVatNumber(siren: string | null | undefined): string | null {
  if (!siren || !/^\d{9}$/.test(siren)) return null;
  const key = (12 + 3 * (Number(siren) % 97)) % 97;
  return `FR${String(key).padStart(2, "0")}${siren}`;
}

/** Keeps only well-formed ISO dates (YYYY-MM-DD). */
export function toIsoDate(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(value);
  if (!match) return null;
  return `${match[1]}-${match[2]}-${match[3]}`;
}

/** Extracts a 4-digit year from a date-ish string. */
export function toYear(value: unknown): number | null {
  if (typeof value !== "string") return null;
  const match = /^(\d{4})/.exec(value);
  if (!match) return null;
  const year = Number(match[1]);
  return Number.isFinite(year) ? year : null;
}

/** Rounds a 0..1 score to two decimals. */
export function roundScore(value: number): number {
  return Math.round(Math.min(1, Math.max(0, value)) * 100) / 100;
}

/** Lowercase, accent-free, alphanumeric-only form of a name. */
export function normalizeName(value: string): string {
  return value
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "");
}

/** Lowercase, accent-free word tokens of a name. */
export function nameTokens(value: string): string[] {
  return value
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}
