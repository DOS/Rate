/**
 * Replaces dead pictures of published product masters (DOS/Rate#2868).
 *
 * The importer hotlinks marketplace CDN images. A file the CDN drops leaves a published master with
 * a broken thumbnail. This job probes the thumbnail and gallery of every published product master
 * (image-probe.ts). A master with a dead picture keeps its working ones; one with none takes the
 * first working pictures of its other listings. A master with no working picture anywhere is listed:
 * it needs a picture sourced by hand. It writes only `images` and `thumbnail` of `rate.master_products`.
 *
 * Usage (from apps/importer, with the target database's env loaded):
 *   pnpm exec tsx src/shopee/jobs/repair-dead-images.ts                       (dry run: the plan)
 *   pnpm exec tsx src/shopee/jobs/repair-dead-images.ts --apply --expect <n>  (n = masters to change; stops before the first write unless it matches)
 *   ... --only <model_key,...>   Plans only these published masters (the dry run prints the list to paste); a key that is no published product master fails.
 *   ... --include-403            Treats HTTP 403 as dead so pinned hotlink-blocked masters can fall back to healthy listing CDN images (DOS/Rate#4531). Must be paired with --only.
 *
 * Unknown, repeated or `--flag=value` arguments fail.
 */
import { pathToFileURL } from 'node:url';
import dotenv from 'dotenv';
import { resolveBackfillSupabaseTarget } from '../paging.js';
import { createImporterLogger } from '../logger.js';
import { normalizeOnlyList, onlyHint, parseOnlyList } from '../only-filter.js';
import { assertOnlyKnownWithRenames } from '../renamed-keys.js';
import {
  probeImageUrlDetailed,
  planMasterImages,
  type ImageProbe,
  type MasterImagePlan,
} from '../image-probe.js';
import { scopeSupabaseToRate, type RateSupabaseClient } from '../types.js';

const logger = createImporterLogger('RepairDeadImagesJob');
const PAGE_SIZE = 1000;
const LISTING_CHUNK = 100;
const MAX_DENSE_ARRAY_ITEMS = 50_000;
const MAX_CATALOG_ARRAY_ITEMS = 2_000_000;
const MAX_EMBED_ARRAY_ITEMS = 100;
const MAX_CLI_ARG_LENGTH = 65_536;
const OWN_PROP_THREW = Symbol('OWN_PROP_THREW');

const UNSAFE_OBJECT_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
  'tostring',
  'tolocalestring',
  'valueof',
  'hasownproperty',
  'isprototypeof',
  'propertyisenumerable',
  ...Object.getOwnPropertyNames(Object.prototype).map(key => key.toLowerCase()),
]);

function isUnsafeObjectKey(key: unknown): boolean {
  if (typeof key !== 'string') return true;
  return UNSAFE_OBJECT_KEYS.has(key.toLowerCase());
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  try {
    const proto = Object.getPrototypeOf(value);
    return proto === Object.prototype || proto === null;
  } catch {
    return false;
  }
}

function isEnvRecord(value: unknown): value is Record<string, string | undefined> {
  if (isPlainRecord(value)) {
    return true;
  }
  return typeof process !== 'undefined' && value === process.env;
}

function readOwnPropStrict(obj: unknown, key: string): unknown {
  if (typeof obj !== 'object' || obj === null || Array.isArray(obj) || isUnsafeObjectKey(key)) {
    return undefined;
  }
  try {
    return Object.prototype.hasOwnProperty.call(obj, key)
      ? (obj as Record<string, unknown>)[key]
      : undefined;
  } catch {
    return OWN_PROP_THREW;
  }
}

function ownProp(obj: unknown, key: string): unknown {
  const value = readOwnPropStrict(obj, key);
  return value === OWN_PROP_THREW ? undefined : value;
}

function readOwnString(obj: unknown, key: string): string | null {
  const value = ownProp(obj, key);
  return typeof value === 'string' ? value : null;
}

function readOwnNonEmptyId(obj: unknown, key: string): string | null {
  const value = ownProp(obj, key);
  if (typeof value !== 'string') return null;
  if (!value || /\p{Cc}/u.test(value) || isUnsafeObjectKey(value)) {
    return null;
  }
  return value;
}

function readEnvString(env: unknown, key: string): string {
  if (!isEnvRecord(env)) return '';
  const value = ownProp(env, key);
  return typeof value === 'string' ? value : '';
}

function denseArrayElements<T = unknown>(
  value: unknown,
  maxItems = MAX_DENSE_ARRAY_ITEMS,
  failOnExceed = false
): T[] {
  if (!Array.isArray(value)) {
    return [];
  }
  let rawLength = 0;
  try {
    rawLength = value.length;
  } catch {
    return [];
  }
  const safeMax =
    typeof maxItems === 'number' && Number.isInteger(maxItems) && maxItems >= 0
      ? Math.min(maxItems, MAX_CATALOG_ARRAY_ITEMS)
      : MAX_DENSE_ARRAY_ITEMS;
  if (failOnExceed && typeof rawLength === 'number' && rawLength > safeMax) {
    throw new Error(`Catalog array exceeds maximum length ${safeMax}`);
  }
  const limit =
    typeof rawLength === 'number' && Number.isInteger(rawLength) && rawLength > 0
      ? Math.min(rawLength, safeMax)
      : 0;
  const out: T[] = [];
  for (let i = 0; i < limit; i += 1) {
    try {
      if (Object.prototype.hasOwnProperty.call(value, i)) {
        out.push(value[i] as T);
      }
    } catch {
      // Skip elements whose index getter throws.
    }
  }
  return out;
}

function resolveObjectMethod<T extends (...args: never[]) => unknown>(
  obj: unknown,
  methodName: string
): T | null {
  if (
    typeof obj !== 'object' ||
    obj === null ||
    Array.isArray(obj) ||
    isUnsafeObjectKey(methodName)
  ) {
    return null;
  }
  try {
    let cur: object | null = obj;
    while (cur && cur !== Object.prototype) {
      if (Object.prototype.hasOwnProperty.call(cur, methodName)) {
        const desc = Object.getOwnPropertyDescriptor(cur, methodName);
        if (desc && 'value' in desc && typeof desc.value === 'function') {
          return (desc.value as (...args: unknown[]) => unknown).bind(obj) as unknown as T;
        }
        return null;
      }
      cur = Object.getPrototypeOf(cur) as object | null;
    }
    return null;
  } catch {
    return null;
  }
}

function callClientMethod(target: unknown, methodName: string, ...args: unknown[]): unknown {
  const fn = resolveObjectMethod<(...a: unknown[]) => unknown>(target, methodName);
  if (!fn) {
    throw new Error(`Supabase client method "${methodName}" is not available`);
  }
  return fn(...args);
}

async function awaitQueryResult(value: unknown): Promise<unknown> {
  if (value instanceof Promise) {
    return await value;
  }
  const thenFn = resolveObjectMethod<
    (onFulfilled: (v: unknown) => void, onRejected: (err: unknown) => void) => unknown
  >(value, 'then');
  if (!thenFn) {
    return value;
  }
  return await new Promise<unknown>((resolve, reject) => {
    thenFn(resolve, reject);
  });
}

function readSupabaseErrorMessage(rawError: unknown): string | null {
  if (rawError === undefined || rawError === null || rawError === false) return null;
  if (rawError === OWN_PROP_THREW) return 'unknown error';
  if (typeof rawError === 'string') {
    const cleaned = rawError
      .replace(/\p{Cc}+/gu, ' ')
      .trim()
      .slice(0, 500);
    return cleaned || 'unknown error';
  }
  if (typeof rawError !== 'object' || Array.isArray(rawError)) {
    return 'unknown error';
  }
  const msg = ownProp(rawError, 'message');
  if (typeof msg === 'string') {
    const cleaned = msg
      .replace(/\p{Cc}+/gu, ' ')
      .trim()
      .slice(0, 500);
    return cleaned || 'unknown error';
  }
  return 'unknown error';
}

function readSupabaseResponse(raw: unknown): {
  data: unknown;
  errorMessage: string | null;
} {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return { data: null, errorMessage: null };
  }
  const rawError = readOwnPropStrict(raw, 'error');
  const errorMessage = readSupabaseErrorMessage(rawError);
  const data = ownProp(raw, 'data');
  return {
    data: data === undefined ? null : data,
    errorMessage,
  };
}

export interface DeadImageRepairArgs {
  apply: boolean;
  expect?: number;
  /** Plans only the published masters with these model_keys (the keys a dry run printed). */
  only?: readonly string[];
  /**
   * Treats HTTP 403 as dead so pinned hotlink-blocked masters can fall back to healthy listing
   * CDN images (DOS/Rate#4531). Must be paired with `only`.
   */
  include403?: boolean;
}

export interface MasterImageRepair {
  id: string;
  modelKey: string;
  slug: string;
  plan: MasterImagePlan;
}

export interface DeadImageRepairResult {
  scanned: number;
  replace: MasterImageRepair[];
  none: MasterImageRepair[];
  written: number;
}

const strings = (v: unknown): string[] =>
  denseArrayElements<unknown>(v, MAX_EMBED_ARRAY_ITEMS).filter(
    (x): x is string => typeof x === 'string' && x.length > 0 && !/\p{Cc}/u.test(x)
  );

export function parseDeadImageArgs(argv: readonly string[]): DeadImageRepairArgs {
  if (!Array.isArray(argv)) {
    throw new Error('CLI arguments must be an array.');
  }
  let rawLength = 0;
  try {
    rawLength = argv.length;
  } catch {
    throw new Error('CLI arguments length could not be read.');
  }
  if (!Number.isInteger(rawLength) || rawLength < 0 || rawLength > MAX_DENSE_ARRAY_ITEMS) {
    throw new Error('CLI arguments exceed allowed length bounds.');
  }

  const args: string[] = [];
  for (let i = 0; i < rawLength; i += 1) {
    if (!Object.prototype.hasOwnProperty.call(argv, i)) {
      throw new Error('CLI arguments must not contain sparse holes.');
    }
    let item: unknown;
    try {
      item = argv[i];
    } catch {
      throw new Error('CLI argument could not be read.');
    }
    if (typeof item !== 'string') {
      throw new Error('CLI argument must be a string.');
    }
    if (item.length > MAX_CLI_ARG_LENGTH || /\p{Cc}/u.test(item)) {
      throw new Error('CLI argument contains invalid characters or exceeds length bounds.');
    }
    args.push(item);
  }

  let apply = false;
  let include403 = false;
  let expectRaw: string | undefined;
  let onlyRaw: string | undefined;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === '--apply') {
      if (apply) throw new Error('--apply is repeated');
      apply = true;
    } else if (arg === '--include-403') {
      if (include403) throw new Error('--include-403 is repeated');
      include403 = true;
    } else if (arg === '--only') {
      if (onlyRaw !== undefined) throw new Error('--only is repeated');
      const next = args[i + 1];
      if (next === undefined || next.startsWith('--')) throw new Error('--only needs a value');
      onlyRaw = next;
      i++;
    } else if (arg === '--expect') {
      if (expectRaw !== undefined) throw new Error('--expect is repeated');
      const next = args[i + 1];
      if (next === undefined || next.startsWith('--')) throw new Error('--expect needs a value');
      expectRaw = next;
      i++;
    } else {
      throw new Error(`Unknown argument ${JSON.stringify(arg)}`);
    }
  }
  let expect: number | undefined;
  if (expectRaw !== undefined) {
    if (!/^\d+$/.test(expectRaw)) {
      throw new Error(`--expect must be a whole number, got ${JSON.stringify(expectRaw)}`);
    }
    const parsed = Number(expectRaw);
    if (!Number.isSafeInteger(parsed)) {
      throw new Error(`--expect must be a safe whole number, got ${JSON.stringify(expectRaw)}`);
    }
    expect = parsed;
  }
  if (apply && expect === undefined) throw new Error('--apply needs --expect');
  const only = onlyRaw === undefined ? undefined : parseOnlyList(onlyRaw);
  if (include403 && only === undefined) {
    throw new Error('--include-403 requires --only <model_key,...>');
  }
  return {
    apply,
    ...(only !== undefined ? { only } : {}),
    ...(expect !== undefined ? { expect } : {}),
    ...(include403 ? { include403: true } : {}),
  };
}

async function readAll<T>(
  label: string,
  page: (
    from: number,
    to: number
  ) => PromiseLike<{ data: T[] | null; error: { message: string } | null }>
): Promise<T[]> {
  const out: T[] = [];
  let totalRawRows = 0;
  for (let from = 0; ; from += PAGE_SIZE) {
    const rawRes = await awaitQueryResult(page(from, from + PAGE_SIZE - 1));
    const { data, errorMessage } = readSupabaseResponse(rawRes);
    if (errorMessage !== null) throw new Error(`Failed to read ${label}: ${errorMessage}`);
    const rows = denseArrayElements<unknown>(data, MAX_CATALOG_ARRAY_ITEMS, true);
    totalRawRows += rows.length;
    if (totalRawRows > MAX_CATALOG_ARRAY_ITEMS) {
      throw new Error(`Catalog array exceeds maximum length ${MAX_CATALOG_ARRAY_ITEMS}`);
    }
    for (const row of rows) {
      if (isPlainRecord(row)) {
        out.push(row as unknown as T);
      }
    }
    if (rows.length < PAGE_SIZE) return out;
  }
}

/** Probes every published product master and plans its pictures. Reads only. */
export async function planDeadImageRepairs(
  supabase: RateSupabaseClient,
  probe: ImageProbe,
  only?: readonly string[]
): Promise<{ scanned: number; replace: MasterImageRepair[]; none: MasterImageRepair[] }> {
  if (typeof probe !== 'function') {
    throw new Error('planDeadImageRepairs requires a probe function');
  }
  const masters = await readAll<Record<string, unknown>>('master_products', (from, to) => {
    const q1 = callClientMethod(supabase, 'from', 'master_products');
    const q2 = callClientMethod(q1, 'select', 'id, slug, model_key, images, thumbnail');
    const q3 = callClientMethod(q2, 'eq', 'status', 'published');
    const q4 = callClientMethod(q3, 'eq', 'entity_type', 'product');
    const q5 = callClientMethod(q4, 'order', 'id');
    return callClientMethod(q5, 'range', from, to) as PromiseLike<{
      data: Record<string, unknown>[] | null;
      error: { message: string } | null;
    }>;
  });
  if (only !== undefined) {
    await assertOnlyKnownWithRenames(
      supabase,
      only,
      masters.flatMap(m => {
        const k = isPlainRecord(m) ? readOwnString(m, 'model_key') : null;
        return k ? [k] : [];
      }),
      'published product master'
    );
  }
  const onlySet = only === undefined ? undefined : new Set(only);
  let scanned = 0;
  const replace: MasterImageRepair[] = [];
  const none: MasterImageRepair[] = [];
  for (const m of masters) {
    if (!isPlainRecord(m)) continue;
    const id = readOwnNonEmptyId(m, 'id');
    if (!id) continue;
    const modelKey = readOwnString(m, 'model_key') ?? '';
    // Pinned run: masters outside the approved set are not probed, planned or counted.
    if (onlySet !== undefined && !onlySet.has(modelKey)) continue;
    const rawImages = readOwnPropStrict(m, 'images');
    const rawThumb = readOwnPropStrict(m, 'thumbnail');
    if (rawImages === OWN_PROP_THREW || rawThumb === OWN_PROP_THREW) continue;
    scanned++;
    const rawSlug = readOwnString(m, 'slug');
    const slug = rawSlug !== null ? rawSlug.replace(/\p{Cc}+/gu, ' ') : '';
    const state = {
      images: strings(rawImages),
      thumbnail:
        typeof rawThumb === 'string' && rawThumb.length > 0 && !/\p{Cc}/u.test(rawThumb)
          ? rawThumb
          : null,
    };
    // A master whose own pictures all work needs no listing lookup: plan with none first.
    let plan = await planMasterImages(state, [], probe);
    if (plan.action === 'none') {
      const listingImages: string[][] = [];
      let totalListingRows = 0;
      for (let from = 0; ; from += LISTING_CHUNK) {
        const q1 = callClientMethod(supabase, 'from', 'products');
        const q2 = callClientMethod(q1, 'select', 'images');
        const q3 = callClientMethod(q2, 'eq', 'cluster_id', id);
        const q4 = callClientMethod(q3, 'order', 'last_crawled_at', {
          ascending: false,
          nullsFirst: false,
        });
        const q5 = callClientMethod(q4, 'range', from, from + LISTING_CHUNK - 1);
        const rawRes = await awaitQueryResult(q5);
        const { data, errorMessage } = readSupabaseResponse(rawRes);
        if (errorMessage !== null) {
          throw new Error(`Failed to read listings of ${slug}: ${errorMessage}`);
        }
        const rows = denseArrayElements<unknown>(data, MAX_CATALOG_ARRAY_ITEMS, true);
        totalListingRows += rows.length;
        if (totalListingRows > MAX_CATALOG_ARRAY_ITEMS) {
          throw new Error(`Catalog array exceeds maximum length ${MAX_CATALOG_ARRAY_ITEMS}`);
        }
        for (const r of rows) {
          if (!isPlainRecord(r)) continue;
          const rImages = readOwnPropStrict(r, 'images');
          if (rImages === OWN_PROP_THREW) continue;
          listingImages.push(strings(rImages));
        }
        if (rows.length < LISTING_CHUNK) break;
      }
      plan = await planMasterImages(state, listingImages, probe);
    }
    const repair = { id, modelKey, slug, plan };
    if (plan.action === 'replace') replace.push(repair);
    else if (plan.action === 'none') none.push(repair);
  }
  return { scanned, replace, none };
}

/** The probe the CLI uses: answers with the verdict and the reason the dry run prints. */
export const DEFAULT_IMAGE_PROBE: ImageProbe = url => probeImageUrlDetailed(url);

/** Opt-in probe for pinned `--include-403 --only <keys>` runs (DOS/Rate#4531). */
export const INCLUDE_403_IMAGE_PROBE: ImageProbe = url =>
  probeImageUrlDetailed(url, { treat403AsDead: true });

export async function repairDeadImagesWith(
  supabase: RateSupabaseClient,
  args: DeadImageRepairArgs,
  probe?: ImageProbe
): Promise<DeadImageRepairResult> {
  if (!isPlainRecord(args)) {
    throw new Error('repairDeadImagesWith requires a plain args object');
  }
  const rawApply = readOwnPropStrict(args, 'apply');
  if (rawApply === OWN_PROP_THREW || typeof rawApply !== 'boolean') {
    throw new Error('repairDeadImagesWith requires args.apply to be a boolean');
  }
  const rawExpect = readOwnPropStrict(args, 'expect');
  if (rawExpect === OWN_PROP_THREW) {
    throw new Error('repairDeadImagesWith could not read args.expect');
  }
  let expectVal: number | undefined;
  if (rawExpect !== undefined) {
    if (typeof rawExpect !== 'number' || !Number.isSafeInteger(rawExpect) || rawExpect < 0) {
      throw new Error('repairDeadImagesWith requires args.expect to be a whole number');
    }
    expectVal = rawExpect;
  }
  const rawInclude403 = readOwnPropStrict(args, 'include403');
  if (rawInclude403 === OWN_PROP_THREW) {
    throw new Error('repairDeadImagesWith could not read args.include403');
  }
  if (rawInclude403 !== undefined && typeof rawInclude403 !== 'boolean') {
    throw new Error('repairDeadImagesWith requires args.include403 to be a boolean');
  }
  const include403 = rawInclude403 === true;
  if (probe !== undefined && typeof probe !== 'function') {
    throw new Error('repairDeadImagesWith requires a probe function');
  }

  const only = normalizeOnlyList(readOwnPropStrict(args, 'only'));
  if (include403 && only === undefined) {
    throw new Error('--include-403 requires --only <model_key,...>');
  }
  const baseProbe: ImageProbe =
    probe === undefined ? (include403 ? INCLUDE_403_IMAGE_PROBE : DEFAULT_IMAGE_PROBE) : probe;
  const effectiveProbe: ImageProbe =
    include403 && probe !== undefined
      ? async url => {
          const answer = await baseProbe(url);
          if (
            typeof answer === 'object' &&
            answer !== null &&
            answer.verdict === 'unknown' &&
            answer.reason === 'http 403'
          ) {
            return { verdict: 'dead', reason: 'http 403' };
          }
          return answer;
        }
      : baseProbe;
  const { scanned, replace, none } = await planDeadImageRepairs(supabase, effectiveProbe, only);
  const logDead = (r: MasterImageRepair): void => {
    for (const d of r.plan.deadDetails) {
      // A URL comes from the database: drop control and invisible format characters, bound the length.
      const url = d.url.replace(/[\p{Cc}\p{Cf}]+/gu, '').slice(0, 300);
      const reason = String(d.reason)
        .replace(/[\p{Cc}\p{Cf}]+/gu, ' ')
        .slice(0, 200);
      logger.info('images.dead', `${r.slug}: dead ${url} (${reason})`, {
        masterId: r.id,
        url,
        reason,
      });
    }
  };
  for (const r of replace) {
    logger.info(
      'images.replace',
      `${r.slug}: ${r.plan.dead.length} dead, ${r.plan.kept} kept${r.plan.unprobed > 0 ? ` (${r.plan.unprobed} not probed, kept as they are)` : ''}, thumbnail -> ${String(r.plan.thumbnail)}${r.plan.fromListing ? ' (from another listing)' : ''}`,
      { masterId: r.id, dead: r.plan.dead.length, kept: r.plan.kept, unprobed: r.plan.unprobed }
    );
    logDead(r);
  }
  for (const r of none) {
    logger.warn(
      'images.none',
      `${r.slug}: no working picture in the gallery or the listings (${r.plan.dead.length} dead): source one by hand`,
      { masterId: r.id }
    );
    logDead(r);
  }
  const matches = expectVal === undefined ? undefined : replace.length === expectVal;
  logger.info(
    'images.plan',
    `Plan [mode=${rawApply ? 'APPLY' : 'DRY-RUN'}]: ${replace.length} of ${scanned} published master(s) get new pictures, ${none.length} have no working picture${expectVal === undefined ? '' : `, expected ${expectVal}${matches ? '' : ' (MISMATCH)'}`}`,
    { replace: replace.length, none: none.length, scanned, expect: expectVal }
  );
  const pin = onlyHint(replace.map(r => r.modelKey).filter(Boolean));
  if (pin !== null) {
    logger.info('images.only', `To pin this plan: ${pin}`);
  }
  if (matches === false) {
    throw new Error(
      `--expect ${String(expectVal)} does not match the plan (${replace.length} master(s)): nothing written`
    );
  }
  if (!rawApply) return { scanned, replace, none, written: 0 };

  let written = 0;
  for (const r of replace) {
    const mpTable = callClientMethod(supabase, 'from', 'master_products');
    const mpUp = callClientMethod(mpTable, 'update', {
      images: r.plan.images,
      thumbnail: r.plan.thumbnail,
    });
    const mpEqId = callClientMethod(mpUp, 'eq', 'id', r.id);
    const mpEqStatus = callClientMethod(mpEqId, 'eq', 'status', 'published');
    const rawRes = await awaitQueryResult(mpEqStatus);
    const { errorMessage } = readSupabaseResponse(rawRes);
    if (errorMessage !== null) {
      throw new Error(`Updating ${r.slug} failed: ${errorMessage} (${written} written before it)`);
    }
    written++;
    logger.info('images.written', `${r.slug}: pictures replaced`, { masterId: r.id });
  }
  return { scanned, replace, none, written };
}

async function createRateSupabaseClientFromEnv(
  env: Record<string, string | undefined> = process.env
): Promise<RateSupabaseClient> {
  const rawUrl =
    readEnvString(env, 'SUPABASE_URL') || readEnvString(env, 'NEXT_PUBLIC_SUPABASE_URL');
  const key = (
    readEnvString(env, 'SUPABASE_SECRET_KEY') || readEnvString(env, 'SUPABASE_KEY')
  ).trim();
  if (!rawUrl.trim() || !key || /\p{Cc}/u.test(key)) {
    throw new Error('Missing SUPABASE_URL or SUPABASE_SECRET_KEY in environment.');
  }
  const { url } = resolveBackfillSupabaseTarget(rawUrl);
  const { createClient } = await import('@supabase/supabase-js');
  return scopeSupabaseToRate(createClient(url, key, { auth: { persistSession: false } }));
}

const entryArg =
  typeof process !== 'undefined' &&
  Array.isArray(process.argv) &&
  Object.prototype.hasOwnProperty.call(process.argv, 1)
    ? process.argv[1]
    : undefined;
const isDirectExecution =
  typeof entryArg === 'string' &&
  entryArg.length > 0 &&
  import.meta.url === pathToFileURL(entryArg).href;

if (isDirectExecution) {
  dotenv.config({ quiet: true });
  dotenv.config({ path: '../../.env', quiet: true });
  void (async () => {
    const rawArgv =
      typeof process !== 'undefined' && Array.isArray(process.argv) ? process.argv : [];
    const args = parseDeadImageArgs(rawArgv.slice(2));
    await repairDeadImagesWith(await createRateSupabaseClientFromEnv(process.env), args);
  })().catch((err: unknown) => {
    logger.error(
      'images.fatal',
      `Dead image repair failed: ${err instanceof Error ? err.message : String(err)}`
    );
    process.exit(1);
  });
}
