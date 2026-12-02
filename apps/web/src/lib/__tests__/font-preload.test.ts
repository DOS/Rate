import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// DOS/Rate#2236: the 48 KB Inter Latin preload competed with the render-blocking
// stylesheets, so the first paint of every page waited for it on a slow connection.
// Only the small Vietnamese face may still be preloaded.
const here = path.dirname(fileURLToPath(import.meta.url));
const src = fs.readFileSync(path.join(here, '../fonts.ts'), 'utf8');

const faces = [
  ...src.matchAll(/export const (font\w+) = localFont\(\{([\s\S]*?)\n\}\);/g),
].map((m) => ({ name: m[1]!, body: m[2]! }));
assert.ok(faces.length >= 7, `found ${faces.length} font faces`);

const preloaded = faces
  .filter((face) => !/preload:\s*false/.test(face.body))
  .map((face) => face.name);
assert.deepEqual(
  preloaded,
  ['fontInterVietnamese'],
  'only the Vietnamese Inter face is preloaded'
);

// Text still paints at once: every face swaps, and the face that ends the stack carries
// the Arial-matched fallback, so the swap does not move anything.
for (const face of faces) {
  assert.match(face.body, /display:\s*'swap'/, `${face.name} swaps`);
}
const latin = faces.find((face) => face.name === 'fontInter')!;
assert.match(latin.body, /adjustFontFallback:\s*'Arial'/);

console.log('font-preload tests passed');
