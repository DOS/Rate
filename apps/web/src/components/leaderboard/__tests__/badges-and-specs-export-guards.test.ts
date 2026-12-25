import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import Module from 'node:module';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createTranslator, NextIntlClientProvider } from 'next-intl';
import enMessages from '../../../../locales/en.json';
import {
  buildProductSpecExportRows,
  buildSpecsCsvContent,
  buildSpecsJsonPayload,
  formatPositiveSpecMetric,
  formatSpecsMarkdownTable,
  sanitizeSpecDownloadSlug,
  sanitizeSpecExportText,
  type SpecExportRow,
} from '../ProductSpecsExportToolbar';
import type { ProductLeaderboardBadgeInfo } from '@/lib/leaderboard-engine';
import type { KeySpecs, ProductSpecifications } from '@repo/shared-data';

let badgesModPromise: Promise<
  typeof import('../ProductLeaderboardBadges')
> | null = null;

function loadBadgesModule(): Promise<
  typeof import('../ProductLeaderboardBadges')
> {
  if (!badgesModPromise) {
    badgesModPromise = (async () => {
      const origLoad = (
        Module as unknown as {
          _load: (req: string, parent: unknown, isMain: boolean) => unknown;
        }
      )._load;
      (
        Module as unknown as {
          _load: (req: string, parent: unknown, isMain: boolean) => unknown;
        }
      )._load = function (req: string, parent: unknown, isMain: boolean) {
        if (req === 'next-intl/server') {
          return {
            getTranslations: async ({
              locale,
              namespace,
            }: {
              locale: string;
              namespace: string;
            }) =>
              createTranslator({
                locale,
                messages: enMessages as unknown as Record<string, unknown>,
                namespace,
              }),
          };
        }
        return origLoad.call(this, req, parent, isMain);
      };
      try {
        return await import('../ProductLeaderboardBadges');
      } finally {
        (
          Module as unknown as {
            _load: (req: string, parent: unknown, isMain: boolean) => unknown;
          }
        )._load = origLoad;
      }
    })();
  }
  return badgesModPromise;
}

const testDir = dirname(fileURLToPath(import.meta.url));
const LONE_SURROGATE_CHECK_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

function makeRevokedProxy<T extends object>(target: T): T {
  const { proxy, revoke } = Proxy.revocable(target, {});
  revoke();
  return proxy;
}

const VALID_BADGE: ProductLeaderboardBadgeInfo = {
  categorySlug: 'smartphones',
  criterion: 'combined',
  rank: 1,
  totalInCategory: 24,
  score5: 4.8,
  score10: 9.6,
};

test('ProductLeaderboardBadges: sanitizeBadgeDisplayText strips lone surrogates before control chars and slices UTF-16 safely', async () => {
  const { sanitizeBadgeDisplayText } = await loadBadgesModule();
  // \uD800\u0000\uDC00 must NOT coalesce into a surrogate pair after stripping \u0000.
  assert.equal(
    sanitizeBadgeDisplayText('\uD800\u0000\uDC00', 'fallback'),
    'fallback'
  );
  assert.equal(
    sanitizeBadgeDisplayText('Top\uD800\u0000\uDC00Pick\n\t1', 'fallback'),
    'Top Pick 1'
  );
  // Valid emoji surrogate pair is preserved.
  const emoji = '🏆 Top Phone';
  assert.equal(sanitizeBadgeDisplayText(emoji, ''), emoji);
  // Slicing right across a 2-code-unit emoji never leaves a lone high surrogate.
  const sliced = sanitizeBadgeDisplayText('A🏆B', '', 2);
  assert.equal(sliced, 'A');
  assert.equal(LONE_SURROGATE_CHECK_RE.test(sliced), false);
  assert.equal(sanitizeBadgeDisplayText(null, 'def'), 'def');
  assert.equal(sanitizeBadgeDisplayText(123, 'def'), 'def');
});

test('ProductLeaderboardBadges: sanitizeLeaderboardBadgeEntry rejects hostile objects, prototypes, throwing getters, and invalid numbers', async () => {
  const { sanitizeLeaderboardBadgeEntry } = await loadBadgesModule();
  assert.equal(sanitizeLeaderboardBadgeEntry(null), null);
  assert.equal(sanitizeLeaderboardBadgeEntry(undefined), null);
  assert.equal(sanitizeLeaderboardBadgeEntry('smartphones'), null);
  assert.equal(sanitizeLeaderboardBadgeEntry([VALID_BADGE]), null);

  // Revoked Proxy
  assert.equal(
    sanitizeLeaderboardBadgeEntry(makeRevokedProxy({ ...VALID_BADGE })),
    null
  );

  // Inherited prototype properties are rejected
  const protoBadge = Object.create(VALID_BADGE) as ProductLeaderboardBadgeInfo;
  assert.equal(sanitizeLeaderboardBadgeEntry(protoBadge), null);

  // Throwing getter on any field
  const throwingBadge: Record<string, unknown> = { ...VALID_BADGE };
  Object.defineProperty(throwingBadge, 'rank', {
    enumerable: true,
    get() {
      throw new Error('boom');
    },
  });
  assert.equal(sanitizeLeaderboardBadgeEntry(throwingBadge), null);

  // Prototype-key criteria rejected
  for (const unsafeCrit of [
    '__proto__',
    'constructor',
    'prototype',
    'toString',
  ]) {
    assert.equal(
      sanitizeLeaderboardBadgeEntry({ ...VALID_BADGE, criterion: unsafeCrit }),
      null
    );
  }

  // Non-finite, <= 0, -0, NaN, Infinity, hex string, throwing valueOf ranks & scores
  const throwingNum = {
    valueOf() {
      throw new Error('valueOf boom');
    },
  };
  for (const badRank of [
    0,
    -0,
    -1,
    Number.NaN,
    Number.POSITIVE_INFINITY,
    '0x1',
    true,
    throwingNum,
  ]) {
    assert.equal(
      sanitizeLeaderboardBadgeEntry({ ...VALID_BADGE, rank: badRank }),
      null
    );
  }
  for (const badScore of [
    0,
    -0,
    -4.5,
    Number.NaN,
    Number.NEGATIVE_INFINITY,
    '0b101',
    false,
    throwingNum,
  ]) {
    assert.equal(
      sanitizeLeaderboardBadgeEntry({ ...VALID_BADGE, score5: badScore }),
      null
    );
  }

  // Back-to-back control-char numeric strings must remain stateless (no /g lastIndex drift)
  assert.equal(
    sanitizeLeaderboardBadgeEntry({ ...VALID_BADGE, rank: '12345\n' }),
    null
  );
  assert.equal(
    sanitizeLeaderboardBadgeEntry({ ...VALID_BADGE, rank: '12\n' }),
    null
  );
  assert.equal(
    sanitizeLeaderboardBadgeEntry({ ...VALID_BADGE, score5: '4.500\n' }),
    null
  );
  assert.equal(
    sanitizeLeaderboardBadgeEntry({ ...VALID_BADGE, score5: '4\n' }),
    null
  );

  // Valid entry with negative zero / NaN score10 safely derives positive score10
  const derived = sanitizeLeaderboardBadgeEntry({
    categorySlug: 'smartphones',
    criterion: 'camera',
    rank: 2,
    totalInCategory: Number.NaN,
    score5: 4.5,
    score10: -0,
  });
  assert.deepEqual(derived, {
    categorySlug: 'smartphones',
    criterion: 'camera',
    rank: 2,
    totalInCategory: 2,
    score5: 4.5,
    score10: 9,
  });
  assert.equal(Object.is(derived?.score10, -0), false);
});

test('ProductLeaderboardBadges: sanitizeLeaderboardBadges handles sparse arrays, revoked Proxies, throwing slots, and deduplication', async () => {
  const { sanitizeLeaderboardBadges } = await loadBadgesModule();
  assert.deepEqual(sanitizeLeaderboardBadges(null), []);
  assert.deepEqual(sanitizeLeaderboardBadges({}), []);
  assert.deepEqual(
    sanitizeLeaderboardBadges(makeRevokedProxy([VALID_BADGE])),
    []
  );

  // Sparse array with a very large index + throwing slot + duplicate entry
  const sparse: unknown[] = [];
  sparse[0] = VALID_BADGE;
  Object.defineProperty(sparse, '1', {
    enumerable: true,
    get() {
      throw new Error('slot boom');
    },
  });
  sparse[2] = { ...VALID_BADGE, rank: 3 }; // duplicate (smartphones, combined)
  sparse[1_000_000] = {
    ...VALID_BADGE,
    criterion: 'camera',
    rank: 2,
  };
  const result = sanitizeLeaderboardBadges(sparse);
  assert.equal(result.length, 2);
  assert.equal(result[0]?.criterion, 'combined');
  assert.equal(result[0]?.rank, 1);
  assert.equal(result[1]?.criterion, 'camera');
  assert.equal(result[1]?.rank, 2);

  // Bounded by maxItems
  assert.equal(sanitizeLeaderboardBadges(sparse, 1).length, 1);
});

test('ProductLeaderboardBadges: resolveBadgeCriterionLabel guards hostile badges and baseLabels', async () => {
  const { resolveBadgeCriterionLabel } = await loadBadgesModule();
  const baseLabels = {
    combined: 'Overall\uD800\u0000\uDC00Score',
    user: 'User',
    expert: 'Expert',
    screen: 'Screen',
    performance: 'Performance',
    camera: 'Camera',
    battery: 'Battery',
    value: 'Value',
  };
  assert.equal(
    resolveBadgeCriterionLabel(
      makeRevokedProxy({ categorySlug: 'smartphones', criterion: 'combined' }),
      'en',
      baseLabels
    ),
    ''
  );
  assert.equal(
    resolveBadgeCriterionLabel(
      { categorySlug: 'smartphones', criterion: 'combined' },
      'en',
      baseLabels
    ),
    'Overall Score'
  );
  assert.equal(
    resolveBadgeCriterionLabel(
      { categorySlug: 'smartphones', criterion: 'combined' },
      'en',
      makeRevokedProxy(baseLabels)
    ),
    'combined'
  );
  const protoLabels = Object.create(baseLabels) as typeof baseLabels;
  assert.equal(
    resolveBadgeCriterionLabel(
      { categorySlug: 'smartphones', criterion: 'user' },
      'en',
      protoLabels
    ),
    'user'
  );
});

test('ProductLeaderboardBadges SSR: survives hostile badge array and preserves 5-star display', async () => {
  const { default: ProductLeaderboardBadges } = await loadBadgesModule();
  const revokedRes = await ProductLeaderboardBadges({
    badges: makeRevokedProxy([VALID_BADGE]),
    locale: 'en',
  });
  assert.equal(revokedRes, null);

  const sparse: unknown[] = [];
  sparse[0] = makeRevokedProxy({ ...VALID_BADGE });
  sparse[5000] = VALID_BADGE;
  const el = await ProductLeaderboardBadges({
    badges: sparse as ProductLeaderboardBadgeInfo[],
    locale: 'en',
  });
  assert.ok(el);
  const IntlProvider = NextIntlClientProvider as React.ComponentType<{
    locale: string;
    messages: Record<string, unknown>;
    timeZone: string;
    children?: React.ReactNode;
  }>;
  const html = renderToStaticMarkup(
    React.createElement(
      IntlProvider,
      {
        locale: 'en',
        messages: { starRating: enMessages.starRating },
        timeZone: 'Asia/Ho_Chi_Minh',
      },
      el
    )
  );
  assert.ok(html.includes('rate-badge-stars'));
  assert.equal(html.includes('/' + '10'), false);
});

test('ProductSpecsExportToolbar: sanitizeSpecExportText, formatPositiveSpecMetric, and sanitizeSpecDownloadSlug guards', () => {
  // Lone surrogates stripped BEFORE control chars so \uD800\u0000\uDC00 never coalesces
  assert.equal(sanitizeSpecExportText('\uD800\u0000\uDC00', '-'), '-');
  assert.equal(
    sanitizeSpecExportText('OLED\uD800\u0000\uDC00120Hz', '-'),
    'OLED 120Hz'
  );
  // Valid emoji pair preserved and UTF-16 safe slicing never splits it
  assert.equal(sanitizeSpecExportText('📱 Flagship', '-'), '📱 Flagship');
  const sliced = sanitizeSpecExportText('X📱Y', '-', 2);
  assert.equal(sliced, 'X');
  assert.equal(LONE_SURROGATE_CHECK_RE.test(sliced), false);

  // formatPositiveSpecMetric rejects -0, NaN, Infinity, hex, throwing valueOf, tiny values rounding to 0
  const throwingVal = {
    valueOf() {
      throw new Error('boom');
    },
  };
  for (const bad of [
    0,
    -0,
    -5,
    0.001,
    Number.NaN,
    Number.POSITIVE_INFINITY,
    Number.NEGATIVE_INFINITY,
    '0x10',
    '12\uD800',
    '12\u0000',
    true,
    throwingVal,
    null,
  ]) {
    assert.equal(formatPositiveSpecMetric(bad, 'Hz', 1000), null);
  }
  assert.equal(
    formatPositiveSpecMetric(120, 'Hz\uD800\u0000\uDC00', 1000),
    '120Hz'
  );
  // Back-to-back control-char numeric strings must remain stateless (no /g lastIndex drift)
  assert.equal(formatPositiveSpecMetric('12345\n', 'Hz', 100_000), null);
  assert.equal(formatPositiveSpecMetric('12\n', 'Hz', 100_000), null);

  // sanitizeSpecDownloadSlug prevents path traversal, slashes, backslashes, dots, control chars, lone surrogates
  assert.equal(sanitizeSpecDownloadSlug('../../etc/passwd'), 'etc-passwd');
  assert.equal(
    sanitizeSpecDownloadSlug('..\\..\\Windows\\System32'),
    'windows-system32'
  );
  assert.equal(sanitizeSpecDownloadSlug('...'), 'product');
  assert.equal(sanitizeSpecDownloadSlug('..'), 'product');
  assert.equal(sanitizeSpecDownloadSlug('foo..bar'), 'foo-bar');
  assert.equal(sanitizeSpecDownloadSlug('\uD800\u0000\uDC00'), 'product');
  assert.equal(sanitizeSpecDownloadSlug('a/b\\c\u0007d'), 'a-b-cd');
  assert.equal(
    sanitizeSpecDownloadSlug('..leading-and-trailing..'),
    'leading-and-trailing'
  );
  assert.equal(sanitizeSpecDownloadSlug(null), 'product');
});

test('ProductSpecsExportToolbar: buildProductSpecExportRows guards revoked Proxies, sparse arrays, throwing getters, and prototype keys', () => {
  // Revoked proxies everywhere
  const revokedRows = buildProductSpecExportRows(
    makeRevokedProxy({} as ProductSpecifications),
    makeRevokedProxy({} as KeySpecs),
    'smartphones',
    makeRevokedProxy([] as SpecExportRow[])
  );
  assert.equal(revokedRows.length, 13);

  // Throwing getter + prototype keys + non-string shadowing test
  const hostileSpecs = JSON.parse(
    '{"__proto__":{"polluted":true},"constructor":"bad","prototype":"bad","display":{"size_inch":-0,"type":123,"refresh_rate_hz":120},"custom_fields":{"__proto__":{"x":1},"size_inch":27}}'
  ) as Record<string, unknown>;
  Object.defineProperty(hostileSpecs, 'hardware', {
    enumerable: true,
    get() {
      throw new Error('hardware boom');
    },
  });
  const rows = buildProductSpecExportRows(
    hostileSpecs as ProductSpecifications,
    { screen: 'LTPO OLED', chip: 'A18' } as KeySpecs,
    'smartphones'
  );
  assert.equal(({} as { polluted?: unknown }).polluted, undefined);
  assert.equal(rows[0]?.[2], 'LTPO OLED | 120Hz');
  assert.equal(rows[2]?.[2], 'A18');

  // Sparse customExportRows with throwing slot and revoked row proxy
  const sparseCustom: unknown[] = [];
  sparseCustom[0] = makeRevokedProxy(['Grp', 'Attr', 'Val']);
  Object.defineProperty(sparseCustom, '1', {
    enumerable: true,
    get() {
      throw new Error('custom row boom');
    },
  });
  sparseCustom[50_000] = [
    'Extra\uD800\u0000\uDC00Group',
    'Feature',
    '📱 Ready',
  ];
  const customRows = buildProductSpecExportRows(
    {},
    {},
    'smartphones',
    sparseCustom as SpecExportRow[]
  );
  const added = customRows[customRows.length - 1];
  assert.deepEqual(added, ['Extra Group', 'Feature', '📱 Ready']);
});

test('ProductSpecsExportToolbar: buildProductSpecExportRows includes fourth_camera for quad-camera phones (DOS/Rate#4819)', () => {
  const quadRows = buildProductSpecExportRows(
    {
      camera: {
        main_camera: '200 MP, f/1.7 (wide)',
        second_camera: '10 MP, f/2.4, 67mm (telephoto)',
        third_camera: '50 MP, f/3.4, 111mm (periscope telephoto)',
        fourth_camera: '50 MP, f/1.9, 120˚ (ultrawide)',
      },
    } as ProductSpecifications,
    {},
    'smartphones'
  );
  const camRow = quadRows.find(
    (row) => row[0] === '3. Camera' && row[1] === 'Main & Multi-Camera'
  );
  assert.ok(camRow, 'expected Main & Multi-Camera export row');
  assert.equal(
    camRow[2],
    '200 MP, f/1.7 (wide) | 10 MP, f/2.4, 67mm (telephoto) | 50 MP, f/3.4, 111mm (periscope telephoto) | 50 MP, f/1.9, 120˚ (ultrawide)'
  );

  // Absent fourth_camera adds no trailing separator.
  const dualRows = buildProductSpecExportRows(
    {
      camera: {
        main_camera: '48 MP (wide)',
        second_camera: '12 MP (ultrawide)',
      },
    } as ProductSpecifications,
    {},
    'smartphones'
  );
  const dualCamRow = dualRows.find(
    (row) => row[0] === '3. Camera' && row[1] === 'Main & Multi-Camera'
  );
  assert.equal(dualCamRow?.[2], '48 MP (wide) | 12 MP (ultrawide)');
});

test('ProductSpecsExportToolbar: Markdown, CSV, and JSON serialization harden hostile inputs and preserve CSV escaping', () => {
  // Markdown
  const sparseMdRows: unknown[] = [];
  sparseMdRows[0] = makeRevokedProxy(['A', 'B', 'C']);
  sparseMdRows[1000] = [
    'Group | 1',
    'Attr\uD800\u0000\uDC00Name',
    '📱 120Hz | OLED',
  ];
  const md = formatSpecsMarkdownTable(
    'Phone\uD800\u0000\uDC00Pro',
    'Brand\nX',
    'Deal\tSignal',
    sparseMdRows as SpecExportRow[]
  );
  assert.ok(md.includes('Phone Pro (Brand X)'));
  assert.ok(md.includes('- **Price signal:** Deal Signal'));
  assert.ok(md.includes('| Group / 1 | Attr Name | 📱 120Hz / OLED |'));
  assert.equal(LONE_SURROGATE_CHECK_RE.test(md), false);

  // CSV preserves UTF-8 BOM and formula neutralization
  const csv = buildSpecsCsvContent(
    '../../bad-slug',
    '=SUM(A1)',
    'Acme',
    [['Group', 'Attr', '+cmd|calc']],
    null
  );
  assert.ok(csv.startsWith('\uFEFF'));
  assert.ok(csv.includes('bad-slug'));
  assert.ok(csv.includes("'=SUM(A1)"));
  assert.ok(csv.includes("'+cmd|calc"));

  // JSON handles circular references, revoked Proxies, throwing getters, prototype keys, -0/NaN/Infinity
  const circular: Record<string, unknown> = {
    display: { size_inch: 6.7, refresh_rate_hz: Number.NaN, ppi: -0 },
  };
  circular.self = circular;
  Object.defineProperty(circular, 'bad', {
    enumerable: true,
    get() {
      throw new Error('json boom');
    },
  });
  const payload = buildSpecsJsonPayload(
    '../iphone-16',
    'iPhone\uD800\u0000\uDC0016',
    'Apple',
    circular,
    makeRevokedProxy({ chip: 'A18' }),
    'smartphones',
    null,
    '2026-12-08T00:00:00.000Z'
  );
  assert.equal(payload.slug, 'iphone-16');
  assert.equal(payload.name, 'iPhone 16');
  const serialized = JSON.stringify(payload);
  assert.ok(serialized.includes('"size_inch":6.7'));
  assert.equal(serialized.includes('NaN'), false);
  assert.equal(serialized.includes('__proto__'), false);
});

test('Source-level guards: zero em/en-dashes, timer cleanup ref, and try/catch around clipboard/download', () => {
  const badgesSrc = readFileSync(
    join(testDir, '..', 'ProductLeaderboardBadges.tsx'),
    'utf8'
  );
  const toolbarSrc = readFileSync(
    join(testDir, '..', 'ProductSpecsExportToolbar.tsx'),
    'utf8'
  );
  for (const [name, src] of [
    ['ProductLeaderboardBadges.tsx', badgesSrc],
    ['ProductSpecsExportToolbar.tsx', toolbarSrc],
  ] as const) {
    assert.equal(
      /[\u2013\u2014]/.test(src),
      false,
      `${name} must contain zero em-dashes or en-dashes`
    );
    assert.equal(
      src.includes('/' + '10'),
      false,
      `${name} must not contain banned ten-scale notation`
    );
  }
  assert.match(toolbarSrc, /useRef<ReturnType<typeof setTimeout> \| null>/);
  assert.match(toolbarSrc, /clearTimeout\(copyTimerRef\.current\)/);
  assert.match(toolbarSrc, /URL\.revokeObjectURL/);
});
