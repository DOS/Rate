import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const cssPath = join(here, '../ReviewerProfile.module.css');
const clientPath = join(here, '../ReviewerProfileClient.tsx');
const cssSrc = readFileSync(cssPath, 'utf8');
const clientSrc = readFileSync(clientPath, 'utf8');

function stripComments(css: string): string {
  return css.replace(/\/\*[\s\S]*?\*\//g, '');
}

function extractLayerComponentsBlock(css: string): {
  inside: string;
  outside: string;
} {
  const start = css.indexOf('@layer components');
  assert.ok(start !== -1, 'Expected @layer components block');
  const openBrace = css.indexOf('{', start);
  assert.ok(openBrace !== -1, 'Expected opening brace for @layer components');

  let depth = 0;
  let end = -1;
  for (let i = openBrace; i < css.length; i += 1) {
    const ch = css[i];
    if (ch === '{') depth += 1;
    if (ch === '}') {
      depth -= 1;
      if (depth === 0) {
        end = i;
        break;
      }
    }
  }
  assert.ok(end > openBrace, 'Expected balanced @layer components block');

  return {
    inside: css.slice(openBrace + 1, end),
    outside: `${css.slice(0, start)}\n${css.slice(end + 1)}`,
  };
}

function extractRuleBody(css: string, selector: string): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = css.match(
    new RegExp(`(?:^|[}\\s])${escaped}\\s*\\{([^}]*)\\}`)
  );
  assert.ok(match && match[1], `Expected CSS rule for ${selector}`);
  return match[1];
}

describe('ReviewerProfile sidebar .sbTitle claim badge overflow (DOS/Rate#7134)', () => {
  it('defines .sbTitle outside @layer components so unlayered global h2 rules cannot override it', () => {
    const code = stripComments(cssSrc);
    const { inside, outside } = extractLayerComponentsBlock(code);

    assert.doesNotMatch(
      inside,
      /(?:^|[}\s])\.sbTitle\b/,
      '.sbTitle must not live inside @layer components where unlayered style.scss h2 wins'
    );

    const sbTitleBody = extractRuleBody(outside, '.sbTitle');
    assert.match(
      sbTitleBody,
      /font-size:\s*0\.75rem;/,
      '.sbTitle must enforce a compact 0.75rem (12px) font-size'
    );
    assert.match(
      sbTitleBody,
      /line-height:\s*1\.35;/,
      '.sbTitle must set an explicit compact line-height'
    );
    assert.match(
      sbTitleBody,
      /font-weight:\s*800;/,
      '.sbTitle must preserve its bold sidebar heading weight'
    );
    assert.match(
      sbTitleBody,
      /color:\s*var\(--rate-fg-secondary,\s*#94a3b8\);/,
      '.sbTitle must override global h2 color with --rate-fg-secondary'
    );
    assert.match(
      sbTitleBody,
      /font-family:\s*var\(--body-font-family,\s*inherit\);/,
      '.sbTitle must override global h2 heading font-family'
    );
    assert.match(
      sbTitleBody,
      /letter-spacing:\s*0\.04em;/,
      '.sbTitle must override global h2 letter-spacing'
    );
    assert.match(
      sbTitleBody,
      /display:\s*flex;/,
      '.sbTitle must use flex layout'
    );
    assert.match(
      sbTitleBody,
      /flex-wrap:\s*wrap;/,
      '.sbTitle must wrap the badge pill onto a new line when space is tight'
    );
    assert.match(
      sbTitleBody,
      /align-items:\s*center;/,
      '.sbTitle must vertically center heading text and pill'
    );
    assert.match(
      sbTitleBody,
      /gap:\s*8px;/,
      '.sbTitle must keep explicit spacing between heading text and pill'
    );
    assert.match(
      sbTitleBody,
      /min-width:\s*0;/,
      '.sbTitle must allow shrinking inside flex/grid parents'
    );
  });

  it('allows heading text span to wrap long reviewer names while keeping .pill non-shrinking and bounded', () => {
    const code = stripComments(cssSrc);
    const { inside, outside } = extractLayerComponentsBlock(code);

    const spanBody = extractRuleBody(outside, '.sbTitle > span:not(.pill)');
    assert.match(
      spanBody,
      /min-width:\s*0;/,
      'Heading span inside .sbTitle must set min-width: 0'
    );
    assert.match(
      spanBody,
      /overflow-wrap:\s*anywhere;/,
      'Heading span inside .sbTitle must wrap unbroken long reviewer names'
    );

    const pillBody = extractRuleBody(inside, '.pill');
    assert.match(
      pillBody,
      /flex-shrink:\s*0;/,
      '.pill must keep flex-shrink: 0 so badge text stays intact'
    );
    assert.match(
      pillBody,
      /max-width:\s*100%;/,
      '.pill must bound max-width to 100% of its container'
    );
  });

  it('defines .displayName and .sectionTitle outside @layer components so unlayered global h1/h2 rules cannot override them (DOS/Rate#7141)', () => {
    const code = stripComments(cssSrc);
    const { inside, outside } = extractLayerComponentsBlock(code);

    assert.doesNotMatch(
      inside,
      /(?:^|[}\s])\.displayName\b/,
      '.displayName must not live inside @layer components where unlayered style.scss h1 wins'
    );
    assert.doesNotMatch(
      inside,
      /(?:^|[}\s])\.sectionTitle\b/,
      '.sectionTitle must not live inside @layer components where unlayered style.scss h2 wins'
    );
    assert.doesNotMatch(
      inside,
      /(?:^|[}\s])\.reviewsHeader\s+\.sectionTitle\b/,
      '.reviewsHeader .sectionTitle must stay unlayered so it overrides unlayered .sectionTitle margin'
    );

    const displayNameBody = extractRuleBody(outside, '.displayName');
    assert.match(
      displayNameBody,
      /font-size:\s*21px;/,
      '.displayName must enforce a compact bounded 21px font-size'
    );
    assert.match(
      displayNameBody,
      /line-height:\s*1\.25;/,
      '.displayName must set an explicit compact line-height'
    );
    assert.match(
      displayNameBody,
      /font-weight:\s*800;/,
      '.displayName must preserve its 800 heading weight'
    );
    assert.match(
      displayNameBody,
      /font-family:\s*var\(--body-font-family,\s*inherit\);/,
      '.displayName must override global h1 heading font-family'
    );
    assert.match(
      displayNameBody,
      /letter-spacing:\s*normal;/,
      '.displayName must override global h1 letter-spacing'
    );
    assert.match(
      displayNameBody,
      /color:\s*var\(--rate-fg-primary,\s*#f1f5f9\);/,
      '.displayName must override global h1 color with --rate-fg-primary'
    );
    assert.match(
      displayNameBody,
      /word-break:\s*break-word;/,
      '.displayName must preserve word-break for long reviewer names'
    );

    const sectionTitleBody = extractRuleBody(outside, '.sectionTitle');
    assert.match(
      sectionTitleBody,
      /font-size:\s*16px;/,
      '.sectionTitle must enforce a compact bounded 16px font-size'
    );
    assert.match(
      sectionTitleBody,
      /line-height:\s*1\.35;/,
      '.sectionTitle must set an explicit compact line-height'
    );
    assert.match(
      sectionTitleBody,
      /font-weight:\s*700;/,
      '.sectionTitle must preserve its 700 heading weight'
    );
    assert.match(
      sectionTitleBody,
      /font-family:\s*var\(--body-font-family,\s*inherit\);/,
      '.sectionTitle must override global h2 heading font-family'
    );
    assert.match(
      sectionTitleBody,
      /letter-spacing:\s*normal;/,
      '.sectionTitle must override global h2 letter-spacing'
    );
    assert.match(
      sectionTitleBody,
      /color:\s*var\(--rate-fg-primary,\s*#f1f5f9\);/,
      '.sectionTitle must override global h2 color with --rate-fg-primary'
    );

    const reviewsHeaderSectionTitleBody = extractRuleBody(
      outside,
      '.reviewsHeader .sectionTitle'
    );
    assert.match(
      reviewsHeaderSectionTitleBody,
      /margin:\s*0;/,
      '.reviewsHeader .sectionTitle must reset margin to 0 outside @layer components'
    );
  });

  it('keeps expert-claim-card heading structured with a text span and .pill badge', () => {
    assert.match(
      clientSrc,
      /data-testid="expert-claim-card"[\s\S]*?<h2 className=\{styles\.sbTitle\}>\s*<span>\{t\('claimTitle', \{ name: profile\.displayName \}\)\}<\/span>\s*<span className=\{`\$\{styles\.pill\} \$\{styles\.pillExpert\}`\}>/,
      'expert-claim-card must render claimTitle span and .pillExpert badge inside h2.sbTitle'
    );
  });
});
