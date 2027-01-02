import 'server-only';
import { z } from 'zod';
import {
  HAS_CONTROL_CHAR_RE,
  HAS_LONE_SURROGATE_RE,
  isPlainRecord,
  safeIsArray,
  sliceUtf16Safe,
} from '@/lib/client-guards';
import { isValidPublicBusinessSlug } from '@/lib/business-directory';
import {
  ALL_CANONICAL_CATEGORY_SLUGS,
  isCanonicalCategorySlug,
  isOrganizationCategorySlug,
  isPlaceCategorySlug,
  isServiceCategorySlug,
  type CanonicalCategorySlug,
} from '@/lib/rate-domain';
import { isParseableVersusPair } from '@/lib/item-compare';
import { splitModelKey } from '@repo/shared-data';
import { MAX_VALID_VND_PRICE } from '@/lib/rate-api';
import type { MasterProduct, MasterProductFilterParams } from '@/lib/rate-api';
import { normalizeGtinQuery } from '@/lib/product-origin-profile';
import { startMonotonicTimer } from './agent-telemetry';
import { SUPPORTED_PLATFORM_SLUGS } from './api-handler';
import type {
  ListPublicBusinessesOptions,
  ListPublicBusinessesResult,
} from './businesses';
import { MIN_SHOPPING_BUDGET_VND } from './mcp-shopping-intent';

export const MAX_MCP_COMPLETION_VALUES = 100;
export const MAX_MCP_COMPLETION_REF_LENGTH = 160;
export const MAX_MCP_COMPLETION_ARG_NAME_LENGTH = 64;
export const MAX_MCP_COMPLETION_VALUE_LENGTH = 160;
// Matches compare-products query_or_slugs limit in mcp.ts prompts/get (200).
export const MAX_MCP_COMPLETION_COMPARE_LIST_LENGTH = 200;
export const MAX_MCP_COMPLETION_CONTEXT_ARGS = 16;
export const MAX_MCP_COMPLETION_CANDIDATE_SLUG_LENGTH = 120;
export const COMPLETION_READER_TIMEOUT_MS = 1_500;
const COMPLETION_PRODUCT_READER_LIMIT = MAX_MCP_COMPLETION_VALUES + 1;
const COMPLETION_BUSINESS_READER_LIMIT = 50;
const MAX_COMPARE_PRODUCTS_SLUGS = 4;

export const MCP_COMPLETION_LOCALES = ['vi', 'en'] as const;

export const MCP_COMPLETION_PERSONAS = [
  'balanced',
  'default',
  'photography',
  'camera',
  'gaming',
  'endurance',
  'business',
  'office',
  'creator',
  'fitness',
  'smart_daily',
  'audiophile',
  'commute_anc',
  'calls_work',
  'study_work',
  'media',
  'value_hunter',
  'value',
] as const;

export const DEAL_RADAR_CATEGORY_SLUGS: readonly CanonicalCategorySlug[] =
  ALL_CANONICAL_CATEGORY_SLUGS.filter(
    (slug) => !isPlaceCategorySlug(slug) && !isOrganizationCategorySlug(slug)
  );

export const MCP_COMPLETION_BUDGET_PRESETS_VND: readonly string[] = [
  '5000000',
  '10000000',
  '15000000',
  '20000000',
  '25000000',
  '30000000',
  '50000000',
  '100000000',
].filter((raw) => {
  const num = Number.parseInt(raw, 10);
  return num >= MIN_SHOPPING_BUDGET_VND && num <= MAX_VALID_VND_PRICE;
});

const MCP_COMPLETION_GOAL_TEMPLATES_VI: readonly string[] = [
  'dien thoai chup anh dep duoi 20tr tu cua hang uy tin',
  'laptop 16GB RAM duoi 25tr giam gia that',
  'tai nghe chong on duoi 5tr',
  'tivi 55 inch 4K duoi 15tr chinh hang',
  'may loc khong khi cho phong ngu duoi 5tr',
];

const MCP_COMPLETION_GOAL_TEMPLATES_EN: readonly string[] = [
  'camera phone under 20M VND from trusted sellers',
  'laptop with 16GB RAM under 25M VND genuine deal',
  'noise-cancelling earbuds under 5M VND',
  '55-inch 4K TV under 15M VND official store',
  'air purifier for bedroom under 5M VND',
];

const MCP_TRACKED_PLATFORM_LIST: readonly string[] = Array.from(
  SUPPORTED_PLATFORM_SLUGS
).sort();

const FORBIDDEN_PROTO_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const UNSAFE_COMPLETION_KEYS = new Set([
  ...FORBIDDEN_PROTO_KEYS,
  ...Object.getOwnPropertyNames(Object.prototype).map((key) =>
    key.toLowerCase()
  ),
]);
const DISALLOWED_SLUG_TOKENS = new Set([
  'null',
  'undefined',
  'nan',
  'none',
  'infinity',
  '-infinity',
  'true',
  'false',
  '__proto__',
  'constructor',
  'prototype',
]);

const BIDI_OR_FORMAT_RE = /[\p{Cf}\uFEFF]/u;
const EM_EN_DASH_RE = /[\u2013\u2014]/;
const ARG_NAME_RE = /^[a-zA-Z0-9_-]+$/;
const SAFE_CATALOG_SLUG_RE = /^[a-z0-9._-]+$/;
export const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const IMEI_OR_SERIAL_DIGITS_RE = /^\d{14,17}$/;
const PHONE_LIKE_DIGITS_RE = /^(?:\+?84|0)\d{8,10}$/;
const LONG_NUMERIC_ID_RE = /^\d{9,}$/;
const ORIGIN_DIGITS_AND_SEPARATORS_RE = /^[0-9][0-9\s-]{0,63}$/;
const ORIGIN_IMEI_LABEL_RE = /^(?:IMEISV|IMEI)(?:\s*[:#=_-]?\s*|\b)/i;
export const ORIGIN_SERIAL_LABEL_RE =
  /^(?:S\/N|SN|SERIAL(?:\s*(?:NO|NUM|NUMBER))?)(?:\s*[:#=._/-]\s*|\s+)/i;
export const ORIGIN_PII_LABEL_RE =
  /^(?:(?:TEL|PHONE|MOBILE|INVOICE|INV|ORDER)\s*[:#=]\s*|EMAIL(?:\s*[:#=._/-]\s*|\s+)|(?:TEL|PHONE|MOBILE)(?:(?:\s*[._/-]\s*|\s+)(?:[A-Za-z]{1,6}[\s._/-]?)?)?(?:\+\s*(?:\(\s*)?|\(\s*(?:\+\s*)?)?\d[\d\s()._/-]{4,}$|(?:INVOICE|INV|ORDER)(?:\s*[._/-]\s*(?=.*\d)[A-Za-z0-9\s._/-]+|\s+(?=.*\d)[A-Za-z0-9\s._/-]+|\d{5,}[A-Za-z0-9._/-]*)$|(?:CCCD|CMND|PASSPORT|SSN)(?:\s*[:#=._/-]\s*|\s+|\d))/i;

export const ORIGIN_INTL_PHONE_RE =
  /^(?:\+\s*(?:\(\s*)?|\(\s*\+\s*)\d[\d\s()._/-]{6,24}$/;

export function matchesOriginIntlPhone(rawCode: string): boolean {
  return ORIGIN_INTL_PHONE_RE.test(rawCode.trim().replace(/\s+/g, ' '));
}

const UNPREFIXED_VN_MOBILE_DIGITS_RE = /^\+?(?:0|84)[35789]\d{8}$/;
// Match 10-11 digit 02... landlines, 11-digit (+)?842..., and explicit +842... (12 digits).
// Bare 12-digit 842... without '+' or parens must stay allowed so UPC-A barcodes remain valid.
const UNPREFIXED_VN_LANDLINE_DIGITS_RE =
  /^(?:02\d{8,9}|\+?842\d{8}|\+842\d{9})$/;
// Also reject space-/hyphen-separated "84 2..." / "84-2..." landlines (11-12 digits),
// while keeping bare 842438251230 and standard UPC-A grouping (8 42438 25123 0) valid.
const UNPREFIXED_VN_LANDLINE_CC_SEPARATED_RE = /^84[\s-]+2(?:[\s-]*\d){8,9}$/;
const VN_MOBILE_TRUNK_ZERO_DIGITS_RE = /^\+?840[35789]\d{8}$/;
const VN_PHONE_TRUNK_ZERO_DIGITS_RE = /^\+?840\d{9,10}$/;
const VN_MOBILE_TRUNK_ZERO_MARKER_RE = /[+()]/;
const ORIGIN_UNPREFIXED_PHONE_CHARS_RE = /^[+0-9(][0-9\s()+._/-]*$/;

export function isSeparatedPhoneOrCccdPii(rawCode: string): boolean {
  if (!/[()._/]/.test(rawCode)) return false;
  // Keep '+' unstripped so it is only allowed at the leading prefix position.
  const compact = rawCode.replace(/[\s()._/-]/g, '');
  if (/^\+?(?:(?:84|0)\d{8,10}|0\d{11})$/.test(compact)) return true;
  // Require explicit '+' or parenthesized '()' so bare UPC-A codes starting with 840 stay valid.
  return (
    VN_MOBILE_TRUNK_ZERO_MARKER_RE.test(rawCode) &&
    VN_PHONE_TRUNK_ZERO_DIGITS_RE.test(compact)
  );
}

export function isUnprefixedVnMobilePhonePii(rawCode: string): boolean {
  const trimmed = rawCode.trim();
  if (!ORIGIN_UNPREFIXED_PHONE_CHARS_RE.test(trimmed)) return false;
  if (UNPREFIXED_VN_LANDLINE_CC_SEPARATED_RE.test(trimmed)) return true;
  // Keep '+' unstripped so it is only allowed at the leading prefix position.
  const compact = trimmed.replace(/[\s()._/-]/g, '');
  if (
    UNPREFIXED_VN_MOBILE_DIGITS_RE.test(compact) ||
    UNPREFIXED_VN_LANDLINE_DIGITS_RE.test(compact)
  ) {
    return true;
  }
  // Require explicit '+' or parenthesized '(0)' so bare 12-digit UPC-A codes starting with 840 stay valid.
  return (
    VN_MOBILE_TRUNK_ZERO_MARKER_RE.test(trimmed) &&
    VN_MOBILE_TRUNK_ZERO_DIGITS_RE.test(compact)
  );
}
const ORIGIN_GTIN_COMPLETE_LENGTHS = new Set([8, 12, 13, 14]);

const PROMPT_ALLOWED_ARGUMENTS: Readonly<Record<string, ReadonlySet<string>>> =
  {
    'compare-products': new Set(['query_or_slugs', 'use_case', 'locale']),
    'find-real-deals': new Set(['category', 'budget_vnd', 'locale']),
    'audit-merchant-trust': new Set(['merchant_query', 'locale']),
    'build-shopping-plan': new Set(['goal', 'budget_vnd', 'locale']),
    'advise-buy-or-wait': new Set(['slug', 'locale']),
    'verify-product-origin': new Set(['code', 'locale']),
  };

const RESOURCE_TEMPLATE_ALLOWED_ARGUMENTS: Readonly<
  Record<string, ReadonlySet<string>>
> = {
  'rate://product/{category}/{slug}': new Set(['category', 'slug']),
  'rate://merchant/{id}': new Set(['id']),
  'rate://business/{slug}': new Set(['slug']),
  'rate://versus/{slugA}-vs-{slugB}': new Set(['slugA', 'slugB']),
  'rate://categories/{slug}': new Set(['slug']),
  'rate://chains/{slug}/branches': new Set(['slug']),
  'rate://reviewers/{slug}': new Set(['slug']),
  'rate://digest/deals/{category}': new Set(['category']),
  'rate://origin/{code}': new Set(['code']),
};

export interface McpCompletionPayload {
  completion: {
    values: string[];
    total?: number;
    hasMore: boolean;
  };
}

export type McpCompletionOutcome =
  | { kind: 'ok'; result: McpCompletionPayload }
  | { kind: 'invalid_params'; message: string };

export interface McpCompletionReaders {
  readonly getCachedMasterProducts?: (
    params?: MasterProductFilterParams
  ) => Promise<MasterProduct[]>;
  readonly listPublicBusinesses?: (
    options?: ListPublicBusinessesOptions
  ) => Promise<ListPublicBusinessesResult>;
  readonly timeoutMs?: number;
}

function toWellFormedString(raw: string): string {
  const maybe = (raw as unknown as { toWellFormed?: () => string })
    .toWellFormed;
  return typeof maybe === 'function' ? maybe.call(raw) : raw;
}

function isUnsafeCompletionKey(key: string): boolean {
  return UNSAFE_COMPLETION_KEYS.has(key.toLowerCase());
}

function isSafeCompletionString(
  raw: unknown,
  maxLength: number,
  allowEmpty: boolean
): raw is string {
  if (typeof raw !== 'string') return false;
  if (raw.length > maxLength) return false;
  if (!allowEmpty && raw.length === 0) return false;
  if (HAS_CONTROL_CHAR_RE.test(raw)) return false;
  if (BIDI_OR_FORMAT_RE.test(raw)) return false;
  if (HAS_LONE_SURROGATE_RE.test(raw)) return false;
  if (toWellFormedString(raw) !== raw) return false;
  return true;
}

function sanitizeErrorToken(raw: string, maxLen = 64): string {
  return sliceUtf16Safe(
    toWellFormedString(raw)
      .replace(/[\p{Cc}\p{Cf}\uFEFF]/gu, '')
      .replace(/[\u2013\u2014]/g, '-'),
    maxLen
  );
}

function hasUnsafeOwnKeys(
  record: Record<string, unknown>,
  maxKeys: number
): string | null {
  let names: string[];
  try {
    names = Object.getOwnPropertyNames(record);
  } catch {
    return 'Invalid params: unreadable object keys';
  }
  if (names.length > maxKeys) {
    return 'Invalid params: too many object keys';
  }
  for (let i = 0; i < names.length; i += 1) {
    const key = names[i]!;
    if (isUnsafeCompletionKey(key)) {
      return `Invalid params: forbidden key "${sanitizeErrorToken(key)}"`;
    }
  }
  return null;
}

const CompletionPromptRefSchema = z.strictObject({
  type: z.literal('ref/prompt'),
  name: z
    .string()
    .min(1)
    .max(MAX_MCP_COMPLETION_REF_LENGTH)
    .refine(
      (v) =>
        isSafeCompletionString(v, MAX_MCP_COMPLETION_REF_LENGTH, false) &&
        ARG_NAME_RE.test(v) &&
        !isUnsafeCompletionKey(v),
      'Invalid prompt ref name'
    ),
});

const CompletionResourceRefSchema = z.strictObject({
  type: z.literal('ref/resource'),
  uri: z
    .string()
    .min(1)
    .max(MAX_MCP_COMPLETION_REF_LENGTH)
    .refine(
      (v) =>
        isSafeCompletionString(v, MAX_MCP_COMPLETION_REF_LENGTH, false) &&
        !/\s/.test(v) &&
        !v.includes('..') &&
        !v.includes('\\'),
      'Invalid resource template ref uri'
    ),
});

const CompletionArgumentSchema = z.strictObject({
  name: z
    .string()
    .min(1)
    .max(MAX_MCP_COMPLETION_ARG_NAME_LENGTH)
    .refine(
      (v) =>
        isSafeCompletionString(v, MAX_MCP_COMPLETION_ARG_NAME_LENGTH, false) &&
        ARG_NAME_RE.test(v) &&
        !isUnsafeCompletionKey(v),
      'Invalid completion argument name'
    ),
  value: z
    .string()
    .max(MAX_MCP_COMPLETION_COMPARE_LIST_LENGTH)
    .refine(
      (v) =>
        isSafeCompletionString(v, MAX_MCP_COMPLETION_COMPARE_LIST_LENGTH, true),
      'Invalid completion argument value'
    ),
});

const CompletionContextSchema = z.strictObject({
  arguments: z
    .record(z.string(), z.string())
    .refine(
      (record) => Object.keys(record).length <= MAX_MCP_COMPLETION_CONTEXT_ARGS,
      'Too many completion context arguments'
    )
    .superRefine((record, ctx) => {
      for (const [k, v] of Object.entries(record)) {
        if (
          !ARG_NAME_RE.test(k) ||
          k.length > MAX_MCP_COMPLETION_ARG_NAME_LENGTH ||
          isUnsafeCompletionKey(k)
        ) {
          ctx.addIssue({
            code: 'custom',
            message: 'Invalid completion context argument name',
          });
          return;
        }
        if (
          !isSafeCompletionString(
            v,
            MAX_MCP_COMPLETION_COMPARE_LIST_LENGTH,
            true
          )
        ) {
          ctx.addIssue({
            code: 'custom',
            message: 'Invalid completion context argument value',
          });
          return;
        }
      }
    })
    .optional(),
});

export const McpCompletionParamsSchema = z.strictObject({
  ref: z.discriminatedUnion('type', [
    CompletionPromptRefSchema,
    CompletionResourceRefSchema,
  ]),
  argument: CompletionArgumentSchema,
  context: CompletionContextSchema.optional(),
  _meta: z.record(z.string(), z.unknown()).optional(),
});

function isPiiOrInternalIdLike(token: string): boolean {
  if (token.includes('@')) return true;
  if (UUID_RE.test(token)) return true;
  if (IMEI_OR_SERIAL_DIGITS_RE.test(token)) return true;
  if (PHONE_LIKE_DIGITS_RE.test(token)) return true;
  if (LONG_NUMERIC_ID_RE.test(token)) return true;
  return false;
}

function sanitizeLiveCatalogSlug(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim().toLowerCase();
  if (
    !trimmed ||
    trimmed.length > MAX_MCP_COMPLETION_CANDIDATE_SLUG_LENGTH ||
    !SAFE_CATALOG_SLUG_RE.test(trimmed) ||
    !/[a-z0-9]/.test(trimmed) ||
    /^0+$/.test(trimmed) ||
    trimmed.startsWith('.') ||
    trimmed.endsWith('.') ||
    trimmed.includes('..') ||
    EM_EN_DASH_RE.test(trimmed) ||
    HAS_CONTROL_CHAR_RE.test(trimmed) ||
    HAS_LONE_SURROGATE_RE.test(trimmed) ||
    isUnsafeCompletionKey(trimmed) ||
    DISALLOWED_SLUG_TOKENS.has(trimmed) ||
    isPiiOrInternalIdLike(trimmed)
  ) {
    return null;
  }
  return trimmed;
}

function sanitizeLiveBusinessSlug(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim().toLowerCase();
  if (
    !trimmed ||
    trimmed.length > 80 ||
    !isValidPublicBusinessSlug(trimmed) ||
    isUnsafeCompletionKey(trimmed) ||
    DISALLOWED_SLUG_TOKENS.has(trimmed) ||
    isPiiOrInternalIdLike(trimmed) ||
    EM_EN_DASH_RE.test(trimmed) ||
    HAS_CONTROL_CHAR_RE.test(trimmed) ||
    HAS_LONE_SURROGATE_RE.test(trimmed)
  ) {
    return null;
  }
  return trimmed;
}

function foldVietnameseCompletionText(raw: string): string {
  return raw
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[đĐ]/g, 'd')
    .toLowerCase();
}

export function buildCompletionPayload(
  candidates: readonly string[],
  rawQuery: string,
  matchMode: 'prefix' | 'substring' = 'prefix',
  excludedLower?: ReadonlySet<string>,
  sourceTruncated = false,
  maxCandidateLength = MAX_MCP_COMPLETION_VALUE_LENGTH
): McpCompletionPayload {
  const query = rawQuery.trim();
  const queryLower = query.toLowerCase();
  const queryLowerNfc = queryLower.normalize('NFC');
  const queryFolded = foldVietnameseCompletionText(query);
  const exactMatches: string[] = [];
  const ciMatches: string[] = [];
  const foldedMatches: string[] = [];
  const seen = new Set<string>();

  for (let i = 0; i < candidates.length; i += 1) {
    const candidate = candidates[i];
    if (
      typeof candidate !== 'string' ||
      candidate.length === 0 ||
      candidate.length > maxCandidateLength ||
      HAS_CONTROL_CHAR_RE.test(candidate) ||
      BIDI_OR_FORMAT_RE.test(candidate) ||
      HAS_LONE_SURROGATE_RE.test(candidate) ||
      EM_EN_DASH_RE.test(candidate)
    ) {
      continue;
    }
    const lower = candidate.toLowerCase();
    if (seen.has(lower)) continue;
    if (excludedLower && excludedLower.has(lower)) continue;

    if (queryLower.length === 0) {
      seen.add(lower);
      exactMatches.push(candidate);
      continue;
    }

    if (matchMode === 'prefix') {
      if (candidate.startsWith(query)) {
        seen.add(lower);
        exactMatches.push(candidate);
      } else if (
        lower.startsWith(queryLower) ||
        lower.normalize('NFC').startsWith(queryLowerNfc)
      ) {
        seen.add(lower);
        ciMatches.push(candidate);
      } else if (
        queryFolded.length > 0 &&
        foldVietnameseCompletionText(candidate).startsWith(queryFolded)
      ) {
        seen.add(lower);
        foldedMatches.push(candidate);
      }
    } else {
      if (candidate.includes(query)) {
        seen.add(lower);
        exactMatches.push(candidate);
      } else if (
        lower.includes(queryLower) ||
        lower.normalize('NFC').includes(queryLowerNfc)
      ) {
        seen.add(lower);
        ciMatches.push(candidate);
      } else if (
        queryFolded.length > 0 &&
        foldVietnameseCompletionText(candidate).includes(queryFolded)
      ) {
        seen.add(lower);
        foldedMatches.push(candidate);
      }
    }
  }

  const merged =
    ciMatches.length > 0 || foldedMatches.length > 0
      ? exactMatches.concat(ciMatches, foldedMatches)
      : exactMatches;
  const total = merged.length;
  const values = merged.slice(0, MAX_MCP_COMPLETION_VALUES);
  if (sourceTruncated) {
    return {
      completion: {
        values,
        hasMore: true,
      },
    };
  }
  return {
    completion: {
      values,
      total,
      hasMore: total > values.length,
    },
  };
}

function classifyOriginCompletionCode(
  rawValue: string
):
  | { readonly kind: 'ok' }
  | { readonly kind: 'digits_only' }
  | { readonly kind: 'invalid_params'; readonly message: string } {
  const trimmed = rawValue.trim();
  if (!trimmed) return { kind: 'ok' };

  if (ORIGIN_IMEI_LABEL_RE.test(trimmed)) {
    return {
      kind: 'invalid_params',
      message:
        'Zero-PII policy: personal IMEI and IMEISV identifiers are never accepted by Rate servers.',
    };
  }
  const compactAlnum = trimmed.replace(/[^A-Za-z0-9]/g, '');
  if (/^\d{15,16}$/.test(compactAlnum)) {
    return {
      kind: 'invalid_params',
      message:
        'Zero-PII policy: personal 15-digit IMEI and 16-digit IMEISV identifiers are never accepted by Rate servers.',
    };
  }
  if (ORIGIN_SERIAL_LABEL_RE.test(trimmed)) {
    return {
      kind: 'invalid_params',
      message:
        'Zero-PII policy: personal device serial numbers are never accepted by Rate servers.',
    };
  }
  if (
    ORIGIN_PII_LABEL_RE.test(trimmed) ||
    matchesOriginIntlPhone(trimmed) ||
    isSeparatedPhoneOrCccdPii(trimmed) ||
    isUnprefixedVnMobilePhonePii(trimmed) ||
    trimmed.includes('@') ||
    UUID_RE.test(trimmed)
  ) {
    return {
      kind: 'invalid_params',
      message:
        'Zero-PII policy: personal emails, phone numbers, invoices, and identity numbers are never accepted by Rate servers.',
    };
  }
  if (ORIGIN_DIGITS_AND_SEPARATORS_RE.test(trimmed)) {
    const digitsOnly = trimmed.replace(/[\s-]/g, '');
    if (digitsOnly.length >= 15) {
      return {
        kind: 'invalid_params',
        message:
          'Zero-PII policy: personal IMEI/IMEISV and overlong numeric identifiers are never accepted by Rate servers.',
      };
    }
    if (ORIGIN_GTIN_COMPLETE_LENGTHS.has(digitsOnly.length)) {
      const validation = normalizeGtinQuery(trimmed);
      if (!validation.ok) {
        return {
          kind: 'invalid_params',
          message:
            validation.reason === 'imei_rejected'
              ? 'Zero-PII policy: personal IMEI and IMEISV identifiers are never accepted by Rate servers.'
              : 'Invalid GTIN barcode. Provide a valid 8, 12, 13, or 14-digit EAN/UPC/GTIN retail barcode with a valid GS1 Mod-10 check digit.',
        };
      }
    }
    // Check GTIN validation/partial digits before generic phone-like checks so
    // valid 12-digit UPC-A barcodes starting with 0 or 84 and non-phone
    // partial EAN-13 prefixes are never falsely rejected as phone numbers.
    // Unprefixed 10/11-digit VN mobiles, 10/11-digit 02... landlines, and
    // 11-digit 842... landlines are deliberately rejected above because valid
    // GTINs are strictly 8, 12, 13, or 14 digits.
    return { kind: 'digits_only' };
  }
  if (PHONE_LIKE_DIGITS_RE.test(trimmed.replace(/[\s()-]/g, ''))) {
    return {
      kind: 'invalid_params',
      message:
        'Zero-PII policy: personal emails, phone numbers, invoices, and identity numbers are never accepted by Rate servers.',
    };
  }
  return { kind: 'ok' };
}

async function resolveOriginCompletion(
  rawValue: string,
  contextArgs: Readonly<Record<string, string>> | undefined,
  readers: McpCompletionReaders | undefined,
  invalidCodeMessage: string
): Promise<McpCompletionOutcome> {
  // Decode %2F once for brand MPNs containing "/" (e.g. MYX33VN%2FA -> MYX33VN/A)
  // before PII checks and catalog reads so 0901%2F234%2F567 and SN%2FC02XYZ12345
  // never reach search.
  const decodedCode = rawValue.replace(/%2f/gi, '/');
  const trimmedCode = decodedCode.trim();
  if (
    decodedCode.includes('..') ||
    trimmedCode.startsWith('/') ||
    trimmedCode.endsWith('/') ||
    decodedCode.includes('%') ||
    isUnsafeCompletionKey(trimmedCode)
  ) {
    return {
      kind: 'invalid_params',
      message: invalidCodeMessage,
    };
  }
  const codeCheck = classifyOriginCompletionCode(decodedCode);
  if (codeCheck.kind === 'invalid_params') {
    return codeCheck;
  }
  if (codeCheck.kind === 'digits_only') {
    return {
      kind: 'ok',
      result: emptyCompletionPayload(),
    };
  }
  const read = await readLiveProductSlugs(readers, {
    prefix: decodedCode,
    categorySlug: resolveContextCategory(contextArgs),
  });
  return {
    kind: 'ok',
    result: buildCompletionPayload(
      read.slugs,
      decodedCode,
      'prefix',
      undefined,
      read.truncated
    ),
  };
}

function emptyCompletionPayload(): McpCompletionPayload {
  return {
    completion: {
      values: [],
      total: 0,
      hasMore: false,
    },
  };
}

export function createCompletionDeadline(
  timeoutMs: number,
  elapsedMs: () => number = startMonotonicTimer()
): () => number {
  const safeTimeoutMs =
    typeof timeoutMs === 'number' && Number.isFinite(timeoutMs) && timeoutMs > 0
      ? timeoutMs
      : COMPLETION_READER_TIMEOUT_MS;
  const budgetMs = Math.min(Math.max(safeTimeoutMs, 1), 5_000);
  return () => {
    const remaining = budgetMs - elapsedMs();
    return Number.isFinite(remaining) ? Math.round(remaining) : 0;
  };
}

async function withTimeout<T>(
  operation: () => Promise<T>,
  timeoutMs: number
): Promise<T | null> {
  const safeTimeoutMs =
    typeof timeoutMs === 'number' && Number.isFinite(timeoutMs) && timeoutMs > 0
      ? Math.min(Math.trunc(timeoutMs), 5_000)
      : COMPLETION_READER_TIMEOUT_MS;

  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race<T | null>([
      Promise.resolve().then(operation),
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), safeTimeoutMs);
        if (typeof timer === 'object' && timer !== null && 'unref' in timer) {
          timer.unref();
        }
      }),
    ]);
  } catch {
    return null;
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}

function extractContextString(
  contextArgs: Record<string, string> | undefined,
  key: string
): string | null {
  if (!contextArgs || !Object.hasOwn(contextArgs, key)) return null;
  const raw = contextArgs[key];
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function resolveContextCategory(
  contextArgs: Record<string, string> | undefined
): CanonicalCategorySlug | undefined {
  const raw = extractContextString(contextArgs, 'category');
  if (!raw) return undefined;
  const lower = raw.toLowerCase();
  return isCanonicalCategorySlug(lower) ? lower : undefined;
}

interface LiveSlugReadResult {
  slugs: string[];
  truncated: boolean;
}

export function buildProductSearchQueries(
  rawPrefix: string,
  hasCategoryScope: boolean
): Array<string | undefined> {
  const spaceQuery = rawPrefix
    .normalize('NFC')
    .trim()
    .replace(/[-_.]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!spaceQuery) return [undefined];

  const queries: Array<string | undefined> = [];
  const seen = new Set<string>();
  const add = (candidate: string | undefined) => {
    const key = candidate ?? '__EMPTY__';
    if (seen.has(key)) return;
    seen.add(key);
    queries.push(candidate);
  };

  // Production search_master_products runs ILIKE over brand/name/model/model_key
  // rather than slug, so convert slug separators to spaces and fall back to
  // folded ASCII (for accented Vietnamese queries) and broader prefixes when a
  // partial trailing token misses.
  const foldedSpaceQuery = foldVietnameseCompletionText(spaceQuery);
  const hasDiacritics =
    foldedSpaceQuery.length > 0 &&
    foldedSpaceQuery !== spaceQuery.toLowerCase();

  add(spaceQuery);
  if (hasDiacritics) {
    add(foldedSpaceQuery);
  }
  const tokens = spaceQuery.split(' ').filter(Boolean);
  if (tokens.length >= 2) {
    const shorter = tokens.slice(0, -1).join(' ');
    add(shorter);
    if (hasDiacritics) {
      const foldedShorter = foldVietnameseCompletionText(shorter);
      if (foldedShorter.length > 0 && foldedShorter !== shorter.toLowerCase()) {
        add(foldedShorter);
      }
    }
    const first = tokens[0]!;
    add(first);
    if (hasDiacritics) {
      const foldedFirst = foldVietnameseCompletionText(first);
      if (foldedFirst.length > 0 && foldedFirst !== first.toLowerCase()) {
        add(foldedFirst);
      }
    }
  }
  if (hasCategoryScope) {
    add(undefined);
  }
  return queries;
}

async function readLiveProductSlugs(
  readers: McpCompletionReaders | undefined,
  options: {
    prefix: string;
    categorySlug?: CanonicalCategorySlug;
  }
): Promise<LiveSlugReadResult> {
  const fn = readers?.getCachedMasterProducts;
  if (typeof fn !== 'function') return { slugs: [], truncated: false };
  const getRemainingMs = createCompletionDeadline(
    readers?.timeoutMs ?? COMPLETION_READER_TIMEOUT_MS
  );
  const prefixLower = options.prefix.trim().toLowerCase();
  const prefixFolded = foldVietnameseCompletionText(options.prefix.trim());
  const searchQueries = buildProductSearchQueries(
    options.prefix,
    options.categorySlug !== undefined
  );

  for (let qIdx = 0; qIdx < searchQueries.length; qIdx += 1) {
    const remainingMs = getRemainingMs();
    if (remainingMs <= 0) break;
    const search = searchQueries[qIdx];
    const params: MasterProductFilterParams = {
      ...(options.categorySlug ? { categorySlug: options.categorySlug } : {}),
      ...(search ? { search } : {}),
      limit: COMPLETION_PRODUCT_READER_LIMIT,
    };
    const rows = await withTimeout(() => fn(params), remainingMs);
    // Stop immediately on reader error or timeout instead of burning extra reads.
    if (rows === null || !safeIsArray(rows)) break;
    const truncated = rows.length >= COMPLETION_PRODUCT_READER_LIMIT;
    const slugs: string[] = [];
    let hasPrefixMatch = false;
    for (let i = 0; i < rows.length; i += 1) {
      const row = rows[i];
      if (!isPlainRecord(row) || !Object.hasOwn(row, 'slug')) continue;
      const clean = sanitizeLiveCatalogSlug(row.slug);
      if (!clean) continue;
      slugs.push(clean);
      if (
        prefixLower.length === 0 ||
        clean.startsWith(prefixLower) ||
        (prefixFolded.length > 0 && clean.startsWith(prefixFolded))
      ) {
        hasPrefixMatch = true;
      }
    }
    if (hasPrefixMatch || truncated || qIdx === searchQueries.length - 1) {
      return { slugs, truncated };
    }
  }
  return { slugs: [], truncated: false };
}

function isComparableRetailCategorySlug(
  value: unknown
): value is CanonicalCategorySlug {
  return (
    isCanonicalCategorySlug(value) &&
    !isPlaceCategorySlug(value) &&
    !isOrganizationCategorySlug(value) &&
    !isServiceCategorySlug(value)
  );
}

function isSafeVersusCandidateSlug(
  slug: string,
  siblingSlugLower?: string
): boolean {
  const lower = slug.toLowerCase();
  if (lower.includes('-vs-') || lower.endsWith('-vs')) {
    return false;
  }
  if (siblingSlugLower) {
    if (lower === siblingSlugLower) return false;
    if (
      !isParseableVersusPair(siblingSlugLower, lower) ||
      !isParseableVersusPair(lower, siblingSlugLower)
    ) {
      return false;
    }
  }
  return true;
}

function extractRowCategorySlug(
  row: Record<string, unknown>
): CanonicalCategorySlug | null {
  const rawMeta = Object.hasOwn(row, 'metadata') ? row.metadata : undefined;
  if (isPlainRecord(rawMeta) && Object.hasOwn(rawMeta, 'category_slug')) {
    const metaCat = rawMeta.category_slug;
    if (typeof metaCat === 'string') {
      const norm = metaCat.trim().toLowerCase();
      if (isCanonicalCategorySlug(norm)) return norm;
    }
  }
  const rawSpecs = Object.hasOwn(row, 'specifications')
    ? row.specifications
    : undefined;
  if (isPlainRecord(rawSpecs) && Object.hasOwn(rawSpecs, 'category_slug')) {
    const specCat = rawSpecs.category_slug;
    if (typeof specCat === 'string') {
      const norm = specCat.trim().toLowerCase();
      if (isCanonicalCategorySlug(norm)) return norm;
    }
  }
  if (Object.hasOwn(row, 'category_slug')) {
    const topSnake = row.category_slug;
    if (typeof topSnake === 'string') {
      const norm = topSnake.trim().toLowerCase();
      if (isCanonicalCategorySlug(norm)) return norm;
    }
  }
  if (Object.hasOwn(row, 'categorySlug')) {
    const topCamel = row.categorySlug;
    if (typeof topCamel === 'string') {
      const norm = topCamel.trim().toLowerCase();
      if (isCanonicalCategorySlug(norm)) return norm;
    }
  }
  return null;
}

interface ProductItemIdentity {
  id: string | null;
  itemId: string | null;
  itemSlug: string | null;
  itemKey: string | null;
}

function extractProductItemIdentity(
  row: Record<string, unknown>
): ProductItemIdentity {
  const rawId = Object.hasOwn(row, 'id') ? row.id : undefined;
  const id =
    typeof rawId === 'string' && rawId.trim().length > 0
      ? rawId.trim().toLowerCase()
      : null;

  const rawItemId = Object.hasOwn(row, 'item_id') ? row.item_id : undefined;
  const itemId =
    typeof rawItemId === 'string' && rawItemId.trim().length > 0
      ? rawItemId.trim().toLowerCase()
      : null;

  const rawItemSlug = Object.hasOwn(row, 'item_slug')
    ? row.item_slug
    : undefined;
  const itemSlug =
    typeof rawItemSlug === 'string' && rawItemSlug.trim().length > 0
      ? rawItemSlug.trim().toLowerCase()
      : null;

  const rawModelKey = Object.hasOwn(row, 'model_key')
    ? row.model_key
    : undefined;
  let itemKey: string | null = null;
  if (typeof rawModelKey === 'string' && rawModelKey.trim().length > 0) {
    const parsed = splitModelKey(rawModelKey.trim().toLowerCase());
    itemKey = parsed ? parsed.itemKey : null;
  }

  return { id, itemId, itemSlug, itemKey };
}

function isSameItemVariant(
  sibling: ProductItemIdentity,
  candidate: ProductItemIdentity
): boolean {
  if (sibling.id && candidate.id && sibling.id === candidate.id) {
    return true;
  }
  if (
    sibling.itemId &&
    candidate.itemId &&
    sibling.itemId === candidate.itemId
  ) {
    return true;
  }
  if (
    sibling.itemSlug &&
    candidate.itemSlug &&
    sibling.itemSlug === candidate.itemSlug
  ) {
    return true;
  }
  if (
    sibling.itemKey &&
    candidate.itemKey &&
    sibling.itemKey === candidate.itemKey
  ) {
    return true;
  }
  return false;
}

interface ResolvedVersusSibling {
  slug: string;
  categorySlug: CanonicalCategorySlug;
  identity: ProductItemIdentity;
}

async function resolveVersusSibling(
  fn: (params?: MasterProductFilterParams) => Promise<MasterProduct[]>,
  siblingSlug: string,
  contextCategory: CanonicalCategorySlug | undefined,
  getRemainingMs: () => number
): Promise<ResolvedVersusSibling | null> {
  const searchQueries = buildProductSearchQueries(
    siblingSlug,
    contextCategory !== undefined
  );
  for (let qIdx = 0; qIdx < searchQueries.length; qIdx += 1) {
    const remainingMs = getRemainingMs();
    if (remainingMs <= 0) return null;
    const search = searchQueries[qIdx];
    const params: MasterProductFilterParams = {
      ...(contextCategory ? { categorySlug: contextCategory } : {}),
      ...(search ? { search } : {}),
      limit: COMPLETION_PRODUCT_READER_LIMIT,
    };
    const rows = await withTimeout(() => fn(params), remainingMs);
    if (rows === null || !safeIsArray(rows)) return null;

    for (let i = 0; i < rows.length; i += 1) {
      const row = rows[i];
      if (!isPlainRecord(row) || !Object.hasOwn(row, 'slug')) continue;
      const clean = sanitizeLiveCatalogSlug(row.slug);
      if (!clean || clean !== siblingSlug) continue;
      const categorySlug = extractRowCategorySlug(row);
      if (!categorySlug || !isComparableRetailCategorySlug(categorySlug)) {
        return null;
      }
      if (contextCategory !== undefined && categorySlug !== contextCategory) {
        return null;
      }
      return {
        slug: clean,
        categorySlug,
        identity: extractProductItemIdentity(row),
      };
    }

    if (rows.length >= COMPLETION_PRODUCT_READER_LIMIT) {
      return null;
    }
  }
  return null;
}

async function resolveVersusCompletion(
  rawValue: string,
  argumentName: string,
  contextArgs: Record<string, string> | undefined,
  readers: McpCompletionReaders | undefined
): Promise<McpCompletionPayload> {
  const fn = readers?.getCachedMasterProducts;
  if (typeof fn !== 'function') return emptyCompletionPayload();

  const rawContextCategory = extractContextString(contextArgs, 'category');
  let contextCategory: CanonicalCategorySlug | undefined;
  if (rawContextCategory !== null) {
    const lowerCat = rawContextCategory.toLowerCase();
    if (!isComparableRetailCategorySlug(lowerCat)) {
      return emptyCompletionPayload();
    }
    contextCategory = lowerCat;
  }

  const otherArgName = argumentName === 'slugA' ? 'slugB' : 'slugA';
  const rawOtherSlug = extractContextString(contextArgs, otherArgName);
  const getRemainingMs = createCompletionDeadline(
    readers?.timeoutMs ?? COMPLETION_READER_TIMEOUT_MS
  );

  let sibling: ResolvedVersusSibling | undefined;
  if (rawOtherSlug !== null) {
    const cleanOther = sanitizeLiveCatalogSlug(rawOtherSlug);
    if (!cleanOther || !isSafeVersusCandidateSlug(cleanOther)) {
      return emptyCompletionPayload();
    }
    const resolved = await resolveVersusSibling(
      fn,
      cleanOther,
      contextCategory,
      getRemainingMs
    );
    if (!resolved) {
      return emptyCompletionPayload();
    }
    sibling = resolved;
  }

  const targetCategory = sibling?.categorySlug ?? contextCategory;
  const prefixLower = rawValue.trim().toLowerCase();
  const prefixFolded = foldVietnameseCompletionText(rawValue.trim());
  const searchQueries = buildProductSearchQueries(
    rawValue,
    targetCategory !== undefined
  );
  const excluded = sibling ? new Set<string>([sibling.slug]) : undefined;

  for (let qIdx = 0; qIdx < searchQueries.length; qIdx += 1) {
    const remainingMs = getRemainingMs();
    if (remainingMs <= 0) break;
    const search = searchQueries[qIdx];
    const params: MasterProductFilterParams = {
      ...(targetCategory ? { categorySlug: targetCategory } : {}),
      ...(search ? { search } : {}),
      limit: COMPLETION_PRODUCT_READER_LIMIT,
    };
    const rows = await withTimeout(() => fn(params), remainingMs);
    if (rows === null || !safeIsArray(rows)) break;
    const truncated = rows.length >= COMPLETION_PRODUCT_READER_LIMIT;
    const slugs: string[] = [];
    let hasPrefixMatch = false;

    for (let i = 0; i < rows.length; i += 1) {
      const row = rows[i];
      if (!isPlainRecord(row) || !Object.hasOwn(row, 'slug')) continue;
      const clean = sanitizeLiveCatalogSlug(row.slug);
      if (!clean) continue;
      if (!isSafeVersusCandidateSlug(clean, sibling?.slug)) continue;
      const rowCategory = extractRowCategorySlug(row);
      if (!rowCategory || !isComparableRetailCategorySlug(rowCategory)) {
        continue;
      }
      if (targetCategory !== undefined && rowCategory !== targetCategory) {
        continue;
      }
      if (
        sibling &&
        isSameItemVariant(sibling.identity, extractProductItemIdentity(row))
      ) {
        continue;
      }
      slugs.push(clean);
      if (
        prefixLower.length === 0 ||
        clean.startsWith(prefixLower) ||
        (prefixFolded.length > 0 && clean.startsWith(prefixFolded))
      ) {
        hasPrefixMatch = true;
      }
    }

    if (hasPrefixMatch || truncated || qIdx === searchQueries.length - 1) {
      return buildCompletionPayload(
        slugs,
        rawValue,
        'prefix',
        excluded,
        truncated
      );
    }
  }

  return emptyCompletionPayload();
}

async function readLiveChainAndBankSlugs(
  readers: McpCompletionReaders | undefined,
  prefix: string
): Promise<LiveSlugReadResult> {
  const [chainResult, bankResult] = await Promise.all([
    readLiveProductSlugs(readers, { prefix, categorySlug: 'chains' }),
    readLiveProductSlugs(readers, { prefix, categorySlug: 'banks' }),
  ]);
  return {
    slugs: chainResult.slugs.concat(bankResult.slugs),
    truncated: chainResult.truncated || bankResult.truncated,
  };
}

const BUSINESS_LEADING_SEP_RE = /[\s\-_.]/;
const BUSINESS_TRAILING_NON_SLUG_SEP_RE = /[\s._]/;

export function normalizeBusinessSlugPrefixQuery(raw: string): string {
  const lowered = raw.trim().normalize('NFC').toLowerCase();
  if (!lowered) return '';
  let start = 0;
  let end = lowered.length;
  // Strip leading separators (no public business slug starts with one) and
  // trailing non-slug separators (whitespace, `.`, `_`), while preserving an
  // intentional trailing `-` so inputs like `cong-` / `công-` do not falsely
  // widen prefix matching to `conglomerate`.
  while (start < end && BUSINESS_LEADING_SEP_RE.test(lowered[start]!)) {
    start += 1;
  }
  while (
    end > start &&
    BUSINESS_TRAILING_NON_SLUG_SEP_RE.test(lowered[end - 1]!)
  ) {
    end -= 1;
  }
  if (start >= end) return '';
  return lowered.slice(start, end).replace(/[\s\-_.]+/g, '-');
}

async function readLiveBusinessSlugs(
  readers: McpCompletionReaders | undefined,
  prefix: string
): Promise<LiveSlugReadResult> {
  const fn = readers?.listPublicBusinesses;
  if (typeof fn !== 'function') return { slugs: [], truncated: false };
  const getRemainingMs = createCompletionDeadline(
    readers?.timeoutMs ?? COMPLETION_READER_TIMEOUT_MS
  );
  const rawLower = prefix.trim().normalize('NFC').toLowerCase();
  const normalizedPrefix = normalizeBusinessSlugPrefixQuery(prefix);
  const foldedPrefix = foldVietnameseCompletionText(normalizedPrefix);
  const spaceQuery = normalizedPrefix
    .replace(/[-_.]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const foldedRaw = foldVietnameseCompletionText(rawLower);
  const foldedSpace = foldVietnameseCompletionText(spaceQuery);
  const hasDiacritics =
    (foldedRaw.length > 0 && foldedRaw !== rawLower) ||
    (foldedPrefix.length > 0 && foldedPrefix !== normalizedPrefix);
  // listPublicBusinesses matches slug, primary_domain, and name with hyphens
  // intact, so try the NFC raw prefix first, then folded ASCII when input has
  // Vietnamese diacritics, followed by normalized hyphenated and space-separated
  // variants.
  const searchQueries: Array<string | undefined> = [];
  if (!rawLower || !normalizedPrefix) {
    searchQueries.push(undefined);
  } else {
    const seen = new Set<string>();
    const add = (candidate: string) => {
      if (!candidate || seen.has(candidate)) return;
      seen.add(candidate);
      searchQueries.push(candidate);
    };
    const hasEdgeStrippedSep =
      BUSINESS_LEADING_SEP_RE.test(rawLower[0]!) ||
      BUSINESS_TRAILING_NON_SLUG_SEP_RE.test(rawLower[rawLower.length - 1]!);
    if (!hasEdgeStrippedSep) {
      add(rawLower);
      if (hasDiacritics) {
        add(foldedRaw);
      }
    }
    add(normalizedPrefix);
    if (hasDiacritics) {
      add(foldedPrefix);
    }
    if (spaceQuery) {
      add(spaceQuery);
      if (hasDiacritics) {
        add(foldedSpace);
      }
    }
  }

  for (let qIdx = 0; qIdx < searchQueries.length; qIdx += 1) {
    const remainingMs = getRemainingMs();
    if (remainingMs <= 0) break;
    const q = searchQueries[qIdx];
    const options: ListPublicBusinessesOptions = {
      ...(q ? { q } : {}),
      limit: COMPLETION_BUSINESS_READER_LIMIT,
    };
    const result = await withTimeout(() => fn(options), remainingMs);
    if (
      result === null ||
      !isPlainRecord(result) ||
      !Object.hasOwn(result, 'businesses')
    ) {
      break;
    }
    const businesses = result.businesses;
    if (!safeIsArray(businesses)) break;
    if (
      Object.hasOwn(result, 'degraded') &&
      result.degraded === true &&
      businesses.length === 0
    ) {
      break;
    }
    const reportedTotal =
      typeof result.total === 'number' && Number.isFinite(result.total)
        ? result.total
        : null;
    const truncated =
      businesses.length >= COMPLETION_BUSINESS_READER_LIMIT ||
      (reportedTotal !== null && reportedTotal > businesses.length);
    const slugs: string[] = [];
    let hasPrefixMatch = false;
    for (let i = 0; i < businesses.length; i += 1) {
      const biz = businesses[i];
      if (!isPlainRecord(biz) || !Object.hasOwn(biz, 'slug')) continue;
      const clean = sanitizeLiveBusinessSlug(biz.slug);
      if (!clean) continue;
      slugs.push(clean);
      if (
        normalizedPrefix.length === 0 ||
        clean.startsWith(normalizedPrefix) ||
        (foldedPrefix.length > 0 && clean.startsWith(foldedPrefix))
      ) {
        hasPrefixMatch = true;
      }
    }
    if (hasPrefixMatch || truncated || qIdx === searchQueries.length - 1) {
      return { slugs, truncated };
    }
  }
  return { slugs: [], truncated: false };
}

async function completeCompareQueryOrSlugs(
  rawValue: string,
  contextArgs: Record<string, string> | undefined,
  readers: McpCompletionReaders | undefined
): Promise<McpCompletionPayload> {
  const categorySlug = resolveContextCategory(contextArgs);
  if (!rawValue.includes(',')) {
    const read = await readLiveProductSlugs(readers, {
      prefix: rawValue,
      categorySlug,
    });
    return buildCompletionPayload(
      read.slugs,
      rawValue,
      'prefix',
      undefined,
      read.truncated,
      MAX_MCP_COMPLETION_COMPARE_LIST_LENGTH
    );
  }

  const parts = rawValue.split(',');
  const previousParts: string[] = [];
  const excluded = new Set<string>();
  for (let i = 0; i < parts.length - 1; i += 1) {
    const token = parts[i]!.trim();
    if (!token) continue;
    previousParts.push(token);
    const baseSlug = token.split('@')[0]!.trim().toLowerCase();
    if (baseSlug) excluded.add(baseSlug);
  }
  if (previousParts.length >= MAX_COMPARE_PRODUCTS_SLUGS) {
    return emptyCompletionPayload();
  }

  const activeToken = parts[parts.length - 1]!.trim();
  const read = await readLiveProductSlugs(readers, {
    prefix: activeToken,
    categorySlug,
  });
  const baseCompletion = buildCompletionPayload(
    read.slugs,
    activeToken,
    'prefix',
    excluded,
    read.truncated
  );
  if (previousParts.length === 0) {
    return baseCompletion;
  }

  const prefixText = `${previousParts.join(', ')}, `;
  const formatted: string[] = [];
  for (let i = 0; i < baseCompletion.completion.values.length; i += 1) {
    const combined = `${prefixText}${baseCompletion.completion.values[i]!}`;
    if (combined.length <= MAX_MCP_COMPLETION_COMPARE_LIST_LENGTH) {
      formatted.push(combined);
    }
  }
  if (read.truncated) {
    return {
      completion: {
        values: formatted,
        hasMore: true,
      },
    };
  }
  return {
    completion: {
      values: formatted,
      total: formatted.length,
      hasMore: false,
    },
  };
}

export async function resolveMcpCompletion(
  rawParams: unknown,
  readers?: McpCompletionReaders
): Promise<McpCompletionOutcome> {
  if (!isPlainRecord(rawParams)) {
    return {
      kind: 'invalid_params',
      message: 'Invalid params: completion/complete requires a JSON object',
    };
  }
  const topKeyErr = hasUnsafeOwnKeys(rawParams, 8);
  if (topKeyErr) return { kind: 'invalid_params', message: topKeyErr };

  if (Object.hasOwn(rawParams, 'ref') && isPlainRecord(rawParams.ref)) {
    const refKeyErr = hasUnsafeOwnKeys(rawParams.ref, 4);
    if (refKeyErr) return { kind: 'invalid_params', message: refKeyErr };
  }
  if (
    Object.hasOwn(rawParams, 'argument') &&
    isPlainRecord(rawParams.argument)
  ) {
    const argKeyErr = hasUnsafeOwnKeys(rawParams.argument, 4);
    if (argKeyErr) return { kind: 'invalid_params', message: argKeyErr };
  }
  if (Object.hasOwn(rawParams, 'context') && isPlainRecord(rawParams.context)) {
    const ctxKeyErr = hasUnsafeOwnKeys(rawParams.context, 4);
    if (ctxKeyErr) return { kind: 'invalid_params', message: ctxKeyErr };
    if (
      Object.hasOwn(rawParams.context, 'arguments') &&
      isPlainRecord(rawParams.context.arguments)
    ) {
      const ctxArgKeyErr = hasUnsafeOwnKeys(
        rawParams.context.arguments,
        MAX_MCP_COMPLETION_CONTEXT_ARGS
      );
      if (ctxArgKeyErr) {
        return { kind: 'invalid_params', message: ctxArgKeyErr };
      }
    }
  }

  if (Object.hasOwn(rawParams, '_meta') && isPlainRecord(rawParams._meta)) {
    const metaKeyErr = hasUnsafeOwnKeys(rawParams._meta, 32);
    if (metaKeyErr) return { kind: 'invalid_params', message: metaKeyErr };
  }

  const parsed = McpCompletionParamsSchema.safeParse(rawParams);
  if (!parsed.success) {
    return {
      kind: 'invalid_params',
      message:
        'Invalid params: completion/complete requires valid ref, argument, and optional context',
    };
  }

  const { ref, argument, context } = parsed.data;
  const contextArgs = context?.arguments;
  const isCompareQueryOrSlugs =
    ref.type === 'ref/prompt' &&
    ref.name === 'compare-products' &&
    argument.name === 'query_or_slugs';
  const maxArgValueLen = isCompareQueryOrSlugs
    ? MAX_MCP_COMPLETION_COMPARE_LIST_LENGTH
    : MAX_MCP_COMPLETION_VALUE_LENGTH;
  if (argument.value.length > maxArgValueLen) {
    return {
      kind: 'invalid_params',
      message: `Invalid params: completion argument value exceeds ${maxArgValueLen} characters`,
    };
  }

  if (ref.type === 'ref/prompt') {
    const allowedArgs = Object.hasOwn(PROMPT_ALLOWED_ARGUMENTS, ref.name)
      ? PROMPT_ALLOWED_ARGUMENTS[ref.name]
      : undefined;
    if (!allowedArgs) {
      return {
        kind: 'invalid_params',
        message: `Unknown MCP prompt ref: ${sanitizeErrorToken(ref.name)}`,
      };
    }
    if (!allowedArgs.has(argument.name)) {
      return {
        kind: 'invalid_params',
        message: `Unknown argument "${sanitizeErrorToken(argument.name)}" for prompt "${sanitizeErrorToken(ref.name)}"`,
      };
    }

    if (argument.name === 'locale') {
      return {
        kind: 'ok',
        result: buildCompletionPayload(MCP_COMPLETION_LOCALES, argument.value),
      };
    }

    if (ref.name === 'compare-products') {
      if (argument.name === 'use_case') {
        return {
          kind: 'ok',
          result: buildCompletionPayload(
            MCP_COMPLETION_PERSONAS,
            argument.value
          ),
        };
      }
      return {
        kind: 'ok',
        result: await completeCompareQueryOrSlugs(
          argument.value,
          contextArgs,
          readers
        ),
      };
    }

    if (ref.name === 'find-real-deals') {
      if (argument.name === 'category') {
        return {
          kind: 'ok',
          result: buildCompletionPayload(
            ['all', ...DEAL_RADAR_CATEGORY_SLUGS],
            argument.value
          ),
        };
      }
      return {
        kind: 'ok',
        result: buildCompletionPayload(
          MCP_COMPLETION_BUDGET_PRESETS_VND,
          argument.value
        ),
      };
    }

    if (ref.name === 'audit-merchant-trust') {
      return {
        kind: 'ok',
        result: buildCompletionPayload(
          MCP_TRACKED_PLATFORM_LIST,
          argument.value,
          'substring'
        ),
      };
    }

    if (ref.name === 'build-shopping-plan') {
      if (argument.name === 'budget_vnd') {
        return {
          kind: 'ok',
          result: buildCompletionPayload(
            MCP_COMPLETION_BUDGET_PRESETS_VND,
            argument.value
          ),
        };
      }
      const localeHint = extractContextString(contextArgs, 'locale');
      const goalTemplates =
        localeHint?.toLowerCase() === 'en'
          ? MCP_COMPLETION_GOAL_TEMPLATES_EN
          : MCP_COMPLETION_GOAL_TEMPLATES_VI;
      return {
        kind: 'ok',
        result: buildCompletionPayload(
          goalTemplates,
          argument.value,
          'substring'
        ),
      };
    }

    if (ref.name === 'verify-product-origin') {
      return resolveOriginCompletion(
        argument.value,
        contextArgs,
        readers,
        'Invalid params: invalid code for verify-product-origin prompt'
      );
    }

    // advise-buy-or-wait -> slug
    const read = await readLiveProductSlugs(readers, {
      prefix: argument.value,
      categorySlug: resolveContextCategory(contextArgs),
    });
    return {
      kind: 'ok',
      result: buildCompletionPayload(
        read.slugs,
        argument.value,
        'prefix',
        undefined,
        read.truncated
      ),
    };
  }

  // ref.type === 'ref/resource'
  const allowedArgs = Object.hasOwn(
    RESOURCE_TEMPLATE_ALLOWED_ARGUMENTS,
    ref.uri
  )
    ? RESOURCE_TEMPLATE_ALLOWED_ARGUMENTS[ref.uri]
    : undefined;
  if (!allowedArgs) {
    return {
      kind: 'invalid_params',
      message: `Unknown MCP resource template ref: ${sanitizeErrorToken(ref.uri)}`,
    };
  }
  if (!allowedArgs.has(argument.name)) {
    return {
      kind: 'invalid_params',
      message: `Unknown argument "${sanitizeErrorToken(argument.name)}" for resource template "${sanitizeErrorToken(ref.uri)}"`,
    };
  }

  if (ref.uri === 'rate://product/{category}/{slug}') {
    if (argument.name === 'category') {
      return {
        kind: 'ok',
        result: buildCompletionPayload(
          ALL_CANONICAL_CATEGORY_SLUGS,
          argument.value
        ),
      };
    }
    const read = await readLiveProductSlugs(readers, {
      prefix: argument.value,
      categorySlug: resolveContextCategory(contextArgs),
    });
    return {
      kind: 'ok',
      result: buildCompletionPayload(
        read.slugs,
        argument.value,
        'prefix',
        undefined,
        read.truncated
      ),
    };
  }

  if (ref.uri === 'rate://merchant/{id}') {
    // No bounded merchant-list reader exists on McpCompletionReaders; return
    // empty instead of marketplace platform names (matching rate://reviewers/{slug}).
    return {
      kind: 'ok',
      result: emptyCompletionPayload(),
    };
  }

  if (ref.uri === 'rate://business/{slug}') {
    const read = await readLiveBusinessSlugs(readers, argument.value);
    const bizQuery = normalizeBusinessSlugPrefixQuery(argument.value);
    return {
      kind: 'ok',
      result: buildCompletionPayload(
        read.slugs,
        bizQuery,
        'prefix',
        undefined,
        read.truncated
      ),
    };
  }

  if (ref.uri === 'rate://versus/{slugA}-vs-{slugB}') {
    return {
      kind: 'ok',
      result: await resolveVersusCompletion(
        argument.value,
        argument.name,
        contextArgs,
        readers
      ),
    };
  }

  if (ref.uri === 'rate://categories/{slug}') {
    return {
      kind: 'ok',
      result: buildCompletionPayload(
        ALL_CANONICAL_CATEGORY_SLUGS,
        argument.value
      ),
    };
  }

  if (ref.uri === 'rate://chains/{slug}/branches') {
    const read = await readLiveChainAndBankSlugs(readers, argument.value);
    return {
      kind: 'ok',
      result: buildCompletionPayload(
        read.slugs,
        argument.value,
        'prefix',
        undefined,
        read.truncated
      ),
    };
  }

  if (ref.uri === 'rate://reviewers/{slug}') {
    // No list-reviewers reader exists on McpDataReaders; return empty to avoid
    // fabricating slugs or exposing private user identifiers.
    return {
      kind: 'ok',
      result: emptyCompletionPayload(),
    };
  }

  if (ref.uri === 'rate://origin/{code}') {
    return resolveOriginCompletion(
      argument.value,
      contextArgs,
      readers,
      'Invalid params: invalid code in rate://origin/{code} URI'
    );
  }

  // rate://digest/deals/{category} -> strictly 19 retail/service Deal Radar categories
  return {
    kind: 'ok',
    result: buildCompletionPayload(DEAL_RADAR_CATEGORY_SLUGS, argument.value),
  };
}
