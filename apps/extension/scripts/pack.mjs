import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DEFAULT_ROOT_DIR = path.resolve(__dirname, '..');

const SEMVER_RE = /^\d+\.\d+\.\d+(?:\.\d+)?$/;
const PNG_MAGIC = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const REQUIRED_LOCALES = ['vi', 'en', 'cs'];
const FORBIDDEN_BASENAMES = new Set([
  '.git',
  'node_modules',
  '.env',
  '.env.local',
  '.env.production',
  '.DS_Store',
  'CHROMEWEBSTORE.md',
  'RELEASE.md',
  'package.json',
  'tsconfig.json',
]);

function walkRelativeFiles(baseDir, relPrefix = '') {
  const out = [];
  const entries = fs
    .readdirSync(path.join(baseDir, relPrefix), { withFileTypes: true })
    .sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
    const full = path.join(baseDir, rel);
    const lstat = fs.lstatSync(full);
    if (lstat.isSymbolicLink()) {
      throw new Error(`Forbidden symlink inside dist/: ${rel}`);
    }
    if (FORBIDDEN_BASENAMES.has(entry.name) || entry.name.startsWith('.env.')) {
      throw new Error(`Forbidden file/directory inside dist/: ${rel}`);
    }
    if (entry.isDirectory()) {
      out.push(...walkRelativeFiles(baseDir, rel));
    } else {
      if (entry.name.endsWith('.map') || entry.name.endsWith('.ts')) {
        throw new Error(`Forbidden source/map file inside dist/: ${rel}`);
      }
      out.push(rel);
    }
  }
  return out;
}

function assertRealPng(filePath, label) {
  const buf = fs.readFileSync(filePath);
  if (
    buf.length < PNG_MAGIC.length ||
    !PNG_MAGIC.every((b, idx) => buf[idx] === b)
  ) {
    throw new Error(`Icon is not a valid PNG file: ${label}`);
  }
}

export function validateDistForWebStore(distDir) {
  const resolvedDist = path.resolve(distDir);
  if (
    !fs.existsSync(resolvedDist) ||
    !fs.statSync(resolvedDist).isDirectory()
  ) {
    throw new Error(`Extension dist directory not found: ${resolvedDist}`);
  }

  const files = walkRelativeFiles(resolvedDist);
  if (!files.includes('manifest.json')) {
    throw new Error('dist/manifest.json is missing');
  }

  const manifest = JSON.parse(
    fs.readFileSync(path.join(resolvedDist, 'manifest.json'), 'utf8')
  );
  if (manifest.manifest_version !== 3) {
    throw new Error(
      `Expected manifest_version 3, got ${String(manifest.manifest_version)}`
    );
  }
  if (typeof manifest.version !== 'string' || !SEMVER_RE.test(manifest.version)) {
    throw new Error(`Invalid manifest version: ${String(manifest.version)}`);
  }

  const icons =
    manifest.icons && typeof manifest.icons === 'object' ? manifest.icons : {};
  for (const [size, iconRel] of Object.entries(icons)) {
    if (typeof iconRel !== 'string' || !files.includes(iconRel)) {
      throw new Error(`Declared icon (${size}) missing from dist/: ${String(iconRel)}`);
    }
    assertRealPng(path.join(resolvedDist, iconRel), iconRel);
  }

  for (const locale of REQUIRED_LOCALES) {
    const locRel = `_locales/${locale}/messages.json`;
    if (!files.includes(locRel)) {
      throw new Error(`Required locale catalogue missing from dist/: ${locRel}`);
    }
  }

  const swRel = manifest.background?.service_worker;
  if (typeof swRel !== 'string' || !files.includes(swRel)) {
    throw new Error(`Service worker missing from dist/: ${String(swRel)}`);
  }

  return {
    version: manifest.version,
    fileCount: files.length,
    files,
  };
}

export function packExtension(options = {}) {
  const rootDir = path.resolve(options.rootDir ?? DEFAULT_ROOT_DIR);
  const distDir = path.resolve(options.distDir ?? path.join(rootDir, 'dist'));
  const releaseDir = path.resolve(
    options.releaseDir ?? path.join(rootDir, 'release')
  );
  const logger = options.logger ?? console;

  const validated = validateDistForWebStore(distDir);
  fs.mkdirSync(releaseDir, { recursive: true });
  const zipName = `rate-extension-v${validated.version}.zip`;
  const zipPath = path.join(releaseDir, zipName);
  fs.rmSync(zipPath, { force: true });

  const fixedEpoch = new Date('2020-01-01T00:00:00.000Z');
  for (const rel of validated.files) {
    fs.utimesSync(path.join(distDir, rel), fixedEpoch, fixedEpoch);
  }

  execFileSync('zip', ['-X', '-q', '-@', zipPath], {
    cwd: distDir,
    input: `${validated.files.join('\n')}\n`,
  });

  const zipBytes = fs.readFileSync(zipPath);
  const sha256 = createHash('sha256').update(zipBytes).digest('hex');

  if (logger && typeof logger.log === 'function') {
    logger.log(
      `✅ Packaged ${zipName} (${validated.fileCount} files, ${zipBytes.length} bytes, sha256=${sha256})`
    );
  }

  return {
    version: validated.version,
    fileCount: validated.fileCount,
    zipPath,
    bytes: zipBytes.length,
    sha256,
  };
}

const isMain =
  typeof process.argv[1] === 'string' &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isMain) {
  try {
    packExtension();
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  }
}
