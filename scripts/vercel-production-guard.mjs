#!/usr/bin/env node
// Runs before the Vercel build (vercel.json buildCommand). A production build is
// allowed only when:
//   1. Vercel's Git integration built it from DOS/Rate `main`, OR
//   2. GitHub Actions built a prebuilt production artifact from DOS/Rate
//      `refs/heads/main` on a `push` or `workflow_dispatch` event with the
//      explicit CI marker `RATE_PREBUILT_PROD_CI=1` (DOS/Rate#4141).
// Everything else, such as `vercel deploy --prod` or `vercel build --prod` from
// a laptop or an agent, pull_request workflows, forks, or promoting a dev
// preview into production (which rebuilds), fails here.
// Rollback and `vercel promote` of an existing production deployment do not
// rebuild, so they still work. See Docs/Resources/RELEASE.md.

import { pathToFileURL } from 'node:url';

const PRODUCTION_REPO = { owner: 'dos', slug: 'rate', ref: 'main' };
const CI_PREBUILT_PRODUCTION = {
  repository: 'DOS/Rate',
  ref: 'refs/heads/main',
  events: new Set(['push', 'workflow_dispatch']),
};

function isAuthorizedCiPrebuiltProduction(env) {
  return (
    env.GITHUB_ACTIONS === 'true' &&
    env.GITHUB_REPOSITORY === CI_PREBUILT_PRODUCTION.repository &&
    env.GITHUB_REF === CI_PREBUILT_PRODUCTION.ref &&
    CI_PREBUILT_PRODUCTION.events.has(env.GITHUB_EVENT_NAME ?? '') &&
    env.RATE_PREBUILT_PROD_CI === '1' &&
    !env.VERCEL_GIT_PROVIDER &&
    !env.VERCEL_GIT_COMMIT_REF
  );
}

// `onVercel` comes from the --vercel flag that vercel.json passes, because the
// VERCEL variable itself is missing when system env exposure is turned off.
export function checkProductionBuild(env, { onVercel = false } = {}) {
  // Outside Vercel (local dev, GitHub Actions CI) the guard does not apply.
  if (!onVercel && env.VERCEL !== '1')
    return { ok: true, reason: 'not a Vercel build' };

  const target = env.VERCEL_ENV;
  // Fail closed: a Vercel build that hides its environment could be production.
  if (!target) {
    return {
      ok: false,
      reason: 'VERCEL_ENV is not exposed, so the build target is unknown',
    };
  }
  if (target !== 'production') return { ok: true, reason: `${target} build` };

  const provider = env.VERCEL_GIT_PROVIDER ?? '';
  const owner = (env.VERCEL_GIT_REPO_OWNER ?? '').toLowerCase();
  const slug = (env.VERCEL_GIT_REPO_SLUG ?? '').toLowerCase();
  const ref = env.VERCEL_GIT_COMMIT_REF ?? '';
  if (
    provider === 'github' &&
    owner === PRODUCTION_REPO.owner &&
    slug === PRODUCTION_REPO.slug &&
    ref === PRODUCTION_REPO.ref
  ) {
    return { ok: true, reason: 'production build from DOS/Rate main' };
  }
  if (isAuthorizedCiPrebuiltProduction(env)) {
    return {
      ok: true,
      reason: 'CI prebuilt production build from DOS/Rate main',
    };
  }
  return {
    ok: false,
    reason:
      `production builds must come from the Git integration or authorized ` +
      `GitHub Actions prebuilt workflow on DOS/Rate main ` +
      `(got provider='${provider}', repo='${owner}/${slug}', ref='${ref}', ` +
      `ci='${env.GITHUB_ACTIONS ?? ''}', ghRepo='${env.GITHUB_REPOSITORY ?? ''}', ` +
      `ghRef='${env.GITHUB_REF ?? ''}', ghEvent='${env.GITHUB_EVENT_NAME ?? ''}', ` +
      `prebuiltCi='${env.RATE_PREBUILT_PROD_CI ?? ''}')`,
  };
}

// `--vercel` forces the check even if entry detection misses (for example a
// symlinked build directory), so the guard never silently skips on Vercel.
if (
  process.argv.includes('--vercel') ||
  import.meta.url === pathToFileURL(process.argv[1] ?? '').href
) {
  const env = process.env;
  const result = checkProductionBuild(env, {
    onVercel: process.argv.includes('--vercel'),
  });
  // Non-secret build metadata only.
  console.log(
    `[production-guard] VERCEL_ENV=${env.VERCEL_ENV ?? ''} ` +
      `git=${env.VERCEL_GIT_PROVIDER ?? ''}:${env.VERCEL_GIT_REPO_OWNER ?? ''}/` +
      `${env.VERCEL_GIT_REPO_SLUG ?? ''}@${env.VERCEL_GIT_COMMIT_REF ?? ''} ` +
      `ci=${env.GITHUB_ACTIONS ?? ''}:${env.GITHUB_REPOSITORY ?? ''}@${env.GITHUB_REF ?? ''} ` +
      `event=${env.GITHUB_EVENT_NAME ?? ''} prebuilt=${env.RATE_PREBUILT_PROD_CI ?? ''} -> ${result.reason}`
  );
  if (!result.ok) {
    console.error(
      '[production-guard] Refusing to build. Merge the dev to main promotion PR instead; ' +
        'see Docs/Resources/RELEASE.md.'
    );
    process.exit(1);
  }
}
