import 'server-only';
import { NextResponse } from 'next/server';
import type {
  ChainBranchSortOption,
  ChainBranchesPayload,
} from '@repo/shared-data/rules';
import {
  CHAIN_BRANCH_SORT_OPTIONS,
  DEFAULT_CHAIN_BRANCHES_LIMIT,
  MAX_CHAIN_BRANCHES_LIMIT,
  getCachedChainBranches,
  resolvePublishedChainItemBySlug,
  type GetChainBranchesOptions,
  type PublishedChainItemRecord,
} from '@/lib/chain-branches';
import { createLogger, serializeError } from '@/lib/logger';
import { sanitizePlaceAdminCode } from '@/lib/place-details';
import { formatProductDisplayTitle } from '@/lib/product-display-title';
import { normalizeRateLocale } from '@/lib/rate-i18n';
import {
  PUBLIC_API_CORS_HEADERS,
  jsonApiError,
  parseFiniteDecimalInput,
  trimEdgeControlAndWhitespace,
} from './api-handler';

const log = createLogger('api.chain-branches');

const PUBLIC_API_ERROR_HEADERS: Record<string, string> = {
  ...PUBLIC_API_CORS_HEADERS,
  'Cache-Control': 'no-store',
};

const SAFE_CHAIN_PATH_SLUG_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,119}$/;
const UNSAFE_CHAIN_SLUGS = new Set([
  '__proto__',
  'constructor',
  'prototype',
  'null',
  'undefined',
  'nan',
  'none',
]);
const VALID_CHAIN_SORTS: ReadonlySet<string> = new Set(
  CHAIN_BRANCH_SORT_OPTIONS
);
const MAX_CHAIN_BRANCH_OFFSET = 100_000;

interface ChainBranchesQueryParams {
  readonly provinceCode: string | null;
  readonly districtCode: string | null;
  readonly sort: ChainBranchSortOption;
  readonly limit: number;
  readonly offset: number;
}

function sanitizeChainPathSlug(rawSlug: unknown): string | null {
  if (typeof rawSlug !== 'string') return null;
  const cleaned = trimEdgeControlAndWhitespace(
    rawSlug.replace(/\p{Cc}+/gu, '')
  ).toLowerCase();
  if (
    !cleaned ||
    cleaned.length > 120 ||
    !SAFE_CHAIN_PATH_SLUG_RE.test(cleaned) ||
    cleaned.includes('..') ||
    cleaned.endsWith('.') ||
    UNSAFE_CHAIN_SLUGS.has(cleaned)
  ) {
    return null;
  }
  return cleaned;
}

export type ChainBranchesQueryParseResult =
  | { readonly ok: true; readonly params: ChainBranchesQueryParams }
  | { readonly ok: false; readonly error: string };

export function parseChainBranchesQueryParams(
  searchParams: URLSearchParams
): ChainBranchesQueryParseResult {
  const rawProvince = searchParams.get('province');
  let provinceCode: string | null = null;
  if (
    typeof rawProvince === 'string' &&
    trimEdgeControlAndWhitespace(rawProvince)
  ) {
    const cleaned = sanitizePlaceAdminCode(
      trimEdgeControlAndWhitespace(rawProvince).toLowerCase()
    );
    if (!cleaned) {
      return { ok: false, error: 'Invalid province parameter' };
    }
    provinceCode = cleaned;
  }

  const rawDistrict = searchParams.get('district');
  let districtCode: string | null = null;
  if (
    typeof rawDistrict === 'string' &&
    trimEdgeControlAndWhitespace(rawDistrict)
  ) {
    const cleaned = sanitizePlaceAdminCode(
      trimEdgeControlAndWhitespace(rawDistrict).toLowerCase()
    );
    if (!cleaned) {
      return { ok: false, error: 'Invalid district parameter' };
    }
    // District slugs collide across provinces; only honor district when province is set.
    districtCode = provinceCode ? cleaned : null;
  }

  const rawSort = searchParams.get('sort');
  let sort: ChainBranchSortOption = 'rating_desc';
  if (typeof rawSort === 'string' && trimEdgeControlAndWhitespace(rawSort)) {
    const candidate = trimEdgeControlAndWhitespace(rawSort).toLowerCase();
    if (!VALID_CHAIN_SORTS.has(candidate)) {
      return {
        ok: false,
        error: `Invalid sort parameter. Allowed values: ${CHAIN_BRANCH_SORT_OPTIONS.join(', ')}`,
      };
    }
    sort = candidate as ChainBranchSortOption;
  }

  const rawLimit = searchParams.get('limit');
  let limit = DEFAULT_CHAIN_BRANCHES_LIMIT;
  if (typeof rawLimit === 'string' && trimEdgeControlAndWhitespace(rawLimit)) {
    const parsed = parseFiniteDecimalInput(rawLimit);
    if (
      !Number.isSafeInteger(parsed) ||
      parsed < 1 ||
      parsed > MAX_CHAIN_BRANCHES_LIMIT
    ) {
      return {
        ok: false,
        error: `Invalid limit parameter (expected integer between 1 and ${MAX_CHAIN_BRANCHES_LIMIT})`,
      };
    }
    limit = parsed;
  }

  const rawOffset = searchParams.get('offset');
  let offset = 0;
  if (
    typeof rawOffset === 'string' &&
    trimEdgeControlAndWhitespace(rawOffset)
  ) {
    const parsed = parseFiniteDecimalInput(rawOffset);
    if (
      !Number.isSafeInteger(parsed) ||
      parsed < 0 ||
      parsed > MAX_CHAIN_BRANCH_OFFSET
    ) {
      return {
        ok: false,
        error: `Invalid offset parameter (expected integer between 0 and ${MAX_CHAIN_BRANCH_OFFSET})`,
      };
    }
    offset = parsed;
  }

  return {
    ok: true,
    params: {
      provinceCode,
      districtCode,
      sort,
      limit,
      offset,
    },
  };
}

export interface ChainBranchesHandlerDeps {
  readonly resolveChain?: (
    slug: string
  ) => Promise<PublishedChainItemRecord | null>;
  readonly readBranches?: (
    chainItemId: string,
    options: GetChainBranchesOptions
  ) => Promise<ChainBranchesPayload>;
}

export async function handleChainBranchesGet(
  request: Request,
  context: { params: Promise<{ slug: string }> },
  deps?: ChainBranchesHandlerDeps
): Promise<NextResponse> {
  try {
    const { slug } = await context.params;
    const cleanSlug = sanitizeChainPathSlug(slug);
    if (!cleanSlug) {
      return jsonApiError(
        400,
        'Invalid chain slug',
        undefined,
        PUBLIC_API_ERROR_HEADERS
      );
    }

    const url = new URL(request.url);
    const locale = normalizeRateLocale(url.searchParams.get('locale'));
    const parsed = parseChainBranchesQueryParams(url.searchParams);
    if (!parsed.ok) {
      return jsonApiError(
        400,
        parsed.error,
        undefined,
        PUBLIC_API_ERROR_HEADERS
      );
    }

    const resolveChain = deps?.resolveChain ?? resolvePublishedChainItemBySlug;
    const chain = await resolveChain(cleanSlug);
    if (!chain) {
      return NextResponse.json(
        { ok: false, error: 'Chain not found', code: 'NOT_FOUND' },
        { status: 404, headers: PUBLIC_API_ERROR_HEADERS }
      );
    }

    const readBranches = deps?.readBranches ?? getCachedChainBranches;
    const data = await readBranches(chain.id, {
      provinceCode: parsed.params.provinceCode,
      districtCode: parsed.params.districtCode,
      sort: parsed.params.sort,
      limit: parsed.params.limit,
      offset: parsed.params.offset,
    });

    const chainCategorySlug = chain.categorySlug ?? 'chains';
    const localizedData = {
      ...data,
      branches: data.branches.map((branch) => ({
        ...branch,
        display_name: formatProductDisplayTitle(
          {
            name: branch.name,
            slug: branch.slug,
            category_slug: branch.category_slug,
          },
          locale,
          { categorySlug: branch.category_slug }
        ),
      })),
    };

    return NextResponse.json(
      {
        ok: true,
        chain: {
          id: chain.id,
          slug: chain.slug,
          name: chain.name,
          display_name: formatProductDisplayTitle(
            {
              name: chain.name,
              slug: chain.slug,
              category_slug: chainCategorySlug,
            },
            locale,
            { categorySlug: chainCategorySlug }
          ),
          category_slug: chainCategorySlug,
        },
        data: localizedData,
      },
      {
        status: 200,
        headers: {
          ...PUBLIC_API_CORS_HEADERS,
          'Cache-Control': 'public, s-maxage=300, stale-while-revalidate=600',
        },
      }
    );
  } catch (err) {
    log.error('GET /api/v1/rate/chains/[slug]/branches failed', {
      err: serializeError(err),
    });
    return jsonApiError(
      500,
      'Failed to load chain branches',
      err,
      PUBLIC_API_ERROR_HEADERS
    );
  }
}
