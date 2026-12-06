// DOS/Rate#3148: the info and tool pages in the sitemap carry a fixed content date.
// It is the day the page content last changed, not the build or request time, so
// crawlers see a stable lastmod that only moves when someone edits the page. Bump the
// date of a page in the same change that edits its copy.
export const STATIC_PAGE_LAST_MODIFIED: Readonly<Record<string, string>> =
  Object.freeze({
    '/inspect': '2026-12-04',
    '/developers': '2026-12-04',
    '/about-us': '2026-12-04',
    '/faq': '2026-12-04',
    '/privacy-policy': '2026-12-04',
    '/contact-us': '2026-12-04',
  });

export function staticPageLastModified(path: string): Date | undefined {
  if (!Object.prototype.hasOwnProperty.call(STATIC_PAGE_LAST_MODIFIED, path)) {
    return undefined;
  }
  const date = new Date(`${STATIC_PAGE_LAST_MODIFIED[path]}T00:00:00.000Z`);
  return Number.isNaN(date.getTime()) ? undefined : date;
}
