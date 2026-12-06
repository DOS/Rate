import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  formatCitationMonthYear,
  formatCitationRawScore,
  isExpertCitationsMissingSchemaError,
  normalizeExpertCitationRows,
  sanitizeCitationUrl,
  toApiExpertCitation,
  type ExpertCitationItem,
} from '../expert-citations';
import {
  buildProductVariantLinks,
  masterSiblingKeyPrefix,
  siblingsInCategory,
} from '../product-variant-links';
import { buildSafeCsvContent, escapeCsvCell } from '../csv-safe';
import { createHoleWatch } from './sparse-guard';

const LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

function defineRaw(
  target: object,
  key: PropertyKey,
  attrs: PropertyDescriptor
): void {
  const desc = Object.create(null) as Record<string, unknown>;
  for (const k of Object.keys(attrs) as (keyof PropertyDescriptor)[]) {
    desc[k] = attrs[k];
  }
  Object.defineProperty(target, key, desc as PropertyDescriptor);
}

class CustomCitationRow {
  id = 'cit-class';
  status = 'published';
  source_url = 'https://example.com/review';
  raw_score = 8.5;
  raw_scale_max = 10;
  normalized_score_5 = 4.25;
  published_at = '2026-10-01T00:00:00Z';
  expert_sources = {
    slug: 'class-src',
    name: 'Class Source',
    domain: 'example.com',
    source_kind: 'lab_benchmark',
    is_active: true,
  };
}

class CustomSiblingRow {
  slug = 'class-sibling';
  name = 'Class Sibling';
  model_key = 'apple:iphone-16e:256gb';
  storage_gb = 256;
  category_id = 'c-phones';
}

function validCitationRow(overrides: Record<string, unknown> = {}) {
  return {
    id: 'cit-1',
    status: 'published',
    source_url: 'https://www.rtings.com/phone/reviews/apple/iphone-16-pro',
    raw_score: 8.4,
    raw_scale_max: 10,
    normalized_score_5: 4.2,
    tested_variant_note: '256GB',
    published_at: '2026-10-15T00:00:00Z',
    expert_sources: {
      slug: 'rtings',
      name: 'RTINGS.com',
      domain: 'rtings.com',
      source_kind: 'lab_benchmark',
      is_active: true,
    },
    ...overrides,
  };
}

function validSibling(
  slug: string,
  modelKey: string,
  storageGb: number | null,
  overrides: Record<string, unknown> = {}
) {
  return {
    slug,
    name: slug,
    model_key: modelKey,
    storage_gb: storageGb,
    variant_name: null,
    min_price: 15_000_000,
    max_price: 16_000_000,
    merchant_count: 2,
    category_id: 'c-phones',
    ...overrides,
  };
}

describe('expert-citations, product-variant-links, and csv-safe guards (DOS/Rate#3132)', () => {
  it('stays client-safe with zero node:* imports, server imports, or non-ASCII dashes', () => {
    const dir = path.dirname(fileURLToPath(import.meta.url));
    for (const rel of [
      '../expert-citations.ts',
      '../product-variant-links.ts',
      '../csv-safe.ts',
    ]) {
      const src = readFileSync(path.resolve(dir, rel), 'utf8');
      assert.doesNotMatch(src, /['"]node:/, `${rel} must not import node:*`);
      assert.doesNotMatch(
        src,
        /\bfrom\s+['"][^'"]*server\/rate/,
        `${rel} must not import server/rate`
      );
      assert.equal(
        src.includes('\u2014'),
        false,
        `${rel} must not contain em-dash`
      );
      assert.equal(
        src.includes('\u2013'),
        false,
        `${rel} must not contain en-dash`
      );
      assert.equal(
        src.includes('&mdash;'),
        false,
        `${rel} must not contain &mdash;`
      );
    }
  });

  describe('expert-citations hardening', () => {
    it('resists prototype pollution and accessor traps on Object.prototype', () => {
      const pollutedKeys = [
        'code',
        'status',
        'is_active',
        'tested_variant_note',
        'get',
        'set',
        '0',
      ];
      const pollutedGet = () => 'polluted';
      const pollutedSet = () => {
        throw new Error('polluted descriptor set');
      };
      const index0Set = () => {
        throw new Error('polluted index 0 setter');
      };
      const index0Get = () => validCitationRow();
      const rowMissingStatus = validCitationRow();
      delete (rowMissingStatus as Record<string, unknown>).status;
      const rowMissingNote = validCitationRow();
      delete (rowMissingNote as Record<string, unknown>).tested_variant_note;
      const rowSparseSource = validCitationRow({
        expert_sources: new Array(2),
      });
      try {
        defineRaw(Object.prototype, 'code', {
          value: '42P01',
          configurable: true,
          writable: true,
        });
        defineRaw(Object.prototype, 'status', {
          value: 'published',
          configurable: true,
          writable: true,
        });
        defineRaw(Object.prototype, 'is_active', {
          value: true,
          configurable: true,
          writable: true,
        });
        defineRaw(Object.prototype, 'tested_variant_note', {
          value: 'polluted-note',
          configurable: true,
          writable: true,
        });
        defineRaw(Object.prototype, '0', {
          set: index0Set,
          get: index0Get,
          configurable: true,
        });
        defineRaw(Object.prototype, 'get', {
          value: pollutedGet,
          configurable: true,
          writable: true,
        });
        defineRaw(Object.prototype, 'set', {
          value: pollutedSet,
          configurable: true,
          writable: true,
        });

        assert.equal(isExpertCitationsMissingSchemaError({}), false);
        assert.equal(
          isExpertCitationsMissingSchemaError({ code: 'PGRST205' }),
          true
        );

        const parsed = normalizeExpertCitationRows([
          rowMissingStatus,
          rowSparseSource,
          rowMissingNote,
        ]);
        assert.equal(parsed.length, 1);
        assert.equal(parsed[0]!.id, 'cit-1');
        assert.equal(parsed[0]!.testedVariantNote, null);

        const api = toApiExpertCitation(parsed[0]!);
        assert.equal(api.id, 'cit-1');
        assert.equal(api.tested_variant_note, null);
      } finally {
        for (const key of pollutedKeys) {
          Reflect.deleteProperty(Object.prototype, key);
        }
      }
    });

    it('handles revoked Proxies, non-plain instances, and throwing getters without throwing', () => {
      const revokedErr = Proxy.revocable({ code: '42P01' }, {});
      revokedErr.revoke();
      assert.equal(
        isExpertCitationsMissingSchemaError(revokedErr.proxy),
        false
      );

      const throwingErr = {};
      defineRaw(throwingErr, 'code', {
        get() {
          throw new Error('boom code');
        },
        enumerable: true,
        configurable: true,
      });
      assert.equal(isExpertCitationsMissingSchemaError(throwingErr), false);

      const revokedRows = Proxy.revocable([validCitationRow()], {});
      revokedRows.revoke();
      assert.deepEqual(normalizeExpertCitationRows(revokedRows.proxy), []);

      const revokedRow = Proxy.revocable(validCitationRow(), {});
      revokedRow.revoke();
      const revokedSource = Proxy.revocable(
        validCitationRow().expert_sources,
        {}
      );
      revokedSource.revoke();

      const throwingRow = validCitationRow();
      defineRaw(throwingRow, 'source_url', {
        get() {
          throw new Error('boom url');
        },
        enumerable: true,
        configurable: true,
      });

      const throwingSource = { ...validCitationRow().expert_sources };
      defineRaw(throwingSource, 'slug', {
        get() {
          throw new Error('boom slug');
        },
        enumerable: true,
        configurable: true,
      });

      const arrayWithThrowingSlot: unknown[] = [validCitationRow()];
      defineRaw(arrayWithThrowingSlot, 1, {
        get() {
          throw new Error('boom slot');
        },
        enumerable: true,
        configurable: true,
      });

      const parsed = normalizeExpertCitationRows([
        revokedRow.proxy,
        new CustomCitationRow(),
        new Date(),
        new Map(),
        throwingRow,
        validCitationRow({ expert_sources: revokedSource.proxy }),
        validCitationRow({ expert_sources: throwingSource }),
        ...arrayWithThrowingSlot.slice(0, 1),
      ]);
      assert.equal(parsed.length, 1);
      assert.equal(parsed[0]!.id, 'cit-1');

      const fromThrowingSlot = normalizeExpertCitationRows(
        arrayWithThrowingSlot
      );
      assert.equal(fromThrowingSlot.length, 1);

      const revokedCitation = Proxy.revocable(parsed[0]!, {});
      revokedCitation.revoke();
      const safeApi = toApiExpertCitation(
        revokedCitation.proxy as ExpertCitationItem
      );
      assert.equal(safeApi.id, '');
      assert.equal(safeApi.raw_score, 0);
    });

    it('uses dense own-index iteration on sparse arrays without scanning holes', () => {
      const watch = createHoleWatch();
      const sparse = new Array<unknown>(10_000_000);
      sparse[0] = validCitationRow({ id: 'cit-sparse-0' });
      sparse[9_999_999] = validCitationRow({
        id: 'cit-sparse-end',
        published_at: '2026-11-01T00:00:00Z',
      });

      const sparseSources = new Array<unknown>(10_000_000);
      sparseSources[0] = validCitationRow().expert_sources;
      sparse[500] = validCitationRow({
        id: 'cit-sparse-src',
        expert_sources: watch.track(sparseSources),
        published_at: '2026-10-20T00:00:00Z',
      });

      const tracked = watch.track(sparse);
      const parsed = normalizeExpertCitationRows(tracked);
      watch.assertNoHoleScan();
      assert.equal(parsed.length, 1);
      assert.equal(parsed[0]!.id, 'cit-sparse-end');
    });

    it('guards -0, non-finite numbers, lone surrogates, and stateless regex calls', () => {
      assert.equal(formatCitationRawScore(-0, 100, 'en'), '0%');
      assert.equal(formatCitationRawScore(-0, 5, 'en'), '0/5');
      assert.equal(formatCitationRawScore(Number.NaN, 5, 'en'), '');
      assert.equal(formatCitationRawScore(Infinity, 5, 'en'), '');
      assert.equal(formatCitationRawScore(Number.MAX_VALUE, 100, 'en'), '');
      assert.equal(formatCitationRawScore(0, 0.001, 'en'), '');
      assert.equal(formatCitationRawScore(4.5, 5, 'en\uD800'), '4.5/5');

      assert.equal(
        formatCitationMonthYear('2026-08-15T00:00:00Z\uD800'),
        '08/2026'
      );
      assert.equal(formatCitationMonthYear('2026-08-15\u0007'), '');

      const cleanUrl = sanitizeCitationUrl(
        'https://rate.vn/vi/cafes/test\uD800-slug'
      );
      assert.equal(cleanUrl, 'https://rate.vn/cafes/test-slug');
      assert.equal(LONE_SURROGATE_RE.test(cleanUrl ?? ''), false);

      // Consecutive calls verify stateless non-global regexes.
      for (let i = 0; i < 5; i += 1) {
        assert.equal(
          sanitizeCitationUrl('https://rate.vn/VI//cafes/repeat'),
          'https://rate.vn/cafes/repeat'
        );
        assert.equal(
          sanitizeCitationUrl('https://example.com/bad\u0007control'),
          null
        );
      }

      const parsed = normalizeExpertCitationRows([
        validCitationRow({
          id: 'cit-\uD800-surrogate',
          tested_variant_note: '256GB \uDC00 Global',
          raw_score: -0,
        }),
        validCitationRow({
          id: 'cit-\uD800-valid',
          tested_variant_note: '512GB \uDC00 Pro',
          raw_score: 4.5,
          raw_scale_max: 5,
          normalized_score_5: 4.5,
        }),
      ]);
      assert.equal(parsed.length, 1);
      assert.equal(parsed[0]!.id, 'cit--valid');
      assert.equal(parsed[0]!.testedVariantNote, '512GB  Pro');
      assert.equal(LONE_SURROGATE_RE.test(parsed[0]!.id), false);
      assert.equal(
        LONE_SURROGATE_RE.test(parsed[0]!.testedVariantNote ?? ''),
        false
      );

      const api = toApiExpertCitation({
        ...parsed[0]!,
        rawScore: -0,
        normalizedScore5: Number.NaN,
      });
      assert.equal(Object.is(api.raw_score, -0), false);
      assert.equal(api.raw_score, 0);
      assert.equal(api.normalized_score_5, 0);
    });
  });

  describe('product-variant-links hardening', () => {
    it('resists prototype pollution and accessor traps on Object.prototype', () => {
      const pollutedKeys = [
        'slug',
        'model_key',
        'storage_gb',
        'min_price',
        'get',
        'set',
        '0',
      ];
      const pollutedGet = () => 'polluted';
      const pollutedSet = () => {
        throw new Error('polluted descriptor set');
      };
      const index0Set = () => {
        throw new Error('polluted index 0 setter');
      };
      const index0Get = () =>
        validSibling('polluted-0', 'apple:iphone-16e:64gb', 64);
      const current = validSibling(
        'iphone-16e-128',
        'apple:iphone-16e:128gb',
        128
      );
      const sibling = validSibling(
        'iphone-16e-256',
        'apple:iphone-16e:256gb',
        256
      );
      delete (sibling as Record<string, unknown>).min_price;
      try {
        defineRaw(Object.prototype, 'slug', {
          value: 'polluted-slug',
          configurable: true,
          writable: true,
        });
        defineRaw(Object.prototype, 'model_key', {
          value: 'apple:iphone-16e:512gb',
          configurable: true,
          writable: true,
        });
        defineRaw(Object.prototype, 'storage_gb', {
          value: 512,
          configurable: true,
          writable: true,
        });
        defineRaw(Object.prototype, 'min_price', {
          value: 99_000_000,
          configurable: true,
          writable: true,
        });
        defineRaw(Object.prototype, '0', {
          set: index0Set,
          get: index0Get,
          configurable: true,
        });
        defineRaw(Object.prototype, 'get', {
          value: pollutedGet,
          configurable: true,
          writable: true,
        });
        defineRaw(Object.prototype, 'set', {
          value: pollutedSet,
          configurable: true,
          writable: true,
        });

        const links = buildProductVariantLinks(current, [{} as never, sibling]);
        assert.ok(links);
        assert.equal(links.length, 2);
        assert.equal(links[0]!.slug, 'iphone-16e-128');
        assert.equal(links[1]!.slug, 'iphone-16e-256');
        assert.equal(links[1]!.minPrice, 0);
      } finally {
        for (const key of pollutedKeys) {
          Reflect.deleteProperty(Object.prototype, key);
        }
      }
    });

    it('handles revoked Proxies, non-plain instances, and throwing getters safely', () => {
      const current = validSibling(
        'iphone-16e-128',
        'apple:iphone-16e:128gb',
        128
      );
      const sibling = validSibling(
        'iphone-16e-256',
        'apple:iphone-16e:256gb',
        256
      );

      const revokedCurrent = Proxy.revocable(current, {});
      revokedCurrent.revoke();
      assert.equal(
        buildProductVariantLinks(revokedCurrent.proxy, [sibling]),
        null
      );

      const revokedSiblings = Proxy.revocable([sibling], {});
      revokedSiblings.revoke();
      assert.equal(
        buildProductVariantLinks(current, revokedSiblings.proxy),
        null
      );

      const revokedMap = Proxy.revocable(new Map([['c-phones', 'phones']]), {});
      revokedMap.revoke();
      assert.deepEqual(
        siblingsInCategory([current], 'phones', revokedMap.proxy),
        []
      );

      const throwingRow = validSibling(
        'iphone-16e-512',
        'apple:iphone-16e:512gb',
        512
      );
      defineRaw(throwingRow, 'storage_gb', {
        get() {
          throw new Error('boom storage');
        },
        enumerable: true,
        configurable: true,
      });
      defineRaw(throwingRow, 'min_price', {
        get() {
          throw new Error('boom price');
        },
        enumerable: true,
        configurable: true,
      });

      const links = buildProductVariantLinks(current, [
        new CustomSiblingRow() as never,
        throwingRow,
        sibling,
      ]);
      assert.ok(links);
      assert.deepEqual(
        links.map((l) => l.slug),
        ['iphone-16e-128', 'iphone-16e-256', 'iphone-16e-512']
      );
      assert.equal(links[2]!.minPrice, 0);
    });

    it('uses dense own-index iteration on sparse arrays without scanning holes', () => {
      const watch = createHoleWatch();
      const current = validSibling(
        'iphone-16e-128',
        'apple:iphone-16e:128gb',
        128
      );
      const sibling = validSibling(
        'iphone-16e-256',
        'apple:iphone-16e:256gb',
        256
      );

      const sparse = new Array<typeof sibling>(10_000_000);
      sparse[9_999_999] = sibling;
      const tracked = watch.track(sparse);

      const byId = new Map([['c-phones', 'smartphones']]);
      const filtered = siblingsInCategory(tracked, 'smartphones', byId);
      const links = buildProductVariantLinks(current, tracked);
      watch.assertNoHoleScan();

      assert.equal(filtered.length, 1);
      assert.equal(filtered[0]!.slug, 'iphone-16e-256');
      assert.ok(links);
      assert.equal(links.length, 2);
    });

    it('guards -0, NaN, Infinity, lone surrogates, and stateless regex calls', () => {
      assert.equal(masterSiblingKeyPrefix('apple:iphone-16e:128gb\uD800'), '');
      for (let i = 0; i < 5; i += 1) {
        assert.equal(
          masterSiblingKeyPrefix('apple:iphone-16e:128gb'),
          'apple:iphone-16e:'
        );
      }

      const current = validSibling(
        'iphone-16e-\uD800128',
        'apple:iphone-16e:128gb',
        128,
        { min_price: -0, max_price: -0, merchant_count: 1 }
      );
      const siblingNan = validSibling(
        'iphone-16e-nan',
        'apple:iphone-16e:256gb',
        Number.NaN,
        {
          variant_name: '256GB \uDC00 Blue',
          min_price: Number.POSITIVE_INFINITY,
        }
      );
      const siblingNeg = validSibling(
        'iphone-16e-neg',
        'apple:iphone-16e:512gb',
        -64,
        { min_price: Number.NaN }
      );

      const links = buildProductVariantLinks(current, [siblingNan, siblingNeg]);
      assert.ok(links);
      assert.equal(links.length, 3);
      assert.equal(links[0]!.slug, 'iphone-16e-128');
      assert.equal(Object.is(links[0]!.minPrice, -0), false);
      assert.equal(links[0]!.minPrice, 0);
      assert.equal(LONE_SURROGATE_RE.test(links[0]!.slug), false);
      assert.equal(links[1]!.label, '256GB  Blue');
      assert.equal(LONE_SURROGATE_RE.test(links[1]!.label ?? ''), false);
      assert.equal(links[1]!.minPrice, 0);
    });
  });

  describe('csv-safe hardening', () => {
    it('resists prototype pollution and accessor traps on Object.prototype', () => {
      const pollutedKeys = ['get', 'set', '0'];
      const pollutedGet = () => 'polluted';
      const pollutedSet = () => {
        throw new Error('polluted descriptor set');
      };
      const index0Set = () => {
        throw new Error('polluted index 0 setter');
      };
      const index0Get = () => 'polluted-cell';
      try {
        defineRaw(Object.prototype, '0', {
          set: index0Set,
          get: index0Get,
          configurable: true,
        });
        defineRaw(Object.prototype, 'get', {
          value: pollutedGet,
          configurable: true,
          writable: true,
        });
        defineRaw(Object.prototype, 'set', {
          value: pollutedSet,
          configurable: true,
          writable: true,
        });

        const csv = buildSafeCsvContent(['Name', 'Score'], [['Alpha', 4.5]]);
        assert.equal(csv, '\uFEFFName,Score\r\nAlpha,4.5');
      } finally {
        for (const key of pollutedKeys) {
          Reflect.deleteProperty(Object.prototype, key);
        }
      }
    });

    it('handles revoked Proxies, tampered Dates, and throwing array slots safely', () => {
      const revokedCell = Proxy.revocable({ a: 1 }, {});
      revokedCell.revoke();
      assert.equal(escapeCsvCell(revokedCell.proxy), '');

      const revokedHeaders = Proxy.revocable(['A'], {});
      revokedHeaders.revoke();
      const revokedRows = Proxy.revocable([['1']], {});
      revokedRows.revoke();
      assert.equal(
        buildSafeCsvContent(revokedHeaders.proxy, revokedRows.proxy),
        '\uFEFF'
      );

      const invalidDate = new Date(Number.NaN);
      assert.equal(escapeCsvCell(invalidDate), '');

      const validDate = new Date('2026-10-15T12:00:00.000Z');
      assert.equal(escapeCsvCell(validDate), '2026-10-15T12:00:00.000Z');

      const tamperedDate = new Date('2026-10-15T12:00:00.000Z');
      defineRaw(tamperedDate, 'toISOString', {
        value() {
          throw new Error('hijacked toISOString');
        },
        configurable: true,
      });
      assert.equal(escapeCsvCell(tamperedDate), '2026-10-15T12:00:00.000Z');

      const rowWithThrowingSlot: unknown[] = ['ok'];
      defineRaw(rowWithThrowingSlot, 1, {
        get() {
          throw new Error('boom cell');
        },
        enumerable: true,
        configurable: true,
      });
      const csv = buildSafeCsvContent(['Col'], [rowWithThrowingSlot], '\n');
      assert.equal(csv, '\uFEFFCol\nok');
    });

    it('uses dense own-index iteration on sparse arrays without scanning holes', () => {
      const watch = createHoleWatch();
      const sparseHeaders = new Array<unknown>(10_000_000);
      sparseHeaders[0] = 'Name';
      sparseHeaders[9_999_999] = 'Price';

      const sparseRow = new Array<unknown>(10_000_000);
      sparseRow[0] = 'Phone';
      sparseRow[9_999_999] = 15000000;

      const sparseRows = new Array<readonly unknown[]>(10_000_000);
      sparseRows[5_000_000] = watch.track(sparseRow);

      const csv = buildSafeCsvContent(
        watch.track(sparseHeaders),
        watch.track(sparseRows),
        '\n'
      );
      watch.assertNoHoleScan();
      assert.equal(csv, '\uFEFFName,Price\nPhone,15000000');
    });

    it('guards -0, non-finite numbers, lone surrogates, truncation, formula edge cases, and stateless regexes', () => {
      assert.equal(escapeCsvCell(-0), '0');
      assert.equal(escapeCsvCell(Number.NaN), '');
      assert.equal(escapeCsvCell(Number.POSITIVE_INFINITY), '');
      assert.equal(escapeCsvCell(Number.NEGATIVE_INFINITY), '');
      assert.equal(escapeCsvCell(42n), '42');
      assert.equal(escapeCsvCell(true), 'true');

      // Lone surrogate sanitization + truncation boundary on astral emoji.
      assert.equal(escapeCsvCell('Hello\uD800World\uDC00!'), 'HelloWorld!');
      const boundaryPayload = `${'a'.repeat(9_999)}\uD83D\uDE00tail`;
      const truncated = escapeCsvCell(boundaryPayload);
      assert.equal(LONE_SURROGATE_RE.test(truncated), false);
      assert.equal(truncated.length, 9_999);

      // CSV formula injection edge cases.
      assert.equal(escapeCsvCell("=cmd|'/C calc'!A0"), "'=cmd|'/C calc'!A0");
      assert.equal(escapeCsvCell('+1+1'), "'+1+1");
      assert.equal(escapeCsvCell('-1+1'), "'-1+1");
      assert.equal(escapeCsvCell('@SUM(1,2)'), '"\'@SUM(1,2)"');
      assert.equal(escapeCsvCell('|calc!A0'), "'|calc!A0");
      assert.equal(escapeCsvCell('\t123'), "'\t123");
      assert.equal(escapeCsvCell('\t=SUM(A1:A2)'), "'\t=SUM(A1:A2)");
      assert.equal(escapeCsvCell('   =SUM(A1:A2)'), "'   =SUM(A1:A2)");
      assert.equal(
        escapeCsvCell('\n=HYPERLINK("x")'),
        '"\'\n=HYPERLINK(""x"")"'
      );
      assert.equal(escapeCsvCell('-15.4'), '-15.4');
      assert.equal(escapeCsvCell('+12'), '+12');
      assert.equal(escapeCsvCell('-15.4%'), '-15.4%');
      assert.equal(escapeCsvCell('a;b'), '"a;b"');

      // Consecutive calls verify stateless non-global regexes.
      for (let i = 0; i < 5; i += 1) {
        assert.equal(escapeCsvCell('=1+1'), "'=1+1");
        assert.equal(escapeCsvCell('a,b'), '"a,b"');
        assert.equal(escapeCsvCell('-42.5%'), '-42.5%');
      }
    });
  });
});
