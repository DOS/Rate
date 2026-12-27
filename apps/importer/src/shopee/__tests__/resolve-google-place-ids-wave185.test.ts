/**
 * DOS/Rate#5859 (Wave 185): CLI cap raise, --only pin batching, and partial-apply audit tests for
 * `resolve-google-place-ids.ts`:
 * - Exported `MAX_CLI_ARG_LENGTH = 65_536` (64 KiB) accepts 500 realistic `place:...` keys and
 *   enforces exact 65,536-char acceptance / 65,537-char rejection in `parseResolveArgs`.
 * - `formatResolvePlan` batches `pin these with --only` output by BOTH `<= MAX_ONLY_KEYS` (500)
 *   AND joined char length `<= MAX_CLI_ARG_LENGTH` (65,536), preserves the exact single-line format
 *   when all keys fit in one batch, and guarantees every emitted batch round-trips cleanly through
 *   `parseResolveArgs`.
 * - `runResolve` throws `PartialResolveApplyError` mid-apply, and `formatErrorMessage` /
 *   `extractPartialApplyAudit` preserve all redacted write audit records without 500-char
 *   truncation while keeping the failure summary bounded and redacted.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  MAX_AUDIT_ENTRIES,
  MAX_CLI_ARG_LENGTH,
  MAX_ONLY_KEYS,
  PartialResolveApplyError,
  extractPartialApplyAudit,
  formatErrorMessage,
  formatResolvePlan,
  parseResolveArgs,
  runResolve,
  type PlaceIdStore,
  type PlaceRow,
  type ResolvePlan,
  type SearchCandidate,
  type SearchFn,
} from '../jobs/resolve-google-place-ids.js';

const VALID_PLACE_ID = 'ChIJN1t_tDeuEmsRUsoyG83frY4';

const makePlace = (modelKey: string, index = 0): PlaceRow => ({
  masterId: `id-${String(index).padStart(4, '0')}`,
  modelKey,
  name: `Place ${index}`,
  address: '1 Nguyen Hue, Quan 1',
  lat: 10.7769,
  lng: 106.7009,
});

const makePlan = (keys: readonly string[]): ResolvePlan => ({
  considered: keys.length,
  searched: keys.length,
  writes: keys.map((key, idx) => ({
    place: makePlace(key, idx),
    googlePlaceId: VALID_PLACE_ID,
    distanceM: 12,
  })),
  noMatch: [],
  ambiguous: [],
  failed: [],
  stoppedEarly: null,
});

const makeRealisticKeys = (count: number): string[] =>
  Array.from(
    { length: count },
    (_, i) => `place:hcm:highlands-coffee-nguyen-hue-branch-${String(i + 1).padStart(4, '0')}`
  );

const makeFixedLengthKey = (index: number, targetLength: number): string => {
  const prefix = `place:b${String(index).padStart(4, '0')}:`;
  const padLen = targetLength - prefix.length;
  assert.ok(padLen >= 1, `targetLength ${targetLength} too short for prefix ${prefix}`);
  return `${prefix}${'a'.repeat(padLen)}`;
};

function extractPinLines(formatted: string): Array<{
  readonly header: string;
  readonly payload: string;
}> {
  return formatted
    .split('\n')
    .filter(line => line.startsWith('pin these with --only'))
    .map(line => {
      const sep = line.indexOf(': ');
      assert.ok(sep > 0, `expected ': ' separator in pin line: ${line.slice(0, 80)}`);
      return {
        header: line.slice(0, sep),
        payload: line.slice(sep + 2),
      };
    });
}

describe('resolve-google-place-ids Wave 185 CLI cap, pin batching, and partial-apply audit (DOS/Rate#5859)', () => {
  describe('MAX_CLI_ARG_LENGTH = 65_536 and parseResolveArgs round-trip', () => {
    it('exports MAX_CLI_ARG_LENGTH as 65_536 and accepts 500 realistic place keys in --only', () => {
      assert.equal(MAX_CLI_ARG_LENGTH, 65_536);
      assert.equal(MAX_ONLY_KEYS, 500);

      const keys = makeRealisticKeys(MAX_ONLY_KEYS);
      const joined = keys.join(',');
      assert.ok(joined.length > 4096, `expected > 4096 chars, got ${joined.length}`);
      assert.ok(joined.length <= MAX_CLI_ARG_LENGTH);

      const parsed = parseResolveArgs(['--only', joined]);
      assert.deepEqual(parsed.only, keys);
      assert.equal(parsed.apply, false);
    });

    it('enforces exact MAX_CLI_ARG_LENGTH acceptance (65,536) and rejects 65,537', () => {
      // 256 keys of 255 chars + 255 commas = 65,535 chars; bump the last key to 256 chars = 65,536.
      const keys = Array.from({ length: 256 }, (_, i) =>
        makeFixedLengthKey(i, i === 255 ? 256 : 255)
      );
      const exact = keys.join(',');
      assert.equal(exact.length, MAX_CLI_ARG_LENGTH);

      const parsed = parseResolveArgs(['--only', exact]);
      assert.deepEqual(parsed.only, keys);

      // Add 1 char to a second key (still <= 256 chars per key) so total length is 65,537.
      const overKeys = [...keys];
      overKeys[0] = makeFixedLengthKey(0, 256);
      const over = overKeys.join(',');
      assert.equal(over.length, MAX_CLI_ARG_LENGTH + 1);

      assert.throws(() => parseResolveArgs(['--only', over]), /too long/);
      assert.throws(
        () => parseResolveArgs([`--${'x'.repeat(MAX_CLI_ARG_LENGTH - 1)}`]),
        /too long/
      );
    });
  });

  describe('formatResolvePlan --only pin batching', () => {
    it('omits pin line when writes is empty and preserves exact single-line format for small plans', () => {
      const emptyOut = formatResolvePlan(makePlan([]));
      assert.equal(extractPinLines(emptyOut).length, 0);

      const smallKeys = ['place:hcm:cafe-a', 'place:hcm:cafe-b', 'place:hn:pho-c'];
      const smallOut = formatResolvePlan(makePlan(smallKeys));
      const pins = extractPinLines(smallOut);
      assert.equal(pins.length, 1);
      assert.equal(pins[0]!.header, 'pin these with --only');
      assert.equal(pins[0]!.payload, smallKeys.join(','));
      assert.deepEqual(parseResolveArgs(['--only', pins[0]!.payload]).only, smallKeys);
    });

    it('keeps 500 realistic keys on a single pin line and round-trips cleanly through parseResolveArgs', () => {
      const keys = makeRealisticKeys(MAX_ONLY_KEYS);
      const out = formatResolvePlan(makePlan(keys));
      const pins = extractPinLines(out);
      assert.equal(pins.length, 1);
      assert.equal(pins[0]!.header, 'pin these with --only');
      assert.ok(pins[0]!.payload.length <= MAX_CLI_ARG_LENGTH);
      assert.deepEqual(parseResolveArgs(['--only', pins[0]!.payload]).only, keys);
    });

    it('batches by MAX_ONLY_KEYS (500) when more than 500 short keys are planned', () => {
      const keys501 = Array.from({ length: 501 }, (_, i) => `place:k${i}`);
      const out501 = formatResolvePlan(makePlan(keys501));
      const pins501 = extractPinLines(out501);
      assert.equal(pins501.length, 2);
      assert.equal(pins501[0]!.header, 'pin these with --only (batch 1/2)');
      assert.equal(pins501[1]!.header, 'pin these with --only (batch 2/2)');

      const roundTripped501: string[] = [];
      for (const pin of pins501) {
        assert.ok(pin.payload.length <= MAX_CLI_ARG_LENGTH);
        const parsed = parseResolveArgs(['--only', pin.payload]);
        assert.ok(parsed.only !== undefined);
        assert.ok(parsed.only.length <= MAX_ONLY_KEYS);
        roundTripped501.push(...parsed.only);
      }
      assert.deepEqual(roundTripped501, keys501);

      const keys1001 = Array.from({ length: 1001 }, (_, i) => `place:m${i}`);
      const pins1001 = extractPinLines(formatResolvePlan(makePlan(keys1001)));
      assert.equal(pins1001.length, 3);
      assert.deepEqual(
        pins1001.map(p => p.header),
        [
          'pin these with --only (batch 1/3)',
          'pin these with --only (batch 2/3)',
          'pin these with --only (batch 3/3)',
        ]
      );
      const roundTripped1001 = pins1001.flatMap(p => parseResolveArgs(['--only', p.payload]).only!);
      assert.deepEqual(roundTripped1001, keys1001);
    });

    it('batches by MAX_CLI_ARG_LENGTH (65,536) when <= 500 long keys exceed 64 KiB', () => {
      const longKeys = Array.from({ length: 300 }, (_, i) => makeFixedLengthKey(i, 250));
      assert.ok(longKeys.join(',').length > MAX_CLI_ARG_LENGTH);

      const pins = extractPinLines(formatResolvePlan(makePlan(longKeys)));
      assert.equal(pins.length, 2);
      assert.equal(pins[0]!.header, 'pin these with --only (batch 1/2)');
      assert.equal(pins[1]!.header, 'pin these with --only (batch 2/2)');

      const collected: string[] = [];
      for (const pin of pins) {
        assert.ok(
          pin.payload.length <= MAX_CLI_ARG_LENGTH,
          `batch payload ${pin.payload.length} exceeded ${MAX_CLI_ARG_LENGTH}`
        );
        const parsed = parseResolveArgs(['--only', pin.payload]);
        assert.ok(parsed.only !== undefined);
        assert.ok(parsed.only.length <= MAX_ONLY_KEYS);
        collected.push(...parsed.only);
      }
      assert.deepEqual(collected, longKeys);
    });

    it('handles the exact 65,536 vs 65,537 char boundary cleanly', () => {
      const exactKeys = Array.from({ length: 256 }, (_, i) =>
        makeFixedLengthKey(i, i === 255 ? 256 : 255)
      );
      assert.equal(exactKeys.join(',').length, MAX_CLI_ARG_LENGTH);

      const exactPins = extractPinLines(formatResolvePlan(makePlan(exactKeys)));
      assert.equal(exactPins.length, 1);
      assert.equal(exactPins[0]!.header, 'pin these with --only');
      assert.equal(exactPins[0]!.payload.length, MAX_CLI_ARG_LENGTH);
      assert.deepEqual(parseResolveArgs(['--only', exactPins[0]!.payload]).only, exactKeys);

      const overKeys = [...exactKeys];
      overKeys[0] = makeFixedLengthKey(0, 256);
      assert.equal(overKeys.join(',').length, MAX_CLI_ARG_LENGTH + 1);

      const overPins = extractPinLines(formatResolvePlan(makePlan(overKeys)));
      assert.equal(overPins.length, 2);
      assert.equal(overPins[0]!.header, 'pin these with --only (batch 1/2)');
      assert.equal(overPins[1]!.header, 'pin these with --only (batch 2/2)');
      for (const pin of overPins) {
        assert.ok(pin.payload.length <= MAX_CLI_ARG_LENGTH);
      }
      assert.deepEqual(
        overPins.flatMap(p => parseResolveArgs(['--only', p.payload]).only!),
        overKeys
      );
    });

    it('batches plans exceeding both 500 keys and 64 KiB with every batch valid', () => {
      const keys = Array.from({ length: 620 }, (_, i) => makeFixedLengthKey(i, 180));
      const pins = extractPinLines(formatResolvePlan(makePlan(keys)));
      assert.ok(pins.length >= 2);

      const collected: string[] = [];
      for (let i = 0; i < pins.length; i += 1) {
        const pin = pins[i]!;
        assert.equal(pin.header, `pin these with --only (batch ${i + 1}/${pins.length})`);
        assert.ok(pin.payload.length <= MAX_CLI_ARG_LENGTH);
        const parsed = parseResolveArgs(['--only', pin.payload]);
        assert.ok(parsed.only !== undefined);
        assert.ok(parsed.only.length <= MAX_ONLY_KEYS);
        collected.push(...parsed.only);
      }
      assert.deepEqual(collected, keys);
    });

    it('deduplicates repeated model keys while preserving first-seen order across batches', () => {
      const keys = ['place:hcm:a', 'place:hcm:b', 'place:hcm:a', 'place:hcm:c', 'place:hcm:b'];
      const pins = extractPinLines(formatResolvePlan(makePlan(keys)));
      assert.equal(pins.length, 1);
      assert.equal(pins[0]!.header, 'pin these with --only');
      assert.equal(pins[0]!.payload, 'place:hcm:a,place:hcm:b,place:hcm:c');
      assert.deepEqual(parseResolveArgs(['--only', pins[0]!.payload]).only, [
        'place:hcm:a',
        'place:hcm:b',
        'place:hcm:c',
      ]);
    });
  });

  describe('PartialResolveApplyError and formatErrorMessage audit preservation', () => {
    it('preserves full partial-apply audit trail beyond 500 chars while redacting secrets', async () => {
      const total = 26;
      const keys = makeRealisticKeys(total);
      const places = keys.map((key, idx) => makePlace(key, idx));
      const fakeSecret = ['sb_', 'secret_', 'partial_', 'audit_', 'fixture'].join('');
      const fakeGoogleKey = ['AIza', 'SyFixture', 'PartialAudit', 'Key001'].join('');
      const env: NodeJS.ProcessEnv = {
        SUPABASE_SECRET_KEY: fakeSecret,
        GOOGLE_PLACES_SERVER_KEY: fakeGoogleKey,
      };

      let writes = 0;
      const store: PlaceIdStore = {
        listUnresolved: async () => places,
        setPlaceId: async () => {
          writes += 1;
          if (writes === total) {
            throw new Error(`db failure with ${fakeSecret} and key=${fakeGoogleKey}`);
          }
          return true;
        },
      };
      const search: SearchFn = async p =>
        [
          {
            id: VALID_PLACE_ID,
            name: p.name,
            lat: p.lat,
            lng: p.lng,
          },
        ] satisfies SearchCandidate[];

      let caught: unknown;
      try {
        await runResolve(store, search, { apply: true, expect: total, maxCalls: 100 });
      } catch (err) {
        caught = err;
      }

      assert.ok(caught instanceof PartialResolveApplyError);
      assert.ok(caught instanceof Error);
      assert.equal('cause' in caught, false);
      assert.equal(caught.writtenSoFar.length, total);
      assert.equal(
        caught.writtenSoFar[total - 1],
        `UNCONFIRMED (write threw; verify DB): ${keys[total - 1]!}  ${VALID_PLACE_ID}`
      );
      assert.equal(Object.isFrozen(caught.writtenSoFar), true);

      const audit = extractPartialApplyAudit(caught, env);
      assert.ok(audit !== null);
      assert.equal(audit.writtenSoFar.length, total);
      assert.equal(audit.summary.includes(fakeSecret), false);
      assert.equal(audit.summary.includes(fakeGoogleKey), false);
      assert.match(audit.summary, /^after 25 of 26 place\(s\) written; stopped at /);

      const formatted = formatErrorMessage(caught, env);
      assert.ok(formatted.length > 500, `expected full audit > 500 chars, got ${formatted.length}`);
      assert.equal(formatted.includes(fakeSecret), false);
      assert.equal(formatted.includes(fakeGoogleKey), false);
      assert.match(formatted, /written so far:\n {2}/);
      for (let i = 0; i < total - 1; i += 1) {
        assert.ok(
          formatted.includes(`${keys[i]!}  ${VALID_PLACE_ID}`),
          `missing completed write record #${i + 1}`
        );
      }
    });

    it('omits written so far block when 0 places were written and keeps non-audit summary bounded', () => {
      const fakeSecret = ['sb_', 'secret_', 'zero_', 'written_', 'fixture'].join('');
      const env: NodeJS.ProcessEnv = { SUPABASE_SECRET_KEY: fakeSecret };
      const longSummary = `${'x'.repeat(700)} leaked=${fakeSecret}`;
      const emptyPartial = new PartialResolveApplyError(longSummary, []);

      const formatted = formatErrorMessage(emptyPartial, env);
      assert.equal(formatted.includes('written so far:'), false);
      assert.equal(formatted.includes(fakeSecret), false);
      assert.ok(formatted.length <= 500);

      // Non-partial errors stay bounded at 500 chars and return null from extractPartialApplyAudit.
      assert.equal(extractPartialApplyAudit(new Error('plain error'), env), null);
      assert.equal(extractPartialApplyAudit('plain string', env), null);
      assert.equal(extractPartialApplyAudit(null, env), null);
      assert.equal(formatErrorMessage(new Error('y'.repeat(900)), env).length, 500);
    });

    it('redacts secrets and handles hostile fields inside PartialResolveApplyError safely', () => {
      const fakeSecret = ['sb_', 'secret_', 'auditline_', 'fixture'].join('');
      const env: NodeJS.ProcessEnv = { SUPABASE_SECRET_KEY: fakeSecret };

      const errWithSecretLine = new PartialResolveApplyError('summary text', [
        `place:hcm:a  ${VALID_PLACE_ID} ${fakeSecret}`,
        `place:hcm:b  ${VALID_PLACE_ID}\uD800\nnext`,
      ]);
      const audit = extractPartialApplyAudit(errWithSecretLine, env);
      assert.ok(audit !== null);
      assert.equal(audit.writtenSoFar.length, 2);
      assert.equal(audit.writtenSoFar[0]!.includes(fakeSecret), false);
      assert.match(audit.writtenSoFar[0]!, /\[REDACTED\]/);
      assert.equal(audit.writtenSoFar[1]!.includes('\uD800'), false);
      assert.equal(audit.writtenSoFar[1]!.includes('\n'), false);

      // Hostile throwing summary getter falls back cleanly without leaking or throwing.
      const hostile = new PartialResolveApplyError('fallback summary', [
        'place:hcm:c  id1234567890',
      ]);
      Object.defineProperty(hostile, 'summary', {
        enumerable: true,
        configurable: true,
        get() {
          throw new Error(`GETTER_LEAK_${fakeSecret}`);
        },
      });
      const hostileAudit = extractPartialApplyAudit(hostile, env);
      assert.ok(hostileAudit !== null);
      assert.equal(hostileAudit.summary.includes(fakeSecret), false);
      assert.equal(hostileAudit.summary.includes('GETTER_LEAK_'), false);
      assert.equal(hostileAudit.writtenSoFar.length, 1);
    });

    it('bounds sparse and oversized writtenSoFar arrays without hanging and snapshots once in constructor', () => {
      assert.equal(MAX_AUDIT_ENTRIES, 10_000);

      // Huge sparse array with only 2 populated slots must complete in O(populated) time.
      const sparse = new Array<string>(0xffff_ffff);
      sparse[0] = `place:hcm:first  ${VALID_PLACE_ID}`;
      sparse[500_000_000] = `place:hcm:second  ${VALID_PLACE_ID}`;
      const sparseErr = new PartialResolveApplyError('sparse summary', sparse);
      assert.deepEqual(sparseErr.writtenSoFar, [
        `place:hcm:first  ${VALID_PLACE_ID}`,
        `place:hcm:second  ${VALID_PLACE_ID}`,
      ]);

      // Tampering writtenSoFar on an existing instance to a huge sparse array is also O(populated).
      const tampered = new PartialResolveApplyError('tampered', []);
      Object.defineProperty(tampered, 'writtenSoFar', {
        enumerable: true,
        configurable: true,
        value: sparse,
      });
      const tamperedAudit = extractPartialApplyAudit(tampered, {});
      assert.ok(tamperedAudit !== null);
      assert.deepEqual(tamperedAudit.writtenSoFar, [
        `place:hcm:first  ${VALID_PLACE_ID}`,
        `place:hcm:second  ${VALID_PLACE_ID}`,
      ]);

      // Oversized dense array is capped at MAX_AUDIT_ENTRIES.
      const oversized = Array.from(
        { length: MAX_AUDIT_ENTRIES + 25 },
        (_, i) => `place:hcm:k${i}  ${VALID_PLACE_ID}`
      );
      const oversizedErr = new PartialResolveApplyError('oversized', oversized);
      assert.equal(oversizedErr.writtenSoFar.length, MAX_AUDIT_ENTRIES);
      const oversizedAudit = extractPartialApplyAudit(oversizedErr, {});
      assert.ok(oversizedAudit !== null);
      assert.equal(oversizedAudit.writtenSoFar.length, MAX_AUDIT_ENTRIES);

      // Single-pass snapshot prevents divergence between message and writtenSoFar.
      let reads = 0;
      const toctouArr = Object.defineProperty([''], '0', {
        enumerable: true,
        configurable: true,
        get() {
          reads += 1;
          return `place:hcm:read-${reads}  ${VALID_PLACE_ID}`;
        },
      });
      const toctouErr = new PartialResolveApplyError('single pass', toctouArr);
      assert.equal(reads, 1);
      assert.deepEqual(toctouErr.writtenSoFar, [`place:hcm:read-1  ${VALID_PLACE_ID}`]);
      assert.match(toctouErr.message, /place:hcm:read-1/);
    });

    it('preserves metadata-first progress prefix when underlying DB error exceeds 500 chars', async () => {
      const places = [makePlace('place:hcm:aaa-ok', 1), makePlace('place:hcm:bbb-fail', 2)];
      let writes = 0;
      const store: PlaceIdStore = {
        listUnresolved: async () => places,
        setPlaceId: async () => {
          writes += 1;
          if (writes === 2) {
            throw new Error(`db error: ${'e'.repeat(700)}`);
          }
          return true;
        },
      };
      const search: SearchFn = async p => [
        { id: VALID_PLACE_ID, name: p.name, lat: p.lat, lng: p.lng },
      ];

      let caught: unknown;
      try {
        await runResolve(store, search, { apply: true, expect: 2, maxCalls: 10 });
      } catch (err) {
        caught = err;
      }

      assert.ok(caught instanceof PartialResolveApplyError);
      assert.equal('cause' in caught, false);
      const formatted = formatErrorMessage(caught, {});
      const firstLine = formatted.split('\n')[0]!;
      assert.ok(firstLine.length <= 500, `summary exceeded 500 chars: ${firstLine.length}`);
      assert.match(firstLine, /^after 1 of 2 place\(s\) written; stopped at place:hcm:bbb-fail: /);
      assert.match(
        formatted,
        new RegExp(
          `written so far:\\n  place:hcm:aaa-ok  ${VALID_PLACE_ID}\\n  UNCONFIRMED \\(write threw; verify DB\\): place:hcm:bbb-fail  ${VALID_PLACE_ID}`
        )
      );
    });
  });
});
