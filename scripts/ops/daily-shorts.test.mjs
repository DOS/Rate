import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createServer } from 'node:http';
import {
  linkSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  buildShortsRequestUrl,
  formatDailyShortsMarkdown,
  parseCliArgs,
  resolveSafeOutputPath,
  runDailyShorts,
  validateDailyShortsPack,
} from './daily-shorts.mjs';

const SCRIPT_PATH = fileURLToPath(new URL('./daily-shorts.mjs', import.meta.url));

function makeValidPack(overrides = {}) {
  return {
    schemaVersion: '1.0',
    format: 'shorts',
    locale: 'vi',
    generatedAt: '2026-12-30T08:00:00.000Z',
    ratingScale: '5-star',
    comparisonScope: 'current_market_offers',
    canonicalUrl: 'https://rate.vn/deals',
    scripts: [
      {
        id: 'short:real_deal:prod-1',
        verdictType: 'real_deal',
        durationSec: 35,
        title: 'Deal giam that: Tai nghe Test Pro',
        hook: 'Tai nghe Test Pro dang thap hon 18% so voi trung vi hien tai.',
        beats: [
          {
            timeRange: '0-5s',
            text: 'Tai nghe Test Pro dang thap hon 18% so voi trung vi hien tai.',
          },
          {
            timeRange: '5-15s',
            text: '1.290.000 d tai Official Mall (shopee) so voi trung vi 1.580.000 d.',
          },
          {
            timeRange: '15-26s',
            text: 'Doi chieu tu 12 tin ban hien tai. Danh gia nguoi mua: ★ 4.6.',
          },
          {
            timeRange: '26-35s',
            text: 'Mo Tai nghe Test Pro tren Rate de so sanh gia ban moi nhat.',
          },
        ],
        cta: 'Mo Tai nghe Test Pro tren Rate de so sanh gia ban moi nhat.',
        hashtags: ['#Rate', '#DealThat', '#CheckGia'],
        productSlug: 'tai-nghe-test-pro',
        canonicalUrl: 'https://rate.vn/earbuds/tai-nghe-test-pro',
        observedAt: '2026-12-30T07:55:00.000Z',
      },
    ],
    ...overrides,
  };
}

function makeJsonResponse(body, init = {}) {
  const text = typeof body === 'string' ? body : JSON.stringify(body);
  return new Response(text, {
    status: init.status ?? 200,
    headers: {
      'content-type': init.contentType ?? 'application/json; charset=utf-8',
      ...(init.headers ?? {}),
    },
  });
}

test('buildShortsRequestUrl constructs canonical URLs and omits limit by default', () => {
  assert.equal(
    buildShortsRequestUrl({ baseUrl: 'https://rate.vn', locale: 'vi' }),
    'https://rate.vn/api/v1/rate/ai-digest?format=shorts&locale=vi'
  );
  assert.equal(
    buildShortsRequestUrl({
      baseUrl: 'https://rate.vn/',
      locale: 'en',
      category: 'earbuds',
      limit: 3,
    }),
    'https://rate.vn/api/v1/rate/ai-digest?format=shorts&locale=en&category=earbuds&limit=3'
  );
  assert.equal(
    buildShortsRequestUrl({
      baseUrl: 'http://localhost:3000',
      locale: 'en',
    }),
    'http://localhost:3000/api/v1/rate/ai-digest?format=shorts&locale=en'
  );

  assert.throws(() => buildShortsRequestUrl({ baseUrl: 'http://rate.vn' }));
  assert.throws(() =>
    buildShortsRequestUrl({ baseUrl: 'https://rate.vn/extra' })
  );
  assert.throws(() => buildShortsRequestUrl({ locale: 'fr' }));
  assert.throws(() => buildShortsRequestUrl({ category: 'bad_slug!' }));
  assert.throws(() => buildShortsRequestUrl({ category: '../admin' }));
  assert.throws(() => buildShortsRequestUrl({ limit: 0 }));
  assert.throws(() => buildShortsRequestUrl({ limit: 21 }));
});

test('validateDailyShortsPack accepts valid vi and en packs and empty scripts array', () => {
  const viRes = validateDailyShortsPack(makeValidPack());
  assert.equal(viRes.ok, true);
  assert.equal(viRes.pack.scripts.length, 1);
  assert.equal(viRes.pack.ratingScale, '5-star');

  const enRes = validateDailyShortsPack(
    makeValidPack({
      locale: 'en',
      scripts: [
        {
          id: 'short:fake_sale_alert:prod-2',
          verdictType: 'fake_sale_alert',
          durationSec: 38,
          title: 'Fake sale alert: Widget X',
          hook: 'Stop before buying Widget X at a claimed 50% off.',
          beats: [
            {
              timeRange: '0-5s',
              text: 'Stop before buying Widget X at a claimed 50% off.',
            },
            {
              timeRange: '5-38s',
              text: 'Expert rating: ★ 3.8. Check real market prices on Rate.',
            },
          ],
          cta: 'Check real market prices for Widget X on Rate.',
          hashtags: ['#Rate', '#FakeSaleAlert'],
          productSlug: 'widget-x',
          canonicalUrl: 'https://rate.vn/smartphones/widget-x',
          observedAt: null,
        },
      ],
    })
  );
  assert.equal(enRes.ok, true);
  assert.equal(enRes.pack.locale, 'en');

  const emptyRes = validateDailyShortsPack(makeValidPack({ scripts: [] }));
  assert.equal(emptyRes.ok, true);
  assert.deepEqual(emptyRes.pack.scripts, []);
});

test('validateDailyShortsPack rejects /10, thang 10, en/em-dashes, invalid bounds, unsafe URLs, and prototype keys', () => {
  assert.equal(validateDailyShortsPack(null).ok, false);
  assert.equal(validateDailyShortsPack([]).ok, false);
  assert.equal(validateDailyShortsPack(makeValidPack({ format: 'json' })).ok, false);
  assert.equal(
    validateDailyShortsPack(makeValidPack({ ratingScale: '10-point' })).ok,
    false
  );
  assert.equal(validateDailyShortsPack(makeValidPack({ locale: 'cs' })).ok, false);
  assert.equal(
    validateDailyShortsPack(makeValidPack({ scripts: 'not-an-array' })).ok,
    false
  );

  // /10 and thang 10 rejected across prose fields
  const withSlash10 = makeValidPack();
  withSlash10.scripts[0].hook = 'Rated 8.4/10 by lab reviewers.';
  assert.equal(validateDailyShortsPack(withSlash10).ok, false);

  const withSpaced10 = makeValidPack();
  withSpaced10.scripts[0].beats[0].text = 'Score is 7 / 10 overall.';
  assert.equal(validateDailyShortsPack(withSpaced10).ok, false);

  const withThang10 = makeValidPack();
  withThang10.scripts[0].cta = 'Xem diem tren thang 10 ngay.';
  assert.equal(validateDailyShortsPack(withThang10).ok, false);

  const withThangDiem10 = makeValidPack();
  withThangDiem10.scripts[0].hook = 'Cham diem tren thang điểm 10.';
  assert.equal(validateDailyShortsPack(withThangDiem10).ok, false);

  const withThangDiem10Ascii = makeValidPack();
  withThangDiem10Ascii.scripts[0].hook = 'Cham diem tren thang diem 10.';
  assert.equal(validateDailyShortsPack(withThangDiem10Ascii).ok, false);

  const withLabeledHyphen10 = makeValidPack();
  withLabeledHyphen10.scripts[0].beats[0].text = 'Review rating-8/10 today.';
  assert.equal(validateDailyShortsPack(withLabeledHyphen10).ok, false);

  // Model numbers containing /10 must be accepted, while appended scores fail
  const modelNumberPack = makeValidPack();
  modelNumberPack.scripts[0].title = 'Deal giam that: Philips AC0650/10';
  modelNumberPack.scripts[0].hook = 'Philips AC0650/10 dang giam gia manh.';
  modelNumberPack.scripts[0].beats[0].text = 'Check gia Philips AC0650/10 hom nay.';
  modelNumberPack.scripts[0].cta = 'Xem Philips AC0650/10 tren Rate.';
  assert.equal(validateDailyShortsPack(modelNumberPack).ok, true);

  const modelNumberWithScore = makeValidPack();
  modelNumberWithScore.scripts[0].title = 'Philips AC0650/10 9/10';
  const modelNumberWithScoreRes = validateDailyShortsPack(modelNumberWithScore);
  assert.equal(modelNumberWithScoreRes.ok, false);
  assert.match(modelNumberWithScoreRes.errors.join('; '), /\/10/);

  // Dates like 20/100 are not /10 ratings
  const withSlash100 = makeValidPack();
  withSlash100.scripts[0].beats[1].text = 'Only 20/100 units left at this price.';
  assert.equal(validateDailyShortsPack(withSlash100).ok, true);

  // Em-dash and en-dash rejected across prose and rendered metadata fields
  const withEmDash = makeValidPack();
  withEmDash.scripts[0].title = 'Great deal \u2014 buy now';
  assert.equal(validateDailyShortsPack(withEmDash).ok, false);

  const withEnDash = makeValidPack();
  withEnDash.scripts[0].beats[0].text = 'Save 10\u201320% today';
  assert.equal(validateDailyShortsPack(withEnDash).ok, false);

  const withDashTimeRange = makeValidPack();
  withDashTimeRange.scripts[0].beats[0].timeRange = '0\u20135s';
  assert.equal(validateDailyShortsPack(withDashTimeRange).ok, false);

  const withDashHashtag = makeValidPack();
  withDashHashtag.scripts[0].hashtags = ['#Rate\u2014Deals'];
  assert.equal(validateDailyShortsPack(withDashHashtag).ok, false);

  const withDashId = makeValidPack();
  withDashId.scripts[0].id = 'short\u20131';
  assert.equal(validateDailyShortsPack(withDashId).ok, false);

  const withDashSlug = makeValidPack();
  withDashSlug.scripts[0].productSlug = 'prod\u20141';
  assert.equal(validateDailyShortsPack(withDashSlug).ok, false);

  // Duration bounds and verdictType
  const badDurationLow = makeValidPack();
  badDurationLow.scripts[0].durationSec = 29;
  assert.equal(validateDailyShortsPack(badDurationLow).ok, false);

  const badDurationHigh = makeValidPack();
  badDurationHigh.scripts[0].durationSec = 46;
  assert.equal(validateDailyShortsPack(badDurationHigh).ok, false);

  const badDurationFloat = makeValidPack();
  badDurationFloat.scripts[0].durationSec = 35.5;
  assert.equal(validateDailyShortsPack(badDurationFloat).ok, false);

  const badVerdict = makeValidPack();
  badVerdict.scripts[0].verdictType = 'unknown_verdict';
  assert.equal(validateDailyShortsPack(badVerdict).ok, false);

  const badUrl = makeValidPack();
  badUrl.scripts[0].canonicalUrl = 'https://evil.example/earbuds/test';
  assert.equal(validateDailyShortsPack(badUrl).ok, false);

  const emptyBeats = makeValidPack();
  emptyBeats.scripts[0].beats = [];
  assert.equal(validateDailyShortsPack(emptyBeats).ok, false);

  // Prototype-pollution keys rejected recursively
  const protoTop = JSON.parse(
    JSON.stringify(makeValidPack()).replace(
      '{',
      '{"__proto__":{"polluted":true},'
    )
  );
  assert.equal(validateDailyShortsPack(protoTop).ok, false);

  const protoScript = makeValidPack();
  Object.defineProperty(protoScript.scripts[0], 'constructor', {
    value: { polluted: true },
    enumerable: true,
  });
  assert.equal(validateDailyShortsPack(protoScript).ok, false);

  const protoBeat = makeValidPack();
  Object.defineProperty(protoBeat.scripts[0].beats[0], 'prototype', {
    value: { polluted: true },
    enumerable: true,
  });
  assert.equal(validateDailyShortsPack(protoBeat).ok, false);
});

test('formatDailyShortsMarkdown renders deterministic ASCII-hyphen Markdown for vi, en, and empty packs', () => {
  const md = formatDailyShortsMarkdown(makeValidPack());
  assert.ok(md.includes('# Rate Daily Shorts (VI)'));
  assert.ok(md.includes('## 1. Deal giam that: Tai nghe Test Pro'));
  assert.ok(md.includes('- Verdict: real_deal'));
  assert.ok(md.includes('- Duration: 35s'));
  assert.ok(md.includes('**Hook:**'));
  assert.ok(md.includes('- [0-5s]'));
  assert.ok(md.includes('**CTA:**'));
  assert.ok(md.includes('**Hashtags:** #Rate #DealThat #CheckGia'));
  assert.ok(!/[\u2013\u2014]/.test(md));
  assert.ok(!/\/\s?10(?![\d])/.test(md));

  const emptyEn = formatDailyShortsMarkdown(
    makeValidPack({ locale: 'en', scripts: [] })
  );
  assert.ok(emptyEn.includes('# Rate Daily Shorts (EN)'));
  assert.ok(emptyEn.includes('No daily short scripts available'));

  // Untrusted Markdown/HTML syntax is escaped while leading hashtag '#' stays intact
  const injectedPack = makeValidPack();
  injectedPack.scripts[0].title = 'Deal [click](https://evil.example) <script>';
  injectedPack.scripts[0].hook = 'Watch *this* | now';
  injectedPack.scripts[0].hashtags = ['#Rate', '#Deal[bad](https://evil.example)'];
  const escapedMd = formatDailyShortsMarkdown(injectedPack);
  assert.ok(escapedMd.includes('\\[click\\]\\(https://evil.example\\) \\<script\\>'));
  assert.ok(escapedMd.includes('\\*this\\* \\| now'));
  assert.ok(escapedMd.includes('#Rate #Deal\\[bad\\]\\(https://evil.example\\)'));
});

test('runDailyShorts supports --dry-run without fetching or writing files', async () => {
  let fetched = false;
  const result = await runDailyShorts(
    {
      baseUrl: 'https://rate.vn',
      locale: 'en',
      limit: 3,
      outFormat: 'json',
      timeoutS: 20,
      dryRun: true,
    },
    {
      fetchImpl: async () => {
        fetched = true;
        throw new Error('should not be called');
      },
    }
  );
  assert.equal(fetched, false);
  assert.equal(result.exitCode, 0);
  assert.equal(result.dryRun, true);
  assert.equal(
    result.url,
    'https://rate.vn/api/v1/rate/ai-digest?format=shorts&locale=en&limit=3'
  );
  const parsed = JSON.parse(result.output);
  assert.equal(parsed.dryRun, true);
  assert.equal(parsed.outFormat, 'json');
  assert.equal(parsed.limit, 3);
  assert.equal(parsed.minScripts, 0);
});

test('runDailyShorts sends safe GET with manual redirect and omitted credentials', async () => {
  const calls = [];
  const res = await runDailyShorts(
    {
      baseUrl: 'https://rate.vn',
      locale: 'vi',
      outFormat: 'md',
      timeoutS: 15,
    },
    {
      fetchImpl: async (url, init) => {
        calls.push({ url, init });
        return makeJsonResponse(makeValidPack());
      },
    }
  );
  assert.equal(res.exitCode, 0);
  assert.equal(calls.length, 1);
  assert.equal(
    calls[0].url,
    'https://rate.vn/api/v1/rate/ai-digest?format=shorts&locale=vi'
  );
  assert.equal(calls[0].init.method, 'GET');
  assert.equal(calls[0].init.redirect, 'manual');
  assert.equal(calls[0].init.credentials, 'omit');
  assert.ok(res.output.includes('# Rate Daily Shorts (VI)'));
});

test('runDailyShorts rejects HTTP 500, redirects, non-JSON, invalid JSON, and invalid packs', async () => {
  const baseOpts = {
    baseUrl: 'https://rate.vn',
    locale: 'vi',
    outFormat: 'json',
    timeoutS: 10,
  };

  const http500 = await runDailyShorts(baseOpts, {
    fetchImpl: async () => makeJsonResponse({ error: 'boom' }, { status: 500 }),
  });
  assert.equal(http500.exitCode, 1);
  assert.match(http500.error, /500/);

  const redirect = await runDailyShorts(baseOpts, {
    fetchImpl: async () =>
      new Response('', {
        status: 302,
        headers: { location: 'https://evil.example/' },
      }),
  });
  assert.equal(redirect.exitCode, 1);
  assert.match(redirect.error, /redirect/i);

  const nonJson = await runDailyShorts(baseOpts, {
    fetchImpl: async () =>
      new Response('<html>oops</html>', {
        status: 200,
        headers: { 'content-type': 'text/html' },
      }),
  });
  assert.equal(nonJson.exitCode, 1);
  assert.match(nonJson.error, /content-type/i);

  const badJson = await runDailyShorts(baseOpts, {
    fetchImpl: async () => makeJsonResponse('{not valid json'),
  });
  assert.equal(badJson.exitCode, 1);
  assert.match(badJson.error, /JSON/i);

  const badProtoJson = await runDailyShorts(baseOpts, {
    fetchImpl: async () =>
      makeJsonResponse(
        '{"format":"shorts","ratingScale":"5-star","locale":"vi","__proto__":{"x":1},"scripts":[]}'
      ),
  });
  assert.equal(badProtoJson.exitCode, 1);
  assert.match(badProtoJson.error, /prototype/i);

  const badPack = makeValidPack();
  badPack.scripts[0].hook = 'Score 9/10!';
  const rejected = await runDailyShorts(baseOpts, {
    fetchImpl: async () => makeJsonResponse(badPack),
  });
  assert.equal(rejected.exitCode, 1);
  assert.match(rejected.error, /\/10/);

  // Streaming body exceeding MAX_RESPONSE_BYTES without content-length is cancelled & rejected
  let cancelled = false;
  const oversizedStream = new ReadableStream({
    pull(controller) {
      controller.enqueue(new Uint8Array(1024 * 1024));
    },
    cancel() {
      cancelled = true;
    },
  });
  const oversized = await runDailyShorts(baseOpts, {
    fetchImpl: async () =>
      new Response(oversizedStream, {
        status: 200,
        headers: { 'content-type': 'application/json; charset=utf-8' },
      }),
  });
  assert.equal(oversized.exitCode, 1);
  assert.equal(cancelled, true);
  assert.match(oversized.error, /maximum allowed size/i);
});

test('resolveSafeOutputPath and --out write safely inside cwd and reject traversal or symlink escapes', async () => {
  const root = mkdtempSync(join(tmpdir(), 'rate-daily-shorts-'));
  const outside = mkdtempSync(join(tmpdir(), 'rate-daily-shorts-outside-'));
  try {
    // Reject traversal, absolute outside path, and symlink escape
    assert.equal(resolveSafeOutputPath('../escape.md', root).ok, false);
    assert.equal(resolveSafeOutputPath('sub/../../escape.md', root).ok, false);
    assert.equal(resolveSafeOutputPath(join(outside, 'abs.md'), root).ok, false);
    assert.equal(resolveSafeOutputPath('/etc/passwd', root).ok, false);

    const escapeDirLink = join(root, 'escape-dir');
    symlinkSync(outside, escapeDirLink);
    assert.equal(resolveSafeOutputPath('escape-dir/out.md', root).ok, false);

    const outsideFile = join(outside, 'target.md');
    writeFileSync(outsideFile, 'keep', 'utf8');
    const escapeFileLink = join(root, 'escape-file.md');
    symlinkSync(outsideFile, escapeFileLink);
    assert.equal(resolveSafeOutputPath('escape-file.md', root).ok, false);

    // Valid nested output path succeeds
    const res = await runDailyShorts(
      {
        baseUrl: 'https://rate.vn',
        locale: 'vi',
        outFormat: 'json',
        timeoutS: 10,
        out: 'nested/shorts.json',
      },
      {
        cwd: root,
        fetchImpl: async () => makeJsonResponse(makeValidPack()),
      }
    );
    assert.equal(res.exitCode, 0);
    assert.ok(res.outPath);
    const written = JSON.parse(readFileSync(res.outPath, 'utf8'));
    assert.equal(written.format, 'shorts');
    assert.equal(written.scripts.length, 1);
    assert.equal(resolve(root, 'nested/shorts.json').endsWith('nested/shorts.json'), true);
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  }
});

test('parseCliArgs and CLI exit code 2 on invalid arguments', () => {
  assert.equal(parseCliArgs(['--locale', 'fr']).ok, false);
  assert.equal(parseCliArgs(['--limit', '25']).ok, false);
  assert.equal(parseCliArgs(['--category', 'BAD']).ok, false);
  assert.equal(parseCliArgs(['--out-format', 'yaml']).ok, false);
  assert.equal(parseCliArgs(['--timeout', '121']).ok, false);
  assert.equal(parseCliArgs(['--out', '../evil.md']).ok, false);
  assert.equal(parseCliArgs(['--unknown-flag']).ok, false);

  let exitStatus = 0;
  try {
    execFileSync(process.execPath, [SCRIPT_PATH, '--locale', 'invalid'], {
      stdio: 'pipe',
    });
  } catch (err) {
    exitStatus = err.status;
  }
  assert.equal(exitStatus, 2);

  const dryOut = execFileSync(
    process.execPath,
    [SCRIPT_PATH, '--dry-run', '--locale', 'vi'],
    { encoding: 'utf8' }
  );
  assert.equal(
    JSON.parse(dryOut).url,
    'https://rate.vn/api/v1/rate/ai-digest?format=shorts&locale=vi'
  );
});

test('validateDailyShortsPack and CLI skip standalone N/10 sibling script with stderr warning while keeping valid scripts and hard-failing non-recoverable errors', async () => {
  const validSibling = makeValidPack().scripts[0];
  const rcScript = {
    ...makeValidPack().scripts[0],
    id: 'short:price_check:rc-1',
    verdictType: 'price_check',
    title: 'Model 1/10 RC',
    hook: 'Check price for Model 1/10 RC today.',
    productSlug: 'model-1-10-rc',
    canonicalUrl: 'https://rate.vn/toys/model-1-10-rc',
  };
  const mixedPack = makeValidPack({
    scripts: [rcScript, validSibling],
  });

  const validation = validateDailyShortsPack(mixedPack);
  assert.equal(validation.ok, true);
  assert.equal(validation.pack.scripts.length, 1);
  assert.equal(validation.pack.scripts[0].id, validSibling.id);
  assert.equal(validation.warnings.length, 1);
  assert.match(validation.warnings[0], /short:price_check:rc-1/);
  assert.match(validation.warnings[0], /\/10/);

  const runRes = await runDailyShorts(
    {
      baseUrl: 'https://rate.vn',
      locale: 'vi',
      outFormat: 'json',
      timeoutS: 10,
    },
    {
      fetchImpl: async () => makeJsonResponse(mixedPack),
    }
  );
  assert.equal(runRes.exitCode, 0);
  assert.equal(JSON.parse(runRes.output).scripts.length, 1);
  assert.equal(runRes.warnings?.length, 1);

  // Non-recoverable error on a script that also has standalone 1/10 must still fail hard.
  const rcWithEmDash = makeValidPack({
    scripts: [
      { ...rcScript, hook: 'Model 1/10 RC \u2014 bad dash.' },
      validSibling,
    ],
  });
  assert.equal(validateDailyShortsPack(rcWithEmDash).ok, false);

  const rcWithLabeledScore = makeValidPack({
    scripts: [
      { ...rcScript, hook: 'Model 1/10 RC rating: 8/10.' },
      validSibling,
    ],
  });
  assert.equal(validateDailyShortsPack(rcWithLabeledScore).ok, false);

  const rcWithBadDuration = makeValidPack({
    scripts: [{ ...rcScript, durationSec: 12 }, validSibling],
  });
  assert.equal(validateDailyShortsPack(rcWithBadDuration).ok, false);

  const rcWithBadUrl = makeValidPack({
    scripts: [
      { ...rcScript, canonicalUrl: 'https://evil.example/toys/rc' },
      validSibling,
    ],
  });
  assert.equal(validateDailyShortsPack(rcWithBadUrl).ok, false);

  const rcWithThang10 = makeValidPack({
    scripts: [{ ...rcScript, cta: 'Xem thang điểm 10 ngay.' }, validSibling],
  });
  assert.equal(validateDailyShortsPack(rcWithThang10).ok, false);

  // If every script in a non-empty pack fails standalone /10, fail hard without writing --out.
  const allRcDir = mkdtempSync(join(tmpdir(), 'rate-daily-shorts-all-rc-'));
  try {
    const outFile = join(allRcDir, 'existing.json');
    writeFileSync(outFile, '{"keep":true}\n', 'utf8');
    const allRcRes = await runDailyShorts(
      {
        baseUrl: 'https://rate.vn',
        locale: 'vi',
        outFormat: 'json',
        timeoutS: 10,
        out: 'existing.json',
      },
      {
        cwd: allRcDir,
        fetchImpl: async () =>
          makeJsonResponse(makeValidPack({ scripts: [rcScript] })),
      }
    );
    assert.equal(allRcRes.exitCode, 1);
    assert.match(allRcRes.error, /\/10/);
    assert.equal(readFileSync(outFile, 'utf8'), '{"keep":true}\n');
  } finally {
    rmSync(allRcDir, { recursive: true, force: true });
  }

  // End-to-end CLI check: stdout has clean JSON with only valid sibling; stderr has concise warning.
  const server = createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(mixedPack));
  });
  await new Promise((resolveListen) => server.listen(0, '127.0.0.1', resolveListen));
  try {
    const addr = server.address();
    const child = await new Promise((resolveChild, rejectChild) => {
      const proc = spawn(
        process.execPath,
        [
          SCRIPT_PATH,
          '--base-url',
          `http://127.0.0.1:${addr.port}`,
          '--locale',
          'vi',
          '--out-format',
          'json',
        ],
        { stdio: ['ignore', 'pipe', 'pipe'] }
      );
      let stdout = '';
      let stderr = '';
      proc.stdout.setEncoding('utf8');
      proc.stderr.setEncoding('utf8');
      proc.stdout.on('data', (chunk) => {
        stdout += chunk;
      });
      proc.stderr.on('data', (chunk) => {
        stderr += chunk;
      });
      proc.on('error', rejectChild);
      proc.on('close', (status) => {
        resolveChild({ status, stdout, stderr });
      });
    });
    assert.equal(child.status, 0);
    const parsedOut = JSON.parse(child.stdout);
    assert.equal(parsedOut.scripts.length, 1);
    assert.equal(parsedOut.scripts[0].id, validSibling.id);
    assert.match(child.stderr, /Skipped scripts\[0\] \(short:price_check:rc-1\)/);
    assert.match(child.stderr, /standalone \/10/);
  } finally {
    await new Promise((resolveClose) => server.close(resolveClose));
  }
});

test('validateDailyShortsPack normalizes canonicalUrl via new URL().href for pack and scripts', () => {
  const pack = makeValidPack({
    canonicalUrl: 'HTTPS://RATE.VN:443/deals?tag=đẹp',
  });
  pack.scripts[0].canonicalUrl = 'HTTPS://RATE.VN:443/earbuds/tai-nghe-đẹp?utm=tốt';

  const res = validateDailyShortsPack(pack);
  assert.equal(res.ok, true);
  assert.equal(
    res.pack.canonicalUrl,
    'https://rate.vn/deals?tag=%C4%91%E1%BA%B9p'
  );
  assert.equal(
    res.pack.scripts[0].canonicalUrl,
    'https://rate.vn/earbuds/tai-nghe-%C4%91%E1%BA%B9p?utm=t%E1%BB%91t'
  );

  const md = formatDailyShortsMarkdown(res.pack);
  assert.ok(md.includes('- Canonical URL: https://rate.vn/deals?tag=%C4%91%E1%BA%B9p'));
  assert.ok(
    md.includes('- URL: https://rate.vn/earbuds/tai-nghe-%C4%91%E1%BA%B9p?utm=t%E1%BB%91t')
  );
});

test('validateDailyShortsPack and runDailyShorts reject locale mismatches when expectedLocale is set', async () => {
  // Backwards compatible when expectedLocale is omitted
  const omitted = validateDailyShortsPack(makeValidPack({ locale: 'en' }));
  assert.equal(omitted.ok, true);

  // Matching expectedLocale succeeds
  const matched = validateDailyShortsPack(makeValidPack({ locale: 'en' }), {
    expectedLocale: 'en',
  });
  assert.equal(matched.ok, true);

  // Mismatched expectedLocale fails hard
  const mismatched = validateDailyShortsPack(makeValidPack({ locale: 'en' }), {
    expectedLocale: 'vi',
  });
  assert.equal(mismatched.ok, false);
  assert.match(mismatched.errors.join('; '), /locale mismatch/i);

  // Invalid expectedLocale fails hard
  const invalidExpected = validateDailyShortsPack(makeValidPack({ locale: 'vi' }), {
    expectedLocale: 'fr',
  });
  assert.equal(invalidExpected.ok, false);
  assert.match(invalidExpected.errors.join('; '), /expectedLocale/i);

  // runDailyShorts rejects mismatch with exitCode 1 and leaves --out untouched
  const root = mkdtempSync(join(tmpdir(), 'rate-daily-shorts-locale-'));
  try {
    const outFile = join(root, 'out.json');
    writeFileSync(outFile, '{"keep":"locale"}\n', 'utf8');
    const res = await runDailyShorts(
      {
        baseUrl: 'https://rate.vn',
        locale: 'vi',
        outFormat: 'json',
        timeoutS: 10,
        out: 'out.json',
      },
      {
        cwd: root,
        fetchImpl: async () => makeJsonResponse(makeValidPack({ locale: 'en' })),
      }
    );
    assert.equal(res.exitCode, 1);
    assert.match(res.error, /locale mismatch/i);
    assert.equal(readFileSync(outFile, 'utf8'), '{"keep":"locale"}\n');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('formatDailyShortsMarkdown uses full Vietnamese diacritics for empty VI packs', () => {
  const emptyVi = formatDailyShortsMarkdown(
    makeValidPack({ locale: 'vi', scripts: [] })
  );
  assert.ok(emptyVi.includes('# Rate Daily Shorts (VI)'));
  assert.ok(emptyVi.includes('Không có kịch bản ngắn nào phù hợp.'));
  assert.ok(!/[\u2013\u2014]/.test(emptyVi));
});

test('--min-scripts validates bounds, reports in --dry-run, and enforces minimum without overwriting --out', async () => {
  // Default and valid bounds
  const parsedDefault = parseCliArgs([]);
  assert.equal(parsedDefault.ok, true);
  assert.equal(parsedDefault.options.minScripts, 0);

  const parsedZero = parseCliArgs(['--min-scripts', '0']);
  assert.equal(parsedZero.ok, true);
  assert.equal(parsedZero.options.minScripts, 0);

  const parsedMax = parseCliArgs(['--min-scripts', '20']);
  assert.equal(parsedMax.ok, true);
  assert.equal(parsedMax.options.minScripts, 20);

  // Invalid bounds rejected
  for (const bad of ['-1', '21', '1.5', 'abc', '']) {
    assert.equal(parseCliArgs(['--min-scripts', bad]).ok, false, `expected reject for ${bad}`);
  }

  // CLI exits 2 on invalid --min-scripts
  let invalidExit = 0;
  try {
    execFileSync(process.execPath, [SCRIPT_PATH, '--min-scripts', '21'], {
      stdio: 'pipe',
    });
  } catch (err) {
    invalidExit = err.status;
  }
  assert.equal(invalidExit, 2);

  // CLI --dry-run includes minScripts
  const dryOut = execFileSync(
    process.execPath,
    [SCRIPT_PATH, '--dry-run', '--locale', 'vi', '--min-scripts', '2'],
    { encoding: 'utf8' }
  );
  assert.equal(JSON.parse(dryOut).minScripts, 2);

  // runDailyShorts: 0 allows empty pack, met succeeds, unmet exits 1 without overwriting --out
  const root = mkdtempSync(join(tmpdir(), 'rate-daily-shorts-min-'));
  try {
    const outFile = join(root, 'shorts.json');
    writeFileSync(outFile, '{"keep":"min"}\n', 'utf8');

    const emptyAllowed = await runDailyShorts(
      {
        baseUrl: 'https://rate.vn',
        locale: 'vi',
        minScripts: 0,
        outFormat: 'json',
        timeoutS: 10,
      },
      {
        cwd: root,
        fetchImpl: async () => makeJsonResponse(makeValidPack({ scripts: [] })),
      }
    );
    assert.equal(emptyAllowed.exitCode, 0);
    assert.equal(JSON.parse(emptyAllowed.output).scripts.length, 0);

    const unmet = await runDailyShorts(
      {
        baseUrl: 'https://rate.vn',
        locale: 'vi',
        minScripts: 2,
        outFormat: 'json',
        timeoutS: 10,
        out: 'shorts.json',
      },
      {
        cwd: root,
        fetchImpl: async () => makeJsonResponse(makeValidPack()),
      }
    );
    assert.equal(unmet.exitCode, 1);
    assert.match(unmet.error, /expected at least 2 validated script\(s\), got 1/i);
    assert.equal(readFileSync(outFile, 'utf8'), '{"keep":"min"}\n');

    const invalidDirect = await runDailyShorts(
      {
        baseUrl: 'https://rate.vn',
        locale: 'vi',
        minScripts: -1,
        outFormat: 'json',
        timeoutS: 10,
      },
      {
        cwd: root,
        fetchImpl: async () => {
          throw new Error('should not fetch');
        },
      }
    );
    assert.equal(invalidDirect.exitCode, 2);

    const met = await runDailyShorts(
      {
        baseUrl: 'https://rate.vn',
        locale: 'vi',
        minScripts: 1,
        outFormat: 'json',
        timeoutS: 10,
        out: 'shorts.json',
      },
      {
        cwd: root,
        fetchImpl: async () => makeJsonResponse(makeValidPack()),
      }
    );
    assert.equal(met.exitCode, 0);
    assert.equal(JSON.parse(readFileSync(outFile, 'utf8')).scripts.length, 1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('--min-scripts cross-check against explicit --limit fails fast with exit code 2 before fetch', async () => {
  const rejectedArgs = parseCliArgs(['--limit', '3', '--min-scripts', '5']);
  assert.equal(rejectedArgs.ok, false);
  assert.match(
    rejectedArgs.error,
    /--min-scripts \(5\) must not exceed --limit \(3\)/
  );

  const equalArgs = parseCliArgs(['--limit', '3', '--min-scripts', '3']);
  assert.equal(equalArgs.ok, true);
  assert.equal(equalArgs.options.limit, 3);
  assert.equal(equalArgs.options.minScripts, 3);

  const lowerArgs = parseCliArgs(['--limit', '3', '--min-scripts', '1']);
  assert.equal(lowerArgs.ok, true);
  assert.equal(lowerArgs.options.limit, 3);
  assert.equal(lowerArgs.options.minScripts, 1);

  // Direct runDailyShorts call also fails fast with exit code 2 without invoking fetch
  let fetched = false;
  const rejectedRun = await runDailyShorts(
    {
      baseUrl: 'https://rate.vn',
      locale: 'vi',
      limit: 3,
      minScripts: 5,
      outFormat: 'json',
      timeoutS: 10,
    },
    {
      fetchImpl: async () => {
        fetched = true;
        throw new Error('fetch must not be called');
      },
    }
  );
  assert.equal(fetched, false);
  assert.equal(rejectedRun.exitCode, 2);
  assert.match(
    rejectedRun.error,
    /--min-scripts \(5\) must not exceed --limit \(3\)/
  );

  // String limit passed directly also fails fast with exit code 2 without invoking fetch
  let fetchedStringLimit = false;
  const rejectedStringLimit = await runDailyShorts(
    {
      baseUrl: 'https://rate.vn',
      locale: 'vi',
      limit: '3',
      minScripts: 5,
      outFormat: 'json',
      timeoutS: 10,
    },
    {
      fetchImpl: async () => {
        fetchedStringLimit = true;
        throw new Error('fetch must not be called');
      },
    }
  );
  assert.equal(fetchedStringLimit, false);
  assert.equal(rejectedStringLimit.exitCode, 2);
  assert.match(
    rejectedStringLimit.error,
    /--min-scripts \(5\) must not exceed --limit \(3\)/
  );

  // Equal --limit and --min-scripts succeeds when payload meets the count
  const threeScripts = [1, 2, 3].map((n) => ({
    ...makeValidPack().scripts[0],
    id: `short:real_deal:prod-${n}`,
    productSlug: `tai-nghe-test-pro-${n}`,
    canonicalUrl: `https://rate.vn/earbuds/tai-nghe-test-pro-${n}`,
  }));
  const equalRun = await runDailyShorts(
    {
      baseUrl: 'https://rate.vn',
      locale: 'vi',
      limit: 3,
      minScripts: 3,
      outFormat: 'json',
      timeoutS: 10,
    },
    {
      fetchImpl: async () => makeJsonResponse(makeValidPack({ scripts: threeScripts })),
    }
  );
  assert.equal(equalRun.exitCode, 0);
  assert.equal(JSON.parse(equalRun.output).scripts.length, 3);

  // CLI end-to-end: --limit 3 --min-scripts 5 exits 2 without hitting server
  let serverHits = 0;
  const server = createServer((_req, res) => {
    serverHits += 1;
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(makeValidPack({ scripts: threeScripts })));
  });
  await new Promise((resolveListen) => server.listen(0, '127.0.0.1', resolveListen));
  try {
    const addr = server.address();
    const failCli = await new Promise((resolveChild, rejectChild) => {
      const proc = spawn(
        process.execPath,
        [
          SCRIPT_PATH,
          '--base-url',
          `http://127.0.0.1:${addr.port}`,
          '--limit',
          '3',
          '--min-scripts',
          '5',
        ],
        { stdio: ['ignore', 'pipe', 'pipe'] }
      );
      let stderr = '';
      proc.stderr.setEncoding('utf8');
      proc.stderr.on('data', (chunk) => {
        stderr += chunk;
      });
      proc.on('error', rejectChild);
      proc.on('close', (status) => resolveChild({ status, stderr }));
    });
    assert.equal(failCli.status, 2);
    assert.equal(serverHits, 0);
    assert.match(
      failCli.stderr,
      /--min-scripts \(5\) must not exceed --limit \(3\)/
    );

    const passCli = await new Promise((resolveChild, rejectChild) => {
      const proc = spawn(
        process.execPath,
        [
          SCRIPT_PATH,
          '--base-url',
          `http://127.0.0.1:${addr.port}`,
          '--limit',
          '3',
          '--min-scripts',
          '3',
          '--out-format',
          'json',
        ],
        { stdio: ['ignore', 'pipe', 'pipe'] }
      );
      let stdout = '';
      let stderr = '';
      proc.stdout.setEncoding('utf8');
      proc.stderr.setEncoding('utf8');
      proc.stdout.on('data', (chunk) => {
        stdout += chunk;
      });
      proc.stderr.on('data', (chunk) => {
        stderr += chunk;
      });
      proc.on('error', rejectChild);
      proc.on('close', (status) => resolveChild({ status, stdout, stderr }));
    });
    assert.equal(passCli.status, 0);
    assert.equal(serverHits, 1);
    assert.equal(JSON.parse(passCli.stdout).scripts.length, 3);
    assert.equal(passCli.stderr, '');
  } finally {
    await new Promise((resolveClose) => server.close(resolveClose));
  }
});

test('daily-shorts-digest workflow satisfies security, pinning, input-env, and output contracts', () => {
  const workflowPath = fileURLToPath(
    new URL('../../.github/workflows/daily-shorts-digest.yml', import.meta.url)
  );
  const raw = readFileSync(workflowPath, 'utf8');
  assert.ok(raw.length > 0, 'workflow file must be non-empty');

  // Strictly ASCII '-' only (zero en-dash, em-dash, or HTML dash entities).
  assert.equal(
    /[\u2013\u2014]|&(?:m|n)dash;/i.test(raw),
    false,
    'daily-shorts-digest.yml must not contain Unicode en/em-dashes or dash entities'
  );

  const clean = raw.replace(/^\s*#.*$/gm, '');

  // Name, triggers, and minimal read-only permissions (zero secrets).
  assert.match(clean, /^name:\s*Daily Shorts Digest\s*$/m);
  assert.match(clean, /schedule:\s*\n\s*-\s*cron:\s*'0 1 \* \* \*'/);
  assert.match(clean, /^\s*workflow_dispatch:\s*$/m);
  assert.match(clean, /^\s*limit:\s*$/m);
  assert.match(clean, /^\s*category:\s*$/m);
  assert.match(clean, /^\s*min_scripts:\s*$/m);
  assert.match(clean, /default:\s*'5'/);
  assert.match(clean, /default:\s*''/);
  assert.match(clean, /default:\s*'1'/);

  const permissionsBlock = /^permissions:\n((?:  [^\n]*\n?)*)/m.exec(clean);
  assert.ok(permissionsBlock, 'top-level permissions block must exist');
  assert.equal(permissionsBlock[1].trim(), 'contents: read');
  assert.equal(/\bsecrets\./.test(clean), false, 'workflow must not reference secrets');

  // Concurrency, runner, and timeout.
  assert.match(clean, /group:\s*daily-shorts-digest\s*$/m);
  assert.match(clean, /cancel-in-progress:\s*true\s*$/m);
  assert.match(clean, /runs-on:\s*ubuntu-24\.04\s*$/m);
  assert.match(clean, /timeout-minutes:\s*5\s*$/m);

  // Every external action is pinned to a 40-char SHA and checkouts disable persisted credentials.
  const usesRefs = [...clean.matchAll(/^\s*-?\s*uses:\s*([^\s#]+)/gm)].map(
    (m) => m[1]
  );
  assert.equal(usesRefs.length, 3, 'expected checkout, setup-node, and upload-artifact actions');
  for (const ref of usesRefs) {
    assert.match(
      ref,
      /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_./-]+@[0-9a-f]{40}$/,
      `unpinned GitHub Action reference: ${ref}`
    );
  }
  assert.ok(
    usesRefs.includes('actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1'),
    'expected pinned actions/checkout SHA'
  );
  assert.ok(
    usesRefs.includes('actions/setup-node@8fccf151e3ba8038c300f83b40c8fd1e94f9c5ce'),
    'expected pinned actions/setup-node SHA'
  );
  assert.ok(
    usesRefs.includes('actions/upload-artifact@cf430e030ddbb5b0abf93d22962f4752f3646cd9'),
    'expected pinned actions/upload-artifact SHA'
  );
  const checkoutCount = [...clean.matchAll(/uses:\s*actions\/checkout@/g)].length;
  const persistFalseCount = [...clean.matchAll(/persist-credentials:\s*false/g)].length;
  assert.equal(persistFalseCount, checkoutCount, 'every checkout must set persist-credentials: false');

  // No GitHub Actions expressions (${{ ... }}) inside run: blocks (prevents script injection).
  const lines = clean.split('\n');
  let inRunBlock = false;
  let runIndent = 0;
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const leadingSpaces = line.length - line.trimStart().length;
    const listRunMatch = /^-\s+run:/.exec(trimmed);
    const keyIndent = listRunMatch
      ? line.indexOf('run:', leadingSpaces)
      : leadingSpaces;

    if (inRunBlock && leadingSpaces <= runIndent) {
      inRunBlock = false;
    }
    if (/^(?:-\s+)?run:\s*(?:[|>][-+]?)?\s*$/.test(trimmed)) {
      inRunBlock = true;
      runIndent = keyIndent;
      continue;
    }
    if (/^(?:-\s+)?run:\s*\S/.test(trimmed)) {
      assert.equal(
        /\$\{\{/.test(trimmed),
        false,
        `expression interpolated directly in inline run: ${trimmed}`
      );
      inRunBlock = false;
      continue;
    }
    if (inRunBlock) {
      assert.equal(
        /\$\{\{/.test(line),
        false,
        `expression interpolated directly in run block: ${line}`
      );
    }
  }

  // Inputs passed via env:, schedule defaults applied, category conditional,
  // single invocation per locale, per-locale resilience, summary/artifact guards.
  assert.match(clean, /SHORTS_LIMIT:\s*\$\{\{\s*inputs\.limit\s*\}\}/);
  assert.match(clean, /SHORTS_CATEGORY:\s*\$\{\{\s*inputs\.category\s*\}\}/);
  assert.match(clean, /SHORTS_MIN_SCRIPTS:\s*\$\{\{\s*inputs\.min_scripts\s*\}\}/);
  assert.match(clean, /SHORTS_LIMIT="\$\{SHORTS_LIMIT:-5\}"/);
  assert.match(clean, /SHORTS_MIN_SCRIPTS="\$\{SHORTS_MIN_SCRIPTS:-1\}"/);
  assert.match(clean, /--category=\$\{SHORTS_CATEGORY\}/);
  assert.match(clean, /^\s*id:\s*generate\s*$/m);
  assert.match(clean, /failed=0/);
  assert.match(clean, /for locale in vi en;/);
  assert.equal(
    /for out_format in md json;/.test(clean),
    false,
    'workflow must invoke daily-shorts.mjs once per locale instead of looping formats'
  );
  const scriptInvocations = [
    ...clean.matchAll(/node scripts\/ops\/daily-shorts\.mjs/g),
  ];
  assert.equal(
    scriptInvocations.length,
    1,
    'workflow must contain a single daily-shorts.mjs invocation inside the locale loop'
  );
  assert.match(clean, /if ! node scripts\/ops\/daily-shorts\.mjs/);
  assert.match(clean, /--out-md=daily-shorts-out\/daily-shorts-\$\{locale\}\.md/);
  assert.match(clean, /--out-json=daily-shorts-out\/daily-shorts-\$\{locale\}\.json/);
  assert.match(clean, /failed=1/);
  assert.match(clean, /if \[ -f daily-shorts-out\/daily-shorts-vi\.md \]; then/);
  assert.match(clean, /cat daily-shorts-out\/daily-shorts-vi\.md/);
  assert.match(clean, />> "\$GITHUB_STEP_SUMMARY"/);
  assert.match(clean, /has_outputs=false/);
  assert.match(clean, /find daily-shorts-out -maxdepth 1 -type f -print -quit/);
  assert.match(clean, /echo "has_outputs=\$\{has_outputs\}" >> "\$GITHUB_OUTPUT"/);
  assert.match(clean, /if \[ "\$\{failed\}" -ne 0 \]; then\s*\n\s*echo "::error::/);
  assert.match(clean, /exit 1/);
  assert.match(
    clean,
    /if:\s*\$\{\{\s*!cancelled\(\)\s*&&\s*steps\.generate\.outputs\.has_outputs\s*==\s*'true'\s*\}\}/
  );
  assert.match(clean, /name:\s*daily-shorts-pack\s*$/m);
  assert.match(clean, /path:\s*daily-shorts-out\/\s*$/m);
  assert.match(clean, /retention-days:\s*14\s*$/m);
  assert.match(clean, /if-no-files-found:\s*error\s*$/m);
});

test('--out-md and --out-json write both formats from a single fetch with full parity', async () => {
  const root = mkdtempSync(join(tmpdir(), 'rate-daily-shorts-multi-'));
  try {
    const pack = makeValidPack({ locale: 'vi' });
    let fetchCount = 0;
    const res = await runDailyShorts(
      {
        baseUrl: 'https://rate.vn',
        locale: 'vi',
        outFormat: 'md',
        timeoutS: 10,
        outMd: 'out/daily-shorts-vi.md',
        outJson: 'out/daily-shorts-vi.json',
      },
      {
        cwd: root,
        fetchImpl: async () => {
          fetchCount += 1;
          return makeJsonResponse(pack);
        },
      }
    );
    assert.equal(res.exitCode, 0);
    assert.equal(fetchCount, 1);
    assert.ok(res.outMdPath);
    assert.ok(res.outJsonPath);
    assert.equal(res.outPath, undefined);

    const mdContent = readFileSync(res.outMdPath, 'utf8');
    const jsonContent = JSON.parse(readFileSync(res.outJsonPath, 'utf8'));
    assert.equal(mdContent, formatDailyShortsMarkdown(res.pack));
    assert.deepEqual(jsonContent, res.pack);
    assert.equal(jsonContent.scripts.length, 1);
    assert.equal(mdContent.includes(jsonContent.scripts[0].title), true);
    assert.equal(mdContent.includes(jsonContent.scripts[0].canonicalUrl), true);

    // Single --out-json writes JSON even when default outFormat is md
    let jsonOnlyFetches = 0;
    const jsonOnlyRes = await runDailyShorts(
      {
        baseUrl: 'https://rate.vn',
        locale: 'en',
        outFormat: 'md',
        timeoutS: 10,
        outJson: 'out/only-en.json',
      },
      {
        cwd: root,
        fetchImpl: async () => {
          jsonOnlyFetches += 1;
          return makeJsonResponse(makeValidPack({ locale: 'en' }));
        },
      }
    );
    assert.equal(jsonOnlyRes.exitCode, 0);
    assert.equal(jsonOnlyFetches, 1);
    assert.equal(jsonOnlyRes.outMdPath, undefined);
    assert.ok(jsonOnlyRes.outJsonPath);
    assert.deepEqual(JSON.parse(readFileSync(jsonOnlyRes.outJsonPath, 'utf8')), jsonOnlyRes.pack);

    // Single --out-md writes Markdown even when outFormat is json
    let mdOnlyFetches = 0;
    const mdOnlyRes = await runDailyShorts(
      {
        baseUrl: 'https://rate.vn',
        locale: 'vi',
        outFormat: 'json',
        timeoutS: 10,
        outMd: 'out/only-vi.md',
      },
      {
        cwd: root,
        fetchImpl: async () => {
          mdOnlyFetches += 1;
          return makeJsonResponse(pack);
        },
      }
    );
    assert.equal(mdOnlyRes.exitCode, 0);
    assert.equal(mdOnlyFetches, 1);
    assert.ok(mdOnlyRes.outMdPath);
    assert.equal(mdOnlyRes.outJsonPath, undefined);
    assert.equal(readFileSync(mdOnlyRes.outMdPath, 'utf8'), formatDailyShortsMarkdown(mdOnlyRes.pack));

    // --dry-run includes outMd and outJson without fetching
    const dryRes = await runDailyShorts(
      {
        baseUrl: 'https://rate.vn',
        locale: 'vi',
        outFormat: 'md',
        timeoutS: 10,
        outMd: 'out/dry.md',
        outJson: 'out/dry.json',
        dryRun: true,
      },
      {
        cwd: root,
        fetchImpl: async () => {
          throw new Error('must not fetch on dry-run');
        },
      }
    );
    assert.equal(dryRes.exitCode, 0);
    assert.equal(dryRes.dryRun, true);
    const drySummary = JSON.parse(dryRes.output);
    assert.equal(drySummary.outMd, 'out/dry.md');
    assert.equal(drySummary.outJson, 'out/dry.json');

    // End-to-end CLI check against local HTTP server confirms exactly 1 request
    let serverHits = 0;
    const server = createServer((_req, serverRes) => {
      serverHits += 1;
      serverRes.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
      serverRes.end(JSON.stringify(pack));
    });
    await new Promise((resolveListen) => server.listen(0, '127.0.0.1', resolveListen));
    try {
      const addr = server.address();
      const cliRes = await new Promise((resolveChild, rejectChild) => {
        const proc = spawn(
          process.execPath,
          [
            SCRIPT_PATH,
            '--base-url',
            `http://127.0.0.1:${addr.port}`,
            '--locale',
            'vi',
            '--out-md',
            'cli/shorts.md',
            '--out-json',
            'cli/shorts.json',
          ],
          { cwd: root, stdio: ['ignore', 'pipe', 'pipe'] }
        );
        let stdout = '';
        let stderr = '';
        proc.stdout.setEncoding('utf8');
        proc.stderr.setEncoding('utf8');
        proc.stdout.on('data', (chunk) => {
          stdout += chunk;
        });
        proc.stderr.on('data', (chunk) => {
          stderr += chunk;
        });
        proc.on('error', rejectChild);
        proc.on('close', (status) => resolveChild({ status, stdout, stderr }));
      });
      assert.equal(cliRes.status, 0);
      assert.equal(serverHits, 1);
      assert.equal(cliRes.stderr, '');
      assert.match(cliRes.stdout, /cli\/shorts\.md/);
      assert.match(cliRes.stdout, /cli\/shorts\.json/);
      const cliMd = readFileSync(join(root, 'cli/shorts.md'), 'utf8');
      const cliJson = JSON.parse(readFileSync(join(root, 'cli/shorts.json'), 'utf8'));
      assert.equal(cliMd, formatDailyShortsMarkdown(cliJson));
    } finally {
      await new Promise((resolveClose) => server.close(resolveClose));
    }

    // Unmet minScripts leaves pre-existing --out-md and --out-json untouched
    const preMd = join(root, 'keep.md');
    const preJson = join(root, 'keep.json');
    writeFileSync(preMd, 'keep-md\n', 'utf8');
    writeFileSync(preJson, '{"keep":true}\n', 'utf8');
    const unmet = await runDailyShorts(
      {
        baseUrl: 'https://rate.vn',
        locale: 'vi',
        minScripts: 3,
        outFormat: 'md',
        timeoutS: 10,
        outMd: 'keep.md',
        outJson: 'keep.json',
      },
      {
        cwd: root,
        fetchImpl: async () => makeJsonResponse(pack),
      }
    );
    assert.equal(unmet.exitCode, 1);
    assert.equal(readFileSync(preMd, 'utf8'), 'keep-md\n');
    assert.equal(readFileSync(preJson, 'utf8'), '{"keep":true}\n');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('--out-md and --out-json reject conflicts, identical paths, missing values, and traversal with exit code 2', async () => {
  const root = mkdtempSync(join(tmpdir(), 'rate-daily-shorts-conflicts-'));
  const outside = mkdtempSync(join(tmpdir(), 'rate-daily-shorts-conflicts-out-'));
  try {
    const escapeLink = join(root, 'escape-dir');
    symlinkSync(outside, escapeLink);

    // Combining --out with --out-md or --out-json rejected
    const bothOutAndMd = parseCliArgs(
      ['--out', 'a.md', '--out-md', 'b.md'],
      { cwd: root }
    );
    assert.equal(bothOutAndMd.ok, false);
    assert.match(bothOutAndMd.error, /--out cannot be combined/);

    const bothOutAndJson = parseCliArgs(
      ['--out', 'a.json', '--out-json', 'b.json'],
      { cwd: root }
    );
    assert.equal(bothOutAndJson.ok, false);
    assert.match(bothOutAndJson.error, /--out cannot be combined/);

    // Identical resolved paths rejected (relative alias, ./ prefix, absolute path)
    const sameRel = parseCliArgs(
      ['--out-md', 'dir/out.txt', '--out-json', './dir/out.txt'],
      { cwd: root }
    );
    assert.equal(sameRel.ok, false);
    assert.match(sameRel.error, /distinct paths/);

    const sameAbs = parseCliArgs(
      ['--out-md', 'dir/out.txt', '--out-json', join(root, 'dir/out.txt')],
      { cwd: root }
    );
    assert.equal(sameAbs.ok, false);
    assert.match(sameAbs.error, /distinct paths/);

    // Case-insensitive collision rejected (protects macOS/Windows filesystems)
    const sameCase = parseCliArgs(
      ['--out-md', 'dir/Out.txt', '--out-json', 'dir/out.txt'],
      { cwd: root }
    );
    assert.equal(sameCase.ok, false);
    assert.match(sameCase.error, /distinct paths/);

    // Hardlink alias to the same existing inode rejected
    const hardOrig = join(root, 'hard-orig.md');
    const hardAlias = join(root, 'hard-alias.json');
    writeFileSync(hardOrig, 'orig', 'utf8');
    linkSync(hardOrig, hardAlias);
    const sameInode = parseCliArgs(
      ['--out-md', 'hard-orig.md', '--out-json', 'hard-alias.json'],
      { cwd: root }
    );
    assert.equal(sameInode.ok, false);
    assert.match(sameInode.error, /distinct paths/);

    // Parent/child path conflicts rejected before fetch/write
    const parentChild = parseCliArgs(
      ['--out-md', 'nested', '--out-json', 'nested/child.json'],
      { cwd: root }
    );
    assert.equal(parentChild.ok, false);
    assert.match(parentChild.error, /distinct paths/);

    const childParent = parseCliArgs(
      ['--out-md', 'nested/child.md', '--out-json', 'nested'],
      { cwd: root }
    );
    assert.equal(childParent.ok, false);
    assert.match(childParent.error, /distinct paths/);

    // Missing value rejected
    assert.equal(parseCliArgs(['--out-md'], { cwd: root }).ok, false);
    assert.equal(parseCliArgs(['--out-json'], { cwd: root }).ok, false);

    // Traversal, outside absolute path, and symlink escape rejected
    for (const badPath of [
      '../escape.md',
      'sub/../../escape.md',
      join(outside, 'abs.md'),
      'escape-dir/out.md',
      '',
    ]) {
      assert.equal(
        parseCliArgs(['--out-md', badPath], { cwd: root }).ok,
        false,
        `expected --out-md reject for ${badPath}`
      );
      assert.equal(
        parseCliArgs(['--out-json', badPath], { cwd: root }).ok,
        false,
        `expected --out-json reject for ${badPath}`
      );
    }

    // runDailyShorts rejects conflict and identical paths with exitCode 2 without fetching
    let fetchCalls = 0;
    const noFetch = async () => {
      fetchCalls += 1;
      throw new Error('must not fetch');
    };
    const conflictRun = await runDailyShorts(
      {
        baseUrl: 'https://rate.vn',
        locale: 'vi',
        outFormat: 'md',
        timeoutS: 10,
        out: 'a.md',
        outMd: 'b.md',
      },
      { cwd: root, fetchImpl: noFetch }
    );
    assert.equal(conflictRun.exitCode, 2);
    assert.equal(fetchCalls, 0);

    const samePathRun = await runDailyShorts(
      {
        baseUrl: 'https://rate.vn',
        locale: 'vi',
        outFormat: 'md',
        timeoutS: 10,
        outMd: 'same.out',
        outJson: './same.out',
      },
      { cwd: root, fetchImpl: noFetch }
    );
    assert.equal(samePathRun.exitCode, 2);
    assert.equal(fetchCalls, 0);

    const traversalRun = await runDailyShorts(
      {
        baseUrl: 'https://rate.vn',
        locale: 'vi',
        outFormat: 'md',
        timeoutS: 10,
        outJson: '../escape.json',
      },
      { cwd: root, fetchImpl: noFetch }
    );
    assert.equal(traversalRun.exitCode, 2);
    assert.equal(fetchCalls, 0);

    // CLI exit code 2 on conflict, identical paths, missing value, and traversal
    for (const args of [
      ['--out', 'a.md', '--out-md', 'b.md'],
      ['--out', 'a.json', '--out-json', 'b.json'],
      ['--out-md', 'dup.out', '--out-json', './dup.out'],
      ['--out-md'],
      ['--out-json'],
      ['--out-md', '../escape.md'],
      ['--out-json', '../escape.json'],
    ]) {
      let status = 0;
      try {
        execFileSync(process.execPath, [SCRIPT_PATH, ...args], {
          cwd: root,
          stdio: 'pipe',
        });
      } catch (err) {
        status = err.status;
      }
      assert.equal(status, 2, `expected exit code 2 for ${args.join(' ')}`);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  }
});
