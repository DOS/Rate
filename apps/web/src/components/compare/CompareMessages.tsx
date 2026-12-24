import { getMessages } from 'next-intl/server';
import { pickClientMessages } from '@/lib/client-messages';
import { isPlainRecord, setOwnProperty } from '@/lib/client-guards';
import CompareMessagesProvider from './CompareMessagesProvider';

export type CompareMessagesMode = 'hub' | 'versus';

const UNSAFE_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
]);

// Verified server-only (SEO/breadcrumb/page shell) and unused keys in `compare`
// that are never read by any Client Component on `/compare` or `/compare/[versus]`
// (DOS/Rate#4804).
export const COMPARE_SERVER_ONLY_KEYS: ReadonlySet<string> = new Set([
  'versusMetaTitle',
  'versusMetaTitleShort',
  'versusMetaDescription',
  'versusHeroBadge',
  'viewCategoryLeaderboard',
  'compareMetaTitleWithNames',
  'compareMetaTitleWithNamesShort',
  'compareMetaDescWithNames',
  'compareMetaDefaultTitle',
  'compareMetaDefaultDesc',
  'breadcrumbHome',
  'breadcrumbCatalog',
  'breadcrumbCompare',
  'breadcrumbAriaLabel',
  'pageEyebrow',
  'pageTitle',
  'pageSubtitle',
  // Unused/legacy keys never read by CompareWorkspace, VersusInteractiveScoreboard,
  // or VersusMatchupSwitcher (UseCaseWeightBar reads preset/criterion labels from
  // @repo/shared-data/rules directly).
  'categoryLockLabel',
  'matrixHeaderTitle',
  'referencePriceLabel',
  'remainingSlotsSub',
  'showAllSpecsBtn',
  'preset_default',
  'preset_gaming',
  'preset_camera',
  'preset_endurance',
  'preset_value',
  'preset_media',
  'preset_study_work',
  'preset_office',
  'preset_creator',
  'preset_fitness',
  'preset_smart_daily',
  'preset_audiophile',
  'preset_commute_anc',
  'preset_calls_work',
  'weightCrit_performance',
  'weightCrit_camera',
  'weightCrit_battery',
  'weightCrit_display',
  'weightCrit_design',
  'weightCrit_value',
  'weightCrit_sound',
  'weightCrit_software',
  'weightCrit_keyboard',
  'weightCrit_thermals',
  'weightCrit_health',
  'weightCrit_apps',
  'weightCrit_anc',
  'weightCrit_comfort',
  'weightCrit_calls',
]);

// Verified `/compare/[versus]`-only client keys read solely by
// `VersusInteractiveScoreboard`, `VersusScoreboardSsrFacade`,
// `VersusMatchupSwitcher`, and `lib/versus-verdict.ts`. Omitted on `/compare`
// hub (`mode="hub"`) where only `CompareWorkspace` / `CompareHubSsrFacade`
// render (DOS/Rate#4804).
export const COMPARE_VERSUS_ONLY_KEYS: ReadonlySet<string> = new Set([
  'criteriaSourceExpert',
  'overallSourceExpertBadge',
  'overallSourceExpertNote',
  'overallSourceBuyers',
  'csvRowOverallSource',
  'versusAutoVerdict',
  'mdTieLine',
  'tieDeltaNote',
  'tie1v1Badge',
  'versusAutoVerdictTie',
  'versusAutoVerdictNoScore',
  'versusVerdictWeights',
  'versusVerdictExpertSource',
  'versusPersonaLead',
  'versusPersonaTie',
  'criteriaScreen',
  'criteriaPerformance',
  'criteriaCamera',
  'criteriaBattery',
  'criteriaValue',
  'personaDefault',
  'personaPhotography',
  'personaGaming',
  'personaEndurance',
  'personaValueHunter',
  'copied1v1Markdown',
  'copy1v1VerdictBtn',
  'swapDevicesTitle',
  'swapAbBtn',
  'leading1v1Badge',
  'leadingDeltaNote',
  'labScorePending',
  'price60dStable',
  'radarRowTitle',
  'md1v1Heading',
  'mdLeadingDevice',
  'mdScoreDelta',
  'mdColCriterion',
  'mdColAdvantage',
  'mdRowWeightedScore',
  'csvColCriterion',
  'csvColWeight',
  'csvColAdvantage',
  'csvRowWeightedScore5',
  'csvRowExpertScore10',
  'csvRowMinPriceVnd',
  'switcherTitle',
  'switcherPeerCount',
  'selectDeviceAAria',
  'selectDeviceBAria',
  'launch1v1Btn',
  'switchingMatchupBtn',
  'officialRateScoreLabel',
  'overallSourceAutomatedBenchmarkBadge',
  'overallSourceAutomatedBenchmarkNote',
  'versusVerdictAutomatedBenchmarkSource',
  'csvRowAutomatedBenchmarkScore',
]);

/**
 * Picks ONLY the compare-specific client message delta (`compare` keys not
 * already provided in `LocaleLayout`'s `CLIENT_MESSAGE_SCOPES.shared`),
 * pruning verified server-only keys on both routes and versus-only keys when
 * `mode === 'hub'`.
 *
 * Shared namespaces (`rate.nav`, `rate.assistant`, `errors.global`,
 * `compare.tray*`, `compare.quickToggle*`, `watchlist.quickToggle*`,
 * `deals.radarBadge*`, `starRating`) stay on `LocaleLayout`'s root
 * `NextIntlClientProvider` and are merged on the client via
 * `CompareMessagesProvider` (DOS/Rate#4625, DOS/Rate#4804).
 */
export function pickCompareClientMessages(
  messages: Record<string, unknown>,
  options?: { readonly mode?: CompareMessagesMode }
): Record<string, unknown> {
  if (!isPlainRecord(messages)) return {};
  const mode: CompareMessagesMode =
    options && options.mode === 'hub' ? 'hub' : 'versus';
  const picked = pickClientMessages(messages, 'compare');
  const shared = pickClientMessages(messages, 'shared');
  const compareNs = isPlainRecord(picked.compare) ? picked.compare : null;
  if (!compareNs) return {};

  const sharedCompare = isPlainRecord(shared.compare) ? shared.compare : null;
  const deltaCompare: Record<string, unknown> = {};
  let count = 0;

  for (const [key, val] of Object.entries(compareNs)) {
    if (UNSAFE_KEYS.has(key)) continue;
    if (COMPARE_SERVER_ONLY_KEYS.has(key)) continue;
    if (mode === 'hub' && COMPARE_VERSUS_ONLY_KEYS.has(key)) continue;
    if (
      sharedCompare &&
      Object.hasOwn(sharedCompare, key) &&
      Object.is(sharedCompare[key], val)
    ) {
      continue;
    }
    setOwnProperty(deltaCompare, key, val);
    count += 1;
  }

  return count > 0 ? { compare: deltaCompare } : {};
}

/**
 * Scoped delta message provider for `/compare` (`mode="hub"`) and
 * `/compare/[versus]` (default `mode="versus"`). Avoids re-serializing
 * `LocaleLayout`'s ~7.4 KB shared message bundle and server-only/cross-route
 * keys in RSC Flight while supplying every client `compare` key required by
 * the route (DOS/Rate#4625, DOS/Rate#4804).
 */
export default async function CompareMessages({
  mode = 'versus',
  children,
}: {
  readonly mode?: CompareMessagesMode;
  readonly children?: React.ReactNode;
}) {
  const messages = (await getMessages()) as Record<string, unknown>;
  return (
    <CompareMessagesProvider
      messages={pickCompareClientMessages(messages, { mode })}
    >
      {children}
    </CompareMessagesProvider>
  );
}
