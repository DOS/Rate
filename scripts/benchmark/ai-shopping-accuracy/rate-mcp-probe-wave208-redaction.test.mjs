import assert from 'node:assert/strict';
import test from 'node:test';

import {
  buildOfflineAiToolsDryRunFixtures,
  buildOfflineExtendedMcpToolsDryRunFixtures,
  runAiToolsProbe,
  runExtendedMcpToolsProbe,
  runRateMcpBenchmark,
  scoreEffectivePriceResponse,
} from './run-rate-mcp-probe.mjs';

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
    digestScored.errors.some((e) => e.startsWith('category_counts_leakage:smartphones')),
    true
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
