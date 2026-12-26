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
export const MAX_COOKIES_PER_ORIGIN = 20;
export const MAX_COOKIE_HEADER_BYTES = 4096;
const MAX_COOKIE_NAME_CHARS = 64;
const MAX_COOKIE_VALUE_CHARS = 512;
const MAX_SET_COOKIES_PER_HOP = 64;
const MAX_SET_COOKIE_ATTRS = 32;
// eslint-disable-next-line no-control-regex
const COOKIE_CONTROL_CHAR_RE = /[\u0000-\u001F\u007F]/;
const DECODE_CHUNK_SIZE = 16 * 1024;
const DECODE_MAX_OUTPUT_HEADROOM = 64 * 1024;
const USER_AGENT = 'Mozilla/5.0 (compatible; RateLogoBot/1.0; +https://rate.vn)';

interface CookieEntry {
  readonly value: string;
  readonly secure: boolean;
}

/**
 * Normalizes a URL into a cookie-jar bucket key.
 * Default ports (`http:80`, `https:443`) share a per-host bucket so non-Secure cookies
 * survive standard HTTP->HTTPS upgrades on the same hostname, while explicit non-default
 * ports remain strictly isolated by full origin.
 */
export function cookieJarKey(url: URL): string | null {
  const origin = url.origin;
  if (!origin || origin === 'null') return null;
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  const host = url.hostname.toLowerCase();
  if (!host) return null;
  const isDefaultPort =
    (url.protocol === 'http:' && (url.port === '' || url.port === '80')) ||
    (url.protocol === 'https:' && (url.port === '' || url.port === '443'));
  if (isDefaultPort) {
    return `default:${host}`;
  }
  return `${url.protocol}//${host}:${url.port}`;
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
  if (!bucketKey) return;
  const isHttps = url.protocol === 'https:';
  for (const line of setCookies.slice(0, MAX_SET_COOKIES_PER_HOP)) {
    if (typeof line !== 'string' || line.length === 0) continue;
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
      COOKIE_CONTROL_CHAR_RE.test(name) ||
      COOKIE_CONTROL_CHAR_RE.test(value)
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
  options: FetchBodyOptions,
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
    const settle = (fn: () => void): void => {
      if (settled) return;
      settled = true;
      clearTimeout(deadlineTimer);
      fn();
    };
    const impl = options.requestImpl ?? (url.protocol === 'https:' ? https.request : http.request);
    const req = impl(
      url,
      {
        method: 'GET',
        headers: {
          'user-agent': USER_AGENT,
          accept: options.accept ?? '*/*',
          'accept-encoding': 'gzip, deflate, br',
          'accept-language': 'vi,en;q=0.8',
          ...(cookie ? { cookie } : {}),
        },
        lookup: createPinnedLookup(addresses) as never,
        timeout: options.timeoutMs ?? 12_000,
      },
      res => {
        const status = res.statusCode ?? 0;
        const location = typeof res.headers.location === 'string' ? res.headers.location : null;
        const rawCookies = res.headers['set-cookie'];
        const setCookies = Array.isArray(rawCookies)
          ? rawCookies.filter((c): c is string => typeof c === 'string')
          : typeof rawCookies === 'string'
            ? [rawCookies]
            : [];
        const contentType = String(res.headers['content-type'] ?? '')
          .split(';')[0]!
          .trim()
          .toLowerCase();
        if (status < 200 || status >= 300) {
          res.on('error', () => {});
          settle(() =>
            resolve({ status, location, contentType, bytes: new Uint8Array(0), setCookies })
          );
          res.destroy();
          req.destroy();
          return;
        }
        const encoding = String(res.headers['content-encoding'] ?? '')
          .trim()
          .toLowerCase();
        const maxBytes = Number.isFinite(options.maxBytes)
          ? Math.max(0, Math.floor(options.maxBytes))
          : MAX_IMAGE_BYTES;
        const decodeOptions = {
          chunkSize: DECODE_CHUNK_SIZE,
          maxOutputLength: maxBytes + DECODE_MAX_OUTPUT_HEADROOM,
        };
        let decoder: zlib.Gunzip | zlib.Inflate | zlib.BrotliDecompress | null = null;
        if (encoding === 'gzip' || encoding === 'x-gzip') {
          decoder = zlib.createGunzip(decodeOptions);
        } else if (encoding === 'deflate') {
          decoder = zlib.createInflate(decodeOptions);
        } else if (encoding === 'br') {
          decoder = zlib.createBrotliDecompress(decodeOptions);
        } else if (encoding && encoding !== 'identity') {
          res.on('error', () => {});
          settle(() => reject(new Error(`unsupported content-encoding ${encoding}`)));
          res.destroy();
          req.destroy();
          return;
        }
        const chunks: Buffer[] = [];
        let total = 0;
        let done = false;
        const finish = (earlyTruncated = false): void => {
          if (done) return;
          done = true;
          const bytes = new Uint8Array(Buffer.concat(chunks, total));
          settle(() =>
            resolve({
              status,
              location,
              contentType,
              bytes,
              setCookies,
            })
          );
          decoder?.destroy();
          res.destroy();
          if (earlyTruncated) req.destroy();
        };
        const fail = (err: Error): void => {
          if (done) return;
          done = true;
          settle(() => reject(err));
          decoder?.destroy();
          res.destroy();
          req.destroy();
        };
        const stream: Readable = decoder ?? res;
        res.on('error', fail);
        // pipeline() carries an error or an early close of the socket to the decoder too.
        if (decoder) {
          pipeline(res, decoder, err => err && fail(err));
          decoder.on('error', fail);
        }
        stream.on('data', (chunk: Buffer) => {
          if (done) return;
          const remaining = maxBytes - total;
          if (remaining > 0) {
            const slice = chunk.length > remaining ? chunk.subarray(0, remaining) : chunk;
            chunks.push(slice);
            total += slice.length;
          }
          // The cap is a limit, not an error: a long page is read as far as the cap.
          if (total >= maxBytes) finish(true);
        });
        stream.on('end', () => finish(false));
        res.on('close', () => {
          if (!res.complete) fail(new Error('connection closed before the end of the body'));
        });
      }
    );
    const deadlineTimer = setTimeout(
      () => req.destroy(new Error('deadline')),
      options.deadlineMs ?? 30_000
    );
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', err => settle(() => reject(err)));
    req.end();
  });
}

/**
 * GET `rawUrl`, following redirects by hand. Returns null for a blocked or unresolved host, a
 * transport failure, too many redirects, or a non-2xx answer; the caller reports "fetch failed".
 */
export async function fetchBody(
  rawUrl: string,
  options: FetchBodyOptions
): Promise<FetchedBody | null> {
  let current = rawUrl;
  // Some sites answer the first request with a redirect to the same URL that sets a cookie
  // (a bot check by cookie). Cookies stay isolated per normalized host (sharing default
  // http:80 and https:443 ports for HTTP->HTTPS upgrades while isolating explicit non-default
  // ports), never downgrade from HTTPS to HTTP, and obey RFC 6265bis "Leave Secure Cookies Alone".
  const jar = new Map<string, Map<string, CookieEntry>>();
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const target = await resolveProbeTarget(current, options.lookup);
    if (target.kind !== 'public') return null;
    let result;
    const currentUrl = new URL(current);
    const bucketKey = cookieJarKey(currentUrl);
    const cookie = bucketKey
      ? serializeCookieHeader(jar.get(bucketKey), currentUrl.protocol === 'https:')
      : '';
    try {
      result = await readOnce(currentUrl, target.addresses, options, cookie);
    } catch {
      return null;
    }
    applySetCookieHeaders(jar, currentUrl, result.setCookies);
    if (result.status >= 300 && result.status < 400) {
      if (!result.location) return null;
      try {
        current = new URL(result.location, current).toString();
      } catch {
        return null;
      }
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

/** An HTML page as text and the URL it ended on, or null. */
export async function fetchPage(
  rawUrl: string,
  options: Partial<FetchBodyOptions> = {}
): Promise<{ url: string; html: string } | null> {
  const body = await fetchBody(rawUrl, {
    ...options,
    maxBytes: MAX_PAGE_BYTES,
    accept: 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.5',
  });
  if (!body) return null;
  if (body.contentType && !/html|xml|text\/plain/.test(body.contentType)) return null;
  return { url: body.url, html: new TextDecoder('utf-8', { fatal: false }).decode(body.bytes) };
}

/** A picture's bytes and the type the server named, or null. */
export async function fetchImageBytes(
  rawUrl: string,
  options: Partial<FetchBodyOptions> = {}
): Promise<{ url: string; contentType: string; bytes: Uint8Array } | null> {
  const body = await fetchBody(rawUrl, {
    ...options,
    maxBytes: MAX_IMAGE_BYTES,
    accept: 'image/svg+xml,image/png,image/webp,image/*;q=0.8,*/*;q=0.3',
  });
  if (!body) return null;
  return { url: body.url, contentType: body.contentType, bytes: body.bytes };
}
