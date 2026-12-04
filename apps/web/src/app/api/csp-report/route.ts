import { NextResponse } from 'next/server';
import { CSP_INLINE_POLICY_TAG } from '@/lib/csp';
import { createLogger } from '@/lib/logger';

const log = createLogger('csp');

// A legacy report is a few hundred bytes and a Reporting API batch holds a few dozen: anything
// larger is not a report.
const MAX_REPORT_BYTES = 16 * 1024;
// Entries read from one batch; the rest of a batch is dropped (DOS/Rate#2239).
const MAX_BATCH_ENTRIES = 20;
// The body types a browser sends a violation report as; any other type is not one, and the
// endpoint answers before it reads the body. No type at all is read as before.
const REPORT_CONTENT_TYPES = [
  'application/csp-report',
  'application/reports+json',
  'application/json',
];
// One log line per distinct violation per window and instance, at most this many
// distinct ones: an endpoint anyone can post to must not flood the logs.
const DEDUPE_WINDOW_MS = 10 * 60 * 1000;
const MAX_DISTINCT = 200;
const seen = new Map<string, number>();

/** The path of a URL, or the scheme/keyword a CSP report gives ("inline", "eval"). */
function shortUrl(value: unknown): string | undefined {
  if (typeof value !== 'string' || !value) return undefined;
  try {
    const url = new URL(value);
    return `${url.origin}${url.pathname}`.slice(0, 200);
  } catch {
    return value.slice(0, 40);
  }
}

/** The body as text, or null once it passes `limit` bytes (stops reading there). */
async function readCapped(
  request: Request,
  limit: number
): Promise<string | null> {
  const declared = Number(request.headers.get('content-length') ?? 0);
  if (declared > limit) return null;
  if (!request.body) return '';
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > limit) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  const all = new Uint8Array(size);
  let at = 0;
  for (const c of chunks) {
    all.set(c, at);
    at += c.byteLength;
  }
  return new TextDecoder().decode(all);
}

/** True the first time a key is seen in the window, while the table has room. */
function firstInWindow(key: string, now: number): boolean {
  const last = seen.get(key);
  if (last !== undefined && now - last < DEDUPE_WINDOW_MS) return false;
  if (last === undefined && seen.size >= MAX_DISTINCT) {
    for (const [k, t] of seen) {
      if (now - t >= DEDUPE_WINDOW_MS) seen.delete(k);
    }
    if (seen.size >= MAX_DISTINCT) return false;
  }
  seen.set(key, now);
  return true;
}

/** One violation report in the shape both wire formats are read into. */
interface Violation {
  directive: string;
  page: string | undefined;
  blocked: string | undefined;
  source: string | undefined;
  line: number | undefined;
}

function textOf(value: unknown, max: number): string {
  return typeof value === 'string' ? value.slice(0, max) : '';
}

/** A legacy `report-uri` body: `{ "csp-report": { "document-uri": ... } }`. */
function fromLegacy(report: Record<string, unknown>): Violation {
  return {
    directive: String(
      report['effective-directive'] ?? report['violated-directive'] ?? ''
    ).slice(0, 60),
    page: shortUrl(report['document-uri']),
    blocked: shortUrl(report['blocked-uri']),
    source: shortUrl(report['source-file']),
    line: Number(report['line-number']) || undefined,
  };
}

/** A Reporting API entry: `{ type: "csp-violation", body: { documentURL, ... } }`. */
function fromReportingApi(body: Record<string, unknown>): Violation {
  return {
    directive: (
      textOf(body['effectiveDirective'], 60) ||
      textOf(body['violatedDirective'], 60)
    ).slice(0, 60),
    page: shortUrl(body['documentURL']),
    blocked: shortUrl(body['blockedURL']),
    source: shortUrl(body['sourceFile']),
    line: Number(body['lineNumber']) || undefined,
  };
}

/** The violations a body holds, in either wire format, at most `MAX_BATCH_ENTRIES`. */
function violationsOf(parsed: unknown): Violation[] {
  if (Array.isArray(parsed)) {
    const out: Violation[] = [];
    for (const entry of parsed.slice(0, MAX_BATCH_ENTRIES)) {
      if (!entry || typeof entry !== 'object') continue;
      const { type, body } = entry as { type?: unknown; body?: unknown };
      if (type !== 'csp-violation' || !body || typeof body !== 'object')
        continue;
      out.push(fromReportingApi(body as Record<string, unknown>));
    }
    return out;
  }
  const report = (parsed as { 'csp-report'?: unknown } | null)?.['csp-report'];
  return report && typeof report === 'object'
    ? [fromLegacy(report as Record<string, unknown>)]
    : [];
}

/** True for a body type a browser reports violations with, or none at all. */
function isReportContentType(header: string | null): boolean {
  if (!header) return true;
  const type = header.split(';')[0]!.trim().toLowerCase();
  return REPORT_CONTENT_TYPES.includes(type);
}

const NO_STORE_HEADERS: Record<string, string> = {
  'Cache-Control': 'no-store',
};

function noContentResponse(): NextResponse {
  return new NextResponse(null, { status: 204, headers: NO_STORE_HEADERS });
}

/**
 * POST /api/csp-report: violation reports of the report-only Content Security
 * Policy (DOS/Rate#1311). It reads the legacy `report-uri` body and the batched
 * Reporting API body (`report-to`, DOS/Rate#2239). A report needs a directive and a page on
 * this site's origin; each distinct one is logged once per window, without query strings, so
 * the report window can be read from the logs before the policy is enforced. A body of
 * another type, one over the size cap and everything else that is not a report answers 204
 * before any parsing. Always 204.
 */
export async function POST(request: Request) {
  try {
    if (!isReportContentType(request.headers.get('content-type'))) {
      return noContentResponse();
    }
    const text = await readCapped(request, MAX_REPORT_BYTES);
    if (!text) return noContentResponse();
    const violations = violationsOf(JSON.parse(text));
    if (violations.length === 0) return noContentResponse();
    const url = new URL(request.url);
    const origin = url.origin;
    // Which report-only policy sent it: the measured inline-script one tags its
    // report endpoint; any other value, or none, is the strict nonce policy (DOS/Rate#1323).
    const policy =
      url.searchParams.get('policy') === CSP_INLINE_POLICY_TAG
        ? CSP_INLINE_POLICY_TAG
        : 'strict';
    const now = Date.now();
    for (const { directive, page, blocked, source, line } of violations) {
      if (!/^[a-z-]+$/.test(directive) || !page?.startsWith(`${origin}/`)) {
        continue;
      }
      if (
        firstInWindow(
          `${policy}|${directive}|${blocked}|${page}|${source}`,
          now
        )
      ) {
        log.warn('csp violation', {
          policy,
          directive,
          blocked,
          page,
          source,
          line,
        });
      }
    }
  } catch {
    // Not a report: nothing to log.
  }
  return noContentResponse();
}
