import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import {
  AppRouterContext,
  type AppRouterInstance,
} from 'next/dist/shared/lib/app-router-context.shared-runtime';
import type { MasterProduct } from '@repo/shared-data';
import { pickClientMessages } from '@/lib/client-messages';
import { scoreMasterProductForLeaderboard } from '@/lib/leaderboard-engine';
import enMessages from '../../../../locales/en.json';
import viMessages from '../../../../locales/vi.json';
import VersusInteractiveScoreboard, {
  MAX_VERSUS_AUDIT_URL_LENGTH,
  MAX_VERSUS_LOCATION_SEGMENT_LENGTH,
  MAX_VERSUS_SEARCH_LENGTH,
  VERSUS_COPIED_RESET_DELAY_MS,
  VERSUS_OBJECT_URL_REVOKE_DELAY_MS,
  clearVersusCopyTimer,
  createVersusDeferredObjectUrlRevoker,
  readSafeVersusAuditUrl,
  readSafeVersusClipboard,
  readSafeVersusLocationParts,
  replaceVersusHistoryQuery,
  runGuardedVersusCopy,
  serializeVersusJsonExport,
  triggerVersusBlobDownload,
  writeVersusTextToClipboard,
  type VersusClipboardLike,
  type VersusDownloadAnchorLike,
  type VersusDownloadDocumentLike,
} from '../VersusInteractiveScoreboard';

const HERE = dirname(fileURLToPath(import.meta.url));
const COMPONENT_PATH = join(HERE, '..', 'VersusInteractiveScoreboard.tsx');
const TEST_PATH = fileURLToPath(import.meta.url);

const IntlProvider = NextIntlClientProvider as React.ComponentType<{
  readonly locale: string;
  readonly messages: Record<string, unknown>;
  readonly timeZone: string;
  readonly children?: React.ReactNode;
}>;

const stubRouter: AppRouterInstance = {
  back: () => {},
  forward: () => {},
  refresh: () => {},
  push: () => {},
  replace: () => {},
  prefetch: () => {},
  bfcacheId: 'test-wave169',
};

function makeRevokedProxy<T extends object>(target: T): T {
  const { proxy, revoke } = Proxy.revocable(target, {});
  revoke();
  return proxy;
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

  const fireAll = () => {
    for (const [id, entry] of Array.from(scheduled.entries())) {
      scheduled.delete(id);
      entry.fn();
    }
  };

  return { scheduled, cleared, setTimeoutFn, clearTimeoutFn, fire, fireAll };
}

function makeScoredPhone(slug: string, name: string, rating: number) {
  return scoreMasterProductForLeaderboard(
    {
      id: `prod-${slug}`,
      slug,
      name,
      brand: 'Brand',
      model: name,
      rating_score: rating,
      user_rating_weighted: rating,
      expert_rating: 9.0,
      min_price: 25_000_000,
      authentic_review_count: 50,
      metadata: { category_slug: 'smartphones' },
      criteria_scores: {
        display: { score: 4.8, writers: 10 },
        performance: { score: 4.9, writers: 10 },
        camera: { score: 4.7, writers: 10 },
        battery: { score: 4.6, writers: 10 },
        value: { score: 4.4, writers: 10 },
      },
    } as unknown as MasterProduct,
    'combined'
  );
}

describe('VersusInteractiveScoreboard Wave 169 hardening (DOS/Rate#5649)', () => {
  describe('static source guards and wiring invariants', () => {
    it('contains zero em-dashes, en-dashes, HTML dash entities, or unguarded legacy patterns', () => {
      for (const filePath of [COMPONENT_PATH, TEST_PATH]) {
        const src = readFileSync(filePath, 'utf8');
        assert.equal(
          /[\u2013\u2014]|&[mn]dash;/i.test(src),
          false,
          `${filePath} must contain zero Unicode em-dashes, en-dashes, or HTML dash entities`
        );
      }

      const componentSrc = readFileSync(COMPONENT_PATH, 'utf8');
      assert.match(componentSrc, /replaceVersusHistoryQuery\(/);
      assert.match(componentSrc, /readSafeVersusAuditUrl\(/);
      assert.match(componentSrc, /readSafeVersusClipboard\(/);
      assert.match(componentSrc, /writeVersusTextToClipboard\(/);
      assert.match(componentSrc, /runGuardedVersusCopy\(/);
      assert.match(componentSrc, /clearVersusCopyTimer\(copyTimerRef\)/);
      assert.doesNotMatch(componentSrc, /versus-export-csv-btn/);
      assert.doesNotMatch(componentSrc, /versus-export-json-btn/);
      assert.doesNotMatch(componentSrc, /handleDownloadVersusCsv/);
      assert.doesNotMatch(componentSrc, /handleDownloadVersusJson/);
      assert.match(componentSrc, /export function serializeVersusJsonExport\(/);
      assert.match(componentSrc, /export function triggerVersusBlobDownload\(/);

      // Ensure raw unguarded legacy patterns were removed from component handlers.
      assert.doesNotMatch(
        componentSrc,
        /window\.history\.replaceState\(/,
        'component must route history updates through replaceVersusHistoryQuery'
      );
      assert.doesNotMatch(
        componentSrc,
        /navigator\.clipboard\.writeText\(/,
        'component must route clipboard writes through guarded helpers'
      );
      assert.doesNotMatch(
        componentSrc,
        /setTimeout\(\(\)\s*=>\s*setCopiedVerdict\(false\)/,
        'component must not schedule untracked raw setTimeout for copiedVerdict'
      );
      assert.doesNotMatch(
        componentSrc,
        /a\.click\(\);\s*URL\.revokeObjectURL\(url\);/,
        'component must not synchronously revoke object URL right after a.click()'
      );
    });
  });

  describe('history URL updates (replaceVersusQuery / replaceVersusHistoryQuery)', () => {
    it('reads valid location segments and rejects hostile, throwing, or malformed locations', () => {
      assert.deepEqual(
        readSafeVersusLocationParts({
          location: {
            pathname: '/compare/iphone-16-vs-galaxy-s25',
            search: '?utm_source=seo',
            hash: '#criteria',
          },
        }),
        {
          pathname: '/compare/iphone-16-vs-galaxy-s25',
          search: '?utm_source=seo',
          hash: '#criteria',
        }
      );

      assert.deepEqual(
        readSafeVersusLocationParts({
          location: {
            pathname: '/compare/a-vs-b',
            search: '',
            hash: '',
          },
        }),
        {
          pathname: '/compare/a-vs-b',
          search: '',
          hash: '',
        }
      );

      const throwingLocationWin = {};
      Object.defineProperty(throwingLocationWin, 'location', {
        get() {
          throw new DOMException('Blocked by sandbox', 'SecurityError');
        },
      });
      assert.equal(readSafeVersusLocationParts(throwingLocationWin), null);

      for (const prop of ['pathname', 'search', 'hash'] as const) {
        const loc: Record<string, unknown> = {
          pathname: '/compare/a-vs-b',
          search: '?x=1',
          hash: '#top',
        };
        Object.defineProperty(loc, prop, {
          get() {
            throw new DOMException(`Blocked ${prop}`, 'SecurityError');
          },
        });
        assert.equal(readSafeVersusLocationParts({ location: loc }), null);
      }

      const oversized = `/${'a'.repeat(MAX_VERSUS_LOCATION_SEGMENT_LENGTH)}`;
      const badLocations: unknown[] = [
        null,
        undefined,
        'window',
        [],
        makeRevokedProxy({}),
        { location: null },
        { location: makeRevokedProxy({}) },
        { location: { pathname: '', search: '', hash: '' } },
        { location: { pathname: 'compare/a-vs-b', search: '', hash: '' } },
        { location: { pathname: '//evil.example/x', search: '', hash: '' } },
        { location: { pathname: '/\\evil.example/x', search: '', hash: '' } },
        { location: { pathname: '/compare/a?b=1', search: '', hash: '' } },
        { location: { pathname: '/compare/a#top', search: '', hash: '' } },
        { location: { pathname: '/compare/a\nb', search: '', hash: '' } },
        { location: { pathname: '/compare/\uD800', search: '', hash: '' } },
        { location: { pathname: oversized, search: '', hash: '' } },
        { location: { pathname: '/compare/a', search: 'foo=1', hash: '' } },
        { location: { pathname: '/compare/a', search: '?a=1#x', hash: '' } },
        { location: { pathname: '/compare/a', search: '?a=\x00', hash: '' } },
        {
          location: {
            pathname: '/compare/a',
            search: `?${'x'.repeat(MAX_VERSUS_SEARCH_LENGTH)}`,
            hash: '',
          },
        },
        { location: { pathname: '/compare/a', search: '', hash: 'top' } },
        { location: { pathname: '/compare/a', search: '', hash: '#\r\n' } },
        { location: { pathname: '/compare/a', search: '', hash: '#\uDC00' } },
        {
          location: {
            pathname: '/compare/a',
            search: '',
            hash: `#${'h'.repeat(MAX_VERSUS_LOCATION_SEGMENT_LENGTH)}`,
          },
        },
        {
          location: {
            pathname: '/compare/a',
            search: '',
            hash: undefined,
          },
        },
      ];
      for (const bad of badLocations) {
        assert.equal(readSafeVersusLocationParts(bad), null);
      }
    });

    it('preserves window.location.hash, passes null state for Next App Router sync, and allows search up to 8192 chars', () => {
      const calls: Array<{ state: unknown; title: string; url: unknown }> = [];
      let routerSyncedUrls: string[] = [];
      let stateGetterReads = 0;
      const historyObj = {
        get state() {
          stateGetterReads += 1;
          return { __NA: true, key: 'versus-1' };
        },
        replaceState(state: unknown, title: string, url?: string | URL | null) {
          assert.equal(
            this,
            historyObj,
            'replaceState must preserve history receiver'
          );
          calls.push({ state, title, url });
          // Mimic Next.js App Router patched replaceState: returns early when
          // data?.__NA is set, and only syncs useSearchParams/canonicalUrl otherwise.
          if (!(state && typeof state === 'object' && '__NA' in state)) {
            routerSyncedUrls.push(String(url));
          }
        },
      };
      const locationObj = {
        pathname: '/compare/iphone-16-vs-galaxy-s25',
        search: '?utm_source=newsletter',
        hash: '#criteria-breakdown',
      };
      const mockWin = { location: locationObj, history: historyObj };

      const applied = replaceVersusHistoryQuery(
        'smartphones',
        'gaming',
        { performance: 40, display: 25, battery: 20, camera: 5, value: 10 },
        ['performance', 'display', 'battery', 'camera', 'value'],
        { window: mockWin }
      );
      assert.equal(applied, true);
      assert.equal(stateGetterReads, 0, 'must not read history.state');
      assert.equal(calls.length, 1);
      assert.equal(calls[0]!.state, null);
      assert.equal(calls[0]!.title, '');
      const updatedUrl = String(calls[0]!.url);
      assert.deepEqual(routerSyncedUrls, [updatedUrl]);
      assert.ok(
        updatedUrl.startsWith('/compare/iphone-16-vs-galaxy-s25?'),
        `unexpected URL: ${updatedUrl}`
      );
      assert.ok(
        updatedUrl.includes('utm_source=newsletter'),
        'must preserve unrelated query params'
      );
      assert.ok(
        updatedUrl.includes('preset=gaming'),
        'must serialize active preset'
      );
      assert.ok(
        updatedUrl.endsWith('#criteria-breakdown'),
        'must preserve window.location.hash'
      );

      // Update location to the new search and verify identical state is a no-op
      const queryPart = updatedUrl.slice(
        locationObj.pathname.length,
        updatedUrl.indexOf('#')
      );
      locationObj.search = queryPart;
      const noop = replaceVersusHistoryQuery(
        'smartphones',
        'gaming',
        { performance: 40, display: 25, battery: 20, camera: 5, value: 10 },
        ['performance', 'display', 'battery', 'camera', 'value'],
        { window: mockWin }
      );
      assert.equal(noop, false);
      assert.equal(calls.length, 1);

      // Resetting with empty available criteria clears preset while preserving hash
      const reset = replaceVersusHistoryQuery(
        'smartphones',
        'default',
        {},
        [],
        { window: mockWin }
      );
      assert.equal(reset, true);
      assert.equal(calls.length, 2);
      assert.equal(calls[1]!.state, null);
      assert.equal(
        calls[1]!.url,
        '/compare/iphone-16-vs-galaxy-s25?utm_source=newsletter#criteria-breakdown'
      );
      assert.equal(routerSyncedUrls.length, 2);

      // Search strings between 4097 and 8192 chars (matching use-case-weights-core MAX_SEARCH_LEN) work
      const longSearch = `?pad=${'x'.repeat(5_000)}`;
      locationObj.search = longSearch;
      routerSyncedUrls = [];
      const longOk = replaceVersusHistoryQuery(
        'smartphones',
        'gaming',
        { performance: 40, display: 25, battery: 20, camera: 5, value: 10 },
        ['performance', 'display', 'battery', 'camera', 'value'],
        { window: mockWin }
      );
      assert.equal(longOk, true);
      assert.equal(routerSyncedUrls.length, 1);
      assert.ok(routerSyncedUrls[0]!.includes('preset=gaming'));
      assert.ok(routerSyncedUrls[0]!.endsWith('#criteria-breakdown'));
    });

    it('fails closed on SecurityError, missing history APIs, throwing merge, or hostile options', () => {
      // SecurityError from replaceState (e.g., sandboxed iframe or Safari rate limit)
      const securityErrWin = {
        location: {
          pathname: '/compare/a-vs-b',
          search: '',
          hash: '#top',
        },
        history: {
          replaceState() {
            throw new DOMException(
              'Attempt to use history.replaceState() more than 100 times',
              'SecurityError'
            );
          },
        },
      };
      assert.equal(
        replaceVersusHistoryQuery(
          'smartphones',
          'gaming',
          { performance: 50, battery: 50 },
          ['performance', 'battery'],
          { window: securityErrWin }
        ),
        false
      );

      // Throwing history.state getter is never read and replaceState receives null
      let capturedState: unknown = 'unset';
      let threwStateGetter = false;
      const throwingStateHistory = {
        get state() {
          threwStateGetter = true;
          throw new Error('state getter blocked');
        },
        replaceState(state: unknown) {
          capturedState = state;
        },
      };
      assert.equal(
        replaceVersusHistoryQuery(
          'smartphones',
          'gaming',
          { performance: 50, battery: 50 },
          ['performance', 'battery'],
          {
            window: {
              location: { pathname: '/compare/a-vs-b', search: '', hash: '' },
              history: throwingStateHistory,
            },
          }
        ),
        true
      );
      assert.equal(threwStateGetter, false);
      assert.equal(capturedState, null);

      // Missing history, non-function replaceState, throwing history getter
      const throwingHistoryWin = {
        location: { pathname: '/compare/a-vs-b', search: '', hash: '' },
      };
      Object.defineProperty(throwingHistoryWin, 'history', {
        get() {
          throw new DOMException('history blocked', 'SecurityError');
        },
      });
      for (const badWin of [
        null,
        undefined,
        throwingHistoryWin,
        {
          location: { pathname: '/compare/a-vs-b', search: '', hash: '' },
          history: null,
        },
        {
          location: { pathname: '/compare/a-vs-b', search: '', hash: '' },
          history: { replaceState: 'not-a-fn' },
        },
      ]) {
        assert.equal(
          replaceVersusHistoryQuery(
            'smartphones',
            'gaming',
            { performance: 50, battery: 50 },
            ['performance', 'battery'],
            { window: badWin }
          ),
          false
        );
      }

      // Throwing or malformed mergeQuery
      const validWin = {
        location: { pathname: '/compare/a-vs-b', search: '', hash: '#v' },
        history: { replaceState() {} },
      };
      assert.equal(
        replaceVersusHistoryQuery('smartphones', 'gaming', {}, ['camera'], {
          window: validWin,
          mergeQuery: () => {
            throw new Error('merge exploded');
          },
        }),
        false
      );
      for (const badMerged of ['no-question', '?a=1#inject', '?a=\x00']) {
        assert.equal(
          replaceVersusHistoryQuery('smartphones', 'gaming', {}, ['camera'], {
            window: validWin,
            mergeQuery: () => badMerged,
          }),
          false
        );
      }

      // Hostile options (revoked proxy, non-function mergeQuery)
      assert.equal(
        replaceVersusHistoryQuery(
          'smartphones',
          'gaming',
          {},
          ['camera'],
          makeRevokedProxy({}) as unknown as { window?: unknown }
        ),
        false
      );
      assert.equal(
        replaceVersusHistoryQuery('smartphones', 'gaming', {}, ['camera'], {
          window: validWin,
          mergeQuery: null as unknown as never,
        }),
        false
      );
    });
  });

  describe('audit URL reading and clipboard copy race/unmount hardening', () => {
    it('reads and sanitizes valid HTTP(S) audit URLs and rejects unsafe schemes, credentials, or control chars', () => {
      assert.equal(
        readSafeVersusAuditUrl({
          location: {
            href: 'https://rate.vn/compare/iphone-16-vs-galaxy-s25?preset=gaming#verdict',
          },
        }),
        'https://rate.vn/compare/iphone-16-vs-galaxy-s25?preset=gaming#verdict'
      );
      assert.equal(
        readSafeVersusAuditUrl({
          location: {
            href: 'http://localhost:3000/compare/a-vs-b',
          },
        }),
        'http://localhost:3000/compare/a-vs-b'
      );

      const throwingHrefLoc = {};
      Object.defineProperty(throwingHrefLoc, 'href', {
        get() {
          throw new DOMException('href blocked', 'SecurityError');
        },
      });
      assert.equal(readSafeVersusAuditUrl({ location: throwingHrefLoc }), '');

      const oversizedHref = `https://rate.vn/compare/${'a'.repeat(MAX_VERSUS_AUDIT_URL_LENGTH)}`;
      for (const bad of [
        null,
        undefined,
        [],
        makeRevokedProxy({}),
        { location: null },
        { location: makeRevokedProxy({}) },
        { location: { href: '' } },
        { location: { href: '   ' } },
        { location: { href: 42 } },
        { location: { href: 'javascript:alert(1)' } },
        { location: { href: 'data:text/html,<script>1</script>' } },
        { location: { href: 'file:///etc/passwd' } },
        { location: { href: 'about:blank' } },
        { location: { href: 'https://user:secret@rate.vn/compare/a-vs-b' } },
        { location: { href: 'https://token@rate.vn/compare/a-vs-b' } },
        {
          location: {
            href: 'https://rate.vn/compare/a-vs-b\n## injected heading',
          },
        },
        { location: { href: 'https://rate.vn/compare/\uD800' } },
        { location: { href: oversizedHref } },
      ]) {
        assert.equal(readSafeVersusAuditUrl(bad), '');
      }
    });

    it('guards navigator.clipboard access and writeText timeouts/errors', async () => {
      const writes: string[] = [];
      const clipboard: VersusClipboardLike = {
        async writeText(text: string) {
          assert.equal(this, clipboard, 'writeText must preserve receiver');
          writes.push(text);
        },
      };

      assert.equal(readSafeVersusClipboard({ clipboard }), clipboard);
      assert.equal(
        await writeVersusTextToClipboard(clipboard, '### 1v1 Verdict'),
        true
      );
      assert.deepEqual(writes, ['### 1v1 Verdict']);

      // Throwing getters and invalid navigator/clipboard shapes
      const throwingNav = {};
      Object.defineProperty(throwingNav, 'clipboard', {
        get() {
          throw new DOMException('clipboard blocked', 'SecurityError');
        },
      });
      const throwingClipboard = {};
      Object.defineProperty(throwingClipboard, 'writeText', {
        get() {
          throw new Error('writeText getter blocked');
        },
      });
      for (const badNav of [
        null,
        undefined,
        [],
        makeRevokedProxy({}),
        throwingNav,
        { clipboard: null },
        { clipboard: {} },
        { clipboard: { writeText: 'nope' } },
        { clipboard: throwingClipboard },
      ]) {
        assert.equal(readSafeVersusClipboard(badNav), null);
      }

      // Sync throw, async rejection, empty text, and timeout on hung promise
      assert.equal(await writeVersusTextToClipboard(clipboard, ''), false);
      assert.equal(await writeVersusTextToClipboard(null, 'hi'), false);
      assert.equal(
        await writeVersusTextToClipboard(throwingClipboard, 'hi'),
        false
      );
      assert.equal(
        await writeVersusTextToClipboard(
          {
            writeText() {
              throw new Error('sync clipboard denied');
            },
          },
          'hi'
        ),
        false
      );
      assert.equal(
        await writeVersusTextToClipboard(
          {
            writeText() {
              return Promise.reject(new Error('async permission denied'));
            },
          },
          'hi'
        ),
        false
      );

      let rejectHung!: (err: Error) => void;
      const hungClipboard: VersusClipboardLike = {
        writeText() {
          return new Promise<void>((_resolve, reject) => {
            rejectHung = reject;
          });
        },
      };
      const timedOut = await writeVersusTextToClipboard(
        hungClipboard,
        'hung payload',
        15
      );
      assert.equal(timedOut, false);
      // Late rejection after timeout must not cause an unhandled rejection
      rejectHung(new Error('late rejection after timeout'));
      await new Promise((resolve) => setTimeout(resolve, 5));
    });

    it('prevents overlapping clipboard races and cleans up tracked timers on unmount', async () => {
      const timers = makeTimerHarness();
      const mountedRef = { current: true };
      const seqRef = { current: 0 };
      const timerRef: { current: ReturnType<typeof setTimeout> | null } = {
        current: null,
      };
      const copiedHistory: boolean[] = [];

      const controller = {
        mountedRef,
        seqRef,
        timerRef,
        setCopied: (v: boolean) => copiedHistory.push(v),
        setTimeoutFn: timers.setTimeoutFn,
        clearTimeoutFn: timers.clearTimeoutFn,
      };

      // Overlapping click #1 (slow) and click #2 (fast): #1 must NOT clobber #2
      let resolveFirst!: (ok: boolean) => void;
      let resolveSecond!: (ok: boolean) => void;

      const p1 = runGuardedVersusCopy(
        () =>
          new Promise<boolean>((resolve) => {
            resolveFirst = resolve;
          }),
        controller
      );
      const p2 = runGuardedVersusCopy(
        () =>
          new Promise<boolean>((resolve) => {
            resolveSecond = resolve;
          }),
        controller
      );

      resolveSecond(true);
      assert.equal(await p2, true);
      assert.deepEqual(copiedHistory, [true]);
      assert.equal(timers.scheduled.size, 1);
      const secondTimerId = Array.from(timers.scheduled.keys())[0]!;
      assert.equal(
        timers.scheduled.get(secondTimerId)!.ms,
        VERSUS_COPIED_RESET_DELAY_MS
      );

      // Late failure from click #1 must be ignored completely
      resolveFirst(false);
      assert.equal(await p1, false);
      assert.deepEqual(copiedHistory, [true]);
      assert.equal(timers.scheduled.size, 1);

      // Rapid click #3 while click #2's timer is pending cancels timer #2
      const p3 = runGuardedVersusCopy(async () => true, controller);
      assert.equal(await p3, true);
      assert.deepEqual(timers.cleared, [secondTimerId]);
      assert.equal(timers.scheduled.size, 1);
      const thirdTimerId = Array.from(timers.scheduled.keys())[0]!;

      // Firing timer #3 resets copiedVerdict to false and nulls timerRef
      timers.fire(thirdTimerId);
      assert.deepEqual(copiedHistory, [true, true, false]);
      assert.equal(timerRef.current, null);

      // Click #4 followed by unmount clears timer and blocks stale callbacks
      const p4 = runGuardedVersusCopy(async () => true, controller);
      assert.equal(await p4, true);
      const fourthTimerId = Array.from(timers.scheduled.keys())[0]!;
      const staleCallback = timers.scheduled.get(fourthTimerId)!.fn;

      mountedRef.current = false;
      seqRef.current += 1;
      clearVersusCopyTimer(timerRef, timers.clearTimeoutFn);
      assert.equal(timerRef.current, null);
      assert.equal(timers.scheduled.size, 0);

      // Even if a stale timer callback fires after unmount, state is never updated
      staleCallback();
      assert.deepEqual(copiedHistory, [true, true, false, true]);

      // In-flight copy resolving after unmount updates neither state nor timers
      mountedRef.current = true;
      let resolveFifth!: (ok: boolean) => void;
      const p5 = runGuardedVersusCopy(
        () =>
          new Promise<boolean>((resolve) => {
            resolveFifth = resolve;
          }),
        controller
      );
      mountedRef.current = false;
      resolveFifth(true);
      assert.equal(await p5, false);
      assert.equal(timers.scheduled.size, 0);
      assert.deepEqual(copiedHistory, [true, true, false, true]);

      // Calling while already unmounted does not even invoke performCopy
      let invokedWhenUnmounted = false;
      const p6 = runGuardedVersusCopy(async () => {
        invokedWhenUnmounted = true;
        return true;
      }, controller);
      assert.equal(await p6, false);
      assert.equal(invokedWhenUnmounted, false);
    });

    it('handles failed copy, synchronous timer stub, and throwing setTimeout cleanly', async () => {
      const mountedRef = { current: true };
      const seqRef = { current: 0 };
      const timerRef: { current: ReturnType<typeof setTimeout> | null } = {
        current: null,
      };
      const copiedHistory: boolean[] = [];

      // Failed copy resets copied state to false
      assert.equal(
        await runGuardedVersusCopy(
          async () => {
            throw new Error('unexpected builder error');
          },
          {
            mountedRef,
            seqRef,
            timerRef,
            setCopied: (v) => copiedHistory.push(v),
          }
        ),
        false
      );
      assert.deepEqual(copiedHistory, [false]);
      assert.equal(timerRef.current, null);

      // Synchronous setTimeout stub must not leave a stale timerRef
      assert.equal(
        await runGuardedVersusCopy(async () => true, {
          mountedRef,
          seqRef,
          timerRef,
          setCopied: (v) => copiedHistory.push(v),
          setTimeoutFn: (cb) => {
            cb();
            return 99 as unknown as ReturnType<typeof setTimeout>;
          },
        }),
        true
      );
      assert.deepEqual(copiedHistory, [false, true, false]);
      assert.equal(timerRef.current, null);

      // Throwing setTimeout does not throw out of runGuardedVersusCopy
      assert.equal(
        await runGuardedVersusCopy(async () => true, {
          mountedRef,
          seqRef,
          timerRef,
          setCopied: (v) => copiedHistory.push(v),
          setTimeoutFn: () => {
            throw new Error('timer quota exceeded');
          },
        }),
        true
      );
      assert.equal(timerRef.current, null);
    });
  });

  describe('CSV and JSON download lifecycles and deferred object URL revocation', () => {
    it('serializes valid JSON payloads and returns null on circular refs, BigInt, or throwing toJSON', () => {
      const valid = serializeVersusJsonExport({ ok: true, count: 2 });
      assert.equal(valid, '{\n  "ok": true,\n  "count": 2\n}');

      const circular: Record<string, unknown> = { name: 'loop' };
      circular.self = circular;
      assert.equal(serializeVersusJsonExport(circular), null);
      assert.equal(serializeVersusJsonExport({ big: BigInt(42) }), null);
      assert.equal(
        serializeVersusJsonExport({
          toJSON() {
            throw new Error('hostile toJSON');
          },
        }),
        null
      );
      assert.equal(serializeVersusJsonExport(undefined), null);
    });

    it('defers object URL revocation, flushes all pending URLs on unmount, and caps pending queue', () => {
      const timers = makeTimerHarness();
      const revoked: string[] = [];
      const revoker = createVersusDeferredObjectUrlRevoker({
        maxPending: 2,
        revokeObjectURL: (url) => {
          revoked.push(url);
          if (url === 'blob:throw-on-revoke') {
            throw new Error('revoke threw');
          }
        },
        setTimeoutFn: timers.setTimeoutFn,
        clearTimeoutFn: timers.clearTimeoutFn,
      });

      revoker.schedule('blob:url-1');
      assert.equal(revoker.pendingCount(), 1);
      assert.deepEqual(revoked, []);
      assert.equal(
        timers.scheduled.get(1)!.ms,
        VERSUS_OBJECT_URL_REVOKE_DELAY_MS
      );

      // Timer firing revokes URL and decrements pendingCount
      timers.fire(1);
      assert.deepEqual(revoked, ['blob:url-1']);
      assert.equal(revoker.pendingCount(), 0);

      // Exceeding maxPending (2) evicts and revokes the oldest entry immediately
      revoker.schedule('blob:throw-on-revoke');
      revoker.schedule('blob:url-2');
      revoker.schedule('blob:url-3');
      assert.equal(revoker.pendingCount(), 2);
      assert.deepEqual(revoked, ['blob:url-1', 'blob:throw-on-revoke']);

      // Unmount flushAll cancels timers and revokes all remaining pending URLs
      revoker.flushAll();
      assert.equal(revoker.pendingCount(), 0);
      assert.equal(timers.scheduled.size, 0);
      assert.deepEqual(revoked, [
        'blob:url-1',
        'blob:throw-on-revoke',
        'blob:url-2',
        'blob:url-3',
      ]);

      // Repeated flushAll is idempotent
      revoker.flushAll();
      assert.equal(revoked.length, 4);

      // If setTimeout throws, revoker immediately revokes so URL never leaks
      const fallbackRevoked: string[] = [];
      const fallbackRevoker = createVersusDeferredObjectUrlRevoker({
        revokeObjectURL: (u) => fallbackRevoked.push(u),
        setTimeoutFn: () => {
          throw new Error('setTimeout blocked');
        },
      });
      fallbackRevoker.schedule('blob:no-timer');
      assert.deepEqual(fallbackRevoked, ['blob:no-timer']);
      assert.equal(fallbackRevoker.pendingCount(), 0);
    });

    it('triggers CSV/JSON downloads with deferred revoke and DOM anchor cleanup', () => {
      const timers = makeTimerHarness();
      const events: string[] = [];
      const revoked: string[] = [];
      const revoker = createVersusDeferredObjectUrlRevoker({
        revokeObjectURL: (u) => {
          revoked.push(u);
          events.push(`revoke:${u}`);
        },
        setTimeoutFn: timers.setTimeoutFn,
        clearTimeoutFn: timers.clearTimeoutFn,
      });

      const createdAnchors: VersusDownloadAnchorLike[] = [];
      const doc: VersusDownloadDocumentLike = {
        body: {
          appendChild(node) {
            events.push(`append:${node.download}`);
          },
          removeChild(node) {
            events.push(`removeChild:${node.download}`);
          },
        },
        createElement(tag) {
          assert.equal(tag, 'a');
          const anchor: VersusDownloadAnchorLike = {
            href: '',
            download: '',
            click() {
              events.push(`click:${anchor.href}:${anchor.download}`);
            },
            remove() {
              events.push(`remove:${anchor.download}`);
            },
          };
          createdAnchors.push(anchor);
          return anchor;
        },
      };

      let blobSeq = 0;
      const ok = triggerVersusBlobDownload(
        '\uFEFFcol1,col2\n1,2',
        'text/csv;charset=utf-8;',
        'rate-1v1-a-vs-b.csv',
        {
          document: doc,
          createObjectURL: () => `blob:versus-${++blobSeq}`,
          revoker,
        }
      );

      assert.equal(ok, true);
      assert.equal(createdAnchors.length, 1);
      assert.equal(createdAnchors[0]!.rel, 'noopener');
      assert.deepEqual(events, [
        'append:rate-1v1-a-vs-b.csv',
        'click:blob:versus-1:rate-1v1-a-vs-b.csv',
        'remove:rate-1v1-a-vs-b.csv',
      ]);
      // Not synchronously revoked! Deferred in revoker until timer fires or unmount flushes.
      assert.deepEqual(revoked, []);
      assert.equal(revoker.pendingCount(), 1);

      // Unmount flushes pending deferred revoke cleanly
      revoker.flushAll();
      assert.deepEqual(revoked, ['blob:versus-1']);
      assert.equal(revoker.pendingCount(), 0);

      // Works cleanly with body.removeChild fallback when anchor.remove is absent
      const fallbackEvents: string[] = [];
      const fallbackOk = triggerVersusBlobDownload(
        '{"ok":true}',
        'application/json;charset=utf-8;',
        'rate-1v1-a-vs-b.json',
        {
          document: {
            body: {
              appendChild: () => fallbackEvents.push('append'),
              removeChild: () => fallbackEvents.push('removeChild'),
            },
            createElement: () => ({
              href: '',
              download: '',
              click: () => fallbackEvents.push('click'),
            }),
          },
          createObjectURL: () => 'blob:versus-json',
          revoker,
        }
      );
      assert.equal(fallbackOk, true);
      assert.deepEqual(fallbackEvents, ['append', 'click', 'removeChild']);
      timers.fireAll();
      assert.deepEqual(revoked, ['blob:versus-1', 'blob:versus-json']);

      // Works when document.body is null (minimal DOM)
      let detachedClicked = false;
      assert.equal(
        triggerVersusBlobDownload('data', 'text/plain', 'a.txt', {
          document: {
            body: null,
            createElement: () => ({
              href: '',
              download: '',
              click: () => {
                detachedClicked = true;
              },
            }),
          },
          createObjectURL: () => 'blob:detached',
          revoker,
        }),
        true
      );
      assert.equal(detachedClicked, true);
      revoker.flushAll();
      assert.deepEqual(revoked, [
        'blob:versus-1',
        'blob:versus-json',
        'blob:detached',
      ]);
    });

    it('never leaks object URLs when createElement, appendChild, click, remove, or schedule throws', () => {
      // 1. createElement throws after createObjectURL succeeds
      const revoked1: string[] = [];
      const revoker1 = createVersusDeferredObjectUrlRevoker({
        revokeObjectURL: (u) => revoked1.push(u),
      });
      assert.equal(
        triggerVersusBlobDownload('csv', 'text/csv', 'a.csv', {
          document: {
            createElement() {
              throw new Error('DOM blocked');
            },
          },
          createObjectURL: () => 'blob:leak-check-1',
          revoker: revoker1,
        }),
        false
      );
      assert.deepEqual(revoked1, ['blob:leak-check-1']);
      assert.equal(revoker1.pendingCount(), 0);

      // 2. appendChild throws after createObjectURL succeeds
      const revoked2: string[] = [];
      assert.equal(
        triggerVersusBlobDownload('csv', 'text/csv', 'a.csv', {
          document: {
            body: {
              appendChild() {
                throw new Error('appendChild blocked');
              },
            },
            createElement: () => ({ href: '', download: '', click() {} }),
          },
          createObjectURL: () => 'blob:leak-check-2',
          revokeObjectURL: (u) => revoked2.push(u),
        }),
        false
      );
      assert.deepEqual(revoked2, ['blob:leak-check-2']);

      // 3. a.click() throws -> removes anchor AND immediately revokes object URL
      const events3: string[] = [];
      const revoker3 = createVersusDeferredObjectUrlRevoker({
        revokeObjectURL: (u) => events3.push(`revoke:${u}`),
      });
      assert.equal(
        triggerVersusBlobDownload('json', 'application/json', 'a.json', {
          document: {
            body: {
              appendChild: () => events3.push('append'),
            },
            createElement: () => ({
              href: '',
              download: '',
              click() {
                events3.push('click-throw');
                throw new Error('click blocked');
              },
              remove() {
                events3.push('remove');
              },
            }),
          },
          createObjectURL: () => 'blob:leak-check-3',
          revoker: revoker3,
        }),
        false
      );
      assert.deepEqual(events3, [
        'append',
        'click-throw',
        'remove',
        'revoke:blob:leak-check-3',
      ]);
      assert.equal(revoker3.pendingCount(), 0);

      // 4. Both anchor.remove() and revokeObjectURL() throw -> swallowed cleanly
      assert.equal(
        triggerVersusBlobDownload('json', 'application/json', 'a.json', {
          document: {
            body: { appendChild() {} },
            createElement: () => ({
              href: '',
              download: '',
              click() {
                throw new Error('click failed');
              },
              remove() {
                throw new Error('remove failed');
              },
            }),
          },
          createObjectURL: () => 'blob:double-throw',
          revokeObjectURL() {
            throw new Error('revoke failed');
          },
        }),
        false
      );

      // 5. Hostile revoker.schedule() throwing after click still revokes immediately
      const revoked5: string[] = [];
      assert.equal(
        triggerVersusBlobDownload('json', 'application/json', 'a.json', {
          document: {
            body: { appendChild() {} },
            createElement: () => ({ href: '', download: '', click() {} }),
          },
          createObjectURL: () => 'blob:schedule-throw',
          revokeObjectURL: (u) => revoked5.push(u),
          revoker: {
            schedule() {
              throw new Error('schedule exploded');
            },
            revokeNow() {},
            flushAll() {},
            pendingCount: () => 0,
          },
        }),
        false
      );
      assert.deepEqual(revoked5, ['blob:schedule-throw']);

      // 6. new Blob throws, createObjectURL missing/throws/returns empty, invalid args, revoked proxy options
      assert.equal(
        triggerVersusBlobDownload('csv', 'text/csv', 'a.csv', {
          BlobCtor: function ThrowingBlob() {
            throw new Error('Blob unsupported');
          } as unknown as typeof Blob,
          document: {
            createElement: () => ({ href: '', download: '', click() {} }),
          },
          createObjectURL: () => 'blob:unused',
        }),
        false
      );
      assert.equal(
        triggerVersusBlobDownload('csv', 'text/csv', 'a.csv', {
          document: {
            createElement: () => ({ href: '', download: '', click() {} }),
          },
          createObjectURL: undefined,
        }),
        false
      );
      assert.equal(
        triggerVersusBlobDownload('csv', 'text/csv', 'a.csv', {
          document: {
            createElement: () => ({ href: '', download: '', click() {} }),
          },
          createObjectURL: () => '',
        }),
        false
      );
      assert.equal(
        triggerVersusBlobDownload('csv', '', 'a.csv', {
          document: {
            createElement: () => ({ href: '', download: '', click() {} }),
          },
          createObjectURL: () => 'blob:x',
        }),
        false
      );
      assert.equal(
        triggerVersusBlobDownload('csv', 'text/csv', 'bad\nname.csv', {
          document: {
            createElement: () => ({ href: '', download: '', click() {} }),
          },
          createObjectURL: () => 'blob:x',
        }),
        false
      );
      assert.equal(
        triggerVersusBlobDownload(
          'csv',
          'text/csv',
          'a.csv',
          makeRevokedProxy({}) as unknown as {
            document?: VersusDownloadDocumentLike;
          }
        ),
        false
      );
    });
  });

  describe('SSR zero-regression smoke check', () => {
    it('renders VersusInteractiveScoreboard cleanly in vi and en with zero console errors', () => {
      const scoreA = makeScoredPhone('phone-a', 'Phone A', 4.8);
      const scoreB = makeScoredPhone('phone-b', 'Phone B', 4.6);

      for (const locale of ['vi', 'en'] as const) {
        const messages = pickClientMessages(
          (locale === 'en' ? enMessages : viMessages) as unknown as Record<
            string,
            unknown
          >,
          'compare'
        );
        const errors: unknown[] = [];
        const origError = console.error;
        console.error = (...args: unknown[]) => {
          errors.push(args);
          origError(...args);
        };
        let html = '';
        try {
          html = renderToStaticMarkup(
            React.createElement(
              AppRouterContext.Provider,
              { value: stubRouter },
              React.createElement(
                IntlProvider,
                { locale, messages, timeZone: 'Asia/Ho_Chi_Minh' },
                React.createElement(VersusInteractiveScoreboard, {
                  scoreA,
                  scoreB,
                  locale,
                })
              )
            )
          );
        } finally {
          console.error = origError;
        }
        assert.equal(errors.length, 0, `${locale}: expected 0 console errors`);
        assert.ok(html.includes('data-testid="versus-verdict"'));
        assert.equal(
          html.includes('data-testid="versus-export-csv-btn"'),
          false
        );
        assert.equal(
          html.includes('data-testid="versus-export-json-btn"'),
          false
        );
      }
    });
  });
});
