import { NextResponse } from 'next/server';
import { checkDatabase, type CheckStatus } from '@/server/health';
import { sanitizeLoneSurrogates, setOwnProperty } from '@/lib/client-guards';

export const dynamic = 'force-dynamic';

const VALID_COMMIT_SHA_RE = /^[0-9a-fA-F]{7,64}$/;
const CTRL_OR_REPLACEMENT_GLOBAL_RE = /[\p{Cc}\uFFFD]+/gu;

function safeReadCommitSha(): string | null {
  try {
    if (typeof process === 'undefined' || !process.env) return null;
    const gitCommit = Object.prototype.hasOwnProperty.call(
      process.env,
      'VERCEL_GIT_COMMIT_SHA'
    )
      ? process.env.VERCEL_GIT_COMMIT_SHA
      : undefined;
    // Git deployments report the commit at run time. For a prebuilt deployment
    // that variable is unset or empty, and the commit is inlined at build time
    // instead (next.config.mjs, DOS/Rate#4141).
    const raw = gitCommit || process.env.RATE_BUILD_COMMIT_SHA;
    if (typeof raw !== 'string') return null;
    const cleaned = sanitizeLoneSurrogates(raw)
      .replace(CTRL_OR_REPLACEMENT_GLOBAL_RE, '')
      .trim();
    if (!VALID_COMMIT_SHA_RE.test(cleaned)) return null;
    return cleaned;
  } catch {
    return null;
  }
}

function safeIsoTimestamp(): string {
  try {
    const iso = new Date().toISOString();
    return typeof iso === 'string' && iso.length > 0
      ? iso
      : '1970-01-01T00:00:00.000Z';
  } catch {
    return '1970-01-01T00:00:00.000Z';
  }
}

async function safeCheckDatabase(): Promise<CheckStatus> {
  try {
    const status = await checkDatabase();
    return status === 'ok' ? 'ok' : 'error';
  } catch {
    return 'error';
  }
}

function buildHealthResponse(database: CheckStatus): NextResponse {
  const healthy = database === 'ok';

  const checks: Record<string, unknown> = {};
  setOwnProperty(checks, 'database', database);

  const payload: Record<string, unknown> = {};
  setOwnProperty(payload, 'status', healthy ? 'ok' : 'degraded');
  setOwnProperty(payload, 'service', 'rate-web');
  setOwnProperty(payload, 'version', '2.0.0');
  setOwnProperty(payload, 'timestamp', safeIsoTimestamp());
  // The Git commit this deployment was built from, so a release check can
  // compare it with main (scripts/ops/verify-live.mjs). Null off Vercel.
  setOwnProperty(payload, 'commit', safeReadCommitSha());
  setOwnProperty(payload, 'checks', checks);

  const headers: Record<string, string> = {};
  setOwnProperty(headers, 'Cache-Control', 'no-store, max-age=0');
  setOwnProperty(headers, 'X-Content-Type-Options', 'nosniff');

  return NextResponse.json(payload, {
    status: healthy ? 200 : 503,
    headers,
  });
}

// 503 when the app cannot read its database, so an uptime monitor sees an
// outage that only uncached pages would otherwise show (DOS/Rate#829).
export async function GET() {
  try {
    const database = await safeCheckDatabase();
    return buildHealthResponse(database);
  } catch {
    return buildHealthResponse('error');
  }
}
