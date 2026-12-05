import type { Reporter, TestCase, TestResult } from '@playwright/test/reporter';
// TEMPORARY (DOS/Rate#2838): print perf-diag annotations as workflow notices.
class DiagReporter implements Reporter {
  onTestEnd(_t: TestCase, r: TestResult) {
    for (const a of r.annotations) {
      if (a.type === 'perf-diag' && a.description) {
        process.stdout.write(`\n::notice title=perf-diag::${a.description.replace(/\r?\n/g, ' ').replace(/%/g, '%25').slice(0, 3800)}\n`);
      }
    }
  }
}
export default DiagReporter;
