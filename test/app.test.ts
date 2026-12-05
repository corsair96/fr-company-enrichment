import { afterEach, describe, expect, it, vi } from "vitest";

import app from "../src/index";
import { PAY_TO } from "../src/payment";
import type { Env } from "../src/types";

const AIRBUS = {
  siren: "383474814",
  siret: "38347481400100",
  nom_complet: "AIRBUS",
  nom_raison_sociale: "AIRBUS",
  nature_juridique: "5710",
  etat_administratif: "A",
  siege: {
    siret: "38347481400100",
    code_postal: "31700",
    libelle_commune: "BLAGNAC",
  },
  matching_etablissements: [
    {
      siret: "38347481400100",
      est_siege: true,
      adresse: "2 ROND-POINT DEWOITINE 31700 BLAGNAC",
      date_debut_activite: "1991-10-18",
    },
  ],
};

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

afterEach(() => {
  vi.unstubAllGlobals();
});

/** Minimal in-memory KV stand-in (only `get`/`put` are used). */
function makeKv(): KVNamespace {
  const store = new Map<string, string>();
  return {
    async get(key: string) {
      return store.get(key) ?? null;
    },
    async put(key: string, value: string) {
      store.set(key, value);
    },
  } as unknown as KVNamespace;
}

function testEnv(): Env {
  return {
    ENRICH_CACHE: makeKv(),
    FACILITATOR_URL: "https://facilitator.payai.network",
    PRICE_USDC: "20000",
    NETWORK: "base",
  } as Env;
}

async function get(path: string) {
  return app.request(path, { method: "GET" }, testEnv());
}

describe("free surface", () => {
  it("serves /health", async () => {
    const response = await get("/health");
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      status: "ok",
      version: "1.0.0",
    });
  });

  it("serves the x402 discovery manifest", async () => {
    const response = await get("/.well-known/x402.json");
    expect(response.status).toBe(200);

    const body = (await response.json()) as {
      x402Version: string;
      mcp: string;
      openapi: string;
      services: Array<Record<string, unknown>>;
    };
    expect(body.x402Version).toBe("2");
    expect(body.mcp).toContain("/mcp");
    expect(body.openapi).toBe("/openapi.json");
    expect(body.services).toHaveLength(3);
    expect(body.services[0]).toMatchObject({
      endpoint: "/enrich?domain=airbus.com",
      price: "$0.02",
      asset: "USDC",
      payTo: PAY_TO,
      networkId: "eip155:8453",
      documentation: "/openapi.json",
    });
    expect(body.services[1]).toMatchObject({ endpoint: "/enrich?siren=552081317" });
    expect(body.services[2]).toMatchObject({ endpoint: "/enrich?siret=38347481400100" });
  });

  it("serves the x402 manifest on both discovery paths", async () => {
    for (const path of ["/.well-known/x402", "/.well-known/x402.json"]) {
      const response = await get(path);
      expect(response.status, path).toBe(200);
      const body = (await response.json()) as {
        x402Version: string;
        services: Array<Record<string, unknown>>;
      };
      expect(body.x402Version).toBe("2");
      expect(body.services[0]).toMatchObject({ endpoint: "/enrich?domain=airbus.com" });
    }
  });

  it("advertises paid resources in the shape directories parse", async () => {
    const response = await get("/.well-known/x402.json");
    const body = (await response.json()) as {
      resources: Array<{
        url: string;
        method: string;
        description: string;
        accepts: Array<Record<string, unknown>>;
      }>;
    };

    // `resources` is the modern discovery shape; `services` is the legacy
    // array some directories still count paid resources from.
    expect(body.resources).toHaveLength(3);
    expect(body.resources[0]!.url).toContain("/enrich?domain=");
    expect(body.resources[1]!.url).toContain("/enrich?siren=");
    expect(body.resources[2]!.url).toContain("/enrich?siret=");

    for (const resource of body.resources) {
      expect(resource.method).toBe("GET");
      expect(resource.description.length).toBeGreaterThan(20);
      expect(resource.accepts[0]).toMatchObject({
        scheme: "exact",
        network: "eip155:8453",
        amount: "20000",
        asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
        payTo: PAY_TO,
      });
    }
  });

  it("serves the agent-tools ownership proof file", async () => {
    const env = { ...testEnv(), AGENT_TOOLS_VERIFY: "atc_test_token" } as Env;

    const response = await app.request(
      "/.well-known/agent-tools-verify.txt",
      { method: "GET" },
      env,
    );
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("text/plain");
    await expect(response.text()).resolves.toBe("atc_test_token");

    const missing = await get("/.well-known/agent-tools-verify.txt");
    expect(missing.status).toBe(404);
  });

  it("prefers the dedicated claim token on the verify file", async () => {
    const env = {
      ...testEnv(),
      AGENT_TOOLS_VERIFY: "atc_descriptor_token",
      AGENT_TOOLS_CLAIM: "atc_claim_token",
    } as Env;

    const response = await app.request(
      "/.well-known/agent-tools-verify.txt",
      { method: "GET" },
      env,
    );
    await expect(response.text()).resolves.toBe("atc_claim_token");
  });

  it("serves /agent.json", async () => {
    const response = await get("/agent.json");
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      name: "fr-company-enrichment",
      payment: { protocol: "x402", network: "base", asset: "USDC" },
    });
  });

  it("validates existence for free before payment", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockImplementation(() =>
        Promise.resolve(jsonResponse({ results: [AIRBUS] })),
      ),
    );

    const ok = await get("/validate?domain=https%3A%2F%2Fwww.airbus.com%2Fcontact");
    expect(ok.status).toBe(200);
    await expect(ok.json()).resolves.toMatchObject({
      valid: true,
      exists: true,
      kind: "domain",
      domain: "airbus.com",
      preview: { siren: "383474814", name: "AIRBUS", status: "active" },
    });

    const siren = await get("/validate?siren=383474814");
    expect(siren.status).toBe(200);
    await expect(siren.json()).resolves.toMatchObject({
      valid: true,
      exists: true,
      kind: "siren",
      siren: "383474814",
      preview: { siren: "383474814" },
    });

    const siret = await get("/validate?siret=38347481400100");
    expect(siret.status).toBe(200);
    await expect(siret.json()).resolves.toMatchObject({
      valid: true,
      exists: true,
      kind: "siret",
      siret: "38347481400100",
    });
  });

  it("rejects malformed or checksum-invalid input without an upstream call", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    const bad = await get("/validate?domain=127.0.0.1");
    expect(bad.status).toBe(400);
    await expect(bad.json()).resolves.toMatchObject({
      valid: false,
      error: "invalid_input",
    });

    const luhn = await get("/validate?siren=123456789");
    expect(luhn.status).toBe(400);
    await expect(luhn.json()).resolves.toMatchObject({
      valid: false,
      error: "invalid_input",
    });

    const badSiret = await get("/validate?siret=38347481400015");
    expect(badSiret.status).toBe(400);

    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("returns 404 for a well-formed but unknown company", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(jsonResponse({ results: [] })),
    );

    const response = await get("/validate?siren=999999998");
    expect(response.status).toBe(404);
    await expect(response.json()).resolves.toMatchObject({
      valid: true,
      exists: false,
      kind: "siren",
      siren: "999999998",
      error: "company_not_found",
    });
  });

  it("returns 404 before settlement when the company does not exist", async () => {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse({ results: [] }));
    vi.stubGlobal("fetch", fetchMock);

    const response = await app.request(
      "/enrich?siren=999999998",
      {
        method: "GET",
        headers: { "PAYMENT-SIGNATURE": "fake-signature" },
      },
      testEnv(),
    );

    expect(response.status).toBe(404);
    await expect(response.json()).resolves.toMatchObject({
      error: "company_not_found",
    });
    // The facilitator is never contacted, so nothing can be settled.
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(String(fetchMock.mock.calls[0]![0])).toContain(
      "recherche-entreprises.api.gouv.fr",
    );
  });

  it("serves the service root with the agent-tools ownership proof", async () => {
    const response = await app.request(
      "/",
      { method: "GET" },
      { ...testEnv(), AGENT_TOOLS_VERIFY: "atc_test_token" } as Env,
    );
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      name: "fr-company-enrichment",
      version: "1.0.0",
      openapi: "http://localhost/openapi.json",
      manifest: "http://localhost/.well-known/x402.json",
      agentToolsVerify: "atc_test_token",
    });
  });

  it("returns a generic 404 for unknown routes", async () => {
    const response = await get("/nope");
    expect(response.status).toBe(404);
    await expect(response.json()).resolves.toEqual({ error: "not_found" });
  });
});

describe("input validation happens before payment", () => {
  it("rejects a missing query with 400 instead of 402", async () => {
    const response = await get("/enrich");
    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({
      error: "invalid_input",
    });
  });

  it("rejects SSRF-shaped domains with 400", async () => {
    for (const domain of [
      "127.0.0.1",
      "169.254.169.254",
      "localhost",
      "metadata.google.internal",
      "acme.local",
      "acme.internal",
    ]) {
      const response = await get(`/enrich?domain=${encodeURIComponent(domain)}`);
      expect(response.status, domain).toBe(400);
    }
  });

  it("rejects malformed SIRENs with 400", async () => {
    for (const siren of ["123", "12345678a", "000000000", "1234567890"]) {
      const response = await get(`/enrich?siren=${siren}`);
      expect(response.status, siren).toBe(400);
    }
  });

  it("rejects malformed SIRETs with 400", async () => {
    for (const siret of ["123", "123456789012345", "00000000000000", "1234567890123a"]) {
      const response = await get(`/enrich?siret=${siret}`);
      expect(response.status, siret).toBe(400);
    }
  });

  it("rejects requests that pass both domain and siren", async () => {
    const response = await get("/enrich?domain=airbus.com&siren=383474814");
    expect(response.status).toBe(400);
  });
});
