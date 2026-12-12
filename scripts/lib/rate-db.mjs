// Throwaway PostgreSQL 17 container shaped like the shared Supabase project,
// with every file in supabase/migrations applied. Shared by the migration
// replay test and the browser E2E stack. Needs Docker.

import { spawnSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const repoRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
  '..'
);

// Migrations the throwaway database cannot apply, and the test that covers each
// instead (the same list DOS/DOS.Me keeps in scripts/migration/test-rate-schema-replay.mjs).
export const NOT_REPLAYED = new Map([
  [
    '20261025090000_rate_product_images_bucket.sql',
    'needs the Supabase storage schema; covered by DOS/DOS.Me scripts/ci/rate-product-images-bucket.integration.test.mjs',
  ],
]);

export const BUSINESS_PROFILES_MIGRATION =
  '20270103230000_rate_business_profiles_and_listings.sql';

// Exact production shape of rate.business_claims from DOS/DOS.Me
// 20270102000000_rate_sellers_views_reviews_gamification_main_sync.sql
// (not yet mirrored into DOS/Rate because its sellers rating criteria are not
// yet synced into packages/shared-data). Applied conditionally right before
// 20270103230000_rate_business_profiles_and_listings.sql only when
// rate.business_claims does not exist yet.
export const BUSINESS_CLAIMS_PREREQ_SQL = `
CREATE TABLE IF NOT EXISTS rate.business_claims (
  id                      uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  item_id                 uuid NOT NULL REFERENCES rate.items(id) ON DELETE CASCADE,
  merchant_id             uuid REFERENCES rate.merchants(id) ON DELETE SET NULL,
  claimant_user_id        uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  business_email          text,
  verification_method     text NOT NULL DEFAULT 'domain_email',
  verification_token_hash text,
  status                  text NOT NULL DEFAULT 'pending',
  verified_at             timestamptz,
  revoked_at              timestamptz,
  reviewed_by             text,
  metadata                jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at              timestamptz NOT NULL DEFAULT now(),
  updated_at              timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT business_claims_method_check CHECK (
    verification_method IN ('domain_email', 'dns_txt', 'platform_oauth', 'manual_docs')
  ),
  CONSTRAINT business_claims_status_check CHECK (
    status IN ('pending', 'verified', 'rejected', 'revoked')
  ),
  CONSTRAINT business_claims_email_len CHECK (
    business_email IS NULL OR char_length(business_email) <= 320
  ),
  CONSTRAINT business_claims_metadata_object CHECK (jsonb_typeof(metadata) = 'object')
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_rate_business_claims_verified_item
  ON rate.business_claims (item_id)
  WHERE status = 'verified';

CREATE INDEX IF NOT EXISTS idx_rate_business_claims_item
  ON rate.business_claims (item_id, status);

CREATE INDEX IF NOT EXISTS idx_rate_business_claims_claimant
  ON rate.business_claims (claimant_user_id, status);

CREATE INDEX IF NOT EXISTS idx_rate_business_claims_merchant
  ON rate.business_claims (merchant_id)
  WHERE merchant_id IS NOT NULL;

ALTER TABLE rate.business_claims ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE rate.business_claims FROM PUBLIC, anon, authenticated, authenticator, rate_worker, service_role;
GRANT SELECT (
  id,
  item_id,
  merchant_id,
  claimant_user_id,
  business_email,
  verification_method,
  status,
  verified_at,
  revoked_at,
  created_at,
  updated_at
) ON TABLE rate.business_claims TO authenticated;
GRANT ALL ON TABLE rate.business_claims TO service_role;

DROP POLICY IF EXISTS "Business claimants can view own claims" ON rate.business_claims;
CREATE POLICY "Business claimants can view own claims"
  ON rate.business_claims
  FOR SELECT
  TO authenticated
  USING (claimant_user_id = (SELECT auth.uid()));

DROP POLICY IF EXISTS "Service role manages business_claims" ON rate.business_claims;
CREATE POLICY "Service role manages business_claims"
  ON rate.business_claims
  FOR ALL
  TO service_role
  USING (true)
  WITH CHECK (true);
`;

// eslint-disable-next-line no-control-regex
const CONTROL_CHAR_RE = /[\u0000-\u001F\u007F-\u009F]/;
// eslint-disable-next-line no-control-regex
const NON_WS_CONTROL_CHAR_RE =
  /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/;
// eslint-disable-next-line no-control-regex
const NON_WS_CONTROL_CHAR_GLOBAL_RE =
  /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/g;

const CONTAINER_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/;
const SQL_ROLE_RE = /^[a-zA-Z_][a-zA-Z0-9_$]{0,62}$/;
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const ALLOWED_ENCODINGS = new Set(['utf8', 'utf-8']);

const MAX_DOCKER_ARGS = 256;
const MAX_RUN_ARGS = 64;
const MAX_PASSES = 20;
const MAX_MIGRATIONS = 10_000;
const MAX_TIMEOUT_MS = 600_000;
const MAX_BUFFER_BYTES = 256 * 1024 * 1024;
const MAX_SLEEP_MS = 60_000;
const DEFAULT_ERROR_MAX_LEN = 4_000;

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

function assertNoForbiddenOwnKeys(obj, label) {
  let keys;
  try {
    keys = Reflect.ownKeys(obj);
  } catch {
    throw new TypeError(`${label} cannot be inspected`);
  }
  for (const key of keys) {
    if (typeof key === 'string' && FORBIDDEN_KEYS.has(key)) {
      throw new TypeError(`${label} contains forbidden key: ${key}`);
    }
  }
}

function readOwnProp(obj, key, label) {
  try {
    if (!Object.prototype.hasOwnProperty.call(obj, key)) return undefined;
    return obj[key];
  } catch {
    throw new TypeError(`${label}.${key} threw while reading`);
  }
}

function isSafeIntInRange(value, min, max) {
  return (
    typeof value === 'number' &&
    !Object.is(value, -0) &&
    Number.isSafeInteger(value) &&
    value >= min &&
    value <= max
  );
}

function assertSafePositiveInt(value, max, label) {
  if (!isSafeIntInRange(value, 1, max)) {
    throw new RangeError(
      `${label} must be a safe positive integer between 1 and ${max}`
    );
  }
  return value;
}

export function truncateSafe(value, maxLen) {
  if (typeof value !== 'string') {
    throw new TypeError('truncateSafe value must be a string');
  }
  if (!isSafeIntInRange(maxLen, 0, Number.MAX_SAFE_INTEGER)) {
    throw new RangeError(
      'truncateSafe maxLen must be a safe non-negative integer'
    );
  }
  if (maxLen === 0) return '';
  if (value.length <= maxLen) return value;
  const end =
    value.charCodeAt(maxLen - 1) >= 0xd800 &&
    value.charCodeAt(maxLen - 1) <= 0xdbff
      ? maxLen - 1
      : maxLen;
  return value.slice(0, end);
}

export function sanitizeErrorText(value, maxLen = DEFAULT_ERROR_MAX_LEN) {
  if (typeof value !== 'string') return '';
  const cleaned = stripLoneSurrogates(value).replace(
    NON_WS_CONTROL_CHAR_GLOBAL_RE,
    ''
  );
  return truncateSafe(cleaned, maxLen);
}

export function validateContainerName(name) {
  if (
    typeof name !== 'string' ||
    name.length === 0 ||
    hasControlOrLoneSurrogate(name) ||
    !CONTAINER_NAME_RE.test(name)
  ) {
    throw new TypeError(
      'container name must be a valid Docker name (1-128 chars, starting with alphanumeric)'
    );
  }
  return name;
}

export function validateSqlRole(role) {
  if (
    typeof role !== 'string' ||
    role.length === 0 ||
    hasControlOrLoneSurrogate(role) ||
    !SQL_ROLE_RE.test(role)
  ) {
    throw new TypeError('SQL role must be a valid PostgreSQL identifier');
  }
  return role;
}

export function validateSqlInput(input, label = 'SQL input') {
  if (typeof input !== 'string' || input.includes('\0')) {
    throw new TypeError(`${label} must be a string without null bytes`);
  }
  return input;
}

function validateStringArray(arr, { minLen, maxLen, allowEmptyItem, label }) {
  let isArr;
  try {
    isArr = Array.isArray(arr);
  } catch {
    throw new TypeError(`${label} must be an array`);
  }
  if (!isArr) {
    throw new TypeError(`${label} must be an array`);
  }
  assertNoForbiddenOwnKeys(arr, label);
  let length;
  try {
    length = arr.length;
  } catch {
    throw new TypeError(`${label} length cannot be read`);
  }
  if (!isSafeIntInRange(length, minLen, maxLen)) {
    throw new RangeError(
      `${label} length must be between ${minLen} and ${maxLen}`
    );
  }
  const out = [];
  for (let i = 0; i < length; i += 1) {
    let item;
    try {
      item = arr[i];
    } catch {
      throw new TypeError(`${label}[${i}] threw while reading`);
    }
    if (
      typeof item !== 'string' ||
      (!allowEmptyItem && item.length === 0) ||
      hasControlOrLoneSurrogate(item)
    ) {
      throw new TypeError(
        `${label}[${i}] must be a valid string without control characters or lone surrogates`
      );
    }
    out.push(item);
  }
  return out;
}

export function validateDockerArgs(args) {
  return validateStringArray(args, {
    minLen: 1,
    maxLen: MAX_DOCKER_ARGS,
    allowEmptyItem: true,
    label: 'docker args',
  });
}

export function validateDockerOptions(options = {}) {
  if (options === undefined) {
    return { encoding: 'utf8', timeout: 60_000 };
  }
  if (!isPlainObject(options)) {
    throw new TypeError('docker options must be a plain object');
  }
  assertNoForbiddenOwnKeys(options, 'docker options');

  const safe = {
    encoding: 'utf8',
    timeout: 60_000,
  };

  const timeout = readOwnProp(options, 'timeout', 'docker options');
  if (timeout !== undefined) {
    safe.timeout = assertSafePositiveInt(
      timeout,
      MAX_TIMEOUT_MS,
      'docker options.timeout'
    );
  }

  const input = readOwnProp(options, 'input', 'docker options');
  if (input !== undefined) {
    safe.input = validateSqlInput(input, 'docker options.input');
  }

  const encoding = readOwnProp(options, 'encoding', 'docker options');
  if (encoding !== undefined) {
    if (typeof encoding !== 'string' || !ALLOWED_ENCODINGS.has(encoding)) {
      throw new TypeError('docker options.encoding must be "utf8"');
    }
    safe.encoding = encoding;
  }

  const cwd = readOwnProp(options, 'cwd', 'docker options');
  if (cwd !== undefined) {
    if (
      typeof cwd !== 'string' ||
      cwd.length === 0 ||
      hasControlOrLoneSurrogate(cwd)
    ) {
      throw new TypeError(
        'docker options.cwd must be a non-empty string without control characters or lone surrogates'
      );
    }
    safe.cwd = cwd;
  }

  const maxBuffer = readOwnProp(options, 'maxBuffer', 'docker options');
  if (maxBuffer !== undefined) {
    safe.maxBuffer = assertSafePositiveInt(
      maxBuffer,
      MAX_BUFFER_BYTES,
      'docker options.maxBuffer'
    );
  }

  const env = readOwnProp(options, 'env', 'docker options');
  if (env !== undefined) {
    if (!isPlainObject(env)) {
      throw new TypeError('docker options.env must be a plain object');
    }
    assertNoForbiddenOwnKeys(env, 'docker options.env');
    const cleanEnv = Object.create(null);
    for (const key of Object.keys(env)) {
      if (hasControlOrLoneSurrogate(key)) {
        throw new TypeError('docker options.env contains invalid key');
      }
      const val = readOwnProp(env, key, 'docker options.env');
      if (val === undefined) continue;
      if (
        typeof val !== 'string' ||
        NON_WS_CONTROL_CHAR_RE.test(val) ||
        hasLoneSurrogate(val)
      ) {
        throw new TypeError(`docker options.env.${key} must be a valid string`);
      }
      cleanEnv[key] = val;
    }
    safe.env = cleanEnv;
  }

  return safe;
}

export function validateMigrationsList(migrations) {
  let isArr;
  try {
    isArr = Array.isArray(migrations);
  } catch {
    throw new TypeError('migrations must be an array');
  }
  if (!isArr) {
    throw new TypeError('migrations must be an array');
  }
  assertNoForbiddenOwnKeys(migrations, 'migrations');
  let length;
  try {
    length = migrations.length;
  } catch {
    throw new TypeError('migrations length cannot be read');
  }
  if (!isSafeIntInRange(length, 0, MAX_MIGRATIONS)) {
    throw new RangeError(
      `migrations length must be between 0 and ${MAX_MIGRATIONS}`
    );
  }
  const out = [];
  for (let i = 0; i < length; i += 1) {
    let entry;
    try {
      entry = migrations[i];
    } catch {
      throw new TypeError(`migrations[${i}] threw while reading`);
    }
    if (!isPlainObject(entry)) {
      throw new TypeError(`migrations[${i}] must be a plain object`);
    }
    assertNoForbiddenOwnKeys(entry, `migrations[${i}]`);
    const name = readOwnProp(entry, 'name', `migrations[${i}]`);
    if (
      typeof name !== 'string' ||
      name.length === 0 ||
      hasControlOrLoneSurrogate(name)
    ) {
      throw new TypeError(
        `migrations[${i}].name must be a non-empty string without control characters or lone surrogates`
      );
    }
    const sqlText = readOwnProp(entry, 'sql', `migrations[${i}]`);
    validateSqlInput(sqlText, `migrations[${i}].sql`);
    out.push({ name, sql: sqlText });
  }
  return out;
}

export function validateStartRateDbConfig(config) {
  if (!isPlainObject(config)) {
    throw new TypeError('startRateDb config must be a plain object');
  }
  assertNoForbiddenOwnKeys(config, 'startRateDb config');

  const name = validateContainerName(
    readOwnProp(config, 'name', 'startRateDb config')
  );

  const rawRunArgs = readOwnProp(config, 'runArgs', 'startRateDb config');
  const runArgs =
    rawRunArgs === undefined
      ? []
      : validateStringArray(rawRunArgs, {
          minLen: 0,
          maxLen: MAX_RUN_ARGS,
          allowEmptyItem: false,
          label: 'runArgs',
        });

  const rawPasses = readOwnProp(config, 'passes', 'startRateDb config');
  const passes =
    rawPasses === undefined
      ? 1
      : assertSafePositiveInt(rawPasses, MAX_PASSES, 'passes');

  const rawReadyTimeoutMs = readOwnProp(
    config,
    'readyTimeoutMs',
    'startRateDb config'
  );
  const readyTimeoutMs =
    rawReadyTimeoutMs === undefined
      ? 60_000
      : assertSafePositiveInt(
          rawReadyTimeoutMs,
          MAX_TIMEOUT_MS,
          'readyTimeoutMs'
        );

  const rawRunTimeoutMs = readOwnProp(
    config,
    'runTimeoutMs',
    'startRateDb config'
  );
  const runTimeoutMs =
    rawRunTimeoutMs === undefined
      ? 120_000
      : assertSafePositiveInt(rawRunTimeoutMs, MAX_TIMEOUT_MS, 'runTimeoutMs');

  const rawMigrations = readOwnProp(config, 'migrations', 'startRateDb config');
  const migrations =
    rawMigrations === undefined
      ? undefined
      : validateMigrationsList(rawMigrations);

  return {
    name,
    runArgs,
    passes,
    readyTimeoutMs,
    runTimeoutMs,
    migrations,
  };
}

export function readMigrations(
  migDir = path.join(repoRoot, 'supabase', 'migrations')
) {
  if (
    typeof migDir !== 'string' ||
    migDir.length === 0 ||
    hasControlOrLoneSurrogate(migDir)
  ) {
    throw new TypeError(
      'migDir must be a non-empty string without control characters or lone surrogates'
    );
  }
  return readdirSync(migDir)
    .filter((f) => f.endsWith('.sql') && !NOT_REPLAYED.has(f))
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
    .map((f) => ({ name: f, sql: readFileSync(path.join(migDir, f), 'utf8') }));
}

export function docker(args, options = {}) {
  const safeArgs = validateDockerArgs(args);
  const safeOptions = validateDockerOptions(options);
  const result = spawnSync('docker', safeArgs, safeOptions);
  if (result.error || result.status !== 0) {
    const rawMsg =
      result.error?.message ||
      (typeof result.stderr === 'string' && result.stderr) ||
      (typeof result.stdout === 'string' && result.stdout) ||
      `docker exited with status ${String(result.status)}`;
    throw new Error(sanitizeErrorText(rawMsg));
  }
  return typeof result.stdout === 'string' ? result.stdout.trim() : '';
}

const sleep = (ms) => {
  if (!isSafeIntInRange(ms, 0, MAX_SLEEP_MS)) {
    throw new RangeError(
      `sleep ms must be a safe integer between 0 and ${MAX_SLEEP_MS}`
    );
  }
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
};

/**
 * Starts the container and applies the migrations (each `passes` times, to
 * prove idempotency). `runArgs` are extra `docker run` flags such as
 * `--network`. Returns helpers bound to the container; call `stop()` in a
 * finally block. A timed-out `docker run` may still have created the
 * container, so `stop()` is safe to call after any failure.
 */
export function startRateDb(config) {
  const {
    name,
    runArgs,
    passes,
    readyTimeoutMs,
    runTimeoutMs,
    migrations: validatedMigrations,
  } = validateStartRateDbConfig(config);
  const migrations = validatedMigrations ?? readMigrations();

  const sql = (input) => {
    const safeInput = validateSqlInput(input, 'sql input');
    return docker(
      [
        'exec',
        '-i',
        name,
        'psql',
        '-XqAt',
        '-v',
        'ON_ERROR_STOP=1',
        '-U',
        'postgres',
      ],
      { input: safeInput }
    );
  };
  const asRole = (role, query) => {
    const safeRole = validateSqlRole(role);
    const safeQuery = validateSqlInput(query, 'asRole query');
    return sql(`SET ROLE ${safeRole}; ${safeQuery}; RESET ROLE;`);
  };
  const stop = () =>
    spawnSync('docker', ['rm', '--force', name], { timeout: 30_000 });

  docker(
    [
      'run',
      '--detach',
      '--rm',
      '--name',
      name,
      '-e',
      'POSTGRES_PASSWORD=local-test-only',
      ...runArgs,
      'postgres:17-alpine',
    ],
    {
      timeout: runTimeoutMs,
    }
  );
  const deadline = Date.now() + readyTimeoutMs;
  for (;;) {
    const logs = spawnSync('docker', ['logs', name], {
      encoding: 'utf8',
      timeout: 5_000,
    });
    const ready = spawnSync(
      'docker',
      ['exec', name, 'pg_isready', '-U', 'postgres'],
      { timeout: 5_000 }
    );
    const boots =
      `${logs.stdout ?? ''}\n${logs.stderr ?? ''}`.match(
        /database system is ready to accept connections/g
      )?.length ?? 0;
    if (boots >= 2 && ready.status === 0) break;
    if (Date.now() >= deadline)
      throw new Error('temporary PostgreSQL did not become ready');
    sleep(250);
  }

  // Supabase-shaped fixture: API roles (authenticator is PostgREST's login
  // role, the only member of rate_worker), auth.uid() from request.jwt.claims,
  // and the prod extension placement (uuid-ossp in `extensions`, pg_trgm in
  // `sign`, neither on the default search_path and neither usable by anon).
  sql(`CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role;
    CREATE ROLE authenticator NOINHERIT;
    CREATE SCHEMA auth;
    CREATE TABLE auth.users (id UUID PRIMARY KEY, email TEXT, email_confirmed_at TIMESTAMPTZ,
      phone_confirmed_at TIMESTAMPTZ, is_anonymous BOOLEAN NOT NULL DEFAULT false,
      created_at TIMESTAMPTZ DEFAULT now());
    CREATE FUNCTION auth.uid() RETURNS UUID LANGUAGE sql STABLE AS $$
      SELECT NULLIF(NULLIF(current_setting('request.jwt.claims', true), '')::jsonb ->> 'sub', '')::uuid
    $$;
    CREATE SCHEMA extensions;
    CREATE EXTENSION IF NOT EXISTS "uuid-ossp" SCHEMA extensions;
    CREATE SCHEMA sign;
    CREATE EXTENSION IF NOT EXISTS pg_trgm SCHEMA sign;
    CREATE SCHEMA dosafe;
    CREATE TABLE dosafe.threat_intel (entity_hash text, risk_score int, category text, source text);`);

  for (const m of migrations) {
    if (
      m.name === BUSINESS_PROFILES_MIGRATION &&
      sql(`SELECT to_regclass('rate.business_claims') IS NULL;`) === 't'
    ) {
      try {
        sql(BUSINESS_CLAIMS_PREREQ_SQL);
      } catch (err) {
        const msg = sanitizeErrorText(err instanceof Error ? err.message : '');
        throw new Error(
          `${m.name} prerequisite (rate.business_claims) failed: ${msg}`
        );
      }
    }
    for (let pass = 1; pass <= passes; pass++) {
      try {
        sql(m.sql);
      } catch (err) {
        const msg = sanitizeErrorText(err instanceof Error ? err.message : '');
        throw new Error(`${m.name} failed on pass ${pass}: ${msg}`);
      }
    }
  }

  return { sql, asRole, stop };
}
