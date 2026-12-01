/**
 * Development helper: runs the enrichment pipeline without payment.
 *
 * Usage:
 *   npx tsx scripts/preview.ts airbus.com
 *   npx tsx scripts/preview.ts 383474814
 *
 * It calls the exact same pipeline as the Worker (`src/pipeline.ts`), which
 * makes it the quickest way to check upstream API changes.
 */

import { enrichCompany } from "../src/pipeline";
import type { EnrichQuery } from "../src/types";
import { normalizeDomain, normalizeSiren } from "../src/validate";

function fatal(message: string): never {
  console.error(message);
  throw new Error(message);
}

function parse(input: string | undefined): EnrichQuery {
  if (!input) fatal("Usage: tsx scripts/preview.ts <domain|siren>");

  const siren = normalizeSiren(input);
  if (siren) return { kind: "siren", siren };

  const domain = normalizeDomain(input);
  if (domain) return { kind: "domain", domain };

  return fatal(`Not a valid domain or SIREN: ${input}`);
}

async function main(): Promise<void> {
  const query = parse(process.argv[2]);
  const startedAt = Date.now();

  const outcome = await enrichCompany({}, query);

  if (!outcome.ok) {
    console.error(
      `${outcome.status} ${outcome.body.error}: ${outcome.body.detail}`,
    );
    return process.exit(outcome.status === 404 ? 2 : 1);
  }

  console.log(JSON.stringify(outcome.result, null, 2));
  console.log(`\n(${Date.now() - startedAt} ms)`);
}

main().catch((error) => {
  if (error instanceof Error && error.message.startsWith("Usage")) process.exit(2);
  process.exit(1);
});
