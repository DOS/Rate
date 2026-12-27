/**
 * Guarded free place-thumbnail importer from official websites and Wikimedia Commons (DOS/Rate#4676).
 *
 * Populates legal, cacheable `thumbnail` + `images` on published `place` masters that currently
 * have no picture, from two free sources in strict priority order:
 *   1. Official place website (`place_details.website` / `metadata.source_url`) `og:image`,
 *      `twitter:image`, or JSON-LD `image` / `photo` (rejecting logos, favicons, 1x1 pixels,
 *      placeholders, and all OTA/aggregator/social hosts).
 *   2. Wikimedia Commons (`commons.wikimedia.org` API) by geosearch (`<= 250 m` + name token
 *      overlap) or exact place name + city/province search, verifying a free license (`CC-BY`,
 *      `CC-BY-SA`, `CC0`, `Public domain`) and recording license/attribution metadata.
 *
 * Google Places photos, OTA photos, social media images, and unattributed search results are
 * never scraped or cached.
 *
 * Usage (from apps/importer, with target database env loaded):
 *   pnpm exec tsx src/shopee/jobs/set-free-place-photos.ts --category hotels --limit 50
 *   pnpm exec tsx src/shopee/jobs/set-free-place-photos.ts --category hotels --apply --expect <n>
 *   pnpm exec tsx src/shopee/jobs/set-free-place-photos.ts --only <slug1,slug2> --apply --expect <n>
 *   pnpm exec tsx src/shopee/jobs/set-free-place-photos.ts --revert <snapshot>
 *   pnpm exec tsx src/shopee/jobs/set-free-place-photos.ts --revert <snapshot> --apply --expect <n>
 */

import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import dotenv from 'dotenv';
import { createImporterLogger } from '../logger.js';
import {
  fetchBody,
  fetchPage,
  type FetchBodyOptions,
  type FetchedBody,
} from '../official-site-fetch.js';
import { assertOnlyKnown, onlyHint, parseOnlyList } from '../only-filter.js';
import {
  MAX_PHOTO_BYTES,
  resolvePlacePhoto,
  type PickedPlacePhoto,
  type PlacePhotoDeps,
  type PlacePhotoPickResult,
  type PlacePhotoSource,
  type WikimediaGeoHit,
  type WikimediaImageInfo,
} from '../place-photo-picker.js';
import { effectiveProvinceCode, UNRESOLVED_PLACE_PROVINCE } from '../place-province.js';
import type { RateSupabaseClient } from '../types.js';
import {
  DEFAULT_SNAPSHOT_DIR,
  createRateSupabaseClientFromEnv,
  describeDbError,
} from './rekey-previous-slugs.js';

const logger = createImporterLogger('SetFreePlacePhotosJob');

const PAGE_SIZE = 1000;
export const MAX_PLACE_PHOTO_PAGES = 1_000;
const IN_CHUNK = 100;
const FETCH_CONCURRENCY = 4;
const MAX_FETCH_CONCURRENCY = 32;
const MAX_CLI_ARG_LENGTH = 4096;
const MAX_ONLY_ARG_LENGTH = 65_536;
const MAX_SNAPSHOT_CREATED_AT_LENGTH = 128;
const MAX_SANITIZE_DEPTH = 16;
const MAX_SAMPLES = 10;
const COMMONS_API_BASE = 'https://commons.wikimedia.org/w/api.php';
const MAX_COMMONS_API_BYTES = 600_000;
const DEFAULT_COMMONS_GEO_RADIUS_M = 250;

const UNSAFE_OBJECT_KEYS: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype']);

function hasLoneSurrogate(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < value.length ? value.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        i += 1;
      } else {
        return true;
      }
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

function validateSafePathArg(value: unknown, flagName: string): string {
  if (typeof value !== 'string') {
    throw new Error(`${flagName} must be a non-empty path`);
  }
  if (
    value.trim() === '' ||
    value.length > MAX_CLI_ARG_LENGTH ||
    /\p{Cc}/u.test(value) ||
    hasLoneSurrogate(value)
  ) {
    throw new Error(
      `${flagName} must be a non-empty path without control characters or lone surrogates`
    );
  }
  if (value === '..' || /(?:^|[\\/])\.\.(?:$|[\\/])/.test(value)) {
    throw new Error(`${flagName} must not contain path traversal segments (..)`);
  }
  return value;
}

function validateSnapshotCreatedAt(value: unknown): string {
  if (typeof value !== 'string') {
    throw new Error('createdAt must be a non-empty string');
  }
  if (
    value.trim() === '' ||
    value.length > MAX_SNAPSHOT_CREATED_AT_LENGTH ||
    /\p{Cc}/u.test(value) ||
    hasLoneSurrogate(value)
  ) {
    throw new Error(
      'createdAt must be a non-empty timestamp without control characters or lone surrogates'
    );
  }
  if (/[\\/]/.test(value) || value.includes('..') || !/^[0-9A-Za-z._:+-]+$/.test(value)) {
    throw new Error(`createdAt contains unsafe path characters: ${JSON.stringify(value)}`);
  }
  return value;
}

function isUnsafeObjectKey(key: string): boolean {
  return UNSAFE_OBJECT_KEYS.has(key);
}

function safeErrorMessage(err: unknown): string {
  if (err instanceof Error && typeof err.message === 'string') return err.message;
  try {
    return String(err);
  } catch {
    return 'unknown error';
  }
}

/* ------------------------------------------------------------------------------------------ */
/* Arguments                                                                                  */
/* ------------------------------------------------------------------------------------------ */

export interface PlacePhotoArgs {
  readonly apply: boolean;
  readonly expect?: number;
  readonly category?: string;
  readonly limit?: number;
  readonly only?: readonly string[];
  readonly snapshotDir?: string;
  readonly revert?: string;
  readonly reportJson?: string;
}

export function parsePlacePhotoArgs(argv: readonly string[]): PlacePhotoArgs {
  const flags = new Set<string>();
  const values = new Map<string, string>();
  const valued = new Set([
    '--expect',
    '--category',
    '--limit',
    '--only',
    '--snapshot-dir',
    '--revert',
    '--report-json',
  ]);

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === '--apply') {
      if (flags.has(arg)) throw new Error(`${arg} is repeated`);
      flags.add(arg);
    } else if (valued.has(arg)) {
      const value = argv[i + 1];
      if (value === undefined || value.startsWith('--')) throw new Error(`${arg} needs a value`);
      const maxLength = arg === '--only' ? MAX_ONLY_ARG_LENGTH : MAX_CLI_ARG_LENGTH;
      if (value.length > maxLength || /\p{Cc}/u.test(value) || hasLoneSurrogate(value)) {
        throw new Error(
          `${arg} has a value that is too long or holds a control character or lone surrogate`
        );
      }
      if (values.has(arg)) throw new Error(`${arg} is repeated`);
      values.set(arg, value);
      i += 1;
    } else {
      throw new Error(`unknown or malformed argument ${JSON.stringify(arg)}`);
    }
  }

  const apply = flags.has('--apply');
  let expect: number | undefined;
  const expectRaw = values.get('--expect');
  if (expectRaw !== undefined) {
    if (!/^\d+$/.test(expectRaw.trim()) || !Number.isSafeInteger(Number(expectRaw))) {
      throw new Error(`--expect needs a whole number, got ${JSON.stringify(expectRaw)}`);
    }
    expect = Number(expectRaw);
  }

  let limit: number | undefined;
  const limitRaw = values.get('--limit');
  if (limitRaw !== undefined) {
    if (
      !/^\d+$/.test(limitRaw.trim()) ||
      !Number.isSafeInteger(Number(limitRaw)) ||
      Number(limitRaw) < 1
    ) {
      throw new Error(`--limit needs a positive integer, got ${JSON.stringify(limitRaw)}`);
    }
    limit = Number(limitRaw);
  }

  let category: string | undefined;
  const categoryRaw = values.get('--category');
  if (categoryRaw !== undefined) {
    const trimmed = categoryRaw.trim().toLowerCase();
    if (!/^[a-z0-9][a-z0-9-]{0,120}$/.test(trimmed)) {
      throw new Error(`--category needs a valid category slug, got ${JSON.stringify(categoryRaw)}`);
    }
    category = trimmed;
  }

  const snapshotDirRaw = values.get('--snapshot-dir');
  const snapshotDir =
    snapshotDirRaw !== undefined
      ? validateSafePathArg(snapshotDirRaw, '--snapshot-dir')
      : undefined;
  const revertRaw = values.get('--revert');
  const revert = revertRaw !== undefined ? validateSafePathArg(revertRaw, '--revert') : undefined;
  const reportJsonRaw = values.get('--report-json');
  const reportJson =
    reportJsonRaw !== undefined ? validateSafePathArg(reportJsonRaw, '--report-json') : undefined;

  if (apply && expect === undefined) throw new Error('--apply needs --expect <masters>');
  if (!apply && expect !== undefined) throw new Error('--expect only goes with --apply');
  if (!apply && snapshotDir !== undefined) {
    throw new Error('--snapshot-dir only goes with --apply');
  }

  if (revert !== undefined) {
    if (snapshotDir !== undefined) {
      throw new Error('--revert reads a snapshot: it takes no --snapshot-dir');
    }
    if (values.has('--only')) {
      throw new Error('--revert reads a snapshot: it takes no --only');
    }
    if (category !== undefined) {
      throw new Error('--revert reads a snapshot: it takes no --category');
    }
    if (limit !== undefined) {
      throw new Error('--revert reads a snapshot: it takes no --limit');
    }
  }
  if (reportJson !== undefined && (apply || revert !== undefined)) {
    throw new Error('--report-json only goes with a dry run of the plan');
  }

  const only = values.has('--only') ? parseOnlyList(values.get('--only')!, 'slugs') : undefined;

  return {
    apply,
    ...(expect !== undefined ? { expect } : {}),
    ...(category !== undefined ? { category } : {}),
    ...(limit !== undefined ? { limit } : {}),
    ...(only !== undefined ? { only } : {}),
    ...(snapshotDir !== undefined ? { snapshotDir } : {}),
    ...(revert !== undefined ? { revert } : {}),
    ...(reportJson !== undefined ? { reportJson } : {}),
  };
}

/* ------------------------------------------------------------------------------------------ */
/* Store types                                                                                */
/* ------------------------------------------------------------------------------------------ */

export interface PlaceMasterRow {
  readonly id: string;
  readonly slug: string;
  readonly model_key: string;
  readonly name: string;
  readonly category_id: string | null;
  readonly category_slug: string | null;
  readonly item_id: string | null;
  readonly images: readonly string[];
  readonly thumbnail: string | null;
  readonly metadata: Record<string, unknown>;
  readonly updated_at: string;
  readonly website: string | null;
  readonly province_code: string | null;
  readonly address: string | null;
  readonly geo_lat: number | null;
  readonly geo_lng: number | null;
}

export interface PlaceItemRow {
  readonly id: string;
  readonly images: readonly string[];
  readonly thumbnail: string | null;
}

export interface PlacePhotoWrite {
  readonly masterId: string;
  readonly itemId: string | null;
  readonly slug: string;
  readonly modelKey: string;
  readonly name: string;
  readonly categorySlug: string | null;
  readonly photoUrl: string;
  readonly source: PlacePhotoSource;
  readonly imageSource: Record<string, unknown>;
  readonly previous: {
    readonly master: {
      readonly images: readonly string[];
      readonly thumbnail: string | null;
      readonly metadata: Record<string, unknown>;
      readonly updated_at: string;
    };
    readonly item: { readonly images: readonly string[]; readonly thumbnail: string | null } | null;
  };
}

export interface PlacePhotoRestoreOutcome {
  readonly master: number;
  readonly item: number;
  readonly itemOnlyRestore?: boolean;
  readonly partialWarning?: string;
}

export interface PlacePhotoStore {
  listPlaces(categorySlug?: string): Promise<PlaceMasterRow[]>;
  listItems(ids: readonly string[]): Promise<Map<string, PlaceItemRow>>;
  writePhoto(w: PlacePhotoWrite): Promise<{ master: number; item: number }>;
  restorePhoto(w: PlacePhotoWrite): Promise<PlacePhotoRestoreOutcome>;
}

/* ------------------------------------------------------------------------------------------ */
/* Province -> city/province search label                                                     */
/* ------------------------------------------------------------------------------------------ */

const PROVINCE_SEARCH_LABELS: Readonly<Record<string, string>> = Object.assign(
  Object.create(null) as Record<string, string>,
  {
    hcm: 'Ho Chi Minh City',
    hanoi: 'Hanoi',
    danang: 'Da Nang',
    haiphong: 'Hai Phong',
    cantho: 'Can Tho',
    dongnai: 'Dong Nai',
    lamdong: 'Da Lat',
    khanhhoa: 'Nha Trang',
    laocai: 'Sa Pa',
    quangnam: 'Hoi An',
    binhduong: 'Binh Duong',
    kiengiang: 'Phu Quoc',
    bariavungtau: 'Vung Tau',
    'hung-yen': 'Hung Yen',
    thuathienhue: 'Hue',
    hue: 'Hue',
    quangninh: 'Ha Long',
    binhthuan: 'Phan Thiet',
    ninhthuan: 'Ninh Thuan',
    nghean: 'Nghe An',
    thanhhoa: 'Thanh Hoa',
  }
);

export function cityLabelForPlace(
  provinceCode: string | null,
  address: string | null
): string | null {
  const code = effectiveProvinceCode(provinceCode, address);
  if (!code || code === UNRESOLVED_PLACE_PROVINCE) return null;
  const normalized = code.toLowerCase();
  if (Object.hasOwn(PROVINCE_SEARCH_LABELS, normalized)) {
    return PROVINCE_SEARCH_LABELS[normalized]!;
  }
  return code.replace(/[-_]+/g, ' ').trim() || null;
}

/* ------------------------------------------------------------------------------------------ */
/* Planning                                                                                   */
/* ------------------------------------------------------------------------------------------ */

export type PlacePhotoOutcome = 'photo' | 'has-image' | 'no-photo';

export interface PlacePhotoReportRow {
  readonly slug: string;
  readonly modelKey: string;
  readonly name: string;
  readonly categorySlug: string | null;
  readonly website: string | null;
  readonly outcome: PlacePhotoOutcome;
  readonly photo?: PickedPlacePhoto;
  readonly rejected: PlacePhotoPickResult['rejected'];
}

export interface PlacePhotoPlan {
  readonly writes: readonly PlacePhotoWrite[];
  readonly reports: readonly PlacePhotoReportRow[];
  readonly totalPlaces: number;
  readonly hasImageCount: number;
  readonly evaluatedCount: number;
  readonly noPhotoCount: number;
  readonly bySource: Readonly<Record<PlacePhotoSource, number>>;
}

export interface PlacePhotoPlanDeps {
  readonly resolvePhoto: (place: PlaceMasterRow) => Promise<PlacePhotoPickResult>;
  readonly now?: () => Date;
  readonly concurrency?: number;
}

function hasPicture(row: { images: readonly string[]; thumbnail: string | null }): boolean {
  return (row.thumbnail ?? '').trim() !== '' || row.images.some(i => (i ?? '').trim() !== '');
}

function officialWebsiteOf(place: PlaceMasterRow): string | null {
  const direct = (place.website ?? '').trim();
  if (direct) return direct;
  const sourceUrl = isPlainRecord(place.metadata)
    ? readOwnPropStrict(place.metadata, 'source_url')
    : undefined;
  if (typeof sourceUrl === 'string' && sourceUrl.trim() !== '') {
    return sourceUrl.trim();
  }
  return null;
}

function normalizeConcurrency(limit: unknown): number {
  if (typeof limit !== 'number' || !Number.isFinite(limit) || limit < 1) {
    return FETCH_CONCURRENCY;
  }
  const truncated = Math.floor(limit);
  if (truncated < 1) return FETCH_CONCURRENCY;
  return Math.min(MAX_FETCH_CONCURRENCY, truncated);
}

async function mapLimit<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T) => Promise<R>
): Promise<R[]> {
  const dense: T[] = [];
  for (let i = 0; i < items.length; i += 1) {
    if (Object.hasOwn(items, String(i))) {
      dense.push(items[i]!);
    }
  }
  if (dense.length === 0) return [];
  const concurrency = normalizeConcurrency(limit);
  const out: R[] = new Array<R>(dense.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(concurrency, dense.length) }, async () => {
      while (next < dense.length) {
        const i = next;
        next += 1;
        out[i] = await fn(dense[i]!);
      }
    })
  );
  return out;
}

function buildImageSourceMetadata(
  photo: PickedPlacePhoto,
  pickedAt: string
): Record<string, unknown> {
  if (photo.commons) {
    return {
      kind: 'free_place_photo',
      url: photo.url,
      via: photo.source,
      format: photo.format,
      width: photo.width,
      height: photo.height,
      commons_file: photo.commons.fileTitle,
      commons_page: photo.commons.pageUrl,
      license: photo.commons.license,
      license_url: photo.commons.licenseUrl,
      author: photo.commons.author,
      credit: photo.commons.credit,
      distance_m: photo.commons.distanceMeters,
      picked_at: pickedAt,
    };
  }
  return {
    kind: 'free_place_photo',
    url: photo.url,
    via: photo.source,
    page: photo.pageUrl ?? null,
    same_site: photo.sameSite,
    format: photo.format,
    width: photo.width,
    height: photo.height,
    picked_at: pickedAt,
  };
}

export async function planPlacePhotos(
  store: PlacePhotoStore,
  deps: PlacePhotoPlanDeps,
  options: {
    readonly category?: string;
    readonly only?: readonly string[];
    readonly limit?: number;
  } = {}
): Promise<PlacePhotoPlan> {
  const rawPlaces = await store.listPlaces(options.category);
  const allPlaces: PlaceMasterRow[] = [];
  for (let i = 0; i < rawPlaces.length; i += 1) {
    if (Object.hasOwn(rawPlaces, String(i)) && rawPlaces[i]) {
      allPlaces.push(rawPlaces[i]!);
    }
  }

  let selected = allPlaces;
  if (options.only !== undefined) {
    const known = new Set<string>();
    for (const p of allPlaces) {
      if (p.slug) known.add(p.slug);
      if (p.model_key) known.add(p.model_key);
    }
    assertOnlyKnown(options.only, known, 'published place');
    const onlySet = new Set(options.only);
    selected = allPlaces.filter(p => onlySet.has(p.slug) || onlySet.has(p.model_key));
  }

  const itemIds = [...new Set(selected.map(p => p.item_id).filter((v): v is string => !!v))];
  const items = await store.listItems(itemIds);
  const itemOf = (p: PlaceMasterRow): PlaceItemRow | null =>
    p.item_id ? (items.get(p.item_id) ?? null) : null;
  const masterHasPicture = (p: PlaceMasterRow): boolean => {
    const item = itemOf(p);
    return hasPicture(p) || (item !== null && hasPicture(item));
  };

  const reports: PlacePhotoReportRow[] = [];
  const missing: PlaceMasterRow[] = [];
  let hasImageCount = 0;

  for (const p of selected) {
    if (masterHasPicture(p)) {
      hasImageCount += 1;
      reports.push({
        slug: p.slug,
        modelKey: p.model_key,
        name: p.name,
        categorySlug: p.category_slug,
        website: officialWebsiteOf(p),
        outcome: 'has-image',
        rejected: [],
      });
    } else {
      missing.push(p);
    }
  }

  const toEvaluate = options.limit !== undefined ? missing.slice(0, options.limit) : missing;
  const pickedAt = (deps.now ?? (() => new Date()))().toISOString();

  const evaluated = await mapLimit(
    toEvaluate,
    deps.concurrency ?? FETCH_CONCURRENCY,
    async (place): Promise<{ place: PlaceMasterRow; result: PlacePhotoPickResult }> => ({
      place,
      result: await deps.resolvePhoto(place),
    })
  );

  const writes: PlacePhotoWrite[] = [];
  const bySource: Record<PlacePhotoSource, number> = {
    official_og_image: 0,
    official_twitter_image: 0,
    official_jsonld: 0,
    wikimedia_commons_geosearch: 0,
    wikimedia_commons_search: 0,
  };
  let noPhotoCount = 0;

  for (const { place, result } of evaluated) {
    if (result.photo) {
      bySource[result.photo.source] += 1;
      const item = itemOf(place);
      writes.push({
        masterId: place.id,
        itemId: place.item_id,
        slug: place.slug,
        modelKey: place.model_key,
        name: place.name,
        categorySlug: place.category_slug,
        photoUrl: result.photo.url,
        source: result.photo.source,
        imageSource: buildImageSourceMetadata(result.photo, pickedAt),
        previous: {
          master: {
            images: [...place.images],
            thumbnail: place.thumbnail,
            metadata: place.metadata,
            updated_at: place.updated_at,
          },
          item: item ? { images: [...item.images], thumbnail: item.thumbnail } : null,
        },
      });
      reports.push({
        slug: place.slug,
        modelKey: place.model_key,
        name: place.name,
        categorySlug: place.category_slug,
        website: officialWebsiteOf(place),
        outcome: 'photo',
        photo: result.photo,
        rejected: result.rejected,
      });
    } else {
      noPhotoCount += 1;
      reports.push({
        slug: place.slug,
        modelKey: place.model_key,
        name: place.name,
        categorySlug: place.category_slug,
        website: officialWebsiteOf(place),
        outcome: 'no-photo',
        rejected: result.rejected,
      });
    }
  }

  return {
    writes,
    reports,
    totalPlaces: selected.length,
    hasImageCount,
    evaluatedCount: toEvaluate.length,
    noPhotoCount,
    bySource,
  };
}

export function placePhotoPinHint(plan: PlacePhotoPlan): string | null {
  return onlyHint(plan.writes.map(w => w.slug || w.modelKey));
}

export function formatPlacePhotoPlan(plan: PlacePhotoPlan): string {
  const lines: string[] = [];
  lines.push(`masters to change: ${plan.writes.length}`);
  lines.push(
    `places: ${plan.totalPlaces} total, ${plan.hasImageCount} already have a picture (left alone), ${plan.evaluatedCount} evaluated, ${plan.writes.length} matched, ${plan.noPhotoCount} no photo found`
  );
  const sourceEntries = (Object.entries(plan.bySource) as Array<[PlacePhotoSource, number]>).filter(
    ([, n]) => n > 0
  );
  lines.push(`photo sources: ${sourceEntries.map(([k, v]) => `${k} ${v}`).join(', ') || 'none'}`);
  lines.push('samples:');
  for (const w of plan.writes.slice(0, MAX_SAMPLES)) {
    const license =
      typeof w.imageSource.license === 'string' ? `, license ${w.imageSource.license}` : '';
    lines.push(
      `  ${w.slug || w.modelKey} "${w.name}" <- ${w.photoUrl} (via ${w.source}${license})`
    );
  }
  return lines.join('\n');
}

/* ------------------------------------------------------------------------------------------ */
/* Snapshot                                                                                   */
/* ------------------------------------------------------------------------------------------ */

export interface PlacePhotoSnapshot {
  readonly version: 1;
  readonly createdAt: string;
  readonly writes: readonly PlacePhotoWrite[];
}

export type PlacePhotoSnapshotWriter = (snapshot: PlacePhotoSnapshot) => Promise<string>;

export function buildPlacePhotoSnapshot(
  plan: PlacePhotoPlan,
  now: Date = new Date()
): PlacePhotoSnapshot {
  return { version: 1, createdAt: now.toISOString(), writes: plan.writes };
}

export function createPlacePhotoSnapshotWriter(
  dir: string = DEFAULT_SNAPSHOT_DIR
): PlacePhotoSnapshotWriter {
  const safeDir = validateSafePathArg(dir, 'snapshotDir');
  const resolvedDir = path.resolve(safeDir);
  return async snapshot => {
    if (!isPlainRecord(snapshot)) {
      throw new Error('snapshot must be a plain object');
    }
    const rawCreatedAt = readOwnPropStrict(snapshot, 'createdAt');
    if (rawCreatedAt === OWN_PROP_THREW) {
      throw new Error('snapshot createdAt getter threw');
    }
    const createdAt = validateSnapshotCreatedAt(rawCreatedAt);
    const filename = `set-free-place-photos-${createdAt.replace(/[:.]/g, '-')}.json`;
    if (path.basename(filename) !== filename || filename.includes('..') || /[\\/]/.test(filename)) {
      throw new Error(
        `snapshot createdAt produces an unsafe filename: ${JSON.stringify(createdAt)}`
      );
    }
    const file = path.resolve(resolvedDir, filename);
    const rel = path.relative(resolvedDir, file);
    if (
      !rel ||
      rel === '.' ||
      rel === '..' ||
      rel.startsWith(`..${path.sep}`) ||
      rel.includes(path.sep) ||
      rel.includes('/') ||
      rel.includes('\\') ||
      path.isAbsolute(rel)
    ) {
      throw new Error(`snapshot path escapes snapshot directory: ${filename}`);
    }
    const text = `${JSON.stringify(snapshot, null, 2)}\n`;
    await mkdir(resolvedDir, { recursive: true });
    await writeFile(file, text, { flag: 'wx', encoding: 'utf8' });
    const back = await readFile(file, 'utf8');
    if (back !== text) throw new Error(`snapshot ${file} does not read back as written`);
    return file;
  };
}

const VALID_SOURCES: ReadonlySet<string> = new Set<PlacePhotoSource>([
  'official_og_image',
  'official_twitter_image',
  'official_jsonld',
  'wikimedia_commons_geosearch',
  'wikimedia_commons_search',
]);

function isRestorableSourceUrl(value: unknown): boolean {
  return value === null || (typeof value === 'string' && /^https:\/\/[^\s]+$/.test(value));
}

function isRestorablePicture(value: unknown): boolean {
  return typeof value === 'string' && (value.trim() === '' || /^https:\/\/[^\s]+$/.test(value));
}

export function parsePlacePhotoSnapshot(raw: unknown): PlacePhotoSnapshot {
  const fail = (why: string): never => {
    throw new Error(`not a place-photo snapshot: ${why}`);
  };
  if (!isPlainRecord(raw)) return fail('not an object');
  if (readOwnPropStrict(raw, 'version') !== 1) return fail('version is not 1');
  const rawCreatedAt = readOwnPropStrict(raw, 'createdAt');
  if (rawCreatedAt === OWN_PROP_THREW) return fail('createdAt');
  let createdAt: string;
  try {
    createdAt = validateSnapshotCreatedAt(rawCreatedAt);
  } catch (err) {
    return fail(safeErrorMessage(err));
  }
  const rawWrites = readOwnPropStrict(raw, 'writes');
  if (rawWrites === OWN_PROP_THREW || !isDenseArray(rawWrites)) return fail('writes');

  const writes: PlacePhotoWrite[] = [];
  for (let i = 0; i < rawWrites.length; i += 1) {
    const w = readOwnPropStrict(rawWrites, String(i));
    if (w === OWN_PROP_THREW || !isPlainRecord(w)) return fail(`write ${i}`);

    const readRequiredStr = (key: string): string => {
      const val = readOwnPropStrict(w, key);
      if (val === OWN_PROP_THREW || typeof val !== 'string' || !val) {
        return fail(`write ${i} ${key}`);
      }
      return val;
    };

    const masterId = readRequiredStr('masterId');
    const modelKey = readRequiredStr('modelKey');
    const name = readRequiredStr('name');
    const photoUrl = readRequiredStr('photoUrl');
    const source = readRequiredStr('source');

    const slug = readOwnPropStrict(w, 'slug');
    if (slug === OWN_PROP_THREW || typeof slug !== 'string') return fail(`write ${i} slug`);

    const itemId = readOwnPropStrict(w, 'itemId');
    if (itemId === OWN_PROP_THREW || (itemId !== null && typeof itemId !== 'string')) {
      return fail(`write ${i} itemId`);
    }

    const categorySlug = readOwnPropStrict(w, 'categorySlug');
    if (
      categorySlug === OWN_PROP_THREW ||
      (categorySlug !== null && typeof categorySlug !== 'string')
    ) {
      return fail(`write ${i} categorySlug`);
    }

    if (!VALID_SOURCES.has(source)) return fail(`write ${i} source`);
    if (!/^https:\/\/[^\s]+$/.test(photoUrl)) {
      return fail(`write ${i} photoUrl is not https`);
    }

    const rawImageSource = readOwnPropStrict(w, 'imageSource');
    if (
      rawImageSource === OWN_PROP_THREW ||
      !isPlainRecord(rawImageSource) ||
      readOwnPropStrict(rawImageSource, 'kind') !== 'free_place_photo'
    ) {
      return fail(`write ${i} imageSource`);
    }
    let cleanImageSource: Record<string, unknown>;
    try {
      cleanImageSource = stripUnsafeRecordKeys(rawImageSource);
    } catch {
      return fail(`write ${i} imageSource`);
    }

    const prev = readOwnPropStrict(w, 'previous');
    if (prev === OWN_PROP_THREW || !isPlainRecord(prev)) return fail(`write ${i} previous`);
    const pm = readOwnPropStrict(prev, 'master');
    if (pm === OWN_PROP_THREW || !isPlainRecord(pm)) return fail(`write ${i} previous`);

    const pmImages = readOwnPropStrict(pm, 'images');
    if (pmImages === OWN_PROP_THREW || !isDenseArray(pmImages)) {
      return fail(`write ${i} previous images must be https URLs`);
    }
    const cleanMasterImages: string[] = [];
    for (let j = 0; j < pmImages.length; j += 1) {
      const img = readOwnPropStrict(pmImages, String(j));
      if (img === OWN_PROP_THREW || !isRestorablePicture(img)) {
        return fail(`write ${i} previous images must be https URLs`);
      }
      cleanMasterImages.push(img as string);
    }

    const pmThumbnail = readOwnPropStrict(pm, 'thumbnail');
    if (
      pmThumbnail === OWN_PROP_THREW ||
      (pmThumbnail !== null && !isRestorablePicture(pmThumbnail))
    ) {
      return fail(`write ${i} previous thumbnail must be an https URL`);
    }

    const pmMetadata = readOwnPropStrict(pm, 'metadata');
    if (pmMetadata === OWN_PROP_THREW || !isPlainRecord(pmMetadata)) {
      return fail(`write ${i} metadata`);
    }
    const hasImageSource = hasOwnStrict(pmMetadata, 'image_source');
    if (hasImageSource === OWN_PROP_THREW) return fail(`write ${i} metadata`);
    if (hasImageSource) {
      const src = readOwnPropStrict(pmMetadata, 'image_source');
      if (src === OWN_PROP_THREW) return fail(`write ${i} metadata`);
      if (src !== null) {
        if (!isPlainRecord(src)) {
          return fail(`write ${i} previous metadata.image_source url must be https`);
        }
        const hasSrcUrl = hasOwnStrict(src, 'url');
        if (hasSrcUrl === OWN_PROP_THREW) {
          return fail(`write ${i} previous metadata.image_source url must be https`);
        }
        if (hasSrcUrl) {
          const srcUrl = readOwnPropStrict(src, 'url');
          if (srcUrl === OWN_PROP_THREW || !isRestorableSourceUrl(srcUrl)) {
            return fail(`write ${i} previous metadata.image_source url must be https`);
          }
        }
      }
    }
    let cleanMetadata: Record<string, unknown>;
    try {
      cleanMetadata = stripUnsafeRecordKeys(pmMetadata);
    } catch {
      return fail(`write ${i} metadata`);
    }

    const pmUpdatedAt = readOwnPropStrict(pm, 'updated_at');
    if (pmUpdatedAt === OWN_PROP_THREW || typeof pmUpdatedAt !== 'string') {
      return fail(`write ${i} updated_at`);
    }

    const prevItem = readOwnPropStrict(prev, 'item');
    if (prevItem === OWN_PROP_THREW) {
      return fail(`write ${i} previous item pictures must be https URLs`);
    }
    let cleanPrevItem: {
      readonly images: readonly string[];
      readonly thumbnail: string | null;
    } | null = null;
    if (prevItem !== null) {
      if (!isPlainRecord(prevItem)) {
        return fail(`write ${i} previous item pictures must be https URLs`);
      }
      const piImages = readOwnPropStrict(prevItem, 'images');
      if (piImages === OWN_PROP_THREW || !isDenseArray(piImages)) {
        return fail(`write ${i} previous item pictures must be https URLs`);
      }
      const cleanItemImages: string[] = [];
      for (let j = 0; j < piImages.length; j += 1) {
        const img = readOwnPropStrict(piImages, String(j));
        if (img === OWN_PROP_THREW || !isRestorablePicture(img)) {
          return fail(`write ${i} previous item pictures must be https URLs`);
        }
        cleanItemImages.push(img as string);
      }
      const piThumbnail = readOwnPropStrict(prevItem, 'thumbnail');
      if (
        piThumbnail === OWN_PROP_THREW ||
        (piThumbnail !== null && !isRestorablePicture(piThumbnail))
      ) {
        return fail(`write ${i} previous item pictures must be https URLs`);
      }
      cleanPrevItem = {
        images: cleanItemImages,
        thumbnail: piThumbnail as string | null,
      };
    }

    writes.push({
      masterId,
      itemId: itemId as string | null,
      slug,
      modelKey,
      name,
      categorySlug: categorySlug as string | null,
      photoUrl,
      source: source as PlacePhotoSource,
      imageSource: cleanImageSource,
      previous: {
        master: {
          images: cleanMasterImages,
          thumbnail: pmThumbnail as string | null,
          metadata: cleanMetadata,
          updated_at: pmUpdatedAt,
        },
        item: cleanPrevItem,
      },
    });
  }

  return { version: 1, createdAt, writes };
}

/* ------------------------------------------------------------------------------------------ */
/* Run & Revert                                                                               */
/* ------------------------------------------------------------------------------------------ */

export interface PlacePhotoResult {
  readonly dryRun: boolean;
  readonly plan: PlacePhotoPlan;
  readonly written: number;
  readonly skipped: readonly string[];
  readonly snapshotPath?: string;
}

export interface PlacePhotoRunDeps extends PlacePhotoPlanDeps {
  readonly writeSnapshot?: PlacePhotoSnapshotWriter;
  readonly announce?: (line: string) => void;
}

export async function runPlacePhotos(
  store: PlacePhotoStore,
  args: PlacePhotoArgs,
  deps: PlacePhotoRunDeps
): Promise<PlacePhotoResult> {
  const plan = await planPlacePhotos(store, deps, {
    ...(args.category !== undefined ? { category: args.category } : {}),
    ...(args.only !== undefined ? { only: args.only } : {}),
    ...(args.limit !== undefined ? { limit: args.limit } : {}),
  });
  if (!args.apply) return { dryRun: true, plan, written: 0, skipped: [] };
  if (args.expect === undefined) throw new Error('apply needs expect: nothing written');
  if (args.expect !== plan.writes.length) {
    throw new Error(
      `--expect ${args.expect} does not match the plan (${plan.writes.length} master(s)): nothing written`
    );
  }
  let snapshotPath: string | undefined;
  if (plan.writes.length > 0) {
    if (!deps.writeSnapshot) throw new Error('apply needs a snapshot writer: nothing written');
    try {
      const snapshot = buildPlacePhotoSnapshot(plan);
      parsePlacePhotoSnapshot(JSON.parse(JSON.stringify(snapshot)));
      snapshotPath = await deps.writeSnapshot(snapshot);
    } catch (err) {
      throw new Error(
        `snapshot could not be written, nothing changed: ${err instanceof Error ? err.message : String(err)}`
      );
    }
    deps.announce?.(`snapshot: ${snapshotPath}`);
  }
  let written = 0;
  const skipped: string[] = [];
  for (const w of plan.writes) {
    let changed: { master: number; item: number };
    try {
      changed = await store.writePhoto(w);
    } catch (err) {
      throw new Error(
        `write failed at ${w.slug || w.modelKey}: ${err instanceof Error ? err.message : String(err)} (written so far: ${written}; snapshot ${snapshotPath ?? 'none'})`
      );
    }
    if (changed.master === 1) written += 1;
    else skipped.push(`${w.slug || w.modelKey} (the row changed since the plan)`);
  }
  return { dryRun: false, plan, written, skipped, ...(snapshotPath ? { snapshotPath } : {}) };
}

export interface PlacePhotoRevertResult {
  readonly dryRun: boolean;
  readonly restored: number;
  readonly itemOnlyRestored: number;
  readonly skipped: readonly string[];
  readonly warnings: readonly string[];
}

export async function runPlacePhotoRevert(
  store: PlacePhotoStore,
  snapshot: PlacePhotoSnapshot,
  args: PlacePhotoArgs
): Promise<PlacePhotoRevertResult> {
  if (!args.apply) {
    return { dryRun: true, restored: 0, itemOnlyRestored: 0, skipped: [], warnings: [] };
  }
  if (args.expect !== snapshot.writes.length) {
    throw new Error(
      `--expect ${args.expect ?? 'missing'} does not match the snapshot (${snapshot.writes.length} master(s)): nothing written`
    );
  }
  let restored = 0;
  let itemOnlyRestored = 0;
  const skipped: string[] = [];
  const warnings: string[] = [];
  for (const w of snapshot.writes) {
    const label = w.slug || w.modelKey;
    let changed: PlacePhotoRestoreOutcome;
    try {
      changed = await store.restorePhoto(w);
    } catch (err) {
      throw new Error(
        `revert failed at ${label}: ${safeErrorMessage(err)} (restored so far: ${restored}; item-only restored so far: ${itemOnlyRestored})`
      );
    }
    if (changed.master === 1) {
      restored += 1;
    } else if (changed.itemOnlyRestore && changed.item > 0) {
      itemOnlyRestored += 1;
    } else if (changed.partialWarning) {
      const msg = `${label} (${changed.partialWarning})`;
      warnings.push(msg);
      skipped.push(msg);
    } else if (changed.item > 0) {
      const msg = `${label} (partial revert: linked item was restored, but master was not reverted)`;
      warnings.push(msg);
      skipped.push(msg);
    } else {
      skipped.push(`${label} (no longer holds the photo this job wrote)`);
    }
  }
  return { dryRun: false, restored, itemOnlyRestored, skipped, warnings };
}

export function formatPlacePhotoRevert(snapshot: PlacePhotoSnapshot): string {
  const lines = [
    `revert of ${snapshot.createdAt}: ${snapshot.writes.length} master(s) would be put back where they still hold the photo this job wrote (nothing written)`,
  ];
  for (const w of snapshot.writes.slice(0, 50)) {
    lines.push(
      `  ${w.slug || w.modelKey}: ${w.photoUrl} -> ${w.previous.master.thumbnail ?? 'no picture'}`
    );
  }
  if (snapshot.writes.length > 50) lines.push(`  ... and ${snapshot.writes.length - 50} more`);
  return lines.join('\n');
}

/* ------------------------------------------------------------------------------------------ */
/* Supabase store                                                                             */
/* ------------------------------------------------------------------------------------------ */

function chunks<T>(items: readonly T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

const asStrings = (v: unknown): string[] => {
  if (!safeIsArray(v)) return [];
  let len: unknown;
  try {
    len = v.length;
  } catch {
    return [];
  }
  if (typeof len !== 'number' || !Number.isSafeInteger(len) || len < 0) return [];
  const out: string[] = [];
  for (let i = 0; i < len; i += 1) {
    if (hasOwnStrict(v, String(i)) !== true) continue;
    const item = readOwnPropStrict(v, String(i));
    if (typeof item === 'string') out.push(item);
  }
  return out;
};
const asFiniteNumber = (v: unknown): number | null => {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v === 'string' && v.trim() !== '') {
    const n = Number(v);
    if (Number.isFinite(n)) return n;
  }
  return null;
};

const OWN_PROP_THREW = Symbol('place-photo-own-prop-threw');

function safeIsArray(value: unknown): value is unknown[] {
  try {
    return Array.isArray(value);
  } catch {
    return false;
  }
}

function isDenseArray(value: unknown): value is readonly unknown[] {
  if (!safeIsArray(value)) return false;
  let len: unknown;
  try {
    len = value.length;
  } catch {
    return false;
  }
  if (typeof len !== 'number' || !Number.isSafeInteger(len) || len < 0) return false;
  for (let i = 0; i < len; i += 1) {
    if (hasOwnStrict(value, String(i)) !== true) return false;
  }
  return true;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || safeIsArray(value)) {
    return false;
  }
  try {
    const proto = Object.getPrototypeOf(value);
    return proto === Object.prototype || proto === null;
  } catch {
    return false;
  }
}

function hasOwnStrict(record: object, key: string): boolean | typeof OWN_PROP_THREW {
  try {
    return Object.hasOwn(record, key);
  } catch {
    return OWN_PROP_THREW;
  }
}

function readOwnPropStrict(record: object, key: string): unknown {
  try {
    return Object.hasOwn(record, key) ? (record as Record<string, unknown>)[key] : undefined;
  } catch {
    return OWN_PROP_THREW;
  }
}

function sanitizeNestedValue(value: unknown, depth: number, seen: WeakSet<object>): unknown {
  if (value === null || typeof value !== 'object') {
    return value;
  }
  if (depth >= MAX_SANITIZE_DEPTH) {
    throw new Error(`metadata nested too deeply (max depth ${MAX_SANITIZE_DEPTH})`);
  }
  if (seen.has(value)) {
    throw new Error('metadata contains circular reference');
  }
  if (safeIsArray(value)) {
    seen.add(value);
    try {
      const out: unknown[] = [];
      for (let i = 0; i < value.length; i += 1) {
        if (hasOwnStrict(value, String(i)) !== true) continue;
        const item = readOwnPropStrict(value, String(i));
        if (item === OWN_PROP_THREW) {
          throw new Error(`unreadable array index ${i}`);
        }
        out.push(sanitizeNestedValue(item, depth + 1, seen));
      }
      return out;
    } finally {
      seen.delete(value);
    }
  }
  if (isPlainRecord(value)) {
    return stripUnsafeRecordKeys(value, depth, seen);
  }
  return value;
}

function stripUnsafeRecordKeys(
  record: Record<string, unknown>,
  depth = 0,
  seen: WeakSet<object> = new WeakSet()
): Record<string, unknown> {
  if (depth >= MAX_SANITIZE_DEPTH) {
    throw new Error(`metadata nested too deeply (max depth ${MAX_SANITIZE_DEPTH})`);
  }
  if (seen.has(record)) {
    throw new Error('metadata contains circular reference');
  }
  const clean: Record<string, unknown> = {};
  seen.add(record);
  try {
    const keys = Object.keys(record);
    for (let i = 0; i < keys.length; i += 1) {
      const key = keys[i]!;
      if (isUnsafeObjectKey(key)) continue;
      const val = readOwnPropStrict(record, key);
      if (val === OWN_PROP_THREW) {
        throw new Error(`unreadable property ${JSON.stringify(key)}`);
      }
      Object.defineProperty(clean, key, {
        value: sanitizeNestedValue(val, depth + 1, seen),
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
  } finally {
    seen.delete(record);
  }
  return clean;
}

function requireRowId(row: Record<string, unknown>, field: string, action: string): string {
  const raw = readOwnPropStrict(row, field);
  if (raw === OWN_PROP_THREW) {
    throw new Error(`${action}: row ${field} getter threw`);
  }
  if (typeof raw !== 'string' || raw.trim() === '') {
    throw new Error(`${action}: row missing valid string ${field}`);
  }
  return raw;
}

function snapshotPlainRow(row: Record<string, unknown>): Record<string, unknown> | null {
  let keys: string[];
  try {
    keys = Object.getOwnPropertyNames(row);
  } catch {
    return null;
  }
  const copy = Object.create(null) as Record<string, unknown>;
  for (let i = 0; i < keys.length; i += 1) {
    const key = keys[i]!;
    const value = readOwnPropStrict(row, key);
    if (value === OWN_PROP_THREW) {
      return null;
    }
    copy[key] = value;
  }
  return copy;
}

function formatActionError(action: string | undefined, detail: string): string {
  return action ? `${action}: ${detail}` : detail;
}

function formatPlacePhotoDbError(rawError: unknown): string {
  if (rawError === OWN_PROP_THREW) {
    return 'PostgREST response error getter threw';
  }
  if (typeof rawError === 'string') {
    const clean = rawError
      .replace(/\p{Cc}+/gu, ' ')
      .trim()
      .slice(0, 500);
    return clean || 'no error detail returned by the API';
  }
  if (typeof rawError === 'object' && rawError !== null && !safeIsArray(rawError)) {
    try {
      const described = describeDbError(rawError as Parameters<typeof describeDbError>[0]);
      if (described !== 'no error detail returned by the API') {
        return described;
      }
      if (rawError instanceof Error && typeof rawError.message === 'string') {
        const clean = rawError.message
          .replace(/\p{Cc}+/gu, ' ')
          .trim()
          .slice(0, 500);
        if (clean) return clean;
      }
      return described;
    } catch {
      return 'no error detail returned by the API';
    }
  }
  return 'no error detail returned by the API';
}

type PlacePhotoPostgrestStatusResult =
  | { readonly ok: true; readonly status: number | undefined }
  | { readonly ok: false; readonly problem: string };

function validatePlacePhotoPostgrestStatus(
  envelope: Record<string, unknown>
): PlacePhotoPostgrestStatusResult {
  const hasStatus = hasOwnStrict(envelope, 'status');
  if (hasStatus === OWN_PROP_THREW) {
    return { ok: false, problem: 'PostgREST response status getter threw' };
  }
  if (!hasStatus) return { ok: true, status: undefined };
  const status = readOwnPropStrict(envelope, 'status');
  if (status === undefined) return { ok: true, status: undefined };
  if (status === OWN_PROP_THREW) {
    return { ok: false, problem: 'PostgREST response status getter threw' };
  }
  if (typeof status !== 'number' || !Number.isInteger(status) || Object.is(status, -0)) {
    const described = Object.is(status, -0)
      ? '-0'
      : typeof status === 'number'
        ? String(status)
        : typeof status;
    return { ok: false, problem: `PostgREST returned invalid HTTP status (${described})` };
  }
  if (status === 0 || status < 200 || status === 204 || status === 205 || status >= 300) {
    return { ok: false, problem: `PostgREST returned HTTP status ${status}` };
  }
  return { ok: true, status };
}

function validatePlacePhotoPostgrestEnvelope(
  raw: unknown,
  action?: string
): { readonly data: unknown; readonly status: number | undefined } {
  if (!isPlainRecord(raw)) {
    throw new Error(formatActionError(action, 'PostgREST returned a malformed response envelope'));
  }
  const hasData = hasOwnStrict(raw, 'data');
  const hasError = hasOwnStrict(raw, 'error');
  if (hasData === OWN_PROP_THREW || hasError === OWN_PROP_THREW) {
    throw new Error(
      formatActionError(action, 'PostgREST returned an unreadable response envelope')
    );
  }
  const rawError = hasError ? readOwnPropStrict(raw, 'error') : undefined;
  if (rawError !== null && rawError !== undefined) {
    throw new Error(formatActionError(action, formatPlacePhotoDbError(rawError)));
  }
  const statusResult = validatePlacePhotoPostgrestStatus(raw);
  if (!statusResult.ok) {
    throw new Error(formatActionError(action, statusResult.problem));
  }
  if (!hasData && !hasError) {
    throw new Error(formatActionError(action, 'PostgREST returned an empty response envelope'));
  }
  const data = hasData ? readOwnPropStrict(raw, 'data') : undefined;
  if (data === OWN_PROP_THREW) {
    throw new Error(formatActionError(action, 'PostgREST response data getter threw'));
  }
  if (!hasData || data === undefined) {
    throw new Error(formatActionError(action, 'PostgREST returned a response without data'));
  }
  return { data, status: statusResult.status };
}

/**
 * Validates a PostgREST array-returning envelope (DOS/Rate#5205): fails closed on non-plain
 * envelopes, throwing getters / revoked proxies, missing data/error, non-null errors,
 * invalid/0/1xx/204/205/3xx/4xx/5xx HTTP statuses, non-array `data`, and malformed/throwing rows.
 */
function readPlacePhotoPostgrestArray(raw: unknown, action?: string): Record<string, unknown>[] {
  const { data } = validatePlacePhotoPostgrestEnvelope(raw, action);
  if (!safeIsArray(data)) {
    throw new Error(formatActionError(action, 'PostgREST returned non-array data'));
  }
  let len: unknown;
  try {
    len = data.length;
  } catch {
    throw new Error(formatActionError(action, 'PostgREST returned unreadable array data'));
  }
  if (typeof len !== 'number' || !Number.isSafeInteger(len) || len < 0) {
    throw new Error(formatActionError(action, 'PostgREST returned unreadable array data'));
  }
  const rows: Record<string, unknown>[] = [];
  for (let i = 0; i < len; i += 1) {
    const indexKey = String(i);
    const present = hasOwnStrict(data, indexKey);
    if (present === OWN_PROP_THREW) {
      throw new Error(
        formatActionError(action, `PostgREST returned an unreadable row at index ${i}`)
      );
    }
    if (!present) {
      throw new Error(
        formatActionError(action, `PostgREST returned a malformed row at index ${i}`)
      );
    }
    const row = readOwnPropStrict(data, indexKey);
    if (row === OWN_PROP_THREW) {
      throw new Error(
        formatActionError(action, `PostgREST returned an unreadable row at index ${i}`)
      );
    }
    if (!isPlainRecord(row)) {
      throw new Error(
        formatActionError(action, `PostgREST returned a malformed row at index ${i}`)
      );
    }
    const safeRow = snapshotPlainRow(row);
    if (!safeRow) {
      throw new Error(
        formatActionError(action, `PostgREST returned an unreadable row at index ${i}`)
      );
    }
    rows.push(safeRow);
  }
  return rows;
}

/**
 * Validates a PostgREST `.maybeSingle()` envelope (DOS/Rate#5205): allows `data === null` or a
 * plain record with readable own properties, while failing closed on non-plain envelopes/payloads,
 * throwing getters / revoked proxies, non-null errors, and invalid/0/1xx/204/205/3xx/4xx/5xx
 * HTTP statuses.
 */
function readPlacePhotoPostgrestMaybeSingle(
  raw: unknown,
  action?: string
): Record<string, unknown> | null {
  const { data } = validatePlacePhotoPostgrestEnvelope(raw, action);
  if (data === null) {
    return null;
  }
  if (!isPlainRecord(data)) {
    throw new Error(formatActionError(action, 'PostgREST returned non-object maybeSingle data'));
  }
  const safeRow = snapshotPlainRow(data);
  if (!safeRow) {
    throw new Error(formatActionError(action, 'PostgREST returned an unreadable maybeSingle row'));
  }
  return safeRow;
}

export function createSupabasePlacePhotoStore(supabase: RateSupabaseClient): PlacePhotoStore {
  return {
    async listPlaces(categorySlug?: string) {
      const categorySlugById = new Map<string, string>();
      const categoryIdBySlug = new Map<string, string>();
      for (let pageIndex = 0; ; pageIndex += 1) {
        if (pageIndex >= MAX_PLACE_PHOTO_PAGES) {
          throw new Error(
            `read categories: exceeded maximum pagination limit (${MAX_PLACE_PHOTO_PAGES} pages)`
          );
        }
        const from = pageIndex * PAGE_SIZE;
        const raw = await supabase
          .from('categories')
          .select('id, slug')
          .order('id')
          .range(from, from + PAGE_SIZE - 1);
        const page = readPlacePhotoPostgrestArray(raw, 'read categories');
        for (const c of page) {
          const id = requireRowId(c, 'id', 'read categories');
          const rawSlug = readOwnPropStrict(c, 'slug');
          if (rawSlug === OWN_PROP_THREW) {
            throw new Error('read categories: row slug getter threw');
          }
          const slug = typeof rawSlug === 'string' ? rawSlug.toLowerCase() : '';
          categorySlugById.set(id, slug);
          if (slug) categoryIdBySlug.set(slug, id);
        }
        if (page.length < PAGE_SIZE) break;
      }

      let filterCategoryId: string | undefined;
      if (categorySlug !== undefined) {
        filterCategoryId = categoryIdBySlug.get(categorySlug.toLowerCase());
        if (!filterCategoryId) {
          throw new Error(`--category names no category: ${categorySlug}`);
        }
      }

      const rows: PlaceMasterRow[] = [];
      for (let pageIndex = 0; ; pageIndex += 1) {
        if (pageIndex >= MAX_PLACE_PHOTO_PAGES) {
          throw new Error(
            `read master_products: exceeded maximum pagination limit (${MAX_PLACE_PHOTO_PAGES} pages)`
          );
        }
        const from = pageIndex * PAGE_SIZE;
        let query = supabase
          .from('master_products')
          .select(
            'id, slug, model_key, name, category_id, item_id, images, thumbnail, metadata, updated_at'
          )
          .eq('entity_type', 'place')
          .eq('status', 'published')
          .order('id')
          .range(from, from + PAGE_SIZE - 1);
        if (filterCategoryId !== undefined) {
          query = query.eq('category_id', filterCategoryId);
        }
        const raw = await query;
        const page = readPlacePhotoPostgrestArray(raw, 'read master_products');
        for (const r of page) {
          const id = requireRowId(r, 'id', 'read master_products');
          const rawSlug = readOwnPropStrict(r, 'slug');
          const rawModelKey = readOwnPropStrict(r, 'model_key');
          const rawName = readOwnPropStrict(r, 'name');
          const rawCategoryId = readOwnPropStrict(r, 'category_id');
          const categoryId = typeof rawCategoryId === 'string' ? rawCategoryId : null;
          const rawItemId = readOwnPropStrict(r, 'item_id');
          const rawThumbnail = readOwnPropStrict(r, 'thumbnail');
          const rawMetadata = readOwnPropStrict(r, 'metadata');
          const rawUpdatedAt = readOwnPropStrict(r, 'updated_at');
          rows.push({
            id,
            slug: typeof rawSlug === 'string' ? rawSlug : '',
            model_key: typeof rawModelKey === 'string' ? rawModelKey : '',
            name: typeof rawName === 'string' ? rawName : '',
            category_id: categoryId,
            category_slug: categoryId ? (categorySlugById.get(categoryId) ?? null) : null,
            item_id: typeof rawItemId === 'string' ? rawItemId : null,
            images: asStrings(readOwnPropStrict(r, 'images')),
            thumbnail: typeof rawThumbnail === 'string' ? rawThumbnail : null,
            metadata: isPlainRecord(rawMetadata) ? stripUnsafeRecordKeys(rawMetadata) : {},
            updated_at: typeof rawUpdatedAt === 'string' ? rawUpdatedAt : '',
            website: null,
            province_code: null,
            address: null,
            geo_lat: null,
            geo_lng: null,
          });
        }
        if (page.length < PAGE_SIZE) break;
      }

      const details = new Map<
        string,
        {
          website: string | null;
          province_code: string | null;
          address: string | null;
          geo_lat: number | null;
          geo_lng: number | null;
        }
      >();
      for (const part of chunks(
        rows.map(r => r.id),
        IN_CHUNK
      )) {
        const raw = await supabase
          .from('place_details')
          .select('master_id, website, province_code, address, geo_lat, geo_lng')
          .in('master_id', part);
        const detailRows = readPlacePhotoPostgrestArray(raw, 'read place_details');
        for (const d of detailRows) {
          const masterId = requireRowId(d, 'master_id', 'read place_details');
          const rawWebsite = readOwnPropStrict(d, 'website');
          const rawProvinceCode = readOwnPropStrict(d, 'province_code');
          const rawAddress = readOwnPropStrict(d, 'address');
          details.set(masterId, {
            website: typeof rawWebsite === 'string' ? rawWebsite : null,
            province_code: typeof rawProvinceCode === 'string' ? rawProvinceCode : null,
            address: typeof rawAddress === 'string' ? rawAddress : null,
            geo_lat: asFiniteNumber(readOwnPropStrict(d, 'geo_lat')),
            geo_lng: asFiniteNumber(readOwnPropStrict(d, 'geo_lng')),
          });
        }
      }

      return rows.map(r => {
        const d = details.get(r.id);
        return d ? { ...r, ...d } : r;
      });
    },

    async listItems(ids) {
      const out = new Map<string, PlaceItemRow>();
      for (const part of chunks(ids, IN_CHUNK)) {
        const raw = await supabase.from('items').select('id, images, thumbnail').in('id', part);
        const itemRows = readPlacePhotoPostgrestArray(raw, 'read items');
        for (const r of itemRows) {
          const id = requireRowId(r, 'id', 'read items');
          const rawThumbnail = readOwnPropStrict(r, 'thumbnail');
          out.set(id, {
            id,
            images: asStrings(readOwnPropStrict(r, 'images')),
            thumbnail: typeof rawThumbnail === 'string' ? rawThumbnail : null,
          });
        }
      }
      return out;
    },

    async writePhoto(w) {
      const metadata = {
        ...stripUnsafeRecordKeys(
          isPlainRecord(w.previous.master.metadata) ? w.previous.master.metadata : {}
        ),
        image_source: stripUnsafeRecordKeys(isPlainRecord(w.imageSource) ? w.imageSource : {}),
      };

      // Update the linked Item BEFORE the master so that an item write failure can never
      // leave master_products updated without its linked item. If the subsequent master CAS
      // misses or errors, roll back the item thumbnail write.
      let item = 0;
      let itemRollback: {
        readonly images: readonly string[];
        readonly thumbnail: string | null;
      } | null = null;
      const prevItemThumb = w.previous.item?.thumbnail ?? null;
      if (w.itemId && w.previous.item && (prevItemThumb ?? '').trim() === '') {
        const curRaw = await supabase
          .from('items')
          .select('images, thumbnail')
          .eq('id', w.itemId)
          .maybeSingle();
        const row = readPlacePhotoPostgrestMaybeSingle(curRaw, 'read items');
        const rawThumb = row ? readOwnPropStrict(row, 'thumbnail') : undefined;
        const rawImages = row ? readOwnPropStrict(row, 'images') : undefined;
        const curThumb = typeof rawThumb === 'string' ? rawThumb : null;
        const curImages = asStrings(rawImages);
        if (row && (curThumb ?? '').trim() === '' && curImages.every(x => x.trim() === '')) {
          let itemQuery = supabase
            .from('items')
            .update({ images: [w.photoUrl], thumbnail: w.photoUrl })
            .eq('id', w.itemId);
          itemQuery =
            curThumb === null
              ? itemQuery.is('thumbnail', null)
              : itemQuery.eq('thumbnail', curThumb);
          const itemRaw = await itemQuery.select('id');
          item = readPlacePhotoPostgrestArray(itemRaw, 'write items').length;
          if (item === 1) {
            itemRollback = { images: curImages, thumbnail: curThumb };
          }
        }
      }

      const rollbackItemIfNeeded = async (): Promise<string | null> => {
        if (item !== 1 || !w.itemId || !itemRollback) return null;
        try {
          const rbRaw = await supabase
            .from('items')
            .update({ images: [...itemRollback.images], thumbnail: itemRollback.thumbnail })
            .eq('id', w.itemId)
            .eq('thumbnail', w.photoUrl)
            .select('id');
          readPlacePhotoPostgrestArray(rbRaw);
          item = 0;
          return null;
        } catch (err) {
          return err instanceof Error ? err.message : String(err);
        }
      };

      let masterQuery = supabase
        .from('master_products')
        .update({
          images: [w.photoUrl],
          thumbnail: w.photoUrl,
          metadata,
          updated_at: new Date().toISOString(),
        })
        .eq('id', w.masterId)
        .eq('updated_at', w.previous.master.updated_at);
      masterQuery =
        w.previous.master.thumbnail === null
          ? masterQuery.is('thumbnail', null)
          : masterQuery.eq('thumbnail', w.previous.master.thumbnail);

      const handleMasterWriteError = async (masterMsg: string): Promise<never> => {
        if (item !== 1 || !w.itemId || !itemRollback) {
          throw new Error(`write master_products: ${masterMsg}`);
        }
        // Re-read the master before rolling back the item: a transport timeout or reset
        // after commit must not roll back the item while leaving the master updated.
        let masterHoldsJobPhoto = false;
        try {
          const rereadRaw = await supabase
            .from('master_products')
            .select('thumbnail, metadata')
            .eq('id', w.masterId)
            .maybeSingle();
          const row = readPlacePhotoPostgrestMaybeSingle(rereadRaw);
          if (row) {
            const rereadThumb = readOwnPropStrict(row, 'thumbnail');
            const rawMeta = readOwnPropStrict(row, 'metadata');
            if (rereadThumb === OWN_PROP_THREW || rawMeta === OWN_PROP_THREW) {
              throw new Error('PostgREST returned an unreadable master row');
            }
            const metaRec = isPlainRecord(rawMeta) ? rawMeta : null;
            const rawSrc = metaRec ? readOwnPropStrict(metaRec, 'image_source') : undefined;
            if (rawSrc === OWN_PROP_THREW) {
              throw new Error('PostgREST returned an unreadable master metadata');
            }
            const src = isPlainRecord(rawSrc) ? rawSrc : null;
            const srcKind = src ? readOwnPropStrict(src, 'kind') : undefined;
            const srcUrl = src ? readOwnPropStrict(src, 'url') : undefined;
            if (srcKind === OWN_PROP_THREW || srcUrl === OWN_PROP_THREW) {
              throw new Error('PostgREST returned an unreadable image_source metadata');
            }
            masterHoldsJobPhoto =
              rereadThumb === w.photoUrl && srcKind === 'free_place_photo' && srcUrl === w.photoUrl;
          }
        } catch (err) {
          const readErr = err instanceof Error ? err.message : String(err);
          throw new Error(
            `write master_products: ${masterMsg} (master state unknown because post-error read failed: ${readErr}; item left in place)`
          );
        }
        if (masterHoldsJobPhoto) {
          throw new Error(
            `write master_products: ${masterMsg} (post-error check shows master holds the job photo; item left in place)`
          );
        }
        const rbErr = await rollbackItemIfNeeded();
        throw new Error(
          rbErr
            ? `write master_products: ${masterMsg} (item rollback failed: ${rbErr})`
            : `write master_products: ${masterMsg}`
        );
      };

      let masterRows: Record<string, unknown>[];
      try {
        const masterRaw = await masterQuery.select('id');
        masterRows = readPlacePhotoPostgrestArray(masterRaw);
      } catch (err) {
        return await handleMasterWriteError(err instanceof Error ? err.message : String(err));
      }
      const master = masterRows.length;
      if (master !== 1) {
        const rbErr = await rollbackItemIfNeeded();
        if (rbErr) {
          throw new Error(`rollback items after master CAS miss: ${rbErr}`);
        }
      }
      return { master, item };
    },

    async restorePhoto(w) {
      type MasterRevertRow = {
        metadata?: Record<string, unknown> | null;
        updated_at?: string;
        thumbnail?: string | null;
        item_id?: string | null;
      };
      const readMaster = async (): Promise<MasterRevertRow | null> => {
        const curRaw = await supabase
          .from('master_products')
          .select('metadata, updated_at, thumbnail, item_id')
          .eq('id', w.masterId)
          .maybeSingle();
        return readPlacePhotoPostgrestMaybeSingle(
          curRaw,
          'read master_products'
        ) as MasterRevertRow | null;
      };
      const holdsJobPhoto = (
        r: MasterRevertRow | null
      ): r is MasterRevertRow & { updated_at: string } => {
        if (!r) return false;
        const thumb = readOwnPropStrict(r, 'thumbnail');
        const updatedAt = readOwnPropStrict(r, 'updated_at');
        if (thumb !== w.photoUrl || typeof updatedAt !== 'string') return false;
        const rawMeta = readOwnPropStrict(r, 'metadata');
        const metaRec = isPlainRecord(rawMeta) ? rawMeta : null;
        const rawSrc = metaRec ? readOwnPropStrict(metaRec, 'image_source') : undefined;
        const source = isPlainRecord(rawSrc) ? rawSrc : null;
        return (
          source !== null &&
          readOwnPropStrict(source, 'kind') === 'free_place_photo' &&
          readOwnPropStrict(source, 'url') === w.photoUrl
        );
      };

      const prev = w.previous.master;
      const initialRow = await readMaster();
      const initialThumb = initialRow ? readOwnPropStrict(initialRow, 'thumbnail') : undefined;
      const initialItemId = initialRow ? readOwnPropStrict(initialRow, 'item_id') : undefined;
      if (!holdsJobPhoto(initialRow)) {
        // Recover an orphaned item-first write (e.g. crash, lost item-update response,
        // or failed rollback) when the master is still in its pre-job state.
        if (
          initialRow &&
          initialThumb === prev.thumbnail &&
          w.itemId &&
          w.previous.item &&
          initialItemId === w.itemId
        ) {
          const itemRaw = await supabase
            .from('items')
            .update({ images: [...w.previous.item.images], thumbnail: w.previous.item.thumbnail })
            .eq('id', w.itemId)
            .eq('thumbnail', w.photoUrl)
            .select('id');
          const itemRestored = readPlacePhotoPostgrestArray(itemRaw, 'restore items').length;
          if (itemRestored === 1) {
            return { master: 0, item: 1, itemOnlyRestore: true };
          }
        }
        return { master: 0, item: 0 };
      }

      // Restore the linked Item BEFORE the master so that if the item restore errors,
      // the master still holds w.photoUrl and rerunning --revert can safely retry both.
      let item = 0;
      if (w.itemId && w.previous.item && initialItemId === w.itemId) {
        const itemRaw = await supabase
          .from('items')
          .update({ images: [...w.previous.item.images], thumbnail: w.previous.item.thumbnail })
          .eq('id', w.itemId)
          .eq('thumbnail', w.photoUrl)
          .select('id');
        item = readPlacePhotoPostgrestArray(itemRaw, 'restore items').length;
      }

      const MAX_MASTER_REVERT_ATTEMPTS = 3;
      let currentRow: MasterRevertRow & { updated_at: string } = initialRow;
      let master = 0;
      let masterStillHoldsPhoto = true;

      for (let attempt = 0; attempt < MAX_MASTER_REVERT_ATTEMPTS; attempt += 1) {
        const rawMeta = readOwnPropStrict(currentRow, 'metadata');
        const metadata: Record<string, unknown> = isPlainRecord(rawMeta)
          ? stripUnsafeRecordKeys(rawMeta)
          : {};
        if (isPlainRecord(prev.metadata) && Object.hasOwn(prev.metadata, 'image_source')) {
          const prevSrc = readOwnPropStrict(prev.metadata, 'image_source');
          if (prevSrc !== OWN_PROP_THREW) {
            metadata.image_source = isPlainRecord(prevSrc)
              ? stripUnsafeRecordKeys(prevSrc)
              : prevSrc;
          }
        } else {
          delete metadata.image_source;
        }
        const currentUpdatedAt = readOwnPropStrict(currentRow, 'updated_at');
        let masterUpdate = supabase
          .from('master_products')
          .update({
            images: [...prev.images],
            thumbnail: prev.thumbnail,
            metadata,
            updated_at: new Date().toISOString(),
          })
          .eq('id', w.masterId)
          .eq('updated_at', typeof currentUpdatedAt === 'string' ? currentUpdatedAt : '')
          .eq('thumbnail', w.photoUrl);
        const currentItemId = readOwnPropStrict(currentRow, 'item_id');
        if (typeof currentItemId === 'string') {
          masterUpdate = masterUpdate.eq('item_id', currentItemId);
        }
        const masterRaw = await masterUpdate.select('id');
        master = readPlacePhotoPostgrestArray(masterRaw, 'restore master_products').length;
        if (master === 1) {
          masterStillHoldsPhoto = false;
          break;
        }
        const reread = await readMaster();
        if (!holdsJobPhoto(reread)) {
          masterStillHoldsPhoto = false;
          break;
        }
        currentRow = reread;
      }

      if (master === 1) return { master, item };
      if (masterStillHoldsPhoto) {
        return {
          master: 0,
          item,
          partialWarning:
            item === 1
              ? 'partial revert: linked item was restored, but master CAS missed after retries (master still holds the job photo due to concurrent updates; rerun --revert)'
              : 'partial revert: master CAS missed after retries (master still holds the job photo due to concurrent updates; rerun --revert)',
        };
      }
      if (item === 1) {
        return {
          master: 0,
          item,
          partialWarning:
            'partial revert: linked item was restored, but master no longer holds the photo this job wrote',
        };
      }
      return { master: 0, item: 0 };
    },
  };
}

/* ------------------------------------------------------------------------------------------ */
/* Network deps (SSRF-safe official site + Wikimedia Commons API)                             */
/* ------------------------------------------------------------------------------------------ */

async function fetchCommonsJson(
  params: Record<string, string>,
  fetchBodyFn: (
    rawUrl: string,
    options: FetchBodyOptions
  ) => Promise<FetchedBody | null> = fetchBody
): Promise<Record<string, unknown> | null> {
  const url = new URL(COMMONS_API_BASE);
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
  url.searchParams.set('format', 'json');
  const body = await fetchBodyFn(url.toString(), {
    maxBytes: MAX_COMMONS_API_BYTES,
    accept: 'application/json',
  });
  if (!body) return null;
  try {
    const parsed = JSON.parse(new TextDecoder('utf-8').decode(body.bytes)) as unknown;
    return isPlainRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

export function parseCommonsPages(data: Record<string, unknown> | null): WikimediaImageInfo[] {
  if (!isPlainRecord(data)) return [];
  const rawQuery = readOwnPropStrict(data, 'query');
  if (!isPlainRecord(rawQuery)) return [];
  const rawPages = readOwnPropStrict(rawQuery, 'pages');
  if (!isPlainRecord(rawPages)) return [];
  const scored: Array<{ index: number; info: WikimediaImageInfo }> = [];

  const nonNegativeInt = (v: unknown): number =>
    typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? (Object.is(v, -0) ? 0 : v) : 0;

  for (const pageKey of Object.keys(rawPages)) {
    if (isUnsafeObjectKey(pageKey)) continue;
    const page = readOwnPropStrict(rawPages, pageKey);
    if (!isPlainRecord(page)) continue;
    const rawPageId = readOwnPropStrict(page, 'pageid');
    const pageId = typeof rawPageId === 'number' && Number.isFinite(rawPageId) ? rawPageId : NaN;
    const rawTitle = readOwnPropStrict(page, 'title');
    const title = typeof rawTitle === 'string' ? rawTitle : '';
    const rawImageInfo = readOwnPropStrict(page, 'imageinfo');
    if (!isDenseArray(rawImageInfo) || rawImageInfo.length === 0) continue;
    const first = readOwnPropStrict(rawImageInfo, '0');
    if (!isPlainRecord(first)) continue;
    const rawUrl = readOwnPropStrict(first, 'url');
    const url = typeof rawUrl === 'string' ? rawUrl : '';
    if (!Number.isFinite(pageId) || !title || !url) continue;

    const rawExt = readOwnPropStrict(first, 'extmetadata');
    const ext = isPlainRecord(rawExt) ? rawExt : null;
    const metaVal = (key: string): string | null => {
      if (!ext || isUnsafeObjectKey(key) || !Object.hasOwn(ext, key)) return null;
      const entry = readOwnPropStrict(ext, key);
      if (!isPlainRecord(entry) || !Object.hasOwn(entry, 'value')) return null;
      const value = readOwnPropStrict(entry, 'value');
      return typeof value === 'string' ? value : null;
    };
    const nonFreeRaw = (metaVal('NonFree') ?? '').toLowerCase();
    const rawIndex = readOwnPropStrict(page, 'index');
    const index =
      typeof rawIndex === 'number' && Number.isFinite(rawIndex)
        ? rawIndex
        : Number.MAX_SAFE_INTEGER;
    const rawThumbUrl = readOwnPropStrict(first, 'thumburl');
    const rawMime = readOwnPropStrict(first, 'mime');

    scored.push({
      index,
      info: {
        pageId,
        title,
        url,
        thumbUrl: typeof rawThumbUrl === 'string' ? rawThumbUrl : null,
        width: nonNegativeInt(readOwnPropStrict(first, 'width')),
        height: nonNegativeInt(readOwnPropStrict(first, 'height')),
        mime: typeof rawMime === 'string' ? rawMime : '',
        licenseShortName: metaVal('LicenseShortName') ?? metaVal('License'),
        licenseUrl: metaVal('LicenseUrl'),
        nonFree: nonFreeRaw === 'true' || nonFreeRaw === '1',
        artist: metaVal('Artist'),
        credit: metaVal('Credit'),
        objectName: metaVal('ObjectName'),
        description: metaVal('ImageDescription'),
      },
    });
  }
  scored.sort((a, b) => a.index - b.index || a.info.pageId - b.info.pageId);
  return scored.map(s => s.info);
}

export function createNetworkPlacePhotoDeps(
  overrides: {
    readonly fetchBodyImpl?: (
      rawUrl: string,
      options: FetchBodyOptions
    ) => Promise<FetchedBody | null>;
    readonly allowAttributionLicenses?: boolean;
  } = {}
): PlacePhotoDeps {
  const fetchBodyFn = overrides.fetchBodyImpl ?? fetchBody;
  return {
    allowAttributionLicenses: overrides.allowAttributionLicenses ?? false,
    fetchPage: url => fetchPage(url),
    fetchImage: async url => {
      const got = await fetchBodyFn(url, {
        maxBytes: MAX_PHOTO_BYTES,
        accept: 'image/webp,image/png,image/jpeg,image/*;q=0.8',
      });
      return got ? { url: got.url, contentType: got.contentType, bytes: got.bytes } : null;
    },
    searchCommonsGeo: async (lat, lng, radiusMeters): Promise<WikimediaGeoHit[]> => {
      if (
        typeof lat !== 'number' ||
        typeof lng !== 'number' ||
        !Number.isFinite(lat) ||
        !Number.isFinite(lng) ||
        lat < -90 ||
        lat > 90 ||
        lng < -180 ||
        lng > 180
      ) {
        return [];
      }
      const safeRadius =
        typeof radiusMeters === 'number' && Number.isFinite(radiusMeters)
          ? Math.min(DEFAULT_COMMONS_GEO_RADIUS_M, Math.max(10, Math.round(radiusMeters)))
          : DEFAULT_COMMONS_GEO_RADIUS_M;
      const json = await fetchCommonsJson(
        {
          action: 'query',
          list: 'geosearch',
          gscoord: `${lat}|${lng}`,
          gsradius: String(safeRadius),
          gsnamespace: '6',
          gslimit: '10',
        },
        fetchBodyFn
      );
      const rawQuery = isPlainRecord(json) ? readOwnPropStrict(json, 'query') : undefined;
      const rawList = isPlainRecord(rawQuery)
        ? readOwnPropStrict(rawQuery, 'geosearch')
        : undefined;
      const list = isDenseArray(rawList) ? rawList : [];
      const hits: WikimediaGeoHit[] = [];
      for (let i = 0; i < list.length; i += 1) {
        const rec = readOwnPropStrict(list, String(i));
        if (!isPlainRecord(rec)) continue;
        const pageId = readOwnPropStrict(rec, 'pageid');
        const title = readOwnPropStrict(rec, 'title');
        const dist = readOwnPropStrict(rec, 'dist');
        if (
          typeof pageId === 'number' &&
          Number.isFinite(pageId) &&
          typeof title === 'string' &&
          typeof dist === 'number' &&
          Number.isFinite(dist)
        ) {
          hits.push({ pageId, title, distMeters: dist });
        }
      }
      return hits;
    },
    fetchCommonsImageInfo: async pageIds => {
      if (pageIds.length === 0) return [];
      const json = await fetchCommonsJson(
        {
          action: 'query',
          pageids: pageIds.slice(0, 20).join('|'),
          prop: 'imageinfo',
          iiprop: 'url|size|mime|extmetadata',
          iiurlwidth: '1200',
        },
        fetchBodyFn
      );
      return parseCommonsPages(json);
    },
    searchCommonsText: async query => {
      const json = await fetchCommonsJson(
        {
          action: 'query',
          generator: 'search',
          gsrnamespace: '6',
          gsrsearch: query,
          gsrlimit: '10',
          prop: 'imageinfo',
          iiprop: 'url|size|mime|extmetadata',
          iiurlwidth: '1200',
        },
        fetchBodyFn
      );
      return parseCommonsPages(json);
    },
  };
}

export async function setFreePlacePhotos(args: PlacePhotoArgs): Promise<PlacePhotoResult> {
  const store = createSupabasePlacePhotoStore(await createRateSupabaseClientFromEnv());
  const networkDeps = createNetworkPlacePhotoDeps();
  return runPlacePhotos(store, args, {
    resolvePhoto: place =>
      resolvePlacePhoto(
        {
          name: place.name,
          website: officialWebsiteOf(place),
          geoLat: place.geo_lat,
          geoLng: place.geo_lng,
          cityOrProvince: cityLabelForPlace(place.province_code, place.address),
        },
        networkDeps
      ),
    writeSnapshot: createPlacePhotoSnapshotWriter(args.snapshotDir ?? DEFAULT_SNAPSHOT_DIR),
    announce: line => process.stdout.write(`${line}\n`),
  });
}

const isDirectExecution =
  typeof process !== 'undefined' &&
  Array.isArray(process.argv) &&
  Boolean(process.argv[1]) &&
  import.meta.url === pathToFileURL(process.argv[1]!).href;

if (isDirectExecution) {
  (async () => {
    dotenv.config({ quiet: true });
    dotenv.config({ path: '../../.env', quiet: true });
    const args = parsePlacePhotoArgs(process.argv.slice(2));
    if (args.revert) {
      const snapshot = parsePlacePhotoSnapshot(JSON.parse(await readFile(args.revert, 'utf8')));
      if (!args.apply) {
        process.stdout.write(`${formatPlacePhotoRevert(snapshot)}\n`);
        return;
      }
      const store = createSupabasePlacePhotoStore(await createRateSupabaseClientFromEnv());
      const result = await runPlacePhotoRevert(store, snapshot, args);
      process.stdout.write(
        `reverted: ${result.restored} master(s)${result.itemOnlyRestored ? `, ${result.itemOnlyRestored} item-only` : ''}${result.skipped.length ? `; skipped ${result.skipped.join('; ')}` : ''}\n`
      );
      if (result.warnings.length > 0) {
        logger.warn(
          'place_photos.partial_revert',
          `Partial revert warnings (${result.warnings.length}): ${result.warnings.join('; ')}`
        );
      }
      return;
    }
    const result = await setFreePlacePhotos(args);
    if (args.reportJson) {
      await writeFile(args.reportJson, `${JSON.stringify(result.plan.reports, null, 2)}\n`, {
        flag: 'wx',
        encoding: 'utf8',
      });
    }
    process.stdout.write(`${formatPlacePhotoPlan(result.plan)}\n`);
    if (result.dryRun) {
      process.stdout.write(
        `dry run: nothing written; to apply: --apply --expect ${result.plan.writes.length}\n`
      );
      const pin = placePhotoPinHint(result.plan);
      if (pin !== null) process.stdout.write(`To pin this plan: ${pin}\n`);
    } else {
      process.stdout.write(
        `applied: ${result.written} master(s) changed${result.skipped.length ? `; skipped ${result.skipped.join('; ')}` : ''}\n`
      );
    }
  })().catch((err: unknown) => {
    logger.error(
      'place_photos.fatal',
      `Place photo run failed: ${err instanceof Error ? err.message : String(err)}`
    );
    process.exit(1);
  });
}
