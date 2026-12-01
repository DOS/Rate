import { NextRequest, NextResponse } from 'next/server';
import { PUBLIC_API_CORS_HEADERS } from '@/server/rate/api-handler';
import { handleChainBranchesGet } from '@/server/rate/chain-branches-api';

type RouteContext = {
  params: Promise<{ slug: string }>;
};

export async function OPTIONS() {
  return new NextResponse(null, {
    status: 204,
    headers: PUBLIC_API_CORS_HEADERS,
  });
}

/**
 * GET /api/v1/rate/chains/[slug]/branches?province=&district=&sort=&limit=&offset=
 * Returns paginated, province/district-filterable published Place branches for a Chain Brand Item.
 */
export async function GET(request: NextRequest, context: RouteContext) {
  return handleChainBranchesGet(request, context);
}
