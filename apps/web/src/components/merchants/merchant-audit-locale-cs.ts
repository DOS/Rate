/**
 * Lean `cs` translation subset for on-demand Merchant Markdown audit export.
 * Dynamically imported only when a visitor hovers/focuses or clicks Copy
 * Markdown so SSR HTML/RSC carries zero Markdown report payload (DOS/Rate#3741).
 * Exact key parity with `locales/cs.json` (`merchants.*`) is enforced by unit tests.
 */
export const merchantAuditMessages = {
  mdHeading: '### 🛡️ Shrnutí důvěryhodnosti prodejce: {name} ({platform})',
  mdCategoryLine: '- **Kategorie:** {type} | Shop ID: `{shopId}`',
  officialMallLabel: 'Oficiální obchod (Official Mall)',
  standardShopLabel: 'Standardní prodejce',
  mdTrustLineNoData:
    '- **Skóre důvěry:** zatím bez dat (žádné skóre DOSafe ani recenze k analýze)',
  mdTrustLine: '- **Skóre důvěry:** **{score}/100** ({label})',
  mdDosafeLineNoData: '- **Riziko podvodu (DOSafe):** zatím bez dat',
  mdDosafeLine: '- **Riziko podvodu (DOSafe):** {score}/100',
  mdSeedingLine: '- **Riziko recenzí:** {score}/100',
  mdSeedingLineNoReviews:
    '- **Riziko recenzí:** nedostatek dat (zatím žádné recenze k analýze)',
  riskReviewLabel: 'Riziko recenzí',
  reviewRiskNoDataShort: 'Nedostatek dat',
  mdRadarLine:
    '- **Cenové signály:** 🟢 {genuine, plural, one {# nabídka} few {# nabídky} other {# nabídek}} pod mediánem | 🚨 {traps, plural, one {# falešná sleva} few {# falešné slevy} other {# falešných slev}}',
  mdAuthenticLine:
    '- **Podíl skutečných recenzí:** {pct}\u00a0% ({auth}/{total} skutečných, {flagged, plural, one {odfiltrována # falešná/spamová} few {odfiltrovány # falešné/spamové} other {odfiltrováno # falešných/spamových}})',
  mdAuthenticLineNoReviews:
    '- **Podíl skutečných recenzí:** zatím žádné recenze',
  mdProductsLine:
    '- **Sledované standardizované modely:** {count, plural, one {# model} few {# modely} other {# modelů}}',
  mdUrlLine: '- **Profil na Rate.vn:** {url}',
} as const;
