import sharp, { type Metadata } from 'sharp';

export const PLACE_PHOTO_MAX_BYTES = 5_242_880; // 5 MB
export const PLACE_PHOTO_MIN_DIMENSION = 64;
export const PLACE_PHOTO_MAX_DIMENSION = 10_000;
export const PLACE_PHOTO_MAX_INPUT_PIXELS = 25_000_000;
export const PLACE_PHOTO_MAIN_MAX_EDGE = 1600;
export const PLACE_PHOTO_THUMB_WIDTH = 480;
export const PLACE_PHOTO_MAIN_QUALITY = 82;
export const PLACE_PHOTO_THUMB_QUALITY = 78;

export type DetectedPlacePhotoFormat = 'jpeg' | 'png' | 'webp';

export type PlacePhotoValidationErrorCode =
  | 'EMPTY_FILE'
  | 'FILE_TOO_LARGE'
  | 'UNSUPPORTED_FORMAT'
  | 'DIMENSIONS_TOO_SMALL'
  | 'DIMENSIONS_TOO_LARGE'
  | 'DECOMPRESSION_BOMB'
  | 'INVALID_IMAGE';

export class PlacePhotoValidationError extends Error {
  readonly code: PlacePhotoValidationErrorCode;
  readonly status: number;

  constructor(
    code: PlacePhotoValidationErrorCode,
    status: number,
    message: string
  ) {
    super(message);
    this.name = 'PlacePhotoValidationError';
    this.code = code;
    this.status = status;
  }
}

export interface ProcessedPlacePhoto {
  readonly buffer: Buffer;
  readonly thumbBuffer: Buffer;
  readonly width: number;
  readonly height: number;
  readonly sizeBytes: number;
  readonly mimeType: 'image/webp';
  readonly thumbWidth: number;
  readonly thumbHeight: number;
  readonly thumbSizeBytes: number;
  readonly sourceFormat: DetectedPlacePhotoFormat;
}

/**
 * Inspects raw magic bytes rather than trusting client-supplied Content-Type.
 * Supports JPEG (FF D8 FF), PNG (89 50 4E 47 0D 0A 1A 0A), and WebP (RIFF....WEBP).
 */
export function detectPlacePhotoFormatByMagicBytes(
  buffer: Uint8Array
): DetectedPlacePhotoFormat | null {
  if (
    buffer.length >= 3 &&
    buffer[0] === 0xff &&
    buffer[1] === 0xd8 &&
    buffer[2] === 0xff
  ) {
    return 'jpeg';
  }
  if (
    buffer.length >= 8 &&
    buffer[0] === 0x89 &&
    buffer[1] === 0x50 &&
    buffer[2] === 0x4e &&
    buffer[3] === 0x47 &&
    buffer[4] === 0x0d &&
    buffer[5] === 0x0a &&
    buffer[6] === 0x1a &&
    buffer[7] === 0x0a
  ) {
    return 'png';
  }
  if (
    buffer.length >= 12 &&
    buffer[0] === 0x52 &&
    buffer[1] === 0x49 &&
    buffer[2] === 0x46 &&
    buffer[3] === 0x46 &&
    buffer[8] === 0x57 &&
    buffer[9] === 0x45 &&
    buffer[10] === 0x42 &&
    buffer[11] === 0x50
  ) {
    return 'webp';
  }
  return null;
}

function looksLikeSvgOrHtml(buffer: Uint8Array): boolean {
  const sampleLen = Math.min(buffer.length, 512);
  const head = Buffer.from(buffer.subarray(0, sampleLen))
    .toString('utf8')
    .replace(/^\uFEFF/, '')
    .trimStart()
    .toLowerCase();
  return (
    head.startsWith('<svg') ||
    head.startsWith('<?xml') ||
    head.startsWith('<!doctype html') ||
    head.startsWith('<html') ||
    head.startsWith('<script')
  );
}

function isPixelLimitError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error ?? '');
  return /pixel limit/i.test(message);
}

/**
 * Validates and re-encodes a user-uploaded place photo into metadata-free WebP
 * (max 1600px) plus a 480px wide WebP thumbnail.
 * Strips 100% of EXIF, GPS, IPTC, and XMP metadata by default.
 */
export async function processPlacePhoto(
  input: Buffer | Uint8Array
): Promise<ProcessedPlacePhoto> {
  const buffer = Buffer.isBuffer(input) ? input : Buffer.from(input);

  if (buffer.length === 0) {
    throw new PlacePhotoValidationError(
      'EMPTY_FILE',
      400,
      'Photo file is empty.'
    );
  }

  if (buffer.length > PLACE_PHOTO_MAX_BYTES) {
    throw new PlacePhotoValidationError(
      'FILE_TOO_LARGE',
      413,
      'Photo exceeds the 5 MB maximum file size.'
    );
  }

  if (looksLikeSvgOrHtml(buffer)) {
    throw new PlacePhotoValidationError(
      'UNSUPPORTED_FORMAT',
      400,
      'SVG and HTML files are not accepted. Upload a JPEG, PNG, or WebP image.'
    );
  }

  const detectedFormat = detectPlacePhotoFormatByMagicBytes(buffer);
  if (!detectedFormat) {
    throw new PlacePhotoValidationError(
      'UNSUPPORTED_FORMAT',
      400,
      'Unsupported image format. Only JPEG, PNG, and WebP images are accepted.'
    );
  }

  let metadata: Metadata;
  try {
    metadata = await sharp(buffer, {
      limitInputPixels: PLACE_PHOTO_MAX_INPUT_PIXELS,
    }).metadata();
  } catch (error) {
    if (isPixelLimitError(error)) {
      throw new PlacePhotoValidationError(
        'DECOMPRESSION_BOMB',
        400,
        'Image pixel count exceeds the maximum allowed limit.'
      );
    }
    throw new PlacePhotoValidationError(
      'INVALID_IMAGE',
      400,
      'Invalid or corrupted image file.'
    );
  }

  const rawFormat = metadata.format;
  if (rawFormat !== 'jpeg' && rawFormat !== 'png' && rawFormat !== 'webp') {
    throw new PlacePhotoValidationError(
      'UNSUPPORTED_FORMAT',
      400,
      'Decoded image format is not supported.'
    );
  }

  const rawWidth = metadata.width ?? 0;
  const rawHeight = metadata.height ?? 0;
  if (
    !Number.isInteger(rawWidth) ||
    !Number.isInteger(rawHeight) ||
    rawWidth <= 0 ||
    rawHeight <= 0
  ) {
    throw new PlacePhotoValidationError(
      'INVALID_IMAGE',
      400,
      'Could not determine image dimensions.'
    );
  }

  if (
    rawWidth < PLACE_PHOTO_MIN_DIMENSION ||
    rawHeight < PLACE_PHOTO_MIN_DIMENSION
  ) {
    throw new PlacePhotoValidationError(
      'DIMENSIONS_TOO_SMALL',
      400,
      `Image dimensions must be at least ${PLACE_PHOTO_MIN_DIMENSION}x${PLACE_PHOTO_MIN_DIMENSION} pixels.`
    );
  }

  if (
    rawWidth > PLACE_PHOTO_MAX_DIMENSION ||
    rawHeight > PLACE_PHOTO_MAX_DIMENSION
  ) {
    throw new PlacePhotoValidationError(
      'DIMENSIONS_TOO_LARGE',
      400,
      `Image dimensions must not exceed ${PLACE_PHOTO_MAX_DIMENSION}x${PLACE_PHOTO_MAX_DIMENSION} pixels.`
    );
  }

  if (rawWidth * rawHeight > PLACE_PHOTO_MAX_INPUT_PIXELS) {
    throw new PlacePhotoValidationError(
      'DECOMPRESSION_BOMB',
      400,
      'Image pixel count exceeds the maximum allowed limit.'
    );
  }

  try {
    // Re-encoding without .keepMetadata()/.withMetadata() strips 100% of EXIF, GPS, IPTC, and XMP.
    const mainResult = await sharp(buffer, {
      limitInputPixels: PLACE_PHOTO_MAX_INPUT_PIXELS,
    })
      .rotate()
      .resize({
        width: PLACE_PHOTO_MAIN_MAX_EDGE,
        height: PLACE_PHOTO_MAIN_MAX_EDGE,
        fit: 'inside',
        withoutEnlargement: true,
      })
      .webp({ quality: PLACE_PHOTO_MAIN_QUALITY })
      .toBuffer({ resolveWithObject: true });

    const thumbResult = await sharp(mainResult.data, {
      limitInputPixels: PLACE_PHOTO_MAX_INPUT_PIXELS,
    })
      .resize({
        width: PLACE_PHOTO_THUMB_WIDTH,
        withoutEnlargement: true,
      })
      .webp({ quality: PLACE_PHOTO_THUMB_QUALITY })
      .toBuffer({ resolveWithObject: true });

    return {
      buffer: mainResult.data,
      thumbBuffer: thumbResult.data,
      width: mainResult.info.width,
      height: mainResult.info.height,
      sizeBytes: mainResult.data.length,
      mimeType: 'image/webp',
      thumbWidth: thumbResult.info.width,
      thumbHeight: thumbResult.info.height,
      thumbSizeBytes: thumbResult.data.length,
      sourceFormat: detectedFormat,
    };
  } catch (error) {
    if (error instanceof PlacePhotoValidationError) {
      throw error;
    }
    if (isPixelLimitError(error)) {
      throw new PlacePhotoValidationError(
        'DECOMPRESSION_BOMB',
        400,
        'Image pixel count exceeds the maximum allowed limit.'
      );
    }
    throw new PlacePhotoValidationError(
      'INVALID_IMAGE',
      400,
      'Failed to decode and process the uploaded image.'
    );
  }
}
