import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, test } from 'node:test';

const workspaceSource = readFileSync(
  join(__dirname, '..', 'DeepInspectWorkspace.tsx'),
  'utf8'
);

describe('DeepInspectWorkspace Wave EL visual and CTA guards (DOS/Rate#3417)', () => {
  test('CompareQuickToggle suppresses its watchlist button when PriceWatchButton is shown', () => {
    assert.match(
      workspaceSource,
      /<CompareQuickToggle[\s\S]*?includeWatchlist=\{\s*!isOrganization && watchableMinPriceVnd <= 0\s*\}/,
      'CompareQuickToggle must pass includeWatchlist={!isOrganization && watchableMinPriceVnd <= 0}'
    );
    assert.doesNotMatch(
      workspaceSource,
      /<CompareQuickToggle[\s\S]*?includeWatchlist=\{\s*!isOrganization\s*\}/,
      'CompareQuickToggle must not unconditionally enable includeWatchlist when PriceWatchButton is rendered'
    );
    assert.match(
      workspaceSource,
      /\{!isOrganization && watchableMinPriceVnd > 0 && \(\s*<PriceWatchButton/,
      'PriceWatchButton must remain rendered when watchableMinPriceVnd > 0'
    );
  });

  test('radarSectionBadge renders as a plain uppercase section heading, not a warning Badge', () => {
    assert.doesNotMatch(
      workspaceSource,
      /<Badge\b[^>]*variant="warning"[^>]*>\s*\{t\('radarSectionBadge'\)\}\s*<\/Badge>/,
      'radarSectionBadge must not be rendered inside <Badge variant="warning">'
    );
    assert.match(
      workspaceSource,
      /<span className="text-\[12px\] font-semibold tracking-\[0\.03em\] text-fg-secondary uppercase">\s*\{t\('radarSectionBadge'\)\}\s*<\/span>/,
      'radarSectionBadge must render as a plain uppercase section heading span'
    );
  });
});
