import { describe, expect, it } from "vitest";

import {
  employeesRange,
  frenchVatNumber,
  titleCase,
  toIsoDate,
  toYear,
} from "../src/format";

describe("titleCase", () => {
  it("title-cases registry text", () => {
    expect(titleCase("BLAGNAC")).toBe("Blagnac");
    expect(titleCase("2 ROND-POINT DEWOITINE")).toBe("2 Rond-Point Dewoitine");
    expect(titleCase("L'HAY-LES-ROSES")).toBe("L'Hay-les-Roses");
    expect(titleCase("SAINT-DENIS")).toBe("Saint-Denis");
    expect(titleCase("AGNEUX DE LA MOTTE")).toBe("Agneux de la Motte");
  });

  it("keeps nulls", () => {
    expect(titleCase(null)).toBeNull();
    expect(titleCase("")).toBeNull();
  });
});

describe("frenchVatNumber", () => {
  it("computes the INSEE key", () => {
    // Known pair: SIREN 383 474 814 (Airbus) → FR89 383474814
    expect(frenchVatNumber("383474814")).toBe("FR89383474814");
    expect(frenchVatNumber("812345678")).toBe("FR25812345678");
  });

  it("rejects invalid SIRENs", () => {
    expect(frenchVatNumber("123")).toBeNull();
    expect(frenchVatNumber(null)).toBeNull();
  });
});

describe("employeesRange", () => {
  it("maps SIRENE brackets", () => {
    expect(employeesRange("11")).toBe("10-19");
    expect(employeesRange("12")).toBe("20-49");
    expect(employeesRange("53")).toBe("10000+");
  });

  it("handles unknown brackets", () => {
    expect(employeesRange("99")).toBeNull();
    expect(employeesRange(null)).toBeNull();
  });
});

describe("dates", () => {
  it("normalizes ISO dates", () => {
    expect(toIsoDate("2015-03-12")).toBe("2015-03-12");
    expect(toIsoDate("2015-03-12T00:00:00")).toBe("2015-03-12");
    expect(toIsoDate("12/03/2015")).toBeNull();
  });

  it("extracts years", () => {
    expect(toYear("1985")).toBe(1985);
    expect(toYear("1985-04")).toBe(1985);
    expect(toYear(null)).toBeNull();
  });
});
