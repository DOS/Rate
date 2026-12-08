import assert from 'node:assert/strict';
import {
  ARRAY_INDEX_RE,
  CONTROL_CHARS_RE,
  HAS_CONTROL_CHAR_RE,
  HAS_LONE_SURROGATE_RE,
  LONE_SURROGATE_RE,
  RADIX_PREFIX_RE,
  UNSAFE_OBJECT_KEYS,
  forEachOwnArrayEntry,
  isPlainRecord,
  normalizeZero,
  parseSafeDecimalNumber,
  readSafeOwnProp,
  safeIsArray,
  sanitizeInlineText,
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

console.log('client-guards.test.ts passed');
