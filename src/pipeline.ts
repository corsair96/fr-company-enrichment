/**
 * Enrichment pipeline shared by the Worker (`src/index.ts`) and the local
 * debugging helper (`scripts/preview.ts`), so both behave identically.
 *
 * Phases (see `docs/sources.md`):
 *   1. SIRENE (primary) + RDAP + crt.sh, in parallel
 *   2. GLEIF + Pappers, which need the SIRENE result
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
  EnrichQuery,
  EnrichResponse,
  Env,
  Outcome,
  SourceFailureReason,
} from "./types";

/**
 * crt.sh is the slowest source by far (often >5s) and carries only 5% of the
 * confidence score, so it gets a tighter deadline than the shared HTTP timeout.
 */
export const CRTSH_DEADLINE_MS = 2_500;

export type EnrichOutcome =
  | { ok: true; result: EnrichResponse }
  | {
      ok: false;
      status: 404 | 503;
      body: { error: string; detail: string };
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

/** Runs the full pipeline for an already-validated query. */
export async function enrichCompany(
  env: Pick<Env, "PAPERS_API_KEY">,
  query: EnrichQuery,
): Promise<EnrichOutcome> {
  const domain = query.kind === "domain" ? query.domain : null;

  // Phase 1: SIRENE (primary) + domain-level sources, in parallel.
  const [sirene, rdap, crtsh] = await Promise.all([
    fetchSirene(query),
    domain ? fetchRdap(domain) : Promise.resolve(undefined),
    domain
      ? withDeadline(fetchCrtsh(domain), CRTSH_DEADLINE_MS)
      : Promise.resolve(undefined),
  ]);

  if (!sirene.ok) {
    return {
      ok: false,
      status: 503,
      body: {
        error: "upstream_timeout",
        detail: "One or more data sources did not respond",
      },
    };
  }

  const company = sirene.data?.company ?? null;

  if (!company) {
    return {
      ok: false,
      status: 404,
      body: {
        error: "company_not_found",
        detail: "No French company matched the provided domain, SIREN or SIRET",
      },
    };
  }

  const establishment =
    query.kind === "siret" ? sirene.data.establishment : undefined;

  // Phase 2: sources that need the SIRENE result.
  const [gleif, pappers] = await Promise.all([
    fetchGleif(company.legal_name ?? company.name, company.siren),
    env.PAPERS_API_KEY
      ? fetchPappers(company.siren, env.PAPERS_API_KEY)
      : Promise.resolve(undefined),
  ]);

  return {
    ok: true,
    result: aggregate({ query, company, establishment, gleif, rdap, crtsh, pappers }),
  };
}
