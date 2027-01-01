import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(THIS_DIR, '../../..');
const WORKFLOW_PATH = path.join(
  REPO_ROOT,
  '.github/workflows/publish-extension-cws.yml'
);
const DOC_PATH = path.join(REPO_ROOT, 'apps/extension/CHROMEWEBSTORE.md');

const EXPECTED_CWS_SECRETS = [
  'CWS_PUBLISHER_ID',
  'CWS_EXTENSION_ID',
  'CWS_CLIENT_ID',
  'CWS_CLIENT_SECRET',
  'CWS_REFRESH_TOKEN',
];

function extractPublishCwsJobLines(yamlText) {
  const lines = yamlText.split(/\r?\n/);
  let inJobs = false;
  let jobsIndent = -1;
  let inPublishJob = false;
  let jobIndent = -1;
  const jobLines = [];

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const indent = line.length - line.trimStart().length;

    if (!inJobs) {
      if (/^jobs:\s*$/.test(trimmed)) {
        inJobs = true;
        jobsIndent = indent;
      }
      continue;
    }

    if (indent <= jobsIndent) {
      break;
    }

    if (!inPublishJob) {
      if (/^publish-cws:\s*$/.test(trimmed)) {
        inPublishJob = true;
        jobIndent = indent;
      }
      continue;
    }

    if (indent <= jobIndent) {
      break;
    }

    jobLines.push({ indent, trimmed });
  }

  assert.ok(
    inPublishJob && jobLines.length > 0,
    'Expected jobs.publish-cws block in publish-extension-cws.yml'
  );
  return jobLines;
}

test('publish-cws job declares environment: chrome-web-store and keeps main-only if guard', () => {
  const yaml = fs.readFileSync(WORKFLOW_PATH, 'utf8');
  const jobLines = extractPublishCwsJobLines(yaml);
  const topLevelIndent = Math.min(...jobLines.map((l) => l.indent));
  const topLevelEntries = jobLines.filter((l) => l.indent === topLevelIndent);

  const hasEnvironmentString = topLevelEntries.some(
    (l) => l.trimmed === 'environment: chrome-web-store'
  );
  let hasEnvironmentObject = false;
  const envIndex = jobLines.findIndex(
    (l) => l.indent === topLevelIndent && l.trimmed === 'environment:'
  );
  if (envIndex !== -1) {
    for (let i = envIndex + 1; i < jobLines.length; i += 1) {
      if (jobLines[i].indent <= topLevelIndent) break;
      if (jobLines[i].trimmed === 'name: chrome-web-store') {
        hasEnvironmentObject = true;
        break;
      }
    }
  }

  assert.ok(
    hasEnvironmentString || hasEnvironmentObject,
    'publish-cws job must declare environment: chrome-web-store'
  );

  assert.ok(
    topLevelEntries.some(
      (l) => l.trimmed === "if: github.ref == 'refs/heads/main'"
    ),
    "publish-cws job must retain if: github.ref == 'refs/heads/main' as defense-in-depth"
  );

  // Ensure the workflow references all 5 expected CWS_* secrets.
  for (const secretName of EXPECTED_CWS_SECRETS) {
    assert.ok(
      yaml.includes(`secrets.${secretName}`),
      `publish-extension-cws.yml must reference secrets.${secretName}`
    );
  }
});

test('CHROMEWEBSTORE.md documents chrome-web-store environment secrets, not repository secrets', () => {
  const doc = fs.readFileSync(DOC_PATH, 'utf8');

  assert.ok(
    doc.includes(
      '### Required GitHub Environment Secrets (`chrome-web-store`)'
    ),
    'CHROMEWEBSTORE.md must title section 5 secrets as Required GitHub Environment Secrets (`chrome-web-store`)'
  );

  for (const secretName of EXPECTED_CWS_SECRETS) {
    assert.ok(
      doc.includes(`\`${secretName}\``),
      `CHROMEWEBSTORE.md must document ${secretName}`
    );
  }

  assert.equal(
    /required github repository secrets/i.test(doc),
    false,
    'CHROMEWEBSTORE.md must no longer contain "Required GitHub Repository Secrets"'
  );
  assert.equal(
    /as github actions repository secrets/i.test(doc),
    false,
    'CHROMEWEBSTORE.md must no longer contain "as GitHub Actions repository secrets"'
  );

  assert.match(
    doc,
    /Store all 5 values above as `chrome-web-store` GitHub Environment secrets \(NOT repository secrets\)/i,
    'OAuth setup step 6 must instruct storing all 5 values as chrome-web-store environment secrets'
  );

  assert.match(
    doc,
    /`chrome-web-store` GitHub Environment already enforces a `main`-only deployment branch policy/i,
    'Running the Workflow item 3 must document the main-only branch policy on chrome-web-store'
  );
});
