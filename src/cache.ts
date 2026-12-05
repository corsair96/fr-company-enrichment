/**
 * Workers KV caching (namespace `ENRICH_CACHE`).
 * Enrichment results live for 24h; settlement receipts are recorded for audit.
 */

import type {
  CachedEnrichment,
  CompanyMatch,
  EnrichQuery,
  EnrichResponse,
  SiretEstablishment,
} from "./types";

export const CACHE_TTL_SECONDS = 24 * 60 * 60;
export const SETTLEMENT_TTL_SECONDS = 24 * 60 * 60;

/**
 * Existence (SIRENE) results are cached briefly. The upstream API allows only
 * 7 requests/second per IP and Workers share egress IPs, so popular companies
 * must not be re-queried on every `/validate` call or on every new customer.
 */
export const EXISTENCE_TTL_SECONDS = 15 * 60;

export interface ExistenceRecord {
  found: boolean;
  company?: CompanyMatch;
  establishment?: SiretEstablishment;
}

export function cacheKey(query: EnrichQuery): string {
  if (query.kind === "domain") return `enrich:domain:${query.domain}`;
  if (query.kind === "siren") return `enrich:siren:${query.siren}`;
  return `enrich:siret:${query.siret}`;
}

function isCachedEnrichment(value: unknown): value is CachedEnrichment {
  if (value === null || typeof value !== "object") return false;
  const candidate = value as Record<string, unknown>;
  const result = candidate.result as Record<string, unknown> | undefined;
  return (
    typeof candidate.stored_at === "string" &&
    result !== undefined &&
    typeof result === "object" &&
    result !== null &&
    typeof result.siren === "string"
  );
}

/** Reads a cached enrichment. Never throws. */
export async function readCache(
  kv: KVNamespace,
  query: EnrichQuery,
): Promise<CachedEnrichment | null> {
  try {
    const value = await kv.get(cacheKey(query), "json");
    return isCachedEnrichment(value) ? value : null;
  } catch {
    return null;
  }
}

/** Stores an enrichment for 24h. Never throws. */
export async function writeCache(
  kv: KVNamespace,
  query: EnrichQuery,
  result: EnrichResponse,
): Promise<void> {
  const payload: CachedEnrichment = {
    result,
    stored_at: result.timestamp,
  };
  try {
    await kv.put(cacheKey(query), JSON.stringify(payload), {
      expirationTtl: CACHE_TTL_SECONDS,
    });
  } catch {
    // Cache is best-effort: a KV failure must not fail a paid request.
  }
}

/**
 * Records a successful settlement so the same transaction can be audited or
 * reconciled. Playback protection itself is enforced on-chain by EIP-3009.
 */
export async function recordSettlement(
  kv: KVNamespace,
  transaction: string,
  query: EnrichQuery | undefined,
): Promise<void> {
  try {
    await kv.put(
      `settled:${transaction.toLowerCase()}`,
      JSON.stringify({
        transaction,
        query: query ?? null,
        settled_at: new Date().toISOString(),
      }),
      { expirationTtl: SETTLEMENT_TTL_SECONDS },
    );
  } catch {
    // Best-effort.
  }
}

function existenceKey(query: EnrichQuery): string {
  if (query.kind === "domain") return `exists:domain:${query.domain}`;
  if (query.kind === "siren") return `exists:siren:${query.siren}`;
  return `exists:siret:${query.siret}`;
}

function isExistenceRecord(value: unknown): value is ExistenceRecord {
  if (value === null || typeof value !== "object") return false;
  const candidate = value as Record<string, unknown>;
  if (candidate.found === false) return true;
  return candidate.found === true && typeof candidate.company === "object";
}

/** Reads a short-lived existence record. Never throws. */
export async function readExistence(
  kv: KVNamespace,
  query: EnrichQuery,
): Promise<ExistenceRecord | null> {
  try {
    const value = await kv.get(existenceKey(query), "json");
    return isExistenceRecord(value) ? value : null;
  } catch {
    return null;
  }
}

/** Stores an existence record for 15 minutes. Never throws. */
export async function writeExistence(
  kv: KVNamespace,
  query: EnrichQuery,
  record: ExistenceRecord,
): Promise<void> {
  try {
    await kv.put(existenceKey(query), JSON.stringify(record), {
      expirationTtl: EXISTENCE_TTL_SECONDS,
    });
  } catch {
    // Best-effort: KV write limits must not affect the answer.
  }
}
