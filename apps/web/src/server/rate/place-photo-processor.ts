import sharp, { type Metadata, type SharpOptions } from 'sharp';

export const PLACE_PHOTO_MAX_BYTES = 5_242_880; // 5 MB
export const PLACE_PHOTO_MIN_DIMENSION = 64;
export const PLACE_PHOTO_MAX_DIMENSION = 10_000;
export const PLACE_PHOTO_MAX_INPUT_PIXELS = 25_000_000;
export const PLACE_PHOTO_MAIN_MAX_EDGE = 1600;
export const PLACE_PHOTO_THUMB_WIDTH = 480;
export const PLACE_PHOTO_MAIN_QUALITY = 82;
export const PLACE_PHOTO_THUMB_QUALITY = 78;
export const PLACE_PHOTO_TIMEOUT_SECONDS = 10;

const MAX_MARKUP_SNIFF_BYTES = 4096;
const MAX_ERROR_MESSAGE_INSPECT_LENGTH = 4096;

const SHARP_INPUT_OPTIONS: Readonly<SharpOptions> = Object.freeze({
  limitInputPixels: PLACE_PHOTO_MAX_INPUT_PIXELS,
  failOn: 'error',
  sequentialRead: true,
  pages: 1,
});

const TYPED_ARRAY_PROTOTYPE = Object.getPrototypeOf(
  Uint8Array.prototype
) as object;

const TYPED_ARRAY_BYTE_LENGTH_GETTER = Object.getOwnPropertyDescriptor(
  TYPED_ARRAY_PROTOTYPE,
  'byteLength'
)?.get;

const TYPED_ARRAY_BYTE_OFFSET_GETTER = Object.getOwnPropertyDescriptor(
  TYPED_ARRAY_PROTOTYPE,
  'byteOffset'
)?.get;

const TYPED_ARRAY_BUFFER_GETTER = Object.getOwnPropertyDescriptor(
  TYPED_ARRAY_PROTOTYPE,
  'buffer'
)?.get;

const ARRAY_BUFFER_DETACHED_GETTER = Object.getOwnPropertyDescriptor(
  ArrayBuffer.prototype,
  'detached'
)?.get;

export type DetectedPlacePhotoFormat = 'jpeg' | 'png' | 'webp';

export type PlacePhotoSharpFactory = typeof sharp;

export interface ProcessPlacePhotoDeps {
  readonly sharp?: PlacePhotoSharpFactory;
}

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

interface InspectedUint8Array {
  readonly byteLength: number;
  readonly byteOffset: number;
  readonly backingBuffer: ArrayBufferLike;
}

function inspectUint8Array(input: unknown): InspectedUint8Array | null {
  try {
    if (!(input instanceof Uint8Array)) {
      return null;
    }

    const reportedByteLength = input.byteLength;
    const reportedLength = input.length;
    const reportedByteOffset = input.byteOffset;
    const reportedBuffer = input.buffer;

    const intrinsicByteLength = TYPED_ARRAY_BYTE_LENGTH_GETTER
      ? (TYPED_ARRAY_BYTE_LENGTH_GETTER.call(input) as unknown)
      : reportedByteLength;
    const intrinsicByteOffset = TYPED_ARRAY_BYTE_OFFSET_GETTER
      ? (TYPED_ARRAY_BYTE_OFFSET_GETTER.call(input) as unknown)
      : reportedByteOffset;
    const backingBuffer = TYPED_ARRAY_BUFFER_GETTER
      ? (TYPED_ARRAY_BUFFER_GETTER.call(input) as unknown)
      : reportedBuffer;

    if (
      typeof reportedByteLength !== 'number' ||
      typeof reportedLength !== 'number' ||
      typeof reportedByteOffset !== 'number' ||
      typeof intrinsicByteLength !== 'number' ||
      typeof intrinsicByteOffset !== 'number' ||
      !Number.isSafeInteger(intrinsicByteLength) ||
      !Number.isSafeInteger(intrinsicByteOffset) ||
      intrinsicByteLength < 0 ||
      intrinsicByteOffset < 0 ||
      reportedByteLength !== intrinsicByteLength ||
      reportedLength !== intrinsicByteLength ||
      reportedByteOffset !== intrinsicByteOffset ||
      reportedBuffer !== backingBuffer
    ) {
      return null;
    }

    if (backingBuffer instanceof ArrayBuffer) {
      if (
        ARRAY_BUFFER_DETACHED_GETTER &&
        ARRAY_BUFFER_DETACHED_GETTER.call(backingBuffer) === true
      ) {
        return null;
      }
    } else if (
      typeof SharedArrayBuffer === 'undefined' ||
      !(backingBuffer instanceof SharedArrayBuffer)
    ) {
      return null;
    }

    return {
      byteLength: intrinsicByteLength,
      byteOffset: intrinsicByteOffset,
      backingBuffer,
    };
  } catch {
    return null;
  }
}

/**
 * Inspects raw magic bytes rather than trusting client-supplied Content-Type.
 * Supports JPEG (FF D8 FF), PNG (89 50 4E 47 0D 0A 1A 0A), and WebP
 * (RIFF....WEBP followed by VP8 , VP8L, or VP8X sub-chunk FourCC).
 */
export function detectPlacePhotoFormatByMagicBytes(
  buffer: Uint8Array
): DetectedPlacePhotoFormat | null {
  const inspected = inspectUint8Array(buffer);
  if (!inspected || inspected.byteLength < 3) {
    return null;
  }

  let view: Uint8Array;
  try {
    const headerLength = Math.min(inspected.byteLength, 16);
    view = new Uint8Array(
      inspected.backingBuffer,
      inspected.byteOffset,
      headerLength
    );
  } catch {
    return null;
  }

  if (
    view.length >= 3 &&
    view[0] === 0xff &&
    view[1] === 0xd8 &&
    view[2] === 0xff
  ) {
    return 'jpeg';
  }
  if (
    view.length >= 8 &&
    view[0] === 0x89 &&
    view[1] === 0x50 &&
    view[2] === 0x4e &&
    view[3] === 0x47 &&
    view[4] === 0x0d &&
    view[5] === 0x0a &&
    view[6] === 0x1a &&
    view[7] === 0x0a
  ) {
    return 'png';
  }
  if (
    view.length >= 16 &&
    view[0] === 0x52 &&
    view[1] === 0x49 &&
    view[2] === 0x46 &&
    view[3] === 0x46 &&
    view[8] === 0x57 &&
    view[9] === 0x45 &&
    view[10] === 0x42 &&
    view[11] === 0x50 &&
    view[12] === 0x56 &&
    view[13] === 0x50 &&
    view[14] === 0x38 &&
    (view[15] === 0x20 || view[15] === 0x4c || view[15] === 0x58)
  ) {
    return 'webp';
  }
  return null;
}

function stripLeadingMarkupNoise(input: string): string {
  let idx = 0;
  while (idx < input.length) {
    const code = input.charCodeAt(idx);
    if (
      code <= 0x20 ||
      code === 0x7f ||
      code === 0xfeff ||
      (code >= 0x80 && code <= 0x9f) ||
      /\s/.test(input[idx]!)
    ) {
      idx += 1;
      continue;
    }
    break;
  }
  return idx === 0 ? input : input.slice(idx);
}

function looksLikeSvgOrHtml(buffer: Buffer): boolean {
  const sampleLen = Math.min(buffer.length, MAX_MARKUP_SNIFF_BYTES);
  const stripped = stripLeadingMarkupNoise(
    buffer.subarray(0, sampleLen).toString('utf8')
  );
  if (stripped.length === 0) {
    return false;
  }
  if (stripped.startsWith('<!--')) {
    return true;
  }

  const normalized = stripped.toLowerCase();
  if (normalized.startsWith('<!doctype')) {
    const afterDoctype = stripLeadingMarkupNoise(normalized.slice(9));
    if (afterDoctype.startsWith('html') || afterDoctype.startsWith('svg')) {
      return true;
    }
  }

  return (
    normalized.startsWith('<svg') ||
    normalized.startsWith('<?xml') ||
    normalized.startsWith('<html') ||
    normalized.startsWith('<head') ||
    normalized.startsWith('<body') ||
    normalized.startsWith('<script')
  );
}

function isPlacePhotoValidationError(
  error: unknown
): error is PlacePhotoValidationError {
  try {
    return error instanceof PlacePhotoValidationError;
  } catch {
    return false;
  }
}

function safeExtractErrorMessage(error: unknown): string {
  if (typeof error === 'string') {
    return error.slice(0, MAX_ERROR_MESSAGE_INSPECT_LENGTH);
  }
  if (error === null || error === undefined) {
    return '';
  }
  if (typeof error === 'object') {
    try {
      const maybeMessage = (error as { message?: unknown }).message;
      if (typeof maybeMessage === 'string') {
        return maybeMessage.slice(0, MAX_ERROR_MESSAGE_INSPECT_LENGTH);
      }
    } catch {
      return '';
    }
  }
  try {
    return String(error).slice(0, MAX_ERROR_MESSAGE_INSPECT_LENGTH);
  } catch {
    return '';
  }
}

function isPixelLimitError(error: unknown): boolean {
  return /pixel limit/i.test(safeExtractErrorMessage(error));
}

function resolveSharpFactory(
  deps?: ProcessPlacePhotoDeps
): PlacePhotoSharpFactory {
  if (!deps || typeof deps !== 'object') {
    return sharp;
  }
  try {
    if (Object.prototype.hasOwnProperty.call(deps, 'sharp')) {
      const candidate = deps.sharp;
      if (typeof candidate === 'function') {
        return candidate;
      }
    }
  } catch {
    return sharp;
  }
  return sharp;
}

function validateEncodedOutput(
  result: unknown,
  bounds: {
    readonly maxWidth: number;
    readonly maxHeight: number;
    readonly label: 'main' | 'thumbnail';
  }
): { readonly data: Buffer; readonly width: number; readonly height: number } {
  if (!result || typeof result !== 'object') {
    throw new PlacePhotoValidationError(
      'INVALID_IMAGE',
      400,
      `Failed to encode ${bounds.label} WebP image.`
    );
  }

  let rawData: unknown;
  let rawInfo: unknown;
  try {
    rawData = (result as { data?: unknown }).data;
    rawInfo = (result as { info?: unknown }).info;
  } catch {
    throw new PlacePhotoValidationError(
      'INVALID_IMAGE',
      400,
      `Failed to read encoded ${bounds.label} WebP output.`
    );
  }

  const inspected = inspectUint8Array(rawData);
  if (!inspected) {
    throw new PlacePhotoValidationError(
      'INVALID_IMAGE',
      400,
      `Encoded ${bounds.label} WebP output is not a valid binary buffer.`
    );
  }

  if (inspected.byteLength === 0) {
    throw new PlacePhotoValidationError(
      'INVALID_IMAGE',
      400,
      `Encoded ${bounds.label} WebP output is empty.`
    );
  }

  if (inspected.byteLength > PLACE_PHOTO_MAX_BYTES) {
    throw new PlacePhotoValidationError(
      'FILE_TOO_LARGE',
      413,
      `Encoded ${bounds.label} WebP output exceeds the 5 MB maximum file size.`
    );
  }

  let outputBuffer: Buffer;
  try {
    outputBuffer = Buffer.isBuffer(rawData)
      ? rawData
      : Buffer.from(
          inspected.backingBuffer,
          inspected.byteOffset,
          inspected.byteLength
        );
  } catch {
    throw new PlacePhotoValidationError(
      'INVALID_IMAGE',
      400,
      `Encoded ${bounds.label} WebP output could not be normalized.`
    );
  }

  if (detectPlacePhotoFormatByMagicBytes(outputBuffer) !== 'webp') {
    throw new PlacePhotoValidationError(
      'INVALID_IMAGE',
      400,
      `Encoded ${bounds.label} output is not a valid WebP image.`
    );
  }

  if (!rawInfo || typeof rawInfo !== 'object') {
    throw new PlacePhotoValidationError(
      'INVALID_IMAGE',
      400,
      `Encoded ${bounds.label} WebP metadata is missing.`
    );
  }

  let width: unknown;
  let height: unknown;
  let format: unknown;
  try {
    width = (rawInfo as { width?: unknown }).width;
    height = (rawInfo as { height?: unknown }).height;
    format = (rawInfo as { format?: unknown }).format;
  } catch {
    throw new PlacePhotoValidationError(
      'INVALID_IMAGE',
      400,
      `Encoded ${bounds.label} WebP metadata could not be read.`
    );
  }

  if (format !== undefined && format !== 'webp') {
    throw new PlacePhotoValidationError(
      'INVALID_IMAGE',
      400,
      `Encoded ${bounds.label} output format is not WebP.`
    );
  }

  if (
    typeof width !== 'number' ||
    typeof height !== 'number' ||
    !Number.isSafeInteger(width) ||
    !Number.isSafeInteger(height) ||
    width <= 0 ||
    height <= 0 ||
    width > bounds.maxWidth ||
    height > bounds.maxHeight
  ) {
    throw new PlacePhotoValidationError(
      'INVALID_IMAGE',
      400,
      `Encoded ${bounds.label} WebP dimensions are out of bounds.`
    );
  }

  return { data: outputBuffer, width, height };
}

/**
 * Validates and re-encodes a user-uploaded place photo into metadata-free WebP
 * (max 1600px) plus a 480px wide WebP thumbnail.
 * Strips 100% of EXIF, GPS, IPTC, and XMP metadata by default.
 */
export async function processPlacePhoto(
  input: Buffer | Uint8Array,
  deps?: ProcessPlacePhotoDeps
): Promise<ProcessedPlacePhoto> {
  const inspected = inspectUint8Array(input);
  if (!inspected) {
    throw new PlacePhotoValidationError(
      'INVALID_IMAGE',
      400,
      'Photo input must be a valid binary buffer.'
    );
  }

  if (inspected.byteLength === 0) {
    throw new PlacePhotoValidationError(
      'EMPTY_FILE',
      400,
      'Photo file is empty.'
    );
  }

  if (inspected.byteLength > PLACE_PHOTO_MAX_BYTES) {
    throw new PlacePhotoValidationError(
      'FILE_TOO_LARGE',
      413,
      'Photo exceeds the 5 MB maximum file size.'
    );
  }

  let buffer: Buffer;
  try {
    const sourceView = new Uint8Array(
      inspected.backingBuffer,
      inspected.byteOffset,
      inspected.byteLength
    );
    buffer = Buffer.allocUnsafe(inspected.byteLength);
    buffer.set(sourceView);
  } catch {
    throw new PlacePhotoValidationError(
      'INVALID_IMAGE',
      400,
      'Photo input must be a readable binary buffer.'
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

  const sharpFactory = resolveSharpFactory(deps);

  let metadata: Metadata;
  try {
    metadata = await sharpFactory(buffer, SHARP_INPUT_OPTIONS)
      .timeout({ seconds: PLACE_PHOTO_TIMEOUT_SECONDS })
      .metadata();
  } catch (error) {
    if (isPlacePhotoValidationError(error)) {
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
      'Invalid or corrupted image file.'
    );
  }

  if (!metadata || typeof metadata !== 'object') {
    throw new PlacePhotoValidationError(
      'INVALID_IMAGE',
      400,
      'Invalid or corrupted image metadata.'
    );
  }

  let rawFormat: unknown;
  let rawWidth: unknown;
  let rawHeight: unknown;
  let rawPages: unknown;
  let rawPageHeight: unknown;
  try {
    rawFormat = metadata.format;
    rawWidth = metadata.width;
    rawHeight = metadata.height;
    rawPages = metadata.pages;
    rawPageHeight = metadata.pageHeight;
  } catch {
    throw new PlacePhotoValidationError(
      'INVALID_IMAGE',
      400,
      'Could not read image metadata.'
    );
  }

  if (rawFormat !== 'jpeg' && rawFormat !== 'png' && rawFormat !== 'webp') {
    throw new PlacePhotoValidationError(
      'UNSUPPORTED_FORMAT',
      400,
      'Decoded image format is not supported.'
    );
  }

  if (rawFormat !== detectedFormat) {
    throw new PlacePhotoValidationError(
      'UNSUPPORTED_FORMAT',
      400,
      'Decoded image format does not match file header.'
    );
  }

  if (
    typeof rawWidth !== 'number' ||
    typeof rawHeight !== 'number' ||
    !Number.isSafeInteger(rawWidth) ||
    !Number.isSafeInteger(rawHeight) ||
    rawWidth <= 0 ||
    rawHeight <= 0
  ) {
    throw new PlacePhotoValidationError(
      'INVALID_IMAGE',
      400,
      'Could not determine image dimensions.'
    );
  }

  if (rawPages !== undefined) {
    if (
      typeof rawPages !== 'number' ||
      !Number.isSafeInteger(rawPages) ||
      rawPages < 1
    ) {
      throw new PlacePhotoValidationError(
        'INVALID_IMAGE',
        400,
        'Could not determine image frame count.'
      );
    }
    if (rawPages > 1) {
      let frameHeight = rawHeight;
      if (rawPageHeight !== undefined) {
        if (
          typeof rawPageHeight !== 'number' ||
          !Number.isSafeInteger(rawPageHeight) ||
          rawPageHeight <= 0
        ) {
          throw new PlacePhotoValidationError(
            'INVALID_IMAGE',
            400,
            'Could not determine animated image frame dimensions.'
          );
        }
        frameHeight = rawPageHeight;
      }
      const totalFramePixels = rawWidth * frameHeight * rawPages;
      if (
        !Number.isFinite(totalFramePixels) ||
        totalFramePixels > PLACE_PHOTO_MAX_INPUT_PIXELS
      ) {
        throw new PlacePhotoValidationError(
          'DECOMPRESSION_BOMB',
          400,
          'Image pixel count exceeds the maximum allowed limit.'
        );
      }
      throw new PlacePhotoValidationError(
        'UNSUPPORTED_FORMAT',
        400,
        'Animated or multi-page images are not supported. Upload a static JPEG, PNG, or WebP image.'
      );
    }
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
    const mainResult = await sharpFactory(buffer, SHARP_INPUT_OPTIONS)
      .timeout({ seconds: PLACE_PHOTO_TIMEOUT_SECONDS })
      .rotate()
      .resize({
        width: PLACE_PHOTO_MAIN_MAX_EDGE,
        height: PLACE_PHOTO_MAIN_MAX_EDGE,
        fit: 'inside',
        withoutEnlargement: true,
      })
      .webp({ quality: PLACE_PHOTO_MAIN_QUALITY })
      .toBuffer({ resolveWithObject: true });

    const mainValidated = validateEncodedOutput(mainResult, {
      maxWidth: PLACE_PHOTO_MAIN_MAX_EDGE,
      maxHeight: PLACE_PHOTO_MAIN_MAX_EDGE,
      label: 'main',
    });

    const thumbResult = await sharpFactory(
      mainValidated.data,
      SHARP_INPUT_OPTIONS
    )
      .timeout({ seconds: PLACE_PHOTO_TIMEOUT_SECONDS })
      .resize({
        width: PLACE_PHOTO_THUMB_WIDTH,
        withoutEnlargement: true,
      })
      .webp({ quality: PLACE_PHOTO_THUMB_QUALITY })
      .toBuffer({ resolveWithObject: true });

    const thumbValidated = validateEncodedOutput(thumbResult, {
      maxWidth: Math.min(PLACE_PHOTO_THUMB_WIDTH, mainValidated.width),
      maxHeight: Math.min(PLACE_PHOTO_MAIN_MAX_EDGE, mainValidated.height),
      label: 'thumbnail',
    });

    return {
      buffer: mainValidated.data,
      thumbBuffer: thumbValidated.data,
      width: mainValidated.width,
      height: mainValidated.height,
      sizeBytes: mainValidated.data.length,
      mimeType: 'image/webp',
      thumbWidth: thumbValidated.width,
      thumbHeight: thumbValidated.height,
      thumbSizeBytes: thumbValidated.data.length,
      sourceFormat: detectedFormat,
    };
  } catch (error) {
    if (isPlacePhotoValidationError(error)) {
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
