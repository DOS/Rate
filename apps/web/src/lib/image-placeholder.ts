/**
 * What a card or page shows when an entity has no usable image (DOS/Rate#2198, #2197).
 *
 * Most non-retail categories have no picture for any entry, and a store CDN can drop a
 * product image (the original answers 404 while the stored URL stays). Pure and client-safe:
 * which neutral tile to draw, and which stored image to try next. No text: a card must not
 * advertise missing data.
 */

export type ImagePlaceholderKind =
  | 'phone'
  | 'tablet'
  | 'laptop'
  | 'watch'
  | 'earbuds'
  | 'tv'
  | 'monitor'
  | 'camera'
  | 'air-conditioner'
  | 'air-purifier'
  | 'appliance'
  | 'cafe'
  | 'restaurant'
  | 'hotel'
  | 'homestay'
  | 'clinic'
  | 'spa'
  | 'gym'
  | 'education'
  | 'bank'
  | 'credit-card'
  | 'telecom'
  | 'hosting'
  | 'real-estate'
  | 'chain'
  | 'supplement'
  | 'cosmetics'
  | 'baby'
  | 'place'
  | 'organization'
  | 'service'
  | 'generic';

const KIND_BY_CATEGORY: Readonly<Record<string, ImagePlaceholderKind>> = {
  smartphones: 'phone',
  tablets: 'tablet',
  laptops: 'laptop',
  smartwatches: 'watch',
  earbuds: 'earbuds',
  tvs: 'tv',
  monitors: 'monitor',
  cameras: 'camera',
  'air-conditioners': 'air-conditioner',
  'air-purifiers': 'air-purifier',
  refrigerators: 'appliance',
  'washing-machines': 'appliance',
  supplements: 'supplement',
  cosmetics: 'cosmetics',
  'mother-baby': 'baby',
  cafes: 'cafe',
  restaurants: 'restaurant',
  hotels: 'hotel',
  homestays: 'homestay',
  'dental-clinics': 'clinic',
  'gyms-fitness': 'gym',
  'spas-aesthetics': 'spa',
  'english-centers': 'education',
  'bank-savings': 'bank',
  banks: 'bank',
  'bank-branches': 'bank',
  'credit-cards': 'credit-card',
  'internet-telecom': 'telecom',
  'telecom-providers': 'telecom',
  'vps-hosting': 'hosting',
  'hosting-providers': 'hosting',
  'real-estate-projects': 'real-estate',
  'real-estate-developers': 'real-estate',
  'real-estate-contractors': 'real-estate',
  'property-management': 'real-estate',
  chains: 'chain',
  'hospitals-clinics': 'clinic',
  schools: 'education',
};

const KIND_BY_ENTITY_TYPE: Readonly<Record<string, ImagePlaceholderKind>> = {
  place: 'place',
  organization: 'organization',
  service: 'service',
};

/** The category slug of a slug, a catalogue path ("/cafes", "/cafes/slug") or a URL path. */
export function categoryKeyOf(value: string | null | undefined): string {
  if (typeof value !== 'string') return '';
  const segment = value.trim().replace(/^\/+/, '').split(/[/?#]/)[0] ?? '';
  return segment.toLowerCase();
}

/**
 * The placeholder kind for a category (slug or catalogue path), falling back to the entity
 * type, then to a generic tile.
 */
export function imagePlaceholderKind(
  category: string | null | undefined,
  entityType?: string | null
): ImagePlaceholderKind {
  const byCategory = Object.hasOwn(KIND_BY_CATEGORY, categoryKeyOf(category))
    ? KIND_BY_CATEGORY[categoryKeyOf(category)]
    : undefined;
  if (byCategory) return byCategory;
  const type =
    typeof entityType === 'string' ? entityType.trim().toLowerCase() : '';
  return Object.hasOwn(KIND_BY_ENTITY_TYPE, type)
    ? KIND_BY_ENTITY_TYPE[type]!
    : 'generic';
}

/**
 * The stored images to try for one entity, best first and without repeats: the thumbnail,
 * then the rest of its `images`. A store CDN can drop one image and keep another.
 */
export function imageCandidates(
  thumbnail: string | null | undefined,
  images: readonly unknown[] | null | undefined
): string[] {
  const out: string[] = [];
  const consider = (value: unknown) => {
    if (typeof value !== 'string') return;
    const url = value.trim();
    if (!/^https?:\/\/\S+$/i.test(url) && !/^\/\S+$/.test(url)) return;
    if (!out.includes(url)) out.push(url);
  };
  consider(thumbnail);
  for (const image of Array.isArray(images) ? images : []) consider(image);
  return out;
}

/** The first candidate that has not failed to load, or null when every one has. */
export function nextUnfailedImage(
  candidates: readonly string[],
  failed: readonly string[]
): string | null {
  return candidates.find((url) => !failed.includes(url)) ?? null;
}
