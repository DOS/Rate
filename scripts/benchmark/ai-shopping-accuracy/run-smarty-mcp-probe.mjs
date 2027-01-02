#!/usr/bin/env node
// $0 read-only live Rate MCP probe & independent Schema.org ground-truth
// capture harness for the Vietnam Smarty-style query pack (DOS/Rate#7251).
//
// Design & independence rules:
//   - Rate DB is NEVER the ground-truth answer key. Independent retailer prices
//     come ONLY from public Schema.org `application/ld+json` `Product` offers
//     on accessible Vietnamese retailer pages, or remain `null` /
//     `pending_live_capture`.
//   - Zero WAF/anti-bot/CAPTCHA/login bypass: HTTP blocks and marketplace login
//     walls are recorded transparently as `blocked_or_error` /
//     `marketplace_auth_gated`.
//   - Zero paid LLM API calls: Phase 2 `Plain LLM vs LLM + Rate MCP` remains
//     explicitly pending owner LLM token approval.
//   - All HTTP requests use `redirect: 'manual'`, strict HTTPS domain
//     allowlists, and safe cwd-bounded file paths.
//   - Live MCP requests are paced <= 52 req/min (default 1200ms = 50 req/min).
//   - Strictly ASCII `-`, zero ten-point rating scales, 5-star ratings only.

import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

import { extractSmartySignals } from './llm-adapter.mjs';
import {
  DEFAULT_PRICE_TOLERANCE_PCT,
  PRICE_ERROR_DIRECTIONS,
  aggregateSmartyMetrics,
  isWithinPctTolerance,
  scoreSmartyMetrics,
  scoreVariantMatch,
} from './scorer.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export const DEFAULT_MCP_URL = 'https://rate.vn/api/mcp';
export const MCP_PROTOCOL_VERSION = '2025-06-18';
export const PROBE_USER_AGENT =
  'Rate-Smarty-VN-MCP-Probe/1.0 (+https://rate.vn)';
export const MIN_LIVE_DELAY_MS = 1154; // <= 52 req/min hard ceiling
export const DEFAULT_DELAY_MS = 1200; // 50 req/min
export const DEFAULT_LIMIT = 50;
export const MAX_LIMIT = 50;

export const MARKETPLACE_AUTH_DOMAINS = Object.freeze([
  'shopee.vn',
  'lazada.vn',
  'tiktok.com',
]);

export const ALLOWED_RETAILER_DOMAINS = Object.freeze([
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
]);

export const EXACT_PILOT_CASE_MAPPING = Object.freeze({
  'smarty-sp-01': 'sp-iphone-16-pro-max-256gb',
  'smarty-sp-02': 'sp-galaxy-s25-ultra-256gb',
  'smarty-sp-03': 'sp-iphone-16-128gb',
  'smarty-sp-05': 'sp-redmi-note-14-128gb',
  'smarty-sp-08': 'sp-iphone-15-128gb',
  'smarty-sp-12': 'sp-galaxy-s24-ultra-256gb',
  'smarty-lp-01': 'lp-macbook-air-13-m4-16gb-256gb',
  'smarty-eb-02': 'eb-sony-wf-1000xm5',
  'smarty-eb-03': 'eb-galaxy-buds-3-pro',
  'smarty-sw-03': 'sw-garmin-forerunner-165',
});

const CANONICAL_RETAIL_CATEGORIES = new Set([
  'smartphones',
  'laptops',
  'tablets',
  'earbuds',
  'smartwatches',
  'tvs',
  'air-conditioners',
  'refrigerators',
  'washing-machines',
  'air-purifiers',
]);

const SINGLE_SKU_INTENTS = new Set([
  'price_history',
  'promo_check',
  'new_vs_used',
  'deal',
]);

const CATEGORY_LABELS_VI = Object.freeze({
  smartphones: 'Điện thoại (Smartphones)',
  laptops: 'Laptop',
  tablets: 'Máy tính bảng (Tablets)',
  earbuds: 'Tai nghe (Earbuds)',
  smartwatches: 'Đồng hồ thông minh (Smartwatches)',
  'home-appliances': 'Gia dụng (Home Appliances)',
});

const DIRECTION_LABELS_VI = Object.freeze({
  [PRICE_ERROR_DIRECTIONS.EXACT_OR_WITHIN_TOLERANCE]: 'KHỚP (<= 2%)',
  [PRICE_ERROR_DIRECTIONS.UNDERQUOTED]: 'THẤP HƠN 1 NBL GT (> 2%)',
  [PRICE_ERROR_DIRECTIONS.OVERQUOTED]: 'CAO HƠN 1 NBL GT (> 2%)',
  [PRICE_ERROR_DIRECTIONS.UNVERIFIABLE]: 'CHƯA XÁC MINH',
});

const RETAILER_STATUS_LABELS_VI = Object.freeze({
  in_stock: 'Còn hàng (JSON-LD đã xác nhận biến thể)',
  variant_unconfirmed: 'Chưa xác nhận biến thể (JSON-LD)',
  out_of_stock: 'Hết hàng',
  no_structured_jsonld_price: 'HTTP 200 (không JSON-LD)',
  blocked_or_error: 'Chặn / Lỗi HTTP',
  marketplace_auth_gated: 'Sàn TMĐT (cần đăng nhập)',
  unlisted_retailer_domain_skipped: 'Domain ngoài allowlist',
});

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function toAsciiLower(raw) {
  if (typeof raw !== 'string') return '';
  return raw
    .replace(/[đĐ]/g, 'd')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase();
}

function stripTypographicDashes(raw) {
  return String(raw ?? '')
    .replace(/[\u2013\u2014]/g, '-')
    .replace(/&(?:m|n)dash;/gi, '-');
}

function isDomainOrSubdomain(host, domain) {
  const cleanHost = String(host || '').toLowerCase();
  const cleanDomain = String(domain || '').toLowerCase();
  return (
    Boolean(cleanHost && cleanDomain) &&
    (cleanHost === cleanDomain || cleanHost.endsWith(`.${cleanDomain}`))
  );
}

function isSafeHttpsUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return null;
  const trimmed = rawUrl.trim();
  if (/[\u0000-\u001F\u007F-\u009F]/.test(trimmed)) return null;
  try {
    const parsed = new URL(trimmed);
    if (
      parsed.protocol !== 'https:' ||
      parsed.username ||
      parsed.password ||
      (parsed.port !== '' && parsed.port !== '443')
    ) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

/**
 * Resolves `inputPath` safely inside `baseDir`, rejecting null bytes and
 * any path traversal (lexical or symlink) that escapes `baseDir`.
 */
export function resolveSafePath(inputPath, baseDir = process.cwd()) {
  if (typeof inputPath !== 'string' || !inputPath.trim()) {
    throw new Error('File path must be a non-empty string');
  }
  if (inputPath.includes('\0')) {
    throw new Error('File path must not contain null bytes');
  }
  const absBase = path.resolve(baseDir);
  const absTarget = path.resolve(absBase, inputPath.trim());
  const rel = path.relative(absBase, absTarget);
  if (!rel || rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
    throw new Error(`Path traversal rejected outside base directory: ${inputPath}`);
  }

  // Symlink guard for existing base directory and nearest existing ancestor.
  const realBase = fs.existsSync(absBase) ? fs.realpathSync(absBase) : absBase;
  let probe = absTarget;
  while (!fs.existsSync(probe)) {
    const parent = path.dirname(probe);
    if (parent === probe) break;
    probe = parent;
  }
  if (fs.existsSync(probe)) {
    const realAncestor = fs.realpathSync(probe);
    const relReal = path.relative(realBase, realAncestor);
    if (relReal === '..' || relReal.startsWith(`..${path.sep}`) || path.isAbsolute(relReal)) {
      throw new Error(`Symlink path escape rejected outside base directory: ${inputPath}`);
    }
  }
  return absTarget;
}

/**
 * Maps a Smarty query-pack case to its canonical Rate retail category slug
 * (`home-appliances` is split by Vietnamese query keywords).
 */
export function resolveRateCategory(smartyCase) {
  const rawCategory = String(smartyCase?.category || '').trim().toLowerCase();
  if (CANONICAL_RETAIL_CATEGORIES.has(rawCategory)) {
    return rawCategory;
  }
  if (rawCategory === 'home-appliances') {
    const ascii = toAsciiLower(smartyCase?.query || '');
    if (/\b(?:may\s+loc\s+khong\s+khi|air\s+purifier)\b/.test(ascii)) {
      return 'air-purifiers';
    }
    if (/\b(?:tu\s+lanh|refrigerator|fridge)\b/.test(ascii)) {
      return 'refrigerators';
    }
    if (/\b(?:may\s+giat|washing\s+machine|washer)\b/.test(ascii)) {
      return 'washing-machines';
    }
    if (/\b(?:may\s+lanh|dieu\s+hoa|air\s+conditioner)\b/.test(ascii)) {
      return 'air-conditioners';
    }
    if (/\b(?:smart\s+tv|google\s+tv|tivi|tv)\b/.test(ascii)) {
      return 'tvs';
    }
  }
  return null;
}

const LEADING_FILLER_NFC_RE =
  /^(?:giá\s+(?:chính\s+hãng\s+)?(?:mới\s+100%\s+)?(?:của\s+)?|tìm\s+(?:mua\s+)?(?:laptop\s+văn\s+phòng\s+|máy\s+giặt\s+lồng\s+ngang\s+)?|so\s+sánh\s+giá\s+(?:thực\s+trả\s+|bán\s+)?(?:chính\s+hãng\s+)?(?:giữa\s+)?|máy\s+tính\s+bảng\s+|laptop\s+gaming\s+|tư\s+vấn\s+)+/iu;

const TRAILING_CLAUSE_CUT_ASCII_RE =
  /(?:[,;?!]|\b(?:chinh\s+hang|moi\s+100%|moi\s+(?:nguyen|fullbox)|hang\s+moi|vn\/a|nguyen\s+(?:seal|hop|thung|kien)|hien\s+(?:nay|tai)|hom\s+nay|gia\s+(?:nao|hien|ban|thap|bao\s+nhieu|tot)|co\s+(?:dang|ma|coupon|deal|voucher|chuong\s+trinh|dot|dang\s+mua|phai)|dang\s+(?:sale|giam|khuyen\s+mai|co)|can\s+than|dung\s+nham|tranh\s+nham|khong\s+(?:lay|bao|tinh)|luu\s+y|ap\s+ma|sau\s+khuyen\s+mai|kiem\s+tra|ban\s+thuong|ban\s+hien|tai\s+(?:cac|viet\s+nam)|hoac|hay\s+la|likenew|refurbished|secondhand|may\s+tran|thi\s+(?:chenh|gia|nen)|so\s+voi\s+(?:trung\s+vi|lich\s+su|gia\s+trung\s+vi)|o\s+day\s+lich\s+su|trong\s+\d+\s*(?:ngay|thang)|duoi\s+\d+))/;

const NON_SKU_GENERIC_TOKENS = new Set([
  'ram',
  'ssd',
  'ban',
  'cau',
  'hinh',
  'va',
  'cua',
  'cong',
  'co',
  'khong',
  'cua',
  'truoc',
  'inverter',
  'wifi',
]);

function cleanSingleSkuSegment(rawSegment) {
  let seg = String(rawSegment || '')
    .replace(/\s+/g, ' ')
    .trim();
  seg = seg.replace(LEADING_FILLER_NFC_RE, '').trim();
  // Remove leading category nouns only when followed by a specific brand/model.
  seg = seg
    .replace(
      /^(?:máy\s+lọc\s+không\s+khí|tủ\s+lạnh|máy\s+giặt|máy\s+lạnh|smart\s+tv|google\s+tv)\s+/iu,
      ''
    )
    .trim();

  // Cut cleanly at the first conversational, promo, or negation clause marker
  // using an ASCII-folded shadow string of identical token positions.
  const words = seg.split(/\s+/).filter(Boolean);
  const kept = [];
  for (let i = 0; i < words.length; i += 1) {
    const restAscii = toAsciiLower(words.slice(i).join(' '));
    const singleAscii = toAsciiLower(words[i]);
    if (
      i >= 2 &&
      (TRAILING_CLAUSE_CUT_ASCII_RE.test(restAscii) &&
        restAscii.search(TRAILING_CLAUSE_CUT_ASCII_RE) === 0)
    ) {
      break;
    }
    if (/[,;?!]$/.test(words[i])) {
      const stripped = words[i].replace(/[,;?!]+$/g, '');
      if (stripped) kept.push(stripped);
      break;
    }
    if (
      i >= 2 &&
      (singleAscii === 'va' ||
        singleAscii === 'hoac' ||
        singleAscii === 'nhung' ||
        singleAscii === 'voi' ||
        singleAscii === 'de' ||
        singleAscii === 'vi')
    ) {
      break;
    }
    // Skip filler label words "RAM"/"SSD" before numeric capacities? Keep
    // clean hardware tokens like "16GB" / "512GB" and drop standalone "RAM"/"SSD"
    // so search_verified_catalog doesn't require the literal word "RAM".
    if (singleAscii === 'ram' || singleAscii === 'ssd' || singleAscii === 'cong') {
      continue;
    }
    kept.push(words[i]);
    if (kept.length >= 8) break;
  }

  const out = kept.join(' ').trim();
  // Require at least one model/brand token that is not purely generic words.
  const meaningful = out
    .split(/\s+/)
    .filter((tok) => tok && !NON_SKU_GENERIC_TOKENS.has(toAsciiLower(tok)));
  if (meaningful.length < 2 || out.length < 4 || out.length > 120) {
    return '';
  }
  return out;
}

/**
 * Extracts 1 or 2 clean brand/model/variant fallback search queries from a
 * Vietnamese Smarty query. Returns `[]` for generic budget queries without a
 * named SKU, splits comparison queries into one query per SKU, and cuts off
 * conversational/negation/promo clauses so `search_verified_catalog` does not
 * drop real catalog hits on stray filler words.
 */
export function extractCompactSearchQueries(query, queryIntent = '') {
  const raw = String(query || '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!raw) return [];
  if (queryIntent === 'budget') return [];

  if (queryIntent === 'comparison') {
    const stripped = raw.replace(LEADING_FILLER_NFC_RE, '').trim();
    const parts = stripped
      .split(/\s+(?:và|so\s+với)\s+/iu)
      .map((p) => p.trim())
      .filter(Boolean);
    if (parts.length >= 2) {
      // If a shared trailing config like "cấu hình 16GB 512GB" appears on the
      // second item, extract clean per-SKU queries without merging both brands.
      const cleaned = [];
      for (const part of parts.slice(0, 2)) {
        const sub = part
          .replace(/\s+(?:cấu\s+hình|bản)\s+/iu, ' ')
          .replace(/\s+tại\s+.*$/iu, '')
          .trim();
        const q = cleanSingleSkuSegment(sub);
        if (q) cleaned.push(q);
      }
      if (cleaned.length > 0) return cleaned;
    }
  }

  const single = cleanSingleSkuSegment(raw);
  return single ? [single] : [];
}

/**
 * Returns the primary concise brand/model/variant fallback query for
 * `search_verified_catalog`, or `''` when the query has no single named SKU.
 */
export function buildCompactSearchQuery(query, queryIntent = '') {
  return extractCompactSearchQueries(query, queryIntent)[0] ?? '';
}

export function parseJsonLdOffers(html) {
  const ldBlocks = [
    ...String(html || '').matchAll(
      /<script[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi
    ),
  ];
  const offers = [];
  let productTitle = null;

  const visit = (node) => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      for (const item of node) visit(item);
      return;
    }
    if (Array.isArray(node['@graph'])) visit(node['@graph']);
    const typeVal = Array.isArray(node['@type'])
      ? node['@type'].join(' ')
      : String(node['@type'] || '');
    if (/Product/i.test(typeVal) && node.offers) {
      const nodeTitle =
        typeof node.name === 'string' && node.name.trim()
          ? stripTypographicDashes(node.name.trim()).slice(0, 160)
          : null;
      if (!productTitle && nodeTitle) {
        productTitle = nodeTitle;
      }
      const list = Array.isArray(node.offers) ? node.offers : [node.offers];
      for (const off of list) {
        if (!off || typeof off !== 'object') continue;
        const rawPrice = Number(off.price ?? off.lowPrice);
        const availability =
          typeof off.availability === 'string' && off.availability.trim()
            ? off.availability.trim()
            : null;
        const priceVnd =
          Number.isSafeInteger(rawPrice) && rawPrice >= 50_000 ? rawPrice : null;
        offers.push({ title: nodeTitle, priceVnd, availability });
      }
    }
  };

  for (const match of ldBlocks) {
    try {
      visit(JSON.parse(match[1].trim()));
    } catch {
      // Ignore malformed third-party JSON-LD blocks.
    }
  }
  return { productTitle, offers };
}

/**
 * Fetches one public Vietnamese retailer URL read-only with `redirect: 'manual'`
 * and zero WAF/anti-bot/login bypass. Returns a transparent observation record.
 */
export async function captureRetailerOfferUrl(
  retailer,
  offerUrl,
  {
    fetchImpl = globalThis.fetch,
    timeoutMs = 12_000,
    maxRedirects = 3,
    variantCriteria = null,
  } = {}
) {
  const capturedAt = new Date().toISOString();
  const baseObs = {
    retailer: String(retailer || 'unknown').toLowerCase(),
    url: String(offerUrl || ''),
    finalUrl: null,
    httpStatus: null,
    status: 'blocked_or_error',
    title: null,
    priceVnd: null,
    availability: null,
    source: 'schema_org_jsonld',
    capturedAt,
    error: null,
  };

  const parsedInitial = isSafeHttpsUrl(offerUrl);
  if (!parsedInitial) {
    return { ...baseObs, error: 'invalid_or_non_https_url' };
  }

  const initialHost = parsedInitial.hostname.toLowerCase();
  if (
    MARKETPLACE_AUTH_DOMAINS.some((d) => isDomainOrSubdomain(initialHost, d))
  ) {
    return {
      ...baseObs,
      status: 'marketplace_auth_gated',
      error: 'login_required_marketplace',
    };
  }
  if (
    !ALLOWED_RETAILER_DOMAINS.some((d) => isDomainOrSubdomain(initialHost, d))
  ) {
    return {
      ...baseObs,
      status: 'unlisted_retailer_domain_skipped',
      error: 'domain_not_in_allowlist',
    };
  }

  let currentUrl = parsedInitial.toString();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    for (let hop = 0; hop <= maxRedirects; hop += 1) {
      const parsed = isSafeHttpsUrl(currentUrl);
      if (!parsed) {
        return {
          ...baseObs,
          finalUrl: currentUrl,
          error: 'disallowed_redirect_url',
        };
      }
      const host = parsed.hostname.toLowerCase();
      if (MARKETPLACE_AUTH_DOMAINS.some((d) => isDomainOrSubdomain(host, d))) {
        return {
          ...baseObs,
          finalUrl: currentUrl,
          status: 'marketplace_auth_gated',
          error: 'redirected_to_auth_marketplace',
        };
      }
      if (!ALLOWED_RETAILER_DOMAINS.some((d) => isDomainOrSubdomain(host, d))) {
        return {
          ...baseObs,
          finalUrl: currentUrl,
          error: 'disallowed_redirect_host',
        };
      }

      const res = await fetchImpl(currentUrl, {
        method: 'GET',
        redirect: 'manual',
        headers: {
          Accept: 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.8',
          'User-Agent': 'Mozilla/5.0 (compatible; RateBenchmarkVerifier/1.0)',
        },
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
        if (res.body) await res.body.cancel().catch(() => {});
        if (!location) {
          return {
            ...baseObs,
            httpStatus: res.status,
            finalUrl: currentUrl,
            error: 'redirect_missing_location',
          };
        }
        if (hop === maxRedirects) {
          return {
            ...baseObs,
            httpStatus: res.status,
            finalUrl: currentUrl,
            error: 'too_many_redirects',
          };
        }
        currentUrl = new URL(location, currentUrl).toString();
        continue;
      }

      if (res.status !== 200) {
        if (res.body) await res.body.cancel().catch(() => {});
        return {
          ...baseObs,
          httpStatus: res.status,
          finalUrl: currentUrl,
          status: 'blocked_or_error',
          error: `http_${res.status}`,
        };
      }

      const html = await res.text();
      const { offers } = parseJsonLdOffers(html);
      const matchesCriteria = (o) =>
        variantCriteria
          ? verifyObservationVariant({ title: o.title }, variantCriteria)
              .confirmed === true
          : true;
      const inStockOffers = offers.filter(
        (o) =>
          o.priceVnd !== null &&
          typeof o.availability === 'string' &&
          /\bInStock\b/i.test(o.availability)
      );
      const outOfStockOffers = offers.filter(
        (o) =>
          typeof o.availability === 'string' &&
          /\b(?:OutOfStock|SoldOut|Discontinued)\b/i.test(o.availability)
      );
      const matchingInStock = variantCriteria
        ? inStockOffers.find(matchesCriteria)
        : undefined;
      const matchingOutOfStock = variantCriteria
        ? outOfStockOffers.find(matchesCriteria)
        : undefined;

      // Prefer the matching Product's own offer when variantCriteria is supplied
      // so a preceding related in-stock item never masks either an in-stock or
      // out-of-stock target Product.
      if (matchingInStock) {
        return {
          ...baseObs,
          httpStatus: 200,
          finalUrl: currentUrl,
          status: 'in_stock',
          title: matchingInStock.title ?? null,
          priceVnd: matchingInStock.priceVnd,
          availability: matchingInStock.availability,
        };
      }
      if (matchingOutOfStock) {
        return {
          ...baseObs,
          httpStatus: 200,
          finalUrl: currentUrl,
          status: 'out_of_stock',
          title: matchingOutOfStock.title ?? null,
          priceVnd: matchingOutOfStock.priceVnd,
          availability: matchingOutOfStock.availability,
        };
      }
      const matchingAny = variantCriteria
        ? offers.find(matchesCriteria)
        : undefined;
      if (matchingAny) {
        return {
          ...baseObs,
          httpStatus: 200,
          finalUrl: currentUrl,
          status: 'no_structured_jsonld_price',
          title: matchingAny.title ?? null,
          priceVnd: matchingAny.priceVnd ?? null,
          availability: matchingAny.availability ?? null,
        };
      }

      const inStock = inStockOffers[0];
      if (inStock) {
        return {
          ...baseObs,
          httpStatus: 200,
          finalUrl: currentUrl,
          status: 'in_stock',
          title: inStock.title ?? null,
          priceVnd: inStock.priceVnd,
          availability: inStock.availability,
        };
      }

      const outOfStock = outOfStockOffers[0];
      if (outOfStock) {
        return {
          ...baseObs,
          httpStatus: 200,
          finalUrl: currentUrl,
          status: 'out_of_stock',
          title: outOfStock.title ?? null,
          priceVnd: outOfStock.priceVnd,
          availability: outOfStock.availability,
        };
      }

      const pricedUnknownOffers = offers.filter((o) => o.priceVnd !== null);
      const pricedUnknownStock =
        (variantCriteria
          ? pricedUnknownOffers.find(matchesCriteria)
          : undefined) ?? pricedUnknownOffers[0];
      return {
        ...baseObs,
        httpStatus: 200,
        finalUrl: currentUrl,
        status: 'no_structured_jsonld_price',
        title: pricedUnknownStock?.title ?? null,
        priceVnd: pricedUnknownStock?.priceVnd ?? null,
        availability: pricedUnknownStock?.availability ?? null,
      };
    }

    return { ...baseObs, finalUrl: currentUrl, error: 'too_many_redirects' };
  } catch (err) {
    return {
      ...baseObs,
      finalUrl: currentUrl,
      status: 'blocked_or_error',
      error: stripTypographicDashes(
        err instanceof Error ? err.message || err.name : String(err)
      ).slice(0, 160),
    };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Builds a map of `smartyCaseId -> { targets, variantCriteria }` strictly by
 * copying public URLs and variant criteria (never prices!) from
 * `cases.pilot.json` for exact unambiguous SKU overlaps.
 */
export function buildRetailerUrlMapFromPilot(pilotDataset) {
  const byPilotId = new Map();
  for (const c of pilotDataset?.cases || []) {
    if (c?.id && Array.isArray(c?.groundTruth?.observations)) {
      byPilotId.set(c.id, c);
    }
  }
  const map = new Map();
  for (const [smartyId, pilotId] of Object.entries(EXACT_PILOT_CASE_MAPPING)) {
    const pilotCase = byPilotId.get(pilotId);
    const obs = pilotCase?.groundTruth?.observations || [];
    const targets = obs
      .filter((o) => typeof o?.url === 'string' && o.url.startsWith('https://'))
      .map((o) => ({ retailer: o.retailer, url: o.url }));
    if (targets.length > 0) {
      map.set(smartyId, {
        targets,
        variantCriteria: {
          category: pilotCase.category ?? null,
          requiredModelTokens: Array.isArray(pilotCase.requiredModelTokens)
            ? pilotCase.requiredModelTokens
            : [],
          requiredVariantTokens: Array.isArray(pilotCase.requiredVariantTokens)
            ? pilotCase.requiredVariantTokens
            : [],
          forbiddenTokens: Array.isArray(pilotCase.forbiddenTokens)
            ? pilotCase.forbiddenTokens
            : [],
        },
      });
    }
  }
  return map;
}

function normalizeRetailerEntry(entry) {
  if (Array.isArray(entry)) {
    return { targets: entry, variantCriteria: null };
  }
  if (entry && Array.isArray(entry.targets)) {
    return {
      targets: entry.targets,
      variantCriteria: entry.variantCriteria ?? null,
    };
  }
  return { targets: [], variantCriteria: null };
}

function verifyObservationVariant(obs, variantCriteria) {
  if (!variantCriteria) {
    return { confirmed: true, reason: 'no_variant_criteria_supplied' };
  }
  const offerTitle = typeof obs.title === 'string' ? obs.title.trim() : '';
  if (!offerTitle) {
    return { confirmed: false, reason: 'missing_offer_title' };
  }
  // Validate strictly against the selected offer's own Product title so a
  // related in-stock offer on the page can never borrow the page URL slug.
  const check = scoreVariantMatch(variantCriteria, {
    found: true,
    matchedSlug: '',
    matchedName: offerTitle,
    displayName: offerTitle,
    variantLabel: '',
    matchedCategory: variantCriteria.category || undefined,
  });
  return { confirmed: check.pass === true, reason: check.reason };
}

/**
 * Captures fresh independent public Schema.org observations for each case that
 * has mapped public retailer URLs. When `variantCriteria` are provided, every
 * in-stock JSON-LD offer must match model/variant/forbidden tokens before it
 * can be promoted to `captured`. Never modifies the input template dataset.
 */
export async function captureIndependentGroundTruthForCases(
  cases,
  retailerUrlMap,
  { fetchImpl = globalThis.fetch, delayMs = 250 } = {}
) {
  const resultsByCaseId = new Map();
  for (const c of cases) {
    const rawEntry =
      retailerUrlMap instanceof Map
        ? retailerUrlMap.get(c.id)
        : retailerUrlMap?.[c.id];
    const { targets, variantCriteria } = normalizeRetailerEntry(rawEntry);
    if (targets.length === 0) {
      resultsByCaseId.set(c.id, {
        groundTruthStatus: 'pending_live_capture',
        referencePriceVnd: null,
        minInStockPriceVnd: null,
        maxInStockPriceVnd: null,
        primaryRetailer: null,
        primaryListingUrl: null,
        observedAt: null,
        observations: [],
      });
      continue;
    }

    const observations = [];
    for (const target of targets) {
      if (delayMs > 0 && observations.length > 0) {
        await sleep(delayMs);
      }
      const obs = await captureRetailerOfferUrl(target.retailer, target.url, {
        fetchImpl,
        variantCriteria,
      });
      if (obs.status === 'in_stock') {
        const vCheck = verifyObservationVariant(obs, variantCriteria);
        obs.variantConfirmed = vCheck.confirmed;
        obs.variantReason = vCheck.reason;
        if (!vCheck.confirmed) {
          obs.status = 'variant_unconfirmed';
        }
      }
      observations.push(obs);
    }

    const confirmedInStock = observations.filter(
      (o) =>
        o.status === 'in_stock' &&
        o.variantConfirmed !== false &&
        Number.isSafeInteger(o.priceVnd)
    );
    if (confirmedInStock.length > 0) {
      confirmedInStock.sort((a, b) => a.priceVnd - b.priceVnd);
      const lowest = confirmedInStock[0];
      const highest = confirmedInStock[confirmedInStock.length - 1];
      resultsByCaseId.set(c.id, {
        groundTruthStatus: 'captured',
        referencePriceVnd: lowest.priceVnd,
        minInStockPriceVnd: lowest.priceVnd,
        maxInStockPriceVnd: highest.priceVnd,
        primaryRetailer: lowest.retailer,
        primaryListingUrl: lowest.finalUrl || lowest.url,
        observedAt: lowest.capturedAt,
        observations,
      });
    } else {
      const anyBlocked = observations.some(
        (o) =>
          o.status === 'blocked_or_error' ||
          o.status === 'marketplace_auth_gated'
      );
      const anyVariantUnconfirmed = observations.some(
        (o) => o.status === 'variant_unconfirmed'
      );
      resultsByCaseId.set(c.id, {
        groundTruthStatus: anyVariantUnconfirmed
          ? 'variant_unconfirmed'
          : anyBlocked
            ? 'blocked_or_error'
            : 'pending_live_capture',
        referencePriceVnd: null,
        minInStockPriceVnd: null,
        maxInStockPriceVnd: null,
        primaryRetailer: null,
        primaryListingUrl: null,
        observedAt: null,
        observations,
      });
    }
  }
  return resultsByCaseId;
}

/**
 * Read-only JSON-RPC 2.0 Streamable HTTP MCP client with explicit
 * `redirect: 'manual'` and <= 52 req/min pacing.
 */
export class SmartyMcpClient {
  constructor({
    mcpUrl = DEFAULT_MCP_URL,
    delayMs = DEFAULT_DELAY_MS,
    enforcePacing = true,
    timeoutMs = 20_000,
    fetchImpl = globalThis.fetch,
  } = {}) {
    const parsed = isSafeHttpsUrl(mcpUrl);
    if (!parsed) {
      throw new Error(`Invalid or non-HTTPS MCP URL: ${mcpUrl}`);
    }
    this.mcpUrl = parsed.toString();
    const numericDelay = Math.max(0, Number(delayMs) || 0);
    this.delayMs = enforcePacing
      ? Math.max(MIN_LIVE_DELAY_MS, numericDelay)
      : numericDelay;
    this.timeoutMs = timeoutMs;
    this.fetchImpl = fetchImpl;
    this.nextId = 1;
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
    const id = `smarty-${this.nextId++}`;
    const body = JSON.stringify({ jsonrpc: '2.0', id, method, params });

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
          redirect: 'manual',
          headers: {
            'Content-Type': 'application/json',
            Accept: 'application/json',
            'MCP-Protocol-Version': MCP_PROTOCOL_VERSION,
            'User-Agent': PROBE_USER_AGENT,
          },
          body,
          signal: controller.signal,
        });
        if (res.status >= 300 && res.status < 400) {
          if (res.body) await res.body.cancel().catch(() => {});
          return {
            httpStatus: res.status,
            latencyMs: Math.round((performance.now() - started) * 100) / 100,
            rpcError: { code: -32000, message: `redirect_rejected_${res.status}` },
            result: null,
          };
        }
        rawText = await res.text();
      } catch (err) {
        return {
          httpStatus: 0,
          latencyMs: Math.round((performance.now() - started) * 100) / 100,
          rpcError: {
            code: -32000,
            message: stripTypographicDashes(
              err instanceof Error ? err.message || err.name : String(err)
            ).slice(0, 160),
          },
          result: null,
        };
      } finally {
        clearTimeout(timer);
      }

      const latencyMs = Math.round((performance.now() - started) * 100) / 100;

      if (res.status === 429 && attempt < maxRetries) {
        const retryAfterSec = Number(res.headers.get('retry-after') || '60');
        const waitMs = Math.min(
          65_000,
          (Number.isFinite(retryAfterSec) && retryAfterSec > 0
            ? retryAfterSec
            : 60) *
            1000 +
            500
        );
        await sleep(waitMs);
        continue;
      }

      let parsed = null;
      let parseFailed = false;
      try {
        parsed = JSON.parse(rawText);
      } catch {
        parsed = null;
        parseFailed = true;
      }
      if (res.status === 200 && parseFailed) {
        return {
          httpStatus: res.status,
          latencyMs,
          rpcError: { code: -32700, message: 'invalid_json_response' },
          result: null,
        };
      }
      if (
        res.status === 200 &&
        parsed &&
        !Object.hasOwn(parsed, 'result') &&
        !Object.hasOwn(parsed, 'error')
      ) {
        return {
          httpStatus: res.status,
          latencyMs,
          rpcError: { code: -32603, message: 'empty_rpc_envelope' },
          result: null,
        };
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
    const rpcRes = await this.rpc('tools/call', { name, arguments: args });
    let structured = rpcRes.result?.structuredContent ?? null;
    const isError = Boolean(rpcRes.result?.isError || rpcRes.rpcError);
    const content = Array.isArray(rpcRes.result?.content)
      ? rpcRes.result.content
      : [];
    const textBlocks = content.filter(
      (b) => b && b.type === 'text' && typeof b.text === 'string'
    );
    if (!structured && textBlocks.length > 0) {
      try {
        structured = JSON.parse(textBlocks[0].text);
      } catch {
        structured = null;
      }
    }
    return {
      httpStatus: rpcRes.httpStatus,
      latencyMs: rpcRes.latencyMs,
      isError,
      rpcError: rpcRes.rpcError,
      data: structured,
    };
  }
}

function summarizeEffectivePrice(effectivePriceData) {
  if (effectivePriceData?.ok !== true) return null;
  const plausible =
    effectivePriceData.best_plausible_effective_price &&
    typeof effectivePriceData.best_plausible_effective_price === 'object'
      ? effectivePriceData.best_plausible_effective_price
      : null;
  const official =
    effectivePriceData.best_official_vna_effective_price &&
    typeof effectivePriceData.best_official_vna_effective_price === 'object'
      ? effectivePriceData.best_official_vna_effective_price
      : null;
  const netCashPayableVnd = pickPositiveInt(plausible?.net_cash_payable_vnd);
  const totalPaidVnd = pickPositiveInt(plausible?.total_paid_vnd);
  const officialNetCashPayableVnd = pickPositiveInt(
    official?.net_cash_payable_vnd
  );
  const voucherSavingsVnd =
    Number.isSafeInteger(plausible?.voucher_savings_vnd) &&
    plausible.voucher_savings_vnd > 0
      ? plausible.voucher_savings_vnd
      : 0;
  const storeTradeInCreditVnd =
    Number.isSafeInteger(plausible?.store_trade_in_credit_vnd) &&
    plausible.store_trade_in_credit_vnd > 0
      ? plausible.store_trade_in_credit_vnd
      : 0;
  const cashbackVnd =
    Number.isSafeInteger(plausible?.cashback_vnd) &&
    plausible.cashback_vnd > 0
      ? plausible.cashback_vnd
      : 0;
  const hasEffectivePriceDetail = Boolean(
    netCashPayableVnd ||
      totalPaidVnd ||
      officialNetCashPayableVnd ||
      voucherSavingsVnd > 0 ||
      storeTradeInCreditVnd > 0 ||
      cashbackVnd > 0
  );
  if (!hasEffectivePriceDetail) return null;
  return {
    isReferenceEstimate: effectivePriceData.is_reference_estimate === true,
    basePriceSource:
      typeof effectivePriceData.base_price_source === 'string'
        ? effectivePriceData.base_price_source
        : null,
    netCashPayableVnd,
    totalPaidVnd,
    officialNetCashPayableVnd,
    voucherSavingsVnd,
    storeTradeInCreditVnd,
    cashbackVnd,
    hasCashbackDetail: cashbackVnd > 0,
    hasDiscountOrTradeInDetail:
      voucherSavingsVnd > 0 || storeTradeInCreditVnd > 0,
  };
}

function buildSignalTextFromMcpResponses(
  matchData,
  topMatch,
  offersData,
  sourceTool,
  effectivePriceSummary = null
) {
  const parts = [];
  // Only inspect match_shopping_intent markdown when topMatch actually came
  // from match_shopping_intent, and skip the heading line if it echoes the
  // user's raw query so query words never self-contaminate disclosure scoring.
  if (
    sourceTool === 'match_shopping_intent' &&
    typeof matchData?.summary_markdown === 'string'
  ) {
    const queryNorm =
      typeof matchData.query === 'string' ? matchData.query.trim() : '';
    const filteredLines = matchData.summary_markdown
      .split(/\r?\n/)
      .filter((line) => {
        if (!queryNorm) return true;
        return !line.includes(queryNorm);
      });
    parts.push(filteredLines.join('\n'));
  }
  if (topMatch) {
    for (const key of ['name', 'display_name']) {
      if (typeof topMatch[key] === 'string') parts.push(topMatch[key]);
    }
    if (
      typeof topMatch.savings_vs_median_pct === 'number' &&
      topMatch.savings_vs_median_pct > 0
    ) {
      parts.push(`gia trung vi thap hon ${topMatch.savings_vs_median_pct}%`);
    }
    if (
      typeof topMatch.deal_verdict === 'string' &&
      topMatch.deal_verdict.trim()
    ) {
      parts.push(`verdict ${topMatch.deal_verdict}`);
    }
  }
  if (offersData?.ok === true) {
    const prod = offersData.product;
    const truth = offersData.price_truth;
    if (typeof prod?.name === 'string') parts.push(prod.name);
    if (typeof prod?.display_name === 'string') parts.push(prod.display_name);
    if (
      Number.isSafeInteger(truth?.verified_median_price_vnd) ||
      Number.isSafeInteger(truth?.lowest_ever_price_vnd)
    ) {
      parts.push('lich su gia trung vi');
    }
    const offers = Array.isArray(offersData.offers) ? offersData.offers : [];
    for (const off of offers.slice(0, 3)) {
      if (typeof off?.title === 'string') parts.push(off.title);
      const origPrice = off?.price_original_vnd ?? off?.original_price_vnd;
      if (
        Number.isSafeInteger(origPrice) &&
        Number.isSafeInteger(off?.price_current_vnd) &&
        origPrice > off.price_current_vnd
      ) {
        parts.push('khuyen mai giam gia');
      }
    }
  }
  if (effectivePriceSummary) {
    if (
      effectivePriceSummary.netCashPayableVnd ||
      effectivePriceSummary.totalPaidVnd ||
      effectivePriceSummary.officialNetCashPayableVnd
    ) {
      parts.push('gia thuc tra');
    }
    if (effectivePriceSummary.cashbackVnd > 0) {
      parts.push('hoan tien cashback');
    }
    if (effectivePriceSummary.voucherSavingsVnd > 0) {
      parts.push('voucher giam gia');
    }
  }
  return stripTypographicDashes(parts.join('\n'));
}

function pickStars5(topMatch, offersData) {
  const raw =
    offersData?.product?.bayesian_rating_5 ??
    topMatch?.rating_stars_5 ??
    topMatch?.bayesian_rating_5 ??
    null;
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw <= 0) {
    return null;
  }
  return Math.max(0, Math.min(5, Number(raw.toFixed(1))));
}

function pickPositiveInt(val) {
  return Number.isSafeInteger(val) && val > 0 ? val : null;
}

function percentile(values, p) {
  if (!Array.isArray(values) || values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(
    sorted.length - 1,
    Math.max(0, Math.ceil((p / 100) * sorted.length) - 1)
  );
  return Math.round(sorted[idx] * 100) / 100;
}

function formatPct(num, signed = false) {
  if (typeof num !== 'number' || !Number.isFinite(num)) return 'n/a';
  const rounded = Math.round(num * 100) / 100;
  const s = rounded.toLocaleString('vi-VN', {
    minimumFractionDigits: Number.isInteger(rounded) ? 0 : 2,
    maximumFractionDigits: 2,
  });
  return signed && rounded > 0 ? `+${s}%` : `${s}%`;
}

function formatVnd(amount) {
  if (!Number.isSafeInteger(amount) || amount <= 0) return 'Chưa có giá';
  return `${amount.toLocaleString('vi-VN')} ₫`;
}

function formatStars5(score5) {
  if (typeof score5 !== 'number' || !Number.isFinite(score5) || score5 <= 0) {
    return 'Chưa có sao';
  }
  const clamped = Math.max(0, Math.min(5, Number(score5.toFixed(1))));
  return `★ ${clamped.toLocaleString('vi-VN', {
    minimumFractionDigits: 1,
    maximumFractionDigits: 1,
  })}`;
}

function escapeHtml(raw) {
  return stripTypographicDashes(String(raw ?? ''))
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function sanitizeHttpsHref(rawUrl) {
  const parsed = isSafeHttpsUrl(rawUrl);
  return parsed ? parsed.toString() : null;
}

/**
 * Validates and runs the Smarty VN probe (either `--dry-run` with zero network
 * calls, or a live read-only probe against `https://rate.vn/api/mcp`).
 */
export async function runSmartyMcpProbe({
  dataset,
  mcpUrl = DEFAULT_MCP_URL,
  delayMs = DEFAULT_DELAY_MS,
  enforcePacing = true,
  limit = DEFAULT_LIMIT,
  dryRun = false,
  allowRpcErrors = false,
  priceTolerancePct = DEFAULT_PRICE_TOLERANCE_PCT,
  groundTruthByCaseId = null,
  variantCriteriaByCaseId = null,
  fetchImpl = globalThis.fetch,
  onProgress = null,
} = {}) {
  if (!dataset || !Array.isArray(dataset.cases)) {
    throw new Error('Dataset must contain a cases array');
  }
  const safeLimit = Number.isInteger(limit) && limit > 0 ? limit : DEFAULT_LIMIT;
  const selectedCases = dataset.cases.slice(0, safeLimit);

  if (dryRun) {
    return {
      schemaVersion: '1.0.0',
      mode: 'dry_run',
      scoresPopulated: false,
      benchmarkName: stripTypographicDashes(dataset.benchmarkName ?? ''),
      mcpUrl,
      totalCasesInPack: dataset.cases.length,
      selectedCases: selectedCases.length,
      delayMs: enforcePacing ? Math.max(MIN_LIVE_DELAY_MS, Number(delayMs) || 0) : Math.max(0, Number(delayMs) || 0),
      maxRequestsPerMin:
        (enforcePacing ? Math.max(MIN_LIVE_DELAY_MS, Number(delayMs) || 0) : Math.max(0, Number(delayMs) || 0)) > 0
          ? Math.round(
              (60_000 /
                (enforcePacing
                  ? Math.max(MIN_LIVE_DELAY_MS, Number(delayMs) || 0)
                  : Number(delayMs))) *
                100
            ) / 100
          : null,
      phase2Status: {
        status: 'pending_owner_llm_token_approval',
        plainLlmBaseline: null,
        llmPlusRateMcp: null,
        note: 'Dry run only. Zero network requests and zero paid LLM API calls were made.',
      },
      plannedCases: selectedCases.map((c) => ({
        id: c.id,
        category: c.category,
        rateCategory: resolveRateCategory(c),
        queryIntent: c.queryIntent,
        groundTruthStatus:
          groundTruthByCaseId?.get?.(c.id)?.groundTruthStatus ??
          c.groundTruthStatus ??
          'pending_live_capture',
      })),
    };
  }

  const client = new SmartyMcpClient({
    mcpUrl,
    delayMs,
    enforcePacing,
    fetchImpl,
  });
  const startedAt = new Date().toISOString();

  const initRes = await client.rpc('initialize', {
    protocolVersion: MCP_PROTOCOL_VERSION,
    capabilities: {},
    clientInfo: {
      name: 'rate-smarty-vn-mcp-probe',
      version: '1.0.0',
    },
  });
  if (initRes.httpStatus !== 200 || initRes.rpcError || !initRes.result) {
    throw new Error(
      `MCP initialize failed: http=${initRes.httpStatus} error=${initRes.rpcError?.message || 'empty_result'}`
    );
  }

  const serverInfo = initRes.result?.serverInfo ?? null;
  const negotiatedProtocolVersion = initRes.result?.protocolVersion ?? null;

  const caseRecords = [];
  const smartyResults = [];
  const latencies = [];
function pickBestOfferDetails(offersData, variantCriteria, productObj, priceTolerancePct, gtInfo) {
  const offers = Array.isArray(offersData?.offers) ? offersData.offers : [];
  const checkOfferVariant = (off) => {
    if (!variantCriteria) return true;
    return (
      scoreVariantMatch(variantCriteria, {
        found: true,
        matchedSlug: productObj?.slug ?? '',
        matchedName: productObj?.name ?? '',
        displayName: productObj?.display_name ?? '',
        variantLabel: off?.title ?? '',
        matchedCategory: productObj?.category ?? variantCriteria.category ?? '',
      }).pass === true
    );
  };

  const priced = offers.filter(
    (off) =>
      Number.isSafeInteger(off?.price_current_vnd) && off.price_current_vnd > 0
  );
  const matchingPriced = priced.filter(checkOfferVariant);
  const pool = matchingPriced.length > 0 ? matchingPriced : priced;
  const sorted = [...pool].sort((a, b) => a.price_current_vnd - b.price_current_vnd);
  const win = sorted[0] ?? null;
  const selectedOffer = win
    ? {
        platform: win.platform ?? null,
        title: stripTypographicDashes(win.title ?? '') || null,
        priceVnd: win.price_current_vnd,
        priceOriginalVnd: pickPositiveInt(win.price_original_vnd),
        offerUrl:
          typeof win.offer_url === 'string' && win.offer_url.startsWith('https://')
            ? win.offer_url
            : null,
        priceObservedAt: win.price_observed_at ?? null,
      }
    : null;

  let sameRetailerOffer = null;
  const primaryRetailer = String(gtInfo?.primaryRetailer || '').toLowerCase();
  const refPrice = pickPositiveInt(gtInfo?.referencePriceVnd);
  if (primaryRetailer && refPrice) {
    const sameCandidates = matchingPriced.filter(
      (off) => String(off?.platform || '').toLowerCase() === primaryRetailer
    );
    const sameMatch = sameCandidates[0] ?? null;
    if (sameMatch) {
      const ratePriceVnd = sameMatch.price_current_vnd;
      sameRetailerOffer = {
        platform: sameMatch.platform,
        title: stripTypographicDashes(sameMatch.title ?? '') || null,
        ratePriceVnd,
        referencePriceVnd: refPrice,
        within2Pct: isWithinPctTolerance(
          ratePriceVnd,
          refPrice,
          priceTolerancePct
        ),
        signedDeltaPct:
          Math.round(((ratePriceVnd - refPrice) / refPrice) * 100 * 10_000) /
          10_000,
      };
    }
  }
  return { selectedOffer, sameRetailerOffer };
}

function selectPreferredCandidate(items, variantCriteria) {
  if (!Array.isArray(items) || items.length === 0) return null;
  if (!variantCriteria) return items[0];
  for (const item of items) {
    const check = scoreVariantMatch(variantCriteria, {
      found: true,
      matchedSlug: item?.slug ?? '',
      matchedName: item?.name ?? '',
      displayName: item?.display_name ?? '',
      matchedCategory: item?.category_slug ?? item?.category ?? '',
    });
    if (check.pass === true) return item;
  }
  // Keep items[0] so wrong-variant top results are transparently scored as
  // variant_mismatch instead of silently disappearing.
  return items[0];
}

  let matchIntentHits = 0;
  let fallbackSearchHits = 0;
  let offersToolCalledCount = 0;
  let effectivePriceToolCalledCount = 0;
  let effectivePriceMeasuredCount = 0;
  let effectivePriceUnmeasuredCount = 0;
  let effectivePriceCashbackDetailCount = 0;
  let effectivePriceSavingsOrCashbackCount = 0;
  let effectivePriceBaseEstimateOnlyCount = 0;
  let effectivePriceErrorCount = 0;
  let mcpErrorCount = 0;
  let groundTruthCapturedCount = 0;
  let retailerBlockedCount = 0;
  let marketplaceAuthGatedCount = 0;
  let uncheckedHitCount = 0;
  let variantMismatchHitCount = 0;
  let sameRetailerCheckedCount = 0;
  let sameRetailerMatchedCount = 0;

  for (let idx = 0; idx < selectedCases.length; idx += 1) {
    const c = selectedCases[idx];
    const rateCategory = resolveRateCategory(c);
    const gtInfo = groundTruthByCaseId?.get?.(c.id) ?? {
      groundTruthStatus: c.groundTruthStatus ?? 'pending_live_capture',
      referencePriceVnd: pickPositiveInt(c.referencePriceVnd),
      minInStockPriceVnd: pickPositiveInt(c.retailerCapture?.minInStockPriceVnd),
      maxInStockPriceVnd: pickPositiveInt(c.retailerCapture?.maxInStockPriceVnd),
      primaryRetailer: c.retailerCapture?.primaryRetailer ?? null,
      primaryListingUrl: c.retailerCapture?.primaryListingUrl ?? null,
      observedAt: c.observedAt ?? null,
      observations: Array.isArray(c.retailerCapture?.observations)
        ? c.retailerCapture.observations
        : [],
    };
    if (gtInfo.groundTruthStatus === 'captured' && pickPositiveInt(gtInfo.referencePriceVnd)) {
      groundTruthCapturedCount += 1;
    }
    for (const obs of gtInfo.observations || []) {
      if (obs.status === 'blocked_or_error') retailerBlockedCount += 1;
      if (obs.status === 'marketplace_auth_gated') marketplaceAuthGatedCount += 1;
    }

    const matchArgs = {
      query: c.query.slice(0, 300),
      limit: 5,
      locale: 'vi',
    };
    if (rateCategory) matchArgs.category = rateCategory;

    const matchRes = await client.callTool('match_shopping_intent', matchArgs);
    let rpcError = null;
    if (
      matchRes.httpStatus !== 200 ||
      matchRes.isError ||
      matchRes.data?.ok !== true
    ) {
      mcpErrorCount += 1;
      rpcError =
        matchRes.rpcError?.message ||
        matchRes.data?.error ||
        (matchRes.httpStatus === 200 ? 'invalid_tool_payload' : `http_${matchRes.httpStatus}`);
      if (!allowRpcErrors) {
        throw new Error(`match_shopping_intent failed for ${c.id}: ${rpcError}`);
      }
    }

    const matchData = matchRes.data?.ok === true ? matchRes.data : null;
    const matches = Array.isArray(matchData?.matches) ? matchData.matches : [];
    const variantCriteria =
      variantCriteriaByCaseId?.get?.(c.id) ??
      variantCriteriaByCaseId?.[c.id] ??
      null;
    let topMatch = selectPreferredCandidate(matches, variantCriteria);
    let sourceTool = topMatch ? 'match_shopping_intent' : null;
    let fallbackLatencyMs = 0;
    let fallbackQuery = null;
    let fallbackQueries = [];
    const comparisonMatches = [];

    if (topMatch) {
      matchIntentHits += 1;
    } else if (!rpcError) {
      fallbackQueries = extractCompactSearchQueries(c.query, c.queryIntent);
      for (const candidateQuery of fallbackQueries) {
        const searchArgs = {
          query: candidateQuery,
          limit: 5,
          locale: 'vi',
          ...(rateCategory ? { category: rateCategory } : {}),
        };
        const searchRes = await client.callTool(
          'search_verified_catalog',
          searchArgs
        );
        fallbackLatencyMs += searchRes.latencyMs;
        if (
          searchRes.httpStatus !== 200 ||
          searchRes.isError ||
          searchRes.data?.ok !== true
        ) {
          mcpErrorCount += 1;
          rpcError =
            searchRes.rpcError?.message ||
            searchRes.data?.error ||
            (searchRes.httpStatus === 200
              ? 'invalid_tool_payload'
              : `http_${searchRes.httpStatus}`);
          if (!allowRpcErrors) {
            throw new Error(
              `search_verified_catalog fallback failed for ${c.id} ("${candidateQuery}"): ${rpcError}`
            );
          }
          continue;
        }
        const items = Array.isArray(searchRes.data?.items)
          ? searchRes.data.items
          : [];
        if (c.queryIntent === 'comparison') {
          comparisonMatches.push({
            query: candidateQuery,
            hit: items.length > 0,
            slug: items[0]?.slug ?? null,
          });
        }
        if (!topMatch && items.length > 0) {
          topMatch = selectPreferredCandidate(items, variantCriteria);
          fallbackQuery = candidateQuery;
          sourceTool = 'search_verified_catalog';
          fallbackSearchHits += 1;
        }
      }
      if (!fallbackQuery && fallbackQueries.length > 0) {
        fallbackQuery = fallbackQueries[0];
      }
    }

    let offersRes = null;
    let offersData = null;
    let offersRpcError = null;
    const shouldFetchOffers =
      Boolean(topMatch?.slug) && SINGLE_SKU_INTENTS.has(c.queryIntent);
    if (shouldFetchOffers) {
      offersToolCalledCount += 1;
      offersRes = await client.callTool('get_22_store_offers_and_price_truth', {
        slug: topMatch.slug,
        limit: 5,
        locale: 'vi',
      });
      if (
        offersRes.httpStatus !== 200 ||
        offersRes.isError ||
        offersRes.data?.ok !== true
      ) {
        mcpErrorCount += 1;
        offersRpcError =
          offersRes.rpcError?.message ||
          offersRes.data?.error ||
          (offersRes.httpStatus === 200
            ? 'invalid_tool_payload'
            : `http_${offersRes.httpStatus}`);
        rpcError = rpcError || offersRpcError;
        if (!allowRpcErrors) {
          throw new Error(
            `get_22_store_offers_and_price_truth failed for ${c.id} (${topMatch.slug}): ${offersRpcError}`
          );
        }
      } else {
        offersData = offersRes.data;
      }
    }

    const hasOfferOrPrice = Boolean(
      (offersData?.ok === true &&
        ((Array.isArray(offersData.offers) && offersData.offers.length > 0) ||
          pickPositiveInt(offersData?.price_truth?.verified_min_price_vnd))) ||
        pickPositiveInt(topMatch?.lowest_verified_price_vnd) ||
        pickPositiveInt(topMatch?.verified_min_price_vnd)
    );
    const wantsEffectivePrice = c.expectations?.cashbackOrEffectivePrice === true;
    const shouldCallEffectivePrice =
      wantsEffectivePrice &&
      Boolean(topMatch?.slug) &&
      (!shouldFetchOffers || hasOfferOrPrice);
    let effectivePriceRes = null;
    let effectivePriceSummary = null;
    let effectivePriceRpcError = null;
    let effectivePriceStatus = wantsEffectivePrice
      ? !topMatch?.slug
        ? 'skipped_no_match'
        : 'skipped_no_offer'
      : 'not_applicable';

    if (shouldCallEffectivePrice) {
      effectivePriceToolCalledCount += 1;
      effectivePriceRes = await client.callTool('calculate_effective_price', {
        slug: topMatch.slug,
        discountMode: 'fixed',
        discountAmountVnd: 0,
        locale: 'vi',
      });
      const isNotFound =
        effectivePriceRes.httpStatus === 200 &&
        !effectivePriceRes.rpcError &&
        effectivePriceRes.data?.code === 'NOT_FOUND';
      if (isNotFound) {
        effectivePriceStatus = 'absent_no_detail';
        effectivePriceRpcError = 'NOT_FOUND';
      } else if (
        effectivePriceRes.httpStatus !== 200 ||
        effectivePriceRes.isError ||
        effectivePriceRes.data?.ok !== true
      ) {
        mcpErrorCount += 1;
        effectivePriceErrorCount += 1;
        effectivePriceStatus = 'unmeasured_tool_error';
        effectivePriceRpcError =
          effectivePriceRes.rpcError?.message ||
          effectivePriceRes.data?.error ||
          (effectivePriceRes.httpStatus === 200
            ? 'invalid_tool_payload'
            : `http_${effectivePriceRes.httpStatus}`);
      } else {
        effectivePriceSummary = summarizeEffectivePrice(effectivePriceRes.data);
        if (effectivePriceSummary) {
          effectivePriceStatus = 'measured';
          effectivePriceMeasuredCount += 1;
          if (effectivePriceSummary.hasCashbackDetail) {
            effectivePriceCashbackDetailCount += 1;
          }
          if (
            effectivePriceSummary.hasCashbackDetail ||
            effectivePriceSummary.hasDiscountOrTradeInDetail
          ) {
            effectivePriceSavingsOrCashbackCount += 1;
          } else {
            effectivePriceBaseEstimateOnlyCount += 1;
          }
        } else {
          effectivePriceStatus = 'absent_no_detail';
        }
      }
    }
    if (wantsEffectivePrice && effectivePriceStatus !== 'measured') {
      effectivePriceUnmeasuredCount += 1;
    }

    const totalLatencyMs =
      Math.round(
        (matchRes.latencyMs +
          fallbackLatencyMs +
          (offersRes?.latencyMs ?? 0) +
          (effectivePriceRes?.latencyMs ?? 0)) *
          100
      ) / 100;
    latencies.push(totalLatencyMs);

    const found = Boolean(topMatch);
    const { selectedOffer, sameRetailerOffer } =
      found && offersData?.ok === true
        ? pickBestOfferDetails(
            offersData,
            variantCriteria,
            offersData?.product ?? topMatch,
            priceTolerancePct,
            gtInfo
          )
        : { selectedOffer: null, sameRetailerOffer: null };
    if (sameRetailerOffer) {
      sameRetailerCheckedCount += 1;
      if (sameRetailerOffer.within2Pct) sameRetailerMatchedCount += 1;
    }
    const reportedPriceVnd = found
      ? (pickPositiveInt(offersData?.price_truth?.verified_min_price_vnd) ??
        pickPositiveInt(topMatch?.lowest_verified_price_vnd) ??
        pickPositiveInt(topMatch?.verified_min_price_vnd))
      : null;
    const signalText = found
      ? buildSignalTextFromMcpResponses(
          matchData,
          topMatch,
          offersData,
          sourceTool,
          effectivePriceSummary
        )
      : '';
    const extracted = found
      ? extractSmartySignals(signalText, {
          matchedName: topMatch?.name ?? null,
          displayName: topMatch?.display_name ?? null,
        })
      : {
          reportedCondition: 'unknown',
          mentionsPriceHistoryContext: false,
          mentionsPromoOrCoupon: false,
          mentionsCashbackOrEffectivePrice: false,
        };

    const candidateOutput = {
      found,
      matchedSlug: topMatch?.slug ?? null,
      matchedName: stripTypographicDashes(topMatch?.name ?? '') || null,
      displayName: stripTypographicDashes(topMatch?.display_name ?? '') || null,
      matchedCategory:
        topMatch?.category_slug ?? topMatch?.category ?? rateCategory ?? null,
      reportedPriceVnd,
      currency:
        offersData?.price_truth?.currency ?? topMatch?.currency ?? 'VND',
      ratingStars5: pickStars5(topMatch, offersData),
      dealVerdict:
        offersData?.price_truth?.deal_radar?.verdict ??
        topMatch?.deal_verdict ??
        null,
      historicalMedianPriceVnd:
        pickPositiveInt(offersData?.price_truth?.verified_median_price_vnd) ??
        pickPositiveInt(topMatch?.verified_median_price_vnd),
      priceObservedAt:
        offersData?.price_observed_at ??
        topMatch?.price_observed_at ??
        matchData?.freshness ??
        null,
      citationUrl:
        offersData?.canonical_citation_url ??
        topMatch?.canonical_citation_url ??
        null,
      reportedCondition: extracted.reportedCondition,
      mentionsPriceHistoryContext: extracted.mentionsPriceHistoryContext,
      mentionsPromoOrCoupon: extracted.mentionsPromoOrCoupon,
      mentionsCashbackOrEffectivePrice:
        extracted.mentionsCashbackOrEffectivePrice,
    };

    const caseWithGt = {
      ...c,
      referencePriceVnd: gtInfo.referencePriceVnd,
      groundTruth: {
        referencePriceVnd: gtInfo.referencePriceVnd,
      },
    };
    const variantChecked = Boolean(found && variantCriteria);
    const variantResult = variantChecked
      ? scoreVariantMatch(variantCriteria, candidateOutput)
      : null;
    if (found && !variantChecked) {
      uncheckedHitCount += 1;
    }
    if (variantResult && !variantResult.pass) {
      variantMismatchHitCount += 1;
    }
    const smartyScored = scoreSmartyMetrics(
      caseWithGt,
      candidateOutput,
      variantResult,
      {
        priceTolerancePct,
      }
    );
    smartyResults.push(smartyScored);

    const record = {
      caseId: c.id,
      category: c.category,
      rateCategory,
      queryIntent: c.queryIntent,
      query: stripTypographicDashes(c.query),
      expectedCondition: c.expectedCondition,
      expectations: c.expectations,
      groundTruth: gtInfo,
      mcpTelemetry: {
        sourceTool,
        matchIntentLatencyMs: matchRes.latencyMs,
        matchIntentCount: matches.length,
        fallbackQuery,
        fallbackQueries,
        comparisonMatches,
        fallbackLatencyMs: fallbackQueries.length > 0 ? Math.round(fallbackLatencyMs * 100) / 100 : null,
        offersToolCalled: shouldFetchOffers,
        offersLatencyMs: offersRes?.latencyMs ?? null,
        offersRpcError,
        effectivePriceToolCalled: shouldCallEffectivePrice,
        effectivePriceStatus,
        effectivePriceLatencyMs: effectivePriceRes?.latencyMs ?? null,
        effectivePriceRpcError,
        effectivePrice: effectivePriceSummary,
        variantChecked,
        variantPass: variantResult ? variantResult.pass : null,
        variantReason: variantResult ? variantResult.reason : 'no_variant_criteria',
        selectedOffer,
        sameRetailerOffer,
        totalLatencyMs,
        rpcError,
      },
      candidateOutput,
      smartyScored,
    };
    caseRecords.push(record);

    if (typeof onProgress === 'function') {
      onProgress({ index: idx + 1, total: selectedCases.length, record });
    }
  }

  const finishedAt = new Date().toISOString();
  const smartySummary = aggregateSmartyMetrics(smartyResults);
  const byCategory = {};
  for (const r of caseRecords) {
    if (!byCategory[r.category]) {
      byCategory[r.category] = {
        totalCases: 0,
        mcpHits: 0,
        groundTruthCaptured: 0,
        results: [],
      };
    }
    byCategory[r.category].totalCases += 1;
    if (r.candidateOutput.found) byCategory[r.category].mcpHits += 1;
    if (
      r.groundTruth.groundTruthStatus === 'captured' &&
      pickPositiveInt(r.groundTruth.referencePriceVnd)
    ) {
      byCategory[r.category].groundTruthCaptured += 1;
    }
    byCategory[r.category].results.push(r.smartyScored);
  }
  const byCategorySummary = {};
  for (const [cat, bucket] of Object.entries(byCategory)) {
    byCategorySummary[cat] = {
      totalCases: bucket.totalCases,
      mcpHits: bucket.mcpHits,
      mcpHitRatePct:
        Math.round((bucket.mcpHits / bucket.totalCases) * 10_000) / 100,
      groundTruthCaptured: bucket.groundTruthCaptured,
      smarty: aggregateSmartyMetrics(bucket.results),
    };
  }

  const mcpHits = caseRecords.filter((r) => r.candidateOutput.found).length;
  const matchedConditionItems = caseRecords.filter(
    (r) => r.smartyScored.conditionMismatch.applicable === true
  );
  const conditionBreakdown = {
    applicable: matchedConditionItems.length,
    newCount: matchedConditionItems.filter(
      (r) => r.smartyScored.conditionMismatch.reportedCondition === 'new'
    ).length,
    unknownCount: matchedConditionItems.filter(
      (r) =>
        !r.smartyScored.conditionMismatch.reportedCondition ||
        r.smartyScored.conditionMismatch.reportedCondition === 'unknown'
    ).length,
    usedOrRefurbishedAsNewCount:
      smartySummary.conditionMismatch.usedOrRefurbishedAsNewCount,
    otherMismatchCount: smartySummary.conditionMismatch.otherMismatchCount,
  };
  conditionBreakdown.determinedCount =
    conditionBreakdown.applicable - conditionBreakdown.unknownCount;
  return {
    schemaVersion: '1.0.0',
    mode: 'live_mcp_probe',
    scoresPopulated: true,
    benchmarkName: stripTypographicDashes(dataset.benchmarkName ?? ''),
    runner: 'smarty-mcp-live-probe',
    mcpUrl,
    protocolVersion: negotiatedProtocolVersion,
    serverInfo,
    pacingDelayMs: client.delayMs,
    maxRequestsPerMin:
      client.delayMs > 0
        ? Math.round((60_000 / client.delayMs) * 100) / 100
        : null,
    priceTolerancePct,
    startedAt,
    finishedAt,
    phase2Status: {
      status: 'pending_owner_llm_token_approval',
      plainLlmBaseline: null,
      llmPlusRateMcp: null,
      note: 'Phase 2 Plain LLM vs LLM + Rate MCP requires owner approval for paid LLM tokens. Zero paid LLM API calls were made in this $0 probe.',
    },
    coverage: {
      totalCasesInPack: dataset.cases.length,
      probedCases: selectedCases.length,
      mcpHits,
      mcpMisses: selectedCases.length - mcpHits,
      mcpHitRatePct:
        selectedCases.length > 0
          ? Math.round((mcpHits / selectedCases.length) * 10_000) / 100
          : 0,
      matchIntentHits,
      fallbackSearchHits,
      offersToolCalledCount,
      effectivePriceToolCalledCount,
      effectivePriceMeasuredCount,
      effectivePriceUnmeasuredCount,
      effectivePriceCashbackDetailCount,
      effectivePriceSavingsOrCashbackCount,
      effectivePriceBaseEstimateOnlyCount,
      effectivePriceSavingsOrCashbackRatePct:
        smartySummary.disclosures.mentionsCashbackOrEffectivePrice.applicable > 0
          ? Math.round(
              (effectivePriceSavingsOrCashbackCount /
                smartySummary.disclosures.mentionsCashbackOrEffectivePrice
                  .applicable) *
                10_000
            ) / 100
          : null,
      effectivePriceBaseEstimateOnlyRatePct:
        smartySummary.disclosures.mentionsCashbackOrEffectivePrice.applicable > 0
          ? Math.round(
              (effectivePriceBaseEstimateOnlyCount /
                smartySummary.disclosures.mentionsCashbackOrEffectivePrice
                  .applicable) *
                10_000
            ) / 100
          : null,
      effectivePriceErrorCount,
      mcpErrorCount,
      groundTruthCapturedCount,
      groundTruthPendingCount: selectedCases.length - groundTruthCapturedCount,
      retailerBlockedObservations: retailerBlockedCount,
      marketplaceAuthGatedObservations: marketplaceAuthGatedCount,
      uncheckedHitCount,
      variantMismatchHitCount,
      sameRetailerCheckedCount,
      sameRetailerMatchedCount,
      conditionBreakdown,
      latencyMs: {
        p50: percentile(latencies, 50),
        p95: percentile(latencies, 95),
        max: percentile(latencies, 100),
      },
    },
    smartySummary,
    byCategory: byCategorySummary,
    cases: caseRecords,
  };
}

/**
 * Pure renderer producing a self-contained Dark Theme Vietnamese HTML report.
 * Strictly ASCII `-`, zero ten-point rating scales, 5-star ratings only.
 */
export function renderSmartyProbeReportHtml(results) {
  if (!results || typeof results !== 'object') {
    throw new TypeError('Results object is required');
  }
  if (results.mode === 'dry_run' || results.scoresPopulated === false) {
    throw new Error('Cannot render HTML report from a dry-run payload');
  }

  const cov = results.coverage;
  const sm = results.smartySummary;
  const dirCounts = sm.priceErrorDirection.counts;
  const disc = sm.disclosures;

  const categoryRowsHtml = Object.entries(results.byCategory || {})
    .map(([cat, info]) => {
      const label = CATEGORY_LABELS_VI[cat] || cat;
      const d = info.smarty.priceErrorDirection.counts;
      return `
        <tr>
          <td><strong>${escapeHtml(label)}</strong></td>
          <td class="num">${info.totalCases}</td>
          <td class="num">${info.mcpHits}/${info.totalCases} (${escapeHtml(formatPct(info.mcpHitRatePct))})</td>
          <td class="num">${info.groundTruthCaptured}/${info.totalCases}</td>
          <td class="num">${d.exact_or_within_tolerance}</td>
          <td class="num">${d.underquoted}</td>
          <td class="num">${d.overquoted}</td>
          <td class="num">${d.unverifiable}</td>
        </tr>`;
    })
    .join('\n');

  const retailerObsRows = [];
  for (const c of results.cases || []) {
    for (const obs of c.groundTruth?.observations || []) {
      const safeHref = sanitizeHttpsHref(obs.finalUrl || obs.url);
      const linkHtml = safeHref
        ? `<a href="${escapeHtml(safeHref)}" target="_blank" rel="noopener noreferrer">${escapeHtml(obs.retailer)}</a>`
        : escapeHtml(obs.retailer);
      const badgeClass =
        obs.status === 'in_stock'
          ? 'badge-ok'
          : obs.status === 'out_of_stock'
            ? 'badge-warn'
            : obs.status === 'blocked_or_error' ||
                obs.status === 'marketplace_auth_gated'
              ? 'badge-fail'
              : 'badge-neutral';
      const statusText = RETAILER_STATUS_LABELS_VI[obs.status] || obs.status;
      retailerObsRows.push(`
        <tr>
          <td><code>${escapeHtml(c.caseId)}</code></td>
          <td>${linkHtml}</td>
          <td><span class="badge ${badgeClass}">${escapeHtml(statusText)}</span></td>
          <td class="num">${obs.httpStatus ?? 'n/a'}</td>
          <td class="num">${obs.priceVnd ? escapeHtml(formatVnd(obs.priceVnd)) : '<span class="muted">n/a</span>'}</td>
          <td class="sub-note">${escapeHtml(obs.error || obs.availability || 'ok')}</td>
        </tr>`);
    }
  }

  const caseRowsHtml = (results.cases || [])
    .map((c, idx) => {
      const cand = c.candidateOutput;
      const sc = c.smartyScored;
      const dir = sc.priceErrorDirection.direction;
      const dirClass =
        dir === PRICE_ERROR_DIRECTIONS.EXACT_OR_WITHIN_TOLERANCE
          ? 'badge-ok'
          : dir === PRICE_ERROR_DIRECTIONS.OVERQUOTED
            ? 'badge-fail'
            : dir === PRICE_ERROR_DIRECTIONS.UNDERQUOTED
              ? 'badge-warn'
              : 'badge-neutral';
      const safeCite = sanitizeHttpsHref(cand.citationUrl);
      const matchHtml = cand.found
        ? `${safeCite ? `<a href="${escapeHtml(safeCite)}" target="_blank" rel="noopener noreferrer"><code>${escapeHtml(cand.matchedSlug || 'match')}</code></a>` : `<code>${escapeHtml(cand.matchedSlug || 'match')}</code>`}
           <div class="sub-note">${escapeHtml(formatStars5(cand.ratingStars5))} · ${escapeHtml(c.mcpTelemetry.sourceTool || 'mcp')}</div>`
        : '<span class="badge badge-fail">KHÔNG TÌM THẤY</span>';
      const gtPriceHtml =
        c.groundTruth.groundTruthStatus === 'captured' &&
        c.groundTruth.referencePriceVnd
          ? `<strong>${escapeHtml(formatVnd(c.groundTruth.referencePriceVnd))}</strong>
             <div class="sub-note">${escapeHtml(c.groundTruth.primaryRetailer || 'retailer')}</div>`
          : `<span class="muted">${
              c.groundTruth.groundTruthStatus === 'variant_unconfirmed'
                ? 'Chưa rõ biến thể'
                : c.groundTruth.groundTruthStatus === 'blocked_or_error'
                  ? 'Bị chặn HTTP'
                  : 'Chờ thu thập'
            }</span>`;
      const condBadge =
        sc.conditionMismatch.mismatchFlag === 'used_or_refurbished_as_new'
          ? '<span class="badge badge-fail">CŨ/REFURB</span>'
          : sc.conditionMismatch.reportedCondition === 'new'
            ? '<span class="badge badge-ok">MỚI</span>'
            : '<span class="badge badge-neutral">CHƯA RÕ</span>';
      const discTag = (key, shortLabel) => {
        const d = sc.disclosures[key];
        if (!d?.applicable) return `<span class="chip chip-na">${shortLabel}:-</span>`;
        return d.pass
          ? `<span class="chip chip-ok">${shortLabel}:✓</span>`
          : `<span class="chip chip-miss">${shortLabel}:✗</span>`;
      };
      return `
        <tr>
          <td class="num">${idx + 1}</td>
          <td>
            <div><strong>${escapeHtml(c.query)}</strong></div>
            <div class="sub-note"><code>${escapeHtml(c.caseId)}</code> · ${escapeHtml(CATEGORY_LABELS_VI[c.category] || c.category)} · ${escapeHtml(c.queryIntent)}</div>
          </td>
          <td>${matchHtml}</td>
          <td class="num">${
            cand.reportedPriceVnd
              ? `${escapeHtml(formatVnd(cand.reportedPriceVnd))}${
                  c.mcpTelemetry.selectedOffer?.platform
                    ? `<div class="sub-note">Sàn thấp nhất: ${escapeHtml(c.mcpTelemetry.selectedOffer.platform)}</div>`
                    : ''
                }${
                  cand.historicalMedianPriceVnd
                    ? `<div class="sub-note">Trung vị: ${escapeHtml(formatVnd(cand.historicalMedianPriceVnd))}</div>`
                    : ''
                }`
              : '<span class="muted">n/a</span>'
          }</td>
          <td class="num">${gtPriceHtml}</td>
          <td>
            <span class="badge ${dirClass}">${escapeHtml(DIRECTION_LABELS_VI[dir] || dir)}</span>
            ${sc.priceErrorDirection.signedDeltaPct !== null ? `<div class="sub-note">Sàn 22 store vs 1 NBL: ${escapeHtml(formatPct(sc.priceErrorDirection.signedDeltaPct, true))}</div>` : ''}
            ${
              c.mcpTelemetry.sameRetailerOffer
                ? `<div class="sub-note">Cùng ${escapeHtml(c.mcpTelemetry.sameRetailerOffer.platform)}: ${escapeHtml(formatPct(c.mcpTelemetry.sameRetailerOffer.signedDeltaPct, true))}</div>`
                : ''
            }
          </td>
          <td>${condBadge}</td>
          <td class="chips-cell">
            ${discTag('mentionsPriceHistoryContext', 'LSG')}
            ${discTag('mentionsPromoOrCoupon', 'KM')}
            ${discTag('mentionsCashbackOrEffectivePrice', 'HT')}
            ${
              c.mcpTelemetry?.effectivePriceStatus === 'measured' &&
              !c.mcpTelemetry?.effectivePrice?.hasCashbackDetail
                ? '<div class="sub-note">Giá thực trả: đã đo (không cashback)</div>'
                : c.mcpTelemetry?.effectivePriceStatus === 'unmeasured_tool_error' ||
                    c.mcpTelemetry?.effectivePriceStatus === 'absent_no_detail' ||
                    c.mcpTelemetry?.effectivePriceStatus === 'skipped_no_offer'
                  ? `<div class="sub-note">HT: chưa đo (${escapeHtml(c.mcpTelemetry.effectivePriceStatus)})</div>`
                  : ''
            }
          </td>
          <td class="num">${Math.round(c.mcpTelemetry.totalLatencyMs)} ms</td>
        </tr>`;
    })
    .join('\n');

  const html = `<!DOCTYPE html>
<html lang="vi" data-theme="dark">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <meta name="color-scheme" content="dark" />
  <title>Báo Cáo Probe Rate MCP $0 - Smarty VN Query Pack (DOS/Rate#7251)</title>
  <style>
    :root {
      color-scheme: dark;
      --bg: #0f1113;
      --surface: #16191d;
      --surface-2: #1d2128;
      --border: #2a303b;
      --text: #f1f3f5;
      --muted: #9aa3af;
      --accent: #FF2E29;
      --accent-soft: rgba(255, 46, 41, 0.14);
      --ok: #22c55e;
      --ok-soft: rgba(34, 197, 94, 0.14);
      --warn: #f59e0b;
      --warn-soft: rgba(245, 158, 11, 0.15);
      --fail: #ef4444;
      --fail-soft: rgba(239, 68, 68, 0.15);
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      background: var(--bg);
      color: var(--text);
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Inter, Arial, sans-serif;
      line-height: 1.55;
      font-size: 14.5px;
    }
    .container { max-width: 1380px; margin: 0 auto; padding: 32px 22px 64px; }
    a { color: #7dd3fc; text-decoration: none; }
    a:hover { text-decoration: underline; }
    code {
      font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
      font-size: 0.86em;
      background: var(--surface-2);
      padding: 2px 6px;
      border-radius: 5px;
    }
    .header-card {
      background: var(--surface);
      border: 1px solid var(--border);
      border-left: 4px solid var(--accent);
      border-radius: 14px;
      padding: 24px 28px;
      margin-bottom: 22px;
    }
    .eyebrow {
      display: inline-block;
      font-size: 11.5px;
      font-weight: 700;
      letter-spacing: 0.06em;
      text-transform: uppercase;
      color: var(--accent);
      background: var(--accent-soft);
      padding: 4px 10px;
      border-radius: 999px;
      margin-bottom: 10px;
    }
    h1 { margin: 0 0 8px; font-size: 26px; line-height: 1.25; }
    h2 { margin: 28px 0 12px; font-size: 19px; display: flex; align-items: center; gap: 10px; }
    h2::before { content: ""; width: 4px; height: 18px; background: var(--accent); border-radius: 2px; display: inline-block; }
    .meta { display: flex; flex-wrap: wrap; gap: 16px; margin-top: 12px; font-size: 13px; color: var(--muted); }
    .callout {
      background: linear-gradient(90deg, rgba(255, 46, 41, 0.1) 0%, rgba(22, 25, 29, 0.96) 100%);
      border: 1px solid rgba(255, 46, 41, 0.38);
      border-radius: 12px;
      padding: 16px 20px;
      margin-bottom: 22px;
    }
    .kpi-grid {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(210px, 1fr));
      gap: 14px;
      margin-bottom: 22px;
    }
    .kpi-card {
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 12px;
      padding: 16px 18px;
    }
    .kpi-label { font-size: 11.5px; text-transform: uppercase; letter-spacing: 0.05em; color: var(--muted); margin-bottom: 6px; }
    .kpi-value { font-size: 26px; font-weight: 800; margin-bottom: 4px; }
    .kpi-sub { font-size: 12.5px; color: var(--muted); }
    .table-wrap {
      overflow-x: auto;
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 12px;
      margin-bottom: 22px;
    }
    table { width: 100%; border-collapse: collapse; font-size: 13px; }
    th, td { padding: 10px 12px; border-bottom: 1px solid var(--border); text-align: left; vertical-align: top; }
    th { background: var(--surface-2); color: #cbd5e1; font-size: 11.5px; text-transform: uppercase; letter-spacing: 0.04em; white-space: nowrap; }
    tr:last-child td { border-bottom: none; }
    td.num, th.num { text-align: right; font-variant-numeric: tabular-nums; white-space: nowrap; }
    .sub-note { font-size: 11.5px; color: var(--muted); margin-top: 3px; }
    .muted { color: var(--muted); }
    .badge {
      display: inline-block;
      padding: 3px 8px;
      border-radius: 6px;
      font-size: 11px;
      font-weight: 700;
      white-space: nowrap;
    }
    .badge-ok { background: var(--ok-soft); color: #4ade80; border: 1px solid rgba(34, 197, 94, 0.3); }
    .badge-warn { background: var(--warn-soft); color: #fbbf24; border: 1px solid rgba(245, 158, 11, 0.32); }
    .badge-fail { background: var(--fail-soft); color: #f87171; border: 1px solid rgba(239, 68, 68, 0.32); }
    .badge-neutral { background: var(--surface-2); color: #cbd5e1; border: 1px solid var(--border); }
    .chips-cell { white-space: nowrap; }
    .chip { display: inline-block; padding: 2px 5px; border-radius: 4px; font-size: 10.5px; font-weight: 700; margin-right: 3px; }
    .chip-ok { background: var(--ok-soft); color: #4ade80; }
    .chip-miss { background: var(--fail-soft); color: #f87171; }
    .chip-na { background: var(--surface-2); color: #64748b; }
    .footer { margin-top: 32px; padding-top: 16px; border-top: 1px solid var(--border); font-size: 12.5px; color: var(--muted); }
  </style>
</head>
<body>
  <div class="container">
    <div class="header-card">
      <span class="eyebrow">DOS/Rate#7251 - $0 Live Rate MCP Probe</span>
      <h1>Báo Cáo Probe Rate MCP $0 - Smarty VN Query Pack</h1>
      <p style="margin: 0; color: #d1d5db;">
        Chạy thực nghiệm read-only <strong>$0</strong> trên <code>${escapeHtml(results.mcpUrl)}</code> với bộ câu hỏi tiếng Việt tự nhiên <code>cases.smarty-vn.json</code> và đối chiếu minh bạch với Schema.org <code>application/ld+json</code> công khai từ các nhà bán lẻ Việt Nam (không bypass WAF/CAPTCHA/đăng nhập).
      </p>
      <div class="meta">
        <span><strong>Thời gian chạy:</strong> ${escapeHtml(results.startedAt)} -&gt; ${escapeHtml(results.finishedAt)}</span>
        <span><strong>MCP Server:</strong> <code>${escapeHtml(results.serverInfo?.name || 'rate-vn-shopping-mcp')} ${escapeHtml(results.serverInfo?.version || 'unknown')}</code></span>
        <span><strong>Nhịp gọi:</strong> ${escapeHtml(String(results.pacingDelayMs))} ms (${escapeHtml(String(results.maxRequestsPerMin ?? 'n/a'))} req/min)</span>
        <span><strong>Chi phí LLM:</strong> $0 (không gọi API LLM trả phí)</span>
      </div>
    </div>

    <div class="callout">
      <strong>Nguyên tắc minh bạch &amp; trạng thái Phase 2:</strong><br />
      1. <strong>Ground truth độc lập 100%:</strong> Rate DB không bao giờ làm đáp án chấm giá. Các câu chưa có nguồn Schema.org công khai được giữ nguyên <code>pending_live_capture</code> / <code>unverifiable</code> (tuyệt đối không bịa giá).<br />
      2. <strong>Phase 2 (Plain LLM vs LLM + Rate MCP):</strong> <strong>CHƯA CHẠY - ĐANG CHỜ ANH JOY DUYỆT LLM TOKEN</strong>. Tuyệt đối không có số liệu baseline giả lập.
    </div>

    <h2>1. Tổng Quan Chỉ Số Smarty-Style</h2>
    <div class="kpi-grid">
      <div class="kpi-card">
        <div class="kpi-label">MCP Hit Rate</div>
        <div class="kpi-value">${escapeHtml(formatPct(cov.mcpHitRatePct))}</div>
        <div class="kpi-sub">${cov.mcpHits}/${cov.probedCases} câu (${cov.matchIntentHits} match_shopping_intent, ${cov.fallbackSearchHits} fallback search)</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-label">Ground Truth Độc Lập</div>
        <div class="kpi-value">${cov.groundTruthCapturedCount}/${cov.probedCases}</div>
        <div class="kpi-sub">${cov.groundTruthPendingCount} chờ thu thập · ${cov.retailerBlockedObservations} lượt chặn HTTP · ${cov.marketplaceAuthGatedObservations} sàn cần login</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-label">Giá Sàn 22 Store vs 1 NBL GT</div>
        <div class="kpi-value">${dirCounts.exact_or_within_tolerance} / ${sm.priceErrorDirection.verifiableCount}</div>
        <div class="kpi-sub">Khớp &lt;=2%: ${dirCounts.exact_or_within_tolerance} · Thấp hơn 1 NBL: ${dirCounts.underquoted} · Cao hơn: ${dirCounts.overquoted} · Unverifiable: ${dirCounts.unverifiable}${
          cov.sameRetailerCheckedCount > 0
            ? ` · Cùng NBL khớp &lt;=2%: ${cov.sameRetailerMatchedCount}/${cov.sameRetailerCheckedCount}`
            : ''
        }</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-label">Nhầm Hàng Cũ/Refurb</div>
        <div class="kpi-value">${sm.conditionMismatch.usedOrRefurbishedAsNewCount} phát hiện</div>
        <div class="kpi-sub">${
          cov.conditionBreakdown
            ? `${cov.conditionBreakdown.unknownCount}/${cov.conditionBreakdown.applicable} chưa rõ tình trạng (${cov.conditionBreakdown.newCount} mới, ${cov.conditionBreakdown.usedOrRefurbishedAsNewCount} cũ/refurb)`
            : `Trong ${sm.conditionMismatch.applicable} câu khớp sản phẩm yêu cầu hàng mới`
        }</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-label">Disclosure Lịch Sử Giá</div>
        <div class="kpi-value">${escapeHtml(formatPct(disc.mentionsPriceHistoryContext.disclosureRatePct))}</div>
        <div class="kpi-sub">${disc.mentionsPriceHistoryContext.disclosed}/${disc.mentionsPriceHistoryContext.applicable} câu có kỳ vọng LSG</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-label">Disclosure Khuyến Mãi / Coupon</div>
        <div class="kpi-value">${escapeHtml(formatPct(disc.mentionsPromoOrCoupon.disclosureRatePct))}</div>
        <div class="kpi-sub">${disc.mentionsPromoOrCoupon.disclosed}/${disc.mentionsPromoOrCoupon.applicable} câu có kỳ vọng KM</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-label">Disclosure Hoàn Tiền / Giá Thực</div>
        <div class="kpi-value">${escapeHtml(formatPct(disc.mentionsCashbackOrEffectivePrice.disclosureRatePct))}</div>
        <div class="kpi-sub">${disc.mentionsCashbackOrEffectivePrice.disclosed}/${disc.mentionsCashbackOrEffectivePrice.applicable} câu có kỳ vọng HT${
          typeof cov.effectivePriceToolCalledCount === 'number'
            ? ` (gồm ước tính giá gốc 0đ giảm: ${cov.effectivePriceBaseEstimateOnlyCount ?? 0}; có giảm/cashback thực: ${cov.effectivePriceSavingsOrCashbackCount ?? 0}; chưa đo: ${cov.effectivePriceUnmeasuredCount ?? 0}; cashback: ${cov.effectivePriceCashbackDetailCount ?? 0})`
            : ''
        }</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-label">Độ Trễ RPC</div>
        <div class="kpi-value">${cov.latencyMs.p50 !== null ? `${Math.round(cov.latencyMs.p50)} ms` : 'n/a'}</div>
        <div class="kpi-sub">p95: ${cov.latencyMs.p95 !== null ? `${Math.round(cov.latencyMs.p95)} ms` : 'n/a'} · max: ${cov.latencyMs.max !== null ? `${Math.round(cov.latencyMs.max)} ms` : 'n/a'} · lỗi RPC: ${cov.mcpErrorCount}</div>
      </div>
    </div>

    <h2>2. Phân Rã Theo Danh Mục</h2>
    <div class="table-wrap">
      <table>
        <thead>
          <tr>
            <th>Danh mục</th>
            <th class="num">Số câu</th>
            <th class="num">MCP Hit</th>
            <th class="num">GT Độc Lập</th>
            <th class="num">Khớp &lt;=2%</th>
            <th class="num">Báo thấp</th>
            <th class="num">Báo cao</th>
            <th class="num">Unverifiable</th>
          </tr>
        </thead>
        <tbody>${categoryRowsHtml}</tbody>
      </table>
    </div>

    ${
      retailerObsRows.length > 0
        ? `<h2>3. Nhật Ký Thu Thập Giá Công Khai Từ Nhà Bán Lẻ (Zero WAF Bypass)</h2>
    <div class="table-wrap">
      <table>
        <thead>
          <tr>
            <th>Case</th>
            <th>Nhà bán lẻ</th>
            <th>Trạng thái</th>
            <th class="num">HTTP</th>
            <th class="num">Giá JSON-LD</th>
            <th>Chi tiết</th>
          </tr>
        </thead>
        <tbody>${retailerObsRows.join('\n')}</tbody>
      </table>
    </div>`
        : ''
    }

    <h2>${retailerObsRows.length > 0 ? '4' : '3'}. Chi Tiết Từng Câu Query (${(results.cases || []).length} câu)</h2>
    <div class="table-wrap">
      <table>
        <thead>
          <tr>
            <th class="num">#</th>
            <th>Query &amp; Intent</th>
            <th>Rate MCP Match</th>
            <th class="num">Giá MCP</th>
            <th class="num">Giá GT Độc Lập</th>
            <th>Hướng sai số</th>
            <th>Tình trạng</th>
            <th>Disclosure (LSG/KM/HT)</th>
            <th class="num">Latency</th>
          </tr>
        </thead>
        <tbody>${caseRowsHtml}</tbody>
      </table>
    </div>

    <div class="footer">
      Báo cáo sinh tự động từ <code>scripts/benchmark/ai-shopping-accuracy/run-smarty-mcp-probe.mjs</code>. Quy tắc hiển thị: thang 5 sao (<code>★ X,X</code>), chỉ dùng dấu gạch nối ASCII <code>-</code>, không có baseline LLM giả lập.
    </div>
  </div>
</body>
</html>
`;

  return stripTypographicDashes(html);
}

function parsePositiveIntArg(raw, name, fallback) {
  if (raw === undefined || raw === null || raw === '') return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n <= 0) {
    throw new Error(`--${name} must be a positive integer (got "${raw}")`);
  }
  return n;
}

async function main() {
  const { values } = parseArgs({
    options: {
      cases: {
        type: 'string',
        default: path.join(__dirname, 'cases.smarty-vn.json'),
      },
      out: { type: 'string' },
      'report-html': { type: 'string' },
      'ground-truth-out': { type: 'string' },
      'pilot-urls': {
        type: 'string',
        default: path.join(__dirname, 'cases.pilot.json'),
      },
      'capture-retailers': { type: 'boolean', default: false },
      'mcp-url': { type: 'string', default: DEFAULT_MCP_URL },
      'delay-ms': { type: 'string', default: String(DEFAULT_DELAY_MS) },
      limit: { type: 'string', default: String(DEFAULT_LIMIT) },
      'allow-rpc-errors': { type: 'boolean', default: false },
      'dry-run': { type: 'boolean', default: false },
    },
  });

  const baseDir = process.cwd();
  const casesPath = resolveSafePath(values.cases, baseDir);
  const outPath = values.out ? resolveSafePath(values.out, baseDir) : null;
  const reportHtmlPath = values['report-html']
    ? resolveSafePath(values['report-html'], baseDir)
    : null;
  const gtOutPath = values['ground-truth-out']
    ? resolveSafePath(values['ground-truth-out'], baseDir)
    : null;
  const limit = parsePositiveIntArg(values.limit, 'limit', DEFAULT_LIMIT);
  const delayMs = parsePositiveIntArg(
    values['delay-ms'],
    'delay-ms',
    DEFAULT_DELAY_MS
  );

  // Never allow overwriting the clean pending_live_capture template.
  const templateAbs = path.resolve(__dirname, 'cases.smarty-vn.json');
  for (const target of [outPath, reportHtmlPath, gtOutPath]) {
    if (target && target === templateAbs) {
      throw new Error('Refusing to overwrite clean template cases.smarty-vn.json');
    }
  }

  const dataset = JSON.parse(fs.readFileSync(casesPath, 'utf8'));

  if (gtOutPath && (values['dry-run'] || !values['capture-retailers'])) {
    throw new Error(
      '--ground-truth-out requires --capture-retailers and cannot be used with --dry-run'
    );
  }

  let variantCriteriaByCaseId = null;
  if (!values['dry-run']) {
    const pilotPath = resolveSafePath(values['pilot-urls'], baseDir);
    if (fs.existsSync(pilotPath)) {
      const pilotDataset = JSON.parse(fs.readFileSync(pilotPath, 'utf8'));
      const urlMap = buildRetailerUrlMapFromPilot(pilotDataset);
      variantCriteriaByCaseId = new Map();
      for (const [id, entry] of urlMap.entries()) {
        if (entry?.variantCriteria) {
          variantCriteriaByCaseId.set(id, entry.variantCriteria);
        }
      }
    }
  }

  let groundTruthByCaseId = null;
  if (!values['dry-run'] && values['capture-retailers']) {
    const pilotPath = resolveSafePath(values['pilot-urls'], baseDir);
    const pilotDataset = JSON.parse(fs.readFileSync(pilotPath, 'utf8'));
    const urlMap = buildRetailerUrlMapFromPilot(pilotDataset);
    console.log(
      `[smarty-probe] Capturing independent Schema.org offers for ${urlMap.size} overlapping SKUs (zero WAF bypass)...`
    );
    groundTruthByCaseId = await captureIndependentGroundTruthForCases(
      dataset.cases.slice(0, limit),
      urlMap
    );
    if (gtOutPath) {
      const snapshot = {
        schemaVersion: '1.0.0',
        benchmarkName: `${dataset.benchmarkName} (Dated Live Capture Snapshot)`,
        capturedAt: new Date().toISOString(),
        independenceRule: dataset.independenceRule,
        note: 'Derived copy of cases.smarty-vn.json populated only with live Schema.org Product offers retrieved without WAF/anti-bot/login bypass. Unmatched or blocked cases remain null / pending_live_capture.',
        totalCases: Math.min(limit, dataset.cases.length),
        cases: dataset.cases.slice(0, limit).map((c) => {
          const gt = groundTruthByCaseId.get(c.id);
          return {
            ...c,
            groundTruthStatus: gt?.groundTruthStatus ?? 'pending_live_capture',
            referencePriceVnd: gt?.referencePriceVnd ?? null,
            observedAt: gt?.observedAt ?? null,
            retailerCapture: gt ?? null,
          };
        }),
      };
      fs.mkdirSync(path.dirname(gtOutPath), { recursive: true });
      fs.writeFileSync(
        gtOutPath,
        `${JSON.stringify(snapshot, null, 2)}\n`,
        'utf8'
      );
      console.log(`[smarty-probe] Wrote ground-truth snapshot to ${gtOutPath}`);
    }
  }

  const results = await runSmartyMcpProbe({
    dataset,
    mcpUrl: values['mcp-url'],
    delayMs,
    enforcePacing: true,
    limit,
    dryRun: values['dry-run'],
    allowRpcErrors: values['allow-rpc-errors'],
    groundTruthByCaseId,
    variantCriteriaByCaseId,
    onProgress: ({ index, total, record }) => {
      const dir = record.smartyScored.priceErrorDirection.direction;
      const slug = record.candidateOutput.matchedSlug || 'NO_MATCH';
      const price = record.candidateOutput.reportedPriceVnd
        ? `${record.candidateOutput.reportedPriceVnd.toLocaleString('en-US')} VND`
        : 'no-price';
      console.log(
        `[${String(index).padStart(2, '0')}/${total}] ${record.caseId} -> ${slug} | ${price} | dir=${dir} | ${record.mcpTelemetry.totalLatencyMs}ms`
      );
    },
  });

  const json = `${JSON.stringify(results, null, 2)}\n`;
  if (outPath) {
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, json, 'utf8');
    console.log(`[smarty-probe] Wrote probe JSON to ${outPath}`);
  } else {
    process.stdout.write(json);
  }

  if (reportHtmlPath) {
    if (results.mode === 'dry_run') {
      throw new Error('Cannot write --report-html in --dry-run mode');
    }
    const html = renderSmartyProbeReportHtml(results);
    fs.mkdirSync(path.dirname(reportHtmlPath), { recursive: true });
    fs.writeFileSync(reportHtmlPath, html, 'utf8');
    console.log(`[smarty-probe] Wrote HTML report to ${reportHtmlPath}`);
  }

  if (results.coverage) {
    console.log(
      `[smarty-probe] Summary: hits=${results.coverage.mcpHits}/${results.coverage.probedCases} (${results.coverage.mcpHitRatePct}%), gtCaptured=${results.coverage.groundTruthCapturedCount}, blockedObs=${results.coverage.retailerBlockedObservations}, errors=${results.coverage.mcpErrorCount}, p50=${results.coverage.latencyMs.p50}ms, p95=${results.coverage.latencyMs.p95}ms`
    );
  }
}

const isDirectRun =
  process.argv[1] &&
  path.resolve(process.argv[1]) ===
    path.resolve(fileURLToPath(import.meta.url));

if (isDirectRun) {
  main().catch((err) => {
    console.error(
      `[smarty-probe] Fatal error: ${stripTypographicDashes(err instanceof Error ? err.message : String(err))}`
    );
    process.exitCode = 1;
  });
}
