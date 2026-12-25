import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import * as dealRadar from '../deal-radar';
import * as dealRadarClient from '../deal-radar-client';
import * as rateDomain from '../rate-domain';
import * as rateDomainCore from '../rate-domain-core';
import * as rateDomainShell from '../rate-domain-shell';

const here = dirname(fileURLToPath(import.meta.url));
const webSrcDir = resolve(here, '..', '..');

const TARGET_MODULES = [
  {
    relPath: 'lib/discount-verdict-copy.ts',
    expectedShellSymbols: [] as readonly string[],
    expectedCategorySlugSymbols: ['MAX_VALID_VND_PRICE'] as readonly string[],
    expectedListingCurrencySymbols: [] as readonly string[],
    expectedMerchantRiskSymbols: [] as readonly string[],
    expectedRadarClientSymbols: [] as readonly string[],
    expectsRateApiTypeOnly: true,
  },
  {
    relPath: 'components/price-history/PriceHistorySection.tsx',
    expectedShellSymbols: [] as readonly string[],
    expectedCategorySlugSymbols: ['MAX_VALID_VND_PRICE'] as readonly string[],
    expectedListingCurrencySymbols: [
      'resolveListingPriceCurrency',
    ] as readonly string[],
    expectedMerchantRiskSymbols: [] as readonly string[],
    expectedRadarClientSymbols: [] as readonly string[],
    expectsRateApiTypeOnly: false,
  },
  {
    relPath: 'components/leaderboard/ProductOffersExplorer.tsx',
    expectedShellSymbols: [] as readonly string[],
    expectedCategorySlugSymbols: ['MAX_VALID_VND_PRICE'] as readonly string[],
    expectedListingCurrencySymbols: [] as readonly string[],
    expectedMerchantRiskSymbols: [
      'formatMerchantPricingRiskSummaryText',
      'resolveMerchantPricingRisk',
    ] as readonly string[],
    expectedRadarClientSymbols: [] as readonly string[],
    expectsRateApiTypeOnly: false,
  },
  {
    relPath: 'components/home/HeroInspectPanel.tsx',
    expectedShellSymbols: [
      'firstImageUrl',
      'getMasterProductCategorySlug',
      'getMasterProductHref',
      'resolveListingPriceCurrency',
      'usableImageUrls',
    ],
    expectedCategorySlugSymbols: [] as readonly string[],
    expectedListingCurrencySymbols: [] as readonly string[],
    expectedMerchantRiskSymbols: [] as readonly string[],
    expectedRadarClientSymbols: ['getRadarSignal'],
    expectsRateApiTypeOnly: false,
  },
] as const;

const BANNED_RUNTIME_BASES = [
  resolve(webSrcDir, 'lib', 'rate-domain'),
  resolve(webSrcDir, 'lib', 'rate-domain-core'),
  resolve(webSrcDir, 'lib', 'deal-radar'),
] as const;

const RATE_DOMAIN_SHELL_BASE = resolve(webSrcDir, 'lib', 'rate-domain-shell');
const CATEGORY_ENTITY_SLUGS_BASE = resolve(
  webSrcDir,
  'lib',
  'category-entity-slugs'
);
const LISTING_PRICE_CURRENCY_BASE = resolve(
  webSrcDir,
  'lib',
  'listing-price-currency'
);
const MERCHANT_PRICING_RISK_BASE = resolve(
  webSrcDir,
  'lib',
  'merchant-pricing-risk'
);
const DEAL_RADAR_CLIENT_BASE = resolve(webSrcDir, 'lib', 'deal-radar-client');
const RATE_API_BASE = resolve(webSrcDir, 'lib', 'rate-api');

const MODULE_EXTENSIONS = [
  '',
  '.ts',
  '.tsx',
  '.mts',
  '.cts',
  '.js',
  '.jsx',
  '.mjs',
  '.cjs',
] as const;

const IDENT_PATTERN = '[A-Za-z_$][\\w$]*';
const STATIC_IMPORT_EXPORT_FROM_RE = new RegExp(
  String.raw`(?:^|[;\r\n])[ \t]*(import|export)(?:([ \t\r\n]+type(?:(?=[{*])|[ \t\r\n]+(?!from\b)))|[ \t\r\n]+|(?=[{*]))(\{[^}]*\}|\*(?:[ \t\r\n]+as[ \t\r\n]+${IDENT_PATTERN})?|${IDENT_PATTERN}(?:[ \t\r\n]*,[ \t\r\n]*(?:\*[ \t\r\n]+as[ \t\r\n]+${IDENT_PATTERN}|\{[^}]*\}))?)[ \t\r\n]*\bfrom[ \t\r\n]*['"]([^'"]+)['"]`,
  'g'
);
const SIDE_EFFECT_IMPORT_RE =
  /(?:^|[;\r\n])[ \t]*import[ \t\r\n]*['"]([^'"]+)['"]/g;
const DYNAMIC_IMPORT_OR_REQUIRE_RE =
  /\b(?:import|require(?:\.resolve)?|import\.meta\.resolve)[ \t\r\n]*\([ \t\r\n]*['"`]([^'"`]+)['"`]/g;
const TYPE_ONLY_SPECIFIER_RE = new RegExp(
  String.raw`^type[ \t\r\n]+${IDENT_PATTERN}(?:[ \t\r\n]+as[ \t\r\n]+${IDENT_PATTERN})?$`
);
const NAMED_SPECIFIER_RE = new RegExp(
  String.raw`^(?:(type)[ \t\r\n]+)?(${IDENT_PATTERN})(?:[ \t\r\n]+as[ \t\r\n]+${IDENT_PATTERN})?$`
);
const DASH_ENTITY_OR_UNICODE_RE = /[\u2013\u2014]|&[mn]dash;/i;

function stripComments(src: string): string {
  let out = '';
  let i = 0;
  while (i < src.length) {
    const ch = src[i]!;
    const next = src[i + 1];

    if (ch === "'" || ch === '"') {
      const quote = ch;
      out += ch;
      i += 1;
      while (i < src.length) {
        const c = src[i]!;
        out += c;
        i += 1;
        if (c === '\\' && i < src.length) {
          out += src[i]!;
          i += 1;
          continue;
        }
        if (c === quote || c === '\n') break;
      }
      continue;
    }

    if (ch === '`') {
      out += ch;
      i += 1;
      while (i < src.length) {
        const c = src[i]!;
        out += c;
        i += 1;
        if (c === '\\' && i < src.length) {
          out += src[i]!;
          i += 1;
          continue;
        }
        if (c === '`') break;
      }
      continue;
    }

    if (ch === '\\') {
      out += ch;
      if (i + 1 < src.length) {
        out += src[i + 1]!;
        i += 2;
      } else {
        i += 1;
      }
      continue;
    }

    if (ch === '/' && next === '/') {
      i += 2;
      while (i < src.length && src[i] !== '\n') {
        i += 1;
      }
      out += ' ';
      continue;
    }

    if (ch === '/' && next === '*') {
      i += 2;
      let hadNewline = false;
      while (i < src.length && !(src[i] === '*' && src[i + 1] === '/')) {
        if (src[i] === '\n') hadNewline = true;
        i += 1;
      }
      if (i < src.length) i += 2;
      out += hadNewline ? '\n' : ' ';
      continue;
    }

    out += ch;
    i += 1;
  }
  return out;
}

function resolveModuleBase(
  specifier: string,
  importerFullPath: string
): string | null {
  let resolved: string | null = null;
  if (specifier.startsWith('@/')) {
    resolved = resolve(webSrcDir, specifier.slice(2));
  } else if (specifier.startsWith('.')) {
    resolved = resolve(dirname(importerFullPath), specifier);
  }
  if (!resolved) return null;
  for (const ext of MODULE_EXTENSIONS) {
    if (ext && resolved.endsWith(ext)) {
      return resolved.slice(0, -ext.length);
    }
  }
  return resolved;
}

function matchesBase(
  specifier: string,
  importerFullPath: string,
  targetBase: string
): boolean {
  return resolveModuleBase(specifier, importerFullPath) === targetBase;
}

function isClauseAllTypeOnly(clause: string): boolean {
  const trimmed = clause.trim();
  if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) {
    return false;
  }
  const inner = trimmed.slice(1, -1).trim();
  if (!inner) {
    return false;
  }
  const parts = inner
    .split(',')
    .map((part) => part.trim())
    .filter(Boolean);
  return (
    parts.length > 0 && parts.every((part) => TYPE_ONLY_SPECIFIER_RE.test(part))
  );
}

function collectRuntimeBindings(clause: string): string[] {
  const trimmed = clause.trim();
  if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) {
    return [];
  }
  const inner = trimmed.slice(1, -1).trim();
  if (!inner) return [];
  const names: string[] = [];
  for (const part of inner.split(',')) {
    const item = part.trim();
    if (!item) continue;
    const match = NAMED_SPECIFIER_RE.exec(item);
    if (!match) continue;
    const isType = Boolean(match[1]);
    const importedName = match[2];
    if (!isType && importedName) {
      names.push(importedName);
    }
  }
  return names;
}

function findBannedRuntimeImports(
  importerFullPath: string,
  rawSrc: string,
  bannedBases: readonly string[] = BANNED_RUNTIME_BASES
): string[] {
  const code = stripComments(rawSrc);
  const violations: string[] = [];

  for (const match of code.matchAll(STATIC_IMPORT_EXPORT_FROM_RE)) {
    const keyword = match[1]!;
    const isTopLevelType = Boolean(match[2]);
    const clause = match[3] ?? '';
    const specifier = match[4] ?? '';
    const matchedBase = bannedBases.find((base) =>
      matchesBase(specifier, importerFullPath, base)
    );
    if (!matchedBase) continue;
    if (isTopLevelType || isClauseAllTypeOnly(clause)) continue;
    violations.push(`${keyword} ${clause.trim()} from '${specifier}'`);
  }

  for (const match of code.matchAll(SIDE_EFFECT_IMPORT_RE)) {
    const specifier = match[1] ?? '';
    const matchedBase = bannedBases.find((base) =>
      matchesBase(specifier, importerFullPath, base)
    );
    if (matchedBase) {
      violations.push(`import '${specifier}'`);
    }
  }

  for (const match of code.matchAll(DYNAMIC_IMPORT_OR_REQUIRE_RE)) {
    const specifier = match[1] ?? '';
    const matchedBase = bannedBases.find((base) =>
      matchesBase(specifier, importerFullPath, base)
    );
    if (matchedBase) {
      violations.push(`dynamic(${specifier})`);
    }
  }

  return violations;
}

function collectRuntimeImportedSymbolsFrom(
  importerFullPath: string,
  rawSrc: string,
  targetBase: string
): Set<string> {
  const code = stripComments(rawSrc);
  const symbols = new Set<string>();
  for (const match of code.matchAll(STATIC_IMPORT_EXPORT_FROM_RE)) {
    const keyword = match[1]!;
    const isTopLevelType = Boolean(match[2]);
    const clause = match[3] ?? '';
    const specifier = match[4] ?? '';
    if (keyword !== 'import' || isTopLevelType) continue;
    if (!matchesBase(specifier, importerFullPath, targetBase)) continue;
    for (const sym of collectRuntimeBindings(clause)) {
      symbols.add(sym);
    }
  }
  return symbols;
}

describe('client-rate-domain-shell-guards (DOS/Rate#3992)', () => {
  test('bans runtime imports from rate-domain, rate-domain-core, and deal-radar in all 4 target modules', () => {
    for (const target of TARGET_MODULES) {
      const fullPath = join(webSrcDir, target.relPath);
      const src = readFileSync(fullPath, 'utf8');
      const violations = findBannedRuntimeImports(fullPath, src);
      assert.deepEqual(
        violations,
        [],
        `${target.relPath} must not have runtime imports from @/lib/rate-domain, @/lib/rate-domain-core, or @/lib/deal-radar (DOS/Rate#3992): ${violations.join('; ')}`
      );

      if (target.expectedShellSymbols.length === 0) {
        const shellViolations = findBannedRuntimeImports(fullPath, src, [
          RATE_DOMAIN_SHELL_BASE,
        ]);
        assert.deepEqual(
          shellViolations,
          [],
          `${target.relPath} must not have runtime imports from @/lib/rate-domain-shell: ${shellViolations.join('; ')}`
        );
      } else {
        const shellSymbols = collectRuntimeImportedSymbolsFrom(
          fullPath,
          src,
          RATE_DOMAIN_SHELL_BASE
        );
        for (const expected of target.expectedShellSymbols) {
          assert.ok(
            shellSymbols.has(expected),
            `${target.relPath} must import ${expected} from @/lib/rate-domain-shell`
          );
        }
      }

      const categorySlugSymbols = collectRuntimeImportedSymbolsFrom(
        fullPath,
        src,
        CATEGORY_ENTITY_SLUGS_BASE
      );
      for (const expected of target.expectedCategorySlugSymbols) {
        assert.ok(
          categorySlugSymbols.has(expected),
          `${target.relPath} must import ${expected} from @/lib/category-entity-slugs`
        );
      }

      const listingCurrencySymbols = collectRuntimeImportedSymbolsFrom(
        fullPath,
        src,
        LISTING_PRICE_CURRENCY_BASE
      );
      for (const expected of target.expectedListingCurrencySymbols) {
        assert.ok(
          listingCurrencySymbols.has(expected),
          `${target.relPath} must import ${expected} from @/lib/listing-price-currency`
        );
      }

      const merchantRiskSymbols = collectRuntimeImportedSymbolsFrom(
        fullPath,
        src,
        MERCHANT_PRICING_RISK_BASE
      );
      for (const expected of target.expectedMerchantRiskSymbols) {
        assert.ok(
          merchantRiskSymbols.has(expected),
          `${target.relPath} must import ${expected} from @/lib/merchant-pricing-risk`
        );
      }

      const radarClientSymbols = collectRuntimeImportedSymbolsFrom(
        fullPath,
        src,
        DEAL_RADAR_CLIENT_BASE
      );
      for (const expected of target.expectedRadarClientSymbols) {
        assert.ok(
          radarClientSymbols.has(expected),
          `${target.relPath} must import ${expected} from @/lib/deal-radar-client`
        );
      }

      if (target.expectsRateApiTypeOnly) {
        const rateApiViolations = findBannedRuntimeImports(fullPath, src, [
          RATE_API_BASE,
        ]);
        assert.deepEqual(
          rateApiViolations,
          [],
          `${target.relPath} must keep @/lib/rate-api strictly type-only: ${rateApiViolations.join('; ')}`
        );
        assert.match(
          stripComments(src),
          /\bimport\s+type\s*\{\s*OfferDiscountAnalysis\s*\}\s*from\s*['"]@\/lib\/rate-api['"]/,
          `${target.relPath} must keep import type { OfferDiscountAnalysis } from '@/lib/rate-api'`
        );
      }

      assert.equal(
        DASH_ENTITY_OR_UNICODE_RE.test(src),
        false,
        `${target.relPath} must contain zero em-dashes, en-dashes, or HTML dash entities`
      );
    }

    const selfSrc = readFileSync(fileURLToPath(import.meta.url), 'utf8');
    assert.equal(
      DASH_ENTITY_OR_UNICODE_RE.test(selfSrc),
      false,
      'client-rate-domain-shell-guards.test.ts must contain zero em-dashes, en-dashes, or HTML dash entities'
    );
  });

  test('shell and deal-radar-client runtime exports are identical to their barrel re-exports', () => {
    assert.strictEqual(
      rateDomainShell.MAX_VALID_VND_PRICE,
      rateDomain.MAX_VALID_VND_PRICE
    );
    assert.strictEqual(
      rateDomainShell.MAX_VALID_VND_PRICE,
      rateDomainCore.MAX_VALID_VND_PRICE
    );
    assert.strictEqual(
      rateDomainShell.resolveListingPriceCurrency,
      rateDomain.resolveListingPriceCurrency
    );
    assert.strictEqual(
      rateDomainShell.getMasterProductCategorySlug,
      rateDomain.getMasterProductCategorySlug
    );
    assert.strictEqual(
      rateDomainShell.getMasterProductHref,
      rateDomain.getMasterProductHref
    );
    assert.strictEqual(
      rateDomainShell.firstImageUrl,
      rateDomainCore.firstImageUrl
    );
    assert.strictEqual(
      rateDomainShell.usableImageUrls,
      rateDomainCore.usableImageUrls
    );
    assert.strictEqual(
      dealRadarClient.getRadarSignal,
      dealRadar.getRadarSignal
    );
  });

  test('detector self-test catches runtime imports while permitting type-only imports and comments', () => {
    const fakeImporter = join(webSrcDir, 'components/home/FakePanel.tsx');

    const allowedFixtures = [
      "import type { OfferDiscountAnalysis, UrlInspectionResult } from '@/lib/rate-domain';",
      "import type\n  { OfferDiscountAnalysis } from '@/lib/rate-domain';",
      "import type{ OfferDiscountAnalysis } from '@/lib/rate-domain';",
      "import type * as DomainTypes from '@/lib/rate-domain';",
      "import type DefaultType from '@/lib/rate-domain';",
      "import { type OfferDiscountAnalysis, type MerchantOffer } from '@/lib/rate-domain';",
      "export type { UrlInspectionResult } from '@/lib/rate-domain';",
      "export type * from '@/lib/rate-domain';",
      "import { MAX_VALID_VND_PRICE } from '@/lib/rate-domain-shell';",
      "import { getRadarSignal } from '@/lib/deal-radar-client';",
      "// import { MAX_VALID_VND_PRICE } from '@/lib/rate-domain';",
      "/* import { getRadarSignal } from '@/lib/deal-radar'; */",
    ];
    for (const fixture of allowedFixtures) {
      assert.deepEqual(
        findBannedRuntimeImports(fakeImporter, fixture),
        [],
        `Expected fixture to be allowed: ${fixture}`
      );
    }

    const forbiddenFixtures = [
      "import { MAX_VALID_VND_PRICE } from '@/lib/rate-domain';",
      "import  { MAX_VALID_VND_PRICE } from '@/lib/rate-domain';",
      "import\n  { MAX_VALID_VND_PRICE } from '@/lib/rate-domain';",
      "import /* comment */ { MAX_VALID_VND_PRICE } from '@/lib/rate-domain';",
      "import{ MAX_VALID_VND_PRICE } from '@/lib/rate-domain';",
      "import { MAX_VALID_VND_PRICE, type MerchantOffer } from '@/lib/rate-domain';",
      "import { MAX_VALID_VND_PRICE as M, type MerchantOffer } from '@/lib/rate-domain';",
      "import {} from '@/lib/rate-domain';",
      "import type from '@/lib/rate-domain';",
      "import type, { OfferDiscountAnalysis } from '@/lib/rate-domain';",
      "import { firstImageUrl } from '@/lib/rate-domain-core';",
      "import { getRadarSignal } from '@/lib/deal-radar';",
      "import * as domain from '@/lib/rate-domain';",
      "import* as domain from '@/lib/rate-domain';",
      "import domain from '../../lib/rate-domain';",
      "import   domain, { MAX_VALID_VND_PRICE } from '@/lib/rate-domain';",
      "import '../../lib/rate-domain-core';",
      "export { MAX_VALID_VND_PRICE } from '@/lib/rate-domain';",
      "export  * from '@/lib/rate-domain';",
      "export*from '@/lib/rate-domain';",
      "const mod = await import('@/lib/deal-radar');",
      "const core = require('@/lib/rate-domain-core');",
    ];
    for (const fixture of forbiddenFixtures) {
      const found = findBannedRuntimeImports(fakeImporter, fixture);
      assert.ok(
        found.length > 0,
        `Expected fixture to be rejected: ${fixture}`
      );
    }

    // Verify rate-api type-only guard rejects all runtime forms while allowing type-only.
    assert.deepEqual(
      findBannedRuntimeImports(
        fakeImporter,
        "import type { OfferDiscountAnalysis } from '@/lib/rate-api';",
        [RATE_API_BASE]
      ),
      []
    );
    for (const badRateApi of [
      "import api from '@/lib/rate-api';",
      "import * as api from '@/lib/rate-api';",
      "import '@/lib/rate-api';",
      "export { fetchMasterProduct } from '@/lib/rate-api';",
      "const api = await import('@/lib/rate-api');",
    ]) {
      assert.ok(
        findBannedRuntimeImports(fakeImporter, badRateApi, [RATE_API_BASE])
          .length > 0,
        `Expected rate-api runtime fixture to be rejected: ${badRateApi}`
      );
    }
  });
});
