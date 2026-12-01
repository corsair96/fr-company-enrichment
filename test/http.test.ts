import { afterEach, describe, expect, it, vi } from "vitest";

import { MAX_RESPONSE_BYTES, fetchText } from "../src/http";

function jsonResponse(body: string, init: ResponseInit = {}): Response {
  return new Response(body, {
    status: 200,
    headers: { "content-type": "application/json" },
    ...init,
  });
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("fetchText", () => {
  it("returns the body of a 200 response", async () => {
    const mock = vi.fn().mockResolvedValue(jsonResponse('{"ok":true}'));
    vi.stubGlobal("fetch", mock);

    await expect(
      fetchText("https://recherche-entreprises.api.gouv.fr/search?q=airbus", {
        allowedHosts: new Set(["recherche-entreprises.api.gouv.fr"]),
      }),
    ).resolves.toBe('{"ok":true}');
    expect(mock).toHaveBeenCalledOnce();
  });

  it("rejects non-https urls before any request", async () => {
    const mock = vi.fn();
    vi.stubGlobal("fetch", mock);

    await expect(fetchText("http://acme.fr")).rejects.toMatchObject({
      reason: "blocked_redirect",
    });
    expect(mock).not.toHaveBeenCalled();
  });

  it("rejects private and IP literals", async () => {
    const mock = vi.fn();
    vi.stubGlobal("fetch", mock);

    for (const url of [
      "https://169.254.169.254/latest/meta-data",
      "https://127.0.0.1/",
      "https://localhost/",
      "https://metadata.google.internal/",
    ]) {
      await expect(fetchText(url)).rejects.toMatchObject({
        reason: "blocked_redirect",
      });
    }
    expect(mock).not.toHaveBeenCalled();
  });

  it("enforces the host allowlist", async () => {
    const mock = vi.fn();
    vi.stubGlobal("fetch", mock);

    await expect(
      fetchText("https://evil.example-api.com/x", {
        allowedHosts: new Set(["api.gleif.org"]),
      }),
    ).rejects.toMatchObject({ reason: "blocked_redirect" });
    expect(mock).not.toHaveBeenCalled();
  });

  it("blocks redirects to private hosts", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response(null, {
          status: 302,
          headers: { location: "https://10.0.0.1/internal" },
        }),
      ),
    );

    await expect(fetchText("https://rdap.org/domain/acme.fr")).rejects.toMatchObject(
      { reason: "blocked_redirect" },
    );
  });

  it("follows a safe redirect", async () => {
    const mock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(null, {
          status: 301,
          headers: { location: "https://rdap.nic.fr/domain/acme.fr" },
        }),
      )
      .mockResolvedValueOnce(jsonResponse('{"ldhName":"acme.fr"}'));
    vi.stubGlobal("fetch", mock);

    await expect(fetchText("https://rdap.org/domain/acme.fr")).resolves.toBe(
      '{"ldhName":"acme.fr"}',
    );
    expect(mock).toHaveBeenCalledTimes(2);
  });

  it("maps 404 to not_found and other statuses to http_error", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValueOnce(new Response(null, { status: 404 })),
    );
    await expect(fetchText("https://rdap.org/domain/nope.fr")).rejects.toMatchObject(
      { reason: "not_found" },
    );

    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValueOnce(new Response(null, { status: 500 })),
    );
    await expect(fetchText("https://rdap.org/domain/acme.fr")).rejects.toMatchObject(
      { reason: "http_error" },
    );
  });

  it("rejects oversized responses by content-length", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response("x", {
          status: 200,
          headers: { "content-length": String(MAX_RESPONSE_BYTES + 1) },
        }),
      ),
    );

    await expect(fetchText("https://crt.sh/?q=acme.fr")).rejects.toMatchObject({
      reason: "too_large",
    });
  });

  it("rejects oversized streamed responses", async () => {
    const chunk = new Uint8Array(300_000).fill(97);
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(chunk);
        controller.enqueue(chunk);
        controller.close();
      },
    });

    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(stream)));

    await expect(fetchText("https://crt.sh/?q=acme.fr")).rejects.toMatchObject({
      reason: "too_large",
    });
  });

  it("aborts slow upstreams", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockImplementation((_url: string, init: RequestInit) => {
        return new Promise((_resolve, reject) => {
          init.signal?.addEventListener("abort", () => {
            reject(new DOMException("aborted", "AbortError"));
          });
        });
      }),
    );

    await expect(
      fetchText("https://crt.sh/?q=acme.fr", { timeoutMs: 25 }),
    ).rejects.toMatchObject({ reason: "timeout" });
  });
});
