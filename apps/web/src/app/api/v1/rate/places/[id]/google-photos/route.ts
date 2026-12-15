import { NextResponse } from 'next/server';
import { handleGooglePhotosRequest } from '@/server/rate/place-google-photos-api';

// Opened by a user, never prerendered or cached: a Google `photoUri` is short lived.
export const dynamic = 'force-dynamic';

const NO_STORE_HEADERS: Record<string, string> = {
  'Cache-Control': 'private, no-store, max-age=0',
};

export async function GET(
  request: Request,
  context: { params: Promise<{ id: string }> }
) {
  let id: unknown;
  try {
    const resolved = await context?.params;
    id = resolved?.id;
  } catch {
    return NextResponse.json(
      { error: 'Not found' },
      { status: 404, headers: NO_STORE_HEADERS }
    );
  }
  if (typeof id !== 'string') {
    return NextResponse.json(
      { error: 'Not found' },
      { status: 404, headers: NO_STORE_HEADERS }
    );
  }
  try {
    return await handleGooglePhotosRequest(request, id);
  } catch {
    return NextResponse.json(
      { photos: [], mapsUri: null },
      { status: 200, headers: NO_STORE_HEADERS }
    );
  }
}
