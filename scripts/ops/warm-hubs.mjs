#!/usr/bin/env node
// Warms the core Rate hub pages in both locales (vi, en) right after a
// Production deploy so the first visitor does not pay the cold ISR render
// (DOS/Rate#7032). Run automatically by the separate cancellable workflow
// .github/workflows/warm-prod-hubs.yml (DOS/Rate#7083).
//
//   node scripts/ops/warm-hubs.mjs [--base-url https://rate.vn]
//     [--expect-commit <sha>] [--wait-commit 120]
//     [--concurrency 2] [--timeout 30]
//
// Safety:
// - Read-only plain GET requests only to the exact --base-url origin
//   (https://rate.vn by default; local http allowed for tests).
// - Only warms the fixed hub list ['/', '/leaderboard', '/deals', '/merchants']
//   across ['vi', 'en'] using Cookie: NEXT_LOCALE=<locale>.
// - Redirects are never followed (redirect: 'manual'), credentials are omitted,
//   at most 2 concurrent requests, 30 s default timeout, one retry on timeout,
//   network error or 5xx.
// - When --expect-commit is provided, waits up to --wait-commit seconds for
//   GET /api/health to report that exact commit SHA before warming so requests
//   hit the new deployment rather than the old one.
//
// Exit codes:
// - 0 when all hub/locale requests succeed (including a cold first 5xx/timeout
//   that succeeds on retry).
// - 1 when waiting for --expect-commit times out or any hub/locale request
//   still fails after its retry (or returns a 4xx). The CI job runs with
//   continue-on-error: true so a transient warm hiccup never marks a succeeded
//   Production deploy as failed.
// - 2 on invalid CLI arguments.

import { parseArgs } from 'node:util';
import { fail, isMain, sleep } from './lib.mjs';
import { isJsonContentType, parseHealthPayload } from './verify-live.mjs';
import {
  mapPool,
  normalizeTimeoutMs,
  parseBaseUrl,
  parseBoundedInt,
  retryable,
  summarize,
} from './warm-sitemap.mjs';

export const DEFAULT_BASE_URL = 'https://rate.vn';
export const DEFAULT_HUB_PATHS = Object.freeze([
  '/',
  '/leaderboard',
  '/deals',
  '/merchants',
]);
export const DEFAULT_LOCALES = Object.freeze(['vi', 'en']);
export const MAX_CONCURRENCY = 2;
export const DEFAULT_CONCURRENCY = 2;
export const DEFAULT_TIMEOUT_S = 30;
export const MAX_TIMEOUT_S = 120;
export const DEFAULT_WAIT_COMMIT_S = 120;
export const MAX_WAIT_COMMIT_S = 600;
export const DEFAULT_POLL_MS = 5_000;

const ALLOWED_LOCALES = new Set(DEFAULT_LOCALES);
const ALLOWED_PATH_SET = new Set(DEFAULT_HUB_PATHS);
const COMMIT_SHA_RE = /^[0-9a-fA-F]{7,64}$/;
const CONTROL_CHAR_RE = /[\u0000-\u001F\u007F-\u009F]/;
const CONTROL_CHAR_GLOBAL_RE = /[\u0000-\u001F\u007F-\u009F]/g;
const MAX_HEADER_CHARS = 200;
const USER_AGENT = 'rate-warm-hubs (+https://github.com/DOS/Rate)';

function stripLoneSurrogates(str) {
  let out = '';
  for (let i = 0; i < str.length; i += 1) {
    const code = str.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < str.length ? str.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        out += str[i] + str[i + 1];
        i += 1;
      }
    } else if (code < 0xdc00 || code > 0xdfff) {
      out += str[i];
    }
  }
  return out;
}

function sanitizeText(value, maxLen = MAX_HEADER_CHARS) {
  if (typeof value !== 'string') return '';
  return stripLoneSurrogates(value)
    .replace(CONTROL_CHAR_GLOBAL_RE, '')
    .slice(0, maxLen);
}

/** Validates --base-url as an origin (no path beyond '/', no query or hash). */
export function parseOrigin(raw) {
  const base = parseBaseUrl(raw);
  if (!base) return null;
  if (base.pathname !== '/' || base.search || base.hash) return null;
  return base;
}

/** Validates a Git commit SHA (7 to 64 hex characters) and lowercases it. */
export function parseCommitSha(raw) {
  if (typeof raw !== 'string' || !COMMIT_SHA_RE.test(raw)) return null;
  return raw.toLowerCase();
}

/** Bounds hub warm concurrency to [1, MAX_CONCURRENCY]. */
export function normalizeHubConcurrency(raw, fallback = DEFAULT_CONCURRENCY) {
  if (
    typeof raw !== 'number' ||
    !Number.isFinite(raw) ||
    Object.is(raw, -0) ||
    raw < 1
  ) {
    return fallback;
  }
  return Math.min(Math.floor(raw), MAX_CONCURRENCY);
}

/**
 * Builds the ordered list of hub warm targets across locales.
 * Iterates locales in the outer loop so `vi` warms shared Data Cache reads
 * before `en` hits the same routes.
 */
export function buildTargets(
  baseOrigin,
  paths = DEFAULT_HUB_PATHS,
  locales = DEFAULT_LOCALES
) {
  const base = parseOrigin(baseOrigin);
  if (!base) return [];
  const targets = [];
  for (const locale of locales) {
    if (typeof locale !== 'string' || !ALLOWED_LOCALES.has(locale)) continue;
    for (const path of paths) {
      if (
        typeof path !== 'string' ||
        !ALLOWED_PATH_SET.has(path) ||
        CONTROL_CHAR_RE.test(path)
      ) {
        continue;
      }
      const parsed = new URL(path, base.origin);
      if (parsed.origin !== base.origin || parsed.search || parsed.hash) {
        continue;
      }
      targets.push({ path, locale, url: parsed.href });
    }
  }
  return targets;
}

function readSafeHeader(res, name) {
  try {
    const val = res?.headers?.get?.(name);
    return typeof val === 'string' ? sanitizeText(val) : null;
  } catch {
    return null;
  }
}

/**
 * Polls `${baseOrigin}/api/health` until it responds 200 with a JSON payload
 * whose `commit` matches `expectedCommit` (case-insensitive exact match).
 */
export async function waitForCommit(baseOrigin, expectedCommit, opts = {}) {
  const base = parseOrigin(baseOrigin);
  const expected = parseCommitSha(expectedCommit);
  if (!base) {
    return { ok: false, attempts: 0, elapsedMs: 0, error: 'invalid base origin' };
  }
  if (!expected) {
    return { ok: false, attempts: 0, elapsedMs: 0, error: 'invalid expected commit SHA' };
  }

  const fetchImpl = typeof opts.fetchImpl === 'function' ? opts.fetchImpl : fetch;
  const sleepFn = typeof opts.sleepFn === 'function' ? opts.sleepFn : sleep;
  const nowMs = typeof opts.nowMs === 'function' ? opts.nowMs : () => Date.now();
  const timeoutMs = normalizeTimeoutMs(opts.timeoutMs, DEFAULT_TIMEOUT_S * 1000);
  const waitMs =
    typeof opts.waitMs === 'number' && Number.isFinite(opts.waitMs) && opts.waitMs >= 0
      ? Math.min(Math.floor(opts.waitMs), MAX_WAIT_COMMIT_S * 1000)
      : DEFAULT_WAIT_COMMIT_S * 1000;
  const pollMs =
    typeof opts.pollMs === 'number' && Number.isFinite(opts.pollMs) && opts.pollMs >= 0
      ? Math.min(Math.floor(opts.pollMs), 30_000)
      : DEFAULT_POLL_MS;

  const healthUrl = new URL('/api/health', base.origin).href;
  const started = nowMs();
  const deadline = started + waitMs;
  let attempts = 0;
  let lastCommit = null;
  let lastStatus = null;
  let lastError = null;

  for (;;) {
    attempts += 1;
    try {
      const res = await fetchImpl(healthUrl, {
        method: 'GET',
        headers: {
          'user-agent': USER_AGENT,
          'cache-control': 'no-cache',
          accept: 'application/json',
        },
        credentials: 'omit',
        redirect: 'manual',
        signal: AbortSignal.timeout(timeoutMs),
      });
      lastStatus = typeof res?.status === 'number' ? res.status : 0;
      const contentType = readSafeHeader(res, 'content-type') || '';
      if (isJsonContentType(contentType)) {
        const text = await res.text().catch(() => '');
        const body = parseHealthPayload(text);
        lastCommit = typeof body?.commit === 'string' ? body.commit.toLowerCase() : null;
      } else {
        await res.arrayBuffer();
        lastCommit = null;
      }
      lastError = null;
      const commitMatches =
        typeof lastCommit === 'string' &&
        (lastCommit === expected ||
          (expected.length < lastCommit.length &&
            lastCommit.startsWith(expected)));
      if (lastStatus === 200 && commitMatches) {
        return {
          ok: true,
          commit: lastCommit,
          attempts,
          elapsedMs: Math.max(0, Math.round(nowMs() - started)),
        };
      }
    } catch (err) {
      const name = typeof err?.name === 'string' ? err.name : '';
      const message =
        typeof err?.message === 'string' ? err.message : String(err ?? 'error');
      lastError =
        name === 'TimeoutError' ? 'timeout' : sanitizeText(message) || 'error';
    }

    const remaining = deadline - nowMs();
    if (remaining <= 0) {
      const detail = lastError
        ? `last error: ${lastError}`
        : `last status: ${lastStatus ?? 'none'}, last commit: ${lastCommit ? lastCommit.slice(0, 12) : 'none'}`;
      return {
        ok: false,
        commit: lastCommit,
        status: lastStatus,
        attempts,
        elapsedMs: Math.max(0, Math.round(nowMs() - started)),
        error: `timed out waiting for ${healthUrl} commit ${expected.slice(0, 12)} (${detail})`,
      };
    }
    if (pollMs > 0) {
      await sleepFn(Math.min(pollMs, remaining));
    }
  }
}

/**
 * Sends one plain GET for a hub target with `Cookie: NEXT_LOCALE=<locale>`.
 * Reads the full response body so Vercel completes rendering and populates ISR.
 */
export async function getHubOnce(target, opts = {}) {
  const url = target?.url;
  const locale = target?.locale;
  if (
    typeof url !== 'string' ||
    !parseBaseUrl(url) ||
    typeof locale !== 'string' ||
    !ALLOWED_LOCALES.has(locale)
  ) {
    return { error: 'invalid target' };
  }

  const timeoutMs = normalizeTimeoutMs(opts.timeoutMs, DEFAULT_TIMEOUT_S * 1000);
  const fetchImpl = typeof opts.fetchImpl === 'function' ? opts.fetchImpl : fetch;
  const now = typeof opts.now === 'function' ? opts.now : () => performance.now();

  const start = now();
  try {
    const res = await fetchImpl(url, {
      method: 'GET',
      headers: {
        'user-agent': USER_AGENT,
        accept: 'text/html,*/*',
        cookie: `NEXT_LOCALE=${locale}`,
      },
      credentials: 'omit',
      redirect: 'manual',
      signal: AbortSignal.timeout(timeoutMs),
    });
    const rawElapsed = now() - start;
    const ttfbMs =
      Number.isFinite(rawElapsed) && rawElapsed >= 0 ? Math.round(rawElapsed) : 0;
    await res.arrayBuffer();
    const mitigated = readSafeHeader(res, 'x-vercel-mitigated');
    const cache = readSafeHeader(res, 'x-vercel-cache');
    return {
      status: typeof res?.status === 'number' ? res.status : 0,
      cache: cache || '-',
      ttfbMs,
      ...(mitigated ? { mitigated } : {}),
    };
  } catch (err) {
    const name = typeof err?.name === 'string' ? err.name : '';
    const message =
      typeof err?.message === 'string' ? err.message : String(err ?? 'error');
    return {
      error: name === 'TimeoutError' ? 'timeout' : sanitizeText(message) || 'error',
    };
  }
}

/**
 * Classifies a fixed hub target's attempts. Unlike sitemap warming, these
 * canonical paths must answer HTTP 200; a 3xx redirect (never followed) means
 * the page was not rendered and counts as 'error'.
 */
export function classifyHub(attempts) {
  if (!Array.isArray(attempts) || attempts.length === 0) return 'error';
  const is200 = (a) => a && !a.error && a.status === 200;
  const first = attempts[0];
  const second = attempts[1];
  if (is200(first)) return 'ok';
  if (first && typeof first.status === 'number' && first.status < 500) {
    return 'error';
  }
  return is200(second) ? 'cold' : 'error';
}

/** GET a hub target with one retry on timeout, network error or 5xx. */
export async function warmHub(target, opts = {}) {
  const attempts = [await getHubOnce(target, opts)];
  if (retryable(attempts[0])) {
    attempts.push(await getHubOnce(target, opts));
  }
  return {
    url: target.url,
    path: target.path,
    locale: target.locale,
    attempts,
    outcome: classifyHub(attempts),
  };
}

function formatAttemptShort(attempt) {
  if (attempt?.error) return sanitizeText(String(attempt.error)) || 'error';
  const status = attempt?.status ?? 0;
  const cache = sanitizeText(String(attempt?.cache ?? '-')) || '-';
  const ttfbMs = attempt?.ttfbMs ?? 0;
  const mitigated = attempt?.mitigated
    ? ` (mitigated: ${sanitizeText(attempt.mitigated)})`
    : '';
  return `${status} ${cache} ${ttfbMs} ms${mitigated}`;
}

/** Formats the table header line for hub warm output. */
export function formatTableHeader() {
  return `${'locale'.padEnd(6)}  ${'path'.padEnd(14)}  ${'status'.padEnd(6)}  ${'cache'.padEnd(12)}  ${'ttfb'.padEnd(9)}  outcome`;
}

/** Formats one hub warm result as an aligned table row. */
export function formatTableRow(result) {
  const locale = sanitizeText(String(result?.locale ?? '-'), 8).padEnd(6);
  const path = sanitizeText(String(result?.path ?? '-'), 32).padEnd(14);
  const attempts = Array.isArray(result?.attempts) ? result.attempts : [];
  const last = attempts[attempts.length - 1] ?? {};
  const outcome = sanitizeText(String(result?.outcome ?? 'error'), 8);
  const status = (last.error ? 'ERR' : String(last.status ?? 0)).padEnd(6);
  const cache = sanitizeText(String(last.cache ?? '-'), 12).padEnd(12);
  const ttfb = (last.error ? '-' : `${last.ttfbMs ?? 0} ms`).padEnd(9);

  let detail = '';
  if (attempts.length > 1) {
    detail = `  (attempts: ${attempts.map(formatAttemptShort).join(' -> ')})`;
  } else if (last.error) {
    detail = `  (${sanitizeText(String(last.error))})`;
  } else if (last.mitigated) {
    detail = `  (x-vercel-mitigated: ${sanitizeText(last.mitigated)})`;
  }
  return `${locale}  ${path}  ${status}  ${cache}  ${ttfb}  ${outcome}${detail}`;
}

/** Formats the final summary line. */
export function formatSummary(results, elapsedMs) {
  const count = summarize(results);
  const total = Array.isArray(results) ? results.length : 0;
  const elapsedS = Math.round(Math.max(0, elapsedMs) / 1000);
  return `Summary: ${total} hub requests in ${elapsedS} s: ${count.ok} ok, ${count.cold} cold (5xx or timeout, then ok), ${count.error} error`;
}

function usage(message) {
  console.error(message);
  console.error(
    'usage: node scripts/ops/warm-hubs.mjs [--base-url https://rate.vn] [--expect-commit <sha>] [--wait-commit 120] [--concurrency 2] [--timeout 30]'
  );
  process.exit(2);
}

async function main() {
  let values;
  try {
    ({ values } = parseArgs({
      options: {
        'base-url': { type: 'string', default: DEFAULT_BASE_URL },
        'expect-commit': { type: 'string' },
        'wait-commit': { type: 'string', default: String(DEFAULT_WAIT_COMMIT_S) },
        concurrency: { type: 'string', default: String(DEFAULT_CONCURRENCY) },
        timeout: { type: 'string', default: String(DEFAULT_TIMEOUT_S) },
      },
    }));
  } catch (err) {
    usage(err?.message ?? String(err));
  }

  const base = parseOrigin(values['base-url']);
  if (!base) {
    usage(
      `--base-url must be an https origin (or local http host) without credentials, path, query or hash: ${sanitizeText(values['base-url'])}`
    );
  }

  let expectCommit = null;
  if (values['expect-commit'] !== undefined) {
    expectCommit = parseCommitSha(values['expect-commit']);
    if (!expectCommit) {
      usage('--expect-commit must be a 7 to 64 character hex commit SHA');
    }
  }

  const waitCommitS = parseBoundedInt(values['wait-commit'], 0, MAX_WAIT_COMMIT_S);
  if (waitCommitS === null) {
    usage(`--wait-commit must be a whole number of seconds from 0 to ${MAX_WAIT_COMMIT_S}`);
  }

  const concurrency = parseBoundedInt(values.concurrency, 1, MAX_CONCURRENCY);
  if (concurrency === null) {
    usage(`--concurrency must be 1 to ${MAX_CONCURRENCY}`);
  }

  const timeoutS = parseBoundedInt(values.timeout, 1, MAX_TIMEOUT_S);
  if (timeoutS === null) {
    usage(`--timeout must be a whole number of seconds from 1 to ${MAX_TIMEOUT_S}`);
  }

  const opts = { timeoutMs: timeoutS * 1000 };

  if (expectCommit) {
    console.log(
      `Waiting up to ${waitCommitS} s for ${base.origin}/api/health commit ${expectCommit.slice(0, 12)}`
    );
    const waitResult = await waitForCommit(base.origin, expectCommit, {
      timeoutMs: timeoutS * 1000,
      waitMs: waitCommitS * 1000,
    });
    if (!waitResult.ok) {
      fail(waitResult.error);
    }
    console.log(
      `Live commit ${waitResult.commit.slice(0, 12)} ready after ${waitResult.attempts} check(s) (${Math.round(waitResult.elapsedMs / 1000)} s)`
    );
  }

  const targets = buildTargets(base.origin);
  console.log(
    `Warming ${targets.length} hub requests on ${base.origin}, ${concurrency} at a time`
  );
  console.log(formatTableHeader());

  const started = Date.now();
  const results = await mapPool(
    targets,
    normalizeHubConcurrency(concurrency),
    async (target) => {
      const r = await warmHub(target, opts);
      console.log(formatTableRow(r));
      return r;
    }
  );
  const count = summarize(results);
  console.log(formatSummary(results, Date.now() - started));

  // exitCode, not exit(): let piped stdout flush.
  process.exitCode = count.error > 0 ? 1 : 0;
}

if (isMain(import.meta.url)) {
  await main();
}
