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
export type ImageProbeVerdict = 'ok' | 'dead' | 'unknown';
export type ImageProbe = (url: string) => Promise<ImageProbeVerdict>;

export interface ProbeImageOptions {
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

const PROBE_USER_AGENT = 'Mozilla/5.0 (compatible; RateImageProbe/1.0; +https://rate.vn)';

export async function probeImageUrl(
  url: string,
  options: ProbeImageOptions = {}
): Promise<ImageProbeVerdict> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? 8000;
  try {
    const res = await fetchImpl(url, {
      method: 'GET',
      redirect: 'follow',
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
