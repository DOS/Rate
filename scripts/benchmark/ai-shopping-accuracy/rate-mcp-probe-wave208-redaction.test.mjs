import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { checkStructuredHygiene } from './ai-feature-scorer.mjs';
import {
  buildDryRunFixtures,
  evaluateMcpPromptsList,
  evaluateMcpResourceTemplatesList,
  evaluateMcpResourcesList,
  evaluateMcpToolsList,
  evaluateWellKnownMcpServerCard,
  runAgentContractProbe,
} from './run-agent-contract-probe.mjs';
import {
  buildOfflineAiToolsDryRunFixtures,
  buildOfflineExtendedMcpToolsDryRunFixtures,
  checkCitationHttpStatus,
  redactAndBoundErrorText,
  runAiToolsProbe,
  runExtendedMcpToolsProbe,
  runRateMcpBenchmark,
  scoreEffectivePriceResponse,
  verifyLiveRetailerOfferUrl,
} from './run-rate-mcp-probe.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const NOW_ISO = '2026-12-28T06:00:00.000Z';

function jsonRpcOk(id, result, status = 200) {
  return new Response(JSON.stringify({ jsonrpc: '2.0', id, result }), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function jsonRpcErr(id, error, status = 502) {
  return new Response(JSON.stringify({ jsonrpc: '2.0', id, error }), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function createExtendedMockFetch(extendedOverrides = {}) {
  const baseFixtures = buildOfflineExtendedMcpToolsDryRunFixtures({
    observedAt: NOW_ISO,
  });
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
        capabilities: { tools: {} },
      });
    }
    if (body.method === 'tools/call') {
      const toolName = body.params?.name;
      const payload = Object.prototype.hasOwnProperty.call(extendedOverrides, toolName)
        ? extendedOverrides[toolName]
        : baseFixtures[toolName];
      return jsonRpcOk(body.id, { structuredContent: payload });
    }
    return jsonRpcOk(body.id, { isError: true, content: [] });
  };
}

test('Wave 208 #6245: runAiToolsProbe redacts and bounds initialize RPC errors without leaking PII', async () => {
  const email = 'buyer.secret@example.com';
  const phone = '0912345678';
  const jwt = ['eyJhbGciOiJIUzI1NiJ9', 'eyJzdWIiOiJ1c2VyIn0', 'signature1234567890'].join('.');
  const padding = 'x'.repeat(260);

  let thrown = null;
  try {
    await runAiToolsProbe({
      mcpUrl: 'https://rate.vn/api/mcp',
      delayMs: 0,
      dryRun: false,
      evaluatedAt: NOW_ISO,
      fetchImpl: async (_url, init = {}) => {
        const body = JSON.parse(String(init.body || '{}'));
        return jsonRpcErr(
          body.id,
          {
            code: -32001,
            message: `Init failed for ${email} phone ${phone} token ${jwt} ${padding}`,
            data: { secret_email: email, secret_token: jwt },
          },
          502
        );
      },
    });
  } catch (err) {
    thrown = err;
  }

  assert.ok(thrown instanceof Error);
  assert.ok(thrown.message.includes('MCP initialize failed (HTTP 502)'));
  assert.ok(thrown.message.length <= 200);
  assert.equal(thrown.message.includes(email), false);
  assert.equal(thrown.message.includes(phone), false);
  assert.equal(thrown.message.includes(jwt), false);
  assert.equal(thrown.message.includes('secret_email'), false);
  assert.equal(thrown.message.includes('x'.repeat(180)), false);
});

test('Wave 208 #6245: runAiToolsProbe redacts tool/resource/caught errors and sets piiFree accurately', async () => {
  const baseFixtures = buildOfflineAiToolsDryRunFixtures({
    category: 'smartphones',
    observedAt: NOW_ISO,
  });
  const email = 'leak.user@example.com';
  const phone = '0987654321';
  const jwt = ['eyJhbGciOiJIUzI1NiJ9', 'eyJzdWIiOiJhZG1pbiJ9', 'sig_abcdef1234567890'].join('.');
  const padding = 'y'.repeat(260);

  const mockFetch = async (_url, init = {}) => {
    const body = JSON.parse(String(init.body || '{}'));
    if (body.method === 'initialize') {
      return jsonRpcOk(body.id, {
        protocolVersion: '2025-06-18',
        serverInfo: { name: 'rate-mcp-mock', version: '1.0.0' },
        capabilities: { tools: {}, resources: {} },
      });
    }
    if (body.method === 'tools/call') {
      const toolName = body.params?.name;
      // rpcError with PII + oversized payload
      if (toolName === 'match_shopping_intent') {
        return jsonRpcErr(
          body.id,
          {
            code: -32000,
            message: `Bad upstream for ${email} ${phone} ${padding}`,
            data: { leaked_email: email },
          },
          502
        );
      }
      // structuredContent error with JWT + email
      if (toolName === 'advise_buy_or_wait') {
        return jsonRpcOk(
          body.id,
          {
            isError: true,
            structuredContent: {
              ok: false,
              error: `Auth failed ${email} ${jwt} ${padding}`,
              raw_secret: email,
            },
          },
          500
        );
      }
      // Clean tool error without PII
      if (toolName === 'get_genuine_deals') {
        return jsonRpcOk(
          body.id,
          {
            isError: true,
            structuredContent: {
              ok: false,
              error: 'Temporarily overloaded',
            },
          },
          503
        );
      }
      // Unexpected thrown Error with raw PII
      if (toolName === 'optimize_combo_cart') {
        throw new Error(`Socket hangup user=${email} phone=${phone} ${padding}`);
      }
      return jsonRpcOk(body.id, { structuredContent: baseFixtures[toolName] });
    }
    if (body.method === 'resources/read') {
      return jsonRpcErr(
        body.id,
        {
          code: -32004,
          message: `Digest error for ${email} ${jwt} ${padding}`,
          data: { contact: phone },
        },
        500
      );
    }
    return jsonRpcOk(body.id, { isError: true, content: [] });
  };

  const report = await runAiToolsProbe({
    mcpUrl: 'https://rate.vn/api/mcp',
    delayMs: 0,
    dryRun: false,
    category: 'smartphones',
    evaluatedAt: NOW_ISO,
    fetchImpl: mockFetch,
  });

  // 1. rpcError with PII
  const rpcEntry = report.tools.match_shopping_intent;
  assert.equal(rpcEntry.status, 'fail');
  assert.equal(rpcEntry.httpStatus, 502);
  assert.equal(rpcEntry.scored.piiFree, false);
  assert.ok(rpcEntry.scored.errors[0].startsWith('probe_error:'));
  assert.ok(rpcEntry.scored.errors[0].length <= 220);
  const rpcJoined = rpcEntry.scored.errors.join(' | ');
  assert.equal(rpcJoined.includes(email), false);
  assert.equal(rpcJoined.includes(phone), false);
  assert.equal(rpcJoined.includes('leaked_email'), false);
  assert.equal(rpcJoined.includes('y'.repeat(180)), false);
  assert.ok(rpcJoined.includes('pii_detected:'));

  // 2. data error with PII
  const dataEntry = report.tools.advise_buy_or_wait;
  assert.equal(dataEntry.status, 'fail');
  assert.equal(dataEntry.httpStatus, 500);
  assert.equal(dataEntry.scored.piiFree, false);
  const dataJoined = dataEntry.scored.errors.join(' | ');
  assert.equal(dataJoined.includes(email), false);
  assert.equal(dataJoined.includes(jwt), false);
  assert.equal(dataJoined.includes('raw_secret'), false);
  assert.ok(dataJoined.includes('email_detected'));
  assert.ok(dataJoined.includes('jwt_token_detected'));

  // 3. Clean error stays piiFree: true
  const cleanEntry = report.tools.get_genuine_deals;
  assert.equal(cleanEntry.status, 'fail');
  assert.equal(cleanEntry.httpStatus, 503);
  assert.equal(cleanEntry.scored.piiFree, true);
  assert.ok(cleanEntry.scored.errors[0].includes('HTTP 503'));
  assert.ok(cleanEntry.scored.errors[0].includes('Temporarily overloaded'));

  // 4. Caught thrown error is redacted, bounded, and sets piiFree: false
  const caughtEntry = report.tools.optimize_combo_cart;
  assert.equal(caughtEntry.status, 'fail');
  assert.equal(caughtEntry.httpStatus, null);
  assert.equal(caughtEntry.scored.piiFree, false);
  assert.ok(caughtEntry.scored.errors[0].length <= 220);
  const caughtJoined = caughtEntry.scored.errors.join(' | ');
  assert.equal(caughtJoined.includes(email), false);
  assert.equal(caughtJoined.includes(phone), false);
  assert.equal(caughtJoined.includes('y'.repeat(180)), false);
  assert.ok(caughtJoined.includes('[redacted-email]'));
  assert.ok(caughtJoined.includes('[redacted-phone]'));
  assert.ok(caughtJoined.includes('pii_detected:'));

  // 5. Resource read error is redacted, bounded, and sets piiFree: false
  const resEntry = report.resources.digest_deals_category;
  assert.equal(resEntry.status, 'fail');
  assert.equal(resEntry.httpStatus, 500);
  assert.equal(resEntry.scored.piiFree, false);
  assert.ok(resEntry.scored.errors[0].length <= 220);
  const resJoined = resEntry.scored.errors.join(' | ');
  assert.equal(resJoined.includes(email), false);
  assert.equal(resJoined.includes(phone), false);
  assert.equal(resJoined.includes(jwt), false);
  assert.ok(resJoined.includes('pii_detected:'));
});

test('Wave 208 #6245: runAiToolsProbe scans resource error contents and uri for PII when rpcError is null', async () => {
  const baseFixtures = buildOfflineAiToolsDryRunFixtures({
    category: 'smartphones',
    observedAt: NOW_ISO,
  });
  const email = 'digest.owner@example.com';

  const report = await runAiToolsProbe({
    mcpUrl: 'https://rate.vn/api/mcp',
    delayMs: 0,
    dryRun: false,
    category: `smartphones-${email}`,
    evaluatedAt: NOW_ISO,
    fetchImpl: async (_url, init = {}) => {
      const body = JSON.parse(String(init.body || '{}'));
      if (body.method === 'initialize') {
        return jsonRpcOk(body.id, {
          protocolVersion: '2025-06-18',
          serverInfo: { name: 'rate-mcp-mock', version: '1.0.0' },
          capabilities: { tools: {}, resources: {} },
        });
      }
      if (body.method === 'resources/read') {
        return jsonRpcOk(
          body.id,
          {
            isError: true,
            contents: [{ uri: 'rate://digest/deals', text: `Error contact: ${email}` }],
          },
          500
        );
      }
      return jsonRpcOk(body.id, { structuredContent: baseFixtures[body.params?.name] });
    },
  });

  const resEntry = report.resources.digest_deals_category;
  assert.equal(resEntry.status, 'fail');
  assert.equal(resEntry.httpStatus, 500);
  assert.equal(resEntry.scored.piiFree, false);
  const joined = resEntry.scored.errors.join(' | ');
  assert.equal(joined.includes(email), false);
  assert.ok(joined.includes('[redacted-email]'));
  assert.ok(joined.includes('pii_detected:'));
  assert.equal(JSON.stringify(report).includes(email), false);
  assert.equal(report.category.includes('[redacted-email]'), true);
  assert.equal(report.digestUri.includes('[redacted-email]'), true);
  assert.equal(report.resources.digest_deals_category.uri.includes('[redacted-email]'), true);
});

test('Wave 208 #6245: runAiToolsProbe scans plain-text non-JSON tool errors and runRateMcpBenchmark redacts init errors', async () => {
  const baseFixtures = buildOfflineAiToolsDryRunFixtures({
    category: 'smartphones',
    observedAt: NOW_ISO,
  });
  const email = 'plaintext.leak@example.com';

  const report = await runAiToolsProbe({
    mcpUrl: 'https://rate.vn/api/mcp',
    delayMs: 0,
    dryRun: false,
    category: 'smartphones',
    evaluatedAt: NOW_ISO,
    fetchImpl: async (_url, init = {}) => {
      const body = JSON.parse(String(init.body || '{}'));
      if (body.method === 'initialize') {
        return jsonRpcOk(body.id, {
          protocolVersion: '2025-06-18',
          serverInfo: { name: 'rate-mcp-mock', version: '1.0.0' },
          capabilities: { tools: {}, resources: {} },
        });
      }
      if (body.method === 'tools/call' && body.params?.name === 'verify_product_origin') {
        return jsonRpcOk(
          body.id,
          {
            isError: true,
            content: [{ type: 'text', text: `Plaintext backend error for ${email}` }],
          },
          500
        );
      }
      if (body.method === 'resources/read') {
        return jsonRpcOk(body.id, { contents: [baseFixtures.digest_deals_category] });
      }
      return jsonRpcOk(body.id, { structuredContent: baseFixtures[body.params?.name] });
    },
  });

  const entry = report.tools.verify_product_origin;
  assert.equal(entry.status, 'fail');
  assert.equal(entry.httpStatus, 500);
  assert.equal(entry.scored.piiFree, false);
  const joined = entry.scored.errors.join(' | ');
  assert.equal(joined.includes(email), false);
  assert.ok(joined.includes('[redacted-email]'));
  assert.ok(joined.includes('pii_detected:'));

  let benchErr = null;
  try {
    await runRateMcpBenchmark({
      mcpUrl: 'https://rate.vn/api/mcp',
      delayMs: 0,
      dryRun: false,
      fetchImpl: async (_url, init = {}) => {
        const body = JSON.parse(String(init.body || '{}'));
        return jsonRpcErr(
          body.id,
          {
            code: -32002,
            message: `Init error for ${email}`,
            data: { secret: email },
          },
          502
        );
      },
    });
  } catch (err) {
    benchErr = err;
  }
  assert.ok(benchErr instanceof Error);
  assert.ok(benchErr.message.includes('MCP initialize failed (HTTP 502)'));
  assert.equal(benchErr.message.includes(email), false);
  assert.ok(benchErr.message.includes('[redacted-email]'));
});

test('Wave 208 #6245: validateEffectiveCalc rejects missing voucher fields and non-zero conversion_fee_vnd for cash', async () => {
  const base = buildOfflineExtendedMcpToolsDryRunFixtures({ observedAt: NOW_ISO });

  const missingAndFeeCalc = { ...base.calculate_effective_price.best_plausible_effective_price };
  delete missingAndFeeCalc.voucher_savings_vnd;
  delete missingAndFeeCalc.price_after_voucher_vnd;
  missingAndFeeCalc.conversion_fee_vnd = 250_000;

  const failReport = await runExtendedMcpToolsProbe({
    delayMs: 0,
    evaluatedAt: NOW_ISO,
    fetchImpl: createExtendedMockFetch({
      calculate_effective_price: {
        ...base.calculate_effective_price,
        best_plausible_effective_price: missingAndFeeCalc,
        best_official_vna_effective_price: {
          ...base.calculate_effective_price.best_official_vna_effective_price,
          conversion_fee_vnd: null,
        },
      },
    }),
  });

  const errors = failReport.tools.calculate_effective_price.scored.errors;
  assert.equal(failReport.tools.calculate_effective_price.status, 'fail');
  assert.ok(errors.includes('best_plausible_effective_price_missing_voucher_savings_vnd'));
  assert.ok(errors.includes('best_plausible_effective_price_missing_price_after_voucher_vnd'));
  assert.ok(errors.includes('best_plausible_effective_price_unexpected_conversion_fee_for_cash'));
  assert.ok(errors.includes('best_official_vna_effective_price_unexpected_conversion_fee_for_cash'));

  // Non-zero conversion_fee_vnd for cash must also fail under percent discount_mode.
  const percentCashScored = scoreEffectivePriceResponse(
    {
      ...base.calculate_effective_price,
      inputs: {
        ...base.calculate_effective_price.inputs,
        discount_mode: 'percent',
        discount_amount_vnd: 0,
        installment_term: 'cash',
      },
      best_plausible_effective_price: {
        ...base.calculate_effective_price.best_plausible_effective_price,
        discount_mode: 'percent',
        installment_term: 'cash',
        conversion_fee_vnd: 100_000,
      },
      best_official_vna_effective_price: {
        ...base.calculate_effective_price.best_official_vna_effective_price,
        discount_mode: 'percent',
        installment_term: 'cash',
        conversion_fee_vnd: 0,
      },
    },
    {
      maxFreshnessHours: 24,
      evaluatedAt: NOW_ISO,
      expectedSlug: base.calculate_effective_price.product.slug,
      expectedInputs: {
        discount_mode: 'percent',
        installment_term: 'cash',
      },
    }
  );

  assert.equal(percentCashScored.pass, false);
  assert.equal(
    percentCashScored.errors.some((err) => err.includes('discount_mode_mismatch')),
    false
  );
  assert.ok(
    percentCashScored.errors.includes(
      'best_plausible_effective_price_unexpected_conversion_fee_for_cash'
    )
  );
});

test('Wave 208 #6245: verified_fallback review highlights fail when any item meets authenticity_score >= threshold', async () => {
  const base = buildOfflineExtendedMcpToolsDryRunFixtures({ observedAt: NOW_ISO });
  const threshold = base.get_item_review_highlights.trust_summary.authenticity_threshold;

  const atThresholdReport = await runExtendedMcpToolsProbe({
    delayMs: 0,
    evaluatedAt: NOW_ISO,
    fetchImpl: createExtendedMockFetch({
      get_item_review_highlights: {
        ...base.get_item_review_highlights,
        review_highlights: {
          ...base.get_item_review_highlights.review_highlights,
          selection_tier: 'verified_fallback',
          high_trust_verified_count: 0,
          returned_count: 2,
          items: [
            {
              ...base.get_item_review_highlights.review_highlights.items[0],
              id: 'fb-at-threshold',
              authenticity_score: threshold,
              verified: true,
              verdict: 'authentic',
            },
            {
              ...base.get_item_review_highlights.review_highlights.items[0],
              id: 'fb-above-threshold',
              authenticity_score: Math.min(1, threshold + 0.1),
              verified: true,
              verdict: 'authentic',
            },
          ],
        },
      },
    }),
  });

  const errors = atThresholdReport.tools.get_item_review_highlights.scored.errors;
  assert.equal(atThresholdReport.tools.get_item_review_highlights.status, 'fail');
  assert.ok(errors.includes('highlight_0_meets_high_trust_threshold_in_fallback'));
  assert.ok(errors.includes('highlight_1_meets_high_trust_threshold_in_fallback'));

  // Below threshold passes cleanly.
  const validFallbackReport = await runExtendedMcpToolsProbe({
    delayMs: 0,
    evaluatedAt: NOW_ISO,
    fetchImpl: createExtendedMockFetch({
      get_item_review_highlights: {
        ...base.get_item_review_highlights,
        review_highlights: {
          ...base.get_item_review_highlights.review_highlights,
          selection_tier: 'verified_fallback',
          high_trust_verified_count: 0,
          returned_count: 1,
          items: [
            {
              ...base.get_item_review_highlights.review_highlights.items[0],
              id: 'fb-below-threshold',
              authenticity_score: Math.max(0.01, threshold - 0.05),
              verified: true,
              verdict: 'authentic',
            },
          ],
        },
      },
    }),
  });

  assert.equal(validFallbackReport.tools.get_item_review_highlights.status, 'pass');
});

test('Wave 208 #6272: runAiToolsProbe redacts separator-aware VN phones in rawErrorText and marks piiFree false', async () => {
  const baseFixtures = buildOfflineAiToolsDryRunFixtures({
    category: 'smartphones',
    observedAt: NOW_ISO,
  });
  const spacedPhone = '0912 345 678';
  const dashedPhone = '0987-654-321';
  const intlPhone = '+84 909.111.222';
  const parenIntlPhone = '(+84) 912 345 678';
  const parenLocalPhone = '(0912) 345 678';
  const urlProsePhone = '0903 222 333';
  const isoDateRange = '2026-08-12 - 2026-08-13';
  const isoDayDateRange = '2026-08-03 - 2026-08-13';
  const orderCompactPhone = '2026-0912345678';
  const refSpacedPhone = '1234-0912 345 678';
  const longPad = 'z'.repeat(130);

  const report = await runAiToolsProbe({
    mcpUrl: 'https://rate.vn/api/mcp',
    delayMs: 0,
    dryRun: false,
    category: 'smartphones',
    evaluatedAt: NOW_ISO,
    fetchImpl: async (_url, init = {}) => {
      const body = JSON.parse(String(init.body || '{}'));
      if (body.method === 'initialize') {
        return jsonRpcOk(body.id, {
          protocolVersion: '2025-06-18',
          serverInfo: { name: 'rate-mcp-mock', version: '1.0.0' },
          capabilities: { tools: {}, resources: {} },
        });
      }
      if (body.method === 'tools/call') {
        const name = body.params?.name;
        if (name === 'verify_product_origin') {
          return jsonRpcOk(
            body.id,
            {
              isError: true,
              content: [{ type: 'text', text: `Upstream failed. Contact: ${spacedPhone}` }],
            },
            500
          );
        }
        if (name === 'advise_buy_or_wait') {
          return jsonRpcOk(
            body.id,
            {
              isError: true,
              content: [{ type: 'text', text: `Error ${longPad} tel:${dashedPhone}` }],
            },
            502
          );
        }
        if (name === 'get_genuine_deals') {
          return jsonRpcOk(
            body.id,
            {
              isError: true,
              content: [{ type: 'text', text: `Dial ${intlPhone} or ${parenIntlPhone} or ${parenLocalPhone}` }],
            },
            503
          );
        }
        if (name === 'optimize_combo_cart') {
          return jsonRpcOk(
            body.id,
            {
              isError: true,
              content: [
                {
                  type: 'text',
                  text: `https://rate.vn/help call ${urlProsePhone} Order ${orderCompactPhone} ref ${refSpacedPhone}`,
                },
              ],
            },
            500
          );
        }
        if (name === 'match_shopping_intent') {
          return jsonRpcOk(
            body.id,
            {
              isError: true,
              content: [
                {
                  type: 'text',
                  text: `Maintenance window ${isoDateRange} and ${isoDayDateRange}`,
                },
              ],
            },
            503
          );
        }
      }
      if (body.method === 'resources/read') {
        return jsonRpcOk(body.id, { contents: [baseFixtures.digest_deals_category] });
      }
      return jsonRpcOk(body.id, { structuredContent: baseFixtures[body.params?.name] });
    },
  });

  const spacedEntry = report.tools.verify_product_origin;
  assert.equal(spacedEntry.status, 'fail');
  assert.equal(spacedEntry.scored.piiFree, false);
  const spacedJoined = spacedEntry.scored.errors.join(' | ');
  assert.equal(spacedJoined.includes(spacedPhone), false);
  assert.ok(spacedJoined.includes('[redacted-phone]'));
  assert.ok(spacedJoined.includes('phone_detected'));

  const dashedEntry = report.tools.advise_buy_or_wait;
  assert.equal(dashedEntry.status, 'fail');
  assert.equal(dashedEntry.scored.piiFree, false);
  const dashedJoined = dashedEntry.scored.errors.join(' | ');
  assert.equal(dashedJoined.includes(dashedPhone), false);
  assert.equal(dashedJoined.includes('0987'), false);
  assert.ok(dashedJoined.includes('phone_detected'));

  const intlEntry = report.tools.get_genuine_deals;
  assert.equal(intlEntry.status, 'fail');
  assert.equal(intlEntry.scored.piiFree, false);
  const intlJoined = intlEntry.scored.errors.join(' | ');
  assert.equal(intlJoined.includes(intlPhone), false);
  assert.equal(intlJoined.includes(parenIntlPhone), false);
  assert.equal(intlJoined.includes(parenLocalPhone), false);
  assert.ok(intlJoined.includes('[redacted-phone]'));
  assert.ok(intlJoined.includes('phone_detected'));

  const urlProseEntry = report.tools.optimize_combo_cart;
  assert.equal(urlProseEntry.status, 'fail');
  assert.equal(urlProseEntry.scored.piiFree, false);
  const urlProseJoined = urlProseEntry.scored.errors.join(' | ');
  assert.equal(urlProseJoined.includes(urlProsePhone), false);
  assert.equal(urlProseJoined.includes('0912345678'), false);
  assert.equal(urlProseJoined.includes('0912 345 678'), false);
  assert.ok(urlProseJoined.includes('[redacted-phone]'));
  assert.ok(urlProseJoined.includes('phone_detected'));

  const dateRangeEntry = report.tools.match_shopping_intent;
  assert.equal(dateRangeEntry.status, 'fail');
  assert.equal(dateRangeEntry.scored.piiFree, true);
  const dateRangeJoined = dateRangeEntry.scored.errors.join(' | ');
  assert.ok(dateRangeJoined.includes(isoDateRange));
  assert.ok(dateRangeJoined.includes(isoDayDateRange));
  assert.equal(dateRangeJoined.includes('[redacted-phone]'), false);
});

test('Wave 208 #6272: runAiToolsProbe redacts digestEntry.scored.expectedCategory while comparing against raw category', async () => {
  const email = 'user@example.com';
  const rawCategory = `smartphones-${email}`;
  const baseFixtures = buildOfflineAiToolsDryRunFixtures({
    category: 'smartphones',
    observedAt: NOW_ISO,
  });
  const matchingDigestText = baseFixtures.digest_deals_category.text.replace(
    /^(-\s*(?:Category|Danh mục):\s*)smartphones$/m,
    `$1${rawCategory}`
  );

  const report = await runAiToolsProbe({
    mcpUrl: 'https://rate.vn/api/mcp',
    delayMs: 0,
    dryRun: false,
    category: rawCategory,
    evaluatedAt: NOW_ISO,
    fetchImpl: async (_url, init = {}) => {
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
          contents: [
            {
              uri: `rate://digest/deals/${rawCategory}`,
              mimeType: 'text/markdown',
              text: matchingDigestText,
            },
          ],
        });
      }
      return jsonRpcOk(body.id, { structuredContent: baseFixtures[body.params?.name] });
    },
  });

  const digestScored = report.resources.digest_deals_category.scored;
  assert.equal(
    digestScored.errors.some((e) => e.startsWith('category_header_mismatch:')),
    false
  );
  assert.equal(
    digestScored.errors.includes('category_counts_leakage'),
    true
  );
  assert.equal(
    digestScored.errors.some((e) => e.startsWith('category_counts_leakage:')),
    false
  );
  assert.equal(digestScored.categoryConsistent, false);
  assert.equal(digestScored.piiFree, false);
  assert.equal(digestScored.expectedCategory.includes(email), false);
  assert.ok(digestScored.expectedCategory.includes('[redacted-email]'));
  assert.equal(JSON.stringify(report).includes(email), false);
});

test('Wave 208 #6272: runAiToolsProbe scans 2nd error text block and text blocks alongside clean structuredContent', async () => {
  const baseFixtures = buildOfflineAiToolsDryRunFixtures({
    category: 'smartphones',
    observedAt: NOW_ISO,
  });
  const email = 'second.block@example.com';

  const report = await runAiToolsProbe({
    mcpUrl: 'https://rate.vn/api/mcp',
    delayMs: 0,
    dryRun: false,
    category: 'smartphones',
    evaluatedAt: NOW_ISO,
    fetchImpl: async (_url, init = {}) => {
      const body = JSON.parse(String(init.body || '{}'));
      if (body.method === 'initialize') {
        return jsonRpcOk(body.id, {
          protocolVersion: '2025-06-18',
          serverInfo: { name: 'rate-mcp-mock', version: '1.0.0' },
          capabilities: { tools: {}, resources: {} },
        });
      }
      if (body.method === 'tools/call') {
        const name = body.params?.name;
        // 1st text block is clean plain text; 2nd text block leaks email
        if (name === 'verify_product_origin') {
          return jsonRpcOk(
            body.id,
            {
              isError: true,
              content: [
                { type: 'text', text: 'Generic upstream failure' },
                { type: 'text', text: `Debug owner: ${email}` },
              ],
            },
            500
          );
        }
        // Clean structuredContent alongside text block leaking email
        if (name === 'optimize_combo_cart') {
          return jsonRpcOk(
            body.id,
            {
              isError: true,
              structuredContent: { ok: false, error: 'Upstream unavailable' },
              content: [{ type: 'text', text: `Support ticket ${email}` }],
            },
            503
          );
        }
      }
      if (body.method === 'resources/read') {
        return jsonRpcOk(body.id, { contents: [baseFixtures.digest_deals_category] });
      }
      return jsonRpcOk(body.id, { structuredContent: baseFixtures[body.params?.name] });
    },
  });

  const secondBlockEntry = report.tools.verify_product_origin;
  assert.equal(secondBlockEntry.status, 'fail');
  assert.equal(secondBlockEntry.scored.piiFree, false);
  const secondJoined = secondBlockEntry.scored.errors.join(' | ');
  assert.equal(secondJoined.includes(email), false);
  assert.ok(secondJoined.includes('email_detected'));

  const alongsideEntry = report.tools.optimize_combo_cart;
  assert.equal(alongsideEntry.status, 'fail');
  assert.equal(alongsideEntry.scored.piiFree, false);
  const alongsideJoined = alongsideEntry.scored.errors.join(' | ');
  assert.equal(alongsideJoined.includes(email), false);
  assert.ok(alongsideJoined.includes('email_detected'));
});

test('Wave 208 #6284: scorer invalid enums and verdict redact JWT, email, VN phone, CCCD, and IMEI without leaking raw values', async () => {
  const jwt = ['eyJhbGciOiJIUzI1NiJ9', 'eyJzdWIiOiJzY29yZXIifQ', 'sig_9876543210abcdef'].join('.');
  const email = 'scorer.leak@example.com';
  const vnPhone = '0912 345 678';
  const vnPhoneIntl = '+84 909.111.222';
  const cccd = 'CCCD 079123456789';
  const imeiLabel = 'IMEI 123456789012345';
  const imeiBare = '987654321098765';
  const allSecrets = [jwt, email, vnPhone, vnPhoneIntl, cccd, imeiLabel, imeiBare];

  const baseAi = buildOfflineAiToolsDryRunFixtures({
    category: 'smartphones',
    observedAt: NOW_ISO,
  });

  // 1. Check each PII class in scoreBuyOrWaitToolResponse verdict & confidenceBand via runAiToolsProbe.
  const aiCases = [
    { verdict: jwt, band: email, expectedVerdict: '[redacted-jwt]', expectedBand: '[redacted-email]' },
    { verdict: email, band: vnPhone, expectedVerdict: '[redacted-email]', expectedBand: '[redacted-phone]' },
    { verdict: vnPhone, band: vnPhoneIntl, expectedVerdict: '[redacted-phone]', expectedBand: '[redacted-phone]' },
    { verdict: cccd, band: imeiLabel, expectedVerdict: '[redacted-id]', expectedBand: '[redacted-imei]' },
    { verdict: imeiBare, band: jwt, expectedVerdict: '[redacted-imei]', expectedBand: '[redacted-jwt]' },
  ];

  for (const tc of aiCases) {
    const report = await runAiToolsProbe({
      mcpUrl: 'https://rate.vn/api/mcp',
      delayMs: 0,
      dryRun: false,
      category: 'smartphones',
      evaluatedAt: NOW_ISO,
      fetchImpl: async (_url, init = {}) => {
        const body = JSON.parse(String(init.body || '{}'));
        if (body.method === 'initialize') {
          return jsonRpcOk(body.id, {
            protocolVersion: '2025-06-18',
            serverInfo: { name: 'rate-mcp-mock', version: '1.0.0' },
            capabilities: { tools: {}, resources: {} },
          });
        }
        if (body.method === 'tools/call' && body.params?.name === 'advise_buy_or_wait') {
          return jsonRpcOk(body.id, {
            structuredContent: {
              ...baseAi.advise_buy_or_wait,
              verdict: tc.verdict,
              confidenceBand: tc.band,
            },
          });
        }
        if (body.method === 'resources/read') {
          return jsonRpcOk(body.id, { contents: [baseAi.digest_deals_category] });
        }
        return jsonRpcOk(body.id, { structuredContent: baseAi[body.params?.name] });
      },
    });

    const scored = report.tools.advise_buy_or_wait.scored;
    assert.equal(report.tools.advise_buy_or_wait.status, 'fail');
    assert.equal(scored.verdict, null);
    assert.equal(scored.piiFree, false);
    assert.ok(scored.errors.includes(`invalid_verdict:${tc.expectedVerdict}`));
    assert.ok(scored.errors.includes(`invalid_confidence_band:${tc.expectedBand}`));
    const serialized = JSON.stringify(report);
    for (const secret of allSecrets) {
      assert.equal(serialized.includes(secret), false, `Raw secret leaked: ${secret}`);
    }
    for (const err of scored.errors) {
      assert.ok(err.length <= 200);
    }
  }

  // 2. Valid verdict is still echoed unchanged.
  const validAiReport = await runAiToolsProbe({
    mcpUrl: 'https://rate.vn/api/mcp',
    delayMs: 0,
    dryRun: false,
    category: 'smartphones',
    evaluatedAt: NOW_ISO,
    fetchImpl: async (_url, init = {}) => {
      const body = JSON.parse(String(init.body || '{}'));
      if (body.method === 'initialize') {
        return jsonRpcOk(body.id, {
          protocolVersion: '2025-06-18',
          serverInfo: { name: 'rate-mcp-mock', version: '1.0.0' },
          capabilities: { tools: {}, resources: {} },
        });
      }
      if (body.method === 'resources/read') {
        return jsonRpcOk(body.id, { contents: [baseAi.digest_deals_category] });
      }
      return jsonRpcOk(body.id, { structuredContent: baseAi[body.params?.name] });
    },
  });
  assert.equal(
    validAiReport.tools.advise_buy_or_wait.scored.verdict,
    baseAi.advise_buy_or_wait.verdict
  );

  // 3. Extended scorer invalid enum fields via runExtendedMcpToolsProbe.
  const baseExt = buildOfflineExtendedMcpToolsDryRunFixtures({ observedAt: NOW_ISO });
  const extReport = await runExtendedMcpToolsProbe({
    delayMs: 0,
    evaluatedAt: NOW_ISO,
    fetchImpl: createExtendedMockFetch({
      calculate_effective_price: {
        ...baseExt.calculate_effective_price,
        base_price_source: `${jwt} ${'a'.repeat(240)}`,
      },
      get_category_leaderboard: {
        ...baseExt.get_category_leaderboard,
        price_segment: `${email} ${'b'.repeat(240)}`,
        locale: `${vnPhone} ${'c'.repeat(240)}`,
      },
      get_price_history_summary: {
        ...baseExt.get_price_history_summary,
        price_summary: {
          ...baseExt.get_price_history_summary.price_summary,
          window_days: `${cccd} ${'d'.repeat(240)}`,
        },
      },
      get_item_review_highlights: {
        ...baseExt.get_item_review_highlights,
        clustered_points: {
          ...baseExt.get_item_review_highlights.clustered_points,
          source: `${imeiLabel} ${'e'.repeat(240)}`,
        },
      },
      get_chain_branches: {
        ...baseExt.get_chain_branches,
        filters: {
          ...baseExt.get_chain_branches.filters,
          sort: `${imeiBare} ${'f'.repeat(240)}`,
        },
      },
    }),
  });

  const extChecks = [
    ['calculate_effective_price', 'invalid_base_price_source:[redacted-jwt]'],
    ['get_category_leaderboard', 'invalid_price_segment:[redacted-email]'],
    ['get_category_leaderboard', 'invalid_locale:[redacted-phone]'],
    ['get_price_history_summary', 'invalid_window_days:[redacted-id]'],
    ['get_item_review_highlights', 'invalid_clustered_points_source:[redacted-imei]'],
    ['get_chain_branches', 'invalid_sort:[redacted-imei]'],
  ];

  for (const [toolName, expectedPrefix] of extChecks) {
    const entry = extReport.tools[toolName];
    assert.equal(entry.status, 'fail', `${toolName} should fail`);
    assert.ok(
      entry.scored.errors.some((e) => e.startsWith(expectedPrefix)),
      `${toolName} errors missing ${expectedPrefix}: ${JSON.stringify(entry.scored.errors)}`
    );
    for (const err of entry.scored.errors) {
      assert.ok(err.length <= 200, `${toolName} error exceeds 200 chars: ${err.length}`);
    }
  }
  assert.equal(extReport.tools.get_category_leaderboard.scored.piiFree, false);
  assert.ok(
    extReport.tools.get_category_leaderboard.scored.errors.some((e) =>
      e.includes('phone_detected')
    )
  );

  const extSerialized = JSON.stringify(extReport);
  for (const secret of allSecrets) {
    assert.equal(extSerialized.includes(secret), false, `Extended raw secret leaked: ${secret}`);
  }

  // 4. Direct scoreEffectivePriceResponse call also redacts & bounds base_price_source.
  const directScored = scoreEffectivePriceResponse(
    {
      ...baseExt.calculate_effective_price,
      base_price_source: `${email} ${vnPhone}`,
    },
    {
      maxFreshnessHours: 24,
      evaluatedAt: NOW_ISO,
      expectedSlug: baseExt.calculate_effective_price.product.slug,
    }
  );
  assert.equal(directScored.pass, false);
  const directJoined = directScored.errors.join(' | ');
  assert.equal(directJoined.includes(email), false);
  assert.equal(directJoined.includes(vnPhone), false);
  assert.ok(directJoined.includes('invalid_base_price_source:[redacted-email] [redacted-phone]'));
});

test('Wave 208 #6284: runCheck fallback PII check flags separator-aware VN phones and redacts thrown rawMsg in both probes', async () => {
  const baseAi = buildOfflineAiToolsDryRunFixtures({
    category: 'smartphones',
    observedAt: NOW_ISO,
  });
  const baseExt = buildOfflineExtendedMcpToolsDryRunFixtures({ observedAt: NOW_ISO });

  const spacedPhone = '0912 345 678';
  const intlPhone = '+84 909.111.222';
  const jwt = ['eyJhbGciOiJIUzI1NiJ9', 'eyJzdWIiOiJ0aHJvd24ifQ', 'sig_abcdef9876543210'].join('.');
  const email = 'thrown.owner@example.com';
  const cccd = 'CCCD 079123456789';
  const imei = 'IMEI 123456789012345';
  const allSecrets = [spacedPhone, intlPhone, jwt, email, cccd, imei];

  // runAiToolsProbe thrown rawMsg without err.pii
  const aiReport = await runAiToolsProbe({
    mcpUrl: 'https://rate.vn/api/mcp',
    delayMs: 0,
    dryRun: false,
    category: 'smartphones',
    evaluatedAt: NOW_ISO,
    fetchImpl: async (_url, init = {}) => {
      const body = JSON.parse(String(init.body || '{}'));
      if (body.method === 'initialize') {
        return jsonRpcOk(body.id, {
          protocolVersion: '2025-06-18',
          serverInfo: { name: 'rate-mcp-mock', version: '1.0.0' },
          capabilities: { tools: {}, resources: {} },
        });
      }
      if (body.method === 'tools/call') {
        const name = body.params?.name;
        if (name === 'match_shopping_intent') {
          throw new Error(`Dial ${spacedPhone} or ${intlPhone}`);
        }
        if (name === 'advise_buy_or_wait') {
          throw new Error(`Auth ${jwt} ${email} ${cccd} ${imei}`);
        }
      }
      if (body.method === 'resources/read') {
        return jsonRpcOk(body.id, { contents: [baseAi.digest_deals_category] });
      }
      return jsonRpcOk(body.id, { structuredContent: baseAi[body.params?.name] });
    },
  });

  const aiPhoneEntry = aiReport.tools.match_shopping_intent;
  assert.equal(aiPhoneEntry.status, 'fail');
  assert.equal(aiPhoneEntry.scored.piiFree, false);
  assert.ok(aiPhoneEntry.scored.errors.some((e) => e.includes('phone_detected')));
  assert.ok(aiPhoneEntry.scored.errors[0].includes('[redacted-phone]'));

  const aiMultiEntry = aiReport.tools.advise_buy_or_wait;
  assert.equal(aiMultiEntry.status, 'fail');
  assert.equal(aiMultiEntry.scored.piiFree, false);
  assert.ok(aiMultiEntry.scored.errors[0].includes('[redacted-jwt]'));
  assert.ok(aiMultiEntry.scored.errors[0].includes('[redacted-email]'));
  assert.ok(aiMultiEntry.scored.errors[0].includes('[redacted-id]'));
  assert.ok(aiMultiEntry.scored.errors[0].includes('[redacted-imei]'));

  const aiSerialized = JSON.stringify(aiReport);
  for (const secret of allSecrets) {
    assert.equal(aiSerialized.includes(secret), false, `AI thrown rawMsg leaked: ${secret}`);
  }

  // runExtendedMcpToolsProbe thrown rawMsg without err.pii
  const extReport = await runExtendedMcpToolsProbe({
    delayMs: 0,
    evaluatedAt: NOW_ISO,
    fetchImpl: async (_url, init = {}) => {
      const body = JSON.parse(String(init.body || '{}'));
      if (body.method === 'initialize') {
        return jsonRpcOk(body.id, {
          protocolVersion: '2025-06-18',
          serverInfo: { name: 'rate-mcp-mock', version: '1.0.0' },
          capabilities: { tools: {} },
        });
      }
      if (body.method === 'tools/call') {
        const name = body.params?.name;
        if (name === 'compare_devices_by_use_case') {
          throw new Error(`Callback ${spacedPhone}`);
        }
        if (name === 'calculate_effective_price') {
          throw new Error(`Leak ${jwt} ${email} ${cccd} ${imei}`);
        }
        return jsonRpcOk(body.id, { structuredContent: baseExt[name] });
      }
      return jsonRpcOk(body.id, { isError: true, content: [] });
    },
  });

  const extPhoneEntry = extReport.tools.compare_devices_by_use_case;
  assert.equal(extPhoneEntry.status, 'fail');
  assert.equal(extPhoneEntry.scored.piiFree, false);
  assert.ok(extPhoneEntry.scored.errors.some((e) => e.includes('phone_detected')));
  assert.ok(extPhoneEntry.scored.errors[0].includes('[redacted-phone]'));

  const extMultiEntry = extReport.tools.calculate_effective_price;
  assert.equal(extMultiEntry.status, 'fail');
  assert.equal(extMultiEntry.scored.piiFree, false);
  assert.ok(extMultiEntry.scored.errors[0].includes('[redacted-jwt]'));
  assert.ok(extMultiEntry.scored.errors[0].includes('[redacted-email]'));
  assert.ok(extMultiEntry.scored.errors[0].includes('[redacted-id]'));
  assert.ok(extMultiEntry.scored.errors[0].includes('[redacted-imei]'));

  const extSerialized = JSON.stringify(extReport);
  for (const secret of allSecrets) {
    assert.equal(extSerialized.includes(secret), false, `Extended thrown rawMsg leaked: ${secret}`);
  }
});

test('Wave 208 #6284 review: verify_product_origin drops invalid origin_status for both found states and get_genuine_deals uses fixed category leakage code', async () => {
  const jwt = ['eyJhbGciOiJIUzI1NiJ9', 'eyJzdWIiOiJvcmlnaW4ifQ', 'sig_AaBbCcDd12345678'].join('.');
  const email = 'origin.leak@example.com';
  const spacedPhone = '0912 345 678';
  const cccd = 'CCCD 079123456789';
  const imei = 'IMEI 123456789012345';

  const baseAi = buildOfflineAiToolsDryRunFixtures({
    category: 'smartphones',
    observedAt: NOW_ISO,
  });

  // 1. verify_product_origin with invalid origin_status for both found: false and found: true.
  for (const found of [false, true]) {
    for (const badStatus of [jwt, email, spacedPhone, cccd, imei]) {
      const report = await runAiToolsProbe({
        mcpUrl: 'https://rate.vn/api/mcp',
        delayMs: 0,
        dryRun: false,
        category: 'smartphones',
        evaluatedAt: NOW_ISO,
        fetchImpl: async (_url, init = {}) => {
          const body = JSON.parse(String(init.body || '{}'));
          if (body.method === 'initialize') {
            return jsonRpcOk(body.id, {
              protocolVersion: '2025-06-18',
              serverInfo: { name: 'rate-mcp-mock', version: '1.0.0' },
              capabilities: { tools: {}, resources: {} },
            });
          }
          if (body.method === 'tools/call' && body.params?.name === 'verify_product_origin') {
            return jsonRpcOk(body.id, {
              structuredContent: {
                ...baseAi.verify_product_origin,
                found,
                origin_status: badStatus,
                origin_country: null,
              },
            });
          }
          if (body.method === 'resources/read') {
            return jsonRpcOk(body.id, { contents: [baseAi.digest_deals_category] });
          }
          return jsonRpcOk(body.id, { structuredContent: baseAi[body.params?.name] });
        },
      });

      const scored = report.tools.verify_product_origin.scored;
      assert.equal(scored.originStatus, null, `found=${found} must drop invalid origin_status`);
      assert.equal(report.tools.verify_product_origin.status, 'fail', `found=${found} must fail on PII origin_status`);
      assert.equal(scored.piiFree, false, `found=${found} must mark piiFree=false for ${badStatus}`);
      if (found) {
        assert.ok(scored.errors.includes('invalid_origin_status'));
      }
      const serialized = JSON.stringify(report);
      assert.equal(serialized.includes(badStatus), false, `Raw origin_status leaked for found=${found}: ${badStatus}`);
    }
  }

  // 2. get_genuine_deals with CCCD and mixed-case JWT in deal.category must not leak raw or lowercased tokens.
  const dealFixtures = [
    { label: 'cccd', value: cccd, forbidden: ['079123456789', cccd.toLowerCase()] },
    { label: 'jwt', value: jwt, forbidden: [jwt, jwt.toLowerCase(), 'sig_aabbccdd12345678'] },
  ];
  for (const tc of dealFixtures) {
    const report = await runAiToolsProbe({
      mcpUrl: 'https://rate.vn/api/mcp',
      delayMs: 0,
      dryRun: false,
      category: 'smartphones',
      evaluatedAt: NOW_ISO,
      fetchImpl: async (_url, init = {}) => {
        const body = JSON.parse(String(init.body || '{}'));
        if (body.method === 'initialize') {
          return jsonRpcOk(body.id, {
            protocolVersion: '2025-06-18',
            serverInfo: { name: 'rate-mcp-mock', version: '1.0.0' },
            capabilities: { tools: {}, resources: {} },
          });
        }
        if (body.method === 'tools/call' && body.params?.name === 'get_genuine_deals') {
          return jsonRpcOk(body.id, {
            structuredContent: {
              ...baseAi.get_genuine_deals,
              deals: [
                {
                  ...baseAi.get_genuine_deals.deals[0],
                  category: tc.value,
                },
              ],
            },
          });
        }
        if (body.method === 'resources/read') {
          return jsonRpcOk(body.id, { contents: [baseAi.digest_deals_category] });
        }
        return jsonRpcOk(body.id, { structuredContent: baseAi[body.params?.name] });
      },
    });

    const scored = report.tools.get_genuine_deals.scored;
    assert.equal(report.tools.get_genuine_deals.status, 'fail');
    assert.equal(scored.categoryConsistent, false);
    assert.ok(scored.errors.includes('deal_0_category_leakage'));
    const serialized = JSON.stringify(report);
    for (const f of tc.forbidden) {
      assert.equal(serialized.includes(f), false, `deal.category leaked ${tc.label}: ${f}`);
    }
  }

  // 3. Public branch phone exemption in get_chain_branches still passes with piiFree: true.
  const baseExt = buildOfflineExtendedMcpToolsDryRunFixtures({ observedAt: NOW_ISO });
  const branchReport = await runExtendedMcpToolsProbe({
    delayMs: 0,
    evaluatedAt: NOW_ISO,
    fetchImpl: createExtendedMockFetch({
      get_chain_branches: {
        ...baseExt.get_chain_branches,
        branches: [
          {
            ...baseExt.get_chain_branches.branches[0],
            phone: '0912 345 678',
          },
        ],
      },
    }),
  });
  assert.equal(branchReport.tools.get_chain_branches.status, 'pass');
  assert.equal(branchReport.tools.get_chain_branches.scored.piiFree, true);
});

test('Wave 208 #6284 round 2: fixed leakage codes, separator-aware phones across all 4 remaining AI checks, and hygiene violation match stripping', async () => {
  const jwt = ['eyJhbGciOiJIUzI1NiJ9', 'eyJzdWIiOiJqd3RfbGVhayJ9', 'sig_XxYyZz1234567890'].join('.');
  const cccdUrl = 'https://rate.vn/cccd-079123456789/sample-item';
  const spacedPhone = '0912 345 678';
  const bareNationalIdRating = '079123456789/10';
  const starPhone = '0912345678 ★';

  const baseAi = buildOfflineAiToolsDryRunFixtures({
    category: 'smartphones',
    observedAt: NOW_ISO,
  });

  // 1. Fixed codes for url_category_leakage, missing_item_allocation, category_header_mismatch, markdown_link_category_leakage.
  const fixedCodeDigest = baseAi.digest_deals_category.text
    .replace(/^(-\s*(?:Category|Danh mục):\s*)smartphones$/m, `$1${jwt}`)
    .replace(/https:\/\/rate\.vn\/smartphones\/[^\s)]+/g, `https://rate.vn/${jwt}/item`);

  const fixedReport = await runAiToolsProbe({
    mcpUrl: 'https://rate.vn/api/mcp',
    delayMs: 0,
    dryRun: false,
    category: 'smartphones',
    comboItems: [jwt, 'apple-airpods-pro-2-usb-c'],
    evaluatedAt: NOW_ISO,
    fetchImpl: async (_url, init = {}) => {
      const body = JSON.parse(String(init.body || '{}'));
      if (body.method === 'initialize') {
        return jsonRpcOk(body.id, {
          protocolVersion: '2025-06-18',
          serverInfo: { name: 'rate-mcp-mock', version: '1.0.0' },
          capabilities: { tools: {}, resources: {} },
        });
      }
      if (body.method === 'tools/call' && body.params?.name === 'get_genuine_deals') {
        return jsonRpcOk(body.id, {
          structuredContent: {
            ...baseAi.get_genuine_deals,
            deals: [
              {
                ...baseAi.get_genuine_deals.deals[0],
                canonical_citation_url: cccdUrl,
              },
            ],
          },
        });
      }
      if (body.method === 'tools/call' && body.params?.name === 'optimize_combo_cart') {
        return jsonRpcOk(body.id, {
          structuredContent: {
            ...baseAi.optimize_combo_cart,
            single_store_best: {
              ...baseAi.optimize_combo_cart.single_store_best,
              allocations: baseAi.optimize_combo_cart.single_store_best.allocations.slice(1),
            },
          },
        });
      }
      if (body.method === 'resources/read') {
        return jsonRpcOk(body.id, {
          contents: [
            {
              ...baseAi.digest_deals_category,
              text: fixedCodeDigest,
            },
          ],
        });
      }
      return jsonRpcOk(body.id, { structuredContent: baseAi[body.params?.name] });
    },
  });

  assert.ok(fixedReport.tools.get_genuine_deals.scored.errors.includes('deal_0_url_category_leakage'));
  assert.ok(fixedReport.tools.optimize_combo_cart.scored.errors.includes('single_store_best_missing_item_allocation'));
  assert.ok(fixedReport.resources.digest_deals_category.scored.errors.includes('category_header_mismatch'));
  assert.ok(fixedReport.resources.digest_deals_category.scored.errors.includes('markdown_link_category_leakage'));
  const fixedJson = JSON.stringify(fixedReport);
  for (const forbidden of ['079123456789', jwt, jwt.toLowerCase(), 'sig_xxyyzz1234567890']) {
    assert.equal(fixedJson.includes(forbidden), false, `Fixed code report leaked: ${forbidden}`);
  }

  // 2. Formatted VN phone flips status=fail and piiFree=false in deals, combo, origin (found: false), and digest.
  const phoneReport = await runAiToolsProbe({
    mcpUrl: 'https://rate.vn/api/mcp',
    delayMs: 0,
    dryRun: false,
    category: 'smartphones',
    evaluatedAt: NOW_ISO,
    fetchImpl: async (_url, init = {}) => {
      const body = JSON.parse(String(init.body || '{}'));
      if (body.method === 'initialize') {
        return jsonRpcOk(body.id, {
          protocolVersion: '2025-06-18',
          serverInfo: { name: 'rate-mcp-mock', version: '1.0.0' },
          capabilities: { tools: {}, resources: {} },
        });
      }
      if (body.method === 'tools/call') {
        const name = body.params?.name;
        if (name === 'get_genuine_deals') {
          return jsonRpcOk(body.id, {
            structuredContent: {
              ...baseAi.get_genuine_deals,
              deals: [
                {
                  ...baseAi.get_genuine_deals.deals[0],
                  offer_title: `Call ${spacedPhone}`,
                },
              ],
            },
          });
        }
        if (name === 'optimize_combo_cart') {
          return jsonRpcOk(body.id, {
            structuredContent: {
              ...baseAi.optimize_combo_cart,
              summary_markdown: `${baseAi.optimize_combo_cart.summary_markdown} Contact ${spacedPhone}`,
            },
          });
        }
        if (name === 'verify_product_origin') {
          return jsonRpcOk(body.id, {
            structuredContent: {
              ...baseAi.verify_product_origin,
              found: false,
              origin_status: spacedPhone,
              origin_country: null,
            },
          });
        }
      }
      if (body.method === 'resources/read') {
        return jsonRpcOk(body.id, {
          contents: [
            {
              ...baseAi.digest_deals_category,
              text: `${baseAi.digest_deals_category.text}\n\nHotline: ${spacedPhone}`,
            },
          ],
        });
      }
      return jsonRpcOk(body.id, { structuredContent: baseAi[body.params?.name] });
    },
  });

  for (const [label, entry] of [
    ['get_genuine_deals', phoneReport.tools.get_genuine_deals],
    ['optimize_combo_cart', phoneReport.tools.optimize_combo_cart],
    ['verify_product_origin', phoneReport.tools.verify_product_origin],
    ['digest_deals_category', phoneReport.resources.digest_deals_category],
  ]) {
    assert.equal(entry.status, 'fail', `${label} must fail on formatted VN phone`);
    assert.equal(entry.scored.piiFree, false, `${label} must mark piiFree=false on formatted VN phone`);
  }
  assert.equal(phoneReport.tools.verify_product_origin.scored.originStatus, null);
  assert.equal(JSON.stringify(phoneReport).includes(spacedPhone), false);

  // 3. hygiene.violations[].match is stripped so numeric rating/ID matches never leak into reports.
  const hygieneReport = await runAiToolsProbe({
    mcpUrl: 'https://rate.vn/api/mcp',
    delayMs: 0,
    dryRun: false,
    category: 'smartphones',
    evaluatedAt: NOW_ISO,
    fetchImpl: async (_url, init = {}) => {
      const body = JSON.parse(String(init.body || '{}'));
      if (body.method === 'initialize') {
        return jsonRpcOk(body.id, {
          protocolVersion: '2025-06-18',
          serverInfo: { name: 'rate-mcp-mock', version: '1.0.0' },
          capabilities: { tools: {}, resources: {} },
        });
      }
      if (body.method === 'tools/call' && body.params?.name === 'advise_buy_or_wait') {
        return jsonRpcOk(body.id, {
          structuredContent: {
            ...baseAi.advise_buy_or_wait,
            summary_markdown: `Bad rating ${bareNationalIdRating} and ${starPhone}`,
          },
        });
      }
      if (body.method === 'resources/read') {
        return jsonRpcOk(body.id, { contents: [baseAi.digest_deals_category] });
      }
      return jsonRpcOk(body.id, { structuredContent: baseAi[body.params?.name] });
    },
  });

  const hygieneEntry = hygieneReport.tools.advise_buy_or_wait;
  assert.equal(hygieneEntry.status, 'fail');
  assert.ok(hygieneEntry.scored.hygiene.violations.length > 0);
  for (const v of hygieneEntry.scored.hygiene.violations) {
    assert.equal(Object.prototype.hasOwnProperty.call(v, 'match'), false);
  }
  const hygieneJson = JSON.stringify(hygieneReport);
  assert.equal(hygieneJson.includes('079123456789'), false);
  assert.equal(hygieneJson.includes('0912345678'), false);
});

test('Wave 211 #6285: bare 84, (84), and whitespace-split VN phones are redacted and flip piiFree false without false positives', async () => {
  const baseAi = buildOfflineAiToolsDryRunFixtures({
    category: 'smartphones',
    observedAt: NOW_ISO,
  });

  const phoneCases = [
    { label: 'bare_84_compact', raw: '84901234567', redactedCheck: '84901234567' },
    { label: 'bare_84_spaced', raw: '84 90 123 4567', redactedCheck: '84 90 123 4567' },
    { label: 'paren_84_spaced', raw: '(84) 90 123 4567', redactedCheck: '(84) 90 123 4567' },
    { label: 'multi_space_84', raw: '84    90     123    4567', redactedCheck: '90 123 4567' },
    { label: 'newline_tab_84', raw: '84\n\t   90\r\n   123\t\t4567', redactedCheck: '123' },
    { label: 'multi_space_local', raw: '0912     345    678', redactedCheck: '345' },
    { label: 'dotted_84_phone', raw: '84.901.234.567', redactedCheck: '901.234.567' },
    { label: 'mixed_dot_space_84_phone', raw: '84.901.234 567', redactedCheck: '901.234 567' },
    { label: 'mixed_dot_dash_84_phone', raw: '84.901.234-567', redactedCheck: '901.234-567' },
  ];

  // 1. Direct ai-feature-scorer checkStructuredHygiene detections
  for (const tc of phoneCases) {
    const res = checkStructuredHygiene({ message: `Contact hotline ${tc.raw} today` });
    assert.equal(res.pii.piiFree, false, `checkStructuredHygiene must flag ${tc.label}`);
    assert.ok(
      res.pii.findings.includes('phone_detected'),
      `checkStructuredHygiene findings missing phone_detected for ${tc.label}`
    );
  }

  // 2. End-to-end probe error redaction + piiFree=false for bare 84 and whitespace-split strings
  for (const tc of phoneCases) {
    const report = await runAiToolsProbe({
      mcpUrl: 'https://rate.vn/api/mcp',
      delayMs: 0,
      dryRun: false,
      category: 'smartphones',
      evaluatedAt: NOW_ISO,
      fetchImpl: async (_url, init = {}) => {
        const body = JSON.parse(String(init.body || '{}'));
        if (body.method === 'initialize') {
          return jsonRpcOk(body.id, {
            protocolVersion: '2025-06-18',
            serverInfo: { name: 'rate-mcp-mock', version: '1.0.0' },
            capabilities: { tools: {}, resources: {} },
          });
        }
        if (body.method === 'tools/call' && body.params?.name === 'verify_product_origin') {
          return jsonRpcOk(
            body.id,
            {
              isError: true,
              content: [{ type: 'text', text: `Upstream failed. Contact: ${tc.raw}` }],
            },
            500
          );
        }
        if (body.method === 'resources/read') {
          return jsonRpcOk(body.id, { contents: [baseAi.digest_deals_category] });
        }
        return jsonRpcOk(body.id, { structuredContent: baseAi[body.params?.name] });
      },
    });

    const entry = report.tools.verify_product_origin;
    assert.equal(entry.status, 'fail', `${tc.label} must fail`);
    assert.equal(entry.scored.piiFree, false, `${tc.label} must set piiFree=false`);
    const joined = entry.scored.errors.join(' | ');
    assert.equal(joined.includes(tc.raw), false, `${tc.label} leaked raw phone`);
    assert.equal(joined.includes(tc.redactedCheck), false, `${tc.label} leaked phone fragment`);
    assert.ok(joined.includes('[redacted-phone]'), `${tc.label} missing [redacted-phone]`);
    assert.ok(joined.includes('phone_detected'), `${tc.label} missing phone_detected`);
  }

  // 3. Negative checks: ISO dates, hex IDs, and numeric URL IDs must NOT false-positive.
  const safeValues = [
    '2026-08-12',
    '2026-08-12 - 2026-08-13',
    '1984-09-12 - 1984-09-13',
    '0x84901234567',
    'deadbeef84901234567',
    '84901234567abcdef',
    'a84901234567',
    '84901234567f',
    '849012345678',
    '184901234567',
    'https://rate.vn/products/84901234567',
    '  https://rate.vn/products/84901234567\n',
    'https://rate.vn/orders/84901234567?ref=1',
    '84.990.000 - 104.990.000',
    '84.990.000 512GB',
  ];

  for (const val of safeValues) {
    const res = checkStructuredHygiene({ message: val });
    assert.equal(res.pii.piiFree, true, `checkStructuredHygiene false-positive on: ${JSON.stringify(val)}`);
    assert.equal(res.pii.findings.includes('phone_detected'), false);
  }

  // Verify probe error path also avoids false positives on ISO dates, hex IDs, and standalone numeric URL IDs.
  const safeReport = await runAiToolsProbe({
    mcpUrl: 'https://rate.vn/api/mcp',
    delayMs: 0,
    dryRun: false,
    category: 'smartphones',
    evaluatedAt: NOW_ISO,
    fetchImpl: async (_url, init = {}) => {
      const body = JSON.parse(String(init.body || '{}'));
      if (body.method === 'initialize') {
        return jsonRpcOk(body.id, {
          protocolVersion: '2025-06-18',
          serverInfo: { name: 'rate-mcp-mock', version: '1.0.0' },
          capabilities: { tools: {}, resources: {} },
        });
      }
      if (body.method === 'tools/call') {
        const name = body.params?.name;
        if (name === 'match_shopping_intent') {
          return jsonRpcOk(
            body.id,
            {
              isError: true,
              content: [
                {
                  type: 'text',
                  text: 'Dates 1984-09-12 - 1984-09-13 hex 0x84901234567 id deadbeef84901234567 price 84.990.000 - 104.990.000 84.990.000 512GB',
                },
              ],
            },
            503
          );
        }
        if (name === 'get_genuine_deals') {
          return jsonRpcOk(
            body.id,
            {
              isError: true,
              content: [{ type: 'text', text: '  https://rate.vn/products/84901234567\n' }],
            },
            503
          );
        }
      }
      if (body.method === 'resources/read') {
        return jsonRpcOk(body.id, { contents: [baseAi.digest_deals_category] });
      }
      return jsonRpcOk(body.id, { structuredContent: baseAi[body.params?.name] });
    },
  });

  for (const toolName of ['match_shopping_intent', 'get_genuine_deals']) {
    const entry = safeReport.tools[toolName];
    assert.equal(entry.status, 'fail');
    assert.equal(entry.scored.piiFree, true, `${toolName} false-positive on safe values: ${JSON.stringify(entry.scored.errors)}`);
    assert.equal(entry.scored.errors.join(' | ').includes('phone_detected'), false);
  }
  assert.equal(
    safeReport.tools.match_shopping_intent.scored.errors.join(' | ').includes('[redacted-phone]'),
    false,
    'ISO dates and hex IDs must not be rewritten as [redacted-phone]'
  );
  // Note: redactAndBoundErrorText intentionally redacts phone-shaped substrings
  // inside raw error text as defense-in-depth, while hasSeparatorAwareVnPhone
  // skips standalone URLs so piiFree stays true for numeric URL IDs.
  assert.equal(safeReport.tools.get_genuine_deals.scored.piiFree, true);
});

test('Wave 212 #6310: URL-prefixed prose cannot bypass PII or 10-point hygiene checks while standalone URLs stay exempt', () => {
  // URL-prefixed prose containing VN phone must trigger phone_detected.
  const phoneBypass = checkStructuredHygiene({
    note: 'https://rate.vn/foo call 0912345678',
  });
  assert.equal(phoneBypass.pii.piiFree, false);
  assert.ok(phoneBypass.pii.findings.includes('phone_detected'));

  // URL-prefixed prose containing bare 15-digit IMEI must trigger imei_digits_detected.
  const imeiBypass = checkStructuredHygiene({
    note: 'https://rate.vn/foo 356938035643809',
  });
  assert.equal(imeiBypass.pii.piiFree, false);
  assert.ok(imeiBypass.pii.findings.includes('imei_digits_detected'));

  // URL-prefixed prose containing newline/tab-separated PII must also be flagged.
  const wsBypass = checkStructuredHygiene({
    note: 'https://rate.vn/foo\ncall 0912345678',
  });
  assert.equal(wsBypass.pii.piiFree, false);
  assert.ok(wsBypass.pii.findings.includes('phone_detected'));

  // URL-prefixed prose containing 10-point hygiene violation must fail hygiene check.
  const tenPointBypass = checkStructuredHygiene({
    note: 'https://rate.vn/foo rated 8.5/10 overall',
  });
  assert.equal(tenPointBypass.hygiene.pass, false);
  assert.equal(tenPointBypass.hygiene.hasTenPointViolation, true);

  // Invalid URL token with no internal whitespace must be scanned as display string.
  const invalidUrl = checkStructuredHygiene({
    note: 'https://:invalid-0912345678',
  });
  assert.equal(invalidUrl.pii.piiFree, false);
  assert.ok(invalidUrl.pii.findings.includes('phone_detected'));

  // Valid standalone URLs (even with leading/trailing whitespace or numeric path IDs) remain exempt.
  const standaloneUrls = [
    'https://rate.vn/products/84901234567',
    '  https://rate.vn/products/84901234567\n',
    'https://rate.vn/orders/356938035643809?ref=1',
    'https://rate.vn/products/AC0650/10',
  ];
  for (const url of standaloneUrls) {
    const res = checkStructuredHygiene({ url });
    assert.equal(res.pii.piiFree, true, `Unexpected PII flag on standalone URL: ${url}`);
    assert.equal(res.hygiene.pass, true, `Unexpected hygiene failure on standalone URL: ${url}`);
  }
});

test('Wave 211 #6286: JSON error blocks preserve bare-digit URL exemption while catching PII in non-URL fields and non-JSON raw text', async () => {
  const baseAi = buildOfflineAiToolsDryRunFixtures({
    category: 'smartphones',
    observedAt: NOW_ISO,
  });
  const jsonEmail = 'json.field@example.com';
  const jsonPhone = '0912 345 678';
  const rawPhone = '0987 654 321';
  const primitivePhone = '84901234567';
  const urlWithDigits = 'https://rate.vn/products/84901234567';

  const report = await runAiToolsProbe({
    mcpUrl: 'https://rate.vn/api/mcp',
    delayMs: 0,
    dryRun: false,
    category: 'smartphones',
    evaluatedAt: NOW_ISO,
    fetchImpl: async (_url, init = {}) => {
      const body = JSON.parse(String(init.body || '{}'));
      if (body.method === 'initialize') {
        return jsonRpcOk(body.id, {
          protocolVersion: '2025-06-18',
          serverInfo: { name: 'rate-mcp-mock', version: '1.0.0' },
          capabilities: { tools: {}, resources: {} },
        });
      }
      if (body.method === 'tools/call') {
        const name = body.params?.name;
        // 1. Valid JSON object error block with standalone bare-digit URL -> piiFree: true
        if (name === 'match_shopping_intent') {
          return jsonRpcOk(
            body.id,
            {
              isError: true,
              content: [
                {
                  type: 'text',
                  text: JSON.stringify({
                    ok: false,
                    error: 'Upstream unavailable',
                    url: urlWithDigits,
                  }),
                },
              ],
            },
            503
          );
        }
        // 2. Valid JSON array error block alongside clean structuredContent -> URL exempted
        if (name === 'get_genuine_deals') {
          return jsonRpcOk(
            body.id,
            {
              isError: true,
              structuredContent: { ok: false, error: 'Rate limited' },
              content: [
                {
                  type: 'text',
                  text: JSON.stringify([{ url: urlWithDigits, note: 'retry later' }]),
                },
              ],
            },
            503
          );
        }
        // 3. Valid JSON object error block with URL AND PII in non-URL fields -> piiFree: false
        if (name === 'advise_buy_or_wait') {
          return jsonRpcOk(
            body.id,
            {
              isError: true,
              content: [
                {
                  type: 'text',
                  text: JSON.stringify({
                    ok: false,
                    error: 'Upstream failed',
                    url: urlWithDigits,
                    contact: `Call ${jsonPhone}`,
                    owner: jsonEmail,
                  }),
                },
              ],
            },
            500
          );
        }
        // 4. Malformed non-JSON error block with raw PII -> falls back to raw string, piiFree: false
        if (name === 'optimize_combo_cart') {
          return jsonRpcOk(
            body.id,
            {
              isError: true,
              content: [
                {
                  type: 'text',
                  text: `{invalid-json Contact: ${rawPhone}`,
                },
              ],
            },
            502
          );
        }
        // 5. Valid JSON primitive (not object/array) -> falls back to raw string, piiFree: false
        if (name === 'verify_product_origin') {
          return jsonRpcOk(
            body.id,
            {
              isError: true,
              structuredContent: { ok: false, error: 'Lookup failed' },
              content: [
                {
                  type: 'text',
                  text: primitivePhone,
                },
              ],
            },
            500
          );
        }
      }
      if (body.method === 'resources/read') {
        return jsonRpcOk(body.id, { contents: [baseAi.digest_deals_category] });
      }
      return jsonRpcOk(body.id, { structuredContent: baseAi[body.params?.name] });
    },
  });

  // URL exemption preserved for JSON object & array error blocks.
  for (const toolName of ['match_shopping_intent', 'get_genuine_deals']) {
    const entry = report.tools[toolName];
    assert.equal(entry.status, 'fail', `${toolName} should remain fail on HTTP error`);
    assert.equal(
      entry.scored.piiFree,
      true,
      `${toolName} must exempt standalone URL inside JSON error block: ${JSON.stringify(entry.scored.errors)}`
    );
    assert.equal(entry.scored.errors.join(' | ').includes('phone_detected'), false);
  }

  // PII inside JSON non-URL fields is still caught.
  const jsonPiiEntry = report.tools.advise_buy_or_wait;
  assert.equal(jsonPiiEntry.status, 'fail');
  assert.equal(jsonPiiEntry.scored.piiFree, false);
  const jsonPiiJoined = jsonPiiEntry.scored.errors.join(' | ');
  assert.ok(jsonPiiJoined.includes('phone_detected'));
  assert.ok(jsonPiiJoined.includes('email_detected'));
  assert.equal(jsonPiiJoined.includes(jsonPhone), false);
  assert.equal(jsonPiiJoined.includes(jsonEmail), false);

  // Malformed non-JSON error block falls back to raw string and catches raw PII.
  const rawEntry = report.tools.optimize_combo_cart;
  assert.equal(rawEntry.status, 'fail');
  assert.equal(rawEntry.scored.piiFree, false);
  const rawJoined = rawEntry.scored.errors.join(' | ');
  assert.ok(rawJoined.includes('phone_detected'));
  assert.ok(rawJoined.includes('[redacted-phone]'));
  assert.equal(rawJoined.includes(rawPhone), false);

  // Valid JSON primitive falls back to raw string and catches bare phone.
  const primitiveEntry = report.tools.verify_product_origin;
  assert.equal(primitiveEntry.status, 'fail');
  assert.equal(primitiveEntry.scored.piiFree, false);
  const primitiveJoined = primitiveEntry.scored.errors.join(' | ');
  assert.ok(primitiveJoined.includes('phone_detected'));
  assert.equal(primitiveJoined.includes(primitivePhone), false);

  // Flattened JSON leaf scan catches numeric phone, numeric IMEI, email keys,
  // and values nested beyond depth 12.
  const keyEmail = 'key.leak@example.com';
  const numericImei = 356938035643809;
  const numericPhone = 84901234567;
  const deepPhone = '0909 111 222';
  let deepPayload = { contact: deepPhone };
  for (let i = 0; i < 15; i += 1) {
    deepPayload = { nested: deepPayload };
  }

  const leafReport = await runAiToolsProbe({
    mcpUrl: 'https://rate.vn/api/mcp',
    delayMs: 0,
    dryRun: false,
    category: 'smartphones',
    evaluatedAt: NOW_ISO,
    fetchImpl: async (_url, init = {}) => {
      const body = JSON.parse(String(init.body || '{}'));
      if (body.method === 'initialize') {
        return jsonRpcOk(body.id, {
          protocolVersion: '2025-06-18',
          serverInfo: { name: 'rate-mcp-mock', version: '1.0.0' },
          capabilities: { tools: {}, resources: {} },
        });
      }
      if (body.method === 'tools/call') {
        const name = body.params?.name;
        if (name === 'match_shopping_intent') {
          return jsonRpcOk(
            body.id,
            {
              isError: true,
              content: [
                { type: 'text', text: JSON.stringify({ error: 'x', phone: numericPhone }) },
              ],
            },
            500
          );
        }
        if (name === 'get_genuine_deals') {
          return jsonRpcOk(
            body.id,
            {
              isError: true,
              content: [
                { type: 'text', text: JSON.stringify({ device: numericImei }) },
              ],
            },
            500
          );
        }
        if (name === 'advise_buy_or_wait') {
          return jsonRpcOk(
            body.id,
            {
              isError: true,
              content: [
                { type: 'text', text: JSON.stringify({ [keyEmail]: 'not found' }) },
              ],
            },
            500
          );
        }
        if (name === 'optimize_combo_cart') {
          return jsonRpcOk(
            body.id,
            {
              isError: true,
              content: [
                { type: 'text', text: JSON.stringify(deepPayload) },
              ],
            },
            500
          );
        }
      }
      if (body.method === 'resources/read') {
        return jsonRpcOk(body.id, { contents: [baseAi.digest_deals_category] });
      }
      return jsonRpcOk(body.id, { structuredContent: baseAi[body.params?.name] });
    },
  });

  assert.equal(leafReport.tools.match_shopping_intent.scored.piiFree, false);
  assert.ok(leafReport.tools.match_shopping_intent.scored.errors.join(' | ').includes('phone_detected'));
  assert.equal(leafReport.tools.get_genuine_deals.scored.piiFree, false);
  assert.ok(leafReport.tools.get_genuine_deals.scored.errors.join(' | ').includes('imei_digits_detected'));
  assert.equal(leafReport.tools.advise_buy_or_wait.scored.piiFree, false);
  assert.ok(leafReport.tools.advise_buy_or_wait.scored.errors.join(' | ').includes('email_detected'));
  assert.equal(leafReport.tools.optimize_combo_cart.scored.piiFree, false);
  assert.ok(leafReport.tools.optimize_combo_cart.scored.errors.join(' | ').includes('phone_detected'));
  const leafSerialized = JSON.stringify(leafReport);
  assert.equal(leafSerialized.includes(String(numericPhone)), false);
  assert.equal(leafSerialized.includes(String(numericImei)), false);
  assert.equal(leafSerialized.includes(keyEmail), false);
  assert.equal(leafSerialized.includes(deepPhone), false);
});

test('Wave 211 #6286: runExtendedMcpToolsProbe redacts and bounds returned category', async () => {
  const email = 'ext.cat@example.com';
  const phone = '0912 345 678';
  const jwt = ['eyJhbGciOiJIUzI1NiJ9', 'eyJzdWIiOiJjYXRlZ29yeSJ9', 'sig_AaBbCc1234567890'].join('.');
  const rawCategory = `smartphones ${email} ${phone} ${'x'.repeat(120)}`;

  const report = await runExtendedMcpToolsProbe({
    delayMs: 0,
    category: rawCategory,
    evaluatedAt: NOW_ISO,
    fetchImpl: createExtendedMockFetch(),
  });

  assert.ok(report.category.length <= 100);
  assert.ok(report.category.endsWith('...'));
  assert.equal(report.category.includes(email), false);
  assert.equal(report.category.includes(phone), false);
  assert.ok(report.category.includes('[redacted-email]'));
  assert.ok(report.category.includes('[redacted-phone]'));

  // JWT-shaped category is redacted before lowercasing in both probes.
  const extJwtReport = await runExtendedMcpToolsProbe({
    delayMs: 0,
    category: `smartphones ${jwt}`,
    evaluatedAt: NOW_ISO,
    fetchImpl: createExtendedMockFetch(),
  });
  assert.equal(extJwtReport.category, 'smartphones [redacted-jwt]');
  assert.equal(JSON.stringify(extJwtReport).includes(jwt.toLowerCase()), false);

  const baseAi = buildOfflineAiToolsDryRunFixtures({
    category: 'smartphones',
    observedAt: NOW_ISO,
  });
  const aiJwtReport = await runAiToolsProbe({
    mcpUrl: 'https://rate.vn/api/mcp',
    delayMs: 0,
    dryRun: false,
    category: `smartphones ${jwt}`,
    evaluatedAt: NOW_ISO,
    fetchImpl: async (_url, init = {}) => {
      const body = JSON.parse(String(init.body || '{}'));
      if (body.method === 'initialize') {
        return jsonRpcOk(body.id, {
          protocolVersion: '2025-06-18',
          serverInfo: { name: 'rate-mcp-mock', version: '1.0.0' },
          capabilities: { tools: {}, resources: {} },
        });
      }
      if (body.method === 'resources/read') {
        return jsonRpcOk(body.id, { contents: [baseAi.digest_deals_category] });
      }
      return jsonRpcOk(body.id, { structuredContent: baseAi[body.params?.name] });
    },
  });
  assert.equal(aiJwtReport.category, 'smartphones [redacted-jwt]');
  assert.equal(aiJwtReport.digestUri, 'rate://digest/deals/smartphones [redacted-jwt]');
  assert.equal(
    aiJwtReport.resources.digest_deals_category.scored.expectedCategory,
    'smartphones [redacted-jwt]'
  );
  assert.equal(JSON.stringify(aiJwtReport).includes(jwt.toLowerCase()), false);

  // JWT-shaped category is also redacted and flagged when resources/read fails (503).
  const aiJwtFailReport = await runAiToolsProbe({
    mcpUrl: 'https://rate.vn/api/mcp',
    delayMs: 0,
    dryRun: false,
    category: `smartphones ${jwt}`,
    evaluatedAt: NOW_ISO,
    fetchImpl: async (_url, init = {}) => {
      const body = JSON.parse(String(init.body || '{}'));
      if (body.method === 'initialize') {
        return jsonRpcOk(body.id, {
          protocolVersion: '2025-06-18',
          serverInfo: { name: 'rate-mcp-mock', version: '1.0.0' },
          capabilities: { tools: {}, resources: {} },
        });
      }
      if (body.method === 'resources/read') {
        return jsonRpcOk(body.id, { isError: true, contents: [] }, 503);
      }
      return jsonRpcOk(body.id, { structuredContent: baseAi[body.params?.name] });
    },
  });
  const failRes = aiJwtFailReport.resources.digest_deals_category;
  assert.equal(failRes.status, 'fail');
  assert.equal(failRes.httpStatus, 503);
  assert.equal(failRes.scored.piiFree, false);
  const failResJoined = failRes.scored.errors.join(' | ');
  assert.ok(failResJoined.includes('[redacted-jwt]'));
  assert.ok(failResJoined.includes('jwt_token_detected'));
  assert.equal(JSON.stringify(aiJwtFailReport).includes(jwt), false);
  assert.equal(JSON.stringify(aiJwtFailReport).includes(jwt.toLowerCase()), false);
});

test('issue #6318: mixed-separator VN phones, hardened CCCD/IMEI redaction, duplicate JSON error keys, and raw exception redaction', async () => {
  // Codex P1 #3: mixed-separator VN phones detected & redacted; VND prices remain clean.
  for (const phone of ['84.901.000-567', '84.901.000 567', '84.901.000 - 567', '84.901.000.567']) {
    assert.equal(
      redactAndBoundErrorText(`phone=${phone}`),
      'phone=[redacted-phone]',
      `expected redaction for ${phone}`
    );
    const res = checkStructuredHygiene({ message: `call ${phone}` });
    assert.equal(res.pii.piiFree, false, `expected PII failure for ${phone}`);
    assert.equal(res.pii.findings.includes('phone_detected'), true);
  }
  for (const price of [
    '84.990.000',
    '84.990.000 VND',
    '84.990.000 - 104.990.000',
    '84.990.000 512GB',
    '84.990.000 512 GB',
    '84.990.000 - 120 reviews',
    '84.990.000 - 120 đánh giá',
    '84.990.000 100% chính hãng',
    '84.990.000 365 ngày',
  ]) {
    assert.equal(redactAndBoundErrorText(price), price, `unexpected redaction for ${price}`);
    assert.equal(checkStructuredHygiene({ message: price }).pii.piiFree, true);
  }

  // Zero-width format chars (\p{Cf}) split inside phone numbers are stripped before redaction.
  assert.equal(redactAndBoundErrorText('call 0\u200b901234567 now'), 'call [redacted-phone] now');

  // Opus/FC P2 #6: hardened CCCD & IMEI label regex parity.
  const cccd = '012345678901';
  const imei = '356938035643809';
  for (const [input, expected] of [
    [`cccd_number: ${cccd}`, '[redacted-id]'],
    [`cccd_${cccd}`, '[redacted-id]'],
    [`"cccd":"${cccd}"`, '"[redacted-id]"'],
    [`imei_number: ${imei}`, '[redacted-imei]'],
    [`imei_${imei}`, '[redacted-imei]'],
  ]) {
    const out = redactAndBoundErrorText(input);
    assert.equal(out, expected, `unexpected redaction for ${input}`);
    assert.equal(out.includes(cccd), false);
    assert.equal(out.includes(imei), false);
  }

  // Codex P2 #5: duplicate JSON keys and {"cccd":"..."} error blocks fail PII checks; URL leaves do not FP.
  const dupEmail = 'example@example.com';
  const jwt = ['eyJhbGciOiJIUzI1NiJ9', 'eyJzdWIiOiIxMjM0NTY3ODkwIn0', 'sig_test_1234567890'].join('.');
  const baseAi = buildOfflineAiToolsDryRunFixtures({ observedAt: NOW_ISO });
  const errorBlocksReport = await runAiToolsProbe({
    mcpUrl: 'https://rate.vn/api/mcp',
    delayMs: 0,
    dryRun: false,
    category: 'smartphones',
    evaluatedAt: NOW_ISO,
    fetchImpl: async (_url, init = {}) => {
      const body = JSON.parse(String(init.body || '{}'));
      if (body.method === 'initialize') {
        return jsonRpcOk(body.id, {
          protocolVersion: '2025-06-18',
          serverInfo: { name: 'rate-mcp-mock', version: '1.0.0' },
          capabilities: { tools: {}, resources: {} },
        });
      }
      if (body.method === 'tools/call') {
        const name = body.params?.name;
        if (name === 'match_shopping_intent') {
          return jsonRpcOk(
            body.id,
            {
              isError: true,
              content: [
                {
                  type: 'text',
                  text: `{"message":"example\\u0040example.com","message":"retry later"}`,
                },
              ],
            },
            503
          );
        }
        if (name === 'get_genuine_deals') {
          return jsonRpcOk(
            body.id,
            {
              isError: true,
              content: [{ type: 'text', text: `{"cccd":"${cccd}"}` }],
            },
            503
          );
        }
        if (name === 'advise_buy_or_wait') {
          return jsonRpcOk(
            body.id,
            {
              isError: true,
              content: [
                {
                  type: 'text',
                  text: `{"tok":"${jwt}","tok":"clean"}`,
                },
              ],
            },
            503
          );
        }
        if (name === 'optimize_combo_cart') {
          return jsonRpcOk(
            body.id,
            {
              isError: true,
              content: [{ type: 'text', text: '{"url":"https://rate.vn/products/84901234567"}' }],
            },
            503
          );
        }
        if (name === 'verify_product_origin') {
          return jsonRpcOk(
            body.id,
            {
              isError: true,
              content: [
                {
                  type: 'text',
                  text: '{"message":"0901234567","message":"retry later"}',
                },
              ],
            },
            503
          );
        }
      }
      if (body.method === 'resources/read') {
        return jsonRpcOk(body.id, { contents: [baseAi.digest_deals_category] });
      }
      return jsonRpcOk(body.id, { structuredContent: baseAi[body.params?.name] });
    },
  });
  const intentErr = errorBlocksReport.tools.match_shopping_intent.scored.errors.join(' | ');
  assert.ok(intentErr.includes('email_detected'), intentErr);
  assert.equal(JSON.stringify(errorBlocksReport).includes(dupEmail), false);
  const dealsErr = errorBlocksReport.tools.get_genuine_deals.scored.errors.join(' | ');
  assert.ok(dealsErr.includes('national_id_detected'), dealsErr);
  assert.equal(JSON.stringify(errorBlocksReport).includes(cccd), false);
  const adviseErr = errorBlocksReport.tools.advise_buy_or_wait.scored.errors.join(' | ');
  assert.ok(adviseErr.includes('jwt_token_detected'), adviseErr);
  assert.equal(JSON.stringify(errorBlocksReport).includes(jwt), false);
  assert.equal(errorBlocksReport.tools.optimize_combo_cart.scored.piiFree, true);
  const originErr = errorBlocksReport.tools.verify_product_origin.scored.errors.join(' | ');
  assert.ok(originErr.includes('phone_detected'), originErr);
  assert.equal(errorBlocksReport.tools.verify_product_origin.scored.piiFree, false);
  assert.equal(JSON.stringify(errorBlocksReport).includes('0901234567'), false);

  // Opus/FC P2 #8: raw exception text in checkCitationHttpStatus, verifyLiveRetailerOfferUrl, and CLI fatal catch.
  const throwingFetch = async () => {
    throw new Error(`network fail email=${dupEmail} cccd_number=${cccd} jwt=${jwt} phone=84.901.000-567`);
  };
  const citationRes = await checkCitationHttpStatus('https://rate.vn/test', ['rate.vn'], throwingFetch);
  for (const secret of [dupEmail, cccd, jwt, '84.901.000-567']) {
    assert.equal(citationRes.error.includes(secret), false, `citation error leaked ${secret}`);
  }
  const offerRes = await verifyLiveRetailerOfferUrl('https://cellphones.com.vn/test', 10000000, 2, throwingFetch);
  for (const secret of [dupEmail, cccd, jwt, '84.901.000-567']) {
    assert.equal(offerRes.error.includes(secret), false, `offer error leaked ${secret}`);
  }

  const scriptPath = path.join(__dirname, 'run-rate-mcp-probe.mjs');
  let stderr = '';
  let status = 0;
  try {
    execFileSync(
      process.execPath,
      [scriptPath, '--cases', `/nonexistent/${jwt}/cccd_number=${cccd}/${dupEmail}.json`],
      { encoding: 'utf8', stdio: 'pipe' }
    );
  } catch (err) {
    status = err.status;
    stderr = String(err.stderr || '');
  }
  assert.notEqual(status, 0);
  assert.ok(stderr.startsWith('[benchmark] Fatal error: '), stderr);
  for (const secret of [jwt, cccd, dupEmail, 'eyJhbGci']) {
    assert.equal(stderr.includes(secret), false, `fatal stderr leaked ${secret}`);
  }
});

test('issue #6322: raw JSON error scans detect double-spaced CCCD in duplicate keys and redact NFD/partially-composed qualifiers', async () => {
  const spacedCccd = '079  203  001  234';
  const baseAi = buildOfflineAiToolsDryRunFixtures({ observedAt: NOW_ISO });
  const report = await runAiToolsProbe({
    mcpUrl: 'https://rate.vn/api/mcp',
    delayMs: 0,
    dryRun: false,
    category: 'smartphones',
    evaluatedAt: NOW_ISO,
    fetchImpl: async (_url, init = {}) => {
      const body = JSON.parse(String(init.body || '{}'));
      if (body.method === 'initialize') {
        return jsonRpcOk(body.id, {
          protocolVersion: '2025-06-18',
          serverInfo: { name: 'rate-mcp-mock', version: '1.0.0' },
          capabilities: { tools: {}, resources: {} },
        });
      }
      if (body.method === 'tools/call') {
        const name = body.params?.name;
        if (name === 'get_genuine_deals') {
          return jsonRpcOk(
            body.id,
            {
              isError: true,
              content: [
                {
                  type: 'text',
                  text: `{"cccd":"${spacedCccd}","cccd":"clean"}`,
                },
              ],
            },
            503
          );
        }
        if (name === 'match_shopping_intent') {
          return jsonRpcOk(
            body.id,
            {
              isError: true,
              content: [
                {
                  type: 'text',
                  text: `{"message":"CCCD s\u00f4\u0301  ${spacedCccd}","message":"ok"}`,
                },
              ],
            },
            503
          );
        }
      }
      if (body.method === 'resources/read') {
        return jsonRpcOk(body.id, { contents: [baseAi.digest_deals_category] });
      }
      return jsonRpcOk(body.id, { structuredContent: baseAi[body.params?.name] });
    },
  });

  const dealsErr = report.tools.get_genuine_deals.scored.errors.join(' | ');
  assert.ok(dealsErr.includes('national_id_detected'), dealsErr);
  assert.equal(report.tools.get_genuine_deals.scored.piiFree, false);
  assert.equal(JSON.stringify(report).includes('079 203 001 234'), false);
  assert.equal(JSON.stringify(report).includes(spacedCccd), false);

  const intentErr = report.tools.match_shopping_intent.scored.errors.join(' | ');
  assert.ok(intentErr.includes('national_id_detected'), intentErr);
  assert.equal(report.tools.match_shopping_intent.scored.piiFree, false);
  assert.equal(JSON.stringify(report).includes('079 203 001 234'), false);

  assert.equal(redactAndBoundErrorText('CCCD s\u00f4\u0301 079203001234'), '[redacted-id]');
  assert.equal(redactAndBoundErrorText('CCCD số 079203001234'.normalize('NFD')), '[redacted-id]');
  assert.equal(redactAndBoundErrorText('CCCD: 079 203 001 234 09:30'), '[redacted-id] 09:30');
});

test('issue #6333: redactAndBoundErrorText and raw JSON checks handle CMND+phone, CMND+year/count, mixed separators, and Vietnamese prose boundaries', () => {
  assert.equal(
    redactAndBoundErrorText('CMND 025 123 456 090 123 4567'),
    '[redacted-id] [redacted-phone]'
  );
  assert.equal(
    redactAndBoundErrorText('CMND 025 123 456 1990'),
    '[redacted-id] 1990'
  );
  assert.equal(
    redactAndBoundErrorText('CMND: 025 123 456 1500 requests'),
    '[redacted-id] 1500 requests'
  );
  assert.equal(
    redactAndBoundErrorText('CCCD: 079203001-234'),
    '[redacted-id]'
  );
  assert.equal(
    redactAndBoundErrorText('CCCD: 079203001234-1'),
    '[redacted-id]-1'
  );
  assert.equal(
    redactAndBoundErrorText('CCCD: 079203001234.429'),
    '[redacted-id].429'
  );
  assert.equal(
    redactAndBoundErrorText('CCCD: 079203001234-01/01/1990'),
    '[redacted-id]-01/01/1990'
  );
  assert.equal(
    redactAndBoundErrorText('CMND 025123456-0901234567'),
    '[redacted-id]-[redacted-phone]'
  );
  assert.equal(
    redactAndBoundErrorText('CCCD: 079203001234đã được sử dụng'),
    '[redacted-id]đã được sử dụng'
  );
  assert.equal(
    redactAndBoundErrorText('CCCD: 079203001234\u200bđã được sử dụng'),
    '[redacted-id]đã được sử dụng'
  );
  assert.equal(
    redactAndBoundErrorText('CCCD: 079 203 001 234 requests'),
    '[redacted-id] requests'
  );
  assert.equal(
    redactAndBoundErrorText('CCCD: 079 203 001 234 090 123 4567'),
    '[redacted-id] [redacted-phone]'
  );
  assert.equal(
    redactAndBoundErrorText('CCCD: 079203001-2345'),
    '[redacted-id]-2345'
  );
  assert.equal(
    redactAndBoundErrorText('CMND: 123456789-1990'),
    '[redacted-id]-1990'
  );
  assert.equal(
    redactAndBoundErrorText('CMND: 123456789-12-2020'),
    '[redacted-id]-12-2020'
  );
  assert.equal(
    redactAndBoundErrorText('CMND: 123456789-123-4567'),
    '[redacted-id]-123-4567'
  );
  assert.equal(
    redactAndBoundErrorText('CMND: 123456789-2nd request'),
    '[redacted-id]-2nd request'
  );
  assert.equal(
    redactAndBoundErrorText('CMND 123456789.1500 requests'),
    '[redacted-id].1500 requests'
  );
  assert.equal(
    redactAndBoundErrorText('CCCD: 079 203 001 234-1990'),
    '[redacted-id]-1990'
  );
  assert.equal(
    redactAndBoundErrorText('CCCD: 079 203 001 234-01/01/1990'),
    '[redacted-id]-01/01/1990'
  );
  assert.equal(
    redactAndBoundErrorText('CCCD sốc 079203001234'),
    'CCCD sốc 079203001234'
  );
});

test('issue #6338: evaluateMcpResourceTemplatesList sanitizes live templateUris and duplicateTemplateUris while preserving raw parity', () => {
  const fixtures = buildDryRunFixtures();
  const baseTplPayload = JSON.parse(fixtures.mcpResourceTemplatesList.body);
  const baseCard = JSON.parse(fixtures.wellKnownMcpServerCard.body);

  const credsTemplate = 'rate://user:secretpass@extra/{slug}';
  const encodedEmailTemplate = 'rate://extra/alice%40example.com/{slug}';
  const doubleEncodedEmailTemplate = 'rate://extra/alice%2540example.com/{slug}';
  const queryTemplate = 'rate://extra/{slug}?access_token=sample_token';
  const hashTemplate = 'rate://extra/{slug}#secret_fragment_token';
  const overflowTemplate = 'rate://extra/alice%25252525252540example.com/{slug}';
  const ambiguousSplitTemplate = 'rate://extra/a//b?x=@c/{slug}';
  const authorityCredsTemplate = 'rate://user%3Aencodedpass%40extra/{slug}';

  const hostileTemplates = [
    credsTemplate,
    encodedEmailTemplate,
    doubleEncodedEmailTemplate,
    queryTemplate,
    hashTemplate,
    overflowTemplate,
    ambiguousSplitTemplate,
    authorityCredsTemplate,
  ];

  // Include duplicates of credentialed, encoded-email, and query templates.
  const livePayload = {
    ...baseTplPayload,
    result: {
      resourceTemplates: [
        ...baseTplPayload.result.resourceTemplates,
        ...hostileTemplates.map((uriTemplate, idx) => ({ uriTemplate, name: `hostile-${idx}` })),
        { uriTemplate: credsTemplate, name: 'hostile-dup-creds' },
        { uriTemplate: encodedEmailTemplate, name: 'hostile-dup-email' },
        { uriTemplate: queryTemplate, name: 'hostile-dup-query' },
      ],
    },
  };

  const liveEval = evaluateMcpResourceTemplatesList(livePayload, { latencyMs: 5 });
  assert.equal(liveEval.pass, false);
  const dupCheck = liveEval.checks.find((c) => c.id === 'templates_valid_and_unique');
  assert.equal(dupCheck.pass, false);
  assert.equal(liveEval.details.duplicateTemplateUris.length, 3);

  const serializedLive = JSON.stringify(liveEval);
  for (const secret of [
    'secretpass',
    'encodedpass',
    'alice@example.com',
    'alice%40example.com',
    'alice%2540example.com',
    'sample_token',
    'access_token',
    'secret_fragment_token',
    'user:secretpass',
  ]) {
    assert.equal(serializedLive.includes(secret), false, `liveEval leaked ${secret}`);
  }
  assert.equal(
    liveEval.details.duplicateTemplateUris.some((uri) => uri.includes('[REDACTED:credentials]')),
    true
  );
  assert.equal(
    liveEval.details.duplicateTemplateUris.some((uri) => uri.includes('[REDACTED:email]')),
    true
  );
  assert.equal(dupCheck.message.includes('[REDACTED:credentials]'), true);
  assert.equal(dupCheck.sample.includes('[REDACTED:credentials]'), true);
  assert.equal(
    liveEval.details.templateUris.some((uri) => uri === '[REDACTED]'),
    true
  );

  const mcpToolsDetails = evaluateMcpToolsList(fixtures.mcpToolsList.body, { latencyMs: 5 }).details;
  const mcpResourcesDetails = evaluateMcpResourcesList(fixtures.mcpResourcesList.body, {
    latencyMs: 5,
  }).details;
  const mcpPromptsDetails = evaluateMcpPromptsList(fixtures.mcpPromptsList.body, {
    latencyMs: 5,
  }).details;

  // Live-vs-card parity still compares raw strings: matching raw query template passes parity.
  const matchingUniqueLive = evaluateMcpResourceTemplatesList(
    {
      ...baseTplPayload,
      result: {
        resourceTemplates: [
          ...baseTplPayload.result.resourceTemplates,
          { uriTemplate: queryTemplate, name: 'query-extra' },
        ],
      },
    },
    { latencyMs: 5 }
  );
  assert.equal(matchingUniqueLive.pass, true);
  assert.equal(JSON.stringify(matchingUniqueLive).includes('sample_token'), false);

  const matchingCard = {
    ...baseCard,
    resourceTemplates: [
      ...baseCard.resourceTemplates,
      { uriTemplate: queryTemplate, name: 'query-extra' },
    ],
  };
  const parityMatch = evaluateWellKnownMcpServerCard(JSON.stringify(matchingCard), {
    headers: fixtures.wellKnownMcpServerCard.headers,
    mcpToolsDetails,
    mcpResourcesDetails,
    mcpPromptsDetails,
    mcpResourceTemplatesDetails: matchingUniqueLive.details,
    latencyMs: 5,
  });
  assert.equal(parityMatch.details.resourceTemplatesParityPassed, true);

  // Live-vs-card parity detects drift when card omits the raw query string even though both sanitize identically.
  const driftedCard = {
    ...baseCard,
    resourceTemplates: [
      ...baseCard.resourceTemplates,
      { uriTemplate: 'rate://extra/{slug}', name: 'clean-extra' },
    ],
  };
  const parityDrift = evaluateWellKnownMcpServerCard(JSON.stringify(driftedCard), {
    headers: fixtures.wellKnownMcpServerCard.headers,
    mcpToolsDetails,
    mcpResourcesDetails,
    mcpPromptsDetails,
    mcpResourceTemplatesDetails: matchingUniqueLive.details,
    latencyMs: 5,
  });
  assert.equal(parityDrift.details.resourceTemplatesParityPassed, false);
  assert.equal(JSON.stringify(parityDrift).includes('sample_token'), false);
});

test('issue #6338: performPacedFetch and buildErrorProbeRecord redact URLs and error messages on 302 redirect, 429 retry exhaustion, and thrown errors', async () => {
  const email = 'redirect.user@example.com';
  const queryVal = 'sample_param_value';
  const phone = '0912345678';
  const badUid = `${email}?access_token=${queryVal}`;

  // 302 redirect error on URL with encoded email + query string and query-bearing REST URL.
  const redirectReport = await runAgentContractProbe({
    dryRun: false,
    baseUrl: 'https://rate.vn',
    delayMs: 0,
    maxRetries: 0,
    includeWave210OriginDiscoveryProbes: true,
    originEvidenceBadUid: badUid,
    fetchImpl: async () =>
      new Response(null, {
        status: 302,
        headers: { location: `https://evil.example/?token=${queryVal}` },
      }),
  });

  const redirectDigest = redirectReport.probes.find((p) => p.id === 'ai_digest_json');
  assert.equal(redirectDigest.pass, false);
  assert.match(redirectDigest.error, /^Disallowed HTTP redirect \(302\) from https:\/\/rate\.vn\/api\/v1\/rate\/ai-digest\.$/);
  assert.equal(redirectDigest.error.includes('?format='), false);

  const redirectBadUid = redirectReport.probes.find((p) => p.id === 'origin_evidence_bad_uid_negative');
  assert.equal(redirectBadUid.pass, false);
  assert.equal(redirectBadUid.error.includes('[REDACTED:email]'), true);
  assert.equal(redirectBadUid.error.includes(email), false);
  assert.equal(redirectBadUid.error.includes(queryVal), false);
  assert.equal(redirectBadUid.error.includes('access_token'), false);
  const redirectBadUidCheck = redirectBadUid.checks.find((c) => c.id === 'request_completed');
  assert.equal(redirectBadUidCheck.message.includes(email), false);
  assert.equal(redirectBadUidCheck.sample.includes(queryVal), false);
  const redirectBadUidJson = JSON.stringify(redirectBadUid);
  assert.equal(redirectBadUidJson.includes(email), false);
  assert.equal(redirectBadUidJson.includes(queryVal), false);
  assert.equal(redirectBadUidJson.includes('access_token'), false);

  // 429 retry-exhaustion error (maxRetries: -1 hits the exhaustedError path directly).
  const exhaustedReport = await runAgentContractProbe({
    dryRun: false,
    baseUrl: 'https://rate.vn',
    delayMs: 0,
    maxRetries: -1,
    includeWave210OriginDiscoveryProbes: true,
    originEvidenceBadUid: badUid,
    fetchImpl: async () => new Response('Too Many Requests', { status: 429 }),
  });

  const exhaustedDigest = exhaustedReport.probes.find((p) => p.id === 'ai_digest_json');
  assert.equal(exhaustedDigest.pass, false);
  assert.equal(exhaustedDigest.error, 'Exhausted retries for GET https://rate.vn/api/v1/rate/ai-digest');

  const exhaustedBadUid = exhaustedReport.probes.find((p) => p.id === 'origin_evidence_bad_uid_negative');
  assert.equal(exhaustedBadUid.pass, false);
  assert.equal(exhaustedBadUid.error.includes('[REDACTED:email]'), true);
  assert.equal(exhaustedBadUid.error.includes(email), false);
  assert.equal(exhaustedBadUid.error.includes(queryVal), false);
  assert.equal(exhaustedBadUid.error.includes('access_token'), false);
  const exhaustedBadUidJson = JSON.stringify(exhaustedBadUid);
  assert.equal(exhaustedBadUidJson.includes(email), false);
  assert.equal(exhaustedBadUidJson.includes(queryVal), false);
  assert.equal(exhaustedBadUidJson.includes('access_token'), false);

  // buildErrorProbeRecord wraps arbitrary thrown error messages with redactProbeText(..., 200).
  const padding = 'x'.repeat(260);
  const thrownReport = await runAgentContractProbe({
    dryRun: false,
    baseUrl: 'https://rate.vn',
    delayMs: 0,
    maxRetries: 0,
    fetchImpl: async () => {
      throw new Error(`Socket failed for ${email} phone ${phone} \u2014 ${padding}`);
    },
  });

  const thrownProbe = thrownReport.probes[0];
  assert.equal(thrownProbe.pass, false);
  assert.ok(thrownProbe.error.length <= 200);
  assert.equal(thrownProbe.error.includes(email), false);
  assert.equal(thrownProbe.error.includes(phone), false);
  assert.equal(thrownProbe.error.includes('\u2014'), false);
  assert.equal(thrownProbe.error.includes('[REDACTED:email]'), true);
  assert.equal(thrownProbe.error.includes('[REDACTED:phone]'), true);
  const thrownCheck = thrownProbe.checks.find((c) => c.id === 'request_completed');
  assert.equal(thrownCheck.message.includes(email), false);
  assert.equal(thrownCheck.sample.includes(phone), false);
  assert.ok(thrownCheck.sample.length <= 200);
});
