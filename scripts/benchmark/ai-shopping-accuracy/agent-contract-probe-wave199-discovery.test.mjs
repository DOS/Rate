import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  BASELINE_MCP_RESOURCE_TEMPLATE_COUNT,
  CANONICAL_RATE_ORIGIN,
  COMPLETION_DIGEST_URI_TEMPLATE,
  COMPLETION_PRODUCT_URI_TEMPLATE,
  DEFAULT_SLUG,
  EXPECTED_AGENT_COMPLETION_METHOD,
  EXPECTED_DIGEST_COMPLETION_CATEGORY_COUNT,
  MAX_MCP_COMPLETION_VALUES,
  MAX_MCP_SERVER_CARD_DESCRIPTION_CHARS,
  REQUIRED_AGENT_CARD_SKILLS,
  WAVE198_MCP_RESOURCE_TEMPLATE_COUNT,
  WAVE198_MCP_RESOURCE_TEMPLATES,
  WAVE215_MCP_RESOURCE_TEMPLATE_COUNT,
  WAVE215_MCP_RESOURCE_TEMPLATES,
  buildDryRunFixtures,
  evaluateMcpContextCompletion,
  evaluateMcpPromptsList,
  evaluateMcpResourceTemplatesList,
  evaluateMcpResourcesList,
  evaluateMcpToolsList,
  evaluateWellKnownAgentCard,
  evaluateWellKnownMcpServerCard,
  hasCanonicalRateOriginUrl,
  runAgentContractProbe,
} from './run-agent-contract-probe.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PROBE_SOURCE_PATH = path.join(HERE, 'run-agent-contract-probe.mjs');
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

function respondMcpFixture(rawBody, fixtures, res) {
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
    if (params?.ref?.type === 'ref/prompt') {
      fixture =
        params?.context?.arguments?.locale === 'vi'
          ? fixtures.mcpCompletionPromptGoalVi
          : fixtures.mcpCompletionPromptGoalEn;
    } else if (params?.ref?.uri === COMPLETION_PRODUCT_URI_TEMPLATE) {
      fixture = fixtures.mcpCompletionResourceProductSlug;
    } else if (params?.ref?.uri === 'rate://versus/{slugA}-vs-{slugB}') {
      fixture = fixtures.mcpCompletionResourceVersusSlug;
    } else {
      fixture = fixtures.mcpCompletionComplete;
    }
  }

  const parsed = JSON.parse(fixture.body);
  parsed.id = id;
  res.writeHead(fixture.httpStatus, fixture.headers);
  res.end(JSON.stringify(parsed));
}

test('Wave 198 discovery constants keep baseline export intact and expose 8 templates', () => {
  assert.equal(BASELINE_MCP_RESOURCE_TEMPLATE_COUNT, 7);
  assert.equal(WAVE198_MCP_RESOURCE_TEMPLATE_COUNT, 8);
  assert.equal(EXPECTED_AGENT_COMPLETION_METHOD, 'completion/complete');
  assert.equal(WAVE198_MCP_RESOURCE_TEMPLATES.length, 8);
  assert.equal(WAVE198_MCP_RESOURCE_TEMPLATES.includes(COMPLETION_DIGEST_URI_TEMPLATE), true);
});

test('buildDryRunFixtures populates all Wave 198 agent-card, server-card, and template fields', () => {
  const fixtures = buildDryRunFixtures();
  const agentCard = JSON.parse(fixtures.wellKnownAgentCard.body);
  const mcpExt = agentCard.capabilities.extensions.find(
    (ext) => ext.uri === `${CANONICAL_RATE_ORIGIN}/.well-known/mcp.json`
  );
  assert.ok(mcpExt);
  assert.equal(mcpExt.params.completions, true);
  assert.equal(mcpExt.params.completionMethod, EXPECTED_AGENT_COMPLETION_METHOD);
  assert.equal(mcpExt.params.resourceTemplateCount, WAVE215_MCP_RESOURCE_TEMPLATE_COUNT);
  assert.equal(mcpExt.params.digestDealCategories, EXPECTED_DIGEST_COMPLETION_CATEGORY_COUNT);

  const serverCard = JSON.parse(fixtures.wellKnownMcpServerCard.body);
  assert.deepEqual(serverCard.capabilities.completions, {});
  assert.equal(serverCard.completions.method, EXPECTED_AGENT_COMPLETION_METHOD);
  assert.equal(serverCard.completions.maxValues, MAX_MCP_COMPLETION_VALUES);
  assert.equal(serverCard.completions.digestDealCategories, EXPECTED_DIGEST_COMPLETION_CATEGORY_COUNT);
  assert.equal(serverCard.resourceTemplates.length, WAVE215_MCP_RESOURCE_TEMPLATE_COUNT);

  const tplPayload = JSON.parse(fixtures.mcpResourceTemplatesList.body);
  assert.equal(tplPayload.result.resourceTemplates.length, WAVE215_MCP_RESOURCE_TEMPLATE_COUNT);
  assert.deepEqual(
    serverCard.resourceTemplates.map((t) => t.uriTemplate),
    tplPayload.result.resourceTemplates.map((t) => t.uriTemplate)
  );
});

test('evaluateWellKnownAgentCard enforces mcp_completions_discovery invariants', () => {
  const fixtures = buildDryRunFixtures();
  const headers = fixtures.wellKnownAgentCard.headers;
  const baseCard = () => JSON.parse(fixtures.wellKnownAgentCard.body);

  const ok = evaluateWellKnownAgentCard(baseCard(), { headers, latencyMs: 12 });
  assert.equal(ok.pass, true);
  assert.equal(ok.checks.find((c) => c.id === 'mcp_completions_discovery').pass, true);
  assert.equal(ok.details.completionsDiscoveryValid, true);
  assert.equal(ok.details.completionMethod, 'completion/complete');
  assert.equal(ok.details.resourceTemplateCount, 9);
  assert.equal(ok.details.digestDealCategories, 19);

  // Missing completions flag
  const missingFlag = baseCard();
  delete missingFlag.capabilities.extensions[0].params.completions;
  const missingFlagRes = evaluateWellKnownAgentCard(missingFlag, { headers, latencyMs: 12 });
  assert.equal(missingFlagRes.pass, false);
  assert.equal(missingFlagRes.checks.find((c) => c.id === 'mcp_completions_discovery').pass, false);

  // Wrong completionMethod
  const wrongMethod = baseCard();
  wrongMethod.capabilities.extensions[0].params.completionMethod = 'completions/complete';
  const wrongMethodRes = evaluateWellKnownAgentCard(wrongMethod, { headers, latencyMs: 12 });
  assert.equal(wrongMethodRes.pass, false);
  assert.equal(wrongMethodRes.checks.find((c) => c.id === 'mcp_completions_discovery').pass, false);

  // resourceTemplateCount below 8
  const lowCount = baseCard();
  lowCount.capabilities.extensions[0].params.resourceTemplateCount = 7;
  const lowCountRes = evaluateWellKnownAgentCard(lowCount, { headers, latencyMs: 12 });
  assert.equal(lowCountRes.pass, false);
  assert.equal(lowCountRes.checks.find((c) => c.id === 'mcp_completions_discovery').pass, false);

  // Non-integer resourceTemplateCount
  const floatCount = baseCard();
  floatCount.capabilities.extensions[0].params.resourceTemplateCount = 8.5;
  const floatCountRes = evaluateWellKnownAgentCard(floatCount, { headers, latencyMs: 12 });
  assert.equal(floatCountRes.pass, false);
  assert.equal(floatCountRes.checks.find((c) => c.id === 'mcp_completions_discovery').pass, false);

  // Wrong digestDealCategories
  const wrongCats = baseCard();
  wrongCats.capabilities.extensions[0].params.digestDealCategories = 18;
  const wrongCatsRes = evaluateWellKnownAgentCard(wrongCats, { headers, latencyMs: 12 });
  assert.equal(wrongCatsRes.pass, false);
  assert.equal(wrongCatsRes.checks.find((c) => c.id === 'mcp_completions_discovery').pass, false);

  // Spoofed extension URI with canonical origin substring must NOT match
  const spoofedExt = baseCard();
  spoofedExt.capabilities.extensions[0].uri = `${CANONICAL_RATE_ORIGIN}.evil.example/.well-known/mcp.json`;
  const spoofedExtRes = evaluateWellKnownAgentCard(spoofedExt, { headers, latencyMs: 12 });
  assert.equal(spoofedExtRes.pass, false);
  assert.equal(spoofedExtRes.checks.find((c) => c.id === 'mcp_completions_discovery').pass, false);
});

test('evaluateWellKnownMcpServerCard enforces completions_capability_valid and resource_templates_parity', () => {
  const fixtures = buildDryRunFixtures();
  const headers = fixtures.wellKnownMcpServerCard.headers;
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

  const baseCard = () => JSON.parse(fixtures.wellKnownMcpServerCard.body);
  const evalCard = (card, extra = {}) =>
    evaluateWellKnownMcpServerCard(card, {
      headers,
      mcpToolsDetails,
      mcpResourcesDetails,
      mcpPromptsDetails,
      mcpResourceTemplatesDetails,
      latencyMs: 12,
      ...extra,
    });

  const ok = evalCard(baseCard());
  assert.equal(ok.pass, true);
  assert.equal(ok.checks.find((c) => c.id === 'completions_capability_valid').pass, true);
  assert.equal(ok.checks.find((c) => c.id === 'resource_templates_parity').pass, true);
  assert.equal(ok.checks.find((c) => c.id === 'live_mcp_parity').pass, true);
  assert.equal(ok.details.completionsCapabilityValid, true);
  assert.equal(ok.details.resourceTemplateCount, 9);
  assert.equal(ok.details.resourceTemplatesParityPassed, true);
  assert.equal(ok.details.parityPassed, true);

  // Missing / non-plain-object capabilities.completions
  for (const badVal of [undefined, null, [], true, 'yes']) {
    const card = baseCard();
    if (badVal === undefined) delete card.capabilities.completions;
    else card.capabilities.completions = badVal;
    const res = evalCard(card);
    assert.equal(res.pass, false);
    assert.equal(res.checks.find((c) => c.id === 'completions_capability_valid').pass, false);
  }

  // Wrong completions.method, maxValues, digestDealCategories
  const badMethod = baseCard();
  badMethod.completions.method = 'wrong/method';
  assert.equal(evalCard(badMethod).checks.find((c) => c.id === 'completions_capability_valid').pass, false);

  const badMax = baseCard();
  badMax.completions.maxValues = 50;
  assert.equal(evalCard(badMax).checks.find((c) => c.id === 'completions_capability_valid').pass, false);

  const badDigestCats = baseCard();
  badDigestCats.completions.digestDealCategories = 20;
  assert.equal(
    evalCard(badDigestCats).checks.find((c) => c.id === 'completions_capability_valid').pass,
    false
  );

  // Missing rate://digest/deals/{category} even with 8 entries
  const missingDigestTpl = baseCard();
  missingDigestTpl.resourceTemplates = missingDigestTpl.resourceTemplates.map((tpl) =>
    tpl.uriTemplate === COMPLETION_DIGEST_URI_TEMPLATE
      ? { ...tpl, uriTemplate: 'rate://extra/{slug}' }
      : tpl
  );
  const missingDigestRes = evalCard(missingDigestTpl);
  assert.equal(missingDigestRes.pass, false);
  assert.equal(missingDigestRes.checks.find((c) => c.id === 'resource_templates_parity').pass, false);
  assert.equal(missingDigestRes.checks.find((c) => c.id === 'live_mcp_parity').pass, false);
  assert.equal(missingDigestRes.details.parityPassed, false);

  // Only 7 templates (< 8)
  const sevenTpl = baseCard();
  sevenTpl.resourceTemplates = sevenTpl.resourceTemplates.slice(0, 7);
  const sevenRes = evalCard(sevenTpl);
  assert.equal(sevenRes.pass, false);
  assert.equal(sevenRes.checks.find((c) => c.id === 'resource_templates_parity').pass, false);

  // Duplicate template URI
  const dupTpl = baseCard();
  dupTpl.resourceTemplates.push({ ...dupTpl.resourceTemplates[0] });
  const dupRes = evalCard(dupTpl);
  assert.equal(dupRes.pass, false);
  assert.equal(dupRes.checks.find((c) => c.id === 'resource_templates_parity').pass, false);

  // Malformed entry missing uriTemplate
  const malformedTpl = baseCard();
  malformedTpl.resourceTemplates.push({ name: 'broken-template' });
  const malformedRes = evalCard(malformedTpl);
  assert.equal(malformedRes.pass, false);
  assert.equal(malformedRes.checks.find((c) => c.id === 'resource_templates_parity').pass, false);

  // Template drift vs live resources/templates/list
  const driftedLive = {
    ...mcpResourceTemplatesDetails,
    templateUris: [...mcpResourceTemplatesDetails.templateUris, 'rate://live-only/{slug}'],
  };
  const driftRes = evalCard(baseCard(), { mcpResourceTemplatesDetails: driftedLive });
  assert.equal(driftRes.pass, false);
  assert.equal(driftRes.checks.find((c) => c.id === 'resource_templates_parity').pass, false);
  assert.equal(driftRes.checks.find((c) => c.id === 'live_mcp_parity').pass, false);
  assert.equal(driftRes.details.parityPassed, false);
});

test('evaluateMcpContextCompletion blocks cross-category slugs using independent category evidence', () => {
  // Known product-to-category map catches cross-category slug (e.g. macbook-pro-14 in laptops)
  const crossCatRes = evaluateMcpContextCompletion(
    {
      jsonrpc: '2.0',
      id: 'prod-cross-cat',
      result: {
        completion: {
          values: ['macbook-pro-14', 'samsung-galaxy-s25-ultra-256gb'],
          total: 2,
          hasMore: false,
        },
      },
    },
    {
      probeId: 'mcp_completion_resource_product_slug',
      expectedId: 'prod-cross-cat',
      refType: 'ref/resource',
      refLabel: COMPLETION_PRODUCT_URI_TEMPLATE,
      argumentName: 'slug',
      contextArguments: { category: 'smartphones' },
      valueKind: 'slug',
      expectedCategory: 'smartphones',
      knownProductCategories: {
        'macbook-pro-14': 'laptops',
        'samsung-galaxy-s25-ultra-256gb': 'smartphones',
      },
      latencyMs: 8,
    }
  );
  assert.equal(crossCatRes.pass, false);
  assert.equal(crossCatRes.checks.find((c) => c.id === 'category_membership_valid').pass, false);
  assert.match(crossCatRes.details.crossCategoryMismatches[0], /macbook-pro-14/);

  // Explicit categoryMemberSlugs allowlist blocks unknown slug even without laptops mapping
  const nonMemberRes = evaluateMcpContextCompletion(
    {
      jsonrpc: '2.0',
      id: 'prod-non-member',
      result: {
        completion: {
          values: ['macbook-pro-14'],
          total: 1,
          hasMore: false,
        },
      },
    },
    {
      probeId: 'mcp_completion_resource_product_slug',
      expectedId: 'prod-non-member',
      refType: 'ref/resource',
      refLabel: COMPLETION_PRODUCT_URI_TEMPLATE,
      argumentName: 'slug',
      contextArguments: { category: 'smartphones' },
      valueKind: 'slug',
      expectedCategory: 'smartphones',
      categoryMemberSlugs: [DEFAULT_SLUG, 'samsung-galaxy-s25-ultra-256gb'],
      latencyMs: 8,
    }
  );
  assert.equal(nonMemberRes.pass, false);
  assert.equal(nonMemberRes.checks.find((c) => c.id === 'category_membership_valid').pass, false);

  // Non-strict overlap mode catches completely disjoint response
  const noOverlapRes = evaluateMcpContextCompletion(
    {
      jsonrpc: '2.0',
      id: 'prod-no-overlap',
      result: {
        completion: {
          values: ['macbook-pro-14'],
          total: 1,
          hasMore: false,
        },
      },
    },
    {
      probeId: 'mcp_completion_resource_product_slug',
      expectedId: 'prod-no-overlap',
      refType: 'ref/resource',
      refLabel: COMPLETION_PRODUCT_URI_TEMPLATE,
      argumentName: 'slug',
      contextArguments: { category: 'smartphones' },
      valueKind: 'slug',
      expectedCategory: 'smartphones',
      categoryMemberSlugs: [DEFAULT_SLUG, 'samsung-galaxy-s25-ultra-256gb'],
      strictCategoryMembership: false,
      requireCategoryOverlap: true,
      latencyMs: 8,
    }
  );
  assert.equal(noOverlapRes.pass, false);
  assert.equal(noOverlapRes.checks.find((c) => c.id === 'category_membership_valid').pass, false);

  // Valid same-category slugs pass
  const validRes = evaluateMcpContextCompletion(
    {
      jsonrpc: '2.0',
      id: 'prod-ok',
      result: {
        completion: {
          values: [DEFAULT_SLUG, 'samsung-galaxy-s25-ultra-256gb'],
          total: 2,
          hasMore: false,
        },
      },
    },
    {
      probeId: 'mcp_completion_resource_product_slug',
      expectedId: 'prod-ok',
      refType: 'ref/resource',
      refLabel: COMPLETION_PRODUCT_URI_TEMPLATE,
      argumentName: 'slug',
      contextArguments: { category: 'smartphones' },
      valueKind: 'slug',
      expectedCategory: 'smartphones',
      knownProductCategories: {
        [DEFAULT_SLUG]: 'smartphones',
        'samsung-galaxy-s25-ultra-256gb': 'smartphones',
      },
      categoryMemberSlugs: [DEFAULT_SLUG, 'samsung-galaxy-s25-ultra-256gb'],
      latencyMs: 8,
    }
  );
  assert.equal(validRes.pass, true);
  assert.equal(validRes.checks.find((c) => c.id === 'category_membership_valid').pass, true);
  assert.equal(validRes.details.categoryMembershipStatus, 'verified');
  assert.equal(validRes.details.categoryMemberMatchCount, 2);

  // Non-strict mode with zero confirmed matches reports inconclusive explicitly
  const inconclusiveRes = evaluateMcpContextCompletion(
    {
      jsonrpc: '2.0',
      id: 'prod-inconclusive',
      result: {
        completion: {
          values: ['unknown-phone-slug'],
          total: 1,
          hasMore: false,
        },
      },
    },
    {
      probeId: 'mcp_completion_resource_product_slug',
      expectedId: 'prod-inconclusive',
      refType: 'ref/resource',
      refLabel: COMPLETION_PRODUCT_URI_TEMPLATE,
      argumentName: 'slug',
      contextArguments: { category: 'smartphones' },
      valueKind: 'slug',
      expectedCategory: 'smartphones',
      categoryMemberSlugs: [DEFAULT_SLUG],
      strictCategoryMembership: false,
      requireCategoryOverlap: false,
      latencyMs: 8,
    }
  );
  assert.equal(inconclusiveRes.pass, true);
  assert.equal(inconclusiveRes.details.categoryMembershipStatus, 'inconclusive');
  assert.match(
    inconclusiveRes.checks.find((c) => c.id === 'category_membership_valid').message,
    /inconclusive/i
  );
});

test('dry-run passes when category differs from filteredCategory and serverCardParityPassed requires templates probe', async () => {
  const mismatchReport = await runAgentContractProbe({
    dryRun: true,
    category: 'laptops',
    filteredCategory: 'smartphones',
    locale: 'en',
  });
  assert.equal(mismatchReport.summary.allPassed, true);
  assert.equal(mismatchReport.summary.serverCardParityPassed, true);
  const mismatchProdProbe = mismatchReport.probes.find(
    (p) => p.id === 'mcp_completion_resource_product_slug'
  );
  assert.equal(mismatchProdProbe.checks.find((c) => c.id === 'category_membership_valid').pass, true);

  // Without live resources/templates/list details, resourceTemplatesParityPassed must be false
  const fixtures = buildDryRunFixtures();
  const mcpToolsDetails = evaluateMcpToolsList(fixtures.mcpToolsList.body, { latencyMs: 5 }).details;
  const mcpResourcesDetails = evaluateMcpResourcesList(fixtures.mcpResourcesList.body, {
    latencyMs: 5,
  }).details;
  const mcpPromptsDetails = evaluateMcpPromptsList(fixtures.mcpPromptsList.body, {
    latencyMs: 5,
  }).details;
  const noTplEval = evaluateWellKnownMcpServerCard(fixtures.wellKnownMcpServerCard.body, {
    headers: fixtures.wellKnownMcpServerCard.headers,
    mcpToolsDetails,
    mcpResourcesDetails,
    mcpPromptsDetails,
    mcpResourceTemplatesDetails: null,
    latencyMs: 12,
  });
  assert.equal(noTplEval.details.resourceTemplatesParityEvaluated, false);
  assert.equal(noTplEval.details.resourceTemplatesParityPassed, false);

  // End-to-end run where resources/templates/list fails must not report serverCardParityPassed=true
  const mock = await startMockServer(async (req, res) => {
    if (req.method === 'POST' && req.url === '/api/mcp') {
      const raw = await readBody(req);
      const reqJson = JSON.parse(raw);
      if (reqJson.method === 'resources/templates/list') {
        res.writeHead(500, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: reqJson.id, error: { code: -32000, message: 'timeout' } }));
        return;
      }
      respondMcpFixture(raw, fixtures, res);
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
    const failedTplReport = await runAgentContractProbe({
      dryRun: false,
      baseUrl: mock.origin,
      allowLocalhost: true,
      delayMs: 0,
    });
    assert.equal(failedTplReport.summary.allPassed, false);
    assert.equal(failedTplReport.summary.serverCardParityPassed, false);
  } finally {
    await mock.close();
  }
});

test('runAgentContractProbe detects cross-category product completion via already-fetched canonical URLs', async () => {
  const fixtures = buildDryRunFixtures({ filteredCategory: 'smartphones' });

  // Inject a laptop item into ai_digest_json and return it under smartphones context
  const digestJson = JSON.parse(fixtures.aiDigestJson.body);
  digestJson.data.genuineDeals.push({
    ...digestJson.data.genuineDeals[0],
    id: 'deal-macbook-pro-14',
    productSlug: 'macbook-pro-14',
    categorySlug: 'laptops',
    canonicalUrl: `${CANONICAL_RATE_ORIGIN}/laptops/macbook-pro-14`,
  });
  fixtures.aiDigestJson = { ...fixtures.aiDigestJson, body: JSON.stringify(digestJson) };

  const poisonedCompletion = JSON.parse(fixtures.mcpCompletionResourceProductSlug.body);
  poisonedCompletion.result.completion.values = ['macbook-pro-14', DEFAULT_SLUG];
  poisonedCompletion.result.completion.total = 2;
  fixtures.mcpCompletionResourceProductSlug = {
    ...fixtures.mcpCompletionResourceProductSlug,
    body: JSON.stringify(poisonedCompletion),
  };

  const mock = await startMockServer(async (req, res) => {
    if (req.method === 'POST' && req.url === '/api/mcp') {
      respondMcpFixture(await readBody(req), fixtures, res);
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
    const report = await runAgentContractProbe({
      dryRun: false,
      baseUrl: mock.origin,
      allowLocalhost: true,
      delayMs: 0,
    });
    assert.equal(report.summary.allPassed, false);
    const prodProbe = report.probes.find((p) => p.id === 'mcp_completion_resource_product_slug');
    assert.equal(prodProbe.pass, false);
    assert.equal(prodProbe.checks.find((c) => c.id === 'category_membership_valid').pass, false);
    assert.match(prodProbe.details.crossCategoryMismatches[0], /macbook-pro-14/);
  } finally {
    await mock.close();
  }
});

test('runAgentContractProbe detects cross-category master productSlug when canonical URL omits variant suffix', async () => {
  const fixtures = buildDryRunFixtures({ filteredCategory: 'smartphones' });

  const digestJson = JSON.parse(fixtures.aiDigestJson.body);
  digestJson.data.genuineDeals.push({
    ...digestJson.data.genuineDeals[0],
    id: 'deal-ipad-pro-m4-128gb',
    productSlug: 'ipad-pro-m4-128gb',
    categorySlug: 'tablets',
    canonicalUrl: `${CANONICAL_RATE_ORIGIN}/tablets/ipad-pro-m4?v=128gb`,
  });
  fixtures.aiDigestJson = { ...fixtures.aiDigestJson, body: JSON.stringify(digestJson) };

  const poisonedCompletion = JSON.parse(fixtures.mcpCompletionResourceProductSlug.body);
  poisonedCompletion.result.completion.values = ['ipad-pro-m4-128gb', DEFAULT_SLUG];
  poisonedCompletion.result.completion.total = 2;
  fixtures.mcpCompletionResourceProductSlug = {
    ...fixtures.mcpCompletionResourceProductSlug,
    body: JSON.stringify(poisonedCompletion),
  };

  const mock = await startMockServer(async (req, res) => {
    if (req.method === 'POST' && req.url === '/api/mcp') {
      respondMcpFixture(await readBody(req), fixtures, res);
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
    const report = await runAgentContractProbe({
      dryRun: false,
      baseUrl: mock.origin,
      allowLocalhost: true,
      delayMs: 0,
    });
    assert.equal(report.summary.allPassed, false);
    const prodProbe = report.probes.find((p) => p.id === 'mcp_completion_resource_product_slug');
    assert.equal(prodProbe.pass, false);
    assert.equal(prodProbe.checks.find((c) => c.id === 'category_membership_valid').pass, false);
    assert.match(prodProbe.details.crossCategoryMismatches[0], /ipad-pro-m4-128gb/);
    assert.match(prodProbe.details.crossCategoryMismatches[0], /tablets/);
  } finally {
    await mock.close();
  }
});

test('evaluateMcpResourceTemplatesList and server-card reject duplicate and malformed live templates', async () => {
  const fixtures = buildDryRunFixtures();
  const baseTplPayload = JSON.parse(fixtures.mcpResourceTemplatesList.body);
  const dupAndMalformedPayload = {
    ...baseTplPayload,
    result: {
      resourceTemplates: [
        ...baseTplPayload.result.resourceTemplates,
        { ...baseTplPayload.result.resourceTemplates[0] },
        { name: 'invalid' },
      ],
    },
  };

  const liveEval = evaluateMcpResourceTemplatesList(dupAndMalformedPayload, { latencyMs: 5 });
  assert.equal(liveEval.pass, false);
  assert.equal(liveEval.checks.find((c) => c.id === 'templates_valid_and_unique').pass, false);
  assert.equal(liveEval.details.templatesWellFormed, false);
  assert.equal(liveEval.details.templateCount, 11);
  assert.equal(liveEval.details.validTemplateCount, 10);
  assert.equal(liveEval.details.uniqueTemplateCount, 9);
  assert.equal(liveEval.details.malformedTemplateCount, 1);
  assert.deepEqual(liveEval.details.duplicateTemplateUris, [
    baseTplPayload.result.resourceTemplates[0].uriTemplate,
  ]);

  const mcpToolsDetails = evaluateMcpToolsList(fixtures.mcpToolsList.body, { latencyMs: 5 }).details;
  const mcpResourcesDetails = evaluateMcpResourcesList(fixtures.mcpResourcesList.body, {
    latencyMs: 5,
  }).details;
  const mcpPromptsDetails = evaluateMcpPromptsList(fixtures.mcpPromptsList.body, {
    latencyMs: 5,
  }).details;

  const cardEvalWithBadLive = evaluateWellKnownMcpServerCard(fixtures.wellKnownMcpServerCard.body, {
    headers: fixtures.wellKnownMcpServerCard.headers,
    mcpToolsDetails,
    mcpResourcesDetails,
    mcpPromptsDetails,
    mcpResourceTemplatesDetails: liveEval.details,
    latencyMs: 12,
  });
  assert.equal(cardEvalWithBadLive.pass, false);
  assert.equal(cardEvalWithBadLive.checks.find((c) => c.id === 'resource_templates_parity').pass, false);
  assert.equal(cardEvalWithBadLive.checks.find((c) => c.id === 'live_mcp_parity').pass, false);
  assert.equal(cardEvalWithBadLive.details.resourceTemplatesParityPassed, false);
  assert.equal(cardEvalWithBadLive.details.parityPassed, false);

  // Even without helper flags, duplicate URIs in details must fail parity.
  const bareDupDetails = {
    templateUris: [
      ...baseTplPayload.result.resourceTemplates.map((t) => t.uriTemplate),
      baseTplPayload.result.resourceTemplates[0].uriTemplate,
    ],
  };
  const cardEvalBareDup = evaluateWellKnownMcpServerCard(fixtures.wellKnownMcpServerCard.body, {
    headers: fixtures.wellKnownMcpServerCard.headers,
    mcpToolsDetails,
    mcpResourcesDetails,
    mcpPromptsDetails,
    mcpResourceTemplatesDetails: bareDupDetails,
    latencyMs: 12,
  });
  assert.equal(cardEvalBareDup.pass, false);
  assert.equal(cardEvalBareDup.checks.find((c) => c.id === 'resource_templates_parity').pass, false);
  assert.equal(cardEvalBareDup.details.parityPassed, false);

  // End-to-end live mock returning duplicate + malformed template must fail parity.
  fixtures.mcpResourceTemplatesList = {
    ...fixtures.mcpResourceTemplatesList,
    body: JSON.stringify(dupAndMalformedPayload),
  };
  const mock = await startMockServer(async (req, res) => {
    if (req.method === 'POST' && req.url === '/api/mcp') {
      respondMcpFixture(await readBody(req), fixtures, res);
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
    const report = await runAgentContractProbe({
      dryRun: false,
      baseUrl: mock.origin,
      allowLocalhost: true,
      delayMs: 0,
    });
    assert.equal(report.summary.allPassed, false);
    assert.equal(report.summary.serverCardParityPassed, false);
    const tplProbe = report.probes.find((p) => p.id === 'mcp_resource_templates_list');
    assert.equal(tplProbe.pass, false);
    assert.equal(tplProbe.checks.find((c) => c.id === 'templates_valid_and_unique').pass, false);
    const cardProbe = report.probes.find((p) => p.id === 'well_known_mcp_server_card');
    assert.equal(cardProbe.pass, false);
    assert.equal(cardProbe.checks.find((c) => c.id === 'resource_templates_parity').pass, false);
    assert.equal(cardProbe.checks.find((c) => c.id === 'live_mcp_parity').pass, false);
  } finally {
    await mock.close();
  }
});

test('deferred product completion isolates errors and formats null-toString objects safely', async () => {
  const nullToStringRes = evaluateMcpContextCompletion(
    JSON.stringify({
      jsonrpc: '2.0',
      id: 'prod-null-tostring',
      result: {
        completion: {
          values: [{ toString: null }, DEFAULT_SLUG],
          total: 2,
          hasMore: false,
        },
      },
    }),
    {
      probeId: 'mcp_completion_resource_product_slug',
      expectedId: 'prod-null-tostring',
      refType: 'ref/resource',
      refLabel: COMPLETION_PRODUCT_URI_TEMPLATE,
      argumentName: 'slug',
      contextArguments: { category: 'smartphones' },
      valueKind: 'slug',
      latencyMs: 8,
    }
  );
  assert.equal(nullToStringRes.pass, false);
  const valuesCheck = nullToStringRes.checks.find((c) => c.id === 'completion_values_valid');
  assert.equal(valuesCheck.pass, false);
  assert.match(valuesCheck.message, /\{"toString":null\}/);

  // End-to-end: malformed {"toString":null} completion value fails cleanly without throwing.
  const fixtures = buildDryRunFixtures({ filteredCategory: 'smartphones' });
  const badPayload = JSON.parse(fixtures.mcpCompletionResourceProductSlug.body);
  badPayload.result.completion.values = [{ toString: null }];
  badPayload.result.completion.total = 1;
  fixtures.mcpCompletionResourceProductSlug = {
    ...fixtures.mcpCompletionResourceProductSlug,
    body: JSON.stringify(badPayload),
  };

  const mock = await startMockServer(async (req, res) => {
    if (req.method === 'POST' && req.url === '/api/mcp') {
      respondMcpFixture(await readBody(req), fixtures, res);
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
    const badReport = await runAgentContractProbe({
      dryRun: false,
      baseUrl: mock.origin,
      allowLocalhost: true,
      delayMs: 0,
    });
    assert.equal(badReport.summary.allPassed, false);
    const badProdProbe = badReport.probes.find((p) => p.id === 'mcp_completion_resource_product_slug');
    assert.ok(badProdProbe);
    assert.equal(badProdProbe.pass, false);
    assert.equal(badProdProbe.checks.find((c) => c.id === 'completion_values_valid').pass, false);
    assert.match(
      badProdProbe.checks.find((c) => c.id === 'completion_values_valid').message,
      /\{"toString":null\}/
    );
  } finally {
    await mock.close();
  }

  // End-to-end: throwing error during deferred evaluation is isolated via buildErrorProbeRecord.
  const throwingIterable = {
    [Symbol.iterator]() {
      throw new Error('deferred category evidence boom');
    },
  };
  const isolatedReport = await runAgentContractProbe({
    dryRun: true,
    categoryMemberSlugs: throwingIterable,
  });
  assert.equal(isolatedReport.summary.allPassed, false);
  const isolatedProbe = isolatedReport.probes.find(
    (p) => p.id === 'mcp_completion_resource_product_slug'
  );
  assert.ok(isolatedProbe);
  assert.equal(isolatedProbe.pass, false);
  assert.equal(isolatedProbe.error, 'deferred category evidence boom');
  assert.equal(isolatedProbe.checks.find((c) => c.id === 'request_completed').pass, false);
});

test('runAgentContractProbe dry-run passes all Wave 198 discovery and parity checks', async () => {
  const report = await runAgentContractProbe({ dryRun: true });
  assert.equal(report.summary.allPassed, true);
  assert.equal(report.summary.totalProbes, 19);
  assert.equal(report.summary.serverCardParityPassed, true);

  const agentProbe = report.probes.find((p) => p.id === 'well_known_agent_card');
  assert.equal(agentProbe.checks.find((c) => c.id === 'mcp_completions_discovery').pass, true);

  const serverProbe = report.probes.find((p) => p.id === 'well_known_mcp_server_card');
  assert.equal(serverProbe.checks.find((c) => c.id === 'completions_capability_valid').pass, true);
  assert.equal(serverProbe.checks.find((c) => c.id === 'resource_templates_parity').pass, true);
  assert.equal(serverProbe.details.resourceTemplatesParityEvaluated, true);
  assert.equal(serverProbe.details.resourceTemplatesParityPassed, true);

  const prodProbe = report.probes.find((p) => p.id === 'mcp_completion_resource_product_slug');
  assert.equal(prodProbe.checks.find((c) => c.id === 'category_membership_valid').pass, true);
  assert.equal(prodProbe.details.categoryMemberMatchCount, 3);
});

test('issue #6323: agent-card and server-card redact bad URLs and completions metadata', () => {
  const fixtures = buildDryRunFixtures();
  const sampleEmail = 'alice.nguyen@example.com';
  const samplePhone = '0912345678';
  const sampleUuid = '12345678-1234-4234-8234-1234567890ab';
  const badUrl = 'https://user:secretpass@evil.example/agent?token=tok123';
  const overlongMethod = `bad-${sampleEmail}-${samplePhone}-${sampleUuid}-${'x'.repeat(80)}`;

  // agent-card.json: bad URL sample and completions metadata redaction (string + non-string)
  const agentCard = JSON.parse(fixtures.wellKnownAgentCard.body);
  agentCard.url = badUrl;
  const mcpExt = agentCard.capabilities.extensions.find(
    (ext) => ext.uri === `${CANONICAL_RATE_ORIGIN}/.well-known/mcp.json`
  );
  mcpExt.params.completions = { contact: sampleEmail };
  mcpExt.params.completionMethod = overlongMethod;
  mcpExt.params.resourceTemplateCount = { phone: samplePhone };
  mcpExt.params.digestDealCategories = { id: sampleUuid };

  const agentRes = evaluateWellKnownAgentCard(JSON.stringify(agentCard), {
    httpStatus: 200,
    latencyMs: 5,
    headers: fixtures.wellKnownAgentCard.headers,
  });
  const agentUrlCheck = agentRes.checks.find((c) => c.id === 'canonical_rate_urls');
  assert.equal(agentUrlCheck.pass, false);
  for (const secret of ['user', 'secretpass', 'tok123']) {
    assert.equal(String(agentUrlCheck.sample ?? '').includes(secret), false);
  }
  assert.equal(
    agentUrlCheck.sample === '[REDACTED]' ||
      String(agentUrlCheck.sample ?? '').includes('[REDACTED:credentials]'),
    true
  );

  const agentCompCheck = agentRes.checks.find((c) => c.id === 'mcp_completions_discovery');
  assert.equal(agentCompCheck.pass, false);
  const agentCompText = `${agentCompCheck.message} ${agentCompCheck.sample ?? ''}`;
  for (const secret of [sampleEmail, samplePhone, sampleUuid]) {
    assert.equal(agentCompText.includes(secret), false, `agent-card leaked ${secret}`);
  }
  const agentSerialized = JSON.stringify(agentRes);
  for (const secret of [sampleEmail, samplePhone, sampleUuid, 'secretpass', 'tok123']) {
    assert.equal(agentSerialized.includes(secret), false, `agentRes JSON leaked ${secret}`);
  }
  assert.equal(UNICODE_DASH_RE.test(agentCompText), false);
  assert.equal(agentCompText.includes('[REDACTED:email]'), true);
  assert.equal(agentCompText.includes('[REDACTED:phone]'), true);
  assert.equal(agentCompText.includes('[REDACTED:uuid]'), true);

  // Also test non-string completionMethod and numeric phone/IMEI counts on agent-card.json
  const agentCardObjMethod = JSON.parse(fixtures.wellKnownAgentCard.body);
  const mcpExt2 = agentCardObjMethod.capabilities.extensions.find(
    (ext) => ext.uri === `${CANONICAL_RATE_ORIGIN}/.well-known/mcp.json`
  );
  mcpExt2.params.completionMethod = { contact: sampleEmail };
  mcpExt2.params.resourceTemplateCount = 912345678;
  mcpExt2.params.digestDealCategories = 356938035643809;
  const agentObjRes = evaluateWellKnownAgentCard(JSON.stringify(agentCardObjMethod), {
    httpStatus: 200,
    latencyMs: 5,
    headers: fixtures.wellKnownAgentCard.headers,
  });
  const agentObjCheck = agentObjRes.checks.find((c) => c.id === 'mcp_completions_discovery');
  assert.equal(agentObjCheck.pass, false);
  assert.equal(`${agentObjCheck.message} ${agentObjCheck.sample ?? ''}`.includes(sampleEmail), false);
  assert.equal(`${agentObjCheck.message} ${agentObjCheck.sample ?? ''}`.includes('[REDACTED:email]'), true);
  const agentObjSerialized = JSON.stringify(agentObjRes);
  for (const secret of [sampleEmail, '912345678', '356938035643809']) {
    assert.equal(agentObjSerialized.includes(secret), false, `agentObjRes JSON leaked ${secret}`);
  }

  // Passing branch of mcp_completions_discovery must still redact phone/IMEI-like resourceTemplateCount.
  const agentCardBigCount = JSON.parse(fixtures.wellKnownAgentCard.body);
  const mcpExtBig = agentCardBigCount.capabilities.extensions.find(
    (ext) => ext.uri === `${CANONICAL_RATE_ORIGIN}/.well-known/mcp.json`
  );
  mcpExtBig.params.resourceTemplateCount = 912345678;
  agentCardBigCount.skills.push({
    id: sampleEmail,
    name: 'Extra skill',
    description: 'Extra skill description',
    tags: ['extra'],
  });
  const agentBigRes = evaluateWellKnownAgentCard(JSON.stringify(agentCardBigCount), {
    httpStatus: 200,
    latencyMs: 5,
    headers: fixtures.wellKnownAgentCard.headers,
  });
  assert.equal(agentBigRes.checks.find((c) => c.id === 'mcp_completions_discovery').pass, true);
  const agentBigSerialized = JSON.stringify(agentBigRes);
  assert.equal(agentBigSerialized.includes('912345678'), false);
  assert.equal(agentBigSerialized.includes(sampleEmail), false);
  assert.equal(agentBigRes.details.skillIds.includes('[REDACTED:email]'), true);

  // server-card.json: bad URL sample and completions metadata redaction (string + non-string)
  const serverCard = JSON.parse(fixtures.wellKnownMcpServerCard.body);
  serverCard.documentationUrl = badUrl;
  serverCard.completions.method = overlongMethod;
  serverCard.completions.maxValues = { phone: samplePhone };
  serverCard.completions.digestDealCategories = { id: sampleUuid };
  serverCard.resourceTemplates.push({
    uriTemplate: `rate://extra/${sampleEmail}/{slug}`,
    name: 'extra',
  });

  const serverRes = evaluateWellKnownMcpServerCard(JSON.stringify(serverCard), {
    httpStatus: 200,
    latencyMs: 5,
    headers: fixtures.wellKnownMcpServerCard.headers,
  });
  const serverUrlCheck = serverRes.checks.find((c) => c.id === 'canonical_rate_urls');
  assert.equal(serverUrlCheck.pass, false);
  for (const secret of ['user', 'secretpass', 'tok123']) {
    assert.equal(String(serverUrlCheck.sample ?? '').includes(secret), false);
  }
  assert.equal(
    serverUrlCheck.sample === '[REDACTED]' ||
      String(serverUrlCheck.sample ?? '').includes('[REDACTED:credentials]'),
    true
  );

  const serverCompCheck = serverRes.checks.find((c) => c.id === 'completions_capability_valid');
  assert.equal(serverCompCheck.pass, false);
  const serverCompText = `${serverCompCheck.message} ${serverCompCheck.sample ?? ''}`;
  for (const secret of [sampleEmail, samplePhone, sampleUuid]) {
    assert.equal(serverCompText.includes(secret), false, `server-card leaked ${secret}`);
  }
  const serverSerialized = JSON.stringify(serverRes);
  for (const secret of [sampleEmail, samplePhone, sampleUuid, 'secretpass', 'tok123']) {
    assert.equal(serverSerialized.includes(secret), false, `serverRes JSON leaked ${secret}`);
  }
  assert.equal(
    serverRes.details.resourceTemplateUris.some((uri) => uri.includes('[REDACTED:email]')),
    true
  );
  assert.equal(UNICODE_DASH_RE.test(serverCompText), false);
  assert.equal(serverCompText.includes('[REDACTED:email]'), true);
  assert.equal(serverCompText.includes('[REDACTED:phone]'), true);
  assert.equal(serverCompText.includes('[REDACTED:uuid]'), true);

  // Also test non-string completions.method on server-card.json
  const serverCardObjMethod = JSON.parse(fixtures.wellKnownMcpServerCard.body);
  serverCardObjMethod.completions.method = { contact: sampleEmail };
  const serverObjRes = evaluateWellKnownMcpServerCard(JSON.stringify(serverCardObjMethod), {
    httpStatus: 200,
    latencyMs: 5,
    headers: fixtures.wellKnownMcpServerCard.headers,
  });
  const serverObjCheck = serverObjRes.checks.find((c) => c.id === 'completions_capability_valid');
  assert.equal(serverObjCheck.pass, false);
  assert.equal(`${serverObjCheck.message} ${serverObjCheck.sample ?? ''}`.includes(sampleEmail), false);
  assert.equal(`${serverObjCheck.message} ${serverObjCheck.sample ?? ''}`.includes('[REDACTED:email]'), true);
  assert.equal(JSON.stringify(serverObjRes).includes(sampleEmail), false);
});

test('issue #6333: server-card resourceTemplateUris sanitize query/hash/credentials and percent-encoded emails while preserving raw parity checks', () => {
  const fixtures = buildDryRunFixtures();
  const baseCard = JSON.parse(fixtures.wellKnownMcpServerCard.body);
  const baseLiveTemplates = JSON.parse(fixtures.mcpResourceTemplatesList.body).result.resourceTemplates.map(
    (t) => t.uriTemplate
  );

  const queryTemplate = 'rate://extra/{slug}?access_token=sample_token';
  const encodedEmailTemplate = 'rate://extra/alice%40example.com/{slug}';
  const doubleEncodedEmailTemplate = 'rate://extra/alice%2540example.com/{slug}';
  const credsTemplate = 'rate://user:secretpass@extra/{slug}';
  const hashTemplate = 'rate://extra/{slug}#secret_fragment_token';
  const encodedQueryTemplate = 'rate://extra/{slug}%3Faccess_token=encoded_token';
  const overflowTemplate = 'rate://extra/alice%25252525252540example.com/{slug}';
  const ambiguousSplitTemplate = 'rate://extra/a//b?x=@c/{slug}';
  const authorityEmailTemplate = 'rate://alice%40example.com/{slug}';
  const authorityDoubleEmailTemplate = 'rate://alice%2540example.com/{slug}';
  const authorityCredsTemplate = 'rate://user%3Aencodedpass%40extra/{slug}';

  const cardWithExtras = {
    ...baseCard,
    resourceTemplates: [
      ...baseCard.resourceTemplates,
      { uriTemplate: queryTemplate, name: 'query-extra' },
      { uriTemplate: encodedEmailTemplate, name: 'encoded-email-extra' },
      { uriTemplate: doubleEncodedEmailTemplate, name: 'double-encoded-email-extra' },
      { uriTemplate: credsTemplate, name: 'creds-extra' },
      { uriTemplate: hashTemplate, name: 'hash-extra' },
      { uriTemplate: encodedQueryTemplate, name: 'encoded-query-extra' },
      { uriTemplate: overflowTemplate, name: 'overflow-extra' },
      { uriTemplate: ambiguousSplitTemplate, name: 'ambiguous-extra' },
      { uriTemplate: authorityEmailTemplate, name: 'authority-email-extra' },
      { uriTemplate: authorityDoubleEmailTemplate, name: 'authority-double-email-extra' },
      { uriTemplate: authorityCredsTemplate, name: 'authority-creds-extra' },
    ],
  };

  // Parity compares raw strings: mismatch when live omits the query string.
  const driftRes = evaluateWellKnownMcpServerCard(JSON.stringify(cardWithExtras), {
    httpStatus: 200,
    latencyMs: 5,
    headers: fixtures.wellKnownMcpServerCard.headers,
    mcpResourceTemplatesDetails: {
      templateUris: [
        ...baseLiveTemplates,
        'rate://extra/{slug}',
        encodedEmailTemplate,
        doubleEncodedEmailTemplate,
        credsTemplate,
        hashTemplate,
        encodedQueryTemplate,
        overflowTemplate,
        ambiguousSplitTemplate,
        authorityEmailTemplate,
        authorityDoubleEmailTemplate,
        authorityCredsTemplate,
      ],
      templateCount: baseLiveTemplates.length + 11,
      templatesWellFormed: true,
    },
  });

  const parityCheck = driftRes.checks.find((c) => c.id === 'resource_templates_parity');
  assert.equal(parityCheck.pass, false);
  assert.equal(driftRes.details.resourceTemplatesParityPassed, false);

  const serialized = JSON.stringify(driftRes);
  for (const secret of [
    'access_token',
    'sample_token',
    'alice%40example.com',
    'alice%2540example.com',
    'alice@example.com',
    'alice',
    'secretpass',
    'encodedpass',
    'secret_fragment_token',
    'encoded_token',
    '%25252525252540',
    '%3A',
    '%40',
  ]) {
    assert.equal(serialized.includes(secret), false, `serialized report leaked ${secret}`);
  }
  assert.equal(driftRes.details.resourceTemplateUris.includes('rate://extra/{slug}'), true);
  assert.equal(
    driftRes.details.resourceTemplateUris.includes('rate:[REDACTED:email]/{slug}'),
    true
  );
  assert.equal(
    driftRes.details.resourceTemplateUris.includes('rate://[REDACTED:credentials]@extra/{slug}'),
    true
  );
  assert.equal(
    driftRes.details.resourceTemplateUris.includes('rate://[REDACTED:credentials]@example.com/{slug}'),
    true
  );
  assert.equal(driftRes.details.resourceTemplateUris.includes('[REDACTED]'), true);
});

test('issue #6352: live and server-card template checks both fail when rate://origin/{code} is replaced', () => {
  const fixtures = buildDryRunFixtures();
  const headers = fixtures.wellKnownMcpServerCard.headers;
  const replaceOrigin = (uriTemplate) =>
    uriTemplate === 'rate://origin/{code}' ? 'rate://other/{code}' : uriTemplate;

  const mutatedTemplates = JSON.parse(fixtures.mcpResourceTemplatesList.body);
  mutatedTemplates.result.resourceTemplates = mutatedTemplates.result.resourceTemplates.map((t) => ({
    ...t,
    uriTemplate: replaceOrigin(t.uriTemplate),
  }));

  const liveRes = evaluateMcpResourceTemplatesList(mutatedTemplates, {
    latencyMs: 5,
    minTemplateCount: WAVE215_MCP_RESOURCE_TEMPLATE_COUNT,
  });
  assert.equal(liveRes.pass, false);
  const reqCheck = liveRes.checks.find((c) => c.id === 'baseline_templates_present');
  assert.ok(reqCheck);
  assert.equal(reqCheck.pass, false);
  assert.ok(reqCheck.message.includes('rate://origin/{code}'));

  const mutatedCard = JSON.parse(fixtures.wellKnownMcpServerCard.body);
  mutatedCard.resourceTemplates = mutatedCard.resourceTemplates.map((t) => ({
    ...t,
    uriTemplate: replaceOrigin(t.uriTemplate),
  }));

  const cardRes = evaluateWellKnownMcpServerCard(mutatedCard, {
    headers,
    latencyMs: 5,
    mcpResourceTemplatesDetails: liveRes.details,
  });
  assert.equal(cardRes.pass, false);
  const parityCheck = cardRes.checks.find((c) => c.id === 'resource_templates_parity');
  assert.ok(parityCheck);
  assert.equal(parityCheck.pass, false);
  assert.ok(parityCheck.message.includes('missing required template rate://origin/{code}'));
});

test('issue #6401: agent-card enforces verify-product-origin skill and server-card enforces bounded origin description', () => {
  assert.equal(REQUIRED_AGENT_CARD_SKILLS.includes('verify-product-origin'), true);
  assert.equal(MAX_MCP_SERVER_CARD_DESCRIPTION_CHARS, 100);

  const fixtures = buildDryRunFixtures();
  const agentHeaders = fixtures.wellKnownAgentCard.headers;
  const serverHeaders = fixtures.wellKnownMcpServerCard.headers;

  const missingOriginSkill = JSON.parse(fixtures.wellKnownAgentCard.body);
  missingOriginSkill.skills = missingOriginSkill.skills.filter(
    (s) => s.id !== 'verify-product-origin'
  );
  const missingSkillRes = evaluateWellKnownAgentCard(missingOriginSkill, {
    headers: agentHeaders,
    latencyMs: 10,
  });
  assert.equal(missingSkillRes.pass, false);
  const skillCheck = missingSkillRes.checks.find((c) => c.id === 'required_skills_present');
  assert.equal(skillCheck?.pass, false);
  assert.match(skillCheck.message, /verify-product-origin/);

  const baseServer = () => JSON.parse(fixtures.wellKnownMcpServerCard.body);
  const okServerRes = evaluateWellKnownMcpServerCard(baseServer(), {
    headers: serverHeaders,
    latencyMs: 10,
  });
  assert.equal(okServerRes.checks.find((c) => c.id === 'description_valid')?.pass, true);
  assert.equal(okServerRes.pass, true);

  const exactMaxCard = baseServer();
  exactMaxCard.description = `verify_product_origin ${'x'.repeat(MAX_MCP_SERVER_CARD_DESCRIPTION_CHARS - 22)}`;
  assert.equal(exactMaxCard.description.length, MAX_MCP_SERVER_CARD_DESCRIPTION_CHARS);
  const exactMaxRes = evaluateWellKnownMcpServerCard(exactMaxCard, {
    headers: serverHeaders,
    latencyMs: 10,
  });
  assert.equal(exactMaxRes.checks.find((c) => c.id === 'description_valid')?.pass, true);

  const secret = 'alice@example.com 0912345678';
  const badCases = [
    ['missing', (c) => delete c.description],
    ['empty', (c) => { c.description = '   '; }],
    ['non-string', (c) => { c.description = 12345; }],
    ['too-long', (c) => { c.description = `verify_product_origin ${secret} ${'a'.repeat(80)}`; }],
    ['missing-tool', (c) => { c.description = `Rate MCP zero-PII ${secret}`; }],
  ];
  for (const [label, mutate] of badCases) {
    const mutated = baseServer();
    mutate(mutated);
    const res = evaluateWellKnownMcpServerCard(mutated, {
      headers: serverHeaders,
      latencyMs: 10,
    });
    assert.equal(res.pass, false, `server-card should fail for ${label}`);
    const descCheck = res.checks.find((c) => c.id === 'description_valid');
    assert.equal(descCheck?.pass, false, `description_valid should fail for ${label}`);
    assert.equal(JSON.stringify(res).includes('alice@example.com'), false, `leaked email for ${label}`);
    assert.equal(JSON.stringify(res).includes('0912345678'), false, `leaked phone for ${label}`);
  }
});

test('issue #6446: server-card enforces canonical links.aiPlugin and links.agentCard cross-links', () => {
  const fixtures = buildDryRunFixtures();
  const serverHeaders = fixtures.wellKnownMcpServerCard.headers;
  const baseServer = () => JSON.parse(fixtures.wellKnownMcpServerCard.body);

  const okRes = evaluateWellKnownMcpServerCard(baseServer(), {
    headers: serverHeaders,
    latencyMs: 10,
  });
  assert.equal(okRes.pass, true);
  assert.equal(okRes.checks.find((c) => c.id === 'canonical_rate_urls')?.pass, true);

  const secret = 'alice@example.com-secretpass';
  const badCases = [
    ['missing-aiPlugin', (c) => delete c.links.aiPlugin, /links\.aiPlugin/],
    ['missing-agentCard', (c) => delete c.links.agentCard, /links\.agentCard/],
    ['wrong-path-aiPlugin', (c) => { c.links.aiPlugin = `${CANONICAL_RATE_ORIGIN}/.well-known/other.json?token=${secret}`; }, /links\.aiPlugin/],
    ['wrong-path-agentCard', (c) => { c.links.agentCard = `${CANONICAL_RATE_ORIGIN}/.well-known/other-card.json?token=${secret}`; }, /links\.agentCard/],
    ['foreign-host-aiPlugin', (c) => { c.links.aiPlugin = `https://user:${secret}@evil.example/.well-known/ai-plugin.json`; }, null],
    ['foreign-host-agentCard', (c) => { c.links.agentCard = `https://user:${secret}@evil.example/.well-known/agent-card.json`; }, null],
  ];
  for (const [label, mutate, expectedPattern] of badCases) {
    const mutated = baseServer();
    mutate(mutated);
    const res = evaluateWellKnownMcpServerCard(mutated, {
      headers: serverHeaders,
      latencyMs: 10,
    });
    assert.equal(res.pass, false, `server-card should fail for ${label}`);
    const urlCheck = res.checks.find((c) => c.id === 'canonical_rate_urls');
    assert.equal(urlCheck?.pass, false, `canonical_rate_urls should fail for ${label}`);
    if (expectedPattern) {
      assert.match(String(urlCheck?.sample ?? ''), expectedPattern, `sample for ${label}`);
    }
    assert.equal(JSON.stringify(res).includes(secret), false, `leaked secret for ${label}`);
  }
});

test('probe source preserves CodeQL URL substring safety and ASCII hyphen hygiene', () => {
  const source = fs.readFileSync(PROBE_SOURCE_PATH, 'utf8');
  assert.equal(source.includes('.includes(CANONICAL_RATE_ORIGIN)'), false);
  assert.equal(UNICODE_DASH_RE.test(source), false);
  assert.equal(hasCanonicalRateOriginUrl('See https://rate.vn/smartphones/iphone-16'), true);
  assert.equal(hasCanonicalRateOriginUrl('See https://rate.vn.evil.example/smartphones/iphone-16'), false);
});
