import { afterEach, describe, expect, it, vi } from "vitest";

import { NAF_LABELS } from "../src/data/naf";
import { domainQueries, fetchSirene, mapCompany, matchScore } from "../src/sources/sirene";

const rawAirbus = {
  siren: "383474814",
  nom_complet: "AIRBUS",
  nom_raison_sociale: "AIRBUS",
  nature_juridique: "5599",
  etat_administratif: "A",
  date_creation: "1991-10-18",
  activite_principale: "30.30Z",
  tranche_effectif_salarie: "52",
  finances: {
    "2023": { ca: 50000000000, resultat_net: 1000000000 },
    "2024": { ca: 57412795000, resultat_net: 2206027000 },
  },
  tva: ["FRZU383474814", "FR89383474814"],
  siege: {
    siret: "38347481400100",
    numero_voie: "2",
    type_voie: "ROND-POINT",
    libelle_voie: "DEWOITINE",
    code_postal: "31700",
    libelle_commune: "BLAGNAC",
    region: "76",
    adresse: "2 ROND-POINT DEWOITINE 31700 BLAGNAC",
  },
  dirigeants: [
    {
      nom: "FAURY",
      prenoms: "GUILLAUME",
      annee_de_naissance: "1968",
      qualite: "Président de SAS",
      type_dirigeant: "personne physique",
    },
    {
      siren: "438476913",
      denomination: "ERNST & YOUNG ET AUTRES",
      qualite: "Commissaire aux comptes titulaire",
      type_dirigeant: "personne morale",
    },
  ],
};

describe("domainQueries", () => {
  it("derives the brand stem from a domain", () => {
    expect(domainQueries("airbus.com")).toEqual({
      stem: "airbus",
      queries: ["airbus", "airbus.com"],
    });
  });

  it("splits hyphens and strips legal suffixes", () => {
    expect(domainQueries("acme-corp-sas.fr")).toEqual({
      stem: "acme corp",
      queries: ["acme corp", "acme-corp-sas", "acme-corp-sas.fr"],
    });
  });

  it("keeps multi-label domains anchored on the first label", () => {
    expect(domainQueries("acme.co.uk").stem).toBe("acme");
  });
});

describe("matchScore", () => {
  it("scores exact names at 1", () => {
    expect(matchScore("airbus", { nom_complet: "AIRBUS" })).toBe(1);
    expect(matchScore("acme", { sigle: "ACME", nom_complet: "SOCIETE ACME" })).toBe(1);
  });

  it("accepts trailing legal or group suffixes", () => {
    expect(matchScore("acme", { nom_complet: "ACME SAS" })).toBe(0.9);
    expect(matchScore("airbus", { nom_complet: "AIRBUS GROUP" })).toBe(0.9);
    expect(matchScore("totalenergies", { nom_complet: "TOTALENERGIES SE" })).toBe(0.9);
    expect(matchScore("acme", { nom_complet: "ACME GROUP SAS" })).toBe(0.9);
  });

  it("rejects unrelated companies", () => {
    expect(matchScore("airbus", { nom_complet: "ORANGE" })).toBeLessThan(0.85);
    expect(matchScore("acme", { nom_complet: "TOTALENERGIES" })).toBeLessThan(0.85);
  });

  it("ignores accents and punctuation", () => {
    expect(matchScore("electricite-de-france", { nom_complet: "ÉLECTRICITÉ DE FRANCE" })).toBe(1);
  });
});

describe("mapCompany", () => {
  it("maps SIRENE fields to the internal shape", () => {
    const company = mapCompany(rawAirbus);
    expect(company).not.toBeNull();
    if (!company) return;

    expect(company.siren).toBe("383474814");
    expect(company.siret_siege).toBe("38347481400100");
    expect(company.legal_form).toBe("SA");
    expect(company.status).toBe("active");
    expect(company.creation_date).toBe("1991-10-18");
    expect(company.address).toEqual({
      street: "2 Rond-Point Dewoitine",
      postal_code: "31700",
      city: "Blagnac",
      region: "Occitanie",
    });
    expect(company.activity.naf_code).toBe("30.30Z");
    expect(company.activity.naf_label).toBe(NAF_LABELS["30.30Z"]);
    expect(company.financials.revenue_latest).toBe("57412795000");
    expect(company.financials.revenue_year).toBe(2024);
    expect(company.financials.employees_range).toBe("5000-9999");
    expect(company.vat_number).toBe("FR89383474814");
  });

  it("maps physical and legal officers", () => {
    const company = mapCompany(rawAirbus);
    expect(company?.officers).toEqual([
      {
        name: "FAURY",
        first_name: "Guillaume",
        role: "Président de SAS",
        birth_year: 1968,
      },
      {
        name: "ERNST & YOUNG ET AUTRES",
        first_name: null,
        role: "Commissaire aux comptes titulaire",
        birth_year: null,
      },
    ]);
  });

  it("handles missing optional fields", () => {
    const company = mapCompany({
      siren: "123456789",
      nom_complet: "MINIMAL",
      etat_administratif: "C",
    });

    expect(company).not.toBeNull();
    expect(company?.legal_form).toBeNull();
    expect(company?.status).toBe("ceased");
    expect(company?.address).toBeNull();
    expect(company?.financials.revenue_latest).toBeNull();
    expect(company?.officers).toEqual([]);
    expect(company?.vat_number).toBe("FR32123456789");
  });

  it("rejects entries without a valid SIREN", () => {
    expect(mapCompany({ siren: "123", nom_complet: "X" })).toBeNull();
    expect(mapCompany({ nom_complet: "X" })).toBeNull();
  });
});

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("fetchSirene SIRET", () => {
  it("finds the establishment in matching_etablissements", async () => {
    const payload = {
      results: [
        {
          ...rawAirbus,
          matching_etablissements: [
            {
              siret: "38347481400100",
              est_siege: true,
              adresse: "2 ROND-POINT DEWOITINE 31700 BLAGNAC",
              date_debut_activite: "1991-10-18",
            },
          ],
        },
      ],
    };

    vi.stubGlobal(
      "fetch",
      vi.fn().mockImplementation(() => Promise.resolve(jsonResponse(payload))),
    );

    const outcome = await fetchSirene({
      kind: "siret",
      siret: "38347481400100",
    });

    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;

    expect(outcome.data.company?.siren).toBe("383474814");
    expect(outcome.data.establishment).toMatchObject({
      siret: "38347481400100",
      nic: "00100",
      type_etablissement: "SIEGE",
      est_siege: true,
    });
  });

  it("returns no company when the SIRET does not match", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(jsonResponse({ results: [] })),
    );

    await expect(
      fetchSirene({ kind: "siret", siret: "38347481400100" }),
    ).resolves.toEqual({ ok: true, data: { company: null } });
  });

  it("retries once after a 429 instead of failing the request", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(null, { status: 429, headers: { "retry-after": "0" } }),
      )
      .mockImplementation(() =>
        Promise.resolve(jsonResponse({ results: [rawAirbus] })),
      );
    vi.stubGlobal("fetch", fetchMock);

    const outcome = await fetchSirene({ kind: "siren", siren: "383474814" });

    expect(outcome.ok).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});
