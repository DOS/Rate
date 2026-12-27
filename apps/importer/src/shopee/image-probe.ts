/**
 * Image URLs that stopped working (DOS/Rate#2868).
 *
 * A listing's image is a hotlink to a marketplace CDN. When the CDN drops the file the URL
 * returns 404, and a master that took it as its `thumbnail` shows a broken picture. The probe
 * asks the CDN for one byte of the file; only a definite answer counts as dead:
 *
 * - 2xx with an `image/*` type: ok;
 * - 404 or 410, or a 2xx page that is plainly not an image (HTML, text, JSON): dead;
 * - 2xx with no type or a generic binary type (`application/octet-stream`, `binary/octet-stream`):
 *   unknown, because some CDNs serve real pictures that way;
 * - anything else (403 from hotlink protection, 429, 5xx, a timeout, a network error): unknown.
 *   An unknown URL stays: a CDN that throttles the importer must not empty a master's gallery.
 *
 * Only a URL proven dead is ever removed: URLs beyond the probe cap are kept unprobed (DOS/Rate#3061).
 */
import http from 'node:http';
import https from 'node:https';
import { lookup as dnsLookup } from 'node:dns/promises';
import { isIP } from 'node:net';

export type ImageProbeVerdict = 'ok' | 'dead' | 'unknown';
export interface ImageProbeDetail {
  verdict: ImageProbeVerdict;
  /** Why the URL got this verdict (`http 404`, `content-type text/html`, ...); printed by the dry run. */
  reason?: string;
}
/** A probe answers with a verdict, or with a verdict and the reason for it. */
export type ImageProbe = (url: string) => Promise<ImageProbeVerdict | ImageProbeDetail>;

export type HostLookup = (hostname: string) => Promise<string[]>;

export interface ProbeImageOptions {
  /** Replaces the pinned transport; the default connects only to the addresses it validated. */
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  /** Resolves a host name to its addresses; defaults to the system resolver. */
  lookup?: HostLookup;
  /** Replaces `http.request` / `https.request` in the pinned transport (tests). */
  requestImpl?: typeof http.request;
  /**
   * When true, treat HTTP 403 as `dead` instead of `unknown` (DOS/Rate#4531). Defaults to false
   * so geo-blocked or hotlink-protected CDNs stay `unknown` unless explicitly opted in for a
   * pinned repair run (`--include-403 --only <model_keys>`).
   */
  treat403AsDead?: boolean;
}

const PROBE_USER_AGENT = 'Mozilla/5.0 (compatible; RateImageProbe/1.0; +https://rate.vn)';

const MAX_IP_LITERAL_CHARS = 64;
const MAX_PROBE_URL_LENGTH = 4096;
const MAX_LOOKUP_ADDRESSES = 64;
const SYSTEM_LOOKUP_TIMEOUT_MS = 5000;
const DEFAULT_PROBE_TIMEOUT_MS = 8000;
const MIN_PROBE_TIMEOUT_MS = 100;
const MAX_PROBE_TIMEOUT_MS = 60_000;
const MAX_RESPONSE_HEADERS = 512;
const MAX_RESPONSE_HEADER_VALUES = 64;
const MAX_CONTENT_TYPE_SCAN_CHARS = 256;
const MAX_REASON_CONTENT_TYPE_CHARS = 64;

const CONTROL_CHAR_RE = /\p{Cc}/u;
const HTTP_HEADER_NAME_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]{1,256}$/;
const IMAGE_MIME_RE = /^image\/[a-z0-9][a-z0-9!#$&^_.+-]{0,63}$/;
const SAFE_REASON_CONTENT_TYPE_RE = /^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/;
// eslint-disable-next-line no-control-regex
const ANSI_ESCAPE_RE = /\u001b\[[0-9;?]*[ -/]*[@-~]/g;

const DOM_EXCEPTION_NAME_GETTER =
  typeof DOMException === 'function'
    ? Object.getOwnPropertyDescriptor(DOMException.prototype, 'name')?.get
    : undefined;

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

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function readOwnOption(options: Record<string, unknown> | null, key: string): unknown {
  if (!options) return undefined;
  try {
    if (!Object.prototype.hasOwnProperty.call(options, key)) return undefined;
    return options[key];
  } catch {
    return undefined;
  }
}

function normalizeTimeoutMs(raw: unknown, fallback: number = DEFAULT_PROBE_TIMEOUT_MS): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw <= 0) return fallback;
  return Math.max(MIN_PROBE_TIMEOUT_MS, Math.min(MAX_PROBE_TIMEOUT_MS, Math.trunc(raw)));
}

function parseValidIpLiteral(ip: unknown): { address: string; family: 4 | 6 } | null {
  if (typeof ip !== 'string' || ip.length === 0 || ip.length > MAX_IP_LITERAL_CHARS) return null;
  if (CONTROL_CHAR_RE.test(ip) || hasLoneSurrogate(ip)) return null;
  const startsBracket = ip.startsWith('[');
  const endsBracket = ip.endsWith(']');
  if (startsBracket !== endsBracket) return null;
  const bare = startsBracket ? ip.slice(1, -1) : ip;
  if (bare.length === 0 || bare.includes('%')) return null;
  const kind = isIP(bare);
  if (startsBracket && kind !== 6) return null;
  if (kind === 4) return { address: bare, family: 4 };
  if (kind === 6) return { address: bare, family: 6 };
  return null;
}

function ipv4Parts(ip: string): number[] | null {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  const nums = parts.map(p => {
    if (!/^\d{1,3}$/.test(p)) return NaN;
    if (p.length > 1 && p.startsWith('0')) return NaN;
    return Number(p);
  });
  return nums.every(n => n >= 0 && n <= 255) ? nums : null;
}

function isPublicIpv4(ip: string): boolean {
  const p = ipv4Parts(ip);
  if (!p) return false;
  const [a, b, c] = p as [number, number, number, number];
  if (a === 0 || a === 10 || a === 127) return false;
  if (a === 100 && b >= 64 && b <= 127) return false; // carrier-grade NAT
  if (a === 169 && b === 254) return false; // link-local, cloud metadata 169.254.169.254
  if (a === 172 && b >= 16 && b <= 31) return false;
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return false;
  if (a === 192 && b === 88 && c === 99) return false; // 6to4 relay anycast (RFC 3068 / RFC 7526)
  if (a === 192 && b === 168) return false;
  if (a === 198 && (b === 18 || b === 19)) return false;
  if (a === 198 && b === 51 && c === 100) return false;
  if (a === 203 && b === 0 && c === 113) return false;
  return a < 224; // multicast, reserved and broadcast
}

/** Expands an IPv6 literal into its eight 16-bit groups, or null when it is not one. */
function ipv6Groups(ip: string): number[] | null {
  if (ip.includes('%')) return null;
  let text = ip.toLowerCase();
  const tail = text.match(/(\d+\.\d+\.\d+\.\d+)$/);
  if (tail) {
    const v4 = ipv4Parts(tail[1]!);
    if (!v4) return null;
    const hi = ((v4[0]! << 8) | v4[1]!).toString(16);
    const lo = ((v4[2]! << 8) | v4[3]!).toString(16);
    text = `${text.slice(0, -tail[1]!.length)}${hi}:${lo}`;
  }
  const halves = text.split('::');
  if (halves.length > 2) return null;
  const parse = (part: string): number[] | null => {
    if (part === '') return [];
    const groups = part.split(':').map(g => (/^[0-9a-f]{1,4}$/.test(g) ? parseInt(g, 16) : NaN));
    return groups.every(g => !Number.isNaN(g)) ? groups : null;
  };
  const head = parse(halves[0]!);
  const rest = halves.length === 2 ? parse(halves[1]!) : [];
  if (!head || !rest) return null;
  if (halves.length === 1) return head.length === 8 ? head : null;
  const fill = 8 - head.length - rest.length;
  return fill < 1 ? null : [...head, ...Array<number>(fill).fill(0), ...rest];
}

function isPublicIpv6(ip: string): boolean {
  const g = ipv6Groups(ip);
  if (!g) return false;
  const embeddedV4 = (hi: number, lo: number): string =>
    `${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`;
  if (g.every(x => x === 0)) return false; // ::
  if (g.slice(0, 7).every(x => x === 0) && g[7] === 1) return false; // ::1
  // IPv4-mapped (::ffff:a.b.c.d) and IPv4-compatible (::a.b.c.d)
  if (g.slice(0, 5).every(x => x === 0) && (g[5] === 0xffff || g[5] === 0)) {
    return isPublicIpv4(embeddedV4(g[6]!, g[7]!));
  }
  // IPv4-translated ::ffff:0:0:0/96 (RFC 2765 SIIT)
  if (g.slice(0, 4).every(x => x === 0) && g[4] === 0xffff && g[5] === 0) return false;
  // Discard-only prefix 0100::/64 (RFC 6666)
  if (g[0] === 0x0100 && g[1] === 0 && g[2] === 0 && g[3] === 0) return false;
  // Local-use NAT64 64:ff9b:1::/48 (RFC 8215)
  if (g[0] === 0x64 && g[1] === 0xff9b && g[2] === 1) return false;
  // Well-known NAT64 64:ff9b::/96 embeds an IPv4 address
  if (g[0] === 0x64 && g[1] === 0xff9b && g.slice(2, 6).every(x => x === 0)) {
    return isPublicIpv4(embeddedV4(g[6]!, g[7]!));
  }
  // IETF protocol assignments 2001::/23 (incl. Teredo 2001:0000::/32, Benchmarking 2001:2::/48,
  // ORCHID 2001:10::/28, ORCHIDv2 2001:20::/28)
  if (g[0] === 0x2001 && (g[1]! & 0xfe00) === 0) return false;
  if (g[0] === 0x2001 && g[1] === 0x0db8) return false; // documentation
  if (g[0] === 0x2002) return isPublicIpv4(embeddedV4(g[1]!, g[2]!)); // 6to4
  if (g[0] === 0x3fff && (g[1]! & 0xf000) === 0) return false; // documentation 3fff::/20 (RFC 9637)
  if (g[0] === 0x5f00) return false; // SRv6 SIDs 5f00::/16 (RFC 9602)
  if ((g[0]! & 0xfe00) === 0xfc00) return false; // unique local, incl. fd00:ec2::254 metadata
  if ((g[0]! & 0xffc0) === 0xfe80) return false; // link-local
  if ((g[0]! & 0xffc0) === 0xfec0) return false; // site-local
  if ((g[0]! & 0xff00) === 0xff00) return false; // multicast
  return true;
}

function normalizePublicAddress(ip: unknown): string | null {
  const parsed = parseValidIpLiteral(ip);
  if (!parsed) return null;
  if (parsed.family === 4) return isPublicIpv4(parsed.address) ? parsed.address : null;
  return isPublicIpv6(parsed.address) ? parsed.address : null;
}

/** True only for a globally routable address; loopback, private, link-local and metadata are not. */
export function isPublicAddress(ip: string): boolean {
  return normalizePublicAddress(ip) !== null;
}

/**
 * Wraps a host lookup with a wall-clock timeout using an unref'd timer so a hanging DNS query
 * cannot stall the probe or keep the Node event loop alive.
 */
export function createTimedHostLookup(
  baseLookup: HostLookup,
  timeoutMs: number = SYSTEM_LOOKUP_TIMEOUT_MS
): HostLookup {
  const boundedTimeoutMs = normalizeTimeoutMs(timeoutMs, SYSTEM_LOOKUP_TIMEOUT_MS);
  return hostname =>
    new Promise<string[]>((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        const err = new Error('DNS lookup timed out') as NodeJS.ErrnoException;
        err.name = 'TimeoutError';
        err.code = 'ETIMEDOUT';
        reject(err);
      }, boundedTimeoutMs);
      timer.unref?.();
      Promise.resolve()
        .then(() => baseLookup(hostname))
        .then(
          addresses => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            resolve(addresses);
          },
          error => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            reject(error);
          }
        );
    });
}

const systemLookup: HostLookup = createTimedHostLookup(async hostname => {
  const records = await dnsLookup(hostname, { all: true, verbatim: true });
  return Array.isArray(records) ? records.map(r => r.address) : [];
}, SYSTEM_LOOKUP_TIMEOUT_MS);

export type ProbeTarget = 'public' | 'blocked' | 'unresolved';
export type ResolvedProbeTarget =
  { kind: 'public'; addresses: string[] } | { kind: 'blocked' } | { kind: 'unresolved' };

/**
 * A probe URL must be http(s), carry no credentials, and name a host whose every address is public.
 * The repair job probes URLs read from the database, so a poisoned row must not reach an internal
 * host. `blocked` is a definite no; `unresolved` is a DNS failure, which says nothing about the file.
 * The addresses are returned so the connection can be pinned to them.
 */
export async function resolveProbeTarget(
  rawUrl: string,
  lookup: HostLookup = systemLookup
): Promise<ResolvedProbeTarget> {
  if (typeof rawUrl !== 'string' || rawUrl.length === 0) {
    return { kind: 'blocked' };
  }
  if (rawUrl.length > MAX_PROBE_URL_LENGTH) {
    return { kind: 'unresolved' };
  }
  if (CONTROL_CHAR_RE.test(rawUrl) || hasLoneSurrogate(rawUrl)) {
    return { kind: 'blocked' };
  }
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return { kind: 'blocked' };
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return { kind: 'blocked' };
  if (parsed.username || parsed.password) return { kind: 'blocked' };
  const host =
    parsed.hostname.startsWith('[') && parsed.hostname.endsWith(']')
      ? parsed.hostname.slice(1, -1)
      : parsed.hostname;
  if (!host) return { kind: 'blocked' };
  if (isIP(host)) {
    const publicIp = normalizePublicAddress(host);
    return publicIp ? { kind: 'public', addresses: [publicIp] } : { kind: 'blocked' };
  }
  if (typeof lookup !== 'function') return { kind: 'unresolved' };
  let addresses: unknown;
  try {
    addresses = await lookup(host);
  } catch {
    return { kind: 'unresolved' };
  }
  if (!Array.isArray(addresses) || addresses.length === 0) return { kind: 'unresolved' };
  if (addresses.length > MAX_LOOKUP_ADDRESSES) return { kind: 'unresolved' };
  const unique: string[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < addresses.length; i += 1) {
    if (!Object.prototype.hasOwnProperty.call(addresses, i)) return { kind: 'blocked' };
    const normalized = normalizePublicAddress(addresses[i]);
    if (!normalized) return { kind: 'blocked' };
    if (!seen.has(normalized)) {
      seen.add(normalized);
      unique.push(normalized);
    }
  }
  return unique.length > 0 ? { kind: 'public', addresses: unique } : { kind: 'unresolved' };
}

export async function classifyProbeTarget(
  rawUrl: string,
  lookup: HostLookup = systemLookup
): Promise<ProbeTarget> {
  return (await resolveProbeTarget(rawUrl, lookup)).kind;
}

type PinnedLookupCallback = (
  err: NodeJS.ErrnoException | null,
  address: string | { address: string; family: number }[],
  family?: number
) => void;

export interface PinnedLookupFunction {
  (hostname: string, callback: PinnedLookupCallback): void;
  (
    hostname: string,
    options: { all?: boolean; family?: number } | number | undefined,
    callback: PinnedLookupCallback
  ): void;
}

/**
 * A `lookup` for `http.request` that answers only with the addresses already checked, whatever the
 * host name. The socket therefore connects to a validated IP: a resolver that answers differently
 * the second time (DNS rebinding) is never asked.
 */
export function createPinnedLookup(addresses: readonly string[]): PinnedLookupFunction {
  if (
    !Array.isArray(addresses) ||
    addresses.length === 0 ||
    addresses.length > MAX_LOOKUP_ADDRESSES
  ) {
    throw new RangeError('createPinnedLookup requires a non-empty bounded array of IP addresses');
  }
  const entries: Array<{ address: string; family: 4 | 6 }> = [];
  const seen = new Set<string>();
  for (let i = 0; i < addresses.length; i += 1) {
    if (!Object.prototype.hasOwnProperty.call(addresses, i)) {
      throw new TypeError('createPinnedLookup received a sparse addresses array');
    }
    const parsed = parseValidIpLiteral(addresses[i]);
    if (!parsed) {
      throw new TypeError('createPinnedLookup received an invalid IP address');
    }
    if (!seen.has(parsed.address)) {
      seen.add(parsed.address);
      entries.push(parsed);
    }
  }
  if (entries.length === 0) {
    throw new RangeError('createPinnedLookup requires at least one valid IP address');
  }
  const pinnedLookup = (
    _hostname: string,
    optionsOrCallback?: { all?: boolean; family?: number } | number | PinnedLookupCallback,
    maybeCallback?: PinnedLookupCallback
  ): void => {
    const callback = typeof optionsOrCallback === 'function' ? optionsOrCallback : maybeCallback;
    if (typeof callback !== 'function') return;
    const opts =
      typeof optionsOrCallback === 'object' && optionsOrCallback !== null
        ? optionsOrCallback
        : undefined;
    if (opts && Object.prototype.hasOwnProperty.call(opts, 'all') && opts.all === true) {
      callback(
        null,
        entries.map(e => ({ ...e }))
      );
      return;
    }
    const first = entries[0]!;
    callback(null, first.address, first.family);
  };
  return pinnedLookup as PinnedLookupFunction;
}

function hasUnsafeHeaderValue(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if ((code <= 0x1f && code !== 0x09) || code === 0x7f || code > 0xff) return true;
  }
  return false;
}

function buildSafeResponseHeaders(rawHeaders: unknown): Headers {
  const responseHeaders = new Headers();
  if (!rawHeaders || typeof rawHeaders !== 'object') return responseHeaders;
  const keys = Object.keys(rawHeaders);
  const keyLimit = Math.min(keys.length, MAX_RESPONSE_HEADERS);
  const record = rawHeaders as Record<string, unknown>;
  for (let i = 0; i < keyLimit; i += 1) {
    const key = keys[i]!;
    if (!HTTP_HEADER_NAME_RE.test(key)) continue;
    let value: unknown;
    try {
      value = record[key];
    } catch {
      continue;
    }
    if (value === undefined) continue;
    if (Array.isArray(value)) {
      const valueLimit = Math.min(value.length, MAX_RESPONSE_HEADER_VALUES);
      for (let j = 0; j < valueLimit; j += 1) {
        if (!Object.prototype.hasOwnProperty.call(value, j)) continue;
        const item = value[j];
        if (typeof item !== 'string') continue;
        if (hasUnsafeHeaderValue(item)) continue;
        try {
          responseHeaders.append(key, item);
        } catch {
          // Skip malformed response header name or value.
        }
      }
      continue;
    }
    if (typeof value === 'string' || typeof value === 'number') {
      const text = String(value);
      if (hasUnsafeHeaderValue(text)) continue;
      try {
        responseHeaders.set(key, text);
      } catch {
        // Skip malformed response header name or value.
      }
    }
  }
  return responseHeaders;
}

/**
 * A fetch-shaped GET that connects only to `addresses`. The URL keeps its host name, so the Host
 * header and TLS SNI/certificate check are unchanged. It never follows a redirect: a 3xx comes back
 * as a response with that status.
 */
export function createPinnedFetch(
  addresses: readonly string[],
  requestImpl: typeof http.request = http.request
): typeof fetch {
  if (typeof requestImpl !== 'function') {
    throw new TypeError('createPinnedFetch requires a request implementation function');
  }
  const lookup = createPinnedLookup(addresses);
  return ((input: string | URL, init?: RequestInit) =>
    new Promise<Response>((resolve, reject) => {
      let settled = false;
      const settle = (fn: () => void): void => {
        if (settled) return;
        settled = true;
        fn();
      };
      const target = input instanceof URL ? input : new URL(String(input));
      if (target.protocol !== 'http:' && target.protocol !== 'https:') {
        settle(() => reject(new TypeError(`unsupported protocol ${target.protocol}`)));
        return;
      }
      const request =
        target.protocol === 'https:' && requestImpl === http.request ? https.request : requestImpl;
      const headers: Record<string, string> = {};
      new Headers(init?.headers).forEach((value, key) => {
        headers[key] = value;
      });
      const reqRef: { current: http.ClientRequest | undefined } = { current: undefined };
      const destroyRequest = (): void => {
        try {
          if (reqRef.current && typeof reqRef.current.destroy === 'function') {
            reqRef.current.destroy();
          }
        } catch {
          // Ignore teardown errors on request stream.
        }
      };
      const req = request(
        target,
        {
          method: init?.method ?? 'GET',
          headers,
          lookup: lookup as never,
          signal: init?.signal ?? undefined,
        },
        res => {
          // Attach an error listener before tearing down so post-destroy errors never crash.
          try {
            if (res && typeof res.on === 'function') res.on('error', () => {});
          } catch {
            // Ignore listener setup errors on malformed response mocks.
          }
          try {
            const status = res?.statusCode;
            if (
              typeof status !== 'number' ||
              !Number.isInteger(status) ||
              status < 200 ||
              status > 599
            ) {
              settle(() => reject(new RangeError(`invalid HTTP status code ${String(status)}`)));
              return;
            }
            const responseHeaders = buildSafeResponseHeaders(res.headers);
            const response = new Response(null, { status, headers: responseHeaders });
            settle(() => resolve(response));
          } catch (error) {
            settle(() => reject(error));
          } finally {
            // Only the status and headers matter; drop the body and the socket individually.
            try {
              if (res && typeof res.destroy === 'function') res.destroy();
            } catch {
              // Ignore teardown errors on response stream.
            }
            destroyRequest();
          }
        }
      );
      reqRef.current = req;
      if (settled) {
        destroyRequest();
        return;
      }
      if (!req || typeof req !== 'object') {
        settle(() => reject(new TypeError('request implementation returned an invalid request')));
        return;
      }
      if (typeof req.on === 'function') {
        req.on('error', err => settle(() => reject(err)));
        req.on('close', () => {
          settle(() => {
            const abortReason = init?.signal?.aborted ? init.signal.reason : undefined;
            reject(
              abortReason !== undefined ? abortReason : new Error('request closed before response')
            );
          });
        });
      }
      if (typeof req.end === 'function') {
        req.end();
      } else {
        destroyRequest();
        settle(() => reject(new TypeError('request object missing end()')));
      }
    })) as typeof fetch;
}

function cancelResponseBody(res: Response): void {
  try {
    const body = res.body;
    if (!body || typeof body.cancel !== 'function') return;
    void Promise.resolve(body.cancel()).catch(() => undefined);
  } catch {
    // Stream cancel failures must never poison a valid HTTP verdict.
  }
}

function extractRawMediaType(headerValue: string | null): string {
  if (!headerValue) return '';
  const bounded =
    headerValue.length > MAX_CONTENT_TYPE_SCAN_CHARS
      ? headerValue.slice(0, MAX_CONTENT_TYPE_SCAN_CHARS)
      : headerValue;
  const semi = bounded.indexOf(';');
  const slice = semi === -1 ? bounded : bounded.slice(0, semi);
  return slice.trim().toLowerCase();
}

function sanitizeContentTypeForReason(rawType: string): string {
  if (rawType.length === 0) return 'missing';
  const firstLine = rawType.split(/[\r\n]/, 1)[0]!;
  const bounded = firstLine.slice(0, MAX_REASON_CONTENT_TYPE_CHARS);
  if (
    !CONTROL_CHAR_RE.test(bounded) &&
    !hasLoneSurrogate(bounded) &&
    SAFE_REASON_CONTENT_TYPE_RE.test(bounded)
  ) {
    return bounded;
  }
  const stripped = firstLine
    .slice(0, MAX_REASON_CONTENT_TYPE_CHARS * 2)
    .replace(ANSI_ESCAPE_RE, '')
    .replace(/[^a-z0-9/+._-]/g, '')
    .slice(0, MAX_REASON_CONTENT_TYPE_CHARS);
  return stripped.length > 0 ? stripped : 'invalid';
}

/** Content types a CDN uses for a real picture it does not label as one: not proof of a dead file. */
const GENERIC_BINARY_TYPES: ReadonlySet<string> = new Set([
  '',
  'application/octet-stream',
  'binary/octet-stream',
  'application/x-octet-stream',
  'application/binary',
  'application/force-download',
]);

export async function probeImageUrlDetailed(
  url: string,
  options: ProbeImageOptions = {}
): Promise<ImageProbeDetail> {
  const safeOptions = isPlainObject(options) ? options : null;
  const timeoutMs = normalizeTimeoutMs(readOwnOption(safeOptions, 'timeoutMs'));
  const rawLookup = readOwnOption(safeOptions, 'lookup');
  if (rawLookup !== undefined && typeof rawLookup !== 'function') {
    return { verdict: 'unknown', reason: 'host did not resolve' };
  }
  // A URL aimed at an internal host is never fetched and is not a usable picture.
  const target = await resolveProbeTarget(url, rawLookup as HostLookup | undefined);
  if (target.kind === 'blocked') return { verdict: 'dead', reason: 'blocked address or scheme' };
  if (target.kind === 'unresolved') return { verdict: 'unknown', reason: 'host did not resolve' };

  const rawFetchImpl = readOwnOption(safeOptions, 'fetchImpl');
  const rawRequestImpl = readOwnOption(safeOptions, 'requestImpl');
  let fetchImpl: typeof fetch;
  if (rawFetchImpl !== undefined) {
    if (typeof rawFetchImpl !== 'function') {
      return { verdict: 'unknown', reason: 'request failed' };
    }
    fetchImpl = rawFetchImpl as typeof fetch;
  } else {
    if (rawRequestImpl !== undefined && typeof rawRequestImpl !== 'function') {
      return { verdict: 'unknown', reason: 'request failed' };
    }
    // The connection goes to the addresses checked above, not to a second DNS answer.
    fetchImpl = createPinnedFetch(
      target.addresses,
      rawRequestImpl as typeof http.request | undefined
    );
  }
  const treat403AsDead = readOwnOption(safeOptions, 'treat403AsDead') === true;

  try {
    // redirect: 'error': a redirecting image stays unknown, so no hop can leave the address check.
    const res = await fetchImpl(url, {
      method: 'GET',
      redirect: 'error',
      headers: { 'user-agent': PROBE_USER_AGENT, range: 'bytes=0-0' },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res || typeof res !== 'object') {
      return { verdict: 'unknown', reason: 'request failed' };
    }
    // The body is one byte at most; drop it so the socket is released.
    cancelResponseBody(res);
    const status = (res as { status?: unknown }).status;
    const headers = (res as { headers?: unknown }).headers;
    if (
      typeof status !== 'number' ||
      !Number.isInteger(status) ||
      status < 100 ||
      status > 599 ||
      !headers ||
      typeof headers !== 'object' ||
      typeof (headers as { get?: unknown }).get !== 'function'
    ) {
      return { verdict: 'unknown', reason: 'request failed' };
    }
    if (status === 404 || status === 410 || (treat403AsDead && status === 403)) {
      return { verdict: 'dead', reason: `http ${status}` };
    }
    if (status >= 200 && status < 300) {
      const rawHeader = (headers as { get: (name: string) => unknown }).get('content-type');
      if (rawHeader !== null && rawHeader !== undefined && typeof rawHeader !== 'string') {
        return { verdict: 'unknown', reason: 'request failed' };
      }
      const rawType = extractRawMediaType(rawHeader ?? null);
      if (IMAGE_MIME_RE.test(rawType)) return { verdict: 'ok' };
      if (rawType.startsWith('image/')) {
        return {
          verdict: 'unknown',
          reason: `http ${status} content-type ${sanitizeContentTypeForReason(rawType)}`,
        };
      }
      if (GENERIC_BINARY_TYPES.has(rawType)) {
        return {
          verdict: 'unknown',
          reason: `http ${status} content-type ${rawType || 'missing'}`,
        };
      }
      return {
        verdict: 'dead',
        reason: `http ${status} content-type ${sanitizeContentTypeForReason(rawType)}`,
      };
    }
    return { verdict: 'unknown', reason: `http ${status}` };
  } catch (error) {
    return { verdict: 'unknown', reason: failureReason(error) };
  }
}

/** A system error code such as ECONNRESET or CERT_HAS_EXPIRED; anything else is not echoed. */
const ERROR_CODE_RE = /^[A-Za-z][A-Za-z0-9_]{1,39}$/;

function ownErrorField(error: unknown, field: 'name' | 'code'): string | undefined {
  if (typeof error !== 'object' || error === null) return undefined;
  try {
    if (Object.prototype.hasOwnProperty.call(error, field)) {
      const value = (error as Record<string, unknown>)[field];
      return typeof value === 'string' ? value : undefined;
    }
    if (field === 'name' && DOM_EXCEPTION_NAME_GETTER && error instanceof DOMException) {
      const value = DOM_EXCEPTION_NAME_GETTER.call(error);
      return typeof value === 'string' ? value : undefined;
    }
    return undefined;
  } catch {
    return undefined;
  }
}

function ownErrorCause(error: unknown): unknown {
  if (typeof error !== 'object' || error === null) return undefined;
  try {
    if (!Object.prototype.hasOwnProperty.call(error, 'cause')) return undefined;
    return (error as { cause?: unknown }).cause;
  } catch {
    return undefined;
  }
}

/**
 * Why a probe request threw: `timeout` when the `AbortSignal.timeout` fired (a likely geofence),
 * else `request failed (<code>)` with the error's own or its cause's code, never the URL or the
 * message. The verdict stays `unknown`; only the text is more specific (DOS/Rate#3599).
 */
export function failureReason(error: unknown): string {
  const cause = ownErrorCause(error);
  for (const e of [error, cause]) {
    const name = ownErrorField(e, 'name');
    if (
      name === 'TimeoutError' ||
      name === 'AbortError' ||
      ownErrorField(e, 'code') === 'ABORT_ERR'
    ) {
      return 'timeout';
    }
  }
  for (const e of [error, cause]) {
    const code = ownErrorField(e, 'code');
    if (code !== undefined && ERROR_CODE_RE.test(code)) return `request failed (${code})`;
  }
  return 'request failed';
}

export async function probeImageUrl(
  url: string,
  options: ProbeImageOptions = {}
): Promise<ImageProbeVerdict> {
  return (await probeImageUrlDetailed(url, options)).verdict;
}

const PROBE_CONCURRENCY = 6;
/** Most URLs one list sends to the CDN; the rest are kept unprobed. A master holds at most 50. */
const MAX_PROBED_IMAGES = 100;
/** The most pictures a master takes from other listings (EntityMatcher's MAX_ENTITY_IMAGES). */
const MAX_MASTER_IMAGES = 50;
const MAX_INPUT_URL_SLOTS = 2000;
const MAX_COLLECTED_URLS = 1000;
const MAX_LISTING_BUCKETS = 500;
const MAX_URLS_PER_LISTING_BUCKET = 200;

function collectDenseStringUrls(raw: unknown, maxSlots: number = MAX_INPUT_URL_SLOTS): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  const limit = Math.min(raw.length, maxSlots);
  for (let i = 0; i < limit && out.length < MAX_COLLECTED_URLS; i += 1) {
    if (!Object.prototype.hasOwnProperty.call(raw, i)) continue;
    const item = raw[i];
    if (typeof item === 'string' && item.length > 0) out.push(item);
  }
  return out;
}

function deduplicateUrls(urls: readonly string[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < urls.length && out.length < MAX_COLLECTED_URLS; i += 1) {
    const url = urls[i]!;
    if (!seen.has(url)) {
      seen.add(url);
      out.push(url);
    }
  }
  return out;
}

function collectListingCandidateUrls(
  listingImages: unknown,
  exclude: ReadonlySet<string>
): string[] {
  if (!Array.isArray(listingImages)) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  const bucketLimit = Math.min(listingImages.length, MAX_LISTING_BUCKETS);
  for (let i = 0; i < bucketLimit && out.length < MAX_COLLECTED_URLS; i += 1) {
    if (!Object.prototype.hasOwnProperty.call(listingImages, i)) continue;
    const bucket = listingImages[i];
    if (!Array.isArray(bucket)) continue;
    const itemLimit = Math.min(bucket.length, MAX_URLS_PER_LISTING_BUCKET);
    for (let j = 0; j < itemLimit && out.length < MAX_COLLECTED_URLS; j += 1) {
      if (!Object.prototype.hasOwnProperty.call(bucket, j)) continue;
      const item = bucket[j];
      if (typeof item !== 'string' || item.length === 0) continue;
      if (exclude.has(item) || seen.has(item)) continue;
      seen.add(item);
      out.push(item);
    }
  }
  return out;
}

function normalizeProbeAnswer(answer: unknown): ImageProbeDetail {
  if (answer === 'ok' || answer === 'dead' || answer === 'unknown') {
    return { verdict: answer };
  }
  if (!isPlainObject(answer)) return { verdict: 'unknown' };
  const verdict = readOwnOption(answer, 'verdict');
  if (verdict !== 'ok' && verdict !== 'dead' && verdict !== 'unknown') {
    return { verdict: 'unknown' };
  }
  const reason = readOwnOption(answer, 'reason');
  if (typeof reason === 'string' && reason.length > 0) {
    return { verdict, reason };
  }
  return { verdict };
}

export interface DeadImage {
  url: string;
  reason: string;
}

export interface WorkingImages {
  /** Every URL not proven dead, in order and deduplicated: the probed ones and the unprobed ones. */
  images: string[];
  /** The URLs the CDN proved dead. */
  dead: string[];
  deadDetails: DeadImage[];
  /** How many of `images` were not probed (beyond the probe cap) and are kept as they are. */
  unprobed: number;
}

/**
 * The URLs a CDN has not reported dead, in their order, deduplicated, and the ones it has. Only a
 * URL proven dead is removed; one beyond the probe cap is kept without being probed.
 */
export async function selectWorkingImages(
  urls: readonly string[],
  probe: ImageProbe
): Promise<WorkingImages> {
  const all = deduplicateUrls(collectDenseStringUrls(urls));
  const probed = all.slice(0, MAX_PROBED_IMAGES);
  const verdicts = new Map<string, ImageProbeDetail>();
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < probed.length) {
      const url = probed[next++]!;
      let detail: ImageProbeDetail = { verdict: 'unknown' };
      if (typeof probe === 'function') {
        try {
          const answer = await probe(url);
          detail = normalizeProbeAnswer(answer);
        } catch {
          detail = { verdict: 'unknown' };
        }
      }
      verdicts.set(url, detail);
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(PROBE_CONCURRENCY, probed.length) }, () => worker())
  );
  const deadUrls = probed.filter(u => verdicts.get(u)?.verdict === 'dead');
  return {
    images: all.filter(u => verdicts.get(u)?.verdict !== 'dead'),
    dead: deadUrls,
    deadDetails: deadUrls.map(url => ({ url, reason: verdicts.get(url)?.reason ?? 'dead' })),
    unprobed: all.length - probed.length,
  };
}

export interface MasterImageState {
  images: readonly string[];
  thumbnail: string | null;
}

export interface MasterImagePlan {
  /** keep: nothing dead; replace: write `images` and `thumbnail`; none: no working image anywhere. */
  action: 'keep' | 'replace' | 'none';
  images: string[];
  thumbnail: string | null;
  dead: string[];
  /** The dead URLs with the reason the CDN gave, for the dry run. */
  deadDetails: DeadImage[];
  /** How many pictures stay: the working ones of the master's own gallery (or the listings'). */
  kept: number;
  /** How many of the kept pictures were not probed (beyond the probe cap). */
  unprobed: number;
  /** Whether the new pictures come from another listing rather than the master's own gallery. */
  fromListing: boolean;
}

/**
 * A master keeps the working images of its own gallery. With none left it takes the first working
 * images of its other listings, in the order given.
 */
export async function planMasterImages(
  master: MasterImageState,
  listingImages: readonly (readonly string[])[],
  probe: ImageProbe
): Promise<MasterImagePlan> {
  const safeMaster = isPlainObject(master) ? master : null;
  const rawThumb = readOwnOption(safeMaster, 'thumbnail');
  const safeThumbnail = typeof rawThumb === 'string' && rawThumb.length > 0 ? rawThumb : null;
  const safeImages = collectDenseStringUrls(readOwnOption(safeMaster, 'images'));

  const own = [...(safeThumbnail ? [safeThumbnail] : []), ...safeImages];
  const ownResult = await selectWorkingImages(own, probe);
  if (ownResult.dead.length === 0 && ownResult.images.length > 0) {
    return {
      action: 'keep',
      images: [...safeImages],
      thumbnail: safeThumbnail,
      dead: [],
      deadDetails: [],
      kept: ownResult.images.length,
      unprobed: ownResult.unprobed,
      fromListing: false,
    };
  }
  if (ownResult.images.length > 0) {
    // The master's own gallery is never cut: only a URL proven dead leaves it.
    const images = ownResult.images;
    return {
      action: 'replace',
      images,
      thumbnail: images[0]!,
      dead: ownResult.dead,
      deadDetails: ownResult.deadDetails,
      kept: images.length,
      unprobed: ownResult.unprobed,
      fromListing: false,
    };
  }
  const deadOwn = new Set(ownResult.dead);
  const fromListings = await selectWorkingImages(
    collectListingCandidateUrls(listingImages, deadOwn),
    probe
  );
  const dead = [...ownResult.dead, ...fromListings.dead];
  const deadDetails = [...ownResult.deadDetails, ...fromListings.deadDetails];
  if (fromListings.images.length === 0) {
    return {
      action: 'none',
      images: [],
      thumbnail: null,
      dead,
      deadDetails,
      kept: 0,
      unprobed: 0,
      fromListing: false,
    };
  }
  const images = fromListings.images.slice(0, MAX_MASTER_IMAGES);
  return {
    action: 'replace',
    images,
    thumbnail: images[0]!,
    dead,
    deadDetails,
    kept: images.length,
    unprobed: fromListings.unprobed,
    fromListing: true,
  };
}
