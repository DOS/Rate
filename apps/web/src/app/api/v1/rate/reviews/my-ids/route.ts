import { NextResponse } from 'next/server';
import {
  PUBLIC_API_CORS_HEADERS,
  payloadTooLargeResponse,
  readBoundedJsonBody,
} from '@/server/rate/api-handler';
import {
  authenticateRateRequest,
  isMissingRpcError,
  mapRpcRejection,
  type RpcRejection,
} from '@/server/rate/request-auth';
import { createLogger, serializeError } from '@/lib/logger';
import {
  MY_REVIEW_IDS_MAX_IDS,
  parseReviewIds,
} from '@/lib/review-value-display';

const log = createLogger('api.reviews.my-ids');

// Ownership answers belong to the signed-in caller only: never cached or shared.
const MY_IDS_HEADERS: Record<string, string> = {
  ...PUBLIC_API_CORS_HEADERS,
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Cache-Control': 'private, no-store',
};

const MY_IDS_REJECTIONS: Record<string, RpcRejection> = {
  '42501': {
    status: 403,
    code: 'FORBIDDEN',
    error: 'Bạn cần đăng nhập bằng tài khoản thật để kiểm tra quyền đánh giá.',
  },
  '22023': {
    status: 400,
    code: 'INVALID_IDS',
    error: 'Provide ids: up to 200 review uuids',
  },
};

export async function OPTIONS() {
  return new NextResponse(null, { status: 204, headers: MY_IDS_HEADERS });
}

function fail(status: number, code: string, error: string) {
  return NextResponse.json(
    { ok: false, error, code },
    { status, headers: MY_IDS_HEADERS }
  );
}

/**
 * POST { ids: uuid[] }: returns the subset of `ids` authored by the signed-in
 * user (`origin = 'community'`) via `rate.my_review_ids` using the caller's JWT.
 * Never exposes other users' identities or unowned review IDs.
 */
export async function POST(request: Request) {
  try {
    const body = await readBoundedJsonBody(request, 16 * 1024);
    if (body.tooLarge) return payloadTooLargeResponse(MY_IDS_HEADERS);
    const ids = parseReviewIds(
      body.value && typeof body.value === 'object' && !Array.isArray(body.value)
        ? (body.value as { ids?: unknown }).ids
        : undefined,
      MY_REVIEW_IDS_MAX_IDS
    );
    if (!ids) {
      return fail(400, 'INVALID_IDS', 'Provide ids: up to 200 review uuids');
    }

    const auth = await authenticateRateRequest(
      request,
      'check your review ownership',
      MY_IDS_HEADERS
    );
    if (!auth.ok) return auth.response;

    if (ids.length === 0) {
      return NextResponse.json(
        { ok: true, ids: [] },
        { headers: MY_IDS_HEADERS }
      );
    }

    const { data, error } = await auth.rateClient.rpc('my_review_ids', {
      p_review_ids: ids,
    });
    if (error) {
      if (isMissingRpcError(error)) {
        return fail(
          503,
          'REVIEW_OWNERSHIP_UNAVAILABLE',
          'Review ownership check unavailable'
        );
      }
      const rejection = mapRpcRejection(error, MY_IDS_REJECTIONS);
      if (rejection) {
        return fail(rejection.status, rejection.code, rejection.error);
      }
      log.error('my_review_ids failed', { error: serializeError(error) });
      return fail(502, 'READ_FAILED', 'Could not verify review ownership');
    }

    const asked = new Set(ids);
    const ownedSet = new Set<string>();
    for (const row of Array.isArray(data) ? data : []) {
      const id =
        typeof row?.review_id === 'string' ? row.review_id.toLowerCase() : '';
      if (id && asked.has(id)) {
        ownedSet.add(id);
      }
    }
    return NextResponse.json(
      { ok: true, ids: [...ownedSet] },
      { headers: MY_IDS_HEADERS }
    );
  } catch (error) {
    log.error('POST failed', { error: serializeError(error) });
    return fail(500, 'INTERNAL_ERROR', 'Could not verify review ownership');
  }
}
