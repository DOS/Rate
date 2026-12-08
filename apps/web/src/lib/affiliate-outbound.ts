/**
 * 3-tier outbound affiliate link router for shopper-facing store links on rate.vn.
 *
 * Tier 1 (Direct platform affiliate, highest priority):
 *  - `shopee.vn` -> Shopee Universal Link when `NEXT_PUBLIC_SHOPEE_AFFILIATE_ID` is set.
 *    Never routed through Accesstrade when direct Shopee ID is unset.
 *  - `lazada.vn` -> Direct Lazada affiliate prefix when `NEXT_PUBLIC_LAZADA_AFFILIATE_URL_PREFIX`
 *    is set; otherwise falls through to Tier 2 (Accesstrade `lazada_kol` campaign).
 *
 * Tier 2 (Accesstrade deep link):
 *  - Approved merchant domains wrapped via `https://go.isclix.com/deep_link/<pubId>?url=...`
 *    when `NEXT_PUBLIC_ACCESSTRADE_PUB_ID` is configured.
 *
 * Tier 3 (Clean original URL):
 *  - Non-approved domains, already-wrapped affiliate URLs, or invalid URLs stay untouched.
 *
 * Product scoring and ranking are completely independent of affiliate participation.
 */

export type AffiliateNetwork =
  'shopee_direct' | 'lazada_direct' | 'accesstrade';

export interface AffiliateEnvConfig {
  shopeeAffiliateId?: string | null;
  lazadaDirectPrefix?: string | null;
  accesstradePubId?: string | null;
  accesstradeExtraDomains?: string | null;
}

export interface AffiliateOutboundOptions {
  placement?: string;
  baseRel?: string;
  env?: AffiliateEnvConfig;
}

export interface AffiliateOutboundResult {
  href: string;
  rel: string;
  isAffiliate: boolean;
  network: AffiliateNetwork | null;
}

/**
 * Default approved Vietnamese merchant domains on JOY's Accesstrade publisher account.
 * Additional newly approved domains can be appended at runtime via `NEXT_PUBLIC_ACCESSTRADE_DOMAINS`.
 */
export const DEFAULT_ACCESSTRADE_APPROVED_DOMAINS: readonly string[] = [
  'fptshop.com.vn',
  'cellphones.com.vn',
  'tiki.vn',
  'lazada.vn',
  'concung.com',
  'acfc.com.vn',
  'fpt.vn',
  'ila.edu.vn',
  'vietnamairlines.com',
  'mbbank.com.vn',
];

const ALREADY_AFFILIATE_HOSTS: readonly string[] = [
  'go.isclix.com',
  's.shopee.vn',
  'shope.ee',
  'c.lazada.vn',
  'invol.co',
  'invl.io',
];

const SHOPEE_AFFILIATE_ID_RE = /^\d{5,20}$/;
const ACCESSTRADE_PUB_ID_RE = /^\d{6,30}$/;
const SAFE_PLACEMENT_RE = /^[a-z0-9_-]{1,48}$/i;

function readDefaultEnv(): AffiliateEnvConfig {
  return {
    shopeeAffiliateId: process.env.NEXT_PUBLIC_SHOPEE_AFFILIATE_ID ?? null,
    lazadaDirectPrefix:
      process.env.NEXT_PUBLIC_LAZADA_AFFILIATE_URL_PREFIX ?? null,
    accesstradePubId: process.env.NEXT_PUBLIC_ACCESSTRADE_PUB_ID ?? null,
    accesstradeExtraDomains:
      process.env.NEXT_PUBLIC_ACCESSTRADE_DOMAINS ?? null,
  };
}

function hostMatchesDomain(hostname: string, domain: string): boolean {
  const cleanHost = hostname.trim().toLowerCase().replace(/\.$/, '');
  const cleanDomain = domain
    .trim()
    .toLowerCase()
    .replace(/^www\./, '')
    .replace(/\.$/, '');
  if (!cleanHost || !cleanDomain) return false;
  return cleanHost === cleanDomain || cleanHost.endsWith(`.${cleanDomain}`);
}

function isAlreadyWrappedAffiliateUrl(parsed: URL): boolean {
  const host = parsed.hostname.toLowerCase();
  if (ALREADY_AFFILIATE_HOSTS.some((h) => hostMatchesDomain(host, h))) {
    return true;
  }
  if (
    hostMatchesDomain(host, 'shopee.vn') &&
    parsed.pathname.startsWith('/universal-link')
  ) {
    return true;
  }
  return false;
}

function sanitizePlacement(
  placement: string | undefined,
  fallback: string
): string {
  const trimmed = (placement ?? '').trim();
  return SAFE_PLACEMENT_RE.test(trimmed) ? trimmed : fallback;
}

function buildRel(baseRel: string, sponsored: boolean): string {
  const tokens = baseRel
    .split(/\s+/)
    .map((t) => t.trim())
    .filter(Boolean);
  if (tokens.length === 0) {
    tokens.push('noopener', 'noreferrer');
  }
  if (sponsored && !tokens.includes('sponsored')) {
    tokens.push('sponsored');
  }
  return tokens.join(' ');
}

function parseExtraDomains(raw: string | null | undefined): string[] {
  if (typeof raw !== 'string' || !raw.trim()) return [];
  return raw
    .split(',')
    .map((d) =>
      d
        .trim()
        .toLowerCase()
        .replace(/^www\./, '')
    )
    .filter((d) => d.length >= 4 && d.includes('.') && !d.includes('/'));
}

export function buildAffiliateOutboundLink(
  rawUrl: string,
  options: AffiliateOutboundOptions = {}
): AffiliateOutboundResult {
  const baseRel = options.baseRel ?? 'noopener noreferrer';
  const cleanRel = buildRel(baseRel, false);
  const trimmed = typeof rawUrl === 'string' ? rawUrl.trim() : '';
  if (!trimmed) {
    return { href: rawUrl, rel: cleanRel, isAffiliate: false, network: null };
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { href: rawUrl, rel: cleanRel, isAffiliate: false, network: null };
  }

  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    return { href: rawUrl, rel: cleanRel, isAffiliate: false, network: null };
  }

  if (isAlreadyWrappedAffiliateUrl(parsed)) {
    return {
      href: trimmed,
      rel: buildRel(baseRel, true),
      isAffiliate: true,
      network: null,
    };
  }

  const env = options.env ?? readDefaultEnv();
  const host = parsed.hostname.toLowerCase();
  const placement = sanitizePlacement(options.placement, 'ratevn');

  // Tier 1A: Shopee direct affiliate (never falls back to Accesstrade)
  if (hostMatchesDomain(host, 'shopee.vn')) {
    const shopeeId = (env.shopeeAffiliateId ?? '').trim();
    if (SHOPEE_AFFILIATE_ID_RE.test(shopeeId)) {
      const href =
        `https://shopee.vn/universal-link?url=${encodeURIComponent(trimmed)}` +
        `&utm_source=an_${shopeeId}&utm_medium=affiliates&utm_campaign=-&utm_content=${encodeURIComponent(placement)}`;
      return {
        href,
        rel: buildRel(baseRel, true),
        isAffiliate: true,
        network: 'shopee_direct',
      };
    }
    return { href: trimmed, rel: cleanRel, isAffiliate: false, network: null };
  }

  // Tier 1B: Lazada direct affiliate (falls through to Tier 2 Accesstrade if unset)
  if (hostMatchesDomain(host, 'lazada.vn')) {
    const lazadaPrefix = (env.lazadaDirectPrefix ?? '').trim();
    if (lazadaPrefix.startsWith('https://')) {
      try {
        const prefixUrl = new URL(lazadaPrefix);
        if (prefixUrl.protocol === 'https:') {
          const separator = lazadaPrefix.includes('?') ? '&' : '?';
          const href = `${lazadaPrefix}${separator}url=${encodeURIComponent(trimmed)}`;
          return {
            href,
            rel: buildRel(baseRel, true),
            isAffiliate: true,
            network: 'lazada_direct',
          };
        }
      } catch {
        // Ignore invalid prefix and fall through to Tier 2
      }
    }
  }

  // Tier 2: Accesstrade deep link for approved merchant domains
  const pubId = (env.accesstradePubId ?? '').trim();
  if (ACCESSTRADE_PUB_ID_RE.test(pubId)) {
    const approvedDomains = [
      ...DEFAULT_ACCESSTRADE_APPROVED_DOMAINS,
      ...parseExtraDomains(env.accesstradeExtraDomains),
    ];
    if (approvedDomains.some((domain) => hostMatchesDomain(host, domain))) {
      const href =
        `https://go.isclix.com/deep_link/${pubId}?url=${encodeURIComponent(trimmed)}` +
        `&utm_source=ratevn&utm_medium=outbound&utm_campaign=${encodeURIComponent(placement)}`;
      return {
        href,
        rel: buildRel(baseRel, true),
        isAffiliate: true,
        network: 'accesstrade',
      };
    }
  }

  // Tier 3: Clean original URL
  return { href: trimmed, rel: cleanRel, isAffiliate: false, network: null };
}
