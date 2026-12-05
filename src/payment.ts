/**
 * x402 payment configuration (USDC, exact scheme).
 *
 * IMPORTANT: the route uses the `upfront` payment flow, so the facilitator
 * settles *before* the handler runs. Enrichment data is never served before a
 * successful settlement (see `docs/security.md` §1).
 *
 * The resource server is initialized manually (instead of letting
 * `paymentMiddleware` do it) so that a facilitator outage or a capability
 * mismatch surfaces as a clean 503 instead of killing the isolate.
 */

import { HTTPFacilitatorClient } from "@x402/core/server";
import { ExactEvmScheme } from "@x402/evm/exact/server";
import {
  bazaarResourceServerExtension,
  declareDiscoveryExtension,
} from "@x402/extensions/bazaar";
import {
  paymentMiddlewareFromHTTPServer,
  x402HTTPResourceServer,
  x402ResourceServer,
} from "@x402/hono";
import type { MiddlewareHandler } from "hono";

/** Public receiving address. Hardcoded on purpose: it must never be misconfigured. */
export const PAY_TO = "0x5C153d500a2b781fc235cc2Bd91F148b16957166";

/** 0.02 USDC (6 decimals → 20000 base units). */
export const PRICE = "$0.02";

/** USDC on Base mainnet (6 decimals). Public, like `PAY_TO`. */
export const USDC_BASE = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";

/** USDC has 6 decimals. */
const USDC_DECIMALS = 6;

/**
 * Converts an atomic USDC amount (as stored in `PRICE_USDC`) to an x402 price.
 * `20000` → `$0.02`.
 */
export function priceFromAtomic(raw: string | undefined): string {
  const amount = Number(raw ?? "");
  if (!Number.isFinite(amount) || amount <= 0) return PRICE;
  return `$${amount / 10 ** USDC_DECIMALS}`;
}

/** CAIP-2 identifier for Base mainnet. */
export const BASE_MAINNET = "eip155:8453" as const;

/** CAIP-2 identifier for Base Sepolia (testnet). */
export const BASE_SEPOLIA = "eip155:84532" as const;

export type NetworkId = `${string}:${string}`;

/**
 * Maps the `NETWORK` var to CAIP-2.
 * Accepts legacy names (`base`, `base-sepolia`) and raw CAIP-2 ids.
 */
export function resolveNetwork(raw: string | undefined): NetworkId {
  const value = (raw ?? "base").trim().toLowerCase();
  if (value === "base" || value === "mainnet") return BASE_MAINNET;
  if (value === "base-sepolia" || value === "sepolia") return BASE_SEPOLIA;
  if (/^[a-z0-9-]+:[a-zA-Z0-9]+$/.test(value)) return value as NetworkId;
  return BASE_MAINNET;
}

/**
 * Facilitator that supports Base mainnet. `x402.org/facilitator` only
 * supports testnets, so it is not a valid default for production.
 */
export const DEFAULT_FACILITATOR_URL = "https://facilitator.payai.network";

export interface PaymentStack {
  middleware: MiddlewareHandler;
  /** Resolves when the facilitator capabilities are loaded. */
  init: () => Promise<void>;
}

/**
 * Logs every call made to the facilitator.
 *
 * A 402 served without a payment payload never reaches the facilitator, so a
 * logged call is exactly one of three things:
 *   - `getSupported` — capability handshake, once per isolate (cold start);
 *   - `verify`      — a client actually sent a payment signature;
 *   - `settle`      — that payment was accepted and is being settled on-chain.
 *
 * Without this, a cold start and a real payment attempt look identical in the
 * facilitator's dashboard, which makes "did anyone try to pay?" unanswerable.
 */
function instrumentFacilitator(client: HTTPFacilitatorClient): HTTPFacilitatorClient {
  const log = (fields: Record<string, unknown>): void => {
    console.log(JSON.stringify({ source: "facilitator", ...fields }));
  };

  const timed = async <T>(
    op: string,
    run: () => Promise<T>,
    summarize: (result: T) => Record<string, unknown>,
  ): Promise<T> => {
    const startedAt = Date.now();
    try {
      const result = await run();
      log({
        level: "info",
        op,
        ok: true,
        latency_ms: Date.now() - startedAt,
        ...summarize(result),
      });
      return result;
    } catch (error) {
      log({
        level: "error",
        op,
        ok: false,
        latency_ms: Date.now() - startedAt,
        error: error instanceof Error ? error.message : "unknown",
      });
      throw error;
    }
  };

  const supported = client.getSupported.bind(client);
  const verify = client.verify.bind(client);
  const settle = client.settle.bind(client);

  client.getSupported = () =>
    timed("getSupported", supported, (result) => ({
      kinds: Array.isArray(result.kinds) ? result.kinds.length : 0,
    }));

  client.verify = (paymentPayload, paymentRequirements) =>
    timed(
      "verify",
      () => verify(paymentPayload, paymentRequirements),
      (result) => ({
        valid: result.isValid,
        reason: result.invalidReason ?? null,
        payer: result.payer ?? null,
      }),
    );

  client.settle = (paymentPayload, paymentRequirements) =>
    timed(
      "settle",
      () => settle(paymentPayload, paymentRequirements),
      (result) => ({
        success: result.success,
        transaction: result.transaction ?? null,
        reason: result.errorReason ?? null,
        payer: result.payer ?? null,
      }),
    );

  return client;
}

const stacks = new Map<string, PaymentStack>();

/**
 * Scheme-level metadata attached to every accepted payment. `paymentFlow` is
 * ours; `mcpServer` is read by directories that link an x402 resource to the
 * MCP endpoint serving the same data.
 */
function acceptExtra(mcpUrl?: string) {
  return {
    paymentFlow: "upfront" as const,
    ...(mcpUrl ? { mcpServer: mcpUrl } : {}),
  };
}

/**
 * Payment terms in the x402 v2 wire shape, exactly as they appear in a 402
 * challenge or in a descriptor's `resources[].accepts`. Published by
 * `/.well-known/x402` so directories see the price and payee without probing.
 */
export function wireAccepts(
  network: NetworkId,
  atomicAmount: string,
  mcpUrl?: string,
) {
  return [
    {
      scheme: "exact",
      network,
      amount: atomicAmount,
      asset: USDC_BASE,
      payTo: PAY_TO,
      maxTimeoutSeconds: 60,
      extra: { name: "USD Coin", version: "2", ...acceptExtra(mcpUrl) },
    },
  ];
}

export function buildRoutes(network: NetworkId, price: string, mcpUrl?: string) {
  return {
    "GET /enrich": {
      accepts: [
        {
          scheme: "exact",
          price,
          network,
          payTo: PAY_TO,
          maxTimeoutSeconds: 60,
          // Settle before the handler runs: no data before payment clears.
          extra: acceptExtra(mcpUrl),
        },
      ],
      description:
        "French company enrichment by domain, SIREN or SIRET: legal identity, address, activity, financials, officers, LEI and VAT.",
      mimeType: "application/json",
      serviceName: "French Company Enrichment",
      tags: ["company-data", "france", "siren", "siret", "kyc", "enrichment"],
      // Bazaar discovery metadata (x402 v2 extension). Agents and directories
      // read it to build a valid call before paying; the CDP Bazaar validator
      // requires it. Text stays descriptive: it is screened for anything that
      // could read as an instruction to an agent.
      extensions: declareDiscoveryExtension({
        input: { domain: "airbus.com" },
        inputSchema: {
          properties: {
            domain: {
              type: "string",
              description:
                "Public domain name to look up, for example airbus.com. Provide exactly one of domain, siren or siret.",
            },
            siren: {
              type: "string",
              description:
                "9-digit French company identifier (SIREN), for example 552081317. Provide exactly one of domain, siren or siret.",
            },
            siret: {
              type: "string",
              description:
                "14-digit French establishment identifier (SIRET = SIREN + NIC), for example 38347481400100. Returns the company plus establishment details. Provide exactly one of domain, siren or siret.",
            },
          },
        },
        output: {
          example: {
            siren: "552081317",
            name: "AIRBUS",
            legal_form: "SA",
            status: "active",
            address: { postal_code: "31700", city: "BLAGNAC" },
            activity: { naf_code: "30.30Z", naf_label: "Construction aéronautique" },
            sources: [{ name: "sirene", matched: true }],
          },
        },
      }),
    },
  };
}

/** Builds (and memoizes per isolate) the x402 middleware + initializer. */
export function getPaymentStack(
  network: NetworkId,
  facilitatorUrl?: string,
  price: string = PRICE,
  mcpUrl?: string,
): PaymentStack {
  const url = facilitatorUrl || DEFAULT_FACILITATOR_URL;
  const key = `${network}|${url}|${price}|${mcpUrl ?? ""}`;

  const existing = stacks.get(key);
  if (existing) return existing;

  const facilitator = instrumentFacilitator(
    new HTTPFacilitatorClient({
      url,
      // Default is 90s, far longer than a request should ever wait.
      timeoutMs: 15_000,
    }),
  );
  const resourceServer = new x402ResourceServer(facilitator)
    .register(network, new ExactEvmScheme())
    // Fills `bazaar.info.input.method` from the request, which the CDP
    // Bazaar validator requires.
    .registerExtension(bazaarResourceServerExtension);
  const httpServer = new x402HTTPResourceServer(
    resourceServer,
    buildRoutes(network, price, mcpUrl),
  );

  const middleware = paymentMiddlewareFromHTTPServer(
    httpServer,
    undefined,
    undefined,
    false,
  );

  let initPromise: Promise<void> | null = null;
  const init = (): Promise<void> => {
    initPromise ??= httpServer.initialize().catch((error: unknown) => {
      initPromise = null;
      throw error;
    });
    return initPromise;
  };

  const stack: PaymentStack = { middleware, init };
  stacks.set(key, stack);
  return stack;
}
