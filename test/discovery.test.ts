import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import { describe, expect, it } from "vitest";

import { PAY_TO, PRICE } from "../src/payment";

const llms = readFileSync(resolve("public/llms.txt"), "utf8");
const openapi = JSON.parse(
  readFileSync(resolve("public/openapi.json"), "utf8"),
) as Record<string, any>;

const BASE_URL = "https://fr-company-enrichment.apiforge.workers.dev";

describe("public/llms.txt", () => {
  it("is a short markdown brief with the key entry points", () => {
    expect(llms.length).toBeGreaterThan(500);
    expect(llms.length).toBeLessThan(8000);
    expect(llms.startsWith("# French Company Enrichment API")).toBe(true);
    expect(llms).toContain(BASE_URL);
    expect(llms).toContain("/enrich?domain=");
    expect(llms).toContain("/enrich?siren=");
    expect(llms).toContain("/enrich?siret=");
    expect(llms).toContain("PAYMENT-REQUIRED");
    expect(llms).toContain("PAYMENT-SIGNATURE");
    expect(llms).toContain("eip155:8453");
    expect(llms).toContain("0.02 USDC");
    expect(llms).toContain("/mcp");
    expect(llms).toContain("/openapi.json");
  });
});

describe("public/openapi.json", () => {
  it("is OpenAPI 3.1", () => {
    expect(openapi.openapi).toBe("3.1.0");
    expect(openapi.info.title).toBe("French Company Enrichment API");
    expect(openapi.info.version).toBe("1.0.0");
  });

  it("documents the production server and the paid operation", () => {
    expect(openapi.servers[0].url).toBe(BASE_URL);

    const operation = openapi.paths["/enrich"].get;
    expect(operation.operationId).toBe("enrichCompany");
    for (const status of ["200", "400", "402", "404", "429", "500", "503"]) {
      expect(operation.responses[status], status).toBeDefined();
    }
    expect(operation.security).toEqual([{ x402Payment: [] }]);

    const paramNames = operation.parameters.map(
      (parameter: { name: string }) => parameter.name,
    );
    expect(paramNames).toEqual(["domain", "siren", "siret"]);
  });

  it("publishes the live x402 payment terms", () => {
    const payment = openapi.paths["/enrich"].get["x-payment-info"];
    expect(payment.protocol).toBe("x402");
    expect(payment.network).toBe("eip155:8453");
    expect(payment.payTo).toBe(PAY_TO);
    expect(payment.amount).toBe("20000");
    expect(payment.decimals).toBe(6);
    expect(payment.asset).toBe(
      "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
    );
    expect(payment.flow).toBe("upfront");
    expect(PRICE).toBe("$0.02");
  });

  it("declares the response and payment schemas", () => {
    const schemas = openapi.components.schemas;
    for (const name of [
      "EnrichResponse",
      "PaymentRequired",
      "PaymentRequirements",
      "Error",
      "SourceReport",
      "SiretEstablishment",
    ]) {
      expect(schemas[name], name).toBeDefined();
    }
    expect(openapi.components.securitySchemes.x402Payment).toMatchObject({
      type: "apiKey",
      in: "header",
      name: "PAYMENT-SIGNATURE",
    });
  });

  it("keeps every $ref resolvable", () => {
    const refs: string[] = [];
    const walk = (node: unknown): void => {
      if (Array.isArray(node)) {
        node.forEach(walk);
        return;
      }
      if (node === null || typeof node !== "object") return;
      for (const [key, value] of Object.entries(node)) {
        if (key === "$ref" && typeof value === "string") refs.push(value);
        else walk(value);
      }
    };
    walk(openapi);

    expect(refs.length).toBeGreaterThan(0);
    for (const ref of refs) {
      expect(ref.startsWith("#/components/"), ref).toBe(true);
      const target = ref
        .slice(2)
        .split("/")
        .reduce<unknown>(
          (node, part) => (node as Record<string, unknown>)[part],
          openapi,
        );
      expect(target, ref).toBeDefined();
    }
  });
});
