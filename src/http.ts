/**
 * Hardened outbound HTTP helpers (see `docs/security.md` §3).
 *
 * Every outbound call gets:
 * - a 5s timeout via AbortController
 * - a 512 KB response cap
 * - redirect targets re-validated (https + public hostname + optional allowlist)
 * - an identifying User-Agent
 */

import type { SourceFailureReason } from "./types";

const USER_AGENT = "fr-company-enrichment/1.0 (x402 endpoint)";
export const FETCH_TIMEOUT_MS = 5_000;
export const MAX_RESPONSE_BYTES = 512_000;
const MAX_REDIRECTS = 3;

const BLOCKED_SUFFIXES = [
  ".local",
  ".localhost",
  ".internal",
  ".localdomain",
  ".lan",
  ".home",
  ".corp",
  ".intranet",
];

export class HttpFailure extends Error {
  readonly reason: SourceFailureReason;
  /** Delay requested by an upstream `Retry-After` header, in milliseconds. */
  retryAfterMs?: number;

  constructor(reason: SourceFailureReason, message?: string) {
    super(message ?? reason);
    this.name = "HttpFailure";
    this.reason = reason;
  }
}

/** Parses `Retry-After` (delta-seconds or HTTP date), capped to 5s. */
function parseRetryAfter(response: Response): number | undefined {
  const raw = response.headers.get("retry-after");
  if (!raw) return undefined;

  const seconds = Number(raw);
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.min(seconds * 1_000, 5_000);
  }

  const date = Date.parse(raw);
  if (!Number.isNaN(date)) {
    return Math.min(Math.max(0, date - Date.now()), 5_000);
  }

  return undefined;
}

export interface FetchOptions {
  /** Exact hostnames allowed for the initial request and every redirect. */
  allowedHosts?: ReadonlySet<string>;
  timeoutMs?: number;
  accept?: string;
  /** Extra request headers (never used for secrets in URLs). */
  headers?: Readonly<Record<string, string>>;
}

function isPublicHostname(hostname: string): boolean {
  const host = hostname.toLowerCase();

  if (host.length === 0 || host.length > 253) return false;
  if (host.startsWith("[") || host.includes(":")) return false;
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(host)) return false;
  if (/^(0x[0-9a-f]+|\d+)$/.test(host)) return false;
  if (host === "localhost") return false;
  if (!/^[a-z0-9.-]+$/.test(host)) return false;
  if (!host.includes(".")) return false;

  for (const suffix of BLOCKED_SUFFIXES) {
    if (host.endsWith(suffix)) return false;
  }

  return true;
}

function checkUrl(rawUrl: string, allowedHosts?: ReadonlySet<string>): URL {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new HttpFailure("network_error", "invalid url");
  }

  if (url.protocol !== "https:") {
    throw new HttpFailure("blocked_redirect", "non-https url");
  }
  if (url.username || url.password) {
    throw new HttpFailure("blocked_redirect", "credentials in url");
  }
  if (url.port !== "" && url.port !== "443") {
    throw new HttpFailure("blocked_redirect", "non-default port");
  }
  if (!isPublicHostname(url.hostname)) {
    throw new HttpFailure("blocked_redirect", "non-public host");
  }
  if (allowedHosts && !allowedHosts.has(url.hostname.toLowerCase())) {
    throw new HttpFailure("blocked_redirect", "host not allowed");
  }

  return url;
}

async function readCapped(response: Response): Promise<string> {
  const declared = Number(response.headers.get("content-length") ?? "0");
  if (Number.isFinite(declared) && declared > MAX_RESPONSE_BYTES) {
    throw new HttpFailure("too_large", "content-length above cap");
  }

  if (!response.body) return "";

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let received = 0;
  let text = "";

  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      received += value.byteLength;
      if (received > MAX_RESPONSE_BYTES) {
        void reader.cancel().catch(() => undefined);
        throw new HttpFailure("too_large", "body above cap");
      }
      text += decoder.decode(value, { stream: true });
    }
  } finally {
    reader.releaseLock();
  }

  return text + decoder.decode();
}

/** Fetches a URL as text, following at most three validated redirects. */
export async function fetchText(
  rawUrl: string,
  options: FetchOptions = {},
): Promise<string> {
  const timeoutMs = options.timeoutMs ?? FETCH_TIMEOUT_MS;
  const headers: Record<string, string> = {
    "user-agent": USER_AGENT,
    accept: options.accept ?? "application/json",
    ...options.headers,
  };

  let current = checkUrl(rawUrl, options.allowedHosts);

  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    try {
      let response: Response;
      try {
        response = await fetch(current.toString(), {
          method: "GET",
          headers,
          redirect: "manual",
          signal: controller.signal,
        });
      } catch {
        if (controller.signal.aborted) throw new HttpFailure("timeout");
        throw new HttpFailure("network_error");
      }

      if (response.status >= 300 && response.status < 400) {
        const location = response.headers.get("location");
        if (!location) throw new HttpFailure("http_error", "redirect without location");
        if (hop === MAX_REDIRECTS) {
          throw new HttpFailure("blocked_redirect", "too many redirects");
        }

        let next: URL;
        try {
          next = new URL(location, current);
        } catch {
          throw new HttpFailure("blocked_redirect", "invalid redirect target");
        }
        current = checkUrl(next.toString(), options.allowedHosts);
        continue;
      }

      if (!response.ok) {
        if (response.status === 404) throw new HttpFailure("not_found");
        const failure = new HttpFailure("http_error", String(response.status));
        failure.retryAfterMs = parseRetryAfter(response);
        throw failure;
      }

      try {
        return await readCapped(response);
      } catch (error) {
        if (error instanceof HttpFailure) throw error;
        if (controller.signal.aborted) throw new HttpFailure("timeout");
        throw new HttpFailure("network_error");
      }
    } finally {
      clearTimeout(timer);
    }
  }

  throw new HttpFailure("blocked_redirect", "too many redirects");
}

/** Fetches and parses JSON, mapping every failure to a `HttpFailure`. */
export async function fetchJson(
  rawUrl: string,
  options: FetchOptions = {},
): Promise<unknown> {
  const text = await fetchText(rawUrl, options);
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new HttpFailure("invalid_response", "malformed json");
  }
}
