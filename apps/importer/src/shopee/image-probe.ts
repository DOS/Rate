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

function ipv4Parts(ip: string): number[] | null {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  const nums = parts.map(p => (/^\d{1,3}$/.test(p) ? Number(p) : NaN));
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
  if (a === 192 && b === 168) return false;
  if (a === 198 && (b === 18 || b === 19)) return false;
  if (a === 198 && b === 51 && c === 100) return false;
  if (a === 203 && b === 0 && c === 113) return false;
  return a < 224; // multicast, reserved and broadcast
}

/** Expands an IPv6 literal into its eight 16-bit groups, or null when it is not one. */
function ipv6Groups(ip: string): number[] | null {
  let text = ip.split('%')[0]!.toLowerCase();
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
  // NAT64 64:ff9b::/96 embeds an IPv4 address
  if (g[0] === 0x64 && g[1] === 0xff9b && g.slice(2, 6).every(x => x === 0)) {
    return isPublicIpv4(embeddedV4(g[6]!, g[7]!));
  }
  if (g[0] === 0x2002) return isPublicIpv4(embeddedV4(g[1]!, g[2]!)); // 6to4
  if ((g[0]! & 0xfe00) === 0xfc00) return false; // unique local, incl. fd00:ec2::254 metadata
  if ((g[0]! & 0xffc0) === 0xfe80) return false; // link-local
  if ((g[0]! & 0xffc0) === 0xfec0) return false; // site-local
  if ((g[0]! & 0xff00) === 0xff00) return false; // multicast
  if (g[0] === 0x2001 && g[1] === 0x0db8) return false; // documentation
  return true;
}

/** True only for a globally routable address; loopback, private, link-local and metadata are not. */
export function isPublicAddress(ip: string): boolean {
  const bare = ip.replace(/^\[|\]$/g, '');
  const kind = isIP(bare);
  if (kind === 4) return isPublicIpv4(bare);
  if (kind === 6) return isPublicIpv6(bare);
  return false;
}

const systemLookup: HostLookup = async hostname =>
  (await dnsLookup(hostname, { all: true, verbatim: true })).map(r => r.address);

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
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return { kind: 'blocked' };
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return { kind: 'blocked' };
  if (parsed.username || parsed.password) return { kind: 'blocked' };
  const host = parsed.hostname.replace(/^\[|\]$/g, '');
  if (isIP(host)) {
    return isPublicAddress(host) ? { kind: 'public', addresses: [host] } : { kind: 'blocked' };
  }
  let addresses: string[];
  try {
    addresses = await lookup(host);
  } catch {
    return { kind: 'unresolved' };
  }
  if (addresses.length === 0) return { kind: 'unresolved' };
  return addresses.every(isPublicAddress)
    ? { kind: 'public', addresses: [...new Set(addresses)] }
    : { kind: 'blocked' };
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

/**
 * A `lookup` for `http.request` that answers only with the addresses already checked, whatever the
 * host name. The socket therefore connects to a validated IP: a resolver that answers differently
 * the second time (DNS rebinding) is never asked.
 */
export function createPinnedLookup(addresses: readonly string[]) {
  const entries = addresses.map(address => ({ address, family: isIP(address) === 6 ? 6 : 4 }));
  return (
    _hostname: string,
    options: { all?: boolean } | undefined,
    callback: PinnedLookupCallback
  ) => {
    if (options?.all) {
      callback(
        null,
        entries.map(e => ({ ...e }))
      );
      return;
    }
    const first = entries[0]!;
    callback(null, first.address, first.family);
  };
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
  const lookup = createPinnedLookup(addresses);
  return ((input: string | URL, init?: RequestInit) =>
    new Promise<Response>((resolve, reject) => {
      let settled = false;
      const settle = (fn: () => void): void => {
        if (settled) return;
        settled = true;
        fn();
      };
      const target = new URL(String(input));
      const request =
        target.protocol === 'https:' && requestImpl === http.request ? https.request : requestImpl;
      const headers: Record<string, string> = {};
      new Headers(init?.headers).forEach((value, key) => {
        headers[key] = value;
      });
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
          if (typeof res.on === 'function') res.on('error', () => {});
          try {
            const status = res.statusCode;
            if (
              typeof status !== 'number' ||
              !Number.isInteger(status) ||
              status < 200 ||
              status > 599
            ) {
              settle(() => reject(new RangeError(`invalid HTTP status code ${String(status)}`)));
              return;
            }
            const responseHeaders = new Headers();
            for (const [key, value] of Object.entries(res.headers)) {
              if (value !== undefined) responseHeaders.set(key, String(value));
            }
            const response = new Response(null, { status, headers: responseHeaders });
            settle(() => resolve(response));
          } catch (error) {
            settle(() => reject(error));
          } finally {
            // Only the status and headers matter; drop the body and the socket.
            res.destroy();
            if (typeof req.destroy === 'function') req.destroy();
          }
        }
      );
      req.on('error', err => settle(() => reject(err)));
      req.end();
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
  const timeoutMs = options.timeoutMs ?? 8000;
  // A URL aimed at an internal host is never fetched and is not a usable picture.
  const target = await resolveProbeTarget(url, options.lookup);
  if (target.kind === 'blocked') return { verdict: 'dead', reason: 'blocked address or scheme' };
  if (target.kind === 'unresolved') return { verdict: 'unknown', reason: 'host did not resolve' };
  // The connection goes to the addresses checked above, not to a second DNS answer.
  const fetchImpl = options.fetchImpl ?? createPinnedFetch(target.addresses, options.requestImpl);
  try {
    // redirect: 'error': a redirecting image stays unknown, so no hop can leave the address check.
    const res = await fetchImpl(url, {
      method: 'GET',
      redirect: 'error',
      headers: { 'user-agent': PROBE_USER_AGENT, range: 'bytes=0-0' },
      signal: AbortSignal.timeout(timeoutMs),
    });
    // The body is one byte at most; drop it so the socket is released.
    cancelResponseBody(res);
    const treat403AsDead =
      Object.prototype.hasOwnProperty.call(options, 'treat403AsDead') &&
      options.treat403AsDead === true;
    if (res.status === 404 || res.status === 410 || (treat403AsDead && res.status === 403)) {
      return { verdict: 'dead', reason: `http ${res.status}` };
    }
    if (res.status >= 200 && res.status < 300) {
      const type = (res.headers.get('content-type') ?? '').split(';')[0]!.trim().toLowerCase();
      if (type.startsWith('image/')) return { verdict: 'ok' };
      if (GENERIC_BINARY_TYPES.has(type)) {
        return {
          verdict: 'unknown',
          reason: `http ${res.status} content-type ${type || 'missing'}`,
        };
      }
      return { verdict: 'dead', reason: `http ${res.status} content-type ${type}` };
    }
    return { verdict: 'unknown', reason: `http ${res.status}` };
  } catch (error) {
    return { verdict: 'unknown', reason: failureReason(error) };
  }
}

/** A system error code such as ECONNRESET or CERT_HAS_EXPIRED; anything else is not echoed. */
const ERROR_CODE_RE = /^[A-Za-z][A-Za-z0-9_]{1,39}$/;

function errorField(error: unknown, field: 'name' | 'code'): string | undefined {
  try {
    const value = (error as Record<string, unknown> | null)?.[field];
    return typeof value === 'string' ? value : undefined;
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
  let cause: unknown;
  try {
    cause = (error as { cause?: unknown } | null)?.cause;
  } catch {
    cause = undefined;
  }
  for (const e of [error, cause]) {
    const name = errorField(e, 'name');
    if (name === 'TimeoutError' || name === 'AbortError' || errorField(e, 'code') === 'ABORT_ERR') {
      return 'timeout';
    }
  }
  for (const e of [error, cause]) {
    const code = errorField(e, 'code');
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
  const all = [...new Set(urls)];
  const probed = all.slice(0, MAX_PROBED_IMAGES);
  const verdicts = new Map<string, ImageProbeDetail>();
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < probed.length) {
      const url = probed[next++]!;
      const answer = await probe(url);
      verdicts.set(url, typeof answer === 'string' ? { verdict: answer } : answer);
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
  const own = [...(master.thumbnail ? [master.thumbnail] : []), ...master.images];
  const ownResult = await selectWorkingImages(own, probe);
  if (ownResult.dead.length === 0 && ownResult.images.length > 0) {
    return {
      action: 'keep',
      images: [...master.images],
      thumbnail: master.thumbnail,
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
    listingImages.flat().filter(u => !deadOwn.has(u)),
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
