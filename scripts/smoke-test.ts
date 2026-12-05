/**
 * End-to-end smoke test.
 *
 * Usage:
 *   BASE_URL=http://localhost:8787 npx tsx scripts/smoke-test.ts
 *   BASE_URL=https://... TEST_WALLET_PRIVATE_KEY=... npx tsx scripts/smoke-test.ts
 *
 * The paid checks are skipped when TEST_WALLET_PRIVATE_KEY is not set, so the
 * free surface can be verified without a funded wallet.
 */

import assert from "node:assert/strict";

import { wrapFetchWithPaymentFromConfig } from "@x402/fetch";
import { ExactEvmScheme } from "@x402/evm";
import { privateKeyToAccount } from "viem/accounts";

const BASE_URL = process.env.BASE_URL ?? "http://localhost:8787";
const PRIVATE_KEY = process.env.TEST_WALLET_PRIVATE_KEY;

type Json = Record<string, unknown>;

async function getJson(path: string): Promise<{ status: number; body: Json }> {
  const response = await fetch(`${BASE_URL}${path}`);
  const text = await response.text();
  let body: Json = {};
  try {
    body = JSON.parse(text) as Json;
  } catch {
    body = { raw: text };
  }
  return { status: response.status, body };
}

/**
 * SIRENE allows ~7 requests/second per IP and Workers share egress IPs, so a
 * burst of smoke runs can legitimately hit a `503 upstream_unavailable`. Ride
 * that out before declaring the assertion failed.
 */
async function getJsonSettled(
  path: string,
  attempts = 4,
): Promise<{ status: number; body: Json }> {
  let result = await getJson(path);
  for (let attempt = 1; attempt < attempts && result.status === 503; attempt++) {
    await new Promise((resolve) => setTimeout(resolve, 2_000));
    result = await getJson(path);
  }
  return result;
}

function skipBecauseUpstream(result: { status: number; body: Json }): boolean {
  if (result.status !== 503) return false;
  console.warn(
    `⚠ upstream rate-limited (${JSON.stringify(result.body.error ?? "unknown")}), existence assertions skipped`,
  );
  return true;
}

async function main(): Promise<void> {
  console.log(`Smoke testing ${BASE_URL}\n`);

  const health = await getJson("/health");
  assert.equal(health.status, 200, "GET /health must return 200");
  assert.equal(health.body.status, "ok");
  console.log("✓ /health");

  const manifest = await getJson("/.well-known/x402.json");
  assert.equal(manifest.status, 200, "GET /.well-known/x402.json must return 200");
  assert.ok(Array.isArray(manifest.body.services), "manifest must expose services");
  console.log("✓ /.well-known/x402.json");

  const llms = await fetch(`${BASE_URL}/llms.txt`);
  assert.equal(llms.status, 200);
  assert.match(await llms.text(), /French Company Enrichment/);
  console.log("✓ /llms.txt");

  const openapi = await getJson("/openapi.json");
  assert.equal(openapi.status, 200);
  assert.equal(openapi.body.openapi, "3.1.0");
  console.log("✓ /openapi.json");

  const agent = await getJson("/agent.json");
  assert.equal(agent.status, 200);
  assert.equal(agent.body.name, "fr-company-enrichment");
  console.log("✓ /agent.json");

  const valid = await getJsonSettled(
    "/validate?domain=https%3A%2F%2Fwww.airbus.com%2Fcontact",
  );
  assert.equal(valid.body.valid, true);
  assert.equal(valid.body.kind, "domain");
  assert.equal(valid.body.domain, "airbus.com");
  if (!skipBecauseUpstream(valid)) {
    assert.equal(valid.status, 200);
    assert.equal(valid.body.exists, true);
    assert.equal((valid.body.preview as Json).siren, "383474814");
  }

  const rejected = await getJson("/validate?domain=127.0.0.1");
  assert.equal(rejected.status, 400);
  assert.equal(rejected.body.valid, false);

  const badChecksum = await getJson("/validate?siren=123456789");
  assert.equal(badChecksum.status, 400, "invalid Luhn SIREN must be rejected");

  const unknown = await getJsonSettled("/validate?siret=38347481498765");
  if (!skipBecauseUpstream(unknown)) {
    assert.equal(unknown.status, 404, "unknown company must return 404");
    assert.equal(unknown.body.exists, false);
  }
  console.log("✓ /validate");

  const root = await getJson("/");
  assert.equal(root.status, 200);
  assert.equal(root.body.name, "fr-company-enrichment");
  console.log("✓ /");

  const unpaid = await getJson("/enrich?domain=airbus.com");
  assert.equal(unpaid.status, 402, "unpaid call must return 402");
  console.log("✓ 402 without payment");

  const invalid = await getJson("/enrich?domain=127.0.0.1");
  assert.equal(invalid.status, 400, "SSRF attempt must return 400");
  assert.equal(invalid.body.error, "invalid_input");
  console.log("✓ 400 on SSRF attempt");

  if (!PRIVATE_KEY) {
    console.log("\nNo TEST_WALLET_PRIVATE_KEY set: skipping paid checks.");
    return;
  }

  const account = privateKeyToAccount(
    (PRIVATE_KEY.startsWith("0x") ? PRIVATE_KEY : `0x${PRIVATE_KEY}`) as `0x${string}`,
  );

  const fetchWithPayment = wrapFetchWithPaymentFromConfig(fetch, {
    schemes: [{ network: "eip155:8453", client: new ExactEvmScheme(account) }],
  });

  const paid = await fetchWithPayment(`${BASE_URL}/enrich?domain=airbus.com`);
  const paidBody = (await paid.json()) as Json;
  assert.equal(paid.status, 200, `paid call must return 200 (got ${paid.status})`);
  assert.ok(
    typeof paidBody.siren === "string" && /^\d{9}$/.test(paidBody.siren),
    "paid response must contain a SIREN",
  );
  assert.equal(paidBody.cached, false);
  console.log(`✓ 200 with payment, SIREN ${paidBody.siren}`);

  const paidAgain = await fetchWithPayment(`${BASE_URL}/enrich?domain=airbus.com`);
  const cachedBody = (await paidAgain.json()) as Json;
  assert.equal(paidAgain.status, 200);
  assert.equal(cachedBody.cached, true, "second call must be served from cache");
  console.log("✓ cache hit");

  console.log("\nAll smoke tests passed.");
}

main().catch((error) => {
  console.error("\nSmoke test failed:", error);
  process.exit(1);
});
