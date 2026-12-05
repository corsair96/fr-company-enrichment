import { describe, expect, it } from "vitest";

import {
  isValidSiren,
  isValidSiret,
  normalizeDomain,
  normalizeSiren,
  normalizeSiret,
  parseEnrichQuery,
  passesLuhn,
} from "../src/validate";

describe("normalizeDomain", () => {
  it("accepts bare public domains", () => {
    expect(normalizeDomain("acme.fr")).toBe("acme.fr");
    expect(normalizeDomain("airbus.com")).toBe("airbus.com");
    expect(normalizeDomain("sub.acme.co.uk")).toBe("sub.acme.co.uk");
  });

  it("normalizes case, www, scheme and path", () => {
    expect(normalizeDomain("  ACME.FR ")).toBe("acme.fr");
    expect(normalizeDomain("www.acme.fr")).toBe("acme.fr");
    expect(normalizeDomain("https://acme.fr/contact?x=1")).toBe("acme.fr");
    expect(normalizeDomain("http://www.acme.dev/")).toBe("acme.dev");
  });

  it("rejects IP addresses in every common form", () => {
    expect(normalizeDomain("127.0.0.1")).toBeNull();
    expect(normalizeDomain("10.0.0.1")).toBeNull();
    expect(normalizeDomain("192.168.1.1")).toBeNull();
    expect(normalizeDomain("169.254.169.254")).toBeNull();
    expect(normalizeDomain("0x7f000001")).toBeNull();
    expect(normalizeDomain("2130706433")).toBeNull();
    expect(normalizeDomain("[::1]")).toBeNull();
  });

  it("rejects internal hostnames", () => {
    expect(normalizeDomain("localhost")).toBeNull();
    expect(normalizeDomain("api.internal")).toBeNull();
    expect(normalizeDomain("metadata.google.internal")).toBeNull();
    expect(normalizeDomain("printer.local")).toBeNull();
    expect(normalizeDomain("app.test")).toBeNull();
  });

  it("rejects credentials, ports and encoded input", () => {
    expect(normalizeDomain("acme.fr:8080")).toBeNull();
    expect(normalizeDomain("user@acme.fr")).toBeNull();
    expect(normalizeDomain("acme.fr%2f@evil.com")).toBeNull();
    expect(normalizeDomain("acme.fr\\evil.com")).toBeNull();
  });

  it("enforces the TLD allowlist", () => {
    expect(normalizeDomain("acme.ru")).toBeNull();
    expect(normalizeDomain("acme.xyz")).toBeNull();
    expect(normalizeDomain("acme.com.au")).toBeNull();
    expect(normalizeDomain("acme.eu")).toBe("acme.eu");
  });

  it("rejects malformed labels", () => {
    expect(normalizeDomain("")).toBeNull();
    expect(normalizeDomain("-acme.fr")).toBeNull();
    expect(normalizeDomain("acme-.fr")).toBeNull();
    expect(normalizeDomain("acme..fr")).toBeNull();
    expect(normalizeDomain("acme")).toBeNull();
    expect(normalizeDomain(`${"a".repeat(64)}.fr`)).toBeNull();
  });
});

describe("normalizeSiren", () => {
  it("accepts nine digits, with or without separators", () => {
    expect(normalizeSiren("552081317")).toBe("552081317");
    expect(normalizeSiren("552 081 317")).toBe("552081317");
  });

  it("rejects anything else", () => {
    expect(normalizeSiren("55208131")).toBeNull();
    expect(normalizeSiren("5520813170")).toBeNull();
    expect(normalizeSiren("55208131a")).toBeNull();
    expect(normalizeSiren("")).toBeNull();
    expect(normalizeSiren("000000000")).toBeNull();
    expect(normalizeSiren("999 999 999")).toBeNull();
  });

  it("rejects a number with an invalid Luhn checksum", () => {
    expect(normalizeSiren("123456789")).toBeNull();
    expect(normalizeSiren("812345678")).toBeNull();
  });
});

describe("normalizeSiret", () => {
  it("accepts fourteen digits, with or without separators", () => {
    expect(normalizeSiret("38347481400100")).toBe("38347481400100");
    expect(normalizeSiret("383 474 814 001 00")).toBe("38347481400100");
  });

  it("rejects anything else", () => {
    expect(normalizeSiret("3834748140010")).toBeNull();
    expect(normalizeSiret("383474814001000")).toBeNull();
    expect(normalizeSiret("3834748140010a")).toBeNull();
    expect(normalizeSiret("")).toBeNull();
    expect(normalizeSiret("00000000000000")).toBeNull();
    expect(normalizeSiret("99999999999999")).toBeNull();
  });

  it("rejects a SIRET with an invalid Luhn checksum", () => {
    expect(normalizeSiret("38347481400015")).toBeNull();
  });
});

describe("Luhn checksums", () => {
  it("recognises valid SIREN and SIRET values", () => {
    expect(passesLuhn("383474814")).toBe(true);
    expect(passesLuhn("38347481400100")).toBe(true);
    expect(isValidSiren("552081317")).toBe(true);
    expect(isValidSiret("38347481400100")).toBe(true);
  });

  it("rejects values with a bad checksum", () => {
    expect(passesLuhn("123456789")).toBe(false);
    expect(isValidSiren("123456789")).toBe(false);
    expect(isValidSiret("38347481400015")).toBe(false);
  });
});

describe("parseEnrichQuery", () => {
  it("returns a domain query", () => {
    expect(parseEnrichQuery({ domain: "acme.fr" })).toEqual({
      ok: true,
      query: { kind: "domain", domain: "acme.fr" },
    });
  });

  it("returns a siren query", () => {
    expect(parseEnrichQuery({ siren: "383474814" })).toEqual({
      ok: true,
      query: { kind: "siren", siren: "383474814" },
    });
  });

  it("returns a siret query", () => {
    expect(parseEnrichQuery({ siret: "38347481400100" })).toEqual({
      ok: true,
      query: { kind: "siret", siret: "38347481400100" },
    });
  });

  it("rejects sending both domain and siren", () => {
    expect(
      parseEnrichQuery({ domain: "acme.fr", siren: "383474814" }).ok,
    ).toBe(false);
  });

  it("rejects missing and invalid input", () => {
    expect(parseEnrichQuery({}).ok).toBe(false);
    expect(parseEnrichQuery({ domain: "127.0.0.1" }).ok).toBe(false);
    expect(parseEnrichQuery({ siren: "12" }).ok).toBe(false);
    expect(parseEnrichQuery({ siret: "123" }).ok).toBe(false);
  });

  it("rejects checksum-invalid SIREN and SIRET values", () => {
    expect(parseEnrichQuery({ siren: "123456789" }).ok).toBe(false);
    expect(parseEnrichQuery({ siret: "38347481400015" }).ok).toBe(false);
  });

  it("rejects repeated parameters", () => {
    expect(parseEnrichQuery({ domain: ["acme.fr", "evil.com"] }).ok).toBe(false);
  });
});
