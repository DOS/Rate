import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import {
  ORIGIN_IMAGE_MAX_BYTES,
  ORIGIN_IMAGE_MAX_PIXELS,
  decodeOriginImageFile,
  getOriginImageDecodeErrorKey,
  isClientImageBarcodeDecodeSupported,
  parseImageHeaderDimensions,
  validateOriginImageFile,
  type ImageBarcodeDetectorConstructor,
  type ImageBitmapLike,
} from '../origin-image-decode';

function makeMockBlobFile(options: {
  readonly size: number;
  readonly type: string;
  readonly name: string;
}): Blob & { readonly name: string } {
  const blob = new Blob([new Uint8Array(Math.min(options.size, 16))], {
    type: options.type,
  });
  Object.defineProperty(blob, 'size', { value: options.size });
  Object.defineProperty(blob, 'name', { value: options.name });
  return blob as Blob & { readonly name: string };
}

describe('origin-image-decode: client-side barcode/QR image upload decoder', () => {
  test('validates accepted MIME types, extension fallback, empty file, and 10 MB size guard', () => {
    assert.equal(
      validateOriginImageFile({ size: 1024, type: 'image/png', name: 'a.png' }),
      null
    );
    assert.equal(
      validateOriginImageFile({
        size: 1024,
        type: 'image/jpeg',
        name: 'a.jpg',
      }),
      null
    );
    assert.equal(
      validateOriginImageFile({
        size: 1024,
        type: 'image/webp',
        name: 'a.webp',
      }),
      null
    );
    assert.equal(
      validateOriginImageFile({ size: 1024, type: '', name: 'receipt.JPEG' }),
      null
    );
    assert.equal(
      validateOriginImageFile({
        size: 0,
        type: 'image/png',
        name: 'empty.png',
      }),
      'empty_file'
    );
    assert.equal(
      validateOriginImageFile({
        size: ORIGIN_IMAGE_MAX_BYTES + 1,
        type: 'image/png',
        name: 'huge.png',
      }),
      'file_too_large'
    );
    assert.equal(
      validateOriginImageFile({
        size: 512,
        type: 'image/svg+xml',
        name: 'vector.svg',
      }),
      'invalid_type'
    );
    assert.equal(
      validateOriginImageFile({
        size: 512,
        type: 'application/pdf',
        name: 'doc.pdf',
      }),
      'invalid_type'
    );
  });

  test('returns unsupported_browser cleanly when BarcodeDetector or createImageBitmap is absent', async () => {
    const file = makeMockBlobFile({
      size: 2048,
      type: 'image/png',
      name: 'barcode.png',
    });

    assert.equal(
      isClientImageBarcodeDecodeSupported({
        detectorCtor: null,
        createBitmap: null,
      }),
      false
    );

    const res = await decodeOriginImageFile(file, {
      detectorCtor: null,
      createBitmap: null,
    });
    assert.deepEqual(res, { ok: false, reason: 'unsupported_browser' });
  });

  test('decodes barcode strictly in memory and always closes ImageBitmap in finally', async () => {
    let closed = false;
    let receivedFormats: readonly string[] | undefined;

    class MockDetector {
      constructor(opts?: { readonly formats?: readonly string[] }) {
        receivedFormats = opts?.formats;
      }
      static async getSupportedFormats() {
        return ['qr_code', 'ean_13', 'pdf417'];
      }
      async detect() {
        return [{ rawValue: '  8934588012112\u200B ', format: 'ean_13' }];
      }
    }

    const file = makeMockBlobFile({
      size: 4096,
      type: 'image/jpeg',
      name: 'box.jpg',
    });

    const res = await decodeOriginImageFile(file, {
      detectorCtor: MockDetector as unknown as ImageBarcodeDetectorConstructor,
      createBitmap: async () => ({
        close: () => {
          closed = true;
        },
      }),
    });

    assert.deepEqual(res, {
      ok: true,
      rawValue: '8934588012112',
      format: 'ean_13',
    });
    assert.equal(closed, true);
    assert.deepEqual(receivedFormats, ['qr_code', 'ean_13']);
  });

  test('returns no_code_found when detector finds nothing and decode_failed on corrupt bitmap', async () => {
    let closedOnEmpty = false;
    class EmptyDetector {
      async detect() {
        return [];
      }
    }

    const file = makeMockBlobFile({
      size: 2048,
      type: 'image/webp',
      name: 'blank.webp',
    });

    const emptyRes = await decodeOriginImageFile(file, {
      detectorCtor: EmptyDetector as unknown as ImageBarcodeDetectorConstructor,
      createBitmap: async () => ({
        close: () => {
          closedOnEmpty = true;
        },
      }),
    });
    assert.deepEqual(emptyRes, { ok: false, reason: 'no_code_found' });
    assert.equal(closedOnEmpty, true);

    const corruptRes = await decodeOriginImageFile(file, {
      detectorCtor: EmptyDetector as unknown as ImageBarcodeDetectorConstructor,
      createBitmap: async () => {
        throw new Error('corrupt image');
      },
    });
    assert.deepEqual(corruptRes, { ok: false, reason: 'decode_failed' });
  });

  test('rejects oversized or invalid files before invoking createImageBitmap', async () => {
    let bitmapCalled = false;
    const hugeFile = makeMockBlobFile({
      size: ORIGIN_IMAGE_MAX_BYTES + 100,
      type: 'image/png',
      name: 'huge.png',
    });

    const res = await decodeOriginImageFile(hugeFile, {
      detectorCtor: null,
      createBitmap: async () => {
        bitmapCalled = true;
        return {};
      },
    });
    assert.deepEqual(res, { ok: false, reason: 'file_too_large' });
    assert.equal(bitmapCalled, false);
  });

  test('rejects images exceeding pixel budget and closes bitmap cleanly', async () => {
    let closed = false;
    let detectCalled = false;

    class GuardedDetector {
      async detect() {
        detectCalled = true;
        return [{ rawValue: '8934588012112', format: 'ean_13' }];
      }
    }

    const file = makeMockBlobFile({
      size: 4096,
      type: 'image/png',
      name: 'bomb.png',
    });

    const side = Math.ceil(Math.sqrt(ORIGIN_IMAGE_MAX_PIXELS)) + 100;
    const res = await decodeOriginImageFile(file, {
      detectorCtor:
        GuardedDetector as unknown as ImageBarcodeDetectorConstructor,
      createBitmap: async () => ({
        width: side,
        height: side,
        close: () => {
          closed = true;
        },
      }),
    });

    assert.deepEqual(res, { ok: false, reason: 'file_too_large' });
    assert.equal(closed, true);
    assert.equal(detectCalled, false);
  });

  test('times out stalled decodes and closes late-settled ImageBitmap', async () => {
    let lateClosed = false;
    let resolveBitmap!: (value: ImageBitmapLike) => void;

    class SlowDetector {
      async detect() {
        return [{ rawValue: '8934588012112', format: 'ean_13' }];
      }
    }

    const file = makeMockBlobFile({
      size: 2048,
      type: 'image/png',
      name: 'slow.png',
    });

    const res = await decodeOriginImageFile(file, {
      timeoutMs: 25,
      detectorCtor: SlowDetector as unknown as ImageBarcodeDetectorConstructor,
      createBitmap: () =>
        new Promise<ImageBitmapLike>((resolve) => {
          resolveBitmap = resolve;
        }),
    });

    assert.deepEqual(res, { ok: false, reason: 'decode_failed' });

    resolveBitmap({
      width: 100,
      height: 100,
      close: () => {
        lateClosed = true;
      },
    });
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(lateClosed, true);
  });

  test('rejects PNG decompression bomb header BEFORE calling createImageBitmap', async () => {
    // Minimal 24-byte PNG header declaring 10000 x 10000 (100 MP > 25 MP cap).
    const pngBomb = new Uint8Array(24);
    pngBomb.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
    pngBomb.set([0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52], 8);
    const view = new DataView(pngBomb.buffer);
    view.setUint32(16, 10_000, false);
    view.setUint32(20, 10_000, false);

    assert.deepEqual(parseImageHeaderDimensions(pngBomb), {
      width: 10_000,
      height: 10_000,
    });

    let bitmapCalled = false;
    class UnusedDetector {
      async detect() {
        return [];
      }
    }

    const blob = new Blob([pngBomb], { type: 'image/png' });
    Object.defineProperty(blob, 'name', { value: 'bomb.png' });

    const res = await decodeOriginImageFile(
      blob as Blob & { readonly name: string },
      {
        detectorCtor:
          UnusedDetector as unknown as ImageBarcodeDetectorConstructor,
        createBitmap: async () => {
          bitmapCalled = true;
          return {};
        },
      }
    );

    assert.deepEqual(res, { ok: false, reason: 'file_too_large' });
    assert.equal(bitmapCalled, false);
    assert.equal(
      getOriginImageDecodeErrorKey('unsupported_browser'),
      'originImageErrorUnsupported'
    );
  });
});
