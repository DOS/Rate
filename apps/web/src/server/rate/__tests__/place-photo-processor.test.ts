import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import sharp from 'sharp';
import {
  PLACE_PHOTO_MAIN_MAX_EDGE,
  PLACE_PHOTO_MAX_BYTES,
  PLACE_PHOTO_THUMB_WIDTH,
  PlacePhotoValidationError,
  detectPlacePhotoFormatByMagicBytes,
  processPlacePhoto,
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
      background: { r: 220, g: 50, b: 47 },
    },
  });
  if (format === 'jpeg') return base.jpeg({ quality: 85 }).toBuffer();
  if (format === 'png') return base.png().toBuffer();
  return base.webp({ quality: 85 }).toBuffer();
}

describe('place-photo-processor (DOS/Rate#3576)', () => {
  it('re-encodes valid JPEG, PNG, and WebP images to WebP and generates 480px thumbnails', async () => {
    for (const format of ['jpeg', 'png', 'webp'] as const) {
      const input = await createSolidImage(2000, 1000, format);
      assert.equal(detectPlacePhotoFormatByMagicBytes(input), format);

      const processed = await processPlacePhoto(input);
      assert.equal(processed.sourceFormat, format);
      assert.equal(processed.mimeType, 'image/webp');
      assert.equal(
        detectPlacePhotoFormatByMagicBytes(processed.buffer),
        'webp'
      );
      assert.equal(
        detectPlacePhotoFormatByMagicBytes(processed.thumbBuffer),
        'webp'
      );
      assert.equal(processed.width, PLACE_PHOTO_MAIN_MAX_EDGE);
      assert.equal(processed.height, 800);
      assert.equal(processed.thumbWidth, PLACE_PHOTO_THUMB_WIDTH);
      assert.equal(processed.thumbHeight, 240);
      assert.equal(processed.sizeBytes, processed.buffer.length);
      assert.equal(processed.thumbSizeBytes, processed.thumbBuffer.length);
    }
  });

  it('strips 100% of EXIF and GPS metadata from a real GPS-tagged JPEG fixture', async () => {
    const gpsTaggedJpeg = await sharp({
      create: {
        width: 800,
        height: 600,
        channels: 3,
        background: { r: 30, g: 120, b: 200 },
      },
    })
      .jpeg({ quality: 90 })
      .withExif({
        IFD0: {
          Make: 'TestCamVendor',
          Model: 'GPS-Fixture-9000',
          Software: 'SensitiveLocationApp',
        },
        IFD3: {
          GPSLatitudeRef: 'N',
          GPSLatitude: '10/1 46/1 37/1',
          GPSLongitudeRef: 'E',
          GPSLongitude: '106/1 42/1 3/1',
        },
      })
      .toBuffer();

    // Confirm the input fixture actually carries EXIF + GPS metadata before processing.
    const inputMeta = await sharp(gpsTaggedJpeg).metadata();
    assert.ok(inputMeta.exif, 'Input fixture must contain an EXIF segment');
    assert.ok(
      gpsTaggedJpeg.includes(Buffer.from('TestCamVendor')),
      'Input fixture must contain camera Make string'
    );

    const processed = await processPlacePhoto(gpsTaggedJpeg);

    const outMeta = await sharp(processed.buffer).metadata();
    const thumbMeta = await sharp(processed.thumbBuffer).metadata();
    assert.equal(
      outMeta.exif,
      undefined,
      'Processed main WebP must have zero EXIF metadata'
    );
    assert.equal(
      outMeta.xmp,
      undefined,
      'Processed main WebP must have zero XMP metadata'
    );
    assert.equal(
      outMeta.iptc,
      undefined,
      'Processed main WebP must have zero IPTC metadata'
    );
    assert.equal(
      thumbMeta.exif,
      undefined,
      'Processed thumbnail WebP must have zero EXIF metadata'
    );

    for (const marker of [
      'TestCamVendor',
      'GPS-Fixture-9000',
      'SensitiveLocationApp',
      'Exif',
    ]) {
      assert.equal(
        processed.buffer.includes(Buffer.from(marker)),
        false,
        `Processed main buffer must not contain "${marker}"`
      );
      assert.equal(
        processed.thumbBuffer.includes(Buffer.from(marker)),
        false,
        `Processed thumbnail buffer must not contain "${marker}"`
      );
    }
  });

  it('rejects empty buffers, SVG, HTML, and spoofed non-image bytes', async () => {
    await assert.rejects(
      () => processPlacePhoto(Buffer.alloc(0)),
      (err: unknown) =>
        err instanceof PlacePhotoValidationError && err.code === 'EMPTY_FILE'
    );

    const svgPayload = Buffer.from(
      '<svg xmlns="http://www.w3.org/2000/svg" width="400" height="400"><script>alert(1)</script></svg>'
    );
    await assert.rejects(
      () => processPlacePhoto(svgPayload),
      (err: unknown) =>
        err instanceof PlacePhotoValidationError &&
        err.code === 'UNSUPPORTED_FORMAT'
    );

    const xmlPayload = Buffer.from('<?xml version="1.0"?><svg></svg>');
    await assert.rejects(
      () => processPlacePhoto(xmlPayload),
      (err: unknown) =>
        err instanceof PlacePhotoValidationError &&
        err.code === 'UNSUPPORTED_FORMAT'
    );

    const fakeMimeText = Buffer.from('not really a jpeg image payload');
    await assert.rejects(
      () => processPlacePhoto(fakeMimeText),
      (err: unknown) =>
        err instanceof PlacePhotoValidationError &&
        err.code === 'UNSUPPORTED_FORMAT'
    );
  });

  it('rejects files larger than 5 MB with HTTP 413 status', async () => {
    const oversize = Buffer.alloc(PLACE_PHOTO_MAX_BYTES + 1, 0);
    oversize[0] = 0xff;
    oversize[1] = 0xd8;
    oversize[2] = 0xff;

    await assert.rejects(
      () => processPlacePhoto(oversize),
      (err: unknown) =>
        err instanceof PlacePhotoValidationError &&
        err.code === 'FILE_TOO_LARGE' &&
        err.status === 413
    );
  });

  it('rejects images smaller than 64x64 pixels', async () => {
    const tiny = await createSolidImage(48, 48, 'png');
    await assert.rejects(
      () => processPlacePhoto(tiny),
      (err: unknown) =>
        err instanceof PlacePhotoValidationError &&
        err.code === 'DIMENSIONS_TOO_SMALL'
    );
  });

  it('rejects decompression-bomb images exceeding the 25M pixel limit', async () => {
    // 6000 x 5000 = 30,000,000 pixels > 25,000,000 limit, compresses to a few KB as solid PNG.
    const bombPng = await sharp({
      create: {
        width: 6000,
        height: 5000,
        channels: 3,
        background: { r: 0, g: 0, b: 0 },
      },
      limitInputPixels: false,
    })
      .png({ compressionLevel: 9 })
      .toBuffer();

    assert.ok(
      bombPng.length < PLACE_PHOTO_MAX_BYTES,
      'Decompression bomb fixture should be under 5 MB compressed'
    );

    await assert.rejects(
      () => processPlacePhoto(bombPng),
      (err: unknown) =>
        err instanceof PlacePhotoValidationError &&
        err.code === 'DECOMPRESSION_BOMB'
    );
  });
});
