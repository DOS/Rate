import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const webRoot = join(here, '../../../..');
const webSrcDir = join(webRoot, 'src');
const scssDir = join(here, '../scss');
const bootstrapScssPath = join(scssDir, 'bootstrap.scss');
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
  const bootstrapScssRaw = readFileSync(bootstrapScssPath, 'utf8');
  const selfSrc = readFileSync(fileURLToPath(import.meta.url), 'utf8');

  // 0. Zero em-dashes or en-dashes across touched files.
  for (const [label, src] of [
    ['apps/web/package.json', packageJsonRaw],
    ['apps/web/next.config.mjs', nextConfigRaw],
    ['bootstrap.scss', bootstrapScssRaw],
    ['bootstrap-removal.test.ts', selfSrc],
  ] as const) {
    assert.equal(
      /[\u2013\u2014]/.test(src),
      false,
      `${label} must contain zero em-dashes or en-dashes`
    );
  }

  // 0b. Keep bootstrap.scss raw size under the tightened post-pruning cap
  //     (DOS/Rate#2523: 8,026 B -> 7,805 B after pruning 8 unreferenced :root --bs-* defs).
  const bootstrapRawBytes = Buffer.byteLength(bootstrapScssRaw, 'utf8');
  assert.ok(
    bootstrapRawBytes <= 7900,
    `bootstrap.scss raw size (${bootstrapRawBytes} B) must stay <= 7,900 B (before 8,026 B -> after 7,805 B)`
  );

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

  // 4. Scan all non-test .css and .scss files across apps/web/src and enforce:
  //    (a) every var(--bs-*) reference has a matching --bs-*: ...; definition in scss/*.scss
  //    (b) every --bs-* defined in scss/*.scss is referenced by at least one var(--bs-*)
  //    (c) zero --bs-* references exist in CSS/SCSS files outside src/app/style/scss/
  const allStyleFiles = collectStyleFiles(webSrcDir);
  const relStyleFiles = allStyleFiles.map((f) =>
    relative(webRoot, f).split('\\').join('/')
  );
  const migratedModuleFiles = [
    'src/components/elementary/NavigationProgress.module.css',
    'src/app/[locale]/merchants/[id]/merchant-profile.module.css',
  ] as const;
  for (const expected of migratedModuleFiles) {
    assert.ok(
      relStyleFiles.includes(expected),
      `style scan must include ${expected}`
    );
  }

  const referencedBsVars = new Map<string, string[]>();
  const externalBsRefs = new Map<string, string[]>();
  for (const styleFile of allStyleFiles) {
    const src = readFileSync(styleFile, 'utf8');
    const rel = relative(webRoot, styleFile).split('\\').join('/');
    const isScssPartial = rel.startsWith('src/app/style/scss/');
    if (!isScssPartial) {
      const outsideMatches = [...src.matchAll(/--bs-[a-zA-Z0-9_-]+/g)].map(
        (m) => m[0]
      );
      if (outsideMatches.length > 0) {
        externalBsRefs.set(rel, outsideMatches);
      }
    }
    for (const m of src.matchAll(/var\(\s*(--bs-[a-zA-Z0-9_-]+)/g)) {
      const name = m[1];
      if (!name) continue;
      const files = referencedBsVars.get(name) ?? [];
      if (!files.includes(rel)) files.push(rel);
      referencedBsVars.set(name, files);
    }
  }

  for (const expected of migratedModuleFiles) {
    assert.deepEqual(
      externalBsRefs.get(expected) ?? [],
      [],
      `${expected} must have zero --bs- references`
    );
  }
  assert.deepEqual(
    [...externalBsRefs.entries()],
    [],
    `zero --bs- references may exist outside apps/web/src/app/style/scss/: ${JSON.stringify([...externalBsRefs.entries()])}`
  );

  assert.ok(
    referencedBsVars.size > 0,
    'expected at least one var(--bs-*) reference in apps/web/src'
  );
  // Active --bs-* definitions upper bound (DOS/Rate#2523: 26 -> 16).
  // The 10 pruned vars (--bs-white, --bs-primary, --bs-secondary, --bs-dark,
  // --bs-primary-bg-subtle, --bs-link-color, --bs-link-hover-color,
  // --bs-border-color, --bs-nav-color, --bs-muted) were migrated to native
  // --rate-* tokens or explicit values in _custom.scss and style.scss.
  assert.ok(
    definedBsVars.size <= 16,
    `active --bs-* definitions (${definedBsVars.size}) must stay <= 16 (26 -> 16 after DOS/Rate#2523)`
  );
  for (const [varName, files] of referencedBsVars.entries()) {
    assert.ok(
      definedBsVars.has(varName),
      `${varName} referenced in ${files.join(', ')} must be defined in apps/web/src/app/style/scss/*.scss`
    );
    assert.deepEqual(
      files,
      ['src/app/style/scss/bootstrap.scss'],
      `${varName} must only be referenced inside bootstrap.scss reboot (found in ${files.join(', ')})`
    );
  }

  const deadBsVars = [...definedBsVars].filter(
    (varName) => !referencedBsVars.has(varName)
  );
  assert.deepEqual(
    deadBsVars,
    [],
    `every --bs-* defined in apps/web/src/app/style/scss/*.scss must be referenced via var(--bs-*) (dead: ${deadBsVars.join(', ')})`
  );

  console.warn(
    `bootstrap-removal: ok (scanned=${allStyleFiles.length} style files, defined=${definedBsVars.size} --bs- vars, referenced=${referencedBsVars.size}, dead=0)`
  );
}

main();
