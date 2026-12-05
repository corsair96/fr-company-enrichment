/**
 * Existence check with a short-lived cache.
 *
 * Both the free `/validate` preflight and the pre-settlement step of
 * `/enrich` need the same answer ("does SIRENE know this company?"). The
 * upstream API tolerates only ~7 requests/second per IP and Workers share
 * egress IPs, so answers are memoised for 15 minutes in KV. Only definite
 * answers (`found` true or false) are cached; transport failures never are.
 */

import { readExistence, writeExistence } from "./cache";
import {
  COMPANY_NOT_FOUND,
  resolveCompany,
  type ResolveOutcome,
} from "./pipeline";
import type { EnrichQuery } from "./types";

/**
 * Resolves a company through SIRENE, reusing a cached answer when one is
 * available. Never throws: failures come back as a `404`/`503` outcome.
 */
export async function lookupExistence(
  kv: KVNamespace,
  query: EnrichQuery,
): Promise<ResolveOutcome> {
  const cached = await readExistence(kv, query);

  if (cached) {
    if (!cached.found || !cached.company) {
      return { ok: false, ...COMPANY_NOT_FOUND };
    }
    return {
      ok: true,
      company: cached.company,
      establishment: cached.establishment,
    };
  }

  const resolved = await resolveCompany(query);

  if (resolved.ok) {
    await writeExistence(kv, query, {
      found: true,
      company: resolved.company,
      establishment: resolved.establishment,
    });
  } else if (resolved.status === 404) {
    await writeExistence(kv, query, { found: false });
  }

  return resolved;
}
