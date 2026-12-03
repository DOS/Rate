import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const webRoot = join(here, '../../../..');
const webSrcDir = join(webRoot, 'src');
const scssDir = join(here, '../scss');
const packageJsonPath = join(webRoot, 'package.json');
const nextConfigPath = join(webRoot, 'next.config.mjs');

function collectStyleFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === '__tests__' || entry.name === 'node_modules') continue;
      out.push(...collectStyleFiles(full));
    } else if (
      /\.(scss|css)$/.test(entry.name) &&
      !/\.test\./.test(entry.name)
    ) {
      out.push(full);
    }
  }
  return out;
}

function collectScssFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isFile() && entry.name.endsWith('.scss')) {
      out.push(full);
    }
  }
  return out;
}

function main() {
  console.warn(
    'Testing Bootstrap npm dependency removal and CSS custom property integrity (DOS/Rate#2449)'
  );

  const packageJsonRaw = readFileSync(packageJsonPath, 'utf8');
  const nextConfigRaw = readFileSync(nextConfigPath, 'utf8');
  const selfSrc = readFileSync(fileURLToPath(import.meta.url), 'utf8');

  // 0. Zero em-dashes or en-dashes across touched files.
  for (const [label, src] of [
    ['apps/web/package.json', packageJsonRaw],
    ['apps/web/next.config.mjs', nextConfigRaw],
    ['bootstrap-removal.test.ts', selfSrc],
  ] as const) {
    assert.equal(
      /[\u2013\u2014]/.test(src),
      false,
      `${label} must contain zero em-dashes or en-dashes`
    );
  }

  // 1. apps/web/package.json has zero bootstrap dependency in dependencies or devDependencies.
  const pkg = JSON.parse(packageJsonRaw) as {
    dependencies?: Record<string, string>;
    devDependencies?: Record<string, string>;
  };
  assert.equal(
    'bootstrap' in (pkg.dependencies ?? {}),
    false,
    'apps/web/package.json dependencies must not include bootstrap'
  );
  assert.equal(
    'bootstrap' in (pkg.devDependencies ?? {}),
    false,
    'apps/web/package.json devDependencies must not include bootstrap'
  );

  // 2. apps/web/next.config.mjs does not reference node_modules/bootstrap.
  assert.equal(
    nextConfigRaw.includes('node_modules/bootstrap'),
    false,
    'apps/web/next.config.mjs must not reference node_modules/bootstrap'
  );

  // 3. Collect all --bs-* definitions from apps/web/src/app/style/scss/*.scss.
  const definedBsVars = new Set<string>();
  const scssFiles = collectScssFiles(scssDir);
  assert.ok(
    scssFiles.length > 0,
    'apps/web/src/app/style/scss must contain .scss files'
  );
  for (const scssFile of scssFiles) {
    const src = readFileSync(scssFile, 'utf8');
    for (const m of src.matchAll(/(--bs-[a-zA-Z0-9_-]+)\s*:[^;]*;/g)) {
      if (m[1]) definedBsVars.add(m[1]);
    }
  }

  // 4. Scan all non-test .css and .scss files across apps/web/src and assert every
  //    var(--bs-*) reference has a matching --bs-*: ...; definition in scss/*.scss.
  const allStyleFiles = collectStyleFiles(webSrcDir);
  const relStyleFiles = allStyleFiles.map((f) =>
    relative(webRoot, f).split('\\').join('/')
  );
  for (const expected of [
    'src/components/elementary/NavigationProgress.module.css',
    'src/app/[locale]/merchants/[id]/merchant-profile.module.css',
  ]) {
    assert.ok(
      relStyleFiles.includes(expected),
      `style scan must include ${expected}`
    );
  }

  const referencedBsVars = new Map<string, string[]>();
  for (const styleFile of allStyleFiles) {
    const src = readFileSync(styleFile, 'utf8');
    const rel = relative(webRoot, styleFile).split('\\').join('/');
    for (const m of src.matchAll(/var\(\s*(--bs-[a-zA-Z0-9_-]+)/g)) {
      const name = m[1];
      if (!name) continue;
      const files = referencedBsVars.get(name) ?? [];
      if (!files.includes(rel)) files.push(rel);
      referencedBsVars.set(name, files);
    }
  }

  assert.ok(
    referencedBsVars.size > 0,
    'expected at least one var(--bs-*) reference in apps/web/src'
  );
  for (const [varName, files] of referencedBsVars.entries()) {
    assert.ok(
      definedBsVars.has(varName),
      `${varName} referenced in ${files.join(', ')} must be defined in apps/web/src/app/style/scss/*.scss`
    );
  }

  console.warn(
    `bootstrap-removal: ok (scanned=${allStyleFiles.length} style files, defined=${definedBsVars.size} --bs- vars, referenced=${referencedBsVars.size})`
  );
}

main();
