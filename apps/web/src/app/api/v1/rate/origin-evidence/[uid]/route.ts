import { timingSafeEqual } from 'node:crypto';
import { NextRequest, NextResponse } from 'next/server';
import { createLogger, serializeError } from '@/lib/logger';
import {
  computeSha256Hex,
  normalizeHex32,
  parseOriginEvidenceChainParam,
  parseOriginEvidenceUidParam,
  type DosChainId,
} from '@/lib/product-origin-attestation';
import {
  HAS_CONTROL_CHAR_RE,
  HAS_LONE_SURROGATE_RE,
  UNSAFE_OBJECT_KEYS,
  isPlainRecord,
  safeIsArray,
  safeIsError,
  sanitizeInlineText,
} from '@/lib/client-guards';
import { isOriginSchemaMissingError } from '@/lib/product-origin-profile';
import { getRateClient } from '@/lib/rate-api';
import {
  PUBLIC_API_CORS_HEADERS,
  buildPublicPolicyRateLimitHeaders,
  buildRateLimitHeaders,
  extractClientRateLimitKey,
  inspectRateLimitResponse,
  inspectRateLimiter,
  jsonApiError,
  type RateLimitCheckResult,
} from '@/server/rate/api-handler';

export const runtime = 'nodejs';

const log = createLogger('api.rate.origin-evidence');

const EVIDENCE_CORS_HEADERS: Record<string, string> = {
  ...PUBLIC_API_CORS_HEADERS,
  'Access-Control-Expose-Headers':
    'RateLimit-Limit, RateLimit-Remaining, RateLimit-Reset, RateLimit-Policy, X-Rate-Data-Freshness, X-Content-SHA256',
};

const PUBLIC_API_ERROR_HEADERS: Record<string, string> = {
  ...EVIDENCE_CORS_HEADERS,
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
};

const NOT_FOUND_CACHE_CONTROL =
  'public, s-maxage=60, stale-while-revalidate=120';
const IMMUTABLE_CACHE_CONTROL = 'public, max-age=31536000, immutable';
const MAX_QUERY_PARAMS = 16;
const MAX_STATUS_STRING_LENGTH = 16;
const MAX_HEX32_STRING_LENGTH = 80;
const utf8Encoder = new TextEncoder();

interface OriginEvidenceRouteContext {
  params: Promise<{ uid: string }>;
}

function safeRequestHeaders(request: NextRequest | Request): Headers {
  try {
    const raw = (request as { headers?: unknown }).headers;
    if (raw instanceof Headers) return raw;
    return new Headers(raw as HeadersInit | undefined);
  } catch {
    return new Headers();
  }
}

async function resolveUidParam(
  context: OriginEvidenceRouteContext | undefined | null
): Promise<string> {
  try {
    const paramsPromise = context?.params;
    if (!paramsPromise) return '';
    const resolved = await paramsPromise;
    if (
      resolved === null ||
      typeof resolved !== 'object' ||
      Array.isArray(resolved)
    ) {
      return '';
    }
    const rawUid = Object.prototype.hasOwnProperty.call(resolved, 'uid')
      ? (resolved as Record<string, unknown>).uid
      : undefined;
    return typeof rawUid === 'string' ? rawUid : '';
  } catch {
    return '';
  }
}

function resolveChainParam(request: NextRequest | Request): DosChainId | null {
  try {
    const urlStr =
      typeof request.url === 'string' && request.url.length > 0
        ? request.url
        : '';
    const sp =
      'nextUrl' in request && request.nextUrl?.searchParams
        ? request.nextUrl.searchParams
        : urlStr
          ? new URL(urlStr, 'https://rate.vn').searchParams
          : new URLSearchParams();

    let count = 0;
    for (const _ of sp.keys()) {
      count += 1;
      if (count > MAX_QUERY_PARAMS) return null;
    }

    const values = sp.getAll('chain');
    if (values.length === 0) {
      return parseOriginEvidenceChainParam(null);
    }
    if (values.length > 1) {
      return null;
    }
    return parseOriginEvidenceChainParam(values[0]);
  } catch {
    return null;
  }
}

function hashesMatchConstantTime(
  actualHex: string,
  expectedHex: string
): boolean {
  const a = Buffer.from(actualHex, 'ascii');
  const b = Buffer.from(expectedHex, 'ascii');
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

type ParsedEvidenceHttpStatus =
  | { readonly ok: true; readonly status: number | undefined }
  | { readonly ok: false };

function isSafeEvidencePlainRecord(
  value: unknown
): value is Record<string, unknown> {
  if (!isPlainRecord(value)) return false;
  try {
    if (Object.hasOwn(value, '__proto__')) {
      return false;
    }
    Object.getOwnPropertyNames(value);
    return true;
  } catch {
    return false;
  }
}

function parseEvidenceQueryHttpStatus(raw: unknown): ParsedEvidenceHttpStatus {
  if (raw === undefined) {
    return { ok: true, status: undefined };
  }
  if (typeof raw === 'number') {
    if (
      Object.is(raw, -0) ||
      !Number.isInteger(raw) ||
      raw < 100 ||
      raw >= 600
    ) {
      return { ok: false };
    }
    return { ok: true, status: raw };
  }
  if (typeof raw === 'string') {
    if (
      raw.length === 0 ||
      raw.length > MAX_STATUS_STRING_LENGTH ||
      HAS_CONTROL_CHAR_RE.test(raw) ||
      HAS_LONE_SURROGATE_RE.test(raw)
    ) {
      return { ok: false };
    }
    if (/^ *[1-5]\d{2} *$/.test(raw)) {
      return { ok: true, status: Number(raw.trim()) };
    }
    return { ok: false };
  }
  return { ok: false };
}

function isEvidenceErrorlessFailureStatus(status: number | undefined): boolean {
  return (
    status !== undefined &&
    (status < 200 || status === 204 || status === 205 || status >= 300)
  );
}

function formatLoggedStatus(
  rawStatus: unknown,
  parsedStatus: ParsedEvidenceHttpStatus
): number | string {
  if (parsedStatus.ok && parsedStatus.status !== undefined) {
    return parsedStatus.status;
  }
  if (typeof rawStatus === 'number') {
    if (Object.is(rawStatus, -0)) return 0;
    return Number.isFinite(rawStatus) ? rawStatus : String(rawStatus);
  }
  if (typeof rawStatus === 'string') {
    return sanitizeInlineText(rawStatus, 32, true) || 'invalid_string';
  }
  return typeof rawStatus;
}

function normalizeStrictHex32(raw: unknown): string | null {
  if (
    typeof raw !== 'string' ||
    raw.length > MAX_HEX32_STRING_LENGTH ||
    HAS_CONTROL_CHAR_RE.test(raw) ||
    HAS_LONE_SURROGATE_RE.test(raw)
  ) {
    return null;
  }
  return normalizeHex32(raw);
}

function tryReadEvidenceOwnProp(
  obj: unknown,
  key: string
):
  | { readonly ok: true; readonly present: boolean; readonly value: unknown }
  | { readonly ok: false } {
  if (
    !obj ||
    typeof obj !== 'object' ||
    safeIsArray(obj) ||
    typeof key !== 'string' ||
    UNSAFE_OBJECT_KEYS.has(key.toLowerCase())
  ) {
    return { ok: false };
  }
  try {
    const present = Object.hasOwn(obj, key);
    return {
      ok: true,
      present,
      value: present ? (obj as Record<string, unknown>)[key] : undefined,
    };
  } catch {
    return { ok: false };
  }
}

function buildIntegrityMismatchResponse(
  rateLimitCheck: RateLimitCheckResult
): NextResponse {
  return NextResponse.json(
    {
      ok: false,
      code: 'EVIDENCE_INTEGRITY_MISMATCH',
      error: 'Stored attestation evidence failed integrity verification.',
    },
    {
      status: 500,
      headers: {
        ...PUBLIC_API_ERROR_HEADERS,
        ...buildRateLimitHeaders(rateLimitCheck),
      },
    }
  );
}

function buildNotFoundResponse(rateLimitLimit: number): NextResponse {
  return NextResponse.json(
    {
      ok: false,
      code: 'EVIDENCE_NOT_FOUND',
      error: 'Attestation evidence not found.',
    },
    {
      status: 404,
      headers: {
        ...EVIDENCE_CORS_HEADERS,
        ...buildPublicPolicyRateLimitHeaders(rateLimitLimit, 60),
        'Cache-Control': NOT_FOUND_CACHE_CONTROL,
        'X-Content-Type-Options': 'nosniff',
      },
    }
  );
}

export async function OPTIONS() {
  return new NextResponse(null, {
    status: 204,
    headers: {
      ...EVIDENCE_CORS_HEADERS,
      'X-Content-Type-Options': 'nosniff',
    },
  });
}

/**
 * GET /api/v1/rate/origin-evidence/[uid]?chain=mainnet|testnet|7979|3939
 *
 * Serves the immutable RFC 8785 (JCS) canonical evidence UTF-8 bytes for a
 * DOS Chain EAS product origin attestation (DOS/Rate#4358, DOS/Rate#4366).
 * - Accepts `0x<64-hex>` or `0x<64-hex>.json` UID parameter; returns 400 on
 *   invalid format.
 * - Accepts optional `?chain=mainnet|testnet` (or `7979`/`3939`) query
 *   parameter, defaulting to DOS Chain Mainnet (`7979`) and returning 400
 *   (`INVALID_CHAIN_PARAM`) on invalid or duplicate values.
 * - Reads `canonical_jcs_bytes` from `rate.product_attestations` filtered by
 *   `(chain_id, attestation_uid)` via the read-only anon client; gracefully
 *   returns 404 with short CDN cache if the table has not yet rolled out or
 *   no row exists.
 * - Fail-closed integrity verification: recomputes SHA-256 over the exact raw
 *   UTF-8 bytes and verifies it matches `evidence_bundle_hash` (returns 500 on
 *   any mismatch or corruption).
 * - Returns raw bytes verbatim without re-serialization, along with immutable
 *   CDN caching and `X-Content-SHA256`.
 */
export async function GET(
  request: NextRequest | Request,
  context: OriginEvidenceRouteContext
) {
  let rateLimitCheck: RateLimitCheckResult | null = null;
  try {
    rateLimitCheck = inspectRateLimiter.check(
      extractClientRateLimitKey(safeRequestHeaders(request))
    );
    if (!rateLimitCheck.allowed) {
      return inspectRateLimitResponse(PUBLIC_API_ERROR_HEADERS, rateLimitCheck);
    }

    const rawUid = await resolveUidParam(context);
    const normalizedUid = parseOriginEvidenceUidParam(rawUid);
    if (!normalizedUid) {
      return NextResponse.json(
        {
          ok: false,
          code: 'INVALID_ATTESTATION_UID',
          error:
            'Invalid attestation UID. Expected a 32-byte 0x-prefixed hex UID with optional .json suffix.',
        },
        {
          status: 400,
          headers: {
            ...PUBLIC_API_ERROR_HEADERS,
            ...buildRateLimitHeaders(rateLimitCheck),
          },
        }
      );
    }

    const chainId = resolveChainParam(request);
    if (chainId === null) {
      return NextResponse.json(
        {
          ok: false,
          code: 'INVALID_CHAIN_PARAM',
          error:
            'Invalid chain parameter. Expected mainnet, testnet, 7979, or 3939.',
        },
        {
          status: 400,
          headers: {
            ...PUBLIC_API_ERROR_HEADERS,
            ...buildRateLimitHeaders(rateLimitCheck),
          },
        }
      );
    }

    const client = getRateClient();
    const rawRes: unknown = await client
      .from('product_attestations')
      .select('attestation_uid, evidence_bundle_hash, canonical_jcs_bytes')
      .eq('chain_id', chainId)
      .eq('attestation_uid', normalizedUid)
      .maybeSingle();

    if (!isSafeEvidencePlainRecord(rawRes)) {
      log.error('origin-evidence query returned malformed response envelope', {
        chainId,
        attestationUid: normalizedUid,
      });
      return jsonApiError(
        500,
        'Failed to load attestation evidence',
        undefined,
        {
          ...PUBLIC_API_ERROR_HEADERS,
          ...buildRateLimitHeaders(rateLimitCheck),
        }
      );
    }

    const statusProp = tryReadEvidenceOwnProp(rawRes, 'status');
    const errorProp = tryReadEvidenceOwnProp(rawRes, 'error');
    const dataProp = tryReadEvidenceOwnProp(rawRes, 'data');

    if (
      !statusProp.ok ||
      !errorProp.ok ||
      !dataProp.ok ||
      (!dataProp.present && !errorProp.present)
    ) {
      log.error('origin-evidence query returned malformed response envelope', {
        chainId,
        attestationUid: normalizedUid,
      });
      return jsonApiError(
        500,
        'Failed to load attestation evidence',
        undefined,
        {
          ...PUBLIC_API_ERROR_HEADERS,
          ...buildRateLimitHeaders(rateLimitCheck),
        }
      );
    }

    const error = errorProp.present ? errorProp.value : undefined;
    const hasExplicitError = error !== null && error !== undefined;
    const rawStatus = statusProp.present ? statusProp.value : undefined;
    const parsedStatus = parseEvidenceQueryHttpStatus(rawStatus);

    if (
      !parsedStatus.ok ||
      (parsedStatus.status !== undefined && parsedStatus.status >= 500)
    ) {
      const loggedStatus = formatLoggedStatus(rawStatus, parsedStatus);
      log.error(
        'origin-evidence query failed with invalid or HTTP 5xx status',
        {
          chainId,
          attestationUid: normalizedUid,
          status: loggedStatus,
          ...(hasExplicitError ? { error: serializeError(error) } : {}),
        }
      );
      return jsonApiError(
        500,
        'Failed to load attestation evidence',
        safeIsError(error) ? error : undefined,
        {
          ...PUBLIC_API_ERROR_HEADERS,
          ...buildRateLimitHeaders(rateLimitCheck),
        }
      );
    }

    const status = parsedStatus.status;

    if (hasExplicitError) {
      if (isOriginSchemaMissingError(error, status)) {
        return buildNotFoundResponse(rateLimitCheck.limit);
      }
      log.error('origin-evidence query failed', {
        chainId,
        attestationUid: normalizedUid,
        status,
        error: serializeError(error),
      });
      return jsonApiError(
        500,
        'Failed to load attestation evidence',
        safeIsError(error) ? error : undefined,
        {
          ...PUBLIC_API_ERROR_HEADERS,
          ...buildRateLimitHeaders(rateLimitCheck),
        }
      );
    }

    if (isEvidenceErrorlessFailureStatus(status)) {
      log.error(
        'origin-evidence query returned error-less failure HTTP status',
        {
          chainId,
          attestationUid: normalizedUid,
          status,
        }
      );
      return jsonApiError(
        500,
        'Failed to load attestation evidence',
        undefined,
        {
          ...PUBLIC_API_ERROR_HEADERS,
          ...buildRateLimitHeaders(rateLimitCheck),
        }
      );
    }

    if (!dataProp.present || dataProp.value === undefined) {
      log.error(
        'origin-evidence query envelope missing or undefined data property',
        {
          chainId,
          attestationUid: normalizedUid,
          status,
        }
      );
      return jsonApiError(
        500,
        'Failed to load attestation evidence',
        undefined,
        {
          ...PUBLIC_API_ERROR_HEADERS,
          ...buildRateLimitHeaders(rateLimitCheck),
        }
      );
    }

    const data = dataProp.value;
    if (data === null) {
      return buildNotFoundResponse(rateLimitCheck.limit);
    }

    if (!isSafeEvidencePlainRecord(data)) {
      log.error('origin-evidence query returned malformed data payload', {
        chainId,
        attestationUid: normalizedUid,
        status,
      });
      return jsonApiError(
        500,
        'Failed to load attestation evidence',
        undefined,
        {
          ...PUBLIC_API_ERROR_HEADERS,
          ...buildRateLimitHeaders(rateLimitCheck),
        }
      );
    }

    const uidProp = tryReadEvidenceOwnProp(data, 'attestation_uid');
    const hashProp = tryReadEvidenceOwnProp(data, 'evidence_bundle_hash');
    const bytesProp = tryReadEvidenceOwnProp(data, 'canonical_jcs_bytes');
    if (!uidProp.ok || !hashProp.ok || !bytesProp.ok) {
      log.error('origin-evidence row properties unreadable', {
        chainId,
        attestationUid: normalizedUid,
      });
      return jsonApiError(
        500,
        'Failed to load attestation evidence',
        undefined,
        {
          ...PUBLIC_API_ERROR_HEADERS,
          ...buildRateLimitHeaders(rateLimitCheck),
        }
      );
    }

    const rowUid = uidProp.present ? normalizeStrictHex32(uidProp.value) : null;
    if (!rowUid || !hashesMatchConstantTime(rowUid, normalizedUid)) {
      log.error('origin-evidence row attestation_uid missing or mismatched', {
        chainId,
        attestationUid: normalizedUid,
        rowUid: rowUid ?? 'invalid',
      });
      return buildIntegrityMismatchResponse(rateLimitCheck);
    }

    const expectedHash = hashProp.present
      ? normalizeStrictHex32(hashProp.value)
      : null;
    const rawCanonicalJcs =
      bytesProp.present && typeof bytesProp.value === 'string'
        ? bytesProp.value
        : '';

    if (
      !expectedHash ||
      rawCanonicalJcs.length === 0 ||
      HAS_LONE_SURROGATE_RE.test(rawCanonicalJcs)
    ) {
      log.error(
        'origin-evidence row missing canonical bytes, hash, or contains invalid UTF-16 surrogates',
        {
          chainId,
          attestationUid: normalizedUid,
        }
      );
      return buildIntegrityMismatchResponse(rateLimitCheck);
    }

    const rawBytes = utf8Encoder.encode(rawCanonicalJcs);
    const actualHash = computeSha256Hex(rawBytes);

    if (!hashesMatchConstantTime(actualHash, expectedHash)) {
      log.error('origin-evidence SHA-256 integrity mismatch', {
        chainId,
        attestationUid: normalizedUid,
        expectedHash,
        actualHash,
      });
      return buildIntegrityMismatchResponse(rateLimitCheck);
    }

    return new NextResponse(rawBytes, {
      status: 200,
      headers: {
        ...EVIDENCE_CORS_HEADERS,
        ...buildPublicPolicyRateLimitHeaders(rateLimitCheck.limit, 60),
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': IMMUTABLE_CACHE_CONTROL,
        'X-Content-SHA256': actualHash,
        'X-Content-Type-Options': 'nosniff',
      },
    });
  } catch (error) {
    log.error('origin-evidence unexpected error', {
      error: serializeError(error),
    });
    return jsonApiError(
      500,
      'Failed to load attestation evidence',
      safeIsError(error) ? error : undefined,
      {
        ...PUBLIC_API_ERROR_HEADERS,
        ...(rateLimitCheck
          ? buildRateLimitHeaders(rateLimitCheck)
          : buildPublicPolicyRateLimitHeaders(30, 60)),
      }
    );
  }
}
