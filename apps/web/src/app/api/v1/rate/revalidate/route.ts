import { createHash, timingSafeEqual } from 'node:crypto';
import { revalidatePath, revalidateTag } from 'next/cache';
import { type NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import {
  isSafeRevalidationPath,
  resolveRevalidationTargets,
} from '@/server/rate';
import { createLogger } from '@/lib/logger';
import { routing } from '@/lib/navigation';
import {
  jsonApiError,
  payloadTooLargeResponse,
  readBoundedJsonBody,
} from '@/server/rate/api-handler';

const log = createLogger('api.revalidate');

const REVALIDATE_CORS_HEADERS: Record<string, string> = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Access-Control-Allow-Headers':
    'Content-Type, Authorization, X-Rate-Revalidate-Token',
  'Cache-Control': 'private, no-store',
};

const RevalidateRequestSchema = z
  .object({
    tags: z.array(z.string().trim().min(1).max(120)).max(30).optional(),
    slugs: z.array(z.string().trim().min(1).max(120)).max(30).optional(),
    categories: z.array(z.string().trim().min(1).max(60)).max(10).optional(),
    merchants: z.array(z.string().trim().min(1).max(120)).max(30).optional(),
    paths: z
      .array(
        z
          .string()
          .trim()
          .min(1)
          .max(200)
          .refine((p) => isSafeRevalidationPath(p), {
            message:
              'Path must start with a single / and contain no backslashes or control characters',
          })
      )
      .max(20)
      .optional(),
  })
  .strict();

const MAX_REVALIDATE_TOKEN_LENGTH = 512;

export function verifyRevalidateSecret(
  providedToken: string | null,
  expectedSecret: string | undefined
): boolean {
  if (
    typeof providedToken !== 'string' ||
    typeof expectedSecret !== 'string' ||
    !expectedSecret.trim()
  ) {
    return false;
  }
  const cleanProvided = providedToken.trim();
  const cleanExpected = expectedSecret.trim();
  if (
    !cleanProvided ||
    !cleanExpected ||
    cleanProvided.length > MAX_REVALIDATE_TOKEN_LENGTH ||
    cleanExpected.length > MAX_REVALIDATE_TOKEN_LENGTH ||
    /\s/.test(cleanProvided) ||
    /\s/.test(cleanExpected) ||
    /\p{Cc}/u.test(cleanProvided) ||
    /\p{Cc}/u.test(cleanExpected)
  ) {
    return false;
  }
  const digestA = createHash('sha256').update(cleanProvided).digest();
  const digestB = createHash('sha256').update(cleanExpected).digest();
  return timingSafeEqual(digestA, digestB);
}

export function extractProvidedToken(request: NextRequest): string | null {
  const headerToken = request.headers.get('x-rate-revalidate-token');
  if (headerToken && headerToken.trim()) {
    const trimmed = headerToken.trim();
    return trimmed.length <= MAX_REVALIDATE_TOKEN_LENGTH &&
      !/\s/.test(trimmed) &&
      !/\p{Cc}/u.test(trimmed)
      ? trimmed
      : null;
  }
  const authHeader = request.headers.get('authorization');
  if (authHeader && /^Bearer\s+/i.test(authHeader)) {
    const trimmed = authHeader.replace(/^Bearer\s+/i, '').trim();
    return trimmed.length > 0 &&
      trimmed.length <= MAX_REVALIDATE_TOKEN_LENGTH &&
      !/\s/.test(trimmed) &&
      !/\p{Cc}/u.test(trimmed)
      ? trimmed
      : null;
  }
  return null;
}

/**
 * The largest revalidation body read (DOS/Rate#1404). A batch filled to every
 * schema limit is about 16 KB of ASCII, and about 34 KB when a client escapes
 * non-ASCII paths as \u escapes, so the shared 32 KB write cap is too small.
 */
const REVALIDATE_MAX_BODY_BYTES = 65_536;

export async function OPTIONS() {
  return new NextResponse(null, {
    status: 204,
    headers: REVALIDATE_CORS_HEADERS,
  });
}

export async function POST(request: NextRequest) {
  // Its own secret only: falling back to another job's secret (e.g.
  // CRON_SECRET) would let whoever holds that one purge the cache.
  const expectedSecret = process.env.RATE_REVALIDATE_SECRET;
  if (!expectedSecret?.trim()) {
    // Fail closed, but say so: a 401 here reads as "caller has the wrong
    // token" and hides that the deployment has no secret at all.
    log.error('RATE_REVALIDATE_SECRET is not set; revalidation is disabled');
    return jsonApiError(
      503,
      'Revalidation is not configured',
      undefined,
      REVALIDATE_CORS_HEADERS
    );
  }
  const providedToken = extractProvidedToken(request);

  if (!verifyRevalidateSecret(providedToken, expectedSecret)) {
    return jsonApiError(
      401,
      'Unauthorized revalidation token',
      undefined,
      REVALIDATE_CORS_HEADERS
    );
  }

  // Capped like every other JSON write, even behind the secret
  // (DOS/Rate#1404), with room for the largest batch the schema allows.
  const bodyRead = await readBoundedJsonBody(
    request,
    REVALIDATE_MAX_BODY_BYTES
  );
  if (bodyRead.tooLarge) {
    return payloadTooLargeResponse(REVALIDATE_CORS_HEADERS);
  }
  const rawBody: unknown = bodyRead.value;
  if (rawBody === null) {
    return jsonApiError(
      400,
      'Invalid JSON request body',
      undefined,
      REVALIDATE_CORS_HEADERS
    );
  }

  const parsed = RevalidateRequestSchema.safeParse(rawBody);
  if (!parsed.success) {
    return jsonApiError(
      400,
      'Invalid revalidation payload: check tags, slugs, categories, merchants, or paths',
      undefined,
      REVALIDATE_CORS_HEADERS
    );
  }

  const { tags: revalidatedTags, paths: revalidatedPaths } =
    resolveRevalidationTargets(parsed.data);

  if (revalidatedTags.length === 0 && revalidatedPaths.length === 0) {
    return jsonApiError(
      400,
      'At least one tag, slug, category, merchant, or path is required',
      undefined,
      REVALIDATE_CORS_HEADERS
    );
  }

  for (const tag of revalidatedTags) {
    try {
      revalidateTag(tag, 'max');
    } catch {
      // Outside Next.js static generation runtime (e.g., standalone unit test runner)
    }
  }

  // Public URLs carry no locale prefix, but pages are cached under the
  // rewritten /<locale>/... path, so each locale's entry is revalidated too
  // (DOS/Rate#491).
  for (const p of revalidatedPaths) {
    const localized = routing.locales.map(
      (locale) => `/${locale}${p === '/' ? '' : p}`
    );
    for (const target of [p, ...localized]) {
      try {
        revalidatePath(target);
      } catch {
        // Outside Next.js static generation runtime (e.g., standalone unit test runner)
      }
    }
  }

  return NextResponse.json(
    {
      ok: true,
      data: {
        revalidated: true,
        tags: revalidatedTags,
        paths: revalidatedPaths,
        revalidatedAt: new Date().toISOString(),
      },
    },
    {
      status: 200,
      headers: REVALIDATE_CORS_HEADERS,
    }
  );
}
