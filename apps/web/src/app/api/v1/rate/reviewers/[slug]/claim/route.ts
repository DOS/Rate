import { NextResponse } from 'next/server';
import {
  PUBLIC_API_CORS_HEADERS,
  payloadTooLargeResponse,
  readBoundedJsonBody,
} from '@/server/rate/api-handler';
import { authenticateRateRequest } from '@/server/rate/request-auth';
import {
  initiateExpertClaim,
  isValidReviewerSlug,
} from '@/server/rate/reviewer-profiles';

const MAX_CLAIM_BODY_BYTES = 8_192;

export function OPTIONS() {
  return new NextResponse(null, {
    status: 204,
    headers: PUBLIC_API_CORS_HEADERS,
  });
}

export async function POST(
  request: Request,
  context: { params: Promise<{ slug: string }> }
) {
  const auth = await authenticateRateRequest(
    request,
    'claim an expert profile',
    PUBLIC_API_CORS_HEADERS
  );
  if (!auth.ok) {
    return auth.response;
  }

  const { slug } = await context.params;
  if (!isValidReviewerSlug(slug)) {
    return NextResponse.json(
      {
        ok: false,
        code: 'INVALID_SLUG',
        error: 'Invalid reviewer profile slug',
      },
      { status: 400, headers: PUBLIC_API_CORS_HEADERS }
    );
  }

  const body = await readBoundedJsonBody(request, MAX_CLAIM_BODY_BYTES);
  if (body.tooLarge) {
    return payloadTooLargeResponse(PUBLIC_API_CORS_HEADERS);
  }

  const result = await initiateExpertClaim(auth, slug, body.value);
  return NextResponse.json(result, {
    status: result.status,
    headers: PUBLIC_API_CORS_HEADERS,
  });
}
