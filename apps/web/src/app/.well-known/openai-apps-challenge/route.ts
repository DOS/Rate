import { NextResponse } from 'next/server';

export const dynamic = 'force-dynamic';

const MAX_CHALLENGE_TOKEN_LENGTH = 512;
const DISALLOWED_TOKEN_CHAR_RE = /[\s\p{Cc}\p{Cf}\uFFFD]/u;
const HAS_LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

function getConfiguredChallengeToken(): string | null {
  const raw = process.env.OPENAI_APPS_CHALLENGE_TOKEN;
  if (
    typeof raw !== 'string' ||
    raw.length === 0 ||
    raw.length > MAX_CHALLENGE_TOKEN_LENGTH
  ) {
    return null;
  }
  if (
    raw.trim() !== raw ||
    DISALLOWED_TOKEN_CHAR_RE.test(raw) ||
    HAS_LONE_SURROGATE_RE.test(raw)
  ) {
    return null;
  }
  return raw;
}

function buildChallengeResponse(headOnly: boolean): NextResponse {
  const token = getConfiguredChallengeToken();
  if (!token) {
    return new NextResponse(headOnly ? null : 'Not Found', {
      status: 404,
      headers: {
        'Content-Type': 'text/plain; charset=utf-8',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
      },
    });
  }

  return new NextResponse(headOnly ? null : token, {
    status: 200,
    headers: {
      'Content-Type': 'text/plain; charset=utf-8',
      'Cache-Control': 'public, max-age=300',
      'X-Content-Type-Options': 'nosniff',
    },
  });
}

/**
 * OpenAI ChatGPT Directory domain verification challenge endpoint (DOS/Rate#4571).
 * Served at `/.well-known/openai-apps-challenge` on both `https://mcp.rate.vn` and
 * `https://rate.vn`. Fails closed with HTTP 404 when `OPENAI_APPS_CHALLENGE_TOKEN`
 * is unset or malformed so no secrets or arbitrary responses leak.
 */
export async function GET(): Promise<NextResponse> {
  return buildChallengeResponse(false);
}

export async function HEAD(): Promise<NextResponse> {
  return buildChallengeResponse(true);
}
