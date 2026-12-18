import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { verifyOriginCode } from '../origin-code-verify';
import {
  MAX_ORIGIN_HISTORY_ITEMS,
  ORIGIN_HISTORY_STORAGE_KEY,
  clearOriginHistory,
  isEligibleForOriginHistory,
  readOriginHistory,
  recordOriginHistory,
  type OriginHistoryStorageLike,
} from '../origin-history';

function createMemoryStorage(): OriginHistoryStorageLike & {
  readonly dump: () => string | null;
} {
  const map = new Map<string, string>();
  return {
    getItem: (key) => map.get(key) ?? null,
    setItem: (key, value) => {
      map.set(key, value);
    },
    removeItem: (key) => {
      map.delete(key);
    },
    dump: () => map.get(ORIGIN_HISTORY_STORAGE_KEY) ?? null,
  };
}

describe('origin-history: privacy-safe localStorage verification history', () => {
  test('stores up to 8 deduplicated public barcodes and safe non-serial QR/GS1 URLs', () => {
    const storage = createMemoryStorage();
    const codes = [
      '8934588012112',
      '036000291452',
      '89345887',
      'https://example.com/01/08934588012112/10/LOT2026A/17/270630',
      'https://shopee.vn/item-i.88201679.27110898667',
      '8806095658483',
      '4901234567894',
      '6901234567892',
      '8851234567890',
    ];

    let entries = readOriginHistory(storage);
    assert.equal(entries.length, 0);

    codes.forEach((code, idx) => {
      entries = recordOriginHistory(
        verifyOriginCode(code),
        storage,
        1_700_000_000_000 + idx * 1000
      );
    });

    assert.equal(entries.length, MAX_ORIGIN_HISTORY_ITEMS);
    // Most recent entry is first; oldest (8934588012112) was evicted at cap 8.
    assert.equal(entries[0]?.code, '8851234567890');
    assert.equal(
      entries.some((e) => e.code === '8934588012112'),
      false
    );

    // Re-verifying an existing entry deduplicates and moves it to the top.
    entries = recordOriginHistory(
      verifyOriginCode('036000291452'),
      storage,
      1_700_000_999_000
    );
    assert.equal(entries.length, MAX_ORIGIN_HISTORY_ITEMS);
    assert.equal(entries[0]?.code, '036000291452');

    // Verify GS1 Digital Link without AI 21 is tagged nicely.
    const gs1Entry = entries.find((e) => e.kind === 'gs1_digital_link');
    assert.ok(gs1Entry);
    assert.equal(gs1Entry.displayLabel, 'GS1 893 4588 01211 2');

    clearOriginHistory(storage);
    assert.equal(readOriginHistory(storage).length, 0);
    assert.equal(storage.dump(), null);
  });

  test('STRICT PRIVACY INVARIANT: never stores IMEI, raw serials, qr_text, or GS1 AI-21 serial URLs', () => {
    const storage = createMemoryStorage();
    const forbiddenInputs = [
      '490154203237518', // 15-digit IMEI
      'IMEI: 490154203237518', // prefixed IMEI
      '4901542032375101', // 16-digit IMEISV
      'SN:ABC123456789', // raw serial text
      'C02ZK123MD6T', // raw Apple-like serial
      'WIFI:T:WPA;S:HomeNet;P:SuperSecretPass;;', // Wi-Fi credentials
      'javascript:alert(1)', // unsafe scheme
      'https://example.com/01/08934588012112/10/LOT2026A/17/270630/21/SN998877', // GS1 path AI 21
      'https://example.com/01/08934588012112?10=LOT1&21=SN998877', // GS1 query AI 21
      'https://id.gs1.org/gtin/08934588012112/ser/SN998877', // GS1 alpha alias ser
      'https://brand.example/warranty?serial=XYZ998877', // serial query param
      'https://brand.example/warranty?imei=490154203237518', // imei query param
      'https://brand.example/serial/XYZ998877', // serial path pair
      'https://brand.example/%73erial/XYZ998877', // percent-encoded serial path
      'https://brand.example/device/IMEI%20490154203237518', // percent-encoded IMEI path
      'https://brand.example/warranty?serial-no=XYZ998877', // hyphenated serial query key
      'https://example.com/01/08934588012112/%2532%2531/SN998877', // double-encoded AI 21 path
      'https://example.com/01/08934588012112?%2532%2531=SN998877', // double-encoded AI 21 query
      'https://example.com/01/08934588012112#21=SN998877', // fragment AI 21
      'https://example.com/01/08934588012112/10/LOT1#serial=SN998877', // fragment serial
      'https://brand.example/product#imei=490154203237518', // fragment IMEI
      'https://example.com/01/badgtin/21/SN998877', // malformed GTIN with AI 21
      'https://example.com/21/SN998877/01/08934588012112', // AI 21 before AI 01
      'https://user:pass@brand.example/check', // URL with embedded credentials
      'http://127.0.0.1:8080/internal', // private/local URL
    ];

    for (const input of forbiddenInputs) {
      const verified = verifyOriginCode(input);
      assert.equal(
        isEligibleForOriginHistory(verified),
        false,
        `expected sensitive/forbidden input to be rejected: ${input}`
      );
      const after = recordOriginHistory(verified, storage, 1_700_000_000_000);
      assert.equal(after.length, 0);
      assert.equal(storage.dump(), null);
    }
  });

  test('strips arbitrary query parameters and fragments before persisting public non-GS1 QR URLs', () => {
    const storage = createMemoryStorage();
    const verified = verifyOriginCode(
      'https://shopee.vn/item-i.88201679.27110898667?order_id=ORD999&utm_source=qr#section'
    );
    const after = recordOriginHistory(verified, storage, 1_700_000_000_000);
    assert.equal(after.length, 1);
    assert.equal(
      after[0]?.code,
      'https://shopee.vn/item-i.88201679.27110898667'
    );
    assert.equal(storage.dump()?.includes('ORD999'), false);
    assert.equal(storage.dump()?.includes('section'), false);

    // GS1 Digital Link history keeps ONLY canonical allowlisted AIs (01/10/11/17).
    const gs1Extra = verifyOriginCode(
      'https://example.com/01/08934588012112/10/LOT1/extra/secretvalue?utm=abc#frag'
    );
    const afterGs1 = recordOriginHistory(gs1Extra, storage, 1_700_000_001_000);
    assert.equal(
      afterGs1[0]?.code,
      'https://example.com/01/08934588012112/10/LOT1'
    );
    assert.equal(storage.dump()?.includes('secretvalue'), false);
    assert.equal(storage.dump()?.includes('utm'), false);
  });

  test('re-validates and filters tampered or corrupted localStorage payloads on read', () => {
    const storage = createMemoryStorage();
    storage.setItem(
      ORIGIN_HISTORY_STORAGE_KEY,
      JSON.stringify([
        {
          code: '490154203237518',
          displayLabel: 'IMEI',
          kind: 'ean13',
          checkedAt: 1_700_000_000_000,
        },
        {
          code: 'https://example.com/01/08934588012112/21/SN998877',
          displayLabel: 'GS1',
          kind: 'gs1_digital_link',
          checkedAt: 1_700_000_001_000,
        },
        {
          code: '8934588012112',
          displayLabel: '893 4588 01211 2',
          kind: 'ean13',
          checkedAt: 1_700_000_002_000,
        },
      ])
    );

    const read = readOriginHistory(storage);
    assert.equal(read.length, 1);
    assert.equal(read[0]?.code, '8934588012112');

    // Malformed JSON never throws.
    storage.setItem(ORIGIN_HISTORY_STORAGE_KEY, '{not-valid-json');
    assert.deepEqual(readOriginHistory(storage), []);

    // Throwing storage never throws.
    const throwingStorage: OriginHistoryStorageLike = {
      getItem: () => {
        throw new Error('SecurityError');
      },
      setItem: () => {
        throw new Error('QuotaExceededError');
      },
      removeItem: () => {
        throw new Error('SecurityError');
      },
    };
    assert.deepEqual(readOriginHistory(throwingStorage), []);
    const afterThrow = recordOriginHistory(
      verifyOriginCode('8934588012112'),
      throwingStorage,
      1_700_000_003_000
    );
    assert.equal(afterThrow.length, 1);
    assert.equal(afterThrow[0]?.code, '8934588012112');
    clearOriginHistory(throwingStorage);
  });
});
