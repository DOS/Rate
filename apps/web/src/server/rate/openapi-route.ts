import 'server-only';
import { NextResponse, type NextRequest } from 'next/server';
import { buildRateOpenApiSpec } from './openapi';
import {
  DATA_FRESHNESS_HEADER,
  DATA_FRESHNESS_UNKNOWN,
  withPublicApiTelemetry,
} from './agent-telemetry';
import { PUBLIC_API_CORS_HEADERS, jsonApiError } from './api-handler';
import { createLogger, serializeError } from '@/lib/logger';
import {
  appendItem,
  isPlainRecord,
  normalizeZero,
  safeIsArray,
  safeIsError,
  sanitizeLoneSurrogates,
  setOwnProperty,
} from '@/lib/client-guards';

const log = createLogger('api.openapi');

const PUBLIC_API_ERROR_HEADERS: Record<string, string> = {
  ...PUBLIC_API_CORS_HEADERS,
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
};

const DEFAULT_ORIGIN = 'https://rate.vn';
const MAX_URL_LENGTH = 4096;
const MAX_ORIGIN_LENGTH = 512;
const MAX_PROTO_WALK_DEPTH = 16;
const MAX_SPEC_DEPTH = 24;
const MAX_SPEC_KEYS = 2048;
const MAX_SPEC_ARRAY_ITEMS = 2048;
const ALLOWED_PROTOCOLS: ReadonlySet<string> = new Set(['http:', 'https:']);
const UNSAFE_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
]);
const ARRAY_INDEX_RE = /^(?:0|[1-9]\d*)$/;
const CTRL_CHAR_RE = /\p{Cc}/u;

function isUnsafeKey(key: string): boolean {
  if (UNSAFE_KEYS.has(key.toLowerCase())) {
    return true;
  }
  const cleaned = sanitizeLoneSurrogates(key);
  return cleaned !== key && UNSAFE_KEYS.has(cleaned.toLowerCase());
}

function safeArrayLength(arr: readonly unknown[]): number {
  try {
    const len = arr.length;
    return typeof len === 'number' && Number.isSafeInteger(len) && len >= 0
      ? len
      : 0;
  } catch {
    return 0;
  }
}

function isArrayIndexKey(key: string, length: number): boolean {
  if (!ARRAY_INDEX_RE.test(key)) return false;
  const index = Number.parseInt(key, 10);
  return Number.isSafeInteger(index) && index >= 0 && index < length;
}

function denseArrayItems<T>(
  input: unknown,
  maxItems: number = MAX_SPEC_ARRAY_ITEMS
): T[] {
  const out: T[] = [];
  if (!safeIsArray(input)) return out;
  const len = safeArrayLength(input);
  if (len === 0) return out;
  let ownKeys: string[];
  try {
    ownKeys = Object.getOwnPropertyNames(input);
  } catch {
    return out;
  }
  const indices: number[] = [];
  for (let i = 0; i < ownKeys.length; i += 1) {
    const key = ownKeys[i];
    if (typeof key === 'string' && isArrayIndexKey(key, len)) {
      appendItem(indices, Number.parseInt(key, 10));
    }
  }
  indices.sort((a, b) => a - b);
  const limit = Math.min(indices.length, maxItems);
  for (let i = 0; i < limit; i += 1) {
    const idx = indices[i];
    if (idx === undefined) continue;
    let entry: unknown;
    try {
      if (!Object.hasOwn(input, idx)) continue;
      entry = input[idx];
    } catch {
      continue;
    }
    if (entry !== undefined) {
      appendItem(out, entry as T);
    }
  }
  return out;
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

function sanitizeOpenApiValueInternal(
  value: unknown,
  depth: number,
  seen: Set<object>
): unknown {
  if (depth > MAX_SPEC_DEPTH) return undefined;
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') return sanitizeLoneSurrogates(value);
  if (typeof value === 'number') {
    return Number.isFinite(value) ? normalizeZero(value) : null;
  }
  if (typeof value === 'boolean') return value;

  if (safeIsArray(value)) {
    if (seen.has(value)) return undefined;
    seen.add(value);
    try {
      const dense = denseArrayItems<unknown>(value, MAX_SPEC_ARRAY_ITEMS);
      const out: unknown[] = [];
      for (let i = 0; i < dense.length; i += 1) {
        const sanitized = sanitizeOpenApiValueInternal(
          dense[i],
          depth + 1,
          seen
        );
        if (sanitized !== undefined) {
          appendItem(out, sanitized);
        }
      }
      return out;
    } finally {
      seen.delete(value);
    }
  }

  if (isPlainRecord(value)) {
    if (seen.has(value)) return undefined;
    seen.add(value);
    try {
      const keys = safeOwnRecordKeys(value);
      const out: Record<string, unknown> = {};
      const limit = Math.min(keys.length, MAX_SPEC_KEYS);
      for (let i = 0; i < limit; i += 1) {
        const key = keys[i];
        if (key === undefined) continue;
        const cleanKey = sanitizeLoneSurrogates(key);
        if (!cleanKey || isUnsafeKey(cleanKey)) continue;
        let prop: unknown;
        try {
          if (!Object.hasOwn(value, key)) continue;
          prop = value[key];
        } catch {
          continue;
        }
        if (prop === undefined) continue;
        const sanitized = sanitizeOpenApiValueInternal(prop, depth + 1, seen);
        if (sanitized !== undefined) {
          setOwnProperty(out, cleanKey, sanitized);
        }
      }
      return out;
    } finally {
      seen.delete(value);
    }
  }

  return undefined;
}

export function sanitizeOpenApiValue(value: unknown): unknown {
  return sanitizeOpenApiValueInternal(value, 0, new Set<object>());
}

function readOwnRecord(
  obj: Record<string, unknown>,
  key: string
): Record<string, unknown> | null {
  if (isUnsafeKey(key) || !Object.hasOwn(obj, key)) return null;
  const val = obj[key];
  return isPlainRecord(val) ? val : null;
}

function readOwnArray(
  record: Record<string, unknown>,
  key: string
): unknown[] | null {
  if (!Object.hasOwn(record, key)) return null;
  const val = record[key];
  return safeIsArray(val) ? (val as unknown[]) : null;
}

const MARKDOWN_PARITY_PARAMETERS: ReadonlyArray<Record<string, unknown>> = [
  {
    name: 'cat',
    in: 'query',
    required: false,
    description:
      'Optional canonical category slug filter for `path=/deals` or `path=/leaderboard` (alias `category` is also accepted on `path=/deals`).',
    schema: { type: 'string', maxLength: 64 },
  },
  {
    name: 'category',
    in: 'query',
    required: false,
    description:
      'Optional category slug alias for `path=/deals` and `path=/requests`.',
    schema: { type: 'string', maxLength: 64 },
  },
  {
    name: 'platform',
    in: 'query',
    required: false,
    description:
      'Optional retailer platform slug filter for `path=/deals` (e.g. `shopee`, `lazada`, `cellphones`, `tgdd`).',
    schema: { type: 'string', maxLength: 64 },
  },
  {
    name: 'limit',
    in: 'query',
    required: false,
    description:
      'Optional bounded item count (`1..25`, default `15`) for `path=/deals`.',
    schema: { type: 'integer', minimum: 1, maximum: 25, default: 15 },
  },
  {
    name: 'items',
    in: 'query',
    required: false,
    description:
      'Comma-separated list of 2 to 5 unique product or Item slugs for `path=/combo-cart`. Omitting `items` returns the Combo Cart Markdown usage guide.',
    schema: { type: 'string', maxLength: 1000 },
  },
  {
    name: 'officialOnly',
    in: 'query',
    required: false,
    description:
      'Restrict `path=/combo-cart` candidate offers strictly to Official Mall stores (`0` or `1`, default `0`).',
    schema: { type: 'string', enum: ['0', '1'], default: '0' },
  },
  {
    name: 'minTrust',
    in: 'query',
    required: false,
    description:
      'Minimum merchant trust score (`0..100`, default `80`) for `path=/combo-cart`.',
    schema: { type: 'number', minimum: 0, maximum: 100, default: 80 },
  },
  {
    name: 'maxStores',
    in: 'query',
    required: false,
    description:
      'Maximum distinct stores allowed in Plan B (`1..5`, default `3`) for `path=/combo-cart`.',
    schema: { type: 'integer', minimum: 1, maximum: 5, default: 3 },
  },
  {
    name: 'shippingVnd',
    in: 'query',
    required: false,
    description:
      'Estimated shipping cost in VND per distinct store order (`0..500000`, default `0`) for `path=/combo-cart`.',
    schema: { type: 'integer', minimum: 0, maximum: 500000, default: 0 },
  },
];

const DEAL_ITEM_PARITY_PROPERTIES: Readonly<
  Record<string, Record<string, unknown>>
> = {
  verdict: {
    type: 'string',
    enum: ['genuine_all_time_low', 'best_market_deal', 'inflated_fake_sale'],
  },
  productSlug: { type: 'string' },
  categorySlug: { type: 'string' },
  productHref: { type: 'string' },
  platform: { type: 'string' },
  merchantName: { type: 'string' },
  isOfficialMall: { type: 'boolean' },
  merchantRiskScore: { type: ['number', 'null'] },
  priceCurrent: { type: 'number' },
  marketMedianPrice: { type: 'number' },
  savingsVsMedianVnd: { type: 'number' },
  savingsVsMedianPct: { type: 'number' },
  claimedDiscountPct: { type: 'number' },
  fakeMarkupPct: { type: 'number' },
};

const SPREAD_ITEM_PARITY_PROPERTIES: Readonly<
  Record<string, Record<string, unknown>>
> = {
  productSlug: { type: 'string' },
  categorySlug: { type: 'string' },
  productHref: { type: 'string' },
  platformCount: {
    type: 'integer',
    minimum: 0,
    description:
      'Count of distinct in-band platforms participating in the comparable price spread after median-band outlier filtering (excludes outlier-only platforms).',
  },
  offerCount: {
    type: 'integer',
    minimum: 0,
    description:
      'Cluster-wide count of all valid offers for the product across all platforms (before median-band spread outlier filtering).',
  },
  minPrice: { type: 'number' },
  maxPrice: { type: 'number' },
  medianPrice: {
    type: 'number',
    description:
      'Cluster-wide median price computed across all valid offers for the product.',
  },
  spreadVnd: { type: 'number' },
  spreadPct: { type: 'number' },
  cheapestPlatform: { type: 'string' },
  cheapestMerchantName: { type: 'string' },
  priciestPlatform: { type: 'string' },
  priciestMerchantName: { type: 'string' },
};

function mergeMissingSchemaProperties(
  targetProps: Record<string, unknown>,
  extraProps: Readonly<Record<string, Record<string, unknown>>>
): void {
  const keys = Object.keys(extraProps);
  for (let i = 0; i < keys.length; i += 1) {
    const key = keys[i]!;
    if (!Object.hasOwn(targetProps, key)) {
      setOwnProperty(targetProps, key, sanitizeOpenApiValue(extraProps[key]));
    }
  }
}

/**
 * Ensures `/api/v1/rate/openapi` and `/api/v1/rate/openapi.json` stay aligned
 * with `/api/v1/rate/markdown` (including `/deals` filters, price spreads, and
 * `/combo-cart` parity), `/api/v1/rate/deals`, and `/api/v1/rate/combo-cart`.
 * Always called on a freshly sanitized spec clone inside this module so no
 * shared spec objects are mutated.
 */
function enrichMarkdownDealsAndComboParity(
  spec: Record<string, unknown>
): void {
  const paths = readOwnRecord(spec, 'paths');
  if (!paths) return;

  const markdownPath = readOwnRecord(paths, '/api/v1/rate/markdown');
  const markdownGet = markdownPath ? readOwnRecord(markdownPath, 'get') : null;
  if (markdownGet) {
    const existingMarkdownDesc = Object.hasOwn(markdownGet, 'description')
      ? markdownGet.description
      : '';
    if (
      typeof existingMarkdownDesc !== 'string' ||
      !existingMarkdownDesc.includes('/combo-cart') ||
      !existingMarkdownDesc.includes('/deals') ||
      !existingMarkdownDesc.includes('/categories') ||
      !existingMarkdownDesc.includes('/chains') ||
      !existingMarkdownDesc.includes('/requests') ||
      !existingMarkdownDesc.includes('/methodology') ||
      !existingMarkdownDesc.includes('/mcp')
    ) {
      setOwnProperty(
        markdownGet,
        'description',
        'Renders a token-efficient Markdown representation (`text/markdown; charset=utf-8`) for negotiable public Rate routes (`/`, `/categories`, `/chains`, `/chains/{slug}`, `/businesses`, `/businesses/{slug}`, `/deals`, `/inspect`, `/leaderboard`, `/merchants`, `/merchants/{slug}`, `/requests`, `/reviewers/{slug}`, `/compare`, `/compare/{versus}`, `/developers`, `/mcp` (`Accept` header only), `/methodology`, `/faq`, `/about-us`, `/privacy-policy`, `/terms`, `/contact-us`, `/{category}`, `/{category}/{slug}`), plus direct API `/combo-cart` (multi-platform combo cart optimizer plan or usage guide). `/deals` renders verified genuine deals, fake-sale traps, cross-platform price spread leaders, and strict 5-star ratings (`★ X.X/5`, User rating before Expert rating). Backed strictly by cached server loaders and static locale catalogs, and also served via `Accept: text/markdown` content negotiation for public HTML routes (note: `/mcp` supports `Accept: text/markdown` negotiation only and is not a direct `?path=/mcp` query route).'
      );
    }

    const existingParams = readOwnArray(markdownGet, 'parameters') ?? [];
    setOwnProperty(markdownGet, 'parameters', existingParams);
    const paramNames = new Set<string>();
    for (let i = 0; i < existingParams.length; i += 1) {
      const param = existingParams[i];
      if (!isPlainRecord(param)) continue;
      const name = Object.hasOwn(param, 'name') ? param.name : null;
      if (typeof name === 'string') {
        paramNames.add(name);
        if (name === 'path') {
          const existingParamDesc = Object.hasOwn(param, 'description')
            ? param.description
            : '';
          if (
            typeof existingParamDesc !== 'string' ||
            !existingParamDesc.includes('/combo-cart') ||
            !existingParamDesc.includes('/deals') ||
            !existingParamDesc.includes('/categories') ||
            !existingParamDesc.includes('/chains') ||
            !existingParamDesc.includes('/requests') ||
            !existingParamDesc.includes('/methodology') ||
            !existingParamDesc.includes('/mcp')
          ) {
            setOwnProperty(
              param,
              'description',
              'Canonical public Rate route path or direct API Markdown view to render (e.g. `/`, `/categories`, `/chains`, `/businesses`, `/businesses/cellphones-com-vn`, `/deals`, `/combo-cart`, `/inspect`, `/leaderboard`, `/requests`, `/reviewers/tech-reviewer`, `/compare`, `/developers`, `/methodology`, `/faq`, `/about-us`, `/privacy-policy`, `/terms`, `/contact-us`, `/smartphones/apple-iphone-16-pro-max-256gb`, `/merchants/anker.vn`, `/compare/iphone-16-vs-galaxy-s25`). Note: `/mcp` is `Accept: text/markdown` negotiation only (not supported via `?path=/mcp`).'
            );
          }
        }
      }
    }
    for (let i = 0; i < MARKDOWN_PARITY_PARAMETERS.length; i += 1) {
      const extraParam = MARKDOWN_PARITY_PARAMETERS[i]!;
      const extraName = String(extraParam.name);
      if (!paramNames.has(extraName)) {
        appendItem(existingParams, sanitizeOpenApiValue(extraParam));
        paramNames.add(extraName);
      }
    }

    const responses = readOwnRecord(markdownGet, 'responses');
    if (responses) {
      const resp200 = readOwnRecord(responses, '200');
      const headers200 = resp200 ? readOwnRecord(resp200, 'headers') : null;
      if (headers200) {
        setOwnProperty(headers200, 'Vary', {
          description:
            'Indicates content negotiation varies on `Accept` and `Accept-Language`.',
          schema: { type: 'string', example: 'Accept, Accept-Language' },
        });
        if (!Object.hasOwn(headers200, 'Content-Signal')) {
          setOwnProperty(headers200, 'Content-Signal', {
            description: 'Machine-readable AI content usage signal.',
            schema: {
              type: 'string',
              example: 'ai-train=yes, search=yes, ai-input=yes',
            },
          });
        }
        if (!Object.hasOwn(headers200, 'X-Markdown-Tokens')) {
          setOwnProperty(headers200, 'X-Markdown-Tokens', {
            description:
              'Approximate LLM token count estimate for the Markdown response body.',
            schema: { type: 'integer', example: 420 },
          });
        }
      }

      if (!Object.hasOwn(responses, '429')) {
        setOwnProperty(responses, '429', {
          description:
            'More than 120 direct Markdown API requests per minute from this client IP.',
          headers: {
            'Retry-After': {
              description: 'Seconds to wait before retrying.',
              schema: { type: 'integer', example: 60 },
            },
            'RateLimit-Limit': {
              description:
                'Maximum requests permitted in the active rate-limit window.',
              schema: { type: 'integer', example: 120 },
            },
            'RateLimit-Remaining': {
              description:
                'Remaining requests in the active rate-limit window (0 on 429).',
              schema: { type: 'integer', example: 0 },
            },
            'RateLimit-Reset': {
              description: 'Seconds until the active rate-limit window resets.',
              schema: { type: 'integer', example: 60 },
            },
          },
          content: {
            'application/json': {
              schema: { $ref: '#/components/schemas/ApiError' },
            },
          },
        });
      }
    }
  }

  const dealsPath = readOwnRecord(paths, '/api/v1/rate/deals');
  const dealsGet = dealsPath ? readOwnRecord(dealsPath, 'get') : null;
  if (dealsGet) {
    const existingDesc = Object.hasOwn(dealsGet, 'description')
      ? dealsGet.description
      : '';
    if (
      typeof existingDesc === 'string' &&
      !existingDesc.includes('/api/v1/rate/markdown?path=/deals')
    ) {
      setOwnProperty(
        dealsGet,
        'description',
        `${existingDesc} Markdown parity for AI shopping agents is also available at \`/api/v1/rate/markdown?path=/deals\`.`
      );
    }
    const dealsResponses = readOwnRecord(dealsGet, 'responses');
    const deals200 = dealsResponses
      ? readOwnRecord(dealsResponses, '200')
      : null;
    const dealsContent = deals200 ? readOwnRecord(deals200, 'content') : null;
    const dealsJson = dealsContent
      ? readOwnRecord(dealsContent, 'application/json')
      : null;
    const dealsSchema = dealsJson ? readOwnRecord(dealsJson, 'schema') : null;
    const dealsRootProps = dealsSchema
      ? readOwnRecord(dealsSchema, 'properties')
      : null;
    const dealsData = dealsRootProps
      ? readOwnRecord(dealsRootProps, 'data')
      : null;
    const dealsDataProps = dealsData
      ? readOwnRecord(dealsData, 'properties')
      : null;
    if (dealsDataProps) {
      for (const listKey of ['genuineDeals', 'fakeSaleTraps'] as const) {
        const listSchema = readOwnRecord(dealsDataProps, listKey);
        const itemSchema = listSchema
          ? readOwnRecord(listSchema, 'items')
          : null;
        const itemProps = itemSchema
          ? readOwnRecord(itemSchema, 'properties')
          : null;
        if (itemProps) {
          mergeMissingSchemaProperties(itemProps, DEAL_ITEM_PARITY_PROPERTIES);
        }
      }
      const spreadListSchema = readOwnRecord(
        dealsDataProps,
        'priceSpreadLeaders'
      );
      const spreadItemSchema = spreadListSchema
        ? readOwnRecord(spreadListSchema, 'items')
        : null;
      const spreadItemProps = spreadItemSchema
        ? readOwnRecord(spreadItemSchema, 'properties')
        : null;
      if (spreadItemProps) {
        mergeMissingSchemaProperties(
          spreadItemProps,
          SPREAD_ITEM_PARITY_PROPERTIES
        );
      }
    }
  }

  const comboPath = readOwnRecord(paths, '/api/v1/rate/combo-cart');
  const comboGet = comboPath ? readOwnRecord(comboPath, 'get') : null;
  if (comboGet) {
    const existingDesc = Object.hasOwn(comboGet, 'description')
      ? comboGet.description
      : '';
    if (
      typeof existingDesc === 'string' &&
      !existingDesc.includes('/api/v1/rate/markdown?path=/combo-cart')
    ) {
      setOwnProperty(
        comboGet,
        'description',
        `${existingDesc} Markdown parity for AI shopping agents is also available at \`/api/v1/rate/markdown?path=/combo-cart&items=...\`.`
      );
    }
  }
}

function hasOwnOrSubPrototypeProp(obj: object, prop: string): boolean {
  let cur: object | null = obj;
  for (
    let depth = 0;
    cur !== null && cur !== Object.prototype && depth < MAX_PROTO_WALK_DEPTH;
    depth += 1
  ) {
    if (Object.getOwnPropertyDescriptor(cur, prop) !== undefined) {
      return true;
    }
    cur = Object.getPrototypeOf(cur);
  }
  return false;
}

function normalizeCandidateOrigin(rawOrigin: unknown): string {
  if (typeof rawOrigin !== 'string' || rawOrigin.length === 0) {
    return DEFAULT_ORIGIN;
  }
  const bounded =
    rawOrigin.length > MAX_ORIGIN_LENGTH
      ? rawOrigin.slice(0, MAX_ORIGIN_LENGTH)
      : rawOrigin;
  const sanitized = sanitizeLoneSurrogates(bounded);
  if (CTRL_CHAR_RE.test(sanitized)) {
    return DEFAULT_ORIGIN;
  }
  const clean = sanitized.trim();
  if (!clean) {
    return DEFAULT_ORIGIN;
  }
  try {
    const parsed = new URL(clean);
    if (!ALLOWED_PROTOCOLS.has(parsed.protocol) || !parsed.host) {
      return DEFAULT_ORIGIN;
    }
    return `${parsed.protocol}//${parsed.host}`;
  } catch {
    return DEFAULT_ORIGIN;
  }
}

function resolveValidatedUrlOrigin(request: object): string {
  if (!hasOwnOrSubPrototypeProp(request, 'url')) {
    throw new Error('Missing request URL');
  }
  const rawUrl = (request as { url?: unknown }).url;
  if (typeof rawUrl !== 'string' || rawUrl.length === 0) {
    throw new Error('Missing request URL');
  }
  const boundedUrl =
    rawUrl.length > MAX_URL_LENGTH ? rawUrl.slice(0, MAX_URL_LENGTH) : rawUrl;
  const cleanUrl = sanitizeLoneSurrogates(boundedUrl);
  if (CTRL_CHAR_RE.test(cleanUrl)) {
    throw new Error('Invalid request URL');
  }
  const url = new URL(cleanUrl);
  if (!ALLOWED_PROTOCOLS.has(url.protocol) || !url.host) {
    throw new Error('Unsupported request URL origin');
  }
  const cleanHost = sanitizeLoneSurrogates(url.host);
  if (!cleanHost || CTRL_CHAR_RE.test(cleanHost)) {
    throw new Error('Invalid request URL host');
  }
  return `${url.protocol}//${cleanHost}`;
}

function resolveOpenApiRequestOrigin(request: Request | NextRequest): string {
  if (!request || typeof request !== 'object') {
    throw new Error('Invalid request object');
  }
  // Access request.nextUrl directly inside try (via handleOpenApiGet) so a
  // throwing getter or revoked Proxy surfaces cleanly as a 500 error with
  // Cache-Control: no-store.
  if (hasOwnOrSubPrototypeProp(request, 'nextUrl')) {
    const nextUrl = (request as { nextUrl?: unknown }).nextUrl;
    if (nextUrl !== undefined) {
      const rawOrigin =
        nextUrl &&
        typeof nextUrl === 'object' &&
        hasOwnOrSubPrototypeProp(nextUrl, 'origin')
          ? (nextUrl as { origin?: unknown }).origin
          : undefined;
      return normalizeCandidateOrigin(rawOrigin);
    }
  }
  return resolveValidatedUrlOrigin(request);
}

function buildSanitizedOpenApiSpec(origin: string): Record<string, unknown> {
  const spec = buildRateOpenApiSpec(origin);
  const safeSpec = sanitizeOpenApiValue(spec);
  if (!isPlainRecord(safeSpec)) {
    throw new Error('Invalid OpenAPI specification');
  }
  enrichMarkdownDealsAndComboParity(safeSpec);
  return safeSpec;
}

export async function handleOpenApiOptions(): Promise<NextResponse> {
  const response = new NextResponse(null, {
    status: 204,
    headers: PUBLIC_API_CORS_HEADERS,
  });
  response.headers.set('X-Content-Type-Options', 'nosniff');
  response.headers.set(DATA_FRESHNESS_HEADER, DATA_FRESHNESS_UNKNOWN);
  return response;
}

/**
 * Serves `/api/v1/rate/openapi` and `/api/v1/rate/openapi.json`, which share one
 * metric endpoint tag. The spec is static, so its data freshness is `unknown`.
 */
export async function handleOpenApiGet(
  request: Request | NextRequest
): Promise<NextResponse> {
  return withPublicApiTelemetry('/api/v1/rate/openapi', request, () =>
    buildOpenApiResponse(request)
  );
}

async function buildOpenApiResponse(
  request: Request | NextRequest
): Promise<NextResponse> {
  try {
    const serverOrigin = resolveOpenApiRequestOrigin(request);
    const safeSpec = buildSanitizedOpenApiSpec(serverOrigin);

    return NextResponse.json(safeSpec, {
      status: 200,
      headers: {
        ...PUBLIC_API_CORS_HEADERS,
        'Cache-Control': 'public, s-maxage=3600, stale-while-revalidate=86400',
        'X-Content-Type-Options': 'nosniff',
      },
    });
  } catch (err) {
    const safeErr = safeIsError(err) ? err : new Error('OpenAPI build failed');
    log.error('openapi build failed', { error: serializeError(safeErr) });
    return jsonApiError(
      500,
      'Failed to build OpenAPI specification',
      safeErr,
      PUBLIC_API_ERROR_HEADERS
    );
  }
}
