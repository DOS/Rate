/**
 * What a place page needs from the Google photo bridge while it renders (DOS/Rate#3575): the plan
 * (cover, gallery) and, when the place has no photo of its own, the one cover photo resolved live.
 * Never throws and never waits long: any failure is "no cover", and the page keeps its chain logo or
 * category icon.
 */
import './server-only';
import {
  appendItem,
  HAS_CONTROL_CHAR_RE,
  HAS_LONE_SURROGATE_RE,
  isPlainRecord,
  safeIsArray,
  sanitizeInlineText,
  UNSAFE_OBJECT_KEYS,
} from '@/lib/client-guards';
import {
  countOwnPlacePhotos,
  countStoredPlacePhotos,
  GOOGLE_BRIDGE_MAX_OWN_PHOTOS,
  googleMapsPlaceUrl,
  planGoogleBridgeForCounts,
  sanitizeGooglePlaceId,
  type GoogleBridgePlan,
} from '@/lib/place-photo-bridge';
import {
  googlePlacesPhotos,
  type GoogleBudget,
  type GooglePhotoAttribution,
  type GooglePlacePhoto,
  type GooglePlacePhotoSet,
} from './google-places-photos';
import { getCachedPlaceGooglePlaceId } from './place-google-id';

export interface PlacePhotoBridge {
  readonly plan: GoogleBridgePlan;
  readonly cover: GooglePlacePhoto | null;
  readonly mapsUri: string | null;
}

export interface PlacePhotoBridgeDeps {
  /** False while the key, the cap or the breaker keep Google off: the page then does no bridge work. */
  readonly bridgeAvailable: (budget: GoogleBudget) => boolean;
  readonly readGooglePlaceId: (masterId: string) => Promise<string | null>;
  readonly fetchPhotos: (
    googlePlaceId: string,
    options: {
      skip: number;
      count: number;
      timeoutMs: number;
      budget: GoogleBudget;
    }
  ) => Promise<GooglePlacePhotoSet | null>;
  /**
   * Optional shared outer deadline override in ms (defaults to `COVER_TIMEOUT_MS`, bounded to
   * `[1, COVER_TIMEOUT_MS]`). Enforced across `readGooglePlaceId` and `fetchPhotos`.
   */
  readonly deadlineMs?: number;
  /** Optional clock override in ms for deterministic deadline accounting in tests. */
  readonly now?: () => number;
}

const defaultDeps: PlacePhotoBridgeDeps = {
  bridgeAvailable: (budget) => googlePlacesPhotos.available(budget),
  readGooglePlaceId: getCachedPlaceGooglePlaceId,
  fetchPhotos: (id, options) =>
    googlePlacesPhotos.fetchPlacePhotos(id, options),
};

/** The cover must not hold a page render for long: one deadline for the whole load, details and photo. */
export const COVER_TIMEOUT_MS = 1_500;

const MAX_MASTER_ID_LENGTH = 128;
const MAX_STORED_IMAGES = 1_000;
const MAX_FETCH_PHOTOS_LENGTH = 512;
const MAX_SCANNED_ATTRIBUTIONS = 64;
const MAX_COVER_ATTRIBUTIONS = 10;
const MAX_ATTRIBUTION_NAME_LENGTH = 120;
const MAX_URL_LENGTH = 2_048;
const MAX_PHOTO_DIMENSION = 100_000;
const DEADLINE_EXPIRED = Symbol('place_photo_bridge_deadline_expired');

type StrictOwnPropRead =
  | { readonly ok: true; readonly present: false; readonly value: undefined }
  | { readonly ok: true; readonly present: true; readonly value: unknown }
  | { readonly ok: false };

function isWriteOnlyDescriptor(descriptor: PropertyDescriptor): boolean {
  const hasOwnValue = Object.hasOwn(descriptor, 'value');
  const hasOwnGetter =
    Object.hasOwn(descriptor, 'get') && typeof descriptor.get === 'function';
  return !hasOwnValue && !hasOwnGetter;
}

function isSafePlainRecord(value: unknown): value is Record<string, unknown> {
  if (!isPlainRecord(value)) return false;
  try {
    if (Object.hasOwn(value, '__proto__')) return false;
    Reflect.ownKeys(value);
    return true;
  } catch {
    return false;
  }
}

function readStrictOwnProperty(
  target: Record<string, unknown>,
  key: string
): StrictOwnPropRead {
  if (UNSAFE_OBJECT_KEYS.has(key.toLowerCase())) {
    return { ok: false };
  }
  try {
    const desc = Object.getOwnPropertyDescriptor(target, key);
    if (desc === undefined) {
      return { ok: true, present: false, value: undefined };
    }
    if (isWriteOnlyDescriptor(desc)) {
      return { ok: false };
    }
    const value = Object.hasOwn(desc, 'value')
      ? desc.value
      : desc.get!.call(target);
    return { ok: true, present: true, value };
  } catch {
    return { ok: false };
  }
}

function isStrictPlainArray(value: unknown): value is readonly unknown[] {
  if (!safeIsArray(value)) return false;
  try {
    if (Object.getPrototypeOf(value) !== Array.prototype) {
      return false;
    }
    if (Object.hasOwn(value, '__proto__')) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

function isCallableFunction(
  value: unknown
): value is (...args: never[]) => unknown {
  if (typeof value !== 'function') return false;
  try {
    Reflect.ownKeys(value);
    return true;
  } catch {
    return false;
  }
}

function isSafeNonNegativeInt(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    !Object.is(value, -0) &&
    Number.isSafeInteger(value) &&
    value >= 0
  );
}

function isSafePositiveInt(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    !Object.is(value, -0) &&
    Number.isSafeInteger(value) &&
    value >= 1
  );
}

function sanitizeMasterId(raw: unknown): string | null {
  if (
    typeof raw !== 'string' ||
    raw.length === 0 ||
    raw.length > MAX_MASTER_ID_LENGTH ||
    HAS_CONTROL_CHAR_RE.test(raw) ||
    HAS_LONE_SURROGATE_RE.test(raw)
  ) {
    return null;
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed !== raw) {
    return null;
  }
  return trimmed;
}

function readBoundedDenseImages(
  prop: StrictOwnPropRead
):
  | { readonly ok: true; readonly images: readonly unknown[] }
  | { readonly ok: false } {
  if (!prop.ok) return { ok: false };
  if (!prop.present || prop.value === null || prop.value === undefined) {
    return { ok: true, images: [] };
  }
  if (!isStrictPlainArray(prop.value)) {
    return { ok: false };
  }
  let len: number;
  try {
    const rawLen = prop.value.length;
    if (!isSafeNonNegativeInt(rawLen) || rawLen > MAX_STORED_IMAGES) {
      return { ok: false };
    }
    len = rawLen;
  } catch {
    return { ok: false };
  }
  const out: unknown[] = [];
  for (let i = 0; i < len; i += 1) {
    try {
      const desc = Object.getOwnPropertyDescriptor(prop.value, String(i));
      if (desc === undefined || isWriteOnlyDescriptor(desc)) {
        return { ok: false };
      }
      const entry = Object.hasOwn(desc, 'value')
        ? desc.value
        : desc.get!.call(prop.value);
      appendItem(out, entry);
    } catch {
      return { ok: false };
    }
  }
  return { ok: true, images: out };
}

function readSafeMetadata(
  prop: StrictOwnPropRead
): { readonly ok: true; readonly metadata: unknown } | { readonly ok: false } {
  if (!prop.ok) return { ok: false };
  if (!prop.present || prop.value === null || prop.value === undefined) {
    return { ok: true, metadata: undefined };
  }
  if (!isSafePlainRecord(prop.value)) {
    return { ok: false };
  }
  const imageSourceProp = readStrictOwnProperty(prop.value, 'image_source');
  if (!imageSourceProp.ok) return { ok: false };
  if (
    !imageSourceProp.present ||
    imageSourceProp.value === null ||
    imageSourceProp.value === undefined
  ) {
    return { ok: true, metadata: undefined };
  }
  if (!isSafePlainRecord(imageSourceProp.value)) {
    return { ok: false };
  }
  const kindProp = readStrictOwnProperty(imageSourceProp.value, 'kind');
  const urlProp = readStrictOwnProperty(imageSourceProp.value, 'url');
  if (!kindProp.ok || !urlProp.ok) return { ok: false };
  const cleanSource = Object.create(null) as Record<string, unknown>;
  if (kindProp.present) {
    cleanSource.kind = kindProp.value;
  }
  if (urlProp.present) {
    cleanSource.url = urlProp.value;
  }
  const cleanMeta = Object.create(null) as Record<string, unknown>;
  cleanMeta.image_source = cleanSource;
  return { ok: true, metadata: cleanMeta };
}

function readApprovedPhotoCount(
  prop: StrictOwnPropRead
): { readonly ok: true; readonly count: number } | { readonly ok: false } {
  if (!prop.ok) return { ok: false };
  if (!prop.present || prop.value === undefined) {
    return { ok: true, count: 0 };
  }
  if (!isSafeNonNegativeInt(prop.value)) {
    return { ok: false };
  }
  return { ok: true, count: prop.value };
}

interface ResolvedDeps {
  readonly bridgeAvailable: (budget: GoogleBudget) => boolean;
  readonly readGooglePlaceId: (masterId: string) => Promise<string | null>;
  readonly fetchPhotos: (
    googlePlaceId: string,
    options: {
      skip: number;
      count: number;
      timeoutMs: number;
      budget: GoogleBudget;
    }
  ) => Promise<GooglePlacePhotoSet | null>;
  readonly deadlineMs: number;
  readonly now: () => number;
}

function resolveDeps(raw: unknown): ResolvedDeps | null {
  if (!isSafePlainRecord(raw)) return null;
  const bridgeAvailableProp = readStrictOwnProperty(raw, 'bridgeAvailable');
  const readGooglePlaceIdProp = readStrictOwnProperty(raw, 'readGooglePlaceId');
  const fetchPhotosProp = readStrictOwnProperty(raw, 'fetchPhotos');
  const deadlineMsProp = readStrictOwnProperty(raw, 'deadlineMs');
  const nowProp = readStrictOwnProperty(raw, 'now');
  if (
    !bridgeAvailableProp.ok ||
    !readGooglePlaceIdProp.ok ||
    !fetchPhotosProp.ok ||
    !deadlineMsProp.ok ||
    !nowProp.ok
  ) {
    return null;
  }
  if (
    !bridgeAvailableProp.present ||
    !readGooglePlaceIdProp.present ||
    !fetchPhotosProp.present
  ) {
    return null;
  }
  if (
    !isCallableFunction(bridgeAvailableProp.value) ||
    !isCallableFunction(readGooglePlaceIdProp.value) ||
    !isCallableFunction(fetchPhotosProp.value)
  ) {
    return null;
  }

  let deadlineMs = COVER_TIMEOUT_MS;
  if (deadlineMsProp.present && deadlineMsProp.value !== undefined) {
    if (!isSafePositiveInt(deadlineMsProp.value)) {
      return null;
    }
    deadlineMs = Math.min(deadlineMsProp.value, COVER_TIMEOUT_MS);
  }

  let nowFn: () => number = Date.now;
  if (nowProp.present && nowProp.value !== undefined) {
    if (!isCallableFunction(nowProp.value)) {
      return null;
    }
    nowFn = nowProp.value as () => number;
  }

  return {
    bridgeAvailable: bridgeAvailableProp.value as (
      budget: GoogleBudget
    ) => boolean,
    readGooglePlaceId: readGooglePlaceIdProp.value as (
      masterId: string
    ) => Promise<string | null>,
    fetchPhotos: fetchPhotosProp.value as ResolvedDeps['fetchPhotos'],
    deadlineMs,
    now: nowFn,
  };
}

function checkBridgeAvailable(
  fn: (budget: GoogleBudget) => boolean,
  receiver: unknown,
  budget: GoogleBudget
): boolean {
  try {
    return Reflect.apply(fn, receiver, [budget]) === true;
  } catch {
    return false;
  }
}

function readNowMs(nowFn: () => number, receiver: unknown): number | null {
  let value: unknown;
  try {
    value =
      nowFn === Date.now ? Date.now() : Reflect.apply(nowFn, receiver, []);
  } catch {
    return null;
  }
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return null;
  }
  return value;
}

async function invokeWithDeadline<T>(
  work: () => Promise<T>,
  timeoutMs: number
): Promise<{ readonly ok: true; readonly value: T } | { readonly ok: false }> {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    return { ok: false };
  }
  let workPromise: Promise<T>;
  try {
    workPromise = Promise.resolve(work());
  } catch {
    return { ok: false };
  }
  // Suppress unhandled rejections if the underlying promise rejects after the deadline wins.
  workPromise.catch(() => {});

  let timer: ReturnType<typeof setTimeout> | null = null;
  const timeoutPromise = new Promise<typeof DEADLINE_EXPIRED>((resolve) => {
    timer = setTimeout(() => {
      resolve(DEADLINE_EXPIRED);
    }, timeoutMs);
  });

  try {
    const raced = await Promise.race([workPromise, timeoutPromise]);
    if (raced === DEADLINE_EXPIRED) {
      return { ok: false };
    }
    return { ok: true, value: raced };
  } catch {
    return { ok: false };
  } finally {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  }
}

function sanitizeHttpsUrl(raw: unknown): string | null {
  if (
    typeof raw !== 'string' ||
    raw.length === 0 ||
    raw.length > MAX_URL_LENGTH ||
    HAS_CONTROL_CHAR_RE.test(raw) ||
    HAS_LONE_SURROGATE_RE.test(raw)
  ) {
    return null;
  }
  if (raw.trim() !== raw) {
    return null;
  }
  if (!/^https:\/\//i.test(raw)) {
    return null;
  }
  const afterScheme = raw.slice('https://'.length);
  const authorityEnd = afterScheme.search(/[/?#]/);
  const authority =
    authorityEnd === -1 ? afterScheme : afterScheme.slice(0, authorityEnd);
  if (authority.includes('@') || authority.includes('\\')) {
    return null;
  }
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return null;
  }
  if (
    parsed.protocol !== 'https:' ||
    parsed.username !== '' ||
    parsed.password !== '' ||
    parsed.hostname === ''
  ) {
    return null;
  }
  const normalized = parsed.toString();
  if (
    normalized.length === 0 ||
    normalized.length > MAX_URL_LENGTH ||
    HAS_CONTROL_CHAR_RE.test(normalized) ||
    HAS_LONE_SURROGATE_RE.test(normalized)
  ) {
    return null;
  }
  return normalized;
}

function sanitizePhotoDimension(raw: unknown): number | null {
  if (isSafePositiveInt(raw) && raw <= MAX_PHOTO_DIMENSION) {
    return raw;
  }
  return null;
}

function sanitizeCoverAttributions(
  raw: unknown
): readonly GooglePhotoAttribution[] {
  if (!isStrictPlainArray(raw)) return [];
  let len: number;
  try {
    const rawLen = raw.length;
    if (!isSafePositiveInt(rawLen)) {
      return [];
    }
    len = rawLen;
  } catch {
    return [];
  }
  const scanLimit = Math.min(len, MAX_SCANNED_ATTRIBUTIONS);
  const out: GooglePhotoAttribution[] = [];
  for (
    let i = 0;
    i < scanLimit && out.length < MAX_COVER_ATTRIBUTIONS;
    i += 1
  ) {
    let entry: unknown;
    try {
      const desc = Object.getOwnPropertyDescriptor(raw, String(i));
      if (desc === undefined || isWriteOnlyDescriptor(desc)) {
        continue;
      }
      entry = Object.hasOwn(desc, 'value') ? desc.value : desc.get!.call(raw);
    } catch {
      continue;
    }
    if (!isSafePlainRecord(entry)) continue;
    const nameProp = readStrictOwnProperty(entry, 'name');
    const urlProp = readStrictOwnProperty(entry, 'url');
    if (!nameProp.ok || !urlProp.ok) continue;
    const name = sanitizeInlineText(
      nameProp.value,
      MAX_ATTRIBUTION_NAME_LENGTH,
      true
    );
    if (!name) continue;
    const url =
      urlProp.present && urlProp.value !== null && urlProp.value !== undefined
        ? sanitizeHttpsUrl(urlProp.value)
        : null;
    appendItem(out, { name, url });
  }
  return out;
}

function sanitizeCoverPhoto(raw: unknown): GooglePlacePhoto | null {
  if (!isSafePlainRecord(raw)) return null;
  const uriProp = readStrictOwnProperty(raw, 'uri');
  const widthProp = readStrictOwnProperty(raw, 'width');
  const heightProp = readStrictOwnProperty(raw, 'height');
  const attributionsProp = readStrictOwnProperty(raw, 'attributions');
  if (!uriProp.ok || !widthProp.ok || !heightProp.ok || !attributionsProp.ok) {
    return null;
  }
  if (!uriProp.present) return null;
  const uri = sanitizeHttpsUrl(uriProp.value);
  if (!uri) return null;
  const width = widthProp.present
    ? sanitizePhotoDimension(widthProp.value)
    : null;
  const height = heightProp.present
    ? sanitizePhotoDimension(heightProp.value)
    : null;
  const attributions = attributionsProp.present
    ? sanitizeCoverAttributions(attributionsProp.value)
    : [];
  return { uri, width, height, attributions };
}

function sanitizePhotoSet(
  raw: unknown,
  fallbackMaps: string
): { readonly cover: GooglePlacePhoto; readonly mapsUri: string } | null {
  if (!isSafePlainRecord(raw)) return null;
  const photosProp = readStrictOwnProperty(raw, 'photos');
  const mapsUriProp = readStrictOwnProperty(raw, 'mapsUri');
  if (!photosProp.ok || !mapsUriProp.ok) return null;
  if (!photosProp.present || !isStrictPlainArray(photosProp.value)) {
    return null;
  }
  let len: number;
  try {
    const rawLen = photosProp.value.length;
    if (!isSafePositiveInt(rawLen) || rawLen > MAX_FETCH_PHOTOS_LENGTH) {
      return null;
    }
    len = rawLen;
  } catch {
    return null;
  }
  if (len < 1) return null;
  let rawCover: unknown;
  try {
    const firstDesc = Object.getOwnPropertyDescriptor(photosProp.value, '0');
    if (firstDesc === undefined || isWriteOnlyDescriptor(firstDesc)) {
      return null;
    }
    rawCover = Object.hasOwn(firstDesc, 'value')
      ? firstDesc.value
      : firstDesc.get!.call(photosProp.value);
  } catch {
    return null;
  }
  const cover = sanitizeCoverPhoto(rawCover);
  if (!cover) return null;
  const safeMapsUri = mapsUriProp.present
    ? sanitizeHttpsUrl(mapsUriProp.value)
    : null;
  return {
    cover,
    mapsUri: safeMapsUri ?? fallbackMaps,
  };
}

export async function loadPlacePhotoBridge(
  place: {
    readonly masterId: string;
    readonly images: readonly unknown[] | null | undefined;
    readonly metadata?: unknown;
    /** Approved reviewer and owner uploads of the place (`rate.place_photos`, DOS/Rate#3576). */
    readonly approvedPhotoCount?: number;
  },
  deps: PlacePhotoBridgeDeps = defaultDeps
): Promise<PlacePhotoBridge | null> {
  try {
    const resolvedDeps = resolveDeps(deps);
    if (!resolvedDeps) return null;

    if (!isSafePlainRecord(place)) return null;
    const masterIdProp = readStrictOwnProperty(place, 'masterId');
    const imagesProp = readStrictOwnProperty(place, 'images');
    const metadataProp = readStrictOwnProperty(place, 'metadata');
    const approvedProp = readStrictOwnProperty(place, 'approvedPhotoCount');
    if (
      !masterIdProp.ok ||
      !imagesProp.ok ||
      !metadataProp.ok ||
      !approvedProp.ok
    ) {
      return null;
    }
    if (!masterIdProp.present) return null;
    const masterId = sanitizeMasterId(masterIdProp.value);
    if (!masterId) return null;

    const imagesRead = readBoundedDenseImages(imagesProp);
    if (!imagesRead.ok) return null;
    const metadataRead = readSafeMetadata(metadataProp);
    if (!metadataRead.ok) return null;
    const approvedRead = readApprovedPhotoCount(approvedProp);
    if (!approvedRead.ok) return null;

    const storedPhotoCount = countStoredPlacePhotos({
      images: imagesRead.images,
      metadata: metadataRead.metadata,
    });
    const ownPhotoCount = countOwnPlacePhotos({
      images: imagesRead.images,
      metadata: metadataRead.metadata,
      approvedPhotoCount: approvedRead.count,
    });
    // Three own photos or more, or Google off (no key, cap used, breaker open): no bridge work at all,
    // not even the place id read. A place with none needs the cover budget; one with one or two only
    // offers the gallery.
    if (
      ownPhotoCount >= GOOGLE_BRIDGE_MAX_OWN_PHOTOS ||
      !checkBridgeAvailable(
        resolvedDeps.bridgeAvailable,
        deps,
        storedPhotoCount === 0 ? 'cover' : 'gallery'
      )
    ) {
      return null;
    }

    const startedAt = readNowMs(resolvedDeps.now, deps);
    if (startedAt === null) return null;

    const idResult = await invokeWithDeadline(
      () => Reflect.apply(resolvedDeps.readGooglePlaceId, deps, [masterId]),
      resolvedDeps.deadlineMs
    );
    if (!idResult.ok) return null;

    const googlePlaceId = sanitizeGooglePlaceId(idResult.value);
    if (!googlePlaceId) return null;

    // The cover is for an empty hero; uploads count toward the switch-off and the gallery only.
    const planned = planGoogleBridgeForCounts({
      googlePlaceId,
      storedPhotoCount,
      approvedPhotoCount: approvedRead.count,
    });
    if (!planned.cover && !planned.gallery) return null;

    // The gallery button only while a whole gallery open still fits its share of the cap.
    const plan: GoogleBridgePlan = {
      cover: planned.cover,
      gallery:
        planned.gallery &&
        checkBridgeAvailable(resolvedDeps.bridgeAvailable, deps, 'gallery'),
    };
    const fallbackMaps = googleMapsPlaceUrl(googlePlaceId);
    // The hero already has a stored picture: it is the cover, only the gallery is offered.
    if (!plan.cover) {
      return plan.gallery ? { plan, cover: null, mapsUri: fallbackMaps } : null;
    }

    const afterIdMs = readNowMs(resolvedDeps.now, deps);
    if (afterIdMs === null) return null;
    const elapsedMs = Math.max(0, afterIdMs - startedAt);
    if (!Number.isFinite(elapsedMs)) return null;
    const remainingMs = resolvedDeps.deadlineMs - elapsedMs;
    if (remainingMs <= 0) return null;

    const setResult = await invokeWithDeadline(
      () =>
        Reflect.apply(resolvedDeps.fetchPhotos, deps, [
          googlePlaceId,
          {
            skip: 0,
            count: 1,
            timeoutMs: COVER_TIMEOUT_MS,
            budget: 'cover' as const,
          },
        ]),
      remainingMs
    );
    if (!setResult.ok) return null;

    const validated = sanitizePhotoSet(setResult.value, fallbackMaps);
    // No cover (Google has none for this place, a stop, a timeout, or malformed payload): the page
    // is as before, with no gallery button promising photos that are not there.
    if (!validated) return null;
    return { plan, cover: validated.cover, mapsUri: validated.mapsUri };
  } catch {
    return null;
  }
}
