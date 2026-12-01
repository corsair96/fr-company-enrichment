import { afterEach, describe, expect, it, vi } from "vitest";

import { enrichCompany, withDeadline } from "../src/pipeline";
import type { Outcome } from "../src/types";

const never = new Promise<Outcome<null>>(() => undefined);

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("withDeadline", () => {
  it("passes through a source outcome that arrives in time", async () => {
    const fast = Promise.resolve<Outcome<null>>({ ok: true, data: null });
    await expect(withDeadline(fast, 5_000)).resolves.toEqual({
      ok: true,
      data: null,
    });
  });

  it("passes through a source failure that arrives in time", async () => {
    const failed = Promise.resolve<Outcome<null>>({
      ok: false,
      reason: "http_error",
    });
    await expect(withDeadline(failed, 5_000)).resolves.toEqual({
      ok: false,
      reason: "http_error",
    });
  });

  it("reports a timeout when the source is too slow", async () => {
    await expect(withDeadline(never, 10)).resolves.toEqual({
      ok: false,
      reason: "timeout",
    });
  });

  it("never rejects, even if the source does", async () => {
    const throwing = Promise.reject<Outcome<null>>(new Error("boom"));
    await expect(withDeadline(throwing, 5_000)).resolves.toEqual({
      ok: false,
      reason: "network_error",
    });
  });
});

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("enrichCompany failure modes", () => {
  it("returns 404 when SIRENE answers with no match", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(jsonResponse({ results: [] })),
    );

    await expect(
      enrichCompany({}, { kind: "siren", siren: "383474814" }),
    ).resolves.toEqual({
      ok: false,
      status: 404,
      body: {
        error: "company_not_found",
        detail: "No French company matched the provided domain, SIREN or SIRET",
      },
    });
  });

  it("returns 404 for a nonexistent SIRET", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(jsonResponse({ results: [] })),
    );

    await expect(
      enrichCompany({}, { kind: "siret", siret: "00000000000000" }),
    ).resolves.toEqual({
      ok: false,
      status: 404,
      body: {
        error: "company_not_found",
        detail: "No French company matched the provided domain, SIREN or SIRET",
      },
    });
  });

  it("returns 503 when SIRENE is unreachable", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(new Response(null, { status: 500 })),
    );

    await expect(
      enrichCompany({}, { kind: "siren", siren: "383474814" }),
    ).resolves.toEqual({
      ok: false,
      status: 503,
      body: {
        error: "upstream_timeout",
        detail: "One or more data sources did not respond",
      },
    });
  });
});
