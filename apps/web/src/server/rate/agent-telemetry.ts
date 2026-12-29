import 'server-only';
import { metric } from '@vercel/functions';
import {
  appendItem,
  isPlainRecord,
  normalizeZero,
  safeIsArray,
  sanitizeLoneSurrogates,
  setSafeOwnProperty,
} from '@/lib/client-guards';

export const DATA_FRESHNESS_HEADER = 'X-Rate-Data-Freshness';
export const DATA_FRESHNESS_UNKNOWN = 'unknown';

export const MCP_CALLS_METRIC = 'rate.mcp.calls';
export const MCP_DURATION_METRIC = 'rate.mcp.duration_ms';
export const PUBLIC_API_CALLS_METRIC = 'rate.api.calls';
export const PUBLIC_API_DURATION_METRIC = 'rate.api.duration_ms';

export const AGENT_CLIENT_GROUPS = [
  'chatgpt',
  'claude',
  'gemini',
  'perplexity',
  'mcp-client',
  'browser',
  'bot',
  'other',
] as const;

export type AgentClientGroup = (typeof AGENT_CLIENT_GROUPS)[number];

export const TELEMETRY_OUTCOMES = [
  'success',
  'client_error',
  'rate_limited',
  'error',
] as const;

export type TelemetryOutcome = (typeof TELEMETRY_OUTCOMES)[number];

export const PUBLIC_API_ENDPOINTS = [
  '/api/v1/rate/products',
  '/api/v1/rate/deals',
  '/api/v1/rate/compare',
  '/api/v1/rate/versus',
  '/api/v1/rate/inspect',
  '/api/v1/rate/merchants',
  '/api/v1/rate/ai-digest',
  '/api/v1/rate/buy-or-wait',
  '/api/v1/rate/watchlist/intent-parse',
  '/api/v1/rate/watchlist/intent-match',
  '/api/v1/rate/watchlist/intent-check',
  '/api/v1/rate/origin-lookup',
  '/api/v1/rate/origin-evidence/[uid]',
  '/api/v1/rate/markdown',
  '/api/v1/rate/combo-cart',
  '/api/v1/rate/leaderboard',
  '/api/v1/rate/businesses',
  '/api/v1/rate/merchants/directory',
  '/api/v1/rate/businesses/[slug]',
  '/api/v1/rate/products/[slug]',
  '/api/v1/rate/merchants/[id]',
  '/api/v1/rate/stats',
  '/api/v1/rate/chains/[slug]/branches',
  '/api/v1/rate/item-size/[slug]',
  '/api/v1/rate/lookup',
  '/api/v1/rate/requests',
  '/api/v1/rate/reviews',
  '/api/v1/rate/openapi',
] as const;

export type PublicApiEndpoint = (typeof PUBLIC_API_ENDPOINTS)[number];

export const MCP_METHOD_TAGS = [
  'initialize',
  'notifications',
  'ping',
  'tools/list',
  'tools/call',
  'resources/list',
  'resources/templates/list',
  'resources/read',
  'prompts/list',
  'prompts/get',
  'completion/complete',
  'http_method_not_allowed',
  'invalid_request',
  'other',
] as const;

export type McpMethodTag = (typeof MCP_METHOD_TAGS)[number];

export const MCP_TOOL_TAGS = [
  'search_verified_catalog',
  'get_22_store_offers_and_price_truth',
  'compare_devices_by_use_case',
  'audit_listing_url',
  'get_genuine_deals',
  'optimize_combo_cart',
  'calculate_effective_price',
  'get_chain_branches',
  'get_place_location_facets',
  'get_item_relations',
  'get_bank_type_facets',
  'search_verified_businesses',
  'get_business_profile',
  'get_merchant_trust_profile',
  'get_category_leaderboard',
  'get_reviewer_profile',
  'get_price_history_summary',
  'get_item_review_highlights',
  'verify_product_origin',
  'match_shopping_intent',
  'advise_buy_or_wait',
  'none',
  'unknown',
] as const;

export type McpToolTag = (typeof MCP_TOOL_TAGS)[number];

export type MetricAttributes = Record<string, string>;

export type MetricEmitterFn = (
  name: string,
  value: number,
  attributes?: MetricAttributes
) => void;

const UNSAFE_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
]);

const TELEMETRY_OUTCOME_SET: ReadonlySet<string> = new Set(TELEMETRY_OUTCOMES);
const PUBLIC_API_ENDPOINT_SET: ReadonlySet<string> = new Set(
  PUBLIC_API_ENDPOINTS
);
const KNOWN_MCP_METHODS_SET: ReadonlySet<string> = new Set(MCP_METHOD_TAGS);
const KNOWN_MCP_TOOLS_SET: ReadonlySet<string> = new Set(
  MCP_TOOL_TAGS.filter((t) => t !== 'none' && t !== 'unknown')
);

const LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;
const CONTROL_CHAR_RE = /\p{Cc}+/gu;
const ARRAY_INDEX_RE = /^(?:0|[1-9]\d*)$/;

const MAX_UA_SCAN_LENGTH = 512;
const MAX_DURATION_MS = 300_000;
const MIN_FRESHNESS_EPOCH_MS = Date.UTC(2000, 0, 1, 0, 0, 0, 0);
const MAX_FRESHNESS_EPOCH_MS = Date.UTC(2100, 0, 1, 0, 0, 0, 0);

const ISO_TIMESTAMP_RE =
  /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,9}))?(Z|([+-])(\d{2})(?::?(\d{2}))?)$/i;

const CHATGPT_UA_RE = /chatgpt-user|oai-searchbot|gptbot|chatgpt|openai\b/;
const CLAUDE_UA_RE =
  /claudebot|claude-web|claude-user|claude-searchbot|anthropic-ai|claude-code|\bclaude\b|\banthropic\b/;
const GEMINI_UA_RE =
  /google-extended|gemini-deep-research|\bgemini\b|antigravity|vertex-ai/;
const PERPLEXITY_UA_RE = /perplexitybot|perplexity-user|perplexity/;
const MCP_CLIENT_UA_RE =
  /modelcontextprotocol|\bmcp[-/_ ]|\bmcp\b|dosclaw|cursor\/|windsurf|cline|zed\/|continue-dev/;
const BOT_UA_RE =
  /googlebot|googleother|bingbot|bingpreview|duckduckbot|slurp|baiduspider|yandexbot|bytespider|ccbot|amazonbot|applebot|meta-externalagent|facebookexternalhit|twitterbot|linkedinbot|discordbot|telegrambot|whatsapp|\bbot\b|\bcrawler\b|\bspider\b|headlesschrome|phantomjs|playwright|puppeteer|curl\/|wget\/|python-requests|python-httpx|httpx\/|aiohttp\/|go-http-client|axios\/|node-fetch|undici|okhttp|java\/|libwww-perl|scrapy/;
const BROWSER_MOZILLA_RE = /mozilla\/5\.0/;
const BROWSER_ENGINE_RE =
  /applewebkit|gecko\/|chrome\/|safari\/|firefox\/|edg\/|opr\//;

let testMetricSink: MetricEmitterFn | null = null;

/**
 * Installs or clears an in-memory metric sink for deterministic unit testing.
 * Production code leaves this `null` and delegates directly to `@vercel/functions`.
 */
export function setTelemetryMetricSinkForTests(
  sink: MetricEmitterFn | null
): void {
  testMetricSink = typeof sink === 'function' ? sink : null;
}

const RECORDS_FRESHNESS_CHUNK_SIZE = 200;
export const DEFAULT_MAX_FRESHNESS_OFFERS = 20_000;
const MAX_FRESHNESS_OFFER_GROUPS = DEFAULT_MAX_FRESHNESS_OFFERS;

function isUnsafeKey(key: string): boolean {
  if (UNSAFE_KEYS.has(key.toLowerCase())) {
    return true;
  }
  const cleaned = sanitizeLoneSurrogates(key);
  return cleaned !== key && UNSAFE_KEYS.has(cleaned.toLowerCase());
}

function safeGetOwn(obj: Record<string, unknown>, key: string): unknown {
  if (isUnsafeKey(key)) return undefined;
  try {
    return Object.hasOwn(obj, key) ? obj[key] : undefined;
  } catch {
    return undefined;
  }
}

function safeOwnRecordKeys(obj: Record<string, unknown>): string[] {
  let rawKeys: string[];
  try {
    rawKeys = Object.keys(obj);
  } catch {
    return [];
  }
  const out: string[] = [];
  for (let i = 0; i < rawKeys.length; i += 1) {
    const key = rawKeys[i];
    if (typeof key === 'string' && !isUnsafeKey(key)) {
      appendItem(out, key);
    }
  }
  return out;
}

function collectDenseOwnItems<T>(input: unknown, maxItems: number): T[] {
  const out: T[] = [];
  if (maxItems <= 0) return out;
  forEachDenseOwnItem(input, maxItems, (entry) => {
    if (entry !== undefined) {
      appendItem(out, entry as T);
    }
  });
  return out;
}

/**
 * Starts a monotonic elapsed timer (milliseconds) preferring
 * `globalThis.performance.now()` with a safe `Date.now()` fallback.
 * Never throws and clamps negative or non-finite deltas to `0`.
 */
export function startMonotonicTimer(): () => number {
  try {
    if (typeof globalThis.performance?.now === 'function') {
      const start = globalThis.performance.now();
      if (typeof start === 'number' && Number.isFinite(start)) {
        return () => {
          try {
            const end = globalThis.performance.now();
            if (typeof end === 'number' && Number.isFinite(end)) {
              const delta = end - start;
              return delta > 0 ? normalizeZero(delta) : 0;
            }
          } catch {
            // Ignore clock read failure.
          }
          return 0;
        };
      }
    }
  } catch {
    // Fall through to Date.now fallback.
  }
  try {
    const start = Date.now();
    if (typeof start === 'number' && Number.isFinite(start)) {
      return () => {
        try {
          const end = Date.now();
          if (typeof end === 'number' && Number.isFinite(end)) {
            const delta = end - start;
            return delta > 0 ? normalizeZero(delta) : 0;
          }
        } catch {
          // Ignore clock read failure.
        }
        return 0;
      };
    }
  } catch {
    // Ignore clock read failure.
  }
  return () => 0;
}

function getOwnArrayIndices(
  value: unknown,
  options?: { sort?: boolean }
): number[] | null {
  if (!safeIsArray(value)) return null;
  let len = 0;
  try {
    const rawLen = value.length;
    len =
      typeof rawLen === 'number' && Number.isSafeInteger(rawLen) && rawLen > 0
        ? rawLen
        : 0;
  } catch {
    return null;
  }
  if (len === 0) return [];

  let ownKeys: string[];
  try {
    ownKeys = Object.getOwnPropertyNames(value);
  } catch {
    return null;
  }

  const shouldSort = options?.sort ?? true;
  const indices: number[] = [];
  let prev = -1;
  let isSorted = true;
  for (let i = 0; i < ownKeys.length; i += 1) {
    const key = ownKeys[i];
    if (typeof key !== 'string' || !ARRAY_INDEX_RE.test(key)) continue;
    const idx = Number.parseInt(key, 10);
    if (Number.isSafeInteger(idx) && idx >= 0 && idx < len) {
      if (shouldSort && isSorted) {
        if (idx < prev) {
          isSorted = false;
        } else {
          prev = idx;
        }
      }
      indices.push(idx);
    }
  }
  if (shouldSort && !isSorted) {
    indices.sort((a, b) => a - b);
  }
  return indices;
}

function forEachDenseOwnItem(
  value: unknown,
  maxItems: number,
  visitor: (item: unknown) => void
): void {
  const indices = getOwnArrayIndices(value);
  if (!indices || indices.length === 0 || !safeIsArray(value)) return;

  let visited = 0;
  for (let i = 0; i < indices.length && visited < maxItems; i += 1) {
    const idx = indices[i];
    if (idx === undefined) continue;
    let entry: unknown;
    try {
      if (!Object.hasOwn(value, idx)) continue;
      entry = value[idx];
    } catch {
      continue;
    }
    visited += 1;
    visitor(entry);
  }
}

function sanitizeBoundedAsciiToken(raw: unknown, maxLen: number): string {
  if (typeof raw !== 'string') return '';
  const sliced = raw
    .slice(0, maxLen * 2)
    .replace(LONE_SURROGATE_RE, '')
    .replace(CONTROL_CHAR_RE, '')
    .trim();
  return sliced.slice(0, maxLen);
}

/**
 * Safely reads the `User-Agent` header from a Next.js / Fetch Request object
 * without throwing on revoked Proxies or partial mock requests.
 */
export function extractRequestUserAgent(request: unknown): string | null {
  if (!request || typeof request !== 'object') return null;
  try {
    const headers = (request as { headers?: unknown }).headers;
    if (!headers || typeof headers !== 'object') return null;
    const getFn = (headers as { get?: unknown }).get;
    if (typeof getFn !== 'function') return null;
    const ua = (headers as Headers).get('user-agent');
    return typeof ua === 'string' ? ua : null;
  } catch {
    return null;
  }
}

/**
 * Classifies an arbitrary `User-Agent` header into a strict 8-value enum
 * so custom metrics never emit raw User-Agent strings or unbounded cardinality.
 */
export function classifyAgentClientGroup(userAgent: unknown): AgentClientGroup {
  if (typeof userAgent !== 'string') return 'other';
  const normalized = sanitizeBoundedAsciiToken(
    userAgent,
    MAX_UA_SCAN_LENGTH
  ).toLowerCase();
  if (!normalized) return 'other';

  if (CHATGPT_UA_RE.test(normalized)) return 'chatgpt';
  if (CLAUDE_UA_RE.test(normalized)) return 'claude';
  if (GEMINI_UA_RE.test(normalized)) return 'gemini';
  if (PERPLEXITY_UA_RE.test(normalized)) return 'perplexity';
  if (MCP_CLIENT_UA_RE.test(normalized)) return 'mcp-client';
  if (BOT_UA_RE.test(normalized)) return 'bot';
  if (
    BROWSER_MOZILLA_RE.test(normalized) &&
    BROWSER_ENGINE_RE.test(normalized)
  ) {
    return 'browser';
  }
  return 'other';
}

export function normalizeMcpMethodTag(rawMethod: unknown): McpMethodTag {
  const token = sanitizeBoundedAsciiToken(rawMethod, 128);
  if (!token) return 'invalid_request';
  if (
    token === 'notifications/initialized' ||
    token.startsWith('notifications/')
  ) {
    return 'notifications';
  }
  if (
    KNOWN_MCP_METHODS_SET.has(token) &&
    token !== 'other' &&
    token !== 'invalid_request'
  ) {
    return token as McpMethodTag;
  }
  return 'other';
}

export function normalizeMcpToolTag(
  rawTool: unknown,
  methodTag?: McpMethodTag
): McpToolTag {
  if (methodTag !== undefined && methodTag !== 'tools/call') {
    return 'none';
  }
  if (rawTool === undefined || rawTool === null || rawTool === '') {
    return methodTag === 'tools/call' ? 'unknown' : 'none';
  }
  const token = sanitizeBoundedAsciiToken(rawTool, 128);
  if (!token) return 'unknown';
  if (KNOWN_MCP_TOOLS_SET.has(token)) {
    return token as McpToolTag;
  }
  return 'unknown';
}

export function classifyHttpOutcome(status: unknown): TelemetryOutcome {
  if (typeof status !== 'number' || !Number.isFinite(status)) return 'error';
  const code = Math.trunc(status);
  if (code === 429) return 'rate_limited';
  if (code >= 200 && code < 300) return 'success';
  if (code >= 400 && code < 500) return 'client_error';
  return 'error';
}

function normalizeOutcomeTag(rawOutcome: unknown): TelemetryOutcome {
  if (typeof rawOutcome === 'string' && TELEMETRY_OUTCOME_SET.has(rawOutcome)) {
    return rawOutcome as TelemetryOutcome;
  }
  return 'error';
}

function sanitizeDurationMs(rawDurationMs: unknown): number {
  if (
    typeof rawDurationMs !== 'number' ||
    !Number.isFinite(rawDurationMs) ||
    rawDurationMs < 0
  ) {
    return 0;
  }
  const clamped = Math.min(Math.round(rawDurationMs), MAX_DURATION_MS);
  return clamped === 0 ? 0 : clamped;
}

function emitSafeMetric(
  name: string,
  value: number,
  attributes: MetricAttributes,
  customEmitter?: MetricEmitterFn
): void {
  const sink =
    typeof customEmitter === 'function'
      ? customEmitter
      : (testMetricSink ?? metric);
  try {
    sink(name, value, attributes);
  } catch {
    // Telemetry must never break or degrade API/MCP request handling.
  }
}

export interface RecordMcpCallMetricInput {
  readonly method: unknown;
  readonly tool?: unknown;
  readonly userAgent?: unknown;
  readonly outcome: TelemetryOutcome | string;
  readonly durationMs: unknown;
  readonly emit?: MetricEmitterFn;
}

/**
 * Emits at most 2 bounded, zero-PII custom metrics for an MCP invocation:
 * - `rate.mcp.calls` (counter = 1)
 * - `rate.mcp.duration_ms` (non-negative finite duration in ms)
 */
export function recordMcpCallMetric(input: RecordMcpCallMetricInput): void {
  if (!input || typeof input !== 'object') return;
  const methodTag =
    typeof input.method === 'string' && KNOWN_MCP_METHODS_SET.has(input.method)
      ? (input.method as McpMethodTag)
      : normalizeMcpMethodTag(input.method);
  const toolTag = normalizeMcpToolTag(input.tool, methodTag);
  const clientGroup = classifyAgentClientGroup(input.userAgent);
  const outcomeTag = normalizeOutcomeTag(input.outcome);
  const duration = sanitizeDurationMs(input.durationMs);

  const tags: MetricAttributes = {};
  setSafeOwnProperty(tags, 'method', methodTag);
  setSafeOwnProperty(tags, 'tool', toolTag);
  setSafeOwnProperty(tags, 'client_group', clientGroup);
  setSafeOwnProperty(tags, 'outcome', outcomeTag);

  emitSafeMetric(MCP_CALLS_METRIC, 1, tags, input.emit);
  emitSafeMetric(MCP_DURATION_METRIC, duration, tags, input.emit);
}

export interface RecordPublicApiCallMetricInput {
  readonly endpoint: PublicApiEndpoint;
  readonly userAgent?: unknown;
  readonly outcome: TelemetryOutcome | string;
  readonly durationMs: unknown;
  readonly emit?: MetricEmitterFn;
}

/**
 * Emits at most 2 bounded, zero-PII custom metrics for a core public read API request:
 * - `rate.api.calls` (counter = 1)
 * - `rate.api.duration_ms` (non-negative finite duration in ms)
 */
export function recordPublicApiCallMetric(
  input: RecordPublicApiCallMetricInput
): void {
  if (!input || typeof input !== 'object') return;
  if (
    typeof input.endpoint !== 'string' ||
    !PUBLIC_API_ENDPOINT_SET.has(input.endpoint)
  ) {
    return;
  }
  const clientGroup = classifyAgentClientGroup(input.userAgent);
  const outcomeTag = normalizeOutcomeTag(input.outcome);
  const duration = sanitizeDurationMs(input.durationMs);

  const tags: MetricAttributes = {};
  setSafeOwnProperty(tags, 'endpoint', input.endpoint);
  setSafeOwnProperty(tags, 'client_group', clientGroup);
  setSafeOwnProperty(tags, 'outcome', outcomeTag);

  emitSafeMetric(PUBLIC_API_CALLS_METRIC, 1, tags, input.emit);
  emitSafeMetric(PUBLIC_API_DURATION_METRIC, duration, tags, input.emit);
}

/**
 * Runs a public read handler and guarantees, without ever changing its body,
 * status or other headers, that the response carries `X-Rate-Data-Freshness`
 * (`'unknown'` unless the handler set it) and that exactly one bounded metric
 * pair is emitted. A rejecting handler is recorded as `error` and rethrown.
 */
export async function withPublicApiTelemetry<T extends Response>(
  endpoint: PublicApiEndpoint,
  request: unknown,
  handle: () => Promise<T>
): Promise<T> {
  const readElapsedMs = startMonotonicTimer();
  const userAgent = extractRequestUserAgent(request);
  let outcome: TelemetryOutcome = 'error';
  try {
    const response = await handle();
    outcome = classifyHttpOutcome(response.status);
    try {
      if (!response.headers.has(DATA_FRESHNESS_HEADER)) {
        response.headers.set(DATA_FRESHNESS_HEADER, DATA_FRESHNESS_UNKNOWN);
      }
    } catch {
      // Never let freshness header enforcement break a built response.
    }
    return response;
  } finally {
    recordPublicApiCallMetric({
      endpoint,
      userAgent,
      outcome,
      durationMs: readElapsedMs(),
    });
  }
}

function isGregorianLeapYear(year: number): boolean {
  return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
}

function daysInGregorianMonth(year: number, month: number): number {
  switch (month) {
    case 2:
      return isGregorianLeapYear(year) ? 29 : 28;
    case 4:
    case 6:
    case 9:
    case 11:
      return 30;
    default:
      return 31;
  }
}

/**
 * Strictly validates an ISO-8601 / RFC 3339 timestamp with explicit UTC or numeric offset
 * and returns its epoch milliseconds, or `null` on invalid syntax or calendar rollover.
 */
export function parseValidIsoTimestampMs(raw: unknown): number | null {
  if (typeof raw !== 'string') return null;
  if (raw.length < 19 || raw.length > 64) return null;
  const trimmed = raw.trim();
  if (
    trimmed.length < 19 ||
    trimmed.length > 64 ||
    LONE_SURROGATE_RE.test(trimmed)
  ) {
    LONE_SURROGATE_RE.lastIndex = 0;
    return null;
  }

  const match = ISO_TIMESTAMP_RE.exec(trimmed);
  if (!match) return null;

  const year = Number.parseInt(match[1]!, 10);
  const month = Number.parseInt(match[2]!, 10);
  const day = Number.parseInt(match[3]!, 10);
  const hour = Number.parseInt(match[4]!, 10);
  const minute = Number.parseInt(match[5]!, 10);
  const second = Number.parseInt(match[6]!, 10);
  const fracRaw = match[7] ?? '';
  const tzToken = match[8]!;

  if (year < 2000 || year > 2100) return null;
  if (month < 1 || month > 12) return null;
  if (day < 1 || day > daysInGregorianMonth(year, month)) return null;
  if (hour > 23 || minute > 59 || second > 59) return null;

  const millis = fracRaw
    ? Number.parseInt(fracRaw.slice(0, 3).padEnd(3, '0'), 10)
    : 0;

  let offsetMinutes = 0;
  if (tzToken !== 'Z' && tzToken !== 'z') {
    const sign = match[9] === '-' ? -1 : 1;
    const offH = Number.parseInt(match[10]!, 10);
    const offM = match[11] ? Number.parseInt(match[11], 10) : 0;
    if (offH > 14 || offM > 59 || (offH === 14 && offM > 0)) return null;
    offsetMinutes = sign * (offH * 60 + offM);
  }

  const utcMs =
    Date.UTC(year, month - 1, day, hour, minute, second, millis) -
    offsetMinutes * 60_000;
  if (
    !Number.isFinite(utcMs) ||
    utcMs < MIN_FRESHNESS_EPOCH_MS ||
    utcMs > MAX_FRESHNESS_EPOCH_MS
  ) {
    return null;
  }
  return utcMs;
}

/**
 * Resolves the newest valid ISO-8601 UTC timestamp from a bounded candidate list,
 * returning `'unknown'` when no valid timestamp is present.
 */
export function resolveNewestFreshnessIso(candidates: unknown): string {
  if (!safeIsArray(candidates)) return DATA_FRESHNESS_UNKNOWN;
  let newestMs: number | null = null;
  forEachDenseOwnItem(candidates, 1024, (candidate) => {
    const ms = parseValidIsoTimestampMs(candidate);
    if (ms !== null && (newestMs === null || ms > newestMs)) {
      newestMs = ms;
    }
  });
  return newestMs !== null
    ? new Date(newestMs).toISOString()
    : DATA_FRESHNESS_UNKNOWN;
}

/**
 * Extracts the newest valid ISO-8601 UTC freshness timestamp from an MCP
 * `structuredContent` payload, prioritizing `price_observed_at` over `observed_at`
 * so catalog/offer timestamps take precedence over request-level snapshot timestamps.
 */
export function extractMcpPayloadFreshness(
  structuredContent: unknown,
  isError?: boolean
): string {
  if (isError === true || !isPlainRecord(structuredContent)) {
    return DATA_FRESHNESS_UNKNOWN;
  }
  if (safeGetOwn(structuredContent, 'ok') === false) {
    return DATA_FRESHNESS_UNKNOWN;
  }

  const rootFreshnessSource = safeGetOwn(structuredContent, 'freshness_source');
  const rootObs = safeGetOwn(structuredContent, 'observed_at');
  const rootSnapshotObservedAt =
    rootFreshnessSource === 'cache_snapshot' && typeof rootObs === 'string'
      ? rootObs
      : null;

  const priceObservedCandidates: unknown[] = [];
  const observedCandidates: unknown[] = [];

  const queue: Array<{ node: unknown; depth: number }> = [
    { node: structuredContent, depth: 0 },
  ];
  let visitedNodes = 0;
  const MAX_VISITED_NODES = 160;
  const MAX_DEPTH = 4;

  while (queue.length > 0 && visitedNodes < MAX_VISITED_NODES) {
    const current = queue.shift();
    if (!current) break;
    const { node, depth } = current;
    visitedNodes += 1;

    if (safeIsArray(node)) {
      if (depth < MAX_DEPTH) {
        forEachDenseOwnItem(node, 64, (child) => {
          if (isPlainRecord(child) || safeIsArray(child)) {
            queue.push({ node: child, depth: depth + 1 });
          }
        });
      }
      continue;
    }

    if (!isPlainRecord(node)) continue;

    const isCacheSnapshotNode =
      safeGetOwn(node, 'freshness_source') === 'cache_snapshot';
    if (!isCacheSnapshotNode) {
      const priceObs = safeGetOwn(node, 'price_observed_at');
      if (typeof priceObs === 'string') {
        priceObservedCandidates.push(priceObs);
      }
      const obs = safeGetOwn(node, 'observed_at');
      if (
        typeof obs === 'string' &&
        (rootSnapshotObservedAt === null || obs !== rootSnapshotObservedAt)
      ) {
        observedCandidates.push(obs);
      }
    }

    if (depth >= MAX_DEPTH) continue;

    let keys: string[];
    try {
      keys = Object.keys(node);
    } catch {
      continue;
    }
    for (let i = 0; i < keys.length; i += 1) {
      const key = keys[i];
      if (!key || isUnsafeKey(key)) continue;
      if (key === 'price_observed_at' || key === 'observed_at') continue;
      const child = safeGetOwn(node, key);
      if (isPlainRecord(child) || safeIsArray(child)) {
        queue.push({ node: child, depth: depth + 1 });
      }
    }
  }

  const newestPriceObserved = resolveNewestFreshnessIso(
    priceObservedCandidates
  );
  if (newestPriceObserved !== DATA_FRESHNESS_UNKNOWN) {
    return newestPriceObserved;
  }
  return resolveNewestFreshnessIso(observedCandidates);
}

const RECORD_TIMESTAMP_KEYS = [
  'price_observed_at',
  'observed_at',
  'last_crawled_at',
  'updated_at',
  'review_risk_updated_at',
] as const;

const NESTED_RECORD_ARRAY_KEYS = [
  'variants',
  'genuineDeals',
  'fakeSaleTraps',
  'priceSpreadLeaders',
] as const;

interface FreshnessAccumulator {
  newestMs: number | null;
}

function recordTimestampCandidate(
  acc: FreshnessAccumulator,
  value: unknown
): void {
  if (typeof value !== 'string') return;
  const ms = parseValidIsoTimestampMs(value);
  if (ms !== null && (acc.newestMs === null || ms > acc.newestMs)) {
    acc.newestMs = ms;
  }
}

function collectFlatRecordNewestTimestamp(
  record: Record<string, unknown>,
  acc: FreshnessAccumulator
): void {
  for (let i = 0; i < RECORD_TIMESTAMP_KEYS.length; i += 1) {
    const key = RECORD_TIMESTAMP_KEYS[i]!;
    recordTimestampCandidate(acc, safeGetOwn(record, key));
  }
}

function collectRecordNewestTimestamp(
  record: Record<string, unknown>,
  acc: FreshnessAccumulator
): void {
  collectFlatRecordNewestTimestamp(record, acc);
  for (let n = 0; n < NESTED_RECORD_ARRAY_KEYS.length; n += 1) {
    const arrayKey = NESTED_RECORD_ARRAY_KEYS[n]!;
    const nestedItems = safeGetOwn(record, arrayKey);
    if (!safeIsArray(nestedItems)) continue;
    forEachDenseOwnItem(nestedItems, 250, (nested) => {
      if (!isPlainRecord(nested)) return;
      collectFlatRecordNewestTimestamp(nested, acc);
    });
  }
}

function scanOffersByMasterIdFreshness(
  offersByMasterId: unknown,
  acc: FreshnessAccumulator
): void {
  if (
    !offersByMasterId ||
    typeof offersByMasterId !== 'object' ||
    safeIsArray(offersByMasterId)
  ) {
    return;
  }
  try {
    const valuesFn = (offersByMasterId as ReadonlyMap<string, unknown>).values;
    if (typeof valuesFn !== 'function') return;
    let groupCount = 0;
    let visitedOfferCount = 0;
    for (const offerList of valuesFn.call(offersByMasterId)) {
      if (
        groupCount >= MAX_FRESHNESS_OFFER_GROUPS ||
        visitedOfferCount >= DEFAULT_MAX_FRESHNESS_OFFERS
      ) {
        break;
      }
      groupCount += 1;
      const remaining = DEFAULT_MAX_FRESHNESS_OFFERS - visitedOfferCount;
      forEachDenseOwnItem(offerList, remaining, (offer) => {
        visitedOfferCount += 1;
        if (isPlainRecord(offer)) {
          collectFlatRecordNewestTimestamp(offer, acc);
        }
      });
    }
  } catch {
    // Ignore malformed Map iterators or hostile values() getters.
  }
}

/**
 * Extracts the newest valid ISO-8601 UTC freshness timestamp across public read
 * API records (`MasterProduct`, `MerchantOffer`, `MerchantSummary`, `DealRadar`)
 * and optional offer-by-master `Map` collections. Scans every offer group and
 * offer entry in `offersByMasterId` up to `DEFAULT_MAX_FRESHNESS_OFFERS` using
 * a constant-memory running max so timestamps past 64 offers/product, 200 groups,
 * 600 total offers, or 1024 timestamp candidates are never truncated. Returns
 * `'unknown'` when absent.
 */
export function extractRecordsFreshness(
  records: unknown,
  offersByMasterId?: unknown
): string {
  const acc: FreshnessAccumulator = { newestMs: null };

  if (safeIsArray(records)) {
    forEachDenseOwnItem(records, RECORDS_FRESHNESS_CHUNK_SIZE, (entry) => {
      if (isPlainRecord(entry)) {
        collectRecordNewestTimestamp(entry, acc);
      }
    });
  } else if (isPlainRecord(records)) {
    collectRecordNewestTimestamp(records, acc);
  }

  scanOffersByMasterIdFreshness(offersByMasterId, acc);

  return acc.newestMs !== null
    ? new Date(acc.newestMs).toISOString()
    : DATA_FRESHNESS_UNKNOWN;
}

export interface SafeExtractRecordsFreshnessOptions {
  readonly chunked?: boolean;
}

/**
 * Safely extracts the newest valid ISO-8601 UTC freshness timestamp across
 * public read API records (and optional offer-by-master `Map`), returning
 * `'unknown'` on errors or missing timestamps. When `options.chunked` is `true`
 * and `records` is an array longer than 200 items, scans every 200-item chunk
 * and resolves the newest timestamp across all chunks.
 */
export function safeExtractRecordsFreshness(
  records: unknown,
  offersByMasterId?: unknown,
  options?: SafeExtractRecordsFreshnessOptions
): string {
  try {
    if (options?.chunked === true && safeIsArray(records)) {
      let len = 0;
      try {
        const rawLen = records.length;
        len =
          typeof rawLen === 'number' &&
          Number.isSafeInteger(rawLen) &&
          rawLen > 0
            ? rawLen
            : 0;
      } catch {
        return DATA_FRESHNESS_UNKNOWN;
      }
      if (len === 0 && offersByMasterId === undefined) {
        return DATA_FRESHNESS_UNKNOWN;
      }
      if (len <= RECORDS_FRESHNESS_CHUNK_SIZE) {
        const freshness = extractRecordsFreshness(records, offersByMasterId);
        return typeof freshness === 'string' && freshness.length > 0
          ? freshness
          : DATA_FRESHNESS_UNKNOWN;
      }
      const acc: FreshnessAccumulator = { newestMs: null };
      for (let i = 0; i < len; i += RECORDS_FRESHNESS_CHUNK_SIZE) {
        let chunk: unknown[];
        try {
          chunk = records.slice(i, i + RECORDS_FRESHNESS_CHUNK_SIZE);
        } catch {
          return DATA_FRESHNESS_UNKNOWN;
        }
        const chunkFreshness = extractRecordsFreshness(
          chunk,
          i === 0 ? offersByMasterId : undefined
        );
        if (
          typeof chunkFreshness === 'string' &&
          chunkFreshness.length > 0 &&
          chunkFreshness !== DATA_FRESHNESS_UNKNOWN
        ) {
          recordTimestampCandidate(acc, chunkFreshness);
        }
      }
      return acc.newestMs !== null
        ? new Date(acc.newestMs).toISOString()
        : DATA_FRESHNESS_UNKNOWN;
    }

    const freshness = extractRecordsFreshness(records, offersByMasterId);
    return typeof freshness === 'string' && freshness.length > 0
      ? freshness
      : DATA_FRESHNESS_UNKNOWN;
  } catch {
    return DATA_FRESHNESS_UNKNOWN;
  }
}

const CREATED_RECORD_TIMESTAMP_KEYS = [
  'created_at',
  'edited_at',
  'seller_reply_at',
] as const;

function collectCreatedRecordNewestTimestamp(
  record: Record<string, unknown>,
  acc: FreshnessAccumulator
): void {
  collectRecordNewestTimestamp(record, acc);
  for (let i = 0; i < CREATED_RECORD_TIMESTAMP_KEYS.length; i += 1) {
    const key = CREATED_RECORD_TIMESTAMP_KEYS[i]!;
    recordTimestampCandidate(acc, safeGetOwn(record, key));
  }
}

/**
 * Like `safeExtractRecordsFreshness`, but also reads `created_at`,
 * `edited_at`, and `seller_reply_at` (the timestamps buyer reviews, seller
 * replies, and review requests carry). Iterates own array indices in a single
 * pass and reduces `newestMs` in place so records past 500 items or 1,024
 * timestamp candidates are never truncated and sparse arrays never scan holes.
 */
export function safeExtractCreatedRecordsFreshness(records: unknown): string {
  try {
    const acc: FreshnessAccumulator = { newestMs: null };
    if (safeIsArray(records)) {
      const indices = getOwnArrayIndices(records, { sort: false });
      if (!indices || indices.length === 0) {
        return DATA_FRESHNESS_UNKNOWN;
      }
      for (let i = 0; i < indices.length; i += 1) {
        const idx = indices[i];
        if (idx === undefined) continue;
        let entry: unknown;
        try {
          if (!Object.hasOwn(records, idx)) continue;
          entry = records[idx];
        } catch {
          continue;
        }
        if (isPlainRecord(entry)) {
          collectCreatedRecordNewestTimestamp(entry, acc);
        }
      }
    } else if (isPlainRecord(records)) {
      collectCreatedRecordNewestTimestamp(records, acc);
    }

    return acc.newestMs !== null
      ? new Date(acc.newestMs).toISOString()
      : DATA_FRESHNESS_UNKNOWN;
  } catch {
    return DATA_FRESHNESS_UNKNOWN;
  }
}

/**
 * Safely extracts the newest valid ISO-8601 UTC freshness timestamp from a
 * combo-cart optimization result, preferring selected allocation timestamps
 * and falling back to safe own keys of `masterUpdatedAtById` (case-insensitive
 * unsafe-key filtering).
 */
export function safeExtractComboCartFreshness(result: unknown): string {
  try {
    if (!isPlainRecord(result)) return DATA_FRESHNESS_UNKNOWN;
    const offerObservedByKey = safeGetOwn(
      result,
      'offerObservedAtByAllocationKey'
    );
    const data = safeGetOwn(result, 'data');
    if (isPlainRecord(offerObservedByKey) && isPlainRecord(data)) {
      const plans: unknown[] = [];
      for (const planKey of [
        'singleStoreBest',
        'multiStoreOptimal',
        'multiStoreBest',
      ] as const) {
        const plan = safeGetOwn(data, planKey);
        if (isPlainRecord(plan)) {
          appendItem(plans, plan);
        }
      }
      const alternatives = collectDenseOwnItems<unknown>(
        safeGetOwn(data, 'alternatives'),
        32
      );
      for (let i = 0; i < alternatives.length; i += 1) {
        const alt = alternatives[i];
        if (isPlainRecord(alt)) {
          appendItem(plans, alt);
        }
      }

      const selectedCandidates: unknown[] = [];
      for (let p = 0; p < plans.length; p += 1) {
        const plan = plans[p];
        if (!isPlainRecord(plan)) continue;
        const allocations = collectDenseOwnItems<unknown>(
          safeGetOwn(plan, 'allocations'),
          64
        );
        for (let a = 0; a < allocations.length; a += 1) {
          const alloc = allocations[a];
          if (!isPlainRecord(alloc)) continue;
          const rawItemSlug = safeGetOwn(alloc, 'itemSlug');
          const rawOfferId = safeGetOwn(alloc, 'offerId');
          if (
            typeof rawItemSlug !== 'string' ||
            typeof rawOfferId !== 'string'
          ) {
            continue;
          }
          const itemSlug = rawItemSlug.trim().toLowerCase();
          const offerId = rawOfferId.trim();
          if (
            !itemSlug ||
            !offerId ||
            isUnsafeKey(itemSlug) ||
            isUnsafeKey(offerId)
          ) {
            continue;
          }
          const ts = safeGetOwn(offerObservedByKey, `${itemSlug}::${offerId}`);
          if (typeof ts === 'string') {
            appendItem(selectedCandidates, ts);
          }
        }
      }

      const newestSelected = resolveNewestFreshnessIso(selectedCandidates);
      if (newestSelected !== DATA_FRESHNESS_UNKNOWN) {
        return newestSelected;
      }
    }

    const masterMap = safeGetOwn(result, 'masterUpdatedAtById');
    if (!isPlainRecord(masterMap)) return DATA_FRESHNESS_UNKNOWN;
    const masterValues: unknown[] = [];
    const keys = safeOwnRecordKeys(masterMap);
    for (let i = 0; i < keys.length && i < 256; i += 1) {
      const key = keys[i];
      if (key === undefined) continue;
      const val = safeGetOwn(masterMap, key);
      if (typeof val === 'string') {
        appendItem(masterValues, val);
      }
    }
    return resolveNewestFreshnessIso(masterValues);
  } catch {
    return DATA_FRESHNESS_UNKNOWN;
  }
}

export interface SafeFilterPlausibleCurrentOffersDeps<T> {
  readonly isOfferCurrent: (offer: T) => boolean;
  readonly isOfferNonNew: (offer: T) => boolean;
  readonly plausibleOffers: (offers: T[]) => readonly T[];
  readonly maxOffers?: number;
}

/**
 * Filters an untrusted offer collection to current, new, and plausible offers
 * for freshness calculation. Touches getter-backed offer fields inside a guard
 * so throwing getters are skipped rather than poisoning or aborting the read.
 */
export function safeFilterPlausibleCurrentOffers<T>(
  offers: unknown,
  deps: SafeFilterPlausibleCurrentOffersDeps<T>
): T[] {
  if (!deps || typeof deps !== 'object') return [];
  const maxOffers =
    typeof deps.maxOffers === 'number' &&
    Number.isSafeInteger(deps.maxOffers) &&
    deps.maxOffers > 0
      ? deps.maxOffers
      : DEFAULT_MAX_FRESHNESS_OFFERS;
  const dense = collectDenseOwnItems<T>(offers, maxOffers);
  if (dense.length === 0) return [];

  const currentNew: T[] = [];
  for (let i = 0; i < dense.length; i += 1) {
    const offer = dense[i];
    if (!isPlainRecord(offer)) continue;
    try {
      // Touch offer fields inside the guard because isOfferCurrent/isOfferNonNew
      // swallow getter throws instead of rejecting malformed offers.
      void (offer as Record<string, unknown>).availability;
      void (offer as Record<string, unknown>).observed_at;
      void (offer as Record<string, unknown>).platform;
      void (offer as Record<string, unknown>).title;
      void (offer as Record<string, unknown>).price_current;
      if (deps.isOfferCurrent(offer as T) && !deps.isOfferNonNew(offer as T)) {
        appendItem(currentNew, offer as T);
      }
    } catch {
      // Skip malformed offers whose getters throw during freshness or condition checks.
    }
  }
  if (currentNew.length === 0) return [];
  try {
    const plausible = deps.plausibleOffers(currentNew);
    return collectDenseOwnItems<T>(plausible, maxOffers);
  } catch {
    return [];
  }
}
