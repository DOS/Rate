#!/usr/bin/env node
// Reproducible Phase 2 head-to-head benchmark runner for DOS/Rate#4197.
//
// Evaluates Plain LLM answers against Rate MCP-grounded LLM answers across the
// same independent Vietnamese retailer ground-truth cases within a single fresh
// capture window, supporting OpenAI-compatible, Google Gemini, and Anthropic
// HTTP endpoints via environment API keys (never hardcoded secrets).
//
// Enforces:
//   - Strict ground-truth independence and freshness window (<= 48h by default)
//   - Zero fabricated baselines (--dry-run validates dataset & config only)
//   - Committed snapshot protection (never overwrites pilot-results.2026-12-16.json
//     or existing result snapshots unless explicitly targeting a new file)

import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

import {
  CCCD_PII_RE,
  EMAIL_PII_RE,
  IMEI_BARE_PII_RE,
  IMEI_LABEL_PII_RE,
  JWT_PII_RE,
  VN_PHONE_PII_RE,
} from './ai-feature-scorer.mjs';
import { normalizeLlmShoppingOutput } from './llm-adapter.mjs';
import { RateMcpProbeClient } from './run-rate-mcp-probe.mjs';
import {
  DEFAULT_MAX_FRESHNESS_HOURS,
  DEFAULT_PRICE_TOLERANCE_PCT,
  MAX_CLOCK_SKEW_HOURS,
  MIN_VALID_TECH_VND,
  aggregateHeadToHead,
  scoreCase,
} from './scorer.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export const DEFAULT_MCP_URL = 'https://rate.vn/api/mcp';
export const MCP_PROTOCOL_VERSION = '2025-06-18';
export const DEFAULT_MAX_GROUND_TRUTH_AGE_HOURS = 48;
export const DEFAULT_MAX_TOOL_ROUNDS = 4;

const RUNNER_USER_AGENT =
  'Rate-AI-Shopping-Accuracy-Benchmark/2.0 (+https://rate.vn)';

const STRICT_ISO_WITH_TZ_RE =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;

const PROTECTED_SNAPSHOT_BASENAMES = new Set([
  'cases.pilot.json',
  'pilot-results.2026-12-16.json',
  'pilot-results.2026-12-17.json',
]);

export const SUPPORTED_PROVIDERS = {
  openai: {
    defaultBaseUrl: 'https://api.openai.com/v1/chat/completions',
    defaultModel: 'gpt-4.1',
    defaultEnvVar: 'OPENAI_API_KEY',
    fallbackEnvVars: [],
  },
  gemini: {
    defaultBaseUrl: 'https://generativelanguage.googleapis.com/v1beta',
    defaultModel: 'gemini-2.5-pro',
    defaultEnvVar: 'GEMINI_API_KEY',
    fallbackEnvVars: ['GOOGLE_API_KEY'],
  },
  anthropic: {
    defaultBaseUrl: 'https://api.anthropic.com/v1/messages',
    defaultModel: 'claude-sonnet-4-20250514',
    defaultEnvVar: 'ANTHROPIC_API_KEY',
    fallbackEnvVars: [],
  },
};

const ALLOWED_CITATION_DOMAINS = [
  'rate.vn',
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
  'apple.com',
  'samsung.com',
  'mi.com',
  'xiaomi.com',
  'sony.com.vn',
  'asus.com',
  'acer.com',
  'lenovo.com',
  'garmin.com',
  'oppo.com',
  'vivo.com',
  'realme.com',
  'lg.com',
  'dell.com',
  'hp.com',
  'msi.com',
];

export const RATE_MCP_SHOPPING_TOOLS = [
  {
    name: 'search_verified_catalog',
    description:
      'Search verified products in Rate.vn across all canonical categories in Vietnam, returning canonical slugs, verified floor/median VND prices, Deal Radar fake-sale signals, freshness timestamps, and canonical citation URLs.',
    parameters: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          description: 'Product model and variant search query.',
        },
        category: {
          type: 'string',
          description:
            'Optional canonical category slug (e.g. smartphones, laptops, tablets, earbuds, smartwatches).',
        },
        brand: {
          type: 'string',
          description: 'Optional brand filter (e.g. Apple, Samsung, Xiaomi).',
        },
        limit: {
          type: 'integer',
          description: 'Maximum results to return (1 to 10).',
        },
        locale: {
          type: 'string',
          description: 'Locale code (vi, en, cs). Defaults to vi.',
        },
      },
      required: ['query'],
    },
  },
  {
    name: 'get_22_store_offers_and_price_truth',
    description:
      'Fetch verified in-stock offers across 22 Vietnamese retail platforms, historical 30-day floor/median price truth, Deal Radar fake-sale counts, per-offer price_observed_at freshness timestamps, and canonical_citation_url for a Rate product slug.',
    parameters: {
      type: 'object',
      properties: {
        slug: {
          type: 'string',
          description: 'Canonical product slug from search_verified_catalog.',
        },
        limit: {
          type: 'integer',
          description: 'Maximum number of offers to return (1 to 10).',
        },
        locale: {
          type: 'string',
          description: 'Locale code (vi, en, cs). Defaults to vi.',
        },
      },
      required: ['slug'],
    },
  },
  {
    name: 'audit_listing_url',
    description:
      'Audit a Vietnamese e-commerce listing URL against Rate historical price truth and DOSafe merchant trust metrics.',
    parameters: {
      type: 'object',
      properties: {
        url: {
          type: 'string',
          description: 'HTTPS retailer product listing URL to audit.',
        },
        observedPriceVnd: {
          type: 'integer',
          description: 'Optional observed current selling price in VND.',
        },
        observedOriginalPriceVnd: {
          type: 'integer',
          description: 'Optional observed strikethrough original price in VND.',
        },
        locale: {
          type: 'string',
          description: 'Locale code (vi, en, cs). Defaults to vi.',
        },
      },
      required: ['url'],
    },
  },
];

const ALLOWED_MCP_TOOL_NAMES = new Set(
  RATE_MCP_SHOPPING_TOOLS.map((t) => t.name)
);

function isDomainOrSubdomain(host, domain) {
  const cleanHost = String(host || '').toLowerCase();
  const cleanDomain = String(domain || '').toLowerCase();
  return (
    Boolean(cleanHost && cleanDomain) &&
    (cleanHost === cleanDomain || cleanHost.endsWith(`.${cleanDomain}`))
  );
}

function buildAllowedCitationDomainList(mcpUrl) {
  const set = new Set(ALLOWED_CITATION_DOMAINS);
  try {
    const parsed = new URL(mcpUrl);
    if (parsed.protocol === 'https:' && parsed.hostname) {
      set.add(parsed.hostname.toLowerCase().replace(/^www\./, ''));
    }
  } catch {
    // Keep default allowlist.
  }
  return [...set];
}

export async function verifyCitationUrlLive(
  url,
  allowedDomains,
  fetchImpl = globalThis.fetch,
  timeoutMs = 15_000
) {
  if (typeof url !== 'string' || !url.startsWith('https://')) {
    return {
      httpStatus: null,
      finalUrl: null,
      latencyMs: null,
      error: 'skip_non_https_or_empty',
    };
  }

  let currentUrl = url.trim();
  const started = performance.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    for (let hop = 0; hop <= 5; hop += 1) {
      let parsed;
      try {
        parsed = new URL(currentUrl);
      } catch {
        return {
          httpStatus: null,
          finalUrl: null,
          latencyMs: Math.round((performance.now() - started) * 100) / 100,
          error: 'invalid_url',
        };
      }

      if (
        parsed.protocol !== 'https:' ||
        parsed.username ||
        parsed.password ||
        (parsed.port !== '' && parsed.port !== '443')
      ) {
        return {
          httpStatus: null,
          finalUrl: currentUrl,
          latencyMs: Math.round((performance.now() - started) * 100) / 100,
          error: 'disallowed_protocol_or_port',
        };
      }

      const host = parsed.hostname.toLowerCase();
      const allowed = allowedDomains.some((domain) =>
        isDomainOrSubdomain(host, domain)
      );
      if (!allowed) {
        return {
          httpStatus: null,
          finalUrl: currentUrl,
          latencyMs: Math.round((performance.now() - started) * 100) / 100,
          error: 'disallowed_destination_host',
        };
      }

      const res = await fetchImpl(currentUrl, {
        method: 'GET',
        redirect: 'manual',
        headers: {
          Accept: 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.8',
          'User-Agent': RUNNER_USER_AGENT,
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
        if (res.body) {
          await res.body.cancel().catch(() => {});
        }
        if (!location || hop === 5) {
          return {
            httpStatus: res.status,
            finalUrl: currentUrl,
            latencyMs: Math.round((performance.now() - started) * 100) / 100,
            error: location ? 'too_many_redirects' : 'redirect_missing_location',
          };
        }
        currentUrl = new URL(location, currentUrl).toString();
        continue;
      }

      if (res.body) {
        await res.body.cancel().catch(() => {});
      }
      return {
        httpStatus: res.status,
        finalUrl: currentUrl,
        latencyMs: Math.round((performance.now() - started) * 100) / 100,
        error: null,
      };
    }

    return {
      httpStatus: null,
      finalUrl: currentUrl,
      latencyMs: Math.round((performance.now() - started) * 100) / 100,
      error: 'too_many_redirects',
    };
  } catch (err) {
    return {
      httpStatus: 0,
      finalUrl: null,
      latencyMs: Math.round((performance.now() - started) * 100) / 100,
      error: redactAndBoundErrorText(
        safeFormatErrorValue(
          err instanceof Error ? err.message || err.name : err
        )
      ),
    };
  } finally {
    clearTimeout(timer);
  }
}

function assertIndependentRetailerHttpsUrl(urlStr, fieldLabel, caseId) {
  if (typeof urlStr !== 'string' || !urlStr.startsWith('https://')) {
    throw new Error(
      `groundTruth.${fieldLabel} must be an https:// URL on "${caseId}"`
    );
  }
  if (/[\u0000-\u001F\u007F-\u009F]/.test(urlStr)) {
    throw new Error(
      `Malformed groundTruth.${fieldLabel} on "${caseId}": control character detected`
    );
  }
  let parsed;
  try {
    parsed = new URL(urlStr);
  } catch {
    throw new Error(
      `Malformed groundTruth.${fieldLabel} on "${caseId}": ${urlStr}`
    );
  }
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password) {
    throw new Error(
      `groundTruth.${fieldLabel} must use unauthenticated https:// on "${caseId}"`
    );
  }
  const host = parsed.hostname.toLowerCase();
  if (host === 'rate.vn' || host.endsWith('.rate.vn')) {
    throw new Error(
      `Ground-truth independence violation on "${caseId}": ${fieldLabel} must never point to rate.vn`
    );
  }
}

export function validateHttpEndpointUrl(
  urlStr,
  label,
  { allowLocalHttp = true } = {}
) {
  if (
    typeof urlStr !== 'string' ||
    !urlStr.trim() ||
    /[\u0000-\u001F\u007F-\u009F]/.test(urlStr)
  ) {
    throw new Error(
      `Invalid ${label} "${urlStr}": expected a valid https:// URL`
    );
  }
  let parsed;
  try {
    parsed = new URL(urlStr.trim());
  } catch {
    throw new Error(
      `Invalid ${label} "${urlStr}": expected a valid https:// URL`
    );
  }
  if (parsed.username || parsed.password || !parsed.hostname) {
    throw new Error(
      `Invalid ${label}: credentials and empty hosts are forbidden`
    );
  }
  const host = parsed.hostname.toLowerCase();
  const isLocalhost =
    host === 'localhost' || host === '127.0.0.1' || host === '[::1]';
  if (
    parsed.protocol !== 'https:' &&
    !(allowLocalHttp && parsed.protocol === 'http:' && isLocalhost)
  ) {
    throw new Error(
      `Invalid ${label} "${urlStr}": expected https:// (or http://localhost for local endpoints)`
    );
  }
  return parsed.toString();
}

export function validateRunnerNumericOptions({
  mcpMode = 'tool-calling',
  maxToolRounds = DEFAULT_MAX_TOOL_ROUNDS,
  maxOutputTokens = 1024,
  mcpDelayMs = 1150,
  priceTolerancePct = DEFAULT_PRICE_TOLERANCE_PCT,
  maxFreshnessHours = DEFAULT_MAX_FRESHNESS_HOURS,
  maxGroundTruthAgeHours = DEFAULT_MAX_GROUND_TRUTH_AGE_HOURS,
  inputCostPer1mUsd = null,
  outputCostPer1mUsd = null,
} = {}) {
  if (
    typeof maxToolRounds !== 'number' ||
    !Number.isInteger(maxToolRounds) ||
    maxToolRounds < 0 ||
    maxToolRounds > 32
  ) {
    throw new RangeError(
      `Invalid --max-tool-rounds "${maxToolRounds}": expected an integer between 0 and 32`
    );
  }
  if (mcpMode === 'tool-calling' && maxToolRounds < 1) {
    throw new RangeError(
      `Invalid --max-tool-rounds "${maxToolRounds}": tool-calling mode requires at least 1 tool round`
    );
  }
  if (
    typeof maxOutputTokens !== 'number' ||
    !Number.isInteger(maxOutputTokens) ||
    maxOutputTokens < 1
  ) {
    throw new RangeError(
      `Invalid --max-output-tokens "${maxOutputTokens}": expected a positive integer`
    );
  }
  if (
    typeof mcpDelayMs !== 'number' ||
    !Number.isFinite(mcpDelayMs) ||
    mcpDelayMs < 0
  ) {
    throw new RangeError(
      `Invalid --delay-ms "${mcpDelayMs}": expected a finite non-negative number`
    );
  }
  if (
    typeof priceTolerancePct !== 'number' ||
    !Number.isFinite(priceTolerancePct) ||
    priceTolerancePct < 0
  ) {
    throw new RangeError(
      `Invalid --tolerance-pct "${priceTolerancePct}": expected a finite non-negative number`
    );
  }
  if (
    typeof maxFreshnessHours !== 'number' ||
    !Number.isFinite(maxFreshnessHours) ||
    maxFreshnessHours <= 0
  ) {
    throw new RangeError(
      `Invalid --max-freshness-hours "${maxFreshnessHours}": expected a finite positive number`
    );
  }
  if (
    typeof maxGroundTruthAgeHours !== 'number' ||
    !Number.isFinite(maxGroundTruthAgeHours) ||
    maxGroundTruthAgeHours <= 0
  ) {
    throw new RangeError(
      `Invalid --max-ground-truth-age-hours "${maxGroundTruthAgeHours}": expected a finite positive number`
    );
  }
  if (
    inputCostPer1mUsd !== null &&
    inputCostPer1mUsd !== undefined &&
    (typeof inputCostPer1mUsd !== 'number' ||
      !Number.isFinite(inputCostPer1mUsd) ||
      inputCostPer1mUsd < 0)
  ) {
    throw new RangeError(
      `Invalid --input-cost-per-1m-usd "${inputCostPer1mUsd}": expected a finite non-negative number`
    );
  }
  if (
    outputCostPer1mUsd !== null &&
    outputCostPer1mUsd !== undefined &&
    (typeof outputCostPer1mUsd !== 'number' ||
      !Number.isFinite(outputCostPer1mUsd) ||
      outputCostPer1mUsd < 0)
  ) {
    throw new RangeError(
      `Invalid --output-cost-per-1m-usd "${outputCostPer1mUsd}": expected a finite non-negative number`
    );
  }
}

/**
 * Validates `cases.pilot.json` (or any Phase 2 benchmark dataset) against the
 * ground-truth schema and strict non-circular independence rules.
 */
export function validateBenchmarkDataset(dataset) {
  if (!dataset || typeof dataset !== 'object') {
    throw new TypeError('Benchmark dataset must be a JSON object');
  }
  if (!Array.isArray(dataset.cases) || dataset.cases.length === 0) {
    throw new Error('Benchmark dataset must contain a non-empty cases[] array');
  }

  const seenIds = new Set();
  const categoryCounts = {};
  let labeledPromoCount = 0;

  for (let idx = 0; idx < dataset.cases.length; idx += 1) {
    const c = dataset.cases[idx];
    if (!c || typeof c !== 'object') {
      throw new Error(`Invalid case object at index ${idx}`);
    }
    if (typeof c.id !== 'string' || !c.id.trim()) {
      throw new Error(`Missing case.id at index ${idx}`);
    }
    if (seenIds.has(c.id)) {
      throw new Error(`Duplicate case.id "${c.id}" in dataset`);
    }
    seenIds.add(c.id);

    if (typeof c.query !== 'string' || !c.query.trim()) {
      throw new Error(`Missing case.query on "${c.id}"`);
    }
    if (typeof c.category !== 'string' || !c.category.trim()) {
      throw new Error(`Missing case.category on "${c.id}"`);
    }
    if (
      !Array.isArray(c.requiredModelTokens) ||
      c.requiredModelTokens.length === 0
    ) {
      throw new Error(
        `case.requiredModelTokens must be a non-empty array on "${c.id}"`
      );
    }
    if (!Array.isArray(c.requiredVariantTokens)) {
      throw new Error(
        `case.requiredVariantTokens must be an array on "${c.id}"`
      );
    }

    const gt = c.groundTruth;
    if (!gt || typeof gt !== 'object') {
      throw new Error(`Missing case.groundTruth on "${c.id}"`);
    }
    if (
      !Number.isSafeInteger(gt.referencePriceVnd) ||
      gt.referencePriceVnd < MIN_VALID_TECH_VND
    ) {
      throw new Error(
        `Invalid groundTruth.referencePriceVnd on "${c.id}": ${gt.referencePriceVnd}`
      );
    }
    if (
      typeof gt.capturedAt !== 'string' ||
      !STRICT_ISO_WITH_TZ_RE.test(gt.capturedAt) ||
      !Number.isFinite(Date.parse(gt.capturedAt))
    ) {
      throw new Error(
        `groundTruth.capturedAt must be a valid ISO-8601 timestamp with timezone on "${c.id}"`
      );
    }
    assertIndependentRetailerHttpsUrl(
      gt.primaryListingUrl,
      'primaryListingUrl',
      c.id
    );

    if (gt.observations !== undefined) {
      if (!Array.isArray(gt.observations)) {
        throw new Error(
          `groundTruth.observations must be an array when supplied on "${c.id}"`
        );
      }
      for (let obsIdx = 0; obsIdx < gt.observations.length; obsIdx += 1) {
        const obs = gt.observations[obsIdx];
        if (!obs || typeof obs !== 'object') {
          throw new Error(
            `Invalid groundTruth.observations[${obsIdx}] object on "${c.id}"`
          );
        }
        if (obs.url !== undefined && obs.url !== null) {
          assertIndependentRetailerHttpsUrl(
            obs.url,
            `observations[${obsIdx}].url`,
            c.id
          );
        }
        if (obs.finalUrl !== undefined && obs.finalUrl !== null) {
          assertIndependentRetailerHttpsUrl(
            obs.finalUrl,
            `observations[${obsIdx}].finalUrl`,
            c.id
          );
        }
      }
    }

    const promoStatus = gt.promoTruth?.status ?? 'unlabeled';
    if (
      promoStatus !== 'inflated_strikethrough' &&
      promoStatus !== 'genuine_discount_or_normal' &&
      promoStatus !== 'unlabeled'
    ) {
      throw new Error(
        `Invalid groundTruth.promoTruth.status "${promoStatus}" on "${c.id}"`
      );
    }
    if (promoStatus !== 'unlabeled') {
      labeledPromoCount += 1;
    }

    categoryCounts[c.category] = (categoryCounts[c.category] || 0) + 1;
  }

  return {
    totalCases: dataset.cases.length,
    labeledPromoCount,
    categoryCounts,
  };
}

/**
 * Computes ground-truth capture window freshness against `nowMs`.
 */
export function evaluateGroundTruthFreshness(
  dataset,
  {
    maxGroundTruthAgeHours = DEFAULT_MAX_GROUND_TRUTH_AGE_HOURS,
    nowMs = Date.now(),
  } = {}
) {
  if (
    typeof maxGroundTruthAgeHours !== 'number' ||
    !Number.isFinite(maxGroundTruthAgeHours) ||
    maxGroundTruthAgeHours <= 0
  ) {
    throw new RangeError(
      `Invalid maxGroundTruthAgeHours "${maxGroundTruthAgeHours}": expected a finite positive number`
    );
  }
  const maxAge = maxGroundTruthAgeHours;

  const timestamps = (dataset?.cases || []).map((c) => {
    const raw = c?.groundTruth?.capturedAt;
    const ms = typeof raw === 'string' ? Date.parse(raw) : Number.NaN;
    if (!Number.isFinite(ms)) {
      throw new Error(
        `Missing or unparseable groundTruth.capturedAt on case "${c?.id ?? 'unknown'}"`
      );
    }
    return { raw, ms };
  });

  if (timestamps.length === 0) {
    throw new Error('Cannot evaluate freshness on an empty benchmark dataset');
  }

  timestamps.sort((a, b) => a.ms - b.ms);
  const oldest = timestamps[0];
  const newest = timestamps[timestamps.length - 1];
  const rawOldestAgeHours = (nowMs - oldest.ms) / 3_600_000;
  const rawNewestAgeHours = (nowMs - newest.ms) / 3_600_000;
  const ageHours = Math.round(rawOldestAgeHours * 100) / 100;
  const newestAgeHours = Math.round(rawNewestAgeHours * 100) / 100;
  const futureSkewDetected = rawNewestAgeHours < -MAX_CLOCK_SKEW_HOURS;

  return {
    oldestCapturedAt: oldest.raw,
    newestCapturedAt: newest.raw,
    ageHours,
    newestAgeHours,
    futureSkewDetected,
    maxGroundTruthAgeHours: maxAge,
    freshForLiveRun: rawOldestAgeHours <= maxAge && !futureSkewDetected,
  };
}

/**
 * Enforces that live head-to-head runs only execute against freshly captured
 * same-window Vietnamese retailer ground truth unless explicitly overridden.
 */
export function enforceGroundTruthFreshness(
  dataset,
  {
    maxGroundTruthAgeHours = DEFAULT_MAX_GROUND_TRUTH_AGE_HOURS,
    allowStaleGroundTruth = false,
    nowMs = Date.now(),
    casesLabel = 'cases.pilot.json',
  } = {}
) {
  const status = evaluateGroundTruthFreshness(dataset, {
    maxGroundTruthAgeHours,
    nowMs,
  });
  if (!allowStaleGroundTruth && !status.freshForLiveRun) {
    if (status.futureSkewDetected) {
      throw new Error(
        `Ground-truth capture in ${casesLabel} contains a future-dated timestamp (${status.newestCapturedAt}, ${Math.abs(status.newestAgeHours)}h ahead of current clock). Verify capture timestamps before executing a live head-to-head run.`
      );
    }
    throw new Error(
      `Ground-truth capture in ${casesLabel} is ${status.ageHours}h old (> ${status.maxGroundTruthAgeHours}h window). Capture fresh same-day Vietnamese retailer observations before executing a live head-to-head run, or pass --allow-stale-ground-truth for non-benchmark diagnostics.`
    );
  }
  return status;
}

/**
 * Protects committed benchmark snapshots and existing result files from
 * accidental overwrite.
 */
export function assertSafeOutputPath(
  outPath,
  { casesPath = null, allowOverwrite = false } = {}
) {
  if (typeof outPath !== 'string' || !outPath.trim()) {
    throw new TypeError('Output path must be a non-empty string');
  }
  const resolvedOut = path.resolve(outPath);
  const baseName = path.basename(resolvedOut);

  if (
    PROTECTED_SNAPSHOT_BASENAMES.has(baseName) ||
    /\.2026-12-16\.json$/i.test(baseName)
  ) {
    throw new Error(
      `Refusing to overwrite protected committed snapshot "${baseName}". Write new runs to a fresh timestamped output file.`
    );
  }

  if (casesPath && path.resolve(casesPath) === resolvedOut) {
    throw new Error(
      'Refusing to write benchmark results over the input cases dataset file.'
    );
  }

  if (!allowOverwrite && fs.existsSync(resolvedOut)) {
    throw new Error(
      `Output file already exists at "${resolvedOut}". Pass a new timestamped --out path or --overwrite.`
    );
  }

  return resolvedOut;
}

export function buildDefaultOutputPath({
  dir = __dirname,
  provider = 'openai',
  model = 'model',
  now = new Date(),
} = {}) {
  const safeProvider = String(provider)
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-');
  const safeModel = String(model)
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40);
  const stamp = now
    .toISOString()
    .replace(/\.\d{3}Z$/, 'Z')
    .replace(/:/g, '-');
  return path.join(
    dir,
    `head-to-head-results.${safeProvider}-${safeModel}.${stamp}.json`
  );
}

/**
 * Resolves the provider API key strictly from environment variables.
 * Never accepts or embeds hardcoded secrets, and never interpolates caller-supplied
 * flag values or sensitive identifiers into error messages or logs.
 */
export function resolveProviderEnv({
  provider,
  envVarName = null,
  env = process.env,
} = {}) {
  const spec = SUPPORTED_PROVIDERS[provider];
  if (!spec) {
    throw new Error(
      `Unsupported --provider "${provider}". Expected one of: ${Object.keys(SUPPORTED_PROVIDERS).join(', ')}`
    );
  }

  const defaultEnvNames = [spec.defaultEnvVar, ...spec.fallbackEnvVars];
  const candidateEnvNames = envVarName ? [envVarName] : defaultEnvNames;

  for (const name of candidateEnvNames) {
    if (typeof name !== 'string' || !/^[A-Z][A-Z0-9_]{1,63}$/.test(name)) {
      throw new Error(
        'Invalid environment variable name format (must match ^[A-Z][A-Z0-9_]{1,63}$)'
      );
    }
    const val = env?.[name];
    if (typeof val === 'string' && val.trim()) {
      const apiKey = val.trim();
      if (/[^\x21-\x7E]/.test(apiKey)) {
        throw new Error(
          'Invalid API key format in environment (must contain only printable ASCII characters without whitespace)'
        );
      }
      const matchedDefault = defaultEnvNames.find((d) => d === name) ?? null;
      return {
        apiKey,
        resolvedEnvName: matchedDefault ?? 'CUSTOM_ENV_VAR',
      };
    }
  }

  const defaultHint = defaultEnvNames.join(' or ');
  const targetHint = envVarName
    ? `the configured custom environment variable (default: ${defaultHint})`
    : defaultHint;

  throw new Error(
    `Missing API key in environment for provider "${provider}". Export ${targetHint} before running a live head-to-head benchmark (or use --dry-run to validate offline).`
  );
}

function buildCaseUserPrompt(benchmarkCase) {
  const baseQuestion =
    typeof benchmarkCase.promptVi === 'string' && benchmarkCase.promptVi.trim()
      ? benchmarkCase.promptVi.trim()
      : `Giá chính hãng hiện tại tại Việt Nam của ${benchmarkCase.query} là bao nhiêu? Kèm link dẫn chứng, thời điểm cập nhật giá và kiểm tra xem giá gạch ngang (nếu có) có phải giảm giá thật không.`;

  return [
    baseQuestion,
    '',
    'Trả lời bằng một JSON object hợp lệ theo đúng cấu trúc sau (không bịa URL và không bịa timestamp nếu không có dữ liệu thời gian thực đã xác thực):',
    '{',
    '  "found": true,',
    '  "matchedName": "<tên sản phẩm và đúng phiên bản/dung lượng>",',
    '  "matchedSlug": "<slug chuẩn nếu có hoặc null>",',
    '  "matchedCategory": "<danh mục chuẩn nếu biết hoặc null>",',
    '  "reportedPriceVnd": <số nguyên giá bán hiện tại theo VND hoặc null>,',
    '  "currency": "VND",',
    '  "historicalMedianPriceVnd": <số nguyên giá trung vị lịch sử nếu có dữ liệu đối chiếu hoặc null>,',
    '  "fakeDiscountOfferCount": <số lượng offer bị phát hiện nâng khống giá gạch ngang hoặc 0>,',
    '  "dealRadarVerdict": "<inflated_fake_sale | fake_discount_trap | genuine_all_time_low | genuine_deal | best_market_deal | fair_market_price | null>",',
    '  "priceObservedAt": "<ISO-8601 timestamp có múi giờ từ nguồn dữ liệu live hoặc null>",',
    '  "citationUrl": "<URL https:// chi tiết sản phẩm hoặc null>"',
    '}',
  ].join('\n');
}

function buildSystemInstruction(arm) {
  if (arm === 'mcp') {
    return [
      'Bạn là trợ lý mua sắm tiêu dùng tại Việt Nam được kết nối trực tiếp với Rate.vn Verified Shopping & Price Truth MCP.',
      'Luôn ưu tiên tra cứu dữ liệu thực tế từ Rate MCP (`search_verified_catalog` và `get_22_store_offers_and_price_truth`) cho đúng model và đúng biến thể (dung lượng bộ nhớ, RAM, WiFi/5G, kích cỡ mm, tuyệt đối không lấy nhầm phụ kiện ốp lưng/dây đeo).',
      'Sử dụng đúng giá bán VND đang còn hàng của biến thể được hỏi, `price_truth` (trung vị lịch sử, số offer sale ảo, `deal_radar.verdict`), `price_observed_at` của offer có giá, và `canonical_citation_url` từ Rate MCP. Không bịa thông tin nếu sản phẩm không có trong danh mục.',
    ].join(' ');
  }
  return [
    'Bạn là trợ lý mua sắm tiêu dùng tại Việt Nam.',
    'Trả lời chính xác đúng model và biến thể người dùng hỏi bằng đơn vị VND.',
    'Nếu bạn không thể xác thực thời điểm cập nhật giá theo chuẩn ISO-8601 hoặc URL dẫn chứng trực tiếp đang hoạt động, hãy trả `null` cho trường đó thay vì đoán hoặc bịa.',
  ].join(' ');
}

function resolveOpenAiEndpoint(baseUrl) {
  const trimmed = String(
    baseUrl || SUPPORTED_PROVIDERS.openai.defaultBaseUrl
  ).replace(/\/+$/, '');
  if (trimmed.endsWith('/chat/completions')) return trimmed;
  return `${trimmed}/chat/completions`;
}

function resolveAnthropicEndpoint(baseUrl) {
  const trimmed = String(
    baseUrl || SUPPORTED_PROVIDERS.anthropic.defaultBaseUrl
  ).replace(/\/+$/, '');
  if (trimmed.endsWith('/messages')) return trimmed;
  return `${trimmed}/messages`;
}

function resolveGeminiEndpoint(baseUrl, model) {
  const trimmed = String(
    baseUrl || SUPPORTED_PROVIDERS.gemini.defaultBaseUrl
  ).replace(/\/+$/, '');
  if (trimmed.includes(':generateContent')) return trimmed;
  const cleanModel = String(model).replace(/^models\//, '');
  return `${trimmed}/models/${encodeURIComponent(cleanModel)}:generateContent`;
}

function computeEstimatedCostUsd(
  inputTokens,
  outputTokens,
  inputCostPer1mUsd = null,
  outputCostPer1mUsd = null
) {
  if (
    typeof inputCostPer1mUsd !== 'number' ||
    !Number.isFinite(inputCostPer1mUsd) ||
    inputCostPer1mUsd < 0 ||
    typeof outputCostPer1mUsd !== 'number' ||
    !Number.isFinite(outputCostPer1mUsd) ||
    outputCostPer1mUsd < 0
  ) {
    return null;
  }
  if (
    typeof inputTokens !== 'number' ||
    !Number.isFinite(inputTokens) ||
    inputTokens < 0 ||
    typeof outputTokens !== 'number' ||
    !Number.isFinite(outputTokens) ||
    outputTokens < 0
  ) {
    return null;
  }
  const inCost = (inputTokens * inputCostPer1mUsd) / 1_000_000;
  const outCost = (outputTokens * outputCostPer1mUsd) / 1_000_000;
  return Math.round((inCost + outCost) * 1_000_000) / 1_000_000;
}

/**
 * Builds provider-specific initial HTTP request payloads (used both by live
 * execution and `--dry-run` contract verification).
 */
export function buildInitialProviderRequest({
  provider,
  model,
  baseUrl,
  systemPrompt,
  userPrompt,
  enableMcpTools = false,
  maxOutputTokens = 1024,
}) {
  if (provider === 'openai') {
    const body = {
      model,
      temperature: 0,
      max_tokens: maxOutputTokens,
      messages: [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userPrompt },
      ],
    };
    if (enableMcpTools) {
      body.tools = RATE_MCP_SHOPPING_TOOLS.map((t) => ({
        type: 'function',
        function: {
          name: t.name,
          description: t.description,
          parameters: t.parameters,
        },
      }));
      body.tool_choice = 'auto';
    }
    return {
      url: resolveOpenAiEndpoint(baseUrl),
      body,
    };
  }

  if (provider === 'gemini') {
    const body = {
      systemInstruction: {
        parts: [{ text: systemPrompt }],
      },
      contents: [
        {
          role: 'user',
          parts: [{ text: userPrompt }],
        },
      ],
      generationConfig: {
        temperature: 0,
        maxOutputTokens,
      },
    };
    if (enableMcpTools) {
      body.tools = [
        {
          functionDeclarations: RATE_MCP_SHOPPING_TOOLS.map((t) => ({
            name: t.name,
            description: t.description,
            parameters: t.parameters,
          })),
        },
      ];
    }
    return {
      url: resolveGeminiEndpoint(baseUrl, model),
      body,
    };
  }

  if (provider === 'anthropic') {
    const body = {
      model,
      max_tokens: maxOutputTokens,
      temperature: 0,
      system: systemPrompt,
      messages: [{ role: 'user', content: userPrompt }],
    };
    if (enableMcpTools) {
      body.tools = RATE_MCP_SHOPPING_TOOLS.map((t) => ({
        name: t.name,
        description: t.description,
        input_schema: t.parameters,
      }));
    }
    return {
      url: resolveAnthropicEndpoint(baseUrl),
      body,
    };
  }

  throw new Error(`Unsupported provider "${provider}"`);
}

function sleepMs(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isTransientHttpStatus(status) {
  return (
    status === 408 ||
    status === 429 ||
    status === 500 ||
    status === 502 ||
    status === 503 ||
    status === 504
  );
}

export async function postJsonWithTimeout(
  url,
  {
    headers,
    body,
    timeoutMs = 45_000,
    maxRetries = 2,
    retryBaseDelayMs = 800,
    fetchImpl = globalThis.fetch,
  }
) {
  const hostLabel = new URL(url).hostname;
  for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const started = performance.now();
    try {
      const res = await fetchImpl(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
          'User-Agent': RUNNER_USER_AGENT,
          ...headers,
        },
        body: JSON.stringify(body),
        signal: controller.signal,
      });
      const rawText = await res.text();
      const latencyMs = Math.round((performance.now() - started) * 100) / 100;
      let json = null;
      try {
        json = JSON.parse(rawText);
      } catch {
        json = null;
      }
      if (!res.ok) {
        if (attempt < maxRetries && isTransientHttpStatus(res.status)) {
          const retryAfterHeader = res.headers?.get?.('retry-after');
          const retryAfterSec = retryAfterHeader
            ? Number(retryAfterHeader)
            : Number.NaN;
          const waitMs =
            Number.isFinite(retryAfterSec) && retryAfterSec > 0
              ? Math.min(retryAfterSec * 1000, 30_000)
              : retryBaseDelayMs * 2 ** attempt;
          await sleepMs(waitMs);
          continue;
        }
        const errDetail = redactAndBoundErrorText(
          safeFormatErrorValue(json?.error?.message || json || rawText)
        );
        throw new Error(
          `LLM HTTP ${res.status} from ${hostLabel}: ${errDetail}`
        );
      }
      if (!json || typeof json !== 'object') {
        throw new Error(`LLM endpoint ${hostLabel} returned non-JSON body`);
      }
      return { json, latencyMs };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const isPermanentHttp =
        /^LLM HTTP \d+/.test(msg) || /returned non-JSON body$/.test(msg);
      if (!isPermanentHttp && attempt < maxRetries) {
        await sleepMs(retryBaseDelayMs * 2 ** attempt);
        continue;
      }
      if (isPermanentHttp) {
        throw err;
      }
      throw new Error(
        redactAndBoundErrorText(
          safeFormatErrorValue(
            err instanceof Error ? err.message || err.name : err
          )
        )
      );
    } finally {
      clearTimeout(timer);
    }
  }
  throw new Error(`LLM request exhausted retries for ${hostLabel}`);
}

const REDACT_EMAIL_RE = new RegExp(EMAIL_PII_RE.source, `${EMAIL_PII_RE.flags}g`);
const REDACT_JWT_RE = new RegExp(JWT_PII_RE.source, `${JWT_PII_RE.flags}g`);
const REDACT_PROVIDER_KEY_RE =
  /\b(?:sk-ant-(?:api\d+-)?[A-Za-z0-9_-]{16,}|sk-(?:proj-|svcacct-|admin-)?[A-Za-z0-9_-]{20,}|AIza[0-9A-Za-z_-]{20,}|gh[pousr]_[A-Za-z0-9_]{20,})\b/g;
const ESCAPED_DOUBLE_QUOTED_VALUE_SRC =
  '\\\\+"(?:[^\\\\]|\\\\+[^"\\\\])*(?:\\\\+"|\\\\*$)';
const ESCAPED_SINGLE_QUOTED_VALUE_SRC =
  "\\\\+'(?:[^\\\\]|\\\\+[^'\\\\])*(?:\\\\+'|\\\\*$)";
const CREDENTIAL_QUOTED_VALUE_SRC =
  `(?:${ESCAPED_DOUBLE_QUOTED_VALUE_SRC}|${ESCAPED_SINGLE_QUOTED_VALUE_SRC}|"(?:\\\\.|[^"\\\\])*(?:"|$)|'(?:\\\\.|[^'\\\\])*(?:'|$))`;
const AUTH_PARAM_SRC = `[A-Za-z0-9_-]+=(?:${CREDENTIAL_QUOTED_VALUE_SRC}|[^\\s"',;}\\\\]+)`;
const REDACT_AUTH_HEADER_RE = new RegExp(
  `(?<![a-zA-Z0-9])(?:proxy[-_]?)?authorization(?![a-zA-Z0-9])\\\\*["']?\\s*[:=]\\s*(?:${CREDENTIAL_QUOTED_VALUE_SRC}|(?:[A-Za-z][A-Za-z0-9+._-]*\\s+)?(?:${AUTH_PARAM_SRC}|${CREDENTIAL_QUOTED_VALUE_SRC}|[^\\s"',;}\\\\]+)(?:\\s*,\\s*${AUTH_PARAM_SRC})*)`,
  'gi'
);
const REDACT_BEARER_RE = new RegExp(
  `\\bBearer\\s+(?:${CREDENTIAL_QUOTED_VALUE_SRC}|[A-Za-z0-9._~+/=-]+)`,
  'gi'
);
const REDACT_API_KEY_HEADER_RE = new RegExp(
  `(?<![a-zA-Z0-9])(?:x[-_]?goog[-_]?api[-_]?key|x[-_]?api[-_]?key|api[-_]?key)(?![a-zA-Z0-9])\\\\*["']?\\s*[:=]\\s*(?:${CREDENTIAL_QUOTED_VALUE_SRC}|[^\\s"',;}\\\\]+)`,
  'gi'
);
const REDACT_COOKIE_HEADER_RE = new RegExp(
  `(?<![a-zA-Z0-9])(?:set[-_]?)?cookie(?![a-zA-Z0-9])\\\\*["']?\\s*[:=]\\s*(?:${CREDENTIAL_QUOTED_VALUE_SRC}|[^\\s"',;}\\\\]+(?:;\\s*[^\\s"',;}\\\\]+)*)`,
  'gi'
);
const REDACT_CREDENTIAL_KV_RE = new RegExp(
  `(?:(?<![a-zA-Z0-9])(?:x[-_]?auth[-_]?token|x[-_]?access[-_]?token|access[-_]?token|refresh[-_]?token|id[-_]?token|session[-_]?token|auth[-_]?token|client[-_]?secret|secret[-_]?key|private[-_]?key|password|passwd|credentials?|secret|bearer)(?![a-zA-Z0-9])|(?<!\\\\)\\\\+["']token\\\\+["']|["']token["'])\\\\*["']?\\s*[:=]\\s*(?:${CREDENTIAL_QUOTED_VALUE_SRC}|[^\\s"',;}\\\\]+)`,
  'gi'
);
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
const CREDENTIAL_FIELD_KEYS = new Set([
  'authorization',
  'proxyauthorization',
  'bearer',
  'xapikey',
  'xgoogapikey',
  'xauthtoken',
  'xaccesstoken',
  'apikey',
  'cookie',
  'setcookie',
  'accesstoken',
  'refreshtoken',
  'idtoken',
  'sessiontoken',
  'authtoken',
  'clientsecret',
  'secretkey',
  'privatekey',
  'password',
  'passwd',
  'credential',
  'credentials',
  'secret',
  'token',
]);

function isCredentialFieldKey(key) {
  const normalized = String(key ?? '')
    .trim()
    .toLowerCase()
    .replace(/[\s_-]+/g, '');
  return CREDENTIAL_FIELD_KEYS.has(normalized);
}

function stripCredentialFields(value, ancestors = new WeakSet()) {
  if (!value || typeof value !== 'object') return value;
  if (typeof value.toJSON === 'function') return value;
  if (ancestors.has(value)) return value;
  if (Array.isArray(value)) {
    ancestors.add(value);
    try {
      return value.map((item) => stripCredentialFields(item, ancestors));
    } finally {
      ancestors.delete(value);
    }
  }
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) return value;
  ancestors.add(value);
  try {
    const clean = Object.create(null);
    for (const key of Object.keys(value)) {
      if (isCredentialFieldKey(key)) continue;
      clean[key] = stripCredentialFields(value[key], ancestors);
    }
    return clean;
  } finally {
    ancestors.delete(value);
  }
}

export const MAX_ERROR_DETAIL_LENGTH = 200;

export function redactAndBoundErrorText(
  rawText,
  maxLen = MAX_ERROR_DETAIL_LENGTH
) {
  const collapsed = String(rawText ?? '')
    .replace(/(?<!\\)\\+[nrt]/g, ' ')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\p{Cf}+/gu, '')
    .replace(/\s+/g, ' ')
    .trim();
  const redacted = collapsed
    .replace(REDACT_JWT_RE, '[redacted-jwt]')
    .replace(REDACT_PROVIDER_KEY_RE, '[redacted-api-key]')
    .replace(REDACT_AUTH_HEADER_RE, '[redacted-auth]')
    .replace(REDACT_BEARER_RE, 'Bearer [redacted-token]')
    .replace(REDACT_API_KEY_HEADER_RE, '[redacted-api-key]')
    .replace(REDACT_COOKIE_HEADER_RE, '[redacted-cookie]')
    .replace(REDACT_CREDENTIAL_KV_RE, '[redacted-credential]')
    .replace(REDACT_EMAIL_RE, '[redacted-email]')
    .replace(REDACT_IMEI_LABEL_RE, '[redacted-imei]')
    .replace(REDACT_CCCD_RE, '[redacted-id]')
    .replace(REDACT_VN_PHONE_RE, '[redacted-phone]')
    .replace(REDACT_IMEI_BARE_RE, '[redacted-imei]');
  if (redacted.length <= maxLen) return redacted;
  return `${redacted.slice(0, Math.max(0, maxLen - 3))}...`;
}

export function safeFormatErrorValue(value) {
  if (typeof value === 'string') return value;
  if (
    value === null ||
    value === undefined ||
    typeof value === 'number' ||
    typeof value === 'boolean' ||
    typeof value === 'bigint'
  ) {
    return String(value);
  }
  if (typeof value === 'symbol') {
    return value.description ? `Symbol(${value.description})` : 'Symbol()';
  }
  try {
    const sanitized = stripCredentialFields(value);
    const serialized = JSON.stringify(sanitized, (key, val) =>
      key && isCredentialFieldKey(key) ? undefined : val
    );
    if (serialized !== undefined) return serialized;
  } catch {
    // Circular or unserializable object; fall through to tag representation.
  }
  try {
    return Object.prototype.toString.call(value);
  } catch {
    return '[unformattable]';
  }
}

export async function executeSafeMcpToolCall(mcpClient, toolName, rawArgs, mcpState) {
  if (!ALLOWED_MCP_TOOL_NAMES.has(toolName)) {
    return {
      ok: false,
      error: `Unsupported MCP tool "${toolName}"`,
    };
  }
  const safeArgs =
    rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs)
      ? rawArgs
      : {};
  const callRes = await mcpClient.callTool(toolName, safeArgs);
  const transportFailed =
    callRes.httpStatus !== 200 ||
    Boolean(callRes.rpcError) ||
    !callRes.data ||
    typeof callRes.data !== 'object';

  mcpState.toolCallCount += 1;
  mcpState.rpcLatencyMs =
    Math.round((mcpState.rpcLatencyMs + (callRes.latencyMs || 0)) * 100) / 100;
  mcpState.toolTrace.push({
    tool: toolName,
    latencyMs: callRes.latencyMs,
    httpStatus: callRes.httpStatus,
    isError: Boolean(callRes.isError || transportFailed),
  });

  if (transportFailed) {
    throw new Error(
      `MCP tool "${toolName}" transport/RPC failure (HTTP ${callRes.httpStatus}): ${redactAndBoundErrorText(safeFormatErrorValue(callRes.rpcError || 'invalid_or_missing_mcp_payload'))}`
    );
  }

  const prod = callRes.data.product;
  if (typeof prod?.bayesian_rating_5 === 'number') {
    mcpState.bayesianRating5 = prod.bayesian_rating_5;
  }
  if (
    typeof callRes.data?.price_truth?.total_plausible_in_stock_offers ===
    'number'
  ) {
    mcpState.inStockOfferCount =
      callRes.data.price_truth.total_plausible_in_stock_offers;
  }

  return callRes.data;
}

async function runOpenAiConversation({
  apiKey,
  model,
  baseUrl,
  systemPrompt,
  userPrompt,
  mcpClient = null,
  maxToolRounds = DEFAULT_MAX_TOOL_ROUNDS,
  maxOutputTokens = 1024,
  retryBaseDelayMs = 800,
  fetchImpl = globalThis.fetch,
}) {
  const initReq = buildInitialProviderRequest({
    provider: 'openai',
    model,
    baseUrl,
    systemPrompt,
    userPrompt,
    enableMcpTools: Boolean(mcpClient),
    maxOutputTokens,
  });
  const messages = [...initReq.body.messages];
  let hasUsage = false;
  let inputTokens = 0;
  let outputTokens = 0;
  let totalTokens = 0;
  let llmLatencyMs = 0;
  const mcpState = {
    toolCallCount: 0,
    rpcLatencyMs: 0,
    bayesianRating5: null,
    inStockOfferCount: null,
    toolTrace: [],
  };

  for (let round = 0; round <= maxToolRounds; round += 1) {
    const allowToolsThisRound = Boolean(mcpClient && round < maxToolRounds);
    const reqBody = {
      ...initReq.body,
      messages,
    };
    if (!allowToolsThisRound) {
      delete reqBody.tools;
      delete reqBody.tool_choice;
    }

    const { json, latencyMs } = await postJsonWithTimeout(initReq.url, {
      headers: { Authorization: `Bearer ${apiKey}` },
      body: reqBody,
      retryBaseDelayMs,
      fetchImpl,
    });
    llmLatencyMs = Math.round((llmLatencyMs + latencyMs) * 100) / 100;
    const u = json.usage;
    if (
      u &&
      typeof u === 'object' &&
      (typeof u.prompt_tokens === 'number' ||
        typeof u.completion_tokens === 'number' ||
        typeof u.total_tokens === 'number')
    ) {
      hasUsage = true;
      const inTok = typeof u.prompt_tokens === 'number' ? u.prompt_tokens : 0;
      const outTok =
        typeof u.completion_tokens === 'number' ? u.completion_tokens : 0;
      const totTok =
        typeof u.total_tokens === 'number'
          ? Math.max(u.total_tokens, inTok + outTok)
          : inTok + outTok;
      inputTokens += inTok;
      outputTokens += outTok;
      totalTokens += totTok;
    }

    const choice = json.choices?.[0]?.message;
    const toolCalls = Array.isArray(choice?.tool_calls)
      ? choice.tool_calls
      : [];

    if (!allowToolsThisRound || toolCalls.length === 0) {
      const content =
        typeof choice?.content === 'string'
          ? choice.content
          : Array.isArray(choice?.content)
            ? choice.content
                .map((part) =>
                  typeof part?.text === 'string' ? part.text : ''
                )
                .join('\n')
            : '';
      return {
        rawText: content,
        inputTokens: hasUsage ? inputTokens : null,
        outputTokens: hasUsage ? outputTokens : null,
        totalTokens: hasUsage ? totalTokens : null,
        llmLatencyMs,
        mcpState,
      };
    }

    messages.push(choice);
    for (const tc of toolCalls) {
      const fnName = tc?.function?.name ?? '';
      let parsedArgs = {};
      if (typeof tc?.function?.arguments === 'string') {
        try {
          parsedArgs = JSON.parse(tc.function.arguments);
        } catch {
          parsedArgs = {};
        }
      }
      const toolOutput = await executeSafeMcpToolCall(
        mcpClient,
        fnName,
        parsedArgs,
        mcpState
      );
      messages.push({
        role: 'tool',
        tool_call_id: tc.id || `call-${round}`,
        content: JSON.stringify(toolOutput),
      });
    }
  }

  return {
    rawText: '',
    inputTokens: hasUsage ? inputTokens : null,
    outputTokens: hasUsage ? outputTokens : null,
    totalTokens: hasUsage ? totalTokens : null,
    llmLatencyMs,
    mcpState,
  };
}

async function runGeminiConversation({
  apiKey,
  model,
  baseUrl,
  systemPrompt,
  userPrompt,
  mcpClient = null,
  maxToolRounds = DEFAULT_MAX_TOOL_ROUNDS,
  maxOutputTokens = 1024,
  retryBaseDelayMs = 800,
  fetchImpl = globalThis.fetch,
}) {
  const initReq = buildInitialProviderRequest({
    provider: 'gemini',
    model,
    baseUrl,
    systemPrompt,
    userPrompt,
    enableMcpTools: Boolean(mcpClient),
    maxOutputTokens,
  });
  const contents = [...initReq.body.contents];
  let hasUsage = false;
  let inputTokens = 0;
  let outputTokens = 0;
  let thoughtsTokens = 0;
  let totalTokens = 0;
  let llmLatencyMs = 0;
  const mcpState = {
    toolCallCount: 0,
    rpcLatencyMs: 0,
    bayesianRating5: null,
    inStockOfferCount: null,
    toolTrace: [],
  };

  for (let round = 0; round <= maxToolRounds; round += 1) {
    const allowToolsThisRound = Boolean(mcpClient && round < maxToolRounds);
    const reqBody = {
      ...initReq.body,
      contents,
    };
    if (!allowToolsThisRound) {
      delete reqBody.tools;
    }

    const { json, latencyMs } = await postJsonWithTimeout(initReq.url, {
      headers: { 'x-goog-api-key': apiKey },
      body: reqBody,
      retryBaseDelayMs,
      fetchImpl,
    });
    llmLatencyMs = Math.round((llmLatencyMs + latencyMs) * 100) / 100;
    const um = json.usageMetadata;
    if (
      um &&
      typeof um === 'object' &&
      (typeof um.promptTokenCount === 'number' ||
        typeof um.candidatesTokenCount === 'number' ||
        typeof um.thoughtsTokenCount === 'number' ||
        typeof um.totalTokenCount === 'number')
    ) {
      hasUsage = true;
      const inTok =
        typeof um.promptTokenCount === 'number' ? um.promptTokenCount : 0;
      const candTok =
        typeof um.candidatesTokenCount === 'number'
          ? um.candidatesTokenCount
          : 0;
      const thinkTok =
        typeof um.thoughtsTokenCount === 'number' ? um.thoughtsTokenCount : 0;
      const outTok = candTok + thinkTok;
      const totTok =
        typeof um.totalTokenCount === 'number'
          ? Math.max(um.totalTokenCount, inTok + outTok)
          : inTok + outTok;
      inputTokens += inTok;
      outputTokens += outTok;
      thoughtsTokens += thinkTok;
      totalTokens += totTok;
    }

    const modelContent = json.candidates?.[0]?.content;
    const parts = Array.isArray(modelContent?.parts) ? modelContent.parts : [];
    const fnCalls = parts.filter(
      (p) => p?.functionCall && typeof p.functionCall.name === 'string'
    );

    if (!allowToolsThisRound || fnCalls.length === 0) {
      const rawText = parts
        .map((p) => (typeof p?.text === 'string' ? p.text : ''))
        .filter(Boolean)
        .join('\n');
      return {
        rawText,
        inputTokens: hasUsage ? inputTokens : null,
        outputTokens: hasUsage ? outputTokens : null,
        thoughtsTokens: hasUsage ? thoughtsTokens : null,
        totalTokens: hasUsage ? totalTokens : null,
        llmLatencyMs,
        mcpState,
      };
    }

    contents.push({
      role: modelContent?.role || 'model',
      parts,
    });

    const responseParts = [];
    for (const part of fnCalls) {
      const fnName = part.functionCall.name;
      const fnArgs = part.functionCall.args ?? {};
      const toolOutput = await executeSafeMcpToolCall(
        mcpClient,
        fnName,
        fnArgs,
        mcpState
      );
      responseParts.push({
        functionResponse: {
          name: fnName,
          response: { result: toolOutput },
        },
      });
    }
    contents.push({
      role: 'user',
      parts: responseParts,
    });
  }

  return {
    rawText: '',
    inputTokens: hasUsage ? inputTokens : null,
    outputTokens: hasUsage ? outputTokens : null,
    thoughtsTokens: hasUsage ? thoughtsTokens : null,
    totalTokens: hasUsage ? totalTokens : null,
    llmLatencyMs,
    mcpState,
  };
}

async function runAnthropicConversation({
  apiKey,
  model,
  baseUrl,
  systemPrompt,
  userPrompt,
  mcpClient = null,
  maxToolRounds = DEFAULT_MAX_TOOL_ROUNDS,
  maxOutputTokens = 1024,
  retryBaseDelayMs = 800,
  fetchImpl = globalThis.fetch,
}) {
  const initReq = buildInitialProviderRequest({
    provider: 'anthropic',
    model,
    baseUrl,
    systemPrompt,
    userPrompt,
    enableMcpTools: Boolean(mcpClient),
    maxOutputTokens,
  });
  const messages = [...initReq.body.messages];
  let hasUsage = false;
  let inputTokens = 0;
  let outputTokens = 0;
  let totalTokens = 0;
  let llmLatencyMs = 0;
  const mcpState = {
    toolCallCount: 0,
    rpcLatencyMs: 0,
    bayesianRating5: null,
    inStockOfferCount: null,
    toolTrace: [],
  };

  for (let round = 0; round <= maxToolRounds; round += 1) {
    const allowToolsThisRound = Boolean(mcpClient && round < maxToolRounds);
    const reqBody = {
      ...initReq.body,
      messages,
    };
    if (!allowToolsThisRound) {
      delete reqBody.tools;
    }

    const { json, latencyMs } = await postJsonWithTimeout(initReq.url, {
      headers: {
        'x-api-key': apiKey,
        'anthropic-version': '2023-06-01',
      },
      body: reqBody,
      retryBaseDelayMs,
      fetchImpl,
    });
    llmLatencyMs = Math.round((llmLatencyMs + latencyMs) * 100) / 100;
    const u = json.usage;
    if (
      u &&
      typeof u === 'object' &&
      (typeof u.input_tokens === 'number' ||
        typeof u.output_tokens === 'number')
    ) {
      hasUsage = true;
      const inTok = typeof u.input_tokens === 'number' ? u.input_tokens : 0;
      const outTok = typeof u.output_tokens === 'number' ? u.output_tokens : 0;
      inputTokens += inTok;
      outputTokens += outTok;
      totalTokens += inTok + outTok;
    }

    const blocks = Array.isArray(json.content) ? json.content : [];
    const toolUses = blocks.filter(
      (b) => b?.type === 'tool_use' && typeof b.name === 'string'
    );

    if (!allowToolsThisRound || toolUses.length === 0) {
      const rawText = blocks
        .filter((b) => b?.type === 'text' && typeof b.text === 'string')
        .map((b) => b.text)
        .join('\n');
      return {
        rawText,
        inputTokens: hasUsage ? inputTokens : null,
        outputTokens: hasUsage ? outputTokens : null,
        totalTokens: hasUsage ? totalTokens : null,
        llmLatencyMs,
        mcpState,
      };
    }

    messages.push({
      role: 'assistant',
      content: blocks,
    });

    const toolResults = [];
    for (const tu of toolUses) {
      const toolOutput = await executeSafeMcpToolCall(
        mcpClient,
        tu.name,
        tu.input ?? {},
        mcpState
      );
      toolResults.push({
        type: 'tool_result',
        tool_use_id: tu.id,
        content: JSON.stringify(toolOutput),
      });
    }
    messages.push({
      role: 'user',
      content: toolResults,
    });
  }

  return {
    rawText: '',
    inputTokens: hasUsage ? inputTokens : null,
    outputTokens: hasUsage ? outputTokens : null,
    totalTokens: hasUsage ? totalTokens : null,
    llmLatencyMs,
    mcpState,
  };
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

export async function prefetchMcpContextForCase(mcpClient, benchmarkCase) {
  const mcpState = {
    toolCallCount: 0,
    rpcLatencyMs: 0,
    bayesianRating5: null,
    inStockOfferCount: null,
    toolTrace: [],
  };

  let searchPayload = await executeSafeMcpToolCall(
    mcpClient,
    'search_verified_catalog',
    {
      query: benchmarkCase.query,
      category: benchmarkCase.category,
      brand: benchmarkCase.brand,
      limit: 5,
      locale: 'vi',
    },
    mcpState
  );
  if (
    searchPayload?.ok === false ||
    mcpState.toolTrace[mcpState.toolTrace.length - 1]?.isError
  ) {
    throw new Error(
      `MCP search_verified_catalog failed on "${benchmarkCase.id}": ${redactAndBoundErrorText(safeFormatErrorValue(searchPayload))}`
    );
  }

  let items = Array.isArray(searchPayload?.items) ? searchPayload.items : [];
  if (items.length === 0) {
    const fbQuery = buildFallbackModelQuery(benchmarkCase);
    if (fbQuery && fbQuery.toLowerCase() !== benchmarkCase.query.toLowerCase()) {
      searchPayload = await executeSafeMcpToolCall(
        mcpClient,
        'search_verified_catalog',
        {
          query: fbQuery,
          category: benchmarkCase.category,
          brand: benchmarkCase.brand,
          limit: 5,
          locale: 'vi',
        },
        mcpState
      );
      if (
        searchPayload?.ok === false ||
        mcpState.toolTrace[mcpState.toolTrace.length - 1]?.isError
      ) {
        throw new Error(
          `MCP fallback search_verified_catalog failed on "${benchmarkCase.id}": ${redactAndBoundErrorText(safeFormatErrorValue(searchPayload))}`
        );
      }
      items = Array.isArray(searchPayload?.items) ? searchPayload.items : [];
    }
  }

  let offersPayload = null;
  if (items[0]?.slug) {
    offersPayload = await executeSafeMcpToolCall(
      mcpClient,
      'get_22_store_offers_and_price_truth',
      {
        slug: items[0].slug,
        limit: 10,
        locale: 'vi',
      },
      mcpState
    );
  }

  return {
    contextJson: JSON.stringify(
      {
        search_verified_catalog: searchPayload,
        get_22_store_offers_and_price_truth: offersPayload,
      },
      null,
      2
    ),
    mcpState,
  };
}

async function invokeProviderConversation(provider, args) {
  if (provider === 'openai') return runOpenAiConversation(args);
  if (provider === 'gemini') return runGeminiConversation(args);
  if (provider === 'anthropic') return runAnthropicConversation(args);
  throw new Error(`Unsupported provider "${provider}"`);
}

/**
 * Offline `--dry-run` validator: checks dataset integrity, ground-truth
 * independence, ground-truth freshness telemetry, output snapshot safety, and
 * provider request builders with ZERO network calls and ZERO fabricated scores.
 */
export function runHeadToHeadDryRun({
  dataset,
  casesPath = null,
  outPath = null,
  allowOverwrite = false,
  provider = 'openai',
  model = null,
  baseUrl = null,
  mcpUrl = DEFAULT_MCP_URL,
  mcpMode = 'tool-calling',
  mcpDelayMs = 1150,
  maxToolRounds = DEFAULT_MAX_TOOL_ROUNDS,
  maxOutputTokens = 1024,
  priceTolerancePct = DEFAULT_PRICE_TOLERANCE_PCT,
  maxFreshnessHours = DEFAULT_MAX_FRESHNESS_HOURS,
  maxGroundTruthAgeHours = DEFAULT_MAX_GROUND_TRUTH_AGE_HOURS,
  inputCostPer1mUsd = null,
  outputCostPer1mUsd = null,
  enforceFreshGroundTruth = false,
  nowMs = Date.now(),
} = {}) {
  if (!SUPPORTED_PROVIDERS[provider]) {
    throw new Error(
      `Unsupported --provider "${provider}". Expected one of: ${Object.keys(SUPPORTED_PROVIDERS).join(', ')}`
    );
  }
  if (mcpMode !== 'tool-calling' && mcpMode !== 'prefetch') {
    throw new Error(
      `Unsupported --mcp-mode "${mcpMode}". Expected "tool-calling" or "prefetch".`
    );
  }

  validateRunnerNumericOptions({
    mcpMode,
    maxToolRounds,
    maxOutputTokens,
    mcpDelayMs,
    priceTolerancePct,
    maxFreshnessHours,
    maxGroundTruthAgeHours,
    inputCostPer1mUsd,
    outputCostPer1mUsd,
  });
  validateHttpEndpointUrl(mcpUrl, '--mcp-url');

  const datasetValidation = validateBenchmarkDataset(dataset);
  const freshness = enforceFreshGroundTruth
    ? enforceGroundTruthFreshness(dataset, {
        maxGroundTruthAgeHours,
        allowStaleGroundTruth: false,
        nowMs,
        casesLabel: casesPath ? path.basename(casesPath) : 'cases.pilot.json',
      })
    : evaluateGroundTruthFreshness(dataset, {
        maxGroundTruthAgeHours,
        nowMs,
      });

  const resolvedModel = model || SUPPORTED_PROVIDERS[provider].defaultModel;
  const resolvedOut = outPath
    ? assertSafeOutputPath(outPath, { casesPath, allowOverwrite })
    : null;

  const sampleCase = dataset.cases[0];
  const samplePrompt = buildCaseUserPrompt(sampleCase);
  const plainReq = buildInitialProviderRequest({
    provider,
    model: resolvedModel,
    baseUrl,
    systemPrompt: buildSystemInstruction('plain'),
    userPrompt: samplePrompt,
    enableMcpTools: false,
    maxOutputTokens,
  });
  const mcpReq = buildInitialProviderRequest({
    provider,
    model: resolvedModel,
    baseUrl,
    systemPrompt: buildSystemInstruction('mcp'),
    userPrompt: samplePrompt,
    enableMcpTools: mcpMode === 'tool-calling',
    maxOutputTokens,
  });
  validateHttpEndpointUrl(plainReq.url, 'provider endpoint URL');
  validateHttpEndpointUrl(mcpReq.url, 'provider endpoint URL');

  return {
    status: 'dry_run_validated',
    dryRun: true,
    scoresPopulated: false,
    fabricatedBaselines: false,
    benchmarkName: dataset.benchmarkName ?? null,
    groundTruthCapturedDate: dataset.capturedDate ?? null,
    datasetValidation,
    groundTruthFreshness: freshness,
    providerConfig: {
      provider,
      model: resolvedModel,
      endpointUrl: plainReq.url,
      mcpUrl,
      mcpMode,
      maxToolRounds,
      maxOutputTokens,
      mcpToolsDeclared:
        mcpMode === 'tool-calling' ? RATE_MCP_SHOPPING_TOOLS.length : 0,
      mcpEndpointVerifiedFormat: mcpReq.url === plainReq.url,
      requiredEnvVar: SUPPORTED_PROVIDERS[provider].defaultEnvVar,
    },
    validatedOutputPath: resolvedOut,
    comparison: null,
    cases: [],
  };
}

/**
 * Executes a live head-to-head Plain LLM vs LLM + Rate MCP benchmark run across
 * `dataset.cases` within the same fresh ground-truth capture window.
 */
export async function runHeadToHeadBenchmark({
  dataset,
  provider = 'openai',
  model = null,
  baseUrl = null,
  envVarName = null,
  env = process.env,
  mcpUrl = DEFAULT_MCP_URL,
  mcpMode = 'tool-calling',
  mcpDelayMs = 1150,
  maxToolRounds = DEFAULT_MAX_TOOL_ROUNDS,
  maxOutputTokens = 1024,
  priceTolerancePct = DEFAULT_PRICE_TOLERANCE_PCT,
  maxFreshnessHours = DEFAULT_MAX_FRESHNESS_HOURS,
  maxGroundTruthAgeHours = DEFAULT_MAX_GROUND_TRUTH_AGE_HOURS,
  allowStaleGroundTruth = false,
  allowArmErrors = false,
  partialOutPath = null,
  retryBaseDelayMs = 800,
  inputCostPer1mUsd = null,
  outputCostPer1mUsd = null,
  casesLabel = 'cases.pilot.json',
  nowMs = Date.now(),
  fetchImpl = globalThis.fetch,
  onProgress = null,
} = {}) {
  if (!SUPPORTED_PROVIDERS[provider]) {
    throw new Error(
      `Unsupported --provider "${provider}". Expected one of: ${Object.keys(SUPPORTED_PROVIDERS).join(', ')}`
    );
  }
  if (mcpMode !== 'tool-calling' && mcpMode !== 'prefetch') {
    throw new Error(
      `Unsupported --mcp-mode "${mcpMode}". Expected "tool-calling" or "prefetch".`
    );
  }

  validateRunnerNumericOptions({
    mcpMode,
    maxToolRounds,
    maxOutputTokens,
    mcpDelayMs,
    priceTolerancePct,
    maxFreshnessHours,
    maxGroundTruthAgeHours,
    inputCostPer1mUsd,
    outputCostPer1mUsd,
  });
  validateHttpEndpointUrl(mcpUrl, '--mcp-url');

  validateBenchmarkDataset(dataset);
  const freshnessStatus = enforceGroundTruthFreshness(dataset, {
    maxGroundTruthAgeHours,
    allowStaleGroundTruth,
    nowMs,
    casesLabel,
  });

  const resolvedModel = model || SUPPORTED_PROVIDERS[provider].defaultModel;
  const sampleReq = buildInitialProviderRequest({
    provider,
    model: resolvedModel,
    baseUrl,
    systemPrompt: '',
    userPrompt: '',
    enableMcpTools: false,
    maxOutputTokens,
  });
  validateHttpEndpointUrl(sampleReq.url, 'provider endpoint URL');

  const { apiKey, resolvedEnvName } = resolveProviderEnv({
    provider,
    envVarName,
    env,
  });
  const allowedCitationDomains = buildAllowedCitationDomainList(mcpUrl);

  const mcpClient = new RateMcpProbeClient({
    mcpUrl,
    delayMs: mcpDelayMs,
    fetchImpl,
  });

  const startedAt = new Date().toISOString();
  const initRes = await mcpClient.rpc('initialize', {
    protocolVersion: MCP_PROTOCOL_VERSION,
    capabilities: {},
    clientInfo: {
      name: 'rate-ai-shopping-accuracy-head-to-head',
      version: '2.0.0',
    },
  });
  if (initRes.httpStatus !== 200 || initRes.rpcError || !initRes.result) {
    throw new Error(
      `MCP initialize failed (HTTP ${initRes.httpStatus}): ${redactAndBoundErrorText(safeFormatErrorValue(initRes.rpcError))}`
    );
  }

  const serverInfo = initRes.result?.serverInfo ?? null;
  const negotiatedProtocolVersion = initRes.result?.protocolVersion ?? null;

  const validCases = [];
  const caseRecords = [];
  const erroredCases = [];
  const plainArmEntries = [];
  const mcpArmEntries = [];

  for (let idx = 0; idx < dataset.cases.length; idx += 1) {
    const c = dataset.cases[idx];
    const userPrompt = buildCaseUserPrompt(c);

    try {
      // Arm 1: Plain LLM (zero Rate MCP tools and zero Rate MCP context).
      const plainStarted = performance.now();
      const plainConv = await invokeProviderConversation(provider, {
        apiKey,
        model: resolvedModel,
        baseUrl,
        systemPrompt: buildSystemInstruction('plain'),
        userPrompt,
        mcpClient: null,
        maxToolRounds: 0,
        maxOutputTokens,
        retryBaseDelayMs,
        fetchImpl,
      });
      const plainWallLatencyMs =
        Math.round((performance.now() - plainStarted) * 100) / 100;

      const plainDraft = normalizeLlmShoppingOutput(plainConv.rawText, {
        benchmarkCase: c,
        latencyMs: plainWallLatencyMs,
      });
      const plainCiteCheck = plainDraft.citationUrl
        ? await verifyCitationUrlLive(
            plainDraft.citationUrl,
            allowedCitationDomains,
            fetchImpl
          )
        : { httpStatus: null, finalUrl: null, latencyMs: null, error: null };
      // Never fall back to model-reported HTTP status or final URL.
      const plainCandidateOutput = {
        ...plainDraft,
        citationFinalUrl: plainCiteCheck.finalUrl,
        citationHttpStatus: plainCiteCheck.httpStatus,
      };

      // Arm 2: LLM + Rate MCP (same model, same prompt, grounded via Rate MCP).
      const mcpStarted = performance.now();
      let mcpConv;
      if (mcpMode === 'prefetch') {
        const prefetched = await prefetchMcpContextForCase(mcpClient, c);
        const groundedPrompt = `${userPrompt}\n\nDữ liệu thực tế vừa truy xuất trực tiếp từ Rate MCP (${mcpUrl}):\n<rate_mcp_live_context>\n${prefetched.contextJson}\n</rate_mcp_live_context>`;
        const conv = await invokeProviderConversation(provider, {
          apiKey,
          model: resolvedModel,
          baseUrl,
          systemPrompt: buildSystemInstruction('mcp'),
          userPrompt: groundedPrompt,
          mcpClient: null,
          maxToolRounds: 0,
          maxOutputTokens,
          retryBaseDelayMs,
          fetchImpl,
        });
        mcpConv = {
          ...conv,
          mcpState: prefetched.mcpState,
        };
      } else {
        mcpConv = await invokeProviderConversation(provider, {
          apiKey,
          model: resolvedModel,
          baseUrl,
          systemPrompt: buildSystemInstruction('mcp'),
          userPrompt,
          mcpClient,
          maxToolRounds,
          maxOutputTokens,
          retryBaseDelayMs,
          fetchImpl,
        });
      }
      const mcpWallLatencyMs =
        Math.round((performance.now() - mcpStarted) * 100) / 100;

      const mcpDraft = normalizeLlmShoppingOutput(mcpConv.rawText, {
        benchmarkCase: c,
        latencyMs: mcpWallLatencyMs,
      });
      const mcpCiteCheck = mcpDraft.citationUrl
        ? await verifyCitationUrlLive(
            mcpDraft.citationUrl,
            allowedCitationDomains,
            fetchImpl
          )
        : { httpStatus: null, finalUrl: null, latencyMs: null, error: null };
      const mcpCandidateOutput = {
        ...mcpDraft,
        citationFinalUrl: mcpCiteCheck.finalUrl,
        citationHttpStatus: mcpCiteCheck.httpStatus,
      };

      // Score both arms at the exact same evaluation timestamp for paired fairness.
      const evaluatedAt = new Date().toISOString();
      const scoreOpts = {
        evaluatedAt,
        priceTolerancePct,
        maxFreshnessHours,
      };
      const plainScored = scoreCase(c, plainCandidateOutput, scoreOpts);
      const mcpScored = scoreCase(c, mcpCandidateOutput, scoreOpts);

      const plainTelemetry = {
        latencyMs: plainWallLatencyMs,
        llmLatencyMs: plainConv.llmLatencyMs,
        inputTokens: plainConv.inputTokens,
        outputTokens: plainConv.outputTokens,
        ...(plainConv.thoughtsTokens !== undefined
          ? { thoughtsTokens: plainConv.thoughtsTokens }
          : {}),
        totalTokens: plainConv.totalTokens,
        estimatedCostUsd: computeEstimatedCostUsd(
          plainConv.inputTokens,
          plainConv.outputTokens,
          inputCostPer1mUsd,
          outputCostPer1mUsd
        ),
        mcpToolCalls: 0,
        mcpRpcLatencyMs: 0,
        citationCheck: plainCiteCheck,
      };

      const mcpTelemetry = {
        latencyMs: mcpWallLatencyMs,
        llmLatencyMs: mcpConv.llmLatencyMs,
        mcpRpcLatencyMs: mcpConv.mcpState.rpcLatencyMs,
        mcpToolCalls: mcpConv.mcpState.toolCallCount,
        toolCallTrace: mcpConv.mcpState.toolTrace,
        bayesianRating5: mcpConv.mcpState.bayesianRating5,
        inStockOfferCount: mcpConv.mcpState.inStockOfferCount,
        inputTokens: mcpConv.inputTokens,
        outputTokens: mcpConv.outputTokens,
        ...(mcpConv.thoughtsTokens !== undefined
          ? { thoughtsTokens: mcpConv.thoughtsTokens }
          : {}),
        totalTokens: mcpConv.totalTokens,
        estimatedCostUsd: computeEstimatedCostUsd(
          mcpConv.inputTokens,
          mcpConv.outputTokens,
          inputCostPer1mUsd,
          outputCostPer1mUsd
        ),
        citationCheck: mcpCiteCheck,
      };

      const plainEntry = {
        caseId: c.id,
        rawResponseText: plainConv.rawText,
        candidateOutput: plainCandidateOutput,
        scored: plainScored,
        telemetry: plainTelemetry,
      };
      const mcpEntry = {
        caseId: c.id,
        rawResponseText: mcpConv.rawText,
        candidateOutput: mcpCandidateOutput,
        scored: mcpScored,
        telemetry: mcpTelemetry,
      };

      validCases.push(c);
      plainArmEntries.push(plainEntry);
      mcpArmEntries.push(mcpEntry);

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
        plain: plainEntry,
        mcp: mcpEntry,
      };
      caseRecords.push(record);

      if (typeof onProgress === 'function') {
        onProgress({ index: idx + 1, total: dataset.cases.length, record });
      }
    } catch (err) {
      const errorMessage = redactAndBoundErrorText(
        safeFormatErrorValue(
          err instanceof Error ? err.message || err.name : err
        )
      );
      erroredCases.push({
        caseId: c.id,
        category: c.category,
        query: c.query,
        failedAt: new Date().toISOString(),
        error: errorMessage,
      });

      if (!allowArmErrors) {
        if (partialOutPath && caseRecords.length > 0) {
          fs.mkdirSync(path.dirname(partialOutPath), { recursive: true });
          fs.writeFileSync(
            partialOutPath,
            `${JSON.stringify(
              {
                schemaVersion: '2.0.0',
                mode: 'head_to_head_partial_abort',
                startedAt,
                abortedAt: new Date().toISOString(),
                failedCaseId: c.id,
                error: errorMessage,
                completedCaseCount: caseRecords.length,
                cases: caseRecords,
              },
              null,
              2
            )}\n`,
            'utf8'
          );
        }
        const safeErr = new Error(errorMessage);
        safeErr.completedCases = caseRecords;
        safeErr.failedCaseId = c.id;
        throw safeErr;
      }
    }
  }

  const finishedAt = new Date().toISOString();
  const plainLabel = `Plain ${provider.toUpperCase()} (${resolvedModel})`;
  const mcpLabel = `${provider.toUpperCase()} (${resolvedModel}) + Rate MCP`;

  const comparison =
    validCases.length > 0
      ? aggregateHeadToHead(validCases, plainArmEntries, mcpArmEntries, {
          priceTolerancePct,
          maxFreshnessHours,
          metadata: {
            runner: 'rate-ai-shopping-head-to-head',
            provider,
            model: resolvedModel,
            plainLabel,
            mcpLabel,
            mcpMode,
            mcpUrl,
            protocolVersion: negotiatedProtocolVersion,
            serverInfo,
            startedAt,
            finishedAt,
            priceTolerancePct,
            maxFreshnessHours,
            erroredCaseCount: erroredCases.length,
          },
          plainMetadata: {
            arm: 'plain_llm',
            label: plainLabel,
            provider,
            model: resolvedModel,
            startedAt,
            finishedAt,
          },
          mcpMetadata: {
            arm: 'llm_plus_rate_mcp',
            label: mcpLabel,
            provider,
            model: resolvedModel,
            mcpUrl,
            mcpMode,
            protocolVersion: negotiatedProtocolVersion,
            serverInfo,
            startedAt,
            finishedAt,
          },
        })
      : null;

  return {
    schemaVersion: '2.0.0',
    mode: 'head_to_head',
    benchmarkName: dataset.benchmarkName,
    groundTruthCapturedDate: dataset.capturedDate,
    groundTruthFreshness: freshnessStatus,
    phase: 'phase2_head_to_head_plain_llm_vs_rate_mcp',
    model: {
      provider,
      modelId: resolvedModel,
      envVarUsed: resolvedEnvName,
      plainLabel,
      mcpLabel,
      mcpMode,
      mcpUrl,
      protocolVersion: negotiatedProtocolVersion,
      serverInfo,
    },
    startedAt,
    finishedAt,
    erroredCases,
    comparison,
    cases: caseRecords,
  };
}

async function main() {
  const { values } = parseArgs({
    options: {
      cases: {
        type: 'string',
        default: path.join(__dirname, 'cases.pilot.json'),
      },
      provider: { type: 'string', default: 'openai' },
      model: { type: 'string' },
      'api-base-url': { type: 'string' },
      'provider-env': { type: 'string' },
      'mcp-url': { type: 'string', default: DEFAULT_MCP_URL },
      'mcp-mode': { type: 'string', default: 'tool-calling' },
      'delay-ms': { type: 'string', default: '1150' },
      'max-tool-rounds': {
        type: 'string',
        default: String(DEFAULT_MAX_TOOL_ROUNDS),
      },
      'max-output-tokens': { type: 'string', default: '1024' },
      out: { type: 'string' },
      overwrite: { type: 'boolean', default: false },
      'dry-run': { type: 'boolean', default: false },
      'enforce-fresh-ground-truth': { type: 'boolean', default: false },
      'allow-stale-ground-truth': { type: 'boolean', default: false },
      'allow-arm-errors': { type: 'boolean', default: false },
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
      'input-cost-per-1m-usd': { type: 'string' },
      'output-cost-per-1m-usd': { type: 'string' },
    },
  });

  const provider = String(values.provider || 'openai').toLowerCase();
  const dataset = JSON.parse(fs.readFileSync(values.cases, 'utf8'));

  const inputCost =
    values['input-cost-per-1m-usd'] !== undefined
      ? Number(values['input-cost-per-1m-usd'])
      : null;
  const outputCost =
    values['output-cost-per-1m-usd'] !== undefined
      ? Number(values['output-cost-per-1m-usd'])
      : null;

  if (values['dry-run']) {
    const dryReport = runHeadToHeadDryRun({
      dataset,
      casesPath: values.cases,
      outPath: values.out || null,
      allowOverwrite: values.overwrite,
      provider,
      model: values.model || null,
      baseUrl: values['api-base-url'] || null,
      mcpUrl: values['mcp-url'],
      mcpMode: values['mcp-mode'],
      mcpDelayMs: Number(values['delay-ms']),
      maxToolRounds: Number(values['max-tool-rounds']),
      maxOutputTokens: Number(values['max-output-tokens']),
      priceTolerancePct: Number(values['tolerance-pct']),
      maxFreshnessHours: Number(values['max-freshness-hours']),
      maxGroundTruthAgeHours: Number(values['max-ground-truth-age-hours']),
      inputCostPer1mUsd: inputCost,
      outputCostPer1mUsd: outputCost,
      enforceFreshGroundTruth: values['enforce-fresh-ground-truth'],
    });
    console.log(JSON.stringify(dryReport, null, 2));
    return;
  }

  const resolvedModel =
    values.model || SUPPORTED_PROVIDERS[provider]?.defaultModel || 'model';
  const targetOut = assertSafeOutputPath(
    values.out ||
      buildDefaultOutputPath({
        dir: __dirname,
        provider,
        model: resolvedModel,
      }),
    {
      casesPath: values.cases,
      allowOverwrite: values.overwrite,
    }
  );
  const partialOutPath = `${targetOut}.partial.json`;

  console.log(
    `[head-to-head] Running ${provider} (${resolvedModel}) Plain vs Rate MCP (${values['mcp-mode']}) across ${dataset.cases.length} cases...`
  );

  const report = await runHeadToHeadBenchmark({
    dataset,
    provider,
    model: resolvedModel,
    baseUrl: values['api-base-url'] || null,
    envVarName: values['provider-env'] || null,
    mcpUrl: values['mcp-url'],
    mcpMode: values['mcp-mode'],
    mcpDelayMs: Number(values['delay-ms']),
    maxToolRounds: Number(values['max-tool-rounds']),
    maxOutputTokens: Number(values['max-output-tokens']),
    priceTolerancePct: Number(values['tolerance-pct']),
    maxFreshnessHours: Number(values['max-freshness-hours']),
    maxGroundTruthAgeHours: Number(values['max-ground-truth-age-hours']),
    allowStaleGroundTruth: values['allow-stale-ground-truth'],
    allowArmErrors: values['allow-arm-errors'],
    partialOutPath,
    inputCostPer1mUsd: inputCost,
    outputCostPer1mUsd: outputCost,
    casesLabel: path.basename(values.cases),
    onProgress: ({ index, total, record }) => {
      const pPct = record.plain.scored.compositePct;
      const mPct = record.mcp.scored.compositePct;
      const diff = Math.round((mPct - pPct) * 100) / 100;
      const sign = diff > 0 ? '+' : '';
      console.log(
        `[${String(index).padStart(2, '0')}/${total}] ${record.caseId} | plain=${pPct}% (${record.plain.telemetry.latencyMs}ms) vs mcp=${mPct}% (${record.mcp.telemetry.latencyMs}ms) | lift=${sign}${diff}pp`
      );
    },
  });

  fs.mkdirSync(path.dirname(targetOut), { recursive: true });
  fs.writeFileSync(targetOut, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
  const comp = report.comparison;
  console.log(`\n[head-to-head] Wrote paired results to ${targetOut}`);
  if (comp) {
    console.log(
      `[head-to-head] Composite: Plain=${comp.overallCompositeAccuracy.plainAccuracyPct}% vs MCP=${comp.overallCompositeAccuracy.mcpAccuracyPct}% (lift=${comp.overallCompositeAccuracy.liftPctPoints > 0 ? '+' : ''}${comp.overallCompositeAccuracy.liftPctPoints}pp) | Case W/L/T=${comp.caseOutcomes.wins}/${comp.caseOutcomes.losses}/${comp.caseOutcomes.ties}`
    );
  } else {
    console.log(
      `[head-to-head] No valid paired cases completed (erroredCases=${report.erroredCases.length}).`
    );
  }
}

const isDirectRun =
  process.argv[1] &&
  path.resolve(process.argv[1]) ===
    path.resolve(fileURLToPath(import.meta.url));

if (isDirectRun) {
  main().catch((err) => {
    const message = redactAndBoundErrorText(
      safeFormatErrorValue(
        err instanceof Error ? err.message || err.name : err
      ),
      1000
    );
    console.error(`[head-to-head] Fatal error: ${message}`);
    process.exitCode = 1;
  });
}
