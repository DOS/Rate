import assert from 'node:assert/strict';
import test from 'node:test';

import {
  COMPLETION_WORD,
  completionLine,
  importsNodeTest,
  incompleteReason,
  stripAnsi,
  truncateSafe,
} from './test-completion.mjs';

test('truncateSafe preserves UTF-16 surrogate pairs and rejects invalid maxLen', () => {
  const party = '🎉';
  assert.equal(party.length, 2);
  assert.equal(truncateSafe(`abc${party}def`, 4), 'abc');
  assert.equal(truncateSafe(`abc${party}def`, 5), `abc${party}`);
  assert.equal(truncateSafe(`abc${party}def`, 0), '');
  assert.equal(truncateSafe('short', 100), 'short');

  assert.throws(() => truncateSafe(null, 5), TypeError);
  assert.throws(() => truncateSafe(123, 5), TypeError);
  for (const bad of [-0, -1, 1.5, NaN, Infinity, -Infinity, Number.MAX_SAFE_INTEGER + 1, '3']) {
    assert.throws(() => truncateSafe('hello', bad), RangeError);
  }
});

test('importsNodeTest detects real node:test imports and rejects non-strings safely', () => {
  assert.equal(importsNodeTest("import test from 'node:test';\n"), true);
  assert.equal(importsNodeTest('import { describe, it } from "node:test";'), true);
  assert.equal(importsNodeTest("const t = require('node:test');"), true);
  assert.equal(importsNodeTest("// mentions 'node:test'\nimport x from './x';"), false);

  const { proxy, revoke } = Proxy.revocable({}, {});
  revoke();
  const throwingObj = {
    toString() {
      throw new Error('boom');
    },
  };
  for (const bad of [null, undefined, 0, 123, {}, [], proxy, throwingObj, Symbol('x')]) {
    assert.equal(importsNodeTest(bad), false);
  }
});

test('stripAnsi strips ANSI escapes, null bytes, control chars, and lone surrogates; accepts Buffer', () => {
  assert.equal(stripAnsi('\u001b[32m✅ suite passed\u001b[0m\n'), '✅ suite passed\n');
  assert.equal(
    stripAnsi(Buffer.from('\u001b[32m🎉 buffer suite passed\u001b[0m', 'utf8')),
    '🎉 buffer suite passed'
  );
  assert.equal(stripAnsi('ok\0\u0007\uD800mid\uDC00end\t\n'), 'okmidend\t\n');
  assert.equal(stripAnsi(null), '');
  assert.equal(stripAnsi(undefined), '');

  const { proxy, revoke } = Proxy.revocable({}, {});
  revoke();
  const throwingObj = {
    toString() {
      throw new Error('boom');
    },
  };
  for (const bad of [123, {}, [], proxy, throwingObj, Symbol('s')]) {
    assert.equal(stripAnsi(bad), '');
  }
});

test('completionLine parses valid completion lines and rejects non-strings or control-only lines', () => {
  const line = completionLine(
    "console.log('✅ step 1 passed');\nconsole.log('🎉 full suite passed');"
  );
  assert.ok(line);
  assert.equal(line.text, '🎉 full suite passed');
  assert.equal(line.ambiguous, false);
  assert.equal(line.regex.test('🎉 full suite passed'), true);
  assert.equal(line.regex.test('🎉 full suite passed extra'), false);

  const amb = completionLine(
    "console.log('✅ suite passed 1');\nconsole.log('✅ suite passed');"
  );
  assert.ok(amb);
  assert.equal(amb.ambiguous, true);

  // Control chars and lone surrogates stripped before length check
  assert.equal(completionLine("console.log('✅\0\u0007\uD800');"), null);

  const { proxy, revoke } = Proxy.revocable({}, {});
  revoke();
  for (const bad of [null, undefined, 42, {}, [], proxy]) {
    assert.equal(completionLine(bad), null);
  }
});

test('incompleteReason verifies script-style and node:test completions including Buffer streams', () => {
  const src = "console.log('✅ all guards suite passed');";
  assert.equal(
    incompleteReason({
      source: src,
      streams: [Buffer.from('✅ all guards suite passed\n', 'utf8'), ''],
      nodeTest: false,
    }),
    null
  );
  assert.equal(
    incompleteReason({
      source: src,
      streams: [null, '  ✅ all guards suite passed  \n\u001b[0m'],
      nodeTest: false,
    }),
    null
  );
  assert.match(
    incompleteReason({
      source: src,
      streams: ['', ''],
      nodeTest: false,
    }) ?? '',
    /missing/
  );

  // node:test summary checks safe positive integers
  const ntSrc = "import test from 'node:test';";
  assert.equal(
    incompleteReason({
      source: ntSrc,
      streams: ['ℹ tests 3\nℹ pass 3\n', ''],
      nodeTest: true,
    }),
    null
  );
  assert.notEqual(
    incompleteReason({
      source: ntSrc,
      streams: ['ℹ tests 0\n', ''],
      nodeTest: true,
    }),
    null
  );
  // Overflowing count (> MAX_SAFE_INTEGER) must fail closed
  assert.notEqual(
    incompleteReason({
      source: ntSrc,
      streams: ['ℹ tests 99999999999999999999999999\n', ''],
      nodeTest: true,
    }),
    null
  );
});

test('incompleteReason truncates long lines without splitting surrogate pairs', () => {
  const prefix = 'a'.repeat(1999);
  const emoji = '🎉';
  const src = `console.log('${prefix} passed');`;
  const reason = incompleteReason({
    source: src,
    streams: [`${prefix}${emoji} passed\n`, ''],
    nodeTest: false,
  });
  assert.ok(typeof reason === 'string');
  // Ensure no lone high surrogate leaked into the formatted error message
  for (let i = 0; i < reason.length; i += 1) {
    const code = reason.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < reason.length ? reason.charCodeAt(i + 1) : 0;
      assert.ok(next >= 0xdc00 && next <= 0xdfff, 'must not contain lone high surrogate');
      i += 1;
    } else {
      assert.ok(code < 0xdc00 || code > 0xdfff, 'must not contain lone low surrogate');
    }
  }
});

test('incompleteReason fails closed on hostile, polluted, revoked-proxy, and throwing-getter inputs', () => {
  const { proxy: revokedObj, revoke: revokeObj } = Proxy.revocable({}, {});
  revokeObj();
  for (const bad of [null, undefined, 'str', 123, [], revokedObj]) {
    const res = incompleteReason(bad);
    assert.ok(typeof res === 'string' && res.length > 0);
  }

  for (const key of ['__proto__', 'constructor', 'prototype']) {
    const polluted = { source: "console.log('✅ suite passed ok');", streams: ['✅ suite passed ok'], nodeTest: false };
    Object.defineProperty(polluted, key, { value: {}, enumerable: true });
    assert.match(incompleteReason(polluted) ?? '', /invalid incompleteReason input/);
  }

  const throwingInput = {};
  Object.defineProperty(throwingInput, 'source', {
    get() {
      throw new Error('boom');
    },
  });
  assert.match(incompleteReason(throwingInput) ?? '', /invalid incompleteReason input/);

  // Non-boolean nodeTest must fail closed
  assert.match(
    incompleteReason({
      source: "import test from 'node:test';",
      streams: ['ℹ tests 1\n'],
      nodeTest: 'true',
    }) ?? '',
    /nodeTest must be a boolean/
  );

  // Non-string source must fail closed
  assert.match(
    incompleteReason({
      source: 123,
      streams: [''],
      nodeTest: false,
    }) ?? '',
    /source must be a string/
  );

  // Non-array or revoked-proxy streams must fail closed
  const { proxy: revokedArr, revoke: revokeArr } = Proxy.revocable([''], {});
  revokeArr();
  for (const badStreams of [null, 'out', 42, {}, revokedArr]) {
    assert.match(
      incompleteReason({
        source: "console.log('✅ suite passed ok');",
        streams: badStreams,
        nodeTest: false,
      }) ?? '',
      /streams must be an array/
    );
  }

  // Hostile stream element getter and non-string stream elements fail closed
  const hostileStreams = [];
  Object.defineProperty(hostileStreams, 0, {
    get() {
      throw new Error('stream boom');
    },
  });
  hostileStreams.length = 1;
  assert.match(
    incompleteReason({
      source: "console.log('✅ suite passed ok');",
      streams: hostileStreams,
      nodeTest: false,
    }) ?? '',
    /streams\[0\] threw/
  );

  assert.match(
    incompleteReason({
      source: "console.log('✅ suite passed ok');",
      streams: [{ evil: true }],
      nodeTest: false,
    }) ?? '',
    /streams\[0\] must be a string or Buffer/
  );

  assert.equal(COMPLETION_WORD.test('✅ done'), true);
});
