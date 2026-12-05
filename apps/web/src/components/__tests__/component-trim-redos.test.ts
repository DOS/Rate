import assert from 'node:assert/strict';
import fs from 'node:fs';
import Module from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { trimOuterChars, trimTrailingChars } from '@/lib/string-trim';
import { sanitizeMerchantDownloadSlug } from '../merchants/MerchantShareAuditButton';
import { sanitizeJReviewsExportSlug } from '../reviews/JReviewsSection';
import { sanitizeSpecDownloadSlug } from '../leaderboard/ProductSpecsExportToolbar';
import { sanitizeValueCalcFileToken } from '../leaderboard/ProductValueCalculator';
import { normalizeShareAuditFields } from '../leaderboard/ProductShareAuditButton';
import { parseTrayCategorySlugFromPath } from '../compare/compare-tray';
import { sanitizeCatalogDownloadSlug } from '../leaderboard/CategoryCatalogToolbar';
import { sanitizeInspectDownloadSlug } from '../inspect/DeepInspectWorkspace';
import { timeBest } from '../../lib/__tests__/timing';

const extMap = (
  Module as unknown as {
    _extensions?: Record<string, (mod: { exports: unknown }) => void>;
  }
)._extensions;
if (extMap && !extMap['.css']) {
  extMap['.css'] = (mod) => {
    mod.exports = {};
  };
}

const testDir = path.dirname(fileURLToPath(import.meta.url));
const componentsRoot = path.resolve(testDir, '..');

function assertParityWithTrimRegex(
  input: string,
  char: string,
  actual: string,
  mode: 'outer' | 'trailing'
): void {
  const escaped = char.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const pattern =
    mode === 'outer'
      ? new RegExp(`^${escaped}+|${escaped}+$`, 'g')
      : new RegExp(`${escaped}+$`);
  assert.equal(actual, input.replace(pattern, ''));
}

async function main(): Promise<void> {
  const { sanitizeOffersFileToken } =
    await import('../leaderboard/ProductOffersExplorer');

  // 1. Unit tests and edge cases for trimOuterChars & trimTrailingChars
  {
    assert.equal(trimOuterChars('', '-'), '');
    assert.equal(trimTrailingChars('', '-'), '');
    assert.equal(trimOuterChars('---', '-'), '');
    assert.equal(trimTrailingChars('---', '-'), '');
    assert.equal(trimOuterChars('---abc---', '-'), 'abc');
    assert.equal(trimOuterChars('---a--b---', '-'), 'a--b');
    assert.equal(trimTrailingChars('---a--b---', '-'), '---a--b');
    assert.equal(trimOuterChars('///vi/smartphones///', '/'), 'vi/smartphones');
    assert.equal(trimOuterChars('abc', '-'), 'abc');
    assert.equal(trimTrailingChars('abc', '-'), 'abc');

    // Guard: char.length !== 1 returns input unchanged
    assert.equal(trimOuterChars('--abc--', ''), '--abc--');
    assert.equal(trimOuterChars('--abc--', '--'), '--abc--');
    assert.equal(trimTrailingChars('--abc--', ''), '--abc--');
    assert.equal(trimTrailingChars('--abc--', '--'), '--abc--');

    const samples = [
      '',
      '-',
      '---',
      'abc',
      '-abc',
      'abc-',
      '---abc---',
      '---a--b-c---',
      '///smartphones///iphone///',
    ];
    for (const s of samples) {
      assertParityWithTrimRegex(s, '-', trimOuterChars(s, '-'), 'outer');
      assertParityWithTrimRegex(s, '-', trimTrailingChars(s, '-'), 'trailing');
      assertParityWithTrimRegex(s, '/', trimOuterChars(s, '/'), 'outer');
    }
  }

  // 2. Behavioral parity & edge cases for all 7 component helpers
  {
    assert.equal(sanitizeMerchantDownloadSlug(null), 'merchant');
    assert.equal(sanitizeMerchantDownloadSlug('---'), 'merchant');
    assert.equal(
      sanitizeMerchantDownloadSlug('  ---Anker Official Store!---  '),
      'anker-official-store'
    );
    assert.equal(
      sanitizeMerchantDownloadSlug('a'.repeat(79) + '-b').length,
      80
    );
    assert.equal(
      sanitizeMerchantDownloadSlug('a'.repeat(79) + '-b').endsWith('-'),
      true
    );

    assert.equal(sanitizeJReviewsExportSlug(undefined), 'audit');
    assert.equal(sanitizeJReviewsExportSlug('---'), 'audit');
    assert.equal(
      sanitizeJReviewsExportSlug('  --iPhone 16 Pro Max (256GB)--  '),
      'iphone-16-pro-max-256gb'
    );
    assert.equal(sanitizeJReviewsExportSlug('a'.repeat(90)).length, 80);

    assert.equal(sanitizeSpecDownloadSlug(123), 'product');
    assert.equal(sanitizeSpecDownloadSlug('---'), 'product');
    assert.equal(
      sanitizeSpecDownloadSlug('  --Galaxy S25 Ultra--  '),
      'galaxy-s25-ultra'
    );

    assert.equal(sanitizeValueCalcFileToken(null), 'devices');
    assert.equal(sanitizeValueCalcFileToken('---'), 'devices');
    assert.equal(
      sanitizeValueCalcFileToken('  --MacBook Pro 14 (M4)!!-- '),
      'macbook-pro-14-m4'
    );
    // Trailing dash introduced by slice(0, 80) is trimmed by trimTrailingChars
    assert.equal(
      sanitizeValueCalcFileToken('a'.repeat(79) + '-b'),
      'a'.repeat(79)
    );

    const shareDefault = normalizeShareAuditFields({
      modelKey: '---',
      userScore5: 4.5,
      expertScore10: 8.4,
      authenticReviews: 12,
      minPriceVnd: 15_000_000,
      offerCount: 3,
    });
    assert.equal(shareDefault.safeModelKeyToken, 'audit');

    const shareSliced = normalizeShareAuditFields({
      modelKey: '--' + 'a'.repeat(79) + '-b--',
      userScore5: 4.5,
      expertScore10: 8.4,
      authenticReviews: 12,
      minPriceVnd: 15_000_000,
      offerCount: 3,
    });
    assert.equal(shareSliced.safeModelKeyToken, 'a'.repeat(79));

    assert.equal(parseTrayCategorySlugFromPath('/smartphones/'), 'smartphones');
    assert.equal(
      parseTrayCategorySlugFromPath('smartphones///'),
      'smartphones'
    );
    assert.equal(parseTrayCategorySlugFromPath('///smartphones///'), undefined);
    assert.equal(
      parseTrayCategorySlugFromPath('/vi/laptops/macbook-pro?v=1#top'),
      'laptops'
    );
    assert.equal(parseTrayCategorySlugFromPath('///'), undefined);
    assert.equal(
      parseTrayCategorySlugFromPath('/vi/../smartphones'),
      undefined
    );

    assert.equal(sanitizeCatalogDownloadSlug(null), 'catalog');
    assert.equal(sanitizeCatalogDownloadSlug('---'), 'catalog');
    assert.equal(
      sanitizeCatalogDownloadSlug('  --Smartphones & Tablets!-- '),
      'smartphones-tablets'
    );

    assert.equal(sanitizeInspectDownloadSlug(null), 'audit');
    assert.equal(sanitizeInspectDownloadSlug(undefined), 'audit');
    assert.equal(sanitizeInspectDownloadSlug('---'), 'audit');
    assert.equal(sanitizeInspectDownloadSlug('---', 'custom'), 'custom');
    assert.equal(
      sanitizeInspectDownloadSlug('  ---iPhone 16 Pro Max (256GB)!---  '),
      'iphone-16-pro-max-256gb'
    );
    assert.equal(sanitizeInspectDownloadSlug('a'.repeat(90)).length, 80);

    // sanitizeOffersFileToken parity: non-string, empty, all-dash, leading/trailing dash, 120-char slice
    assert.equal(sanitizeOffersFileToken(null), 'audit');
    assert.equal(sanitizeOffersFileToken(undefined), 'audit');
    assert.equal(sanitizeOffersFileToken(123), 'audit');
    assert.equal(sanitizeOffersFileToken(''), 'audit');
    assert.equal(sanitizeOffersFileToken('   '), 'audit');
    assert.equal(sanitizeOffersFileToken('---'), 'audit');
    assert.equal(sanitizeOffersFileToken('!@#$%'), 'audit');
    assert.equal(sanitizeOffersFileToken('---leading'), 'leading');
    assert.equal(sanitizeOffersFileToken('trailing---'), 'trailing');
    assert.equal(
      sanitizeOffersFileToken('  ---iPhone 16 Pro Max (256GB)!---  '),
      'iphone-16-pro-max-256gb'
    );
    assert.equal(sanitizeOffersFileToken('a'.repeat(130)).length, 120);
    // Trailing dash introduced by slice(0, 120) is trimmed by trimTrailingChars
    assert.equal(
      sanitizeOffersFileToken('--' + 'a'.repeat(119) + '-b--'),
      'a'.repeat(119)
    );
    assert.equal(
      sanitizeOffersFileToken('--' + 'a'.repeat(118) + '--b'),
      'a'.repeat(118) + '-b'
    );
  }

  // 3. Adversarial 50,000-char ReDoS timing assertions (< 50ms)
  {
    const fiftyK = 50_000;
    const dashesOnly = '-'.repeat(fiftyK);
    const leadingDashPayload = '-'.repeat(fiftyK - 1) + 'a';
    const trailingDashPayload = 'a' + '-'.repeat(fiftyK - 1);
    const mixedPayload = '-'.repeat(25_000) + 'iphone' + '-'.repeat(25_000);
    const slashPayload = '/smartphones' + '/'.repeat(fiftyK - 12);
    const invalidRunPayload = 'a' + '!'.repeat(fiftyK - 2) + 'b';

    const timedCases: Array<{ name: string; run: () => unknown }> = [
      {
        name: 'trimOuterChars(50k dashes)',
        run: () => trimOuterChars(dashesOnly, '-'),
      },
      {
        name: 'trimOuterChars(50k mixed)',
        run: () => trimOuterChars(mixedPayload, '-'),
      },
      {
        name: 'trimTrailingChars(50k trailing)',
        run: () => trimTrailingChars(trailingDashPayload, '-'),
      },
      {
        name: 'sanitizeMerchantDownloadSlug(50k)',
        run: () => sanitizeMerchantDownloadSlug(mixedPayload),
      },
      {
        name: 'sanitizeMerchantDownloadSlug(50k invalid)',
        run: () => sanitizeMerchantDownloadSlug(invalidRunPayload),
      },
      {
        name: 'sanitizeJReviewsExportSlug(50k)',
        run: () => sanitizeJReviewsExportSlug(leadingDashPayload),
      },
      {
        name: 'sanitizeSpecDownloadSlug(50k)',
        run: () => sanitizeSpecDownloadSlug(trailingDashPayload),
      },
      {
        name: 'sanitizeValueCalcFileToken(50k)',
        run: () => sanitizeValueCalcFileToken(mixedPayload),
      },
      {
        name: 'normalizeShareAuditFields(50k)',
        run: () =>
          normalizeShareAuditFields({
            modelKey: mixedPayload,
            userScore5: 4,
            expertScore10: 8,
            authenticReviews: 5,
            minPriceVnd: 1_000_000,
            offerCount: 1,
          }),
      },
      {
        name: 'parseTrayCategorySlugFromPath(50k)',
        run: () => parseTrayCategorySlugFromPath(slashPayload),
      },
      {
        name: 'sanitizeCatalogDownloadSlug(50k)',
        run: () => sanitizeCatalogDownloadSlug(mixedPayload),
      },
      {
        name: 'sanitizeInspectDownloadSlug(50k mixed)',
        run: () =>
          assert.equal(sanitizeInspectDownloadSlug(mixedPayload), 'iphone'),
      },
      {
        name: 'sanitizeInspectDownloadSlug(50k dashes)',
        run: () =>
          assert.equal(sanitizeInspectDownloadSlug(dashesOnly), 'audit'),
      },
      {
        name: 'sanitizeOffersFileToken(50k leading)',
        run: () =>
          assert.equal(sanitizeOffersFileToken(leadingDashPayload), 'a'),
      },
      {
        name: 'sanitizeOffersFileToken(50k trailing)',
        run: () =>
          assert.equal(sanitizeOffersFileToken(trailingDashPayload), 'a'),
      },
      {
        name: 'sanitizeOffersFileToken(50k mixed)',
        run: () =>
          assert.equal(sanitizeOffersFileToken(mixedPayload), 'iphone'),
      },
      {
        name: 'sanitizeOffersFileToken(50k dashes)',
        run: () => assert.equal(sanitizeOffersFileToken(dashesOnly), 'audit'),
      },
    ];

    for (const tc of timedCases) {
      const elapsedMs = timeBest(() => tc.run(), 50).ms;
      assert.ok(
        elapsedMs < 50,
        `${tc.name} took ${elapsedMs.toFixed(2)}ms (expected < 50ms)`
      );
    }
  }

  // 4. Static guard: none of the target component files retain vulnerable trim
  // regexes, and no non-test file under src/components contains dash-trim regexes
  {
    const targetFiles = [
      'merchants/MerchantShareAuditButton.tsx',
      'reviews/JReviewsSection.tsx',
      'leaderboard/ProductSpecsExportToolbar.tsx',
      'leaderboard/ProductValueCalculator.tsx',
      'leaderboard/ProductShareAuditButton.tsx',
      'compare/compare-tray.ts',
      'leaderboard/CategoryCatalogToolbar.tsx',
      'inspect/DeepInspectWorkspace.tsx',
      'leaderboard/ProductOffersExplorer.tsx',
    ];

    const forbiddenSnippets = [
      '/^-+|-+$/g',
      '/-+$/',
      '/-+$/g',
      '/^\\/+' + '|\\/+$/g',
      '/^-+/',
    ];

    for (const rel of targetFiles) {
      const src = fs.readFileSync(path.join(componentsRoot, rel), 'utf8');
      for (const snippet of forbiddenSnippets) {
        assert.equal(
          src.includes(snippet),
          false,
          `${rel} must not contain vulnerable trim regex ${snippet}`
        );
      }
    }

    const nonTestFiles: string[] = [];
    const collectNonTestFiles = (dir: string): void => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (entry.isDirectory()) {
          if (entry.name === '__tests__' || entry.name === 'node_modules') {
            continue;
          }
          collectNonTestFiles(path.join(dir, entry.name));
        } else if (
          entry.isFile() &&
          /\.(ts|tsx)$/.test(entry.name) &&
          !/\.(test|spec)\.(ts|tsx)$/.test(entry.name)
        ) {
          nonTestFiles.push(path.join(dir, entry.name));
        }
      }
    };
    collectNonTestFiles(componentsRoot);
    assert.ok(
      nonTestFiles.length > 0,
      'expected non-test .ts/.tsx files under componentsRoot'
    );

    const forbiddenDashTrimRegexes = ['/^-+|-+$/g', '/^-+/', '/-+$/', '/-+$/g'];

    for (const absPath of nonTestFiles) {
      const src = fs.readFileSync(absPath, 'utf8');
      const rel = path.relative(componentsRoot, absPath);
      for (const snippet of forbiddenDashTrimRegexes) {
        assert.equal(
          src.includes(snippet),
          false,
          `${rel} must not contain vulnerable dash-trim regex ${snippet}`
        );
      }
    }
  }
}

main()
  .then(() => {
    console.log('✅ component-trim-redos passed');
  })
  .catch((err: unknown) => {
    console.error(err);
    process.exit(1);
  });
