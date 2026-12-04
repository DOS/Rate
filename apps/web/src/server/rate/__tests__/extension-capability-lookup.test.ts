import assert from 'node:assert/strict';

import {
  EXTENSION_CAPABILITY_MATRIX,
  getExtensionPlatformCapability,
} from '../extension';

function testGetExtensionPlatformCapability(): void {
  // Known platforms resolve to their exact matrix entries.
  assert.equal(
    getExtensionPlatformCapability('shopee'),
    EXTENSION_CAPABILITY_MATRIX.shopee
  );
  assert.equal(
    getExtensionPlatformCapability('tgdd'),
    EXTENSION_CAPABILITY_MATRIX.tgdd
  );
  assert.equal(
    getExtensionPlatformCapability('anphatpc'),
    EXTENSION_CAPABILITY_MATRIX.anphatpc
  );

  // Prototype keys, unknown strings, primitives, and untyped objects return null without throwing.
  const invalidCases: Array<[string, unknown]> = [
    ['constructor', 'constructor'],
    ['toString', 'toString'],
    ['__proto__', '__proto__'],
    ['null', null],
    ['undefined', undefined],
    ['unknown', 'unknown'],
    ['null-prototype object', Object.create(null)],
    ['coercible object', { toString: () => 'shopee' }],
  ];

  for (const [label, platform] of invalidCases) {
    assert.equal(
      getExtensionPlatformCapability(platform),
      null,
      `expected null for ${label}`
    );
  }
}

testGetExtensionPlatformCapability();
console.warn('✅ extension capability lookup tests passed');
