import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
const execFileAsync = promisify(execFile);
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  CANONICAL_RATE_ORIGIN,
  COMPLETION_BUSINESS_URI_TEMPLATE,
  COMPLETION_DIGEST_URI_TEMPLATE,
  COMPLETION_PRODUCT_URI_TEMPLATE,
  COMPLETION_PROMPT_BUILD_PLAN,
  COMPLETION_PROMPT_COMPARE_PRODUCTS,
  COMPLETION_VERSUS_URI_TEMPLATE,
  DEFAULT_SLUG,
  MAX_MCP_BUSINESS_SLUG_LENGTH,
  MAX_MCP_COMPLETION_COMPARE_LIST_LENGTH,
  MAX_MCP_COMPLETION_VALUES,
  MAX_MCP_COMPLETION_VALUE_LENGTH,
  WAVE200_DEFAULT_BUSINESS_SPACE_QUERY,
  WAVE200_DEFAULT_BUSINESS_VI_QUERY,
  WAVE200_VI_GOAL_QUERIES,
  WAVE200_VI_NON_RETAIL_VERSUS_CATEGORY,
  buildDryRunFixtures,
  evaluateMcpBusinessSlugCompletion,
  evaluateMcpCompletionLengthHygiene,
  evaluateMcpPromptsList,
  evaluateMcpResourceTemplatesList,
  evaluateMcpResourcesList,
  evaluateMcpToolsList,
  evaluateMcpVersusNonRetailFailClosed,
  evaluateMcpViCompletion,
  evaluateWellKnownMcpServerCard,
  foldVietnameseCompletionText,
  hasCanonicalRateOriginUrl,
  runAgentContractProbe,
} from './run-agent-contract-probe.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PROBE_SOURCE_PATH = path.join(HERE, 'run-agent-contract-probe.mjs');
const TEST_SOURCE_PATH = fileURLToPath(import.meta.url);
const UNICODE_DASH_RE = /[\u2013\u2014]/;

async function startMockServer(handler) {
  const server = http.createServer(handler);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  return {
    origin: `http://127.0.0.1:${address.port}`,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

async function readBody(req) {
  const chunks = [];
  for await (const chunk of req) {
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

function makeCompletionEnvelope(id, values, extra = {}) {
  return {
    jsonrpc: '2.0',
    id,
    result: {
      completion: {
        values,
        total: values.length,
        hasMore: false,
        ...extra,
      },
    },
  };
}

function respondWave200McpFixture(rawBody, fixtures, res, seenCompletionParams) {
  const reqJson = JSON.parse(rawBody);
  const { id, method, params } = reqJson;
  let fixture = null;

  if (method === 'tools/list') fixture = fixtures.mcpToolsList;
  else if (method === 'prompts/list') fixture = fixtures.mcpPromptsList;
  else if (method === 'prompts/get') fixture = fixtures.mcpPromptsGet;
  else if (method === 'resources/list') fixture = fixtures.mcpResourcesList;
  else if (method === 'resources/read') {
    fixture =
      params?.uri === 'rate://llms.txt'
        ? fixtures.mcpResourceReadLlmsTxt
        : fixtures.mcpResourceReadDigestDeals;
  } else if (method === 'resources/templates/list') fixture = fixtures.mcpResourceTemplatesList;
  else if (method === 'completion/complete') {
    seenCompletionParams.push({ id, params });
    if (params?.ref?.type === 'ref/prompt' && params?.ref?.name === COMPLETION_PROMPT_BUILD_PLAN) {
      const val = params?.argument?.value ?? '';
      if (val === WAVE200_VI_GOAL_QUERIES.phoneNfc) {
        fixture = fixtures.mcpCompletionPromptGoalViPhoneNfc;
      } else if (val === WAVE200_VI_GOAL_QUERIES.phoneNfd) {
        fixture = fixtures.mcpCompletionPromptGoalViPhoneNfd;
      } else if (val === WAVE200_VI_GOAL_QUERIES.ancNfc) {
        fixture = fixtures.mcpCompletionPromptGoalViAncNfc;
      } else if (params?.context?.arguments?.locale === 'vi') {
        fixture = fixtures.mcpCompletionPromptGoalVi;
      } else {
        fixture = fixtures.mcpCompletionPromptGoalEn;
      }
    } else if (
      params?.ref?.type === 'ref/prompt' &&
      params?.ref?.name === COMPLETION_PROMPT_COMPARE_PRODUCTS
    ) {
      fixture = fixtures.mcpCompletionCompareListLength;
    } else if (params?.ref?.uri === COMPLETION_PRODUCT_URI_TEMPLATE) {
      fixture = fixtures.mcpCompletionResourceProductSlug;
    } else if (params?.ref?.uri === COMPLETION_BUSINESS_URI_TEMPLATE) {
      const bizVal = params?.argument?.value ?? '';
      if (bizVal === '') {
        fixture =
          fixtures.mcpCompletionResourceBusinessSlugDiscovery ?? {
            httpStatus: 200,
            latencyMs: 8.5,
            headers: fixtures.mcpCompletionResourceBusinessSlugSpace.headers,
            body: JSON.stringify(makeCompletionEnvelope(id, ['fpt-retail', 'cong-ty-mau'])),
          };
      } else {
        fixture =
          bizVal === WAVE200_DEFAULT_BUSINESS_SPACE_QUERY
            ? fixtures.mcpCompletionResourceBusinessSlugSpace
            : fixtures.mcpCompletionResourceBusinessSlugVi;
      }
    } else if (params?.ref?.uri === COMPLETION_VERSUS_URI_TEMPLATE) {
      fixture =
        params?.context?.arguments?.category === WAVE200_VI_NON_RETAIL_VERSUS_CATEGORY
          ? fixtures.mcpCompletionResourceVersusNonRetail
          : fixtures.mcpCompletionResourceVersusSlug;
    } else {
      fixture = fixtures.mcpCompletionComplete;
    }
  }

  const parsed = JSON.parse(fixture.body);
  parsed.id = id;
  res.writeHead(fixture.httpStatus, fixture.headers);
  res.end(JSON.stringify(parsed));
}

test('Wave 200 constants and foldVietnameseCompletionText normalize NFC, NFD, and D-stroke', () => {
  assert.equal(COMPLETION_BUSINESS_URI_TEMPLATE, 'rate://business/{slug}');
  assert.equal(MAX_MCP_COMPLETION_VALUE_LENGTH, 160);
  assert.equal(MAX_MCP_COMPLETION_COMPARE_LIST_LENGTH, 200);
  assert.equal(MAX_MCP_BUSINESS_SLUG_LENGTH, 80);
  assert.equal(WAVE200_VI_NON_RETAIL_VERSUS_CATEGORY, 'restaurants');
  assert.equal(WAVE200_VI_GOAL_QUERIES.phoneNfc, 'điện thoại');
  assert.equal(WAVE200_VI_GOAL_QUERIES.phoneNfd, 'điện thoại'.normalize('NFD'));
  assert.notEqual(WAVE200_VI_GOAL_QUERIES.phoneNfc, WAVE200_VI_GOAL_QUERIES.phoneNfd);
  assert.equal(WAVE200_VI_GOAL_QUERIES.ancNfc, 'chống ồn');

  assert.equal(foldVietnameseCompletionText('điện thoại'), 'dien thoai');
  assert.equal(foldVietnameseCompletionText('ĐIỆN THOẠI'.normalize('NFD')), 'dien thoai');
  assert.equal(foldVietnameseCompletionText('chống ồn'), 'chong on');
  assert.equal(foldVietnameseCompletionText('Công ty mẫu'), 'cong ty mau');
  assert.equal(foldVietnameseCompletionText('\u0301'), '');
  assert.equal(foldVietnameseCompletionText(null), '');
});

test('evaluateMcpViCompletion verifies NFC, NFD, ANC, combining-mark rejection, UTF-16 <= 160, and hygiene', () => {
  const okPhoneNfc = evaluateMcpViCompletion(
    makeCompletionEnvelope('vi-1', ['dien thoai chup anh dep duoi 20tr tu cua hang uy tin']),
    {
      expectedId: 'vi-1',
      argumentValue: WAVE200_VI_GOAL_QUERIES.phoneNfc,
      expectedSubstrings: ['dien thoai'],
      latencyMs: 6,
    }
  );
  assert.equal(okPhoneNfc.pass, true);

  const okPhoneNfd = evaluateMcpViCompletion(
    makeCompletionEnvelope('vi-2', ['dien thoai chup anh dep duoi 20tr tu cua hang uy tin']),
    {
      expectedId: 'vi-2',
      argumentValue: WAVE200_VI_GOAL_QUERIES.phoneNfd,
      expectedSubstrings: ['dien thoai'],
      latencyMs: 6,
    }
  );
  assert.equal(okPhoneNfd.pass, true);

  const okAnc = evaluateMcpViCompletion(
    makeCompletionEnvelope('vi-3', ['tai nghe chong on duoi 5tr']),
    {
      expectedId: 'vi-3',
      argumentValue: WAVE200_VI_GOAL_QUERIES.ancNfc,
      expectedSubstrings: ['chong on'],
      latencyMs: 6,
    }
  );
  assert.equal(okAnc.pass, true);

  // Combining-mark-only query must not match unrelated templates
  const combiningOnly = evaluateMcpViCompletion(
    makeCompletionEnvelope('vi-comb', ['tai nghe chong on duoi 5tr']),
    {
      expectedId: 'vi-comb',
      argumentValue: '\u0301',
      requireNonEmpty: false,
      latencyMs: 6,
    }
  );
  assert.equal(combiningOnly.pass, false);
  assert.equal(combiningOnly.checks.find((c) => c.id === 'completion_values_valid').pass, false);

  // Folded mismatch fails
  const mismatch = evaluateMcpViCompletion(
    makeCompletionEnvelope('vi-mis', ['laptop 16GB RAM duoi 25tr giam gia that']),
    {
      expectedId: 'vi-mis',
      argumentValue: 'chống ồn',
      expectedSubstrings: ['chong on'],
      latencyMs: 6,
    }
  );
  assert.equal(mismatch.pass, false);
  assert.equal(mismatch.checks.find((c) => c.id === 'completion_values_valid').pass, false);

  // English marker leak fails locale=vi check
  const enLeak = evaluateMcpViCompletion(
    makeCompletionEnvelope('vi-en', ['dien thoai camera phone under 20M VND']),
    {
      expectedId: 'vi-en',
      argumentValue: 'điện thoại',
      expectedLocale: 'vi',
      latencyMs: 6,
    }
  );
  assert.equal(enLeak.pass, false);
  assert.equal(enLeak.checks.find((c) => c.id === 'completion_values_valid').pass, false);

  // > 160 UTF-16 code units fails utf16_length_hygiene
  const tooLong = `dien thoai duoi 20tr ${'a'.repeat(140)}`;
  assert.equal(tooLong.length, 161);
  const longRes = evaluateMcpViCompletion(makeCompletionEnvelope('vi-len', [tooLong]), {
    expectedId: 'vi-len',
    argumentValue: 'điện thoại',
    latencyMs: 6,
  });
  assert.equal(longRes.pass, false);
  assert.equal(longRes.checks.find((c) => c.id === 'utf16_length_hygiene').pass, false);

  // Null-prototype object entry is safely formatted via safeFormatValue
  const nullProtoPayload = {
    jsonrpc: '2.0',
    id: 'vi-null-proto',
    result: {
      completion: {
        values: [Object.assign(Object.create(null), { toString: null })],
        total: 1,
        hasMore: false,
      },
    },
  };
  const nullProtoRes = evaluateMcpViCompletion(nullProtoPayload, {
    expectedId: 'vi-null-proto',
    argumentValue: 'điện thoại',
    latencyMs: 6,
  });
  assert.equal(nullProtoRes.pass, false);
  assert.match(
    nullProtoRes.checks.find((c) => c.id === 'completion_values_valid').message,
    /\{"toString":null\}/
  );

  // 10-point rating and Unicode em-dash fail hygiene checks
  const dirty = evaluateMcpViCompletion(
    makeCompletionEnvelope('vi-dirty', ['dien thoai duoi 20tr rating 8/10 \u2014 best']),
    {
      expectedId: 'vi-dirty',
      argumentValue: 'điện thoại',
      latencyMs: 6,
    }
  );
  assert.equal(dirty.pass, false);
  assert.equal(dirty.checks.find((c) => c.id === 'hygiene_5star_only').pass, false);
  assert.equal(dirty.checks.find((c) => c.id === 'hygiene_ascii_hyphens').pass, false);
});

test('evaluateMcpBusinessSlugCompletion enforces space-to-hyphen, VI folding, PII-free, and <= 100 bounds', () => {
  const spaceOk = evaluateMcpBusinessSlugCompletion(
    makeCompletionEnvelope('biz-space', ['fpt-retail', 'fpt-retail-vn']),
    {
      expectedId: 'biz-space',
      argumentValue: 'fpt retail',
      requireNonEmpty: true,
      latencyMs: 5,
    }
  );
  assert.equal(spaceOk.pass, true);
  assert.equal(spaceOk.details.normalizedPrefix, 'fpt-retail');

  const viNfcOk = evaluateMcpBusinessSlugCompletion(
    makeCompletionEnvelope('biz-vi-nfc', ['cong-ty-mau']),
    {
      expectedId: 'biz-vi-nfc',
      argumentValue: 'công ty',
      requireNonEmpty: true,
      latencyMs: 5,
    }
  );
  assert.equal(viNfcOk.pass, true);

  const viNfdOk = evaluateMcpBusinessSlugCompletion(
    makeCompletionEnvelope('biz-vi-nfd', ['cong-ty-mau']),
    {
      expectedId: 'biz-vi-nfd',
      argumentValue: 'công ty'.normalize('NFD'),
      requireNonEmpty: true,
      latencyMs: 5,
    }
  );
  assert.equal(viNfdOk.pass, true);

  // Trailing hyphen must stay strict ("cong-" must not accept "congrats")
  const trailingHyphenBad = evaluateMcpBusinessSlugCompletion(
    makeCompletionEnvelope('biz-dash', ['congrats']),
    {
      expectedId: 'biz-dash',
      argumentValue: 'cong-',
      requireNonEmpty: true,
      latencyMs: 5,
    }
  );
  assert.equal(trailingHyphenBad.pass, false);
  assert.equal(trailingHyphenBad.checks.find((c) => c.id === 'business_slugs_valid').pass, false);

  // Empty response is inconclusive (not verified) when requireNonEmpty=false, fails when true
  const emptyInconclusive = evaluateMcpBusinessSlugCompletion(
    makeCompletionEnvelope('biz-empty-ok', []),
    {
      expectedId: 'biz-empty-ok',
      argumentValue: 'công ty',
      requireNonEmpty: false,
      latencyMs: 5,
    }
  );
  assert.equal(emptyInconclusive.pass, true);
  assert.equal(emptyInconclusive.details.verificationStatus, 'inconclusive');
  assert.match(
    emptyInconclusive.checks.find((c) => c.id === 'business_slugs_valid').message,
    /inconclusive/i
  );
  assert.equal(
    evaluateMcpBusinessSlugCompletion(makeCompletionEnvelope('biz-empty-fail', []), {
      expectedId: 'biz-empty-fail',
      argumentValue: 'công ty',
      requireNonEmpty: true,
      latencyMs: 5,
    }).pass,
    false
  );

  // PII and internal IDs must be rejected
  for (const bad of [
    'user@example.com',
    '550e8400-e29b-41d4-a716-446655440000',
    '0901234567',
    '+84901234567',
    '123456789012345',
    '123456789',
    'FPT-Retail',
    '__proto__',
    'constructor',
    'null',
    `a-${'b'.repeat(80)}`,
  ]) {
    const res = evaluateMcpBusinessSlugCompletion(makeCompletionEnvelope('biz-bad', [bad]), {
      expectedId: 'biz-bad',
      argumentValue: '',
      latencyMs: 5,
    });
    const bizCheck = res.checks.find((c) => c.id === 'business_slugs_valid');
    assert.equal(res.pass, false, `Expected business slug "${bad}" to be rejected`);
    assert.equal(bizCheck.pass, false, bad);
    assert.equal(res.details.values.includes(bad), false, `details.values leaked "${bad}"`);
    assert.equal(
      String(bizCheck.message ?? '').includes(bad),
      false,
      `business_slugs_valid message leaked "${bad}"`
    );
    assert.equal(
      String(bizCheck.sample ?? '').includes(bad),
      false,
      `business_slugs_valid sample leaked "${bad}"`
    );
    if (bad !== 'null') {
      const serialized = JSON.stringify(res);
      assert.equal(
        serialized.includes(bad),
        false,
        `Rejected business identifier "${bad}" must not leak into serialized probe result`
      );
    }
  }

  // > 100 values fails jsonrpc_valid envelope bound
  const tooMany = Array.from(
    { length: MAX_MCP_COMPLETION_VALUES + 1 },
    (_, i) => `biz-${String(i).padStart(3, '0')}`
  );
  const boundRes = evaluateMcpBusinessSlugCompletion(makeCompletionEnvelope('biz-101', tooMany), {
    expectedId: 'biz-101',
    argumentValue: 'biz-',
    latencyMs: 5,
  });
  assert.equal(boundRes.pass, false);
  assert.equal(boundRes.checks.find((c) => c.id === 'jsonrpc_valid').pass, false);

  // Exactly 100 valid slugs passes
  const exact100 = tooMany.slice(0, MAX_MCP_COMPLETION_VALUES);
  const exact100Res = evaluateMcpBusinessSlugCompletion(
    makeCompletionEnvelope('biz-100', exact100),
    {
      expectedId: 'biz-100',
      argumentValue: 'biz-',
      requireNonEmpty: true,
      latencyMs: 5,
    }
  );
  assert.equal(exact100Res.pass, true);
  assert.equal(exact100Res.details.valueCount, MAX_MCP_COMPLETION_VALUES);
});

test('evaluateMcpVersusNonRetailFailClosed requires strictly { values: [], total: 0, hasMore: false }', () => {
  const ok = evaluateMcpVersusNonRetailFailClosed(makeCompletionEnvelope('vs-ok', []), {
    expectedId: 'vs-ok',
    category: 'restaurants',
    latencyMs: 5,
  });
  assert.equal(ok.pass, true);
  assert.equal(ok.details.failedClosed, true);

  // Non-empty leak fails
  const leak = evaluateMcpVersusNonRetailFailClosed(
    makeCompletionEnvelope('vs-leak', ['pho-thin']),
    { expectedId: 'vs-leak', category: 'restaurants', latencyMs: 5 }
  );
  assert.equal(leak.pass, false);
  assert.equal(leak.checks.find((c) => c.id === 'fail_closed_empty').pass, false);

  // hasMore=true fails even when values is empty
  const hasMoreTrue = evaluateMcpVersusNonRetailFailClosed(
    makeCompletionEnvelope('vs-more', [], { total: 0, hasMore: true }),
    { expectedId: 'vs-more', category: 'restaurants', latencyMs: 5 }
  );
  assert.equal(hasMoreTrue.pass, false);
  assert.equal(hasMoreTrue.checks.find((c) => c.id === 'fail_closed_empty').pass, false);

  // Wrong total fails
  const badTotal = evaluateMcpVersusNonRetailFailClosed(
    {
      jsonrpc: '2.0',
      id: 'vs-total',
      result: { completion: { values: [], total: 1, hasMore: false } },
    },
    { expectedId: 'vs-total', category: 'restaurants', latencyMs: 5 }
  );
  assert.equal(badTotal.pass, false);
  assert.equal(badTotal.checks.find((c) => c.id === 'fail_closed_empty').pass, false);
});

test('evaluateMcpCompletionLengthHygiene enforces UTF-16 code-unit limits (160 std, 200 compare) and well-formedness', () => {
  // Standard boundary: 160 passes, 161 fails
  assert.equal(
    evaluateMcpCompletionLengthHygiene(makeCompletionEnvelope('len-160', ['a'.repeat(160)]), {
      expectedId: 'len-160',
      maxValueUtf16Length: MAX_MCP_COMPLETION_VALUE_LENGTH,
      latencyMs: 5,
    }).pass,
    true
  );
  assert.equal(
    evaluateMcpCompletionLengthHygiene(makeCompletionEnvelope('len-161', ['a'.repeat(161)]), {
      expectedId: 'len-161',
      maxValueUtf16Length: MAX_MCP_COMPLETION_VALUE_LENGTH,
      latencyMs: 5,
    }).pass,
    false
  );

  // Compare-list boundary using surrogate-pair emoji (2 UTF-16 units each): 100 emoji = 200 passes, 101 = 202 fails
  const emoji200 = '\u{1F600}'.repeat(100);
  const emoji202 = '\u{1F600}'.repeat(101);
  assert.equal(emoji200.length, 200);
  assert.equal(emoji202.length, 202);
  assert.equal(
    evaluateMcpCompletionLengthHygiene(makeCompletionEnvelope('cmp-200', [emoji200]), {
      expectedId: 'cmp-200',
      maxValueUtf16Length: MAX_MCP_COMPLETION_COMPARE_LIST_LENGTH,
      latencyMs: 5,
    }).pass,
    true
  );
  assert.equal(
    evaluateMcpCompletionLengthHygiene(makeCompletionEnvelope('cmp-202', [emoji202]), {
      expectedId: 'cmp-202',
      maxValueUtf16Length: MAX_MCP_COMPLETION_COMPARE_LIST_LENGTH,
      latencyMs: 5,
    }).pass,
    false
  );

  // Lone surrogate, bidi format char, control char, and echoed excluded segment fail
  for (const bad of [
    'bad\uD800pair',
    'bad\u202Ebidi',
    'bad\u0007ctrl',
    `${DEFAULT_SLUG}, ${DEFAULT_SLUG}`,
    `${DEFAULT_SLUG}, ${DEFAULT_SLUG}@256gb`,
  ]) {
    const res = evaluateMcpCompletionLengthHygiene(makeCompletionEnvelope('cmp-bad', [bad]), {
      expectedId: 'cmp-bad',
      maxValueUtf16Length: MAX_MCP_COMPLETION_COMPARE_LIST_LENGTH,
      excludeValues: [DEFAULT_SLUG],
      latencyMs: 5,
    });
    assert.equal(res.pass, false, `Expected entry "${bad}" to fail`);
    assert.equal(res.checks.find((c) => c.id === 'utf16_length_hygiene').pass, false);
  }

  // Empty response fails when requireNonEmpty=true, and bare slugs fail expectedPrefix
  assert.equal(
    evaluateMcpCompletionLengthHygiene(makeCompletionEnvelope('cmp-empty', []), {
      expectedId: 'cmp-empty',
      maxValueUtf16Length: MAX_MCP_COMPLETION_COMPARE_LIST_LENGTH,
      expectedPrefix: `${DEFAULT_SLUG}, `,
      requireNonEmpty: true,
      latencyMs: 5,
    }).pass,
    false
  );
  const missingPrefix = evaluateMcpCompletionLengthHygiene(
    makeCompletionEnvelope('cmp-noprefix', ['samsung-galaxy-s25-ultra-256gb']),
    {
      expectedId: 'cmp-noprefix',
      maxValueUtf16Length: MAX_MCP_COMPLETION_COMPARE_LIST_LENGTH,
      expectedPrefix: `${DEFAULT_SLUG}, `,
      requireNonEmpty: true,
      latencyMs: 5,
    }
  );
  assert.equal(missingPrefix.pass, false);
  assert.match(
    missingPrefix.checks.find((c) => c.id === 'utf16_length_hygiene').message,
    /missing expected prefix/i
  );
});

test('runAgentContractProbe dry-run keeps 19 default probes and runs 26 probes with includeWave200ViProbes=true', async () => {
  const defaultReport = await runAgentContractProbe({ dryRun: true });
  assert.equal(defaultReport.summary.allPassed, true);
  assert.equal(defaultReport.summary.totalProbes, 19);
  assert.equal(defaultReport.thresholds.wave200ViProbesEnabled, false);

  const wave200Report = await runAgentContractProbe({
    dryRun: true,
    includeWave200ViProbes: true,
    fetchImpl: () => {
      throw new Error('Network call must never happen in --dry-run mode.');
    },
  });
  assert.equal(wave200Report.summary.allPassed, true);
  assert.equal(wave200Report.summary.totalProbes, 26);
  assert.equal(wave200Report.summary.passedProbes, 26);
  assert.equal(wave200Report.thresholds.wave200ViProbesEnabled, true);
  assert.equal(wave200Report.summary.hygienePassed, true);
  assert.equal(wave200Report.summary.canonicalUrlsPassed, true);
  assert.equal(wave200Report.summary.serverCardParityPassed, true);

  for (const id of [
    'mcp_completion_prompt_goal_vi_phone_nfc',
    'mcp_completion_prompt_goal_vi_phone_nfd',
    'mcp_completion_prompt_goal_vi_anc_nfc',
    'mcp_completion_resource_business_slug_space',
    'mcp_completion_resource_business_slug_vi',
    'mcp_completion_resource_versus_non_retail',
    'mcp_completion_compare_list_length_hygiene',
  ]) {
    const probe = wave200Report.probes.find((p) => p.id === id);
    assert.ok(probe, `Missing probe ${id}`);
    assert.equal(probe.pass, true, `Probe ${id} failed`);
  }
});

test('live mock run with includeWave200ViProbes sends exact Wave 200 payloads and detects leaks', async () => {
  const fixtures = buildDryRunFixtures();
  const seenCompletionParams = [];

  const mock = await startMockServer(async (req, res) => {
    if (req.method === 'POST' && req.url === '/api/mcp') {
      respondWave200McpFixture(await readBody(req), fixtures, res, seenCompletionParams);
      return;
    }
    if (req.method === 'GET' && req.url?.startsWith('/api/v1/rate/ai-digest?format=json')) {
      const f = req.url.includes('category=smartphones')
        ? fixtures.aiDigestCategoryJson
        : fixtures.aiDigestJson;
      res.writeHead(200, f.headers);
      res.end(f.body);
      return;
    }
    if (req.method === 'GET' && req.url?.startsWith('/api/v1/rate/ai-digest?format=markdown')) {
      const f = req.url.includes('category=smartphones')
        ? fixtures.aiDigestCategoryMarkdown
        : fixtures.aiDigestMarkdown;
      res.writeHead(200, f.headers);
      res.end(f.body);
      return;
    }
    if (req.method === 'GET' && req.url?.startsWith('/api/v1/rate/buy-or-wait')) {
      res.writeHead(200, fixtures.buyOrWait.headers);
      res.end(fixtures.buyOrWait.body);
      return;
    }
    if (req.method === 'GET' && req.url === '/.well-known/agent-card.json') {
      res.writeHead(200, fixtures.wellKnownAgentCard.headers);
      res.end(fixtures.wellKnownAgentCard.body);
      return;
    }
    if (req.method === 'GET' && req.url === '/.well-known/mcp/server-card.json') {
      res.writeHead(200, fixtures.wellKnownMcpServerCard.headers);
      res.end(fixtures.wellKnownMcpServerCard.body);
      return;
    }
    res.writeHead(404);
    res.end('not found');
  });

  try {
    const okReport = await runAgentContractProbe({
      dryRun: false,
      baseUrl: mock.origin,
      allowLocalhost: true,
      delayMs: 0,
      includeWave200ViProbes: true,
    });
    assert.equal(okReport.summary.allPassed, true);
    assert.equal(okReport.summary.totalProbes, 26);

    assert.ok(
      seenCompletionParams.some(
        (entry) =>
          entry.params?.ref?.name === COMPLETION_PROMPT_BUILD_PLAN &&
          entry.params?.argument?.value === WAVE200_VI_GOAL_QUERIES.phoneNfd &&
          entry.params?.context?.arguments?.locale === 'vi'
      )
    );
    assert.ok(
      seenCompletionParams.some(
        (entry) =>
          entry.params?.ref?.uri === COMPLETION_BUSINESS_URI_TEMPLATE &&
          entry.params?.argument?.value === WAVE200_DEFAULT_BUSINESS_SPACE_QUERY
      )
    );
    assert.ok(
      seenCompletionParams.some(
        (entry) =>
          entry.params?.ref?.uri === COMPLETION_BUSINESS_URI_TEMPLATE &&
          entry.params?.argument?.value === WAVE200_DEFAULT_BUSINESS_VI_QUERY
      )
    );
    assert.ok(
      seenCompletionParams.some(
        (entry) =>
          entry.params?.ref?.uri === COMPLETION_VERSUS_URI_TEMPLATE &&
          entry.params?.context?.arguments?.category === WAVE200_VI_NON_RETAIL_VERSUS_CATEGORY
      )
    );

    // Inject non-retail versus leak + phone-number PII business slug
    fixtures.mcpCompletionResourceVersusNonRetail = {
      ...fixtures.mcpCompletionResourceVersusNonRetail,
      body: JSON.stringify(makeCompletionEnvelope('x', ['bun-bo-hue'])),
    };
    fixtures.mcpCompletionResourceBusinessSlugVi = {
      ...fixtures.mcpCompletionResourceBusinessSlugVi,
      body: JSON.stringify(makeCompletionEnvelope('y', ['0901234567'])),
    };
    const badReport = await runAgentContractProbe({
      dryRun: false,
      baseUrl: mock.origin,
      allowLocalhost: true,
      delayMs: 0,
      includeWave200ViProbes: true,
    });
    assert.equal(badReport.summary.allPassed, false);
    assert.equal(
      badReport.probes.find((p) => p.id === 'mcp_completion_resource_versus_non_retail').pass,
      false
    );
    assert.equal(
      badReport.probes.find((p) => p.id === 'mcp_completion_resource_business_slug_vi').pass,
      false
    );

    // Server returning real hyphenated slug for '' but [] for spaced query MUST fail (not silently pass)
    const spaceMismatchFixtures = buildDryRunFixtures();
    spaceMismatchFixtures.mcpCompletionResourceBusinessSlugDiscovery = {
      httpStatus: 200,
      latencyMs: 8.1,
      headers: { 'content-type': 'application/json; charset=utf-8' },
      body: JSON.stringify(makeCompletionEnvelope('disc', ['fpt-retail'])),
    };
    spaceMismatchFixtures.mcpCompletionResourceBusinessSlugSpace = {
      httpStatus: 200,
      latencyMs: 8.1,
      headers: { 'content-type': 'application/json; charset=utf-8' },
      body: JSON.stringify(makeCompletionEnvelope('sp', [])),
    };
    fixtures.mcpCompletionResourceBusinessSlugDiscovery =
      spaceMismatchFixtures.mcpCompletionResourceBusinessSlugDiscovery;
    fixtures.mcpCompletionResourceBusinessSlugSpace =
      spaceMismatchFixtures.mcpCompletionResourceBusinessSlugSpace;
    const spaceFailReport = await runAgentContractProbe({
      dryRun: false,
      baseUrl: mock.origin,
      allowLocalhost: true,
      delayMs: 0,
      includeWave200ViProbes: true,
    });
    assert.equal(
      spaceFailReport.probes.find((p) => p.id === 'mcp_completion_resource_business_slug_space')
        .pass,
      false
    );

    // Server returning [] across business discovery and queries marks probes inconclusive (not verified)
    fixtures.mcpCompletionResourceBusinessSlugDiscovery = {
      httpStatus: 200,
      latencyMs: 8.1,
      headers: { 'content-type': 'application/json; charset=utf-8' },
      body: JSON.stringify(makeCompletionEnvelope('disc-empty', [])),
    };
    fixtures.mcpCompletionResourceBusinessSlugSpace = {
      httpStatus: 200,
      latencyMs: 8.1,
      headers: { 'content-type': 'application/json; charset=utf-8' },
      body: JSON.stringify(makeCompletionEnvelope('sp-empty', [])),
    };
    fixtures.mcpCompletionResourceBusinessSlugVi = {
      httpStatus: 200,
      latencyMs: 8.1,
      headers: { 'content-type': 'application/json; charset=utf-8' },
      body: JSON.stringify(makeCompletionEnvelope('vi-empty', [])),
    };
    const inconclusiveReport = await runAgentContractProbe({
      dryRun: false,
      baseUrl: mock.origin,
      allowLocalhost: true,
      delayMs: 0,
      includeWave200ViProbes: true,
    });
    const spaceInconclusive = inconclusiveReport.probes.find(
      (p) => p.id === 'mcp_completion_resource_business_slug_space'
    );
    const viInconclusive = inconclusiveReport.probes.find(
      (p) => p.id === 'mcp_completion_resource_business_slug_vi'
    );
    assert.equal(spaceInconclusive.details.verificationStatus, 'inconclusive');
    assert.equal(viInconclusive.details.verificationStatus, 'inconclusive');
    assert.equal(inconclusiveReport.summary.inconclusiveProbes, 2);
    assert.notEqual(spaceInconclusive.details.verificationStatus, 'verified');
    assert.notEqual(viInconclusive.details.verificationStatus, 'verified');

    // Discovery returning PII-like slug MUST fail allPassed even when query calls return []
    fixtures.mcpCompletionResourceBusinessSlugDiscovery = {
      httpStatus: 200,
      latencyMs: 8.1,
      headers: { 'content-type': 'application/json; charset=utf-8' },
      body: JSON.stringify(makeCompletionEnvelope('disc-pii', ['0901234567'])),
    };
    const piiDiscReport = await runAgentContractProbe({
      dryRun: false,
      baseUrl: mock.origin,
      allowLocalhost: true,
      delayMs: 0,
      includeWave200ViProbes: true,
    });
    assert.equal(piiDiscReport.summary.allPassed, false);
    const piiDiscProbe = piiDiscReport.probes.find(
      (p) => p.id === 'mcp_completion_resource_business_slug_discovery'
    );
    assert.ok(piiDiscProbe);
    assert.equal(piiDiscProbe.pass, false);
    assert.equal(piiDiscProbe.checks.find((c) => c.id === 'business_slugs_valid').pass, false);
  } finally {
    await mock.close();
  }
});

test('Wave 199 P2 regressions: unbalanced templates, contradictory categorySlug, and card-side parity', async () => {
  const fixtures = buildDryRunFixtures();
  const baseTplPayload = JSON.parse(fixtures.mcpResourceTemplatesList.body);

  for (const badUri of [
    'rate://broken/{slug',
    'rate://broken/slug}',
    'rate://broken/{}',
    'rate://broken/{{a}}',
    'rate://broken/a b',
  ]) {
    const res = evaluateMcpResourceTemplatesList(
      {
        ...baseTplPayload,
        result: {
          resourceTemplates: [...baseTplPayload.result.resourceTemplates, { uriTemplate: badUri }],
        },
      },
      { latencyMs: 5 }
    );
    assert.equal(res.pass, false, `Expected malformed template "${badUri}" to fail`);
    assert.equal(res.details.templatesWellFormed, false);
  }

  // Card-side malformed template must propagate to live_mcp_parity / parityPassed
  const mcpToolsDetails = evaluateMcpToolsList(fixtures.mcpToolsList.body, { latencyMs: 5 }).details;
  const mcpResourcesDetails = evaluateMcpResourcesList(fixtures.mcpResourcesList.body, {
    latencyMs: 5,
  }).details;
  const mcpPromptsDetails = evaluateMcpPromptsList(fixtures.mcpPromptsList.body, {
    latencyMs: 5,
  }).details;
  const mcpResourceTemplatesDetails = evaluateMcpResourceTemplatesList(
    fixtures.mcpResourceTemplatesList.body,
    { latencyMs: 5 }
  ).details;

  const badCard = JSON.parse(fixtures.wellKnownMcpServerCard.body);
  badCard.resourceTemplates.push({ uriTemplate: 'rate://broken/{slug' });
  const cardRes = evaluateWellKnownMcpServerCard(badCard, {
    headers: fixtures.wellKnownMcpServerCard.headers,
    mcpToolsDetails,
    mcpResourcesDetails,
    mcpPromptsDetails,
    mcpResourceTemplatesDetails,
    latencyMs: 8,
  });
  assert.equal(cardRes.pass, false);
  assert.equal(cardRes.checks.find((c) => c.id === 'resource_templates_parity').pass, false);
  assert.equal(cardRes.checks.find((c) => c.id === 'live_mcp_parity').pass, false);
  assert.equal(cardRes.details.parityPassed, false);

  // Contradictory entry.categorySlug vs canonical URL fails category_membership_valid
  const digestJson = JSON.parse(fixtures.aiDigestJson.body);
  digestJson.data.genuineDeals.push({
    ...digestJson.data.genuineDeals[0],
    id: 'deal-conflict',
    productSlug: 'conflict-device-128gb',
    categorySlug: 'tablets',
    canonicalUrl: `${CANONICAL_RATE_ORIGIN}/smartphones/conflict-device-128gb`,
  });
  fixtures.aiDigestJson = { ...fixtures.aiDigestJson, body: JSON.stringify(digestJson) };

  const poisonedProd = JSON.parse(fixtures.mcpCompletionResourceProductSlug.body);
  poisonedProd.result.completion.values = ['conflict-device-128gb', DEFAULT_SLUG];
  poisonedProd.result.completion.total = 2;
  fixtures.mcpCompletionResourceProductSlug = {
    ...fixtures.mcpCompletionResourceProductSlug,
    body: JSON.stringify(poisonedProd),
  };

  const mock = await startMockServer(async (req, res) => {
    if (req.method === 'POST' && req.url === '/api/mcp') {
      respondWave200McpFixture(await readBody(req), fixtures, res, []);
      return;
    }
    if (req.method === 'GET' && req.url?.startsWith('/api/v1/rate/ai-digest?format=json')) {
      const f = req.url.includes('category=smartphones')
        ? fixtures.aiDigestCategoryJson
        : fixtures.aiDigestJson;
      res.writeHead(200, f.headers);
      res.end(f.body);
      return;
    }
    if (req.method === 'GET' && req.url?.startsWith('/api/v1/rate/ai-digest?format=markdown')) {
      const f = req.url.includes('category=smartphones')
        ? fixtures.aiDigestCategoryMarkdown
        : fixtures.aiDigestMarkdown;
      res.writeHead(200, f.headers);
      res.end(f.body);
      return;
    }
    if (req.method === 'GET' && req.url?.startsWith('/api/v1/rate/buy-or-wait')) {
      res.writeHead(200, fixtures.buyOrWait.headers);
      res.end(fixtures.buyOrWait.body);
      return;
    }
    if (req.method === 'GET' && req.url === '/.well-known/agent-card.json') {
      res.writeHead(200, fixtures.wellKnownAgentCard.headers);
      res.end(fixtures.wellKnownAgentCard.body);
      return;
    }
    if (req.method === 'GET' && req.url === '/.well-known/mcp/server-card.json') {
      res.writeHead(200, fixtures.wellKnownMcpServerCard.headers);
      res.end(fixtures.wellKnownMcpServerCard.body);
      return;
    }
    res.writeHead(404);
    res.end('not found');
  });

  try {
    const conflictReport = await runAgentContractProbe({
      dryRun: false,
      baseUrl: mock.origin,
      allowLocalhost: true,
      delayMs: 0,
    });
    const prodProbe = conflictReport.probes.find(
      (p) => p.id === 'mcp_completion_resource_product_slug'
    );
    assert.equal(prodProbe.pass, false);
    assert.equal(prodProbe.checks.find((c) => c.id === 'category_membership_valid').pass, false);
    assert.match(prodProbe.details.crossCategoryMismatches[0], /conflict-device-128gb/);
    assert.match(prodProbe.details.crossCategoryMismatches[0], /tablets/);
  } finally {
    await mock.close();
  }
});

test('CLI live-mock --wave200-vi runs business discovery when flags are omitted and prints inconclusive count', async () => {
  const fixtures = buildDryRunFixtures();
  fixtures.mcpCompletionResourceBusinessSlugDiscovery = {
    httpStatus: 200,
    latencyMs: 8.1,
    headers: { 'content-type': 'application/json; charset=utf-8' },
    body: JSON.stringify(makeCompletionEnvelope('disc-empty', [])),
  };
  fixtures.mcpCompletionResourceBusinessSlugSpace = {
    httpStatus: 200,
    latencyMs: 8.1,
    headers: { 'content-type': 'application/json; charset=utf-8' },
    body: JSON.stringify(makeCompletionEnvelope('sp-empty', [])),
  };
  fixtures.mcpCompletionResourceBusinessSlugVi = {
    httpStatus: 200,
    latencyMs: 8.1,
    headers: { 'content-type': 'application/json; charset=utf-8' },
    body: JSON.stringify(makeCompletionEnvelope('vi-empty', [])),
  };
  const seenCompletionParams = [];

  const mock = await startMockServer(async (req, res) => {
    if (req.method === 'POST' && req.url === '/api/mcp') {
      respondWave200McpFixture(await readBody(req), fixtures, res, seenCompletionParams);
      return;
    }
    if (req.method === 'GET' && req.url?.startsWith('/api/v1/rate/ai-digest?format=json')) {
      const f = req.url.includes('category=smartphones')
        ? fixtures.aiDigestCategoryJson
        : fixtures.aiDigestJson;
      res.writeHead(200, f.headers);
      res.end(f.body);
      return;
    }
    if (req.method === 'GET' && req.url?.startsWith('/api/v1/rate/ai-digest?format=markdown')) {
      const f = req.url.includes('category=smartphones')
        ? fixtures.aiDigestCategoryMarkdown
        : fixtures.aiDigestMarkdown;
      res.writeHead(200, f.headers);
      res.end(f.body);
      return;
    }
    if (req.method === 'GET' && req.url?.startsWith('/api/v1/rate/buy-or-wait')) {
      res.writeHead(200, fixtures.buyOrWait.headers);
      res.end(fixtures.buyOrWait.body);
      return;
    }
    if (req.method === 'GET' && req.url === '/.well-known/agent-card.json') {
      res.writeHead(200, fixtures.wellKnownAgentCard.headers);
      res.end(fixtures.wellKnownAgentCard.body);
      return;
    }
    if (req.method === 'GET' && req.url === '/.well-known/mcp/server-card.json') {
      res.writeHead(200, fixtures.wellKnownMcpServerCard.headers);
      res.end(fixtures.wellKnownMcpServerCard.body);
      return;
    }
    res.writeHead(404);
    res.end('not found');
  });

  try {
    const { stdout } = await execFileAsync(process.execPath, [
      PROBE_SOURCE_PATH,
      '--base-url',
      mock.origin,
      '--allow-localhost',
      '--delay-ms',
      '0',
      '--wave200-vi',
    ]);
    assert.match(stdout, /status=PASS/);
    assert.match(stdout, /inconclusive=2/);
    assert.ok(
      seenCompletionParams.some(
        (entry) =>
          entry.params?.ref?.uri === COMPLETION_BUSINESS_URI_TEMPLATE &&
          entry.params?.argument?.value === ''
      ),
      'Expected CLI --wave200-vi to run empty-value business discovery when query flags are omitted'
    );
  } finally {
    await mock.close();
  }
});

test('Wave 200 Codex high regressions: PII redaction, dotted prefix, compare echo, dry-run overrides, inconclusiveProbes', async () => {
  // 1. [P1] Redact rejected business identifiers across messages, samples, hygiene, details.values, CLI stderr, and --out
  const sensitiveTokens = [
    'alice@secret.example',
    '0909876543',
    '+84909876543',
    '550e8400-e29b-41d4-a716-446655440000',
    '123456789012345',
    '123456789',
    'malformed@secret.example',
    'other-company',
  ];
  const mixedRes = evaluateMcpBusinessSlugCompletion(
    makeCompletionEnvelope('biz-redact', [
      'fpt-retail',
      'alice@secret.example',
      '0909876543',
      '+84909876543',
      '550e8400-e29b-41d4-a716-446655440000',
      '123456789012345',
      '123456789',
      'malformed@secret.example\u0007',
      'other-company',
    ]),
    {
      expectedId: 'biz-redact',
      argumentValue: 'fpt retail',
      latencyMs: 5,
    }
  );
  assert.equal(mixedRes.pass, false);
  assert.equal(mixedRes.details.redactedValueCount, 8);
  assert.equal(mixedRes.details.values[0], 'fpt-retail');
  assert.equal(mixedRes.details.values[1], '[REDACTED:email]');
  assert.equal(mixedRes.details.values[2], '[REDACTED:phone]');
  assert.equal(mixedRes.details.values[3], '[REDACTED:phone]');
  assert.equal(mixedRes.details.values[4], '[REDACTED:uuid]');
  assert.equal(mixedRes.details.values[5], '[REDACTED:imei_or_serial]');
  assert.equal(mixedRes.details.values[6], '[REDACTED:numeric_id]');
  assert.equal(mixedRes.details.values[7], '[REDACTED:invalid]');
  assert.equal(mixedRes.details.values[8], '[REDACTED:prefix_mismatch]');
  const mixedJson = JSON.stringify(mixedRes);
  for (const secret of sensitiveTokens) {
    assert.equal(
      mixedJson.includes(secret),
      false,
      `Sensitive value "${secret}" leaked in probe JSON`
    );
  }
  const bizCheck = mixedRes.checks.find((c) => c.id === 'business_slugs_valid');
  assert.match(bizCheck.message, /type=email, index=1/);
  assert.match(bizCheck.message, /reason=malformed, index=7/);
  assert.match(bizCheck.message, /index=8/);
  assert.equal(bizCheck.sample, 'pii[email]@1');
  const utf16Check = mixedRes.checks.find((c) => c.id === 'utf16_length_hygiene');
  assert.equal(utf16Check.pass, false);
  assert.match(utf16Check.message, /index=7/);
  assert.equal(utf16Check.sample, 'malformed@7');

  // Hygiene sample must also redact when a rejected value sits next to a 10-point/dash violation
  const hygieneLeakRes = evaluateMcpBusinessSlugCompletion(
    makeCompletionEnvelope('biz-hygiene-redact', ['0909876543 8/10 \u2014 private']),
    { expectedId: 'biz-hygiene-redact', argumentValue: '', latencyMs: 5 }
  );
  assert.equal(hygieneLeakRes.pass, false);
  assert.equal(hygieneLeakRes.checks.find((c) => c.id === 'hygiene_5star_only').pass, false);
  assert.equal(hygieneLeakRes.checks.find((c) => c.id === 'hygiene_ascii_hyphens').pass, false);
  assert.equal(hygieneLeakRes.checks.find((c) => c.id === 'hygiene_5star_only').sample, '[REDACTED]');
  assert.equal(hygieneLeakRes.checks.find((c) => c.id === 'hygiene_ascii_hyphens').sample, '[REDACTED]');
  assert.equal(JSON.stringify(hygieneLeakRes).includes('0909876543'), false);

  // Invalid envelope carrying a PII-like token next to /10 must also redact hygiene sample
  const invalidEnvHygieneRes = evaluateMcpBusinessSlugCompletion(
    makeCompletionEnvelope('biz-env-redact', ['0909876543/10'], { total: 2 }),
    { expectedId: 'biz-env-redact', argumentValue: '', latencyMs: 5 }
  );
  assert.equal(invalidEnvHygieneRes.pass, false);
  assert.equal(invalidEnvHygieneRes.checks.find((c) => c.id === 'jsonrpc_valid').pass, false);
  assert.equal(invalidEnvHygieneRes.checks.find((c) => c.id === 'hygiene_5star_only').pass, false);
  assert.equal(
    invalidEnvHygieneRes.checks.find((c) => c.id === 'hygiene_5star_only').sample,
    '[REDACTED]'
  );
  assert.equal(JSON.stringify(invalidEnvHygieneRes).includes('0909876543'), false);

  // 2. [P2] Dotted business prefixes normalize to hyphens (matching server bizQuery)
  const dottedOk = evaluateMcpBusinessSlugCompletion(
    makeCompletionEnvelope('biz-dot', ['fpt-retail']),
    {
      expectedId: 'biz-dot',
      argumentValue: 'fpt.retail',
      requireNonEmpty: true,
      latencyMs: 5,
    }
  );
  assert.equal(dottedOk.pass, true);
  assert.equal(dottedOk.details.normalizedPrefix, 'fpt-retail');

  const mixedSepOk = evaluateMcpBusinessSlugCompletion(
    makeCompletionEnvelope('biz-mixed-sep', ['fpt-retail-vn']),
    {
      expectedId: 'biz-mixed-sep',
      argumentValue: 'fpt._ retail',
      requireNonEmpty: true,
      latencyMs: 5,
    }
  );
  assert.equal(mixedSepOk.pass, true);
  assert.equal(mixedSepOk.details.normalizedPrefix, 'fpt-retail');

  // 3. [P2] Reject compare completions echoing only expectedPrefix or empty/excluded appended segments
  for (const badCompare of [
    'my-slug, ',
    'my-slug,   ',
    'my-slug, , ',
    'my-slug, @256gb',
    'my-slug, other-slug, ',
    'my-slug, , other-slug',
    'my-slug, my-slug',
    'my-slug, my-slug@256gb',
    'my-slug, other-slug, my-slug',
  ]) {
    const cmpRes = evaluateMcpCompletionLengthHygiene(
      makeCompletionEnvelope('cmp-echo', [badCompare]),
      {
        expectedId: 'cmp-echo',
        maxValueUtf16Length: MAX_MCP_COMPLETION_COMPARE_LIST_LENGTH,
        expectedPrefix: 'my-slug, ',
        excludeValues: ['my-slug'],
        requireNonEmpty: true,
        latencyMs: 5,
      }
    );
    assert.equal(cmpRes.pass, false, `Expected compare value "${badCompare}" to be rejected`);
    assert.equal(cmpRes.checks.find((c) => c.id === 'utf16_length_hygiene').pass, false);
  }
  const goodCompare = evaluateMcpCompletionLengthHygiene(
    makeCompletionEnvelope('cmp-ok', ['my-slug, other-slug']),
    {
      expectedId: 'cmp-ok',
      maxValueUtf16Length: MAX_MCP_COMPLETION_COMPARE_LIST_LENGTH,
      expectedPrefix: 'my-slug, ',
      excludeValues: ['my-slug'],
      requireNonEmpty: true,
      latencyMs: 5,
    }
  );
  assert.equal(goodCompare.pass, true);

  // 4. [P2] Dry-run business fixtures honor --business-space-query and --business-vi-query overrides
  const overrideDryRun = await runAgentContractProbe({
    dryRun: true,
    includeWave200ViProbes: true,
    businessSpaceQuery: 'dien may',
    businessViQuery: 'điện máy',
  });
  assert.equal(overrideDryRun.summary.allPassed, true);
  assert.deepEqual(
    overrideDryRun.probes.find((p) => p.id === 'mcp_completion_resource_business_slug_space').details
      .values,
    ['dien-may']
  );
  assert.deepEqual(
    overrideDryRun.probes.find((p) => p.id === 'mcp_completion_resource_business_slug_vi').details
      .values,
    ['dien-may-mau']
  );

  const cliOverrideStdout = execFileSync(
    process.execPath,
    [PROBE_SOURCE_PATH, '--dry-run', '--wave200-vi', '--business-space-query', 'dien may'],
    { encoding: 'utf8' }
  );
  assert.match(cliOverrideStdout, /mode=dry-run/);
  assert.match(cliOverrideStdout, /status=PASS/);

  const cliDottedStdout = execFileSync(
    process.execPath,
    [PROBE_SOURCE_PATH, '--dry-run', '--wave200-vi', '--business-space-query', 'fpt.retail'],
    { encoding: 'utf8' }
  );
  assert.match(cliDottedStdout, /status=PASS/);

  // 4b. (#6152) Sensitive business query overrides rejected without echoing raw values
  for (const { flag, key, value, kind } of [
    { flag: '--business-vi-query', key: 'businessViQuery', value: '0909876543', kind: 'phone' },
    { flag: '--business-vi-query', key: 'businessViQuery', value: '0909 876 543', kind: 'phone' },
    { flag: '--business-vi-query', key: 'businessViQuery', value: '0909.876.543', kind: 'phone' },
    {
      flag: '--business-vi-query',
      key: 'businessViQuery',
      value: '+84 909 876 543',
      kind: 'phone',
    },
    {
      flag: '--business-vi-query',
      key: 'businessViQuery',
      value: '(+84) 909 876 543',
      kind: 'phone',
    },
    { flag: '--business-vi-query', key: 'businessViQuery', value: '0909876543.', kind: 'phone' },
    { flag: '--business-vi-query', key: 'businessViQuery', value: '0909876543,', kind: 'phone' },
    { flag: '--business-vi-query', key: 'businessViQuery', value: '0909/876/543', kind: 'phone' },
    {
      flag: '--business-vi-query',
      key: 'businessViQuery',
      value: 'shop 0909876543',
      kind: 'phone',
    },
    {
      flag: '--business-vi-query',
      key: 'businessViQuery',
      value: 'shop 0909 876 543',
      kind: 'phone',
    },
    {
      flag: '--business-vi-query',
      key: 'businessViQuery',
      value: 'shop 0909.876.543',
      kind: 'phone',
    },
    {
      flag: '--business-vi-query',
      key: 'businessViQuery',
      value: 'Zalo: +84 909 876 543',
      kind: 'phone',
    },
    {
      flag: '--business-vi-query',
      key: 'businessViQuery',
      value: 'imei 356789012345678',
      kind: 'imei_or_serial',
    },
    {
      flag: '--business-vi-query',
      key: 'businessViQuery',
      value: 'id 123456789',
      kind: 'numeric_id',
    },
    {
      flag: '--business-space-query',
      key: 'businessSpaceQuery',
      value: 'alice@secret.example',
      kind: 'email',
    },
    {
      flag: '--business-vi-query',
      key: 'businessViQuery',
      value: '550e8400-e29b-41d4-a716-446655440000',
      kind: 'uuid',
    },
    {
      flag: '--business-vi-query',
      key: 'businessViQuery',
      value: '550e8400-e29b-41d4-a716-446655440000.',
      kind: 'uuid',
    },
    {
      flag: '--business-vi-query',
      key: 'businessViQuery',
      value: 'id 550e8400-e29b-41d4-a716-446655440000',
      kind: 'uuid',
    },
    {
      flag: '--business-vi-query',
      key: 'businessViQuery',
      value: 'id 550e8400 e29b 41d4 a716 446655440000',
      kind: 'uuid',
    },
  ]) {
    assert.throws(
      () => buildDryRunFixtures({ [key]: value }),
      (err) => {
        assert.match(err.message, new RegExp(`sensitive identifier rejected \\(${kind}\\)`));
        assert.equal(err.message.includes(value), false, `Error leaked "${value}"`);
        return true;
      }
    );
    await assert.rejects(
      () => runAgentContractProbe({ dryRun: true, includeWave200ViProbes: true, [key]: value }),
      (err) => {
        assert.match(err.message, new RegExp(`sensitive identifier rejected \\(${kind}\\)`));
        assert.equal(err.message.includes(value), false, `runAgentContractProbe leaked "${value}"`);
        return true;
      }
    );

    const tmpOutDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rate-probe-6152-'));
    const tmpOutPath = path.join(tmpOutDir, 'report.json');
    try {
      let rejectedStderr = '';
      let rejectedStdout = '';
      try {
        await execFileAsync(process.execPath, [
          PROBE_SOURCE_PATH,
          '--dry-run',
          '--wave200-vi',
          flag,
          value,
          '--out',
          tmpOutPath,
        ]);
        assert.fail(`Expected CLI to reject sensitive override ${flag}`);
      } catch (err) {
        rejectedStdout = err.stdout ?? '';
        rejectedStderr = err.stderr ?? '';
      }
      assert.match(rejectedStderr, new RegExp(`sensitive identifier rejected \\(${kind}\\)`));
      assert.equal(rejectedStderr.includes(value), false, `CLI stderr leaked "${value}"`);
      assert.equal(rejectedStdout.includes(value), false, `CLI stdout leaked "${value}"`);
      assert.equal(fs.existsSync(tmpOutPath), false);
    } finally {
      fs.rmSync(tmpOutDir, { recursive: true, force: true });
    }
  }

  // 4c. (#6152, updated for #6159 server parity) Trailing-hyphen preserves `-` while trailing `.` strips cleanly
  const prefix78 = `${'a'.repeat(77)}-`;
  const fixtures78 = buildDryRunFixtures({ businessSpaceQuery: prefix78 });
  const slug78Values = JSON.parse(fixtures78.mcpCompletionResourceBusinessSlugSpace.body).result
    .completion.values;
  assert.equal(slug78Values.length, 1);
  assert.equal(slug78Values[0].length, MAX_MCP_BUSINESS_SLUG_LENGTH);
  assert.match(slug78Values[0], /^[a-z0-9]+(?:-[a-z0-9]+)*$/);
  assert.equal(
    evaluateMcpBusinessSlugCompletion(fixtures78.mcpCompletionResourceBusinessSlugSpace.body, {
      expectedId: 'dry-run-completion-resource-business-slug-space',
      argumentValue: prefix78,
      requireNonEmpty: true,
      latencyMs: 5,
    }).pass,
    true
  );

  const prefix80 = `${'a'.repeat(79)}-`;
  const fixtures80 = buildDryRunFixtures({ businessSpaceQuery: prefix80 });
  const slug80Values = JSON.parse(fixtures80.mcpCompletionResourceBusinessSlugSpace.body).result
    .completion.values;
  assert.deepEqual(slug80Values, []);

  // Trailing non-slug `.` strips cleanly to match server normalizeBusinessSlugPrefixQuery.
  const dotted77 = `${'a'.repeat(77)}.`;
  const fixturesDotted77 = buildDryRunFixtures({ businessSpaceQuery: dotted77 });
  const slugDotted77Values = JSON.parse(
    fixturesDotted77.mcpCompletionResourceBusinessSlugSpace.body
  ).result.completion.values;
  assert.deepEqual(slugDotted77Values, ['a'.repeat(77)]);

  const vi78Fixtures = buildDryRunFixtures({ businessViQuery: 'a'.repeat(78) });
  const vi78Values = JSON.parse(vi78Fixtures.mcpCompletionResourceBusinessSlugVi.body).result
    .completion.values;
  assert.equal(vi78Values.length, 1);
  assert.equal(vi78Values[0].length, MAX_MCP_BUSINESS_SLUG_LENGTH);
  assert.match(vi78Values[0], /^[a-z0-9]+(?:-[a-z0-9]+)*$/);

  const vi79Fixtures = buildDryRunFixtures({ businessViQuery: 'a'.repeat(79) });
  const vi79Values = JSON.parse(vi79Fixtures.mcpCompletionResourceBusinessSlugVi.body).result
    .completion.values;
  assert.deepEqual(vi79Values, ['a'.repeat(79)]);

  const vi81Fixtures = buildDryRunFixtures({ businessViQuery: 'a'.repeat(81) });
  const vi81Values = JSON.parse(vi81Fixtures.mcpCompletionResourceBusinessSlugVi.body).result
    .completion.values;
  assert.deepEqual(vi81Values, []);

  const space81Fixtures = buildDryRunFixtures({ businessSpaceQuery: 'a'.repeat(81) });
  const space81Values = JSON.parse(space81Fixtures.mcpCompletionResourceBusinessSlugSpace.body)
    .result.completion.values;
  assert.deepEqual(space81Values, []);

  // 1b + 5. Live mock verifying zero PII leak in stderr/--out AND categoryMembershipStatus === 'inconclusive' in inconclusiveProbes
  const fixtures = buildDryRunFixtures();
  const prodBody = JSON.parse(fixtures.mcpCompletionResourceProductSlug.body);
  prodBody.result.completion.values = ['unindexed-smartphones-slug'];
  prodBody.result.completion.total = 1;
  fixtures.mcpCompletionResourceProductSlug = {
    ...fixtures.mcpCompletionResourceProductSlug,
    body: JSON.stringify(prodBody),
  };
  fixtures.mcpCompletionResourceBusinessSlugSpace = {
    ...fixtures.mcpCompletionResourceBusinessSlugSpace,
    body: JSON.stringify(makeCompletionEnvelope('sp-pii', ['leak-check@secret.example'])),
  };
  fixtures.mcpCompletionResourceBusinessSlugVi = {
    ...fixtures.mcpCompletionResourceBusinessSlugVi,
    body: JSON.stringify(makeCompletionEnvelope('vi-pii', ['0908887776'])),
  };

  const mock = await startMockServer(async (req, res) => {
    if (req.method === 'POST' && req.url === '/api/mcp') {
      respondWave200McpFixture(await readBody(req), fixtures, res, []);
      return;
    }
    if (req.method === 'GET' && req.url?.startsWith('/api/v1/rate/ai-digest?format=json')) {
      const f = req.url.includes('category=smartphones')
        ? fixtures.aiDigestCategoryJson
        : fixtures.aiDigestJson;
      res.writeHead(200, f.headers);
      res.end(f.body);
      return;
    }
    if (req.method === 'GET' && req.url?.startsWith('/api/v1/rate/ai-digest?format=markdown')) {
      const f = req.url.includes('category=smartphones')
        ? fixtures.aiDigestCategoryMarkdown
        : fixtures.aiDigestMarkdown;
      res.writeHead(200, f.headers);
      res.end(f.body);
      return;
    }
    if (req.method === 'GET' && req.url?.startsWith('/api/v1/rate/buy-or-wait')) {
      res.writeHead(200, fixtures.buyOrWait.headers);
      res.end(fixtures.buyOrWait.body);
      return;
    }
    if (req.method === 'GET' && req.url === '/.well-known/agent-card.json') {
      res.writeHead(200, fixtures.wellKnownAgentCard.headers);
      res.end(fixtures.wellKnownAgentCard.body);
      return;
    }
    if (req.method === 'GET' && req.url === '/.well-known/mcp/server-card.json') {
      res.writeHead(200, fixtures.wellKnownMcpServerCard.headers);
      res.end(fixtures.wellKnownMcpServerCard.body);
      return;
    }
    res.writeHead(404);
    res.end('not found');
  });

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rate-probe-6140-'));
  const outPath = path.join(tmpDir, 'report.json');
  try {
    let cliStderr = '';
    let cliStdout = '';
    try {
      await execFileAsync(process.execPath, [
        PROBE_SOURCE_PATH,
        '--base-url',
        mock.origin,
        '--allow-localhost',
        '--delay-ms',
        '0',
        '--wave200-vi',
        '--out',
        outPath,
      ]);
      assert.fail('Expected CLI probe to exit non-zero on PII business slugs');
    } catch (err) {
      cliStdout = err.stdout ?? '';
      cliStderr = err.stderr ?? '';
    }
    assert.match(cliStdout, /status=FAIL/);
    assert.match(cliStdout, /inconclusive=1/);
    assert.equal(cliStderr.includes('leak-check@secret.example'), false);
    assert.equal(cliStderr.includes('0908887776'), false);
    assert.match(cliStderr, /type=email, index=0/);
    assert.match(cliStderr, /type=phone, index=0/);

    const reportText = fs.readFileSync(outPath, 'utf8');
    assert.equal(reportText.includes('leak-check@secret.example'), false);
    assert.equal(reportText.includes('0908887776'), false);
    const reportJson = JSON.parse(reportText);
    const prodProbe = reportJson.probes.find(
      (p) => p.id === 'mcp_completion_resource_product_slug'
    );
    assert.equal(prodProbe.details.categoryMembershipStatus, 'inconclusive');
    assert.equal(reportJson.summary.inconclusiveProbes, 1);
  } finally {
    await mock.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('CLI smoke test accepts --dry-run --wave200-vi and source preserves CodeQL and ASCII hygiene', () => {
  const stdout = execFileSync(
    process.execPath,
    [PROBE_SOURCE_PATH, '--dry-run', '--wave200-vi'],
    { encoding: 'utf8' }
  );
  assert.match(stdout, /mode=dry-run/);
  assert.match(stdout, /status=PASS/);

  const probeSource = fs.readFileSync(PROBE_SOURCE_PATH, 'utf8');
  const testSource = fs.readFileSync(TEST_SOURCE_PATH, 'utf8');
  assert.equal(probeSource.includes('.includes(CANONICAL_RATE_ORIGIN)'), false);
  assert.equal(UNICODE_DASH_RE.test(probeSource), false);
  assert.equal(UNICODE_DASH_RE.test(testSource), false);
  assert.equal(hasCanonicalRateOriginUrl(`${CANONICAL_RATE_ORIGIN}/smartphones/iphone-16`), true);
  assert.equal(
    hasCanonicalRateOriginUrl(`${CANONICAL_RATE_ORIGIN}.evil.example/smartphones/iphone-16`),
    false
  );
  assert.equal(
    Boolean(COMPLETION_DIGEST_URI_TEMPLATE),
    true
  );
});
