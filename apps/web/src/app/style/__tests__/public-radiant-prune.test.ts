import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const selfPath = fileURLToPath(import.meta.url);
const webRoot = join(here, '../../../..');
const repoRoot = join(webRoot, '../..');
const appsDir = join(repoRoot, 'apps');
const publicDir = join(webRoot, 'public');

const PRUNED_DIRS = [
  'company',
  'images',
  'individual-investors',
  'investors',
  'linked-avatars',
  'logo-cloud',
  'logo-cluster',
  'logo-timeline',
  'map',
  'team',
  'testimonials',
] as const;

const PRUNED_ROOT_SVGS = [
  'dot-texture.svg',
  'file.svg',
  'globe.svg',
  'next.svg',
  'vercel.svg',
  'window.svg',
] as const;

const PRUNED_FILENAMES = [
  'loading.gif',
  'dot-texture.svg',
  'file.svg',
  'globe.svg',
  'next.svg',
  'vercel.svg',
  'window.svg',
  'alicia-bell.jpg',
  'anna-roberts.jpg',
  'benjamin-russel.jpg',
  'emma-dorsey.jpg',
  'jenny-wilson.jpg',
  'kristin-watson.jpg',
  'deccel.svg',
  'remington-schwartz.svg',
  'customer.jpg',
  'manager.jpg',
  'laravel.svg',
  'savvycal.svg',
  'statamic.svg',
  'transistor.svg',
  'tuple.svg',
  'career-builder.svg',
  'dribbble.svg',
  'glassdoor.svg',
  'linkedin.svg',
  'upwork.svg',
  'we-work-remotely.svg',
  'adobe-creative-cloud.svg',
  'asana.svg',
  'basecamp.svg',
  'discord.svg',
  'gmail.svg',
  'google-calendar.svg',
  'google-drive.svg',
  'hubspot.svg',
  'loom.svg',
  'microsoft-teams.svg',
  'slack.svg',
  'zoom.svg',
  'celeste-vandermark.jpg',
  'courtney-henry.jpg',
  'dries-vincent.jpg',
  'emily-selman.jpg',
  'leonard-krasner.jpg',
  'marcus-eldridge.jpg',
  'michael-foster.jpg',
  'nolan-sheffield.jpg',
  'whitney-francis.jpg',
  'amy-chase.jpg',
  'conor-neville.jpg',
  'dillon-lenora.jpg',
  'harriet-arron.jpg',
  'tina-yards.jpg',
  'veronica-winton.jpg',
] as const;

const SKIP_DIR_NAMES = new Set([
  'node_modules',
  '.next',
  '.turbo',
  'dist',
  'coverage',
  'build',
]);

const TEXT_FILE_RE =
  /\.(tsx?|jsx?|mjs|cjs|json|css|scss|md|mdx|yml|yaml|html|txt)$/i;

function collectAppFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (SKIP_DIR_NAMES.has(entry.name)) continue;
      if (full === join(publicDir, 'img')) continue;
      out.push(...collectAppFiles(full));
    } else if (
      entry.isFile() &&
      full !== selfPath &&
      TEXT_FILE_RE.test(entry.name)
    ) {
      out.push(full);
    }
  }
  return out;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function main() {
  console.warn(
    'Testing pruned Radiant template and starter public assets (DOS/Rate#2577)'
  );

  const selfSrc = readFileSync(selfPath, 'utf8');
  assert.equal(
    /[\u2013\u2014]/.test(selfSrc),
    false,
    'public-radiant-prune.test.ts must contain zero em-dashes or en-dashes'
  );

  // 1. Pruned Radiant template directories and starter SVGs must stay absent.
  for (const dirName of PRUNED_DIRS) {
    assert.equal(
      existsSync(join(publicDir, dirName)),
      false,
      `apps/web/public/${dirName} must remain removed`
    );
  }
  for (const svgName of PRUNED_ROOT_SVGS) {
    assert.equal(
      existsSync(join(publicDir, svgName)),
      false,
      `apps/web/public/${svgName} must remain removed`
    );
  }

  // Active root favicon and .gitkeep stay intact.
  assert.equal(
    existsSync(join(publicDir, 'favicon.ico')),
    true,
    'apps/web/public/favicon.ico must be preserved'
  );
  assert.equal(
    existsSync(join(publicDir, '.gitkeep')),
    true,
    'apps/web/public/.gitkeep must be preserved'
  );

  // 2. Source/config/docs under apps/ must not reference removed public paths.
  const dirPrefixes = PRUNED_DIRS.filter((d) => d !== 'images').map(
    escapeRegExp
  );
  const brokenRefChecks: ReadonlyArray<readonly [string, RegExp]> = [
    [
      'removed Radiant public directory path',
      new RegExp(
        `(?:public|['"\`]|url\\s*\\()/(?:${dirPrefixes.join('|')})/[^\\s'"\`)]*`
      ),
    ],
    [
      'removed public/images/loading.gif path',
      /(?:public|['"`]|url\s*\()\/images\/loading\.gif\b/,
    ],
    [
      'removed numbered demo asset under company/ or map/',
      /(?:^|['"`/])(?:company|map)\/[1-5]\.jpg\b/,
    ],
    [
      'removed starter or Radiant asset filename',
      new RegExp(
        `(?:^|[/'"\`\\s(])(?:${PRUNED_FILENAMES.map(escapeRegExp).join('|')})(?=$|['"\`\\s)?#])`
      ),
    ],
  ];

  const appFiles = collectAppFiles(appsDir);
  assert.ok(
    appFiles.length > 0,
    'apps/ scan must discover source, config, and docs files'
  );

  const violations: string[] = [];
  for (const file of appFiles) {
    const src = readFileSync(file, 'utf8');
    const rel = relative(repoRoot, file).split('\\').join('/');
    for (const [label, pattern] of brokenRefChecks) {
      const match = src.match(pattern);
      if (match) {
        violations.push(`${rel}: ${label} (${match[0]})`);
      }
    }
  }

  assert.deepEqual(
    violations,
    [],
    `Found broken references to pruned public assets:\n${violations.join('\n')}`
  );

  console.warn(
    `✅ public-radiant-prune passed (prunedDirs=${PRUNED_DIRS.length}, prunedSvgs=${PRUNED_ROOT_SVGS.length}, scannedAppFiles=${appFiles.length}, violations=0)`
  );
}

main();
