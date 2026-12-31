import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import McpPlaygroundClient from '../McpPlaygroundClient';
import {
  MCP_CLIENT_CONFIGS,
  MCP_PLAYGROUND_COPY,
  type McpPlaygroundCopy,
  type McpPlaygroundLocale,
} from '../mcp-playground-config';

const here = dirname(fileURLToPath(import.meta.url));
const mcpDir = join(here, '..');
const mcpClientPath = join(mcpDir, 'McpPlaygroundClient.tsx');
const DASH_RE = new RegExp('[\\u2013\\u2014]|&[mn]dash;', 'i');

type CopyState = {
  readonly target: string;
  readonly ok: boolean;
} | null;

type ButtonEvaluators = {
  readonly ariaLabel: (
    copyState: CopyState,
    copy: McpPlaygroundCopy,
    selectedClient: { readonly label: string }
  ) => string;
  readonly visibleLabel: (
    copyState: CopyState,
    copy: McpPlaygroundCopy
  ) => string;
};

function decodeHtmlEntities(value: string): string {
  return value
    .replaceAll('&amp;', '&')
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&quot;', '"')
    .replaceAll('&#x27;', "'")
    .replaceAll('&#39;', "'");
}

function normalizeLabel(value: string): string {
  return value.trim().replace(/\s+/g, ' ').toLowerCase();
}

function extractCopyButtonBlock(
  src: string,
  target: 'digest-output' | 'config'
): string {
  const anchor = `handleCopy(\n`;
  let searchFrom = 0;
  while (searchFrom < src.length) {
    const idx = src.indexOf(anchor, searchFrom);
    assert.notEqual(idx, -1, `expected handleCopy call for target "${target}"`);
    const targetPos = src.indexOf(`'${target}'`, idx);
    const nextCloseParen = src.indexOf(')', idx);
    if (targetPos !== -1 && targetPos < nextCloseParen) {
      const btnStart = src.lastIndexOf('<Button', idx);
      const btnEnd = src.indexOf('</Button>', idx);
      assert.notEqual(
        btnStart,
        -1,
        `expected <Button> opening for "${target}"`
      );
      assert.notEqual(btnEnd, -1, `expected </Button> closing for "${target}"`);
      return src.slice(btnStart, btnEnd + '</Button>'.length);
    }
    searchFrom = idx + anchor.length;
  }
  throw new Error(`copy button block not found for target "${target}"`);
}

function extractCopyButtonEvaluators(
  src: string,
  target: 'digest-output' | 'config'
): ButtonEvaluators {
  const block = extractCopyButtonBlock(src, target);
  const ariaMatch = block.match(/aria-label=\{([\s\S]*?)\}\s*\n\s*className=/);
  assert.ok(
    ariaMatch?.[1],
    `expected aria-label expression on "${target}" copy button`
  );

  const labelMatch = block.match(/<span>\s*\{([\s\S]*?)\}\s*<\/span>/);
  assert.ok(
    labelMatch?.[1],
    `expected visible label expression inside <span> on "${target}" copy button`
  );

  const ariaLabel = new Function(
    'copyState',
    'copy',
    'selectedClient',
    `return (${ariaMatch[1]});`
  ) as ButtonEvaluators['ariaLabel'];

  const visibleLabel = new Function(
    'copyState',
    'copy',
    `return (${labelMatch[1]});`
  ) as ButtonEvaluators['visibleLabel'];

  return { ariaLabel, visibleLabel };
}

function extractRenderedConfigButton(
  html: string,
  expectedClientLabel: string
): {
  readonly ariaLabel: string;
  readonly visibleText: string;
} {
  const match = html.match(
    /<button\b[^>]*aria-label="([^"]*)"[^>]*>([\s\S]*?)<\/button>/g
  );
  assert.ok(match && match.length > 0, 'expected buttons with aria-label');
  for (const tag of match) {
    const ariaMatch = tag.match(/aria-label="([^"]*)"/);
    const visibleText = decodeHtmlEntities(
      tag
        .replace(/<[^>]+>/g, ' ')
        .replace(/\s+/g, ' ')
        .trim()
    );
    const ariaLabel = decodeHtmlEntities(ariaMatch?.[1] ?? '');
    if (
      ariaLabel.includes(expectedClientLabel) &&
      (visibleText === 'Copy config' || visibleText === 'Sao chép cấu hình')
    ) {
      return { ariaLabel, visibleText };
    }
  }
  throw new Error(
    `expected rendered config copy button for ${expectedClientLabel}`
  );
}

describe('DOS/Rate#6965 MCP copy button aria-labels (WCAG 2.5.3)', () => {
  const locales: readonly McpPlaygroundLocale[] = ['vi', 'en'];

  it('keeps idle visible text as a contiguous prefix of aria-label in vi and en copy dictionaries', () => {
    for (const locale of locales) {
      const copy = MCP_PLAYGROUND_COPY[locale];
      assert.ok(
        normalizeLabel(copy.digestCopyOutputAriaLabel).startsWith(
          normalizeLabel(copy.digestCopyOutputButton)
        ),
        `${locale}: digestCopyOutputAriaLabel must start with digestCopyOutputButton`
      );
      for (const client of MCP_CLIENT_CONFIGS) {
        const ariaLabel = `${copy.copyConfigAriaPrefix} ${client.label}`;
        assert.ok(
          normalizeLabel(ariaLabel).startsWith(
            normalizeLabel(copy.copyConfigButton)
          ),
          `${locale}: config aria-label for ${client.id} must start with copyConfigButton`
        );
      }
    }
    assert.equal(
      MCP_PLAYGROUND_COPY.en.copyConfigAriaPrefix,
      'Copy config for'
    );
    assert.equal(
      MCP_PLAYGROUND_COPY.vi.copyConfigAriaPrefix,
      'Sao chép cấu hình cho'
    );
  });

  it('renders config copy button with matching Label-in-Name prefix in vi and en SSR markup', () => {
    const defaultClient = MCP_CLIENT_CONFIGS.find(
      (cfg) => cfg.id === 'antigravity'
    );
    assert.ok(defaultClient, 'expected antigravity default client config');

    for (const locale of locales) {
      const copy = MCP_PLAYGROUND_COPY[locale];
      const html = renderToStaticMarkup(
        React.createElement(McpPlaygroundClient, { locale })
      );
      const button = extractRenderedConfigButton(html, defaultClient.label);
      assert.equal(button.visibleText, copy.copyConfigButton);
      assert.equal(
        button.ariaLabel,
        `${copy.copyConfigAriaPrefix} ${defaultClient.label}`
      );
      assert.ok(
        normalizeLabel(button.ariaLabel).startsWith(
          normalizeLabel(button.visibleText)
        ),
        `${locale}: rendered config button aria-label must begin with visible text`
      );
      assert.doesNotMatch(html, DASH_RE);
    }
  });

  it('updates digest-output and config copy button aria-labels across idle, other-target, copied, and failed states in vi and en', () => {
    const clientSrc = readFileSync(mcpClientPath, 'utf8');
    const selectedClient = { label: 'Claude Desktop' };
    const targets = ['digest-output', 'config'] as const;

    for (const target of targets) {
      const evaluators = extractCopyButtonEvaluators(clientSrc, target);
      const otherTarget = target === 'config' ? 'digest-output' : 'config';

      for (const locale of locales) {
        const copy = MCP_PLAYGROUND_COPY[locale];
        const expectedIdleAria =
          target === 'digest-output'
            ? copy.digestCopyOutputAriaLabel
            : `${copy.copyConfigAriaPrefix} ${selectedClient.label}`;
        const expectedIdleVisible =
          target === 'digest-output'
            ? copy.digestCopyOutputButton
            : copy.copyConfigButton;

        const cases: ReadonlyArray<{
          readonly name: string;
          readonly state: CopyState;
          readonly expectedAria: string;
          readonly expectedVisible: string;
        }> = [
          {
            name: 'idle',
            state: null,
            expectedAria: expectedIdleAria,
            expectedVisible: expectedIdleVisible,
          },
          {
            name: 'other-target-copied',
            state: { target: otherTarget, ok: true },
            expectedAria: expectedIdleAria,
            expectedVisible: expectedIdleVisible,
          },
          {
            name: 'copied',
            state: { target, ok: true },
            expectedAria: copy.copiedLabel,
            expectedVisible: copy.copiedLabel,
          },
          {
            name: 'failed',
            state: { target, ok: false },
            expectedAria: copy.copyFailedLabel,
            expectedVisible: copy.copyFailedLabel,
          },
        ];

        for (const testCase of cases) {
          const actualAria = evaluators.ariaLabel(
            testCase.state,
            copy,
            selectedClient
          );
          const actualVisible = evaluators.visibleLabel(testCase.state, copy);
          assert.equal(
            actualAria,
            testCase.expectedAria,
            `${target} (${locale}, ${testCase.name}) aria-label mismatch`
          );
          assert.equal(
            actualVisible,
            testCase.expectedVisible,
            `${target} (${locale}, ${testCase.name}) visible label mismatch`
          );
          assert.ok(
            normalizeLabel(actualAria).startsWith(
              normalizeLabel(actualVisible)
            ),
            `${target} (${locale}, ${testCase.name}) violates WCAG 2.5.3 Label-in-Name`
          );
        }
      }
    }
  });

  it('contains zero Unicode em-dashes or en-dashes in touched test file', () => {
    const testSrc = readFileSync(
      join(here, 'mcp-playground-copy-aria.test.ts'),
      'utf8'
    );
    assert.doesNotMatch(testSrc, DASH_RE);
  });
});
