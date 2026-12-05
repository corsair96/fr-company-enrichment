import { describe, expect, it } from "vitest";

import { BASE_MAINNET, PAY_TO, USDC_BASE, buildRoutes, priceFromAtomic, wireAccepts } from "../src/payment";

describe("x402 payment routes", () => {
  it("advertises price, network and payee", () => {
    const route = buildRoutes(BASE_MAINNET, priceFromAtomic("20000"))["GET /enrich"];
    const accept = route.accepts[0]!;

    expect(accept).toMatchObject({
      scheme: "exact",
      price: "$0.02",
      network: "eip155:8453",
      payTo: PAY_TO,
    });
    expect(accept.extra.paymentFlow).toBe("upfront");
  });

  it("links the MCP endpoint through accepts[].extra.mcpServer", () => {
    const route = buildRoutes(
      BASE_MAINNET,
      "$0.02",
      "https://fr-company-enrichment-mcp.example/mcp",
    )["GET /enrich"];

    expect(route.accepts[0]!.extra).toMatchObject({
      paymentFlow: "upfront",
      mcpServer: "https://fr-company-enrichment-mcp.example/mcp",
    });
  });

  it("omits mcpServer when no MCP endpoint is configured", () => {
    const route = buildRoutes(BASE_MAINNET, "$0.02")["GET /enrich"];
    expect(route.accepts[0]!.extra).not.toHaveProperty("mcpServer");
  });
});

describe("wireAccepts", () => {
  it("publishes the same terms as the 402 challenge", () => {
    const [accept] = wireAccepts(BASE_MAINNET, "20000", "https://mcp.example/mcp");

    expect(accept).toMatchObject({
      scheme: "exact",
      network: "eip155:8453",
      amount: "20000",
      asset: USDC_BASE,
      payTo: PAY_TO,
      maxTimeoutSeconds: 60,
      extra: { name: "USD Coin", version: "2", paymentFlow: "upfront" },
    });
    expect(accept!.extra).toHaveProperty("mcpServer", "https://mcp.example/mcp");
  });
});
