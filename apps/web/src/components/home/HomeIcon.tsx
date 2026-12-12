'use client';

import {
  BsArrowLeftRight,
  BsArrowRight,
  BsBank,
  BsBatteryHalf,
  BsBoxSeam,
  BsBuilding,
  BsBuildings,
  BsCamera,
  BsCapsule,
  BsCheckCircleFill,
  BsClipboardCheck,
  BsCpu,
  BsCreditCard2Front,
  BsCupHot,
  BsDisplay,
  BsDroplet,
  BsExclamationTriangle,
  BsForkKnife,
  BsGraphDownArrow,
  BsHammer,
  BsHeadphones,
  BsHeartPulse,
  BsHospital,
  BsHouseHeart,
  BsLaptop,
  BsMortarboard,
  BsPersonArmsUp,
  BsPhone,
  BsServer,
  BsShieldCheck,
  BsShieldExclamation,
  BsShop,
  BsSmartwatch,
  BsSnow,
  BsStarFill,
  BsStars,
  BsTabletLandscape,
  BsTrophy,
  BsTv,
  BsWifi,
  BsWind,
} from 'react-icons/bs';
import { SpriteIcon } from '@/components/elementary/IconSprite';

export type HomeIconName =
  | 'arrowLeftRight'
  | 'arrowRight'
  | 'batteryHalf'
  | 'checkCircleFill'
  | 'cpu'
  | 'display'
  | 'exclamationTriangle'
  | 'graphDownArrow'
  | 'graphUpArrow'
  | 'phone'
  | 'shieldCheck'
  | 'shieldExclamation'
  | 'shop'
  | 'starFill'
  | 'trophy'
  | 'tv';

/**
 * Renders homepage decorative icons on the client boundary so Next.js does not
 * duplicate inline SVG path trees in the RSC flight payload (DOS/Rate#3742).
 * Most of these react-icons are already bundled on `/` via HeroSearchInspector.
 */
export function HomeIcon({
  name,
  className,
}: {
  readonly name: HomeIconName;
  readonly className?: string;
}) {
  const props = { 'aria-hidden': true as const, className };
  switch (name) {
    case 'arrowLeftRight':
      return <BsArrowLeftRight {...props} />;
    case 'arrowRight':
      return <BsArrowRight {...props} />;
    case 'batteryHalf':
      return <BsBatteryHalf {...props} />;
    case 'checkCircleFill':
      return <BsCheckCircleFill {...props} />;
    case 'cpu':
      return <BsCpu {...props} />;
    case 'display':
      return <BsDisplay {...props} />;
    case 'exclamationTriangle':
      return <BsExclamationTriangle {...props} />;
    case 'graphDownArrow':
      return <BsGraphDownArrow {...props} />;
    case 'graphUpArrow':
      return <SpriteIcon name="graphUpArrow" {...props} />;
    case 'phone':
      return <BsPhone {...props} />;
    case 'shieldCheck':
      return <BsShieldCheck {...props} />;
    case 'shieldExclamation':
      return <BsShieldExclamation {...props} />;
    case 'shop':
      return <BsShop {...props} />;
    case 'starFill':
      return <BsStarFill {...props} />;
    case 'trophy':
      return <BsTrophy {...props} />;
    case 'tv':
      return <BsTv {...props} />;
  }
}

/**
 * Shared category icon renderer for the homepage directory and hero search
 * fallback thumbnails so the 34-category switch stays in one client module.
 */
export function HomeCategoryIcon({
  slug,
  className,
}: {
  readonly slug: string;
  readonly className?: string;
}) {
  const props = { 'aria-hidden': true as const, className };
  switch (slug) {
    case 'smartphones':
      return <BsPhone {...props} />;
    case 'laptops':
      return <BsLaptop {...props} />;
    case 'tablets':
      return <BsTabletLandscape {...props} />;
    case 'smartwatches':
      return <BsSmartwatch {...props} />;
    case 'earbuds':
      return <BsHeadphones {...props} />;
    case 'tvs':
      return <BsTv {...props} />;
    case 'air-conditioners':
      return <BsSnow {...props} />;
    case 'refrigerators':
      return <BsBoxSeam {...props} />;
    case 'washing-machines':
      return <BsDroplet {...props} />;
    case 'air-purifiers':
      return <BsWind {...props} />;
    case 'bank-savings':
    case 'banks':
    case 'bank-branches':
      return <BsBank {...props} />;
    case 'internet-telecom':
    case 'telecom-providers':
      return <BsWifi {...props} />;
    case 'supplements':
      return <BsCapsule {...props} />;
    case 'cosmetics':
    case 'spas-aesthetics':
      return <BsStars {...props} />;
    case 'mother-baby':
      return <BsHeartPulse {...props} />;
    case 'restaurants':
      return <BsForkKnife {...props} />;
    case 'cafes':
      return <BsCupHot {...props} />;
    case 'hotels':
    case 'real-estate-developers':
      return <BsBuilding {...props} />;
    case 'homestays':
      return <BsHouseHeart {...props} />;
    case 'dental-clinics':
    case 'hospitals-clinics':
      return <BsHospital {...props} />;
    case 'gyms-fitness':
      return <BsPersonArmsUp {...props} />;
    case 'english-centers':
    case 'schools':
      return <BsMortarboard {...props} />;
    case 'credit-cards':
      return <BsCreditCard2Front {...props} />;
    case 'monitors':
      return <BsDisplay {...props} />;
    case 'cameras':
      return <BsCamera {...props} />;
    case 'vps-hosting':
    case 'hosting-providers':
      return <BsServer {...props} />;
    case 'real-estate-projects':
      return <BsBuildings {...props} />;
    case 'real-estate-contractors':
      return <BsHammer {...props} />;
    case 'property-management':
      return <BsClipboardCheck {...props} />;
    case 'chains':
      return <BsShop {...props} />;
    default:
      return <BsCpu {...props} />;
  }
}

/**
 * Renders 1-5 filled star icons for homepage review cards as a single compact
 * client boundary instead of serializing 5 inline SVG trees per card in RSC.
 */
export function HomeReviewStars({
  count,
  label,
}: {
  readonly count: number;
  readonly label: string;
}) {
  const safeCount = Number.isFinite(count)
    ? Math.max(1, Math.min(5, Math.round(count)))
    : 1;
  return (
    <div className="rate-review-stars" role="img" aria-label={label}>
      {Array.from({ length: safeCount }).map((_, idx) => (
        <BsStarFill key={idx} aria-hidden="true" />
      ))}
    </div>
  );
}
