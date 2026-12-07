import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const ckConfig = require('./build-ck-config.js');

const {
  DEFAULT_MAX_VARS,
  assertPlainSafeObject,
  buildCkConfig,
  extractColorVars,
  extractFontSizeVars,
  hasControlCharOrNull,
  hasLoneSurrogate,
  isForbiddenObjectKey,
  isMainModule,
  isPositiveSafeInt,
  resolveWithinRoot,
  safeReadOwnProperty,
  truncateSurrogateSafe,
  validateCssInput,
  validateMaxVars,
  validateSafePath,
} = ckConfig;

test('isMainModule returns false when imported by test runner', () => {
  const fakeA = {};
  const fakeB = {};
  assert.equal(isMainModule(fakeA, fakeA), true);
  assert.equal(isMainModule(fakeA, fakeB), false);
  assert.equal(isMainModule(null, fakeA), false);
  assert.equal(isMainModule(undefined, fakeA), false);
});

test('surrogate, control char, and truncation helpers handle edge inputs safely', () => {
  assert.equal(hasLoneSurrogate('--color-primary: #fff;'), false);
  assert.equal(hasLoneSurrogate('/* \ud83c\udfa8 */'), false);
  assert.equal(hasLoneSurrogate('bad\ud800css'), true);
  assert.equal(hasLoneSurrogate('bad\udfffcss'), true);

  assert.equal(hasControlCharOrNull('src/theme.css'), false);
  assert.equal(hasControlCharOrNull('src/theme\0.css'), true);
  assert.equal(hasControlCharOrNull('src/theme\x1b.css'), true);

  const sample = 'ab\ud83c\udfa8cd';
  assert.equal(truncateSurrogateSafe(sample, 3), 'ab...');
  assert.equal(hasLoneSurrogate(truncateSurrogateSafe(sample, 3)), false);
  assert.equal(truncateSurrogateSafe(sample, 4), 'ab\ud83c\udfa8...');
  assert.throws(() => truncateSurrogateSafe('abc', -0), RangeError);
  assert.throws(() => truncateSurrogateSafe('abc', Infinity), RangeError);
});

test('numeric bounds reject -0, zero, negatives, NaN, Infinity, floats, and unsafe ints', () => {
  assert.equal(isPositiveSafeInt(1), true);
  assert.equal(validateMaxVars(DEFAULT_MAX_VARS), DEFAULT_MAX_VARS);
  for (const bad of [-0, 0, -1, NaN, Infinity, -Infinity, 2.5, Number.MAX_SAFE_INTEGER + 1, '10']) {
    assert.equal(isPositiveSafeInt(bad), false);
    assert.throws(() => validateMaxVars(bad), RangeError);
  }
});

test('path guards block traversal, control chars, NUL bytes, and lone surrogates', () => {
  const root = path.resolve('/tmp/ds-root');
  assert.equal(
    resolveWithinRoot(root, 'dist/ckeditor-color-config.json'),
    path.join(root, 'dist', 'ckeditor-color-config.json')
  );
  assert.equal(
    resolveWithinRoot(root, path.join(root, 'src', 'theme.css')),
    path.join(root, 'src', 'theme.css')
  );

  for (const bad of [
    '../outside.json',
    'dist/../../outside.json',
    '/etc/passwd',
    '',
    '   ',
    'dist/bad\0.json',
    'dist/bad\x07.json',
    'dist/bad\ud800.json',
    null,
    123,
  ]) {
    assert.throws(() => resolveWithinRoot(root, bad, 'target'));
  }

  assert.throws(() => resolveWithinRoot(root, root, 'same'));
  assert.throws(() => validateSafePath('bad\0path'));
  assert.throws(() => validateSafePath('bad\udc00path'));
});

test('prototype pollution, revoked proxies, and throwing getters are rejected', () => {
  for (const key of ['__proto__', 'constructor', 'prototype']) {
    assert.equal(isForbiddenObjectKey(key), true);
  }
  const polluted = JSON.parse('{"__proto__": {"polluted": true}}');
  assert.throws(() => assertPlainSafeObject(polluted, 'options'), /forbidden prototype key/);

  const { proxy, revoke } = Proxy.revocable({ maxVars: 5 }, {});
  revoke();
  assert.throws(() => assertPlainSafeObject(proxy, 'options'), /not inspectable/);
  assert.throws(() => safeReadOwnProperty(proxy, 'maxVars', 'options'), /Failed reading/);
  assert.throws(() => extractColorVars('--color-a: #000;', proxy), /not inspectable/);

  const throwingOpts = {};
  Object.defineProperty(throwingOpts, 'maxVars', {
    enumerable: true,
    get() {
      throw new Error('maxVars getter boom');
    },
  });
  assert.throws(
    () => extractColorVars('--color-a: #000;', throwingOpts),
    /Failed reading options\.maxVars: maxVars getter boom/
  );
});

test('validateCssInput, extractColorVars, and extractFontSizeVars preserve exact output and enforce bounds', () => {
  const css = `
    @theme static {
      --color-background: #ffffff;
      --color-primary-foreground: #fafafa;
      --text-sm: 14px;
      --text-lg: 18px;
      --radius: 1rem;
    }
  `;
  assert.equal(validateCssInput(css), css);
  assert.deepEqual(extractColorVars(css), [
    { color: 'var(--color-background)', label: 'color-background' },
    { color: 'var(--color-primary-foreground)', label: 'color-primary-foreground' },
  ]);
  assert.deepEqual(extractFontSizeVars(css), [
    { model: '14px', title: 'text-sm' },
    { model: '18px', title: 'text-lg' },
  ]);

  assert.throws(() => extractColorVars(css, { maxVars: 1 }), /exceeds maxVars/);
  assert.throws(() => extractFontSizeVars(css, { maxVars: 1 }), /exceeds maxVars/);
  assert.throws(() => validateCssInput(null), TypeError);
  assert.throws(() => validateCssInput('--color-a: \0;'), /NUL bytes or control characters/);
  assert.throws(() => validateCssInput('--color-a: \ud800;'), /lone UTF-16 surrogates/);
});

test('buildCkConfig writes exact JSON outputs in an isolated temp workspace', () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ds-ck-config-test-'));
  try {
    fs.mkdirSync(path.join(tmpRoot, 'src'), { recursive: true });
    fs.writeFileSync(
      path.join(tmpRoot, 'src', 'theme.css'),
      '@theme static {\n  --color-primary: #1a1a1f;\n  --text-base: 16px;\n}\n',
      'utf8'
    );

    const result = buildCkConfig({ rootDir: tmpRoot });
    assert.deepEqual(result.colorVars, [
      { color: 'var(--color-primary)', label: 'color-primary' },
    ]);
    assert.deepEqual(result.fontSizeVars, [
      { model: '16px', title: 'text-base' },
    ]);

    const colorJson = fs.readFileSync(
      path.join(tmpRoot, 'dist', 'ckeditor-color-config.json'),
      'utf8'
    );
    const fontJson = fs.readFileSync(
      path.join(tmpRoot, 'dist', 'ckeditor-fontSize-config.json'),
      'utf8'
    );
    assert.equal(colorJson, JSON.stringify(result.colorVars, null, 2));
    assert.equal(fontJson, JSON.stringify(result.fontSizeVars, null, 2));

    assert.throws(
      () => buildCkConfig({ rootDir: tmpRoot, inputPath: '../outside.css' }),
      /escapes rootDir/
    );
    assert.throws(
      () => buildCkConfig({ rootDir: tmpRoot, colorOutputJsonPath: '../escape.json' }),
      /escapes rootDir/
    );
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});
