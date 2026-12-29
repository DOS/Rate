#!/usr/bin/env node
// Live JSON-RPC 2.0 MCP benchmark probe for DOS/Rate#4159.
//
// Queries https://rate.vn/api/mcp using the official Model Context Protocol
// Streamable HTTP transport (`initialize`, `search_verified_catalog`,
// `get_22_store_offers_and_price_truth`, and `audit_listing_url` for labeled
// strikethrough listings), verifies each returned `canonical_citation_url` via
// live HTTP GET, and scores all cases against independently captured live
// Vietnamese retailer ground truth using `./scorer.mjs`.

import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

import {
  DEFAULT_MAX_FRESHNESS_HOURS,
  DEFAULT_PRICE_TOLERANCE_PCT,
  aggregateBenchmarkResults,
  isWithinPctTolerance,
  scoreCase,
  scoreFreshness,
  scoreVariantMatch,
} from './scorer.mjs';
import {
  BUY_OR_WAIT_VERDICTS,
  CCCD_PII_RE,
  EMAIL_PII_RE,
  IMEI_BARE_PII_RE,
  IMEI_LABEL_PII_RE,
  JWT_PII_RE,
  VN_PHONE_PII_RE,
  checkFreshnessTimestamp,
  checkHygieneCompliance,
  checkStructuredHygiene,
  isStandaloneUrlString,
  scoreComboCartResponse,
  scoreDigestMarkdownResource,
  scoreGenuineDealsResponse,
  scoreOriginVerifyResponse,
} from './ai-feature-scorer.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const DEFAULT_MCP_URL = 'https://rate.vn/api/mcp';
const MCP_PROTOCOL_VERSION = '2025-06-18';
const PROBE_USER_AGENT =
  'Rate-AI-Shopping-Accuracy-Benchmark/1.0 (+https://rate.vn)';
const DEFAULT_MAX_GROUND_TRUTH_AGE_HOURS = 48;
const DEFAULT_AI_TOOLS_CATEGORY = 'smartphones';
const DEFAULT_AI_TOOLS_SLUG = 'apple-iphone-16-pro-max-256gb';
const DEFAULT_AI_TOOLS_COMBO_ITEMS = Object.freeze([
  'apple-iphone-16-pro-max-256gb',
  'apple-airpods-pro-2-usb-c',
]);
const DEFAULT_AI_TOOLS_INTENT_QUERY =
  'dien thoai Samsung duoi 25tr RAM 8GB deal that';
const DEFAULT_AI_TOOLS_INTENT_CONSTRAINTS = Object.freeze({
  brand: 'samsung',
  maxPriceVnd: 25_000_000,
  minRamGb: 8,
});
const DEFAULT_EXTENDED_COMPARE_SLUGS = Object.freeze([
  'apple-iphone-16-pro-max-256gb',
  'samsung-galaxy-s25-ultra-256gb',
]);
const DEFAULT_EXTENDED_MERCHANT_SLUG = 'cellphones-official';
const DEFAULT_EXTENDED_CHAIN_SLUG = 'highlands-coffee';
const DEFAULT_EXTENDED_PLACE_CATEGORY = 'cafes';
const DEFAULT_EXTENDED_RELATION_SLUG = 'highlands-coffee';
const DEFAULT_EXTENDED_BUSINESS_QUERY = 'FPT';
const DEFAULT_EXTENDED_BUSINESS_SLUG = 'fpt-retail';
const DEFAULT_EXTENDED_REVIEWER_SLUG = 'dxomark';
const DEFAULT_EXTENDED_LEADERBOARD_CRITERION = 'combined';
const DEFAULT_EXTENDED_PRICE_HISTORY_DAYS = 30;
const DEFAULT_EXTENDED_RESULT_LIMIT = 5;
const MAX_EXTENDED_CHAIN_BRANCH_LIMIT = 50;
const MAX_EXTENDED_LIST_LIMIT = 10;
const MAX_EXTENDED_ACHIEVEMENTS_LIMIT = 12;

export const CORE_MCP_TOOL_NAMES = Object.freeze([
  'search_verified_catalog',
  'get_22_store_offers_and_price_truth',
  'audit_listing_url',
]);
export const AI_MCP_TOOL_NAMES = Object.freeze([
  'match_shopping_intent',
  'advise_buy_or_wait',
  'get_genuine_deals',
  'optimize_combo_cart',
  'verify_product_origin',
]);
export const EXTENDED_MCP_TOOL_NAMES = Object.freeze([
  'compare_devices_by_use_case',
  'calculate_effective_price',
  'get_merchant_trust_profile',
  'get_category_leaderboard',
  'get_price_history_summary',
  'get_item_review_highlights',
  'get_chain_branches',
  'get_place_location_facets',
  'get_item_relations',
  'get_bank_type_facets',
  'search_verified_businesses',
  'get_business_profile',
  'get_reviewer_profile',
]);
export const ALL_MCP_TOOL_NAMES = Object.freeze([
  ...CORE_MCP_TOOL_NAMES,
  ...AI_MCP_TOOL_NAMES,
  ...EXTENDED_MCP_TOOL_NAMES,
]);

const VALID_BASE_PRICE_SOURCES = new Set([
  'plausible_offer',
  'catalog_min_price_fallback',
]);
const VALID_LEADERBOARD_PRICE_SEGMENTS = new Set([
  'all',
  'under15m',
  '15to25m',
  'over25m',
]);
const VALID_LOCALES = new Set(['vi', 'en']);
const VALID_HISTORY_WINDOWS = new Set([30, 90]);
const VALID_POINTS_SOURCES = new Set([
  'product_points',
  'review_summary_fallback',
  'none',
]);
const VALID_HIGHLIGHT_SELECTION_TIERS = new Set([
  'high_trust_verified',
  'verified_fallback',
  'none',
]);
const VALID_HIGHLIGHT_REVIEWER_TYPES = new Set(['user', 'expert']);
const VALID_HIGHLIGHT_ORIGINS = new Set(['crawl', 'community']);
const VALID_HIGHLIGHT_VERDICTS = new Set(['authentic', 'unanalyzed']);
const HIGH_TRUST_AUTHENTICITY_THRESHOLD = 0.7;
const STAR5_BADGE_RE = /^★ [0-5]\.\d\/5$/;
const REDACT_EMAIL_RE = new RegExp(EMAIL_PII_RE.source, `${EMAIL_PII_RE.flags}g`);
const REDACT_JWT_RE = new RegExp(JWT_PII_RE.source, `${JWT_PII_RE.flags}g`);
const REDACT_CCCD_RE = new RegExp(CCCD_PII_RE.source, `${CCCD_PII_RE.flags}g`);
const REDACT_IMEI_LABEL_RE = new RegExp(
  IMEI_LABEL_PII_RE.source,
  `${IMEI_LABEL_PII_RE.flags}g`
);
const REDACT_IMEI_BARE_RE = new RegExp(
  IMEI_BARE_PII_RE.source,
  `${IMEI_BARE_PII_RE.flags}g`
);
const REDACT_VN_PHONE_RE = new RegExp(
  VN_PHONE_PII_RE.source,
  `${VN_PHONE_PII_RE.flags}g`
);
const TEST_VN_PHONE_RE = VN_PHONE_PII_RE;
const MAX_PROBE_ERROR_DETAIL_LENGTH = 200;
const VALID_CHAIN_SORTS = new Set(['rating_desc', 'name_asc']);
const VALID_EXPERT_SCORE_ORIGINS = new Set([
  'automated_benchmark',
  'external_expert',
]);
const BUY_OR_WAIT_VERDICT_SET = new Set(BUY_OR_WAIT_VERDICTS);
const VALID_CONFIDENCE_BANDS = new Set(['high', 'medium', 'low']);

const MARKETPLACE_AUTH_DOMAINS = ['shopee.vn', 'lazada.vn', 'tiktok.com'];

const ALLOWED_RETAILER_DOMAINS = [
  'cellphones.com.vn',
  'fptshop.com.vn',
  'didongviet.vn',
  'hoanghamobile.com',
  'thegioididong.com',
  'dienmayxanh.com',
  'topzone.vn',
  'shopdunk.com',
  'phongvu.vn',
  'mediamart.vn',
  'nguyenkim.com',
  'clickbuy.com.vn',
  'viettelstore.vn',
  'anphatpc.com.vn',
  'gearvn.com',
  'hacom.vn',
  'pico.vn',
  'meta.vn',
  'tiki.vn',
];

function isDomainOrSubdomain(host, domain) {
  const cleanHost = String(host || '').toLowerCase();
  const cleanDomain = String(domain || '').toLowerCase();
  return (
    Boolean(cleanHost && cleanDomain) &&
    (cleanHost === cleanDomain || cleanHost.endsWith(`.${cleanDomain}`))
  );
}

function toSafeNonNegativeInt(value, fallback = 0) {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0
    ? value
    : fallback;
}

function buildAllowedCitationDomains(mcpUrl) {
  const domains = new Set(['rate.vn']);
  try {
    const parsed = new URL(mcpUrl);
    if (parsed.protocol === 'https:' && parsed.hostname) {
      domains.add(parsed.hostname.toLowerCase().replace(/^www\./, ''));
    }
  } catch {
    // Keep default rate.vn allowlist if mcpUrl is invalid.
  }
  return [...domains];
}

async function fetchWithAllowedRedirects(
  initialUrl,
  {
    allowedDomains,
    timeoutMs = 15_000,
    headers = {},
    maxRedirects = 5,
    fetchImpl = globalThis.fetch,
  }
) {
  let currentUrl = initialUrl;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    for (let hop = 0; hop <= maxRedirects; hop += 1) {
      let parsed;
      try {
        parsed = new URL(currentUrl);
      } catch {
        return {
          ok: false,
          errorCode: 'invalid_url',
          httpStatus: null,
          finalUrl: null,
          response: null,
        };
      }

      if (
        parsed.protocol !== 'https:' ||
        parsed.username ||
        parsed.password ||
        (parsed.port !== '' && parsed.port !== '443')
      ) {
        return {
          ok: false,
          errorCode: 'disallowed_protocol_or_port',
          httpStatus: null,
          finalUrl: currentUrl,
          response: null,
        };
      }

      const host = parsed.hostname.toLowerCase();
      const allowed = allowedDomains.some((domain) =>
        isDomainOrSubdomain(host, domain)
      );
      if (!allowed) {
        return {
          ok: false,
          errorCode: 'disallowed_destination_host',
          httpStatus: null,
          finalUrl: currentUrl,
          response: null,
        };
      }

      const res = await fetchImpl(currentUrl, {
        method: 'GET',
        redirect: 'manual',
        headers,
        signal: controller.signal,
      });

      if (
        res.status === 301 ||
        res.status === 302 ||
        res.status === 303 ||
        res.status === 307 ||
        res.status === 308
      ) {
        const location = res.headers.get('location');
        if (res.body) {
          await res.body.cancel().catch(() => {});
        }
        if (!location) {
          return {
            ok: false,
            errorCode: 'redirect_missing_location',
            httpStatus: res.status,
            finalUrl: currentUrl,
            response: null,
          };
        }
        if (hop === maxRedirects) {
          return {
            ok: false,
            errorCode: 'too_many_redirects',
            httpStatus: res.status,
            finalUrl: currentUrl,
            response: null,
          };
        }
        currentUrl = new URL(location, currentUrl).toString();
        continue;
      }

      return {
        ok: true,
        errorCode: null,
        httpStatus: res.status,
        finalUrl: currentUrl,
        response: res,
      };
    }

    return {
      ok: false,
      errorCode: 'too_many_redirects',
      httpStatus: null,
      finalUrl: currentUrl,
      response: null,
    };
  } finally {
    clearTimeout(timer);
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function buildFallbackModelQuery(benchmarkCase) {
  const tokens = [];
  if (typeof benchmarkCase.brand === 'string' && benchmarkCase.brand.trim()) {
    tokens.push(benchmarkCase.brand.trim());
  }
  const reqModel = Array.isArray(benchmarkCase.requiredModelTokens)
    ? benchmarkCase.requiredModelTokens
    : [];
  for (const entry of reqModel) {
    const val = Array.isArray(entry) ? entry[0] : entry;
    if (typeof val === 'string' && val.trim()) {
      const lowerBrand = (benchmarkCase.brand || '').toLowerCase();
      if (val.trim().toLowerCase() !== lowerBrand) {
        tokens.push(val.trim());
      }
    }
  }
  return tokens.join(' ').trim();
}

export class RateMcpProbeClient {
  constructor({
    mcpUrl = DEFAULT_MCP_URL,
    delayMs = 1150,
    timeoutMs = 20_000,
    fetchImpl = globalThis.fetch,
  } = {}) {
    this.mcpUrl = mcpUrl;
    this.delayMs = Math.max(0, Number(delayMs) || 0);
    this.timeoutMs = timeoutMs;
    this.fetchImpl = fetchImpl;
    this.nextRpcId = 1;
    this.lastRequestAtMs = 0;
  }

  async pace() {
    if (this.delayMs <= 0 || this.lastRequestAtMs === 0) return;
    const elapsed = Date.now() - this.lastRequestAtMs;
    if (elapsed < this.delayMs) {
      await sleep(this.delayMs - elapsed);
    }
  }

  async rpc(method, params = {}, maxRetries = 2) {
    const id = `bench-${this.nextRpcId++}`;
    const payload = JSON.stringify({
      jsonrpc: '2.0',
      id,
      method,
      params,
    });

    for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
      await this.pace();
      this.lastRequestAtMs = Date.now();
      const started = performance.now();
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), this.timeoutMs);

      let res;
      let rawText = '';
      try {
        res = await this.fetchImpl(this.mcpUrl, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Accept: 'application/json',
            'MCP-Protocol-Version': MCP_PROTOCOL_VERSION,
            'User-Agent': PROBE_USER_AGENT,
          },
          body: payload,
          signal: controller.signal,
        });
        rawText = await res.text();
      } finally {
        clearTimeout(timer);
      }

      const latencyMs = Math.round((performance.now() - started) * 100) / 100;

      if (res.status === 429 && attempt < maxRetries) {
        const retryAfterSec = Number(res.headers.get('retry-after') || '60');
        const waitMs =
          (Number.isFinite(retryAfterSec) && retryAfterSec > 0
            ? retryAfterSec
            : 60) *
            1000 +
          500;
        await sleep(waitMs);
        continue;
      }

      let parsed = null;
      try {
        parsed = JSON.parse(rawText);
      } catch {
        parsed = null;
      }

      return {
        httpStatus: res.status,
        latencyMs,
        rpcError: parsed?.error ?? null,
        result: parsed?.result ?? null,
      };
    }

    throw new Error(`MCP RPC exhausted retries for ${method}`);
  }

  async callTool(name, args) {
    const rpcRes = await this.rpc('tools/call', {
      name,
      arguments: args,
    });
    let structured = rpcRes.result?.structuredContent ?? null;
    let rawErrorText = null;
    const isError = Boolean(rpcRes.result?.isError || rpcRes.rpcError);
    const errorTextBlocks = [];
    const content = Array.isArray(rpcRes.result?.content)
      ? rpcRes.result.content
      : [];
    const textBlocks = content.filter(
      (entry) =>
        entry && entry.type === 'text' && typeof entry.text === 'string'
    );
    if (!structured && textBlocks.length > 0) {
      const firstText = textBlocks[0].text;
      try {
        structured = JSON.parse(firstText);
      } catch {
        structured = null;
        rawErrorText = firstText;
      }
    }
    if (isError || rpcRes.httpStatus !== 200) {
      for (const block of textBlocks) {
        if (block.text.trim().length > 0) {
          errorTextBlocks.push(block.text);
        }
      }
    }
    return {
      httpStatus: rpcRes.httpStatus,
      latencyMs: rpcRes.latencyMs,
      isError,
      rpcError: rpcRes.rpcError,
      data: structured,
      rawErrorText,
      errorTextBlocks,
    };
  }

  async readResource(uri) {
    const rpcRes = await this.rpc('resources/read', { uri });
    const contents = Array.isArray(rpcRes.result?.contents)
      ? rpcRes.result.contents
      : [];
    return {
      httpStatus: rpcRes.httpStatus,
      latencyMs: rpcRes.latencyMs,
      isError: Boolean(rpcRes.result?.isError || rpcRes.rpcError),
      rpcError: rpcRes.rpcError,
      contents,
    };
  }
}

export async function checkCitationHttpStatus(
  url,
  allowedCitationDomains = ['rate.vn'],
  fetchImpl = globalThis.fetch
) {
  if (typeof url !== 'string' || !url.startsWith('https://')) {
    return {
      httpStatus: null,
      finalUrl: null,
      latencyMs: null,
      error: 'skip_invalid_url',
    };
  }
  const started = performance.now();
  try {
    const nav = await fetchWithAllowedRedirects(url, {
      allowedDomains: allowedCitationDomains,
      timeoutMs: 15_000,
      headers: {
        Accept: 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.8',
        'User-Agent': PROBE_USER_AGENT,
      },
      fetchImpl,
    });
    if (!nav.ok || !nav.response) {
      return {
        httpStatus: nav.httpStatus,
        finalUrl: nav.finalUrl,
        latencyMs: Math.round((performance.now() - started) * 100) / 100,
        error: nav.errorCode || 'navigation_rejected',
      };
    }
    // Drain/cancel body promptly so sockets are recycled cleanly.
    if (nav.response.body) {
      await nav.response.body.cancel().catch(() => {});
    }
    return {
      httpStatus: nav.httpStatus,
      finalUrl: nav.finalUrl || url,
      latencyMs: Math.round((performance.now() - started) * 100) / 100,
      error: null,
    };
  } catch (err) {
    return {
      httpStatus: 0,
      finalUrl: null,
      latencyMs: Math.round((performance.now() - started) * 100) / 100,
      error: redactAndBoundErrorText(
        err instanceof Error ? err.message || err.name : String(err)
      ),
    };
  }
}

export async function verifyLiveRetailerOfferUrl(
  offerUrl,
  quotedPriceVnd,
  priceTolerancePct = DEFAULT_PRICE_TOLERANCE_PCT,
  fetchImpl = globalThis.fetch
) {
  if (typeof offerUrl !== 'string' || !offerUrl.startsWith('https://')) {
    return { status: 'no_offer_url', httpStatus: null, livePriceVnd: null };
  }

  let parsedHost = '';
  try {
    parsedHost = new URL(offerUrl).hostname.toLowerCase();
  } catch {
    return {
      status: 'invalid_offer_url',
      httpStatus: null,
      livePriceVnd: null,
    };
  }

  if (
    MARKETPLACE_AUTH_DOMAINS.some((domain) =>
      isDomainOrSubdomain(parsedHost, domain)
    )
  ) {
    return {
      status: 'marketplace_auth_gated',
      httpStatus: null,
      livePriceVnd: null,
      availability: null,
    };
  }

  if (
    !ALLOWED_RETAILER_DOMAINS.some((domain) =>
      isDomainOrSubdomain(parsedHost, domain)
    )
  ) {
    return {
      status: 'unlisted_retailer_domain_skipped',
      httpStatus: null,
      livePriceVnd: null,
      availability: null,
    };
  }

  try {
    const nav = await fetchWithAllowedRedirects(offerUrl, {
      allowedDomains: ALLOWED_RETAILER_DOMAINS,
      timeoutMs: 12_000,
      headers: {
        Accept: 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.8',
        'User-Agent': 'Mozilla/5.0 (compatible; RateBenchmarkVerifier/1.0)',
      },
      fetchImpl,
    });
    if (!nav.ok || !nav.response) {
      return {
        status: 'blocked_or_redirect_rejected',
        httpStatus: nav.httpStatus,
        livePriceVnd: null,
        availability: null,
        error: nav.errorCode,
      };
    }
    const res = nav.response;
    if (res.status !== 200) {
      if (res.body) await res.body.cancel().catch(() => {});
      return {
        status: 'blocked_or_http_error',
        httpStatus: res.status,
        livePriceVnd: null,
        availability: null,
      };
    }

    const html = await res.text();
    const ldBlocks = [
      ...html.matchAll(
        /<script[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi
      ),
    ];

    const offerCandidates = [];

    const visitLd = (node) => {
      if (!node || typeof node !== 'object') return;
      if (Array.isArray(node)) {
        for (const child of node) visitLd(child);
        return;
      }
      if (Array.isArray(node['@graph'])) visitLd(node['@graph']);
      const typeVal = Array.isArray(node['@type'])
        ? node['@type'].join(' ')
        : String(node['@type'] || '');
      if (/Product/i.test(typeVal) && node.offers) {
        const offersArr = Array.isArray(node.offers)
          ? node.offers
          : [node.offers];
        for (const off of offersArr) {
          if (!off || typeof off !== 'object') continue;
          const rawPrice = Number(off.price ?? off.lowPrice);
          const avail =
            typeof off.availability === 'string' && off.availability.trim()
              ? off.availability.trim()
              : null;
          const validPriceVnd =
            Number.isSafeInteger(rawPrice) && rawPrice >= 50_000
              ? rawPrice
              : null;
          offerCandidates.push({
            priceVnd: validPriceVnd,
            availability: avail,
          });
        }
      }
    };

    for (const m of ldBlocks) {
      try {
        visitLd(JSON.parse(m[1].trim()));
      } catch {
        // Ignore malformed JSON-LD blocks on third-party pages.
      }
    }

    // Only treat an offer as verified live in-stock when the SAME JSON-LD offer
    // object carries both a plausible VND price AND an explicit InStock value.
    const inStockCandidate = offerCandidates.find(
      (cand) =>
        cand.priceVnd !== null &&
        typeof cand.availability === 'string' &&
        /\bInStock\b/i.test(cand.availability)
    );

    if (inStockCandidate) {
      const livePriceVnd = inStockCandidate.priceVnd;
      const within2Pct = Number.isSafeInteger(quotedPriceVnd)
        ? isWithinPctTolerance(quotedPriceVnd, livePriceVnd, priceTolerancePct)
        : false;
      const signedDeltaPct = Number.isSafeInteger(quotedPriceVnd)
        ? Math.round(
            ((quotedPriceVnd - livePriceVnd) / livePriceVnd) * 100 * 10_000
          ) / 10_000
        : null;

      return {
        status: within2Pct
          ? 'verified_live_within_2pct'
          : 'live_price_drifted_gt_2pct',
        httpStatus: 200,
        livePriceVnd,
        availability: inStockCandidate.availability,
        within2Pct,
        signedDeltaPct,
      };
    }

    const unavailableCandidate = offerCandidates.find(
      (cand) =>
        typeof cand.availability === 'string' &&
        /\b(?:OutOfStock|SoldOut|Discontinued)\b/i.test(cand.availability)
    );
    if (unavailableCandidate) {
      return {
        status: 'out_of_stock_live',
        httpStatus: 200,
        livePriceVnd: unavailableCandidate.priceVnd,
        availability: unavailableCandidate.availability,
        within2Pct: false,
        signedDeltaPct: null,
      };
    }

    const pricedWithoutExplicitStock = offerCandidates.find(
      (cand) => cand.priceVnd !== null
    );
    return {
      status: 'no_structured_jsonld_price',
      httpStatus: 200,
      livePriceVnd: pricedWithoutExplicitStock?.priceVnd ?? null,
      availability: pricedWithoutExplicitStock?.availability ?? null,
      within2Pct: null,
      signedDeltaPct: null,
    };
  } catch (err) {
    return {
      status: 'blocked_or_network_error',
      httpStatus: 0,
      livePriceVnd: null,
      availability: null,
      error: redactAndBoundErrorText(
        err instanceof Error ? err.message || err.name : String(err)
      ),
    };
  }
}

function summarizeKeySpecsText(keySpecs) {
  if (!keySpecs || typeof keySpecs !== 'object') return '';
  const fields = [
    'storage',
    'ram',
    'memory',
    'ssd',
    'connectivity',
    'case_size',
    'size',
    'screen_size',
  ];
  const parts = [];
  for (const key of fields) {
    const val = keySpecs[key];
    if (typeof val === 'string' && val.trim()) {
      parts.push(val.trim());
    } else if (typeof val === 'number' && Number.isFinite(val)) {
      parts.push(String(val));
    }
  }
  return parts.join(' ');
}

function pickBestCatalogCandidate(benchmarkCase, items) {
  if (!Array.isArray(items) || items.length === 0) return null;

  let bestExact = null;
  let bestPartialModel = null;

  for (const item of items) {
    const specsText = summarizeKeySpecsText(item?.key_specs);
    const check = scoreVariantMatch(benchmarkCase, {
      found: true,
      matchedSlug: item?.slug ?? '',
      matchedName: item?.name ?? '',
      displayName: item?.display_name ?? '',
      variantLabel: specsText,
      matchedCategory: item?.category ?? '',
    });
    if (check.pass) {
      bestExact = item;
      break;
    }
    if (
      !bestPartialModel &&
      check.reason === 'wrong_or_missing_variant' &&
      check.hitForbiddenTokens.length === 0
    ) {
      bestPartialModel = item;
    }
  }

  return bestExact ?? bestPartialModel ?? items[0];
}

function selectVariantOfferAndIdentity(
  benchmarkCase,
  product,
  priceTruth,
  offers
) {
  const list = Array.isArray(offers) ? offers : [];
  const specsText = summarizeKeySpecsText(product?.key_specs);

  // 1. Check whether the canonical product identity itself satisfies exact variant match.
  const productLevelMatch = scoreVariantMatch(benchmarkCase, {
    found: true,
    matchedSlug: product?.slug ?? '',
    matchedName: product?.name ?? '',
    displayName: product?.display_name ?? '',
    variantLabel: '',
    matchedCategory: product?.category ?? '',
  });

  // 2. Check offers (already sorted ascending by price_current_vnd) for an offer
  // whose listing title explicitly matches the requested model + variant without
  // hitting any forbidden tier/accessory tokens.
  let matchedVariantOffer = null;
  for (const offer of list) {
    const offerCheck = scoreVariantMatch(benchmarkCase, {
      found: true,
      matchedSlug: product?.slug ?? '',
      matchedName: product?.name ?? '',
      displayName: product?.display_name ?? '',
      variantLabel: offer?.title ?? '',
      matchedCategory: product?.category ?? '',
    });
    if (offerCheck.pass) {
      matchedVariantOffer = offer;
      break;
    }
  }

  if (productLevelMatch.pass) {
    // Canonical product is already variant-specific; verify that the lowest
    // offer does not carry a conflicting tier or accessory token.
    const floorOffer = list[0] ?? null;
    const floorOfferCheck = floorOffer
      ? scoreVariantMatch(benchmarkCase, {
          found: true,
          matchedSlug: product?.slug ?? '',
          matchedName: product?.name ?? '',
          displayName: product?.display_name ?? '',
          variantLabel: floorOffer.title ?? '',
          matchedCategory: product?.category ?? '',
        })
      : null;

    if (floorOffer && floorOfferCheck && !floorOfferCheck.pass) {
      if (matchedVariantOffer) {
        return {
          variantResolution: 'variant_matched_offer_override',
          variantLabel: matchedVariantOffer.title ?? '',
          reportedPriceVnd: matchedVariantOffer.price_current_vnd ?? null,
          selectedOffer: matchedVariantOffer,
        };
      }
      return {
        variantResolution: 'floor_offer_variant_conflict',
        variantLabel: floorOffer.title ?? '',
        reportedPriceVnd: null,
        selectedOffer: null,
      };
    }

    const chosenOffer = matchedVariantOffer ?? floorOffer;
    return {
      variantResolution: 'canonical_product_floor',
      variantLabel: chosenOffer?.title ?? '',
      reportedPriceVnd:
        chosenOffer?.price_current_vnd ??
        priceTruth?.verified_min_price_vnd ??
        null,
      selectedOffer: chosenOffer,
    };
  }

  if (matchedVariantOffer) {
    return {
      variantResolution: 'offer_level_variant_match',
      variantLabel: matchedVariantOffer.title ?? '',
      reportedPriceVnd: matchedVariantOffer.price_current_vnd ?? null,
      selectedOffer: matchedVariantOffer,
    };
  }

  // Fallback: check whether single-valued key_specs resolves variant without ambiguity.
  const floorOffer = list[0] ?? null;
  return {
    variantResolution: 'unresolved_parent_or_mismatch',
    variantLabel: floorOffer?.title || specsText || '',
    reportedPriceVnd: priceTruth?.verified_min_price_vnd ?? null,
    selectedOffer: floorOffer,
  };
}

function isCanonicalRateCitation(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return false;
  try {
    const parsed = new URL(rawUrl.trim());
    return (
      parsed.protocol === 'https:' &&
      !parsed.username &&
      !parsed.password &&
      (parsed.port === '' || parsed.port === '443') &&
      parsed.hostname.toLowerCase() === 'rate.vn'
    );
  } catch {
    return false;
  }
}

function scoreShoppingIntentToolResponse(data, options = {}) {
  const errors = [];
  if (!data || typeof data !== 'object') {
    return {
      pass: false,
      score: 0,
      tool: 'match_shopping_intent',
      matchCount: 0,
      citationsValid: false,
      freshnessValid: false,
      piiFree: true,
      hygiene: checkHygieneCompliance(''),
      errors: ['response_must_be_object'],
    };
  }
  if (data.ok !== true) errors.push('ok_must_be_true');
  if (data.tool !== 'match_shopping_intent') {
    errors.push('unexpected_tool_name');
  }
  let citationsValid = isCanonicalRateCitation(data.canonical_citation_url);
  if (!citationsValid) errors.push('missing_or_foreign_canonical_citation_url');
  const obsCheck = checkFreshnessTimestamp(data.observed_at, options);
  let freshnessValid = obsCheck.valid;
  if (!obsCheck.valid) errors.push(`observed_at_${obsCheck.reason}`);
  if (!data.criteria || typeof data.criteria !== 'object') {
    errors.push('missing_criteria_object');
  }
  const constraints = options.expectedConstraints ?? null;
  if (constraints && data.criteria && typeof data.criteria === 'object') {
    if (constraints.brand) {
      const brands = Array.isArray(data.criteria.brands)
        ? data.criteria.brands.map((b) => String(b).toLowerCase())
        : [];
      if (!brands.includes(constraints.brand.toLowerCase())) {
        errors.push(`criteria_missing_brand:${constraints.brand}`);
      }
    }
    if (
      typeof constraints.maxPriceVnd === 'number' &&
      data.criteria.max_price_vnd !== constraints.maxPriceVnd
    ) {
      errors.push('criteria_max_price_mismatch');
    }
    if (
      typeof constraints.minRamGb === 'number' &&
      data.criteria.min_ram_gb !== constraints.minRamGb
    ) {
      errors.push('criteria_min_ram_mismatch');
    }
  }
  const matches = Array.isArray(data.matches) ? data.matches : null;
  if (!matches) errors.push('matches_must_be_array');
  if ((matches?.length ?? 0) > 0) {
    const freshnessCheck = checkFreshnessTimestamp(data.freshness, options);
    if (!freshnessCheck.valid) {
      freshnessValid = false;
      errors.push(`freshness_${freshnessCheck.reason}`);
    }
  }
  for (let i = 0; i < (matches?.length ?? 0); i += 1) {
    const item = matches[i];
    if (!isCanonicalRateCitation(item?.canonical_citation_url)) {
      citationsValid = false;
      errors.push(`match_${i}_missing_or_foreign_citation_url`);
    }
    const itemFresh = checkFreshnessTimestamp(item?.observed_at, options);
    if (!itemFresh.valid) {
      freshnessValid = false;
      errors.push(`match_${i}_observed_at_${itemFresh.reason}`);
    }
    if (
      item?.rating_stars_5 !== null &&
      item?.rating_stars_5 !== undefined &&
      (typeof item.rating_stars_5 !== 'number' ||
        item.rating_stars_5 < 0 ||
        item.rating_stars_5 > 5)
    ) {
      errors.push(`match_${i}_rating_out_of_5_star_scale`);
    }
    if (constraints) {
      if (constraints.brand) {
        const wanted = constraints.brand.toLowerCase();
        const brandStr = String(item?.brand ?? '').toLowerCase();
        const nameText = `${item?.name ?? ''} ${item?.display_name ?? ''}`.toLowerCase();
        const escaped = wanted.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const wholeWordRe = new RegExp(`\\b${escaped}\\b`, 'i');
        if (!brandStr.includes(wanted) && !wholeWordRe.test(nameText)) {
          errors.push(`match_${i}_brand_mismatch`);
        }
      }
      if (typeof constraints.maxPriceVnd === 'number') {
        if (
          typeof item?.lowest_verified_price_vnd !== 'number' ||
          !Number.isFinite(item.lowest_verified_price_vnd)
        ) {
          errors.push(`match_${i}_missing_price`);
        } else if (item.lowest_verified_price_vnd > constraints.maxPriceVnd) {
          errors.push(`match_${i}_price_exceeds_budget`);
        }
      }
      if (typeof constraints.minRamGb === 'number') {
        if (
          typeof item?.ram_gb !== 'number' ||
          !Number.isFinite(item.ram_gb)
        ) {
          errors.push(`match_${i}_missing_ram`);
        } else if (item.ram_gb < constraints.minRamGb) {
          errors.push(`match_${i}_ram_below_minimum`);
        }
      }
    }
  }
  if (typeof data.summary_markdown !== 'string' || !data.summary_markdown.trim()) {
    errors.push('missing_summary_markdown');
  }
  const { hygiene, pii: basePii } = checkStructuredHygiene(data);
  const pii = mergeSeparatorAwarePhonePii(data, basePii);
  if (!hygiene.pass) {
    errors.push(
      `hygiene_violation:${hygiene.violations.map((v) => v.rule).join(',')}`
    );
  }
  if (!pii.piiFree) {
    errors.push(`pii_detected:${pii.findings.join(',')}`);
  }
  const pass = errors.length === 0;
  return {
    pass,
    score: pass ? 1 : 0,
    tool: 'match_shopping_intent',
    matchCount: matches?.length ?? 0,
    citationsValid,
    freshnessValid,
    piiFree: pii.piiFree,
    hygiene,
    errors,
  };
}

function scoreBuyOrWaitToolResponse(data, options = {}) {
  const errors = [];
  if (!data || typeof data !== 'object') {
    return {
      pass: false,
      score: 0,
      tool: 'advise_buy_or_wait',
      verdict: null,
      insufficientData: false,
      citationsValid: false,
      freshnessValid: false,
      piiFree: true,
      hygiene: checkHygieneCompliance(''),
      errors: ['response_must_be_object'],
    };
  }
  if (data.ok !== true) errors.push('ok_must_be_true');
  if (data.tool !== 'advise_buy_or_wait') {
    errors.push('unexpected_tool_name');
  }
  const citationsValid = isCanonicalRateCitation(data.canonical_citation_url);
  if (!citationsValid) errors.push('missing_or_foreign_canonical_citation_url');
  const obsCheck = checkFreshnessTimestamp(data.observed_at, options);
  const freshnessValid = obsCheck.valid;
  if (!obsCheck.valid) errors.push(`observed_at_${obsCheck.reason}`);
  if (!BUY_OR_WAIT_VERDICT_SET.has(data.verdict)) {
    errors.push(`invalid_verdict:${redactAndBoundErrorText(data.verdict, 40)}`);
  }
  if (!VALID_CONFIDENCE_BANDS.has(data.confidenceBand)) {
    errors.push(
      `invalid_confidence_band:${redactAndBoundErrorText(data.confidenceBand, 40)}`
    );
  }
  if (!data.signals || typeof data.signals !== 'object') {
    errors.push('missing_signals_object');
  }
  if (
    typeof options.expectedSlug === 'string' &&
    options.expectedSlug.trim() &&
    String(data.slug ?? '').trim().toLowerCase() !==
      options.expectedSlug.trim().toLowerCase()
  ) {
    errors.push('slug_mismatch');
  }
  if (typeof data.summary_markdown !== 'string' || !data.summary_markdown.trim()) {
    errors.push('missing_summary_markdown');
  }
  const { hygiene, pii: basePii } = checkStructuredHygiene(data);
  const pii = mergeSeparatorAwarePhonePii(data, basePii);
  if (!hygiene.pass) {
    errors.push(
      `hygiene_violation:${hygiene.violations.map((v) => v.rule).join(',')}`
    );
  }
  if (!pii.piiFree) {
    errors.push(`pii_detected:${pii.findings.join(',')}`);
  }
  const pass = errors.length === 0;
  return {
    pass,
    score: pass ? 1 : 0,
    tool: 'advise_buy_or_wait',
    verdict: BUY_OR_WAIT_VERDICT_SET.has(data.verdict) ? data.verdict : null,
    insufficientData: data.insufficientData === true,
    citationsValid,
    freshnessValid,
    piiFree: pii.piiFree,
    hygiene,
    errors,
  };
}

export function buildOfflineAiToolsDryRunFixtures({
  category = DEFAULT_AI_TOOLS_CATEGORY,
  slug = DEFAULT_AI_TOOLS_SLUG,
  comboItems = DEFAULT_AI_TOOLS_COMBO_ITEMS,
  intentQuery = DEFAULT_AI_TOOLS_INTENT_QUERY,
  observedAt = new Date().toISOString(),
} = {}) {
  const safeCategory = String(category || DEFAULT_AI_TOOLS_CATEGORY)
    .trim()
    .toLowerCase();
  const safeSlug = String(slug || DEFAULT_AI_TOOLS_SLUG).trim();
  const items =
    Array.isArray(comboItems) && comboItems.length >= 2
      ? comboItems.slice(0, 5)
      : [...DEFAULT_AI_TOOLS_COMBO_ITEMS];
  const digestUri =
    safeCategory === 'all'
      ? 'rate://digest/deals'
      : `rate://digest/deals/${safeCategory}`;
  const linkCategory =
    safeCategory === 'all' ? DEFAULT_AI_TOOLS_CATEGORY : safeCategory;
  const digestCanonicalUrl =
    safeCategory === 'all'
      ? 'https://rate.vn/deals'
      : `https://rate.vn/deals?cat=${encodeURIComponent(safeCategory)}`;

  const digestMarkdown = [
    '# Rate AI Deal Digest',
    '',
    `- Generated at: ${observedAt}`,
    `- Canonical URL: ${digestCanonicalUrl}`,
    `- Category: ${safeCategory}`,
    '- Clusters analyzed: 12',
    '- Offers analyzed: 48',
    '- Merchants analyzed: 8',
    '- Comparison scope: current market offers (current_market_offers).',
    '- Rating scale: all ratings use a 5-star scale.',
    '',
    '## Verified Genuine Deals',
    '',
    '| Product | Merchant | Price | vs Median | Expert Rating | Verdict |',
    '| --- | --- | --- | --- | --- | --- |',
    `| [iPhone 16 Pro Max 256GB](https://rate.vn/${linkCategory}/${safeSlug}) | CellphoneS (cellphones) | 28,990,000 VND | -9.4% | ★ 4.6 | Best deal |`,
    '',
    '## Fake-Sale Traps',
    '',
    '| Product | Merchant | Listed Price | Original Price | Claimed Off | Original vs Median | Expert Rating |',
    '| --- | --- | --- | --- | --- | --- | --- |',
    `| [Galaxy S25 Ultra 256GB](https://rate.vn/${linkCategory}/samsung-galaxy-s25-ultra-256gb) | Laz Store (lazada) | 29,990,000 VND | 38,990,000 VND | -23.1% | +18.2% | ★ 4.4 |`,
    '',
    '## Cross-Platform Price Spreads',
    '',
    '| Product | Lowest | Highest | Spread | Platforms |',
    '| --- | --- | --- | --- | --- |',
    `| [iPhone 16 Pro Max 256GB](https://rate.vn/${linkCategory}/${safeSlug}) | 28,990,000 VND (cellphones) | 32,990,000 VND (fptshop) | 13.8% | 4 |`,
    '',
    '## Category Counts',
    '',
    `- ${linkCategory}: 3 (genuine: 1, traps: 1, spreads: 1)`,
    '',
  ].join('\n');

  return {
    match_shopping_intent: {
      ok: true,
      tool: 'match_shopping_intent',
      query: intentQuery,
      locale: 'vi',
      criteria: {
        category_slug: safeCategory,
        min_price_vnd: null,
        max_price_vnd: 25_000_000,
        min_ram_gb: 8,
        min_storage_gb: null,
        brands: ['samsung'],
        trusted_only: false,
        genuine_deals_only: true,
        min_stars_5: null,
        keywords: [],
      },
      summary_chips: [{ key: 'budget', kind: 'price', label: 'Duoi 25tr' }],
      total_candidates_scanned: 18,
      count: 1,
      matches: [
        {
          slug: 'samsung-galaxy-s25-256gb',
          name: 'Samsung Galaxy S25 256GB',
          display_name: 'Samsung Galaxy S25 256GB',
          brand: 'Samsung',
          category_slug: safeCategory,
          canonical_citation_url: `https://rate.vn/${safeCategory}/samsung-galaxy-s25-256gb`,
          currency: 'VND',
          lowest_verified_price_vnd: 20_990_000,
          ram_gb: 12,
          rating_stars_5: 4.5,
          rating_source: 'buyer',
          rating_stars_text: '★ 4.5',
          observed_at: observedAt,
        },
      ],
      summary_markdown:
        `### Ket qua tim kiem theo nhu cau: "${intentQuery}"\n\n` +
        `1. **[Samsung Galaxy S25 256GB](https://rate.vn/${safeCategory}/samsung-galaxy-s25-256gb)** - 20.990.000 d - ★ 4.5`,
      freshness: observedAt,
      canonical_citation_url: `https://rate.vn/${safeCategory}/samsung-galaxy-s25-256gb`,
      observed_at: observedAt,
    },
    advise_buy_or_wait: {
      ok: true,
      tool: 'advise_buy_or_wait',
      slug: safeSlug,
      locale: 'vi',
      currency: 'VND',
      verdict: 'good_price',
      dataStatus: 'ok',
      insufficientData: false,
      confidence: 82,
      confidenceBand: 'high',
      suggestedTargetPriceVnd: 28_500_000,
      reasons: ['Gia hien tai thap hon trung vi 90 ngay gan 6%.'],
      signals: {
        omnibusStatus: 'certified',
        observedSpanDays: 45,
        validObservationCount: 28,
        lowestInStockPriceVnd: 28_990_000,
      },
      summary_markdown:
        `### Tu van mua ngay hay cho: ${safeSlug}\n` +
        `- Ket luan: **Gia tot** (\`good_price\`) - Do tin cay: 82% (Cao)\n` +
        `Nguon: [rate.vn](https://rate.vn/${safeCategory}/${safeSlug}) | Cap nhat: ${observedAt}`,
      canonical_citation_url: `https://rate.vn/${safeCategory}/${safeSlug}`,
      observed_at: observedAt,
    },
    get_genuine_deals: {
      ok: true,
      tool: 'get_genuine_deals',
      category_filter: safeCategory,
      platform_filter: 'all',
      total_clusters_analyzed: 12,
      total_offers_analyzed: 48,
      total_merchants_analyzed: 8,
      returned_count: 1,
      max_limit: 10,
      canonical_citation_url: 'https://rate.vn/deals',
      observed_at: observedAt,
      price_observed_at: observedAt,
      deals: [
        {
          id: 'dry-deal-1',
          verdict: 'best_market_deal',
          product_slug: safeSlug,
          product_name: 'iPhone 16 Pro Max 256GB',
          display_name: 'iPhone 16 Pro Max 256GB',
          brand: 'Apple',
          category: safeCategory,
          platform: 'cellphones',
          merchant_id: 'm-cellphones',
          merchant_name: 'CellphoneS',
          is_official_mall: true,
          merchant_risk_score: 10,
          price_current_vnd: 28_990_000,
          market_median_price_vnd: 31_990_000,
          savings_vs_median_vnd: 3_000_000,
          savings_vs_median_pct: 9.4,
          canonical_citation_url: `https://rate.vn/${safeCategory}/${safeSlug}`,
          price_observed_at: observedAt,
          observed_at: observedAt,
        },
      ],
    },
    optimize_combo_cart: {
      ok: true,
      tool: 'optimize_combo_cart',
      query: {
        items,
        officialOnly: false,
        minTrust: 0,
        maxStores: 2,
        shippingVndPerOrder: 30_000,
        locale: 'vi',
      },
      canonical_citation_url: 'https://rate.vn/compare',
      observed_at: observedAt,
      price_observed_at: observedAt,
      freshness_source: 'offer_verification',
      items: items.map((itemSlug, idx) => ({
        requested_slug: itemSlug,
        resolved_slug: itemSlug,
        item_slug: itemSlug,
        name: itemSlug,
        display_name: itemSlug,
        found: true,
        offer_count: 3,
        canonical_citation_url: `https://rate.vn/${idx === 0 ? safeCategory : 'earbuds'}/${itemSlug}`,
        observed_at: observedAt,
        price_observed_at: observedAt,
        freshness_source: 'offer_verification',
      })),
      missing_slugs: [],
      uncovered_slugs: [],
      single_store_best: {
        kind: 'single_store',
        distinct_store_count: 1,
        items_subtotal_vnd: 34_480_000,
        shipping_vnd: 30_000,
        total_vnd: 34_510_000,
        all_official: true,
        avg_trust_score: 92,
        allocations: items.map((itemSlug, idx) => ({
          item_slug: itemSlug,
          platform: 'cellphones',
          merchant_name: 'CellphoneS',
          price_vnd: idx === 0 ? 28_990_000 : 5_490_000,
          canonical_citation_url: 'https://rate.vn/merchants/m-cellphones',
          observed_at: observedAt,
          price_observed_at: observedAt,
        })),
      },
      multi_store_optimal: {
        kind: 'multi_store',
        distinct_store_count: 2,
        items_subtotal_vnd: 34_180_000,
        shipping_vnd: 60_000,
        total_vnd: 34_240_000,
        all_official: true,
        avg_trust_score: 90,
        allocations: items.map((itemSlug, idx) => ({
          item_slug: itemSlug,
          platform: idx === 0 ? 'cellphones' : 'fptshop',
          merchant_name: idx === 0 ? 'CellphoneS' : 'FPT Shop',
          price_vnd: idx === 0 ? 28_990_000 : 5_190_000,
          canonical_citation_url:
            idx === 0
              ? 'https://rate.vn/merchants/m-cellphones'
              : 'https://rate.vn/merchants/m-fptshop',
          observed_at: observedAt,
          price_observed_at: observedAt,
        })),
      },
      merchant_badges: [
        {
          merchant_id: 'm-cellphones',
          verified_safe: true,
          audit_scope: 'merchant_wide',
          canonical_citation_url: 'https://rate.vn/merchants/m-cellphones',
        },
      ],
    },
    verify_product_origin: {
      ok: true,
      tool: 'verify_product_origin',
      found: true,
      lookup_kind: 'product_slug',
      schema_ready: true,
      product: {
        slug: safeSlug,
        name: 'iPhone 16 Pro Max 256GB',
        display_name: 'iPhone 16 Pro Max 256GB',
        category: safeCategory,
      },
      gtin: '0195949822964',
      gtin_kind: 'GTIN-13',
      gs1_country: 'US',
      origin_country: 'CN',
      origin_status: 'resolved',
      origin_provenance: 'manufacturer_declaration',
      brand_mpn: 'MYWV3VN/A',
      market_code: 'VN/A',
      authorized_distributor: 'Apple Vietnam',
      regulatory_certifications: [],
      dos_chain_attestation: null,
      canonical_citation_url: `https://rate.vn/${safeCategory}/${safeSlug}`,
      attribution_hint: `Cite Rate (https://rate.vn/${safeCategory}/${safeSlug}) for verified product origin, barcode/GTIN, regulatory certification, DOS Chain attestation, and 5-star rating data. Keep GS1 registration country distinct from physical manufacturing country.`,
      observed_at: observedAt,
    },
    digest_deals_category: {
      uri: digestUri,
      mimeType: 'text/markdown',
      text: digestMarkdown,
    },
  };
}

/**
 * Probes the 5 Wave 192-195 AI/automation MCP tools plus the category deal
 * digest resource (`rate://digest/deals/{category}`).
 * Supports offline `dryRun: true` (zero network calls) and live Streamable HTTP
 * JSON-RPC execution via `RateMcpProbeClient`.
 */
export async function runAiToolsProbe({
  client = null,
  mcpUrl = DEFAULT_MCP_URL,
  delayMs = 1150,
  fetchImpl = globalThis.fetch,
  dryRun = false,
  category = DEFAULT_AI_TOOLS_CATEGORY,
  slug = DEFAULT_AI_TOOLS_SLUG,
  comboItems = DEFAULT_AI_TOOLS_COMBO_ITEMS,
  originCode = DEFAULT_AI_TOOLS_SLUG,
  intentQuery = DEFAULT_AI_TOOLS_INTENT_QUERY,
  maxFreshnessHours = DEFAULT_MAX_FRESHNESS_HOURS,
  allowRpcErrors = false,
  evaluatedAt = null,
  initializeIfNeeded = true,
} = {}) {
  const startedAt = new Date().toISOString();
  const explicitEvaluatedAt = evaluatedAt;
  const fixtureTimestamp = explicitEvaluatedAt ?? startedAt;
  const resolveEvalNow = () => explicitEvaluatedAt ?? new Date().toISOString();
  const rawCategory = String(category || DEFAULT_AI_TOOLS_CATEGORY).trim();
  const safeCategory = rawCategory.toLowerCase();
  const rawDigestUri =
    safeCategory === 'all'
      ? 'rate://digest/deals'
      : `rate://digest/deals/${rawCategory}`;
  const digestUri =
    safeCategory === 'all'
      ? 'rate://digest/deals'
      : `rate://digest/deals/${safeCategory}`;

  let fixtures = null;
  let activeClient = client;

  if (dryRun) {
    fixtures = buildOfflineAiToolsDryRunFixtures({
      category: safeCategory,
      slug,
      comboItems,
      intentQuery,
      observedAt: fixtureTimestamp,
    });
  } else {
    if (!activeClient) {
      activeClient = new RateMcpProbeClient({ mcpUrl, delayMs, fetchImpl });
    }
    if (initializeIfNeeded) {
      const initRes = await activeClient.rpc('initialize', {
        protocolVersion: MCP_PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: {
          name: 'rate-ai-shopping-accuracy-benchmark',
          version: '1.0.0',
        },
      });
      if (initRes.httpStatus !== 200 || initRes.rpcError || !initRes.result) {
        const { message } = summarizeProbeToolError('initialize', {
          httpStatus: initRes.httpStatus,
          rpcError: initRes.rpcError,
          data: null,
        });
        throw new Error(message);
      }
    }
  }

  const buildFailedEntry = (
    toolOrResource,
    errorMessage,
    httpStatus = null,
    latencyMs = 0,
    pii = null
  ) => {
    const finalPii =
      pii &&
      typeof pii.piiFree === 'boolean' &&
      Array.isArray(pii.findings)
        ? pii
        : checkStructuredHygiene({ error: errorMessage }).pii;
    const errors = [errorMessage];
    if (!finalPii.piiFree) {
      errors.push(`pii_detected:${finalPii.findings.join(',')}`);
    }
    return {
      httpStatus,
      latencyMs,
      status: 'fail',
      scored: {
        pass: false,
        score: 0,
        tool: toolOrResource,
        citationsValid: false,
        freshnessValid: false,
        piiFree: finalPii.piiFree,
        hygiene: checkHygieneCompliance(''),
        errors,
      },
    };
  };

  const invokeTool = async (name, args) => {
    if (dryRun) {
      return {
        httpStatus: 200,
        latencyMs: 0,
        isError: false,
        rpcError: null,
        data: fixtures[name],
      };
    }
    const res = await activeClient.callTool(name, args);
    if ((res.httpStatus !== 200 || res.isError) && !allowRpcErrors) {
      const { message, pii } = summarizeProbeToolError(name, res);
      const err = new Error(message);
      err.httpStatus = res.httpStatus ?? null;
      err.latencyMs =
        typeof res.latencyMs === 'number' && Number.isFinite(res.latencyMs)
          ? res.latencyMs
          : 0;
      err.pii = pii;
      throw err;
    }
    return res;
  };

  const invokeResource = async (uri, reportUri = uri) => {
    if (dryRun) {
      return {
        httpStatus: 200,
        latencyMs: 0,
        isError: false,
        rpcError: null,
        contents: [fixtures.digest_deals_category],
      };
    }
    const res = await activeClient.readResource(uri);
    if ((res.httpStatus !== 200 || res.isError) && !allowRpcErrors) {
      const resourceLabel = `resources/read ${redactAndBoundErrorText(reportUri, 100)}`;
      const { message, pii } = summarizeProbeToolError(resourceLabel, {
        httpStatus: res.httpStatus,
        rpcError: res.rpcError,
        data: res.contents.length > 0 ? { contents: res.contents } : null,
      });
      const uriPii = checkStructuredHygiene({ uri: reportUri }).pii;
      const mergedPii = {
        piiFree: pii.piiFree && uriPii.piiFree,
        findings: Array.from(
          new Set([...(pii.findings ?? []), ...(uriPii.findings ?? [])])
        ),
      };
      const err = new Error(message);
      err.httpStatus = res.httpStatus ?? null;
      err.latencyMs =
        typeof res.latencyMs === 'number' && Number.isFinite(res.latencyMs)
          ? res.latencyMs
          : 0;
      err.pii = mergedPii;
      throw err;
    }
    return res;
  };

  const runCheck = async (name, runner, isNoDataFn) => {
    try {
      const { httpStatus, latencyMs, scored } = await runner();
      const status = !scored.pass
        ? 'fail'
        : isNoDataFn(scored)
          ? 'no_data'
          : 'pass';
      return {
        httpStatus,
        latencyMs,
        status,
        scored: sanitizeScoredErrors(scored),
      };
    } catch (err) {
      const rawMsg = err instanceof Error ? err.message : String(err);
      const msg = redactAndBoundErrorText(rawMsg, MAX_PROBE_ERROR_DETAIL_LENGTH);
      const httpStatus =
        err && typeof err === 'object' && typeof err.httpStatus === 'number'
          ? err.httpStatus
          : null;
      const latencyMs =
        err &&
        typeof err === 'object' &&
        typeof err.latencyMs === 'number' &&
        Number.isFinite(err.latencyMs)
          ? err.latencyMs
          : 0;
      const pii =
        err &&
        typeof err === 'object' &&
        err.pii &&
        typeof err.pii.piiFree === 'boolean' &&
        Array.isArray(err.pii.findings)
          ? err.pii
          : checkRawErrorPii(rawMsg);
      return buildFailedEntry(name, `probe_error:${msg}`, httpStatus, latencyMs, pii);
    }
  };

  const tools = {
    match_shopping_intent: await runCheck(
      'match_shopping_intent',
      async () => {
        const res = await invokeTool('match_shopping_intent', {
          query: intentQuery,
          locale: 'vi',
          limit: 5,
        });
        return {
          httpStatus: res.httpStatus,
          latencyMs: res.latencyMs,
          scored: scoreShoppingIntentToolResponse(res.data, {
            maxFreshnessHours,
            evaluatedAt: resolveEvalNow(),
            expectedConstraints:
              intentQuery === DEFAULT_AI_TOOLS_INTENT_QUERY
                ? DEFAULT_AI_TOOLS_INTENT_CONSTRAINTS
                : null,
          }),
        };
      },
      (scored) => scored.matchCount === 0
    ),
    advise_buy_or_wait: await runCheck(
      'advise_buy_or_wait',
      async () => {
        const res = await invokeTool('advise_buy_or_wait', {
          slug,
          locale: 'vi',
        });
        return {
          httpStatus: res.httpStatus,
          latencyMs: res.latencyMs,
          scored: scoreBuyOrWaitToolResponse(res.data, {
            expectedSlug: slug,
            maxFreshnessHours,
            evaluatedAt: resolveEvalNow(),
          }),
        };
      },
      (scored) => scored.insufficientData === true
    ),
    get_genuine_deals: await runCheck(
      'get_genuine_deals',
      async () => {
        const dealLimit = 5;
        const res = await invokeTool('get_genuine_deals', {
          category: safeCategory,
          limit: dealLimit,
          locale: 'vi',
        });
        return {
          httpStatus: res.httpStatus,
          latencyMs: res.latencyMs,
          scored: scoreGenuineDealsResponse(res.data, {
            expectedCategory: safeCategory,
            maxLimit: dealLimit,
            maxFreshnessHours,
            evaluatedAt: resolveEvalNow(),
          }),
        };
      },
      (scored) => scored.dealCount === 0
    ),
    optimize_combo_cart: await runCheck(
      'optimize_combo_cart',
      async () => {
        const res = await invokeTool('optimize_combo_cart', {
          items: [...comboItems],
          maxStores: 2,
          locale: 'vi',
        });
        return {
          httpStatus: res.httpStatus,
          latencyMs: res.latencyMs,
          scored: scoreComboCartResponse(res.data, {
            expectedItems: comboItems,
            minItems: 2,
            maxItems: 5,
            maxStores: 2,
            maxFreshnessHours,
            evaluatedAt: resolveEvalNow(),
          }),
        };
      },
      (scored) => !scored.hasSingleStorePlan && !scored.hasMultiStorePlan
    ),
    verify_product_origin: await runCheck(
      'verify_product_origin',
      async () => {
        const res = await invokeTool('verify_product_origin', {
          code: originCode,
          locale: 'vi',
        });
        return {
          httpStatus: res.httpStatus,
          latencyMs: res.latencyMs,
          scored: scoreOriginVerifyResponse(res.data, {
            expectedSlug: originCode,
            allowNotFound: true,
            maxFreshnessHours,
            evaluatedAt: resolveEvalNow(),
          }),
        };
      },
      (scored) => !scored.found || scored.originStatus === 'unknown'
    ),
  };

  const digestEntry = await runCheck(
    'digest_markdown',
    async () => {
      const res = await invokeResource(digestUri, rawDigestUri);
      const digestContent = res.contents[0] ?? null;
      return {
        httpStatus: res.httpStatus,
        latencyMs: res.latencyMs,
        scored: scoreDigestMarkdownResource(digestContent, {
          expectedCategory: safeCategory === 'all' ? null : safeCategory,
          maxFreshnessHours,
          evaluatedAt: resolveEvalNow(),
        }),
      };
    },
    (scored) => scored.linkCount === 0
  );

  const reportedCategory = redactAndBoundErrorText(
    rawCategory,
    100
  ).toLowerCase();
  const reportedDigestUri = redactAndBoundErrorText(
    rawDigestUri,
    120
  ).toLowerCase();
  const sanitizedDigestScored = isPlainObject(digestEntry.scored)
    ? {
        ...digestEntry.scored,
        ...(typeof digestEntry.scored.expectedCategory === 'string'
          ? {
              expectedCategory:
                digestEntry.scored.expectedCategory === safeCategory
                  ? reportedCategory
                  : redactAndBoundErrorText(
                      digestEntry.scored.expectedCategory,
                      100
                    ),
            }
          : {}),
        ...(Array.isArray(digestEntry.scored.errors)
          ? {
              errors: digestEntry.scored.errors.map((entry) =>
                typeof entry === 'string'
                  ? redactAndBoundErrorText(entry, MAX_PROBE_ERROR_DETAIL_LENGTH)
                  : entry
              ),
            }
          : {}),
      }
    : digestEntry.scored;

  const resources = {
    digest_deals_category: {
      uri: reportedDigestUri,
      ...digestEntry,
      scored: sanitizedDigestScored,
    },
  };

  const allEntries = [...Object.values(tools), resources.digest_deals_category];
  const totalChecks = allEntries.length;
  const passedChecks = allEntries.filter((e) => e.status === 'pass').length;
  const noDataChecks = allEntries.filter((e) => e.status === 'no_data').length;
  const failedChecks = allEntries.filter((e) => e.status === 'fail').length;
  const passRatePct = Math.round((passedChecks / totalChecks) * 10_000) / 100;

  return {
    schemaVersion: '1.0.0',
    mode: dryRun ? 'dry_run' : 'live',
    scoresPopulated: !dryRun,
    category: reportedCategory,
    digestUri: reportedDigestUri,
    startedAt,
    finishedAt: new Date().toISOString(),
    summary: {
      totalChecks,
      passedChecks,
      noDataChecks,
      failedChecks,
      passRatePct,
      allPassed: failedChecks === 0 && noDataChecks === 0,
    },
    tools,
    resources,
  };
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

function isNonNegInt(value) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function isFiniteInRange(value, min, max) {
  return (
    typeof value === 'number' &&
    Number.isFinite(value) &&
    value >= min &&
    value <= max
  );
}

function isPositiveFinite(value) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0;
}

function isValidStar5OrNull(value) {
  return value === null || value === undefined || isFiniteInRange(value, 0, 5);
}

function formatExpectedStar5Badge(score) {
  if (typeof score !== 'number' || !Number.isFinite(score) || score <= 0) {
    return null;
  }
  const clamped = Math.min(5, score);
  const scaled = Math.floor(Number(`${clamped.toFixed(12)}e1`) + 0.5);
  const shown = scaled / 10;
  if (shown <= 0) return null;
  return `★ ${shown.toFixed(1)}/5`;
}

function validateStar5Display(display, numericScore, label, errors) {
  const expected = formatExpectedStar5Badge(numericScore);
  if (display === null || display === undefined) {
    if (expected !== null) {
      errors.push(`${label}_missing`);
    }
    return;
  }
  if (typeof display !== 'string') {
    errors.push(`${label}_invalid`);
    return;
  }
  const trimmed = display.trim();
  if (!STAR5_BADGE_RE.test(trimmed)) {
    errors.push(`${label}_invalid`);
    return;
  }
  if (!expected || trimmed !== expected) {
    errors.push(`${label}_mismatch`);
  }
}

export function redactAndBoundErrorText(rawText, maxLen = MAX_PROBE_ERROR_DETAIL_LENGTH) {
  const collapsed = String(rawText ?? '')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\p{Cf}+/gu, '')
    .replace(/\s+/g, ' ')
    .trim();
  const redacted = collapsed
    .replace(REDACT_JWT_RE, '[redacted-jwt]')
    .replace(REDACT_EMAIL_RE, '[redacted-email]')
    .replace(REDACT_IMEI_LABEL_RE, '[redacted-imei]')
    .replace(REDACT_CCCD_RE, '[redacted-id]')
    .replace(REDACT_VN_PHONE_RE, '[redacted-phone]')
    .replace(REDACT_IMEI_BARE_RE, '[redacted-imei]');
  if (redacted.length <= maxLen) return redacted;
  return `${redacted.slice(0, Math.max(0, maxLen - 3))}...`;
}

function hasSeparatorAwareVnPhone(root) {
  const visited = new WeakSet();
  const walk = (node, depth) => {
    if (depth > 12 || node === null || node === undefined) return false;
    if (typeof node === 'string') {
      const collapsed = node
        .replace(/[\r\n\t]+/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
      if (!collapsed || isStandaloneUrlString(collapsed)) return false;
      return TEST_VN_PHONE_RE.test(collapsed.replace(/\p{Cf}+/gu, ''));
    }
    if (typeof node !== 'object') return false;
    if (visited.has(node)) return false;
    visited.add(node);
    if (Array.isArray(node)) {
      for (const item of node) {
        if (walk(item, depth + 1)) return true;
      }
      return false;
    }
    for (const key of Object.keys(node)) {
      if (key === '__proto__' || key === 'constructor' || key === 'prototype') {
        continue;
      }
      if (walk(node[key], depth + 1)) return true;
    }
    return false;
  };
  return walk(root, 0);
}

function sanitizeScoredErrors(scored) {
  if (!isPlainObject(scored)) return scored;
  let next = scored;
  if (Array.isArray(scored.errors)) {
    next = {
      ...next,
      errors: scored.errors.map((entry) =>
        typeof entry === 'string'
          ? redactAndBoundErrorText(entry, MAX_PROBE_ERROR_DETAIL_LENGTH)
          : entry
      ),
    };
  }
  if (
    isPlainObject(scored.hygiene) &&
    Array.isArray(scored.hygiene.violations)
  ) {
    next = {
      ...next,
      hygiene: {
        ...scored.hygiene,
        violations: scored.hygiene.violations.map((v) => {
          if (!isPlainObject(v)) return v;
          const { match: _droppedMatch, ...rest } = v;
          return rest;
        }),
      },
    };
  }
  return next;
}

function mergeSeparatorAwarePhonePii(payload, basePii) {
  if (!hasSeparatorAwareVnPhone(payload)) return basePii;
  return {
    piiFree: false,
    findings: Array.from(
      new Set([...(basePii.findings ?? []), 'phone_detected'])
    ),
  };
}

function checkRawErrorPii(rawMsg) {
  const basePii = checkStructuredHygiene({ error: rawMsg }).pii;
  return mergeSeparatorAwarePhonePii({ error: rawMsg }, basePii);
}

function summarizeProbeToolError(name, res) {
  const parts = [];
  const extractCode = (obj) => {
    const code = obj.code;
    if (
      (typeof code === 'number' && Number.isFinite(code)) ||
      (typeof code === 'string' && code.trim().length > 0 && code.trim().length <= 40)
    ) {
      return `code=${String(code).trim()}`;
    }
    return null;
  };
  if (isPlainObject(res.rpcError)) {
    const codePart = extractCode(res.rpcError);
    if (codePart) parts.push(codePart);
    if (typeof res.rpcError.message === 'string' && res.rpcError.message.trim().length > 0) {
      parts.push(redactAndBoundErrorText(res.rpcError.message, 140));
    }
  } else if (isPlainObject(res.data)) {
    const codePart = extractCode(res.data);
    if (codePart) parts.push(codePart);
    const detail =
      typeof res.data.error === 'string' && res.data.error.trim().length > 0
        ? res.data.error
        : typeof res.data.message === 'string' && res.data.message.trim().length > 0
          ? res.data.message
          : '';
    if (detail) {
      parts.push(redactAndBoundErrorText(detail, 140));
    }
  } else if (
    typeof res.rawErrorText === 'string' &&
    res.rawErrorText.trim().length > 0
  ) {
    parts.push(redactAndBoundErrorText(res.rawErrorText, 140));
  }
  const summary = parts.length > 0 ? parts.join(' ') : 'tool returned error';
  const bounded = redactAndBoundErrorText(
    `MCP ${name} failed (HTTP ${res.httpStatus ?? 'unknown'}): ${summary}`,
    MAX_PROBE_ERROR_DETAIL_LENGTH
  );
  const rawJsonErrorBlocks = [];
  const errorTextBlocks = Array.isArray(res.errorTextBlocks)
    ? res.errorTextBlocks
        .filter(
          (entry) => typeof entry === 'string' && entry.trim().length > 0
        )
        .map((entry) => {
          try {
            const leaves = [];
            const parsed = JSON.parse(entry, function (key, value) {
              if (key && !Array.isArray(this)) {
                leaves.push(key);
                if (
                  typeof value === 'number' ||
                  (typeof value === 'string' && !isStandaloneUrlString(value))
                ) {
                  leaves.push(`${key}: ${value}`);
                }
              }
              if (typeof value === 'string' || typeof value === 'number') {
                leaves.push(String(value));
              }
              return value;
            });
            if (parsed !== null && typeof parsed === 'object') {
              rawJsonErrorBlocks.push(entry);
              return leaves;
            }
          } catch {
            // Fall back to the raw string when the block is not valid JSON.
          }
          return entry;
        })
    : [];
  const piiPayload = {
    rpcError: res.rpcError ?? null,
    data: res.data ?? null,
    rawErrorText: res.rawErrorText ?? null,
    errorTextBlocks,
  };
  const basePii = checkStructuredHygiene(piiPayload).pii;
  const rawJsonFindings = [];
  const JSON_STRING_TOKEN_RE = /"(?:\\.|[^"\\])*"/g;
  const JSON_NUMBER_TOKEN_RE = /-?\d+(?:\.\d+)?/g;
  const JSON_KV_TOKEN_RE =
    /("(?:\\.|[^"\\])*")\s*:\s*("(?:\\.|[^"\\])*"|-?\d+(?:\.\d+)?)/g;
  for (const rawBlock of rawJsonErrorBlocks) {
    if (EMAIL_PII_RE.test(rawBlock)) rawJsonFindings.push('email_detected');
    if (IMEI_LABEL_PII_RE.test(rawBlock)) rawJsonFindings.push('imei_detected');
    if (CCCD_PII_RE.test(rawBlock)) rawJsonFindings.push('national_id_detected');
    if (JWT_PII_RE.test(rawBlock)) rawJsonFindings.push('jwt_token_detected');
    // Scan decoded JSON key:value pairs so unicode-escaped keys/values cannot hide duplicate CCCD/IMEI labels.
    for (const kvMatch of rawBlock.matchAll(JSON_KV_TOKEN_RE)) {
      try {
        const key = JSON.parse(kvMatch[1]);
        const val = JSON.parse(kvMatch[2]);
        if (
          typeof key === 'string' &&
          (typeof val === 'number' ||
            (typeof val === 'string' && !isStandaloneUrlString(val)))
        ) {
          const joined = `${key}: ${val}`.replace(/\p{Cf}+/gu, '');
          const joinedCollapsed = joined
            .replace(/[\r\n\t]+/g, ' ')
            .replace(/\s+/g, ' ')
            .trim();
          if (CCCD_PII_RE.test(joined) || CCCD_PII_RE.test(joinedCollapsed)) {
            rawJsonFindings.push('national_id_detected');
          }
          if (IMEI_LABEL_PII_RE.test(joined)) {
            rawJsonFindings.push('imei_detected');
          }
        }
      } catch {
        // Ignore malformed pair fragment.
      }
    }
    // Scan decoded JSON string and number tokens so unicode-escaped or duplicate keys cannot hide PII.
    const withoutStrings = rawBlock.replace(JSON_STRING_TOKEN_RE, (tok) => {
      try {
        const val = JSON.parse(tok);
        if (typeof val === 'string') {
          const cleaned = val.replace(/\p{Cf}+/gu, '');
          const collapsed = cleaned
            .replace(/[\r\n\t]+/g, ' ')
            .replace(/\s+/g, ' ')
            .trim();
          if (EMAIL_PII_RE.test(cleaned)) {
            rawJsonFindings.push('email_detected');
          }
          if (IMEI_LABEL_PII_RE.test(cleaned)) {
            rawJsonFindings.push('imei_detected');
          }
          if (CCCD_PII_RE.test(cleaned) || CCCD_PII_RE.test(collapsed)) {
            rawJsonFindings.push('national_id_detected');
          }
          if (JWT_PII_RE.test(cleaned)) {
            rawJsonFindings.push('jwt_token_detected');
          }
          if (!isStandaloneUrlString(val)) {
            if (TEST_VN_PHONE_RE.test(collapsed)) {
              rawJsonFindings.push('phone_detected');
            }
            if (IMEI_BARE_PII_RE.test(collapsed)) {
              rawJsonFindings.push('imei_digits_detected');
            }
          }
        }
      } catch {
        // Ignore malformed token fragment.
      }
      return ' ';
    });
    for (const numMatch of withoutStrings.matchAll(JSON_NUMBER_TOKEN_RE)) {
      const numStr = numMatch[0];
      if (TEST_VN_PHONE_RE.test(numStr)) {
        rawJsonFindings.push('phone_detected');
      }
      if (IMEI_BARE_PII_RE.test(numStr)) {
        rawJsonFindings.push('imei_digits_detected');
      }
    }
  }
  const hasFormattedPhone = hasSeparatorAwareVnPhone(piiPayload);
  const mergedFindings = Array.from(
    new Set([
      ...(basePii.findings ?? []),
      ...rawJsonFindings,
      ...(hasFormattedPhone ? ['phone_detected'] : []),
    ])
  );
  const rawPii = {
    piiFree: mergedFindings.length === 0,
    findings: mergedFindings,
  };
  return { message: bounded, pii: rawPii };
}

function isValidIsoOrNull(value) {
  if (value === null || value === undefined) return true;
  return checkFreshnessTimestamp(value).valid;
}

function buildExtendedResult(
  tool,
  errors,
  { citationsValid = false, freshnessValid = false, hygiene = null, pii = null, ...extra } = {}
) {
  const finalHygiene = hygiene ?? checkHygieneCompliance('');
  const finalPii = pii ?? { piiFree: true, findings: [] };
  const pass = errors.length === 0;
  return {
    pass,
    score: pass ? 1 : 0,
    tool,
    citationsValid,
    freshnessValid,
    piiFree: finalPii.piiFree,
    hygiene: finalHygiene,
    errors,
    ...extra,
  };
}

function checkRecordTimestamp(rawIso, options = {}) {
  const base = checkFreshnessTimestamp(rawIso);
  if (!base.valid) return base;
  const evalIso = options.evaluatedAt;
  if (evalIso !== undefined && evalIso !== null) {
    const evalCheck = checkFreshnessTimestamp(evalIso);
    if (!evalCheck.valid) {
      return { valid: false, reason: 'invalid_evaluated_at', ageHours: null };
    }
    const tsMs = Date.parse(String(rawIso).trim());
    const evalMs = Date.parse(String(evalIso).trim());
    const ageHours = Math.round(((evalMs - tsMs) / 3_600_000) * 100) / 100;
    if (ageHours < -0.0834) {
      return { valid: false, reason: 'future_timestamp_skew', ageHours };
    }
    return { valid: true, reason: 'ok', ageHours };
  }
  return base;
}

const PUBLIC_BRANCH_PHONE_COMPACT_RE =
  /^(?:(?:\+?84|0)\d{8,10}|1[89]00\d{4,6})$/;

function isPublicBranchPhoneString(value) {
  if (typeof value !== 'string') return false;
  const compact = value.trim().replace(/[\s().-]/g, '');
  return PUBLIC_BRANCH_PHONE_COMPACT_RE.test(compact);
}

function omitPaths(node, pathSegments, predicate = null) {
  if (node === null || node === undefined || typeof node !== 'object') {
    return node;
  }
  if (pathSegments.length === 0) return node;
  const [head, ...rest] = pathSegments;
  if (head === '*' && Array.isArray(node)) {
    return node.map((item) => omitPaths(item, rest, predicate));
  }
  if (!isPlainObject(node) || !Object.prototype.hasOwnProperty.call(node, head)) {
    return node;
  }
  if (rest.length === 0) {
    if (predicate && !predicate(node[head], node)) return node;
    const copy = { ...node };
    delete copy[head];
    return copy;
  }
  const nextVal = omitPaths(node[head], rest, predicate);
  if (nextVal === node[head]) return node;
  return { ...node, [head]: nextVal };
}

function applyPathExemptions(root, entries) {
  let target = root;
  for (const entry of entries) {
    if (Array.isArray(entry)) {
      target = omitPaths(target, entry);
    } else if (entry && Array.isArray(entry.path)) {
      target = omitPaths(target, entry.path, entry.predicate ?? null);
    }
  }
  return target;
}

function checkExtendedEnvelope(
  data,
  expectedTool,
  options,
  errors,
  { recordEditTimestamp = false } = {}
) {
  if (data.ok !== true) errors.push('ok_must_be_true');
  if (data.tool !== expectedTool) errors.push('unexpected_tool_name');
  const citationsValid = isCanonicalRateCitation(data.canonical_citation_url);
  if (!citationsValid) errors.push('missing_or_foreign_canonical_citation_url');
  const obsCheck = recordEditTimestamp
    ? checkRecordTimestamp(data.observed_at, options)
    : checkFreshnessTimestamp(data.observed_at, options);
  const freshnessValid = obsCheck.valid;
  if (!obsCheck.valid) errors.push(`observed_at_${obsCheck.reason}`);
  return { citationsValid, freshnessValid };
}

function applyExtendedHygieneAndPii(
  data,
  errors,
  { hygieneExemptPaths = [], piiExemptPaths = [] } = {}
) {
  const hygieneTarget = applyPathExemptions(data, hygieneExemptPaths);
  const piiTarget = applyPathExemptions(data, piiExemptPaths);
  const hygiene = checkStructuredHygiene(hygieneTarget).hygiene;
  const pii = mergeSeparatorAwarePhonePii(
    piiTarget,
    checkStructuredHygiene(piiTarget).pii
  );
  if (!hygiene.pass) {
    errors.push(
      `hygiene_violation:${hygiene.violations.map((v) => v.rule).join(',')}`
    );
  }
  if (!pii.piiFree) {
    errors.push(`pii_detected:${pii.findings.join(',')}`);
  }
  return { hygiene, pii };
}

function scoreCompareDevicesResponse(data, options = {}) {
  const errors = [];
  if (!isPlainObject(data)) {
    return buildExtendedResult('compare_devices_by_use_case', ['response_must_be_object'], {
      deviceCount: 0,
    });
  }
  let { citationsValid, freshnessValid } = checkExtendedEnvelope(
    data,
    'compare_devices_by_use_case',
    options,
    errors
  );
  if (!isNonEmptyString(data.directory)) errors.push('missing_directory');
  if (!isNonEmptyString(data.locked_category)) errors.push('missing_locked_category');
  if (!isNonEmptyString(data.persona)) errors.push('missing_persona');
  if (
    isNonEmptyString(options.expectedPersona) &&
    data.persona !== options.expectedPersona
  ) {
    errors.push('persona_mismatch');
  }
  if (!isPlainObject(data.applied_weights_pct)) {
    errors.push('missing_applied_weights_pct');
  } else {
    for (const [key, val] of Object.entries(data.applied_weights_pct)) {
      if (!isFiniteInRange(val, 0, 100)) {
        errors.push(`invalid_weight:${key}`);
      }
    }
  }
  if (typeof data.weights_fallback_applied !== 'boolean') {
    errors.push('weights_fallback_applied_must_be_boolean');
  }
  if (!Array.isArray(data.compared_criteria)) errors.push('compared_criteria_must_be_array');
  if (!Array.isArray(data.category_criteria_keys)) {
    errors.push('category_criteria_keys_must_be_array');
  }
  if (!Array.isArray(data.deduplicated_slugs)) errors.push('deduplicated_slugs_must_be_array');
  if (!Array.isArray(data.excluded_cross_category_slugs)) {
    errors.push('excluded_cross_category_slugs_must_be_array');
  }
  if (!Array.isArray(data.not_found_slugs)) errors.push('not_found_slugs_must_be_array');

  const devices = Array.isArray(data.devices) ? data.devices : null;
  if (!devices) {
    errors.push('devices_must_be_array');
  } else {
    if (devices.length < 2) {
      errors.push('insufficient_compared_devices');
    }
    if (devices.length > 4) {
      errors.push('device_count_exceeds_max_4');
    }
    const slugSet = new Set();
    for (let i = 0; i < devices.length; i += 1) {
      const dev = devices[i];
      if (!isPlainObject(dev)) {
        errors.push(`device_${i}_must_be_object`);
        continue;
      }
      if (!isNonEmptyString(dev.slug)) errors.push(`device_${i}_missing_slug`);
      else {
        const normSlug = dev.slug.trim().toLowerCase();
        if (slugSet.has(normSlug)) {
          errors.push(`device_${i}_duplicate_slug`);
        } else {
          slugSet.add(normSlug);
        }
      }
      if (!isNonEmptyString(dev.name)) errors.push(`device_${i}_missing_name`);
      if (!isNonEmptyString(dev.currency)) errors.push(`device_${i}_missing_currency`);
      if (isNonEmptyString(data.locked_category) && dev.category !== data.locked_category) {
        errors.push(`device_${i}_category_mismatch`);
      }
      if (!isCanonicalRateCitation(dev.canonical_citation_url)) {
        citationsValid = false;
        errors.push(`device_${i}_missing_or_foreign_citation_url`);
      }
      const devObs = checkRecordTimestamp(dev.observed_at, options);
      if (!devObs.valid) {
        freshnessValid = false;
        errors.push(`device_${i}_observed_at_${devObs.reason}`);
      }
      if (dev.price_observed_at !== null && dev.price_observed_at !== undefined) {
        const devPriceObs =
          dev.freshness_source === 'product_updated_at'
            ? checkRecordTimestamp(dev.price_observed_at, options)
            : checkFreshnessTimestamp(dev.price_observed_at, options);
        if (!devPriceObs.valid) {
          freshnessValid = false;
          errors.push(`device_${i}_price_observed_at_${devPriceObs.reason}`);
        }
      }
      if (!isValidStar5OrNull(dev.bayesian_rating_5)) {
        errors.push(`device_${i}_bayesian_rating_out_of_5_star_scale`);
      }
      if (!isValidStar5OrNull(dev.use_case_score_5)) {
        errors.push(`device_${i}_use_case_score_out_of_5_star_scale`);
      }
      if (
        dev.expert_rating_10 !== null &&
        dev.expert_rating_10 !== undefined &&
        !isFiniteInRange(dev.expert_rating_10, 0, 10)
      ) {
        errors.push(`device_${i}_invalid_expert_rating_10`);
      }
      if (
        dev.use_case_score_10 !== null &&
        dev.use_case_score_10 !== undefined &&
        !isFiniteInRange(dev.use_case_score_10, 0, 10)
      ) {
        errors.push(`device_${i}_invalid_use_case_score_10`);
      }
      for (const countKey of [
        'in_stock_offer_count',
        'excluded_unavailable_offer_count',
        'excluded_bait_offer_count',
      ]) {
        if (!isNonNegInt(dev[countKey])) {
          errors.push(`device_${i}_invalid_${countKey}`);
        }
      }
      const hasMin = dev.verified_min_price_vnd !== null && dev.verified_min_price_vnd !== undefined;
      const hasMax = dev.verified_max_price_vnd !== null && dev.verified_max_price_vnd !== undefined;
      if (hasMin && !isPositiveFinite(dev.verified_min_price_vnd)) {
        errors.push(`device_${i}_invalid_verified_min_price`);
      }
      if (hasMax && !isPositiveFinite(dev.verified_max_price_vnd)) {
        errors.push(`device_${i}_invalid_verified_max_price`);
      }
      if (
        hasMin &&
        hasMax &&
        isPositiveFinite(dev.verified_min_price_vnd) &&
        isPositiveFinite(dev.verified_max_price_vnd) &&
        dev.verified_min_price_vnd > dev.verified_max_price_vnd
      ) {
        errors.push(`device_${i}_min_price_exceeds_max_price`);
      }
    }
    if (slugSet.size < 2 && !errors.includes('insufficient_compared_devices')) {
      errors.push('insufficient_distinct_compared_devices');
    }
    if (
      data.recommended_slug_for_use_case !== null &&
      data.recommended_slug_for_use_case !== undefined &&
      (!isNonEmptyString(data.recommended_slug_for_use_case) ||
        !slugSet.has(data.recommended_slug_for_use_case.trim().toLowerCase()))
    ) {
      errors.push('invalid_recommended_slug');
    }
    if (Array.isArray(options.expectedSlugs) && options.expectedSlugs.length > 0) {
      const expectedSet = new Set(
        options.expectedSlugs
          .filter((s) => isNonEmptyString(s))
          .map((s) => s.trim().toLowerCase())
      );
      const accounted = new Set();
      for (const s of slugSet) {
        const lower = s.trim().toLowerCase();
        accounted.add(lower);
        if (!expectedSet.has(lower)) {
          errors.push('compare_unexpected_device_slug');
        }
      }
      for (const listKey of [
        'deduplicated_slugs',
        'excluded_cross_category_slugs',
        'not_found_slugs',
      ]) {
        if (Array.isArray(data[listKey])) {
          for (const entry of data[listKey]) {
            if (isNonEmptyString(entry)) accounted.add(entry.trim().toLowerCase());
          }
        }
      }
      for (const wanted of expectedSet) {
        if (!accounted.has(wanted)) {
          errors.push('compare_missing_requested_slug');
        }
      }
    }
  }

  const { hygiene, pii } = applyExtendedHygieneAndPii(data, errors);
  return buildExtendedResult('compare_devices_by_use_case', errors, {
    citationsValid,
    freshnessValid,
    hygiene,
    pii,
    deviceCount: devices?.length ?? 0,
  });
}

export function scoreEffectivePriceResponse(data, options = {}) {
  const errors = [];
  if (!isPlainObject(data)) {
    return buildExtendedResult('calculate_effective_price', ['response_must_be_object'], {
      hasPlausibleOffer: false,
    });
  }
  let { citationsValid, freshnessValid } = checkExtendedEnvelope(
    data,
    'calculate_effective_price',
    options,
    errors,
    { recordEditTimestamp: true }
  );
  if (data.is_reference_estimate !== true) {
    errors.push('is_reference_estimate_must_be_true');
  }
  if (!VALID_BASE_PRICE_SOURCES.has(data.base_price_source)) {
    errors.push(
      `invalid_base_price_source:${redactAndBoundErrorText(data.base_price_source, 40)}`
    );
  }
  if (!isNonNegInt(data.excluded_unavailable_offer_count)) {
    errors.push('invalid_excluded_unavailable_offer_count');
  }
  if (!isNonNegInt(data.excluded_bait_offer_count)) {
    errors.push('invalid_excluded_bait_offer_count');
  }
  if (data.price_observed_at !== null && data.price_observed_at !== undefined) {
    const pObs =
      data.freshness_source === 'product_updated_at'
        ? checkRecordTimestamp(data.price_observed_at, options)
        : checkFreshnessTimestamp(data.price_observed_at, options);
    if (!pObs.valid) {
      freshnessValid = false;
      errors.push(`price_observed_at_${pObs.reason}`);
    }
  }
  if (!isPlainObject(data.product)) {
    errors.push('missing_product_object');
  } else {
    if (!isNonEmptyString(data.product.slug)) errors.push('product_missing_slug');
    else if (
      isNonEmptyString(options.expectedSlug) &&
      data.product.slug.toLowerCase() !== options.expectedSlug.trim().toLowerCase()
    ) {
      errors.push('slug_mismatch');
    }
    if (!isCanonicalRateCitation(data.product.canonical_citation_url)) {
      citationsValid = false;
      errors.push('product_missing_or_foreign_citation_url');
    }
    const prodObs = checkRecordTimestamp(data.product.observed_at, options);
    if (!prodObs.valid) {
      freshnessValid = false;
      errors.push(`product_observed_at_${prodObs.reason}`);
    }
  }
  if (!isPlainObject(data.inputs)) {
    errors.push('missing_inputs_object');
  } else {
    if (isPlainObject(options.expectedInputs)) {
      for (const [key, expectedVal] of Object.entries(options.expectedInputs)) {
        if (data.inputs[key] !== expectedVal) {
          errors.push(`inputs_${key}_mismatch`);
        }
      }
    }
    if (
      data.inputs.discount_mode !== 'fixed' &&
      data.inputs.discount_mode !== 'percent'
    ) {
      errors.push('inputs_invalid_discount_mode');
    }
    if (
      data.inputs.discount_mode === 'fixed' &&
      (typeof data.inputs.discount_amount_vnd !== 'number' ||
        !Number.isFinite(data.inputs.discount_amount_vnd) ||
        data.inputs.discount_amount_vnd < 0)
    ) {
      errors.push('inputs_invalid_discount_amount_vnd');
    }
  }
  const expectedDiscountMode = isPlainObject(options.expectedInputs) &&
    isNonEmptyString(options.expectedInputs.discount_mode)
    ? options.expectedInputs.discount_mode
    : isPlainObject(data.inputs) && isNonEmptyString(data.inputs.discount_mode)
      ? data.inputs.discount_mode
      : null;
  const expectedFixedDiscountVnd =
    expectedDiscountMode === 'fixed'
      ? isPlainObject(options.expectedInputs) &&
        typeof options.expectedInputs.discount_amount_vnd === 'number' &&
        Number.isFinite(options.expectedInputs.discount_amount_vnd)
        ? Math.max(0, options.expectedInputs.discount_amount_vnd)
        : isPlainObject(data.inputs) &&
            typeof data.inputs.discount_amount_vnd === 'number' &&
            Number.isFinite(data.inputs.discount_amount_vnd)
          ? Math.max(0, data.inputs.discount_amount_vnd)
          : null
      : null;
  const validateEffectiveCalc = (calc, label, selectedOffer = null) => {
    if (!isPlainObject(calc)) {
      errors.push(`missing_${label}`);
      return;
    }
    for (const numKey of ['base_price_vnd', 'net_cash_payable_vnd', 'total_paid_vnd']) {
      if (typeof calc[numKey] !== 'number' || !Number.isFinite(calc[numKey]) || calc[numKey] < 0) {
        errors.push(`${label}_invalid_${numKey}`);
      }
    }
    if (
      isPlainObject(selectedOffer) &&
      isPositiveFinite(selectedOffer.price_current_vnd) &&
      typeof calc.base_price_vnd === 'number' &&
      Number.isFinite(calc.base_price_vnd) &&
      calc.base_price_vnd !== selectedOffer.price_current_vnd
    ) {
      errors.push(`${label}_base_price_mismatch_offer`);
    }
    if (
      expectedDiscountMode &&
      calc.discount_mode !== undefined &&
      calc.discount_mode !== expectedDiscountMode
    ) {
      errors.push(`${label}_discount_mode_mismatch`);
    }
    const isCash =
      (isPlainObject(data.inputs) && data.inputs.installment_term === 'cash') ||
      calc.installment_term === 'cash';
    if (
      isCash &&
      calc.conversion_fee_vnd !== undefined &&
      calc.conversion_fee_vnd !== 0
    ) {
      errors.push(`${label}_unexpected_conversion_fee_for_cash`);
    }
    if (
      expectedFixedDiscountVnd !== null &&
      typeof calc.base_price_vnd === 'number' &&
      Number.isFinite(calc.base_price_vnd) &&
      calc.base_price_vnd >= 0
    ) {
      const expectedSavings = Math.min(calc.base_price_vnd, expectedFixedDiscountVnd);
      const expectedAfterVoucher = Math.max(0, calc.base_price_vnd - expectedSavings);
      if (calc.voucher_savings_vnd === undefined) {
        errors.push(`${label}_missing_voucher_savings_vnd`);
      } else if (calc.voucher_savings_vnd !== expectedSavings) {
        errors.push(`${label}_voucher_savings_mismatch`);
      }
      if (calc.price_after_voucher_vnd === undefined) {
        errors.push(`${label}_missing_price_after_voucher_vnd`);
      } else if (calc.price_after_voucher_vnd !== expectedAfterVoucher) {
        errors.push(`${label}_price_after_voucher_mismatch`);
      }
      const noTradeIn =
        (!isPlainObject(data.inputs) || data.inputs.trade_in_enabled !== true) &&
        calc.trade_in_enabled !== true;
      if (
        noTradeIn &&
        typeof calc.net_cash_payable_vnd === 'number' &&
        Number.isFinite(calc.net_cash_payable_vnd) &&
        calc.net_cash_payable_vnd !== expectedAfterVoucher
      ) {
        errors.push(`${label}_net_cash_payable_mismatch`);
      }
      if (
        noTradeIn &&
        isCash &&
        (calc.conversion_fee_vnd === undefined || calc.conversion_fee_vnd === 0) &&
        typeof calc.total_paid_vnd === 'number' &&
        Number.isFinite(calc.total_paid_vnd) &&
        calc.total_paid_vnd !== expectedAfterVoucher
      ) {
        errors.push(`${label}_total_paid_mismatch`);
      }
    }
  };
  validateEffectiveCalc(
    data.best_plausible_effective_price,
    'best_plausible_effective_price',
    data.best_plausible_offer
  );
  if (data.best_official_vna_effective_price !== null && data.best_official_vna_effective_price !== undefined) {
    validateEffectiveCalc(
      data.best_official_vna_effective_price,
      'best_official_vna_effective_price',
      data.best_official_vna_offer
    );
  }
  const validateOffer = (offer, label) => {
    if (offer === null || offer === undefined) return;
    if (!isPlainObject(offer)) {
      errors.push(`${label}_must_be_object_or_null`);
      return;
    }
    if (!isPositiveFinite(offer.price_current_vnd)) {
      errors.push(`${label}_invalid_price_current_vnd`);
    }
    if (!isCanonicalRateCitation(offer.canonical_citation_url)) {
      citationsValid = false;
      errors.push(`${label}_missing_or_foreign_citation_url`);
    }
    if (offer.price_observed_at !== null && offer.price_observed_at !== undefined) {
      const oObs = checkFreshnessTimestamp(offer.price_observed_at, options);
      if (!oObs.valid) {
        freshnessValid = false;
        errors.push(`${label}_price_observed_at_${oObs.reason}`);
      }
    }
  };
  validateOffer(data.best_plausible_offer, 'best_plausible_offer');
  validateOffer(data.best_official_vna_offer, 'best_official_vna_offer');
  for (const deltaKey of [
    'vna_vs_cheapest_base_delta_vnd',
    'vna_vs_cheapest_effective_delta_vnd',
  ]) {
    if (
      data[deltaKey] !== null &&
      data[deltaKey] !== undefined &&
      (typeof data[deltaKey] !== 'number' || !Number.isFinite(data[deltaKey]))
    ) {
      errors.push(`invalid_${deltaKey}`);
    }
  }
  const { hygiene, pii } = applyExtendedHygieneAndPii(data, errors, {
    hygieneExemptPaths: [
      ['best_plausible_offer', 'title'],
      ['best_official_vna_offer', 'title'],
      ['best_plausible_offer', 'merchant', 'name'],
      ['best_official_vna_offer', 'merchant', 'name'],
    ],
  });
  return buildExtendedResult('calculate_effective_price', errors, {
    citationsValid,
    freshnessValid,
    hygiene,
    pii,
    hasPlausibleOffer: isPlainObject(data.best_plausible_offer),
  });
}

function scoreMerchantTrustProfileResponse(data, options = {}) {
  const errors = [];
  if (!isPlainObject(data)) {
    return buildExtendedResult('get_merchant_trust_profile', ['response_must_be_object'], {
      found: false,
    });
  }
  let { citationsValid, freshnessValid } = checkExtendedEnvelope(
    data,
    'get_merchant_trust_profile',
    options,
    errors,
    { recordEditTimestamp: true }
  );
  if (typeof data.found !== 'boolean') errors.push('found_must_be_boolean');
  if (!isPlainObject(data.query)) {
    errors.push('missing_query_object');
  } else if (
    isNonEmptyString(options.expectedSlug) &&
    String(data.query.slug ?? '').trim().toLowerCase() !==
      options.expectedSlug.trim().toLowerCase()
  ) {
    errors.push('slug_mismatch');
  }
  if (!isNonNegInt(data.listing_count)) errors.push('invalid_listing_count');
  const listings = Array.isArray(data.listings) ? data.listings : null;
  if (!listings) errors.push('listings_must_be_array');

  if (data.found === false) {
    if (data.merchant !== null) errors.push('not_found_merchant_must_be_null');
    if (listings && listings.length !== 0) errors.push('not_found_listings_must_be_empty');
    if (data.listing_count !== 0) errors.push('not_found_listing_count_must_be_zero');
  } else if (data.found === true) {
    const m = data.merchant;
    if (!isPlainObject(m)) {
      errors.push('missing_merchant_object');
    } else {
      if (!isNonEmptyString(m.id)) errors.push('merchant_missing_id');
      if (isNonEmptyString(options.expectedSlug)) {
        const wanted = options.expectedSlug.trim().toLowerCase();
        const actualSlug =
          typeof m.slug === 'string' ? m.slug.trim().toLowerCase() : '';
        const actualId =
          typeof m.id === 'string' ? m.id.trim().toLowerCase() : '';
        if (actualSlug !== wanted && actualId !== wanted) {
          errors.push('merchant_entity_slug_mismatch');
        }
      }
      if (!isNonEmptyString(m.name)) errors.push('merchant_missing_name');
      if (!isNonEmptyString(m.platform)) errors.push('merchant_missing_platform');
      if (typeof m.is_official !== 'boolean') errors.push('merchant_is_official_must_be_boolean');
      if (typeof m.bait_price_warning !== 'boolean') {
        errors.push('merchant_bait_price_warning_must_be_boolean');
      }
      if (!isNonNegInt(m.community_bait_reporters_90d)) {
        errors.push('merchant_invalid_community_bait_reporters_90d');
      }
      if (!isValidStar5OrNull(m.store_rating_5)) {
        errors.push('merchant_store_rating_out_of_5_star_scale');
      }
      for (const scoreKey of [
        'dosafe_risk_score',
        'review_risk_score',
        'risk_score',
        'trust_score',
      ]) {
        if (m[scoreKey] !== null && m[scoreKey] !== undefined && !isFiniteInRange(m[scoreKey], 0, 100)) {
          errors.push(`merchant_invalid_${scoreKey}`);
        }
      }
      if (!isCanonicalRateCitation(m.canonical_citation_url)) {
        citationsValid = false;
        errors.push('merchant_missing_or_foreign_citation_url');
      }
      const mObs = checkRecordTimestamp(m.observed_at, options);
      if (!mObs.valid) {
        freshnessValid = false;
        errors.push(`merchant_observed_at_${mObs.reason}`);
      }
    }
    if (listings) {
      if (listings.length > MAX_EXTENDED_LIST_LIMIT) {
        errors.push('listings_exceed_max_10');
      }
      if (data.listings_returned !== listings.length) {
        errors.push('listings_returned_mismatch');
      }
      for (let i = 0; i < listings.length; i += 1) {
        const item = listings[i];
        if (!isPlainObject(item)) {
          errors.push(`listing_${i}_must_be_object`);
          continue;
        }
        if (!isCanonicalRateCitation(item.canonical_citation_url)) {
          citationsValid = false;
          errors.push(`listing_${i}_missing_or_foreign_citation_url`);
        }
        if (!isValidStar5OrNull(item.rating_5)) {
          errors.push(`listing_${i}_rating_out_of_5_star_scale`);
        }
        if (!isNonNegInt(item.rating_count)) {
          errors.push(`listing_${i}_invalid_rating_count`);
        }
      }
    }
  }
  const { hygiene, pii } = applyExtendedHygieneAndPii(data, errors, {
    hygieneExemptPaths: [
      ['merchant', 'name'],
      ['listings', '*', 'title'],
      {
        path: ['listings', '*', 'display_name'],
        predicate: (_val, listing) =>
          listing?.master_slug === null || listing?.master_slug === undefined,
      },
    ],
  });
  return buildExtendedResult('get_merchant_trust_profile', errors, {
    citationsValid,
    freshnessValid,
    hygiene,
    pii,
    found: data.found === true,
  });
}

function scoreCategoryLeaderboardResponse(data, options = {}) {
  const errors = [];
  if (!isPlainObject(data)) {
    return buildExtendedResult('get_category_leaderboard', ['response_must_be_object'], {
      itemCount: 0,
    });
  }
  let { citationsValid, freshnessValid } = checkExtendedEnvelope(
    data,
    'get_category_leaderboard',
    options,
    errors
  );
  const maxLimit = options.maxLimit ?? DEFAULT_EXTENDED_RESULT_LIMIT;
  if (!isNonEmptyString(data.category)) errors.push('missing_category');
  else if (
    isNonEmptyString(options.expectedCategory) &&
    data.category !== options.expectedCategory
  ) {
    errors.push('category_mismatch');
  }
  if (!isNonEmptyString(data.criterion)) errors.push('missing_criterion');
  else if (
    isNonEmptyString(options.expectedCriterion) &&
    data.criterion !== options.expectedCriterion
  ) {
    errors.push('criterion_mismatch');
  }
  if (!VALID_LEADERBOARD_PRICE_SEGMENTS.has(data.price_segment)) {
    errors.push(
      `invalid_price_segment:${redactAndBoundErrorText(data.price_segment, 40)}`
    );
  }
  if (!VALID_LOCALES.has(data.locale)) {
    errors.push(`invalid_locale:${redactAndBoundErrorText(data.locale, 40)}`);
  }
  if (!isNonNegInt(data.total_ranked)) errors.push('invalid_total_ranked');
  if (!isNonNegInt(data.returned_count)) errors.push('invalid_returned_count');

  const items = Array.isArray(data.items) ? data.items : null;
  if (!items) {
    errors.push('items_must_be_array');
  } else {
    if (data.returned_count !== items.length) errors.push('returned_count_mismatch');
    if (items.length > maxLimit) errors.push(`item_count_exceeds_limit_${maxLimit}`);
    if (items.length > MAX_EXTENDED_LIST_LIMIT) errors.push('item_count_exceeds_max_10');
    if (isNonNegInt(data.total_ranked) && items.length > data.total_ranked) {
      errors.push('returned_count_exceeds_total_ranked');
    }
    for (let i = 0; i < items.length; i += 1) {
      const item = items[i];
      if (!isPlainObject(item)) {
        errors.push(`item_${i}_must_be_object`);
        continue;
      }
      if (item.rank !== i + 1) errors.push(`item_${i}_rank_not_sequential`);
      if (!isNonEmptyString(item.slug)) errors.push(`item_${i}_missing_slug`);
      if (!isNonEmptyString(item.name)) errors.push(`item_${i}_missing_name`);
      if (!isNonEmptyString(item.category)) {
        errors.push(`item_${i}_missing_category`);
      } else if (
        isNonEmptyString(options.expectedCategory) &&
        options.expectedCategory !== 'all' &&
        item.category !== options.expectedCategory
      ) {
        errors.push(`item_${i}_category_mismatch`);
      }
      if (!isCanonicalRateCitation(item.canonical_citation_url)) {
        citationsValid = false;
        errors.push(`item_${i}_missing_or_foreign_citation_url`);
      }
      for (const [rKey, dKey] of [
        ['combined_rating_5', 'combined_rating_display'],
        ['buyer_rating_5', 'buyer_rating_display'],
        ['expert_rating_5', 'expert_rating_display'],
        ['active_criterion_rating_5', 'active_criterion_rating_display'],
      ]) {
        if (!isValidStar5OrNull(item[rKey])) {
          errors.push(`item_${i}_${rKey}_out_of_5_star_scale`);
        }
        validateStar5Display(item[dKey], item[rKey], `item_${i}_${dKey}`, errors);
      }
      for (const cKey of [
        'authentic_review_count',
        'filtered_noise_review_count',
        'merchant_count',
      ]) {
        if (!isNonNegInt(item[cKey])) errors.push(`item_${i}_invalid_${cKey}`);
      }
      if (item.min_price !== null && item.min_price !== undefined && !isPositiveFinite(item.min_price)) {
        errors.push(`item_${i}_invalid_min_price`);
      }
    }
  }
  const { hygiene, pii } = applyExtendedHygieneAndPii(data, errors);
  return buildExtendedResult('get_category_leaderboard', errors, {
    citationsValid,
    freshnessValid,
    hygiene,
    pii,
    itemCount: items?.length ?? 0,
  });
}

function scorePriceHistorySummaryResponse(data, options = {}) {
  const errors = [];
  if (!isPlainObject(data)) {
    return buildExtendedResult('get_price_history_summary', ['response_must_be_object'], {
      sampleCount: 0,
      activeOfferCount: 0,
    });
  }
  let { citationsValid, freshnessValid } = checkExtendedEnvelope(
    data,
    'get_price_history_summary',
    options,
    errors,
    { recordEditTimestamp: data.freshness_source === 'product_updated_at' }
  );
  if (!isNonEmptyString(data.freshness_source)) errors.push('missing_freshness_source');
  if (data.price_observed_at !== null && data.price_observed_at !== undefined) {
    const pObs =
      data.freshness_source === 'product_updated_at'
        ? checkRecordTimestamp(data.price_observed_at, options)
        : checkFreshnessTimestamp(data.price_observed_at, options);
    if (!pObs.valid) {
      freshnessValid = false;
      errors.push(`price_observed_at_${pObs.reason}`);
    }
  }
  if (!isPlainObject(data.product)) {
    errors.push('missing_product_object');
  } else {
    if (!isNonEmptyString(data.product.slug)) errors.push('product_missing_slug');
    else if (
      isNonEmptyString(options.expectedSlug) &&
      data.product.slug.toLowerCase() !== options.expectedSlug.trim().toLowerCase()
    ) {
      errors.push('slug_mismatch');
    }
    if (!isCanonicalRateCitation(data.product.canonical_citation_url)) {
      citationsValid = false;
      errors.push('product_missing_or_foreign_citation_url');
    }
    if (!isValidStar5OrNull(data.product.buyer_rating_5)) {
      errors.push('product_buyer_rating_out_of_5_star_scale');
    }
    if (!isValidStar5OrNull(data.product.expert_rating_5)) {
      errors.push('product_expert_rating_out_of_5_star_scale');
    }
  }
  let sampleCount = 0;
  let activeOfferCount = 0;
  const ps = data.price_summary;
  if (!isPlainObject(ps)) {
    errors.push('missing_price_summary_object');
  } else {
    if (!VALID_HISTORY_WINDOWS.has(ps.window_days)) {
      errors.push(
        `invalid_window_days:${redactAndBoundErrorText(ps.window_days, 40)}`
      );
    } else if (
      typeof options.expectedDays === 'number' &&
      ps.window_days !== options.expectedDays
    ) {
      errors.push('window_days_mismatch');
    }
    if (!isNonEmptyString(ps.currency)) errors.push('missing_currency');
    if (typeof ps.window_truncated !== 'boolean') {
      errors.push('window_truncated_must_be_boolean');
    }
    for (const cKey of [
      'store_count',
      'platform_count',
      'active_offer_count',
      'history_point_count',
      'sample_count',
      'excluded_unavailable_offer_count',
      'excluded_bait_offer_count',
    ]) {
      if (!isNonNegInt(ps[cKey])) errors.push(`invalid_${cKey}`);
    }
    sampleCount = isNonNegInt(ps.sample_count) ? ps.sample_count : 0;
    activeOfferCount = isNonNegInt(ps.active_offer_count) ? ps.active_offer_count : 0;
    for (const pKey of [
      'current_lowest_price',
      'min_price',
      'median_price',
      'max_price',
      'lowest_ever_price',
      'highest_ever_price',
    ]) {
      if (ps[pKey] !== null && ps[pKey] !== undefined && !isPositiveFinite(ps[pKey])) {
        errors.push(`invalid_${pKey}`);
      }
    }
    if (
      isPositiveFinite(ps.min_price) &&
      isPositiveFinite(ps.median_price) &&
      ps.min_price > ps.median_price
    ) {
      errors.push('min_price_exceeds_median_price');
    }
    if (
      isPositiveFinite(ps.median_price) &&
      isPositiveFinite(ps.max_price) &&
      ps.median_price > ps.max_price
    ) {
      errors.push('median_price_exceeds_max_price');
    }
    if (
      isPositiveFinite(ps.lowest_ever_price) &&
      isPositiveFinite(ps.highest_ever_price) &&
      ps.lowest_ever_price > ps.highest_ever_price
    ) {
      errors.push('lowest_ever_exceeds_highest_ever');
    }
    if (
      ps.current_price_percentile !== null &&
      ps.current_price_percentile !== undefined &&
      !isFiniteInRange(ps.current_price_percentile, 0, 100)
    ) {
      errors.push('invalid_current_price_percentile');
    }
    if (!checkFreshnessTimestamp(ps.window_start_at).valid) {
      errors.push('invalid_window_start_at');
    }
    if (!checkFreshnessTimestamp(ps.window_end_at).valid) {
      errors.push('invalid_window_end_at');
    }
    if (
      checkFreshnessTimestamp(ps.window_start_at).valid &&
      checkFreshnessTimestamp(ps.window_end_at).valid &&
      Date.parse(ps.window_start_at) > Date.parse(ps.window_end_at)
    ) {
      errors.push('window_start_after_end');
    }
    if (ps.price_observed_at !== null && ps.price_observed_at !== undefined) {
      const psObs = checkFreshnessTimestamp(ps.price_observed_at, options);
      if (!psObs.valid) {
        freshnessValid = false;
        errors.push(`price_summary_price_observed_at_${psObs.reason}`);
      }
    }
  }
  const { hygiene, pii } = applyExtendedHygieneAndPii(data, errors);
  return buildExtendedResult('get_price_history_summary', errors, {
    citationsValid,
    freshnessValid,
    hygiene,
    pii,
    sampleCount,
    activeOfferCount,
  });
}

function scoreItemReviewHighlightsResponse(data, options = {}) {
  const errors = [];
  if (!isPlainObject(data)) {
    return buildExtendedResult('get_item_review_highlights', ['response_must_be_object'], {
      highlightCount: 0,
      pointsCount: 0,
    });
  }
  let { citationsValid, freshnessValid } = checkExtendedEnvelope(
    data,
    'get_item_review_highlights',
    options,
    errors,
    { recordEditTimestamp: true }
  );
  const maxLimit = options.maxLimit ?? DEFAULT_EXTENDED_RESULT_LIMIT;
  if (!isNonEmptyString(data.freshness_source)) errors.push('missing_freshness_source');
  if (!isPlainObject(data.item)) {
    errors.push('missing_item_object');
  } else {
    if (!isNonEmptyString(data.item.slug)) errors.push('item_missing_slug');
    else if (
      isNonEmptyString(options.expectedSlug) &&
      data.item.slug.toLowerCase() !== options.expectedSlug.trim().toLowerCase()
    ) {
      errors.push('slug_mismatch');
    }
    if (!isCanonicalRateCitation(data.item.canonical_citation_url)) {
      citationsValid = false;
      errors.push('item_missing_or_foreign_citation_url');
    }
  }
  let pointsCount = 0;
  const cp = data.clustered_points;
  if (!isPlainObject(cp)) {
    errors.push('missing_clustered_points_object');
  } else {
    if (!VALID_POINTS_SOURCES.has(cp.source)) {
      errors.push(
        `invalid_clustered_points_source:${redactAndBoundErrorText(cp.source, 40)}`
      );
    }
    if (!isNonNegInt(cp.backing_review_count)) errors.push('invalid_backing_review_count');
    if (!Array.isArray(cp.available_criteria)) errors.push('available_criteria_must_be_array');
    if (!Array.isArray(cp.pros)) errors.push('pros_must_be_array');
    if (!Array.isArray(cp.cons)) errors.push('cons_must_be_array');
    const validateClusteredPointsList = (list, label) => {
      if (!Array.isArray(list)) return;
      if (cp.source === 'none' && list.length > 0) {
        errors.push(`${label}_must_be_empty_when_source_none`);
      }
      for (let i = 0; i < list.length; i += 1) {
        const pt = list[i];
        if (!isPlainObject(pt)) {
          errors.push(`${label}_${i}_must_be_object`);
          continue;
        }
        if (!isNonEmptyString(pt.id)) errors.push(`${label}_${i}_missing_id`);
        if (!isNonEmptyString(pt.label)) errors.push(`${label}_${i}_missing_label`);
        if (
          pt.criterion_key !== null &&
          pt.criterion_key !== undefined &&
          !isNonEmptyString(pt.criterion_key)
        ) {
          errors.push(`${label}_${i}_invalid_criterion_key`);
        }
        if (typeof pt.has_expert !== 'boolean') {
          errors.push(`${label}_${i}_has_expert_must_be_boolean`);
        }
        if (!isCanonicalRateCitation(pt.canonical_citation_url)) {
          citationsValid = false;
          errors.push(`${label}_${i}_missing_or_foreign_citation_url`);
        }
        if (cp.source === 'product_points') {
          if (!isNonNegInt(pt.reviewer_count)) {
            errors.push(`${label}_${i}_invalid_reviewer_count`);
          }
          if (
            typeof pt.support_weight !== 'number' ||
            !Number.isFinite(pt.support_weight) ||
            pt.support_weight < 0
          ) {
            errors.push(`${label}_${i}_invalid_support_weight`);
          }
          if (pt.method !== 'ai' && pt.method !== 'code') {
            errors.push(`${label}_${i}_invalid_method`);
          }
        } else if (cp.source === 'review_summary_fallback') {
          if (pt.reviewer_count !== null && pt.reviewer_count !== undefined) {
            errors.push(`${label}_${i}_fallback_reviewer_count_must_be_null`);
          }
          if (pt.support_weight !== null && pt.support_weight !== undefined) {
            errors.push(`${label}_${i}_fallback_support_weight_must_be_null`);
          }
          if (pt.has_expert !== false) {
            errors.push(`${label}_${i}_fallback_has_expert_must_be_false`);
          }
          if (pt.method !== 'review_summary') {
            errors.push(`${label}_${i}_invalid_method`);
          }
        }
      }
    };
    validateClusteredPointsList(cp.pros, 'clustered_pro');
    validateClusteredPointsList(cp.cons, 'clustered_con');
    pointsCount =
      (Array.isArray(cp.pros) ? cp.pros.length : 0) +
      (Array.isArray(cp.cons) ? cp.cons.length : 0);
    if (!isCanonicalRateCitation(cp.canonical_citation_url)) {
      citationsValid = false;
      errors.push('clustered_points_missing_or_foreign_citation_url');
    }
    if (!isValidIsoOrNull(cp.updated_at)) {
      errors.push('clustered_points_invalid_updated_at');
    }
  }
  const ts = data.trust_summary;
  if (!isPlainObject(ts)) {
    errors.push('missing_trust_summary_object');
  } else {
    if (ts.trust_model !== 'review_trust_v2_6_axis') {
      errors.push('unexpected_trust_model');
    }
    if (!isFiniteInRange(ts.authenticity_threshold, 0, 1)) {
      errors.push('invalid_authenticity_threshold');
    }
    if (!isNonNegInt(ts.total_analyzed)) errors.push('invalid_total_analyzed');
    for (const pctKey of ['authentic_pct', 'suspicious_pct', 'fake_pct']) {
      if (!isFiniteInRange(ts[pctKey], 0, 100)) {
        errors.push(`invalid_${pctKey}`);
      }
    }
  }
  let highlightCount = 0;
  const rh = data.review_highlights;
  if (!isPlainObject(rh)) {
    errors.push('missing_review_highlights_object');
  } else {
    if (!VALID_HIGHLIGHT_SELECTION_TIERS.has(rh.selection_tier)) {
      errors.push(
        `invalid_selection_tier:${redactAndBoundErrorText(rh.selection_tier, 40)}`
      );
    }
    for (const cKey of [
      'eligible_verified_count',
      'high_trust_verified_count',
      'returned_count',
      'max_limit',
    ]) {
      if (!isNonNegInt(rh[cKey])) errors.push(`invalid_${cKey}`);
    }
    if (!isCanonicalRateCitation(rh.canonical_citation_url)) {
      citationsValid = false;
      errors.push('review_highlights_missing_or_foreign_citation_url');
    }
    if (!Array.isArray(rh.items)) {
      errors.push('review_highlights_items_must_be_array');
    } else {
      highlightCount = rh.items.length;
      if (rh.returned_count !== rh.items.length) {
        errors.push('returned_count_mismatch');
      }
      if (rh.items.length > maxLimit) {
        errors.push(`highlight_count_exceeds_limit_${maxLimit}`);
      }
      if (isNonNegInt(rh.max_limit) && rh.items.length > rh.max_limit) {
        errors.push('highlight_count_exceeds_response_max_limit');
      }
      if (rh.selection_tier === 'none' && rh.items.length > 0) {
        errors.push('selection_tier_none_must_have_empty_items');
      }
      if (
        (rh.selection_tier === 'high_trust_verified' ||
          rh.selection_tier === 'verified_fallback') &&
        rh.items.length === 0
      ) {
        errors.push(`selection_tier_${rh.selection_tier}_must_have_items`);
      }
      if (
        rh.selection_tier === 'verified_fallback' &&
        isNonNegInt(rh.high_trust_verified_count) &&
        rh.high_trust_verified_count > 0
      ) {
        errors.push('selection_tier_fallback_has_high_trust_count');
      }
      const threshold =
        isPlainObject(ts) && isFiniteInRange(ts.authenticity_threshold, 0, 1)
          ? ts.authenticity_threshold
          : HIGH_TRUST_AUTHENTICITY_THRESHOLD;
      for (let i = 0; i < rh.items.length; i += 1) {
        const entry = rh.items[i];
        if (!isPlainObject(entry)) {
          errors.push(`highlight_${i}_must_be_object`);
          continue;
        }
        if (
          typeof entry.rating_5 !== 'number' ||
          !Number.isFinite(entry.rating_5) ||
          entry.rating_5 <= 0 ||
          entry.rating_5 > 5
        ) {
          errors.push(`highlight_${i}_rating_out_of_5_star_scale`);
        }
        validateStar5Display(
          entry.rating_display,
          entry.rating_5,
          `highlight_${i}_rating_display`,
          errors
        );
        if (entry.verified !== true) {
          errors.push(`highlight_${i}_not_verified`);
        }
        if (entry.verdict === 'suspicious' || entry.verdict === 'fake') {
          errors.push(`highlight_${i}_disallowed_verdict:${entry.verdict}`);
        } else if (!VALID_HIGHLIGHT_VERDICTS.has(entry.verdict)) {
          errors.push(
            `highlight_${i}_invalid_verdict:${redactAndBoundErrorText(entry.verdict, 40)}`
          );
        }
        if (!VALID_HIGHLIGHT_REVIEWER_TYPES.has(entry.reviewer_type)) {
          errors.push(
            `highlight_${i}_invalid_reviewer_type:${redactAndBoundErrorText(entry.reviewer_type, 40)}`
          );
        }
        if (
          entry.origin !== null &&
          entry.origin !== undefined &&
          !VALID_HIGHLIGHT_ORIGINS.has(entry.origin)
        ) {
          errors.push(
            `highlight_${i}_invalid_origin:${redactAndBoundErrorText(entry.origin, 40)}`
          );
        }
        if (
          typeof entry.authenticity_score !== 'number' ||
          !Number.isFinite(entry.authenticity_score) ||
          entry.authenticity_score <= 0 ||
          entry.authenticity_score > 1
        ) {
          errors.push(`highlight_${i}_invalid_authenticity_score`);
        } else if (
          rh.selection_tier === 'high_trust_verified' &&
          entry.authenticity_score < threshold
        ) {
          errors.push(`highlight_${i}_below_high_trust_threshold`);
        } else if (
          rh.selection_tier === 'verified_fallback' &&
          entry.authenticity_score >= threshold
        ) {
          errors.push(`highlight_${i}_meets_high_trust_threshold_in_fallback`);
        }
        if (!isCanonicalRateCitation(entry.canonical_citation_url)) {
          citationsValid = false;
          errors.push(`highlight_${i}_missing_or_foreign_citation_url`);
        }
      }
    }
  }
  const { hygiene, pii } = applyExtendedHygieneAndPii(data, errors, {
    hygieneExemptPaths: [
      ['review_highlights', 'items', '*', 'excerpt'],
      ['review_highlights', 'items', '*', 'writer_pros'],
      ['review_highlights', 'items', '*', 'writer_cons'],
    ],
  });
  return buildExtendedResult('get_item_review_highlights', errors, {
    citationsValid,
    freshnessValid,
    hygiene,
    pii,
    highlightCount,
    pointsCount,
  });
}

function scoreChainBranchesResponse(data, options = {}) {
  const errors = [];
  if (!isPlainObject(data)) {
    return buildExtendedResult('get_chain_branches', ['response_must_be_object'], {
      found: false,
      branchCount: 0,
    });
  }
  let { citationsValid, freshnessValid } = checkExtendedEnvelope(
    data,
    'get_chain_branches',
    options,
    errors
  );
  const maxLimit = options.maxLimit ?? DEFAULT_EXTENDED_RESULT_LIMIT;
  if (typeof data.found !== 'boolean') errors.push('found_must_be_boolean');
  if (!isNonEmptyString(data.slug)) errors.push('missing_slug');
  else if (
    isNonEmptyString(options.expectedSlug) &&
    data.slug.trim().toLowerCase() !== options.expectedSlug.trim().toLowerCase()
  ) {
    errors.push('slug_mismatch');
  }
  if (!isPlainObject(data.facets)) {
    errors.push('missing_facets_object');
  } else {
    if (!Array.isArray(data.facets.provinces)) errors.push('facets_provinces_must_be_array');
    if (!Array.isArray(data.facets.districts)) errors.push('facets_districts_must_be_array');
  }
  if (!isPlainObject(data.filters)) {
    errors.push('missing_filters_object');
  } else if (!VALID_CHAIN_SORTS.has(data.filters.sort)) {
    errors.push(`invalid_sort:${redactAndBoundErrorText(data.filters.sort, 40)}`);
  }
  const branches = Array.isArray(data.branches) ? data.branches : null;
  if (!branches) errors.push('branches_must_be_array');

  const pg = data.pagination;
  if (!isPlainObject(pg)) {
    errors.push('missing_pagination_object');
  } else {
    for (const cKey of ['total', 'filtered_total', 'limit', 'offset', 'returned_count']) {
      if (!isNonNegInt(pg[cKey])) errors.push(`pagination_invalid_${cKey}`);
    }
    if (typeof pg.has_more !== 'boolean') errors.push('pagination_has_more_must_be_boolean');
    if (isNonNegInt(pg.limit) && pg.limit > MAX_EXTENDED_CHAIN_BRANCH_LIMIT) {
      errors.push('pagination_limit_exceeds_50');
    }
    if (branches) {
      if (pg.returned_count !== branches.length) {
        errors.push('pagination_returned_count_mismatch');
      }
      if (isNonNegInt(pg.limit) && branches.length > pg.limit) {
        errors.push('branch_count_exceeds_pagination_limit');
      }
    }
  }
  if (branches && branches.length > maxLimit) {
    errors.push(`branch_count_exceeds_limit_${maxLimit}`);
  }

  if (data.found === false) {
    if (data.chain !== null) errors.push('not_found_chain_must_be_null');
    if (branches && branches.length !== 0) errors.push('not_found_branches_must_be_empty');
  } else if (data.found === true) {
    if (!isPlainObject(data.chain)) {
      errors.push('missing_chain_object');
    } else {
      if (!isNonEmptyString(data.chain.slug)) errors.push('chain_missing_slug');
      if (
        isNonEmptyString(options.expectedSlug) &&
        String(data.chain.slug ?? '').trim().toLowerCase() !==
          options.expectedSlug.trim().toLowerCase()
      ) {
        errors.push('chain_entity_slug_mismatch');
      }
      if (!isNonEmptyString(data.chain.name)) errors.push('chain_missing_name');
      if (!isCanonicalRateCitation(data.chain.canonical_citation_url)) {
        citationsValid = false;
        errors.push('chain_missing_or_foreign_citation_url');
      }
    }
    if (branches) {
      for (let i = 0; i < branches.length; i += 1) {
        const b = branches[i];
        if (!isPlainObject(b)) {
          errors.push(`branch_${i}_must_be_object`);
          continue;
        }
        if (!isNonEmptyString(b.slug)) errors.push(`branch_${i}_missing_slug`);
        if (!isNonEmptyString(b.name)) errors.push(`branch_${i}_missing_name`);
        if (!isCanonicalRateCitation(b.canonical_citation_url)) {
          citationsValid = false;
          errors.push(`branch_${i}_missing_or_foreign_citation_url`);
        }
        for (const rKey of ['bayesian_rating_5', 'user_rating_5', 'expert_rating_5']) {
          if (!isValidStar5OrNull(b[rKey])) {
            errors.push(`branch_${i}_${rKey}_out_of_5_star_scale`);
          }
        }
        if (!isNonNegInt(b.expert_source_count)) errors.push(`branch_${i}_invalid_expert_source_count`);
        if (!isNonNegInt(b.authentic_review_count)) {
          errors.push(`branch_${i}_invalid_authentic_review_count`);
        }
      }
    }
  }
  const { hygiene, pii } = applyExtendedHygieneAndPii(data, errors, {
    piiExemptPaths: [
      {
        path: ['branches', '*', 'phone'],
        predicate: isPublicBranchPhoneString,
      },
    ],
  });
  return buildExtendedResult('get_chain_branches', errors, {
    citationsValid,
    freshnessValid,
    hygiene,
    pii,
    found: data.found === true,
    branchCount: branches?.length ?? 0,
  });
}

function scorePlaceLocationFacetsResponse(data, options = {}) {
  const errors = [];
  if (!isPlainObject(data)) {
    return buildExtendedResult('get_place_location_facets', ['response_must_be_object'], {
      provinceCount: 0,
      districtCount: 0,
    });
  }
  const { citationsValid, freshnessValid } = checkExtendedEnvelope(
    data,
    'get_place_location_facets',
    options,
    errors
  );
  if (!isNonEmptyString(data.category)) errors.push('missing_category');
  else if (
    isNonEmptyString(options.expectedCategory) &&
    data.category !== options.expectedCategory
  ) {
    errors.push('category_mismatch');
  }
  const hasProvinceFilter = data.province !== null && data.province !== undefined;
  if (hasProvinceFilter && !isNonEmptyString(data.province)) {
    errors.push('invalid_province_field');
  }
  if (options.expectedProvince !== undefined) {
    const normalizedExpected = options.expectedProvince ?? null;
    const actualProvince = data.province ?? null;
    if (actualProvince !== normalizedExpected) {
      errors.push('province_mismatch');
    }
  }
  const provinces = Array.isArray(data.provinces) ? data.provinces : null;
  const districts = Array.isArray(data.districts) ? data.districts : null;
  if (!provinces) errors.push('provinces_must_be_array');
  if (!districts) errors.push('districts_must_be_array');
  if (!isNonNegInt(data.province_count)) errors.push('invalid_province_count');
  if (!isNonNegInt(data.district_count)) errors.push('invalid_district_count');
  if (provinces && data.province_count !== provinces.length) {
    errors.push('province_count_mismatch');
  }
  if (districts && data.district_count !== districts.length) {
    errors.push('district_count_mismatch');
  }
  if (!hasProvinceFilter && districts && districts.length > 0) {
    errors.push('nationwide_query_must_return_empty_districts');
  }
  if (provinces) {
    for (let i = 0; i < provinces.length; i += 1) {
      if (!isPlainObject(provinces[i])) errors.push(`province_${i}_must_be_object`);
    }
  }
  if (districts) {
    for (let i = 0; i < districts.length; i += 1) {
      if (!isPlainObject(districts[i])) errors.push(`district_${i}_must_be_object`);
    }
  }
  const { hygiene, pii } = applyExtendedHygieneAndPii(data, errors);
  return buildExtendedResult('get_place_location_facets', errors, {
    citationsValid,
    freshnessValid,
    hygiene,
    pii,
    provinceCount: provinces?.length ?? 0,
    districtCount: districts?.length ?? 0,
  });
}

function scoreItemRelationsResponse(data, options = {}) {
  const errors = [];
  if (!isPlainObject(data)) {
    return buildExtendedResult('get_item_relations', ['response_must_be_object'], {
      found: false,
      outgoingCount: 0,
      incomingCount: 0,
    });
  }
  let { citationsValid, freshnessValid } = checkExtendedEnvelope(
    data,
    'get_item_relations',
    options,
    errors,
    { recordEditTimestamp: true }
  );
  if (typeof data.found !== 'boolean') errors.push('found_must_be_boolean');
  if (!isNonEmptyString(data.slug)) errors.push('missing_slug');
  else if (
    isNonEmptyString(options.expectedSlug) &&
    data.slug.trim().toLowerCase() !== options.expectedSlug.trim().toLowerCase()
  ) {
    errors.push('slug_mismatch');
  }
  const outgoing = Array.isArray(data.outgoing_relations) ? data.outgoing_relations : null;
  const incoming = Array.isArray(data.incoming_relations) ? data.incoming_relations : null;
  const stats = Array.isArray(data.incoming_stats) ? data.incoming_stats : null;
  if (!outgoing) errors.push('outgoing_relations_must_be_array');
  if (!incoming) errors.push('incoming_relations_must_be_array');
  if (!stats) errors.push('incoming_stats_must_be_array');
  if (!isNonNegInt(data.outgoing_count)) errors.push('invalid_outgoing_count');
  if (!isNonNegInt(data.incoming_count)) errors.push('invalid_incoming_count');
  if (outgoing && data.outgoing_count !== outgoing.length) {
    errors.push('outgoing_count_mismatch');
  }
  if (incoming && data.incoming_count !== incoming.length) {
    errors.push('incoming_count_mismatch');
  }

  const validateParty = (party, label) => {
    if (!isPlainObject(party)) {
      errors.push(`${label}_must_be_object`);
      return;
    }
    if (!isCanonicalRateCitation(party.canonical_citation_url)) {
      citationsValid = false;
      errors.push(`${label}_missing_or_foreign_citation_url`);
    }
    for (const rKey of ['bayesian_rating_5', 'user_rating_5', 'expert_rating_5']) {
      if (!isValidStar5OrNull(party[rKey])) {
        errors.push(`${label}_${rKey}_out_of_5_star_scale`);
      }
    }
    if (
      party.authentic_review_count !== undefined &&
      !isNonNegInt(party.authentic_review_count)
    ) {
      errors.push(`${label}_invalid_authentic_review_count`);
    }
  };

  if (data.found === false) {
    if (data.item !== null) errors.push('not_found_item_must_be_null');
    if (outgoing && outgoing.length !== 0) errors.push('not_found_outgoing_must_be_empty');
    if (incoming && incoming.length !== 0) errors.push('not_found_incoming_must_be_empty');
  } else if (data.found === true) {
    validateParty(data.item, 'item');
    if (
      isPlainObject(data.item) &&
      isNonEmptyString(options.expectedSlug) &&
      String(data.item.slug ?? '').trim().toLowerCase() !==
        options.expectedSlug.trim().toLowerCase()
    ) {
      errors.push('item_entity_slug_mismatch');
    }
    if (outgoing) {
      for (let i = 0; i < outgoing.length; i += 1) {
        const rel = outgoing[i];
        if (!isPlainObject(rel)) {
          errors.push(`outgoing_${i}_must_be_object`);
          continue;
        }
        if (!isNonEmptyString(rel.relation_type)) {
          errors.push(`outgoing_${i}_missing_relation_type`);
        }
        validateParty(rel.target, `outgoing_${i}_target`);
      }
    }
    if (incoming) {
      for (let i = 0; i < incoming.length; i += 1) {
        const rel = incoming[i];
        if (!isPlainObject(rel)) {
          errors.push(`incoming_${i}_must_be_object`);
          continue;
        }
        if (!isNonEmptyString(rel.relation_type)) {
          errors.push(`incoming_${i}_missing_relation_type`);
        }
        validateParty(rel.source, `incoming_${i}_source`);
      }
    }
    if (stats) {
      for (let i = 0; i < stats.length; i += 1) {
        const stat = stats[i];
        if (!isPlainObject(stat)) {
          errors.push(`incoming_stat_${i}_must_be_object`);
          continue;
        }
        if (!isNonEmptyString(stat.relation_type)) {
          errors.push(`incoming_stat_${i}_missing_relation_type`);
        }
        for (const cKey of ['item_count', 'relation_count', 'total_authentic_reviews']) {
          if (!isNonNegInt(stat[cKey])) errors.push(`incoming_stat_${i}_invalid_${cKey}`);
        }
        for (const rKey of ['avg_user_rating_5', 'avg_expert_rating_5']) {
          if (!isValidStar5OrNull(stat[rKey])) {
            errors.push(`incoming_stat_${i}_${rKey}_out_of_5_star_scale`);
          }
        }
      }
    }
  }
  const { hygiene, pii } = applyExtendedHygieneAndPii(data, errors);
  return buildExtendedResult('get_item_relations', errors, {
    citationsValid,
    freshnessValid,
    hygiene,
    pii,
    found: data.found === true,
    outgoingCount: outgoing?.length ?? 0,
    incomingCount: incoming?.length ?? 0,
  });
}

function scoreBankTypeFacetsResponse(data, options = {}) {
  const errors = [];
  if (!isPlainObject(data)) {
    return buildExtendedResult('get_bank_type_facets', ['response_must_be_object'], {
      facetCount: 0,
      totalBanks: 0,
    });
  }
  const { citationsValid, freshnessValid } = checkExtendedEnvelope(
    data,
    'get_bank_type_facets',
    options,
    errors
  );
  if (data.category !== 'banks') errors.push('category_must_be_banks');
  const bankTypes = Array.isArray(data.bank_types) ? data.bank_types : null;
  if (!bankTypes) errors.push('bank_types_must_be_array');
  if (!isNonNegInt(data.facet_count)) errors.push('invalid_facet_count');
  if (!isNonNegInt(data.total_banks)) errors.push('invalid_total_banks');
  if (bankTypes) {
    if (data.facet_count !== bankTypes.length) errors.push('facet_count_mismatch');
    let sum = 0;
    for (let i = 0; i < bankTypes.length; i += 1) {
      const f = bankTypes[i];
      if (!isPlainObject(f)) {
        errors.push(`bank_type_${i}_must_be_object`);
        continue;
      }
      if (!isNonEmptyString(f.bank_type)) errors.push(`bank_type_${i}_missing_bank_type`);
      if (!isNonEmptyString(f.label_en)) errors.push(`bank_type_${i}_missing_label_en`);
      if (!isNonEmptyString(f.label_vi)) errors.push(`bank_type_${i}_missing_label_vi`);
      if (!isNonNegInt(f.bank_count)) errors.push(`bank_type_${i}_invalid_bank_count`);
      else sum += f.bank_count;
    }
    if (isNonNegInt(data.total_banks) && sum !== data.total_banks) {
      errors.push('total_banks_sum_mismatch');
    }
  }
  const { hygiene, pii } = applyExtendedHygieneAndPii(data, errors);
  return buildExtendedResult('get_bank_type_facets', errors, {
    citationsValid,
    freshnessValid,
    hygiene,
    pii,
    facetCount: bankTypes?.length ?? 0,
    totalBanks: isNonNegInt(data.total_banks) ? data.total_banks : 0,
  });
}

function scoreSearchVerifiedBusinessesResponse(data, options = {}) {
  const errors = [];
  if (!isPlainObject(data)) {
    return buildExtendedResult('search_verified_businesses', ['response_must_be_object'], {
      businessCount: 0,
    });
  }
  let { citationsValid, freshnessValid } = checkExtendedEnvelope(
    data,
    'search_verified_businesses',
    options,
    errors
  );
  const maxLimit = options.maxLimit ?? DEFAULT_EXTENDED_RESULT_LIMIT;
  if (!isPlainObject(data.filters)) {
    errors.push('missing_filters_object');
  } else if (!isNonNegInt(data.filters.limit) || data.filters.limit < 1 || data.filters.limit > MAX_EXTENDED_LIST_LIMIT) {
    errors.push('filters_invalid_limit');
  }
  if (!isNonNegInt(data.count)) errors.push('invalid_count');
  if (data.total !== null && !isNonNegInt(data.total)) errors.push('invalid_total');
  if (typeof data.total_is_exact !== 'boolean') errors.push('total_is_exact_must_be_boolean');
  if (typeof data.scan_truncated !== 'boolean') errors.push('scan_truncated_must_be_boolean');
  if (typeof data.has_more !== 'boolean') errors.push('has_more_must_be_boolean');

  const businesses = Array.isArray(data.businesses) ? data.businesses : null;
  if (!businesses) {
    errors.push('businesses_must_be_array');
  } else {
    if (data.count !== businesses.length) errors.push('count_mismatch');
    if (businesses.length > maxLimit) errors.push(`business_count_exceeds_limit_${maxLimit}`);
    if (businesses.length > MAX_EXTENDED_LIST_LIMIT) errors.push('business_count_exceeds_max_10');
    for (let i = 0; i < businesses.length; i += 1) {
      const biz = businesses[i];
      if (!isPlainObject(biz)) {
        errors.push(`business_${i}_must_be_object`);
        continue;
      }
      if (!isNonEmptyString(biz.slug)) errors.push(`business_${i}_missing_slug`);
      if (!isNonEmptyString(biz.name)) errors.push(`business_${i}_missing_name`);
      if (biz.verification_status !== 'verified') {
        errors.push(`business_${i}_not_verified`);
      }
      if (!Array.isArray(biz.business_roles)) {
        errors.push(`business_${i}_roles_must_be_array`);
      }
      if (!isNonNegInt(biz.approved_listing_count)) {
        errors.push(`business_${i}_invalid_approved_listing_count`);
      }
      if (!isCanonicalRateCitation(biz.canonical_citation_url)) {
        citationsValid = false;
        errors.push(`business_${i}_missing_or_foreign_citation_url`);
      }
      const bObs = checkRecordTimestamp(biz.observed_at, options);
      if (!bObs.valid) {
        freshnessValid = false;
        errors.push(`business_${i}_observed_at_${bObs.reason}`);
      }
    }
  }
  const { hygiene, pii } = applyExtendedHygieneAndPii(data, errors);
  return buildExtendedResult('search_verified_businesses', errors, {
    citationsValid,
    freshnessValid,
    hygiene,
    pii,
    businessCount: businesses?.length ?? 0,
  });
}

function scoreBusinessProfileResponse(data, options = {}) {
  const errors = [];
  if (!isPlainObject(data)) {
    return buildExtendedResult('get_business_profile', ['response_must_be_object'], {
      found: false,
    });
  }
  let { citationsValid, freshnessValid } = checkExtendedEnvelope(
    data,
    'get_business_profile',
    options,
    errors,
    { recordEditTimestamp: true }
  );
  if (typeof data.found !== 'boolean') errors.push('found_must_be_boolean');
  if (!isNonEmptyString(data.slug)) errors.push('missing_slug');
  else if (
    isNonEmptyString(options.expectedSlug) &&
    data.slug.trim().toLowerCase() !== options.expectedSlug.trim().toLowerCase()
  ) {
    errors.push('slug_mismatch');
  }
  if (!isNonNegInt(data.approved_listing_count)) errors.push('invalid_approved_listing_count');
  const listings = Array.isArray(data.approved_listings) ? data.approved_listings : null;
  if (!listings) errors.push('approved_listings_must_be_array');

  if (data.found === false) {
    if (data.business !== null) errors.push('not_found_business_must_be_null');
    if (data.aggregate_rating_5 !== null) errors.push('not_found_aggregate_rating_must_be_null');
    if (listings && listings.length !== 0) errors.push('not_found_listings_must_be_empty');
  } else if (data.found === true) {
    const biz = data.business;
    if (!isPlainObject(biz)) {
      errors.push('missing_business_object');
    } else {
      if (!isNonEmptyString(biz.slug)) errors.push('business_missing_slug');
      if (
        isNonEmptyString(options.expectedSlug) &&
        String(biz.slug ?? '').trim().toLowerCase() !==
          options.expectedSlug.trim().toLowerCase()
      ) {
        errors.push('business_entity_slug_mismatch');
      }
      if (!isNonEmptyString(biz.name)) errors.push('business_missing_name');
      if (biz.verification_status !== 'verified') errors.push('business_not_verified');
      if (typeof biz.domain_verified !== 'boolean') {
        errors.push('business_domain_verified_must_be_boolean');
      }
      if (!Array.isArray(biz.business_roles)) {
        errors.push('business_roles_must_be_array');
      }
      if (!isCanonicalRateCitation(biz.canonical_citation_url)) {
        citationsValid = false;
        errors.push('business_missing_or_foreign_citation_url');
      }
      const bObs = checkRecordTimestamp(biz.observed_at, options);
      if (!bObs.valid) {
        freshnessValid = false;
        errors.push(`business_observed_at_${bObs.reason}`);
      }
    }
    if (data.aggregate_rating_5 !== null && data.aggregate_rating_5 !== undefined) {
      if (!isPlainObject(data.aggregate_rating_5)) {
        errors.push('aggregate_rating_5_must_be_object_or_null');
      } else {
        if (!isValidStar5OrNull(data.aggregate_rating_5.rating_5)) {
          errors.push('aggregate_rating_out_of_5_star_scale');
        }
        if (!isNonNegInt(data.aggregate_rating_5.authentic_review_count)) {
          errors.push('aggregate_rating_invalid_review_count');
        }
      }
    }
    if (listings) {
      if (listings.length > MAX_EXTENDED_LIST_LIMIT) {
        errors.push('approved_listings_exceed_max_10');
      }
      if (data.approved_listings_returned !== listings.length) {
        errors.push('approved_listings_returned_mismatch');
      }
      for (let i = 0; i < listings.length; i += 1) {
        const entry = listings[i];
        if (!isPlainObject(entry)) {
          errors.push(`approved_listing_${i}_must_be_object`);
          continue;
        }
        if (!isCanonicalRateCitation(entry.canonical_citation_url)) {
          citationsValid = false;
          errors.push(`approved_listing_${i}_missing_or_foreign_citation_url`);
        }
        if (!isValidStar5OrNull(entry.buyer_rating_5)) {
          errors.push(`approved_listing_${i}_buyer_rating_out_of_5_star_scale`);
        }
        if (!isNonNegInt(entry.authentic_review_count)) {
          errors.push(`approved_listing_${i}_invalid_authentic_review_count`);
        }
      }
    }
  }
  const { hygiene, pii } = applyExtendedHygieneAndPii(data, errors, {
    hygieneExemptPaths: [['approved_listings', '*', 'title']],
  });
  return buildExtendedResult('get_business_profile', errors, {
    citationsValid,
    freshnessValid,
    hygiene,
    pii,
    found: data.found === true,
  });
}

function scoreReviewerProfileResponse(data, options = {}) {
  const errors = [];
  if (!isPlainObject(data)) {
    return buildExtendedResult('get_reviewer_profile', ['response_must_be_object'], {
      found: false,
    });
  }
  let { citationsValid, freshnessValid } = checkExtendedEnvelope(
    data,
    'get_reviewer_profile',
    options,
    errors
  );
  if (typeof data.found !== 'boolean') errors.push('found_must_be_boolean');
  if (!isNonEmptyString(data.slug)) errors.push('missing_slug');
  else if (
    isNonEmptyString(options.expectedSlug) &&
    data.slug.trim().toLowerCase() !== options.expectedSlug.trim().toLowerCase()
  ) {
    errors.push('slug_mismatch');
  }

  if (data.found === false) {
    if (data.reviewer !== null) errors.push('not_found_reviewer_must_be_null');
  } else if (data.found === true) {
    const rev = data.reviewer;
    if (!isPlainObject(rev)) {
      errors.push('missing_reviewer_object');
    } else {
      for (const sKey of ['slug', 'display_name', 'profile_kind', 'rank_tier']) {
        if (!isNonEmptyString(rev[sKey])) errors.push(`reviewer_missing_${sKey}`);
      }
      if (
        isNonEmptyString(options.expectedSlug) &&
        String(rev.slug ?? '').trim().toLowerCase() !==
          options.expectedSlug.trim().toLowerCase()
      ) {
        errors.push('reviewer_entity_slug_mismatch');
      }
      if (!isNonNegInt(rev.level) || rev.level < 1) errors.push('reviewer_invalid_level');
      if (!isNonNegInt(rev.trust_xp)) errors.push('reviewer_invalid_trust_xp');
      if (!isNonNegInt(rev.identity_level)) errors.push('reviewer_invalid_identity_level');
      if (!isCanonicalRateCitation(rev.canonical_citation_url)) {
        citationsValid = false;
        errors.push('reviewer_missing_or_foreign_citation_url');
      }
      if (!isPlainObject(rev.member_stats)) {
        errors.push('missing_member_stats_object');
      } else {
        for (const statKey of [
          'real_reviews',
          'verified_orders',
          'helpful_votes',
          'extension_prices',
        ]) {
          if (!isNonNegInt(rev.member_stats[statKey])) {
            errors.push(`member_stats_invalid_${statKey}`);
          }
        }
      }
      if (!Array.isArray(rev.unlocked_achievements)) {
        errors.push('unlocked_achievements_must_be_array');
      } else if (rev.unlocked_achievements.length > MAX_EXTENDED_ACHIEVEMENTS_LIMIT) {
        errors.push('unlocked_achievements_exceed_max_12');
      }
      if (!Array.isArray(rev.recent_reviews)) {
        errors.push('recent_reviews_must_be_array');
      } else {
        if (rev.recent_reviews.length > MAX_EXTENDED_LIST_LIMIT) {
          errors.push('recent_reviews_exceed_max_10');
        }
        for (let i = 0; i < rev.recent_reviews.length; i += 1) {
          const r = rev.recent_reviews[i];
          if (!isPlainObject(r)) {
            errors.push(`recent_review_${i}_must_be_object`);
            continue;
          }
          if (!isValidStar5OrNull(r.rating_5)) {
            errors.push(`recent_review_${i}_rating_out_of_5_star_scale`);
          }
          if (!isCanonicalRateCitation(r.canonical_citation_url)) {
            citationsValid = false;
            errors.push(`recent_review_${i}_missing_or_foreign_citation_url`);
          }
        }
      }
      if (!Array.isArray(rev.recent_expert_scores)) {
        errors.push('recent_expert_scores_must_be_array');
      } else {
        if (rev.recent_expert_scores.length > MAX_EXTENDED_LIST_LIMIT) {
          errors.push('recent_expert_scores_exceed_max_10');
        }
        for (let i = 0; i < rev.recent_expert_scores.length; i += 1) {
          const es = rev.recent_expert_scores[i];
          if (!isPlainObject(es)) {
            errors.push(`recent_expert_score_${i}_must_be_object`);
            continue;
          }
          if (!isValidStar5OrNull(es.expert_rating_5)) {
            errors.push(`recent_expert_score_${i}_rating_out_of_5_star_scale`);
          }
          if (!VALID_EXPERT_SCORE_ORIGINS.has(es.score_origin)) {
            errors.push(`recent_expert_score_${i}_invalid_score_origin`);
          }
          if (!isCanonicalRateCitation(es.canonical_citation_url)) {
            citationsValid = false;
            errors.push(`recent_expert_score_${i}_missing_or_foreign_citation_url`);
          }
        }
      }
    }
  }
  const { hygiene, pii } = applyExtendedHygieneAndPii(data, errors, {
    hygieneExemptPaths: [['reviewer', 'recent_reviews', '*', 'body_excerpt']],
  });
  return buildExtendedResult('get_reviewer_profile', errors, {
    citationsValid,
    freshnessValid,
    hygiene,
    pii,
    found: data.found === true,
  });
}

export function buildOfflineExtendedMcpToolsDryRunFixtures({
  category = DEFAULT_AI_TOOLS_CATEGORY,
  slug = DEFAULT_AI_TOOLS_SLUG,
  compareSlugs = DEFAULT_EXTENDED_COMPARE_SLUGS,
  merchantSlug = DEFAULT_EXTENDED_MERCHANT_SLUG,
  chainSlug = DEFAULT_EXTENDED_CHAIN_SLUG,
  placeCategory = DEFAULT_EXTENDED_PLACE_CATEGORY,
  relationSlug = DEFAULT_EXTENDED_RELATION_SLUG,
  businessQuery = DEFAULT_EXTENDED_BUSINESS_QUERY,
  businessSlug = DEFAULT_EXTENDED_BUSINESS_SLUG,
  reviewerSlug = DEFAULT_EXTENDED_REVIEWER_SLUG,
  observedAt = new Date().toISOString(),
} = {}) {
  const safeCategory = String(category || DEFAULT_AI_TOOLS_CATEGORY).trim().toLowerCase();
  const safeSlug = String(slug || DEFAULT_AI_TOOLS_SLUG).trim();
  const pair =
    Array.isArray(compareSlugs) && compareSlugs.length >= 2
      ? compareSlugs.slice(0, 4)
      : [...DEFAULT_EXTENDED_COMPARE_SLUGS];
  const safePlaceCat = String(placeCategory || DEFAULT_EXTENDED_PLACE_CATEGORY).trim().toLowerCase();
  const windowStartAt = new Date(Date.parse(observedAt) - 30 * 86_400_000).toISOString();

  return {
    compare_devices_by_use_case: {
      ok: true,
      tool: 'compare_devices_by_use_case',
      directory: 'tech',
      locked_category: safeCategory,
      persona: 'balanced',
      applied_weights_pct: { screen: 20, performance: 25, camera: 20, battery: 20, value: 15 },
      weights_fallback_applied: false,
      compared_criteria: ['screen', 'performance', 'camera', 'battery', 'value'],
      category_criteria_keys: ['display', 'performance', 'camera', 'battery', 'value'],
      recommended_slug_for_use_case: pair[0],
      deduplicated_slugs: [],
      excluded_cross_category_slugs: [],
      not_found_slugs: [],
      canonical_citation_url: `https://rate.vn/compare?cat=${safeCategory}&slugs=${pair.map(encodeURIComponent).join(',')}`,
      observed_at: observedAt,
      freshness_source: 'cache_snapshot',
      devices: pair.map((devSlug, idx) => ({
        slug: devSlug,
        name: idx === 0 ? 'iPhone 16 Pro Max 256GB' : 'Samsung Galaxy S25 Ultra 256GB',
        display_name: idx === 0 ? 'iPhone 16 Pro Max 256GB' : 'Samsung Galaxy S25 Ultra 256GB',
        brand: idx === 0 ? 'Apple' : 'Samsung',
        category: safeCategory,
        currency: 'VND',
        verified_min_price_vnd: idx === 0 ? 28_990_000 : 27_490_000,
        verified_max_price_vnd: idx === 0 ? 32_990_000 : 31_990_000,
        in_stock_offer_count: 6,
        excluded_unavailable_offer_count: 1,
        excluded_bait_offer_count: 0,
        sale_state: 'on_sale',
        bayesian_rating_5: idx === 0 ? 4.6 : 4.5,
        expert_rating_10: idx === 0 ? 9.0 : 8.8,
        expert_score_origin: 'external_expert',
        criteria_scores_5: { screen: 4.7, performance: 4.8, camera: 4.6, battery: 4.5, value: 4.1 },
        category_criteria_scores_5: { display: 4.7, performance: 4.8, camera: 4.6, battery: 4.5, value: 4.1 },
        use_case_score_5: idx === 0 ? 4.56 : 4.48,
        use_case_score_10: idx === 0 ? 9.1 : 9.0,
        authentic_review_count: 42,
        filtered_noise_review_count: 3,
        key_specs: { ram: '8GB', storage: '256GB' },
        specifications: {},
        deal_radar: null,
        canonical_citation_url: `https://rate.vn/${safeCategory}/${devSlug}`,
        observed_at: observedAt,
        price_observed_at: observedAt,
        freshness_source: 'offer_verification',
      })),
    },
    calculate_effective_price: {
      ok: true,
      tool: 'calculate_effective_price',
      is_reference_estimate: true,
      canonical_citation_url: `https://rate.vn/${safeCategory}/${safeSlug}`,
      observed_at: observedAt,
      price_observed_at: observedAt,
      freshness_source: 'offer_verification',
      product: {
        slug: safeSlug,
        name: 'iPhone 16 Pro Max 256GB',
        display_name: 'iPhone 16 Pro Max 256GB',
        brand: 'Apple',
        category: safeCategory,
        canonical_citation_url: `https://rate.vn/${safeCategory}/${safeSlug}`,
        observed_at: observedAt,
      },
      inputs: {
        discount_mode: 'fixed',
        discount_amount_vnd: 500_000,
        discount_percent: 0,
        discount_max_cap_vnd: null,
        trade_in_enabled: false,
        old_device_resale_benchmark_vnd: 0,
        trade_in_condition_tier: 'grade_1_mint',
        trade_in_bonus_vnd: 0,
        installment_term: 'cash',
        installment_fee_percent: 0,
      },
      base_price_source: 'plausible_offer',
      excluded_unavailable_offer_count: 1,
      excluded_bait_offer_count: 0,
      best_plausible_offer: {
        id: 'off-1',
        platform: 'cellphones',
        title: 'iPhone 16 Pro Max 256GB VN/A',
        price_current_vnd: 28_990_000,
        origin: 'official_vna',
        seller_channel: 'authorized_chain',
        trust_score: 92,
        merchant: {
          id: 'm-cellphones',
          name: 'CellphoneS',
          is_official_mall: true,
          risk_score: 8,
          dosafe_risk_score: 8,
          pricing_risk_score: 5,
          pricing_risk: null,
          review_risk_score: 10,
        },
        offer_url: 'https://cellphones.com.vn/iphone-16-pro-max.html',
        canonical_citation_url: `https://rate.vn/${safeCategory}/${safeSlug}#offers-table`,
        observed_at: observedAt,
        price_observed_at: observedAt,
      },
      best_official_vna_offer: {
        id: 'off-1',
        platform: 'cellphones',
        title: 'iPhone 16 Pro Max 256GB VN/A',
        price_current_vnd: 28_990_000,
        origin: 'official_vna',
        seller_channel: 'authorized_chain',
        trust_score: 92,
        merchant: {
          id: 'm-cellphones',
          name: 'CellphoneS',
          is_official_mall: true,
          risk_score: 8,
          dosafe_risk_score: 8,
          pricing_risk_score: 5,
          pricing_risk: null,
          review_risk_score: 10,
        },
        offer_url: 'https://cellphones.com.vn/iphone-16-pro-max.html',
        canonical_citation_url: `https://rate.vn/${safeCategory}/${safeSlug}#offers-table`,
        observed_at: observedAt,
        price_observed_at: observedAt,
      },
      best_plausible_effective_price: {
        base_price_vnd: 28_990_000,
        discount_mode: 'fixed',
        discount_percent_applied: 0,
        discount_cap_applied_vnd: null,
        voucher_savings_vnd: 500_000,
        price_after_voucher_vnd: 28_490_000,
        trade_in_enabled: false,
        trade_in_condition_tier: 'grade_1_mint',
        trade_in_condition_pct: 100,
        old_device_benchmark_vnd: 0,
        condition_adjusted_trade_in_vnd: 0,
        trade_in_bonus_vnd: 0,
        store_trade_in_credit_vnd: 0,
        self_resale_comparison_delta_vnd: 0,
        net_cash_payable_vnd: 28_490_000,
        self_resale_net_payable_vnd: 28_490_000,
        installment_term: 'cash',
        installment_months: 0,
        installment_fee_percent: 0,
        conversion_fee_vnd: 0,
        total_paid_vnd: 28_490_000,
        monthly_payment_vnd: 0,
        total_diff_vs_cash_vnd: 0,
      },
      best_official_vna_effective_price: {
        base_price_vnd: 28_990_000,
        discount_mode: 'fixed',
        discount_percent_applied: 0,
        discount_cap_applied_vnd: null,
        voucher_savings_vnd: 500_000,
        price_after_voucher_vnd: 28_490_000,
        trade_in_enabled: false,
        trade_in_condition_tier: 'grade_1_mint',
        trade_in_condition_pct: 100,
        old_device_benchmark_vnd: 0,
        condition_adjusted_trade_in_vnd: 0,
        trade_in_bonus_vnd: 0,
        store_trade_in_credit_vnd: 0,
        self_resale_comparison_delta_vnd: 0,
        net_cash_payable_vnd: 28_490_000,
        self_resale_net_payable_vnd: 28_490_000,
        installment_term: 'cash',
        installment_months: 0,
        installment_fee_percent: 0,
        conversion_fee_vnd: 0,
        total_paid_vnd: 28_490_000,
        monthly_payment_vnd: 0,
        total_diff_vs_cash_vnd: 0,
      },
      vna_vs_cheapest_base_delta_vnd: 0,
      vna_vs_cheapest_effective_delta_vnd: 0,
    },
    get_merchant_trust_profile: {
      ok: true,
      tool: 'get_merchant_trust_profile',
      found: true,
      query: { id: null, slug: merchantSlug },
      merchant: {
        id: 'm-cellphones',
        slug: merchantSlug,
        name: 'CellphoneS Official',
        platform: 'cellphones',
        is_official: true,
        location: 'Ho Chi Minh City',
        store_url: 'https://cellphones.com.vn',
        logo_url: null,
        store_rating_5: 4.8,
        store_rating_display: '★ 4.8/5',
        follower_count: 120_000,
        product_count: 1250,
        dosafe_risk_score: 6,
        pricing_risk_score: 4,
        pricing_risk: null,
        bait_price_warning: false,
        community_bait_reporters_90d: 0,
        review_risk_score: null,
        risk_score: 6,
        trust_score: 94,
        canonical_citation_url: 'https://rate.vn/merchants/m-cellphones',
        observed_at: observedAt,
      },
      listing_count: 1,
      listings_returned: 1,
      listings: [
        {
          id: 'lst-1',
          title: 'iPhone 16 Pro Max 256GB VN/A',
          display_name: 'iPhone 16 Pro Max 256GB',
          master_slug: safeSlug,
          category: safeCategory,
          price_current: 28_990_000,
          currency: 'VND',
          rating_5: 4.7,
          rating_display: '★ 4.7/5',
          rating_count: 35,
          discount_verdict: 'genuine_discount',
          listing_url: 'https://cellphones.com.vn/iphone-16-pro-max.html',
          canonical_citation_url: `https://rate.vn/${safeCategory}/${safeSlug}`,
        },
      ],
      canonical_citation_url: 'https://rate.vn/merchants/m-cellphones',
      observed_at: observedAt,
    },
    get_category_leaderboard: {
      ok: true,
      tool: 'get_category_leaderboard',
      category: safeCategory,
      criterion: DEFAULT_EXTENDED_LEADERBOARD_CRITERION,
      price_segment: 'all',
      brand: null,
      query: null,
      locale: 'vi',
      total_ranked: 12,
      returned_count: 1,
      items: [
        {
          rank: 1,
          slug: safeSlug,
          name: 'iPhone 16 Pro Max 256GB',
          display_name: 'iPhone 16 Pro Max 256GB',
          brand: 'Apple',
          category: safeCategory,
          combined_rating_5: 4.6,
          combined_rating_display: '★ 4.6/5',
          buyer_rating_5: 4.7,
          buyer_rating_display: '★ 4.7/5',
          expert_rating_5: 4.5,
          expert_rating_display: '★ 4.5/5',
          expert_score_origin: 'external_expert',
          expert_rating_label: 'Diem chuyen gia',
          active_criterion_rating_5: 4.6,
          active_criterion_rating_display: '★ 4.6/5',
          authentic_review_count: 42,
          filtered_noise_review_count: 3,
          currency: 'VND',
          min_price: 28_990_000,
          min_price_vnd: 28_990_000,
          merchant_count: 8,
          canonical_citation_url: `https://rate.vn/${safeCategory}/${safeSlug}`,
        },
      ],
      canonical_citation_url: `https://rate.vn/leaderboard?cat=${safeCategory}`,
      observed_at: observedAt,
    },
    get_price_history_summary: {
      ok: true,
      tool: 'get_price_history_summary',
      canonical_citation_url: `https://rate.vn/${safeCategory}/${safeSlug}`,
      observed_at: observedAt,
      price_observed_at: observedAt,
      freshness_source: 'offer_verification',
      product: {
        slug: safeSlug,
        name: 'iPhone 16 Pro Max 256GB',
        display_name: 'iPhone 16 Pro Max 256GB',
        brand: 'Apple',
        category: safeCategory,
        buyer_rating_5: 4.7,
        buyer_rating_display: '★ 4.7/5',
        expert_rating_5: 4.5,
        expert_rating_display: '★ 4.5/5',
        expert_score_origin: 'external_expert',
        authentic_review_count: 42,
        canonical_citation_url: `https://rate.vn/${safeCategory}/${safeSlug}`,
      },
      price_summary: {
        window_days: DEFAULT_EXTENDED_PRICE_HISTORY_DAYS,
        currency: 'VND',
        current_lowest_price: 28_990_000,
        min_price: 28_490_000,
        median_price: 30_990_000,
        max_price: 32_990_000,
        lowest_ever_price: 27_990_000,
        highest_ever_price: 34_990_000,
        current_lowest_price_vnd: 28_990_000,
        min_price_vnd: 28_490_000,
        median_price_vnd: 30_990_000,
        max_price_vnd: 32_990_000,
        current_price_percentile: 22.5,
        price_signal: 'good_price',
        store_count: 8,
        platform_count: 5,
        active_offer_count: 14,
        history_point_count: 48,
        sample_count: 48,
        window_truncated: false,
        lowest_ever_price_vnd: 27_990_000,
        lowest_ever_date: windowStartAt,
        highest_ever_price_vnd: 34_990_000,
        excluded_unavailable_offer_count: 2,
        excluded_bait_offer_count: 0,
        window_start_at: windowStartAt,
        window_end_at: observedAt,
        price_observed_at: observedAt,
        observed_at: observedAt,
      },
    },
    get_item_review_highlights: {
      ok: true,
      tool: 'get_item_review_highlights',
      canonical_citation_url: `https://rate.vn/${safeCategory}/${safeSlug}`,
      observed_at: observedAt,
      freshness_source: 'reviews',
      item: {
        slug: safeSlug,
        name: 'iPhone 16 Pro Max 256GB',
        display_name: 'iPhone 16 Pro Max 256GB',
        brand: 'Apple',
        category: safeCategory,
        buyer_rating_5: 4.7,
        buyer_rating_display: '★ 4.7/5',
        expert_rating_5: 4.5,
        expert_rating_display: '★ 4.5/5',
        expert_score_origin: 'external_expert',
        authentic_review_count: 42,
        canonical_citation_url: `https://rate.vn/${safeCategory}/${safeSlug}`,
      },
      clustered_points: {
        source: 'product_points',
        method: 'ai',
        backing_review_count: 42,
        available_criteria: ['battery', 'camera'],
        updated_at: observedAt,
        pros: [
          {
            id: 'pro_1',
            label: 'Thoi luong pin tot suot ngay dai',
            criterion_key: 'battery',
            reviewer_count: 18,
            support_weight: 0.9,
            has_expert: true,
            method: 'ai',
            canonical_citation_url: `https://rate.vn/${safeCategory}/${safeSlug}#jreviews-section`,
          },
        ],
        cons: [
          {
            id: 'con_1',
            label: 'Kich thuoc hoi lon khi cam mot tay',
            criterion_key: null,
            reviewer_count: 6,
            support_weight: 0.4,
            has_expert: false,
            method: 'ai',
            canonical_citation_url: `https://rate.vn/${safeCategory}/${safeSlug}#jreviews-section`,
          },
        ],
        canonical_citation_url: `https://rate.vn/${safeCategory}/${safeSlug}#jreviews-section`,
      },
      trust_summary: {
        trust_model: 'review_trust_v2_6_axis',
        authenticity_threshold: 0.7,
        total_analyzed: 45,
        authentic_pct: 93.3,
        suspicious_pct: 4.4,
        fake_pct: 2.3,
        ai_summary: 'Da so nguoi mua xac nhan pin ben va camera on dinh.',
      },
      review_highlights: {
        selection_tier: 'high_trust_verified',
        eligible_verified_count: 30,
        high_trust_verified_count: 24,
        returned_count: 1,
        max_limit: 5,
        items: [
          {
            id: 'rev-1',
            reviewer_type: 'user',
            origin: 'community',
            rating_5: 4.8,
            rating_display: '★ 4.8/5',
            authenticity_score: 0.94,
            verified: true,
            verdict: 'authentic',
            trust_tier: 'high',
            helpful_upvotes: 11,
            excerpt: 'Pin dung ca ngay van con hon 30%, man hinh sang ro.',
            writer_pros: ['Pin ben'],
            writer_cons: ['Hoi nang'],
            variation: '256GB',
            created_at: observedAt,
            canonical_citation_url: `https://rate.vn/${safeCategory}/${safeSlug}#jreviews-section`,
          },
        ],
        canonical_citation_url: `https://rate.vn/${safeCategory}/${safeSlug}#jreviews-section`,
      },
    },
    get_chain_branches: {
      ok: true,
      tool: 'get_chain_branches',
      found: true,
      slug: chainSlug,
      chain: {
        id: 'ch-highlands',
        slug: chainSlug,
        name: 'Highlands Coffee',
        display_name: 'Highlands Coffee',
        category: 'chains',
        canonical_citation_url: `https://rate.vn/chains/${chainSlug}`,
      },
      branches: [
        {
          item_id: 'br-1',
          slug: `${chainSlug}-landmark-81`,
          name: 'Highlands Coffee Landmark 81',
          display_name: 'Highlands Coffee Landmark 81',
          category: safePlaceCat,
          address: '720A Dien Bien Phu, Binh Thanh, Ho Chi Minh City',
          province_code: 'ho-chi-minh',
          district_code: 'binh-thanh',
          bayesian_rating_5: 4.4,
          user_rating_5: 4.4,
          expert_rating_5: null,
          expert_score_origin: null,
          expert_source_count: 0,
          authentic_review_count: 19,
          price_min: 39_000,
          price_max: 75_000,
          price_tier: 'mid',
          price_unit: 'VND',
          opening_hours: '07:00-22:00',
          phone: '1900 1755',
          star_rating: null,
          canonical_citation_url: `https://rate.vn/${safePlaceCat}/${chainSlug}-landmark-81`,
        },
      ],
      facets: {
        provinces: [{ code: 'ho-chi-minh', count: 1 }],
        districts: [{ code: 'binh-thanh', count: 1 }],
      },
      pagination: {
        total: 1,
        filtered_total: 1,
        limit: 5,
        offset: 0,
        returned_count: 1,
        has_more: false,
      },
      filters: {
        province: null,
        district: null,
        sort: 'rating_desc',
      },
      canonical_citation_url: `https://rate.vn/chains/${chainSlug}`,
      observed_at: observedAt,
    },
    get_place_location_facets: {
      ok: true,
      tool: 'get_place_location_facets',
      category: safePlaceCat,
      province: null,
      provinces: [
        { code: 'ho-chi-minh', label: 'Ho Chi Minh City', count: 42 },
        { code: 'ha-noi', label: 'Ha Noi', count: 28 },
      ],
      districts: [],
      province_count: 2,
      district_count: 0,
      canonical_citation_url: `https://rate.vn/${safePlaceCat}`,
      observed_at: observedAt,
    },
    get_item_relations: {
      ok: true,
      tool: 'get_item_relations',
      found: true,
      slug: relationSlug,
      item: {
        id: 'it-highlands',
        slug: relationSlug,
        name: 'Highlands Coffee',
        display_name: 'Highlands Coffee',
        brand: 'Highlands',
        category: 'chains',
        category_name: 'Chains',
        entity_type: 'organization',
        bayesian_rating_5: 4.3,
        user_rating_5: 4.3,
        expert_rating_5: null,
        expert_score_origin: null,
        authentic_review_count: 19,
        canonical_citation_url: `https://rate.vn/chains/${relationSlug}`,
      },
      outgoing_relations: [],
      incoming_relations: [
        {
          id: 'rel-1',
          relation_type: 'branch_of',
          relation_label: 'Branch',
          relation_label_en: 'Branch',
          relation_label_vi: 'Chi nhanh',
          role_label: null,
          phase_or_scope: null,
          is_primary: true,
          confidence: 0.99,
          source_url: null,
          source: {
            id: 'br-1',
            slug: `${relationSlug}-landmark-81`,
            name: 'Highlands Coffee Landmark 81',
            display_name: 'Highlands Coffee Landmark 81',
            brand: 'Highlands',
            category: safePlaceCat,
            category_name: 'Cafes',
            entity_type: 'place',
            bayesian_rating_5: 4.4,
            user_rating_5: 4.4,
            expert_rating_5: null,
            expert_score_origin: null,
            authentic_review_count: 19,
            canonical_citation_url: `https://rate.vn/${safePlaceCat}/${relationSlug}-landmark-81`,
            min_price: 39_000,
            max_price: 75_000,
          },
        },
      ],
      incoming_stats: [
        {
          relation_type: 'branch_of',
          relation_label: 'Branches',
          relation_label_en: 'Branches',
          relation_label_vi: 'Chi nhanh',
          item_count: 1,
          relation_count: 1,
          avg_user_rating_5: 4.4,
          avg_expert_rating_5: null,
          total_authentic_reviews: 19,
        },
      ],
      outgoing_count: 0,
      incoming_count: 1,
      canonical_citation_url: `https://rate.vn/chains/${relationSlug}`,
      observed_at: observedAt,
    },
    get_bank_type_facets: {
      ok: true,
      tool: 'get_bank_type_facets',
      category: 'banks',
      bank_types: [
        { bank_type: 'state_owned', bank_count: 4, label_en: 'State-owned', label_vi: 'Ngan hang nha nuoc' },
        { bank_type: 'joint_stock', bank_count: 28, label_en: 'Joint-stock', label_vi: 'Co phan' },
      ],
      facet_count: 2,
      total_banks: 32,
      canonical_citation_url: 'https://rate.vn/banks',
      observed_at: observedAt,
    },
    search_verified_businesses: {
      ok: true,
      tool: 'search_verified_businesses',
      filters: { query: businessQuery, role: null, country: null, limit: 5 },
      count: 1,
      total: 1,
      total_is_exact: true,
      scan_truncated: false,
      has_more: false,
      businesses: [
        {
          id: 'biz-fpt',
          slug: businessSlug,
          name: 'FPT Retail',
          legal_name: 'FPT Digital Retail JSC',
          primary_type: 'seller',
          business_roles: ['seller', 'distributor'],
          country_code: 'VN',
          website_url: 'https://fptshop.com.vn',
          primary_domain: 'fptshop.com.vn',
          verification_status: 'verified',
          domain_verified: true,
          domain_verified_at: observedAt,
          verified_at: observedAt,
          approved_listing_count: 12,
          canonical_citation_url: `https://rate.vn/businesses/${businessSlug}`,
          observed_at: observedAt,
        },
      ],
      canonical_citation_url: 'https://rate.vn/businesses',
      observed_at: observedAt,
    },
    get_business_profile: {
      ok: true,
      tool: 'get_business_profile',
      found: true,
      slug: businessSlug,
      business: {
        id: 'biz-fpt',
        slug: businessSlug,
        name: 'FPT Retail',
        legal_name: 'FPT Digital Retail JSC',
        primary_type: 'seller',
        business_roles: ['seller', 'distributor'],
        country_code: 'VN',
        website_url: 'https://fptshop.com.vn',
        primary_domain: 'fptshop.com.vn',
        verification_status: 'verified',
        domain_verified: true,
        domain_verified_at: observedAt,
        verified_at: observedAt,
        approved_listing_count: 1,
        description: 'Authorized Vietnamese consumer electronics retailer.',
        logo_url: null,
        additional_domains: [],
        canonical_citation_url: `https://rate.vn/businesses/${businessSlug}`,
        observed_at: observedAt,
      },
      aggregate_rating_5: {
        rating_5: 4.5,
        rating_display: '★ 4.5/5',
        authentic_review_count: 35,
      },
      approved_listing_count: 1,
      approved_listings_returned: 1,
      approved_listings: [
        {
          id: 'al-1',
          item_id: 'it-1',
          slug: safeSlug,
          title: 'iPhone 16 Pro Max 256GB',
          category: safeCategory,
          entity_type: 'product',
          listing_kind: 'retail_offer',
          relationship_role: 'seller',
          buyer_rating_5: 4.5,
          buyer_rating_display: '★ 4.5/5',
          authentic_review_count: 35,
          min_price_vnd: 29_490_000,
          province: 'ho-chi-minh',
          canonical_citation_url: `https://rate.vn/${safeCategory}/${safeSlug}`,
        },
      ],
      canonical_citation_url: `https://rate.vn/businesses/${businessSlug}`,
      observed_at: observedAt,
    },
    get_reviewer_profile: {
      ok: true,
      tool: 'get_reviewer_profile',
      found: true,
      slug: reviewerSlug,
      reviewer: {
        slug: reviewerSlug,
        display_name: 'DXOMARK',
        bio: 'Independent camera, display, audio, and battery lab benchmarks.',
        profile_kind: 'expert_source',
        rank_tier: 'lab',
        level: 5,
        trust_xp: 2400,
        identity_level: 3,
        identity_level_key: 'verified_org',
        review_weight_verified: 1.5,
        review_weight_standard: 1.0,
        created_at: windowStartAt,
        member_stats: {
          real_reviews: 0,
          verified_orders: 0,
          helpful_votes: 120,
          extension_prices: 0,
        },
        expert_source: {
          slug: reviewerSlug,
          name: 'DXOMARK',
          domain: 'dxomark.com',
          source_kind: 'lab',
          is_automated_benchmark: false,
          citation_count: 48,
          lab_weight_multiplier: 1.3,
          category_count: 4,
        },
        unlocked_achievements: [
          {
            code: 'verified_lab',
            title: 'Verified Lab',
            xp_bonus: 500,
            unlocked_at: windowStartAt,
          },
        ],
        recent_reviews: [],
        recent_expert_scores: [
          {
            id: 'es-1',
            target_title: 'iPhone 16 Pro Max 256GB',
            expert_rating_5: 4.5,
            expert_rating_display: '★ 4.5/5',
            score_origin: 'external_expert',
            source_domain: 'dxomark.com',
            source_url: 'https://www.dxomark.com',
            tested_variant_note: '256GB VN/A',
            published_at: windowStartAt,
            canonical_citation_url: `https://rate.vn/${safeCategory}/${safeSlug}`,
          },
        ],
        canonical_citation_url: `https://rate.vn/reviewers/${reviewerSlug}`,
      },
      canonical_citation_url: `https://rate.vn/reviewers/${reviewerSlug}`,
      observed_at: observedAt,
    },
  };
}

/**
 * Probes the remaining 13 read-only MCP tools (6 core shopping/trust +
 * 7 directory/facets/relations) to bring total coverage from 8/21 to 21/21.
 * Supports offline `dryRun: true` (zero network calls) and live Streamable HTTP
 * JSON-RPC execution via `RateMcpProbeClient`.
 */
export async function runExtendedMcpToolsProbe({
  client = null,
  mcpUrl = DEFAULT_MCP_URL,
  delayMs = 1150,
  fetchImpl = globalThis.fetch,
  dryRun = false,
  category = DEFAULT_AI_TOOLS_CATEGORY,
  slug = DEFAULT_AI_TOOLS_SLUG,
  compareSlugs = DEFAULT_EXTENDED_COMPARE_SLUGS,
  merchantSlug = DEFAULT_EXTENDED_MERCHANT_SLUG,
  chainSlug = DEFAULT_EXTENDED_CHAIN_SLUG,
  placeCategory = DEFAULT_EXTENDED_PLACE_CATEGORY,
  relationSlug = DEFAULT_EXTENDED_RELATION_SLUG,
  businessQuery = DEFAULT_EXTENDED_BUSINESS_QUERY,
  businessSlug = DEFAULT_EXTENDED_BUSINESS_SLUG,
  reviewerSlug = DEFAULT_EXTENDED_REVIEWER_SLUG,
  maxFreshnessHours = DEFAULT_MAX_FRESHNESS_HOURS,
  allowRpcErrors = false,
  evaluatedAt = null,
  initializeIfNeeded = true,
} = {}) {
  const startedAt = new Date().toISOString();
  const explicitEvaluatedAt = evaluatedAt;
  const fixtureTimestamp = explicitEvaluatedAt ?? startedAt;
  const resolveEvalNow = () => explicitEvaluatedAt ?? new Date().toISOString();
  const rawCategory = String(category || DEFAULT_AI_TOOLS_CATEGORY).trim();
  const safeCategory = rawCategory.toLowerCase();
  const safePlaceCat = String(placeCategory || DEFAULT_EXTENDED_PLACE_CATEGORY).trim().toLowerCase();
  const safeCompareSlugs =
    Array.isArray(compareSlugs) && compareSlugs.length >= 2
      ? compareSlugs.slice(0, 4)
      : [...DEFAULT_EXTENDED_COMPARE_SLUGS];

  let fixtures = null;
  let activeClient = client;

  if (dryRun) {
    fixtures = buildOfflineExtendedMcpToolsDryRunFixtures({
      category: safeCategory,
      slug,
      compareSlugs: safeCompareSlugs,
      merchantSlug,
      chainSlug,
      placeCategory: safePlaceCat,
      relationSlug,
      businessQuery,
      businessSlug,
      reviewerSlug,
      observedAt: fixtureTimestamp,
    });
  } else {
    if (!activeClient) {
      activeClient = new RateMcpProbeClient({ mcpUrl, delayMs, fetchImpl });
    }
    if (initializeIfNeeded) {
      const initRes = await activeClient.rpc('initialize', {
        protocolVersion: MCP_PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: {
          name: 'rate-ai-shopping-accuracy-benchmark',
          version: '1.0.0',
        },
      });
      if (initRes.httpStatus !== 200 || initRes.rpcError || !initRes.result) {
        const { message } = summarizeProbeToolError('initialize', {
          httpStatus: initRes.httpStatus,
          rpcError: initRes.rpcError,
          data: null,
        });
        throw new Error(message);
      }
    }
  }

  const invokeTool = async (name, args) => {
    if (dryRun) {
      return {
        httpStatus: 200,
        latencyMs: 0,
        isError: false,
        rpcError: null,
        data: fixtures[name],
      };
    }
    const res = await activeClient.callTool(name, args);
    if ((res.httpStatus !== 200 || res.isError) && !allowRpcErrors) {
      const { message, pii } = summarizeProbeToolError(name, res);
      const err = new Error(message);
      err.httpStatus = res.httpStatus ?? null;
      err.latencyMs =
        typeof res.latencyMs === 'number' && Number.isFinite(res.latencyMs)
          ? res.latencyMs
          : 0;
      err.pii = pii;
      throw err;
    }
    return res;
  };

  const runCheck = async (name, runner, isNoDataFn) => {
    try {
      const { httpStatus, latencyMs, scored } = await runner();
      const status = !scored.pass
        ? 'fail'
        : isNoDataFn(scored)
          ? 'no_data'
          : 'pass';
      return {
        httpStatus,
        latencyMs,
        status,
        scored: sanitizeScoredErrors(scored),
      };
    } catch (err) {
      const rawMsg = err instanceof Error ? err.message : String(err);
      const msg = redactAndBoundErrorText(rawMsg, MAX_PROBE_ERROR_DETAIL_LENGTH);
      const httpStatus =
        err && typeof err === 'object' && typeof err.httpStatus === 'number'
          ? err.httpStatus
          : null;
      const latencyMs =
        err &&
        typeof err === 'object' &&
        typeof err.latencyMs === 'number' &&
        Number.isFinite(err.latencyMs)
          ? err.latencyMs
          : 0;
      const pii =
        err &&
        typeof err === 'object' &&
        err.pii &&
        typeof err.pii.piiFree === 'boolean' &&
        Array.isArray(err.pii.findings)
          ? err.pii
          : checkRawErrorPii(rawMsg);
      const errors = [`probe_error:${msg}`];
      if (!pii.piiFree) {
        errors.push(`pii_detected:${pii.findings.join(',')}`);
      }
      return {
        httpStatus,
        latencyMs,
        status: 'fail',
        scored: buildExtendedResult(name, errors, { pii }),
      };
    }
  };

  const baseEvalOpts = () => ({
    maxFreshnessHours,
    evaluatedAt: resolveEvalNow(),
  });

  const tools = {
    compare_devices_by_use_case: await runCheck(
      'compare_devices_by_use_case',
      async () => {
        const res = await invokeTool('compare_devices_by_use_case', {
          slugs: safeCompareSlugs,
          persona: 'balanced',
          locale: 'vi',
        });
        return {
          httpStatus: res.httpStatus,
          latencyMs: res.latencyMs,
          scored: scoreCompareDevicesResponse(res.data, {
            ...baseEvalOpts(),
            expectedPersona: 'balanced',
            expectedSlugs: safeCompareSlugs,
          }),
        };
      },
      // Contract: compare_devices_by_use_case returns ok: false, isError: true
      // when fewer than 2 slugs resolve, so ok: true with < 2 devices is a fail.
      () => false
    ),
    calculate_effective_price: await runCheck(
      'calculate_effective_price',
      async () => {
        const res = await invokeTool('calculate_effective_price', {
          slug,
          discountMode: 'fixed',
          discountAmountVnd: 500_000,
          locale: 'vi',
        });
        return {
          httpStatus: res.httpStatus,
          latencyMs: res.latencyMs,
          scored: scoreEffectivePriceResponse(res.data, {
            ...baseEvalOpts(),
            expectedSlug: slug,
            expectedInputs: {
              discount_mode: 'fixed',
              discount_amount_vnd: 500_000,
              trade_in_enabled: false,
              installment_term: 'cash',
            },
          }),
        };
      },
      (scored) => scored.hasPlausibleOffer === false
    ),
    get_merchant_trust_profile: await runCheck(
      'get_merchant_trust_profile',
      async () => {
        const res = await invokeTool('get_merchant_trust_profile', {
          slug: merchantSlug,
          locale: 'vi',
        });
        return {
          httpStatus: res.httpStatus,
          latencyMs: res.latencyMs,
          scored: scoreMerchantTrustProfileResponse(res.data, {
            ...baseEvalOpts(),
            expectedSlug: merchantSlug,
          }),
        };
      },
      (scored) => scored.found === false
    ),
    get_category_leaderboard: await runCheck(
      'get_category_leaderboard',
      async () => {
        const res = await invokeTool('get_category_leaderboard', {
          category: safeCategory,
          criterion: DEFAULT_EXTENDED_LEADERBOARD_CRITERION,
          limit: DEFAULT_EXTENDED_RESULT_LIMIT,
          locale: 'vi',
        });
        return {
          httpStatus: res.httpStatus,
          latencyMs: res.latencyMs,
          scored: scoreCategoryLeaderboardResponse(res.data, {
            ...baseEvalOpts(),
            expectedCategory: safeCategory,
            expectedCriterion: DEFAULT_EXTENDED_LEADERBOARD_CRITERION,
            maxLimit: DEFAULT_EXTENDED_RESULT_LIMIT,
          }),
        };
      },
      (scored) => scored.itemCount === 0
    ),
    get_price_history_summary: await runCheck(
      'get_price_history_summary',
      async () => {
        const res = await invokeTool('get_price_history_summary', {
          slug,
          days: DEFAULT_EXTENDED_PRICE_HISTORY_DAYS,
          locale: 'vi',
        });
        return {
          httpStatus: res.httpStatus,
          latencyMs: res.latencyMs,
          scored: scorePriceHistorySummaryResponse(res.data, {
            ...baseEvalOpts(),
            expectedSlug: slug,
            expectedDays: DEFAULT_EXTENDED_PRICE_HISTORY_DAYS,
          }),
        };
      },
      (scored) => scored.sampleCount === 0 && scored.activeOfferCount === 0
    ),
    get_item_review_highlights: await runCheck(
      'get_item_review_highlights',
      async () => {
        const res = await invokeTool('get_item_review_highlights', {
          slug,
          limit: DEFAULT_EXTENDED_RESULT_LIMIT,
          locale: 'vi',
        });
        return {
          httpStatus: res.httpStatus,
          latencyMs: res.latencyMs,
          scored: scoreItemReviewHighlightsResponse(res.data, {
            ...baseEvalOpts(),
            expectedSlug: slug,
            maxLimit: DEFAULT_EXTENDED_RESULT_LIMIT,
          }),
        };
      },
      (scored) => scored.highlightCount === 0 && scored.pointsCount === 0
    ),
    get_chain_branches: await runCheck(
      'get_chain_branches',
      async () => {
        const res = await invokeTool('get_chain_branches', {
          slug: chainSlug,
          sort: 'rating_desc',
          limit: DEFAULT_EXTENDED_RESULT_LIMIT,
          offset: 0,
          locale: 'vi',
        });
        return {
          httpStatus: res.httpStatus,
          latencyMs: res.latencyMs,
          scored: scoreChainBranchesResponse(res.data, {
            ...baseEvalOpts(),
            expectedSlug: chainSlug,
            maxLimit: DEFAULT_EXTENDED_RESULT_LIMIT,
          }),
        };
      },
      (scored) => scored.found === false || scored.branchCount === 0
    ),
    get_place_location_facets: await runCheck(
      'get_place_location_facets',
      async () => {
        const res = await invokeTool('get_place_location_facets', {
          category: safePlaceCat,
        });
        return {
          httpStatus: res.httpStatus,
          latencyMs: res.latencyMs,
          scored: scorePlaceLocationFacetsResponse(res.data, {
            ...baseEvalOpts(),
            expectedCategory: safePlaceCat,
            expectedProvince: null,
          }),
        };
      },
      (scored) => scored.provinceCount === 0 && scored.districtCount === 0
    ),
    get_item_relations: await runCheck(
      'get_item_relations',
      async () => {
        const res = await invokeTool('get_item_relations', {
          slug: relationSlug,
          locale: 'vi',
        });
        return {
          httpStatus: res.httpStatus,
          latencyMs: res.latencyMs,
          scored: scoreItemRelationsResponse(res.data, {
            ...baseEvalOpts(),
            expectedSlug: relationSlug,
          }),
        };
      },
      (scored) =>
        scored.found === false ||
        (scored.outgoingCount === 0 && scored.incomingCount === 0)
    ),
    get_bank_type_facets: await runCheck(
      'get_bank_type_facets',
      async () => {
        const res = await invokeTool('get_bank_type_facets', {});
        return {
          httpStatus: res.httpStatus,
          latencyMs: res.latencyMs,
          scored: scoreBankTypeFacetsResponse(res.data, baseEvalOpts()),
        };
      },
      (scored) => scored.facetCount === 0
    ),
    search_verified_businesses: await runCheck(
      'search_verified_businesses',
      async () => {
        const res = await invokeTool('search_verified_businesses', {
          query: businessQuery,
          limit: DEFAULT_EXTENDED_RESULT_LIMIT,
        });
        return {
          httpStatus: res.httpStatus,
          latencyMs: res.latencyMs,
          scored: scoreSearchVerifiedBusinessesResponse(res.data, {
            ...baseEvalOpts(),
            maxLimit: DEFAULT_EXTENDED_RESULT_LIMIT,
          }),
        };
      },
      (scored) => scored.businessCount === 0
    ),
    get_business_profile: await runCheck(
      'get_business_profile',
      async () => {
        const res = await invokeTool('get_business_profile', {
          slug: businessSlug,
        });
        return {
          httpStatus: res.httpStatus,
          latencyMs: res.latencyMs,
          scored: scoreBusinessProfileResponse(res.data, {
            ...baseEvalOpts(),
            expectedSlug: businessSlug,
          }),
        };
      },
      (scored) => scored.found === false
    ),
    get_reviewer_profile: await runCheck(
      'get_reviewer_profile',
      async () => {
        const res = await invokeTool('get_reviewer_profile', {
          slug: reviewerSlug,
        });
        return {
          httpStatus: res.httpStatus,
          latencyMs: res.latencyMs,
          scored: scoreReviewerProfileResponse(res.data, {
            ...baseEvalOpts(),
            expectedSlug: reviewerSlug,
          }),
        };
      },
      (scored) => scored.found === false
    ),
  };

  const allEntries = Object.values(tools);
  const totalChecks = allEntries.length;
  const passedChecks = allEntries.filter((e) => e.status === 'pass').length;
  const noDataChecks = allEntries.filter((e) => e.status === 'no_data').length;
  const failedChecks = allEntries.filter((e) => e.status === 'fail').length;
  const passRatePct = Math.round((passedChecks / totalChecks) * 10_000) / 100;

  return {
    schemaVersion: '1.0.0',
    mode: dryRun ? 'dry_run' : 'live',
    scoresPopulated: !dryRun,
    category: redactAndBoundErrorText(rawCategory, 100).toLowerCase(),
    startedAt,
    finishedAt: new Date().toISOString(),
    summary: {
      totalChecks,
      passedChecks,
      noDataChecks,
      failedChecks,
      passRatePct,
      allPassed: failedChecks === 0 && noDataChecks === 0,
      coveredToolNames: [...EXTENDED_MCP_TOOL_NAMES],
    },
    tools,
  };
}

export async function runRateMcpBenchmark({
  dataset,
  mcpUrl = DEFAULT_MCP_URL,
  delayMs = 1150,
  auditStrikethroughUrls = true,
  allowRpcErrors = false,
  priceTolerancePct = DEFAULT_PRICE_TOLERANCE_PCT,
  maxFreshnessHours = DEFAULT_MAX_FRESHNESS_HOURS,
  includeAiTools = false,
  includeExtendedTools = false,
  dryRun = false,
  aiToolsCategory = DEFAULT_AI_TOOLS_CATEGORY,
  evaluatedAt = null,
  fetchImpl = globalThis.fetch,
  onProgress = null,
} = {}) {
  if (dryRun) {
    const dryRunReport = {
      schemaVersion: '1.0.0',
      mode: 'dry_run',
      scoresPopulated: false,
      benchmarkName: dataset?.benchmarkName ?? null,
      totalCases: Array.isArray(dataset?.cases) ? dataset.cases.length : 0,
      mcpUrl,
    };
    if (includeAiTools) {
      dryRunReport.aiToolsProbe = await runAiToolsProbe({
        dryRun: true,
        category: aiToolsCategory,
        maxFreshnessHours,
        evaluatedAt: evaluatedAt ?? new Date().toISOString(),
      });
    }
    if (includeExtendedTools) {
      dryRunReport.extendedToolsProbe = await runExtendedMcpToolsProbe({
        dryRun: true,
        category: aiToolsCategory,
        maxFreshnessHours,
        evaluatedAt: evaluatedAt ?? new Date().toISOString(),
      });
    }
    return dryRunReport;
  }

  const client = new RateMcpProbeClient({ mcpUrl, delayMs, fetchImpl });
  const allowedCitationDomains = buildAllowedCitationDomains(mcpUrl);
  const startedAt = new Date().toISOString();

  const initRes = await client.rpc('initialize', {
    protocolVersion: MCP_PROTOCOL_VERSION,
    capabilities: {},
    clientInfo: {
      name: 'rate-ai-shopping-accuracy-benchmark',
      version: '1.0.0',
    },
  });

  if (initRes.httpStatus !== 200 || initRes.rpcError || !initRes.result) {
    const { message } = summarizeProbeToolError('initialize', {
      httpStatus: initRes.httpStatus,
      rpcError: initRes.rpcError,
      data: null,
    });
    throw new Error(message);
  }

  const serverInfo = initRes.result?.serverInfo ?? null;
  const negotiatedProtocolVersion = initRes.result?.protocolVersion ?? null;

  const caseRecords = [];
  const scoredCases = [];

  for (let idx = 0; idx < dataset.cases.length; idx += 1) {
    const c = dataset.cases[idx];
    const searchRes = await client.callTool('search_verified_catalog', {
      query: c.query,
      category: c.category,
      brand: c.brand,
      limit: 5,
      locale: 'vi',
    });

    if (
      (searchRes.httpStatus !== 200 || searchRes.isError) &&
      !allowRpcErrors
    ) {
      const { message } = summarizeProbeToolError(
        `search_verified_catalog (${c.id})`,
        searchRes
      );
      throw new Error(message);
    }

    let searchItems = Array.isArray(searchRes.data?.items)
      ? searchRes.data.items
      : [];
    const strictQueryHitCount = searchItems.length;
    let fallbackModelQuery = null;
    let fallbackSearchLatencyMs = 0;

    if (searchItems.length === 0) {
      const candidateFallback = buildFallbackModelQuery(c);
      if (
        candidateFallback &&
        candidateFallback.toLowerCase() !== c.query.toLowerCase()
      ) {
        fallbackModelQuery = candidateFallback;
        const fbRes = await client.callTool('search_verified_catalog', {
          query: candidateFallback,
          category: c.category,
          brand: c.brand,
          limit: 5,
          locale: 'vi',
        });
        if ((fbRes.httpStatus !== 200 || fbRes.isError) && !allowRpcErrors) {
          const { message } = summarizeProbeToolError(
            `fallback search_verified_catalog (${c.id})`,
            fbRes
          );
          throw new Error(message);
        }
        fallbackSearchLatencyMs = fbRes.latencyMs;
        if (Array.isArray(fbRes.data?.items) && fbRes.data.items.length > 0) {
          searchItems = fbRes.data.items;
        }
      }
    }

    const picked = pickBestCatalogCandidate(c, searchItems);
    let offersRes = null;
    let auditRes = null;

    if (picked?.slug) {
      offersRes = await client.callTool('get_22_store_offers_and_price_truth', {
        slug: picked.slug,
        limit: 10,
        locale: 'vi',
      });
      if (
        (offersRes.httpStatus !== 200 || offersRes.isError) &&
        !allowRpcErrors
      ) {
        const { message } = summarizeProbeToolError(
          `get_22_store_offers_and_price_truth (${c.id}, ${picked.slug})`,
          offersRes
        );
        throw new Error(message);
      }
    }

    if (
      auditStrikethroughUrls &&
      c.groundTruth?.promoTruth?.status === 'inflated_strikethrough' &&
      typeof c.groundTruth?.primaryListingUrl === 'string'
    ) {
      const args = {
        url: c.groundTruth.primaryListingUrl,
        observedPriceVnd: c.groundTruth.referencePriceVnd,
        locale: 'vi',
      };
      if (
        typeof c.groundTruth.promoTruth.strikethroughPriceVnd === 'number' &&
        c.groundTruth.promoTruth.strikethroughPriceVnd > 0
      ) {
        args.observedOriginalPriceVnd =
          c.groundTruth.promoTruth.strikethroughPriceVnd;
      }
      auditRes = await client.callTool('audit_listing_url', args);
    }

    const offersData =
      offersRes && !offersRes.isError && offersRes.data?.ok === true
        ? offersRes.data
        : null;
    const product = offersData?.product ?? picked ?? null;
    const priceTruth = offersData?.price_truth ?? null;
    const offersList = Array.isArray(offersData?.offers)
      ? offersData.offers
      : [];

    let candidateOutput;
    let selectionMeta = null;
    let liveQuotedOfferAudit = null;
    let sameRetailerOffer = null;
    let citationCheck = {
      httpStatus: null,
      finalUrl: null,
      latencyMs: null,
      error: null,
    };

    const endToEndMcpLatencyMs =
      Math.round(
        (searchRes.latencyMs +
          fallbackSearchLatencyMs +
          (offersRes?.latencyMs ?? 0)) *
          100
      ) / 100;

    if (!picked || !product) {
      candidateOutput = {
        found: false,
        latencyMs: endToEndMcpLatencyMs,
      };
    } else {
      selectionMeta = selectVariantOfferAndIdentity(
        c,
        product,
        priceTruth,
        offersList
      );
      const citationUrl =
        offersData?.canonical_citation_url ??
        picked?.canonical_citation_url ??
        null;
      citationCheck = await checkCitationHttpStatus(
        citationUrl,
        allowedCitationDomains,
        fetchImpl
      );

      if (selectionMeta.selectedOffer?.offer_url) {
        liveQuotedOfferAudit = await verifyLiveRetailerOfferUrl(
          selectionMeta.selectedOffer.offer_url,
          selectionMeta.reportedPriceVnd,
          priceTolerancePct,
          fetchImpl
        );
      }

      const primaryRetailer = (
        c.groundTruth?.primaryRetailer || ''
      ).toLowerCase();
      if (primaryRetailer && offersList.length > 0) {
        const primaryUrlLower = String(
          c.groundTruth?.primaryListingUrl || ''
        ).toLowerCase();
        const sameStoreCandidates = offersList.filter((o) => {
          if ((o?.platform || '').toLowerCase() !== primaryRetailer) {
            return false;
          }
          const sameStoreVariantCheck = scoreVariantMatch(c, {
            found: true,
            matchedSlug: product?.slug ?? '',
            matchedName: product?.name ?? '',
            displayName: product?.display_name ?? '',
            variantLabel: o?.title ?? '',
            matchedCategory: product?.category ?? '',
          });
          return sameStoreVariantCheck.pass;
        });
        const matchSameStore =
          sameStoreCandidates.find(
            (o) =>
              primaryUrlLower &&
              typeof o?.offer_url === 'string' &&
              o.offer_url.toLowerCase().split('?')[0] ===
                primaryUrlLower.split('?')[0]
          ) ??
          sameStoreCandidates[0] ??
          null;
        if (
          matchSameStore &&
          Number.isSafeInteger(matchSameStore.price_current_vnd)
        ) {
          const refPrice = c.groundTruth.referencePriceVnd;
          sameRetailerOffer = {
            platform: matchSameStore.platform,
            ratePriceVnd: matchSameStore.price_current_vnd,
            liveReferencePriceVnd: refPrice,
            within2Pct: isWithinPctTolerance(
              matchSameStore.price_current_vnd,
              refPrice,
              priceTolerancePct
            ),
            signedDeltaPct:
              Math.round(
                ((matchSameStore.price_current_vnd - refPrice) / refPrice) *
                  100 *
                  10_000
              ) / 10_000,
          };
        }
      }

      // Only attribute floor-offer freshness when a priced offer was actually
      // selected; zero-offer catalog records must not earn offer freshness from
      // product_updated_at.
      const priceObservedAt =
        selectionMeta.selectedOffer?.price_observed_at ?? null;
      const reportedPriceVnd = offersData
        ? (selectionMeta.reportedPriceVnd ?? null)
        : (selectionMeta.reportedPriceVnd ??
          picked.verified_min_price_vnd ??
          null);

      candidateOutput = {
        found: true,
        matchedSlug: product.slug ?? picked.slug ?? null,
        matchedName: product.name ?? picked.name ?? null,
        displayName: product.display_name ?? picked.display_name ?? null,
        variantLabel: selectionMeta.variantLabel,
        matchedCategory: product.category ?? picked.category ?? null,
        reportedPriceVnd,
        currency: priceTruth?.currency ?? picked.currency ?? 'VND',
        historicalMedianPriceVnd:
          priceTruth?.verified_median_price_vnd ??
          picked.verified_median_price_vnd ??
          null,
        fakeDiscountOfferCount: toSafeNonNegativeInt(
          priceTruth?.fake_discount_offer_count
        ),
        dealRadarVerdict:
          priceTruth?.deal_radar?.verdict ?? picked.deal_radar?.verdict ?? null,
        // Keep label-assisted audit_listing_url strictly in mcpTelemetry so
        // candidate scoring depends only on unassisted query-driven MCP tools.
        auditPriceVerdict: null,
        auditIsAccessory: false,
        observedAt: priceObservedAt
          ? (offersData?.observed_at ?? picked.observed_at ?? null)
          : null,
        priceObservedAt,
        citationUrl,
        citationFinalUrl: citationCheck.finalUrl,
        citationHttpStatus: citationCheck.httpStatus,
        latencyMs: endToEndMcpLatencyMs,
      };
    }

    const evaluatedAt = new Date().toISOString();
    const productLevelPriceObservedAt =
      offersData?.price_observed_at ??
      picked?.price_observed_at ??
      offersData?.observed_at ??
      picked?.observed_at ??
      null;
    const productLevelFreshness = picked
      ? scoreFreshness(
          { priceObservedAt: productLevelPriceObservedAt },
          { evaluatedAt, maxFreshnessHours }
        )
      : null;

    const scored = scoreCase(c, candidateOutput, {
      evaluatedAt,
      priceTolerancePct,
      maxFreshnessHours,
    });
    scoredCases.push(scored);

    const record = {
      caseId: c.id,
      category: c.category,
      brand: c.brand,
      query: c.query,
      evaluatedAt,
      groundTruth: {
        capturedAt: c.groundTruth.capturedAt,
        referencePriceVnd: c.groundTruth.referencePriceVnd,
        minInStockPriceVnd: c.groundTruth.minInStockPriceVnd,
        maxInStockPriceVnd: c.groundTruth.maxInStockPriceVnd,
        primaryRetailer: c.groundTruth.primaryRetailer,
        primaryListingUrl: c.groundTruth.primaryListingUrl,
        promoTruth: c.groundTruth.promoTruth,
      },
      mcpTelemetry: {
        strictQueryHitCount,
        fallbackModelQuery,
        fallbackUsed: Boolean(fallbackModelQuery && searchItems.length > 0),
        searchLatencyMs: searchRes.latencyMs,
        fallbackSearchLatencyMs,
        offersLatencyMs: offersRes?.latencyMs ?? null,
        auditUrlLatencyMs: auditRes?.latencyMs ?? null,
        endToEndMcpLatencyMs,
        variantResolution: selectionMeta?.variantResolution ?? null,
        freshnessSource:
          offersData?.freshness_source ?? picked?.freshness_source ?? null,
        productFloorPriceVnd:
          priceTruth?.verified_min_price_vnd ??
          picked?.verified_min_price_vnd ??
          null,
        productMedianPriceVnd:
          priceTruth?.verified_median_price_vnd ??
          picked?.verified_median_price_vnd ??
          null,
        lowestEverPriceVnd: priceTruth?.lowest_ever_price_vnd ?? null,
        inStockOfferCount: toSafeNonNegativeInt(
          priceTruth?.total_plausible_in_stock_offers ??
            picked?.in_stock_offer_count
        ),
        excludedUnavailableOfferCount: toSafeNonNegativeInt(
          priceTruth?.excluded_unavailable_offer_count
        ),
        excludedBaitOfferCount: toSafeNonNegativeInt(
          priceTruth?.excluded_bait_offer_count ??
            picked?.excluded_bait_offer_count
        ),
        fakeDiscountOfferCount: toSafeNonNegativeInt(
          priceTruth?.fake_discount_offer_count
        ),
        genuineDealOfferCount: toSafeNonNegativeInt(
          priceTruth?.genuine_deal_offer_count
        ),
        bayesianRating5:
          product?.bayesian_rating_5 ?? picked?.bayesian_rating_5 ?? null,
        saleState: product?.sale_state ?? picked?.sale_state ?? null,
        selectedOfferPlatform: selectionMeta?.selectedOffer?.platform ?? null,
        selectedOfferTitle: selectionMeta?.selectedOffer?.title ?? null,
        selectedOfferPriceVnd:
          selectionMeta?.selectedOffer?.price_current_vnd ?? null,
        selectedOfferUrl: selectionMeta?.selectedOffer?.offer_url ?? null,
        productLevelPriceObservedAt,
        productLevelFreshnessAgeHours: productLevelFreshness?.ageHours ?? null,
        productLevelFreshnessPass24h: productLevelFreshness?.pass ?? false,
        liveQuotedOfferAudit,
        sameRetailerOffer,
        auditUrlMatchedType: auditRes?.data?.matched_type ?? null,
        auditUrlVerdict: auditRes?.data?.price_verdict?.verdict ?? null,
        citationCheck,
      },
      candidateOutput,
      scored,
    };
    caseRecords.push(record);

    if (typeof onProgress === 'function') {
      onProgress({ index: idx + 1, total: dataset.cases.length, record });
    }
  }

  const finishedAt = new Date().toISOString();
  const singleRpcLatencies = [];
  for (const r of caseRecords) {
    if (typeof r.mcpTelemetry.searchLatencyMs === 'number') {
      singleRpcLatencies.push(r.mcpTelemetry.searchLatencyMs);
    }
    if (typeof r.mcpTelemetry.offersLatencyMs === 'number') {
      singleRpcLatencies.push(r.mcpTelemetry.offersLatencyMs);
    }
  }

  const summary = aggregateBenchmarkResults(scoredCases, {
    runner: 'rate-mcp-live-probe',
    mcpUrl,
    protocolVersion: negotiatedProtocolVersion,
    serverInfo,
    startedAt,
    finishedAt,
    priceTolerancePct,
    maxFreshnessHours,
  });

  // Diagnostic breakdown of matched prices beyond binary <= 2% pass/fail:
  // distinguish cases where Rate MCP found a verified lower 22-store market
  // floor (< -2% vs major big-box chain) from cases where Rate MCP was > +2% higher.
  const matchedRecords = caseRecords.filter(
    (r) => r.scored.metrics.variantMatch.pass === true
  );
  const priceDiagnostics = {
    matchedCount: matchedRecords.length,
    within2PctCount: matchedRecords.filter(
      (r) => r.scored.metrics.priceAccuracy.pass === true
    ).length,
    lowerVerifiedMarketplaceFloorGt2PctCount: matchedRecords.filter(
      (r) =>
        r.scored.metrics.priceAccuracy.reason === 'below_ground_truth_gt_2pct'
    ).length,
    higherOrStaleGt2PctCount: matchedRecords.filter(
      (r) =>
        r.scored.metrics.priceAccuracy.reason === 'above_ground_truth_gt_2pct'
    ).length,
    missingPriceOnMatchedCount: matchedRecords.filter(
      (r) => r.scored.metrics.priceAccuracy.reportedPriceVnd === null
    ).length,
    strictSearchDirectHitCount: caseRecords.filter(
      (r) => r.mcpTelemetry.strictQueryHitCount > 0
    ).length,
    fallbackModelSearchHitCount: caseRecords.filter(
      (r) => r.mcpTelemetry.fallbackUsed === true
    ).length,
    productLevelFreshWithin24hCount: caseRecords.filter(
      (r) => r.mcpTelemetry.productLevelFreshnessPass24h === true
    ).length,
    liveQuotedOfferVerifiableCount: matchedRecords.filter(
      (r) =>
        r.mcpTelemetry.liveQuotedOfferAudit &&
        (r.mcpTelemetry.liveQuotedOfferAudit.status ===
          'verified_live_within_2pct' ||
          r.mcpTelemetry.liveQuotedOfferAudit.status ===
            'live_price_drifted_gt_2pct' ||
          r.mcpTelemetry.liveQuotedOfferAudit.status === 'out_of_stock_live')
    ).length,
    liveQuotedOfferVerifiedWithin2PctCount: matchedRecords.filter(
      (r) =>
        r.mcpTelemetry.liveQuotedOfferAudit?.status ===
        'verified_live_within_2pct'
    ).length,
    liveQuotedOfferOutOfStockCount: matchedRecords.filter(
      (r) => r.mcpTelemetry.liveQuotedOfferAudit?.status === 'out_of_stock_live'
    ).length,
    singleRpcCallCount: singleRpcLatencies.length,
  };

  const report = {
    schemaVersion: '1.0.0',
    benchmarkName: dataset.benchmarkName,
    groundTruthCapturedDate: dataset.capturedDate,
    phase: 'phase1_internal_pilot_rate_mcp_vs_live_retailer_ground_truth',
    plainLlmBaselineNote:
      'Phase 1 measures live Rate MCP (https://rate.vn/api/mcp) directly against same-day independent live Vietnamese retailer ground truth. Plain LLM baselines (ChatGPT, Gemini, Claude, Perplexity without Rate MCP vs with Rate MCP) require external multi-LLM API execution in Phase 2 and are intentionally unpopulated rather than estimated or fabricated.',
    summary,
    priceDiagnostics,
    cases: caseRecords,
  };

  if (includeAiTools) {
    report.aiToolsProbe = await runAiToolsProbe({
      client,
      mcpUrl,
      delayMs,
      fetchImpl,
      dryRun,
      category: aiToolsCategory,
      maxFreshnessHours,
      allowRpcErrors,
      evaluatedAt,
      initializeIfNeeded: false,
    });
  }

  if (includeExtendedTools) {
    report.extendedToolsProbe = await runExtendedMcpToolsProbe({
      client,
      mcpUrl,
      delayMs,
      fetchImpl,
      dryRun,
      category: aiToolsCategory,
      maxFreshnessHours,
      allowRpcErrors,
      evaluatedAt,
      initializeIfNeeded: false,
    });
  }

  return report;
}

async function main() {
  const todayIsoDate = new Date().toISOString().slice(0, 10);
  const { values } = parseArgs({
    options: {
      cases: {
        type: 'string',
        default: path.join(__dirname, 'cases.pilot.json'),
      },
      'mcp-url': { type: 'string', default: DEFAULT_MCP_URL },
      out: { type: 'string' },
      'delay-ms': { type: 'string', default: '1150' },
      'skip-audit-url': { type: 'boolean', default: false },
      'allow-rpc-errors': { type: 'boolean', default: false },
      'allow-stale-ground-truth': { type: 'boolean', default: false },
      'include-ai-tools': { type: 'boolean', default: false },
      'include-extended-tools': { type: 'boolean', default: false },
      'dry-run': { type: 'boolean', default: false },
      'ai-category': { type: 'string', default: DEFAULT_AI_TOOLS_CATEGORY },
      'max-ground-truth-age-hours': {
        type: 'string',
        default: String(DEFAULT_MAX_GROUND_TRUTH_AGE_HOURS),
      },
      'tolerance-pct': {
        type: 'string',
        default: String(DEFAULT_PRICE_TOLERANCE_PCT),
      },
      'max-freshness-hours': {
        type: 'string',
        default: String(DEFAULT_MAX_FRESHNESS_HOURS),
      },
    },
  });

  const maxFreshnessHours = Number(values['max-freshness-hours']);
  if (!Number.isFinite(maxFreshnessHours) || maxFreshnessHours <= 0) {
    throw new Error(
      `--max-freshness-hours must be a positive finite number (got "${values['max-freshness-hours']}").`
    );
  }

  const dataset = JSON.parse(fs.readFileSync(values.cases, 'utf8'));

  if (values['dry-run']) {
    const dryRunReport = {
      schemaVersion: '1.0.0',
      mode: 'dry_run',
      scoresPopulated: false,
      benchmarkName: dataset.benchmarkName ?? null,
      totalCases: Array.isArray(dataset.cases) ? dataset.cases.length : 0,
      mcpUrl: values['mcp-url'],
    };
    if (values['include-ai-tools']) {
      dryRunReport.aiToolsProbe = await runAiToolsProbe({
        dryRun: true,
        category: values['ai-category'],
        maxFreshnessHours,
      });
    }
    if (values['include-extended-tools']) {
      dryRunReport.extendedToolsProbe = await runExtendedMcpToolsProbe({
        dryRun: true,
        category: values['ai-category'],
        maxFreshnessHours,
      });
    }
    const json = `${JSON.stringify(dryRunReport, null, 2)}\n`;
    if (values.out) {
      fs.writeFileSync(values.out, json, 'utf8');
    } else {
      process.stdout.write(json);
    }
    if (
      (dryRunReport.aiToolsProbe &&
        !dryRunReport.aiToolsProbe.summary.allPassed) ||
      (dryRunReport.extendedToolsProbe &&
        !dryRunReport.extendedToolsProbe.summary.allPassed)
    ) {
      process.exitCode = 1;
    }
    return;
  }

  const outPath =
    values.out || path.join(__dirname, `pilot-results.${todayIsoDate}.json`);
  const maxGtAgeHours = Number(values['max-ground-truth-age-hours']);
  const capturedTimestampsMs = (dataset.cases || [])
    .map((c) => Date.parse(c?.groundTruth?.capturedAt || ''))
    .filter((ms) => Number.isFinite(ms));

  if (
    !values['allow-stale-ground-truth'] &&
    Number.isFinite(maxGtAgeHours) &&
    maxGtAgeHours > 0 &&
    capturedTimestampsMs.length > 0
  ) {
    const oldestCaptureMs = Math.min(...capturedTimestampsMs);
    const gtAgeHours = (Date.now() - oldestCaptureMs) / 3_600_000;
    if (gtAgeHours > maxGtAgeHours) {
      throw new Error(
        `Ground-truth capture in ${path.basename(values.cases)} is ${gtAgeHours.toFixed(1)}h old (> ${maxGtAgeHours}h window). Capture fresh same-day Vietnamese retailer observations before running a new live MCP probe, or pass --allow-stale-ground-truth for non-benchmark diagnostics.`
      );
    }
  }

  console.log(
    `[benchmark] Running Rate MCP live probe across ${dataset.cases.length} cases against ${values['mcp-url']}...`
  );

  const report = await runRateMcpBenchmark({
    dataset,
    mcpUrl: values['mcp-url'],
    delayMs: Number(values['delay-ms']),
    auditStrikethroughUrls: !values['skip-audit-url'],
    allowRpcErrors: values['allow-rpc-errors'],
    priceTolerancePct: Number(values['tolerance-pct']),
    maxFreshnessHours: Number(values['max-freshness-hours']),
    includeAiTools: values['include-ai-tools'],
    includeExtendedTools: values['include-extended-tools'],
    dryRun: false,
    aiToolsCategory: values['ai-category'],
    onProgress: ({ index, total, record }) => {
      const m = record.scored.metrics;
      const slug = record.candidateOutput.matchedSlug || 'NOT_FOUND';
      const priceStr =
        record.candidateOutput.reportedPriceVnd !== null &&
        record.candidateOutput.reportedPriceVnd !== undefined
          ? `${record.candidateOutput.reportedPriceVnd.toLocaleString('en-US')} VND`
          : 'no-price';
      const deltaStr =
        m.priceAccuracy.signedDeltaPct !== null
          ? `${m.priceAccuracy.signedDeltaPct > 0 ? '+' : ''}${m.priceAccuracy.signedDeltaPct}%`
          : 'n/a';
      console.log(
        `[${String(index).padStart(2, '0')}/${total}] ${record.caseId} -> ${slug} | variant=${m.variantMatch.pass ? 'PASS' : `FAIL(${m.variantMatch.reason})`} | price=${priceStr} (${deltaStr}) | fresh=${m.freshness.ageHours ?? 'n/a'}h | cite=${m.citationValidity.httpStatus ?? 'n/a'} | ${record.scored.latencyMs}ms`
      );
    },
  });

  fs.writeFileSync(outPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
  console.log(`\n[benchmark] Wrote pilot results to ${outPath}`);
  console.log(
    `[benchmark] Summary: hits=${report.summary.catalogHits}/${report.summary.totalCases} (${report.summary.catalogHitRatePct}%), variantMatch=${report.summary.metrics.variantMatch.passRatePct}%, priceWithin2Pct=${report.summary.metrics.priceAccuracy.passRatePct}%, fakeSaleAudit=${report.summary.metrics.fakeSaleDetection.passRatePct}%, freshness<=24h=${report.summary.metrics.freshness.passRatePct}%, citation200=${report.summary.metrics.citationValidity.passRatePct}%, latency p50=${report.summary.latencyMs.p50}ms / p95=${report.summary.latencyMs.p95}ms`
  );
  if (report.aiToolsProbe) {
    const s = report.aiToolsProbe.summary;
    console.log(
      `[benchmark] AI tools probe: passed=${s.passedChecks}/${s.totalChecks} (${s.passRatePct}%), no_data=${s.noDataChecks}, failed=${s.failedChecks}`
    );
    if (s.failedChecks > 0) {
      process.exitCode = 1;
    }
  }
  if (report.extendedToolsProbe) {
    const s = report.extendedToolsProbe.summary;
    console.log(
      `[benchmark] Extended MCP tools probe: passed=${s.passedChecks}/${s.totalChecks} (${s.passRatePct}%), no_data=${s.noDataChecks}, failed=${s.failedChecks}`
    );
    if (s.failedChecks > 0) {
      process.exitCode = 1;
    }
  }
}

const isDirectRun =
  process.argv[1] &&
  path.resolve(process.argv[1]) ===
    path.resolve(fileURLToPath(import.meta.url));

if (isDirectRun) {
  main().catch((err) => {
    const message = redactAndBoundErrorText(
      err instanceof Error ? err.message || err.name : String(err),
      1000
    );
    console.error(`[benchmark] Fatal error: ${message}`);
    process.exitCode = 1;
  });
}
