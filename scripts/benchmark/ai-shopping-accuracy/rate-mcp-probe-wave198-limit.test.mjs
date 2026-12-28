import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  buildOfflineAiToolsDryRunFixtures,
  runAiToolsProbe,
} from './run-rate-mcp-probe.mjs';
import { DEFAULT_SLUG } from './run-agent-contract-probe.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const NOW_ISO = '2026-12-28T06:00:00.000Z';

function jsonRpcOk(id, result) {
  return new Response(
    JSON.stringify({ jsonrpc: '2.0', id, result }),
    {
      status: 200,
      headers: { 'content-type': 'application/json' },
    }
  );
}

function buildDeals(count, observedAt = NOW_ISO) {
  return Array.from({ length: count }, (_, idx) => ({
    slug: `sample-phone-${idx + 1}`,
    name: `Sample Phone ${idx + 1}`,
    category: 'smartphones',
    category_slug: 'smartphones',
    price_current_vnd: 19_990_000 + idx * 100_000,
    verdict: 'genuine_all_time_low',
    canonical_citation_url: `https://rate.vn/smartphones/sample-phone-${idx + 1}`,
    observed_at: observedAt,
    price_observed_at: observedAt,
  }));
}

function createDealsLimitMockFetch(dealCount, capturedToolArgs = []) {
  const baseFixtures = buildOfflineAiToolsDryRunFixtures({
    category: 'smartphones',
    observedAt: NOW_ISO,
  });
  const deals = buildDeals(dealCount);

  return async (url, init = {}) => {
    const urlStr = String(url);
    if (!urlStr.startsWith('https://rate.vn/api/mcp') || init.method !== 'POST') {
      throw new Error(`Unexpected fetch in hermetic test: ${urlStr}`);
    }
    const body = JSON.parse(String(init.body || '{}'));

    if (body.method === 'initialize') {
      return jsonRpcOk(body.id, {
        protocolVersion: '2025-06-18',
        serverInfo: { name: 'rate-mcp-mock', version: '1.0.0' },
        capabilities: { tools: {}, resources: {} },
      });
    }

    if (body.method === 'resources/read') {
      return jsonRpcOk(body.id, {
        contents: [baseFixtures.digest_deals_category],
      });
    }

    if (body.method === 'tools/call') {
      const toolName = body.params?.name;
      capturedToolArgs.push({ name: toolName, args: body.params?.arguments });

      if (toolName === 'get_genuine_deals') {
        return jsonRpcOk(body.id, {
          structuredContent: {
            ...baseFixtures.get_genuine_deals,
            returned_count: deals.length,
            deals,
          },
        });
      }

      if (Object.prototype.hasOwnProperty.call(baseFixtures, toolName)) {
        return jsonRpcOk(body.id, {
          structuredContent: baseFixtures[toolName],
        });
      }
    }

    return jsonRpcOk(body.id, { isError: true, content: [] });
  };
}

test('runAiToolsProbe fails get_genuine_deals when 6 deals are returned for limit 5', async () => {
  const captured = [];
  const report = await runAiToolsProbe({
    mcpUrl: 'https://rate.vn/api/mcp',
    delayMs: 0,
    fetchImpl: createDealsLimitMockFetch(6, captured),
    dryRun: false,
    category: 'smartphones',
    evaluatedAt: NOW_ISO,
  });

  const dealsCall = captured.find((c) => c.name === 'get_genuine_deals');
  assert.equal(dealsCall?.args?.limit, 5);
  assert.equal(report.tools.get_genuine_deals.status, 'fail');
  assert.equal(report.tools.get_genuine_deals.scored.pass, false);
  assert.ok(
    report.tools.get_genuine_deals.scored.errors.includes('deal_count_exceeds_limit_5')
  );
  assert.equal(report.summary.allPassed, false);
});

test('runAiToolsProbe passes get_genuine_deals when exactly 5 deals are returned for limit 5', async () => {
  const captured = [];
  const report = await runAiToolsProbe({
    mcpUrl: 'https://rate.vn/api/mcp',
    delayMs: 0,
    fetchImpl: createDealsLimitMockFetch(5, captured),
    dryRun: false,
    category: 'smartphones',
    evaluatedAt: NOW_ISO,
  });

  const dealsCall = captured.find((c) => c.name === 'get_genuine_deals');
  assert.equal(dealsCall?.args?.limit, 5);
  assert.equal(report.tools.get_genuine_deals.status, 'pass');
  assert.equal(report.tools.get_genuine_deals.scored.pass, true);
  assert.equal(report.tools.get_genuine_deals.scored.dealCount, 5);
  assert.equal(report.summary.allPassed, true);
});

test('DEFAULT_SLUG in run-agent-contract-probe aligns with advise_buy_or_wait default slug', async () => {
  const captured = [];
  await runAiToolsProbe({
    mcpUrl: 'https://rate.vn/api/mcp',
    delayMs: 0,
    fetchImpl: createDealsLimitMockFetch(5, captured),
    dryRun: false,
    category: 'smartphones',
    evaluatedAt: NOW_ISO,
  });

  const adviseCall = captured.find((c) => c.name === 'advise_buy_or_wait');
  assert.equal(DEFAULT_SLUG, 'apple-iphone-16-pro-max-256gb');
  assert.equal(adviseCall?.args?.slug, DEFAULT_SLUG);
});

test('Wave 198 touched files contain zero Unicode em-dashes or en-dashes (and zero HTML dash entities outside negative test fixtures)', () => {
  const probeFiles = [
    path.join(__dirname, 'run-rate-mcp-probe.mjs'),
    path.join(__dirname, 'run-agent-contract-probe.mjs'),
    fileURLToPath(import.meta.url),
  ];
  const contractTestFile = path.join(__dirname, 'agent-contract-probe.test.mjs');

  for (const filePath of probeFiles) {
    const content = fs.readFileSync(filePath, 'utf8');
    assert.equal(
      /[\u2013\u2014]|&(?:m|n)dash;/i.test(content),
      false,
      `Forbidden dash found in ${path.basename(filePath)}`
    );
  }
  assert.equal(
    /[\u2013\u2014]/.test(fs.readFileSync(contractTestFile, 'utf8')),
    false,
    'Forbidden Unicode dash found in agent-contract-probe.test.mjs'
  );
});
