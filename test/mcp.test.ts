import { afterEach, describe, expect, it, vi } from "vitest";

import mcp from "../mcp/src/index";

const env = { API_BASE_URL: "https://api.test" };

function jsonResponse(body: unknown, init: ResponseInit = {}): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "content-type": "application/json" },
    ...init,
  });
}

function rpc(body: unknown, headers: Record<string, string> = {}) {
  return mcp.request(
    "/mcp",
    {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        ...headers,
      },
      body: JSON.stringify(body),
    },
    env,
  );
}

function callTool(name: string, args: Record<string, unknown>, id = 7) {
  return rpc({
    jsonrpc: "2.0",
    id,
    method: "tools/call",
    params: { name, arguments: args },
  });
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("MCP lifecycle", () => {
  it("answers initialize and returns a session id", async () => {
    const response = await rpc({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "vitest", version: "1.0.0" },
      },
    });

    expect(response.status).toBe(200);
    expect(response.headers.get("mcp-session-id")).toBeTruthy();

    const body = (await response.json()) as any;
    expect(body.jsonrpc).toBe("2.0");
    expect(body.id).toBe(1);
    expect(body.result.protocolVersion).toBe("2025-06-18");
    expect(body.result.capabilities.tools).toBeDefined();
    expect(body.result.serverInfo).toMatchObject({
      name: "fr-company-enrichment",
      version: "1.0.0",
    });
    expect(body.result.instructions).toContain("x402");
  });

  it("falls back to the latest legacy protocol version when the client asks for an unknown one", async () => {
    const response = await rpc({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "1999-01-01" },
    });
    const body = (await response.json()) as any;
    expect(body.result.protocolVersion).toBe("2025-11-25");
  });

  it("negotiates the modern protocol version when asked for it", async () => {
    const response = await rpc({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2026-07-28" },
    });
    const body = (await response.json()) as any;
    expect(body.result.protocolVersion).toBe("2026-07-28");
    expect(body.result.resultType).toBe("complete");
  });

  it("implements server/discover for the modern revision", async () => {
    const response = await rpc(
      {
        jsonrpc: "2.0",
        id: 11,
        method: "server/discover",
        params: {
          _meta: {
            "io.modelcontextprotocol/protocolVersion": "2026-07-28",
            "io.modelcontextprotocol/clientInfo": {
              name: "vitest",
              version: "1.0.0",
            },
            "io.modelcontextprotocol/clientCapabilities": {},
          },
        },
      },
      {
        "mcp-protocol-version": "2026-07-28",
        "mcp-method": "server/discover",
      },
    );

    expect(response.status).toBe(200);
    const body = (await response.json()) as any;
    expect(body.result.resultType).toBe("complete");
    expect(body.result.supportedVersions).toContain("2026-07-28");
    expect(body.result.supportedVersions).toContain("2025-11-25");
    expect(body.result.capabilities.tools).toBeDefined();
    expect(body.result._meta["io.modelcontextprotocol/serverInfo"]).toMatchObject({
      name: "fr-company-enrichment",
    });
    expect(body.result.ttlMs).toBeGreaterThan(0);
  });

  it("rejects an unsupported modern protocol version", async () => {
    const response = await rpc(
      {
        jsonrpc: "2.0",
        id: 12,
        method: "tools/list",
        params: {
          _meta: { "io.modelcontextprotocol/protocolVersion": "1900-01-01" },
        },
      },
      { "mcp-protocol-version": "1900-01-01" },
    );

    expect(response.status).toBe(400);
    const body = (await response.json()) as any;
    expect(body.error.code).toBe(-32022);
    expect(body.error.data.supported).toContain("2026-07-28");
    expect(body.error.data.requested).toBe("1900-01-01");
  });

  it("rejects mismatched transport headers", async () => {
    const mismatch = await rpc(
      {
        jsonrpc: "2.0",
        id: 13,
        method: "tools/list",
        params: {
          _meta: { "io.modelcontextprotocol/protocolVersion": "2026-07-28" },
        },
      },
      {
        "mcp-protocol-version": "2025-06-18",
        "mcp-method": "tools/list",
      },
    );
    expect(mismatch.status).toBe(400);
    expect(((await mismatch.json()) as any).error.code).toBe(-32020);

    const wrongMethod = await rpc(
      { jsonrpc: "2.0", id: 14, method: "tools/list" },
      { "mcp-method": "tools/call" },
    );
    expect(wrongMethod.status).toBe(400);
    expect(((await wrongMethod.json()) as any).error.code).toBe(-32020);

    const wrongName = await rpc(
      {
        jsonrpc: "2.0",
        id: 15,
        method: "tools/call",
        params: { name: "enrich_company", arguments: {} },
      },
      { "mcp-name": "get_api_info" },
    );
    expect(wrongName.status).toBe(400);
    expect(((await wrongName.json()) as any).error.code).toBe(-32020);
  });

  it("adds modern result metadata and cache hints to tools/list", async () => {
    const response = await rpc(
      {
        jsonrpc: "2.0",
        id: 16,
        method: "tools/list",
        params: {
          _meta: { "io.modelcontextprotocol/protocolVersion": "2026-07-28" },
        },
      },
      {
        "mcp-protocol-version": "2026-07-28",
        "mcp-method": "tools/list",
      },
    );
    const body = (await response.json()) as any;
    expect(body.result.resultType).toBe("complete");
    expect(body.result.cacheScope).toBe("public");
    expect(body.result.ttlMs).toBeGreaterThan(0);
    expect(body.result._meta["io.modelcontextprotocol/serverInfo"].version).toBe(
      "1.0.0",
    );
  });

  it("returns 404 for unknown methods on modern requests", async () => {
    const response = await rpc(
      {
        jsonrpc: "2.0",
        id: 17,
        method: "prompts/list",
        params: {
          _meta: { "io.modelcontextprotocol/protocolVersion": "2026-07-28" },
        },
      },
      { "mcp-protocol-version": "2026-07-28" },
    );
    expect(response.status).toBe(404);
    expect(((await response.json()) as any).error.code).toBe(-32601);
  });

  it("accepts notifications with 202", async () => {
    const response = await rpc({
      jsonrpc: "2.0",
      method: "notifications/initialized",
    });
    expect(response.status).toBe(202);
    await expect(response.text()).resolves.toBe("");
  });

  it("lists the tools with JSON schemas", async () => {
    const response = await rpc({ jsonrpc: "2.0", id: 2, method: "tools/list" });
    const body = (await response.json()) as any;

    expect(body.result.tools.map((tool: any) => tool.name)).toEqual([
      "enrich_company",
      "get_api_info",
      "validate_identifier",
    ]);
    const enrich = body.result.tools[0];
    expect(enrich.inputSchema.properties.domain.type).toBe("string");
    expect(enrich.inputSchema.properties.siren.type).toBe("string");
    expect(enrich.inputSchema.properties.siret.type).toBe("string");
    expect(enrich.inputSchema.properties.payment_signature.type).toBe("string");
    expect(enrich.annotations.readOnlyHint).toBe(true);

    const validate = body.result.tools[2];
    expect(validate.inputSchema.properties.siret.type).toBe("string");
  });

  it("supports ping", async () => {
    const response = await rpc({ jsonrpc: "2.0", id: 3, method: "ping" });
    await expect(response.json()).resolves.toMatchObject({
      jsonrpc: "2.0",
      id: 3,
      result: {},
    });
  });

  it("rejects malformed JSON, batches and unknown methods", async () => {
    const malformed = await mcp.request(
      "/mcp",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{",
      },
      env,
    );
    expect(malformed.status).toBe(400);
    expect(((await malformed.json()) as any).error.code).toBe(-32700);

    const batch = await rpc([{ jsonrpc: "2.0", id: 1, method: "ping" }]);
    expect(batch.status).toBe(400);
    expect(((await batch.json()) as any).error.code).toBe(-32600);

    const unknown = await rpc({
      jsonrpc: "2.0",
      id: 4,
      method: "prompts/list",
    });
    expect(unknown.status).toBe(200);
    expect(((await unknown.json()) as any).error.code).toBe(-32601);
  });

  it("only serves POST on /mcp (no server-initiated SSE)", async () => {
    const get = await mcp.request("/mcp", { method: "GET" }, env);
    expect(get.status).toBe(405);
    expect(get.headers.get("allow")).toContain("POST");

    const del = await mcp.request("/mcp", { method: "DELETE" }, env);
    expect(del.status).toBe(204);
  });

  it("answers a JSON discovery GET on /mcp for a url_descriptor claim", async () => {
    const withToken = { ...env, AGENT_TOOLS_CLAIM: "atc_card_token" };
    const response = await mcp.request(
      "/mcp",
      { method: "GET", headers: { accept: "application/json" } },
      withToken,
    );
    expect(response.status).toBe(200);
    const body = (await response.json()) as any;
    expect(body.agentToolsVerify).toBe("atc_card_token");
    expect(body.endpoint).toBe("http://localhost/mcp");
  });
});

describe("tools/call: enrich_company", () => {
  it("returns the x402 challenge when unpaid", async () => {
    const challenge = {
      x402Version: 2,
      error: "Payment required",
      accepts: [
        {
          scheme: "exact",
          network: "eip155:8453",
          amount: "20000",
          asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
          payTo: "0x5C153d500a2b781fc235cc2Bd91F148b16957166",
          maxTimeoutSeconds: 60,
          extra: { name: "USD Coin", version: "2", paymentFlow: "upfront" },
        },
      ],
    };

    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        jsonResponse(
          { error: "Payment required" },
          {
            status: 402,
            headers: {
              "content-type": "application/json",
              "PAYMENT-REQUIRED": btoa(JSON.stringify(challenge)),
            },
          },
        ),
      ),
    );

    const response = await callTool("enrich_company", { domain: "airbus.com" });
    const body = (await response.json()) as any;
    const result = body.result;

    expect(result.isError).toBeUndefined();
    expect(result.structuredContent.payment_required).toBe(true);
    expect(result.structuredContent.requirements.payTo).toBe(
      "0x5C153d500a2b781fc235cc2Bd91F148b16957166",
    );
    expect(result.structuredContent.challenge.accepts[0].network).toBe(
      "eip155:8453",
    );
    expect(result.content[0].text).toContain("Payment required");
    expect(result.content[0].text).toContain("0.02 USDC");
  });

  it("returns the enrichment and forwards the payment signature", async () => {
    const mock = vi.fn().mockResolvedValue(
      jsonResponse({
        siren: "383474814",
        name: "AIRBUS",
        sources: [],
        confidence: 1,
        cached: false,
      }),
    );
    vi.stubGlobal("fetch", mock);

    const response = await callTool("enrich_company", {
      siren: "383474814",
      payment_signature: "c2lnbmF0dXJl",
    });
    const body = (await response.json()) as any;

    expect(body.result.isError).toBeUndefined();
    expect(body.result.structuredContent.siren).toBe("383474814");
    expect(body.result.content[0].text).toContain('"siren": "383474814"');

    const request = mock.mock.calls[0]?.[0] as Request;
    expect(request.url).toBe("https://api.test/enrich?siren=383474814");
    expect(request.headers.get("PAYMENT-SIGNATURE")).toBe("c2lnbmF0dXJl");
  });

  it("forwards a siret lookup and returns the establishment", async () => {
    const mock = vi.fn().mockResolvedValue(
      jsonResponse({
        siren: "383474814",
        siret_siege: "38347481400100",
        name: "AIRBUS",
        establishment: {
          siret: "38347481400100",
          nic: "00015",
          type_etablissement: "SIEGE",
          adresse: "2 Rond-Point Dewoitine, 31700 Blagnac",
          date_debut: "1991-10-18",
          est_siege: true,
        },
      }),
    );
    vi.stubGlobal("fetch", mock);

    const response = await callTool("enrich_company", {
      siret: "38347481400100",
    });
    const body = (await response.json()) as any;

    expect(body.result.isError).toBeUndefined();
    expect(body.result.structuredContent.establishment.siret).toBe(
      "38347481400100",
    );

    const request = mock.mock.calls[0]?.[0] as Request;
    expect(request.url).toBe(
      "https://api.test/enrich?siret=38347481400100",
    );
  });

  it("rejects ambiguous or missing arguments without calling the API", async () => {
    const mock = vi.fn();
    vi.stubGlobal("fetch", mock);

    for (const args of [
      {},
      { domain: "airbus.com", siren: "383474814" },
      { domain: "airbus.com", siret: "38347481400100" },
      { siren: "383474814", siret: "38347481400100" },
      {
        domain: "airbus.com",
        siren: "383474814",
        siret: "38347481400100",
      },
    ]) {
      const response = await callTool("enrich_company", args);
      const body = (await response.json()) as any;
      expect(body.result.isError).toBe(true);
      expect(body.result.structuredContent.error).toBe("invalid_arguments");
    }
    expect(mock).not.toHaveBeenCalled();
  });

  it("surfaces API errors as tool errors", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        jsonResponse(
          { error: "company_not_found", detail: "No French company matched" },
          { status: 404 },
        ),
      ),
    );

    const response = await callTool("enrich_company", { siren: "123456789" });
    const body = (await response.json()) as any;
    expect(body.result.isError).toBe(true);
    expect(body.result.structuredContent.status).toBe(404);
    expect(body.result.content[0].text).toContain("company_not_found");
  });

  it("reports network failures", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("ECONNRESET")));

    const response = await callTool("enrich_company", { domain: "airbus.com" });
    const body = (await response.json()) as any;
    expect(body.result.isError).toBe(true);
    expect(body.result.structuredContent.error).toBe("network_error");
  });

  it("prefers the service binding and forwards the client IP", async () => {
    const api = {
      fetch: vi.fn().mockResolvedValue(jsonResponse({ siren: "383474814" })),
    };
    const response = await mcp.request(
      "/mcp",
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json",
          "cf-connecting-ip": "203.0.113.9",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 9,
          method: "tools/call",
          params: {
            name: "enrich_company",
            arguments: { siren: "383474814" },
          },
        }),
      },
      { API: api as unknown as Fetcher, API_BASE_URL: "https://api.test" },
    );

    const body = (await response.json()) as any;
    expect(body.result.structuredContent.siren).toBe("383474814");

    const request = api.fetch.mock.calls[0]?.[0] as Request;
    expect(request.url).toBe("https://api.test/enrich?siren=383474814");
    expect(request.headers.get("x-forwarded-for")).toBe("203.0.113.9");
  });
});

describe("tools/call: get_api_info", () => {
  it("merges the x402 manifest and health", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockImplementation((input: RequestInfo | URL) => {
        const url =
          typeof input === "string"
            ? input
            : input instanceof URL
              ? input.toString()
              : input.url;
        if (url.endsWith("/.well-known/x402.json")) {
          return Promise.resolve(
            jsonResponse({
              x402Version: "2",
              services: [{ price: "$0.02", networkId: "eip155:8453" }],
            }),
          );
        }
        if (url.endsWith("/health")) {
          return Promise.resolve(jsonResponse({ status: "ok" }));
        }
        return Promise.reject(new Error(`unexpected url ${url}`));
      }),
    );

    const response = await callTool("get_api_info", {});
    const body = (await response.json()) as any;
    const info = body.result.structuredContent;

    expect(info.base_url).toBe("https://api.test");
    expect(info.health.status).toBe("ok");
    expect(info.manifest.x402Version).toBe("2");
    expect(info.mcp_endpoint).toBe("http://localhost/mcp");
    expect(info.links.openapi).toBe("https://api.test/openapi.json");
  });
});

describe("tools/call: validate_identifier", () => {
  it("returns the normalized identifier from the free /validate route", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockImplementation((input: RequestInfo | URL) => {
        const url =
          typeof input === "string"
            ? input
            : input instanceof URL
              ? input.toString()
              : input.url;
        expect(url).toBe("https://api.test/validate?domain=https%3A%2F%2Fwww.airbus.com%2Fcontact");
        return Promise.resolve(jsonResponse({ valid: true, kind: "domain", domain: "airbus.com" }));
      }),
    );

    const response = await callTool("validate_identifier", {
      domain: "https://www.airbus.com/contact",
    });
    const body = (await response.json()) as any;

    expect(body.result.isError).toBeUndefined();
    expect(body.result.structuredContent).toMatchObject({
      valid: true,
      kind: "domain",
      domain: "airbus.com",
    });
  });

  it("validates a siret through the free /validate route", async () => {
    const mock = vi.fn().mockImplementation((input: RequestInfo | URL) => {
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url;
      expect(url).toBe("https://api.test/validate?siret=38347481400100");
      return Promise.resolve(
        jsonResponse({
          valid: true,
          kind: "siret",
          siret: "38347481400100",
        }),
      );
    });
    vi.stubGlobal("fetch", mock);

    const response = await callTool("validate_identifier", {
      siret: "38347481400100",
    });
    const body = (await response.json()) as any;

    expect(body.result.isError).toBeUndefined();
    expect(body.result.structuredContent).toMatchObject({
      valid: true,
      kind: "siret",
      siret: "38347481400100",
    });
  });

  it("reports invalid input without marking the tool as failed", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        jsonResponse(
          { valid: false, error: "invalid_input", detail: "IP addresses are rejected" },
          { status: 400 },
        ),
      ),
    );

    const response = await callTool("validate_identifier", { domain: "127.0.0.1" });
    const body = (await response.json()) as any;

    expect(body.result.isError).toBeUndefined();
    expect(body.result.structuredContent.valid).toBe(false);
  });
});

describe("ownership resource (agent-tools.cloud mcp_resource claim)", () => {
  const claimEnv = {
    API_BASE_URL: "https://api.test",
    AGENT_TOOLS_URL_TOKEN: "atc_service_token",
  };

  function rpcWith(
    body: unknown,
    bindings: Record<string, unknown>,
    headers: Record<string, string> = {},
  ) {
    return mcp.request(
      "/mcp",
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          ...headers,
        },
        body: JSON.stringify(body),
      },
      bindings,
    );
  }

  it("lists the ownership resource when a token is configured", async () => {
    const response = await rpcWith(
      { jsonrpc: "2.0", id: 21, method: "resources/list" },
      claimEnv,
    );
    const body = (await response.json()) as any;

    expect(body.result.resources).toHaveLength(1);
    expect(body.result.resources[0]).toMatchObject({
      uri: "agent-tools://ownership",
      mimeType: "application/json",
    });
  });

  it("returns the verification document on resources/read", async () => {
    const response = await rpcWith(
      {
        jsonrpc: "2.0",
        id: 22,
        method: "resources/read",
        params: { uri: "agent-tools://ownership" },
      },
      claimEnv,
    );
    const body = (await response.json()) as any;
    const [content] = body.result.contents;

    expect(content.uri).toBe("agent-tools://ownership");
    await expect(Promise.resolve(JSON.parse(content.text))).resolves.toEqual({
      agentToolsVerify: "atc_service_token",
    });
  });

  it("reports the resource as missing when no token is configured", async () => {
    const response = await rpcWith(
      {
        jsonrpc: "2.0",
        id: 23,
        method: "resources/read",
        params: { uri: "agent-tools://ownership" },
      },
      env,
    );
    const body = (await response.json()) as any;

    expect(body.error.code).toBe(-32002);
  });
});

describe("discovery", () => {
  it("serves the server card on / and /.well-known/mcp.json", async () => {
    for (const path of ["/", "/.well-known/mcp.json"]) {
      const response = await mcp.request(path, { method: "GET" }, env);
      expect(response.status, path).toBe(200);
      const body = (await response.json()) as any;
      expect(body.transport).toMatchObject({
        type: "streamable-http",
        endpoint: "http://localhost/mcp",
      });
      expect(body.tools.map((tool: any) => tool.name)).toEqual([
        "enrich_company",
        "get_api_info",
        "validate_identifier",
      ]);
      expect(body.payment).toMatchObject({
        protocol: "x402",
        network: "eip155:8453",
        amount: "20000",
      });
      expect(body).not.toHaveProperty("agentToolsVerify");
    }
  });

  it("publishes the claim token on the card for a url_descriptor claim", async () => {
    const withToken = { ...env, AGENT_TOOLS_CLAIM: "atc_card_token" };
    for (const path of ["/", "/.well-known/mcp.json"]) {
      const response = await mcp.request(path, { method: "GET" }, withToken);
      expect(response.status, path).toBe(200);
      const body = (await response.json()) as any;
      expect(body.agentToolsVerify).toBe("atc_card_token");
    }
  });

  it("proxies the API llms.txt", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response("# French Company Enrichment API", {
          status: 200,
          headers: { "content-type": "text/plain" },
        }),
      ),
    );

    const response = await mcp.request("/llms.txt", { method: "GET" }, env);
    expect(response.status).toBe(200);
    await expect(response.text()).resolves.toContain(
      "French Company Enrichment API",
    );
  });

  it("serves /health without touching the API", async () => {
    const response = await mcp.request("/health", { method: "GET" }, env);
    const body = (await response.json()) as any;
    expect(body).toMatchObject({
      status: "ok",
      upstream: "https://api.test",
    });
    expect(body).not.toHaveProperty("agentToolsVerify");

    const withToken = { ...env, AGENT_TOOLS_CLAIM: "atc_card_token" };
    const claimed = await mcp.request("/health", { method: "GET" }, withToken);
    expect(await claimed.json()).toMatchObject({
      status: "ok",
      agentToolsVerify: "atc_card_token",
    });
  });

  it("returns JSON 404 for unknown routes", async () => {
    const response = await mcp.request("/nope", { method: "GET" }, env);
    expect(response.status).toBe(404);
    await expect(response.json()).resolves.toEqual({ error: "not_found" });
  });
});
