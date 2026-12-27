import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import sharp, { type Metadata, type SharpOptions } from 'sharp';
import {
  PLACE_PHOTO_MAIN_MAX_EDGE,
  PLACE_PHOTO_MAX_BYTES,
  PLACE_PHOTO_MAX_INPUT_PIXELS,
  PLACE_PHOTO_THUMB_WIDTH,
  PLACE_PHOTO_TIMEOUT_SECONDS,
  PlacePhotoValidationError,
  detectPlacePhotoFormatByMagicBytes,
  processPlacePhoto,
  type PlacePhotoSharpFactory,
} from '../place-photo-processor';

async function createSolidImage(
  width: number,
  height: number,
  format: 'jpeg' | 'png' | 'webp'
): Promise<Buffer> {
  const base = sharp({
    create: {
      width,
      height,
      channels: 3,
      background: { r: 210, g: 60, b: 50 },
    },
  });
  if (format === 'jpeg') return base.jpeg({ quality: 85 }).toBuffer();
  if (format === 'png') return base.png().toBuffer();
  return base.webp({ quality: 85 }).toBuffer();
}

function makeWebpHeader(fourCc: string, totalLength = 16): Buffer {
  const buf = Buffer.alloc(totalLength, 0);
  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(Math.max(4, totalLength - 8), 4);
  buf.write('WEBP', 8, 'ascii');
  if (fourCc.length > 0 && totalLength > 12) {
    buf.write(fourCc.slice(0, Math.min(4, totalLength - 12)), 12, 'ascii');
  }
  return buf;
}

interface RecordedSharpCall {
  readonly input: unknown;
  readonly options: SharpOptions | undefined;
  readonly timeoutArg: { seconds: number } | undefined;
}

interface FakeSharpConfig {
  readonly metadata?: () => Promise<unknown>;
  readonly mainBuffer?: () => Promise<unknown>;
  readonly thumbBuffer?: () => Promise<unknown>;
}

function createFakeSharp(config: FakeSharpConfig): {
  readonly factory: PlacePhotoSharpFactory;
  readonly calls: RecordedSharpCall[];
} {
  const calls: RecordedSharpCall[] = [];

  const factory = ((input: unknown, options?: SharpOptions) => {
    const callIndex = calls.length;
    const record: {
      input: unknown;
      options: SharpOptions | undefined;
      timeoutArg: { seconds: number } | undefined;
    } = {
      input,
      options,
      timeoutArg: undefined,
    };
    calls.push(record);

    const chain = {
      timeout(arg: { seconds: number }) {
        record.timeoutArg = arg;
        return chain;
      },
      rotate() {
        return chain;
      },
      resize() {
        return chain;
      },
      webp() {
        return chain;
      },
      async metadata() {
        if (config.metadata) {
          return config.metadata();
        }
        return {
          format: 'jpeg',
          width: 400,
          height: 300,
        } satisfies Partial<Metadata>;
      },
      async toBuffer() {
        if (callIndex === 1 && config.mainBuffer) {
          return config.mainBuffer();
        }
        if (callIndex >= 2 && config.thumbBuffer) {
          return config.thumbBuffer();
        }
        return {
          data: makeWebpHeader('VP8 ', 64),
          info: { format: 'webp', width: 400, height: 300, size: 64 },
        };
      },
    };
    return chain;
  }) as unknown as PlacePhotoSharpFactory;

  return { factory, calls };
}

describe('place-photo-processor Wave 158 hardening (DOS/Rate#5505)', () => {
  describe('input validation and isolated buffer copy', () => {
    it('rejects non-Uint8Array inputs with INVALID_IMAGE (400)', async () => {
      const invalidInputs: unknown[] = [
        null,
        undefined,
        '',
        'not-a-buffer',
        123,
        true,
        {},
        [],
        [0xff, 0xd8, 0xff],
        new ArrayBuffer(32),
        new DataView(new ArrayBuffer(32)),
        new Int8Array(32),
        new Uint16Array(16),
        Object.create(Uint8Array.prototype),
      ];

      for (const bad of invalidInputs) {
        await assert.rejects(
          () => processPlacePhoto(bad as Buffer),
          (err: unknown) =>
            err instanceof PlacePhotoValidationError &&
            err.code === 'INVALID_IMAGE' &&
            err.status === 400
        );
      }
    });

    it('fails closed on revoked proxies, throwing getters, spoofed byteLength, and detached buffers', async () => {
      const { proxy: revokedProxy, revoke } = Proxy.revocable(
        new Uint8Array(16),
        {}
      );
      revoke();

      const throwingGetProtoProxy = new Proxy(new Uint8Array(16), {
        getPrototypeOf() {
          throw new Error('getPrototypeOf exploded');
        },
      });

      const throwingByteLength = new Uint8Array(16);
      Object.defineProperty(throwingByteLength, 'byteLength', {
        get() {
          throw new Error('byteLength exploded');
        },
      });

      const throwingLength = new Uint8Array(16);
      Object.defineProperty(throwingLength, 'length', {
        get() {
          throw new Error('length exploded');
        },
      });

      const spoofedByteLength = new Uint8Array(PLACE_PHOTO_MAX_BYTES + 10);
      Object.defineProperty(spoofedByteLength, 'byteLength', {
        value: 16,
      });

      const detachedAb = new ArrayBuffer(32);
      const detachedView = new Uint8Array(detachedAb);
      structuredClone(detachedAb, { transfer: [detachedAb] });

      for (const hostile of [
        revokedProxy,
        throwingGetProtoProxy,
        throwingByteLength,
        throwingLength,
        spoofedByteLength,
        detachedView,
      ]) {
        await assert.rejects(
          () => processPlacePhoto(hostile),
          (err: unknown) =>
            err instanceof PlacePhotoValidationError &&
            err.code === 'INVALID_IMAGE' &&
            err.status === 400
        );
      }
    });

    it('rejects empty Uint8Array with EMPTY_FILE (400) and oversized Uint8Array with FILE_TOO_LARGE (413) before invoking sharp', async () => {
      const { factory, calls } = createFakeSharp({});

      await assert.rejects(
        () => processPlacePhoto(new Uint8Array(0), { sharp: factory }),
        (err: unknown) =>
          err instanceof PlacePhotoValidationError &&
          err.code === 'EMPTY_FILE' &&
          err.status === 400
      );

      const oversized = new Uint8Array(PLACE_PHOTO_MAX_BYTES + 1);
      oversized[0] = 0xff;
      oversized[1] = 0xd8;
      oversized[2] = 0xff;

      await assert.rejects(
        () => processPlacePhoto(oversized, { sharp: factory }),
        (err: unknown) =>
          err instanceof PlacePhotoValidationError &&
          err.code === 'FILE_TOO_LARGE' &&
          err.status === 413
      );

      assert.equal(
        calls.length,
        0,
        'sharp must never be invoked for empty or oversized inputs'
      );
    });

    it('copies input into an isolated Buffer so concurrent caller mutation cannot race sharp', async () => {
      const jpeg = await createSolidImage(200, 150, 'jpeg');
      const callerBuf = Buffer.from(jpeg);

      const pending = processPlacePhoto(callerBuf);
      // Immediately wipe the caller-owned buffer before async sharp work completes.
      callerBuf.fill(0);

      const processed = await pending;
      assert.equal(processed.sourceFormat, 'jpeg');
      assert.equal(processed.width, 200);
      assert.equal(processed.height, 150);
      assert.equal(
        detectPlacePhotoFormatByMagicBytes(processed.buffer),
        'webp'
      );
    });

    it('handles non-zero byteOffset Uint8Array slices accurately', async () => {
      const png = await createSolidImage(160, 120, 'png');
      const padded = new Uint8Array(png.length + 32);
      padded.fill(0xaa);
      padded.set(png, 16);
      const slice = padded.subarray(16, 16 + png.length);

      const processed = await processPlacePhoto(slice);
      assert.equal(processed.sourceFormat, 'png');
      assert.equal(processed.width, 160);
      assert.equal(processed.height, 120);
    });
  });

  describe('detectPlacePhotoFormatByMagicBytes hardening and WebP FourCC validation', () => {
    it('returns null without throwing on non-Uint8Array, revoked proxies, and throwing getters', () => {
      const { proxy: revoked, revoke } = Proxy.revocable(
        makeWebpHeader('VP8 '),
        {}
      );
      revoke();

      const throwingByteLength = makeWebpHeader('VP8 ');
      Object.defineProperty(throwingByteLength, 'byteLength', {
        get() {
          throw new Error('boom');
        },
      });

      const throwingLength = makeWebpHeader('VP8 ');
      Object.defineProperty(throwingLength, 'length', {
        get() {
          throw new Error('boom');
        },
      });

      const detachedAb = new ArrayBuffer(16);
      const detached = new Uint8Array(detachedAb);
      detached.set(makeWebpHeader('VP8 '));
      structuredClone(detachedAb, { transfer: [detachedAb] });

      for (const bad of [
        null,
        undefined,
        'RIFF1234WEBPVP8 ',
        123,
        {},
        [],
        new ArrayBuffer(16),
        Object.create(Uint8Array.prototype),
        revoked,
        throwingByteLength,
        throwingLength,
        detached,
      ]) {
        assert.equal(
          detectPlacePhotoFormatByMagicBytes(bad as Uint8Array),
          null
        );
      }
    });

    it('validates WebP sub-chunk FourCC (VP8 , VP8L, VP8X, >= 16 bytes) while accepting valid WebP variants', async () => {
      // Truncated (< 16 bytes) must be rejected.
      assert.equal(
        detectPlacePhotoFormatByMagicBytes(makeWebpHeader('', 12)),
        null
      );
      assert.equal(
        detectPlacePhotoFormatByMagicBytes(makeWebpHeader('VP8', 15)),
        null
      );

      // Invalid FourCC chunks must be rejected.
      for (const invalidFourCc of ['XXXX', '<svg', 'VP9 ', 'VP8A', 'ANIM']) {
        assert.equal(
          detectPlacePhotoFormatByMagicBytes(makeWebpHeader(invalidFourCc, 24)),
          null,
          `FourCC "${invalidFourCc}" must be rejected`
        );
      }

      // Valid WebP FourCC chunks must pass.
      for (const validFourCc of ['VP8 ', 'VP8L', 'VP8X']) {
        assert.equal(
          detectPlacePhotoFormatByMagicBytes(makeWebpHeader(validFourCc, 16)),
          'webp',
          `FourCC "${validFourCc}" must be accepted`
        );
      }

      // Real sharp-encoded lossy (VP8 ), lossless (VP8L), and alpha (VP8X) WebP images must pass.
      const lossyWebp = await sharp({
        create: {
          width: 120,
          height: 120,
          channels: 3,
          background: { r: 20, g: 120, b: 220 },
        },
      })
        .webp({ quality: 80 })
        .toBuffer();
      const losslessWebp = await sharp({
        create: {
          width: 120,
          height: 120,
          channels: 3,
          background: { r: 20, g: 120, b: 220 },
        },
      })
        .webp({ lossless: true })
        .toBuffer();
      const alphaWebp = await sharp({
        create: {
          width: 120,
          height: 120,
          channels: 4,
          background: { r: 20, g: 120, b: 220, alpha: 0.5 },
        },
      })
        .webp({ quality: 80 })
        .toBuffer();

      for (const webpBuf of [lossyWebp, losslessWebp, alphaWebp]) {
        assert.equal(detectPlacePhotoFormatByMagicBytes(webpBuf), 'webp');
        const processed = await processPlacePhoto(webpBuf);
        assert.equal(processed.sourceFormat, 'webp');
        assert.equal(
          detectPlacePhotoFormatByMagicBytes(processed.buffer),
          'webp'
        );
      }
    });
  });

  describe('SVG/HTML sniffing, polyglot format checks, and animated WebP rejection', () => {
    it('rejects SVG/HTML payloads obfuscated with leading NUL, control bytes, BOM, or HTML comments', async () => {
      const payloads = [
        Buffer.from(
          '\x00\x00\x00<svg xmlns="http://www.w3.org/2000/svg"></svg>'
        ),
        Buffer.from('\uFEFF\x01\x02\x1f  <svg></svg>'),
        Buffer.from('<!-- sneaky comment --><svg></svg>'),
        Buffer.from('\x00\t<!-- c1 -->\n<!-- c2 --><script>alert(1)</script>'),
        Buffer.from('<!-- unclosed leading html comment'),
        Buffer.from('\x00\x07<!DOCTYPE\tHTML><html><body>hi</body></html>'),
        Buffer.from('\x00<?xml version="1.0"?><svg/>'),
      ];

      for (const payload of payloads) {
        await assert.rejects(
          () => processPlacePhoto(payload),
          (err: unknown) =>
            err instanceof PlacePhotoValidationError &&
            err.code === 'UNSUPPORTED_FORMAT' &&
            err.status === 400 &&
            /SVG and HTML/i.test(err.message)
        );
      }
    });

    it('rejects magic-byte vs decoded format polyglot mismatches with UNSUPPORTED_FORMAT (400)', async () => {
      const jpeg = await createSolidImage(128, 128, 'jpeg');
      const { factory } = createFakeSharp({
        metadata: async () => ({
          format: 'png',
          width: 128,
          height: 128,
        }),
      });

      await assert.rejects(
        () => processPlacePhoto(jpeg, { sharp: factory }),
        (err: unknown) =>
          err instanceof PlacePhotoValidationError &&
          err.code === 'UNSUPPORTED_FORMAT' &&
          err.status === 400
      );
    });

    it('rejects small multi-frame animated WebP images with UNSUPPORTED_FORMAT (400)', async () => {
      const w = 100;
      const h = 100;
      const frame1 = Buffer.alloc(w * h * 3, 20);
      const frame2 = Buffer.alloc(w * h * 3, 220);
      const animatedWebp = await sharp(Buffer.concat([frame1, frame2]), {
        raw: { width: w, height: h * 2, channels: 3, pageHeight: h },
        pages: 2,
      })
        .webp({ quality: 75, delay: [100, 100] })
        .toBuffer();

      assert.equal(detectPlacePhotoFormatByMagicBytes(animatedWebp), 'webp');

      await assert.rejects(
        () => processPlacePhoto(animatedWebp),
        (err: unknown) =>
          err instanceof PlacePhotoValidationError &&
          err.code === 'UNSUPPORTED_FORMAT' &&
          err.status === 400
      );
    });

    it('rejects animated WebP decompression bombs exceeding total frame pixel cap with DECOMPRESSION_BOMB (400)', async () => {
      // 4 frames x 3000 x 3000 = 36,000,000 pixels > 25,000,000 cap,
      // even though a single frame is only 9,000,000 pixels and compressed size is < 100 KB.
      const w = 3000;
      const h = 3000;
      const pages = 4;
      const frames = [10, 80, 160, 240].map((v) => Buffer.alloc(w * h * 3, v));
      const animatedBombWebp = await sharp(Buffer.concat(frames), {
        raw: {
          width: w,
          height: h * pages,
          channels: 3,
          pageHeight: h,
        },
        pages,
        limitInputPixels: false,
      })
        .webp({ quality: 20, delay: [100, 100, 100, 100] })
        .toBuffer();

      assert.ok(animatedBombWebp.length < PLACE_PHOTO_MAX_BYTES);

      await assert.rejects(
        () => processPlacePhoto(animatedBombWebp),
        (err: unknown) =>
          err instanceof PlacePhotoValidationError &&
          err.code === 'DECOMPRESSION_BOMB' &&
          err.status === 400
      );
    });

    it('accepts valid tall portrait and wide panorama static images', async () => {
      // Portrait 200x1600 -> thumb keeps 200x1600 (thumbHeight > PLACE_PHOTO_THUMB_WIDTH)
      const portrait = await createSolidImage(200, 1600, 'png');
      const portraitOut = await processPlacePhoto(portrait);
      assert.equal(portraitOut.width, 200);
      assert.equal(portraitOut.height, 1600);
      assert.equal(portraitOut.thumbWidth, 200);
      assert.equal(portraitOut.thumbHeight, 1600);

      // Panorama 2000x64 -> resized main is 1600x51 (< PLACE_PHOTO_MIN_DIMENSION)
      const panorama = await createSolidImage(2000, 64, 'jpeg');
      const panoramaOut = await processPlacePhoto(panorama);
      assert.equal(panoramaOut.width, PLACE_PHOTO_MAIN_MAX_EDGE);
      assert.ok(panoramaOut.height >= 1 && panoramaOut.height <= 64);
      assert.equal(panoramaOut.thumbWidth, PLACE_PHOTO_THUMB_WIDTH);
    });
  });

  describe('sharp security options, timeouts, and hostile error handling', () => {
    it('passes hardened SharpOptions and timeout to every sharp invocation', async () => {
      const jpeg = await createSolidImage(600, 400, 'jpeg');
      const { factory, calls } = createFakeSharp({
        metadata: async () => ({ format: 'jpeg', width: 600, height: 400 }),
        mainBuffer: async () => ({
          data: makeWebpHeader('VP8 ', 128),
          info: { format: 'webp', width: 600, height: 400, size: 128 },
        }),
        thumbBuffer: async () => ({
          data: makeWebpHeader('VP8 ', 64),
          info: { format: 'webp', width: 480, height: 320, size: 64 },
        }),
      });

      const result = await processPlacePhoto(jpeg, { sharp: factory });
      assert.equal(result.width, 600);
      assert.equal(result.thumbWidth, 480);
      assert.equal(calls.length, 3);

      for (const call of calls) {
        assert.deepEqual(call.options, {
          limitInputPixels: PLACE_PHOTO_MAX_INPUT_PIXELS,
          failOn: 'error',
          sequentialRead: true,
          pages: 1,
        });
        assert.deepEqual(call.timeoutArg, {
          seconds: PLACE_PHOTO_TIMEOUT_SECONDS,
        });
      }
    });

    it('handles null-prototype, getter-throwing, and revoked-proxy errors without crashing', async () => {
      const jpeg = await createSolidImage(128, 128, 'jpeg');

      const nullProtoErr = Object.create(null) as Record<string, unknown>;
      const nullProtoPixelLimit = Object.assign(
        Object.create(null) as Record<string, unknown>,
        { message: 'Input image exceeds pixel limit' }
      );
      const throwingMessageErr = new Error('hidden');
      Object.defineProperty(throwingMessageErr, 'message', {
        get() {
          throw new Error('message getter exploded');
        },
      });
      const throwingToStringErr = {
        toString() {
          throw new Error('toString exploded');
        },
        [Symbol.toPrimitive]() {
          throw new Error('toPrimitive exploded');
        },
      };
      const { proxy: revokedErr, revoke } = Proxy.revocable({}, {});
      revoke();

      // Null-prototype pixel limit error should still classify as DECOMPRESSION_BOMB.
      const pixelLimitMock = createFakeSharp({
        metadata: async () => {
          throw nullProtoPixelLimit;
        },
      });
      await assert.rejects(
        () => processPlacePhoto(jpeg, { sharp: pixelLimitMock.factory }),
        (err: unknown) =>
          err instanceof PlacePhotoValidationError &&
          err.code === 'DECOMPRESSION_BOMB' &&
          err.status === 400
      );

      // Hostile errors in both metadata() and encode stages must map cleanly to INVALID_IMAGE.
      for (const hostileErr of [
        nullProtoErr,
        throwingMessageErr,
        throwingToStringErr,
        revokedErr,
      ]) {
        const metaMock = createFakeSharp({
          metadata: async () => {
            throw hostileErr;
          },
        });
        await assert.rejects(
          () => processPlacePhoto(jpeg, { sharp: metaMock.factory }),
          (err: unknown) =>
            err instanceof PlacePhotoValidationError &&
            err.code === 'INVALID_IMAGE' &&
            err.status === 400
        );

        const encodeMock = createFakeSharp({
          metadata: async () => ({ format: 'jpeg', width: 128, height: 128 }),
          mainBuffer: async () => {
            throw hostileErr;
          },
        });
        await assert.rejects(
          () => processPlacePhoto(jpeg, { sharp: encodeMock.factory }),
          (err: unknown) =>
            err instanceof PlacePhotoValidationError &&
            err.code === 'INVALID_IMAGE' &&
            err.status === 400
        );
      }
    });
  });

  describe('encoded output buffer validation (mainResult and thumbResult)', () => {
    it('rejects invalid mainResult outputs (empty, oversized, non-WebP magic, invalid dimensions)', async () => {
      const jpeg = await createSolidImage(200, 200, 'jpeg');
      const validWebp = makeWebpHeader('VP8 ', 64);
      const oversizedWebp = makeWebpHeader('VP8 ', PLACE_PHOTO_MAX_BYTES + 1);

      const invalidMainCases: Array<{
        readonly name: string;
        readonly result: unknown;
        readonly expectedCode: 'INVALID_IMAGE' | 'FILE_TOO_LARGE';
        readonly expectedStatus: number;
      }> = [
        {
          name: 'empty main buffer',
          result: {
            data: Buffer.alloc(0),
            info: { format: 'webp', width: 200, height: 200 },
          },
          expectedCode: 'INVALID_IMAGE',
          expectedStatus: 400,
        },
        {
          name: 'oversized main buffer',
          result: {
            data: oversizedWebp,
            info: { format: 'webp', width: 200, height: 200 },
          },
          expectedCode: 'FILE_TOO_LARGE',
          expectedStatus: 413,
        },
        {
          name: 'non-WebP magic bytes in main buffer',
          result: {
            data: jpeg,
            info: { format: 'webp', width: 200, height: 200 },
          },
          expectedCode: 'INVALID_IMAGE',
          expectedStatus: 400,
        },
        {
          name: 'bad WebP FourCC in main buffer',
          result: {
            data: makeWebpHeader('XXXX', 64),
            info: { format: 'webp', width: 200, height: 200 },
          },
          expectedCode: 'INVALID_IMAGE',
          expectedStatus: 400,
        },
        {
          name: 'zero main width',
          result: {
            data: validWebp,
            info: { format: 'webp', width: 0, height: 200 },
          },
          expectedCode: 'INVALID_IMAGE',
          expectedStatus: 400,
        },
        {
          name: 'main width exceeding PLACE_PHOTO_MAIN_MAX_EDGE',
          result: {
            data: validWebp,
            info: {
              format: 'webp',
              width: PLACE_PHOTO_MAIN_MAX_EDGE + 1,
              height: 200,
            },
          },
          expectedCode: 'INVALID_IMAGE',
          expectedStatus: 400,
        },
        {
          name: 'non-integer main height',
          result: {
            data: validWebp,
            info: { format: 'webp', width: 200, height: 199.5 },
          },
          expectedCode: 'INVALID_IMAGE',
          expectedStatus: 400,
        },
      ];

      for (const tc of invalidMainCases) {
        const { factory } = createFakeSharp({
          metadata: async () => ({ format: 'jpeg', width: 200, height: 200 }),
          mainBuffer: async () => tc.result,
        });

        await assert.rejects(
          () => processPlacePhoto(jpeg, { sharp: factory }),
          (err: unknown) =>
            err instanceof PlacePhotoValidationError &&
            err.code === tc.expectedCode &&
            err.status === tc.expectedStatus,
          `failed case: ${tc.name}`
        );
      }
    });

    it('rejects invalid thumbResult outputs (empty, oversized, non-WebP magic, out-of-bounds dimensions)', async () => {
      const jpeg = await createSolidImage(600, 400, 'jpeg');
      const validWebp = makeWebpHeader('VP8 ', 64);
      const oversizedWebp = makeWebpHeader('VP8 ', PLACE_PHOTO_MAX_BYTES + 1);

      const invalidThumbCases: Array<{
        readonly name: string;
        readonly result: unknown;
        readonly expectedCode: 'INVALID_IMAGE' | 'FILE_TOO_LARGE';
        readonly expectedStatus: number;
      }> = [
        {
          name: 'empty thumb buffer',
          result: {
            data: Buffer.alloc(0),
            info: { format: 'webp', width: 480, height: 320 },
          },
          expectedCode: 'INVALID_IMAGE',
          expectedStatus: 400,
        },
        {
          name: 'oversized thumb buffer',
          result: {
            data: oversizedWebp,
            info: { format: 'webp', width: 480, height: 320 },
          },
          expectedCode: 'FILE_TOO_LARGE',
          expectedStatus: 413,
        },
        {
          name: 'non-WebP magic bytes in thumb buffer',
          result: {
            data: jpeg,
            info: { format: 'webp', width: 480, height: 320 },
          },
          expectedCode: 'INVALID_IMAGE',
          expectedStatus: 400,
        },
        {
          name: 'thumb width exceeding PLACE_PHOTO_THUMB_WIDTH',
          result: {
            data: validWebp,
            info: {
              format: 'webp',
              width: PLACE_PHOTO_THUMB_WIDTH + 1,
              height: 320,
            },
          },
          expectedCode: 'INVALID_IMAGE',
          expectedStatus: 400,
        },
        {
          name: 'thumb height exceeding main height',
          result: {
            data: validWebp,
            info: { format: 'webp', width: 480, height: 401 },
          },
          expectedCode: 'INVALID_IMAGE',
          expectedStatus: 400,
        },
        {
          name: 'NaN thumb dimensions',
          result: {
            data: validWebp,
            info: { format: 'webp', width: Number.NaN, height: 320 },
          },
          expectedCode: 'INVALID_IMAGE',
          expectedStatus: 400,
        },
      ];

      for (const tc of invalidThumbCases) {
        const { factory } = createFakeSharp({
          metadata: async () => ({ format: 'jpeg', width: 600, height: 400 }),
          mainBuffer: async () => ({
            data: validWebp,
            info: { format: 'webp', width: 600, height: 400 },
          }),
          thumbBuffer: async () => tc.result,
        });

        await assert.rejects(
          () => processPlacePhoto(jpeg, { sharp: factory }),
          (err: unknown) =>
            err instanceof PlacePhotoValidationError &&
            err.code === tc.expectedCode &&
            err.status === tc.expectedStatus,
          `failed case: ${tc.name}`
        );
      }
    });
  });
});
