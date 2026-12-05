import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { formatPlainPercent } from '../locale-format';

// DOS/Rate#2376: server-built Vietnamese strings must not print a
// dot-decimal percent (`12.5%`); every decimal percent goes through
// formatPlainPercent / formatPercent (decimal comma on vi).
const read = (rel: string) =>
  readFileSync(new URL(rel, import.meta.url), 'utf8');

assert.equal(formatPlainPercent(4.9, 'vi'), '4,9');
assert.equal(formatPlainPercent(12, 'vi'), '12');
assert.equal(formatPlainPercent(4.9, 'en'), '4.9');

const SERVER_VI_FILES = [
  '../rate-api.ts',
  '../../server/rate/deals.ts',
  '../../server/rate/extension.ts',
];

// A template-literal interpolation directly followed by `%`, such as
// `${spreadPct}%`, that is not wrapped in a percent formatter. SQL ILIKE
// patterns (`%${term}%`) are skipped by the lookbehind.
const RAW_PERCENT =
  /(?<!%)\$\{(?!formatPlainPercent\(|formatPercent\()[^}]*\}\s?%/g;
// SQL LIKE prefix, not a percentage.
const INTEGER_ONLY = /\$\{keyPrefix\}%/;

for (const rel of SERVER_VI_FILES) {
  const hits = (read(rel).match(RAW_PERCENT) ?? []).filter(
    (hit) => !INTEGER_ONLY.test(hit)
  );
  assert.deepEqual(
    hits,
    [],
    `${rel} prints a raw percent: ${hits.join(' | ')}`
  );
}

// The OG card derives every decimal percent label with formatPlainPercent,
// never a bare toFixed that stays dot-decimal on vi.
const og = read('../og-truth-card.tsx');
assert.doesNotMatch(
  og,
  /localizeDecimalPoints\(\s*clampSafePct\(/,
  'og-truth-card percent labels must use formatPlainPercent'
);
assert.match(
  og,
  /formatPlainPercent\(\s*clampSafePct\(data\.savingsPct\)\.toFixed\(1\)/
);

// Deal Finder markdown export cells follow the page locale.
const finder = read('../../components/deals/DealFinderWorkspace.tsx');
assert.doesNotMatch(
  finder,
  /safe(?:Savings|Markup|Spread)Pct = formatPlainNumber\(/
);

// Radar note and inspect pills: the percent value takes the vi decimal comma.
const detailCopy = read('../product-detail-copy.ts');
assert.doesNotMatch(detailCopy, /formatPlainNumber/);
assert.match(
  detailCopy,
  /return formatPlainPercent\(Math\.min\(num, max\), locale\);/
);
const inspect = read('../../components/inspect/DeepInspectWorkspace.tsx');
assert.match(
  inspect,
  /function formatInspectNonNegativePercent[\s\S]*?return formatPlainPercent\(safe, locale\);/
);

console.log('✅ vi-server-percent passed');
