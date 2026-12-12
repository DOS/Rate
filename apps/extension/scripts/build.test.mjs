import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { validateDistForWebStore } from './pack.mjs';
import {
  DEFAULT_ICON_SIZES,
  DEFAULT_ROOT_DIR,
  MAX_ICON_SIZE,
  assertPlainSafeObject,
  buildExtension,
  ensureDir,
  hasControlCharOrNull,
  hasLoneSurrogate,
  isForbiddenObjectKey,
  isMainModule,
  isPositiveSafeInt,
  resolveWithinRoot,
  safeReadOwnProperty,
  truncateSurrogateSafe,
  validateEntryPoints,
  validateIconSizes,
  validateManifestObject,
  validateManifestPackageVersionParity,
  validateRelativePath,
  validateSafePath,
} from './build.mjs';

test('isMainModule matches exact file URL and rejects malformed argv entries', () => {
  const scriptPath = path.resolve('apps/extension/scripts/build.mjs');
  const scriptUrl = pathToFileURL(scriptPath).href;
  assert.equal(isMainModule(scriptUrl, scriptPath), true);
  assert.equal(isMainModule(scriptUrl, path.resolve('other.mjs')), false);
  assert.equal(isMainModule(scriptUrl, undefined), false);
  assert.equal(isMainModule(scriptUrl, ''), false);
  assert.equal(isMainModule(scriptUrl, '   '), false);
  assert.equal(isMainModule(scriptUrl, 'build\0.mjs'), false);
  assert.equal(isMainModule(scriptUrl, 'build\ud800.mjs'), false);
  assert.equal(isMainModule(null, scriptPath), false);
});

test('surrogate and control character helpers detect bad code units safely', () => {
  assert.equal(hasLoneSurrogate('hello'), false);
  assert.equal(hasLoneSurrogate('Rate \ud83d\ude00'), false);
  assert.equal(hasLoneSurrogate('lone-high-\ud800'), true);
  assert.equal(hasLoneSurrogate('lone-low-\udfff'), true);
  assert.equal(hasLoneSurrogate(123), false);

  assert.equal(hasControlCharOrNull('normal/path.ts'), false);
  assert.equal(hasControlCharOrNull('bad\0path'), true);
  assert.equal(hasControlCharOrNull('bad\npath'), true);
  assert.equal(hasControlCharOrNull('bad\x7fpath'), true);
  assert.equal(hasControlCharOrNull(null), false);
});

test('truncateSurrogateSafe avoids splitting UTF-16 surrogate pairs and rejects bad limits', () => {
  const emojiText = 'ab\ud83d\ude00cd';
  assert.equal(truncateSurrogateSafe(emojiText, 3), 'ab...');
  assert.equal(hasLoneSurrogate(truncateSurrogateSafe(emojiText, 3)), false);
  assert.equal(truncateSurrogateSafe(emojiText, 4), 'ab\ud83d\ude00...');
  assert.equal(truncateSurrogateSafe('short', 12), 'short');

  for (const bad of [-0, 0, -5, NaN, Infinity, -Infinity, 1.5, Number.MAX_SAFE_INTEGER + 1, '5']) {
    assert.throws(() => truncateSurrogateSafe('abc', bad), RangeError);
  }
});

test('isPositiveSafeInt rejects -0, zero, negatives, NaN, Infinity, floats, and unsafe ints', () => {
  assert.equal(isPositiveSafeInt(1), true);
  assert.equal(isPositiveSafeInt(128), true);
  assert.equal(isPositiveSafeInt(Number.MAX_SAFE_INTEGER), true);

  for (const bad of [
    -0,
    0,
    -1,
    NaN,
    Infinity,
    -Infinity,
    1.25,
    Number.MAX_SAFE_INTEGER + 1,
    '16',
    null,
    undefined,
  ]) {
    assert.equal(isPositiveSafeInt(bad), false, `expected false for ${String(bad)}`);
  }
});

test('path guards block traversal, absolute escapes, control chars, NUL bytes, and lone surrogates', () => {
  const root = path.resolve('/tmp/ext-root');
  assert.equal(
    resolveWithinRoot(root, 'icons/icon-16.png'),
    path.join(root, 'icons', 'icon-16.png')
  );
  assert.equal(
    resolveWithinRoot(root, '.', 'self', { allowEqual: true }),
    root
  );

  for (const bad of [
    '../outside.txt',
    'icons/../../outside.txt',
    '/etc/passwd',
    '',
    '   ',
    'icons/bad\0.png',
    'icons/bad\x1f.png',
    'icons/bad\ud800.png',
    null,
    42,
  ]) {
    assert.throws(() => resolveWithinRoot(root, bad, 'target'));
  }

  assert.throws(() => resolveWithinRoot(root, '.', 'same'));
  assert.throws(() => validateSafePath('', 'p'));
  assert.throws(() => validateSafePath('a\0b', 'p'));
  assert.throws(() => validateSafePath('a\udc00b', 'p'));

  assert.equal(validateRelativePath('icons/icon-16.png'), 'icons/icon-16.png');
  for (const badRel of [
    '/abs/path.png',
    '\\win\\path.png',
    'a\\b.png',
    '../escape.png',
    './dot.png',
    'a//b.png',
  ]) {
    assert.throws(() => validateRelativePath(badRel));
  }
});

test('prototype pollution, revoked proxies, and throwing getters are rejected', () => {
  for (const key of ['__proto__', 'constructor', 'prototype']) {
    assert.equal(isForbiddenObjectKey(key), true);
  }
  assert.equal(isForbiddenObjectKey('icons'), false);

  const polluted = JSON.parse('{"__proto__": {"polluted": true}}');
  assert.throws(() => assertPlainSafeObject(polluted, 'polluted'), /forbidden prototype key/);

  const withConstructor = Object.create(null);
  withConstructor.constructor = 'bad';
  assert.throws(() => assertPlainSafeObject(withConstructor, 'obj'), /forbidden prototype key/);

  const { proxy, revoke } = Proxy.revocable({ a: 1 }, {});
  revoke();
  assert.throws(() => assertPlainSafeObject(proxy, 'revoked'), /not inspectable/);
  assert.throws(() => safeReadOwnProperty(proxy, 'a', 'revoked'), /Failed reading/);

  const throwingObj = {};
  Object.defineProperty(throwingObj, 'rootDir', {
    enumerable: true,
    get() {
      throw new Error('getter boom');
    },
  });
  assert.throws(
    () => safeReadOwnProperty(throwingObj, 'rootDir', 'options'),
    /Failed reading options\.rootDir: getter boom/
  );
});

test('validateIconSizes rejects invalid bounds, duplicates, and throwing getters', () => {
  assert.deepEqual(validateIconSizes(DEFAULT_ICON_SIZES), [16, 48, 128]);
  assert.throws(() => validateIconSizes([]), TypeError);
  assert.throws(() => validateIconSizes('16'), TypeError);
  assert.throws(() => validateIconSizes([16, 16]), /Duplicate icon size/);

  for (const badSize of [
    -0,
    0,
    -16,
    NaN,
    Infinity,
    16.5,
    MAX_ICON_SIZE + 1,
    Number.MAX_SAFE_INTEGER + 1,
  ]) {
    assert.throws(() => validateIconSizes([badSize]), RangeError);
  }

  const throwingArr = [16];
  Object.defineProperty(throwingArr, 0, {
    get() {
      throw new Error('icon getter failed');
    },
  });
  assert.throws(() => validateIconSizes(throwingArr), /Failed reading iconSizes\[0\]/);
});

test('validateManifestObject validates MV3 structure and rejects tampered manifests', () => {
  const valid = {
    manifest_version: 3,
    name: '__MSG_extName__',
    version: '2.0.0',
    icons: {
      16: 'icons/icon-16.png',
      48: 'icons/icon-48.png',
      128: 'icons/icon-128.png',
    },
  };
  assert.equal(validateManifestObject(valid), valid);

  assert.throws(() => validateManifestObject({ ...valid, manifest_version: 2 }), RangeError);
  assert.throws(() => validateManifestObject({ ...valid, manifest_version: -0 }), RangeError);
  assert.throws(() => validateManifestObject({ ...valid, manifest_version: NaN }), RangeError);
  assert.throws(() => validateManifestObject({ ...valid, name: 'bad\0name' }));
  assert.throws(() => validateManifestObject({ ...valid, version: '2.0.\ud800' }));
  assert.throws(() =>
    validateManifestObject({ ...valid, icons: { 16: '../escape.png' } })
  );
  assert.throws(() =>
    validateManifestObject(JSON.parse('{"manifest_version":3,"name":"x","version":"1","__proto__":{}}'))
  );
});

test('validateEntryPoints rejects escapes and forbidden keys', () => {
  const srcRoot = path.resolve('/tmp/ext/src');
  const valid = validateEntryPoints(
    { 'background/service-worker': path.join(srcRoot, 'background', 'service-worker.ts') },
    srcRoot
  );
  assert.equal(
    valid['background/service-worker'],
    path.join(srcRoot, 'background', 'service-worker.ts')
  );

  assert.throws(() => validateEntryPoints({}, srcRoot), /must not be empty/);
  assert.throws(() =>
    validateEntryPoints(
      { '../escape': path.join(srcRoot, 'background', 'service-worker.ts') },
      srcRoot
    )
  );
  assert.throws(() =>
    validateEntryPoints(
      { 'background/service-worker': path.resolve('/tmp/ext/outside.ts') },
      srcRoot
    )
  );
});

test('ensureDir enforces optional rootGuardDir', () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ext-build-dir-'));
  try {
    const nested = path.join(tmpRoot, 'a', 'b');
    assert.equal(ensureDir(nested, tmpRoot), nested);
    assert.equal(fs.existsSync(nested), true);
    assert.throws(() => ensureDir(path.join(tmpRoot, '..', 'escape'), tmpRoot));
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('buildExtension builds into isolated temp root without touching repo dist', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ext-build-test-'));
  try {
    fs.mkdirSync(path.join(tmpRoot, 'assets', 'icons'), { recursive: true });
    fs.mkdirSync(path.join(tmpRoot, 'src', '_locales', 'vi'), { recursive: true });
    fs.mkdirSync(path.join(tmpRoot, 'src', 'background'), { recursive: true });
    fs.mkdirSync(path.join(tmpRoot, 'src', 'sidepanel'), { recursive: true });
    fs.mkdirSync(path.join(tmpRoot, 'src', 'onboarding'), { recursive: true });
    fs.mkdirSync(path.join(tmpRoot, 'src', 'content'), { recursive: true });

    fs.writeFileSync(
      path.join(tmpRoot, 'manifest.json'),
      JSON.stringify({
        manifest_version: 3,
        name: 'Test Ext',
        version: '1.0.0',
        icons: { 16: 'icons/icon-16.png' },
      })
    );
    fs.writeFileSync(
      path.join(tmpRoot, 'package.json'),
      JSON.stringify({ name: '@repo/extension', version: '1.0.0' })
    );
    fs.writeFileSync(path.join(tmpRoot, 'assets', 'icons', 'icon-16.png'), 'png16');
    fs.writeFileSync(
      path.join(tmpRoot, 'src', '_locales', 'vi', 'messages.json'),
      '{"extName":{"message":"Rate"}}'
    );
    fs.writeFileSync(path.join(tmpRoot, 'src', 'sidepanel', 'sidepanel.html'), '<html></html>');
    fs.writeFileSync(path.join(tmpRoot, 'src', 'onboarding', 'onboarding.html'), '<html></html>');

    const esbuildCalls = [];
    const logs = [];
    const result = await buildExtension({
      rootDir: tmpRoot,
      iconSizes: [16],
      esbuildBuild: async (cfg) => {
        esbuildCalls.push(cfg);
      },
      logger: { log: (msg) => logs.push(msg) },
    });

    assert.equal(result.distDir, path.join(tmpRoot, 'dist'));
    assert.equal(fs.existsSync(path.join(tmpRoot, 'dist', 'manifest.json')), true);
    assert.equal(fs.existsSync(path.join(tmpRoot, 'dist', 'icons', 'icon-16.png')), true);
    assert.equal(
      fs.existsSync(path.join(tmpRoot, 'dist', '_locales', 'vi', 'messages.json')),
      true
    );
    assert.equal(
      fs.existsSync(path.join(tmpRoot, 'dist', 'sidepanel', 'sidepanel.html')),
      true
    );
    assert.equal(
      fs.existsSync(path.join(tmpRoot, 'dist', 'onboarding', 'onboarding.html')),
      true
    );
    assert.equal(esbuildCalls.length, 2);
    assert.equal(esbuildCalls[0].format, 'esm');
    assert.equal(esbuildCalls[1].format, 'iife');
    assert.equal(logs.length, 1);

    await assert.rejects(
      () => buildExtension({ rootDir: tmpRoot, distDir: tmpRoot }),
      /strictly inside rootDir/
    );
    await assert.rejects(
      () => buildExtension({ rootDir: tmpRoot, distDir: path.join(tmpRoot, '..', 'escape') }),
      /strictly inside rootDir/
    );
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('validateDistForWebStore accepts clean MV3 dist and rejects forbidden files or fake PNGs', () => {
  const tmpDist = fs.mkdtempSync(path.join(os.tmpdir(), 'rate-ext-pack-test-'));
  try {
    fs.mkdirSync(path.join(tmpDist, 'icons'), { recursive: true });
    fs.mkdirSync(path.join(tmpDist, 'background'), { recursive: true });
    for (const loc of ['vi', 'en', 'cs']) {
      fs.mkdirSync(path.join(tmpDist, '_locales', loc), { recursive: true });
      fs.writeFileSync(
        path.join(tmpDist, '_locales', loc, 'messages.json'),
        '{"extName":{"message":"Rate.vn"}}'
      );
    }
    fs.writeFileSync(
      path.join(tmpDist, 'manifest.json'),
      JSON.stringify({
        manifest_version: 3,
        version: '2.0.1',
        icons: { 16: 'icons/icon-16.png' },
        background: { service_worker: 'background/service-worker.js' },
      })
    );
    fs.writeFileSync(
      path.join(tmpDist, 'icons', 'icon-16.png'),
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00])
    );
    fs.writeFileSync(
      path.join(tmpDist, 'background', 'service-worker.js'),
      'export {};'
    );

    const ok = validateDistForWebStore(tmpDist);
    assert.equal(ok.version, '2.0.1');
    assert.ok(ok.files.includes('manifest.json'));

    const envPath = path.join(tmpDist, '.env');
    fs.writeFileSync(envPath, 'SECRET=1');
    assert.throws(() => validateDistForWebStore(tmpDist), /Forbidden file/);
    fs.rmSync(envPath);

    const mapPath = path.join(tmpDist, 'background', 'service-worker.js.map');
    fs.writeFileSync(mapPath, '{}');
    assert.throws(() => validateDistForWebStore(tmpDist), /Forbidden source\/map/);
    fs.rmSync(mapPath);

    fs.writeFileSync(path.join(tmpDist, 'icons', 'icon-16.png'), 'not-a-png');
    assert.throws(() => validateDistForWebStore(tmpDist), /not a valid PNG/);
  } finally {
    fs.rmSync(tmpDist, { recursive: true, force: true });
  }
});

test('validateManifestPackageVersionParity enforces exact version match and rejects malformed inputs', () => {
  assert.equal(
    validateManifestPackageVersionParity(
      { version: '2.0.1' },
      { version: '2.0.1' }
    ),
    '2.0.1'
  );
  assert.throws(
    () =>
      validateManifestPackageVersionParity(
        { version: '2.0.1' },
        { version: '2.1.0' }
      ),
    /Version mismatch between package\.json \(2\.1\.0\) and manifest\.json \(2\.0\.1\)/
  );
  assert.throws(
    () => validateManifestPackageVersionParity({ version: '2.0.1' }, {}),
    TypeError
  );
  assert.throws(
    () =>
      validateManifestPackageVersionParity(
        { version: '2.0.1' },
        JSON.parse('{"version":"2.0.1","__proto__":{}}')
      ),
    /forbidden prototype key/
  );
});

test('buildExtension rejects mismatched or malformed package.json version', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ext-parity-fail-'));
  try {
    fs.mkdirSync(path.join(tmpRoot, 'assets', 'icons'), { recursive: true });
    fs.mkdirSync(path.join(tmpRoot, 'src', '_locales', 'vi'), {
      recursive: true,
    });
    fs.mkdirSync(path.join(tmpRoot, 'src', 'sidepanel'), { recursive: true });
    fs.mkdirSync(path.join(tmpRoot, 'src', 'onboarding'), { recursive: true });

    fs.writeFileSync(
      path.join(tmpRoot, 'manifest.json'),
      JSON.stringify({
        manifest_version: 3,
        name: 'Test Ext',
        version: '2.0.1',
        icons: { 16: 'icons/icon-16.png' },
      })
    );
    fs.writeFileSync(
      path.join(tmpRoot, 'package.json'),
      JSON.stringify({ name: '@repo/extension', version: '2.0.0' })
    );

    await assert.rejects(
      () =>
        buildExtension({
          rootDir: tmpRoot,
          iconSizes: [16],
          esbuildBuild: async () => {},
          logger: { log: () => {} },
        }),
      /Version mismatch between package\.json \(2\.0\.0\) and manifest\.json \(2\.0\.1\)/
    );

    fs.writeFileSync(path.join(tmpRoot, 'package.json'), '{bad json');
    await assert.rejects(
      () =>
        buildExtension({
          rootDir: tmpRoot,
          iconSizes: [16],
          esbuildBuild: async () => {},
          logger: { log: () => {} },
        }),
      /Invalid package\.json/
    );

    fs.rmSync(path.join(tmpRoot, 'package.json'));
    await assert.rejects(
      () =>
        buildExtension({
          rootDir: tmpRoot,
          iconSizes: [16],
          esbuildBuild: async () => {},
          logger: { log: () => {} },
        }),
      /ENOENT/
    );
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('workspace extension version parity holds across package.json, manifest.json, built dist, store doc, and service-worker.ts', async () => {
  const semverRe = /^\d+\.\d+\.\d+(?:\.\d+)?$/;
  const pkg = JSON.parse(
    fs.readFileSync(path.join(DEFAULT_ROOT_DIR, 'package.json'), 'utf8')
  );
  const manifest = JSON.parse(
    fs.readFileSync(path.join(DEFAULT_ROOT_DIR, 'manifest.json'), 'utf8')
  );

  assert.match(pkg.version, semverRe);
  assert.match(manifest.version, semverRe);
  assert.equal(
    validateManifestPackageVersionParity(manifest, pkg),
    manifest.version
  );

  // Verify buildExtension preserves exact version parity into dist/manifest.json
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ext-parity-build-'));
  try {
    fs.mkdirSync(path.join(tmpRoot, 'assets', 'icons'), { recursive: true });
    fs.mkdirSync(path.join(tmpRoot, 'src', '_locales', 'vi'), {
      recursive: true,
    });
    fs.mkdirSync(path.join(tmpRoot, 'src', 'sidepanel'), { recursive: true });
    fs.mkdirSync(path.join(tmpRoot, 'src', 'onboarding'), { recursive: true });

    fs.copyFileSync(
      path.join(DEFAULT_ROOT_DIR, 'manifest.json'),
      path.join(tmpRoot, 'manifest.json')
    );
    fs.copyFileSync(
      path.join(DEFAULT_ROOT_DIR, 'package.json'),
      path.join(tmpRoot, 'package.json')
    );
    fs.writeFileSync(
      path.join(tmpRoot, 'assets', 'icons', 'icon-16.png'),
      'png16'
    );
    fs.writeFileSync(
      path.join(tmpRoot, 'src', '_locales', 'vi', 'messages.json'),
      '{"extName":{"message":"Rate.vn"}}'
    );
    fs.writeFileSync(
      path.join(tmpRoot, 'src', 'sidepanel', 'sidepanel.html'),
      '<html></html>'
    );
    fs.writeFileSync(
      path.join(tmpRoot, 'src', 'onboarding', 'onboarding.html'),
      '<html></html>'
    );

    const built = await buildExtension({
      rootDir: tmpRoot,
      iconSizes: [16],
      esbuildBuild: async () => {},
      logger: { log: () => {} },
    });
    const builtDistManifest = JSON.parse(
      fs.readFileSync(path.join(built.distDir, 'manifest.json'), 'utf8')
    );
    assert.equal(builtDistManifest.version, manifest.version);
    assert.equal(builtDistManifest.version, pkg.version);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }

  // Keep store listing metadata aligned with exact manifest version
  const storeDoc = fs.readFileSync(
    path.join(DEFAULT_ROOT_DIR, 'CHROMEWEBSTORE.md'),
    'utf8'
  );
  const currentVersionMatch = storeDoc.match(
    /^- \*\*Current Version:\*\*[ \t]*([^\r\n]+)$/m
  );
  assert.ok(
    currentVersionMatch,
    'Expected CHROMEWEBSTORE.md to declare "- **Current Version:** <version>"'
  );
  assert.equal(
    currentVersionMatch[1].trim(),
    manifest.version,
    `Expected CHROMEWEBSTORE.md Current Version to equal ${manifest.version}`
  );

  // Verify service-worker.ts derives X-Rate-Extension-Version strictly from EXTENSION_VERSION (manifest-backed, no hardcoded release semver fallback)
  const workerSource = fs.readFileSync(
    path.join(DEFAULT_ROOT_DIR, 'src', 'background', 'service-worker.ts'),
    'utf8'
  );
  assert.ok(
    workerSource.includes('chrome.runtime.getManifest().version'),
    'service-worker.ts must read chrome.runtime.getManifest().version'
  );
  const allHeaderMatches =
    workerSource.match(/'X-Rate-Extension-Version'\s*:/g) ?? [];
  const unifiedHeaderMatches =
    workerSource.match(
      /'X-Rate-Extension-Version'\s*:\s*EXTENSION_VERSION\s*(?=,|\}|$)/gm
    ) ?? [];
  assert.ok(
    unifiedHeaderMatches.length >= 3,
    `Expected >= 3 unified X-Rate-Extension-Version headers, found ${unifiedHeaderMatches.length}`
  );
  assert.equal(
    allHeaderMatches.length,
    unifiedHeaderMatches.length,
    'Every X-Rate-Extension-Version header in service-worker.ts must use EXTENSION_VERSION'
  );
  assert.ok(
    !/getManifest\(\)\?\.version\s*\|\|\s*['"]\d+\.\d+\.\d+['"]/.test(
      workerSource
    ),
    'service-worker.ts must not hardcode a release semver fallback for getManifest().version'
  );
});
