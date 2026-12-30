import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';

import { renderAgentContractReportHtml } from './render-agent-contract-report.mjs';
import {
  BASELINE_MCP_RESOURCE_TEMPLATE_COUNT,
  BASELINE_MCP_RESOURCE_TEMPLATES,
  COMPLETION_PRODUCT_URI_TEMPLATE,
  COMPLETION_PROMPT_BUILD_PLAN,
  COMPLETION_VERSUS_URI_TEMPLATE,
  DEFAULT_SLUG,
  EXPECTED_DIGEST_COMPLETION_CATEGORY_COUNT,
  EXPECTED_MCP_PROMPT_COUNT,
  EXPECTED_MCP_RESOURCE_COUNT,
  EXPECTED_MCP_TOOL_COUNT,
  buildDryRunFixtures,
  buildGfmTableLineStates,
  evaluateAiDigestJson,
  evaluateAiDigestMarkdown,
  evaluateBuyOrWait,
  evaluateLlmsTxt,
  evaluateMcpCompletionComplete,
  evaluateMcpContextCompletion,
  evaluateMcpPromptsGet,
  evaluateMcpPromptsList,
  evaluateMcpResourceRead,
  evaluateMcpResourceTemplatesList,
  evaluateMcpResourcesList,
  evaluateMcpToolsList,
  evaluateWellKnownAgentCard,
  evaluateWellKnownMcpServerCard,
  expectedAiDigestCanonicalUrl,
  hasCanonicalRateOriginUrl,
  isCanonicalRateUrl,
  parseAiDigestMarkdown,
  runAgentContractProbe,
  validateBaseUrl,
  validateDataFreshnessHeader,
} from './run-agent-contract-probe.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROBE_CLI = path.join(__dirname, 'run-agent-contract-probe.mjs');
const REPORT_CLI = path.join(__dirname, 'render-agent-contract-report.mjs');

const UNICODE_DASH_RE = /[\u2013\u2014]/;
const HTML_DASH_ENTITY_RE = /&(?:m|n)dash;/i;
const TEN_POINT_RATIO = ['8.2', '10'].join('/');
const BARE_TEN_POINT = ['', '10'].join('/');
const EM_DASH = '\u2014';
const EN_DASH = '\u2013';

function startMockServer(handler) {
  return new Promise((resolve) => {
    const server = http.createServer(handler);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({
        server,
        origin: `http://127.0.0.1:${addr.port}`,
        close: () => new Promise((r) => server.close(r)),
      });
    });
  });
}

function respondMcpFixture(reqBody, fixtures, res) {
  let parsed = {};
  try {
    parsed = JSON.parse(reqBody || '{}');
  } catch {
    parsed = {};
  }
  if (parsed.method === 'prompts/list') {
    res.writeHead(200, fixtures.mcpPromptsList.headers);
    res.end(fixtures.mcpPromptsList.body);
    return true;
  }
  if (parsed.method === 'prompts/get') {
    res.writeHead(200, fixtures.mcpPromptsGet.headers);
    res.end(fixtures.mcpPromptsGet.body);
    return true;
  }
  if (parsed.method === 'resources/list') {
    res.writeHead(200, fixtures.mcpResourcesList.headers);
    res.end(fixtures.mcpResourcesList.body);
    return true;
  }
  if (parsed.method === 'resources/read') {
    const fixture =
      parsed.params?.uri === 'rate://llms.txt'
        ? fixtures.mcpResourceReadLlmsTxt
        : fixtures.mcpResourceReadDigestDeals;
    res.writeHead(200, fixture.headers);
    res.end(fixture.body);
    return true;
  }
  if (parsed.method === 'resources/templates/list') {
    res.writeHead(200, fixtures.mcpResourceTemplatesList.headers);
    res.end(fixtures.mcpResourceTemplatesList.body);
    return true;
  }
  if (parsed.method === 'completion/complete') {
    const ref = parsed.params?.ref;
    let fixture = fixtures.mcpCompletionComplete;
    if (ref?.type === 'ref/prompt' && ref?.name === COMPLETION_PROMPT_BUILD_PLAN) {
      fixture =
        parsed.params?.context?.arguments?.locale === 'vi'
          ? fixtures.mcpCompletionPromptGoalVi
          : fixtures.mcpCompletionPromptGoalEn;
    } else if (ref?.type === 'ref/resource' && ref?.uri === COMPLETION_PRODUCT_URI_TEMPLATE) {
      fixture = fixtures.mcpCompletionResourceProductSlug;
    } else if (ref?.type === 'ref/resource' && ref?.uri === COMPLETION_VERSUS_URI_TEMPLATE) {
      fixture = fixtures.mcpCompletionResourceVersusSlug;
    }
    const body = JSON.parse(fixture.body);
    if (Object.hasOwn(parsed, 'id')) {
      body.id = parsed.id;
    }
    res.writeHead(200, fixture.headers);
    res.end(JSON.stringify(body));
    return true;
  }
  res.writeHead(200, fixtures.mcpToolsList.headers);
  res.end(fixtures.mcpToolsList.body);
  return true;
}

function readReqBody(req) {
  return new Promise((resolve) => {
    let data = '';
    req.on('data', (chunk) => {
      data += chunk;
    });
    req.on('end', () => resolve(data));
  });
}

test('dry-run mode executes offline with zero network calls and passes all 19 probes', async () => {
  assert.equal(DEFAULT_SLUG, 'apple-iphone-16-pro-max-256gb');
  const report = await runAgentContractProbe({
    dryRun: true,
    baseUrl: 'https://rate.vn',
    locale: 'en',
    limit: 5,
    slug: 'apple-iphone-16-pro-max-256gb',
    fetchImpl: () => {
      throw new Error('Network call must never happen in --dry-run mode.');
    },
  });

  assert.equal(report.mode, 'dry-run');
  assert.equal(report.baseUrl, 'https://rate.vn');
  assert.equal(report.summary.totalProbes, 19);
  assert.equal(report.summary.passedProbes, 19);
  assert.equal(report.summary.allPassed, true);
  assert.equal(report.summary.hygienePassed, true);
  assert.equal(report.summary.canonicalUrlsPassed, true);
  assert.equal(report.summary.parityPassed, true);
  assert.equal(report.summary.categoryParityPassed, true);
  assert.equal(report.summary.noCrossCategoryLeakage, true);
  assert.equal(report.summary.serverCardParityPassed, true);
  assert.equal(report.summary.latencyWithinThreshold, true);
  assert.equal(report.violations.length, 0);

  const mcpProbe = report.probes.find((p) => p.id === 'mcp_tools_list');
  assert.equal(mcpProbe.details.toolCount, EXPECTED_MCP_TOOL_COUNT);
  assert.deepEqual(mcpProbe.details.requiredToolsPresent, [
    'match_shopping_intent',
    'advise_buy_or_wait',
  ]);
  const promptProbe = report.probes.find((p) => p.id === 'mcp_prompts_list');
  assert.equal(promptProbe.details.promptCount, EXPECTED_MCP_PROMPT_COUNT);
  const resProbe = report.probes.find((p) => p.id === 'mcp_resources_list');
  assert.equal(resProbe.details.resourceCount, EXPECTED_MCP_RESOURCE_COUNT);
  const tplProbe = report.probes.find((p) => p.id === 'mcp_resource_templates_list');
  assert.equal(tplProbe.details.templateCount >= BASELINE_MCP_RESOURCE_TEMPLATE_COUNT, true);
  const completionProbe = report.probes.find((p) => p.id === 'mcp_completion_complete');
  assert.equal(completionProbe.details.valueCount, EXPECTED_DIGEST_COMPLETION_CATEGORY_COUNT);
  assert.equal(completionProbe.details.total, EXPECTED_DIGEST_COMPLETION_CATEGORY_COUNT);
  assert.equal(completionProbe.details.hasMore, false);
  assert.equal(report.summary.latencyMs.p95 > 0, true);
});

test('dry-run mode also passes with Vietnamese locale and category filter', async () => {
  const report = await runAgentContractProbe({
    dryRun: true,
    locale: 'vi',
    category: 'smartphones',
    limit: 3,
    slug: 'galaxy-s25-256gb',
  });
  assert.equal(report.summary.allPassed, true);
  assert.equal(report.summary.parityPassed, true);
  assert.equal(report.summary.hygienePassed, true);
  assert.equal(report.summary.canonicalUrlsPassed, true);
  assert.equal(report.summary.latencyWithinThreshold, true);
  const jsonProbe = report.probes.find((p) => p.id === 'ai_digest_json');
  assert.equal(jsonProbe.details.canonicalUrl, 'https://rate.vn/deals?cat=smartphones');
  const mdProbe = report.probes.find((p) => p.id === 'ai_digest_markdown');
  assert.equal(mdProbe.checks.find((c) => c.id === 'markdown_structure_valid').pass, true);
});

test('parseAiDigestMarkdown matches accented Vietnamese headings and rejects unaccented ASCII headings', () => {
  const viFixtures = buildDryRunFixtures({ locale: 'vi' });
  const parsedAccented = parseAiDigestMarkdown(viFixtures.aiDigestMarkdown.body);
  assert.equal(parsedAccented.hasHeading, true);
  assert.equal(parsedAccented.canonicalUrl, 'https://rate.vn/deals');
  assert.equal(parsedAccented.hasFiveStarNote, true);
  assert.equal(parsedAccented.sectionHeadersFound, 4);
  assert.deepEqual(parsedAccented.sections, {
    genuineDeals: 1,
    fakeSaleTraps: 1,
    priceSpreadLeaders: 1,
    categoryCounts: 1,
  });
  assert.deepEqual(parsedAccented.sectionLinks, {
    genuineDeals: ['https://rate.vn/smartphones/apple-iphone-16-pro-max-256gb'],
    fakeSaleTraps: ['https://rate.vn/smartphones/samsung-galaxy-s25-ultra-256gb'],
    priceSpreadLeaders: ['https://rate.vn/smartphones/google-pixel-9-pro-256gb'],
  });

  const unaccentedMd = [
    '# Ban tin Deal Rate cho AI',
    '- URL chinh thuc: https://rate.vn/deals',
    '- Thang danh gia: tat ca diem deu dung thang 5 sao.',
    '## Deal giam that da kiem chung',
    '- Khong co.',
    '## Canh bao giam gia ao',
    '- Khong co.',
    '## Chenh lech gia giua cac san',
    '- Khong co.',
    '## So luong theo danh muc',
    '- Khong co.',
  ].join('\n');
  const parsedUnaccented = parseAiDigestMarkdown(unaccentedMd);
  assert.equal(parsedUnaccented.hasHeading, false);
  assert.equal(parsedUnaccented.canonicalUrl, null);
  assert.equal(parsedUnaccented.sectionHeadersFound, 0);
});

test('evaluateAiDigestJson accepts Vietnamese decimal comma ratings up to 5 and rejects >5', () => {
  const viFixtures = buildDryRunFixtures({ locale: 'vi' });
  const validJson = JSON.parse(viFixtures.aiDigestJson.body);
  validJson.data.genuineDeals[0].expertRatingStarsText = '★ 4,3';
  validJson.data.fakeSaleTraps[0].expertRatingStarsText = '★ 5,0';

  const okRes = evaluateAiDigestJson(validJson, {
    headers: viFixtures.aiDigestJson.headers,
    expectedLocale: 'vi',
    latencyMs: 12,
  });
  assert.equal(okRes.pass, true);
  assert.equal(okRes.checks.find((c) => c.id === 'hygiene_5star_only').pass, true);

  const overFiveJson = structuredClone(validJson);
  overFiveJson.data.genuineDeals[0].expertRatingStarsText = '★ 5,1';
  const badRes = evaluateAiDigestJson(overFiveJson, {
    headers: viFixtures.aiDigestJson.headers,
    expectedLocale: 'vi',
    latencyMs: 12,
  });
  assert.equal(badRes.pass, false);
  assert.equal(badRes.checks.find((c) => c.id === 'hygiene_5star_only').pass, false);
});

test('JSON/Markdown parity catches swapped links across genuine-deal and fake-sale sections and duplicate URLs', () => {
  const fixtures = buildDryRunFixtures({ locale: 'en' });
  const jsonProbe = evaluateAiDigestJson(fixtures.aiDigestJson.body, {
    headers: fixtures.aiDigestJson.headers,
    latencyMs: 10,
  });
  assert.equal(jsonProbe.pass, true);

  const iphoneUrl = 'https://rate.vn/smartphones/apple-iphone-16-pro-max-256gb';
  const s25Url = 'https://rate.vn/smartphones/samsung-galaxy-s25-ultra-256gb';
  const swappedMd = fixtures.aiDigestMarkdown.body
    .replace(iphoneUrl, '__SWAP_IPHONE__')
    .replace(s25Url, iphoneUrl)
    .replace('__SWAP_IPHONE__', s25Url);

  const swappedProbe = evaluateAiDigestMarkdown(swappedMd, {
    headers: fixtures.aiDigestMarkdown.headers,
    jsonProbeDetails: jsonProbe.details,
    latencyMs: 10,
  });
  assert.equal(swappedProbe.pass, false);
  assert.equal(swappedProbe.details.parity.countsMatch, true);
  assert.equal(swappedProbe.details.parity.linksMatch, false);
  assert.equal(swappedProbe.checks.find((c) => c.id === 'json_markdown_parity').pass, false);
  assert.ok(
    swappedProbe.details.parity.mismatches.some((m) => m.startsWith('itemLinks.genuineDeals:'))
  );
  assert.ok(
    swappedProbe.details.parity.mismatches.some((m) => m.startsWith('itemLinks.fakeSaleTraps:'))
  );

  // Stray link outside item sections must also fail parity.
  const strayLinkMd = `${fixtures.aiDigestMarkdown.body}\n- See also [Extra](https://rate.vn/deals)\n`;
  const strayProbe = evaluateAiDigestMarkdown(strayLinkMd, {
    headers: fixtures.aiDigestMarkdown.headers,
    jsonProbeDetails: jsonProbe.details,
    latencyMs: 10,
  });
  assert.equal(strayProbe.pass, false);
  assert.equal(strayProbe.details.parity.linksMatch, false);

  // Duplicate URL in JSON must match multiset count in Markdown.
  const dupJson = JSON.parse(fixtures.aiDigestJson.body);
  dupJson.data.genuineDeals.push(structuredClone(dupJson.data.genuineDeals[0]));
  dupJson.data.summary.genuineDealCount = 2;
  const dupJsonProbe = evaluateAiDigestJson(dupJson, {
    headers: fixtures.aiDigestJson.headers,
    latencyMs: 10,
  });
  assert.equal(dupJsonProbe.pass, true);
  const dupMdMissingCopy = evaluateAiDigestMarkdown(fixtures.aiDigestMarkdown.body, {
    headers: fixtures.aiDigestMarkdown.headers,
    jsonProbeDetails: dupJsonProbe.details,
    latencyMs: 10,
  });
  assert.equal(dupMdMissingCopy.details.parity.linksMatch, false);
});

test('all-error and partial-error runs do not report unexecuted summary checks as passed or include null timings', async () => {
  const allErrorReport = await runAgentContractProbe({
    dryRun: false,
    baseUrl: 'https://rate.vn',
    delayMs: 0,
    fetchImpl: async () => {
      throw new Error('network down');
    },
  });

  assert.equal(allErrorReport.summary.allPassed, false);
  assert.equal(allErrorReport.summary.hygienePassed, false);
  assert.equal(allErrorReport.summary.canonicalUrlsPassed, false);
  assert.equal(allErrorReport.summary.parityPassed, false);
  assert.equal(allErrorReport.summary.latencyWithinThreshold, false);
  assert.deepEqual(allErrorReport.summary.latencyMs, {
    min: null,
    avg: null,
    p50: null,
    p95: null,
    max: null,
  });
  assert.ok(
    allErrorReport.probes.every(
      (p) => typeof p.latencyMs === 'number' && Number.isFinite(p.latencyMs) && p.latencyMs >= 0
    )
  );

  const fixtures = buildDryRunFixtures({ locale: 'en' });
  const partialMock = await startMockServer(async (req, res) => {
    if (req.method === 'POST' && req.url === '/api/mcp') {
      const body = await readReqBody(req);
      respondMcpFixture(body, fixtures, res);
      return;
    }
    if (req.method === 'GET' && req.url?.startsWith('/api/v1/rate/ai-digest?format=json')) {
      const isCat = req.url.includes('category=smartphones');
      const f = isCat ? fixtures.aiDigestCategoryJson : fixtures.aiDigestJson;
      res.writeHead(200, f.headers);
      res.end(f.body);
      return;
    }
    if (req.method === 'GET' && req.url?.startsWith('/api/v1/rate/ai-digest?format=markdown')) {
      const isCat = req.url.includes('category=smartphones');
      const f = isCat ? fixtures.aiDigestCategoryMarkdown : fixtures.aiDigestMarkdown;
      res.writeHead(200, f.headers);
      res.end(f.body);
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
    res.writeHead(302, { location: 'https://evil.example/redirect' });
    res.end();
  });

  try {
    const partialReport = await runAgentContractProbe({
      dryRun: false,
      baseUrl: partialMock.origin,
      allowLocalhost: true,
      delayMs: 0,
    });
    assert.equal(partialReport.summary.allPassed, false);
    assert.equal(partialReport.summary.hygienePassed, false);
    assert.equal(partialReport.summary.canonicalUrlsPassed, false);
    assert.equal(partialReport.summary.latencyWithinThreshold, false);
    const failedProbe = partialReport.probes.find((p) => p.id === 'buy_or_wait');
    assert.equal(typeof failedProbe.latencyMs, 'number');
    assert.equal(Number.isFinite(failedProbe.latencyMs), true);
    assert.ok(failedProbe.latencyMs >= 0);
    const completedLatencies = partialReport.probes
      .filter((p) => p.id !== 'buy_or_wait')
      .map((p) => p.latencyMs)
      .sort((a, b) => a - b);
    assert.equal(partialReport.summary.latencyMs.min, completedLatencies[0]);
    assert.equal(partialReport.summary.latencyMs.max, completedLatencies[completedLatencies.length - 1]);
  } finally {
    await partialMock.close();
  }
});

test('live mock HTTP server verifies headers, pacing, 429 retry, and end-to-end contract', async () => {
  const fixtures = buildDryRunFixtures({
    locale: 'en',
    category: 'all',
    limit: 5,
    slug: 'apple-iphone-16-pro-max-256gb',
  });
  const seenRequests = [];
  let buyOrWaitAttempts = 0;

  const mock = await startMockServer(async (req, res) => {
    seenRequests.push({
      method: req.method,
      url: req.url,
      at: Date.now(),
      protocolVersion: req.headers['mcp-protocol-version'],
      userAgent: req.headers['user-agent'],
    });

    if (req.method === 'POST' && req.url === '/api/mcp') {
      const body = await readReqBody(req);
      respondMcpFixture(body, fixtures, res);
      return;
    }
    if (req.method === 'GET' && req.url?.startsWith('/api/v1/rate/ai-digest?format=json')) {
      const isCat = req.url.includes('category=smartphones');
      const f = isCat ? fixtures.aiDigestCategoryJson : fixtures.aiDigestJson;
      res.writeHead(200, f.headers);
      res.end(f.body);
      return;
    }
    if (req.method === 'GET' && req.url?.startsWith('/api/v1/rate/ai-digest?format=markdown')) {
      const isCat = req.url.includes('category=smartphones');
      const f = isCat ? fixtures.aiDigestCategoryMarkdown : fixtures.aiDigestMarkdown;
      res.writeHead(200, f.headers);
      res.end(f.body);
      return;
    }
    if (req.method === 'GET' && req.url?.startsWith('/api/v1/rate/buy-or-wait?')) {
      buyOrWaitAttempts += 1;
      if (buyOrWaitAttempts === 1) {
        res.writeHead(429, { 'retry-after': '0.05' });
        res.end(JSON.stringify({ ok: false, error: 'rate limited' }));
        return;
      }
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
    let fakeNowMs = 1_000;
    const recordedSleeps = [];
    const report = await runAgentContractProbe({
      dryRun: false,
      baseUrl: mock.origin,
      allowLocalhost: true,
      delayMs: 30,
      maxRetries: 1,
      maxRetryAfterMs: 500,
      maxLatencyMs: 2_000,
      nowImpl: () => fakeNowMs,
      sleepImpl: async (ms) => {
        recordedSleeps.push(ms);
        fakeNowMs += ms;
      },
    });

    assert.equal(report.mode, 'live');
    assert.equal(report.summary.allPassed, true);
    assert.equal(report.summary.serverCardParityPassed, true);
    assert.equal(report.summary.noCrossCategoryLeakage, true);
    assert.equal(buyOrWaitAttempts, 2);
    assert.equal(seenRequests[0].protocolVersion, '2025-06-18');
    assert.match(seenRequests[0].userAgent, /Rate-AI-Agent-Contract-Probe/);
    assert.equal(seenRequests.length, 20);
    // 18 inter-request pacing sleeps of 30ms + 1 retry-after sleep of 50ms.
    assert.equal(recordedSleeps.length, 19);
    assert.equal(recordedSleeps.filter((ms) => ms === 30).length, 18);
    assert.equal(recordedSleeps.filter((ms) => ms === 50).length, 1);
  } finally {
    await mock.close();
  }
});

test('validateBaseUrl enforces strict HTTPS allowlist and blocks SSRF targets', () => {
  assert.equal(validateBaseUrl('https://rate.vn'), 'https://rate.vn');
  assert.equal(validateBaseUrl('https://rate.vn/'), 'https://rate.vn');
  assert.equal(
    validateBaseUrl('https://preview.rate.vn', { allowedHosts: ['rate.vn', 'preview.rate.vn'] }),
    'https://preview.rate.vn'
  );
  assert.equal(
    validateBaseUrl('http://127.0.0.1:4321', { allowLocalhost: true }),
    'http://127.0.0.1:4321'
  );

  const rejected = [
    ['http://rate.vn', {}],
    ['https://evil.example', {}],
    ['https://rate.vn.evil.com', {}],
    ['https://169.254.169.254', {}],
    ['https://10.0.0.5', {}],
    ['https://192.168.1.1', {}],
    ['https://127.0.0.1', {}],
    ['http://127.0.0.1:3000', { allowLocalhost: false }],
    ['https://user:pass@rate.vn', {}],
    ['https://rate.vn:8443', {}],
    ['https://rate.vn/api', {}],
    ['https://rate.vn?redirect=https://evil.example', {}],
    ['https://rate.vn#frag', {}],
    ['file:///etc/passwd', {}],
    ['javascript:alert(1)', {}],
    ['https://[::1]:3000', { allowLocalhost: false }],
  ];
  for (const [url, opts] of rejected) {
    assert.throws(() => validateBaseUrl(url, opts), `Expected rejection for ${url}`);
  }
});

test('live probe refuses 3xx redirects to prevent redirect-based SSRF', async () => {
  const mock = await startMockServer((req, res) => {
    res.writeHead(302, { location: 'https://evil.example/steal' });
    res.end();
  });
  try {
    const report = await runAgentContractProbe({
      dryRun: false,
      baseUrl: mock.origin,
      allowLocalhost: true,
      delayMs: 0,
    });
    assert.equal(report.summary.allPassed, false);
    assert.ok(report.violations.every((v) => /redirect/i.test(v.message)));
  } finally {
    await mock.close();
  }
});

test('isCanonicalRateUrl accepts only canonical https://rate.vn URLs', () => {
  assert.equal(isCanonicalRateUrl('https://rate.vn/deals'), true);
  assert.equal(isCanonicalRateUrl('https://rate.vn/smartphones/apple-iphone-16-pro-max-256gb'), true);
  assert.equal(isCanonicalRateUrl('https://rate.vn:443/deals'), true);

  assert.equal(isCanonicalRateUrl('http://rate.vn/deals'), false);
  assert.equal(isCanonicalRateUrl('https://www.rate.vn/deals'), false);
  assert.equal(isCanonicalRateUrl('https://rate.vn.evil.com/deals'), false);
  assert.equal(isCanonicalRateUrl('https://user:pass@rate.vn/deals'), false);
  assert.equal(isCanonicalRateUrl('https://rate.vn:8443/deals'), false);
  assert.equal(isCanonicalRateUrl('//rate.vn/deals'), false);
  assert.equal(isCanonicalRateUrl('javascript:alert(1)'), false);
});

test('anti-10-point and em/en-dash detection triggers across MCP, digest JSON, digest Markdown, and buy-or-wait', () => {
  const fixtures = buildDryRunFixtures();

  // MCP tools/list containing 10-point ratio and em-dash
  const badMcpBody = fixtures.mcpToolsList.body.replace(
    'on the 5-star scale.',
    `rated ${TEN_POINT_RATIO} ${EM_DASH} invalid.`
  );
  const mcpRes = evaluateMcpToolsList(badMcpBody, { latencyMs: 10 });
  assert.equal(mcpRes.pass, false);
  assert.equal(mcpRes.checks.find((c) => c.id === 'hygiene_5star_only').pass, false);
  assert.equal(mcpRes.checks.find((c) => c.id === 'hygiene_ascii_hyphens').pass, false);

  // ai-digest JSON containing bare ten-point denominator and en-dash
  const badJsonBody = fixtures.aiDigestJson.body.replace(
    'Verified genuine price drop below 30-day median.',
    `Score ${BARE_TEN_POINT} ${EN_DASH} bad.`
  );
  const jsonRes = evaluateAiDigestJson(badJsonBody, {
    headers: fixtures.aiDigestJson.headers,
    latencyMs: 10,
  });
  assert.equal(jsonRes.pass, false);
  assert.equal(jsonRes.checks.find((c) => c.id === 'hygiene_5star_only').pass, false);
  assert.equal(jsonRes.checks.find((c) => c.id === 'hygiene_ascii_hyphens').pass, false);

  // ai-digest Markdown containing thang 10 and HTML &mdash;
  const badMdBody = `${fixtures.aiDigestMarkdown.body}\nNote: thang 10 &mdash; forbidden.\n`;
  const mdRes = evaluateAiDigestMarkdown(badMdBody, {
    headers: fixtures.aiDigestMarkdown.headers,
    latencyMs: 10,
  });
  assert.equal(mdRes.pass, false);
  assert.equal(mdRes.checks.find((c) => c.id === 'hygiene_5star_only').pass, false);
  assert.equal(mdRes.checks.find((c) => c.id === 'hygiene_ascii_hyphens').pass, false);

  // buy-or-wait containing 10-point ratio and em-dash
  const badBowBody = fixtures.buyOrWait.body.replace(
    'EU Omnibus floor.',
    `EU Omnibus floor ${TEN_POINT_RATIO} ${EM_DASH} nope.`
  );
  const bowRes = evaluateBuyOrWait(badBowBody, {
    headers: fixtures.buyOrWait.headers,
    latencyMs: 10,
  });
  assert.equal(bowRes.pass, false);
  assert.equal(bowRes.checks.find((c) => c.id === 'hygiene_5star_only').pass, false);
  assert.equal(bowRes.checks.find((c) => c.id === 'hygiene_ascii_hyphens').pass, false);
});

test('MCP tools/list catches missing Wave 192 tools, wrong count, and non-readonly annotations', () => {
  const fixtures = buildDryRunFixtures();
  const parsed = JSON.parse(fixtures.mcpToolsList.body);
  parsed.result.tools = parsed.result.tools.filter((t) => t.name !== 'advise_buy_or_wait');
  parsed.result.tools[0].annotations = { readOnlyHint: false };

  const res = evaluateMcpToolsList(parsed, { latencyMs: 12 });
  assert.equal(res.pass, false);
  assert.equal(res.checks.find((c) => c.id === 'tool_count_exact').pass, false);
  assert.equal(res.checks.find((c) => c.id === 'required_wave192_tools_present').pass, false);
});

test('JSON/Markdown parity catches count mismatches, link drift, and missing freshness header', () => {
  const fixtures = buildDryRunFixtures();
  const jsonProbe = evaluateAiDigestJson(fixtures.aiDigestJson.body, {
    headers: fixtures.aiDigestJson.headers,
    latencyMs: 10,
  });
  assert.equal(jsonProbe.pass, true);

  // Drop one genuine deal row from Markdown
  const missingRowMd = fixtures.aiDigestMarkdown.body
    .split('\n')
    .filter((line) => !line.includes('Apple iPhone 16 256GB'))
    .join('\n');

  const mdProbe = evaluateAiDigestMarkdown(missingRowMd, {
    headers: {
      'content-type': 'text/markdown; charset=utf-8',
    },
    jsonProbeDetails: jsonProbe.details,
    latencyMs: 10,
  });
  assert.equal(mdProbe.pass, false);
  assert.equal(mdProbe.checks.find((c) => c.id === 'freshness_header_present').pass, false);
  assert.equal(mdProbe.checks.find((c) => c.id === 'json_markdown_parity').pass, false);
  assert.equal(mdProbe.details.parity.countsMatch, false);
  assert.equal(mdProbe.details.parity.linksMatch, false);
  assert.equal(mdProbe.details.parity.freshnessMatch, false);

  // Verify empty-section placeholder bullets parse as 0 items
  const emptyMd = [
    '# Rate AI Deal Digest',
    '- Canonical URL: https://rate.vn/deals',
    '- Rating scale: all ratings use a 5-star scale.',
    '## Verified Genuine Deals',
    '- No verified genuine deals match this filter.',
    '## Fake-Sale Traps',
    '- No fake-sale traps detected for this filter.',
    '## Cross-Platform Price Spreads',
    '- No cross-platform price spread leaders for this filter.',
    '## Category Counts',
    '- No categories in this digest.',
  ].join('\n');
  const parsedEmpty = parseAiDigestMarkdown(emptyMd);
  assert.deepEqual(parsedEmpty.sections, {
    genuineDeals: 0,
    fakeSaleTraps: 0,
    priceSpreadLeaders: 0,
    categoryCounts: 0,
  });
});

test('buy-or-wait schema validation and latency threshold checks catch invalid payloads', () => {
  const fixtures = buildDryRunFixtures();
  const bad = JSON.parse(fixtures.buyOrWait.body);
  bad.data.verdict = 'maybe_later';
  bad.data.confidence = 140;
  bad.data.canonicalUrl = 'https://evil.example/smartphones/apple-iphone-16-pro-max-256gb';

  const res = evaluateBuyOrWait(bad, {
    headers: fixtures.buyOrWait.headers,
    latencyMs: 3_200,
    maxLatencyMs: 2_500,
  });
  assert.equal(res.pass, false);
  assert.equal(res.checks.find((c) => c.id === 'verdict_confidence_schema').pass, false);
  assert.equal(res.checks.find((c) => c.id === 'canonical_rate_url').pass, false);
  assert.equal(res.checks.find((c) => c.id === 'latency_within_threshold').pass, false);
});

test('dark-theme Vietnamese HTML report enforces colors, escaping, zero dashes, and zero 10-point ratio', async () => {
  const report = await runAgentContractProbe({ dryRun: true });
  // Inject hostile XSS, Unicode dashes, and 10-point ratio strings into report fields.
  const hostileReport = structuredClone(report);
  hostileReport.baseUrl = 'javascript:alert(1)';
  hostileReport.summary.allPassed = false;
  hostileReport.violations = [
    {
      probeId: 'mcp_tools_list',
      probeLabel: 'MCP <script>alert(1)</script>',
      rule: 'hygiene_test',
      message: `Bad ${EM_DASH} dash ${EN_DASH} and &mdash; plus ${TEN_POINT_RATIO} and " onclick="evil()`,
      sample: '<img src=x onerror=alert(1)>',
    },
  ];

  const html = renderAgentContractReportHtml(hostileReport);
  assert.match(html, /<meta name="color-scheme" content="dark">/);
  assert.match(html, /#0f1113/i);
  assert.match(html, /#FF2E29/i);
  assert.match(html, /Báo cáo kiểm tra hợp đồng AI Agent/);
  assert.match(html, /Độ trễ/);
  assert.match(html, /Đồng bộ/);

  // XSS escaping guarantees
  assert.equal(html.includes('<script>alert(1)</script>'), false);
  assert.equal(html.includes('<img src=x onerror=alert(1)>'), false);
  assert.equal(html.includes('href="javascript:alert(1)"'), false);
  assert.equal(html.includes('&lt;script&gt;alert(1)&lt;/script&gt;'), true);

  // Hygiene guarantees
  assert.equal(UNICODE_DASH_RE.test(html), false);
  assert.equal(HTML_DASH_ENTITY_RE.test(html), false);
  assert.equal(html.includes(TEN_POINT_RATIO), false);
});

test('prompts/list and prompts/get catch missing advise-buy-or-wait and missing slug/locale', () => {
  const fixtures = buildDryRunFixtures();
  const parsed = JSON.parse(fixtures.mcpPromptsList.body);
  parsed.result.prompts = parsed.result.prompts.filter((p) => p.name !== 'advise-buy-or-wait');

  const listRes = evaluateMcpPromptsList(parsed, { latencyMs: 10 });
  assert.equal(listRes.pass, false);
  assert.equal(listRes.checks.find((c) => c.id === 'prompt_count_exact').pass, false);
  assert.equal(listRes.checks.find((c) => c.id === 'required_prompts_present').pass, false);
  assert.equal(listRes.checks.find((c) => c.id === 'advise_prompt_schema_valid').pass, false);

  const badGet = JSON.parse(fixtures.mcpPromptsGet.body);
  badGet.result.messages[0].content.text = 'Generic prompt without slug or tool.';
  const getRes = evaluateMcpPromptsGet(badGet, {
    expectedSlug: 'apple-iphone-16-pro-max-256gb',
    expectedLocale: 'en',
    latencyMs: 10,
  });
  assert.equal(getRes.pass, false);
  assert.equal(getRes.checks.find((c) => c.id === 'prompt_payload_valid').pass, false);
});

test('hasCanonicalRateOriginUrl rejects spoofed URLs and enforces canonical origin in prompts/get and resources/read', () => {
  assert.equal(hasCanonicalRateOriginUrl('Visit https://rate.vn'), true);
  assert.equal(hasCanonicalRateOriginUrl('See https://rate.vn.'), true);
  assert.equal(hasCanonicalRateOriginUrl('Product: https://rate.vn/smartphones/foo'), true);
  assert.equal(hasCanonicalRateOriginUrl('Deal: [Rate](https://rate.vn/deals)'), true);
  assert.equal(hasCanonicalRateOriginUrl('Spoof https://evil.example/?u=https://rate.vn'), false);
  assert.equal(hasCanonicalRateOriginUrl('Spoof https://rate.vn.evil.example/foo'), false);
  assert.equal(hasCanonicalRateOriginUrl('Spoof https://rate.vn@evil.example/foo'), false);
  assert.equal(hasCanonicalRateOriginUrl('Spoof https://rate.vn*@evil.example/'), false);
  assert.equal(hasCanonicalRateOriginUrl('Spoof https://a*b@rate.vn/'), false);
  assert.equal(hasCanonicalRateOriginUrl('Spoof https://rate.vn|@evil.example/'), false);
  assert.equal(hasCanonicalRateOriginUrl('Spoof https://a|b@rate.vn/'), false);
  assert.equal(hasCanonicalRateOriginUrl('Bold **https://rate.vn/deals**'), true);
  assert.equal(hasCanonicalRateOriginUrl('Table |https://rate.vn/deals|'), true);
  assert.equal(hasCanonicalRateOriginUrl('|https://rate.vn|Home|'), true);
  assert.equal(hasCanonicalRateOriginUrl('|https://rate.vn|@evil.example/|next|'), false);
  assert.equal(hasCanonicalRateOriginUrl('|https://a|b@rate.vn/|next|'), false);
  assert.equal(hasCanonicalRateOriginUrl('col1 | https://rate.vn/foo|col3'), true);
  assert.equal(hasCanonicalRateOriginUrl('col1 | https://rate.vn|@evil.example/|col3'), false);
  assert.equal(hasCanonicalRateOriginUrl('col1 | https://a|b@rate.vn/|col3'), false);
  assert.equal(hasCanonicalRateOriginUrl('> | col1 | https://rate.vn/foo|col3 |'), true);
  assert.equal(hasCanonicalRateOriginUrl('> | col1 | https://rate.vn|@evil.example/|col3 |'), false);
  assert.equal(hasCanonicalRateOriginUrl('> | col1 | https://a|b@rate.vn/|col3 |'), false);
  assert.equal(hasCanonicalRateOriginUrl('> col1 | https://rate.vn/foo|col3'), true);
  assert.equal(hasCanonicalRateOriginUrl('>> | https://rate.vn/foo|col3 |'), true);
  assert.equal(hasCanonicalRateOriginUrl('Spoof https://rate.vn|evil.example/'), false);
  assert.equal(hasCanonicalRateOriginUrl('Compare https://a|b@rate.vn/ with https://rate.vn|evil.example/'), false);
  assert.equal(hasCanonicalRateOriginUrl('foo \\| https://rate.vn|evil.example/'), false);
  assert.equal(hasCanonicalRateOriginUrl('foo \\\\| https://rate.vn/foo|col3'), true);
  assert.equal(hasCanonicalRateOriginUrl('https://rate.vn|http://rate.vn/x'), true);
  assert.equal(hasCanonicalRateOriginUrl('https://rate.vn/foo|http://rate.vn/x'), true);
  assert.equal(hasCanonicalRateOriginUrl('https://rate.vn|http://evil.example@rate.vn/'), true);
  assert.equal(hasCanonicalRateOriginUrl('https://rate.vn|evil.example/\n---|---'), false);
  assert.equal(hasCanonicalRateOriginUrl('Spoof https://evil.example/?u=x|https://rate.vn'), false);
  assert.equal(hasCanonicalRateOriginUrl('Spoof https://evil.example/#u=x|https://rate.vn'), false);
  assert.equal(hasCanonicalRateOriginUrl(`${'> '.repeat(60)}x\nhttps://rate.vn/deals\n${'> '.repeat(60)}x`), true);
  assert.equal(hasCanonicalRateOriginUrl('Prefixed foohttps://rate.vn'), false);
  assert.equal(hasCanonicalRateOriginUrl('Prefixed evil:https://rate.vn'), false);
  assert.equal(hasCanonicalRateOriginUrl('Insecure http://rate.vn/deals'), false);
  assert.equal(hasCanonicalRateOriginUrl(''), false);

  const fixtures = buildDryRunFixtures();
  const basePrompt = JSON.parse(fixtures.mcpPromptsGet.body);
  const promptPrefix = [
    'Call `advise_buy_or_wait` with `slug: "apple-iphone-16-pro-max-256gb"` and `locale: "en"`.',
    'Cite canonical Rate URLs on the 5-star scale:',
  ].join('\n');

  for (const goodRef of [
    'https://rate.vn',
    'https://rate.vn/smartphones/foo',
    '[Rate](https://rate.vn/deals)',
  ]) {
    const promptOk = structuredClone(basePrompt);
    promptOk.result.messages[0].content.text = `${promptPrefix}\n${goodRef}`;
    const res = evaluateMcpPromptsGet(promptOk, {
      expectedSlug: 'apple-iphone-16-pro-max-256gb',
      expectedLocale: 'en',
      latencyMs: 10,
    });
    assert.equal(
      res.checks.find((c) => c.id === 'prompt_payload_valid').pass,
      true,
      `expected prompt_payload_valid=true for ${goodRef}`
    );
  }

  for (const badRef of [
    'https://evil.example/?u=https://rate.vn',
    'https://rate.vn.evil.example/foo',
  ]) {
    const promptBad = structuredClone(basePrompt);
    promptBad.result.messages[0].content.text = `${promptPrefix}\n${badRef}`;
    const res = evaluateMcpPromptsGet(promptBad, {
      expectedSlug: 'apple-iphone-16-pro-max-256gb',
      expectedLocale: 'en',
      latencyMs: 10,
    });
    assert.equal(
      res.checks.find((c) => c.id === 'prompt_payload_valid').pass,
      false,
      `expected prompt_payload_valid=false for ${badRef}`
    );
  }

  const baseLlms = JSON.parse(fixtures.mcpResourceReadLlmsTxt.body);
  for (const goodRef of [
    'https://rate.vn',
    'https://rate.vn/smartphones/foo',
    '[Rate](https://rate.vn/deals)',
  ]) {
    const llmsOk = structuredClone(baseLlms);
    llmsOk.result.contents[0].text = `# Rate\n- Rating scale: 5-star\n- ${goodRef}\n`;
    const res = evaluateMcpResourceRead(llmsOk, {
      uri: 'rate://llms.txt',
      latencyMs: 10,
    });
    assert.equal(
      res.checks.find((c) => c.id === 'resource_content_valid').pass,
      true,
      `expected resource_content_valid=true for ${goodRef}`
    );
  }

  for (const badRef of [
    'https://evil.example/?u=https://rate.vn',
    'https://rate.vn.evil.example/foo',
  ]) {
    const llmsBad = structuredClone(baseLlms);
    llmsBad.result.contents[0].text = `# Rate\n- Rating scale: 5-star\n- ${badRef}\n`;
    const res = evaluateMcpResourceRead(llmsBad, {
      uri: 'rate://llms.txt',
      latencyMs: 10,
    });
    assert.equal(
      res.checks.find((c) => c.id === 'resource_content_valid').pass,
      false,
      `expected resource_content_valid=false for ${badRef}`
    );
  }
});

test('resources/read catches 10-point ratio and em-dash in rate://digest/deals and rate://llms.txt', () => {
  const fixtures = buildDryRunFixtures();
  const badDigest = JSON.parse(fixtures.mcpResourceReadDigestDeals.body);
  badDigest.result.contents[0].text += `\nNote: ${TEN_POINT_RATIO} ${EM_DASH} forbidden.\n`;

  const digestRes = evaluateMcpResourceRead(badDigest, {
    uri: 'rate://digest/deals',
    latencyMs: 10,
  });
  assert.equal(digestRes.pass, false);
  assert.equal(digestRes.checks.find((c) => c.id === 'hygiene_5star_only').pass, false);
  assert.equal(digestRes.checks.find((c) => c.id === 'hygiene_ascii_hyphens').pass, false);

  const badLlms = JSON.parse(fixtures.mcpResourceReadLlmsTxt.body);
  badLlms.result.contents[0].text += `\nBad link [evil](https://evil.example/x) ${EN_DASH}\n`;
  const llmsRes = evaluateMcpResourceRead(badLlms, {
    uri: 'rate://llms.txt',
    latencyMs: 10,
  });
  assert.equal(llmsRes.pass, false);
  assert.equal(llmsRes.checks.find((c) => c.id === 'canonical_rate_urls').pass, false);
  assert.equal(llmsRes.checks.find((c) => c.id === 'hygiene_ascii_hyphens').pass, false);

  const otherGithubLlms = JSON.parse(fixtures.mcpResourceReadLlmsTxt.body);
  otherGithubLlms.result.contents[0].text += '\nBad repo [other](https://github.com/DOS/Other)\n';
  const otherGithubRes = evaluateMcpResourceRead(otherGithubLlms, {
    uri: 'rate://llms.txt',
    latencyMs: 10,
  });
  assert.equal(otherGithubRes.pass, false);
  assert.equal(otherGithubRes.checks.find((c) => c.id === 'canonical_rate_urls').pass, false);

  const missingDigestList = JSON.parse(fixtures.mcpResourcesList.body);
  missingDigestList.result.resources = missingDigestList.result.resources.filter(
    (r) => r.uri !== 'rate://digest/deals'
  );
  const resList = evaluateMcpResourcesList(missingDigestList, { latencyMs: 10 });
  assert.equal(resList.pass, false);
  assert.equal(resList.checks.find((c) => c.id === 'required_resources_present').pass, false);
});

test('resources/templates/list accepts 7 or 9 templates and fails when baseline template is missing', () => {
  const baseline7 = {
    jsonrpc: '2.0',
    id: 'baseline-7-templates',
    result: {
      resourceTemplates: BASELINE_MCP_RESOURCE_TEMPLATES.map((uriTemplate, idx) => ({
        uriTemplate,
        name: `baseline-template-${idx + 1}`,
        title: `Rate Baseline Template ${idx + 1}`,
        description: `Read-only Markdown resource template ${uriTemplate} on the 5-star scale.`,
        mimeType: 'text/markdown',
      })),
    },
  };
  const ok7 = evaluateMcpResourceTemplatesList(baseline7, { latencyMs: 10 });
  assert.equal(ok7.pass, true);
  assert.equal(ok7.details.templateCount, 7);

  const fixtures = buildDryRunFixtures();
  const ok9 = evaluateMcpResourceTemplatesList(fixtures.mcpResourceTemplatesList.body, {
    latencyMs: 10,
  });
  assert.equal(ok9.pass, true);
  assert.equal(ok9.details.templateCount, 9);

  const missingOne = {
    ...baseline7,
    result: {
      resourceTemplates: baseline7.result.resourceTemplates.slice(1),
    },
  };
  const badRes = evaluateMcpResourceTemplatesList(missingOne, { latencyMs: 10 });
  assert.equal(badRes.pass, false);
  assert.equal(badRes.checks.find((c) => c.id === 'template_count_min').pass, false);
  assert.equal(badRes.checks.find((c) => c.id === 'baseline_templates_present').pass, false);
});

test('category-filtered ai-digest detects cross-category leakage in JSON and Markdown', () => {
  const fixtures = buildDryRunFixtures({ filteredCategory: 'smartphones' });
  const leakedJson = JSON.parse(fixtures.aiDigestCategoryJson.body);
  leakedJson.data.genuineDeals[0].categorySlug = 'laptops';
  leakedJson.data.genuineDeals[0].canonicalUrl = 'https://rate.vn/laptops/macbook-air-m4';
  const jsonRes = evaluateAiDigestJson(leakedJson, {
    probeId: 'ai_digest_category_json',
    headers: fixtures.aiDigestCategoryJson.headers,
    expectedCategory: 'smartphones',
    latencyMs: 10,
  });
  assert.equal(jsonRes.pass, false);
  assert.equal(jsonRes.checks.find((c) => c.id === 'no_cross_category_leakage').pass, false);

  const leakedMd = fixtures.aiDigestCategoryMarkdown.body.replace(
    'https://rate.vn/smartphones/apple-iphone-16-pro-max-256gb',
    'https://rate.vn/laptops/macbook-air-m4'
  );
  const mdRes = evaluateAiDigestMarkdown(leakedMd, {
    probeId: 'ai_digest_category_markdown',
    headers: fixtures.aiDigestCategoryMarkdown.headers,
    expectedCategory: 'smartphones',
    latencyMs: 10,
  });
  assert.equal(mdRes.pass, false);
  assert.equal(mdRes.checks.find((c) => c.id === 'no_cross_category_leakage').pass, false);
});

test('dry-run passes for non-smartphone category and empty Markdown body does not crash category evaluator', async () => {
  const laptopsReport = await runAgentContractProbe({
    dryRun: true,
    category: 'laptops',
    filteredCategory: 'laptops',
    locale: 'en',
  });
  assert.equal(laptopsReport.summary.allPassed, true);
  assert.equal(laptopsReport.summary.noCrossCategoryLeakage, true);

  const emptyParsed = parseAiDigestMarkdown('');
  assert.equal(emptyParsed.category, null);
  assert.deepEqual(emptyParsed.categoryCountSlugs, []);

  const emptyMdRes = evaluateAiDigestMarkdown('', {
    probeId: 'ai_digest_category_markdown',
    httpStatus: 200,
    headers: { 'content-type': 'text/markdown; charset=utf-8' },
    expectedCategory: 'smartphones',
    latencyMs: 10,
  });
  assert.equal(emptyMdRes.pass, false);
  assert.equal(emptyMdRes.checks.find((c) => c.id === 'http_200').pass, true);
  assert.equal(emptyMdRes.checks.find((c) => c.id === 'markdown_structure_valid').pass, false);

  const fixtures = buildDryRunFixtures({ filteredCategory: 'smartphones' });
  const missingCatLineMd = fixtures.aiDigestCategoryMarkdown.body
    .split('\n')
    .filter((line) => !/^-\s+Category:/i.test(line))
    .join('\n');
  const missingCatRes = evaluateAiDigestMarkdown(missingCatLineMd, {
    probeId: 'ai_digest_category_markdown',
    headers: fixtures.aiDigestCategoryMarkdown.headers,
    expectedCategory: 'smartphones',
    latencyMs: 10,
  });
  assert.equal(missingCatRes.pass, false);
  assert.equal(missingCatRes.checks.find((c) => c.id === 'no_cross_category_leakage').pass, false);

  await assert.rejects(
    () => runAgentContractProbe({ dryRun: true, filteredCategory: 'all' }),
    /filteredCategory/
  );
});

test('agent-card.json catches missing advise-buy-or-wait skill and server-card.json catches MCP drift', () => {
  const fixtures = buildDryRunFixtures();
  const badAgent = JSON.parse(fixtures.wellKnownAgentCard.body);
  badAgent.skills = badAgent.skills.filter((s) => s.id !== 'advise-buy-or-wait');
  const agentRes = evaluateWellKnownAgentCard(badAgent, {
    headers: fixtures.wellKnownAgentCard.headers,
    latencyMs: 10,
  });
  assert.equal(agentRes.pass, false);
  assert.equal(agentRes.checks.find((c) => c.id === 'required_skills_present').pass, false);

  const badServer = JSON.parse(fixtures.wellKnownMcpServerCard.body);
  badServer.readOnly = false;
  badServer.prompts = badServer.prompts.filter((p) => p.name !== 'advise-buy-or-wait');
  const mcpTools = evaluateMcpToolsList(fixtures.mcpToolsList.body, { latencyMs: 5 }).details;
  const mcpResources = evaluateMcpResourcesList(fixtures.mcpResourcesList.body, { latencyMs: 5 }).details;
  const mcpPrompts = evaluateMcpPromptsList(fixtures.mcpPromptsList.body, { latencyMs: 5 }).details;

  const serverRes = evaluateWellKnownMcpServerCard(badServer, {
    headers: fixtures.wellKnownMcpServerCard.headers,
    mcpToolsDetails: mcpTools,
    mcpResourcesDetails: mcpResources,
    mcpPromptsDetails: mcpPrompts,
    latencyMs: 10,
  });
  assert.equal(serverRes.pass, false);
  assert.equal(serverRes.checks.find((c) => c.id === 'readonly_flags').pass, false);
  assert.equal(serverRes.checks.find((c) => c.id === 'inventory_counts_exact').pass, false);
  assert.equal(serverRes.checks.find((c) => c.id === 'live_mcp_parity').pass, false);
});

test('dark-theme Vietnamese HTML report renders Wave 195 sections for passing and failing runs', async () => {
  const passReport = await runAgentContractProbe({ dryRun: true });
  const passHtml = renderAgentContractReportHtml(passReport);
  assert.match(passHtml, /WAVE 195 QA CONTRACT PROBE/);
  assert.match(passHtml, /Tổng quan 19 bề mặt kiểm tra/);
  assert.match(passHtml, /AI Digest lọc danh mục \(smartphones\)/);
  assert.match(passHtml, /MCP Prompts, Resources, Templates và \.well-known Parity/);
  assert.equal(UNICODE_DASH_RE.test(passHtml), false);
  assert.equal(HTML_DASH_ENTITY_RE.test(passHtml), false);
  assert.equal(passHtml.includes(TEN_POINT_RATIO), false);
});

test('CLI smoke test runs --dry-run, renders dark HTML, and rejects unsafe --base-url', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rate-5996-'));
  try {
    const jsonOut = path.join(tmpDir, 'probe.json');
    const htmlOut = path.join(tmpDir, 'report.html');

    execFileSync(process.execPath, [PROBE_CLI, '--dry-run', '--out', jsonOut], {
      encoding: 'utf8',
    });
    const probeJson = JSON.parse(fs.readFileSync(jsonOut, 'utf8'));
    assert.equal(probeJson.summary.allPassed, true);

    execFileSync(process.execPath, [REPORT_CLI, '--in', jsonOut, '--out', htmlOut], {
      encoding: 'utf8',
    });
    const html = fs.readFileSync(htmlOut, 'utf8');
    assert.match(html, /<meta name="color-scheme" content="dark">/);
    assert.equal(UNICODE_DASH_RE.test(html), false);

    assert.throws(() => {
      execFileSync(process.execPath, [PROBE_CLI, '--base-url', 'https://evil.example'], {
        encoding: 'utf8',
        stdio: 'pipe',
      });
    });

    assert.throws(() => {
      execFileSync(process.execPath, [PROBE_CLI, '--dry-run', '--max-retries', '-1'], {
        encoding: 'utf8',
        stdio: 'pipe',
      });
    });
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('parseAiDigestMarkdown and evaluators reject duplicate or missing section headers', () => {
  const fixtures = buildDryRunFixtures({ locale: 'en' });

  // Duplicate section header replacing a missing one (total still equals 4)
  const dupReplacingMissingMd = fixtures.aiDigestMarkdown.body.replace(
    '## Fake-Sale Traps',
    '## Verified Genuine Deals'
  );
  const parsedDupReplace = parseAiDigestMarkdown(dupReplacingMissingMd);
  assert.equal(parsedDupReplace.sectionHeadersFound, 4);
  assert.equal(parsedDupReplace.sectionHeaderCounts.genuineDeals, 2);
  assert.equal(parsedDupReplace.sectionHeaderCounts.fakeSaleTraps, 0);

  const mdDupReplaceRes = evaluateAiDigestMarkdown(dupReplacingMissingMd, {
    headers: fixtures.aiDigestMarkdown.headers,
    expectedCategory: 'all',
    latencyMs: 10,
  });
  assert.equal(mdDupReplaceRes.pass, false);
  assert.equal(mdDupReplaceRes.checks.find((c) => c.id === 'markdown_structure_valid').pass, false);
  assert.match(
    mdDupReplaceRes.checks.find((c) => c.id === 'markdown_structure_valid').message,
    /genuineDeals=2/
  );
  assert.match(
    mdDupReplaceRes.checks.find((c) => c.id === 'markdown_structure_valid').message,
    /fakeSaleTraps=0/
  );

  // Extra duplicated section (total equals 5)
  const extraDupMd = `${fixtures.aiDigestMarkdown.body}\n## Category Counts\n- smartphones: 1\n`;
  const parsedExtraDup = parseAiDigestMarkdown(extraDupMd);
  assert.equal(parsedExtraDup.sectionHeaderCounts.categoryCounts, 2);
  const mdExtraDupRes = evaluateAiDigestMarkdown(extraDupMd, {
    headers: fixtures.aiDigestMarkdown.headers,
    expectedCategory: 'all',
    latencyMs: 10,
  });
  assert.equal(mdExtraDupRes.pass, false);
  assert.equal(mdExtraDupRes.checks.find((c) => c.id === 'markdown_structure_valid').pass, false);

  // Missing section in rate://digest/deals MCP resource
  const badResource = JSON.parse(fixtures.mcpResourceReadDigestDeals.body);
  badResource.result.contents[0].text = dupReplacingMissingMd;
  const resourceRes = evaluateMcpResourceRead(badResource, {
    uri: 'rate://digest/deals',
    latencyMs: 10,
  });
  assert.equal(resourceRes.pass, false);
  assert.equal(resourceRes.checks.find((c) => c.id === 'resource_content_valid').pass, false);
});

test('evaluateAiDigestJson and evaluateAiDigestMarkdown enforce exact canonicalUrl for all and filtered categories', () => {
  assert.equal(expectedAiDigestCanonicalUrl('all'), 'https://rate.vn/deals');
  assert.equal(
    expectedAiDigestCanonicalUrl('smartphones'),
    'https://rate.vn/deals?cat=smartphones'
  );
  assert.equal(
    expectedAiDigestCanonicalUrl('air purifiers'),
    'https://rate.vn/deals?cat=air%20purifiers'
  );

  const fixtures = buildDryRunFixtures({ filteredCategory: 'smartphones' });

  // category=all with filtered canonical URL must fail
  const allWithCatJson = JSON.parse(fixtures.aiDigestJson.body);
  allWithCatJson.data.canonicalUrl = 'https://rate.vn/deals?cat=smartphones';
  const allJsonRes = evaluateAiDigestJson(allWithCatJson, {
    headers: fixtures.aiDigestJson.headers,
    expectedCategory: 'all',
    latencyMs: 10,
  });
  assert.equal(allJsonRes.pass, false);
  assert.equal(allJsonRes.checks.find((c) => c.id === 'canonical_rate_urls').pass, false);

  // category=smartphones with unfiltered canonical URL or wrong category must fail
  for (const badUrl of [
    'https://rate.vn/deals',
    'https://rate.vn/deals?cat=laptops',
    'https://rate.vn/deals?cat=smartphones&limit=5',
  ]) {
    const filteredJson = JSON.parse(fixtures.aiDigestCategoryJson.body);
    filteredJson.data.canonicalUrl = badUrl;
    const jsonRes = evaluateAiDigestJson(filteredJson, {
      headers: fixtures.aiDigestCategoryJson.headers,
      expectedCategory: 'smartphones',
      latencyMs: 10,
    });
    assert.equal(jsonRes.pass, false, `expected JSON fail for ${badUrl}`);
    assert.equal(
      jsonRes.checks.find((c) => c.id === 'canonical_rate_urls').pass,
      false,
      `expected JSON canonical_rate_urls fail for ${badUrl}`
    );

    const filteredMd = fixtures.aiDigestCategoryMarkdown.body.replace(
      'https://rate.vn/deals?cat=smartphones',
      badUrl
    );
    const mdRes = evaluateAiDigestMarkdown(filteredMd, {
      headers: fixtures.aiDigestCategoryMarkdown.headers,
      expectedCategory: 'smartphones',
      latencyMs: 10,
    });
    assert.equal(mdRes.pass, false, `expected MD fail for ${badUrl}`);
    assert.equal(
      mdRes.checks.find((c) => c.id === 'canonical_rate_urls').pass,
      false,
      `expected MD canonical_rate_urls fail for ${badUrl}`
    );
  }

  // rate://digest/deals MCP resource must use unfiltered https://rate.vn/deals
  const badResource = JSON.parse(fixtures.mcpResourceReadDigestDeals.body);
  badResource.result.contents[0].text = badResource.result.contents[0].text.replace(
    'https://rate.vn/deals',
    'https://rate.vn/deals?cat=smartphones'
  );
  const resourceRes = evaluateMcpResourceRead(badResource, {
    uri: 'rate://digest/deals',
    latencyMs: 10,
  });
  assert.equal(resourceRes.pass, false);
  assert.equal(resourceRes.checks.find((c) => c.id === 'canonical_rate_urls').pass, false);
});

test('evaluateMcpCompletionComplete passes valid 19 Deal Radar categories and fails on invalid responses', () => {
  const fixtures = buildDryRunFixtures();
  const okRes = evaluateMcpCompletionComplete(fixtures.mcpCompletionComplete.body, {
    headers: fixtures.mcpCompletionComplete.headers,
    expectedId: 'dry-run-completion-complete',
    latencyMs: 10,
  });
  assert.equal(okRes.pass, true);
  assert.equal(okRes.details.valueCount, EXPECTED_DIGEST_COMPLETION_CATEGORY_COUNT);
  assert.equal(okRes.details.total, EXPECTED_DIGEST_COMPLETION_CATEGORY_COUNT);
  assert.equal(okRes.details.hasMore, false);

  // Missing or mismatched JSON-RPC id fails jsonrpc_valid
  const missingIdPayload = JSON.parse(fixtures.mcpCompletionComplete.body);
  delete missingIdPayload.id;
  const missingIdRes = evaluateMcpCompletionComplete(missingIdPayload, {
    expectedId: 'dry-run-completion-complete',
    latencyMs: 10,
  });
  assert.equal(missingIdRes.pass, false);
  assert.equal(missingIdRes.checks.find((c) => c.id === 'jsonrpc_valid').pass, false);

  const missingIdUnscopedRes = evaluateMcpCompletionComplete(missingIdPayload, {
    latencyMs: 10,
  });
  assert.equal(missingIdUnscopedRes.pass, false);
  assert.equal(missingIdUnscopedRes.checks.find((c) => c.id === 'jsonrpc_valid').pass, false);

  const wrongIdRes = evaluateMcpCompletionComplete(fixtures.mcpCompletionComplete.body, {
    expectedId: 'probe-completion-complete-1',
    latencyMs: 10,
  });
  assert.equal(wrongIdRes.pass, false);
  assert.equal(wrongIdRes.checks.find((c) => c.id === 'jsonrpc_valid').pass, false);

  // Prefix query subset passes only when it matches exact expected subset and hasMore=false
  const prefixRes = evaluateMcpCompletionComplete(
    {
      jsonrpc: '2.0',
      id: 'c-prefix',
      result: {
        completion: {
          values: ['smartphones', 'smartwatches'],
          total: 2,
          hasMore: false,
        },
      },
    },
    { expectedId: 'c-prefix', argumentValue: 'smart', latencyMs: 10 }
  );
  assert.equal(prefixRes.pass, true);

  // Empty array fails when prefix matches required categories
  const emptyPrefixRes = evaluateMcpCompletionComplete(
    {
      jsonrpc: '2.0',
      id: 'c-empty-prefix',
      result: {
        completion: {
          values: [],
          total: 0,
          hasMore: false,
        },
      },
    },
    { expectedId: 'c-empty-prefix', argumentValue: 'smart', latencyMs: 10 }
  );
  assert.equal(emptyPrefixRes.pass, false);
  assert.equal(emptyPrefixRes.checks.find((c) => c.id === 'completion_values_valid').pass, false);
  assert.deepEqual(emptyPrefixRes.details.missingCategories, ['smartphones', 'smartwatches']);

  // Partial subset fails when a valid matching category is omitted
  const partialPrefixRes = evaluateMcpCompletionComplete(
    {
      jsonrpc: '2.0',
      id: 'c-partial-prefix',
      result: {
        completion: {
          values: ['smartphones'],
          total: 1,
          hasMore: false,
        },
      },
    },
    { expectedId: 'c-partial-prefix', argumentValue: 'smart', latencyMs: 10 }
  );
  assert.equal(partialPrefixRes.pass, false);
  assert.equal(partialPrefixRes.checks.find((c) => c.id === 'completion_values_valid').pass, false);
  assert.deepEqual(partialPrefixRes.details.missingCategories, ['smartwatches']);

  // Extra nonexistent category matching prefix fails
  const bogusPrefixRes = evaluateMcpCompletionComplete(
    {
      jsonrpc: '2.0',
      id: 'c-bogus-prefix',
      result: {
        completion: {
          values: ['smartphones', 'smartwatches', 'smartbogus'],
          total: 3,
          hasMore: false,
        },
      },
    },
    { expectedId: 'c-bogus-prefix', argumentValue: 'smart', latencyMs: 10 }
  );
  assert.equal(bogusPrefixRes.pass, false);
  assert.equal(bogusPrefixRes.checks.find((c) => c.id === 'completion_values_valid').pass, false);
  assert.deepEqual(bogusPrefixRes.details.unexpectedCategories, ['smartbogus']);

  // hasMore=true fails for nonempty prefix completion
  const prefixHasMoreRes = evaluateMcpCompletionComplete(
    {
      jsonrpc: '2.0',
      id: 'c-prefix-more',
      result: {
        completion: {
          values: ['smartphones', 'smartwatches'],
          total: 2,
          hasMore: true,
        },
      },
    },
    { expectedId: 'c-prefix-more', argumentValue: 'smart', latencyMs: 10 }
  );
  assert.equal(prefixHasMoreRes.pass, false);
  assert.equal(prefixHasMoreRes.checks.find((c) => c.id === 'completion_values_valid').pass, false);

  // Prefix mismatch fails
  const badPrefixRes = evaluateMcpCompletionComplete(
    {
      jsonrpc: '2.0',
      id: 'c-bad-prefix',
      result: {
        completion: {
          values: ['laptops'],
          total: 1,
          hasMore: false,
        },
      },
    },
    { expectedId: 'c-bad-prefix', argumentValue: 'smart', latencyMs: 10 }
  );
  assert.equal(badPrefixRes.pass, false);
  assert.equal(badPrefixRes.checks.find((c) => c.id === 'completion_values_valid').pass, false);

  // Missing category / wrong count fails
  const missingCat = JSON.parse(fixtures.mcpCompletionComplete.body);
  missingCat.result.completion.values = missingCat.result.completion.values.slice(1);
  missingCat.result.completion.total = 18;
  const missingRes = evaluateMcpCompletionComplete(missingCat, { latencyMs: 10 });
  assert.equal(missingRes.pass, false);
  assert.equal(missingRes.checks.find((c) => c.id === 'completion_values_valid').pass, false);
  assert.ok(missingRes.details.missingCategories.includes('smartphones'));

  // Forbidden non-retail category or 'all' fails
  const forbiddenCat = JSON.parse(fixtures.mcpCompletionComplete.body);
  forbiddenCat.result.completion.values[0] = 'restaurants';
  const forbiddenRes = evaluateMcpCompletionComplete(forbiddenCat, { latencyMs: 10 });
  assert.equal(forbiddenRes.pass, false);
  assert.equal(forbiddenRes.checks.find((c) => c.id === 'completion_values_valid').pass, false);
  assert.ok(forbiddenRes.details.forbiddenFound.includes('restaurants'));

  // Duplicate entries fail
  const dupCat = JSON.parse(fixtures.mcpCompletionComplete.body);
  dupCat.result.completion.values[1] = dupCat.result.completion.values[0];
  const dupRes = evaluateMcpCompletionComplete(dupCat, { latencyMs: 10 });
  assert.equal(dupRes.pass, false);
  assert.equal(dupRes.checks.find((c) => c.id === 'completion_values_valid').pass, false);

  // JSON-RPC error or hasMore=true fails for full listing
  const hasMorePayload = JSON.parse(fixtures.mcpCompletionComplete.body);
  hasMorePayload.result.completion.hasMore = true;
  const hasMoreRes = evaluateMcpCompletionComplete(hasMorePayload, { latencyMs: 10 });
  assert.equal(hasMoreRes.pass, false);
  assert.equal(hasMoreRes.checks.find((c) => c.id === 'completion_values_valid').pass, false);

  const rpcErrRes = evaluateMcpCompletionComplete(
    { jsonrpc: '2.0', id: 'c-err', error: { code: -32601, message: 'Method not found' } },
    { latencyMs: 10 }
  );
  assert.equal(rpcErrRes.pass, false);
  assert.equal(rpcErrRes.checks.find((c) => c.id === 'jsonrpc_valid').pass, false);

  // Envelope violations: total mismatch when hasMore=false and values.length > 100
  const badTotalPayload = JSON.parse(fixtures.mcpCompletionComplete.body);
  badTotalPayload.result.completion.total = 20;
  const badTotalRes = evaluateMcpCompletionComplete(badTotalPayload, { latencyMs: 10 });
  assert.equal(badTotalRes.pass, false);
  assert.equal(badTotalRes.checks.find((c) => c.id === 'jsonrpc_valid').pass, false);

  const oversizedValues = Array.from({ length: 101 }, (_, idx) => `cat-${idx}`);
  const oversizedRes = evaluateMcpCompletionComplete(
    {
      jsonrpc: '2.0',
      id: 'c-big',
      result: {
        completion: {
          values: oversizedValues,
          total: 101,
          hasMore: true,
        },
      },
    },
    { latencyMs: 10 }
  );
  assert.equal(oversizedRes.pass, false);
  assert.equal(oversizedRes.checks.find((c) => c.id === 'jsonrpc_valid').pass, false);

  // Hygiene checks trigger on 10-point ratio and em-dash
  const dirtyPayload = JSON.parse(fixtures.mcpCompletionComplete.body);
  dirtyPayload.note = `Score ${TEN_POINT_RATIO} ${EM_DASH} forbidden`;
  const dirtyRes = evaluateMcpCompletionComplete(dirtyPayload, { latencyMs: 10 });
  assert.equal(dirtyRes.pass, false);
  assert.equal(dirtyRes.checks.find((c) => c.id === 'hygiene_5star_only').pass, false);
  assert.equal(dirtyRes.checks.find((c) => c.id === 'hygiene_ascii_hyphens').pass, false);
});

test('evaluateMcpContextCompletion validates prompt locale context and multi-placeholder resource templates', () => {
  const fixtures = buildDryRunFixtures({ slug: DEFAULT_SLUG, filteredCategory: 'smartphones' });

  // Valid prompt goal completions for EN and VI
  const enOk = evaluateMcpContextCompletion(fixtures.mcpCompletionPromptGoalEn.body, {
    probeId: 'mcp_completion_prompt_goal_en',
    expectedId: 'dry-run-completion-prompt-goal-en',
    refType: 'ref/prompt',
    refLabel: COMPLETION_PROMPT_BUILD_PLAN,
    argumentName: 'goal',
    contextArguments: { locale: 'en' },
    valueKind: 'text',
    expectedLocale: 'en',
    latencyMs: 9,
  });
  assert.equal(enOk.pass, true);
  assert.equal(enOk.details.valueCount, 5);

  const viOk = evaluateMcpContextCompletion(fixtures.mcpCompletionPromptGoalVi.body, {
    probeId: 'mcp_completion_prompt_goal_vi',
    expectedId: 'dry-run-completion-prompt-goal-vi',
    refType: 'ref/prompt',
    refLabel: COMPLETION_PROMPT_BUILD_PLAN,
    argumentName: 'goal',
    contextArguments: { locale: 'vi' },
    valueKind: 'text',
    expectedLocale: 'vi',
    latencyMs: 9,
  });
  assert.equal(viOk.pass, true);
  assert.equal(viOk.details.valueCount, 5);

  // Wrong locale returned for context.arguments.locale fails
  const wrongLocaleRes = evaluateMcpContextCompletion(fixtures.mcpCompletionPromptGoalVi.body, {
    expectedId: 'dry-run-completion-prompt-goal-vi',
    refType: 'ref/prompt',
    refLabel: COMPLETION_PROMPT_BUILD_PLAN,
    argumentName: 'goal',
    contextArguments: { locale: 'en' },
    valueKind: 'text',
    expectedLocale: 'en',
    latencyMs: 9,
  });
  assert.equal(wrongLocaleRes.pass, false);
  assert.equal(wrongLocaleRes.checks.find((c) => c.id === 'completion_values_valid').pass, false);

  // Empty values, RPC error, mismatched id, and >100 values fail
  const emptyRes = evaluateMcpContextCompletion(
    {
      jsonrpc: '2.0',
      id: 'ctx-empty',
      result: { completion: { values: [], total: 0, hasMore: false } },
    },
    { expectedId: 'ctx-empty', refLabel: COMPLETION_PROMPT_BUILD_PLAN, valueKind: 'text', latencyMs: 5 }
  );
  assert.equal(emptyRes.pass, false);
  assert.equal(emptyRes.checks.find((c) => c.id === 'completion_values_valid').pass, false);

  const errRes = evaluateMcpContextCompletion(
    { jsonrpc: '2.0', id: 'ctx-err', error: { code: -32602, message: 'Invalid params' } },
    { expectedId: 'ctx-err', refLabel: COMPLETION_PROMPT_BUILD_PLAN, valueKind: 'text', latencyMs: 5 }
  );
  assert.equal(errRes.pass, false);
  assert.equal(errRes.checks.find((c) => c.id === 'jsonrpc_valid').pass, false);

  const wrongIdRes = evaluateMcpContextCompletion(fixtures.mcpCompletionPromptGoalEn.body, {
    expectedId: 'different-id',
    refLabel: COMPLETION_PROMPT_BUILD_PLAN,
    valueKind: 'text',
    expectedLocale: 'en',
    latencyMs: 5,
  });
  assert.equal(wrongIdRes.pass, false);
  assert.equal(wrongIdRes.checks.find((c) => c.id === 'jsonrpc_valid').pass, false);

  const over100Res = evaluateMcpContextCompletion(
    {
      jsonrpc: '2.0',
      id: 'ctx-101',
      result: {
        completion: {
          values: Array.from({ length: 101 }, (_, i) => `item-${i}`),
          total: 101,
          hasMore: true,
        },
      },
    },
    { expectedId: 'ctx-101', refLabel: COMPLETION_PRODUCT_URI_TEMPLATE, valueKind: 'slug', latencyMs: 5 }
  );
  assert.equal(over100Res.pass, false);
  assert.equal(over100Res.checks.find((c) => c.id === 'jsonrpc_valid').pass, false);

  // Multi-placeholder resource template: rate://product/{category}/{slug}
  const prodOk = evaluateMcpContextCompletion(
    fixtures.mcpCompletionResourceProductSlug.body,
    {
      expectedId: 'dry-run-completion-resource-product-slug',
      refType: 'ref/resource',
      refLabel: COMPLETION_PRODUCT_URI_TEMPLATE,
      argumentName: 'slug',
      contextArguments: { category: 'smartphones' },
      valueKind: 'slug',
      latencyMs: 9,
    }
  );
  assert.equal(prodOk.pass, true);

  // hasMore=true with bounded <= 100 values and omitted total is accepted for live catalog slices
  const prodHasMoreOk = evaluateMcpContextCompletion(
    {
      jsonrpc: '2.0',
      id: 'prod-more',
      result: {
        completion: {
          values: ['apple-iphone-16-pro-max-256gb', 'samsung-galaxy-s25-ultra-256gb'],
          hasMore: true,
        },
      },
    },
    {
      expectedId: 'prod-more',
      refType: 'ref/resource',
      refLabel: COMPLETION_PRODUCT_URI_TEMPLATE,
      argumentName: 'slug',
      valueKind: 'slug',
      latencyMs: 9,
    }
  );
  assert.equal(prodHasMoreOk.pass, true);

  // Multi-placeholder resource template: rate://versus/{slugA}-vs-{slugB}
  const versusOk = evaluateMcpContextCompletion(
    fixtures.mcpCompletionResourceVersusSlug.body,
    {
      expectedId: 'dry-run-completion-resource-versus-slug',
      refType: 'ref/resource',
      refLabel: COMPLETION_VERSUS_URI_TEMPLATE,
      argumentName: 'slugB',
      contextArguments: { slugA: DEFAULT_SLUG },
      valueKind: 'slug',
      excludeValues: [DEFAULT_SLUG],
      forbidSubstring: '-vs-',
      latencyMs: 9,
    }
  );
  assert.equal(versusOk.pass, true);

  // Versus completion echoing slugA or containing -vs- fails
  const versusEchoRes = evaluateMcpContextCompletion(
    {
      jsonrpc: '2.0',
      id: 'vs-echo',
      result: {
        completion: {
          values: [DEFAULT_SLUG, 'phone-a-vs-phone-b'],
          total: 2,
          hasMore: false,
        },
      },
    },
    {
      expectedId: 'vs-echo',
      refType: 'ref/resource',
      refLabel: COMPLETION_VERSUS_URI_TEMPLATE,
      argumentName: 'slugB',
      valueKind: 'slug',
      excludeValues: [DEFAULT_SLUG],
      forbidSubstring: '-vs-',
      latencyMs: 9,
    }
  );
  assert.equal(versusEchoRes.pass, false);
  assert.equal(versusEchoRes.checks.find((c) => c.id === 'completion_values_valid').pass, false);

  // Hygiene checks catch /10 ratings and Unicode em/en-dashes
  const dirtyCtx = JSON.parse(fixtures.mcpCompletionPromptGoalEn.body);
  dirtyCtx.result.completion.values[0] = `camera phone ${TEN_POINT_RATIO} ${EM_DASH} under 20M VND`;
  const dirtyCtxRes = evaluateMcpContextCompletion(dirtyCtx, {
    expectedId: 'dry-run-completion-prompt-goal-en',
    refType: 'ref/prompt',
    refLabel: COMPLETION_PROMPT_BUILD_PLAN,
    argumentName: 'goal',
    valueKind: 'text',
    expectedLocale: 'en',
    latencyMs: 9,
  });
  assert.equal(dirtyCtxRes.pass, false);
  assert.equal(dirtyCtxRes.checks.find((c) => c.id === 'hygiene_5star_only').pass, false);
  assert.equal(dirtyCtxRes.checks.find((c) => c.id === 'hygiene_ascii_hyphens').pass, false);
});

test('validateDataFreshnessHeader is enforced on ai-digest JSON/Markdown and buy-or-wait', () => {
  const fixtures = buildDryRunFixtures();
  const validTimestamps = ['2026-12-28T04:00:00.000Z', '2026-12-28T04:00:00Z'];
  const malformedValues = [
    'not-a-date',
    '2026-12-28',
    '2026-13-45T99:99:99Z',
    '1999-12-31T23:59:59Z',
    '2026-12-28T04:00:00.000Z\r\nX-Injected: yes',
    '2026-12-28T04:00:\t00.000Z',
    '2026\u201312\u201328T04:00:00.000Z',
  ];

  assert.equal(validateDataFreshnessHeader(undefined).valid, false);
  assert.equal(validateDataFreshnessHeader('   ').kind, 'missing');
  assert.equal(validateDataFreshnessHeader('unknown', { allowUnknown: true }).valid, true);
  assert.equal(validateDataFreshnessHeader('unknown', { allowUnknown: false }).valid, false);

  const evaluators = [
    {
      name: 'evaluateAiDigestJson',
      checkId: 'freshness_header_present',
      run: (headers, extra = {}) =>
        evaluateAiDigestJson(fixtures.aiDigestJson.body, {
          headers: { ...fixtures.aiDigestJson.headers, ...headers },
          latencyMs: 10,
          ...extra,
        }),
      omitFreshness: () => {
        const headers = { ...fixtures.aiDigestJson.headers };
        delete headers['x-rate-data-freshness'];
        return evaluateAiDigestJson(fixtures.aiDigestJson.body, { headers, latencyMs: 10 });
      },
    },
    {
      name: 'evaluateAiDigestMarkdown',
      checkId: 'freshness_header_present',
      run: (headers, extra = {}) =>
        evaluateAiDigestMarkdown(fixtures.aiDigestMarkdown.body, {
          headers: { ...fixtures.aiDigestMarkdown.headers, ...headers },
          latencyMs: 10,
          ...extra,
        }),
      omitFreshness: () => {
        const headers = { ...fixtures.aiDigestMarkdown.headers };
        delete headers['x-rate-data-freshness'];
        return evaluateAiDigestMarkdown(fixtures.aiDigestMarkdown.body, { headers, latencyMs: 10 });
      },
    },
    {
      name: 'evaluateBuyOrWait',
      checkId: 'freshness_header_valid',
      run: (headers, extra = {}) =>
        evaluateBuyOrWait(fixtures.buyOrWait.body, {
          headers: { ...fixtures.buyOrWait.headers, ...headers },
          latencyMs: 10,
          ...extra,
        }),
      omitFreshness: () => {
        const headers = { ...fixtures.buyOrWait.headers };
        delete headers['x-rate-data-freshness'];
        return evaluateBuyOrWait(fixtures.buyOrWait.body, { headers, latencyMs: 10 });
      },
    },
  ];

  for (const ev of evaluators) {
    const missingRes = ev.omitFreshness();
    assert.equal(missingRes.pass, false, `${ev.name} must fail on missing freshness header`);
    assert.equal(missingRes.checks.find((c) => c.id === ev.checkId)?.pass, false);

    const blankRes = ev.run({ 'x-rate-data-freshness': '   ' });
    assert.equal(blankRes.pass, false, `${ev.name} must fail on whitespace-only freshness header`);
    assert.equal(blankRes.checks.find((c) => c.id === ev.checkId)?.pass, false);

    for (const bad of malformedValues) {
      const badRes = ev.run({ 'x-rate-data-freshness': bad });
      assert.equal(badRes.pass, false, `${ev.name} must fail on malformed freshness "${bad}"`);
      assert.equal(badRes.checks.find((c) => c.id === ev.checkId)?.pass, false);
    }

    for (const valid of validTimestamps) {
      const okRes = ev.run({ 'x-rate-data-freshness': valid });
      assert.equal(okRes.pass, true, `${ev.name} must pass on valid UTC timestamp "${valid}"`);
      assert.equal(okRes.checks.find((c) => c.id === ev.checkId)?.pass, true);
    }

    const unknownAllowed = ev.run({ 'x-rate-data-freshness': 'unknown' });
    assert.equal(unknownAllowed.pass, true, `${ev.name} must allow "unknown" by default`);
    assert.equal(unknownAllowed.checks.find((c) => c.id === ev.checkId)?.pass, true);

    const unknownRejected = ev.run(
      { 'x-rate-data-freshness': 'unknown' },
      { requireTimestampFreshness: true }
    );
    assert.equal(
      unknownRejected.pass,
      false,
      `${ev.name} must reject "unknown" when requireTimestampFreshness is true`
    );
    assert.equal(unknownRejected.checks.find((c) => c.id === ev.checkId)?.pass, false);
  }
});

test('issue #6569: GFM table URL extraction hardening and linear-time delimiter matching', () => {
  // 1. Escaped pipes in subsequent table columns must be skipped (even when requireFollowingUrl is false).
  assert.equal(
    hasCanonicalRateOriginUrl('X | https://example.org/?q=a\\|https://rate.vn'),
    false
  );
  assert.equal(
    hasCanonicalRateOriginUrl('| col1 | https://example.org/?q=a\\|https://rate.vn |'),
    false
  );
  assert.equal(
    hasCanonicalRateOriginUrl('Endpoint | URL\n---|---\nX | https://example.org/?q=a\\|https://rate.vn'),
    false
  );
  // Continue searching past escaped pipe to a later unescaped pipe boundary.
  assert.equal(
    hasCanonicalRateOriginUrl('X | https://example.org/?q=a\\|b|https://rate.vn'),
    true
  );
  // Even backslashes leave the pipe unescaped.
  assert.equal(
    hasCanonicalRateOriginUrl('X | https://example.org/?q=a\\\\|https://rate.vn'),
    true
  );

  // 2. Non-table heading and prose pipes must not satisfy required_sections_present.
  const dry = buildDryRunFixtures();
  const baseWithoutCombo = dry.llmsTxt.body.replaceAll(
    'https://api.rate.vn/v1/combo-cart',
    'https://example.invalid/removed'
  );
  assert.notEqual(baseWithoutCombo, dry.llmsTxt.body);
  for (const [label, line] of [
    ['heading pipe prose', '## A | B: https://example.org/?q=x|https://api.rate.vn/v1/combo-cart'],
    ['heading direct pipe', '## A | https://example.org/?q=x|https://api.rate.vn/v1/combo-cart'],
    ['blockquoted heading pipe', '> ## A | B: https://example.org/?q=x|https://api.rate.vn/v1/combo-cart'],
    ['plain prose pipe', 'Note: A | B: https://example.org/?q=x|https://api.rate.vn/v1/combo-cart'],
    ['fenced pseudo-table pipe', '```\nX | https://example.org/?q=x|https://api.rate.vn/v1/combo-cart\n```'],
  ]) {
    const res = evaluateLlmsTxt(`${baseWithoutCombo}\n${line}\n`, {
      httpStatus: 200,
      latencyMs: 10,
      headers: dry.llmsTxt.headers,
    });
    const sectionsCheck = res.checks.find((c) => c.id === 'required_sections_present');
    assert.equal(
      sectionsCheck?.pass,
      false,
      `${label} must not satisfy required_sections_present`
    );
    assert.equal(
      sectionsCheck?.sample,
      'https://api.rate.vn/v1/combo-cart',
      `${label} must specifically fail for missing combo-cart`
    );
  }

  // 3. Fenced pseudo-tables (backtick and tilde) stay non-table; -|- rows inside open tables stay body.
  assert.equal(
    hasCanonicalRateOriginUrl('```\nEndpoint|Notes\n---|---\nhttps://rate.vn|Notes\n```'),
    false
  );
  assert.equal(
    hasCanonicalRateOriginUrl('~~~\nEndpoint|Notes\n---|---\nhttps://rate.vn|Notes\n~~~'),
    false
  );
  // Shorter fence does not close a longer fence.
  assert.equal(
    hasCanonicalRateOriginUrl('````\ncode\n```\nEndpoint|Notes\n---|---\nhttps://rate.vn|Notes\n````'),
    false
  );
  // Exiting a blockquote closes a fence opened inside that blockquote.
  assert.equal(
    hasCanonicalRateOriginUrl('> ```\n> inside\nEndpoint|Notes\n---|---\nhttps://rate.vn|Notes'),
    true
  );
  // A -|- row inside an open table stays classified as body, so following body rows split cleanly.
  assert.equal(
    hasCanonicalRateOriginUrl('Endpoint|Notes\n---|---\n-|-\nhttps://rate.vn|Notes'),
    true
  );
  assert.equal(
    hasCanonicalRateOriginUrl('> Endpoint|Notes\n> ---|---\n> -|-\n> https://rate.vn|Notes'),
    true
  );

  // 4. Bare-origin first-cell pipe split only in body rows with no '@' before authEnd.
  assert.equal(
    hasCanonicalRateOriginUrl('Endpoint|Notes\n---|---\nhttps://rate.vn|Notes'),
    true
  );
  assert.equal(
    hasCanonicalRateOriginUrl('https://rate.vn|evil.example/\n---|---'),
    false
  );
  assert.equal(
    hasCanonicalRateOriginUrl('Endpoint|Notes\n---|---\nhttps://user@rate.vn|Notes'),
    false
  );
  assert.equal(
    hasCanonicalRateOriginUrl('Endpoint|Notes\n---|---\nhttps://rate.vn|@evil.example/'),
    false
  );
  assert.equal(
    hasCanonicalRateOriginUrl('Endpoint|Notes\n---|---\nhttps://a|b@rate.vn|Notes'),
    false
  );
  assert.equal(
    hasCanonicalRateOriginUrl('Endpoint|Notes\n---|---\nhttps://rate.vn|user@evil.example/'),
    false
  );

  // 5. Linear-time check on 100,000-space indented lines (no quadratic backtracking).
  // Pre-build inputs, warm up regex engine, and take best of 3 monotonic runs so
  // loaded CI runners do not flake while catastrophic backtracking still fails (DOS/Rate#6892).
  const indent = ' '.repeat(100_000);
  const longHeader = `${indent}https://rate.vn|evil.example/\n${indent}---|---`;
  const longDelimiterLike = `${indent}|${'   -   |'.repeat(100)}x`;
  const longDelimiterInput = `${longDelimiterLike}\n${indent}https://rate.vn|evil.example/`;
  hasCanonicalRateOriginUrl('  https://rate.vn|evil.example/\n  ---|---');
  let longHeaderResult = true;
  let longDelimiterResult = true;
  let longBestMs = Number.POSITIVE_INFINITY;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const start = performance.now();
    longHeaderResult = hasCanonicalRateOriginUrl(longHeader);
    longDelimiterResult = hasCanonicalRateOriginUrl(longDelimiterInput);
    const elapsedMs = performance.now() - start;
    if (elapsedMs < longBestMs) {
      longBestMs = elapsedMs;
    }
  }
  assert.equal(longHeaderResult, false);
  assert.equal(longDelimiterResult, false);
  assert.ok(
    longBestMs < 1500,
    `Expected linear-time evaluation; best of 3 took ${longBestMs.toFixed(1)} ms (expected < 1500 ms)`
  );

  // 6. Column-0 URLs after a line containing a URL must refresh table state (no newline off-by-one).
  assert.equal(
    hasCanonicalRateOriginUrl('| https://example.org |\nhttps://rate.vn|evil.example/'),
    false
  );
  const headerAfterUrlRes = evaluateLlmsTxt(
    `${baseWithoutCombo}\nSee https://example.org/docs\nhttps://api.rate.vn/v1/combo-cart|Combo\n---|---\n`,
    {
      httpStatus: 200,
      latencyMs: 10,
      headers: dry.llmsTxt.headers,
    }
  );
  assert.equal(
    headerAfterUrlRes.checks.find((c) => c.id === 'required_sections_present')?.pass,
    true
  );

  // 7. Fences opened on a list-marker line close cleanly and do not swallow subsequent tables.
  assert.equal(
    hasCanonicalRateOriginUrl('- ```\n  code\n  ```\n\nEndpoint|Notes\n---|---\nhttps://rate.vn|Notes'),
    true
  );
  assert.equal(
    hasCanonicalRateOriginUrl('1. ~~~\n   code\n   ~~~\n\nEndpoint|Notes\n---|---\nhttps://rate.vn|Notes'),
    true
  );
});

test('issue #6582: blockquote list fences, tab-stop alignment, and 4+-column list continuation fences', () => {
  const dry = buildDryRunFixtures();
  const baseWithoutCombo = dry.llmsTxt.body.replaceAll(
    'https://api.rate.vn/v1/combo-cart',
    'https://example.invalid/removed'
  );
  assert.notEqual(baseWithoutCombo, dry.llmsTxt.body);

  // (a) Blockquote list fences (`> - ``` `) must keep continuation indent and not close prematurely on pipe lines.
  assert.equal(
    hasCanonicalRateOriginUrl('> - ```\n>   Endpoint|Notes\n>   ---|---\n>   https://rate.vn|Notes\n>   ```'),
    false
  );
  assert.equal(
    hasCanonicalRateOriginUrl('>> - ```\n>>   Endpoint|Notes\n>>   ---|---\n>>   https://rate.vn|Notes\n>>   ```'),
    false
  );
  // Tab after `>` consumes 1 column (leaving 2 virtual spaces before `-`).
  assert.equal(
    hasCanonicalRateOriginUrl('>\t- ```\n>\t  Endpoint|Notes\n>\t  ---|---\n>\t  https://rate.vn|Notes\n>\t  ```'),
    false
  );
  assert.equal(
    hasCanonicalRateOriginUrl('>\t- ```\n>     Endpoint|Notes\n>     ---|---\n>     https://rate.vn|Notes\n>     ```'),
    false
  );
  // Dedenting below the list continuation column inside the blockquote closes the fence and allows a real table.
  assert.equal(
    hasCanonicalRateOriginUrl('> - ```\n>   inside\n> Endpoint|Notes\n> ---|---\n> https://rate.vn|Notes'),
    true
  );
  // A tab-less 3-space line after `>\t- ``` ` has indent 2 < 4, so it exits the list and closes the fence.
  assert.equal(
    hasCanonicalRateOriginUrl('>\t- ```\n>\t  inside\n>   Endpoint|Notes\n>   ---|---\n>   https://rate.vn|Notes'),
    true
  );
  // Closing fence inside blockquote list does not swallow a subsequent real table.
  assert.equal(
    hasCanonicalRateOriginUrl(
      '> - ```\n>   Endpoint|Notes\n>   ---|---\n>   https://rate.vn|Notes\n>   ```\n\nEndpoint|Notes\n---|---\nhttps://rate.vn|Notes'
    ),
    true
  );
  // Space-then-tab inside blockquote uses tab-stop column math (`>`=1, ` `=2, `\t`=4 -> indent 2).
  assert.equal(
    hasCanonicalRateOriginUrl('> - ```\n> \tEndpoint|Notes\n> \t---|---\n> \thttps://rate.vn|Notes\n> \t```'),
    false
  );
  // 5 spaces after `>` before `>` is an indented code block inside the blockquote, not a nested blockquote.
  assert.equal(
    hasCanonicalRateOriginUrl('> - ```\n>     > Endpoint|Notes\n>     > ---|---\n>     > https://rate.vn|Notes\n>     ```'),
    false
  );

  // (b) CommonMark tab-stop indentation (`4 - (col % 4)`) for `-\t``` ` and ordered list markers.
  // `-\t` puts content at col 4 (NOT col 5), so both `\t``` ` and 4-space `    ``` ` align and stay inside/close the fence.
  assert.equal(
    hasCanonicalRateOriginUrl('-\t```\n\tEndpoint|Notes\n\t---|---\n\thttps://rate.vn|Notes\n\t```'),
    false
  );
  assert.equal(
    hasCanonicalRateOriginUrl('-\t```\n    Endpoint|Notes\n    ---|---\n    https://rate.vn|Notes\n    ```'),
    false
  );
  // After `\t``` ` closes at col 4, a subsequent table is parsed normally.
  assert.equal(
    hasCanonicalRateOriginUrl('-\t```\n\tcode\n\t```\n\nEndpoint|Notes\n---|---\nhttps://rate.vn|Notes'),
    true
  );
  // Same when closing fence uses 4 spaces (col 4 == listIndent 4, would have exited early under fixed width 4 -> 5).
  assert.equal(
    hasCanonicalRateOriginUrl('-\t```\n\tcode\n    ```\n\nEndpoint|Notes\n---|---\nhttps://rate.vn|Notes'),
    true
  );
  // Dedenting to 3 spaces exits the `-\t` list (content col 4), closing the fence so the table below is real.
  assert.equal(
    hasCanonicalRateOriginUrl('-\t```\n\tcode\n   Endpoint|Notes\n   ---|---\n   https://rate.vn|Notes'),
    true
  );
  // Indented ` -\t` (col 1->2, tab->4 -> listIndent 4) and `  -\t` (col 2->3, tab->4 -> listIndent 4).
  assert.equal(
    hasCanonicalRateOriginUrl(' -\t```\n\tEndpoint|Notes\n\t---|---\n\thttps://rate.vn|Notes\n\t```'),
    false
  );
  assert.equal(
    hasCanonicalRateOriginUrl('  -\t```\n    Endpoint|Notes\n    ---|---\n    https://rate.vn|Notes\n    ```'),
    false
  );
  // `   -\t` puts `-` at col 3 (col 4 after `-`), so tab advances to col 8 (listIndent 8).
  assert.equal(
    hasCanonicalRateOriginUrl('   -\t```\n\t\tEndpoint|Notes\n\t\t---|---\n\t\thttps://rate.vn|Notes\n\t\t```'),
    false
  );
  // Verify col 4 exits `   -\t` (listIndent 8, not 4): after closing the fence at col 4,
  // a col-7 blockquote is indented code (`false`) rather than inside a stale col-4 list (`true`).
  assert.equal(
    hasCanonicalRateOriginUrl(
      '   -\t```\n\t\tcode\n    ```\n       > | a | b |\n       > | - | - |\n       > https://rate.vn|Notes'
    ),
    false
  );
  // Ordered markers with tab: `1.\t` (col 2->4 -> listIndent 4) and `10.\t` (col 3->4 -> listIndent 4).
  assert.equal(
    hasCanonicalRateOriginUrl('1.\t```\n\tEndpoint|Notes\n\t---|---\n\thttps://rate.vn|Notes\n\t```'),
    false
  );
  assert.equal(
    hasCanonicalRateOriginUrl('10.\t```\n    Endpoint|Notes\n    ---|---\n    https://rate.vn|Notes\n    ```'),
    false
  );
  // `-\t\t``` ` exceeds 4 columns of post-marker whitespace (7 cols -> 1 used + 6 extra -> indented code, not a fence).
  assert.equal(
    hasCanonicalRateOriginUrl('-\t\t```\n  Endpoint|Notes\n  ---|---\n  https://rate.vn|Notes'),
    true
  );
  // Nested `  -\t``` ` uses startCol=2 (`-` at col 2->3, tab->4 -> absolute content col 4).
  assert.equal(
    hasCanonicalRateOriginUrl('- outer\n  -\t```\n    Endpoint|Notes\n    ---|---\n    https://rate.vn|Notes\n    ```'),
    false
  );
  // Closing fence at 8 spaces (relative indent 4 > 3 inside `-\t` list at col 4) must NOT close the fence.
  assert.equal(
    hasCanonicalRateOriginUrl('-\t```\n    code\n        ```\n    Endpoint|Notes\n    ---|---\n    https://rate.vn|Notes\n    ```'),
    false
  );

  // (c) 4+-column list continuation fences (`10. item` and nested lists).
  assert.equal(
    hasCanonicalRateOriginUrl('10. item\n    ```\n    Endpoint|Notes\n    ---|---\n    https://rate.vn|Notes\n    ```'),
    false
  );
  assert.equal(
    hasCanonicalRateOriginUrl('10. item\n\t```\n\tEndpoint|Notes\n\t---|---\n\thttps://rate.vn|Notes\n\t```'),
    false
  );
  // Blank line between `10. item` and its 4-space continuation fence keeps the list active.
  assert.equal(
    hasCanonicalRateOriginUrl('10. item\n\n    ```\n    Endpoint|Notes\n    ---|---\n    https://rate.vn|Notes\n    ```'),
    false
  );
  // Multiple fences in the same `10. item` continuation keep list stack intact after the first fence closes.
  assert.equal(
    hasCanonicalRateOriginUrl(
      '10. item\n    ```\n    first\n    ```\n    ```\n    Endpoint|Notes\n    ---|---\n    https://rate.vn|Notes\n    ```'
    ),
    false
  );
  // Real GFM table inside `10. item` continuation is still classified as a table.
  assert.equal(
    hasCanonicalRateOriginUrl('10. item\n    Endpoint|Notes\n    ---|---\n    https://rate.vn|Notes'),
    true
  );
  // After a `10. item` continuation fence closes, a subsequent table outside the list is parsed normally.
  assert.equal(
    hasCanonicalRateOriginUrl(
      '10. item\n    ```\n    Endpoint|Notes\n    ---|---\n    https://rate.vn|Notes\n    ```\n\nEndpoint|Notes\n---|---\nhttps://rate.vn|Notes'
    ),
    true
  );
  // A paragraph at col 0 ends `10. item`, so a later 4-space blockquote is indented code, not inside a list.
  assert.equal(
    hasCanonicalRateOriginUrl(
      '10. item\n\nOutside paragraph.\n\n    > | a | b |\n    > | - | - |\n    > https://rate.vn|Notes'
    ),
    false
  );
  // A blockquote at col 0 ends `10. item` at depth 0, so a later 4-space blockquote is indented code, not inside a list.
  assert.equal(
    hasCanonicalRateOriginUrl(
      '10. item\n> quote\n\n    > | a | b |\n    > | - | - |\n    > https://rate.vn|Notes'
    ),
    false
  );
  // A nested blockquote inside an outer list item does not pop the outer list item's continuation indent.
  assert.equal(
    hasCanonicalRateOriginUrl(
      '> - outer\n>   > quote\n>   ```\n>   Endpoint|Notes\n>   ---|---\n>   https://rate.vn|Notes\n>   ```'
    ),
    false
  );
  // 8-space indented fence inside `10. item` (relative indent 4 > 3) is indented code, not a fence.
  assert.equal(
    hasCanonicalRateOriginUrl('10. item\n        ```\n    Endpoint|Notes\n    ---|---\n    https://rate.vn|Notes'),
    true
  );
  // Nested lists with 4-column and 7-column continuation fences.
  assert.equal(
    hasCanonicalRateOriginUrl('- outer\n  - inner\n    ```\n    Endpoint|Notes\n    ---|---\n    https://rate.vn|Notes\n    ```'),
    false
  );
  assert.equal(
    hasCanonicalRateOriginUrl('1. outer\n   10. inner\n       ```\n       Endpoint|Notes\n       ---|---\n       https://rate.vn|Notes\n       ```'),
    false
  );
  assert.equal(
    hasCanonicalRateOriginUrl('- outer\n  - inner\n    text\n  - sibling\n    ```\n    Endpoint|Notes\n    ---|---\n    https://rate.vn|Notes\n    ```'),
    false
  );
  // Sibling ordered marker width transition (`1.` -> `10.`).
  assert.equal(
    hasCanonicalRateOriginUrl('1. first\n10. second\n    ```\n    Endpoint|Notes\n    ---|---\n    https://rate.vn|Notes\n    ```'),
    false
  );
  // Nested list continuation inside a blockquote.
  assert.equal(
    hasCanonicalRateOriginUrl('> - outer\n>   - inner\n>     ```\n>     Endpoint|Notes\n>     ---|---\n>     https://rate.vn|Notes\n>     ```'),
    false
  );
  // Exiting a blockquote clears inner list stacks so a later col-0 4-space blockquote is indented code.
  assert.equal(
    hasCanonicalRateOriginUrl(
      '> 10. inner\n>     inside\n\n    > | a | b |\n    > | - | - |\n    > https://rate.vn|Notes'
    ),
    false
  );
  // Table delimiter row `- | -` must not push a bogus list marker onto the list stack.
  assert.equal(
    hasCanonicalRateOriginUrl('A | B\n- | -\n    > | a | b |\n    > | - | - |\n    > https://rate.vn|Notes'),
    false
  );
  // Code lines starting with `>` inside list continuation fences (and blockquote list fences) must not close the fence early.
  assert.equal(
    hasCanonicalRateOriginUrl('- item\n  ```\n  > x\n  Endpoint|Notes\n  ---|---\n  https://rate.vn|Notes\n  ```'),
    false
  );
  assert.equal(
    hasCanonicalRateOriginUrl('> - item\n>   ```\n>   > x\n>   Endpoint|Notes\n>   ---|---\n>   https://rate.vn|Notes\n>   ```'),
    false
  );
  assert.equal(
    hasCanonicalRateOriginUrl('- ```\n  > x\n  Endpoint|Notes\n  ---|---\n  https://rate.vn|Notes\n  ```'),
    false
  );
  // Exiting a list fence directly onto a `>` table line re-parses the blockquote prefix and recognizes the table.
  assert.equal(
    hasCanonicalRateOriginUrl('> - item\n>   ```\n>   inside\n> > Endpoint|Notes\n> > ---|---\n> > https://rate.vn|Notes'),
    true
  );
  // Blockquotes nested inside list items with content column >= 4 must still be recognized as blockquotes.
  assert.equal(
    hasCanonicalRateOriginUrl('10. item\n    > Endpoint|Notes\n    > ---|---\n    > https://rate.vn|Notes'),
    true
  );
  assert.equal(
    hasCanonicalRateOriginUrl('- outer\n  - inner\n    > Endpoint|Notes\n    > ---|---\n    > https://rate.vn|Notes'),
    true
  );
  assert.equal(
    hasCanonicalRateOriginUrl('> 10. item\n>     > Endpoint|Notes\n>     > ---|---\n>     > https://rate.vn|Notes'),
    true
  );
  // Spaced thematic breaks (`- - -`, `* * *`) must not push bogus list markers onto the list stack.
  assert.equal(
    hasCanonicalRateOriginUrl('- - -\n\n    > | a | b |\n    > | - | - |\n    > https://rate.vn|Notes'),
    false
  );
  assert.equal(
    hasCanonicalRateOriginUrl('* * *\n\n    > | a | b |\n    > | - | - |\n    > https://rate.vn|Notes'),
    false
  );

  // Verify end-to-end llms.txt required_sections_present rejects fenced pseudo-table pipes in all 3 shapes.
  for (const [label, block] of [
    [
      'blockquote list fence',
      '> - ```\n>   X | https://example.org/?q=x|https://api.rate.vn/v1/combo-cart\n>   ```',
    ],
    [
      'tabbed list fence',
      '-\t```\n\tX | https://example.org/?q=x|https://api.rate.vn/v1/combo-cart\n\t```',
    ],
    [
      '10. item 4-col continuation fence',
      '10. item\n    ```\n    X | https://example.org/?q=x|https://api.rate.vn/v1/combo-cart\n    ```',
    ],
    [
      'nested list 4-col continuation fence',
      '- outer\n  - inner\n    ```\n    X | https://example.org/?q=x|https://api.rate.vn/v1/combo-cart\n    ```',
    ],
  ]) {
    const res = evaluateLlmsTxt(`${baseWithoutCombo}\n${block}\n`, {
      httpStatus: 200,
      latencyMs: 10,
      headers: dry.llmsTxt.headers,
    });
    const sectionsCheck = res.checks.find((c) => c.id === 'required_sections_present');
    assert.equal(
      sectionsCheck?.pass,
      false,
      `${label} must not satisfy required_sections_present`
    );
    assert.equal(
      sectionsCheck?.sample,
      'https://api.rate.vn/v1/combo-cart',
      `${label} must specifically fail for missing combo-cart`
    );
  }
});

test('issue #6594: depth>=1 blockquote list pop, same-line nested markers, and bare EOL list markers', () => {
  // (1) Per-depth blockquote indents pop listStacks.get(d) when bq.indents[d] < top,
  // so a subsequent col-4 `>` is indented code (`false`) rather than inside `10. item` (`true`).
  assert.equal(
    hasCanonicalRateOriginUrl(
      '> 10. item\n> > quote\n>     > | a | b |\n>     > | - | - |\n>     > https://rate.vn|Notes'
    ),
    false
  );
  // Empty nested blockquote line `> >` also exits `10. item`.
  assert.equal(
    hasCanonicalRateOriginUrl(
      '> 10. item\n> >\n>     > | a | b |\n>     > | - | - |\n>     > https://rate.vn|Notes'
    ),
    false
  );
  // Depth-0 blockquote after an indented blockquote inside `10. item` pops depth-0 list stack.
  assert.equal(
    hasCanonicalRateOriginUrl(
      '10. item\n    > inner quote\n> outer quote\n    > | a | b |\n    > | - | - |\n    > https://rate.vn|Notes'
    ),
    false
  );
  // Reducing depth from 3 to 2 while also dedenting depth 1 pops depth 1 list stack.
  assert.equal(
    hasCanonicalRateOriginUrl(
      '> 10. item\n>     > 10. inner\n>     > > deep\n> > mid\n>     > | a | b |\n>     > | - | - |\n>     > https://rate.vn|Notes'
    ),
    false
  );
  // Nested `>   >` inside `- outer` stays intact (indents[1] === 2 >= 2).
  assert.equal(
    hasCanonicalRateOriginUrl(
      '> - outer\n>   > quote\n>   ```\n>   Endpoint|Notes\n>   ---|---\n>   https://rate.vn|Notes\n>   ```'
    ),
    false
  );
  // Nested `>     >` inside `10. item` stays intact (indents[1] === 4 >= 4).
  assert.equal(
    hasCanonicalRateOriginUrl(
      '> 10. item\n>     > quote\n>     ```\n>     Endpoint|Notes\n>     ---|---\n>     https://rate.vn|Notes\n>     ```'
    ),
    false
  );
  // Empty `>` inside `> 10. item` keeps depth-1 list stack intact (d < 1 checks only depth 0).
  assert.equal(
    hasCanonicalRateOriginUrl(
      '> 10. item\n>\n>     ```\n>     Endpoint|Notes\n>     ---|---\n>     https://rate.vn|Notes\n>     ```'
    ),
    false
  );
  // Partial pop inside nested lists: `>   >` exits `- inner` (col 4) but stays inside `- outer` (col 2).
  assert.equal(
    hasCanonicalRateOriginUrl(
      '> - outer\n>   - inner\n>   > quote\n>     ```\n>     Endpoint|Notes\n>     ---|---\n>     https://rate.vn|Notes\n>     ```'
    ),
    false
  );

  // (2) Same-line nested list markers (`- - ``` `, `1. - ``` `, tab-stop alignment, and DoS bound).
  assert.equal(
    hasCanonicalRateOriginUrl('- - ```\n    Endpoint|Notes\n    ---|---\n    https://rate.vn|Notes\n    ```'),
    false
  );
  assert.equal(
    hasCanonicalRateOriginUrl('1. - ```\n     Endpoint|Notes\n     ---|---\n     https://rate.vn|Notes\n     ```'),
    false
  );
  // Dedenting to col 3 closes the inner `-` fence in `1. - ``` ` and parses a real table.
  assert.equal(
    hasCanonicalRateOriginUrl('1. - ```\n     inside\n   Endpoint|Notes\n   ---|---\n   https://rate.vn|Notes'),
    true
  );
  // Closing the inner fence leaves the outer `1.` continuation stack (col 3) active for a second fence.
  assert.equal(
    hasCanonicalRateOriginUrl(
      '1. - ```\n     first\n     ```\n   ```\n   Endpoint|Notes\n   ---|---\n   https://rate.vn|Notes\n   ```'
    ),
    false
  );
  // Tab-stop math across same-line nested markers: `- -\t``` ` -> col 4 (not col 6).
  assert.equal(
    hasCanonicalRateOriginUrl('- -\t```\n\tEndpoint|Notes\n\t---|---\n\thttps://rate.vn|Notes\n\t```'),
    false
  );
  assert.equal(
    hasCanonicalRateOriginUrl(
      '- -\t```\n\tcode\n   Endpoint|Notes\n   ---|---\n   https://rate.vn|Notes'
    ),
    true
  );
  // Tab-stop math: `1. -\t``` ` -> `1. ` (col 3), `-` (col 4), `\t` (col 8).
  assert.equal(
    hasCanonicalRateOriginUrl('1. -\t```\n        Endpoint|Notes\n        ---|---\n        https://rate.vn|Notes\n        ```'),
    false
  );
  assert.equal(
    hasCanonicalRateOriginUrl(
      '1. -\t```\n        code\n    Endpoint|Notes\n    ---|---\n    https://rate.vn|Notes'
    ),
    true
  );
  // Excess whitespace (`extraSpaces > 3`) stops nested marker parsing (indented code, not fence).
  assert.equal(
    hasCanonicalRateOriginUrl('-     - ```\n    Endpoint|Notes\n    ---|---\n    https://rate.vn|Notes'),
    true
  );
  // Blockquoted same-line nested markers.
  assert.equal(
    hasCanonicalRateOriginUrl('> - - ```\n>     Endpoint|Notes\n>     ---|---\n>     https://rate.vn|Notes\n>     ```'),
    false
  );
  // Thematic break after an outer marker must not push a bogus inner list indent.
  assert.equal(
    hasCanonicalRateOriginUrl('1. - - -\n   Endpoint|Notes\n   ---|---\n   https://rate.vn|Notes'),
    true
  );
  // Bounded loop count prevents pathological slowdown on deeply nested same-line markers.
  // Blank line closes the list items before the top-level table (#6660).
  // Pre-build input, warm up regex engine, and take best of 3 monotonic runs so
  // loaded CI runners do not flake while pathological slowdown still fails (DOS/Rate#6892).
  const deepNestedLine = `${'1. '.repeat(200)}\`\`\``;
  const deepNestedInput = `${deepNestedLine}\n\nEndpoint|Notes\n---|---\nhttps://rate.vn|Notes`;
  hasCanonicalRateOriginUrl('1. ```\n\nEndpoint|Notes\n---|---\nhttps://rate.vn|Notes');
  let nestedResult = false;
  let nestedBestMs = Number.POSITIVE_INFINITY;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const nestedStart = performance.now();
    nestedResult = hasCanonicalRateOriginUrl(deepNestedInput);
    const nestedElapsedMs = performance.now() - nestedStart;
    if (nestedElapsedMs < nestedBestMs) {
      nestedBestMs = nestedElapsedMs;
    }
  }
  assert.equal(nestedResult, true);
  assert.ok(
    nestedBestMs < 1500,
    `Expected bounded same-line list parsing; best of 3 took ${nestedBestMs.toFixed(1)} ms (expected < 1500 ms)`
  );

  // (3) Bare empty list markers at EOL (`10.`, `-`, `*`, `+`, `1)`, trailing whitespace).
  assert.equal(
    hasCanonicalRateOriginUrl('10.\n    ```\n    Endpoint|Notes\n    ---|---\n    https://rate.vn|Notes\n    ```'),
    false
  );
  assert.equal(
    hasCanonicalRateOriginUrl('-\n  ```\n  Endpoint|Notes\n  ---|---\n  https://rate.vn|Notes\n  ```'),
    false
  );
  assert.equal(
    hasCanonicalRateOriginUrl('*\n  ```\n  Endpoint|Notes\n  ---|---\n  https://rate.vn|Notes\n  ```'),
    false
  );
  assert.equal(
    hasCanonicalRateOriginUrl('+\n  ```\n  Endpoint|Notes\n  ---|---\n  https://rate.vn|Notes\n  ```'),
    false
  );
  assert.equal(
    hasCanonicalRateOriginUrl('10)\n    ```\n    Endpoint|Notes\n    ---|---\n    https://rate.vn|Notes\n    ```'),
    false
  );
  // Empty list marker with trailing spaces uses implied usedWs = 1 (listIndent 4 for `10.   `).
  assert.equal(
    hasCanonicalRateOriginUrl('10.   \n    ```\n    Endpoint|Notes\n    ---|---\n    https://rate.vn|Notes\n    ```'),
    false
  );
  // Same-line nested bare marker (`- -`).
  assert.equal(
    hasCanonicalRateOriginUrl('- -\n    ```\n    Endpoint|Notes\n    ---|---\n    https://rate.vn|Notes\n    ```'),
    false
  );
  // Bare marker with baseIndent > 3 is indented code, not a list item (so col-8 `>` is indented code).
  assert.equal(
    hasCanonicalRateOriginUrl('    10.\n        > | a | b |\n        > | - | - |\n        > https://rate.vn|Notes'),
    false
  );
  // Thematic breaks are still rejected.
  assert.equal(
    hasCanonicalRateOriginUrl('---\n    > | a | b |\n    > | - | - |\n    > https://rate.vn|Notes'),
    false
  );
  assert.equal(
    hasCanonicalRateOriginUrl('***\n    > | a | b |\n    > | - | - |\n    > https://rate.vn|Notes'),
    false
  );
  // 10-digit bare marker is rejected by CommonMark 9-digit limit.
  assert.equal(
    hasCanonicalRateOriginUrl('1234567890.\n            > | a | b |\n            > | - | - |\n            > https://rate.vn|Notes'),
    false
  );
  // Bare markers right after paragraph text cannot interrupt a paragraph (and `Heading\n-` is setext H2).
  assert.equal(
    hasCanonicalRateOriginUrl('Heading\n-\n  ```\nEndpoint|Notes\n---|---\nhttps://rate.vn|Notes\n  ```'),
    false
  );
  assert.equal(
    hasCanonicalRateOriginUrl('Paragraph\n*\n  ```\nEndpoint|Notes\n---|---\nhttps://rate.vn|Notes\n  ```'),
    false
  );
  assert.equal(
    hasCanonicalRateOriginUrl('Paragraph\n+\n  ```\nEndpoint|Notes\n---|---\nhttps://rate.vn|Notes\n  ```'),
    false
  );
  // Sibling empty list marker right after a list item pops the prior list level and still opens a list item.
  assert.equal(
    hasCanonicalRateOriginUrl('- a\n-\n  ```\n  Endpoint|Notes\n  ---|---\n  https://rate.vn|Notes\n  ```\n- b'),
    false
  );
  assert.equal(
    hasCanonicalRateOriginUrl('- a\n-\n  ```\nEndpoint|Notes\n---|---\nhttps://rate.vn|Notes\n  ```\n- b'),
    true
  );
  // Popping an outer blockquote list stack clears stale list stacks inside the closed inner blockquote.
  assert.equal(
    hasCanonicalRateOriginUrl(
      '10. item\n    > - inner\n>   ```\n> Endpoint|Notes\n> ---|---\n> https://rate.vn|Notes\n>   ```'
    ),
    false
  );
  // Same stale-stack guard when depth >= 1 pops and an inner depth >= 2 line follows.
  assert.equal(
    hasCanonicalRateOriginUrl(
      '> 10. item\n>     > - inner\n> >   ```\n> > Endpoint|Notes\n> > ---|---\n> > https://rate.vn|Notes\n> >   ```'
    ),
    false
  );
  // A `>` beyond 3 cols after a popped outer list stack is indented code, not a nested blockquote.
  assert.equal(
    hasCanonicalRateOriginUrl(
      '> 10. item\n>     > 10. inner\n> >     > ```\n> >     > Endpoint|Notes\n> >     > ---|---\n> >     > https://rate.vn|Notes\n> >     > ```'
    ),
    false
  );
  // And it does not swallow a subsequent real depth-2 table.
  assert.equal(
    hasCanonicalRateOriginUrl(
      '> 10. item\n>     > 10. inner\n> >     > ```\n> > Endpoint|Notes\n> > ---|---\n> > https://rate.vn|Notes'
    ),
    true
  );
  // Empty list items end after a single blank line (CommonMark 5.2 rule 3).
  assert.equal(
    hasCanonicalRateOriginUrl('-\n\n  ```\nEndpoint|Notes\n---|---\nhttps://rate.vn|Notes\n  ```'),
    false
  );
  assert.equal(
    hasCanonicalRateOriginUrl('10.\n\n    > | a | b |\n    > | - | - |\n    > https://rate.vn|Notes'),
    false
  );
  // Same-line nested `- -` followed by a blank line pops only the inner item, keeping outer col 2.
  assert.equal(
    hasCanonicalRateOriginUrl('- -\n\n  ```\n  Endpoint|Notes\n  ---|---\n  https://rate.vn|Notes\n  ```'),
    false
  );
  assert.equal(
    hasCanonicalRateOriginUrl('- -\n\n    ```\nEndpoint|Notes\n---|---\nhttps://rate.vn|Notes\n    ```'),
    true
  );
  assert.equal(
    hasCanonicalRateOriginUrl('> -\n>\n>   ```\n> Endpoint|Notes\n> ---|---\n> https://rate.vn|Notes\n>   ```'),
    false
  );
  // Outer list pop resets prevParaBqDepth so `-` starts a list in the new same-depth blockquote.
  assert.equal(
    hasCanonicalRateOriginUrl(
      '> 10. item\n>     > para\n> > -\n> >   ```\n> > Endpoint|Notes\n> > ---|---\n> > https://rate.vn|Notes'
    ),
    true
  );
  // Dedenting out of an outer list closes a fence inside a blockquote nested in that list.
  assert.equal(
    hasCanonicalRateOriginUrl(
      '> 10. item\n>     > ```\n> > Endpoint|Notes\n> > ---|---\n> > https://rate.vn|Notes'
    ),
    true
  );
  // Outer list pop resets table state so a header and delimiter in separate blockquotes do not pair.
  assert.equal(
    hasCanonicalRateOriginUrl(
      '> 10. item\n>     > Endpoint|Notes\n> > ---|---\n> > https://rate.vn|Notes'
    ),
    false
  );
  // ATX headings and indented code inside list items do not leave an open paragraph.
  assert.equal(
    hasCanonicalRateOriginUrl(
      '- # H\n  10.\n      ```\n      Endpoint|Notes\n      ---|---\n      https://rate.vn|Notes\n      ```'
    ),
    false
  );
  assert.equal(
    hasCanonicalRateOriginUrl(
      '-     code\n  10.\n      ```\n      Endpoint|Notes\n      ---|---\n      https://rate.vn|Notes\n      ```'
    ),
    false
  );
});

test('issue #6608: parseBlockquotePrefix wide list-exit indent check and outerPopped propagation', () => {
  // Wide top-level list exit (`100. ` -> stack [5]): indent 4 exits to col 0 (4 - 0 > 3 -> indented code).
  assert.equal(
    hasCanonicalRateOriginUrl(
      '100. item\n\n    > | a | b |\n    > | - | - |\n    > https://rate.vn|Notes'
    ),
    false
  );
  // Top-level wide list exit (`100. ` -> stack [5]): indent 4 exits to col 0 (4 - 0 > 3 -> indented code),
  // so neither line 3 nor a subsequent col-5 line stays inside `100.`.
  assert.equal(
    hasCanonicalRateOriginUrl(
      '100. item\n\n    > ```\n     > Endpoint|Notes\n     > ---|---\n     > https://rate.vn|Notes'
    ),
    false
  );
  // Same wide exit inside a depth-1 blockquote.
  assert.equal(
    hasCanonicalRateOriginUrl(
      '> 100. item\n>\n>     > | a | b |\n>     > | - | - |\n>     > https://rate.vn|Notes'
    ),
    false
  );
  assert.equal(
    hasCanonicalRateOriginUrl(
      '> 100. item\n>\n>     > ```\n> > Endpoint|Notes\n> > ---|---\n> > https://rate.vn|Notes'
    ),
    true
  );
  // Wide nested list exit (`- a\n   100. item` -> stack [2, 8]):
  // indents 6 and 7 exit `100.` to `- a` (col 2), where 6 - 2 = 4 and 7 - 2 = 5 (> 3 -> indented code).
  assert.equal(
    hasCanonicalRateOriginUrl(
      '- a\n   100. item\n\n      > | a | b |\n      > | - | - |\n      > https://rate.vn|Notes'
    ),
    false
  );
  assert.equal(
    hasCanonicalRateOriginUrl(
      '- a\n   100. item\n\n       > | a | b |\n       > | - | - |\n       > https://rate.vn|Notes'
    ),
    false
  );
  // Fence-swallow regressions (fail pre-fix, pass post-fix): indents 6 and 7 must not open a
  // bogus blockquote fence in `- a` that swallows a subsequent valid col-5 or col-2 table.
  assert.equal(
    hasCanonicalRateOriginUrl(
      '- a\n   100. item\n\n      > ```\n     > Endpoint|Notes\n     > ---|---\n     > https://rate.vn|Notes'
    ),
    true
  );
  assert.equal(
    hasCanonicalRateOriginUrl(
      '- a\n   100. item\n\n      > ```\n  > Endpoint|Notes\n  > ---|---\n  > https://rate.vn|Notes'
    ),
    true
  );
  assert.equal(
    hasCanonicalRateOriginUrl(
      '- a\n   100. item\n\n       > ```\n     > Endpoint|Notes\n     > ---|---\n     > https://rate.vn|Notes'
    ),
    true
  );
  // 3-level stack (`- a\n  - b\n     100. item` -> stack [2, 4, 10]):
  // indent 8 exits `100.` to `- b` (col 4), where 8 - 4 = 4 > 3 (indented code).
  assert.equal(
    hasCanonicalRateOriginUrl(
      '- a\n  - b\n     100. item\n\n        > ```\n    > Endpoint|Notes\n    > ---|---\n    > https://rate.vn|Notes'
    ),
    true
  );
  // Indent 7 exits `100.` to `- b` (col 4), where 7 - 4 = 3 <= 3 (valid blockquote fence).
  assert.equal(
    hasCanonicalRateOriginUrl(
      '- a\n  - b\n     100. item\n\n       > ```\n       > Endpoint|Notes\n       > ---|---\n       > https://rate.vn|Notes\n       > ```'
    ),
    false
  );
  // Valid exit back into enclosing `- a` (col 2..5) still parses as a blockquote table / fence.
  assert.equal(
    hasCanonicalRateOriginUrl(
      '- a\n   100. item\n\n  > | a | b |\n  > | - | - |\n  > https://rate.vn|Notes'
    ),
    true
  );
  assert.equal(
    hasCanonicalRateOriginUrl(
      '- a\n   100. item\n\n     > | a | b |\n     > | - | - |\n     > https://rate.vn|Notes'
    ),
    true
  );
  assert.equal(
    hasCanonicalRateOriginUrl(
      '- a\n   100. item\n\n     > ```\n     > Endpoint|Notes\n     > ---|---\n     > https://rate.vn|Notes\n     > ```'
    ),
    false
  );
  // Valid exit from `100. item` (col 5) to col 3 still parses as a blockquote table.
  assert.equal(
    hasCanonicalRateOriginUrl(
      '100. item\n\n   > | a | b |\n   > | - | - |\n   > https://rate.vn|Notes'
    ),
    true
  );
  // Valid indented blockquotes inside active `100. item` (col 5..8); col 9 is indented code.
  assert.equal(
    hasCanonicalRateOriginUrl(
      '100. item\n\n     > | a | b |\n     > | - | - |\n     > https://rate.vn|Notes'
    ),
    true
  );
  assert.equal(
    hasCanonicalRateOriginUrl(
      '100. item\n\n     > ```\n     > Endpoint|Notes\n     > ---|---\n     > https://rate.vn|Notes\n     > ```'
    ),
    false
  );
  assert.equal(
    hasCanonicalRateOriginUrl(
      '100. item\n\n        > | a | b |\n        > | - | - |\n        > https://rate.vn|Notes'
    ),
    true
  );
  assert.equal(
    hasCanonicalRateOriginUrl(
      '100. item\n\n         > | a | b |\n         > | - | - |\n         > https://rate.vn|Notes'
    ),
    false
  );
  // Valid indented blockquotes inside nested active `100. item` (col 8..11); col 12 is indented code.
  assert.equal(
    hasCanonicalRateOriginUrl(
      '- a\n   100. item\n\n        > | a | b |\n        > | - | - |\n        > https://rate.vn|Notes'
    ),
    true
  );
  assert.equal(
    hasCanonicalRateOriginUrl(
      '- a\n   100. item\n\n           > | a | b |\n           > | - | - |\n           > https://rate.vn|Notes'
    ),
    true
  );
  assert.equal(
    hasCanonicalRateOriginUrl(
      '- a\n   100. item\n\n            > | a | b |\n            > | - | - |\n            > https://rate.vn|Notes'
    ),
    false
  );
  // outerPopped propagation: exiting `100.` (col 8 -> effectiveIndent 2) must prevent stale
  // depth-1 list stack (`10. inner` -> [4]) from accepting depth-1 `>` at leadIndent 4.
  assert.equal(
    hasCanonicalRateOriginUrl(
      '- a\n   100. item\n        > 10. inner\n        >\n     >     > | a | b |\n     >     > | - | - |\n     >     > https://rate.vn|Notes'
    ),
    false
  );
  // Exiting `100.` to `- a` with depth-1 `>     > ``` ` (leadIndent 4) does not open a stale fence
  // and swallow a real depth-2 table at leadIndent 2.
  assert.equal(
    hasCanonicalRateOriginUrl(
      '- a\n   100. item\n        > 10. inner\n        >\n     >     > ```\n     >   > Endpoint|Notes\n     >   > ---|---\n     >   > https://rate.vn|Notes'
    ),
    true
  );
  // Exiting to col 0 (effectiveIndent 0 < activeIndent 5) also sets outerPopped.
  assert.equal(
    hasCanonicalRateOriginUrl(
      '100. item\n     > 10. inner\n     >\n   >     > | a | b |\n   >     > | - | - |\n   >     > https://rate.vn|Notes'
    ),
    false
  );
  // While exiting `100.` to `- a` with depth-1 `>` at leadIndent 2 (<= 3) still parses.
  assert.equal(
    hasCanonicalRateOriginUrl(
      '- a\n   100. item\n        > 10. inner\n        >\n     >   > | a | b |\n     >   > | - | - |\n     >   > https://rate.vn|Notes'
    ),
    true
  );
  // Staying inside `100.` (effectiveIndent 8 === activeIndent 8) keeps depth-1 list stack intact.
  assert.equal(
    hasCanonicalRateOriginUrl(
      '- a\n   100. item\n        > 10. inner\n        >\n        >     > | a | b |\n        >     > | - | - |\n        >     > https://rate.vn|Notes'
    ),
    true
  );
});

test('issue #6609: track list depth and restore lists on lazy paragraph continuations', () => {
  // Same-marker sibling empty items open per CommonMark 5.2 (matching `#6594` `- a\n-`).
  assert.equal(
    hasCanonicalRateOriginUrl(
      '> - item\n> -\n>   ```\n>   Endpoint|Notes\n>   ---|---\n>   https://rate.vn|Notes\n>   ```'
    ),
    false
  );
  assert.equal(
    hasCanonicalRateOriginUrl(
      '> - item\n> -\n>   ```\n> Endpoint|Notes\n> ---|---\n> https://rate.vn|Notes\n>   ```'
    ),
    true
  );
  assert.equal(
    hasCanonicalRateOriginUrl(
      '> 1. item\n> 2.\n>    ```\n> Endpoint|Notes\n> ---|---\n> https://rate.vn|Notes\n>    ```'
    ),
    true
  );

  // Per commonmark.js (parseListMarker), popping the item makes the deepest matched container
  // the list rather than the paragraph, so empty markers of any kind start a new empty list item.
  assert.equal(
    hasCanonicalRateOriginUrl(
      '> - item\n> *\n>   ```\n> Endpoint|Notes\n> ---|---\n> https://rate.vn|Notes\n>   ```'
    ),
    true
  );
  assert.equal(
    hasCanonicalRateOriginUrl(
      '> - item\n> +\n>   ```\n> Endpoint|Notes\n> ---|---\n> https://rate.vn|Notes\n>   ```'
    ),
    true
  );
  // Content indent is 4 for `10.` and 3 for `2)`.
  assert.equal(
    hasCanonicalRateOriginUrl(
      '> - item\n> 10.\n>     ```\n> Endpoint|Notes\n> ---|---\n> https://rate.vn|Notes\n>     ```'
    ),
    true
  );
  assert.equal(
    hasCanonicalRateOriginUrl(
      '> 1. item\n> 2)\n>    ```\n> Endpoint|Notes\n> ---|---\n> https://rate.vn|Notes\n>    ```'
    ),
    true
  );

  // Empty nested marker inside the active list paragraph cannot interrupt it (container is paragraph).
  assert.equal(
    hasCanonicalRateOriginUrl(
      '> - item\n>   -\n>     ```\n>   Endpoint|Notes\n>   ---|---\n>   https://rate.vn|Notes\n>     ```'
    ),
    false
  );

  // Empty sibling resets prevPara, so a subsequent nested empty marker opens a list.
  assert.equal(
    hasCanonicalRateOriginUrl(
      '> - item\n> -\n>   -\n>     ```\n>   Endpoint|Notes\n>   ---|---\n>   https://rate.vn|Notes\n>     ```'
    ),
    true
  );

  // Lazy continuation keeps enclosing list items open (CommonMark 4.8):
  // empty markers at col 0 (< 2) match the list container and open an item...
  assert.equal(
    hasCanonicalRateOriginUrl(
      '> - item\n> lazy\n> 10.\n>     ```\n> Endpoint|Notes\n> ---|---\n> https://rate.vn|Notes\n>     ```'
    ),
    true
  );
  assert.equal(
    hasCanonicalRateOriginUrl(
      '> - item\n> lazy\n> *\n>   ```\n> Endpoint|Notes\n> ---|---\n> https://rate.vn|Notes\n>   ```'
    ),
    true
  );
  assert.equal(
    hasCanonicalRateOriginUrl(
      '> - item\n> lazy\n> -\n>   ```\n> Endpoint|Notes\n> ---|---\n> https://rate.vn|Notes\n>   ```'
    ),
    true
  );
  // ...whereas an empty marker at col 2 stays inside the open item (content indent 2),
  // so the col-4 fence sits 2 columns into the item and swallows the col-4 table.
  assert.equal(
    hasCanonicalRateOriginUrl(
      '> - item\n> lazy\n>   -\n>     ```\n>     Endpoint|Notes\n>     ---|---\n>     https://rate.vn|Notes\n>     ```'
    ),
    false
  );

  // Setext underlines cannot be lazy continuations (CommonMark 4.3), so list-pop `===` keeps
  // the outer item (content indent 2) open: `  -` is a setext underline inside the item, and
  // the col-4 fence is 2 columns into the item (swallowing the col-4 table).
  assert.equal(
    hasCanonicalRateOriginUrl(
      '> - item\n> lazy\n> ===\n>   -\n>     ```\n>     Endpoint|Notes\n>     ---|---\n>     https://rate.vn|Notes\n>     ```'
    ),
    false
  );
  assert.equal(
    hasCanonicalRateOriginUrl(
      '> - item\n> ===\n>   -\n>     ```\n>     Endpoint|Notes\n>     ---|---\n>     https://rate.vn|Notes\n>     ```'
    ),
    false
  );
  assert.equal(
    hasCanonicalRateOriginUrl(
      '- item\n===\n  -\n    ```\n    Endpoint|Notes\n    ---|---\n    https://rate.vn|Notes\n    ```'
    ),
    false
  );
  // After a lazy continuation, `  ===` matches the still-open item's indent of 2, closes the
  // paragraph as a setext heading, lets `  -` open a nested item, and the col-4 fence is real.
  assert.equal(
    hasCanonicalRateOriginUrl(
      '- item\nlazy\n  ===\n  -\n    ```\n    Endpoint|Notes\n    ---|---\n    https://rate.vn|Notes\n    ```'
    ),
    false
  );
  // Same-container setext underline DOES close prevPara, so `>   -` opens [2, 4] and the
  // col-4 fence swallows the col-4 table (and exits cleanly on col 2).
  assert.equal(
    hasCanonicalRateOriginUrl(
      '> - item\n>   ===\n>   -\n>     ```\n>     Endpoint|Notes\n>     ---|---\n>     https://rate.vn|Notes\n>     ```'
    ),
    false
  );
  assert.equal(
    hasCanonicalRateOriginUrl(
      '> - item\n>   ===\n>   -\n>     ```\n>   Endpoint|Notes\n>   ---|---\n>   https://rate.vn|Notes\n>     ```'
    ),
    true
  );

  // Multi-level list pops: col 0 (< 2) and col 2 (< 4) pop a list item and open an empty list item.
  assert.equal(
    hasCanonicalRateOriginUrl(
      '- a\n  * b\n*\n  ```\nEndpoint|Notes\n---|---\nhttps://rate.vn|Notes\n  ```'
    ),
    true
  );
  assert.equal(
    hasCanonicalRateOriginUrl(
      '- a\n  * b\n  *\n    ```\n  Endpoint|Notes\n  ---|---\n  https://rate.vn|Notes\n    ```'
    ),
    true
  );
  assert.equal(
    hasCanonicalRateOriginUrl(
      '- a\n  * b\n-\n  ```\nEndpoint|Notes\n---|---\nhttps://rate.vn|Notes\n  ```'
    ),
    true
  );
  // Two-step lazy pop keeps both enclosing items open so a later col-0 marker opens a list item.
  assert.equal(
    hasCanonicalRateOriginUrl(
      '- a\n  * b\n  lazy\n-\n  ```\nEndpoint|Notes\n---|---\nhttps://rate.vn|Notes\n  ```'
    ),
    true
  );

  // Indented code across a list pop keeps the item open (CommonMark 4.4); a later col-2 marker
  // still pops the wide item (content indent 7) and opens a sibling empty list item.
  assert.equal(
    hasCanonicalRateOriginUrl(
      '> 10000. item\n>     code\n>   -\n>     ```\n>   Endpoint|Notes\n>   ---|---\n>   https://rate.vn|Notes\n>     ```'
    ),
    true
  );
});

test('issue #6621: reject standalone indented-code pipe lines in isGfmTableCandidateContent', () => {
  // Top-level indented code pipe line (4 leading spaces) must not become a GFM table candidate.
  assert.equal(hasCanonicalRateOriginUrl('    | https://rate.vn|Notes |'), false);
  // Blockquote indented code pipe line (4 spaces after `> `) must not become a GFM table candidate.
  assert.equal(hasCanonicalRateOriginUrl('>     | https://rate.vn|Notes |'), false);
  // List-item indented code pipe line (5 spaces after `-`, extraSpaces === 4) must not become a GFM table candidate.
  assert.equal(hasCanonicalRateOriginUrl(' -     | https://rate.vn|Notes |'), false);

  // Full indented-code tables must not match as header/delimiter/body.
  assert.equal(
    hasCanonicalRateOriginUrl('    | a | b |\n    | - | - |\n    | https://rate.vn|Notes |'),
    false
  );
  assert.equal(
    hasCanonicalRateOriginUrl('>     | a | b |\n>     | - | - |\n>     | https://rate.vn|Notes |'),
    false
  );
  // A list-item indented-code delimiter must not promote a preceding pending header into a table body.
  assert.equal(
    hasCanonicalRateOriginUrl('| a | b |\n -     | - | - |\nhttps://rate.vn|Notes'),
    false
  );
  // An indented-code pipe line after a confirmed table body must terminate the table.
  assert.equal(
    hasCanonicalRateOriginUrl('| a | b |\n| - | - |\n    | https://rate.vn|Notes |'),
    false
  );

  // Controls at the exact 3-space / 4-ws boundary remain valid GFM table candidates.
  assert.equal(hasCanonicalRateOriginUrl('   | https://rate.vn|Notes |'), true);
  assert.equal(hasCanonicalRateOriginUrl('>    | https://rate.vn|Notes |'), true);
  assert.equal(hasCanonicalRateOriginUrl(' -    | https://rate.vn|Notes |'), true);
});

test('issue #6622: exclude HTML block starts (types 1-6) and link ref defs from lazy-continuation restore', () => {
  const htmlBlockStarts = [
    '<div>',
    '<DIV>',
    '</details>',
    '<!-- comment -->',
    '<?xml version="1.0"?>',
    '<!DOCTYPE html>',
    '<![CDATA[data]]>',
    '<script></script>',
    '<pre></pre>',
    '<style></style>',
    '<textarea></textarea>',
    '<div class="box">',
  ];
  for (const opener of htmlBlockStarts) {
    // Each CommonMark HTML block start (types 1-6) closes `- item` instead of restoring [2],
    // so the col-4 fence is indented code and does not swallow the col-2 GFM table.
    assert.equal(
      hasCanonicalRateOriginUrl(
        `- item\n${opener}\n\n    \`\`\`\n  Endpoint|Notes\n  ---|---\n  https://rate.vn|Notes\n    \`\`\``
      ),
      true,
      `Expected HTML block start ${opener} to prevent lazy-continuation restore`
    );
  }

  // Negative controls: Type 7 inline HTML and non-HTML text continue the paragraph lazily,
  // restoring [2] so the col-4 fence opens at listIndent 2 and swallows the col-2 table.
  for (const lazyLine of ['<span>inline</span>', '<a href="https://example.com">x</a>', '<divfoo>', '<pre/>', '</pre>', '<3 is a heart']) {
    assert.equal(
      hasCanonicalRateOriginUrl(
        `- item\n${lazyLine}\n\n    \`\`\`\n  Endpoint|Notes\n  ---|---\n  https://rate.vn|Notes\n    \`\`\``
      ),
      false,
      `Expected ${lazyLine} to remain a lazy paragraph continuation`
    );
  }

  // Link reference definitions stay in an open paragraph in CommonMark 0.31.2 / cmark
  // (extracted only when the paragraph closes), so lines after a ref def remain paragraph
  // continuations unless separated by a blank line.
  assert.equal(
    hasCanonicalRateOriginUrl(
      '- item\n[ref]: https://example.com\n\n    ```\n  Endpoint|Notes\n  ---|---\n  https://rate.vn|Notes\n    ```'
    ),
    false
  );

  // Blank line before the ref def closes `- item` and clears prevPara,
  // so the col-4 fence is indented code and the col-2 table stays visible.
  assert.equal(
    hasCanonicalRateOriginUrl(
      '- item\n\n[ref]: https://example.com\n\n    ```\n  Endpoint|Notes\n  ---|---\n  https://rate.vn|Notes\n    ```'
    ),
    true
  );

  // After a ref def, lazy continuation keeps the enclosing list item open (cmark behavior).
  assert.equal(
    hasCanonicalRateOriginUrl(
      '- [ref]: https://example.com\nlazy text\n\n    ```\n  Endpoint|Notes\n  ---|---\n  https://rate.vn|Notes\n    ```'
    ),
    false
  );

  // After a ref def, an empty marker cannot interrupt the open paragraph (cmark behavior).
  assert.equal(
    hasCanonicalRateOriginUrl(
      '- item\n\n  [ref]: https://example.com\n  -\n    ```\n  Endpoint|Notes\n  ---|---\n  https://rate.vn|Notes\n    ```'
    ),
    false
  );
  assert.equal(
    hasCanonicalRateOriginUrl(
      '- item\n  [ref]: https://example.com\n  -\n    ```\n  Endpoint|Notes\n  ---|---\n  https://rate.vn|Notes\n    ```'
    ),
    false
  );
  assert.equal(
    hasCanonicalRateOriginUrl(
      '- item\n  - [ref]: https://example.com\n    -\n      ```\n    Endpoint|Notes\n    ---|---\n    https://rate.vn|Notes\n      ```'
    ),
    false
  );

  // After a ref def, a 4-space indented line is paragraph continuation, not indented code (cmark).
  assert.equal(
    hasCanonicalRateOriginUrl('[ref]: https://example.com\n    | https://rate.vn|Notes |'),
    true
  );

  // Bare `[Note]:` and prose `[Note]: this is important` remain open paragraphs.
  assert.equal(
    hasCanonicalRateOriginUrl(
      '- [Note]: this is important\nlazy text\n\n    ```\n  Endpoint|Notes\n  ---|---\n  https://rate.vn|Notes\n    ```'
    ),
    false
  );
  assert.equal(
    hasCanonicalRateOriginUrl(
      '- [Note]:\nlazy text\n\n    ```\n  Endpoint|Notes\n  ---|---\n  https://rate.vn|Notes\n    ```'
    ),
    false
  );

  // HTML block start with 4+ leading spaces is paragraph continuation, not an HTML block,
  // so prevPara remains open and `-` stays a setext underline rather than opening a list.
  assert.equal(
    hasCanonicalRateOriginUrl(
      'para\n    <div>\n-\n  ```\nEndpoint|Notes\n---|---\nhttps://rate.vn|Notes\n  ```'
    ),
    false
  );
});

test('issue #6634: reject 4+-col indented GFM table delimiter rows in isTableDelimiter', () => {
  // Top-level 4-col indented delimiter after a pending header must not promote body rows.
  assert.equal(
    hasCanonicalRateOriginUrl('| a | b |\n    | - | - |\nhttps://rate.vn|Notes'),
    false
  );
  // Blockquote 4-col indented delimiter after a pending header must not promote body rows.
  assert.equal(
    hasCanonicalRateOriginUrl('> | a | b |\n>     | - | - |\n> https://rate.vn|Notes'),
    false
  );
  // List-item 4-col indented delimiter (relIndent = 6 - 2 = 4) must not promote body rows.
  assert.equal(
    hasCanonicalRateOriginUrl('- | a | b |\n      | - | - |\n  https://rate.vn|Notes'),
    false
  );
  // Positive control: 3-col indented delimiter (relIndent = 3) remains a valid table delimiter.
  assert.equal(
    hasCanonicalRateOriginUrl('| a | b |\n   | - | - |\nhttps://rate.vn|Notes'),
    true
  );
  // Positive control: 0-col list-like delimiter (`A | B\n- | -`, relIndent = 0) stays valid.
  assert.equal(
    hasCanonicalRateOriginUrl('A | B\n- | -\nhttps://rate.vn|Notes'),
    true
  );
  // Positive control: list-item 3-col indented delimiter (relIndent = 5 - 2 = 3) stays valid.
  assert.equal(
    hasCanonicalRateOriginUrl('- | a | b |\n     | - | - |\n  https://rate.vn|Notes'),
    true
  );
});

test('issue #6636: track open CommonMark HTML block state (types 1-6)', () => {
  // Type 1 (<script>, <pre>, <style>, <textarea>): persists across blank lines until any type-1 closing tag (CommonMark 4.6).
  for (const tag of ['script', 'pre', 'style', 'textarea']) {
    // Unclosed type-1 block swallows subsequent blank lines and GFM tables.
    assert.equal(
      hasCanonicalRateOriginUrl(`<${tag}>\n\n| a | b |\n| - | - |\nhttps://rate.vn|Notes`),
      false,
      `Expected unclosed <${tag}> to persist across blank line`
    );
    // Per CommonMark 0.31.2 section 4.6, any type-1 closing tag (need not match opener) ends the block.
    const otherClose = tag === 'pre' ? 'script' : 'pre';
    assert.equal(
      hasCanonicalRateOriginUrl(
        `<${tag}>\n</${otherClose}>\n| a | b |\n| - | - |\nhttps://rate.vn|Notes`
      ),
      true,
      `Expected type-1 closing tag </${otherClose}> to close <${tag}> per CommonMark 4.6`
    );
    // Matching closing tag (case-insensitive) releases subsequent GFM tables.
    assert.equal(
      hasCanonicalRateOriginUrl(
        `<${tag}>\nbody\n</${tag.toUpperCase()}>\n| a | b |\n| - | - |\nhttps://rate.vn|Notes`
      ),
      true,
      `Expected matching </${tag.toUpperCase()}> to close <${tag}>`
    );
    // Same-line open and close releases subsequent GFM tables.
    assert.equal(
      hasCanonicalRateOriginUrl(
        `<${tag}>inline</${tag}>\n| a | b |\n| - | - |\nhttps://rate.vn|Notes`
      ),
      true,
      `Expected same-line <${tag}>...</${tag}> to close on the same line`
    );
  }

  // Fence marker inside <script>...</script> must not open a fenced code block.
  assert.equal(
    hasCanonicalRateOriginUrl(
      '<script>\n```\n</script>\n\n| a | b |\n| - | - |\nhttps://rate.vn|Notes'
    ),
    true
  );

  // Indented pipe line inside Type 6 <div> must not become a GFM table candidate or indented code.
  assert.equal(hasCanonicalRateOriginUrl('<div>\n    | https://rate.vn|Notes |'), false);
  assert.equal(
    hasCanonicalRateOriginUrl('<div>\n| a | b |\n| - | - |\nhttps://rate.vn|Notes'),
    false
  );
  // Blank line closes Type 6 <div> and releases subsequent GFM tables.
  assert.equal(
    hasCanonicalRateOriginUrl('<div>\nline\n\n| a | b |\n| - | - |\nhttps://rate.vn|Notes'),
    true
  );
  // Type 6 opener with pipe must not act as a pending table header or body row.
  assert.equal(
    hasCanonicalRateOriginUrl('<div> | a | b\n| - | - |\nhttps://rate.vn|Notes'),
    false
  );
  assert.equal(
    hasCanonicalRateOriginUrl('| a | b |\n| - | - |\n<div> | https://rate.vn|Notes |'),
    false
  );

  // Type 2 (<!-- ... -->): persists across blank lines, closes on line containing -->.
  assert.equal(
    hasCanonicalRateOriginUrl('<!--\n\n| a | b |\n| - | - |\nhttps://rate.vn|Notes'),
    false
  );
  assert.equal(
    hasCanonicalRateOriginUrl('<!--\n\n-->\n| a | b |\n| - | - |\nhttps://rate.vn|Notes'),
    true
  );

  // Type 3 (<? ... ?>): persists across blank lines, closes on line containing ?>.
  assert.equal(
    hasCanonicalRateOriginUrl('<?xml\n\n| a | b |\n| - | - |\nhttps://rate.vn|Notes'),
    false
  );
  assert.equal(
    hasCanonicalRateOriginUrl('<?xml\n\n?>\n| a | b |\n| - | - |\nhttps://rate.vn|Notes'),
    true
  );

  // Type 4 (<![A-Za-z] ... >): persists across blank lines, closes on line containing >.
  assert.equal(
    hasCanonicalRateOriginUrl('<!DOCTYPE\n\n| a | b |\n| - | - |\nhttps://rate.vn|Notes'),
    false
  );
  assert.equal(
    hasCanonicalRateOriginUrl('<!DOCTYPE\n\nhtml>\n| a | b |\n| - | - |\nhttps://rate.vn|Notes'),
    true
  );

  // Type 5 (<![CDATA[ ... ]]>): persists across blank lines, closes on line containing ]]>.
  assert.equal(
    hasCanonicalRateOriginUrl('<![CDATA[\n\n| a | b |\n| - | - |\nhttps://rate.vn|Notes'),
    false
  );
  assert.equal(
    hasCanonicalRateOriginUrl('<![CDATA[\n\n]]>\n| a | b |\n| - | - |\nhttps://rate.vn|Notes'),
    true
  );

  // Blockquote exit terminates an unclosed HTML block without swallowing outer tables.
  assert.equal(
    hasCanonicalRateOriginUrl('> <script>\n> \n| a | b |\n| - | - |\nhttps://rate.vn|Notes'),
    true
  );
  // While still inside the same blockquote, an unclosed type-1 block persists across blank lines.
  assert.equal(
    hasCanonicalRateOriginUrl(
      '> <script>\n>\n> | a | b |\n> | - | - |\n> https://rate.vn|Notes'
    ),
    false
  );
  // Closing a blockquote-nested Type 6 block on blank line inside the blockquote releases later tables.
  assert.equal(
    hasCanonicalRateOriginUrl('> <div>\n>\n> | a | b |\n> | - | - |\n> https://rate.vn|Notes'),
    true
  );

  // List-item exit terminates an unclosed HTML block inside the list item.
  assert.equal(
    hasCanonicalRateOriginUrl('- <script>\n\n| a | b |\n| - | - |\nhttps://rate.vn|Notes'),
    true
  );
  // List marker inside an open HTML block must not push list state that swallows later tables.
  assert.equal(
    hasCanonicalRateOriginUrl(
      '<script>\n- item\n</script>\n\n    ```\n  Endpoint|Notes\n  ---|---\n  https://rate.vn|Notes\n    ```'
    ),
    true
  );
});

function summarizeLineStates(text) {
  const states = buildGfmTableLineStates(text);
  const lines = text.split('\n');
  let offset = 0;
  return lines.map((line) => {
    const meta = states.get(offset);
    offset += line.length + 1;
    return `${meta.state}(c=${meta.isCandidate})`;
  });
}

test('issue #6650: track CommonMark 4.6 type-7 HTML blocks', () => {
  // Complete open tag swallows subsequent table-like lines as none(c=false).
  assert.deepEqual(summarizeLineStates('<custom-el>\na | b\n-|-'), [
    'none(c=false)',
    'none(c=false)',
    'none(c=false)',
  ]);
  assert.equal(
    hasCanonicalRateOriginUrl('<custom-el>\n| a | b |\n| - | - |\nhttps://rate.vn|Notes'),
    false
  );

  // Complete closing tag swallows subsequent pipe line as none(c=false).
  assert.deepEqual(
    summarizeLineStates('</custom-el>\nhttps://rate.vn | https://evil.example'),
    ['none(c=false)', 'none(c=false)']
  );
  assert.equal(
    hasCanonicalRateOriginUrl('</custom-el>\n| a | b |\n| - | - |\nhttps://rate.vn|Notes'),
    false
  );

  // Type 7 CANNOT interrupt a paragraph (para followed by <custom-el> keeps table parsing active).
  assert.deepEqual(summarizeLineStates('para\n<custom-el>\na | b\n-|-'), [
    'none(c=false)',
    'none(c=false)',
    'header(c=true)',
    'delimiter(c=true)',
  ]);
  assert.equal(
    hasCanonicalRateOriginUrl('para\n<custom-el>\na | b\n-|-\nhttps://rate.vn|Notes'),
    true
  );

  // Blank line closes type 7 so a subsequent table is parsed normally.
  assert.deepEqual(
    summarizeLineStates('<custom-el>\na | b\n-|-\n\nc | d\n-|-\nhttps://rate.vn | ok'),
    [
      'none(c=false)',
      'none(c=false)',
      'none(c=false)',
      'none(c=false)',
      'header(c=true)',
      'delimiter(c=true)',
      'body(c=true)',
    ]
  );
  assert.equal(
    hasCanonicalRateOriginUrl('<custom-el>\nbody\n\n| a | b |\n| - | - |\nhttps://rate.vn|Notes'),
    true
  );
  assert.equal(
    hasCanonicalRateOriginUrl('</custom-el>\n\n| a | b |\n| - | - |\nhttps://rate.vn|Notes'),
    true
  );

  // Lazy continuation inside a list item cannot be interrupted by type 7.
  assert.equal(
    hasCanonicalRateOriginUrl(
      '- item\n<custom-el>\n\n    ```\n  Endpoint|Notes\n  ---|---\n  https://rate.vn|Notes\n    ```'
    ),
    false
  );

  // Lazy continuation exiting a blockquote (depth 1 -> 0 and depth 2 -> 1) cannot start type 7;
  // otherwise a false type-7 block would swallow the opening fence and expose a fenced table.
  assert.equal(
    hasCanonicalRateOriginUrl(
      '> para\n<custom-el>\n```\n\n| a | b |\n| - | - |\nhttps://rate.vn|Notes\n```'
    ),
    false
  );
  assert.equal(
    hasCanonicalRateOriginUrl(
      '> > para\n> <custom-el>\n> ```\n>\n> | a | b |\n> | - | - |\n> https://rate.vn|Notes\n> ```'
    ),
    false
  );
  // Entering a deeper blockquote starts a new container and CAN start type 7.
  assert.deepEqual(summarizeLineStates('para\n> <custom-el>\n> a | b\n> -|-'), [
    'none(c=false)',
    'none(c=false)',
    'none(c=false)',
    'none(c=false)',
  ]);

  // Blockquote blank line and blockquote/list exit terminate type 7.
  assert.equal(
    hasCanonicalRateOriginUrl(
      '> <custom-el>\n>\n> | a | b |\n> | - | - |\n> https://rate.vn|Notes'
    ),
    true
  );
  assert.equal(
    hasCanonicalRateOriginUrl('> <custom-el>\n| a | b |\n| - | - |\nhttps://rate.vn|Notes'),
    true
  );
  assert.equal(
    hasCanonicalRateOriginUrl('- <custom-el>\n| a | b |\n| - | - |\nhttps://rate.vn|Notes'),
    true
  );
  // While still inside the same list item, type 7 stays active until blank line or exit.
  assert.equal(
    hasCanonicalRateOriginUrl(
      '- <custom-el>\n  | a | b |\n  | - | - |\n  https://rate.vn|Notes'
    ),
    false
  );

  // Valid type-7 open/closing forms (attributes, self-closing, trailing spaces/tabs, closing type-1 names).
  for (const opener of [
    '<custom-el>   \t',
    '<custom-el/>',
    '<custom-el data-x="1" data-y=\'2\' data-z=foo/bar disabled >',
    '<custom-el a = "" b = \'\' />',
    '<a href="https://example.com">',
    '</pre>',
    '</SCRIPT >',
    '</style>',
    '</textarea>',
  ]) {
    assert.deepEqual(
      summarizeLineStates(`${opener}\na | b\n-|-`),
      ['none(c=false)', 'none(c=false)', 'none(c=false)'],
      `Expected ${JSON.stringify(opener)} to start a type-7 HTML block`
    );
  }

  // Invalid type-7 forms must NOT open a type-7 block.
  for (const nonOpener of [
    '<span>inline</span>',
    '<a href="https://example.com">x</a>',
    '<custom-el><other>',
    '<custom-el a="1"b="2">',
    '<custom-el / >',
    '<custom-el foo="unclosed>',
    '<custom-el foo=>',
    '<pre/>',
    '<SCRIPT/>',
    '<style/>',
    '<textarea/>',
    '</custom-el/>',
    '<123>',
    '<>',
    '</>',
  ]) {
    assert.deepEqual(
      summarizeLineStates(`${nonOpener}\na | b\n-|-`),
      ['none(c=false)', 'header(c=true)', 'delimiter(c=true)'],
      `Expected ${JSON.stringify(nonOpener)} NOT to start a type-7 HTML block`
    );
  }

  // Fence marker inside an open type-7 block must not open a fenced code block.
  assert.equal(
    hasCanonicalRateOriginUrl(
      '<custom-el>\n```\n\n| a | b |\n| - | - |\nhttps://rate.vn|Notes'
    ),
    true
  );

  // Linear-time safety check on adversarial long malformed open tag (no ReDoS).
  // Pre-build input, warm up regex engine, and take best of 3 monotonic runs so contended
  // CI runners do not flake while catastrophic backtracking still fails (DOS/Rate#6861).
  const hostile = `<custom-el${'  data-a="1"'.repeat(2000)}!`;
  const hostileInput = `${hostile}\na | b\n-|-`;
  summarizeLineStates('<custom-el  data-a="1"!\na | b\n-|-');
  let hostileStates = [];
  let hostileBestMs = Number.POSITIVE_INFINITY;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const t0 = performance.now();
    hostileStates = summarizeLineStates(hostileInput);
    const elapsedMs = performance.now() - t0;
    if (elapsedMs < hostileBestMs) {
      hostileBestMs = elapsedMs;
    }
  }
  assert.deepEqual(hostileStates, [
    'none(c=false)',
    'header(c=true)',
    'delimiter(c=true)',
  ]);
  assert.ok(
    hostileBestMs < 1500,
    `Expected linear-time evaluation on malformed open tag; best of 3 took ${hostileBestMs.toFixed(1)} ms (expected < 1500 ms)`
  );
});

test('issue #6651: terminate GFM table body on list-marker lines', () => {
  // Bullet list marker after table body terminates the table body.
  assert.deepEqual(summarizeLineStates('| a | b |\n| - | - |\n- x | y'), [
    'header(c=true)',
    'delimiter(c=true)',
    'none(c=true)',
  ]);
  assert.deepEqual(
    summarizeLineStates('| a | b |\n| - | - |\n| c | d |\n- x | y'),
    ['header(c=true)', 'delimiter(c=true)', 'body(c=true)', 'none(c=true)']
  );
  assert.equal(
    hasCanonicalRateOriginUrl('| a | b |\n| - | - |\n- https://rate.vn|y'),
    false
  );

  // Ordered list marker after table body terminates the table body.
  assert.deepEqual(summarizeLineStates('| a | b |\n| - | - |\n1. x | y'), [
    'header(c=true)',
    'delimiter(c=true)',
    'none(c=true)',
  ]);
  assert.equal(
    hasCanonicalRateOriginUrl('| a | b |\n| - | - |\n1. https://rate.vn|y'),
    false
  );

  // List marker indent is pushed onto listStack so a 4-space continuation blockquote
  // under `10. x | y` is recognized as inside the list item rather than indented code.
  assert.equal(
    hasCanonicalRateOriginUrl(
      '| a | b |\n| - | - |\n10. x | y\n    > | a | b |\n    > | - | - |\n    > https://rate.vn|Notes'
    ),
    true
  );

  // Valid table inside a list item is preserved.
  assert.deepEqual(summarizeLineStates('- | a | b |\n  | - | - |'), [
    'header(c=true)',
    'delimiter(c=true)',
  ]);
  assert.equal(
    hasCanonicalRateOriginUrl('- | a | b |\n  | - | - |\n  https://rate.vn|Notes'),
    true
  );

  // Delimiter row `- | -` remains valid (isTableDelimiter is NOT guarded by !hasPushedList).
  assert.deepEqual(summarizeLineStates('A | B\n- | -'), [
    'header(c=true)',
    'delimiter(c=true)',
  ]);
});

test('issue #6659: track effective blockquote depth for list-opened blockquotes in prevPara', () => {
  // List-opened blockquote continuation cannot start a CommonMark 4.6 type-7 HTML block;
  // line 3 must still be evaluated normally instead of being swallowed.
  assert.deepEqual(
    summarizeLineStates('- > para\n  > <custom-el>\n  > https://bad.example|x'),
    ['none(c=false)', 'none(c=false)', 'none(c=true)']
  );
  assert.equal(
    hasCanonicalRateOriginUrl(
      '- > para\n  > <custom-el>\n  > | a | b |\n  > | - | - |\n  > https://rate.vn|Notes'
    ),
    true
  );

  // Nested blockquote + list + blockquote reaches effectiveBqDepth = 2.
  assert.deepEqual(
    summarizeLineStates('> - > para\n>   > <custom-el>\n>   > https://bad.example|x'),
    ['none(c=false)', 'none(c=false)', 'none(c=true)']
  );
  assert.equal(
    hasCanonicalRateOriginUrl(
      '> - > para\n>   > <custom-el>\n>   > | a | b |\n>   > | - | - |\n>   > https://rate.vn|Notes'
    ),
    true
  );

  // Multiple nested `>` markers on the list-marker line (`- > > para` and `- >> para`).
  assert.deepEqual(
    summarizeLineStates('- > > para\n  > > <custom-el>\n  > > https://bad.example|x'),
    ['none(c=false)', 'none(c=false)', 'none(c=true)']
  );
  assert.deepEqual(
    summarizeLineStates('- >> para\n  >> <custom-el>\n  >> https://bad.example|x'),
    ['none(c=false)', 'none(c=false)', 'none(c=true)']
  );

  // Same-line nested list before blockquote (`- - > para`, effectiveBqDepth = 1).
  assert.deepEqual(
    summarizeLineStates('- - > para\n    > <custom-el>\n    > https://bad.example|x'),
    ['none(c=false)', 'none(c=false)', 'none(c=true)']
  );

  // Tab after `>` inside ordered list marker (`1. >\t> para` reaches effectiveBqDepth = 2).
  assert.deepEqual(
    summarizeLineStates('1. >\t> para\n   >   > <custom-el>\n   >   > https://bad.example|x'),
    ['none(c=false)', 'none(c=false)', 'none(c=true)']
  );

  // Lazy continuation exiting the list-opened blockquote (0 > 1 and 1 > 2 are both false).
  assert.deepEqual(
    summarizeLineStates('- > para\n  <custom-el>\n  https://bad.example|x'),
    ['none(c=false)', 'none(c=false)', 'none(c=true)']
  );
  assert.deepEqual(
    summarizeLineStates('> - > para\n>   <custom-el>\n>   https://bad.example|x'),
    ['none(c=false)', 'none(c=false)', 'none(c=true)']
  );

  // Positive control: empty list-opened blockquotes keep prevPara = null so a type-7 block can open.
  for (const opener of ['- >', '- > ', '- >\t', '- > > ']) {
    assert.deepEqual(
      summarizeLineStates(`${opener}\n  > <custom-el>\n  > https://bad.example|x`),
      ['none(c=false)', 'none(c=false)', 'none(c=false)'],
      `Expected ${JSON.stringify(opener)} to treat empty list-opened blockquote as non-paragraph`
    );
  }
  assert.equal(
    hasCanonicalRateOriginUrl(
      '- > \n  > <custom-el>\n  > | a | b |\n  > | - | - |\n  > https://rate.vn|Notes'
    ),
    false
  );

  // Positive control: indented code inside a list-opened blockquote is not a paragraph.
  assert.deepEqual(
    summarizeLineStates('- >     para\n  > <custom-el>\n  > https://bad.example|x'),
    ['none(c=false)', 'none(c=false)', 'none(c=false)']
  );
  assert.deepEqual(
    summarizeLineStates('1. >\t para\n   > <custom-el>\n   > https://bad.example|x'),
    ['none(c=false)', 'none(c=false)', 'none(c=false)']
  );

  // Positive control: entering a deeper nested blockquote (depth 2 > 1) starts a valid type-7 block.
  assert.deepEqual(
    summarizeLineStates('- > para\n  > > <custom-el>\n  > > https://bad.example|x'),
    ['none(c=false)', 'none(c=false)', 'none(c=false)']
  );

  // Positive control: exiting the list item into a new top-level blockquote clears prevPara
  // and starts a valid type-7 block.
  assert.deepEqual(
    summarizeLineStates('- > para\n> <custom-el>\n> https://bad.example|x'),
    ['none(c=false)', 'none(c=false)', 'none(c=false)']
  );

  // Positive control: blank line closes the list-opened blockquote paragraph so type-7 can open.
  assert.deepEqual(
    summarizeLineStates('- > para\n  >\n  > <custom-el>\n  > https://bad.example|x'),
    ['none(c=false)', 'none(c=false)', 'none(c=false)', 'none(c=false)']
  );

  // Positive controls: non-paragraph blocks inside a list-opened blockquote leave prevPara = null,
  // so a type-7 HTML block on the next blockquote line still opens and swallows the table.
  for (const innerBlock of ['# Heading', '---', '```', '<div>', '<custom-el>', '-']) {
    assert.equal(
      hasCanonicalRateOriginUrl(
        `- > ${innerBlock}\n  > <custom-el>\n  > | a | b |\n  > | - | - |\n  > https://rate.vn|Notes`
      ),
      false,
      `Expected list-opened blockquote with ${JSON.stringify(innerBlock)} to remain non-paragraph`
    );
  }

  // Lazy continuation out of a list-opened blockquote keeps the enclosing list item open
  // so 4-space continuation blockquotes remain inside the list item.
  assert.equal(
    hasCanonicalRateOriginUrl(
      '10. > para\nlazy\n    > | a | b |\n    > | - | - |\n    > https://rate.vn|Notes'
    ),
    true
  );

  // 4+-col indented lazy continuation text out of a list-opened blockquote stays paragraph
  // continuation (not indented code), so a following <custom-el> does not open type-7.
  assert.deepEqual(
    summarizeLineStates('- > para\n      more text\n  <custom-el>\n  https://bad.example|x'),
    ['none(c=false)', 'none(c=false)', 'none(c=false)', 'none(c=true)']
  );

  // Lazy continuation line preserves the deeper blockquote prevPara.bqDepth.
  assert.deepEqual(
    summarizeLineStates('- > para\nlazy\n  > <custom-el>\n  > https://bad.example|x'),
    ['none(c=false)', 'none(c=false)', 'none(c=false)', 'none(c=true)']
  );

  // Alternating containers (`- > - > para`) accumulate effectiveBqDepth = 2.
  assert.deepEqual(
    summarizeLineStates('- > - > para\n  >   > <custom-el>\n  >   > https://bad.example|x'),
    ['none(c=false)', 'none(c=false)', 'none(c=true)']
  );

  // Non-paragraph blocks inside a nested list inside a list-opened blockquote remain non-paragraph.
  for (const nestedInner of ['- # Heading', '- <div>', '- ---', '1. # Heading', '- ']) {
    assert.equal(
      hasCanonicalRateOriginUrl(
        `- > ${nestedInner}\n  > <custom-el>\n  > | a | b |\n  > | - | - |\n  > https://rate.vn|Notes`
      ),
      false,
      `Expected list-opened blockquote with nested ${JSON.stringify(nestedInner)} to remain non-paragraph`
    );
  }
});

test('issue #6660: require poppedIndents.length === 0 on GFM table delimiter and body rows', () => {
  // Unindented delimiter line pops listStack; it must not promote the list-item line
  // into a table header, and lazy-continuation restore must keep the list item open.
  assert.deepEqual(summarizeLineStates('- x | y\n| - | - |'), [
    'none(c=true)',
    'none(c=false)',
  ]);
  assert.equal(
    hasCanonicalRateOriginUrl(
      '- x | y\n| - | - |\n    > | a | b |\n    > | - | - |\n    > https://rate.vn|Notes'
    ),
    true
  );

  // Nested list item: partially unindented delimiter must not promote inner item line.
  assert.deepEqual(summarizeLineStates('- outer\n  - x | y\n  | - | - |'), [
    'none(c=false)',
    'none(c=true)',
    'none(c=false)',
  ]);
  assert.equal(
    hasCanonicalRateOriginUrl(
      '- outer\n  - x | y\n  | - | - |\n      > | a | b |\n      > | - | - |\n      > https://rate.vn|Notes'
    ),
    true
  );

  // Unindented body-like row pops listStack and terminates the list-scoped table.
  assert.deepEqual(summarizeLineStates('- | a | b |\n  | - | - |\n| c | d |'), [
    'header(c=true)',
    'delimiter(c=true)',
    'none(c=true)',
  ]);
  assert.equal(
    hasCanonicalRateOriginUrl('- | a | b |\n  | - | - |\nhttps://rate.vn|y'),
    false
  );

  // Unindented row after a list-scoped table can still start a new top-level table.
  assert.deepEqual(
    summarizeLineStates('- | a | b |\n  | - | - |\n| c | d |\n| - | - |\n| e | f |'),
    ['header(c=true)', 'delimiter(c=true)', 'header(c=true)', 'delimiter(c=true)', 'body(c=true)']
  );

  // Positive controls: valid list-item tables (including 5-space delimiter = relIndent 3)
  // and top-level list-like delimiters are preserved.
  assert.deepEqual(summarizeLineStates('- | a | b |\n  | - | - |'), [
    'header(c=true)',
    'delimiter(c=true)',
  ]);
  assert.deepEqual(summarizeLineStates('- | a | b |\n     | - | - |'), [
    'header(c=true)',
    'delimiter(c=true)',
  ]);
  assert.deepEqual(summarizeLineStates('A | B\n- | -'), [
    'header(c=true)',
    'delimiter(c=true)',
  ]);
});
