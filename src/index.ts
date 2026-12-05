/**
 * French Company Enrichment — x402 paid endpoint.
 *
 * Request lifecycle for `GET /enrich`:
 *   rate limit → validate input → cache lookup → existence check (SIRENE)
 *   → x402 settle (upfront flow) → enrich → aggregate → respond
 *
 * Nothing is served before the facilitator confirms settlement, and a query
 * that matches no company is answered `404` *before* settlement ("no result,
 * no charge").
 */

import { decodePaymentResponseHeader } from "@x402/core/http";
import { Hono } from "hono";
import type { Context } from "hono";
import { cors } from "hono/cors";

import { readCache, recordSettlement, writeCache } from "./cache";
import {
  PAY_TO,
  getPaymentStack,
  priceFromAtomic,
  resolveNetwork,
  wireAccepts,
} from "./payment";
import {
  completeEnrichment,
  type ResolvedCompany,
} from "./pipeline";
import { lookupExistence } from "./existence";
import type {
  CachedEnrichment,
  EnrichQuery,
  Env,
} from "./types";
import { parseEnrichQuery } from "./validate";

const VERSION = "1.0.0";

/** Used when the `MCP_URL` var is absent (tests, local preview). */
const DEFAULT_MCP_URL =
  "https://fr-company-enrichment-mcp.apiforge.workers.dev/mcp";

/** Pre-payment and post-payment rate limits, per IP and per minute. */
const RATE_WINDOW_SECONDS = 120;
const LIMIT_ANONYMOUS = 10;
const LIMIT_PAYING = 30;

type AppEnv = {
  Bindings: Env;
  Variables: {
    query?: EnrichQuery;
    cached?: CachedEnrichment | null;
    resolved?: ResolvedCompany;
  };
};

const app = new Hono<AppEnv>();

app.use(
  "*",
  cors({
    origin: "*",
    allowMethods: ["GET", "OPTIONS"],
    allowHeaders: ["Content-Type", "X-PAYMENT", "PAYMENT-SIGNATURE"],
    exposeHeaders: ["PAYMENT-RESPONSE", "RETRY-AFTER"],
    maxAge: 600,
  }),
);

function logEvent(fields: Record<string, unknown>): void {
  console.log(JSON.stringify(fields));
}

function waitUntil(c: Context<AppEnv>, promise: Promise<void>): void {
  try {
    c.executionCtx.waitUntil(promise);
  } catch {
    void promise.catch(() => undefined);
  }
}

function queryLabel(query: EnrichQuery | undefined): string | null {
  if (!query) return null;
  if (query.kind === "domain") return query.domain;
  if (query.kind === "siren") return query.siren;
  return query.siret;
}

/* -------------------------------------------------------------------------- */
/* Rate limiting                                                              */
/* -------------------------------------------------------------------------- */

const rateLimit = async (
  c: Context<AppEnv>,
  next: () => Promise<void>,
): Promise<Response | void> => {
  const ip =
    c.req.header("cf-connecting-ip") ??
    c.req.header("x-forwarded-for")?.split(",")[0]?.trim() ??
    "unknown";

  const paying = Boolean(
    c.req.header("payment-signature") ?? c.req.header("x-payment"),
  );
  const limit = paying ? LIMIT_PAYING : LIMIT_ANONYMOUS;
  const bucket = Math.floor(Date.now() / 60_000);
  const key = `rl:${ip}:${bucket}`;

  let count = 0;
  try {
    count = Number.parseInt((await c.env.ENRICH_CACHE.get(key)) ?? "0", 10);
  } catch {
    count = 0;
  }

  if (Number.isFinite(count) && count >= limit) {
    c.header("Retry-After", "30");
    return c.json({ error: "rate_limited", retry_after: 30 }, 429);
  }

  try {
    await c.env.ENRICH_CACHE.put(key, String(count + 1), {
      expirationTtl: RATE_WINDOW_SECONDS,
    });
  } catch {
    // Rate limiting is best-effort; never fail the request because of KV.
  }

  await next();
};

app.use("/enrich", rateLimit);
app.use("/validate", rateLimit);

/* -------------------------------------------------------------------------- */
/* Validation + cache lookup (before payment, so bad input is never charged)   */
/* -------------------------------------------------------------------------- */

app.use("/enrich", async (c, next) => {
  const parsed = parseEnrichQuery({
    domain: c.req.queries("domain"),
    siren: c.req.queries("siren"),
    siret: c.req.queries("siret"),
  });

  if (!parsed.ok) {
    return c.json({ error: "invalid_input", detail: parsed.detail }, 400);
  }

  c.set("query", parsed.query);
  c.set("cached", await readCache(c.env.ENRICH_CACHE, parsed.query));

  await next();
});

/* -------------------------------------------------------------------------- */
/* Settlement audit trail (wraps the x402 middleware)                         */
/* -------------------------------------------------------------------------- */

app.use("/enrich", async (c, next) => {
  const startedAt = Date.now();
  const requestId = crypto.randomUUID();

  await next();

  // x402 v2 keeps the challenge in the PAYMENT-REQUIRED header, but a directory
  // verifying a service URL reads the JSON body. Echo the public ownership
  // token there too when one is configured.
  const urlToken = c.env.AGENT_TOOLS_URL_TOKEN?.trim();
  if (urlToken && c.res.status === 402) {
    try {
      const body = (await c.res.clone().json()) as Record<string, unknown>;
      const headers = new Headers(c.res.headers);
      headers.delete("content-length");
      c.res = new Response(
        JSON.stringify({ ...body, agentToolsVerify: urlToken }),
        { status: 402, headers },
      );
    } catch {
      // Keep the original challenge body if it is not JSON.
    }
  }

  const query = c.get("query");
  let transaction: string | null = null;

  const header = c.res.headers.get("PAYMENT-RESPONSE");
  if (header) {
    try {
      const receipt = decodePaymentResponseHeader(header) as {
        transaction?: unknown;
        success?: unknown;
      };
      if (typeof receipt.transaction === "string") {
        transaction = receipt.transaction;
      }
    } catch {
      transaction = null;
    }
  }

  if (transaction) {
    waitUntil(
      c,
      recordSettlement(c.env.ENRICH_CACHE, transaction, query),
    );
  }

  logEvent({
    request_id: requestId,
    query: queryLabel(query),
    status: c.res.status,
    latency_ms: Date.now() - startedAt,
    cached: Boolean(c.get("cached")),
    settled: transaction !== null,
  });
});

/* -------------------------------------------------------------------------- */
/* Existence check (before settlement: "no result, no charge")                */
/* -------------------------------------------------------------------------- */

app.use("/enrich", async (c, next) => {
  // Without a payment attempt there is nothing to settle, so the 402 challenge
  // is answered without spending an upstream call. A cache hit already proves
  // existence and is served as before.
  const attemptingPayment = Boolean(
    c.req.header("payment-signature") ?? c.req.header("x-payment"),
  );
  if (!attemptingPayment || c.get("cached")) {
    await next();
    return;
  }

  const query = c.get("query");
  if (!query) {
    await next();
    return;
  }

  const resolved = await lookupExistence(c.env.ENRICH_CACHE, query);
  if (!resolved.ok) {
    // 404 (no such company) or 503 (SIRENE down): returned without contacting
    // the facilitator, so the caller is never charged.
    return c.json(resolved.body, resolved.status);
  }

  c.set("resolved", resolved);
  await next();
});

/* -------------------------------------------------------------------------- */
/* x402 middleware                                                            */
/* -------------------------------------------------------------------------- */

app.use("/enrich", async (c, next) => {
  const stack = getPaymentStack(
    resolveNetwork(c.env.NETWORK),
    c.env.FACILITATOR_URL,
    priceFromAtomic(c.env.PRICE_USDC),
    c.env.MCP_URL ?? DEFAULT_MCP_URL,
  );

  try {
    await stack.init();
  } catch (error) {
    logEvent({
      level: "error",
      source: "facilitator",
      error: error instanceof Error ? error.message : "unknown",
    });
    return c.json(
      {
        error: "payment_unavailable",
        detail: "The payment facilitator is unavailable",
      },
      503,
    );
  }

  return stack.middleware(c, next);
});

/* -------------------------------------------------------------------------- */
/* Paid route                                                                 */
/* -------------------------------------------------------------------------- */

app.get("/enrich", async (c) => {
  const query = c.get("query");
  if (!query) {
    return c.json({ error: "internal_error" }, 500);
  }

  const cached = c.get("cached");
  if (cached) {
    // Paid for again (settled upstream), but no upstream call is made.
    return c.json(
      { ...cached.result, cached: true, timestamp: cached.stored_at },
      200,
    );
  }

  const resolved = c.get("resolved");
  if (!resolved) {
    // Any request that reaches the handler carries a payment signature, so the
    // pre-settlement middleware must have resolved the company.
    return c.json({ error: "internal_error" }, 500);
  }

  const result = await completeEnrichment(c.env, query, resolved);

  waitUntil(c, writeCache(c.env.ENRICH_CACHE, query, result));

  return c.json(result, 200);
});

/* -------------------------------------------------------------------------- */
/* Free endpoints                                                             */
/* -------------------------------------------------------------------------- */

// Service root: a small JSON document for humans, agents and directory
// ownership checks. `agentToolsVerify` is a public proof token (not a
// credential) that agent-tools.cloud reads from this URL.
app.get("/", (c) => {
  const origin = new URL(c.req.url).origin;
  const verify = c.env.AGENT_TOOLS_VERIFY?.trim();
  return c.json({
    name: "fr-company-enrichment",
    description:
      "Enrich a French company by domain or SIREN: legal identity, address, activity, financials, officers, LEI and VAT. Paid per call in USDC on Base via x402.",
    version: VERSION,
    documentation: `${origin}/llms.txt`,
    openapi: `${origin}/openapi.json`,
    manifest: `${origin}/.well-known/x402.json`,
    mcp: c.env.MCP_URL ?? DEFAULT_MCP_URL,
    health: `${origin}/health`,
    ...(verify ? { agentToolsVerify: verify } : {}),
  });
});

// Free preflight: format + checksum, then a real SIRENE lookup so an agent can
// confirm the company exists before paying. This is also the "no result, no
// charge" guarantee in miniature: a 404 here is exactly the 404 the paid route
// returns without settling.
app.get("/validate", async (c) => {
  const parsed = parseEnrichQuery({
    domain: c.req.queries("domain"),
    siren: c.req.queries("siren"),
    siret: c.req.queries("siret"),
  });

  if (!parsed.ok) {
    return c.json({ valid: false, error: "invalid_input", detail: parsed.detail }, 400);
  }

  const lookup = await lookupExistence(c.env.ENRICH_CACHE, parsed.query);

  if (!lookup.ok && lookup.status === 503) {
    return c.json(
      {
        valid: true,
        exists: null,
        ...parsed.query,
        error: "upstream_unavailable",
      },
      503,
    );
  }

  if (!lookup.ok) {
    return c.json(
      {
        valid: true,
        exists: false,
        ...parsed.query,
        error: "company_not_found",
      },
      404,
    );
  }

  const company = lookup.company;

  return c.json({
    valid: true,
    exists: true,
    ...parsed.query,
    // Small identity preview: enough to confirm the right company before
    // paying, without giving away the full paid enrichment.
    preview: {
      siren: company.siren,
      name: company.name,
      legal_form: company.legal_form,
      status: company.status,
      siret_siege: company.siret_siege,
    },
  });
});

app.get("/health", (c) =>
  c.json({ status: "ok", version: VERSION }),
);

function x402Manifest(c: Context<AppEnv>) {
  const origin = new URL(c.req.url).origin;
  const verify = c.env.AGENT_TOOLS_VERIFY?.trim();
  const mcp = c.env.MCP_URL ?? DEFAULT_MCP_URL;
  const network = resolveNetwork(c.env.NETWORK);
  const price = priceFromAtomic(c.env.PRICE_USDC);
  const atomic = c.env.PRICE_USDC?.trim() || "20000";
  const accepts = wireAccepts(network, atomic, mcp);

  return {
    x402Version: "2",
    name: "French Company Enrichment",
    description:
      "Enrich a French company by domain, SIREN or SIRET: legal identity, address, activity, financials, officers, LEI and VAT.",
    // Directories read `resources`/`endpoints` (not `services`). Both forms hit
    // the same handler and are genuinely distinct URLs, so each is advertised.
    resources: [
      {
        url: `${origin}/enrich?domain=airbus.com`,
        method: "GET",
        description:
          "Enrich by public domain name: SIREN, SIRET, legal form, status, address, NAF activity, financials, officers, LEI and VAT.",
        accepts,
      },
      {
        url: `${origin}/enrich?siren=552081317`,
        method: "GET",
        description:
          "Enrich by 9-digit SIREN (e.g. Airbus 552081317): same fields as the domain lookup.",
        accepts,
      },
      {
        url: `${origin}/enrich?siret=38347481400100`,
        method: "GET",
        description:
          "Enrich by 14-digit SIRET (e.g. Airbus headquarters 38347481400100): same fields plus establishment-specific data (address, type, NIC, date_debut).",
        accepts,
      },
    ],
    // Legacy `services` array, also read by some directories to count paid
    // resources. Keep one entry per query mode so the three modes are visible.
    services: [
      {
        name: "French Company Enrichment — domain lookup",
        description:
          "Enrich a French company by public domain name. Returns SIREN, SIRET, legal form, status, address, activity, financials, officers, LEI, VAT. Sources: SIRENE/INSEE, GLEIF, RDAP.",
        endpoint: "/enrich?domain=airbus.com",
        method: "GET",
        price,
        network: "base",
        asset: "USDC",
        payTo: PAY_TO,
        networkId: network,
        documentation: "/openapi.json",
      },
      {
        name: "French Company Enrichment — SIREN lookup",
        description:
          "Enrich a French company by 9-digit SIREN. Returns legal identity, address, activity, financials, officers, LEI, VAT. Sources: SIRENE/INSEE, GLEIF.",
        endpoint: "/enrich?siren=552081317",
        method: "GET",
        price,
        network: "base",
        asset: "USDC",
        payTo: PAY_TO,
        networkId: network,
        documentation: "/openapi.json",
      },
      {
        name: "French Company Enrichment — SIRET lookup",
        description:
          "Enrich a French establishment by 14-digit SIRET. Returns company data plus establishment details (address, type, NIC, date_debut). Sources: SIRENE/INSEE, GLEIF.",
        endpoint: "/enrich?siret=38347481400100",
        method: "GET",
        price,
        network: "base",
        asset: "USDC",
        payTo: PAY_TO,
        networkId: network,
        documentation: "/openapi.json",
      },
    ],
    mcp,
    openapi: "/openapi.json",
    llms: "/llms.txt",
    ...(verify ? { agentToolsVerify: verify } : {}),
  };
}

// `/.well-known/x402` (no extension) is the conventional discovery path;
// keep the `.json` alias that the manifest itself links to.
app.get("/.well-known/x402", (c) => c.json(x402Manifest(c)));
app.get("/.well-known/x402.json", (c) => c.json(x402Manifest(c)));

// Whole-host ownership proof for agent-tools.cloud (public token, not a
// secret). `/` and the x402 manifest carry the descriptor token; the dedicated
// well-known file carries the current claim token.
app.get("/.well-known/agent-tools-verify.txt", (c) => {
  const verify = (c.env.AGENT_TOOLS_CLAIM ?? c.env.AGENT_TOOLS_VERIFY)?.trim();
  if (!verify) return c.json({ error: "not_found" }, 404);
  return c.text(verify, 200, {
    "content-type": "text/plain; charset=utf-8",
    "cache-control": "public, max-age=300",
  });
});

app.get("/agent.json", (c) => {
  const origin = new URL(c.req.url).origin;
  return c.json({
    name: "fr-company-enrichment",
    version: VERSION,
    description: "French company data enrichment via x402",
    capabilities: ["company_enrichment", "siren_lookup", "lei_lookup"],
    payment: { protocol: "x402", network: "base", asset: "USDC" },
    mcp: c.env.MCP_URL ?? DEFAULT_MCP_URL,
    links: {
      openapi: `${origin}/openapi.json`,
      llms: `${origin}/llms.txt`,
      manifest: `${origin}/.well-known/x402.json`,
    },
    contact: origin,
  });
});

app.notFound((c) => c.json({ error: "not_found" }, 404));

app.onError((error, c) => {
  logEvent({
    level: "error",
    path: c.req.path,
    error: error instanceof Error ? error.message : "unknown",
  });
  return c.json({ error: "internal_error" }, 500);
});

export default app;
