import { appendFileSync } from 'node:fs';
import type {
  FullResult,
  Reporter,
  TestCase,
  TestResult,
} from '@playwright/test/reporter';

// DOS/Rate#2833: one headroom table per run, pass or fail, and a warning for
// a page with less than 3% of a budget left. Tests run on several workers, so
// the numbers come back here as annotations and are put together once, at the
// end. The warning is a `::warning` line on this process's stdout, which is
// the step's own log, so GitHub turns it into an annotation; a worker's
// stdout would not reach it.
export const PERF_BUDGET_ANNOTATION = 'perf-budget';
const HEADROOM_WARN = 0.03;
const KB = 1024;
const KINDS = ['html', 'js', 'css', 'prefetch'];

type Row = { page: string; kind: string; total: number; budget: number };

class PerfBudgetReporter implements Reporter {
  // The last attempt of each test wins, so a retry does not list a page twice.
  private readonly rows = new Map<string, Row[]>();

  onTestEnd(test: TestCase, result: TestResult) {
    const rows: Row[] = [];
    for (const a of result.annotations) {
      if (a.type !== PERF_BUDGET_ANNOTATION || !a.description) continue;
      try {
        rows.push(JSON.parse(a.description) as Row);
      } catch {
        // A malformed annotation is not worth failing a run over.
      }
    }
    if (rows.length > 0) this.rows.set(test.id, rows);
  }

  onEnd(_result: FullResult) {
    const rows = [...this.rows.values()].flat();
    if (rows.length === 0) return;
    rows.sort(
      (a, b) =>
        a.page.localeCompare(b.page) ||
        KINDS.indexOf(a.kind) - KINDS.indexOf(b.kind)
    );
    const lines = [
      '#### Perf budget headroom',
      '',
      '| page | kind | size | budget | headroom | headroom % |',
      '| --- | --- | ---: | ---: | ---: | ---: |',
    ];
    const warnings: string[] = [];
    for (const { page, kind, total, budget } of rows) {
      const room = budget - total;
      const pct = budget > 0 ? (room / budget) * 100 : 100;
      const low = budget > 0 && room / budget < HEADROOM_WARN;
      lines.push(
        `| ${page} | ${kind} | ${(total / KB).toFixed(1)} KB | ${(budget / KB).toFixed(1)} KB | ${(room / KB).toFixed(1)} KB | ${pct.toFixed(1)}%${low ? ' ⚠️' : ''} |`
      );
      if (low) {
        warnings.push(
          `${page} ${kind}: ${(total / KB).toFixed(1)} KB of ${(budget / KB).toFixed(1)} KB, ${(room / KB).toFixed(1)} KB (${pct.toFixed(1)}%) headroom left, under ${HEADROOM_WARN * 100}%`
        );
      }
    }
    const table = `${lines.join('\n')}\n\n`;
    process.stdout.write(`\n${table}`);
    const summaryFile = process.env.GITHUB_STEP_SUMMARY;
    if (summaryFile) appendFileSync(summaryFile, table);
    if (process.env.GITHUB_ACTIONS) {
      for (const message of warnings) {
        process.stdout.write(
          `\n::warning title=Perf budget headroom::${message}\n`
        );
      }
    }
  }
}

export default PerfBudgetReporter;
