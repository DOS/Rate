import { handleGooglePhotosRequest } from '@/server/rate/place-google-photos-api';

// Opened by a user, never prerendered or cached: a Google `photoUri` is short lived.
export const dynamic = 'force-dynamic';

export async function GET(
  request: Request,
  { params }: { params: Promise<{ masterId: string }> }
) {
  const { masterId } = await params;
  return handleGooglePhotosRequest(request, masterId);
}
