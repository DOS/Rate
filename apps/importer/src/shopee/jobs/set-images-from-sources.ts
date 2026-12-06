/**
 * Gives published masters that have no working picture the sourced image their seed entry names
 * (DOS/Rate#3159, follow-up of the dead-image repair #2891).
 *
 * `repair-dead-images.ts` only lists a master whose gallery and listings hold no working picture
 * ("source one by hand"). The entries of `master-image-sources-3159.ts` are that hand work: for each
 * master, the cellphones product page already linked to it and the picture the page shows. The job
 * probes every source URL (HTTP 200 and an image content type; anything else is refused) and, for a
 * master whose own pictures are all proven dead, sets `master_products.images` and `thumbnail` to the
 * working source pictures. It writes no other column and deletes nothing.
 *
 * - Dry run is the default: one line per master (old thumbnail -> new thumbnail) and one per skip
 *   with its reason (no such published master, another model key, a picture that is not dead, no
 *   working source URL).
 * - `--apply --expect <n>`: n is the number of masters written; the job stops before any write unless
 *   it matches. Every update repeats the old thumbnail as a condition (and `status = published`) and
 *   must change exactly one row, so a master edited since the read stops the run.
 * - Before the first write the job writes a JSON snapshot (`<dir>/set-images-from-sources-<timestamp>.json`,
 *   default dir `purge-backup`, `--snapshot-dir` overrides) with each master's old and new pictures,
 *   reads it back and compares it; when it cannot be written and verified nothing is changed.
 * - Idempotent: after a run every master has a working picture, so a second run writes nothing.
 * - `--revert <snapshot>` (dry run by default, then `--apply --expect <n>`) puts the old pictures of a
 *   snapshot this job wrote back, only while the master still has the new thumbnail; it writes its
 *   own snapshot first.
 * - `--check-sources` needs no database: it probes every URL of the list and exits 1 unless each one
 *   answers 200 with an image content type.
 *
 * Usage (from apps/importer, with the target database's env loaded; service role key):
 *   pnpm exec tsx src/shopee/jobs/set-images-from-sources.ts --check-sources
 *   pnpm exec tsx src/shopee/jobs/set-images-from-sources.ts
 *   pnpm exec tsx src/shopee/jobs/set-images-from-sources.ts --apply --expect <n> [--snapshot-dir <dir>]
 *   pnpm exec tsx src/shopee/jobs/set-images-from-sources.ts --revert <snapshot.json> [--apply --expect <n>]
 *
 * Unknown, repeated or `--flag=value` arguments fail.
 */
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import dotenv from 'dotenv';
import { probeImageUrlDetailed, type ImageProbe, type ImageProbeDetail } from '../image-probe.js';
import { MASTER_IMAGE_SOURCES, type MasterImageSource } from '../master-image-sources-3159.js';
import { resolveBackfillSupabaseTarget } from '../paging.js';
import { createImporterLogger } from '../logger.js';
import { scopeSupabaseToRate, type RateSupabaseClient } from '../types.js';

const logger = createImporterLogger('SetImagesFromSourcesJob');
const MAX_CLI_ARG_LENGTH = 4096;
const MAX_SOURCES = 50;
const MAX_URLS_PER_SOURCE = 5;
const MAX_URL_LENGTH = 500;
const MAX_ARRAY_ITEMS = 1000;
const MAX_SNAPSHOT_ROWS = 100;
const MAX_SNAPSHOT_CHARS = 1_000_000;
const MAX_ID_LENGTH = 100;
const IN_CHUNK = 50;
const DEFAULT_SNAPSHOT_DIR = 'purge-backup';
const JOB_NAME = 'set-images-from-sources';
const OWN_PROP_THREW = Symbol('OWN_PROP_THREW');
const MODEL_KEY_PATTERN = /^[a-z0-9][a-z0-9._-]*:[a-z0-9][a-z0-9._-]*:[a-z0-9][a-z0-9._-]*$/;
const SLUG_PATTERN = /^[a-z0-9][a-z0-9-]*$/;

/** The origins a sourced picture may come from: the marketplace whose listing the master already has. */
export const ALLOWED_SOURCE_HOSTS: ReadonlySet<string> = new Set([
  'cellphones.com.vn',
  'cdn2.cellphones.com.vn',
]);

/* -------------------------------------------------------------------------- */
/* Guards                                                                      */
/* -------------------------------------------------------------------------- */

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  try {
    const proto = Object.getPrototypeOf(value);
    return proto === Object.prototype || proto === null;
  } catch {
    return false;
  }
}

function readOwnPropStrict(obj: unknown, key: string): unknown {
  if (typeof obj !== 'object' || obj === null || Array.isArray(obj)) return undefined;
  if (key === '__proto__' || key === 'constructor' || key === 'prototype') return undefined;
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
  return typeof value === 'string' && !/\p{Cc}/u.test(value) ? value : null;
}

function readEnvString(env: unknown, key: string): string {
  const value = ownProp(env, key);
  return typeof value === 'string' ? value : '';
}

function denseArrayElements(value: unknown, maxItems = MAX_ARRAY_ITEMS): unknown[] {
  if (!Array.isArray(value)) return [];
  let rawLength = 0;
  try {
    rawLength = value.length;
  } catch {
    return [];
  }
  const limit = Number.isInteger(rawLength) && rawLength > 0 ? Math.min(rawLength, maxItems) : 0;
  const out: unknown[] = [];
  for (let i = 0; i < limit; i += 1) {
    try {
      if (Object.prototype.hasOwnProperty.call(value, i)) out.push(value[i]);
    } catch {
      // Skip elements whose index getter throws.
    }
  }
  return out;
}

function resolveMethod(obj: unknown, name: string): ((...a: unknown[]) => unknown) | null {
  if (typeof obj !== 'object' || obj === null || Array.isArray(obj)) return null;
  try {
    let cur: object | null = obj;
    while (cur && cur !== Object.prototype) {
      if (Object.prototype.hasOwnProperty.call(cur, name)) {
        const desc = Object.getOwnPropertyDescriptor(cur, name);
        if (desc && 'value' in desc && typeof desc.value === 'function') {
          return (desc.value as (...a: unknown[]) => unknown).bind(obj);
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
  const fn = resolveMethod(target, methodName);
  if (!fn) throw new Error(`Supabase client method "${methodName}" is not available`);
  return fn(...args);
}

async function awaitQueryResult(value: unknown): Promise<unknown> {
  if (value instanceof Promise) return await value;
  const thenFn = resolveMethod(value, 'then');
  if (!thenFn) return value;
  return await new Promise<unknown>((resolve, reject) => {
    thenFn(resolve, reject);
  });
}

function readSupabaseResponse(raw: unknown): { data: unknown; errorMessage: string | null } {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return { data: null, errorMessage: null };
  }
  const rawError = readOwnPropStrict(raw, 'error');
  let errorMessage: string | null = null;
  if (rawError !== undefined && rawError !== null && rawError !== false) {
    const msg = rawError === OWN_PROP_THREW ? undefined : ownProp(rawError, 'message');
    errorMessage =
      (typeof msg === 'string' ? msg : 'unknown error')
        .replace(/\p{Cc}+/gu, ' ')
        .trim()
        .slice(0, 500) || 'unknown error';
  }
  const data = ownProp(raw, 'data');
  return { data: data === undefined ? null : data, errorMessage };
}

/* -------------------------------------------------------------------------- */
/* Arguments                                                                   */
/* -------------------------------------------------------------------------- */

export interface SetImagesArgs {
  /** Path of a snapshot this job wrote: puts its old pictures back. */
  readonly revert?: string;
  /** Probe the list only; no database. */
  readonly checkSources: boolean;
  readonly apply: boolean;
  readonly expect?: number;
  readonly snapshotDir?: string;
}

export function parseSetImagesArgs(argv: readonly string[]): SetImagesArgs {
  if (!Array.isArray(argv)) throw new Error('CLI arguments must be an array.');
  let rawLength = 0;
  try {
    rawLength = argv.length;
  } catch {
    throw new Error('CLI arguments length could not be read.');
  }
  if (!Number.isInteger(rawLength) || rawLength < 0 || rawLength > 32) {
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
    if (typeof item !== 'string') throw new Error('CLI argument must be a string.');
    if (item.length > MAX_CLI_ARG_LENGTH || /\p{Cc}/u.test(item)) {
      throw new Error('CLI argument contains invalid characters or exceeds length bounds.');
    }
    args.push(item);
  }

  let apply = false;
  let checkSources = false;
  let revertRaw: string | undefined;
  let expectRaw: string | undefined;
  let snapshotDir: string | undefined;
  const takeValue = (flag: string, i: number): string => {
    const next = args[i + 1];
    if (next === undefined || next.startsWith('--')) throw new Error(`${flag} needs a value`);
    return next;
  };
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg === '--apply') {
      if (apply) throw new Error('--apply is repeated');
      apply = true;
    } else if (arg === '--check-sources') {
      if (checkSources) throw new Error('--check-sources is repeated');
      checkSources = true;
    } else if (arg === '--revert') {
      if (revertRaw !== undefined) throw new Error('--revert is repeated');
      revertRaw = takeValue(arg, i);
      i += 1;
    } else if (arg === '--expect') {
      if (expectRaw !== undefined) throw new Error('--expect is repeated');
      expectRaw = takeValue(arg, i);
      i += 1;
    } else if (arg === '--snapshot-dir') {
      if (snapshotDir !== undefined) throw new Error('--snapshot-dir is repeated');
      snapshotDir = takeValue(arg, i);
      i += 1;
    } else {
      throw new Error(`Unknown argument ${JSON.stringify(arg)}`);
    }
  }
  if (revertRaw !== undefined && revertRaw.trim() === '') throw new Error('--revert is empty');
  if (checkSources && (apply || revertRaw !== undefined || expectRaw !== undefined)) {
    throw new Error('--check-sources cannot be combined with other flags');
  }
  if (checkSources && snapshotDir !== undefined) {
    throw new Error('--check-sources cannot be combined with other flags');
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
  if (expect !== undefined && !apply && !checkSources) {
    throw new Error('--expect only goes with --apply');
  }
  if (snapshotDir !== undefined && !apply) throw new Error('--snapshot-dir only goes with --apply');
  if (snapshotDir !== undefined && snapshotDir.trim() === '') {
    throw new Error('--snapshot-dir is empty');
  }
  return {
    checkSources,
    ...(revertRaw !== undefined ? { revert: revertRaw } : {}),
    apply,
    ...(expect !== undefined ? { expect } : {}),
    ...(snapshotDir !== undefined ? { snapshotDir } : {}),
  };
}

/* -------------------------------------------------------------------------- */
/* The list                                                                    */
/* -------------------------------------------------------------------------- */

function isAllowedHttpsUrl(raw: string): boolean {
  if (raw.length > MAX_URL_LENGTH || /[\p{Cc}\s]/u.test(raw)) return false;
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return false;
  }
  return (
    u.protocol === 'https:' &&
    u.username === '' &&
    u.password === '' &&
    u.port === '' &&
    ALLOWED_SOURCE_HOSTS.has(u.hostname)
  );
}

/** Refuses a list whose entry is malformed, repeats a slug, or names a URL outside the allowed origins. */
export function validateSources(sources: readonly MasterImageSource[]): MasterImageSource[] {
  const rows = denseArrayElements(sources, MAX_SOURCES + 1);
  if (rows.length === 0 || rows.length > MAX_SOURCES) {
    throw new Error(`the list needs 1 to ${MAX_SOURCES} entries`);
  }
  const seen = new Set<string>();
  const out: MasterImageSource[] = [];
  for (const [i, raw] of rows.entries()) {
    const where = `source ${i + 1}`;
    if (!isPlainRecord(raw)) throw new Error(`${where} is not an object`);
    const slug = readOwnString(raw, 'slug');
    if (slug === null || !SLUG_PATTERN.test(slug) || slug.length > 200) {
      throw new Error(`${where} has no usable slug`);
    }
    const modelKey = readOwnString(raw, 'modelKey');
    if (modelKey === null || !MODEL_KEY_PATTERN.test(modelKey) || modelKey.length > 200) {
      throw new Error(`${where} (${slug}) has no usable model key`);
    }
    const sourceUrl = readOwnString(raw, 'sourceUrl');
    if (sourceUrl === null || !isAllowedHttpsUrl(sourceUrl)) {
      throw new Error(`${where} (${slug}) has a source URL outside the allowed origins`);
    }
    const urls = denseArrayElements(ownProp(raw, 'imageUrls'), MAX_URLS_PER_SOURCE + 1);
    if (urls.length === 0 || urls.length > MAX_URLS_PER_SOURCE) {
      throw new Error(`${where} (${slug}) needs 1 to ${MAX_URLS_PER_SOURCE} image URLs`);
    }
    const imageUrls: string[] = [];
    for (const url of urls) {
      if (typeof url !== 'string' || !isAllowedHttpsUrl(url)) {
        throw new Error(`${where} (${slug}) has an image URL outside the allowed origins`);
      }
      if (imageUrls.includes(url)) throw new Error(`${where} (${slug}) repeats an image URL`);
      imageUrls.push(url);
    }
    if (seen.has(slug)) throw new Error(`${where} repeats the slug ${slug}`);
    seen.add(slug);
    out.push({ slug, modelKey, sourceUrl, imageUrls });
  }
  return out;
}

export interface SourceCheck {
  readonly slug: string;
  readonly url: string;
  readonly verdict: ImageProbeDetail['verdict'];
  readonly reason: string;
}

async function probeOne(probe: ImageProbe, url: string): Promise<ImageProbeDetail> {
  const answer = await probe(url);
  return typeof answer === 'string' ? { verdict: answer } : answer;
}

/** Probes every image URL of the list, one at a time (13 URLs; the CDN is not hammered). */
export async function checkSources(
  sources: readonly MasterImageSource[],
  probe: ImageProbe = url => probeImageUrlDetailed(url)
): Promise<SourceCheck[]> {
  const checks: SourceCheck[] = [];
  for (const s of validateSources(sources)) {
    for (const url of s.imageUrls) {
      const r = await probeOne(probe, url);
      checks.push({ slug: s.slug, url, verdict: r.verdict, reason: r.reason ?? r.verdict });
    }
  }
  return checks;
}

/* -------------------------------------------------------------------------- */
/* Plan                                                                        */
/* -------------------------------------------------------------------------- */

export interface ImageWrite {
  readonly id: string;
  readonly slug: string;
  readonly from: { readonly images: readonly string[]; readonly thumbnail: string | null };
  readonly to: { readonly images: readonly string[]; readonly thumbnail: string | null };
  readonly sourceUrl: string;
}

export interface ImageSkip {
  readonly slug: string;
  readonly reason: string;
}

export interface ImagePlan {
  readonly writes: ImageWrite[];
  readonly skipped: ImageSkip[];
}

interface MasterRow {
  readonly id: string;
  readonly slug: string;
  readonly modelKey: string | null;
  readonly images: string[];
  readonly thumbnail: string | null;
}

function toMasterRow(raw: unknown): MasterRow | null {
  const id = readOwnString(raw, 'id');
  const slug = readOwnString(raw, 'slug');
  if (id === null || id === '' || id.length > MAX_ID_LENGTH || slug === null) return null;
  const thumb = ownProp(raw, 'thumbnail');
  return {
    id,
    slug,
    modelKey: readOwnString(raw, 'model_key'),
    images: denseArrayElements(ownProp(raw, 'images')).filter(
      (x): x is string => typeof x === 'string' && x.length > 0 && !/\p{Cc}/u.test(x)
    ),
    thumbnail:
      typeof thumb === 'string' && thumb.length > 0 && !/\p{Cc}/u.test(thumb) ? thumb : null,
  };
}

async function readMasters(
  supabase: unknown,
  column: 'slug' | 'id',
  values: readonly string[],
  publishedOnly: boolean
): Promise<MasterRow[]> {
  const out: MasterRow[] = [];
  for (let i = 0; i < values.length; i += IN_CHUNK) {
    const chunk = values.slice(i, i + IN_CHUNK);
    let q: unknown = callClientMethod(
      callClientMethod(supabase, 'from', 'master_products'),
      'select',
      'id, slug, model_key, images, thumbnail'
    );
    q = callClientMethod(q, 'in', column, chunk);
    if (publishedOnly) {
      q = callClientMethod(
        callClientMethod(q, 'eq', 'status', 'published'),
        'eq',
        'entity_type',
        'product'
      );
    }
    const { data, errorMessage } = readSupabaseResponse(await awaitQueryResult(q));
    if (errorMessage !== null) throw new Error(`Failed to read masters: ${errorMessage}`);
    for (const raw of denseArrayElements(data)) {
      const row = toMasterRow(raw);
      if (row) out.push(row);
    }
  }
  return out;
}

/**
 * A master is written only when none of its own pictures is left that a probe did not prove dead
 * (a master with a working picture keeps it) and at least one source URL is a working image.
 */
export async function planImages(
  supabase: RateSupabaseClient,
  sources: readonly MasterImageSource[],
  probe: ImageProbe
): Promise<ImagePlan> {
  if (typeof probe !== 'function') throw new Error('planImages requires a probe function');
  const list = validateSources(sources);
  const masters = await readMasters(
    supabase,
    'slug',
    list.map(s => s.slug),
    true
  );
  const bySlug = new Map<string, MasterRow[]>();
  for (const m of masters) bySlug.set(m.slug, [...(bySlug.get(m.slug) ?? []), m]);
  const writes: ImageWrite[] = [];
  const skipped: ImageSkip[] = [];
  for (const s of list) {
    const found = bySlug.get(s.slug) ?? [];
    if (found.length === 0) {
      skipped.push({ slug: s.slug, reason: 'no published product master with this slug' });
      continue;
    }
    if (found.length > 1) {
      skipped.push({ slug: s.slug, reason: `${found.length} masters share this slug` });
      continue;
    }
    const m = found[0]!;
    if (m.modelKey !== s.modelKey) {
      skipped.push({
        slug: s.slug,
        reason: `model key is ${JSON.stringify(m.modelKey)}, not ${JSON.stringify(s.modelKey)}`,
      });
      continue;
    }
    const own = [...new Set([...(m.thumbnail ? [m.thumbnail] : []), ...m.images])];
    let alive: string | null = null;
    for (const url of own) {
      const r = await probeOne(probe, url);
      if (r.verdict !== 'dead') {
        alive = url;
        break;
      }
    }
    if (alive !== null) {
      skipped.push({ slug: s.slug, reason: `already has a picture that is not dead (${alive})` });
      continue;
    }
    const working: string[] = [];
    const refused: string[] = [];
    for (const url of s.imageUrls) {
      const r = await probeOne(probe, url);
      if (r.verdict === 'ok') working.push(url);
      else refused.push(`${url} (${r.reason ?? r.verdict})`);
    }
    if (working.length === 0) {
      skipped.push({ slug: s.slug, reason: `no working source image: ${refused.join('; ')}` });
      continue;
    }
    writes.push({
      id: m.id,
      slug: m.slug,
      from: { images: m.images, thumbnail: m.thumbnail },
      to: { images: working, thumbnail: working[0]! },
      sourceUrl: s.sourceUrl,
    });
  }
  return { writes, skipped };
}

/* -------------------------------------------------------------------------- */
/* Snapshot and revert                                                         */
/* -------------------------------------------------------------------------- */

export interface ImageSnapshot {
  readonly job: typeof JOB_NAME;
  readonly createdAt: string;
  readonly rows: ReadonlyArray<ImageWrite & { readonly restore: ImageWrite['from'] }>;
}

export type SnapshotWriter = (snapshot: ImageSnapshot) => Promise<string>;

export function buildImageSnapshot(plan: ImagePlan, now: Date = new Date()): ImageSnapshot {
  return {
    job: JOB_NAME,
    createdAt: now.toISOString(),
    rows: plan.writes.map(w => ({ ...w, restore: w.from })),
  };
}

export function snapshotFileName(now: Date): string {
  return `${JOB_NAME}-${now.toISOString().replace(/[:.]/g, '-')}.json`;
}

/** Writes the snapshot (never overwrites), reads it back and compares: not intact means no snapshot. */
export function createFileSnapshotWriter(dir: string = DEFAULT_SNAPSHOT_DIR): SnapshotWriter {
  return async snapshot => {
    const file = path.resolve(dir, snapshotFileName(new Date(snapshot.createdAt)));
    const text = `${JSON.stringify(snapshot, null, 2)}\n`;
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, text, { flag: 'wx', encoding: 'utf8' });
    const back = await readFile(file, 'utf8');
    if (back !== text) throw new Error(`snapshot ${file} does not read back as written`);
    return file;
  };
}

function readPictures(raw: unknown, where: string): ImageWrite['from'] {
  if (!isPlainRecord(raw)) throw new Error(`${where} is not an object`);
  const thumb = ownProp(raw, 'thumbnail');
  if (thumb !== null && (typeof thumb !== 'string' || thumb === '' || /\p{Cc}/u.test(thumb))) {
    throw new Error(`${where} has no usable thumbnail`);
  }
  const rawImages = ownProp(raw, 'images');
  if (!Array.isArray(rawImages) || rawImages.length > 50) {
    throw new Error(`${where} has no usable image list`);
  }
  const images = denseArrayElements(rawImages, 51);
  if (images.length !== rawImages.length) throw new Error(`${where} has a sparse image list`);
  for (const url of images) {
    if (
      typeof url !== 'string' ||
      url === '' ||
      url.length > MAX_URL_LENGTH ||
      /\p{Cc}/u.test(url)
    ) {
      throw new Error(`${where} has an unusable image URL`);
    }
  }
  return { images: images as string[], thumbnail: thumb as string | null };
}

/** Reads a snapshot this job wrote. Anything that is not exactly that shape is refused. */
export function parseImageSnapshot(text: string): ImageWrite[] {
  if (typeof text !== 'string' || text.length === 0 || text.length > MAX_SNAPSHOT_CHARS) {
    throw new Error('the snapshot is empty or too large');
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error('the snapshot is not valid JSON');
  }
  if (!isPlainRecord(parsed) || readOwnString(parsed, 'job') !== JOB_NAME) {
    throw new Error(`the file is not a ${JOB_NAME} snapshot`);
  }
  const rawRows = ownProp(parsed, 'rows');
  if (!Array.isArray(rawRows) || rawRows.length === 0 || rawRows.length > MAX_SNAPSHOT_ROWS) {
    throw new Error(`the snapshot needs 1 to ${MAX_SNAPSHOT_ROWS} rows`);
  }
  const seen = new Set<string>();
  const rows: ImageWrite[] = [];
  for (const [i, raw] of rawRows.entries()) {
    const where = `snapshot row ${i + 1}`;
    if (!isPlainRecord(raw)) throw new Error(`${where} is not an object`);
    const id = readOwnString(raw, 'id');
    if (id === null || id === '' || id.length > MAX_ID_LENGTH) {
      throw new Error(`${where} has no usable id`);
    }
    const slug = readOwnString(raw, 'slug');
    if (slug === null || !SLUG_PATTERN.test(slug) || slug.length > 200) {
      throw new Error(`${where} has no usable slug`);
    }
    const sourceUrl = readOwnString(raw, 'sourceUrl');
    if (sourceUrl === null || sourceUrl.length > MAX_URL_LENGTH) {
      throw new Error(`${where} has no usable source URL`);
    }
    const from = readPictures(ownProp(raw, 'from'), `${where} from`);
    const to = readPictures(ownProp(raw, 'to'), `${where} to`);
    if (to.thumbnail === null || to.images.length === 0) {
      throw new Error(`${where} has no new picture`);
    }
    const restore = readPictures(ownProp(raw, 'restore'), `${where} restore`);
    if (
      restore.thumbnail !== from.thumbnail ||
      restore.images.length !== from.images.length ||
      restore.images.some((u, k) => u !== from.images[k])
    ) {
      throw new Error(`${where} restore does not match its old pictures`);
    }
    if (seen.has(id)) throw new Error(`${where} repeats ${id}`);
    seen.add(id);
    rows.push({ id, slug, from, to, sourceUrl });
  }
  return rows;
}

/** A master goes back only while it still has the thumbnail this job gave it. */
export async function planRevert(
  supabase: RateSupabaseClient,
  rows: readonly ImageWrite[]
): Promise<ImagePlan> {
  const current = new Map<string, MasterRow>();
  for (const m of await readMasters(
    supabase,
    'id',
    rows.map(r => r.id),
    false
  )) {
    current.set(m.id, m);
  }
  const writes: ImageWrite[] = [];
  const skipped: ImageSkip[] = [];
  for (const r of [...rows].reverse()) {
    const m = current.get(r.id);
    if (m === undefined) skipped.push({ slug: r.slug, reason: `row ${r.id} not found` });
    else if (m.thumbnail === r.to.thumbnail) writes.push({ ...r, from: r.to, to: r.from });
    else if (m.thumbnail === r.from.thumbnail) {
      skipped.push({
        slug: r.slug,
        reason: 'already at the old thumbnail (never written or reverted)',
      });
    } else {
      skipped.push({
        slug: r.slug,
        reason: `the thumbnail is now ${JSON.stringify(m.thumbnail)}: left alone`,
      });
    }
  }
  return { writes, skipped };
}

/* -------------------------------------------------------------------------- */
/* Run                                                                         */
/* -------------------------------------------------------------------------- */

export interface SetImagesResult {
  readonly plan: ImagePlan;
  readonly written: number;
  readonly snapshotPath: string | null;
}

async function updateMaster(supabase: unknown, w: ImageWrite): Promise<number> {
  let q: unknown = callClientMethod(
    callClientMethod(supabase, 'from', 'master_products'),
    'update',
    { images: [...w.to.images], thumbnail: w.to.thumbnail }
  );
  q = callClientMethod(q, 'eq', 'id', w.id);
  q = callClientMethod(q, 'eq', 'status', 'published');
  q =
    w.from.thumbnail === null
      ? callClientMethod(q, 'is', 'thumbnail', null)
      : callClientMethod(q, 'eq', 'thumbnail', w.from.thumbnail);
  q = callClientMethod(q, 'select', 'id');
  const { data, errorMessage } = readSupabaseResponse(await awaitQueryResult(q));
  if (errorMessage !== null) throw new Error(errorMessage);
  return denseArrayElements(data).length;
}

function logPlan(plan: ImagePlan, mode: string): void {
  for (const w of plan.writes) {
    logger.info(
      'images.write',
      `${w.slug}: ${String(w.from.thumbnail)} -> ${String(w.to.thumbnail)} (${w.to.images.length} picture(s), source ${w.sourceUrl})`
    );
  }
  for (const s of plan.skipped) logger.warn('images.skip', `${s.slug}: skipped, ${s.reason}`);
  logger.info(
    'images.plan',
    `Plan [mode=${mode}]: ${plan.writes.length} master(s) to write, ${plan.skipped.length} skipped`
  );
}

export async function setImagesFromSourcesWith(
  supabase: RateSupabaseClient,
  args: SetImagesArgs,
  options: {
    readonly probe?: ImageProbe;
    readonly sources?: readonly MasterImageSource[];
    readonly writeSnapshot?: SnapshotWriter;
    readonly readSnapshotFile?: (file: string) => Promise<string>;
  } = {}
): Promise<SetImagesResult> {
  if (!isPlainRecord(args))
    throw new Error('setImagesFromSourcesWith requires a plain args object');
  if (typeof args.apply !== 'boolean')
    throw new Error('setImagesFromSourcesWith requires args.apply');
  const probe = options.probe ?? (url => probeImageUrlDetailed(url));
  const writeSnapshot = options.writeSnapshot ?? createFileSnapshotWriter(args.snapshotDir);
  const readSnapshotFile = options.readSnapshotFile ?? ((file: string) => readFile(file, 'utf8'));
  const expectVal = args.expect;
  if (
    args.apply &&
    (typeof expectVal !== 'number' || !Number.isSafeInteger(expectVal) || expectVal < 0)
  ) {
    throw new Error('--apply needs --expect');
  }

  const plan =
    args.revert !== undefined
      ? await planRevert(supabase, parseImageSnapshot(await readSnapshotFile(args.revert)))
      : await planImages(supabase, options.sources ?? MASTER_IMAGE_SOURCES, probe);
  logPlan(plan, args.apply ? 'APPLY' : 'DRY-RUN');
  const matches = expectVal === undefined ? undefined : plan.writes.length === expectVal;
  if (matches === false) {
    throw new Error(
      `--expect ${String(expectVal)} does not match the plan (${plan.writes.length} master(s)): nothing written`
    );
  }
  if (!args.apply || plan.writes.length === 0) return { plan, written: 0, snapshotPath: null };

  const snapshotPath = await writeSnapshot(buildImageSnapshot(plan));
  logger.info('images.snapshot', `Snapshot written: ${snapshotPath}`);
  let written = 0;
  for (const w of plan.writes) {
    let changed: number;
    try {
      changed = await updateMaster(supabase, w);
    } catch (err) {
      throw new Error(
        `Updating ${w.slug} failed: ${err instanceof Error ? err.message : String(err)} (${written} written before it)`
      );
    }
    if (changed !== 1) {
      throw new Error(
        `Updating ${w.slug} changed ${changed} row(s), not 1: it was edited since the read (${written} written before it)`
      );
    }
    written += 1;
    logger.info('images.written', `${w.slug}: pictures set`);
  }
  return { plan, written, snapshotPath };
}

/* -------------------------------------------------------------------------- */
/* CLI                                                                         */
/* -------------------------------------------------------------------------- */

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
  const { url, host } = resolveBackfillSupabaseTarget(rawUrl);
  logger.info('images.target', `Database host: ${host}`);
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
    const args = parseSetImagesArgs(rawArgv.slice(2));
    if (args.checkSources) {
      const checks = await checkSources(MASTER_IMAGE_SOURCES);
      for (const c of checks) {
        logger.info('images.check', `${c.slug}: ${c.verdict} (${c.reason}) ${c.url}`);
      }
      const bad = checks.filter(c => c.verdict !== 'ok');
      logger.info(
        'images.check',
        `${checks.length - bad.length} of ${checks.length} source URL(s) are working images`
      );
      if (bad.length > 0) process.exit(1);
      return;
    }
    await setImagesFromSourcesWith(await createRateSupabaseClientFromEnv(process.env), args);
  })().catch((err: unknown) => {
    logger.error(
      'images.fatal',
      `Set images from sources failed: ${err instanceof Error ? err.message : String(err)}`
    );
    process.exit(1);
  });
}
