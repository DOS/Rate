import { NextRequest, NextResponse } from 'next/server';
import createMiddleware from 'next-intl/middleware';

import {
  CSP_HEADER,
  REPORTING_ENDPOINTS_HEADER,
  buildReportOnlyCsp,
  buildReportingEndpoints,
  createCspNonce,
  cspReportSampleRate,
  shouldSendCspReports,
} from './lib/csp';
import { isCachedPagePath } from './lib/csp-routes';
import { isDevelopment } from './lib/general-helpers';
import { isUnsafeCatalogSlugKey } from './lib/item-canonical-href';
import { cleanVariantKey } from './lib/variant-key';
import {
  CANONICAL_RATE_ORIGIN,
  MARKDOWN_COOKIE_LOCALE_HEADER,
  MARKDOWN_NEGOTIATED_HEADER,
  createMarkdownNegotiationProof,
  isMarkdownNegotiablePath,
  normalizeMarkdownPath,
  prefersMarkdownAccept,
  resolvePreferredMarkdownLocale,
} from './lib/markdown-view';
import { routing } from './lib/navigation';
import {
  createCookieSupabase,
  hasSupabaseAuthCookie,
} from './lib/supabase/cookies';

const intlMiddleware = createMiddleware(routing);

/**
 * Refreshes an expiring Supabase cookie session so Server Components and route
 * handlers see a valid one. Visitors without an auth cookie skip the network call.
 */
async function refreshSupabaseSession(
  req: NextRequest,
  response: NextResponse
): Promise<void> {
  if (!hasSupabaseAuthCookie(req.cookies.getAll())) return;
  const supabase = createCookieSupabase({
    getAll: () => req.cookies.getAll(),
    setAll: (cookies, headers) => {
      for (const { name, value, options } of cookies) {
        req.cookies.set(name, value);
        response.cookies.set(name, value, options);
      }
      // A response carrying a refreshed session must never be cached and
      // replayed to another visitor.
      for (const [header, value] of Object.entries(headers)) {
        response.headers.set(header, value);
      }
    },
  });
  if (!supabase) return;
  try {
    // getClaims() validates the JWT and refreshes it when it is about to expire.
    await supabase.auth.getClaims();
  } catch {
    // An unreachable auth server must not take the page down; routes re-check auth.
  }
}

const API_DISCOVERY_LINK_HEADER =
  '</.well-known/api-catalog>; rel="api-catalog", </llms.txt>; rel="alternate"; type="text/plain", </llms-full.txt>; rel="alternate"; type="text/plain"';

function appendVaryHeader(response: NextResponse, token: string): void {
  const existing = response.headers.get('Vary');
  if (!existing) {
    response.headers.set('Vary', token);
    return;
  }
  const parts = existing
    .split(',')
    .map((part) => part.trim())
    .filter(Boolean);
  if (!parts.some((part) => part.toLowerCase() === token.toLowerCase())) {
    parts.push(token);
    response.headers.set('Vary', parts.join(', '));
  }
}

function appendLinkHeader(response: NextResponse, value: string): void {
  const existing = response.headers.get('Link');
  if (!existing) {
    response.headers.set('Link', value);
    return;
  }
  response.headers.set('Link', `${existing}, ${value}`);
}

/** Direct API and AI discovery endpoints that never undergo locale rewriting. */
export function isDirectNonLocalePath(pathname: string): boolean {
  return /^\/(?:api(?:\/|$)|llms(?:-full)?\.txt\/?$|(?:\.well-known)(?:\/|$))/i.test(
    pathname
  );
}

/** HTTPS + locale routing (synchronous, so it is testable without a network). */
export function localeProxy(req: NextRequest): NextResponse {
  // Always strip client-supplied internal Markdown negotiation headers on page
  // requests (note: config.matcher skips /api/*, so /api/v1/rate/markdown verifies
  // the HMAC proof directly instead of trusting a raw header flag).
  req.headers.delete(MARKDOWN_NEGOTIATED_HEADER);
  req.headers.delete(MARKDOWN_COOKIE_LOCALE_HEADER);

  const xForwardedProtoHeader = req.headers.get('x-forwarded-proto');
  const host = req.headers.get('host') || '';
  const isLocalHost = host.includes('localhost') || host.includes('127.0.0.1');

  if (
    !isDevelopment() &&
    !isLocalHost &&
    (xForwardedProtoHeader === null ||
      xForwardedProtoHeader.includes('https') === false)
  ) {
    return NextResponse.redirect(
      `https://${host}${req.nextUrl.pathname}${req.nextUrl.search}`,
      301
    );
  }

  // Strip any explicit /vi, /en, /cs URL prefix so URLs never contain a locale slug
  const pathname = req.nextUrl.pathname;
  if (isDirectNonLocalePath(pathname)) {
    req.headers.delete('content-security-policy');
    return NextResponse.next();
  }
  const localePrefixMatch = pathname.match(/^\/(vi|en|cs)(\/.*)?$/i);
  if (localePrefixMatch) {
    const matchedLocale = localePrefixMatch[1]!.toLowerCase();
    // One leading slash: "/en//host" must not become a protocol-relative Location.
    const cleanPath = `/${(localePrefixMatch[2] ?? '').replace(/^\/+/, '')}`;
    const redirectUrl = req.nextUrl.clone();
    redirectUrl.pathname = cleanPath;
    const response = NextResponse.redirect(redirectUrl, 308);
    response.cookies.set('NEXT_LOCALE', matchedLocale, {
      path: '/',
      maxAge: 60 * 60 * 24 * 365,
      sameSite: 'lax',
    });
    return response;
  }

  // Default to Vietnamese ('vi') when no valid NEXT_LOCALE cookie is present
  // so browser Accept-Language headers do not unexpectedly override default locale,
  // while still honoring explicit NEXT_LOCALE=vi|en|cs cookies via next-intl middleware.
  const cookieLocale = req.cookies.get('NEXT_LOCALE')?.value;
  const hasValidCookieLocale =
    Boolean(cookieLocale) &&
    (routing.locales as readonly string[]).includes(cookieLocale!);

  // Content negotiation for AI agents: serve Markdown when Accept explicitly
  // prefers text/markdown over text/html on negotiable public routes.
  const isGetOrHead = req.method === 'GET' || req.method === 'HEAD';
  const isRscOrPrefetch =
    req.headers.get('rsc') === '1' ||
    Boolean(req.headers.get('next-router-prefetch'));
  const cleanNegotiablePath =
    isGetOrHead && !isRscOrPrefetch ? normalizeMarkdownPath(pathname) : null;
  if (cleanNegotiablePath && prefersMarkdownAccept(req.headers.get('accept'))) {
    const acceptLanguageHeader = req.headers.get('accept-language');
    const markdownLocale = hasValidCookieLocale
      ? cookieLocale!
      : resolvePreferredMarkdownLocale(
          acceptLanguageHeader,
          routing.defaultLocale
        );
    const markdownUrl = req.nextUrl.clone();
    markdownUrl.pathname = '/api/v1/rate/markdown';
    markdownUrl.search = '';
    markdownUrl.searchParams.set('path', cleanNegotiablePath);
    markdownUrl.searchParams.set('locale', markdownLocale);
    if (cleanNegotiablePath === '/leaderboard') {
      const catParam = req.nextUrl.searchParams.get('cat');
      if (catParam !== null && catParam.length > 0) {
        markdownUrl.searchParams.set('cat', catParam.slice(0, 64));
      }
      const criterionParam = req.nextUrl.searchParams.get('criterion');
      if (criterionParam !== null && criterionParam.length > 0) {
        markdownUrl.searchParams.set('criterion', criterionParam.slice(0, 64));
      }
    } else {
      const negotiableSegments = cleanNegotiablePath.slice(1).split('/');
      if (
        negotiableSegments.length === 2 &&
        negotiableSegments[0] !== 'compare' &&
        negotiableSegments[0] !== 'merchants'
      ) {
        const cleanV = cleanVariantKey(req.nextUrl.searchParams.get('v'));
        if (cleanV && !isUnsafeCatalogSlugKey(cleanV)) {
          markdownUrl.searchParams.set('v', cleanV);
        }
      }
    }
    const requestHeaders = new Headers(req.headers);
    requestHeaders.set(
      MARKDOWN_NEGOTIATED_HEADER,
      createMarkdownNegotiationProof(
        cleanNegotiablePath,
        markdownLocale,
        hasValidCookieLocale
      )
    );
    if (hasValidCookieLocale) {
      requestHeaders.set(MARKDOWN_COOKIE_LOCALE_HEADER, '1');
    } else {
      requestHeaders.delete(MARKDOWN_COOKIE_LOCALE_HEADER);
    }
    const markdownResponse = NextResponse.rewrite(markdownUrl, {
      request: { headers: requestHeaders },
    });
    appendVaryHeader(markdownResponse, 'Accept');
    if (!hasValidCookieLocale) {
      appendVaryHeader(markdownResponse, 'Accept-Language');
    }
    appendLinkHeader(markdownResponse, API_DISCOVERY_LINK_HEADER);
    appendLinkHeader(
      markdownResponse,
      `<${CANONICAL_RATE_ORIGIN}${cleanNegotiablePath}>; rel="canonical"`
    );
    return markdownResponse;
  }

  if (!hasValidCookieLocale) {
    req.cookies.set('NEXT_LOCALE', routing.defaultLocale);
  }

  // A nonce per request: on the request so Next.js puts it on its scripts (it
  // reads the report-only header too), and on the response (DOS/Rate#1311). The
  // header also carries the measured inline-script policy, after the nonce one
  // (DOS/Rate#1323).
  // Only a sample of page views carries a report endpoint: one view reports every inline
  // script it holds, 60 to 80 POSTs, each a function call (DOS/Rate#2239). The policy is the
  // same on every view; a view outside the sample just has nowhere to report to.
  const report = shouldSendCspReports(
    cspReportSampleRate(process.env.CSP_REPORT_SAMPLE_RATE)
  );
  // A cached (ISR or static) page is rendered once without a nonce, so a nonce policy would
  // flag every one of its scripts: it gets the policy its HTML satisfies instead, and no nonce
  // is minted (DOS/Rate#1348, src/lib/csp-routes.ts).
  const cached = isCachedPagePath(pathname);
  const csp = buildReportOnlyCsp(cached ? '' : createCspNonce(), {
    dev: isDevelopment(),
    supabaseUrl: process.env.NEXT_PUBLIC_SUPABASE_URL,
    report,
    cached,
  });
  req.headers.set(CSP_HEADER, csp);
  // Next.js reads an enforcing policy before the report-only one, so one sent
  // by the client must not pick the nonce (DOS/Rate#1345).
  req.headers.delete('content-security-policy');
  const response = intlMiddleware(req);
  response.headers.set(CSP_HEADER, csp);
  if (report) {
    response.headers.set(
      REPORTING_ENDPOINTS_HEADER,
      buildReportingEndpoints({ cached })
    );
  }
  if (response.status < 300 || response.status >= 400) {
    if (isMarkdownNegotiablePath(pathname)) {
      appendVaryHeader(response, 'Accept');
    }
    appendLinkHeader(response, API_DISCOVERY_LINK_HEADER);
  }
  return response;
}

export async function proxy(req: NextRequest): Promise<NextResponse> {
  const response = localeProxy(req);
  const rewriteTarget = response.headers.get('x-middleware-rewrite');
  const isMarkdownRewrite = Boolean(
    rewriteTarget && rewriteTarget.includes('/api/v1/rate/markdown')
  );
  // Redirects and stateless API / AI discovery routes skip cookie session refresh.
  if (
    isDirectNonLocalePath(req.nextUrl.pathname) ||
    isMarkdownRewrite ||
    (response.status >= 300 && response.status < 400)
  ) {
    return response;
  }
  await refreshSupabaseSession(req, response);
  return response;
}

// Dotted slugs under dynamic page routes (/merchants/:id, /compare/:versus, and
// /:category/:slug, with or without a /vi|/en|/cs prefix) are pages rather than
// static files, so they still run through the proxy for locale routing and CSP
// nonces (DOS/Rate#1807); next.config.mjs mirrors this in headers() and rewrites().
// Next.js compiles config.matcher without the /i flag while routes-manifest.json
// sets caseSensitive: false, so literal prefixes here match both cases explicitly.
export const config = {
  matcher: [
    '/',
    '/((?!_[nN][eE][xX][tT]|_[vV][eE][rR][cC][eE][lL]|[aA][pP][iI]|[mM][oO][nN][iI][tT][oO][rR][iI][nN][gG]|[sS][iI][tT][eE][mM][aA][pP]|(?!(?:(?:[cC][sS]|[eE][nN]|[vV][iI])/)?(?:[mM][eE][rR][cC][hH][aA][nN][tT][sS]|[cC][oO][mM][pP][aA][rR][eE]|[sS][mM][aA][rR][tT][pP][hH][oO][nN][eE][sS]|[lL][aA][pP][tT][oO][pP][sS]|[tT][aA][bB][lL][eE][tT][sS]|[sS][mM][aA][rR][tT][wW][aA][tT][cC][hH][eE][sS]|[eE][aA][rR][bB][uU][dD][sS]|[tT][vV][sS]|[aA][iI][rR]-[cC][oO][nN][dD][iI][tT][iI][oO][nN][eE][rR][sS]|[rR][eE][fF][rR][iI][gG][eE][rR][aA][tT][oO][rR][sS]|[wW][aA][sS][hH][iI][nN][gG]-[mM][aA][cC][hH][iI][nN][eE][sS]|[aA][iI][rR]-[pP][uU][rR][iI][fF][iI][eE][rR][sS]|[bB][aA][nN][kK]-[sS][aA][vV][iI][nN][gG][sS]|[iI][nN][tT][eE][rR][nN][eE][tT]-[tT][eE][lL][eE][cC][oO][mM]|[sS][uU][pP][pP][lL][eE][mM][eE][nN][tT][sS]|[cC][oO][sS][mM][eE][tT][iI][cC][sS]|[mM][oO][tT][hH][eE][rR]-[bB][aA][bB][yY]|[rR][eE][sS][tT][aA][uU][rR][aA][nN][tT][sS]|[cC][aA][fF][eE][sS]|[hH][oO][tT][eE][lL][sS]|[hH][oO][mM][eE][sS][tT][aA][yY][sS]|[dD][eE][nN][tT][aA][lL]-[cC][lL][iI][nN][iI][cC][sS]|[gG][yY][mM][sS]-[fF][iI][tT][nN][eE][sS][sS]|[sS][pP][aA][sS]-[aA][eE][sS][tT][hH][eE][tT][iI][cC][sS]|[eE][nN][gG][lL][iI][sS][hH]-[cC][eE][nN][tT][eE][rR][sS]|[cC][rR][eE][dD][iI][tT]-[cC][aA][rR][dD][sS]|[mM][oO][nN][iI][tT][oO][rR][sS]|[cC][aA][mM][eE][rR][aA][sS]|[vV][pP][sS]-[hH][oO][sS][tT][iI][nN][gG]|[rR][eE][aA][lL]-[eE][sS][tT][aA][tT][eE]-[pP][rR][oO][jJ][eE][cC][tT][sS]|[rR][eE][aA][lL]-[eE][sS][tT][aA][tT][eE]-[dD][eE][vV][eE][lL][oO][pP][eE][rR][sS]|[rR][eE][aA][lL]-[eE][sS][tT][aA][tT][eE]-[cC][oO][nN][tT][rR][aA][cC][tT][oO][rR][sS]|[pP][rR][oO][pP][eE][rR][tT][yY]-[mM][aA][nN][aA][gG][eE][mM][eE][nN][tT]|[cC][hH][aA][iI][nN][sS]|[bB][aA][nN][kK][sS]|[bB][aA][nN][kK]-[bB][rR][aA][nN][cC][hH][eE][sS]|[hH][oO][sS][tT][iI][nN][gG]-[pP][rR][oO][vV][iI][dD][eE][rR][sS]|[tT][eE][lL][eE][cC][oO][mM]-[pP][rR][oO][vV][iI][dD][eE][rR][sS]|[hH][oO][sS][pP][iI][tT][aA][lL][sS]-[cC][lL][iI][nN][iI][cC][sS]|[sS][cC][hH][oO][oO][lL][sS])/[a-zA-Z0-9][a-zA-Z0-9_-]*(?:[.][a-zA-Z0-9_-]+)*/?$)[^.]*\\..*).*)',
  ],
};
