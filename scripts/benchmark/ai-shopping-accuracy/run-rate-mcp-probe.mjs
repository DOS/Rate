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
  checkFreshnessTimestamp,
  checkHygieneCompliance,
  checkStructuredHygiene,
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
    if (!structured && Array.isArray(rpcRes.result?.content)) {
      const textBlock = rpcRes.result.content.find(
        (entry) =>
          entry && entry.type === 'text' && typeof entry.text === 'string'
      );
      if (textBlock) {
        try {
          structured = JSON.parse(textBlock.text);
        } catch {
          structured = null;
        }
      }
    }
    return {
      httpStatus: rpcRes.httpStatus,
      latencyMs: rpcRes.latencyMs,
      isError: Boolean(rpcRes.result?.isError || rpcRes.rpcError),
      rpcError: rpcRes.rpcError,
      data: structured,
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

async function checkCitationHttpStatus(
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
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

async function verifyLiveRetailerOfferUrl(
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
      error: err instanceof Error ? err.message : String(err),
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
  const { hygiene, pii } = checkStructuredHygiene(data);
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
    errors.push(`invalid_verdict:${String(data.verdict)}`);
  }
  if (!VALID_CONFIDENCE_BANDS.has(data.confidenceBand)) {
    errors.push(`invalid_confidence_band:${String(data.confidenceBand)}`);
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
  const { hygiene, pii } = checkStructuredHygiene(data);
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
    verdict: typeof data.verdict === 'string' ? data.verdict : null,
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
  const safeCategory = String(category || DEFAULT_AI_TOOLS_CATEGORY)
    .trim()
    .toLowerCase();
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
        throw new Error(
          `MCP initialize failed for AI tools probe (HTTP ${initRes.httpStatus}): ${JSON.stringify(initRes.rpcError)}`
        );
      }
    }
  }

  const buildFailedEntry = (toolOrResource, errorMessage, httpStatus = null, latencyMs = 0) => ({
    httpStatus,
    latencyMs,
    status: 'fail',
    scored: {
      pass: false,
      score: 0,
      tool: toolOrResource,
      citationsValid: false,
      freshnessValid: false,
      piiFree: true,
      hygiene: checkHygieneCompliance(''),
      errors: [errorMessage],
    },
  });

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
      throw new Error(
        `MCP ${name} failed (HTTP ${res.httpStatus}): ${JSON.stringify(res.rpcError || res.data)}`
      );
    }
    return res;
  };

  const invokeResource = async (uri) => {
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
      throw new Error(
        `MCP resources/read failed for ${uri} (HTTP ${res.httpStatus}): ${JSON.stringify(res.rpcError)}`
      );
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
      return { httpStatus, latencyMs, status, scored };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return buildFailedEntry(name, `probe_error:${msg}`);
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
      const res = await invokeResource(digestUri);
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

  const resources = {
    digest_deals_category: {
      uri: digestUri,
      ...digestEntry,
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
    category: safeCategory,
    digestUri,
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

export async function runRateMcpBenchmark({
  dataset,
  mcpUrl = DEFAULT_MCP_URL,
  delayMs = 1150,
  auditStrikethroughUrls = true,
  allowRpcErrors = false,
  priceTolerancePct = DEFAULT_PRICE_TOLERANCE_PCT,
  maxFreshnessHours = DEFAULT_MAX_FRESHNESS_HOURS,
  includeAiTools = false,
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
    throw new Error(
      `MCP initialize failed (HTTP ${initRes.httpStatus}): ${JSON.stringify(initRes.rpcError)}`
    );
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
      throw new Error(
        `MCP search_verified_catalog failed on ${c.id} (HTTP ${searchRes.httpStatus}): ${JSON.stringify(searchRes.rpcError || searchRes.data)}`
      );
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
          throw new Error(
            `MCP fallback search_verified_catalog failed on ${c.id} (HTTP ${fbRes.httpStatus}): ${JSON.stringify(fbRes.rpcError || fbRes.data)}`
          );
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
        throw new Error(
          `MCP get_22_store_offers_and_price_truth failed on ${c.id} (${picked.slug}, HTTP ${offersRes.httpStatus}): ${JSON.stringify(offersRes.rpcError || offersRes.data)}`
        );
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
    const json = `${JSON.stringify(dryRunReport, null, 2)}\n`;
    if (values.out) {
      fs.writeFileSync(values.out, json, 'utf8');
    } else {
      process.stdout.write(json);
    }
    if (
      dryRunReport.aiToolsProbe &&
      !dryRunReport.aiToolsProbe.summary.allPassed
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
}

const isDirectRun =
  process.argv[1] &&
  path.resolve(process.argv[1]) ===
    path.resolve(fileURLToPath(import.meta.url));

if (isDirectRun) {
  main().catch((err) => {
    console.error('[benchmark] Fatal error:', err);
    process.exitCode = 1;
  });
}
