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
import { isPlainRecord, safeIsArray, safeIsError } from '@/lib/client-guards';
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

function parseEvidenceQueryHttpStatus(raw: unknown): {
  readonly ok: boolean;
  readonly status: number | undefined;
} {
  if (raw === undefined) {
    return { ok: true, status: undefined };
  }
  if (typeof raw === 'number') {
    if (!Number.isInteger(raw) || raw < 100 || raw >= 600) {
      return { ok: false, status: undefined };
    }
    return { ok: true, status: raw };
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (/^\d{3}$/.test(trimmed)) {
      const parsed = Number(trimmed);
      if (parsed >= 100 && parsed < 600) {
        return { ok: true, status: parsed };
      }
    }
    return { ok: false, status: undefined };
  }
  return { ok: false, status: undefined };
}

function tryReadEvidenceOwnProp(
  obj: unknown,
  key: string
): { readonly ok: true; readonly value: unknown } | { readonly ok: false } {
  if (!obj || typeof obj !== 'object' || safeIsArray(obj)) {
    return { ok: false };
  }
  try {
    return {
      ok: true,
      value: Object.hasOwn(obj, key)
        ? (obj as Record<string, unknown>)[key]
        : undefined,
    };
  } catch {
    return { ok: false };
  }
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

    const statusProp = tryReadEvidenceOwnProp(rawRes, 'status');
    const errorProp = tryReadEvidenceOwnProp(rawRes, 'error');
    const dataProp = tryReadEvidenceOwnProp(rawRes, 'data');
    let hasData = false;
    let hasError = false;
    if (statusProp.ok && errorProp.ok && dataProp.ok) {
      try {
        hasData = Object.hasOwn(rawRes as object, 'data');
        hasError = Object.hasOwn(rawRes as object, 'error');
      } catch {
        hasData = false;
        hasError = false;
      }
    }

    if (
      !isPlainRecord(rawRes) ||
      !statusProp.ok ||
      !errorProp.ok ||
      !dataProp.ok ||
      (!hasData && !hasError)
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

    const error = errorProp.value;
    const hasExplicitError = error !== null && error !== undefined;
    const rawStatus = statusProp.value;
    const parsedStatus = parseEvidenceQueryHttpStatus(rawStatus);

    if (
      rawStatus === 0 ||
      !parsedStatus.ok ||
      (parsedStatus.status !== undefined && parsedStatus.status >= 500)
    ) {
      const loggedStatus =
        rawStatus === 0
          ? 0
          : parsedStatus.status !== undefined
            ? parsedStatus.status
            : typeof rawStatus === 'number' || typeof rawStatus === 'string'
              ? rawStatus
              : typeof rawStatus;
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

    if (status === 204 || (status !== undefined && status >= 400)) {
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

    if (!hasData) {
      log.error('origin-evidence query envelope missing data property', {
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

    const data = dataProp.value;
    if (data === null || data === undefined) {
      return buildNotFoundResponse(rateLimitCheck.limit);
    }

    if (!isPlainRecord(data)) {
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

    const hashProp = tryReadEvidenceOwnProp(data, 'evidence_bundle_hash');
    const bytesProp = tryReadEvidenceOwnProp(data, 'canonical_jcs_bytes');
    if (!hashProp.ok || !bytesProp.ok) {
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

    const expectedHash = normalizeHex32(hashProp.value);
    const rawCanonicalJcs =
      typeof bytesProp.value === 'string' ? bytesProp.value : '';

    if (!expectedHash || rawCanonicalJcs.length === 0) {
      log.error('origin-evidence row missing canonical bytes or hash', {
        chainId,
        attestationUid: normalizedUid,
      });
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

    const rawBytes = utf8Encoder.encode(rawCanonicalJcs);
    const actualHash = computeSha256Hex(rawBytes);

    if (!hashesMatchConstantTime(actualHash, expectedHash)) {
      log.error('origin-evidence SHA-256 integrity mismatch', {
        chainId,
        attestationUid: normalizedUid,
        expectedHash,
        actualHash,
      });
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
      error instanceof Error ? error : undefined,
      {
        ...PUBLIC_API_ERROR_HEADERS,
        ...(rateLimitCheck
          ? buildRateLimitHeaders(rateLimitCheck)
          : buildPublicPolicyRateLimitHeaders(30, 60)),
      }
    );
  }
}
