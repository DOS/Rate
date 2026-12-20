// DOS/Rate#3148: the info and tool pages in the sitemap carry a fixed content date.
// It is the day the page content last changed, not the build or request time, so
// crawlers see a stable lastmod that only moves when someone edits the page. Bump the
// date of a page in the same change that edits its copy.

const UNSAFE_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
]);

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

const STATIC_PAGE_ENTRIES: readonly (readonly [string, string])[] = [
  ['/inspect', '2026-12-04'],
  ['/developers', '2026-12-20'],
  ['/mcp', '2026-12-20'],
  ['/rewards', '2026-12-14'],
  ['/about-us', '2026-12-04'],
  ['/methodology', '2026-12-16'],
  ['/faq', '2026-12-04'],
  ['/privacy-policy', '2026-12-17'],
  ['/terms', '2026-12-08'],
  ['/contact-us', '2026-12-04'],
];

const STATIC_PAGE_LAST_MODIFIED_MAP: ReadonlyMap<string, string> = new Map(
  STATIC_PAGE_ENTRIES
);

function setOwnProperty<T extends object>(
  target: T,
  key: PropertyKey,
  value: unknown
): void {
  const desc = Object.create(null) as PropertyDescriptor;
  desc.value = value;
  desc.writable = true;
  desc.enumerable = true;
  desc.configurable = true;
  Object.defineProperty(target, key, desc);
}

function buildStaticPageRecord(): Readonly<Record<string, string>> {
  const record = Object.create(null) as Record<string, string>;
  for (let i = 0; i < STATIC_PAGE_ENTRIES.length; i += 1) {
    const entry = STATIC_PAGE_ENTRIES[i]!;
    setOwnProperty(record, entry[0], entry[1]);
  }
  return Object.freeze(record);
}

export const STATIC_PAGE_LAST_MODIFIED: Readonly<Record<string, string>> =
  buildStaticPageRecord();

export function staticPageLastModified(path: string): Date | undefined {
  if (typeof path !== 'string' || UNSAFE_KEYS.has(path)) {
    return undefined;
  }
  const rawDate = STATIC_PAGE_LAST_MODIFIED_MAP.get(path);
  if (rawDate === undefined || !ISO_DATE_RE.test(rawDate)) {
    return undefined;
  }
  const date = new Date(`${rawDate}T00:00:00.000Z`);
  return Number.isNaN(date.getTime()) ? undefined : date;
}
