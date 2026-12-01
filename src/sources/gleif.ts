/**
 * Secondary source: GLEIF LEI records (CC0).
 * https://api.gleif.org — no auth.
 */

import { normalizeName } from "../format";
import { HttpFailure, fetchJson } from "../http";
import type { Outcome, SourceFailureReason } from "../types";

export const SOURCE_NAME = "GLEIF LEI";

const BASE_URL = "https://api.gleif.org/api/v1/lei-records";
const ALLOWED_HOSTS: ReadonlySet<string> = new Set(["api.gleif.org"]);

type Json = Record<string, unknown>;

function asObject(value: unknown): Json | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Json)
    : null;
}

function asString(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed === "" ? null : trimmed;
}

export interface GleifMatch {
  lei: string;
  legal_name: string | null;
  /** True when GLEIF's registration number matches the SIREN. */
  corroborates_siren: boolean;
}

interface RecordCandidate {
  lei: string;
  legalName: string | null;
  validatedAs: string | null;
}

function readRecords(payload: unknown): RecordCandidate[] {
  const data = asObject(payload)?.data;
  if (!Array.isArray(data)) return [];

  const records: RecordCandidate[] = [];
  for (const entry of data) {
    const record = asObject(entry);
    if (!record) continue;

    const attributes = asObject(record.attributes);
    const entity = attributes ? asObject(attributes.entity) : null;
    const registration = attributes ? asObject(attributes.registration) : null;

    const lei = asString(record.id) ?? asString(attributes?.lei);
    if (!lei) continue;

    const legalName = entity ? asObject(entity.legalName) : null;

    records.push({
      lei,
      legalName: asString(legalName?.name),
      validatedAs: asString(registration?.validatedAs),
    });
  }

  return records;
}

/**
 * Finds the LEI of a French company and checks it against the SIREN.
 *
 * Resolves to `null` when GLEIF has no relevant record.
 */
export async function fetchGleif(
  legalName: string,
  siren: string,
): Promise<Outcome<GleifMatch | null>> {
  try {
    const url = new URL(BASE_URL);
    url.searchParams.set("filter[entity.legalName]", legalName);
    url.searchParams.set("filter[entity.legalAddress.country]", "FR");
    url.searchParams.set("page[size]", "5");

    const payload = await fetchJson(url.toString(), {
      allowedHosts: ALLOWED_HOSTS,
    });

    const records = readRecords(payload);
    if (records.length === 0) return { ok: true, data: null };

    const target = normalizeName(legalName);

    let best: { candidate: RecordCandidate; corroborates: boolean; exact: boolean } | null =
      null;

    for (const candidate of records) {
      const corroborates =
        candidate.validatedAs !== null &&
        candidate.validatedAs.replace(/\D/g, "").includes(siren);

      const exact =
        candidate.legalName !== null &&
        normalizeName(candidate.legalName) === target;

      const score = Number(corroborates) * 2 + Number(exact);
      const bestScore = best
        ? Number(best.corroborates) * 2 + Number(best.exact)
        : -1;

      if (!best || score > bestScore) {
        best = { candidate, corroborates, exact };
      }
    }

    if (!best || (!best.corroborates && !best.exact)) {
      return { ok: true, data: null };
    }

    return {
      ok: true,
      data: {
        lei: best.candidate.lei,
        legal_name: best.candidate.legalName,
        corroborates_siren: best.corroborates,
      },
    };
  } catch (error) {
    const reason: SourceFailureReason =
      error instanceof HttpFailure ? error.reason : "invalid_response";
    return { ok: false, reason };
  }
}
