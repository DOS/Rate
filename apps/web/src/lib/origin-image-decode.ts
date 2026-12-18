/**
 * 100% client-side barcode and QR image upload decoder for `/inspect` Product
 * Origin Verification (Phase 1.5, DOS/Rate#4332).
 *
 * Security & privacy invariants:
 * - Image bytes NEVER leave the browser (zero `fetch`, zero `XMLHttpRequest`,
 *   zero `sendBeacon`, zero external uploads).
 * - Strict allowlist of raster image MIME types (`PNG`, `JPEG`, `WebP`) and
 *   strict 10 MB upper size limit before decoding.
 * - Always releases decoded `ImageBitmap` memory via `.close()` in `finally`.
 * - Decoded payloads are sanitized via `sanitizeOriginInput` before returning
 *   and are never auto-navigated.
 */

import { sanitizeOriginInput } from './origin-code-verify';

export const ORIGIN_IMAGE_MAX_BYTES = 10 * 1024 * 1024; // 10 MB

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

/**
 * Decodes a barcode or QR code from a local image file strictly in browser
 * memory using `createImageBitmap` + `BarcodeDetector`.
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

  let formats: readonly string[] = ORIGIN_IMAGE_BARCODE_FORMATS;
  if (typeof detectorCtor.getSupportedFormats === 'function') {
    try {
      const supported = await detectorCtor.getSupportedFormats();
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

  let bitmap: ImageBitmapLike | null = null;
  try {
    bitmap = await createBitmapFn(file);
    const detector = new detectorCtor({ formats });
    const hits = await detector.detect(bitmap as ImageBitmapSource);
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
    return { ok: false, reason: 'decode_failed' };
  } finally {
    try {
      bitmap?.close?.();
    } catch {
      // Ignore cleanup errors on closed or mocked bitmaps.
    }
  }
}
