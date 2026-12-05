import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const webRoot = join(here, '../../../..');
const webSrcDir = join(webRoot, 'src');
const scssDir = join(here, '../scss');
const bootstrapScssPath = join(scssDir, 'bootstrap.scss');
const customScssPath = join(scssDir, '_custom.scss');
const themeScssPath = join(scssDir, '_theme.scss');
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
  const customScssRaw = readFileSync(customScssPath, 'utf8');
  const themeScssRaw = readFileSync(themeScssPath, 'utf8');
  const selfSrc = readFileSync(fileURLToPath(import.meta.url), 'utf8');

  // 0. Zero em-dashes or en-dashes across touched files.
  for (const [label, src] of [
    ['apps/web/package.json', packageJsonRaw],
    ['apps/web/next.config.mjs', nextConfigRaw],
    ['bootstrap.scss', bootstrapScssRaw],
    ['_custom.scss', customScssRaw],
    ['_theme.scss', themeScssRaw],
    ['bootstrap-removal.test.ts', selfSrc],
  ] as const) {
    assert.equal(
      /[\u2013\u2014]/.test(src),
      false,
      `${label} must contain zero em-dashes or en-dashes`
    );
  }

  // 0b. Keep bootstrap.scss raw size under the tightened post-migration cap
  //     (DOS/Rate#2523: 8,026 B -> 7,805 B; DOS/Rate#2546: 7,805 B -> 7,566 B).
  const bootstrapRawBytes = Buffer.byteLength(bootstrapScssRaw, 'utf8');
  assert.ok(
    bootstrapRawBytes <= 7650,
    `bootstrap.scss raw size (${bootstrapRawBytes} B) must stay <= 7,650 B (before 7,805 B -> after 7,566 B)`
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

  // 3. Scan all non-test .css and .scss files across apps/web/src and enforce
  //    zero --bs-* definitions and zero var(--bs-*) references (DOS/Rate#2546).
  const scssFiles = collectScssFiles(scssDir);
  assert.ok(
    scssFiles.length > 0,
    'apps/web/src/app/style/scss must contain .scss files'
  );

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

  const bsDefsByFile = new Map<string, string[]>();
  const bsVarRefsByFile = new Map<string, string[]>();
  const bsTokensByFile = new Map<string, string[]>();
  for (const styleFile of allStyleFiles) {
    const src = readFileSync(styleFile, 'utf8');
    const rel = relative(webRoot, styleFile).split('\\').join('/');
    const defs = [...src.matchAll(/(--bs-[a-zA-Z0-9_-]+)\s*:[^;]*;/g)].map(
      (m) => m[1] ?? ''
    );
    if (defs.length > 0) bsDefsByFile.set(rel, defs);
    const varRefs = [...src.matchAll(/var\(\s*(--bs-[a-zA-Z0-9_-]+)/g)].map(
      (m) => m[1] ?? ''
    );
    if (varRefs.length > 0) bsVarRefsByFile.set(rel, varRefs);
    const allTokens = [...src.matchAll(/--bs-[a-zA-Z0-9_-]+/g)].map(
      (m) => m[0]
    );
    if (allTokens.length > 0) bsTokensByFile.set(rel, allTokens);
  }

  assert.deepEqual(
    [...bsDefsByFile.entries()],
    [],
    `zero --bs-* definitions may exist in apps/web/src: ${JSON.stringify([...bsDefsByFile.entries()])}`
  );
  assert.deepEqual(
    [...bsVarRefsByFile.entries()],
    [],
    `zero var(--bs-*) references may exist in apps/web/src: ${JSON.stringify([...bsVarRefsByFile.entries()])}`
  );
  assert.deepEqual(
    [...bsTokensByFile.entries()],
    [],
    `zero --bs-* tokens may exist in non-test CSS/SCSS files in apps/web/src: ${JSON.stringify([...bsTokensByFile.entries()])}`
  );

  // 4. Verify bootstrap.scss defines :root --rate-* tokens and every var(--rate-*)
  //    in @layer bootstrap-reboot resolves to a defined :root --rate-* token.
  const bootstrapRateDefs = new Set<string>();
  for (const m of bootstrapScssRaw.matchAll(
    /(--rate-[a-zA-Z0-9_-]+)\s*:[^;]*;/g
  )) {
    if (m[1]) bootstrapRateDefs.add(m[1]);
  }
  const expectedBootstrapRateTokens = [
    '--rate-font-sans',
    '--rate-font-mono',
    '--rate-fg-primary',
    '--rate-bg-canvas',
    '--rate-fg-secondary',
    '--rate-heading-color',
    '--rate-link-color-rgb',
    '--rate-link-hover-color-rgb',
    '--rate-code-color',
    '--rate-highlight-color',
    '--rate-highlight-bg',
  ] as const;
  for (const token of expectedBootstrapRateTokens) {
    assert.ok(
      bootstrapRateDefs.has(token),
      `bootstrap.scss :root must define ${token}`
    );
  }
  for (const m of bootstrapScssRaw.matchAll(
    /var\(\s*(--rate-[a-zA-Z0-9_-]+)/g
  )) {
    const token = m[1];
    if (!token) continue;
    assert.ok(
      bootstrapRateDefs.has(token),
      `bootstrap.scss reboot references ${token} which must be defined in bootstrap.scss :root`
    );
  }
  assert.match(
    bootstrapScssRaw,
    /@layer\s+bootstrap-reboot\s*\{/,
    'bootstrap.scss must keep @layer bootstrap-reboot'
  );

  console.warn(
    `✅ bootstrap-removal passed (scanned=${allStyleFiles.length} style files, --bs- defs=0, --bs- refs=0, bootstrap --rate- tokens=${bootstrapRateDefs.size})`
  );
}

main();
