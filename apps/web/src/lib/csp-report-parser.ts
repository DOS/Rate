export interface CspViolation {
  directive: string;
  page: string | undefined;
  blocked: string | undefined;
  source: string | undefined;
  line: number | undefined;
}

export const MAX_CSP_BATCH_ENTRIES = 20;

const MAX_DIRECTIVE_LENGTH = 60;
const MAX_LINE_NUMBER = 10_000_000;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function ownProp(obj: Record<string, unknown>, key: string): unknown {
  return Object.prototype.hasOwnProperty.call(obj, key) ? obj[key] : undefined;
}

function readOwnDirective(
  record: Record<string, unknown>,
  primaryKey: string,
  fallbackKey: string
): string {
  const primary = ownProp(record, primaryKey);
  if (typeof primary === 'string' && primary.length > 0) {
    return primary.slice(0, MAX_DIRECTIVE_LENGTH);
  }
  const fallback = ownProp(record, fallbackKey);
  if (typeof fallback === 'string' && fallback.length > 0) {
    return fallback.slice(0, MAX_DIRECTIVE_LENGTH);
  }
  return '';
}

/**
 * Normalizes a CSP report URL or keyword (`inline`, `eval`, `data:`, etc.)
 * into a bounded single-line string suitable for structured logs.
 */
export function sanitizeCspShortUrl(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const clean = value
    .replace(/\p{Cc}+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!clean) return undefined;
  try {
    const url = new URL(clean);
    if (url.protocol === 'http:' || url.protocol === 'https:') {
      return `${url.origin}${url.pathname}`.slice(0, 200);
    }
    return clean.slice(0, 40);
  } catch {
    return clean.slice(0, 40);
  }
}

/**
 * Parses a CSP line number, accepting only positive safe integers up to
 * 10,000,000 (as numbers or unsigned integer strings).
 */
export function parsePositiveSafeLine(value: unknown): number | undefined {
  let n: number;
  if (typeof value === 'number') {
    n = value;
  } else if (typeof value === 'string' && /^\d+$/.test(value)) {
    n = Number(value);
  } else {
    return undefined;
  }
  return Number.isSafeInteger(n) && n > 0 && n <= MAX_LINE_NUMBER
    ? n
    : undefined;
}

function fromLegacy(report: Record<string, unknown>): CspViolation {
  return {
    directive: readOwnDirective(
      report,
      'effective-directive',
      'violated-directive'
    ),
    page: sanitizeCspShortUrl(ownProp(report, 'document-uri')),
    blocked: sanitizeCspShortUrl(ownProp(report, 'blocked-uri')),
    source: sanitizeCspShortUrl(ownProp(report, 'source-file')),
    line: parsePositiveSafeLine(ownProp(report, 'line-number')),
  };
}

function fromReportingApi(body: Record<string, unknown>): CspViolation {
  return {
    directive: readOwnDirective(
      body,
      'effectiveDirective',
      'violatedDirective'
    ),
    page: sanitizeCspShortUrl(ownProp(body, 'documentURL')),
    blocked: sanitizeCspShortUrl(ownProp(body, 'blockedURL')),
    source: sanitizeCspShortUrl(ownProp(body, 'sourceFile')),
    line: parsePositiveSafeLine(ownProp(body, 'lineNumber')),
  };
}

/**
 * Extracts up to `MAX_CSP_BATCH_ENTRIES` CSP violations from either a Reporting
 * API batch array or a legacy `csp-report` envelope.
 */
export function parseCspViolations(parsed: unknown): CspViolation[] {
  if (Array.isArray(parsed)) {
    const out: CspViolation[] = [];
    for (const entry of parsed.slice(0, MAX_CSP_BATCH_ENTRIES)) {
      if (!isPlainRecord(entry)) continue;
      if (ownProp(entry, 'type') !== 'csp-violation') continue;
      const body = ownProp(entry, 'body');
      if (!isPlainRecord(body)) continue;
      out.push(fromReportingApi(body));
    }
    return out;
  }
  if (isPlainRecord(parsed)) {
    const report = ownProp(parsed, 'csp-report');
    if (isPlainRecord(report)) {
      return [fromLegacy(report)];
    }
  }
  return [];
}
