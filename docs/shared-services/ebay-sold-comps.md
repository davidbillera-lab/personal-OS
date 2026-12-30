# Shared Service Contract — eBay Sold-Comps

**Service:** `ebay-sold-comps` (Supabase edge function, Mission Control project `dmtctlpzlfpcogpjweuv`)
**Status:** LIVE (first deployed 2026-06-13; `supabase functions list` shows the current version)
**Owner:** Mission Control (portfolio credential broker)
**Consumers:** FlipRadar (#1, live), VZT (#2, contract only — not yet wired)

---

## What it is

One endpoint that returns **real eBay SOLD-price comps** (not active/asking prices) for a
search query. Built once in Mission Control because multiple portfolio apps need believable
resale numbers and MC is the shared credential broker. Apps are **thin clients** — they call
this endpoint, they do **not** build their own scraper.

Data source (v11, 2026-12-01): Apify actor `memo23~ebay-search-scraper-ppe`, which returns
structured rows from eBay's sold search. **No LLM in the path.** Only rows with a real eBay item
number and a sale within 120 days are kept. Results cached 7 days in `ebay_sold_comps`
(`data_source = 'ebay_sold_apify_v2'`); cost logged to `model_costs` (about $0.02 per run +
$0.003 per listing). A daily Apify budget (default $5, Denver days) caps live lookups.

**Incident, 2026-10-31:** v3–v5 used Firecrawl LLM JSON extraction. eBay 403s automated
requests, and on a blocked page the LLM invented listings. Every cached sale was dated 2023,
about 24% carried item id `1234567890`, and titles echoed the query. Rows with
`data_source = 'ebay_sold'` are those fabrications and are never served. Never route eBay
pages through an LLM extractor again.

---

## Endpoint

```
POST https://dmtctlpzlfpcogpjweuv.supabase.co/functions/v1/ebay-sold-comps
```

## Auth

Bearer token (shared service token, NOT a Supabase JWT — `verify_jwt:false`).

```
Authorization: Bearer <EBAY_COMPS_SERVICE_TOKEN>
Content-Type: application/json
```

`EBAY_COMPS_SERVICE_TOKEN` lives in MC `credentials` (the default row for that name), which is
the source of record. Pull it via `mc_get_credential` — do not hardcode. An older copy may
still sit in `vault_items`; the function never reads it.

Missing/wrong token → `401 {"error":"Unauthorized"}`.

## Which reader is deployed

`GET` on the endpoint needs no token and touches no secret or database. It answers exactly:

```json
{ "service": "ebay-sold-comps", "credentialReader": "default-row-only" }
```

It means the endpoint reports the default-row-only reader, which migration 042 (repeated key names)
needs; it does not by itself prove how each query is written
(`specs/2026-12-22-env-import.md`, "Launch order"). Versions before this answer `405`. Deploy with
`npm run deploy:ebay-comps -- <project ref>` (`--check` only asks the question). Once that change is
merged, the old function is never put back: fix forward.

## Request

```json
{ "query": "Dyson V8", "limit": 20 }
```

- `query` (string, required) — item search text.
- `limit` (int, optional, default 20, clamped 1..60) — max raw listings sampled.

## Response

```json
{
  "query": "Dyson V8",
  "avgPrice": 161.79,
  "medianPrice": 199.99,
  "count": 10,
  "listings": [
    {
      "itemId": "365984851274",
      "title": "Dyson V8 Cordless Stick Vacuum SV25",
      "price": 199.99,
      "currency": "USD",
      "condition": "Pre-Owned",
      "itemWebUrl": "https://www.ebay.com/itm/365984851274",
      "soldDate": "Nov 15, 2025"
    }
  ],
  "dataSource": "ebay_sold",
  "cached": false
}
```

- `avgPrice` / `medianPrice` — **trimmed** (top/bottom 10% dropped) over the sample.
- `count` — total sold listings found (before the 5-item `listings` preview cap).
- `listings` — up to 5 sample sold listings.
- `candidates` (v14, 2026-12-19) — every real sale found (up to `limit`), same row shape as
  `listings`, BEFORE the word and price filters. `null` on rows cached before v14. Search hits
  include parts, other models and bundles, so a caller that knows the item should pick the
  matching sales and price from those (FlipRadar `server/services/comps-judge.ts`). `count` can
  be 0 while `candidates` is not empty.
- `dataSource` — always `"ebay_sold"`.
- `cached` — `true` if served from the 7-day cache, `false` if freshly scraped.

Empty result: `count:0`, `listings:[]`, prices `0` (not cached/persisted).

Cache rule: a search with at least one sale is saved under its text (lower case, spaces collapsed; `limit` is not
part of it) and answered from there for 7 days, without calling Apify. A test that must prove the Apify key works
needs a search nobody has made (`specs/2026-12-22-env-import.md`, "Launch order").

## Error codes

| Status | Meaning |
|---|---|
| 400 | invalid JSON body / missing `query` |
| 401 | missing or wrong Bearer token |
| 405 | a method other than POST, GET (see above) or OPTIONS |
| 429 | daily Apify budget reached (cached queries still answer) |
| 500 | secret load failure (credentials table) |
| 502 | upstream scrape failed |

---

## VZT adoption note (consumer #2)

VZT is **PROTECTED** — no VZT code is touched as part of building this service. When VZT is
ready to consume believable sold comps, it adopts this same endpoint: same Bearer auth, same
request/response shape. No per-app scraper, no duplicated Firecrawl key. The data source is
swappable behind the provider seam in the edge function (Firecrawl → Playwright/Apify/eBay
Marketplace Insights) without any consumer change.

## Operator notes / gotchas

- **Latency:** one synchronous actor run per uncached query, 11–37s in the 2026-10-31 probe
  (`run-sync-get-dataset-items?timeout=120`).
- **Secrets:** `EBAY_COMPS_SERVICE_TOKEN` and `APIFY_API_TOKEN`, the default rows in the MC
  `credentials` table. An instance reuses what it loaded for at most 5 minutes, so a new token or
  a different default row takes effect within 5 minutes, without a redeploy. A failed load is
  remembered for about 10 seconds and then tried again (the query gives up after 5 seconds), and an
  Apify 401 drops the loaded keys at once. The `500` reply carries no database text; the function
  log has the error code.
- **Rotating the service token:** for up to 5 minutes an instance that already loaded the old
  token still accepts it and answers `401` to the new one. If the old token has leaked, redeploy
  (`npm run deploy:ebay-comps -- <project ref>`, from a `main` folder that was just pulled) to
  cut it off sooner.
  The value must be the full key (46 chars, starting `apify_api_`). On 2026-10-31 the vault held
  36-char values that Apify rejected.
- **Source code** lives in `personal-os/supabase/functions/ebay-sold-comps/` (first committed
  2026-10-31; before that it existed only as a direct deploy).
- Cost logged per live scrape: `model_costs` row, `provider:apify`, `model` = actor id,
  `purpose:ebay_sold_comps`, `project_id` = FlipRadar's MC row.
