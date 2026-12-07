import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import {
  MAX_IMAGE_DIMENSION,
  TARGET_WIDTHS,
  WEBP_QUALITY,
  assertPlainSafeObject,
  buildDeviceImages,
  computeAspectRatio,
  computeRenditionHash,
  computeRenditionWidths,
  formatRenditionManifest,
  hasControlCharOrNull,
  hasLoneSurrogate,
  isForbiddenObjectKey,
  isMainModule,
  isPositiveSafeInt,
  parseDevicePhotoFilename,
  resolveWithinRoot,
  safeReadOwnProperty,
  truncateSurrogateSafe,
  validateDeviceSlug,
  validateDimensions,
  validateTargetWidths,
  validateWebpQuality,
} from './device-images.mjs';

test('isMainModule matches exact script URL and rejects invalid argv entries', () => {
  const scriptPath = path.resolve('apps/web/scripts/device-images.mjs');
  const scriptUrl = pathToFileURL(scriptPath).href;
  assert.equal(isMainModule(scriptUrl, scriptPath), true);
  assert.equal(isMainModule(scriptUrl, path.resolve('other.mjs')), false);
  assert.equal(isMainModule(scriptUrl, ''), false);
  assert.equal(isMainModule(scriptUrl, 'device\0images.mjs'), false);
  assert.equal(isMainModule(scriptUrl, 'device\ud800.mjs'), false);
  assert.equal(isMainModule(scriptUrl, null), false);
});

test('surrogate, control char, and truncation guards handle edge inputs cleanly', () => {
  assert.equal(hasLoneSurrogate('iphone-16'), false);
  assert.equal(hasLoneSurrogate('phone \ud83d\udcf1'), false);
  assert.equal(hasLoneSurrogate('bad\ud800slug'), true);
  assert.equal(hasLoneSurrogate('bad\udfffslug'), true);

  assert.equal(hasControlCharOrNull('iphone-16.jpg'), false);
  assert.equal(hasControlCharOrNull('iphone\0.jpg'), true);
  assert.equal(hasControlCharOrNull('iphone\x07.jpg'), true);

  const sample = 'ab\ud83d\udcf1cd';
  assert.equal(truncateSurrogateSafe(sample, 3), 'ab...');
  assert.equal(hasLoneSurrogate(truncateSurrogateSafe(sample, 3)), false);
  assert.equal(truncateSurrogateSafe(sample, 4), 'ab\ud83d\udcf1...');
  assert.throws(() => truncateSurrogateSafe('abc', -0), RangeError);
  assert.throws(() => truncateSurrogateSafe('abc', NaN), RangeError);
});

test('parseDevicePhotoFilename and validateDeviceSlug reject traversal, bad chars, and prototype keys', () => {
  assert.equal(parseDevicePhotoFilename('apple-iphone-16-128gb.jpg'), 'apple-iphone-16-128gb');
  assert.equal(parseDevicePhotoFilename('sized'), null);
  assert.equal(parseDevicePhotoFilename('readme.txt'), null);
  assert.equal(parseDevicePhotoFilename('UPPER.jpg'), null);

  for (const bad of [
    '../escape.jpg',
    'sub/iphone.jpg',
    'sub\\iphone.jpg',
    'iphone\0.jpg',
    'iphone\x1f.jpg',
    'iphone\ud800.jpg',
    '',
    null,
    123,
  ]) {
    assert.throws(() => parseDevicePhotoFilename(bad));
  }

  for (const forbidden of ['constructor.jpg', 'prototype.jpg']) {
    assert.throws(() => parseDevicePhotoFilename(forbidden), /forbidden prototype key/);
  }
  for (const key of ['__proto__', 'constructor', 'prototype']) {
    assert.equal(isForbiddenObjectKey(key), true);
    assert.throws(() => validateDeviceSlug(key));
  }
});

test('numeric bounds reject -0, zero, negatives, NaN, Infinity, floats, and unsafe integers', () => {
  assert.equal(isPositiveSafeInt(800), true);
  for (const bad of [-0, 0, -1, NaN, Infinity, -Infinity, 12.5, Number.MAX_SAFE_INTEGER + 1]) {
    assert.equal(isPositiveSafeInt(bad), false);
    assert.throws(() => validateDimensions({ width: bad, height: 800 }), RangeError);
    assert.throws(() => validateDimensions({ width: 800, height: bad }), RangeError);
    assert.throws(() => validateWebpQuality(bad), RangeError);
    assert.throws(() => validateTargetWidths([bad]), RangeError);
  }
  assert.throws(() => validateDimensions({ width: MAX_IMAGE_DIMENSION + 1, height: 800 }), RangeError);
  assert.throws(() => validateWebpQuality(101), RangeError);
  assert.equal(validateWebpQuality(WEBP_QUALITY), 78);
});

test('revoked proxies and throwing getters are caught cleanly', () => {
  const { proxy, revoke } = Proxy.revocable({ width: 800, height: 800 }, {});
  revoke();
  assert.throws(() => validateDimensions(proxy), /Failed reading image metadata/);
  assert.throws(() => assertPlainSafeObject(proxy, 'options'), /not inspectable/);
  assert.throws(() => safeReadOwnProperty(proxy, 'webRoot', 'options'), /Failed reading/);

  const throwingMeta = {};
  Object.defineProperty(throwingMeta, 'width', {
    get() {
      throw new Error('meta getter boom');
    },
  });
  assert.throws(() => validateDimensions(throwingMeta), /Failed reading image metadata: meta getter boom/);

  const polluted = JSON.parse('{"__proto__": {"polluted": true}}');
  assert.throws(() => assertPlainSafeObject(polluted, 'options'), /forbidden prototype key/);
});

test('computeAspectRatio, computeRenditionWidths, computeRenditionHash, and formatRenditionManifest preserve exact output', () => {
  assert.equal(computeAspectRatio(800, 800), 1);
  assert.equal(computeAspectRatio(600, 400), 1.5);
  assert.deepEqual(computeRenditionWidths(800, TARGET_WIDTHS), [200, 400, 600, 800]);
  assert.deepEqual(computeRenditionWidths(160, TARGET_WIDTHS), [160]);
  assert.deepEqual(computeRenditionWidths(1000, TARGET_WIDTHS), [200, 400, 600, 800]);

  const buf = Buffer.from('sample-jpeg-bytes');
  const hash = computeRenditionHash(buf, [160], WEBP_QUALITY);
  assert.match(hash, /^[0-9a-f]{10}$/);
  assert.throws(() => computeRenditionHash('not-a-buffer', [160]), TypeError);

  const manifest = formatRenditionManifest([['sample-phone', hash, [160], 1]]);
  assert.match(manifest, /export const DEVICE_IMAGE_RENDITIONS/);
  assert.match(
    manifest,
    new RegExp(`'sample-phone': \\{ hash: '${hash}', widths: \\[160\\], aspect: 1 \\},`)
  );

  assert.throws(
    () => formatRenditionManifest([['sample-phone', hash, [160], 1], ['sample-phone', hash, [160], 1]]),
    /Duplicate device slug/
  );
  assert.throws(
    () => formatRenditionManifest([['constructor', hash, [160], 1]]),
    /forbidden prototype key/
  );
  assert.throws(
    () => formatRenditionManifest([['sample-phone', 'badhash', [160], 1]]),
    /Invalid rendition hash/
  );
  assert.throws(
    () => formatRenditionManifest([['sample-phone', hash, [160], -0]]),
    RangeError
  );
});

test('resolveWithinRoot blocks path traversal and absolute escapes', () => {
  const root = path.resolve('/tmp/web-root');
  assert.equal(resolveWithinRoot(root, 'a.jpg'), path.join(root, 'a.jpg'));
  assert.throws(() => resolveWithinRoot(root, '../a.jpg'));
  assert.throws(() => resolveWithinRoot(root, '/etc/passwd'));
  assert.throws(() => resolveWithinRoot(root, 'a\0.jpg'));
  assert.throws(() => resolveWithinRoot(root, 'a\ud800.jpg'));
});

test('buildDeviceImages runs cleanly in an isolated temp workspace with mocked sharp', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'device-images-test-'));
  try {
    const sourceDir = path.join(tmpRoot, 'public', 'img', 'devices');
    const outDir = path.join(sourceDir, 'sized');
    const manifestFile = path.join(tmpRoot, 'src', 'lib', 'device-image-renditions.ts');
    fs.mkdirSync(sourceDir, { recursive: true });
    fs.mkdirSync(path.dirname(manifestFile), { recursive: true });
    fs.writeFileSync(path.join(sourceDir, 'test-phone.jpg'), Buffer.from('fake-jpeg'));
    fs.writeFileSync(path.join(sourceDir, 'notes.txt'), 'ignored');

    const writtenWebp = [];
    const mockSharp = () => ({
      metadata: async () => ({ width: 400, height: 200 }),
      resize: ({ width }) => ({
        webp: () => ({
          toFile: async (dest) => {
            writtenWebp.push({ width, dest });
            fs.writeFileSync(dest, Buffer.from(`webp-${width}`));
          },
        }),
      }),
    });

    const warnings = [];
    const result = await buildDeviceImages({
      webRoot: tmpRoot,
      sourceDir,
      outDir,
      manifestFile,
      sharpImpl: mockSharp,
      prettierFormat: async (text) => text,
      prettierResolveConfig: async () => null,
      logger: { warn: (msg) => warnings.push(msg) },
    });

    assert.equal(result.entries.length, 1);
    assert.deepEqual(result.entries[0][2], [200, 400]);
    assert.equal(result.entries[0][3], 2);
    assert.equal(writtenWebp.length, 2);
    assert.equal(fs.existsSync(manifestFile), true);
    assert.equal(warnings[0], '1 photos, 2 renditions');

    await assert.rejects(
      () => buildDeviceImages({ webRoot: tmpRoot, sourceDir: path.join(tmpRoot, '..', 'escape') }),
      /strictly inside webRoot/
    );
    await assert.rejects(
      () => buildDeviceImages({ webRoot: tmpRoot, sourceDir, outDir: sourceDir }),
      /strictly inside sourceDir/
    );
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});
