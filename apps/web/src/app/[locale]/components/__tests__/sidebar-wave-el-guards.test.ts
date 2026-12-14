import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import csMessages from '../../../../../locales/cs.json';
import enMessages from '../../../../../locales/en.json';
import viMessages from '../../../../../locales/vi.json';

const readRelative = (rel: string) =>
  readFileSync(new URL(rel, import.meta.url), 'utf8');

test('style.scss ::placeholder uses --rate-fg-muted instead of --rate-bg-dark', () => {
  const styleScss = readRelative('../../../style/scss/style.scss');
  const match = styleScss.match(/::placeholder\s*\{([^}]*)\}/);
  assert.ok(match, 'style.scss must define a ::placeholder rule');
  const body = match[1] ?? '';
  assert.match(
    body,
    /color:\s*var\(--rate-fg-muted\)\s*;/,
    '::placeholder must use var(--rate-fg-muted) for dark-mode readability'
  );
  assert.doesNotMatch(
    body,
    /--rate-bg-dark/,
    '::placeholder must not reference --rate-bg-dark'
  );
});

test('list-sidebar-one wraps category switcher in a collapsed native disclosure', () => {
  const sidebarSrc = readRelative('../list-sidebar-one.tsx');
  const sidebarCss = readRelative('../list-sidebar-one.module.css');

  const detailsMatch = sidebarSrc.match(
    /<details\b[^>]*data-testid="sidebar-category-disclosure"[^>]*>/
  );
  assert.ok(
    detailsMatch,
    'list-sidebar-one.tsx must render <details data-testid="sidebar-category-disclosure">'
  );
  assert.doesNotMatch(
    detailsMatch[0],
    /\bopen\b/,
    'sidebar category disclosure must stay collapsed by default'
  );
  assert.match(
    sidebarSrc,
    /<summary\b[^>]*className=\{styles\.categorySummary\}/,
    'sidebar category disclosure must render a styled <summary>'
  );
  assert.match(
    sidebarSrc,
    /<CatalogUiIcon\b[^>]*name="chevronDown"/,
    'sidebar category disclosure summary must include CatalogUiIcon chevronDown'
  );
  assert.match(
    sidebarCss,
    /\.categorySummary:focus-visible\s*\{[^}]*outline:/,
    'list-sidebar-one.module.css must define a :focus-visible ring for .categorySummary'
  );
  assert.match(
    sidebarCss,
    /grid-template-columns:\s*repeat\(2,\s*minmax\(0,\s*1fr\)\)/,
    'list-sidebar-one.module.css must render category chips in a uniform 2-column grid'
  );
});

test('sidebar.jreviewsRatingHeader omits internal JReviews jargon across vi, en, and cs', () => {
  const expected = {
    vi: { messages: viMessages, header: 'Điểm đánh giá' },
    en: { messages: enMessages, header: 'Rating' },
    cs: { messages: csMessages, header: 'Hodnocení' },
  } as const;

  for (const [locale, { messages, header }] of Object.entries(expected)) {
    const actual = (messages.catalog as { sidebar: Record<string, string> })
      .sidebar.jreviewsRatingHeader;
    assert.equal(
      actual,
      header,
      `${locale} sidebar.jreviewsRatingHeader should be "${header}"`
    );
    assert.doesNotMatch(
      actual,
      /jreviews/i,
      `${locale} sidebar.jreviewsRatingHeader must not contain JReviews`
    );
  }
});
