# @clawifi/openclaw-search

[Clawifi](https://clawifi.dev/?utm_source=openclaw&utm_medium=integration&utm_campaign=clawhub-plugin) web search provider plugin for [OpenClaw](https://docs.openclaw.ai/tools/web). It registers `clawifi` as a `web_search` provider next to the built-in ones. Clawifi searches several engines as one and returns titles, URLs and snippets, with a date when the engine gives one.

This is a third-party plugin, distributed through ClawHub and npm. It is not part of OpenClaw core.

## Get an API key

The plugin needs a Clawifi API key. A free account has 1,000 credits a month and needs no card: [clawifi.dev](https://clawifi.dev/?utm_source=openclaw&utm_medium=integration&utm_campaign=clawhub-plugin). A search costs 1 credit, or 0 when nothing is found.

Set the key in the Gateway environment:

```bash
export CLAWIFI_API_KEY=clawifi_live_...
```

or store it in the plugin config (a SecretRef object works too):

```jsonc
{
  "plugins": {
    "entries": {
      "clawifi": {
        "config": {
          "webSearch": {
            "apiKey": "clawifi_live_..."
          }
        }
      }
    }
  }
}
```

The plugin reads only its own key. The shared `tools.web.search.apiKey` is never sent to Clawifi.

### Self-hosted Clawifi

Set `webSearch.baseUrl` beside `apiKey`, or `CLAWIFI_API_BASE` in the Gateway environment, to send the searches (and your key) to your own server. It may be on a private network.

## Install

```bash
openclaw plugins install clawhub:@clawifi/openclaw-search
# or from npm
openclaw plugins install npm:@clawifi/openclaw-search
```

OpenClaw asks you to accept the plugin's capabilities (it registers one web search provider) and, for the npm package, to confirm the source. In a script, answer with flags:

```bash
openclaw plugins install npm:@clawifi/openclaw-search --accept-capabilities --force
```

Then choose Clawifi as the search provider. This also asks for the key if none is set:

```bash
openclaw configure --section web
```

or set it in the config:

```jsonc
{
  "tools": { "web": { "search": { "provider": "clawifi" } } }
}
```

Check it:

```bash
openclaw infer web search --query "OpenClaw plugin SDK" --json
```

## Tool parameters

| Parameter | Type | Notes |
| --- | --- | --- |
| `query` | string | Required, at most 500 characters |
| `count` | integer | 1 to 10. Default: `tools.web.search.maxResults`, else 5 |
| `freshness` | string | `day`, `week`, `month` or `year` |
| `include_domains` | string[] | Only results from these domains (up to 20) |
| `exclude_domains` | string[] | Drop results from these domains (up to 50) |
| `country` | string | Two-letter code, e.g. `us` |
| `language` | string | Two-letter code, e.g. `en` |

OpenClaw's `tools.web.search.timeoutSeconds` and `cacheTtlMinutes` apply as for every provider.

## Errors

Problems the agent or operator can act on come back as a payload with `error`, `message` and `docs`:

| `error` | Meaning |
| --- | --- |
| `missing_clawifi_api_key` | No API key is set. No request was made |
| `clawifi_invalid_api_key` | Clawifi refused the key |
| `clawifi_out_of_credits` | The account has no credits left |
| `clawifi_rate_limited` | The plan's rate limit is reached; `retryAfterSeconds` says how long to wait |
| `clawifi_search_failed` | No search engine answered, so nothing is known about results. Never cached |
| `invalid_clawifi_base_url` | The configured base URL is not an http(s) address. No request was made |
| `invalid_freshness`, `invalid_country`, `invalid_language`, `query_too_long` | A parameter was refused before any request |

Server errors are thrown, so OpenClaw reports them as a failed tool call.

## What the plugin sends

- One `POST https://api.clawifi.dev/search/free` (or your own base URL) with the query, the filters and the key as a Bearer token.
- It carries `User-Agent: clawifi-openclaw/<version>` and `X-Clawifi-Client` with the same value. Nothing else about the machine, the user or the conversation is sent.

Result titles and snippets are wrapped as untrusted external content before the model sees them.

## Requirements

OpenClaw 2026.9.2 or later. Built and tested against 2026.11.6.

## Develop

```bash
npm install
npm run typecheck
npm test            # mocked HTTP, no network
npm run test:live   # one real search, needs CLAWIFI_API_KEY (1 credit)
npm run build       # tsc -> dist/, the JavaScript OpenClaw loads
```

## License

MIT, ReARC Labs Inc.
