import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const webRoot = join(here, '../../../..');
const webSrcDir = join(webRoot, 'src');
const publicImgDir = join(webRoot, 'public/img');

const EXPECTED_PRESERVED_ROOT_ASSETS = [
  'category-icons.svg',
  'footer-icons.svg',
  'home-icons.svg',
  'icons.svg',
  'placeholders.svg',
  'rate-logo-512.png',
  'rate-logo-64.png',
  'rate-og.png',
] as const;

const PRUNED_LISTINGHUB_DIRS = ['cats', 'city'] as const;

const PRUNED_LISTINGHUB_FILES = [
  'app.svg',
  'avatar-bg-2.jpg',
  'avatar-bg.jpg',
  'banner-1.jpg',
  'banner-2.jpg',
  'banner-3.jpeg',
  'banner-4.jpg',
  'banner-5.jpg',
  'banner-6.jpg',
  'banner-7.jpg',
  'banner-8.jpg',
  'blog-1.jpg',
  'blog-2.jpg',
  'blog-3.jpg',
  'blog-4.jpg',
  'blog-5.jpg',
  'blog-6.jpg',
  'car-1.jpg',
  'car-2.jpg',
  'car-3.jpg',
  'car-4.jpg',
  'e.jpg',
  'error.svg',
  'eve-1.jpg',
  'eve-2.jpg',
  'eve-3.jpg',
  'f.jpg',
  'g.jpg',
  'gal-1.jpg',
  'gal-2.jpg',
  'gal-3.jpg',
  'gal-4.jpg',
  'gal-5.jpg',
  'gal-6.jpg',
  'gal-7.jpg',
  'gal-8.jpg',
  'gal-9.jpg',
  'gal-10.jpg',
  'gal-11.jpg',
  'gal-12.jpg',
  'gal-13.jpg',
  'gal-14.jpg',
  'gal-15.jpg',
  'h.jpg',
  'herbs.svg',
  'i.jpg',
  'j.jpg',
  'list-1.jpg',
  'list-2.jpg',
  'list-3.jpg',
  'list-4.jpg',
  'list-5.jpg',
  'list-6.jpg',
  'list-7.jpg',
  'list-8.jpg',
  'list-9.jpg',
  'list-10.jpg',
  'list-11.jpg',
  'list-12.jpg',
  'prc-1.jpg',
  'prc-2.jpg',
  'prc-3.jpg',
  'prc-4.jpg',
  'prc-5.jpg',
  'prc-6.jpg',
  'search-engine-isometric.svg',
  'single-1.jpg',
  'single-2.jpg',
  'single-3.jpg',
  'single-4.jpg',
  'team-1.jpg',
  'team-2.jpg',
  'team-3.jpg',
  'team-4.jpg',
  'team-5.jpg',
  'team-6.jpg',
  'team-7.jpg',
  'team-8.jpg',
  'team-9.jpg',
  'team-10.jpg',
  'team-11.jpg',
  'team-12.jpg',
  'team-13.jpg',
  'team-meeting-3.svg',
  'tick.svg',
  'title-banner.jpg',
] as const;

function collectSourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === '__tests__' || entry.name === 'node_modules') {
        continue;
      }
      out.push(...collectSourceFiles(full));
    } else if (
      /\.(tsx?|jsx?|mjs|cjs|s?css)$/.test(entry.name) &&
      !/\.test\./.test(entry.name)
    ) {
      out.push(full);
    }
  }
  return out;
}

function collectNonDeviceImgFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    const rel = relative(publicImgDir, full).split('\\').join('/');
    if (entry.isDirectory()) {
      if (rel === 'devices' || rel.startsWith('devices/')) continue;
      out.push(...collectNonDeviceImgFiles(full));
    } else {
      out.push(rel);
    }
  }
  return out.sort();
}

function main() {
  console.warn(
    'Testing unused ListingHub stock image pruning in apps/web/public/img (DOS/Rate#2578)'
  );

  const selfSrc = readFileSync(fileURLToPath(import.meta.url), 'utf8');
  assert.equal(
    /[\u2013\u2014]/.test(selfSrc),
    false,
    'public-img-prune.test.ts must contain zero em-dashes or en-dashes'
  );

  // 1. Critical active assets and devices/ directory must remain present.
  for (const rel of EXPECTED_PRESERVED_ROOT_ASSETS) {
    const abs = join(publicImgDir, rel);
    assert.ok(
      existsSync(abs) && statSync(abs).isFile(),
      `Active public/img asset must exist: ${rel}`
    );
  }

  const devicesDir = join(publicImgDir, 'devices');
  assert.ok(
    existsSync(devicesDir) && statSync(devicesDir).isDirectory(),
    'public/img/devices/ directory must exist'
  );
  assert.ok(
    readdirSync(devicesDir).length > 0,
    'public/img/devices/ directory must remain populated'
  );

  // 2. Pruned ListingHub directories and files must stay removed.
  for (const dir of PRUNED_LISTINGHUB_DIRS) {
    assert.equal(
      existsSync(join(publicImgDir, dir)),
      false,
      `Pruned ListingHub directory must not exist: public/img/${dir}`
    );
  }

  for (const rel of PRUNED_LISTINGHUB_FILES) {
    assert.equal(
      existsSync(join(publicImgDir, rel)),
      false,
      `Pruned ListingHub stock image must not exist: public/img/${rel}`
    );
  }

  const remainingNonDeviceFiles = collectNonDeviceImgFiles(publicImgDir);
  assert.deepEqual(
    remainingNonDeviceFiles,
    [...EXPECTED_PRESERVED_ROOT_ASSETS],
    'public/img/ outside devices/ must contain only verified active assets'
  );

  // 3. Every literal /img/... reference in non-test apps/web/src/ must resolve.
  const srcFiles = collectSourceFiles(webSrcDir);
  const literalImgRefPattern = /(['"`])\/img\/([^'"`${}\s]+)\1/g;
  const verifiedRefs: string[] = [];

  for (const file of srcFiles) {
    const content = readFileSync(file, 'utf8');
    const relFile = relative(webRoot, file).split('\\').join('/');
    for (const match of content.matchAll(literalImgRefPattern)) {
      const rawTarget = match[2];
      if (!rawTarget) continue;
      const cleanRel = rawTarget.split(/[?#]/)[0];
      if (!cleanRel || cleanRel.includes('..') || /[<>]/.test(cleanRel)) {
        continue;
      }
      const targetPath = join(publicImgDir, cleanRel);
      assert.ok(
        existsSync(targetPath) && statSync(targetPath).isFile(),
        `${relFile} references /img/${cleanRel} which does not exist in public/img/`
      );
      verifiedRefs.push(`/img/${cleanRel}`);
    }
  }

  assert.ok(
    verifiedRefs.length >= 4,
    `Expected at least 4 literal /img/ references in apps/web/src, got ${verifiedRefs.length}`
  );

  console.warn(
    `✅ public-img-prune passed (preserved=${remainingNonDeviceFiles.length} root assets + devices/, verifiedRefs=${verifiedRefs.length})`
  );
}

main();
