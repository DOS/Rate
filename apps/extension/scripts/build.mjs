import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'esbuild';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_ROOT_DIR = path.resolve(__dirname, '..');
export const DEFAULT_DIST_DIR = path.join(DEFAULT_ROOT_DIR, 'dist');
export const DEFAULT_SRC_DIR = path.join(DEFAULT_ROOT_DIR, 'src');
export const DEFAULT_ICON_SIZES = Object.freeze([16, 48, 128]);
export const MAX_ICON_SIZE = 4096;
export const EXPECTED_MANIFEST_VERSION = 3;

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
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

export function validateRelativePath(relPath, label = 'relativePath') {
  validateSafePath(relPath, label);
  if (
    path.isAbsolute(relPath) ||
    relPath.startsWith('/') ||
    relPath.startsWith('\\')
  ) {
    throw new Error(`${label} must be a relative path`);
  }
  if (relPath.includes('\\')) {
    throw new Error(`${label} must use POSIX forward slashes`);
  }
  const segments = relPath.split('/');
  for (const seg of segments) {
    if (seg.length === 0 || seg === '.' || seg === '..') {
      throw new Error(
        `${label} contains invalid path segment: ${truncateSurrogateSafe(relPath, 120)}`
      );
    }
  }
  return relPath;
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

export function validateIconSizes(sizes = DEFAULT_ICON_SIZES) {
  let isArr;
  let length;
  try {
    isArr = Array.isArray(sizes);
    length = isArr ? sizes.length : 0;
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new Error(
      `iconSizes is not readable: ${truncateSurrogateSafe(detail, 120)}`
    );
  }
  if (!isArr || length === 0) {
    throw new TypeError('iconSizes must be a non-empty array');
  }
  if (!isPositiveSafeInt(length)) {
    throw new RangeError('iconSizes length must be a positive safe integer');
  }
  const seen = new Set();
  const validated = [];
  for (let i = 0; i < length; i += 1) {
    let size;
    try {
      size = sizes[i];
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      throw new Error(
        `Failed reading iconSizes[${i}]: ${truncateSurrogateSafe(detail, 120)}`
      );
    }
    if (!isPositiveSafeInt(size) || size > MAX_ICON_SIZE) {
      throw new RangeError(
        `iconSizes[${i}] must be a positive safe integer <= ${MAX_ICON_SIZE}`
      );
    }
    if (seen.has(size)) {
      throw new Error(`Duplicate icon size: ${size}`);
    }
    seen.add(size);
    validated.push(size);
  }
  return validated;
}

export function validateManifestObject(manifest) {
  assertPlainSafeObject(manifest, 'manifest');
  const manifestVersion = safeReadOwnProperty(
    manifest,
    'manifest_version',
    'manifest'
  );
  if (
    !isPositiveSafeInt(manifestVersion) ||
    manifestVersion !== EXPECTED_MANIFEST_VERSION
  ) {
    throw new RangeError(
      `manifest.manifest_version must be ${EXPECTED_MANIFEST_VERSION}`
    );
  }
  const name = safeReadOwnProperty(manifest, 'name', 'manifest');
  validateSafePath(name, 'manifest.name');
  const version = safeReadOwnProperty(manifest, 'version', 'manifest');
  validateSafePath(version, 'manifest.version');

  const icons = safeReadOwnProperty(manifest, 'icons', 'manifest');
  if (icons !== undefined) {
    const iconKeys = assertPlainSafeObject(icons, 'manifest.icons');
    for (const key of iconKeys) {
      if (!/^[1-9]\d*$/.test(key)) {
        throw new Error(`manifest.icons key must be a positive integer: ${key}`);
      }
      const numericSize = Number(key);
      if (!isPositiveSafeInt(numericSize) || numericSize > MAX_ICON_SIZE) {
        throw new RangeError(
          `manifest.icons key out of bounds: ${truncateSurrogateSafe(key, 40)}`
        );
      }
      const iconPath = safeReadOwnProperty(icons, key, 'manifest.icons');
      validateRelativePath(iconPath, `manifest.icons[${key}]`);
    }
  }
  return manifest;
}

export function validateManifestPackageVersionParity(manifest, pkg) {
  assertPlainSafeObject(manifest, 'manifest');
  assertPlainSafeObject(pkg, 'package.json');
  const manifestVersion = safeReadOwnProperty(manifest, 'version', 'manifest');
  validateSafePath(manifestVersion, 'manifest.version');
  const packageVersion = safeReadOwnProperty(pkg, 'version', 'package.json');
  validateSafePath(packageVersion, 'package.json.version');
  if (manifestVersion !== packageVersion) {
    throw new Error(
      `Version mismatch between package.json (${truncateSurrogateSafe(packageVersion, 40)}) and manifest.json (${truncateSurrogateSafe(manifestVersion, 40)})`
    );
  }
  return manifestVersion;
}

export function validateEntryPoints(entryPoints, srcRoot) {
  validateSafePath(srcRoot, 'srcRoot');
  const keys = assertPlainSafeObject(entryPoints, 'entryPoints');
  if (keys.length === 0) {
    throw new Error('entryPoints must not be empty');
  }
  const resolvedRoot = path.resolve(srcRoot);
  const validated = Object.create(null);
  for (const key of keys) {
    validateRelativePath(key, `entryPoints[${key}]`);
    const target = safeReadOwnProperty(entryPoints, key, 'entryPoints');
    validateSafePath(target, `entryPoints[${key}]`);
    const resolvedTarget = path.resolve(target);
    const rel = path.relative(resolvedRoot, resolvedTarget);
    if (
      rel === '' ||
      rel === '..' ||
      rel.startsWith(`..${path.sep}`) ||
      path.isAbsolute(rel)
    ) {
      throw new Error(
        `entryPoints[${key}] escapes srcDir: ${truncateSurrogateSafe(target, 120)}`
      );
    }
    validated[key] = resolvedTarget;
  }
  return validated;
}

export function ensureDir(dir, rootGuardDir = undefined, fsModule = fs) {
  validateSafePath(dir, 'dir');
  const resolvedDir = path.resolve(dir);
  if (rootGuardDir !== undefined) {
    validateSafePath(rootGuardDir, 'rootGuardDir');
    const resolvedRoot = path.resolve(rootGuardDir);
    const rel = path.relative(resolvedRoot, resolvedDir);
    if (
      rel === '..' ||
      rel.startsWith(`..${path.sep}`) ||
      path.isAbsolute(rel)
    ) {
      throw new Error(
        `dir escapes rootGuardDir: ${truncateSurrogateSafe(dir, 120)}`
      );
    }
  }
  fsModule.mkdirSync(resolvedDir, { recursive: true });
  return resolvedDir;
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

export async function buildExtension(options = {}) {
  assertPlainSafeObject(options, 'options');
  const rootDir = path.resolve(
    validateSafePath(
      safeReadOwnProperty(options, 'rootDir', 'options') ?? DEFAULT_ROOT_DIR,
      'rootDir'
    )
  );
  const distDirRaw =
    safeReadOwnProperty(options, 'distDir', 'options') ??
    path.join(rootDir, 'dist');
  validateSafePath(distDirRaw, 'distDir');
  const distDir = path.resolve(distDirRaw);
  const distRel = path.relative(rootDir, distDir);
  if (
    distRel === '' ||
    distRel === '..' ||
    distRel.startsWith(`..${path.sep}`) ||
    path.isAbsolute(distRel)
  ) {
    throw new Error('distDir must resolve strictly inside rootDir');
  }

  const srcDirRaw =
    safeReadOwnProperty(options, 'srcDir', 'options') ??
    path.join(rootDir, 'src');
  validateSafePath(srcDirRaw, 'srcDir');
  const srcDir = path.resolve(srcDirRaw);
  const srcRel = path.relative(rootDir, srcDir);
  if (
    srcRel === '' ||
    srcRel === '..' ||
    srcRel.startsWith(`..${path.sep}`) ||
    path.isAbsolute(srcRel)
  ) {
    throw new Error('srcDir must resolve strictly inside rootDir');
  }

  const iconSizes = validateIconSizes(
    safeReadOwnProperty(options, 'iconSizes', 'options') ?? DEFAULT_ICON_SIZES
  );
  const esbuildBuild =
    safeReadOwnProperty(options, 'esbuildBuild', 'options') ?? build;
  if (typeof esbuildBuild !== 'function') {
    throw new TypeError('esbuildBuild must be a function');
  }
  const fsModule = safeReadOwnProperty(options, 'fsModule', 'options') ?? fs;
  const logger = safeReadOwnProperty(options, 'logger', 'options') ?? console;

  fsModule.rmSync(distDir, { recursive: true, force: true });
  ensureDir(resolveWithinRoot(distDir, 'icons', 'iconsDir'), distDir, fsModule);
  ensureDir(
    resolveWithinRoot(distDir, 'sidepanel', 'sidepanelDir'),
    distDir,
    fsModule
  );
  ensureDir(
    resolveWithinRoot(distDir, 'onboarding', 'onboardingDir'),
    distDir,
    fsModule
  );

  // 1. Validate and copy manifest.json
  const manifestSrc = resolveWithinRoot(rootDir, 'manifest.json', 'manifest');
  const manifestDest = resolveWithinRoot(distDir, 'manifest.json', 'manifest');
  const rawManifest = fsModule.readFileSync(manifestSrc, 'utf8');
  if (hasLoneSurrogate(rawManifest)) {
    throw new Error('manifest.json contains lone UTF-16 surrogates');
  }
  let parsedManifest;
  try {
    parsedManifest = JSON.parse(rawManifest);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new Error(
      `Invalid manifest.json: ${truncateSurrogateSafe(detail, 120)}`
    );
  }
  validateManifestObject(parsedManifest);

  const pkgSrc = resolveWithinRoot(rootDir, 'package.json', 'package.json');
  const rawPkg = fsModule.readFileSync(pkgSrc, 'utf8');
  if (hasLoneSurrogate(rawPkg)) {
    throw new Error('package.json contains lone UTF-16 surrogates');
  }
  let parsedPkg;
  try {
    parsedPkg = JSON.parse(rawPkg);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new Error(
      `Invalid package.json: ${truncateSurrogateSafe(detail, 120)}`
    );
  }
  validateManifestPackageVersionParity(parsedManifest, parsedPkg);

  fsModule.copyFileSync(manifestSrc, manifestDest);

  // 2. Copy the official Rate star icons (resized from the brand logo) into dist/icons/
  for (const size of iconSizes) {
    const iconSrc = resolveWithinRoot(
      rootDir,
      path.join('assets', 'icons', `icon-${size}.png`),
      `icon-${size}.png`
    );
    const iconDest = resolveWithinRoot(
      distDir,
      path.join('icons', `icon-${size}.png`),
      `dist/icons/icon-${size}.png`
    );
    fsModule.copyFileSync(iconSrc, iconDest);
  }

  // 3. Copy the chrome.i18n catalogues (manifest default_locale "vi",
  //    DOS/Rate#1304); Chrome reads them from _locales next to manifest.json.
  fsModule.cpSync(
    resolveWithinRoot(srcDir, '_locales', '_locales'),
    resolveWithinRoot(distDir, '_locales', 'dist/_locales'),
    { recursive: true }
  );

  // 4. Bundle each entry with esbuild so every output is self-contained.
  //    The service worker and side panel load as ES modules (manifest
  //    "type": "module", <script type="module">); content scripts cannot use
  //    import, so that entry is an IIFE.
  const common = {
    bundle: true,
    platform: 'browser',
    target: ['chrome116'],
    charset: 'utf8',
    legalComments: 'none',
    logLevel: 'warning',
  };
  const esmEntryPoints = validateEntryPoints(
    {
      'background/service-worker': resolveWithinRoot(
        srcDir,
        path.join('background', 'service-worker.ts'),
        'service-worker.ts'
      ),
      'sidepanel/sidepanel': resolveWithinRoot(
        srcDir,
        path.join('sidepanel', 'sidepanel.ts'),
        'sidepanel.ts'
      ),
      'onboarding/onboarding': resolveWithinRoot(
        srcDir,
        path.join('onboarding', 'onboarding.ts'),
        'onboarding.ts'
      ),
    },
    srcDir
  );
  await esbuildBuild({
    ...common,
    format: 'esm',
    entryPoints: esmEntryPoints,
    outdir: distDir,
  });

  const iifeEntryPoints = validateEntryPoints(
    {
      'content/content-script': resolveWithinRoot(
        srcDir,
        path.join('content', 'content-script.ts'),
        'content-script.ts'
      ),
    },
    srcDir
  );
  await esbuildBuild({
    ...common,
    format: 'iife',
    entryPoints: iifeEntryPoints,
    outdir: distDir,
  });

  fsModule.copyFileSync(
    resolveWithinRoot(
      srcDir,
      path.join('sidepanel', 'sidepanel.html'),
      'sidepanel.html'
    ),
    resolveWithinRoot(
      distDir,
      path.join('sidepanel', 'sidepanel.html'),
      'dist/sidepanel/sidepanel.html'
    )
  );
  // The install consent page (DOS/Rate#1603).
  fsModule.copyFileSync(
    resolveWithinRoot(
      srcDir,
      path.join('onboarding', 'onboarding.html'),
      'onboarding.html'
    ),
    resolveWithinRoot(
      distDir,
      path.join('onboarding', 'onboarding.html'),
      'dist/onboarding/onboarding.html'
    )
  );

  if (logger && typeof logger.log === 'function') {
    logger.log(
      '✅ Built Rate Browser Extension (Manifest V3) into apps/extension/dist'
    );
  }
  return { rootDir, distDir, srcDir, iconSizes };
}

if (isMainModule()) {
  buildExtension().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
