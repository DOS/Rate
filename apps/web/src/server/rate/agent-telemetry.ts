import 'server-only';
import { metric } from '@vercel/functions';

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
  '/api/v1/rate/inspect',
  '/api/v1/rate/merchants',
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

function setOwnProperty<T extends object>(
  target: T,
  key: string,
  value: unknown
): void {
  if (UNSAFE_KEYS.has(key)) return;
  const desc = Object.create(null) as PropertyDescriptor;
  desc.value = value;
  desc.writable = true;
  desc.enumerable = true;
  desc.configurable = true;
  Object.defineProperty(target, key, desc);
}

function safeIsArray(value: unknown): value is readonly unknown[] {
  try {
    return Array.isArray(value);
  } catch {
    return false;
  }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || safeIsArray(value)) {
    return false;
  }
  try {
    const proto = Object.getPrototypeOf(value);
    return proto === Object.prototype || proto === null;
  } catch {
    return false;
  }
}

function safeGetOwn(obj: Record<string, unknown>, key: string): unknown {
  if (UNSAFE_KEYS.has(key)) return undefined;
  try {
    return Object.hasOwn(obj, key) ? obj[key] : undefined;
  } catch {
    return undefined;
  }
}

function forEachDenseOwnItem(
  value: unknown,
  maxItems: number,
  visitor: (item: unknown) => void
): void {
  if (!safeIsArray(value)) return;
  let len = 0;
  try {
    const rawLen = value.length;
    len =
      typeof rawLen === 'number' && Number.isSafeInteger(rawLen) && rawLen > 0
        ? rawLen
        : 0;
  } catch {
    return;
  }
  if (len === 0) return;

  let ownKeys: string[];
  try {
    ownKeys = Object.getOwnPropertyNames(value);
  } catch {
    return;
  }

  const indices: number[] = [];
  for (let i = 0; i < ownKeys.length; i += 1) {
    const key = ownKeys[i];
    if (typeof key !== 'string' || !ARRAY_INDEX_RE.test(key)) continue;
    const idx = Number.parseInt(key, 10);
    if (Number.isSafeInteger(idx) && idx >= 0 && idx < len) {
      indices.push(idx);
    }
  }
  indices.sort((a, b) => a - b);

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
  setOwnProperty(tags, 'method', methodTag);
  setOwnProperty(tags, 'tool', toolTag);
  setOwnProperty(tags, 'client_group', clientGroup);
  setOwnProperty(tags, 'outcome', outcomeTag);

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
  setOwnProperty(tags, 'endpoint', input.endpoint);
  setOwnProperty(tags, 'client_group', clientGroup);
  setOwnProperty(tags, 'outcome', outcomeTag);

  emitSafeMetric(PUBLIC_API_CALLS_METRIC, 1, tags, input.emit);
  emitSafeMetric(PUBLIC_API_DURATION_METRIC, duration, tags, input.emit);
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
      if (!key || UNSAFE_KEYS.has(key)) continue;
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

function collectRecordTimestamps(
  record: Record<string, unknown>,
  target: unknown[]
): void {
  for (let i = 0; i < RECORD_TIMESTAMP_KEYS.length; i += 1) {
    const key = RECORD_TIMESTAMP_KEYS[i]!;
    const val = safeGetOwn(record, key);
    if (typeof val === 'string') {
      target.push(val);
    }
  }
  for (let n = 0; n < NESTED_RECORD_ARRAY_KEYS.length; n += 1) {
    const arrayKey = NESTED_RECORD_ARRAY_KEYS[n]!;
    const nestedItems = safeGetOwn(record, arrayKey);
    if (!safeIsArray(nestedItems)) continue;
    forEachDenseOwnItem(nestedItems, 250, (nested) => {
      if (!isPlainRecord(nested)) return;
      for (let i = 0; i < RECORD_TIMESTAMP_KEYS.length; i += 1) {
        const key = RECORD_TIMESTAMP_KEYS[i]!;
        const val = safeGetOwn(nested, key);
        if (typeof val === 'string') {
          target.push(val);
        }
      }
    });
  }
}

/**
 * Extracts the newest valid ISO-8601 UTC freshness timestamp across public read
 * API records (`MasterProduct`, `MerchantOffer`, `MerchantSummary`, `DealRadar`)
 * and optional offer-by-master `Map` collections. Returns `'unknown'` when absent.
 */
export function extractRecordsFreshness(
  records: unknown,
  offersByMasterId?: unknown
): string {
  const candidates: unknown[] = [];

  if (safeIsArray(records)) {
    forEachDenseOwnItem(records, 200, (entry) => {
      if (isPlainRecord(entry)) {
        collectRecordTimestamps(entry, candidates);
      }
    });
  } else if (isPlainRecord(records)) {
    collectRecordTimestamps(records, candidates);
  }

  if (
    offersByMasterId &&
    typeof offersByMasterId === 'object' &&
    typeof (offersByMasterId as ReadonlyMap<string, unknown>).values ===
      'function'
  ) {
    try {
      let groupCount = 0;
      let offerCount = 0;
      for (const offerList of (
        offersByMasterId as ReadonlyMap<string, unknown>
      ).values()) {
        if (groupCount >= 200 || offerCount >= 600) break;
        groupCount += 1;
        forEachDenseOwnItem(offerList, 64, (offer) => {
          if (offerCount >= 600) return;
          if (isPlainRecord(offer)) {
            offerCount += 1;
            collectRecordTimestamps(offer, candidates);
          }
        });
      }
    } catch {
      // Ignore malformed Map iterators.
    }
  }

  return resolveNewestFreshnessIso(candidates);
}
