/**
 * Live Google Places photos for a place page (DOS/Rate#3575, JOY's decisions on #3555).
 *
 * Google's terms forbid keeping Places photos, so nothing here is stored: the only thing that
 * persists anywhere is the place id, in `rate.place_details.google_place_id`. A photo is a short
 * lived `photoUri` that is fetched while a page renders or while a user opens the gallery, shown with
 * Google's attribution and never written to the database, to storage or to a cache that outlives the
 * request (identical requests that are in flight at the same moment share one answer, nothing more).
 *
 * Spend is capped on four levels, and every one of them answers "no photo", never an error:
 * - the key lives in `GOOGLE_PLACES_SERVER_KEY` and without it the bridge is off;
 * - an app-level daily cap of Google calls, `GOOGLE_PLACES_DAILY_CALL_CAP` (a whole number of calls
 *   per UTC day and per server instance; unset, zero or malformed turns the bridge off);
 * - gallery opens (a click anyone can repeat) may spend only a quarter of that cap, so covers keep theirs;
 * - a circuit breaker per instance that opens on a quota stop (429, RESOURCE_EXHAUSTED), on a key or
 *   permission refusal and on outages, and closes again by time.
 * The page then falls back to the chain logo or the category icon, with a normal 200.
 */
import './server-only';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import {
  cancelStreamReaderBestEffort,
  cancelUnreadResponseBody,
  releaseStreamReaderLockBestEffort,
} from '@/lib/fetch-response';
import { sanitizeGooglePlaceId } from '@/lib/place-photo-bridge';

export const GOOGLE_PLACES_KEY_ENV = 'GOOGLE_PLACES_SERVER_KEY';
export const GOOGLE_PLACES_DAILY_CAP_ENV = 'GOOGLE_PLACES_DAILY_CALL_CAP';

const PLACES_BASE = 'https://places.googleapis.com/v1';
const PHOTO_NAME_RE =
  /^places\/[A-Za-z0-9_-]{10,300}\/photos\/[A-Za-z0-9_-]{10,1000}$/;
const MAX_PHOTOS = 5;
/** Google calls one gallery open costs: the details call plus a photo call per gallery photo. */
export const GALLERY_PHOTO_COUNT = 4;
export const GALLERY_CALLS_PER_OPEN = 1 + GALLERY_PHOTO_COUNT;
/**
 * Gallery opens may spend at most this share of the daily cap. A click is cheap for anyone to repeat
 * from many addresses; the cover (one pair of calls per place and revalidation) must not starve.
 */
export const GALLERY_CAP_SHARE = 0.25;
const MAX_NAME_LENGTH = 120;
/** Hosts a `photoUri` may point at; anything else is dropped before it reaches a page. */
const PHOTO_HOSTS = ['googleusercontent.com', 'ggpht.com'] as const;
const ATTRIBUTION_HOSTS = [
  'google.com',
  'goo.gl',
  'googleusercontent.com',
] as const;

const BREAKER_QUOTA_MS = 30 * 60_000;
const BREAKER_REFUSED_MS = 15 * 60_000;
const BREAKER_OUTAGE_MS = 60_000;

export const MAX_PLACES_JSON_BYTES = 256 * 1024;
const MAX_RESPONSE_BYTES = MAX_PLACES_JSON_BYTES;
const ABORTED_READ = Symbol('aborted_read');

class GooglePlacesResponseTooLargeError extends Error {
  constructor() {
    super('Google response too large');
    this.name = 'GooglePlacesResponseTooLargeError';
  }
}

function noop(): void {}

async function readBoundedJsonResponse(
  response: Response,
  maxBytes: number,
  signal?: AbortSignal
): Promise<
  | { readonly ok: true; readonly value: unknown }
  | { readonly ok: false; readonly aborted: boolean }
> {
  if (signal?.aborted) {
    cancelUnreadResponseBody(response);
    return { ok: false, aborted: true };
  }

  let rawContentLength: string | null = null;
  try {
    rawContentLength = response.headers?.get?.('content-length') ?? null;
  } catch {
    rawContentLength = null;
  }
  if (typeof rawContentLength === 'string' && rawContentLength.trim() !== '') {
    const declared = Number(rawContentLength.trim());
    if (Number.isFinite(declared) && declared > maxBytes) {
      cancelUnreadResponseBody(response);
      return { ok: false, aborted: false };
    }
  }

  let body: ReadableStream<Uint8Array> | null | undefined;
  try {
    body = response.body;
  } catch {
    body = null;
  }

  if (body != null) {
    let reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
    try {
      if (typeof body.getReader !== 'function') {
        cancelUnreadResponseBody(response);
        return { ok: false, aborted: false };
      }
      reader = body.getReader();
      if (!reader || typeof reader.read !== 'function') {
        cancelStreamReaderBestEffort(reader);
        releaseStreamReaderLockBestEffort(reader);
        cancelUnreadResponseBody(response);
        return { ok: false, aborted: false };
      }
    } catch {
      cancelStreamReaderBestEffort(reader);
      releaseStreamReaderLockBestEffort(reader);
      cancelUnreadResponseBody(response);
      return { ok: false, aborted: false };
    }

    let cancelled = false;
    const cancelOnce = (): void => {
      if (cancelled) return;
      cancelled = true;
      cancelStreamReaderBestEffort(reader);
    };

    let onAbort: (() => void) | null = null;
    const abortPromise: Promise<typeof ABORTED_READ> | null = signal
      ? new Promise<typeof ABORTED_READ>((resolve) => {
          if (signal.aborted) {
            resolve(ABORTED_READ);
            return;
          }
          onAbort = () => {
            cancelOnce();
            resolve(ABORTED_READ);
          };
          signal.addEventListener('abort', onAbort, { once: true });
        })
      : null;

    const chunks: Uint8Array[] = [];
    let totalBytes = 0;
    try {
      for (;;) {
        if (signal?.aborted) {
          cancelOnce();
          return { ok: false, aborted: true };
        }
        const readPromise = Promise.resolve(reader.read());
        if (abortPromise) {
          readPromise.then(noop, noop);
        }
        const raced = abortPromise
          ? await Promise.race([readPromise, abortPromise])
          : await readPromise;
        if (raced === ABORTED_READ || signal?.aborted) {
          cancelOnce();
          return { ok: false, aborted: true };
        }
        if (typeof raced !== 'object' || raced === null) {
          cancelOnce();
          return { ok: false, aborted: false };
        }
        if (raced.done) break;
        const chunk = raced.value;
        if (!(chunk instanceof Uint8Array)) {
          cancelOnce();
          return { ok: false, aborted: false };
        }
        const chunkLen = chunk.byteLength;
        if (
          typeof chunkLen !== 'number' ||
          !Number.isSafeInteger(chunkLen) ||
          chunkLen < 0
        ) {
          cancelOnce();
          return { ok: false, aborted: false };
        }
        totalBytes += chunkLen;
        if (totalBytes > maxBytes) {
          cancelOnce();
          return { ok: false, aborted: false };
        }
        chunks.push(chunk);
      }
    } catch {
      cancelOnce();
      return { ok: false, aborted: Boolean(signal?.aborted) };
    } finally {
      if (signal && onAbort) {
        signal.removeEventListener('abort', onAbort);
      }
      releaseStreamReaderLockBestEffort(reader);
    }

    if (signal?.aborted) {
      return { ok: false, aborted: true };
    }
    const combined = new Uint8Array(totalBytes);
    let offset = 0;
    for (const chunk of chunks) {
      combined.set(chunk, offset);
      offset += chunk.byteLength;
    }
    try {
      return {
        ok: true,
        value: JSON.parse(new TextDecoder().decode(combined)) as unknown,
      };
    } catch {
      return { ok: false, aborted: false };
    }
  }

  let onAbortText: (() => void) | null = null;
  const abortTextPromise: Promise<typeof ABORTED_READ> | null = signal
    ? new Promise<typeof ABORTED_READ>((resolve) => {
        if (signal.aborted) {
          resolve(ABORTED_READ);
          return;
        }
        onAbortText = () => {
          resolve(ABORTED_READ);
        };
        signal.addEventListener('abort', onAbortText, { once: true });
      })
    : null;

  try {
    if (typeof response.text !== 'function') {
      return { ok: false, aborted: false };
    }
    const textPromise = Promise.resolve(response.text());
    if (abortTextPromise) {
      textPromise.then(noop, noop);
    }
    const raced = abortTextPromise
      ? await Promise.race([textPromise, abortTextPromise])
      : await textPromise;
    if (raced === ABORTED_READ || signal?.aborted) {
      return { ok: false, aborted: true };
    }
    if (typeof raced !== 'string') {
      return { ok: false, aborted: false };
    }
    if (new TextEncoder().encode(raced).byteLength > maxBytes) {
      return { ok: false, aborted: false };
    }
    return {
      ok: true,
      value: JSON.parse(raced) as unknown,
    };
  } catch {
    return { ok: false, aborted: Boolean(signal?.aborted) };
  } finally {
    if (signal && onAbortText) {
      signal.removeEventListener('abort', onAbortText);
    }
  }
}

/**
 * Plain Node HTTP, not the global `fetch`. Next patches `fetch` and treats a `no-store` (or any
 * uncached) call made while a page renders as "this route is dynamic": on the place page, which is
 * cached and revalidated every 300 s, that would either throw out of the render or turn every place
 * with a place id into a per-request render. This transport is invisible to that bookkeeping, and it
 * also guarantees Next's data cache never holds a Google answer (a photo name or a `photoUri`).
 * `http:` exists only so the test can talk to a local server; every real URL is https.
 */
export function createNodeFetch(): typeof fetch {
  return ((input: string | URL | Request, init?: RequestInit) =>
    new Promise<Response>((resolve, reject) => {
      const url = new URL(
        typeof input === 'string'
          ? input
          : input instanceof URL
            ? input.href
            : input.url
      );
      const send = url.protocol === 'http:' ? httpRequest : httpsRequest;
      const headers: Record<string, string> = {};
      new Headers(init?.headers).forEach((value, name) => {
        headers[name] = value;
      });
      let settled = false;
      const settleResolve = (response: Response): void => {
        if (settled) return;
        settled = true;
        resolve(response);
      };
      const settleReject = (err: unknown): void => {
        if (settled) return;
        settled = true;
        reject(err);
      };
      const req = send(
        url,
        {
          method: init?.method ?? 'GET',
          headers,
          signal: init?.signal ?? undefined,
        },
        (res) => {
          res.on('error', settleReject);
          const rawStatus = res.statusCode ?? 502;
          // Node http never follows a redirect; `redirect: 'error'` makes that a failure, as fetch does.
          if (
            rawStatus >= 300 &&
            rawStatus < 400 &&
            init?.redirect === 'error'
          ) {
            settleReject(new TypeError('redirect mode is set to error'));
            res.destroy();
            req.destroy();
            return;
          }
          const clampedStatus =
            Number.isInteger(rawStatus) && rawStatus >= 200 && rawStatus <= 599
              ? rawStatus
              : 502;
          const handleOversized = (): void => {
            if (settled) return;
            if (clampedStatus >= 400) {
              settleResolve(new Response(null, { status: clampedStatus }));
              res.destroy();
              req.destroy();
              return;
            }
            settleReject(new GooglePlacesResponseTooLargeError());
            res.destroy();
            req.destroy();
          };
          const rawContentLength = Array.isArray(res.headers['content-length'])
            ? res.headers['content-length'][0]
            : res.headers['content-length'];
          if (
            typeof rawContentLength === 'string' &&
            rawContentLength.trim() !== ''
          ) {
            const declaredLength = Number(rawContentLength.trim());
            if (
              Number.isFinite(declaredLength) &&
              declaredLength > MAX_RESPONSE_BYTES
            ) {
              handleOversized();
              return;
            }
          }
          const chunks: Buffer[] = [];
          let size = 0;
          res.on('data', (chunk: Buffer) => {
            if (settled) return;
            size += chunk.length;
            if (size > MAX_RESPONSE_BYTES) {
              chunks.length = 0;
              handleOversized();
              return;
            }
            chunks.push(chunk);
          });
          res.on('end', () => {
            if (settled) return;
            const bodyless =
              clampedStatus === 204 ||
              clampedStatus === 205 ||
              clampedStatus === 304;
            settleResolve(
              new Response(bodyless ? null : Buffer.concat(chunks), {
                status: clampedStatus,
              })
            );
          });
          res.on('close', () => {
            if (!settled && !res.complete) {
              settleReject(new Error('Upstream response closed prematurely'));
            }
          });
        }
      );
      req.on('error', settleReject);
      req.end();
    })) as typeof fetch;
}

export interface GooglePhotoAttribution {
  readonly name: string;
  readonly url: string | null;
}

export interface GooglePlacePhoto {
  readonly uri: string;
  readonly width: number | null;
  readonly height: number | null;
  readonly attributions: readonly GooglePhotoAttribution[];
}

export interface GooglePlacePhotoSet {
  /** The place's Google Maps page; Google requires a link to it next to its photos. */
  readonly mapsUri: string | null;
  readonly photos: readonly GooglePlacePhoto[];
}

export type GoogleBudget = 'cover' | 'gallery';

export interface GooglePlacesPhotoOptions {
  /** Which part of the daily cap the call spends from; the gallery has a smaller share. */
  readonly budget?: GoogleBudget;
  /** Photos to skip from the start: the gallery skips the cover that is already on the page. */
  readonly skip?: number;
  /** Photos to return, 1 to 5. */
  readonly count?: number;
  /** Milliseconds the whole load (details plus photos together) may take before it gives up. */
  readonly timeoutMs?: number;
}

export interface GooglePlacesPhotoClientDeps {
  readonly fetchImpl?: typeof fetch;
  readonly now?: () => number;
  readonly env?: Readonly<Record<string, string | undefined>>;
}

function hostMatches(host: string, domains: readonly string[]): boolean {
  const h = host.toLowerCase();
  return domains.some((d) => h === d || h.endsWith(`.${d}`));
}

function safeHttpsUrl(raw: unknown, domains: readonly string[]): string | null {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > 2048) {
    return null;
  }
  const absolute = raw.startsWith('//') ? `https:${raw}` : raw;
  let url: URL;
  try {
    url = new URL(absolute);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' || url.username || url.password) return null;
  if (!hostMatches(url.hostname, domains)) return null;
  return url.toString();
}

function cleanName(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const text = raw
    .replace(/\p{Cc}+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, MAX_NAME_LENGTH);
  return text === '' ? null : text;
}

function positiveInt(raw: unknown): number | null {
  return typeof raw === 'number' && Number.isSafeInteger(raw) && raw > 0
    ? raw
    : null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseDailyCap(raw: string | undefined): number {
  if (typeof raw !== 'string' || !/^\d{1,9}$/.test(raw.trim())) return 0;
  return Number(raw.trim());
}

function parseAttributions(raw: unknown): GooglePhotoAttribution[] {
  if (!Array.isArray(raw)) return [];
  const out: GooglePhotoAttribution[] = [];
  for (const entry of raw.slice(0, 4)) {
    if (!isRecord(entry)) continue;
    const name = cleanName(entry.displayName);
    if (!name) continue;
    out.push({ name, url: safeHttpsUrl(entry.uri, ATTRIBUTION_HOSTS) });
  }
  return out;
}

type CallOutcome =
  | { readonly kind: 'ok'; readonly body: unknown }
  | { readonly kind: 'skip' }
  | { readonly kind: 'fail' };

export function createGooglePlacesPhotoClient(
  deps: GooglePlacesPhotoClientDeps = {}
) {
  const fetchImpl = deps.fetchImpl ?? createNodeFetch();
  const now = deps.now ?? Date.now;
  const readEnv = (name: string): string | undefined =>
    (deps.env ?? process.env)[name];

  let breakerOpenUntil = 0;
  let spendDay = '';
  let spentToday = 0;
  let galleryToday = 0;
  const inFlight = new Map<string, Promise<GooglePlacePhotoSet | null>>();

  const today = () => new Date(now()).toISOString().slice(0, 10);

  function openBreaker(ms: number): void {
    breakerOpenUntil = Math.max(breakerOpenUntil, now() + ms);
  }

  function rollDay(): void {
    const day = today();
    if (day !== spendDay) {
      spendDay = day;
      spentToday = 0;
      galleryToday = 0;
    }
  }

  const galleryCap = (cap: number): number =>
    Math.floor(cap * GALLERY_CAP_SHARE);

  /** Whether `calls` more Google calls fit in today's cap (and, for the gallery, its share). */
  function fits(calls: number, cap: number, budget: GoogleBudget): boolean {
    rollDay();
    if (spentToday + calls > cap) return false;
    return budget !== 'gallery' || galleryToday + calls <= galleryCap(cap);
  }

  /** Counts `calls` Google calls against today's cap; null when they do not fit, else the day counted. */
  function reserve(
    calls: number,
    cap: number,
    budget: GoogleBudget
  ): string | null {
    if (!fits(calls, cap, budget)) return null;
    spentToday += calls;
    if (budget === 'gallery') galleryToday += calls;
    return spendDay;
  }

  /**
   * Gives back reserved calls that never went out (fewer photos than asked for, a deadline or the
   * breaker cutting the photo calls). A reservation of a day that has since rolled is not refunded:
   * its counters are already gone.
   */
  function refund(day: string, calls: number, budget: GoogleBudget): void {
    rollDay();
    if (calls <= 0 || day !== spendDay) return;
    spentToday = Math.max(0, spentToday - calls);
    if (budget === 'gallery') galleryToday = Math.max(0, galleryToday - calls);
  }

  async function call(
    url: string,
    key: string,
    fieldMask: string | null,
    timeoutMs: number
  ): Promise<CallOutcome> {
    let response: Response;
    const signal = AbortSignal.timeout(Math.max(1, Math.floor(timeoutMs)));
    try {
      response = await fetchImpl(url, {
        method: 'GET',
        headers: {
          'X-Goog-Api-Key': key,
          ...(fieldMask ? { 'X-Goog-FieldMask': fieldMask } : {}),
        },
        redirect: 'error',
        signal,
      });
    } catch (err) {
      if (!(err instanceof GooglePlacesResponseTooLargeError)) {
        openBreaker(BREAKER_OUTAGE_MS);
      }
      return { kind: 'fail' };
    }
    if (response.ok) {
      const bodyRead = await readBoundedJsonResponse(
        response,
        MAX_PLACES_JSON_BYTES,
        signal
      );
      if (!bodyRead.ok) {
        if (bodyRead.aborted) {
          openBreaker(BREAKER_OUTAGE_MS);
        }
        return { kind: 'fail' };
      }
      return { kind: 'ok', body: bodyRead.value };
    }
    if (response.status === 404) {
      cancelUnreadResponseBody(response);
      return { kind: 'skip' };
    }
    let status = '';
    const errRead = await readBoundedJsonResponse(
      response,
      MAX_PLACES_JSON_BYTES,
      signal
    );
    if (
      errRead.ok &&
      isRecord(errRead.value) &&
      isRecord(errRead.value.error)
    ) {
      status = String(errRead.value.error.status ?? '');
    }
    if (response.status === 429 || status === 'RESOURCE_EXHAUSTED') {
      openBreaker(BREAKER_QUOTA_MS);
    } else if (response.status === 401 || response.status === 403) {
      openBreaker(BREAKER_REFUSED_MS);
    } else if (response.status >= 500 || (!errRead.ok && errRead.aborted)) {
      openBreaker(BREAKER_OUTAGE_MS);
    }
    return { kind: 'fail' };
  }

  async function load(
    placeId: string,
    skip: number,
    count: number,
    timeoutMs: number,
    budget: GoogleBudget
  ): Promise<GooglePlacePhotoSet | null> {
    const key = readEnv(GOOGLE_PLACES_KEY_ENV)?.trim();
    const cap = parseDailyCap(readEnv(GOOGLE_PLACES_DAILY_CAP_ENV));
    if (!key || cap <= 0) return null;
    if (now() < breakerOpenUntil) return null;
    // The details call plus one photo call per photo: reserved together, so a set is never cut short
    // by the cap half way. Calls that turn out not to be needed are refunded below.
    const reservedDay = reserve(1 + count, cap, budget);
    if (!reservedDay) return null;

    // One deadline for the whole load: the photo calls get what the details call left.
    const deadlineAt = now() + timeoutMs;
    const remaining = (): number => deadlineAt - now();

    const details = await call(
      `${PLACES_BASE}/places/${encodeURIComponent(placeId)}`,
      key,
      'photos,googleMapsUri',
      remaining()
    );
    if (details.kind !== 'ok' || !isRecord(details.body)) {
      refund(reservedDay, count, budget);
      return null;
    }
    const rawPhotos = Array.isArray(details.body.photos)
      ? details.body.photos
      : [];
    const picked = rawPhotos
      .filter(isRecord)
      .filter((p) => typeof p.name === 'string' && PHOTO_NAME_RE.test(p.name))
      .slice(skip, skip + count);
    refund(reservedDay, count - picked.length, budget);
    if (picked.length === 0) return null;

    const photos = await Promise.all(
      picked.map(async (p): Promise<GooglePlacePhoto | null> => {
        if (now() < breakerOpenUntil || remaining() <= 0) {
          refund(reservedDay, 1, budget);
          return null;
        }
        const media = await call(
          `${PLACES_BASE}/${String(p.name)}/media?maxHeightPx=900&maxWidthPx=1200&skipHttpRedirect=true`,
          key,
          null,
          remaining()
        );
        if (media.kind !== 'ok' || !isRecord(media.body)) return null;
        const uri = safeHttpsUrl(media.body.photoUri, PHOTO_HOSTS);
        if (!uri) return null;
        return {
          uri,
          width: positiveInt(p.widthPx),
          height: positiveInt(p.heightPx),
          attributions: parseAttributions(p.authorAttributions),
        };
      })
    );
    const shown = photos.filter((p): p is GooglePlacePhoto => p !== null);
    if (shown.length === 0) return null;
    return {
      mapsUri: safeHttpsUrl(details.body.googleMapsUri, ATTRIBUTION_HOSTS),
      photos: shown,
    };
  }

  /**
   * Cheap "could a call go out right now": the key and the cap are set, the breaker is closed and
   * today's cap (for the gallery, its share) holds a whole cover (two calls) or gallery open (five).
   * The page uses it to skip the place id read and to hide the gallery button while the bridge is
   * off, so a stop never shows a button that would open empty.
   */
  function available(budget: GoogleBudget = 'cover'): boolean {
    const key = readEnv(GOOGLE_PLACES_KEY_ENV)?.trim();
    const cap = parseDailyCap(readEnv(GOOGLE_PLACES_DAILY_CAP_ENV));
    if (!key || cap <= 0 || now() < breakerOpenUntil) return false;
    return fits(budget === 'gallery' ? GALLERY_CALLS_PER_OPEN : 2, cap, budget);
  }

  /**
   * The photos of one place, or null for every reason there is none: no key, no cap, the cap used up,
   * the breaker open, an unknown place id, a Google error or a timeout. Never throws.
   */
  function fetchPlacePhotos(
    googlePlaceId: unknown,
    options: GooglePlacesPhotoOptions = {}
  ): Promise<GooglePlacePhotoSet | null> {
    const placeId = sanitizeGooglePlaceId(googlePlaceId);
    if (!placeId) return Promise.resolve(null);
    const skip = Math.min(
      MAX_PHOTOS - 1,
      Math.max(0, Math.floor(options.skip ?? 0))
    );
    const count = Math.min(
      MAX_PHOTOS,
      Math.max(1, Math.floor(options.count ?? 1))
    );
    const timeoutMs = Math.min(
      10_000,
      Math.max(500, options.timeoutMs ?? 3_000)
    );
    const budget: GoogleBudget = options.budget ?? 'cover';
    const coalesceKey = `${placeId}|${skip}|${count}|${budget}`;
    const running = inFlight.get(coalesceKey);
    if (running) return running;
    const promise = load(placeId, skip, count, timeoutMs, budget)
      .catch(() => null)
      .finally(() => {
        inFlight.delete(coalesceKey);
      });
    inFlight.set(coalesceKey, promise);
    return promise;
  }

  return {
    fetchPlacePhotos,
    available,
    /** For tests and diagnostics: today's reserved calls and whether the breaker is open. */
    state: () => ({
      spentToday: today() === spendDay ? spentToday : 0,
      galleryToday: today() === spendDay ? galleryToday : 0,
      breakerOpen: now() < breakerOpenUntil,
    }),
  };
}

/** The instance-wide client the page and the gallery route share (one cap, one breaker). */
export const googlePlacesPhotos = createGooglePlacesPhotoClient();
