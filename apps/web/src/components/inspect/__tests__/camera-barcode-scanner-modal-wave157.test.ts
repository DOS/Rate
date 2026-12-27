import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { afterEach, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { OriginImageDecodeError } from '@/lib/origin-image-decode';
import {
  DESIRED_BARCODE_FORMATS,
  extractFirstDetectedBarcode,
  getBarcodeDetectorCtor,
  getNavigatorGetUserMedia,
  resolveSupportedBarcodeFormats,
  runCameraScannerSession,
  runImageDecodeWithTimeout,
  runImageFileDecodeFlow,
  safeStopMediaStream,
  type BarcodeDetectorConstructor,
  type ScannerStatus,
  type ScannerVideoElementLike,
} from '../CameraBarcodeScannerModal';

const here = dirname(fileURLToPath(import.meta.url));
const modalSourcePath = join(here, '..', 'CameraBarcodeScannerModal.tsx');

function createDeferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeFakeImageFile(name = 'barcode.png') {
  const bytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);
  const blob = new Blob([bytes], { type: 'image/png' });
  return Object.assign(blob, { name });
}

function makeFakeStream(trackCount = 2) {
  const stopped: number[] = [];
  const tracks = Array.from({ length: trackCount }, (_, idx) => ({
    stop() {
      stopped.push(idx);
    },
  }));
  const stream = {
    getTracks() {
      return tracks;
    },
  } as unknown as MediaStream;
  return { stream, stopped };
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

describe('CameraBarcodeScannerModal Wave 157 hardening (DOS/Rate#5495)', () => {
  const cleanups: Array<() => void> = [];

  afterEach(() => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop();
      try {
        fn?.();
      } catch {
        // Ignore test cleanup errors.
      }
    }
  });

  describe('extractFirstDetectedBarcode', () => {
    test('extracts first trimmed own rawValue from plain and null-prototype objects', () => {
      assert.equal(
        extractFirstDetectedBarcode([
          { rawValue: '   ' },
          { rawValue: '  8934588012112  ' },
          { rawValue: '9999999999999' },
        ]),
        '8934588012112'
      );

      const nullProtoHit = Object.create(null) as Record<string, unknown>;
      nullProtoHit.rawValue = ' https://rate.vn/inspect ';
      assert.equal(
        extractFirstDetectedBarcode([nullProtoHit]),
        'https://rate.vn/inspect'
      );
    });

    test('rejects non-arrays, non-plain items, inherited rawValue, and prototype pollution', () => {
      assert.equal(extractFirstDetectedBarcode(null), null);
      assert.equal(extractFirstDetectedBarcode(undefined), null);
      assert.equal(extractFirstDetectedBarcode('8934588012112'), null);
      assert.equal(
        extractFirstDetectedBarcode({
          0: { rawValue: '8934588012112' },
          length: 1,
        }),
        null
      );

      class CustomDetectedBarcode {
        rawValue = '8934588012112';
      }

      const inheritedHit = Object.create({ rawValue: 'INHERITED_CODE' });
      assert.equal(
        extractFirstDetectedBarcode([
          null,
          undefined,
          42,
          'string-hit',
          ['array-hit'],
          new Date(),
          new CustomDetectedBarcode(),
          inheritedHit,
          { rawValue: 12345 },
          { rawValue: 'OWN_PLAIN_CODE' },
        ]),
        'OWN_PLAIN_CODE'
      );

      const prevRawValueDesc = Object.getOwnPropertyDescriptor(
        Object.prototype,
        'rawValue'
      );
      const prevArrayIdxDesc = Object.getOwnPropertyDescriptor(
        Array.prototype,
        0
      );
      cleanups.push(() => {
        if (prevRawValueDesc) {
          Object.defineProperty(Object.prototype, 'rawValue', prevRawValueDesc);
        } else {
          delete (Object.prototype as Record<string, unknown>).rawValue;
        }
        if (prevArrayIdxDesc) {
          Object.defineProperty(Array.prototype, 0, prevArrayIdxDesc);
        } else {
          delete (Array.prototype as unknown as Record<number, unknown>)[0];
        }
      });

      Object.defineProperty(Object.prototype, 'rawValue', {
        value: 'POLLUTED_PROTO_CODE',
        configurable: true,
        writable: true,
      });
      Object.defineProperty(Array.prototype, 0, {
        value: { rawValue: 'POLLUTED_ARRAY_IDX' },
        configurable: true,
        writable: true,
      });

      const sparseHits = new Array(2);
      assert.equal(extractFirstDetectedBarcode(sparseHits), null);
      assert.equal(extractFirstDetectedBarcode([{}]), null);
    });

    test('survives throwing rawValue getters, throwing index getters, revoked proxies, and huge arrays', () => {
      const throwingRawValue = Object.defineProperty({}, 'rawValue', {
        enumerable: true,
        get() {
          throw new Error('hostile rawValue getter');
        },
      });
      const revokedItem = Proxy.revocable({ rawValue: 'REVOKED' }, {});
      revokedItem.revoke();

      const hostileArray: unknown[] = [];
      Object.defineProperty(hostileArray, 0, {
        enumerable: true,
        get() {
          throw new Error('hostile index 0 getter');
        },
      });
      hostileArray[1] = throwingRawValue;
      hostileArray[2] = revokedItem.proxy;
      hostileArray[3] = { rawValue: 'SURVIVED_CODE' };

      assert.equal(extractFirstDetectedBarcode(hostileArray), 'SURVIVED_CODE');

      const revokedHits = Proxy.revocable([], {});
      revokedHits.revoke();
      assert.equal(extractFirstDetectedBarcode(revokedHits.proxy), null);

      const throwingLengthProxy = new Proxy([], {
        get(_target, prop) {
          if (prop === 'length') throw new Error('length threw');
          return undefined;
        },
      });
      assert.equal(extractFirstDetectedBarcode(throwingLengthProxy), null);

      const oversizedHits = Array.from({ length: 100 }, (_, i) =>
        i === 80 ? { rawValue: 'BEYOND_CAP' } : { rawValue: '' }
      );
      assert.equal(extractFirstDetectedBarcode(oversizedHits), null);
    });
  });

  describe('safeStopMediaStream', () => {
    test('stops all tracks with bound this and continues past throwing tracks', () => {
      const stopped: string[] = [];
      const trackA = {
        id: 'a',
        stop(this: { id?: string }) {
          if (this?.id !== 'a') throw new Error('lost this binding');
          stopped.push('a');
        },
      };
      const trackThrowStop = {
        stop() {
          throw new Error('track stop failed');
        },
      };
      const trackThrowGetter = Object.defineProperty({}, 'stop', {
        enumerable: true,
        get() {
          throw new Error('stop getter threw');
        },
      });
      const trackB = {
        id: 'b',
        stop(this: { id?: string }) {
          if (this?.id !== 'b') throw new Error('lost this binding');
          stopped.push('b');
        },
      };

      const stream = {
        tag: 'stream-ok',
        getTracks(this: { tag?: string }) {
          if (this?.tag !== 'stream-ok') throw new Error('lost stream this');
          return [
            trackA,
            null,
            'bad-track',
            trackThrowStop,
            trackThrowGetter,
            trackB,
          ];
        },
      };

      assert.doesNotThrow(() => safeStopMediaStream(stream));
      assert.deepEqual(stopped, ['a', 'b']);
    });

    test('fails safely on null, primitives, throwing getTracks, non-array tracks, and revoked proxies', () => {
      assert.doesNotThrow(() => safeStopMediaStream(null));
      assert.doesNotThrow(() => safeStopMediaStream(undefined));
      assert.doesNotThrow(() => safeStopMediaStream('not-a-stream'));
      assert.doesNotThrow(() => safeStopMediaStream({}));
      assert.doesNotThrow(() =>
        safeStopMediaStream(
          Object.defineProperty({}, 'getTracks', {
            get() {
              throw new Error('getTracks getter threw');
            },
          })
        )
      );
      assert.doesNotThrow(() =>
        safeStopMediaStream({
          getTracks() {
            throw new Error('getTracks threw');
          },
        })
      );
      assert.doesNotThrow(() =>
        safeStopMediaStream({
          getTracks() {
            return { notAnArray: true };
          },
        })
      );

      const revoked = Proxy.revocable({}, {});
      revoked.revoke();
      assert.doesNotThrow(() => safeStopMediaStream(revoked.proxy));
    });
  });

  describe('resolveSupportedBarcodeFormats', () => {
    test('returns matched desired formats in canonical order or null when none match', async () => {
      const CtorMatched = class {
        static async getSupportedFormats() {
          return ['pdf417', 'ean_13', 'qr_code', 'aztec'];
        }
        async detect() {
          return [];
        }
      } as unknown as BarcodeDetectorConstructor;

      assert.deepEqual(await resolveSupportedBarcodeFormats(CtorMatched), [
        'qr_code',
        'ean_13',
      ]);

      const CtorEmpty = class {
        static async getSupportedFormats() {
          return ['pdf417', 'aztec'];
        }
        async detect() {
          return [];
        }
      } as unknown as BarcodeDetectorConstructor;

      assert.equal(await resolveSupportedBarcodeFormats(CtorEmpty), null);
    });

    test('falls back safely when getSupportedFormats is missing, throws, rejects, or returns non-array', async () => {
      const CtorNoMethod = class {
        async detect() {
          return [];
        }
      } as unknown as BarcodeDetectorConstructor;
      assert.deepEqual(
        await resolveSupportedBarcodeFormats(CtorNoMethod),
        DESIRED_BARCODE_FORMATS
      );

      const CtorThrowingGetter = class {
        async detect() {
          return [];
        }
      } as unknown as BarcodeDetectorConstructor;
      Object.defineProperty(CtorThrowingGetter, 'getSupportedFormats', {
        get() {
          throw new Error('hostile getter');
        },
      });
      assert.deepEqual(
        await resolveSupportedBarcodeFormats(CtorThrowingGetter),
        DESIRED_BARCODE_FORMATS
      );

      const CtorRejecting = class {
        static async getSupportedFormats() {
          throw new Error('unsupported api');
        }
        async detect() {
          return [];
        }
      } as unknown as BarcodeDetectorConstructor;
      assert.deepEqual(
        await resolveSupportedBarcodeFormats(CtorRejecting),
        DESIRED_BARCODE_FORMATS
      );

      const CtorNonArray = class {
        static async getSupportedFormats() {
          return { includes: () => true } as unknown as readonly string[];
        }
        async detect() {
          return [];
        }
      } as unknown as BarcodeDetectorConstructor;
      assert.deepEqual(
        await resolveSupportedBarcodeFormats(CtorNonArray),
        DESIRED_BARCODE_FORMATS
      );
    });

    test('guards hostile supported arrays with throwing includes or element getters', async () => {
      const hostileSupported: unknown[] = [];
      Object.defineProperty(hostileSupported, 0, {
        enumerable: true,
        get() {
          throw new Error('index 0 threw');
        },
      });
      hostileSupported[1] = 'ean_8';
      Object.defineProperty(hostileSupported, 'includes', {
        value() {
          throw new Error('hostile includes override');
        },
      });

      const CtorHostileArray = class {
        static async getSupportedFormats() {
          return hostileSupported as readonly string[];
        }
        async detect() {
          return [];
        }
      } as unknown as BarcodeDetectorConstructor;

      assert.deepEqual(await resolveSupportedBarcodeFormats(CtorHostileArray), [
        'ean_8',
      ]);
    });

    test('times out hanging getSupportedFormats, falls back to desired formats, and clears timer in finally', async () => {
      const spy = installTimerSpy();
      cleanups.push(spy.restore);

      const CtorHanging = class {
        static getSupportedFormats() {
          return new Promise<readonly string[]>(() => {});
        }
        async detect() {
          return [];
        }
      } as unknown as BarcodeDetectorConstructor;

      const resolved = await resolveSupportedBarcodeFormats(CtorHanging, 15);
      assert.deepEqual(resolved, DESIRED_BARCODE_FORMATS);
      assert.equal(spy.getCreatedCount(), 1);
      assert.equal(spy.getActiveCount(), 0);
    });
  });

  describe('runImageDecodeWithTimeout & runImageFileDecodeFlow (handleImageFileChange)', () => {
    test('returns decoded value on success and clears timeout handle in finally', async () => {
      const spy = installTimerSpy();
      cleanups.push(spy.restore);

      const res = await runImageDecodeWithTimeout(makeFakeImageFile(), {
        timeoutMs: 500,
        decode: async () => ({
          ok: true,
          rawValue: '  8934588012112  ',
          format: 'ean_13',
        }),
      });
      assert.deepEqual(res, {
        ok: true,
        rawValue: '8934588012112',
        format: 'ean_13',
      });
      assert.equal(spy.getCreatedCount(), 1);
      assert.equal(spy.getClearedCount(), 1);
      assert.equal(spy.getActiveCount(), 0);
    });

    test('maps decode rejection, sync throw, timeout, and hostile payload to decode_failed', async () => {
      const spy = installTimerSpy();
      cleanups.push(spy.restore);

      const rejected = await runImageDecodeWithTimeout(makeFakeImageFile(), {
        timeoutMs: 200,
        decode: async () => {
          throw new Error('bitmap decoder crashed');
        },
      });
      assert.deepEqual(rejected, { ok: false, reason: 'decode_failed' });

      const syncThrown = await runImageDecodeWithTimeout(makeFakeImageFile(), {
        timeoutMs: 200,
        decode: () => {
          throw new Error('sync crash');
        },
      });
      assert.deepEqual(syncThrown, { ok: false, reason: 'decode_failed' });

      const timedOut = await runImageDecodeWithTimeout(makeFakeImageFile(), {
        timeoutMs: 15,
        decode: () => new Promise(() => {}),
      });
      assert.deepEqual(timedOut, { ok: false, reason: 'decode_failed' });

      const malformed = await runImageDecodeWithTimeout(makeFakeImageFile(), {
        timeoutMs: 200,
        decode: async () =>
          ({ ok: false, reason: 'not_a_real_error' }) as unknown as {
            ok: false;
            reason: OriginImageDecodeError;
          },
      });
      assert.deepEqual(malformed, { ok: false, reason: 'decode_failed' });

      const emptyOk = await runImageDecodeWithTimeout(makeFakeImageFile(), {
        timeoutMs: 200,
        decode: async () => ({ ok: true, rawValue: '   ', format: null }),
      });
      assert.deepEqual(emptyOk, { ok: false, reason: 'decode_failed' });

      assert.equal(spy.getActiveCount(), 0);
    });

    test('always runs setImageDecoding(false) in finally on rejection/timeout and maps to decode_failed', async () => {
      const sequenceRef = { current: 0 };
      const decodingStates: boolean[] = [];
      const errors: Array<OriginImageDecodeError | null> = [];
      const detected: string[] = [];
      let stopCalls = 0;

      await runImageFileDecodeFlow({
        file: makeFakeImageFile(),
        sequenceRef,
        timeoutMs: 50,
        decode: async () => {
          throw new Error('unexpected decode exception');
        },
        setImageDecoding: (v) => decodingStates.push(v),
        setImageError: (err) => errors.push(err),
        stopCamera: () => {
          stopCalls += 1;
        },
        onDetected: (code) => detected.push(code),
      });

      assert.deepEqual(decodingStates, [true, false]);
      assert.deepEqual(errors, [null, 'decode_failed']);
      assert.deepEqual(detected, []);
      assert.equal(stopCalls, 0);

      // Timeout path also guarantees setImageDecoding(false)
      const timeoutDecodingStates: boolean[] = [];
      const timeoutErrors: Array<OriginImageDecodeError | null> = [];
      const timeoutDetected: string[] = [];
      await runImageFileDecodeFlow({
        file: makeFakeImageFile(),
        sequenceRef,
        timeoutMs: 15,
        decode: () => new Promise(() => {}),
        setImageDecoding: (v) => timeoutDecodingStates.push(v),
        setImageError: (err) => timeoutErrors.push(err),
        stopCamera: () => {
          stopCalls += 1;
        },
        onDetected: (code) => timeoutDetected.push(code),
      });

      assert.deepEqual(timeoutDecodingStates, [true, false]);
      assert.deepEqual(timeoutErrors, [null, 'decode_failed']);
      assert.deepEqual(timeoutDetected, []);
    });

    test('prevents stale image decode sequences from unlocking active decode or firing stale callbacks', async () => {
      const sequenceRef = { current: 0 };
      const decodingStates: boolean[] = [];
      const errors: Array<OriginImageDecodeError | null> = [];
      const detected: string[] = [];
      let stopCalls = 0;

      const firstDeferred = createDeferred<{
        ok: true;
        rawValue: string;
        format: string | null;
      }>();
      const secondDeferred = createDeferred<{
        ok: true;
        rawValue: string;
        format: string | null;
      }>();

      const firstRun = runImageFileDecodeFlow({
        file: makeFakeImageFile('first.png'),
        sequenceRef,
        timeoutMs: 500,
        decode: () => firstDeferred.promise,
        setImageDecoding: (v) => decodingStates.push(v),
        setImageError: (err) => errors.push(err),
        stopCamera: () => {
          stopCalls += 1;
        },
        onDetected: (code) => detected.push(code),
      });

      const secondRun = runImageFileDecodeFlow({
        file: makeFakeImageFile('second.png'),
        sequenceRef,
        timeoutMs: 500,
        decode: () => secondDeferred.promise,
        setImageDecoding: (v) => decodingStates.push(v),
        setImageError: (err) => errors.push(err),
        stopCamera: () => {
          stopCalls += 1;
        },
        onDetected: (code) => detected.push(code),
      });

      // First run rejects while second run is still active -> must NOT clear imageDecoding or set error
      firstDeferred.reject(new Error('stale decode rejected'));
      await firstRun;
      assert.deepEqual(decodingStates, [true, true]);
      assert.deepEqual(errors, [null, null]);
      assert.deepEqual(detected, []);

      // Second run resolves -> clears imageDecoding(false), stops camera, and calls onDetected
      secondDeferred.resolve({
        ok: true,
        rawValue: '8934588012112',
        format: 'ean_13',
      });
      await secondRun;
      assert.deepEqual(decodingStates, [true, true, false]);
      assert.deepEqual(detected, ['8934588012112']);
      assert.equal(stopCalls, 1);

      // Modal close / unmount invalidation mid-flight suppresses all post-close callbacks
      const thirdDecodingStates: boolean[] = [];
      const thirdErrors: Array<OriginImageDecodeError | null> = [];
      const thirdDetected: string[] = [];
      const thirdDeferred = createDeferred<{
        ok: true;
        rawValue: string;
        format: string | null;
      }>();
      const thirdRun = runImageFileDecodeFlow({
        file: makeFakeImageFile('third.png'),
        sequenceRef,
        timeoutMs: 500,
        decode: () => thirdDeferred.promise,
        setImageDecoding: (v) => thirdDecodingStates.push(v),
        setImageError: (err) => thirdErrors.push(err),
        stopCamera: () => {
          stopCalls += 1;
        },
        onDetected: (code) => thirdDetected.push(code),
      });
      sequenceRef.current += 1;
      thirdDeferred.resolve({
        ok: true,
        rawValue: 'POST_CLOSE_CODE',
        format: 'qr_code',
      });
      await thirdRun;
      assert.deepEqual(thirdDecodingStates, [true]);
      assert.deepEqual(thirdErrors, [null]);
      assert.deepEqual(thirdDetected, []);
    });
  });

  describe('getBarcodeDetectorCtor & getNavigatorGetUserMedia guards', () => {
    test('returns null safely when window.BarcodeDetector or navigator.mediaDevices getters throw', () => {
      const origWindowDesc = Object.getOwnPropertyDescriptor(
        globalThis,
        'window'
      );
      const origNavigatorDesc = Object.getOwnPropertyDescriptor(
        globalThis,
        'navigator'
      );
      cleanups.push(() => {
        if (origWindowDesc) {
          Object.defineProperty(globalThis, 'window', origWindowDesc);
        } else {
          delete (globalThis as Record<string, unknown>).window;
        }
        if (origNavigatorDesc) {
          Object.defineProperty(globalThis, 'navigator', origNavigatorDesc);
        } else {
          delete (globalThis as Record<string, unknown>).navigator;
        }
      });

      const hostileWindow = {};
      Object.defineProperty(hostileWindow, 'BarcodeDetector', {
        get() {
          throw new Error('blocked BarcodeDetector');
        },
      });
      Object.defineProperty(globalThis, 'window', {
        value: hostileWindow,
        configurable: true,
      });
      assert.equal(getBarcodeDetectorCtor(), null);

      const hostileNavigator = {};
      Object.defineProperty(hostileNavigator, 'mediaDevices', {
        get() {
          throw new Error('blocked mediaDevices');
        },
      });
      Object.defineProperty(globalThis, 'navigator', {
        value: hostileNavigator,
        configurable: true,
      });
      assert.equal(getNavigatorGetUserMedia(), null);

      let boundCorrectly = false;
      const validMediaDevices = {
        tag: 'media-devices-ok',
        async getUserMedia(this: { tag?: string }) {
          boundCorrectly = this?.tag === 'media-devices-ok';
          return makeFakeStream(1).stream;
        },
      };
      Object.defineProperty(globalThis, 'navigator', {
        value: { mediaDevices: validMediaDevices },
        configurable: true,
      });
      const getUserMedia = getNavigatorGetUserMedia();
      assert.equal(typeof getUserMedia, 'function');
      void getUserMedia?.({ video: true, audio: false });
      assert.equal(boundCorrectly, true);
    });
  });

  describe('runCameraScannerSession lifecycle, timeouts, and stale runs', () => {
    test('handles throwing capability probes and classifies new DetectorCtor errors as unsupported (not denied)', async () => {
      const statuses: ScannerStatus[] = [];
      let getUserMediaCalls = 0;

      // 1. Throwing getDetectorCtor
      await runCameraScannerSession({
        getDetectorCtor: () => {
          throw new Error('SecurityError');
        },
        getGetUserMedia: () => async () => {
          getUserMediaCalls += 1;
          return makeFakeStream(1).stream;
        },
        getVideoElement: () => null,
        isCurrentRun: () => true,
        setStatus: (s) => statuses.push(s),
        setStream: () => {},
        scheduleTimer: () => {},
        stopCamera: () => {},
        onDetected: () => {},
      });
      assert.deepEqual(statuses, ['unsupported']);
      assert.equal(getUserMediaCalls, 0);

      // 2. Throwing new DetectorCtor({ formats }) must be 'unsupported', never 'denied'
      statuses.length = 0;
      const ThrowingCtor = class {
        static async getSupportedFormats() {
          return ['qr_code'];
        }
        constructor() {
          throw new TypeError('unsupported barcode engine');
        }
        async detect() {
          return [];
        }
      } as unknown as BarcodeDetectorConstructor;

      await runCameraScannerSession({
        getDetectorCtor: () => ThrowingCtor,
        getGetUserMedia: () => async () => {
          getUserMediaCalls += 1;
          return makeFakeStream(1).stream;
        },
        getVideoElement: () => null,
        isCurrentRun: () => true,
        setStatus: (s) => statuses.push(s),
        setStream: () => {},
        scheduleTimer: () => {},
        stopCamera: () => {},
        onDetected: () => {},
      });
      assert.deepEqual(statuses, ['starting', 'unsupported']);
      assert.equal(getUserMediaCalls, 0);
    });

    test('aborts after getSupportedFormats when run becomes stale BEFORE calling getUserMedia', async () => {
      const deferredFormats = createDeferred<readonly string[]>();
      let current = true;
      let ctorCalls = 0;
      let getUserMediaCalls = 0;
      const statuses: ScannerStatus[] = [];

      const DelayedFormatsCtor = class {
        static getSupportedFormats() {
          return deferredFormats.promise;
        }
        constructor() {
          ctorCalls += 1;
        }
        async detect() {
          return [];
        }
      } as unknown as BarcodeDetectorConstructor;

      const session = runCameraScannerSession({
        getDetectorCtor: () => DelayedFormatsCtor,
        getGetUserMedia: () => async () => {
          getUserMediaCalls += 1;
          return makeFakeStream(1).stream;
        },
        getVideoElement: () => null,
        isCurrentRun: () => current,
        setStatus: (s) => statuses.push(s),
        setStream: () => {},
        scheduleTimer: () => {},
        stopCamera: () => {},
        onDetected: () => {},
        timeouts: { getSupportedFormatsMs: 500 },
      });

      // Modal closes while getSupportedFormats is still pending
      current = false;
      deferredFormats.resolve(['qr_code', 'ean_13']);
      await session;

      assert.deepEqual(statuses, ['starting']);
      assert.equal(ctorCalls, 0);
      assert.equal(getUserMediaCalls, 0);
    });

    test('times out hanging getUserMedia, sets denied, clears timer, and stops late-resolved stream tracks', async () => {
      const spy = installTimerSpy();
      cleanups.push(spy.restore);

      const deferredStream = createDeferred<MediaStream>();
      const { stream, stopped } = makeFakeStream(2);
      const statuses: ScannerStatus[] = [];
      let stopCalls = 0;

      const SimpleCtor = class {
        async detect() {
          return [];
        }
      } as unknown as BarcodeDetectorConstructor;

      await runCameraScannerSession({
        getDetectorCtor: () => SimpleCtor,
        getGetUserMedia: () => () => deferredStream.promise,
        getVideoElement: () => ({
          srcObject: null,
          readyState: 2,
          play: async () => {},
        }),
        isCurrentRun: () => true,
        setStatus: (s) => statuses.push(s),
        setStream: () => {},
        scheduleTimer: () => {},
        stopCamera: () => {
          stopCalls += 1;
        },
        onDetected: () => {},
        timeouts: { getUserMediaMs: 15 },
      });

      assert.deepEqual(statuses, ['starting', 'denied']);
      assert.equal(stopCalls, 1);
      assert.equal(spy.getActiveCount(), 0);

      // Late permission grant after timeout must immediately stop all tracks
      deferredStream.resolve(stream);
      await new Promise((resolve) => setTimeout(resolve, 10));
      assert.deepEqual(stopped, [0, 1]);
    });

    test('stops stream tracks cleanly if run goes stale while awaiting getUserMedia', async () => {
      const deferredStream = createDeferred<MediaStream>();
      const getUserMediaInvoked = createDeferred<void>();
      const { stream, stopped } = makeFakeStream(2);
      const statuses: ScannerStatus[] = [];
      let current = true;

      const SimpleCtor = class {
        async detect() {
          return [];
        }
      } as unknown as BarcodeDetectorConstructor;

      const session = runCameraScannerSession({
        getDetectorCtor: () => SimpleCtor,
        getGetUserMedia: () => () => {
          getUserMediaInvoked.resolve();
          return deferredStream.promise;
        },
        getVideoElement: () => ({
          srcObject: null,
          readyState: 2,
          play: async () => {},
        }),
        isCurrentRun: () => current,
        setStatus: (s) => statuses.push(s),
        setStream: () => {},
        scheduleTimer: () => {},
        stopCamera: () => {},
        onDetected: () => {},
        timeouts: { getUserMediaMs: 500 },
      });

      await getUserMediaInvoked.promise;
      current = false;
      deferredStream.resolve(stream);
      await session;

      assert.deepEqual(statuses, ['starting']);
      assert.deepEqual(stopped, [0, 1]);
    });

    test('times out hanging video.play, stops tracks, sets denied, and clears timer in finally', async () => {
      const spy = installTimerSpy();
      cleanups.push(spy.restore);

      const { stream, stopped } = makeFakeStream(2);
      const statuses: ScannerStatus[] = [];
      let stopCalls = 0;

      const SimpleCtor = class {
        async detect() {
          return [];
        }
      } as unknown as BarcodeDetectorConstructor;

      await runCameraScannerSession({
        getDetectorCtor: () => SimpleCtor,
        getGetUserMedia: () => async () => stream,
        getVideoElement: () => ({
          srcObject: null,
          readyState: 2,
          play: () => new Promise<void>(() => {}),
        }),
        isCurrentRun: () => true,
        setStatus: (s) => statuses.push(s),
        setStream: () => {},
        scheduleTimer: () => {},
        stopCamera: () => {
          stopCalls += 1;
        },
        onDetected: () => {},
        timeouts: { getUserMediaMs: 200, videoPlayMs: 15 },
      });

      assert.deepEqual(statuses, ['starting', 'denied']);
      assert.equal(stopCalls, 1);
      assert.deepEqual(stopped, [0, 1]);
      assert.equal(spy.getActiveCount(), 0);
    });

    test('recovers from hanging detector.detect timeout and hostile hits, then detects next valid barcode', async () => {
      const spy = installTimerSpy();
      cleanups.push(spy.restore);

      const { stream, stopped } = makeFakeStream(1);
      const statuses: ScannerStatus[] = [];
      const detected: string[] = [];
      const scheduledTicks: Array<() => void> = [];
      let current = true;
      let detectAttempt = 0;

      const FlakyDetectorCtor = class {
        async detect() {
          detectAttempt += 1;
          if (detectAttempt === 1) {
            // Tick 1 hangs past detectFrameMs timeout
            return new Promise<readonly { rawValue?: string }[]>(() => {});
          }
          if (detectAttempt === 2) {
            // Tick 2 returns hostile payload (inherited rawValue + throwing getter)
            const throwingHit = Object.defineProperty({}, 'rawValue', {
              enumerable: true,
              get() {
                throw new Error('boom');
              },
            });
            return [
              Object.create({ rawValue: 'INHERITED_BAD' }),
              throwingHit,
            ] as unknown as readonly { rawValue?: string }[];
          }
          // Tick 3 returns valid barcode
          return [{ rawValue: '  8934588012112  ' }];
        }
      } as unknown as BarcodeDetectorConstructor;

      const video: ScannerVideoElementLike = {
        srcObject: null,
        readyState: 2,
        play: async () => {},
      };

      await runCameraScannerSession({
        getDetectorCtor: () => FlakyDetectorCtor,
        getGetUserMedia: () => async () => stream,
        getVideoElement: () => video,
        isCurrentRun: () => current,
        setStatus: (s) => statuses.push(s),
        setStream: () => {},
        scheduleTimer: (fn) => {
          scheduledTicks.push(fn);
        },
        stopCamera: () => {
          current = false;
          safeStopMediaStream(stream);
        },
        onDetected: (code) => detected.push(code),
        timeouts: {
          getUserMediaMs: 200,
          videoPlayMs: 200,
          detectFrameMs: 15,
          scanIntervalMs: 5,
        },
      });

      assert.deepEqual(statuses, ['starting', 'active']);
      assert.equal(scheduledTicks.length, 1);

      // Tick 1: hanging detect times out and reschedules Tick 2
      scheduledTicks.shift()?.();
      await new Promise((resolve) => setTimeout(resolve, 35));
      assert.equal(detectAttempt, 1);
      assert.equal(detected.length, 0);
      assert.equal(scheduledTicks.length, 1);

      // Tick 2: hostile hits ignored safely and reschedules Tick 3
      scheduledTicks.shift()?.();
      await new Promise((resolve) => setTimeout(resolve, 10));
      assert.equal(detectAttempt, 2);
      assert.equal(detected.length, 0);
      assert.equal(scheduledTicks.length, 1);

      // Tick 3: valid hit stops camera and notifies onDetected
      scheduledTicks.shift()?.();
      await new Promise((resolve) => setTimeout(resolve, 10));
      assert.equal(detectAttempt, 3);
      assert.deepEqual(detected, ['8934588012112']);
      assert.deepEqual(stopped, [0]);
      assert.equal(scheduledTicks.length, 0);
      assert.equal(spy.getActiveCount(), 0);
    });

    test('suppresses late detector.detect hit when run goes stale mid-detection', async () => {
      const { stream } = makeFakeStream(1);
      const detectDeferred = createDeferred<readonly { rawValue?: string }[]>();
      const scheduledTicks: Array<() => void> = [];
      const detected: string[] = [];
      let current = true;

      const SlowDetectCtor = class {
        detect() {
          return detectDeferred.promise;
        }
      } as unknown as BarcodeDetectorConstructor;

      await runCameraScannerSession({
        getDetectorCtor: () => SlowDetectCtor,
        getGetUserMedia: () => async () => stream,
        getVideoElement: () => ({
          srcObject: null,
          readyState: 2,
          play: async () => {},
        }),
        isCurrentRun: () => current,
        setStatus: () => {},
        setStream: () => {},
        scheduleTimer: (fn) => {
          scheduledTicks.push(fn);
        },
        stopCamera: () => {
          current = false;
        },
        onDetected: (code) => detected.push(code),
        timeouts: {
          getUserMediaMs: 200,
          videoPlayMs: 200,
          detectFrameMs: 500,
          scanIntervalMs: 5,
        },
      });

      assert.equal(scheduledTicks.length, 1);
      scheduledTicks.shift()?.();
      await new Promise((resolve) => setTimeout(resolve, 5));

      // Modal closes while detect() is in flight
      current = false;
      detectDeferred.resolve([{ rawValue: 'LATE_STALE_BARCODE' }]);
      await new Promise((resolve) => setTimeout(resolve, 10));

      assert.deepEqual(detected, []);
      assert.equal(scheduledTicks.length, 0);
    });
  });

  describe('CameraBarcodeScannerModal component wiring & invariant guards', () => {
    const src = readFileSync(modalSourcePath, 'utf8');

    test('stores onDetected in onDetectedRef and omits onDetected from camera useEffect deps', () => {
      assert.match(src, /const\s+onDetectedRef\s*=\s*useRef\(onDetected\)/);
      assert.match(
        src,
        /useEffect\(\(\)\s*=>\s*\{\s*onDetectedRef\.current\s*=\s*onDetected;\s*\},\s*\[onDetected\]\)/s
      );
      assert.match(
        src,
        /runCameraScannerSession\(\{[\s\S]*?\}\);[\s\S]*?return\s*\(\)\s*=>\s*\{\s*stopCamera\(\);\s*\};\s*\},\s*\[open,\s*retryCount,\s*stopCamera\]\)/
      );
      assert.doesNotMatch(
        src,
        /\[open,\s*retryCount,\s*onDetected,\s*stopCamera\]/
      );
    });

    test('contains zero em-dashes, en-dashes, or /10 rating strings', () => {
      assert.equal(/[\u2013\u2014]|&[mn]dash;/i.test(src), false);
      assert.equal(/\/10\b|thang 10/i.test(src), false);
    });
  });
});
