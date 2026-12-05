/**
 * MCP smoke test (no payment required).
 *
 * Usage:
 *   MCP_URL=https://fr-company-enrichment-mcp.apiforge.workers.dev/mcp \
 *     npx tsx scripts/mcp-smoke-test.ts
 */

import assert from "node:assert/strict";

const MCP_URL =
  process.env.MCP_URL ??
  "https://fr-company-enrichment-mcp.apiforge.workers.dev/mcp";

const ORIGIN = new URL(MCP_URL).origin;

type Json = Record<string, unknown>;

let nextId = 1;

async function rpc(
  method: string,
  params: Json = {},
  headers: Record<string, string> = {},
): Promise<Json> {
  const response = await fetch(MCP_URL, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...headers,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: nextId++,
      method,
      params,
    }),
  });

  assert.equal(response.status, 200, `${method} must return 200`);
  return (await response.json()) as Json;
}

function resultOf(body: Json): Json {
  const error = body.error as Json | undefined;
  assert.equal(error, undefined, `JSON-RPC error: ${JSON.stringify(error)}`);
  return body.result as Json;
}

async function main(): Promise<void> {
  console.log(`MCP smoke test: ${MCP_URL}\n`);

  const card = (await (
    await fetch(`${ORIGIN}/`)
  ).json()) as Json;
  assert.equal(card.name, "fr-company-enrichment");
  assert.equal((card.transport as Json).type, "streamable-http");
  assert.ok(Array.isArray(card.tools));
  console.log("✓ server card");

  const health = (await (await fetch(`${ORIGIN}/health`)).json()) as Json;
  assert.equal(health.status, "ok");
  console.log("✓ /health");

  const init = resultOf(
    await rpc("initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "smoke-test", version: "1.0.0" },
    }),
  );
  assert.equal(init.protocolVersion, "2025-06-18");
  assert.ok((init.capabilities as Json).tools);
  console.log("✓ initialize (legacy 2025-06-18)");

  const modernInit = resultOf(
    await rpc("initialize", { protocolVersion: "2026-07-28" }),
  );
  assert.equal(modernInit.protocolVersion, "2026-07-28");
  console.log("✓ initialize (modern 2026-07-28)");

  const discover = resultOf(
    await rpc(
      "server/discover",
      {
        _meta: {
          "io.modelcontextprotocol/protocolVersion": "2026-07-28",
          "io.modelcontextprotocol/clientInfo": {
            name: "smoke-test",
            version: "1.0.0",
          },
          "io.modelcontextprotocol/clientCapabilities": {},
        },
      },
      {
        "mcp-protocol-version": "2026-07-28",
        "mcp-method": "server/discover",
      },
    ),
  );
  assert.equal(discover.resultType, "complete");
  assert.ok((discover.supportedVersions as string[]).includes("2026-07-28"));
  assert.ok((discover.capabilities as Json).tools);
  console.log("✓ server/discover");

  const tools = resultOf(await rpc("tools/list")).tools as Json[];
  const names = tools.map((tool) => tool.name);
  assert.deepEqual(names, ["enrich_company", "get_api_info", "validate_identifier"]);
  console.log(`✓ tools/list (${names.join(", ")})`);

  const check = resultOf(
    await rpc("tools/call", {
      name: "validate_identifier",
      arguments: { domain: "airbus.com" },
    }),
  );
  const checkBody = check.structuredContent as Json;
  if (checkBody.error === "upstream_unavailable") {
    console.warn(
      "⚠ SIRENE rate-limited the validation, existence assertion skipped",
    );
  } else {
    assert.equal(checkBody.valid, true);
  }
  console.log("✓ validate_identifier");

  const info = resultOf(
    await rpc("tools/call", { name: "get_api_info", arguments: {} }),
  );
  const infoBody = info.structuredContent as Json;
  assert.equal(infoBody.base_url, "https://fr-company-enrichment.apiforge.workers.dev");
  console.log("✓ get_api_info");

  const unpaid = resultOf(
    await rpc("tools/call", {
      name: "enrich_company",
      arguments: { domain: "airbus.com" },
    }),
  );
  assert.equal((unpaid.structuredContent as Json).payment_required, true);
  const requirements = (unpaid.structuredContent as Json)
    .requirements as Json;
  assert.equal(requirements.network, "eip155:8453");
  assert.equal(requirements.amount, "20000");
  console.log("✓ enrich_company returns the x402 challenge");

  console.log("\nAll MCP smoke tests passed.");
}

main().catch((error) => {
  console.error("\nMCP smoke test failed:", error);
  process.exit(1);
});
