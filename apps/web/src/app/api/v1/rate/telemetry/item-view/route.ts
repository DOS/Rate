import { NextResponse, type NextRequest } from 'next/server';
import {
  handleItemViewTelemetryOptions,
  handleItemViewTelemetryPost,
} from '@/server/rate/item-view-telemetry';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

const FALLBACK_NO_STORE_HEADERS = {
  'Cache-Control': 'no-store',
  Vary: 'Origin, Sec-Fetch-Site',
  'X-Content-Type-Options': 'nosniff',
};

export async function OPTIONS(request?: NextRequest) {
  return handleItemViewTelemetryOptions(request);
}

/**
 * POST /api/v1/rate/telemetry/item-view
 * Records an anonymous, bot-filtered, per-network deduplicated daily view
 * increment for a published item and its canonical category via
 * `rate.record_item_view`. Restricted to same-origin browser beacons.
 */
export async function POST(request: NextRequest) {
  try {
    return await handleItemViewTelemetryPost(request);
  } catch {
    return NextResponse.json(
      {
        ok: false,
        error: 'Internal error while recording item view.',
        code: 'INTERNAL_ERROR',
      },
      { status: 500, headers: FALLBACK_NO_STORE_HEADERS }
    );
  }
}
