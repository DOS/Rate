import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  DEFAULT_COMBO_CART_ITEMS,
  REST_PUBLIC_EXPECTED_RATELIMIT_POLICY,
  REST_STANDARD_EXPECTED_RATELIMIT_POLICY,
  buildDryRunFixtures,
  evaluateAiDigestJson,
  evaluateAiDigestMarkdown,
  evaluateBuyOrWait,
  evaluateComboCart,
  evaluateLeaderboard,
  evaluateMerchantsDirectory,
  runAgentContractProbe,
  validateDataFreshnessHeader,
  validateRateLimitPolicyHeader,
} from './run-agent-contract-probe.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PROBE_SOURCE_PATH = path.join(HERE, 'run-agent-contract-probe.mjs');
const TEST_SOURCE_PATH = fileURLToPath(import.meta.url);

const UNICODE_DASH_RE = /[\u2013\u2014]/;
const FRESH_ISO = '2026-12-28T04:00:00.000Z';
const SAMPLE_EMAIL = 'alice.nguyen@example.com';
const SAMPLE_EMAIL_FULLWIDTH = 'ａｌｉｃｅ＠ｅｘａｍｐｌｅ．ｃｏｍ';
const SAMPLE_PHONE = '0912345678';
const SAMPLE_PHONE_FULLWIDTH = '０９１２３４５６７８';
const SAMPLE_UUID = '12345678-1234-4234-8234-1234567890ab';
const SAMPLE_IMEI = '356938035643809';

function makeHeaders(overrides = {}) {
  return {
    'content-type': 'application/json; charset=utf-8',
    'x-content-type-options': 'nosniff',
    'x-rate-data-freshness': FRESH_ISO,
    ...overrides,
  };
}

function makeFakeClock(startMs = 1_767_000_000_000) {
  let now = startMs;
  const sleeps = [];
  return {
    nowImpl: () => now,
    sleepImpl: async (ms) => {
      sleeps.push(ms);
      now += ms;
    },
    sleeps,
  };
}

function makeLiveFetchMock(overrides = {}) {
  const dry = buildDryRunFixtures({
    locale: 'en',
    category: 'all',
    filteredCategory: 'smartphones',
    limit: 5,
  });
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    const parsed = new URL(url);
    const key = `${init.method ?? 'GET'} ${parsed.pathname}${parsed.search}`;
    calls.push({ url: String(url), pathname: parsed.pathname, search: parsed.search, method: init.method ?? 'GET' });

    if (Object.hasOwn(overrides, parsed.pathname)) {
      const handler = overrides[parsed.pathname];
      return typeof handler === 'function' ? handler(url, init, parsed) : handler;
    }

    if (parsed.pathname === '/api/v1/rate/combo-cart') {
      const requested = (parsed.searchParams.get('items') ?? '')
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
      const comboFixture = buildDryRunFixtures({
        locale: parsed.searchParams.get('locale') ?? 'en',
        comboCartItems: requested.length >= 2 ? requested : DEFAULT_COMBO_CART_ITEMS,
      }).comboCart;
      return new Response(comboFixture.body, {
        status: comboFixture.httpStatus,
        headers: comboFixture.headers,
      });
    }
    if (parsed.pathname === '/api/v1/rate/leaderboard') {
      return new Response(dry.leaderboard.body, {
        status: dry.leaderboard.httpStatus,
        headers: dry.leaderboard.headers,
      });
    }
    if (parsed.pathname === '/api/v1/rate/merchants/directory') {
      return new Response(dry.merchantsDirectory.body, {
        status: dry.merchantsDirectory.httpStatus,
        headers: dry.merchantsDirectory.headers,
      });
    }
    if (parsed.pathname === '/api/v1/rate/ai-digest') {
      const isCategory = parsed.searchParams.get('category') === 'smartphones';
      const isMd = parsed.searchParams.get('format') === 'markdown';
      const fixture = isCategory
        ? isMd
          ? dry.aiDigestCategoryMarkdown
          : dry.aiDigestCategoryJson
        : isMd
          ? dry.aiDigestMarkdown
          : dry.aiDigestJson;
      return new Response(fixture.body, { status: fixture.httpStatus, headers: fixture.headers });
    }
    if (parsed.pathname === '/api/v1/rate/buy-or-wait') {
      return new Response(dry.buyOrWait.body, {
        status: dry.buyOrWait.httpStatus,
        headers: dry.buyOrWait.headers,
      });
    }
    if (parsed.pathname === '/.well-known/agent-card.json') {
      return new Response(dry.wellKnownAgentCard.body, {
        status: dry.wellKnownAgentCard.httpStatus,
        headers: dry.wellKnownAgentCard.headers,
      });
    }
    if (parsed.pathname === '/.well-known/mcp/server-card.json') {
      return new Response(dry.wellKnownMcpServerCard.body, {
        status: dry.wellKnownMcpServerCard.httpStatus,
        headers: dry.wellKnownMcpServerCard.headers,
      });
    }
    if (parsed.pathname === '/api/mcp' && init?.body) {
      const rpc = JSON.parse(init.body);
      const reply = (fixture) => {
        const parsedBody = JSON.parse(fixture.body);
        parsedBody.id = rpc.id;
        return new Response(JSON.stringify(parsedBody), {
          status: fixture.httpStatus,
          headers: fixture.headers,
        });
      };
      if (rpc.method === 'tools/list') return reply(dry.mcpToolsList);
      if (rpc.method === 'prompts/list') return reply(dry.mcpPromptsList);
      if (rpc.method === 'prompts/get') return reply(dry.mcpPromptsGet);
      if (rpc.method === 'resources/list') return reply(dry.mcpResourcesList);
      if (rpc.method === 'resources/templates/list') return reply(dry.mcpResourceTemplatesList);
      if (rpc.method === 'resources/read') {
        return rpc.params?.uri === 'rate://llms.txt'
          ? reply(dry.mcpResourceReadLlmsTxt)
          : reply(dry.mcpResourceReadDigestDeals);
      }
      if (rpc.method === 'completion/complete') {
        if (rpc.params?.ref?.uri === 'rate://digest/deals/{category}') {
          return reply(dry.mcpCompletionComplete);
        }
        if (rpc.params?.ref?.type === 'ref/prompt') {
          if (rpc.params.context?.arguments?.locale === 'vi') return reply(dry.mcpCompletionPromptGoalVi);
          return reply(dry.mcpCompletionPromptGoalEn);
        }
        if (rpc.params?.ref?.uri === 'rate://product/{category}/{slug}') {
          return reply(dry.mcpCompletionResourceProductSlug);
        }
        if (rpc.params?.ref?.uri === 'rate://versus/{slugA}-vs-{slugB}') {
          return reply(dry.mcpCompletionResourceVersusSlug);
        }
      }
    }
    throw new Error(`Unexpected mock request: ${key}`);
  };
  return { fetchImpl, calls };
}

test('default and --wave200-vi dry-run parity remain untouched when wave205Rest is opt-out', async () => {
  const defaultReport = await runAgentContractProbe({ dryRun: true });
  assert.equal(defaultReport.summary.allPassed, true);
  assert.equal(defaultReport.summary.totalProbes, 19);
  assert.equal(defaultReport.thresholds.wave205RestProbesEnabled, false);

  const wave200Report = await runAgentContractProbe({
    dryRun: true,
    includeWave200ViProbes: true,
  });
  assert.equal(wave200Report.summary.allPassed, true);
  assert.equal(wave200Report.summary.totalChecks, 204);
  assert.equal(wave200Report.summary.passedChecks, 204);
  assert.equal(wave200Report.thresholds.wave205RestProbesEnabled, false);

  const wave205Report = await runAgentContractProbe({
    dryRun: true,
    includeWave205RestProbes: true,
  });
  assert.equal(wave205Report.summary.allPassed, true);
  assert.equal(wave205Report.summary.totalProbes, 22);
  assert.equal(wave205Report.thresholds.wave205RestProbesEnabled, true);
  for (const id of ['combo_cart', 'leaderboard', 'merchants_directory']) {
    const probe = wave205Report.probes.find((p) => p.id === id);
    assert.ok(probe, `expected probe ${id}`);
    assert.equal(probe.pass, true, `${id} should pass in dry-run`);
  }
});

test('validateDataFreshnessHeader accepts ISO timestamps and unknown, rejects malformed values', () => {
  assert.deepEqual(validateDataFreshnessHeader(FRESH_ISO), {
    valid: true,
    kind: 'iso',
    value: FRESH_ISO,
  });
  assert.deepEqual(validateDataFreshnessHeader('2026-12-28T04:00:00+07:00'), {
    valid: true,
    kind: 'iso',
    value: '2026-12-28T04:00:00+07:00',
  });
  assert.deepEqual(validateDataFreshnessHeader('unknown'), {
    valid: true,
    kind: 'unknown',
    value: 'unknown',
  });
  assert.equal(validateDataFreshnessHeader('unknown', { allowUnknown: false }).valid, false);
  assert.equal(validateDataFreshnessHeader('').valid, false);
  assert.equal(validateDataFreshnessHeader(undefined).valid, false);
  assert.equal(validateDataFreshnessHeader('stale').valid, false);
  assert.equal(validateDataFreshnessHeader('2026-02-31T00:00:00.000Z').valid, false);
  assert.equal(validateDataFreshnessHeader('1999-12-31T23:59:59.000Z').valid, false);
  assert.equal(validateDataFreshnessHeader('2101-01-01T00:00:00.000Z').valid, false);
});

test('evaluators pass on valid Wave 203-204 payloads including unknown freshness fallback', () => {
  const fixtures = buildDryRunFixtures({ filteredCategory: 'smartphones', limit: 5 });

  const comboRes = evaluateComboCart(fixtures.comboCart.body, {
    httpStatus: 200,
    latencyMs: 12,
    headers: makeHeaders({
      'x-rate-data-freshness': 'unknown',
      'ratelimit-policy': REST_STANDARD_EXPECTED_RATELIMIT_POLICY,
    }),
    items: DEFAULT_COMBO_CART_ITEMS,
  });
  assert.equal(comboRes.pass, true);
  assert.equal(comboRes.details.freshnessKind, 'unknown');

  const leaderboardRes = evaluateLeaderboard(fixtures.leaderboard.body, {
    httpStatus: 200,
    latencyMs: 15,
    headers: makeHeaders({
      'ratelimit-policy': REST_PUBLIC_EXPECTED_RATELIMIT_POLICY,
    }),
    expectedCategory: 'smartphones',
    limit: 5,
  });
  assert.equal(leaderboardRes.pass, true);
  assert.equal(leaderboardRes.details.freshnessKind, 'iso');

  const directoryRes = evaluateMerchantsDirectory(fixtures.merchantsDirectory.body, {
    httpStatus: 200,
    latencyMs: 10,
    headers: makeHeaders({
      'ratelimit-policy': REST_PUBLIC_EXPECTED_RATELIMIT_POLICY,
    }),
    offset: 0,
    limit: 5,
  });
  assert.equal(directoryRes.pass, true);
  assert.equal(directoryRes.details.itemCount, 2);
});

test('evaluators fail on non-200, missing/invalid freshness, schema drift, hygiene, and latency', () => {
  const fixtures = buildDryRunFixtures({ filteredCategory: 'smartphones', limit: 5 });

  // Non-200 + invalid freshness + missing nosniff + high latency
  const badCombo = evaluateComboCart(
    JSON.stringify({ ok: true, data: { items: 'nope', missingSlugs: [], uncoveredSlugs: [], singleStoreBest: null, multiStoreOptimal: null, savingsVsSingleStoreVnd: 'bad', merchantBadges: null } }),
    {
      httpStatus: 503,
      latencyMs: 5_000,
      headers: { 'x-rate-data-freshness': 'invalid-ts' },
      maxLatencyMs: 2_500,
    }
  );
  assert.equal(badCombo.pass, false);
  for (const checkId of [
    'http_200',
    'nosniff_header',
    'freshness_header_valid',
    'combo_cart_schema',
    'latency_within_threshold',
  ]) {
    assert.equal(badCombo.checks.find((c) => c.id === checkId)?.pass, false, `expected ${checkId} fail`);
  }

  // requireTimestampFreshness rejects 'unknown'
  const unknownRejected = evaluateLeaderboard(fixtures.leaderboard.body, {
    httpStatus: 200,
    latencyMs: 10,
    headers: makeHeaders({ 'x-rate-data-freshness': 'unknown' }),
    expectedCategory: 'smartphones',
    requireTimestampFreshness: true,
  });
  assert.equal(unknownRejected.checks.find((c) => c.id === 'freshness_header_valid')?.pass, false);

  // Leaderboard schema mismatch + hygiene failures (10-point and em-dash)
  const badLeaderboardBody = JSON.parse(fixtures.leaderboard.body);
  badLeaderboardBody.data.returned_count = 99;
  badLeaderboardBody.data.items[0].user_score_5 = 6.2;
  badLeaderboardBody.data.items[0].display_name = 'Bad score 8.5/10 \u2014 dash';
  const badLeaderboard = evaluateLeaderboard(JSON.stringify(badLeaderboardBody), {
    httpStatus: 200,
    latencyMs: 10,
    headers: makeHeaders(),
    expectedCategory: 'laptops',
  });
  assert.equal(badLeaderboard.pass, false);
  assert.equal(badLeaderboard.checks.find((c) => c.id === 'leaderboard_schema')?.pass, false);
  assert.equal(badLeaderboard.checks.find((c) => c.id === 'hygiene_5star_only')?.pass, false);
  assert.equal(badLeaderboard.checks.find((c) => c.id === 'hygiene_ascii_hyphens')?.pass, false);

  // Merchants directory leaks dosafe_risk_known and exceeds limit
  const badDirBody = JSON.parse(fixtures.merchantsDirectory.body);
  badDirBody.data.items[0].dosafe_risk_known = true;
  badDirBody.data.items[1].is_official = 'yes';
  const badDir = evaluateMerchantsDirectory(JSON.stringify(badDirBody), {
    httpStatus: 200,
    latencyMs: 10,
    headers: makeHeaders(),
    offset: 0,
    limit: 1,
  });
  assert.equal(badDir.pass, false);
  assert.equal(badDir.checks.find((c) => c.id === 'merchants_directory_schema')?.pass, false);
  assert.equal(badDir.checks.find((c) => c.id === 'pii_redaction')?.pass, false);
});

test('PII redaction catches raw/NFKC emails, phones, UUID/IMEI in display text, and redacts samples', () => {
  const fixtures = buildDryRunFixtures({ filteredCategory: 'smartphones', limit: 5 });

  const cases = [
    { label: 'raw email', mutate: (d) => { d.items[0].name = `Contact ${SAMPLE_EMAIL}`; }, forbidden: SAMPLE_EMAIL },
    { label: 'fullwidth email', mutate: (d) => { d.items[0].name = `Contact ${SAMPLE_EMAIL_FULLWIDTH}`; }, forbidden: SAMPLE_EMAIL_FULLWIDTH },
    { label: 'raw phone', mutate: (d) => { d.items[0].name = `Call ${SAMPLE_PHONE}`; }, forbidden: SAMPLE_PHONE },
    { label: 'fullwidth phone', mutate: (d) => { d.items[0].name = `Call ${SAMPLE_PHONE_FULLWIDTH}`; }, forbidden: SAMPLE_PHONE_FULLWIDTH },
    { label: 'phone next to timestamp', mutate: (d) => { d.items[0].name = `2026-12-28 15:26:51 ${SAMPLE_PHONE}`; }, forbidden: SAMPLE_PHONE },
    { label: 'uuid in display_name', mutate: (d) => { d.items[0].display_name = `Device ${SAMPLE_UUID}`; }, forbidden: SAMPLE_UUID },
    { label: 'imei in name', mutate: (d) => { d.items[0].name = `SN ${SAMPLE_IMEI}`; }, forbidden: SAMPLE_IMEI },
    { label: 'forbidden key email', mutate: (d) => { d.items[0].email = SAMPLE_EMAIL; }, forbidden: SAMPLE_EMAIL },
    {
      label: 'pii after 4096 surrogate boundary',
      mutate: (d) => { d.items[0].name = `${'a'.repeat(4095)}\u{1F600} ${SAMPLE_EMAIL}`; },
      forbidden: SAMPLE_EMAIL,
    },
  ];

  for (const tc of cases) {
    const payload = JSON.parse(fixtures.leaderboard.body);
    tc.mutate(payload.data);
    const res = evaluateLeaderboard(JSON.stringify(payload), {
      httpStatus: 200,
      latencyMs: 5,
      headers: makeHeaders(),
      expectedCategory: 'smartphones',
      limit: 5,
    });
    const piiCheck = res.checks.find((c) => c.id === 'pii_redaction');
    assert.equal(piiCheck?.pass, false, `${tc.label}: expected pii_redaction to fail`);
    assert.equal(piiCheck?.message.includes(tc.forbidden), false, `${tc.label}: message must redact raw PII`);
    assert.equal((piiCheck?.sample ?? '').includes(tc.forbidden), false, `${tc.label}: sample must redact raw PII`);
  }

  // Valid timestamp alone does not trigger false positive.
  const okPayload = JSON.parse(fixtures.leaderboard.body);
  okPayload.data.items[0].display_name = 'iPhone 16 Pro Max (updated 2026-12-28 15:26:51Z)';
  okPayload.data.items[0].thumbnail =
    'https://salt.tikicdn.com/ts/product/d1/3f/02/d13f02a8657f61d06842981225bb0f33.jpg';
  const okRes = evaluateLeaderboard(JSON.stringify(okPayload), {
    httpStatus: 200,
    latencyMs: 5,
    headers: makeHeaders(),
    expectedCategory: 'smartphones',
    limit: 5,
  });
  assert.equal(okRes.checks.find((c) => c.id === 'pii_redaction')?.pass, true);

  // URL keys still catch query-param phones and emails.
  const urlPhonePayload = JSON.parse(fixtures.leaderboard.body);
  urlPhonePayload.data.items[0].thumbnail = `https://example.com/item.jpg?phone=${SAMPLE_PHONE}`;
  const urlPhoneRes = evaluateLeaderboard(JSON.stringify(urlPhonePayload), {
    httpStatus: 200,
    latencyMs: 5,
    headers: makeHeaders(),
    expectedCategory: 'smartphones',
    limit: 5,
  });
  assert.equal(urlPhoneRes.checks.find((c) => c.id === 'pii_redaction')?.pass, false);

  // Multiple zero-width format characters do not bypass email or UUID detection.
  const zwspEmailPayload = JSON.parse(fixtures.leaderboard.body);
  zwspEmailPayload.data.items[0].name = 'a\u200Blice@\u200Bexample.com';
  const zwspEmailRes = evaluateLeaderboard(JSON.stringify(zwspEmailPayload), {
    httpStatus: 200,
    latencyMs: 5,
    headers: makeHeaders(),
    expectedCategory: 'smartphones',
    limit: 5,
  });
  assert.equal(zwspEmailRes.checks.find((c) => c.id === 'pii_redaction')?.pass, false);

  const zwspUuidPayload = JSON.parse(fixtures.leaderboard.body);
  zwspUuidPayload.data.items[0].display_name = '12345678-\u200B1234-4234-\u200B8234-1234567890ab';
  const zwspUuidRes = evaluateLeaderboard(JSON.stringify(zwspUuidPayload), {
    httpStatus: 200,
    latencyMs: 5,
    headers: makeHeaders(),
    expectedCategory: 'smartphones',
    limit: 5,
  });
  assert.equal(zwspUuidRes.checks.find((c) => c.id === 'pii_redaction')?.pass, false);

  // Combo-cart camelCase text fields catch IMEI and UUID leakage.
  for (const field of ['itemName', 'offerTitle', 'merchantName']) {
    const comboPii = JSON.parse(fixtures.comboCart.body);
    comboPii.data.items[0][field] = `Listing ${SAMPLE_IMEI}`;
    const comboPiiRes = evaluateComboCart(JSON.stringify(comboPii), {
      httpStatus: 200,
      latencyMs: 5,
      headers: makeHeaders(),
      items: DEFAULT_COMBO_CART_ITEMS,
    });
    assert.equal(
      comboPiiRes.checks.find((c) => c.id === 'pii_redaction')?.pass,
      false,
      `combo-cart ${field} should fail pii_redaction on IMEI`
    );
  }

  // Valid TikTok @handle URL, wrapped affiliate TikTok URL, Shopee @resize CDN URL, and UUID tracking param pass.
  const validAtUrlsPayload = JSON.parse(fixtures.comboCart.body);
  validAtUrlsPayload.data.singleStoreBest = {
    storeKey: 'aaaa0912-3456-478a-a000-000000000000',
    allocations: [
      {
        offerUrl: 'https://www.tiktok.com/@appleflagship/product/1729384756',
        thumbnail: 'https://down-vn.img.susercontent.com/file/mthtt2twi70ic7@resize_w450_nl.webp',
      },
      {
        offerUrl: 'https://go.isclix.com/deep_link/1?url=https%3A%2F%2Fwww.tiktok.com%2F%40shop%2Fproduct%2F1',
        thumbnail: 'https://shopee.vn/x?sp_atk=ab091234-5678-4abc-8def-1234567890ab',
      },
    ],
  };
  const validAtUrlsRes = evaluateComboCart(JSON.stringify(validAtUrlsPayload), {
    httpStatus: 200,
    latencyMs: 5,
    headers: makeHeaders(),
    items: DEFAULT_COMBO_CART_ITEMS,
  });
  assert.equal(validAtUrlsRes.checks.find((c) => c.id === 'pii_redaction')?.pass, true);

  // Combo-cart localized displayNames.{vi,en} are scanned as display text for IMEI/UUID.
  const displayNamesPii = JSON.parse(fixtures.comboCart.body);
  displayNamesPii.data.items[0].displayNames = { vi: `San pham ${SAMPLE_IMEI}`, en: 'Clean EN' };
  const displayNamesRes = evaluateComboCart(JSON.stringify(displayNamesPii), {
    httpStatus: 200,
    latencyMs: 5,
    headers: makeHeaders(),
    items: DEFAULT_COMBO_CART_ITEMS,
  });
  assert.equal(displayNamesRes.checks.find((c) => c.id === 'pii_redaction')?.pass, false);

  // Leaderboard details.category and details.criterion redact raw PII before returning report objects.
  const leakedMetaPayload = JSON.parse(fixtures.leaderboard.body);
  leakedMetaPayload.data.category = `cat-${SAMPLE_EMAIL}`;
  leakedMetaPayload.data.criterion = `crit-${SAMPLE_EMAIL}`;
  const leakedMetaRes = evaluateLeaderboard(JSON.stringify(leakedMetaPayload), {
    httpStatus: 200,
    latencyMs: 5,
    headers: makeHeaders(),
    expectedCategory: 'smartphones',
    limit: 5,
  });
  assert.equal(leakedMetaRes.pass, false);
  assert.equal(JSON.stringify(leakedMetaRes).includes(SAMPLE_EMAIL), false);

  // Merged digit runs containing a phone number still fail pii_redaction.
  for (const text of [
    `Hotline ${SAMPLE_PHONE} 24/7`,
    `Shop 88 - ${SAMPLE_PHONE}`,
    `${SAMPLE_PHONE} - 0987654321`,
  ]) {
    const mergedPayload = JSON.parse(fixtures.merchantsDirectory.body);
    mergedPayload.data.items[0].name = text;
    const mergedRes = evaluateMerchantsDirectory(JSON.stringify(mergedPayload), {
      httpStatus: 200,
      latencyMs: 5,
      headers: makeHeaders(),
      offset: 0,
      limit: 5,
    });
    assert.equal(
      mergedRes.checks.find((c) => c.id === 'pii_redaction')?.pass,
      false,
      `expected merged phone run to fail: ${text}`
    );
  }

  // Clean multi-number product title passes pii_redaction.
  const cleanNumbersPayload = JSON.parse(fixtures.leaderboard.body);
  cleanNumbersPayload.data.items[0].display_name = 'iPhone 16 Pro Max 256GB 12GB 5G 2026';
  const cleanNumbersRes = evaluateLeaderboard(JSON.stringify(cleanNumbersPayload), {
    httpStatus: 200,
    latencyMs: 5,
    headers: makeHeaders(),
    expectedCategory: 'smartphones',
    limit: 5,
  });
  assert.equal(cleanNumbersRes.checks.find((c) => c.id === 'pii_redaction')?.pass, true);

  // Deep nesting past maxDepth (12) fails closed with scan_truncated instead of silently passing.
  const deepPayload = JSON.parse(fixtures.comboCart.body);
  let node = {};
  const rootExtra = node;
  for (let i = 0; i < 15; i += 1) {
    node.child = {};
    node = node.child;
  }
  deepPayload.data.diagnostics = rootExtra;
  const deepRes = evaluateComboCart(JSON.stringify(deepPayload), {
    httpStatus: 200,
    latencyMs: 5,
    headers: makeHeaders(),
    items: DEFAULT_COMBO_CART_ITEMS,
  });
  const deepPiiCheck = deepRes.checks.find((c) => c.id === 'pii_redaction');
  assert.equal(deepPiiCheck?.pass, false);
  assert.match(deepPiiCheck?.message ?? '', /scan_truncated/);

  // Non-JSON HTML error page containing raw email fails pii_redaction without leaking the email.
  const htmlRes = evaluateLeaderboard(`<html><body>Error for ${SAMPLE_EMAIL}</body></html>`, {
    httpStatus: 500,
    latencyMs: 5,
    headers: makeHeaders({ 'content-type': 'text/html' }),
    expectedCategory: 'smartphones',
    limit: 5,
  });
  const htmlPiiCheck = htmlRes.checks.find((c) => c.id === 'pii_redaction');
  assert.equal(htmlPiiCheck?.pass, false);
  assert.equal(htmlPiiCheck?.message.includes(SAMPLE_EMAIL), false);

  // Percent-encoded email in query, pathname, or hash fails pii_redaction without leaking raw/encoded email.
  for (const badUrl of [
    `https://example.com/item?email=${SAMPLE_EMAIL}`,
    'https://example.com/item?email=alice%40example.com',
    'https://example.com/u/alice%40example.com',
    'https://example.com/item#email=alice%40example.com',
  ]) {
    const badUrlPayload = JSON.parse(fixtures.comboCart.body);
    badUrlPayload.data.singleStoreBest = { allocations: [{ offerUrl: badUrl }] };
    const badUrlRes = evaluateComboCart(JSON.stringify(badUrlPayload), {
      httpStatus: 200,
      latencyMs: 5,
      headers: makeHeaders(),
      items: DEFAULT_COMBO_CART_ITEMS,
    });
    const piiCheck = badUrlRes.checks.find((c) => c.id === 'pii_redaction');
    assert.equal(piiCheck?.pass, false, `expected email URL to fail: ${badUrl}`);
    assert.equal(piiCheck?.message.includes(SAMPLE_EMAIL), false, `message leaked raw email for ${badUrl}`);
    assert.equal(piiCheck?.message.includes('alice%40example.com'), false, `message leaked encoded email for ${badUrl}`);
    assert.equal((piiCheck?.sample ?? '').includes(SAMPLE_EMAIL), false, `sample leaked raw email for ${badUrl}`);
    assert.equal((piiCheck?.sample ?? '').includes('alice%40example.com'), false, `sample leaked encoded email for ${badUrl}`);
  }

  // Valid <platform>:offer:<uuid> storeKey is exempt from phone scanning.
  const offerStoreKeyPayload = JSON.parse(fixtures.comboCart.body);
  offerStoreKeyPayload.data.singleStoreBest = {
    storeKey: 'shopee:offer:aaaa0912-3456-478a-a000-000000000000',
  };
  const offerStoreKeyRes = evaluateComboCart(JSON.stringify(offerStoreKeyPayload), {
    httpStatus: 200,
    latencyMs: 5,
    headers: makeHeaders(),
    items: DEFAULT_COMBO_CART_ITEMS,
  });
  assert.equal(offerStoreKeyRes.checks.find((c) => c.id === 'pii_redaction')?.pass, true);

  // Non-UUID storeKey fallback (platform:name:<seller>) is still scanned for phones.
  const badStoreKeyPayload = JSON.parse(fixtures.comboCart.body);
  badStoreKeyPayload.data.singleStoreBest = { storeKey: `shopee:name:Shop ${SAMPLE_PHONE}` };
  const badStoreKeyRes = evaluateComboCart(JSON.stringify(badStoreKeyPayload), {
    httpStatus: 200,
    latencyMs: 5,
    headers: makeHeaders(),
    items: DEFAULT_COMBO_CART_ITEMS,
  });
  assert.equal(badStoreKeyRes.checks.find((c) => c.id === 'pii_redaction')?.pass, false);

  // camelCase forbidden keys are caught just like snake_case keys.
  for (const forbiddenKey of ['accessToken', 'dosafeRiskKnown']) {
    const camelLeak = JSON.parse(fixtures.comboCart.body);
    camelLeak.data.items[0][forbiddenKey] = 'secret-val';
    const camelRes = evaluateComboCart(JSON.stringify(camelLeak), {
      httpStatus: 200,
      latencyMs: 5,
      headers: makeHeaders(),
      items: DEFAULT_COMBO_CART_ITEMS,
    });
    assert.equal(
      camelRes.checks.find((c) => c.id === 'pii_redaction')?.pass,
      false,
      `expected forbidden camelCase key ${forbiddenKey} to fail`
    );
  }
});

test('combo-cart slug parity, merchants/directory offset parity, and limit=1 dry-run pass', async () => {
  const fixtures = buildDryRunFixtures({ filteredCategory: 'smartphones', limit: 5 });

  // Empty items array fails combo_cart_schema.
  const emptyCombo = JSON.parse(fixtures.comboCart.body);
  emptyCombo.data.items = [];
  const emptyComboRes = evaluateComboCart(JSON.stringify(emptyCombo), {
    httpStatus: 200,
    latencyMs: 5,
    headers: makeHeaders(),
    items: DEFAULT_COMBO_CART_ITEMS,
  });
  assert.equal(emptyComboRes.checks.find((c) => c.id === 'combo_cart_schema')?.pass, false);

  // Mismatched requestedSlug fails combo_cart_schema.
  const wrongSlugCombo = JSON.parse(fixtures.comboCart.body);
  wrongSlugCombo.data.items[0].requestedSlug = 'unrelated-product';
  const wrongSlugRes = evaluateComboCart(JSON.stringify(wrongSlugCombo), {
    httpStatus: 200,
    latencyMs: 5,
    headers: makeHeaders(),
    items: DEFAULT_COMBO_CART_ITEMS,
  });
  assert.equal(wrongSlugRes.checks.find((c) => c.id === 'combo_cart_schema')?.pass, false);

  // Mismatched offset fails merchants_directory_schema.
  const badOffsetDir = JSON.parse(fixtures.merchantsDirectory.body);
  badOffsetDir.data.offset = 48;
  const badOffsetRes = evaluateMerchantsDirectory(JSON.stringify(badOffsetDir), {
    httpStatus: 200,
    latencyMs: 5,
    headers: makeHeaders(),
    offset: 0,
    limit: 5,
  });
  assert.equal(badOffsetRes.checks.find((c) => c.id === 'merchants_directory_schema')?.pass, false);

  // Dry-run with custom comboCartItems and limit=1 passes all probes.
  const dryLimit1 = await runAgentContractProbe({
    dryRun: true,
    includeWave205RestProbes: true,
    limit: 1,
    comboCartItems: ['apple-iphone-16-pro-max-256gb', 'sony-wh-1000xm5'],
  });
  assert.equal(dryLimit1.summary.allPassed, true);
  assert.equal(dryLimit1.probes.find((p) => p.id === 'leaderboard')?.details.returnedCount, 1);
  assert.equal(dryLimit1.probes.find((p) => p.id === 'merchants_directory')?.details.itemCount, 1);
});

test('live mode with fake fetch/clock runs Wave 205 probes deterministically and handles errors safely', async () => {
  const clock = makeFakeClock();
  const { fetchImpl, calls } = makeLiveFetchMock();

  const report = await runAgentContractProbe({
    dryRun: false,
    baseUrl: 'https://rate.vn',
    delayMs: 100,
    maxRetries: 0,
    includeWave205RestProbes: true,
    comboCartItems: ['apple-iphone-16-pro-max-256gb', 'sony-wh-1000xm5'],
    fetchImpl,
    nowImpl: clock.nowImpl,
    sleepImpl: clock.sleepImpl,
  });
  assert.equal(report.summary.allPassed, true);
  assert.equal(report.summary.totalProbes, 22);
  assert.ok(clock.sleeps.length > 0, 'fake sleepImpl should pace requests with zero real wait');

  const comboCall = calls.find((c) => c.pathname === '/api/v1/rate/combo-cart');
  assert.ok(comboCall);
  assert.equal(comboCall.method, 'GET');
  assert.match(comboCall.search, /items=apple-iphone-16-pro-max-256gb%2Csony-wh-1000xm5/);
  assert.ok(calls.some((c) => c.pathname === '/api/v1/rate/leaderboard'));
  assert.ok(calls.some((c) => c.pathname === '/api/v1/rate/merchants/directory'));

  // Network error containing raw email must be redacted and isolated to the failing probe.
  const failingClock = makeFakeClock();
  const { fetchImpl: failingFetch } = makeLiveFetchMock({
    '/api/v1/rate/combo-cart': async () => {
      throw new Error(`Upstream boom for ${SAMPLE_EMAIL}`);
    },
  });
  const failReport = await runAgentContractProbe({
    dryRun: false,
    baseUrl: 'https://rate.vn',
    delayMs: 0,
    maxRetries: 0,
    includeWave205RestProbes: true,
    fetchImpl: failingFetch,
    nowImpl: failingClock.nowImpl,
    sleepImpl: failingClock.sleepImpl,
  });
  assert.equal(failReport.summary.allPassed, false);
  const failedCombo = failReport.probes.find((p) => p.id === 'combo_cart');
  assert.equal(failedCombo?.pass, false);
  assert.equal(failedCombo?.error?.includes(SAMPLE_EMAIL), false);
  assert.match(failedCombo?.error ?? '', /\[REDACTED:email\]/);
  assert.equal(failReport.probes.find((p) => p.id === 'leaderboard')?.pass, true);
  assert.equal(failReport.probes.find((p) => p.id === 'merchants_directory')?.pass, true);
});

test('runAgentContractProbe rejects invalid, unsafe, and sensitive comboCartItems overrides before fetching', async () => {
  const invalidSlugs = [
    ['only-one'],
    ['a', 'b', 'c', 'd', 'e', 'f'],
    ['dup-slug', 'dup-slug'],
    ['bad slug!', 'valid-slug'],
    'single-slug',
    ['-bad', 'valid-slug'],
    ['.bad', 'valid-slug'],
    ['_bad', 'valid-slug'],
    ['bad.', 'valid-slug'],
    ['a..b', 'valid-slug'],
    ['0', 'valid-slug'],
    ['000', 'valid-slug'],
    ['null', 'valid-slug'],
    ['undefined', 'valid-slug'],
    ['NaN', 'valid-slug'],
    ['true', 'valid-slug'],
    ['false', 'valid-slug'],
    ['Infinity', 'valid-slug'],
    ['__proto__', 'valid-slug'],
    ['constructor', 'valid-slug'],
    ['prototype', 'valid-slug'],
    ['toString', 'valid-slug'],
    ['hasOwnProperty', 'valid-slug'],
    ['a'.repeat(121), 'valid-slug'],
  ];
  for (const invalid of invalidSlugs) {
    let fetchCalled = false;
    await assert.rejects(
      () =>
        runAgentContractProbe({
          dryRun: false,
          includeWave205RestProbes: true,
          comboCartItems: invalid,
          fetchImpl: async () => {
            fetchCalled = true;
            throw new Error('fetch should not be called');
          },
        }),
      /combo-cart|comboCartItems/i,
      `expected rejection for ${JSON.stringify(invalid)}`
    );
    assert.equal(fetchCalled, false);
  }

  const sensitiveOverrides = [
    { items: [SAMPLE_PHONE, 'sony-wh-1000xm5'], secret: SAMPLE_PHONE },
    { items: ['84912345678', 'sony-wh-1000xm5'], secret: '84912345678' },
    { items: ['091-234-5678', 'sony-wh-1000xm5'], secret: '091-234-5678' },
    { items: [`shop-${SAMPLE_PHONE}`, 'sony-wh-1000xm5'], secret: SAMPLE_PHONE },
    { items: [SAMPLE_UUID, 'sony-wh-1000xm5'], secret: SAMPLE_UUID },
    { items: [SAMPLE_IMEI, 'sony-wh-1000xm5'], secret: SAMPLE_IMEI },
  ];
  for (const tc of sensitiveOverrides) {
    let fetchCalled = false;
    let thrownErr = null;
    try {
      await runAgentContractProbe({
        dryRun: false,
        includeWave205RestProbes: true,
        comboCartItems: tc.items,
        fetchImpl: async () => {
          fetchCalled = true;
          throw new Error('fetch should not be called');
        },
      });
    } catch (err) {
      thrownErr = err;
    }
    assert.ok(thrownErr, `expected sensitive override rejection for ${tc.secret}`);
    assert.match(thrownErr.message, /sensitive identifier rejected/i);
    assert.equal(thrownErr.message.includes(tc.secret), false);
    assert.equal(fetchCalled, false);
  }

  // Valid base slugs (including dot and underscore) still pass.
  const validDry = await runAgentContractProbe({
    dryRun: true,
    includeWave205RestProbes: true,
    comboCartItems: ['apple-iphone-16-pro-max-256gb', 'lg.oled_55c4'],
  });
  assert.equal(validDry.summary.allPassed, true);

  // Defense-in-depth: direct evaluateComboCart fallback path redacts sensitive items.
  const fixtures = buildDryRunFixtures({ filteredCategory: 'smartphones', limit: 5 });
  const directComboRes = evaluateComboCart(fixtures.comboCart.body, {
    httpStatus: 200,
    latencyMs: 5,
    headers: makeHeaders(),
    items: [SAMPLE_PHONE, SAMPLE_UUID],
  });
  assert.equal(directComboRes.path.includes(SAMPLE_PHONE), false);
  assert.equal(directComboRes.path.includes(SAMPLE_UUID), false);
});

test('extractSafeHeaders redacts PII across all wave205 evaluators without altering valid freshness', () => {
  const fixtures = buildDryRunFixtures({ filteredCategory: 'smartphones', limit: 5 });
  const evaluators = [
    ['combo_cart', evaluateComboCart, fixtures.comboCart.body, { items: DEFAULT_COMBO_CART_ITEMS }],
    ['leaderboard', evaluateLeaderboard, fixtures.leaderboard.body, { expectedCategory: 'smartphones', limit: 5 }],
    ['merchants_directory', evaluateMerchantsDirectory, fixtures.merchantsDirectory.body, { offset: 0, limit: 5 }],
  ];
  const badHeaders = [
    { header: 'x-rate-data-freshness', value: 'someone@example.org', secret: 'someone@example.org' },
    { header: 'x-rate-data-freshness', value: SAMPLE_PHONE, secret: SAMPLE_PHONE },
    { header: 'x-rate-data-freshness', value: SAMPLE_UUID, secret: SAMPLE_UUID },
    { header: 'x-rate-data-freshness', value: 'al\nice@example.org', secret: 'example.org' },
    { header: 'cache-control', value: `max-age=60, contact=${SAMPLE_EMAIL}`, secret: SAMPLE_EMAIL },
    {
      header: 'cache-control',
      value: `${'a'.repeat(252)}${SAMPLE_PHONE}`,
      secret: SAMPLE_PHONE.slice(0, 4),
    },
    {
      header: 'cache-control',
      value: `${'a'.repeat(250)}${SAMPLE_EMAIL}`,
      secret: 'alice',
    },
  ];

  for (const [name, fn, body, extraOpts] of evaluators) {
    for (const tc of badHeaders) {
      const res = fn(body, {
        httpStatus: 200,
        latencyMs: 5,
        headers: makeHeaders({ [tc.header]: tc.value }),
        ...extraOpts,
      });
      const serialized = JSON.stringify(res);
      assert.equal(
        serialized.includes(tc.secret),
        false,
        `${name}: ${tc.header} leaked raw PII (${tc.secret})`
      );
      if (tc.header === 'x-rate-data-freshness') {
        assert.equal(res.checks.find((c) => c.id === 'freshness_header_valid')?.pass, false);
        assert.match(res.safeHeaders['x-rate-data-freshness'] ?? '', /\[REDACTED:/);
      }
    }
    const validRes = fn(body, {
      httpStatus: 200,
      latencyMs: 5,
      headers: makeHeaders({ 'x-rate-data-freshness': '2026-12-28T04:00:00+07:00' }),
      ...extraOpts,
    });
    assert.equal(validRes.safeHeaders['x-rate-data-freshness'], '2026-12-28T04:00:00+07:00');
    assert.equal(validRes.checks.find((c) => c.id === 'freshness_header_valid')?.pass, true);
  }
});

test('validateDataFreshnessHeader enforces server hour and timezone offset bounds', () => {
  for (const valid of [
    '2026-12-28T00:00:00Z',
    '2026-12-28T23:59:59.999999999Z',
    '2026-12-28T04:00:00+14:00',
    '2026-12-28T04:00:00-14:00',
  ]) {
    assert.equal(validateDataFreshnessHeader(valid).valid, true, `expected valid: ${valid}`);
  }
  for (const invalid of [
    '2026-12-28T24:00:00Z',
    '2026-12-28T25:00:00Z',
    '2026-12-28T04:60:00Z',
    '2026-12-28T04:00:60Z',
    '2026-12-28T04:00:00+14:01',
    '2026-12-28T04:00:00-14:01',
    '2026-12-28T04:00:00+15:00',
    '2026-12-28T04:00:00-23:59',
    '2000-01-01T00:00:00+01:00',
    `${FRESH_ISO}${' '.repeat(50)}`,
  ]) {
    assert.equal(validateDataFreshnessHeader(invalid).valid, false, `expected invalid: ${invalid}`);
  }
});

test('dynamic JSON property names are scanned for PII before descending into values', () => {
  const fixtures = buildDryRunFixtures({ filteredCategory: 'smartphones', limit: 5 });
  const keyCases = [
    { label: 'email key', key: SAMPLE_EMAIL },
    { label: 'zwsp email key', key: 'a\u200Blice@\u200Bexample.com', secret: 'example.com' },
    { label: 'phone key', key: SAMPLE_PHONE },
    { label: 'uuid key', key: SAMPLE_UUID },
    { label: 'imei key', key: SAMPLE_IMEI },
  ];
  for (const tc of keyCases) {
    const payload = JSON.parse(fixtures.comboCart.body);
    payload.data.diagnostics = { [tc.key]: { clean: true } };
    const res = evaluateComboCart(JSON.stringify(payload), {
      httpStatus: 200,
      latencyMs: 5,
      headers: makeHeaders(),
      items: DEFAULT_COMBO_CART_ITEMS,
    });
    const piiCheck = res.checks.find((c) => c.id === 'pii_redaction');
    assert.equal(piiCheck?.pass, false, `${tc.label}: expected pii_redaction failure`);
    const secret = tc.secret ?? tc.key;
    assert.equal(JSON.stringify(res).includes(secret), false, `${tc.label}: leaked raw key`);
  }
});

test('decoded JSON string values catch escaped rating and dash violations while allowing numeric *_10 fields', () => {
  const fixtures = buildDryRunFixtures({ filteredCategory: 'smartphones', limit: 5 });

  // Raw JSON with \/ and \u2014 escapes bypasses naive raw-text regexes.
  const escapedTenPoint = fixtures.leaderboard.body.replace(
    '"iPhone 16 Pro Max 256GB"',
    '"Score 9\\/10 great"'
  );
  assert.notEqual(escapedTenPoint, fixtures.leaderboard.body);
  const resTenPoint = evaluateLeaderboard(escapedTenPoint, {
    httpStatus: 200,
    latencyMs: 5,
    headers: makeHeaders(),
    expectedCategory: 'smartphones',
    limit: 5,
  });
  assert.equal(resTenPoint.checks.find((c) => c.id === 'hygiene_5star_only')?.pass, false);
  assert.equal(resTenPoint.checks.find((c) => c.id === 'hygiene_ascii_hyphens')?.pass, true);

  const escapedDash = fixtures.leaderboard.body.replace(
    '"iPhone 16 Pro Max 256GB"',
    '"iPhone 16 \\u2014 Pro Max"'
  );
  assert.notEqual(escapedDash, fixtures.leaderboard.body);
  const resDash = evaluateLeaderboard(escapedDash, {
    httpStatus: 200,
    latencyMs: 5,
    headers: makeHeaders(),
    expectedCategory: 'smartphones',
    limit: 5,
  });
  assert.equal(resDash.checks.find((c) => c.id === 'hygiene_ascii_hyphens')?.pass, false);

  const escapedEntity = fixtures.leaderboard.body.replace(
    '"iPhone 16 Pro Max 256GB"',
    '"iPhone 16 \\u0026mdash; Pro Max"'
  );
  const resEntity = evaluateLeaderboard(escapedEntity, {
    httpStatus: 200,
    latencyMs: 5,
    headers: makeHeaders(),
    expectedCategory: 'smartphones',
    limit: 5,
  });
  assert.equal(resEntity.checks.find((c) => c.id === 'hygiene_ascii_hyphens')?.pass, false);

  // Escaped JSON property names are also checked for rating and dash hygiene.
  const escapedKeyTenPoint = fixtures.leaderboard.body.replace(
    '"total_matched":',
    '"Score 9\\/10":"x","total_matched":'
  );
  const resKeyTenPoint = evaluateLeaderboard(escapedKeyTenPoint, {
    httpStatus: 200,
    latencyMs: 5,
    headers: makeHeaders(),
    expectedCategory: 'smartphones',
    limit: 5,
  });
  assert.equal(resKeyTenPoint.checks.find((c) => c.id === 'hygiene_5star_only')?.pass, false);

  const escapedKeyDash = fixtures.leaderboard.body.replace(
    '"total_matched":',
    '"A \\u2014 B":"x","total_matched":'
  );
  const resKeyDash = evaluateLeaderboard(escapedKeyDash, {
    httpStatus: 200,
    latencyMs: 5,
    headers: makeHeaders(),
    expectedCategory: 'smartphones',
    limit: 5,
  });
  assert.equal(resKeyDash.checks.find((c) => c.id === 'hygiene_ascii_hyphens')?.pass, false);

  // Legitimate numeric *_10 API fields stay allowed.
  const numericOk = JSON.parse(fixtures.leaderboard.body);
  numericOk.data.items[0].expert_score_10 = 9.2;
  numericOk.data.items[0].active_score_10 = 9.0;
  const resOk = evaluateLeaderboard(JSON.stringify(numericOk), {
    httpStatus: 200,
    latencyMs: 5,
    headers: makeHeaders(),
    expectedCategory: 'smartphones',
    limit: 5,
  });
  assert.equal(resOk.checks.find((c) => c.id === 'hygiene_5star_only')?.pass, true);
  assert.equal(resOk.checks.find((c) => c.id === 'hygiene_ascii_hyphens')?.pass, true);
});

test('evaluateLeaderboard and dry-run fixture validate active_score_5', () => {
  const fixtures = buildDryRunFixtures({ filteredCategory: 'smartphones', limit: 5 });
  const parsed = JSON.parse(fixtures.leaderboard.body);
  for (const item of parsed.data.items) {
    assert.equal(typeof item.active_score_5, 'number');
    assert.ok(item.active_score_5 >= 0 && item.active_score_5 <= 5);
  }

  for (const badVal of [undefined, 6.2, -0.1, '4.5']) {
    const mutated = JSON.parse(fixtures.leaderboard.body);
    if (badVal === undefined) {
      delete mutated.data.items[0].active_score_5;
    } else {
      mutated.data.items[0].active_score_5 = badVal;
    }
    const res = evaluateLeaderboard(JSON.stringify(mutated), {
      httpStatus: 200,
      latencyMs: 5,
      headers: makeHeaders(),
      expectedCategory: 'smartphones',
      limit: 5,
    });
    assert.equal(
      res.checks.find((c) => c.id === 'leaderboard_schema')?.pass,
      false,
      `expected leaderboard_schema failure for active_score_5=${String(badVal)}`
    );
  }

  const nullScore = JSON.parse(fixtures.leaderboard.body);
  nullScore.data.items[0].active_score_5 = null;
  const nullRes = evaluateLeaderboard(JSON.stringify(nullScore), {
    httpStatus: 200,
    latencyMs: 5,
    headers: makeHeaders(),
    expectedCategory: 'smartphones',
    limit: 5,
  });
  assert.equal(nullRes.checks.find((c) => c.id === 'leaderboard_schema')?.pass, true);
});

test('scanStringForPii bounds URL percent-decode recursion and fails closed on nested %25 sequences', () => {
  const fixtures = buildDryRunFixtures({ filteredCategory: 'smartphones', limit: 5 });

  // Deeply nested %25 bomb must not throw RangeError and must fail closed.
  const nestedBomb = `https://example.com/?x=${'%25'}${'25'.repeat(200)}`;
  const nestedBombMalformedPct = `https://example.com/50%-off?x=${'%25'}${'25'.repeat(200)}`;
  const deepEncodedEmail = `https://example.com/?x=${encodeURIComponent(
    encodeURIComponent(
      encodeURIComponent(
        encodeURIComponent(encodeURIComponent(encodeURIComponent(SAMPLE_EMAIL)))
      )
    )
  )}`;
  for (const badUrl of [nestedBomb, nestedBombMalformedPct, deepEncodedEmail]) {
    const payload = JSON.parse(fixtures.comboCart.body);
    payload.data.singleStoreBest = { allocations: [{ offerUrl: badUrl }] };
    const res = evaluateComboCart(JSON.stringify(payload), {
      httpStatus: 200,
      latencyMs: 5,
      headers: makeHeaders(),
      items: DEFAULT_COMBO_CART_ITEMS,
    });
    const piiCheck = res.checks.find((c) => c.id === 'pii_redaction');
    assert.equal(piiCheck?.pass, false, `expected fail-closed for nested URL: ${badUrl.slice(0, 48)}`);
    assert.match(piiCheck?.message ?? '', /url_decode_limit/);
    assert.equal(JSON.stringify(res).includes(SAMPLE_EMAIL), false);
  }

  // Malformed lone '%' alongside encoded email in pathname/hash must not skip scanning.
  for (const mixedBadUrl of [
    'https://example.com/alice%40example.com/50%-off',
    'https://example.com/item#alice%40example.com/50%-off',
  ]) {
    const mixedPayload = JSON.parse(fixtures.comboCart.body);
    mixedPayload.data.singleStoreBest = { allocations: [{ offerUrl: mixedBadUrl }] };
    const mixedRes = evaluateComboCart(JSON.stringify(mixedPayload), {
      httpStatus: 200,
      latencyMs: 5,
      headers: makeHeaders(),
      items: DEFAULT_COMBO_CART_ITEMS,
    });
    const mixedCheck = mixedRes.checks.find((c) => c.id === 'pii_redaction');
    assert.equal(mixedCheck?.pass, false, `expected email caught for ${mixedBadUrl}`);
    assert.match(mixedCheck?.message ?? '', /:email=/);
  }

  // Invalid UTF-8 byte adjacent to percent-encoded phone in pathname/hash still decodes leniently.
  for (const badUtf8Url of [
    'https://example.com/%FF%30%39%31%32%33%34%35%36%37%38',
    'https://example.com/item#%FF%30%39%31%32%33%34%35%36%37%38',
  ]) {
    const utf8Payload = JSON.parse(fixtures.comboCart.body);
    utf8Payload.data.singleStoreBest = { allocations: [{ offerUrl: badUtf8Url }] };
    const utf8Res = evaluateComboCart(JSON.stringify(utf8Payload), {
      httpStatus: 200,
      latencyMs: 5,
      headers: makeHeaders(),
      items: DEFAULT_COMBO_CART_ITEMS,
    });
    const utf8Check = utf8Res.checks.find((c) => c.id === 'pii_redaction');
    assert.equal(utf8Check?.pass, false, `expected phone caught for ${badUtf8Url}`);
    assert.match(utf8Check?.message ?? '', /:phone=/);
  }

  // Percent-encoded email in query parameter name is also scanned.
  const keyParamPayload = JSON.parse(fixtures.comboCart.body);
  keyParamPayload.data.singleStoreBest = {
    allocations: [{ offerUrl: 'https://example.com/item?alice%40example.com=1' }],
  };
  const keyParamRes = evaluateComboCart(JSON.stringify(keyParamPayload), {
    httpStatus: 200,
    latencyMs: 5,
    headers: makeHeaders(),
    items: DEFAULT_COMBO_CART_ITEMS,
  });
  const keyParamCheck = keyParamRes.checks.find((c) => c.id === 'pii_redaction');
  assert.equal(keyParamCheck?.pass, false);
  assert.match(keyParamCheck?.message ?? '', /:email=/);

  // Double-encoded email still caught as email.
  const doubleEncodedPayload = JSON.parse(fixtures.comboCart.body);
  doubleEncodedPayload.data.singleStoreBest = {
    allocations: [{ offerUrl: 'https://example.com/item?email=alice%2540example.com' }],
  };
  const doubleEncodedRes = evaluateComboCart(JSON.stringify(doubleEncodedPayload), {
    httpStatus: 200,
    latencyMs: 5,
    headers: makeHeaders(),
    items: DEFAULT_COMBO_CART_ITEMS,
  });
  const doubleCheck = doubleEncodedRes.checks.find((c) => c.id === 'pii_redaction');
  assert.equal(doubleCheck?.pass, false);
  assert.match(doubleCheck?.message ?? '', /:email=/);

  // Literal percent signs and ordinary multi-encoded affiliate query do not false-positive.
  const literalPctPayload = JSON.parse(fixtures.comboCart.body);
  literalPctPayload.data.singleStoreBest = {
    allocations: [
      { offerUrl: 'https://example.com/sale-50%-off?note=100%25' },
      {
        offerUrl:
          'https://go.isclix.com/deep_link/1?url=https%3A%2F%2Fshopee.vn%2Fx%3Flabel%3Da%2520b',
      },
    ],
  };
  const literalPctRes = evaluateComboCart(JSON.stringify(literalPctPayload), {
    httpStatus: 200,
    latencyMs: 5,
    headers: makeHeaders(),
    items: DEFAULT_COMBO_CART_ITEMS,
  });
  assert.equal(literalPctRes.checks.find((c) => c.id === 'pii_redaction')?.pass, true);
});

test('decoded JSON hygiene scan fails closed when hitting depth cap or node cap', () => {
  const fixtures = buildDryRunFixtures({ filteredCategory: 'smartphones', limit: 5 });

  // Depth boundary: depth 12 passes, depth 13 fails closed on both hygiene checks and pii_redaction.
  const makeNestedPayload = (levels) => {
    const payload = JSON.parse(fixtures.comboCart.body);
    let cursor = {};
    const rootExtra = cursor;
    // payload (0) -> data (1) -> diagnostics (2) -> child ... (levels total nesting from payload)
    for (let i = 2; i < levels; i += 1) {
      cursor.child = {};
      cursor = cursor.child;
    }
    payload.data.diagnostics = rootExtra;
    return payload;
  };

  const depthOkRes = evaluateComboCart(JSON.stringify(makeNestedPayload(12)), {
    httpStatus: 200,
    latencyMs: 5,
    headers: makeHeaders(),
    items: DEFAULT_COMBO_CART_ITEMS,
  });
  assert.equal(depthOkRes.checks.find((c) => c.id === 'hygiene_5star_only')?.pass, true);
  assert.equal(depthOkRes.checks.find((c) => c.id === 'hygiene_ascii_hyphens')?.pass, true);
  assert.equal(depthOkRes.checks.find((c) => c.id === 'pii_redaction')?.pass, true);

  const depthTruncRes = evaluateComboCart(JSON.stringify(makeNestedPayload(13)), {
    httpStatus: 200,
    latencyMs: 5,
    headers: makeHeaders(),
    items: DEFAULT_COMBO_CART_ITEMS,
  });
  const depthFiveStar = depthTruncRes.checks.find((c) => c.id === 'hygiene_5star_only');
  const depthDash = depthTruncRes.checks.find((c) => c.id === 'hygiene_ascii_hyphens');
  const depthPii = depthTruncRes.checks.find((c) => c.id === 'pii_redaction');
  assert.equal(depthFiveStar?.pass, false);
  assert.equal(depthFiveStar?.sample, 'scan_truncated');
  assert.match(depthFiveStar?.message ?? '', /truncated/i);
  assert.equal(depthDash?.pass, false);
  assert.equal(depthDash?.sample, 'scan_truncated');
  assert.match(depthDash?.message ?? '', /truncated/i);
  assert.equal(depthPii?.pass, false);
  assert.match(depthPii?.message ?? '', /scan_truncated/);

  // Node cap: clean payload with >5,000 object nodes triggers fail-closed truncation.
  const widePayload = JSON.parse(fixtures.comboCart.body);
  widePayload.data.diagnostics = Array.from({ length: 5_010 }, () => ({}));
  const wideRes = evaluateComboCart(JSON.stringify(widePayload), {
    httpStatus: 200,
    latencyMs: 5,
    headers: makeHeaders(),
    items: DEFAULT_COMBO_CART_ITEMS,
  });
  const wideFiveStar = wideRes.checks.find((c) => c.id === 'hygiene_5star_only');
  const wideDash = wideRes.checks.find((c) => c.id === 'hygiene_ascii_hyphens');
  const widePii = wideRes.checks.find((c) => c.id === 'pii_redaction');
  assert.equal(wideFiveStar?.pass, false);
  assert.equal(wideFiveStar?.sample, 'scan_truncated');
  assert.match(wideFiveStar?.message ?? '', /truncated/i);
  assert.equal(wideDash?.pass, false);
  assert.equal(wideDash?.sample, 'scan_truncated');
  assert.match(wideDash?.message ?? '', /truncated/i);
  assert.equal(widePii?.pass, false);
  assert.match(widePii?.message ?? '', /scan_truncated/);
});

test('thumbnail CDN 9-digit image asset-ID exemption is strictly scoped and keeps real phone checks intact', () => {
  const fixtures = buildDryRunFixtures({ filteredCategory: 'smartphones', limit: 5 });
  const hoangHaThumb =
    'https://i.hoanghamobile.vn/Uploads/2026/09/10/iphone-duo-star-white-pdp-image-position-1-vi-vn-015908720.jpg;p=zoom';

  for (const validThumb of [
    hoangHaThumb,
    `${hoangHaThumb}?w=400`,
    'https://cdn.example.com/uploads/iphone-15-015908720.jpg',
    'https://cdn.example.com/uploads/vi-vn-015908720.jpg',
    'https://cdn.example.com/uploads/phone-case-015908720.jpeg',
    'https://cdn.example.com/uploads/phone_case_015908720.png',
    'https://cdn.example.com/uploads/phone-case-015908720.webp',
    'https://cdn.example.com/uploads/phone-case-015908720.avif',
    'https://cdn.example.com/s3/09/10/123456.jpg',
  ]) {
    const payload = JSON.parse(fixtures.leaderboard.body);
    payload.data.items[0].thumbnail = validThumb;
    const res = evaluateLeaderboard(JSON.stringify(payload), {
      httpStatus: 200,
      latencyMs: 5,
      headers: makeHeaders(),
      expectedCategory: 'smartphones',
      limit: 5,
    });
    assert.equal(
      res.checks.find((c) => c.id === 'pii_redaction')?.pass,
      true,
      `expected thumbnail asset ID to pass: ${validThumb}`
    );
  }

  // Negative cases on thumbnail field must still fail pii_redaction.
  for (const badThumb of [
    `https://example.com/item-${SAMPLE_PHONE}.jpg`,
    'https://example.com/item-02838123456.jpg',
    `https://example.com/item-015908720.jpg?phone=${SAMPLE_PHONE}`,
    `https://example.com/item-015908720.jpg?q=${SAMPLE_PHONE_FULLWIDTH}`,
    `https://example.com/item-015908720.jpg;phone=${SAMPLE_PHONE}`,
    'https://example.com/item-015908720.jpg;p=015908720',
    `https://example.com/item-015908720.jpg#${SAMPLE_PHONE}`,
    `https://example.com/item-015908720.jpg?email=${SAMPLE_EMAIL}`,
    'https://example.com/hotline-015908720.jpg',
    'https://example.com/phone1-012345678.jpg',
    'https://example.com/phone-1-012345678.jpg',
    'https://example.com/hotline--012345678.jpg',
    'https://example.com/phone091-012345678.jpg',
    'https://example.com/sdt2_012345678.jpg',
    'https://example.com/item-0912345678-2a.jpg',
    'https://example.com/a1-0912345678-2b.jpg',
    'https://example.com/hotline-02-033456789.jpg',
    'https://example.com/item-09-012345678.jpg',
    'https://example.com/item-84-012345678.jpg',
    'https://example.com/item-84-9-012345678.jpg',
    'https://example.com/item-8.4-012345678.jpg',
    'https://example.com/item-0_9-012345678.jpg',
    'https://example.com/item-0-012345678.jpg',
    'https://example.com/84-012345678.jpg',
    'https://example.com/09-012345678.jpg',
    'https://example.com/0-012345678.jpg',
    'https://example.com/0.9-012345678.jpg',
    'https://example.com/0-9-012345678.jpg',
    'https://example.com/+84-012345678.jpg',
    'https://example.com/015908720.jpg',
    `https://example.com/${SAMPLE_PHONE}-015908720.jpg`,
    'https://example.com/015908720/item-015908720.jpg',
    'https://example.com/%3015908720/item-015908720.jpg',
    'http://i.hoanghamobile.vn/Uploads/2026/09/10/iphone-duo-star-white-pdp-image-position-1-vi-vn-015908720.jpg;p=zoom',
    'https://i.hoanghamobile.vn/Uploads/2026/09/10/iphone-duo-star-white-pdp-image-position-1-vi-vn-015908720.html',
    'https://user:pass@i.hoanghamobile.vn/Uploads/2026/09/10/iphone-duo-star-white-pdp-image-position-1-vi-vn-015908720.jpg',
  ]) {
    const payload = JSON.parse(fixtures.leaderboard.body);
    payload.data.items[0].thumbnail = badThumb;
    const res = evaluateLeaderboard(JSON.stringify(payload), {
      httpStatus: 200,
      latencyMs: 5,
      headers: makeHeaders(),
      expectedCategory: 'smartphones',
      limit: 5,
    });
    assert.equal(
      res.checks.find((c) => c.id === 'pii_redaction')?.pass,
      false,
      `expected thumbnail to fail pii_redaction: ${badThumb}`
    );
  }

  // Non-thumbnail keys must NOT receive the thumbnail asset-ID exemption.
  for (const field of ['display_name', 'product_url']) {
    const payload = JSON.parse(fixtures.leaderboard.body);
    payload.data.items[0][field] = hoangHaThumb;
    const res = evaluateLeaderboard(JSON.stringify(payload), {
      httpStatus: 200,
      latencyMs: 5,
      headers: makeHeaders(),
      expectedCategory: 'smartphones',
      limit: 5,
    });
    assert.equal(
      res.checks.find((c) => c.id === 'pii_redaction')?.pass,
      false,
      `expected non-thumbnail field ${field} to fail pii_redaction`
    );
  }

  const offerPayload = JSON.parse(fixtures.comboCart.body);
  offerPayload.data.singleStoreBest = { allocations: [{ offerUrl: hoangHaThumb }] };
  const offerRes = evaluateComboCart(JSON.stringify(offerPayload), {
    httpStatus: 200,
    latencyMs: 5,
    headers: makeHeaders(),
    items: DEFAULT_COMBO_CART_ITEMS,
  });
  assert.equal(offerRes.checks.find((c) => c.id === 'pii_redaction')?.pass, false);

  const logoPayload = JSON.parse(fixtures.merchantsDirectory.body);
  logoPayload.data.items[0].logo_url = hoangHaThumb;
  const logoRes = evaluateMerchantsDirectory(JSON.stringify(logoPayload), {
    httpStatus: 200,
    latencyMs: 5,
    headers: makeHeaders(),
    offset: 0,
    limit: 5,
  });
  assert.equal(logoRes.checks.find((c) => c.id === 'pii_redaction')?.pass, false);
});

test('issue #6323: wave205 evaluators redact fallback requestPath params and leaderboard passing category message', () => {
  const fixtures = buildDryRunFixtures({ filteredCategory: 'smartphones', limit: 5 });

  // Combo-cart fallback requestPath redacts locale.
  const comboEmailRes = evaluateComboCart(fixtures.comboCart.body, {
    httpStatus: 200,
    latencyMs: 5,
    headers: makeHeaders(),
    items: DEFAULT_COMBO_CART_ITEMS,
    locale: SAMPLE_EMAIL,
  });
  const decodedComboEmailPath = decodeURIComponent(comboEmailRes.path);
  assert.equal(decodedComboEmailPath.includes(SAMPLE_EMAIL), false);
  assert.equal(decodedComboEmailPath.includes('[REDACTED:email]'), true);

  const comboPhoneRes = evaluateComboCart(fixtures.comboCart.body, {
    httpStatus: 200,
    latencyMs: 5,
    headers: makeHeaders(),
    items: DEFAULT_COMBO_CART_ITEMS,
    locale: `${SAMPLE_EMAIL}-${SAMPLE_PHONE}`,
  });
  const decodedComboPhonePath = decodeURIComponent(comboPhoneRes.path);
  assert.equal(decodedComboPhonePath.includes(SAMPLE_EMAIL), false);
  assert.equal(decodedComboPhonePath.includes(SAMPLE_PHONE), false);
  assert.equal(decodedComboPhonePath.includes('[REDACTED:email]'), true);

  // Leaderboard passing schema message redacts data.category when expectedCategory='all',
  // and fallback requestPath redacts expectedCategory, limit, and locale.
  const lbPayload = JSON.parse(fixtures.leaderboard.body);
  lbPayload.data.category = `cat-${SAMPLE_EMAIL}`;
  const lbRes = evaluateLeaderboard(JSON.stringify(lbPayload), {
    httpStatus: 200,
    latencyMs: 5,
    headers: makeHeaders(),
    expectedCategory: 'all',
    limit: SAMPLE_PHONE,
    locale: SAMPLE_UUID,
  });
  const lbSchemaCheck = lbRes.checks.find((c) => c.id === 'leaderboard_schema');
  assert.equal(lbSchemaCheck.pass, true);
  assert.equal(lbSchemaCheck.message.includes(SAMPLE_EMAIL), false);
  assert.equal(lbSchemaCheck.message.includes('[REDACTED:email]'), true);
  const decodedLbPath = decodeURIComponent(lbRes.path);
  assert.equal(decodedLbPath.includes(SAMPLE_PHONE), false);
  assert.equal(decodedLbPath.includes(SAMPLE_UUID), false);
  assert.equal(decodedLbPath.includes('[REDACTED:phone]'), true);
  assert.equal(decodedLbPath.includes('[REDACTED:uuid]'), true);

  const lbCatPathRes = evaluateLeaderboard(fixtures.leaderboard.body, {
    httpStatus: 200,
    latencyMs: 5,
    headers: makeHeaders(),
    expectedCategory: SAMPLE_EMAIL,
    limit: 5,
    locale: 'en',
  });
  assert.equal(decodeURIComponent(lbCatPathRes.path).includes(SAMPLE_EMAIL), false);
  assert.equal(decodeURIComponent(lbCatPathRes.path).includes('[REDACTED:email]'), true);

  // Merchants directory fallback requestPath redacts offset and limit.
  const merchantsRes = evaluateMerchantsDirectory(fixtures.merchantsDirectory.body, {
    httpStatus: 200,
    latencyMs: 5,
    headers: makeHeaders(),
    offset: SAMPLE_UUID,
    limit: SAMPLE_PHONE,
  });
  const decodedMerchantsPath = decodeURIComponent(merchantsRes.path);
  assert.equal(decodedMerchantsPath.includes(SAMPLE_UUID), false);
  assert.equal(decodedMerchantsPath.includes(SAMPLE_PHONE), false);
  assert.equal(decodedMerchantsPath.includes('[REDACTED:uuid]'), true);
  assert.equal(decodedMerchantsPath.includes('[REDACTED:phone]'), true);
});

test('CI workflow wires agent-contract-probe-wave205-rest.test.mjs into node --test', () => {
  const ciPath = path.resolve(HERE, '../../../.github/workflows/ci.yml');
  const ciContent = fs.readFileSync(ciPath, 'utf8');
  assert.match(
    ciContent,
    /node --test[^\n]*scripts\/benchmark\/ai-shopping-accuracy\/agent-contract-probe-wave205-rest\.test\.mjs/
  );
});

test('probe source and wave205 test contain zero Unicode em/en-dashes', () => {
  const probeSource = fs.readFileSync(PROBE_SOURCE_PATH, 'utf8');
  const testSource = fs.readFileSync(TEST_SOURCE_PATH, 'utf8');
  assert.equal(UNICODE_DASH_RE.test(probeSource), false);
  assert.equal(UNICODE_DASH_RE.test(testSource), false);
});

test('issue #6424: REST evaluators enforce RateLimit-Policy without echoing untrusted header content', () => {
  assert.deepEqual(validateRateLimitPolicyHeader('60;w=60', { expectedPolicy: '60;w=60' }), {
    valid: true,
    kind: 'valid',
    value: '60;w=60',
  });
  assert.deepEqual(validateRateLimitPolicyHeader('120;w=60'), {
    valid: true,
    kind: 'valid',
    value: '120;w=60',
  });
  const sentinel = 'secret@example.com-0901234567';
  const helperBadCases = [
    ['missing', undefined, 'missing', null],
    ['null', null, 'missing', null],
    ['empty', '   ', 'missing', null],
    ['malformed-no-window', '60', 'malformed', 'malformed'],
    ['malformed-zero-quota', '0;w=60', 'malformed', 'malformed'],
    ['malformed-zero-window', '60;w=0', 'malformed', 'malformed'],
    ['malformed-extra', `60;w=60;extra=${sentinel}`, 'malformed', 'malformed'],
    ['malformed-crlf', `60;w=60\r\nX-Leak: ${sentinel}`, 'malformed', 'malformed'],
    ['malformed-surrogate', '60;w=60\uD800', 'malformed', 'malformed'],
    ['malformed-oversized', `60;w=60;${'a'.repeat(70)}`, 'malformed', 'malformed'],
    ['wrong-quota', '30;w=60', 'wrong_policy', 'policy_mismatch'],
    ['wrong-window', '60;w=120', 'wrong_policy', 'policy_mismatch'],
    ['wrong-leading-zero', '060;w=60', 'wrong_policy', 'policy_mismatch'],
  ];
  for (const [label, rawValue, expectedKind, expectedValue] of helperBadCases) {
    const res = validateRateLimitPolicyHeader(rawValue, { expectedPolicy: '60;w=60' });
    assert.equal(res.valid, false, `${label} should fail`);
    assert.equal(res.kind, expectedKind, `${label} kind`);
    assert.equal(res.value, expectedValue, `${label} value`);
    assert.equal(JSON.stringify(res).includes(sentinel), false, `${label} must not echo sentinel`);
  }

  const fixtures = buildDryRunFixtures({ filteredCategory: 'smartphones', limit: 5 });
  const cases = [
    [
      'ai_digest_json',
      (headers) => evaluateAiDigestJson(fixtures.aiDigestJson.body, { httpStatus: 200, latencyMs: 10, headers }),
      fixtures.aiDigestJson.headers,
      '120;w=60',
    ],
    [
      'ai_digest_markdown',
      (headers) => evaluateAiDigestMarkdown(fixtures.aiDigestMarkdown.body, { httpStatus: 200, latencyMs: 10, headers }),
      fixtures.aiDigestMarkdown.headers,
      '120;w=60',
    ],
    [
      'buy_or_wait',
      (headers) => evaluateBuyOrWait(fixtures.buyOrWait.body, { httpStatus: 200, latencyMs: 10, headers }),
      fixtures.buyOrWait.headers,
      '120;w=60',
    ],
    [
      'combo_cart',
      (headers) => evaluateComboCart(fixtures.comboCart.body, { httpStatus: 200, latencyMs: 10, headers, items: DEFAULT_COMBO_CART_ITEMS }),
      fixtures.comboCart.headers,
      '120;w=60',
    ],
    [
      'leaderboard',
      (headers) => evaluateLeaderboard(fixtures.leaderboard.body, { httpStatus: 200, latencyMs: 10, headers, expectedCategory: 'smartphones', limit: 5 }),
      fixtures.leaderboard.headers,
      '60;w=60',
    ],
    [
      'merchants_directory',
      (headers) => evaluateMerchantsDirectory(fixtures.merchantsDirectory.body, { httpStatus: 200, latencyMs: 10, headers, offset: 0, limit: 5 }),
      fixtures.merchantsDirectory.headers,
      '60;w=60',
    ],
  ];
  for (const [label, run, baseHeaders, wrongPolicy] of cases) {
    assert.equal(run(baseHeaders).pass, true, `${label} valid fixture should pass`);

    const missingHeaders = { ...baseHeaders };
    delete missingHeaders['ratelimit-policy'];
    const missingRes = run(missingHeaders);
    const missingCheck = missingRes.checks.find((c) => c.id === 'ratelimit_policy_valid');
    assert.equal(missingRes.pass, false, `${label} missing should fail`);
    assert.equal(missingCheck?.pass, false, `${label} missing check`);

    const malformedRes = run({ ...baseHeaders, 'ratelimit-policy': `bad-${sentinel}` });
    const malformedCheck = malformedRes.checks.find((c) => c.id === 'ratelimit_policy_valid');
    assert.equal(malformedRes.pass, false, `${label} malformed should fail`);
    assert.equal(malformedCheck?.pass, false, `${label} malformed check`);
    assert.equal(JSON.stringify(malformedCheck).includes(sentinel), false, `${label} malformed must not echo sentinel`);

    const wrongRes = run({ ...baseHeaders, 'ratelimit-policy': wrongPolicy });
    const wrongCheck = wrongRes.checks.find((c) => c.id === 'ratelimit_policy_valid');
    assert.equal(wrongRes.pass, false, `${label} wrong quota should fail`);
    assert.equal(wrongCheck?.pass, false, `${label} wrong quota check`);
    assert.equal(JSON.stringify(wrongCheck).includes(wrongPolicy), false, `${label} wrong quota must not echo observed policy`);
  }
});
