/**
 * DOS/Rate#3088: card CTAs such as "Xem chi tiết" repeated for every product, so a screen
 * reader's links list had 37 identical names for different pages (WCAG 2.4.4). Each CTA now
 * carries an aria-label with the item name, in every locale, and the label still contains
 * the visible text (WCAG 2.5.3 Label in Name).
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

type Messages = Record<string, unknown>;
const webFile = (p: string) =>
  fileURLToPath(new URL(`../../../${p}`, import.meta.url));
const load = (loc: string): Messages =>
  JSON.parse(readFileSync(webFile(`locales/${loc}.json`), 'utf8')) as Messages;
const pick = (m: Messages, path: string): string => {
  const v = path
    .split('.')
    .reduce<unknown>((o, k) => (o as Messages | undefined)?.[k], m);
  assert.equal(typeof v, 'string', `missing ${path}`);
  return v as string;
};

// [visible text key, aria-label key, placeholders the label must carry]
const CTAS: [string, string, string[]][] = [
  ['productCard.viewDetails', 'productCard.viewDetailsAria', ['name']],
  ['productCard.priceHistory', 'productCard.priceHistoryAria', ['name']],
  [
    'rate.home.viewMerchantAuditBtn',
    'rate.home.viewMerchantAuditAria',
    ['name'],
  ],
  [
    'leaderboard.viewAuditDetailBtn',
    'leaderboard.viewAuditDetailAria',
    ['name'],
  ],
  ['leaderboard.view1v1DeepBtn', 'leaderboard.view1v1DeepAria', ['a', 'b']],
  ['deals.audit10PlatformsLink', 'deals.audit10PlatformsAria', ['name']],
  ['merchants.viewTrustProfileCta', 'merchants.viewTrustProfileAria', ['name']],
  ['merchants.openStorefrontCta', 'merchants.openStorefrontAria', ['name']],
  ['watchlist.priceChartLink', 'watchlist.priceChartAria', ['name']],
  ['watchlist.viewBestSellersLink', 'watchlist.viewBestSellersAria', ['name']],
  [
    'watchlist.removeFromWatchlistBtn',
    'watchlist.removeFromWatchlistAria',
    ['name'],
  ],
];

// The visible text without its trailing arrow glyph, which is decoration.
const visibleWords = (s: string) => s.replace(/\s*[→↗]+\s*$/u, '').trim();

for (const loc of ['vi', 'en', 'cs']) {
  const m = load(loc);
  for (const [visibleKey, ariaKey, placeholders] of CTAS) {
    const visible = visibleWords(pick(m, visibleKey));
    const aria = pick(m, ariaKey);
    for (const p of placeholders) {
      assert.ok(aria.includes(`{${p}}`), `${loc} ${ariaKey} must carry {${p}}`);
    }
    assert.ok(
      aria.toLowerCase().includes(visible.toLowerCase()),
      `${loc} ${ariaKey} ("${aria}") must contain the visible text "${visible}"`
    );
  }
}

// The components wire the labels onto the links.
const src = (p: string) => readFileSync(webFile(p), 'utf8');
for (const [file, token] of [
  ['src/components/product/ProductCard.tsx', "t('viewDetailsAria', { name })"],
  ['src/components/product/ProductCard.tsx', "t('priceHistoryAria', { name })"],
  ['src/app/[locale]/page.tsx', "'home.viewMerchantAuditAria'"],
  [
    'src/components/leaderboard/LeaderboardExplorer.tsx',
    "'viewAuditDetailAria'",
  ],
  ['src/components/leaderboard/LeaderboardExplorer.tsx', "'view1v1DeepAria'"],
  ['src/components/deals/DealFinderWorkspace.tsx', "'audit10PlatformsAria'"],
  [
    'src/components/merchants/MerchantDirectoryExplorer.tsx',
    "'viewTrustProfileAria'",
  ],
  [
    'src/components/merchants/MerchantDirectoryExplorer.tsx',
    "'openStorefrontAria'",
  ],
  ['src/components/watchlist/WatchlistWorkspace.tsx', "'priceChartAria'"],
  ['src/components/watchlist/WatchlistWorkspace.tsx', "'viewBestSellersAria'"],
  [
    'src/components/watchlist/WatchlistWorkspace.tsx',
    "'removeFromWatchlistAria'",
  ],
] as const) {
  assert.ok(src(file).includes(token), `${file} must use ${token}`);
}

// DOS/Rate#3113: the conditional watchlist controls (size picker button, product link after
// a failed size load, best deal link) share one wrapper: "{label} {name}" per locale, so the
// label holds the visible text first and then the item name.
for (const loc of ['vi', 'en', 'cs']) {
  const wrapper = pick(load(loc), 'watchlist.labelWithItem');
  assert.ok(
    wrapper.includes('{label}') && wrapper.includes('{name}'),
    `${loc} watchlist.labelWithItem must carry {label} and {name}`
  );
  assert.ok(
    wrapper.indexOf('{label}') < wrapper.indexOf('{name}'),
    `${loc} watchlist.labelWithItem must start with the visible text (WCAG 2.5.3)`
  );
}
for (const token of [
  "label: t('sizeRequiredProductLink')",
  "label: t('sizeRequiredCta')",
  'label: openDealText',
]) {
  assert.ok(
    src('src/components/watchlist/WatchlistWorkspace.tsx').includes(token),
    `WatchlistWorkspace.tsx must label with ${token}`
  );
}

console.log('✅ CTA link purpose names suite passed');
