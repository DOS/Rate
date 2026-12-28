import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  COMPLETION_BUSINESS_URI_TEMPLATE,
  COMPLETION_DIGEST_URI_TEMPLATE,
  COMPLETION_PRODUCT_URI_TEMPLATE,
  COMPLETION_PROMPT_BUILD_PLAN,
  COMPLETION_PROMPT_COMPARE_PRODUCTS,
  COMPLETION_VERSUS_URI_TEMPLATE,
  buildDryRunFixtures,
  evaluateMcpBusinessSlugCompletion,
  evaluateMcpCompletionComplete,
  evaluateMcpCompletionLengthHygiene,
  evaluateMcpContextCompletion,
  evaluateMcpPromptsGet,
  evaluateMcpPromptsList,
  evaluateMcpResourceRead,
  evaluateMcpResourceTemplatesList,
  evaluateMcpResourcesList,
  evaluateMcpToolsList,
  evaluateMcpVersusNonRetailFailClosed,
  evaluateMcpViCompletion,
  foldVietnameseCompletionText,
  hasCanonicalRateOriginUrl,
  normalizeBusinessSlugPrefix,
  redactProbeText,
  runAgentContractProbe,
  evaluateAiDigestJson,
  evaluateBuyOrWait,
} from './run-agent-contract-probe.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PROBE_SOURCE_PATH = path.join(HERE, 'run-agent-contract-probe.mjs');
const TEST_SOURCE_PATH = fileURLToPath(import.meta.url);

const UNICODE_DASH_RE = /[\u2013\u2014]/;
const CONTROL_CHAR_RE = /[\u0000-\u001F\u007F-\u009F]/;
const SAMPLE_UUID = '12345678-1234-4234-8234-1234567890ab';
const SAMPLE_EMAIL = 'alice.nguyen@example.com';
const SAMPLE_PHONE = '+84 912 345 678';
const SAMPLE_PHONE_PLAIN = '0912345678';
const SAMPLE_NUMERIC_ID = '987654321012';
const FULLWIDTH_EMAIL = '\uff41\uff4c\uff49\uff43\uff45\uff20\uff45\uff58\uff41\uff4d\uff50\uff4c\uff45\uff0e\uff43\uff4f\uff4d';
const FULLWIDTH_UUID =
  '\uff11\uff12\uff13\uff14\uff15\uff16\uff17\uff18\uff0d\uff11\uff12\uff13\uff14\uff0d\uff14\uff12\uff13\uff14\uff0d\uff18\uff12\uff13\uff14\uff0d\uff11\uff12\uff13\uff14\uff15\uff16\uff17\uff18\uff19\uff10\uff41\uff42';
const FULLWIDTH_PHONE = '\uff10\uff19\uff11\uff12\uff0d\uff13\uff14\uff15\uff0d\uff16\uff17\uff18';
const FULLWIDTH_PHONE_PLAIN = '\uff10\uff19\uff11\uff12\uff13\uff14\uff15\uff16\uff17\uff18';
const FULLWIDTH_NUMERIC_ID = '\uff19\uff18\uff17\uff16\uff15\uff14\uff13\uff12\uff11\uff10\uff11\uff12';
const FULLWIDTH_PREFIXED_UUID = `\uff49\uff44${FULLWIDTH_UUID}`;
const FULLWIDTH_BIZ_QUERY = '\uff26\uff30\uff34\u3000\uff32\uff45\uff54\uff41\uff49\uff4c';
const EM_DASH = '\u2014';
const EN_DASH = '\u2013';

function assertNoLeakedSecretsOrControlChars(text, label) {
  assert.equal(typeof text, 'string', `${label} must be a string`);
  assert.equal(UNICODE_DASH_RE.test(text), false, `${label} must not contain em/en-dashes`);
  assert.equal(CONTROL_CHAR_RE.test(text), false, `${label} must not contain control chars`);
  const lowered = text.toLowerCase();
  const normalized = lowered.normalize('NFKC');
  for (const forbidden of [
    SAMPLE_UUID,
    SAMPLE_EMAIL,
    'alice@example.com',
    SAMPLE_PHONE,
    SAMPLE_PHONE_PLAIN,
    '0912-345-678',
    SAMPLE_NUMERIC_ID,
    FULLWIDTH_EMAIL,
    FULLWIDTH_UUID,
    FULLWIDTH_PHONE,
    FULLWIDTH_PHONE_PLAIN,
  ]) {
    assert.equal(
      lowered.includes(forbidden.toLowerCase()),
      false,
      `${label} leaked raw ${forbidden}: ${text}`
    );
    assert.equal(
      normalized.includes(forbidden.normalize('NFKC').toLowerCase()),
      false,
      `${label} leaked normalized ${forbidden}: ${text}`
    );
  }
}

test('embedded UUIDs without boundaries (id<uuid>, 0x<uuid>, hex-adjacent) are rejected', async () => {
  const rejectedQueries = [
    [`id${SAMPLE_UUID}`, 'uuid'],
    [`0x${SAMPLE_UUID}`, 'uuid'],
    [`a${SAMPLE_UUID}`, 'uuid'],
    [`${SAMPLE_UUID}f`, 'uuid'],
    [`prefix${SAMPLE_UUID}suffix`, 'uuid'],
  ];

  for (const [query, expectedKind] of rejectedQueries) {
    await assert.rejects(
      () => runAgentContractProbe({ dryRun: true, businessSpaceQuery: query }),
      new RegExp(`sensitive identifier rejected \\(${expectedKind}\\)`),
      `businessSpaceQuery should reject ${query}`
    );
    await assert.rejects(
      () => runAgentContractProbe({ dryRun: true, businessViQuery: query }),
      new RegExp(`sensitive identifier rejected \\(${expectedKind}\\)`),
      `businessViQuery should reject ${query}`
    );

    const slugRes = evaluateMcpBusinessSlugCompletion(
      {
        jsonrpc: '2.0',
        id: 'biz-uuid-1',
        result: {
          completion: {
            values: [query.toLowerCase()],
            total: 1,
            hasMore: false,
          },
        },
      },
      {
        httpStatus: 200,
        latencyMs: 5,
        expectedId: 'biz-uuid-1',
        argumentValue: '',
      }
    );
    assert.equal(slugRes.pass, false, `business slug completion must fail for ${query}`);
    assert.equal(slugRes.details.redactedValueCount, 1);
    assert.equal(slugRes.details.values[0], '[REDACTED:uuid]');
    assertNoLeakedSecretsOrControlChars(JSON.stringify(slugRes), `slugRes(${query})`);
  }
});

test('NFKC normalization catches full-width digits, email, UUID, and folds full-width text', async () => {
  assert.equal(foldVietnameseCompletionText(FULLWIDTH_BIZ_QUERY), 'fpt retail');
  assert.equal(
    foldVietnameseCompletionText('\uff23\u00f4\uff4e\uff47\u3000\uff54\uff59'),
    'cong ty'
  );

  const rejectedQueries = [
    [FULLWIDTH_PHONE_PLAIN, 'phone'],
    [FULLWIDTH_PHONE, 'phone'],
    [FULLWIDTH_NUMERIC_ID, 'numeric_id'],
    [FULLWIDTH_EMAIL, 'email'],
    [FULLWIDTH_UUID, 'uuid'],
    [FULLWIDTH_PREFIXED_UUID, 'uuid'],
    [`abcdefab${EN_DASH}abcd${EN_DASH}abcd${EN_DASH}abcd${EN_DASH}abcdefabcdef`, 'uuid'],
    [`1234\u200B5678-1234-4234-8234-1234567890ab`, 'uuid'],
  ];

  for (const [query, expectedKind] of rejectedQueries) {
    await assert.rejects(
      () => runAgentContractProbe({ dryRun: true, businessSpaceQuery: query }),
      new RegExp(`sensitive identifier rejected \\(${expectedKind}\\)`),
      `businessSpaceQuery should reject full-width ${expectedKind}`
    );
    await assert.rejects(
      () => runAgentContractProbe({ dryRun: true, businessViQuery: query }),
      new RegExp(`sensitive identifier rejected \\(${expectedKind}\\)`),
      `businessViQuery should reject full-width ${expectedKind}`
    );
  }

  // Full-width non-sensitive business query passes dry-run after NFKC folding.
  const okReport = await runAgentContractProbe({
    dryRun: true,
    includeWave200ViProbes: true,
    businessSpaceQuery: FULLWIDTH_BIZ_QUERY,
  });
  assert.equal(okReport.summary.allPassed, true);

  // Live Wave 200 probe sends NFKC-normalized business query to the server.
  const sentBusinessQueries = [];
  await runAgentContractProbe({
    dryRun: false,
    baseUrl: 'https://rate.vn',
    delayMs: 0,
    maxRetries: 0,
    includeWave200ViProbes: true,
    businessSpaceQuery: FULLWIDTH_BIZ_QUERY,
    fetchImpl: async (url, init) => {
      if (new URL(url).pathname === '/api/mcp' && init?.body) {
        const parsed = JSON.parse(init.body);
        if (parsed.params?.ref?.uri === COMPLETION_BUSINESS_URI_TEMPLATE) {
          sentBusinessQueries.push(parsed.params.argument.value);
        }
      }
      throw new Error(`boom ${EM_DASH} first ${EN_DASH} second`);
    },
  });
  assert.equal(sentBusinessQueries.includes('FPT Retail'), true);
  assert.equal(sentBusinessQueries.includes(FULLWIDTH_BIZ_QUERY), false);

  // Verify buildErrorProbeRecord replaces ALL em/en-dashes globally in probe.error.
  const errReport = await runAgentContractProbe({
    dryRun: false,
    baseUrl: 'https://rate.vn',
    delayMs: 0,
    maxRetries: 0,
    fetchImpl: async () => {
      throw new Error(`fail ${EM_DASH} one ${EN_DASH} two`);
    },
  });
  assert.equal(errReport.probes[0].error, 'fail - one - two');
  assert.equal(UNICODE_DASH_RE.test(errReport.probes[0].error), false);
});

test('redactProbeText strips PII, full-width PII, UUIDs, control chars, dashes, and truncates safely', () => {
  const input = [
    `Failed for ${SAMPLE_EMAIL}`,
    `and ${FULLWIDTH_EMAIL}`,
    `id${SAMPLE_UUID}`,
    `0x${SAMPLE_UUID}`,
    `fw=${FULLWIDTH_UUID}`,
    `tel=${SAMPLE_PHONE}`,
    `fwTel=${FULLWIDTH_PHONE}`,
    `num=${SAMPLE_NUMERIC_ID}`,
    `ctrl=\u0000\u0007\n\t`,
    `dashes=${EM_DASH}${EN_DASH}`,
    `bidi=\u202Eabc`,
  ].join(' ');
  const redacted = redactProbeText(input, 200);
  assertNoLeakedSecretsOrControlChars(redacted, 'redactProbeText');
  assert.ok(redacted.includes('[REDACTED:email]'));
  assert.ok(redacted.includes('[REDACTED:uuid]'));
  assert.ok(redacted.includes('[REDACTED:phone]'));
  assert.ok(redacted.includes('[REDACTED:numeric_id]'));
  assert.ok(redacted.length <= 200);

  // Truncation boundary must not leave an incomplete [REDACTED tag fragment.
  const boundaryInput = `${'x'.repeat(35)} ${SAMPLE_EMAIL}`;
  const truncated = redactProbeText(boundaryInput, 42);
  assert.equal(truncated, 'x'.repeat(35));
  assertNoLeakedSecretsOrControlChars(truncated, 'redactProbeText(boundary)');

  // Mid-word cut that leaves empty prefix returns bounded [REDACTED] when space permits.
  assert.equal(redactProbeText(SAMPLE_EMAIL, 12), '[REDACTED]');
});

test('all 12 jsonrpc_valid checks redact PII, UUIDs, control chars, and dashes in error.message', () => {
  const hostileMessage = `RPC failed for ${SAMPLE_EMAIL} ${FULLWIDTH_EMAIL} id${SAMPLE_UUID} ${FULLWIDTH_PHONE} ${SAMPLE_PHONE}\n\u0007 ${EM_DASH} ${EN_DASH}`;
  const errorPayload = {
    jsonrpc: '2.0',
    id: 'err-1',
    error: { code: -32602, message: hostileMessage },
  };

  const results = [
    ['tools/list', evaluateMcpToolsList(errorPayload, { latencyMs: 5 })],
    ['prompts/list', evaluateMcpPromptsList(errorPayload, { latencyMs: 5 })],
    ['prompts/get', evaluateMcpPromptsGet(errorPayload, { latencyMs: 5 })],
    ['resources/list', evaluateMcpResourcesList(errorPayload, { latencyMs: 5 })],
    ['resources/read', evaluateMcpResourceRead(errorPayload, { latencyMs: 5 })],
    ['resources/templates/list', evaluateMcpResourceTemplatesList(errorPayload, { latencyMs: 5 })],
    [
      'completion_digest',
      evaluateMcpCompletionComplete(errorPayload, {
        expectedId: 'err-1',
        uriTemplate: COMPLETION_DIGEST_URI_TEMPLATE,
        latencyMs: 5,
      }),
    ],
    [
      'completion_context',
      evaluateMcpContextCompletion(errorPayload, {
        expectedId: 'err-1',
        refType: 'ref/resource',
        refLabel: COMPLETION_PRODUCT_URI_TEMPLATE,
        argumentName: 'slug',
        latencyMs: 5,
      }),
    ],
    [
      'completion_vi',
      evaluateMcpViCompletion(errorPayload, {
        expectedId: 'err-1',
        refType: 'ref/prompt',
        refLabel: COMPLETION_PROMPT_BUILD_PLAN,
        argumentName: 'goal',
        latencyMs: 5,
      }),
    ],
    [
      'completion_business',
      evaluateMcpBusinessSlugCompletion(errorPayload, {
        expectedId: 'err-1',
        argumentValue: 'fpt',
        latencyMs: 5,
      }),
    ],
    [
      'completion_versus_non_retail',
      evaluateMcpVersusNonRetailFailClosed(errorPayload, {
        expectedId: 'err-1',
        category: 'restaurants',
        latencyMs: 5,
      }),
    ],
    [
      'completion_length_hygiene',
      evaluateMcpCompletionLengthHygiene(errorPayload, {
        expectedId: 'err-1',
        refType: 'ref/prompt',
        refLabel: COMPLETION_PROMPT_COMPARE_PRODUCTS,
        argumentName: 'query_or_slugs',
        latencyMs: 5,
      }),
    ],
  ];

  for (const [label, res] of results) {
    assert.equal(res.pass, false, `${label} must fail on RPC error`);
    const check = res.checks.find((c) => c.id === 'jsonrpc_valid');
    assert.ok(check, `${label} must include jsonrpc_valid`);
    assert.equal(check.pass, false, `${label} jsonrpc_valid must fail`);
    assertNoLeakedSecretsOrControlChars(check.message, `${label}.message`);
    assertNoLeakedSecretsOrControlChars(check.sample, `${label}.sample`);
    assert.ok(check.sample.includes('[REDACTED:email]'), `${label} sample must redact email`);
  }

  // resources/read fallback firstContent.uri must also be redacted.
  const badUriRes = evaluateMcpResourceRead(
    {
      jsonrpc: '2.0',
      id: 'res-uri-1',
      result: {
        contents: [
          {
            uri: `rate://leak/${SAMPLE_EMAIL}/0x${SAMPLE_UUID}\n${EM_DASH}`,
            mimeType: 'text/plain',
            text: 'bad',
          },
        ],
      },
    },
    { uri: 'rate://llms.txt', latencyMs: 5 }
  );
  const badUriCheck = badUriRes.checks.find((c) => c.id === 'jsonrpc_valid');
  assert.equal(badUriCheck.pass, false);
  assertNoLeakedSecretsOrControlChars(badUriCheck.sample, 'resources/read.uri');
  assert.ok(badUriCheck.sample.includes('[REDACTED:email]'));
  assert.ok(badUriCheck.sample.includes('[REDACTED:uuid]'));
});

test('all 6 completion jsonrpc_valid checks redact mismatched observed and expected IDs', () => {
  const hostileObservedId = `id${SAMPLE_UUID}-${SAMPLE_EMAIL}-${FULLWIDTH_PHONE}\n${EM_DASH}`;
  const hostileExpectedId = `exp-${FULLWIDTH_EMAIL}-0x${SAMPLE_UUID}\u0007${EN_DASH}`;
  const mismatchedPayload = {
    jsonrpc: '2.0',
    id: hostileObservedId,
    result: {
      completion: {
        values: ['smartphones'],
        total: 1,
        hasMore: false,
      },
    },
  };

  const results = [
    [
      'completion_digest',
      evaluateMcpCompletionComplete(mismatchedPayload, {
        expectedId: hostileExpectedId,
        uriTemplate: COMPLETION_DIGEST_URI_TEMPLATE,
        latencyMs: 5,
      }),
    ],
    [
      'completion_context',
      evaluateMcpContextCompletion(mismatchedPayload, {
        expectedId: hostileExpectedId,
        refType: 'ref/resource',
        refLabel: COMPLETION_PRODUCT_URI_TEMPLATE,
        argumentName: 'slug',
        latencyMs: 5,
      }),
    ],
    [
      'completion_vi',
      evaluateMcpViCompletion(mismatchedPayload, {
        expectedId: hostileExpectedId,
        refType: 'ref/prompt',
        refLabel: COMPLETION_PROMPT_BUILD_PLAN,
        argumentName: 'goal',
        latencyMs: 5,
      }),
    ],
    [
      'completion_business',
      evaluateMcpBusinessSlugCompletion(mismatchedPayload, {
        expectedId: hostileExpectedId,
        argumentValue: 'fpt',
        latencyMs: 5,
      }),
    ],
    [
      'completion_versus_non_retail',
      evaluateMcpVersusNonRetailFailClosed(
        {
          jsonrpc: '2.0',
          id: hostileObservedId,
          result: { completion: { values: [], total: 0, hasMore: false } },
        },
        {
          expectedId: hostileExpectedId,
          category: 'restaurants',
          latencyMs: 5,
        }
      ),
    ],
    [
      'completion_length_hygiene',
      evaluateMcpCompletionLengthHygiene(mismatchedPayload, {
        expectedId: hostileExpectedId,
        refType: 'ref/prompt',
        refLabel: COMPLETION_PROMPT_COMPARE_PRODUCTS,
        argumentName: 'query_or_slugs',
        latencyMs: 5,
      }),
    ],
  ];

  for (const [label, res] of results) {
    const check = res.checks.find((c) => c.id === 'jsonrpc_valid');
    assert.ok(check, `${label} must include jsonrpc_valid`);
    assert.equal(check.pass, false, `${label} jsonrpc_valid must fail on id mismatch`);
    assertNoLeakedSecretsOrControlChars(check.message, `${label}.message`);
    assertNoLeakedSecretsOrControlChars(check.sample, `${label}.sample`);
    assert.ok(check.message.includes('[REDACTED:uuid]'), `${label} message must redact uuid`);
    assert.ok(check.message.includes('[REDACTED:email]'), `${label} message must redact email`);
    assert.ok(check.sample.includes('[REDACTED:phone]'), `${label} sample must redact phone`);
  }

  // Numeric long IDs are also redacted when mismatched.
  const numericMismatch = evaluateMcpCompletionComplete(
    {
      jsonrpc: '2.0',
      id: 987654321012,
      result: { completion: { values: ['smartphones'], total: 1, hasMore: false } },
    },
    { expectedId: 123456789012, latencyMs: 5 }
  );
  const numCheck = numericMismatch.checks.find((c) => c.id === 'jsonrpc_valid');
  assert.equal(numCheck.pass, false);
  assertNoLeakedSecretsOrControlChars(numCheck.message, 'numeric.message');
  assertNoLeakedSecretsOrControlChars(numCheck.sample, 'numeric.sample');
  assert.ok(numCheck.message.includes('[REDACTED:numeric_id]'));
  assert.ok(numCheck.sample.includes('[REDACTED:numeric_id]'));
});

test('pacing delay spacing is deterministic via injected nowImpl and sleepImpl under simulated CPU stalls', async () => {
  const fixtures = buildDryRunFixtures({ locale: 'en' });
  const dispatchTable = new Map([
    ['/.well-known/agent-card.json', fixtures.wellKnownAgentCard],
    ['/.well-known/mcp/server-card.json', fixtures.wellKnownMcpServerCard],
  ]);

  let fakeNowMs = 5_000;
  let callIndex = 0;
  const recordedSleeps = [];

  const report = await runAgentContractProbe({
    dryRun: false,
    baseUrl: 'https://rate.vn',
    delayMs: 30,
    maxRetries: 0,
    nowImpl: () => fakeNowMs,
    sleepImpl: async (ms) => {
      recordedSleeps.push(ms);
      fakeNowMs += ms;
    },
    fetchImpl: async (url, init) => {
      callIndex += 1;
      // Simulate a 12ms stall on request 2 (elapsed < 30 -> sleep 18ms)
      // and a 45ms stall on request 3 (elapsed >= 30 -> no sleep).
      if (callIndex === 2) {
        fakeNowMs += 12;
      } else if (callIndex === 3) {
        fakeNowMs += 45;
      }
      const parsedUrl = new URL(url);
      if (parsedUrl.pathname === '/api/mcp') {
        const req = JSON.parse(init.body);
        let f = fixtures.mcpToolsList;
        if (req.method === 'prompts/list') f = fixtures.mcpPromptsList;
        else if (req.method === 'prompts/get') f = fixtures.mcpPromptsGet;
        else if (req.method === 'resources/list') f = fixtures.mcpResourcesList;
        else if (req.method === 'resources/read') {
          f =
            req.params?.uri === 'rate://llms.txt'
              ? fixtures.mcpResourceReadLlmsTxt
              : fixtures.mcpResourceReadDigestDeals;
        } else if (req.method === 'resources/templates/list') f = fixtures.mcpResourceTemplatesList;
        else if (req.method === 'completion/complete') {
          const ref = req.params?.ref;
          f = fixtures.mcpCompletionComplete;
          if (ref?.type === 'ref/prompt' && ref?.name === COMPLETION_PROMPT_BUILD_PLAN) {
            f =
              req.params?.context?.arguments?.locale === 'vi'
                ? fixtures.mcpCompletionPromptGoalVi
                : fixtures.mcpCompletionPromptGoalEn;
          } else if (ref?.type === 'ref/resource' && ref?.uri === COMPLETION_PRODUCT_URI_TEMPLATE) {
            f = fixtures.mcpCompletionResourceProductSlug;
          } else if (ref?.type === 'ref/resource' && ref?.uri === COMPLETION_VERSUS_URI_TEMPLATE) {
            f = fixtures.mcpCompletionResourceVersusSlug;
          }
          const body = JSON.parse(f.body);
          body.id = req.id;
          return new Response(JSON.stringify(body), { status: 200, headers: f.headers });
        }
        return new Response(f.body, { status: 200, headers: f.headers });
      }
      if (parsedUrl.pathname === '/api/v1/rate/ai-digest') {
        const isJson = parsedUrl.searchParams.get('format') === 'json';
        const isCat = parsedUrl.searchParams.get('category') === 'smartphones';
        const f = isJson
          ? isCat
            ? fixtures.aiDigestCategoryJson
            : fixtures.aiDigestJson
          : isCat
            ? fixtures.aiDigestCategoryMarkdown
            : fixtures.aiDigestMarkdown;
        return new Response(f.body, { status: 200, headers: f.headers });
      }
      if (parsedUrl.pathname === '/api/v1/rate/buy-or-wait') {
        return new Response(fixtures.buyOrWait.body, {
          status: 200,
          headers: fixtures.buyOrWait.headers,
        });
      }
      const mapped = dispatchTable.get(parsedUrl.pathname);
      if (mapped) {
        return new Response(mapped.body, { status: 200, headers: mapped.headers });
      }
      return new Response('not found', { status: 404 });
    },
  });

  assert.equal(report.summary.allPassed, true);
  assert.equal(callIndex, 19);
  // Request 1: no sleep. Request 2: 30ms. Request 3: 30 - 12 = 18ms.
  // Request 4: 45 >= 30 -> skipped. Remaining 15 requests: 30ms each.
  assert.equal(recordedSleeps.length, 17);
  assert.equal(recordedSleeps[0], 30);
  assert.equal(recordedSleeps[1], 18);
  assert.deepEqual(
    recordedSleeps.slice(2),
    Array.from({ length: 15 }, () => 30)
  );
});

test('normalizeBusinessSlugPrefix aligns with server leading/trailing separator rules', async () => {
  assert.equal(normalizeBusinessSlugPrefix('fpt.'), 'fpt');
  assert.equal(normalizeBusinessSlugPrefix('fpt._ '), 'fpt');
  assert.equal(normalizeBusinessSlugPrefix('  .-_fpt.retail  '), 'fpt-retail');
  assert.equal(normalizeBusinessSlugPrefix('cong-'), 'cong-');
  assert.equal(normalizeBusinessSlugPrefix('c\u00f4ng-'), 'cong-');
  assert.equal(normalizeBusinessSlugPrefix('cong-._'), 'cong-');
  assert.equal(normalizeBusinessSlugPrefix('...---___'), '');

  // `fpt.` normalizes to `fpt`, accepting `fptshop-com-vn`.
  const dotOk = evaluateMcpBusinessSlugCompletion(
    {
      jsonrpc: '2.0',
      id: 'biz-dot-1',
      result: {
        completion: { values: ['fptshop-com-vn'], total: 1, hasMore: false },
      },
    },
    { httpStatus: 200, latencyMs: 5, expectedId: 'biz-dot-1', argumentValue: 'fpt.' }
  );
  assert.equal(dotOk.pass, true);
  assert.equal(dotOk.details.normalizedPrefix, 'fpt');

  // Intentional trailing `-` is preserved so `cong-` rejects `conglomerate`.
  const trailingDashReject = evaluateMcpBusinessSlugCompletion(
    {
      jsonrpc: '2.0',
      id: 'biz-dash-1',
      result: {
        completion: { values: ['conglomerate'], total: 1, hasMore: false },
      },
    },
    { httpStatus: 200, latencyMs: 5, expectedId: 'biz-dash-1', argumentValue: 'cong-' }
  );
  assert.equal(trailingDashReject.pass, false);
  assert.equal(trailingDashReject.details.normalizedPrefix, 'cong-');

  const trailingDashOk = evaluateMcpBusinessSlugCompletion(
    {
      jsonrpc: '2.0',
      id: 'biz-dash-2',
      result: {
        completion: { values: ['cong-ty-mau'], total: 1, hasMore: false },
      },
    },
    { httpStatus: 200, latencyMs: 5, expectedId: 'biz-dash-2', argumentValue: 'cong-' }
  );
  assert.equal(trailingDashOk.pass, true);
  assert.equal(trailingDashOk.details.normalizedPrefix, 'cong-');

  // Dry-run works with `fpt.` override.
  const dryRunDot = await runAgentContractProbe({
    dryRun: true,
    includeWave200ViProbes: true,
    businessSpaceQuery: 'fpt.',
  });
  assert.equal(dryRunDot.summary.allPassed, true);
});

test('failed request latency excludes inter-request pacing and retry backoff sleeps', async () => {
  let sleepCount = 0;
  const report = await runAgentContractProbe({
    dryRun: false,
    baseUrl: 'https://rate.vn',
    delayMs: 250,
    maxRetries: 0,
    sleepImpl: async () => {
      sleepCount += 1;
      if (sleepCount === 1) {
        await new Promise((resolve) => setTimeout(resolve, 250));
      }
    },
    fetchImpl: async () => {
      throw new Error('instant transport error');
    },
  });
  const secondProbe = report.probes[1];
  assert.equal(secondProbe.pass, false);
  assert.ok(sleepCount >= 1);
  assert.ok(
    secondProbe.latencyMs < 150,
    `expected failed attempt latency excluding 250ms pacing sleep, got ${secondProbe.latencyMs}ms`
  );

  // Verify 429 retry backoff is also excluded from exhausted-retry latency.
  let retryAttempt = 0;
  const retryReport = await runAgentContractProbe({
    dryRun: false,
    baseUrl: 'https://rate.vn',
    delayMs: 0,
    maxRetries: 1,
    maxRetryAfterMs: 500,
    sleepImpl: async () => {
      await new Promise((resolve) => setTimeout(resolve, 200));
    },
    fetchImpl: async () => {
      retryAttempt += 1;
      if (retryAttempt <= 2) {
        return new Response(JSON.stringify({ ok: false }), {
          status: 429,
          headers: { 'retry-after': '0.2' },
        });
      }
      throw new Error('stop');
    },
  });
  const firstRetryProbe = retryReport.probes[0];
  assert.equal(firstRetryProbe.pass, false);
  assert.ok(
    firstRetryProbe.latencyMs < 120,
    `expected exhausted-retry latency excluding 200ms backoff sleep, got ${firstRetryProbe.latencyMs}ms`
  );
});

test('deferred product completion catch block preserves fetched latencyMs', async () => {
  let callIndex = 0;
  let capturedFetchLatencyMs = null;
  const throwingMap = {};
  Object.defineProperty(throwingMap, 'bad-slug', {
    enumerable: true,
    get() {
      throw new Error('deferred evaluation boom');
    },
  });

  const report = await runAgentContractProbe({
    dryRun: false,
    baseUrl: 'https://rate.vn',
    delayMs: 0,
    maxRetries: 0,
    knownProductCategories: throwingMap,
    fetchImpl: async () => {
      callIndex += 1;
      if (callIndex === 11) {
        const started = performance.now();
        await new Promise((resolve) => setTimeout(resolve, 40));
        capturedFetchLatencyMs = performance.now() - started;
        return new Response(
          JSON.stringify({
            jsonrpc: '2.0',
            id: 'probe-completion-resource-product-slug-1',
            result: { completion: { values: ['iphone-16'], total: 1, hasMore: false } },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      throw new Error('other probe failed');
    },
  });

  const deferredProbe = report.probes.find((p) => p.id === 'mcp_completion_resource_product_slug');
  assert.ok(deferredProbe);
  assert.equal(deferredProbe.pass, false);
  assert.ok(capturedFetchLatencyMs !== null);
  assert.ok(
    deferredProbe.latencyMs >= Math.floor(capturedFetchLatencyMs) - 5,
    `expected preserved fetch latency (~${capturedFetchLatencyMs.toFixed(1)}ms), got ${deferredProbe.latencyMs}ms`
  );
});

test('hygiene checks fail explicitly when raw payload cannot be JSON-serialized', () => {
  const tenPointText = ['9', '10'].join('/');
  const unserializablePayload = { ok: true, note: tenPointText, extra: 1n };

  for (const [label, res] of [
    ['aiDigestJson', evaluateAiDigestJson(unserializablePayload, { httpStatus: 200, latencyMs: 5 })],
    ['buyOrWait', evaluateBuyOrWait(unserializablePayload, { httpStatus: 200, latencyMs: 5 })],
    [
      'mcpToolsList',
      evaluateMcpToolsList(unserializablePayload, { httpStatus: 200, latencyMs: 5 }),
    ],
    [
      'completionComplete',
      evaluateMcpCompletionComplete(unserializablePayload, {
        httpStatus: 200,
        latencyMs: 5,
        expectedId: 'cmp-1',
      }),
    ],
  ]) {
    const fiveStar = res.checks.find((c) => c.id === 'hygiene_5star_only');
    const dashes = res.checks.find((c) => c.id === 'hygiene_ascii_hyphens');
    assert.equal(fiveStar?.pass, false, `${label} hygiene_5star_only must fail on unserializable payload`);
    assert.equal(dashes?.pass, false, `${label} hygiene_ascii_hyphens must fail on unserializable payload`);
    assert.match(fiveStar?.sample ?? '', /serialization_error/);
  }
});

test('evaluateMcpCompletionComplete rejects non-string argumentValue before prefix matching', () => {
  const validEnvelope = {
    jsonrpc: '2.0',
    id: 'cmp-arg-1',
    result: {
      completion: {
        values: ['smartphones', 'smartwatches'],
        total: 2,
        hasMore: false,
      },
    },
  };
  for (const badArg of [['smart'], Object.create(null), 123, null]) {
    const res = evaluateMcpCompletionComplete(validEnvelope, {
      httpStatus: 200,
      latencyMs: 5,
      expectedId: 'cmp-arg-1',
      uriTemplate: COMPLETION_DIGEST_URI_TEMPLATE,
      argumentValue: badArg,
    });
    assert.equal(res.pass, false);
    const valuesCheck = res.checks.find((c) => c.id === 'completion_values_valid');
    assert.equal(valuesCheck?.pass, false);
    assert.match(valuesCheck?.message ?? '', /non-string argumentValue/);
  }
});

test('Unicode dash variants (U+2010..U+2015, U+2212) in UUIDs are detected, rejected, and redacted', async () => {
  const dashVariants = [
    ['U+2010', '\u2010'],
    ['U+2011', '\u2011'],
    ['U+2012', '\u2012'],
    ['U+2013', '\u2013'],
    ['U+2014', '\u2014'],
    ['U+2015', '\u2015'],
    ['U+2212', '\u2212'],
  ];

  for (const [label, dash] of dashVariants) {
    const dashedUuid = `12345678${dash}1234${dash}4234${dash}8234${dash}1234567890ab`;
    const prefixedDashedUuid = `id${dashedUuid}`;

    for (const candidate of [dashedUuid, prefixedDashedUuid]) {
      await assert.rejects(
        () => runAgentContractProbe({ dryRun: true, businessSpaceQuery: candidate }),
        /sensitive identifier rejected \(uuid\)/,
        `businessSpaceQuery should reject ${label} UUID`
      );
      await assert.rejects(
        () => runAgentContractProbe({ dryRun: true, businessViQuery: candidate }),
        /sensitive identifier rejected \(uuid\)/,
        `businessViQuery should reject ${label} UUID`
      );

      const slugRes = evaluateMcpBusinessSlugCompletion(
        {
          jsonrpc: '2.0',
          id: `biz-dash-uuid-${label}`,
          result: {
            completion: {
              values: [candidate],
              total: 1,
              hasMore: false,
            },
          },
        },
        {
          httpStatus: 200,
          latencyMs: 5,
          expectedId: `biz-dash-uuid-${label}`,
          argumentValue: '',
        }
      );
      assert.equal(slugRes.pass, false, `business slug completion must fail for ${label}`);
      assert.equal(slugRes.details.redactedValueCount, 1);
      assert.equal(slugRes.details.values[0], '[REDACTED:uuid]');
      assertNoLeakedSecretsOrControlChars(JSON.stringify(slugRes), `slugRes(${label})`);
      assert.equal(JSON.stringify(slugRes).includes(dashedUuid), false);

      const redacted = redactProbeText(`err=${candidate} ok`, 200);
      assertNoLeakedSecretsOrControlChars(redacted, `redactProbeText(${label})`);
      assert.equal(redacted, candidate === dashedUuid ? 'err=[REDACTED:uuid] ok' : 'err=id[REDACTED:uuid] ok');
    }
  }
});

test('separator-only business queries match unfiltered parity while combining-mark-only queries require empty results', async () => {
  // Server normalizeBusinessSlugPrefixQuery uses NFC only, so NFKC-only
  // separators ('\u2026', '\uff0e\uff0e', '\uff0d\uff0d') are tested in wave204.
  const separatorQueries = ['...', '---', '...---___', '  . _ -  '];
  for (const query of separatorQueries) {
    assert.equal(normalizeBusinessSlugPrefix(query), '');

    const nonEmptyRes = evaluateMcpBusinessSlugCompletion(
      {
        jsonrpc: '2.0',
        id: 'biz-sep-1',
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
        expectedId: 'biz-sep-1',
        argumentValue: query,
        requireNonEmpty: true,
      }
    );
    assert.equal(
      nonEmptyRes.pass,
      true,
      `separator-only query ${JSON.stringify(query)} should allow valid unfiltered responses`
    );

    const emptyRes = evaluateMcpBusinessSlugCompletion(
      {
        jsonrpc: '2.0',
        id: 'biz-sep-2',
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
        expectedId: 'biz-sep-2',
        argumentValue: query,
        requireNonEmpty: false,
      }
    );
    assert.equal(emptyRes.pass, true);

    const spaceDryRun = await runAgentContractProbe({
      dryRun: true,
      includeWave200ViProbes: true,
      businessSpaceQuery: query,
    });
    assert.equal(
      spaceDryRun.summary.allPassed,
      true,
      `dry-run businessSpaceQuery ${JSON.stringify(query)} should align with unfiltered parity`
    );

    const viDryRun = await runAgentContractProbe({
      dryRun: true,
      includeWave200ViProbes: true,
      businessViQuery: query,
    });
    assert.equal(
      viDryRun.summary.allPassed,
      true,
      `dry-run businessViQuery ${JSON.stringify(query)} should align with unfiltered parity`
    );
  }

  const combiningQueries = ['\u0301\u0302', '\u0301', '  \u0301\u0302  ', '\u0301 \u0302', '..\u0301..', '\u0488'];
  for (const query of combiningQueries) {
    const nonEmptyRes = evaluateMcpBusinessSlugCompletion(
      {
        jsonrpc: '2.0',
        id: 'biz-comb-1',
        result: {
          completion: {
            values: ['fpt-retail'],
            total: 1,
            hasMore: false,
          },
        },
      },
      {
        httpStatus: 200,
        latencyMs: 5,
        expectedId: 'biz-comb-1',
        argumentValue: query,
        requireNonEmpty: false,
      }
    );
    assert.equal(
      nonEmptyRes.pass,
      false,
      `combining-mark query ${JSON.stringify(query)} must fail when returning slugs`
    );
    const valuesCheck = nonEmptyRes.checks.find((c) => c.id === 'business_slugs_valid');
    assert.equal(valuesCheck?.pass, false);
    assert.match(valuesCheck?.message ?? '', /combining-mark-only query must not return business slugs/);

    const emptyRes = evaluateMcpBusinessSlugCompletion(
      {
        jsonrpc: '2.0',
        id: 'biz-comb-2',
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
        expectedId: 'biz-comb-2',
        argumentValue: query,
        requireNonEmpty: false,
      }
    );
    assert.equal(emptyRes.pass, true);
  }

  const combFixtures = buildDryRunFixtures({
    businessSpaceQuery: '\u0301\u0302',
    businessViQuery: '\u0301\u0302',
  });
  const combSpaceBody = JSON.parse(combFixtures.mcpCompletionResourceBusinessSlugSpace.body);
  const combViBody = JSON.parse(combFixtures.mcpCompletionResourceBusinessSlugVi.body);
  assert.deepEqual(combSpaceBody.result.completion.values, []);
  assert.deepEqual(combViBody.result.completion.values, []);

  // Explicit combining-mark-only override also passes dry-run probe end-to-end.
  const combDryRun = await runAgentContractProbe({
    dryRun: true,
    includeWave200ViProbes: true,
    businessSpaceQuery: '\u0301\u0302',
    businessViQuery: '\u0488',
  });
  assert.equal(combDryRun.summary.allPassed, true);
});

test('hygiene violation samples redact PII and phone-like 10-point strings', () => {
  const sensitivePayload = {
    jsonrpc: '2.0',
    id: 'tools-pii-1',
    error: {
      code: -32602,
      message: `user 0909876543/10 spaced 0912 345678/10 contact user@\u0111i\u1ec7ntho\u1ea1i.vn ${EM_DASH} fail`,
    },
  };
  const res = evaluateMcpToolsList(sensitivePayload, { httpStatus: 200, latencyMs: 5 });
  assert.equal(res.pass, false);
  const fiveStar = res.checks.find((c) => c.id === 'hygiene_5star_only');
  const dashes = res.checks.find((c) => c.id === 'hygiene_ascii_hyphens');
  assert.equal(fiveStar?.pass, false);
  assert.equal(dashes?.pass, false);
  const serialized = JSON.stringify(res);
  assert.equal(serialized.includes('0909876543'), false, 'must not leak phone digits in probe result');
  assert.equal(serialized.includes('0909876543/10'), false, 'must not leak phone/10 in hygiene sample');
  assert.equal(serialized.includes('345678/10'), false, 'must not leak spaced phone tail in hygiene sample');
  assert.equal(
    serialized.includes('user@\u0111i\u1ec7ntho\u1ea1i.vn'),
    false,
    'must not leak unicode email in probe result'
  );
  assertNoLeakedSecretsOrControlChars(serialized, 'evaluateMcpToolsList(sensitive)');
  assert.equal(fiveStar?.sample, 'ten_point_literal_ratio');
  assert.equal(dashes?.sample, 'unicode_em_or_en_dash');
});

test('redactProbeText redacts internationalized Unicode emails', () => {
  const uniEmail = 'user@\u0111i\u1ec7ntho\u1ea1i.vn';
  const redacted = redactProbeText(`Contact ${uniEmail} for details`, 200);
  assert.equal(redacted, 'Contact [REDACTED:email] for details');
  assert.equal(redacted.includes(uniEmail), false);
  assert.equal(redacted.includes('\u0111i\u1ec7ntho\u1ea1i'), false);
  assert.equal(
    redactProbeText('Ping alice@\u00e4pfel.vi\u1ec7t now', 200),
    'Ping [REDACTED:email] now'
  );
  const hindiEmail = 'user@\u0909\u0926\u093e\u0939\u0930\u0923.\u092d\u093e\u0930\u0924';
  assert.equal(
    redactProbeText(`Mail ${hindiEmail} ok`, 200),
    'Mail [REDACTED:email] ok'
  );
});

test('primitive rejection preserves attempt latency excluding pacing sleep', async () => {
  let sleepCount = 0;
  const report = await runAgentContractProbe({
    dryRun: false,
    baseUrl: 'https://rate.vn',
    delayMs: 50,
    maxRetries: 0,
    sleepImpl: async (ms) => {
      sleepCount += 1;
      await new Promise((resolve) => setTimeout(resolve, ms));
    },
    fetchImpl: async () => {
      throw 'primitive transport boom';
    },
  });
  const secondProbe = report.probes[1];
  assert.equal(secondProbe.pass, false);
  assert.equal(secondProbe.error, 'primitive transport boom');
  assert.ok(sleepCount >= 1);
  assert.ok(
    secondProbe.latencyMs < 35,
    `expected primitive rejection latency excluding 50ms pacing sleep, got ${secondProbe.latencyMs}ms`
  );
});

test('pacing uses null sentinel so fake clock starting at 0 paces every request', async () => {
  const fixtures = buildDryRunFixtures({ locale: 'en' });
  let fakeNowMs = 0;
  const recordedSleeps = [];
  const report = await runAgentContractProbe({
    dryRun: false,
    baseUrl: 'https://rate.vn',
    delayMs: 30,
    maxRetries: 0,
    nowImpl: () => fakeNowMs,
    sleepImpl: async (ms) => {
      recordedSleeps.push(ms);
      fakeNowMs += ms;
    },
    fetchImpl: async (url, init) => {
      const parsedUrl = new URL(url);
      if (parsedUrl.pathname === '/api/mcp') {
        const req = JSON.parse(init.body);
        let f = fixtures.mcpToolsList;
        if (req.method === 'prompts/list') f = fixtures.mcpPromptsList;
        else if (req.method === 'prompts/get') f = fixtures.mcpPromptsGet;
        else if (req.method === 'resources/list') f = fixtures.mcpResourcesList;
        else if (req.method === 'resources/read') {
          f =
            req.params?.uri === 'rate://llms.txt'
              ? fixtures.mcpResourceReadLlmsTxt
              : fixtures.mcpResourceReadDigestDeals;
        } else if (req.method === 'resources/templates/list') f = fixtures.mcpResourceTemplatesList;
        else if (req.method === 'completion/complete') {
          const ref = req.params?.ref;
          f = fixtures.mcpCompletionComplete;
          if (ref?.type === 'ref/prompt' && ref?.name === COMPLETION_PROMPT_BUILD_PLAN) {
            f =
              req.params?.context?.arguments?.locale === 'vi'
                ? fixtures.mcpCompletionPromptGoalVi
                : fixtures.mcpCompletionPromptGoalEn;
          } else if (ref?.type === 'ref/resource' && ref?.uri === COMPLETION_PRODUCT_URI_TEMPLATE) {
            f = fixtures.mcpCompletionResourceProductSlug;
          } else if (ref?.type === 'ref/resource' && ref?.uri === COMPLETION_VERSUS_URI_TEMPLATE) {
            f = fixtures.mcpCompletionResourceVersusSlug;
          }
          const body = JSON.parse(f.body);
          body.id = req.id;
          return new Response(JSON.stringify(body), { status: 200, headers: f.headers });
        }
        return new Response(f.body, { status: 200, headers: f.headers });
      }
      if (parsedUrl.pathname === '/api/v1/rate/ai-digest') {
        const isJson = parsedUrl.searchParams.get('format') === 'json';
        const isCat = parsedUrl.searchParams.get('category') === 'smartphones';
        const f = isJson
          ? isCat
            ? fixtures.aiDigestCategoryJson
            : fixtures.aiDigestJson
          : isCat
            ? fixtures.aiDigestCategoryMarkdown
            : fixtures.aiDigestMarkdown;
        return new Response(f.body, { status: 200, headers: f.headers });
      }
      if (parsedUrl.pathname === '/api/v1/rate/buy-or-wait') {
        return new Response(fixtures.buyOrWait.body, {
          status: 200,
          headers: fixtures.buyOrWait.headers,
        });
      }
      if (parsedUrl.pathname === '/.well-known/agent-card.json') {
        return new Response(fixtures.wellKnownAgentCard.body, {
          status: 200,
          headers: fixtures.wellKnownAgentCard.headers,
        });
      }
      if (parsedUrl.pathname === '/.well-known/mcp/server-card.json') {
        return new Response(fixtures.wellKnownMcpServerCard.body, {
          status: 200,
          headers: fixtures.wellKnownMcpServerCard.headers,
        });
      }
      return new Response('not found', { status: 404 });
    },
  });
  assert.equal(report.summary.allPassed, true);
  // Request 1 runs at t=0 without sleep; requests 2..19 each sleep 30ms.
  assert.equal(recordedSleeps.length, 18);
  assert.deepEqual(
    recordedSleeps,
    Array.from({ length: 18 }, () => 30)
  );
});

test('static Wave 202 hardening guards hold on probe and test sources', () => {
  const probeSrc = fs.readFileSync(PROBE_SOURCE_PATH, 'utf8');
  const testSrc = fs.readFileSync(TEST_SOURCE_PATH, 'utf8');

  assert.equal(UNICODE_DASH_RE.test(probeSrc), false, 'probe source must have zero em/en-dashes');
  assert.equal(UNICODE_DASH_RE.test(testSrc), false, 'test source must have zero em/en-dashes');
  assert.equal(hasCanonicalRateOriginUrl('https://rate.vn/deals'), true);
  assert.equal(hasCanonicalRateOriginUrl('https://evil.example/?u=https://rate.vn/deals'), false);
  assert.equal(
    probeSrc.includes('parsed?.error?.message'),
    false,
    'raw parsed?.error?.message must not be passed directly to makeCheck'
  );
});
