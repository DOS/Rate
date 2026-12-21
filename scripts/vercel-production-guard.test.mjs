import assert from 'node:assert/strict';
import test from 'node:test';

import { checkProductionBuild } from './vercel-production-guard.mjs';

const gitMain = {
  VERCEL: '1',
  VERCEL_ENV: 'production',
  VERCEL_GIT_PROVIDER: 'github',
  VERCEL_GIT_REPO_OWNER: 'DOS',
  VERCEL_GIT_REPO_SLUG: 'Rate',
  VERCEL_GIT_COMMIT_REF: 'main',
};

const ciPrebuiltMain = {
  VERCEL_ENV: 'production',
  GITHUB_ACTIONS: 'true',
  GITHUB_REPOSITORY: 'DOS/Rate',
  GITHUB_REF: 'refs/heads/main',
  GITHUB_EVENT_NAME: 'push',
  RATE_PREBUILT_PROD_CI: '1',
};

test('allows builds outside Vercel', () => {
  assert.equal(checkProductionBuild({}).ok, true);
});

test('allows preview builds from any source', () => {
  assert.equal(
    checkProductionBuild({ VERCEL: '1', VERCEL_ENV: 'preview' }).ok,
    true
  );
});

test('allows a Git integration production build from DOS/Rate main', () => {
  assert.equal(checkProductionBuild(gitMain).ok, true);
});

test('allows a CI prebuilt production build from DOS/Rate main on push', () => {
  const res = checkProductionBuild(ciPrebuiltMain, { onVercel: true });
  assert.equal(res.ok, true);
  assert.match(res.reason, /CI prebuilt production build/);
});

test('allows a CI prebuilt production build from DOS/Rate main on workflow_dispatch', () => {
  const res = checkProductionBuild(
    { ...ciPrebuiltMain, GITHUB_EVENT_NAME: 'workflow_dispatch' },
    { onVercel: true }
  );
  assert.equal(res.ok, true);
});

test('blocks a CLI production build with no Git metadata', () => {
  assert.equal(
    checkProductionBuild({ VERCEL: '1', VERCEL_ENV: 'production' }).ok,
    false
  );
});

test('blocks a local build that only sets RATE_PREBUILT_PROD_CI=1', () => {
  assert.equal(
    checkProductionBuild(
      { VERCEL_ENV: 'production', RATE_PREBUILT_PROD_CI: '1' },
      { onVercel: true }
    ).ok,
    false
  );
});

test('blocks CI production builds without the explicit RATE_PREBUILT_PROD_CI marker', () => {
  const { RATE_PREBUILT_PROD_CI: _unused, ...withoutMarker } = ciPrebuiltMain;
  assert.equal(
    checkProductionBuild(withoutMarker, { onVercel: true }).ok,
    false
  );
  assert.equal(
    checkProductionBuild(
      { ...ciPrebuiltMain, RATE_PREBUILT_PROD_CI: 'true' },
      { onVercel: true }
    ).ok,
    false
  );
});

test('blocks CI prebuilt production builds on pull_request or untrusted events', () => {
  for (const eventName of [
    'pull_request',
    'pull_request_target',
    'schedule',
    '',
  ]) {
    assert.equal(
      checkProductionBuild(
        { ...ciPrebuiltMain, GITHUB_EVENT_NAME: eventName },
        { onVercel: true }
      ).ok,
      false,
      `event=${eventName} must be blocked`
    );
  }
});

test('blocks CI prebuilt production builds on non-main refs', () => {
  for (const ref of [
    'refs/heads/dev',
    'refs/tags/main',
    'refs/pull/1/merge',
    'main',
    '',
  ]) {
    assert.equal(
      checkProductionBuild(
        { ...ciPrebuiltMain, GITHUB_REF: ref },
        { onVercel: true }
      ).ok,
      false,
      `ref=${ref} must be blocked`
    );
  }
});

test('blocks CI prebuilt production builds from forks or non-canonical repos', () => {
  for (const repo of ['someone/Rate', 'DOS/Rate-Fork', 'dos/rate', '']) {
    assert.equal(
      checkProductionBuild(
        { ...ciPrebuiltMain, GITHUB_REPOSITORY: repo },
        { onVercel: true }
      ).ok,
      false,
      `repo=${repo} must be blocked`
    );
  }
});

test('blocks CI prebuilt bypass when Vercel Git metadata is present for a non-main build', () => {
  assert.equal(
    checkProductionBuild(
      {
        ...ciPrebuiltMain,
        VERCEL: '1',
        VERCEL_GIT_PROVIDER: 'github',
        VERCEL_GIT_REPO_OWNER: 'DOS',
        VERCEL_GIT_REPO_SLUG: 'Rate',
        VERCEL_GIT_COMMIT_REF: 'dev',
      },
      { onVercel: true }
    ).ok,
    false
  );
});

test('blocks a production build from dev', () => {
  assert.equal(
    checkProductionBuild({ ...gitMain, VERCEL_GIT_COMMIT_REF: 'dev' }).ok,
    false
  );
});

test('blocks a production build from a fork', () => {
  assert.equal(
    checkProductionBuild({ ...gitMain, VERCEL_GIT_REPO_OWNER: 'someone' }).ok,
    false
  );
});

test('fails closed when Vercel hides VERCEL_ENV', () => {
  assert.equal(checkProductionBuild({ VERCEL: '1' }).ok, false);
  const { VERCEL_ENV: _unused, ...ciWithoutEnv } = ciPrebuiltMain;
  assert.equal(
    checkProductionBuild(ciWithoutEnv, { onVercel: true }).ok,
    false
  );
});

test('fails closed on Vercel when no system variables are exposed', () => {
  assert.equal(checkProductionBuild({}, { onVercel: true }).ok, false);
});
