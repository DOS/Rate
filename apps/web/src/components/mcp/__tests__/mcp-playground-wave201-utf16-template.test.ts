import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  MCP_RESOURCE_URI_MAX_LENGTH,
  applyResourceTemplateCompletion,
  sanitizeMcpDisplayText,
} from '../mcp-playground-config';

const here = dirname(fileURLToPath(import.meta.url));
const configPath = join(here, '..', 'mcp-playground-config.ts');
const DASH_RE = new RegExp('[\\u2013\\u2014]|&[mn]dash;', 'i');
const LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

function assertNoLoneSurrogates(value: string, label: string): void {
  assert.equal(
    LONE_SURROGATE_RE.test(value),
    false,
    `Unexpected lone surrogate in ${label}`
  );
}

describe('MCP Playground Wave 201 UTF-16 safe truncation (DOS/Rate#6141)', () => {
  it('sanitizeMcpDisplayText never splits astral emojis across default or custom boundaries', () => {
    // Default maxLen = 400: emoji straddles indices 399..400
    const defaultBoundary = `${'a'.repeat(399)}🔥tail`;
    const defaultResult = sanitizeMcpDisplayText(defaultBoundary);
    assert.equal(defaultResult, 'a'.repeat(399));
    assert.equal(defaultResult.length, 399);
    assertNoLoneSurrogates(defaultResult, 'default maxLen boundary');

    // Exact fit at default maxLen = 400 preserves emoji pair
    const defaultExactFit = `${'a'.repeat(398)}🔥`;
    assert.equal(sanitizeMcpDisplayText(defaultExactFit), defaultExactFit);
    assert.equal(sanitizeMcpDisplayText(defaultExactFit).length, 400);

    // Custom maxLen = 1 on a leading emoji yields empty string rather than high surrogate
    assert.equal(sanitizeMcpDisplayText('🚀launch', 1), '');
    assertNoLoneSurrogates(sanitizeMcpDisplayText('🚀launch', 1), 'maxLen=1');

    // Sweep every offset through repeated emojis and ZWJ sequences
    const emojiStream = '📱🔥🚀🇻🇳👨‍👩‍👧‍👦';
    for (let maxLen = 0; maxLen <= emojiStream.length + 2; maxLen += 1) {
      const result = sanitizeMcpDisplayText(emojiStream, maxLen);
      assert.ok(result.length <= maxLen);
      assertNoLoneSurrogates(result, `emoji stream maxLen=${maxLen}`);
    }

    // Lone surrogates in raw input are removed cleanly
    const withLone = `ok\uD83Dmid\uDC00end${'x'.repeat(20)}`;
    const sanitized = sanitizeMcpDisplayText(withLone, 12);
    assert.equal(sanitized, 'okmidendxxxx');
    assertNoLoneSurrogates(sanitized, 'lone surrogate input');
  });

  it('sanitizeMcpDisplayText leaves normal ASCII unchanged and normalizes dashes and controls', () => {
    assert.equal(
      sanitizeMcpDisplayText('iphone-16-pro-max'),
      'iphone-16-pro-max'
    );
    assert.equal(sanitizeMcpDisplayText('  hello\tworld\n  '), 'hello world');
    assert.equal(
      sanitizeMcpDisplayText('alpha\u2014beta\u2013gamma'),
      'alpha-beta-gamma'
    );
    assert.equal(
      DASH_RE.test(sanitizeMcpDisplayText('a\u2014b\u2013c')),
      false
    );
    assert.equal(sanitizeMcpDisplayText('abcdef', 4), 'abcd');
    assert.equal(sanitizeMcpDisplayText(null), '');
    assert.equal(sanitizeMcpDisplayText(123), '');
    assert.equal(sanitizeMcpDisplayText('abc', 0), '');
  });

  it('applyResourceTemplateCompletion never splits astral emojis at the 128-unit value cap', () => {
    const prefix = 'rate://product/';
    const template = `${prefix}{slug}`;

    // Emoji at index 127..128 of placeholder value must back off to 127 units
    const straddlingValue = `${'a'.repeat(127)}🔥ignored`;
    const straddlingUri = applyResourceTemplateCompletion(
      template,
      'slug',
      straddlingValue
    );
    assert.equal(straddlingUri, `${prefix}${'a'.repeat(127)}`);
    assertNoLoneSurrogates(straddlingUri, 'value cap straddling emoji');

    // Exact fit at 128 units keeps emoji intact
    const exactFitValue = `${'b'.repeat(126)}🔥`;
    const exactFitUri = applyResourceTemplateCompletion(
      template,
      'slug',
      exactFitValue
    );
    assert.equal(exactFitUri, `${prefix}${exactFitValue}`);
    assert.equal(exactFitUri.length - prefix.length, 128);
    assertNoLoneSurrogates(exactFitUri, 'value cap exact-fit emoji');

    // All-emoji value longer than 128 units truncates cleanly to even surrogate boundary
    const manyEmojis = '😀'.repeat(80);
    const emojiUri = applyResourceTemplateCompletion(
      template,
      'slug',
      manyEmojis
    );
    assert.equal(emojiUri, `${prefix}${'😀'.repeat(64)}`);
    assertNoLoneSurrogates(emojiUri, 'all-emoji value cap');
  });

  it('applyResourceTemplateCompletion never splits astral emojis at MCP_RESOURCE_URI_MAX_LENGTH', () => {
    const prefixLen = MCP_RESOURCE_URI_MAX_LENGTH - 10;
    const prefix = `rate://items/${'p'.repeat(prefixLen - 'rate://items/'.length - 1)}/`;
    const template = `${prefix}{slug}`;
    assert.equal(prefix.length, prefixLen);

    // Emoji starts at index 263 (last allowed unit before 264) -> backs off to 263
    const straddling = `${'x'.repeat(9)}🔥tail`;
    const straddlingUri = applyResourceTemplateCompletion(
      template,
      'slug',
      straddling
    );
    assert.equal(straddlingUri.length, MCP_RESOURCE_URI_MAX_LENGTH - 1);
    assert.equal(straddlingUri, `${prefix}${'x'.repeat(9)}`);
    assertNoLoneSurrogates(straddlingUri, 'total URI cap straddling emoji');

    // Exact fit ending at index 264 keeps emoji intact
    const exact = `${'x'.repeat(8)}🔥extra`;
    const exactUri = applyResourceTemplateCompletion(template, 'slug', exact);
    assert.equal(exactUri.length, MCP_RESOURCE_URI_MAX_LENGTH);
    assert.equal(exactUri, `${prefix}${'x'.repeat(8)}🔥`);
    assertNoLoneSurrogates(exactUri, 'total URI cap exact-fit emoji');

    // Multi-placeholder template preserves sibling and truncates total URI cleanly
    const multiHead = 'rate://cmp/';
    const multiPrefixLen = MCP_RESOURCE_URI_MAX_LENGTH - 12;
    const multiPrefix = `${multiHead}${'k'.repeat(multiPrefixLen - multiHead.length - 1)}/`;
    const multiTemplate = `${multiPrefix}{a}/{b}`;
    const current = `${multiPrefix}left/{b}`;
    assert.equal(`${multiPrefix}left/`.length, MCP_RESOURCE_URI_MAX_LENGTH - 7);
    const multiValue = `${'y'.repeat(6)}🚀end`;
    const multiUri = applyResourceTemplateCompletion(
      multiTemplate,
      'b',
      multiValue,
      current
    );
    assert.equal(multiUri, `${multiPrefix}left/${'y'.repeat(6)}`);
    assert.equal(multiUri.length, MCP_RESOURCE_URI_MAX_LENGTH - 1);
    assertNoLoneSurrogates(multiUri, 'multi-placeholder URI cap');
  });

  it('applyResourceTemplateCompletion preserves ASCII inputs and sibling values', () => {
    const template = 'rate://compare/{category}/{slug}';
    const step1 = applyResourceTemplateCompletion(
      template,
      'category',
      'smartphones'
    );
    assert.equal(step1, 'rate://compare/smartphones/{slug}');

    const step2 = applyResourceTemplateCompletion(
      template,
      'slug',
      'iphone-16-pro-max',
      step1
    );
    assert.equal(step2, 'rate://compare/smartphones/iphone-16-pro-max');

    // Invalid or stripped-to-empty values leave current URI untouched
    assert.equal(
      applyResourceTemplateCompletion(template, 'slug', '   //..  ', step1),
      step1
    );
    assert.equal(
      applyResourceTemplateCompletion(template, 'unknown', 'value', step1),
      step1
    );
    assert.equal(DASH_RE.test(step2), false);
  });

  it('uses sliceUtf16Safe in both functions and contains zero Unicode em/en-dashes', () => {
    const source = readFileSync(configPath, 'utf8');
    const sanitizeMatch = source.match(
      /export function sanitizeMcpDisplayText[\s\S]*?\n\}/
    );
    assert.ok(sanitizeMatch, 'sanitizeMcpDisplayText definition not found');
    assert.match(sanitizeMatch[0], /sliceUtf16Safe\(/);
    assert.equal(/\.slice\(0,\s*maxLen\)/.test(sanitizeMatch[0]), false);
    assert.equal(DASH_RE.test(sanitizeMatch[0]), false);

    const completionMatch = source.match(
      /export function applyResourceTemplateCompletion[\s\S]*?\n\}/
    );
    assert.ok(
      completionMatch,
      'applyResourceTemplateCompletion definition not found'
    );
    const sliceCalls = completionMatch[0].match(/sliceUtf16Safe\(/g) ?? [];
    assert.equal(sliceCalls.length, 2);
    assert.equal(/\.slice\(0,\s*128\)/.test(completionMatch[0]), false);
    assert.equal(
      /\.slice\(0,\s*MCP_RESOURCE_URI_MAX_LENGTH\)/.test(completionMatch[0]),
      false
    );
    assert.equal(DASH_RE.test(completionMatch[0]), false);
  });
});
