/**
 * Secondary source: RDAP domain registration data.
 * https://rdap.org — no auth, follows the registry redirect.
 */

import { HttpFailure, fetchJson } from "../http";
import type { Outcome, SourceFailureReason } from "../types";

export const SOURCE_NAME = "RDAP";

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

export interface RdapData {
  status: string[];
  created: string | null;
  expires: string | null;
  registrar: string | null;
}

function readRegistrar(payload: Json): string | null {
  const entities = payload.entities;
  if (!Array.isArray(entities)) return null;

  for (const entry of entities) {
    const entity = asObject(entry);
    if (!entity) continue;

    const roles = entity.roles;
    if (!Array.isArray(roles) || !roles.includes("registrar")) continue;

    const vcard = entity.vcardArray;
    if (!Array.isArray(vcard)) continue;

    const fields = vcard[1];
    if (!Array.isArray(fields)) continue;

    for (const field of fields) {
      if (!Array.isArray(field)) continue;
      const [name, , , value] = field;
      if ((name === "fn" || name === "org") && typeof value === "string") {
        return value;
      }
    }
  }

  return null;
}

/** Fetches RDAP data for a validated domain. */
export async function fetchRdap(domain: string): Promise<Outcome<RdapData | null>> {
  try {
    const payload = await fetchJson(
      `https://rdap.org/domain/${encodeURIComponent(domain)}`,
    );

    const root = asObject(payload);
    if (!root) throw new HttpFailure("invalid_response", "not an object");

    const events = Array.isArray(root.events) ? root.events : [];
    const eventDate = (action: string): string | null => {
      for (const entry of events) {
        const event = asObject(entry);
        if (event && asString(event.eventAction) === action) {
          return asString(event.eventDate);
        }
      }
      return null;
    };

    const status = Array.isArray(root.status)
      ? root.status.filter((value): value is string => typeof value === "string")
      : [];

    return {
      ok: true,
      data: {
        status,
        created: eventDate("registration"),
        expires: eventDate("expiration"),
        registrar: readRegistrar(root),
      },
    };
  } catch (error) {
    const reason: SourceFailureReason =
      error instanceof HttpFailure ? error.reason : "invalid_response";
    return { ok: false, reason };
  }
}
