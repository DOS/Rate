import type { ImagePlaceholderKind } from './image-placeholder';

/**
 * The icon each placeholder kind draws, by its name in `public/img/placeholders.svg`
 * (Bootstrap Icons, 16x16, one `<symbol id="rate-ph-NAME">` each). The tile used to inline
 * its icon's path data in every card, in the markup and again in the RSC payload: about
 * 700 bytes a card twice over on a 100 card catalogue (DOS/Rate#2204). A test keeps the file
 * and these names in step.
 */
export const PLACEHOLDER_ICON_BY_KIND = {
  phone: 'phone',
  tablet: 'tablet',
  laptop: 'laptop',
  watch: 'smartwatch',
  earbuds: 'earbuds',
  tv: 'tv',
  monitor: 'display',
  camera: 'camera',
  'air-conditioner': 'snow',
  'air-purifier': 'wind',
  appliance: 'boxSeam',
  cafe: 'cupHot',
  restaurant: 'shop',
  hotel: 'building',
  homestay: 'houseDoor',
  clinic: 'heartPulse',
  spa: 'flower1',
  gym: 'personArmsUp',
  education: 'book',
  bank: 'bank',
  'credit-card': 'creditCard2Front',
  telecom: 'router',
  hosting: 'hddRack',
  'real-estate': 'buildings',
  chain: 'diagram3',
  supplement: 'capsule',
  cosmetics: 'flower1',
  baby: 'emojiSmile',
  place: 'shop',
  organization: 'buildings',
  service: 'basket',
  generic: 'boxSeam',
} as const satisfies Record<ImagePlaceholderKind, string>;

export type PlaceholderIconName =
  (typeof PLACEHOLDER_ICON_BY_KIND)[ImagePlaceholderKind];

/** Bump when a symbol in the file changes: the file is cached for a day. */
export const PLACEHOLDER_SPRITE_URL = '/img/placeholders.svg?v=1';

export const placeholderIconHref = (name: PlaceholderIconName) =>
  `${PLACEHOLDER_SPRITE_URL}#rate-ph-${name}`;
