import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  CWS_API_ORIGIN,
  OAUTH_TOKEN_URL,
  exchangeOAuthAccessToken,
  parseBooleanFlag,
  publishCwsPackage,
  redactSecrets,
  resolveReleaseZipPath,
  runCwsPublish,
  uploadCwsPackage,
  validateCwsConfig,
} from './publish-cws.mjs';

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const WORKFLOW_PATH = path.resolve(
  THIS_DIR,
  '../../../.github/workflows/publish-extension-cws.yml'
);

const VALID_PUBLISHER_ID = '12345678-1234-4234-8234-123456789abc';
const VALID_EXTENSION_ID = 'abcdefghijklmnopabcdefghijklmnop';
const VALID_ENV = {
  DRY_RUN: 'false',
  PUBLISH_MODE: 'draft',
  CWS_PUBLISHER_ID: VALID_PUBLISHER_ID,
  CWS_EXTENSION_ID: VALID_EXTENSION_ID,
  CWS_CLIENT_ID: 'fake-client-id.apps.googleusercontent.com',
  CWS_CLIENT_SECRET: 'fake-client-secret-value',
  CWS_REFRESH_TOKEN: 'fake-refresh-token-value',
};

function makeValidZipBuffer() {
  const header = Buffer.from([0x50, 0x4b, 0x03, 0x04]);
  const padding = Buffer.alloc(64, 0);
  return Buffer.concat([header, padding]);
}

function withReleaseFixture(fn, files = { 'rate-extension-v2.1.3.zip': makeValidZipBuffer() }) {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cws-publish-test-'));
  const releaseDir = path.join(tempRoot, 'release');
  fs.mkdirSync(releaseDir, { recursive: true });
  for (const [name, content] of Object.entries(files)) {
    fs.writeFileSync(path.join(releaseDir, name), content);
  }
  try {
    return fn({ tempRoot, releaseDir });
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
}

async function withReleaseFixtureAsync(
  fn,
  files = { 'rate-extension-v2.1.3.zip': makeValidZipBuffer() }
) {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cws-publish-test-'));
  const releaseDir = path.join(tempRoot, 'release');
  fs.mkdirSync(releaseDir, { recursive: true });
  for (const [name, content] of Object.entries(files)) {
    fs.writeFileSync(path.join(releaseDir, name), content);
  }
  try {
    return await fn({ tempRoot, releaseDir });
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
}

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function noopLogger() {
  const lines = [];
  return {
    lines,
    log(msg) {
      lines.push(String(msg));
    },
  };
}

test('parseBooleanFlag accepts strict booleans and rejects unknown values', () => {
  assert.equal(parseBooleanFlag(undefined, true, 'DRY_RUN'), true);
  assert.equal(parseBooleanFlag('', false, 'DRY_RUN'), false);
  assert.equal(parseBooleanFlag('true', false, 'DRY_RUN'), true);
  assert.equal(parseBooleanFlag('TRUE', false, 'DRY_RUN'), true);
  assert.equal(parseBooleanFlag('1', false, 'DRY_RUN'), true);
  assert.equal(parseBooleanFlag('false', true, 'DRY_RUN'), false);
  assert.equal(parseBooleanFlag('0', true, 'DRY_RUN'), false);
  assert.throws(() => parseBooleanFlag('yes', true, 'DRY_RUN'), /DRY_RUN must be/);
});

test('redactSecrets strips raw, URL-encoded, JSON-escaped secrets, headers, and control chars', () => {
  const secretWithSlash = 'sec/ret+val "q"';
  const encoded = encodeURIComponent(secretWithSlash);
  const text =
    `Authorization: Bearer super-secret-tok\x1b[31m {"access_token":"a\\"b","refresh_token":"def","client_secret":"ghi","client_id":"cid"} ` +
    `client_id=cid2&refresh_token=r2 raw=${secretWithSlash} enc=${encoded}`;
  const redacted = redactSecrets(text, [secretWithSlash]);
  assert.equal(redacted.includes('super-secret-tok'), false);
  assert.equal(redacted.includes('a\\"b'), false);
  assert.equal(redacted.includes('"def"'), false);
  assert.equal(redacted.includes('"ghi"'), false);
  assert.equal(redacted.includes('"cid"'), false);
  assert.equal(redacted.includes('cid2'), false);
  assert.equal(redacted.includes('r2'), false);
  assert.equal(redacted.includes(secretWithSlash), false);
  assert.equal(redacted.includes(encoded), false);
  assert.equal(redacted.includes('\x1b'), false);
  assert.equal(redacted.includes('[REDACTED]'), true);
});

test('validateCwsConfig fails closed when required secrets are missing or whitespace in live mode', () => {
  withReleaseFixture(({ releaseDir }) => {
    assert.throws(
      () =>
        validateCwsConfig(
          {
            DRY_RUN: 'false',
            PUBLISH_MODE: 'draft',
            CWS_PUBLISHER_ID: VALID_PUBLISHER_ID,
            CWS_EXTENSION_ID: VALID_EXTENSION_ID,
            CWS_CLIENT_ID: '   ',
            CWS_CLIENT_SECRET: 'secret',
            CWS_REFRESH_TOKEN: '',
          },
          { releaseDir }
        ),
      /Missing required Chrome Web Store environment variable\(s\): CWS_CLIENT_ID, CWS_REFRESH_TOKEN/
    );
  });
});

test('validateCwsConfig rejects malformed IDs even in dry-run mode and rejects invalid publish mode', () => {
  withReleaseFixture(({ releaseDir }) => {
    assert.throws(
      () =>
        validateCwsConfig(
          { DRY_RUN: 'true', CWS_PUBLISHER_ID: 'not-a-uuid' },
          { releaseDir }
        ),
      /CWS_PUBLISHER_ID must be a UUID/
    );
    assert.throws(
      () =>
        validateCwsConfig(
          { DRY_RUN: 'true', CWS_EXTENSION_ID: 'invalid-ext-id' },
          { releaseDir }
        ),
      /CWS_EXTENSION_ID must be a 32-character lowercase \[a-p\] string/
    );
    assert.throws(
      () =>
        validateCwsConfig(
          { ...VALID_ENV, PUBLISH_MODE: 'force' },
          { releaseDir }
        ),
      /PUBLISH_MODE must be "draft" or "publish"/
    );
  });
});

test('resolveReleaseZipPath blocks traversal, symlinks, non-ZIP headers, and ambiguous releases', () => {
  withReleaseFixture(({ tempRoot, releaseDir }) => {
    const outsideZip = path.join(tempRoot, 'outside.zip');
    fs.writeFileSync(outsideZip, makeValidZipBuffer());

    assert.throws(
      () => resolveReleaseZipPath({ releaseDir, zipPath: '../outside.zip' }),
      /directly inside/
    );
    assert.throws(
      () => resolveReleaseZipPath({ releaseDir, zipPath: outsideZip }),
      /directly inside/
    );
    assert.throws(
      () => resolveReleaseZipPath({ releaseDir, zipPath: 'sub/rate-extension-v2.1.3.zip' }),
      /directly inside/
    );
    assert.throws(
      () => resolveReleaseZipPath({ releaseDir, zipPath: 'bad\\name.zip' }),
      /forbidden characters/
    );

    const linkPath = path.join(releaseDir, 'link.zip');
    fs.symlinkSync(outsideZip, linkPath);
    assert.throws(
      () => resolveReleaseZipPath({ releaseDir, zipPath: 'link.zip' }),
      /symlink/
    );
    fs.rmSync(linkPath);

    fs.writeFileSync(path.join(releaseDir, 'second.zip'), makeValidZipBuffer());
    assert.throws(
      () => resolveReleaseZipPath({ releaseDir }),
      /Expected exactly 1 \.zip file/
    );
  });

  withReleaseFixture(
    ({ releaseDir }) => {
      assert.throws(
        () => resolveReleaseZipPath({ releaseDir }),
        /valid ZIP header/
      );
    },
    { 'rate-extension-v2.1.3.zip': Buffer.from('not-a-zip-file-at-all-padded-bytes') }
  );
});

test('runCwsPublish dry-run reports missing secret names and performs zero fetch calls', async () => {
  await withReleaseFixtureAsync(async ({ releaseDir }) => {
    let fetchCount = 0;
    const logger = noopLogger();
    const result = await runCwsPublish({
      env: { DRY_RUN: 'true', PUBLISH_MODE: 'draft' },
      releaseDir,
      logger,
      fetchImpl: async () => {
        fetchCount += 1;
        throw new Error('fetch must not be called in dry-run');
      },
    });

    assert.equal(fetchCount, 0);
    assert.equal(result.status, 'dry-run');
    assert.equal(result.apiVersion, 'v2');
    assert.equal(result.zipName, 'rate-extension-v2.1.3.zip');
    assert.equal(result.missingVars.length, 5);
    assert.ok(logger.lines.some((line) => line.includes('CWS_PUBLISHER_ID')));
    assert.ok(logger.lines.some((line) => line.includes('Zero OAuth')));
  });
});

test('runCwsPublish draft mode calls OAuth and v2 upload only', async () => {
  await withReleaseFixtureAsync(async ({ releaseDir }) => {
    const calls = [];
    const logger = noopLogger();
    const result = await runCwsPublish({
      env: { ...VALID_ENV, PUBLISH_MODE: 'draft' },
      releaseDir,
      logger,
      fetchImpl: async (url, init) => {
        calls.push({ url, method: init?.method, headers: init?.headers });
        if (url === OAUTH_TOKEN_URL) {
          return jsonResponse({ access_token: 'ephemeral-access-token' });
        }
        if (
          url ===
          `${CWS_API_ORIGIN}/upload/v2/publishers/${VALID_PUBLISHER_ID}/items/${VALID_EXTENSION_ID}:upload`
        ) {
          return jsonResponse({
            name: `publishers/${VALID_PUBLISHER_ID}/items/${VALID_EXTENSION_ID}`,
            itemId: VALID_EXTENSION_ID,
            crxVersion: '2.1.3',
            uploadState: 'SUCCEEDED',
          });
        }
        throw new Error(`Unexpected URL: ${url}`);
      },
    });

    assert.equal(result.status, 'uploaded-draft');
    assert.equal(calls.length, 2);
    assert.equal(calls[0].url, OAUTH_TOKEN_URL);
    assert.equal(calls[1].method, 'POST');
    assert.equal(
      calls[1].headers.Authorization,
      'Bearer ephemeral-access-token'
    );
    assert.equal(calls[1].headers['Content-Type'], 'application/zip');
    assert.equal(
      logger.lines.join('\n').includes('ephemeral-access-token'),
      false
    );
    assert.equal(
      logger.lines.join('\n').includes(VALID_ENV.CWS_CLIENT_SECRET),
      false
    );
  });
});

test('runCwsPublish publish mode calls OAuth, upload (polling IN_PROGRESS), and publish with warningInfo', async () => {
  await withReleaseFixtureAsync(async ({ releaseDir }) => {
    const calls = [];
    const sleeps = [];
    const logger = noopLogger();
    const result = await runCwsPublish({
      env: { ...VALID_ENV, PUBLISH_MODE: 'publish', GITHUB_ACTIONS: 'true' },
      releaseDir,
      logger,
      pollIntervalMs: 5,
      maxPollAttempts: 3,
      sleepImpl: async (ms) => {
        sleeps.push(ms);
      },
      fetchImpl: async (url, init) => {
        calls.push({ url, method: init?.method, body: init?.body });
        if (url === OAUTH_TOKEN_URL) {
          return jsonResponse({ access_token: 'ephemeral-access-token-2' });
        }
        if (url.endsWith(':upload')) {
          return jsonResponse({
            itemId: VALID_EXTENSION_ID,
            crxVersion: '2.1.3',
            uploadState: 'IN_PROGRESS',
          });
        }
        if (url.endsWith(':fetchStatus')) {
          return jsonResponse({
            itemId: VALID_EXTENSION_ID,
            lastAsyncUploadState: 'SUCCEEDED',
          });
        }
        if (url.endsWith(':publish')) {
          return jsonResponse({
            itemId: VALID_EXTENSION_ID,
            state: 'PENDING_REVIEW',
            warningInfo: {
              warning: 'Non-blocking check ephemeral-access-token-2',
            },
          });
        }
        throw new Error(`Unexpected URL: ${url}`);
      },
    });

    assert.equal(result.status, 'published');
    assert.equal(result.upload.polledAttempts, 1);
    assert.equal(result.publish.state, 'PENDING_REVIEW');
    assert.equal(result.publish.hasWarnings, true);
    assert.equal(result.publish.warningSummary.includes('ephemeral-access-token-2'), false);
    assert.equal(result.publish.warningSummary.includes('[REDACTED]'), true);
    assert.ok(logger.lines.includes('::add-mask::ephemeral-access-token-2'));
    assert.deepEqual(sleeps, [5]);
    assert.equal(calls.length, 4);
    assert.equal(
      calls[2].url,
      `${CWS_API_ORIGIN}/v2/publishers/${VALID_PUBLISHER_ID}/items/${VALID_EXTENSION_ID}:fetchStatus`
    );
    assert.equal(
      calls[3].url,
      `${CWS_API_ORIGIN}/v2/publishers/${VALID_PUBLISHER_ID}/items/${VALID_EXTENSION_ID}:publish`
    );
    assert.deepEqual(JSON.parse(calls[3].body), {
      publishType: 'DEFAULT_PUBLISH',
    });
  });
});

test('upload polling fails closed on exhaustion and async FAILED/NOT_FOUND states', async () => {
  await withReleaseFixtureAsync(async ({ releaseDir }) => {
    const zipPath = path.join(releaseDir, 'rate-extension-v2.1.3.zip');
    await assert.rejects(
      () =>
        uploadCwsPackage({
          publisherId: VALID_PUBLISHER_ID,
          extensionId: VALID_EXTENSION_ID,
          accessToken: 'tok-poll',
          zipPath,
          pollIntervalMs: 1,
          maxPollAttempts: 2,
          sleepImpl: async () => {},
          logger: noopLogger(),
          fetchImpl: async (url) => {
            if (url.endsWith(':upload')) {
              return jsonResponse({ uploadState: 'IN_PROGRESS' });
            }
            return jsonResponse({ lastAsyncUploadState: 'IN_PROGRESS' });
          },
        }),
      /remained IN_PROGRESS after 2 poll attempts/
    );

    await assert.rejects(
      () =>
        uploadCwsPackage({
          publisherId: VALID_PUBLISHER_ID,
          extensionId: VALID_EXTENSION_ID,
          accessToken: 'tok-poll',
          zipPath,
          pollIntervalMs: 1,
          maxPollAttempts: 2,
          sleepImpl: async () => {},
          logger: noopLogger(),
          fetchImpl: async (url) => {
            if (url.endsWith(':upload')) {
              return jsonResponse({ uploadState: 'IN_PROGRESS' });
            }
            return jsonResponse({ lastAsyncUploadState: 'NOT_FOUND' });
          },
        }),
      /lastAsyncUploadState=NOT_FOUND/
    );
  });
});

test('OAuth, uploadState, non-JSON, thrown fetch errors, and publish failures redact secrets', async () => {
  await assert.rejects(
    () =>
      exchangeOAuthAccessToken({
        clientId: VALID_ENV.CWS_CLIENT_ID,
        clientSecret: VALID_ENV.CWS_CLIENT_SECRET,
        refreshToken: VALID_ENV.CWS_REFRESH_TOKEN,
        fetchImpl: async () =>
          jsonResponse(
            {
              error: 'invalid_grant',
              error_description: `Bad refresh token ${VALID_ENV.CWS_REFRESH_TOKEN} secret ${VALID_ENV.CWS_CLIENT_SECRET}`,
            },
            400
          ),
      }),
    (err) => {
      assert.match(err.message, /HTTP 400/);
      assert.equal(err.message.includes(VALID_ENV.CWS_REFRESH_TOKEN), false);
      assert.equal(err.message.includes(VALID_ENV.CWS_CLIENT_SECRET), false);
      return true;
    }
  );

  await assert.rejects(
    () =>
      exchangeOAuthAccessToken({
        clientId: VALID_ENV.CWS_CLIENT_ID,
        clientSecret: VALID_ENV.CWS_CLIENT_SECRET,
        refreshToken: VALID_ENV.CWS_REFRESH_TOKEN,
        fetchImpl: async () =>
          new Response(`<html>502 Bad Gateway ${VALID_ENV.CWS_CLIENT_SECRET}</html>`, {
            status: 502,
          }),
      }),
    (err) => {
      assert.match(err.message, /HTTP 502/);
      assert.equal(err.message.includes(VALID_ENV.CWS_CLIENT_SECRET), false);
      return true;
    }
  );

  await withReleaseFixtureAsync(async ({ releaseDir }) => {
    await assert.rejects(
      () =>
        runCwsPublish({
          env: { ...VALID_ENV, PUBLISH_MODE: 'draft' },
          releaseDir,
          logger: noopLogger(),
          fetchImpl: async (url) => {
            if (url === OAUTH_TOKEN_URL) {
              return jsonResponse({ access_token: 'minted-secret-token' });
            }
            throw new Error(
              `network error with minted-secret-token and ${VALID_ENV.CWS_REFRESH_TOKEN}`
            );
          },
        }),
      (err) => {
        assert.match(err.message, /network error/);
        assert.equal(err.message.includes('minted-secret-token'), false);
        assert.equal(err.message.includes(VALID_ENV.CWS_REFRESH_TOKEN), false);
        return true;
      }
    );

    const zipPath = path.join(releaseDir, 'rate-extension-v2.1.3.zip');
    await assert.rejects(
      () =>
        uploadCwsPackage({
          publisherId: VALID_PUBLISHER_ID,
          extensionId: VALID_EXTENSION_ID,
          accessToken: 'tok-leak-check',
          zipPath,
          fetchImpl: async () =>
            jsonResponse({
              itemId: VALID_EXTENSION_ID,
              uploadState: 'FAILED',
            }),
        }),
      /uploadState=FAILED/
    );

    await assert.rejects(
      () =>
        publishCwsPackage({
          publisherId: VALID_PUBLISHER_ID,
          extensionId: VALID_EXTENSION_ID,
          accessToken: 'tok-leak-check',
          fetchImpl: async () =>
            new Response(
              '{"error":{"code":403,"status":"PERMISSION_DENIED","message":"denied for Bearer tok-leak-check"}}',
              { status: 403 }
            ),
        }),
      (err) => {
        assert.match(err.message, /HTTP 403/);
        assert.equal(err.message.includes('tok-leak-check'), false);
        return true;
      }
    );

    await assert.rejects(
      () =>
        publishCwsPackage({
          publisherId: VALID_PUBLISHER_ID,
          extensionId: VALID_EXTENSION_ID,
          accessToken: 'tok-ok',
          fetchImpl: async () =>
            jsonResponse({
              itemId: VALID_EXTENSION_ID,
              state: 'REJECTED',
            }),
        }),
      /unexpected state: REJECTED/
    );
  });
});

test('publish-extension-cws workflow enforces SHA pinning, main-only guard, and no run interpolation', () => {
  const yaml = fs.readFileSync(WORKFLOW_PATH, 'utf8');
  assert.match(yaml, /if:\s*github\.ref == 'refs\/heads\/main'/);
  assert.match(yaml, /persist-credentials:\s*false/);
  assert.match(yaml, /cancel-in-progress:\s*false/);
  assert.match(yaml, /permissions:\s*\n\s*contents:\s*read/);

  const usesRefs = [...yaml.matchAll(/^\s*-?\s*uses:\s*([^\s#]+)/gm)].map(
    (m) => m[1]
  );
  assert.ok(usesRefs.length >= 4);
  for (const ref of usesRefs) {
    assert.match(ref, /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_./-]+@[0-9a-f]{40}$/);
  }

  let inRunBlock = false;
  let runIndent = 0;
  for (const line of yaml.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const indent = line.length - line.trimStart().length;
    if (inRunBlock && indent <= runIndent) inRunBlock = false;
    if (/^(?:-\s+)?run:\s*(?:[|>][-+]?)?\s*$/.test(trimmed)) {
      inRunBlock = true;
      runIndent = indent;
      continue;
    }
    if (/^(?:-\s+)?run:\s*\S/.test(trimmed)) {
      assert.equal(/\$\{\{/.test(trimmed), false, `inline run interpolation: ${trimmed}`);
      continue;
    }
    if (inRunBlock) {
      assert.equal(/\$\{\{/.test(line), false, `run block interpolation: ${line}`);
    }
  }
});
