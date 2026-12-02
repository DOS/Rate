import {
  BsBank,
  BsBasket,
  BsBook,
  BsBoxSeam,
  BsBuilding,
  BsBuildings,
  BsCamera,
  BsCapsule,
  BsCreditCard2Front,
  BsCupHot,
  BsDiagram3,
  BsDisplay,
  BsEarbuds,
  BsEmojiSmile,
  BsFlower1,
  BsHddRack,
  BsHeartPulse,
  BsHouseDoor,
  BsLaptop,
  BsPersonArmsUp,
  BsPhone,
  BsRouter,
  BsShop,
  BsSmartwatch,
  BsSnow,
  BsTablet,
  BsTv,
  BsWind,
} from 'react-icons/bs';
import type { IconType } from 'react-icons';
import {
  imagePlaceholderKind,
  type ImagePlaceholderKind,
} from '@/lib/image-placeholder';

const ICON_BY_KIND: Readonly<Record<ImagePlaceholderKind, IconType>> = {
  phone: BsPhone,
  tablet: BsTablet,
  laptop: BsLaptop,
  watch: BsSmartwatch,
  earbuds: BsEarbuds,
  tv: BsTv,
  monitor: BsDisplay,
  camera: BsCamera,
  'air-conditioner': BsSnow,
  'air-purifier': BsWind,
  appliance: BsBoxSeam,
  cafe: BsCupHot,
  restaurant: BsShop,
  hotel: BsBuilding,
  homestay: BsHouseDoor,
  clinic: BsHeartPulse,
  spa: BsFlower1,
  gym: BsPersonArmsUp,
  education: BsBook,
  bank: BsBank,
  'credit-card': BsCreditCard2Front,
  telecom: BsRouter,
  hosting: BsHddRack,
  'real-estate': BsBuildings,
  chain: BsDiagram3,
  supplement: BsCapsule,
  cosmetics: BsFlower1,
  baby: BsEmojiSmile,
  place: BsShop,
  organization: BsBuildings,
  service: BsBasket,
  generic: BsBoxSeam,
};

export interface ImagePlaceholderProps {
  /** Category slug or catalogue path ("/cafes"). */
  readonly category?: string | null;
  readonly entityType?: string | null;
  /**
   * `lg` for the product page's media box; `fill` takes the whole box it sits in (a small
   * thumbnail tile that already has its own border and background).
   */
  readonly size?: 'md' | 'lg' | 'fill';
}

/**
 * A neutral tile with the category's icon, for an entity with no usable image. Decorative
 * (the entity's name is next to it) and wordless: it must not advertise missing data
 * (DOS/Rate#2198).
 */
export default function ImagePlaceholder({
  category,
  entityType,
  size = 'md',
}: ImagePlaceholderProps) {
  const kind = imagePlaceholderKind(category, entityType);
  const Icon = ICON_BY_KIND[kind];
  return (
    <span
      className={`rate-image-placeholder rate-image-placeholder-${size}`}
      data-kind={kind}
      aria-hidden="true"
    >
      <Icon className="rate-image-placeholder-icon" aria-hidden="true" />
    </span>
  );
}
