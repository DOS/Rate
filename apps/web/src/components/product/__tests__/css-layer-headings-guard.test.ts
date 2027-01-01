import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const leaderboardCssPath = join(
  here,
  '../../leaderboard/LeaderboardExplorer.module.css'
);
const specsCssPath = join(here, '../SpecsSection.module.css');
const merchantCssPath = join(
  here,
  '../../../app/[locale]/merchants/[id]/merchant-profile.module.css'
);

const BARE_HEADING_RE = /(?:^|[\s>+~(])h[1-6](?=[\s>+~).:#[]|$)/;

/**
 * Strip CSS block comments while preserving quoted strings and line structure.
 */
function stripComments(css: string): string {
  let out = '';
  let i = 0;
  let quote: string | null = null;

  while (i < css.length) {
    const ch = css[i];
    if (quote) {
      out += ch;
      if (ch === '\\' && i + 1 < css.length) {
        out += css[i + 1];
        i += 2;
        continue;
      }
      if (ch === quote) quote = null;
      i += 1;
      continue;
    }

    if (ch === '"' || ch === "'") {
      quote = ch;
      out += ch;
      i += 1;
      continue;
    }

    if (ch === '/' && css[i + 1] === '*') {
      const end = css.indexOf('*/', i + 2);
      if (end === -1) break;
      out += css.slice(i, end + 2).replace(/[^\n]/g, ' ');
      i = end + 2;
      continue;
    }

    out += ch;
    i += 1;
  }

  return out;
}

/**
 * Partition CSS into text inside `@layer components { ... }` blocks and text
 * outside them, using balanced brace matching that ignores strings.
 */
function splitLayerComponents(rawCss: string): {
  insideBlocks: string[];
  outside: string;
} {
  const code = stripComments(rawCss);
  const insideBlocks: string[] = [];
  let outside = '';
  let cursor = 0;
  const layerRe = /@layer\s+components\s*\{/g;
  let match: RegExpExecArray | null;

  while ((match = layerRe.exec(code)) !== null) {
    const start = match.index;
    const openBrace = start + match[0].length - 1;
    let depth = 1;
    let i = openBrace + 1;
    let quote: string | null = null;

    while (i < code.length && depth > 0) {
      const ch = code[i];
      if (quote) {
        if (ch === '\\' && i + 1 < code.length) {
          i += 2;
          continue;
        }
        if (ch === quote) quote = null;
        i += 1;
        continue;
      }
      if (ch === '"' || ch === "'") {
        quote = ch;
        i += 1;
        continue;
      }
      if (ch === '{') depth += 1;
      else if (ch === '}') depth -= 1;
      i += 1;
    }

    assert.equal(
      depth,
      0,
      'Expected balanced braces for @layer components block'
    );
    outside += `${code.slice(cursor, start)}\n`;
    insideBlocks.push(code.slice(openBrace + 1, i - 1));
    cursor = i;
    layerRe.lastIndex = i;
  }

  assert.ok(
    insideBlocks.length > 0,
    'Expected at least one @layer components block'
  );
  outside += code.slice(cursor);
  return { insideBlocks, outside };
}

/**
 * Split a selector list on top-level commas (ignoring brackets, parens, strings).
 */
function splitSelectorList(rawSelector: string): string[] {
  const parts: string[] = [];
  let start = 0;
  let parenDepth = 0;
  let bracketDepth = 0;
  let quote: string | null = null;

  for (let i = 0; i < rawSelector.length; i += 1) {
    const ch = rawSelector[i];
    if (quote) {
      if (ch === '\\' && i + 1 < rawSelector.length) {
        i += 1;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === '(') parenDepth += 1;
    else if (ch === ')') parenDepth = Math.max(0, parenDepth - 1);
    else if (ch === '[') bracketDepth += 1;
    else if (ch === ']') bracketDepth = Math.max(0, bracketDepth - 1);
    else if (ch === ',' && parenDepth === 0 && bracketDepth === 0) {
      const part = rawSelector.slice(start, i).trim();
      if (part) parts.push(part);
      start = i + 1;
    }
  }

  const tail = rawSelector.slice(start).trim();
  if (tail) parts.push(tail);
  return parts;
}

interface ParsedRule {
  selector: string;
  body: string;
  mediaContext: string[];
}

/**
 * Collect all style rules in a CSS fragment along with any enclosing @media chain.
 */
function collectStyleRules(css: string): ParsedRule[] {
  const code = stripComments(css);
  const rules: ParsedRule[] = [];
  const stack: Array<{ atRule: string | null }> = [];
  let i = 0;
  let preludeStart = 0;
  let quote: string | null = null;

  const isInsideStyleRule = () => stack.some((frame) => frame.atRule === null);

  while (i < code.length) {
    const ch = code[i];
    if (quote) {
      if (ch === '\\' && i + 1 < code.length) {
        i += 2;
        continue;
      }
      if (ch === quote) quote = null;
      i += 1;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      i += 1;
      continue;
    }

    if (ch === '{') {
      const prelude = code.slice(preludeStart, i).replace(/\s+/g, ' ').trim();
      if (prelude.startsWith('@')) {
        stack.push({ atRule: prelude });
      } else {
        let depth = 1;
        let j = i + 1;
        let innerQuote: string | null = null;
        while (j < code.length && depth > 0) {
          const inner = code[j];
          if (innerQuote) {
            if (inner === '\\' && j + 1 < code.length) {
              j += 2;
              continue;
            }
            if (inner === innerQuote) innerQuote = null;
            j += 1;
            continue;
          }
          if (inner === '"' || inner === "'") {
            innerQuote = inner;
            j += 1;
            continue;
          }
          if (inner === '{') depth += 1;
          else if (inner === '}') depth -= 1;
          j += 1;
        }
        assert.equal(depth, 0, `Expected balanced block for rule: ${prelude}`);
        const mediaContext = stack
          .map((frame) => frame.atRule)
          .filter((entry): entry is string => entry !== null);
        rules.push({
          selector: prelude,
          body: code.slice(i + 1, j - 1),
          mediaContext,
        });
        i = j;
        preludeStart = j;
        continue;
      }
      preludeStart = i + 1;
    } else if (ch === '}') {
      stack.pop();
      preludeStart = i + 1;
    } else if (ch === ';' && !isInsideStyleRule()) {
      preludeStart = i + 1;
    }

    i += 1;
  }

  return rules;
}

function findBareHeadingSelectorsInLayer(rawCss: string): string[] {
  const { insideBlocks } = splitLayerComponents(rawCss);
  const hits: string[] = [];

  for (const block of insideBlocks) {
    for (const rule of collectStyleRules(block)) {
      for (const selector of splitSelectorList(rule.selector)) {
        if (BARE_HEADING_RE.test(selector)) {
          const prefix =
            rule.mediaContext.length > 0
              ? `${rule.mediaContext.join(' > ')} :: `
              : '';
          hits.push(`${prefix}${selector}`);
        }
      }
    }
  }

  return hits;
}

function findOutsideRule(
  outsideCss: string,
  selector: string,
  mediaPrefix?: string
): ParsedRule {
  const rules = collectStyleRules(outsideCss);
  const match = rules.find((rule) => {
    const mediaOk = mediaPrefix
      ? rule.mediaContext.some((m) => m.includes(mediaPrefix))
      : rule.mediaContext.length === 0;
    if (!mediaOk) return false;
    return splitSelectorList(rule.selector).some((part) => part === selector);
  });
  assert.ok(
    match,
    `Expected unlayered rule for "${selector}"${mediaPrefix ? ` inside ${mediaPrefix}` : ''}`
  );
  return match;
}

describe('CSS @layer components heading cascade guard (DOS/Rate#7158)', () => {
  it('detects bare h1-h6 selectors accurately across comments, strings, comma lists, and @media blocks', () => {
    const sample = `
      @layer components {
        /* .foo h1 { color: red; } */
        .ic[data-i='h2'] { --ic-m: url("data:image/svg+xml,<svg>{h3}</svg>"); }
        .h1, .hero-h2 { color: inherit; }
        .a, .b > h3 { min-width: 0; }
        @media (min-width: 640px) {
          .hero h1 { font-size: 28px; }
        }
      }
    `;
    assert.deepEqual(findBareHeadingSelectorsInLayer(sample), [
      '.b > h3',
      '@media (min-width: 640px) :: .hero h1',
    ]);
  });

  it('keeps all bare heading rules out of @layer components in merchant-profile.module.css', () => {
    const rawCss = readFileSync(merchantCssPath, 'utf8');
    assert.equal(/[\u2013\u2014]/.test(rawCss), false, 'no em/en-dashes');

    const hits = findBareHeadingSelectorsInLayer(rawCss);
    assert.deepEqual(
      hits,
      [],
      `merchant-profile.module.css must not nest bare h1-h6 selectors inside @layer components: ${hits.join(', ')}`
    );

    const { insideBlocks, outside } = splitLayerComponents(rawCss);
    assert.match(
      insideBlocks.join('\n'),
      /\.hero\s*\{/,
      'non-heading rules must stay inside @layer components'
    );

    const heroH1 = findOutsideRule(outside, '.hero h1');
    assert.match(heroH1.body, /font-size:\s*24px\s*!important;/);
    assert.match(heroH1.body, /line-height:\s*1\.2\s*!important;/);
    assert.match(heroH1.body, /font-weight:\s*700\s*!important;/);
    assert.match(heroH1.body, /overflow-wrap:\s*anywhere;/);
    assert.match(
      heroH1.body,
      /color:\s*var\(--rate-fg-primary\)\s*!important;/
    );

    const heroH1Desktop = findOutsideRule(
      outside,
      '.hero h1',
      '@media (min-width: 640px)'
    );
    assert.match(heroH1Desktop.body, /font-size:\s*28px\s*!important;/);

    const cardH2 = findOutsideRule(
      outside,
      ".grid > div > [data-slot='card'] > header h2"
    );
    assert.match(cardH2.body, /font-size:\s*18px\s*!important;/);
    assert.match(cardH2.body, /line-height:\s*1\.3\s*!important;/);
    assert.match(cardH2.body, /font-weight:\s*700\s*!important;/);

    const cardH2Svg = findOutsideRule(
      outside,
      ".grid > div > [data-slot='card'] > header h2 svg"
    );
    assert.match(cardH2Svg.body, /flex-shrink:\s*0;/);
  });

  it('keeps all bare heading rules out of @layer components in SpecsSection.module.css', () => {
    const rawCss = readFileSync(specsCssPath, 'utf8');
    assert.equal(/[\u2013\u2014]/.test(rawCss), false, 'no em/en-dashes');

    const hits = findBareHeadingSelectorsInLayer(rawCss);
    assert.deepEqual(
      hits,
      [],
      `SpecsSection.module.css must not nest bare h1-h6 selectors inside @layer components: ${hits.join(', ')}`
    );

    const { insideBlocks, outside } = splitLayerComponents(rawCss);
    assert.match(
      insideBlocks.join('\n'),
      /\.gs\s*\{/,
      'non-heading rules must stay inside @layer components'
    );

    const specsH3 = findOutsideRule(outside, '.gs > div > h3');
    assert.match(specsH3.body, /min-width:\s*0;/);
    assert.match(specsH3.body, /font-size:\s*0\.75rem;/);
    assert.match(specsH3.body, /line-height:\s*1\.35;/);
    assert.match(specsH3.body, /font-weight:\s*800;/);
    assert.match(specsH3.body, /letter-spacing:\s*0\.04em;/);
    assert.match(specsH3.body, /color:\s*var\(--rate-ink-primary\);/);
    assert.match(specsH3.body, /overflow-wrap:\s*anywhere;/);

    const specsH3Desktop = findOutsideRule(
      outside,
      '.gs > div > h3',
      '@media (min-width: 768px)'
    );
    assert.match(specsH3Desktop.body, /margin:\s*0;/);
    assert.match(specsH3Desktop.body, /padding:\s*10px 12px 10px 0;/);
    assert.match(specsH3Desktop.body, /border-radius:\s*0;/);
    assert.match(specsH3Desktop.body, /background:\s*transparent;/);
  });

  it('keeps .hubCardTitle out of @layer components in LeaderboardExplorer.module.css (DOS/Rate#7165)', () => {
    const rawCss = readFileSync(leaderboardCssPath, 'utf8');
    assert.equal(/[\u2013\u2014]/.test(rawCss), false, 'no em/en-dashes');

    const hits = findBareHeadingSelectorsInLayer(rawCss);
    assert.deepEqual(
      hits,
      [],
      `LeaderboardExplorer.module.css must not nest bare h1-h6 selectors inside @layer components: ${hits.join(', ')}`
    );

    const { insideBlocks, outside } = splitLayerComponents(rawCss);
    assert.match(
      insideBlocks.join('\n'),
      /\.hubCard\s*\{/,
      'non-heading rules must stay inside @layer components'
    );

    const insideHubCardTitle = insideBlocks.flatMap((block) =>
      collectStyleRules(block).filter((rule) =>
        splitSelectorList(rule.selector).some((part) =>
          /\.hubCardTitle(?=[\s>+~).:#[]|$)/.test(part)
        )
      )
    );
    assert.deepEqual(
      insideHubCardTitle,
      [],
      '.hubCardTitle must not be declared inside @layer components'
    );

    const hubCardTitle = findOutsideRule(outside, '.hubCardTitle');
    assert.match(hubCardTitle.body, /margin:\s*0\s*!important;/);
    assert.match(hubCardTitle.body, /display:\s*inline-flex;/);
    assert.match(hubCardTitle.body, /align-items:\s*center;/);
    assert.match(hubCardTitle.body, /gap:\s*8px;/);
    assert.match(hubCardTitle.body, /font-weight:\s*800;/);
    assert.match(hubCardTitle.body, /font-size:\s*15\.5px;/);
    assert.match(hubCardTitle.body, /line-height:\s*1\.3;/);
    assert.match(hubCardTitle.body, /color:\s*var\(--rate-fg-primary\);/);
    assert.match(hubCardTitle.body, /min-width:\s*0;/);
  });
});
