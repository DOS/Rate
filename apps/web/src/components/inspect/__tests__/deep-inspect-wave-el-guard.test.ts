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

  test('inspect-deal-radar-verdict renders inline plain text signals without loud Badge pills (DOS/Rate#4673)', () => {
    const radarStart = workspaceSource.indexOf(
      'data-testid="inspect-deal-radar-verdict"'
    );
    const radarEnd = workspaceSource.indexOf(
      'data-testid="inspect-omnibus-audit-card"',
      radarStart
    );
    assert.ok(
      radarStart > -1 && radarEnd > radarStart,
      'DeepInspectWorkspace must render inspect-deal-radar-verdict before inspect-omnibus-audit-card'
    );
    const radarBlock = workspaceSource.slice(radarStart, radarEnd);
    assert.doesNotMatch(
      radarBlock,
      /<Badge\b/,
      'inspect-deal-radar-verdict must use subtle inline <span> text rather than stacked <Badge> pills'
    );
    assert.match(
      radarBlock,
      /<span className="font-medium text-fg-primary">/,
      'inspect-deal-radar-verdict must render inline signal spans'
    );
  });
});
