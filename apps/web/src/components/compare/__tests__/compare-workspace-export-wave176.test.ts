import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import Module from 'node:module';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { MasterProduct } from '@repo/shared-data';
import type { RadarSignal } from '@/lib/deal-radar-client';
import {
  COMPARE_CLIPBOARD_WRITE_TIMEOUT_MS,
  MAX_COMPARE_EXPORT_FILENAME_LENGTH,
  MAX_COMPARE_EXPORT_URL_LENGTH,
  buildCompareMarkdownMinPriceRow,
  buildCompareMarkdownReport,
  buildCompareMatrixRowValues,
  clearCompareToastTimer,
  sanitizeCompareExportFilename,
  sanitizeCompareExportUrl,
  sanitizeCompareMarkdownCell,
  scheduleCompareToastReset,
  triggerCompareFileDownload,
  writeCompareClipboardText,
  type CompareDownloadAnchorLike,
  type CompareDownloadDocumentLike,
} from '../CompareWorkspace';

const HERE = dirname(fileURLToPath(import.meta.url));
const COMPONENT_PATH = join(HERE, '..', 'CompareWorkspace.tsx');
const TEST_PATH = fileURLToPath(import.meta.url);

// Ensure CSS imports work cleanly if invoked directly via tsx.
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

function makeRevokedProxy<T extends object>(target: T): T {
  const { proxy, revoke } = Proxy.revocable(target, {});
  revoke();
  return proxy;
}

function makeThrowingGetterObject<T extends object>(
  keys: readonly string[]
): T {
  const obj: Record<string, unknown> = {};
  for (const key of keys) {
    Object.defineProperty(obj, key, {
      enumerable: true,
      get() {
        throw new Error(`hostile getter: ${key}`);
      },
    });
  }
  return obj as T;
}

function makeTimerHarness() {
  const scheduled = new Map<number, { fn: () => void; ms: number }>();
  const cleared: number[] = [];
  let nextId = 1;

  const setTimeoutFn = (fn: () => void, ms: number) => {
    const id = nextId++;
    scheduled.set(id, { fn, ms });
    return id as unknown as ReturnType<typeof setTimeout>;
  };

  const clearTimeoutFn = (timer: ReturnType<typeof setTimeout>) => {
    const id = timer as unknown as number;
    cleared.push(id);
    scheduled.delete(id);
  };

  const fire = (id: number) => {
    const entry = scheduled.get(id);
    assert.ok(entry, `Expected timer ${id} to be scheduled`);
    scheduled.delete(id);
    entry.fn();
  };

  return { scheduled, cleared, setTimeoutFn, clearTimeoutFn, fire };
}

function makeProduct(overrides: Partial<MasterProduct> = {}): MasterProduct {
  return {
    id: 'prod-1',
    slug: 'apple-iphone-16-pro',
    name: 'Apple iPhone 16 Pro',
    brand: 'Apple',
    model: 'iPhone 16 Pro',
    category_id: 'smartphones',
    rating_score: 4.8,
    user_rating_weighted: 4.8,
    expert_rating: 9.2,
    authentic_review_count: 42,
    total_reviews: 45,
    min_price: 28_990_000,
    max_price: 30_990_000,
    merchant_count: 8,
    thumbnail_url: null,
    metadata: { category_slug: 'smartphones' },
    key_specs: {
      chip: 'Apple A18 Pro',
      ram: '8GB LPDDR5X',
      storage: '256GB NVMe',
      battery: '3582 mAh',
    },
    ...overrides,
  } as unknown as MasterProduct;
}

describe('CompareWorkspace Wave 176 export & clipboard hardening (DOS/Rate#5740)', () => {
  describe('static source guards and wiring invariants', () => {
    it('contains zero em-dashes, en-dashes, HTML dash entities, or unguarded export patterns', () => {
      for (const filePath of [COMPONENT_PATH, TEST_PATH]) {
        const src = readFileSync(filePath, 'utf8');
        assert.equal(
          /[\u2013\u2014]|&[mn]dash;/i.test(src),
          false,
          `${filePath} must not contain Unicode em-dashes, en-dashes, or HTML dash entities`
        );
      }

      const src = readFileSync(COMPONENT_PATH, 'utf8');

      // Remaining toast reset timers must be tracked in refs and cleared on unmount.
      assert.match(src, /const\s+copiedLinkTimerRef\s*=\s*useRef/);
      assert.match(src, /const\s+watchedAllToastTimerRef\s*=\s*useRef/);
      assert.match(src, /clearCompareToastTimer\(copiedLinkTimerRef\)/);
      assert.match(src, /clearCompareToastTimer\(watchedAllToastTimerRef\)/);

      // Consumer Markdown/CSV/JSON export buttons and handlers are removed (DOS/Rate#6029).
      assert.doesNotMatch(src, /compare-export-csv-btn/);
      assert.doesNotMatch(src, /compare-export-json-btn/);
      assert.doesNotMatch(src, /handleCopyMarkdownReport/);
      assert.doesNotMatch(src, /handleDownloadCompareCsv/);
      assert.doesNotMatch(src, /handleDownloadCompareJson/);

      // Export & clipboard helpers stay hardened and wired for copy-link.
      assert.match(src, /writeCompareClipboardText\(/);
      assert.match(src, /sanitizeCompareExportUrl\(/);
      assert.match(src, /export function buildCompareMarkdownReport\(/);
      assert.match(src, /export function sanitizeCompareExportFilename\(/);
      assert.match(src, /export function triggerCompareFileDownload\(/);
      assert.match(src, /export function buildCompareMatrixRowValues\(/);

      // Legacy unguarded calls must be gone.
      assert.doesNotMatch(
        src,
        /navigator\.clipboard\.writeText\(/,
        'component must not call navigator.clipboard.writeText directly'
      );
      assert.doesNotMatch(
        src,
        /setTimeout\(\(\)\s*=>\s*setCopiedLink\(false\)/,
        'component must not schedule untracked copiedLink setTimeout'
      );
      assert.doesNotMatch(
        src,
        /setTimeout\(\(\)\s*=>\s*setCopiedMarkdown\(false\)/,
        'component must not schedule untracked copiedMarkdown setTimeout'
      );
      assert.doesNotMatch(
        src,
        /setTimeout\(\(\)\s*=>\s*setWatchedAllToast\(false\)/,
        'component must not schedule untracked watchedAllToast setTimeout'
      );
      assert.doesNotMatch(
        src,
        /a\.click\(\);\s*URL\.revokeObjectURL\(url\);/,
        'component must not use raw unguarded anchor click + revokeObjectURL'
      );
      assert.doesNotMatch(
        src,
        /values:\s*Object\.fromEntries\(/,
        'handleDownloadCompareJson must use buildCompareMatrixRowValues instead of Object.fromEntries'
      );
    });
  });

  describe('writeCompareClipboardText', () => {
    it('writes text via navigator.clipboard.writeText and clears timeout in finally on resolve', async () => {
      const timers = makeTimerHarness();
      const written: string[] = [];
      const nav = {
        clipboard: {
          writeText(this: unknown, value: string) {
            assert.equal(this, nav.clipboard);
            written.push(value);
            return Promise.resolve();
          },
        },
      };

      const ok = await writeCompareClipboardText('https://rate.vn/compare', {
        navigator: nav,
        timeoutMs: 2_500,
        setTimeoutFn: timers.setTimeoutFn,
        clearTimeoutFn: timers.clearTimeoutFn,
      });

      assert.equal(ok, true);
      assert.deepEqual(written, ['https://rate.vn/compare']);
      assert.equal(timers.scheduled.size, 0);
      assert.deepEqual(timers.cleared, [1]);
    });

    it('resolves false and clears timeout timer when writeText rejects', async () => {
      const timers = makeTimerHarness();
      const ok = await writeCompareClipboardText('hello', {
        clipboard: {
          writeText: () => Promise.reject(new Error('Permission denied')),
        },
        timeoutMs: COMPARE_CLIPBOARD_WRITE_TIMEOUT_MS,
        setTimeoutFn: timers.setTimeoutFn,
        clearTimeoutFn: timers.clearTimeoutFn,
      });

      assert.equal(ok, false);
      assert.equal(timers.scheduled.size, 0);
      assert.deepEqual(timers.cleared, [1]);
    });

    it('resolves false on bounded timeout when writeText hangs and absorbs late rejection', async () => {
      const timers = makeTimerHarness();
      let rejectLate!: (err: Error) => void;
      const hangingPromise = new Promise<void>((_, reject) => {
        rejectLate = reject;
      });

      const pending = writeCompareClipboardText('hanging-payload', {
        clipboard: {
          writeText: () => hangingPromise,
        },
        timeoutMs: 5_000,
        setTimeoutFn: timers.setTimeoutFn,
        clearTimeoutFn: timers.clearTimeoutFn,
      });

      assert.equal(timers.scheduled.size, 1);
      assert.equal(timers.scheduled.get(1)?.ms, 5_000);
      timers.fire(1);

      const ok = await pending;
      assert.equal(ok, false);
      assert.equal(timers.scheduled.size, 0);
      assert.deepEqual(timers.cleared, []);

      // Late rejection must not cause unhandledRejection.
      rejectLate(new Error('late clipboard failure'));
      await Promise.resolve();
      await Promise.resolve();
    });

    it('handles synchronous throwing writeText, hostile getters, revoked proxies, and bad inputs', async () => {
      // Empty / non-string text
      assert.equal(await writeCompareClipboardText(''), false);
      assert.equal(
        await writeCompareClipboardText(null as unknown as string),
        false
      );

      // Hostile deps / navigator / clipboard / writeText getters
      assert.equal(
        await writeCompareClipboardText(
          'abc',
          makeRevokedProxy({}) as unknown as Parameters<
            typeof writeCompareClipboardText
          >[1]
        ),
        false
      );
      assert.equal(
        await writeCompareClipboardText('abc', {
          navigator: makeThrowingGetterObject(['clipboard']),
        }),
        false
      );
      assert.equal(
        await writeCompareClipboardText('abc', {
          navigator: {
            clipboard: makeThrowingGetterObject(['writeText']),
          },
        }),
        false
      );
      assert.equal(
        await writeCompareClipboardText('abc', {
          navigator: makeRevokedProxy({}),
        }),
        false
      );
      assert.equal(
        await writeCompareClipboardText('abc', {
          navigator: { clipboard: null },
        }),
        false
      );
      assert.equal(
        await writeCompareClipboardText('abc', {
          clipboard: { writeText: 'not-a-fn' },
        }),
        false
      );

      // Synchronous throw from writeText does not schedule or leak timers
      const timers = makeTimerHarness();
      assert.equal(
        await writeCompareClipboardText('abc', {
          clipboard: {
            writeText() {
              throw new Error('sync clipboard throw');
            },
          },
          setTimeoutFn: timers.setTimeoutFn,
          clearTimeoutFn: timers.clearTimeoutFn,
        }),
        false
      );
      assert.equal(timers.scheduled.size, 0);

      // Synchronous-firing timeout stub resolves false cleanly
      assert.equal(
        await writeCompareClipboardText('abc', {
          clipboard: {
            writeText: () => new Promise<void>(() => {}),
          },
          setTimeoutFn: (cb) => {
            cb();
            return 99 as unknown as ReturnType<typeof setTimeout>;
          },
          clearTimeoutFn: () => {
            throw new Error('should not double-clear already-fired timer');
          },
        }),
        false
      );

      // Throwing setTimeoutFn and throwing clearTimeoutFn never reject
      assert.equal(
        await writeCompareClipboardText('abc', {
          clipboard: { writeText: () => Promise.resolve() },
          setTimeoutFn: () => {
            throw new Error('timer broken');
          },
        }),
        false
      );
      assert.equal(
        await writeCompareClipboardText('abc', {
          clipboard: { writeText: () => Promise.resolve() },
          setTimeoutFn: timers.setTimeoutFn,
          clearTimeoutFn: () => {
            throw new Error('clear broken');
          },
        }),
        true
      );
    });
  });

  describe('toast timer lifecycle (scheduleCompareToastReset / clearCompareToastTimer)', () => {
    it('cancels pending timer on re-click, clears on unmount, and ignores post-unmount callbacks', () => {
      const timers = makeTimerHarness();
      const timerRef: { current: ReturnType<typeof setTimeout> | null } = {
        current: null,
      };
      const mountedRef = { current: true };
      let resetCount = 0;

      // Click 1 schedules timer 1
      scheduleCompareToastReset({
        timerRef,
        mountedRef,
        onReset: () => {
          resetCount += 1;
        },
        delayMs: 2_000,
        setTimeoutFn: timers.setTimeoutFn,
        clearTimeoutFn: timers.clearTimeoutFn,
      });
      assert.equal(timers.scheduled.size, 1);
      assert.deepEqual(timers.cleared, []);

      // Rapid click 2 cancels timer 1 before scheduling timer 2
      scheduleCompareToastReset({
        timerRef,
        mountedRef,
        onReset: () => {
          resetCount += 1;
        },
        delayMs: 2_000,
        setTimeoutFn: timers.setTimeoutFn,
        clearTimeoutFn: timers.clearTimeoutFn,
      });
      assert.deepEqual(timers.cleared, [1]);
      assert.equal(timers.scheduled.has(1), false);
      assert.equal(timers.scheduled.has(2), true);

      // Firing timer 2 resets once and clears ref
      timers.fire(2);
      assert.equal(resetCount, 1);
      assert.equal(timerRef.current, null);

      // Schedule timer 3 then unmount before it fires
      scheduleCompareToastReset({
        timerRef,
        mountedRef,
        onReset: () => {
          resetCount += 1;
        },
        delayMs: 2_200,
        setTimeoutFn: timers.setTimeoutFn,
        clearTimeoutFn: timers.clearTimeoutFn,
      });
      assert.equal(timers.scheduled.has(3), true);
      mountedRef.current = false;
      clearCompareToastTimer(timerRef, timers.clearTimeoutFn);
      assert.deepEqual(timers.cleared, [1, 3]);
      assert.equal(timerRef.current, null);

      // Scheduling while unmounted is a no-op
      scheduleCompareToastReset({
        timerRef,
        mountedRef,
        onReset: () => {
          resetCount += 1;
        },
        delayMs: 2_200,
        setTimeoutFn: timers.setTimeoutFn,
        clearTimeoutFn: timers.clearTimeoutFn,
      });
      assert.equal(timers.scheduled.size, 0);
      assert.equal(resetCount, 1);

      // Even if a timer fires after unmount without being cleared first, onReset is skipped
      mountedRef.current = true;
      scheduleCompareToastReset({
        timerRef,
        mountedRef,
        onReset: () => {
          resetCount += 1;
        },
        delayMs: 2_200,
        setTimeoutFn: timers.setTimeoutFn,
        clearTimeoutFn: timers.clearTimeoutFn,
      });
      mountedRef.current = false;
      timers.fire(4);
      assert.equal(resetCount, 1);
      assert.equal(timerRef.current, null);
    });
  });

  describe('sanitizeCompareExportUrl and Markdown report sanitization', () => {
    it('accepts valid http/https URLs, encodes pipe characters, and rejects unsafe URLs', () => {
      assert.equal(
        sanitizeCompareExportUrl(
          'https://rate.vn/compare?cat=smartphones&slugs=iphone-16,galaxy-s25'
        ),
        'https://rate.vn/compare?cat=smartphones&slugs=iphone-16,galaxy-s25'
      );
      assert.equal(
        sanitizeCompareExportUrl('http://localhost:3000/compare?cat=laptops'),
        'http://localhost:3000/compare?cat=laptops'
      );
      assert.equal(
        sanitizeCompareExportUrl('https://rate.vn/compare?q=a|b#c|d'),
        'https://rate.vn/compare?q=a%7Cb#c%7Cd'
      );

      for (const bad of [
        '',
        '   ',
        null,
        undefined,
        123,
        Symbol('url'),
        'javascript:alert(1)',
        'data:text/html,<script>alert(1)</script>',
        'file:///etc/passwd',
        '//evil.example/compare',
        'https://user:pass@rate.vn/compare',
        'https://rate.vn/compare?a=1\n| **Fake** |',
        'https://rate.vn/compare?a=1\r\nfoo',
        'https://rate.vn/compare?a=\u0000',
        'https://rate.vn/compare?a=\uD800',
        'https://rate.vn/compare?a=1 2',
        'https://rate.vn/compare\\evil',
        `https://rate.vn/compare?s=${'a'.repeat(MAX_COMPARE_EXPORT_URL_LENGTH)}`,
      ]) {
        assert.equal(
          sanitizeCompareExportUrl(bad),
          '',
          `Expected hostile URL to be rejected: ${String(bad)}`
        );
      }
    });

    it('sanitizes pipes, newlines, control chars, and lone surrogates in Markdown cells and report rows', () => {
      // Lone surrogates stripped BEFORE control chars so \uD800\u0000\uDC00 cannot fuse
      assert.equal(sanitizeCompareMarkdownCell('\uD800\u0000\uDC00'), '-');
      assert.equal(
        sanitizeCompareMarkdownCell('  Chip\r\n| Pro\u0007 \uD83D\uDCF1  '),
        'Chip - Pro \uD83D\uDCF1'
      );
      // UTF-16 safe truncation at 160 chars does not leave a trailing high surrogate
      const emojiAtBoundary = `${'a'.repeat(159)}\uD83D\uDCF1`;
      const truncated = sanitizeCompareMarkdownCell(emojiAtBoundary);
      assert.equal(truncated, 'a'.repeat(159));
      assert.equal(
        /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(
          truncated
        ),
        false
      );

      // buildCompareMarkdownMinPriceRow sanitizes row label too
      assert.equal(
        buildCompareMarkdownMinPriceRow(
          'Lowest | price\n\u0000',
          [makeProduct({ min_price: 20_000_000 })],
          'en'
        ),
        '| **Lowest - price** | 20,000,000 ₫ |'
      );

      const hostileA = makeProduct({
        slug: 'phone-a',
        name: 'Phone A | Ultra\nInjected\u0000',
        expert_rating: 9.0,
        key_specs: {
          chip: 'Snapdragon 8 | Elite\r\nGen 4',
          ram: 'Unified | LPDDR5X\u0000',
          storage: 'Flash\n| NVMe',
          battery: 'All-day | 45W\r\nFast\u0000',
        },
      });
      const hostileB = makeProduct({
        slug: 'phone-b',
        name: 'Phone B \uD800\u0000\uDC00 Pro',
        rating_score: 0,
        user_rating_weighted: 0,
        expert_rating: 8.6,
        min_price: 0,
        key_specs: makeThrowingGetterObject([
          'chip',
          'ram',
          'storage',
          'battery',
        ]),
      });

      const signal: RadarSignal = {
        verdict: 'genuine_deal',
        savingsPct: 12.5,
        fakeMarkupPct: 0,
        spreadPct: 5,
        genuineDeal: null,
        fakeSaleTrap: null,
        priceSpread: null,
      };

      const md = buildCompareMarkdownReport({
        title: 'Compare Smartphones | Table\nBreak\u0000',
        auditUrlLabel: 'Audit | URL\n',
        rawUrl: 'https://rate.vn/compare?cat=smartphones&q=a|b',
        colSpecLabel: 'Spec | Col\n',
        rowUserRatingLabel: 'User | Rating\n',
        rowExpertRatingLabel: 'Expert | Rating\n',
        rowMinPriceLabel: 'Min | Price\n',
        rowDealRadarLabel: 'Deal | Radar\n',
        rowHardwareMemoryLabel: 'Hardware | Memory\n',
        rowBatteryEnergyLabel: 'Battery | Energy\n',
        unratedShortLabel: 'Unrated | N/A\n',
        expertPrefix: 'Expert | ★',
        automatedPrefix: 'Benchmark | ★',
        products: [hostileA, hostileB],
        locale: 'en',
        getSignal: (slug) => (slug === 'phone-a' ? signal : null),
      });

      assert.ok(md.length > 0);
      // Zero control characters (except the intentional '\n' line separator) and zero lone surrogates
      assert.equal(/\p{Cc}/u.test(md.replace(/\n/g, '')), false);
      assert.equal(
        /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(
          md
        ),
        false
      );
      // Ratings must NEVER emit /10
      assert.equal(
        /\/10\b/.test(md),
        false,
        'Markdown report must never emit /10 ratings'
      );
      assert.match(md, /\/5\.0/);

      const lines = md.split('\n');
      assert.equal(lines[0], '### Compare Smartphones - Table Break');
      assert.equal(
        lines[1],
        '- **Audit - URL:** https://rate.vn/compare?cat=smartphones&q=a%7Cb'
      );

      // Every table row (starting with '|') must have exact column count = 2 products + 1 label = 4 pipes.
      const tableLines = lines.filter((line) => line.startsWith('|'));
      assert.equal(tableLines.length, 8); // header + sep + 6 data rows
      for (const row of tableLines) {
        const pipeCount = (row.match(/\|/g) ?? []).length;
        assert.equal(
          pipeCount,
          4,
          `Table row must keep exact column alignment (4 pipes): ${row}`
        );
      }
      // Verify raw non-numeric key_specs fallback branches were sanitized
      assert.match(
        md,
        /Snapdragon 8 - Elite Gen 4 \/ Unified - LPDDR5X \/ Flash - NVMe/
      );
      assert.match(md, /All-day - 45W Fast/);

      // Hostile URL omits the audit URL line instead of injecting raw text
      const mdNoUrl = buildCompareMarkdownReport({
        title: 'Compare Smartphones',
        auditUrlLabel: 'Audit URL',
        rawUrl: 'javascript:alert(1)\n| Fake | Row |',
        colSpecLabel: 'Spec',
        rowUserRatingLabel: 'User Rating',
        rowExpertRatingLabel: 'Expert Rating',
        rowMinPriceLabel: 'Min Price',
        rowDealRadarLabel: 'Deal Radar',
        rowHardwareMemoryLabel: 'Hardware',
        rowBatteryEnergyLabel: 'Battery',
        unratedShortLabel: '-',
        expertPrefix: 'Expert ★',
        automatedPrefix: 'Benchmark ★',
        products: [hostileA],
        locale: 'en',
        getSignal: () => null,
      });
      assert.doesNotMatch(mdNoUrl, /javascript:/i);
      assert.doesNotMatch(mdNoUrl, /Audit URL/);
    });
  });

  describe('sanitizeCompareExportFilename', () => {
    it('builds standard filenames for valid inputs and strips traversal, control chars, and unsafe chars', () => {
      assert.equal(
        sanitizeCompareExportFilename(
          'smartphones',
          ['iphone-16', 'galaxy-s25'],
          'csv'
        ),
        'rate-compare-smartphones-iphone-16-vs-galaxy-s25.csv'
      );
      assert.equal(
        sanitizeCompareExportFilename('laptops', ['macbook-pro-14'], '.JSON'),
        'rate-compare-laptops-macbook-pro-14.json'
      );

      const hostile = sanitizeCompareExportFilename(
        '../../etc/passwd\u0000\n',
        ['../secret\\file', 'a:b*c?"<>|\r\n', '\uD800\u0000\uDC00'],
        '../csv\u0000'
      );
      assert.equal(/[/\\:*?"<>|\p{Cc}]/u.test(hostile), false);
      assert.equal(hostile.includes('..'), false);
      assert.equal(hostile.startsWith('rate-compare-'), true);
      assert.equal(hostile.endsWith('.csv'), true);

      // Empty, non-array, sparse, and revoked-proxy slugs fall back safely
      assert.equal(
        sanitizeCompareExportFilename('', [], 'json'),
        'rate-compare-items-export.json'
      );
      assert.equal(
        sanitizeCompareExportFilename(
          null,
          makeRevokedProxy(['a', 'b']),
          undefined
        ),
        'rate-compare-items-export.txt'
      );
    });

    it('bounds total filename length while preserving extension and clean stem endings', () => {
      const longSlugs = Array.from(
        { length: 8 },
        (_, i) => `very-long-product-slug-name-${i}-${'x'.repeat(40)}`
      );
      const bounded = sanitizeCompareExportFilename(
        'smartphones',
        longSlugs,
        'json'
      );
      assert.ok(
        bounded.length <= MAX_COMPARE_EXPORT_FILENAME_LENGTH,
        `Expected filename length <= ${MAX_COMPARE_EXPORT_FILENAME_LENGTH}, got ${bounded.length}`
      );
      assert.equal(bounded.endsWith('.json'), true);
      assert.equal(bounded.endsWith('-.json'), false);

      const customBound = sanitizeCompareExportFilename(
        'smartphones',
        longSlugs,
        'csv',
        40
      );
      assert.ok(customBound.length <= 40);
      assert.equal(customBound.endsWith('.csv'), true);
    });
  });

  describe('triggerCompareFileDownload', () => {
    it('creates blob URL, appends/clicks/removes anchor, and revokes URL in finally', () => {
      const events: string[] = [];
      const revoked: string[] = [];
      let createdBlobParts: BlobPart[] | undefined;
      let createdBlobOptions: BlobPropertyBag | undefined;

      class FakeBlob {
        constructor(parts?: BlobPart[], options?: BlobPropertyBag) {
          createdBlobParts = parts;
          createdBlobOptions = options;
        }
      }

      const anchor: CompareDownloadAnchorLike = {
        href: '',
        download: '',
        rel: '',
        style: { display: '' },
        click: () => {
          events.push(`click:${anchor.href}:${anchor.download}:${anchor.rel}`);
        },
        remove: () => {
          events.push('remove');
        },
      };

      const doc: CompareDownloadDocumentLike = {
        createElement: (tag: string) => {
          events.push(`createElement:${tag}`);
          return anchor;
        },
        body: {
          appendChild: (node) => {
            assert.equal(node, anchor);
            events.push('appendChild');
          },
          removeChild: () => {
            events.push('body.removeChild');
          },
        },
      };

      const ok = triggerCompareFileDownload(
        '{"ok":true}',
        'application/json;charset=utf-8;',
        'rate-compare-smartphones-a-vs-b.json',
        {
          BlobCtor: FakeBlob as unknown as typeof Blob,
          URLObj: {
            createObjectURL: () => {
              events.push('createObjectURL');
              return 'blob:rate-1';
            },
            revokeObjectURL: (url: string) => {
              events.push(`revoke:${url}`);
              revoked.push(url);
            },
          },
          document: doc,
        }
      );

      assert.equal(ok, true);
      assert.deepEqual(createdBlobParts, ['{"ok":true}']);
      assert.deepEqual(createdBlobOptions, {
        type: 'application/json;charset=utf-8;',
      });
      assert.equal(anchor.style?.display, 'none');
      assert.deepEqual(events, [
        'createObjectURL',
        'createElement:a',
        'appendChild',
        'click:blob:rate-1:rate-compare-smartphones-a-vs-b.json:noopener',
        'remove',
        'revoke:blob:rate-1',
      ]);
      assert.deepEqual(revoked, ['blob:rate-1']);
    });

    it('always removes anchor and revokes object URL in finally when click, appendChild, or createElement throws', () => {
      class FakeBlob {
        constructor(_parts?: BlobPart[], _options?: BlobPropertyBag) {}
      }

      // 1. anchor.click() throws -> anchor still removed (via body.removeChild fallback) AND URL revoked
      {
        const events: string[] = [];
        const anchor: CompareDownloadAnchorLike = {
          href: '',
          download: '',
          click: () => {
            events.push('click-throw');
            throw new Error('click blocked');
          },
        };
        const ok = triggerCompareFileDownload('csv', 'text/csv', 'a.csv', {
          BlobCtor: FakeBlob as unknown as typeof Blob,
          createObjectURL: () => 'blob:click-err',
          revokeObjectURL: (u) => events.push(`revoke:${u}`),
          document: {
            createElement: () => anchor,
            body: {
              appendChild: () => events.push('append'),
              removeChild: () => events.push('body.removeChild'),
            },
          },
        });
        assert.equal(ok, false);
        assert.deepEqual(events, [
          'append',
          'click-throw',
          'body.removeChild',
          'revoke:blob:click-err',
        ]);
      }

      // 2. body.appendChild() throws -> remove not called, URL still revoked
      {
        const events: string[] = [];
        const anchor: CompareDownloadAnchorLike = {
          href: '',
          download: '',
          click: () => events.push('click'),
          remove: () => events.push('remove'),
        };
        const ok = triggerCompareFileDownload('csv', 'text/csv', 'a.csv', {
          BlobCtor: FakeBlob as unknown as typeof Blob,
          createObjectURL: () => 'blob:append-err',
          revokeObjectURL: (u) => events.push(`revoke:${u}`),
          document: {
            createElement: () => anchor,
            body: {
              appendChild: () => {
                events.push('append-throw');
                throw new Error('append failed');
              },
            },
          },
        });
        assert.equal(ok, false);
        assert.deepEqual(events, ['append-throw', 'revoke:blob:append-err']);
      }

      // 3. createElement() throws -> URL still revoked
      {
        const revoked: string[] = [];
        const ok = triggerCompareFileDownload('csv', 'text/csv', 'a.csv', {
          BlobCtor: FakeBlob as unknown as typeof Blob,
          createObjectURL: () => 'blob:create-err',
          revokeObjectURL: (u) => revoked.push(u),
          document: {
            createElement: () => {
              throw new Error('createElement failed');
            },
            body: {
              appendChild: () => {},
            },
          },
        });
        assert.equal(ok, false);
        assert.deepEqual(revoked, ['blob:create-err']);
      }
    });

    it('guards missing or hostile Blob, URL APIs, document, document.body, and unsafe filenames', () => {
      class FakeBlob {
        constructor(_parts?: BlobPart[], _options?: BlobPropertyBag) {}
      }
      const validAnchor = (): CompareDownloadAnchorLike => ({
        href: '',
        download: '',
        click: () => {},
        remove: () => {},
      });
      const validDoc: CompareDownloadDocumentLike = {
        createElement: validAnchor,
        body: { appendChild: () => {} },
      };

      // Invalid filenames
      for (const badName of [
        '',
        '   ',
        '..',
        '../evil.csv',
        'dir\\evil.csv',
        'bad\u0000.csv',
        'bad\uD800.csv',
      ]) {
        assert.equal(
          triggerCompareFileDownload('x', 'text/csv', badName, {
            BlobCtor: FakeBlob as unknown as typeof Blob,
            createObjectURL: () => 'blob:1',
            revokeObjectURL: () => {},
            document: validDoc,
          }),
          false
        );
      }

      // Missing Blob
      assert.equal(
        triggerCompareFileDownload('x', 'text/csv', 'a.csv', {
          BlobCtor: undefined,
          createObjectURL: () => 'blob:1',
          revokeObjectURL: () => {},
          document: validDoc,
        }),
        false
      );

      // Missing createObjectURL
      assert.equal(
        triggerCompareFileDownload('x', 'text/csv', 'a.csv', {
          BlobCtor: FakeBlob as unknown as typeof Blob,
          URLObj: {},
          document: validDoc,
        }),
        false
      );

      // Hostile URLObj getters
      assert.equal(
        triggerCompareFileDownload('x', 'text/csv', 'a.csv', {
          BlobCtor: FakeBlob as unknown as typeof Blob,
          URLObj: makeThrowingGetterObject([
            'createObjectURL',
            'revokeObjectURL',
          ]),
          document: validDoc,
        }),
        false
      );

      // Class/function URLObj (like native global URL constructor) is accepted
      {
        const classRevoked: string[] = [];
        class FakeURLClass {
          static createObjectURL() {
            return 'blob:from-class';
          }
          static revokeObjectURL(url: string) {
            classRevoked.push(url);
          }
        }
        assert.equal(
          triggerCompareFileDownload('x', 'text/csv', 'a.csv', {
            BlobCtor: FakeBlob as unknown as typeof Blob,
            URLObj: FakeURLClass,
            document: validDoc,
          }),
          true
        );
        assert.deepEqual(classRevoked, ['blob:from-class']);
      }

      // Truthy non-string createObjectURL return returns false and never passes non-string to revokeObjectURL
      {
        const bogusRevoked: unknown[] = [];
        assert.equal(
          triggerCompareFileDownload('x', 'text/csv', 'a.csv', {
            BlobCtor: FakeBlob as unknown as typeof Blob,
            createObjectURL: () => 123 as unknown as string,
            revokeObjectURL: (u) => bogusRevoked.push(u),
            document: validDoc,
          }),
          false
        );
        assert.deepEqual(bogusRevoked, []);
      }

      // Missing / null / hostile document or document.body
      assert.equal(
        triggerCompareFileDownload('x', 'text/csv', 'a.csv', {
          BlobCtor: FakeBlob as unknown as typeof Blob,
          createObjectURL: () => 'blob:1',
          revokeObjectURL: () => {},
          document: null,
        }),
        false
      );
      assert.equal(
        triggerCompareFileDownload('x', 'text/csv', 'a.csv', {
          BlobCtor: FakeBlob as unknown as typeof Blob,
          createObjectURL: () => 'blob:1',
          revokeObjectURL: () => {},
          document: { createElement: validAnchor, body: null },
        }),
        false
      );
      assert.equal(
        triggerCompareFileDownload('x', 'text/csv', 'a.csv', {
          BlobCtor: FakeBlob as unknown as typeof Blob,
          createObjectURL: () => 'blob:1',
          revokeObjectURL: () => {},
          document: makeThrowingGetterObject(['createElement', 'body']),
        }),
        false
      );

      // Throwing revokeObjectURL and throwing anchor.remove never throw out of helper
      assert.equal(
        triggerCompareFileDownload('x', 'text/csv', 'a.csv', {
          BlobCtor: FakeBlob as unknown as typeof Blob,
          createObjectURL: () => 'blob:ok',
          revokeObjectURL: () => {
            throw new Error('revoke exploded');
          },
          document: {
            createElement: () => ({
              href: '',
              download: '',
              click: () => {},
              remove: () => {
                throw new Error('remove exploded');
              },
            }),
            body: { appendChild: () => {} },
          },
        }),
        true
      );
    });
  });

  describe('buildCompareMatrixRowValues', () => {
    it('constructs a clean null-prototype record via setOwnProperty and filters unsafe keys and lone surrogates', () => {
      const products = [
        makeProduct({ slug: 'iphone-16-pro', name: 'iPhone 16 Pro' }),
        makeProduct({ slug: '__proto__', name: 'Proto Attack' }),
        makeProduct({ slug: 'constructor', name: 'Constructor Attack' }),
        makeProduct({ slug: 'prototype', name: 'Prototype Attack' }),
        makeProduct({ slug: 'CONSTRUCTOR', name: 'Mixed Case Attack' }),
        makeProduct({ slug: 'bad\uD800slug', name: 'Lone Surrogate Slug' }),
        makeProduct({ slug: 'bad\u0000slug', name: 'Control Char Slug' }),
        makeProduct({ slug: '   ', name: 'Blank Slug' }),
        makeProduct({
          slug: 'galaxy-s25',
          name: 'Galaxy S25 \uD800\uDC00\uD800',
        }),
        makeRevokedProxy(makeProduct({ slug: 'revoked' })),
      ];

      // Temporarily define a throwing setter on Object.prototype to prove setOwnProperty bypasses it.
      const testKey = 'galaxy-s25';
      Object.defineProperty(Object.prototype, testKey, {
        configurable: true,
        set() {
          throw new Error('prototype setter must not be triggered');
        },
        get() {
          return 'polluted';
        },
      });

      let values: Record<string, string>;
      try {
        values = buildCompareMatrixRowValues(products, (p) => p.name);
      } finally {
        delete (Object.prototype as Record<string, unknown>)[testKey];
      }

      assert.equal(Object.getPrototypeOf(values), null);
      assert.deepEqual(Object.keys(values), ['iphone-16-pro', 'galaxy-s25']);
      assert.equal(values['iphone-16-pro'], 'iPhone 16 Pro');
      // Valid surrogate pair preserved, trailing lone surrogate stripped
      assert.equal(values['galaxy-s25'], 'Galaxy S25 \uD800\uDC00');
      assert.equal(Object.hasOwn(values, '__proto__'), false);
      assert.equal(Object.hasOwn(values, 'constructor'), false);
      assert.equal(Object.hasOwn(values, 'prototype'), false);
      assert.equal(Object.hasOwn(values, 'CONSTRUCTOR'), false);
      assert.equal(Object.hasOwn(values, 'bad\uD800slug'), false);
      assert.equal(Object.hasOwn(values, 'bad\u0000slug'), false);
      assert.equal(
        JSON.stringify(values),
        '{"iphone-16-pro":"iPhone 16 Pro","galaxy-s25":"Galaxy S25 \uD800\uDC00"}'
      );
    });

    it('handles throwing renderValue, non-string return values, and invalid inputs gracefully', () => {
      const products = [
        makeProduct({ slug: 'throws-item' }),
        makeProduct({ slug: 'non-string-item' }),
        makeProduct({ slug: 'good-item' }),
      ];
      const values = buildCompareMatrixRowValues(products, (p) => {
        if (p.slug === 'throws-item') throw new Error('render failed');
        if (p.slug === 'non-string-item') return 42 as unknown as string;
        return 'OK';
      });
      assert.deepEqual(Object.keys(values), ['non-string-item', 'good-item']);
      assert.equal(values['non-string-item'], '-');
      assert.equal(values['good-item'], 'OK');

      // Non-array products or non-function renderValue return empty null-proto record
      const emptyA = buildCompareMatrixRowValues(
        null as unknown as MasterProduct[],
        () => 'x'
      );
      assert.equal(Object.getPrototypeOf(emptyA), null);
      assert.deepEqual(Object.keys(emptyA), []);

      const emptyB = buildCompareMatrixRowValues(
        products,
        null as unknown as (p: MasterProduct) => string
      );
      assert.equal(Object.getPrototypeOf(emptyB), null);
      assert.deepEqual(Object.keys(emptyB), []);
    });
  });
});
