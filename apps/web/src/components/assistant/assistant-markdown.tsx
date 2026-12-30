'use client';

import type { MouseEvent as ReactMouseEvent, ReactNode } from 'react';
import { IntentLink } from '@/components/elementary/IntentLink';
import {
  HAS_CONTROL_CHAR_RE,
  HAS_LONE_SURROGATE_RE,
  UNSAFE_OBJECT_KEYS,
  safeExternalHttpUrl,
  sliceUtf16Safe,
  stripLoneSurrogates,
} from '@/lib/client-guards';

export interface SanitizedAssistantLink {
  readonly href: string;
  readonly external: boolean;
}

const MAX_MARKDOWN_CHARS = 24_000;
const MAX_BLOCKS = 120;
const MAX_INLINE_TOKENS = 200;
const MAX_INTERNAL_PATH_LEN = 300;
const INTERNAL_HOSTNAMES: ReadonlySet<string> = new Set([
  'rate.vn',
  'www.rate.vn',
]);

function isSafeInternalPath(rawPath: string): boolean {
  if (
    !rawPath.startsWith('/') ||
    rawPath.startsWith('//') ||
    rawPath.startsWith('/\\') ||
    rawPath.length > MAX_INTERNAL_PATH_LEN ||
    /\s/.test(rawPath) ||
    rawPath.includes('\\') ||
    HAS_CONTROL_CHAR_RE.test(rawPath) ||
    HAS_LONE_SURROGATE_RE.test(rawPath)
  ) {
    return false;
  }
  const pathOnly = rawPath.split(/[?#]/, 1)[0] ?? '';
  const segments = pathOnly.split('/').filter(Boolean);
  for (const seg of segments) {
    const lower = seg.toLowerCase();
    if (
      seg === '.' ||
      seg === '..' ||
      /%2e/i.test(seg) ||
      /%5c/i.test(seg) ||
      UNSAFE_OBJECT_KEYS.has(lower)
    ) {
      return false;
    }
  }
  return true;
}

/**
 * Validates Markdown links strictly through `client-guards.ts`.
 * Internal `rate.vn` URLs and safe relative paths render through `<IntentLink>`;
 * validated external HTTP(S) URLs open in a new tab with `noopener noreferrer nofollow`.
 * Rejects `javascript:`, `data:`, `vbscript:`, private IPs, credentials, and traversal.
 */
export function sanitizeAssistantLinkUrl(
  raw: unknown
): SanitizedAssistantLink | null {
  if (typeof raw !== 'string') return null;
  if (HAS_LONE_SURROGATE_RE.test(raw) || HAS_CONTROL_CHAR_RE.test(raw)) {
    return null;
  }
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith('/')) {
    return isSafeInternalPath(trimmed)
      ? { href: trimmed, external: false }
      : null;
  }
  const safeUrl = safeExternalHttpUrl(trimmed);
  if (!safeUrl) return null;
  try {
    const parsed = new URL(safeUrl);
    if (INTERNAL_HOSTNAMES.has(parsed.hostname.toLowerCase())) {
      const relativeTarget = `${parsed.pathname || '/'}${parsed.search}${parsed.hash}`;
      return isSafeInternalPath(relativeTarget)
        ? { href: relativeTarget, external: false }
        : null;
    }
  } catch {
    return null;
  }
  return { href: safeUrl, external: true };
}

function renderSafeLink(
  label: string,
  rawHref: string,
  key: string,
  linkClassName?: string,
  onNavigate?: (event: ReactMouseEvent<HTMLAnchorElement>) => void
): ReactNode {
  const sanitized = sanitizeAssistantLinkUrl(rawHref);
  if (!sanitized) {
    return label;
  }
  if (!sanitized.external) {
    return (
      <IntentLink
        key={key}
        href={sanitized.href}
        data-slot="link"
        className={linkClassName}
        onClick={onNavigate}
      >
        {label}
      </IntentLink>
    );
  }
  return (
    <a
      key={key}
      href={sanitized.href}
      target="_blank"
      rel="noopener noreferrer nofollow"
      data-slot="link"
      className={linkClassName}
    >
      {label}
    </a>
  );
}

const INLINE_TOKEN_RE =
  /(`[^`\n]{1,200}`)|(\[([^\]\n]{1,160})\]\(((?:[^()\s\n]|\([^()\s\n]*\)){1,500})\))|(\*\*([^*\n]{1,240})\*\*)|(\*([^*\n]{1,240})\*)|(https?:\/\/[^\s<>()[\]"']{4,500})/;

function renderInlineMarkdown(
  text: string,
  keyPrefix: string,
  linkClassName?: string,
  onNavigate?: (event: ReactMouseEvent<HTMLAnchorElement>) => void
): ReactNode[] {
  const nodes: ReactNode[] = [];
  let remaining = text;
  let tokenIndex = 0;

  while (remaining.length > 0 && tokenIndex < MAX_INLINE_TOKENS) {
    const match = INLINE_TOKEN_RE.exec(remaining);
    if (!match || match.index === undefined) {
      nodes.push(remaining);
      break;
    }
    if (match.index > 0) {
      nodes.push(remaining.slice(0, match.index));
    }
    const key = `${keyPrefix}-t-${tokenIndex}`;
    tokenIndex += 1;

    if (match[1]) {
      nodes.push(<code key={key}>{match[1].slice(1, -1)}</code>);
    } else if (match[2] && match[3] && match[4]) {
      nodes.push(
        renderSafeLink(match[3], match[4], key, linkClassName, onNavigate)
      );
    } else if (match[5] && match[6]) {
      nodes.push(<strong key={key}>{match[6]}</strong>);
    } else if (match[7] && match[8]) {
      nodes.push(<em key={key}>{match[8]}</em>);
    } else if (match[9]) {
      let bareUrl = match[9];
      let trailing = '';
      while (bareUrl.length > 0 && /[.,;:!?)]$/.test(bareUrl)) {
        trailing = bareUrl.slice(-1) + trailing;
        bareUrl = bareUrl.slice(0, -1);
      }
      nodes.push(
        renderSafeLink(bareUrl, bareUrl, key, linkClassName, onNavigate)
      );
      if (trailing) {
        nodes.push(trailing);
      }
    }

    remaining = remaining.slice(match.index + match[0].length);
  }

  if (remaining.length > 0 && tokenIndex >= MAX_INLINE_TOKENS) {
    nodes.push(remaining);
  }

  return nodes;
}

type MarkdownBlock =
  | { readonly type: 'heading'; readonly level: number; readonly text: string }
  | { readonly type: 'code'; readonly code: string }
  | {
      readonly type: 'list';
      readonly ordered: boolean;
      readonly items: readonly string[];
    }
  | { readonly type: 'paragraph'; readonly lines: readonly string[] };

function parseMarkdownBlocks(raw: string): MarkdownBlock[] {
  const bounded = stripLoneSurrogates(sliceUtf16Safe(raw, MAX_MARKDOWN_CHARS))
    .replace(/\r\n?/g, '\n')
    .replace(/\t/g, '  ')
    .replace(/[^\n\P{Cc}]/gu, '');

  const lines = bounded.split('\n');
  const blocks: MarkdownBlock[] = [];
  let i = 0;

  while (i < lines.length && blocks.length < MAX_BLOCKS) {
    const line = lines[i]!;
    const trimmed = line.trim();

    if (!trimmed) {
      i += 1;
      continue;
    }

    if (trimmed.startsWith('```')) {
      const codeLines: string[] = [];
      i += 1;
      while (i < lines.length && !lines[i]!.trim().startsWith('```')) {
        codeLines.push(lines[i]!);
        i += 1;
      }
      if (i < lines.length && lines[i]!.trim().startsWith('```')) {
        i += 1;
      }
      blocks.push({ type: 'code', code: codeLines.join('\n') });
      continue;
    }

    const headingMatch = /^(#{1,4})\s+(.+)$/.exec(trimmed);
    if (headingMatch) {
      blocks.push({
        type: 'heading',
        level: headingMatch[1]!.length,
        text: headingMatch[2]!.trim(),
      });
      i += 1;
      continue;
    }

    if (/^[-*]\s+/.test(trimmed)) {
      const items: string[] = [];
      while (i < lines.length && /^[-*]\s+/.test(lines[i]!.trim())) {
        items.push(lines[i]!.trim().replace(/^[-*]\s+/, ''));
        i += 1;
      }
      blocks.push({ type: 'list', ordered: false, items });
      continue;
    }

    if (/^\d+\.\s+/.test(trimmed)) {
      const items: string[] = [];
      while (i < lines.length && /^\d+\.\s+/.test(lines[i]!.trim())) {
        items.push(lines[i]!.trim().replace(/^\d+\.\s+/, ''));
        i += 1;
      }
      blocks.push({ type: 'list', ordered: true, items });
      continue;
    }

    const paragraphLines: string[] = [];
    while (i < lines.length) {
      const current = lines[i]!.trim();
      if (
        !current ||
        current.startsWith('```') ||
        /^(#{1,4})\s+/.test(current) ||
        /^[-*]\s+/.test(current) ||
        /^\d+\.\s+/.test(current)
      ) {
        break;
      }
      paragraphLines.push(lines[i]!);
      i += 1;
    }
    if (paragraphLines.length > 0) {
      blocks.push({ type: 'paragraph', lines: paragraphLines });
    }
  }

  return blocks;
}

export interface AssistantMarkdownProps {
  readonly content: string;
  readonly className?: string;
  readonly linkClassName?: string;
  readonly onNavigate?: (event: ReactMouseEvent<HTMLAnchorElement>) => void;
}

/**
 * Pure React Markdown renderer for assistant replies.
 * Never injects raw HTML; all links pass through `sanitizeAssistantLinkUrl`.
 */
export function AssistantMarkdown({
  content,
  className,
  linkClassName,
  onNavigate,
}: AssistantMarkdownProps) {
  const safeContent = typeof content === 'string' ? content : '';
  const blocks = parseMarkdownBlocks(safeContent);

  return (
    <div className={className}>
      {blocks.map((block, index) => {
        const key = `md-b-${index}`;
        if (block.type === 'code') {
          return (
            <pre key={key}>
              <code>{block.code}</code>
            </pre>
          );
        }
        if (block.type === 'heading') {
          const children = renderInlineMarkdown(
            block.text,
            key,
            linkClassName,
            onNavigate
          );
          return block.level <= 2 ? (
            <h3 key={key}>{children}</h3>
          ) : (
            <h4 key={key}>{children}</h4>
          );
        }
        if (block.type === 'list') {
          const Tag = block.ordered ? 'ol' : 'ul';
          return (
            <Tag key={key}>
              {block.items.map((item, itemIdx) => (
                <li key={`${key}-i-${itemIdx}`}>
                  {renderInlineMarkdown(
                    item,
                    `${key}-i-${itemIdx}`,
                    linkClassName,
                    onNavigate
                  )}
                </li>
              ))}
            </Tag>
          );
        }
        return (
          <p key={key}>
            {block.lines.map((line, lineIdx) => (
              <span key={`${key}-l-${lineIdx}`}>
                {lineIdx > 0 ? <br /> : null}
                {renderInlineMarkdown(
                  line,
                  `${key}-l-${lineIdx}`,
                  linkClassName,
                  onNavigate
                )}
              </span>
            ))}
          </p>
        );
      })}
    </div>
  );
}
