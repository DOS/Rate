import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { parseSync } from '@swc/core';
import * as rateDomain from '../../../lib/rate-domain';
import * as rateDomainCore from '../../../lib/rate-domain-core';
import * as reviewScoring from '../../../lib/review-scoring';

const here = dirname(fileURLToPath(import.meta.url));
const webSrcDir = join(here, '..', '..', '..');

const TARGET_FILES = [
  {
    rel: 'components/reviews/JReviewsSection.tsx',
    expectedScoringSpecifier: '@/lib/review-scoring',
    expectedSymbols: [
      'addReviewStarCounts',
      'computeCombinedDualScore',
      'computeJReviewsWeight',
      'computeReviewStarCounts',
      'computeWilsonLowerBound',
      'detectStarDistributionAnomaly',
      'evaluateReviewTrustAssessment',
      'resolveReviewExpertRating5',
      'sanitizeReviewImages',
    ],
  },
  {
    rel: 'components/reviews/JReviewsSsrFacade.tsx',
    expectedScoringSpecifier: '@/lib/review-scoring',
    expectedSymbols: [
      'computeCombinedDualScore',
      'computeReviewStarCounts',
      'computeWilsonLowerBound',
      'detectStarDistributionAnomaly',
      'evaluateReviewTrustAssessment',
      'resolveReviewExpertRating5',
      'sanitizeReviewImages',
    ],
  },
  {
    rel: 'lib/review-display.ts',
    expectedScoringSpecifier: './review-scoring',
    expectedSymbols: ['REVIEW_REPORT_REASONS'],
  },
  {
    rel: 'lib/review-scoring.ts',
    expectedScoringSpecifier: null,
    expectedSymbols: [],
  },
] as const;

const FORBIDDEN_DOMAIN_SPECIFIER_RE =
  /(?:^|\/)rate-(?:domain(?:-core)?|api)(?:\.[cm]?[jt]sx?)?$|(?:^|\/|@)supabase(?:\/|-|\.[cm]?[jt]sx?$|$)|^node:/i;

interface RuntimeImportRecord {
  readonly specifier: string;
  readonly importedNames: readonly string[];
}

function isAstNode(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function readStaticStringArg(arg: unknown): string | null {
  if (!isAstNode(arg)) return null;
  const expr = isAstNode(arg.expression) ? arg.expression : arg;
  if (expr.type === 'StringLiteral' && typeof expr.value === 'string') {
    return expr.value;
  }
  if (
    expr.type === 'TemplateLiteral' &&
    Array.isArray(expr.expressions) &&
    expr.expressions.length === 0 &&
    Array.isArray(expr.quasis) &&
    expr.quasis.length === 1 &&
    isAstNode(expr.quasis[0])
  ) {
    const cooked = expr.quasis[0].cooked;
    const raw = expr.quasis[0].raw;
    if (typeof cooked === 'string') return cooked;
    if (typeof raw === 'string') return raw;
  }
  return null;
}

function readIdentifierOrLiteralName(node: unknown): string | null {
  if (!isAstNode(node)) return null;
  if (
    (node.type === 'Identifier' || node.type === 'StringLiteral') &&
    typeof node.value === 'string'
  ) {
    return node.value;
  }
  return null;
}

/**
 * Parses TypeScript/TSX source via SWC and collects every runtime module
 * specifier (static imports, re-exports, `import = require(...)`, dynamic
 * `import(...)`, `require(...)`, and `require.resolve(...)`), ignoring pure
 * type-only imports/re-exports and comments/regexes/strings.
 */
function collectRuntimeImports(
  source: string,
  tsx = true
): RuntimeImportRecord[] {
  const ast = parseSync(source, {
    syntax: 'typescript',
    tsx,
    decorators: false,
    dynamicImport: true,
  });
  const found: RuntimeImportRecord[] = [];

  const visit = (node: unknown): void => {
    if (Array.isArray(node)) {
      for (const item of node) visit(item);
      return;
    }
    if (!isAstNode(node)) return;

    const nodeType = node.type;

    if (nodeType === 'ImportDeclaration') {
      const sourceNode = node.source;
      const specifier =
        isAstNode(sourceNode) && typeof sourceNode.value === 'string'
          ? sourceNode.value
          : null;
      if (specifier && node.typeOnly !== true) {
        const specifiers = Array.isArray(node.specifiers)
          ? node.specifiers
          : [];
        if (specifiers.length === 0) {
          found.push({ specifier, importedNames: [] });
        } else {
          const runtimeNames: string[] = [];
          let hasRuntimeBinding = false;
          for (const spec of specifiers) {
            if (!isAstNode(spec)) continue;
            if (spec.type === 'ImportSpecifier') {
              if (spec.isTypeOnly === true) continue;
              hasRuntimeBinding = true;
              const name =
                readIdentifierOrLiteralName(spec.imported) ??
                readIdentifierOrLiteralName(spec.local);
              if (name) runtimeNames.push(name);
            } else if (
              spec.type === 'ImportDefaultSpecifier' ||
              spec.type === 'ImportNamespaceSpecifier'
            ) {
              hasRuntimeBinding = true;
              const localName = readIdentifierOrLiteralName(spec.local);
              if (localName) runtimeNames.push(localName);
            }
          }
          if (hasRuntimeBinding) {
            found.push({ specifier, importedNames: runtimeNames });
          }
        }
      }
      return;
    }

    if (nodeType === 'ExportNamedDeclaration') {
      const sourceNode = node.source;
      const specifier =
        isAstNode(sourceNode) && typeof sourceNode.value === 'string'
          ? sourceNode.value
          : null;
      if (specifier && node.typeOnly !== true) {
        const specifiers = Array.isArray(node.specifiers)
          ? node.specifiers
          : [];
        const hasRuntimeSpec =
          specifiers.length === 0 ||
          specifiers.some(
            (spec) => isAstNode(spec) && spec.isTypeOnly !== true
          );
        if (hasRuntimeSpec) {
          found.push({ specifier, importedNames: [] });
        }
      }
      if (node.declaration) {
        visit(node.declaration);
      }
      return;
    }

    if (nodeType === 'ExportAllDeclaration') {
      const sourceNode = node.source;
      const specifier =
        isAstNode(sourceNode) && typeof sourceNode.value === 'string'
          ? sourceNode.value
          : null;
      if (specifier && node.typeOnly !== true) {
        found.push({ specifier, importedNames: [] });
      }
      return;
    }

    if (nodeType === 'TsImportEqualsDeclaration') {
      const moduleRef = node.moduleRef;
      if (
        node.isTypeOnly !== true &&
        isAstNode(moduleRef) &&
        moduleRef.type === 'TsExternalModuleReference' &&
        isAstNode(moduleRef.expression) &&
        typeof moduleRef.expression.value === 'string'
      ) {
        found.push({
          specifier: moduleRef.expression.value,
          importedNames: [],
        });
      }
      return;
    }

    if (nodeType === 'CallExpression') {
      const callee = node.callee;
      const args = Array.isArray(node.arguments) ? node.arguments : [];
      const isDynamicImport = isAstNode(callee) && callee.type === 'Import';
      const isRequire =
        isAstNode(callee) &&
        callee.type === 'Identifier' &&
        callee.value === 'require';
      const isRequireResolve =
        isAstNode(callee) &&
        callee.type === 'MemberExpression' &&
        isAstNode(callee.object) &&
        callee.object.type === 'Identifier' &&
        callee.object.value === 'require' &&
        isAstNode(callee.property) &&
        callee.property.type === 'Identifier' &&
        callee.property.value === 'resolve';
      if (
        (isDynamicImport || isRequire || isRequireResolve) &&
        args.length > 0
      ) {
        const specifier = readStaticStringArg(args[0]);
        if (specifier) {
          found.push({ specifier, importedNames: [] });
        }
      }
    }

    for (const key of Object.keys(node)) {
      if (key === 'span') continue;
      visit(node[key]);
    }
  };

  visit(ast);
  return found;
}

class CustomReviewRecord {
  expert_rating = 9.0;
  rating_star = 5;
}

describe('JReviews review-scoring slice & zero rate-domain runtime import guards (DOS/Rate#4027)', () => {
  it('bans runtime imports of rate-domain, rate-domain-core, rate-api, Supabase, and node:* across JReviewsSection, JReviewsSsrFacade, review-display, and review-scoring', () => {
    for (const target of TARGET_FILES) {
      const absPath = join(webSrcDir, target.rel);
      const src = readFileSync(absPath, 'utf8');
      const runtimeImports = collectRuntimeImports(
        src,
        target.rel.endsWith('.tsx')
      );

      const forbidden = runtimeImports
        .map((rec) => rec.specifier)
        .filter((spec) => FORBIDDEN_DOMAIN_SPECIFIER_RE.test(spec));
      assert.deepEqual(
        forbidden,
        [],
        `${target.rel} must not have runtime imports from rate-domain / rate-domain-core / rate-api / supabase / node:*`
      );

      if (target.expectedScoringSpecifier) {
        const importedNames = new Set(
          runtimeImports
            .filter((rec) => rec.specifier === target.expectedScoringSpecifier)
            .flatMap((rec) => rec.importedNames)
        );
        for (const sym of target.expectedSymbols) {
          assert.ok(
            importedNames.has(sym),
            `Expected ${target.rel} to runtime-import ${sym} from ${target.expectedScoringSpecifier}`
          );
        }
      }
    }
  });

  it('keeps review-scoring.ts formatted cleanly without em/en-dashes, unbounded spreads, or stateful global .test()', () => {
    const src = readFileSync(join(webSrcDir, 'lib/review-scoring.ts'), 'utf8');
    assert.doesNotMatch(src, /[\u2013\u2014]|&mdash;/);
    assert.doesNotMatch(src, /Math\.(?:min|max)\(\s*\.\.\./);
    assert.doesNotMatch(src, /\.push\(\s*\.\.\./);
    assert.doesNotMatch(src, /\/[^/\n]+\/[a-z]*g[a-z]*\.test\(/);
  });

  it('verifies strict re-export reference identity between review-scoring.ts, rate-domain-core.ts, and rate-domain.ts', () => {
    const coreMovedSymbols = [
      'REVIEW_REPORT_REASONS',
      'REVIEW_IMAGE_HOST_ALLOWLIST',
      'isAllowedReviewImageHost',
      'toSafeNonNegativeVoteCount',
      'stripTrailingReviewPunctuation',
      'computeReviewStarCounts',
      'addReviewStarCounts',
      'computeWilsonLowerBound',
      'evaluateReviewTrustAssessment',
      'computeCombinedDualScore',
      'detectStarDistributionAnomaly',
      'computeJReviewsWeight',
      'sanitizeReviewImages',
      'resolveReviewExpertRating5',
    ] as const;

    for (const sym of coreMovedSymbols) {
      assert.strictEqual(
        reviewScoring[sym],
        rateDomainCore[sym],
        `review-scoring.${sym} must be strictly identical to rate-domain-core.${sym}`
      );
    }

    const domainReExportedSymbols = [
      'REVIEW_REPORT_REASONS',
      'REVIEW_IMAGE_HOST_ALLOWLIST',
      'isAllowedReviewImageHost',
      'computeReviewStarCounts',
      'addReviewStarCounts',
      'computeWilsonLowerBound',
      'evaluateReviewTrustAssessment',
      'computeCombinedDualScore',
      'detectStarDistributionAnomaly',
      'computeJReviewsWeight',
      'sanitizeReviewImages',
    ] as const;

    for (const sym of domainReExportedSymbols) {
      assert.strictEqual(
        reviewScoring[sym],
        rateDomain[sym],
        `review-scoring.${sym} must be strictly identical to rate-domain.${sym}`
      );
    }
  });

  it('matches resolveCompareExpertRating5 with exact 2-decimal parity across all edge and adversarial inputs', () => {
    const values: Array<number | string | null | undefined> = [
      8.7,
      8.75,
      8.6,
      4.37,
      4.35,
      4.345,
      5,
      10,
      92,
      92.5,
      100,
      0.001,
      0,
      -0,
      -1,
      -8.5,
      100.1,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      null,
      undefined,
      '',
      '   ',
      '8.7',
      '8,7',
      ' 92.5 ',
      '4.37',
      '0x5',
      '0b101',
      '8.7\uD800',
      '8\u0000.7',
      '1e309',
    ];

    for (const expert_rating of values) {
      const actual = reviewScoring.resolveReviewExpertRating5({
        expert_rating,
      });
      const expected = rateDomain.resolveCompareExpertRating5({
        expert_rating: expert_rating as number | null,
      });
      assert.equal(
        Object.is(actual, expected),
        true,
        `Parity mismatch for expert_rating=${String(expert_rating)}: got ${String(actual)}, expected ${String(expected)}`
      );
    }

    // Explicit spot checks for 2-decimal precision
    assert.equal(
      reviewScoring.resolveReviewExpertRating5({ expert_rating: 8.7 }),
      4.35
    );
    assert.equal(
      reviewScoring.resolveReviewExpertRating5({ expert_rating: 8.75 }),
      4.38
    );
    assert.equal(
      reviewScoring.resolveReviewExpertRating5({ expert_rating: 4.37 }),
      4.37
    );
    assert.equal(
      reviewScoring.resolveReviewExpertRating5({ expert_rating: 92.5 }),
      4.63
    );

    // Null-prototype plain record
    const nullProto = Object.assign(
      Object.create(null) as Record<string, unknown>,
      {
        expert_rating: 8.7,
      }
    );
    assert.equal(
      reviewScoring.resolveReviewExpertRating5(nullProto),
      rateDomain.resolveCompareExpertRating5(nullProto)
    );
    assert.equal(reviewScoring.resolveReviewExpertRating5(nullProto), 4.35);

    // Non-plain records & revoked Proxy
    const rev = Proxy.revocable({ expert_rating: 8.7 }, {});
    rev.revoke();
    for (const bad of [
      null,
      undefined,
      42,
      '8.7',
      [],
      new Date(),
      new Map(),
      new Set(),
      /8.7/,
      new CustomReviewRecord(),
      rev.proxy,
    ]) {
      assert.equal(
        reviewScoring.resolveReviewExpertRating5(bad as never),
        null
      );
    }

    // Prototype pollution defense
    const protoKey = 'expert_rating';
    Object.defineProperty(Object.prototype, protoKey, {
      configurable: true,
      get() {
        return 9.4;
      },
    });
    try {
      assert.equal(reviewScoring.resolveReviewExpertRating5({}), null);
    } finally {
      delete (Object.prototype as Record<string, unknown>)[protoKey];
    }
  });

  it('handles adversarial NaN/Infinity, empty/sparse arrays, lone surrogates, and URL allowlist checks safely', () => {
    // Empty and sparse arrays
    assert.deepEqual(reviewScoring.computeReviewStarCounts([]), {
      1: 0,
      2: 0,
      3: 0,
      4: 0,
      5: 0,
      total: 0,
    });
    const sparse = new Array(50) as Array<{ rating_star: number }>;
    sparse[0] = { rating_star: 5 };
    sparse[10] = { rating_star: Number.NaN };
    sparse[20] = { rating_star: Number.POSITIVE_INFINITY };
    sparse[30] = { rating_star: -3 };
    sparse[40] = { rating_star: 4.4 };
    assert.deepEqual(reviewScoring.computeReviewStarCounts(sparse), {
      1: 0,
      2: 0,
      3: 0,
      4: 1,
      5: 1,
      total: 2,
    });

    // addReviewStarCounts with NaN / Infinity / negatives / -0
    assert.deepEqual(
      reviewScoring.addReviewStarCounts(
        {
          1: Number.NaN,
          2: Number.POSITIVE_INFINITY,
          3: -0,
          4: -5,
          5: 2,
          total: 2,
        },
        {
          1: 1,
          2: 3,
          3: 0,
          4: 1,
          5: Number.NEGATIVE_INFINITY,
          total: 4,
        }
      ),
      { 1: 1, 2: 3, 3: 0, 4: 0, 5: 2, total: 6 }
    );

    // computeWilsonLowerBound with NaN / Infinity / 0
    assert.equal(reviewScoring.computeWilsonLowerBound(0, 0), 0);
    assert.equal(
      reviewScoring.computeWilsonLowerBound(
        Number.NaN,
        Number.POSITIVE_INFINITY
      ),
      0
    );
    assert.equal(
      reviewScoring.computeWilsonLowerBound(10, 0, Number.NaN) > 0,
      true
    );

    // computeCombinedDualScore with NaN / Infinity / out-of-range
    const badDual = reviewScoring.computeCombinedDualScore({
      userScore: Number.NaN,
      expertScore: Number.POSITIVE_INFINITY,
      userConfidence: Number.NEGATIVE_INFINITY,
      fallbackAverage: -0,
    });
    assert.equal(badDual.blendMode, 'insufficient_data');
    assert.equal(Object.is(badDual.overall, 0), true);

    // computeJReviewsWeight with NaN / Infinity / lone surrogates
    assert.equal(
      reviewScoring.computeJReviewsWeight({
        upvotes: Number.POSITIVE_INFINITY,
        downvotes: Number.NaN,
        reports: Number.NEGATIVE_INFINITY,
        flagCategory: 'authentic',
      }),
      1
    );
    assert.equal(reviewScoring.toSafeNonNegativeVoteCount('12\uD800'), 0);
    assert.equal(
      reviewScoring.stripTrailingReviewPunctuation('Pin\uD800 tốt!!!  '),
      'Pin tốt'
    );

    // evaluateReviewTrustAssessment with lone surrogates in comment, verdict, points
    const trust = reviewScoring.evaluateReviewTrustAssessment(
      {
        rating_star: 5,
        comment: 'Pin\uD800 5000mAh dùng thực tế 2 ngày rất mượt\uDC00.',
        reviewer_type: 'user',
        upvotes: 3,
        downvotes: 0,
        report_count: 0,
        flag_category: 'authentic',
        verdict: 'authentic',
        include_in_rating: true,
        signals: null,
      },
      {
        verdict: 'Đáng mua\uD800',
        points: ['Màn đẹp\uDC00', { body: 'Pin trâu\uD800', kind: 'pro' }],
      }
    );
    assert.equal(trust.authenticity, 'genuine');
    assert.equal(trust.routesTo, 'product');
    assert.ok(trust.breakdown.weight > 0);

    // detectStarDistributionAnomaly with empty & adversarial entries
    assert.equal(
      reviewScoring.detectStarDistributionAnomaly([]).isAnomalous,
      false
    );
    assert.equal(
      reviewScoring.detectStarDistributionAnomaly([
        {
          rating_star: Number.NaN,
          comment: '\uD800',
          flag_category: 'authentic',
        },
        { rating_star: 5, comment: 'Ok\uD800', flag_category: 'authentic' },
      ]).isAnomalous,
      false
    );

    // URL allowlist & sanitizeReviewImages checks
    assert.equal(
      reviewScoring.isAllowedReviewImageHost('susercontent.com'),
      true
    );
    assert.equal(
      reviewScoring.isAllowedReviewImageHost('down-vn.img.susercontent.com'),
      true
    );
    assert.equal(reviewScoring.isAllowedReviewImageHost('cf.shopee.vn'), true);
    assert.equal(
      reviewScoring.isAllowedReviewImageHost('salt.tikicdn.com'),
      true
    );
    assert.equal(
      reviewScoring.isAllowedReviewImageHost(
        'gulptwduchsjcsbndmua.supabase.co'
      ),
      true
    );
    assert.equal(
      reviewScoring.isAllowedReviewImageHost('evil-susercontent.com'),
      false
    );
    assert.equal(
      reviewScoring.isAllowedReviewImageHost('susercontent.com.evil.com'),
      false
    );
    assert.equal(
      reviewScoring.isAllowedReviewImageHost('.susercontent.com'),
      false
    );
    assert.equal(
      reviewScoring.isAllowedReviewImageHost('cf..shopee.vn'),
      false
    );
    assert.equal(
      reviewScoring.isAllowedReviewImageHost('cf.shopee.vn\uD800'),
      false
    );

    const sanitized = reviewScoring.sanitizeReviewImages([
      'http://cf.shopee.vn/file/insecure.jpg',
      'https://user:pass@cf.shopee.vn/file/creds.jpg',
      'https://cf.shopee.vn:8443/file/port.jpg',
      'https://evil.example.com/file/x.jpg',
      'https://cf.shopee.vn/file/lone\uD800.jpg',
      'https://cf.shopee.vn/file/ctrl\u0007.jpg',
      'https://cf.shopee.vn/file/1.jpg',
      'https://cf.shopee.vn/file/1.jpg',
      'https://down-vn.img.susercontent.com/file/2.jpg',
      'https://salt.tikicdn.com/ts/review/3.jpg',
      'https://gulptwduchsjcsbndmua.supabase.co/storage/v1/object/public/a/4.jpg',
      'https://oyajkbadsykigtfrpdpg.supabase.co/storage/v1/object/public/a/5.jpg',
      'https://cf.shopee.vn/file/6.jpg',
      'https://cf.shopee.vn/file/7-over-cap.jpg',
    ]);
    assert.deepEqual(sanitized, [
      'https://cf.shopee.vn/file/1.jpg',
      'https://down-vn.img.susercontent.com/file/2.jpg',
      'https://salt.tikicdn.com/ts/review/3.jpg',
      'https://gulptwduchsjcsbndmua.supabase.co/storage/v1/object/public/a/4.jpg',
      'https://oyajkbadsykigtfrpdpg.supabase.co/storage/v1/object/public/a/5.jpg',
      'https://cf.shopee.vn/file/6.jpg',
    ]);
  });

  it('self-tests the SWC AST collector against static, dynamic, require, re-export, and type-only imports', () => {
    const runtimeSamples = [
      `import { sanitizeReviewImages } from '@/lib/rate-domain';`,
      `import { REVIEW_REPORT_REASONS } from '@/lib/rate-domain-core';`,
      `import { type ReviewItem, computeReviewStarCounts } from '@/lib/rate-domain';`,
      `import '@/lib/rate-domain';`,
      `export { computeWilsonLowerBound } from '@/lib/rate-domain-core';`,
      `export * from '@/lib/rate-domain';`,
      `const mod = require('@/lib/rate-domain-core');`,
      `const p = require.resolve('@/lib/rate-domain');`,
      `async function load() { return import('@/lib/rate-domain'); }`,
      `import domain = require('@/lib/rate-domain');`,
      `import { createClient } from '@supabase/supabase-js';`,
      `import { createServerClient } from '@supabase/ssr';`,
      `import '@/lib/supabase.ts';`,
    ];

    for (const sample of runtimeSamples) {
      const found = collectRuntimeImports(sample, true).filter((r) =>
        FORBIDDEN_DOMAIN_SPECIFIER_RE.test(r.specifier)
      );
      assert.ok(
        found.length > 0,
        `AST collector must detect forbidden runtime import in: ${sample}`
      );
    }

    const typeOnlySamples = [
      `import type { ReviewAnalysisSummary } from '@/lib/rate-domain';`,
      `import type { CanonicalCategorySlug } from '@/lib/rate-domain-core';`,
      `import { type ReviewItem, type ReviewStarTier } from '@/lib/rate-domain';`,
      `export type { ReviewItem } from '@/lib/rate-domain-core';`,
      `// import { computeReviewStarCounts } from '@/lib/rate-domain';`,
      `const note = "from '@/lib/rate-domain-core'";`,
    ];

    for (const sample of typeOnlySamples) {
      const found = collectRuntimeImports(sample, true).filter((r) =>
        FORBIDDEN_DOMAIN_SPECIFIER_RE.test(r.specifier)
      );
      assert.deepEqual(
        found,
        [],
        `AST collector must ignore type-only/comment/string sample: ${sample}`
      );
    }
  });
});
