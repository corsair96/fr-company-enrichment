import { describe, expect, it } from "vitest";

import { aggregate, confidenceScore } from "../src/aggregate";
import type { CompanyMatch } from "../src/types";

const company: CompanyMatch = {
  siren: "383474814",
  siret_siege: "38347481400100",
  name: "AIRBUS",
  legal_name: "AIRBUS",
  legal_form: "SA",
  legal_form_code: "5599",
  status: "active",
  creation_date: "1991-10-18",
  closing_date: null,
  address: {
    street: "2 Rond-Point Dewoitine",
    postal_code: "31700",
    city: "Blagnac",
    region: "Occitanie",
  },
  activity: {
    naf_code: "30.30Z",
    naf_label: "Construction aéronautique et spatiale",
    description: null,
  },
  financials: {
    capital: null,
    revenue_latest: "57412795000",
    revenue_year: 2024,
    employees_range: "5000-9999",
  },
  officers: [
    { name: "FAURY", first_name: "Guillaume", role: "Président de SAS", birth_year: 1968 },
  ],
  vat_number: "FR89383474814",
};

const domainQuery = { kind: "domain", domain: "airbus.com" } as const;
const sirenQuery = { kind: "siren", siren: "383474814" } as const;

describe("confidenceScore", () => {
  it("is 1.0 when every attempted source matched", () => {
    expect(
      confidenceScore([
        { name: "recherche-entreprises.api.gouv.fr", matched: true },
        { name: "GLEIF LEI", matched: true },
        { name: "RDAP", matched: true },
        { name: "crt.sh", matched: true },
      ]),
    ).toBe(1);
  });

  it("penalizes missing secondary sources", () => {
    expect(
      confidenceScore([
        { name: "recherche-entreprises.api.gouv.fr", matched: true },
        { name: "GLEIF LEI", matched: true },
        { name: "RDAP", matched: true },
        { name: "crt.sh", matched: false, reason: "timeout" },
      ]),
    ).toBe(0.95);
  });

  it("normalizes by attempted sources", () => {
    expect(
      confidenceScore([
        { name: "recherche-entreprises.api.gouv.fr", matched: true },
        { name: "GLEIF LEI", matched: true },
      ]),
    ).toBe(1);
  });

  it("caps at 0.3 without SIRENE", () => {
    expect(
      confidenceScore([{ name: "GLEIF LEI", matched: true }]),
    ).toBe(0.3);
  });
});

describe("aggregate", () => {
  it("builds the documented response shape", () => {
    const result = aggregate({
      query: domainQuery,
      company,
      gleif: {
        ok: true,
        data: { lei: "529900FCMZ4LKXFD0R69", legal_name: "AIRBUS", corroborates_siren: true },
      },
      rdap: {
        ok: true,
        data: { status: ["clientTransferProhibited"], created: null, expires: null, registrar: null },
      },
      crtsh: { ok: true, data: { subdomains: [], cert_issued: null, cert_expires: null } },
    });

    expect(result.siren).toBe("383474814");
    expect(result.website).toBe("https://airbus.com");
    expect(result.identifiers.lei).toBe("529900FCMZ4LKXFD0R69");
    expect(result.identifiers.vat_number).toBe("FR89383474814");
    expect(result.identifiers.ics).toBe("383474814");
    expect(result.confidence).toBe(1);
    expect(result.cached).toBe(false);
    expect(result.sources).toHaveLength(4);
    expect(result.timestamp).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  });

  it("marks failed secondary sources with a reason", () => {
    const result = aggregate({
      query: domainQuery,
      company,
      gleif: { ok: true, data: null },
      rdap: { ok: false, reason: "timeout" },
      crtsh: { ok: false, reason: "too_large" },
    });

    expect(result.sources).toEqual([
      { name: "recherche-entreprises.api.gouv.fr", matched: true },
      { name: "GLEIF LEI", matched: false },
      { name: "RDAP", matched: false, reason: "timeout" },
      { name: "crt.sh", matched: false, reason: "too_large" },
    ]);
    expect(result.confidence).toBe(0.74);
    expect(result.identifiers.lei).toBeNull();
  });

  it("omits domain-only sources for SIREN lookups", () => {
    const result = aggregate({
      query: sirenQuery,
      company,
      gleif: {
        ok: true,
        data: { lei: "529900FCMZ4LKXFD0R69", legal_name: "AIRBUS", corroborates_siren: true },
      },
    });

    expect(result.website).toBeNull();
    expect(result.sources.map((entry) => entry.name)).toEqual([
      "recherche-entreprises.api.gouv.fr",
      "GLEIF LEI",
    ]);
    expect(result.confidence).toBe(1);
  });

  it("enriches missing fields from Pappers without duplicating officers", () => {
    const companyWithoutRevenue: CompanyMatch = {
      ...company,
      financials: { ...company.financials, revenue_latest: null, revenue_year: null, capital: null },
    };

    const result = aggregate({
      query: domainQuery,
      company: companyWithoutRevenue,
      gleif: { ok: true, data: null },
      pappers: {
        ok: true,
        data: {
          officers: [
            { name: "FAURY", first_name: "Guillaume", role: "Président", birth_year: 1968 },
            { name: "REX", first_name: "Carmen-Maja", role: "Directeur Général", birth_year: 1971 },
          ],
          capital: "3000000000",
          revenue_latest: "60000000000",
          revenue_year: 2025,
          employees_range: "10000+",
          vat_number: null,
          bodacc_count: 2,
          last_bodacc_date: "2026-01-12",
        },
      },
    });

    expect(result.financials.capital).toBe("3000000000");
    expect(result.financials.revenue_latest).toBe("60000000000");
    expect(result.financials.revenue_year).toBe(2025);
    expect(result.officers).toHaveLength(2);
    expect(result.officers[1]?.name).toBe("REX");
  });
});
