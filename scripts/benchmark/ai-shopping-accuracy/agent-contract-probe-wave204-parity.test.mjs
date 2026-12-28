import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  COMPLETION_BUSINESS_URI_TEMPLATE,
  buildDryRunFixtures,
  evaluateMcpBusinessSlugCompletion,
  redactProbeText,
  runAgentContractProbe,
} from './run-agent-contract-probe.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PROBE_SOURCE_PATH = path.join(HERE, 'run-agent-contract-probe.mjs');
const TEST_SOURCE_PATH = fileURLToPath(import.meta.url);

const UNICODE_DASH_RE = /[\u2013\u2014]/;
const LONE_SURROGATE_RE =
  /(?:^|[^\uD800-\uDBFF])[\uDC00-\uDFFF]|[\uD800-\uDBFF](?![\uDC00-\uDFFF])/;
const SAMPLE_UUID = '12345678-1234-4234-8234-1234567890ab';
const SAMPLE_EMAIL = 'alice.nguyen@example.com';
const SAMPLE_PHONE = '0912345678';
const SAMPLE_PHONE_INTL = '+84 912 345 678';
const SAMPLE_IMEI = '356938035643809';
const SAMPLE_NUMERIC_ID = '9876543210123';

function assertWellFormedString(value, label) {
  assert.equal(typeof value, 'string', `${label} must be a string`);
  if (typeof value.isWellFormed === 'function') {
    assert.equal(value.isWellFormed(), true, `${label} must not contain lone surrogates`);
  }
  assert.equal(LONE_SURROGATE_RE.test(value), false, `${label} must not split UTF-16 surrogates`);
}

test('NFKC-only separator overrides align with server NFC empty-result parity', async () => {
  const nfkcOnlySeparators = ['\u2026', '\uff0e\uff0e', '\uff0d\uff0d'];

  for (const query of nfkcOnlySeparators) {
    const nonEmptyRes = evaluateMcpBusinessSlugCompletion(
      {
        jsonrpc: '2.0',
        id: 'biz-nfkc-sep-non-empty',
        result: {
          completion: {
            values: ['fpt-retail', 'cong-ty-mau'],
            total: 2,
            hasMore: false,
          },
        },
      },
      {
        httpStatus: 200,
        latencyMs: 5,
        expectedId: 'biz-nfkc-sep-non-empty',
        argumentValue: query,
        requireNonEmpty: false,
      }
    );
    assert.equal(
      nonEmptyRes.pass,
      false,
      `NFKC-only separator ${JSON.stringify(query)} must fail when returning slugs`
    );
    const valuesCheck = nonEmptyRes.checks.find((c) => c.id === 'business_slugs_valid');
    assert.equal(valuesCheck?.pass, false);
    assert.match(valuesCheck?.message ?? '', /combining-mark-only query must not return business slugs/);

    const emptyRes = evaluateMcpBusinessSlugCompletion(
      {
        jsonrpc: '2.0',
        id: 'biz-nfkc-sep-empty',
        result: {
          completion: {
            values: [],
            total: 0,
            hasMore: false,
          },
        },
      },
      {
        httpStatus: 200,
        latencyMs: 5,
        expectedId: 'biz-nfkc-sep-empty',
        argumentValue: query,
        requireNonEmpty: false,
      }
    );
    assert.equal(emptyRes.pass, true);

    const fixtures = buildDryRunFixtures({
      businessSpaceQuery: query,
      businessViQuery: query,
    });
    const spaceBody = JSON.parse(fixtures.mcpCompletionResourceBusinessSlugSpace.body);
    const viBody = JSON.parse(fixtures.mcpCompletionResourceBusinessSlugVi.body);
    assert.deepEqual(spaceBody.result.completion.values, []);
    assert.deepEqual(viBody.result.completion.values, []);

    const spaceDryRun = await runAgentContractProbe({
      dryRun: true,
      includeWave200ViProbes: true,
      businessSpaceQuery: query,
    });
    assert.equal(
      spaceDryRun.summary.allPassed,
      true,
      `dry-run businessSpaceQuery ${JSON.stringify(query)} should pass with empty parity`
    );

    const viDryRun = await runAgentContractProbe({
      dryRun: true,
      includeWave200ViProbes: true,
      businessViQuery: query,
    });
    assert.equal(
      viDryRun.summary.allPassed,
      true,
      `dry-run businessViQuery ${JSON.stringify(query)} should pass with empty parity`
    );

    // Live Wave 200 probe sends NFC (unfolded) NFKC-only separators to match server NFC handling.
    const sentQueries = [];
    const liveReport = await runAgentContractProbe({
      dryRun: false,
      baseUrl: 'https://rate.vn',
      delayMs: 0,
      maxRetries: 0,
      includeWave200ViProbes: true,
      businessSpaceQuery: query,
      fetchImpl: async (url, init) => {
        if (new URL(url).pathname === '/api/mcp' && init?.body) {
          const parsed = JSON.parse(init.body);
          if (parsed.params?.ref?.uri === COMPLETION_BUSINESS_URI_TEMPLATE) {
            const val = parsed.params.argument.value;
            sentQueries.push(val);
            return new Response(
              JSON.stringify({
                jsonrpc: '2.0',
                id: parsed.id,
                result: {
                  completion: {
                    values: val === query.normalize('NFC') ? [] : ['fpt-retail'],
                    total: val === query.normalize('NFC') ? 0 : 1,
                    hasMore: false,
                  },
                },
              }),
              {
                status: 200,
                headers: { 'content-type': 'application/json' },
              }
            );
          }
        }
        throw new Error('unexpected endpoint');
      },
    });
    assert.equal(sentQueries.includes(query.normalize('NFC')), true);
    const spaceProbe = liveReport.probes.find(
      (p) => p.id === 'mcp_completion_resource_business_slug_space'
    );
    assert.equal(
      spaceProbe?.pass,
      true,
      `live businessSpaceQuery ${JSON.stringify(query)} should send NFC and pass on empty result`
    );
  }
});

test('redactProbeText truncates UTF-16 surrogate pairs safely at bound and scanLimit', () => {
  const emoji = '\u{1F600}'; // length 2 in UTF-16
  assert.equal(emoji.length, 2);

  // Cutting right between high and low surrogate drops the trailing high surrogate.
  const cutMid = redactProbeText(`abc${emoji}xyz`, 4);
  assert.equal(cutMid, 'abc');
  assertWellFormedString(cutMid, 'cutMid');

  // Exact boundary keeps the full surrogate pair intact.
  const cutExact = redactProbeText(`abc${emoji}xyz`, 5);
  assert.equal(cutExact, `abc${emoji}`);
  assertWellFormedString(cutExact, 'cutExact');

  // Bound=1 on leading surrogate pair yields empty well-formed string.
  const cutOne = redactProbeText(`${emoji}xyz`, 1);
  assert.equal(cutOne, '');
  assertWellFormedString(cutOne, 'cutOne');

  // Default scanLimit (4096) boundary must not split a surrogate pair before normalize.
  const scanBoundaryInput = `${'a'.repeat(4095)}${emoji}tail`;
  const scanBoundaryOut = redactProbeText(scanBoundaryInput, 4096);
  assertWellFormedString(scanBoundaryOut, 'scanBoundaryOut');
  assert.equal(scanBoundaryOut, 'a'.repeat(4095));

  // Verify redactProbeText uses sliceUtf16Safe and does not keep raw text.slice(0, bound).
  const probeSource = fs.readFileSync(PROBE_SOURCE_PATH, 'utf8');
  assert.match(probeSource, /function sliceUtf16Safe\(value,\s*maxLen\)/);
  assert.match(probeSource, /text\s*=\s*sliceUtf16Safe\(text,\s*bound\)/);
  assert.doesNotMatch(probeSource, /text\s*=\s*text\.slice\(0,\s*bound\)/);
});

test('redactProbeText exempts standard timestamps while preserving PII and ID redaction', () => {
  const validTimestamps = [
    '2026-12-28 15:26:51',
    '2026-12-28 15:26:51.123',
    '2026-12-28 15:26:51.123456',
    '2026-12-28 15:26:51.123456789',
    '2026-12-28 15:26:51Z',
    '2026-12-28 15:26:51.123Z',
    '2026-12-28 15:26:51+07:00',
    '2026-12-28 15:26:51-05:00',
    '2026-12-28 15:26:51+0700',
    '2026-12-28 15:26:51 +07:00',
    '2026-12-28 15:26:51.123+07:00',
    '2026-12-28T15:26:51.123Z',
    '2026-12-28T15:26:51.123456+07:00',
    '2024-02-29 08:05:00',
  ];

  for (const ts of validTimestamps) {
    const input = `Probe failed at ${ts} UTC`;
    const redacted = redactProbeText(input, 200);
    assert.equal(redacted, input, `timestamp ${ts} should remain unredacted`);
    assert.equal(redacted.includes('[REDACTED:'), false);
  }

  // Adjacent PII/IMEI/numeric IDs next to valid timestamps must still be redacted.
  assert.equal(
    redactProbeText(`2026-12-28 15:26:51 ${SAMPLE_PHONE}`, 200),
    '2026-12-28 15:26:51 [REDACTED:phone]'
  );
  assert.equal(
    redactProbeText(`2026-12-28 15:26:51 ${SAMPLE_PHONE_INTL}`, 200),
    '2026-12-28 15:26:51 [REDACTED:phone]'
  );
  assert.equal(
    redactProbeText(`2026-12-28 15:26:51 ${SAMPLE_IMEI}`, 200),
    '2026-12-28 15:26:51 [REDACTED:imei_or_serial]'
  );
  assert.equal(
    redactProbeText(`${SAMPLE_IMEI} 2026-12-28 15:26:51`, 200),
    '[REDACTED:imei_or_serial] 2026-12-28 15:26:51'
  );
  assert.equal(
    redactProbeText(`2026-12-28 15:26:51 ${SAMPLE_NUMERIC_ID}`, 200),
    '2026-12-28 15:26:51 [REDACTED:numeric_id]'
  );
  assert.equal(
    redactProbeText(`2026-12-28 15:26:51 ${SAMPLE_EMAIL} ${SAMPLE_UUID}`, 200),
    '2026-12-28 15:26:51 [REDACTED:email] [REDACTED:uuid]'
  );
  assert.equal(
    redactProbeText('2026-12-28 15:26:51+84912345678', 200),
    '2026-12-28 15:26:51[REDACTED:phone]'
  );
  assert.equal(
    redactProbeText('2026-12-28 15:26:51-0912345678', 200),
    '2026-12-28 15:26:51-[REDACTED:phone]'
  );

  // Grouped phone/ID/IMEI following a timestamp must not leak via greedy TZ or fractional groups.
  assert.equal(
    redactProbeText('2026-12-28 15:26:51+0912 345 678', 200),
    '2026-12-28 15:26:51[REDACTED:phone]'
  );
  assert.equal(
    redactProbeText('2026-12-28 15:26:51 +0912 345 678', 200),
    '2026-12-28 15:26:51 [REDACTED:phone]'
  );
  assert.equal(
    redactProbeText('2026-12-28 15:26:51+0912-345-678', 200),
    '2026-12-28 15:26:51[REDACTED:phone]'
  );
  assert.equal(
    redactProbeText('2026-12-28 15:26:51-0912 345 678', 200),
    '2026-12-28 15:26:51-[REDACTED:phone]'
  );
  assert.equal(
    redactProbeText('2026-12-28 15:26:51+09:12 345 678', 200),
    '2026-12-28 15:26:51[REDACTED:phone]'
  );
  assert.equal(
    redactProbeText('2026-12-28 15:26:51+09:12-345-678', 200),
    '2026-12-28 15:26:51[REDACTED:phone]'
  );
  assert.equal(
    redactProbeText('2026-12-28 15:26:51+1234 567 890', 200),
    '2026-12-28 15:26:51[REDACTED:numeric_id]'
  );
  assert.equal(
    redactProbeText('2026-12-28 15:26:51+1234 5678 9012', 200),
    '2026-12-28 15:26:51[REDACTED:numeric_id]'
  );
  assert.equal(
    redactProbeText('2026-12-28 15:26:51+0912 3456 7890 12', 200),
    '2026-12-28 15:26:51[REDACTED:imei_or_serial]'
  );
  assert.equal(
    redactProbeText('2026-12-28 15:26:51.091-234-5678', 200),
    '2026-12-28 15:26:51.[REDACTED:phone]'
  );
  assert.equal(
    redactProbeText('2026-12-28 15:26:51.123+0912-345-678', 200),
    '2026-12-28 15:26:51.123[REDACTED:phone]'
  );
  assert.equal(
    redactProbeText('2026-12-28 15:26:51.123-0912 345 678', 200),
    '2026-12-28 15:26:51.[REDACTED:numeric_id]'
  );
  // Valid TZ followed by standalone phone/ID preserves the TZ and redacts the PII/ID.
  assert.equal(
    redactProbeText('2026-12-28 15:26:51+07:00 0912345678', 200),
    '2026-12-28 15:26:51+07:00 [REDACTED:phone]'
  );
  assert.equal(
    redactProbeText('2026-12-28 15:26:51+07:00, 0912345678', 200),
    '2026-12-28 15:26:51+07:00, [REDACTED:phone]'
  );
  assert.equal(
    redactProbeText('2026-12-28 15:26:51+0700 0912345678', 200),
    '2026-12-28 15:26:51+0700 [REDACTED:phone]'
  );
  // Separated compact TZ offset followed by a grouped phone preserves the offset (matching colon TZ).
  assert.equal(
    redactProbeText('2026-12-28 15:26:51+0700 0912 345 678', 200),
    '2026-12-28 15:26:51+0700 [REDACTED:phone]'
  );
  assert.equal(
    redactProbeText('2026-12-28 15:26:51+0700, 0912 345 678', 200),
    '2026-12-28 15:26:51+0700, [REDACTED:phone]'
  );
  assert.equal(
    redactProbeText('2026-12-28 15:26:51+0700; 0912 345 678', 200),
    '2026-12-28 15:26:51+0700; [REDACTED:phone]'
  );
  assert.equal(
    redactProbeText('2026-12-28 15:26:51+0700) 0912 345 678', 200),
    '2026-12-28 15:26:51+0700) [REDACTED:phone]'
  );
  assert.equal(
    redactProbeText('2026-12-28 15:26:51+0700] 0912 345 678', 200),
    '2026-12-28 15:26:51+0700] [REDACTED:phone]'
  );
  assert.equal(
    redactProbeText('2026-12-28 15:26:51+0700 +84 912 345 678', 200),
    '2026-12-28 15:26:51+0700 [REDACTED:phone]'
  );
  // Non-phone grouped numbers after a compact offset stay fail-closed to protect IMEI/numeric_id prefixes.
  assert.equal(
    redactProbeText('2026-12-28 15:26:51+0700 555 123 4567', 200),
    '2026-12-28 15:26:51[REDACTED:imei_or_serial]'
  );
  // Fractional-second separator handling aligns with the colon-TZ branch.
  assert.equal(
    redactProbeText('2026-12-28T10:00:00.123, 0912345678', 200),
    '2026-12-28T10:00:00.123, [REDACTED:phone]'
  );
  assert.equal(
    redactProbeText('2026-12-28T10:00:00.123, 0912 345 678', 200),
    '2026-12-28T10:00:00.123, [REDACTED:phone]'
  );
  // Suffix lookahead must stop at the next valid exempt timestamp so digits cannot slip through.
  assert.equal(
    redactProbeText('2026-12-28 15:26:51.0912 345 678 2026-12-28 15:27:00', 200),
    '2026-12-28 15:26:51.[REDACTED:phone] 2026-12-28 15:27:00'
  );
  assert.equal(
    redactProbeText('2026-12-28 15:26:51+07:00 123456', 200),
    '2026-12-28 15:26:51[REDACTED:phone]'
  );
  assert.equal(
    redactProbeText('2026-12-28 15:26:51+07:00 123456 2026-12-28 15:27:00', 200),
    '2026-12-28 15:26:51[REDACTED:phone] 2026-12-28 15:27:00'
  );
  assert.equal(
    redactProbeText('2026-12-28 15:26:51+09:12 345 678 2026-12-28 15:27:00', 200),
    '2026-12-28 15:26:51[REDACTED:phone] 2026-12-28 15:27:00'
  );
  assert.equal(
    redactProbeText('2026-12-28 15:26:51.123, 2026-12-28 15:27:00', 200),
    '2026-12-28 15:26:51.123, 2026-12-28 15:27:00'
  );
  assert.equal(
    redactProbeText('2026-12-28 15:26:51.123456789, 2026-12-28 15:27:00', 200),
    '2026-12-28 15:26:51.123456789, 2026-12-28 15:27:00'
  );
  assert.equal(
    redactProbeText('2026-12-28 15:26:51+0700, 2026-12-28 15:27:00', 200),
    '2026-12-28 15:26:51+0700, 2026-12-28 15:27:00'
  );
  assert.equal(
    redactProbeText('2026-12-28 15:26:51+0700 0912 345 678 2026-12-28 15:27:00', 200),
    '2026-12-28 15:26:51+0700 [REDACTED:phone] 2026-12-28 15:27:00'
  );
  assert.equal(
    redactProbeText('2026-12-28 15:26:51.0912 2026-02-31 15:26:51 2026-12-28 15:27:00', 200),
    '2026-12-28 15:26:51.0912 [REDACTED:imei_or_serial] 2026-12-28 15:27:00'
  );
  assert.equal(
    redactProbeText('2026-12-28 15:26:51.123-2026-12-28 15:27:00.1234567890', 200),
    '2026-12-28 15:26:51.[REDACTED:numeric_id]'
  );
  // Hyphen-joined timestamps keep both timestamps intact.
  assert.equal(
    redactProbeText('2026-12-28 15:26:51-2026-12-28 15:27:00', 200),
    '2026-12-28 15:26:51-2026-12-28 15:27:00'
  );
  assert.equal(
    redactProbeText('2026-12-28 15:26:51-1900-01-01 00:00:00', 200),
    '2026-12-28 15:26:51-1900-01-01 00:00:00'
  );

  // Invalid date/time shapes or glued digits must NOT bypass redaction.
  assert.equal(redactProbeText('2026-02-31 15:26:51', 200), '[REDACTED:imei_or_serial]');
  assert.equal(redactProbeText('2026-02-29 15:26:51', 200), '[REDACTED:imei_or_serial]');
  assert.equal(redactProbeText('3569-38-03 56:43:80', 200), '[REDACTED:imei_or_serial]');
  assert.equal(redactProbeText('2026-12-28 15:26:510912345678', 200), '[REDACTED:numeric_id]');
  assert.equal(redactProbeText('02026-12-28 15:26:51', 200), '[REDACTED:imei_or_serial]');
  assert.equal(redactProbeText('2026-12-28 15:26:51.1234567890', 200), '[REDACTED:numeric_id]');
});

test('probe source and wave204 test contain zero Unicode em/en-dashes', () => {
  const probeSource = fs.readFileSync(PROBE_SOURCE_PATH, 'utf8');
  const testSource = fs.readFileSync(TEST_SOURCE_PATH, 'utf8');
  assert.equal(UNICODE_DASH_RE.test(probeSource), false);
  assert.equal(UNICODE_DASH_RE.test(testSource), false);
});
