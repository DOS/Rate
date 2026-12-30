import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type {
  FullResult,
  TestCase,
  TestResult,
} from '@playwright/test/reporter';
import PerfBudgetReporter, {
  PERF_BUDGET_ANNOTATION,
  escapeWorkflowCommandData,
} from '../../../e2e/perf-budget-reporter';

function captureRun(
  annotations: Array<{ type: string; description?: unknown }>,
  envOverrides: { GITHUB_ACTIONS?: string; GITHUB_STEP_SUMMARY?: string } = {}
) {
  const prevActions = process.env.GITHUB_ACTIONS;
  const prevSummary = process.env.GITHUB_STEP_SUMMARY;
  const origWrite = process.stdout.write.bind(process.stdout);
  const chunks: string[] = [];

  if (envOverrides.GITHUB_ACTIONS === undefined) {
    delete process.env.GITHUB_ACTIONS;
  } else {
    process.env.GITHUB_ACTIONS = envOverrides.GITHUB_ACTIONS;
  }
  if (envOverrides.GITHUB_STEP_SUMMARY === undefined) {
    delete process.env.GITHUB_STEP_SUMMARY;
  } else {
    process.env.GITHUB_STEP_SUMMARY = envOverrides.GITHUB_STEP_SUMMARY;
  }

  process.stdout.write = ((chunk: string | Uint8Array) => {
    chunks.push(typeof chunk === 'string' ? chunk : chunk.toString());
    return true;
  }) as typeof process.stdout.write;

  try {
    const reporter = new PerfBudgetReporter();
    reporter.onTestEnd(
      { id: 'test-1' } as TestCase,
      { annotations } as TestResult
    );
    reporter.onEnd({ status: 'passed' } as FullResult);
  } finally {
    process.stdout.write = origWrite;
    if (prevActions === undefined) delete process.env.GITHUB_ACTIONS;
    else process.env.GITHUB_ACTIONS = prevActions;
    if (prevSummary === undefined) delete process.env.GITHUB_STEP_SUMMARY;
    else process.env.GITHUB_STEP_SUMMARY = prevSummary;
  }

  return chunks.join('');
}

describe('escapeWorkflowCommandData', () => {
  it('escapes %, CR, and LF in the required order without double-escaping', () => {
    assert.equal(escapeWorkflowCommandData('100%'), '100%25');
    assert.equal(
      escapeWorkflowCommandData('a\r\n::error::injected%0A'),
      'a%0D%0A::error::injected%250A'
    );
  });
});

describe('PerfBudgetReporter', () => {
  it('escapes workflow command chars in warning output when GITHUB_ACTIONS is set', () => {
    const output = captureRun(
      [
        {
          type: PERF_BUDGET_ANNOTATION,
          description: JSON.stringify({
            page: 'home\n::error::injected\r%0A100%|pipe',
            kind: 'js\r\n::set-output name=x::1',
            total: 9900,
            budget: 10000,
          }),
        },
      ],
      { GITHUB_ACTIONS: 'true' }
    );

    const warningMarker = '::warning title=Perf budget headroom::';
    const warningStart = output.indexOf(warningMarker);
    assert.ok(warningStart >= 0, 'expected a ::warning line in stdout');

    const afterWarning = output.slice(warningStart + warningMarker.length);
    const warningLines = afterWarning.trimEnd().split('\n');
    assert.equal(
      warningLines.length,
      1,
      'warning payload must remain on a single line'
    );
    const payload = warningLines[0] ?? '';
    assert.ok(payload.length > 0, 'expected non-empty warning payload');
    assert.ok(
      output.includes(
        '| home ::error::injected %0A100%\\|pipe | js ::set-output name=x::1 |'
      ),
      'table cells must strip newlines and escape pipes without percent-encoding'
    );
    assert.ok(payload.includes('home%0A::error::injected%0D%250A100%25|pipe'));
    assert.ok(payload.includes('js%0D%0A::set-output name=x::1'));
    assert.ok(payload.includes('(1.0%25) headroom left, under 3%25'));
    assert.ok(!payload.includes('\r'));
    assert.ok(!payload.includes('\n'));
    assert.doesNotMatch(output, /^::error::/m);
    assert.doesNotMatch(output, /^::set-output/m);
  });

  it('ignores malformed, non-object, and non-finite annotation entries', () => {
    const malformed: Array<{ type: string; description?: unknown }> = [
      {
        type: 'other',
        description: JSON.stringify({
          page: 'p',
          kind: 'js',
          total: 10,
          budget: 10,
        }),
      },
      { type: PERF_BUDGET_ANNOTATION },
      { type: PERF_BUDGET_ANNOTATION, description: '' },
      { type: PERF_BUDGET_ANNOTATION, description: 42 },
      { type: PERF_BUDGET_ANNOTATION, description: '{not-json' },
      { type: PERF_BUDGET_ANNOTATION, description: 'null' },
      { type: PERF_BUDGET_ANNOTATION, description: '[]' },
      { type: PERF_BUDGET_ANNOTATION, description: '"hello"' },
      {
        type: PERF_BUDGET_ANNOTATION,
        description: JSON.stringify({
          page: 123,
          kind: 'js',
          total: 10,
          budget: 100,
        }),
      },
      {
        type: PERF_BUDGET_ANNOTATION,
        description: JSON.stringify({
          page: 'bad-kind',
          kind: null,
          total: 10,
          budget: 100,
        }),
      },
      {
        type: PERF_BUDGET_ANNOTATION,
        description: JSON.stringify({
          page: 'str-total',
          kind: 'js',
          total: '10',
          budget: 100,
        }),
      },
      {
        type: PERF_BUDGET_ANNOTATION,
        description: JSON.stringify({
          page: 'missing-budget',
          kind: 'js',
          total: 10,
        }),
      },
      {
        type: PERF_BUDGET_ANNOTATION,
        description:
          '{"page":"inf-total","kind":"js","total":1e309,"budget":100}',
      },
      {
        type: PERF_BUDGET_ANNOTATION,
        description:
          '{"page":"neg-inf-budget","kind":"js","total":10,"budget":-1e309}',
      },
    ];

    assert.equal(captureRun(malformed, { GITHUB_ACTIONS: 'true' }), '');

    const valid = {
      type: PERF_BUDGET_ANNOTATION,
      description: JSON.stringify({
        page: 'product',
        kind: 'css',
        total: 980,
        budget: 1000,
      }),
    };
    const mixedOutput = captureRun([...malformed, valid], {
      GITHUB_ACTIONS: 'true',
    });
    assert.ok(mixedOutput.includes('| product | css |'));
    assert.ok(!mixedOutput.includes('bad-kind'));
    assert.ok(!mixedOutput.includes('str-total'));
    assert.ok(!mixedOutput.includes('inf-total'));
    assert.ok(!mixedOutput.includes('neg-inf-budget'));
    assert.ok(
      mixedOutput.includes(
        '::warning title=Perf budget headroom::product css: 1.0 KB of 1.0 KB, 0.0 KB (2.0%25) headroom left, under 3%25'
      )
    );
  });
});
