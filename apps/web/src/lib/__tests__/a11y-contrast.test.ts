import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

// DOS/Rate#2301, #2305, #2309: contrast and reflow guards on the source.
const read = (rel: string) =>
  readFileSync(new URL(rel, import.meta.url), 'utf8');

function lum(hex: string): number {
  const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));
  const f = (c: number) => {
    const s = c / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * f(r!) + 0.7152 * f(g!) + 0.0722 * f(b!);
}
const ratio = (a: string, b: string) => {
  const [hi, lo] = [lum(a), lum(b)].sort((x, y) => y - x);
  return (hi! + 0.05) / (lo! + 0.05);
};

// The expert role label follows the theme's expert ink, not a fixed dark-mode tint.
const product = read('../../app/style/scss/_product.scss');
const roleBlock = product.slice(product.indexOf('.rate-pdv-score-role {'));
assert.match(
  roleBlock,
  /&\.is-expert\s*\{\s*color:\s*var\(--rate-ink-expert\)/
);
assert.equal(/color:\s*#a5b4fc/.test(roleBlock.slice(0, 600)), false);
// Light value of the token on the light card background.
assert.ok(ratio('#4f46e5', '#f2f5f9') >= 4.5);

// Every stop of the rank 3 gradient carries white text at 4.5:1.
const board = read('../../components/leaderboard/LeaderboardExplorer.tsx');
const m = board.match(
  /linear-gradient\(135deg, (#[0-9a-f]{6}) 0%, (#[0-9a-f]{6}) 100%\)',\s*color: '#ffffff'/
);
assert.ok(m, 'rank 3 badge has a white-on-gradient style');
for (const stop of [m![1]!, m![2]!]) {
  assert.ok(ratio('#ffffff', stop) >= 4.5, `${stop} under white text`);
}

// The chain sort control may shrink to the card width.
const chain = read('../../components/item/ChainBranchesSection.tsx');
const sel = chain.slice(chain.indexOf('id="chain-branches-sort-select"'));
assert.match(sel.slice(0, 400), /max-w-full min-w-0/);

console.log('✅ a11y-contrast passed');
