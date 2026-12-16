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

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const DEFAULT_MCP_URL = 'https://rate.vn/api/mcp';
const MCP_PROTOCOL_VERSION = '2025-06-18';
const PROBE_USER_AGENT =
  'Rate-AI-Shopping-Accuracy-Benchmark/1.0 (+https://rate.vn)';
const DEFAULT_MAX_GROUND_TRUTH_AGE_HOURS = 48;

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

export async function runRateMcpBenchmark({
  dataset,
  mcpUrl = DEFAULT_MCP_URL,
  delayMs = 1150,
  auditStrikethroughUrls = true,
  allowRpcErrors = false,
  priceTolerancePct = DEFAULT_PRICE_TOLERANCE_PCT,
  maxFreshnessHours = DEFAULT_MAX_FRESHNESS_HOURS,
  fetchImpl = globalThis.fetch,
  onProgress = null,
} = {}) {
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

  return {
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
      out: {
        type: 'string',
        default: path.join(__dirname, `pilot-results.${todayIsoDate}.json`),
      },
      'delay-ms': { type: 'string', default: '1150' },
      'skip-audit-url': { type: 'boolean', default: false },
      'allow-rpc-errors': { type: 'boolean', default: false },
      'allow-stale-ground-truth': { type: 'boolean', default: false },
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

  const dataset = JSON.parse(fs.readFileSync(values.cases, 'utf8'));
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

  fs.writeFileSync(values.out, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
  console.log(`\n[benchmark] Wrote pilot results to ${values.out}`);
  console.log(
    `[benchmark] Summary: hits=${report.summary.catalogHits}/${report.summary.totalCases} (${report.summary.catalogHitRatePct}%), variantMatch=${report.summary.metrics.variantMatch.passRatePct}%, priceWithin2Pct=${report.summary.metrics.priceAccuracy.passRatePct}%, fakeSaleAudit=${report.summary.metrics.fakeSaleDetection.passRatePct}%, freshness<=24h=${report.summary.metrics.freshness.passRatePct}%, citation200=${report.summary.metrics.citationValidity.passRatePct}%, latency p50=${report.summary.latencyMs.p50}ms / p95=${report.summary.latencyMs.p95}ms`
  );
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
