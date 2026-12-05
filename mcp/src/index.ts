/**
 * French Company Enrichment — MCP server (separate Worker).
 *
 * A thin, stateless MCP server over Streamable HTTP. It never runs the
 * enrichment pipeline itself: every tool call is delegated to the main API
 * Worker (service binding in production, public `fetch()` in local dev), so all
 * CPU-heavy work stays off this Worker, whose free-tier limit is 10 ms of CPU.
 * (A public workers.dev → workers.dev fetch is rejected by Cloudflare with
 * error 1042, hence the binding.)
 *
 * Endpoint: POST /mcp
 * Tools:
 *   - enrich_company(domain | siren | siret, payment_signature?)
 *   - get_api_info()
 *   - validate_identifier(domain | siren | siret)   (free, no payment)
 *
 * Dual-era MCP server: it serves both the stateless `2026-07-28` revision
 * (per-request `_meta` + `server/discover`) and the legacy `initialize`
 * handshake revisions (2025-11-25 and earlier) on the same endpoint.
 */

import { Hono } from "hono";
import type { Context } from "hono";
import { cors } from "hono/cors";

const VERSION = "1.0.0";
const SERVER_NAME = "fr-company-enrichment";
const SERVER_TITLE = "French Company Enrichment";

// 2026-07-28 is the current (stateless) revision: version, client identity and
// capabilities travel in every request's `_meta`, and `server/discover`
// advertises what the server supports. Older clients still open with the
// legacy `initialize` handshake, which is served on the same endpoint.
const MODERN_PROTOCOL_VERSION = "2026-07-28";
const LATEST_LEGACY_PROTOCOL_VERSION = "2025-11-25";
const LEGACY_PROTOCOL_VERSIONS = [
  "2025-11-25",
  "2025-06-18",
  "2025-03-26",
  "2024-11-05",
];
const SUPPORTED_PROTOCOL_VERSIONS = [
  MODERN_PROTOCOL_VERSION,
  ...LEGACY_PROTOCOL_VERSIONS,
];
const SUPPORTED_PROTOCOL_VERSION_SET: ReadonlySet<string> = new Set(
  SUPPORTED_PROTOCOL_VERSIONS,
);
const LATEST_PROTOCOL_VERSION = MODERN_PROTOCOL_VERSION;

const META_VERSION_KEY = "io.modelcontextprotocol/protocolVersion";
const META_CLIENT_INFO_KEY = "io.modelcontextprotocol/clientInfo";
const META_SERVER_INFO_KEY = "io.modelcontextprotocol/serverInfo";

// Public ownership proof read by agent-tools.cloud when a service URL is
// claimed with the `mcp_resource` method.
const OWNERSHIP_RESOURCE_URI = "agent-tools://ownership";

const HEADER_MISMATCH = -32020;
const UNSUPPORTED_PROTOCOL_VERSION = -32022;

// tools/list is cacheable: the tool set is fixed for a deployment.
const LIST_TTL_MS = 3_600_000;

const DEFAULT_API_BASE_URL = "https://fr-company-enrichment.apiforge.workers.dev";
const API_TIMEOUT_MS = 30_000;
const USER_AGENT = "fr-company-enrichment-mcp/1.0";

const INSTRUCTIONS =
  "Use enrich_company with exactly one of `domain` (e.g. airbus.com), `siren` " +
  "(9 digits) or `siret` (14 digits). The API is paid in USDC on Base via x402 " +
  "v2: the first call returns a payment challenge, pay it with an x402 client, " +
  "then call again with `payment_signature` set to the client's " +
  "PAYMENT-SIGNATURE value. validate_identifier checks a domain, SIREN or SIRET " +
  "for free before you pay. get_api_info returns the price, network, asset, " +
  "payTo address and links.";

type Json = Record<string, unknown>;
type RpcId = string | number | null;

type ToolResult = {
  content: Array<{ type: "text"; text: string }>;
  structuredContent?: Json;
  isError?: boolean;
};

interface Env {
  API?: Fetcher;
  API_BASE_URL?: string;
  /** Public agent-tools.cloud claim token (not a secret). */
  AGENT_TOOLS_CLAIM?: string;
  /** Token for a service-URL claim, served through the ownership resource. */
  AGENT_TOOLS_URL_TOKEN?: string;
  [key: string]: unknown;
}

/* -------------------------------------------------------------------------- */
/* Helpers                                                                    */
/* -------------------------------------------------------------------------- */

function isObject(value: unknown): value is Json {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : "unknown error";
}

function apiBaseUrl(env: Env): string {
  const configured =
    typeof env.API_BASE_URL === "string" && env.API_BASE_URL.trim() !== ""
      ? env.API_BASE_URL.trim()
      : DEFAULT_API_BASE_URL;
  return configured.replace(/\/+$/, "");
}

function ownershipToken(env: Env): string {
  const raw = env.AGENT_TOOLS_URL_TOKEN ?? env.AGENT_TOOLS_CLAIM;
  return typeof raw === "string" ? raw.trim() : "";
}

function ownershipDocument(env: Env): Json | null {
  const token = ownershipToken(env);
  return token === "" ? null : { agentToolsVerify: token };
}

function decodeBase64Json(value: string): Json | null {
  try {
    const normalized = value.replace(/-/g, "+").replace(/_/g, "/");
    const padded = normalized + "=".repeat((4 - (normalized.length % 4)) % 4);
    const parsed: unknown = JSON.parse(atob(padded));
    return isObject(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

async function readJson(response: Response): Promise<unknown> {
  const text = await response.text();
  if (text === "") return null;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return { raw: text.slice(0, 2_000) };
  }
}

async function fetchApi(
  env: Env,
  path: string,
  headers: Record<string, string> = {},
  clientIp?: string,
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), API_TIMEOUT_MS);
  try {
    const requestHeaders = new Headers({
      accept: "application/json",
      "user-agent": USER_AGENT,
      ...headers,
    });

    // Service-binding calls do not always carry the client IP: forward it so
    // the API rate-limits per agent instead of pooling every MCP caller.
    if (
      env.API &&
      clientIp !== undefined &&
      clientIp !== "" &&
      clientIp !== "unknown" &&
      !requestHeaders.has("x-forwarded-for")
    ) {
      requestHeaders.set("x-forwarded-for", clientIp);
    }

    const request = new Request(`${apiBaseUrl(env)}${path}`, {
      headers: requestHeaders,
      signal: controller.signal,
    });

    // Prefer the service binding: workers.dev → workers.dev public fetches are
    // rejected by Cloudflare with error 1042. The public fetch remains the
    // local-dev fallback (wrangler dev without the binding).
    return env.API ? await env.API.fetch(request) : await fetch(request);
  } finally {
    clearTimeout(timer);
  }
}

function textResult(
  text: string,
  structuredContent?: Json,
  isError = false,
): ToolResult {
  return {
    content: [{ type: "text", text }],
    ...(structuredContent ? { structuredContent } : {}),
    ...(isError ? { isError: true } : {}),
  };
}

/* -------------------------------------------------------------------------- */
/* Tools                                                                      */
/* -------------------------------------------------------------------------- */

const TOOLS = [
  {
    name: "enrich_company",
    title: "Enrich a French company",
    description:
      "Enrich a French company by public domain name, 9-digit SIREN or " +
      "14-digit SIRET. Returns legal identity (SIREN, SIRET, legal form, " +
      "status), address, NAF activity, financials, officers, LEI and VAT " +
      "number. Paid: 0.02 USDC on Base via x402. Without `payment_signature` " +
      "the tool returns the x402 payment challenge instead of data; pay it " +
      "with an x402 client and call again with the base64 PAYMENT-SIGNATURE " +
      "value.",
    inputSchema: {
      type: "object",
      properties: {
        domain: {
          type: "string",
          description:
            "Public domain name, e.g. airbus.com. IPs and internal hosts are rejected.",
        },
        siren: {
          type: "string",
          pattern: "^[0-9]{9}$",
          description: "Nine-digit SIREN, e.g. 383474814.",
        },
        siret: {
          type: "string",
          pattern: "^[0-9]{14}$",
          description:
            "Fourteen-digit SIRET (SIREN + NIC), e.g. 38347481400100. Adds establishment details to the response.",
        },
        payment_signature: {
          type: "string",
          description:
            "Optional base64 PAYMENT-SIGNATURE header value produced by an x402 v2 client from the 402 challenge.",
        },
      },
      additionalProperties: false,
      anyOf: [
        { required: ["domain"] },
        { required: ["siren"] },
        { required: ["siret"] },
      ],
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
  },
  {
    name: "get_api_info",
    title: "Get API details and payment terms",
    description:
      "Return the French Company Enrichment API price, network, asset, payTo " +
      "address, data sources and links (OpenAPI, llms.txt, x402 manifest). Free.",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
  },
  {
    name: "validate_identifier",
    title: "Validate a domain, SIREN or SIRET before paying",
    description:
      "Free preflight for a domain name, 9-digit SIREN or 14-digit SIRET: " +
      "normalizes it, rejects IP addresses, internal hostnames, non-public " +
      "TLDs, placeholders and invalid SIREN/SIRET checksums, then resolves the " +
      "company through SIRENE. Returns 200 with an identity preview when the " +
      "company exists and 404 when it does not. Use it before `enrich_company` " +
      "so a malformed or unknown identifier never costs a paid call.",
    inputSchema: {
      type: "object",
      properties: {
        domain: {
          type: "string",
          description:
            "Public domain name to check, e.g. airbus.com or https://www.airbus.com/contact.",
        },
        siren: {
          type: "string",
          pattern: "^[0-9]{9}$",
          description: "Nine-digit SIREN to check, e.g. 383474814.",
        },
        siret: {
          type: "string",
          pattern: "^[0-9]{14}$",
          description: "Fourteen-digit SIRET to check, e.g. 38347481400100.",
        },
      },
      additionalProperties: false,
      anyOf: [
        { required: ["domain"] },
        { required: ["siren"] },
        { required: ["siret"] },
      ],
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
  },
] as const;

async function enrichTool(
  env: Env,
  args: Json,
  clientIp?: string,
): Promise<ToolResult> {
  const domain = typeof args.domain === "string" ? args.domain.trim() : "";
  const siren = typeof args.siren === "string" ? args.siren.trim() : "";
  const siret = typeof args.siret === "string" ? args.siret.trim() : "";
  const signature =
    typeof args.payment_signature === "string"
      ? args.payment_signature.trim()
      : "";

  const provided = [
    domain === "" ? null : ["domain", domain],
    siren === "" ? null : ["siren", siren],
    siret === "" ? null : ["siret", siret],
  ].filter((entry): entry is [string, string] => entry !== null);

  if (provided.length !== 1) {
    return textResult(
      "Provide exactly one of `domain`, `siren` or `siret`.",
      { error: "invalid_arguments" },
      true,
    );
  }

  const params = new URLSearchParams();
  const [paramName, paramValue] = provided[0]!;
  params.set(paramName, paramValue);

  let response: Response;
  try {
    response = await fetchApi(
      env,
      `/enrich?${params.toString()}`,
      signature === "" ? {} : { "PAYMENT-SIGNATURE": signature },
      clientIp,
    );
  } catch (error) {
    return textResult(
      `Network error while calling the enrichment API: ${errorMessage(error)}`,
      { error: "network_error" },
      true,
    );
  }

  if (response.status === 402) {
    const header = response.headers.get("PAYMENT-REQUIRED") ?? "";
    const challenge = header === "" ? null : decodeBase64Json(header);
    const accepts =
      challenge && Array.isArray(challenge.accepts) && isObject(challenge.accepts[0])
        ? challenge.accepts[0]
        : null;

    const terms = accepts
      ? [
          `network: ${String(accepts.network ?? "eip155:8453")}`,
          `amount: ${String(accepts.amount ?? "20000")} (0.02 USDC, 6 decimals)`,
          `asset: ${String(accepts.asset ?? "")}`,
          `payTo: ${String(accepts.payTo ?? "")}`,
        ].join("\n")
      : "see the challenge below";

    return textResult(
      [
        "Payment required: this endpoint costs 0.02 USDC on Base via x402 v2.",
        terms,
        "",
        "Pay with an x402 v2 client (for example @x402/fetch) and call",
        "enrich_company again with `payment_signature` set to the base64",
        "PAYMENT-SIGNATURE value that client produced.",
      ].join("\n"),
      {
        payment_required: true,
        status: 402,
        requirements: accepts,
        challenge,
        payment_required_header: header === "" ? null : header,
      },
    );
  }

  const body = await readJson(response);

  if (!response.ok) {
    const error = isObject(body) ? body : { raw: body };
    const detail =
      isObject(body) && typeof body.error === "string" ? body.error : "http_error";
    return textResult(
      `HTTP ${response.status} from the enrichment API (${detail}).`,
      { status: response.status, ...error },
      true,
    );
  }

  return textResult(
    JSON.stringify(body, null, 2),
    isObject(body) ? body : { result: body },
  );
}

async function infoTool(env: Env, origin: string): Promise<ToolResult> {
  const [manifest, health] = await Promise.allSettled([
    fetchApi(env, "/.well-known/x402.json").then((response) =>
      response.ok ? readJson(response) : null,
    ),
    fetchApi(env, "/health").then((response) =>
      response.ok ? readJson(response) : null,
    ),
  ]);

  const manifestValue = manifest.status === "fulfilled" ? manifest.value : null;
  const healthValue = health.status === "fulfilled" ? health.value : null;

  if (manifestValue === null && healthValue === null) {
    return textResult(
      "The enrichment API is unreachable right now. Try again later.",
      { error: "upstream_unavailable" },
      true,
    );
  }

  const base = apiBaseUrl(env);
  const info: Json = {
    name: SERVER_TITLE,
    base_url: base,
    health: healthValue,
    manifest: manifestValue,
    mcp_endpoint: `${origin}/mcp`,
    links: {
      openapi: `${base}/openapi.json`,
      llms: `${base}/llms.txt`,
      manifest: `${base}/.well-known/x402.json`,
    },
  };

  return textResult(JSON.stringify(info, null, 2), info);
}

async function validateTool(
  env: Env,
  args: Json,
  clientIp?: string,
): Promise<ToolResult> {
  const domain = typeof args.domain === "string" ? args.domain.trim() : "";
  const siren = typeof args.siren === "string" ? args.siren.trim() : "";
  const siret = typeof args.siret === "string" ? args.siret.trim() : "";

  const provided = [
    domain === "" ? null : ["domain", domain],
    siren === "" ? null : ["siren", siren],
    siret === "" ? null : ["siret", siret],
  ].filter((entry): entry is [string, string] => entry !== null);

  if (provided.length !== 1) {
    return textResult(
      "Provide exactly one of `domain`, `siren` or `siret`.",
      { error: "invalid_arguments" },
      true,
    );
  }

  const query = new URLSearchParams();
  const [paramName, paramValue] = provided[0]!;
  query.set(paramName, paramValue);

  const response = await fetchApi(env, `/validate?${query}`, {}, clientIp);
  const body = await readJson(response);
  const result = isObject(body) ? body : { valid: false, error: "invalid_input" };

  if (response.status === 400 || response.status === 404) {
    // Rejected input and "no such company" are both useful answers, not tool
    // failures: a 404 is exactly the case where paying would be pointless.
    return textResult(JSON.stringify(result, null, 2), result);
  }
  if (response.status === 503) {
    return textResult(
      "The SIRENE registry is unavailable right now. Try again later; you were not charged.",
      { error: "upstream_unavailable" },
      true,
    );
  }
  if (!response.ok) {
    return textResult(
      "The validation service is unreachable right now. Try again later.",
      { error: "upstream_unavailable" },
      true,
    );
  }
  return textResult(JSON.stringify(result, null, 2), result);
}

async function runTool(
  name: string,
  args: Json,
  env: Env,
  origin: string,
  clientIp?: string,
): Promise<ToolResult> {
  switch (name) {
    case "enrich_company":
      return enrichTool(env, args, clientIp);
    case "validate_identifier":
      return validateTool(env, args, clientIp);
    case "get_api_info":
      return infoTool(env, origin);
    default:
      return textResult(`Unknown tool: ${name}`, { error: "unknown_tool" }, true);
  }
}

/* -------------------------------------------------------------------------- */
/* JSON-RPC                                                                   */
/* -------------------------------------------------------------------------- */

function serverInfo(): Json {
  return { name: SERVER_NAME, title: SERVER_TITLE, version: VERSION };
}

/**
 * Modern (2026-07-28) results carry `resultType` and the server identity in
 * `_meta`. Legacy clients ignore unknown fields, so the same envelope is safe
 * for both eras and avoids tracking which revision a session negotiated.
 */
function withResultMeta(result: Json): Json {
  const meta = isObject(result["_meta"]) ? result["_meta"] : {};
  return {
    ...result,
    resultType: "complete",
    _meta: { ...meta, [META_SERVER_INFO_KEY]: serverInfo() },
  };
}

function rpcResult(id: RpcId, result: Json) {
  return { jsonrpc: "2.0", id, result: withResultMeta(result) };
}

function rpcError(
  id: RpcId,
  code: number,
  message: string,
  data?: unknown,
) {
  return {
    jsonrpc: "2.0",
    id,
    error: data === undefined ? { code, message } : { code, message, data },
  };
}

function parseId(value: unknown): RpcId {
  if (typeof value === "string" || typeof value === "number") return value;
  return null;
}

/** Decode the `=?base64?...?=` sentinel the modern transport allows for headers. */
function decodeHeaderValue(value: string): string {
  const trimmed = value.trim();
  if (!trimmed.startsWith("=?base64?") || !trimmed.endsWith("?=")) {
    return trimmed;
  }
  try {
    const bytes = Uint8Array.from(atob(trimmed.slice(9, -2)), (char) =>
      char.charCodeAt(0),
    );
    return new TextDecoder().decode(bytes);
  } catch {
    return trimmed;
  }
}

const app = new Hono<{ Bindings: Env }>();

app.use(
  "*",
  cors({
    origin: "*",
    allowMethods: ["GET", "POST", "DELETE", "OPTIONS"],
    allowHeaders: [
      "Content-Type",
      "Accept",
      "Mcp-Session-Id",
      "MCP-Protocol-Version",
      "Mcp-Method",
      "Mcp-Name",
      "PAYMENT-SIGNATURE",
      "X-PAYMENT",
    ],
    exposeHeaders: ["Mcp-Session-Id", "PAYMENT-REQUIRED", "PAYMENT-RESPONSE"],
    maxAge: 600,
  }),
);

app.post("/mcp", async (c) => {
  const accept = c.req.header("accept") ?? "";
  if (
    accept !== "" &&
    !accept.includes("application/json") &&
    !accept.includes("text/event-stream") &&
    !accept.includes("*/*")
  ) {
    return c.json(
      rpcError(
        null,
        -32000,
        "Not Acceptable: send an Accept header including application/json or text/event-stream",
      ),
      406,
    );
  }

  let payload: unknown;
  try {
    payload = await c.req.json();
  } catch {
    return c.json(rpcError(null, -32700, "Parse error"), 400);
  }

  if (Array.isArray(payload)) {
    return c.json(
      rpcError(null, -32600, "Batch requests are not supported"),
      400,
    );
  }

  if (!isObject(payload) || payload.jsonrpc !== "2.0") {
    return c.json(rpcError(null, -32600, "Invalid Request"), 400);
  }

  const id = payload.id === undefined ? null : parseId(payload.id);
  const isNotification = payload.id === undefined || payload.id === null;
  const method = typeof payload.method === "string" ? payload.method : "";
  const params = isObject(payload.params) ? payload.params : {};

  if (isNotification) {
    // notifications/initialized, notifications/cancelled, notifications/progress…
    return c.body(null, 202);
  }

  if (method === "") {
    return c.json(rpcError(id, -32600, "Invalid Request: missing method"), 400);
  }

  // Dual-era version detection. A modern request declares its revision in
  // `_meta` (and mirrors it into the MCP-Protocol-Version header); a legacy
  // request only declares it in the `initialize` params.
  const meta = isObject(params["_meta"]) ? params["_meta"] : {};
  const metaVersion =
    typeof meta[META_VERSION_KEY] === "string"
      ? (meta[META_VERSION_KEY] as string).trim()
      : "";
  const headerVersion = (c.req.header("mcp-protocol-version") ?? "").trim();
  const requestedVersion = metaVersion || headerVersion;
  const modern = requestedVersion === MODERN_PROTOCOL_VERSION;

  if (
    requestedVersion !== "" &&
    !SUPPORTED_PROTOCOL_VERSION_SET.has(requestedVersion)
  ) {
    return c.json(
      rpcError(
        id,
        UNSUPPORTED_PROTOCOL_VERSION,
        "Unsupported protocol version",
        {
          supported: SUPPORTED_PROTOCOL_VERSIONS,
          requested: requestedVersion,
        },
      ),
      400,
    );
  }

  if (metaVersion !== "" && headerVersion !== "" && metaVersion !== headerVersion) {
    return c.json(
      rpcError(
        id,
        HEADER_MISMATCH,
        `Header mismatch: MCP-Protocol-Version '${headerVersion}' does not match body value '${metaVersion}'`,
      ),
      400,
    );
  }

  // The modern transport mirrors routing fields into headers. Reject values
  // that contradict the body (a routing/execution split is a security issue);
  // tolerate a client that omits them, so older SDKs keep working.
  const headerMethod = (c.req.header("mcp-method") ?? "").trim();
  if (headerMethod !== "" && headerMethod !== method) {
    return c.json(
      rpcError(
        id,
        HEADER_MISMATCH,
        `Header mismatch: Mcp-Method '${headerMethod}' does not match body value '${method}'`,
      ),
      400,
    );
  }
  const headerName = (c.req.header("mcp-name") ?? "").trim();
  if (headerName !== "" && method === "tools/call") {
    const bodyName = typeof params.name === "string" ? params.name : "";
    if (decodeHeaderValue(headerName) !== bodyName) {
      return c.json(
        rpcError(
          id,
          HEADER_MISMATCH,
          `Header mismatch: Mcp-Name '${headerName}' does not match body value '${bodyName}'`,
        ),
        400,
      );
    }
  }

  switch (method) {
    // Modern revision: the mandatory stateless discovery RPC. It is also the
    // era probe clients use before deciding whether to open a legacy session.
    case "server/discover":
      return c.json(
        rpcResult(id, {
          supportedVersions: SUPPORTED_PROTOCOL_VERSIONS,
          capabilities: { tools: {}, resources: {} },
          instructions: INSTRUCTIONS,
          ttlMs: LIST_TTL_MS,
          cacheScope: "public",
        }),
      );

    case "initialize": {
      const requested =
        typeof params.protocolVersion === "string"
          ? params.protocolVersion.trim()
          : "";
      // Echo a revision both sides know (including the modern one, which this
      // server also serves); otherwise fall back to the newest legacy
      // revision, since an `initialize` client speaks the handshake era.
      const protocolVersion = SUPPORTED_PROTOCOL_VERSION_SET.has(requested)
        ? requested
        : LATEST_LEGACY_PROTOCOL_VERSION;

      c.header("Mcp-Session-Id", crypto.randomUUID());
      return c.json(
        rpcResult(id, {
          protocolVersion,
          capabilities: { tools: { listChanged: false }, resources: {} },
          serverInfo: serverInfo(),
          instructions: INSTRUCTIONS,
        }),
      );
    }

    case "ping":
      return c.json(rpcResult(id, {}));

    case "resources/list":
      return c.json(
        rpcResult(id, {
          resources:
            ownershipToken(c.env) === ""
              ? []
              : [
                  {
                    uri: OWNERSHIP_RESOURCE_URI,
                    name: "ownership",
                    title: "Ownership proof",
                    description:
                      "Public agent-tools.cloud ownership proof for this MCP endpoint.",
                    mimeType: "application/json",
                  },
                ],
        }),
      );

    case "resources/read": {
      const uri = typeof params.uri === "string" ? params.uri.trim() : "";
      const document = ownershipDocument(c.env);
      if (uri !== OWNERSHIP_RESOURCE_URI || document === null) {
        return c.json(
          rpcError(id, -32002, "Resource not found", {
            uri: OWNERSHIP_RESOURCE_URI,
          }),
          modern ? 404 : 200,
        );
      }
      return c.json(
        rpcResult(id, {
          contents: [
            {
              uri: OWNERSHIP_RESOURCE_URI,
              mimeType: "application/json",
              text: JSON.stringify(document),
            },
          ],
        }),
      );
    }

    case "tools/list":
      return c.json(
        rpcResult(id, {
          tools: TOOLS,
          ttlMs: LIST_TTL_MS,
          cacheScope: "public",
        }),
      );

    case "tools/call": {
      const name = typeof params.name === "string" ? params.name : "";
      if (name === "") {
        return c.json(
          rpcError(id, -32602, "Invalid params: missing tool name"),
          400,
        );
      }
      const args = isObject(params.arguments) ? params.arguments : {};
      const clientIp = c.req.header("cf-connecting-ip")?.trim();

      try {
        return c.json(
          rpcResult(
            id,
            await runTool(
              name,
              args,
              c.env,
              new URL(c.req.url).origin,
              clientIp,
            ),
          ),
        );
      } catch (error) {
        return c.json(
          rpcResult(
            id,
            textResult(
              `Tool execution failed: ${errorMessage(error)}`,
              { error: "internal_error" },
              true,
            ),
          ),
        );
      }
    }

    default:
      // Modern transport: an unimplemented RPC is 404 so a client can tell it
      // apart from a legacy server that does not host the modern endpoint.
      return c.json(
        rpcError(id, -32601, `Method not found: ${method}`),
        modern ? 404 : 200,
      );
  }
});

app.get("/mcp", (c) => {
  // A JSON GET is a discovery probe (e.g. an agent-tools `url_descriptor`
  // claim on this exact URL), not an SSE stream request. Answer it with a
  // small public document so the claim has something to verify.
  const accept = (c.req.header("accept") ?? "").toLowerCase();
  if (accept.includes("application/json") && !accept.includes("text/event-stream")) {
    const token = ownershipToken(c.env);
    return c.json({
      name: SERVER_NAME,
      title: SERVER_TITLE,
      transport: "streamable-http",
      endpoint: `${new URL(c.req.url).origin}/mcp`,
      ...(token === "" ? {} : { agentToolsVerify: token }),
    });
  }
  c.header("Allow", "POST, DELETE");
  return c.text(
    "This MCP server uses Streamable HTTP without server-initiated SSE streams. POST JSON-RPC to /mcp.",
    405,
  );
});

app.delete("/mcp", (c) => c.body(null, 204));

/* -------------------------------------------------------------------------- */
/* Discovery                                                                  */
/* -------------------------------------------------------------------------- */

function serverCard(c: Context<{ Bindings: Env }>) {
  const origin = new URL(c.req.url).origin;
  const base = apiBaseUrl(c.env);
  return {
    name: SERVER_NAME,
    title: SERVER_TITLE,
    version: VERSION,
    description:
      "Enrich French companies by domain, SIREN or SIRET (legal identity, financials, officers, LEI, VAT). Paid per call in USDC on Base via x402.",
    protocolVersion: LATEST_PROTOCOL_VERSION,
    protocolVersions: SUPPORTED_PROTOCOL_VERSIONS,
    transport: {
      type: "streamable-http",
      endpoint: `${origin}/mcp`,
      methods: ["POST", "GET", "DELETE"],
      stateless: true,
      discovery: "server/discover",
    },
    tools: TOOLS.map((tool) => ({
      name: tool.name,
      title: tool.title,
      description: tool.description,
    })),
    ...(ownershipToken(c.env) === ""
      ? {}
      : {
          // Public proof for a service-URL claim on the card URL itself
          // (method `url_descriptor`). Host and /mcp claims use the verify
          // file and the ownership resource instead.
          agentToolsVerify: ownershipToken(c.env),
          resources: [
            {
              uri: OWNERSHIP_RESOURCE_URI,
              name: "ownership",
              mimeType: "application/json",
              description:
                "Public agent-tools.cloud ownership proof for this MCP endpoint.",
            },
          ],
        }),
    api: {
      base_url: base,
      openapi: `${base}/openapi.json`,
      llms: `${base}/llms.txt`,
      x402: `${base}/.well-known/x402.json`,
    },
    payment: {
      protocol: "x402",
      version: 2,
      network: "eip155:8453",
      asset: "USDC",
      amount: "20000",
      payTo: "0x5C153d500a2b781fc235cc2Bd91F148b16957166",
    },
  };
}

app.get("/", (c) => c.json(serverCard(c)));

app.get("/.well-known/mcp.json", (c) => c.json(serverCard(c)));

// Public agent-tools.cloud ownership proof (not a secret).
app.get("/.well-known/agent-tools-verify.txt", (c) => {
  const token =
    typeof c.env.AGENT_TOOLS_CLAIM === "string"
      ? c.env.AGENT_TOOLS_CLAIM.trim()
      : "";
  if (!token) return c.json({ error: "not_found" }, 404);
  return c.text(token, 200, {
    "content-type": "text/plain; charset=utf-8",
    "cache-control": "public, max-age=300",
  });
});

app.get("/health", (c) => {
  const token = ownershipToken(c.env);
  return c.json({
    status: "ok",
    version: VERSION,
    upstream: apiBaseUrl(c.env),
    // Public agent-tools.cloud proof, so a `url_descriptor` claim on any JSON
    // document of this host can be verified (the token is not a secret).
    ...(token === "" ? {} : { agentToolsVerify: token }),
  });
});

app.get("/llms.txt", async (c) => {
  try {
    const response = await fetchApi(c.env, "/llms.txt");
    if (!response.ok) {
      return c.text("Upstream llms.txt unavailable", 502);
    }
    return c.text(await response.text(), 200, {
      "content-type": "text/plain; charset=utf-8",
      "cache-control": "public, max-age=3600",
    });
  } catch {
    return c.text("Upstream llms.txt unavailable", 502);
  }
});

app.notFound((c) => c.json({ error: "not_found" }, 404));

app.onError((error, c) => {
  console.error(
    JSON.stringify({
      level: "error",
      path: c.req.path,
      error: errorMessage(error),
    }),
  );
  return c.json({ error: "internal_error" }, 500);
});

export default app;
