/**
 * Minimal x402 client for the French Company Enrichment API.
 *
 * MIT licensed — copy it into your project.
 *
 * Usage:
 *   WALLET_PRIVATE_KEY=0x... npx tsx examples/client.ts airbus.com
 *   WALLET_PRIVATE_KEY=0x... npx tsx examples/client.ts 552081317
 *   WALLET_PRIVATE_KEY=0x... npx tsx examples/client.ts 38347481400100
 *
 * The identifier is auto-detected: a domain, a 9-digit SIREN, or a 14-digit
 * SIRET. The wallet pays 0.02 USDC on Base for the call.
 */

import { wrapFetchWithPaymentFromConfig } from "@x402/fetch";
import { ExactEvmScheme } from "@x402/evm";
import { privateKeyToAccount } from "viem/accounts";

const BASE_URL =
  process.env.API_BASE_URL ?? "https://fr-company-enrichment.apiforge.workers.dev";

type QueryKind = "domain" | "siren" | "siret";

function classify(value: string): QueryKind {
  const trimmed = value.trim();
  if (/^\d{14}$/.test(trimmed)) return "siret";
  if (/^\d{9}$/.test(trimmed)) return "siren";
  return "domain";
}

async function main(): Promise<void> {
  const input = process.argv[2];
  if (!input) {
    console.error("Usage: npx tsx examples/client.ts <domain|siren|siret>");
    process.exit(1);
  }

  const privateKey = process.env.WALLET_PRIVATE_KEY;
  if (!privateKey) {
    console.error("Set WALLET_PRIVATE_KEY to a funded Base mainnet wallet.");
    process.exit(1);
  }

  const kind = classify(input);
  const url = `${BASE_URL}/enrich?${kind}=${encodeURIComponent(input.trim())}`;

  // Free pre-check: malformed input is rejected before any payment.
  const check = await fetch(`${BASE_URL}/validate?${kind}=${encodeURIComponent(input.trim())}`);
  if (!check.ok) {
    console.error(`Invalid ${kind}:`, await check.text());
    process.exit(1);
  }

  const account = privateKeyToAccount(privateKey as `0x${string}`);
  const payFetch = wrapFetchWithPaymentFromConfig(fetch, {
    schemes: [
      {
        network: "eip155:8453",
        client: new ExactEvmScheme(account),
      },
    ],
  });

  console.log(`Paying 0.02 USDC on Base for ${kind}=${input} ...`);
  const response = await payFetch(url);

  if (!response.ok) {
    console.error(`HTTP ${response.status}:`, await response.text());
    process.exit(1);
  }

  const receipt = response.headers.get("payment-response");
  if (receipt) {
    const decoded = JSON.parse(Buffer.from(receipt, "base64").toString("utf8")) as {
      transaction?: string;
    };
    if (decoded.transaction) console.log(`Settled: ${decoded.transaction}`);
  }

  console.log(JSON.stringify(await response.json(), null, 2));
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
