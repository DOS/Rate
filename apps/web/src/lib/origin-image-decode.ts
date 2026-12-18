/**
 * 100% client-side barcode and QR image upload decoder for `/inspect` Product
 * Origin Verification (Phase 1.5, DOS/Rate#4332).
 *
 * Security & privacy invariants:
 * - Image bytes NEVER leave the browser (zero `fetch`, zero `XMLHttpRequest`,
 *   zero `sendBeacon`, zero external uploads).
 * - Strict allowlist of raster image MIME types (`PNG`, `JPEG`, `WebP`),
 *   10 MB file size cap, 25 MP decoded pixel budget (guards against PNG
 *   decompression bombs), and 10s decode timeout (prevents hung buttons).
 * - Always releases decoded `ImageBitmap` memory via `.close()` in `finally`.
 * - Decoded payloads are sanitized via `sanitizeOriginInput` before returning
 *   and are never auto-navigated.
 */

import { sanitizeOriginInput } from './origin-code-verify';

export const ORIGIN_IMAGE_MAX_BYTES = 10 * 1024 * 1024; // 10 MB
export const ORIGIN_IMAGE_MAX_PIXELS = 25_000_000; // 25 megapixels
export const ORIGIN_IMAGE_DECODE_TIMEOUT_MS = 10_000; // 10 seconds
const IMAGE_HEADER_PEEK_BYTES = 262_144;

export const ORIGIN_IMAGE_ACCEPTED_MIME_TYPES = [
  'image/png',
  'image/jpeg',
  'image/webp',
] as const;

export const ORIGIN_IMAGE_ACCEPT_ATTR =
  ORIGIN_IMAGE_ACCEPTED_MIME_TYPES.join(',');

const ACCEPTED_MIME_SET = new Set<string>(ORIGIN_IMAGE_ACCEPTED_MIME_TYPES);
const ACCEPTED_EXTENSION_RE = /\.(?:png|jpe?g|webp)$/i;

export const ORIGIN_IMAGE_BARCODE_FORMATS = [
  'qr_code',
  'ean_13',
  'ean_8',
  'upc_a',
  'upc_e',
  'code_128',
  'data_matrix',
] as const;

export interface DetectedImageBarcodeLike {
  readonly rawValue?: string;
  readonly format?: string;
}

export interface ImageBarcodeDetectorInstance {
  detect: (
    source: ImageBitmapSource
  ) => Promise<readonly DetectedImageBarcodeLike[]>;
}

export interface ImageBarcodeDetectorConstructor {
  new (options?: {
    readonly formats?: readonly string[];
  }): ImageBarcodeDetectorInstance;
  getSupportedFormats?: () => Promise<readonly string[]>;
}

export interface ImageBitmapLike {
  readonly width?: number;
  readonly height?: number;
  close?: () => void;
}

export interface OriginImageFileLike {
  readonly name?: string;
  readonly type?: string;
  readonly size: number;
}

export type OriginImageValidationError =
  'empty_file' | 'invalid_type' | 'file_too_large';

export type OriginImageDecodeError =
  | OriginImageValidationError
  | 'unsupported_browser'
  | 'no_code_found'
  | 'decode_failed';

export type OriginImageDecodeResult =
  | {
      readonly ok: true;
      readonly rawValue: string;
      readonly format: string | null;
    }
  | {
      readonly ok: false;
      readonly reason: OriginImageDecodeError;
    };

export interface DecodeOriginImageOptions {
  readonly detectorCtor?: ImageBarcodeDetectorConstructor | null;
  readonly createBitmap?: ((source: Blob) => Promise<ImageBitmapLike>) | null;
  readonly timeoutMs?: number;
}

/**
 * Validates that a selected image file is PNG/JPEG/WebP and within the 10 MB
 * client-side safety guard before allocating bitmap memory.
 */
export function validateOriginImageFile(
  file: OriginImageFileLike | null | undefined
): OriginImageValidationError | null {
  if (!file || typeof file.size !== 'number' || !Number.isFinite(file.size)) {
    return 'empty_file';
  }
  if (file.size <= 0) {
    return 'empty_file';
  }
  if (file.size > ORIGIN_IMAGE_MAX_BYTES) {
    return 'file_too_large';
  }

  const normalizedType =
    typeof file.type === 'string' ? file.type.trim().toLowerCase() : '';
  if (normalizedType) {
    // Handle non-standard image/jpg MIME reported by some older platforms.
    if (
      ACCEPTED_MIME_SET.has(normalizedType) ||
      normalizedType === 'image/jpg'
    ) {
      return null;
    }
    return 'invalid_type';
  }

  const fileName = typeof file.name === 'string' ? file.name.trim() : '';
  if (fileName && ACCEPTED_EXTENSION_RE.test(fileName)) {
    return null;
  }
  return 'invalid_type';
}

export function getGlobalBarcodeDetectorCtor(): ImageBarcodeDetectorConstructor | null {
  if (typeof globalThis === 'undefined') return null;
  const candidate = (globalThis as unknown as { BarcodeDetector?: unknown })
    .BarcodeDetector;
  return typeof candidate === 'function'
    ? (candidate as ImageBarcodeDetectorConstructor)
    : null;
}

export function isClientImageBarcodeDecodeSupported(
  options?: DecodeOriginImageOptions
): boolean {
  const detectorCtor =
    options && 'detectorCtor' in options
      ? options.detectorCtor
      : getGlobalBarcodeDetectorCtor();
  const createBitmapFn =
    options && 'createBitmap' in options
      ? options.createBitmap
      : typeof globalThis !== 'undefined' &&
          typeof globalThis.createImageBitmap === 'function'
        ? globalThis.createImageBitmap.bind(globalThis)
        : null;

  return Boolean(detectorCtor && createBitmapFn);
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    return promise;
  }
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error('origin-image-decode-timeout'));
    }, timeoutMs);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      }
    );
  });
}

/**
 * Maps a client-side image decode error code to its `inspect.*` i18n message key.
 */
export function getOriginImageDecodeErrorKey(
  reason: OriginImageDecodeError
): string {
  switch (reason) {
    case 'unsupported_browser':
      return 'originImageErrorUnsupported';
    case 'invalid_type':
      return 'originImageErrorInvalidType';
    case 'file_too_large':
      return 'originImageErrorTooLarge';
    case 'empty_file':
      return 'originImageErrorEmpty';
    case 'no_code_found':
      return 'originImageErrorNoCode';
    default:
      return 'originImageErrorDecodeFailed';
  }
}

/**
 * Inspects PNG IHDR, JPEG SOF, or WebP VP8/VP8L/VP8X headers from the leading
 * bytes so oversized decompression bombs can be rejected BEFORE calling
 * `createImageBitmap`. Returns `null` when header bytes are unrecognized.
 */
export function parseImageHeaderDimensions(
  bytes: Uint8Array
): { readonly width: number; readonly height: number } | null {
  // PNG: 8-byte signature + IHDR chunk (width at 16..19, height at 20..23).
  if (
    bytes.length >= 24 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a &&
    bytes[12] === 0x49 &&
    bytes[13] === 0x48 &&
    bytes[14] === 0x44 &&
    bytes[15] === 0x52
  ) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const width = view.getUint32(16, false);
    const height = view.getUint32(20, false);
    return width > 0 && height > 0 ? { width, height } : null;
  }

  // WebP: RIFF....WEBP followed by VP8X / VP8L / VP8 chunk.
  if (
    bytes.length >= 30 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    const tag = String.fromCharCode(
      bytes[12]!,
      bytes[13]!,
      bytes[14]!,
      bytes[15]!
    );
    if (tag === 'VP8X' && bytes.length >= 30) {
      const width = 1 + (bytes[24]! | (bytes[25]! << 8) | (bytes[26]! << 16));
      const height = 1 + (bytes[27]! | (bytes[28]! << 8) | (bytes[29]! << 16));
      return { width, height };
    }
    if (tag === 'VP8L' && bytes.length >= 25 && bytes[20] === 0x2f) {
      const b0 = bytes[21]!;
      const b1 = bytes[22]!;
      const b2 = bytes[23]!;
      const b3 = bytes[24]!;
      const width = 1 + (b0 | ((b1 & 0x3f) << 8));
      const height = 1 + ((b1 >> 6) | (b2 << 2) | ((b3 & 0x0f) << 10));
      return { width, height };
    }
    if (
      tag === 'VP8 ' &&
      bytes.length >= 30 &&
      bytes[23] === 0x9d &&
      bytes[24] === 0x01 &&
      bytes[25] === 0x2a
    ) {
      const width = (bytes[26]! | (bytes[27]! << 8)) & 0x3fff;
      const height = (bytes[28]! | (bytes[29]! << 8)) & 0x3fff;
      return width > 0 && height > 0 ? { width, height } : null;
    }
  }

  // JPEG: SOI (FF D8) followed by marker segments until SOFn.
  if (bytes.length >= 4 && bytes[0] === 0xff && bytes[1] === 0xd8) {
    let offset = 2;
    while (offset + 4 <= bytes.length) {
      if (bytes[offset] !== 0xff) break;
      while (offset < bytes.length && bytes[offset] === 0xff) {
        offset += 1;
      }
      if (offset >= bytes.length) break;
      const marker = bytes[offset]!;
      offset += 1;
      if (marker === 0xd9 || marker === 0xda) break;
      if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
      if (offset + 2 > bytes.length) break;
      const segmentLen = (bytes[offset]! << 8) | bytes[offset + 1]!;
      if (segmentLen < 2 || offset + segmentLen > bytes.length) break;
      const isSof =
        (marker >= 0xc0 && marker <= 0xc3) ||
        (marker >= 0xc5 && marker <= 0xc7) ||
        (marker >= 0xc9 && marker <= 0xcb) ||
        (marker >= 0xcd && marker <= 0xcf);
      if (isSof && segmentLen >= 7) {
        const height = (bytes[offset + 3]! << 8) | bytes[offset + 4]!;
        const width = (bytes[offset + 5]! << 8) | bytes[offset + 6]!;
        return width > 0 && height > 0 ? { width, height } : null;
      }
      offset += segmentLen;
    }
  }

  return null;
}

function exceedsPixelBudget(bitmap: ImageBitmapLike): boolean {
  const w = bitmap.width;
  const h = bitmap.height;
  if (
    typeof w === 'number' &&
    typeof h === 'number' &&
    Number.isFinite(w) &&
    Number.isFinite(h) &&
    w > 0 &&
    h > 0
  ) {
    return w * h > ORIGIN_IMAGE_MAX_PIXELS;
  }
  return false;
}

/**
 * Decodes a barcode or QR code from a local image file strictly in browser
 * memory using `createImageBitmap` + `BarcodeDetector`, bounded by a pixel
 * budget and decode timeout.
 */
export async function decodeOriginImageFile(
  file: Blob & OriginImageFileLike,
  options?: DecodeOriginImageOptions
): Promise<OriginImageDecodeResult> {
  const validationError = validateOriginImageFile(file);
  if (validationError) {
    return { ok: false, reason: validationError };
  }

  const detectorCtor =
    options && 'detectorCtor' in options
      ? options.detectorCtor
      : getGlobalBarcodeDetectorCtor();
  const createBitmapFn =
    options && 'createBitmap' in options
      ? options.createBitmap
      : typeof globalThis !== 'undefined' &&
          typeof globalThis.createImageBitmap === 'function'
        ? globalThis.createImageBitmap.bind(globalThis)
        : null;

  if (!detectorCtor || !createBitmapFn) {
    return { ok: false, reason: 'unsupported_browser' };
  }

  const timeoutMs =
    typeof options?.timeoutMs === 'number' &&
    Number.isFinite(options.timeoutMs) &&
    options.timeoutMs > 0
      ? options.timeoutMs
      : ORIGIN_IMAGE_DECODE_TIMEOUT_MS;

  let formats: readonly string[] = ORIGIN_IMAGE_BARCODE_FORMATS;
  if (typeof detectorCtor.getSupportedFormats === 'function') {
    try {
      const supported = await withTimeout(
        detectorCtor.getSupportedFormats(),
        timeoutMs
      );
      const matched = ORIGIN_IMAGE_BARCODE_FORMATS.filter((fmt) =>
        supported.includes(fmt)
      );
      if (matched.length === 0) {
        return { ok: false, reason: 'unsupported_browser' };
      }
      formats = matched;
    } catch {
      // Fall back to default desired formats when getSupportedFormats fails.
    }
  }

  // Pre-check image header dimensions before allocating full decoded pixel buffers.
  try {
    if (typeof file.slice === 'function') {
      const headerSlice = file.slice(0, IMAGE_HEADER_PEEK_BYTES);
      if (typeof headerSlice.arrayBuffer === 'function') {
        const headerBytes = new Uint8Array(
          await withTimeout(headerSlice.arrayBuffer(), timeoutMs)
        );
        const dims = parseImageHeaderDimensions(headerBytes);
        if (dims && dims.width * dims.height > ORIGIN_IMAGE_MAX_PIXELS) {
          return { ok: false, reason: 'file_too_large' };
        }
      }
    }
  } catch {
    return { ok: false, reason: 'decode_failed' };
  }

  let bitmap: ImageBitmapLike | null = null;
  let timedOutOrAborted = false;
  try {
    const bitmapPromise = createBitmapFn(file).then((created) => {
      if (timedOutOrAborted) {
        try {
          created?.close?.();
        } catch {
          // Ignore cleanup errors on late-settled bitmaps.
        }
      }
      return created;
    });
    bitmap = await withTimeout(bitmapPromise, timeoutMs);
    if (exceedsPixelBudget(bitmap)) {
      timedOutOrAborted = true;
      return { ok: false, reason: 'file_too_large' };
    }
    const detector = new detectorCtor({ formats });
    const hits = await withTimeout(
      detector.detect(bitmap as ImageBitmapSource),
      timeoutMs
    );
    for (const hit of hits) {
      const clean = sanitizeOriginInput(hit?.rawValue);
      if (clean) {
        const format =
          typeof hit?.format === 'string' && hit.format.trim()
            ? hit.format.trim()
            : null;
        return { ok: true, rawValue: clean, format };
      }
    }
    return { ok: false, reason: 'no_code_found' };
  } catch {
    timedOutOrAborted = true;
    return { ok: false, reason: 'decode_failed' };
  } finally {
    timedOutOrAborted = true;
    try {
      bitmap?.close?.();
    } catch {
      // Ignore cleanup errors on closed or mocked bitmaps.
    }
  }
}
