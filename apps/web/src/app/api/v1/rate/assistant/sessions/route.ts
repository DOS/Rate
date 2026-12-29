import { NextResponse, type NextRequest } from 'next/server';
import {
  handleAssistantCreateSession,
  handleAssistantListEvents,
  handleAssistantOptions,
} from '@/server/rate/assistant-dosclaw';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

const PRIVATE_NO_STORE_HEADERS = {
  'Cache-Control': 'private, no-store',
  Vary: 'Origin, Cookie, Authorization',
  'X-Content-Type-Options': 'nosniff',
};

export async function OPTIONS(request: NextRequest) {
  return handleAssistantOptions(request, 'GET, POST, OPTIONS');
}

export async function GET(request: NextRequest) {
  try {
    return await handleAssistantListEvents(request);
  } catch {
    return NextResponse.json(
      {
        ok: false,
        error: {
          code: 'INTERNAL_ERROR',
          message: 'Unexpected assistant error.',
        },
      },
      { status: 500, headers: PRIVATE_NO_STORE_HEADERS }
    );
  }
}

export async function POST(request: NextRequest) {
  try {
    return await handleAssistantCreateSession(request);
  } catch {
    return NextResponse.json(
      {
        ok: false,
        error: {
          code: 'INTERNAL_ERROR',
          message: 'Unexpected assistant error.',
        },
      },
      { status: 500, headers: PRIVATE_NO_STORE_HEADERS }
    );
  }
}
