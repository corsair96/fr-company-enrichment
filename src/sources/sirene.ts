/**
 * Primary source: API Recherche d'Entreprises (SIRENE / INSEE / RNE).
 * https://recherche-entreprises.api.gouv.fr — open data, no auth.
 */

import { LEGAL_FORM_LABELS, LEGAL_FORM_SHORT } from "../data/legal-forms";
import { NAF_LABELS } from "../data/naf";
import { REGION_LABELS } from "../data/regions";
import {
  employeesRange,
  frenchVatNumber,
  nameTokens,
  normalizeName,
  titleCase,
  toIsoDate,
  toYear,
} from "../format";
import { HttpFailure, fetchJson } from "../http";
import type {
  CompanyMatch,
  CompanyOfficer,
  EnrichQuery,
  Outcome,
  SourceFailureReason,
  SiretEstablishment,
} from "../types";

export const SOURCE_NAME = "recherche-entreprises.api.gouv.fr";

const BASE_URL = "https://recherche-entreprises.api.gouv.fr/search";
const ALLOWED_HOSTS: ReadonlySet<string> = new Set([
  "recherche-entreprises.api.gouv.fr",
]);
const PER_PAGE = 25;
const MAX_OFFICERS = 20;

/** Minimum similarity between the domain stem and a company name. */
export const ACCEPT_THRESHOLD = 0.85;

/** Words that may follow the brand without changing the identity. */
const NAME_STOP_WORDS = new Set([
  "sas",
  "sasu",
  "sa",
  "se",
  "sarl",
  "selarl",
  "selas",
  "selafa",
  "spfpl",
  "eurl",
  "sci",
  "scpi",
  "snc",
  "scs",
  "sca",
  "scop",
  "gie",
  "group",
  "groupe",
  "holding",
  "france",
  "fr",
  "international",
]);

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

function levenshtein(a: string, b: string): number {
  if (a === b) return 0;
  if (a.length === 0) return b.length;
  if (b.length === 0) return a.length;

  let previous = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const current = [i];
    for (let j = 1; j <= b.length; j++) {
      const cost = a.charAt(i - 1) === b.charAt(j - 1) ? 0 : 1;
      current[j] = Math.min(
        (current[j - 1] ?? 0) + 1,
        (previous[j] ?? 0) + 1,
        (previous[j - 1] ?? 0) + cost,
      );
    }
    previous = current;
  }
  return previous[b.length] ?? Math.max(a.length, b.length);
}

function nameScore(stem: string, name: string): number {
  const stemNorm = normalizeName(stem);
  const nameNorm = normalizeName(name);
  if (!stemNorm || !nameNorm) return 0;
  if (stemNorm === nameNorm) return 1;

  const stemParts = nameTokens(stem);
  const nameParts = nameTokens(name);

  if (
    stemParts.length > 0 &&
    stemParts.length <= nameParts.length &&
    stemParts.every((token, index) => token === nameParts[index])
  ) {
    const rest = nameParts.slice(stemParts.length);
    if (rest.every((token) => NAME_STOP_WORDS.has(token))) return 0.9;
  }

  if (stemNorm.length >= 4 && nameNorm.includes(stemNorm)) return 0.8;

  const ratio =
    1 - levenshtein(stemNorm, nameNorm) / Math.max(stemNorm.length, nameNorm.length);
  return Math.max(0, ratio) * 0.9;
}

/** Best similarity between a domain stem and any name recorded for a company. */
export function matchScore(stem: string, company: Json): number {
  const siege = asObject(company.siege);
  const candidates = [
    asString(company.nom_complet),
    asString(company.nom_raison_sociale),
    asString(company.sigle),
    siege ? asString(siege.nom_commercial) : null,
  ].filter((value): value is string => value !== null);

  let best = 0;
  for (const candidate of candidates) {
    best = Math.max(best, nameScore(stem, candidate));
  }
  return best;
}

/**
 * Builds the search queries to try for a domain.
 * `acme-corp.fr` → stem "acme corp", queries ["acme corp", "acme-corp", "acme-corp.fr"].
 */
export function domainQueries(domain: string): {
  stem: string;
  queries: string[];
} {
  const label = domain.slice(0, domain.indexOf("."));

  const words = label.split("-").filter(Boolean);
  while (words.length > 1) {
    const last = words[words.length - 1] ?? "";
    if (!NAME_STOP_WORDS.has(last)) break;
    words.pop();
  }
  const cleaned = words.join(" ");

  const queries = new Set<string>();
  if (cleaned) queries.add(cleaned);
  if (label && label !== cleaned) queries.add(label);
  queries.add(domain);

  return { stem: cleaned || label, queries: [...queries] };
}

/**
 * The public API enforces roughly 7 requests/second per IP and 30/second per
 * ASN. Workers share egress IPs with other Cloudflare customers, so a `429` is
 * common noise rather than a sign of our own load. Retry with an increasing
 * delay (honouring `Retry-After` when present) instead of failing a request on
 * someone else's burst.
 */
const RETRY_MAX_ATTEMPTS = 3;
const RETRY_BASE_MS = 700;
const RETRY_MAX_WAIT_MS = 3_000;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isRetryable(error: unknown): boolean {
  if (!(error instanceof HttpFailure)) return false;
  if (error.reason === "timeout" || error.reason === "network_error") return true;
  return error.reason === "http_error" && /^(429|5\d\d)$/.test(error.message);
}

async function fetchJsonWithRetry(url: string): Promise<unknown> {
  let lastError: unknown;

  for (let attempt = 1; attempt <= RETRY_MAX_ATTEMPTS; attempt++) {
    try {
      return await fetchJson(url, { allowedHosts: ALLOWED_HOSTS });
    } catch (error) {
      lastError = error;
      if (!isRetryable(error) || attempt === RETRY_MAX_ATTEMPTS) throw error;

      // Honor `Retry-After` when the API provides it, otherwise back off
      // 0.7s then 1.4s. Capped so a request still answers in a few seconds.
      const requested =
        error instanceof HttpFailure && error.retryAfterMs !== undefined
          ? error.retryAfterMs
          : RETRY_BASE_MS * 2 ** (attempt - 1);
      await sleep(Math.min(requested, RETRY_MAX_WAIT_MS) + Math.random() * 150);
    }
  }

  throw lastError;
}

async function searchCompanies(query: string): Promise<Json[]> {
  const url = new URL(BASE_URL);
  url.searchParams.set("q", query);
  url.searchParams.set("per_page", String(PER_PAGE));

  const payload = await fetchJsonWithRetry(url.toString());

  const list = Array.isArray(payload) ? payload : asObject(payload)?.results;
  if (!Array.isArray(list)) {
    throw new HttpFailure("invalid_response", "missing results array");
  }

  return list
    .map(asObject)
    .filter((entry): entry is Json => entry !== null);
}

function formatStreet(siege: Json): string | null {
  const road = asString(siege.libelle_voie);
  if (road) {
    const parts = [
      asString(siege.numero_voie),
      asString(siege.indice_repetition),
      asString(siege.type_voie),
      road,
    ].filter((part): part is string => part !== null);
    return titleCase(parts.join(" "));
  }
  return titleCase(asString(siege.adresse));
}

function latestRevenue(finances: unknown): {
  revenue: string | null;
  year: number | null;
} {
  const entries = asObject(finances);
  if (!entries) return { revenue: null, year: null };

  let bestYear = -1;
  let bestRevenue: string | null = null;

  for (const [key, value] of Object.entries(entries)) {
    const year = Number(key);
    if (!Number.isInteger(year)) continue;

    const revenue = asObject(value)?.ca;
    if (
      typeof revenue !== "number" ||
      !Number.isFinite(revenue) ||
      revenue < 0
    ) {
      continue;
    }

    if (year > bestYear) {
      bestYear = year;
      bestRevenue = String(revenue);
    }
  }

  return { revenue: bestRevenue, year: bestYear >= 0 ? bestYear : null };
}

function mapOfficers(dirigeants: unknown): CompanyOfficer[] {
  if (!Array.isArray(dirigeants)) return [];

  const officers: CompanyOfficer[] = [];
  for (const entry of dirigeants) {
    const dirigeant = asObject(entry);
    if (!dirigeant) continue;

    const role = asString(dirigeant.qualite);
    const type = asString(dirigeant.type_dirigeant);

    if (type === "personne morale" || asString(dirigeant.denomination)) {
      const name = asString(dirigeant.denomination);
      if (!name) continue;
      officers.push({
        // Legal persons are kept in registry casing (acronyms stay readable).
        name,
        first_name: null,
        role,
        birth_year: null,
      });
    } else {
      const lastName = asString(dirigeant.nom);
      const firstName =
        asString(dirigeant.prenoms) ?? asString(dirigeant.prenom);
      if (!lastName && !firstName) continue;
      officers.push({
        name: lastName ?? firstName ?? "",
        first_name: lastName ? titleCase(firstName) : null,
        role,
        birth_year: toYear(
          dirigeant.annee_de_naissance ?? dirigeant.date_naissance,
        ),
      });
    }

    if (officers.length >= MAX_OFFICERS) break;
  }

  return officers;
}

function mapVat(raw: Json, siren: string): string | null {
  if (Array.isArray(raw.tva)) {
    for (const value of raw.tva) {
      const vat = asString(value);
      if (vat && /^FR\d{11}$/.test(vat)) return vat;
    }
  }
  return frenchVatNumber(siren);
}

/** Maps one raw API result to our internal shape. Returns null if unusable. */
export function mapCompany(raw: Json): CompanyMatch | null {
  const siren = asString(raw.siren);
  if (!siren || !/^\d{9}$/.test(siren)) return null;

  const siege = asObject(raw.siege) ?? {};
  const name = asString(raw.nom_complet) ?? asString(raw.nom_raison_sociale);
  if (!name) return null;

  const legalName = asString(raw.nom_raison_sociale) ?? name;
  const legalCode = asString(raw.nature_juridique);
  const legalForm = legalCode
    ? (LEGAL_FORM_SHORT[legalCode] ??
      LEGAL_FORM_LABELS[legalCode] ??
      legalCode)
    : null;

  const nafCode =
    asString(raw.activite_principale) ?? asString(siege.activite_principale);

  const regionCode = asString(siege.region);
  const city = asString(siege.libelle_commune);
  const postalCode = asString(siege.code_postal);

  const address =
    city || postalCode || siege.adresse
      ? {
          street: formatStreet(siege),
          postal_code: postalCode,
          city: titleCase(city),
          region: regionCode ? (REGION_LABELS[regionCode] ?? null) : null,
        }
      : null;

  const statusCode = asString(raw.etat_administratif);
  const status =
    statusCode === "A" ? "active" : statusCode === "C" ? "ceased" : "unknown";

  const { revenue, year } = latestRevenue(raw.finances);

  return {
    siren,
    siret_siege: asString(raw.siret) ?? asString(siege.siret),
    name,
    legal_name: legalName,
    legal_form: legalForm,
    legal_form_code: legalCode,
    status,
    creation_date: toIsoDate(raw.date_creation),
    closing_date: toIsoDate(raw.date_fermeture),
    address,
    activity: {
      naf_code: nafCode,
      naf_label: nafCode ? (NAF_LABELS[nafCode] ?? null) : null,
      description: null,
    },
    financials: {
      capital: asString(raw.capital_social) ?? null,
      revenue_latest: revenue,
      revenue_year: year,
      employees_range: employeesRange(asString(raw.tranche_effectif_salarie)),
    },
    officers: mapOfficers(raw.dirigeants),
    vat_number: mapVat(raw, siren),
  };
}

const EMPLOYEE_RANK: Readonly<Record<string, number>> = {
  NN: 0,
  "00": 0,
  "01": 1,
  "02": 2,
  "03": 3,
  "11": 4,
  "12": 5,
  "21": 6,
  "22": 7,
  "31": 8,
  "32": 9,
  "41": 10,
  "42": 11,
  "51": 12,
  "52": 13,
  "53": 14,
};

const CATEGORY_RANK: Readonly<Record<string, number>> = {
  GE: 3,
  ETI: 2,
  PME: 1,
};

function companyRank(raw: Json): { category: number; size: number } {
  const category = asString(raw.categorie_entreprise) ?? "";
  const employees = asString(raw.tranche_effectif_salarie) ?? "";
  const establishments = Number(raw.nombre_etablissements_ouverts);

  return {
    category: CATEGORY_RANK[category] ?? 0,
    size:
      (EMPLOYEE_RANK[employees] ?? 0) * 1000 +
      (Number.isFinite(establishments) ? establishments : 0),
  };
}

function better(
  candidate: { score: number; active: boolean; siret: string | null; category: number; size: number },
  incumbent: { score: number; active: boolean; siret: string | null; category: number; size: number },
): boolean {
  if (candidate.score !== incumbent.score) return candidate.score > incumbent.score;
  if (candidate.category !== incumbent.category) {
    return candidate.category > incumbent.category;
  }
  if (candidate.size !== incumbent.size) return candidate.size > incumbent.size;
  if (candidate.active !== incumbent.active) return candidate.active;
  return (candidate.siret ?? "") > (incumbent.siret ?? "");
}

/**
 * Maps a raw SIRENE establishment entry (from `matching_etablissements` or the
 * legacy SIRET search) to our SiretEstablishment shape.
 */
function mapEstablishment(raw: Json, siret: string) {
  const siege = asObject(raw.siege) ?? {};
  const nic =
    asString(raw.nic) ?? asString(siege.nic) ?? siret.slice(9, 14);
  const estSiege =
    typeof raw.est_siege === "boolean"
      ? raw.est_siege
      : asString(raw.nic) === "00000" ||
        asString(raw.nic_siege) === asString(raw.nic);

  return {
    siret,
    nic,
    type_etablissement:
      asString(raw.type_etablissement) ??
      (estSiege ? "SIEGE" : "IMPLEMENTATION"),
    adresse: formatStreet(raw) ?? formatStreet(siege),
    date_debut:
      toIsoDate(raw.date_debut) ??
      toIsoDate(raw.date_debut_activite) ??
      toIsoDate(raw.date_creation),
    est_siege: estSiege,
  };
}

/**
 * Looks up a company by domain, SIREN or SIRET.
 *
 * SIRET queries perform a two-step lookup:
 *   1. SIRET → establishment data + parent SIREN
 *   2. Parent SIREN → full company data
 *   3. establishment data is returned alongside the company for pipeline merging.
 *
 * Resolves to `null` when SIRENE answered but no company matched.
 */
export async function fetchSirene(
  query: EnrichQuery,
): Promise<Outcome<{ company: CompanyMatch | null; establishment?: SiretEstablishment }>> {
  try {
    // ——— SIRET branch ———
    if (query.kind === "siret") {
      const siretResults = await searchCompanies(query.siret);

      // The search response carries the company, not a top-level `siret`.
      // The queried establishment lives in `matching_etablissements`, while
      // older responses may expose it at the top level.
      let exactSiret: Json | null = null;
      for (const entry of siretResults) {
        if (asString(entry.siret) === query.siret) {
          exactSiret = entry;
          break;
        }
        const establishments = Array.isArray(entry.matching_etablissements)
          ? entry.matching_etablissements.map(asObject)
          : [];
        const match = establishments.find(
          (candidate) =>
            candidate !== null && asString(candidate.siret) === query.siret,
        );
        if (match) {
          exactSiret = match;
          break;
        }
      }

      if (!exactSiret) {
        return { ok: true, data: { company: null } };
      }

      // Extract parent SIREN from the SIRET (first 9 digits).
      const siren = query.siret.slice(0, 9);
      const parentResults = await searchCompanies(siren);
      const exactParent = parentResults.find(
        (entry) => asString(entry.siren) === siren,
      );

      const company = exactParent ? mapCompany(exactParent) : null;
      if (!company) {
        return { ok: true, data: { company: null } };
      }

      const establishment = mapEstablishment(exactSiret, query.siret);
      return { ok: true, data: { company, establishment } };
    }

    if (query.kind === "siren") {
      const results = await searchCompanies(query.siren);
      const exact = results.find((entry) => asString(entry.siren) === query.siren);
      return { ok: true, data: { company: exact ? mapCompany(exact) : null } };
    }

    const { stem, queries } = domainQueries(query.domain);

    let winner: {
      score: number;
      active: boolean;
      siret: string | null;
      category: number;
      size: number;
      company: CompanyMatch;
    } | null = null;

    for (const candidateQuery of queries) {
      const results = await searchCompanies(candidateQuery);

      for (const raw of results) {
        if (!asString(raw.siren)) continue;
        const score = matchScore(stem, raw);
        if (score < ACCEPT_THRESHOLD) continue;

        const company = mapCompany(raw);
        if (!company) continue;

        const rank = companyRank(raw);
        const contender = {
          score,
          active: company.status === "active",
          siret: company.siret_siege,
          category: rank.category,
          size: rank.size,
          company,
        };

        if (!winner || better(contender, winner)) {
          winner = contender;
        }
      }

      if (winner && winner.score >= 0.99) break;
    }

    return { ok: true, data: winner ? { company: winner.company } : { company: null } };
  } catch (error) {
    const reason: SourceFailureReason =
      error instanceof HttpFailure ? error.reason : "invalid_response";
    // Transport-level diagnostics only: no URL, no payload, no stack trace.
    console.log(
      JSON.stringify({
        source: "sirene",
        ok: false,
        reason,
        error: error instanceof Error ? error.message : "unknown",
      }),
    );
    return { ok: false, reason };
  }
}
