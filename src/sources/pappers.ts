/**
 * Optional source: Pappers API.
 * Only called when `PAPERS_API_KEY` is configured as a Worker secret.
 * Docs: https://www.pappers.fr/api/documentation
 */

import { employeesRange, frenchVatNumber, titleCase, toYear } from "../format";
import { HttpFailure, fetchJson } from "../http";
import type { CompanyOfficer, Outcome, SourceFailureReason } from "../types";

export const SOURCE_NAME = "Pappers";

const BASE_URL = "https://api.pappers.fr/v2/entreprise";
const ALLOWED_HOSTS: ReadonlySet<string> = new Set(["api.pappers.fr"]);

type Json = Record<string, unknown>;

function asObject(value: unknown): Json | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Json)
    : null;
}

function asString(value: unknown): string | null {
  if (typeof value === "string" && value.trim() !== "") return value.trim();
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  return null;
}

export interface PappersData {
  officers: CompanyOfficer[];
  capital: string | null;
  revenue_latest: string | null;
  revenue_year: number | null;
  employees_range: string | null;
  vat_number: string | null;
  bodacc_count: number;
  last_bodacc_date: string | null;
}

function readOfficers(payload: Json): CompanyOfficer[] {
  const source = payload.dirigeants ?? payload.officers;
  if (!Array.isArray(source)) return [];

  const officers: CompanyOfficer[] = [];
  for (const entry of source.slice(0, 20)) {
    const officer = asObject(entry);
    if (!officer) continue;

    const firstName =
      asString(officer.prenom) ??
      asString(officer.prenoms) ??
      asString(officer.first_name);
    const lastName = asString(officer.nom) ?? asString(officer.name);

    if (!lastName && !firstName) continue;

    officers.push({
      name: lastName ?? firstName ?? "",
      first_name: titleCase(firstName),
      role:
        asString(officer.qualite) ??
        asString(officer.role) ??
        asString(officer.fonction),
      birth_year: toYear(
        officer.annee_de_naissance ?? officer.date_naissance ?? officer.birth_date,
      ),
    });
  }

  return officers;
}

function readRevenue(finances: unknown): {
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

    const entry = asObject(value);
    const revenue =
      entry?.chiffre_affaires ??
      entry?.ca ??
      entry?.revenue;

    if (typeof revenue !== "number" || !Number.isFinite(revenue)) continue;

    if (year > bestYear) {
      bestYear = year;
      bestRevenue = String(revenue);
    }
  }

  return { revenue: bestRevenue, year: bestYear >= 0 ? bestYear : null };
}

function readBodacc(payload: Json): {
  count: number;
  lastDate: string | null;
} {
  const bodacc = payload.bodacc;
  if (Array.isArray(bodacc)) {
    let last: string | null = null;
    for (const entry of bodacc) {
      const date = asString(asObject(entry)?.date);
      if (date && (!last || date > last)) last = date;
    }
    return { count: bodacc.length, lastDate: last };
  }

  const count = Number(payload.bodacc_count);
  return {
    count: Number.isFinite(count) ? count : 0,
    lastDate: asString(payload.last_bodacc_date),
  };
}

/** Fetches Pappers data. Never throws. */
export async function fetchPappers(
  siren: string,
  apiKey: string,
): Promise<Outcome<PappersData | null>> {
  try {
    const url = new URL(BASE_URL);
    url.searchParams.set("siren", siren);

    const payload = await fetchJson(url.toString(), {
      allowedHosts: ALLOWED_HOSTS,
      headers: { "api-key": apiKey },
    });

    const root = asObject(payload);
    if (!root) throw new HttpFailure("invalid_response", "not an object");

    const company = asObject(root.entreprise) ?? root;
    const { revenue, year } = readRevenue(root.finances ?? company.finances);
    const bodacc = readBodacc(root);

    return {
      ok: true,
      data: {
        officers: readOfficers(company),
        capital: asString(company.capital) ?? asString(company.capital_social),
        revenue_latest: revenue,
        revenue_year: year,
        employees_range: employeesRange(
          asString(company.tranche_effectif_salarie),
        ),
        vat_number:
          asString(company.tva) ?? frenchVatNumber(siren),
        bodacc_count: bodacc.count,
        last_bodacc_date: bodacc.lastDate,
      },
    };
  } catch (error) {
    const reason: SourceFailureReason =
      error instanceof HttpFailure ? error.reason : "invalid_response";
    return { ok: false, reason };
  }
}
