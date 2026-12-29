// Clawifi HTTP layer: builds the search request and reads the answer.
// No OpenClaw imports here, so it is unit-tested with plain Response objects.
//
// One route: POST /search/free on https://api.clawifi.dev, or on the configured base URL (REST, Bearer key, 1 credit, filters, up to 50 results).
// Every call needs an API key; the provider answers without a request when none is set.

import { CLIENT_LABEL } from "./version.js";

export const CLAWIFI_API_BASE_URL = "https://api.clawifi.dev";
export const CLAWIFI_SIGNUP_URL =
  "https://clawifi.dev/?utm_source=openclaw&utm_medium=integration&utm_campaign=clawhub-plugin";
export const CLAWIFI_QUERY_MAX_CHARS = 500;
export const CLAWIFI_TIME_RANGES = ["day", "week", "month", "year"] as const;

const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
const MAX_ERROR_DETAIL_CHARS = 300;

export type ClawifiTimeRange = (typeof CLAWIFI_TIME_RANGES)[number];

export type ClawifiSearchInput = {
  query: string;
  count: number;
  apiKey: string;
  baseUrl?: string;
  timeRange?: ClawifiTimeRange;
  includeDomains?: string[];
  excludeDomains?: string[];
  country?: string;
  language?: string;
};

export type ClawifiHttpRequest = {
  url: string;
  init: { method: "POST"; headers: Record<string, string>; body: string };
};

export type ClawifiSearchResult = {
  title: string;
  url: string;
  snippet: string;
  publishedAt?: string;
};

export type ClawifiFailureCode = "invalid_api_key" | "out_of_credits" | "rate_limited" | "search_failed";

export type ClawifiSearchOutcome =
  | {
      ok: true;
      results: ClawifiSearchResult[];
      cacheHit: boolean;
      creditsCharged?: number;
    }
  | {
      ok: false;
      code: ClawifiFailureCode;
      detail?: string;
      retryAfterSeconds?: number;
    };

/** A failure the agent cannot act on (server error, malformed answer). The host reports it as a tool error. */
export class ClawifiApiError extends Error {
  readonly status: number;
  readonly statusCode: number;

  constructor(message: string, status: number) {
    super(message);
    this.name = "ClawifiApiError";
    this.status = status;
    this.statusCode = status;
  }
}

export function buildClawifiSearchRequest(input: ClawifiSearchInput): ClawifiHttpRequest {
  const body: Record<string, unknown> = { query: input.query, max_results: input.count };
  if (input.timeRange) body.time_range = input.timeRange;
  if (input.includeDomains?.length) body.include_domains = input.includeDomains;
  if (input.excludeDomains?.length) body.exclude_domains = input.excludeDomains;
  if (input.country) body.country = input.country;
  if (input.language) body.language = input.language;
  return {
    url: `${input.baseUrl ?? CLAWIFI_API_BASE_URL}/search/free`,
    init: {
      method: "POST",
      headers: {
        Accept: "application/json",
        "Content-Type": "application/json",
        "User-Agent": CLIENT_LABEL,
        "X-Clawifi-Client": CLIENT_LABEL,
        Authorization: `Bearer ${input.apiKey}`,
      },
      body: JSON.stringify(body),
    },
  };
}

export async function parseClawifiSearchResponse(
  response: Response,
  count: number,
): Promise<ClawifiSearchOutcome> {
  const payload = parseJson(await readBodyLimited(response));
  if (!response.ok) {
    const detail = restErrorMessage(payload);
    const retryAfterSeconds =
      parseRetryAfter(response.headers.get("retry-after")) ?? restRetryAfter(payload);
    if (response.status === 401 || response.status === 403) {
      return { ok: false, code: "invalid_api_key", detail };
    }
    if (response.status === 402) {
      return { ok: false, code: "out_of_credits", detail };
    }
    if (response.status === 429) {
      return { ok: false, code: "rate_limited", detail, retryAfterSeconds };
    }
    throw new ClawifiApiError(
      `Clawifi API error (${response.status})${detail ? `: ${detail}` : ""}`,
      response.status,
    );
  }
  if (!isRecord(payload)) {
    throw new ClawifiApiError("Clawifi API returned malformed JSON", response.status);
  }
  const results = readResults(payload.results, count);
  if (payload.success === false && results.length === 0) {
    // no engine answered: "no results" would tell the agent that there is nothing to find
    return { ok: false, code: "search_failed", detail: firstError(payload.errors) };
  }
  const charged = Number(response.headers.get("x-clawifi-credits-charged"));
  return {
    ok: true,
    results,
    cacheHit: payload.cache_hit === true,
    ...(response.headers.has("x-clawifi-credits-charged") && Number.isFinite(charged)
      ? { creditsCharged: charged }
      : {}),
  };
}

function readResults(value: unknown, count: number): ClawifiSearchResult[] {
  if (!Array.isArray(value)) {
    return [];
  }
  const results: ClawifiSearchResult[] = [];
  for (const entry of value) {
    if (!isRecord(entry) || typeof entry.url !== "string" || !/^https?:\/\//i.test(entry.url)) {
      continue;
    }
    const publishedAt =
      typeof entry.published_at === "string" && entry.published_at
        ? entry.published_at
        : typeof entry.modified_at === "string" && entry.modified_at
          ? entry.modified_at
          : undefined;
    results.push({
      title: typeof entry.title === "string" ? entry.title : "",
      url: entry.url,
      snippet: typeof entry.snippet === "string" ? entry.snippet : "",
      ...(publishedAt ? { publishedAt } : {}),
    });
    if (results.length >= count) {
      break;
    }
  }
  return results;
}

function firstError(errors: unknown): string | undefined {
  const first: unknown = Array.isArray(errors) ? errors[0] : undefined;
  if (!isRecord(first)) {
    return typeof first === "string" ? clip(first) : undefined;
  }
  const text = first.message ?? first.code;
  return typeof text === "string" ? clip(text) : undefined;
}

function restErrorMessage(payload: unknown): string | undefined {
  if (!isRecord(payload)) {
    return undefined;
  }
  const error = isRecord(payload.error) ? payload.error : undefined;
  const message = error?.message ?? payload.detail;
  return typeof message === "string" ? clip(message) : undefined;
}

function restRetryAfter(payload: unknown): number | undefined {
  const error = isRecord(payload) && isRecord(payload.error) ? payload.error : undefined;
  const details = error && isRecord(error.details) ? error.details : undefined;
  const value = Number(details?.retry_after);
  return details?.retry_after !== undefined && Number.isFinite(value) && value >= 0
    ? Math.ceil(value)
    : undefined;
}

/** Retry-After as whole seconds: a delay, or an HTTP date. */
export function parseRetryAfter(value: string | null, now: number = Date.now()): number | undefined {
  const trimmed = value?.trim();
  if (!trimmed) {
    return undefined;
  }
  if (/^\d+(\.\d+)?$/.test(trimmed)) {
    return Math.ceil(Number(trimmed));
  }
  const date = Date.parse(trimmed);
  return Number.isNaN(date) ? undefined : Math.max(0, Math.ceil((date - now) / 1000));
}

function clip(value: string | undefined): string | undefined {
  const cleaned = value?.replace(/\s+/g, " ").trim();
  if (!cleaned) {
    return undefined;
  }
  return cleaned.length > MAX_ERROR_DETAIL_CHARS
    ? `${cleaned.slice(0, MAX_ERROR_DETAIL_CHARS)}…`
    : cleaned;
}

function parseJson(text: string): unknown {
  if (!text) {
    return undefined;
  }
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

async function readBodyLimited(response: Response): Promise<string> {
  const reader = response.body?.getReader();
  if (!reader) {
    return "";
  }
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) {
      break;
    }
    total += value.byteLength;
    if (total > MAX_RESPONSE_BYTES) {
      await reader.cancel();
      throw new ClawifiApiError(
        `Clawifi API response exceeds ${MAX_RESPONSE_BYTES} bytes`,
        response.status,
      );
    }
    chunks.push(value);
  }
  return new TextDecoder().decode(Buffer.concat(chunks));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
