import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

const footerTopSrc = readFileSync(
  new URL('../footer-top.tsx', import.meta.url),
  'utf8'
);
const tailwindCssSrc = readFileSync(
  new URL('../../../style/tailwind.css', import.meta.url),
  'utf8'
);

test('footer-top renders 1 heading line with bannerTitle inside .ft-cta-main', () => {
  const mainMatch = footerTopSrc.match(
    /<div className="ft-cta-main">([\s\S]*?)<\/div>/
  );
  assert.ok(mainMatch, 'footer-top.tsx must render a .ft-cta-main container');
  const mainBody = mainMatch[1] ?? '';

  assert.match(
    mainBody,
    /<h2 id="rate-footer-cta-title" className="ft-cta-title">\s*\{tFooter\('bannerTitle'\)\}\s*<\/h2>/,
    '.ft-cta-main must render the h2 heading using tFooter("bannerTitle")'
  );
  assert.doesNotMatch(
    mainBody,
    /<(span|p)\b/,
    '.ft-cta-main must not render redundant span or p elements alongside h2'
  );
});

test('footer-top omits redundant bannerBadge/ft-eyebrow and bannerDesc/ft-cta-desc', () => {
  assert.doesNotMatch(footerTopSrc, /bannerBadge/);
  assert.doesNotMatch(footerTopSrc, /ft-eyebrow/);
  assert.doesNotMatch(footerTopSrc, /bannerDesc/);
  assert.doesNotMatch(footerTopSrc, /ft-cta-desc/);
});

test('footer-top keeps existing CTA buttons and links intact', () => {
  for (const href of ['/inspect', '/compare', '/watchlist', '/developers']) {
    assert.ok(
      footerTopSrc.includes(`href="${href}"`),
      `footer-top.tsx must keep CTA link href="${href}"`
    );
  }
});

test('footer-top contains zero Unicode em-dashes or en-dashes', () => {
  assert.doesNotMatch(
    footerTopSrc,
    /[\u2013\u2014]/,
    'footer-top.tsx must use ASCII hyphens instead of Unicode en/em-dashes'
  );
});

test('tailwind.css omits dead .ft-eyebrow and .ft-cta-desc rules and resets .ft-cta-title margin', () => {
  assert.doesNotMatch(tailwindCssSrc, /\.ft-eyebrow\b/);
  assert.doesNotMatch(tailwindCssSrc, /\.ft-cta-desc\b/);
  assert.match(
    tailwindCssSrc,
    /\.ft-cta-title\s*\{[^}]*margin:\s*0\s*!important;/
  );
});
