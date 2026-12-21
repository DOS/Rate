#!/usr/bin/env node
// Checks that rate.vn serves main: the live deployment's commit (reported by
// /api/health) equals main, the database is readable, and the main routes
// answer 200. Docs/Resources/RELEASE.md step 6.
//
//   node scripts/ops/verify-live.mjs [--wait <seconds>] [--base-url https://rate.vn]
//     [--repo DOS/Rate] [--route /path]...
//
// --wait keeps polling while the only problem is the commit (the build of main
// is still deploying); main is re-read on every poll, so a newer promotion is
// followed, never undone. When the live commit is behind main and main's
// production deployment is built, it prints that deployment as the one to
// promote: on 2026-10-24 a redeploy of an older production deployment rolled
// back a release (DOS/Rate#814). It never suggests a deployment of any other
// commit.

import { parseArgs } from 'node:util';
import { DEFAULT_REPO, fail, ghJson, isMain, sleep } from './lib.mjs';

export const DEFAULT_ROUTES = [
  '/',
  '/smartphones',
  '/earbuds',
  '/deals',
  '/api/v1/rate/stats',
];
export const MAX_WAIT_S = 3600;
export const MAX_WAIT_MS = MAX_WAIT_S * 1000;
const MAX_HEALTH_BODY_CHARS = 128 * 1024;
const MAX_ROUTES = 50;
const REQUEST_TIMEOUT_MS = 30_000;
const POLL_MS = 20_000;
const CONTROL_CHAR_RE = /[\u0000-\u001F\u007F-\u009F]/;
const CONTROL_CHAR_GLOBAL_RE = /[\u0000-\u001F\u007F-\u009F]/g;
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function hasLoneSurrogate(str) {
  for (let i = 0; i < str.length; i += 1) {
    const code = str.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < str.length ? str.charCodeAt(i + 1) : 0;
      if (next < 0xdc00 || next > 0xdfff) return true;
      i += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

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

function hasControlOrLoneSurrogate(str) {
  return CONTROL_CHAR_RE.test(str) || hasLoneSurrogate(str);
}

function sanitizeText(value, maxLen = 200) {
  if (typeof value !== 'string') return '';
  return stripLoneSurrogates(value)
    .replace(CONTROL_CHAR_GLOBAL_RE, '')
    .slice(0, maxLen);
}

function isPlainObject(value) {
  try {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
      return false;
    }
    const proto = Object.getPrototypeOf(value);
    return proto === Object.prototype || proto === null;
  } catch {
    return false;
  }
}

function safeOwnGet(obj, key) {
  if (FORBIDDEN_KEYS.has(key)) return undefined;
  if (!isPlainObject(obj)) return undefined;
  try {
    if (!Object.prototype.hasOwnProperty.call(obj, key)) return undefined;
    return obj[key];
  } catch {
    return undefined;
  }
}

function safeArrayLength(arr) {
  try {
    if (!Array.isArray(arr)) return -1;
    const len = arr.length;
    return Number.isInteger(len) && len >= 0 ? len : -1;
  } catch {
    return -1;
  }
}

function safeArrayOwnGet(arr, index) {
  try {
    if (!Object.prototype.hasOwnProperty.call(arr, index)) {
      return { exists: false, value: undefined };
    }
    return { exists: true, value: arr[index] };
  } catch {
    return { exists: false, value: undefined };
  }
}

function isSafeHttpsUrl(raw) {
  if (typeof raw !== 'string' || !raw || hasControlOrLoneSurrogate(raw)) {
    return false;
  }
  if (/\s/.test(raw)) return false;
  try {
    const parsed = new URL(raw);
    return parsed.protocol === 'https:' && !parsed.username && !parsed.password;
  } catch {
    return false;
  }
}

/** Parses --wait seconds (finite non-negative number in [0, MAX_WAIT_S]). */
export function parseWaitSeconds(raw) {
  if (typeof raw === 'string') {
    if (!/^\d+(?:\.\d+)?$/.test(raw)) return null;
    const n = Number(raw);
    if (!Number.isFinite(n) || Object.is(n, -0) || n < 0 || n > MAX_WAIT_S) {
      return null;
    }
    return n;
  }
  if (typeof raw === 'number') {
    if (
      !Number.isFinite(raw) ||
      Object.is(raw, -0) ||
      raw < 0 ||
      raw > MAX_WAIT_S
    ) {
      return null;
    }
    return raw;
  }
  return null;
}

/** Bounds waitMs to [0, MAX_WAIT_MS], rejecting NaN, Infinity, -0 and negatives. */
export function normalizeWaitMs(raw) {
  if (
    typeof raw !== 'number' ||
    !Number.isFinite(raw) ||
    Object.is(raw, -0) ||
    raw <= 0
  ) {
    return 0;
  }
  return Math.min(Math.floor(raw), MAX_WAIT_MS);
}

/**
 * Safely parses and normalizes a /api/health JSON payload (string or object)
 * into a null-prototype object using only own properties.
 */
export function parseHealthPayload(input) {
  let raw = input;
  if (typeof raw === 'string') {
    if (raw.length === 0 || raw.length > MAX_HEALTH_BODY_CHARS) return null;
    try {
      raw = JSON.parse(raw);
    } catch {
      return null;
    }
  }
  if (!isPlainObject(raw)) return null;

  const out = Object.create(null);
  const status = safeOwnGet(raw, 'status');
  if (typeof status === 'string') {
    out.status = sanitizeText(status, 64);
  }
  const commit = safeOwnGet(raw, 'commit');
  if (typeof commit === 'string' && !hasControlOrLoneSurrogate(commit)) {
    const trimmed = commit.trim();
    if (trimmed) out.commit = trimmed.slice(0, 64);
  }
  const rawChecks = safeOwnGet(raw, 'checks');
  if (isPlainObject(rawChecks)) {
    const checks = Object.create(null);
    const database = safeOwnGet(rawChecks, 'database');
    if (typeof database === 'string') {
      checks.database = sanitizeText(database, 64);
    }
    out.checks = checks;
  }
  return out;
}

/** Checks whether a Content-Type header declares JSON media type safely. */
export function isJsonContentType(headerValue) {
  if (typeof headerValue !== 'string' || !headerValue) return false;
  const mediaType = headerValue.split(';')[0].trim().toLowerCase();
  return mediaType === 'application/json' || mediaType.endsWith('+json');
}

/** Problems with the live site; an empty list means it serves main. */
export function evaluateLive(input) {
  const problems = [];
  const rawMainSha = safeOwnGet(input, 'mainSha');
  const mainSha =
    typeof rawMainSha === 'string' ? sanitizeText(rawMainSha, 64) : '';
  const health = safeOwnGet(input, 'health');
  const healthStatus = safeOwnGet(health, 'status');
  const healthBody = parseHealthPayload(safeOwnGet(health, 'body'));
  const routes = safeOwnGet(input, 'routes');

  if (healthStatus !== 200) {
    const displayStatus =
      typeof healthStatus === 'number' && Number.isFinite(healthStatus)
        ? String(healthStatus)
        : typeof healthStatus === 'string'
          ? sanitizeText(healthStatus, 100) || 'unknown'
          : 'missing';
    problems.push({
      kind: 'health',
      message: `/api/health returned ${displayStatus}`,
    });
  }
  const dbCheck = healthBody?.checks?.database;
  if (dbCheck !== 'ok') {
    problems.push({
      kind: 'database',
      message: `database check is ${dbCheck ?? 'missing'}`,
    });
  }
  const commit = healthBody?.commit;
  if (!commit) {
    problems.push({
      kind: 'commit',
      message:
        '/api/health reports no commit (a deployment from before DOS/Rate#865, or the site is down)',
    });
  } else if (commit !== mainSha) {
    problems.push({
      kind: 'commit',
      message: `live commit ${commit.slice(0, 8)} is not main ${mainSha.slice(0, 8)}`,
    });
  }
  const routeLen = Math.min(safeArrayLength(routes), MAX_ROUTES);
  for (let i = 0; i < routeLen; i += 1) {
    const entry = safeArrayOwnGet(routes, i);
    if (!entry.exists) continue;
    const status = safeOwnGet(entry.value, 'status');
    if (status !== 200) {
      const rawPath = safeOwnGet(entry.value, 'path');
      const safePath =
        typeof rawPath === 'string' ? sanitizeText(rawPath, 200) : 'unknown';
      const displayStatus =
        typeof status === 'number' && Number.isFinite(status)
          ? String(status)
          : typeof status === 'string'
            ? sanitizeText(status, 100) || 'unknown'
            : 'missing';
      problems.push({
        kind: 'route',
        message: `${safePath} returned ${displayStatus}`,
      });
    }
  }
  return problems;
}

/** Still worth waiting: only the commit differs, so a build may be deploying. */
export const onlyCommitMismatch = (problems) => {
  const len = safeArrayLength(problems);
  if (len <= 0) return false;
  let seen = 0;
  for (let i = 0; i < len; i += 1) {
    const entry = safeArrayOwnGet(problems, i);
    if (!entry.exists) continue;
    seen += 1;
    if (safeOwnGet(entry.value, 'kind') !== 'commit') return false;
  }
  return seen > 0;
};

/** The newest successful Production deployment status of main's commit. */
export function redeploySource(statuses) {
  const len = safeArrayLength(statuses);
  for (let i = 0; i < len; i += 1) {
    const entry = safeArrayOwnGet(statuses, i);
    if (!entry.exists) continue;
    const state = safeOwnGet(entry.value, 'state');
    const envUrl = safeOwnGet(entry.value, 'environment_url');
    if (state === 'success' && isSafeHttpsUrl(envUrl)) {
      return envUrl;
    }
  }
  return null;
}

/**
 * What to do about a live commit that is not main. `relation` is the GitHub
 * compare status of live...main: 'ahead' means main has commits live lacks,
 * i.e. live is behind main. Only then is main's own deployment the fix.
 */
export function restoreAdvice(input) {
  const relation = safeOwnGet(input, 'relation');
  const rawSource = safeOwnGet(input, 'source');
  const source = isSafeHttpsUrl(rawSource) ? rawSource : null;
  if (relation === 'behind' || relation === 'diverged') {
    return 'Live is not behind main (main moved, or live has commits main lacks). Do not redeploy or promote anything: re-run verify-live.';
  }
  if (!source) {
    return 'No successful Production deployment of main yet: check or wait for the Deploy Vercel Prebuilt CI workflow on main (vercel-production). Never redeploy or promote an older deployment.';
  }
  const how = `vercel promote ${source} --scope metados`;
  return relation === 'ahead'
    ? `Live is behind main. Once main's build is Ready, put it on the domains with: ${how} (a promote does not rebuild and re-enables auto-assignment after a rollback). Never promote or redeploy a deployment built from another commit.`
    : `Live commit unknown. If rate.vn does not serve main's build, the only deployment to promote is main's: ${how}`;
}

// One retry after a network error: a single dropped connection is not an
// outage, while an HTTP error status is reported as it is.
async function request(url, attempt = 1) {
  try {
    const res = await fetch(url, {
      headers: { 'cache-control': 'no-cache' },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    let contentType = '';
    try {
      const rawCt = res?.headers?.get?.('content-type');
      contentType = typeof rawCt === 'string' ? rawCt : '';
    } catch {
      contentType = '';
    }
    let body = null;
    if (isJsonContentType(contentType)) {
      const text = await res.text().catch(() => '');
      body = parseHealthPayload(text);
    } else {
      await res.arrayBuffer();
    }
    return { status: typeof res?.status === 'number' ? res.status : 0, body };
  } catch (err) {
    if (attempt < 2) {
      await sleep(2_000);
      return request(url, attempt + 1);
    }
    let cause = 'unknown';
    try {
      const rawCause =
        err instanceof Error ? (err.cause?.code ?? err.name) : 'unknown';
      cause = sanitizeText(String(rawCause ?? 'unknown'), 64) || 'unknown';
    } catch {
      cause = 'unknown';
    }
    return { status: `error (${cause})`, body: null };
  }
}

async function readLive(baseUrl, paths) {
  const health = await request(`${baseUrl}/api/health`);
  const routes = [];
  const len = Math.min(safeArrayLength(paths), MAX_ROUTES);
  for (let i = 0; i < len; i += 1) {
    const entry = safeArrayOwnGet(paths, i);
    if (!entry.exists || typeof entry.value !== 'string') continue;
    const path = entry.value;
    routes.push({ path, status: (await request(`${baseUrl}${path}`)).status });
  }
  return { health, routes };
}

export const PRODUCTION_DEPLOYMENT_ENVIRONMENTS = [
  'vercel-production',
  'Production',
];

export function findRedeploySource(repo, sha, { ghJsonFn = ghJson } = {}) {
  for (const environment of PRODUCTION_DEPLOYMENT_ENVIRONMENTS) {
    const deployments = ghJsonFn([
      'api',
      `repos/${repo}/deployments?sha=${sha}&environment=${environment}&per_page=5`,
    ]);
    for (const d of Array.isArray(deployments) ? deployments : []) {
      const id = safeOwnGet(d, 'id');
      if (typeof id !== 'number' && typeof id !== 'string') continue;
      const url = redeploySource(
        ghJsonFn([
          'api',
          `repos/${repo}/deployments/${id}/statuses?per_page=10`,
        ]) ?? []
      );
      if (url) return url;
    }
  }
  return null;
}

function adviceFor(repo, liveSha, mainSha) {
  try {
    const relation = liveSha
      ? ghJson(['api', `repos/${repo}/compare/${liveSha}...${mainSha}`])?.status
      : null;
    return restoreAdvice({
      relation,
      source: findRedeploySource(repo, mainSha),
    });
  } catch (err) {
    return `Could not look up main's deployment (${sanitizeText(String(err?.message ?? err), 120)}). Do not redeploy or promote anything until it is known.`;
  }
}

export async function verifyLive({
  repo = DEFAULT_REPO,
  baseUrl = 'https://rate.vn',
  routes = DEFAULT_ROUTES,
  waitMs = 0,
} = {}) {
  const safeWaitMs = normalizeWaitMs(waitMs);
  const deadline = Date.now() + safeWaitMs;
  let apiErrors = 0;
  for (;;) {
    // Re-read every poll: a promotion during the wait moves main forward.
    let mainSha;
    try {
      mainSha = ghJson(['api', `repos/${repo}/commits/main`]).sha;
      apiErrors = 0;
    } catch (err) {
      if (++apiErrors >= 3 || Date.now() >= deadline) {
        return {
          ok: false,
          message: `Could not read main (${sanitizeText(String(err?.message ?? err), 120)}). Do not redeploy or promote anything until it is known.`,
        };
      }
      await sleep(POLL_MS);
      continue;
    }
    const live = await readLive(baseUrl, routes);
    const problems = evaluateLive({ mainSha, ...live });
    if (problems.length === 0) {
      return {
        ok: true,
        message: `${baseUrl} serves main ${mainSha.slice(0, 8)}: database ok, ${routes.length} routes 200`,
      };
    }
    if (!onlyCommitMismatch(problems) || Date.now() >= deadline) {
      const lines = problems.map((p) => `- ${p.message}`);
      if (problems.some((p) => p.kind === 'commit')) {
        lines.push(adviceFor(repo, live.health.body?.commit, mainSha));
      }
      return {
        ok: false,
        message: [
          `${baseUrl} does not serve main ${mainSha.slice(0, 8)}:`,
          ...lines,
        ].join('\n'),
      };
    }
    await sleep(POLL_MS);
  }
}

if (isMain(import.meta.url)) {
  const { values } = parseArgs({
    options: {
      repo: { type: 'string', default: DEFAULT_REPO },
      'base-url': { type: 'string', default: 'https://rate.vn' },
      route: { type: 'string', multiple: true },
      wait: { type: 'string', default: '0' },
    },
  });
  const waitSeconds = parseWaitSeconds(values.wait);
  if (waitSeconds === null) fail(`--wait takes seconds (0 to ${MAX_WAIT_S})`);
  const result = await verifyLive({
    repo: values.repo,
    baseUrl: values['base-url'].replace(/\/$/, ''),
    routes: values.route ?? DEFAULT_ROUTES,
    waitMs: waitSeconds * 1000,
  });
  if (!result.ok) fail(result.message);
  console.log(result.message);
}
