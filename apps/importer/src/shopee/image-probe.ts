/**
 * Image URLs that stopped working (DOS/Rate#2868).
 *
 * A listing's image is a hotlink to a marketplace CDN. When the CDN drops the file the URL
 * returns 404, and a master that took it as its `thumbnail` shows a broken picture. The probe
 * asks the CDN for one byte of the file; only a definite answer counts as dead:
 *
 * - 2xx with an `image/*` type: ok;
 * - 404 or 410, or a 2xx page that is not an image: dead;
 * - anything else (403 from hotlink protection, 429, 5xx, a timeout, a network error): unknown.
 *   An unknown URL stays: a CDN that throttles the importer must not empty a master's gallery.
 */
import { lookup as dnsLookup } from 'node:dns/promises';
import { isIP } from 'node:net';

export type ImageProbeVerdict = 'ok' | 'dead' | 'unknown';
export type ImageProbe = (url: string) => Promise<ImageProbeVerdict>;

export type HostLookup = (hostname: string) => Promise<string[]>;

export interface ProbeImageOptions {
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  /** Resolves a host name to its addresses; defaults to the system resolver. */
  lookup?: HostLookup;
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

/**
 * A probe URL must be http(s), carry no credentials, and name a host whose every address is public.
 * The repair job probes URLs read from the database, so a poisoned row must not reach an internal
 * host. `blocked` is a definite no; `unresolved` is a DNS failure, which says nothing about the file.
 */
export async function classifyProbeTarget(
  rawUrl: string,
  lookup: HostLookup = systemLookup
): Promise<ProbeTarget> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return 'blocked';
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return 'blocked';
  if (parsed.username || parsed.password) return 'blocked';
  const host = parsed.hostname.replace(/^\[|\]$/g, '');
  if (isIP(host)) return isPublicAddress(host) ? 'public' : 'blocked';
  let addresses: string[];
  try {
    addresses = await lookup(host);
  } catch {
    return 'unresolved';
  }
  if (addresses.length === 0) return 'unresolved';
  return addresses.every(isPublicAddress) ? 'public' : 'blocked';
}

export async function probeImageUrl(
  url: string,
  options: ProbeImageOptions = {}
): Promise<ImageProbeVerdict> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? 8000;
  // A URL aimed at an internal host is never fetched and is not a usable picture.
  const target = await classifyProbeTarget(url, options.lookup);
  if (target === 'blocked') return 'dead';
  if (target === 'unresolved') return 'unknown';
  try {
    // redirect: 'error': a redirecting image throws and stays unknown, so no hop can leave the
    // address check above.
    const res = await fetchImpl(url, {
      method: 'GET',
      redirect: 'error',
      headers: { 'user-agent': PROBE_USER_AGENT, range: 'bytes=0-0' },
      signal: AbortSignal.timeout(timeoutMs),
    });
    // The body is one byte at most; drop it so the socket is released.
    void res.body?.cancel().catch(() => undefined);
    if (res.status === 404 || res.status === 410) return 'dead';
    if (res.status >= 200 && res.status < 300) {
      const type = res.headers.get('content-type') ?? '';
      return type.toLowerCase().startsWith('image/') ? 'ok' : 'dead';
    }
    return 'unknown';
  } catch {
    return 'unknown';
  }
}

const PROBE_CONCURRENCY = 6;
const MAX_PROBED_IMAGES = 24;

/** The URLs a CDN has not reported dead, in their order, deduplicated, and the ones it has. */
export async function selectWorkingImages(
  urls: readonly string[],
  probe: ImageProbe
): Promise<{ images: string[]; dead: string[] }> {
  const unique = [...new Set(urls)].slice(0, MAX_PROBED_IMAGES);
  const verdicts = new Map<string, ImageProbeVerdict>();
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < unique.length) {
      const url = unique[next++]!;
      verdicts.set(url, await probe(url));
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(PROBE_CONCURRENCY, unique.length) }, () => worker())
  );
  return {
    images: unique.filter(u => verdicts.get(u) !== 'dead'),
    dead: unique.filter(u => verdicts.get(u) === 'dead'),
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
      fromListing: false,
    };
  }
  if (ownResult.images.length > 0) {
    const images = ownResult.images;
    return {
      action: 'replace',
      images,
      thumbnail: images[0]!,
      dead: ownResult.dead,
      fromListing: false,
    };
  }
  const deadOwn = new Set(ownResult.dead);
  const fromListings = await selectWorkingImages(
    listingImages.flat().filter(u => !deadOwn.has(u)),
    probe
  );
  const dead = [...ownResult.dead, ...fromListings.dead];
  if (fromListings.images.length === 0) {
    return { action: 'none', images: [], thumbnail: null, dead, fromListing: false };
  }
  return {
    action: 'replace',
    images: fromListings.images,
    thumbnail: fromListings.images[0]!,
    dead,
    fromListing: true,
  };
}
