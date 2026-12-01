import { describe, expect, it } from "vitest";

import {
  CACHE_TTL_SECONDS,
  SETTLEMENT_TTL_SECONDS,
  cacheKey,
  readCache,
  recordSettlement,
  writeCache,
} from "../src/cache";
import type { EnrichResponse } from "../src/types";

function makeKv(): KVNamespace & { store: Map<string, string> } {
  const store = new Map<string, string>();
  return {
    store,
    async get(key: string) {
      const raw = store.get(key);
      return raw === undefined ? null : JSON.parse(raw);
    },
    async put(key: string, value: string) {
      store.set(key, value);
    },
  } as unknown as KVNamespace & { store: Map<string, string> };
}

const response: EnrichResponse = {
  siren: "383474814",
  siret_siege: "38347481400100",
  name: "AIRBUS",
  legal_name: "AIRBUS",
  legal_form: "SAS",
  status: "active",
  creation_date: "1991-10-18",
  address: null,
  activity: { naf_code: "30.30Z", naf_label: null, description: null },
  financials: {
    capital: null,
    revenue_latest: null,
    revenue_year: null,
    employees_range: null,
  },
  officers: [],
  identifiers: { lei: null, vat_number: "FR89383474814", ics: "383474814" },
  website: null,
  sources: [{ name: "recherche-entreprises.api.gouv.fr", matched: true }],
  confidence: 1,
  cached: false,
  timestamp: "2026-11-21T08:00:00.000Z",
};

describe("cacheKey", () => {
  it("namespaces by query kind", () => {
    expect(cacheKey({ kind: "domain", domain: "airbus.com" })).toBe(
      "enrich:domain:airbus.com",
    );
    expect(cacheKey({ kind: "siren", siren: "383474814" })).toBe(
      "enrich:siren:383474814",
    );
  });
});

describe("readCache / writeCache", () => {
  it("round-trips an enrichment", async () => {
    const kv = makeKv();
    const query = { kind: "siren", siren: "383474814" } as const;

    await writeCache(kv, query, response);
    await expect(readCache(kv, query)).resolves.toEqual({
      result: response,
      stored_at: response.timestamp,
    });
  });

  it("returns null for a miss and for corrupt data", async () => {
    const kv = makeKv();
    const query = { kind: "domain", domain: "airbus.com" } as const;

    await expect(readCache(kv, query)).resolves.toBeNull();

    kv.store.set("enrich:domain:airbus.com", JSON.stringify({ nope: true }));
    await expect(readCache(kv, query)).resolves.toBeNull();
  });

  it("never throws when KV fails", async () => {
    const broken = {
      async get() {
        throw new Error("kv down");
      },
      async put() {
        throw new Error("kv down");
      },
    } as unknown as KVNamespace;

    const query = { kind: "siren", siren: "383474814" } as const;
    await expect(readCache(broken, query)).resolves.toBeNull();
    await expect(writeCache(broken, query, response)).resolves.toBeUndefined();
  });

  it("uses a 24h TTL", () => {
    expect(CACHE_TTL_SECONDS).toBe(86_400);
  });
});

describe("recordSettlement", () => {
  it("records the transaction under a lowercased key", async () => {
    const kv = makeKv();
    await recordSettlement(kv, "0xABCDEF", {
      kind: "domain",
      domain: "airbus.com",
    });

    const raw = kv.store.get("settled:0xabcdef");
    expect(raw).toBeDefined();
    expect(JSON.parse(raw ?? "{}")).toMatchObject({
      transaction: "0xABCDEF",
      query: { kind: "domain", domain: "airbus.com" },
    });
    expect(SETTLEMENT_TTL_SECONDS).toBe(86_400);
  });

  it("never throws", async () => {
    const broken = {
      async put() {
        throw new Error("kv down");
      },
    } as unknown as KVNamespace;

    await expect(
      recordSettlement(broken, "0x01", undefined),
    ).resolves.toBeUndefined();
  });
});
