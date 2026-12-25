/**
 * Lean `en` translation subset for on-demand Merchant Markdown audit export.
 * Dynamically imported only when a visitor hovers/focuses or clicks Copy
 * Markdown so SSR HTML/RSC carries zero Markdown report payload (DOS/Rate#3741).
 * Exact key parity with `locales/en.json` (`merchants.*`) is enforced by unit tests.
 */
export const merchantAuditMessages = {
  mdHeading: '### 🛡️ Seller trust summary: {name} ({platform})',
  mdCategoryLine: '- **Tier:** {type} | Shop ID: `{shopId}`',
  officialMallLabel: 'Official Mall',
  standardShopLabel: 'Standard seller',
  mdTrustLineNoData:
    '- **Trust score:** no data yet (no DOSafe score and no reviews to analyse)',
  mdTrustLine: '- **Trust score:** **{score}/100** ({label})',
  mdDosafeLineNoData: '- **Scam risk (DOSafe):** no data yet',
  mdDosafeLine: '- **Scam risk (DOSafe):** {score}/100',
  mdPricingLine: '- **Pricing risk (Rate):** {score}/100',
  mdPricingLineWithReason: '- **Pricing risk (Rate):** {score}/100 ({reason})',
  mdPricingLineNoData: '- **Pricing risk (Rate):** no data yet',
  mdSeedingLine: '- **Review risk:** {score}/100',
  mdSeedingLineNoReviews:
    '- **Review risk:** not enough data (no reviews to analyse yet)',
  riskReviewLabel: 'Review risk',
  reviewRiskNoDataShort: 'Not enough data',
  mdRadarLine:
    '- **Price signals:** 🟢 {genuine, plural, one {# deal below the median} other {# deals below the median}} | 🚨 {traps, plural, one {# fake-sale warning} other {# fake-sale warnings}}',
  mdAuthenticLine:
    '- **Genuine review share:** {pct}% ({auth}/{total} genuine reviews, {flagged} fake/spam filtered)',
  mdAuthenticLineNoReviews: '- **Genuine review share:** no reviews yet',
  mdProductsLine:
    '- **Tracked canonical products:** {count, plural, one {# model} other {# models}}',
  mdUrlLine: '- **Profile on Rate:** {url}',
} as const;
