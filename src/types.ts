/**
 * Shared types for the French Company Enrichment endpoint.
 *
 * The public response shape is the contract described in `docs/api-spec.md`.
 */

export interface Env {
  ENRICH_CACHE: KVNamespace;
  FACILITATOR_URL: string;
  PRICE_USDC: string;
  NETWORK: string;
  MCP_URL?: string;
  PAPERS_API_KEY?: string;
  /** Public ownership proof published at `/` for agent-tools.cloud (not a secret). */
  AGENT_TOOLS_VERIFY?: string;
  /** Public claim token served at `/.well-known/agent-tools-verify.txt`. */
  AGENT_TOOLS_CLAIM?: string;
  /** Public token for a service-URL claim, echoed in the 402 JSON body. */
  AGENT_TOOLS_URL_TOKEN?: string;
}

/** A validated, normalized query. */
export type EnrichQuery =
  | { kind: "domain"; domain: string }
  | { kind: "siren"; siren: string }
  | { kind: "siret"; siret: string };

/**
 * A company identified by its SIREN, as returned by the SIRENE source.
 * This is the minimal set of facts the other sources are built on.
 */
export interface CompanyMatch {
  siren: string;
  siret_siege: string | null;
  name: string;
  legal_name: string | null;
  legal_form: string | null;
  legal_form_code: string | null;
  status: CompanyStatus;
  creation_date: string | null;
  closing_date: string | null;
  address: CompanyAddress | null;
  activity: CompanyActivity;
  financials: CompanyFinancials;
  officers: CompanyOfficer[];
  vat_number: string | null;
}

export type CompanyStatus = "active" | "ceased" | "unknown";

export interface CompanyAddress {
  street: string | null;
  postal_code: string | null;
  city: string | null;
  region: string | null;
}

export interface CompanyActivity {
  naf_code: string | null;
  naf_label: string | null;
  description: string | null;
}

export interface CompanyFinancials {
  capital: string | null;
  revenue_latest: string | null;
  revenue_year: number | null;
  employees_range: string | null;
}

export interface CompanyOfficer {
  name: string;
  first_name: string | null;
  role: string | null;
  birth_year: number | null;
}

export interface CompanyIdentifiers {
  lei: string | null;
  vat_number: string | null;
  ics: string | null;
}

/** Establishment-specific data returned when the query was a SIRET. */
export interface SiretEstablishment {
  /** SIRET that was queried (14 digits). */
  siret: string;
  /** Numeric Interne de Classement — distinguishes establishments sharing a SIREN. */
  nic: string | null;
  /** `SIEGE` (headquarters) or `IMPLEMENTATION` (branch). */
  type_etablissement: string | null;
  /** Full address of this specific establishment. */
  adresse: string | null;
  /** Date the establishment started operating (YYYY-MM-DD or null). */
  date_debut: string | null;
  /** Whether this establishment is marked as closed. */
  est_siege: boolean;
}

/**
 * `not_found` means the source answered but had nothing for this company,
 * which is not an error. The other values are transport-level failures.
 */
export type SourceFailureReason =
  | "timeout"
  | "http_error"
  | "invalid_response"
  | "too_large"
  | "blocked_redirect"
  | "network_error"
  | "not_found";

/** Result of one source call, without throwing. */
export type Outcome<T> =
  | { ok: true; data: T }
  | { ok: false; reason: SourceFailureReason };

/** A source disclosure entry included in every paid response. */
export interface SourceReport {
  name: string;
  matched: boolean;
  reason?: string;
}

/** The paid response body. */
export interface EnrichResponse {
  siren: string;
  siret_siege: string | null;
  name: string;
  legal_name: string | null;
  legal_form: string | null;
  status: CompanyStatus;
  creation_date: string | null;
  address: CompanyAddress | null;
  activity: CompanyActivity;
  financials: CompanyFinancials;
  officers: CompanyOfficer[];
  identifiers: CompanyIdentifiers;
  /** Establishment-specific data when the query was a SIRET. */
  establishment?: SiretEstablishment;
  website: string | null;
  sources: SourceReport[];
  confidence: number;
  cached: boolean;
  timestamp: string;
}

/** What we persist in KV for 24h. */
export interface CachedEnrichment {
  result: EnrichResponse;
  stored_at: string;
}
