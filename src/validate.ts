/**
 * Input validation (see `docs/security.md` §2).
 *
 * The `domain` parameter is untrusted: it is normalized and validated before
 * it can ever reach an outbound `fetch()`.
 */

import type { EnrichQuery } from "./types";

/** Public TLDs we are willing to look up (allowlist, never a blocklist). */
export const ALLOWED_TLDS: ReadonlySet<string> = new Set([
  "fr",
  "com",
  "org",
  "net",
  "io",
  "co",
  "dev",
  "app",
  "eu",
  "de",
  "uk",
  "es",
  "it",
  "nl",
  "be",
]);

/** Labels that must never resolve through this endpoint, even by accident. */
const BLOCKED_SUFFIXES = [
  ".local",
  ".localhost",
  ".internal",
  ".localdomain",
  ".lan",
  ".home",
  ".corp",
  ".intranet",
  ".test",
  ".invalid",
  ".example",
];

const DOMAIN_RE =
  /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$/;

const IPV4_RE = /^\d{1,3}(\.\d{1,3}){3}$/;
const INTEGER_IP_RE = /^(0x[0-9a-f]+|\d+)$/;

/** La Poste's SIREN, the one documented checksum exception. */
const LA_POSTE_SIREN = "356000000";

/**
 * Luhn checksum, as used by SIREN and SIRET.
 *
 * `passesLuhn("383474814") === true`; a typo such as `123456789` fails.
 */
export function passesLuhn(value: string): boolean {
  let sum = 0;
  let double = false;
  for (let i = value.length - 1; i >= 0; i--) {
    let digit = value.charCodeAt(i) - 48;
    if (double) {
      digit *= 2;
      if (digit > 9) digit -= 9;
    }
    sum += digit;
    double = !double;
  }
  return sum % 10 === 0;
}

/** Structural SIREN check: 9 digits plus a valid Luhn checksum. */
export function isValidSiren(value: string): boolean {
  if (!/^\d{9}$/.test(value)) return false;
  return value === LA_POSTE_SIREN || passesLuhn(value);
}

/**
 * Structural SIRET check: 14 digits plus a valid Luhn checksum.
 *
 * La Poste establishments are the documented exception and may instead satisfy
 * the "digit sum is a multiple of 5" rule, so both forms are accepted.
 */
export function isValidSiret(value: string): boolean {
  if (!/^\d{14}$/.test(value)) return false;
  if (value.startsWith(LA_POSTE_SIREN)) {
    const digitSum = [...value].reduce((sum, digit) => sum + Number(digit), 0);
    return passesLuhn(value) || digitSum % 5 === 0;
  }
  return passesLuhn(value);
}

export type ParseResult =
  | { ok: true; query: EnrichQuery }
  | { ok: false; detail: string };

type RawValue = string | string[] | undefined;

/**
 * Normalizes a user-supplied domain to a bare lowercase hostname.
 *
 * Accepts `acme.fr`, `ACME.FR`, `www.acme.fr`, `https://acme.fr/contact`.
 * Returns `null` for anything that is not a public DNS name.
 */
export function normalizeDomain(raw: string): string | null {
  let value = raw.trim().toLowerCase();

  if (value.startsWith("http://")) value = value.slice(7);
  else if (value.startsWith("https://")) value = value.slice(8);

  // Drop any path, query or fragment.
  const cut = value.search(/[/?#]/);
  if (cut !== -1) value = value.slice(0, cut);

  if (value.startsWith("www.")) value = value.slice(4);
  if (value.endsWith(".")) value = value.slice(0, -1);

  if (value.length < 4 || value.length > 253) return null;

  // No credentials, ports, percent-encoding, whitespace or non-ASCII labels.
  if (/[@:%\\\s]/.test(value)) return null;
  if (!/^[a-z0-9.-]+$/.test(value)) return null;

  if (IPV4_RE.test(value)) return null;
  if (INTEGER_IP_RE.test(value)) return null;

  for (const suffix of BLOCKED_SUFFIXES) {
    if (value === suffix.slice(1) || value.endsWith(suffix)) return null;
  }

  if (!DOMAIN_RE.test(value)) return null;

  const tld = value.slice(value.lastIndexOf(".") + 1);
  if (!ALLOWED_TLDS.has(tld)) return null;

  return value;
}

/** Normalizes a SIREN to 9 digits, or returns `null`. */
export function normalizeSiren(raw: string): string | null {
  const value = raw.replace(/[\s\u00a0.]/g, "");
  if (!/^\d{9}$/.test(value)) return null;
  // Placeholder values such as 000000000 / 999999999 are not companies.
  if (/^(\d)\1{8}$/.test(value)) return null;
  // A SIREN always carries a Luhn checksum, so a typo is rejected for free.
  if (!isValidSiren(value)) return null;
  return value;
}

/** Normalizes a SIRET to 14 digits, or returns `null`.

    A SIRET is SIREN (9 digits) + NIC (5 digits, 00000–99999).
    Placeholder values (all-zero, all-nines, or matching NIC pattern) are
    rejected, and the 14-digit Luhn checksum (with the La Poste exception) is
    enforced before any outbound call.
*/
export function normalizeSiret(raw: string): string | null {
  const value = raw.replace(/[\s\u00a0.]/g, "");
  if (!/^\d{14}$/.test(value)) return null;
  // Reject placeholders.
  if (/^(\d)\1{13}$/.test(value)) return null;
  if (!isValidSiret(value)) return null;
  return value;
}

function single(value: RawValue): string | null | undefined {
  if (value === undefined) return undefined;
  if (Array.isArray(value)) return value.length === 1 ? (value[0] ?? null) : null;
  return value;
}

/**
 * Parses the `domain` / `siren` / `siret` query parameters.
 *
 * Exactly one must be provided: sending more than one is rejected instead of
 * silently preferring one, so a client can never believe it queried the other
 * input.
 */
export function parseEnrichQuery(raw: {
  domain?: RawValue;
  siren?: RawValue;
  siret?: RawValue;
}): ParseResult {
  const siren = single(raw.siren);
  const siret = single(raw.siret);
  const domain = single(raw.domain);

  const params = [
    domain !== undefined ? "domain" : null,
    siren !== undefined ? "siren" : null,
    siret !== undefined ? "siret" : null,
  ].filter(Boolean);

  if (siren === null || siret === null || domain === null) {
    return { ok: false, detail: "Each parameter must be provided at most once" };
  }

  if (params.length > 1) {
    return {
      ok: false,
      detail: "Provide exactly one of `domain`, `siren` or `siret`",
    };
  }

  if (siret !== undefined) {
    const normalized = normalizeSiret(siret);
    if (!normalized) {
      return {
        ok: false,
        detail:
          "`siret` must be 14 digits (SIREN 9 digits + NIC 5 digits), pass the Luhn checksum and not be a placeholder",
      };
    }
    return { ok: true, query: { kind: "siret", siret: normalized } };
  }

  if (siren !== undefined) {
    const normalized = normalizeSiren(siren);
    if (!normalized) {
      return {
        ok: false,
        detail:
          "`siren` must be 9 digits, pass the Luhn checksum and not be a placeholder such as 000000000",
      };
    }
    return { ok: true, query: { kind: "siren", siren: normalized } };
  }

  if (domain !== undefined) {
    const normalized = normalizeDomain(domain);
    if (!normalized) {
      return {
        ok: false,
        detail:
          "`domain` must be a public domain name such as acme.fr (IP addresses and internal hosts are rejected)",
      };
    }
    return { ok: true, query: { kind: "domain", domain: normalized } };
  }

  return { ok: false, detail: "Provide exactly one of `domain`, `siren` or `siret`" };
}
