import { afterEach, describe, expect, it, vi } from "vitest";

import { EXISTENCE_TTL_SECONDS, readExistence } from "../src/cache";
import { lookupExistence } from "../src/existence";

/** KV stand-in that honours the `"json"` read type. */
function makeKv(): KVNamespace & { store: Map<string, string> } {
  const store = new Map<string, string>();
  return {
    store,
    async get(key: string, type?: string) {
      const raw = store.get(key) ?? null;
      if (raw === null || type !== "json") return raw;
      return JSON.parse(raw) as unknown;
    },
    async put(key: string, value: string) {
      store.set(key, value);
    },
  } as unknown as KVNamespace & { store: Map<string, string> };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

const AIRBUS = {
  siren: "383474814",
  nom_complet: "AIRBUS",
  nom_raison_sociale: "AIRBUS",
  nature_juridique: "5710",
  etat_administratif: "A",
  siege: { siret: "38347481400100", code_postal: "31700", libelle_commune: "BLAGNAC" },
};

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("lookupExistence", () => {
  it("caches a found company and skips the second upstream call", async () => {
    const kv = makeKv();
    const fetchMock = vi
      .fn()
      .mockImplementation(() =>
        Promise.resolve(jsonResponse({ results: [AIRBUS] })),
      );
    vi.stubGlobal("fetch", fetchMock);

    const first = await lookupExistence(kv, { kind: "siren", siren: "383474814" });
    expect(first.ok).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    const second = await lookupExistence(kv, { kind: "siren", siren: "383474814" });
    expect(second.ok).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    if (first.ok && second.ok) {
      expect(second.company.siren).toBe(first.company.siren);
    }

    const stored = await readExistence(kv, { kind: "siren", siren: "383474814" });
    expect(stored).toMatchObject({ found: true });
    expect(EXISTENCE_TTL_SECONDS).toBe(900);
  });

  it("caches a negative answer as a 404", async () => {
    const kv = makeKv();
    const fetchMock = vi
      .fn()
      .mockImplementation(() => Promise.resolve(jsonResponse({ results: [] })));
    vi.stubGlobal("fetch", fetchMock);

    const first = await lookupExistence(kv, { kind: "siren", siren: "999999998" });
    expect(first).toMatchObject({ ok: false, status: 404 });

    const second = await lookupExistence(kv, { kind: "siren", siren: "999999998" });
    expect(second).toMatchObject({ ok: false, status: 404 });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("never caches an upstream failure", async () => {
    const kv = makeKv();
    const fetchMock = vi
      .fn()
      .mockImplementation(() => Promise.resolve(jsonResponse({}, 500)));
    vi.stubGlobal("fetch", fetchMock);

    const outcome = await lookupExistence(kv, { kind: "siren", siren: "383474814" });
    expect(outcome).toMatchObject({ ok: false, status: 503 });

    // Three attempts (initial + 2 retries) and nothing persisted.
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(kv.store.size).toBe(0);
  });
});
