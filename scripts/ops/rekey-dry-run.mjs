#!/usr/bin/env node
// Read-only re-key dry run (DOS/Rate#1441, #1407; decisions in
// Docs/Proposals/2026-10-30-rekey-decisions.md). For JOY or the DB owner to run:
// it lists the masters whose stored model_key no longer matches what the current
// normalizer gives for their own listings' titles, plus the watch keys #1407
// would respell, with the listings and price rows each change would move, and
// prints a proposed old -> new mapping. It writes nothing.
//
// It also lists, for a master that keeps its key, the minority of its listings
// that key elsewhere and would leave it, per target key (#1491 c, d: 5G iPads
// under a key that stays Wi-Fi, other RAM under a MacBook key). Point --normalizer
// at a build of the branch whose keys are being weighed.
//
// Read-only by construction:
// - one psql session reads everything inside BEGIN READ ONLY ... ROLLBACK, and
//   PGOPTIONS asks for default_transaction_read_only as well (a pooler may drop
//   startup options; the READ ONLY transaction does not depend on them);
// - the first statements in that transaction are a guard: psql runs the data reads
//   (\if) only when the transaction is read-only and the role is no superuser and
//   holds no INSERT, UPDATE, DELETE or TRUNCATE on the tables it reads (table or
//   column grants), and this script checks the same row again and stops the session.
//   A role that could write is refused unless --allow-write-capable-role is given;
//   the transaction stays read-only either way.
// The connection string comes from REKEY_DATABASE_URL. It is handed to psql as PG*
// environment variables, never on the command line, and never printed.
//
// Usage (build the normalizer first: pnpm --filter @repo/crawlers build):
//   REKEY_DATABASE_URL=postgresql://readonly_user:...@host:5432/postgres \
//     node scripts/ops/rekey-dry-run.mjs [--json] [--normalizer <path>]
//
// For Rate Services' rate_worker session, which reads through PostgREST and cannot
// log in to Postgres: --via-postgrest reads with GET requests only (see below).
//   REKEY_SUPABASE_URL=... REKEY_SUPABASE_ANON_KEY=... REKEY_SUPABASE_ACCESS_TOKEN=... \
//     node scripts/ops/rekey-dry-run.mjs --via-postgrest [--json] [--normalizer <path>]
//
// Not covered: listings with no master (cluster_id NULL), and rate.items, whose
// Item follows its masters' keys through the M1 sync trigger once they are re-keyed.

import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

import { isMain } from './lib.mjs';

export const ENV_URL = 'REKEY_DATABASE_URL';
export const READ_TABLES = [
  'rate.master_products',
  'rate.products',
  'rate.price_history',
];

const CONTROL_CHAR_RE = /[\u0000-\u001F\u007F-\u009F]/;
const CONTROL_CHAR_GLOBAL_RE = /[\u0000-\u001F\u007F-\u009F]/g;
const FORBIDDEN_JSON_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const MAX_PAGE_SIZE = 100_000;
const SAFE_TABLE_RE = /^[a-z_][a-z0-9_]*$/;
const NON_NEG_INT_STR_RE = /^(?:0|[1-9]\d*)$/;
const POS_INT_STR_RE = /^[1-9]\d*$/;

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

export function sanitizeText(value) {
  if (typeof value !== 'string') return '';
  return stripLoneSurrogates(value).replace(CONTROL_CHAR_GLOBAL_RE, '');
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

function parseSafeJson(text) {
  if (
    typeof text !== 'string' ||
    text.includes('\u0000') ||
    hasLoneSurrogate(text)
  ) {
    throw new Error('malformed JSON payload');
  }
  return JSON.parse(text, (key, value) =>
    FORBIDDEN_JSON_KEYS.has(key) ? undefined : value
  );
}

export function parseRowCount(value) {
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value) || value < 0 || Object.is(value, -0)) {
      return 0;
    }
    return value;
  }
  if (typeof value === 'string') {
    if (hasControlOrLoneSurrogate(value)) return 0;
    const trimmed = value.trim();
    if (!NON_NEG_INT_STR_RE.test(trimmed)) return 0;
    const n = Number(trimmed);
    if (!Number.isSafeInteger(n) || String(n) !== trimmed) return 0;
    return n;
  }
  return 0;
}

export function parsePageSize(value) {
  if (
    typeof value !== 'number' ||
    !Number.isSafeInteger(value) ||
    Object.is(value, -0) ||
    value < 1 ||
    value > MAX_PAGE_SIZE
  ) {
    throw new RangeError(
      `pageSize must be a safe integer in [1, ${MAX_PAGE_SIZE}]`
    );
  }
  return value;
}

function parsePortString(value) {
  if (
    typeof value !== 'string' ||
    hasControlOrLoneSurrogate(value) ||
    !POS_INT_STR_RE.test(value)
  ) {
    return null;
  }
  const n = Number(value);
  if (!Number.isSafeInteger(n) || n < 1 || n > 65535 || String(n) !== value) {
    return null;
  }
  return value;
}

function parseConnectTimeout(value) {
  if (
    typeof value !== 'string' ||
    hasControlOrLoneSurrogate(value) ||
    !NON_NEG_INT_STR_RE.test(value)
  ) {
    return null;
  }
  const n = Number(value);
  if (!Number.isSafeInteger(n) || n < 0 || String(n) !== value) {
    return null;
  }
  return value;
}

function safeAddCount(a, b) {
  const sum = a + b;
  return Number.isSafeInteger(sum) ? sum : Number.MAX_SAFE_INTEGER;
}

function isValidRowId(value) {
  if (typeof value === 'string') {
    return value.length > 0 && !hasControlOrLoneSurrogate(value);
  }
  if (typeof value === 'number') {
    return Number.isSafeInteger(value) && !Object.is(value, -0);
  }
  return false;
}

const tableList = READ_TABLES.map((t) => `'${t}'`).join(', ');

const writableTables = `(SELECT coalesce(json_agg(t), '[]'::json) FROM unnest(ARRAY[${tableList}]) AS t
                 WHERE has_table_privilege(current_user, t, 'INSERT, UPDATE, DELETE, TRUNCATE')
                    OR has_any_column_privilege(current_user, t, 'INSERT, UPDATE'))`;
const superuser =
  '(SELECT rolsuper FROM pg_roles WHERE rolname = current_user)';

/**
 * The session's statements: the read-only transaction, then the guard, twice. psql
 * itself decides first (\gset, \if): it runs the data reads only when the
 * transaction is read-only and, unless the psql variable allow_write is on, the role
 * cannot write. The guard row also goes to this script, which checks it again and
 * stops the session. The whole script is sent at once, so nothing depends on when
 * psql flushes its output. Each row is one tagged JSON line, so a large table streams
 * instead of building one value.
 */
export const GUARD_SQL = [
  'BEGIN READ ONLY;',
  `SELECT current_setting('transaction_read_only') = 'on'
    AND (:'allow_write' = 'on' OR (NOT coalesce(${superuser}, true)
         AND json_array_length(${writableTables}) = 0)) AS guard_ok \\gset`,
  `SELECT 'guard' || chr(9) || json_build_object(
    'read_only', current_setting('transaction_read_only'),
    'superuser', ${superuser},
    'writable', ${writableTables})::text;`,
].join('\n');

export const DATA_SQL = [
  '\\if :guard_ok',
  `SELECT 'master' || chr(9) || json_build_object('id', id, 'model_key', model_key, 'status', status, 'entity_type', entity_type)::text
    FROM rate.master_products;`,
  `SELECT 'listing' || chr(9) || json_build_object('id', id, 'master_id', cluster_id, 'title', title)::text
    FROM rate.products WHERE cluster_id IS NOT NULL;`,
  `SELECT 'price' || chr(9) || json_build_object('product_id', product_id, 'rows', count(*))::text
    FROM rate.price_history GROUP BY product_id;`,
  '\\endif',
  'ROLLBACK;',
].join('\n');

export const SESSION_SQL = `${GUARD_SQL}\n${DATA_SQL}`;

/**
 * Throws unless the transaction is read-only and, without the override, the role
 * cannot write. Returns a one-line note about the role.
 */
export function checkReadOnly(guard, rawOptions = {}) {
  let readOnly;
  let superuserFlag;
  let rawWritable;
  try {
    if (!isPlainObject(guard)) {
      throw new Error(
        'refusing to run: the session is not read-only (transaction_read_only is not on)'
      );
    }
    readOnly = Object.hasOwn(guard, 'read_only') ? guard.read_only : undefined;
    superuserFlag = Object.hasOwn(guard, 'superuser')
      ? guard.superuser
      : undefined;
    rawWritable = Object.hasOwn(guard, 'writable') ? guard.writable : undefined;
  } catch (err) {
    if (err instanceof Error && err.message.startsWith('refusing to run:')) {
      throw err;
    }
    throw new Error(
      'refusing to run: the session is not read-only (transaction_read_only is not on)'
    );
  }
  if (readOnly !== 'on') {
    throw new Error(
      'refusing to run: the session is not read-only (transaction_read_only is not on)'
    );
  }
  let allowWriteCapableRole = false;
  if (rawOptions !== undefined && isPlainObject(rawOptions)) {
    try {
      allowWriteCapableRole = rawOptions.allowWriteCapableRole === true;
    } catch {
      allowWriteCapableRole = false;
    }
  }
  if (!Array.isArray(rawWritable)) {
    throw new Error(
      'refusing to run: malformed read-only guard (writable is not an array)'
    );
  }
  const writable = [];
  for (let i = 0; i < rawWritable.length; i += 1) {
    if (!(i in rawWritable) || typeof rawWritable[i] !== 'string') {
      throw new Error(
        'refusing to run: malformed read-only guard (writable entry is not a string)'
      );
    }
    writable.push(sanitizeText(rawWritable[i]));
  }
  if (typeof superuserFlag !== 'boolean') {
    throw new Error(
      'refusing to run: malformed read-only guard (superuser is not a boolean)'
    );
  }
  const capable = superuserFlag === true || writable.length > 0;
  if (capable && !allowWriteCapableRole) {
    throw new Error(
      `refusing to run: the role can write (${superuserFlag ? 'superuser' : writable.join(', ')}). ` +
        'Use a SELECT-only role, or pass --allow-write-capable-role (the transaction stays read-only).'
    );
  }
  return capable
    ? 'role can write; transaction forced read-only'
    : 'SELECT-only role';
}

/** libpq URL query parameters and the environment variables that carry them. */
export const URL_PARAMS = Object.freeze(
  Object.assign(Object.create(null), {
    host: 'PGHOST',
    hostaddr: 'PGHOSTADDR',
    port: 'PGPORT',
    user: 'PGUSER',
    dbname: 'PGDATABASE',
    sslmode: 'PGSSLMODE',
    sslrootcert: 'PGSSLROOTCERT',
    sslcert: 'PGSSLCERT',
    sslkey: 'PGSSLKEY',
    sslcrl: 'PGSSLCRL',
    sslnegotiation: 'PGSSLNEGOTIATION',
    channel_binding: 'PGCHANNELBINDING',
    connect_timeout: 'PGCONNECT_TIMEOUT',
    application_name: 'PGAPPNAME',
    target_session_attrs: 'PGTARGETSESSIONATTRS',
  })
);

/**
 * The connection string as libpq environment variables, so it never sits on a
 * command line. Throws a message that names no part of it.
 */
export function pgEnvFromUrl(url) {
  if (typeof url !== 'string' || !url || hasControlOrLoneSurrogate(url)) {
    throw new Error(`${ENV_URL} is not a valid postgresql:// URL`);
  }
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error(`${ENV_URL} is not a valid postgresql:// URL`);
  }
  if (!/^postgres(?:ql)?:$/.test(parsed.protocol)) {
    throw new Error(`${ENV_URL} must start with postgresql://`);
  }
  const decode = (value) => {
    let decoded;
    try {
      decoded = decodeURIComponent(value);
    } catch {
      throw new Error(`${ENV_URL} has a malformed percent-encoded part`);
    }
    if (hasControlOrLoneSurrogate(decoded)) {
      throw new Error(`${ENV_URL} contains disallowed control characters`);
    }
    return decoded;
  };
  const port = parsed.port ? parsePortString(parsed.port) : '5432';
  if (!port) {
    throw new Error(`${ENV_URL} has an invalid port`);
  }
  const env = {
    // An IPv6 host comes bracketed in a URL; libpq wants it bare.
    PGHOST: decode(parsed.hostname.replace(/^\[(.*)\]$/, '$1')),
    PGPORT: port,
    PGUSER: decode(parsed.username),
    PGPASSWORD: decode(parsed.password),
    PGDATABASE: decode(parsed.pathname.replace(/^\//, '')) || 'postgres',
  };
  // libpq's own query parameters keep their meaning; any other one (such as the
  // node-postgres "ssl=true") is refused rather than dropped, so a TLS requirement
  // is never lost silently. Only the parameter's name is reported.
  for (const [name, value] of parsed.searchParams) {
    const variable = Object.hasOwn(URL_PARAMS, name) ? URL_PARAMS[name] : null;
    if (!variable) {
      const safeName = sanitizeText(name) || '(invalid)';
      throw new Error(
        `${ENV_URL} has a query parameter this script does not pass on: ${safeName}. ` +
          `Supported: ${Object.keys(URL_PARAMS).join(', ')} (for TLS use sslmode=require or verify-full).`
      );
    }
    if (hasControlOrLoneSurrogate(value)) {
      throw new Error(
        `${ENV_URL} has an invalid value for query parameter ${name}`
      );
    }
    if (name === 'port') {
      const validPort = parsePortString(value);
      if (!validPort) {
        throw new Error(`${ENV_URL} has an invalid port`);
      }
      env[variable] = validPort;
      continue;
    }
    if (name === 'connect_timeout') {
      const validTimeout = parseConnectTimeout(value);
      if (!validTimeout) {
        throw new Error(`${ENV_URL} has an invalid connect_timeout`);
      }
      env[variable] = validTimeout;
      continue;
    }
    env[variable] = value;
  }
  return env;
}

/** brand:model of a model_key, and its variant (the third part, or ''). */
export function splitKey(key) {
  if (typeof key !== 'string') return { item: ':', variant: '' };
  const [brand = '', model = '', ...rest] = key.split(':');
  return { item: `${brand}:${model}`, variant: rest.join(':') };
}

/** Why a change is in scope, from the stored key's model part. */
export function categoryOf(oldKey) {
  if (typeof oldKey !== 'string') return 'other';
  const model = splitKey(oldKey).item.split(':')[1] ?? '';
  if (/(?:^|-)(?:tang|kem|qua)(?:-|$)/.test(model)) return 'gift-word (#1441)';
  if (/^watch-(?:se\d|series\d)/.test(model)) return 'watch-spelling (#1407)';
  return 'other';
}

/**
 * The key #1407 would give a watch spelled without its space ("se2", "series10"),
 * or null. The normalizer change is not shipped, so this rule stands in for it.
 */
export function watchRespelling(key) {
  if (typeof key !== 'string') return null;
  const m = /^apple:watch-(se|series)(\d+)(.*)$/.exec(key);
  return m ? `apple:watch-${m[1]}-${m[2]}${m[3]}` : null;
}

/**
 * The proposed re-keys. Each master's listings carry `key`, the normalizer's
 * model_key for their title (null when unkeyable). When more than half of the keyed
 * listings agree on a brand:model that differs from the stored one, the master is
 * proposed to move there with its stored variant; with no majority it is unclear.
 * Only brand:model is compared: a title that leaves out the storage moves no
 * variant. Watch spellings #1407 would change ("series10") are respelled in the
 * listings' keys before the vote, so the target keeps what the titles say (such as
 * the case size); with no listings or no majority, the stored key is respelled.
 */
function readSafeArray(arr) {
  try {
    if (!Array.isArray(arr)) return [];
    const len = arr.length;
    if (!Number.isSafeInteger(len) || len <= 0) return [];
    const out = [];
    for (let i = 0; i < len; i += 1) {
      try {
        if (!(i in arr)) continue;
        out.push(arr[i]);
      } catch {
        // skip hostile getter element
      }
    }
    return out;
  } catch {
    return [];
  }
}

const EMPTY_PLAN = () => ({
  changes: [],
  unclear: [],
  splits: [],
  held: [],
  unchanged: 0,
  noListings: 0,
  notProducts: 0,
});

/** Lower-case ASCII slug of a title or brand, words joined by "-". */
export function slugOf(text) {
  return String(text ?? '')
    .normalize('NFD')
    .replace(/\p{M}+/gu, '')
    .replace(/đ/gi, 'd')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

// A token that names a model: letters and digits together, such as "t21bu140uwv".
// A size or rating ("9000btu1hp", "46mm", "13kg") describes the product, it is no model code.
// A single-letter unit ("220v", "5w", "2l") must end the token: with a tail it would also match
// real codes that start with digits ("55v75", "43v6b") and hide them from the model-code guard.
const UNIT_TOKEN_RE =
  /^\d+(?:(?:btu|hp|kg|lit|gb|tb|ml|mm|cm|inch|mah|hz)\w*|[lwv])$/;
export const isCodeToken = (t) =>
  t.length >= 3 && /[a-z]/.test(t) && /\d/.test(t) && !UNIT_TOKEN_RE.test(t);

// A brand the normalizer has read wrongly from a word of the title ("Google" TV OS, "1.0 HP"):
// a proposal that corrects it is not held for naming it.
const MISREAD_BRANDS = new Set(['google', 'hp']);

/**
 * Why a master's proposed re-key is held back instead of proposed, or null
 * (DOS/Rate#3607, from the #3519 review: 0 of 31 sampled proposals were right).
 * - brand-loss: a real stored brand never becomes `khac` (unknown brand), and a
 *   brand the master's own titles name is never swapped for another;
 * - model-code: the stored model code must stay in the key, and descriptor words
 *   ("inverter 13 kg") may only follow it, never come before it;
 * - truncated: a whole-name stored key is never cut short to its first words under the same
 *   brand (DOS/Rate#3656): the key would be shared by every product that starts the same way.
 */
export function heldReason(oldKey, newKey, titles = []) {
  const o = splitKey(oldKey);
  const n = splitKey(newKey);
  const oldBrand = o.item.split(':')[0];
  const newBrand = n.item.split(':')[0];
  if (oldBrand && oldBrand !== 'khac' && newBrand !== oldBrand) {
    const slug = `-${oldBrand}-`;
    const named = titles.some((t) => `-${slugOf(t)}-`.includes(slug));
    if (newBrand === 'khac' || (named && !MISREAD_BRANDS.has(oldBrand)))
      return 'brand-loss';
  }
  const oldTokens = (o.item.split(':')[1] ?? '').split('-').filter(Boolean);
  const newTokens = (n.item.split(':')[1] ?? '').split('-').filter(Boolean);
  const codes = oldTokens.filter(isCodeToken);
  if (codes.length > 0 && watchRespelling(oldKey) === null) {
    // The same code, with descriptor words put before it: the old key is right.
    const at = newTokens.findIndex((t) => codes.some((c) => t.startsWith(c)));
    if (at > 0) {
      const oldBefore = oldTokens.slice(0, oldTokens.findIndex(isCodeToken));
      if (newTokens.slice(0, at).some((t) => !oldBefore.includes(t)))
        return 'model-code';
    }
    // The code is gone and no other code takes its place.
    if (at < 0 && !newTokens.some(isCodeToken)) return 'model-code';
  }
  if (
    newBrand === oldBrand &&
    isWholeNameKey(oldKey) &&
    newTokens.length > 0 &&
    newTokens.length < oldTokens.length &&
    newTokens.every((t, i) => t === oldTokens[i])
  )
    return 'truncated';
  return null;
}

/** A model segment of six or more words and no model code: a whole-name key. */
export function isWholeNameKey(key) {
  const tokens = (splitKey(key).item.split(':')[1] ?? '')
    .split('-')
    .filter(Boolean);
  return tokens.length >= 6 && !tokens.some(isCodeToken);
}

export function planRekeys(input) {
  if (!isPlainObject(input)) {
    return EMPTY_PLAN();
  }
  let rawMasters;
  let rawListings;
  let rawPriceRows;
  try {
    rawMasters = readSafeArray(input.masters);
    rawListings = readSafeArray(input.listings);
    rawPriceRows = readSafeArray(input.priceRows);
  } catch {
    return EMPTY_PLAN();
  }

  const masters = [];
  for (const m of rawMasters) {
    if (!isPlainObject(m)) continue;
    try {
      const id = Object.hasOwn(m, 'id') ? m.id : null;
      const modelKey = Object.hasOwn(m, 'model_key') ? m.model_key : null;
      const status = Object.hasOwn(m, 'status') ? m.status : '';
      const entityType = Object.hasOwn(m, 'entity_type') ? m.entity_type : null;
      if (!isValidRowId(id) || typeof modelKey !== 'string' || !modelKey) {
        continue;
      }
      masters.push({
        id,
        model_key: sanitizeText(modelKey),
        status: typeof status === 'string' ? sanitizeText(status) : '',
        entity_type:
          typeof entityType === 'string' ? sanitizeText(entityType) : '',
      });
    } catch {
      // skip hostile row
    }
  }

  const byMaster = new Map();
  for (const l of rawListings) {
    if (!isPlainObject(l)) continue;
    try {
      const masterId = Object.hasOwn(l, 'master_id') ? l.master_id : null;
      if (!isValidRowId(masterId)) continue;
      const id = Object.hasOwn(l, 'id') ? l.id : null;
      const rawKey = Object.hasOwn(l, 'key') ? l.key : null;
      const key =
        typeof rawKey === 'string' && rawKey.length > 0
          ? sanitizeText(rawKey) || null
          : null;
      const list = byMaster.get(masterId) ?? [];
      const rawTitle = Object.hasOwn(l, 'title') ? l.title : '';
      const title = typeof rawTitle === 'string' ? sanitizeText(rawTitle) : '';
      list.push({ id, master_id: masterId, key, title });
      byMaster.set(masterId, list);
    } catch {
      // skip hostile row
    }
  }

  const rowsByProduct = new Map();
  for (const r of rawPriceRows) {
    if (!isPlainObject(r)) continue;
    try {
      const productId = Object.hasOwn(r, 'product_id') ? r.product_id : null;
      if (!isValidRowId(productId)) continue;
      const count = parseRowCount(Object.hasOwn(r, 'rows') ? r.rows : 0);
      rowsByProduct.set(
        productId,
        safeAddCount(rowsByProduct.get(productId) ?? 0, count)
      );
    } catch {
      // skip hostile row
    }
  }

  const masterByKey = new Map(masters.map((m) => [m.model_key, m]));
  const changes = [];
  const unclear = [];
  const splits = [];
  const held = [];
  let unchanged = 0;
  let noListings = 0;
  let notProducts = 0;
  for (const m of masters) {
    // Services, organizations and places are keyed by their own seed jobs, not by
    // the product normalizer: a title key would drop the provider's brand and the
    // next seed run would create a duplicate (DOS/Rate#3607).
    if (m.entity_type && m.entity_type !== 'product') {
      notProducts += 1;
      continue;
    }
    const own = byMaster.get(m.id) ?? [];
    const priceRowCount = own.reduce(
      (sum, l) => safeAddCount(sum, rowsByProduct.get(l.id) ?? 0),
      0
    );
    const respelled = watchRespelling(m.model_key);
    const fromStoredKey = () =>
      changes.push({
        masterId: m.id,
        status: m.status,
        oldKey: m.model_key,
        newKey: respelled,
        category: 'watch-spelling (#1407)',
        source:
          'spelling rule on the stored key, no title majority: check the case size by hand',
        listings: own.length,
        agreeing: null,
        keyed: null,
        priceRows: priceRowCount,
      });
    if (own.length === 0) {
      if (respelled) {
        fromStoredKey();
        continue;
      }
      noListings += 1;
      continue;
    }
    const votes = new Map();
    let keyed = 0;
    for (const l of own) {
      if (!l.key) continue;
      keyed += 1;
      // The normalizer change for #1407 is not shipped; this rule stands in for it.
      const { item } = splitKey(watchRespelling(l.key) ?? l.key);
      votes.set(item, (votes.get(item) ?? 0) + 1);
    }
    const stored = splitKey(m.model_key);
    // Ties break by key, so the result does not depend on the row order.
    const [top, count] = [...votes].sort(
      (a, b) => b[1] - a[1] || a[0].localeCompare(b[0])
    )[0] ?? [null, 0];
    const majority = top !== null && count * 2 > keyed;
    if (majority && top === stored.item) {
      unchanged += 1;
      // The master keeps its key, but a minority of its listings may key elsewhere,
      // such as 5G iPads under a key that stays Wi-Fi (#1491 c, d). They would leave
      // it once the normalizer ships; list them per target key.
      // A leaving listing keeps its own storage when its title states one, so 128GB
      // and 256GB 5G listings under an "unknown" master go to two keys.
      const leaving = new Map();
      for (const l of own) {
        if (!l.key) continue;
        const own_ = splitKey(watchRespelling(l.key) ?? l.key);
        if (own_.item === stored.item) continue;
        const variant =
          own_.variant && own_.variant !== 'unknown'
            ? own_.variant
            : stored.variant;
        const newKey = variant ? `${own_.item}:${variant}` : own_.item;
        const g = leaving.get(newKey) ?? { newKey, listings: 0, priceRows: 0 };
        g.listings += 1;
        g.priceRows = safeAddCount(g.priceRows, rowsByProduct.get(l.id) ?? 0);
        leaving.set(newKey, g);
      }
      if (leaving.size > 0) {
        splits.push({
          masterId: m.id,
          status: m.status,
          oldKey: m.model_key,
          listings: own.length,
          keyed,
          groups: [...leaving.values()].sort((a, b) =>
            a.newKey.localeCompare(b.newKey)
          ),
        });
      }
      continue;
    }
    if (!majority && respelled) {
      fromStoredKey();
      continue;
    }
    if (!majority) {
      if (top === null) unchanged += 1;
      else {
        const safeVotes = Object.create(null);
        for (const [voteKey, voteCount] of votes) {
          safeVotes[voteKey] = voteCount;
        }
        unclear.push({
          masterId: m.id,
          oldKey: m.model_key,
          listings: own.length,
          keyed,
          votes: safeVotes,
        });
      }
      continue;
    }
    const proposed = stored.variant ? `${top}:${stored.variant}` : top;
    const reason = heldReason(
      m.model_key,
      proposed,
      own.map((l) => l.title ?? '')
    );
    if (reason) {
      held.push({
        masterId: m.id,
        status: m.status,
        oldKey: m.model_key,
        newKey: proposed,
        reason,
        wholeName: isWholeNameKey(m.model_key),
        listings: own.length,
      });
      continue;
    }
    changes.push({
      masterId: m.id,
      status: m.status,
      oldKey: m.model_key,
      newKey: proposed,
      category: categoryOf(m.model_key),
      wholeName: isWholeNameKey(m.model_key),
      source: respelled ? 'normalizer + spelling rule' : 'normalizer',
      listings: own.length,
      agreeing: count,
      keyed,
      priceRows: priceRowCount,
    });
  }
  // The action: a rename only when the target key is free and no other master
  // moves there; otherwise a merge, reviewed by hand like M0 (DOS/Rate#1123).
  const movingTo = new Map();
  for (const c of changes)
    movingTo.set(c.newKey, [...(movingTo.get(c.newKey) ?? []), c.masterId]);
  const moving = new Set(changes.map((c) => c.masterId));
  for (const c of changes) {
    const target = masterByKey.get(c.newKey);
    const group = movingTo.get(c.newKey);
    if (target) {
      c.action = `merge into ${target.id}${moving.has(target.id) ? ' (that master is re-keyed too: resolve first)' : ''}`;
    } else if (group.length > 1) {
      c.action = `merge with ${group.filter((id) => id !== c.masterId).join(', ')} into one new key`;
    } else {
      c.action = 'rename in place';
    }
    c.lowCoverage = c.keyed !== null && c.keyed * 2 < c.listings;
  }
  changes.sort(
    (a, b) =>
      a.category.localeCompare(b.category) || a.oldKey.localeCompare(b.oldKey)
  );
  // Where a split's listings would go, knowing the re-keys above: into a master
  // that stays, into one that is re-keyed too, or onto a key a re-key also takes.
  // Splits from several masters onto one new key make one new master, not several.
  const splitTo = new Map();
  for (const s of splits)
    for (const g of s.groups)
      splitTo.set(g.newKey, [...(splitTo.get(g.newKey) ?? []), s.masterId]);
  for (const s of splits) {
    for (const g of s.groups) {
      const target = masterByKey.get(g.newKey);
      const sharedWith = splitTo
        .get(g.newKey)
        .filter((id) => id !== s.masterId);
      const alsoMovingHere = movingTo.get(g.newKey);
      if (target && moving.has(target.id)) {
        g.action = `into ${target.id} (that master is re-keyed too: resolve first)`;
      } else if (target) {
        g.action = `into existing master ${target.id}`;
      } else if (alsoMovingHere) {
        g.action = `onto the key ${alsoMovingHere.join(', ')} moves to: resolve first`;
      } else if (sharedWith.length > 0) {
        g.action = `one new master shared with the split from ${sharedWith.join(', ')}`;
      } else {
        g.action = 'a new master';
      }
    }
  }
  splits.sort((a, b) => a.oldKey.localeCompare(b.oldKey));
  held.sort((a, b) => a.oldKey.localeCompare(b.oldKey));
  return { changes, unclear, splits, held, unchanged, noListings, notProducts };
}

/** The report as text lines. */
export function formatPlan(plan) {
  const safePlan = isPlainObject(plan) ? plan : {};
  const changes = readSafeArray(safePlan.changes).filter(isPlainObject);
  const unclear = readSafeArray(safePlan.unclear).filter(isPlainObject);
  const splits = readSafeArray(safePlan.splits).filter(isPlainObject);
  const unchanged = parseRowCount(safePlan.unchanged);
  const noListings = parseRowCount(safePlan.noListings);
  const held = readSafeArray(safePlan.held).filter(isPlainObject);
  const notProducts = parseRowCount(safePlan.notProducts);
  const lines = [];
  const totals = changes.reduce(
    (t, c) => ({
      listings: safeAddCount(t.listings, parseRowCount(c.listings)),
      priceRows: safeAddCount(t.priceRows, parseRowCount(c.priceRows)),
    }),
    { listings: 0, priceRows: 0 }
  );
  const split = splits.reduce(
    (t, s) =>
      readSafeArray(s.groups)
        .filter(isPlainObject)
        .reduce(
          (u, g) => ({
            listings: safeAddCount(u.listings, parseRowCount(g.listings)),
            priceRows: safeAddCount(u.priceRows, parseRowCount(g.priceRows)),
          }),
          t
        ),
    { listings: 0, priceRows: 0 }
  );
  lines.push(
    `Proposed re-keys: ${changes.length} masters, ${totals.listings} listings, ${totals.priceRows} price rows ` +
      `(unchanged ${unchanged}, no listings ${noListings}, unclear ${unclear.length}, held back ${held.length}, services and other non-products skipped ${notProducts}). ` +
      `Minority leaving a kept-key master: ${splits.length} masters, ${split.listings} listings, ${split.priceRows} price rows. Nothing was written.`
  );
  let category = '';
  for (const c of changes) {
    const cat = sanitizeText(String(c.category ?? ''));
    if (cat !== category) {
      category = cat;
      lines.push('', `## ${category}`);
    }
    const agree =
      c.keyed === null
        ? sanitizeText(String(c.source ?? ''))
        : `${parseRowCount(c.agreeing)}/${parseRowCount(c.keyed)} keyed listings agree${c.lowCoverage ? ', LOW COVERAGE: under half the listings keyed' : ''}`;
    lines.push(
      `${sanitizeText(String(c.oldKey ?? ''))} -> ${sanitizeText(String(c.newKey ?? ''))}  [${sanitizeText(String(c.action ?? ''))}${c.wholeName ? '; whole-name key: check the brand:model by hand' : ''}; ${sanitizeText(String(c.status ?? ''))}; listings ${parseRowCount(c.listings)} (${agree}); price rows ${parseRowCount(c.priceRows)}; master ${sanitizeText(String(c.masterId ?? ''))}]`
    );
  }
  if (held.length > 0) {
    lines.push(
      '',
      '## held back, not proposed (DOS/Rate#3607: the stored key keeps a brand or model code the new key would lose, or the new key only cuts it short)'
    );
    for (const h of held) {
      lines.push(
        `${sanitizeText(String(h.oldKey ?? ''))} -> ${sanitizeText(String(h.newKey ?? ''))}  [${sanitizeText(String(h.reason ?? ''))}${h.wholeName ? '; whole-name key: pick a brand:model by hand' : ''}; ${sanitizeText(String(h.status ?? ''))}; listings ${parseRowCount(h.listings)}; master ${sanitizeText(String(h.masterId ?? ''))}]`
      );
    }
  }
  if (unclear.length > 0) {
    lines.push(
      '',
      '## unclear (no majority among the listings; review by hand)'
    );
    for (const u of unclear) {
      lines.push(
        `${sanitizeText(String(u.oldKey ?? ''))}  [listings ${parseRowCount(u.listings)}, keyed ${parseRowCount(u.keyed)}; votes ${sanitizeText(JSON.stringify(u.votes ?? {}))}; master ${sanitizeText(String(u.masterId ?? ''))}]`
      );
    }
  }
  if (splits.length > 0) {
    lines.push(
      '',
      `## minority listings leaving a kept-key master (${splits.length} masters, ${split.listings} listings, ${split.priceRows} price rows; #1491 c, d)`
    );
    const n = (count, word) => `${count} ${word}${count === 1 ? '' : 's'}`;
    for (const s of splits) {
      lines.push(
        `${sanitizeText(String(s.oldKey ?? ''))}  [keeps its key; ${sanitizeText(String(s.status ?? ''))}; listings ${parseRowCount(s.listings)}, keyed ${parseRowCount(s.keyed)}; master ${sanitizeText(String(s.masterId ?? ''))}]`
      );
      for (const g of readSafeArray(s.groups).filter(isPlainObject)) {
        lines.push(
          `  -> ${sanitizeText(String(g.newKey ?? ''))}: ${n(parseRowCount(g.listings), 'listing')}, ${n(parseRowCount(g.priceRows), 'price row')} (${sanitizeText(String(g.action ?? ''))})`
        );
      }
    }
  }
  return lines;
}

/**
 * Collects the session's tagged lines: the guard (checked before any data line is
 * kept), masters, listings with their normalizer key, and price-row counts.
 * `onGuard` throws to stop the run.
 */
export function createCollector(rawOptions) {
  if (!isPlainObject(rawOptions)) {
    throw new TypeError('createCollector requires an options object');
  }
  const { keyOf, onGuard } = rawOptions;
  if (typeof keyOf !== 'function' || typeof onGuard !== 'function') {
    throw new TypeError('createCollector requires keyOf and onGuard functions');
  }
  const data = { masters: [], listings: [], priceRows: [] };
  let guarded = false;
  return {
    data,
    line(raw) {
      if (typeof raw !== 'string') return;
      const normalized = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
      const tab = normalized.indexOf('\t');
      if (tab < 0) return;
      const tag = normalized.slice(0, tab);
      if (hasControlOrLoneSurrogate(tag)) {
        throw new Error('refusing to run: malformed tag in psql output');
      }
      let value;
      try {
        value = parseSafeJson(normalized.slice(tab + 1));
      } catch {
        throw new Error(`refusing to run: malformed ${tag} row in psql output`);
      }
      if (!isPlainObject(value)) {
        throw new Error(
          `refusing to run: non-object ${tag} row in psql output`
        );
      }
      if (tag === 'guard') {
        onGuard(value);
        guarded = true;
        return;
      }
      if (!guarded)
        throw new Error(
          'refusing to run: data arrived before the read-only check'
        );
      if (tag === 'master') data.masters.push(value);
      else if (tag === 'listing') {
        const title = typeof value.title === 'string' ? value.title : '';
        data.listings.push({
          id: value.id,
          master_id: value.master_id,
          key: keyOf(title),
          title,
        });
      } else if (tag === 'price') {
        data.priceRows.push({
          product_id: value.product_id,
          rows: parseRowCount(value.rows),
        });
      }
    },
  };
}

/**
 * Runs the session through psql, feeding each output line to `onLine`. psql's
 * allow_write variable carries the --allow-write-capable-role override.
 */
export function runSession(env, onLine, spawnFn = spawn, rawOptions = {}) {
  if (!isPlainObject(env)) {
    return Promise.reject(
      new TypeError('runSession env must be a plain object')
    );
  }
  if (typeof onLine !== 'function') {
    return Promise.reject(
      new TypeError('runSession onLine must be a function')
    );
  }
  if (typeof spawnFn !== 'function') {
    return Promise.reject(
      new TypeError('runSession spawnFn must be a function')
    );
  }
  const allowWriteCapableRole =
    isPlainObject(rawOptions) && rawOptions.allowWriteCapableRole === true;

  const cleanEnv = {};
  for (const [k, v] of Object.entries(env)) {
    if (
      FORBIDDEN_JSON_KEYS.has(k) ||
      hasControlOrLoneSurrogate(k) ||
      typeof v !== 'string' ||
      hasControlOrLoneSurrogate(v)
    ) {
      return Promise.reject(
        new Error('runSession received invalid environment variable')
      );
    }
    cleanEnv[k] = v;
  }

  return new Promise((resolve, reject) => {
    let settled = false;
    const done = (fn, arg) => {
      if (settled) return;
      settled = true;
      fn(arg);
    };
    let child;
    try {
      child = spawnFn(
        'psql',
        [
          '-X',
          '-q',
          '-A',
          '-t',
          '-v',
          'ON_ERROR_STOP=1',
          '-v',
          `allow_write=${allowWriteCapableRole ? 'on' : 'off'}`,
          '-f',
          '-',
        ],
        {
          env: {
            ...process.env,
            ...cleanEnv,
            PGOPTIONS: '-c default_transaction_read_only=on',
          },
          stdio: ['pipe', 'pipe', 'pipe'],
        }
      );
    } catch (err) {
      done(
        reject,
        new Error(
          `psql could not start: ${sanitizeText(err?.message ?? String(err))}`
        )
      );
      return;
    }
    if (
      !child ||
      typeof child !== 'object' ||
      !child.stdout ||
      !child.stderr ||
      !child.stdin
    ) {
      done(reject, new Error('psql could not start: invalid child process'));
      return;
    }
    let failed = null;
    let stderrLines = 0;
    child.on('error', (err) =>
      done(
        reject,
        new Error(
          `psql could not start: ${sanitizeText(err?.message ?? String(err))}`
        )
      )
    );
    let guarded = false;
    createInterface({ input: child.stdout }).on('line', (line) => {
      if (failed) return;
      try {
        onLine(line);
        if (line.startsWith('guard\t')) guarded = true;
      } catch (err) {
        failed = err;
        try {
          child.kill();
        } catch {
          // already exited
        }
      }
    });
    // psql may exit (a lost connection) before it has read all of stdin.
    child.stdin.on('error', () => {});
    // psql's own error text can quote parts of the connection; only count it.
    createInterface({ input: child.stderr }).on('line', () => {
      stderrLines += 1;
    });
    child.on('close', (code, signal) => {
      if (failed) done(reject, failed);
      else if (code === 0 && !guarded) {
        done(
          reject,
          new Error('refusing to run: psql gave no read-only check')
        );
      } else if (code !== 0) {
        const status = code ?? signal ?? 'unknown';
        done(
          reject,
          new Error(
            `psql failed (exit ${status}, ${stderrLines} error line(s) withheld because they can quote the connection). ` +
              'Check the connection with psql by hand.'
          )
        );
      } else done(resolve);
    });
    child.stdin.end(`${SESSION_SQL}\n`);
  });
}

/** The normalizer's keyOf, from the built @repo/crawlers package. */
export async function loadKeyOf(normalizerPath) {
  if (
    typeof normalizerPath !== 'string' ||
    !normalizerPath.trim() ||
    hasControlOrLoneSurrogate(normalizerPath)
  ) {
    throw new Error('normalizer path must be a non-empty valid string');
  }
  if (!existsSync(normalizerPath)) {
    throw new Error(
      `no built normalizer at ${sanitizeText(normalizerPath)}: run pnpm --filter @repo/crawlers build`
    );
  }
  const { ProductNormalizer } = await import(
    pathToFileURL(normalizerPath).href
  );
  const normalizer = new ProductNormalizer();
  return (title) => {
    const r = normalizer.normalize({
      itemId: 'dry-run',
      shopId: 'dry-run',
      title: typeof title === 'string' ? title : '',
      priceMin: 1,
      priceMax: 1,
    });
    return r.keyable === false ? null : r.model_key;
  };
}

// ---------------------------------------------------------------------------
// PostgREST read mode (--via-postgrest), for Rate Services' audit-catalog job,
// which reads as rate_worker through PostgREST. rate_worker cannot log in to
// Postgres (NOLOGIN) and holds INSERT/UPDATE on these tables, so the psql guard
// cannot serve it. Here read-only is structural instead: every request goes
// through getOnlyFetch, which refuses any method but GET/HEAD, any body, any
// Prefer header and any /rpc/ path. No Supabase client library is used.
// The three tables are read one after another, not in one snapshot: run it when
// no crawl is writing, or expect listings created mid-run to be left out.
// ---------------------------------------------------------------------------

export const ENV_REST = {
  url: 'REKEY_SUPABASE_URL',
  anonKey: 'REKEY_SUPABASE_ANON_KEY',
  accessToken: 'REKEY_SUPABASE_ACCESS_TOKEN',
};

/** A refusal by the read-only fetch wrapper. Its message names no URL or secret. */
export class ReadOnlyRefusal extends Error {}

/** A fetch that can only read. Throws before any request that could write. */
export function createGetOnlyFetch(fetchImpl = globalThis.fetch) {
  if (typeof fetchImpl !== 'function') {
    throw new TypeError('createGetOnlyFetch requires a fetch function');
  }
  return (url, rawInit = {}) => {
    if (rawInit !== undefined && !isPlainObject(rawInit)) {
      throw new ReadOnlyRefusal(
        'refusing a request with invalid options: this dry run only reads'
      );
    }
    const init = rawInit ?? {};
    const rawMethod = Object.hasOwn(init, 'method') ? init.method : 'GET';
    if (typeof rawMethod !== 'string' || hasControlOrLoneSurrogate(rawMethod)) {
      throw new ReadOnlyRefusal(
        'refusing a request with an invalid method: this dry run only reads'
      );
    }
    const method = rawMethod.toUpperCase();
    if (method !== 'GET' && method !== 'HEAD') {
      throw new ReadOnlyRefusal(
        `refusing a ${sanitizeText(method)} request: this dry run only reads`
      );
    }
    if (init.body !== undefined && init.body !== null) {
      throw new ReadOnlyRefusal(
        'refusing a request with a body: this dry run only reads'
      );
    }
    let headers;
    try {
      headers = new Headers(init.headers ?? {});
    } catch {
      throw new ReadOnlyRefusal(
        'refusing a request with invalid headers: this dry run only reads'
      );
    }
    if (headers.has('prefer')) {
      throw new ReadOnlyRefusal(
        'refusing a Prefer header: this dry run only reads'
      );
    }
    const urlStr = url instanceof URL ? url.href : url;
    if (
      typeof urlStr !== 'string' ||
      !urlStr ||
      hasControlOrLoneSurrogate(urlStr)
    ) {
      throw new ReadOnlyRefusal(
        'refusing an invalid URL: this dry run only reads'
      );
    }
    let parsed;
    try {
      parsed = new URL(urlStr);
    } catch {
      throw new ReadOnlyRefusal(
        'refusing an invalid URL: this dry run only reads'
      );
    }
    if (parsed.username || parsed.password) {
      throw new ReadOnlyRefusal(
        'refusing a URL with credentials: this dry run only reads'
      );
    }
    let decodedPath = parsed.pathname;
    try {
      decodedPath = decodeURIComponent(parsed.pathname);
    } catch {
      // Keep raw pathname if percent-encoding is malformed; check both below.
    }
    if (
      /\/rpc(?:\/|$)/i.test(parsed.pathname) ||
      /\/rpc(?:\/|$)/i.test(decodedPath)
    ) {
      throw new ReadOnlyRefusal(
        'refusing an RPC call: this dry run only reads'
      );
    }
    // Only https, so the token never travels in clear text.
    if (parsed.protocol !== 'https:') {
      throw new ReadOnlyRefusal(
        'refusing a non-https request: the token would be sent in clear'
      );
    }
    // A redirect is refused, not followed: no response can send the read
    // elsewhere. A request that hangs fails after a minute.
    return fetchImpl(parsed.toString(), {
      method,
      headers,
      redirect: 'error',
      signal: AbortSignal.timeout(60_000),
    });
  };
}

/** The JWT's role claim, without verifying it (PostgREST does that). */
export function jwtRole(token) {
  if (typeof token !== 'string' || !token || hasControlOrLoneSurrogate(token)) {
    return null;
  }
  const parts = token.split('.');
  if (parts.length !== 3 || !parts[0] || !parts[1] || !parts[2]) {
    return null;
  }
  try {
    const json = Buffer.from(
      parts[1].replace(/-/g, '+').replace(/_/g, '/'),
      'base64'
    ).toString('utf8');
    const parsed = parseSafeJson(json);
    if (!isPlainObject(parsed)) return null;
    const role = Object.hasOwn(parsed, 'role') ? parsed.role : null;
    return typeof role === 'string' && role.length > 0 ? role : null;
  } catch {
    return null;
  }
}

/**
 * Accepts only rate_worker: service_role bypasses row security, and other roles
 * (anon, authenticated, other workers) may see only some rows, which would make
 * the counts silently partial. rate_worker reads every row of these tables.
 */
export function checkRestRole(role) {
  if (role !== 'rate_worker') {
    const safeRole =
      typeof role === 'string' && role.length > 0
        ? sanitizeText(role) || '(invalid)'
        : 'missing (not a JWT)';
    throw new Error(
      `refusing to run: the access token's role is ${safeRole}, not rate_worker. Use the rate_worker session.`
    );
  }
  return 'PostgREST as rate_worker, GET requests only';
}

/**
 * Reads every row of a table page by page, by id (keyset: `id=gt.<last id>`),
 * so rows the crawler inserts meanwhile shift no page, and until an empty page,
 * so a server row cap below `pageSize` does not end the read early. `select`
 * must include `id`.
 */
export async function readTable(
  getFetch,
  rest,
  table,
  query,
  pageSize = 1000,
  onPage = null
) {
  if (typeof getFetch !== 'function') {
    throw new TypeError('readTable requires a fetch function');
  }
  if (!isPlainObject(rest)) {
    throw new TypeError('readTable requires a PostgREST config object');
  }
  const { url, anonKey, accessToken } = rest;
  if (
    typeof url !== 'string' ||
    !url ||
    hasControlOrLoneSurrogate(url) ||
    typeof anonKey !== 'string' ||
    !anonKey ||
    hasControlOrLoneSurrogate(anonKey) ||
    typeof accessToken !== 'string' ||
    !accessToken ||
    hasControlOrLoneSurrogate(accessToken)
  ) {
    throw new Error(
      'PostgREST config has invalid url, anonKey, or accessToken'
    );
  }
  if (
    typeof table !== 'string' ||
    !SAFE_TABLE_RE.test(table) ||
    hasControlOrLoneSurrogate(table)
  ) {
    throw new TypeError('readTable requires a valid table identifier');
  }
  if (!isPlainObject(query)) {
    throw new TypeError('readTable requires a query object');
  }
  const safePageSize = parsePageSize(pageSize);
  if (onPage !== null && onPage !== undefined && typeof onPage !== 'function') {
    throw new TypeError('readTable onPage must be a function or null');
  }
  const queryEntries = [];
  for (const [k, v] of Object.entries(query)) {
    if (
      FORBIDDEN_JSON_KEYS.has(k) ||
      hasControlOrLoneSurrogate(k) ||
      typeof v !== 'string' ||
      hasControlOrLoneSurrogate(v)
    ) {
      throw new TypeError('readTable query entries must be valid strings');
    }
    queryEntries.push([k, v]);
  }

  const rows = [];
  let after = null;
  for (;;) {
    let target;
    try {
      target = new URL(`/rest/v1/${table}`, url);
    } catch {
      throw new Error(`PostgREST read of rate.${table} has an invalid URL`);
    }
    for (const [k, v] of queryEntries) target.searchParams.set(k, v);
    target.searchParams.set('order', 'id.asc');
    target.searchParams.set('limit', String(safePageSize));
    if (after !== null) target.searchParams.set('id', `gt.${after}`);
    let res;
    try {
      res = await getFetch(target.toString(), {
        method: 'GET',
        headers: {
          apikey: anonKey,
          Authorization: `Bearer ${accessToken}`,
          'Accept-Profile': 'rate',
          Accept: 'application/json',
        },
      });
    } catch (err) {
      // The wrapper's own refusals carry no secret; a transport error can quote
      // the URL, so it is replaced by a fixed message.
      if (err instanceof ReadOnlyRefusal) throw err;
      throw new Error(`PostgREST read of rate.${table} could not be sent`);
    }
    if (!res || typeof res !== 'object' || typeof res.ok !== 'boolean') {
      throw new Error(
        `PostgREST read of rate.${table} returned invalid response`
      );
    }
    if (!res.ok) {
      // The response body is not echoed: it can quote the request.
      const status =
        typeof res.status === 'number' && Number.isFinite(res.status)
          ? res.status
          : 'unknown';
      throw new Error(
        `PostgREST read of rate.${table} failed (HTTP ${status})`
      );
    }
    let page;
    try {
      const rawText =
        typeof res.text === 'function'
          ? await res.text()
          : JSON.stringify(await res.json());
      page = parseSafeJson(rawText);
    } catch {
      throw new Error(`PostgREST read of rate.${table} returned no JSON`);
    }
    if (!Array.isArray(page)) {
      throw new Error(`PostgREST read of rate.${table} returned no rows array`);
    }
    if (page.length === 0) return rows;
    // With onPage the caller folds each page, so a large table is never held.
    if (onPage) onPage(page);
    else rows.push(...page);
    const lastRow = page[page.length - 1];
    const last =
      isPlainObject(lastRow) && Object.hasOwn(lastRow, 'id')
        ? lastRow.id
        : undefined;
    if (!isValidRowId(last) || String(last) === String(after)) {
      throw new Error(`PostgREST read of rate.${table} did not advance by id`);
    }
    after = last;
  }
}

/** The dry run's input, read through PostgREST with GET requests only. */
export async function readViaPostgrest(rest, keyOf, rawOptions = {}) {
  if (!isPlainObject(rest)) {
    throw new TypeError('readViaPostgrest requires a PostgREST config object');
  }
  if (typeof keyOf !== 'function') {
    throw new TypeError('readViaPostgrest requires a keyOf function');
  }
  if (rawOptions !== undefined && !isPlainObject(rawOptions)) {
    throw new TypeError('readViaPostgrest options must be a plain object');
  }
  const fetchImpl =
    Object.hasOwn(rawOptions, 'fetchImpl') && rawOptions.fetchImpl !== undefined
      ? rawOptions.fetchImpl
      : globalThis.fetch;
  const pageSize = parsePageSize(
    Object.hasOwn(rawOptions, 'pageSize') && rawOptions.pageSize !== undefined
      ? rawOptions.pageSize
      : 1000
  );
  const role = checkRestRole(jwtRole(rest.accessToken));
  const getFetch = createGetOnlyFetch(fetchImpl);
  const masters = await readTable(
    getFetch,
    rest,
    'master_products',
    { select: 'id,model_key,status,entity_type' },
    pageSize
  );
  const products = await readTable(
    getFetch,
    rest,
    'products',
    {
      select: 'id,cluster_id,title',
      cluster_id: 'not.is.null',
    },
    pageSize
  );
  const counts = new Map();
  await readTable(
    getFetch,
    rest,
    'price_history',
    { select: 'id,product_id' },
    pageSize,
    (page) => {
      for (const h of page) {
        if (!isPlainObject(h) || !isValidRowId(h.product_id)) continue;
        counts.set(
          h.product_id,
          safeAddCount(counts.get(h.product_id) ?? 0, 1)
        );
      }
    }
  );
  return {
    role,
    data: {
      masters: masters.filter(isPlainObject),
      listings: products.filter(isPlainObject).map((p) => ({
        id: p.id,
        master_id: p.cluster_id,
        key: keyOf(typeof p.title === 'string' ? p.title : ''),
        title: typeof p.title === 'string' ? p.title : '',
      })),
      priceRows: [...counts].map(([product_id, rows]) => ({
        product_id,
        rows,
      })),
    },
  };
}

export function parseCliArgs(argv, defaultNormalizer) {
  if (!Array.isArray(argv)) {
    throw new TypeError('argv must be an array of strings');
  }
  const args = [];
  for (let i = 0; i < argv.length; i += 1) {
    if (!(i in argv) || typeof argv[i] !== 'string') {
      throw new TypeError('argv entries must be strings');
    }
    if (hasControlOrLoneSurrogate(argv[i])) {
      throw new Error(
        'CLI arguments must not contain control characters or lone surrogates'
      );
    }
    args.push(argv[i]);
  }
  const { values } = parseArgs({
    args,
    strict: true,
    allowPositionals: false,
    options: {
      json: { type: 'boolean', default: false },
      normalizer: {
        type: 'string',
        default: defaultNormalizer,
      },
      'allow-write-capable-role': { type: 'boolean', default: false },
      'via-postgrest': { type: 'boolean', default: false },
    },
  });
  if (
    typeof values.normalizer !== 'string' ||
    !values.normalizer.trim() ||
    hasControlOrLoneSurrogate(values.normalizer)
  ) {
    throw new Error('--normalizer must be a non-empty valid path');
  }
  return values;
}

function usage(message) {
  console.error(sanitizeText(String(message)));
  console.error(
    `usage: ${ENV_URL}=postgresql://... node scripts/ops/rekey-dry-run.mjs [--json] [--normalizer <path>] [--allow-write-capable-role]\n` +
      `   or: ${ENV_REST.url}=... ${ENV_REST.anonKey}=... ${ENV_REST.accessToken}=... node scripts/ops/rekey-dry-run.mjs --via-postgrest [--json] [--normalizer <path>]`
  );
  process.exit(2);
}

async function main() {
  const root = path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    '..',
    '..'
  );
  const defaultNormalizer = path.join(
    root,
    'apps/importer/dist/shopee/product-normalizer.js'
  );
  let values;
  try {
    values = parseCliArgs(process.argv.slice(2), defaultNormalizer);
  } catch (err) {
    usage(err?.message ?? String(err));
  }
  if (values['via-postgrest']) {
    const rest = {
      url: process.env[ENV_REST.url],
      anonKey: process.env[ENV_REST.anonKey],
      accessToken: process.env[ENV_REST.accessToken],
    };
    for (const [k, name] of Object.entries(ENV_REST)) {
      if (
        typeof rest[k] !== 'string' ||
        !rest[k].trim() ||
        hasControlOrLoneSurrogate(rest[k])
      ) {
        usage(`${name} is required with --via-postgrest`);
      }
    }
    try {
      const u = new URL(rest.url);
      // The project URL carries no credentials; a user or password there would
      // risk being quoted, so it is refused, as is plain http.
      if (u.username || u.password || u.protocol !== 'https:')
        throw new Error();
    } catch {
      usage(
        `${ENV_REST.url} must be the project's https URL, with no user or password`
      );
    }
    const keyOf = await loadKeyOf(values.normalizer);
    const { role, data } = await readViaPostgrest(rest, keyOf);
    const plan = planRekeys(data);
    if (values.json) {
      console.log(JSON.stringify({ role, ...plan }, null, 2));
    } else {
      console.log(`Read-only check: ${role}.`);
      for (const line of formatPlan(plan)) console.log(line);
    }
    return;
  }
  const url = process.env[ENV_URL];
  if (typeof url !== 'string' || !url.trim() || hasControlOrLoneSurrogate(url))
    usage(`${ENV_URL} is required (a read-only connection string)`);
  const env = pgEnvFromUrl(url);
  const keyOf = await loadKeyOf(values.normalizer);
  let role = '';
  const collector = createCollector({
    keyOf,
    onGuard: (guard) => {
      role = checkReadOnly(guard, {
        allowWriteCapableRole: values['allow-write-capable-role'],
      });
    },
  });
  await runSession(env, collector.line, spawn, {
    allowWriteCapableRole: values['allow-write-capable-role'],
  });
  const plan = planRekeys(collector.data);
  if (values.json) {
    console.log(JSON.stringify({ role, ...plan }, null, 2));
  } else {
    console.log(`Read-only check: ${role}.`);
    for (const line of formatPlan(plan)) console.log(line);
  }
}

if (isMain(import.meta.url)) {
  try {
    await main();
  } catch (err) {
    console.error(sanitizeText(err?.message ?? String(err)));
    process.exitCode = 1;
  }
}
