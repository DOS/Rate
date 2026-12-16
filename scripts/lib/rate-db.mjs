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

// Supabase-shaped fixture: API roles (authenticator is PostgREST's login
// role, the only member of rate_worker), auth.uid() from request.jwt.claims,
// and the prod extension placement (uuid-ossp in `extensions`, pg_trgm in
// `sign`, neither on the default search_path and neither usable by anon).
export const BOOTSTRAP_SQL = `CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role;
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
  CREATE TABLE dosafe.threat_intel (entity_hash text, risk_score int, category text, source text);`;

// Restores superuser authority, session GUC defaults (search_path, lock_timeout,
// role, request.jwt.claims, plan_cache_mode), prepared statements, advisory
// locks, temp tables, and `psql` `ON_ERROR_STOP` between batched migration
// passes so a single piped `psql` session isolates session state just like
// separate `psql` spawns, while failing immediately if a migration leaves an
// uncommitted `BEGIN` open.
export const SESSION_RESET_SQL =
  'RESET ROLE;\nRESET SESSION AUTHORIZATION;\nDISCARD ALL;\n\\set ON_ERROR_STOP 1';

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
const DEFAULT_MIGRATION_TIMEOUT_MS = 180_000;
const MAX_BUFFER_BYTES = 256 * 1024 * 1024;
const DEFAULT_BATCH_MAX_BUFFER_BYTES = 16 * 1024 * 1024;
const MAX_SLEEP_MS = 60_000;
const DEFAULT_ERROR_MAX_LEN = 4_000;
const MAX_MARKER_LABEL_LEN = 200;
const STEP_MARKER_LINE_RE = /^=== MIGRATION \[(\d+)\] [^\r\n]* ===\r?$/gm;
const BATCH_COMPLETE_LINE_RE =
  /^=== RATE_DB_BATCH_COMPLETE \[(\d+)\] ===\r?$/gm;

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

  const rawMigrationTimeoutMs = readOwnProp(
    config,
    'migrationTimeoutMs',
    'startRateDb config'
  );
  const migrationTimeoutMs =
    rawMigrationTimeoutMs === undefined
      ? Math.min(
          MAX_TIMEOUT_MS,
          Math.max(runTimeoutMs, DEFAULT_MIGRATION_TIMEOUT_MS)
        )
      : assertSafePositiveInt(
          rawMigrationTimeoutMs,
          MAX_TIMEOUT_MS,
          'migrationTimeoutMs'
        );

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
    migrationTimeoutMs,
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

export function docker(args, options = {}, spawnSyncImpl = spawnSync) {
  if (typeof spawnSyncImpl !== 'function') {
    throw new TypeError('spawnSyncImpl must be a function');
  }
  const safeArgs = validateDockerArgs(args);
  const safeOptions = validateDockerOptions(options);
  const result = spawnSyncImpl('docker', safeArgs, safeOptions);
  if (!result || result.error || result.status !== 0) {
    const rawMsg =
      result?.error?.message ||
      (typeof result?.stderr === 'string' && result.stderr) ||
      (typeof result?.stdout === 'string' && result.stdout) ||
      `docker exited with status ${String(result?.status)}`;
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

// Keep `\warn` marker labels strictly within safe ASCII identifier/punctuation
// characters (no `:`, `\`, quotes, backticks, or `$`) so `psql`'s meta-command
// scanner can never evaluate shell backticks or `:var` interpolations.
export function sanitizeMarkerLabel(label) {
  if (typeof label !== 'string') return 'step';
  const cleaned = stripLoneSurrogates(label)
    .replace(/[^a-zA-Z0-9._()/ -]/g, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, MAX_MARKER_LABEL_LEN);
  return cleaned.length > 0 ? cleaned : 'step';
}

export function normalizeSqlBody(rawSql, label = 'SQL body') {
  const valid = validateSqlInput(rawSql, label);
  const withoutBom =
    valid.length > 0 && valid.charCodeAt(0) === 0xfeff ? valid.slice(1) : valid;
  // A guaranteed trailing newline closes any final `--` single-line comment, and
  // a standalone `;` terminates any final SQL statement missing a semicolon.
  const withNewline = withoutBom.endsWith('\n')
    ? withoutBom
    : `${withoutBom}\n`;
  return `${withNewline};\n`;
}

function buildBusinessClaimsPrereqBlock() {
  if (
    BUSINESS_CLAIMS_PREREQ_SQL.includes('$rate_db_business_claims_prereq$') ||
    BUSINESS_CLAIMS_PREREQ_SQL.includes('$rate_db_business_claims_sql$')
  ) {
    throw new Error(
      'BUSINESS_CLAIMS_PREREQ_SQL contains reserved dollar-quote delimiter'
    );
  }
  return `DO $rate_db_business_claims_prereq$
BEGIN
  IF to_regclass('rate.business_claims') IS NULL THEN
    EXECUTE $rate_db_business_claims_sql$
${BUSINESS_CLAIMS_PREREQ_SQL}
    $rate_db_business_claims_sql$;
  END IF;
END
$rate_db_business_claims_prereq$;`;
}

export function buildMigrationBatchStream(options = {}) {
  if (!isPlainObject(options)) {
    throw new TypeError('buildMigrationBatchStream options must be a plain object');
  }
  assertNoForbiddenOwnKeys(options, 'buildMigrationBatchStream options');

  const rawMigrations = readOwnProp(
    options,
    'migrations',
    'buildMigrationBatchStream options'
  );
  const safeMigrations = validateMigrationsList(
    rawMigrations === undefined ? [] : rawMigrations
  );

  const rawPasses = readOwnProp(
    options,
    'passes',
    'buildMigrationBatchStream options'
  );
  const safePasses =
    rawPasses === undefined
      ? 1
      : assertSafePositiveInt(rawPasses, MAX_PASSES, 'passes');

  const rawIncludeBootstrap = readOwnProp(
    options,
    'includeBootstrap',
    'buildMigrationBatchStream options'
  );
  if (
    rawIncludeBootstrap !== undefined &&
    typeof rawIncludeBootstrap !== 'boolean'
  ) {
    throw new TypeError('includeBootstrap must be a boolean');
  }
  const includeBootstrap = rawIncludeBootstrap ?? true;

  const steps = [];
  const chunks = [];
  const pushStep = (step, sqlBody, sqlLabel) => {
    const index = steps.length;
    const safeLabel = sanitizeMarkerLabel(step.label);
    steps.push({
      index,
      kind: step.kind,
      name: step.name,
      pass: step.pass,
      label: safeLabel,
    });
    chunks.push(
      `\\warn === MIGRATION [${index}] ${safeLabel} ===\n` +
        normalizeSqlBody(sqlBody, sqlLabel) +
        `${SESSION_RESET_SQL}\n`
    );
  };

  if (includeBootstrap) {
    pushStep(
      { kind: 'bootstrap', name: 'bootstrap', pass: 1, label: 'bootstrap' },
      BOOTSTRAP_SQL,
      'bootstrap SQL'
    );
  }

  for (let i = 0; i < safeMigrations.length; i += 1) {
    const m = safeMigrations[i];
    if (m.name === BUSINESS_PROFILES_MIGRATION) {
      pushStep(
        {
          kind: 'prereq',
          name: m.name,
          pass: 1,
          label: `${m.name} (prereq)`,
        },
        buildBusinessClaimsPrereqBlock(),
        `${m.name} prerequisite SQL`
      );
    }
    for (let pass = 1; pass <= safePasses; pass += 1) {
      pushStep(
        {
          kind: 'migration',
          name: m.name,
          pass,
          label: `${m.name} (pass ${pass})`,
        },
        m.sql,
        `migrations[${i}].sql`
      );
    }
  }

  chunks.push(`\\warn === RATE_DB_BATCH_COMPLETE [${steps.length}] ===\n`);

  return { stream: chunks.join(''), steps };
}

export function hasMigrationBatchCompletionMarker(stderr, stepCount) {
  if (
    typeof stderr !== 'string' ||
    !isSafeIntInRange(stepCount, 0, MAX_MIGRATIONS * MAX_PASSES + 2)
  ) {
    return false;
  }
  const matches = [...stderr.matchAll(BATCH_COMPLETE_LINE_RE)];
  return matches.some((m) => Number(m[1]) === stepCount);
}

function extractRelevantErrorSnippet(text) {
  const trimmed = text.trim();
  if (!trimmed) return '';
  if (trimmed.length <= DEFAULT_ERROR_MAX_LEN) return trimmed;
  const errMatch = /(?:^|\n)[^\n]*\b(?:ERROR|FATAL|PANIC):/.exec(trimmed);
  if (errMatch) {
    const start = errMatch.index === 0 ? 0 : errMatch.index + 1;
    return trimmed.slice(start);
  }
  return trimmed.slice(-DEFAULT_ERROR_MAX_LEN);
}

export function parseMigrationBatchFailure({ result, steps } = {}) {
  const safeSteps = Array.isArray(steps) ? steps : [];
  const stderr = typeof result?.stderr === 'string' ? result.stderr : '';
  const stdout = typeof result?.stdout === 'string' ? result.stdout : '';
  const spawnErrMsg =
    typeof result?.error?.message === 'string' ? result.error.message.trim() : '';

  const matches = [...stderr.matchAll(STEP_MARKER_LINE_RE)];
  const lastMatch = matches.at(-1) ?? null;

  let step = null;
  let stepStderr = '';
  if (lastMatch) {
    const idx = Number(lastMatch[1]);
    if (Number.isSafeInteger(idx) && idx >= 0 && idx < safeSteps.length) {
      step = safeSteps[idx];
    }
    stepStderr = extractRelevantErrorSnippet(
      stderr
        .slice(lastMatch.index + lastMatch[0].length)
        .replace(BATCH_COMPLETE_LINE_RE, '')
    );
  } else {
    stepStderr = extractRelevantErrorSnippet(
      stderr.replace(BATCH_COMPLETE_LINE_RE, '')
    );
  }

  const cleanStdout = extractRelevantErrorSnippet(
    stdout.replace(STEP_MARKER_LINE_RE, '').replace(BATCH_COMPLETE_LINE_RE, '')
  );

  const prematureSuccess =
    result?.status === 0 &&
    !result?.error &&
    !hasMigrationBatchCompletionMarker(stderr, safeSteps.length);

  let rawDetail = '';
  if (prematureSuccess) {
    const baseMsg = `psql exited early before completing batch (${matches.length}/${safeSteps.length} steps started)`;
    rawDetail = stepStderr ? `${baseMsg}: ${stepStderr}` : baseMsg;
  } else if (spawnErrMsg && stepStderr) {
    rawDetail = `${spawnErrMsg}: ${stepStderr}`;
  } else if (spawnErrMsg) {
    rawDetail = spawnErrMsg;
  } else if (stepStderr) {
    rawDetail = stepStderr;
  } else if (cleanStdout) {
    rawDetail = cleanStdout;
  } else {
    rawDetail = `docker exited with status ${String(result?.status)}`;
  }

  const msg = sanitizeErrorText(rawDetail);
  if (!step || step.kind === 'bootstrap') {
    return msg;
  }
  if (step.kind === 'prereq') {
    return `${step.name} prerequisite (rate.business_claims) failed: ${msg}`;
  }
  return `${step.name} failed on pass ${step.pass}: ${msg}`;
}

function validateStartRateDbRuntime(runtime = {}) {
  if (runtime === undefined) {
    return { spawnSyncImpl: spawnSync, sleepImpl: sleep, nowImpl: Date.now };
  }
  if (!isPlainObject(runtime)) {
    throw new TypeError('startRateDb runtime must be a plain object');
  }
  assertNoForbiddenOwnKeys(runtime, 'startRateDb runtime');

  const rawSpawnSync = readOwnProp(
    runtime,
    'spawnSyncImpl',
    'startRateDb runtime'
  );
  const spawnSyncImpl = rawSpawnSync === undefined ? spawnSync : rawSpawnSync;
  if (typeof spawnSyncImpl !== 'function') {
    throw new TypeError('startRateDb runtime.spawnSyncImpl must be a function');
  }

  const rawSleep = readOwnProp(runtime, 'sleepImpl', 'startRateDb runtime');
  const sleepImpl = rawSleep === undefined ? sleep : rawSleep;
  if (typeof sleepImpl !== 'function') {
    throw new TypeError('startRateDb runtime.sleepImpl must be a function');
  }

  const rawNow = readOwnProp(runtime, 'nowImpl', 'startRateDb runtime');
  const nowImpl = rawNow === undefined ? Date.now : rawNow;
  if (typeof nowImpl !== 'function') {
    throw new TypeError('startRateDb runtime.nowImpl must be a function');
  }

  return { spawnSyncImpl, sleepImpl, nowImpl };
}

/**
 * Starts the container and applies the migrations (each `passes` times, to
 * prove idempotency) in a single batched `psql` stream (`<= 2` `docker exec`
 * calls per DB boot). `runArgs` are extra `docker run` flags such as
 * `--network`. Returns helpers bound to the container; call `stop()` in a
 * finally block. A timed-out `docker run` may still have created the
 * container, so `stop()` is safe to call after any failure.
 */
export function startRateDb(config, runtime = {}) {
  const {
    name,
    runArgs,
    passes,
    readyTimeoutMs,
    runTimeoutMs,
    migrationTimeoutMs,
    migrations: validatedMigrations,
  } = validateStartRateDbConfig(config);
  const { spawnSyncImpl, sleepImpl, nowImpl } =
    validateStartRateDbRuntime(runtime);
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
      { input: safeInput },
      spawnSyncImpl
    );
  };
  const asRole = (role, query) => {
    const safeRole = validateSqlRole(role);
    const safeQuery = validateSqlInput(query, 'asRole query');
    return sql(`SET ROLE ${safeRole}; ${safeQuery}; RESET ROLE;`);
  };
  const stop = () =>
    spawnSyncImpl('docker', ['rm', '--force', name], { timeout: 30_000 });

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
    },
    spawnSyncImpl
  );
  const deadline = nowImpl() + readyTimeoutMs;
  for (;;) {
    const logs = spawnSyncImpl('docker', ['logs', name], {
      encoding: 'utf8',
      timeout: 5_000,
    });
    const boots =
      `${logs?.stdout ?? ''}\n${logs?.stderr ?? ''}`.match(
        /database system is ready to accept connections/g
      )?.length ?? 0;
    if (boots >= 2) {
      const remainingMs = deadline - nowImpl();
      if (!Number.isFinite(remainingMs) || remainingMs <= 0) {
        throw new Error('temporary PostgreSQL did not become ready');
      }
      const ready = spawnSyncImpl(
        'docker',
        [
          'exec',
          name,
          'sh',
          '-c',
          'until pg_isready -U postgres >/dev/null 2>&1; do sleep 0.1; done',
        ],
        {
          timeout: Math.min(
            MAX_TIMEOUT_MS,
            Math.max(1, Math.trunc(remainingMs))
          ),
        }
      );
      if (!ready || ready.error || ready.status !== 0) {
        throw new Error('temporary PostgreSQL did not become ready');
      }
      break;
    }
    if (nowImpl() >= deadline)
      throw new Error('temporary PostgreSQL did not become ready');
    sleepImpl(250);
  }

  const { stream, steps } = buildMigrationBatchStream({
    migrations,
    passes,
    includeBootstrap: true,
  });
  const batchArgs = validateDockerArgs([
    'exec',
    '-i',
    name,
    'psql',
    '-XqAt',
    '-v',
    'ON_ERROR_STOP=1',
    '-U',
    'postgres',
  ]);
  const batchOptions = validateDockerOptions({
    input: stream,
    encoding: 'utf8',
    timeout: migrationTimeoutMs,
    maxBuffer: DEFAULT_BATCH_MAX_BUFFER_BYTES,
  });
  const batchResult = spawnSyncImpl('docker', batchArgs, batchOptions);
  if (
    !batchResult ||
    batchResult.error ||
    batchResult.status !== 0 ||
    !hasMigrationBatchCompletionMarker(batchResult.stderr, steps.length)
  ) {
    throw new Error(
      parseMigrationBatchFailure({ result: batchResult, steps })
    );
  }

  return { sql, asRole, stop };
}
