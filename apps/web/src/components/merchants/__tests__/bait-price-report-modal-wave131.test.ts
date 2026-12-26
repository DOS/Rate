import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { baitReport as baitReportEn } from '../bait-report-locale-en';
import { baitReport as baitReportVi } from '../bait-report-locale-vi';
import {
  BAIT_REPORT_ELIGIBILITY_403_CODES,
  BaitPriceReportDialog,
  executeBaitReportPrefetch,
  executeBaitReportSubmit,
  mapBaitReportSubmitOutcome,
  parseExistingBaitReportPayload,
  parseExistingBaitReportResponse,
  resolveBaitReportSubmitResponse,
  type BaitReportResponseLike,
} from '../BaitPriceReportModal';

const here = dirname(fileURLToPath(import.meta.url));
const modalPath = join(here, '..', 'BaitPriceReportModal.tsx');

const VALID_ACTIVE_ROW = {
  id: '11111111-1111-4111-8111-111111111111',
  merchant_id: '22222222-2222-4222-8222-222222222222',
  product_id: '33333333-3333-4333-8333-333333333333',
  status: 'active',
  reason: 'quoted_higher_price',
  quoted_price_vnd: 18_500_000,
} as const;

const VALID_RETRACTED_ROW = {
  id: '11111111-1111-4111-8111-111111111111',
  merchant_id: '22222222-2222-4222-8222-222222222222',
  product_id: null,
  status: 'retracted',
  reason: 'messaged_out_of_stock',
  quoted_price_vnd: null,
} as const;

function makeMockResponse(options: {
  readonly ok: boolean;
  readonly status: number;
  readonly contentType?: string | null;
  readonly headersThrow?: boolean;
  readonly jsonValue?: unknown;
  readonly jsonThrows?: boolean;
  readonly onJson?: () => Promise<unknown>;
}): {
  readonly response: BaitReportResponseLike;
  readonly getJsonCalls: () => number;
  readonly getCancelCalls: () => number;
} {
  let jsonCalls = 0;
  let cancelCalls = 0;

  const headers = options.headersThrow
    ? {
        get: () => {
          throw new Error('headers read failure');
        },
      }
    : {
        get: (name: string) => {
          if (name.toLowerCase() === 'content-type') {
            return options.contentType ?? null;
          }
          return null;
        },
      };

  const response: BaitReportResponseLike = {
    ok: options.ok,
    status: options.status,
    headers,
    body: {
      cancel: async () => {
        cancelCalls += 1;
      },
    },
    json: async () => {
      jsonCalls += 1;
      if (options.onJson) {
        return options.onJson();
      }
      if (options.jsonThrows) {
        throw new SyntaxError('Unexpected token < in JSON');
      }
      return options.jsonValue;
    },
  };

  return {
    response,
    getJsonCalls: () => jsonCalls,
    getCancelCalls: () => cancelCalls,
  };
}

describe('BaitPriceReportModal GET pre-fetch envelope guards (DOS/Rate#5146)', () => {
  it('parses valid 200 { ok: true, data: { report } } responses and normalizes quoted_price_vnd', async () => {
    const withReport = makeMockResponse({
      ok: true,
      status: 200,
      contentType: 'application/json; charset=utf-8',
      jsonValue: {
        ok: true,
        data: { report: VALID_ACTIVE_ROW },
      },
    });
    assert.deepEqual(
      await parseExistingBaitReportResponse(withReport.response),
      {
        ok: true,
        report: {
          status: 'active',
          reason: 'quoted_higher_price',
          quoted_price_vnd: 18_500_000,
        },
      }
    );
    assert.equal(withReport.getJsonCalls(), 1);
    assert.equal(withReport.getCancelCalls(), 0);

    const withNullReport = makeMockResponse({
      ok: true,
      status: 200,
      contentType: 'application/problem+json',
      jsonValue: {
        ok: true,
        data: { report: null },
      },
    });
    assert.deepEqual(
      await parseExistingBaitReportResponse(withNullReport.response),
      { ok: true, report: null }
    );
    assert.equal(withNullReport.getJsonCalls(), 1);
    assert.equal(withNullReport.getCancelCalls(), 0);

    // Non-positive / non-finite quoted_price_vnd normalizes safely to null
    for (const badPrice of [
      0,
      -0,
      -500,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      '18500000',
    ]) {
      const parsed = parseExistingBaitReportPayload({
        ok: true,
        data: {
          report: {
            status: 'dismissed',
            reason: 'bait_switch_model',
            quoted_price_vnd: badPrice,
          },
        },
      });
      assert.deepEqual(parsed, {
        ok: true,
        report: {
          status: 'dismissed',
          reason: 'bait_switch_model',
          quoted_price_vnd: null,
        },
      });
    }
  });

  it('rejects non-ok, 204/205, non-JSON, malformed JSON, and malformed 2xx GET envelopes while canceling unread bodies', async () => {
    const unreadCases = [
      { ok: false, status: 401, contentType: 'application/json' },
      { ok: false, status: 403, contentType: 'application/json' },
      { ok: false, status: 429, contentType: 'application/json' },
      { ok: false, status: 503, contentType: 'application/json' },
      { ok: true, status: 204, contentType: 'application/json' },
      { ok: true, status: 205, contentType: 'application/json' },
      { ok: true, status: 200, contentType: 'text/html; charset=utf-8' },
      { ok: true, status: 200, contentType: 'text/plain' },
      { ok: true, status: 200, contentType: null },
      { ok: true, status: 200, contentType: '+json' },
      { ok: true, status: 200, headersThrow: true },
    ];

    for (const item of unreadCases) {
      const mock = makeMockResponse({
        ...item,
        jsonValue: { ok: true, data: { report: null } },
      });
      assert.deepEqual(await parseExistingBaitReportResponse(mock.response), {
        ok: false,
      });
      assert.equal(
        mock.getJsonCalls(),
        0,
        `GET status=${item.status} ct=${String(item.contentType)} must not parse JSON`
      );
      assert.equal(
        mock.getCancelCalls(),
        1,
        `GET status=${item.status} ct=${String(item.contentType)} must cancel unread body`
      );
    }

    const badJson = makeMockResponse({
      ok: true,
      status: 200,
      contentType: 'application/json',
      jsonThrows: true,
    });
    assert.deepEqual(await parseExistingBaitReportResponse(badJson.response), {
      ok: false,
    });
    assert.equal(badJson.getJsonCalls(), 1);
    assert.equal(badJson.getCancelCalls(), 1);

    const inheritedEnvelope = Object.create({
      ok: true,
      data: { report: null },
    });
    const inheritedData = Object.create({ report: null });
    const inheritedReport = Object.create(VALID_ACTIVE_ROW);
    const throwingEnvelope = {
      get ok() {
        throw new Error('hostile getter');
      },
      data: { report: null },
    };

    const malformedPayloads: unknown[] = [
      null,
      '<html>proxy</html>',
      [],
      123,
      {},
      { ok: false, data: { report: null } },
      { ok: 'true', data: { report: null } },
      { ok: true },
      { ok: true, data: null },
      { ok: true, data: [] },
      { ok: true, data: {} },
      { ok: true, data: { report: undefined } },
      { ok: true, data: { report: 'bad' } },
      { ok: true, data: { report: [] } },
      { ok: true, data: { report: {} } },
      {
        ok: true,
        data: {
          report: { status: 'pending', reason: 'messaged_out_of_stock' },
        },
      },
      {
        ok: true,
        data: { report: { status: 'active', reason: 'unknown_reason' } },
      },
      inheritedEnvelope,
      { ok: true, data: inheritedData },
      { ok: true, data: { report: inheritedReport } },
      throwingEnvelope,
    ];

    for (const payload of malformedPayloads) {
      assert.deepEqual(
        parseExistingBaitReportPayload(payload),
        { ok: false },
        `GET payload must fail closed: ${String(payload)}`
      );
    }
  });
});

describe('BaitPriceReportModal POST envelope validation and 403 allowlist (DOS/Rate#5146)', () => {
  it('validates 200 { ok: true, data } for action: report and hydrates validated report rows', async () => {
    const withRow = makeMockResponse({
      ok: true,
      status: 200,
      contentType: 'application/json; charset=utf-8',
      jsonValue: {
        ok: true,
        data: {
          report: VALID_ACTIVE_ROW,
          status: 'active',
          changed: true,
        },
      },
    });
    assert.deepEqual(
      await resolveBaitReportSubmitResponse(withRow.response, 'report'),
      {
        kind: 'success',
        messageKey: 'baitReportSubmittedSuccess',
        report: {
          status: 'active',
          reason: 'quoted_higher_price',
          quoted_price_vnd: 18_500_000,
        },
      }
    );
    assert.equal(withRow.getCancelCalls(), 0);

    // Valid active report row without explicit data.status
    assert.deepEqual(
      mapBaitReportSubmitOutcome(200, true, 'report', {
        ok: true,
        data: { report: VALID_ACTIVE_ROW },
      }),
      {
        kind: 'success',
        messageKey: 'baitReportSubmittedSuccess',
        report: {
          status: 'active',
          reason: 'quoted_higher_price',
          quoted_price_vnd: 18_500_000,
        },
      }
    );

    // Valid data.status === 'active' without data.report row
    assert.deepEqual(
      mapBaitReportSubmitOutcome(200, true, 'report', {
        ok: true,
        data: { status: 'active', report: null },
      }),
      {
        kind: 'success',
        messageKey: 'baitReportSubmittedSuccess',
        report: null,
      }
    );
    assert.deepEqual(
      mapBaitReportSubmitOutcome(200, true, 'report', {
        ok: true,
        data: { status: 'active' },
      }),
      {
        kind: 'success',
        messageKey: 'baitReportSubmittedSuccess',
        report: null,
      }
    );

    // Reject malformed or contradictory 2xx report envelopes
    const malformedReportPayloads: unknown[] = [
      null,
      [],
      'ok',
      {},
      { ok: false, data: { status: 'active', report: VALID_ACTIVE_ROW } },
      { ok: 'true', data: { status: 'active' } },
      { ok: true },
      { ok: true, data: null },
      { ok: true, data: [] },
      { ok: true, data: {} },
      { ok: true, data: { report: null } },
      { ok: true, data: { status: 'retracted', report: null } },
      { ok: true, data: { status: 'retracted', report: VALID_ACTIVE_ROW } },
      { ok: true, data: { status: 'active', report: VALID_RETRACTED_ROW } },
      { ok: true, data: { status: 'active', report: 'not-an-object' } },
      {
        ok: true,
        data: {
          status: 'active',
          report: { status: 'active', reason: 'invalid_reason' },
        },
      },
      Object.create({ ok: true, data: { status: 'active' } }),
      { ok: true, data: Object.create({ status: 'active' }) },
      {
        ok: true,
        data: { status: 'active', report: Object.create(VALID_ACTIVE_ROW) },
      },
    ];

    for (const payload of malformedReportPayloads) {
      assert.deepEqual(
        mapBaitReportSubmitOutcome(200, true, 'report', payload),
        { kind: 'error', messageKey: 'baitReportGenericError' },
        `report payload must fail closed: ${String(payload)}`
      );
    }
  });

  it('validates 200 { ok: true, data } for action: retract strictly', async () => {
    // Valid retract with report: null
    assert.deepEqual(
      mapBaitReportSubmitOutcome(200, true, 'retract', {
        ok: true,
        data: { status: 'retracted', report: null, changed: false },
      }),
      {
        kind: 'success',
        messageKey: 'baitReportRetractedSuccess',
        report: null,
      }
    );

    // Valid retract with omitted report
    assert.deepEqual(
      mapBaitReportSubmitOutcome(200, true, 'retract', {
        ok: true,
        data: { status: 'retracted' },
      }),
      {
        kind: 'success',
        messageKey: 'baitReportRetractedSuccess',
        report: null,
      }
    );

    // Valid retract with retracted report row
    const retractRes = makeMockResponse({
      ok: true,
      status: 200,
      contentType: 'application/json',
      jsonValue: {
        ok: true,
        data: {
          status: 'retracted',
          report: VALID_RETRACTED_ROW,
          changed: true,
        },
      },
    });
    assert.deepEqual(
      await resolveBaitReportSubmitResponse(retractRes.response, 'retract'),
      {
        kind: 'success',
        messageKey: 'baitReportRetractedSuccess',
        report: {
          status: 'retracted',
          reason: 'messaged_out_of_stock',
          quoted_price_vnd: null,
        },
      }
    );

    // Reject malformed or non-retracted 2xx retract envelopes
    const malformedRetractPayloads: unknown[] = [
      null,
      [],
      {},
      { ok: false, data: { status: 'retracted', report: null } },
      { ok: true },
      { ok: true, data: null },
      { ok: true, data: {} },
      { ok: true, data: { report: null } },
      { ok: true, data: { status: 'active', report: null } },
      { ok: true, data: { status: 'retracted', report: VALID_ACTIVE_ROW } },
      {
        ok: true,
        data: {
          status: 'retracted',
          report: { status: 'dismissed', reason: 'messaged_out_of_stock' },
        },
      },
      { ok: true, data: { status: 'retracted', report: 'bad' } },
      { ok: true, data: { report: VALID_RETRACTED_ROW } },
      Object.create({ ok: true, data: { status: 'retracted', report: null } }),
    ];

    for (const payload of malformedRetractPayloads) {
      assert.deepEqual(
        mapBaitReportSubmitOutcome(200, true, 'retract', payload),
        { kind: 'error', messageKey: 'baitReportGenericError' },
        `retract payload must fail closed: ${String(payload)}`
      );
    }
  });

  it('allowlists HTTP 403 codes and falls back to baitReportGenericError for WAF/origin/unknown 403', async () => {
    const dismissed = makeMockResponse({
      ok: false,
      status: 403,
      contentType: 'application/json; charset=utf-8',
      jsonValue: { ok: false, code: 'REPORT_DISMISSED' },
    });
    assert.deepEqual(
      await resolveBaitReportSubmitResponse(dismissed.response, 'report'),
      { kind: 'error', messageKey: 'baitReportDismissedError' }
    );
    assert.equal(dismissed.getJsonCalls(), 1);
    assert.equal(dismissed.getCancelCalls(), 0);

    const expectedEligibilityCodes = [
      'REPORTER_NOT_ELIGIBLE',
      'ACCOUNT_ANONYMOUS',
      'ACCOUNT_UNCONFIRMED',
      'ACCOUNT_TOO_NEW',
      'ACCOUNT_INELIGIBLE',
    ] as const;
    assert.deepEqual(
      [...BAIT_REPORT_ELIGIBILITY_403_CODES].sort(),
      [...expectedEligibilityCodes].sort()
    );

    for (const code of expectedEligibilityCodes) {
      const mock = makeMockResponse({
        ok: false,
        status: 403,
        contentType: 'application/json',
        jsonValue: { ok: false, code },
      });
      assert.deepEqual(
        await resolveBaitReportSubmitResponse(mock.response, 'report'),
        { kind: 'error', messageKey: 'baitReportEligibilityError' },
        `403 ${code} must map to baitReportEligibilityError`
      );
      assert.equal(mock.getJsonCalls(), 1);
      assert.equal(mock.getCancelCalls(), 0);
    }

    for (const code of [
      'ORIGIN_NOT_ALLOWED',
      'CROSS_SITE',
      'UNKNOWN_CODE',
      '',
    ]) {
      const mock = makeMockResponse({
        ok: false,
        status: 403,
        contentType: 'application/json',
        jsonValue: { ok: false, code },
      });
      assert.deepEqual(
        await resolveBaitReportSubmitResponse(mock.response, 'report'),
        { kind: 'error', messageKey: 'baitReportGenericError' },
        `403 ${code || '(empty)'} must map to baitReportGenericError`
      );
    }

    // Prototype-inherited 403 code must fail closed to generic error
    assert.deepEqual(
      mapBaitReportSubmitOutcome(
        403,
        false,
        'report',
        Object.create({ code: 'REPORT_DISMISSED' })
      ),
      { kind: 'error', messageKey: 'baitReportGenericError' }
    );
    assert.deepEqual(
      mapBaitReportSubmitOutcome(
        403,
        false,
        'report',
        Object.create({ code: 'REPORTER_NOT_ELIGIBLE' })
      ),
      { kind: 'error', messageKey: 'baitReportGenericError' }
    );

    // Non-JSON WAF 403 cancels unread body and returns generic error without parsing JSON
    const waf403 = makeMockResponse({
      ok: false,
      status: 403,
      contentType: 'text/html; charset=utf-8',
      jsonValue: { code: 'REPORTER_NOT_ELIGIBLE' },
    });
    assert.deepEqual(
      await resolveBaitReportSubmitResponse(waf403.response, 'report'),
      { kind: 'error', messageKey: 'baitReportGenericError' }
    );
    assert.equal(waf403.getJsonCalls(), 0);
    assert.equal(waf403.getCancelCalls(), 1);
  });

  it('maps 401, 429, 503, 204, non-JSON 200, and malformed JSON while canceling unread bodies', async () => {
    const cases: ReadonlyArray<{
      readonly label: string;
      readonly ok: boolean;
      readonly status: number;
      readonly contentType?: string | null;
      readonly expectedKind: 'auth' | 'error';
      readonly expectedKey:
        | 'baitReportAuthRequired'
        | 'baitReportRateLimitError'
        | 'baitReportGenericError';
    }> = [
      {
        label: '401 unauthenticated',
        ok: false,
        status: 401,
        contentType: 'application/json',
        expectedKind: 'auth',
        expectedKey: 'baitReportAuthRequired',
      },
      {
        label: '429 rate limited',
        ok: false,
        status: 429,
        contentType: 'application/json',
        expectedKind: 'error',
        expectedKey: 'baitReportRateLimitError',
      },
      {
        label: '503 service unavailable',
        ok: false,
        status: 503,
        contentType: 'application/json',
        expectedKind: 'error',
        expectedKey: 'baitReportGenericError',
      },
      {
        label: '500 internal error',
        ok: false,
        status: 500,
        contentType: 'text/html',
        expectedKind: 'error',
        expectedKey: 'baitReportGenericError',
      },
      {
        label: '204 empty',
        ok: true,
        status: 204,
        contentType: 'application/json',
        expectedKind: 'error',
        expectedKey: 'baitReportGenericError',
      },
      {
        label: '205 reset content',
        ok: true,
        status: 205,
        contentType: 'application/json',
        expectedKind: 'error',
        expectedKey: 'baitReportGenericError',
      },
      {
        label: '200 HTML proxy page',
        ok: true,
        status: 200,
        contentType: 'text/html; charset=utf-8',
        expectedKind: 'error',
        expectedKey: 'baitReportGenericError',
      },
      {
        label: '200 missing content-type',
        ok: true,
        status: 200,
        contentType: null,
        expectedKind: 'error',
        expectedKey: 'baitReportGenericError',
      },
    ];

    for (const item of cases) {
      const mock = makeMockResponse({
        ok: item.ok,
        status: item.status,
        contentType: item.contentType,
        jsonValue: { ok: true, data: { status: 'active' } },
      });
      const outcome = await resolveBaitReportSubmitResponse(
        mock.response,
        'report'
      );
      assert.deepEqual(
        outcome,
        { kind: item.expectedKind, messageKey: item.expectedKey },
        item.label
      );
      assert.equal(
        mock.getJsonCalls(),
        0,
        `${item.label}: must not call json()`
      );
      assert.equal(
        mock.getCancelCalls(),
        1,
        `${item.label}: must cancel unread body`
      );
    }

    const malformedJson200 = makeMockResponse({
      ok: true,
      status: 200,
      contentType: 'application/json',
      jsonThrows: true,
    });
    assert.deepEqual(
      await resolveBaitReportSubmitResponse(
        malformedJson200.response,
        'report'
      ),
      { kind: 'error', messageKey: 'baitReportGenericError' }
    );
    assert.equal(malformedJson200.getJsonCalls(), 1);
    assert.equal(malformedJson200.getCancelCalls(), 1);

    // Every feedback key used by the mapper exists in both en and vi locale bundles
    const allKeys = [
      'baitReportSubmittedSuccess',
      'baitReportRetractedSuccess',
      'baitReportAuthRequired',
      'baitReportEligibilityError',
      'baitReportDismissedError',
      'baitReportRateLimitError',
      'baitReportGenericError',
    ] as const;
    for (const key of allKeys) {
      assert.ok(baitReportEn[key], `en locale must define ${key}`);
      assert.ok(baitReportVi[key], `vi locale must define ${key}`);
    }
  });
});

describe('BaitPriceReportModal fetch options, body cancellation, and race isolation (DOS/Rate#5146)', () => {
  it('passes cache: no-store, credentials: include, redirect: error, and AbortSignal on GET and POST', async () => {
    const getController = new AbortController();
    let seenGetUrl = '';
    let seenGetInit: RequestInit | undefined;
    const getRes = await executeBaitReportPrefetch({
      merchantId: '22222222-2222-4222-8222-222222222222',
      productId: '33333333-3333-4333-8333-333333333333',
      signal: getController.signal,
      fetchImpl: (async (input, init) => {
        seenGetUrl = String(input);
        seenGetInit = init;
        return new Response(
          JSON.stringify({ ok: true, data: { report: VALID_ACTIVE_ROW } }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }) as typeof fetch,
    });
    assert.equal(
      seenGetUrl,
      '/api/v1/rate/merchants/22222222-2222-4222-8222-222222222222/bait-report?productId=33333333-3333-4333-8333-333333333333'
    );
    assert.equal(seenGetInit?.method, 'GET');
    assert.equal(seenGetInit?.cache, 'no-store');
    assert.equal(seenGetInit?.credentials, 'include');
    assert.equal(seenGetInit?.redirect, 'error');
    assert.equal(seenGetInit?.signal, getController.signal);
    assert.deepEqual(getRes, {
      ok: true,
      report: {
        status: 'active',
        reason: 'quoted_higher_price',
        quoted_price_vnd: 18_500_000,
      },
    });

    const postController = new AbortController();
    let seenPostUrl = '';
    let seenPostInit: RequestInit | undefined;
    const postRes = await executeBaitReportSubmit({
      merchantId: '22222222-2222-4222-8222-222222222222',
      action: 'report',
      body: {
        action: 'report',
        productId: '33333333-3333-4333-8333-333333333333',
        reason: 'quoted_higher_price',
        quotedPriceVnd: 18_500_000,
      },
      signal: postController.signal,
      fetchImpl: (async (input, init) => {
        seenPostUrl = String(input);
        seenPostInit = init;
        return new Response(
          JSON.stringify({
            ok: true,
            data: { status: 'active', report: VALID_ACTIVE_ROW, changed: true },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }) as typeof fetch,
    });
    assert.equal(
      seenPostUrl,
      '/api/v1/rate/merchants/22222222-2222-4222-8222-222222222222/bait-report'
    );
    assert.equal(seenPostInit?.method, 'POST');
    assert.equal(seenPostInit?.cache, 'no-store');
    assert.equal(seenPostInit?.credentials, 'include');
    assert.equal(seenPostInit?.redirect, 'error');
    assert.equal(seenPostInit?.signal, postController.signal);
    assert.deepEqual(postRes, {
      kind: 'success',
      messageKey: 'baitReportSubmittedSuccess',
      report: {
        status: 'active',
        reason: 'quoted_higher_price',
        quoted_price_vnd: 18_500_000,
      },
    });
  });

  it('cancels unread bodies and drops results when aborted or superseded by a newer generation', async () => {
    // 1. Pre-aborted signal skips fetch completely
    let fetchCalled = false;
    const preAborted = new AbortController();
    preAborted.abort();
    assert.equal(
      await executeBaitReportPrefetch({
        merchantId: 'shop-1',
        signal: preAborted.signal,
        fetchImpl: (async () => {
          fetchCalled = true;
          return new Response(null, { status: 200 });
        }) as typeof fetch,
      }),
      null
    );
    assert.equal(
      await executeBaitReportSubmit({
        merchantId: 'shop-1',
        action: 'report',
        body: { action: 'report' },
        signal: preAborted.signal,
        fetchImpl: (async () => {
          fetchCalled = true;
          return new Response(null, { status: 200 });
        }) as typeof fetch,
      }),
      null
    );
    assert.equal(fetchCalled, false);

    // 2. Late GET superseded by target/request generation cancels unread body without parsing JSON
    let activeGen = 1;
    const staleGetMock = makeMockResponse({
      ok: true,
      status: 200,
      contentType: 'application/json',
      jsonValue: { ok: true, data: { report: VALID_ACTIVE_ROW } },
    });
    const staleGetResult = await executeBaitReportPrefetch({
      merchantId: 'shop-old',
      isStale: () => activeGen !== 1,
      fetchImpl: (async () => {
        activeGen = 2;
        return staleGetMock.response as unknown as Response;
      }) as typeof fetch,
    });
    assert.equal(staleGetResult, null);
    assert.equal(staleGetMock.getJsonCalls(), 0);
    assert.equal(staleGetMock.getCancelCalls(), 1);

    // 3. Late POST aborted after fetch resolves cancels unread body without parsing JSON
    const postAbort = new AbortController();
    const abortedPostMock = makeMockResponse({
      ok: true,
      status: 200,
      contentType: 'application/json',
      jsonValue: {
        ok: true,
        data: { status: 'active', report: VALID_ACTIVE_ROW },
      },
    });
    const abortedPostResult = await executeBaitReportSubmit({
      merchantId: 'shop-1',
      action: 'report',
      body: { action: 'report' },
      signal: postAbort.signal,
      fetchImpl: (async () => {
        postAbort.abort();
        return abortedPostMock.response as unknown as Response;
      }) as typeof fetch,
    });
    assert.equal(abortedPostResult, null);
    assert.equal(abortedPostMock.getJsonCalls(), 0);
    assert.equal(abortedPostMock.getCancelCalls(), 1);

    // 4. Stale transition mid-json() drops outcome silently
    let postGen = 1;
    const midJsonMock = makeMockResponse({
      ok: true,
      status: 200,
      contentType: 'application/json',
      onJson: async () => {
        postGen = 2;
        return {
          ok: true,
          data: { status: 'active', report: VALID_ACTIVE_ROW },
        };
      },
    });
    const midJsonResult = await executeBaitReportSubmit({
      merchantId: 'shop-1',
      action: 'report',
      body: { action: 'report' },
      isStale: () => postGen !== 1,
      fetchImpl: (async () =>
        midJsonMock.response as unknown as Response) as typeof fetch,
    });
    assert.equal(midJsonResult, null);
    assert.equal(midJsonMock.getJsonCalls(), 1);

    // 5. Aborted fetch rejection returns null; active network rejection returns baitReportGenericError
    const unmountAbort = new AbortController();
    const abortedThrow = await executeBaitReportSubmit({
      merchantId: 'shop-1',
      action: 'report',
      body: { action: 'report' },
      signal: unmountAbort.signal,
      fetchImpl: (async () => {
        unmountAbort.abort();
        throw new DOMException('Aborted', 'AbortError');
      }) as typeof fetch,
    });
    assert.equal(abortedThrow, null);

    const networkThrow = await executeBaitReportSubmit({
      merchantId: 'shop-1',
      action: 'report',
      body: { action: 'report' },
      fetchImpl: (async () => {
        throw new TypeError('Failed to fetch');
      }) as typeof fetch,
    });
    assert.deepEqual(networkThrow, {
      kind: 'error',
      messageKey: 'baitReportGenericError',
    });
  });

  it('wires AbortController refs, submittingRef guard, target resets, SSR rendering, and zero dashes', () => {
    const source = readFileSync(modalPath, 'utf8');
    const testSource = readFileSync(fileURLToPath(import.meta.url), 'utf8');

    assert.ok(
      source.includes("from '@/lib/fetch-response'"),
      'BaitPriceReportModal.tsx must import cancelUnreadResponseBody from @/lib/fetch-response'
    );
    for (const token of [
      'cancelUnreadResponseBody',
      'prefetchAbortRef',
      'submitAbortRef',
      'mountedRef',
      'submittingRef',
      'targetSeqRef',
      'requestSeqRef',
      "cache: 'no-store'",
      "credentials: 'include'",
      "redirect: 'error'",
      "setReason('messaged_out_of_stock')",
      "setQuotedPriceInput('')",
      "setNote('')",
    ]) {
      assert.ok(
        source.includes(token),
        `BaitPriceReportModal.tsx must include ${token}`
      );
    }

    for (const [label, content] of [
      ['BaitPriceReportModal.tsx', source],
      ['bait-price-report-modal-wave131.test.ts', testSource],
    ] as const) {
      assert.equal(
        /[\u2013\u2014]|&[mn]dash;/i.test(content),
        false,
        `${label} must contain zero em-dashes, en-dashes, or HTML dash entities`
      );
    }

    const html = renderToStaticMarkup(
      React.createElement(BaitPriceReportDialog, {
        merchantId: '22222222-2222-4222-8222-222222222222',
        merchantName: 'Alpha Mobile',
        messages: baitReportEn,
        onClose: () => {},
      })
    );
    assert.match(html, /data-testid="bait-report-modal"/);
    assert.match(html, /data-testid="bait-report-submit-btn"/);
  });
});
