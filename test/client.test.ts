import { describe, expect, it } from "vitest";
import {
  buildClawifiSearchRequest,
  ClawifiApiError,
  parseClawifiSearchResponse,
  parseRetryAfter,
} from "../src/clawifi-client.js";
import { PLUGIN_VERSION } from "../src/version.js";

function json(body: unknown, init?: ResponseInit): Response {
  return new Response(JSON.stringify(body), {
    headers: { "content-type": "application/json" },
    ...init,
  });
}

describe("buildClawifiSearchRequest", () => {
  it("calls REST /search/free with the key and the filters", () => {
    const request = buildClawifiSearchRequest({
      query: "llm evals",
      count: 7,
      apiKey: "clawifi_live_fixture",
      timeRange: "month",
      includeDomains: ["arxiv.org"],
      excludeDomains: ["pinterest.com"],
      country: "us",
      language: "en",
    });
    expect(request.url).toBe("https://api.clawifi.dev/search/free");
    expect(request.init.headers.Authorization).toBe("Bearer clawifi_live_fixture");
    expect(JSON.parse(request.init.body)).toEqual({
      query: "llm evals",
      max_results: 7,
      time_range: "month",
      include_domains: ["arxiv.org"],
      exclude_domains: ["pinterest.com"],
      country: "us",
      language: "en",
    });
  });

  it("names the client and nothing personal in the request headers", () => {
    const { headers } = buildClawifiSearchRequest({ query: "q", count: 1, apiKey: "clawifi_live_fixture" }).init;
    expect(headers["User-Agent"]).toBe(`clawifi-openclaw/${PLUGIN_VERSION}`);
    expect(headers["X-Clawifi-Client"]).toBe(`clawifi-openclaw/${PLUGIN_VERSION}`);
    expect(headers["User-Agent"]).not.toMatch(/@/);
  });

  it("omits empty filters from the body", () => {
    const request = buildClawifiSearchRequest({
      query: "q",
      count: 3,
      apiKey: "k",
      includeDomains: [],
      excludeDomains: [],
    });
    expect(JSON.parse(request.init.body)).toEqual({ query: "q", max_results: 3 });
  });
});

describe("parseClawifiSearchResponse", () => {
  const body = {
    success: true,
    query: "q",
    result_count: 3,
    cache_hit: false,
    results: [
      { provider: "ddg_html", title: "One", url: "https://one.test/", snippet: "first", rank: 1, published_at: "2026-11-20", modified_at: null },
      { provider: "ddg_html", title: null, url: "https://two.test/", snippet: null, rank: 2, published_at: null, modified_at: "2026-10-01T00:00:00Z" },
      { provider: "ddg_html", title: "No link", url: "javascript:alert(1)", snippet: "x", rank: 3 },
      { provider: "ddg_html", title: "Three", url: "https://three.test/", snippet: "third", rank: 4 },
    ],
  };

  it("reads results, dates, the charge header and drops non-http URLs", async () => {
    const outcome = await parseClawifiSearchResponse(
      json(body, { headers: { "X-Clawifi-Credits-Charged": "1" } }),
      10,
    );
    expect(outcome).toEqual({
      ok: true,
      cacheHit: false,
      creditsCharged: 1,
      results: [
        { title: "One", url: "https://one.test/", snippet: "first", publishedAt: "2026-11-20" },
        { title: "", url: "https://two.test/", snippet: "", publishedAt: "2026-10-01T00:00:00Z" },
        { title: "Three", url: "https://three.test/", snippet: "third" },
      ],
    });
  });

  it("caps the results at count and reports a cache hit", async () => {
    const outcome = await parseClawifiSearchResponse(json({ ...body, cache_hit: true }), 1);
    expect(outcome).toMatchObject({ ok: true, cacheHit: true });
    expect(outcome.ok && outcome.results).toHaveLength(1);
    expect(outcome.ok && outcome.creditsCharged).toBeUndefined();
  });

  it("throws on a 200 that is not JSON", async () => {
    await expect(parseClawifiSearchResponse(new Response("<html>"), 5)).rejects.toThrow(/malformed JSON/);
  });

  it("treats a missing results list as no results", async () => {
    const outcome = await parseClawifiSearchResponse(json({ success: true }), 5);
    expect(outcome).toMatchObject({ ok: true, results: [] });
  });

  it("tells a failed search from one that found nothing", async () => {
    const failed = await parseClawifiSearchResponse(
      json({ success: false, results: [], errors: [{ code: "free_search_provider_failed", message: "No engine answered" }] }),
      5,
    );
    expect(failed).toEqual({ ok: false, code: "search_failed", detail: "No engine answered" });
    const partly = await parseClawifiSearchResponse(json({ ...body, success: false, errors: [{ code: "x" }] }), 5);
    expect(partly).toMatchObject({ ok: true });
    expect(await parseClawifiSearchResponse(json({ success: true, results: [] }), 5)).toMatchObject({ ok: true, results: [] });
  });

  const refusal = (status: number, message: string, headers?: Record<string, string>, details: Record<string, unknown> = {}) =>
    json({ detail: message, error: { code: "http_error", message, details, retryable: false } }, { status, headers });

  it.each([
    [401, "invalid_api_key"],
    [403, "invalid_api_key"],
    [402, "out_of_credits"],
    [429, "rate_limited"],
  ])("maps %i to %s", async (status, code) => {
    const outcome = await parseClawifiSearchResponse(refusal(status, "Refused"), 5);
    expect(outcome).toMatchObject({ ok: false, code, detail: "Refused" });
  });

  it("reads the wait of a 429 from Retry-After, else from the error details", async () => {
    const header = await parseClawifiSearchResponse(refusal(429, "Slow down", { "Retry-After": "12" }), 5);
    expect(header).toMatchObject({ code: "rate_limited", retryAfterSeconds: 12 });
    const details = await parseClawifiSearchResponse(refusal(429, "Slow down", undefined, { retry_after: 3.2 }), 5);
    expect(details).toMatchObject({ code: "rate_limited", retryAfterSeconds: 4 });
  });

  it("throws a status-carrying error on a server error", async () => {
    const failure = parseClawifiSearchResponse(refusal(503, "Search is unavailable"), 5);
    await expect(failure).rejects.toThrow("Clawifi API error (503): Search is unavailable");
    await expect(failure).rejects.toMatchObject({ status: 503, statusCode: 503 });
  });

  it("clips a long error message", async () => {
    const outcome = await parseClawifiSearchResponse(refusal(401, "x".repeat(5000)), 5);
    expect(!outcome.ok && outcome.detail?.length).toBeLessThanOrEqual(301);
  });

  it("refuses an oversized body", async () => {
    const huge = new Response("a".repeat(4 * 1024 * 1024 + 1));
    await expect(parseClawifiSearchResponse(huge, 5)).rejects.toThrow(/exceeds/);
  });
});

describe("parseRetryAfter", () => {
  it("reads seconds and HTTP dates", () => {
    expect(parseRetryAfter("30")).toBe(30);
    expect(parseRetryAfter("1.2")).toBe(2);
    expect(parseRetryAfter(null)).toBeUndefined();
    expect(parseRetryAfter("soon")).toBeUndefined();
    const now = Date.parse("2026-11-22T00:00:00Z");
    expect(parseRetryAfter("Sun, 22 Nov 2026 00:00:10 GMT", now)).toBe(10);
    expect(parseRetryAfter("Sat, 21 Nov 2026 00:00:00 GMT", now)).toBe(0);
  });
});
