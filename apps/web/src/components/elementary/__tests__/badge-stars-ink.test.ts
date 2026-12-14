/**
 * A star rating inside a badge takes the badge's ink (DOS/Rate#2415). The expert
 * badge keeps its light tint in the dark theme, so the page ink (near white in
 * dark mode) on it measured 1.06:1 on /vps-hosting and /internet-telecom.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const styleDir = join(here, '../../../app/style/scss');
const tailwindCss = readFileSync(join(styleDir, '..', 'tailwind.css'), 'utf8');
const custom = readFileSync(join(styleDir, '_custom.scss'), 'utf8');
const versusExpertBadge = readFileSync(
  join(here, '../../compare/versus-expert-badge.css'),
  'utf8'
);

function luminance(hex: string): number {
  const channel = (i: number) => {
    const c = Number.parseInt(hex.slice(1 + i * 2, 3 + i * 2), 16) / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * channel(0) + 0.7152 * channel(1) + 0.0722 * channel(2);
}
function contrast(a: string, b: string): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi! + 0.05) / (lo! + 0.05);
}

// 1. The value inherits the badge ink, after the page-ink default.
const defaultRule = custom.indexOf('.rate-stars-value {');
const badgeRule = custom.search(
  /\.rate-badge-stars \.rate-stars-value\s*\{\s*color:\s*inherit;/
);
assert.ok(defaultRule >= 0, 'the default .rate-stars-value rule exists');
assert.ok(
  badgeRule > defaultRule,
  'a rating inside a badge inherits the badge ink, declared after the page-ink default'
);
assert.match(
  versusExpertBadge,
  /\.rate-score-badge-expert \.rate-stars-value\s*\{\s*color:\s*inherit;/,
  'an expert scoreboard badge rating inherits the badge ink (versus-expert-badge.css)'
);

// 2. The expert badge's own ink clears 4.5:1 on its ground; the page's dark ink does not.
const block =
  versusExpertBadge.match(/\.rate-score-badge-expert\s*\{([^}]*)\}/)?.[1] ?? '';
const ink = block.match(/\bcolor:\s*(#[0-9a-f]{6})/i)?.[1];
const ground = block.match(/background-color:\s*(#[0-9a-f]{6})/i)?.[1];
assert.ok(ink && ground, 'the expert badge declares a literal ink and ground');
assert.ok(
  contrast(ink!, ground!) >= 4.5,
  `expert badge ink ${ink} on ${ground} must reach 4.5:1`
);
assert.ok(
  contrast('#f8fafc', ground!) < 3,
  'the dark-theme page ink on the badge ground is the failure the rule prevents'
);

// 3. Dark theme overrides .rate-score-badge-expert with semantic dark tokens (DOS/Rate#3397, #4046).
assert.match(
  versusExpertBadge,
  /:root\[data-bs-theme='dark'\]\s+\.rate-score-badge-expert\s*\{[\s\S]*?color:\s*var\(--rate-ink-expert\);[\s\S]*?background-color:\s*var\(--rate-score-expert-bg\);/,
  'dark theme must style .rate-score-badge-expert with dark expert ink and background tokens'
);

// 4. Borderless inline .rate-expert-stars and role icon chip tokens (DOS/Rate#3838).
assert.match(
  tailwindCss,
  /\.rate-expert-stars\s*\{[\s\S]*?display:\s*inline-flex;[\s\S]*?padding:\s*0;[\s\S]*?background-color:\s*transparent;[\s\S]*?border:\s*0;/,
  'tailwind.css must define .rate-expert-stars as borderless transparent inline-flex'
);
assert.match(
  tailwindCss,
  /\.rate-role-ico\.is-user\s*\{[\s\S]*?color:\s*var\(--rate-ink-success\);[\s\S]*?\.rate-role-ico\.is-expert\s*\{[\s\S]*?color:\s*var\(--rate-ink-expert\);[\s\S]*?\.rate-role-ico\.is-muted\s*\{[\s\S]*?color:\s*var\(--rate-fg-muted\);/,
  'tailwind.css must style .rate-role-ico for user, expert, and muted states'
);
assert.match(
  tailwindCss,
  /:root\[data-bs-theme='dark'\]\s*\.rate-expert-stars[\s\S]*?background-color:\s*transparent;[\s\S]*?border:\s*0;/,
  'tailwind.css must keep .rate-expert-stars borderless and transparent in dark mode'
);

console.warn('badge stars ink suite passed');
