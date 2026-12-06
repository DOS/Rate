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
import { assertLinearTime } from '../../lib/__tests__/timing';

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

  // 3. Adversarial ReDoS inputs must scale linearly (DOS/Rate#3117): each case is timed at
  // n/4 and n repeats and the growth ratio is judged, never an absolute budget.
  {
    const fiftyK = 50_000;
    const dashesOnly = (count: number) => '-'.repeat(count);
    const leadingDashPayload = (count: number) => '-'.repeat(count - 1) + 'a';
    const trailingDashPayload = (count: number) => 'a' + '-'.repeat(count - 1);
    const mixedPayload = (count: number) =>
      '-'.repeat(Math.floor(count / 2)) +
      'iphone' +
      '-'.repeat(Math.floor(count / 2));
    const slashPayload = (count: number) =>
      '/smartphones' + '/'.repeat(count - 12);
    const invalidRunPayload = (count: number) =>
      'a' + '!'.repeat(count - 2) + 'b';

    const timedCases: Array<{
      name: string;
      make: (count: number) => () => unknown;
    }> = [
      {
        name: 'trimOuterChars(dashes)',
        make: (count) => {
          const s = dashesOnly(count);
          return () => trimOuterChars(s, '-');
        },
      },
      {
        name: 'trimOuterChars(mixed)',
        make: (count) => {
          const s = mixedPayload(count);
          return () => trimOuterChars(s, '-');
        },
      },
      {
        name: 'trimTrailingChars(trailing)',
        make: (count) => {
          const s = trailingDashPayload(count);
          return () => trimTrailingChars(s, '-');
        },
      },
      {
        name: 'sanitizeMerchantDownloadSlug(mixed)',
        make: (count) => {
          const s = mixedPayload(count);
          return () => sanitizeMerchantDownloadSlug(s);
        },
      },
      {
        name: 'sanitizeMerchantDownloadSlug(invalid)',
        make: (count) => {
          const s = invalidRunPayload(count);
          return () => sanitizeMerchantDownloadSlug(s);
        },
      },
      {
        name: 'sanitizeJReviewsExportSlug(leading)',
        make: (count) => {
          const s = leadingDashPayload(count);
          return () => sanitizeJReviewsExportSlug(s);
        },
      },
      {
        name: 'sanitizeSpecDownloadSlug(trailing)',
        make: (count) => {
          const s = trailingDashPayload(count);
          return () => sanitizeSpecDownloadSlug(s);
        },
      },
      {
        name: 'sanitizeValueCalcFileToken(mixed)',
        make: (count) => {
          const s = mixedPayload(count);
          return () => sanitizeValueCalcFileToken(s);
        },
      },
      {
        name: 'normalizeShareAuditFields(mixed)',
        make: (count) => {
          const modelKey = mixedPayload(count);
          return () =>
            normalizeShareAuditFields({
              modelKey,
              userScore5: 4,
              expertScore10: 8,
              authenticReviews: 5,
              minPriceVnd: 1_000_000,
              offerCount: 1,
            });
        },
      },
      {
        name: 'parseTrayCategorySlugFromPath(slashes)',
        make: (count) => {
          const s = slashPayload(count);
          return () => parseTrayCategorySlugFromPath(s);
        },
      },
      {
        name: 'sanitizeCatalogDownloadSlug(mixed)',
        make: (count) => {
          const s = mixedPayload(count);
          return () => sanitizeCatalogDownloadSlug(s);
        },
      },
      {
        name: 'sanitizeInspectDownloadSlug(mixed)',
        make: (count) => {
          const s = mixedPayload(count);
          return () => assert.equal(sanitizeInspectDownloadSlug(s), 'iphone');
        },
      },
      {
        name: 'sanitizeInspectDownloadSlug(dashes)',
        make: (count) => {
          const s = dashesOnly(count);
          return () => assert.equal(sanitizeInspectDownloadSlug(s), 'audit');
        },
      },
      {
        name: 'sanitizeOffersFileToken(leading)',
        make: (count) => {
          const s = leadingDashPayload(count);
          return () => assert.equal(sanitizeOffersFileToken(s), 'a');
        },
      },
      {
        name: 'sanitizeOffersFileToken(trailing)',
        make: (count) => {
          const s = trailingDashPayload(count);
          return () => assert.equal(sanitizeOffersFileToken(s), 'a');
        },
      },
      {
        name: 'sanitizeOffersFileToken(mixed)',
        make: (count) => {
          const s = mixedPayload(count);
          return () => assert.equal(sanitizeOffersFileToken(s), 'iphone');
        },
      },
      {
        name: 'sanitizeOffersFileToken(dashes)',
        make: (count) => {
          const s = dashesOnly(count);
          return () => assert.equal(sanitizeOffersFileToken(s), 'audit');
        },
      },
    ];

    for (const tc of timedCases) {
      // Correctness at full size (the asserts inside the run), then the growth check.
      tc.make(fiftyK)();
      assertLinearTime(tc.name, tc.make, fiftyK);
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
