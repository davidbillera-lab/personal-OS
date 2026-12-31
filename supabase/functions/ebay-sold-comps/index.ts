import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "jsr:@supabase/supabase-js@2";
import { comparable, sharesQueryWords } from "./comparable.ts";
// ---------------------------------------------------------------------------
// Shared eBay Sold-Comps Service (Mission Control)
// Returns aggregated eBay SOLD-price comps (trimmed mean / median / count /
// sample listings). Built once, consumed by many (FlipRadar #1, VZT #2).
//
// Secrets: SUPABASE_URL + SUPABASE_SERVICE_ROLE_KEY are auto-injected.
// EBAY_COMPS_SERVICE_TOKEN + APIFY_API_TOKEN are read at runtime from the
// `credentials` table via the service role.
//
// v6 (2026-10-31): real sold data, no LLM. v5 had Firecrawl extract listings
// with an LLM; eBay 403s automated requests, and on a blocked page the LLM
// invented listings (every cached sale dated 2023, ~24% with item id
// 1234567890). v6 reads structured rows from an Apify actor that browses eBay
// with residential proxies, keeps only rows with a real item number and a sale
// inside MAX_SOLD_AGE_DAYS, and never serves v5's cached rows.
//
// v4 (2026-07-05): credentials table rows are now AES-256-GCM encrypted
// (personal-os lib/crypto.ts format: iv 24hex + authTag 32hex + ciphertext hex).
// v3 compared the caller's plaintext token against the ENCRYPTED stored value,
// which 401'd every caller. v4 decrypts with CREDENTIAL_ENCRYPTION_KEY (function
// secret, same 64-char hex key personal-os uses). If the key is unset or a value
// doesn't decrypt, the raw stored value is used (plaintext-row compatible).
// ---------------------------------------------------------------------------
const SUPABASE_URL = Deno.env.get("SUPABASE_URL");
const SERVICE_ROLE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
const CREDENTIAL_ENCRYPTION_KEY = Deno.env.get("CREDENTIAL_ENCRYPTION_KEY") ?? "";
// FlipRadar's Mission Control project row (cost-logging target).
const FLIPRADAR_PROJECT_ID = "95e468ba-d76b-4329-aef0-3c56289a96fa";
// Cache freshness window.
const CACHE_TTL_DAYS = 7;
// Primary sold-listings source (Apify pay-per-event pricing, checked 2026-10-31).
// The fallback below replaced khadinakbar~ebay-sold-comps-analytics-scraper as
// the backup (that actor was "under maintenance" on 2026-11-12).
const APIFY_ACTOR = "blackfalcondata~ebay-sold-listings-scraper";
const APIFY_COST_PER_RUN_USD = 0.01;
const APIFY_COST_PER_LISTING_USD = 0.0024;
// v7 (2026-11-12): fallback source. The primary actor came back empty on every
// lookup from ~21:20 UTC on 2026-11-12 (eBay restricting it; its changelog shows
// four access fixes since 11-10). When it returns no usable sale or errors, the
// same query runs once on a second vendor's actor. The cost log's `model` names
// which actor served, so the two can be compared and the order swapped later.
// v11 (2026-12-01): prices from Apify Billing > Current period: $0.02 per run
// start (charged even when nothing matches) + $0.003 per item.
const FALLBACK_ACTOR = "memo23~ebay-search-scraper-ppe";
const FALLBACK_COST_PER_RUN_USD = 0.02;
const FALLBACK_COST_PER_LISTING_USD = 0.003;
// v12 (2026-12-05): eBay's "results matching fewer words" rows are no longer
// excluded at the actor. 206 of 287 lookups on 2026-12-04 returned nothing, for
// common items, because the long item-ID queries rarely match every word in a
// title. Loose rows are kept only when sharesQueryWords() says they are the item.
// v11: daily Apify budget for live lookups. Past it, live lookups answer 429
// until the day resets; cached ones still serve.
// v13 (2026-12-06): days are Denver days, matching FlipRadar's budgets. UTC days
// reset at 5 PM Denver, so the evening runs spent the whole budget and the
// morning runs got no prices.
const DAILY_BUDGET_USD = Number(Deno.env.get("EBAY_COMPS_DAILY_BUDGET_USD") ?? "5");
const BUDGET_TZ = "America/Denver";
// v14 (2026-12-19): also returns `candidates`, every real sale found before the
// word and price filters. Those filters can't tell a band saw from its bearings
// (and drop the saw as the price outlier when parts outnumber it), so a caller
// that knows the item picks the matching sales itself. Other fields unchanged.
// Midnight in BUDGET_TZ, as a UTC instant.
function budgetDayStart(now = new Date()) {
  const p = Object.fromEntries(new Intl.DateTimeFormat("en-US", {
    timeZone: BUDGET_TZ,
    hour: "numeric",
    minute: "numeric",
    second: "numeric",
    hourCycle: "h23"
  }).formatToParts(now).map((x)=>[
      x.type,
      Number(x.value)
    ]));
  return new Date(now.getTime() - ((p.hour * 60 + p.minute) * 60 + p.second) * 1000 - now.getMilliseconds());
}
// eBay's sold search covers ~90 days; anything older, or without a real item
// number, is not a sale we can stand behind. Mirrors FlipRadar comps-guard.ts.
const MAX_SOLD_AGE_DAYS = 120;
// Cache rows written by this source. v5's rows ("ebay_sold") are fabricated
// and are never served. v10 (2026-11-18) retired "ebay_sold_apify": 14 of its
// rows were Danish-krone prices stored as dollars (~6x high), and none had the
// comparable-sale filter below.
const DATA_SOURCE = "ebay_sold_apify_v2";
const admin = createClient(SUPABASE_URL, SERVICE_ROLE_KEY);
const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS"
};
const json = (body, status = 200)=>new Response(JSON.stringify(body), {
    status,
    headers: {
      ...corsHeaders,
      "Content-Type": "application/json"
    }
  });
// --- AES-256-GCM decryption (mirror of personal-os lib/crypto.ts) ---------
function hexToBytes(hex) {
  const out = new Uint8Array(hex.length / 2);
  for(let i = 0; i < out.length; i++){
    out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}
const HEX_RE = /^[0-9a-f]+$/;
async function decryptIfNeeded(value) {
  // Stored format: iv(24 hex) + authTag(32 hex) + ciphertext(hex).
  // Anything shorter than iv+tag, non-hex, or with no key available is
  // treated as a plaintext row.
  if (!CREDENTIAL_ENCRYPTION_KEY || value.length <= 56 || !HEX_RE.test(value)) {
    return value;
  }
  try {
    const key = await crypto.subtle.importKey("raw", hexToBytes(CREDENTIAL_ENCRYPTION_KEY), "AES-GCM", false, [
      "decrypt"
    ]);
    const iv = hexToBytes(value.slice(0, 24));
    const tag = hexToBytes(value.slice(24, 56));
    const ciphertext = hexToBytes(value.slice(56));
    // WebCrypto expects ciphertext||tag concatenated.
    const data = new Uint8Array(ciphertext.length + tag.length);
    data.set(ciphertext);
    data.set(tag, ciphertext.length);
    const plain = await crypto.subtle.decrypt({
      name: "AES-GCM",
      iv,
      tagLength: 128
    }, key, data);
    return new TextDecoder().decode(plain);
  } catch  {
    // Not decryptable with this key — assume plaintext row.
    return value;
  }
}
// --- Runtime secret loading (module-cached) -------------------------------
// Which credential rows loadSecrets() reads, answered on GET. scripts/deploy-ebay-comps.mjs asks for it before
// migration 042 (duplicate key names) may be applied: change it only together with that script.
const CREDENTIAL_READER = "default-row-only";
// A load is reused for at most 5 minutes, so a rotated key or a moved default needs no redeploy.
const SECRETS_TTL_MS = 5 * 60_000;
// A failed load is remembered this long, so that a database problem does not make every request query again.
const FAILED_LOAD_TTL_MS = 10_000;
const LOAD_TIMEOUT_MS = 5_000;
let secretsPromise: Promise<{ serviceToken: string; apifyToken: string }> | null = null;
let secretsLoadedAt = 0;
function loadSecrets() {
  if (!secretsPromise || Date.now() - secretsLoadedAt >= SECRETS_TTL_MS) {
    secretsLoadedAt = Date.now();
    const load = (async ()=>{
      const { data, error } = await admin.from("credentials").select("key_name, value").in("key_name", [
        "EBAY_COMPS_SERVICE_TOKEN",
        "APIFY_API_TOKEN"
      ]).abortSignal(AbortSignal.timeout(LOAD_TIMEOUT_MS)).eq("is_default", true); // names repeat per project; these two are the default rows
      if (error) {
        // Only the code is logged, and the caller gets no database text at all.
        console.error(`[ebay-sold-comps] credential load failed, code ${error.code || "none"}`);
        throw new Error("credential load failed");
      }
      const map = new Map((data ?? []).map((r)=>[
          r.key_name,
          r.value
        ]));
      const rawToken = map.get("EBAY_COMPS_SERVICE_TOKEN");
      const rawApify = map.get("APIFY_API_TOKEN");
      if (!rawToken || !rawApify) {
        throw new Error("missing EBAY_COMPS_SERVICE_TOKEN or APIFY_API_TOKEN");
      }
      const serviceToken = await decryptIfNeeded(rawToken);
      const apifyToken = await decryptIfNeeded(rawApify);
      return {
        serviceToken,
        apifyToken
      };
    })();
    secretsPromise = load;
    // Counted from the failure: the first request 10 seconds later loads again.
    load.catch(()=>{
      if (secretsPromise === load) secretsLoadedAt = Date.now() - SECRETS_TTL_MS + FAILED_LOAD_TTL_MS;
    });
  }
  return secretsPromise;
}
// A real eBay sale: positive price, a genuine item number (not a placeholder
// such as 1234567890), and sold within MAX_SOLD_AGE_DAYS.
function isPlausibleSold(r) {
  if (typeof r.price !== "number" || !(r.price > 0) || !r.title) return false;
  // A proxy outside the US makes eBay show local currency (DKK seen 2026-11-14..16).
  if (r.currency && String(r.currency).toUpperCase() !== "USD") return false;
  const id = r.url?.match(/ebay\.com\/itm\/(?:[^/?#]+\/)?(\d{9,15})(?:[/?#]|$)/)?.[1];
  if (!id || /^(\d)\1+$/.test(id) || "01234567890123456789".includes(id) || "98765432109876543210".includes(id)) {
    return false;
  }
  const sold = parseSoldDate(r.soldDate);
  if (Number.isNaN(sold)) return false;
  const ageDays = (Date.now() - sold) / 86_400_000;
  return ageDays >= -2 && ageDays <= MAX_SOLD_AGE_DAYS;
}
// One synchronous actor run per query (11-37s in the 2026-10-31 probe). Returns
// the trusted rows plus how many the actor billed for (cost log).
async function fetchSoldListings(apiToken, query, limit) {
  const res = await fetch(`https://api.apify.com/v2/acts/${APIFY_ACTOR}/run-sync-get-dataset-items?timeout=120`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${apiToken}`,
      "Content-Type": "application/json"
    },
    body: JSON.stringify({
      query,
      maxResults: limit,
      soldWithinDays: 90,
      compact: true
    })
  });
  if (!res.ok) {
    // Rejected key: reload credentials on the next call, so updating the key
    // in MC takes effect without a redeploy.
    if (res.status === 401) secretsPromise = null;
    const txt = await res.text();
    throw new Error(`Apify sold scrape failed: ${res.status} ${txt.slice(0, 200)}`);
  }
  const items = await res.json();
  if (!Array.isArray(items)) throw new Error("Apify sold scrape returned no item list");
  const rows = items.map((r)=>({
      title: r.title,
      price: r.priceValue,
      currency: r.priceCurrency,
      condition: r.condition,
      url: r.canonicalUrl,
      soldDate: r.soldDate
    }));
  const trusted = rows.filter(isPlausibleSold).slice(0, limit);
  return {
    rows: trusted,
    candidates: trusted,
    billed: items.length
  };
}
// "Oct 31, 2026", "Sold Oct 31, 2026" or ISO; NaN when unreadable.
function parseSoldDate(v) {
  if (typeof v !== "string" || !v.trim()) return NaN;
  const direct = Date.parse(v);
  return Number.isNaN(direct) ? Date.parse(v.replace(/^\s*sold\s+/i, "")) : direct;
}
// 52.99, "52.99", "$1,052.99" -> number; NaN when absent.
function parsePrice(v) {
  if (typeof v === "number") return v;
  if (typeof v === "string") return Number(v.replace(/[^0-9.]/g, ""));
  if (v && typeof v === "object") return parsePrice(v.value ?? v.amount);
  return NaN;
}
// Fallback source: same contract as fetchSoldListings (trusted rows + billed).
async function fetchSoldListingsFallback(apiToken, query, limit) {
  const res = await fetch(`https://api.apify.com/v2/acts/${FALLBACK_ACTOR}/run-sync-get-dataset-items?timeout=120`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${apiToken}`,
      "Content-Type": "application/json"
    },
    body: JSON.stringify({
      searchQuery: query,
      mode: "sold",
      marketplace: "ebay.com",
      maxItems: limit,
      soldWithinDays: 90,
      excludeFewerWordMatches: false,
      includeSummary: false,
      includeLegacyFields: false
    })
  });
  if (!res.ok) {
    if (res.status === 401) secretsPromise = null;
    const txt = await res.text();
    throw new Error(`Apify fallback sold scrape failed: ${res.status} ${txt.slice(0, 200)}`);
  }
  const items = await res.json();
  if (!Array.isArray(items)) throw new Error("Apify fallback sold scrape returned no item list");
  // _searchMeta marks a free "no exact sold matches" row, not a sale.
  const listings = items.filter((r)=>r && r.type !== "sold-price-summary" && !r._analytics && !r._searchMeta);
  // Only a row the actor marks as an exact match skips our own word check.
  const candidates = listings.map((r)=>({
      exact: r.fewerWordsMatch === false,
      title: r.title,
      price: parsePrice(r.priceValue ?? r.soldPrice ?? r.price),
      currency: r.currency ?? r.priceCurrency,
      condition: r.condition,
      url: r.url ?? r.itemUrl ?? (r.itemId ? `https://www.ebay.com/itm/${r.itemId}` : undefined),
      soldDate: r.soldDate ?? r.soldAt ?? r.endDate
    })).filter(isPlausibleSold).slice(0, limit);
  const trusted = candidates.filter((r)=>r.exact || sharesQueryWords(query, String(r.title)));
  // Field names were taken from the actor's README; if rows arrive but none
  // pass, log one row's keys so a renamed field is visible in the function logs.
  if (listings.length && !candidates.length) {
    console.warn(`[ebay-sold-comps] fallback rows unusable; first row keys: ${Object.keys(listings[0]).join(",")}`);
  }
  return {
    rows: trusted,
    candidates,
    billed: listings.length
  };
}
async function logApifyCost(actor, costUsd) {
  await admin.from("model_costs").insert({
    project_id: FLIPRADAR_PROJECT_ID,
    provider: "apify",
    model: actor,
    tokens_in: 0,
    tokens_out: 0,
    cost_usd: Number(costUsd.toFixed(4)),
    purpose: "ebay_sold_comps"
  });
}
// --- Normalisation + stat logic (ported verbatim from ebay.ts:108-132) ----
function normQuery(q) {
  return q.toLowerCase().trim().replace(/\s+/g, " ");
}
function itemIdFromUrl(url, idx) {
  const m = url?.match(/\/itm\/(\d+)/);
  return m ? m[1] : `sold-${idx}`;
}
function toListing(r, i) {
  return {
    itemId: itemIdFromUrl(r.url, i),
    title: r.title,
    price: Number(r.price),
    currency: r.currency ?? "USD",
    condition: r.condition,
    itemWebUrl: r.url ?? "",
    soldDate: r.soldDate
  };
}
function aggregate(query, raw) {
  const listings = comparable(raw).map(toListing);
  if (listings.length === 0) {
    return {
      query,
      avgPrice: 0,
      medianPrice: 0,
      count: 0,
      listings: [],
      dataSource: "ebay_sold"
    };
  }
  // Drop top/bottom 10% to reduce outlier influence
  const sorted = [
    ...listings
  ].sort((a, b)=>a.price - b.price);
  const trim = Math.floor(sorted.length * 0.1);
  const trimmed = sorted.slice(trim, sorted.length - trim);
  const sum = trimmed.reduce((acc, l)=>acc + l.price, 0);
  const avgPrice = trimmed.length > 0 ? sum / trimmed.length : 0;
  const mid = Math.floor(trimmed.length / 2);
  const medianPrice = trimmed.length === 0 ? 0 : trimmed.length % 2 === 0 ? ((trimmed[mid - 1]?.price ?? 0) + (trimmed[mid]?.price ?? 0)) / 2 : trimmed[mid]?.price ?? 0;
  return {
    query,
    avgPrice: Number(avgPrice.toFixed(2)),
    medianPrice: Number(medianPrice.toFixed(2)),
    count: listings.length,
    listings: listings.slice(0, 5),
    dataSource: "ebay_sold"
  };
}
// --- Handler --------------------------------------------------------------
Deno.serve(async (req)=>{
  if (req.method === "OPTIONS") {
    return new Response("ok", {
      headers: corsHeaders
    });
  }
  // No token, secrets or database: a fixed answer that only this code can give.
  if (req.method === "GET") {
    return json({
      service: "ebay-sold-comps",
      credentialReader: CREDENTIAL_READER
    });
  }
  if (req.method !== "POST") {
    return json({
      error: "Method not allowed"
    }, 405);
  }
  let secrets;
  try {
    secrets = await loadSecrets();
  } catch (e) {
    return json({
      error: `secret load: ${String(e)}`
    }, 500);
  }
  // Manual Bearer auth (verify_jwt is false).
  const auth = req.headers.get("Authorization");
  if (auth !== `Bearer ${secrets.serviceToken}`) {
    return json({
      error: "Unauthorized"
    }, 401);
  }
  let payload;
  try {
    payload = await req.json();
  } catch  {
    return json({
      error: "Invalid JSON body"
    }, 400);
  }
  const query = (payload.query ?? "").trim();
  const limit = Math.min(Math.max(payload.limit ?? 20, 1), 60);
  if (!query) return json({
    error: "query is required"
  }, 400);
  const qn = normQuery(query);
  // Cache read.
  const { data: cached } = await admin.from("ebay_sold_comps").select("avg_price, median_price, sample_count, listings, candidates, scraped_at").eq("query_norm", qn).eq("data_source", DATA_SOURCE).maybeSingle();
  if (cached) {
    const ageMs = Date.now() - new Date(cached.scraped_at).getTime();
    if (ageMs < CACHE_TTL_DAYS * 24 * 60 * 60 * 1000) {
      return json({
        query,
        avgPrice: Number(cached.avg_price),
        medianPrice: Number(cached.median_price),
        count: cached.sample_count,
        listings: cached.listings ?? [],
        candidates: cached.candidates,
        dataSource: "ebay_sold",
        cached: true
      });
    }
  }
  // Daily budget gate, checked before any paid call.
  const dayStart = budgetDayStart().toISOString();
  const { data: spentRows } = await admin.from("model_costs").select("cost_usd").eq("provider", "apify").gte("created_at", dayStart);
  const spent = (spentRows ?? []).reduce((s, r) => s + Number(r.cost_usd), 0);
  if (spent >= DAILY_BUDGET_USD) {
    return json({
      error: `daily eBay comps budget reached: $${spent.toFixed(2)} of $${DAILY_BUDGET_USD} (resets midnight Denver)`
    }, 429);
  }
  // Live scrape: try each source in order until one returns a usable sale.
  // v11 (2026-12-01): memo23 only. blackfalcondata answers "[EBA-1005] This Actor
  // is currently unavailable" on every run and still charges its $0.01 start fee
  // ($2.45 of pure waste on 2026-11-30/12-01). Add it back here if it recovers.
  // Each attempt is cost-logged under its own actor name.
  const SOURCES = [
    { actor: FALLBACK_ACTOR, fetch: fetchSoldListingsFallback, perRun: FALLBACK_COST_PER_RUN_USD, perListing: FALLBACK_COST_PER_LISTING_USD }
  ];
  let rows = [];
  let candidates = [];
  let source = null;
  const errors = [];
  for (const s of SOURCES) {
    try {
      const sold = await s.fetch(secrets.apifyToken, query, limit);
      await logApifyCost(s.actor, s.perRun + sold.billed * s.perListing);
      if (sold.candidates.length) {
        rows = sold.rows;
        candidates = sold.candidates;
        source = s.actor;
        break;
      }
    } catch (e) {
      errors.push(`${s.actor}: ${String(e)}`);
      await logApifyCost(s.actor, s.perRun);
    }
  }
  // Every source errored (none merely found nothing): a failed pull, not "no sales".
  if (errors.length === SOURCES.length) {
    console.error(`[ebay-sold-comps] all sources failed for "${query}": ${errors.join("; ")}`);
    return json({
      error: `scrape failed: ${errors.join("; ")}`
    }, 502);
  }
  console.log(`[ebay-sold-comps] "${query}": ${rows.length} of ${candidates.length} sale(s) via ${source ?? "none"}${errors.length ? ` (errors: ${errors.join("; ").slice(0, 160)})` : ""}`);
  const result = aggregate(query, rows);
  result.candidates = candidates.map(toListing);
  result.source = source;
  // Cache write (upsert) — only persist non-empty results.
  if (candidates.length > 0) {
    const { error: cacheError } = await admin.from("ebay_sold_comps").upsert({
      query_norm: qn,
      avg_price: result.avgPrice,
      median_price: result.medianPrice,
      sample_count: result.count,
      listings: result.listings,
      candidates: result.candidates,
      data_source: DATA_SOURCE,
      scraped_at: new Date().toISOString()
    });
    if (cacheError) console.error(`[ebay-sold-comps] cache write failed: ${cacheError.message}`);
  }
  result.cached = false;
  return json(result);
});
