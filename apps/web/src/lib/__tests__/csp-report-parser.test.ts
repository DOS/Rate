import assert from 'node:assert/strict';
import { POST } from '../../app/api/csp-report/route';
import {
  MAX_CSP_BATCH_ENTRIES,
  parseCspViolations,
  parsePositiveSafeLine,
  sanitizeCspShortUrl,
} from '../csp-report-parser';

function captureConsoleError(fn: () => Promise<void>): Promise<string[]> {
  const lines: string[] = [];
  const origError = console.error;
  console.error = (...args: unknown[]) => {
    lines.push(args.map((a) => String(a)).join(' '));
  };
  return fn()
    .finally(() => {
      console.error = origError;
    })
    .then(() => lines);
}

async function main() {
  console.warn('Running CSP report parser tests (#2713)...');

  // 1. sanitizeCspShortUrl: HTTP/HTTPS origin + pathname, query/hash stripped, bounded to 200 chars.
  assert.equal(
    sanitizeCspShortUrl(
      'https://rate.vn/smartphones/iphone-16?utm_source=test#top'
    ),
    'https://rate.vn/smartphones/iphone-16'
  );
  assert.equal(
    sanitizeCspShortUrl('http://localhost:3000/en/search?q=laptop'),
    'http://localhost:3000/en/search'
  );

  const longPath = `https://example.com/${'a'.repeat(250)}`;
  const truncatedHttp = sanitizeCspShortUrl(longPath);
  assert.ok(truncatedHttp !== undefined);
  assert.equal(truncatedHttp.length, 200);
  assert.equal(truncatedHttp, longPath.slice(0, 200));

  // Non-HTTP(S) schemes and keywords must not produce "null..." from URL.origin.
  assert.equal(
    sanitizeCspShortUrl('javascript:alert(1)'),
    'javascript:alert(1)'
  );
  assert.equal(
    sanitizeCspShortUrl('data:text/html,<script>alert(1)</script>'),
    'data:text/html,<script>alert(1)</script>'.slice(0, 40)
  );
  assert.equal(
    sanitizeCspShortUrl('blob:https://rate.vn/12345678-1234-1234-1234'),
    'blob:https://rate.vn/12345678-1234-1234-'.slice(0, 40)
  );
  assert.equal(sanitizeCspShortUrl('eval'), 'eval');
  assert.equal(sanitizeCspShortUrl('inline'), 'inline');

  // Control chars (CR/LF/NUL/tabs) stripped and whitespace collapsed.
  assert.equal(
    sanitizeCspShortUrl('eval\r\n\tscript\u0000foo'),
    'eval script foo'
  );
  assert.equal(
    sanitizeCspShortUrl('https://rate.vn/a\r\n/b'),
    'https://rate.vn/a%20/b'
  );
  assert.equal(sanitizeCspShortUrl('   \r\n\t  '), undefined);
  assert.equal(sanitizeCspShortUrl(''), undefined);
  assert.equal(sanitizeCspShortUrl(null), undefined);
  assert.equal(sanitizeCspShortUrl(123), undefined);
  assert.equal(sanitizeCspShortUrl({}), undefined);

  // 2. parsePositiveSafeLine: strict positive safe integers <= 10_000_000.
  assert.equal(parsePositiveSafeLine(42), 42);
  assert.equal(parsePositiveSafeLine('42'), 42);
  assert.equal(parsePositiveSafeLine(1), 1);
  assert.equal(parsePositiveSafeLine(10_000_000), 10_000_000);
  assert.equal(parsePositiveSafeLine('10000000'), 10_000_000);

  assert.equal(parsePositiveSafeLine(0), undefined);
  assert.equal(parsePositiveSafeLine('0'), undefined);
  assert.equal(parsePositiveSafeLine(-1), undefined);
  assert.equal(parsePositiveSafeLine('-1'), undefined);
  assert.equal(parsePositiveSafeLine(1.5), undefined);
  assert.equal(parsePositiveSafeLine('1.5'), undefined);
  assert.equal(parsePositiveSafeLine(Number.NaN), undefined);
  assert.equal(parsePositiveSafeLine(Number.POSITIVE_INFINITY), undefined);
  assert.equal(parsePositiveSafeLine(Number.NEGATIVE_INFINITY), undefined);
  assert.equal(parsePositiveSafeLine(10_000_001), undefined);
  assert.equal(parsePositiveSafeLine('10000001'), undefined);
  assert.equal(parsePositiveSafeLine('99999999999999999999'), undefined);
  assert.equal(parsePositiveSafeLine('12abc'), undefined);
  assert.equal(parsePositiveSafeLine(' 42 '), undefined);
  assert.equal(parsePositiveSafeLine({}), undefined);
  assert.equal(parsePositiveSafeLine(null), undefined);
  assert.equal(parsePositiveSafeLine(true), undefined);

  // 3. parseCspViolations: Reporting API batched array & MAX_CSP_BATCH_ENTRIES cap.
  assert.equal(MAX_CSP_BATCH_ENTRIES, 20);
  const batch = Array.from({ length: 25 }, (_, index) => ({
    type: 'csp-violation',
    body: {
      effectiveDirective: 'script-src-elem',
      documentURL: `https://rate.vn/p/${index}?token=secret`,
      blockedURL: 'https://evil.example/a.js?k=1',
      sourceFile: 'https://rate.vn/app.js?v=2',
      lineNumber: index + 1,
    },
  }));
  // Inject invalid entries in the first 20 to verify skipping without crashing.
  const mixedBatch: unknown[] = [
    null,
    'invalid',
    [],
    { type: 'deprecation', body: { effectiveDirective: 'script-src' } },
    { type: 'csp-violation', body: null },
    { type: 'csp-violation', body: [] },
    ...batch,
  ];
  const parsedBatch = parseCspViolations(mixedBatch);
  // First 20 entries of mixedBatch = 6 invalid + 14 valid entries.
  assert.equal(parsedBatch.length, 14);
  assert.deepEqual(parsedBatch[0], {
    directive: 'script-src-elem',
    page: 'https://rate.vn/p/0',
    blocked: 'https://evil.example/a.js',
    source: 'https://rate.vn/app.js',
    line: 1,
  });

  // Strict directive type check: non-string effectiveDirective falls back to violatedDirective.
  const fallbackDirective = parseCspViolations([
    {
      type: 'csp-violation',
      body: {
        effectiveDirective: { toString: () => 'script-src' },
        violatedDirective: 'img-src',
        documentURL: 'https://rate.vn/home',
        blockedURL: 'javascript:alert(1)',
        lineNumber: '17',
      },
    },
    {
      type: 'csp-violation',
      body: {
        effectiveDirective: 123,
        violatedDirective: null,
        documentURL: 'https://rate.vn/home',
      },
    },
  ]);
  assert.equal(fallbackDirective.length, 2);
  assert.equal(fallbackDirective[0]!.directive, 'img-src');
  assert.equal(fallbackDirective[0]!.blocked, 'javascript:alert(1)');
  assert.equal(fallbackDirective[0]!.line, 17);
  assert.equal(fallbackDirective[1]!.directive, '');

  // 4. parseCspViolations: Legacy csp-report envelope.
  const legacyParsed = parseCspViolations({
    'csp-report': {
      'effective-directive': 'style-src-attr',
      'document-uri': 'https://rate.vn/en/reviews?page=2',
      'blocked-uri': 'inline',
      'source-file': 'https://rate.vn/chunks/main.js?h=abc',
      'line-number': 99,
    },
  });
  assert.deepEqual(legacyParsed, [
    {
      directive: 'style-src-attr',
      page: 'https://rate.vn/en/reviews',
      blocked: 'inline',
      source: 'https://rate.vn/chunks/main.js',
      line: 99,
    },
  ]);

  // Reject non-object/non-array top-level values and array csp-report.
  assert.deepEqual(parseCspViolations(null), []);
  assert.deepEqual(parseCspViolations('string'), []);
  assert.deepEqual(parseCspViolations(42), []);
  assert.deepEqual(parseCspViolations({ 'csp-report': [] }), []);
  assert.deepEqual(parseCspViolations({ 'csp-report': 'bad' }), []);

  // 5. Inherited prototype keys must be ignored by own-property guards.
  const inheritedReportingEntry = Object.create({
    type: 'csp-violation',
    body: {
      effectiveDirective: 'script-src',
      documentURL: 'https://rate.vn/inherited',
    },
  }) as Record<string, unknown>;
  assert.deepEqual(parseCspViolations([inheritedReportingEntry]), []);

  const inheritedReportingBody = Object.create({
    effectiveDirective: 'script-src',
    violatedDirective: 'script-src',
    documentURL: 'https://rate.vn/inherited',
    blockedURL: 'https://evil.example/x.js',
    sourceFile: 'https://rate.vn/s.js',
    lineNumber: 12,
  }) as Record<string, unknown>;
  const withInheritedBody = parseCspViolations([
    { type: 'csp-violation', body: inheritedReportingBody },
  ]);
  assert.deepEqual(withInheritedBody, [
    {
      directive: '',
      page: undefined,
      blocked: undefined,
      source: undefined,
      line: undefined,
    },
  ]);

  const inheritedLegacyEnvelope = Object.create({
    'csp-report': {
      'effective-directive': 'script-src',
      'document-uri': 'https://rate.vn/inherited',
    },
  }) as Record<string, unknown>;
  assert.deepEqual(parseCspViolations(inheritedLegacyEnvelope), []);

  const inheritedLegacyReport = Object.create({
    'effective-directive': 'script-src',
    'violated-directive': 'script-src',
    'document-uri': 'https://rate.vn/inherited',
    'blocked-uri': 'eval',
    'source-file': 'https://rate.vn/a.js',
    'line-number': 5,
  }) as Record<string, unknown>;
  assert.deepEqual(
    parseCspViolations({ 'csp-report': inheritedLegacyReport }),
    [
      {
        directive: '',
        page: undefined,
        blocked: undefined,
        source: undefined,
        line: undefined,
      },
    ]
  );

  // 6. POST route handler behavior: always 204 + Cache-Control: no-store.
  const validBody = JSON.stringify({
    'csp-report': {
      'effective-directive': 'script-src',
      'document-uri': 'https://rate.vn/test-parser-2713?token=123',
      'blocked-uri': 'javascript:alert(1)',
      'source-file': 'https://rate.vn/bundle.js?v=1',
      'line-number': '25',
    },
  });
  const validLogs = await captureConsoleError(async () => {
    const res = await POST(
      new Request('https://rate.vn/api/csp-report', {
        method: 'POST',
        headers: { 'content-type': 'application/csp-report' },
        body: validBody,
      })
    );
    assert.equal(res.status, 204);
    assert.equal(res.headers.get('cache-control'), 'no-store');
  });
  assert.equal(validLogs.length, 1);
  const parsedLog = JSON.parse(validLogs[0]!) as Record<string, unknown>;
  assert.equal(parsedLog.msg, 'csp violation');
  assert.equal(parsedLog.directive, 'script-src');
  assert.equal(parsedLog.page, 'https://rate.vn/test-parser-2713');
  assert.equal(parsedLog.blocked, 'javascript:alert(1)');
  assert.equal(parsedLog.source, 'https://rate.vn/bundle.js');
  assert.equal(parsedLog.line, 25);

  // Malformed JSON -> 204, no-store, no log.
  const malformedLogs = await captureConsoleError(async () => {
    const res = await POST(
      new Request('https://rate.vn/api/csp-report', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{not-valid-json',
      })
    );
    assert.equal(res.status, 204);
    assert.equal(res.headers.get('cache-control'), 'no-store');
  });
  assert.equal(malformedLogs.length, 0);

  // Wrong Content-Type -> 204, no-store, no log.
  const wrongTypeLogs = await captureConsoleError(async () => {
    const res = await POST(
      new Request('https://rate.vn/api/csp-report', {
        method: 'POST',
        headers: { 'content-type': 'text/plain' },
        body: validBody,
      })
    );
    assert.equal(res.status, 204);
    assert.equal(res.headers.get('cache-control'), 'no-store');
  });
  assert.equal(wrongTypeLogs.length, 0);

  // Oversized declared content-length -> 204, no-store, no log.
  const oversizedLogs = await captureConsoleError(async () => {
    const res = await POST(
      new Request('https://rate.vn/api/csp-report', {
        method: 'POST',
        headers: {
          'content-type': 'application/csp-report',
          'content-length': String(16 * 1024 + 1),
        },
        body: validBody,
      })
    );
    assert.equal(res.status, 204);
    assert.equal(res.headers.get('cache-control'), 'no-store');
  });
  assert.equal(oversizedLogs.length, 0);

  console.warn('  OK CSP report parser & route tests (#2713)');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
