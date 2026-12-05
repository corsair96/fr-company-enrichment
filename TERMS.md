# Terms of Service

**French Company Enrichment API**
Last updated: 2026-12-05

This file governs use of the **hosted service** at
`https://fr-company-enrichment.apiforge.workers.dev` and the associated MCP
endpoint. It is separate from the source-code licence (see `LICENSE`): you may
be licensed to reuse the code and still be bound by these terms when calling the
hosted service.

## 1. The service

The service returns publicly available information about French companies,
assembled from public registries and open sources. It is provided **as is**, for
informational purposes.

## 2. Payment

- Each successful call costs **0.02 USDC** on Base mainnet (`eip155:8453`),
  settled through x402 before data is returned.
- Payment is final. Because settlement happens on-chain before the response is
  produced, a completed call is not refundable.
- **No result, no charge.** Malformed input is rejected with `400` before
  settlement. A well-formed query that matches no company is resolved through
  SIRENE *before* settlement and returns `404` without taking payment. If an
  upstream source fails before settlement, the call returns `503` and is not
  charged.
- If a settlement succeeded but no data could be returned, open an issue with
  your settlement receipt and we will review a refund.

## 3. Acceptable use

You agree not to:

- use the service for unlawful purposes, or to violate anyone's rights;
- attempt to bypass payment, or replay, forge or tamper with payment headers;
- probe, scan or attempt to access systems beyond the documented endpoints;
- resell raw bulk dumps of the data as a competing dataset;
- place a load that degrades the service for other callers (the service applies
  per-IP rate limits).

Automated and agent-driven use is explicitly allowed and expected.

## 4. Data and accuracy

- Source data comes from third parties (INSEE/SIRENE, GLEIF, Pappers, public
  domain records) and may be incomplete, outdated or wrong.
- Results are cached for up to 24 hours, so a response may not reflect the
  latest registry state.
- The service is **not** a credit rating, a solvency assessment, or legal advice.
  Do not use it as the sole basis for a lending, hiring or compliance decision.

## 5. Availability

The service is offered on a best-effort basis, with no uptime guarantee. It may
change, be rate limited, or be discontinued at any time. No liability is
accepted for losses arising from unavailability or from reliance on returned
data, to the maximum extent permitted by law.

## 6. Personal data

Company records include the names of company officers, which are published in
public registries. The service does not build profiles, does not combine data
with other sources beyond those listed, and does not store request contents
beyond a 24-hour result cache and aggregate counters.

## 7. Changes

These terms may be updated. The date at the top of this file is authoritative;
continued use after a change constitutes acceptance.

## 8. Contact

Open an issue at
<https://github.com/corsair96/fr-company-enrichment/issues>.
