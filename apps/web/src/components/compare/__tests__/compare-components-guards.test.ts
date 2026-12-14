import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  extractSafeQuickToggleItem,
  formatCompareQuickToggleAriaLabel,
  normalizeQuickCompareSlug,
} from '../CompareQuickToggle';
import {
  buildCompareTrayHref,
  describeTrayChange,
  formatCompareTrayPriceDisplay,
  formatCompareTrayPriceVnd,
  readSafeTrayBarProp,
  resolveCompareTrayPrimaryCategory,
  sanitizeTrayBarPath,
  sanitizeTrayBarText,
  sanitizeTrayBarThumbnail,
  sanitizeTrayFinitePrice,
} from '../CompareTrayBar';
import {
  sanitizeSkipLinkLabel,
  sanitizeSkipLinkTargetId,
} from '../CompareTraySkipLink';
import {
  extractSafeAvailableCriteria,
  readSafeWeightBarLabel,
  readSafeWeightBarProp,
  sanitizeSliderWeightValue,
  sanitizeWeightBarId,
  sanitizeWeightBarText,
} from '../UseCaseWeightBar';
import type { CompareTrayItem } from '../compare-tray';

function makeRevokedProxy<T extends object>(target: T): T {
  const { proxy, revoke } = Proxy.revocable(target, {});
  revoke();
  return proxy;
}

function makeThrowingObject(keys: string[]): Record<string, unknown> {
  const obj: Record<string, unknown> = {};
  for (const key of keys) {
    Object.defineProperty(obj, key, {
      enumerable: true,
      get() {
        throw new Error(`hostile getter for ${key}`);
      },
    });
  }
  return obj;
}

// =========================================================================
// 1. CompareQuickToggle guards
// =========================================================================
{
  const revoked = makeRevokedProxy({ slug: 'iphone-16', name: 'iPhone 16' });
  const fromRevoked = extractSafeQuickToggleItem(revoked);
  assert.equal(fromRevoked.slug, '');
  assert.equal(fromRevoked.name, '');
  assert.equal(fromRevoked.min_price, 0);

  for (const bad of [
    null,
    undefined,
    42,
    'str',
    Symbol('bad'),
    ['iphone-16'],
  ]) {
    const res = extractSafeQuickToggleItem(bad);
    assert.equal(res.slug, '');
    assert.equal(res.name, '');
    assert.equal(res.thumbnail, null);
    assert.equal(res.min_price, 0);
  }

  const throwing = makeThrowingObject([
    'slug',
    'name',
    'brand',
    'thumbnail',
    'min_price',
    'currency',
    'categorySlug',
    'categoryPath',
  ]);
  const fromThrowing = extractSafeQuickToggleItem(throwing);
  assert.equal(fromThrowing.slug, '');
  assert.equal(fromThrowing.name, '');
  assert.equal(fromThrowing.min_price, 0);

  // Inherited prototype properties are ignored
  const proto = { slug: 'inherited-slug', name: 'Inherited', min_price: 999 };
  const inherited = Object.create(proto) as Record<string, unknown>;
  const fromInherited = extractSafeQuickToggleItem(inherited);
  assert.equal(fromInherited.slug, '');
  assert.equal(fromInherited.name, '');
  assert.equal(fromInherited.min_price, 0);

  // Reserved slugs and non-finite / -0 prices
  const hostilePrices = extractSafeQuickToggleItem({
    slug: '__proto__',
    name: 'Test',
    min_price: -0,
  });
  assert.equal(hostilePrices.slug, '');
  assert.ok(Object.is(hostilePrices.min_price, 0));

  for (const badPrice of [NaN, Infinity, -Infinity, -500, -0]) {
    const res = extractSafeQuickToggleItem({
      slug: 'galaxy-s25',
      name: 'Galaxy S25',
      min_price: badPrice,
    });
    assert.equal(res.slug, 'galaxy-s25');
    assert.ok(Object.is(res.min_price, 0));
  }

  // Lone UTF-16 surrogates stripped BEFORE control chars (\uD800\u0000\uDC00)
  assert.equal(
    formatCompareQuickToggleAriaLabel('Compare', '\uD800\u0000\uDC00'),
    'Compare'
  );
  assert.equal(
    formatCompareQuickToggleAriaLabel('\uD800\u0000\uDC00', 'Phone\u0007\nPro'),
    'Phone Pro'
  );
  // Valid emoji surrogate pair preserved intact
  assert.equal(
    formatCompareQuickToggleAriaLabel('Compare', 'Phone \uD83D\uDCF1 Pro'),
    'Compare: Phone \uD83D\uDCF1 Pro'
  );
  // Boundary truncation must not split a valid UTF-16 surrogate pair
  const emojiAtBoundary = `${'a'.repeat(199)}\uD83D\uDCF1`;
  const formattedBoundary = formatCompareQuickToggleAriaLabel(
    'Add',
    emojiAtBoundary
  );
  assert.equal(formattedBoundary, `Add: ${'a'.repeat(199)}`);
  assert.equal(
    /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(
      formattedBoundary
    ),
    false
  );
  // Non-string inputs do not throw
  assert.equal(
    formatCompareQuickToggleAriaLabel(
      Symbol('lbl') as unknown as string,
      Symbol('name')
    ),
    ''
  );
  assert.equal(normalizeQuickCompareSlug('constructor'), '');

  // Source check: timer ref cleanup and try/catch guards
  const quickToggleSrc = readFileSync(
    new URL('../CompareQuickToggle.tsx', import.meta.url),
    'utf8'
  );
  assert.match(quickToggleSrc, /limitTimerRef\s*=\s*useRef/);
  assert.match(quickToggleSrc, /clearTimeout\(limitTimerRef\.current\)/);
}

// =========================================================================
// 2. CompareTrayBar guards
// =========================================================================
{
  const revokedObj = makeRevokedProxy({ slug: 'iphone-16', name: 'iPhone 16' });
  const revokedArr = makeRevokedProxy<CompareTrayItem[]>([]);

  assert.equal(readSafeTrayBarProp(revokedObj, 'slug'), undefined);
  assert.equal(readSafeTrayBarProp(null, 'slug'), undefined);
  assert.equal(readSafeTrayBarProp(Symbol('x'), 'slug'), undefined);
  assert.equal(readSafeTrayBarProp(['a'], '0'), undefined);
  assert.equal(readSafeTrayBarProp({ a: 1 }, '__proto__'), undefined);
  assert.equal(readSafeTrayBarProp({ a: 1 }, 'constructor'), undefined);
  assert.equal(readSafeTrayBarProp({ a: 1 }, 'prototype'), undefined);
  assert.equal(
    readSafeTrayBarProp(makeThrowingObject(['slug']), 'slug'),
    undefined
  );

  // Finite non-negative price formatting (no -0, NaN, Infinity)
  for (const badPrice of [-0, NaN, Infinity, -Infinity, -1000, Symbol('p')]) {
    const safeNum = sanitizeTrayFinitePrice(badPrice);
    assert.ok(Object.is(safeNum, 0));
    assert.equal(formatCompareTrayPriceDisplay(badPrice, 'vi'), '-');
  }
  assert.notEqual(formatCompareTrayPriceVnd(0, 'vi'), '');
  assert.notEqual(formatCompareTrayPriceDisplay(15_000_000, 'vi'), '-');

  // Text, path, thumbnail sanitization (lone surrogates before control chars)
  assert.equal(sanitizeTrayBarText('\uD800\u0000\uDC00'), '');
  assert.equal(
    sanitizeTrayBarText('Galaxy \uD83D\uDCF1\u0000 S25'),
    'Galaxy \uD83D\uDCF1 S25'
  );
  assert.equal(sanitizeTrayBarText(Symbol('txt')), '');

  assert.equal(sanitizeTrayBarPath('/smartphones\u0000'), 'smartphones');
  assert.equal(sanitizeTrayBarPath('\uD800\u0000\uDC00'), undefined);
  assert.equal(sanitizeTrayBarPath('../etc/passwd'), undefined);
  assert.equal(sanitizeTrayBarPath('foo\\bar'), undefined);
  assert.equal(sanitizeTrayBarPath(Symbol('path')), undefined);

  assert.equal(
    sanitizeTrayBarThumbnail('https://cdn.example.com/a.jpg'),
    'https://cdn.example.com/a.jpg'
  );
  assert.equal(sanitizeTrayBarThumbnail('javascript:alert(1)'), null);
  assert.equal(sanitizeTrayBarThumbnail('data:text/html,hi'), null);
  assert.equal(sanitizeTrayBarThumbnail('//evil.example/a.jpg'), null);
  assert.equal(sanitizeTrayBarThumbnail('\uD800\u0000\uDC00'), null);
  assert.equal(sanitizeTrayBarThumbnail(Symbol('thumb')), null);

  // Revoked Proxy, sparse array, throwing getters in tray helpers
  assert.equal(resolveCompareTrayPrimaryCategory(revokedArr), 'smartphones');
  assert.equal(buildCompareTrayHref(revokedArr), '/compare?cat=smartphones');
  assert.equal(describeTrayChange(revokedArr, revokedArr), null);

  const sparse = new Array<CompareTrayItem>(100_000);
  sparse[3] = {
    slug: 'iphone-16',
    name: 'iPhone 16 \uD800\u0000\uDC00',
    brand: 'Apple',
    thumbnail: null,
    min_price: 20_000_000,
    categorySlug: 'smartphones',
  };
  assert.equal(resolveCompareTrayPrimaryCategory(sparse), 'smartphones');
  assert.equal(
    buildCompareTrayHref(sparse),
    '/compare?cat=smartphones&slugs=iphone-16'
  );
  const sparseChange = describeTrayChange([], sparse);
  assert.deepEqual(sparseChange, {
    key: 'trayAnnounceAdded',
    name: 'iPhone 16',
  });

  const throwingArr = [
    makeThrowingObject(['slug', 'name']) as unknown as CompareTrayItem,
  ];
  assert.equal(buildCompareTrayHref(throwingArr), '/compare?cat=smartphones');
  assert.equal(describeTrayChange(throwingArr, []), null);

  // Lazy split and IntentLink guards (DOS/Rate#3911)
  const trayShellSrc = readFileSync(
    new URL('../CompareTrayBar.tsx', import.meta.url),
    'utf8'
  );
  const trayContentSrc = readFileSync(
    new URL('../CompareTrayBarContent.tsx', import.meta.url),
    'utf8'
  );
  assert.match(
    trayShellSrc,
    /lazy\s*\(\s*\(\)\s*=>\s*import\(\s*['"]\.\/CompareTrayBarContent['"]\s*\)\s*\)/
  );
  assert.doesNotMatch(
    trayShellSrc,
    /import\s+(?!type\b)[^;\n]*from\s+['"]\.\/CompareTrayBarContent['"]/
  );
  for (const [label, src] of [
    ['CompareTrayBar.tsx', trayShellSrc],
    ['CompareTrayBarContent.tsx', trayContentSrc],
  ] as const) {
    assert.doesNotMatch(
      src,
      /from\s+['"]@\/lib\/navigation['"]/,
      `${label} must not import eager Link from @/lib/navigation`
    );
    assert.doesNotMatch(
      src,
      /<Link[\s>]/,
      `${label} must not render eager <Link>`
    );
    assert.doesNotMatch(
      src,
      /from\s+['"]react-icons\/bs['"]/,
      `${label} must not import react-icons/bs`
    );
    assert.doesNotMatch(
      src,
      /<img\b[^>]*\bsrc=\{(?:thumb|[\w.]*thumbnail)\}/,
      `${label} must use ProductImage instead of raw thumbnail <img>`
    );
    assert.doesNotMatch(
      src,
      /t\('noImg'\)/,
      `${label} must not print raw noImg text`
    );
  }
  assert.match(trayContentSrc, /<IntentLink\b/);
  assert.match(trayContentSrc, /useIsomorphicLayoutEffect/);
}

// =========================================================================
// 3. CompareTraySkipLink guards
// =========================================================================
{
  assert.equal(
    sanitizeSkipLinkTargetId('rate-compare-tray'),
    'rate-compare-tray'
  );
  assert.equal(sanitizeSkipLinkTargetId('  ###my-tray \n\t '), 'my-tray');
  assert.equal(sanitizeSkipLinkTargetId('###'), 'rate-compare-tray');
  assert.equal(
    sanitizeSkipLinkTargetId('\uD800\u0000\uDC00'),
    'rate-compare-tray'
  );
  assert.equal(
    sanitizeSkipLinkTargetId('\u0000\u001F  #tray\u0007id '),
    'trayid'
  );
  assert.equal(sanitizeSkipLinkTargetId(null), 'rate-compare-tray');
  assert.equal(sanitizeSkipLinkTargetId(Symbol('id')), 'rate-compare-tray');

  assert.equal(sanitizeSkipLinkLabel('\uD800\u0000\uDC00'), '');
  assert.equal(
    sanitizeSkipLinkLabel('Skip to \uD83D\uDCF1 tray\u0000\nnow'),
    'Skip to \uD83D\uDCF1 tray now'
  );
  assert.equal(sanitizeSkipLinkLabel(Symbol('lbl')), '');

  const skipLinkSrc = readFileSync(
    new URL('../CompareTraySkipLink.tsx', import.meta.url),
    'utf8'
  );
  assert.match(skipLinkSrc, /getElementById\(safeTargetId\)/);
  assert.match(skipLinkSrc, /target\.focus\(\)/);
}

// =========================================================================
// 4. UseCaseWeightBar guards
// =========================================================================
{
  // availableCriteria extraction: revoked Proxy, sparse array, throwing getter, proto keys
  const revokedCriteria = makeRevokedProxy(['camera', 'battery']);
  assert.deepEqual(extractSafeAvailableCriteria(revokedCriteria), []);
  assert.deepEqual(extractSafeAvailableCriteria(null), []);
  assert.deepEqual(extractSafeAvailableCriteria(Symbol('c')), []);

  const sparseCriteria = new Array<unknown>(50_000);
  sparseCriteria[10] = 'camera';
  sparseCriteria[20] = '__proto__';
  sparseCriteria[30] = 'constructor';
  sparseCriteria[40] = 'prototype';
  sparseCriteria[50] = 'battery\u0000';
  sparseCriteria[60] = '\uD800\u0000\uDC00';
  sparseCriteria[70] = Symbol('bad');
  sparseCriteria[80] = 'camera'; // duplicate
  Object.defineProperty(sparseCriteria, '90', {
    enumerable: true,
    get() {
      throw new Error('throwing index');
    },
  });
  assert.deepEqual(extractSafeAvailableCriteria(sparseCriteria), [
    'camera',
    'battery',
  ]);

  // copy and label map guards
  const revokedMap = makeRevokedProxy({ camera: 'Camera' });
  assert.equal(readSafeWeightBarProp(revokedMap, 'camera'), undefined);
  assert.equal(readSafeWeightBarLabel(revokedMap, 'camera'), undefined);
  assert.equal(
    readSafeWeightBarLabel(makeThrowingObject(['camera']), 'camera'),
    undefined
  );
  assert.equal(
    readSafeWeightBarLabel({ camera: 'Cam' }, '__proto__'),
    undefined
  );
  assert.equal(
    readSafeWeightBarLabel({ camera: 'Cam' }, 'constructor'),
    undefined
  );
  assert.equal(
    readSafeWeightBarLabel({ camera: 'Cam' }, 'prototype'),
    undefined
  );
  assert.equal(
    readSafeWeightBarLabel(Object.create({ camera: 'Inherited' }), 'camera'),
    undefined
  );
  assert.equal(
    readSafeWeightBarLabel({ camera: '\uD800\u0000\uDC00' }, 'camera'),
    undefined
  );
  assert.equal(
    readSafeWeightBarLabel({ camera: 'Camera \uD83D\uDCF7\u0000' }, 'camera'),
    'Camera \uD83D\uDCF7'
  );

  // Numeric weights and slider onChange clamping + -0 normalization
  assert.ok(Object.is(sanitizeSliderWeightValue(-0), 0));
  assert.ok(Object.is(sanitizeSliderWeightValue('-0'), 0));
  assert.equal(sanitizeSliderWeightValue(NaN), 0);
  assert.equal(sanitizeSliderWeightValue(Infinity), 0);
  assert.equal(sanitizeSliderWeightValue(-Infinity), 0);
  assert.equal(sanitizeSliderWeightValue(-25), 0);
  assert.equal(sanitizeSliderWeightValue(150), 100);
  assert.equal(sanitizeSliderWeightValue('42'), 42);
  assert.equal(sanitizeSliderWeightValue('  '), 0);
  assert.equal(sanitizeSliderWeightValue(Symbol('w')), 0);

  // ID and text sanitization
  assert.equal(
    sanitizeWeightBarId('\uD800\u0000\uDC00', 'fallback-id'),
    'fallback-id'
  );
  assert.equal(
    sanitizeWeightBarId('  prefix\u0007-1 \n', 'fallback-id'),
    'prefix-1'
  );
  assert.equal(sanitizeWeightBarId(Symbol('id'), 'fallback-id'), 'fallback-id');
  assert.equal(sanitizeWeightBarText('\uD800\u0000\uDC00', 'fb'), 'fb');
  assert.equal(
    sanitizeWeightBarText('Label \uD83D\uDCF1\u0000', 'fb'),
    'Label \uD83D\uDCF1'
  );
}

console.log('✅ compare-components-guards passed');
