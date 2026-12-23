import { pickClientMessages } from '@/lib/client-messages';
import HomeHeroMessagesProvider from './HomeHeroMessagesProvider';

// Exact `VerdictCopyKey` subset read by `discountVerdictCopy()` inside
// HeroSearchInspector. The remaining 25 `priceVerdict.o*` keys belong solely
// to the product detail price-history breakdown and stay off the homepage RSC
// payload (DOS/Rate#3742).
const HERO_PRICE_VERDICT_KEYS: ReadonlySet<string> = new Set([
  'labelFake',
  'labelSuspicious',
  'labelGenuine',
  'labelHistoricLow',
  'labelNormal',
  'explainFake',
  'explainSuspicious',
  'explainGenuine',
  'explainHistoricLow',
  'explainNormal',
  'explainNormalAboveMedian',
]);

/**
 * Picks ONLY the homepage-specific client message delta (`heroSearch` and the
 * 11 `priceVerdict` keys used by `discountVerdictCopy`) for
 * HeroSearchInspector. Shared keys (`rate.nav`, `errors.global`, `compare.*`,
 * `deals.radarBadge*`, `watchlist.*`, `starRating`) are inherited from
 * LocaleLayout's NextIntlClientProvider via HomeHeroMessagesProvider.
 */
export function pickHomeHeroClientMessages(
  messages: Record<string, unknown>
): Record<string, unknown> {
  const picked = pickClientMessages(messages, 'home');
  const out: Record<string, unknown> = {};

  const heroSearch = picked.heroSearch;
  if (
    heroSearch !== null &&
    typeof heroSearch === 'object' &&
    !Array.isArray(heroSearch)
  ) {
    out.heroSearch = heroSearch;
  }

  const priceVerdict = picked.priceVerdict;
  if (
    priceVerdict !== null &&
    typeof priceVerdict === 'object' &&
    !Array.isArray(priceVerdict)
  ) {
    const filteredVerdict: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(
      priceVerdict as Record<string, unknown>
    )) {
      if (HERO_PRICE_VERDICT_KEYS.has(k)) {
        filteredVerdict[k] = v;
      }
    }
    if (Object.keys(filteredVerdict).length > 0) {
      out.priceVerdict = filteredVerdict;
    }
  }

  return out;
}

/**
 * Scoped message provider wrapping only HeroSearchInspector on the homepage so
 * PageShell, ProductCard, and CompareTrayBar reuse LocaleLayout's shared
 * provider directly, and HeroSearchInspector receives only its homepage delta.
 */
export default function HomeHeroMessages({
  messages,
  children,
}: {
  readonly messages: Record<string, unknown>;
  readonly children?: React.ReactNode;
}) {
  return (
    <HomeHeroMessagesProvider messages={pickHomeHeroClientMessages(messages)}>
      {children}
    </HomeHeroMessagesProvider>
  );
}
