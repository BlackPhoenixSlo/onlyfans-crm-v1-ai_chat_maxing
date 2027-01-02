// @vitest-environment node
/**
 * describeLoadError — the one place an upstream failure becomes English.
 *
 * It lives in relay.ts beside the code that formats `upstream <status>: <body>`,
 * because the two must agree on that shape. These cases pin the split that
 * actually matters to an operator: a 404 is PERMANENT (the thing is gone; no
 * amount of retrying helps) while a timeout/network/session error is transient
 * and retrying is exactly right.
 */
import { afterEach, describe, expect, it, vi } from "vitest";

import { describeLoadError, relay, RelayError, writeErr } from "@/lib/relay";

const err = (m: string) => new Error(m);

describe("describeLoadError", () => {
  it("reads the real 404 body a deleted fan produces", () => {
    // Verbatim from prod: a fan deleted his account mid-conversation.
    const raw = 'upstream 404: {"error":{"code":0,"message":"User not found"}}';
    const out = describeLoadError(err(raw), "This fan's OnlyFans account no longer exists.");
    expect(out).toBe("This fan's OnlyFans account no longer exists.");
    // The raw json must never reach the operator.
    expect(out).not.toContain('{"error"');
    expect(out).not.toContain("upstream");
  });

  it("defaults a 404 to wording that is true ANYWHERE", () => {
    // The caller decides what was missing. A roster or vault-list query must not
    // claim a fan's account is gone — that default was a bug caught in review.
    expect(describeLoadError(err("upstream 404: nope"))).toBe("OnlyFans no longer has this.");
  });

  it("separates the transient failures, because those ARE worth retrying", () => {
    expect(describeLoadError(err("upstream timeout: ..."))).toContain("timed out");
    expect(describeLoadError(err("upstream proxy_unreachable: ..."))).toContain("Can't reach");
    expect(describeLoadError(err("upstream network: ..."))).toContain("Can't reach");
    expect(describeLoadError(err("upstream 401: Access denied"))).toContain("session expired");
    expect(describeLoadError(err("upstream 403: Access denied"))).toContain("session expired");
  });

  it("never claims a transient failure is permanent", () => {
    for (const m of ["upstream timeout: x", "upstream 401: x", "upstream network: x"]) {
      expect(describeLoadError(err(m), "GONE")).not.toBe("GONE");
    }
  });

  it("passes an unrecognised error through rather than swallowing it", () => {
    expect(describeLoadError(err("HTTP 500"))).toBe("Couldn't refresh: HTTP 500");
  });

  it("survives a null/blank error without rendering 'undefined'", () => {
    expect(describeLoadError(null)).toBe("Couldn't refresh: unknown error");
    expect(describeLoadError(undefined)).toBe("Couldn't refresh: unknown error");
    expect(describeLoadError({})).toBe("Couldn't refresh: unknown error");
  });
});

describe("writeErr (real relay.post responses)", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  async function postErr(status: number, body: string, contentType = "application/json") {
    vi.stubGlobal("window", { location: { origin: "http://localhost", search: "" } });
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(body, { status, headers: { "Content-Type": contentType } })),
    );
    try {
      await relay.post("/api/test", {}, { shareToken: "" });
      throw new Error("expected failure");
    } catch (e) {
      expect(e).toBeInstanceOf(RelayError);
      return e;
    }
  }

  it("extracts OF error.message and strips safe tags while rejecting leftover angle brackets", async () => {
    const e1 = await postErr(
      502,
      JSON.stringify({
        detail: {
          error: "of_create_failed",
          detail: '429 for https://onlyfans.com/api2/v2/vault/lists\n{"error":{"code":429,"message":"<b>Too many</b> requests"}}',
        },
      }),
    );
    expect(writeErr(e1, "Failed to create folder")).toBe("Failed to create folder: Too many requests");

    for (const badMsg of ["<img src=x", "<<b>script>"]) {
      const eBad = await postErr(
        502,
        JSON.stringify({ detail: { error: "of_create_failed", detail: JSON.stringify({ error: { message: badMsg } }) } }),
      );
      expect(writeErr(eBad, "Failed to create folder")).toBe("Failed to create folder (HTTP 502)");
    }
  });

  it("shows plain-sentence 4xx detail (not_in_mirror, OTP 404) while blocking HTML/JSON/5xx", async () => {
    const eMirror = await postErr(
      404,
      JSON.stringify({
        detail: {
          error: "not_in_mirror",
          detail: "these media are not in this model's vault — the page was probably showing another model",
          media_ids: [1],
        },
      }),
    );
    expect(writeErr(eMirror, "Failed to create folder")).toBe(
      "Failed to create folder: these media are not in this model's vault — the page was probably showing another model",
    );

    const eOtp = await postErr(404, JSON.stringify({ detail: "Login job expired" }));
    expect(writeErr(eOtp, "Failed to submit code")).toBe("Failed to submit code: Login job expired");

    const e422 = await postErr(
      422,
      JSON.stringify({ detail: [{ loc: ["body", "price"], msg: "Input should be greater than or equal to 0" }] }),
    );
    expect(writeErr(e422, "Failed to save")).toBe("Failed to save: Input should be greater than or equal to 0");

    const e401 = await postErr(401, "sign in required", "text/plain");
    expect(writeErr(e401, "Failed to save")).toBe("Failed to save: sign in required");

    const eEmpty = await postErr(400, "", "text/plain");
    expect(writeErr(eEmpty, "Failed to save")).toBe("Failed to save (HTTP 400)");

    const eUrl400 = await postErr(400, JSON.stringify({ detail: "proxy https://user:pw@proxy.local failed" }));
    expect(writeErr(eUrl400, "Failed to save")).toBe("Failed to save (HTTP 400)");

    const eOf400 = await postErr(
      400,
      JSON.stringify({ detail: { error: "of_bad_request", detail: "raw upstream reason" } }),
    );
    expect(writeErr(eOf400, "Failed to save")).toBe("Failed to save (HTTP 400)");

    const longUpstream = JSON.stringify({ pad: "x".repeat(220), error: { message: "Over limit" } });
    const eLongUpstream = await postErr(
      502,
      JSON.stringify({ detail: { upstream_status: 400, upstream_body: longUpstream } }),
    );
    expect(writeErr(eLongUpstream, "Failed to save")).toBe("Failed to save: Over limit");

    const eHtml400 = await postErr(400, JSON.stringify({ detail: "<html><body>Bad Request</body></html>" }));
    expect(writeErr(eHtml400, "Failed to save")).toBe("Failed to save (HTTP 400)");

    const eProxy502 = await postErr(502, "<html><body>502 Bad Gateway</body></html>", "text/html");
    expect(writeErr(eProxy502, "Failed to save")).toBe("Failed to save (HTTP 502)");

    const eTrunc = await postErr(502, JSON.stringify({ detail: { error: "of_create_failed", detail: '{"error":{"message":"cut' } }));
    expect(writeErr(eTrunc, "Failed to save")).toBe("Failed to save (HTTP 502)");

    expect(writeErr(new TypeError("Failed to fetch"), "Failed to save")).toBe("Failed to save");
  });
});

describe("the error text of a failed response", () => {
  afterEach(() => { vi.unstubAllGlobals(); });

  async function failure(status: number, body: unknown): Promise<RelayError> {
    vi.stubGlobal("window", { location: { origin: "http://localhost", search: "" } });
    vi.stubGlobal("fetch", vi.fn(async () =>
      new Response(typeof body === "string" ? body : JSON.stringify(body), { status })));
    return relay.get("/api/test", { shareToken: "" }).then(
      () => { throw new Error("expected failure"); }, (e) => e as RelayError);
  }

  it.each([
    ["an HTML error page", 502, "<html><body><h1>502 Bad Gateway</h1></body></html>", "HTTP 502"],
    ["a house error with a message", 409, { detail: { reason: "stale", message: "Refresh the roster first." } },
      "Refresh the roster first."],
    ["a house error with only a code", 400, { detail: { error: "name_required" } }, "name_required"],
    ["OF's JSON error", 404, { detail: { upstream_status: 404, upstream_body: '{"error":{"code":0,"message":"User not found"}}' } },
      "upstream 404: User not found"],
    ["OF's HTML error", 503, { detail: { upstream_status: 503, upstream_body: "<!DOCTYPE html><html>…" } }, "upstream 503"],
    ["a timeout", 504, { detail: { upstream_status: "timeout", upstream_body: "read timed out" } },
      "upstream timeout: read timed out"],
    ["a plain sentence", 422, { detail: "2 excluded fans could not be fenced: 101, 102." },
      "2 excluded fans could not be fenced: 101, 102."],
  ])("%s reads as text, with the body kept", async (_name, status, body, text) => {
    const e = await failure(status, body);
    expect(e.message).toBe(text);
    expect(e.body).toEqual(body);
  });

  it("writeErr names OnlyFans' own status when OF gave no reason", async () => {
    const viaProxy = await failure(429, { detail: { upstream_status: 429, upstream_body: "<html>slow down</html>" } });
    expect(writeErr(viaProxy, "Failed to save")).toBe("Failed to save (OnlyFans HTTP 429)");
    const viaRoute = await failure(502, { detail: { error: "of_create_failed", detail: "429 for https://onlyfans.com/api2/v2/vault/lists" } });
    expect(writeErr(viaRoute, "Failed to create folder")).toBe("Failed to create folder (OnlyFans HTTP 429)");
    const plain = await failure(502, { detail: { upstream_status: 400, upstream_body: "Please allow 10 seconds" } });
    expect(writeErr(plain, "Failed to save")).toBe("Failed to save: Please allow 10 seconds");
  });
});
