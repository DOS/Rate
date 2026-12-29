import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  CANONICAL_API_ORIGIN,
  CANONICAL_MCP_ORIGIN,
  CANONICAL_RATE_ORIGIN,
  DEFAULT_ORIGIN_COMPLETION_NEGATIVE_PHONE_ENCODED,
  DEFAULT_ORIGIN_COMPLETION_NEGATIVE_SERIAL,
  DEFAULT_ORIGIN_EVIDENCE_BAD_UID,
  DEFAULT_ORIGIN_EVIDENCE_UID,
  DEFAULT_ORIGIN_LOOKUP_GTIN,
  DEFAULT_ORIGIN_LOOKUP_IMEI,
  DEFAULT_ORIGIN_PROMPT_GTIN,
  ORIGIN_EXPECTED_RATELIMIT_POLICY,
  ORIGIN_PROMPT_NAME,
  buildDryRunFixtures,
  evaluateLlmsFullTxt,
  evaluateLlmsTxt,
  evaluateMcpOriginCompletionZeroPiiNegative,
  evaluateMcpOriginPromptGet,
  evaluateMcpOriginResourceRead,
  evaluateOriginEvidence,
  evaluateOriginEvidenceBadUidNegative,
  evaluateOriginLookup,
  evaluateOriginLookupImeiNegative,
  evaluateWellKnownAiPlugin,
  evaluateWellKnownApiCatalog,
  evaluateWellKnownMcpJson,
  runAgentContractProbe,
} from './run-agent-contract-probe.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PROBE_SCRIPT_PATH = path.join(HERE, 'run-agent-contract-probe.mjs');
const TEST_SOURCE_PATH = fileURLToPath(import.meta.url);
const CI_WORKFLOW_PATH = path.resolve(HERE, '../../../.github/workflows/ci.yml');

const UNICODE_DASH_RE = /[\u2013\u2014]/;
const FRESH_ISO = '2026-12-28T04:00:00.000Z';

function sha256Hex32(text) {
  return `0x${createHash('sha256').update(Buffer.from(text, 'utf8')).digest('hex')}`;
}

function makeFakeClock(startMs = 1_767_000_000_000) {
  let now = startMs;
  return {
    nowImpl: () => now,
    sleepImpl: async (ms) => {
      now += ms;
    },
  };
}

function checkById(result, id) {
  return result.checks.find((c) => c.id === id);
}

test('default, --wave200-vi, and --wave205-rest stay unchanged when wave210 is opt-out', async () => {
  const defaultReport = await runAgentContractProbe({ dryRun: true });
  assert.equal(defaultReport.summary.allPassed, true);
  assert.equal(defaultReport.summary.totalProbes, 19);
  assert.equal(defaultReport.thresholds.wave210OriginDiscoveryProbesEnabled, false);

  const wave200Report = await runAgentContractProbe({
    dryRun: true,
    includeWave200ViProbes: true,
  });
  assert.equal(wave200Report.summary.allPassed, true);
  assert.equal(wave200Report.summary.totalProbes, 26);
  assert.equal(wave200Report.thresholds.wave210OriginDiscoveryProbesEnabled, false);

  const wave205Report = await runAgentContractProbe({
    dryRun: true,
    includeWave205RestProbes: true,
  });
  assert.equal(wave205Report.summary.allPassed, true);
  assert.equal(wave205Report.summary.totalProbes, 22);
  assert.equal(wave205Report.thresholds.wave210OriginDiscoveryProbesEnabled, false);

  const wave210Report = await runAgentContractProbe({
    dryRun: true,
    includeWave210OriginDiscoveryProbes: true,
  });
  assert.equal(wave210Report.summary.allPassed, true);
  assert.equal(wave210Report.summary.totalProbes, 32);
  assert.equal(wave210Report.summary.hygienePassed, true);
  assert.equal(wave210Report.summary.canonicalUrlsPassed, true);
  assert.equal(wave210Report.summary.latencyWithinThreshold, true);
  assert.equal(wave210Report.thresholds.wave210OriginDiscoveryProbesEnabled, true);

  for (const id of [
    'origin_lookup',
    'origin_lookup_imei_negative',
    'origin_evidence',
    'origin_evidence_bad_uid_negative',
    'well_known_ai_plugin',
    'well_known_api_catalog',
    'well_known_mcp_json',
    'llms_txt',
    'llms_full_txt',
    'mcp_prompts_get_verify_product_origin',
    'mcp_resource_read_origin',
    'mcp_completion_origin_phone_encoded_negative',
    'mcp_completion_origin_serial_negative',
  ]) {
    const probe = wave210Report.probes.find((p) => p.id === id);
    assert.ok(probe, `Missing probe ${id}`);
    assert.equal(probe.pass, true, `Probe ${id} failed: ${JSON.stringify(probe.checks)}`);
  }

  const serializedWave210 = JSON.stringify(wave210Report);
  for (const forbidden of [
    DEFAULT_ORIGIN_LOOKUP_IMEI,
    DEFAULT_ORIGIN_COMPLETION_NEGATIVE_PHONE_ENCODED,
    '0901/234/567',
    '0901234567',
    DEFAULT_ORIGIN_COMPLETION_NEGATIVE_SERIAL,
    'C02XYZ12345',
  ]) {
    assert.equal(
      serializedWave210.includes(forbidden),
      false,
      `Probe report must never echo forbidden identifier: ${forbidden}`
    );
  }
});

test('evaluateOriginLookup validates matched, unmatched, freshness, headers, ratings, and hygiene', () => {
  const fixture = buildDryRunFixtures().originLookup;

  const okRes = evaluateOriginLookup(fixture.body, {
    httpStatus: 200,
    latencyMs: fixture.latencyMs,
    headers: fixture.headers,
  });
  assert.equal(okRes.pass, true);
  assert.equal(okRes.details.matched, true);
  assert.equal(okRes.details.freshnessKind, 'iso');

  const unmatchedRes = evaluateOriginLookup(
    JSON.stringify({
      ok: true,
      data: {
        matched: false,
        schemaReady: true,
        gtin: DEFAULT_ORIGIN_LOOKUP_GTIN,
        gtinKind: 'ean13',
        match: null,
      },
    }),
    {
      httpStatus: 200,
      latencyMs: 12,
      headers: {
        'content-type': 'application/json; charset=utf-8',
        'x-content-type-options': 'nosniff',
        'x-rate-data-freshness': 'unknown',
        'ratelimit-policy': ORIGIN_EXPECTED_RATELIMIT_POLICY,
      },
    }
  );
  assert.equal(unmatchedRes.pass, true);
  assert.equal(unmatchedRes.details.matched, false);
  assert.equal(unmatchedRes.details.freshnessKind, 'unknown');

  const strictFreshRes = evaluateOriginLookup(
    JSON.stringify({
      ok: true,
      data: {
        matched: false,
        schemaReady: true,
        gtin: DEFAULT_ORIGIN_LOOKUP_GTIN,
        gtinKind: 'ean13',
        match: null,
      },
    }),
    {
      httpStatus: 200,
      latencyMs: 12,
      headers: {
        'content-type': 'application/json; charset=utf-8',
        'x-content-type-options': 'nosniff',
        'x-rate-data-freshness': 'unknown',
      },
      requireTimestampFreshness: true,
    }
  );
  assert.equal(strictFreshRes.pass, false);
  assert.equal(checkById(strictFreshRes, 'freshness_header_valid')?.pass, false);

  const badHeaderRes = evaluateOriginLookup(fixture.body, {
    httpStatus: 200,
    latencyMs: 12,
    headers: {
      'content-type': 'text/plain',
      'x-rate-data-freshness': 'not-a-timestamp',
    },
  });
  assert.equal(badHeaderRes.pass, false);
  assert.equal(checkById(badHeaderRes, 'nosniff_header')?.pass, false);
  assert.equal(checkById(badHeaderRes, 'content_type_json')?.pass, false);
  assert.equal(checkById(badHeaderRes, 'freshness_header_valid')?.pass, false);

  const badScalePayload = JSON.parse(fixture.body);
  badScalePayload.data.match.expertRating5 = 8.4;
  badScalePayload.data.match.expert_score_10 = 8.4;
  badScalePayload.data.match.href = '/vi/smartphones/apple-iphone-16-pro-max-256gb';
  badScalePayload.data.match.name = 'Phone \u2014 rated 8/10';
  const badScaleRes = evaluateOriginLookup(JSON.stringify(badScalePayload), {
    httpStatus: 200,
    latencyMs: 12,
    headers: fixture.headers,
  });
  assert.equal(badScaleRes.pass, false);
  assert.equal(checkById(badScaleRes, 'rating_scale_5_only')?.pass, false);
  assert.equal(checkById(badScaleRes, 'canonical_rate_urls')?.pass, false);
  assert.equal(checkById(badScaleRes, 'hygiene_5star_only')?.pass, false);
  assert.equal(checkById(badScaleRes, 'hygiene_ascii_hyphens')?.pass, false);

  const wrongGtin = JSON.parse(fixture.body);
  wrongGtin.data.gtin = '4006381333931';
  const wrongGtinRes = evaluateOriginLookup(JSON.stringify(wrongGtin), {
    httpStatus: 200,
    latencyMs: 12,
    headers: fixture.headers,
  });
  assert.equal(checkById(wrongGtinRes, 'schema_valid')?.pass, false);

  // Valid 84-prefixed UPC-A and 0x-prefixed hex32 attestation hashes must not trigger phone PII false positives.
  const upc84 = '842776100009';
  const upc84Fixture = buildDryRunFixtures({ originGtin: upc84 }).originLookup;
  const upc84Payload = JSON.parse(upc84Fixture.body);
  upc84Payload.data.match.attestation = {
    attestationUid: '0x123456789012345678901234567890abcdef1234567890abcdef1234567890ab',
    schemaUid: '0x098765432109876543210987654321abcdef0987654321abcdef0987654321ab',
    evidenceBundleHash: '0x1111222233334444555566667777888899990000aaaabbbbccccddddeeeeffff',
    txHash: '0x8427761000091234567890abcdef1234567890abcdef1234567890abcdef1234',
  };
  const upc84Res = evaluateOriginLookup(JSON.stringify(upc84Payload), {
    httpStatus: 200,
    latencyMs: 12,
    headers: upc84Fixture.headers,
    expectedGtin: upc84,
  });
  assert.equal(upc84Res.pass, true, JSON.stringify(upc84Res.checks));
  assert.equal(checkById(upc84Res, 'pii_redaction')?.pass, true);
});

test('evaluateOriginLookupImeiNegative enforces 400 fail-closed, no-store, and zero IMEI echo', () => {
  const fixture = buildDryRunFixtures().originLookupImeiNegative;
  const okRes = evaluateOriginLookupImeiNegative(fixture.body, {
    httpStatus: 400,
    latencyMs: fixture.latencyMs,
    headers: fixture.headers,
  });
  assert.equal(okRes.pass, true);
  assert.equal(okRes.details.echoedImei, false);

  const wrongStatusRes = evaluateOriginLookupImeiNegative(fixture.body, {
    httpStatus: 200,
    latencyMs: 10,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'public, max-age=60',
      'x-rate-data-freshness': 'bad',
    },
  });
  assert.equal(wrongStatusRes.pass, false);
  assert.equal(checkById(wrongStatusRes, 'http_400')?.pass, false);
  assert.equal(checkById(wrongStatusRes, 'nosniff_header')?.pass, false);
  assert.equal(checkById(wrongStatusRes, 'cache_control_no_store')?.pass, false);
  assert.equal(checkById(wrongStatusRes, 'freshness_header_valid')?.pass, false);

  const echoedBody = JSON.stringify({
    ok: false,
    code: 'IMEI_NOT_ALLOWED',
    reason: 'imei_rejected',
    error: `Rejected IMEI ${DEFAULT_ORIGIN_LOOKUP_IMEI}`,
  });
  const echoedRes = evaluateOriginLookupImeiNegative(echoedBody, {
    httpStatus: 400,
    latencyMs: 10,
    headers: fixture.headers,
  });
  assert.equal(echoedRes.pass, false);
  assert.equal(checkById(echoedRes, 'no_imei_echo')?.pass, false);
  assert.equal(JSON.stringify(echoedRes).includes(DEFAULT_ORIGIN_LOOKUP_IMEI), false);

  for (const field of ['code', 'reason']) {
    const fieldEcho = JSON.stringify({
      ok: false,
      code: field === 'code' ? `ERR_${DEFAULT_ORIGIN_LOOKUP_IMEI}` : 'IMEI_NOT_ALLOWED',
      reason: field === 'reason' ? `bad_${DEFAULT_ORIGIN_LOOKUP_IMEI}` : 'imei_rejected',
      error: 'Rejected.',
    });
    const fieldEchoRes = evaluateOriginLookupImeiNegative(fieldEcho, {
      httpStatus: 400,
      latencyMs: 10,
      headers: fixture.headers,
    });
    assert.equal(fieldEchoRes.pass, false);
    assert.equal(checkById(fieldEchoRes, 'no_imei_echo')?.pass, false);
    assert.equal(
      JSON.stringify(fieldEchoRes).includes(DEFAULT_ORIGIN_LOOKUP_IMEI),
      false,
      `IMEI leaked into report details.${field}`
    );
  }

  const wrongCodeRes = evaluateOriginLookupImeiNegative(
    JSON.stringify({ ok: false, code: 'INVALID_GTIN', reason: 'invalid_checksum', error: 'bad' }),
    { httpStatus: 400, latencyMs: 10, headers: fixture.headers }
  );
  assert.equal(checkById(wrongCodeRes, 'error_envelope_valid')?.pass, false);
});

test('evaluateOriginEvidence validates X-Content-SHA256 integrity, immutable caching, and 404 mode', () => {
  const fixture = buildDryRunFixtures().originEvidence;
  const okRes = evaluateOriginEvidence(fixture.body, {
    httpStatus: 200,
    latencyMs: fixture.latencyMs,
    headers: fixture.headers,
  });
  assert.equal(okRes.pass, true);
  assert.equal(okRes.details.shaMatchesBody, true);
  assert.equal(okRes.details.contentSha256, sha256Hex32(fixture.body));
  assert.equal(okRes.safeHeaders['x-content-sha256'], sha256Hex32(fixture.body));

  const tamperedRes = evaluateOriginEvidence(`${fixture.body} `, {
    httpStatus: 200,
    latencyMs: 10,
    headers: fixture.headers,
  });
  assert.equal(tamperedRes.pass, false);
  assert.equal(checkById(tamperedRes, 'x_content_sha256_valid')?.pass, true);
  assert.equal(checkById(tamperedRes, 'x_content_sha256_matches_body')?.pass, false);

  const badHeaderRes = evaluateOriginEvidence(fixture.body, {
    httpStatus: 200,
    latencyMs: 10,
    headers: {
      'content-type': 'text/plain',
      'cache-control': 'no-store',
      'x-content-sha256': 'not-a-sha256',
      'x-rate-data-freshness': 'invalid',
    },
  });
  assert.equal(badHeaderRes.pass, false);
  assert.equal(checkById(badHeaderRes, 'nosniff_header')?.pass, false);
  assert.equal(checkById(badHeaderRes, 'content_type_json')?.pass, false);
  assert.equal(checkById(badHeaderRes, 'cache_control_immutable')?.pass, false);
  assert.equal(checkById(badHeaderRes, 'x_content_sha256_valid')?.pass, false);
  assert.equal(checkById(badHeaderRes, 'freshness_header_valid')?.pass, false);

  const notFoundBody = JSON.stringify({
    ok: false,
    code: 'EVIDENCE_NOT_FOUND',
    error: 'Attestation evidence not found.',
  });
  const notFoundHeaders = {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'public, s-maxage=60, stale-while-revalidate=120',
    'x-content-type-options': 'nosniff',
    'x-rate-data-freshness': 'unknown',
    'ratelimit-policy': ORIGIN_EXPECTED_RATELIMIT_POLICY,
  };
  assert.equal(
    evaluateOriginEvidence(notFoundBody, {
      httpStatus: 404,
      latencyMs: 10,
      headers: notFoundHeaders,
      allowNotFound: false,
    }).pass,
    false
  );
  const allowed404 = evaluateOriginEvidence(notFoundBody, {
    httpStatus: 404,
    latencyMs: 10,
    headers: notFoundHeaders,
    allowNotFound: true,
  });
  assert.equal(allowed404.pass, true);
  assert.equal(allowed404.details.notFoundFallback, true);

  const bad404Code = evaluateOriginEvidence(
    JSON.stringify({ ok: false, code: 'OTHER', error: 'missing' }),
    { httpStatus: 404, latencyMs: 10, headers: notFoundHeaders, allowNotFound: true }
  );
  assert.equal(checkById(bad404Code, 'error_envelope_valid')?.pass, false);
});

test('evaluateOriginEvidenceBadUidNegative rejects malformed UIDs with 400 and no-store', () => {
  const fixture = buildDryRunFixtures().originEvidenceBadUidNegative;
  const okRes = evaluateOriginEvidenceBadUidNegative(fixture.body, {
    httpStatus: 400,
    latencyMs: fixture.latencyMs,
    headers: fixture.headers,
  });
  assert.equal(okRes.pass, true);

  const badRes = evaluateOriginEvidenceBadUidNegative(
    JSON.stringify({ ok: false, code: 'WRONG', error: 'Bad \u2013 uid' }),
    {
      httpStatus: 404,
      latencyMs: 10,
      headers: {
        'content-type': 'text/plain',
        'cache-control': 'public, max-age=60',
      },
    }
  );
  assert.equal(badRes.pass, false);
  assert.equal(checkById(badRes, 'http_400')?.pass, false);
  assert.equal(checkById(badRes, 'nosniff_header')?.pass, false);
  assert.equal(checkById(badRes, 'cache_control_no_store')?.pass, false);
  assert.equal(checkById(badRes, 'content_type_json')?.pass, false);
  assert.equal(checkById(badRes, 'error_envelope_valid')?.pass, false);
  assert.equal(checkById(badRes, 'hygiene_ascii_hyphens')?.pass, false);
});

test('evaluateWellKnownAiPlugin validates schema, canonical URLs, headers, and hygiene', () => {
  const fixture = buildDryRunFixtures().wellKnownAiPlugin;
  assert.equal(
    evaluateWellKnownAiPlugin(fixture.body, {
      httpStatus: 200,
      latencyMs: fixture.latencyMs,
      headers: fixture.headers,
    }).pass,
    true
  );

  const broken = JSON.parse(fixture.body);
  broken.auth = { type: 'oauth' };
  broken.api.is_user_authenticated = true;
  broken.logo_url = 'https://evil.example/logo.png';
  broken.contact_email = 'bad@example.com';
  broken.description_for_human = 'Rated 9/10 \u2014 great';
  const badRes = evaluateWellKnownAiPlugin(JSON.stringify(broken), {
    httpStatus: 200,
    latencyMs: 10,
    headers: { 'content-type': 'text/html' },
  });
  assert.equal(badRes.pass, false);
  assert.equal(checkById(badRes, 'nosniff_header')?.pass, false);
  assert.equal(checkById(badRes, 'content_type_json')?.pass, false);
  assert.equal(checkById(badRes, 'schema_valid')?.pass, false);
  assert.equal(checkById(badRes, 'canonical_rate_urls')?.pass, false);
  assert.equal(checkById(badRes, 'hygiene_5star_only')?.pass, false);
  assert.equal(checkById(badRes, 'hygiene_ascii_hyphens')?.pass, false);
});

test('evaluateWellKnownApiCatalog enforces application/linkset+json; charset=utf-8 and anchors', () => {
  const fixture = buildDryRunFixtures().wellKnownApiCatalog;
  assert.equal(
    evaluateWellKnownApiCatalog(fixture.body, {
      httpStatus: 200,
      latencyMs: fixture.latencyMs,
      headers: fixture.headers,
    }).pass,
    true
  );

  const wrongCt = evaluateWellKnownApiCatalog(fixture.body, {
    httpStatus: 200,
    latencyMs: 10,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'x-content-type-options': 'nosniff',
    },
  });
  assert.equal(checkById(wrongCt, 'content_type_linkset')?.pass, false);

  const missingCharset = evaluateWellKnownApiCatalog(fixture.body, {
    httpStatus: 200,
    latencyMs: 10,
    headers: {
      'content-type': 'application/linkset+json',
      'x-content-type-options': 'nosniff',
    },
  });
  assert.equal(checkById(missingCharset, 'content_type_linkset')?.pass, false);

  const badBody = JSON.stringify({
    linkset: [
      {
        anchor: `${CANONICAL_RATE_ORIGIN}/vi/api`,
        'service-doc': [{ href: `${CANONICAL_RATE_ORIGIN}/en/developers`, type: 'text/html' }],
      },
    ],
  });
  const badRes = evaluateWellKnownApiCatalog(badBody, {
    httpStatus: 200,
    latencyMs: 10,
    headers: fixture.headers,
  });
  assert.equal(badRes.pass, false);
  assert.equal(checkById(badRes, 'required_anchors_present')?.pass, false);
  assert.equal(checkById(badRes, 'canonical_rate_urls')?.pass, false);
});

test('evaluateWellKnownMcpJson enforces streamable-http, readOnly, and surface counts', () => {
  const fixture = buildDryRunFixtures().wellKnownMcpJson;
  assert.equal(
    evaluateWellKnownMcpJson(fixture.body, {
      httpStatus: 200,
      latencyMs: fixture.latencyMs,
      headers: fixture.headers,
    }).pass,
    true
  );

  const broken = JSON.parse(fixture.body);
  broken.authentication.readOnly = false;
  broken.tools = broken.tools.slice(0, 3);
  broken.tools[0].readOnly = false;
  broken.documentationUrl = `${CANONICAL_RATE_ORIGIN}/vi/developers#mcp`;
  broken.citationPolicy.requireCanonicalCitationUrl = false;
  const badRes = evaluateWellKnownMcpJson(JSON.stringify(broken), {
    httpStatus: 200,
    latencyMs: 10,
    headers: fixture.headers,
  });
  assert.equal(badRes.pass, false);
  assert.equal(checkById(badRes, 'schema_valid')?.pass, false);
  assert.equal(checkById(badRes, 'surface_counts_valid')?.pass, false);
  assert.equal(checkById(badRes, 'canonical_rate_urls')?.pass, false);
});

test('evaluateLlmsTxt enforces text/plain; charset=utf-8, markers, canonical URLs, and hygiene', () => {
  const fixture = buildDryRunFixtures().llmsTxt;
  assert.equal(
    evaluateLlmsTxt(fixture.body, {
      httpStatus: 200,
      latencyMs: fixture.latencyMs,
      headers: fixture.headers,
    }).pass,
    true
  );

  const wrongCt = evaluateLlmsTxt(fixture.body, {
    httpStatus: 200,
    latencyMs: 10,
    headers: {
      'content-type': 'text/markdown; charset=utf-8',
      'x-content-type-options': 'nosniff',
    },
  });
  assert.equal(checkById(wrongCt, 'content_type_text_plain')?.pass, false);

  const missingCharset = evaluateLlmsTxt(fixture.body, {
    httpStatus: 200,
    latencyMs: 10,
    headers: {
      'content-type': 'text/plain',
      'x-content-type-options': 'nosniff',
    },
  });
  assert.equal(checkById(missingCharset, 'content_type_text_plain')?.pass, false);

  const badText = '# Other\n\nSee https://rate.vn/vi/deals and score 7/10 \u2014 bad.';
  const badRes = evaluateLlmsTxt(badText, {
    httpStatus: 200,
    latencyMs: 10,
    headers: fixture.headers,
  });
  assert.equal(badRes.pass, false);
  assert.equal(checkById(badRes, 'content_non_empty')?.pass, false);
  assert.equal(checkById(badRes, 'required_sections_present')?.pass, false);
  assert.equal(checkById(badRes, 'canonical_rate_urls')?.pass, false);
  assert.equal(checkById(badRes, 'hygiene_5star_only')?.pass, false);
  assert.equal(checkById(badRes, 'hygiene_ascii_hyphens')?.pass, false);
});

test('runAgentContractProbe live mode calls all 8 Wave 210 endpoints and permits live 404 on origin-evidence', async () => {
  const dry = buildDryRunFixtures();
  const seen = [];
  const { nowImpl, sleepImpl } = makeFakeClock();

  const fetchImpl = async (url, init = {}) => {
    const parsed = new URL(url);
    const accept = init.headers?.Accept ?? init.headers?.accept ?? null;
    seen.push({ pathname: parsed.pathname, search: parsed.search, accept });

    if (parsed.pathname === '/api/mcp' && init?.body) {
      const rpc = JSON.parse(String(init.body));
      const reply = (fx) => {
        const parsedBody = JSON.parse(fx.body);
        parsedBody.id = rpc.id;
        return new Response(JSON.stringify(parsedBody), {
          status: fx.httpStatus,
          headers: fx.headers,
        });
      };
      if (rpc.method === 'tools/list') return reply(dry.mcpToolsList);
      if (rpc.method === 'prompts/list') return reply(dry.mcpPromptsList);
      if (rpc.method === 'prompts/get') {
        return rpc.params?.name === ORIGIN_PROMPT_NAME
          ? reply(dry.mcpPromptsGetVerifyOrigin)
          : reply(dry.mcpPromptsGet);
      }
      if (rpc.method === 'resources/list') return reply(dry.mcpResourcesList);
      if (rpc.method === 'resources/templates/list') return reply(dry.mcpResourceTemplatesList);
      if (rpc.method === 'resources/read') {
        if (rpc.params?.uri === 'rate://llms.txt') {
          return reply(dry.mcpResourceReadLlmsTxt);
        }
        if (rpc.params?.uri === `rate://origin/${DEFAULT_ORIGIN_PROMPT_GTIN}`) {
          return reply(dry.mcpResourceReadOrigin);
        }
        return reply(dry.mcpResourceReadDigestDeals);
      }
      if (rpc.method === 'completion/complete') {
        if (rpc.params?.ref?.uri === 'rate://digest/deals/{category}') {
          return reply(dry.mcpCompletionComplete);
        }
        if (rpc.params?.ref?.uri === 'rate://origin/{code}') {
          if (rpc.params.argument?.value === DEFAULT_ORIGIN_COMPLETION_NEGATIVE_PHONE_ENCODED) {
            return reply(dry.mcpCompletionOriginPhoneEncodedNegative);
          }
          if (rpc.params.argument?.value === DEFAULT_ORIGIN_COMPLETION_NEGATIVE_SERIAL) {
            return reply(dry.mcpCompletionOriginSerialNegative);
          }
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
    if (parsed.pathname === '/api/v1/rate/ai-digest') {
      const isCat = parsed.searchParams.get('category') === 'smartphones';
      const isMd = parsed.searchParams.get('format') === 'markdown';
      const fx = isCat
        ? isMd
          ? dry.aiDigestCategoryMarkdown
          : dry.aiDigestCategoryJson
        : isMd
          ? dry.aiDigestMarkdown
          : dry.aiDigestJson;
      return new Response(fx.body, { status: fx.httpStatus, headers: fx.headers });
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
    if (parsed.pathname === '/api/v1/rate/origin-lookup') {
      const code = parsed.searchParams.get('code');
      const fx = code === DEFAULT_ORIGIN_LOOKUP_IMEI ? dry.originLookupImeiNegative : dry.originLookup;
      return new Response(fx.body, { status: fx.httpStatus, headers: fx.headers });
    }
    if (parsed.pathname === `/api/v1/rate/origin-evidence/${DEFAULT_ORIGIN_EVIDENCE_UID}.json`) {
      return new Response(
        JSON.stringify({
          ok: false,
          code: 'EVIDENCE_NOT_FOUND',
          error: 'Attestation evidence not found.',
        }),
        {
          status: 404,
          headers: {
            'content-type': 'application/json; charset=utf-8',
            'cache-control': 'public, s-maxage=60, stale-while-revalidate=120',
            'x-content-type-options': 'nosniff',
            'x-rate-data-freshness': 'unknown',
            'ratelimit-policy': ORIGIN_EXPECTED_RATELIMIT_POLICY,
          },
        }
      );
    }
    if (parsed.pathname === `/api/v1/rate/origin-evidence/${DEFAULT_ORIGIN_EVIDENCE_BAD_UID}`) {
      const fx = dry.originEvidenceBadUidNegative;
      return new Response(fx.body, { status: fx.httpStatus, headers: fx.headers });
    }
    if (parsed.pathname === '/.well-known/ai-plugin.json') {
      const fx = dry.wellKnownAiPlugin;
      return new Response(fx.body, { status: fx.httpStatus, headers: fx.headers });
    }
    if (parsed.pathname === '/.well-known/api-catalog') {
      const fx = dry.wellKnownApiCatalog;
      return new Response(fx.body, { status: fx.httpStatus, headers: fx.headers });
    }
    if (parsed.pathname === '/.well-known/mcp.json') {
      const fx = dry.wellKnownMcpJson;
      return new Response(fx.body, { status: fx.httpStatus, headers: fx.headers });
    }
    if (parsed.pathname === '/llms.txt') {
      const fx = dry.llmsTxt;
      return new Response(fx.body, { status: fx.httpStatus, headers: fx.headers });
    }
    if (parsed.pathname === '/llms-full.txt') {
      const fx = dry.llmsFullTxt;
      return new Response(fx.body, { status: fx.httpStatus, headers: fx.headers });
    }
    throw new Error(`Unexpected live fetch path: ${parsed.pathname}${parsed.search}`);
  };

  const report = await runAgentContractProbe({
    dryRun: false,
    includeWave210OriginDiscoveryProbes: true,
    delayMs: 0,
    fetchImpl,
    sleepImpl,
    nowImpl,
  });

  assert.equal(report.summary.allPassed, true, JSON.stringify(report.violations));
  assert.equal(report.summary.totalProbes, 32);
  assert.equal(
    seen.some((s) => s.pathname === '/.well-known/api-catalog' && s.accept?.includes('application/linkset+json')),
    true
  );
  assert.equal(
    seen.some((s) => s.pathname === '/llms.txt' && s.accept === 'text/plain'),
    true
  );
  assert.equal(
    seen.some((s) => s.pathname === '/llms-full.txt' && s.accept === 'text/plain'),
    true
  );
  assert.equal(
    seen.some((s) => s.pathname === '/api/v1/rate/origin-lookup' && s.search === `?code=${DEFAULT_ORIGIN_LOOKUP_GTIN}`),
    true
  );
  assert.equal(
    seen.some((s) => s.pathname === '/api/v1/rate/origin-lookup' && s.search === `?code=${DEFAULT_ORIGIN_LOOKUP_IMEI}`),
    true
  );
  assert.equal(
    report.probes.find((p) => p.id === 'origin_evidence')?.details.notFoundFallback,
    true
  );
  assert.equal(JSON.stringify(report).includes(DEFAULT_ORIGIN_LOOKUP_IMEI), false);

  // Explicit --origin-evidence-uid must NOT silently accept 404 in live mode.
  const explicitUid = `0x${'ab'.repeat(32)}`;
  const explicitFetchImpl = async (url, init = {}) => {
    const parsed = new URL(url);
    if (parsed.pathname === `/api/v1/rate/origin-evidence/${explicitUid}.json`) {
      return new Response(
        JSON.stringify({
          ok: false,
          code: 'EVIDENCE_NOT_FOUND',
          error: 'Attestation evidence not found.',
        }),
        {
          status: 404,
          headers: {
            'content-type': 'application/json; charset=utf-8',
            'cache-control': 'public, s-maxage=60, stale-while-revalidate=120',
            'x-content-type-options': 'nosniff',
            'x-rate-data-freshness': 'unknown',
            'ratelimit-policy': ORIGIN_EXPECTED_RATELIMIT_POLICY,
          },
        }
      );
    }
    return fetchImpl(url, init);
  };
  const explicitReport = await runAgentContractProbe({
    dryRun: false,
    includeWave210OriginDiscoveryProbes: true,
    originEvidenceUid: explicitUid,
    delayMs: 0,
    fetchImpl: explicitFetchImpl,
    sleepImpl,
    nowImpl,
  });
  assert.equal(explicitReport.summary.allPassed, false);
  assert.equal(
    explicitReport.probes.find((p) => p.id === 'origin_evidence')?.pass,
    false
  );
  assert.equal(
    explicitReport.probes.find((p) => p.id === 'origin_evidence')?.details.notFoundFallback,
    false
  );
});

test('runAgentContractProbe rejects invalid origin override options', async () => {
  await assert.rejects(
    () => runAgentContractProbe({ dryRun: true, originGtin: 'abc123' }),
    /Invalid originGtin/
  );
  await assert.rejects(
    () => runAgentContractProbe({ dryRun: true, originEvidenceUid: '0x1234' }),
    /Invalid originEvidenceUid/
  );
  await assert.rejects(
    () => runAgentContractProbe({ dryRun: true, originImeiNegative: '123' }),
    /Invalid originImeiNegative/
  );
});

test('CLI --dry-run --wave210-origin-discovery exits 0 with 32 passing probes', () => {
  const stdout = execFileSync(
    process.execPath,
    [PROBE_SCRIPT_PATH, '--dry-run', '--wave210-origin-discovery'],
    { encoding: 'utf8' }
  );
  assert.match(stdout, /status=PASS checks=281\/281 \(100%\)/);
});

test('CI workflow wires agent-contract-probe-wave210-origin-discovery.test.mjs into node --test', () => {
  const ci = fs.readFileSync(CI_WORKFLOW_PATH, 'utf8');
  assert.match(
    ci,
    /node --test[^\n]*scripts\/benchmark\/ai-shopping-accuracy\/agent-contract-probe-wave210-origin-discovery\.test\.mjs/
  );
});

test('probe source and wave210 test contain zero Unicode em/en-dashes', () => {
  assert.equal(UNICODE_DASH_RE.test(fs.readFileSync(PROBE_SCRIPT_PATH, 'utf8')), false);
  assert.equal(UNICODE_DASH_RE.test(fs.readFileSync(TEST_SOURCE_PATH, 'utf8')), false);
  assert.ok(FRESH_ISO.endsWith('Z'));
  assert.equal(CANONICAL_API_ORIGIN, 'https://api.rate.vn');
  assert.equal(CANONICAL_MCP_ORIGIN, 'https://mcp.rate.vn');
});

test('Wave 210 Codex regression: forbidden origin keys and 15-digit IMEI scan in data.match', () => {
  const fixture = buildDryRunFixtures().originLookup;

  for (const key of ['imei', 'imei1', 'imei2', 'serial', 'serialNumber', 'IMEI_1']) {
    const payload = JSON.parse(fixture.body);
    payload.data.match[key] = DEFAULT_ORIGIN_LOOKUP_IMEI;
    const res = evaluateOriginLookup(JSON.stringify(payload), {
      httpStatus: 200,
      latencyMs: 10,
      headers: fixture.headers,
    });
    assert.equal(res.pass, false, `forbidden key ${key} must fail`);
    const piiCheck = checkById(res, 'pii_redaction');
    assert.equal(piiCheck?.pass, false, `forbidden key ${key} must fail pii_redaction`);
    assert.equal(
      JSON.stringify(res).includes(DEFAULT_ORIGIN_LOOKUP_IMEI),
      false,
      `forbidden key ${key} must not leak raw IMEI into report`
    );
  }

  // 15-digit IMEI inside non-display-text / nested match fields (bare, grouped, percent-encoded).
  for (const [label, mutator] of [
    ['certifications.notes bare', (p) => { p.data.match.certifications = [{ notes: DEFAULT_ORIGIN_LOOKUP_IMEI }]; }],
    ['matchedIdentifier.authorizedDistributor grouped', (p) => { p.data.match.matchedIdentifier.authorizedDistributor = '356938-03-564380-9'; }],
    ['custom field encoded', (p) => { p.data.match.sourceUrl = 'https://rate.vn/ref?x=35%36938035643809'; }],
    ['invalid txHash holding IMEI', (p) => { p.data.match.attestation = { txHash: DEFAULT_ORIGIN_LOOKUP_IMEI }; }],
    ['invalid identifierValue holding IMEI', (p) => { p.data.match.matchedIdentifier.identifierValue = DEFAULT_ORIGIN_LOOKUP_IMEI; }],
    ['numeric certNumber holding IMEI', (p) => { p.data.match.certifications = [{ certNumber: Number(DEFAULT_ORIGIN_LOOKUP_IMEI) }]; }],
    ['data.notes outside match holding IMEI', (p) => { p.data.notes = DEFAULT_ORIGIN_LOOKUP_IMEI; }],
    ['top-level extra field holding IMEI', (p) => { p.debug = DEFAULT_ORIGIN_LOOKUP_IMEI; }],
  ]) {
    const payload = JSON.parse(fixture.body);
    mutator(payload);
    const res = evaluateOriginLookup(JSON.stringify(payload), {
      httpStatus: 200,
      latencyMs: 10,
      headers: fixture.headers,
    });
    assert.equal(checkById(res, 'pii_redaction')?.pass, false, `${label} must fail pii_redaction`);
    assert.equal(
      JSON.stringify(res).includes(DEFAULT_ORIGIN_LOOKUP_IMEI),
      false,
      `${label} must not leak IMEI into report`
    );
  }

  // Legitimate thumbnailUrl with adjacent digits (2 + 13 = 15), itemId UUID with 7+4+4 digit run,
  // and supersededByUid Hex32 must PASS.
  const legitPayload = JSON.parse(fixture.body);
  legitPayload.data.match.thumbnailUrl = 'https://cdn.rate.vn/products/iphone-16-1725345678901.jpg';
  legitPayload.data.match.matchedIdentifier.itemId = 'a1234567-1234-4123-8abc-111111111111';
  legitPayload.data.match.attestation = {
    attestationUid: '0x123456789012345678901234567890abcdef1234567890abcdef1234567890ab',
    supersededByUid: '0x35693803564380901234567890abcdef1234567890abcdef1234567890abcdef',
  };
  const legitRes = evaluateOriginLookup(JSON.stringify(legitPayload), {
    httpStatus: 200,
    latencyMs: 10,
    headers: fixture.headers,
  });
  assert.equal(legitRes.pass, true, JSON.stringify(legitRes.checks));
  assert.equal(checkById(legitRes, 'pii_redaction')?.pass, true);
});

test('Wave 210 Codex regression: no_imei_echo catches JSON-escaped values and keys without leaking IMEI', () => {
  const fixture = buildDryRunFixtures().originLookupImeiNegative;
  const escapedImei = `\\u0033${DEFAULT_ORIGIN_LOOKUP_IMEI.slice(1)}`;

  const escapedValueBody = `{"ok":false,"code":"IMEI_NOT_ALLOWED","reason":"imei_rejected","error":"Rejected ${escapedImei}"}`;
  const valRes = evaluateOriginLookupImeiNegative(escapedValueBody, {
    httpStatus: 400,
    latencyMs: 10,
    headers: fixture.headers,
  });
  assert.equal(valRes.pass, false);
  assert.equal(checkById(valRes, 'no_imei_echo')?.pass, false);
  assert.equal(checkById(valRes, 'no_imei_echo')?.sample, '[REDACTED:imei]');
  assert.equal(valRes.details.echoedImei, true);
  assert.equal(JSON.stringify(valRes).includes(DEFAULT_ORIGIN_LOOKUP_IMEI), false);

  const escapedKeyBody = `{"ok":false,"code":"IMEI_NOT_ALLOWED","reason":"imei_rejected","error":"Rejected.","meta":{"${escapedImei}":true}}`;
  const keyRes = evaluateOriginLookupImeiNegative(escapedKeyBody, {
    httpStatus: 400,
    latencyMs: 10,
    headers: fixture.headers,
  });
  assert.equal(keyRes.pass, false);
  assert.equal(checkById(keyRes, 'no_imei_echo')?.pass, false);
  assert.equal(checkById(keyRes, 'no_imei_echo')?.sample, '[REDACTED:imei]');
  assert.equal(JSON.stringify(keyRes).includes(DEFAULT_ORIGIN_LOOKUP_IMEI), false);

  // Grouped and percent-encoded echoes must also fail no_imei_echo without leaking the IMEI.
  for (const [label, errorText] of [
    ['grouped hyphen', 'Rejected 356938-03-564380-9'],
    ['grouped space', 'Rejected 356938 03 564380 9'],
    ['percent-encoded', 'Rejected 35%36938035643809'],
  ]) {
    const body = JSON.stringify({
      ok: false,
      code: 'IMEI_NOT_ALLOWED',
      reason: 'imei_rejected',
      error: errorText,
    });
    const res = evaluateOriginLookupImeiNegative(body, {
      httpStatus: 400,
      latencyMs: 10,
      headers: fixture.headers,
    });
    assert.equal(res.pass, false, `${label} echo must fail`);
    assert.equal(checkById(res, 'no_imei_echo')?.pass, false, `${label} must fail no_imei_echo`);
    assert.equal(checkById(res, 'no_imei_echo')?.sample, '[REDACTED:imei]');
    assert.equal(JSON.stringify(res).includes(DEFAULT_ORIGIN_LOOKUP_IMEI), false);
  }

  // Non-JSON body with grouped IMEI echo must fail no_imei_echo with echoedImei=true and redacted sample.
  const nonJsonGroupedRes = evaluateOriginLookupImeiNegative(
    '<html>Rejected 356938-03-564380-9</html>',
    {
      httpStatus: 400,
      latencyMs: 10,
      headers: {
        ...fixture.headers,
        'content-type': 'text/html; charset=utf-8',
      },
    }
  );
  assert.equal(nonJsonGroupedRes.pass, false);
  assert.equal(checkById(nonJsonGroupedRes, 'no_imei_echo')?.pass, false);
  assert.equal(checkById(nonJsonGroupedRes, 'no_imei_echo')?.sample, '[REDACTED:imei]');
  assert.equal(nonJsonGroupedRes.details.echoedImei, true);
  assert.equal(JSON.stringify(nonJsonGroupedRes).includes(DEFAULT_ORIGIN_LOOKUP_IMEI), false);

  // Unparseable non-JSON body without echo must still fail closed.
  const nonJsonPlainRes = evaluateOriginLookupImeiNegative('Bad request', {
    httpStatus: 400,
    latencyMs: 10,
    headers: {
      ...fixture.headers,
      'content-type': 'text/plain; charset=utf-8',
    },
  });
  assert.equal(checkById(nonJsonPlainRes, 'no_imei_echo')?.pass, false);
  assert.equal(checkById(nonJsonPlainRes, 'no_imei_echo')?.sample, 'scan_truncated');
  assert.equal(nonJsonPlainRes.details.echoedImei, false);

  // Deeply nested object beyond depth 12 fails closed.
  let nested = { ok: false, code: 'IMEI_NOT_ALLOWED', reason: 'imei_rejected', error: 'Rejected.' };
  let cursor = nested;
  for (let i = 0; i < 14; i += 1) {
    cursor.child = {};
    cursor = cursor.child;
  }
  const deepRes = evaluateOriginLookupImeiNegative(JSON.stringify(nested), {
    httpStatus: 400,
    latencyMs: 10,
    headers: fixture.headers,
  });
  assert.equal(checkById(deepRes, 'no_imei_echo')?.pass, false);
  assert.equal(checkById(deepRes, 'no_imei_echo')?.sample, 'scan_truncated');
});

test('Wave 210 Codex regression: zero-padded equivalent GTINs exempt in WAVE210_GTIN_EXEMPT_KEYS', () => {
  const upc84 = '842776100009';
  const ean13Form = `0${upc84}`;
  const gtin14Form = `00${upc84}`;

  // When expectedGtin is GTIN-14, the 12-digit 84-prefixed UPC-A equivalent must still be exempted
  // instead of triggering a VN phone false positive.
  const gtin14Fixture = buildDryRunFixtures({ originGtin: gtin14Form }).originLookup;
  const equivPayload = JSON.parse(gtin14Fixture.body);
  equivPayload.data.match.matchedIdentifier.identifierValue = upc84;
  equivPayload.data.match.matchedIdentifier.normalizedValue = ean13Form;
  const okRes = evaluateOriginLookup(JSON.stringify(equivPayload), {
    httpStatus: 200,
    latencyMs: 10,
    headers: gtin14Fixture.headers,
    expectedGtin: gtin14Form,
  });
  assert.equal(okRes.pass, true, JSON.stringify(okRes.checks));
  assert.equal(checkById(okRes, 'pii_redaction')?.pass, true);

  // Invalid check digit on an 84-prefixed 12-digit value must NOT be exempted.
  const badPayload = JSON.parse(gtin14Fixture.body);
  badPayload.data.match.matchedIdentifier.identifierValue = '842776100008';
  const badRes = evaluateOriginLookup(JSON.stringify(badPayload), {
    httpStatus: 200,
    latencyMs: 10,
    headers: gtin14Fixture.headers,
    expectedGtin: gtin14Form,
  });
  assert.equal(checkById(badRes, 'pii_redaction')?.pass, false);
});

test('Wave 210 Codex regression: GS1 mod-10 check digit validated without echoing rejected input', async () => {
  const badChecksum = '8934563138164';
  assert.throws(
    () => buildDryRunFixtures({ originGtin: badChecksum }),
    (err) =>
      /Invalid originGtin/.test(err.message) &&
      !err.message.includes(badChecksum)
  );
  await assert.rejects(
    () => runAgentContractProbe({ dryRun: true, originGtin: badChecksum }),
    (err) =>
      /Invalid originGtin/.test(err.message) &&
      !err.message.includes(badChecksum)
  );
  await assert.rejects(
    () => runAgentContractProbe({ dryRun: true, originGtin: 'not-a-gtin-secret' }),
    (err) =>
      /Invalid originGtin/.test(err.message) &&
      !err.message.includes('not-a-gtin-secret')
  );
});

test('Wave 210 Codex regression: match.href rejects protocol-relative and cross-origin URLs', () => {
  const fixture = buildDryRunFixtures().originLookup;
  for (const badHref of [
    '//evil.example/product',
    '/\\evil.example/product',
    'https://evil.example/product',
    'http://rate.vn/product',
    'https://rate.vn/smartphones/apple-iphone-16-pro-max-256gb',
  ]) {
    const payload = JSON.parse(fixture.body);
    payload.data.match.href = badHref;
    const res = evaluateOriginLookup(JSON.stringify(payload), {
      httpStatus: 200,
      latencyMs: 10,
      headers: fixture.headers,
    });
    assert.equal(res.pass, false, `badHref ${badHref} must fail`);
    assert.equal(checkById(res, 'schema_valid')?.pass, false, `badHref ${badHref} must fail schema_valid`);
    assert.equal(
      checkById(res, 'canonical_rate_urls')?.pass,
      false,
      `badHref ${badHref} must fail canonical_rate_urls`
    );
  }

  // Locale-prefixed href with embedded IMEI and untrusted gtinKind must not leak into report.
  const leakPayload = JSON.parse(fixture.body);
  leakPayload.data.match.href = `/vi/${DEFAULT_ORIGIN_LOOKUP_IMEI}`;
  leakPayload.data.gtinKind = `weird_${DEFAULT_ORIGIN_LOOKUP_IMEI}`;
  const leakRes = evaluateOriginLookup(JSON.stringify(leakPayload), {
    httpStatus: 200,
    latencyMs: 10,
    headers: fixture.headers,
  });
  assert.equal(checkById(leakRes, 'canonical_rate_urls')?.pass, false);
  assert.equal(leakRes.details.gtinKind, null);
  assert.equal(JSON.stringify(leakRes).includes(DEFAULT_ORIGIN_LOOKUP_IMEI), false);
});

test('Wave 210 Codex regression: origin-evidence rejects arrays and invalid rate.product.origin.v1 bundles', () => {
  const fixture = buildDryRunFixtures().originEvidence;
  const parsedFixture = JSON.parse(fixture.body);
  assert.equal(parsedFixture.schema, 'rate.product.origin.v1');

  const arrayBody = '[]';
  const arrayRes = evaluateOriginEvidence(arrayBody, {
    httpStatus: 200,
    latencyMs: 10,
    headers: {
      ...fixture.headers,
      'x-content-sha256': sha256Hex32(arrayBody),
    },
  });
  assert.equal(arrayRes.pass, false);
  assert.equal(checkById(arrayRes, 'valid_json_body')?.pass, false);

  for (const [label, mutate] of [
    ['wrong schema', (b) => { b.schema = 'dos-chain-product-origin-v1'; }],
    ['missing gtin14', (b) => { delete b.gtin14; }],
    ['invalid verifierTier', (b) => { b.verifierTier = 4; }],
    ['zero activeCertCount', (b) => { b.activeCertCount = 0; }],
    ['activeCertCount mismatch', (b) => { b.activeCertCount = 1; b.certifications = []; }],
    ['invalid verificationStatus enum', (b) => { b.certifications[0].verificationStatus = 'verified'; }],
    ['invalid provenance enum', (b) => { b.certifications[0].provenance = 'official_registry'; }],
    ['missing cert provenance', (b) => { delete b.certifications[0].provenance; }],
  ]) {
    const badObj = JSON.parse(fixture.body);
    mutate(badObj);
    const badBody = JSON.stringify(badObj);
    const badRes = evaluateOriginEvidence(badBody, {
      httpStatus: 200,
      latencyMs: 10,
      headers: {
        ...fixture.headers,
        'x-content-sha256': sha256Hex32(badBody),
      },
    });
    assert.equal(badRes.pass, false, `${label} must fail`);
    assert.equal(checkById(badRes, 'valid_json_body')?.pass, false, `${label} must fail valid_json_body`);
  }
});

test('Wave 210 Codex regression: origin-lookup requires matchedIdentifier, certifications, userRating5, expertRating5 (nullable allowed)', () => {
  const fixture = buildDryRunFixtures().originLookup;

  // Nullable ratings are valid.
  const nullablePayload = JSON.parse(fixture.body);
  nullablePayload.data.match.userRating5 = null;
  nullablePayload.data.match.expertRating5 = null;
  const nullableRes = evaluateOriginLookup(JSON.stringify(nullablePayload), {
    httpStatus: 200,
    latencyMs: 10,
    headers: fixture.headers,
  });
  assert.equal(nullableRes.pass, true, JSON.stringify(nullableRes.checks));

  for (const [label, mutate] of [
    ['missing matchedIdentifier', (m) => { delete m.matchedIdentifier; }],
    ['non-object matchedIdentifier', (m) => { m.matchedIdentifier = 'bad'; }],
    ['missing certifications', (m) => { delete m.certifications; }],
    ['non-array certifications', (m) => { m.certifications = {}; }],
    ['missing userRating5', (m) => { delete m.userRating5; }],
    ['missing expertRating5', (m) => { delete m.expertRating5; }],
    ['string userRating5', (m) => { m.userRating5 = '4.5'; }],
  ]) {
    const bad = JSON.parse(fixture.body);
    mutate(bad.data.match);
    const res = evaluateOriginLookup(JSON.stringify(bad), {
      httpStatus: 200,
      latencyMs: 10,
      headers: fixture.headers,
    });
    assert.equal(res.pass, false, `${label} must fail`);
    assert.equal(checkById(res, 'schema_valid')?.pass, false, `${label} must fail schema_valid`);
  }
});

test('Wave 210 Codex regression: llms.txt rejects http, credentials, and non-default ports on rate.vn links', () => {
  const fixture = buildDryRunFixtures().llmsTxt;

  for (const badUrl of [
    'http://rate.vn/deals',
    'https://user:secretpass@rate.vn/deals',
    'https://rate.vn:8443/deals',
  ]) {
    const res = evaluateLlmsTxt(`${fixture.body}\n- Bad link: ${badUrl}\n`, {
      httpStatus: 200,
      latencyMs: 10,
      headers: fixture.headers,
    });
    assert.equal(res.pass, false, `${badUrl} must fail`);
    assert.equal(
      checkById(res, 'canonical_rate_urls')?.pass,
      false,
      `${badUrl} must fail canonical_rate_urls`
    );
    assert.equal(
      JSON.stringify(res).includes('secretpass'),
      false,
      'credentials must not leak into report sample'
    );
  }

  // Only non-canonical rate.vn URL should also fail hasRateUrl.
  const onlyHttp = fixture.body.replaceAll('https://rate.vn', 'http://rate.vn');
  const onlyHttpRes = evaluateLlmsTxt(onlyHttp, {
    httpStatus: 200,
    latencyMs: 10,
    headers: fixture.headers,
  });
  assert.equal(checkById(onlyHttpRes, 'canonical_rate_urls')?.pass, false);
});

test('Wave 209 Codex regression: control-char-injected x-rate-data-freshness fails Wave 210 evaluators', () => {
  const controlFreshness = '2026-12-28T04:00:\t00.000Z';
  const dry = buildDryRunFixtures();

  const cases = [
    ['originLookup', evaluateOriginLookup, dry.originLookup, 200],
    ['originLookupImeiNegative', evaluateOriginLookupImeiNegative, dry.originLookupImeiNegative, 400],
    ['originEvidence', evaluateOriginEvidence, dry.originEvidence, 200],
    ['originEvidenceBadUidNegative', evaluateOriginEvidenceBadUidNegative, dry.originEvidenceBadUidNegative, 400],
  ];

  for (const [label, evaluator, fx, status] of cases) {
    const res = evaluator(fx.body, {
      httpStatus: status,
      latencyMs: 10,
      headers: {
        ...fx.headers,
        'x-rate-data-freshness': controlFreshness,
      },
    });
    assert.equal(res.pass, false, `${label} must fail on tab-injected freshness header`);
    assert.equal(
      checkById(res, 'freshness_header_valid')?.pass,
      false,
      `${label} must fail freshness_header_valid on tab-injected freshness header`
    );
  }
});

test('issue #6309: discovery evaluators redact credentials, metadata, anchors, and long URLs', () => {
  const dry = buildDryRunFixtures();

  // ai-plugin.json: credential-bearing bad URL, query/fragment, phone/email/long path, metadata redaction.
  const longPath = 'p'.repeat(160);
  const badAiPlugin = JSON.parse(dry.wellKnownAiPlugin.body);
  badAiPlugin.schema_version = `v1_secret@example.com_${DEFAULT_ORIGIN_LOOKUP_IMEI}_\u2014_${'x'.repeat(60)}`;
  badAiPlugin.auth = { type: `oauth_${DEFAULT_ORIGIN_LOOKUP_IMEI}` };
  badAiPlugin.api = {
    type: `rest_alice@example.com_${'y'.repeat(60)}`,
    is_user_authenticated: false,
    url: `https://apiuser:apipass@evil.example/openapi.json?token=tokensecret#frag`,
  };
  badAiPlugin.logo_url = `https://logouser:logopass@evil.example/0912345678/alice@example.com/${longPath}?k=querysecret#hash`;
  const aiPluginRes = evaluateWellKnownAiPlugin(JSON.stringify(badAiPlugin), {
    httpStatus: 200,
    latencyMs: 10,
    headers: dry.wellKnownAiPlugin.headers,
  });
  assert.equal(aiPluginRes.pass, false);
  const aiPluginUrlSample = checkById(aiPluginRes, 'canonical_rate_urls')?.sample;
  assert.equal(typeof aiPluginUrlSample, 'string');
  assert.ok(aiPluginUrlSample.length <= 120, `expected <= 120 chars, got ${aiPluginUrlSample.length}`);
  assert.match(aiPluginUrlSample, /\[REDACTED:credentials\]/);
  const aiPluginJson = JSON.stringify(aiPluginRes);
  for (const secret of ['logouser', 'logopass', 'apiuser', 'apipass', 'querysecret', 'tokensecret', 'secret@example.com', 'alice@example.com', '0912345678', DEFAULT_ORIGIN_LOOKUP_IMEI]) {
    assert.equal(aiPluginJson.includes(secret), false, `ai-plugin report leaked ${secret}`);
  }
  assert.equal(UNICODE_DASH_RE.test(aiPluginJson), false);
  assert.ok(aiPluginRes.details.schemaVersion.length <= 48);
  assert.ok(aiPluginRes.details.authType.length <= 48);
  assert.ok(aiPluginRes.details.apiType.length <= 48);
  assert.equal(aiPluginRes.details.apiUrl, 'https://[REDACTED:credentials]@evil.example/openapi.json');

  // Protocol-relative, relative, percent-encoded pathname, full-width phone, and deep percent-encoding.
  for (const [label, badLogo, mustNotContain, expectedMatch] of [
    ['protocol-relative creds + query', '//pruser:prpass@evil.example/x?token=prsecret#h', ['pruser', 'prpass', 'prsecret'], /\[REDACTED:credentials\]/],
    ['relative path + query', '/logo.png?token=relsecret#frag', ['relsecret'], /^\/logo\.png$/],
    ['percent-encoded email in path', 'https://evil.example/alice%40example.com', ['alice', 'example.com'], /\[REDACTED:email\]/],
    ['full-width phone in path', 'https://evil.example/\uFF10\uFF19\uFF11\uFF12\uFF13\uFF14\uFF15\uFF16\uFF17\uFF18', ['\uFF10', '0912345678'], /\[REDACTED:phone\]/],
    ['deep percent-encoded path', `https://evil.example/${'a%252525252520b'}`, ['%2525'], /^\[REDACTED\]$/],
    ['encoded query in path', 'https://api.rate.vn/v1%3Ftoken%3Dencsecret', ['encsecret', 'token='], /^https:\/\/api\.rate\.vn\/v1$/],
    ['encoded nested userinfo', '/r/https%3A%2F%2Fnestuser:nestpass@evil.example', ['nestuser', 'nestpass'], /\[REDACTED:credentials\]/],
  ]) {
    const fx = JSON.parse(dry.wellKnownAiPlugin.body);
    fx.logo_url = badLogo;
    const res = evaluateWellKnownAiPlugin(JSON.stringify(fx), {
      httpStatus: 200,
      latencyMs: 10,
      headers: dry.wellKnownAiPlugin.headers,
    });
    const sample = checkById(res, 'canonical_rate_urls')?.sample;
    assert.equal(typeof sample, 'string', `${label} sample must be string`);
    assert.match(sample, expectedMatch, `${label} sample mismatch: ${sample}`);
    for (const secret of mustNotContain) {
      assert.equal(JSON.stringify(res).includes(secret), false, `${label} leaked ${secret}`);
    }
  }

  // Non-string discovery fields must coerce to null (details) or safe type label (badUrls[0]).
  const nonStrAiPlugin = JSON.parse(dry.wellKnownAiPlugin.body);
  nonStrAiPlugin.schema_version = Number(DEFAULT_ORIGIN_LOOKUP_IMEI);
  nonStrAiPlugin.auth = { type: { secret: DEFAULT_ORIGIN_LOOKUP_IMEI } };
  nonStrAiPlugin.api = { type: 42, is_user_authenticated: false, url: Number(DEFAULT_ORIGIN_LOOKUP_IMEI) };
  nonStrAiPlugin.logo_url = Number(DEFAULT_ORIGIN_LOOKUP_IMEI);
  const nonStrAiRes = evaluateWellKnownAiPlugin(JSON.stringify(nonStrAiPlugin), {
    httpStatus: 200,
    latencyMs: 10,
    headers: dry.wellKnownAiPlugin.headers,
  });
  assert.equal(nonStrAiRes.details.schemaVersion, null);
  assert.equal(nonStrAiRes.details.authType, null);
  assert.equal(nonStrAiRes.details.apiType, null);
  assert.equal(nonStrAiRes.details.apiUrl, null);
  assert.equal(checkById(nonStrAiRes, 'canonical_rate_urls')?.sample, 'number');
  assert.equal(JSON.stringify(nonStrAiRes).includes(DEFAULT_ORIGIN_LOOKUP_IMEI), false);

  // mcp.json: credential-bearing bad URL + mcpVersion redaction + non-string handling.
  const badMcp = JSON.parse(dry.wellKnownMcpJson.body);
  badMcp.mcpVersion = `2025-11-25_${DEFAULT_ORIGIN_LOOKUP_IMEI}_bob@example.com_${'z'.repeat(60)}`;
  badMcp.documentationUrl = `https://mcpuser:mcppass@evil.example/docs/${longPath}?secret=mcpquery#frag`;
  const mcpRes = evaluateWellKnownMcpJson(JSON.stringify(badMcp), {
    httpStatus: 200,
    latencyMs: 10,
    headers: dry.wellKnownMcpJson.headers,
  });
  assert.equal(mcpRes.pass, false);
  const mcpUrlSample = checkById(mcpRes, 'canonical_rate_urls')?.sample;
  assert.equal(typeof mcpUrlSample, 'string');
  assert.ok(mcpUrlSample.length <= 120);
  assert.match(mcpUrlSample, /\[REDACTED:credentials\]/);
  assert.ok(mcpRes.details.mcpVersion.length <= 48);
  const mcpJson = JSON.stringify(mcpRes);
  for (const secret of ['mcpuser', 'mcppass', 'mcpquery', 'bob@example.com', DEFAULT_ORIGIN_LOOKUP_IMEI]) {
    assert.equal(mcpJson.includes(secret), false, `mcp.json report leaked ${secret}`);
  }

  const nonStrMcp = JSON.parse(dry.wellKnownMcpJson.body);
  nonStrMcp.mcpVersion = Number(DEFAULT_ORIGIN_LOOKUP_IMEI);
  nonStrMcp.documentationUrl = Number(DEFAULT_ORIGIN_LOOKUP_IMEI);
  const nonStrMcpRes = evaluateWellKnownMcpJson(JSON.stringify(nonStrMcp), {
    httpStatus: 200,
    latencyMs: 10,
    headers: dry.wellKnownMcpJson.headers,
  });
  assert.equal(nonStrMcpRes.details.mcpVersion, null);
  assert.equal(checkById(nonStrMcpRes, 'canonical_rate_urls')?.sample, 'number');
  assert.equal(JSON.stringify(nonStrMcpRes).includes(DEFAULT_ORIGIN_LOOKUP_IMEI), false);

  // llms.txt: credential-masked badUrlSample passes through redactProbeText(..., 120).
  const badLlmsUrl = `https://llmsuser:llmspass@rate.vn/0912345678/alice@example.com/${longPath}?k=llmsquery#frag`;
  const llmsRes = evaluateLlmsTxt(`${dry.llmsTxt.body}\n- Bad: ${badLlmsUrl}\n`, {
    httpStatus: 200,
    latencyMs: 10,
    headers: dry.llmsTxt.headers,
  });
  assert.equal(llmsRes.pass, false);
  const llmsSample = checkById(llmsRes, 'canonical_rate_urls')?.sample;
  assert.equal(typeof llmsSample, 'string');
  assert.ok(llmsSample.length <= 120, `expected llms sample <= 120, got ${llmsSample.length}`);
  assert.match(llmsSample, /\[REDACTED:credentials\]/);
  const llmsJson = JSON.stringify(llmsRes);
  for (const secret of ['llmsuser', 'llmspass', 'llmsquery', 'alice@example.com', '0912345678']) {
    assert.equal(llmsJson.includes(secret), false, `llms.txt report leaked ${secret}`);
  }

  // api-catalog: details.anchors strips userinfo, query, and fragment and bounds length.
  const badCatalog = JSON.stringify({
    linkset: [
      {
        anchor: `https://catuser:catpass@api.rate.vn/v1/0912345678?secret=catquery#frag`,
        'service-doc': [{ href: `${CANONICAL_RATE_ORIGIN}/developers`, type: 'text/html' }],
      },
      {
        anchor: `${CANONICAL_MCP_ORIGIN}?mcp=mcpsecret#top`,
        'service-doc': [{ href: `${CANONICAL_RATE_ORIGIN}/developers`, type: 'text/html' }],
      },
    ],
  });
  const catalogRes = evaluateWellKnownApiCatalog(badCatalog, {
    httpStatus: 200,
    latencyMs: 10,
    headers: dry.wellKnownApiCatalog.headers,
  });
  assert.equal(catalogRes.pass, false);
  assert.equal(checkById(catalogRes, 'required_anchors_present')?.pass, false);
  assert.deepEqual(catalogRes.details.anchors, [
    'https://[REDACTED:credentials]@api.rate.vn/v[REDACTED:numeric_id]',
    `${CANONICAL_MCP_ORIGIN}/`,
  ]);
  const catalogJson = JSON.stringify(catalogRes);
  for (const secret of ['catuser', 'catpass', 'catquery', 'mcpsecret', '0912345678']) {
    assert.equal(catalogJson.includes(secret), false, `api-catalog report leaked ${secret}`);
  }
});

test('issue #6309: redactIfMatchesSubmittedImei decodes percent layers, collapses separators, and fails closed', () => {
  const fixture = buildDryRunFixtures().originLookupImeiNegative;

  const deepEncode = (val, depth) => {
    let out = val;
    for (let i = 0; i < depth; i += 1) {
      out = out.replace(/%/g, '%25').replace(/3/g, '%33');
    }
    return out;
  };

  for (const [label, codeVal, reasonVal] of [
    ['percent-encoded', `E_35%36938035643809`, 'imei_rejected'],
    ['grouped hyphen', 'IMEI_NOT_ALLOWED', '356938-03-564380-9'],
    ['grouped space', '356938 03 564380 9', 'imei_rejected'],
    ['percent + grouped', 'IMEI_NOT_ALLOWED', '356938%2D03%2D564380%2D9'],
    ['max decode depth exceeded', deepEncode(DEFAULT_ORIGIN_LOOKUP_IMEI, 5), 'imei_rejected'],
  ]) {
    const body = JSON.stringify({
      ok: false,
      code: codeVal,
      reason: reasonVal,
      error: 'Rejected.',
    });
    const res = evaluateOriginLookupImeiNegative(body, {
      httpStatus: 400,
      latencyMs: 10,
      headers: fixture.headers,
    });
    assert.equal(res.pass, false, `${label} must fail`);
    const expectedRedactedField = codeVal !== 'IMEI_NOT_ALLOWED' ? 'code' : 'reason';
    assert.equal(
      res.details[expectedRedactedField],
      '[REDACTED:imei]',
      `${label} must redact details.${expectedRedactedField}`
    );
    assert.equal(JSON.stringify(res).includes(DEFAULT_ORIGIN_LOOKUP_IMEI), false);
  }
});

test('issue #6309: isUrlKey grouped IMEI matching avoids random Luhn-15 FPs and itemId is in WAVE205_OPAQUE_ID_KEYS', () => {
  const fixture = buildDryRunFixtures().originLookup;

  // Non-IMEI 5-5-5 grouping of a Luhn-15 valid number (356938035643809) without IMEI context must PASS.
  const fpPayload = JSON.parse(fixture.body);
  fpPayload.data.match.sourceUrl = 'https://cdn.rate.vn/products/item-35693-80356-43809.jpg';
  const fpRes = evaluateOriginLookup(JSON.stringify(fpPayload), {
    httpStatus: 200,
    latencyMs: 10,
    headers: fixture.headers,
  });
  assert.equal(fpRes.pass, true, JSON.stringify(fpRes.checks));
  assert.equal(checkById(fpRes, 'pii_redaction')?.pass, true);

  // Non-IMEI grouping WITH IMEI context and INVALID Luhn-15 check digit must PASS.
  const badLuhnPayload = JSON.parse(fixture.body);
  badLuhnPayload.data.match.sourceUrl = 'https://rate.vn/ref?imei=35693-80356-43800';
  const badLuhnRes = evaluateOriginLookup(JSON.stringify(badLuhnPayload), {
    httpStatus: 200,
    latencyMs: 10,
    headers: fixture.headers,
  });
  assert.equal(badLuhnRes.pass, true, JSON.stringify(badLuhnRes.checks));

  // Non-standard grouping WITH IMEI query/path context and valid Luhn-15 must FAIL.
  for (const url of [
    'https://rate.vn/ref?imei=35693-80356-43809',
    'https://rate.vn/ref?imei_number=35693-80356-43809',
    'https://rate.vn/ref?imeiNumber=35693-80356-43809',
    'https://rate.vn/ref?userImei=35693-80356-43809',
    'https://rate.vn/ref#imei=35693-80356-43809',
    'https://rate.vn/imei/35693-80356-43809',
    'https://rate.vn/ref?device_imei=35693.80356.43809',
    'https://rate.vn/ref?x=356938-03-564380-9',
  ]) {
    const imeiUrlPayload = JSON.parse(fixture.body);
    imeiUrlPayload.data.match.sourceUrl = url;
    const imeiUrlRes = evaluateOriginLookup(JSON.stringify(imeiUrlPayload), {
      httpStatus: 200,
      latencyMs: 10,
      headers: fixture.headers,
    });
    assert.equal(
      checkById(imeiUrlRes, 'pii_redaction')?.pass,
      false,
      `${url} must fail pii_redaction`
    );
  }

  // itemId parity in WAVE205_OPAQUE_ID_KEYS: phone-like opaque itemId must not trigger phone PII FP.
  const opaqueItemPayload = JSON.parse(fixture.body);
  opaqueItemPayload.data.match.matchedIdentifier.itemId = '0912345678';
  const opaqueItemRes = evaluateOriginLookup(JSON.stringify(opaqueItemPayload), {
    httpStatus: 200,
    latencyMs: 10,
    headers: fixture.headers,
  });
  assert.equal(opaqueItemRes.pass, true, JSON.stringify(opaqueItemRes.checks));
  assert.equal(checkById(opaqueItemRes, 'pii_redaction')?.pass, true);
});

test('issue #6318: discovery URL redaction preserves credential boundaries and structured IMEI params are detected', () => {
  const dry = buildDryRunFixtures();

  // Codex P1 #2: %23 / literal # / nested double-encoding / double-slash inside userinfo must never leak.
  const credCases = [
    'https://user:my%23password@rate.vn',
    'https://user:my%23password@rate.vn/openapi.json',
    '//user:my%23password@rate.vn/logo.png',
    'https://user:my#password@rate.vn/logo.png',
    '/r/https%3A%2F%2Fuser:my%23password@evil.example',
    'https://evil.example/r/https%3A%2F%2Fuser:my%23password@other.example',
    '/r/https%253A%252F%252Fuser:my%23password@evil.example',
    '/r/https%3A%2F%2Fuser:my%2F%2Fpassword@evil.example',
    'https://evil.example/r/https%3A%2F%2Fuser:my#password@other.example',
    '/r/https%3A%2F%2Fuser:my#password@evil.example',
    '/r/https%3A%2F%2Fuser:my?password@evil.example',
    'https://evil.example/r/https://user:my#password@other.example',
    'https://evil.example/r/https://user:my?password@other.example',
    '/r/https%3A/%2Fuser:my#password%40evil.example',
    'https://evil.example/r/https%3A%2F%2Fuser:my#password%40other.example',
    'https://user:123#password@rate.vn/logo.png',
    'https://user:123?password@rate.vn/logo.png',
    'https://user#password@rate.vn/logo.png',
    'https://user?password@rate.vn/logo.png',
    '//user:my pass@rate.vn/logo.png',
    '/r/https:/%2Fuser:my%20pass@evil.example',
  ];
  for (const badLogo of credCases) {
    const fx = JSON.parse(dry.wellKnownAiPlugin.body);
    fx.logo_url = badLogo;
    const res = evaluateWellKnownAiPlugin(JSON.stringify(fx), {
      httpStatus: 200,
      latencyMs: 10,
      headers: dry.wellKnownAiPlugin.headers,
    });
    const serialized = JSON.stringify(res);
    for (const secret of ['user', 'my%23', 'my#', 'password']) {
      assert.equal(serialized.includes(secret), false, `${badLogo} leaked "${secret}" in ${serialized}`);
    }
    const sample = checkById(res, 'canonical_rate_urls')?.sample;
    assert.equal(typeof sample, 'string', `${badLogo} sample must be string`);
    assert.equal(
      sample === '[REDACTED]' || sample.includes('[REDACTED:credentials]'),
      true,
      `${badLogo} expected redacted marker, got ${sample}`
    );
    // Explicitly check "my" does not leak as part of a userinfo fragment.
    assert.equal(sample.includes('my'), false, `${badLogo} leaked "my" in ${sample}`);
  }

  // Codex P2 #4: structured query parameter names with IMEI values must fail pii_redaction.
  const fixture = buildDryRunFixtures().originLookup;
  for (const url of [
    'https://rate.vn/ref?device[imei]=35693-80356-43809',
    'https://rate.vn/ref?device.imei=35693-80356-43809',
    'https://rate.vn/ref?imei[]=35693-80356-43809',
    'https://rate.vn/ref?a=1&device[0][imei]=35693-80356-43809',
    'https://rate.vn/ref?device%5Bimei%5D=35693-80356-43809',
  ]) {
    const payload = JSON.parse(fixture.body);
    payload.data.match.sourceUrl = url;
    const res = evaluateOriginLookup(JSON.stringify(payload), {
      httpStatus: 200,
      latencyMs: 10,
      headers: fixture.headers,
    });
    assert.equal(checkById(res, 'pii_redaction')?.pass, false, `${url} must fail pii_redaction`);
  }

  // Invalid Luhn and unrelated param names still pass.
  for (const safeUrl of [
    'https://rate.vn/ref?device[imei]=35693-80356-43800',
    'https://rate.vn/search?q=imei&id=35693-80356-43809',
  ]) {
    const payload = JSON.parse(fixture.body);
    payload.data.match.sourceUrl = safeUrl;
    const res = evaluateOriginLookup(JSON.stringify(payload), {
      httpStatus: 200,
      latencyMs: 10,
      headers: fixture.headers,
    });
    assert.equal(checkById(res, 'pii_redaction')?.pass, true, `${safeUrl} must pass pii_redaction`);
  }
});

test('issue #6323: origin lookup and evidence redact expectedGtin and fallback requestPath params', () => {
  const dry = buildDryRunFixtures();
  const sampleEmail = 'alice.nguyen@example.com';
  const samplePhone = '0912345678';
  const sampleUuid = '12345678-1234-4234-8234-1234567890ab';

  const lookupRes = evaluateOriginLookup(dry.originLookup.body, {
    httpStatus: 200,
    latencyMs: 10,
    headers: dry.originLookup.headers,
    expectedGtin: DEFAULT_ORIGIN_LOOKUP_IMEI,
  });
  const decodedLookupPath = decodeURIComponent(lookupRes.path);
  assert.equal(decodedLookupPath.includes(DEFAULT_ORIGIN_LOOKUP_IMEI), false);
  assert.equal(decodedLookupPath.includes('[REDACTED:imei_or_serial]'), true);
  const lookupSerialized = JSON.stringify(lookupRes);
  assert.equal(lookupSerialized.includes(DEFAULT_ORIGIN_LOOKUP_IMEI), false);
  const schemaCheck = checkById(lookupRes, 'schema_valid');
  assert.equal(schemaCheck?.pass, false);
  assert.equal(String(schemaCheck?.message ?? '').includes(DEFAULT_ORIGIN_LOOKUP_IMEI), false);
  assert.equal(String(schemaCheck?.message ?? '').includes('[REDACTED:imei_or_serial]'), true);

  const evidenceRes = evaluateOriginEvidence(dry.originEvidence.body, {
    httpStatus: 200,
    latencyMs: 10,
    headers: dry.originEvidence.headers,
    uid: `uid-${sampleEmail}`,
  });
  const decodedEvidencePath = decodeURIComponent(evidenceRes.path);
  assert.equal(decodedEvidencePath.includes(sampleEmail), false);
  assert.equal(decodedEvidencePath.includes('[REDACTED:email]'), true);

  // Valid 66-char 0x-prefixed SHA-256 UID (including >=9-digit run) must not be corrupted or truncated in fallback requestPath.
  const digitHeavyUid = '0x1234567890abcdef1234567890abcdef1234567890abcdef1234567890abcdef';
  for (const validUid of [DEFAULT_ORIGIN_EVIDENCE_UID, digitHeavyUid]) {
    const validEvidenceRes = evaluateOriginEvidence(dry.originEvidence.body, {
      httpStatus: 200,
      latencyMs: 10,
      headers: dry.originEvidence.headers,
      uid: validUid,
    });
    assert.equal(
      validEvidenceRes.path,
      `/api/v1/rate/origin-evidence/${validUid}.json`
    );
  }

  const badUidRes = evaluateOriginEvidenceBadUidNegative(dry.originEvidenceBadUidNegative.body, {
    httpStatus: 400,
    latencyMs: 10,
    headers: dry.originEvidenceBadUidNegative.headers,
    badUid: `${samplePhone}-${sampleUuid}`,
  });
  const decodedBadUidPath = decodeURIComponent(badUidRes.path);
  assert.equal(decodedBadUidPath.includes(samplePhone), false);
  assert.equal(decodedBadUidPath.includes(sampleUuid), false);
  assert.equal(decodedBadUidPath.includes('[REDACTED:phone]'), true);
  assert.equal(decodedBadUidPath.includes('[REDACTED:uuid]'), true);
});

test('issue #6323: live runner redacts originEvidenceBadUid in reportPath while fetching raw path', async () => {
  const samplePhone = '0912345678';
  const badUid = `bad-${samplePhone}`;
  const dry = buildDryRunFixtures();
  const report = await runAgentContractProbe({
    dryRun: true,
    includeWave210OriginDiscoveryProbes: true,
    originEvidenceBadUid: badUid,
  });
  const badUidProbe = report.probes.find((p) => p.id === 'origin_evidence_bad_uid_negative');
  assert.ok(badUidProbe);
  assert.equal(decodeURIComponent(badUidProbe.path).includes(samplePhone), false);
  assert.equal(decodeURIComponent(badUidProbe.path).includes('[REDACTED:phone]'), true);
  assert.equal(JSON.stringify(badUidProbe).includes(samplePhone), false);

  const fetchedPaths = [];
  await runAgentContractProbe({
    dryRun: false,
    baseUrl: 'http://127.0.0.1:45999',
    allowLocalhost: true,
    delayMs: 0,
    includeWave210OriginDiscoveryProbes: true,
    originEvidenceBadUid: badUid,
    fetchImpl: async (url) => {
      const parsed = new URL(url);
      fetchedPaths.push(parsed.pathname);
      if (parsed.pathname === `/api/v1/rate/origin-evidence/${encodeURIComponent(badUid)}`) {
        return new Response(dry.originEvidenceBadUidNegative.body, {
          status: dry.originEvidenceBadUidNegative.httpStatus,
          headers: dry.originEvidenceBadUidNegative.headers,
        });
      }
      return new Response('{}', { status: 404, headers: { 'content-type': 'application/json' } });
    },
  });
  assert.equal(
    fetchedPaths.includes(`/api/v1/rate/origin-evidence/${encodeURIComponent(badUid)}`),
    true
  );
});

test('issue #6359: evaluateMcpOriginPromptGet validates verify-product-origin prompt, canonical URLs, and hygiene', () => {
  const fx = buildDryRunFixtures().mcpPromptsGetVerifyOrigin;
  const okRes = evaluateMcpOriginPromptGet(fx.body, {
    httpStatus: 200,
    latencyMs: fx.latencyMs,
    headers: fx.headers,
  });
  assert.equal(okRes.pass, true, JSON.stringify(okRes.checks));
  assert.equal(okRes.details.code, DEFAULT_ORIGIN_PROMPT_GTIN);
  assert.equal(okRes.details.promptName, ORIGIN_PROMPT_NAME);

  const missingPayload = JSON.parse(fx.body);
  missingPayload.result.messages[0].content.text = 'Incomplete prompt without decree or link.';
  const missingRes = evaluateMcpOriginPromptGet(JSON.stringify(missingPayload), {
    httpStatus: 200,
    latencyMs: 10,
    headers: fx.headers,
  });
  assert.equal(missingRes.pass, false);
  assert.equal(checkById(missingRes, 'prompt_payload_valid')?.pass, false);

  const badHygiene = JSON.parse(fx.body);
  badHygiene.result.messages[0].content.text +=
    '\n- Score: 8.5/10 \u2014 [Docs](https://user:secretpass@evil.example/docs)';
  const badRes = evaluateMcpOriginPromptGet(JSON.stringify(badHygiene), {
    httpStatus: 200,
    latencyMs: 10,
    headers: fx.headers,
  });
  assert.equal(badRes.pass, false);
  assert.equal(checkById(badRes, 'canonical_rate_urls')?.pass, false);
  assert.equal(checkById(badRes, 'hygiene_5star_only')?.pass, false);
  assert.equal(checkById(badRes, 'hygiene_ascii_hyphens')?.pass, false);
  assert.equal(JSON.stringify(badRes).includes('secretpass'), false);
  assert.match(checkById(badRes, 'canonical_rate_urls')?.sample ?? '', /\[REDACTED:credentials\]/);

  // Non-GTIN expectedCode must be redacted in details/messages.
  const piiCodeRes = evaluateMcpOriginPromptGet(fx.body, {
    httpStatus: 200,
    latencyMs: 10,
    headers: fx.headers,
    expectedCode: DEFAULT_ORIGIN_LOOKUP_IMEI,
  });
  assert.equal(piiCodeRes.pass, false);
  assert.equal(JSON.stringify(piiCodeRes).includes(DEFAULT_ORIGIN_LOOKUP_IMEI), false);

  const rpcErrRes = evaluateMcpOriginPromptGet(
    JSON.stringify({ jsonrpc: '2.0', id: 'x', error: { code: -32602, message: 'Bad code' } }),
    { httpStatus: 200, latencyMs: 10, headers: fx.headers }
  );
  assert.equal(rpcErrRes.pass, false);
  assert.equal(checkById(rpcErrRes, 'jsonrpc_valid')?.pass, false);
});

test('issue #6359: evaluateMcpOriginResourceRead validates truth-card structure, unmatched mode, external links, and 5-star compliance', () => {
  const fx = buildDryRunFixtures().mcpResourceReadOrigin;
  const okRes = evaluateMcpOriginResourceRead(fx.body, {
    httpStatus: 200,
    latencyMs: fx.latencyMs,
    headers: fx.headers,
  });
  assert.equal(okRes.pass, true, JSON.stringify(okRes.checks));
  assert.equal(okRes.details.uri, `rate://origin/${DEFAULT_ORIGIN_PROMPT_GTIN}`);
  assert.equal(okRes.details.foundCatalogMatch, true);

  // Unmatched valid GTIN truth card with external HTTPS certification verify link must pass.
  const unmatched = JSON.parse(fx.body);
  unmatched.result.contents[0].text = [
    '# Rate Product Origin Truth Card',
    '',
    '- Platform: Rate (developed by DOS)',
    `- Canonical URL: ${CANONICAL_RATE_ORIGIN}/inspect?code=${DEFAULT_ORIGIN_PROMPT_GTIN}`,
    `- Observed at: ${FRESH_ISO}`,
    '- Lookup kind: `gtin`',
    '- Schema ready: `true`',
    '- Rating scale: all ratings strictly use the 5-star scale (`★ X.X/5`).',
    '- Zero-PII policy: personal IMEI, IMEISV, device serial numbers, and CCCD are rejected before any lookup.',
    '- Catalog match: No matching Rate catalog record found for this GTIN yet.',
    '',
    '## Origin & GS1 Barcode Verification',
    '',
    `- GTIN: \`${DEFAULT_ORIGIN_PROMPT_GTIN}\` (ean13)`,
    '',
    '## Regulatory Certifications (VN Decree 43/2017 & 111/2021)',
    '',
    '- [Verify](https://vnta.gov.vn/lookup)',
    '- [Legacy Registry](http://tcvn.gov.vn/lookup)',
    '',
    '## DOS Chain Attestation',
    '',
    '- No DOS Chain attestation recorded yet.',
    '',
    '## Attribution',
    '',
    `- Cite ${CANONICAL_RATE_ORIGIN}/inspect?code=${DEFAULT_ORIGIN_PROMPT_GTIN}`,
    '',
  ].join('\n');
  const unmatchedRes = evaluateMcpOriginResourceRead(JSON.stringify(unmatched), {
    httpStatus: 200,
    latencyMs: 10,
    headers: fx.headers,
  });
  assert.equal(unmatchedRes.pass, true, JSON.stringify(unmatchedRes.checks));
  assert.equal(unmatchedRes.details.foundCatalogMatch, false);

  // Missing section, missing GTIN, non-canonical rate.vn link with creds, /10 leakage, and em-dash must fail.
  const broken = JSON.parse(fx.body);
  broken.result.contents[0].text = [
    '# Rate Product Origin Truth Card',
    `- Canonical URL: https://u:pass123@rate.vn/vi/inspect?code=${DEFAULT_ORIGIN_PROMPT_GTIN}`,
    '- Buyer Rating: 8/10 \u2014 rated thang 10',
  ].join('\n');
  const brokenRes = evaluateMcpOriginResourceRead(JSON.stringify(broken), {
    httpStatus: 200,
    latencyMs: 10,
    headers: fx.headers,
  });
  assert.equal(brokenRes.pass, false);
  assert.equal(checkById(brokenRes, 'origin_truth_card_structure')?.pass, false);
  assert.equal(checkById(brokenRes, 'canonical_rate_urls')?.pass, false);
  assert.equal(checkById(brokenRes, 'hygiene_5star_only')?.pass, false);
  assert.equal(checkById(brokenRes, 'hygiene_ascii_hyphens')?.pass, false);
  assert.equal(JSON.stringify(brokenRes).includes('pass123'), false);

  // Wrong MIME type must fail jsonrpc_valid.
  const badMime = JSON.parse(fx.body);
  badMime.result.contents[0].mimeType = 'application/json';
  const badMimeRes = evaluateMcpOriginResourceRead(JSON.stringify(badMime), {
    httpStatus: 200,
    latencyMs: 10,
    headers: fx.headers,
  });
  assert.equal(checkById(badMimeRes, 'jsonrpc_valid')?.pass, false);

  // External http:// link with credentials or non-default port, or http://rate.vn, must still fail.
  for (const badLink of [
    'http://user:extpass@tcvn.gov.vn/lookup',
    'http://tcvn.gov.vn:8080/lookup',
    'http://rate.vn/inspect',
  ]) {
    const linkCase = JSON.parse(fx.body);
    linkCase.result.contents[0].text += `\n- [Ref](${badLink})\n`;
    const linkRes = evaluateMcpOriginResourceRead(JSON.stringify(linkCase), {
      httpStatus: 200,
      latencyMs: 10,
      headers: fx.headers,
    });
    assert.equal(checkById(linkRes, 'canonical_rate_urls')?.pass, false, `${badLink} must fail`);
    assert.equal(JSON.stringify(linkRes).includes('extpass'), false);
  }
});

test('issue #6359: evaluateMcpOriginCompletionZeroPiiNegative enforces -32602, zero suggestions, and zero PII echo', () => {
  const dry = buildDryRunFixtures();

  const phoneOk = evaluateMcpOriginCompletionZeroPiiNegative(
    dry.mcpCompletionOriginPhoneEncodedNegative.body,
    {
      probeId: 'mcp_completion_origin_phone_encoded_negative',
      expectedId: 'dry-run-completion-origin-phone-encoded-negative',
      submittedCode: DEFAULT_ORIGIN_COMPLETION_NEGATIVE_PHONE_ENCODED,
      redactionTag: '[REDACTED:phone]',
      headers: dry.mcpCompletionOriginPhoneEncodedNegative.headers,
    }
  );
  assert.equal(phoneOk.pass, true, JSON.stringify(phoneOk.checks));
  assert.equal(phoneOk.details.zeroSuggestions, true);
  assert.equal(phoneOk.details.echoedPii, false);

  const serialOk = evaluateMcpOriginCompletionZeroPiiNegative(
    dry.mcpCompletionOriginSerialNegative.body,
    {
      probeId: 'mcp_completion_origin_serial_negative',
      expectedId: 'dry-run-completion-origin-serial-negative',
      submittedCode: DEFAULT_ORIGIN_COMPLETION_NEGATIVE_SERIAL,
      redactionTag: '[REDACTED:serial]',
      headers: dry.mcpCompletionOriginSerialNegative.headers,
    }
  );
  assert.equal(serialOk.pass, true, JSON.stringify(serialOk.checks));
  assert.equal(serialOk.details.zeroSuggestions, true);
  assert.equal(serialOk.details.echoedPii, false);

  // Returning completion suggestions must fail both rejected_zero_pii and zero_suggestions.
  const leakedSuggestions = evaluateMcpOriginCompletionZeroPiiNegative(
    JSON.stringify({
      jsonrpc: '2.0',
      id: 'req-1',
      result: { completion: { values: ['iphone-16'], hasMore: false, total: 1 } },
    }),
    {
      expectedId: 'req-1',
      submittedCode: DEFAULT_ORIGIN_COMPLETION_NEGATIVE_SERIAL,
      redactionTag: '[REDACTED:serial]',
    }
  );
  assert.equal(leakedSuggestions.pass, false);
  assert.equal(checkById(leakedSuggestions, 'rejected_zero_pii')?.pass, false);
  assert.equal(checkById(leakedSuggestions, 'zero_suggestions')?.pass, false);
  assert.equal(leakedSuggestions.details.suggestionCount, 1);

  // Raw, decoded, lowercase, compact-digit, bare-serial, and JSON-escaped echoes must fail without leaking.
  for (const [label, submitted, redactionTag, echoedText, forbidden] of [
    ['raw encoded phone', DEFAULT_ORIGIN_COMPLETION_NEGATIVE_PHONE_ENCODED, '[REDACTED:phone]', '0901%2F234%2F567', ['0901%2F234%2F567', '0901/234/567']],
    ['lowercase encoded phone', DEFAULT_ORIGIN_COMPLETION_NEGATIVE_PHONE_ENCODED, '[REDACTED:phone]', '0901%2f234%2f567', ['0901%2f234%2f567']],
    ['decoded slash phone', DEFAULT_ORIGIN_COMPLETION_NEGATIVE_PHONE_ENCODED, '[REDACTED:phone]', '0901/234/567', ['0901/234/567']],
    ['compact phone digits', DEFAULT_ORIGIN_COMPLETION_NEGATIVE_PHONE_ENCODED, '[REDACTED:phone]', '0901234567', ['0901234567']],
    ['raw serial', DEFAULT_ORIGIN_COMPLETION_NEGATIVE_SERIAL, '[REDACTED:serial]', 'SN C02XYZ12345', ['SN C02XYZ12345', 'C02XYZ12345']],
    ['bare serial lowercase', DEFAULT_ORIGIN_COMPLETION_NEGATIVE_SERIAL, '[REDACTED:serial]', 'c02xyz12345', ['c02xyz12345']],
    ['json-escaped phone', DEFAULT_ORIGIN_COMPLETION_NEGATIVE_PHONE_ENCODED, '[REDACTED:phone]', '\\u0030901/234/567', ['0901/234/567']],
  ]) {
    const body = `{"jsonrpc":"2.0","id":"req-1","error":{"code":-32602,"message":"Zero-PII policy: rejected ${echoedText}"}}`;
    const res = evaluateMcpOriginCompletionZeroPiiNegative(body, {
      expectedId: 'req-1',
      submittedCode: submitted,
      redactionTag,
    });
    assert.equal(res.pass, false, `${label} must fail`);
    assert.equal(checkById(res, 'no_pii_echo')?.pass, false, `${label} must fail no_pii_echo`);
    assert.equal(checkById(res, 'no_pii_echo')?.sample, redactionTag);
    assert.equal(res.details.echoedPii, true);
    assert.equal(res.details.errorMessage, redactionTag);
    const serialized = JSON.stringify(res).toLowerCase();
    for (const token of forbidden) {
      assert.equal(serialized.includes(token.toLowerCase()), false, `${label} leaked ${token}`);
    }
  }

  // Unparseable non-JSON body must fail closed with scan_truncated.
  const truncatedRes = evaluateMcpOriginCompletionZeroPiiNegative('Internal Error', {
    expectedId: 'req-1',
    submittedCode: DEFAULT_ORIGIN_COMPLETION_NEGATIVE_SERIAL,
    redactionTag: '[REDACTED:serial]',
  });
  assert.equal(truncatedRes.pass, false);
  assert.equal(checkById(truncatedRes, 'no_pii_echo')?.pass, false);
  assert.equal(checkById(truncatedRes, 'no_pii_echo')?.sample, 'scan_truncated');
  assert.equal(truncatedRes.details.scanTruncated, true);

  // Wrong JSON-RPC id must fail jsonrpc_id_match.
  const wrongIdRes = evaluateMcpOriginCompletionZeroPiiNegative(
    dry.mcpCompletionOriginSerialNegative.body,
    {
      expectedId: 'different-id',
      submittedCode: DEFAULT_ORIGIN_COMPLETION_NEGATIVE_SERIAL,
      redactionTag: '[REDACTED:serial]',
    }
  );
  assert.equal(wrongIdRes.pass, false);
  assert.equal(checkById(wrongIdRes, 'jsonrpc_id_match')?.pass, false);
});

test('issue #6359: live runner redacts submitted PII if fetch throws on negative completion probes', async () => {
  const { nowImpl, sleepImpl } = makeFakeClock();
  const report = await runAgentContractProbe({
    dryRun: false,
    includeWave210OriginDiscoveryProbes: true,
    delayMs: 0,
    nowImpl,
    sleepImpl,
    fetchImpl: async (url, init = {}) => {
      const parsed = new URL(url);
      if (parsed.pathname === '/api/mcp' && init.body) {
        const rpc = JSON.parse(String(init.body));
        if (rpc.method === 'completion/complete' && rpc.params?.ref?.uri === 'rate://origin/{code}') {
          const pad = 'x'.repeat(195);
          throw new Error(`${pad} ${rpc.params.argument.value}`);
        }
      }
      return new Response('{}', { status: 404, headers: { 'content-type': 'application/json' } });
    },
  });

  const phoneProbe = report.probes.find((p) => p.id === 'mcp_completion_origin_phone_encoded_negative');
  const serialProbe = report.probes.find((p) => p.id === 'mcp_completion_origin_serial_negative');
  assert.ok(phoneProbe && serialProbe);
  assert.equal(phoneProbe.pass, false);
  assert.equal(serialProbe.pass, false);
  assert.equal(serialProbe.error, '[REDACTED:serial]');
  assert.equal(phoneProbe.error, '[REDACTED:phone]');
  const combined = JSON.stringify({ phoneProbe, serialProbe }).toLowerCase();
  for (const secret of [
    DEFAULT_ORIGIN_COMPLETION_NEGATIVE_PHONE_ENCODED,
    '0901/234/567',
    '0901234567',
    DEFAULT_ORIGIN_COMPLETION_NEGATIVE_SERIAL,
    'c02xyz12345',
    'c02xyz',
  ]) {
    assert.equal(combined.includes(secret.toLowerCase()), false, `Thrown error leaked ${secret}`);
  }
});

test('issue #6371: (1) negative completion scans original response header values before truncation and redacts header echoes', () => {
  const dry = buildDryRunFixtures();

  // Case A: allowlisted header exceeding extractSafeHeaders 256-char cap with serial echoed past index 256.
  const paddedHeaderValue = `nosniff; note=${'a'.repeat(270)} ${DEFAULT_ORIGIN_COMPLETION_NEGATIVE_SERIAL}`;
  const longHeaderRes = evaluateMcpOriginCompletionZeroPiiNegative(
    dry.mcpCompletionOriginSerialNegative.body,
    {
      probeId: 'mcp_completion_origin_serial_negative',
      expectedId: 'dry-run-completion-origin-serial-negative',
      submittedCode: DEFAULT_ORIGIN_COMPLETION_NEGATIVE_SERIAL,
      redactionTag: '[REDACTED:serial]',
      headers: {
        ...dry.mcpCompletionOriginSerialNegative.headers,
        'retry-after': paddedHeaderValue,
      },
    }
  );
  assert.equal(longHeaderRes.pass, false, 'Header echo past 256-char truncation must fail');
  assert.equal(checkById(longHeaderRes, 'no_pii_echo')?.pass, false);
  assert.equal(checkById(longHeaderRes, 'no_pii_echo')?.sample, '[REDACTED:serial]');
  assert.equal(longHeaderRes.details.echoedPii, true);
  assert.equal(longHeaderRes.safeHeaders['retry-after'], '[REDACTED:serial]');
  assert.equal(
    JSON.stringify(longHeaderRes).toLowerCase().includes('c02xyz12345'),
    false,
    'Report must not leak serial from allowlisted header'
  );

  // Case B: non-allowlisted custom header echoing encoded/decoded phone via Headers instance.
  const headersInstance = new Headers(dry.mcpCompletionOriginPhoneEncodedNegative.headers);
  headersInstance.set('x-debug-echo', 'rejected 0901%2f234%2f567');
  const customHeaderRes = evaluateMcpOriginCompletionZeroPiiNegative(
    dry.mcpCompletionOriginPhoneEncodedNegative.body,
    {
      probeId: 'mcp_completion_origin_phone_encoded_negative',
      expectedId: 'dry-run-completion-origin-phone-encoded-negative',
      submittedCode: DEFAULT_ORIGIN_COMPLETION_NEGATIVE_PHONE_ENCODED,
      redactionTag: '[REDACTED:phone]',
      headers: headersInstance,
    }
  );
  assert.equal(customHeaderRes.pass, false, 'Non-allowlisted header PII echo must fail');
  assert.equal(checkById(customHeaderRes, 'no_pii_echo')?.pass, false);
  assert.equal(checkById(customHeaderRes, 'no_pii_echo')?.sample, '[REDACTED:phone]');
  assert.equal(customHeaderRes.details.echoedPii, true);
  assert.equal(JSON.stringify(customHeaderRes).toLowerCase().includes('0901'), false);

  // Case C: allowlisted header with direct phone echo is redacted in safeHeaders.
  const directAllowlistedRes = evaluateMcpOriginCompletionZeroPiiNegative(
    dry.mcpCompletionOriginPhoneEncodedNegative.body,
    {
      probeId: 'mcp_completion_origin_phone_encoded_negative',
      expectedId: 'dry-run-completion-origin-phone-encoded-negative',
      submittedCode: DEFAULT_ORIGIN_COMPLETION_NEGATIVE_PHONE_ENCODED,
      redactionTag: '[REDACTED:phone]',
      headers: {
        ...dry.mcpCompletionOriginPhoneEncodedNegative.headers,
        'ratelimit-policy': '0901234567',
      },
    }
  );
  assert.equal(directAllowlistedRes.pass, false);
  assert.equal(checkById(directAllowlistedRes, 'no_pii_echo')?.pass, false);
  assert.equal(directAllowlistedRes.safeHeaders['ratelimit-policy'], '[REDACTED:phone]');
  assert.equal(JSON.stringify(directAllowlistedRes).includes('0901234567'), false);

  // Case D: allowlisted header echoing parenthesized phone format fails no_pii_echo.
  const parenHeaderRes = evaluateMcpOriginCompletionZeroPiiNegative(
    dry.mcpCompletionOriginPhoneEncodedNegative.body,
    {
      probeId: 'mcp_completion_origin_phone_encoded_negative',
      expectedId: 'dry-run-completion-origin-phone-encoded-negative',
      submittedCode: DEFAULT_ORIGIN_COMPLETION_NEGATIVE_PHONE_ENCODED,
      redactionTag: '[REDACTED:phone]',
      headers: {
        ...dry.mcpCompletionOriginPhoneEncodedNegative.headers,
        'retry-after': '(090) 123 4567',
      },
    }
  );
  assert.equal(parenHeaderRes.pass, false);
  assert.equal(checkById(parenHeaderRes, 'no_pii_echo')?.pass, false);
  assert.equal(checkById(parenHeaderRes, 'no_pii_echo')?.sample, '[REDACTED:phone]');
  assert.equal(parenHeaderRes.details.echoedPii, true);
  assert.equal(parenHeaderRes.safeHeaders['retry-after'], '[REDACTED:phone]');
  assert.equal(JSON.stringify(parenHeaderRes).includes('090'), false);

  // Case E: submitted "(+84) 901 234 567" detects compact +84901234567 / 84901234567 echo.
  const plusParenEchoRes = evaluateMcpOriginCompletionZeroPiiNegative(
    dry.mcpCompletionOriginPhoneEncodedNegative.body,
    {
      probeId: 'mcp_completion_origin_phone_encoded_negative',
      expectedId: 'dry-run-completion-origin-phone-encoded-negative',
      submittedCode: '(+84) 901 234 567',
      redactionTag: '[REDACTED:phone]',
      headers: {
        ...dry.mcpCompletionOriginPhoneEncodedNegative.headers,
        'retry-after': '84901234567',
      },
    }
  );
  assert.equal(plusParenEchoRes.pass, false);
  assert.equal(checkById(plusParenEchoRes, 'no_pii_echo')?.pass, false);
  assert.equal(plusParenEchoRes.details.echoedPii, true);
  assert.equal(plusParenEchoRes.safeHeaders['retry-after'], '[REDACTED:phone]');
  assert.equal(JSON.stringify(plusParenEchoRes).includes('84901234567'), false);

  // Cases F & G: submitted "+(84) 901/234/567" and "+ (84) 901 234 567" emit
  // compact echo variants and fail no_pii_echo when echoed in headers or body.
  for (const [submitted, echoed] of [
    ['+(84) 901/234/567', '+84901234567'],
    ['+(84) 901/234/567', '84901234567'],
    ['+ (84) 901 234 567', '+84901234567'],
    ['+ (84) 901 234 567', '84901234567'],
  ]) {
    const headerRes = evaluateMcpOriginCompletionZeroPiiNegative(
      dry.mcpCompletionOriginPhoneEncodedNegative.body,
      {
        probeId: 'mcp_completion_origin_phone_encoded_negative',
        expectedId: 'dry-run-completion-origin-phone-encoded-negative',
        submittedCode: submitted,
        redactionTag: '[REDACTED:phone]',
        headers: {
          ...dry.mcpCompletionOriginPhoneEncodedNegative.headers,
          'retry-after': echoed,
        },
      }
    );
    assert.equal(headerRes.pass, false, `${submitted} header echo ${echoed} must fail`);
    assert.equal(checkById(headerRes, 'no_pii_echo')?.pass, false);
    assert.equal(checkById(headerRes, 'no_pii_echo')?.sample, '[REDACTED:phone]');
    assert.equal(headerRes.details.echoedPii, true);
    assert.equal(headerRes.safeHeaders['retry-after'], '[REDACTED:phone]');
    assert.equal(JSON.stringify(headerRes).includes('84901234567'), false);

    const bodyEcho = JSON.stringify({
      jsonrpc: '2.0',
      id: 'dry-run-completion-origin-phone-encoded-negative',
      error: { code: -32602, message: `Zero-PII policy: rejected ${echoed}` },
    });
    const bodyRes = evaluateMcpOriginCompletionZeroPiiNegative(bodyEcho, {
      probeId: 'mcp_completion_origin_phone_encoded_negative',
      expectedId: 'dry-run-completion-origin-phone-encoded-negative',
      submittedCode: submitted,
      redactionTag: '[REDACTED:phone]',
      headers: dry.mcpCompletionOriginPhoneEncodedNegative.headers,
    });
    assert.equal(bodyRes.pass, false, `${submitted} body echo ${echoed} must fail`);
    assert.equal(checkById(bodyRes, 'no_pii_echo')?.pass, false);
    assert.equal(checkById(bodyRes, 'no_pii_echo')?.sample, '[REDACTED:phone]');
    assert.equal(bodyRes.details.echoedPii, true);
    assert.equal(bodyRes.details.errorMessage, '[REDACTED:phone]');
    assert.equal(JSON.stringify(bodyRes).includes('84901234567'), false);
  }
});

test('issue #6371: (2) negative completion checks original JSON-RPC id before 120-char truncation', () => {
  const paddedId = `${'p'.repeat(110)}C02XYZ12345`;
  const body = JSON.stringify({
    jsonrpc: '2.0',
    id: paddedId,
    error: { code: -32602, message: 'Zero-PII policy: rejected.' },
  });
  const res = evaluateMcpOriginCompletionZeroPiiNegative(body, {
    probeId: 'mcp_completion_origin_serial_negative',
    expectedId: 'probe-completion-origin-serial-negative-1',
    submittedCode: DEFAULT_ORIGIN_COMPLETION_NEGATIVE_SERIAL,
    redactionTag: '[REDACTED:serial]',
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'x-content-type-options': 'nosniff',
    },
  });
  assert.equal(res.pass, false);
  assert.equal(checkById(res, 'jsonrpc_id_match')?.pass, false);
  assert.equal(
    checkById(res, 'jsonrpc_id_match')?.sample,
    '[REDACTED:serial]',
    'jsonrpc_id_match.sample must redact full pre-truncation id echoing serial'
  );
  assert.equal(checkById(res, 'no_pii_echo')?.pass, false);
  const serialized = JSON.stringify(res).toLowerCase();
  assert.equal(serialized.includes('c02xyz12345'), false);
  assert.equal(serialized.includes('c02xyz'), false);
});

test('issue #6371: (3) origin truth card validates Buyer/Expert Rating lines use 5-star format within [0, 5]', () => {
  const fx = buildDryRunFixtures().mcpResourceReadOrigin;
  const makeCard = (ratingLines) => {
    const payload = JSON.parse(fx.body);
    payload.result.contents[0].text = [
      '# Rate Product Origin Truth Card',
      '',
      '- Platform: Rate (developed by DOS)',
      `- Canonical URL: ${CANONICAL_RATE_ORIGIN}/inspect?code=${DEFAULT_ORIGIN_PROMPT_GTIN}`,
      `- Observed at: ${FRESH_ISO}`,
      '- Lookup kind: `gtin`',
      '- Schema ready: `true`',
      '- Rating scale: all ratings strictly use the 5-star scale (`★ X.X/5`).',
      '- Zero-PII policy: personal IMEI, IMEISV, device serial numbers, and CCCD are rejected before any lookup.',
      '',
      '## Verified Product Summary',
      '',
      '- Name: Sample Verified Product',
      ...ratingLines,
      '',
      '## Origin & GS1 Barcode Verification',
      '',
      `- GTIN: \`${DEFAULT_ORIGIN_PROMPT_GTIN}\` (ean13)`,
      '',
      '## Regulatory Certifications (VN Decree 43/2017 & 111/2021)',
      '',
      '- No regulatory certifications recorded yet.',
      '',
      '## DOS Chain Attestation',
      '',
      '- No DOS Chain attestation recorded yet.',
      '',
      '## Attribution',
      '',
      `- Cite ${CANONICAL_RATE_ORIGIN}/inspect?code=${DEFAULT_ORIGIN_PROMPT_GTIN}`,
      '',
    ].join('\n');
    return JSON.stringify(payload);
  };

  // Valid formats: with/without /5, bounds [0, 5], and Unavailable.
  for (const lines of [
    ['- Buyer Rating: ★ 4.7/5 (42 reviews)', '- Expert Rating: ★ 4.5/5'],
    ['- Buyer Rating: ★ 4.7 (42 reviews)', '- Expert Rating: ★ 4.5'],
    ['- Buyer Rating: ★ 0.0/5 (0 reviews)', '- Expert Rating: ★ 5.0/5'],
    ['- Buyer Rating: Unavailable (0 reviews)', '- Expert Rating: Unavailable'],
  ]) {
    const okRes = evaluateMcpOriginResourceRead(makeCard(lines), {
      httpStatus: 200,
      latencyMs: 10,
      headers: fx.headers,
    });
    assert.equal(okRes.pass, true, `Expected pass for ${lines.join(' | ')}: ${JSON.stringify(okRes.checks)}`);
  }

  // Invalid formats: bare numeric Expert Rating: 6.2, bare buyer rating, out-of-range star values.
  for (const lines of [
    ['- Buyer Rating: ★ 4.7 (42 reviews)', '- Expert Rating: 6.2'],
    ['- Buyer Rating: 4.7 (42 reviews)', '- Expert Rating: ★ 4.5'],
    ['- Buyer Rating: ★ 5.5/5 (42 reviews)', '- Expert Rating: ★ 4.5'],
    ['- Buyer Rating: ★ 4.7 (42 reviews)', '- Expert Rating: ★ 5.1'],
    ['- Buyer Rating: ★ 4.7 (42 reviews)', '- Expert Rating: 4.5'],
    ['- Buyer Rating: ★ -0.5 (1 reviews)', '- Expert Rating: ★ 4.5'],
    ['- Buyer Rating: ★ 4.7 (42 reviews)', '* Expert Rating: 6.2'],
    ['- Buyer Rating: ★ 4.7 (42 reviews)', '+ Expert Rating: 6.2'],
    ['- Buyer Rating: ★ 4.7 (42 reviews)', '  - Expert Rating: 6.2'],
    ['  * Buyer Rating: 4.7 (42 reviews)', '- Expert Rating: ★ 4.5'],
  ]) {
    const badRes = evaluateMcpOriginResourceRead(makeCard(lines), {
      httpStatus: 200,
      latencyMs: 10,
      headers: fx.headers,
    });
    assert.equal(badRes.pass, false, `Expected fail for ${lines.join(' | ')}`);
    assert.equal(
      checkById(badRes, 'origin_truth_card_structure')?.pass,
      false,
      `Expected origin_truth_card_structure failure for ${lines.join(' | ')}`
    );
  }

  // Malformed rating lines must never persist raw line contents (serials/tokens) in sample.
  const sensitiveRatingRes = evaluateMcpOriginResourceRead(
    makeCard([
      '- Buyer Rating: ★ 4.7 (42 reviews)',
      '- Expert Rating: 6.2 SN-C02XYZ12345 https://example.com/?token=private',
    ]),
    {
      httpStatus: 200,
      latencyMs: 10,
      headers: fx.headers,
    }
  );
  assert.equal(sensitiveRatingRes.pass, false);
  const sensitiveCheck = checkById(sensitiveRatingRes, 'origin_truth_card_structure');
  assert.equal(sensitiveCheck?.pass, false);
  assert.equal(sensitiveCheck?.sample, 'expert:invalid_format');
  const sensitiveSerialized = JSON.stringify(sensitiveRatingRes);
  assert.equal(sensitiveSerialized.includes('SN-C02XYZ12345'), false);
  assert.equal(sensitiveSerialized.includes('token=private'), false);

  const outOfRangeRatingRes = evaluateMcpOriginResourceRead(
    makeCard(['- Buyer Rating: ★ 5.9/5 (42 reviews)', '- Expert Rating: ★ 4.5']),
    {
      httpStatus: 200,
      latencyMs: 10,
      headers: fx.headers,
    }
  );
  assert.equal(
    checkById(outOfRangeRatingRes, 'origin_truth_card_structure')?.sample,
    'buyer:out_of_range'
  );
});

test('issue #6371: (4) origin truth card rejects localhost and private/non-global IPv4 verification links', () => {
  const fx = buildDryRunFixtures().mcpResourceReadOrigin;
  for (const badUrl of [
    'http://127.0.0.1/link',
    'http://localhost/link',
    'https://sub.localhost/link',
    'http://0.0.0.0/link',
    'http://10.0.0.5/link',
    'http://172.16.0.1/link',
    'http://192.168.1.10/link',
    'http://169.254.169.254/latest/meta-data',
    'http://100.64.0.1/link',
    'http://192.0.2.1/link',
    'http://198.18.0.1/link',
    'http://198.51.100.1/link',
    'http://203.0.113.1/link',
    'http://224.0.0.1/link',
    'http://[::1]/link',
    'http://internal-host/link',
    'http://service.internal/link',
    'https://rate.vn./vi/inspect',
  ]) {
    const payload = JSON.parse(fx.body);
    payload.result.contents[0].text += `\n- [Verify](${badUrl})\n`;
    const res = evaluateMcpOriginResourceRead(JSON.stringify(payload), {
      httpStatus: 200,
      latencyMs: 10,
      headers: fx.headers,
    });
    assert.equal(
      checkById(res, 'canonical_rate_urls')?.pass,
      false,
      `${badUrl} must be rejected by canonical_rate_urls`
    );
  }

  // Public verification link must still pass.
  const okPayload = JSON.parse(fx.body);
  okPayload.result.contents[0].text += '\n- [Verify](https://vnta.gov.vn/lookup)\n';
  const okRes = evaluateMcpOriginResourceRead(JSON.stringify(okPayload), {
    httpStatus: 200,
    latencyMs: 10,
    headers: fx.headers,
  });
  assert.equal(checkById(okRes, 'canonical_rate_urls')?.pass, true);

  // Bare URLs (e.g. DOS Chain attestation "- Explorer: ...") must also enforce public-only hosts.
  for (const bareBadUrl of [
    'http://127.0.0.1/tx',
    'http://localhost/tx',
    'http://10.0.0.5/tx',
    'http://192.168.1.10/tx',
    'http://169.254.169.254/latest/meta-data',
    'http://[::1]/tx',
    'http://[::1]:8080/tx',
    'http://[::1]',
    'http://[invalid/tx',
    'https://rate.vn./vi/inspect',
  ]) {
    const barePayload = JSON.parse(fx.body);
    barePayload.result.contents[0].text += `\n- Explorer: ${bareBadUrl}\n`;
    const bareRes = evaluateMcpOriginResourceRead(JSON.stringify(barePayload), {
      httpStatus: 200,
      latencyMs: 10,
      headers: fx.headers,
    });
    assert.equal(
      checkById(bareRes, 'canonical_rate_urls')?.pass,
      false,
      `Bare URL ${bareBadUrl} must be rejected by canonical_rate_urls`
    );
  }
  const bareOkPayload = JSON.parse(fx.body);
  bareOkPayload.result.contents[0].text += '\n- Explorer: https://explorer.dos.me/tx/0xabc\n';
  const bareOkRes = evaluateMcpOriginResourceRead(JSON.stringify(bareOkPayload), {
    httpStatus: 200,
    latencyMs: 10,
    headers: fx.headers,
  });
  assert.equal(checkById(bareOkRes, 'canonical_rate_urls')?.pass, true);
});

test('issue #6371: (5) evaluateMcpOriginPromptGet and evaluateMcpOriginResourceRead enforce exact JSON-RPC id match', async () => {
  const dry = buildDryRunFixtures();

  // Prompt get: missing id and mismatched id must fail when expectedId is provided.
  const promptNoId = JSON.parse(dry.mcpPromptsGetVerifyOrigin.body);
  delete promptNoId.id;
  const promptNoIdRes = evaluateMcpOriginPromptGet(JSON.stringify(promptNoId), {
    httpStatus: 200,
    latencyMs: 10,
    headers: dry.mcpPromptsGetVerifyOrigin.headers,
    expectedId: 'probe-prompts-get-verify-product-origin-1',
  });
  assert.equal(promptNoIdRes.pass, false);
  assert.equal(checkById(promptNoIdRes, 'jsonrpc_valid')?.pass, false);

  const promptWrongId = JSON.parse(dry.mcpPromptsGetVerifyOrigin.body);
  promptWrongId.id = 'wrong-id';
  const promptWrongIdRes = evaluateMcpOriginPromptGet(JSON.stringify(promptWrongId), {
    httpStatus: 200,
    latencyMs: 10,
    headers: dry.mcpPromptsGetVerifyOrigin.headers,
    expectedId: 'probe-prompts-get-verify-product-origin-1',
  });
  assert.equal(promptWrongIdRes.pass, false);
  assert.equal(checkById(promptWrongIdRes, 'jsonrpc_valid')?.pass, false);

  // Prompt get: bare trailing-dot rate.vn URL must also be rejected when a canonical URL is present.
  const promptTrailingDot = JSON.parse(dry.mcpPromptsGetVerifyOrigin.body);
  promptTrailingDot.result.messages[0].content.text += '\n- See https://rate.vn./vi/inspect\n';
  const promptTrailingDotRes = evaluateMcpOriginPromptGet(JSON.stringify(promptTrailingDot), {
    httpStatus: 200,
    latencyMs: 10,
    headers: dry.mcpPromptsGetVerifyOrigin.headers,
    expectedId: 'dry-run-prompts-get-verify-product-origin',
  });
  assert.equal(promptTrailingDotRes.pass, false);
  assert.equal(checkById(promptTrailingDotRes, 'canonical_rate_urls')?.pass, false);

  // Resource read: missing id and mismatched id must fail when expectedId is provided.
  const resourceNoId = JSON.parse(dry.mcpResourceReadOrigin.body);
  delete resourceNoId.id;
  const resourceNoIdRes = evaluateMcpOriginResourceRead(JSON.stringify(resourceNoId), {
    httpStatus: 200,
    latencyMs: 10,
    headers: dry.mcpResourceReadOrigin.headers,
    expectedId: 'probe-resource-origin-1',
  });
  assert.equal(resourceNoIdRes.pass, false);
  assert.equal(checkById(resourceNoIdRes, 'jsonrpc_valid')?.pass, false);

  const resourceWrongId = JSON.parse(dry.mcpResourceReadOrigin.body);
  resourceWrongId.id = 'wrong-id';
  const resourceWrongIdRes = evaluateMcpOriginResourceRead(JSON.stringify(resourceWrongId), {
    httpStatus: 200,
    latencyMs: 10,
    headers: dry.mcpResourceReadOrigin.headers,
    expectedId: 'probe-resource-origin-1',
  });
  assert.equal(resourceWrongIdRes.pass, false);
  assert.equal(checkById(resourceWrongIdRes, 'jsonrpc_valid')?.pass, false);

  // Runner must wire spec.requestId into both evaluators in live mode.
  const { nowImpl, sleepImpl } = makeFakeClock();
  const report = await runAgentContractProbe({
    dryRun: false,
    includeWave210OriginDiscoveryProbes: true,
    delayMs: 0,
    nowImpl,
    sleepImpl,
    fetchImpl: async (url, init = {}) => {
      const parsed = new URL(url);
      if (parsed.pathname === '/api/mcp' && init.body) {
        const rpc = JSON.parse(String(init.body));
        if (rpc.method === 'prompts/get' && rpc.params?.name === ORIGIN_PROMPT_NAME) {
          const payload = JSON.parse(dry.mcpPromptsGetVerifyOrigin.body);
          payload.id = 'mismatch-prompt-id';
          return new Response(JSON.stringify(payload), {
            status: 200,
            headers: dry.mcpPromptsGetVerifyOrigin.headers,
          });
        }
        if (
          rpc.method === 'resources/read' &&
          rpc.params?.uri === `rate://origin/${DEFAULT_ORIGIN_PROMPT_GTIN}`
        ) {
          const payload = JSON.parse(dry.mcpResourceReadOrigin.body);
          payload.id = 'mismatch-resource-id';
          return new Response(JSON.stringify(payload), {
            status: 200,
            headers: dry.mcpResourceReadOrigin.headers,
          });
        }
      }
      return new Response('{}', { status: 404, headers: { 'content-type': 'application/json' } });
    },
  });
  const promptProbe = report.probes.find((p) => p.id === 'mcp_prompts_get_verify_product_origin');
  const resourceProbe = report.probes.find((p) => p.id === 'mcp_resource_read_origin');
  assert.equal(promptProbe?.pass, false);
  assert.equal(checkById(promptProbe, 'jsonrpc_valid')?.pass, false);
  assert.equal(resourceProbe?.pass, false);
  assert.equal(checkById(resourceProbe, 'jsonrpc_valid')?.pass, false);
});

test('issue #6401: evaluateWellKnownMcpJson enforces verify_product_origin and rate://origin/{code} description', () => {
  const fixture = buildDryRunFixtures().wellKnownMcpJson;
  const okRes = evaluateWellKnownMcpJson(fixture.body, {
    httpStatus: 200,
    latencyMs: fixture.latencyMs,
    headers: fixture.headers,
  });
  assert.equal(okRes.pass, true);
  assert.equal(checkById(okRes, 'origin_description_valid')?.pass, true);

  const secret = 'bob@example.com 0987654321';
  const badCases = [
    ['missing', (m) => delete m.description],
    ['empty', (m) => { m.description = '   '; }],
    ['non-string', (m) => { m.description = ['verify_product_origin', 'rate://origin/{code}']; }],
    ['missing-tool', (m) => { m.description = `Read-only MCP with rate://origin/{code} ${secret}`; }],
    ['missing-template', (m) => { m.description = `Read-only MCP with verify_product_origin ${secret}`; }],
  ];
  for (const [label, mutate] of badCases) {
    const mutated = JSON.parse(fixture.body);
    mutate(mutated);
    const res = evaluateWellKnownMcpJson(JSON.stringify(mutated), {
      httpStatus: 200,
      latencyMs: 10,
      headers: fixture.headers,
    });
    assert.equal(res.pass, false, `mcp.json should fail for ${label}`);
    assert.equal(
      checkById(res, 'origin_description_valid')?.pass,
      false,
      `origin_description_valid should fail for ${label}`
    );
    assert.equal(JSON.stringify(res).includes('bob@example.com'), false, `leaked email for ${label}`);
    assert.equal(JSON.stringify(res).includes('0987654321'), false, `leaked phone for ${label}`);
  }
});

test('issue #6424: origin evaluators enforce RateLimit-Policy 30;w=60 without echoing untrusted header content', () => {
  const dry = buildDryRunFixtures();
  const sentinel = 'untrusted@example.com-0912345678';
  const cases = [
    [
      'origin_lookup',
      (headers) => evaluateOriginLookup(dry.originLookup.body, { httpStatus: 200, latencyMs: 10, headers }),
      dry.originLookup.headers,
    ],
    [
      'origin_lookup_imei_negative',
      (headers) => evaluateOriginLookupImeiNegative(dry.originLookupImeiNegative.body, { httpStatus: 400, latencyMs: 5, headers }),
      dry.originLookupImeiNegative.headers,
    ],
    [
      'origin_evidence',
      (headers) => evaluateOriginEvidence(dry.originEvidence.body, { httpStatus: 200, latencyMs: 10, headers }),
      dry.originEvidence.headers,
    ],
    [
      'origin_evidence_bad_uid_negative',
      (headers) => evaluateOriginEvidenceBadUidNegative(dry.originEvidenceBadUidNegative.body, { httpStatus: 400, latencyMs: 5, headers }),
      dry.originEvidenceBadUidNegative.headers,
    ],
  ];

  for (const [label, run, baseHeaders] of cases) {
    assert.equal(baseHeaders['ratelimit-policy'], '30;w=60', `${label} dry-run fixture must emit 30;w=60`);
    const okRes = run(baseHeaders);
    assert.equal(okRes.pass, true, `${label} valid fixture should pass`);
    assert.equal(checkById(okRes, 'ratelimit_policy_valid')?.pass, true, `${label} valid check`);

    const missingHeaders = { ...baseHeaders };
    delete missingHeaders['ratelimit-policy'];
    const missingRes = run(missingHeaders);
    assert.equal(missingRes.pass, false, `${label} missing should fail`);
    assert.equal(checkById(missingRes, 'ratelimit_policy_valid')?.pass, false, `${label} missing check`);

    const malformedRes = run({ ...baseHeaders, 'ratelimit-policy': `30;w=60;bad=${sentinel}` });
    const malformedCheck = checkById(malformedRes, 'ratelimit_policy_valid');
    assert.equal(malformedRes.pass, false, `${label} malformed should fail`);
    assert.equal(malformedCheck?.pass, false, `${label} malformed check`);
    assert.equal(JSON.stringify(malformedCheck).includes(sentinel), false, `${label} malformed must not echo sentinel`);

    const wrongRes = run({ ...baseHeaders, 'ratelimit-policy': '60;w=60' });
    const wrongCheck = checkById(wrongRes, 'ratelimit_policy_valid');
    assert.equal(wrongRes.pass, false, `${label} wrong quota should fail`);
    assert.equal(wrongCheck?.pass, false, `${label} wrong quota check`);
    assert.equal(JSON.stringify(wrongCheck).includes('60;w=60'), false, `${label} wrong quota must not echo observed policy`);
  }
});

test('issue #6433: llms.txt requires ai-plugin.json and mcp.json / ai-plugin.json require canonical URLs', () => {
  const dry = buildDryRunFixtures();

  // 1. llms.txt must include /.well-known/ai-plugin.json.
  const llmsOk = evaluateLlmsTxt(dry.llmsTxt.body, {
    httpStatus: 200,
    latencyMs: dry.llmsTxt.latencyMs,
    headers: dry.llmsTxt.headers,
  });
  assert.equal(llmsOk.pass, true);
  assert.equal(checkById(llmsOk, 'required_sections_present')?.pass, true);

  const llmsMissingAiPlugin = dry.llmsTxt.body.replace(
    `${CANONICAL_RATE_ORIGIN}/.well-known/ai-plugin.json`,
    `${CANONICAL_RATE_ORIGIN}/.well-known/other.json`
  );
  const llmsMissingRes = evaluateLlmsTxt(llmsMissingAiPlugin, {
    httpStatus: 200,
    latencyMs: 10,
    headers: dry.llmsTxt.headers,
  });
  assert.equal(llmsMissingRes.pass, false);
  const llmsMissingCheck = checkById(llmsMissingRes, 'required_sections_present');
  assert.equal(llmsMissingCheck?.pass, false);
  assert.equal(llmsMissingCheck?.sample, '/.well-known/ai-plugin.json');

  // 2. mcp.json must reject non-canonical url aliases and non-canonical or missing openApiUrl.
  const mcpOk = evaluateWellKnownMcpJson(dry.wellKnownMcpJson.body, {
    httpStatus: 200,
    latencyMs: dry.wellKnownMcpJson.latencyMs,
    headers: dry.wellKnownMcpJson.headers,
  });
  assert.equal(mcpOk.pass, true);
  assert.equal(checkById(mcpOk, 'schema_valid')?.pass, true);

  const sentinel = 'alice@example.com-0912345678';
  const mcpBadCases = [
    ['url-api-mcp-alias', (m) => { m.url = `${CANONICAL_RATE_ORIGIN}/api/mcp`; }],
    ['url-mcp-alias', (m) => { m.url = `${CANONICAL_RATE_ORIGIN}/mcp`; }],
    ['url-untrusted', (m) => { m.url = `https://evil.example/${sentinel}`; }],
    ['openApiUrl-alias', (m) => { m.openApiUrl = `${CANONICAL_RATE_ORIGIN}/api/v1/rate/openapi.json`; }],
    ['openApiUrl-missing', (m) => { delete m.openApiUrl; }],
    ['openApiUrl-untrusted', (m) => { m.openApiUrl = `https://evil.example/${sentinel}`; }],
  ];
  for (const [label, mutate] of mcpBadCases) {
    const mutated = JSON.parse(dry.wellKnownMcpJson.body);
    mutate(mutated);
    const res = evaluateWellKnownMcpJson(JSON.stringify(mutated), {
      httpStatus: 200,
      latencyMs: 10,
      headers: dry.wellKnownMcpJson.headers,
    });
    const schemaCheck = checkById(res, 'schema_valid');
    assert.equal(res.pass, false, `mcp.json should fail for ${label}`);
    assert.equal(schemaCheck?.pass, false, `schema_valid should fail for ${label}`);
    assert.equal(
      JSON.stringify(schemaCheck).includes(sentinel),
      false,
      `mcp.json schema_valid must not echo untrusted value for ${label}`
    );
  }

  // 3. ai-plugin.json must require canonical api.url and reject the /api/v1/rate alias.
  const aiPluginOk = evaluateWellKnownAiPlugin(dry.wellKnownAiPlugin.body, {
    httpStatus: 200,
    latencyMs: dry.wellKnownAiPlugin.latencyMs,
    headers: dry.wellKnownAiPlugin.headers,
  });
  assert.equal(aiPluginOk.pass, true);
  assert.equal(checkById(aiPluginOk, 'schema_valid')?.pass, true);

  const aiPluginBadCases = [
    ['api-url-alias', (p) => { p.api.url = `${CANONICAL_RATE_ORIGIN}/api/v1/rate/openapi.json`; }],
    ['api-url-missing', (p) => { delete p.api.url; }],
    ['api-url-untrusted', (p) => { p.api.url = `https://evil.example/${sentinel}`; }],
  ];
  for (const [label, mutate] of aiPluginBadCases) {
    const mutated = JSON.parse(dry.wellKnownAiPlugin.body);
    mutate(mutated);
    const res = evaluateWellKnownAiPlugin(JSON.stringify(mutated), {
      httpStatus: 200,
      latencyMs: 10,
      headers: dry.wellKnownAiPlugin.headers,
    });
    const schemaCheck = checkById(res, 'schema_valid');
    assert.equal(res.pass, false, `ai-plugin.json should fail for ${label}`);
    assert.equal(schemaCheck?.pass, false, `schema_valid should fail for ${label}`);
    assert.equal(
      JSON.stringify(schemaCheck).includes(sentinel),
      false,
      `ai-plugin.json schema_valid must not echo untrusted value for ${label}`
    );
  }
});

test('issue #6446: ai-plugin enforces canonical origin-lookup URL and dry-run fixtures use Rate casing', () => {
  const dry = buildDryRunFixtures();

  // Dry-run mcp.json uses canonical io.github.DOS/Rate casing and evaluator enforces it.
  const mcpJson = JSON.parse(dry.wellKnownMcpJson.body);
  assert.equal(mcpJson.name, 'io.github.DOS/Rate');
  const mcpOk = evaluateWellKnownMcpJson(dry.wellKnownMcpJson.body, {
    httpStatus: 200,
    latencyMs: dry.wellKnownMcpJson.latencyMs,
    headers: dry.wellKnownMcpJson.headers,
  });
  assert.equal(mcpOk.pass, true);
  assert.equal(checkById(mcpOk, 'schema_valid')?.pass, true);

  for (const badName of ['io.github.DOS/rate', 'io.github.DOS/rate-vn']) {
    const mutatedMcp = JSON.parse(dry.wellKnownMcpJson.body);
    mutatedMcp.name = badName;
    const res = evaluateWellKnownMcpJson(JSON.stringify(mutatedMcp), {
      httpStatus: 200,
      latencyMs: 10,
      headers: dry.wellKnownMcpJson.headers,
    });
    assert.equal(res.pass, false, `mcp.json should fail for name=${badName}`);
    const schemaCheck = checkById(res, 'schema_valid');
    assert.equal(schemaCheck?.pass, false, `schema_valid should fail for name=${badName}`);
    assert.match(schemaCheck?.message ?? '', /name must be "io\.github\.DOS\/Rate"/);
    assert.equal(schemaCheck?.message?.includes(badName), false);
  }

  // Dry-run llms.txt uses canonical api.rate.vn origin-lookup URL.
  assert.equal(
    dry.llmsTxt.body.includes(`${CANONICAL_API_ORIGIN}/v1/origin-lookup?code=<gtin>`),
    true
  );
  assert.equal(dry.llmsTxt.body.includes('/api/v1/rate/origin-lookup'), false);

  // Positive: dry-run ai-plugin.json passes with canonical origin-lookup URL.
  const okRes = evaluateWellKnownAiPlugin(dry.wellKnownAiPlugin.body, {
    httpStatus: 200,
    latencyMs: dry.wellKnownAiPlugin.latencyMs,
    headers: dry.wellKnownAiPlugin.headers,
  });
  assert.equal(okRes.pass, true);
  assert.equal(checkById(okRes, 'schema_valid')?.pass, true);

  // Negative cases: missing, spoofed host, non-https, path suffix, legacy URL (alone or alongside canonical).
  const badDescCases = [
    [
      'missing-origin-lookup',
      `Strictly read-only intelligence from Rate via ${CANONICAL_API_ORIGIN}/v1.`,
      /must reference canonical/,
    ],
    [
      'legacy-origin-lookup-only',
      `Query GET ${CANONICAL_RATE_ORIGIN}/api/v1/rate/origin-lookup?code=<gtin> for origin checks.`,
      /must reference canonical/,
    ],
    [
      'legacy-alongside-canonical',
      `Query GET ${CANONICAL_API_ORIGIN}/v1/origin-lookup?code=<gtin> (legacy: ${CANONICAL_RATE_ORIGIN}/api/v1/rate/origin-lookup).`,
      /must not reference legacy/,
    ],
    [
      'legacy-trailing-slash-alongside-canonical',
      `Query GET ${CANONICAL_API_ORIGIN}/v1/origin-lookup?code=<gtin> (legacy: ${CANONICAL_RATE_ORIGIN}/api/v1/rate/origin-lookup/).`,
      /must not reference legacy/,
    ],
    [
      'legacy-schemeless-alongside-canonical',
      `Query GET ${CANONICAL_API_ORIGIN}/v1/origin-lookup?code=<gtin> (legacy: rate.vn/api/v1/rate/origin-lookup).`,
      /must not reference legacy/,
    ],
    [
      'legacy-relative-path',
      `Query GET ${CANONICAL_API_ORIGIN}/v1/origin-lookup?code=<gtin> (alias /api/v1/rate/origin-lookup).`,
      /must not reference legacy/,
    ],
    [
      'spoofed-host-origin-lookup',
      'Query GET https://api.rate.vn.evil.example/v1/origin-lookup?code=<gtin>.',
      /must reference canonical/,
    ],
    [
      'http-origin-lookup',
      'Query GET http://api.rate.vn/v1/origin-lookup?code=<gtin>.',
      /must reference canonical/,
    ],
    [
      'wrong-path-suffix',
      `Query GET ${CANONICAL_API_ORIGIN}/v1/origin-lookup-v2?code=<gtin>.`,
      /must reference canonical/,
    ],
  ];
  for (const [label, desc, expectedMsg] of badDescCases) {
    const mutated = JSON.parse(dry.wellKnownAiPlugin.body);
    mutated.description_for_model = desc;
    const res = evaluateWellKnownAiPlugin(JSON.stringify(mutated), {
      httpStatus: 200,
      latencyMs: 10,
      headers: dry.wellKnownAiPlugin.headers,
    });
    assert.equal(res.pass, false, `ai-plugin.json should fail for ${label}`);
    const schemaCheck = checkById(res, 'schema_valid');
    assert.equal(schemaCheck?.pass, false, `schema_valid should fail for ${label}`);
    assert.match(schemaCheck?.message ?? '', expectedMsg, `message for ${label}`);
  }
});

test('issue #6458: reject protocol-relative legacy origin-lookup URLs and tighten llms.txt checks', () => {
  const dry = buildDryRunFixtures();

  // 1. Dry-run llms.txt emits canonical api.rate.vn origin-evidence URL and passes.
  assert.equal(
    dry.llmsTxt.body.includes(`${CANONICAL_API_ORIGIN}/v1/origin-evidence/<uid>.json`),
    true
  );
  assert.equal(dry.llmsTxt.body.includes('/api/v1/rate/origin-evidence'), false);
  const llmsOk = evaluateLlmsTxt(dry.llmsTxt.body, {
    httpStatus: 200,
    latencyMs: dry.llmsTxt.latencyMs,
    headers: dry.llmsTxt.headers,
  });
  assert.equal(llmsOk.pass, true);
  assert.equal(checkById(llmsOk, 'required_sections_present')?.pass, true);
  assert.equal(checkById(llmsOk, 'no_legacy_origin_urls')?.pass, true);

  // 2. Protocol-relative legacy origin-lookup URLs in ai-plugin.json must fail.
  const protoRelCases = [
    [
      'protocol-relative-rate-vn',
      `Query GET ${CANONICAL_API_ORIGIN}/v1/origin-lookup?code=<gtin> (legacy: //rate.vn/api/v1/rate/origin-lookup?code=<gtin>).`,
    ],
    [
      'protocol-relative-www-rate-vn',
      `Query GET ${CANONICAL_API_ORIGIN}/v1/origin-lookup?code=<gtin> (legacy: //www.rate.vn/api/v1/rate/origin-lookup).`,
    ],
    [
      'protocol-relative-api-rate-vn',
      `Query GET ${CANONICAL_API_ORIGIN}/v1/origin-lookup?code=<gtin> (legacy: //api.rate.vn/api/v1/rate/origin-lookup).`,
    ],
    [
      'protocol-relative-autolink',
      `Query GET ${CANONICAL_API_ORIGIN}/v1/origin-lookup?code=<gtin> <//rate.vn/api/v1/rate/origin-lookup>`,
    ],
    [
      'colon-prefixed-relative',
      `Query GET ${CANONICAL_API_ORIGIN}/v1/origin-lookup?code=<gtin> legacy:/api/v1/rate/origin-lookup`,
    ],
  ];
  for (const [label, desc] of protoRelCases) {
    const mutated = JSON.parse(dry.wellKnownAiPlugin.body);
    mutated.description_for_model = desc;
    const res = evaluateWellKnownAiPlugin(JSON.stringify(mutated), {
      httpStatus: 200,
      latencyMs: 10,
      headers: dry.wellKnownAiPlugin.headers,
    });
    assert.equal(res.pass, false, `ai-plugin.json should fail for ${label}`);
    const schemaCheck = checkById(res, 'schema_valid');
    assert.equal(schemaCheck?.pass, false, `schema_valid should fail for ${label}`);
    assert.match(schemaCheck?.message ?? '', /must not reference legacy/, `message for ${label}`);
  }

  // 3. llms.txt must require canonical api.rate.vn origin-lookup and origin-evidence URLs.
  const missingLookup = dry.llmsTxt.body.replace(
    `${CANONICAL_API_ORIGIN}/v1/origin-lookup?code=<gtin>`,
    'origin-lookup?code=<gtin>'
  );
  const missingLookupRes = evaluateLlmsTxt(missingLookup, {
    httpStatus: 200,
    latencyMs: 10,
    headers: dry.llmsTxt.headers,
  });
  assert.equal(missingLookupRes.pass, false);
  assert.equal(checkById(missingLookupRes, 'required_sections_present')?.pass, false);
  assert.equal(
    checkById(missingLookupRes, 'required_sections_present')?.sample,
    `${CANONICAL_API_ORIGIN}/v1/origin-lookup`
  );

  const missingEvidence = dry.llmsTxt.body.replace(
    `${CANONICAL_API_ORIGIN}/v1/origin-evidence/<uid>.json`,
    'origin-evidence/<uid>.json'
  );
  const missingEvidenceRes = evaluateLlmsTxt(missingEvidence, {
    httpStatus: 200,
    latencyMs: 10,
    headers: dry.llmsTxt.headers,
  });
  assert.equal(missingEvidenceRes.pass, false);
  assert.equal(checkById(missingEvidenceRes, 'required_sections_present')?.pass, false);
  assert.equal(
    checkById(missingEvidenceRes, 'required_sections_present')?.sample,
    `${CANONICAL_API_ORIGIN}/v1/origin-evidence/`
  );

  // 4. llms.txt must reject legacy /api/v1/rate/origin-lookup and origin-evidence URLs (incl. protocol-relative).
  const legacyLlmsCases = [
    ['legacy-lookup-https', `${CANONICAL_RATE_ORIGIN}/api/v1/rate/origin-lookup?code=<gtin>`],
    ['legacy-lookup-proto-rel', '//rate.vn/api/v1/rate/origin-lookup?code=<gtin>'],
    ['legacy-lookup-proto-rel-www', '//www.rate.vn/api/v1/rate/origin-lookup'],
    ['legacy-lookup-proto-rel-api', '//api.rate.vn/api/v1/rate/origin-lookup'],
    ['legacy-lookup-autolink', '<//rate.vn/api/v1/rate/origin-lookup>'],
    ['legacy-lookup-colon-relative', 'legacy:/api/v1/rate/origin-lookup'],
    ['legacy-lookup-relative', '/api/v1/rate/origin-lookup'],
    ['legacy-lookup-evil-host', 'https://evil.example/api/v1/rate/origin-lookup?code=<gtin>'],
    ['legacy-evidence-https', `${CANONICAL_RATE_ORIGIN}/api/v1/rate/origin-evidence/<uid>.json`],
    ['legacy-evidence-proto-rel', '//rate.vn/api/v1/rate/origin-evidence/<uid>.json'],
    ['legacy-evidence-proto-rel-www', '//www.rate.vn/api/v1/rate/origin-evidence/<uid>.json'],
    ['legacy-evidence-proto-rel-evil', '//evil.example/api/v1/rate/origin-evidence/x.json'],
    ['legacy-evidence-relative', '/api/v1/rate/origin-evidence/<uid>.json'],
    ['legacy-evidence-evil-host', 'https://evil.example/api/v1/rate/origin-evidence/0x1234.json'],
  ];
  for (const [label, badRef] of legacyLlmsCases) {
    const mutated = `${dry.llmsTxt.body}\n- Legacy: ${badRef}\n`;
    const res = evaluateLlmsTxt(mutated, {
      httpStatus: 200,
      latencyMs: 10,
      headers: dry.llmsTxt.headers,
    });
    assert.equal(res.pass, false, `llms.txt should fail for ${label}`);
    const legacyCheck = checkById(res, 'no_legacy_origin_urls');
    assert.equal(legacyCheck?.pass, false, `no_legacy_origin_urls should fail for ${label}`);
    assert.match(legacyCheck?.message ?? '', /must not reference legacy/, `message for ${label}`);
    assert.equal(
      legacyCheck?.message?.includes('evil.example'),
      false,
      `no_legacy_origin_urls must not echo untrusted host for ${label}`
    );
  }
});

test('issue #6473: catch scheme-less subdomain legacy origin URLs and enforce exact canonical paths in llms.txt', () => {
  const dry = buildDryRunFixtures();

  // Valid fixture still passes.
  const okRes = evaluateLlmsTxt(dry.llmsTxt.body, {
    httpStatus: 200,
    latencyMs: dry.llmsTxt.latencyMs,
    headers: dry.llmsTxt.headers,
  });
  assert.equal(okRes.pass, true);
  assert.equal(checkById(okRes, 'required_sections_present')?.pass, true);
  assert.equal(checkById(okRes, 'no_legacy_origin_urls')?.pass, true);

  // 1. Scheme-less subdomain legacy URLs in llms.txt must fail no_legacy_origin_urls.
  const schemelessLegacyLlmsCases = [
    ['schemeless-api-lookup', 'api.rate.vn/api/v1/rate/origin-lookup'],
    ['schemeless-nested-sub-lookup', 'v1.api.rate.vn/api/v1/rate/origin-lookup?code=<gtin>'],
    ['schemeless-api-evidence', 'api.rate.vn/api/v1/rate/origin-evidence/abc'],
    ['schemeless-nested-sub-evidence', 'v1.api.rate.vn/api/v1/rate/origin-evidence/abc.json'],
  ];
  for (const [label, badRef] of schemelessLegacyLlmsCases) {
    const mutated = `${dry.llmsTxt.body}\n- Legacy: ${badRef}\n`;
    const res = evaluateLlmsTxt(mutated, {
      httpStatus: 200,
      latencyMs: 10,
      headers: dry.llmsTxt.headers,
    });
    assert.equal(res.pass, false, `llms.txt should fail for ${label}`);
    const legacyCheck = checkById(res, 'no_legacy_origin_urls');
    assert.equal(legacyCheck?.pass, false, `no_legacy_origin_urls should fail for ${label}`);
    assert.match(legacyCheck?.message ?? '', /must not reference legacy/, `message for ${label}`);
  }

  // 2. Scheme-less subdomain legacy origin-lookup URL in ai-plugin.json must fail.
  const mutatedPlugin = JSON.parse(dry.wellKnownAiPlugin.body);
  mutatedPlugin.description_for_model =
    `Query GET ${CANONICAL_API_ORIGIN}/v1/origin-lookup?code=<gtin> (legacy: api.rate.vn/api/v1/rate/origin-lookup).`;
  const pluginRes = evaluateWellKnownAiPlugin(JSON.stringify(mutatedPlugin), {
    httpStatus: 200,
    latencyMs: 10,
    headers: dry.wellKnownAiPlugin.headers,
  });
  assert.equal(pluginRes.pass, false);
  const pluginSchemaCheck = checkById(pluginRes, 'schema_valid');
  assert.equal(pluginSchemaCheck?.pass, false);
  assert.match(pluginSchemaCheck?.message ?? '', /must not reference legacy/);

  // 3. Raw substring spoofs without a parsed exact canonical URL must fail required_sections_present.
  const spoofedCanonicalCases = [
    [
      'origin-lookup-path-suffix-evil',
      `${CANONICAL_API_ORIGIN}/v1/origin-lookup?code=<gtin>`,
      `${CANONICAL_API_ORIGIN}/v1/origin-lookup-evil`,
      `${CANONICAL_API_ORIGIN}/v1/origin-lookup`,
    ],
    [
      'origin-lookup-query-embedded',
      `${CANONICAL_API_ORIGIN}/v1/origin-lookup?code=<gtin>`,
      `https://evil.example/?next=${CANONICAL_API_ORIGIN}/v1/origin-lookup`,
      `${CANONICAL_API_ORIGIN}/v1/origin-lookup`,
    ],
    [
      'origin-lookup-non-default-port',
      `${CANONICAL_API_ORIGIN}/v1/origin-lookup?code=<gtin>`,
      'https://api.rate.vn:8443/v1/origin-lookup?code=<gtin>',
      `${CANONICAL_API_ORIGIN}/v1/origin-lookup`,
    ],
    [
      'origin-lookup-with-credentials',
      `${CANONICAL_API_ORIGIN}/v1/origin-lookup?code=<gtin>`,
      'https://user:pass@api.rate.vn/v1/origin-lookup?code=<gtin>',
      `${CANONICAL_API_ORIGIN}/v1/origin-lookup`,
    ],
    [
      'origin-evidence-query-embedded',
      `${CANONICAL_API_ORIGIN}/v1/origin-evidence/<uid>.json`,
      `https://evil.example/?next=${CANONICAL_API_ORIGIN}/v1/origin-evidence/<uid>.json`,
      `${CANONICAL_API_ORIGIN}/v1/origin-evidence/`,
    ],
  ];
  for (const [label, target, replacement, expectedSample] of spoofedCanonicalCases) {
    const mutated = dry.llmsTxt.body.replace(target, replacement);
    assert.notEqual(mutated, dry.llmsTxt.body, `replacement must apply for ${label}`);
    const res = evaluateLlmsTxt(mutated, {
      httpStatus: 200,
      latencyMs: 10,
      headers: dry.llmsTxt.headers,
    });
    assert.equal(res.pass, false, `llms.txt should fail for ${label}`);
    const sectionsCheck = checkById(res, 'required_sections_present');
    assert.equal(sectionsCheck?.pass, false, `required_sections_present should fail for ${label}`);
    assert.equal(sectionsCheck?.sample, expectedSample, `sample for ${label}`);
  }
});

test('issue #6487: catch scheme-less explicit-port legacy origin URLs in llms.txt and ai-plugin.json', () => {
  const dry = buildDryRunFixtures();

  // Valid fixtures still pass.
  assert.equal(
    evaluateLlmsTxt(dry.llmsTxt.body, {
      httpStatus: 200,
      latencyMs: dry.llmsTxt.latencyMs,
      headers: dry.llmsTxt.headers,
    }).pass,
    true
  );
  assert.equal(
    evaluateWellKnownAiPlugin(dry.wellKnownAiPlugin.body, {
      httpStatus: 200,
      latencyMs: dry.wellKnownAiPlugin.latencyMs,
      headers: dry.wellKnownAiPlugin.headers,
    }).pass,
    true
  );

  // 1. Explicit-port scheme-less legacy URLs in llms.txt must fail no_legacy_origin_urls.
  const explicitPortLegacyLlmsCases = [
    ['schemeless-apex-port-lookup', 'rate.vn:443/api/v1/rate/origin-lookup'],
    ['schemeless-api-port-lookup', 'api.rate.vn:8443/api/v1/rate/origin-lookup?code=<gtin>'],
    ['schemeless-apex-port-evidence', 'rate.vn:443/api/v1/rate/origin-evidence/abc'],
    ['schemeless-api-port-evidence', 'api.rate.vn:8443/api/v1/rate/origin-evidence/abc.json'],
  ];
  for (const [label, badRef] of explicitPortLegacyLlmsCases) {
    const mutated = `${dry.llmsTxt.body}\n- Legacy: ${badRef}\n`;
    const res = evaluateLlmsTxt(mutated, {
      httpStatus: 200,
      latencyMs: 10,
      headers: dry.llmsTxt.headers,
    });
    assert.equal(res.pass, false, `llms.txt should fail for ${label}`);
    const legacyCheck = checkById(res, 'no_legacy_origin_urls');
    assert.equal(legacyCheck?.pass, false, `no_legacy_origin_urls should fail for ${label}`);
    assert.match(legacyCheck?.message ?? '', /must not reference legacy/, `message for ${label}`);
  }

  // 2. Explicit-port scheme-less legacy origin-lookup URLs in ai-plugin.json must fail schema_valid.
  const explicitPortLegacyPluginCases = [
    ['schemeless-apex-port-lookup', 'rate.vn:443/api/v1/rate/origin-lookup'],
    ['schemeless-api-port-lookup', 'api.rate.vn:8443/api/v1/rate/origin-lookup?code=<gtin>'],
  ];
  for (const [label, badRef] of explicitPortLegacyPluginCases) {
    const mutatedPlugin = JSON.parse(dry.wellKnownAiPlugin.body);
    mutatedPlugin.description_for_model =
      `Query GET ${CANONICAL_API_ORIGIN}/v1/origin-lookup?code=<gtin> (legacy: ${badRef}).`;
    const pluginRes = evaluateWellKnownAiPlugin(JSON.stringify(mutatedPlugin), {
      httpStatus: 200,
      latencyMs: 10,
      headers: dry.wellKnownAiPlugin.headers,
    });
    assert.equal(pluginRes.pass, false, `ai-plugin.json should fail for ${label}`);
    const pluginSchemaCheck = checkById(pluginRes, 'schema_valid');
    assert.equal(pluginSchemaCheck?.pass, false, `schema_valid should fail for ${label}`);
    assert.match(pluginSchemaCheck?.message ?? '', /must not reference legacy/, `message for ${label}`);
  }
});

test('evaluateLlmsFullTxt enforces headers, byte headroom, canonical API URLs, legacy absence, MCP counts, and hygiene', () => {
  const fixture = buildDryRunFixtures().llmsFullTxt;
  const evalFull = (body, extra = {}) =>
    evaluateLlmsFullTxt(body, {
      httpStatus: 200,
      latencyMs: fixture.latencyMs,
      headers: fixture.headers,
      ...extra,
    });

  // 1. Happy path
  const okRes = evalFull(fixture.body);
  assert.equal(okRes.pass, true, JSON.stringify(okRes.checks));
  assert.equal(okRes.id, 'llms_full_txt');
  assert.equal(okRes.path, '/llms-full.txt');
  assert.deepEqual(okRes.details.missingApiUrls, []);
  assert.deepEqual(okRes.details.surfaceCounts, {
    tools: 21,
    resources: 4,
    templates: 9,
    prompts: 6,
  });
  assert.equal(okRes.details.byteLength, Buffer.byteLength(fixture.body, 'utf8'));

  // 2. HTTP status, nosniff, and Content-Type checks
  const badMeta = evalFull(fixture.body, {
    httpStatus: 503,
    headers: { 'content-type': 'text/plain' },
  });
  assert.equal(badMeta.pass, false);
  assert.equal(checkById(badMeta, 'http_200')?.pass, false);
  assert.equal(checkById(badMeta, 'nosniff_header')?.pass, false);
  assert.equal(checkById(badMeta, 'content_type_text_plain')?.pass, false);

  // 3. UTF-8 byte headroom guard (29696) and hard limit (30720)
  const baseBytes = Buffer.byteLength(fixture.body, 'utf8');
  const exactHeadroom = `${fixture.body}${'a'.repeat(29696 - baseBytes)}`;
  assert.equal(Buffer.byteLength(exactHeadroom, 'utf8'), 29696);
  assert.equal(checkById(evalFull(exactHeadroom), 'utf8_byte_headroom')?.pass, true);

  const overHeadroom = `${exactHeadroom}a`;
  const overHeadroomRes = evalFull(overHeadroom);
  assert.equal(overHeadroomRes.pass, false);
  assert.equal(checkById(overHeadroomRes, 'utf8_byte_headroom')?.pass, false);
  assert.match(checkById(overHeadroomRes, 'utf8_byte_headroom')?.message ?? '', /29696-byte headroom guard/);

  const multiByteOverHeadroom = `${fixture.body}${'é'.repeat(Math.ceil((29697 - baseBytes) / 2))}`;
  assert.ok(multiByteOverHeadroom.length < 29696, 'JS length must stay below headroom limit');
  assert.ok(Buffer.byteLength(multiByteOverHeadroom, 'utf8') > 29696);
  assert.equal(checkById(evalFull(multiByteOverHeadroom), 'utf8_byte_headroom')?.pass, false);

  const overHardLimit = `${fixture.body}${'a'.repeat(30721 - baseBytes)}`;
  const overHardLimitRes = evalFull(overHardLimit);
  assert.equal(checkById(overHardLimitRes, 'utf8_byte_headroom')?.pass, false);
  assert.match(checkById(overHardLimitRes, 'utf8_byte_headroom')?.message ?? '', /exceeds hard limit 30720/);

  // 4. Required canonical https://api.rate.vn/v1/ URLs
  for (const [label, target, expectedSample] of [
    ['openapi.json', `${CANONICAL_API_ORIGIN}/v1/openapi.json`, `${CANONICAL_API_ORIGIN}/v1/openapi.json`],
    ['origin-lookup', `${CANONICAL_API_ORIGIN}/v1/origin-lookup`, `${CANONICAL_API_ORIGIN}/v1/origin-lookup`],
    ['origin-evidence/', `${CANONICAL_API_ORIGIN}/v1/origin-evidence/{uid}.json`, `${CANONICAL_API_ORIGIN}/v1/origin-evidence/`],
    ['combo-cart', `${CANONICAL_API_ORIGIN}/v1/combo-cart`, `${CANONICAL_API_ORIGIN}/v1/combo-cart`],
    ['og', `${CANONICAL_API_ORIGIN}/v1/og`, `${CANONICAL_API_ORIGIN}/v1/og`],
  ]) {
    const missing = fixture.body.replace(target, '');
    assert.notEqual(missing, fixture.body, `expected target ${label} in fixture`);
    const res = evalFull(missing);
    assert.equal(res.pass, false, `expected failure when missing ${label}`);
    assert.equal(checkById(res, 'canonical_api_urls')?.pass, false);
    assert.equal(checkById(res, 'canonical_api_urls')?.sample, expectedSample);
  }

  // Spoofed canonical API URLs must not satisfy canonical_api_urls
  for (const [label, replacement] of [
    ['http-combo-cart', 'http://api.rate.vn/v1/combo-cart'],
    ['port-combo-cart', 'https://api.rate.vn:8443/v1/combo-cart'],
    ['creds-combo-cart', 'https://user:pass@api.rate.vn/v1/combo-cart'],
    ['suffix-combo-cart', `${CANONICAL_API_ORIGIN}/v1/combo-cart-evil`],
    ['query-embedded-og', `https://evil.example/?next=${CANONICAL_API_ORIGIN}/v1/combo-cart`],
  ]) {
    const mutated = fixture.body.replace(`${CANONICAL_API_ORIGIN}/v1/combo-cart`, replacement);
    const res = evalFull(mutated);
    assert.equal(checkById(res, 'canonical_api_urls')?.pass, false, `spoof should fail: ${label}`);
  }

  // 5. Legacy /api/v1/rate/origin-* URLs must fail without echoing untrusted hosts
  for (const [label, badRef] of [
    ['https-lookup', `${CANONICAL_RATE_ORIGIN}/api/v1/rate/origin-lookup?code=<gtin>`],
    ['proto-rel-lookup', '//rate.vn/api/v1/rate/origin-lookup'],
    ['port-lookup', 'api.rate.vn:8443/api/v1/rate/origin-lookup'],
    ['relative-lookup', '/api/v1/rate/origin-lookup'],
    ['evil-lookup', 'https://evil.example/api/v1/rate/origin-lookup'],
    ['https-evidence', `${CANONICAL_RATE_ORIGIN}/api/v1/rate/origin-evidence/abc.json`],
    ['proto-rel-evidence', '//www.rate.vn/api/v1/rate/origin-evidence/abc.json'],
    ['schemeless-evidence', 'api.rate.vn/api/v1/rate/origin-evidence/abc'],
    ['relative-evidence', '/api/v1/rate/origin-evidence/{uid}.json'],
  ]) {
    const res = evalFull(`${fixture.body}\n- Legacy: ${badRef}\n`);
    assert.equal(res.pass, false, `expected legacy failure for ${label}`);
    const legacyCheck = checkById(res, 'no_legacy_origin_urls');
    assert.equal(legacyCheck?.pass, false, `no_legacy_origin_urls should fail for ${label}`);
    assert.equal(legacyCheck?.message?.includes('evil.example'), false);
  }

  // 6. MCP surface counts parity (21 tools, 4 resources, 9 templates, 6 prompts)
  for (const [label, wrongLine] of [
    ['wrong-tools', '- Surface Counts: 20 tools, 4 static resources, 9 dynamic templates, 6 workflow prompts.'],
    ['wrong-resources', '- Surface Counts: 21 tools, 3 static resources, 9 dynamic templates, 6 workflow prompts.'],
    ['wrong-templates', '- Surface Counts: 21 tools, 4 static resources, 8 dynamic templates, 6 workflow prompts.'],
    ['wrong-prompts', '- Surface Counts: 21 tools, 4 static resources, 9 dynamic templates, 5 workflow prompts.'],
    ['missing-counts', '- Surface Counts unavailable.'],
  ]) {
    const mutated = fixture.body.replace(/- Surface Counts:[^\n]+/, wrongLine);
    const res = evalFull(mutated);
    assert.equal(res.pass, false, `expected count failure for ${label}`);
    assert.equal(checkById(res, 'mcp_surface_counts')?.pass, false);
  }

  // 7. Non-empty, canonical rate.vn URLs, hygiene, and latency threshold
  const badBody = `# Other\n\nSee ${CANONICAL_RATE_ORIGIN}/vi/deals and score 7/10 \u2014 bad.`;
  const badRes = evalFull(badBody, { latencyMs: 5000, maxLatencyMs: 2500 });
  assert.equal(badRes.pass, false);
  assert.equal(checkById(badRes, 'content_non_empty')?.pass, false);
  assert.equal(checkById(badRes, 'canonical_rate_urls')?.pass, false);
  assert.equal(checkById(badRes, 'hygiene_5star_only')?.pass, false);
  assert.equal(checkById(badRes, 'hygiene_ascii_hyphens')?.pass, false);
  assert.equal(checkById(badRes, 'latency_within_threshold')?.pass, false);
});

test('minResourceTemplateCount is decoupled from llms_full_txt expectedResourceTemplateCount', async () => {
  // Lower bound --min-templates 7 passes >= checks and llms_full_txt against a 9-template fixture.
  const min7Report = await runAgentContractProbe({
    dryRun: true,
    includeWave210OriginDiscoveryProbes: true,
    minResourceTemplateCount: 7,
  });
  assert.equal(min7Report.summary.allPassed, true, JSON.stringify(min7Report.violations));
  assert.equal(min7Report.thresholds.minResourceTemplateCount, 7);
  assert.equal(min7Report.thresholds.expectedResourceTemplateCount, 9);
  for (const id of [
    'mcp_resource_templates_list',
    'well_known_mcp_server_card',
    'well_known_mcp_json',
    'llms_full_txt',
  ]) {
    const probe = min7Report.probes.find((p) => p.id === id);
    assert.ok(probe, `Missing probe ${id}`);
    assert.equal(probe.pass, true, `Probe ${id} failed: ${JSON.stringify(probe.checks)}`);
  }
  const min7LlmsFull = min7Report.probes.find((p) => p.id === 'llms_full_txt');
  assert.equal(checkById(min7LlmsFull, 'mcp_surface_counts')?.pass, true);
  assert.equal(min7LlmsFull.details.surfaceCounts.templates, 9);

  // Explicit mismatched expectedResourceTemplateCount fails llms_full_txt while >= checks still pass.
  const mismatchReport = await runAgentContractProbe({
    dryRun: true,
    includeWave210OriginDiscoveryProbes: true,
    minResourceTemplateCount: 7,
    expectedResourceTemplateCount: 8,
  });
  assert.equal(mismatchReport.summary.allPassed, false);
  assert.equal(mismatchReport.thresholds.minResourceTemplateCount, 7);
  assert.equal(mismatchReport.thresholds.expectedResourceTemplateCount, 8);
  for (const id of [
    'mcp_resource_templates_list',
    'well_known_mcp_server_card',
    'well_known_mcp_json',
  ]) {
    assert.equal(mismatchReport.probes.find((p) => p.id === id)?.pass, true);
  }
  const mismatchLlmsFull = mismatchReport.probes.find((p) => p.id === 'llms_full_txt');
  assert.equal(mismatchLlmsFull?.pass, false);
  const mismatchCountCheck = checkById(mismatchLlmsFull, 'mcp_surface_counts');
  assert.equal(mismatchCountCheck?.pass, false);
  assert.match(mismatchCountCheck?.message ?? '', /templates=9\/8/);

  // Explicit expectedResourceTemplateCount mismatch fails even when minResourceTemplateCount stays default.
  const expectedOnlyMismatch = await runAgentContractProbe({
    dryRun: true,
    includeWave210OriginDiscoveryProbes: true,
    expectedResourceTemplateCount: 7,
  });
  assert.equal(expectedOnlyMismatch.summary.allPassed, false);
  assert.equal(
    checkById(expectedOnlyMismatch.probes.find((p) => p.id === 'llms_full_txt'), 'mcp_surface_counts')?.pass,
    false
  );
  assert.match(
    checkById(expectedOnlyMismatch.probes.find((p) => p.id === 'llms_full_txt'), 'mcp_surface_counts')?.message ?? '',
    /templates=9\/7/
  );

  // Validation rejects invalid expectedResourceTemplateCount values.
  for (const badValue of [0, -1, 1.5]) {
    await assert.rejects(
      () => runAgentContractProbe({ dryRun: true, expectedResourceTemplateCount: badValue }),
      /Invalid expectedResourceTemplateCount/
    );
  }

  // CLI: --min-templates 7 passes against the 9-template dry-run fixture.
  const cliOk = execFileSync(
    process.execPath,
    [PROBE_SCRIPT_PATH, '--dry-run', '--wave210-origin-discovery', '--min-templates', '7'],
    { encoding: 'utf8' }
  );
  assert.match(cliOk, /status=PASS/);

  // CLI: --help documents --expected-templates alongside --min-templates.
  const cliHelp = execFileSync(process.execPath, [PROBE_SCRIPT_PATH, '--help'], {
    encoding: 'utf8',
  });
  assert.match(cliHelp, /--expected-templates <n>/);
  assert.match(cliHelp, /--min-templates <int>/);

  // CLI: mismatched --expected-templates exits non-zero and reports llms_full_txt mismatch.
  assert.throws(
    () =>
      execFileSync(
        process.execPath,
        [
          PROBE_SCRIPT_PATH,
          '--dry-run',
          '--wave210-origin-discovery',
          '--min-templates',
          '7',
          '--expected-templates',
          '8',
        ],
        { encoding: 'utf8', stdio: 'pipe' }
      ),
    (err) => {
      assert.equal(err.status, 1);
      assert.match(String(err.stdout ?? ''), /status=FAIL/);
      assert.match(String(err.stderr ?? ''), /\[llms_full_txt\] mcp_surface_counts:.*templates=9\/8/);
      return true;
    }
  );

  // CLI: non-positive --expected-templates is rejected before running probes.
  assert.throws(
    () =>
      execFileSync(
        process.execPath,
        [PROBE_SCRIPT_PATH, '--dry-run', '--wave210-origin-discovery', '--expected-templates', '0'],
        { encoding: 'utf8', stdio: 'pipe' }
      ),
    (err) => {
      assert.equal(err.status, 1);
      assert.match(String(err.stderr ?? ''), /--expected-templates must be a positive integer/);
      return true;
    }
  );
});

test('issue #6532: guard legacy chains/combo-cart/og URLs and require canonical llms.txt markers without rejecting bare prose', () => {
  const dry = buildDryRunFixtures();
  const evalLlms = (body) =>
    evaluateLlmsTxt(body, {
      httpStatus: 200,
      latencyMs: dry.llmsTxt.latencyMs,
      headers: dry.llmsTxt.headers,
    });
  const evalFull = (body) =>
    evaluateLlmsFullTxt(body, {
      httpStatus: 200,
      latencyMs: dry.llmsFullTxt.latencyMs,
      headers: dry.llmsFullTxt.headers,
    });

  // 1. Happy paths pass, including intentional bare prose and openapi.json alias lines.
  const llmsOk = evalLlms(dry.llmsTxt.body);
  assert.equal(llmsOk.pass, true, JSON.stringify(llmsOk.checks));
  assert.equal(checkById(llmsOk, 'required_sections_present')?.pass, true);
  assert.equal(checkById(llmsOk, 'no_legacy_origin_urls')?.pass, true);

  const fullOk = evalFull(dry.llmsFullTxt.body);
  assert.equal(fullOk.pass, true, JSON.stringify(fullOk.checks));
  assert.equal(checkById(fullOk, 'no_legacy_origin_urls')?.pass, true);

  // Bare prose, openapi.json alias notes, and unrelated path suffixes must not trigger false positives.
  const allowedNoteLines = [
    `- Canonical spec (alias: ${CANONICAL_RATE_ORIGIN}/api/v1/rate/openapi.json)`,
    '- Bare prose /api/v1/rate/combo-cart and /api/v1/rate/og',
    `- Unrelated host suffix notrate.vn/api/v1/rate/combo-cart`,
    `- Unrelated path ${CANONICAL_RATE_ORIGIN}/api/v1/rate/og-image`,
    `- Unrelated path ${CANONICAL_RATE_ORIGIN}/api/v1/rate/og.png`,
    `- Unrelated path **${CANONICAL_RATE_ORIGIN}/api/v1/rate/og.png**`,
    `- Unrelated path ${CANONICAL_RATE_ORIGIN}/api/v1/rate/og.png.`,
    `- Unrelated path ${CANONICAL_RATE_ORIGIN}/api/v1/rate/origin-lookup.json`,
    `- Unrelated path ${CANONICAL_RATE_ORIGIN}/api/v1/rate/combo-cart.v2`,
    `- Unrelated path ${CANONICAL_RATE_ORIGIN}/api/v1/rate/combo-cart-v2`,
    `- Unrelated path ${CANONICAL_RATE_ORIGIN}/api/v1/rate/chains-info`,
  ].join('\n');
  assert.equal(checkById(evalLlms(`${dry.llmsTxt.body}\n${allowedNoteLines}\n`), 'no_legacy_origin_urls')?.pass, true);
  assert.equal(checkById(evalFull(`${dry.llmsFullTxt.body}\n${allowedNoteLines}\n`), 'no_legacy_origin_urls')?.pass, true);

  // 2. Missing canonical markers in llms.txt must fail required_sections_present.
  const missingCanonicalCases = [
    [
      'chains',
      `${CANONICAL_API_ORIGIN}/v1/chains/highlands-coffee/branches`,
      `${CANONICAL_API_ORIGIN}/v1/chains/`,
    ],
    [
      'combo-cart',
      `${CANONICAL_API_ORIGIN}/v1/combo-cart`,
      `${CANONICAL_API_ORIGIN}/v1/combo-cart`,
    ],
    [
      'og',
      `${CANONICAL_API_ORIGIN}/v1/og?type=deals`,
      `${CANONICAL_API_ORIGIN}/v1/og`,
    ],
  ];
  for (const [label, target, expectedSample] of missingCanonicalCases) {
    const mutated = dry.llmsTxt.body.replace(target, '');
    assert.notEqual(mutated, dry.llmsTxt.body, `expected target ${label} in llmsTxt fixture`);
    const res = evalLlms(mutated);
    assert.equal(res.pass, false, `llms.txt should fail when missing ${label}`);
    const sectionsCheck = checkById(res, 'required_sections_present');
    assert.equal(sectionsCheck?.pass, false, `required_sections_present should fail for ${label}`);
    assert.equal(sectionsCheck?.sample, expectedSample, `sample for missing ${label}`);
  }

  // 3. Spoofed canonical markers in llms.txt must fail required_sections_present.
  const spoofedLlmsCases = [
    [
      'chains-http',
      `${CANONICAL_API_ORIGIN}/v1/chains/highlands-coffee/branches`,
      'http://api.rate.vn/v1/chains/highlands-coffee/branches',
      `${CANONICAL_API_ORIGIN}/v1/chains/`,
    ],
    [
      'chains-port',
      `${CANONICAL_API_ORIGIN}/v1/chains/highlands-coffee/branches`,
      'https://api.rate.vn:8443/v1/chains/highlands-coffee/branches',
      `${CANONICAL_API_ORIGIN}/v1/chains/`,
    ],
    [
      'chains-incomplete-unrelated',
      `${CANONICAL_API_ORIGIN}/v1/chains/highlands-coffee/branches`,
      `${CANONICAL_API_ORIGIN}/v1/chains/unrelated`,
      `${CANONICAL_API_ORIGIN}/v1/chains/`,
    ],
    [
      'chains-incomplete-trailing-slash',
      `${CANONICAL_API_ORIGIN}/v1/chains/highlands-coffee/branches`,
      `${CANONICAL_API_ORIGIN}/v1/chains/highlands-coffee/`,
      `${CANONICAL_API_ORIGIN}/v1/chains/`,
    ],
    [
      'chains-extra-segment',
      `${CANONICAL_API_ORIGIN}/v1/chains/highlands-coffee/branches`,
      `${CANONICAL_API_ORIGIN}/v1/chains/highlands-coffee/branches/extra`,
      `${CANONICAL_API_ORIGIN}/v1/chains/`,
    ],
    [
      'chains-query-embedded',
      `${CANONICAL_API_ORIGIN}/v1/chains/highlands-coffee/branches`,
      `https://evil.example/?next=${CANONICAL_API_ORIGIN}/v1/chains/highlands-coffee/branches`,
      `${CANONICAL_API_ORIGIN}/v1/chains/`,
    ],
    [
      'combo-cart-creds',
      `${CANONICAL_API_ORIGIN}/v1/combo-cart`,
      'https://user:pass@api.rate.vn/v1/combo-cart',
      `${CANONICAL_API_ORIGIN}/v1/combo-cart`,
    ],
    [
      'combo-cart-suffix',
      `${CANONICAL_API_ORIGIN}/v1/combo-cart`,
      `${CANONICAL_API_ORIGIN}/v1/combo-cart-evil`,
      `${CANONICAL_API_ORIGIN}/v1/combo-cart`,
    ],
    [
      'combo-cart-query-embedded',
      `${CANONICAL_API_ORIGIN}/v1/combo-cart`,
      `https://evil.example/?next=${CANONICAL_API_ORIGIN}/v1/combo-cart`,
      `${CANONICAL_API_ORIGIN}/v1/combo-cart`,
    ],
    [
      'og-http',
      `${CANONICAL_API_ORIGIN}/v1/og?type=deals`,
      'http://api.rate.vn/v1/og?type=deals',
      `${CANONICAL_API_ORIGIN}/v1/og`,
    ],
    [
      'og-port',
      `${CANONICAL_API_ORIGIN}/v1/og?type=deals`,
      'https://api.rate.vn:8443/v1/og?type=deals',
      `${CANONICAL_API_ORIGIN}/v1/og`,
    ],
    [
      'og-suffix',
      `${CANONICAL_API_ORIGIN}/v1/og?type=deals`,
      `${CANONICAL_API_ORIGIN}/v1/og-evil?type=deals`,
      `${CANONICAL_API_ORIGIN}/v1/og`,
    ],
    [
      'og-query-embedded',
      `${CANONICAL_API_ORIGIN}/v1/og?type=deals`,
      `https://evil.example/?next=${CANONICAL_API_ORIGIN}/v1/og?type=deals`,
      `${CANONICAL_API_ORIGIN}/v1/og`,
    ],
  ];
  for (const [label, target, replacement, expectedSample] of spoofedLlmsCases) {
    const mutated = dry.llmsTxt.body.replace(target, replacement);
    assert.notEqual(mutated, dry.llmsTxt.body, `replacement must apply for ${label}`);
    const res = evalLlms(mutated);
    assert.equal(res.pass, false, `llms.txt should fail for spoof ${label}`);
    const sectionsCheck = checkById(res, 'required_sections_present');
    assert.equal(sectionsCheck?.pass, false, `required_sections_present should fail for ${label}`);
    assert.equal(sectionsCheck?.sample, expectedSample, `sample for spoof ${label}`);
  }

  // 4. Legacy full-host regressions (full URL, proto-rel, scheme-less, explicit-port, spoofed host)
  // must fail no_legacy_origin_urls in both llms.txt and llms-full.txt without echoing untrusted hosts.
  const legacyCases = [
    ['chains-https', `${CANONICAL_RATE_ORIGIN}/api/v1/rate/chains/highlands-coffee/branches`, '/api/v1/rate/chains/'],
    ['chains-trailing-slash', `${CANONICAL_RATE_ORIGIN}/api/v1/rate/chains/`, '/api/v1/rate/chains/'],
    ['chains-proto-rel', '//rate.vn/api/v1/rate/chains/highlands-coffee/branches', '/api/v1/rate/chains/'],
    ['chains-schemeless', 'api.rate.vn/api/v1/rate/chains/highlands-coffee/branches', '/api/v1/rate/chains/'],
    ['chains-schemeless-port', 'rate.vn:443/api/v1/rate/chains/highlands-coffee/branches', '/api/v1/rate/chains/'],
    ['chains-api-port', 'api.rate.vn:8443/api/v1/rate/chains/{slug}/branches', '/api/v1/rate/chains/'],
    ['chains-evil-host', 'https://evil.example/api/v1/rate/chains/highlands-coffee/branches', '/api/v1/rate/chains/'],
    ['chains-query-embedded', `https://evil.example/?next=rate.vn/api/v1/rate/chains/x/branches`, '/api/v1/rate/chains/'],
    ['chains-bare-get', 'GET /api/v1/rate/chains/{slug}/branches', '/api/v1/rate/chains/'],
    ['chains-bare-path', '/api/v1/rate/chains/{slug}/branches', '/api/v1/rate/chains/'],
    ['combo-cart-https', `${CANONICAL_RATE_ORIGIN}/api/v1/rate/combo-cart?items=1`, '/api/v1/rate/combo-cart'],
    ['combo-cart-http-port', 'http://rate.vn:8080/api/v1/rate/combo-cart', '/api/v1/rate/combo-cart'],
    ['combo-cart-proto-rel', '//www.rate.vn/api/v1/rate/combo-cart', '/api/v1/rate/combo-cart'],
    ['combo-cart-schemeless', 'api.rate.vn/api/v1/rate/combo-cart', '/api/v1/rate/combo-cart'],
    ['combo-cart-schemeless-port', 'api.rate.vn:8443/api/v1/rate/combo-cart?items=a,b', '/api/v1/rate/combo-cart'],
    ['combo-cart-evil-host', '//evil.example/api/v1/rate/combo-cart', '/api/v1/rate/combo-cart'],
    ['combo-cart-query-embedded', `https://evil.example/?next=${CANONICAL_RATE_ORIGIN}/api/v1/rate/combo-cart`, '/api/v1/rate/combo-cart'],
    ['og-https', `${CANONICAL_RATE_ORIGIN}/api/v1/rate/og?type=deals`, '/api/v1/rate/og'],
    ['og-proto-rel', '//rate.vn/api/v1/rate/og?type=product', '/api/v1/rate/og'],
    ['og-schemeless', 'v1.api.rate.vn/api/v1/rate/og', '/api/v1/rate/og'],
    ['og-schemeless-port', 'rate.vn:443/api/v1/rate/og?type=combo', '/api/v1/rate/og'],
    ['og-evil-host', 'https://evil.example/api/v1/rate/og?type=deals', '/api/v1/rate/og'],
    ['og-sentence-period', 'rate.vn/api/v1/rate/og.', '/api/v1/rate/og'],
    ['og-html-tag', 'rate.vn/api/v1/rate/og<br>', '/api/v1/rate/og'],
    ['og-period-html-tag', 'rate.vn/api/v1/rate/og.<br>', '/api/v1/rate/og'],
    ['og-sentence-exclaim', `${CANONICAL_RATE_ORIGIN}/api/v1/rate/og!`, '/api/v1/rate/og'],
    ['og-sentence-colon', `${CANONICAL_RATE_ORIGIN}/api/v1/rate/og:`, '/api/v1/rate/og'],
    ['og-markdown-link-proto-rel', `[//rate.vn/api/v1/rate/og](${CANONICAL_RATE_ORIGIN}/)`, '/api/v1/rate/og'],
    ['og-pipe-wrapped', `|${CANONICAL_RATE_ORIGIN}/api/v1/rate/og|`, '/api/v1/rate/og'],
    ['combo-cart-bold-wrapped', `**${CANONICAL_RATE_ORIGIN}/api/v1/rate/combo-cart**`, '/api/v1/rate/combo-cart'],
    ['combo-cart-pipe-wrapped', `|${CANONICAL_RATE_ORIGIN}/api/v1/rate/combo-cart|`, '/api/v1/rate/combo-cart'],
    ['origin-lookup-bold-wrapped', `**${CANONICAL_RATE_ORIGIN}/api/v1/rate/origin-lookup**`, '/api/v1/rate/origin-lookup'],
    ['origin-evidence-bold-wrapped', `**${CANONICAL_RATE_ORIGIN}/api/v1/rate/origin-evidence**`, '/api/v1/rate/origin-evidence'],
    ['chains-bold-wrapped', `**${CANONICAL_RATE_ORIGIN}/api/v1/rate/chains/highlands-coffee/branches**`, '/api/v1/rate/chains/'],
  ];

  for (const [label, badRef, expectedSample] of legacyCases) {
    const llmsRes = evalLlms(`${dry.llmsTxt.body}\n- Legacy: ${badRef}\n`);
    assert.equal(llmsRes.pass, false, `llms.txt should fail for ${label}`);
    const llmsLegacy = checkById(llmsRes, 'no_legacy_origin_urls');
    assert.equal(llmsLegacy?.pass, false, `llms.txt no_legacy_origin_urls should fail for ${label}`);
    assert.equal(llmsLegacy?.sample, expectedSample, `llms.txt sample for ${label}`);
    assert.equal(llmsLegacy?.message?.includes('evil.example'), false, `llms.txt must not echo host for ${label}`);

    const fullRes = evalFull(`${dry.llmsFullTxt.body}\n- Legacy: ${badRef}\n`);
    assert.equal(fullRes.pass, false, `llms-full.txt should fail for ${label}`);
    const fullLegacy = checkById(fullRes, 'no_legacy_origin_urls');
    assert.equal(fullLegacy?.pass, false, `llms-full.txt no_legacy_origin_urls should fail for ${label}`);
    assert.equal(fullLegacy?.sample, expectedSample, `llms-full.txt sample for ${label}`);
    assert.equal(fullLegacy?.message?.includes('evil.example'), false, `llms-full.txt must not echo host for ${label}`);
  }

  // 5. Userinfo URLs containing '*' or '|' must still be parsed in full and rejected by canonical_rate_urls.
  for (const [label, badCredUrl] of [
    ['star-evil-host', 'https://rate.vn*@evil.example/'],
    ['star-userinfo', 'https://a*b@rate.vn/'],
    ['pipe-evil-host', 'https://rate.vn|@evil.example/'],
    ['pipe-userinfo', 'https://a|b@rate.vn/'],
  ]) {
    const res = evalLlms(`${dry.llmsTxt.body}\n- Bad: ${badCredUrl}\n`);
    const canonicalCheck = checkById(res, 'canonical_rate_urls');
    if (badCredUrl.endsWith('@rate.vn/')) {
      assert.equal(res.pass, false, `llms.txt should fail for ${label}`);
      assert.equal(canonicalCheck?.pass, false, `canonical_rate_urls should fail for ${label}`);
    } else {
      assert.equal(canonicalCheck?.pass, true, `evil host must not be truncated into rate.vn for ${label}`);
    }
  }

  // 6. Compact multi-cell Markdown table rows must split at safe pipe boundaries.
  const comboCellReplaced = dry.llmsTxt.body.replace(
    `${CANONICAL_API_ORIGIN}/v1/combo-cart`,
    `|${CANONICAL_API_ORIGIN}/v1/combo-cart|Combo|`
  );
  assert.notEqual(comboCellReplaced, dry.llmsTxt.body, 'combo-cart table replacement must apply');
  assert.equal(
    checkById(evalLlms(comboCellReplaced), 'required_sections_present')?.pass,
    true,
    'multi-cell table row must preserve canonical combo-cart marker'
  );
  const hiddenHttpRes = evalLlms(`${dry.llmsTxt.body}\n|${CANONICAL_RATE_ORIGIN}/deals|http://rate.vn/x|\n`);
  assert.equal(hiddenHttpRes.pass, false, 'multi-cell table row must expose second non-canonical URL');
  assert.equal(
    checkById(hiddenHttpRes, 'canonical_rate_urls')?.pass,
    false,
    'canonical_rate_urls must fail for non-canonical URL in adjacent table cell'
  );
  const pipeCredCellRes = evalLlms(`${dry.llmsTxt.body}\n|https://a|b@rate.vn/|next|\n`);
  assert.equal(
    checkById(pipeCredCellRes, 'canonical_rate_urls')?.pass,
    false,
    'pipe-led credential URL in multi-cell row must not be truncated'
  );
  const boldComboCellReplaced = dry.llmsTxt.body.replace(
    `${CANONICAL_API_ORIGIN}/v1/combo-cart`,
    `\n|**${CANONICAL_API_ORIGIN}/v1/combo-cart**|Combo|\n`
  );
  assert.equal(
    checkById(evalLlms(boldComboCellReplaced), 'required_sections_present')?.pass,
    true,
    'bold multi-cell table row must preserve canonical combo-cart marker'
  );
  for (const row of [
    `|**${CANONICAL_RATE_ORIGIN}/deals**|http://rate.vn/x|`,
    `| ${CANONICAL_RATE_ORIGIN}/deals|http://rate.vn/x|`,
    `col1 | ${CANONICAL_RATE_ORIGIN}/foo|http://rate.vn/x`,
    `> | col1 | ${CANONICAL_RATE_ORIGIN}/foo|http://rate.vn/x |`,
    `> col1 | ${CANONICAL_RATE_ORIGIN}/foo|http://rate.vn/x`,
    `>> | ${CANONICAL_RATE_ORIGIN}/foo|http://rate.vn/x |`,
    `col1 | **${CANONICAL_RATE_ORIGIN}/foo**|http://rate.vn/x`,
    `${CANONICAL_RATE_ORIGIN}|http://rate.vn/x`,
    `${CANONICAL_RATE_ORIGIN}|http://evil.example@rate.vn/`,
    `${CANONICAL_RATE_ORIGIN}/foo|http://rate.vn/x`,
    `> ${CANONICAL_RATE_ORIGIN}/foo|http://rate.vn/x`,
    `${CANONICAL_RATE_ORIGIN}/foo|**http://rate.vn/x**`,
    `${CANONICAL_RATE_ORIGIN}/foo|\`http://rate.vn/x\``,
    `${CANONICAL_RATE_ORIGIN}/foo|col2|http://rate.vn/x`,
    `https://a|b@rate.vn/|http://rate.vn/x`,
    `col1 | https://a|b@rate.vn/|col3`,
    `> | col1 | https://a|b@rate.vn/|col3 |`,
    `> https://a|b@rate.vn/ | ${CANONICAL_RATE_ORIGIN}/foo|http://rate.vn/x`,
    `Compare https://a|b@rate.vn/ with https://rate.vn|evil.example/`,
    `foo \\\\| ${CANONICAL_RATE_ORIGIN}/foo|http://rate.vn/x`,
  ]) {
    const rowRes = evalLlms(`${dry.llmsTxt.body}\n${row}\n`);
    assert.equal(
      checkById(rowRes, 'canonical_rate_urls')?.pass,
      false,
      `canonical_rate_urls must catch non-canonical URL in table row: ${row}`
    );
  }

  // Escaped pipe before an unparseable pipe-host URL must not split it into https://rate.vn.
  const escapedPipeNoCanonRes = evalLlms(
    `${dry.llmsTxt.body.replaceAll(CANONICAL_RATE_ORIGIN, 'https://example.invalid')}\nfoo \\| https://rate.vn|evil.example/\n`
  );
  assert.equal(
    checkById(escapedPipeNoCanonRes, 'canonical_rate_urls')?.pass,
    false,
    'escaped pipe must not forge a canonical https://rate.vn URL from https://rate.vn|evil.example/'
  );

  for (const [label, rowReplacement] of [
    ['pipe-less row', `\ncol1 | ${CANONICAL_API_ORIGIN}/v1/combo-cart|Combo\n`],
    ['blockquoted row', `\n> | col1 | ${CANONICAL_API_ORIGIN}/v1/combo-cart|Combo |\n`],
    ['blockquoted pipe-less row', `\n> col1 | ${CANONICAL_API_ORIGIN}/v1/combo-cart|Combo\n`],
    ['nested blockquoted row', `\n> > | col1 | ${CANONICAL_API_ORIGIN}/v1/combo-cart|Combo |\n`],
    ['escaped backslash before pipe', `\nfoo \\\\| ${CANONICAL_API_ORIGIN}/v1/combo-cart|Combo\n`],
    // Top-level first-cell table fixtures need a blank line to close the preceding list item (#6660).
    ['first-cell header above delimiter', `\n\n${CANONICAL_API_ORIGIN}/v1/combo-cart|Combo\n---|---\n`],
    ['first-cell body below delimiter', `\n\nEndpoint|Label\n---|---\n${CANONICAL_API_ORIGIN}/v1/combo-cart|Combo\n`],
    ['blockquoted first-cell body below delimiter', `\n> Endpoint|Label\n> ---|---\n> ${CANONICAL_API_ORIGIN}/v1/combo-cart|Combo\n`],
    ['first-cell second body row', `\n\nEndpoint|Label\n---|---\n${CANONICAL_API_ORIGIN}/v1/openapi.json|Spec\n${CANONICAL_API_ORIGIN}/v1/combo-cart|Combo\n`],
    ['first-cell third body row', `\n\nEndpoint|Label\n---|---\n${CANONICAL_API_ORIGIN}/v1/openapi.json|Spec\n${CANONICAL_API_ORIGIN}/v1/health|Health\n${CANONICAL_API_ORIGIN}/v1/combo-cart|Combo\n`],
    ['blockquoted first-cell third body row', `\n> Endpoint|Label\n> ---|---\n> ${CANONICAL_API_ORIGIN}/v1/openapi.json|Spec\n> ${CANONICAL_API_ORIGIN}/v1/health|Health\n> ${CANONICAL_API_ORIGIN}/v1/combo-cart|Combo\n`],
  ]) {
    const replaced = dry.llmsTxt.body.replace(
      `${CANONICAL_API_ORIGIN}/v1/combo-cart`,
      rowReplacement
    );
    assert.notEqual(replaced, dry.llmsTxt.body, `${label} replacement must apply`);
    const res = evalLlms(replaced);
    assert.equal(
      checkById(res, 'required_sections_present')?.pass,
      true,
      `${label} must preserve canonical combo-cart marker`
    );
    assert.equal(
      checkById(res, 'canonical_rate_urls')?.pass,
      true,
      `${label} must not emit non-canonical URLs`
    );
  }
});
