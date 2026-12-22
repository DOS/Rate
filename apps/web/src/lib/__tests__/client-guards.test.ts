import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  ARRAY_INDEX_RE,
  CONTROL_CHARS_RE,
  HAS_CONTROL_CHAR_RE,
  HAS_LONE_SURROGATE_RE,
  LONE_SURROGATE_RE,
  MAX_EXTERNAL_HTTP_URL_CODE_POINTS,
  RADIX_PREFIX_RE,
  UNSAFE_OBJECT_KEYS,
  appendItem,
  forEachOwnArrayEntry,
  isNonBuiltinRecord,
  isPlainOrDelegatedRecord,
  isPlainRecord,
  normalizeZero,
  parseSafeDecimalNumber,
  readSafeOwnProp,
  safeExternalHttpUrl,
  safeIsArray,
  safeIsError,
  sanitizeInlineText,
  sanitizeLoneSurrogates,
  setOwnProperty,
  setSafeOwnProperty,
  sliceUtf16Safe,
  stripLoneSurrogates,
} from '../client-guards';

function createRevokedProxy<T extends object>(target: T): T {
  const { proxy, revoke } = Proxy.revocable(target, {});
  revoke();
  return proxy;
}

// 1. Regex flag hygiene and back-to-back .test() stability
assert.equal(HAS_LONE_SURROGATE_RE.global, false);
assert.equal(HAS_CONTROL_CHAR_RE.global, false);
assert.equal(RADIX_PREFIX_RE.global, false);
assert.equal(ARRAY_INDEX_RE.global, false);
assert.equal(LONE_SURROGATE_RE.global, true);
assert.equal(CONTROL_CHARS_RE.global, true);

for (let i = 0; i < 4; i += 1) {
  assert.equal(HAS_CONTROL_CHAR_RE.test('a\u0000b'), true);
  assert.equal(HAS_CONTROL_CHAR_RE.test('clean text'), false);
  assert.equal(HAS_LONE_SURROGATE_RE.test('a\uD800b'), true);
  assert.equal(HAS_LONE_SURROGATE_RE.test('a\uDC00b'), true);
  assert.equal(HAS_LONE_SURROGATE_RE.test('valid \uD83D\uDE00 emoji'), false);
  assert.equal(RADIX_PREFIX_RE.test('0x10'), true);
  assert.equal(RADIX_PREFIX_RE.test('10'), false);
  assert.equal(ARRAY_INDEX_RE.test('0'), true);
  assert.equal(ARRAY_INDEX_RE.test('01'), false);
}

// 2. UNSAFE_OBJECT_KEYS and normalizeZero
assert.equal(UNSAFE_OBJECT_KEYS.has('__proto__'), true);
assert.equal(UNSAFE_OBJECT_KEYS.has('constructor'), true);
assert.equal(UNSAFE_OBJECT_KEYS.has('prototype'), true);
assert.equal(UNSAFE_OBJECT_KEYS.has('name'), false);

assert.equal(Object.is(normalizeZero(-0), 0), true);
assert.equal(Object.is(normalizeZero(0), 0), true);
assert.equal(normalizeZero(42.5), 42.5);
assert.equal(normalizeZero(-3.14), -3.14);

// 3. safeIsArray and isPlainRecord (including revoked Proxies & custom prototypes)
const revokedObj = createRevokedProxy({});
const revokedArr = createRevokedProxy([1, 2, 3]);

assert.equal(safeIsArray([]), true);
assert.equal(safeIsArray([1, 2]), true);
assert.equal(safeIsArray({}), false);
assert.equal(safeIsArray(null), false);
assert.equal(safeIsArray(revokedArr), false);
assert.equal(safeIsArray(revokedObj), false);

assert.equal(isPlainRecord({}), true);
assert.equal(isPlainRecord(Object.create(null)), true);
assert.equal(isPlainRecord([]), false);
assert.equal(isPlainRecord(null), false);
assert.equal(isPlainRecord(undefined), false);
assert.equal(isPlainRecord('str'), false);
assert.equal(isPlainRecord(new Date()), false);
assert.equal(isPlainRecord(new Map()), false);
assert.equal(isPlainRecord(revokedObj), false);
assert.equal(isPlainRecord(revokedArr), false);

// 4. readSafeOwnProp (prototype keys, inherited props, throwing getters, revoked Proxy)
const nullProto = Object.create(null) as Record<string, unknown>;
nullProto.slug = 'iphone-16';
assert.equal(readSafeOwnProp(nullProto, 'slug'), 'iphone-16');

const protoBase = { inherited: 'nope' };
const derived = Object.create(protoBase) as Record<string, unknown>;
derived.own = 'yes';
assert.equal(readSafeOwnProp(derived, 'own'), undefined); // non-plain prototype
assert.equal(readSafeOwnProp(derived, 'inherited'), undefined);

const plainWithUnsafe = Object.defineProperties(
  { safe: 123 },
  {
    constructor: { value: 'evil', enumerable: true },
    prototype: { value: 'evil', enumerable: true },
    exploding: {
      enumerable: true,
      get() {
        throw new Error('boom');
      },
    },
  }
);
assert.equal(readSafeOwnProp(plainWithUnsafe, 'safe'), 123);
assert.equal(readSafeOwnProp(plainWithUnsafe, '__proto__'), undefined);
assert.equal(readSafeOwnProp(plainWithUnsafe, 'constructor'), undefined);
assert.equal(readSafeOwnProp(plainWithUnsafe, 'CONSTRUCTOR'), undefined);
assert.equal(readSafeOwnProp(plainWithUnsafe, 'prototype'), undefined);
assert.equal(readSafeOwnProp(plainWithUnsafe, 'toString'), undefined);
assert.equal(readSafeOwnProp(plainWithUnsafe, 'exploding'), undefined);
assert.equal(readSafeOwnProp(revokedObj, 'safe'), undefined);
assert.equal(readSafeOwnProp(['a'], '0'), undefined);

// 5. forEachOwnArrayEntry (sparse arrays, throwing getters, maxVisited, early exit, revoked Proxy)
const sparse = new Array<string>(1_000_000);
sparse[2] = 'first';
sparse[999_999] = 'last';
const sparseSeen: Array<[unknown, number]> = [];
forEachOwnArrayEntry(sparse, 10, (entry, index) => {
  sparseSeen.push([entry, index]);
});
assert.deepEqual(sparseSeen, [
  ['first', 2],
  ['last', 999_999],
]);

const hostileArr: unknown[] = ['ok-0', 'placeholder', 'ok-2', 'ok-3'];
Object.defineProperty(hostileArr, '1', {
  enumerable: true,
  get() {
    throw new Error('slot getter boom');
  },
});
const hostileSeen: unknown[] = [];
forEachOwnArrayEntry(hostileArr, 3, (entry) => {
  hostileSeen.push(entry);
});
// Visits indices 0, 1 (throws, skipped), 2; stops after maxVisited = 3
assert.deepEqual(hostileSeen, ['ok-0', 'ok-2']);

const earlyExitSeen: unknown[] = [];
forEachOwnArrayEntry(['a', 'b', 'c'], 10, (entry) => {
  earlyExitSeen.push(entry);
  if (entry === 'b') return false;
});
assert.deepEqual(earlyExitSeen, ['a', 'b']);

const revokedSeen: unknown[] = [];
forEachOwnArrayEntry(revokedArr, 10, (entry) => {
  revokedSeen.push(entry);
});
assert.deepEqual(revokedSeen, []);

// 6. stripLoneSurrogates & sliceUtf16Safe
assert.equal(stripLoneSurrogates('\uD800\u0000\uDC00'), '\u0000');
assert.equal(
  stripLoneSurrogates('ok \uD83D\uDE00 pair'),
  'ok \uD83D\uDE00 pair'
);
assert.equal(stripLoneSurrogates('\uD800lead\uDC00trail'), 'leadtrail');

assert.equal(sliceUtf16Safe('hello', 0), '');
assert.equal(sliceUtf16Safe('hello', -5), '');
assert.equal(sliceUtf16Safe('hello', Number.NaN), '');
assert.equal(sliceUtf16Safe('hello', 3.9), 'hel');
assert.equal(sliceUtf16Safe('\uD83D\uDE00', 1), '');
assert.equal(sliceUtf16Safe('\uD83D\uDE00', 2), '\uD83D\uDE00');
assert.equal(sliceUtf16Safe('a\uD83D\uDE00b', 2), 'a');
assert.equal(sliceUtf16Safe('a\uD83D\uDE00b', 3), 'a\uD83D\uDE00');

// 7. sanitizeInlineText (surrogates before control chars, whitespace collapse, UTF-16 boundary)
assert.equal(sanitizeInlineText(null), '');
assert.equal(sanitizeInlineText(Symbol('x')), '');
assert.equal(sanitizeInlineText(revokedObj), '');
// Must NOT coalesce \uD800 + \u0000 + \uDC00 into a surrogate pair
assert.equal(sanitizeInlineText('x\uD800\u0000\uDC00y', 50, false), 'xy');
assert.equal(sanitizeInlineText('x\uD800\u0000\uDC00y', 50, true), 'xy');
assert.equal(
  sanitizeInlineText('  Line1\n\tLine2  \u0007  Line3  ', 50, true),
  'Line1 Line2 Line3'
);
assert.equal(
  sanitizeInlineText('  Line1\u0007  Line2  ', 50, false),
  'Line1  Line2'
);
assert.equal(sanitizeInlineText('a\uD83D\uDE00b', 2, false), 'a');
assert.equal(sanitizeInlineText('a\uD83D\uDE00b', 3, false), 'a\uD83D\uDE00');

// 8. parseSafeDecimalNumber
assert.equal(parseSafeDecimalNumber(42), 42);
assert.equal(parseSafeDecimalNumber('  12.5  '), 12.5);
assert.equal(parseSafeDecimalNumber('-3.25'), -3.25);
assert.equal(Object.is(parseSafeDecimalNumber(-0), 0), true);
assert.equal(Object.is(parseSafeDecimalNumber('-0'), 0), true);

assert.equal(parseSafeDecimalNumber(Number.NaN), null);
assert.equal(parseSafeDecimalNumber(Number.POSITIVE_INFINITY), null);
assert.equal(parseSafeDecimalNumber(Number.NEGATIVE_INFINITY), null);
assert.equal(parseSafeDecimalNumber('   '), null);
assert.equal(parseSafeDecimalNumber(''), null);
assert.equal(parseSafeDecimalNumber('0x10'), null);
assert.equal(parseSafeDecimalNumber('+0b101'), null);
assert.equal(parseSafeDecimalNumber('-0o77'), null);
assert.equal(parseSafeDecimalNumber('12\u00003'), null);
assert.equal(parseSafeDecimalNumber('12\uD8003'), null);
assert.equal(parseSafeDecimalNumber('1'.repeat(65)), null);
assert.equal(parseSafeDecimalNumber(true), null);
assert.equal(parseSafeDecimalNumber(false), null);
assert.equal(parseSafeDecimalNumber(Symbol('1')), null);
assert.equal(parseSafeDecimalNumber({ valueOf: () => 5 }), null);
assert.equal(parseSafeDecimalNumber(revokedObj), null);

// 9. safeExternalHttpUrl (DOS/Rate#4064)
assert.equal(MAX_EXTERNAL_HTTP_URL_CODE_POINTS, 500);
assert.equal(safeExternalHttpUrl('https://anker.vn'), 'https://anker.vn/');
assert.equal(
  safeExternalHttpUrl('  https://anker.vn/store?ref=rate#top  '),
  'https://anker.vn/store?ref=rate#top'
);
assert.equal(
  safeExternalHttpUrl('http://anker.vn/catalog?page=2'),
  'http://anker.vn/catalog?page=2'
);
assert.equal(
  safeExternalHttpUrl('https://www.rtings.com/phone/reviews/apple/iphone'),
  'https://www.rtings.com/phone/reviews/apple/iphone'
);
// Public IPv4 outside private ranges and numeric-label public domains stay valid
assert.equal(
  safeExternalHttpUrl('https://172.15.0.1/item'),
  'https://172.15.0.1/item'
);
assert.equal(
  safeExternalHttpUrl('https://172.32.0.1/item'),
  'https://172.32.0.1/item'
);
assert.equal(
  safeExternalHttpUrl('https://0.gravatar.com/avatar/123'),
  'https://0.gravatar.com/avatar/123'
);
assert.equal(
  safeExternalHttpUrl('https://10.cdn.example.com/img.jpg'),
  'https://10.cdn.example.com/img.jpg'
);
// Exact 500 code-point boundary passes; 501 rejects
const exact500Url = `https://anker.vn/p/${'a'.repeat(500 - 'https://anker.vn/p/'.length)}`;
assert.equal(exact500Url.length, 500);
assert.equal(safeExternalHttpUrl(exact500Url), exact500Url);
assert.equal(safeExternalHttpUrl(`${exact500Url}a`), null);
// Astral surrogate pairs are percent-encoded by URL serialization and still counted accurately
const emojiUrl = 'https://anker.vn/p/\uD83D\uDE00';
assert.equal(safeExternalHttpUrl(emojiUrl), 'https://anker.vn/p/%F0%9F%98%80');
assert.equal(
  safeExternalHttpUrl(emojiUrl, 31),
  'https://anker.vn/p/%F0%9F%98%80'
);
assert.equal(safeExternalHttpUrl(emojiUrl, 30), null);
// Custom maxCodePoints bound and safe fallback on invalid/fractional < 1 limits
assert.equal(safeExternalHttpUrl(`${exact500Url}a`, 2_048), `${exact500Url}a`);
assert.equal(
  safeExternalHttpUrl(`https://anker.vn/p/${'a'.repeat(2_100)}`, 2_048),
  null
);
assert.equal(safeExternalHttpUrl(exact500Url, Number.NaN), exact500Url);
assert.equal(safeExternalHttpUrl(exact500Url, 0.5), exact500Url);
assert.equal(safeExternalHttpUrl(`${exact500Url}a`, -10), null);
// Giant input rejected in O(1)
assert.equal(
  safeExternalHttpUrl(`https://anker.vn/${'a'.repeat(50_000)}`),
  null
);

for (const unsafeUrl of [
  null,
  undefined,
  123,
  true,
  Symbol('url'),
  {},
  [],
  revokedObj,
  '',
  '   ',
  '/relative/path',
  '//evil.example/path',
  'javascript:alert(1)',
  'JAVASCRIPT:alert(1)',
  '  javascript:alert(1)  ',
  'java\tscript:alert(1)',
  'java\nscript:alert(1)',
  'java\u0000script:alert(1)',
  'data:text/html,<script>alert(1)</script>',
  'vbscript:msgbox(1)',
  'blob:https://anker.vn/123',
  'file:///etc/passwd',
  'ftp://anker.vn/file.zip',
  'mailto:test@anker.vn',
  'https://anker.vn/store\u0000',
  'https://anker.vn/store\u0007',
  'https://anker.vn/store\r\nX-Test: 1',
  'https://anker.vn/bad\uD800high',
  'https://anker.vn/bad\uDC00low',
  'https://user:pass@anker.vn/store',
  'https://user@anker.vn/store',
  'https://:pass@anker.vn/store',
  'http://localhost/admin',
  'http://localhost./admin',
  'http://localhost:3000',
  'http://localhost.localdomain/admin',
  'http://sub.localhost/test',
  'http://printer.local/status',
  'http://host.localdomain/status',
  'http://service.internal/metrics',
  'http://router.lan/admin',
  'http://nas.home.arpa/files',
  'http://intranet/secret',
  'http://0.0.0.0/',
  'http://0.1.2.3/',
  'http://127.0.0.1/',
  'http://127.0.0.1./',
  'http://127.1/',
  'http://0177.0.0.1/',
  'http://0177.0.0.1../',
  'http://0x7f.0.0.1../',
  'http://0x7f000001/',
  'http://2130706433/',
  'https://.example.com/',
  'https://example..com/',
  'http://10.0.0.1/',
  'http://172.16.0.1/',
  'http://172.31.255.255/',
  'http://192.168.1.1/',
  'http://169.254.169.254/latest/meta-data',
  'http://100.64.0.1/',
  'http://100.127.255.255/',
  'http://224.0.0.1/',
  'http://255.255.255.255/',
  'http://[::1]/',
  'http://[fe80::1]/',
  'http://[fc00::1]/',
  'http://[::ffff:127.0.0.1]/',
] as const) {
  assert.equal(
    safeExternalHttpUrl(unsafeUrl),
    null,
    `Expected safeExternalHttpUrl(${typeof unsafeUrl === 'string' ? JSON.stringify(unsafeUrl) : typeof unsafeUrl}) to return null`
  );
}

// 10. Source guards: client-guards stays dependency-free and all 5 shopper components wire safeExternalHttpUrl
const here = dirname(fileURLToPath(import.meta.url));
const webSrcDir = join(here, '..', '..');
const clientGuardsSrc = readFileSync(
  join(webSrcDir, 'lib/client-guards.ts'),
  'utf8'
);
assert.equal(
  /^\s*import\s/m.test(clientGuardsSrc),
  false,
  'client-guards.ts must remain dependency-free with zero imports'
);

const shopperTargets = [
  {
    rel: 'components/merchants/MerchantListingsOverflow.tsx',
    expectedRel: 'rel="noopener noreferrer nofollow"',
    forbiddenPatterns: [/href=\{item\.url\}/],
  },
  {
    rel: 'components/product/PlaceGooglePhotos.tsx',
    expectedRel: 'rel="noopener noreferrer nofollow"',
    forbiddenPatterns: [/href=\{author\.url\}/, /href=\{mapsUri\}/],
  },
  {
    rel: 'components/places/PlacePhotoInteractivePanel.tsx',
    expectedRel: 'rel="noopener noreferrer nofollow"',
    forbiddenPatterns: [/href=\{photo\.url\}/, /src=\{photo\.thumb_url\}/],
  },
  {
    rel: 'components/reviewers/ReviewerProfileClient.tsx',
    expectedRel: 'rel="noopener noreferrer nofollow"',
    forbiddenPatterns: [/href=\{item\.sourceUrl\}/],
  },
  {
    rel: 'components/deals/LiveCouponsSection.tsx',
    expectedRel: 'rel="noopener noreferrer nofollow sponsored"',
    forbiddenPatterns: [/href=\{coupon\.outboundUrl\}/],
  },
] as const;

for (const target of shopperTargets) {
  const src = readFileSync(join(webSrcDir, target.rel), 'utf8');
  assert.ok(
    src.includes("from '@/lib/client-guards'") &&
      src.includes('safeExternalHttpUrl'),
    `${target.rel} must import and invoke safeExternalHttpUrl from @/lib/client-guards`
  );
  assert.ok(
    src.includes(target.expectedRel),
    `${target.rel} must enforce ${target.expectedRel}`
  );
  for (const forbidden of target.forbiddenPatterns) {
    assert.doesNotMatch(
      src,
      forbidden,
      `${target.rel} must not render raw unsanitized URL matching ${forbidden}`
    );
  }
}

// 10. Consolidated shared guard helpers (DOS/Rate#4605)
// safeIsError
assert.equal(safeIsError(new Error('boom')), true);
assert.equal(safeIsError(new TypeError('bad')), true);
assert.equal(safeIsError({ message: 'fake' }), false);
assert.equal(safeIsError(null), false);
assert.equal(safeIsError('error'), false);
assert.equal(safeIsError(createRevokedProxy(new Error('revoked'))), false);
{
  const hostile = new Proxy(
    {},
    {
      getPrototypeOf() {
        throw new Error('blocked');
      },
    }
  );
  assert.equal(safeIsError(hostile), false);
}

// isPlainOrDelegatedRecord
assert.equal(isPlainOrDelegatedRecord({}), true);
assert.equal(isPlainOrDelegatedRecord(Object.create(null)), true);
assert.equal(isPlainOrDelegatedRecord(Object.create({ a: 1 })), true);
assert.equal(
  isPlainOrDelegatedRecord(Object.create(Object.create(null))),
  true
);
{
  class CustomBox {
    value = 1;
  }
  assert.equal(isPlainOrDelegatedRecord(new CustomBox()), false);
  assert.equal(isPlainOrDelegatedRecord(new Date()), false);
  assert.equal(isPlainOrDelegatedRecord([]), false);
  assert.equal(isPlainOrDelegatedRecord(null), false);
  assert.equal(
    isPlainOrDelegatedRecord(Object.create(Object.create({ a: 1 }))),
    false
  );
  assert.equal(
    isPlainOrDelegatedRecord(Object.create({ constructor: CustomBox })),
    false
  );
  const hostile = new Proxy(
    {},
    {
      getPrototypeOf() {
        throw new Error('blocked');
      },
    }
  );
  assert.equal(isPlainOrDelegatedRecord(hostile), false);
}

// isNonBuiltinRecord
{
  class CustomBox {
    value = 1;
  }
  assert.equal(isNonBuiltinRecord({}), true);
  assert.equal(isNonBuiltinRecord(Object.create(null)), true);
  assert.equal(isNonBuiltinRecord(new CustomBox()), true);
  assert.equal(isNonBuiltinRecord(null), false);
  assert.equal(isNonBuiltinRecord(undefined), false);
  assert.equal(isNonBuiltinRecord([]), false);
  assert.equal(isNonBuiltinRecord(new Date()), false);
  assert.equal(isNonBuiltinRecord(/abc/), false);
  assert.equal(isNonBuiltinRecord(new Map()), false);
  assert.equal(isNonBuiltinRecord(new Set()), false);
  assert.equal(isNonBuiltinRecord(new Error('x')), false);
  assert.equal(isNonBuiltinRecord(createRevokedProxy({})), false);
}

// setOwnProperty
{
  let setterCalled = false;
  const proto = {};
  Object.defineProperty(proto, 'trapped', {
    set() {
      setterCalled = true;
    },
    configurable: true,
  });
  const target = Object.create(proto) as Record<string, unknown>;
  setOwnProperty(target, 'trapped', 'safe');
  assert.equal(setterCalled, false);
  assert.equal(Object.hasOwn(target, 'trapped'), true);
  assert.equal(target.trapped, 'safe');

  const nonEnumTarget: Record<string, unknown> = {};
  setOwnProperty(nonEnumTarget, 'hidden', 123, false);
  assert.equal(nonEnumTarget.hidden, 123);
  assert.equal(Object.keys(nonEnumTarget).includes('hidden'), false);
}

// setSafeOwnProperty
{
  const target: Record<string, unknown> = {};
  setSafeOwnProperty(target, '__proto__', { polluted: true });
  setSafeOwnProperty(target, '__PROTO__', { polluted: true });
  setSafeOwnProperty(target, 'constructor', 'bad');
  setSafeOwnProperty(target, 'CONSTRUCTOR', 'bad');
  setSafeOwnProperty(target, 'prototype', 'bad');
  setSafeOwnProperty(target, 'ok', 'good');
  assert.equal(Object.hasOwn(target, '__proto__'), false);
  assert.equal(Object.hasOwn(target, '__PROTO__'), false);
  assert.equal(Object.hasOwn(target, 'constructor'), false);
  assert.equal(Object.hasOwn(target, 'CONSTRUCTOR'), false);
  assert.equal(Object.hasOwn(target, 'prototype'), false);
  assert.equal(target.ok, 'good');
}

// appendItem
{
  const list: string[] = [];
  appendItem(list, 'first');
  appendItem(list, 'second');
  assert.deepEqual(list, ['first', 'second']);
  assert.equal(list.length, 2);
}

// sanitizeLoneSurrogates
assert.equal(sanitizeLoneSurrogates('plain text'), 'plain text');
assert.equal(sanitizeLoneSurrogates('hello 😀 world'), 'hello 😀 world');
assert.equal(sanitizeLoneSurrogates('bad\uD800high'), 'badhigh');
assert.equal(sanitizeLoneSurrogates('bad\uDC00low'), 'badlow');
assert.equal(sanitizeLoneSurrogates('\uD800a\uDC00'), 'a');

console.log('client-guards.test.ts passed');
