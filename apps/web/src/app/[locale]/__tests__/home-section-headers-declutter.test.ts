import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

const testDir = dirname(fileURLToPath(import.meta.url));
const homePagePath = join(testDir, '..', 'page.tsx');
const homePageSource = readFileSync(homePagePath, 'utf8');

const REMOVED_KEYS = [
  'heroBadge',
  'catBadge',
  'catSubtitle',
  'featuredBadge',
  'featuredSubtitle',
  'popularBattlesBadge',
  'merchantBadge',
  'merchantSubtitle',
  'reviewsBadge',
  'reviewsSubtitle',
  'whyBadge',
  'whySubtitle',
  'dirBadge',
  'dirSubtitle',
] as const;

describe('Homepage section headers declutter (DOS/Rate#7028)', () => {
  it('omits redundant eyebrow pills and verbose subtitles from page.tsx', () => {
    for (const key of REMOVED_KEYS) {
      assert.ok(
        !homePageSource.includes(key),
        `apps/web/src/app/[locale]/page.tsx must not reference removed key "${key}"`
      );
    }
  });

  it('keeps radarHomeBadge intact for Deal Radar', () => {
    assert.ok(
      homePageSource.includes("tHome('radarHomeBadge')"),
      'Deal Radar must keep rendering radarHomeBadge'
    );
  });

  it('contains zero Unicode em-dashes or en-dashes', () => {
    assert.ok(
      !/[\u2013\u2014]/.test(homePageSource),
      'apps/web/src/app/[locale]/page.tsx must use ASCII hyphens only'
    );
  });
});
