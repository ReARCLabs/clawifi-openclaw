// The provider through the real OpenClaw SDK (cache, guarded fetch, content wrapping) with fetch mocked.
// Nothing here reaches the network: every request must hit the fetch mock.
import type { MockInstance } from "vitest";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createClawifiWebSearchProvider } from "../web-search-contract-api.js";
import { PLUGIN_VERSION } from "../src/version.js";

const KEY = "clawifi_live_fixture_key";
let fetchMock: MockInstance<typeof fetch>;
let unique = 0;
// each test searches for something new, so the host's search cache never answers for another test
const freshQuery = (label: string) => `${label} ${Date.now()} ${unique++}`;

type Json = Record<string, unknown>;

function tool(options: { apiKey?: unknown; searchConfig?: Json; config?: Json } = {}) {
  const config =
    options.config ??
    (options.apiKey === undefined
      ? {}
      : { plugins: { entries: { clawifi: { config: { webSearch: { apiKey: options.apiKey } } } } } });
  const definition = createClawifiWebSearchProvider().createTool({
    config: config as never,
    searchConfig: options.searchConfig,
  });
  if (!definition) {
    throw new Error("Expected a Clawifi tool definition");
  }
  return definition;
}

function lastRequest() {
  const call = fetchMock.mock.calls.at(-1);
  if (!call) {
    throw new Error("fetch was not called");
  }
  const [url, init] = call;
  return {
    url: String(url instanceof Request ? url.url : url),
    headers: new Headers(init?.headers),
    body: JSON.parse(String(init?.body)) as Json,
  };
}

const keyedBody = (results: Json[]) => ({ success: true, cache_hit: false, result_count: results.length, results });

beforeEach(() => {
  vi.stubEnv("CLAWIFI_API_KEY", "");
  vi.stubEnv("CLAWIFI_API_BASE", "");
  fetchMock = vi.spyOn(globalThis, "fetch");
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

it("asks for a key and makes no request when none is set", async () => {
  // the check comes first: a missing key is reported whatever the other arguments are
  for (const extra of [{}, { count: 8, freshness: "week" }, { freshness: "decade" }]) {
    const payload = await tool().execute({ query: freshQuery("no key"), ...extra });
    expect(payload.error).toBe("missing_clawifi_api_key");
    expect(payload.docs).toBe("https://clawifi.dev/docs/search");
    expect(payload.results).toBeUndefined();
    const message = String(payload.message);
    expect(message).toContain("CLAWIFI_API_KEY");
    expect(message).toContain("plugins.entries.clawifi.config.webSearch.apiKey");
    expect(message).toContain("1,000 credits a month and needs no card");
    expect(message).toContain("https://clawifi.dev/?utm_source=openclaw&utm_medium=integration&utm_campaign=clawhub-plugin");
  }
  expect(fetchMock).not.toHaveBeenCalled();
});

it("searches with a configured key over REST, sending filters and the default count", async () => {
  fetchMock.mockImplementation(async () =>
    Response.json(keyedBody([{ url: "https://one.test/a", title: "One", snippet: "first", published_at: "2026-11-20" }]), {
      headers: { "X-Clawifi-Credits-Charged": "1" },
    }),
  );
  const query = freshQuery("keyed");
  const payload = await tool({ apiKey: KEY }).execute({
    query,
    freshness: "Month",
    include_domains: ["One.test", "one.test", " "],
    exclude_domains: "spam.test, junk.test",
    country: "US",
    language: "en",
  });

  const request = lastRequest();
  expect(request.url).toBe("https://api.clawifi.dev/search/free");
  expect(request.headers.get("authorization")).toBe(`Bearer ${KEY}`);
  expect(request.headers.get("x-clawifi-client")).toBe(`clawifi-openclaw/${PLUGIN_VERSION}`);
  expect(request.headers.get("user-agent")).toBe(`clawifi-openclaw/${PLUGIN_VERSION}`);
  expect(request.body).toEqual({
    query,
    max_results: 5,
    time_range: "month",
    include_domains: ["one.test"],
    exclude_domains: ["spam.test", "junk.test"],
    country: "us",
    language: "en",
  });
  expect(payload).toMatchObject({
    query,
    provider: "clawifi",
    mode: "keyed",
    count: 1,
    creditsCharged: 1,
    externalContent: { untrusted: true, source: "web_search", provider: "clawifi", wrapped: true },
  });
  expect((payload.results as Json[])[0]).toMatchObject({ url: "https://one.test/a", published: "2026-11-20", siteName: "one.test" });
  const [first] = payload.results as Json[];
  expect(String(first?.title)).toMatch(/EXTERNAL_UNTRUSTED_CONTENT/);
  expect(String(first?.description)).toMatch(/EXTERNAL_UNTRUSTED_CONTENT/);
  expect(JSON.stringify(payload)).not.toContain(KEY);
});

it("reads the key from CLAWIFI_API_KEY when none is configured", async () => {
  vi.stubEnv("CLAWIFI_API_KEY", "clawifi_live_from_env");
  fetchMock.mockImplementation(async () => Response.json(keyedBody([])));
  const payload = await tool().execute({ query: freshQuery("env key") });
  expect(lastRequest().headers.get("authorization")).toBe("Bearer clawifi_live_from_env");
  expect(payload).toMatchObject({ mode: "keyed", count: 0, results: [] });
});

it("never uses the shared tools.web.search.apiKey, which may be another provider's key", async () => {
  const payload = await tool({ searchConfig: { apiKey: "brave-or-other-provider-key" } }).execute({
    query: freshQuery("foreign key"),
  });
  expect(payload.error).toBe("missing_clawifi_api_key");
  expect(JSON.stringify(payload)).not.toContain("brave-or-other-provider-key");
  expect(fetchMock).not.toHaveBeenCalled();
});

it("uses tools.web.search.maxResults as the default count and caps count at 10", async () => {
  fetchMock.mockImplementation(async () => Response.json(keyedBody([])));
  await tool({ apiKey: KEY, searchConfig: { maxResults: 7 } }).execute({ query: freshQuery("default count") });
  expect(lastRequest().body.max_results).toBe(7);
  await tool({ apiKey: KEY }).execute({ query: freshQuery("big count"), count: 50 });
  expect(lastRequest().body.max_results).toBe(10);
});

it("answers a repeated search from the host cache, per credential", async () => {
  fetchMock.mockImplementation(async () =>
    Response.json(keyedBody([{ url: "https://keyed.test/", title: "Keyed", snippet: "text" }])),
  );
  const args = { query: freshQuery("cache") };
  const first = await tool({ apiKey: KEY }).execute(args);
  const second = await tool({ apiKey: KEY }).execute(args);
  expect(fetchMock).toHaveBeenCalledOnce();
  expect(second).toEqual({ ...first, cached: true });

  const otherKey = await tool({ apiKey: "clawifi_live_other" }).execute(args);
  expect(fetchMock).toHaveBeenCalledTimes(2);
  expect(otherKey.cached).toBeUndefined();

  // a cached answer never reaches a caller without a key
  expect((await tool().execute(args)).error).toBe("missing_clawifi_api_key");
  expect(fetchMock).toHaveBeenCalledTimes(2);
});

it.each([
  [401, "clawifi_invalid_api_key", /refused the API key \(Invalid API key\)/],
  [402, "clawifi_out_of_credits", /no credits left/],
  [429, "clawifi_rate_limited", /Retry after 9 s/],
])("returns an actionable payload for a keyed %i and does not cache it", async (status, error, message) => {
  fetchMock.mockImplementation(async () =>
    Response.json(
      { detail: "Invalid API key", error: { code: "http_error", message: "Invalid API key", details: {} } },
      { status, headers: { "Retry-After": "9" } },
    ),
  );
  const args = { query: freshQuery(`keyed ${status}`) };
  const payload = await tool({ apiKey: KEY }).execute(args);
  expect(payload.error).toBe(error);
  expect(String(payload.message)).toMatch(message);
  expect(JSON.stringify(payload)).not.toContain(KEY);
  expect(payload.results).toBeUndefined();

  await tool({ apiKey: KEY }).execute(args);
  expect(fetchMock).toHaveBeenCalledTimes(2);
});

it("throws on a server error so the host reports a tool failure", async () => {
  fetchMock.mockImplementation(async () => Response.json({ error: { message: "Search is unavailable" } }, { status: 503 }));
  const failure = tool({ apiKey: KEY }).execute({ query: freshQuery("server error") });
  await expect(failure).rejects.toThrow("Clawifi API error (503): Search is unavailable");
  await expect(failure).rejects.not.toThrow(KEY);
});

it.each([
  [{ freshness: "decade" }, "invalid_freshness"],
  [{ country: "usa" }, "invalid_country"],
  [{ language: "english" }, "invalid_language"],
])("refuses %o before any request", async (extra, error) => {
  const payload = await tool({ apiKey: KEY }).execute({ query: freshQuery("invalid"), ...extra });
  expect(payload.error).toBe(error);
  expect(fetchMock).not.toHaveBeenCalled();
});

it("refuses a missing or too long query before any request", async () => {
  await expect(tool({ apiKey: KEY }).execute({})).rejects.toThrow(/query/);
  const payload = await tool({ apiKey: KEY }).execute({ query: "x".repeat(501) });
  expect(payload.error).toBe("query_too_long");
  expect(fetchMock).not.toHaveBeenCalled();
});

it("stops before the request when the call is already aborted", async () => {
  const controller = new AbortController();
  controller.abort();
  await expect(tool({ apiKey: KEY }).execute({ query: freshQuery("aborted") }, { signal: controller.signal })).rejects.toThrow();
  expect(fetchMock).not.toHaveBeenCalled();
});

it("reports a failed search as an error and does not cache it", async () => {
  fetchMock.mockImplementation(async () =>
    Response.json({ success: false, results: [], errors: [{ code: "free_search_provider_failed", message: "No engine answered" }] }),
  );
  const args = { query: freshQuery("failed search") };
  const payload = await tool({ apiKey: KEY }).execute(args);
  expect(payload.error).toBe("clawifi_search_failed");
  expect(String(payload.message)).toContain("No engine answered");
  expect(payload.results).toBeUndefined();

  fetchMock.mockImplementation(async () => Response.json(keyedBody([{ url: "https://one.test/", title: "One", snippet: "x" }])));
  expect(await tool({ apiKey: KEY }).execute(args)).toMatchObject({ count: 1 });
  expect(fetchMock).toHaveBeenCalledTimes(2);
});

it("sends the search to a configured base URL, on a private network too, and keeps its cache apart", async () => {
  fetchMock.mockImplementation(async () => Response.json(keyedBody([{ url: "https://one.test/", title: "One", snippet: "x" }])));
  const args = { query: freshQuery("base url") };
  const own = (baseUrl: string) =>
    tool({ config: { plugins: { entries: { clawifi: { config: { webSearch: { apiKey: KEY, baseUrl } } } } } } });
  await own("http://127.0.0.1:8000/").execute(args);
  expect(lastRequest().url).toBe("http://127.0.0.1:8000/search/free");
  await tool({ apiKey: KEY }).execute(args);
  expect(lastRequest().url).toBe("https://api.clawifi.dev/search/free");
  expect(fetchMock).toHaveBeenCalledTimes(2);

  vi.stubEnv("CLAWIFI_API_BASE", "http://127.0.0.1:9000");
  await tool({ apiKey: KEY }).execute(args);
  expect(lastRequest().url).toBe("http://127.0.0.1:9000/search/free");
  await own("http://127.0.0.1:8000").execute({ query: freshQuery("setting before env") });
  expect(lastRequest().url).toBe("http://127.0.0.1:8000/search/free");
});

it.each(["clawifi.example", "ftp://clawifi.example", "https://user:pw@clawifi.example"])(
  "refuses the base URL %s before any request",
  async (baseUrl) => {
    vi.stubEnv("CLAWIFI_API_BASE", baseUrl);
    const payload = await tool({ apiKey: KEY }).execute({ query: freshQuery("bad base") });
    expect(payload.error).toBe("invalid_clawifi_base_url");
    expect(JSON.stringify(payload)).not.toContain("user:pw");
    expect(fetchMock).not.toHaveBeenCalled();
  },
);
