import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const webSrcDir = join(here, '../../..');

// Only intentional aria-hidden 1-2 char brand monogram icon tiles inside
// 16px-20px squares are allowed below 12px (0.75rem).
const ALLOWED_EXCEPTIONS = new Map<string, readonly string[]>([
  [
    'components/elementary/StoreBadge.tsx',
    ['text-[9px]', 'text-[9px]', 'text-[10px]'],
  ],
]);

const CSS_FONT_SIZE_RE = /font-size\s*:\s*([0-9]*\.?[0-9]+)(px|rem)/gi;
const TW_TEXT_SIZE_RE = /text-\[([0-9]*\.?[0-9]+)(px|rem)\]/gi;
const JS_FONT_SIZE_RE =
  /\bfontSize\s*[:=]\s*\{?\s*['"]?([0-9]*\.?[0-9]+)(px|rem)?/g;

function collectSourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (
      entry.name === 'node_modules' ||
      entry.name === '.next' ||
      entry.name === '__tests__'
    ) {
      continue;
    }
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...collectSourceFiles(full));
    } else if (/\.(tsx?|css|scss)$/.test(entry.name)) {
      out.push(full);
    }
  }
  return out;
}

function toPx(value: number, unit: string): number {
  return unit.toLowerCase() === 'rem' ? value * 16 : value;
}

function findSub12pxHits(content: string): string[] {
  const hits: string[] = [];

  for (const re of [CSS_FONT_SIZE_RE, TW_TEXT_SIZE_RE, JS_FONT_SIZE_RE]) {
    re.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = re.exec(content)) !== null) {
      const value = Number.parseFloat(match[1] ?? '');
      const unit = match[2] ?? 'px';
      if (Number.isFinite(value) && toPx(value, unit) < 12) {
        hits.push(match[0]);
      }
    }
  }

  return hits;
}

describe('minimum 12px font size floor (DOS/Rate#6922)', () => {
  it('keeps all web source font sizes >= 12px (0.75rem) outside StoreBadge monogram tiles', () => {
    const violations: string[] = [];

    for (const filePath of collectSourceFiles(webSrcDir).sort()) {
      const rel = relative(webSrcDir, filePath).replace(/\\/g, '/');
      const hits = findSub12pxHits(readFileSync(filePath, 'utf8'));
      if (hits.length === 0) continue;

      const allowed = ALLOWED_EXCEPTIONS.get(rel);
      if (allowed) {
        const actualSorted = [...hits].sort();
        const allowedSorted = [...allowed].sort();
        assert.deepEqual(
          actualSorted,
          allowedSorted,
          `${rel} micro-text exception list drifted: got ${actualSorted.join(', ')}`
        );
        continue;
      }

      violations.push(`${rel}: ${hits.join(', ')}`);
    }

    assert.deepEqual(
      violations,
      [],
      `Found sub-12px font sizes outside documented exceptions:\n${violations.join('\n')}`
    );
  });

  it('documents the StoreBadge monogram exception clearly and keeps paired labels >= 12px', () => {
    const src = readFileSync(
      join(webSrcDir, 'components/elementary/StoreBadge.tsx'),
      'utf8'
    );
    assert.match(src, /Intentional micro-text exception \(DOS\/Rate#6922\)/);
    assert.match(src, /aria-hidden="true"/);
    assert.match(
      src,
      /resolvedSize === 'sm' \? 'text-\[13px\]' : 'text-\[12px\]'/
    );
  });

  it('catches braced JSX fontSize, CSS rem/px, and Tailwind sub-12px classes without stripping strings', () => {
    const fixture = [
      "const route = '/api/v1/rate/*';",
      '<text fontSize={10} />',
      '<span className="text-[11px] text-[12px]" />',
      'a { font-size: 0.6875rem; font-size: 0.75rem; }',
      'const ok = { fontSize: 12 };',
      'const end = "*/";',
    ].join('\n');
    assert.deepEqual(findSub12pxHits(fixture), [
      'font-size: 0.6875rem',
      'text-[11px]',
      'fontSize={10',
    ]);
  });
});
