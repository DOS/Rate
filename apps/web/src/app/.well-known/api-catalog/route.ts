import { NextResponse } from 'next/server';
import {
  MCP_DISCOVERY_CORS_HEADERS,
  buildRateApiCatalogLinkset,
} from '@/server/rate/mcp';

export const dynamic = 'force-static';

export async function GET() {
  return NextResponse.json(buildRateApiCatalogLinkset(), {
    status: 200,
    headers: {
      ...MCP_DISCOVERY_CORS_HEADERS,
      'Content-Type': 'application/linkset+json; charset=utf-8',
      'Cache-Control': 'public, s-maxage=3600, stale-while-revalidate=86400',
    },
  });
}
