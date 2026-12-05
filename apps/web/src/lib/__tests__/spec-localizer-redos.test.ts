import assert from 'node:assert/strict';
import {
  localizeSpecValue,
  localizedSpecValue,
  normalizeStorageExpansion,
} from '../spec-localizer';
import { timeBest } from './timing';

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

  // 50k adversarial ReDoS timing guard (< 50 ms)
  const opticalZoomRe = /(?<!\d)(\d{1,3}(?:\.\d{1,2})?x)\s+optical zoom\b/gi;
  const adversarialInputs = [
    '9'.repeat(50_000),
    `5x${' '.repeat(50_000)}`,
    ' '.repeat(50_000),
    `a${' '.repeat(50_000)}x`,
    '-'.repeat(50_000),
    '5x '.repeat(15_000),
  ];

  for (const input of adversarialInputs) {
    const elapsedMs = timeBest(() => {
      opticalZoomRe.lastIndex = 0;
      opticalZoomRe.test(input);
      input.replace(opticalZoomRe, 'zoom quang $1');
      localizeSpecValue(input, 'vi');
      localizedSpecValue(input, 'vi');
      localizeSpecValue(input, 'cs');
      normalizeStorageExpansion(input);
    }, 50).ms;
    assert.ok(
      elapsedMs < 50,
      `Expected < 50 ms on 50k adversarial spec input, got ${elapsedMs.toFixed(2)} ms`
    );
  }

  console.warn('✅ Spec localizer ReDoS hardening suite passed');
}

main();
