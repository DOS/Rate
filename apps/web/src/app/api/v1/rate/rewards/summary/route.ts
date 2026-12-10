import { NextRequest, NextResponse } from 'next/server';
import { parseCookieHeader } from '@supabase/ssr';
import { createClient } from '@supabase/supabase-js';
import type { Database } from '@repo/shared-data';
import { PUBLIC_API_CORS_HEADERS } from '@/server/rate/api-handler';
import {
  readBearerToken,
  readCookieAccessToken,
} from '@/server/rate/request-auth';
import {
  getRewardsHubSummary,
  type RewardsSchemaReader,
} from '@/server/rate/rewards-hub';
import { hasSupabaseAuthCookie } from '@/lib/supabase/cookies';

interface OptionalAuthResult {
  readonly userId: string | null;
  readonly rateClient: RewardsSchemaReader | null;
  readonly hadAuthAttempt: boolean;
}

async function resolveOptionalAuth(
  request: NextRequest
): Promise<OptionalAuthResult> {
  const bearer = readBearerToken(request);
  const rawCookie = request.headers.get('cookie') ?? '';
  let cookies: Array<{ name: string; value: string }> = [];
  if (rawCookie) {
    try {
      cookies = parseCookieHeader(rawCookie).filter(
        (c): c is { name: string; value: string } =>
          typeof c.name === 'string' && typeof c.value === 'string'
      );
    } catch {
      cookies = [];
    }
  }
  const hasCookie = hasSupabaseAuthCookie(cookies);
  const hadAuthAttempt = Boolean(bearer || hasCookie);

  if (!hadAuthAttempt) {
    return { userId: null, rateClient: null, hadAuthAttempt: false };
  }

  const supabaseUrl = (
    process.env.NEXT_PUBLIC_SUPABASE_URL ||
    process.env.SUPABASE_URL ||
    ''
  ).trim();
  const anonKey = (
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ||
    process.env.SUPABASE_ANON_KEY ||
    ''
  ).trim();

  if (!supabaseUrl || !anonKey) {
    return { userId: null, rateClient: null, hadAuthAttempt: true };
  }

  const accessToken = bearer || (await readCookieAccessToken(cookies)) || '';
  if (!accessToken) {
    return { userId: null, rateClient: null, hadAuthAttempt: true };
  }

  try {
    const client = createClient<Database>(supabaseUrl, anonKey, {
      auth: { persistSession: false, autoRefreshToken: false },
      global: { headers: { Authorization: `Bearer ${accessToken}` } },
    });
    const { data, error } = await client.auth.getUser(accessToken);
    if (error || !data?.user?.id) {
      return { userId: null, rateClient: null, hadAuthAttempt: true };
    }
    const serviceRoleKey = (process.env.SUPABASE_SERVICE_ROLE_KEY || '').trim();
    const rateSourceClient = serviceRoleKey
      ? createClient<Database>(supabaseUrl, serviceRoleKey, {
          auth: { persistSession: false, autoRefreshToken: false },
        })
      : client;
    return {
      userId: data.user.id,
      rateClient: rateSourceClient.schema(
        'rate'
      ) as unknown as RewardsSchemaReader,
      hadAuthAttempt: true,
    };
  } catch {
    return { userId: null, rateClient: null, hadAuthAttempt: true };
  }
}

const PRIVATE_NO_STORE_HEADERS: Readonly<Record<string, string>> = {
  'Cache-Control': 'private, no-store',
  Vary: 'Cookie, Authorization',
};

export async function GET(request: NextRequest) {
  try {
    const auth = await resolveOptionalAuth(request);
    const summary = await getRewardsHubSummary({
      userId: auth.userId,
      rateClient: auth.rateClient,
    });

    return NextResponse.json(summary, {
      status: 200,
      headers: {
        ...PUBLIC_API_CORS_HEADERS,
        ...PRIVATE_NO_STORE_HEADERS,
      },
    });
  } catch {
    const fallback = await getRewardsHubSummary({
      userId: null,
      rateClient: null,
      publicClient: null,
    });
    return NextResponse.json(fallback, {
      status: 200,
      headers: {
        ...PUBLIC_API_CORS_HEADERS,
        ...PRIVATE_NO_STORE_HEADERS,
      },
    });
  }
}
