// Builds the WebP renditions of the device photos in public/img/devices
// (DOS/Rate#1332). The photos are 800x800 JPEGs shown at 44-175 px; the site
// serves them as they are (images.unoptimized), so the small sizes are made
// here once and committed, with no image optimization at request time.
//
// Each rendition's file name carries a hash of its source photo, so the files
// can be cached as immutable. Run after adding or replacing a photo:
//   node apps/web/scripts/device-images.mjs
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { format, resolveConfig } from 'prettier';
import sharp from 'sharp';

export const DEFAULT_WEB_ROOT = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  '..'
);
export const DEFAULT_SOURCE_DIR = path.join(
  DEFAULT_WEB_ROOT,
  'public/img/devices'
);
export const DEFAULT_OUT_DIR = path.join(DEFAULT_SOURCE_DIR, 'sized');
export const DEFAULT_MANIFEST_FILE = path.join(
  DEFAULT_WEB_ROOT,
  'src/lib/device-image-renditions.ts'
);

// Target widths. A photo smaller than a target gets no rendition at that width
// (an upscaled or same-size copy would be listed under a width it does not
// have, and the browser would shrink it); its own width is used instead.
// 800 serves a 350 px hero on a 2x screen (DOS/Rate#1413).
export const TARGET_WIDTHS = Object.freeze([200, 400, 600, 800]);
export const WEBP_QUALITY = 78;
export const MAX_IMAGE_DIMENSION = 65535;

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const SLUG_RE = /^[a-z0-9-]+$/;
const PHOTO_FILENAME_RE = /^([a-z0-9-]+)\.jpg$/;
const HASH_RE = /^[0-9a-f]{10}$/;
// eslint-disable-next-line no-control-regex
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;

export function hasLoneSurrogate(value) {
  if (typeof value !== 'string') return false;
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < value.length ? value.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        i += 1;
      } else {
        return true;
      }
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

export function hasControlCharOrNull(value) {
  return typeof value === 'string' && CONTROL_CHAR_RE.test(value);
}

export function isPositiveSafeInt(value) {
  return (
    typeof value === 'number' &&
    !Object.is(value, -0) &&
    Number.isSafeInteger(value) &&
    value > 0
  );
}

export function truncateSurrogateSafe(value, maxCodeUnits = 200) {
  if (!isPositiveSafeInt(maxCodeUnits)) {
    throw new RangeError('maxCodeUnits must be a positive safe integer');
  }
  const text = typeof value === 'string' ? value : String(value);
  if (text.length <= maxCodeUnits) {
    return text;
  }
  let end = maxCodeUnits;
  const lastCode = text.charCodeAt(end - 1);
  if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
    end -= 1;
  }
  return `${text.slice(0, end)}...`;
}

export function isForbiddenObjectKey(key) {
  return typeof key === 'string' && FORBIDDEN_KEYS.has(key);
}

export function assertPlainSafeObject(obj, label = 'object') {
  if (obj === null || typeof obj !== 'object') {
    throw new TypeError(`${label} must be a non-null plain object`);
  }
  let isArr;
  let keys;
  try {
    isArr = Array.isArray(obj);
    if (!isArr) {
      keys = Object.getOwnPropertyNames(obj);
    }
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new Error(
      `${label} is not inspectable: ${truncateSurrogateSafe(detail, 120)}`
    );
  }
  if (isArr) {
    throw new TypeError(`${label} must be a non-null plain object`);
  }
  for (const key of keys) {
    if (isForbiddenObjectKey(key)) {
      throw new Error(`${label} contains forbidden prototype key: ${key}`);
    }
  }
  return keys;
}

export function safeReadOwnProperty(obj, key, label = 'options') {
  if (obj === null || typeof obj !== 'object') {
    throw new TypeError(`${label} must be a non-null object`);
  }
  if (isForbiddenObjectKey(key)) {
    throw new Error(`${label} contains forbidden key: ${key}`);
  }
  try {
    if (!Object.prototype.hasOwnProperty.call(obj, key)) {
      return undefined;
    }
    return obj[key];
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new Error(
      `Failed reading ${label}.${key}: ${truncateSurrogateSafe(detail, 120)}`
    );
  }
}

export function validateSafePath(input, label = 'path') {
  if (typeof input !== 'string' || input.trim().length === 0) {
    throw new TypeError(`${label} must be a non-empty string`);
  }
  if (hasControlCharOrNull(input)) {
    throw new Error(`${label} must not contain control characters or NUL bytes`);
  }
  if (hasLoneSurrogate(input)) {
    throw new Error(`${label} must not contain lone UTF-16 surrogates`);
  }
  return input;
}

export function resolveWithinRoot(
  rootDir,
  relativePath,
  label = 'targetPath',
  { allowEqual = false } = {}
) {
  validateSafePath(rootDir, 'rootDir');
  validateSafePath(relativePath, label);
  if (path.isAbsolute(relativePath)) {
    throw new Error(`${label} must be relative to rootDir`);
  }
  const resolvedRoot = path.resolve(rootDir);
  const resolvedTarget = path.resolve(resolvedRoot, relativePath);
  const rel = path.relative(resolvedRoot, resolvedTarget);
  if (rel === '' && !allowEqual) {
    throw new Error(`${label} must resolve inside rootDir, not rootDir itself`);
  }
  if (rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
    throw new Error(
      `${label} escapes rootDir: ${truncateSurrogateSafe(relativePath, 120)}`
    );
  }
  return resolvedTarget;
}

export function validateDeviceSlug(slug) {
  if (typeof slug !== 'string' || slug.length === 0) {
    throw new TypeError('Device slug must be a non-empty string');
  }
  if (hasControlCharOrNull(slug) || hasLoneSurrogate(slug)) {
    throw new Error('Device slug contains invalid characters');
  }
  if (!SLUG_RE.test(slug)) {
    throw new Error(
      `Invalid device slug: ${truncateSurrogateSafe(slug, 80)}`
    );
  }
  if (isForbiddenObjectKey(slug)) {
    throw new Error(`Device slug uses forbidden prototype key: ${slug}`);
  }
  return slug;
}

export function parseDevicePhotoFilename(filename) {
  if (typeof filename !== 'string' || filename.length === 0) {
    throw new TypeError('Photo filename must be a non-empty string');
  }
  if (hasControlCharOrNull(filename)) {
    throw new Error('Photo filename contains control characters or NUL bytes');
  }
  if (hasLoneSurrogate(filename)) {
    throw new Error('Photo filename contains lone UTF-16 surrogates');
  }
  if (
    filename.includes('/') ||
    filename.includes('\\') ||
    filename.includes('..')
  ) {
    throw new Error(
      `Photo filename must not contain path traversal or separators: ${truncateSurrogateSafe(filename, 80)}`
    );
  }
  const match = PHOTO_FILENAME_RE.exec(filename);
  if (!match) {
    return null;
  }
  return validateDeviceSlug(match[1]);
}

export function validateDimensions(metadata) {
  if (metadata === null || typeof metadata !== 'object') {
    throw new TypeError('Image metadata must be a non-null object');
  }
  let width;
  let height;
  try {
    width = metadata.width;
    height = metadata.height;
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new Error(
      `Failed reading image metadata: ${truncateSurrogateSafe(detail, 120)}`
    );
  }
  if (!isPositiveSafeInt(width) || width > MAX_IMAGE_DIMENSION) {
    throw new RangeError(
      `Image width must be a positive safe integer <= ${MAX_IMAGE_DIMENSION}`
    );
  }
  if (!isPositiveSafeInt(height) || height > MAX_IMAGE_DIMENSION) {
    throw new RangeError(
      `Image height must be a positive safe integer <= ${MAX_IMAGE_DIMENSION}`
    );
  }
  return { width, height };
}

export function validateTargetWidths(widths = TARGET_WIDTHS) {
  let isArr;
  let length;
  try {
    isArr = Array.isArray(widths);
    length = isArr ? widths.length : 0;
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new Error(
      `targetWidths is not readable: ${truncateSurrogateSafe(detail, 120)}`
    );
  }
  if (!isArr || length === 0) {
    throw new TypeError('targetWidths must be a non-empty array');
  }
  if (!isPositiveSafeInt(length)) {
    throw new RangeError('targetWidths length must be a positive safe integer');
  }
  const seen = new Set();
  const validated = [];
  for (let i = 0; i < length; i += 1) {
    let w;
    try {
      w = widths[i];
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      throw new Error(
        `Failed reading targetWidths[${i}]: ${truncateSurrogateSafe(detail, 120)}`
      );
    }
    if (!isPositiveSafeInt(w) || w > MAX_IMAGE_DIMENSION) {
      throw new RangeError(
        `targetWidths[${i}] must be a positive safe integer <= ${MAX_IMAGE_DIMENSION}`
      );
    }
    if (seen.has(w)) {
      throw new Error(`Duplicate target width: ${w}`);
    }
    seen.add(w);
    validated.push(w);
  }
  return validated;
}

export function validateWebpQuality(quality = WEBP_QUALITY) {
  if (!isPositiveSafeInt(quality) || quality > 100) {
    throw new RangeError('webpQuality must be a safe integer between 1 and 100');
  }
  return quality;
}

export function computeAspectRatio(sourceWidth, sourceHeight) {
  const { width, height } = validateDimensions({
    width: sourceWidth,
    height: sourceHeight,
  });
  // Width over height: a box capped in height shows the photo this wide.
  const aspect = Math.round((width / height) * 1000) / 1000;
  if (!Number.isFinite(aspect) || aspect <= 0 || Object.is(aspect, -0)) {
    throw new RangeError('Computed aspect ratio must be a positive finite number');
  }
  return aspect;
}

export function computeRenditionWidths(
  sourceWidth,
  targetWidths = TARGET_WIDTHS
) {
  if (!isPositiveSafeInt(sourceWidth) || sourceWidth > MAX_IMAGE_DIMENSION) {
    throw new RangeError(
      `sourceWidth must be a positive safe integer <= ${MAX_IMAGE_DIMENSION}`
    );
  }
  const validTargets = validateTargetWidths(targetWidths);
  const widths = validTargets.filter((w) => w < sourceWidth);
  if (widths.length < validTargets.length) {
    widths.push(sourceWidth);
  }
  return widths;
}

export function computeRenditionHash(
  sourceBuffer,
  widths,
  quality = WEBP_QUALITY
) {
  if (!(sourceBuffer instanceof Uint8Array)) {
    throw new TypeError('sourceBuffer must be a Buffer or Uint8Array');
  }
  const validWidths = validateTargetWidths(widths);
  const validQuality = validateWebpQuality(quality);
  // The hash covers the source and the settings, so a changed rendition
  // always gets a new URL (the files are cached as immutable).
  return createHash('sha256')
    .update(sourceBuffer)
    .update(JSON.stringify({ widths: validWidths, quality: validQuality }))
    .digest('hex')
    .slice(0, 10);
}

export function formatRenditionManifest(entries) {
  if (!Array.isArray(entries)) {
    throw new TypeError('entries must be an array');
  }
  const seenSlugs = new Set();
  const lines = [];
  for (let i = 0; i < entries.length; i += 1) {
    let entry;
    try {
      entry = entries[i];
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      throw new Error(
        `Failed reading entries[${i}]: ${truncateSurrogateSafe(detail, 120)}`
      );
    }
    if (!Array.isArray(entry) || entry.length !== 4) {
      throw new TypeError(`entries[${i}] must be a 4-tuple [slug, hash, widths, aspect]`);
    }
    let slug;
    let hash;
    let widths;
    let aspect;
    try {
      [slug, hash, widths, aspect] = entry;
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      throw new Error(
        `Failed destructuring entries[${i}]: ${truncateSurrogateSafe(detail, 120)}`
      );
    }
    validateDeviceSlug(slug);
    if (seenSlugs.has(slug)) {
      throw new Error(`Duplicate device slug in manifest: ${slug}`);
    }
    seenSlugs.add(slug);
    if (typeof hash !== 'string' || !HASH_RE.test(hash)) {
      throw new Error(
        `Invalid rendition hash for ${slug}: ${truncateSurrogateSafe(String(hash), 40)}`
      );
    }
    const validWidths = validateTargetWidths(widths);
    if (
      typeof aspect !== 'number' ||
      !Number.isFinite(aspect) ||
      aspect <= 0 ||
      Object.is(aspect, -0)
    ) {
      throw new RangeError(`Invalid aspect ratio for ${slug}`);
    }
    lines.push(
      `  '${slug}': { hash: '${hash}', widths: [${validWidths.join(', ')}], aspect: ${aspect} },`
    );
  }

  return `// Generated by apps/web/scripts/device-images.mjs. Do not edit by hand.
// Device photo slug -> rendition hash, the widths built and the photo's
// width / height (DOS/Rate#1332, #1413).
export const DEVICE_IMAGE_RENDITIONS: Readonly<
  Record<
    string,
    {
      readonly hash: string;
      readonly widths: readonly number[];
      readonly aspect: number;
    }
  >
> = {
${lines.join('\n')}
};
`;
}

export function isMainModule(
  importMetaUrl = import.meta.url,
  argvEntry = process.argv[1]
) {
  if (typeof importMetaUrl !== 'string' || typeof argvEntry !== 'string') {
    return false;
  }
  if (
    argvEntry.trim().length === 0 ||
    hasControlCharOrNull(argvEntry) ||
    hasLoneSurrogate(argvEntry)
  ) {
    return false;
  }
  try {
    return pathToFileURL(path.resolve(argvEntry)).href === importMetaUrl;
  } catch {
    return false;
  }
}

export async function buildDeviceImages(options = {}) {
  assertPlainSafeObject(options, 'options');
  const webRoot = path.resolve(
    validateSafePath(
      safeReadOwnProperty(options, 'webRoot', 'options') ?? DEFAULT_WEB_ROOT,
      'webRoot'
    )
  );
  const sourceDirRaw =
    safeReadOwnProperty(options, 'sourceDir', 'options') ??
    path.join(webRoot, 'public/img/devices');
  validateSafePath(sourceDirRaw, 'sourceDir');
  const sourceDir = path.resolve(sourceDirRaw);
  const sourceRel = path.relative(webRoot, sourceDir);
  if (
    sourceRel === '' ||
    sourceRel === '..' ||
    sourceRel.startsWith(`..${path.sep}`) ||
    path.isAbsolute(sourceRel)
  ) {
    throw new Error('sourceDir must resolve strictly inside webRoot');
  }

  const outDirRaw =
    safeReadOwnProperty(options, 'outDir', 'options') ??
    path.join(sourceDir, 'sized');
  validateSafePath(outDirRaw, 'outDir');
  const outDir = path.resolve(outDirRaw);
  const outRel = path.relative(sourceDir, outDir);
  if (
    outRel === '' ||
    outRel === '..' ||
    outRel.startsWith(`..${path.sep}`) ||
    path.isAbsolute(outRel)
  ) {
    throw new Error('outDir must resolve strictly inside sourceDir');
  }

  const manifestFileRaw =
    safeReadOwnProperty(options, 'manifestFile', 'options') ??
    path.join(webRoot, 'src/lib/device-image-renditions.ts');
  validateSafePath(manifestFileRaw, 'manifestFile');
  const manifestFile = path.resolve(manifestFileRaw);
  const manifestRel = path.relative(webRoot, manifestFile);
  if (
    manifestRel === '' ||
    manifestRel === '..' ||
    manifestRel.startsWith(`..${path.sep}`) ||
    path.isAbsolute(manifestRel)
  ) {
    throw new Error('manifestFile must resolve strictly inside webRoot');
  }

  const targetWidths = validateTargetWidths(
    safeReadOwnProperty(options, 'targetWidths', 'options') ?? TARGET_WIDTHS
  );
  const webpQuality = validateWebpQuality(
    safeReadOwnProperty(options, 'webpQuality', 'options') ?? WEBP_QUALITY
  );
  const sharpImpl =
    safeReadOwnProperty(options, 'sharpImpl', 'options') ?? sharp;
  if (typeof sharpImpl !== 'function') {
    throw new TypeError('sharpImpl must be a function');
  }
  const prettierFormat =
    safeReadOwnProperty(options, 'prettierFormat', 'options') ?? format;
  const prettierResolveConfig =
    safeReadOwnProperty(options, 'prettierResolveConfig', 'options') ??
    resolveConfig;
  const fsModule = safeReadOwnProperty(options, 'fsModule', 'options') ?? fs;
  const logger = safeReadOwnProperty(options, 'logger', 'options') ?? console;

  fsModule.rmSync(outDir, { recursive: true, force: true });
  fsModule.mkdirSync(outDir, { recursive: true });

  const entries = [];
  for (const file of fsModule.readdirSync(sourceDir).sort()) {
    const slug = parseDevicePhotoFilename(file);
    if (!slug) continue;
    const sourcePath = resolveWithinRoot(sourceDir, file, 'sourceFile');
    const source = fsModule.readFileSync(sourcePath);
    const metadata = await sharpImpl(source).metadata();
    const { width: sourceWidth, height: sourceHeight } =
      validateDimensions(metadata);
    const aspect = computeAspectRatio(sourceWidth, sourceHeight);
    const widths = computeRenditionWidths(sourceWidth, targetWidths);
    const hash = computeRenditionHash(source, widths, webpQuality);
    for (const width of widths) {
      const renditionPath = resolveWithinRoot(
        outDir,
        `${slug}-${width}.${hash}.webp`,
        'renditionFile'
      );
      await sharpImpl(source)
        .resize({ width })
        .webp({ quality: webpQuality })
        .toFile(renditionPath);
    }
    entries.push([slug, hash, widths, aspect]);
  }

  const manifest = formatRenditionManifest(entries);
  const prettierConfig =
    typeof prettierResolveConfig === 'function'
      ? await prettierResolveConfig(manifestFile)
      : null;
  const formattedManifest =
    typeof prettierFormat === 'function'
      ? await prettierFormat(manifest, {
          ...(prettierConfig ?? {}),
          filepath: manifestFile,
        })
      : manifest;

  fsModule.writeFileSync(manifestFile, formattedManifest);
  if (logger && typeof logger.warn === 'function') {
    logger.warn(
      `${entries.length} photos, ${entries.reduce((n, e) => n + e[2].length, 0)} renditions`
    );
  }
  return { entries, manifestFile, outDir };
}

if (isMainModule()) {
  buildDeviceImages().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
