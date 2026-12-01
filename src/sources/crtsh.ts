/**
 * Secondary source: crt.sh certificate transparency logs.
 * Best-effort only: crt.sh is frequently slow, so the call is capped at 4s here
 * and at a 2.5s deadline in the request pipeline. Its failure never fails the
 * request.
 */

import { HttpFailure, fetchJson } from "../http";
import type { Outcome, SourceFailureReason } from "../types";

export const SOURCE_NAME = "crt.sh";

const ALLOWED_HOSTS: ReadonlySet<string> = new Set(["crt.sh"]);

type Json = Record<string, unknown>;

function asObject(value: unknown): Json | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Json)
    : null;
}

function asString(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed === "" ? null : trimmed;
}

export interface CrtshData {
  subdomains: string[];
  cert_issued: string | null;
  cert_expires: string | null;
}

/** Fetches certificate transparency data for a validated domain. */
export async function fetchCrtsh(
  domain: string,
): Promise<Outcome<CrtshData | null>> {
  try {
    const url = new URL("https://crt.sh/");
    url.searchParams.set("q", domain);
    url.searchParams.set("output", "json");

    const payload = await fetchJson(url.toString(), {
      allowedHosts: ALLOWED_HOSTS,
      timeoutMs: 4000,
    });

    if (!Array.isArray(payload)) {
      throw new HttpFailure("invalid_response", "expected an array");
    }

    const subdomains = new Set<string>();
    let issued: string | null = null;
    let expires: string | null = null;

    for (const entry of payload) {
      const record = asObject(entry);
      if (!record) continue;

      issued ??= asString(record.not_before);
      expires ??= asString(record.not_after);

      const names = asString(record.name_value);
      if (!names) continue;

      for (const name of names.split("\n")) {
        const label = name.trim().toLowerCase();
        if (!label || label === domain) continue;
        if (label.startsWith("*.")) continue;
        if (!label.endsWith(`.${domain}`)) continue;
        if (subdomains.size >= 50) break;
        subdomains.add(label);
      }
    }

    return {
      ok: true,
      data: {
        subdomains: [...subdomains].sort(),
        cert_issued: issued,
        cert_expires: expires,
      },
    };
  } catch (error) {
    const reason: SourceFailureReason =
      error instanceof HttpFailure ? error.reason : "invalid_response";
    return { ok: false, reason };
  }
}
