#!/usr/bin/env node
// Hermetic browser E2E for apps/web: no real Supabase, no secrets.
//
//   1. PostgreSQL 17 with every migration (scripts/lib/rate-db.mjs) plus
//      apps/web/e2e/seed.sql.
//   2. PostgREST on the `rate` schema, behind a local proxy that serves it at
//      /rest/v1 like Supabase does. The anon key is a JWT signed here with a
//      throwaway test secret.
//   3. `next build` (unless --skip-build) and `next start` against that proxy.
//   4. Playwright specs in apps/web/e2e.
//
// Usage: node scripts/e2e/run.mjs [--skip-build] [--serve] [--item-model] [--shard=<i/N>] [-- <playwright args>]
//   --serve keeps the stack up for manual debugging instead of running the specs.
//   --item-model (DOS/Rate#1159) applies apps/web/e2e/item-model/seed.sql on top of the
//     mirrored Item-model migrations from startRateDb, serves the app with
//     RATE_ITEM_MODEL=nullable_variant, and runs only the specs in apps/web/e2e/item-model.
//   --shard=<current>/<total> (or --shard <current>/<total>) runs one Playwright shard
//     (1 <= current <= total <= 32, DOS/Rate#4181).
// Needs Docker and a Playwright Chromium (`pnpm exec playwright install chromium`).

import { spawn, spawnSync } from 'node:child_process';
import { createHash, createHmac } from 'node:crypto';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';

import {
  docker,
  ensureDockerImage,
  repoRoot,
  startRateDb,
} from '../lib/rate-db.mjs';
import { isMain } from '../ops/lib.mjs';
import { pruneStaleStacks } from './stale-stacks.mjs';

export const POSTGREST_IMAGE =
  'postgrest/postgrest:v16.4@sha256:d155c6718ed9a9f990d159a2ab7c0a3f16944dbb6d0a0344557421042acfe0df';
// Not a secret: it only signs tokens for the throwaway PostgREST below. Fixed so
// that a --skip-build rerun matches the anon key inlined by the last build.
const JWT_SECRET =
  'rate-e2e-throwaway-postgrest-jwt-secret-not-used-anywhere-else';
const AUTHENTICATOR_PASSWORD = 'local-test-only';

const CONTROL_CHAR_RE = /[\u0000-\u001F\u007F-\u009F]/;
const NON_WS_CONTROL_CHAR_GLOBAL_RE =
  /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/g;
const POS_INT_STR_RE = /^[1-9]\d*$/;
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const ALLOWED_FLAGS = new Set(['--skip-build', '--serve', '--item-model']);
const VALID_RUN_MODES = new Set(['default', 'item-model']);
const MAX_SHARDS = 32;
const MAX_TIMEOUT_MS = 600_000;
const MAX_REQUEST_URL_LENGTH = 8_000;
const RPC_LOG_LIMIT = 5_000;
const MAX_RPC_BODY_BYTES = 64 * 1024;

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

export function sanitizeLogText(value) {
  if (typeof value !== 'string') return '';
  return stripLoneSurrogates(value).replace(NON_WS_CONTROL_CHAR_GLOBAL_RE, '');
}

export function isValidPort(p) {
  return (
    typeof p === 'number' &&
    Number.isSafeInteger(p) &&
    !Object.is(p, -0) &&
    p >= 1 &&
    p <= 65535
  );
}

export function parsePort(raw) {
  if (typeof raw === 'number') {
    return isValidPort(raw) ? raw : null;
  }
  if (typeof raw === 'string') {
    if (hasControlOrLoneSurrogate(raw)) return null;
    const trimmed = raw.trim();
    if (!POS_INT_STR_RE.test(trimmed)) return null;
    const n = Number(trimmed);
    return isValidPort(n) && String(n) === trimmed ? n : null;
  }
  return null;
}

export function parseEnvPort(env, name) {
  if (!isPlainObject(env) && (env === null || typeof env !== 'object')) {
    return null;
  }
  if (
    typeof name !== 'string' ||
    !name ||
    FORBIDDEN_KEYS.has(name) ||
    hasControlOrLoneSurrogate(name)
  ) {
    throw new TypeError('environment variable name must be a valid string');
  }
  if (!Object.prototype.hasOwnProperty.call(env, name)) return null;
  const raw = env[name];
  if (raw === undefined || raw === '') return null;
  const port = parsePort(raw);
  if (port === null) {
    throw new Error(`${name} is not a valid port`);
  }
  return port;
}

export function parseTimeoutMs(raw, { min = 1, max = MAX_TIMEOUT_MS } = {}) {
  if (
    typeof raw !== 'number' ||
    !Number.isSafeInteger(raw) ||
    Object.is(raw, -0) ||
    raw < min ||
    raw > max
  ) {
    throw new RangeError(
      `timeoutMs must be a safe integer in [${min}, ${max}]`
    );
  }
  return raw;
}

export function parseShard(raw) {
  if (typeof raw !== 'string' || hasControlOrLoneSurrogate(raw)) {
    return null;
  }
  const trimmed = raw.replace(/^[ \t]+|[ \t]+$/g, '');
  const match = /^([1-9]\d*)\/([1-9]\d*)$/.exec(trimmed);
  if (!match) return null;
  const current = Number(match[1]);
  const total = Number(match[2]);
  if (
    !Number.isSafeInteger(current) ||
    !Number.isSafeInteger(total) ||
    current < 1 ||
    total < 1 ||
    total > MAX_SHARDS ||
    current > total ||
    String(current) !== match[1] ||
    String(total) !== match[2]
  ) {
    return null;
  }
  return `${current}/${total}`;
}

export function parseCliArgs(argv) {
  if (!Array.isArray(argv)) {
    throw new TypeError('argv must be an array of strings');
  }
  const len = argv.length;
  if (!Number.isSafeInteger(len) || len < 0) {
    throw new TypeError('argv must be a valid array');
  }
  const clean = [];
  for (let i = 0; i < len; i += 1) {
    const desc = Object.getOwnPropertyDescriptor(argv, i);
    if (
      !desc ||
      !Object.prototype.hasOwnProperty.call(desc, 'value') ||
      typeof desc.value !== 'string'
    ) {
      throw new TypeError('argv entries must be strings');
    }
    if (hasControlOrLoneSurrogate(desc.value)) {
      throw new Error(
        'CLI arguments must not contain control characters or lone surrogates'
      );
    }
    clean.push(desc.value);
  }
  const sepIndex = clean.indexOf('--');
  const ownArgs = sepIndex >= 0 ? clean.slice(0, sepIndex) : clean;
  const playwrightArgs = sepIndex >= 0 ? clean.slice(sepIndex + 1) : [];

  let skipBuild = false;
  let serveOnly = false;
  let itemModel = false;
  let shard = null;
  for (let i = 0; i < ownArgs.length; i += 1) {
    const arg = ownArgs[i];
    if (arg === '--shard' || arg.startsWith('--shard=')) {
      let rawShard;
      if (arg === '--shard') {
        if (i + 1 >= ownArgs.length) {
          throw new Error('--shard requires a <current>/<total> value');
        }
        i += 1;
        rawShard = ownArgs[i];
      } else {
        rawShard = arg.slice('--shard='.length);
      }
      const parsed = parseShard(rawShard);
      if (parsed === null) {
        throw new Error(
          `invalid --shard value: ${sanitizeLogText(rawShard)} (expected <current>/<total> with 1 <= current <= total <= ${MAX_SHARDS})`
        );
      }
      if (shard !== null && shard !== parsed) {
        throw new Error(`conflicting --shard values: ${shard} vs ${parsed}`);
      }
      shard = parsed;
      continue;
    }
    if (!ALLOWED_FLAGS.has(arg)) {
      throw new Error(`unknown argument: ${arg}`);
    }
    if (arg === '--skip-build') skipBuild = true;
    else if (arg === '--serve') serveOnly = true;
    else if (arg === '--item-model') itemModel = true;
  }
  if (shard !== null && serveOnly) {
    throw new Error('--shard cannot be combined with --serve');
  }
  if (playwrightArgs.some((a) => a === '--shard' || a.startsWith('--shard='))) {
    throw new Error(
      'pass --shard=<current>/<total> before -- so the runner can validate it'
    );
  }
  return { skipBuild, serveOnly, itemModel, shard, playwrightArgs };
}

export function parseBuiltMode(raw) {
  if (raw === null || raw === undefined) return 'default';
  if (typeof raw !== 'string') {
    throw new Error('recorded build mode is not a string');
  }
  const trimmed = raw.replace(/^[ \t\r\n]+|[ \t\r\n]+$/g, '');
  if (!trimmed) return 'default';
  if (hasControlOrLoneSurrogate(trimmed) || !VALID_RUN_MODES.has(trimmed)) {
    throw new Error(`invalid recorded build mode: ${sanitizeLogText(trimmed)}`);
  }
  return trimmed;
}

export function validateSkipBuildMode({ skipBuild, runMode, builtMode }) {
  if (!VALID_RUN_MODES.has(runMode)) {
    throw new Error(`invalid run mode: ${sanitizeLogText(String(runMode))}`);
  }
  if (!skipBuild) return;
  const normalizedBuilt = parseBuiltMode(builtMode);
  if (normalizedBuilt !== runMode) {
    throw new Error(
      `--skip-build reuses a ${normalizedBuilt} build; this is a ${runMode} run, rebuild without --skip-build`
    );
  }
}

export function parseRecordedPort(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.replace(/^[ \t\r\n]+|[ \t\r\n]+$/g, '');
  if (!trimmed || hasControlOrLoneSurrogate(trimmed)) return null;
  return parsePort(trimmed);
}

export function parseDockerPortOutput(output) {
  if (
    typeof output !== 'string' ||
    output.includes('\u0000') ||
    hasLoneSurrogate(output)
  ) {
    throw new Error('docker port output is invalid');
  }
  const firstLine = output
    .split('\n')
    .map((line) => line.replace(/^[ \t]+|[ \t\r]+$/g, ''))
    .find((line) => line.length > 0);
  if (!firstLine || hasControlOrLoneSurrogate(firstLine)) {
    throw new Error('docker port output is empty or malformed');
  }
  const colonIdx = firstLine.lastIndexOf(':');
  if (colonIdx < 0) {
    throw new Error('docker port output has no host port');
  }
  const port = parsePort(firstLine.slice(colonIdx + 1));
  if (port === null) {
    throw new Error('docker port output contains an invalid port');
  }
  return port;
}

const base64url = (value) => Buffer.from(value).toString('base64url');
export function signJwt(payload) {
  const unsigned = `${base64url(JSON.stringify({ alg: 'HS256', typ: 'JWT' }))}.${base64url(JSON.stringify(payload))}`;
  return `${unsigned}.${createHmac('sha256', JWT_SECRET).update(unsigned).digest('base64url')}`;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Free TCP port on 127.0.0.1; the web port is not baked into the build. */
function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

/** Whether 127.0.0.1:port can be bound right now. */
function isPortFree(port) {
  if (!isValidPort(port)) return Promise.resolve(false);
  return new Promise((resolve) => {
    const server = net.createServer();
    server.once('error', () => resolve(false));
    server.listen(port, '127.0.0.1', () => server.close(() => resolve(true)));
  });
}

// The proxy URL is inlined into the build, so its port must be known before
// building and reused by --skip-build. Each checkout prefers its own port
// (stable, so turbo can reuse the build), and falls back to any free port
// when another run, e.g. another agent's worktree, holds it.
const SUPABASE_PORT_FILE = path.join(
  repoRoot,
  'apps',
  'web',
  '.next',
  'e2e-supabase-port'
);
// The mode the last build served (DOS/Rate#1159): its ISR pages and redirects are cached
// under .next, so a --skip-build run in the other mode would serve them.
const MODE_FILE = path.join(repoRoot, 'apps', 'web', '.next', 'e2e-mode');

function recordedSupabasePort() {
  try {
    return parseRecordedPort(readFileSync(SUPABASE_PORT_FILE, 'utf8'));
  } catch {
    return null;
  }
}

export async function resolveSupabasePort({
  skipBuild = false,
  env = process.env,
  recordedPort = skipBuild ? recordedSupabasePort() : null,
  preferredPort = 54000 +
    (createHash('sha256').update(repoRoot).digest().readUInt16BE(0) % 1000),
  isPortFreeFn = isPortFree,
  freePortFn = freePort,
} = {}) {
  const recorded = skipBuild && isValidPort(recordedPort) ? recordedPort : null;
  const envPort = parseEnvPort(env, 'E2E_SUPABASE_PORT');
  if (envPort !== null) {
    if (recorded && recorded !== envPort) {
      // The build inlines the old URL; the app would call a port with no proxy.
      throw new Error(
        `--skip-build reuses a build made for proxy port ${recorded}, not E2E_SUPABASE_PORT=${envPort}; rebuild or unset it`
      );
    }
    return envPort;
  }
  if (skipBuild) {
    if (recorded) return recorded;
    throw new Error(
      '--skip-build needs a previous full run in this checkout (no recorded proxy port); or set E2E_SUPABASE_PORT'
    );
  }
  if (isValidPort(preferredPort) && (await isPortFreeFn(preferredPort))) {
    return preferredPort;
  }
  const chosen = await freePortFn();
  if (!isValidPort(chosen)) {
    throw new Error('failed to allocate a valid proxy port');
  }
  return chosen;
}

export async function waitForHttp(
  url,
  label,
  timeoutMs,
  child,
  {
    fetchImpl = globalThis.fetch,
    sleepImpl = sleep,
    nowImpl = Date.now,
  } = {}
) {
  if (typeof url !== 'string' || !url || hasControlOrLoneSurrogate(url)) {
    throw new TypeError('waitForHttp url must be a valid string');
  }
  let parsedUrl;
  try {
    parsedUrl = new URL(url);
  } catch {
    throw new TypeError('waitForHttp url must be a valid HTTP URL');
  }
  if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
    throw new TypeError('waitForHttp url must use http: or https:');
  }
  const safeTimeout = parseTimeoutMs(timeoutMs);
  const safeLabel = sanitizeLogText(String(label ?? 'service')) || 'service';
  const deadline = nowImpl() + safeTimeout;
  for (;;) {
    if (child?.spawnError) throw child.spawnError;
    if (child && (child.exitCode !== null || child.signalCode)) {
      const reason = child.signalCode
        ? `killed by ${sanitizeLogText(String(child.signalCode))}`
        : `exited with ${child.exitCode}`;
      throw new Error(`${safeLabel} ${reason} before it was ready`);
    }
    try {
      const res = await fetchImpl(parsedUrl.toString(), {
        signal: AbortSignal.timeout(5_000),
      });
      if (res && typeof res.status === 'number' && res.status < 500) return;
    } catch {
      // not up yet
    }
    if (nowImpl() >= deadline)
      throw new Error(
        `${safeLabel} did not become ready at ${parsedUrl.toString()}`
      );
    await sleepImpl(500);
  }
}

// On Windows the command runs through cmd.exe (pnpm is a .cmd shim), which
// splits unquoted arguments on spaces: `-- --grep "home page"` must stay one.
export function quoteForCmd(arg) {
  if (typeof arg !== 'string' || hasControlOrLoneSurrogate(arg)) {
    throw new TypeError(
      'command argument must be a string without control characters or lone surrogates'
    );
  }
  return /[\s"&|<>^()]/.test(arg) ? `"${arg.replace(/"/g, '""')}"` : arg;
}

export function countMissingMessages(text) {
  if (typeof text !== 'string' || !text) return 0;
  return (text.match(/MISSING_MESSAGE/g) ?? []).length;
}

export function buildNextEnv({ supabaseUrl, anonKey, itemModel = false }) {
  return {
    NEXT_PUBLIC_SUPABASE_URL: supabaseUrl,
    NEXT_PUBLIC_SUPABASE_ANON_KEY: anonKey,
    SUPABASE_URL: supabaseUrl,
    SUPABASE_ANON_KEY: anonKey,
    NEXT_TELEMETRY_DISABLED: '1',
    // Set so a developer's apps/web/.env.local cannot change the build (Next
    // only fills keys that are absent): default output, local public URL.
    NEXT_OUTPUT: '',
    APP_PUBLIC_URL: 'http://localhost',
    // Every page view carries the CSP report endpoint, so the header specs read it on any
    // request; production samples a tenth of the views (DOS/Rate#2239).
    CSP_REPORT_SAMPLE_RATE: '1',
    // Match Production rate.vn where the AI Assistant sidebar is enabled (DOS/Rate#7113).
    NEXT_PUBLIC_RATE_ASSISTANT_ENABLED: 'true',
    // --item-model only; read per request by the web app, set for the build too
    // so both agree. The default run sets nothing here.
    ...(itemModel === true ? { RATE_ITEM_MODEL: 'nullable_variant' } : {}),
  };
}

// Each rule matches the decoded request path; all are scoped so that batch
// reads covering many rows (in.() lists) keep working for parallel specs.
const FAULT_RULES = [
  (url) => url.includes('e2e-fault'),
  // Listing query of the seeded "faulty-listings-store" merchant.
  (url) => url.includes('merchant_id=eq.eeeeeeee-eeee-4eee-8eee-eeeeeeeefa17'),
  // Price history of the seeded "e2e-price-fault-phone" (its single offer).
  (url) =>
    url.startsWith('/rest/v1/price_history?') &&
    url.includes('product_id=in.(cccccccc-cccc-4ccc-8ccc-ccccccccfa17)'),
];

export function matchesFaultRule(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl || hasControlOrLoneSurrogate(rawUrl)) {
    return false;
  }
  let decodedUrl = rawUrl;
  try {
    decodedUrl = decodeURIComponent(rawUrl);
  } catch {
    // malformed escape: match rules against the raw URL
  }
  return FAULT_RULES.some((matches) => matches(decodedUrl));
}

export function filterProxyHeaders(rawHeaders, upstreamPort) {
  if (!isValidPort(upstreamPort)) {
    throw new RangeError('upstreamPort must be a valid port');
  }
  const out = Object.create(null);
  if (rawHeaders && typeof rawHeaders === 'object') {
    for (const [key, value] of Object.entries(rawHeaders)) {
      const lower = key.toLowerCase();
      if (
        FORBIDDEN_KEYS.has(key) ||
        FORBIDDEN_KEYS.has(lower) ||
        hasControlOrLoneSurrogate(key)
      ) {
        continue;
      }
      if (typeof value === 'string') {
        if (!hasControlOrLoneSurrogate(value)) out[key] = value;
      } else if (Array.isArray(value)) {
        const safeArr = value.filter(
          (item) => typeof item === 'string' && !hasControlOrLoneSurrogate(item)
        );
        if (safeArr.length > 0) out[key] = safeArr;
      }
    }
  }
  out.host = `127.0.0.1:${upstreamPort}`;
  return out;
}

async function main() {
  const { skipBuild, serveOnly, itemModel, shard, playwrightArgs } =
    parseCliArgs(process.argv.slice(2));
  const id = `rate-e2e-${process.pid}`;
  const network = id;
  const dbName = `${id}-db`;
  const restName = `${id}-rest`;

  const anonKey = signJwt({
    role: 'anon',
    iss: 'rate-e2e',
    iat: 1_760_000_000,
    exp: 4_102_444_800,
  });

  const children = [];
  let proxyServer;
  function cleanup() {
    for (const child of children) {
      if (child.exitCode !== null || child.signalCode !== null) continue;
      if (process.platform === 'win32')
        spawnSync('taskkill', ['/pid', String(child.pid), '/t', '/f']);
      else {
        try {
          process.kill(-child.pid, 'SIGTERM'); // the whole group: pnpm and the next server under it
        } catch {
          // already gone
        }
      }
    }
    proxyServer?.close();
    spawnSync('docker', ['rm', '--force', restName, dbName], {
      timeout: 30_000,
    });
    spawnSync('docker', ['network', 'rm', network], { timeout: 30_000 });
  }
  process.on('uncaughtException', (err) => {
    console.error(err);
    cleanup();
    process.exit(1);
  });
  for (const signal of ['SIGINT', 'SIGTERM']) {
    process.on(signal, () => {
      cleanup();
      process.exit(130);
    });
  }

  const runMode = itemModel ? 'item-model' : 'default';
  if (skipBuild) {
    let builtMode = 'default';
    try {
      builtMode = readFileSync(MODE_FILE, 'utf8');
    } catch {
      // a build from before the mode file: the default mode
    }
    validateSkipBuildMode({ skipBuild, runMode, builtMode });
  }

  function start(command, commandArgs, env, { onStderr } = {}) {
    const isWindows = process.platform === 'win32';
    const args = isWindows ? commandArgs.map(quoteForCmd) : commandArgs;
    const child = spawn(command, args, {
      cwd: repoRoot,
      env: { ...process.env, ...env },
      // No stdin: a detached process group that reads the terminal is stopped.
      stdio: ['ignore', 'inherit', onStderr ? 'pipe' : 'inherit'],
      shell: isWindows,
      detached: !isWindows,
    });
    // Still shown as it arrives; the caller also reads it.
    child.stderr?.on('data', (chunk) => {
      process.stderr.write(chunk);
      onStderr(chunk.toString('utf8'));
    });
    child.on('error', (err) => {
      // A failed spawn never sets exitCode; waitForHttp checks this instead.
      child.spawnError = err;
      console.error(`${command}: ${sanitizeLogText(err.message)}`);
    });
    children.push(child);
    return child;
  }

  // Asynchronous on purpose: the proxy runs in this process and must keep
  // answering while `next build` and Playwright query it.
  function run(command, commandArgs, env) {
    return new Promise((resolve, reject) => {
      const child = start(command, commandArgs, env);
      child.on('error', reject);
      child.on('exit', (code, signal) =>
        code === 0
          ? resolve()
          : reject(
              new Error(
                `${command} ${commandArgs.join(' ')} ${
                  signal ? `killed by ${signal}` : `exited with ${code}`
                }`
              )
            )
      );
    });
  }

  // RPC calls the app made, so a spec can tell a data-cache hit from a query
  // (GET /__e2e/rpc-log). Bounded: only the latest entries are kept.
  const rpcLog = [];
  function startProxy(upstreamPort, supabasePort) {
    if (!isValidPort(upstreamPort) || !isValidPort(supabasePort)) {
      return Promise.reject(
        new RangeError('proxy requires valid upstream and listen ports')
      );
    }
    proxyServer = http.createServer((req, res) => {
      if (req.method === 'GET' && req.url === '/__e2e/rpc-log') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(rpcLog));
        return;
      }
      if (req.url?.startsWith('/rest/v1/rpc/')) {
        const fn = sanitizeLogText(
          req.url.slice('/rest/v1/rpc/'.length).split('?')[0]
        );
        const chunks = [];
        let bytes = 0;
        req.on('data', (chunk) => {
          if (bytes < MAX_RPC_BODY_BYTES) {
            const remaining = MAX_RPC_BODY_BYTES - bytes;
            chunks.push(
              chunk.length > remaining ? chunk.subarray(0, remaining) : chunk
            );
            bytes += chunk.length;
          }
        });
        req.on('end', () => {
          rpcLog.push({ fn, body: Buffer.concat(chunks).toString('utf8') });
          if (rpcLog.length > RPC_LOG_LIMIT) rpcLog.shift();
        });
      }
      if (!req.url?.startsWith('/rest/v1/')) {
        res.writeHead(404, { 'content-type': 'application/json' });
        res.end('{"message":"not served by the e2e stack"}');
        return;
      }
      // Like the hosted gateway, refuse oversized request lines instead of
      // forwarding them, so unchunked in.() filters fail here too.
      if (req.url.length > MAX_REQUEST_URL_LENGTH) {
        res.writeHead(414, { 'content-type': 'application/json' });
        res.end('{"message":"request URI too long"}');
        return;
      }
      if (matchesFaultRule(req.url)) {
        res.writeHead(500, { 'content-type': 'application/json' });
        res.end('{"message":"simulated outage","code":"XX000"}');
        return;
      }
      const upstream = http.request(
        {
          host: '127.0.0.1',
          port: upstreamPort,
          method: req.method,
          path: req.url.slice('/rest/v1'.length),
          headers: filterProxyHeaders(req.headers, upstreamPort),
        },
        (upstreamRes) => {
          res.writeHead(upstreamRes.statusCode ?? 502, upstreamRes.headers);
          upstreamRes.pipe(res);
        }
      );
      upstream.on('error', (err) => {
        if (res.headersSent) {
          res.destroy(err);
          return;
        }
        res.writeHead(502, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ message: sanitizeLogText(err.message) }));
      });
      req.pipe(upstream);
    });
    return new Promise((resolve, reject) => {
      proxyServer.once('error', (err) =>
        reject(
          new Error(
            `proxy cannot listen on 127.0.0.1:${supabasePort} (${sanitizeLogText(err.message)}); set E2E_SUPABASE_PORT`
          )
        )
      );
      proxyServer.listen(supabasePort, '127.0.0.1', resolve);
    });
  }

  let exitCode = 1;
  // A run killed without cleanup (no signal handler on Windows TerminateProcess
  // or a command timeout) leaves its stack running; remove stacks of dead runs.
  pruneStaleStacks();

  try {
    docker(['network', 'create', network]);
    const db = startRateDb({
      name: dbName,
      runArgs: ['--network', network, '--network-alias', 'db'],
    });
    // startRateDb created authenticator (NOLOGIN); PostgREST logs in as it.
    db.sql(`ALTER ROLE authenticator LOGIN PASSWORD '${AUTHENTICATOR_PASSWORD}';
    GRANT anon, authenticated, service_role TO authenticator;`);
    db.sql(
      readFileSync(path.join(repoRoot, 'apps', 'web', 'e2e', 'seed.sql'), 'utf8')
    );
    if (itemModel) {
      // startRateDb() already applied the mirrored M0, M1+M2, and Item RPC migrations;
      // load only the Item-model E2E fixture on top.
      db.sql(
        readFileSync(
          path.join(repoRoot, 'apps', 'web', 'e2e', 'item-model', 'seed.sql'),
          'utf8'
        )
      );
    }

    ensureDockerImage(POSTGREST_IMAGE);
    docker(
      [
        // No --rm: keep a crashed PostgREST around for its logs; cleanup() removes it.
        'run',
        '--detach',
        '--name',
        restName,
        '--network',
        network,
        '-p',
        '127.0.0.1::3000',
        '-e',
        `PGRST_DB_URI=postgres://authenticator:${AUTHENTICATOR_PASSWORD}@db:5432/postgres`,
        '-e',
        'PGRST_DB_SCHEMAS=rate',
        '-e',
        'PGRST_DB_ANON_ROLE=anon',
        // Supabase's default response cap: unpaged reads lose rows past it.
        '-e',
        'PGRST_DB_MAX_ROWS=1000',
        '-e',
        `PGRST_JWT_SECRET=${JWT_SECRET}`,
        POSTGREST_IMAGE,
      ],
      { timeout: 120_000 }
    );
    const supabasePort = await resolveSupabasePort({ skipBuild });
    const supabaseUrl = `http://127.0.0.1:${supabasePort}`;
    try {
      const restPort = parseDockerPortOutput(
        docker(['port', restName, '3000/tcp'])
      );
      await startProxy(restPort, supabasePort);
      await waitForHttp(
        `${supabaseUrl}/rest/v1/categories?select=slug`,
        'PostgREST',
        60_000
      );
    } catch (err) {
      const logs = spawnSync('docker', ['logs', restName], {
        encoding: 'utf8',
        timeout: 10_000,
      });
      console.error(
        sanitizeLogText(`${logs.stdout ?? ''}${logs.stderr ?? ''}`)
      );
      throw err;
    }

    const env = buildNextEnv({ supabaseUrl, anonKey, itemModel });
    if (!skipBuild) {
      // --ui=stream: turbo's TUI would take over the terminal from a detached child.
      await run(
        'pnpm',
        [
          'exec',
          'turbo',
          'run',
          'build',
          '--filter=@repo/web',
          '--cache-dir=.turbo/cache',
          '--ui=stream',
        ],
        env
      ).catch((err) => {
        throw new Error(`next build failed: ${err.message}`);
      });
      writeFileSync(SUPABASE_PORT_FILE, String(supabasePort));
      writeFileSync(MODE_FILE, runMode);
    }

    // unstable_cache persists in .next/cache/fetch-cache, outside the build
    // output; a previous run's entries would answer instead of this database.
    rmSync(path.join(repoRoot, 'apps', 'web', '.next', 'cache', 'fetch-cache'), {
      recursive: true,
      force: true,
    });
    const webPort =
      parseEnvPort(process.env, 'E2E_WEB_PORT') ?? (await freePort());
    // `localhost`, not 127.0.0.1: next-intl rewrites to a `localhost` URL, and when
    // the server is bound to another hostname Next proxies that rewrite as an
    // external request, which then redirects back to itself in a loop.
    const baseUrl = `http://localhost:${webPort}`;
    // A message missing from a page's client scope renders its key and only
    // logs MISSING_MESSAGE, so the run fails on that log (DOS/Rate#736).
    let missingMessages = 0;
    const web = start(
      'pnpm',
      ['--filter', '@repo/web', 'exec', 'next', 'start', '-p', String(webPort)],
      env,
      {
        onStderr: (text) => {
          missingMessages += countMissingMessages(text);
        },
      }
    );
    await waitForHttp(`${baseUrl}/api/health`, 'next start', 120_000, web);

    if (serveOnly) {
      console.log(
        `E2E stack ready: web ${baseUrl}, PostgREST ${supabaseUrl}/rest/v1 (Ctrl+C to stop)`
      );
      await new Promise(() => {});
    }
    await run(
      'pnpm',
      [
        'exec',
        'playwright',
        'test',
        '-c',
        itemModel
          ? 'apps/web/e2e/item-model/playwright.config.ts'
          : 'apps/web/e2e/playwright.config.ts',
        ...(shard ? [`--shard=${shard}`] : []),
        ...playwrightArgs,
      ],
      {
        ...env,
        E2E_BASE_URL: baseUrl,
      }
    );
    if (missingMessages > 0) {
      throw new Error(
        `next start logged MISSING_MESSAGE ${missingMessages} times; a page's client message scope is missing a namespace (apps/web/src/lib/client-messages.ts)`
      );
    }
    exitCode = 0;
  } catch (err) {
    console.error(
      sanitizeLogText(err instanceof Error ? err.message : String(err))
    );
  } finally {
    cleanup();
  }
  process.exit(exitCode);
}

if (isMain(import.meta.url)) {
  await main();
}
