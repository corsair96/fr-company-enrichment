/**
 * Enrichment pipeline shared by the Worker (`src/index.ts`) and the local
 * debugging helper (`scripts/preview.ts`), so both behave identically.
 *
 * The pipeline is split in two so the paid route can prove the company exists
 * *before* settlement (see `docs/security.md` §1):
 *
 *   resolveCompany()      — SIRENE only; cheap, decides 404 vs 503
 *   completeEnrichment()  — RDAP, crt.sh, GLEIF, Pappers + aggregation
 *
 * Sources never throw: each resolves to an `Outcome`. Only a SIRENE transport
 * failure fails the request; secondary failures merely lower the confidence.
 */

import { aggregate } from "./aggregate";
import { fetchCrtsh } from "./sources/crtsh";
import { fetchGleif } from "./sources/gleif";
import { fetchPappers } from "./sources/pappers";
import { fetchRdap } from "./sources/rdap";
import { fetchSirene } from "./sources/sirene";
import type {
  CompanyMatch,
  EnrichQuery,
  EnrichResponse,
  Env,
  Outcome,
  SiretEstablishment,
  SourceFailureReason,
} from "./types";

/**
 * crt.sh is the slowest source by far (often >5s) and carries only 5% of the
 * confidence score, so it gets a tighter deadline than the shared HTTP timeout.
 */
export const CRTSH_DEADLINE_MS = 2_500;

/** A company that passed the pre-settlement existence check. */
export interface ResolvedCompany {
  company: CompanyMatch;
  establishment?: SiretEstablishment;
}

export type ResolveOutcome =
  | ({ ok: true } & ResolvedCompany)
  | {
      ok: false;
      status: 404 | 503;
      body: { error: string; detail: string };
    };

export type EnrichOutcome =
  | { ok: true; result: EnrichResponse }
  | {
      ok: false;
      status: 404 | 503;
      body: { error: string; detail: string };
    };

/** Errors returned before settlement; shared with the existence cache. */
export const COMPANY_NOT_FOUND = {
  status: 404 as const,
  body: {
    error: "company_not_found",
    detail: "No French company matched the provided domain, SIREN or SIRET",
  },
};

export const UPSTREAM_UNAVAILABLE = {
  status: 503 as const,
  body: {
    error: "upstream_timeout",
    detail: "One or more data sources did not respond",
  },
};

/**
 * Resolves with `{ ok: false, reason: "timeout" }` when `promise` takes longer
 * than `timeoutMs`. The underlying request keeps its own abort timeout and can
 * never reject (sources resolve to `Outcome`), so nothing escapes unhandled.
 */
export function withDeadline<T>(
  promise: Promise<Outcome<T>>,
  timeoutMs: number,
  reason: SourceFailureReason = "timeout",
): Promise<Outcome<T>> {
  return new Promise((resolve) => {
    let settled = false;

    const finish = (outcome: Outcome<T>): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(outcome);
    };

    const timer = setTimeout(
      () => finish({ ok: false, reason }),
      timeoutMs,
    );

    promise.then(finish, () => finish({ ok: false, reason: "network_error" }));
  });
}

/**
 * Phase 1: identifies the company through SIRENE.
 *
 * This is the existence proof used before settlement: a `404` here is returned
 * to the caller without ever contacting the facilitator, so "no result, no
 * charge" holds. `503` also short-circuits settlement.
 */
export async function resolveCompany(
  query: EnrichQuery,
): Promise<ResolveOutcome> {
  const sirene = await fetchSirene(query);

  if (!sirene.ok) {
    return { ok: false, ...UPSTREAM_UNAVAILABLE };
  }

  const company = sirene.data?.company ?? null;

  if (!company) {
    return { ok: false, ...COMPANY_NOT_FOUND };
  }

  return {
    ok: true,
    company,
    establishment:
      query.kind === "siret" ? sirene.data.establishment : undefined,
  };
}

/**
 * Phase 2: enriches an already-resolved company.
 *
 * `resolveCompany` must have succeeded first; this never returns a 404 because
 * existence was proven upstream of settlement.
 */
export async function completeEnrichment(
  env: Pick<Env, "PAPERS_API_KEY">,
  query: EnrichQuery,
  resolved: ResolvedCompany,
): Promise<EnrichResponse> {
  const domain = query.kind === "domain" ? query.domain : null;
  const { company, establishment } = resolved;

  const [gleif, pappers, rdap, crtsh] = await Promise.all([
    fetchGleif(company.legal_name ?? company.name, company.siren),
    env.PAPERS_API_KEY
      ? fetchPappers(company.siren, env.PAPERS_API_KEY)
      : Promise.resolve(undefined),
    domain ? fetchRdap(domain) : Promise.resolve(undefined),
    domain
      ? withDeadline(fetchCrtsh(domain), CRTSH_DEADLINE_MS)
      : Promise.resolve(undefined),
  ]);

  return aggregate({
    query,
    company,
    establishment,
    gleif,
    rdap,
    crtsh,
    pappers,
  });
}

/**
 * Runs both phases in one call. Kept for the local preview and for callers that
 * do not need to separate existence from enrichment.
 */
export async function enrichCompany(
  env: Pick<Env, "PAPERS_API_KEY">,
  query: EnrichQuery,
): Promise<EnrichOutcome> {
  const resolved = await resolveCompany(query);
  if (!resolved.ok) return resolved;

  return {
    ok: true,
    result: await completeEnrichment(env, query, resolved),
  };
}
