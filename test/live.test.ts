// One real search through the provider. Off by default: run with `CLAWIFI_API_KEY=... npm run test:live`.
// It costs 1 credit.
import { expect, it } from "vitest";
import { createClawifiWebSearchProvider } from "../web-search-contract-api.js";

it.runIf(process.env.CLAWIFI_LIVE === "1" && !!process.env.CLAWIFI_API_KEY)("returns live results", async () => {
  const definition = createClawifiWebSearchProvider().createTool({ config: {} as never });
  const payload = await definition!.execute({ query: "OpenClaw web search providers", count: 3 });
  expect(payload.error, JSON.stringify(payload)).toBeUndefined();
  expect(payload).toMatchObject({ provider: "clawifi", mode: "keyed" });
  const results = payload.results as Array<Record<string, unknown>>;
  expect(results.length).toBeGreaterThan(0);
  expect(String(results[0]?.url)).toMatch(/^https?:\/\//);
});
