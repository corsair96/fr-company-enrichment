/**
 * Merge the source outcomes into the public response shape and compute the
 * confidence score (see `docs/api-spec.md`).
 *
 * Deterministic by design: no inference, no model calls.
 */

import { normalizeName, roundScore } from "./format";
import { SOURCE_NAME as CRTSH } from "./sources/crtsh";
import type { CrtshData } from "./sources/crtsh";
import type { GleifMatch } from "./sources/gleif";
import { SOURCE_NAME as GLEIF } from "./sources/gleif";
import type { PappersData } from "./sources/pappers";
import { SOURCE_NAME as PAPPERS } from "./sources/pappers";
import type { RdapData } from "./sources/rdap";
import { SOURCE_NAME as RDAP } from "./sources/rdap";
import { SOURCE_NAME as SIRENE } from "./sources/sirene";
import type {
  CompanyMatch,
  CompanyOfficer,
  EnrichQuery,
  EnrichResponse,
  Outcome,
  SourceReport,
  SiretEstablishment,
} from "./types";

/** Weight of each source in the confidence score. They sum to 1.00. */
export const SOURCE_WEIGHTS: Readonly<Record<string, number>> = {
  [SIRENE]: 0.7,
  [GLEIF]: 0.15,
  [RDAP]: 0.05,
  [CRTSH]: 0.05,
  [PAPPERS]: 0.05,
};

export interface AggregateInput {
  query: EnrichQuery;
  company: CompanyMatch;
  establishment?: SiretEstablishment;
  gleif: Outcome<GleifMatch | null>;
  rdap?: Outcome<RdapData | null>;
  crtsh?: Outcome<CrtshData | null>;
  pappers?: Outcome<PappersData | null>;
}

function report(
  name: string,
  outcome: Outcome<unknown> | undefined,
): SourceReport | null {
  if (!outcome) return null;
  if (outcome.ok) {
    return outcome.data
      ? { name, matched: true }
      : { name, matched: false };
  }
  return { name, matched: false, reason: outcome.reason };
}

/**
 * Weighted share of attempted sources that matched, normalized by the weight
 * of the sources actually attempted.
 */
export function confidenceScore(reports: SourceReport[]): number {
  let matched = 0;
  let attempted = 0;

  for (const entry of reports) {
    const weight = SOURCE_WEIGHTS[entry.name];
    if (weight === undefined) continue;
    attempted += weight;
    if (entry.matched) matched += weight;
  }

  if (attempted === 0) return 0;

  const sireneMatched = reports.some(
    (entry) => entry.name === SIRENE && entry.matched,
  );

  const score = matched / attempted;
  return roundScore(sireneMatched ? score : Math.min(score, 0.3));
}

function officerKey(officer: CompanyOfficer): string {
  return `${normalizeName(officer.name)}|${normalizeName(officer.first_name ?? "")}`;
}

function mergeOfficers(
  base: CompanyOfficer[],
  extra: CompanyOfficer[] | undefined,
): CompanyOfficer[] {
  const seen = new Set(base.map(officerKey));
  const merged = [...base];

  for (const officer of extra ?? []) {
    const key = officerKey(officer);
    if (seen.has(key)) continue;
    seen.add(key);
    merged.push(officer);
  }

  return merged.slice(0, 20);
}

/** Builds the paid response from the collected source outcomes. */
export function aggregate(input: AggregateInput): EnrichResponse {
  const { company, query, establishment } = input;
  const pappers = input.pappers?.ok ? input.pappers.data : null;

  const sources = [
    { name: SIRENE, matched: true },
    report(GLEIF, input.gleif),
    report(RDAP, input.rdap),
    report(CRTSH, input.crtsh),
    report(PAPPERS, input.pappers),
  ].filter((entry): entry is SourceReport => entry !== null);

  const confidence = confidenceScore(sources);

  const lei = input.gleif.ok ? (input.gleif.data?.lei ?? null) : null;

  return {
    siren: company.siren,
    siret_siege: company.siret_siege,
    name: company.name,
    legal_name: company.legal_name,
    legal_form: company.legal_form,
    status: company.status,
    creation_date: company.creation_date,
    address: company.address,
    activity: company.activity,
    financials: {
      capital: company.financials.capital ?? pappers?.capital ?? null,
      revenue_latest:
        company.financials.revenue_latest ?? pappers?.revenue_latest ?? null,
      revenue_year:
        company.financials.revenue_year ?? pappers?.revenue_year ?? null,
      employees_range:
        company.financials.employees_range ??
        pappers?.employees_range ??
        null,
    },
    officers: mergeOfficers(company.officers, pappers?.officers),
    identifiers: {
      lei,
      vat_number: company.vat_number ?? pappers?.vat_number ?? null,
      ics: company.siren,
    },
    establishment,
    website: query.kind === "domain" ? `https://${query.domain}` : null,
    sources,
    confidence,
    cached: false,
    timestamp: new Date().toISOString(),
  };
}
