/**
 * Place identity (DOS/Rate#2533): one real place must be one master, whatever province the
 * crawl resolved.
 *
 * The place key the crawler sends (`place:<name>:<province>-<hash>`) carries the province, so a
 * second crawl that resolves the province differently (`vn` unresolved, then `hcm-q1`) is a new
 * key and used to become a second master. This module defines the province-free identity the
 * importer compares instead: the normalised name plus the normalised address, in the same
 * normalisation the #2527 audit SQL uses (lower case, everything outside a-z, 0-9 and the
 * Vietnamese letters removed). Two places with different addresses never share an identity, so
 * branches of one chain stay apart.
 *
 * Pure: no database access. The merge plan job and the ingest duplicate warning both use it.
 */

import { resolveProvinceCodeFromAddress, UNRESOLVED_PLACE_PROVINCE } from './place-province.js';

const MAX_DENSE_ARRAY_ITEMS = 50_000;

const UNSAFE_OBJECT_KEYS = new Set([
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

function ownProp(obj: unknown, key: string): unknown {
  if (typeof obj !== 'object' || obj === null || Array.isArray(obj) || isUnsafeObjectKey(key)) {
    return undefined;
  }
  try {
    return Object.prototype.hasOwnProperty.call(obj, key)
      ? (obj as Record<string, unknown>)[key]
      : undefined;
  } catch {
    return undefined;
  }
}

function denseArrayElements(value: unknown, maxItems = MAX_DENSE_ARRAY_ITEMS): unknown[] {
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
      ? Math.min(maxItems, MAX_DENSE_ARRAY_ITEMS)
      : MAX_DENSE_ARRAY_ITEMS;
  const limit =
    typeof rawLength === 'number' && Number.isInteger(rawLength) && rawLength > 0
      ? Math.min(rawLength, safeMax)
      : 0;
  const out: unknown[] = [];
  for (let i = 0; i < limit; i += 1) {
    try {
      if (Object.prototype.hasOwnProperty.call(value, i)) {
        out.push(value[i]);
      }
    } catch {
      // Skip elements whose index getter throws.
    }
  }
  return out;
}

export interface PlaceIdentityRow {
  readonly id: string;
  readonly modelKey: string;
  readonly slug: string;
  readonly name: string;
  readonly categoryId: string;
  readonly provinceCode: string;
  readonly address: string | null;
  readonly geohash7: string | null;
  readonly createdAt: string;
}

/** The province code of a place whose province was not resolved. */
export const UNRESOLVED_PROVINCE_CODE = UNRESOLVED_PLACE_PROVINCE;

const foldForIdentity = (text: unknown): string => {
  if (typeof text !== 'string') return '';
  return text
    .replace(/\p{Cc}+/gu, '')
    .normalize('NFC')
    .toLowerCase()
    .replace(/[^a-z0-9à-ỹ]+/g, '');
};

function readPlaceIdentityRow(raw: unknown): PlaceIdentityRow | null {
  if (!isPlainRecord(raw)) return null;

  const rawId = ownProp(raw, 'id');
  if (typeof rawId !== 'string' || rawId.trim() === '' || /\p{Cc}/u.test(rawId)) {
    return null;
  }

  const rawModelKey = ownProp(raw, 'modelKey');
  const rawSlug = ownProp(raw, 'slug');
  const rawName = ownProp(raw, 'name');
  const rawCategoryId = ownProp(raw, 'categoryId');
  const rawProvinceCode = ownProp(raw, 'provinceCode');
  const rawAddress = ownProp(raw, 'address');
  const rawGeohash7 = ownProp(raw, 'geohash7');
  const rawCreatedAt = ownProp(raw, 'createdAt');

  if (
    typeof rawModelKey !== 'string' ||
    /\p{Cc}/u.test(rawModelKey) ||
    typeof rawSlug !== 'string' ||
    /\p{Cc}/u.test(rawSlug) ||
    typeof rawName !== 'string' ||
    typeof rawCategoryId !== 'string' ||
    /\p{Cc}/u.test(rawCategoryId) ||
    typeof rawProvinceCode !== 'string' ||
    /\p{Cc}/u.test(rawProvinceCode) ||
    typeof rawCreatedAt !== 'string' ||
    /\p{Cc}/u.test(rawCreatedAt)
  ) {
    return null;
  }

  let address: string | null;
  if (rawAddress === null || rawAddress === undefined) {
    address = null;
  } else if (typeof rawAddress === 'string') {
    address = rawAddress.replace(/\p{Cc}+/gu, '');
  } else {
    return null;
  }

  let geohash7: string | null;
  if (rawGeohash7 === null || rawGeohash7 === undefined) {
    geohash7 = null;
  } else if (typeof rawGeohash7 === 'string' && !/\p{Cc}/u.test(rawGeohash7)) {
    geohash7 = rawGeohash7 === '' ? null : rawGeohash7;
  } else {
    return null;
  }

  return {
    id: rawId,
    modelKey: rawModelKey,
    slug: rawSlug,
    name: rawName.replace(/\p{Cc}+/gu, ''),
    categoryId: rawCategoryId,
    provinceCode: rawProvinceCode,
    address,
    geohash7,
    createdAt: rawCreatedAt,
  };
}

/**
 * `<normalised name>|<normalised address>`, or null when the name or the address is empty:
 * a place with no address is never matched by identity.
 */
export function placeIdentityKey(
  name: string | null | undefined,
  address: string | null | undefined
): string | null {
  const n = foldForIdentity(name);
  const a = foldForIdentity(address);
  return n === '' || a === '' ? null : `${n}|${a}`;
}

export interface PlaceMergePair {
  /** The duplicate's model_key (archived by the re-key merge). */
  readonly oldKey: string;
  /** The surviving master's model_key. */
  readonly newKey: string;
  readonly oldSlug: string;
  readonly newSlug: string;
  readonly categoryId: string;
}

export interface PlaceDuplicateGroup {
  readonly identity: string;
  readonly survivor: PlaceIdentityRow;
  readonly duplicates: readonly PlaceIdentityRow[];
}

export interface SkippedPlaceGroup {
  readonly identity: string;
  readonly slugs: readonly string[];
  readonly reason: string;
}

export interface PlaceMergePlan {
  readonly groups: readonly PlaceDuplicateGroup[];
  readonly pairs: readonly PlaceMergePair[];
  readonly skipped: readonly SkippedPlaceGroup[];
}

const isResolved = (row: PlaceIdentityRow): boolean =>
  row.provinceCode !== '' && row.provinceCode !== UNRESOLVED_PROVINCE_CODE;

/** The master that stays: a resolved province first, then the oldest, then the slug. */
export function pickPlaceSurvivor(rows: readonly PlaceIdentityRow[]): PlaceIdentityRow {
  const validRows = denseArrayElements(rows)
    .map(readPlaceIdentityRow)
    .filter((row): row is PlaceIdentityRow => row !== null);
  if (validRows.length === 0) throw new Error('pickPlaceSurvivor needs at least one row');
  return [...validRows].sort(
    (a, b) =>
      Number(isResolved(b)) - Number(isResolved(a)) ||
      (a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : 0) ||
      (a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0)
  )[0]!;
}

/**
 * Groups places that share a category and an identity and plans one merge pair per duplicate.
 * A group is skipped (never merged) when its members hold two different resolved provinces or
 * two different geohashes: same text, but not provably the same place.
 */
export function planPlaceDuplicateMerges(rows: readonly PlaceIdentityRow[]): PlaceMergePlan {
  const validRows = denseArrayElements(rows)
    .map(readPlaceIdentityRow)
    .filter((row): row is PlaceIdentityRow => row !== null);
  const byIdentity = new Map<string, { identity: string; members: PlaceIdentityRow[] }>();
  for (const row of validRows) {
    const identity = placeIdentityKey(row.name, row.address);
    if (identity === null) continue;
    const key = `${row.categoryId}|${identity}`;
    const entry = byIdentity.get(key);
    if (entry) entry.members.push(row);
    else byIdentity.set(key, { identity, members: [row] });
  }
  const groups: PlaceDuplicateGroup[] = [];
  const pairs: PlaceMergePair[] = [];
  const skipped: SkippedPlaceGroup[] = [];
  for (const [, { identity, members }] of [...byIdentity.entries()].sort(([a], [b]) =>
    a < b ? -1 : a > b ? 1 : 0
  )) {
    if (members.length < 2) continue;
    const slugs = members.map(m => m.slug).sort();
    const provinces = new Set(members.filter(isResolved).map(m => m.provinceCode));
    if (provinces.size > 1) {
      skipped.push({
        identity,
        slugs,
        reason: `two resolved provinces: ${[...provinces].sort().join(', ')}`,
      });
      continue;
    }
    const geohashes = new Set(members.map(m => m.geohash7).filter((g): g is string => !!g));
    // No member has a resolved province: the same text could be two cities. Merge only when the
    // address names a province or every member carries the same geohash.
    if (provinces.size === 0) {
      const sameGeohash = geohashes.size === 1 && members.every(m => !!m.geohash7);
      const addressProvince = members.some(m => resolveProvinceCodeFromAddress(m.address) !== null);
      if (!sameGeohash && !addressProvince) {
        skipped.push({
          identity,
          slugs,
          reason: 'no resolved province, the address names none and the geohashes do not match',
        });
        continue;
      }
    }
    if (geohashes.size > 1) {
      skipped.push({
        identity,
        slugs,
        reason: `different geohash7: ${[...geohashes].sort().join(', ')}`,
      });
      continue;
    }
    const survivor = pickPlaceSurvivor(members);
    const duplicates = members
      .filter(m => m.id !== survivor.id)
      .sort((a, b) => (a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0));
    groups.push({ identity, survivor, duplicates });
    for (const dup of duplicates) {
      pairs.push({
        oldKey: dup.modelKey,
        newKey: survivor.modelKey,
        oldSlug: dup.slug,
        newSlug: survivor.slug,
        categoryId: dup.categoryId,
      });
    }
  }
  return { groups, pairs, skipped };
}

/**
 * The places in `others` that are the same place as `subject` (same category, same identity,
 * not the same master, and not provably elsewhere by geohash).
 */
export function findPlaceIdentityMatches(
  subject: PlaceIdentityRow,
  others: readonly PlaceIdentityRow[]
): PlaceIdentityRow[] {
  const validSubject = readPlaceIdentityRow(subject);
  if (!validSubject) return [];
  const identity = placeIdentityKey(validSubject.name, validSubject.address);
  if (identity === null) return [];
  const validOthers = denseArrayElements(others)
    .map(readPlaceIdentityRow)
    .filter((row): row is PlaceIdentityRow => row !== null);
  return validOthers.filter(
    o =>
      o.id !== validSubject.id &&
      o.categoryId === validSubject.categoryId &&
      placeIdentityKey(o.name, o.address) === identity &&
      !(o.geohash7 && validSubject.geohash7 && o.geohash7 !== validSubject.geohash7)
  );
}
