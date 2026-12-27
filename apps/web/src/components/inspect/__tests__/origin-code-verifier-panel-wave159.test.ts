import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { afterEach, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import enMessages from '../../../../locales/en.json';
import viMessages from '../../../../locales/vi.json';
import { pickClientMessages } from '@/lib/client-messages';
import {
  verifyOriginCode,
  type OriginVerificationResult,
  type QrUrlVerificationResult,
} from '@/lib/origin-code-verify';
import type { OriginHistoryEntry } from '@/lib/origin-history';
import {
  ORIGIN_IMAGE_MAX_BYTES,
  type OriginImageDecodeResult,
} from '@/lib/origin-image-decode';
import type { OriginCatalogLookupOutcome } from '../origin-catalog-lookup';
import OriginCodeVerifierPanel, {
  MAX_QUICK_SEARCH_NAME_LENGTH,
  dispatchQrHandoff,
  normalizeOriginCatalogLookupOutcome,
  preflightOriginImageFile,
  resetFileInputValueSafe,
  resolveHistoryEntryVerification,
  resolveSafeQrHandoffUrl,
  runOriginImageUploadFlow,
  safeClearOriginHistory,
  safeReadOriginHistory,
  safeRecordOriginHistory,
  safeSanitizeOriginQrUrl,
  sanitizeQuickSearchName,
  startOriginCatalogLookup,
  submitQuickSearchName,
  validateDecodedOriginPayload,
  type ImageUploadStatus,
  type LocalVerificationOverride,
} from '../OriginCodeVerifierPanel';

const here = dirname(fileURLToPath(import.meta.url));
const panelSourcePath = join(here, '..', 'OriginCodeVerifierPanel.tsx');

const IntlProvider = NextIntlClientProvider as React.ComponentType<{
  readonly locale: string;
  readonly messages: Record<string, unknown>;
  readonly timeZone: string;
  readonly children?: React.ReactNode;
}>;

const RAW_MESSAGES = {
  vi: viMessages as unknown as Record<string, unknown>,
  en: enMessages as unknown as Record<string, unknown>,
} as const;

function createDeferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeFakeImageFile(options?: {
  readonly name?: string;
  readonly type?: string;
  readonly byteLength?: number;
}) {
  const bytes = new Uint8Array(options?.byteLength ?? 16);
  const blob = new Blob([bytes], {
    type: options?.type ?? 'image/png',
  });
  return Object.assign(blob, {
    name: options?.name ?? 'barcode.png',
  });
}

function installTimerSpy() {
  const origSetTimeout = globalThis.setTimeout;
  const origClearTimeout = globalThis.clearTimeout;
  const activeTimers = new Set<ReturnType<typeof setTimeout>>();
  let createdCount = 0;
  let clearedCount = 0;

  globalThis.setTimeout = ((
    callback: (...args: unknown[]) => void,
    ms?: number,
    ...args: unknown[]
  ) => {
    createdCount += 1;
    const handle = origSetTimeout(() => {
      activeTimers.delete(handle);
      callback(...args);
    }, ms);
    activeTimers.add(handle);
    return handle;
  }) as typeof setTimeout;

  globalThis.clearTimeout = ((handle?: ReturnType<typeof setTimeout>) => {
    if (handle !== undefined && activeTimers.has(handle)) {
      activeTimers.delete(handle);
      clearedCount += 1;
    }
    return origClearTimeout(handle);
  }) as typeof clearTimeout;

  return {
    getCreatedCount: () => createdCount,
    getClearedCount: () => clearedCount,
    getActiveCount: () => activeTimers.size,
    restore: () => {
      for (const handle of activeTimers) {
        origClearTimeout(handle);
      }
      activeTimers.clear();
      globalThis.setTimeout = origSetTimeout;
      globalThis.clearTimeout = origClearTimeout;
    },
  };
}

function flushMicrotasks(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

describe('OriginCodeVerifierPanel Wave 159 hardening (DOS/Rate#5521)', () => {
  const cleanups: Array<() => void> = [];

  afterEach(() => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop();
      try {
        fn?.();
      } catch {
        // Ignore cleanup errors.
      }
    }
  });

  describe('startOriginCatalogLookup & normalizeOriginCatalogLookupOutcome', () => {
    test('resolves matched lookup cleanly, clears abortRef, and leaks zero timers', async () => {
      const timerSpy = installTimerSpy();
      cleanups.push(() => timerSpy.restore());

      const abortRef: { current: AbortController | null } = { current: null };
      const isMountedRef = { current: true };
      const lookupSeqRef = { current: 0 };
      const updates: OriginCatalogLookupOutcome[] = [];

      const expected: OriginCatalogLookupOutcome = {
        status: 'unmatched',
        gtin: '8934588012112',
        schemaReady: true,
      };

      const { promise } = startOriginCatalogLookup({
        gtin: '8934588012112',
        abortRef,
        isMountedRef,
        lookupSeqRef,
        setCatalogLookup: (outcome) => updates.push(outcome),
        fetchLookup: async (_gtin, opts) => {
          assert.ok(abortRef.current !== null);
          assert.equal(opts?.signal, abortRef.current.signal);
          return expected;
        },
        timeoutMs: 500,
      });

      const result = await promise;
      assert.deepEqual(result, expected);
      assert.deepEqual(updates, [
        { status: 'loading', gtin: '8934588012112' },
        expected,
      ]);
      assert.equal(abortRef.current, null);
      assert.equal(timerSpy.getActiveCount(), 0);
      assert.equal(timerSpy.getClearedCount(), 1);
    });

    test('transitions cleanly to error on async rejection or sync throw without unhandled rejection', async () => {
      const unhandled: unknown[] = [];
      const onUnhandled = (reason: unknown) => unhandled.push(reason);
      process.on('unhandledRejection', onUnhandled);
      cleanups.push(() => process.off('unhandledRejection', onUnhandled));

      const abortRef: { current: AbortController | null } = { current: null };
      const isMountedRef = { current: true };
      const lookupSeqRef = { current: 0 };
      const updates: OriginCatalogLookupOutcome[] = [];

      const asyncRun = startOriginCatalogLookup({
        gtin: '8934588012112',
        abortRef,
        isMountedRef,
        lookupSeqRef,
        setCatalogLookup: (outcome) => updates.push(outcome),
        fetchLookup: async () => {
          throw new Error('network exploded');
        },
        timeoutMs: 200,
      });

      const asyncResult = await asyncRun.promise;
      assert.deepEqual(asyncResult, {
        status: 'error',
        gtin: '8934588012112',
      });
      assert.equal(abortRef.current, null);

      const syncRun = startOriginCatalogLookup({
        gtin: '8934588012112',
        abortRef,
        isMountedRef,
        lookupSeqRef,
        setCatalogLookup: (outcome) => updates.push(outcome),
        fetchLookup: () => {
          throw new Error('sync boom');
        },
        timeoutMs: 200,
      });

      const syncResult = await syncRun.promise;
      assert.deepEqual(syncResult, {
        status: 'error',
        gtin: '8934588012112',
      });
      assert.equal(abortRef.current, null);
      assert.deepEqual(updates, [
        { status: 'loading', gtin: '8934588012112' },
        { status: 'error', gtin: '8934588012112' },
        { status: 'loading', gtin: '8934588012112' },
        { status: 'error', gtin: '8934588012112' },
      ]);

      await flushMicrotasks();
      assert.equal(unhandled.length, 0);
    });

    test('transitions cleanly to error on outer timeout, aborts signal, clears abortRef, and ignores late rejection', async () => {
      const unhandled: unknown[] = [];
      const onUnhandled = (reason: unknown) => unhandled.push(reason);
      process.on('unhandledRejection', onUnhandled);
      cleanups.push(() => process.off('unhandledRejection', onUnhandled));

      const deferred = createDeferred<OriginCatalogLookupOutcome | null>();
      const abortRef: { current: AbortController | null } = { current: null };
      const isMountedRef = { current: true };
      const lookupSeqRef = { current: 0 };
      const updates: OriginCatalogLookupOutcome[] = [];
      let capturedSignal: AbortSignal | undefined;

      const { promise } = startOriginCatalogLookup({
        gtin: '8934588012112',
        abortRef,
        isMountedRef,
        lookupSeqRef,
        setCatalogLookup: (outcome) => updates.push(outcome),
        fetchLookup: async (_gtin, opts) => {
          capturedSignal = opts?.signal;
          return deferred.promise;
        },
        timeoutMs: 20,
      });

      const result = await promise;
      assert.deepEqual(result, { status: 'error', gtin: '8934588012112' });
      assert.equal(capturedSignal?.aborted, true);
      assert.equal(abortRef.current, null);
      assert.deepEqual(updates, [
        { status: 'loading', gtin: '8934588012112' },
        { status: 'error', gtin: '8934588012112' },
      ]);

      // Rejecting the hung promise after timeout must not overwrite state or leak unhandled rejection.
      deferred.reject(new Error('late timeout rejection'));
      await flushMicrotasks();
      assert.equal(updates.length, 2);
      assert.equal(unhandled.length, 0);
    });

    test('handles timeout when fetchLookup resolves null synchronously upon abort', async () => {
      const abortRef: { current: AbortController | null } = { current: null };
      const isMountedRef = { current: true };
      const lookupSeqRef = { current: 0 };
      const updates: OriginCatalogLookupOutcome[] = [];

      const { promise } = startOriginCatalogLookup({
        gtin: '8934588012112',
        abortRef,
        isMountedRef,
        lookupSeqRef,
        setCatalogLookup: (outcome) => updates.push(outcome),
        fetchLookup: (_gtin, opts) =>
          new Promise((resolve) => {
            opts?.signal?.addEventListener('abort', () => resolve(null), {
              once: true,
            });
          }),
        timeoutMs: 20,
      });

      const result = await promise;
      assert.deepEqual(result, { status: 'error', gtin: '8934588012112' });
      assert.equal(abortRef.current, null);
      assert.deepEqual(updates, [
        { status: 'loading', gtin: '8934588012112' },
        { status: 'error', gtin: '8934588012112' },
      ]);
    });

    test('monotonic lookupSeqRef prevents stale response from overwriting newer lookup or clobbering abortRef', async () => {
      const firstDeferred = createDeferred<OriginCatalogLookupOutcome | null>();
      const secondDeferred =
        createDeferred<OriginCatalogLookupOutcome | null>();
      const abortRef: { current: AbortController | null } = { current: null };
      const isMountedRef = { current: true };
      const lookupSeqRef = { current: 0 };
      const updates: OriginCatalogLookupOutcome[] = [];
      const signals: Array<AbortSignal | undefined> = [];

      const run1 = startOriginCatalogLookup({
        gtin: '8934588012112',
        abortRef,
        isMountedRef,
        lookupSeqRef,
        setCatalogLookup: (outcome) => updates.push(outcome),
        fetchLookup: (_gtin, opts) => {
          signals.push(opts?.signal);
          return firstDeferred.promise;
        },
        timeoutMs: 500,
      });

      const controller1 = abortRef.current;
      assert.ok(controller1 !== null);
      await flushMicrotasks();

      const run2 = startOriginCatalogLookup({
        gtin: '036000291452',
        abortRef,
        isMountedRef,
        lookupSeqRef,
        setCatalogLookup: (outcome) => updates.push(outcome),
        fetchLookup: (_gtin, opts) => {
          signals.push(opts?.signal);
          return secondDeferred.promise;
        },
        timeoutMs: 500,
      });

      const controller2 = abortRef.current;
      assert.ok(controller2 !== null && controller2 !== controller1);
      await flushMicrotasks();
      assert.equal(controller1.signal.aborted, true);
      assert.equal(controller2.signal.aborted, false);
      assert.equal(signals[0]?.aborted, true);
      assert.equal(signals[1]?.aborted, false);

      // Even if run1 resolves late with a matched payload, it is ignored and must not clear controller2.
      firstDeferred.resolve({
        status: 'unmatched',
        gtin: '8934588012112',
        schemaReady: true,
      });
      assert.equal(await run1.promise, null);
      assert.equal(abortRef.current, controller2);

      const secondOutcome: OriginCatalogLookupOutcome = {
        status: 'rate_limited',
        gtin: '036000291452',
      };
      secondDeferred.resolve(secondOutcome);
      assert.deepEqual(await run2.promise, secondOutcome);
      assert.equal(abortRef.current, null);
      assert.deepEqual(updates, [
        { status: 'loading', gtin: '8934588012112' },
        { status: 'loading', gtin: '036000291452' },
        secondOutcome,
      ]);
    });

    test('cancel() aborts in-flight lookup, clears timer immediately, and prevents state updates after unmount', async () => {
      const timerSpy = installTimerSpy();
      cleanups.push(() => timerSpy.restore());

      const deferred = createDeferred<OriginCatalogLookupOutcome | null>();
      const abortRef: { current: AbortController | null } = { current: null };
      const isMountedRef = { current: true };
      const lookupSeqRef = { current: 0 };
      const updates: OriginCatalogLookupOutcome[] = [];

      const { promise, cancel } = startOriginCatalogLookup({
        gtin: '8934588012112',
        abortRef,
        isMountedRef,
        lookupSeqRef,
        setCatalogLookup: (outcome) => updates.push(outcome),
        fetchLookup: () => deferred.promise,
        timeoutMs: 5_000,
      });

      assert.equal(timerSpy.getActiveCount(), 1);
      isMountedRef.current = false;
      cancel();

      assert.equal(abortRef.current, null);
      assert.equal(await promise, null);
      assert.equal(timerSpy.getActiveCount(), 0);

      deferred.resolve({
        status: 'unmatched',
        gtin: '8934588012112',
        schemaReady: true,
      });
      await flushMicrotasks();
      assert.deepEqual(updates, [{ status: 'loading', gtin: '8934588012112' }]);
    });

    test('resets to idle when gtin is null and normalizes malformed outcomes to error', async () => {
      const abortRef: { current: AbortController | null } = {
        current: new AbortController(),
      };
      const prevController = abortRef.current;
      const isMountedRef = { current: true };
      const lookupSeqRef = { current: 0 };
      const updates: OriginCatalogLookupOutcome[] = [];

      const idleRun = startOriginCatalogLookup({
        gtin: null,
        abortRef,
        isMountedRef,
        lookupSeqRef,
        setCatalogLookup: (outcome) => updates.push(outcome),
      });

      assert.deepEqual(await idleRun.promise, { status: 'idle' });
      assert.equal(prevController?.signal.aborted, true);
      assert.equal(abortRef.current, null);
      assert.deepEqual(updates, [{ status: 'idle' }]);

      // Unexpected null without abort transitions cleanly to error.
      const nullRun = startOriginCatalogLookup({
        gtin: '8934588012112',
        abortRef,
        isMountedRef,
        lookupSeqRef,
        setCatalogLookup: (outcome) => updates.push(outcome),
        fetchLookup: async () => null,
      });
      assert.deepEqual(await nullRun.promise, {
        status: 'error',
        gtin: '8934588012112',
      });

      // normalizeOriginCatalogLookupOutcome rejects loading/unknown/malformed shapes.
      assert.deepEqual(
        normalizeOriginCatalogLookupOutcome('8934588012112', null),
        { status: 'error', gtin: '8934588012112' }
      );
      assert.deepEqual(
        normalizeOriginCatalogLookupOutcome('8934588012112', {
          status: 'loading',
          gtin: '8934588012112',
        }),
        { status: 'error', gtin: '8934588012112' }
      );
      assert.deepEqual(
        normalizeOriginCatalogLookupOutcome('8934588012112', {
          status: 'matched',
          gtin: '8934588012112',
          match: null,
        }),
        { status: 'error', gtin: '8934588012112' }
      );
      assert.deepEqual(
        normalizeOriginCatalogLookupOutcome('8934588012112', {
          status: 'unmatched',
          gtin: '8934588012112',
          schemaReady: 'yes',
        }),
        { status: 'error', gtin: '8934588012112' }
      );
      assert.deepEqual(
        normalizeOriginCatalogLookupOutcome(
          '8934588012112',
          Object.create({ status: 'rate_limited', gtin: '8934588012112' })
        ),
        { status: 'error', gtin: '8934588012112' }
      );
    });
  });

  describe('preflightOriginImageFile, validateDecodedOriginPayload & runOriginImageUploadFlow', () => {
    test('preflight rejects empty, oversized, wrong-MIME, non-object, and throwing files without invoking decoder', async () => {
      assert.deepEqual(preflightOriginImageFile(null), { kind: 'empty' });
      assert.deepEqual(preflightOriginImageFile(undefined), { kind: 'empty' });
      assert.deepEqual(preflightOriginImageFile('not-a-file'), {
        kind: 'error',
        reason: 'invalid_type',
      });
      assert.deepEqual(
        preflightOriginImageFile(makeFakeImageFile({ byteLength: 0 })),
        { kind: 'error', reason: 'empty_file' }
      );
      assert.deepEqual(
        preflightOriginImageFile({
          size: ORIGIN_IMAGE_MAX_BYTES + 1,
          type: 'image/png',
          name: 'huge.png',
        }),
        { kind: 'error', reason: 'file_too_large' }
      );
      assert.deepEqual(
        preflightOriginImageFile(
          makeFakeImageFile({ name: 'doc.pdf', type: 'application/pdf' })
        ),
        { kind: 'error', reason: 'invalid_type' }
      );
      assert.deepEqual(
        preflightOriginImageFile(
          makeFakeImageFile({ name: 'xss.svg', type: 'image/svg+xml' })
        ),
        { kind: 'error', reason: 'invalid_type' }
      );

      const hostileFile = new Proxy(
        {},
        {
          get() {
            throw new Error('hostile getter');
          },
        }
      );
      assert.deepEqual(preflightOriginImageFile(hostileFile), {
        kind: 'error',
        reason: 'decode_failed',
      });

      let decodeCalls = 0;
      const decodingStates: boolean[] = [];
      const statuses: Array<ImageUploadStatus | null> = [];
      const seqRef = { current: 0 };

      const result = await runOriginImageUploadFlow({
        file: makeFakeImageFile({ name: 'doc.pdf', type: 'application/pdf' }),
        isMountedRef: { current: true },
        imageDecodeSeqRef: seqRef,
        latestVerificationRef: { current: null },
        setImageDecoding: (v) => decodingStates.push(v),
        setImageStatus: (s) => statuses.push(s),
        setLocalOverride: () => {
          throw new Error('should not override on preflight error');
        },
        decodeFile: async () => {
          decodeCalls += 1;
          return { ok: true, rawValue: '8934588012112', format: 'ean_13' };
        },
      });

      assert.equal(decodeCalls, 0);
      assert.equal(seqRef.current, 1);
      assert.deepEqual(decodingStates, [false]);
      assert.deepEqual(statuses, [{ kind: 'error', reason: 'invalid_type' }]);
      assert.deepEqual(result, { kind: 'error', reason: 'invalid_type' });
    });

    test('validates decoded payloads strictly and blocks prototype-inherited or malformed results', () => {
      assert.deepEqual(validateDecodedOriginPayload(null), {
        ok: false,
        reason: 'decode_failed',
      });
      assert.deepEqual(
        validateDecodedOriginPayload({
          ok: true,
          rawValue: '   \u0000\uD800  ',
        }),
        { ok: false, reason: 'no_code_found' }
      );
      assert.deepEqual(
        validateDecodedOriginPayload({ ok: true, rawValue: 12345 }),
        { ok: false, reason: 'decode_failed' }
      );
      assert.deepEqual(
        validateDecodedOriginPayload({ ok: false, reason: 'not_a_real_error' }),
        { ok: false, reason: 'decode_failed' }
      );
      assert.deepEqual(
        validateDecodedOriginPayload(
          Object.create({ ok: true, rawValue: '8934588012112' })
        ),
        { ok: false, reason: 'decode_failed' }
      );
      assert.deepEqual(
        validateDecodedOriginPayload({
          ok: true,
          rawValue: '  8934588012112\u0007\uD800 ',
          format: 'ean_13',
        }),
        { ok: true, rawValue: '8934588012112', format: 'ean_13' }
      );
    });

    test('always resets imageDecoding on decode rejection, decode timeout, and verifyOriginCode throw', async () => {
      const unhandled: unknown[] = [];
      const onUnhandled = (reason: unknown) => unhandled.push(reason);
      process.on('unhandledRejection', onUnhandled);
      cleanups.push(() => process.off('unhandledRejection', onUnhandled));

      const timerSpy = installTimerSpy();
      cleanups.push(() => timerSpy.restore());

      // 1. Async decode rejection
      {
        const decodingStates: boolean[] = [];
        const statuses: Array<ImageUploadStatus | null> = [];
        const res = await runOriginImageUploadFlow({
          file: makeFakeImageFile(),
          isMountedRef: { current: true },
          imageDecodeSeqRef: { current: 0 },
          latestVerificationRef: { current: null },
          setImageDecoding: (v) => decodingStates.push(v),
          setImageStatus: (s) => statuses.push(s),
          setLocalOverride: () => {},
          decodeFile: async () => {
            throw new Error('decoder crashed');
          },
          timeoutMs: 200,
        });
        assert.deepEqual(res, { kind: 'error', reason: 'decode_failed' });
        assert.deepEqual(decodingStates, [true, false]);
        assert.deepEqual(statuses, [
          null,
          { kind: 'error', reason: 'decode_failed' },
        ]);
      }

      // 2. Hung decode exceeding bounded timeout
      {
        const deferred = createDeferred<OriginImageDecodeResult>();
        const decodingStates: boolean[] = [];
        const statuses: Array<ImageUploadStatus | null> = [];
        const res = await runOriginImageUploadFlow({
          file: makeFakeImageFile(),
          isMountedRef: { current: true },
          imageDecodeSeqRef: { current: 0 },
          latestVerificationRef: { current: null },
          setImageDecoding: (v) => decodingStates.push(v),
          setImageStatus: (s) => statuses.push(s),
          setLocalOverride: () => {},
          decodeFile: () => deferred.promise,
          timeoutMs: 20,
        });
        assert.deepEqual(res, { kind: 'error', reason: 'decode_failed' });
        assert.deepEqual(decodingStates, [true, false]);
        assert.deepEqual(statuses, [
          null,
          { kind: 'error', reason: 'decode_failed' },
        ]);

        deferred.reject(new Error('late decode rejection after timeout'));
        await flushMicrotasks();
      }

      // 3. verifyOriginCode throws synchronously
      {
        const decodingStates: boolean[] = [];
        const statuses: Array<ImageUploadStatus | null> = [];
        const res = await runOriginImageUploadFlow({
          file: makeFakeImageFile(),
          isMountedRef: { current: true },
          imageDecodeSeqRef: { current: 0 },
          latestVerificationRef: { current: null },
          setImageDecoding: (v) => decodingStates.push(v),
          setImageStatus: (s) => statuses.push(s),
          setLocalOverride: () => {},
          decodeFile: async () => ({
            ok: true,
            rawValue: '8934588012112',
            format: 'ean_13',
          }),
          verifyCode: () => {
            throw new Error('verify blew up');
          },
          timeoutMs: 200,
        });
        assert.deepEqual(res, { kind: 'error', reason: 'decode_failed' });
        assert.deepEqual(decodingStates, [true, false]);
        assert.deepEqual(statuses, [
          null,
          { kind: 'error', reason: 'decode_failed' },
        ]);
      }

      assert.equal(timerSpy.getActiveCount(), 0);
      assert.equal(unhandled.length, 0);
    });

    test('enforces sequence guard and isMountedRef across overlapping image decodes', async () => {
      const firstDeferred = createDeferred<OriginImageDecodeResult>();
      const secondDeferred = createDeferred<OriginImageDecodeResult>();
      const isMountedRef = { current: true };
      const imageDecodeSeqRef = { current: 0 };
      const latestVerificationRef = {
        current: verifyOriginCode('036000291452'),
      };
      const decodingStates: boolean[] = [];
      const statuses: Array<ImageUploadStatus | null> = [];
      const overrides: Array<LocalVerificationOverride | null> = [];

      const run1 = runOriginImageUploadFlow({
        file: makeFakeImageFile({ name: 'first.png' }),
        isMountedRef,
        imageDecodeSeqRef,
        latestVerificationRef,
        setImageDecoding: (v) => decodingStates.push(v),
        setImageStatus: (s) => statuses.push(s),
        setLocalOverride: (o) => overrides.push(o),
        decodeFile: () => firstDeferred.promise,
        timeoutMs: 500,
      });

      const run2 = runOriginImageUploadFlow({
        file: makeFakeImageFile({ name: 'second.png' }),
        isMountedRef,
        imageDecodeSeqRef,
        latestVerificationRef,
        setImageDecoding: (v) => decodingStates.push(v),
        setImageStatus: (s) => statuses.push(s),
        setLocalOverride: (o) => overrides.push(o),
        decodeFile: () => secondDeferred.promise,
        timeoutMs: 500,
      });

      secondDeferred.resolve({
        ok: true,
        rawValue: '8934588012112',
        format: 'ean_13',
      });
      assert.deepEqual(await run2, { kind: 'success' });
      assert.equal(overrides.length, 1);
      assert.equal(overrides[0]?.source, 'image');
      assert.equal(overrides[0]?.baseProp, latestVerificationRef.current);
      assert.equal(
        overrides[0]?.result.kind === 'ean13'
          ? overrides[0].result.normalizedCode
          : null,
        '8934588012112'
      );

      // Late resolution from superseded run1 must not overwrite state or toggle imageDecoding.
      firstDeferred.resolve({ ok: false, reason: 'no_code_found' });
      assert.equal(await run1, null);
      assert.equal(overrides.length, 1);
      assert.deepEqual(statuses, [null, null, { kind: 'success' }]);
      assert.deepEqual(decodingStates, [true, true, false]);

      // Unmounting mid-flight suppresses all post-unmount state updates.
      const thirdDeferred = createDeferred<OriginImageDecodeResult>();
      const statusesBeforeUnmount = statuses.length;
      const decodingBeforeUnmount = decodingStates.length;
      const run3 = runOriginImageUploadFlow({
        file: makeFakeImageFile({ name: 'third.png' }),
        isMountedRef,
        imageDecodeSeqRef,
        latestVerificationRef,
        setImageDecoding: (v) => decodingStates.push(v),
        setImageStatus: (s) => statuses.push(s),
        setLocalOverride: (o) => overrides.push(o),
        decodeFile: () => thirdDeferred.promise,
        timeoutMs: 500,
      });

      isMountedRef.current = false;
      thirdDeferred.resolve({
        ok: true,
        rawValue: '8934588012112',
        format: 'ean_13',
      });
      assert.equal(await run3, null);
      // Only the initial pre-unmount setImageDecoding(true) and setImageStatus(null) occurred.
      assert.equal(statuses.length, statusesBeforeUnmount + 1);
      assert.equal(decodingStates.length, decodingBeforeUnmount + 1);
    });
  });

  describe('Fail-closed QR handoff', () => {
    test('fails closed when sanitizedQrUrl is null, unsafe, local, credentialed, or inherited', () => {
      const inspected: string[] = [];
      const onInspectUrl = (url: string) => inspected.push(url);

      assert.equal(resolveSafeQrHandoffUrl(null, true), null);
      assert.equal(resolveSafeQrHandoffUrl(undefined, true), null);
      assert.equal(dispatchQrHandoff(null, onInspectUrl, true), false);
      assert.equal(dispatchQrHandoff(undefined, onInspectUrl, true), false);

      assert.equal(
        dispatchQrHandoff(
          {
            maskedUrl: 'https://shopee.vn/item',
            safeHandoffUrl: 'https://shopee.vn/item',
            hasSerial: false,
            hasSensitiveData: false,
          },
          onInspectUrl,
          false
        ),
        false
      );

      const unsafeUrls = [
        '',
        '   ',
        'javascript:alert(1)',
        'data:text/html,<script>alert(1)</script>',
        'https://user:pass@example.com/item',
        'http://127.0.0.1/admin',
        'http://localhost:3000/secret',
        'http://192.168.1.1/router',
        'https://example.com/\u0000bad',
        'https://example.com/\uD800bad',
      ];
      for (const badUrl of unsafeUrls) {
        assert.equal(
          dispatchQrHandoff(
            {
              maskedUrl: badUrl,
              safeHandoffUrl: badUrl,
              hasSerial: false,
              hasSensitiveData: false,
            },
            onInspectUrl,
            true
          ),
          false,
          `must fail closed for unsafe handoff URL: ${badUrl}`
        );
      }

      const inheritedSanitized = Object.create({
        maskedUrl: 'https://shopee.vn/item',
        safeHandoffUrl: 'https://shopee.vn/item',
        hasSerial: false,
        hasSensitiveData: false,
      });
      assert.equal(
        dispatchQrHandoff(inheritedSanitized, onInspectUrl, true),
        false
      );
      assert.deepEqual(inspected, []);
    });

    test('dispatches only sanitized safeHandoffUrl (stripping GS1 AI 21 serial) and catches throwing sanitizer/callback', () => {
      assert.equal(
        safeSanitizeOriginQrUrl('https://example.com/x', () => {
          throw new Error('sanitizer failed');
        }),
        null
      );
      assert.equal(safeSanitizeOriginQrUrl('javascript:alert(1)'), null);

      const sanitized = safeSanitizeOriginQrUrl(
        'https://example.com/01/08934588012112/21/SECRET999'
      );
      assert.ok(sanitized);
      assert.equal(sanitized.hasSerial, true);
      assert.equal(sanitized.safeHandoffUrl.includes('SECRET999'), false);

      const inspected: string[] = [];
      assert.equal(
        dispatchQrHandoff(sanitized, (url) => inspected.push(url), true),
        true
      );
      assert.deepEqual(inspected, [sanitized.safeHandoffUrl]);

      assert.equal(
        dispatchQrHandoff(
          sanitized,
          () => {
            throw new Error('callback threw');
          },
          true
        ),
        false
      );

      // Long GS1 URL with encoded query chars that expands past 2048 chars must
      // keep maskedUrl and privacy flags instead of exposing the serial.
      const expandedQuery = '!()~'.repeat(300);
      const longSerialUrl = `https://example.com/01/08934588012112/21/SECRET_LONG_999?note=${expandedQuery}`;
      const longSanitized = safeSanitizeOriginQrUrl(longSerialUrl);
      assert.ok(longSanitized);
      assert.equal(longSanitized.hasSerial, true);
      assert.equal(longSanitized.maskedUrl.includes('SECRET_LONG_999'), false);
      assert.equal(
        longSanitized.safeHandoffUrl.includes('SECRET_LONG_999'),
        false
      );

      // Even if a sanitizer yields a rejected handoff URL alongside a valid
      // maskedUrl, maskedUrl and privacy flags survive while handoff fails closed.
      const maskedOnly = safeSanitizeOriginQrUrl(
        'https://example.com/x',
        () => ({
          maskedUrl: 'https://example.com/01/08934588012112/21/****',
          safeHandoffUrl: 'javascript:alert(1)',
          hasSerial: true,
          hasSensitiveData: true,
        })
      );
      assert.ok(maskedOnly);
      assert.equal(
        maskedOnly.maskedUrl,
        'https://example.com/01/08934588012112/21/****'
      );
      assert.equal(maskedOnly.hasSerial, true);
      assert.equal(resolveSafeQrHandoffUrl(maskedOnly, true), null);
      assert.equal(
        dispatchQrHandoff(maskedOnly, () => {}, true),
        false
      );
    });

    test('SSR omits QR handoff button when normalizedUrl fails sanitization even if safeToInspect is true', () => {
      const messages = pickClientMessages(RAW_MESSAGES.en, 'inspect');
      const unsafeQrVerification: QrUrlVerificationResult = {
        kind: 'qr_url',
        rawInput: 'javascript:alert(1)',
        normalizedUrl: 'javascript:alert(1)',
        hostname: 'example.com',
        protocol: 'https:',
        isHttps: true,
        isPunycode: false,
        isIpHost: false,
        hasSuspiciousCredentials: false,
        safeToInspect: true,
      };

      const unsafeHtml = renderToStaticMarkup(
        React.createElement(
          IntlProvider,
          { locale: 'en', messages, timeZone: 'Asia/Ho_Chi_Minh' },
          React.createElement(OriginCodeVerifierPanel, {
            verification: unsafeQrVerification,
            locale: 'en',
            onInspectUrl: () => {},
          })
        )
      );
      assert.equal(
        unsafeHtml.includes('data-testid="origin-qr-handoff-btn"'),
        false
      );

      const safeVerification = verifyOriginCode(
        'https://shopee.vn/item-i.123.456'
      );
      const safeHtml = renderToStaticMarkup(
        React.createElement(
          IntlProvider,
          { locale: 'en', messages, timeZone: 'Asia/Ho_Chi_Minh' },
          React.createElement(OriginCodeVerifierPanel, {
            verification: safeVerification,
            locale: 'en',
            onInspectUrl: () => {},
          })
        )
      );
      assert.equal(
        safeHtml.includes('data-testid="origin-qr-handoff-btn"'),
        true
      );
    });
  });

  describe('Storage wrappers, history selection, quick search & input reset guards', () => {
    test('safeReadOriginHistory, safeRecordOriginHistory, and safeClearOriginHistory catch throws and validate entries', () => {
      assert.deepEqual(
        safeReadOriginHistory(() => {
          throw new Error('SecurityError: storage denied');
        }),
        []
      );

      const validEntry: OriginHistoryEntry = {
        code: '8934588012112',
        displayLabel: '893 4588 01211 2',
        kind: 'ean13',
        checkedAt: 1_700_000_000_000,
      };
      const mixedEntries = [
        validEntry,
        validEntry, // duplicate must be deduped
        null,
        { code: '', displayLabel: 'Empty', kind: 'ean13', checkedAt: 1 },
        { code: '123', displayLabel: 'BadKind', kind: 'imei', checkedAt: 1 },
        Object.create(validEntry),
      ] as unknown as readonly OriginHistoryEntry[];

      assert.deepEqual(
        safeReadOriginHistory(() => mixedEntries),
        [validEntry]
      );

      const verification = verifyOriginCode('8934588012112')!;
      assert.deepEqual(
        safeRecordOriginHistory(verification, [validEntry], () => {
          throw new Error('QuotaExceededError');
        }),
        [validEntry]
      );
      assert.deepEqual(
        safeRecordOriginHistory(
          verification,
          [validEntry],
          () => 'not-an-array' as unknown as readonly OriginHistoryEntry[]
        ),
        [validEntry]
      );

      assert.equal(
        safeClearOriginHistory(() => {
          throw new Error('storage locked');
        }),
        false
      );
      assert.equal(
        safeClearOriginHistory(() => {}),
        true
      );
    });

    test('resolveHistoryEntryVerification validates entry/entry.code and guards throwing verifyOriginCode', () => {
      assert.equal(resolveHistoryEntryVerification(null), null);
      assert.equal(resolveHistoryEntryVerification(undefined), null);
      assert.equal(resolveHistoryEntryVerification('8934588012112'), null);
      assert.equal(resolveHistoryEntryVerification({}), null);
      assert.equal(resolveHistoryEntryVerification({ code: 12345 }), null);
      assert.equal(
        resolveHistoryEntryVerification({ code: '  \u0000\uD800  ' }),
        null
      );
      assert.equal(
        resolveHistoryEntryVerification(
          Object.create({ code: '8934588012112' })
        ),
        null
      );

      assert.equal(
        resolveHistoryEntryVerification({ code: '8934588012112' }, () => {
          throw new Error('verify threw');
        }),
        null
      );
      assert.equal(
        resolveHistoryEntryVerification(
          { code: '8934588012112' },
          () => ({ kind: 'unknown' }) as unknown as OriginVerificationResult
        ),
        null
      );

      const ok = resolveHistoryEntryVerification({
        code: '8934588012112',
        displayLabel: '893 4588 01211 2',
        kind: 'ean13',
        checkedAt: 1_700_000_000_000,
      });
      assert.ok(ok && ok.kind === 'ean13');
      assert.equal(ok.normalizedCode, '8934588012112');
    });

    test('sanitizeQuickSearchName & submitQuickSearchName strip control chars/lone surrogates and enforce length cap', () => {
      assert.equal(sanitizeQuickSearchName(null), '');
      assert.equal(
        sanitizeQuickSearchName('\u0000\u001b\uD800 \uDC00\r\n\t'),
        ''
      );
      assert.equal(
        sanitizeQuickSearchName('  iPhone\u0000 16\r\nPro\t\uD800Max\u007f  '),
        'iPhone 16 Pro Max'
      );

      // Preserves valid emoji surrogate pair while avoiding split surrogate at MAX_QUICK_SEARCH_NAME_LENGTH.
      const boundaryInput = `${'a'.repeat(MAX_QUICK_SEARCH_NAME_LENGTH - 1)}\uD83D\uDE00tail`;
      const bounded = sanitizeQuickSearchName(boundaryInput);
      assert.ok(bounded.length <= MAX_QUICK_SEARCH_NAME_LENGTH);
      assert.equal(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(bounded), false);
      assert.equal(bounded, 'a'.repeat(MAX_QUICK_SEARCH_NAME_LENGTH - 1));

      const submitted: string[] = [];
      assert.equal(
        submitQuickSearchName('\u0000\uD800   ', (q) => submitted.push(q)),
        null
      );
      assert.equal(
        submitQuickSearchName('  Sony\tWH-1000XM5\u0007 ', (q) =>
          submitted.push(q)
        ),
        'Sony WH-1000XM5'
      );
      assert.deepEqual(submitted, ['Sony WH-1000XM5']);

      assert.equal(
        submitQuickSearchName('Apple AirPods', () => {
          throw new Error('inspect handler threw');
        }),
        null
      );
    });

    test('resetFileInputValueSafe guards null, frozen, and throwing value setters', () => {
      const normalInput = { value: 'C:\\fakepath\\barcode.png' };
      resetFileInputValueSafe(normalInput);
      assert.equal(normalInput.value, '');

      assert.doesNotThrow(() => resetFileInputValueSafe(null));
      assert.doesNotThrow(() => resetFileInputValueSafe(undefined));
      assert.doesNotThrow(() =>
        resetFileInputValueSafe(Object.freeze({ value: 'locked.png' }))
      );
      const throwingInput = {};
      Object.defineProperty(throwingInput, 'value', {
        set() {
          throw new Error('InvalidStateError');
        },
      });
      assert.doesNotThrow(() =>
        resetFileInputValueSafe(throwingInput as { value?: string })
      );
    });
  });

  describe('Source-level hardening & containment invariants', () => {
    test('OriginCodeVerifierPanel.tsx preserves zero UI regressions and hardening invariants', () => {
      const src = readFileSync(panelSourcePath, 'utf8');

      assert.equal(/[\u2013\u2014]|&[mn]dash;/i.test(src), false);
      assert.equal(src.includes('/api/v1/rate/products'), false);
      assert.equal(
        /import\s+(?!type\b)[^;]*['"]@\/lib\/product-origin-profile['"]/.test(
          src
        ),
        false
      );
      assert.equal(src.includes('object-cover'), false);
      assert.equal(src.includes('bg-white'), false);
      assert.equal(src.includes('react-icons'), false);
      assert.equal(/<Link[\s>]/.test(src), false);
      assert.equal(src.includes('INSPECT_SERVER_ONLY_KEYS'), false);
      assert.equal(
        /onInspectUrl\(\s*sanitizedQrUrl\s*\?[\s\S]*?activeVerification\.normalizedUrl/.test(
          src
        ),
        false,
        'QR handoff must never fall back to unsanitized activeVerification.normalizedUrl'
      );
      assert.ok(src.includes('setIsDragActive(false)'));
      assert.ok(src.includes('isMountedRef'));
      assert.ok(src.includes('lookupSeqRef'));
      assert.ok(
        src.includes('export default function OriginCodeVerifierPanel')
      );
    });
  });
});
