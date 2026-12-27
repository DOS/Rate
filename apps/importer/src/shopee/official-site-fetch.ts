/**
 * Reads a page or a picture from an official website for the logo job (DOS/Rate#3554).
 *
 * The URLs come from the database and from the pages themselves, so every hop is held to the
 * rules of the image probe: http(s) only, no credentials, every address of the host public, and the
 * connection pinned to the addresses that were checked (a resolver that answers differently the
 * second time is never asked). Redirects are followed by hand, at most MAX_REDIRECTS, each hop
 * checked again. The body is capped; the server may compress it, which is undone here.
 */
import http from 'node:http';
import https from 'node:https';
import { pipeline, type Readable } from 'node:stream';
import zlib from 'node:zlib';
import { createPinnedLookup, resolveProbeTarget, type HostLookup } from './image-probe.js';

export const MAX_REDIRECTS = 4;
export const MAX_PAGE_BYTES = 600_000;
export const MAX_IMAGE_BYTES = 1_500_000;
export const MAX_FETCH_BYTES = 10 * 1024 * 1024;
export const MAX_COOKIES_PER_ORIGIN = 20;
export const MAX_COOKIE_HEADER_BYTES = 4096;
export const MAX_SET_COOKIE_LINE_CHARS = 4096;
export const MAX_URL_LENGTH = 4096;
export const DEFAULT_TIMEOUT_MS = 12_000;
export const DEFAULT_DEADLINE_MS = 30_000;
export const MIN_TIMER_MS = 1;
export const MAX_TIMEOUT_MS = 60_000;
export const MAX_DEADLINE_MS = 120_000;
export const MAX_ACCEPT_HEADER_CHARS = 512;
const DEFAULT_ACCEPT_HEADER = '*/*';
const PAGE_ACCEPT_HEADER = 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.5';
const IMAGE_ACCEPT_HEADER = 'image/svg+xml,image/png,image/webp,image/*;q=0.8,*/*;q=0.3';
const MAX_COOKIE_NAME_CHARS = 64;
const MAX_COOKIE_VALUE_CHARS = 512;
const MAX_SET_COOKIES_PER_HOP = 64;
const MAX_SET_COOKIE_ATTRS = 32;
const MAX_CONTENT_TYPE_CHARS = 256;
const MAX_CONTENT_ENCODING_CHARS = 64;
const CONTROL_CHAR_RE = /\p{Cc}/u;
const PORT_DIGITS_RE = /^\d{1,5}$/;
const DECODE_CHUNK_SIZE = 16 * 1024;
const DECODE_MAX_OUTPUT_HEADROOM = 64 * 1024;
const USER_AGENT = 'Mozilla/5.0 (compatible; RateLogoBot/1.0; +https://rate.vn)';

interface CookieEntry {
  readonly value: string;
  readonly secure: boolean;
}

interface NormalizedFetchOptions {
  readonly maxBytes: number;
  readonly timeoutMs: number;
  readonly deadlineMs: number;
  readonly accept: string;
  readonly lookup: HostLookup | undefined;
  readonly requestImpl: typeof http.request | undefined;
}

function hasLoneSurrogate(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < value.length ? value.charCodeAt(i + 1) : 0;
      if (next < 0xdc00 || next > 0xdfff) return true;
      i += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

function hasUnsafeCookieLineChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if ((code <= 0x1f && code !== 0x09) || code === 0x7f) {
      return true;
    }
  }
  return false;
}

function hasCookieControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) {
      return true;
    }
  }
  return false;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null) return false;
  try {
    const proto = Object.getPrototypeOf(value);
    return proto === Object.prototype || proto === null;
  } catch {
    return false;
  }
}

function readOwnOption(
  options: Record<string, unknown>,
  key: string
): { readonly ok: true; readonly value: unknown } | { readonly ok: false } {
  try {
    if (!Object.prototype.hasOwnProperty.call(options, key)) {
      return { ok: true, value: undefined };
    }
    return { ok: true, value: options[key] };
  } catch {
    return { ok: false };
  }
}

function clampTimerMs(raw: unknown, fallback: number, maxMs: number): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw <= 0) return fallback;
  return Math.max(MIN_TIMER_MS, Math.min(maxMs, Math.floor(raw)));
}

function clampMaxBytes(raw: unknown, fallback: number = MAX_IMAGE_BYTES): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return fallback;
  return Math.max(0, Math.min(MAX_FETCH_BYTES, Math.floor(raw)));
}

function sanitizeAcceptHeader(raw: unknown): string {
  if (typeof raw !== 'string') return DEFAULT_ACCEPT_HEADER;
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_ACCEPT_HEADER_CHARS) {
    return DEFAULT_ACCEPT_HEADER;
  }
  for (let i = 0; i < trimmed.length; i += 1) {
    const code = trimmed.charCodeAt(i);
    if (code < 0x20 || code > 0x7e) return DEFAULT_ACCEPT_HEADER;
  }
  return trimmed;
}

function isValidFetchUrlString(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= MAX_URL_LENGTH &&
    !CONTROL_CHAR_RE.test(value) &&
    !hasLoneSurrogate(value)
  );
}

function toError(err: unknown, fallbackMessage: string): Error {
  return err instanceof Error ? err : new Error(fallbackMessage);
}

function readHeaderValue(headers: Record<string, unknown> | null, name: string): unknown {
  if (!headers) return undefined;
  try {
    if (!Object.prototype.hasOwnProperty.call(headers, name)) return undefined;
    return headers[name];
  } catch {
    return undefined;
  }
}

function readSafeHeaderString(
  headers: Record<string, unknown> | null,
  name: string,
  maxChars: number
): string {
  const raw = readHeaderValue(headers, name);
  if (typeof raw !== 'string') return '';
  return raw.length > maxChars ? raw.slice(0, maxChars) : raw;
}

function normalizeStreamChunk(chunk: unknown): Buffer | null {
  if (Buffer.isBuffer(chunk)) return chunk;
  if (chunk instanceof Uint8Array) {
    return Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
  }
  if (typeof chunk === 'string') {
    return Buffer.from(chunk, 'utf8');
  }
  return null;
}

function normalizeFetchOptions(
  rawOptions: unknown,
  overrides?: {
    readonly allowUndefined?: boolean;
    readonly maxBytes?: number;
    readonly accept?: string;
  }
): NormalizedFetchOptions | null {
  let record: Record<string, unknown>;
  if (rawOptions === undefined) {
    if (!overrides?.allowUndefined) return null;
    record = {};
  } else if (isPlainObject(rawOptions)) {
    record = rawOptions;
  } else {
    return null;
  }

  const maxBytesProp = readOwnOption(record, 'maxBytes');
  const timeoutMsProp = readOwnOption(record, 'timeoutMs');
  const deadlineMsProp = readOwnOption(record, 'deadlineMs');
  const acceptProp = readOwnOption(record, 'accept');
  const lookupProp = readOwnOption(record, 'lookup');
  const requestImplProp = readOwnOption(record, 'requestImpl');
  if (
    !maxBytesProp.ok ||
    !timeoutMsProp.ok ||
    !deadlineMsProp.ok ||
    !acceptProp.ok ||
    !lookupProp.ok ||
    !requestImplProp.ok
  ) {
    return null;
  }

  if (lookupProp.value !== undefined && typeof lookupProp.value !== 'function') {
    return null;
  }
  if (requestImplProp.value !== undefined && typeof requestImplProp.value !== 'function') {
    return null;
  }

  return {
    maxBytes:
      overrides?.maxBytes !== undefined
        ? clampMaxBytes(overrides.maxBytes)
        : clampMaxBytes(maxBytesProp.value),
    timeoutMs: clampTimerMs(timeoutMsProp.value, DEFAULT_TIMEOUT_MS, MAX_TIMEOUT_MS),
    deadlineMs: clampTimerMs(deadlineMsProp.value, DEFAULT_DEADLINE_MS, MAX_DEADLINE_MS),
    accept:
      overrides?.accept !== undefined
        ? sanitizeAcceptHeader(overrides.accept)
        : sanitizeAcceptHeader(acceptProp.value),
    lookup: lookupProp.value as HostLookup | undefined,
    requestImpl: requestImplProp.value as typeof http.request | undefined,
  };
}

/**
 * Normalizes a URL into a cookie-jar bucket key.
 * Default ports (`http:80`, `https:443`) share a per-host bucket so non-Secure cookies
 * survive standard HTTP->HTTPS upgrades on the same hostname, while explicit non-default
 * ports remain strictly isolated by full origin.
 */
export function cookieJarKey(url: URL): string | null {
  if (!(url instanceof URL)) return null;
  let origin: unknown;
  let protocol: unknown;
  let hostname: unknown;
  let port: unknown;
  try {
    origin = url.origin;
    protocol = url.protocol;
    hostname = url.hostname;
    port = url.port;
  } catch {
    return null;
  }
  if (
    typeof origin !== 'string' ||
    typeof protocol !== 'string' ||
    typeof hostname !== 'string' ||
    typeof port !== 'string'
  ) {
    return null;
  }
  if (!origin || origin === 'null') return null;
  if (protocol !== 'http:' && protocol !== 'https:') return null;
  const host = hostname.toLowerCase();
  if (!host || CONTROL_CHAR_RE.test(host) || hasLoneSurrogate(host)) return null;
  if (port !== '' && !PORT_DIGITS_RE.test(port)) return null;
  const isDefaultPort =
    (protocol === 'http:' && (port === '' || port === '80')) ||
    (protocol === 'https:' && (port === '' || port === '443'));
  if (isDefaultPort) {
    return `default:${host}`;
  }
  return `${protocol}//${host}:${port}`;
}

function serializeCookieHeader(
  forBucket: ReadonlyMap<string, CookieEntry> | undefined,
  isHttps: boolean
): string {
  if (!forBucket || forBucket.size === 0) return '';
  const parts: string[] = [];
  let totalBytes = 0;
  for (const [name, entry] of forBucket) {
    if (entry.secure && !isHttps) continue;
    const pair = `${name}=${entry.value}`;
    const pairBytes = Buffer.byteLength(pair, 'utf8');
    const sepBytes = parts.length > 0 ? 2 : 0;
    if (totalBytes + sepBytes + pairBytes > MAX_COOKIE_HEADER_BYTES) {
      break;
    }
    parts.push(pair);
    totalBytes += sepBytes + pairBytes;
  }
  return parts.join('; ');
}

function applySetCookieHeaders(
  jar: Map<string, Map<string, CookieEntry>>,
  url: URL,
  setCookies: readonly string[]
): void {
  const bucketKey = cookieJarKey(url);
  if (!bucketKey || !Array.isArray(setCookies)) return;
  const isHttps = url.protocol === 'https:';
  const hopLimit = Math.min(setCookies.length, MAX_SET_COOKIES_PER_HOP);
  for (let idx = 0; idx < hopLimit; idx += 1) {
    const line = setCookies[idx];
    if (
      typeof line !== 'string' ||
      line.length === 0 ||
      line.length > MAX_SET_COOKIE_LINE_CHARS ||
      hasUnsafeCookieLineChar(line) ||
      hasLoneSurrogate(line)
    ) {
      continue;
    }
    const segments = line.split(';', MAX_SET_COOKIE_ATTRS + 2);
    // Fail closed if a Set-Cookie header exceeds the attribute cap so trailing
    // Secure / Max-Age / Expires directives can never be silently dropped.
    if (segments.length > MAX_SET_COOKIE_ATTRS + 1) continue;
    const first = segments[0] ?? '';
    const eqIdx = first.indexOf('=');
    if (eqIdx <= 0) continue;
    const name = first.slice(0, eqIdx).trim();
    const value = first.slice(eqIdx + 1).trim();
    if (
      name.length < 1 ||
      name.length > MAX_COOKIE_NAME_CHARS ||
      /[\s=;]/.test(name) ||
      hasCookieControlChar(name) ||
      hasCookieControlChar(value)
    ) {
      continue;
    }

    let hasSecureAttr = false;
    let maxAge: number | null = null;
    let expiresAtMs: number | null = null;
    for (let i = 1; i < segments.length; i += 1) {
      const trimmed = segments[i]!.trim();
      if (!trimmed) continue;
      const attrEq = trimmed.indexOf('=');
      const attrName = (attrEq === -1 ? trimmed : trimmed.slice(0, attrEq)).trim().toLowerCase();
      const attrVal = attrEq === -1 ? '' : trimmed.slice(attrEq + 1).trim();
      if (attrName === 'secure') {
        hasSecureAttr = true;
      } else if (attrName === 'max-age') {
        if (/^-?\d+$/.test(attrVal)) {
          const parsed = Number(attrVal);
          if (!Number.isNaN(parsed)) maxAge = parsed;
        }
      } else if (attrName === 'expires') {
        const parsedMs = Date.parse(attrVal);
        if (Number.isFinite(parsedMs)) expiresAtMs = parsedMs;
      }
    }

    const existingBucket = jar.get(bucketKey);
    const existingEntry = existingBucket?.get(name);

    // RFC 6265bis "Leave Secure Cookies Alone": an insecure HTTP response must never
    // overwrite or delete an existing cookie stored with `secure: true`.
    if (!isHttps && existingEntry?.secure) {
      continue;
    }

    // Never accept a Secure-attributed cookie or secure-only cookie prefix over HTTP.
    const lowerName = name.toLowerCase();
    if (
      !isHttps &&
      (hasSecureAttr || lowerName.startsWith('__secure-') || lowerName.startsWith('__host-'))
    ) {
      continue;
    }

    const expired =
      maxAge !== null ? maxAge <= 0 : expiresAtMs !== null && expiresAtMs <= Date.now();
    if (expired) {
      if (existingBucket) {
        existingBucket.delete(name);
        if (existingBucket.size === 0) jar.delete(bucketKey);
      }
      continue;
    }

    if (value.length > MAX_COOKIE_VALUE_CHARS) {
      continue;
    }

    let forBucket = existingBucket;
    if (forBucket && !forBucket.has(name) && forBucket.size >= MAX_COOKIES_PER_ORIGIN) {
      continue;
    }
    if (!forBucket) {
      forBucket = new Map<string, CookieEntry>();
      jar.set(bucketKey, forBucket);
    }
    forBucket.set(name, { value, secure: isHttps || hasSecureAttr });
  }
}

export interface FetchedBody {
  readonly url: string;
  readonly status: number;
  readonly contentType: string;
  readonly bytes: Uint8Array;
}

export interface FetchBodyOptions {
  readonly maxBytes: number;
  /** Idle timeout of the socket. */
  readonly timeoutMs?: number;
  /** Wall-clock limit of one hop, however slowly the server keeps sending. */
  readonly deadlineMs?: number;
  readonly accept?: string;
  readonly lookup?: HostLookup;
  /** Replaces `http.request` / `https.request` (tests). */
  readonly requestImpl?: typeof http.request;
}

function readOnce(
  url: URL,
  addresses: readonly string[],
  options: NormalizedFetchOptions,
  cookie: string
): Promise<{
  status: number;
  location: string | null;
  contentType: string;
  bytes: Uint8Array;
  setCookies: string[];
}> {
  return new Promise((resolve, reject) => {
    let settled = false;
    let responseReceived = false;
    let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
    const reqRef: { current: http.ClientRequest | undefined } = { current: undefined };
    let pendingDestroy = false;
    let pendingDestroyErr: Error | undefined;
    let abortActiveResponse: ((err: Error) => void) | null = null;

    const clearDeadlineTimer = (): void => {
      if (deadlineTimer === undefined) return;
      const timer = deadlineTimer;
      deadlineTimer = undefined;
      try {
        clearTimeout(timer);
      } catch {
        // Ignore timer cleanup errors.
      }
    };

    const destroyRequest = (err?: Error): void => {
      const currentReq = reqRef.current;
      if (!currentReq) {
        pendingDestroy = true;
        if (err !== undefined && pendingDestroyErr === undefined) {
          pendingDestroyErr = err;
        }
        return;
      }
      try {
        if (typeof currentReq.destroy === 'function') {
          currentReq.destroy(err);
        }
      } catch {
        // Ignore request teardown errors.
      }
    };

    const settle = (fn: () => void): void => {
      if (settled) return;
      settled = true;
      clearDeadlineTimer();
      fn();
    };

    const impl = options.requestImpl ?? (url.protocol === 'https:' ? https.request : http.request);

    let req: http.ClientRequest;
    try {
      req = impl(
        url,
        {
          method: 'GET',
          headers: {
            'user-agent': USER_AGENT,
            accept: options.accept,
            'accept-encoding': 'gzip, deflate, br',
            'accept-language': 'vi,en;q=0.8',
            ...(cookie ? { cookie } : {}),
          },
          lookup: createPinnedLookup(addresses) as never,
          timeout: options.timeoutMs,
        },
        res => {
          const safeAttachResError = (listener: (err: Error) => void): void => {
            try {
              if (res && typeof res.on === 'function') {
                res.on('error', listener);
              }
            } catch {
              // Ignore listener registration errors on malformed response mocks.
            }
          };
          const safeDestroyRes = (): void => {
            try {
              if (res && typeof res.destroy === 'function') {
                res.destroy();
              }
            } catch {
              // Ignore response teardown errors.
            }
          };

          if (!res || typeof res !== 'object') {
            settle(() => reject(new TypeError('response callback received an invalid response')));
            destroyRequest();
            return;
          }
          if (responseReceived || settled) {
            safeAttachResError(() => {});
            safeDestroyRes();
            return;
          }
          responseReceived = true;

          let rawStatus: unknown;
          let rawHeaders: unknown;
          try {
            rawStatus = (res as { statusCode?: unknown }).statusCode;
            rawHeaders = (res as { headers?: unknown }).headers;
          } catch (err) {
            safeAttachResError(() => {});
            settle(() => reject(toError(err, 'response metadata getter threw')));
            safeDestroyRes();
            destroyRequest();
            return;
          }

          const status =
            typeof rawStatus === 'number' &&
            Number.isInteger(rawStatus) &&
            rawStatus >= 100 &&
            rawStatus <= 599
              ? rawStatus
              : 0;
          const headersObj =
            rawHeaders !== null && typeof rawHeaders === 'object'
              ? (rawHeaders as Record<string, unknown>)
              : null;

          const rawLocation = readHeaderValue(headersObj, 'location');
          const location = typeof rawLocation === 'string' ? rawLocation : null;

          const rawCookies = readHeaderValue(headersObj, 'set-cookie');
          const setCookies: string[] = [];
          if (Array.isArray(rawCookies)) {
            const limit = Math.min(rawCookies.length, MAX_SET_COOKIES_PER_HOP);
            for (let i = 0; i < limit; i += 1) {
              try {
                if (!Object.prototype.hasOwnProperty.call(rawCookies, i)) continue;
                const item: unknown = rawCookies[i];
                if (typeof item === 'string') setCookies.push(item);
              } catch {
                // Ignore throwing array element getters on set-cookie header.
              }
            }
          } else if (typeof rawCookies === 'string') {
            setCookies.push(rawCookies);
          }

          const rawContentType = readSafeHeaderString(
            headersObj,
            'content-type',
            MAX_CONTENT_TYPE_CHARS
          );
          const contentType = rawContentType.split(';', 1)[0]!.trim().toLowerCase();

          if (status < 200 || status >= 300) {
            safeAttachResError(() => {});
            settle(() =>
              resolve({ status, location, contentType, bytes: new Uint8Array(0), setCookies })
            );
            safeDestroyRes();
            destroyRequest();
            return;
          }

          const rawEncoding = readHeaderValue(headersObj, 'content-encoding');
          if (rawEncoding !== undefined && typeof rawEncoding !== 'string') {
            safeAttachResError(() => {});
            settle(() => reject(new Error('invalid content-encoding header')));
            safeDestroyRes();
            destroyRequest();
            return;
          }
          const encoding =
            typeof rawEncoding === 'string'
              ? rawEncoding.length > MAX_CONTENT_ENCODING_CHARS
                ? rawEncoding.slice(0, MAX_CONTENT_ENCODING_CHARS).trim().toLowerCase()
                : rawEncoding.trim().toLowerCase()
              : '';
          const maxBytes = options.maxBytes;
          const decodeOptions = {
            chunkSize: DECODE_CHUNK_SIZE,
            maxOutputLength: maxBytes + DECODE_MAX_OUTPUT_HEADROOM,
          };
          let decoder: zlib.Gunzip | zlib.Inflate | zlib.BrotliDecompress | null = null;
          const safeDestroyDecoder = (): void => {
            try {
              if (decoder && typeof decoder.destroy === 'function') {
                decoder.destroy();
              }
            } catch {
              // Ignore decoder teardown errors.
            }
          };

          const chunks: Buffer[] = [];
          let total = 0;
          let done = false;
          const finish = (earlyTruncated = false): void => {
            if (done) return;
            done = true;
            abortActiveResponse = null;
            let bytes: Uint8Array;
            try {
              bytes = new Uint8Array(Buffer.concat(chunks, total));
            } catch (err) {
              settle(() => reject(toError(err, 'failed to assemble response body')));
              safeDestroyDecoder();
              safeDestroyRes();
              destroyRequest();
              return;
            }
            settle(() =>
              resolve({
                status,
                location,
                contentType,
                bytes,
                setCookies,
              })
            );
            safeDestroyDecoder();
            safeDestroyRes();
            if (earlyTruncated) destroyRequest();
          };
          const fail = (err: unknown, destroyErr?: Error): void => {
            if (done) return;
            done = true;
            abortActiveResponse = null;
            settle(() => reject(toError(err, 'response stream failed')));
            safeDestroyDecoder();
            safeDestroyRes();
            destroyRequest(destroyErr);
          };

          try {
            if (encoding === 'gzip' || encoding === 'x-gzip') {
              decoder = zlib.createGunzip(decodeOptions);
            } else if (encoding === 'deflate') {
              decoder = zlib.createInflate(decodeOptions);
            } else if (encoding === 'br') {
              decoder = zlib.createBrotliDecompress(decodeOptions);
            } else if (encoding && encoding !== 'identity') {
              safeAttachResError(() => {});
              settle(() => reject(new Error('unsupported content-encoding')));
              safeDestroyRes();
              destroyRequest();
              return;
            }

            if (typeof res.on !== 'function') {
              fail(new TypeError('response object missing on()'));
              return;
            }

            abortActiveResponse = (err: Error) => fail(err, err);
            const stream: Readable = decoder ?? res;
            res.on('error', err => fail(err));
            // pipeline() carries an error or an early close of the socket to the decoder too.
            if (decoder) {
              pipeline(res, decoder, err => {
                if (err) fail(err);
              });
              decoder.on('error', err => fail(err));
            }
            stream.on('data', (chunk: unknown) => {
              if (done) return;
              let buf: Buffer | null;
              try {
                buf = normalizeStreamChunk(chunk);
              } catch (err) {
                fail(toError(err, 'failed to normalize stream chunk'));
                return;
              }
              if (!buf) {
                fail(new TypeError('unexpected non-binary stream chunk'));
                return;
              }
              const remaining = maxBytes - total;
              if (remaining > 0 && buf.length > 0) {
                const slice = buf.length > remaining ? buf.subarray(0, remaining) : buf;
                chunks.push(slice);
                total += slice.length;
              }
              // The cap is a limit, not an error: a long page is read as far as the cap.
              if (total >= maxBytes) finish(true);
            });
            stream.on('end', () => finish(false));
            res.on('close', () => {
              let complete = false;
              try {
                complete = Boolean((res as { complete?: unknown }).complete);
              } catch {
                complete = false;
              }
              if (!complete) fail(new Error('connection closed before the end of the body'));
            });
          } catch (err) {
            fail(err);
          }
        }
      );
    } catch (err) {
      settle(() => reject(toError(err, 'request implementation threw')));
      return;
    }

    reqRef.current = req;
    if (!req || typeof req !== 'object') {
      settle(() => reject(new TypeError('request implementation returned an invalid request')));
      return;
    }

    try {
      if (typeof req.on === 'function') {
        req.on('error', err => settle(() => reject(toError(err, 'request error'))));
      }
    } catch (err) {
      destroyRequest();
      settle(() => reject(toError(err, 'request error listener setup failed')));
      return;
    }

    if (pendingDestroy) {
      pendingDestroy = false;
      const err = pendingDestroyErr;
      pendingDestroyErr = undefined;
      destroyRequest(err);
    }

    if (settled) {
      return;
    }

    deadlineTimer = setTimeout(() => {
      const err = new Error('deadline');
      if (abortActiveResponse) {
        abortActiveResponse(err);
      } else {
        destroyRequest(err);
        settle(() => reject(err));
      }
    }, options.deadlineMs);
    deadlineTimer.unref?.();

    try {
      if (typeof req.on === 'function') {
        req.on('timeout', () => {
          const err = new Error('timeout');
          if (abortActiveResponse) {
            abortActiveResponse(err);
          } else {
            destroyRequest(err);
            settle(() => reject(err));
          }
        });
        req.on('close', () => {
          if (!responseReceived) {
            settle(() => reject(new Error('request closed before response')));
          }
        });
      }
    } catch (err) {
      destroyRequest();
      settle(() => reject(toError(err, 'request listener setup failed')));
      return;
    }

    if (settled) {
      return;
    }

    if (typeof req.end !== 'function') {
      destroyRequest();
      settle(() => reject(new TypeError('request object missing end()')));
      return;
    }

    try {
      req.end();
    } catch (err) {
      destroyRequest();
      settle(() => reject(toError(err, 'request end() threw')));
    }
  });
}

async function fetchBodyNormalized(
  rawUrl: string,
  options: NormalizedFetchOptions
): Promise<FetchedBody | null> {
  if (!isValidFetchUrlString(rawUrl)) return null;
  let current = rawUrl;
  // Some sites answer the first request with a redirect to the same URL that sets a cookie
  // (a bot check by cookie). Cookies stay isolated per normalized host (sharing default
  // http:80 and https:443 ports for HTTP->HTTPS upgrades while isolating explicit non-default
  // ports), never downgrade from HTTPS to HTTP, and obey RFC 6265bis "Leave Secure Cookies Alone".
  const jar = new Map<string, Map<string, CookieEntry>>();
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    let target;
    try {
      target = await resolveProbeTarget(current, options.lookup);
    } catch {
      return null;
    }
    if (!target || target.kind !== 'public') return null;
    let currentUrl: URL;
    try {
      currentUrl = new URL(current);
    } catch {
      return null;
    }
    const bucketKey = cookieJarKey(currentUrl);
    const cookie = bucketKey
      ? serializeCookieHeader(jar.get(bucketKey), currentUrl.protocol === 'https:')
      : '';
    let result;
    try {
      result = await readOnce(currentUrl, target.addresses, options, cookie);
    } catch {
      return null;
    }
    applySetCookieHeaders(jar, currentUrl, result.setCookies);
    if (result.status >= 300 && result.status < 400) {
      if (!result.location || !isValidFetchUrlString(result.location)) return null;
      let nextUrl: string;
      try {
        nextUrl = new URL(result.location, current).toString();
      } catch {
        return null;
      }
      if (!isValidFetchUrlString(nextUrl)) return null;
      current = nextUrl;
      continue;
    }
    if (result.status < 200 || result.status >= 300) return null;
    return {
      url: current,
      status: result.status,
      contentType: result.contentType,
      bytes: result.bytes,
    };
  }
  return null;
}

/**
 * GET `rawUrl`, following redirects by hand. Returns null for a blocked or unresolved host, a
 * transport failure, too many redirects, or a non-2xx answer; the caller reports "fetch failed".
 */
export async function fetchBody(
  rawUrl: string,
  options: FetchBodyOptions
): Promise<FetchedBody | null> {
  const normalized = normalizeFetchOptions(options);
  if (!normalized) return null;
  return fetchBodyNormalized(rawUrl, normalized);
}

/** An HTML page as text and the URL it ended on, or null. */
export async function fetchPage(
  rawUrl: string,
  options: Partial<FetchBodyOptions> = {}
): Promise<{ url: string; html: string } | null> {
  const normalized = normalizeFetchOptions(options, {
    allowUndefined: true,
    maxBytes: MAX_PAGE_BYTES,
    accept: PAGE_ACCEPT_HEADER,
  });
  if (!normalized) return null;
  const body = await fetchBodyNormalized(rawUrl, normalized);
  if (!body) return null;
  if (body.contentType && !/html|xml|text\/plain/.test(body.contentType)) return null;
  return { url: body.url, html: new TextDecoder('utf-8', { fatal: false }).decode(body.bytes) };
}

/** A picture's bytes and the type the server named, or null. */
export async function fetchImageBytes(
  rawUrl: string,
  options: Partial<FetchBodyOptions> = {}
): Promise<{ url: string; contentType: string; bytes: Uint8Array } | null> {
  const normalized = normalizeFetchOptions(options, {
    allowUndefined: true,
    maxBytes: MAX_IMAGE_BYTES,
    accept: IMAGE_ACCEPT_HEADER,
  });
  if (!normalized) return null;
  const body = await fetchBodyNormalized(rawUrl, normalized);
  if (!body) return null;
  return { url: body.url, contentType: body.contentType, bytes: body.bytes };
}
