import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import Module from 'node:module';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type {
  CategoriesDirectoryCopy,
  CategoryDirectoryItem,
  CategoryMacroGroupMeta,
} from '../CategoriesDirectoryClient';

const here = dirname(fileURLToPath(import.meta.url));
const clientPath = join(here, '..', 'CategoriesDirectoryClient.tsx');

const VALID_COPY: CategoriesDirectoryCopy = {
  searchLabel: 'Search categories',
  searchPlaceholder: 'Search...',
  clearSearchAria: 'Clear search',
  filterAll: 'All',
  filterGroupAria: 'Filter by group',
  groupCountOneTemplate: '{count} category',
  groupCountFewTemplate: '{count} categories',
  groupCountTemplate: '{count} categories',
  emptyTitle: 'No matches',
  emptyDesc: 'Try another filter.',
  resetFilters: 'Reset filters',
  exploreCategory: 'Explore',
  showingSummaryTemplate: 'Showing {shown} of {total} categories',
};

const GROUPS: readonly CategoryMacroGroupMeta[] = [
  { id: 'tech', label: 'Công nghệ' },
];

const CATEGORIES: readonly CategoryDirectoryItem[] = [
  {
    slug: 'smartphones',
    href: '/smartphones',
    name: 'Điện thoại',
    description: 'Top phones',
    productCount: 12,
    itemCountLabel: '12 items',
    macroGroup: 'tech',
  },
];

function withAssistantFlag<T>(value: string | undefined, fn: () => T): T {
  const prev = process.env.NEXT_PUBLIC_RATE_ASSISTANT_ENABLED;
  if (value === undefined) {
    delete process.env.NEXT_PUBLIC_RATE_ASSISTANT_ENABLED;
  } else {
    process.env.NEXT_PUBLIC_RATE_ASSISTANT_ENABLED = value;
  }
  try {
    return fn();
  } finally {
    if (prev === undefined) {
      delete process.env.NEXT_PUBLIC_RATE_ASSISTANT_ENABLED;
    } else {
      process.env.NEXT_PUBLIC_RATE_ASSISTANT_ENABLED = prev;
    }
  }
}

async function loadClientModule() {
  const mod = Module as unknown as {
    _extensions?: Record<string, (m: { exports: unknown }) => void>;
    _load: (req: string, parent: unknown, isMain: boolean) => unknown;
  };
  const cssProxy = new Proxy(
    {},
    { get: (_target, prop) => (typeof prop === 'string' ? prop : '') }
  );
  const origLoad = mod._load;
  const origCssExt = mod._extensions?.['.css'];
  if (mod._extensions && !mod._extensions['.css']) {
    mod._extensions['.css'] = (m) => {
      m.exports = cssProxy;
    };
  }
  mod._load = function patchedLoad(
    req: string,
    parent: unknown,
    isMain: boolean
  ) {
    if (req.endsWith('.css')) {
      return { __esModule: true, default: cssProxy };
    }
    if (req === '@/lib/navigation') {
      return {
        Link: ({
          href,
          prefetch: _prefetch,
          children,
          ...rest
        }: {
          href: string;
          prefetch?: boolean | null;
          children?: React.ReactNode;
        }) => React.createElement('a', { href, ...rest }, children),
      };
    }
    return origLoad.call(this, req, parent, isMain);
  };
  try {
    return await import('../CategoriesDirectoryClient');
  } finally {
    mod._load = origLoad;
    if (mod._extensions && !origCssExt) {
      delete mod._extensions['.css'];
    }
  }
}

describe('CategoriesDirectoryClient Wave 194 AI entry point (DOS/Rate#6022)', () => {
  it('imports only lightweight LazyAssistantHost helpers, keeps zero react-icons/useSearchParams/router.replace, and stays dash-free', () => {
    const src = readFileSync(clientPath, 'utf8');
    assert.match(
      src,
      /import\s*\{[\s\S]*isRateAssistantEnabled[\s\S]*openAssistantWithPrompt[\s\S]*\}\s*from\s*['"]@\/components\/assistant\/LazyAssistantHost['"]/
    );
    assert.doesNotMatch(src, /AssistantSidebar/);
    assert.doesNotMatch(src, /\bfrom\s+['"]react-icons(?:\/[^'"]+)?['"]/);
    assert.doesNotMatch(src, /\buseSearchParams\b/);
    assert.doesNotMatch(src, /\brouter\.replace\b/);
    assert.equal(/[\u2013\u2014]|&[mn]dash;/i.test(src), false);
    assert.doesNotMatch(src, /\/\s*10|thang\s*10/i);
    assert.doesNotMatch(src, /exportCsv|downloadCsv|build.*Markdown/i);
    assert.match(
      src,
      /data-testid="categories-ask-assistant-btn"[\s\S]{0,400}min-h-\[44px\]/
    );
  });

  it('builds bilingual category/budget prompts with 5-star criteria and sanitizes hostile fragments', async () => {
    const { buildCategoriesAssistantPrompt, getCategoriesAssistantCopy } =
      await loadClientModule();

    const viCopy = getCategoriesAssistantCopy('vi');
    const enCopy = getCategoriesAssistantCopy('en');
    assert.equal(viCopy.label, 'Nhờ DOS Claw chọn danh mục & ngân sách');
    assert.equal(enCopy.label, 'Ask DOS Claw to pick a category & budget plan');
    assert.doesNotMatch(JSON.stringify({ viCopy, enCopy }), /[\u2013\u2014]/);

    const viPrompt = buildCategoriesAssistantPrompt({
      locale: 'vi',
      activeGroupLabel: 'Công nghệ\u2014Điện tử',
      query: 'tai nghe 8/10\u0007',
    });
    assert.ok(viPrompt.includes('Rate'));
    assert.ok(viPrompt.includes('Công nghệ-Điện tử'));
    assert.ok(viPrompt.includes('tai nghe'));
    assert.ok(viPrompt.includes('thang 5 sao'));
    assert.doesNotMatch(viPrompt, /[\u2013\u2014]|\/\s*10|thang\s*10/i);
    assert.equal(viPrompt.includes('\u0007'), false);

    const enPrompt = buildCategoriesAssistantPrompt({
      locale: 'en',
      activeGroupLabel: 'Tech',
      query: 'laptop',
    });
    assert.ok(enPrompt.includes('in "Tech"'));
    assert.ok(enPrompt.includes('matching "laptop"'));
    assert.ok(enPrompt.includes('budget plan'));
    assert.ok(enPrompt.includes('5-star'));
    assert.doesNotMatch(enPrompt, /\/\s*10|[\u2013\u2014]/i);
  });

  it('omits the button when DOS Claw is disabled (preserving SSR facade parity) and renders when enabled', async () => {
    const { default: CategoriesDirectoryClient } = await loadClientModule();

    const disabledHtml = withAssistantFlag(undefined, () =>
      renderToStaticMarkup(
        React.createElement(CategoriesDirectoryClient, {
          categories: CATEGORIES,
          groups: GROUPS,
          locale: 'vi',
          copy: VALID_COPY,
        })
      )
    );
    assert.equal(
      disabledHtml.includes('data-testid="categories-ask-assistant-btn"'),
      false
    );

    const enabledViHtml = withAssistantFlag('true', () =>
      renderToStaticMarkup(
        React.createElement(CategoriesDirectoryClient, {
          categories: CATEGORIES,
          groups: GROUPS,
          locale: 'vi',
          copy: VALID_COPY,
        })
      )
    );
    assert.equal(
      enabledViHtml.includes('data-testid="categories-ask-assistant-btn"'),
      true
    );
    assert.ok(
      enabledViHtml.includes('Nhờ DOS Claw chọn danh mục &amp; ngân sách')
    );
    assert.ok(enabledViHtml.includes('min-h-[44px]'));

    const enabledEnHtml = withAssistantFlag('true', () =>
      renderToStaticMarkup(
        React.createElement(CategoriesDirectoryClient, {
          categories: CATEGORIES,
          groups: GROUPS,
          locale: 'en',
          copy: VALID_COPY,
        })
      )
    );
    assert.ok(
      enabledEnHtml.includes(
        'Ask DOS Claw to pick a category &amp; budget plan'
      )
    );
  });
});
