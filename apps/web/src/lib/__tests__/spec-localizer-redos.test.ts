import assert from 'node:assert/strict';
import {
  detectRearCameraRole,
  formatRearCameraLabel,
  localizeSpecValue,
  localizedSpecValue,
  normalizeStorageExpansion,
} from '../spec-localizer';
import { assertLinearTime } from './timing';

function main() {
  console.warn('🧪 Spec localizer ReDoS hardening suite');

  // Optical zoom localization parity (DOS/Rate#2564)
  assert.equal(localizeSpecValue('2x optical zoom', 'vi'), 'zoom quang 2x');
  assert.equal(localizeSpecValue('2.5x optical zoom', 'vi'), 'zoom quang 2.5x');
  assert.equal(localizeSpecValue('3x optical zoom', 'vi'), 'zoom quang 3x');
  assert.equal(localizeSpecValue('5x optical zoom', 'vi'), 'zoom quang 5x');
  assert.equal(localizeSpecValue('10x optical zoom', 'vi'), 'zoom quang 10x');
  assert.equal(localizeSpecValue('5X   Optical Zoom', 'vi'), 'zoom quang 5X');
  assert.equal(
    localizeSpecValue('12.34x optical zoom', 'vi'),
    'zoom quang 12.34x'
  );
  assert.equal(
    localizeSpecValue(
      '12 MP, f/2.8, (periscope telephoto), 5x optical zoom, OIS',
      'vi'
    ),
    '12 MP, f/2.8, (tiềm vọng tele), zoom quang 5x, chống rung quang học OIS'
  );
  // Values exceeding 3 integer digits must not be partially matched into "zoom quang <tail>".
  assert.equal(
    localizeSpecValue('1234x optical zoom', 'vi'),
    '1234x zoom quang học'
  );

  // 50k adversarial ReDoS guard (growth ratio, DOS/Rate#3117)
  const opticalZoomRe = /(?<!\d)(\d{1,3}(?:\.\d{1,2})?x)\s+optical zoom\b/gi;
  const adversarialInputs: Array<[(count: number) => string, number]> = [
    [(count) => '9'.repeat(count), 50_000],
    [(count) => `5x${' '.repeat(count)}`, 50_000],
    [(count) => ' '.repeat(count), 50_000],
    [(count) => `a${' '.repeat(count)}x`, 50_000],
    [(count) => '-'.repeat(count), 50_000],
    [(count) => '5x '.repeat(count), 15_000],
  ];

  for (const [i, [makeInput, n]] of adversarialInputs.entries()) {
    assertLinearTime(
      `spec localizer on adversarial input ${i}`,
      (count) => {
        const input = makeInput(count);
        return () => {
          opticalZoomRe.lastIndex = 0;
          opticalZoomRe.test(input);
          input.replace(opticalZoomRe, 'zoom quang $1');
          localizeSpecValue(input, 'vi');
          localizedSpecValue(input, 'vi');
          localizeSpecValue(input, 'cs');
          normalizeStorageExpansion(input);
          detectRearCameraRole(input);
          formatRearCameraLabel(2, input, 'vi');
          formatRearCameraLabel(3, input, 'en');
        };
      },
      n
    );
  }

  console.warn('✅ Spec localizer ReDoS hardening suite passed');
}

main();
