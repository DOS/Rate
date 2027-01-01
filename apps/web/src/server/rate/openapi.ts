import 'server-only';
import { getCategoryFilterSchema } from '@/lib/category-filters';
import {
  BUSINESS_LISTING_STATUSES,
  BUSINESS_MEMBER_ROLES,
  BUSINESS_TYPES,
  BUSINESS_VERIFICATION_STATUSES,
  LISTING_KINDS,
  LISTING_RELATIONSHIP_ROLES,
} from '@/lib/business-directory';
import {
  ALL_CANONICAL_CATEGORY_SLUGS,
  MAX_VALID_VND_PRICE,
  isOrganizationCategorySlug,
  isPlaceCategorySlug,
} from '@/lib/rate-domain';
import {
  BANK_TYPE_CODES,
  EXTENSION_EXTRACTOR_SOURCES,
  EXTENSION_OBSERVATION_LIMITS,
  EXTENSION_STOCK_STATES,
} from '@repo/shared-data/rules';
import {
  EXTENSION_CAPABILITY_MATRIX,
  EXTENSION_PRICE_VERDICTS,
} from './extension';
import {
  PLACE_CLAIM_STATUSES,
  PLACE_CLAIM_VERIFICATION_METHODS,
} from './place-claims';
import { PLACE_PHOTO_SOURCES, PLACE_PHOTO_STATUSES } from './place-photos';
import { DATA_FRESHNESS_HEADER, PUBLIC_API_ENDPOINTS } from './agent-telemetry';
import {
  PUBLIC_API_BASE_EXPOSE_HEADERS,
  PUBLIC_API_MARKDOWN_EXPOSE_HEADERS,
} from './api-handler';
import { setOwnProperty } from '@/lib/client-guards';

export interface OpenApiParameter {
  name: string;
  in: 'query' | 'path' | 'header';
  required?: boolean;
  style?: 'form' | 'simple';
  explode?: boolean;
  description: string;
  schema: {
    type: string;
    format?: string;
    enum?: string[];
    default?: string | number | boolean;
    minimum?: number;
    maximum?: number;
    multipleOf?: number;
    maxLength?: number;
    maxItems?: number;
    items?: {
      type: string;
      enum?: string[];
    };
  };
}

export interface OpenApiOperation {
  operationId: string;
  summary: string;
  description: string;
  tags: string[];
  security?: Array<Record<string, string[]>>;
  parameters?: OpenApiParameter[];
  requestBody?: {
    required: boolean;
    content: {
      'application/json': {
        schema: Record<string, unknown>;
      };
      'application/x-www-form-urlencoded'?: {
        schema: Record<string, unknown>;
      };
      'multipart/form-data'?: {
        schema: Record<string, unknown>;
      };
    };
  };
  responses: Record<string, OpenApiResponse>;
}

interface OpenApiResponse {
  description: string;
  headers?: Record<
    string,
    { description: string; schema: { type: string; example?: string | number } }
  >;
  content?: {
    'application/json'?: {
      schema: Record<string, unknown>;
    };
    'image/png'?: {
      schema: Record<string, unknown>;
    };
    'text/markdown'?: {
      schema: Record<string, unknown>;
    };
    'text/event-stream'?: {
      schema: Record<string, unknown>;
    };
    'application/x-suggestions+json'?: {
      schema: Record<string, unknown>;
    };
  };
}

const PRICE_CURRENCY_SCHEMA = {
  type: 'string',
  enum: ['VND', 'PCT'],
} as const;

const DEAL_CATEGORY_SLUGS = ALL_CANONICAL_CATEGORY_SLUGS.filter(
  (slug) => !isPlaceCategorySlug(slug) && !isOrganizationCategorySlug(slug)
);

const API_ERROR_REF = { $ref: '#/components/schemas/ApiError' } as const;
const RADAR_REF = {
  $ref: '#/components/schemas/ProductDealRadarSignal',
} as const;
const RADAR_DETAIL_REF = {
  $ref: '#/components/schemas/ProductDealRadarSignalDetail',
} as const;
const MERCHANT_REF = {
  $ref: '#/components/schemas/MerchantSummary',
} as const;
const REVIEW_ITEM_REF = {
  $ref: '#/components/schemas/ReviewItem',
} as const;

const CRITERION_POINTS_ADDITIONAL_PROPERTIES = {
  type: 'object',
  properties: {
    pros: {
      type: 'array',
      items: { type: 'string' },
    },
    cons: {
      type: 'array',
      items: { type: 'string' },
    },
  },
} as const;

function reviewMutationResponseBody() {
  return jsonBody({
    type: 'object',
    properties: {
      ok: { type: 'boolean', example: true },
      mode: { type: 'string', example: 'supabase_rpc' },
      review: { ...REVIEW_ITEM_REF },
    },
  });
}

const NO_STORE_CACHE_CONTROL_HEADER = {
  description:
    'Disables browser and CDN caching (`no-store`) so error responses never poison shared edge caches.',
  schema: { type: 'string', example: 'no-store' },
} as const;

const INTENT_NO_STORE_CACHE_CONTROL_HEADER = {
  description: 'Disables browser and CDN caching (`no-store`).',
  schema: { type: 'string', example: 'no-store' },
} as const;

const X_CONTENT_TYPE_OPTIONS_HEADER = {
  description: 'Prevents MIME sniffing (`nosniff`).',
  schema: { type: 'string', example: 'nosniff' },
} as const;

const ORIGIN_VARY_HEADER = {
  description: 'Indicates response CORS headers vary by `Origin`.',
  schema: { type: 'string', example: 'Origin' },
} as const;

const PRIVATE_NO_STORE_CACHE_CONTROL_HEADER = {
  description:
    'Disables browser and shared CDN caching (`private, no-store`) for caller-scoped responses.',
  schema: { type: 'string', example: 'private, no-store' },
} as const;

const ASSISTANT_VARY_HEADER = {
  description: 'Varies by request origin, cookies, and authorization.',
  schema: { type: 'string', example: 'Origin, Cookie, Authorization' },
} as const;

function publicCacheControlHeader(
  healthyValue: string,
  options?: {
    degradedReason?: string;
    extraNotes?: string;
    errorNote?: string;
  }
) {
  const parts = [
    `Public CDN cache policy (\`${healthyValue}\`) on healthy reads.`,
  ];
  if (options?.degradedReason) {
    parts.push(`Returns \`no-store\` when ${options.degradedReason}.`);
  }
  if (options?.extraNotes) {
    parts.push(options.extraNotes);
  }
  parts.push(options?.errorNote ?? 'Error responses return `no-store`.');
  return {
    description: parts.join(' '),
    schema: { type: 'string', example: healthyValue },
  };
}

/** A 4xx/5xx answer: every error body is an `ApiError` (DOS/Rate#1359). */
function errorResponse(
  description: string,
  headers?: OpenApiResponse['headers']
): OpenApiResponse {
  return {
    description,
    ...(headers ? { headers } : {}),
    content: { 'application/json': { schema: { ...API_ERROR_REF } } },
  };
}

function publicNoStoreErrorResponse(description: string): OpenApiResponse {
  return errorResponse(description, {
    'Cache-Control': NO_STORE_CACHE_CONTROL_HEADER,
  });
}

function publicActiveLimitErrorResponse(
  description: string,
  maxRequests = 60,
  windowSeconds = 60,
  options?: {
    rateLimitNote?: string;
    remainingNote?: string;
    resetNote?: string;
  }
): OpenApiResponse {
  const noteSuffix = options?.rateLimitNote ? ` ${options.rateLimitNote}` : '';
  const remainingSuffix = options?.remainingNote
    ? ` ${options.remainingNote}`
    : '';
  const resetSuffix = options?.resetNote ? ` ${options.resetNote}` : '';
  return errorResponse(description, {
    'Cache-Control': NO_STORE_CACHE_CONTROL_HEADER,
    'X-Content-Type-Options': X_CONTENT_TYPE_OPTIONS_HEADER,
    [DATA_FRESHNESS_HEADER]: {
      ...RATE_DATA_FRESHNESS_HEADER_SPEC,
      description:
        'Freshness timestamp header; always emitted as `unknown` on error responses.',
      schema: { type: 'string', example: 'unknown' },
    },
    'RateLimit-Limit': {
      description: `Maximum requests permitted in the active ${windowSeconds}s rate-limit window.${noteSuffix}`,
      schema: { type: 'integer', example: maxRequests },
    },
    'RateLimit-Remaining': {
      description: `Remaining requests in the active ${windowSeconds}s rate-limit window.${remainingSuffix}`,
      schema: { type: 'integer', example: Math.max(0, maxRequests - 1) },
    },
    'RateLimit-Reset': {
      description: `Seconds until the active ${windowSeconds}s rate-limit window resets.${resetSuffix}`,
      schema: { type: 'integer', example: windowSeconds },
    },
    'RateLimit-Policy': {
      description: `Structured RFC RateLimit-Policy header advertising the ${maxRequests} req/min quota and ${windowSeconds}s window.${noteSuffix}`,
      schema: { type: 'string', example: `${maxRequests};w=${windowSeconds}` },
    },
    'Access-Control-Expose-Headers': {
      description: 'Response headers readable by cross-origin browser clients.',
      schema: {
        type: 'string',
        example: PUBLIC_API_BASE_EXPOSE_HEADERS,
      },
    },
  });
}

const PUBLIC_RATE_LIMIT_RESPONSE_HEADERS: Record<
  string,
  { description: string; schema: { type: string; example?: string | number } }
> = {
  'RateLimit-Limit': {
    description:
      'Maximum requests permitted in the active public API rate-limit window.',
    schema: { type: 'integer', example: 120 },
  },
  'RateLimit-Remaining': {
    description: 'Remaining requests in the active rate-limit window.',
    schema: { type: 'integer', example: 119 },
  },
  'RateLimit-Reset': {
    description: 'Seconds until the active rate-limit window resets.',
    schema: { type: 'integer', example: 60 },
  },
  'RateLimit-Policy': {
    description:
      'Structured RFC RateLimit-Policy header advertising quota and window duration in seconds.',
    schema: { type: 'string', example: '120;w=60' },
  },
};

/**
 * Shared OpenAPI response header spec for `X-Rate-Data-Freshness`
 * (DOS/Rate#6218). Attached to instrumented public agent routes that emit the
 * header at runtime.
 */
export const RATE_DATA_FRESHNESS_HEADER_SPEC = {
  description:
    'ISO-8601 UTC timestamp of the newest observed data record included in the response, or `unknown` when unavailable, empty, or not applicable (for example static specs).',
  schema: {
    type: 'string',
    example: '2026-12-28T00:00:00.000Z',
  },
} as const;

const STATIC_PUBLIC_200_RUNTIME_HEADERS: Record<
  string,
  { description: string; schema: { type: string; example?: string | number } }
> = {
  'X-Content-Type-Options': X_CONTENT_TYPE_OPTIONS_HEADER,
  [DATA_FRESHNESS_HEADER]: RATE_DATA_FRESHNESS_HEADER_SPEC,
  'RateLimit-Limit': {
    description:
      'Static policy limit (120) emitted on 200 responses from shared public API CORS headers.',
    schema: { type: 'integer', example: 120 },
  },
  'RateLimit-Remaining': {
    description:
      'Static policy limit (120) emitted on 200 responses (no per-caller counter is decremented).',
    schema: { type: 'integer', example: 120 },
  },
  'RateLimit-Reset': {
    description:
      'Static policy window duration in seconds (60) emitted on 200 responses.',
    schema: { type: 'integer', example: 60 },
  },
  'RateLimit-Policy': {
    description:
      'Structured RFC RateLimit-Policy header advertising the static 120 req/min policy and window duration in seconds (`120;w=60`).',
    schema: { type: 'string', example: '120;w=60' },
  },
  'Access-Control-Expose-Headers': {
    description: 'Response headers readable by cross-origin browser clients.',
    schema: {
      type: 'string',
      example: PUBLIC_API_BASE_EXPOSE_HEADERS,
    },
  },
};

const BUSINESS_PUBLIC_200_RUNTIME_HEADERS: Record<
  string,
  { description: string; schema: { type: string; example?: string | number } }
> = {
  Vary: ORIGIN_VARY_HEADER,
  ...STATIC_PUBLIC_200_RUNTIME_HEADERS,
  'RateLimit-Limit': {
    description:
      'Static policy limit (120) emitted on healthy 200 responses from shared public API rate-limit headers. Omitted on degraded `no-store` responses.',
    schema: { type: 'integer', example: 120 },
  },
  'RateLimit-Remaining': {
    description:
      'Static policy limit (120) emitted on healthy 200 responses (no per-caller counter is decremented). Omitted on degraded `no-store` responses.',
    schema: { type: 'integer', example: 120 },
  },
  'RateLimit-Reset': {
    description:
      'Static policy window duration in seconds (60) emitted on healthy 200 responses. Omitted on degraded `no-store` responses.',
    schema: { type: 'integer', example: 60 },
  },
  'RateLimit-Policy': {
    description:
      'Structured RFC RateLimit-Policy header advertising the static 120 req/min policy and window duration in seconds (`120;w=60`) on healthy 200 responses. Omitted on degraded `no-store` responses.',
    schema: { type: 'string', example: '120;w=60' },
  },
  'Access-Control-Expose-Headers': {
    description:
      'Response headers readable by cross-origin browser clients on healthy 200 responses. On degraded `no-store` responses, `RateLimit-*` headers are omitted and this header exposes `X-Rate-Data-Freshness` only.',
    schema: {
      type: 'string',
      example: PUBLIC_API_BASE_EXPOSE_HEADERS,
    },
  },
};

const OPENAPI_COMPONENT_HEADERS: Record<
  string,
  { description: string; schema: { type: string; example?: string | number } }
> = {
  ...PUBLIC_RATE_LIMIT_RESPONSE_HEADERS,
  [DATA_FRESHNESS_HEADER]: RATE_DATA_FRESHNESS_HEADER_SPEC,
  'Cache-Control': {
    description:
      'Edge and browser cache directive: `public, s-maxage=...` on healthy public reads, `no-store` when auxiliary DB reads degrade or on error responses (`private, no-store` on authenticated or cookie-customized responses).',
    schema: {
      type: 'string',
      example: 'public, s-maxage=60, stale-while-revalidate=300',
    },
  },
  'Retry-After': {
    description: 'Seconds to wait before retrying after HTTP 429 or 503.',
    schema: { type: 'integer', example: 60 },
  },
  Deprecation: {
    description:
      'RFC 8594 deprecation timestamp or boolean signaling an upcoming breaking successor version.',
    schema: { type: 'string', example: '@1798761600' },
  },
  Sunset: {
    description:
      'RFC 8594 HTTP-date after which a deprecated major version will stop serving traffic (minimum 90 days, standard 180 days notice).',
    schema: { type: 'string', example: 'Sat, 01 Jan 2028 00:00:00 GMT' },
  },
};

/**
 * A rate limit's 429: `code: RATE_LIMIT_EXCEEDED` and `Retry-After`, the
 * limit's window in seconds (DOS/Rate#1307, #1377, #1400).
 */
function rateLimitedResponse(
  description: string,
  retryAfterSeconds = 60,
  maxRequests = 60,
  extraHeaders?: OpenApiResponse['headers']
): OpenApiResponse {
  return {
    ...errorResponse(
      `${description} The body has \`code: "RATE_LIMIT_EXCEEDED"\`.`
    ),
    headers: {
      ...(extraHeaders ?? {}),
      'Retry-After': {
        description: 'Seconds to wait before retrying.',
        schema: { type: 'integer', example: retryAfterSeconds },
      },
      'RateLimit-Limit': {
        description:
          'Maximum requests permitted in the active rate-limit window.',
        schema: { type: 'integer', example: maxRequests },
      },
      'RateLimit-Remaining': {
        description:
          'Remaining requests in the active rate-limit window (0 on 429).',
        schema: { type: 'integer', example: 0 },
      },
      'RateLimit-Reset': {
        description: 'Seconds until the active rate-limit window resets.',
        schema: { type: 'integer', example: retryAfterSeconds },
      },
      'RateLimit-Policy': {
        description:
          'Structured RFC RateLimit-Policy header advertising quota and window duration in seconds.',
        schema: {
          type: 'string',
          example: `${maxRequests};w=${retryAfterSeconds}`,
        },
      },
    },
  };
}

function publicRateLimitedResponse(
  description: string,
  retryAfterSeconds = 60,
  maxRequests = 60,
  options?: {
    deploymentScopedOmission?: boolean;
    includesIngressScope?: boolean;
    includePublicErrorHeaders?: boolean;
  }
): OpenApiResponse {
  const base = rateLimitedResponse(
    description,
    retryAfterSeconds,
    maxRequests,
    {
      'Cache-Control': NO_STORE_CACHE_CONTROL_HEADER,
      ...(options?.includePublicErrorHeaders
        ? {
            'X-Content-Type-Options': X_CONTENT_TYPE_OPTIONS_HEADER,
            [DATA_FRESHNESS_HEADER]: {
              ...RATE_DATA_FRESHNESS_HEADER_SPEC,
              description:
                'Freshness timestamp header; always emitted as `unknown` on 429 responses.',
              schema: { type: 'string', example: 'unknown' },
            },
            'Access-Control-Expose-Headers': {
              description:
                'Response headers readable by cross-origin browser clients on 429 responses.',
              schema: {
                type: 'string',
                example: `Retry-After, ${PUBLIC_API_BASE_EXPOSE_HEADERS}`,
              },
            },
          }
        : {}),
    }
  );
  if (!options?.deploymentScopedOmission) {
    return base;
  }
  const activeScopes = options.includesIngressScope
    ? 'client-scope and ingress-scope'
    : 'client-scope';
  const omitNote = 'omitted on deployment-scope 429 denials';
  return {
    ...base,
    headers: {
      ...(base.headers ?? {}),
      Vary: {
        description: 'Indicates response CORS headers vary by `Origin`.',
        schema: { type: 'string', example: 'Origin' },
      },
      'Retry-After': {
        description: `Seconds to wait before retrying (clamped finite positive integer in \`[1, 3600]\`, defaulting to \`5\`). Always emitted on ${activeScopes} and deployment-scope 429 denials.`,
        schema: { type: 'integer', example: retryAfterSeconds },
      },
      'RateLimit-Limit': {
        description: `Maximum requests permitted in the active rate-limit window (${omitNote}).`,
        schema: { type: 'integer', example: maxRequests },
      },
      'RateLimit-Remaining': {
        description: `Remaining requests in the active rate-limit window (0 on ${activeScopes} 429s; ${omitNote}).`,
        schema: { type: 'integer', example: 0 },
      },
      'RateLimit-Reset': {
        description: `Seconds until the active rate-limit window resets (${omitNote}).`,
        schema: { type: 'integer', example: retryAfterSeconds },
      },
      'RateLimit-Policy': {
        description: `Structured RFC RateLimit-Policy header advertising quota and window duration in seconds (${omitNote}).`,
        schema: {
          type: 'string',
          example: `${maxRequests};w=${retryAfterSeconds}`,
        },
      },
      [DATA_FRESHNESS_HEADER]: {
        ...RATE_DATA_FRESHNESS_HEADER_SPEC,
        description:
          'Freshness timestamp header; always emitted as `unknown` on 429 responses.',
        schema: { type: 'string', example: 'unknown' },
      },
      'Access-Control-Expose-Headers': {
        description: `Exposes \`RateLimit-Limit, RateLimit-Remaining, RateLimit-Reset, RateLimit-Policy, Retry-After, X-Rate-Data-Freshness\` on ${activeScopes} 429 denials, or \`Retry-After, X-Rate-Data-Freshness\` only on deployment-scope 429 denials.`,
        schema: {
          type: 'string',
          example: 'Retry-After, X-Rate-Data-Freshness',
        },
      },
    },
  };
}

const ASSISTANT_PRIVATE_RESPONSE_HEADERS: Record<
  string,
  { description: string; schema: { type: string; example?: string | number } }
> = {
  'Cache-Control': PRIVATE_NO_STORE_CACHE_CONTROL_HEADER,
  Vary: ASSISTANT_VARY_HEADER,
  'X-Content-Type-Options': X_CONTENT_TYPE_OPTIONS_HEADER,
};

function assistantErrorResponse(
  description: string,
  options?: {
    retryAfterDescription?: string;
    retryAfterExample?: number;
  }
): OpenApiResponse {
  const headers: NonNullable<OpenApiResponse['headers']> = {
    ...ASSISTANT_PRIVATE_RESPONSE_HEADERS,
    ...(options?.retryAfterDescription !== undefined ||
    options?.retryAfterExample !== undefined
      ? {
          'Retry-After': {
            description:
              options.retryAfterDescription ??
              'Optional seconds to wait before retrying.',
            schema: {
              type: 'integer',
              example: options.retryAfterExample ?? 2,
            },
          },
        }
      : {}),
  };
  return errorResponse(description, headers);
}

/**
 * 429 response for DOS Claw assistant endpoints: emits `Cache-Control: private, no-store`,
 * `Vary`, `X-Content-Type-Options: nosniff`, `Retry-After`, and
 * `RateLimit-Limit`/`Remaining`/`Reset`/`Policy` on local quota denials. Upstream 429s
 * (`UPSTREAM_RATE_LIMITED`) emit `Cache-Control`, `Vary`, `X-Content-Type-Options`, and
 * `Retry-After` only.
 */
function assistantRateLimitedResponse(
  description: string,
  limitExample: number,
  options?: {
    retryAfterExample?: number;
    rateLimitLimitDescription?: string;
    rateLimitResetDescription?: string;
    policyExample?: string;
    rateLimitPolicyDescription?: string;
  }
): OpenApiResponse {
  const retryAfterExample = options?.retryAfterExample ?? 60;
  const policyExample = options?.policyExample ?? `${limitExample};w=60`;
  return errorResponse(description, {
    'Cache-Control': PRIVATE_NO_STORE_CACHE_CONTROL_HEADER,
    Vary: ASSISTANT_VARY_HEADER,
    'X-Content-Type-Options': {
      description: 'Prevents MIME sniffing (`nosniff`).',
      schema: { type: 'string', example: 'nosniff' },
    },
    'Retry-After': {
      description:
        'Seconds to wait before retrying. On upstream `UPSTREAM_RATE_LIMITED` 429s, parsed from upstream `Retry-After` (capped at 120s, defaulting to 15s).',
      schema: { type: 'integer', example: retryAfterExample },
    },
    'RateLimit-Limit': {
      description:
        options?.rateLimitLimitDescription ??
        'Maximum requests permitted in the active per-instance rate-limit window (omitted on upstream `UPSTREAM_RATE_LIMITED` 429s).',
      schema: { type: 'integer', example: limitExample },
    },
    'RateLimit-Remaining': {
      description:
        'Remaining requests in the active rate-limit window (0 on local 429s; omitted on upstream `UPSTREAM_RATE_LIMITED` 429s).',
      schema: { type: 'integer', example: 0 },
    },
    'RateLimit-Reset': {
      description:
        options?.rateLimitResetDescription ??
        'Seconds until the active rate-limit window resets (omitted on upstream `UPSTREAM_RATE_LIMITED` 429s).',
      schema: { type: 'integer', example: retryAfterExample },
    },
    'RateLimit-Policy': {
      description:
        options?.rateLimitPolicyDescription ??
        'Structured RFC RateLimit-Policy header advertising the active local bucket quota and window in seconds (`60` for minute/control buckets, `86400` for daily quota buckets; omitted on upstream `UPSTREAM_RATE_LIMITED` 429s).',
      schema: { type: 'string', example: policyExample },
    },
  });
}

/**
 * The 429 of the inspection routes (`/lookup`, `/inspect`, `/origin-lookup`,
 * `/origin-evidence/{uid}`): 30 requests per minute per client IP, counted on
 * each server instance (DOS/Rate#1307).
 */
function inspectRateLimitedResponse(): OpenApiResponse {
  return publicRateLimitedResponse(
    'More than 30 requests per minute from this client IP (shared by `/lookup`, `/inspect`, `/origin-lookup`, and `/origin-evidence/{uid}`, counted on each server instance).',
    60,
    30,
    { includePublicErrorHeaders: true }
  );
}

const INTENT_PARSE_EXPOSE_HEADERS =
  'RateLimit-Limit, RateLimit-Remaining, RateLimit-Reset, RateLimit-Policy, Retry-After';

const INTENT_FRESHNESS_EXPOSE_HEADERS =
  'RateLimit-Limit, RateLimit-Remaining, RateLimit-Reset, RateLimit-Policy, Retry-After, X-Rate-Data-Freshness';

function intentErrorResponse(
  description: string,
  includeFreshnessHeader: boolean,
  options?: {
    rateLimit?: {
      readonly limit: number;
      readonly remaining: number;
      readonly note?: string;
    };
    extraHeaders?: OpenApiResponse['headers'];
  }
): OpenApiResponse {
  const exposeHeaders = includeFreshnessHeader
    ? INTENT_FRESHNESS_EXPOSE_HEADERS
    : INTENT_PARSE_EXPOSE_HEADERS;
  const rl = options?.rateLimit;
  const rlNoteSuffix = rl?.note ? ` ${rl.note}` : '';
  const rateLimitHeaders: NonNullable<OpenApiResponse['headers']> = rl
    ? {
        'RateLimit-Limit': {
          description: `Maximum requests or match units permitted per minute from this client IP.${rlNoteSuffix}`,
          schema: { type: 'integer', example: rl.limit },
        },
        'RateLimit-Remaining': {
          description: `Remaining requests or match units in the active 60s client window.${rlNoteSuffix}`,
          schema: { type: 'integer', example: rl.remaining },
        },
        'RateLimit-Reset': {
          description: `Seconds until the active 60s client rate-limit window resets.${rlNoteSuffix}`,
          schema: { type: 'integer', example: 60 },
        },
        'RateLimit-Policy': {
          description: `Structured RFC RateLimit-Policy header advertising the ${rl.limit} req/min client quota and 60s window.${rlNoteSuffix}`,
          schema: { type: 'string', example: `${rl.limit};w=60` },
        },
      }
    : {};
  const headers: NonNullable<OpenApiResponse['headers']> = {
    ...(includeFreshnessHeader
      ? {
          [DATA_FRESHNESS_HEADER]: {
            ...RATE_DATA_FRESHNESS_HEADER_SPEC,
            description:
              'Freshness timestamp header; always emitted as `unknown` on error responses.',
            schema: { type: 'string', example: 'unknown' },
          },
        }
      : {}),
    'Cache-Control': INTENT_NO_STORE_CACHE_CONTROL_HEADER,
    Vary: ORIGIN_VARY_HEADER,
    'X-Content-Type-Options': X_CONTENT_TYPE_OPTIONS_HEADER,
    ...rateLimitHeaders,
    'Access-Control-Expose-Headers': {
      description: includeFreshnessHeader
        ? 'Response headers readable by cross-origin browser clients.'
        : 'Response headers readable by cross-origin browser clients (`intent-parse` omits `X-Rate-Data-Freshness`).',
      schema: {
        type: 'string',
        example: exposeHeaders,
      },
    },
    ...(options?.extraHeaders ?? {}),
  };
  return errorResponse(description, headers);
}

function intentRateLimitedResponse(
  description: string,
  includeFreshnessHeader: boolean,
  maxRequests: number,
  options?: {
    deploymentScopedOmission?: boolean;
    includesIngressScope?: boolean;
  }
): OpenApiResponse {
  const base = publicRateLimitedResponse(description, 60, maxRequests, options);
  return {
    ...base,
    headers: {
      ...(base.headers ?? {}),
      Vary: ORIGIN_VARY_HEADER,
      'X-Content-Type-Options': X_CONTENT_TYPE_OPTIONS_HEADER,
      ...(includeFreshnessHeader
        ? {}
        : {
            'Access-Control-Expose-Headers': {
              description:
                'Response headers readable by cross-origin browser clients (`intent-parse` omits `X-Rate-Data-Freshness`).',
              schema: {
                type: 'string',
                example: INTENT_PARSE_EXPOSE_HEADERS,
              },
            },
          }),
    },
  };
}

/**
 * A product's score out of 5 on each criterion, null when there is no real
 * score for it (never derived from the star rating; DOS/Rate#1143). Earbuds
 * have no `screen` criterion, so theirs is always null.
 */
const CRITERIA_SCORES = {
  type: 'object',
  description:
    'Score out of 5 per criterion, from the scores stored for that criterion only: the reviewers\' score once 3 or more reviewers rated it, else an expert score. `null` means not enough data ("Chưa đủ dữ liệu"): it is never derived from the star rating, and a null criterion is left out of the combined score. Criterion rankings and persona weights use a reviewers\' score only from 5 reviewers on. Earbuds have no `screen` criterion.',
  properties: Object.fromEntries(
    ['screen', 'performance', 'camera', 'battery', 'value'].map((c) => [
      c,
      { type: ['number', 'null'], minimum: 0, maximum: 5 },
    ])
  ),
} as const;

/** The one rating every page shows (DOS/Rate#1545, design #1531 D3). */
const RATING_SCORE_5 = {
  type: ['number', 'null'],
  minimum: 0,
  maximum: 5,
  description:
    'The product rating every Rate page shows: the stored Bayesian `rating_score` (k = 3, prior ★ 4.2/5, weighted reviews) at one decimal; for a product without one, the weighted user rating, then the marketplace average. `null` when there is none ("Chưa có đánh giá"). `user_score_5` and `combined_score_5` stay for older clients; the combined score only breaks ties between equal ratings.',
} as const;

const VERSUS_OVERALL_SCORE_5 = {
  type: ['number', 'null'],
  minimum: 0,
  maximum: 5,
  description:
    'The overall score that decides the versus result, at one decimal: `rating_score_5`, or for a model with no buyer rating yet its combined score (the expert score and/or the criterion scores). `null` when the product has neither.',
} as const;

const VERSUS_OVERALL_SCORE_SOURCE = {
  type: ['string', 'null'],
  enum: ['buyers', 'expert_criteria', null],
  description:
    'Where `overall_score_5` comes from: `buyers` (the buyer rating, `rating_score_5`) or `expert_criteria` (no buyer rating yet, so the combined score from the expert score and/or the criterion scores, labelled as such on the versus page). `null` when `overall_score_5` is null.',
} as const;

const RATING_NOTE =
  ' Each product carries `rating_score_5`, the one rating every Rate page shows (the stored Bayesian score at one decimal, null when there is none).';

const DISPLAY_LOCALE_PARAM: OpenApiParameter = {
  name: 'locale',
  in: 'query',
  required: false,
  description:
    'Optional display language (`vi` or `en`; defaults to `vi`; inputs longer than 64 characters are truncated before normalization) for the additive `display_name` field while keeping raw `name` unchanged.',
  schema: {
    type: 'string',
    enum: ['vi', 'en'],
    default: 'vi',
    maxLength: 64,
  },
};

const DISPLAY_NAME_SCHEMA = {
  type: 'string',
  description:
    'Localized human-readable product title for the requested `?locale=` (`vi` or `en`, defaulting to `vi`). Raw `name` stays unchanged.',
} as const;

const EXPERT_SCORE_ORIGIN_SCHEMA = {
  type: ['string', 'null'],
  enum: ['external_expert', 'automated_benchmark', 'mixed', null],
  description:
    'Provenance of the stored expert score: `external_expert` for independent publications, labs, or external regulators, `automated_benchmark` when derived solely from first-party Rate telemetry benchmarks (`source_kind = "public_telemetry"` on `rate.vn`), `mixed` when both external expert sources and Rate automated benchmarks exist, or `null` when absent.',
} as const;

const LOCALIZED_DISPLAY_NAMES_MAP_SCHEMA = {
  type: 'object',
  description:
    'Optional map of localized product display titles keyed by locale (`vi`, `en`).',
  properties: {
    vi: { type: 'string' },
    en: { type: 'string' },
  },
  additionalProperties: { type: 'string' },
} as const;

const AUDITED_REVIEW_BASE_REQUIRED = [
  'id',
  'author_name',
  'rating_star',
  'comment',
  'variation',
  'created_at',
  'reviewer_type',
  'upvotes',
  'downvotes',
  'report_count',
  'helpfulness_weight',
  'include_in_rating',
  'criteria_ratings',
  'verdict',
  'fake_probability',
  'flag_category',
  'reason',
  'signals',
  'trust_assessment',
] as const;

const AUDITED_REVIEW_BASE_PROPERTIES: Record<
  string,
  Record<string, unknown>
> = {
  id: { type: 'string', format: 'uuid' },
  author_name: { type: 'string' },
  rating_star: { type: 'number', minimum: 0, maximum: 5 },
  comment: { type: 'string' },
  variation: { type: ['string', 'null'] },
  created_at: { type: 'string', format: 'date-time' },
  reviewer_type: { type: 'string', enum: ['user', 'expert'] },
  upvotes: { type: 'integer', minimum: 0 },
  downvotes: { type: 'integer', minimum: 0 },
  report_count: { type: 'integer', minimum: 0 },
  helpfulness_weight: { type: 'number', minimum: 0 },
  include_in_rating: { type: 'boolean' },
  criteria_ratings: {
    type: 'object',
    additionalProperties: { type: 'number' },
  },
  verdict: {
    type: ['string', 'null'],
    enum: ['authentic', 'suspicious', 'fake', 'unanalyzed', null],
  },
  fake_probability: { type: ['number', 'null'] },
  flag_category: {
    type: 'string',
    enum: [
      'authentic',
      'low_value_coin_spam',
      'seeding_fake',
      'competitor_sabotage',
      'review_bombing',
    ],
  },
  reason: { type: ['string', 'null'] },
  signals: { type: ['object', 'null'], additionalProperties: true },
  trust_assessment: {
    type: 'object',
    additionalProperties: true,
    description:
      'Three-axis review trust assessment (`authenticity`, `independence`, `depth`, `routesTo`, `sponsorshipBadgeVi`, `breakdown`, `wilsonScore`).',
    properties: {
      authenticity: {
        type: 'string',
        enum: [
          'genuine',
          'doubtful',
          'fabricated',
          'sabotage',
          'bombing',
          'copied',
        ],
      },
      independence: {
        type: 'string',
        enum: [
          'organic',
          'affiliate',
          'incentivized',
          'sponsored_balanced',
          'sponsored_promo',
          'undisclosed_paid',
          'conflict_of_interest',
        ],
      },
      depth: { type: 'string' },
      routesTo: { type: 'string', enum: ['product', 'merchant'] },
      sponsorshipBadgeVi: { type: ['string', 'null'] },
      breakdown: { type: 'object', additionalProperties: true },
      wilsonScore: { type: 'number' },
    },
  },
};

const CANONICAL_DIRECTORY_SLUGS = Array.from(
  new Set(
    ALL_CANONICAL_CATEGORY_SLUGS.map(
      (slug) => getCategoryFilterSchema(slug).directorySlug
    )
  )
);

const CATEGORY_CRITERIA_SCORES = {
  type: 'object',
  description:
    'Score out of 5 per category-specific v7/v8 criterion (`getRatingCriteria(category)`), from the scores stored for that criterion only; `null` when there is not enough data.',
  additionalProperties: {
    type: ['number', 'null'],
    minimum: 0,
    maximum: 5,
  },
} as const;

const LEADERBOARD_ENTRY = {
  type: 'object',
  additionalProperties: true,
  properties: {
    slug: { type: 'string' },
    name: { type: 'string' },
    display_name: DISPLAY_NAME_SCHEMA,
    rating_score_5: RATING_SCORE_5,
    expert_score_origin: EXPERT_SCORE_ORIGIN_SCHEMA,
    criteria_scores: CRITERIA_SCORES,
    category_criteria_scores: CATEGORY_CRITERIA_SCORES,
    category_criteria_keys: {
      type: 'array',
      items: { type: 'string' },
      description:
        "Ordered v7/v8 criterion keys for this item's own category (`getRatingCriteria(category)`).",
    },
    deal_radar: RADAR_REF,
    radar_signal: RADAR_REF,
  },
} as const;

/** The `/leaderboard` payload under `data` (DOS/Rate#1377, #2115, #2116). */
const LEADERBOARD_PAYLOAD_PROPERTIES: Record<
  string,
  Record<string, unknown>
> = {
  directory: {
    type: 'string',
    enum: [...CANONICAL_DIRECTORY_SLUGS, 'all'],
    example: 'tech_electronics',
    description:
      'Vertical directory slug for the requested category across all 38 canonical categories, or `all` when `category=all`.',
  },
  category: { type: 'string' },
  criterion: { type: 'string' },
  price_segment: { type: 'string' },
  brand: { type: 'string' },
  category_criteria_keys: {
    type: ['array', 'null'],
    items: { type: 'string' },
    description:
      'Ordered v7/v8 criterion keys for the requested category (`null` when `category=all`).',
  },
  total_matched: { type: 'integer' },
  returned_count: { type: 'integer' },
  compare_top_3_url: { type: ['string', 'null'] },
  podium_top_3: { type: 'array', items: LEADERBOARD_ENTRY },
  items: { type: 'array', items: LEADERBOARD_ENTRY },
};

/**
 * The same payload repeated at the top level for older clients, each field
 * deprecated in favour of `data` (DOS/Rate#1377).
 */
function leaderboardTopLevelMirror(): Record<string, Record<string, unknown>> {
  return Object.fromEntries(
    Object.entries(LEADERBOARD_PAYLOAD_PROPERTIES).map(([key, schema]) => [
      key,
      {
        ...schema,
        deprecated: true,
        description: `The same as \`data.${key}\`, kept for older clients.`,
      },
    ])
  );
}

function jsonBody(schema: Record<string, unknown>) {
  return { 'application/json': { schema } } as const;
}

export interface RateOpenApiDocument {
  openapi: '3.1.0';
  info: {
    title: string;
    version: string;
    summary: string;
    description: string;
    'x-versioning-policy': {
      strategy: 'url_path_major_version';
      currentMajor: 'v1';
      basePath: '/api/v1/rate';
      compatibilityGuarantee: string;
      breakingChangeNoticeDays: number;
      deprecationHeaders: readonly ['Deprecation', 'Sunset', 'Link'];
      rateLimitHeaders: readonly [
        'RateLimit-Limit',
        'RateLimit-Remaining',
        'RateLimit-Reset',
        'RateLimit-Policy',
        'Retry-After',
      ];
    };
    license: {
      name: string;
      url: string;
    };
    contact: {
      name: string;
      url: string;
    };
  };
  servers: Array<{
    url: string;
    description: string;
  }>;
  tags: Array<{
    name: string;
    description: string;
  }>;
  paths: Record<string, Record<string, OpenApiOperation>>;
  components: {
    headers: Record<
      string,
      {
        description: string;
        schema: { type: string; example?: string | number };
      }
    >;
    securitySchemes?: Record<string, Record<string, unknown>>;
    schemas: Record<string, Record<string, unknown>>;
  };
}

const DEFAULT_OPENAPI_ORIGIN = 'https://rate.vn';
const MAX_RAW_OPENAPI_ORIGIN_LENGTH = 512;
const MAX_TRIMMED_OPENAPI_ORIGIN_LENGTH = 256;
const HAS_LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

function stripTrailingSlashes(value: string): string {
  let end = value.length;
  while (end > 0 && value.charCodeAt(end - 1) === 47) {
    end -= 1;
  }
  return end === value.length ? value : value.slice(0, end);
}

function ownRecordProp(obj: unknown, key: string): unknown {
  if (typeof obj !== 'object' || obj === null) return undefined;
  try {
    return Object.prototype.hasOwnProperty.call(obj, key)
      ? (obj as Record<string, unknown>)[key]
      : undefined;
  } catch {
    return undefined;
  }
}

export function normalizeOpenApiServerOrigin(
  rawBaseUrl?: string | null
): string {
  if (typeof rawBaseUrl !== 'string') return DEFAULT_OPENAPI_ORIGIN;
  if (
    rawBaseUrl.length > MAX_RAW_OPENAPI_ORIGIN_LENGTH ||
    /\p{Cc}/u.test(rawBaseUrl) ||
    HAS_LONE_SURROGATE_RE.test(rawBaseUrl)
  ) {
    return DEFAULT_OPENAPI_ORIGIN;
  }
  const trimmed = rawBaseUrl.trim();
  if (
    !trimmed ||
    trimmed.length > MAX_TRIMMED_OPENAPI_ORIGIN_LENGTH ||
    /[\s\p{Cc}]/u.test(trimmed)
  ) {
    return DEFAULT_OPENAPI_ORIGIN;
  }
  const schemeSep = trimmed.indexOf('://');
  if (schemeSep <= 0) {
    return DEFAULT_OPENAPI_ORIGIN;
  }
  const afterScheme = trimmed.slice(schemeSep + 3);
  const pathStart = afterScheme.search(/[/?#]/);
  const authority =
    pathStart >= 0 ? afterScheme.slice(0, pathStart) : afterScheme;
  if (!authority || authority.includes('@')) {
    return DEFAULT_OPENAPI_ORIGIN;
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return DEFAULT_OPENAPI_ORIGIN;
    }
    if (parsed.username || parsed.password) {
      return DEFAULT_OPENAPI_ORIGIN;
    }
    const host = parsed.hostname.toLowerCase();
    if (
      !host ||
      host.startsWith('.') ||
      host.endsWith('.') ||
      host.includes('..') ||
      /[\s\p{Cc}]/u.test(host) ||
      HAS_LONE_SURROGATE_RE.test(host)
    ) {
      return DEFAULT_OPENAPI_ORIGIN;
    }
    const isLoopback =
      host === 'localhost' ||
      host === '127.0.0.1' ||
      host === '[::1]' ||
      host === '::1';
    if (
      !isLoopback &&
      parsed.port !== '' &&
      parsed.port !== '80' &&
      parsed.port !== '443'
    ) {
      return DEFAULT_OPENAPI_ORIGIN;
    }
    if (
      !isLoopback &&
      (!host.includes('.') ||
        host.startsWith('[') ||
        host.endsWith('.localhost') ||
        host.endsWith('.local') ||
        host.endsWith('.internal') ||
        /^\d+(?:\.\d+){3}$/.test(host))
    ) {
      return DEFAULT_OPENAPI_ORIGIN;
    }
    const normalizedOrigin = stripTrailingSlashes(parsed.origin);
    if (
      !normalizedOrigin ||
      normalizedOrigin === 'null' ||
      /[\s\p{Cc}]/u.test(normalizedOrigin) ||
      HAS_LONE_SURROGATE_RE.test(normalizedOrigin)
    ) {
      return DEFAULT_OPENAPI_ORIGIN;
    }
    return normalizedOrigin;
  } catch {
    return DEFAULT_OPENAPI_ORIGIN;
  }
}

function buildBaseRateOpenApiSpec(
  baseUrl = 'https://rate.vn'
): RateOpenApiDocument {
  const safeBaseUrl = normalizeOpenApiServerOrigin(baseUrl);
  const categorySlugs = [...ALL_CANONICAL_CATEGORY_SLUGS];
  const supportedPlatforms = Object.keys(EXTENSION_CAPABILITY_MATRIX);

  return {
    openapi: '3.1.0',
    info: {
      title: 'Rate Open-Core Intelligence REST API v1',
      version: '1.10.1',
      summary:
        'Standardized Category Specs, Price History, Deal Radar & AI Review Auditing API',
      description:
        'OpenAPI 3.1 specification for the Rate REST API v1. The website, the Rate browser extension (22 Vietnamese marketplaces and retailers), the Rate MCP Server (https://mcp.rate.vn), and open e-commerce research all use these endpoints. Versioning & Deprecation Policy: all endpoints use explicit URL-path major versioning (`/api/v1/rate/*`, canonical `https://api.rate.vn/v1/*`). Changes within `v1` are strictly additive and backwards-compatible (optional query parameters and additive JSON fields only). Breaking changes require a new major path (`/api/v2/rate/*`) and at least 90 days minimum (180 days standard) advance notice communicated via RFC 8594 `Deprecation` and `Sunset` response headers plus `Link: <...>; rel="successor-version"`. Public read routes advertise RFC `RateLimit-Limit`, `RateLimit-Remaining`, `RateLimit-Reset`, and `RateLimit-Policy` headers (plus `Retry-After` on HTTP 429).',
      'x-versioning-policy': {
        strategy: 'url_path_major_version',
        currentMajor: 'v1',
        basePath: '/api/v1/rate',
        compatibilityGuarantee:
          'Strictly additive backwards-compatible evolution within /api/v1/rate/*; breaking changes launch under a new major path prefix.',
        breakingChangeNoticeDays: 180,
        deprecationHeaders: ['Deprecation', 'Sunset', 'Link'],
        rateLimitHeaders: [
          'RateLimit-Limit',
          'RateLimit-Remaining',
          'RateLimit-Reset',
          'RateLimit-Policy',
          'Retry-After',
        ],
      },
      license: {
        name: 'MIT Open-Core License',
        url: 'https://github.com/DOS/Rate',
      },
      contact: {
        name: 'DOS Ecosystem & Rate Architecture Team',
        url: 'https://rate.vn/developers',
      },
    },
    servers: [
      {
        url: safeBaseUrl,
        description: 'Rate Production / Active Origin',
      },
    ],
    tags: [
      {
        name: 'Products & Specs',
        description:
          'Standardized master products (`rate.master_products`) with category-scoped technical specifications and Rate logarithmic scores.',
      },
      {
        name: 'Comparison & Watchlist',
        description:
          'Cross-model specification comparison and multi-product price alert tracking.',
      },
      {
        name: 'URL Inspector & Extension MV3',
        description:
          'Real-time URL/SKU canonicalization, 22-platform hybrid lookup, evidence-based price verdict, and zero-trust quarantine ingestion.',
      },
      {
        name: 'Merchants & Dual Risk Score',
        description:
          'Merchant directory (`rate.merchants`) combining DOSafe Threat Intel Risk and AI Review Seeding Risk.',
      },
      {
        name: 'Community Reviews & Voting',
        description:
          'AI-audited product reviews (`rate.reviews`) and SHA-256 voter-hashed helpful/report votes (`rate.review_votes`).',
      },
      {
        name: 'Platform Telemetry',
        description:
          'Live database telemetry and OpenAPI 3.1 discovery endpoints.',
      },
    ],
    paths: {
      '/api/v1/rate/places/{id}/google-photos': {
        get: {
          operationId: 'getPlaceGooglePhotos',
          summary:
            'Live Google Maps photos for a published place that has no photos of its own',
          description:
            'The gallery behind the temporary Google photo bridge on a place page: up to 4 photos after the cover, fetched live from Google Places and never stored, each with its author attribution and a Google Maps link. Takes the place master id only (never a Google place id). Answers `photos: []` when the place has 3 or more own photos, has no Google place id, or Google is off (no key, daily cap used, quota stop). Fail-fast validates bounded request URLs and query parameters before charging the 12/min rate limiter (<= 8,192 chars, <= 64 query params, `http:`/`https:` scheme, rejecting protocol-relative `//`, backslash `/\\`/`\\`, ASCII control chars, and raw UTF-16 lone surrogates with HTTP 400 `code: "INVALID_QUERY"`). Every response sets `Cache-Control: private, no-store, max-age=0` and `X-Content-Type-Options: nosniff`. Invalid place ids, malformed route params, or unpublished places return HTTP 404 with body `{ "error": "Not found" }` (without `ok` or `code`). Exceeding 12 gallery opens per minute from one client returns HTTP 429 (`code: "RATE_LIMIT_EXCEEDED"`) with `Cache-Control: private, no-store, max-age=0`, `X-Content-Type-Options: nosniff`, `Retry-After`, `RateLimit-Limit`, `RateLimit-Remaining`, `RateLimit-Reset`, `RateLimit-Policy: 12;w=60`, and `Access-Control-Expose-Headers: Retry-After, RateLimit-Limit, RateLimit-Remaining, RateLimit-Reset, RateLimit-Policy`. Same-origin use by the place page; not a catalog data endpoint, and the response is never cacheable because a photo URL is short lived.',
          tags: ['Products & Specs'],
          parameters: [
            {
              name: 'id',
              in: 'path',
              required: true,
              description: 'UUID of a published place master record.',
              schema: { type: 'string', format: 'uuid' },
            },
            {
              name: 'skip',
              in: 'query',
              required: false,
              description:
                'Photos to skip: `1` when the cover on the page is already a Google photo, else `0`.',
              schema: { type: 'string', enum: ['0', '1'], default: '0' },
            },
          ],
          responses: {
            '200': {
              description:
                'Photos (possibly none) and the place Google Maps link.',
              headers: {
                'Cache-Control': {
                  description:
                    'Never cached: Google photo URLs are short lived.',
                  schema: {
                    type: 'string',
                    example: 'private, no-store, max-age=0',
                  },
                },
                'X-Content-Type-Options': {
                  description: 'Prevents MIME sniffing (`nosniff`).',
                  schema: { type: 'string', example: 'nosniff' },
                },
              },
              content: jsonBody({
                type: 'object',
                required: ['photos', 'mapsUri'],
                properties: {
                  photos: {
                    type: 'array',
                    items: {
                      type: 'object',
                      required: ['uri', 'attributions'],
                      properties: {
                        uri: { type: 'string', format: 'uri' },
                        width: { type: ['integer', 'null'] },
                        height: { type: ['integer', 'null'] },
                        attributions: {
                          type: 'array',
                          items: {
                            type: 'object',
                            required: ['name'],
                            properties: {
                              name: { type: 'string' },
                              url: { type: ['string', 'null'], format: 'uri' },
                            },
                          },
                        },
                      },
                    },
                  },
                  mapsUri: { type: ['string', 'null'], format: 'uri' },
                },
              }),
            },
            '400': errorResponse(
              'Invalid or malformed request URL or query parameters (exceeding 8,192 chars, exceeding 64 query params, non-`http:`/`https:` scheme, protocol-relative `//`, backslash `/\\`/`\\`, ASCII control chars, or raw UTF-16 lone surrogates; rejected fail-fast before charging the 12/min rate limiter; `code: "INVALID_QUERY"`). Always returned with `Cache-Control: private, no-store, max-age=0` and `X-Content-Type-Options: nosniff`.',
              {
                'Cache-Control': {
                  description:
                    'Never cached: invalid query responses are private and non-cacheable.',
                  schema: {
                    type: 'string',
                    example: 'private, no-store, max-age=0',
                  },
                },
                'X-Content-Type-Options': {
                  description: 'Prevents MIME sniffing (`nosniff`).',
                  schema: { type: 'string', example: 'nosniff' },
                },
              }
            ),
            '404': {
              description:
                'Invalid place id, malformed route params, or not a published place. Returns `{ "error": "Not found" }` with `Cache-Control: private, no-store, max-age=0` and `X-Content-Type-Options: nosniff`.',
              headers: {
                'Cache-Control': {
                  description:
                    'Never cached: missing or invalid place responses are private and non-cacheable.',
                  schema: {
                    type: 'string',
                    example: 'private, no-store, max-age=0',
                  },
                },
                'X-Content-Type-Options': {
                  description: 'Prevents MIME sniffing (`nosniff`).',
                  schema: { type: 'string', example: 'nosniff' },
                },
              },
              content: jsonBody({
                type: 'object',
                required: ['error'],
                properties: {
                  error: { type: 'string', example: 'Not found' },
                },
              }),
            },
            '429': errorResponse(
              'More than 12 gallery opens per minute from one client (`code: "RATE_LIMIT_EXCEEDED"`). Always returned with `Cache-Control: private, no-store, max-age=0`, `X-Content-Type-Options: nosniff`, `Retry-After`, `RateLimit-Limit`, `RateLimit-Remaining`, `RateLimit-Reset`, `RateLimit-Policy: 12;w=60`, and `Access-Control-Expose-Headers`.',
              {
                'Cache-Control': {
                  description:
                    'Never cached: rate-limited responses are private and non-cacheable.',
                  schema: {
                    type: 'string',
                    example: 'private, no-store, max-age=0',
                  },
                },
                'X-Content-Type-Options': {
                  description: 'Prevents MIME sniffing (`nosniff`).',
                  schema: { type: 'string', example: 'nosniff' },
                },
                'Retry-After': {
                  description: 'Seconds to wait before retrying.',
                  schema: { type: 'integer', example: 60 },
                },
                'RateLimit-Limit': {
                  description:
                    'Maximum gallery opens permitted in the active 60-second rate-limit window.',
                  schema: { type: 'integer', example: 12 },
                },
                'RateLimit-Remaining': {
                  description:
                    'Remaining gallery opens in the active rate-limit window (0 on 429).',
                  schema: { type: 'integer', example: 0 },
                },
                'RateLimit-Reset': {
                  description:
                    'Seconds until the active rate-limit window resets.',
                  schema: { type: 'integer', example: 60 },
                },
                'RateLimit-Policy': {
                  description:
                    'Structured RFC RateLimit-Policy header advertising quota and fixed window duration in seconds.',
                  schema: { type: 'string', example: '12;w=60' },
                },
                'Access-Control-Expose-Headers': {
                  description:
                    'Exposes rate-limit response headers to browser clients.',
                  schema: {
                    type: 'string',
                    example:
                      'Retry-After, RateLimit-Limit, RateLimit-Remaining, RateLimit-Reset, RateLimit-Policy',
                  },
                },
              }
            ),
          },
        },
      },
      '/api/v1/rate/products': {
        get: {
          operationId: 'listMasterProducts',
          summary:
            'List standardized master products with category-scoped spec filters',
          description:
            'Queries `rate.master_products` with multi-dimensional filtering across category, brand, price range, RAM/storage options, refresh rate, 5G, IP rating, charging wattage, and Rate weighted score. Each product carries its category spec view (earbuds have no screen, RAM or storage; watches show no 5G). Percentage-rate categories such as `bank-savings` store `min_price`/`max_price` as percentage points (`PCT`, e.g. `5.4` for `5.4%/yr`, indicated by `metadata.price_currency: "PCT"` or `metadata.currency: "PCT"`), while `VND` is used for currency-priced categories. A spec filter the category does not have, such as `has5g` on `smartwatches` or `ramGb` and `compactScreen` on `earbuds`, returns 400. On `all` such a filter keeps only products whose own category has it (`has5g=1` returns 5G phones, tablets and laptops, never watches or earbuds).' +
            RATING_NOTE,
          tags: ['Products & Specs'],
          parameters: [
            {
              name: 'category',
              in: 'query',
              description:
                'Canonical category slug (any value in `CanonicalRateCategorySlug`, or `all`).',
              schema: {
                type: 'string',
                enum: [...categorySlugs, 'all'],
                default: 'smartphones',
              },
            },
            {
              name: 'brands',
              in: 'query',
              description:
                'Comma-separated brand filter, up to 15 brands (e.g. `Apple,Samsung,Xiaomi`); `brand` is accepted as an alias when `brands` is empty or omitted.',
              schema: { type: 'string' },
            },
            {
              name: 'brand',
              in: 'query',
              description:
                'Brand filter alias for `brands` (single brand or comma-separated list, e.g. `Apple`, `Samsung,Xiaomi`)',
              schema: { type: 'string' },
            },
            {
              name: 'q',
              in: 'query',
              description: 'Full-text search query across model name and slug',
              schema: { type: 'string' },
            },
            {
              name: 'minPrice',
              in: 'query',
              description:
                'Minimum current price bound (positive integer, in VND for currency-priced items; integer lower bound when filtering `min_price` across VND or PCT entries)',
              schema: { type: 'number' },
            },
            {
              name: 'maxPrice',
              in: 'query',
              description:
                'Maximum current price bound (positive integer, in VND for currency-priced items; integer upper bound when filtering `min_price` across VND or PCT entries)',
              schema: { type: 'number' },
            },
            {
              name: 'ramGb',
              in: 'query',
              description: 'RAM capacity filter in GB (e.g. 8, 12, 16)',
              schema: { type: 'number' },
            },
            {
              name: 'storageGb',
              in: 'query',
              description: 'Storage capacity filter in GB (e.g. 128, 256, 512)',
              schema: { type: 'number' },
            },
            {
              name: 'minRefreshHz',
              in: 'query',
              description:
                'Minimum display refresh rate in Hz (clamped to 30-1000; `highRefresh=true` means 120)',
              schema: { type: 'number' },
            },
            {
              name: 'has5g',
              in: 'query',
              description: 'Filter by 5G connectivity support',
              schema: { type: 'boolean' },
            },
            {
              name: 'minBatteryMah',
              in: 'query',
              description:
                'Minimum battery capacity in mAh (clamped to 100-100000; `bigBattery=true` means 5000)',
              schema: { type: 'number' },
            },
            {
              name: 'minFastChargeW',
              in: 'query',
              description:
                'Minimum wired fast-charging power in Watts (1-500); alias `charge` is also accepted',
              schema: { type: 'number' },
            },
            {
              name: 'hasNfc',
              in: 'query',
              description:
                'Filter by NFC support; alias `nfc` is also accepted',
              schema: { type: 'boolean' },
            },
            {
              name: 'minRating',
              in: 'query',
              description:
                'Minimum product rating (0-5 star scale), compared with `rating_score_5`, the rating every Rate page shows, at one decimal: a product shown as 4.5 passes 4.5. A product without a rating never passes. Alias `rating` is also accepted',
              schema: { type: 'number' },
            },
            {
              name: 'compactScreen',
              in: 'query',
              description:
                'Maximum screen size in inches (or `true`/`1` for <= 6.2 inch compact devices); alias `compact` is also accepted',
              schema: { type: 'string' },
            },
            {
              name: 'province',
              in: 'query',
              description:
                'Vietnam province or municipality admin code for place categories or `all` (e.g. `ho-chi-minh`, `ha-noi`). Returns 400 for non-place categories other than `all` or with `group=item`.',
              schema: { type: 'string' },
            },
            {
              name: 'district',
              in: 'query',
              description:
                'Vietnam district admin code within the specified `province` for place categories or `all` (e.g. `quan-1`, `cau-giay`). Requires `province`; returns 400 without `province`, for non-place categories other than `all`, or with `group=item`.',
              schema: { type: 'string' },
            },
            {
              name: 'sector',
              in: 'query',
              description:
                'Chain sector category slug for `chains` or `all` (e.g. `cafes`, `restaurants`). Returns 400 for categories other than `chains` and `all`, or with `group=item`.',
              schema: { type: 'string' },
            },
            {
              name: 'bankType',
              in: 'query',
              description:
                'Bank classification filter for `banks` or `all` (`state_owned`, `joint_stock`, `foreign`, `digital_bank`). Returns 400 for invalid values, for categories other than `banks` and `all`, or with `group=item`.',
              schema: {
                type: 'string',
                enum: [...BANK_TYPE_CODES],
              },
            },
            {
              name: 'facets',
              in: 'query',
              description:
                'Set to `true` or `1` to include category directory facets (brand counts, RAM/ROM options, price bounds)',
              schema: { type: 'boolean' },
            },
            {
              name: 'sort',
              in: 'query',
              description:
                'Sort order for returned master products. `rating_desc` orders by the rating every Rate page shows (`rating_score_5` before its rounding to one decimal), products without a rating last',
              schema: {
                type: 'string',
                enum: [
                  'default',
                  'rating_desc',
                  'price_asc',
                  'price_desc',
                  'merchants_desc',
                  'newest',
                ],
                default: 'default',
              },
            },
            {
              name: 'limit',
              in: 'query',
              description: 'Maximum number of products to return (1-100)',
              schema: { type: 'number', default: 24 },
            },
            {
              name: 'offset',
              in: 'query',
              description: 'Pagination offset (0-100000)',
              schema: { type: 'number', default: 0 },
            },
            DISPLAY_LOCALE_PARAM,
          ],
          responses: {
            '200': {
              description:
                'Paginated list of standardized master products with optional facet counts. Each product carries its Deal Radar signal as `deal_radar`.',
              headers: {
                'Cache-Control': publicCacheControlHeader(
                  'public, s-maxage=60, stale-while-revalidate=300'
                ),
                'X-Content-Type-Options': X_CONTENT_TYPE_OPTIONS_HEADER,
                [DATA_FRESHNESS_HEADER]: RATE_DATA_FRESHNESS_HEADER_SPEC,
                'RateLimit-Limit': {
                  description:
                    'Maximum requests permitted in the active 60s window (static policy value emitted on 200 responses, including `group=item`; active per-caller counters are emitted on 400/429/500/503 error responses when the rate-limit check ran).',
                  schema: { type: 'integer', example: 120 },
                },
                'RateLimit-Remaining': {
                  description:
                    'Static policy limit (120) emitted on 200 responses, including `group=item` (the request still consumes the 120 req/min quota, but the live remaining count is not reported on 200; active per-caller counters are emitted on 400/429/500/503 error responses when the rate-limit check ran).',
                  schema: { type: 'integer', example: 120 },
                },
                'RateLimit-Reset': {
                  description:
                    'Static policy window duration in seconds (60) emitted on 200 responses.',
                  schema: { type: 'integer', example: 60 },
                },
                'RateLimit-Policy': {
                  description:
                    'Structured RFC RateLimit-Policy header advertising the 120 req/min quota and window duration in seconds (`120;w=60`).',
                  schema: { type: 'string', example: '120;w=60' },
                },
                'Access-Control-Expose-Headers': {
                  description:
                    'Response headers readable by cross-origin browser clients. Normal 200 responses emit the base list including `X-Rate-Data-Freshness` (appended if missing on a non-empty header value).',
                  schema: {
                    type: 'string',
                    example: PUBLIC_API_BASE_EXPOSE_HEADERS,
                  },
                },
                'Server-Timing': {
                  description:
                    'Per-step database timing metrics (for example `location`, `facets`, and `total` durations in ms) emitted on variant-list 200 responses when non-empty (omitted on `group=item`).',
                  schema: {
                    type: 'string',
                    example:
                      'location;dur=12.3, facets;dur=35.4, total;dur=48.0',
                  },
                },
              },
              content: jsonBody({
                type: 'object',
                properties: {
                  ok: { type: 'boolean', example: true },
                  category: { type: 'string', example: 'smartphones' },
                  count: { type: 'integer' },
                  offset: { type: 'integer' },
                  data: {
                    type: 'array',
                    items: {
                      type: 'object',
                      additionalProperties: true,
                      properties: {
                        slug: { type: 'string' },
                        name: { type: 'string' },
                        display_name: DISPLAY_NAME_SCHEMA,
                        min_price: { type: ['number', 'null'] },
                        max_price: { type: ['number', 'null'] },
                        rating_score_5: RATING_SCORE_5,
                        metadata: {
                          type: 'object',
                          additionalProperties: true,
                          properties: {
                            price_currency: PRICE_CURRENCY_SCHEMA,
                            currency: PRICE_CURRENCY_SCHEMA,
                          },
                        },
                        deal_radar: RADAR_REF,
                        sale_state: {
                          $ref: '#/components/schemas/ProductSaleState',
                        },
                      },
                    },
                  },
                  facets: {
                    $ref: '#/components/schemas/CategoryDirectoryFacets',
                    description: 'Present only with `facets=true`.',
                  },
                },
              }),
            },
            '400': publicNoStoreErrorResponse(
              'Invalid category, price range, or location/sector/bankType filter, a spec/location/bankType filter the category or group=item does not support, offset above 2000 for category=all with spec filters, or an invalid, oversized, or malformed request URL (over 8,192 characters, over 64 query parameters, protocol-relative, or malformed; `code: "INVALID_QUERY"`).'
            ),
            '429': publicRateLimitedResponse(
              'More than 120 product catalog requests per minute from this client IP (counted on each server instance).',
              60,
              120
            ),
            '500': publicNoStoreErrorResponse(
              'Unexpected server or database error while listing master products.'
            ),
            '503': publicNoStoreErrorResponse(
              'Products catalog is temporarily unavailable because the primary catalog read failed or the Supabase client is unavailable (`code: "SERVICE_UNAVAILABLE"`).'
            ),
          },
        },
      },
      '/api/v1/rate/products/{slug}': {
        get: {
          operationId: 'getMasterProductBySlug',
          summary:
            'Get full master product detail, standardized specs, offers, price history & AI reviews',
          description:
            'Returns the canonical master product record, full category-scoped specification JSONB, cross-marketplace merchant offers (`rate.products`), price history series (`rate.price_history`), fake-sale discount analysis, the Deal Radar signal (`data.radarSignal`), and AI-audited user reviews.' +
            RATING_NOTE,
          tags: ['Products & Specs'],
          parameters: [
            {
              name: 'slug',
              in: 'path',
              required: true,
              description:
                'Canonical product slug or model_key (e.g. apple-iphone-16-128gb)',
              schema: { type: 'string' },
            },
            DISPLAY_LOCALE_PARAM,
          ],
          responses: {
            '200': {
              description:
                'Full product detail payload with standardized specs, offers, price history, review summary, AI-audited reviews and the Deal Radar signal (`data.radarSignal`).',
              headers: {
                'Cache-Control': publicCacheControlHeader(
                  'public, s-maxage=60, stale-while-revalidate=300'
                ),
                ...STATIC_PUBLIC_200_RUNTIME_HEADERS,
              },
              content: jsonBody({
                type: 'object',
                properties: {
                  ok: { type: 'boolean', example: true },
                  data: {
                    type: 'object',
                    additionalProperties: true,
                    properties: {
                      product: {
                        type: 'object',
                        additionalProperties: true,
                        properties: {
                          name: { type: 'string' },
                          display_name: DISPLAY_NAME_SCHEMA,
                          min_price: { type: ['number', 'null'] },
                          max_price: { type: ['number', 'null'] },
                          rating_score_5: RATING_SCORE_5,
                          sale_state: {
                            $ref: '#/components/schemas/ProductSaleState',
                          },
                        },
                      },
                      offers: {
                        type: 'array',
                        items: { $ref: '#/components/schemas/MerchantOffer' },
                      },
                      priceHistory: {
                        anyOf: [
                          {
                            $ref: '#/components/schemas/MasterProductPriceHistorySummary',
                          },
                          { type: 'null' },
                        ],
                      },
                      reviewSummary: {
                        anyOf: [
                          {
                            $ref: '#/components/schemas/ReviewAnalysisSummary',
                          },
                          { type: 'null' },
                        ],
                      },
                      reviews: {
                        type: 'array',
                        items: { ...REVIEW_ITEM_REF },
                      },
                      radarSignal: RADAR_DETAIL_REF,
                      expert_score_10: {
                        type: ['number', 'null'],
                        description:
                          'Stored expert or automated-benchmark score on a 0-10 storage scale (null when no evaluation exists; UI surfaces render on the 5-star scale).',
                      },
                      expert_score_origin: EXPERT_SCORE_ORIGIN_SCHEMA,
                      expert_citations: {
                        type: 'array',
                        description:
                          'Published citations backing the score (external expert reviews or first-party Rate automated benchmarks flagged with `is_automated_benchmark: true` and linking to `/methodology#automated-benchmark`).',
                        items: {
                          $ref: '#/components/schemas/ExpertCitation',
                        },
                      },
                    },
                  },
                },
              }),
            },
            '400': publicNoStoreErrorResponse(
              'Invalid product slug, or invalid/oversized/malformed request query URL (over 8,192 characters, over 64 query parameters, protocol-relative, or containing control characters or lone surrogates; `code: "INVALID_QUERY"`).'
            ),
            '404': publicNoStoreErrorResponse(
              'Master product not found (`code: "NOT_FOUND"`).'
            ),
            '500': publicNoStoreErrorResponse(
              'Unexpected server or database error while loading master product details.'
            ),
            '503': publicNoStoreErrorResponse(
              'Product detail is temporarily unavailable because primary product or offer lookups failed or the Supabase client is unavailable (`code: "SERVICE_UNAVAILABLE"`).'
            ),
          },
        },
      },
      '/api/v1/rate/item-size/{slug}': {
        get: {
          operationId: 'getItemSizePanel',
          summary:
            'Get on-demand price strip, offers, price history, and Deal Radar signal for one Item size',
          description:
            'Returns the `ItemSizePanelData` payload for a single published active variant slug of a published Item, loaded on demand when switching sizes on multi-size Item pages. Seller offers apply `withPublicOfferReviewRisk` so unanalyzed sellers carry `review_risk_score: null`. Returns 404 (`NOT_FOUND`) when the slug is not an active published variant of a published Item (missing, retired variants, draft or unpublished Items, unlinked masters, or when Item tables are unavailable) and 503 (`SERVICE_UNAVAILABLE`) during upstream data outages. Cached with `Cache-Control: public, s-maxage=300, stale-while-revalidate=600`.',
          tags: ['Products & Specs'],
          parameters: [
            {
              name: 'slug',
              in: 'path',
              required: true,
              description:
                'Published variant slug (1..120 characters, matching `^[a-zA-Z0-9._-]+$`).',
              schema: { type: 'string', maxLength: 120 },
            },
            DISPLAY_LOCALE_PARAM,
          ],
          responses: {
            '200': {
              description:
                'Variant size panel payload with product summary, offers, price history, Deal Radar signal, market stats, and sale state.',
              headers: {
                'Cache-Control': publicCacheControlHeader(
                  'public, s-maxage=300, stale-while-revalidate=600'
                ),
                ...STATIC_PUBLIC_200_RUNTIME_HEADERS,
              },
              content: jsonBody({
                type: 'object',
                required: ['ok', 'data'],
                properties: {
                  ok: { type: 'boolean', example: true },
                  data: { $ref: '#/components/schemas/ItemSizePanelData' },
                },
              }),
            },
            '400': publicNoStoreErrorResponse(
              'Invalid product slug, or invalid, oversized, or malformed request query URL (over 8,192 characters, over 64 query parameters, containing control characters or lone surrogates, protocol-relative, or malformed; `code: "INVALID_QUERY"`).'
            ),
            '404': publicNoStoreErrorResponse(
              'Product not found (`code: "NOT_FOUND"`).'
            ),
            '500': publicNoStoreErrorResponse('Failed to load the size.'),
            '503': publicNoStoreErrorResponse(
              'Item size detail is temporarily unavailable due to an upstream data outage (`code: "SERVICE_UNAVAILABLE"`, `Cache-Control: no-store`, `X-Content-Type-Options: nosniff`).'
            ),
          },
        },
      },
      '/api/v1/rate/og': {
        get: {
          operationId: 'getOgTruthCard',
          summary:
            'Render dynamic PNG OpenGraph and 4:5 social truth cards for products, versus, deals, combos, and businesses',
          description:
            'Renders a PNG truth card (`1200x630` for `format=og` or `1080x1350` for `format=social`) using verified catalog, Deal Radar, 1v1 versus, combo-cart, or business directory data. Fail-fast validates bounded request URLs before charging the 60/min rate limiter (<= 8,192 chars, <= 64 query params, `http:`/`https:` scheme, rejecting protocol-relative, backslash-prefixed, ASCII control-char, or raw UTF-16 lone-surrogate inputs with HTTP 400 `INVALID_QUERY` and `Cache-Control: no-store`). Also applies strict query parameter validation (`parseOgTruthCardQuery`): unknown keys, duplicate keys, empty values, whitespace/control chars, lone surrogates, or query strings exceeding 512 chars (800 chars for `type=combo`) return HTTP 400 (`INVALID_QUERY`). All ratings render strictly on the 5-star scale. Limited to 60 renders per minute per client IP (counted per server instance); advertises `RateLimit-Policy: 60;w=60` on 200, 400, 404, 429, 500, and 503 responses (plus per-caller `RateLimit-Limit`, `RateLimit-Remaining`, and `RateLimit-Reset` on degraded `no-store` renders and post-limiter error responses), and 429 returns `code: "RATE_LIMIT_EXCEEDED"` with `Retry-After`, `RateLimit-*`, `RateLimit-Policy: 60;w=60`, `X-Rate-Data-Freshness: unknown`, and `Access-Control-Expose-Headers` exposing `Retry-After`, `RateLimit-Limit`, `RateLimit-Remaining`, `RateLimit-Reset`, `RateLimit-Policy`, and `X-Rate-Data-Freshness`. Returns guarded HTTP 503 (`SERVICE_UNAVAILABLE`, `Cache-Control: no-store`) across all 5 card types (`product`, `versus`, `deals`, `combo`, `business`) when upstream data is temporarily unavailable. Every response includes `X-Content-Type-Options: nosniff`, and error responses include `X-Robots-Tag: noindex, nofollow`.',
          tags: ['Products & Specs'],
          parameters: [
            {
              name: 'type',
              in: 'query',
              required: true,
              description: 'Truth card entity type to render.',
              schema: {
                type: 'string',
                enum: ['product', 'versus', 'deals', 'combo', 'business'],
              },
            },
            {
              name: 'slug',
              in: 'query',
              required: false,
              description:
                'Catalog product/Item slug (required when `type=product`, max 120 chars) or verified business slug/domain (required when `type=business`); rejected on other types.',
              schema: { type: 'string', maxLength: 120 },
            },
            {
              name: 'variant',
              in: 'query',
              required: false,
              description:
                'Optional variant key (e.g. `256gb`, matching `^[a-z0-9][a-z0-9-]{0,40}$`) allowed only when `type=product`.',
              schema: { type: 'string', maxLength: 41 },
            },
            {
              name: 'versus',
              in: 'query',
              required: false,
              description:
                'Canonical 1v1 pair slug `<slugA>-vs-<slugB>` (required when `type=versus`; rejected on other types).',
              schema: { type: 'string' },
            },
            {
              name: 'items',
              in: 'query',
              required: false,
              description:
                'Comma-separated list of 2 to 5 unique valid product or Item slugs (required when `type=combo` and rejected on other types).',
              schema: { type: 'string' },
            },
            {
              name: 'officialOnly',
              in: 'query',
              required: false,
              description:
                'Restrict combo offers strictly to Official Mall stores (`0` or `1`, default `0`; `type=combo` only).',
              schema: { type: 'string', enum: ['0', '1'], default: '0' },
            },
            {
              name: 'minTrust',
              in: 'query',
              required: false,
              description:
                'Minimum merchant trust score (`0..100` in multiples of `5`, default `80`; `type=combo` only).',
              schema: {
                type: 'integer',
                minimum: 0,
                maximum: 100,
                default: 80,
              },
            },
            {
              name: 'maxStores',
              in: 'query',
              required: false,
              description:
                'Maximum distinct stores allowed in Plan B (`1..5`, default `3`; `type=combo` only).',
              schema: {
                type: 'integer',
                minimum: 1,
                maximum: 5,
                default: 3,
              },
            },
            {
              name: 'shippingVnd',
              in: 'query',
              required: false,
              description:
                'Estimated shipping cost in VND per distinct store order (`0`, `15000`, `20000`, `25000`, `30000`, `40000`, `50000`, or `100000`; default `0`; `type=combo` only).',
              schema: { type: 'integer', default: 0 },
            },
            {
              name: 'locale',
              in: 'query',
              required: false,
              description: 'Card display language (`vi` or `en`).',
              schema: {
                type: 'string',
                enum: ['vi', 'en'],
                default: 'vi',
              },
            },
            {
              name: 'format',
              in: 'query',
              required: false,
              description:
                'Output aspect ratio (`og` for 1200x630 landscape, `social` for 1080x1350 4:5 portrait).',
              schema: {
                type: 'string',
                enum: ['og', 'social'],
                default: 'og',
              },
            },
            {
              name: 'download',
              in: 'query',
              required: false,
              description:
                'Set to `1` or `true` to return `Content-Disposition: attachment` instead of `inline`.',
              schema: { type: 'string', enum: ['1', 'true'] },
            },
          ],
          responses: {
            '200': {
              description:
                'Rendered PNG truth card image (`image/png`) with `X-Content-Type-Options: nosniff`, `X-Rate-Data-Freshness`, and `RateLimit-Policy: 60;w=60` (degraded `no-store` renders also emit per-caller `RateLimit-Limit`, `RateLimit-Remaining`, and `RateLimit-Reset`).',
              headers: {
                'Cache-Control': publicCacheControlHeader(
                  'public, s-maxage=3600, stale-while-revalidate=86400',
                  {
                    degradedReason:
                      'auxiliary DB reads degrade on `type=product` (filtered review counts, category lookup, or place location), `type=versus` (category lookup or place location), `type=deals` (category map or item-link lookup), `type=combo` (item category-slug resolution), or `type=business` (business listings, organization rating, or approved listing count)',
                    errorNote:
                      '400, 429, 500, and 503 responses return `no-store`; clean 404 responses return `public, max-age=0, s-maxage=60` (or `no-store` when degraded).',
                  }
                ),
                'Content-Disposition': {
                  description:
                    'Inline display or attachment download filename.',
                  schema: {
                    type: 'string',
                    example:
                      'inline; filename="rate-truth-card-apple-iphone-16-pro-max.png"',
                  },
                },
                'X-Content-Type-Options': {
                  description: 'Prevents MIME sniffing (`nosniff`).',
                  schema: { type: 'string', example: 'nosniff' },
                },
                'RateLimit-Policy': {
                  description:
                    'Structured RFC RateLimit-Policy header advertising the 60 renders per minute OG quota (`60;w=60`). Degraded `no-store` renders also emit per-caller `RateLimit-Limit`, `RateLimit-Remaining`, and `RateLimit-Reset`.',
                  schema: { type: 'string', example: '60;w=60' },
                },
                [DATA_FRESHNESS_HEADER]: RATE_DATA_FRESHNESS_HEADER_SPEC,
              },
              content: {
                'image/png': {
                  schema: { type: 'string', format: 'binary' },
                },
              },
            },
            '400': errorResponse(
              'Invalid or malformed request URL (exceeding 8,192 chars, exceeding 64 query parameters, non-`http:`/`https:` scheme, protocol-relative/backslash prefix, ASCII control characters, or raw UTF-16 lone surrogates; rejected fail-fast before charging the 60/min rate limiter) or invalid/unsupported OG truth card query parameters (`code: "INVALID_QUERY"`). Always returned with `Cache-Control: no-store`, `X-Content-Type-Options: nosniff`, `X-Robots-Tag: noindex, nofollow`, `X-Rate-Data-Freshness: unknown`, and `RateLimit-Policy: 60;w=60` (plus per-caller `RateLimit-*` when rejected after rate limiting).',
              {
                'Cache-Control': NO_STORE_CACHE_CONTROL_HEADER,
                'X-Content-Type-Options': {
                  description: 'Prevents MIME sniffing (`nosniff`).',
                  schema: { type: 'string', example: 'nosniff' },
                },
                'X-Robots-Tag': {
                  description:
                    'Prevents indexing of error responses (`noindex, nofollow`).',
                  schema: { type: 'string', example: 'noindex, nofollow' },
                },
                'RateLimit-Policy': {
                  description:
                    'Structured RFC RateLimit-Policy header advertising the 60 renders per minute OG quota (`60;w=60`).',
                  schema: { type: 'string', example: '60;w=60' },
                },
                [DATA_FRESHNESS_HEADER]: {
                  ...RATE_DATA_FRESHNESS_HEADER_SPEC,
                  description:
                    'Freshness timestamp header; always emitted as `unknown` on 400 responses.',
                  schema: { type: 'string', example: 'unknown' },
                },
              }
            ),
            '404': errorResponse(
              'Catalog entity not found for OG truth card. Always returned with `X-Content-Type-Options: nosniff`, `X-Robots-Tag: noindex, nofollow`, `X-Rate-Data-Freshness: unknown`, and `RateLimit-Policy: 60;w=60` (degraded `no-store` misses also emit per-caller `RateLimit-Limit`, `RateLimit-Remaining`, and `RateLimit-Reset`).',
              {
                'Cache-Control': {
                  description:
                    'Short edge cache (`public, max-age=0, s-maxage=60`) on clean misses; returns `no-store` (with per-caller `RateLimit-*` headers) when auxiliary reads degraded.',
                  schema: {
                    type: 'string',
                    example: 'public, max-age=0, s-maxage=60',
                  },
                },
                'X-Content-Type-Options': {
                  description: 'Prevents MIME sniffing (`nosniff`).',
                  schema: { type: 'string', example: 'nosniff' },
                },
                'X-Robots-Tag': {
                  description:
                    'Prevents indexing of error responses (`noindex, nofollow`).',
                  schema: { type: 'string', example: 'noindex, nofollow' },
                },
                'RateLimit-Policy': {
                  description:
                    'Structured RFC RateLimit-Policy header advertising the 60 renders per minute OG quota (`60;w=60`).',
                  schema: { type: 'string', example: '60;w=60' },
                },
                [DATA_FRESHNESS_HEADER]: {
                  ...RATE_DATA_FRESHNESS_HEADER_SPEC,
                  description:
                    'Freshness timestamp header; always emitted as `unknown` on 404 responses.',
                  schema: { type: 'string', example: 'unknown' },
                },
              }
            ),
            '429': errorResponse(
              'More than 60 OG card renders per minute from this client IP (counted per server instance). The body has `code: "RATE_LIMIT_EXCEEDED"`. Always returned with `Cache-Control: no-store`, `X-Content-Type-Options: nosniff`, `X-Robots-Tag: noindex, nofollow`, `Retry-After`, `RateLimit-Limit`, `RateLimit-Remaining`, `RateLimit-Reset`, `RateLimit-Policy: 60;w=60`, and `X-Rate-Data-Freshness: unknown` (all exposed in `Access-Control-Expose-Headers`).',
              {
                'Cache-Control': NO_STORE_CACHE_CONTROL_HEADER,
                'X-Content-Type-Options': {
                  description: 'Prevents MIME sniffing (`nosniff`).',
                  schema: { type: 'string', example: 'nosniff' },
                },
                'X-Robots-Tag': {
                  description:
                    'Prevents indexing of rate-limited responses (`noindex, nofollow`).',
                  schema: { type: 'string', example: 'noindex, nofollow' },
                },
                'Retry-After': {
                  description: 'Seconds to wait before retrying.',
                  schema: { type: 'integer', example: 60 },
                },
                'RateLimit-Limit': {
                  description:
                    'Maximum requests permitted in the active rate-limit window.',
                  schema: { type: 'integer', example: 60 },
                },
                'RateLimit-Remaining': {
                  description:
                    'Remaining requests in the active rate-limit window (0 on 429).',
                  schema: { type: 'integer', example: 0 },
                },
                'RateLimit-Reset': {
                  description:
                    'Seconds until the active rate-limit window resets.',
                  schema: { type: 'integer', example: 60 },
                },
                'RateLimit-Policy': {
                  description:
                    'Structured RFC RateLimit-Policy header advertising the 60 renders per minute OG quota (`60;w=60`).',
                  schema: { type: 'string', example: '60;w=60' },
                },
                [DATA_FRESHNESS_HEADER]: {
                  ...RATE_DATA_FRESHNESS_HEADER_SPEC,
                  description:
                    'Freshness timestamp header; always emitted as `unknown` on 429 responses.',
                  schema: { type: 'string', example: 'unknown' },
                },
                'Access-Control-Expose-Headers': {
                  description:
                    'Exposes retry, rate-limit, and freshness response headers to browser clients.',
                  schema: {
                    type: 'string',
                    example:
                      'Retry-After, RateLimit-Limit, RateLimit-Remaining, RateLimit-Reset, RateLimit-Policy, X-Rate-Data-Freshness',
                  },
                },
              }
            ),
            '500': errorResponse(
              'Failed to generate OG truth card. Always returned with `Cache-Control: no-store`, `X-Content-Type-Options: nosniff`, `X-Robots-Tag: noindex, nofollow`, `X-Rate-Data-Freshness: unknown`, and `RateLimit-Policy: 60;w=60` (plus per-caller `RateLimit-*` when evaluated after rate limiting).',
              {
                'Cache-Control': NO_STORE_CACHE_CONTROL_HEADER,
                'X-Content-Type-Options': {
                  description: 'Prevents MIME sniffing (`nosniff`).',
                  schema: { type: 'string', example: 'nosniff' },
                },
                'X-Robots-Tag': {
                  description:
                    'Prevents indexing of error responses (`noindex, nofollow`).',
                  schema: { type: 'string', example: 'noindex, nofollow' },
                },
                'RateLimit-Policy': {
                  description:
                    'Structured RFC RateLimit-Policy header advertising the 60 renders per minute OG quota (`60;w=60`).',
                  schema: { type: 'string', example: '60;w=60' },
                },
                [DATA_FRESHNESS_HEADER]: {
                  ...RATE_DATA_FRESHNESS_HEADER_SPEC,
                  description:
                    'Freshness timestamp header; always emitted as `unknown` on 500 responses.',
                  schema: { type: 'string', example: 'unknown' },
                },
              }
            ),
            '503': errorResponse(
              'Upstream catalog, Deal Radar, versus, combo-cart, or business directory data is temporarily unavailable across any of the 5 OG truth card types (`product`, `versus`, `deals`, `combo`, `business`; `code: "SERVICE_UNAVAILABLE"`, `Cache-Control: no-store`, `X-Content-Type-Options: nosniff`, `X-Robots-Tag: noindex, nofollow`, `X-Rate-Data-Freshness: unknown`, `RateLimit-Policy: 60;w=60`).',
              {
                'Cache-Control': NO_STORE_CACHE_CONTROL_HEADER,
                'X-Content-Type-Options': {
                  description: 'Prevents MIME sniffing (`nosniff`).',
                  schema: { type: 'string', example: 'nosniff' },
                },
                'X-Robots-Tag': {
                  description:
                    'Prevents indexing of error responses (`noindex, nofollow`).',
                  schema: { type: 'string', example: 'noindex, nofollow' },
                },
                'RateLimit-Policy': {
                  description:
                    'Structured RFC RateLimit-Policy header advertising the 60 renders per minute OG quota (`60;w=60`).',
                  schema: { type: 'string', example: '60;w=60' },
                },
                [DATA_FRESHNESS_HEADER]: {
                  ...RATE_DATA_FRESHNESS_HEADER_SPEC,
                  description:
                    'Freshness timestamp header; always emitted as `unknown` on 503 responses.',
                  schema: { type: 'string', example: 'unknown' },
                },
              }
            ),
          },
        },
      },
      '/api/v1/rate/markdown': {
        get: {
          operationId: 'getMarkdownView',
          summary:
            'Render a clean, bounded Markdown view for negotiable public Rate routes',
          description:
            'Renders a token-efficient Markdown representation (`text/markdown; charset=utf-8`) for negotiable public Rate routes (`/`, `/categories`, `/chains`, `/chains/{slug}`, `/businesses`, `/businesses/{slug}`, `/deals`, `/inspect`, `/leaderboard`, `/merchants`, `/merchants/{slug}`, `/requests`, `/reviewers/{slug}`, `/compare`, `/compare/{versus}`, `/developers`, `/mcp` (`Accept` header only), `/methodology`, `/faq`, `/about-us`, `/privacy-policy`, `/terms`, `/contact-us`, `/{category}`, `/{category}/{slug}`), plus direct API `/combo-cart` (multi-platform combo cart optimizer plan or usage guide). `/deals` renders verified genuine deals, fake-sale traps, cross-platform price spread leaders, and strict 5-star ratings (`★ X.X/5`, User rating before Expert rating). Fail-fast validates bounded request URLs before checking rate limits (<= 8,192 chars, <= 64 query params, `http:`/`https:` scheme, rejecting protocol-relative, backslash-prefixed, raw or decoded query ASCII control-char, or raw UTF-16 lone-surrogate inputs with HTTP 400 `INVALID_QUERY` and `Cache-Control: no-store`). Direct API requests are limited to 120 requests/min (`RateLimit-Policy: 120;w=60` on 429), and `/combo-cart?items=...` is additionally limited to 60 requests/min (`RateLimit-Policy: 60;w=60`), returning HTTP 429 (`code: "RATE_LIMIT_EXCEEDED"`). Healthy CDN-cacheable `/combo-cart?items=...` HTTP `200` (`Cache-Control: public, s-maxage=60, stale-while-revalidate=300`) responses emit static-only `RateLimit-Policy: 60;w=60` and omit per-caller `RateLimit-Limit`, `RateLimit-Remaining`, and `RateLimit-Reset` headers to prevent shared CDN cache leakage; degraded `no-store` `/combo-cart?items=...` responses retain per-caller `RateLimit-*` headers. Returns guarded HTTP 503 (`SERVICE_UNAVAILABLE`, `Cache-Control: no-store`) across routes when upstream data is temporarily unavailable, while preserving Wave 118 degraded HTTP `200` (`Cache-Control: no-store`) when auxiliary `place_details` enrichment fails on place product routes. Every response includes `X-Content-Type-Options: nosniff`, and error plus direct Markdown responses include `X-Robots-Tag: noindex`. Backed strictly by cached server loaders and static locale catalogs, and also served transparently via `Accept: text/markdown` content negotiation in the proxy (note: `/mcp` supports `Accept: text/markdown` negotiation only and is not a direct `?path=/mcp` query route), including agent-friendly HTTP 404 Markdown responses for nonexistent paths.',
          tags: ['Products & Specs'],
          parameters: [
            {
              name: 'path',
              in: 'query',
              required: true,
              description:
                'Canonical public Rate route path or direct API Markdown view to render (e.g. `/`, `/categories`, `/chains`, `/businesses`, `/businesses/cellphones-com-vn`, `/deals`, `/combo-cart`, `/inspect`, `/leaderboard`, `/requests`, `/reviewers/tech-reviewer`, `/compare`, `/developers`, `/methodology`, `/faq`, `/about-us`, `/privacy-policy`, `/terms`, `/contact-us`, `/smartphones/apple-iphone-16-pro-max-256gb`, `/merchants/anker.vn`, `/compare/iphone-16-vs-galaxy-s25`). Note: `/mcp` is `Accept: text/markdown` negotiation only (not supported via `?path=/mcp`).',
              schema: { type: 'string', maxLength: 512 },
            },
            {
              name: 'locale',
              in: 'query',
              required: false,
              description: 'Display language (`vi` or `en`).',
              schema: {
                type: 'string',
                enum: ['vi', 'en'],
                default: 'vi',
              },
            },
          ],
          responses: {
            '200': {
              description:
                'Clean Markdown document (`text/markdown; charset=utf-8`) with canonical URL, `Observed At` timestamp, VND pricing, 5-star ratings, `Vary: Accept, Accept-Language`, and `X-Content-Type-Options: nosniff`. Healthy cacheable `/combo-cart?items=...` (`public, s-maxage=60, stale-while-revalidate=300`) responses emit static-only `RateLimit-Policy: 60;w=60` without per-caller `RateLimit-Limit`, `RateLimit-Remaining`, or `RateLimit-Reset` headers.',
              headers: {
                'Cache-Control': publicCacheControlHeader(
                  'public, s-maxage=300, stale-while-revalidate=3600',
                  {
                    degradedReason:
                      'primary or auxiliary DB reads degrade (covering `/`, `/categories`, `/chains`, `/combo-cart`, `/deals`, `/leaderboard`, `/businesses`, `/businesses/{slug}`, `/requests`, `/merchants/{slug}`, `/compare/{a}-vs-{b}`, `/{category}`, and `/{category}/{slug}`, including Wave 118 auxiliary `place_details` enrichment failures on place product routes)',
                    extraNotes:
                      'Static routes (`/compare`, `/developers`, `/inspect`, `/faq`, `/about-us`, `/methodology`, `/privacy-policy`, `/terms`, `/contact-us`, and `/combo-cart` without `items`) use `public, s-maxage=3600, stale-while-revalidate=86400`; `/combo-cart?items=...` uses `public, s-maxage=60, stale-while-revalidate=300` on clean reads with static-only `RateLimit-Policy: 60;w=60` and no per-caller `RateLimit-Limit`/`RateLimit-Remaining`/`RateLimit-Reset` headers (or `no-store` with per-caller `RateLimit-*` headers when Item slug/compare-pin resolution or auxiliary item category-slug reads degrade); cookie-customized negotiated requests return `private, no-store`.',
                  }
                ),
                Vary: {
                  description:
                    'Indicates content negotiation varies on `Accept` and `Accept-Language`.',
                  schema: {
                    type: 'string',
                    example: 'Accept, Accept-Language',
                  },
                },
                'Content-Signal': {
                  description: 'Machine-readable AI content usage signal.',
                  schema: {
                    type: 'string',
                    example: 'ai-train=yes, search=yes, ai-input=yes',
                  },
                },
                'X-Markdown-Tokens': {
                  description:
                    'Approximate LLM token count estimate for the Markdown response body.',
                  schema: { type: 'integer', example: 420 },
                },
                'Access-Control-Expose-Headers': {
                  description:
                    'Response headers readable by cross-origin browser clients, including the Markdown metadata headers `Content-Signal` and `X-Markdown-Tokens`.',
                  schema: {
                    type: 'string',
                    example: PUBLIC_API_MARKDOWN_EXPOSE_HEADERS,
                  },
                },
                'X-Content-Type-Options': {
                  description: 'Prevents MIME sniffing (`nosniff`).',
                  schema: { type: 'string', example: 'nosniff' },
                },
                'X-Robots-Tag': {
                  description:
                    'Prevents search engines from indexing direct `/api/v1/rate/markdown` responses (`noindex`).',
                  schema: { type: 'string', example: 'noindex' },
                },
                'RateLimit-Policy': {
                  description:
                    'Structured RFC RateLimit-Policy header emitted on `/combo-cart?items=...` responses (`60;w=60`). Healthy CDN-cacheable `public, s-maxage=60` `/combo-cart?items=...` responses emit static-only `RateLimit-Policy: 60;w=60` and omit per-caller `RateLimit-Limit`, `RateLimit-Remaining`, and `RateLimit-Reset` headers; degraded `no-store` `/combo-cart?items=...` responses retain per-caller `RateLimit-*` headers.',
                  schema: { type: 'string', example: '60;w=60' },
                },
              },
              content: {
                'text/markdown': {
                  schema: { type: 'string' },
                },
              },
            },
            '400': errorResponse(
              'Malformed or oversized request URL (exceeding 8,192 chars, exceeding 64 query parameters, non-`http:`/`https:` scheme, protocol-relative/backslash prefix, raw or decoded query key/value ASCII control characters including percent-encoded control chars, or raw UTF-16 lone surrogates; rejected fail-fast before rate limits with `code: "INVALID_QUERY"`), invalid or non-negotiable `path` parameter, or invalid `/combo-cart` query parameters (`code: "INVALID_QUERY"`). Always returned with `Cache-Control: no-store`, `X-Content-Type-Options: nosniff`, and `X-Robots-Tag: noindex`.',
              {
                'Cache-Control': NO_STORE_CACHE_CONTROL_HEADER,
                'X-Content-Type-Options': {
                  description: 'Prevents MIME sniffing (`nosniff`).',
                  schema: { type: 'string', example: 'nosniff' },
                },
                'X-Robots-Tag': {
                  description:
                    'Prevents indexing of error responses (`noindex`).',
                  schema: { type: 'string', example: 'noindex' },
                },
              }
            ),
            '404': {
              description:
                'Agent-friendly HTTP 404 Markdown document (`text/markdown; charset=utf-8`) when the requested product, business, comparison, reviewer, or merchant entity is not found. Always returned with `Cache-Control: no-store`, `X-Content-Type-Options: nosniff`, and `X-Robots-Tag: noindex`.',
              headers: {
                'Cache-Control': NO_STORE_CACHE_CONTROL_HEADER,
                Vary: {
                  description:
                    'Indicates content negotiation varies on `Accept` and `Accept-Language`.',
                  schema: {
                    type: 'string',
                    example: 'Accept, Accept-Language',
                  },
                },
                'X-Content-Type-Options': {
                  description: 'Prevents MIME sniffing (`nosniff`).',
                  schema: { type: 'string', example: 'nosniff' },
                },
                'X-Robots-Tag': {
                  description: 'Prevents indexing of 404 Markdown responses.',
                  schema: { type: 'string', example: 'noindex' },
                },
              },
              content: {
                'text/markdown': {
                  schema: { type: 'string' },
                },
                'application/json': {
                  schema: { $ref: '#/components/schemas/ApiError' },
                },
              },
            },
            '429': errorResponse(
              'More than 120 direct Markdown API requests per minute from this client IP (`RateLimit-Policy: 120;w=60`), or 60 requests per minute for `/combo-cart?items=...` (`RateLimit-Policy: 60;w=60`). The body has `code: "RATE_LIMIT_EXCEEDED"`. Always returned with `Cache-Control: no-store`, `X-Content-Type-Options: nosniff`, `X-Robots-Tag: noindex`, `Retry-After`, `RateLimit-Limit`, `RateLimit-Remaining`, `RateLimit-Reset`, `RateLimit-Policy`, and `X-Rate-Data-Freshness: unknown` (all exposed in `Access-Control-Expose-Headers`).',
              {
                'Cache-Control': NO_STORE_CACHE_CONTROL_HEADER,
                'X-Content-Type-Options': {
                  description: 'Prevents MIME sniffing (`nosniff`).',
                  schema: { type: 'string', example: 'nosniff' },
                },
                'X-Robots-Tag': {
                  description:
                    'Prevents indexing of rate-limited responses (`noindex`).',
                  schema: { type: 'string', example: 'noindex' },
                },
                'Retry-After': {
                  description: 'Seconds to wait before retrying.',
                  schema: { type: 'integer', example: 60 },
                },
                'RateLimit-Limit': {
                  description:
                    'Maximum requests permitted in the active rate-limit window (120 for direct Markdown requests, 60 for `/combo-cart?items=...`).',
                  schema: { type: 'integer', example: 120 },
                },
                'RateLimit-Remaining': {
                  description:
                    'Remaining requests in the active rate-limit window (0 on 429).',
                  schema: { type: 'integer', example: 0 },
                },
                'RateLimit-Reset': {
                  description:
                    'Seconds until the active rate-limit window resets.',
                  schema: { type: 'integer', example: 60 },
                },
                'RateLimit-Policy': {
                  description:
                    'Structured RFC RateLimit-Policy header advertising quota and window duration in seconds (`120;w=60` for direct Markdown requests, `60;w=60` for `/combo-cart?items=...`).',
                  schema: { type: 'string', example: '120;w=60' },
                },
                [DATA_FRESHNESS_HEADER]: {
                  ...RATE_DATA_FRESHNESS_HEADER_SPEC,
                  description:
                    'Freshness timestamp header; always emitted as `unknown` on 429 responses.',
                  schema: { type: 'string', example: 'unknown' },
                },
                'Access-Control-Expose-Headers': {
                  description:
                    'Exposes retry, rate-limit, and freshness response headers to browser clients.',
                  schema: {
                    type: 'string',
                    example:
                      'Retry-After, RateLimit-Limit, RateLimit-Remaining, RateLimit-Reset, RateLimit-Policy, X-Rate-Data-Freshness',
                  },
                },
              }
            ),
            '500': errorResponse(
              'Failed to render Markdown view. Always returned with `Cache-Control: no-store`, `X-Content-Type-Options: nosniff`, and `X-Robots-Tag: noindex`.',
              {
                'Cache-Control': NO_STORE_CACHE_CONTROL_HEADER,
                'X-Content-Type-Options': {
                  description: 'Prevents MIME sniffing (`nosniff`).',
                  schema: { type: 'string', example: 'nosniff' },
                },
                'X-Robots-Tag': {
                  description:
                    'Prevents indexing of error responses (`noindex`).',
                  schema: { type: 'string', example: 'noindex' },
                },
              }
            ),
            '503': errorResponse(
              'Markdown view is temporarily unavailable across routes due to an upstream catalog, Deal Radar, combo-cart, leaderboard, merchant, chain, or business directory data outage (`code: "SERVICE_UNAVAILABLE"`, `Cache-Control: no-store`, `X-Content-Type-Options: nosniff`, `X-Robots-Tag: noindex`). Auxiliary `place_details` failures on place product routes preserve Wave 118 degraded HTTP `200` with `Cache-Control: no-store`.',
              {
                'Cache-Control': NO_STORE_CACHE_CONTROL_HEADER,
                'X-Content-Type-Options': {
                  description: 'Prevents MIME sniffing (`nosniff`).',
                  schema: { type: 'string', example: 'nosniff' },
                },
                'X-Robots-Tag': {
                  description:
                    'Prevents indexing of error responses (`noindex`).',
                  schema: { type: 'string', example: 'noindex' },
                },
              }
            ),
          },
        },
      },
      '/api/v1/rate/chains/{slug}/branches': {
        get: {
          operationId: 'getChainBranches',
          summary:
            'List paginated, location-filterable branches belonging to a Chain Brand or Bank',
          description:
            'Queries `rate.get_chain_branches` for published Place branches linked via `part_of_chain` to a published `chains` or `banks` Item, with nested province/district facet counts, canonical dual-rating blend sorting, pagination, and additive locale-aware `display_name` on `chain` and each branch item (via optional `?locale=vi|en`, keeping raw `name` unchanged).',
          tags: ['Products & Specs'],
          parameters: [
            {
              name: 'slug',
              in: 'path',
              required: true,
              description:
                'Published `chains` or `banks` Item slug (e.g. `highlands-coffee`, `vietcombank`).',
              schema: { type: 'string', maxLength: 512 },
            },
            {
              name: 'province',
              in: 'query',
              required: false,
              description:
                'Optional Vietnam province code slug (e.g. `ho-chi-minh`).',
              schema: { type: 'string' },
            },
            {
              name: 'district',
              in: 'query',
              required: false,
              description:
                'Optional district code slug (requires `province`; ignored when `province` is omitted).',
              schema: { type: 'string' },
            },
            {
              name: 'sort',
              in: 'query',
              required: false,
              description: 'Branch sort order.',
              schema: {
                type: 'string',
                enum: [
                  'rating_desc',
                  'reviews_desc',
                  'expert_desc',
                  'name_asc',
                ],
                default: 'rating_desc',
              },
            },
            {
              name: 'limit',
              in: 'query',
              required: false,
              description: 'Page size (1..100).',
              schema: {
                type: 'integer',
                minimum: 1,
                maximum: 100,
                default: 24,
              },
            },
            {
              name: 'offset',
              in: 'query',
              required: false,
              description: 'Pagination offset (>= 0).',
              schema: { type: 'integer', minimum: 0, default: 0 },
            },
            DISPLAY_LOCALE_PARAM,
          ],
          responses: {
            '200': {
              description:
                'Paginated chain or bank branches payload with `chain.category_slug` (`chains` | `banks`), additive `display_name` fields, and province/district facet counts.',
              headers: {
                'Cache-Control': publicCacheControlHeader(
                  'public, s-maxage=300, stale-while-revalidate=600'
                ),
                ...STATIC_PUBLIC_200_RUNTIME_HEADERS,
              },
              content: jsonBody({
                type: 'object',
                required: ['ok', 'chain', 'data'],
                properties: {
                  ok: { type: 'boolean', example: true },
                  chain: {
                    type: 'object',
                    required: ['id', 'slug', 'name', 'category_slug'],
                    properties: {
                      id: { type: 'string', format: 'uuid' },
                      slug: { type: 'string' },
                      name: { type: 'string' },
                      display_name: DISPLAY_NAME_SCHEMA,
                      category_slug: {
                        type: 'string',
                        enum: ['chains', 'banks'],
                        description:
                          'Canonical organization category of the resolved Item (`chains` or `banks`).',
                      },
                    },
                  },
                  data: { $ref: '#/components/schemas/ChainBranchesPayload' },
                },
              }),
            },
            '400': publicNoStoreErrorResponse(
              'Invalid or oversized (> 512 characters) chain or bank slug, invalid query parameter, or oversized/malformed request URL (over 8,192 characters, over 64 query parameters, protocol-relative, non-`http:`/`https:` scheme, containing control characters or lone UTF-16 surrogates; `code: "INVALID_QUERY"`, `Cache-Control: no-store`, `X-Content-Type-Options: nosniff`).'
            ),
            '404': publicNoStoreErrorResponse(
              'Chain or bank not found (`code: "NOT_FOUND"`).'
            ),
            '500': publicNoStoreErrorResponse(
              'Unexpected server or database error while loading chain or bank branches.'
            ),
            '503': publicNoStoreErrorResponse(
              'Chain or bank branches are temporarily unavailable due to an upstream chain or branch data outage (`code: "SERVICE_UNAVAILABLE"`, `Cache-Control: no-store`, `X-Content-Type-Options: nosniff`).'
            ),
          },
        },
      },
      '/api/v1/rate/compare': {
        get: {
          operationId: 'compareMasterProducts',
          summary:
            'Compare up to 4 master products side-by-side across standardized spec groups',
          description:
            'Fetches up to 4 standardized master products and aligns their category-scoped specifications (including split camera optical fields where applicable), Rate scores, and lowest verified prices.' +
            RATING_NOTE,
          tags: ['Comparison & Watchlist'],
          parameters: [
            {
              name: 'slugs',
              in: 'query',
              required: true,
              description:
                'Comma-separated list of up to 4 canonical product slugs',
              schema: { type: 'string' },
            },
            DISPLAY_LOCALE_PARAM,
          ],
          responses: {
            '200': {
              description:
                'Side-by-side comparison matrix for up to 4 same-category models. Each product in `data` carries its Deal Radar signal as `deal_radar`.',
              headers: {
                'Cache-Control': publicCacheControlHeader(
                  'public, s-maxage=60, stale-while-revalidate=300'
                ),
                'X-Content-Type-Options': X_CONTENT_TYPE_OPTIONS_HEADER,
                [DATA_FRESHNESS_HEADER]: RATE_DATA_FRESHNESS_HEADER_SPEC,
                ...PUBLIC_RATE_LIMIT_RESPONSE_HEADERS,
                'RateLimit-Remaining': {
                  description:
                    'Static policy limit (120) emitted on 200 responses (no per-caller counter is decremented).',
                  schema: { type: 'integer', example: 120 },
                },
                'Access-Control-Expose-Headers': {
                  description:
                    'Response headers readable by cross-origin browser clients. Normal 200 responses emit the base list including `X-Rate-Data-Freshness` (appended if missing on a non-empty header value).',
                  schema: {
                    type: 'string',
                    example: PUBLIC_API_BASE_EXPOSE_HEADERS,
                  },
                },
              },
              content: jsonBody({
                type: 'object',
                properties: {
                  ok: { type: 'boolean', example: true },
                  count: { type: 'integer' },
                  locked_category: { type: ['string', 'null'] },
                  requested_slugs: {
                    type: 'array',
                    items: { type: 'string' },
                    description: 'The slugs read from `slugs`.',
                  },
                  excluded_cross_category_slugs: {
                    type: 'array',
                    items: { type: 'string' },
                    description:
                      'Published products left out by the Same-Category Comparison Lock (another category than the first product found).',
                  },
                  not_found_slugs: {
                    type: 'array',
                    items: { type: 'string' },
                    description:
                      'Requested slugs that match no published product.',
                  },
                  data: {
                    type: 'array',
                    items: {
                      type: 'object',
                      additionalProperties: true,
                      properties: {
                        slug: { type: 'string' },
                        name: { type: 'string' },
                        display_name: DISPLAY_NAME_SCHEMA,
                        canonical_href: { type: 'string' },
                        rating_score_5: RATING_SCORE_5,
                        expert_score_origin: EXPERT_SCORE_ORIGIN_SCHEMA,
                        deal_radar: RADAR_REF,
                        sale_state: {
                          $ref: '#/components/schemas/ProductSaleState',
                        },
                      },
                    },
                  },
                },
              }),
            },
            '400': publicNoStoreErrorResponse(
              'Missing or invalid `slugs` (give 1 to 4 comma-separated master product slugs).'
            ),
            '500': publicNoStoreErrorResponse(
              'Unexpected server or database error while comparing master products.'
            ),
            '503': publicNoStoreErrorResponse(
              'Product comparison is temporarily unavailable because the primary catalog read failed or the Supabase client is unavailable.'
            ),
          },
        },
      },
      '/api/v1/rate/versus': {
        get: {
          operationId: 'getHeadToHeadVersusVerdict',
          summary:
            'Get programmatic 1v1 Head-to-Head Rate verdict, category criteria scoreboard & price delta',
          description:
            'Evaluates two same-category master products (`?pair=<slugA>-vs-<slugB>` or `?slugA=...&slugB=...`) with optional persona/custom 5-criteria weights (`persona`, `w_screen`, `w_performance`, `w_camera`, `w_battery`, `w_value`) and returns the overall winner, picked exactly as the versus page picks it: always by the product rating as shown (`overall_score_5`: `rating_score_5`, or the combined score for a model with no buyer rating yet; `overall_score_source` says which, `buyers` or `expert_criteria`), whatever persona or weights are asked for. `is_tie` is true when both are equal at one decimal; `overall_winner` is then only the tie-break: the higher unrounded score, then the lower price, then the first slug of the canonical pair (so the pick does not depend on the order asked). `margin_10` is the gap between the two on 10, null when only one side has a score. `overall_winner` carries `overall_score_5` and `overall_score_10`, the deciding scores. A persona other than `balanced`/`default`, or any `w_*` weight, adds `persona_result`: the lead under those weights, 0.35 * that rating + 0.65 * the weighted criteria both products have a real score for; it never replaces `overall_winner`. A `w_*` weight changes that one of the persona weights (like the sliders on the page) and scores as custom weights. A page preset (`photography`, `gaming`, `endurance`, `business`, `value_hunter`/`budget`) whose heaviest criterion is not scored on both sides falls back to the default weights; custom weights (`creator`, `gamer`, `traveler`, any `w_*`) fall back only when no criterion is scored on both sides (`applied_persona`, `applied_weights`). `persona_result` is null with the default weights, after a fallback, or when the weights fall on no shared criterion. Also returns the per-criterion head-to-head breakdown, price delta, Deal Radar signals (`deal_radar`), and category-scoped specs.',
          tags: ['Comparison & Watchlist'],
          parameters: [
            {
              name: 'pair',
              in: 'query',
              required: false,
              description:
                'Canonical 1v1 pair slug in the format `<slugA>-vs-<slugB>` (e.g. `apple-iphone-16-pro-max-256gb-vs-samsung-galaxy-s25-ultra-256gb`).',
              schema: { type: 'string' },
            },
            {
              name: 'slugA',
              in: 'query',
              required: false,
              description: 'First product slug if `pair` is not provided.',
              schema: { type: 'string' },
            },
            {
              name: 'slugB',
              in: 'query',
              required: false,
              description: 'Second product slug if `pair` is not provided.',
              schema: { type: 'string' },
            },
            {
              name: 'persona',
              in: 'query',
              required: false,
              description:
                'Optional use-case persona preset (`balanced`, `default`, `creator`, `photography`, `gamer`, `gaming`, `traveler`, `endurance`, `business`, `budget`, `value_hunter`).',
              schema: {
                type: 'string',
                enum: [
                  'balanced',
                  'default',
                  'creator',
                  'photography',
                  'gamer',
                  'gaming',
                  'traveler',
                  'endurance',
                  'business',
                  'budget',
                  'value_hunter',
                ],
                default: 'balanced',
              },
            },
            {
              name: 'w_screen',
              in: 'query',
              required: false,
              description: 'Optional custom screen criterion weight (0..100).',
              schema: { type: 'number' },
            },
            {
              name: 'w_performance',
              in: 'query',
              required: false,
              description:
                'Optional custom performance criterion weight (0..100).',
              schema: { type: 'number' },
            },
            {
              name: 'w_camera',
              in: 'query',
              required: false,
              description: 'Optional custom camera criterion weight (0..100).',
              schema: { type: 'number' },
            },
            {
              name: 'w_battery',
              in: 'query',
              required: false,
              description: 'Optional custom battery criterion weight (0..100).',
              schema: { type: 'number' },
            },
            {
              name: 'w_value',
              in: 'query',
              required: false,
              description: 'Optional custom value criterion weight (0..100).',
              schema: { type: 'number' },
            },
            DISPLAY_LOCALE_PARAM,
          ],
          responses: {
            '200': {
              description:
                '1v1 head-to-head Rate verdict, v7/v8 category criteria breakdown (`category_criteria_head_to_head`, `category_criteria_keys`, `category_criteria_scores`), legacy 5-criteria breakdown, Deal Radar signals (`deal_radar`), and price comparison.',
              headers: {
                'Cache-Control': publicCacheControlHeader(
                  'public, s-maxage=300, stale-while-revalidate=600',
                  {
                    degradedReason:
                      'auxiliary filtered review count, item-slug, or variant-fallback Item versus plan lookups degrade',
                  }
                ),
                'X-Content-Type-Options': X_CONTENT_TYPE_OPTIONS_HEADER,
                [DATA_FRESHNESS_HEADER]: RATE_DATA_FRESHNESS_HEADER_SPEC,
                ...PUBLIC_RATE_LIMIT_RESPONSE_HEADERS,
                'RateLimit-Remaining': {
                  description:
                    'Static policy limit (120) emitted on 200 responses, including degraded `no-store` responses (no per-caller counter is decremented).',
                  schema: { type: 'integer', example: 120 },
                },
                'Access-Control-Expose-Headers': {
                  description:
                    'Response headers readable by cross-origin browser clients. Normal and degraded 200 responses emit the base list including `X-Rate-Data-Freshness` (set to `X-Rate-Data-Freshness` if empty, or appended if missing).',
                  schema: {
                    type: 'string',
                    example: PUBLIC_API_BASE_EXPOSE_HEADERS,
                  },
                },
              },
              content: jsonBody({
                type: 'object',
                additionalProperties: true,
                properties: {
                  ok: { type: 'boolean', example: true },
                  directory: {
                    type: 'string',
                    enum: [...CANONICAL_DIRECTORY_SLUGS],
                    example: 'tech_electronics',
                    description:
                      'Vertical directory slug for the compared category across all 38 canonical categories.',
                  },
                  category: { type: 'string' },
                  category_criteria_keys: {
                    type: 'array',
                    items: { type: 'string' },
                    description:
                      'Ordered v7/v8 criterion keys for the compared category (`getRatingCriteria(category)`).',
                  },
                  versus_pair: { type: 'string' },
                  is_tie: { type: 'boolean' },
                  overall_winner: {
                    type: 'object',
                    additionalProperties: true,
                    properties: {
                      side: { type: 'string', enum: ['A', 'B'] },
                      slug: { type: 'string' },
                      name: { type: 'string' },
                      display_name: DISPLAY_NAME_SCHEMA,
                      overall_score_5: VERSUS_OVERALL_SCORE_5,
                      overall_score_source: VERSUS_OVERALL_SCORE_SOURCE,
                      overall_score_10: { type: ['number', 'null'] },
                      margin_10: { type: ['number', 'null'] },
                    },
                  },
                  price_comparison: {
                    $ref: '#/components/schemas/VersusPriceComparison',
                  },
                  persona: {
                    type: 'string',
                    description: 'The persona requested (or `balanced`).',
                  },
                  applied_persona: {
                    type: 'string',
                    enum: [
                      'default',
                      'photography',
                      'gaming',
                      'endurance',
                      'business',
                      'value_hunter',
                      'custom',
                    ],
                    description:
                      'The versus page preset the pair is scored with. `budget` scores as `value_hunter`, `balanced` as `default`; `creator`, `gamer`, `traveler` and any `w_*` weight score as `custom`. `default` when the requested preset cannot weigh this pair.',
                  },
                  weights: {
                    $ref: '#/components/schemas/VersusCriteriaWeights',
                    description: 'The requested weights as percentages.',
                  },
                  applied_weights: {
                    $ref: '#/components/schemas/VersusCriteriaWeights',
                    description:
                      'The weights the pair is scored with after a preset fallback, as percentages (also each `criteria_head_to_head[].weight_pct`).',
                  },
                  custom_weighted_basis: {
                    type: 'string',
                    enum: ['rating', 'rating_and_criteria'],
                    description:
                      "What each product's `custom_weighted_score_*` weighs: the rating alone, or 0.35 * rating + 0.65 * the weighted criteria both products have a real score for (`compared_criteria`). `custom_weighted_score_5` is unrounded; `custom_weighted_score_10` is it at one decimal on 5, doubled. Neither decides `overall_winner`.",
                  },
                  persona_result: {
                    anyOf: [
                      { $ref: '#/components/schemas/VersusPersonaResult' },
                      { type: 'null' },
                    ],
                    description:
                      'The lead under the asked persona or `w_*` weights (`persona`, `basis`, `is_tie`, `winner_slug`, `score_a_5`, `score_a_10`, `score_b_5`, `score_b_10`); null when the default weights apply. It is shown apart and never replaces `overall_winner`.',
                  },
                  compared_criteria: {
                    type: 'array',
                    items: { type: 'string' },
                  },
                  criteria_head_to_head: {
                    type: 'array',
                    description:
                      'One row per criterion of the category (earbuds have no `screen` row). A side with no real score for a criterion has null `score_*` for it; when either side is null, `delta_10` and `winner_slug` are null too: the criterion is not won or lost. `winner_slug` reads the criterion stars as shown, at one decimal on 5 (`tie` when they are equal), as the versus page does; `score_*_10` is that shown value doubled and `delta_10` the signed gap between them.',
                    items: {
                      type: 'object',
                      additionalProperties: true,
                      properties: {
                        criterion: { type: 'string' },
                        weight_pct: { type: 'number' },
                        score_a_5: { type: ['number', 'null'] },
                        score_a_10: { type: ['number', 'null'] },
                        score_b_5: { type: ['number', 'null'] },
                        score_b_10: { type: ['number', 'null'] },
                        delta_10: { type: ['number', 'null'] },
                        winner_slug: {
                          type: ['string', 'null'],
                          description:
                            "The winner's slug, `tie`, or null when the criterion was not compared.",
                        },
                      },
                    },
                  },
                  category_criteria_head_to_head: {
                    type: 'array',
                    description:
                      'One row per v7/v8 category criterion (`getRatingCriteria(category)`), including the category criterion weight (`weight_pct`) and localized labels (`vi`, `en`).',
                    items: {
                      type: 'object',
                      additionalProperties: true,
                      properties: {
                        criterion: { type: 'string' },
                        weight_pct: { type: 'number' },
                        score_a_5: { type: ['number', 'null'] },
                        score_a_10: { type: ['number', 'null'] },
                        score_b_5: { type: ['number', 'null'] },
                        score_b_10: { type: ['number', 'null'] },
                        delta_10: { type: ['number', 'null'] },
                        winner_slug: {
                          type: ['string', 'null'],
                          description:
                            "The winner's slug, `tie`, or null when the criterion was not compared.",
                        },
                        label: {
                          type: 'object',
                          required: ['vi', 'en'],
                          properties: {
                            vi: { type: 'string' },
                            en: { type: 'string' },
                          },
                        },
                      },
                    },
                  },
                  deal_radar: {
                    type: 'object',
                    properties: {
                      productA: RADAR_REF,
                      productB: RADAR_REF,
                    },
                  },
                  product_a: {
                    type: 'object',
                    additionalProperties: true,
                    properties: {
                      slug: { type: 'string' },
                      name: { type: 'string' },
                      display_name: DISPLAY_NAME_SCHEMA,
                      rating_score_5: RATING_SCORE_5,
                      overall_score_5: VERSUS_OVERALL_SCORE_5,
                      overall_score_source: VERSUS_OVERALL_SCORE_SOURCE,
                      expert_score_origin: EXPERT_SCORE_ORIGIN_SCHEMA,
                      criteria_scores: CRITERIA_SCORES,
                      category_criteria_scores: CATEGORY_CRITERIA_SCORES,
                      deal_radar: RADAR_REF,
                      radar_signal: RADAR_REF,
                    },
                  },
                  product_b: {
                    type: 'object',
                    additionalProperties: true,
                    properties: {
                      slug: { type: 'string' },
                      name: { type: 'string' },
                      display_name: DISPLAY_NAME_SCHEMA,
                      rating_score_5: RATING_SCORE_5,
                      overall_score_5: VERSUS_OVERALL_SCORE_5,
                      overall_score_source: VERSUS_OVERALL_SCORE_SOURCE,
                      expert_score_origin: EXPERT_SCORE_ORIGIN_SCHEMA,
                      criteria_scores: CRITERIA_SCORES,
                      category_criteria_scores: CATEGORY_CRITERIA_SCORES,
                      deal_radar: RADAR_REF,
                      radar_signal: RADAR_REF,
                    },
                  },
                },
              }),
            },
            '400': publicNoStoreErrorResponse(
              'Missing, invalid, or insufficient 1v1 comparison slugs (`pair` or `slugA`/`slugB`), or an invalid, oversized, or malformed request query URL (over 8,192 characters, over 64 query parameters, protocol-relative, or containing control characters; `code: "INVALID_QUERY"`).'
            ),
            '404': publicNoStoreErrorResponse(
              'Products not found or violated Same-Category Comparison Lock. The body adds `requested_pair` (the two slugs asked for).'
            ),
            '500': publicNoStoreErrorResponse(
              'Unexpected server or database error while computing 1v1 versus comparison.'
            ),
            '503': publicNoStoreErrorResponse(
              'Versus comparison is temporarily unavailable because primary Item-model, product, or offer lookups failed or the Supabase client is unavailable (`code: "SERVICE_UNAVAILABLE"`, `Cache-Control: no-store`, `X-Content-Type-Options: nosniff`, `X-Rate-Data-Freshness: unknown`).'
            ),
          },
        },
      },
      '/api/v1/rate/watchlist': {
        get: {
          operationId: 'getWatchlistProducts',
          summary:
            'Fetch real-time price, Deal Radar signal & fake-sale verdict status for watched products',
          description:
            'Batch-fetches current lowest prices, best offer, store coverage and the Deal Radar signal (`deal_radar` export fields and the full `radar_signal`) for up to 20 watched product slugs. `items` is an object keyed by the slug asked for; a slug that matches no product is left out. Without `slugs` the answer is `{ ok: true, count: 0, items: {} }`.',
          tags: ['Comparison & Watchlist'],
          parameters: [
            {
              name: 'slugs',
              in: 'query',
              description:
                'Comma-separated list of up to 20 watched product slugs (none: an empty `items`)',
              schema: { type: 'string' },
            },
            DISPLAY_LOCALE_PARAM,
          ],
          responses: {
            '200': {
              description:
                'Live watchlist status keyed by slug, each item with `deal_radar` and `radar_signal`.',
              headers: {
                'Cache-Control': publicCacheControlHeader(
                  'public, s-maxage=30, stale-while-revalidate=120',
                  {
                    degradedReason:
                      'Item slug resolution or auxiliary item category-slug reads degrade while resolving watched Item links',
                  }
                ),
              },
              content: jsonBody({
                type: 'object',
                properties: {
                  ok: { type: 'boolean', example: true },
                  count: { type: 'integer' },
                  items: {
                    type: 'object',
                    description: 'Watchlist items keyed by the requested slug.',
                    additionalProperties: {
                      $ref: '#/components/schemas/WatchlistItem',
                    },
                  },
                },
              }),
            },
            '500': publicNoStoreErrorResponse(
              'Unexpected server or database error while fetching watchlist products.'
            ),
          },
        },
        post: {
          operationId: 'registerWatchlistPriceAlert',
          summary:
            'Register a target price alert for a canonical master product (`rate.upsert_price_alert`)',
          description:
            "Upserts the signed-in user's price alert threshold in VND (`targetPrice`) for a watched master product and returns the latest `data.deal_radar` and `data.radar_signal` snapshot. Requires a Supabase access token; alerts are keyed to the account and notify the account's own email. `persistedInCloud: false` means `rate.upsert_price_alert` is not deployed in this environment and nothing was stored.",
          tags: ['Comparison & Watchlist'],
          security: [{ bearerAuth: [] }],
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['slug', 'targetPrice'],
                  properties: {
                    slug: {
                      type: 'string',
                      example: 'apple-iphone-16-pro-max-256gb',
                    },
                    targetPrice: {
                      type: 'number',
                      example: 28990000,
                    },
                    locale: {
                      type: 'string',
                      enum: ['vi', 'en'],
                      default: 'vi',
                    },
                  },
                },
              },
            },
          },
          responses: {
            '200': {
              description:
                'Registered price alert confirmation with the current product `data.deal_radar` and `data.radar_signal`.',
              content: jsonBody({
                type: 'object',
                properties: {
                  ok: { type: 'boolean', example: true },
                  persistedInCloud: { type: 'boolean' },
                  data: {
                    type: 'object',
                    additionalProperties: true,
                    properties: {
                      best_offer: {
                        anyOf: [
                          { $ref: '#/components/schemas/WatchlistBestOffer' },
                          { type: 'null' },
                        ],
                      },
                      offer_platforms: {
                        type: 'array',
                        items: { type: 'string' },
                      },
                      deal_radar: RADAR_REF,
                      radar_signal: RADAR_DETAIL_REF,
                    },
                  },
                },
              }),
            },
            '400': errorResponse('Invalid body (`code: "INVALID_BODY"`).'),
            '401': errorResponse('Missing or invalid access token.'),
            '403': errorResponse(
              'Guest (anonymous) sign-ins and cross-site cookie requests cannot save alerts.'
            ),
            '404': errorResponse('Master product not found.'),
            '422': errorResponse(
              'An Item slug with several sizes (`code: "SIZE_REQUIRED"`), an account without a confirmed email (`code: "EMAIL_NOT_VERIFIED"`), or a non-retail place/organization entity (`code: "NON_RETAIL_ENTITY"`).'
            ),
            '429': errorResponse(
              'More than 100 active alerts (`code: "RATE_LIMITED"`). Enforced by the `rate.upsert_price_alert` database quota cap (SQLSTATE `54000`), not a sliding-window HTTP rate limiter, so `RateLimit-*` headers (`RateLimit-Limit`, `RateLimit-Remaining`, `RateLimit-Reset`, `RateLimit-Policy`) are omitted.',
              {
                'Retry-After': {
                  description:
                    'Seconds to wait before retrying after hitting the 100-active-alert quota.',
                  schema: { type: 'integer', example: 60 },
                },
                'Access-Control-Expose-Headers': {
                  description:
                    'Exposes `Retry-After` to cross-origin browsers on 429 responses (omitting `RateLimit-*`).',
                  schema: { type: 'string', example: 'Retry-After' },
                },
                'Cache-Control': PRIVATE_NO_STORE_CACHE_CONTROL_HEADER,
                'X-Content-Type-Options': X_CONTENT_TYPE_OPTIONS_HEADER,
              }
            ),
            '502': errorResponse(
              'The alert could not be stored (database error); nothing was saved.'
            ),
            '503': errorResponse(
              'Item slug resolution is temporarily unavailable (`code: "SERVICE_UNAVAILABLE"`), failing closed (`Cache-Control: private, no-store`) instead of returning a false 404 or bypassing size validation.'
            ),
          },
        },
      },
      '/api/v1/rate/watchlist/unsubscribe': {
        get: {
          operationId: 'verifyWatchlistPriceAlertUnsubscribe',
          summary:
            'Mail-scanner safe RFC 8058 unsubscribe landing redirect (zero state mutation)',
          description:
            'Verifies the HMAC-SHA256 `v1.<payloadB64>.<sigB64>` price-alert unsubscribe token (`RATE_ALERT_UNSUBSCRIBE_SECRET`) without mutating suppression state on `GET` (RFC 8058 Section 3.1 protection against automated email link scanners). Valid tokens receive a `303 See Other` (`Cache-Control: no-store`) redirect to the canonical Watchlist origin (`APP_PUBLIC_URL`) at `/watchlist?unsubscribe=<token>` (or `/vi/watchlist`, `/en/watchlist` when `locale` is explicitly passed) where the recipient confirms in one click.',
          tags: ['Comparison & Watchlist'],
          parameters: [
            {
              name: 'token',
              in: 'query',
              required: true,
              description:
                'Canonical signed `v1.<payloadB64>.<sigB64>` price-alert unsubscribe token.',
              schema: { type: 'string', maxLength: 2048 },
            },
            {
              name: 'locale',
              in: 'query',
              required: false,
              description:
                'Optional UI locale (`vi`, `en`) for the `/watchlist` confirmation page.',
              schema: { type: 'string', enum: ['vi', 'en'] },
            },
          ],
          responses: {
            '303': {
              description:
                'Token verified; `Location` points to the approved Watchlist origin (normally `APP_PUBLIC_URL`) at `/watchlist?unsubscribe=<token>` (or `/<locale>/watchlist?unsubscribe=<token>`) with `Cache-Control: no-store`.',
              headers: {
                Location: {
                  description:
                    'Approved Watchlist confirmation URL (normally `APP_PUBLIC_URL` + `/watchlist?unsubscribe=<token>`).',
                  schema: {
                    type: 'string',
                    example:
                      'https://rate.vn/watchlist?unsubscribe=v1.eyJ2IjoxfQ.sig',
                  },
                },
              },
            },
            '400': errorResponse(
              'Missing, malformed, tampered, or expired unsubscribe token.'
            ),
            '503': errorResponse(
              'Unsubscribe verification secret is not configured (`code: "UNSUBSCRIBE_BACKEND_UNCONFIGURED"`).'
            ),
          },
        },
        post: {
          operationId: 'unsubscribeWatchlistPriceAlert',
          summary:
            'Execute RFC 8058 one-click email unsubscribe or browser confirmation',
          description:
            'Persists email suppression for a verified `v1.<payloadB64>.<sigB64>` price-alert token via Resend Contacts API (`RESEND_API_KEY` + `RESEND_AUDIENCE_ID`) and/or a signed public HTTPS webhook (`RATE_UNSUBSCRIBE_WEBHOOK_URL`) without service-role database credentials. Accepts RFC 8058 mail-client one-click requests (`?token=<token>` with `application/x-www-form-urlencoded` or `multipart/form-data` body `List-Unsubscribe=One-Click`, bounded `<= 4,096` bytes) and same-origin browser JSON `{ "token": "<token>" }`. Limited to 20 requests/min per client IP; fails closed with `503` when persistence is unconfigured.',
          tags: ['Comparison & Watchlist'],
          parameters: [
            {
              name: 'token',
              in: 'query',
              required: false,
              description:
                'Signed `v1.<payloadB64>.<sigB64>` token (required for RFC 8058 `List-Unsubscribe=One-Click` form requests; if also passed alongside JSON `body.token`, both values must match).',
              schema: { type: 'string', maxLength: 2048 },
            },
          ],
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['token'],
                  properties: {
                    token: {
                      type: 'string',
                      maxLength: 2048,
                      description:
                        'Signed `v1.<payloadB64>.<sigB64>` token submitted from same-origin `/watchlist`.',
                    },
                  },
                },
              },
              'application/x-www-form-urlencoded': {
                schema: {
                  type: 'object',
                  required: ['List-Unsubscribe'],
                  properties: {
                    'List-Unsubscribe': {
                      type: 'string',
                      enum: ['One-Click'],
                    },
                  },
                },
              },
              'multipart/form-data': {
                schema: {
                  type: 'object',
                  required: ['List-Unsubscribe'],
                  properties: {
                    'List-Unsubscribe': {
                      type: 'string',
                      enum: ['One-Click'],
                    },
                  },
                },
              },
            },
          },
          responses: {
            '200': {
              description:
                'Email suppression persisted to all configured backends (`Cache-Control: no-store`).',
              content: jsonBody({
                type: 'object',
                required: ['ok', 'unsubscribed'],
                properties: {
                  ok: { type: 'boolean', example: true },
                  unsubscribed: { type: 'boolean', example: true },
                },
              }),
            },
            '400': errorResponse(
              'Missing/invalid/expired/mismatched token (`INVALID_TOKEN`, `MALFORMED_TOKEN`, `INVALID_SIGNATURE`, `INVALID_PAYLOAD`, `TOKEN_EXPIRED`), malformed JSON (`INVALID_BODY`), unsupported `Content-Type` (`UNSUPPORTED_CONTENT_TYPE`), or form POST lacking `List-Unsubscribe=One-Click` (`INVALID_ONE_CLICK_BODY`).'
            ),
            '403': errorResponse(
              'Cross-site request rejected (`code: "CROSS_SITE"`).'
            ),
            '413': errorResponse(
              'Request body exceeds 4,096 bytes (`code: "PAYLOAD_TOO_LARGE"`).'
            ),
            '429': publicRateLimitedResponse(
              'More than 20 unsubscribe requests per minute from this client IP.',
              60,
              20
            ),
            '502': errorResponse(
              'Configured Resend Audience or webhook persistence failed (`code: "PERSIST_FAILED"`).'
            ),
            '503': errorResponse(
              'Unsubscribe verification or persistence backend is not configured (`code: "UNSUBSCRIBE_BACKEND_UNCONFIGURED"`).'
            ),
          },
        },
      },
      '/api/v1/rate/onboarding/welcome': {
        post: {
          operationId: 'sendRateOnboardingWelcomeEmail',
          summary:
            'Trigger at-most-once Rate standalone onboarding welcome email',
          description:
            'Authenticated endpoint invoked non-blockingly on a user first login to Rate (`DOS/Rate#4427`). Enforces the `RATE_ONBOARDING_EMAIL_ENABLED` kill-switch, claims delivery atomically via `rate.claim_onboarding_email`, sends a localized (`vi`, `en`, `cs`) welcome email through Brevo with RFC 8058 one-click unsubscribe headers, and records the final status (`sent`, `failed`, or `unknown`) via `rate.complete_onboarding_email`. Fails open when onboarding RPCs are not yet deployed and never leaks email PII in logs or responses. Enforces a per-instance 20 req/min per-IP rate limit and always responds with `Cache-Control: private, no-store`.',
          tags: ['Platform Telemetry'],
          security: [{ SupabaseBearerAuth: [] }, { SupabaseCookieAuth: [] }],
          requestBody: {
            required: false,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: {
                    locale: {
                      type: 'string',
                      enum: ['vi', 'en', 'cs'],
                      description:
                        'Preferred onboarding email locale (`vi`, `en`, or `cs`). Defaults to `vi`.',
                    },
                  },
                },
              },
            },
          },
          responses: {
            '200': {
              description:
                'Email sent or intentionally skipped (kill-switch disabled, unconfigured, unconfirmed email, already claimed, or RPC unavailable).',
              content: jsonBody({
                type: 'object',
                required: ['ok', 'status'],
                properties: {
                  ok: { type: 'boolean', example: true },
                  status: { type: 'string', example: 'sent' },
                  locale: { type: 'string', enum: ['vi', 'en', 'cs'] },
                  claimed: { type: 'boolean' },
                  reason: { type: 'string' },
                },
              }),
            },
            '202': {
              description:
                'Delivery attempt recorded as `failed`, `unknown`, or `deferred` without blocking login.',
              content: jsonBody({
                type: 'object',
                required: ['ok', 'status'],
                properties: {
                  ok: { type: 'boolean', example: true },
                  status: {
                    type: 'string',
                    enum: ['failed', 'unknown', 'deferred'],
                  },
                  locale: { type: 'string', enum: ['vi', 'en', 'cs'] },
                  errorCode: { type: 'string' },
                  reason: { type: 'string' },
                },
              }),
            },
            '401': errorResponse('Authentication required.'),
            '413': errorResponse('Request body exceeds 4,096 bytes.'),
            '429': rateLimitedResponse(
              'Too many onboarding welcome requests from this client IP (20 requests per minute per instance).',
              60,
              20
            ),
          },
        },
      },
      '/api/v1/rate/email/preferences': {
        get: {
          operationId: 'getRateEmailPreferences',
          summary:
            'Inspect authenticated user Rate email preferences and onboarding status',
          description:
            'Authenticated endpoint (supports Bearer JWT or same-origin Supabase browser session cookie) returning the caller Rate marketing email opt-in state (`rate.user_email_preferences`), read-only onboarding email delivery summary (`rate.user_onboarding_emails`, never selecting `claim_nonce` or `provider_message_id`), and active price alert count (`rate.price_alerts`). Fails open with `schemaReady: false` (and `preferences.marketingOptIn: null` when `rate.user_email_preferences` is not yet deployed), never exposes raw email PII in responses or logs, enforces per-instance 60-second rate limits (120 req/min pre-auth IP and 60 req/min per user+IP), and always emits `Cache-Control: private, no-store`.',
          tags: ['Platform Telemetry'],
          security: [{ bearerAuth: [] }],
          responses: {
            '200': {
              description:
                'Email preferences, onboarding email summary, and active price alert count (`Cache-Control: private, no-store`).',
              content: jsonBody({
                type: 'object',
                required: [
                  'ok',
                  'schemaReady',
                  'preferences',
                  'onboardingEmail',
                  'activePriceAlerts',
                ],
                properties: {
                  ok: { type: 'boolean', example: true },
                  schemaReady: { type: 'boolean', example: true },
                  preferences: {
                    type: 'object',
                    required: [
                      'marketingOptIn',
                      'marketingUnsubscribedAt',
                      'updatedAt',
                    ],
                    properties: {
                      marketingOptIn: {
                        type: ['boolean', 'null'],
                        description:
                          'Current marketing email opt-in status (`true` subscribed, `false` unsubscribed, or `null` when `rate.user_email_preferences` is still rolling out and status cannot be confirmed).',
                        example: true,
                      },
                      marketingUnsubscribedAt: {
                        type: ['string', 'null'],
                        format: 'date-time',
                      },
                      updatedAt: {
                        type: ['string', 'null'],
                        format: 'date-time',
                      },
                    },
                  },
                  onboardingEmail: {
                    type: ['object', 'null'],
                    properties: {
                      status: {
                        type: 'string',
                        enum: [
                          'pending',
                          'sent',
                          'failed',
                          'unknown',
                          'skipped',
                        ],
                      },
                      locale: {
                        type: 'string',
                        enum: ['vi', 'en', 'cs'],
                      },
                      sentAt: {
                        type: ['string', 'null'],
                        format: 'date-time',
                      },
                      updatedAt: {
                        type: ['string', 'null'],
                        format: 'date-time',
                      },
                    },
                  },
                  activePriceAlerts: {
                    type: ['integer', 'null'],
                    minimum: 0,
                    description:
                      'Count of active price alerts for the authenticated user, or `null` when the alert count query is temporarily unavailable.',
                    example: 2,
                  },
                },
              }),
            },
            '401': errorResponse('Authentication required.'),
            '403': errorResponse(
              'Cross-site cookie request rejected (`code: "CROSS_SITE"`).'
            ),
            '429': rateLimitedResponse(
              'More than 60 email preferences read requests per minute per user and client IP.'
            ),
            '500': errorResponse('Failed to load email preferences.'),
          },
        },
        patch: {
          operationId: 'updateRateEmailPreferences',
          summary:
            'Update authenticated user Rate marketing email opt-in preference',
          description:
            'Authenticated endpoint (supports Bearer JWT or same-origin Supabase browser session cookie) allowing a signed-in user to toggle `marketingOptIn` via the `rate.set_email_preferences` RPC without requiring `SUPABASE_SERVICE_ROLE_KEY`. Enforces strict same-origin / `Sec-Fetch-Site` CSRF validation on cookie-authenticated browser requests (Bearer token API clients remain supported), bounded prototype-safe JSON parsing (`<= 2,048` bytes, strictly `{ marketingOptIn: boolean }`), per-instance 60-second rate limits (120 req/min pre-auth IP, 20 req/min per user+IP, and shared 20 req/min account-level webhook cap), signed webhook fallback for opt-out (`marketingOptIn: false`) when the RPC is not yet deployed, and `Cache-Control: private, no-store` on every response.',
          tags: ['Platform Telemetry'],
          security: [{ bearerAuth: [] }],
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  additionalProperties: false,
                  required: ['marketingOptIn'],
                  properties: {
                    marketingOptIn: {
                      type: 'boolean',
                      description:
                        'Whether to opt in (`true`) or opt out (`false`) of Rate onboarding and product update emails.',
                    },
                  },
                },
              },
            },
          },
          responses: {
            '200': {
              description:
                'Email preference updated via RPC or signed unsubscribe webhook fallback (`Cache-Control: private, no-store`).',
              content: jsonBody({
                type: 'object',
                required: ['ok', 'schemaReady', 'persistedVia', 'preferences'],
                properties: {
                  ok: { type: 'boolean', example: true },
                  schemaReady: { type: 'boolean', example: true },
                  persistedVia: {
                    type: 'string',
                    enum: ['rpc', 'webhook'],
                  },
                  preferences: {
                    type: 'object',
                    required: [
                      'marketingOptIn',
                      'marketingUnsubscribedAt',
                      'updatedAt',
                    ],
                    properties: {
                      marketingOptIn: { type: 'boolean', example: false },
                      marketingUnsubscribedAt: {
                        type: ['string', 'null'],
                        format: 'date-time',
                      },
                      updatedAt: {
                        type: ['string', 'null'],
                        format: 'date-time',
                      },
                    },
                  },
                },
              }),
            },
            '400': errorResponse(
              'Malformed JSON, non-JSON Content-Type, unknown keys, prototype-pollution keys, or non-boolean marketingOptIn (`code: "INVALID_BODY"`).'
            ),
            '401': errorResponse('Authentication required.'),
            '403': errorResponse(
              'Cross-site cookie request rejected (`code: "CROSS_SITE"`) or permission denied (`code: "FORBIDDEN"`).'
            ),
            '413': errorResponse(
              'Request body exceeds 2,048 bytes (`code: "PAYLOAD_TOO_LARGE"`).'
            ),
            '429': rateLimitedResponse(
              'More than 20 email preferences update requests per minute per user and client IP.',
              60,
              20
            ),
            '500': errorResponse('Failed to update email preferences.'),
            '502': errorResponse(
              'Fallback unsubscribe webhook failed (`code: "PERSIST_FAILED"`).'
            ),
            '503': errorResponse(
              'Preference updates temporarily unavailable while cloud sync rolls out (`code: "SCHEMA_NOT_READY"`).'
            ),
          },
        },
      },
      '/api/v1/rate/email/unsubscribe': {
        get: {
          operationId: 'verifyRateEmailUnsubscribe',
          summary:
            'Mail-scanner safe RFC 8058 unsubscribe redirect for Rate emails',
          description:
            'Verifies the dedicated HMAC-SHA256 `v1.<payloadB64>.<sigB64>` Rate email unsubscribe token (`RATE_EMAIL_UNSUBSCRIBE_SECRET`, signing prefix `rate-email-unsub-v1.`) without mutating state on `GET`. Valid tokens receive a `303 See Other` (`Cache-Control: no-store`) redirect to the localized `/email/unsubscribed` confirmation page with zero email PII in the URL.',
          tags: ['Platform Telemetry'],
          parameters: [
            {
              name: 'token',
              in: 'query',
              required: true,
              description:
                'Non-expiring signed `v1.<payloadB64>.<sigB64>` Rate email unsubscribe token.',
              schema: { type: 'string', maxLength: 2048 },
            },
            {
              name: 'locale',
              in: 'query',
              required: false,
              description:
                'Optional UI locale (`vi`, `en`, or `cs`) for the confirmation page.',
              schema: { type: 'string', enum: ['vi', 'en', 'cs'] },
            },
          ],
          responses: {
            '303': {
              description:
                'Token verified; `Location` points to the confirmation page on the approved Rate origin with `Cache-Control: no-store`.',
              headers: {
                Location: {
                  description: 'Approved confirmation page URL.',
                  schema: {
                    type: 'string',
                    example:
                      'https://rate.vn/vi/email/unsubscribed?token=v1.example.sig',
                  },
                },
              },
            },
            '400': errorResponse(
              'Missing, malformed, or invalid unsubscribe token.'
            ),
            '503': errorResponse(
              'Unsubscribe verification secret is not configured (`code: "UNSUBSCRIBE_BACKEND_UNCONFIGURED"`).'
            ),
          },
        },
        post: {
          operationId: 'unsubscribeRateEmail',
          summary:
            'Execute RFC 8058 one-click unsubscribe or browser confirmation for Rate emails',
          description:
            'Verifies a signed `v1.<payloadB64>.<sigB64>` Rate email unsubscribe token (`RATE_EMAIL_UNSUBSCRIBE_SECRET`), signs a `rate-email-unsub-webhook-v1.` payload (`{ uid, purpose, unsubscribedAt }`), and forwards it to the configured public HTTPS webhook (`RATE_EMAIL_UNSUBSCRIBE_WEBHOOK_URL`). Supports RFC 8058 `List-Unsubscribe=One-Click` form posts and same-origin JSON confirmation requests. Fails closed with `503` when persistence is unconfigured.',
          tags: ['Platform Telemetry'],
          parameters: [
            {
              name: 'token',
              in: 'query',
              required: false,
              description:
                'Signed `v1.<payloadB64>.<sigB64>` token (required for RFC 8058 `List-Unsubscribe=One-Click` form posts).',
              schema: { type: 'string', maxLength: 2048 },
            },
          ],
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['token'],
                  properties: {
                    token: {
                      type: 'string',
                      maxLength: 2048,
                    },
                  },
                },
              },
              'application/x-www-form-urlencoded': {
                schema: {
                  type: 'object',
                  required: ['List-Unsubscribe'],
                  properties: {
                    'List-Unsubscribe': {
                      type: 'string',
                      enum: ['One-Click'],
                    },
                  },
                },
              },
              'multipart/form-data': {
                schema: {
                  type: 'object',
                  required: ['List-Unsubscribe'],
                  properties: {
                    'List-Unsubscribe': {
                      type: 'string',
                      enum: ['One-Click'],
                    },
                  },
                },
              },
            },
          },
          responses: {
            '200': {
              description:
                'Unsubscribe preference persisted (`Cache-Control: no-store`).',
              content: jsonBody({
                type: 'object',
                required: ['ok', 'unsubscribed', 'purpose'],
                properties: {
                  ok: { type: 'boolean', example: true },
                  unsubscribed: { type: 'boolean', example: true },
                  purpose: {
                    type: 'string',
                    enum: ['onboarding', 'marketing'],
                  },
                },
              }),
            },
            '400': errorResponse(
              'Missing/invalid/mismatched token or malformed request body.'
            ),
            '403': errorResponse(
              'Cross-site request rejected (`code: "CROSS_SITE"`).'
            ),
            '413': errorResponse(
              'Request body exceeds 4,096 bytes (`code: "PAYLOAD_TOO_LARGE"`).'
            ),
            '429': rateLimitedResponse(
              'More than 120 unsubscribe requests per minute from this client IP (`RateLimit-Limit: 120`, `RateLimit-Policy: 120;w=60`) or 20 per minute per account (`RateLimit-Limit: 20`, `RateLimit-Policy: 20;w=60`).',
              60,
              20
            ),
            '502': errorResponse(
              'Unsubscribe persistence webhook failed (`code: "PERSIST_FAILED"`).'
            ),
            '503': errorResponse(
              'Unsubscribe verification or persistence webhook is not configured (`code: "UNSUBSCRIBE_BACKEND_UNCONFIGURED"`).'
            ),
          },
        },
      },
      '/api/v1/rate/watchlist/intent-parse': {
        post: {
          operationId: 'parseWatchlistShoppingIntent',
          summary:
            'Parse a natural-language shopping goal into deterministic typed criteria',
          description:
            'Deterministically parses a Vietnamese (`vi`) or English (`en`) natural-language shopping goal (up to 300 characters, VND budgets only) into typed `ShoppingIntentCriteria` and localized `summaryChips` at zero LLM token cost. Restricted to allowed Rate web origins when `Origin` is sent, and rate-limited to 60 requests per minute per client IP. Always responds with `Cache-Control: no-store`.',
          tags: ['Comparison & Watchlist'],
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['query'],
                  properties: {
                    query: {
                      type: 'string',
                      minLength: 1,
                      maxLength: 300,
                      description:
                        'Natural-language shopping intent query in Vietnamese or English.',
                      example:
                        'Tim laptop duoi 25 trieu, RAM it nhat 32GB, gian hang uy tin, gia giam that',
                    },
                    locale: {
                      type: 'string',
                      enum: ['vi', 'en'],
                      default: 'vi',
                      description:
                        'Locale used to format `summaryChips` labels (`vi` or `en`).',
                    },
                  },
                },
              },
            },
          },
          responses: {
            '200': {
              description:
                'Parsed `ShoppingIntentCriteria` and localized summary chips (`Cache-Control: no-store`; omits `X-Rate-Data-Freshness`).',
              headers: {
                'Cache-Control': INTENT_NO_STORE_CACHE_CONTROL_HEADER,
                Vary: ORIGIN_VARY_HEADER,
                'X-Content-Type-Options': X_CONTENT_TYPE_OPTIONS_HEADER,
                'RateLimit-Limit': {
                  description:
                    'Maximum shopping intent parse requests permitted per minute from this client IP (per-instance sliding window).',
                  schema: { type: 'integer', example: 60 },
                },
                'RateLimit-Remaining': {
                  description:
                    'Remaining shopping intent parse requests in the active 60s window.',
                  schema: { type: 'integer', example: 59 },
                },
                'RateLimit-Reset': {
                  description:
                    'Seconds until the active 60s rate-limit window resets.',
                  schema: { type: 'integer', example: 60 },
                },
                'RateLimit-Policy': {
                  description:
                    'Structured RFC RateLimit-Policy header advertising the 60 req/min quota and window duration in seconds.',
                  schema: { type: 'string', example: '60;w=60' },
                },
                'Access-Control-Expose-Headers': {
                  description:
                    'Response headers readable by cross-origin browser clients (`intent-parse` omits `X-Rate-Data-Freshness`).',
                  schema: {
                    type: 'string',
                    example: INTENT_PARSE_EXPOSE_HEADERS,
                  },
                },
              },
              content: jsonBody({
                type: 'object',
                required: ['ok', 'data'],
                properties: {
                  ok: { type: 'boolean', example: true },
                  data: {
                    type: 'object',
                    required: ['query', 'locale', 'criteria', 'summaryChips'],
                    properties: {
                      query: { type: 'string' },
                      locale: {
                        type: 'string',
                        enum: ['vi', 'en'],
                      },
                      criteria: {
                        $ref: '#/components/schemas/ShoppingIntentCriteria',
                      },
                      summaryChips: {
                        type: 'array',
                        items: {
                          $ref: '#/components/schemas/ShoppingIntentSummaryChip',
                        },
                      },
                    },
                  },
                },
              }),
            },
            '400': intentErrorResponse(
              'Malformed JSON body, empty or overlong `query`, unsupported non-VND currency, or unsupported `locale`.',
              false,
              { rateLimit: { limit: 60, remaining: 59 } }
            ),
            '403': intentErrorResponse(
              'Cross-origin browser request from an untrusted `Origin` (`code: "ORIGIN_NOT_ALLOWED"`).',
              false
            ),
            '413': intentErrorResponse(
              'Request body exceeds 8,192 bytes (`code: "PAYLOAD_TOO_LARGE"`).',
              false,
              { rateLimit: { limit: 60, remaining: 59 } }
            ),
            '429': intentRateLimitedResponse(
              'More than 60 shopping intent parse requests per minute from this client IP.',
              false,
              60
            ),
            '500': intentErrorResponse(
              'Internal error while parsing shopping intent (`code: "INTERNAL_ERROR"` on `OPTIONS` preflight 500 and both inner and outer-catch `POST` 500 responses).',
              false,
              {
                rateLimit: {
                  limit: 60,
                  remaining: 59,
                  note: 'Omitted on `OPTIONS` 500 and outer-catch fallback `POST` 500 responses.',
                },
              }
            ),
          },
        },
      },
      '/api/v1/rate/watchlist/intent-match': {
        post: {
          operationId: 'matchWatchlistShoppingIntent',
          summary:
            'Match typed shopping intent criteria against the live Rate catalog at zero token cost',
          description:
            'Validates `ShoppingIntentCriteria` and executes zero-token live matching across Rate master products, 22-platform store offers, DOSafe merchant trust badges, community bait-price warnings, and Deal Radar genuine-deal verdicts under a bounded cached read budget (at most 2 cached master-product reads of 500 + 100 rows, 1 cached category map read, 1 cached item-link batch read, and at most 12 cached per-master offer lookups). Returns ranked matches with 5-star ratings (`ratingStars5`, `buyerStars5`, `expertStars5`), lowest verified in-stock price, canonical product URL, and real offer observation freshness in `X-Rate-Data-Freshness`. Restricted to allowed Rate web origins when `Origin` is sent, and gated by a 20/minute per-client limit plus a 240/minute shared Runtime Cache budget (or 60/minute degraded single-instance cap when unconfigured locally; fails closed with HTTP 503 if a configured quota store or live offer store is unavailable). Always responds with `Cache-Control: no-store`.',
          tags: ['Comparison & Watchlist'],
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['criteria'],
                  properties: {
                    criteria: {
                      $ref: '#/components/schemas/ShoppingIntentCriteriaInput',
                    },
                    locale: {
                      type: 'string',
                      enum: ['vi', 'en'],
                      default: 'vi',
                      description:
                        'Display locale for `displayName`, `summaryChips`, and `matchedTags`.',
                    },
                    limit: {
                      type: 'integer',
                      minimum: 1,
                      maximum: 20,
                      default: 8,
                      description:
                        'Maximum number of ranked matches to return.',
                    },
                  },
                },
              },
            },
          },
          responses: {
            '200': {
              description:
                'Ranked live catalog matches with 5-star ratings, merchant trust metadata, and Deal Radar verdicts.',
              headers: {
                [DATA_FRESHNESS_HEADER]: RATE_DATA_FRESHNESS_HEADER_SPEC,
                'Cache-Control': INTENT_NO_STORE_CACHE_CONTROL_HEADER,
                Vary: ORIGIN_VARY_HEADER,
                'X-Content-Type-Options': X_CONTENT_TYPE_OPTIONS_HEADER,
                'RateLimit-Limit': {
                  description:
                    'Maximum shopping intent match requests permitted per minute from this client IP.',
                  schema: { type: 'integer', example: 20 },
                },
                'RateLimit-Remaining': {
                  description:
                    'Remaining shopping intent match requests in the active 60s client window.',
                  schema: { type: 'integer', example: 19 },
                },
                'RateLimit-Reset': {
                  description:
                    'Seconds until the active 60s client rate-limit window resets.',
                  schema: { type: 'integer', example: 60 },
                },
                'RateLimit-Policy': {
                  description:
                    'Structured RFC RateLimit-Policy header advertising the 20 req/min client quota and window duration in seconds.',
                  schema: { type: 'string', example: '20;w=60' },
                },
                'Access-Control-Expose-Headers': {
                  description:
                    'Response headers readable by cross-origin browser clients.',
                  schema: {
                    type: 'string',
                    example: INTENT_FRESHNESS_EXPOSE_HEADERS,
                  },
                },
              },
              content: jsonBody({
                type: 'object',
                required: ['ok', 'data'],
                properties: {
                  ok: { type: 'boolean', example: true },
                  data: {
                    type: 'object',
                    required: [
                      'locale',
                      'criteria',
                      'summaryChips',
                      'totalCandidatesScanned',
                      'count',
                      'matches',
                      'freshness',
                    ],
                    properties: {
                      locale: {
                        type: 'string',
                        enum: ['vi', 'en'],
                      },
                      criteria: {
                        $ref: '#/components/schemas/ShoppingIntentCriteria',
                      },
                      summaryChips: {
                        type: 'array',
                        items: {
                          $ref: '#/components/schemas/ShoppingIntentSummaryChip',
                        },
                      },
                      totalCandidatesScanned: {
                        type: 'integer',
                        minimum: 0,
                      },
                      count: {
                        type: 'integer',
                        minimum: 0,
                      },
                      matches: {
                        type: 'array',
                        items: {
                          $ref: '#/components/schemas/ShoppingIntentMatchItem',
                        },
                      },
                      freshness: {
                        type: 'string',
                      },
                    },
                  },
                },
              }),
            },
            '400': intentErrorResponse(
              'Malformed JSON body, empty criteria object, out-of-range numeric bounds, or non-retail `categorySlug`.',
              true,
              { rateLimit: { limit: 20, remaining: 19 } }
            ),
            '403': intentErrorResponse(
              'Cross-origin browser request from an untrusted `Origin` (`code: "ORIGIN_NOT_ALLOWED"`).',
              true
            ),
            '413': intentErrorResponse(
              'Request body exceeds 16,384 bytes (`code: "PAYLOAD_TOO_LARGE"`).',
              true,
              { rateLimit: { limit: 20, remaining: 19 } }
            ),
            '429': intentRateLimitedResponse(
              'More than 20 shopping intent match requests per minute from this client IP (`RateLimit-Policy: 20;w=60`), 240 per minute across the shared deployment budget, or 60 per minute on a degraded single instance. Deployment-scope 429 denials omit `RateLimit-Limit`, `RateLimit-Remaining`, `RateLimit-Reset`, and `RateLimit-Policy`, expose `Retry-After, X-Rate-Data-Freshness` only, and return the neutral `error` message "Shopping intent matching is temporarily at deployment capacity. Please retry shortly." (no `scope` field is returned in the JSON body or headers). Always returns `Cache-Control: no-store`, `Vary: Origin`, and `X-Rate-Data-Freshness: unknown`.',
              true,
              20,
              { deploymentScopedOmission: true }
            ),
            '500': intentErrorResponse(
              'Internal error while matching shopping intent against catalog (`code: "INTERNAL_ERROR"` on `OPTIONS` preflight 500 and both inner (`jsonApiError`) and outer (`NextResponse.json`) `POST` 500 paths).',
              true,
              {
                rateLimit: {
                  limit: 20,
                  remaining: 19,
                  note: 'Pre-charge errors and outer `POST` catch emit static policy headers (`20/20/60/20;w=60`, never `120;w=60`). Omitted on `OPTIONS` 500.',
                },
              }
            ),
            '503': intentErrorResponse(
              'Configured shared quota store or live catalog/offer store is temporarily unavailable.',
              true,
              {
                rateLimit: {
                  limit: 20,
                  remaining: 19,
                  note: 'Pre-charge errors and outer `POST` catch emit static policy headers (`20/20/60/20;w=60`, never `120;w=60`).',
                },
                extraHeaders: {
                  'Retry-After': {
                    description:
                      'Seconds to wait before retrying (clamped positive integer on quota-store 503s, defaulting to `5`; outer `POST` catch 503 and data-unavailable 503 always emit `Retry-After: 5`).',
                    schema: { type: 'integer', example: 5 },
                  },
                },
              }
            ),
          },
        },
      },
      '/api/v1/rate/watchlist/intent-check': {
        post: {
          operationId: 'checkWatchlistShoppingIntents',
          summary:
            'Batch-check up to 5 saved shopping intents against the live Rate catalog at zero token cost',
          description:
            'Evaluates 1 to 5 saved `ShoppingIntentCriteria` items in one bounded batch request at zero LLM token cost, reusing `matchShoppingIntent` with shared per-request memoized catalog reads and bounded concurrency (`2`). Returns ranked top matches (5-star ratings only) plus a deterministic `dealSignature` (`v1:<24-hex>`) per intent so clients can detect newly matched products and verified price drops. Restricted to allowed Rate web origins when `Origin` is sent, bounded to a 32,768-byte JSON body, and accounted per evaluated intent against the shared 20/minute per-client limit and 240/minute deployment Runtime Cache budget (or 60/minute degraded single-instance cap; fails closed with HTTP 503 if a configured quota store or live offer store is unavailable). Always responds with `Cache-Control: no-store` and `X-Rate-Data-Freshness`.',
          tags: ['Comparison & Watchlist'],
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['intents'],
                  properties: {
                    intents: {
                      type: 'array',
                      minItems: 1,
                      maxItems: 5,
                      description:
                        '1 to 5 saved shopping intent items to evaluate against the live catalog.',
                      items: {
                        $ref: '#/components/schemas/ShoppingIntentCheckItemInput',
                      },
                    },
                    locale: {
                      type: 'string',
                      enum: ['vi', 'en'],
                      default: 'vi',
                      description:
                        'Display locale for `displayName`, `summaryChips`, and `matchedTags`.',
                    },
                    limit: {
                      type: 'integer',
                      minimum: 1,
                      maximum: 8,
                      default: 6,
                      description:
                        'Maximum number of ranked matches to return per intent.',
                    },
                  },
                },
              },
            },
          },
          responses: {
            '200': {
              description:
                'Batch match results and deterministic deal signatures for each evaluated shopping intent (`Cache-Control: no-store`). Enforces both a `60/min` per-instance ingress burst limit and a `20/min` client match-unit quota; `200` `RateLimit-*` headers reflect the `20/min` client match-unit quota.',
              headers: {
                [DATA_FRESHNESS_HEADER]: RATE_DATA_FRESHNESS_HEADER_SPEC,
                'Cache-Control': INTENT_NO_STORE_CACHE_CONTROL_HEADER,
                Vary: ORIGIN_VARY_HEADER,
                'X-Content-Type-Options': X_CONTENT_TYPE_OPTIONS_HEADER,
                'RateLimit-Limit': {
                  description:
                    'Maximum shopping intent match units permitted per minute from this client IP (`20/min` client quota; a separate `60/min` per-instance ingress burst limit is also enforced before body validation).',
                  schema: { type: 'integer', example: 20 },
                },
                'RateLimit-Remaining': {
                  description:
                    'Remaining shopping intent match units in the active 60s client window (charged 1 unit per evaluated intent).',
                  schema: { type: 'integer', example: 19 },
                },
                'RateLimit-Reset': {
                  description:
                    'Seconds until the active 60s client match-unit window resets.',
                  schema: { type: 'integer', example: 60 },
                },
                'RateLimit-Policy': {
                  description:
                    'Structured RFC RateLimit-Policy header advertising the `20/min` client match-unit quota (`20;w=60`); `60;w=60` is emitted only on separate per-instance ingress-scope 429 denials.',
                  schema: { type: 'string', example: '20;w=60' },
                },
                'Access-Control-Expose-Headers': {
                  description:
                    'Response headers readable by cross-origin browser clients.',
                  schema: {
                    type: 'string',
                    example: INTENT_FRESHNESS_EXPOSE_HEADERS,
                  },
                },
              },
              content: jsonBody({
                type: 'object',
                required: ['ok', 'data'],
                properties: {
                  ok: { type: 'boolean', example: true },
                  data: {
                    type: 'object',
                    required: [
                      'locale',
                      'count',
                      'checkedAt',
                      'results',
                      'freshness',
                    ],
                    properties: {
                      locale: {
                        type: 'string',
                        enum: ['vi', 'en'],
                      },
                      count: {
                        type: 'integer',
                        minimum: 1,
                        maximum: 5,
                      },
                      checkedAt: {
                        type: 'string',
                        format: 'date-time',
                      },
                      results: {
                        type: 'array',
                        minItems: 1,
                        maxItems: 5,
                        items: {
                          $ref: '#/components/schemas/ShoppingIntentCheckResultItem',
                        },
                      },
                      freshness: {
                        type: 'string',
                      },
                    },
                  },
                },
              }),
            },
            '400': intentErrorResponse(
              'Malformed JSON body, empty or >5 `intents` array, duplicate intent IDs, empty criteria object, out-of-range numeric bounds, or non-retail `categorySlug`.',
              true,
              {
                rateLimit: {
                  limit: 20,
                  remaining: 20,
                  note: 'Pre-charge errors emit static policy headers (`20/20/60/20;w=60`).',
                },
              }
            ),
            '403': intentErrorResponse(
              'Cross-origin browser request from an untrusted `Origin` (`code: "ORIGIN_NOT_ALLOWED"`).',
              true
            ),
            '413': intentErrorResponse(
              'Request body exceeds 32,768 bytes (`code: "PAYLOAD_TOO_LARGE"`).',
              true,
              {
                rateLimit: {
                  limit: 20,
                  remaining: 20,
                  note: 'Pre-charge errors emit static policy headers (`20/20/60/20;w=60`).',
                },
              }
            ),
            '429': intentRateLimitedResponse(
              'More than 20 shopping intent match units per minute from this client IP (`RateLimit-Policy: 20;w=60`), more than 60 check requests per minute at the separate per-instance ingress burst limit (`RateLimit-Policy: 60;w=60`), 240 per minute across the shared deployment budget, or 60 per minute on a degraded single instance. Deployment-scope 429 denials omit `RateLimit-Limit`, `RateLimit-Remaining`, `RateLimit-Reset`, and `RateLimit-Policy`, expose `Retry-After, X-Rate-Data-Freshness` only, and return the neutral `error` message "Shopping intent checking is temporarily at deployment capacity. Please retry shortly." (no `scope` field is returned in the JSON body or headers). Always returns `Cache-Control: no-store`, `Vary: Origin`, and `X-Rate-Data-Freshness: unknown`.',
              true,
              20,
              { deploymentScopedOmission: true, includesIngressScope: true }
            ),
            '500': intentErrorResponse(
              'Internal error while batch-checking shopping intents against catalog (`code: "INTERNAL_ERROR"` on `OPTIONS` preflight 500 and both inner (`jsonApiError`) and outer (`NextResponse.json`) `POST` 500 paths).',
              true,
              {
                rateLimit: {
                  limit: 20,
                  remaining: 20,
                  note: 'Pre-charge errors and outer `POST` catch emit static policy headers (`20/20/60/20;w=60`, never `120;w=60`). Omitted on `OPTIONS` 500.',
                },
              }
            ),
            '503': intentErrorResponse(
              'Configured shared quota store or live catalog/offer store is temporarily unavailable.',
              true,
              {
                rateLimit: {
                  limit: 20,
                  remaining: 20,
                  note: 'Pre-charge errors and outer `POST` catch emit static policy headers (`20/20/60/20;w=60`, never `120;w=60`).',
                },
                extraHeaders: {
                  'Retry-After': {
                    description:
                      'Seconds to wait before retrying (clamped positive integer on quota-store 503s, defaulting to `5`; outer `POST` catch 503 and data-unavailable 503 always emit `Retry-After: 5`).',
                    schema: { type: 'integer', example: 5 },
                  },
                },
              }
            ),
          },
        },
      },
      '/api/v1/rate/combo-cart': {
        get: {
          operationId: 'optimizeComboCart',
          summary:
            'Solve single-store and bounded multi-store combo cart plans for 2 to 5 products',
          description:
            'Resolves 2 to 5 distinct master product or Item slugs (requiring explicit size selection for retired variant slugs), filters out unavailable, bait-priced, untrusted (failing closed on null `risk_score` when `minTrust > 0`), and non-Official offers (when `officialOnly=1`), and computes Plan A (`singleStoreBest`: exact lowest-cost single store carrying all items) alongside Plan B (`multiStoreOptimal`: bounded branch-and-bound optimal split across at most `maxStores` stores including `shippingVnd` per distinct store order). For tractability, Plan B searches at most 14 candidate stores per item (union of top 8 cheapest stores plus multi-item stores) and stops at 50,000 search nodes; `diagnostics.candidateTrimmed`, `diagnostics.nodeCapReached`, and `diagnostics.searchComplete` indicate whether the returned Plan B (or `null`) is exhaustive or bounded. Also evaluates live `verified_safe` merchant trust badges backed by merchant-wide discount audits (`auditScope: "merchant_wide"` vs `"cart_only_unverified"` when unavailable), without unbacked historical claims. Limited to 60 requests per minute per client IP.',
          tags: ['Comparison & Watchlist'],
          parameters: [
            {
              name: 'items',
              in: 'query',
              required: true,
              description:
                'Comma-separated list of 2 to 5 unique valid product or Item slugs (e.g. `apple-iphone-16-128gb,apple-airpods-pro-2-usb-c`).',
              schema: { type: 'string', maxLength: 1000 },
            },
            {
              name: 'officialOnly',
              in: 'query',
              required: false,
              description:
                'Restrict candidate offers strictly to Official Mall / authorized stores (`0` or `1`, default `0`).',
              schema: { type: 'string', enum: ['0', '1'], default: '0' },
            },
            {
              name: 'minTrust',
              in: 'query',
              required: false,
              description:
                'Minimum merchant trust score (`0..100`, default `80`), mapped to `risk_score <= 100 - minTrust` (failing closed on `null` `risk_score` when `minTrust > 0`), and when known also requiring `pricing_risk_score <= 100 - minTrust` while excluding offers with `bait_price_warning`.',
              schema: { type: 'number', default: 80 },
            },
            {
              name: 'maxStores',
              in: 'query',
              required: false,
              description:
                'Maximum number of distinct stores allowed in `multiStoreOptimal` (`1..5`, default `3`).',
              schema: { type: 'integer', default: 3 },
            },
            {
              name: 'shippingVnd',
              in: 'query',
              required: false,
              description:
                'Estimated shipping cost in VND per distinct store order (`0..500000`, default `0`).',
              schema: { type: 'integer', default: 0 },
            },
            DISPLAY_LOCALE_PARAM,
          ],
          responses: {
            '200': {
              description:
                'Exact single-store and multi-store combo plans, savings metrics, per-item diagnostics, and live merchant trust badges.',
              headers: {
                'Cache-Control': publicCacheControlHeader(
                  'public, s-maxage=60, stale-while-revalidate=300',
                  {
                    degradedReason:
                      'Item slug or compare-pin resolution, or auxiliary item category-slug reads degrade while resolving combo Item links',
                  }
                ),
                'X-Content-Type-Options': {
                  description: 'Prevents MIME sniffing (`nosniff`).',
                  schema: { type: 'string', example: 'nosniff' },
                },
                [DATA_FRESHNESS_HEADER]: RATE_DATA_FRESHNESS_HEADER_SPEC,
                'RateLimit-Limit': {
                  description:
                    'Maximum requests permitted in the active 60s window (static policy value emitted on both healthy cacheable and degraded `no-store` 200 responses).',
                  schema: { type: 'integer', example: 60 },
                },
                'RateLimit-Remaining': {
                  description:
                    'Static policy limit (60) emitted on both healthy cacheable and degraded `no-store` 200 responses.',
                  schema: { type: 'integer', example: 60 },
                },
                'RateLimit-Reset': {
                  description:
                    'Static policy window duration in seconds (60) emitted on both healthy cacheable and degraded `no-store` 200 responses.',
                  schema: { type: 'integer', example: 60 },
                },
                'RateLimit-Policy': {
                  description:
                    'Structured RFC RateLimit-Policy header advertising the 60 req/min quota and window duration in seconds.',
                  schema: { type: 'string', example: '60;w=60' },
                },
                'Access-Control-Expose-Headers': {
                  description:
                    'Response headers readable by cross-origin browser clients.',
                  schema: {
                    type: 'string',
                    example: PUBLIC_API_BASE_EXPOSE_HEADERS,
                  },
                },
              },
              content: jsonBody({
                type: 'object',
                required: ['ok', 'data'],
                properties: {
                  ok: { type: 'boolean', example: true },
                  data: {
                    type: 'object',
                    required: [
                      'query',
                      'items',
                      'missingSlugs',
                      'singleStoreBest',
                      'multiStoreOptimal',
                      'savingsVsSingleStoreVnd',
                      'savingsVsSingleStorePct',
                      'cheapestPerItemSubtotalVnd',
                      'uncoveredSlugs',
                      'merchantBadges',
                      'diagnostics',
                    ],
                    properties: {
                      query: {
                        type: 'object',
                        properties: {
                          items: { type: 'array', items: { type: 'string' } },
                          officialOnly: { type: 'boolean' },
                          minTrust: { type: 'number' },
                          maxStores: { type: 'integer' },
                          shippingVnd: { type: 'integer' },
                          locale: {
                            type: 'string',
                            enum: ['vi', 'en'],
                          },
                        },
                      },
                      items: {
                        type: 'array',
                        items: {
                          type: 'object',
                          properties: {
                            requestedSlug: { type: 'string' },
                            resolvedSlug: { type: ['string', 'null'] },
                            itemSlug: { type: ['string', 'null'] },
                            masterProductId: {
                              type: ['string', 'null'],
                              format: 'uuid',
                            },
                            name: { type: 'string' },
                            display_name: DISPLAY_NAME_SCHEMA,
                            brand: { type: ['string', 'null'] },
                            categorySlug: { type: ['string', 'null'] },
                            productHref: { type: ['string', 'null'] },
                            sizeRequired: { type: 'boolean' },
                            retiredVariant: { type: 'boolean' },
                            found: { type: 'boolean' },
                            offerCount: { type: 'integer' },
                            dealRadar: {
                              anyOf: [RADAR_REF, { type: 'null' }],
                            },
                          },
                        },
                      },
                      missingSlugs: {
                        type: 'array',
                        items: { type: 'string' },
                      },
                      singleStoreBest: {
                        anyOf: [
                          { $ref: '#/components/schemas/ComboCartPlan' },
                          { type: 'null' },
                        ],
                      },
                      multiStoreOptimal: {
                        anyOf: [
                          { $ref: '#/components/schemas/ComboCartPlan' },
                          { type: 'null' },
                        ],
                      },
                      savingsVsSingleStoreVnd: { type: 'integer' },
                      savingsVsSingleStorePct: { type: 'number' },
                      cheapestPerItemSubtotalVnd: {
                        type: ['integer', 'null'],
                      },
                      uncoveredSlugs: {
                        type: 'array',
                        items: { type: 'string' },
                      },
                      merchantBadges: {
                        type: 'array',
                        items: {
                          $ref: '#/components/schemas/MerchantTrustBadge',
                        },
                      },
                      diagnostics: {
                        type: 'object',
                        additionalProperties: true,
                        properties: {
                          itemCount: { type: 'integer' },
                          maxStores: { type: 'integer' },
                          minTrust: { type: 'number' },
                          officialOnly: { type: 'boolean' },
                          shippingVndPerOrder: { type: 'integer' },
                          searchNodesVisited: { type: 'integer' },
                          maxSearchNodes: { type: 'integer' },
                          nodeCapReached: { type: 'boolean' },
                          candidateCapPerItem: { type: 'integer' },
                          candidateTrimmed: { type: 'boolean' },
                          searchComplete: {
                            type: 'boolean',
                            description:
                              'True only when neither per-item candidate trimming nor the 50,000-node cap truncated Plan B search.',
                          },
                          itemDiagnostics: {
                            type: 'array',
                            items: {
                              $ref: '#/components/schemas/ComboCartItemDiagnostic',
                            },
                          },
                        },
                      },
                    },
                  },
                },
              }),
            },
            '400': publicNoStoreErrorResponse(
              'Invalid `items`, `officialOnly`, `minTrust`, `maxStores`, `shippingVnd`, duplicate resolved products, or oversized/malformed request URL (over 8,192 characters, over 64 query parameters, containing control characters or lone surrogates, protocol-relative, or malformed; `code: "INVALID_QUERY"`).'
            ),
            '429': publicRateLimitedResponse(
              'More than 60 combo-cart requests per minute from this client IP.',
              60,
              60,
              { includePublicErrorHeaders: true }
            ),
            '500': publicNoStoreErrorResponse('Failed to optimize combo cart.'),
            '503': publicNoStoreErrorResponse(
              'Combo cart optimization is temporarily unavailable due to an upstream catalog or offer read outage (`code: "SERVICE_UNAVAILABLE"`, `Cache-Control: no-store`, `X-Content-Type-Options: nosniff`).'
            ),
          },
        },
      },
      '/api/v1/rate/lookup': {
        get: {
          operationId: 'lookupEcommerceUrlOrQuery',
          summary:
            'Parse e-commerce URL or model query and match against master products & merchants',
          description:
            'Extracts platform, shopId, itemId, or model keywords from an e-commerce URL or query string and returns the matched master product, merchant trust profile, and the product-level Deal Radar signal (`data.radarSignal`, null when no product matched). One of `q` or `url` is required. Limited to 30 requests per minute per client IP (shared with `/inspect`, counted on each server instance); past it the answer is 429 with `Retry-After`.',
          tags: ['URL Inspector & Extension MV3'],
          parameters: [
            {
              name: 'q',
              in: 'query',
              required: false,
              description:
                'E-commerce product URL or model search query (e.g. https://shopee.vn/product/88201679/27110898667). One of `q` or `url` is required.',
              schema: { type: 'string' },
            },
            {
              name: 'url',
              in: 'query',
              required: false,
              description:
                'Alternative to `q`: an e-commerce product or shop URL. Read only when `q` is absent.',
              schema: { type: 'string' },
            },
            {
              name: 'format',
              in: 'query',
              required: false,
              description:
                'Optional response format override. Set to `opensearch` (case-insensitive) to return an OpenSearch 1.1 Suggestion JSON array (`[query, titles, descriptions, urls]`) with `Content-Type: application/x-suggestions+json; charset=utf-8` and HTTP 200 even when `q` and `url` are omitted (`["", [], [], []]`). When omitted, returns the standard JSON envelope.',
              schema: {
                type: 'string',
                enum: ['opensearch'],
              },
            },
            DISPLAY_LOCALE_PARAM,
          ],
          responses: {
            '200': {
              description:
                'Parsed URL metadata, matched master product, offers, merchant audit summary, and `data.radarSignal` (`application/json`), or an OpenSearch 1.1 Suggestion tuple `[query, titles, descriptions, urls]` (`application/x-suggestions+json`) when `?format=opensearch` is passed.',
              headers: {
                'Cache-Control': publicCacheControlHeader(
                  'public, s-maxage=30, stale-while-revalidate=120'
                ),
                'X-Content-Type-Options': X_CONTENT_TYPE_OPTIONS_HEADER,
                [DATA_FRESHNESS_HEADER]: RATE_DATA_FRESHNESS_HEADER_SPEC,
                'RateLimit-Limit': {
                  description:
                    'Maximum requests permitted in the active 60s window (static policy value emitted on all 200 responses, including OpenSearch suggestions; active per-caller counters are emitted on 400/429/500/503 error responses when the rate-limit check ran).',
                  schema: { type: 'integer', example: 30 },
                },
                'RateLimit-Remaining': {
                  description:
                    'Static policy limit (30) emitted on all 200 responses (the request still consumes the shared 30 req/min quota, but the live remaining count is not reported on 200; active per-caller counters are emitted on 400/429/500/503 error responses when the rate-limit check ran).',
                  schema: { type: 'integer', example: 30 },
                },
                'RateLimit-Reset': {
                  description:
                    'Static policy window duration in seconds (60) emitted on all 200 responses.',
                  schema: { type: 'integer', example: 60 },
                },
                'RateLimit-Policy': {
                  description:
                    'Structured RFC RateLimit-Policy header advertising the shared 30 req/min quota and window duration in seconds (`30;w=60`).',
                  schema: { type: 'string', example: '30;w=60' },
                },
                'Access-Control-Expose-Headers': {
                  description:
                    'Response headers readable by cross-origin browser clients.',
                  schema: {
                    type: 'string',
                    example: PUBLIC_API_BASE_EXPOSE_HEADERS,
                  },
                },
              },
              content: {
                'application/json': {
                  schema: {
                    type: 'object',
                    properties: {
                      ok: { type: 'boolean', example: true },
                      data: { $ref: '#/components/schemas/InspectionResult' },
                    },
                  },
                },
                'application/x-suggestions+json': {
                  schema: {
                    type: 'array',
                    description:
                      'OpenSearch 1.1 Suggestion tuple `[query, titles, descriptions, urls]` returned when `?format=opensearch` is passed (empty or omitted `q`/`url` returns `["", [], [], []]`).',
                    minItems: 4,
                    maxItems: 4,
                    items: false,
                    prefixItems: [
                      {
                        type: 'string',
                        maxLength: 256,
                        description:
                          'Sanitized echoed query string (empty string when `q` and `url` are omitted or whitespace-only).',
                      },
                      {
                        type: 'array',
                        maxItems: 10,
                        items: {
                          type: 'string',
                          maxLength: 160,
                        },
                        description:
                          'Completion titles (product display names or merchant shop names).',
                      },
                      {
                        type: 'array',
                        maxItems: 10,
                        items: {
                          type: 'string',
                          maxLength: 180,
                        },
                        description:
                          'Short descriptions aligned by index with completion titles (brand, 5-star rating, or merchant platform and rating).',
                      },
                      {
                        type: 'array',
                        maxItems: 10,
                        items: {
                          type: 'string',
                          format: 'uri',
                        },
                        description:
                          'Canonical `https://rate.vn` destination URLs aligned by index with completion titles.',
                      },
                    ],
                    example: [
                      'iphone 16',
                      ['iPhone 16 Pro Max 256GB'],
                      ['Apple - ★ 4.7/5 (120)'],
                      ['https://rate.vn/smartphones/iphone-16-pro-max-256gb'],
                    ],
                  },
                },
              },
            },
            '400': publicNoStoreErrorResponse(
              'Neither `q` nor `url` was given.'
            ),
            '429': inspectRateLimitedResponse(),
            '500': publicNoStoreErrorResponse(
              'Unexpected server or database error while looking up product or merchant.'
            ),
            '503': publicNoStoreErrorResponse(
              'Rate lookup service is temporarily unavailable because the primary catalog read failed or the Supabase client is unavailable.'
            ),
          },
        },
      },
      '/api/v1/rate/origin-evidence/{uid}': {
        get: {
          operationId: 'getProductOriginEvidenceBundle',
          summary:
            'Fetch immutable RFC 8785 (JCS) canonical evidence bundle for a DOS Chain product origin attestation',
          description:
            'Returns the exact stored RFC 8785 (JCS) canonical UTF-8 JSON evidence bundle for a DOS Chain EAS attestation UID (`0x` + 64 lowercase or uppercase hex characters, with optional `.json` suffix; raw `uid` path parameter bounded to max 128 characters) verbatim without re-serialization. Fail-fast validates request URL bounds before charging the rate limiter (<= 8,192 characters, <= 64 query parameters, `http:`/`https:` scheme, no protocol-relative or backslash prefix, and no ASCII control characters or raw UTF-16 lone surrogates; returning HTTP 400 `INVALID_QUERY` with `Cache-Control: no-store`). Supports optional `?chain=mainnet|testnet` (or `7979`/`3939`), defaulting to DOS Chain Mainnet (`7979`) and returning HTTP 400 (`INVALID_CHAIN_PARAM`) for unknown or duplicate chain values. Limited to 30 requests per minute per client IP (shared with `/lookup`, `/inspect`, and `/origin-lookup`, counted on each server instance; advertises `RateLimit-Policy: 30;w=60` on 200, 400, 404, 429, 500, and 503 responses, and 429 also returns `Retry-After` with `RateLimit-Limit`, `RateLimit-Remaining`, `RateLimit-Reset`, and `Access-Control-Expose-Headers` exposing `RateLimit-Policy`, `Retry-After`, and `X-Rate-Data-Freshness`). Recomputes SHA-256 over the exact response bytes and fails closed with HTTP 500 (`EVIDENCE_INTEGRITY_MISMATCH`) if the stored bytes do not match `evidence_bundle_hash`. Returns HTTP 503 (`SERVICE_UNAVAILABLE`) with `Cache-Control: no-store` when attestation storage or the Supabase client is temporarily unavailable, and returns HTTP 404 (`EVIDENCE_NOT_FOUND`) gracefully when the attestation does not exist or before `rate.product_attestations` rolls out. Every response includes `X-Content-Type-Options: nosniff`. Public evidence bundles contain zero PII (no IMEIs, device serials, user IPs, or 12-digit personal CCCD tax IDs).',
          tags: ['URL Inspector & Extension MV3'],
          parameters: [
            {
              name: 'uid',
              in: 'path',
              required: true,
              description:
                'DOS Chain EAS attestation UID (`0x` + 64 hex characters), optionally suffixed with `.json` (raw path parameter bounded to max 128 characters; over-length, unsafe-key, control-char, lone-surrogate, or malformed values return HTTP 400 `INVALID_ATTESTATION_UID`).',
              schema: {
                type: 'string',
                maxLength: 128,
              },
            },
            {
              name: 'chain',
              in: 'query',
              required: false,
              description:
                'Optional DOS Chain selector (`mainnet` / `7979` or `testnet` / `3939`). Defaults to DOS Chain Mainnet (`7979`). Invalid or duplicate values return HTTP 400 (`INVALID_CHAIN_PARAM`).',
              schema: {
                type: 'string',
                enum: ['mainnet', 'testnet', '7979', '3939'],
                default: 'mainnet',
              },
            },
          ],
          responses: {
            '200': {
              description:
                'Immutable RFC 8785 (JCS) canonical JSON evidence bundle returned verbatim with `Cache-Control: public, max-age=31536000, immutable`, `X-Content-SHA256: 0x<64-hex>`, `X-Content-Type-Options: nosniff`, `RateLimit-Limit: 30`, `RateLimit-Remaining: 30`, `RateLimit-Reset: 60`, `RateLimit-Policy: 30;w=60`, `X-Rate-Data-Freshness` (pinned strictly to the attestation `created_at` ISO-8601 UTC timestamp, or `unknown` when absent or invalid), and `Access-Control-Expose-Headers` (retaining `X-Content-SHA256`).',
              headers: {
                'Cache-Control': {
                  description:
                    'Immutable edge and browser cache policy (`public, max-age=31536000, immutable`) for verified canonical evidence bundles. 400, 429, 500, and 503 responses return `no-store`; 404 responses return `public, s-maxage=60, stale-while-revalidate=120`.',
                  schema: {
                    type: 'string',
                    example: 'public, max-age=31536000, immutable',
                  },
                },
                'X-Content-SHA256': {
                  description:
                    'Lowercase `0x`-prefixed SHA-256 digest computed over the exact UTF-8 RFC 8785 response bytes, matching on-chain `certBundleHash`.',
                  schema: {
                    type: 'string',
                    example:
                      '0x0000000000000000000000000000000000000000000000000000000000000000',
                  },
                },
                'X-Content-Type-Options': {
                  description: 'Prevents MIME sniffing (`nosniff`).',
                  schema: { type: 'string', example: 'nosniff' },
                },
                'RateLimit-Limit': {
                  description:
                    'Static policy limit (`30`) for the shared 30 requests per minute inspect quota.',
                  schema: { type: 'integer', example: 30 },
                },
                'RateLimit-Remaining': {
                  description:
                    'Static policy limit (`30`) emitted on 200 responses (no live per-caller remaining count is reported on 200 responses, though the request still consumes the shared 30 req/min quota).',
                  schema: { type: 'integer', example: 30 },
                },
                'RateLimit-Reset': {
                  description:
                    'Static policy window duration in seconds (`60`) emitted on 200 responses.',
                  schema: { type: 'integer', example: 60 },
                },
                'RateLimit-Policy': {
                  description:
                    'Structured RFC RateLimit-Policy header advertising the shared 30 requests per minute inspect quota (`30;w=60`).',
                  schema: { type: 'string', example: '30;w=60' },
                },
                [DATA_FRESHNESS_HEADER]: RATE_DATA_FRESHNESS_HEADER_SPEC,
                'Access-Control-Expose-Headers': {
                  description:
                    'Response headers readable by cross-origin browser clients, including `X-Content-SHA256`.',
                  schema: {
                    type: 'string',
                    example: `${PUBLIC_API_BASE_EXPOSE_HEADERS}, X-Content-SHA256`,
                  },
                },
              },
              content: jsonBody({
                type: 'object',
                required: [
                  'schema',
                  'masterProductHash',
                  'issuerOrgHash',
                  'gtin14',
                  'originCountry',
                  'verifierTier',
                  'activeCertCount',
                  'verifiedAt',
                  'expirationTime',
                  'certifications',
                ],
                properties: {
                  schema: {
                    type: 'string',
                    enum: ['rate.product.origin.v1'],
                  },
                  masterProductHash: { type: 'string' },
                  issuerOrgHash: { type: 'string' },
                  gtin14: { type: 'string' },
                  originCountry: { type: 'string' },
                  verifierTier: { type: 'integer', enum: [1, 2, 3] },
                  activeCertCount: { type: 'integer', minimum: 1 },
                  verifiedAt: { type: 'integer', minimum: 1 },
                  expirationTime: { type: 'integer', minimum: 1 },
                  certifications: {
                    type: 'array',
                    items: {
                      type: 'object',
                      required: [
                        'certType',
                        'certNumber',
                        'issuingAuthority',
                        'verificationStatus',
                        'provenance',
                      ],
                      properties: {
                        certType: { type: 'string' },
                        certNumber: { type: 'string' },
                        issuingAuthority: { type: 'string' },
                        holderName: { type: 'string' },
                        issuedAt: { type: 'string' },
                        expiresAt: { type: 'string' },
                        officialLookupUrl: { type: 'string' },
                        verificationStatus: { type: 'string' },
                        provenance: { type: 'string' },
                      },
                    },
                  },
                },
              }),
            },
            '400': publicNoStoreErrorResponse(
              'Invalid, oversized, or malformed request URL (over 8,192 characters, over 64 query parameters, protocol-relative or backslash-prefixed, non-`http:`/`https:` scheme, containing ASCII control characters or raw UTF-16 lone surrogates; fail-fast `code: "INVALID_QUERY"` evaluated before charging the rate limit), invalid or over-length (> 128 raw characters) attestation UID format (expected `0x` followed by 64 hex characters with optional `.json` suffix; `code: "INVALID_ATTESTATION_UID"`), or invalid or duplicate `chain` query parameter (expected `mainnet`, `testnet`, `7979`, or `3939`; `code: "INVALID_CHAIN_PARAM"`). Always returned with `Cache-Control: no-store`, `X-Content-Type-Options: nosniff`, and `RateLimit-Policy: 30;w=60`.'
            ),
            '404': errorResponse(
              'Origin evidence bundle not found or attestation storage not provisioned yet (`code: "EVIDENCE_NOT_FOUND"`). Always returned with `X-Content-Type-Options: nosniff`, `RateLimit-Limit: 30`, `RateLimit-Remaining: 30`, `RateLimit-Reset: 60`, `RateLimit-Policy: 30;w=60`, `X-Rate-Data-Freshness: unknown`, and `Access-Control-Expose-Headers` (retaining `X-Content-SHA256`).',
              {
                'Cache-Control': {
                  description:
                    'Short edge cache policy (`public, s-maxage=60, stale-while-revalidate=120`) for missing evidence bundles (accompanied by `X-Content-Type-Options: nosniff`, `RateLimit-Limit: 30`, `RateLimit-Remaining: 30`, `RateLimit-Reset: 60`, `RateLimit-Policy: 30;w=60`, `X-Rate-Data-Freshness: unknown`, and `Access-Control-Expose-Headers`).',
                  schema: {
                    type: 'string',
                    example: 'public, s-maxage=60, stale-while-revalidate=120',
                  },
                },
                'X-Content-Type-Options': {
                  description: 'Prevents MIME sniffing (`nosniff`).',
                  schema: { type: 'string', example: 'nosniff' },
                },
                'RateLimit-Limit': {
                  description:
                    'Static policy limit (`30`) for the shared 30 requests per minute inspect quota.',
                  schema: { type: 'integer', example: 30 },
                },
                'RateLimit-Remaining': {
                  description:
                    'Static policy limit (`30`) emitted on 404 responses (no live per-caller remaining count is reported on 404 responses, though the request still consumes the shared 30 req/min quota).',
                  schema: { type: 'integer', example: 30 },
                },
                'RateLimit-Reset': {
                  description:
                    'Static policy window duration in seconds (`60`) emitted on 404 responses.',
                  schema: { type: 'integer', example: 60 },
                },
                'RateLimit-Policy': {
                  description:
                    'Structured RFC RateLimit-Policy header advertising the shared 30 requests per minute inspect quota (`30;w=60`).',
                  schema: { type: 'string', example: '30;w=60' },
                },
                [DATA_FRESHNESS_HEADER]: {
                  ...RATE_DATA_FRESHNESS_HEADER_SPEC,
                  description:
                    'Freshness timestamp header; always emitted as `unknown` on 404 responses.',
                  schema: { type: 'string', example: 'unknown' },
                },
                'Access-Control-Expose-Headers': {
                  description:
                    'Response headers readable by cross-origin browser clients, including `X-Content-SHA256`.',
                  schema: {
                    type: 'string',
                    example: `${PUBLIC_API_BASE_EXPOSE_HEADERS}, X-Content-SHA256`,
                  },
                },
              }
            ),
            '429': errorResponse(
              'More than 30 requests per minute from this client IP (shared by `/lookup`, `/inspect`, `/origin-lookup`, and `/origin-evidence/{uid}`, counted on each server instance). The body has `code: "RATE_LIMIT_EXCEEDED"`. Always returned with `Cache-Control: no-store`, `X-Content-Type-Options: nosniff`, `Retry-After`, `RateLimit-Limit`, `RateLimit-Remaining`, `RateLimit-Reset`, and `RateLimit-Policy: 30;w=60` (all exposed alongside `X-Rate-Data-Freshness` in `Access-Control-Expose-Headers`).',
              {
                'Cache-Control': NO_STORE_CACHE_CONTROL_HEADER,
                'X-Content-Type-Options': {
                  description: 'Prevents MIME sniffing (`nosniff`).',
                  schema: { type: 'string', example: 'nosniff' },
                },
                'Retry-After': {
                  description: 'Seconds to wait before retrying.',
                  schema: { type: 'integer', example: 60 },
                },
                'RateLimit-Limit': {
                  description:
                    'Maximum requests permitted in the active rate-limit window.',
                  schema: { type: 'integer', example: 30 },
                },
                'RateLimit-Remaining': {
                  description:
                    'Remaining requests in the active rate-limit window (0 on 429).',
                  schema: { type: 'integer', example: 0 },
                },
                'RateLimit-Reset': {
                  description:
                    'Seconds until the active rate-limit window resets.',
                  schema: { type: 'integer', example: 60 },
                },
                'RateLimit-Policy': {
                  description:
                    'Structured RFC RateLimit-Policy header advertising the shared 30 requests per minute inspect quota (`30;w=60`).',
                  schema: { type: 'string', example: '30;w=60' },
                },
                [DATA_FRESHNESS_HEADER]: {
                  ...RATE_DATA_FRESHNESS_HEADER_SPEC,
                  description:
                    'Freshness timestamp header; always emitted as `unknown` on 429 responses.',
                  schema: { type: 'string', example: 'unknown' },
                },
                'Access-Control-Expose-Headers': {
                  description:
                    'Exposes retry, rate-limit, and freshness response headers to browser clients.',
                  schema: {
                    type: 'string',
                    example:
                      'Retry-After, RateLimit-Limit, RateLimit-Remaining, RateLimit-Reset, RateLimit-Policy, X-Rate-Data-Freshness',
                  },
                },
              }
            ),
            '500': publicNoStoreErrorResponse(
              'Evidence bundle integrity hash mismatch (`code: "EVIDENCE_INTEGRITY_MISMATCH"`) or unexpected read failure. Always returned with `Cache-Control: no-store`, `X-Content-Type-Options: nosniff`, and `RateLimit-Policy: 30;w=60`.'
            ),
            '503': publicNoStoreErrorResponse(
              'Attestation evidence is temporarily unavailable due to an upstream attestation storage outage or unavailable Supabase client (`code: "SERVICE_UNAVAILABLE"`, `Cache-Control: no-store`, `X-Content-Type-Options: nosniff`, `RateLimit-Policy: 30;w=60`).'
            ),
          },
        },
      },
      '/api/v1/rate/origin-lookup': {
        get: {
          operationId: 'lookupProductOriginByGtin',
          summary:
            'Look up a master product, origin identifiers, and Vietnam regulatory filings by GTIN/EAN/UPC barcode',
          description:
            'Validates an 8, 12, 13, or 14-digit GTIN/EAN/UPC retail barcode (max 64 raw characters) with GS1 Mod-10 checksum verification and returns any matched Rate master product (strictly 5-star ratings only), SKU origin identifiers, and Vietnam regulatory certifications. Strictly rejects 15/16-digit IMEIs/IMEISVs and IMEI-prefixed inputs with HTTP 400 (`IMEI_NOT_ALLOWED`), and rejects non-GTIN/alphanumeric device serials with HTTP 400 (`INVALID_GTIN`), for privacy. Degrades gracefully before origin tables roll out (`schemaReady: false`). Limited to 30 requests per minute per client IP (shared with `/lookup`, `/inspect`, and `/origin-evidence/{uid}`, counted on each server instance), plus a stricter 10 requests per minute per client IP burst cap when `?fresh=1` bypasses edge caching.',
          tags: ['URL Inspector & Extension MV3'],
          parameters: [
            {
              name: 'code',
              in: 'query',
              required: true,
              description:
                'Retail barcode (EAN-8, UPC-A, EAN-13, or GTIN-14; 8, 12, 13, or 14 digits with optional whitespace or hyphen separators, max 64 raw characters). 15/16-digit IMEIs/IMEISVs and IMEI-prefixed strings are rejected with HTTP 400 (`IMEI_NOT_ALLOWED`); alphanumeric device serials are rejected with HTTP 400 (`INVALID_GTIN`).',
              schema: {
                type: 'string',
                maxLength: 64,
              },
            },
            {
              name: 'fresh',
              in: 'query',
              required: false,
              description:
                'Set to `1` to bypass edge caching and return `Cache-Control: no-store`. Valid `?fresh=1` requests are subject to a stricter 10 requests per minute per client IP burst rate limit (counted per server instance, in addition to the shared 30 requests per minute inspect cap). Any other value uses normal edge caching.',
              schema: {
                type: 'string',
                enum: ['1'],
              },
            },
          ],
          responses: {
            '200': {
              description:
                'GTIN catalog lookup result (`matched: true` with master product summary, identifiers, and certifications, or `matched: false` when not indexed yet).',
              headers: {
                'Cache-Control': publicCacheControlHeader(
                  'public, s-maxage=300, stale-while-revalidate=900',
                  {
                    degradedReason:
                      '`?fresh=1` bypasses edge caching or any auxiliary DB read fails (certifications, sibling identifiers, attestations, or origin profile)',
                    extraNotes:
                      'Uses `public, s-maxage=60, stale-while-revalidate=60` when regulatory certifications or on-chain attestations are present, and `public, s-maxage=60, stale-while-revalidate=120` when `schemaReady` is `false`.',
                  }
                ),
                'X-Content-Type-Options': X_CONTENT_TYPE_OPTIONS_HEADER,
                [DATA_FRESHNESS_HEADER]: RATE_DATA_FRESHNESS_HEADER_SPEC,
                'RateLimit-Limit': {
                  description:
                    'Maximum requests permitted in the active 60s window. Static policy value (`30`) on normal (non-`?fresh=1`) 200 responses, including degraded `no-store` (`!lookupCacheable`) and `schemaReady: false` responses. On `?fresh=1` 200 responses, reflects the active winning bucket limit (`10` when the `?fresh=1` burst bucket is tighter or tied, or `30` when the shared inspect bucket has fewer remaining requests).',
                  schema: { type: 'integer', example: 30 },
                },
                'RateLimit-Remaining': {
                  description:
                    'Static policy limit (`30`) on normal (non-`?fresh=1`) 200 responses, including degraded `no-store` and `schemaReady: false` responses (the request still consumes the shared 30 req/min quota, but the live remaining count is not reported on normal 200 responses). On `?fresh=1` 200 responses, reports the live per-caller remaining count from whichever bucket (`10/min` `?fresh=1` or shared `30/min` inspect) has fewer remaining requests (ties use the `10/min` bucket).',
                  schema: { type: 'integer', example: 30 },
                },
                'RateLimit-Reset': {
                  description:
                    'Seconds until the active 60s window resets. Static policy value (`60`) on normal (non-`?fresh=1`) 200 responses; live per-caller reset seconds from the active winning bucket on `?fresh=1` 200 responses.',
                  schema: { type: 'integer', example: 60 },
                },
                'RateLimit-Policy': {
                  description:
                    'Structured RFC RateLimit-Policy header advertising the active quota and window duration in seconds (`30;w=60` on normal 200 responses; `10;w=60` or `30;w=60` matching the active winning bucket on `?fresh=1` 200 responses).',
                  schema: { type: 'string', example: '30;w=60' },
                },
                'Access-Control-Expose-Headers': {
                  description:
                    'Response headers readable by cross-origin browser clients.',
                  schema: {
                    type: 'string',
                    example: PUBLIC_API_BASE_EXPOSE_HEADERS,
                  },
                },
              },
              content: jsonBody({
                type: 'object',
                required: ['ok', 'data'],
                properties: {
                  ok: { type: 'boolean', example: true },
                  data: {
                    type: 'object',
                    required: [
                      'matched',
                      'schemaReady',
                      'gtin',
                      'gtinKind',
                      'match',
                    ],
                    properties: {
                      matched: { type: 'boolean' },
                      schemaReady: { type: 'boolean' },
                      gtin: { type: 'string' },
                      gtinKind: {
                        type: 'string',
                        enum: ['ean8', 'upc_a', 'ean13', 'gtin14'],
                      },
                      match: {
                        type: ['object', 'null'],
                        required: [
                          'masterProductId',
                          'slug',
                          'name',
                          'brand',
                          'categorySlug',
                          'href',
                          'thumbnailUrl',
                          'userRating5',
                          'expertRating5',
                          'totalReviews',
                          'minPriceVnd',
                          'merchantCount',
                          'matchedIdentifier',
                          'certifications',
                        ],
                        properties: {
                          masterProductId: { type: 'string' },
                          slug: { type: 'string' },
                          name: { type: 'string' },
                          brand: { type: ['string', 'null'] },
                          categorySlug: { type: ['string', 'null'] },
                          href: { type: 'string' },
                          thumbnailUrl: { type: ['string', 'null'] },
                          userRating5: {
                            type: ['number', 'null'],
                            minimum: 0,
                            maximum: 5,
                          },
                          expertRating5: {
                            type: ['number', 'null'],
                            minimum: 0,
                            maximum: 5,
                          },
                          totalReviews: { type: 'integer', minimum: 0 },
                          minPriceVnd: { type: ['number', 'null'] },
                          merchantCount: {
                            type: ['integer', 'null'],
                            minimum: 1,
                          },
                          matchedIdentifier: {
                            type: 'object',
                            required: [
                              'id',
                              'masterProductId',
                              'itemId',
                              'identifierType',
                              'identifierValue',
                              'normalizedValue',
                              'marketCode',
                              'gs1PrefixCountry',
                              'countryOfOrigin',
                              'authorizedDistributor',
                              'provenance',
                              'sourceUrl',
                              'verifiedAt',
                            ],
                            properties: {
                              id: { type: 'string' },
                              masterProductId: { type: 'string' },
                              itemId: { type: ['string', 'null'] },
                              identifierType: { type: 'string' },
                              identifierValue: { type: 'string' },
                              normalizedValue: { type: 'string' },
                              marketCode: { type: ['string', 'null'] },
                              gs1PrefixCountry: { type: ['string', 'null'] },
                              countryOfOrigin: { type: ['string', 'null'] },
                              authorizedDistributor: {
                                type: ['string', 'null'],
                              },
                              provenance: { type: 'string' },
                              sourceUrl: { type: ['string', 'null'] },
                              verifiedAt: { type: ['string', 'null'] },
                            },
                          },
                          certifications: {
                            type: 'array',
                            items: {
                              type: 'object',
                              required: [
                                'id',
                                'masterProductId',
                                'itemId',
                                'certType',
                                'certNumber',
                                'issuingAuthority',
                                'holderName',
                                'holderBusinessId',
                                'issuedAt',
                                'expiresAt',
                                'vietnameseSubLabelRequired',
                                'officialLookupUrl',
                                'verificationStatus',
                                'provenance',
                                'notes',
                              ],
                              properties: {
                                id: { type: 'string' },
                                masterProductId: { type: ['string', 'null'] },
                                itemId: { type: ['string', 'null'] },
                                certType: { type: 'string' },
                                certNumber: { type: 'string' },
                                issuingAuthority: { type: 'string' },
                                holderName: { type: ['string', 'null'] },
                                holderBusinessId: { type: ['string', 'null'] },
                                issuedAt: { type: ['string', 'null'] },
                                expiresAt: { type: ['string', 'null'] },
                                vietnameseSubLabelRequired: { type: 'boolean' },
                                officialLookupUrl: { type: ['string', 'null'] },
                                verificationStatus: { type: 'string' },
                                provenance: { type: 'string' },
                                notes: { type: ['string', 'null'] },
                                updatedAt: {
                                  type: ['string', 'null'],
                                  format: 'date-time',
                                },
                              },
                            },
                          },
                          attestation: {
                            type: ['object', 'null'],
                            description:
                              'Optional latest non-PII DOS Chain EAS product origin attestation summary (`null` when not yet attested or before `rate.product_attestations` rolls out).',
                            required: [
                              'attestationUid',
                              'chainId',
                              'schemaUid',
                              'evidenceBundleHash',
                              'txHash',
                              'verifierTier',
                              'activeCertCount',
                              'status',
                              'revokedAt',
                              'revocationReason',
                              'supersededByUid',
                              'expiresAt',
                            ],
                            properties: {
                              attestationUid: { type: 'string' },
                              chainId: {
                                type: 'integer',
                                enum: [7979, 3939],
                              },
                              schemaUid: { type: 'string' },
                              evidenceBundleHash: { type: 'string' },
                              txHash: { type: 'string' },
                              verifierTier: {
                                type: 'integer',
                                enum: [1, 2, 3],
                              },
                              activeCertCount: {
                                type: 'integer',
                                minimum: 1,
                                maximum: 255,
                              },
                              status: {
                                type: 'string',
                                enum: [
                                  'active',
                                  'superseded',
                                  'regulatory_revoked',
                                  'expired',
                                ],
                              },
                              revokedAt: { type: ['string', 'null'] },
                              revocationReason: {
                                type: ['string', 'null'],
                                enum: [
                                  'superseded',
                                  'regulatory_revoked',
                                  null,
                                ],
                              },
                              supersededByUid: { type: ['string', 'null'] },
                              expiresAt: { type: ['string', 'null'] },
                            },
                          },
                          originProfile: {
                            type: ['object', 'null'],
                            description:
                              'Optional standalone master-level origin profile (`null` when not yet populated or before `rate.product_origin_profiles` rolls out).',
                            required: [
                              'masterProductId',
                              'countryOfOrigin',
                              'originStatus',
                              'conflictingCountries',
                              'provenance',
                              'sourceUrl',
                              'sourceListingCount',
                              'verifiedAt',
                            ],
                            properties: {
                              masterProductId: { type: 'string' },
                              countryOfOrigin: { type: ['string', 'null'] },
                              originStatus: {
                                type: 'string',
                                enum: ['resolved', 'conflicted', 'unknown'],
                              },
                              conflictingCountries: {
                                type: 'array',
                                items: { type: 'string' },
                              },
                              provenance: {
                                type: 'string',
                                enum: [
                                  'brand_official',
                                  'authorized_distributor',
                                  'regulatory_registry',
                                  'open_catalog',
                                  'community_verified',
                                ],
                              },
                              sourceUrl: { type: ['string', 'null'] },
                              sourceListingCount: {
                                type: 'integer',
                                minimum: 0,
                              },
                              verifiedAt: { type: ['string', 'null'] },
                            },
                          },
                          displayOrigin: {
                            description:
                              'Optional canonical display origin resolved from authoritative identifiers and the standalone origin profile (`null` when origin is unknown or unavailable).',
                            oneOf: [
                              {
                                type: 'object',
                                title: 'ResolvedCanonicalDisplayOrigin',
                                required: [
                                  'status',
                                  'countryOfOrigin',
                                  'provenance',
                                  'source',
                                  'sourceUrl',
                                  'sourceListingCount',
                                  'verifiedAt',
                                  'conflictingCountries',
                                ],
                                properties: {
                                  status: {
                                    type: 'string',
                                    enum: ['resolved'],
                                  },
                                  countryOfOrigin: { type: 'string' },
                                  provenance: {
                                    type: 'string',
                                    enum: [
                                      'brand_official',
                                      'authorized_distributor',
                                      'regulatory_registry',
                                      'open_catalog',
                                      'community_verified',
                                    ],
                                  },
                                  source: {
                                    type: 'string',
                                    enum: ['identifier', 'origin_profile'],
                                  },
                                  sourceUrl: { type: ['string', 'null'] },
                                  sourceListingCount: {
                                    type: ['integer', 'null'],
                                    minimum: 0,
                                  },
                                  verifiedAt: { type: ['string', 'null'] },
                                  conflictingCountries: {
                                    type: 'array',
                                    maxItems: 0,
                                    items: { type: 'string' },
                                  },
                                },
                              },
                              {
                                type: 'object',
                                title: 'ConflictedCanonicalDisplayOrigin',
                                required: [
                                  'status',
                                  'countryOfOrigin',
                                  'provenance',
                                  'source',
                                  'sourceUrl',
                                  'sourceListingCount',
                                  'verifiedAt',
                                  'conflictingCountries',
                                ],
                                properties: {
                                  status: {
                                    type: 'string',
                                    enum: ['conflicted'],
                                  },
                                  countryOfOrigin: { type: 'null' },
                                  provenance: {
                                    type: 'string',
                                    enum: [
                                      'brand_official',
                                      'authorized_distributor',
                                      'regulatory_registry',
                                      'open_catalog',
                                      'community_verified',
                                    ],
                                  },
                                  source: {
                                    type: 'string',
                                    enum: ['origin_profile'],
                                  },
                                  sourceUrl: { type: ['string', 'null'] },
                                  sourceListingCount: {
                                    type: 'integer',
                                    minimum: 0,
                                  },
                                  verifiedAt: { type: ['string', 'null'] },
                                  conflictingCountries: {
                                    type: 'array',
                                    items: { type: 'string' },
                                  },
                                },
                              },
                              { type: 'null' },
                            ],
                          },
                        },
                      },
                    },
                  },
                },
              }),
            },
            '400': publicNoStoreErrorResponse(
              'Missing, over-length (> 64 raw characters), malformed, alphanumeric serial, or invalid-checksum GTIN (`code: "INVALID_GTIN"`), rejected 15/16-digit IMEI/IMEISV or IMEI-prefixed string (`code: "IMEI_NOT_ALLOWED"`), or an invalid, oversized, or malformed request URL (over 8,192 characters, over 64 query parameters, protocol-relative or backslash-prefixed, non-`http:`/`https:` scheme, containing ASCII control characters or raw UTF-16 lone surrogates; fail-fast `code: "INVALID_QUERY"`). Always returned with `Cache-Control: no-store` and `X-Content-Type-Options: nosniff`.'
            ),
            '429': errorResponse(
              'More than 30 requests per minute from this client IP (shared with `/lookup`, `/inspect`, and `/origin-evidence/{uid}`, emitting `RateLimit-Policy: 30;w=60`), or more than 10 live origin lookups per minute when `?fresh=1` is set (emitting `RateLimit-Policy: 10;w=60`; counted on each server instance). The body has `code: "RATE_LIMIT_EXCEEDED"`. Always returned with `Cache-Control: no-store`, `X-Content-Type-Options: nosniff`, `Retry-After`, `RateLimit-Limit`, `RateLimit-Remaining`, `RateLimit-Reset`, `RateLimit-Policy`, and `X-Rate-Data-Freshness: unknown` (all exposed in `Access-Control-Expose-Headers`).',
              {
                'Cache-Control': NO_STORE_CACHE_CONTROL_HEADER,
                'X-Content-Type-Options': {
                  description: 'Prevents MIME sniffing (`nosniff`).',
                  schema: { type: 'string', example: 'nosniff' },
                },
                'Retry-After': {
                  description: 'Seconds to wait before retrying.',
                  schema: { type: 'integer', example: 60 },
                },
                'RateLimit-Limit': {
                  description:
                    'Maximum requests permitted in the active rate-limit window (`30` for standard lookups emitting `30;w=60`, `10` for `?fresh=1` burst denials emitting `10;w=60`).',
                  schema: { type: 'integer', example: 30 },
                },
                'RateLimit-Remaining': {
                  description:
                    'Remaining requests in the active rate-limit window (0 on 429).',
                  schema: { type: 'integer', example: 0 },
                },
                'RateLimit-Reset': {
                  description:
                    'Seconds until the active rate-limit window resets.',
                  schema: { type: 'integer', example: 60 },
                },
                'RateLimit-Policy': {
                  description:
                    'Structured RFC RateLimit-Policy header advertising the active quota and window duration in seconds (`30;w=60` for standard lookups, `10;w=60` for `?fresh=1` burst denials).',
                  schema: { type: 'string', example: '30;w=60' },
                },
                [DATA_FRESHNESS_HEADER]: {
                  ...RATE_DATA_FRESHNESS_HEADER_SPEC,
                  description:
                    'Freshness timestamp header; always emitted as `unknown` on 429 responses.',
                  schema: { type: 'string', example: 'unknown' },
                },
                'Access-Control-Expose-Headers': {
                  description:
                    'Exposes retry, rate-limit, and freshness response headers to browser clients.',
                  schema: {
                    type: 'string',
                    example:
                      'Retry-After, RateLimit-Limit, RateLimit-Remaining, RateLimit-Reset, RateLimit-Policy, X-Rate-Data-Freshness',
                  },
                },
              }
            ),
            '500': publicNoStoreErrorResponse(
              'Origin lookup failed unexpectedly.'
            ),
            '503': publicNoStoreErrorResponse(
              'Product origin lookup is temporarily unavailable because the primary catalog read failed or the Supabase client is unavailable (`code: "SERVICE_UNAVAILABLE"`, `Cache-Control: no-store`, `X-Content-Type-Options: nosniff`).'
            ),
          },
        },
      },
      '/api/v1/rate/inspect': {
        get: {
          operationId: 'inspectProductUrlAndVerdict',
          summary:
            'Full Web Product & URL Inspector with price verdict and price history chart',
          description:
            'Runs the complete hybrid lookup pipeline for the `/inspect` web portal: canonicalizes 22 supported e-commerce/retailer platforms, blocks non-hardware accessories, resolves SKU variant capacity, computes the price verdict (`PriceVerdictLevel`), and returns full product detail with the Deal Radar signal (`data.radarSignal`, null when no product matched). One of `q` or `url` is required. Limited to 30 requests per minute per client IP (shared with `/lookup`, counted on each server instance); past it the answer is 429 with `Retry-After`.',
          tags: ['URL Inspector & Extension MV3'],
          parameters: [
            {
              name: 'q',
              in: 'query',
              required: false,
              description:
                'E-commerce URL or product model name to inspect. One of `q` or `url` is required.',
              schema: { type: 'string' },
            },
            {
              name: 'url',
              in: 'query',
              required: false,
              description:
                'Alternative to `q`: an e-commerce product or shop URL. Read only when `q` is absent.',
              schema: { type: 'string' },
            },
            {
              name: 'currency',
              in: 'query',
              required: false,
              description:
                'Optional listing price currency (`VND` or `PCT`, case-insensitive). When omitted, inferred from the matched product category or offer (e.g. `bank-savings` defaults to `PCT`).',
              schema: {
                type: 'string',
                enum: ['VND', 'PCT'],
                maxLength: 16,
              },
            },
            {
              name: 'price',
              in: 'query',
              description:
                'Optional observed live listing price in VND (or percentage rate when `currency=PCT`) to test against the historical median',
              schema: { type: 'number' },
            },
            {
              name: 'originalPrice',
              in: 'query',
              description:
                'Optional observed strikethrough original price in VND (or percentage rate when `currency=PCT`) to test for fake-sale markup',
              schema: { type: 'number' },
            },
            DISPLAY_LOCALE_PARAM,
          ],
          responses: {
            '200': {
              description:
                'Complete inspection payload: the lookup result plus `canonicalUrl`, the accessory `gatekeeper`, the `priceVerdict` (`PriceVerdictLevel`) and `radarSignal`, all under `data`.',
              headers: {
                'Cache-Control': publicCacheControlHeader(
                  'public, s-maxage=30, stale-while-revalidate=120'
                ),
                'X-Content-Type-Options': X_CONTENT_TYPE_OPTIONS_HEADER,
                [DATA_FRESHNESS_HEADER]: RATE_DATA_FRESHNESS_HEADER_SPEC,
                'RateLimit-Limit': {
                  description:
                    'Maximum requests permitted in the active 60s window (static policy value emitted on all 200 responses; active per-caller counters are emitted on 400/429/500/503 error responses when the rate-limit check ran).',
                  schema: { type: 'integer', example: 30 },
                },
                'RateLimit-Remaining': {
                  description:
                    'Static policy limit (30) emitted on all 200 responses (the request still consumes the shared 30 req/min quota, but the live remaining count is not reported on 200; active per-caller counters are emitted on 400/429/500/503 error responses when the rate-limit check ran).',
                  schema: { type: 'integer', example: 30 },
                },
                'RateLimit-Reset': {
                  description:
                    'Static policy window duration in seconds (60) emitted on all 200 responses.',
                  schema: { type: 'integer', example: 60 },
                },
                'RateLimit-Policy': {
                  description:
                    'Structured RFC RateLimit-Policy header advertising the shared 30 req/min quota and window duration in seconds (`30;w=60`).',
                  schema: { type: 'string', example: '30;w=60' },
                },
                'Access-Control-Expose-Headers': {
                  description:
                    'Response headers readable by cross-origin browser clients.',
                  schema: {
                    type: 'string',
                    example: PUBLIC_API_BASE_EXPOSE_HEADERS,
                  },
                },
              },
              content: jsonBody({
                type: 'object',
                properties: {
                  ok: { type: 'boolean', example: true },
                  data: {
                    allOf: [
                      { $ref: '#/components/schemas/InspectionResult' },
                      {
                        type: 'object',
                        properties: {
                          canonicalUrl: { type: ['string', 'null'] },
                          gatekeeper: {
                            type: 'object',
                            properties: {
                              isAccessory: { type: 'boolean' },
                              reason: { type: ['string', 'null'] },
                            },
                          },
                          priceVerdict: {
                            type: 'object',
                            additionalProperties: true,
                            properties: {
                              verdict: {
                                $ref: '#/components/schemas/PriceVerdictLevel',
                              },
                            },
                          },
                          radarSignal: {
                            anyOf: [RADAR_DETAIL_REF, { type: 'null' }],
                          },
                        },
                      },
                    ],
                  },
                },
              }),
            },
            '400': publicNoStoreErrorResponse(
              'Neither `q` nor `url` was given.'
            ),
            '429': inspectRateLimitedResponse(),
            '500': publicNoStoreErrorResponse(
              'Unexpected server or database error while inspecting product URL or query.'
            ),
            '503': publicNoStoreErrorResponse(
              'Rate inspection service is temporarily unavailable because the primary catalog read failed or the Supabase client is unavailable.'
            ),
          },
        },
      },
      '/api/v1/rate/extension/lookup': {
        get: {
          operationId: 'extensionHybridLookup',
          summary:
            'Low-latency Hybrid Lookup for Rate Browser Extension Manifest V3',
          description:
            'Dedicated read-only lookup endpoint for the Rate Browser Extension MV3 across 22 platforms (`shopee`, `lazada`, `tiki`, `tiktok`, `cellphones`, `tgdd`, `fptshop`, `hoangha`, `didongviet`, `phongvu`, `dienmayxanh`, `topzone`, `gearvn`, `nguyenkim`, `shopdunk`, `hacom`, `clickbuy`, `viettelstore`, `pico`, `mediamart`, `memoryzone`, `anphatpc`). Performs deterministic `platform_item_id` lookup, canonical model fallback, accessory gatekeeping, price verdict calculation (`PriceVerdictLevel`), and returns the Deal Radar signal as `data.radarSignal`.',
          tags: ['URL Inspector & Extension MV3'],
          parameters: [
            {
              name: 'platform',
              in: 'query',
              description: 'Marketplace or authorized retailer platform slug',
              schema: {
                type: 'string',
                enum: supportedPlatforms,
              },
            },
            {
              name: 'externalId',
              in: 'query',
              description: 'Platform item ID or shopId_itemId',
              schema: { type: 'string', maxLength: 128 },
            },
            {
              name: 'shopId',
              in: 'query',
              description: 'Platform shop ID',
              schema: { type: 'string' },
            },
            {
              name: 'url',
              in: 'query',
              required: false,
              description:
                'Active tab URL (at least one of `url`, `title`, or `externalId` is required)',
              schema: { type: 'string' },
            },
            {
              name: 'title',
              in: 'query',
              description: 'DOM-extracted product title from active tab',
              schema: { type: 'string' },
            },
            {
              name: 'selectedVariant',
              in: 'query',
              description:
                'Selected SKU variant text on DOM (e.g. 256GB Titan Tu Nhien); alias `skuText` is also accepted',
              schema: { type: 'string' },
            },
            {
              name: 'skuText',
              in: 'query',
              description:
                'Alias for `selectedVariant` (selected SKU variant text)',
              schema: { type: 'string' },
            },
            {
              name: 'category',
              in: 'query',
              required: false,
              description:
                'Optional canonical category slug (`CanonicalRateCategorySlug`, e.g. `smartphones`, `bank-savings`) used as a pre-lookup hint for accessory price-floor and currency resolution. Alias `categorySlug` is also accepted.',
              schema: {
                type: 'string',
                enum: categorySlugs,
                maxLength: 64,
              },
            },
            {
              name: 'categorySlug',
              in: 'query',
              required: false,
              description:
                'Alias for `category` (canonical category slug hint).',
              schema: {
                type: 'string',
                enum: categorySlugs,
                maxLength: 64,
              },
            },
            {
              name: 'currency',
              in: 'query',
              required: false,
              description:
                'Optional listing price currency (`VND` or `PCT`, case-insensitive). Preserves 2-decimal percentage rates (e.g. `5.45`) when `PCT` or when `category` resolves to a `PCT` category such as `bank-savings`.',
              schema: {
                type: 'string',
                enum: ['VND', 'PCT'],
                maxLength: 16,
              },
            },
            {
              name: 'price',
              in: 'query',
              description:
                'DOM-extracted current price in VND (or percentage rate when `currency=PCT`)',
              schema: { type: 'number' },
            },
            {
              name: 'originalPrice',
              in: 'query',
              description:
                'DOM-extracted strikethrough original price in VND (or percentage rate when `currency=PCT`)',
              schema: { type: 'number' },
            },
            {
              name: 'mode',
              in: 'query',
              description:
                'Response payload mode (`pill` for lightweight Shadow DOM badge or `full` for Side Panel)',
              schema: {
                type: 'string',
                enum: ['pill', 'full'],
                default: 'full',
              },
            },
            DISPLAY_LOCALE_PARAM,
          ],
          responses: {
            '200': {
              description:
                'Extension lookup verdict, matched master product, `data.radarSignal`, cross-marketplace offers, and merchant trust summary.',
              headers: {
                'Cache-Control': publicCacheControlHeader(
                  'public, s-maxage=30, stale-while-revalidate=120'
                ),
                'X-Content-Type-Options': X_CONTENT_TYPE_OPTIONS_HEADER,
                'RateLimit-Limit': {
                  description:
                    'Maximum requests permitted in the active 60s window (static policy value emitted on 200 responses; active per-caller counters are emitted on 400/429/500/503 error responses when the rate-limit check ran).',
                  schema: { type: 'integer', example: 60 },
                },
                'RateLimit-Remaining': {
                  description:
                    'Static policy limit (60) emitted on 200 responses (the request still consumes the 60 req/min quota, but the live remaining count is not reported on 200; active per-caller counters are emitted on 400/429/500/503 error responses when the rate-limit check ran).',
                  schema: { type: 'integer', example: 60 },
                },
                'RateLimit-Reset': {
                  description:
                    'Static policy window duration in seconds (60) emitted on 200 responses.',
                  schema: { type: 'integer', example: 60 },
                },
                'RateLimit-Policy': {
                  description:
                    'Structured RFC RateLimit-Policy header advertising the 60 req/min quota and window duration in seconds (`60;w=60`).',
                  schema: { type: 'string', example: '60;w=60' },
                },
                'Access-Control-Expose-Headers': {
                  description:
                    'Response headers readable by cross-origin browser clients. Omits `X-Rate-Data-Freshness` because this endpoint does not emit it.',
                  schema: {
                    type: 'string',
                    example:
                      'RateLimit-Limit, RateLimit-Remaining, RateLimit-Reset, RateLimit-Policy',
                  },
                },
              },
              content: jsonBody({
                type: 'object',
                properties: {
                  ok: { type: 'boolean', example: true },
                  data: {
                    type: 'object',
                    additionalProperties: true,
                    properties: {
                      matchStatus: {
                        type: 'string',
                        enum: [
                          'exact_listing',
                          'canonical_model',
                          'ambiguous_variant',
                          'accessory_skip',
                          'not_found',
                        ],
                      },
                      platform: { type: ['string', 'null'] },
                      capability: {
                        anyOf: [
                          { $ref: '#/components/schemas/PlatformCapability' },
                          { type: 'null' },
                        ],
                      },
                      canonicalUrl: { type: ['string', 'null'] },
                      categorySlug: {
                        type: ['string', 'null'],
                        enum: [...categorySlugs, null],
                      },
                      entityType: {
                        type: ['string', 'null'],
                        enum: [
                          'product',
                          'service',
                          'place',
                          'organization',
                          null,
                        ],
                      },
                      currency: PRICE_CURRENCY_SCHEMA,
                      detectedStorageGb: { type: ['integer', 'null'] },
                      isAccessoryOrPart: { type: 'boolean' },
                      accessoryReason: { type: ['string', 'null'] },
                      variantCandidates: {
                        type: 'array',
                        items: {
                          $ref: '#/components/schemas/ExtensionVariantCandidate',
                        },
                      },
                      priceAssessment: {
                        type: ['object', 'null'],
                        additionalProperties: true,
                        required: [
                          'verdict',
                          'badgeLabel',
                          'explanation',
                          'observedPrice',
                          'observedOriginalPrice',
                          'claimedDiscountPct',
                          'vsMarketMedianPct',
                          'marketMinPrice',
                          'marketMedianPrice',
                          'marketMaxPrice',
                          'historicalMinPrice',
                          'historicalMaxPrice',
                          'cheaperOfferCount',
                          'maxSavingsAmount',
                        ],
                        description:
                          'Price verdict, or null for non-retail `organization` lookups. `badgeLabel` and `explanation` are Vietnamese; `messageKey` and `messageParams` let a client show the same text in its own language (DOS/Rate#1326).',
                        properties: {
                          verdict: {
                            $ref: '#/components/schemas/PriceVerdictLevel',
                          },
                          badgeLabel: { type: 'string' },
                          explanation: { type: 'string' },
                          messageKey: {
                            type: 'string',
                            description:
                              'Absent when an accessory reason is free text.',
                            enum: [
                              'accessory',
                              'accessory_keyword',
                              'accessory_price_floor',
                              'ambiguous_variant',
                              'implausibly_low',
                              'non_new_listing',
                              'non_new_listing_no_market',
                              'insufficient_history',
                              'fake_discount',
                              'genuine_deal',
                              'above_market',
                              'fair_market',
                            ],
                          },
                          messageParams: {
                            type: 'object',
                            description:
                              'The values the text interpolates: prices in VND (or percentage values when `currency=PCT`) and percentages as numbers, plus `keyword` (string) for `accessory_keyword`.',
                            additionalProperties: {
                              oneOf: [{ type: 'number' }, { type: 'string' }],
                            },
                          },
                          currency: PRICE_CURRENCY_SCHEMA,
                          observedPrice: { type: ['number', 'null'] },
                          observedOriginalPrice: { type: ['number', 'null'] },
                          claimedDiscountPct: { type: 'number' },
                          vsMarketMedianPct: { type: ['number', 'null'] },
                          marketMinPrice: { type: ['number', 'null'] },
                          marketMedianPrice: { type: ['number', 'null'] },
                          marketMaxPrice: { type: ['number', 'null'] },
                          historicalMinPrice: { type: ['number', 'null'] },
                          historicalMaxPrice: { type: ['number', 'null'] },
                          cheaperOfferCount: { type: 'integer' },
                          maxSavingsAmount: { type: 'number' },
                          implausiblyLow: {
                            type: 'boolean',
                            description:
                              'Present (`true`) when the observed price is far below every other store.',
                          },
                        },
                      },
                      masterProduct: {
                        type: ['object', 'null'],
                        additionalProperties: true,
                        properties: {
                          name: { type: 'string' },
                          display_name: DISPLAY_NAME_SCHEMA,
                          rating_score: { type: ['number', 'null'] },
                          rating_score_5: RATING_SCORE_5,
                        },
                      },
                      matchedOffer: {
                        anyOf: [
                          { $ref: '#/components/schemas/MerchantOffer' },
                          { type: 'null' },
                        ],
                      },
                      topCheaperOffers: {
                        type: 'array',
                        items: { $ref: '#/components/schemas/MerchantOffer' },
                      },
                      allOffers: {
                        type: 'array',
                        items: { $ref: '#/components/schemas/MerchantOffer' },
                      },
                      merchantProfile: {
                        anyOf: [MERCHANT_REF, { type: 'null' }],
                      },
                      reviewSummary: {
                        anyOf: [
                          {
                            $ref: '#/components/schemas/ReviewAnalysisSummary',
                          },
                          { type: 'null' },
                        ],
                      },
                      priceHistory: {
                        anyOf: [
                          {
                            $ref: '#/components/schemas/MasterProductPriceHistorySummary',
                          },
                          { type: 'null' },
                        ],
                      },
                      compareUrl: { type: ['string', 'null'] },
                      productDetailUrl: { type: ['string', 'null'] },
                      leaderboardUrl: { type: ['string', 'null'] },
                      versusUrl: { type: ['string', 'null'] },
                      topRivalName: { type: ['string', 'null'] },
                      leaderboardStandings: {
                        type: ['array', 'null'],
                        items: {
                          $ref: '#/components/schemas/ProductLeaderboardStanding',
                        },
                      },
                      radarSignal: {
                        anyOf: [RADAR_DETAIL_REF, { type: 'null' }],
                      },
                    },
                  },
                },
              }),
            },
            '400': publicNoStoreErrorResponse(
              'Missing lookup parameters (none of `url`, `title`, or `externalId` was given; the body adds `capabilities`, the platform capability matrix) or invalid, oversized, or malformed request URL (over 8,192 characters, over 64 query parameters, protocol-relative, non-`http:`/`https:` scheme, containing ASCII control characters or raw UTF-16 lone surrogates; `code: "INVALID_QUERY"`, `Cache-Control: no-store`, `X-Content-Type-Options: nosniff`).'
            ),
            '429': publicRateLimitedResponse(
              'Per-IP sliding-window rate limit exceeded (max 60 requests/min, counted on each server instance).',
              60,
              60
            ),
            '500': publicNoStoreErrorResponse(
              'Failed to lookup extension product.'
            ),
            '503': publicNoStoreErrorResponse(
              'Extension lookup is temporarily unavailable due to an upstream catalog or lookup outage (`code: "SERVICE_UNAVAILABLE"`, `Cache-Control: no-store`, `X-Content-Type-Options: nosniff`).'
            ),
          },
        },
      },
      '/api/v1/rate/extension/ingest': {
        post: {
          operationId: 'extensionQuarantineIngest',
          summary:
            'Zero-Trust Quarantine Ingestion for crowd-contributed extension snapshots',
          description:
            'Validates opt-in Browser Extension MV3 product snapshots (`userConsentOptIn === true`), strips PII/tracking query params, verifies URL hostname matches declared `platform`, blocks accessories, checks price sanity bounds, and enqueues unindexed listings into `rate.crawl_jobs` via `enqueue_crowd_verify_signal` without directly mutating `rate.master_products`. Fail-fast validates bounded request URLs and query parameters before charging the per-instance 15/min rate limiter (<= 8,192 chars, <= 64 query params, `http:`/`https:` scheme, rejecting protocol-relative `//`, backslash `/\\`/`\\`, raw or decoded query ASCII control chars, and raw UTF-16 lone surrogates with HTTP 400 `code: "INVALID_QUERY"` and static uncharged policy headers `RateLimit-Policy: 15;w=60`, `RateLimit-Limit: 15`, `RateLimit-Remaining: 15`, `RateLimit-Reset: 60`). Enforces a 32,768-byte JSON payload cap (`413 PAYLOAD_TOO_LARGE`) and rejects malformed JSON or schema violations with HTTP 400 (`details`). Exceeding 15 signals per minute per IP on a server instance returns HTTP 429 (`code: "RATE_LIMIT_EXCEEDED"`) with `Retry-After`, `RateLimit-Limit`, `RateLimit-Remaining`, `RateLimit-Reset`, `RateLimit-Policy: 15;w=60`, and `Access-Control-Expose-Headers: Retry-After, RateLimit-Limit, RateLimit-Remaining, RateLimit-Reset, RateLimit-Policy` (the DB-side global cap of 120 crowd jobs/min is reported as HTTP 200 with `jobState: "queue_error"`). Returns guarded HTTP 503 (`code: "SERVICE_UNAVAILABLE"`) on transient upstream outages and HTTP 500 on unexpected internal errors. Every response sets `Cache-Control: no-store`, `X-Content-Type-Options: nosniff`, `RateLimit-Policy: 15;w=60`, and `Access-Control-Expose-Headers`.',
          tags: ['URL Inspector & Extension MV3'],
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  $ref: '#/components/schemas/ExtensionQuarantineIngestPayload',
                },
              },
            },
          },
          responses: {
            '200': {
              description:
                'Quarantine validation and enqueue status. Always returned with `Cache-Control: no-store`, `X-Content-Type-Options: nosniff`, `RateLimit-Limit`, `RateLimit-Remaining`, `RateLimit-Reset`, `RateLimit-Policy: 15;w=60`, and `Access-Control-Expose-Headers`.',
              headers: {
                'Cache-Control': {
                  description:
                    'Never cached: extension ingest responses are non-cacheable (`no-store`).',
                  schema: { type: 'string', example: 'no-store' },
                },
                'X-Content-Type-Options': {
                  description: 'Prevents MIME sniffing (`nosniff`).',
                  schema: { type: 'string', example: 'nosniff' },
                },
                'RateLimit-Limit': {
                  description:
                    'Maximum requests permitted in the active 60-second per-instance rate-limit window.',
                  schema: { type: 'integer', example: 15 },
                },
                'RateLimit-Remaining': {
                  description:
                    'Remaining requests in the active rate-limit window.',
                  schema: { type: 'integer', example: 14 },
                },
                'RateLimit-Reset': {
                  description:
                    'Seconds until the active rate-limit window resets.',
                  schema: { type: 'integer', example: 60 },
                },
                'RateLimit-Policy': {
                  description:
                    'Structured RFC RateLimit-Policy header advertising the 15 requests per minute quota (`15;w=60`).',
                  schema: { type: 'string', example: '15;w=60' },
                },
                'Access-Control-Expose-Headers': {
                  description:
                    'Exposes rate-limit response headers to browser clients.',
                  schema: {
                    type: 'string',
                    example:
                      'RateLimit-Limit, RateLimit-Remaining, RateLimit-Reset, RateLimit-Policy',
                  },
                },
              },
              content: jsonBody({
                type: 'object',
                required: ['ok', 'data'],
                properties: {
                  ok: { type: 'boolean', example: true },
                  data: {
                    type: 'object',
                    required: ['accepted', 'quarantinedForWorker'],
                    properties: {
                      accepted: { type: 'boolean', example: true },
                      quarantinedForWorker: { type: 'boolean', example: true },
                      jobState: {
                        type: 'string',
                        enum: ['queued', 'duplicate', 'queue_error', 'skipped'],
                      },
                      jobId: { type: ['string', 'null'] },
                      reason: { type: ['string', 'null'] },
                    },
                    additionalProperties: true,
                  },
                },
              }),
            },
            '400': errorResponse(
              'Malformed or oversized request URL or query parameters (exceeding 8,192 chars, exceeding 64 query parameters, non-`http:`/`https:` scheme, protocol-relative `//`, backslash `/\\`/`\\`, raw or decoded query ASCII control characters, or raw UTF-16 lone surrogates), rejected fail-fast before charging the 15/min rate limiter (`code: "INVALID_QUERY"`) with static uncharged policy headers (`RateLimit-Policy: 15;w=60`, `RateLimit-Limit: 15`, `RateLimit-Remaining: 15`, `RateLimit-Reset: 60`); or rejected by the Zero-Trust Quarantine Validator after rate limiting (invalid JSON or schema violation), where the body adds `details` (the validation issues) and emits active post-limit `RateLimit-Limit`, `RateLimit-Remaining`, and `RateLimit-Reset` headers. Always returned with `Cache-Control: no-store`, `X-Content-Type-Options: nosniff`, `RateLimit-Policy: 15;w=60`, and `Access-Control-Expose-Headers`.',
              {
                'Cache-Control': {
                  description:
                    'Never cached: error responses are non-cacheable (`no-store`).',
                  schema: { type: 'string', example: 'no-store' },
                },
                'X-Content-Type-Options': {
                  description: 'Prevents MIME sniffing (`nosniff`).',
                  schema: { type: 'string', example: 'nosniff' },
                },
                'RateLimit-Limit': {
                  description:
                    'Maximum requests permitted in the active 60-second per-instance rate-limit window (uncharged static policy header on pre-limit `INVALID_QUERY`, active limit on post-limit payload validation failures).',
                  schema: { type: 'integer', example: 15 },
                },
                'RateLimit-Remaining': {
                  description:
                    'Static full window quota (`15`) on pre-limit `INVALID_QUERY` rejections before charging the rate limiter, or remaining active-window requests (for example `14`) on post-limit payload validation failures.',
                  schema: { type: 'integer', example: 15 },
                },
                'RateLimit-Reset': {
                  description:
                    'Window duration in seconds (static `60` on pre-limit `INVALID_QUERY`, or seconds until the active rate-limit window resets on post-limit payload validation failures).',
                  schema: { type: 'integer', example: 60 },
                },
                'RateLimit-Policy': {
                  description:
                    'Structured RFC RateLimit-Policy header advertising the 15 requests per minute quota (`15;w=60`).',
                  schema: { type: 'string', example: '15;w=60' },
                },
                'Access-Control-Expose-Headers': {
                  description:
                    'Exposes rate-limit response headers to browser clients.',
                  schema: {
                    type: 'string',
                    example:
                      'RateLimit-Limit, RateLimit-Remaining, RateLimit-Reset, RateLimit-Policy',
                  },
                },
              }
            ),
            '413': errorResponse(
              'Request body exceeds the 32,768-byte JSON payload limit (`code: "PAYLOAD_TOO_LARGE"`). Always returned with `Cache-Control: no-store`, `X-Content-Type-Options: nosniff`, `RateLimit-Limit`, `RateLimit-Remaining`, `RateLimit-Reset`, `RateLimit-Policy: 15;w=60`, and `Access-Control-Expose-Headers`.',
              {
                'Cache-Control': {
                  description:
                    'Never cached: payload-too-large responses are non-cacheable (`no-store`).',
                  schema: { type: 'string', example: 'no-store' },
                },
                'X-Content-Type-Options': {
                  description: 'Prevents MIME sniffing (`nosniff`).',
                  schema: { type: 'string', example: 'nosniff' },
                },
                'RateLimit-Limit': {
                  description:
                    'Maximum requests permitted in the active 60-second per-instance rate-limit window.',
                  schema: { type: 'integer', example: 15 },
                },
                'RateLimit-Remaining': {
                  description:
                    'Remaining requests in the active rate-limit window.',
                  schema: { type: 'integer', example: 14 },
                },
                'RateLimit-Reset': {
                  description:
                    'Seconds until the active rate-limit window resets.',
                  schema: { type: 'integer', example: 60 },
                },
                'RateLimit-Policy': {
                  description:
                    'Structured RFC RateLimit-Policy header advertising the 15 requests per minute quota (`15;w=60`).',
                  schema: { type: 'string', example: '15;w=60' },
                },
                'Access-Control-Expose-Headers': {
                  description:
                    'Exposes rate-limit response headers to browser clients.',
                  schema: {
                    type: 'string',
                    example:
                      'RateLimit-Limit, RateLimit-Remaining, RateLimit-Reset, RateLimit-Policy',
                  },
                },
              }
            ),
            '429': errorResponse(
              'Rate limit exceeded: a best-effort per-IP limit of 15 signals/min, counted separately on each server instance (`code: "RATE_LIMIT_EXCEEDED"`). The global cap of 120 crowd jobs/min is reported as a 200 with `jobState: "queue_error"`. Always returned with `Cache-Control: no-store`, `X-Content-Type-Options: nosniff`, `Retry-After`, `RateLimit-Limit`, `RateLimit-Remaining`, `RateLimit-Reset`, `RateLimit-Policy: 15;w=60`, and `Access-Control-Expose-Headers`.',
              {
                'Cache-Control': {
                  description:
                    'Never cached: rate-limited responses are non-cacheable (`no-store`).',
                  schema: { type: 'string', example: 'no-store' },
                },
                'X-Content-Type-Options': {
                  description: 'Prevents MIME sniffing (`nosniff`).',
                  schema: { type: 'string', example: 'nosniff' },
                },
                'Retry-After': {
                  description: 'Seconds to wait before retrying.',
                  schema: { type: 'integer', example: 60 },
                },
                'RateLimit-Limit': {
                  description:
                    'Maximum requests permitted in the active 60-second per-instance rate-limit window.',
                  schema: { type: 'integer', example: 15 },
                },
                'RateLimit-Remaining': {
                  description:
                    'Remaining requests in the active rate-limit window (0 on 429).',
                  schema: { type: 'integer', example: 0 },
                },
                'RateLimit-Reset': {
                  description:
                    'Seconds until the active rate-limit window resets.',
                  schema: { type: 'integer', example: 60 },
                },
                'RateLimit-Policy': {
                  description:
                    'Structured RFC RateLimit-Policy header advertising the 15 requests per minute quota (`15;w=60`).',
                  schema: { type: 'string', example: '15;w=60' },
                },
                'Access-Control-Expose-Headers': {
                  description:
                    'Exposes retry and rate-limit response headers to browser clients.',
                  schema: {
                    type: 'string',
                    example:
                      'Retry-After, RateLimit-Limit, RateLimit-Remaining, RateLimit-Reset, RateLimit-Policy',
                  },
                },
              }
            ),
            '500': errorResponse(
              'Unexpected internal error while processing the extension crowd signal (or malformed upstream ingest payload). Always returned with `Cache-Control: no-store`, `X-Content-Type-Options: nosniff`, `RateLimit-Policy: 15;w=60`, `Access-Control-Expose-Headers`, and `RateLimit-Limit` / `RateLimit-Remaining` / `RateLimit-Reset` (active post-limit counters when reached after rate limiting, or static uncharged policy headers on pre-limit failures).',
              {
                'Cache-Control': {
                  description:
                    'Never cached: internal error responses are non-cacheable (`no-store`).',
                  schema: { type: 'string', example: 'no-store' },
                },
                'X-Content-Type-Options': {
                  description: 'Prevents MIME sniffing (`nosniff`).',
                  schema: { type: 'string', example: 'nosniff' },
                },
                'RateLimit-Limit': {
                  description:
                    'Maximum requests permitted in the active 60-second per-instance rate-limit window.',
                  schema: { type: 'integer', example: 15 },
                },
                'RateLimit-Remaining': {
                  description:
                    'Remaining requests in the active rate-limit window (or static `15` if an unexpected failure occurred before charging the rate limiter).',
                  schema: { type: 'integer', example: 14 },
                },
                'RateLimit-Reset': {
                  description:
                    'Seconds until the active rate-limit window resets.',
                  schema: { type: 'integer', example: 60 },
                },
                'RateLimit-Policy': {
                  description:
                    'Structured RFC RateLimit-Policy header advertising the 15 requests per minute quota (`15;w=60`).',
                  schema: { type: 'string', example: '15;w=60' },
                },
                'Access-Control-Expose-Headers': {
                  description:
                    'Exposes rate-limit response headers to browser clients.',
                  schema: {
                    type: 'string',
                    example:
                      'RateLimit-Limit, RateLimit-Remaining, RateLimit-Reset, RateLimit-Policy',
                  },
                },
              }
            ),
            '503': errorResponse(
              'Extension ingest is temporarily unavailable due to a transient upstream or database outage (`code: "SERVICE_UNAVAILABLE"`). Always returned with `Cache-Control: no-store`, `X-Content-Type-Options: nosniff`, `RateLimit-Limit`, `RateLimit-Remaining`, `RateLimit-Reset`, `RateLimit-Policy: 15;w=60`, and `Access-Control-Expose-Headers`.',
              {
                'Cache-Control': {
                  description:
                    'Never cached: service unavailable responses are non-cacheable (`no-store`).',
                  schema: { type: 'string', example: 'no-store' },
                },
                'X-Content-Type-Options': {
                  description: 'Prevents MIME sniffing (`nosniff`).',
                  schema: { type: 'string', example: 'nosniff' },
                },
                'RateLimit-Limit': {
                  description:
                    'Maximum requests permitted in the active 60-second per-instance rate-limit window.',
                  schema: { type: 'integer', example: 15 },
                },
                'RateLimit-Remaining': {
                  description:
                    'Remaining requests in the active rate-limit window.',
                  schema: { type: 'integer', example: 14 },
                },
                'RateLimit-Reset': {
                  description:
                    'Seconds until the active rate-limit window resets.',
                  schema: { type: 'integer', example: 60 },
                },
                'RateLimit-Policy': {
                  description:
                    'Structured RFC RateLimit-Policy header advertising the 15 requests per minute quota (`15;w=60`).',
                  schema: { type: 'string', example: '15;w=60' },
                },
                'Access-Control-Expose-Headers': {
                  description:
                    'Exposes rate-limit response headers to browser clients.',
                  schema: {
                    type: 'string',
                    example:
                      'RateLimit-Limit, RateLimit-Remaining, RateLimit-Reset, RateLimit-Policy',
                  },
                },
              }
            ),
          },
        },
      },
      '/api/v1/rate/extension/observation': {
        post: {
          operationId: 'submitExtensionObservation',
          summary:
            'Submit an ExtensionObservation v1 price and stock snapshot to the quarantine table',
          description:
            'Accepts a pseudonymous `submitterId` UUID and a strict `ExtensionObservationV1` payload (`schema_version: 1`) from an opted-in browser extension install (`chrome-extension://`, `moz-extension://`, `extension://` origins or non-browser callers without an `http(s)://` `Origin`) and stores it in quarantine via `submit_extension_observation` RPC with a salted HMAC-SHA256 network prefix hash (raw client IPs are never stored). Refuses `http(s)://` web page origins (`403 CROSS_SITE`), non-JSON bodies (`415`), and bodies over 8,192 bytes (`413`). Returns `404 NOT_ENABLED` when `RATE_EXTENSION_OBSERVATIONS` is not `"1"` or `503 OBSERVATIONS_UNAVAILABLE` when secrets or RPCs are unavailable. Rate limited per instance at 60 requests/min per IP (`Retry-After: 60`) and by DB-side per-submitter/per-network hourly limits (`Retry-After: 3600`). Always sets `Cache-Control: no-store`.',
          tags: ['URL Inspector & Extension MV3'],
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['submitterId', 'observation'],
                  properties: {
                    submitterId: {
                      type: 'string',
                      format: 'uuid',
                      description:
                        'Pseudonymous submitter UUID created by POST /api/v1/rate/extension/submitter.',
                    },
                    observation: {
                      $ref: '#/components/schemas/ExtensionObservationV1',
                    },
                  },
                },
              },
            },
          },
          responses: {
            '200': {
              description:
                'Observation stored in quarantine (`Cache-Control: no-store`).',
              content: jsonBody({
                type: 'object',
                required: ['ok', 'status'],
                properties: {
                  ok: { type: 'boolean', example: true },
                  status: {
                    type: 'string',
                    enum: ['quarantined', 'received'],
                    example: 'quarantined',
                  },
                },
              }),
            },
            '400': errorResponse(
              'Invalid `submitterId` (`code: "INVALID_SUBMITTER"`) or refused `observation` (`code: "INVALID_OBSERVATION"`, with `field` naming the failed validation rule).'
            ),
            '403': errorResponse(
              'Web page `Origin` (`http://` or `https://`) refused (`code: "CROSS_SITE"`).'
            ),
            '404': errorResponse(
              'Extension observations disabled (`code: "NOT_ENABLED"`) or unknown `submitterId` (`code: "UNKNOWN_SUBMITTER"`).'
            ),
            '413': errorResponse(
              'Request body exceeds 8,192 bytes (`code: "PAYLOAD_TOO_LARGE"`).'
            ),
            '415': errorResponse(
              'Unsupported `Content-Type`; send `application/json` (`code: "UNSUPPORTED_MEDIA_TYPE"`).'
            ),
            '429': {
              ...errorResponse(
                'Per-IP (60/min, `RateLimit-Policy: 60;w=60`) or DB per-submitter/per-network hourly observation limit exceeded (DB SQLSTATE `54000`). Both paths return `Cache-Control: no-store`, `Vary: Origin`, and `X-Content-Type-Options: nosniff` (global Next.js header). Per-IP sliding-window 429s return `Retry-After`, `RateLimit-*`, and `Access-Control-Expose-Headers: Retry-After, RateLimit-Limit, RateLimit-Remaining, RateLimit-Reset, RateLimit-Policy, X-Rate-Data-Freshness` (appended by shared `rateLimitExceededResponse`, though this route does not emit `X-Rate-Data-Freshness`). DB SQLSTATE `54000` 429s return `Retry-After: 3600` (hourly limits; `60` if `DETAIL "submitter"`), omit `RateLimit-*` headers, and emit `Access-Control-Expose-Headers: Retry-After`. The body has `code: "RATE_LIMIT_EXCEEDED"`.'
              ),
              headers: {
                'Cache-Control': NO_STORE_CACHE_CONTROL_HEADER,
                Vary: ORIGIN_VARY_HEADER,
                'X-Content-Type-Options': X_CONTENT_TYPE_OPTIONS_HEADER,
                'Retry-After': {
                  description:
                    'Seconds to wait before retrying (per-IP sliding-window reset seconds up to `60`, `3600` for DB SQLSTATE `54000` hourly limits, or `60` if `DETAIL "submitter"`).',
                  schema: { type: 'integer', example: 60 },
                },
                'RateLimit-Limit': {
                  description:
                    'Maximum requests permitted in the active 60-second per-IP window (`60`). Omitted on DB SQLSTATE `54000` 429s.',
                  schema: { type: 'integer', example: 60 },
                },
                'RateLimit-Remaining': {
                  description:
                    'Remaining requests in the active 60-second per-IP window (`0` on per-IP 429s). Omitted on DB SQLSTATE `54000` 429s.',
                  schema: { type: 'integer', example: 0 },
                },
                'RateLimit-Reset': {
                  description:
                    'Seconds until the active 60-second per-IP window resets. Omitted on DB SQLSTATE `54000` 429s.',
                  schema: { type: 'integer', example: 60 },
                },
                'RateLimit-Policy': {
                  description:
                    'Structured RFC RateLimit-Policy header advertising the 60 requests per minute per-IP quota (`60;w=60`). Omitted on DB SQLSTATE `54000` 429s.',
                  schema: { type: 'string', example: '60;w=60' },
                },
                'Access-Control-Expose-Headers': {
                  description:
                    'Per-IP sliding-window 429s emit `Retry-After, RateLimit-Limit, RateLimit-Remaining, RateLimit-Reset, RateLimit-Policy, X-Rate-Data-Freshness` (appended by shared `rateLimitExceededResponse`, though this route does not emit `X-Rate-Data-Freshness`). DB SQLSTATE `54000` 429s omit `RateLimit-*` and emit `Retry-After` only.',
                  schema: {
                    type: 'string',
                    example:
                      'Retry-After, RateLimit-Limit, RateLimit-Remaining, RateLimit-Reset, RateLimit-Policy, X-Rate-Data-Freshness',
                  },
                },
              },
            },
            '502': errorResponse(
              'Database RPC could not store the observation (`code: "PERSIST_FAILED"`).'
            ),
            '503': errorResponse(
              'Observation ingest secrets or RPCs are not configured (`code: "OBSERVATIONS_UNAVAILABLE"`).'
            ),
          },
        },
      },
      '/api/v1/rate/extension/submitter': {
        post: {
          operationId: 'registerExtensionSubmitter',
          summary:
            'Register a pseudonymous submitter UUID for opted-in extension observations',
          description:
            'Creates a new pseudonymous `submitterId` UUID for an opted-in browser extension install via `register_extension_submitter` RPC (no request body required). Refuses `http(s)://` web page origins (`403 CROSS_SITE`), disabled feature flags (`404 NOT_ENABLED`), and unconfigured secrets/RPCs (`503 OBSERVATIONS_UNAVAILABLE`). Rate limited at 10 registrations/min per IP (`Retry-After: 60`) and DB-side network/global limits. Always sets `Cache-Control: no-store`.',
          tags: ['URL Inspector & Extension MV3'],
          responses: {
            '200': {
              description:
                'Pseudonymous submitter UUID issued (`Cache-Control: no-store`).',
              content: jsonBody({
                type: 'object',
                required: ['ok', 'submitterId'],
                properties: {
                  ok: { type: 'boolean', example: true },
                  submitterId: { type: 'string', format: 'uuid' },
                },
              }),
            },
            '403': errorResponse(
              'Web page `Origin` (`http://` or `https://`) refused (`code: "CROSS_SITE"`).'
            ),
            '404': errorResponse(
              'Extension observations are not enabled (`code: "NOT_ENABLED"`).'
            ),
            '429': {
              ...errorResponse(
                'Too many submitter registrations (max 10/min per IP, `RateLimit-Policy: 10;w=60`, or DB SQLSTATE `54000` limit exceeded). Both paths return `Cache-Control: no-store`, `Vary: Origin`, and `X-Content-Type-Options: nosniff` (global Next.js header). Per-IP sliding-window 429s return `Retry-After`, `RateLimit-*`, and `Access-Control-Expose-Headers: Retry-After, RateLimit-Limit, RateLimit-Remaining, RateLimit-Reset, RateLimit-Policy, X-Rate-Data-Freshness` (appended by shared `rateLimitExceededResponse`, though this route does not emit `X-Rate-Data-Freshness`). DB SQLSTATE `54000` 429s return `Retry-After: 3600` for hourly limits or `60` for the per-minute global register brake (`DETAIL "submitter"`), omit `RateLimit-*` headers, and emit `Access-Control-Expose-Headers: Retry-After`. The body has `code: "RATE_LIMIT_EXCEEDED"`.'
              ),
              headers: {
                'Cache-Control': NO_STORE_CACHE_CONTROL_HEADER,
                Vary: ORIGIN_VARY_HEADER,
                'X-Content-Type-Options': X_CONTENT_TYPE_OPTIONS_HEADER,
                'Retry-After': {
                  description:
                    'Seconds to wait before retrying (per-IP sliding-window reset seconds up to `60`, `3600` for DB SQLSTATE `54000` hourly limits, or `60` for the per-minute global register brake with `DETAIL "submitter"`).',
                  schema: { type: 'integer', example: 60 },
                },
                'RateLimit-Limit': {
                  description:
                    'Maximum requests permitted in the active 60-second per-IP window (`10`). Omitted on DB SQLSTATE `54000` 429s.',
                  schema: { type: 'integer', example: 10 },
                },
                'RateLimit-Remaining': {
                  description:
                    'Remaining requests in the active 60-second per-IP window (`0` on per-IP 429s). Omitted on DB SQLSTATE `54000` 429s.',
                  schema: { type: 'integer', example: 0 },
                },
                'RateLimit-Reset': {
                  description:
                    'Seconds until the active 60-second per-IP window resets. Omitted on DB SQLSTATE `54000` 429s.',
                  schema: { type: 'integer', example: 60 },
                },
                'RateLimit-Policy': {
                  description:
                    'Structured RFC RateLimit-Policy header advertising the 10 requests per minute per-IP quota (`10;w=60`). Omitted on DB SQLSTATE `54000` 429s.',
                  schema: { type: 'string', example: '10;w=60' },
                },
                'Access-Control-Expose-Headers': {
                  description:
                    'Per-IP sliding-window 429s emit `Retry-After, RateLimit-Limit, RateLimit-Remaining, RateLimit-Reset, RateLimit-Policy, X-Rate-Data-Freshness` (appended by shared `rateLimitExceededResponse`, though this route does not emit `X-Rate-Data-Freshness`). DB SQLSTATE `54000` 429s omit `RateLimit-*` and emit `Retry-After` only.',
                  schema: {
                    type: 'string',
                    example:
                      'Retry-After, RateLimit-Limit, RateLimit-Remaining, RateLimit-Reset, RateLimit-Policy, X-Rate-Data-Freshness',
                  },
                },
              },
            },
            '502': errorResponse(
              'Could not create or persist a submitter id (`code: "PERSIST_FAILED"`).'
            ),
            '503': errorResponse(
              'Observation ingest secrets or RPCs are not configured (`code: "OBSERVATIONS_UNAVAILABLE"`).'
            ),
          },
        },
        delete: {
          operationId: 'deleteExtensionSubmitter',
          summary:
            'Delete a pseudonymous submitter and erase all of its quarantined observations',
          description:
            'Right-to-erasure endpoint: deletes the `submitterId` and all observations it submitted via `delete_extension_submitter` RPC. Returns `{ ok: true }` idempotently whether or not the id existed. Refuses `http(s)://` web page origins (`403 CROSS_SITE`), non-JSON `Content-Type` (`415`), and payloads over 1,024 bytes (`413`). Rate limited at 10 deletes/min per IP (`Retry-After: 60`). Always sets `Cache-Control: no-store`.',
          tags: ['URL Inspector & Extension MV3'],
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['submitterId'],
                  properties: {
                    submitterId: {
                      type: 'string',
                      format: 'uuid',
                      description:
                        'Pseudonymous submitter UUID to delete along with its observations.',
                    },
                  },
                },
              },
            },
          },
          responses: {
            '200': {
              description:
                'Submitter and its observations erased (idempotent, `Cache-Control: no-store`).',
              content: jsonBody({
                type: 'object',
                required: ['ok'],
                properties: {
                  ok: { type: 'boolean', example: true },
                },
              }),
            },
            '400': errorResponse(
              'Provide `submitterId` as a valid UUID (`code: "INVALID_SUBMITTER"`).'
            ),
            '403': errorResponse(
              'Web page `Origin` (`http://` or `https://`) refused (`code: "CROSS_SITE"`).'
            ),
            '404': errorResponse(
              'Extension observations are not enabled (`code: "NOT_ENABLED"`).'
            ),
            '413': errorResponse(
              'Request body exceeds 1,024 bytes (`code: "PAYLOAD_TOO_LARGE"`).'
            ),
            '415': errorResponse(
              'Unsupported `Content-Type`; send `application/json` (`code: "UNSUPPORTED_MEDIA_TYPE"`).'
            ),
            '429': {
              ...errorResponse(
                'Too many submitter delete requests (max 10/min per IP, `RateLimit-Policy: 10;w=60`, or DB SQLSTATE `54000` limit exceeded). Both paths return `Cache-Control: no-store`, `Vary: Origin`, and `X-Content-Type-Options: nosniff` (global Next.js header). Per-IP sliding-window 429s return `Retry-After`, `RateLimit-*`, and `Access-Control-Expose-Headers: Retry-After, RateLimit-Limit, RateLimit-Remaining, RateLimit-Reset, RateLimit-Policy, X-Rate-Data-Freshness` (appended by shared `rateLimitExceededResponse`, though this route does not emit `X-Rate-Data-Freshness`). DB SQLSTATE `54000` 429s return `Retry-After: 3600` (hourly limits; `60` if `DETAIL "submitter"`), omit `RateLimit-*` headers, and emit `Access-Control-Expose-Headers: Retry-After`. The body has `code: "RATE_LIMIT_EXCEEDED"`.'
              ),
              headers: {
                'Cache-Control': NO_STORE_CACHE_CONTROL_HEADER,
                Vary: ORIGIN_VARY_HEADER,
                'X-Content-Type-Options': X_CONTENT_TYPE_OPTIONS_HEADER,
                'Retry-After': {
                  description:
                    'Seconds to wait before retrying (per-IP sliding-window reset seconds up to `60`, `3600` for DB SQLSTATE `54000` hourly limits, or `60` if `DETAIL "submitter"`).',
                  schema: { type: 'integer', example: 60 },
                },
                'RateLimit-Limit': {
                  description:
                    'Maximum requests permitted in the active 60-second per-IP window (`10`). Omitted on DB SQLSTATE `54000` 429s.',
                  schema: { type: 'integer', example: 10 },
                },
                'RateLimit-Remaining': {
                  description:
                    'Remaining requests in the active 60-second per-IP window (`0` on per-IP 429s). Omitted on DB SQLSTATE `54000` 429s.',
                  schema: { type: 'integer', example: 0 },
                },
                'RateLimit-Reset': {
                  description:
                    'Seconds until the active 60-second per-IP window resets. Omitted on DB SQLSTATE `54000` 429s.',
                  schema: { type: 'integer', example: 60 },
                },
                'RateLimit-Policy': {
                  description:
                    'Structured RFC RateLimit-Policy header advertising the 10 requests per minute per-IP quota (`10;w=60`). Omitted on DB SQLSTATE `54000` 429s.',
                  schema: { type: 'string', example: '10;w=60' },
                },
                'Access-Control-Expose-Headers': {
                  description:
                    'Per-IP sliding-window 429s emit `Retry-After, RateLimit-Limit, RateLimit-Remaining, RateLimit-Reset, RateLimit-Policy, X-Rate-Data-Freshness` (appended by shared `rateLimitExceededResponse`, though this route does not emit `X-Rate-Data-Freshness`). DB SQLSTATE `54000` 429s omit `RateLimit-*` and emit `Retry-After` only.',
                  schema: {
                    type: 'string',
                    example:
                      'Retry-After, RateLimit-Limit, RateLimit-Remaining, RateLimit-Reset, RateLimit-Policy, X-Rate-Data-Freshness',
                  },
                },
              },
            },
            '502': errorResponse(
              'Database RPC failed (`code: "PERSIST_FAILED"`).'
            ),
            '503': errorResponse(
              'Observation RPC is unavailable (`code: "OBSERVATIONS_UNAVAILABLE"`).'
            ),
          },
        },
      },
      '/api/v1/rate/merchants': {
        get: {
          operationId: 'listMerchants',
          summary:
            'List e-commerce merchants with Dual Risk Score (DOSafe + AI Seeding Risk)',
          description:
            'Returns verified merchants (`rate.merchants`) with filter support for platform, Official Mall status, minimum trust score, search query, and sorting. `risk_score` is the combined risk; `review_risk_score` is only the part measured on reviews, null for a store with no analysed review.',
          tags: ['Merchants & Dual Risk Score'],
          parameters: [
            {
              name: 'platform',
              in: 'query',
              description: 'Filter by marketplace platform',
              schema: {
                type: 'string',
                enum: supportedPlatforms,
              },
            },
            {
              name: 'officialOnly',
              in: 'query',
              description:
                'Set to true (or `official=1`) to return only Official Mall stores',
              schema: { type: 'boolean' },
            },
            {
              name: 'min_trust',
              in: 'query',
              description:
                'Minimum merchant trust score (0-100); alias `minTrust` is also accepted',
              schema: { type: 'number' },
            },
            {
              name: 'q',
              in: 'query',
              description: 'Search merchant name or shop slug',
              schema: { type: 'string' },
            },
            {
              name: 'sort',
              in: 'query',
              description: 'Sort order for returned merchants',
              schema: {
                type: 'string',
                enum: [
                  'trust_desc',
                  'products_desc',
                  'seeding_asc',
                  'followers_desc',
                ],
                default: 'trust_desc',
              },
            },
            {
              name: 'limit',
              in: 'query',
              description: 'Maximum number of merchants to return (1-100)',
              schema: { type: 'number', default: 50 },
            },
          ],
          responses: {
            '200': {
              description: 'Array of merchant trust profiles.',
              headers: {
                'Cache-Control': publicCacheControlHeader(
                  'public, s-maxage=60, stale-while-revalidate=300'
                ),
                ...STATIC_PUBLIC_200_RUNTIME_HEADERS,
              },
              content: jsonBody({
                type: 'object',
                properties: {
                  ok: { type: 'boolean', example: true },
                  count: { type: 'integer' },
                  data: { type: 'array', items: MERCHANT_REF },
                },
              }),
            },
            '400': publicNoStoreErrorResponse(
              'Unknown `platform` filter value or malformed/invalid request URL.'
            ),
            '500': publicNoStoreErrorResponse(
              'Unexpected server or database error while listing merchants.'
            ),
            '503': publicNoStoreErrorResponse(
              'Merchants list is temporarily unavailable because the primary catalog read failed or the Supabase client is unavailable.'
            ),
          },
        },
      },
      '/api/v1/rate/merchants/directory': {
        get: {
          operationId: 'getMerchantDirectoryPage',
          summary:
            'Paginated merchant directory with risk tier, seeding tier & platform filters',
          description:
            'Returns one page (`items`, `matched`, `offset`) of the `/merchants` directory filtered by search query, platform, Official Mall status, trust risk tier (`safe`, `moderate`, `warning`), AI seeding tier (`low`, `elevated`), and sort order. `risk_score` is the combined risk; `review_risk_score` is only the part measured on reviews, null for a store with no analysed review.',
          tags: ['Merchants & Dual Risk Score'],
          parameters: [
            {
              name: 'q',
              in: 'query',
              description: 'Search merchant name, shop ID, or slug',
              schema: { type: 'string' },
            },
            {
              name: 'platform',
              in: 'query',
              description: 'Filter by marketplace platform or `all`',
              schema: {
                type: 'string',
                enum: [...supportedPlatforms, 'all'],
                default: 'all',
              },
            },
            {
              name: 'official',
              in: 'query',
              description:
                'Set to `true` or `1` to return only Official Mall stores (`officialOnly` alias is also accepted)',
              schema: { type: 'boolean' },
            },
            {
              name: 'risk',
              in: 'query',
              description:
                'Trust score tier (`all`, `safe` >= 80, `moderate` 60-79, `warning` < 60)',
              schema: {
                type: 'string',
                enum: ['all', 'safe', 'moderate', 'warning'],
                default: 'all',
              },
            },
            {
              name: 'seeding',
              in: 'query',
              description:
                'AI seeding risk tier (`all`, `low` <= 15, `elevated` > 15). Stores with no analysed reviews match neither tier.',
              schema: {
                type: 'string',
                enum: ['all', 'low', 'elevated'],
                default: 'all',
              },
            },
            {
              name: 'sort',
              in: 'query',
              description: 'Sort order for directory entries',
              schema: {
                type: 'string',
                enum: [
                  'trust_desc',
                  'products_desc',
                  'seeding_asc',
                  'followers_desc',
                ],
                default: 'trust_desc',
              },
            },
            {
              name: 'offset',
              in: 'query',
              description: 'Pagination offset (0-100000)',
              schema: { type: 'number', default: 0 },
            },
            {
              name: 'limit',
              in: 'query',
              description: 'Page size (1-500)',
              schema: { type: 'number', default: 48 },
            },
          ],
          responses: {
            '200': {
              description:
                'Paginated merchant directory slice with total matched count.',
              headers: {
                'Cache-Control': publicCacheControlHeader(
                  'public, s-maxage=60, stale-while-revalidate=300'
                ),
                ...STATIC_PUBLIC_200_RUNTIME_HEADERS,
              },
              content: jsonBody({
                type: 'object',
                properties: {
                  ok: { type: 'boolean', example: true },
                  data: {
                    type: 'object',
                    properties: {
                      items: { type: 'array', items: MERCHANT_REF },
                      matched: {
                        type: 'integer',
                        description: 'Stores matching the filters.',
                      },
                      offset: { type: 'integer' },
                    },
                  },
                },
              }),
            },
            '400': publicNoStoreErrorResponse(
              'Invalid, oversized, or malformed request URL (over 8,192 characters, over 64 query parameters, containing control characters or lone surrogates, protocol-relative, or malformed; `code: "INVALID_QUERY"`).'
            ),
            '500': publicNoStoreErrorResponse(
              'Unexpected server or database error while loading merchant directory.'
            ),
            '503': publicNoStoreErrorResponse(
              'Merchant directory is temporarily unavailable due to an upstream merchant catalog outage (`code: "SERVICE_UNAVAILABLE"`, `Cache-Control: no-store`, `X-Content-Type-Options: nosniff`).'
            ),
          },
        },
      },
      '/api/v1/rate/merchants/{id}': {
        get: {
          operationId: 'getMerchantById',
          summary:
            'Get detailed merchant audit profile, seeding breakdown & active listings',
          description:
            'Fetches a single merchant by UUID, slug, or `platform_shop_id` along with its active marketplace listings, recent reviews, and AI review seeding distribution. Optional `?locale=vi|en` (defaults to `vi`) attaches additive canonical `display_name` on `listings[].master_product` and `product_display_name` on `recent_reviews[]` while preserving raw `name` and `product_title` unchanged. Optional `offset` (0-50000) and `limit` (1-100) paginate `listings[]`. `risk_score` is the combined risk; `review_risk_score` is only the part measured on reviews, null for a store with no analysed review.',
          tags: ['Merchants & Dual Risk Score'],
          parameters: [
            {
              name: 'id',
              in: 'path',
              required: true,
              description: 'Merchant UUID, shop_slug, or platform_shop_id',
              schema: { type: 'string' },
            },
            {
              name: 'locale',
              in: 'query',
              required: false,
              description:
                'Optional display language (`vi` or `en`; defaults to `vi`) for additive canonical `display_name` on `listings[].master_product` and `product_display_name` on `recent_reviews[]` while preserving raw `name` and `product_title` unchanged.',
              schema: {
                type: 'string',
                enum: ['vi', 'en'],
                default: 'vi',
              },
            },
            {
              name: 'offset',
              in: 'query',
              required: false,
              description:
                'Optional pagination offset for `data.listings[]` (0-50000, default 0 when pagination is requested; clamped to bounds). When both `offset` and `limit` are omitted, the full cached listings window is returned.',
              schema: {
                type: 'integer',
                minimum: 0,
                maximum: 50000,
                default: 0,
              },
            },
            {
              name: 'limit',
              in: 'query',
              required: false,
              description:
                'Optional page size for `data.listings[]` (1-100, default 10 when pagination is requested; clamped to bounds). When both `offset` and `limit` are omitted, the full cached listings window is returned.',
              schema: {
                type: 'integer',
                minimum: 1,
                maximum: 100,
                default: 10,
              },
            },
          ],
          responses: {
            '200': {
              description:
                'Detailed merchant audit profile with active listings (additive `listings[].master_product.display_name`) and recent reviews (additive `recent_reviews[].product_display_name`).',
              headers: {
                'Cache-Control': publicCacheControlHeader(
                  'public, s-maxage=60, stale-while-revalidate=300'
                ),
                ...STATIC_PUBLIC_200_RUNTIME_HEADERS,
              },
              content: jsonBody({
                type: 'object',
                properties: {
                  ok: { type: 'boolean', example: true },
                  data: {
                    allOf: [
                      MERCHANT_REF,
                      {
                        type: 'object',
                        properties: {
                          listings: {
                            type: 'array',
                            items: {
                              type: 'object',
                              additionalProperties: true,
                              properties: {
                                id: { type: 'string', format: 'uuid' },
                                platform: { type: 'string' },
                                platform_item_id: { type: 'string' },
                                title: { type: 'string' },
                                price_current: { type: 'number' },
                                price_original: { type: ['number', 'null'] },
                                currency: {
                                  type: 'string',
                                  enum: ['VND', 'PCT'],
                                },
                                stock: { type: 'integer' },
                                historical_sold: { type: 'integer' },
                                historical_sold_display: {
                                  type: ['string', 'null'],
                                },
                                rating_star: { type: 'number' },
                                rating_count: { type: 'integer' },
                                url: { type: 'string' },
                                image: { type: ['string', 'null'] },
                                availability: { type: ['string', 'null'] },
                                master_product: {
                                  type: ['object', 'null'],
                                  additionalProperties: true,
                                  properties: {
                                    id: { type: 'string', format: 'uuid' },
                                    slug: { type: 'string' },
                                    name: { type: 'string' },
                                    display_name: DISPLAY_NAME_SCHEMA,
                                    display_names: {
                                      type: 'object',
                                      additionalProperties: {
                                        type: 'string',
                                      },
                                    },
                                    brand: { type: 'string' },
                                    category_slug: { type: 'string' },
                                    market_min_price: { type: 'number' },
                                    market_max_price: { type: 'number' },
                                    merchant_count: { type: 'integer' },
                                    updated_at: {
                                      type: ['string', 'null'],
                                      format: 'date-time',
                                      description:
                                        'Last update timestamp of the master product (`rate.master_products.updated_at`). Included in `X-Rate-Data-Freshness` computation.',
                                    },
                                  },
                                },
                                discount_analysis: {
                                  anyOf: [
                                    {
                                      $ref: '#/components/schemas/OfferDiscountAnalysis',
                                    },
                                    { type: 'null' },
                                  ],
                                },
                              },
                            },
                          },
                          recent_reviews: {
                            type: 'array',
                            items: {
                              $ref: '#/components/schemas/MerchantRecentReviewItem',
                            },
                          },
                        },
                      },
                    ],
                  },
                },
              }),
            },
            '400': publicNoStoreErrorResponse(
              'Invalid merchant identifier, or invalid, oversized, or malformed request query URL (over 8,192 characters, over 64 query parameters, containing control characters or lone surrogates, protocol-relative, or malformed; `code: "INVALID_QUERY"`).'
            ),
            '404': publicNoStoreErrorResponse(
              'Merchant not found (`code: "NOT_FOUND"`).'
            ),
            '500': publicNoStoreErrorResponse(
              'Unexpected server or database error while loading merchant profile.'
            ),
            '503': publicNoStoreErrorResponse(
              'Merchant profile is temporarily unavailable due to an upstream data outage (`code: "SERVICE_UNAVAILABLE"`, `Cache-Control: no-store`, `X-Content-Type-Options: nosniff`).'
            ),
          },
        },
      },
      '/api/v1/rate/merchants/{id}/bait-report': {
        get: {
          operationId: 'getMyMerchantBaitReport',
          summary: 'Read caller own SEO bait-price report for a merchant',
          description:
            'Returns the authenticated caller own active or retracted bait-price report for the given merchant (and optional `?productId=<uuid>`). Never exposes other users reports. Always responds with `Cache-Control: private, no-store`.',
          tags: ['Merchants & Dual Risk Score'],
          parameters: [
            {
              name: 'id',
              in: 'path',
              required: true,
              description: 'Merchant UUID',
              schema: { type: 'string', format: 'uuid' },
            },
            {
              name: 'productId',
              in: 'query',
              required: false,
              description: 'Optional listing UUID to scope the report',
              schema: { type: 'string', format: 'uuid' },
            },
          ],
          responses: {
            '200': {
              description: 'Caller own bait report or null.',
              content: jsonBody({
                type: 'object',
                properties: {
                  ok: { type: 'boolean', const: true },
                  data: {
                    type: 'object',
                    properties: {
                      report: {
                        type: ['object', 'null'],
                        properties: {
                          id: { type: 'string', format: 'uuid' },
                          merchant_id: { type: 'string', format: 'uuid' },
                          product_id: {
                            type: ['string', 'null'],
                            format: 'uuid',
                          },
                          reason: {
                            type: 'string',
                            enum: [
                              'messaged_out_of_stock',
                              'quoted_higher_price',
                              'bait_switch_model',
                            ],
                          },
                          listed_price_vnd: { type: ['integer', 'null'] },
                          quoted_price_vnd: { type: ['integer', 'null'] },
                          status: {
                            type: 'string',
                            enum: ['active', 'retracted', 'dismissed'],
                          },
                          updated_at: { type: 'string', format: 'date-time' },
                        },
                      },
                    },
                  },
                },
              }),
            },
            '400': errorResponse('Invalid merchant or product UUID.'),
            '401': errorResponse('Authentication required.'),
            '403': errorResponse('Origin not allowed.'),
          },
        },
        post: {
          operationId: 'submitMerchantBaitReport',
          summary:
            'Submit, update, or retract a shopper SEO bait-price / out-of-stock report',
          description:
            'Authenticated endpoint for Rate Web and Browser Extension users to report a merchant advertising a low SEO bait price while reporting out of stock or quoting a higher price on inquiry. Enforces verified >= 7-day account eligibility, 10 reports/24h rate limit, strict Web/Extension CORS/CSRF allowlist, and `Cache-Control: private, no-store`. Public warnings appear only once at least 3 distinct eligible buyers report within 90 days.',
          tags: ['Merchants & Dual Risk Score'],
          parameters: [
            {
              name: 'id',
              in: 'path',
              required: true,
              description: 'Merchant UUID',
              schema: { type: 'string', format: 'uuid' },
            },
          ],
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: {
                    action: {
                      type: 'string',
                      enum: ['report', 'retract'],
                      default: 'report',
                    },
                    productId: { type: ['string', 'null'], format: 'uuid' },
                    reason: {
                      type: 'string',
                      enum: [
                        'messaged_out_of_stock',
                        'quoted_higher_price',
                        'bait_switch_model',
                      ],
                    },
                    listedPriceVnd: { type: ['integer', 'null'], minimum: 1 },
                    quotedPriceVnd: { type: ['integer', 'null'], minimum: 1 },
                    note: { type: ['string', 'null'], maxLength: 280 },
                  },
                },
              },
            },
          },
          responses: {
            '200': {
              description: 'Report recorded or retracted.',
              content: jsonBody({
                type: 'object',
                properties: {
                  ok: { type: 'boolean', const: true },
                  data: {
                    type: 'object',
                    properties: {
                      report: {
                        type: ['object', 'null'],
                        properties: {
                          id: { type: 'string', format: 'uuid' },
                          merchant_id: { type: 'string', format: 'uuid' },
                          product_id: {
                            type: ['string', 'null'],
                            format: 'uuid',
                          },
                          reason: {
                            type: 'string',
                            enum: [
                              'messaged_out_of_stock',
                              'quoted_higher_price',
                              'bait_switch_model',
                            ],
                          },
                          listed_price_vnd: { type: ['integer', 'null'] },
                          quoted_price_vnd: { type: ['integer', 'null'] },
                          status: {
                            type: 'string',
                            enum: ['active', 'retracted', 'dismissed'],
                          },
                          updated_at: { type: 'string', format: 'date-time' },
                        },
                      },
                      status: {
                        type: 'string',
                        enum: ['active', 'retracted'],
                      },
                      changed: { type: 'boolean' },
                    },
                  },
                },
              }),
            },
            '400': errorResponse('Invalid input payload or product ownership.'),
            '401': errorResponse('Authentication required.'),
            '403': errorResponse(
              'Account ineligible (< 7 days or unverified), report dismissed, or disallowed Origin.'
            ),
            '404': errorResponse('Merchant or product not found.'),
            '429': rateLimitedResponse(
              'Rate limit exceeded (maximum 10 merchant bait reports per 24 hours). Returns `Cache-Control: private, no-store`, `Vary: Origin`, `X-Content-Type-Options: nosniff` (global Next.js header), `Retry-After`, `RateLimit-Limit`, `RateLimit-Remaining`, `RateLimit-Reset`, `RateLimit-Policy: 10;w=86400`, and `Access-Control-Expose-Headers`.',
              86400,
              10,
              {
                'Cache-Control': PRIVATE_NO_STORE_CACHE_CONTROL_HEADER,
                Vary: ORIGIN_VARY_HEADER,
                'X-Content-Type-Options': X_CONTENT_TYPE_OPTIONS_HEADER,
                'Access-Control-Expose-Headers': {
                  description:
                    'Exposes retry and rate-limit response headers to browser clients. The shared `rateLimitExceededResponse` helper also appends `X-Rate-Data-Freshness`, though this route does not emit that header.',
                  schema: {
                    type: 'string',
                    example:
                      'Retry-After, RateLimit-Limit, RateLimit-Remaining, RateLimit-Reset, RateLimit-Policy, X-Rate-Data-Freshness',
                  },
                },
              }
            ),
          },
        },
      },
      '/api/v1/rate/reviews': {
        get: {
          operationId: 'listProductReviews',
          summary: 'List AI-audited reviews for a master product',
          description:
            'Returns user and marketplace reviews for a given `masterProductId` or `slug` (one of them is required), with the AI audit of each review (`verdict`, `fake_probability`, `flag_category`) and the product review summary.',
          tags: ['Community Reviews & Voting'],
          parameters: [
            {
              name: 'masterProductId',
              in: 'query',
              description:
                'Canonical master product UUID (`rate.master_products.id`); alias `productId` is also accepted',
              schema: { type: 'string', format: 'uuid' },
            },
            {
              name: 'slug',
              in: 'query',
              description: 'Master product slug',
              schema: { type: 'string', maxLength: 120 },
            },
            {
              name: 'hideFake',
              in: 'query',
              description:
                'When true, keep only reviews whose `flag_category` is `authentic` (a review with no flag counts as authentic) and whose verdict is not `fake`, and drop analyzed reviews excluded from the rating (`include_in_rating` false or no positive helpfulness weight). This removes AI seeding, coin spam, competitor sabotage and review bombing as well as rating-excluded reviews. Reviews pending analysis (verdict `unanalyzed`) stay.',
              schema: { type: 'boolean' },
            },
            {
              name: 'star',
              in: 'query',
              description:
                'Optional exact rating filter (integer 1 to 5). Filters returned reviews and `totalCount` to that star tier.',
              schema: { type: 'integer', minimum: 1, maximum: 5 },
            },
            {
              name: 'limit',
              in: 'query',
              description: 'Maximum number of reviews per page (1-200)',
              schema: {
                type: 'integer',
                minimum: 1,
                maximum: 200,
                default: 50,
              },
            },
            {
              name: 'cursor',
              in: 'query',
              description:
                'Opaque keyset pagination cursor returned as `nextCursor` by the previous page (ordered by `created_at` desc, `id` desc).',
              schema: { type: 'string', maxLength: 512 },
            },
          ],
          responses: {
            '200': {
              description: 'Paginated list of audited reviews.',
              headers: {
                'Cache-Control': publicCacheControlHeader(
                  'public, s-maxage=60, stale-while-revalidate=300'
                ),
                ...STATIC_PUBLIC_200_RUNTIME_HEADERS,
                'RateLimit-Limit': {
                  description:
                    'Static policy limit (120) emitted on 200 responses from shared public API CORS headers. Enforced per-instance limits are 60 req/min per client (plus 20 req/min per client and 300 req/min globally when `?cursor=` is present); 429 responses emit the tripped quota (`RateLimit-Limit: 60` for general reads, `20` for per-client `?cursor=`, or `300` for the global `?cursor=` ceiling).',
                  schema: { type: 'integer', example: 120 },
                },
                'RateLimit-Remaining': {
                  description:
                    'Static policy limit (120) emitted on 200 responses (the request still consumes the enforced 60 req/min quota, plus 20 req/min per client and 300 req/min global quotas when `?cursor=` is present, but the live remaining count is not reported on 200; 429 responses emit `RateLimit-Remaining: 0` for the tripped quota).',
                  schema: { type: 'integer', example: 120 },
                },
                'RateLimit-Policy': {
                  description:
                    'Structured RFC RateLimit-Policy header advertising the static 120 req/min policy and window duration in seconds (`120;w=60`) on 200 responses (429 responses emit `RateLimit-Policy: 60;w=60` for general reads, `20;w=60` for per-client `?cursor=`, or `300;w=60` for the global `?cursor=` ceiling).',
                  schema: { type: 'string', example: '120;w=60' },
                },
              },
              content: jsonBody({
                type: 'object',
                properties: {
                  ok: { type: 'boolean', example: true },
                  masterProductId: { type: 'string', format: 'uuid' },
                  count: {
                    type: 'integer',
                    description:
                      'Reviews in `data` for this page (after `star`, `hideFake`, `cursor`, and `limit`).',
                  },
                  totalCount: {
                    type: 'integer',
                    description:
                      'Total stored reviews for the product (filtered by `star` when specified) before `hideFake`, `cursor`, and `limit`.',
                  },
                  nextCursor: {
                    type: ['string', 'null'],
                    description:
                      'Opaque keyset cursor to pass as `?cursor=` for the next page, or null when no older reviews remain.',
                  },
                  hasMore: {
                    type: 'boolean',
                    description:
                      'True when additional matching reviews exist after this page.',
                  },
                  summary: {
                    anyOf: [
                      { $ref: '#/components/schemas/ReviewAnalysisSummary' },
                      { type: 'null' },
                    ],
                  },
                  data: {
                    type: 'array',
                    items: { ...REVIEW_ITEM_REF },
                  },
                },
              }),
            },
            '400': publicNoStoreErrorResponse(
              'Neither a valid `slug` (max 120 characters) nor a valid `masterProductId` was given, `star` (1-5) / `limit` (1-200) / `cursor` is invalid, or the request URL is invalid, oversized, or malformed (over 8,192 characters, over 64 query parameters, protocol-relative, non-`http:`/`https:` scheme, containing ASCII control characters or raw UTF-16 lone surrogates; `code: "INVALID_QUERY"`, `Cache-Control: no-store`, `X-Content-Type-Options: nosniff`).'
            ),
            '404': publicNoStoreErrorResponse(
              'Product not found, or not published (`code: "NOT_FOUND"`).'
            ),
            '429': publicRateLimitedResponse(
              'More than 60 requests per minute from this client IP (`RateLimit-Limit: 60`, `RateLimit-Policy: 60;w=60`), or more than 20 cursor-paginated requests per minute per client (`RateLimit-Limit: 20`, `RateLimit-Policy: 20;w=60`) / 300 per minute globally (`RateLimit-Limit: 300`, `RateLimit-Policy: 300;w=60`) when `?cursor=` is used (counted on each server instance).',
              60,
              60
            ),
            '500': publicNoStoreErrorResponse(
              'Unexpected server or database error while listing product reviews.'
            ),
            '503': publicNoStoreErrorResponse(
              'Reviews are temporarily unavailable due to an upstream reviews or product catalog outage (`code: "SERVICE_UNAVAILABLE"`, `Cache-Control: no-store`, `X-Content-Type-Options: nosniff`).'
            ),
          },
        },
        post: {
          operationId: 'submitCommunityReview',
          summary:
            'Submit a Rate community review with automated anti-seeding check',
          description:
            "Submits a community review for the signed-in user. By default (ReviewFormV2 enabled), the body must carry `formVersion: 2`, `criteriaRatings` (the category's criteria in half stars), `verdict` (20-300 characters after normalization), `pros` (1-5 items) and `cons` (1-5 items), with optional `comment` and `criterionPoints`; it is stored through `rate.submit_community_review_v2`, the star is computed from the criteria, and a field error comes back as `code: INVALID_REVIEW` with `fieldErrors`. When `NEXT_PUBLIC_RATE_REVIEW_FORM_V2=0` is explicitly set, non-listing-less items accept the legacy v1 body (`masterProductId`, `comment`) via `rate.submit_community_review`. Requires a Supabase access token; the reviewer type is decided by the database and cannot claim `expert`.",
          tags: ['Community Reviews & Voting'],
          security: [{ bearerAuth: [] }],
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  oneOf: [
                    {
                      title: 'ReviewFormV2Request',
                      description:
                        'Default structured review submission payload (ReviewFormV2).',
                      type: 'object',
                      required: [
                        'masterProductId',
                        'formVersion',
                        'criteriaRatings',
                        'verdict',
                        'pros',
                        'cons',
                      ],
                      properties: {
                        masterProductId: { type: 'string', format: 'uuid' },
                        formVersion: {
                          type: 'integer',
                          enum: [2],
                          description:
                            'Set to 2 for structured v2 reviews (default-on path).',
                        },
                        authorName: { type: 'string', maxLength: 120 },
                        variation: { type: 'string', maxLength: 200 },
                        comment: {
                          type: 'string',
                          maxLength: 3000,
                          description: 'Optional extra commentary in v2.',
                        },
                        criteriaRatings: {
                          type: 'object',
                          description:
                            'Category criterion scores (1-5 in half-star steps; required criterion must be rated).',
                          additionalProperties: {
                            type: ['number', 'null'],
                          },
                        },
                        verdict: {
                          type: 'string',
                          minLength: 20,
                          maxLength: 300,
                          description:
                            'Required one-line summary verdict in v2 (20-300 characters after normalization; raw input capped at 1200).',
                        },
                        pros: {
                          type: 'array',
                          minItems: 1,
                          maxItems: 5,
                          items: { type: 'string' },
                          description: 'Required list of 1-5 pros in v2.',
                        },
                        cons: {
                          type: 'array',
                          minItems: 1,
                          maxItems: 5,
                          items: { type: 'string' },
                          description: 'Required list of 1-5 cons in v2.',
                        },
                        criterionPoints: {
                          type: 'object',
                          description:
                            'Optional per-criterion pros and cons keyed by criterion slug in v2.',
                          additionalProperties:
                            CRITERION_POINTS_ADDITIONAL_PROPERTIES,
                        },
                      },
                    },
                    {
                      title: 'LegacyReviewV1Request',
                      description:
                        'Legacy review submission payload used only when NEXT_PUBLIC_RATE_REVIEW_FORM_V2=0.',
                      type: 'object',
                      required: ['masterProductId', 'comment'],
                      not: { required: ['formVersion'] },
                      properties: {
                        masterProductId: { type: 'string', format: 'uuid' },
                        authorName: { type: 'string', maxLength: 80 },
                        ratingStar: { type: 'integer', minimum: 1, maximum: 5 },
                        comment: {
                          type: 'string',
                          minLength: 15,
                          maxLength: 3000,
                        },
                        variation: { type: 'string', maxLength: 120 },
                        criteriaRatings: {
                          type: 'object',
                          description:
                            'Optional legacy category criterion scores (1-5 stars).',
                          additionalProperties: { type: 'number' },
                        },
                      },
                    },
                  ],
                },
              },
            },
          },
          responses: {
            '200': {
              description:
                'Community review stored with verdict `unanalyzed` and excluded from the rating until it is analyzed.',
              content: reviewMutationResponseBody(),
            },
            '400': errorResponse('Invalid body or rejected by the RPC.'),
            '401': errorResponse('Missing or invalid access token.'),
            '403': errorResponse(
              'Guest (anonymous) sign-ins and cross-site cookie requests cannot submit reviews.'
            ),
            '409': errorResponse('This user already reviewed the product.'),
            '429': rateLimitedResponse(
              'More than 5 reviews by this user in 24 hours. Enforced by the `rate.submit_community_review` / `rate.submit_community_review_v2` database quota check (SQLSTATE `54000`, mapped via `REVIEW_RPC_REJECTIONS`). Returns `Cache-Control: private, no-store`, `X-Content-Type-Options: nosniff`, `Retry-After`, `RateLimit-Limit`, `RateLimit-Remaining`, `RateLimit-Reset`, `RateLimit-Policy: 5;w=86400`, and `Access-Control-Expose-Headers`.',
              86_400,
              5,
              {
                'Cache-Control': PRIVATE_NO_STORE_CACHE_CONTROL_HEADER,
                'X-Content-Type-Options': X_CONTENT_TYPE_OPTIONS_HEADER,
                'Access-Control-Expose-Headers': {
                  description:
                    'Exposes retry and rate-limit response headers to browser clients. The shared `rateLimitExceededResponse` helper also appends `X-Rate-Data-Freshness`, though this route does not emit that header.',
                  schema: {
                    type: 'string',
                    example:
                      'Retry-After, RateLimit-Limit, RateLimit-Remaining, RateLimit-Reset, RateLimit-Policy, X-Rate-Data-Freshness',
                  },
                },
              }
            ),
            '502': errorResponse('The review could not be stored.'),
            '503': errorResponse('Review submission is not deployed here.'),
          },
        },
      },
      '/api/v1/rate/products/{slug}/social-link': {
        get: {
          operationId: 'listOwnProductSocialLinks',
          summary:
            'List the authenticated user own pending/processed social review link submissions for a product',
          description:
            'Returns up to 10 recent social review links submitted by the authenticated user for the specified master product (`rate.social_reviews`).',
          tags: ['Community Reviews & Voting'],
          security: [{ bearerAuth: [] }],
          parameters: [
            {
              name: 'slug',
              in: 'path',
              required: true,
              description: 'Master product UUID (`rate.master_products.id`)',
              schema: { type: 'string', format: 'uuid' },
            },
          ],
          responses: {
            '200': {
              description:
                'User own submitted social review links for this product.',
              content: {
                'application/json': {
                  schema: {
                    type: 'object',
                    properties: {
                      ok: { type: 'boolean' },
                      data: {
                        type: 'object',
                        properties: {
                          submissions: {
                            type: 'array',
                            items: {
                              type: 'object',
                              properties: {
                                id: { type: 'string', format: 'uuid' },
                                source_platform: { type: 'string' },
                                canonical_url: {
                                  type: 'string',
                                  format: 'uri',
                                },
                                status: { type: 'string' },
                                created_at: {
                                  type: 'string',
                                  format: 'date-time',
                                },
                              },
                            },
                          },
                        },
                      },
                    },
                  },
                },
              },
            },
            '400': errorResponse('Invalid product UUID.'),
            '401': errorResponse('Authentication required.'),
            '403': errorResponse(
              'Origin not allowed or missing extension header.'
            ),
          },
        },
        post: {
          operationId: 'submitProductSocialLink',
          summary:
            'Submit or retract a public social/YouTube/forum review link for AI scoring (`rate.social_reviews`)',
          description:
            'Queues a public HTTPS social/forum/YouTube review URL as `pending` for AI scoring (10/24h per eligible account) or retracts an existing `pending` submission to `removed`.',
          tags: ['Community Reviews & Voting'],
          security: [{ bearerAuth: [] }],
          parameters: [
            {
              name: 'slug',
              in: 'path',
              required: true,
              description: 'Master product UUID (`rate.master_products.id`)',
              schema: { type: 'string', format: 'uuid' },
            },
          ],
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: {
                    action: {
                      type: 'string',
                      enum: ['submit', 'retract'],
                      default: 'submit',
                    },
                    url: {
                      type: 'string',
                      format: 'uri',
                      description:
                        'Public HTTPS URL from YouTube, Tinh Te, Voz, Reddit, Otofun, Facebook, TikTok, or Threads.',
                    },
                    submission_id: {
                      type: 'string',
                      format: 'uuid',
                      description: 'Required when action is `retract`.',
                    },
                  },
                },
              },
            },
          },
          responses: {
            '200': {
              description:
                'Pending submission retracted (`status: "removed"`).',
              content: {
                'application/json': {
                  schema: {
                    type: 'object',
                    properties: {
                      ok: { type: 'boolean' },
                      data: {
                        type: 'object',
                        properties: {
                          id: { type: 'string', format: 'uuid' },
                          status: { type: 'string' },
                        },
                      },
                    },
                  },
                },
              },
            },
            '201': {
              description: 'Link queued as `pending` for AI review scoring.',
              content: {
                'application/json': {
                  schema: {
                    type: 'object',
                    properties: {
                      ok: { type: 'boolean' },
                      data: {
                        type: 'object',
                        properties: {
                          submission: {
                            type: 'object',
                            properties: {
                              id: { type: 'string', format: 'uuid' },
                              source_platform: { type: 'string' },
                              canonical_url: { type: 'string', format: 'uri' },
                              status: { type: 'string' },
                              created_at: {
                                type: 'string',
                                format: 'date-time',
                              },
                            },
                          },
                        },
                      },
                    },
                  },
                },
              },
            },
            '400': errorResponse(
              'Invalid product id, JSON body, or unsupported URL.'
            ),
            '401': errorResponse('Authentication required.'),
            '403': errorResponse('Account ineligible or forbidden origin.'),
            '404': errorResponse(
              'Pending submission not found for retraction.'
            ),
            '409': errorResponse(
              'Duplicate link already submitted for this product.'
            ),
            '413': errorResponse('Request payload too large.'),
            '429': rateLimitedResponse(
              'Daily submission limit reached (10 per 24h). Enforced by the `rate.social_reviews` database quota check (SQLSTATE `54000`, `program_limit_exceeded`, mapped from PostgREST HTTP 500/400 or omitted non-outage status). Returns `Cache-Control: private, no-store`, `Vary: Origin`, `X-Content-Type-Options: nosniff` (global Next.js header), `Retry-After`, `RateLimit-Limit`, `RateLimit-Remaining`, `RateLimit-Reset`, `RateLimit-Policy: 10;w=86400`, and `Access-Control-Expose-Headers`.',
              86_400,
              10,
              {
                'Cache-Control': PRIVATE_NO_STORE_CACHE_CONTROL_HEADER,
                Vary: ORIGIN_VARY_HEADER,
                'X-Content-Type-Options': X_CONTENT_TYPE_OPTIONS_HEADER,
                'Access-Control-Expose-Headers': {
                  description:
                    'Exposes retry and rate-limit response headers to browser clients. The shared `rateLimitExceededResponse` helper also appends `X-Rate-Data-Freshness`, though this route does not emit that header.',
                  schema: {
                    type: 'string',
                    example:
                      'Retry-After, RateLimit-Limit, RateLimit-Remaining, RateLimit-Reset, RateLimit-Policy, X-Rate-Data-Freshness',
                  },
                },
              }
            ),
          },
        },
      },
      '/api/reviews/{id}/vote': {
        post: {
          operationId: 'voteOnReview',
          summary:
            'Cast an authenticated Helpful/Downvote/Report vote on a review (`rate.review_votes`)',
          description:
            'Records an authenticated voter action (`up`, `down`, `report`, or `clear`) for a review after verifying voter account eligibility (>= 7 days old and confirmed email/phone) and triggers the PostgreSQL `SECURITY DEFINER` function to update review counters.',
          tags: ['Community Reviews & Voting'],
          security: [{ bearerAuth: [] }],
          parameters: [
            {
              name: 'id',
              in: 'path',
              required: true,
              description: 'Review UUID (`rate.reviews.id`)',
              schema: { type: 'string', format: 'uuid' },
            },
          ],
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: {
                    voteType: {
                      type: 'string',
                      enum: ['up', 'down', 'report', 'clear'],
                      default: 'up',
                    },
                    helpful: {
                      type: 'boolean',
                      description:
                        'Optional shorthand (`true` -> `up`, `false` -> `down`) when `voteType` is omitted.',
                    },
                    reportReason: {
                      type: 'string',
                      enum: ['spam', 'fake', 'offensive', 'off_topic', 'other'],
                    },
                  },
                },
              },
            },
          },
          responses: {
            '200': {
              description: 'Updated helpful/report counters for the review.',
              content: jsonBody({
                type: 'object',
                required: ['ok', 'reviewId', 'voteType'],
                properties: {
                  ok: { type: 'boolean', example: true },
                  mode: { type: 'string' },
                  reviewId: { type: 'string', format: 'uuid' },
                  voteType: {
                    type: 'string',
                    enum: ['up', 'down', 'report', 'clear'],
                  },
                  upvotes: { type: 'integer', minimum: 0 },
                  downvotes: { type: 'integer', minimum: 0 },
                  reports: { type: 'integer', minimum: 0 },
                  helpfulnessWeight: { type: 'number' },
                },
              }),
            },
            '400': errorResponse(
              'Invalid review id or body (`code: "INVALID_VOTE_ACTION"`, or `"INVALID_REPORT_REASON"` for a report whose reason is present but unknown; an absent reason defaults to `spam`), or the database rejected the vote (`code: "VOTE_REJECTED"`).'
            ),
            '401': errorResponse('Missing or invalid bearer token.'),
            '403': errorResponse(
              'Voter account is ineligible (< 7 days old or unverified contact).'
            ),
            '429': rateLimitedResponse(
              'Rate limit exceeded (maximum 60 vote actions per hour).',
              3600
            ),
            '404': errorResponse('Review not found.'),
          },
        },
      },
      '/api/v1/rate/reviewers/{slug}/claim': {
        post: {
          operationId: 'initiateExpertProfileClaim',
          summary:
            'Submit a verification claim for an unclaimed external expert profile',
          description:
            'Initiates an ownership claim for an unclaimed external expert profile (`rate.reviewer_profiles` / `rate.expert_sources`) via official domain email (`email_domain`) or DNS TXT record (`dns_txt`). Requires a signed-in Rate account; limited to 5 attempts per 10 minutes per user (counted per server instance); responses are never cached (`Cache-Control: private, no-store`).',
          tags: ['Community Reviews & Voting'],
          security: [{ bearerAuth: [] }],
          parameters: [
            {
              name: 'slug',
              in: 'path',
              required: true,
              description:
                'Public reviewer/expert profile slug (lowercase alphanumeric and hyphens, max 80 chars).',
              schema: {
                type: 'string',
                maxLength: 80,
              },
            },
          ],
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['method'],
                  properties: {
                    method: {
                      type: 'string',
                      enum: ['email_domain', 'dns_txt'],
                    },
                    contactEmail: { type: 'string', format: 'email' },
                    domain: { type: 'string' },
                    note: { type: 'string', maxLength: 300 },
                  },
                },
              },
            },
          },
          responses: {
            '200': {
              description:
                'Claim request recorded in `pending` state with verification target details.',
              content: jsonBody({
                type: 'object',
                required: ['ok', 'claim'],
                properties: {
                  ok: { type: 'boolean', example: true },
                  claim: {
                    type: 'object',
                    properties: {
                      id: { type: 'string', format: 'uuid' },
                      slug: { type: 'string' },
                      method: {
                        type: 'string',
                        enum: ['email_domain', 'dns_txt'],
                      },
                      status: { type: 'string', example: 'pending' },
                      verificationTarget: { type: ['string', 'null'] },
                    },
                  },
                },
              }),
            },
            '400': errorResponse(
              'Invalid slug, verification method, email/domain format, or domain mismatch.'
            ),
            '401': errorResponse('Missing or invalid bearer token or session.'),
            '403': errorResponse(
              'Full authenticated Rate account required (anonymous sessions are rejected).'
            ),
            '404': errorResponse('Expert profile not found.'),
            '409': errorResponse('Expert profile has already been claimed.'),
            '413': errorResponse('Request payload too large.'),
            '429': rateLimitedResponse(
              'More than 5 expert claim attempts per 10 minutes for this user.',
              600,
              5
            ),
            '503': errorResponse(
              'Expert claim service schema is not yet live.'
            ),
          },
        },
      },
      '/api/v1/rate/reviews/my-ids': {
        post: {
          operationId: 'getMyReviewIds',
          summary: 'List which review IDs among `ids` belong to the caller',
          description:
            "Returns the subset of `ids` (up to 200 UUIDs) that are community reviews authored by the signed-in caller via `rate.my_review_ids`. Never exposes other users' identities or non-owned IDs. Never cached.",
          tags: ['Community Reviews & Voting'],
          security: [{ bearerAuth: [] }],
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['ids'],
                  properties: {
                    ids: {
                      type: 'array',
                      maxItems: 200,
                      items: { type: 'string', format: 'uuid' },
                    },
                  },
                },
              },
            },
          },
          responses: {
            '200': {
              description:
                '`ids`: owned community review UUIDs among the requested IDs.',
              content: jsonBody({
                type: 'object',
                required: ['ok', 'ids'],
                properties: {
                  ok: { type: 'boolean', example: true },
                  ids: {
                    type: 'array',
                    items: { type: 'string', format: 'uuid' },
                  },
                },
              }),
            },
            '400': errorResponse('`ids` is not a list of up to 200 UUIDs.'),
            '401': errorResponse('Missing or invalid bearer token.'),
            '403': errorResponse('Real authenticated account required.'),
            '503': errorResponse(
              'Review ownership check is not available here.'
            ),
          },
        },
      },
      '/api/v1/rate/reviews/{id}': {
        patch: {
          operationId: 'editCommunityReview',
          summary: "Edit the caller's own community review",
          description:
            "Updates a community review authored by the signed-in caller via `rate.edit_community_review`, resets its helpfulness weight/value tier for re-analysis, and records `edited_at`. Omitted optional fields (`comment`, `variation`, `criterionPoints`) preserve existing values; `''`/`null` clears `comment`/`variation`, and `{}`/`null` clears `criterionPoints`.",
          tags: ['Community Reviews & Voting'],
          security: [{ bearerAuth: [] }],
          parameters: [
            {
              name: 'id',
              in: 'path',
              required: true,
              description: 'Community review UUID (`rate.reviews.id`)',
              schema: { type: 'string', format: 'uuid' },
            },
          ],
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: {
                    masterProductId: { type: 'string', format: 'uuid' },
                    formVersion: { type: 'integer', enum: [2] },
                    criteriaRatings: {
                      type: 'object',
                      additionalProperties: { type: ['number', 'null'] },
                    },
                    verdict: { type: 'string', minLength: 20, maxLength: 300 },
                    pros: { type: 'array', items: { type: 'string' } },
                    cons: { type: 'array', items: { type: 'string' } },
                    criterionPoints: {
                      type: ['object', 'null'],
                      description:
                        'Optional per-criterion pros and cons keyed by criterion slug in v2.',
                      additionalProperties:
                        CRITERION_POINTS_ADDITIONAL_PROPERTIES,
                    },
                    ratingStar: { type: 'integer', minimum: 1, maximum: 5 },
                    comment: {
                      type: ['string', 'null'],
                      maxLength: 3000,
                    },
                    variation: {
                      type: ['string', 'null'],
                      maxLength: 120,
                    },
                  },
                },
              },
            },
          },
          responses: {
            '200': {
              description: 'Updated review item with `edited_at`.',
              content: reviewMutationResponseBody(),
            },
            '400': errorResponse('Invalid review ID or validation failure.'),
            '401': errorResponse('Missing or invalid bearer token.'),
            '403': errorResponse('Not the review author or anonymous session.'),
            '404': errorResponse('Review not found.'),
            '429': errorResponse(
              'Too many review mutations. The body has `code: "RATE_LIMIT_EXCEEDED"`. Either (1) the per-user burst limiter (15 req/min per server instance, shared across PATCH and DELETE) rejected the request, returning `RateLimit-Policy: 15;w=60`, `RateLimit-Limit`, `RateLimit-Remaining`, `RateLimit-Reset`, `Retry-After`, `Access-Control-Expose-Headers: Retry-After, RateLimit-Limit, RateLimit-Remaining, RateLimit-Reset, RateLimit-Policy`, `Cache-Control: private, no-store`, and `X-Content-Type-Options: nosniff`; or (2) if the database RPC returns SQLSTATE `54000` (mapped defensively via the shared `REVIEW_RPC_REJECTIONS` 24h quota entry, >5 reviews/24h across active and deleted submissions; not currently raised by the edit/delete RPC migrations in this repo), the route returns `Retry-After: 86400`, `Access-Control-Expose-Headers: Retry-After`, `Cache-Control: private, no-store`, and `X-Content-Type-Options: nosniff`, while omitting all `RateLimit-*` headers.',
              {
                'Cache-Control': PRIVATE_NO_STORE_CACHE_CONTROL_HEADER,
                'X-Content-Type-Options': X_CONTENT_TYPE_OPTIONS_HEADER,
                'Access-Control-Expose-Headers': {
                  description:
                    'Exposes `Retry-After, RateLimit-Limit, RateLimit-Remaining, RateLimit-Reset, RateLimit-Policy` on 15/min burst-limiter 429 responses, or `Retry-After` only on SQLSTATE `54000` database 24h-quota 429 refusals.',
                  schema: {
                    type: 'string',
                    example:
                      'Retry-After, RateLimit-Limit, RateLimit-Remaining, RateLimit-Reset, RateLimit-Policy',
                  },
                },
                'Retry-After': {
                  description:
                    'Seconds to wait before retrying: up to `60` on 15/min burst-limiter 429 responses, or `86400` on SQLSTATE `54000` database 24h-quota 429 refusals.',
                  schema: { type: 'integer', example: 60 },
                },
                'RateLimit-Limit': {
                  description:
                    'Maximum requests permitted in the active 60-second burst-limiter window (`15`). Omitted on SQLSTATE `54000` database 24h-quota 429 refusals.',
                  schema: { type: 'integer', example: 15 },
                },
                'RateLimit-Remaining': {
                  description:
                    'Remaining requests in the active burst-limiter window (`0` on burst-limiter 429 responses). Omitted on SQLSTATE `54000` database 24h-quota 429 refusals.',
                  schema: { type: 'integer', example: 0 },
                },
                'RateLimit-Reset': {
                  description:
                    'Seconds until the active 60-second burst-limiter window resets. Omitted on SQLSTATE `54000` database 24h-quota 429 refusals.',
                  schema: { type: 'integer', example: 60 },
                },
                'RateLimit-Policy': {
                  description:
                    'Structured RFC RateLimit-Policy header advertising the 15 req/min burst quota (`15;w=60`). Omitted on SQLSTATE `54000` database 24h-quota 429 refusals.',
                  schema: { type: 'string', example: '15;w=60' },
                },
              }
            ),
          },
        },
        delete: {
          operationId: 'deleteCommunityReview',
          summary: "Delete the caller's own community review",
          description:
            'Deletes a community review authored by the signed-in caller via `rate.delete_community_review` while preserving its 24h anti-spam quota slot in `rate.review_deleted_submissions`.',
          tags: ['Community Reviews & Voting'],
          security: [{ bearerAuth: [] }],
          parameters: [
            {
              name: 'id',
              in: 'path',
              required: true,
              description: 'Community review UUID (`rate.reviews.id`)',
              schema: { type: 'string', format: 'uuid' },
            },
          ],
          responses: {
            '200': {
              description:
                'Review deleted (`{ ok: true, id, masterProductId }`).',
              content: jsonBody({
                type: 'object',
                required: ['ok', 'id'],
                properties: {
                  ok: { type: 'boolean', example: true },
                  id: { type: 'string', format: 'uuid' },
                  masterProductId: { type: ['string', 'null'], format: 'uuid' },
                },
              }),
            },
            '400': errorResponse('Invalid review ID.'),
            '401': errorResponse('Missing or invalid bearer token.'),
            '403': errorResponse('Not the review author or anonymous session.'),
            '404': errorResponse('Review not found.'),
            '429': errorResponse(
              'Too many review mutations. The body has `code: "RATE_LIMIT_EXCEEDED"`. Either (1) the per-user burst limiter (15 req/min per server instance, shared across PATCH and DELETE) rejected the request, returning `RateLimit-Policy: 15;w=60`, `RateLimit-Limit`, `RateLimit-Remaining`, `RateLimit-Reset`, `Retry-After`, `Access-Control-Expose-Headers: Retry-After, RateLimit-Limit, RateLimit-Remaining, RateLimit-Reset, RateLimit-Policy`, `Cache-Control: private, no-store`, and `X-Content-Type-Options: nosniff`; or (2) if the database RPC returns SQLSTATE `54000` (mapped defensively via the shared `REVIEW_RPC_REJECTIONS` 24h quota entry, >5 reviews/24h across active and deleted submissions; not currently raised by the edit/delete RPC migrations in this repo), the route returns `Retry-After: 86400`, `Access-Control-Expose-Headers: Retry-After`, `Cache-Control: private, no-store`, and `X-Content-Type-Options: nosniff`, while omitting all `RateLimit-*` headers.',
              {
                'Cache-Control': PRIVATE_NO_STORE_CACHE_CONTROL_HEADER,
                'X-Content-Type-Options': X_CONTENT_TYPE_OPTIONS_HEADER,
                'Access-Control-Expose-Headers': {
                  description:
                    'Exposes `Retry-After, RateLimit-Limit, RateLimit-Remaining, RateLimit-Reset, RateLimit-Policy` on 15/min burst-limiter 429 responses, or `Retry-After` only on SQLSTATE `54000` database 24h-quota 429 refusals.',
                  schema: {
                    type: 'string',
                    example:
                      'Retry-After, RateLimit-Limit, RateLimit-Remaining, RateLimit-Reset, RateLimit-Policy',
                  },
                },
                'Retry-After': {
                  description:
                    'Seconds to wait before retrying: up to `60` on 15/min burst-limiter 429 responses, or `86400` on SQLSTATE `54000` database 24h-quota 429 refusals.',
                  schema: { type: 'integer', example: 60 },
                },
                'RateLimit-Limit': {
                  description:
                    'Maximum requests permitted in the active 60-second burst-limiter window (`15`). Omitted on SQLSTATE `54000` database 24h-quota 429 refusals.',
                  schema: { type: 'integer', example: 15 },
                },
                'RateLimit-Remaining': {
                  description:
                    'Remaining requests in the active burst-limiter window (`0` on burst-limiter 429 responses). Omitted on SQLSTATE `54000` database 24h-quota 429 refusals.',
                  schema: { type: 'integer', example: 0 },
                },
                'RateLimit-Reset': {
                  description:
                    'Seconds until the active 60-second burst-limiter window resets. Omitted on SQLSTATE `54000` database 24h-quota 429 refusals.',
                  schema: { type: 'integer', example: 60 },
                },
                'RateLimit-Policy': {
                  description:
                    'Structured RFC RateLimit-Policy header advertising the 15 req/min burst quota (`15;w=60`). Omitted on SQLSTATE `54000` database 24h-quota 429 refusals.',
                  schema: { type: 'string', example: '15;w=60' },
                },
              }
            ),
          },
        },
      },
      '/api/v1/rate/reviews/my-values': {
        post: {
          operationId: 'getMyReviewValues',
          summary: "Read the value score of the caller's own reviews",
          description:
            "Returns the 0-100 value score and the missing parts (`gaps`) of the reviews among `ids` that the signed-in caller wrote, through `rate.my_review_values` with the caller's JWT. Other ids are left out. The public sees only each review's `value_tier`. Never cached.",
          tags: ['Community Reviews & Voting'],
          security: [{ bearerAuth: [] }],
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['ids'],
                  properties: {
                    ids: {
                      type: 'array',
                      maxItems: 100,
                      items: { type: 'string', format: 'uuid' },
                    },
                  },
                },
              },
            },
          },
          responses: {
            '200': {
              description:
                "`values`: `{ id, score, gaps }` for each of the caller's own reviews that has a score.",
              content: jsonBody({
                type: 'object',
                required: ['ok', 'values'],
                properties: {
                  ok: { type: 'boolean', example: true },
                  values: {
                    type: 'array',
                    items: {
                      type: 'object',
                      required: ['id', 'score', 'gaps'],
                      properties: {
                        id: { type: 'string', format: 'uuid' },
                        score: { type: 'number', minimum: 0, maximum: 100 },
                        gaps: {
                          type: 'array',
                          items: { type: 'string' },
                        },
                      },
                    },
                  },
                },
              }),
            },
            '400': errorResponse('`ids` is not a list of up to 100 uuids.'),
            '401': errorResponse('Missing or invalid bearer token.'),
            '503': errorResponse('Review values are not available here.'),
          },
        },
      },
      '/api/v1/rate/rewards/summary': {
        get: {
          operationId: 'getRewardsSummary',
          summary:
            'Get /rewards gamification hub summary (open weekly pool, active quests, and optional authenticated account/ledger)',
          description:
            'Returns the active weekly fixed-cap RATE pool, public quest catalog, rank perks table, and RATE spend utilities. When called with a valid session cookie or Bearer token, also includes the caller account HUD, quest progress, and recent 25 immutable RATE ledger entries. Fails open to the public catalog if reward tables are not yet provisioned. Fail-fast validates bounded request URLs and query parameters before charging the 60/min rate limiter (<= 8,192 chars, <= 64 query params, `http:`/`https:` scheme, rejecting protocol-relative `//`, backslash `/\\`/`\\`, raw or decoded query ASCII control chars, and raw UTF-16 lone surrogates with HTTP 400 `code: "INVALID_QUERY"` and static uncharged policy headers `RateLimit-Policy: 60;w=60`, `RateLimit-Limit: 60`, `RateLimit-Remaining: 60`, `RateLimit-Reset: 60`). Exceeding 60 requests per minute from one client returns HTTP 429 (`code: "RATE_LIMIT_EXCEEDED"`) with `Retry-After`, `RateLimit-Limit`, `RateLimit-Remaining`, `RateLimit-Reset`, `RateLimit-Policy: 60;w=60`, and `Access-Control-Expose-Headers: Retry-After, RateLimit-Limit, RateLimit-Remaining, RateLimit-Reset, RateLimit-Policy`. Returns guarded HTTP 503 (`code: "SERVICE_UNAVAILABLE"`) if both primary and anonymous fallback reads fail. Every GET response sets `Cache-Control: private, no-store`, `Vary: Cookie, Authorization`, and `X-Content-Type-Options: nosniff`.',
          tags: ['Platform Telemetry'],
          responses: {
            '200': {
              description:
                'Rewards hub summary payload (public catalog or personalized when authenticated). Always returned with `Cache-Control: private, no-store`, `Vary: Cookie, Authorization`, `X-Content-Type-Options: nosniff`, `RateLimit-Limit`, `RateLimit-Remaining`, `RateLimit-Reset`, and `RateLimit-Policy: 60;w=60`.',
              headers: {
                'Cache-Control': {
                  description:
                    'Never cached: rewards hub responses are private and non-cacheable.',
                  schema: { type: 'string', example: 'private, no-store' },
                },
                Vary: {
                  description:
                    'Varies by session authentication headers (`Cookie, Authorization`).',
                  schema: {
                    type: 'string',
                    example: 'Cookie, Authorization',
                  },
                },
                'X-Content-Type-Options': {
                  description: 'Prevents MIME sniffing (`nosniff`).',
                  schema: { type: 'string', example: 'nosniff' },
                },
                'RateLimit-Limit': {
                  description:
                    'Maximum requests permitted in the active 60-second rate-limit window.',
                  schema: { type: 'integer', example: 60 },
                },
                'RateLimit-Remaining': {
                  description:
                    'Remaining requests in the active rate-limit window.',
                  schema: { type: 'integer', example: 59 },
                },
                'RateLimit-Reset': {
                  description:
                    'Seconds until the active rate-limit window resets.',
                  schema: { type: 'integer', example: 60 },
                },
                'RateLimit-Policy': {
                  description:
                    'Structured RFC RateLimit-Policy header advertising the 60 requests per minute quota (`60;w=60`).',
                  schema: { type: 'string', example: '60;w=60' },
                },
              },
              content: jsonBody({
                type: 'object',
                required: [
                  'ok',
                  'liveSchema',
                  'authenticated',
                  'account',
                  'epoch',
                  'quests',
                  'ledger',
                  'rankPerks',
                  'spendUtilities',
                ],
                properties: {
                  ok: { type: 'boolean', const: true },
                  liveSchema: { type: 'boolean' },
                  degraded: {
                    type: 'boolean',
                    description:
                      'True when one or more rewards hub reads failed transiently.',
                  },
                  epochDegraded: {
                    type: 'boolean',
                    description:
                      'True when the active reward_epochs read failed transiently.',
                  },
                  questsDegraded: {
                    type: 'boolean',
                    description:
                      'True when quest catalog or user quest progress reads failed transiently.',
                  },
                  authenticated: { type: 'boolean' },
                  account: {
                    type: ['object', 'null'],
                    properties: {
                      rankTier: {
                        type: 'string',
                        enum: [
                          'bronze',
                          'silver',
                          'gold',
                          'platinum',
                          'diamond',
                        ],
                      },
                      level: { type: 'integer' },
                      trustXp: { type: 'integer' },
                      nextLevelXp: { type: 'integer' },
                      energyCurrent: { type: 'integer' },
                      energyMax: { type: 'integer' },
                      energyResetsAtUtc: { type: 'string' },
                      rateAvailable: { type: 'number' },
                      rateLocked: { type: 'number' },
                      rateTotal: { type: 'number' },
                    },
                  },
                  epoch: {
                    type: 'object',
                    properties: {
                      epochNumber: { type: 'integer' },
                      poolRate: { type: 'number' },
                      status: {
                        type: 'string',
                        enum: ['open', 'settling', 'settled'],
                      },
                      startsAt: { type: ['string', 'null'] },
                      endsAt: { type: ['string', 'null'] },
                      fixedCap: { type: 'boolean' },
                    },
                  },
                  quests: {
                    type: 'array',
                    items: {
                      type: 'object',
                      properties: {
                        id: { type: 'string' },
                        code: { type: 'string' },
                        frequency: {
                          type: 'string',
                          enum: ['daily', 'weekly', 'extension', 'milestone'],
                        },
                        title: { type: 'string' },
                        progress: { type: 'integer' },
                        target: { type: 'integer' },
                        xpReward: { type: 'integer' },
                        rateReward: { type: 'number' },
                        status: {
                          type: 'string',
                          enum: ['active', 'completed', 'claimed'],
                        },
                      },
                    },
                  },
                  ledger: {
                    type: 'array',
                    items: {
                      type: 'object',
                      properties: {
                        id: { type: 'string' },
                        createdAt: { type: 'string' },
                        description: { type: 'string' },
                        entryType: {
                          type: 'string',
                          enum: [
                            'super_upvote',
                            'weekly_pool',
                            'bounty',
                            'spam_bounty',
                            'quest',
                            'spend',
                            'other',
                          ],
                        },
                        deltaRate: { type: 'number' },
                        balanceAfter: { type: ['number', 'null'] },
                      },
                    },
                  },
                  rankPerks: {
                    type: 'array',
                    items: {
                      type: 'object',
                      properties: {
                        tier: {
                          type: 'string',
                          enum: [
                            'bronze',
                            'silver',
                            'gold',
                            'platinum',
                            'diamond',
                          ],
                        },
                        minLevel: { type: 'integer' },
                        minXp: { type: 'integer' },
                        dailyEnergy: { type: 'integer' },
                        standardWeight: { type: 'number' },
                        verifiedWeight: { type: 'number' },
                      },
                    },
                  },
                  spendUtilities: {
                    type: 'array',
                    items: {
                      type: 'object',
                      properties: {
                        id: { type: 'string' },
                        costRate: { type: 'number' },
                      },
                    },
                  },
                },
              }),
            },
            '400': errorResponse(
              'Malformed or oversized request URL or query parameters (exceeding 8,192 chars, exceeding 64 query parameters, non-`http:`/`https:` scheme, protocol-relative `//`, backslash `/\\`/`\\`, raw or decoded query ASCII control characters, or raw UTF-16 lone surrogates). Rejected fail-fast before charging the 60/min rate limiter (`code: "INVALID_QUERY"`) with static uncharged policy headers (`RateLimit-Policy: 60;w=60`, `RateLimit-Limit: 60`, `RateLimit-Remaining: 60`, `RateLimit-Reset: 60`), `Cache-Control: private, no-store`, `Vary: Cookie, Authorization`, and `X-Content-Type-Options: nosniff`.',
              {
                'Cache-Control': {
                  description:
                    'Never cached: error responses are private and non-cacheable.',
                  schema: { type: 'string', example: 'private, no-store' },
                },
                Vary: {
                  description:
                    'Varies by session authentication headers (`Cookie, Authorization`).',
                  schema: {
                    type: 'string',
                    example: 'Cookie, Authorization',
                  },
                },
                'X-Content-Type-Options': {
                  description: 'Prevents MIME sniffing (`nosniff`).',
                  schema: { type: 'string', example: 'nosniff' },
                },
                'RateLimit-Limit': {
                  description:
                    'Maximum requests permitted in the active 60-second rate-limit window (uncharged pre-limit policy header).',
                  schema: { type: 'integer', example: 60 },
                },
                'RateLimit-Remaining': {
                  description:
                    'Static full window quota (60) because fail-fast URL validation rejects before charging the rate limiter.',
                  schema: { type: 'integer', example: 60 },
                },
                'RateLimit-Reset': {
                  description:
                    'Window duration in seconds (static pre-limit policy header).',
                  schema: { type: 'integer', example: 60 },
                },
                'RateLimit-Policy': {
                  description:
                    'Structured RFC RateLimit-Policy header advertising the 60 requests per minute quota (`60;w=60`).',
                  schema: { type: 'string', example: '60;w=60' },
                },
              }
            ),
            '429': errorResponse(
              'More than 60 requests per minute from one client (`code: "RATE_LIMIT_EXCEEDED"`). Always returned with `Cache-Control: private, no-store`, `Vary: Cookie, Authorization`, `X-Content-Type-Options: nosniff`, `Retry-After`, `RateLimit-Limit`, `RateLimit-Remaining`, `RateLimit-Reset`, `RateLimit-Policy: 60;w=60`, and `Access-Control-Expose-Headers`.',
              {
                'Cache-Control': {
                  description:
                    'Never cached: rate-limited responses are private and non-cacheable.',
                  schema: { type: 'string', example: 'private, no-store' },
                },
                Vary: {
                  description:
                    'Varies by session authentication headers (`Cookie, Authorization`).',
                  schema: {
                    type: 'string',
                    example: 'Cookie, Authorization',
                  },
                },
                'X-Content-Type-Options': {
                  description: 'Prevents MIME sniffing (`nosniff`).',
                  schema: { type: 'string', example: 'nosniff' },
                },
                'Retry-After': {
                  description: 'Seconds to wait before retrying.',
                  schema: { type: 'integer', example: 60 },
                },
                'RateLimit-Limit': {
                  description:
                    'Maximum requests permitted in the active 60-second rate-limit window.',
                  schema: { type: 'integer', example: 60 },
                },
                'RateLimit-Remaining': {
                  description:
                    'Remaining requests in the active rate-limit window (0 on 429).',
                  schema: { type: 'integer', example: 0 },
                },
                'RateLimit-Reset': {
                  description:
                    'Seconds until the active rate-limit window resets.',
                  schema: { type: 'integer', example: 60 },
                },
                'RateLimit-Policy': {
                  description:
                    'Structured RFC RateLimit-Policy header advertising the 60 requests per minute quota (`60;w=60`).',
                  schema: { type: 'string', example: '60;w=60' },
                },
                'Access-Control-Expose-Headers': {
                  description:
                    'Exposes rate-limit response headers to browser clients.',
                  schema: {
                    type: 'string',
                    example:
                      'Retry-After, RateLimit-Limit, RateLimit-Remaining, RateLimit-Reset, RateLimit-Policy',
                  },
                },
              }
            ),
            '503': errorResponse(
              'Rewards summary is temporarily unavailable after both primary and anonymous fallback reads failed (`code: "SERVICE_UNAVAILABLE"`). Always returned with `Cache-Control: private, no-store`, `Vary: Cookie, Authorization`, `X-Content-Type-Options: nosniff`, `RateLimit-Limit`, `RateLimit-Remaining`, `RateLimit-Reset`, and `RateLimit-Policy: 60;w=60`.',
              {
                'Cache-Control': {
                  description:
                    'Never cached: service unavailable responses are private and non-cacheable.',
                  schema: { type: 'string', example: 'private, no-store' },
                },
                Vary: {
                  description:
                    'Varies by session authentication headers (`Cookie, Authorization`).',
                  schema: {
                    type: 'string',
                    example: 'Cookie, Authorization',
                  },
                },
                'X-Content-Type-Options': {
                  description: 'Prevents MIME sniffing (`nosniff`).',
                  schema: { type: 'string', example: 'nosniff' },
                },
                'RateLimit-Limit': {
                  description:
                    'Maximum requests permitted in the active 60-second rate-limit window.',
                  schema: { type: 'integer', example: 60 },
                },
                'RateLimit-Remaining': {
                  description:
                    'Remaining requests in the active rate-limit window.',
                  schema: { type: 'integer', example: 59 },
                },
                'RateLimit-Reset': {
                  description:
                    'Seconds until the active rate-limit window resets.',
                  schema: { type: 'integer', example: 60 },
                },
                'RateLimit-Policy': {
                  description:
                    'Structured RFC RateLimit-Policy header advertising the 60 requests per minute quota (`60;w=60`).',
                  schema: { type: 'string', example: '60;w=60' },
                },
              }
            ),
          },
        },
      },
      '/api/v1/rate/stats': {
        get: {
          operationId: 'getPlatformStats',
          summary:
            'Get real-time platform statistics and per-category model counts',
          description:
            'Returns live counts of standardized master products, recorded price observations, audited reviews, genuine review percentage, verified merchants, and per-category product counts. Each `recentReviewsSample` entry includes `product_display_name` localized for the requested `?locale=` (`vi` or `en`, defaulting to `vi`) alongside raw `productTitle`.',
          tags: ['Platform Telemetry'],
          parameters: [
            {
              name: 'locale',
              in: 'query',
              required: false,
              description:
                'Optional display language (`vi` or `en`; defaults to `vi`) for the additive `product_display_name` field on `recentReviewsSample` items while keeping raw `productTitle` unchanged.',
              schema: {
                type: 'string',
                enum: ['vi', 'en'],
                default: 'vi',
              },
            },
          ],
          responses: {
            '200': {
              description: 'Live platform telemetry object.',
              headers: {
                'Cache-Control': publicCacheControlHeader(
                  'public, s-maxage=60, stale-while-revalidate=300'
                ),
                ...STATIC_PUBLIC_200_RUNTIME_HEADERS,
              },
              content: jsonBody({
                type: 'object',
                required: ['ok', 'data'],
                properties: {
                  ok: { type: 'boolean', const: true },
                  data: { $ref: '#/components/schemas/PlatformStatsPayload' },
                },
              }),
            },
            '400': publicNoStoreErrorResponse(
              'Invalid, oversized, or malformed request URL (over 8,192 characters, over 64 query parameters, containing control characters or lone surrogates, protocol-relative, or malformed; `code: "INVALID_QUERY"`).'
            ),
            '500': publicNoStoreErrorResponse(
              'Unexpected server or database error while loading platform statistics.'
            ),
            '503': publicNoStoreErrorResponse(
              'Platform stats are temporarily unavailable due to an upstream platform stats data outage (`code: "SERVICE_UNAVAILABLE"`, `Cache-Control: no-store`, `X-Content-Type-Options: nosniff`).'
            ),
          },
        },
      },
      '/api/v1/rate/telemetry/item-view': {
        post: {
          operationId: 'recordItemView',
          summary:
            'Record an anonymous same-origin daily item and category view beacon',
          description:
            'Records a post-hydration item detail page view into `rate.item_view_daily` and `rate.category_view_daily` through `rate.record_item_view`. Enforces same-origin `Origin` and `Sec-Fetch-Site` headers, skips bots/crawlers/prefetches without database writes, hashes trusted client network keys via daily-rotated HMAC-SHA256 (zero PII stored), enforces atomic durable cross-instance quotas and deduplication via PostgreSQL `public.consume_api_rate_limit` (`SELECT ... FOR UPDATE` row serialization: 15-minute deduplication per `(networkHash, itemId)`, 20 requests/min per client network, 60 requests/min per item, 600 requests/min and 200,000 requests/day deployment caps, failing closed with `503` whenever the atomic quota store is unavailable) backed by a bounded L1 per-instance fast-path shield, verifies that `itemId` is a published `rate.items` record belonging to `categorySlug`, and coalesces concurrent increments safely. Always responds with `Cache-Control: no-store`.',
          tags: ['Platform Telemetry'],
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  additionalProperties: false,
                  required: ['itemId', 'categorySlug'],
                  properties: {
                    itemId: {
                      type: 'string',
                      format: 'uuid',
                      description:
                        'Non-nil UUID of the published `rate.items` entity rendered on the detail page.',
                    },
                    categorySlug: {
                      type: 'string',
                      enum: [...categorySlugs],
                      description:
                        'Canonical category slug matching the published item category.',
                    },
                  },
                },
              },
            },
          },
          responses: {
            '202': {
              description:
                'View beacon processed (`accepted: true` when persisted, or `accepted: false` with `reason` when skipped as a bot, prefetch, or 15-minute duplicate). Always includes `Cache-Control: no-store`.',
              headers: {
                'Cache-Control': {
                  description: 'Disables browser and CDN caching (`no-store`).',
                  schema: { type: 'string', example: 'no-store' },
                },
                Vary: {
                  description:
                    'Response varies by `Origin` and `Sec-Fetch-Site` headers.',
                  schema: {
                    type: 'string',
                    example: 'Origin, Sec-Fetch-Site',
                  },
                },
                'RateLimit-Limit': {
                  description:
                    'Maximum requests permitted per 60-second client network window.',
                  schema: { type: 'integer', example: 20 },
                },
                'RateLimit-Remaining': {
                  description:
                    'Remaining requests in the active 60-second client network window.',
                  schema: { type: 'integer', example: 19 },
                },
                'RateLimit-Reset': {
                  description:
                    'Seconds until the active 60-second rate-limit window resets.',
                  schema: { type: 'integer', example: 60 },
                },
              },
              content: jsonBody({
                type: 'object',
                required: ['ok', 'data'],
                properties: {
                  ok: { type: 'boolean', const: true },
                  data: {
                    type: 'object',
                    required: ['accepted'],
                    properties: {
                      accepted: {
                        type: 'boolean',
                        description:
                          'True when the view increment was persisted to daily item and category counters; false when skipped by bot, prefetch, or duplicate suppression.',
                      },
                      reason: {
                        type: 'string',
                        enum: ['bot', 'prefetch', 'duplicate'],
                        description:
                          'Present when `accepted` is `false` to indicate why no database write occurred.',
                      },
                    },
                  },
                },
              }),
            },
            '400': errorResponse(
              'Malformed HTTP request or JSON body, unknown property, invalid `itemId` UUID, unrecognized `categorySlug`, or `categorySlug` mismatch against the published item (`code: "INVALID_REQUEST" | "INVALID_JSON" | "INVALID_PAYLOAD" | "CATEGORY_MISMATCH"`).'
            ),
            '403': errorResponse(
              'Missing or cross-origin `Origin` header, cross-scheme `Origin`, or non-same-origin `Sec-Fetch-Site` header (`code: "ORIGIN_NOT_ALLOWED"`).'
            ),
            '404': errorResponse(
              'No published `rate.items` row exists for `itemId` (`code: "ITEM_NOT_FOUND"`).'
            ),
            '413': errorResponse(
              'Request body exceeds 1,024 bytes (`code: "PAYLOAD_TOO_LARGE"`).'
            ),
            '415': errorResponse(
              'Request `Content-Type` is not `application/json` (`code: "UNSUPPORTED_MEDIA_TYPE"`).'
            ),
            '429': rateLimitedResponse(
              'Atomic cross-instance or L1 per-instance quota exceeded (more than 20 requests/min per client network, 60 requests/min for a single item, or deployment rate budget).',
              60,
              20
            ),
            '500': errorResponse(
              'Unexpected internal error while handling the item view beacon (`code: "INTERNAL_ERROR"`).'
            ),
            '503': errorResponse(
              'Telemetry write service or configured shared quota store is temporarily unavailable (`code: "TELEMETRY_UNAVAILABLE" | "QUOTA_STORE_UNAVAILABLE"`).'
            ),
          },
        },
      },
      '/api/v1/rate/leaderboard': {
        get: {
          operationId: 'getJReviewsLeaderboard',
          summary:
            'Get 4-Tier Rate Dual-Rating & Category Criteria Leaderboard rankings',
          description:
            'Ranks standardized master products within a category (or across all categories). The default `combined` view ranks by the one rating, `rating_score_5` (equal ratings broken by the combined score); other views rank by Verified User score, Expert score, or the legacy 5 Rate sub-criteria (screen, performance, camera, battery, value) with zero affiliate weight, while each entry also exposes v7/v8 `category_criteria_keys` and `category_criteria_scores` plus the 38-category `directory` slug.',
          tags: ['Products & Specs'],
          parameters: [
            {
              name: 'category',
              in: 'query',
              description:
                'Canonical category slug (any value in `CanonicalRateCategorySlug`, or `all`). `cat` is accepted as an alias.',
              schema: {
                type: 'string',
                enum: [...categorySlugs, 'all'],
                default: 'smartphones',
              },
            },
            {
              name: 'criterion',
              in: 'query',
              description:
                'Rate ranking criterion (`combined`, `user`, `expert`, `screen`, `performance`, `camera`, `battery`, `value`).',
              schema: {
                type: 'string',
                enum: [
                  'combined',
                  'user',
                  'expert',
                  'screen',
                  'performance',
                  'camera',
                  'battery',
                  'value',
                ],
                default: 'combined',
              },
            },
            {
              name: 'q',
              in: 'query',
              description:
                'Case-insensitive text filter on the ranked products (name, brand, model, slug, model key, chip, screen), up to 160 characters.',
              schema: { type: 'string' },
            },
            {
              name: 'price',
              in: 'query',
              description:
                'Price segment filter (`all`, `under15m`, `15to25m`, `over25m`).',
              schema: {
                type: 'string',
                enum: ['all', 'under15m', '15to25m', 'over25m'],
                default: 'all',
              },
            },
            {
              name: 'brand',
              in: 'query',
              description: 'Optional brand filter (e.g. `Apple`, `Samsung`).',
              schema: {
                type: 'string',
                default: 'all',
              },
            },
            {
              name: 'limit',
              in: 'query',
              description: 'Max ranked items to return (1..50).',
              schema: {
                type: 'number',
                default: 20,
              },
            },
            DISPLAY_LOCALE_PARAM,
          ],
          responses: {
            '200': {
              description:
                '4-Tier Rate Leaderboard ranking with Top 3 Podium, per-item `deal_radar` and `radar_signal` (both the four export fields) under `data.items`, and Same-Category compare URL. The same payload is also repeated at the top level (`items`, `category`, ...) for older clients; read it from `data` (DOS/Rate#1377).',
              headers: {
                'Cache-Control': publicCacheControlHeader(
                  'public, s-maxage=300, stale-while-revalidate=600',
                  {
                    degradedReason:
                      'auxiliary filtered review count lookups degrade',
                  }
                ),
                ...STATIC_PUBLIC_200_RUNTIME_HEADERS,
                'RateLimit-Limit': {
                  description:
                    'Static policy limit (120) emitted on 200 responses, including degraded `no-store` responses, from shared public API CORS headers.',
                  schema: { type: 'integer', example: 120 },
                },
                'RateLimit-Remaining': {
                  description:
                    'Static policy limit (120) emitted on 200 responses, including degraded `no-store` responses (no per-caller counter is decremented).',
                  schema: { type: 'integer', example: 120 },
                },
                'RateLimit-Reset': {
                  description:
                    'Static policy window duration in seconds (60) emitted on 200 responses, including degraded `no-store` responses.',
                  schema: { type: 'integer', example: 60 },
                },
              },
              content: {
                'application/json': {
                  schema: {
                    type: 'object',
                    properties: {
                      ok: { type: 'boolean', example: true },
                      ...leaderboardTopLevelMirror(),
                      data: {
                        type: 'object',
                        properties: LEADERBOARD_PAYLOAD_PROPERTIES,
                      },
                    },
                  },
                },
              },
            },
            '400': publicNoStoreErrorResponse(
              'Invalid request URL (malformed, protocol-relative, containing control characters, oversized over 8,192 characters, or exceeding 64 query parameters; `code: "INVALID_QUERY"`).'
            ),
            '500': publicNoStoreErrorResponse(
              'Unexpected server or database error while loading leaderboard rankings.'
            ),
            '503': publicNoStoreErrorResponse(
              'Leaderboard data is temporarily unavailable because primary catalog or offer queries failed or the Supabase client is unavailable (`code: "SERVICE_UNAVAILABLE"`).'
            ),
          },
        },
      },
      '/api/v1/rate/buy-or-wait': {
        get: {
          operationId: 'getBuyOrWaitAdvice',
          summary: 'Deterministic AI Buy-or-Wait timing advisor for a product',
          description:
            'Evaluates EU Omnibus 30-day prior price-floor certification, 90-day cycle percentile, fake-strikethrough audit, review trust status, and verified in-stock offer depth to emit a deterministic timing verdict (`buy_now`, `good_price`, `wait_for_drop`, or `avoid_inflated`) with honest `insufficient_data` degradation when verified price history is shorter than 30 days or has a blackout gap. Returns JSON (`format=json`) or Markdown (`format=markdown`). When `format` is omitted, requests sending `Accept: text/markdown` (with RFC 9110 q > 0 and strictly higher than any explicit `application/json` or `text/html` quality; ties default to `json`) receive Markdown; explicit `format` always takes precedence, and 200 responses emit `Vary: Accept` for cache safety. Every Rate link uses the canonical `https://rate.vn` origin, all ratings use the 5-star scale, and all text uses ASCII hyphens only. Limited to 60 requests per minute per client IP.',
          tags: ['Products & Specs'],
          parameters: [
            {
              name: 'slug',
              in: 'query',
              required: true,
              description:
                'Canonical master product slug (e.g. `apple-iphone-16-128gb`).',
              schema: {
                type: 'string',
                maxLength: 120,
              },
            },
            {
              name: 'locale',
              in: 'query',
              required: false,
              description:
                'Rationale language (`vi` or `en`; defaults to `vi`).',
              schema: {
                type: 'string',
                enum: ['vi', 'en'],
                default: 'vi',
              },
            },
            {
              name: 'format',
              in: 'query',
              required: false,
              description:
                'Response format (`json` or `markdown`). When omitted, negotiates `markdown` when `Accept: text/markdown` has q > 0 and strictly exceeds any explicit `application/json` or `text/html` quality (ties default to `json`); otherwise defaults to `json`. Explicit `format` always overrides `Accept`.',
              schema: {
                type: 'string',
                enum: ['json', 'markdown'],
                default: 'json',
              },
            },
          ],
          responses: {
            '200': {
              description:
                'Buy-or-wait timing verdict, confidence band, suggested target price in VND (null when insufficient data), rationale bullets, and supporting signals in JSON (`application/json`) or Markdown (`text/markdown`) format.',
              headers: {
                'Cache-Control': publicCacheControlHeader(
                  'public, s-maxage=120, stale-while-revalidate=300',
                  {
                    degradedReason:
                      'the 90-day price history query hits the pagination cap',
                  }
                ),
                'X-Content-Type-Options': {
                  description: 'Prevents MIME sniffing (`nosniff`).',
                  schema: { type: 'string', example: 'nosniff' },
                },
                [DATA_FRESHNESS_HEADER]: RATE_DATA_FRESHNESS_HEADER_SPEC,
                'RateLimit-Limit': {
                  description:
                    'Maximum requests permitted in the active 60s window (static policy value on healthy cacheable 200 responses).',
                  schema: { type: 'integer', example: 60 },
                },
                'RateLimit-Remaining': {
                  description:
                    'Static policy limit on healthy cacheable 200 responses (60), or caller remaining requests when degraded (`no-store`).',
                  schema: { type: 'integer', example: 60 },
                },
                'RateLimit-Reset': {
                  description:
                    'Static policy window duration in seconds on healthy cacheable 200 responses (60), or seconds until reset when degraded (`no-store`).',
                  schema: { type: 'integer', example: 60 },
                },
                'RateLimit-Policy': {
                  description:
                    'Structured RFC RateLimit-Policy header advertising the 60 req/min quota and window duration in seconds.',
                  schema: { type: 'string', example: '60;w=60' },
                },
                Vary: {
                  description:
                    'Indicates response representation negotiation varies on `Accept` (emitted on both JSON and Markdown 200 responses).',
                  schema: {
                    type: 'string',
                    example: 'Accept',
                  },
                },
                'Content-Signal': {
                  description:
                    'Machine-readable AI content usage signal (emitted on both `format=json` and `format=markdown` 200 responses and `OPTIONS`).',
                  schema: {
                    type: 'string',
                    example: 'ai-train=yes, search=yes, ai-input=yes',
                  },
                },
                'X-Markdown-Tokens': {
                  description:
                    'Approximate LLM token count estimate for the Markdown response body (emitted on `format=markdown` and `Accept: text/markdown`-negotiated Markdown 200 responses).',
                  schema: { type: 'integer', example: 240 },
                },
                'X-Robots-Tag': {
                  description:
                    'Prevents search engines from indexing API responses (`noindex`; applied explicitly by the route handler on Markdown 200 responses).',
                  schema: {
                    type: 'string',
                    example: 'noindex',
                  },
                },
                'Access-Control-Expose-Headers': {
                  description: `Response headers readable by cross-origin browser clients. Both \`format=json\` and \`format=markdown\` 200 responses (plus \`OPTIONS\`) emit \`${PUBLIC_API_MARKDOWN_EXPOSE_HEADERS}\`, including \`Content-Signal\` and \`X-Markdown-Tokens\`.`,
                  schema: {
                    type: 'string',
                    example: PUBLIC_API_MARKDOWN_EXPOSE_HEADERS,
                  },
                },
              },
              content: {
                'application/json': {
                  schema: {
                    type: 'object',
                    required: ['ok', 'data'],
                    properties: {
                      ok: { type: 'boolean', example: true },
                      data: { $ref: '#/components/schemas/BuyOrWaitResult' },
                    },
                  },
                },
                'text/markdown': {
                  schema: {
                    type: 'string',
                    description:
                      'Compact Markdown buy-or-wait verdict with canonical https://rate.vn citation, observedAt timestamp, 5-star rating scale notice, and ASCII hyphens.',
                  },
                },
              },
            },
            '400': publicActiveLimitErrorResponse(
              'Missing, duplicate, or invalid `slug`, `locale`, or `format` query parameter (`INVALID_QUERY`, `INVALID_SLUG`, `INVALID_LOCALE`, or `INVALID_FORMAT`).',
              60,
              60
            ),
            '404': publicActiveLimitErrorResponse(
              'No published master product matched the supplied `slug` (`code: "NOT_FOUND"`).',
              60,
              60
            ),
            '429': publicRateLimitedResponse(
              'More than 60 requests per minute from this client IP.',
              60,
              60,
              { includePublicErrorHeaders: true }
            ),
            '500': publicActiveLimitErrorResponse(
              'Unexpected server error while computing buy-or-wait advice (`code: "INTERNAL_ERROR"`).',
              60,
              60,
              {
                rateLimitNote:
                  'Falls back to static policy `60/60/60/60;w=60` when the rate-limit check did not complete or on the outer `GET` catch fallback.',
                remainingNote: 'Equals `60` on static fallback responses.',
                resetNote: 'Equals `60` on static fallback responses.',
              }
            ),
            '503': publicActiveLimitErrorResponse(
              'Buy-or-wait advisor is temporarily unavailable due to a transient database or upstream outage (`code: "SERVICE_UNAVAILABLE"`).',
              60,
              60,
              {
                rateLimitNote:
                  'Falls back to static policy `60/60/60/60;w=60` when the rate-limit check did not complete.',
                remainingNote: 'Equals `60` on static fallback responses.',
                resetNote: 'Equals `60` on static fallback responses.',
              }
            ),
          },
        },
      },
      '/api/v1/rate/ai-digest': {
        get: {
          operationId: 'getAiDealDigest',
          summary:
            'Compact JSON, Markdown, or daily shorts deal digest for RAG pipelines and AI agents',
          description:
            'Returns a lightweight, cacheable snapshot of verified genuine deals, fake-sale traps, top cross-platform price spreads, and category counts in JSON (`format=json`), Markdown (`format=markdown`), or bare `AiDailyShortsPack` JSON (`format=shorts`, deterministic 30-45s short-form script pack with no `{ ok, data }` envelope). When `format` is omitted, requests sending `Accept: text/markdown` (with RFC 9110 q > 0 and strictly higher than any explicit `application/json` or `text/html` quality; ties default to `json`) receive Markdown; explicit `format` always takes precedence, and 200 responses emit `Vary: Accept` for cache safety. Deal verdicts compare current market listings (`comparisonScope: "current_market_offers"`), using `lowest_current_price` for the lowest current offer rather than historical all-time lows. Every rating uses a 5-star scale with explicit `ratingSource` provenance (`expertRatingStars5` / `expertRatingStarsText` are populated only when `ratingSource` is `"expert"`), every Rate link uses the canonical `https://rate.vn` origin, and all text uses ASCII hyphens only. Limited to 60 requests per minute per client IP; cacheable healthy responses return static policy rate-limit headers.',
          tags: ['Products & Specs'],
          parameters: [
            {
              name: 'format',
              in: 'query',
              required: false,
              description:
                'Response format (`json`, `markdown`, or `shorts`). `shorts` returns a bare `AiDailyShortsPack` JSON object (no `{ ok, data }` envelope). When omitted, negotiates `markdown` when `Accept: text/markdown` has q > 0 and strictly exceeds any explicit `application/json` or `text/html` quality (ties default to `json`); otherwise defaults to `json`. Explicit `format` always overrides `Accept`.',
              schema: {
                type: 'string',
                enum: ['json', 'markdown', 'shorts'],
                default: 'json',
              },
            },
            {
              name: 'locale',
              in: 'query',
              required: false,
              description:
                'Localized text language (`vi` or `en`; defaults to `vi`).',
              schema: {
                type: 'string',
                enum: ['vi', 'en'],
                default: 'vi',
              },
            },
            {
              name: 'category',
              in: 'query',
              required: false,
              description:
                'Optional canonical Rate category slug to filter the digest.',
              schema: {
                type: 'string',
                enum: [...ALL_CANONICAL_CATEGORY_SLUGS],
              },
            },
            {
              name: 'limit',
              in: 'query',
              required: false,
              description:
                'Maximum items per digest section for `format=json`/`markdown`, or maximum total scripts when `format=shorts` (integer from 1 to 20; defaults to 10).',
              schema: {
                type: 'integer',
                minimum: 1,
                maximum: 20,
                default: 10,
              },
            },
            {
              name: 'officialOnly',
              in: 'query',
              required: false,
              description:
                'Filter deal and trap entries to Official Mall merchants only (`isOfficialMall === true`; accepts `true` or `false`, defaults to `false`). When `true`, `priceSpreadLeaders` is omitted because spread entries lack per-merchant official status.',
              schema: {
                type: 'boolean',
                default: false,
              },
            },
            {
              name: 'platform',
              in: 'query',
              required: false,
              description:
                'Optional allowlisted retailer/marketplace slug (case-insensitive) or `all` (defaults to `all`). Matches `platform` on deal/trap entries and `cheapestPlatform` or `priciestPlatform` on spread entries.',
              schema: {
                type: 'string',
                enum: [...supportedPlatforms, 'all'],
                default: 'all',
              },
            },
            {
              name: 'minTrust',
              in: 'query',
              required: false,
              description:
                'Minimum merchant trust score (`0` to `100` with at most 1 decimal place, default `0`, enforced server-side by `parseAiDigestMinTrustStrict`), mapped to `merchantRiskScore <= 100 - minTrust` (where `merchantRiskScore` is on the 0-100 risk scale, higher = riskier). When `minTrust > 0`, null/unknown `merchantRiskScore` fails closed and `priceSpreadLeaders` is omitted because spread entries lack per-merchant trust metadata.',
              schema: {
                type: 'number',
                minimum: 0,
                maximum: 100,
                default: 0,
              },
            },
          ],
          responses: {
            '200': {
              description:
                'Compact AI deal digest in JSON (`application/json`, wrapped `AiDigestPayload` for `format=json` or bare `AiDailyShortsPack` for `format=shorts`) or Markdown (`text/markdown`) format.',
              headers: {
                'Cache-Control': publicCacheControlHeader(
                  'public, s-maxage=300, stale-while-revalidate=600',
                  {
                    degradedReason:
                      'the auxiliary category map or item-link lookup degrades',
                  }
                ),
                [DATA_FRESHNESS_HEADER]: RATE_DATA_FRESHNESS_HEADER_SPEC,
                'X-Content-Type-Options': {
                  description: 'Always `nosniff`.',
                  schema: {
                    type: 'string',
                    example: 'nosniff',
                  },
                },
                'RateLimit-Limit': {
                  description:
                    'Maximum requests permitted in the active 60s window (static policy value on healthy cacheable 200 responses).',
                  schema: { type: 'integer', example: 60 },
                },
                'RateLimit-Remaining': {
                  description:
                    'Static policy limit on healthy cacheable 200 responses (60), or caller remaining requests when degraded (`no-store`).',
                  schema: { type: 'integer', example: 60 },
                },
                'RateLimit-Reset': {
                  description:
                    'Static policy window duration in seconds on healthy cacheable 200 responses (60), or seconds until reset when degraded (`no-store`).',
                  schema: { type: 'integer', example: 60 },
                },
                'RateLimit-Policy': {
                  description:
                    'Structured RFC RateLimit-Policy header advertising the 60 req/min quota and window duration in seconds.',
                  schema: { type: 'string', example: '60;w=60' },
                },
                Vary: {
                  description:
                    'Indicates response representation negotiation varies on `Accept` (emitted on both JSON and Markdown 200 responses).',
                  schema: {
                    type: 'string',
                    example: 'Accept',
                  },
                },
                'Content-Signal': {
                  description:
                    'Machine-readable AI content usage signal (emitted on `format=json`, `format=markdown`, and `format=shorts` 200 responses).',
                  schema: {
                    type: 'string',
                    example: 'ai-train=yes, search=yes, ai-input=yes',
                  },
                },
                'X-Markdown-Tokens': {
                  description:
                    'Approximate LLM token count estimate for the Markdown response body (emitted on `format=markdown` and `Accept: text/markdown`-negotiated Markdown 200 responses).',
                  schema: { type: 'integer', example: 420 },
                },
                'X-Robots-Tag': {
                  description:
                    'Prevents search engines from indexing API responses (`noindex`; applied to `format=json`, `format=markdown`, and `format=shorts` 200 responses via `/api/:path*` in `next.config.mjs`, and also set explicitly by the route handler on `format=markdown`).',
                  schema: {
                    type: 'string',
                    example: 'noindex',
                  },
                },
                'Access-Control-Expose-Headers': {
                  description: `Response headers readable by cross-origin browser clients. \`format=json\`, \`format=markdown\`, and \`format=shorts\` 200 responses all emit \`${PUBLIC_API_MARKDOWN_EXPOSE_HEADERS}\`, including \`Content-Signal\` and \`X-Markdown-Tokens\`.`,
                  schema: {
                    type: 'string',
                    example: PUBLIC_API_MARKDOWN_EXPOSE_HEADERS,
                  },
                },
              },
              content: {
                'application/json': {
                  schema: {
                    oneOf: [
                      {
                        type: 'object',
                        required: ['ok', 'data'],
                        properties: {
                          ok: { type: 'boolean', example: true },
                          data: {
                            $ref: '#/components/schemas/AiDigestPayload',
                          },
                        },
                      },
                      { $ref: '#/components/schemas/AiDailyShortsPack' },
                    ],
                  },
                },
                'text/markdown': {
                  schema: {
                    type: 'string',
                    description:
                      'Compact Markdown snapshot with canonical https://rate.vn links, 5-star ratings, and ASCII hyphens.',
                  },
                },
              },
            },
            '400': publicActiveLimitErrorResponse(
              'Invalid or duplicate `format`, `locale`, `category`, `limit`, `officialOnly`, `platform`, or `minTrust` query parameter (`INVALID_QUERY`, `INVALID_FORMAT`, `INVALID_LOCALE`, `INVALID_CATEGORY`, `INVALID_LIMIT`, `INVALID_OFFICIAL_ONLY`, `INVALID_PLATFORM`, or `INVALID_MIN_TRUST`).',
              60,
              60
            ),
            '429': publicRateLimitedResponse(
              'More than 60 requests per minute from this client IP.',
              60,
              60,
              { includePublicErrorHeaders: true }
            ),
            '500': publicActiveLimitErrorResponse(
              'Unexpected server error while building the AI deal digest (`code: "INTERNAL_ERROR"`).',
              60,
              60,
              {
                rateLimitNote:
                  'Falls back to static policy `60/60/60/60;w=60` when the rate-limit check did not complete or on the outer `GET` catch fallback.',
                remainingNote: 'Equals `60` on static fallback responses.',
                resetNote: 'Equals `60` on static fallback responses.',
              }
            ),
            '503': publicActiveLimitErrorResponse(
              'AI deal digest is temporarily unavailable due to a transient database or upstream outage (`code: "SERVICE_UNAVAILABLE"`).',
              60,
              60,
              {
                rateLimitNote:
                  'Falls back to static policy `60/60/60/60;w=60` when the rate-limit check did not complete.',
                remainingNote: 'Equals `60` on static fallback responses.',
                resetNote: 'Equals `60` on static fallback responses.',
              }
            ),
          },
        },
      },
      '/api/v1/rate/deals': {
        get: {
          operationId: 'getCrossPlatformDealRadar',
          summary:
            'Cross-Platform Deal Radar & Fake-Sale Trap Feed across 22 platforms',
          description:
            'Returns real-time genuine cross-platform deals (`genuineDeals`, current offers below the cross-retailer median), inflated fake-sale traps (`fakeSaleTraps`) audited against cross-retailer median prices, and `priceSpreadLeaders` (largest verified cross-platform price spreads). A genuine deal has `verdict` `genuine_all_time_low` (the multi-platform price floor) only when the product has 3 or more offers and the deal is the cheapest offer at least 2% below the median; otherwise it is `best_market_deal`, since the median of 2 offers is just their midpoint. On `priceSpreadLeaders`, `platformCount` counts distinct in-band platforms participating in the comparable spread after median-band outlier filtering, while `offerCount` and `medianPrice` remain cluster-wide across all valid offers.',
          tags: ['Products & Specs'],
          parameters: [
            {
              name: 'category',
              in: 'query',
              description:
                'Deal-eligible canonical category slug across all 19 retail product and service categories (or `all`). Alias `cat` is also accepted; place and organization slugs return empty deal lists.',
              schema: {
                type: 'string',
                enum: [...DEAL_CATEGORY_SLUGS, 'all'],
                default: 'all',
              },
            },
            {
              name: 'platform',
              in: 'query',
              description: 'Optional retailer filter.',
              schema: {
                type: 'string',
                enum: [...supportedPlatforms, 'all'],
                default: 'all',
              },
            },
            {
              name: 'limit',
              in: 'query',
              description: 'Max items per list (1..50).',
              schema: {
                type: 'number',
                default: 12,
              },
            },
            DISPLAY_LOCALE_PARAM,
          ],
          responses: {
            '200': {
              description:
                'Genuine deal radar and fake-sale trap list across 22 retailers.',
              headers: {
                'Cache-Control': publicCacheControlHeader(
                  'public, s-maxage=120, stale-while-revalidate=300',
                  {
                    degradedReason:
                      'the auxiliary category map or item-link lookup degrades',
                  }
                ),
                'X-Content-Type-Options': X_CONTENT_TYPE_OPTIONS_HEADER,
                [DATA_FRESHNESS_HEADER]: RATE_DATA_FRESHNESS_HEADER_SPEC,
                ...PUBLIC_RATE_LIMIT_RESPONSE_HEADERS,
                'RateLimit-Remaining': {
                  description:
                    'Static policy limit (120) emitted on 200 responses, including degraded `no-store` responses (no per-caller counter is decremented).',
                  schema: { type: 'integer', example: 120 },
                },
                'Access-Control-Expose-Headers': {
                  description:
                    'Response headers readable by cross-origin browser clients.',
                  schema: {
                    type: 'string',
                    example: PUBLIC_API_BASE_EXPOSE_HEADERS,
                  },
                },
              },
              content: jsonBody({
                type: 'object',
                required: ['ok', 'data'],
                properties: {
                  ok: { type: 'boolean', example: true },
                  data: {
                    type: 'object',
                    additionalProperties: true,
                    required: [
                      'generatedAt',
                      'categoryFilter',
                      'totalClustersAnalyzed',
                      'totalOffersAnalyzed',
                      'totalMerchantsAnalyzed',
                      'genuineDeals',
                      'fakeSaleTraps',
                      'priceSpreadLeaders',
                    ],
                    properties: {
                      generatedAt: { type: 'string', format: 'date-time' },
                      categoryFilter: {
                        type: 'string',
                        enum: [...categorySlugs, 'all'],
                      },
                      platformFilter: { type: 'string' },
                      totalClustersAnalyzed: { type: 'integer' },
                      totalOffersAnalyzed: { type: 'integer' },
                      totalMerchantsAnalyzed: { type: 'integer' },
                      genuineDeals: {
                        type: 'array',
                        items: {
                          type: 'object',
                          additionalProperties: true,
                          properties: {
                            productName: { type: 'string' },
                            display_name: DISPLAY_NAME_SCHEMA,
                            currency: PRICE_CURRENCY_SCHEMA,
                          },
                        },
                      },
                      fakeSaleTraps: {
                        type: 'array',
                        items: {
                          type: 'object',
                          additionalProperties: true,
                          properties: {
                            productName: { type: 'string' },
                            display_name: DISPLAY_NAME_SCHEMA,
                            currency: PRICE_CURRENCY_SCHEMA,
                          },
                        },
                      },
                      priceSpreadLeaders: {
                        type: 'array',
                        description:
                          'Products with the largest verified cross-platform price spreads. `platformCount` counts distinct in-band platforms participating in the comparable spread after median-band outlier filtering, while `offerCount` and `medianPrice` remain cluster-wide across all valid offers.',
                        items: {
                          type: 'object',
                          additionalProperties: true,
                          properties: {
                            productName: { type: 'string' },
                            display_name: DISPLAY_NAME_SCHEMA,
                            currency: PRICE_CURRENCY_SCHEMA,
                            platformCount: {
                              type: 'integer',
                              minimum: 0,
                              description:
                                'Count of distinct in-band platforms participating in the comparable price spread after median-band outlier filtering (excludes outlier-only platforms).',
                            },
                            offerCount: {
                              type: 'integer',
                              minimum: 0,
                              description:
                                'Cluster-wide count of all valid offers for the product across all platforms (before median-band spread outlier filtering).',
                            },
                            medianPrice: {
                              type: 'number',
                              description:
                                'Cluster-wide median price computed across all valid offers for the product.',
                            },
                          },
                        },
                      },
                    },
                  },
                },
              }),
            },
            '400': publicNoStoreErrorResponse(
              'Invalid request URL (malformed URL, oversized URL/query string, or too many query parameters).'
            ),
            '500': publicNoStoreErrorResponse(
              'Failed to load Cross-Platform Deal Radar.'
            ),
            '503': publicNoStoreErrorResponse(
              'Deal radar is temporarily unavailable because the primary catalog or offer read failed or the Supabase client is unavailable.'
            ),
          },
        },
      },
      '/api/v1/rate/requests': {
        get: {
          operationId: 'listReviewRequests',
          summary: 'List community review requests',
          description:
            'Returns public community review requests enriched with public reviewer profile metadata (`slug`, `display_name`, `rank_tier`, `level`, `identity_level`). Fails open cleanly when migration tables are not yet deployed.',
          tags: ['Community Reviews & Voting'],
          parameters: [
            {
              name: 'sort',
              in: 'query',
              description: 'Sort order for review requests.',
              schema: {
                type: 'string',
                enum: ['hot', 'bounty', 'newest', 'answered'],
                default: 'hot',
              },
            },
            {
              name: 'limit',
              in: 'query',
              description: 'Maximum number of requests to return (1-50).',
              schema: {
                type: 'integer',
                minimum: 1,
                maximum: 50,
                default: 24,
              },
            },
          ],
          responses: {
            '200': {
              description: 'List of community review requests.',
              headers: {
                'Cache-Control': publicCacheControlHeader(
                  'public, s-maxage=30, stale-while-revalidate=60',
                  {
                    degradedReason:
                      '`schema_ready` is `false` or `degraded` is `true` (primary or auxiliary review-request DB reads fail transiently)',
                  }
                ),
                Vary: ORIGIN_VARY_HEADER,
                ...STATIC_PUBLIC_200_RUNTIME_HEADERS,
                'RateLimit-Limit': {
                  description:
                    'Static policy limit (120) emitted on 200 responses, including degraded `no-store` responses, from shared public API CORS headers.',
                  schema: { type: 'integer', example: 120 },
                },
                'RateLimit-Remaining': {
                  description:
                    'Static policy limit (120) emitted on 200 responses, including degraded `no-store` responses (no per-caller counter is decremented).',
                  schema: { type: 'integer', example: 120 },
                },
                'RateLimit-Reset': {
                  description:
                    'Static policy window duration in seconds (60) emitted on 200 responses, including degraded `no-store` responses.',
                  schema: { type: 'integer', example: 60 },
                },
                'RateLimit-Policy': {
                  description:
                    'Structured RFC RateLimit-Policy header advertising the static 120 req/min policy and window duration in seconds (`120;w=60`), emitted on 200 responses including degraded `no-store` responses.',
                  schema: { type: 'string', example: '120;w=60' },
                },
                'Access-Control-Expose-Headers': {
                  description:
                    'Response headers readable by cross-origin browser clients. Includes `Retry-After` alongside the static `RateLimit-*` headers and `X-Rate-Data-Freshness` on both healthy and degraded `no-store` 200 responses.',
                  schema: {
                    type: 'string',
                    example:
                      'RateLimit-Limit, RateLimit-Remaining, RateLimit-Reset, RateLimit-Policy, Retry-After, X-Rate-Data-Freshness',
                  },
                },
              },
              content: {
                'application/json': {
                  schema: {
                    type: 'object',
                    properties: {
                      ok: { type: 'boolean', example: true },
                      sort: {
                        type: 'string',
                        enum: ['hot', 'bounty', 'newest', 'answered'],
                      },
                      schema_ready: { type: 'boolean' },
                      degraded: {
                        type: 'boolean',
                        description:
                          'True when any primary or auxiliary review-request read failed transiently or the schema is unavailable.',
                      },
                      primary_read_failed: {
                        type: 'boolean',
                        description:
                          'True when the primary review_requests list query failed (or the schema is unavailable), distinguishing an outage from a genuinely empty feed.',
                      },
                      total_open_count: { type: 'integer', minimum: 0 },
                      requests: {
                        type: 'array',
                        items: {
                          type: 'object',
                          properties: {
                            id: { type: 'string', format: 'uuid' },
                            requester_profile_id: {
                              type: ['string', 'null'],
                              format: 'uuid',
                            },
                            item_id: {
                              type: ['string', 'null'],
                              format: 'uuid',
                            },
                            requested_title: { type: 'string' },
                            source_url: { type: ['string', 'null'] },
                            source_hostname: { type: ['string', 'null'] },
                            category_slug: { type: ['string', 'null'] },
                            question_note: { type: ['string', 'null'] },
                            bounty_rate: { type: 'integer', minimum: 0 },
                            watcher_count: { type: 'integer', minimum: 0 },
                            status: {
                              type: 'string',
                              enum: ['open', 'fulfilled', 'closed'],
                            },
                            fulfilled_review_id: {
                              type: ['string', 'null'],
                              format: 'uuid',
                            },
                            created_at: {
                              type: 'string',
                              format: 'date-time',
                            },
                          },
                        },
                      },
                      top_respondents: {
                        type: 'array',
                        items: {
                          type: 'object',
                          properties: {
                            id: { type: 'string', format: 'uuid' },
                            slug: { type: 'string' },
                            display_name: { type: 'string' },
                            rank_tier: { type: 'string' },
                            level: { type: 'integer', minimum: 1 },
                            identity_level: { type: 'string' },
                          },
                        },
                      },
                    },
                  },
                },
              },
            },
            '500': publicNoStoreErrorResponse(
              'Unexpected server error while loading community review requests.'
            ),
          },
        },
        post: {
          operationId: 'createReviewRequest',
          summary: 'Submit a new community review request',
          description:
            'Authenticated endpoint to submit a review request for an external http(s) URL or an existing item, with an optional question note. Requires a full authenticated Rate account (anonymous sessions are rejected with `403`). `bounty_rate` must currently be `0` (`400 BOUNTY_NOT_ENABLED` for positive values until RATE escrow is enabled). Auto-provisions a baseline `rate_member` reviewer profile on first write; limited to 10 requests per 10 minutes per user; never cached (`Cache-Control: private, no-store`).',
          tags: ['Community Reviews & Voting'],
          security: [{ bearerAuth: [] }],
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: {
                    requested_title: { type: 'string', maxLength: 200 },
                    source_url: { type: 'string', format: 'uri' },
                    item_id: { type: 'string', format: 'uuid' },
                    category_slug: { type: 'string', maxLength: 64 },
                    question_note: { type: 'string', maxLength: 1000 },
                    bounty_rate: {
                      type: 'integer',
                      minimum: 0,
                      maximum: 0,
                      default: 0,
                      description:
                        'Must be 0 while RATE bounty escrow is not yet enabled (positive values return 400 BOUNTY_NOT_ENABLED).',
                    },
                  },
                },
              },
            },
          },
          responses: {
            '201': {
              description: 'Created review request.',
              content: {
                'application/json': {
                  schema: {
                    type: 'object',
                    properties: {
                      ok: { type: 'boolean', example: true },
                      watching: { type: 'boolean' },
                      request: {
                        type: 'object',
                        properties: {
                          id: { type: 'string', format: 'uuid' },
                          requested_title: { type: 'string' },
                          source_url: { type: ['string', 'null'] },
                          source_hostname: { type: ['string', 'null'] },
                          category_slug: { type: ['string', 'null'] },
                          question_note: { type: ['string', 'null'] },
                          bounty_rate: { type: 'integer', minimum: 0 },
                          watcher_count: { type: 'integer', minimum: 0 },
                          status: {
                            type: 'string',
                            enum: ['open', 'fulfilled', 'closed'],
                          },
                          created_at: { type: 'string', format: 'date-time' },
                        },
                      },
                    },
                  },
                },
              },
            },
            '400': errorResponse(
              'Invalid review request payload, reference, or positive bounty_rate.'
            ),
            '401': errorResponse('Authentication required.'),
            '403': errorResponse(
              'Full authenticated Rate account and reviewer profile required (anonymous sessions are rejected).'
            ),
            '413': errorResponse('Request payload too large.'),
            '429': rateLimitedResponse(
              'More than 10 review requests per 10 minutes for this user.',
              600,
              10
            ),
            '503': errorResponse(
              'Review requests temporarily unavailable during rollout.'
            ),
          },
        },
      },
      '/api/v1/rate/requests/my-watches': {
        post: {
          operationId: 'getMyWatchedReviewRequestIds',
          summary:
            'List which review request IDs among `ids` are watched by the caller',
          description:
            'Returns the subset of `ids` (up to 100 UUIDs) currently watched by the signed-in caller without provisioning a reviewer profile if none exists yet. Requires a full authenticated Rate account (anonymous sessions are rejected with `403`); limited to 60 requests per minute per user; private caller-only read; never exposes `profile_id` or `user_id`; never cached (`Cache-Control: private, no-store`).',
          tags: ['Community Reviews & Voting'],
          security: [{ bearerAuth: [] }],
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['ids'],
                  properties: {
                    ids: {
                      type: 'array',
                      maxItems: 100,
                      items: { type: 'string', format: 'uuid' },
                    },
                  },
                },
              },
            },
          },
          responses: {
            '200': {
              description:
                'Watched review request UUIDs among the requested IDs.',
              content: {
                'application/json': {
                  schema: {
                    type: 'object',
                    properties: {
                      ok: { type: 'boolean', example: true },
                      watched_ids: {
                        type: 'array',
                        items: { type: 'string', format: 'uuid' },
                      },
                    },
                  },
                },
              },
            },
            '400': errorResponse(
              'Invalid JSON body or `ids` is not an array of up to 100 UUIDs.'
            ),
            '401': errorResponse('Authentication required.'),
            '403': errorResponse('Real authenticated account required.'),
            '413': errorResponse('Request payload too large.'),
            '429': rateLimitedResponse(
              'More than 60 watch status lookups per minute for this user.'
            ),
            '503': errorResponse(
              'Review request watch status lookup is temporarily unavailable.'
            ),
          },
        },
      },
      '/api/v1/rate/requests/{id}/watch': {
        post: {
          operationId: 'toggleReviewRequestWatch',
          summary: 'Update or toggle +1 watch on a review request',
          description:
            'Authenticated endpoint to toggle (with an empty body) or explicitly set (`{ "watch": true|false }`) the caller watch status on a specific review request UUID. Requires a full authenticated Rate account (anonymous sessions are rejected with `403`); non-empty payloads must be valid JSON objects; limited to 30 updates per minute per user; never cached (`Cache-Control: private, no-store`).',
          tags: ['Community Reviews & Voting'],
          security: [{ bearerAuth: [] }],
          parameters: [
            {
              name: 'id',
              in: 'path',
              required: true,
              description: 'Review request UUID.',
              schema: { type: 'string', format: 'uuid' },
            },
          ],
          requestBody: {
            required: false,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: {
                    watch: {
                      type: 'boolean',
                      description:
                        'Optional explicit target watch state (`true` = watch, `false` = unwatch). Omit to toggle current state.',
                    },
                  },
                },
              },
            },
          },
          responses: {
            '200': {
              description: 'Updated watch state.',
              content: {
                'application/json': {
                  schema: {
                    type: 'object',
                    properties: {
                      ok: { type: 'boolean', example: true },
                      request_id: { type: 'string', format: 'uuid' },
                      watching: { type: 'boolean' },
                      watcher_count: {
                        type: ['integer', 'null'],
                        minimum: 0,
                      },
                    },
                  },
                },
              },
            },
            '400': errorResponse('Invalid review request ID or JSON body.'),
            '401': errorResponse('Authentication required.'),
            '403': errorResponse(
              'Full authenticated Rate account and reviewer profile required (anonymous sessions are rejected).'
            ),
            '404': errorResponse('Review request not found.'),
            '413': errorResponse('Request payload too large.'),
            '429': rateLimitedResponse(
              'More than 30 watch updates per minute for this user.',
              60,
              30
            ),
            '503': errorResponse(
              'Review request watching temporarily unavailable during rollout.'
            ),
          },
        },
      },
      '/api/v1/rate/openapi': {
        get: {
          operationId: 'getOpenApiSpecification',
          summary: 'Retrieve this OpenAPI 3.1.0 machine-readable specification',
          description:
            'Returns the complete OpenAPI 3.1.0 JSON schema for all Rate REST API v1 endpoints.',
          tags: ['Platform Telemetry'],
          responses: {
            '200': {
              description: 'OpenAPI 3.1.0 JSON document.',
              headers: {
                'Cache-Control': publicCacheControlHeader(
                  'public, s-maxage=3600, stale-while-revalidate=86400'
                ),
                'X-Content-Type-Options': X_CONTENT_TYPE_OPTIONS_HEADER,
                [DATA_FRESHNESS_HEADER]: RATE_DATA_FRESHNESS_HEADER_SPEC,
                ...PUBLIC_RATE_LIMIT_RESPONSE_HEADERS,
                'RateLimit-Remaining': {
                  description:
                    'Static policy limit (120) emitted on 200 responses (no per-caller counter is decremented).',
                  schema: { type: 'integer', example: 120 },
                },
                'Access-Control-Expose-Headers': {
                  description:
                    'Response headers readable by cross-origin browser clients.',
                  schema: {
                    type: 'string',
                    example: PUBLIC_API_BASE_EXPOSE_HEADERS,
                  },
                },
              },
              content: jsonBody({
                type: 'object',
                required: ['openapi', 'info', 'paths'],
                properties: {
                  openapi: { type: 'string', example: '3.1.0' },
                  info: { type: 'object', additionalProperties: true },
                  servers: {
                    type: 'array',
                    items: {
                      type: 'object',
                      required: ['url'],
                      properties: {
                        url: { type: 'string', format: 'uri' },
                        description: { type: 'string' },
                      },
                    },
                  },
                  paths: { type: 'object', additionalProperties: true },
                  components: { type: 'object', additionalProperties: true },
                },
              }),
            },
            '500': publicNoStoreErrorResponse(
              'Failed to build OpenAPI specification.'
            ),
          },
        },
      },
      '/api/v1/rate/openapi.json': {
        get: {
          operationId: 'getOpenApiSpecificationJson',
          summary:
            'Retrieve this OpenAPI 3.1.0 machine-readable specification (JSON)',
          description:
            'Returns the complete OpenAPI 3.1.0 JSON schema for all Rate REST API v1 endpoints.',
          tags: ['Platform Telemetry'],
          responses: {
            '200': {
              description: 'OpenAPI 3.1.0 JSON document.',
              headers: {
                'Cache-Control': publicCacheControlHeader(
                  'public, s-maxage=3600, stale-while-revalidate=86400'
                ),
                'X-Content-Type-Options': X_CONTENT_TYPE_OPTIONS_HEADER,
                [DATA_FRESHNESS_HEADER]: RATE_DATA_FRESHNESS_HEADER_SPEC,
                ...PUBLIC_RATE_LIMIT_RESPONSE_HEADERS,
                'RateLimit-Remaining': {
                  description:
                    'Static policy limit (120) emitted on 200 responses (no per-caller counter is decremented).',
                  schema: { type: 'integer', example: 120 },
                },
                'Access-Control-Expose-Headers': {
                  description:
                    'Response headers readable by cross-origin browser clients.',
                  schema: {
                    type: 'string',
                    example: PUBLIC_API_BASE_EXPOSE_HEADERS,
                  },
                },
              },
              content: jsonBody({
                type: 'object',
                required: ['openapi', 'info', 'paths'],
                properties: {
                  openapi: { type: 'string', example: '3.1.0' },
                  info: { type: 'object', additionalProperties: true },
                  servers: {
                    type: 'array',
                    items: {
                      type: 'object',
                      required: ['url'],
                      properties: {
                        url: { type: 'string', format: 'uri' },
                        description: { type: 'string' },
                      },
                    },
                  },
                  paths: { type: 'object', additionalProperties: true },
                  components: { type: 'object', additionalProperties: true },
                },
              }),
            },
            '500': publicNoStoreErrorResponse(
              'Failed to build OpenAPI specification.'
            ),
          },
        },
      },
      '/api/v1/rate/places/{id}/photos': {
        get: {
          operationId: 'listPlacePhotos',
          summary: 'List approved photos for a place',
          description:
            'Returns approved community and verified-owner photos for a place (primary photo first, then newest approved), `own_photo_count`, and when authenticated the caller own pending or rejected uploads.',
          tags: ['Community Reviews'],
          parameters: [
            {
              name: 'id',
              in: 'path',
              required: true,
              description: 'Place master product UUID.',
              schema: { type: 'string', format: 'uuid' },
            },
          ],
          responses: {
            '200': {
              description: 'Approved place photos and optional caller uploads.',
              content: jsonBody({
                type: 'object',
                required: ['ok', 'data'],
                properties: {
                  ok: { type: 'boolean', example: true },
                  data: {
                    type: 'object',
                    required: ['photos', 'own_photo_count', 'my_photos'],
                    properties: {
                      photos: {
                        type: 'array',
                        items: {
                          $ref: '#/components/schemas/PlacePhotoItem',
                        },
                      },
                      own_photo_count: { type: 'integer', minimum: 0 },
                      my_photos: {
                        type: 'array',
                        items: {
                          $ref: '#/components/schemas/PlacePhotoItem',
                        },
                      },
                    },
                  },
                },
              }),
            },
            '400': errorResponse('Invalid place UUID.'),
            '500': errorResponse(
              'Failed to load place photos or unexpected server error (`code: "QUERY_FAILED"` or `"INTERNAL_ERROR"`).'
            ),
            '503': errorResponse(
              'Place photos read is temporarily unavailable due to a transient backend or query envelope failure (`code: "QUERY_FAILED"`).'
            ),
          },
        },
        post: {
          operationId: 'uploadPlacePhoto',
          summary: 'Upload a reviewer or verified-owner place photo',
          description:
            'Validates magic bytes (JPEG, PNG, WebP), strips 100% of EXIF/GPS metadata via WebP re-encoding, and stores the main image plus 480px thumbnail. Reviewer uploads enter pending moderation; verified owner uploads (`source=owner`) are approved immediately.',
          tags: ['Community Reviews'],
          parameters: [
            {
              name: 'id',
              in: 'path',
              required: true,
              description: 'Place master product UUID.',
              schema: { type: 'string', format: 'uuid' },
            },
          ],
          responses: {
            '201': {
              description: 'Photo processed and uploaded.',
              content: jsonBody({
                type: 'object',
                required: ['ok', 'data'],
                properties: {
                  ok: { type: 'boolean', example: true },
                  data: {
                    type: 'object',
                    required: ['photo'],
                    properties: {
                      photo: {
                        anyOf: [
                          { $ref: '#/components/schemas/PlacePhotoItem' },
                          { type: 'null' },
                        ],
                      },
                    },
                  },
                },
              }),
            },
            '400': errorResponse(
              'Invalid multipart upload, missing rights grant, or invalid image.'
            ),
            '401': errorResponse('Authentication required.'),
            '403': errorResponse(
              'Verified owner status or review authorship required.'
            ),
            '404': errorResponse('Place or review not found.'),
            '413': errorResponse('Photo exceeds the 5 MB size limit.'),
            '429': rateLimitedResponse(
              'Upload rate limit exceeded (20 uploads per 10 minutes per user).',
              600,
              20
            ),
            '500': errorResponse(
              'Failed to verify or save the uploaded place photo, or unexpected server error (`code: "DB_INSERT_FAILED"`, `"QUERY_FAILED"`, `"COUNT_FAILED"`, `"REVIEW_VERIFICATION_FAILED"`, or `"INTERNAL_ERROR"`).'
            ),
            '502': errorResponse(
              'Failed to store the uploaded photo or thumbnail in object storage (`code: "STORAGE_UPLOAD_FAILED"`).'
            ),
            '503': errorResponse(
              'Place photos schema or backend service is temporarily unavailable.'
            ),
          },
        },
      },
      '/api/v1/rate/places/{id}/photos/{photoId}': {
        patch: {
          operationId: 'updatePlacePhotoPrimary',
          summary: 'Set or clear the primary photo for a place',
          description:
            'Allows a verified owner of the place to promote an approved photo to primary (clearing any prior primary photo on that place).',
          tags: ['Community Reviews'],
          parameters: [
            {
              name: 'id',
              in: 'path',
              required: true,
              description: 'Place master product UUID.',
              schema: { type: 'string', format: 'uuid' },
            },
            {
              name: 'photoId',
              in: 'path',
              required: true,
              description: 'Place photo UUID.',
              schema: { type: 'string', format: 'uuid' },
            },
          ],
          responses: {
            '200': {
              description: 'Updated place photo record.',
              content: jsonBody({
                type: 'object',
                required: ['ok', 'data'],
                properties: {
                  ok: { type: 'boolean', example: true },
                  data: {
                    type: 'object',
                    required: ['photo'],
                    properties: {
                      photo: {
                        $ref: '#/components/schemas/PlacePhotoItem',
                      },
                    },
                  },
                },
              }),
            },
            '400': errorResponse('Invalid payload or photo not approved.'),
            '401': errorResponse('Authentication required.'),
            '403': errorResponse('Verified owner status required.'),
            '404': errorResponse('Photo not found.'),
            '503': errorResponse('Place photos schema unavailable.'),
          },
        },
        delete: {
          operationId: 'deletePlacePhoto',
          summary: 'Delete a place photo and its storage objects',
          description:
            'Allows the original uploader or an administrator to remove a place photo row and delete both main and thumbnail objects from Storage.',
          tags: ['Community Reviews'],
          parameters: [
            {
              name: 'id',
              in: 'path',
              required: true,
              description: 'Place master product UUID.',
              schema: { type: 'string', format: 'uuid' },
            },
            {
              name: 'photoId',
              in: 'path',
              required: true,
              description: 'Place photo UUID.',
              schema: { type: 'string', format: 'uuid' },
            },
          ],
          responses: {
            '200': {
              description: 'Photo deleted.',
              content: jsonBody({
                type: 'object',
                required: ['ok', 'data'],
                properties: {
                  ok: { type: 'boolean', example: true },
                  data: {
                    type: 'object',
                    required: ['deleted', 'id'],
                    properties: {
                      deleted: { type: 'boolean', example: true },
                      id: { type: 'string', format: 'uuid' },
                    },
                  },
                },
              }),
            },
            '401': errorResponse('Authentication required.'),
            '403': errorResponse('Only the uploader or admin can delete.'),
            '404': errorResponse('Photo not found.'),
            '503': errorResponse('Place photos schema unavailable.'),
          },
        },
      },
      '/api/v1/rate/places/{id}/photos/{photoId}/report': {
        post: {
          operationId: 'reportPlacePhoto',
          summary: 'Report an approved place photo for moderation review',
          description:
            'Submits an authenticated report (`inappropriate`, `wrong_place`, `copyright`, `privacy`, `spam`, optional note <= 280 chars) and increments the photo report counter.',
          tags: ['Community Reviews'],
          parameters: [
            {
              name: 'id',
              in: 'path',
              required: true,
              description: 'Place master product UUID.',
              schema: { type: 'string', format: 'uuid' },
            },
            {
              name: 'photoId',
              in: 'path',
              required: true,
              description: 'Place photo UUID.',
              schema: { type: 'string', format: 'uuid' },
            },
          ],
          responses: {
            '201': {
              description: 'Report recorded.',
              content: jsonBody({
                type: 'object',
                required: ['ok', 'data'],
                properties: {
                  ok: { type: 'boolean', example: true },
                  data: {
                    type: 'object',
                    required: ['reported', 'photo_id', 'reason'],
                    properties: {
                      reported: { type: 'boolean', example: true },
                      photo_id: { type: 'string', format: 'uuid' },
                      reason: { type: 'string' },
                      report_count: { type: 'integer', minimum: 1 },
                    },
                    additionalProperties: true,
                  },
                },
              }),
            },
            '400': errorResponse('Invalid reason or note length.'),
            '401': errorResponse('Authentication required.'),
            '404': errorResponse('Approved photo not found.'),
            '409': errorResponse('Caller already reported this photo.'),
            '429': rateLimitedResponse(
              'Report rate limit exceeded (15 reports per 10 minutes per user).',
              600,
              15
            ),
            '503': errorResponse('Place photos schema unavailable.'),
          },
        },
      },
      '/api/v1/rate/places/{id}/claim': {
        get: {
          operationId: 'getPlaceClaimStatus',
          summary: 'Get verified owner status and caller claim for a place',
          description:
            'Returns whether the place has a verified owner, whether the authenticated caller is the verified owner, normalized website host (if any), and the caller own latest claim record (never exposing verification_token_hash).',
          tags: ['Community Reviews'],
          parameters: [
            {
              name: 'id',
              in: 'path',
              required: true,
              description: 'Place master product UUID.',
              schema: { type: 'string', format: 'uuid' },
            },
          ],
          responses: {
            '200': {
              description:
                'Place ownership verification status and optional caller claim.',
              content: jsonBody({
                type: 'object',
                required: ['ok', 'data'],
                properties: {
                  ok: { type: 'boolean', example: true },
                  data: {
                    type: 'object',
                    required: [
                      'place_id',
                      'has_verified_owner',
                      'is_verified_owner',
                      'website_host',
                      'my_claim',
                    ],
                    properties: {
                      place_id: { type: 'string', format: 'uuid' },
                      has_verified_owner: { type: 'boolean' },
                      is_verified_owner: { type: 'boolean' },
                      website_host: { type: ['string', 'null'] },
                      my_claim: {
                        anyOf: [
                          { $ref: '#/components/schemas/PlaceClaimItem' },
                          { type: 'null' },
                        ],
                      },
                    },
                  },
                },
              }),
            },
            '400': errorResponse('Invalid place UUID.'),
            '401': errorResponse(
              'Invalid, malformed, or expired authentication credentials.'
            ),
            '403': errorResponse('Cross-site cookie authentication rejected.'),
            '404': errorResponse('Place not found.'),
            '409': errorResponse('Place is not linked to a canonical item.'),
            '503': errorResponse(
              'Transient PostgREST/gateway upstream outage (HTTP 0/204/429/502/503/504; `code: "QUERY_FAILED"`).'
            ),
          },
        },
        post: {
          operationId: 'createPlaceClaim',
          summary: 'Submit an owner verification claim for a place',
          description:
            'Creates a pending ownership claim in `rate.business_claims` using `domain_email`, `dns_txt`, or `manual_docs`. When `verification_method` is `domain_email`, the business email domain must match the place website host (stripping leading `www.`). For `dns_txt`, returns a one-time `dns_txt_record` value (`rate-verify=<token>`) while persisting only its SHA-256 hash.',
          tags: ['Community Reviews'],
          parameters: [
            {
              name: 'id',
              in: 'path',
              required: true,
              description: 'Place master product UUID.',
              schema: { type: 'string', format: 'uuid' },
            },
          ],
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['verification_method', 'business_email'],
                  properties: {
                    verification_method: {
                      type: 'string',
                      enum: ['domain_email', 'dns_txt', 'manual_docs'],
                    },
                    business_email: {
                      type: 'string',
                      format: 'email',
                    },
                    evidence_note: {
                      type: 'string',
                      maxLength: 500,
                    },
                  },
                },
              },
            },
          },
          responses: {
            '201': {
              description:
                'Pending ownership claim created (with one-time `dns_txt_record` for `dns_txt`).',
              content: jsonBody({
                type: 'object',
                required: ['ok', 'data'],
                properties: {
                  ok: { type: 'boolean', example: true },
                  data: {
                    type: 'object',
                    required: ['claim'],
                    properties: {
                      claim: {
                        $ref: '#/components/schemas/PlaceClaimItem',
                      },
                      dns_txt_record: { type: ['string', 'null'] },
                    },
                  },
                },
              }),
            },
            '400': errorResponse(
              'Invalid payload, invalid email, missing place website, or email domain mismatch.'
            ),
            '401': errorResponse('Authentication required.'),
            '403': errorResponse('Origin not allowed or cross-site request.'),
            '404': errorResponse('Place not found.'),
            '409': errorResponse(
              'Place already has a verified owner or caller already has a pending claim.'
            ),
            '413': errorResponse('Request body too large.'),
            '429': rateLimitedResponse(
              'Claim submission rate limit exceeded (10 requests per 10 minutes per user).',
              600,
              10
            ),
            '503': errorResponse(
              'Business claims schema unavailable (`code: "schema_unavailable"`) or transient PostgREST/gateway upstream outage (HTTP 0/204/429/502/503/504; `code: "QUERY_FAILED"`).'
            ),
          },
        },
        patch: {
          operationId: 'verifyPlaceClaimDnsTxt',
          summary: 'Verify caller pending DNS TXT ownership claim',
          description:
            'Checks live DNS TXT records on the place website host (and `_rate-verify.<host>`) for a `rate-verify=<token>` value whose SHA-256 hash matches the caller pending `dns_txt` claim. Promotes the claim to `verified` atomically when matched.',
          tags: ['Community Reviews'],
          parameters: [
            {
              name: 'id',
              in: 'path',
              required: true,
              description: 'Place master product UUID.',
              schema: { type: 'string', format: 'uuid' },
            },
          ],
          responses: {
            '200': {
              description:
                'DNS TXT record verified and claim promoted to verified.',
              content: jsonBody({
                type: 'object',
                required: ['ok', 'data'],
                properties: {
                  ok: { type: 'boolean', example: true },
                  data: {
                    type: 'object',
                    required: ['claim'],
                    properties: {
                      claim: {
                        $ref: '#/components/schemas/PlaceClaimItem',
                      },
                    },
                  },
                },
              }),
            },
            '400': errorResponse('Invalid place UUID.'),
            '401': errorResponse('Authentication required.'),
            '403': errorResponse('Origin not allowed or cross-site request.'),
            '404': errorResponse(
              'Place not found or no pending DNS TXT claim found for caller.'
            ),
            '409': errorResponse(
              'DNS TXT record not found yet, place already verified, or concurrent state conflict.'
            ),
            '429': rateLimitedResponse(
              'DNS verification rate limit exceeded (15 attempts per 10 minutes per user).',
              600,
              15
            ),
            '503': errorResponse(
              'Business claims schema unavailable (`code: "schema_unavailable"`) or transient PostgREST/gateway upstream outage (HTTP 0/204/429/502/503/504; `code: "QUERY_FAILED"`).'
            ),
          },
        },
      },
      '/api/v1/rate/businesses': {
        get: {
          operationId: 'listPublicBusinesses',
          summary: 'Search verified businesses in the public directory',
          description:
            'Searches verified business profiles anchored by primary website domain, business name, primary type, or hybrid business role. Returns non-PII public fields and approved listing counts.',
          tags: ['Catalog'],
          parameters: [
            {
              name: 'q',
              in: 'query',
              required: false,
              description:
                'Search query matched against normalized primary_domain, business name, or slug.',
              schema: { type: 'string', maxLength: 100 },
            },
            {
              name: 'type',
              in: 'query',
              required: false,
              description: 'Filter by primary business type.',
              schema: {
                type: 'string',
                enum: [
                  'manufacturer',
                  'brand',
                  'seller',
                  'distributor',
                  'service_provider',
                  'place_operator',
                  'developer_contractor',
                  'other',
                ],
              },
            },
            {
              name: 'role',
              in: 'query',
              required: false,
              style: 'form',
              explode: true,
              description:
                'Filter by multi-role business capability. May be repeated (e.g. role=manufacturer&role=brand) or comma-separated to match businesses holding at least one requested role.',
              schema: {
                type: 'array',
                maxItems: 32,
                items: {
                  type: 'string',
                  enum: [
                    'manufacturer',
                    'brand',
                    'seller',
                    'distributor',
                    'service_provider',
                    'place_operator',
                    'developer_contractor',
                    'other',
                  ],
                },
              },
            },
            {
              name: 'roles',
              in: 'query',
              required: false,
              style: 'form',
              explode: false,
              description:
                'Comma-separated business roles (e.g. roles=manufacturer,brand). May also be repeated; matches verified businesses holding at least one requested role.',
              schema: {
                type: 'array',
                maxItems: 32,
                items: {
                  type: 'string',
                  enum: [
                    'manufacturer',
                    'brand',
                    'seller',
                    'distributor',
                    'service_provider',
                    'place_operator',
                    'developer_contractor',
                    'other',
                  ],
                },
              },
            },
            {
              name: 'limit',
              in: 'query',
              required: false,
              description:
                'Maximum verified businesses to return (1-50, default 24).',
              schema: { type: 'integer', minimum: 1, maximum: 50, default: 24 },
            },
            {
              name: 'offset',
              in: 'query',
              required: false,
              description: 'Pagination offset (default 0).',
              schema: { type: 'integer', minimum: 0, default: 0 },
            },
          ],
          responses: {
            '200': {
              description: 'Verified businesses matching the query.',
              headers: {
                'Cache-Control': publicCacheControlHeader(
                  'public, s-maxage=120, stale-while-revalidate=300',
                  {
                    degradedReason:
                      'the read client is unavailable, primary business queries fail, or approved listing count aggregation degrades',
                  }
                ),
                ...BUSINESS_PUBLIC_200_RUNTIME_HEADERS,
              },
              content: jsonBody({
                type: 'object',
                required: ['ok', 'data'],
                properties: {
                  ok: { type: 'boolean', example: true },
                  data: {
                    type: 'object',
                    required: ['businesses', 'total', 'limit', 'offset'],
                    properties: {
                      businesses: {
                        type: 'array',
                        items: {
                          $ref: '#/components/schemas/PublicBusinessProfile',
                        },
                      },
                      total: { type: 'integer', minimum: 0 },
                      limit: { type: 'integer', minimum: 1 },
                      offset: { type: 'integer', minimum: 0 },
                      degraded: {
                        type: 'boolean',
                        description:
                          'Present and true when the read client is unavailable, primary business queries fail, or approved listing count aggregation degrades. Omitted on healthy responses.',
                      },
                    },
                  },
                },
              }),
            },
            '400': publicNoStoreErrorResponse(
              'Invalid query parameters, type, or role filter (`code: "INVALID_QUERY" | "INVALID_TYPE" | "INVALID_ROLE"`).'
            ),
            '500': publicNoStoreErrorResponse(
              'Internal server error while listing verified businesses (`code: "INTERNAL_ERROR"`).'
            ),
          },
        },
      },
      '/api/v1/rate/businesses/{slug}': {
        get: {
          operationId: 'getPublicBusinessProfile',
          summary:
            'Get a verified public business profile by slug or primary domain',
          description:
            'Resolves a verified business profile by canonical slug or normalized website primary_domain, along with its approved related items and listings.',
          tags: ['Catalog'],
          parameters: [
            {
              name: 'slug',
              in: 'path',
              required: true,
              description:
                'Business canonical slug (e.g. cellphones-com-vn) or normalized website domain (e.g. cellphones.com.vn).',
              schema: { type: 'string', maxLength: 255 },
            },
          ],
          responses: {
            '200': {
              description:
                'Verified business profile and approved related listings.',
              headers: {
                'Cache-Control': publicCacheControlHeader(
                  'public, s-maxage=120, stale-while-revalidate=300',
                  {
                    degradedReason:
                      'auxiliary approved listings or listing enrichment reads degrade',
                  }
                ),
                ...BUSINESS_PUBLIC_200_RUNTIME_HEADERS,
              },
              content: jsonBody({
                type: 'object',
                required: ['ok', 'data'],
                properties: {
                  ok: { type: 'boolean', example: true },
                  data: {
                    type: 'object',
                    required: ['business', 'listings'],
                    properties: {
                      business: {
                        $ref: '#/components/schemas/PublicBusinessProfile',
                      },
                      listings: {
                        type: 'array',
                        items: {
                          $ref: '#/components/schemas/PublicBusinessListing',
                        },
                      },
                    },
                  },
                },
              }),
            },
            '400': publicNoStoreErrorResponse(
              'Invalid business slug or domain (`code: "INVALID_SLUG"`).'
            ),
            '404': publicNoStoreErrorResponse(
              'Verified business not found (`code: "BUSINESS_NOT_FOUND"`).'
            ),
            '500': publicNoStoreErrorResponse(
              'Internal server error while loading business profile (`code: "INTERNAL_ERROR"`).'
            ),
            '503': publicNoStoreErrorResponse(
              'Business directory is temporarily unavailable (`code: "SERVICE_UNAVAILABLE"`).'
            ),
          },
        },
      },
      '/api/v1/rate/business': {
        get: {
          operationId: 'getOwnerBusinessWorkspace',
          summary:
            'Get authenticated business owner workspaces and legacy claims',
          description:
            'Returns all businesses where the authenticated user is an active member, listing counts by status, legacy business claims, and recent customer reviews on verified listings.',
          tags: ['Platform Telemetry'],
          security: [{ SupabaseAuth: [] }],
          responses: {
            '200': {
              description: 'Authenticated owner business workspace payload.',
              content: jsonBody({
                type: 'object',
                required: ['ok', 'data'],
                properties: {
                  ok: { type: 'boolean', example: true },
                  data: {
                    type: 'object',
                    required: ['businesses', 'legacy_claims', 'reviews'],
                    properties: {
                      businesses: {
                        type: 'array',
                        items: {
                          $ref: '#/components/schemas/OwnerBusinessSummary',
                        },
                      },
                      legacy_claims: {
                        type: 'array',
                        items: {
                          $ref: '#/components/schemas/OwnerLegacyClaim',
                        },
                      },
                      reviews: {
                        type: 'array',
                        items: {
                          $ref: '#/components/schemas/OwnerBusinessReviewItem',
                        },
                      },
                      reviews_degraded: {
                        type: 'boolean',
                        description:
                          'Present and true when one or more inbox review chunks failed after retry or verified items exceeded the inbox cap, indicating that returned reviews may be incomplete.',
                      },
                    },
                  },
                },
              }),
            },
            '401': errorResponse('Authentication required.'),
            '503': errorResponse(
              'Business profiles schema unavailable, workspace membership/listing cap exceeded, or transient PostgREST/gateway upstream outage (HTTP 0/204/429/502/503/504).'
            ),
          },
        },
        post: {
          operationId: 'createOwnerBusiness',
          summary: 'Create a new multi-role business profile',
          description:
            'Creates a pending business profile anchored on a normalized website primary_domain and atomically adds the caller as an active owner member.',
          tags: ['Platform Telemetry'],
          security: [{ SupabaseAuth: [] }],
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['name', 'primary_type', 'website_url'],
                  properties: {
                    name: { type: 'string', maxLength: 160 },
                    legal_name: { type: ['string', 'null'], maxLength: 200 },
                    primary_type: {
                      type: 'string',
                      enum: [
                        'manufacturer',
                        'brand',
                        'seller',
                        'distributor',
                        'service_provider',
                        'place_operator',
                        'developer_contractor',
                        'other',
                      ],
                    },
                    business_roles: {
                      type: 'array',
                      items: { type: 'string' },
                    },
                    website_url: { type: 'string', maxLength: 500 },
                    country_code: { type: 'string', maxLength: 2 },
                    contact_email: { type: ['string', 'null'], maxLength: 320 },
                    contact_phone: { type: ['string', 'null'], maxLength: 40 },
                    tax_id: { type: ['string', 'null'], maxLength: 64 },
                    description: { type: ['string', 'null'], maxLength: 2000 },
                    logo_url: {
                      type: ['string', 'null'],
                      maxLength: 500,
                      description:
                        'Optional HTTPS logo image URL (max 500 characters).',
                    },
                  },
                },
              },
            },
          },
          responses: {
            '201': {
              description: 'Created pending business profile.',
              content: jsonBody({
                type: 'object',
                required: ['ok', 'data'],
                properties: {
                  ok: { type: 'boolean', example: true },
                  data: {
                    type: 'object',
                    required: ['business'],
                    properties: {
                      business: {
                        $ref: '#/components/schemas/OwnerBusinessSummary',
                      },
                    },
                  },
                },
              }),
            },
            '400': errorResponse('Invalid business profile input.'),
            '401': errorResponse('Authentication required.'),
            '403': errorResponse(
              'Cross-origin browser request from an untrusted Origin (`code: "ORIGIN_NOT_ALLOWED"`).'
            ),
            '409': errorResponse(
              'Verified business already exists for this domain.'
            ),
            '413': errorResponse(
              'Request body exceeds 16,384 bytes (`code: "PAYLOAD_TOO_LARGE"`).'
            ),
            '429': rateLimitedResponse(
              'Business mutation rate limit exceeded (15 requests per 10 minutes per user across POST and PATCH).',
              600,
              15
            ),
            '503': errorResponse(
              'Business profiles schema unavailable or transient PostgREST/gateway upstream outage (HTTP 0/204/429/502/503/504).'
            ),
          },
        },
        patch: {
          operationId: 'updateOwnerBusiness',
          summary: 'Update an existing business profile',
          description:
            'Updates safe profile fields for a business where the caller is an active owner or admin. Cannot self-promote verification status or domain verification timestamps.',
          tags: ['Platform Telemetry'],
          security: [{ SupabaseAuth: [] }],
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['business_id'],
                  properties: {
                    business_id: { type: 'string', format: 'uuid' },
                    name: { type: 'string', maxLength: 160 },
                    legal_name: { type: ['string', 'null'], maxLength: 200 },
                    primary_type: { type: 'string' },
                    business_roles: {
                      type: 'array',
                      items: { type: 'string' },
                    },
                    website_url: { type: 'string', maxLength: 500 },
                    country_code: { type: 'string', maxLength: 2 },
                    contact_email: { type: ['string', 'null'], maxLength: 320 },
                    contact_phone: { type: ['string', 'null'], maxLength: 40 },
                    tax_id: { type: ['string', 'null'], maxLength: 64 },
                    description: { type: ['string', 'null'], maxLength: 2000 },
                    logo_url: {
                      type: ['string', 'null'],
                      maxLength: 500,
                      description:
                        'Optional HTTPS logo image URL (max 500 characters; pass null or empty string to clear).',
                    },
                  },
                },
              },
            },
          },
          responses: {
            '200': {
              description: 'Updated business profile.',
              content: jsonBody({
                type: 'object',
                required: ['ok', 'data'],
                properties: {
                  ok: { type: 'boolean', example: true },
                  data: {
                    type: 'object',
                    required: ['business'],
                    properties: {
                      business: {
                        $ref: '#/components/schemas/OwnerBusinessSummary',
                      },
                    },
                  },
                },
              }),
            },
            '400': errorResponse('Invalid update payload.'),
            '401': errorResponse('Authentication required.'),
            '403': errorResponse(
              'Owner or admin role required (`code: "BUSINESS_FORBIDDEN"`), or cross-origin browser request from an untrusted Origin (`code: "ORIGIN_NOT_ALLOWED"`).'
            ),
            '404': errorResponse('Business not found.'),
            '409': errorResponse(
              'Domain already verified by another business.'
            ),
            '413': errorResponse(
              'Request body exceeds 16,384 bytes (`code: "PAYLOAD_TOO_LARGE"`).'
            ),
            '429': rateLimitedResponse(
              'Business mutation rate limit exceeded (15 requests per 10 minutes per user across POST and PATCH).',
              600,
              15
            ),
            '503': errorResponse(
              'Business profiles schema unavailable or transient PostgREST/gateway upstream outage (HTTP 0/204/429/502/503/504).'
            ),
          },
        },
      },
      '/api/v1/rate/business/listings': {
        get: {
          operationId: 'listOwnerBusinessListings',
          summary:
            'List all listings for a business owned or managed by caller',
          description:
            'Returns business listings enriched with linked catalog item stats and public URLs for an active member of business_id.',
          tags: ['Platform Telemetry'],
          security: [{ SupabaseAuth: [] }],
          parameters: [
            {
              name: 'business_id',
              in: 'query',
              required: true,
              description: 'UUID of the target business.',
              schema: { type: 'string', format: 'uuid' },
            },
            {
              name: 'status',
              in: 'query',
              required: false,
              description: 'Optional listing status filter.',
              schema: {
                type: 'string',
                enum: [
                  'draft',
                  'pending_review',
                  'approved',
                  'rejected',
                  'archived',
                ],
              },
            },
          ],
          responses: {
            '200': {
              description: 'List of business listings.',
              content: jsonBody({
                type: 'object',
                required: ['ok', 'data'],
                properties: {
                  ok: { type: 'boolean', example: true },
                  data: {
                    type: 'object',
                    required: ['listings'],
                    properties: {
                      listings: {
                        type: 'array',
                        items: {
                          $ref: '#/components/schemas/OwnerBusinessListing',
                        },
                      },
                    },
                  },
                },
              }),
            },
            '400': errorResponse('Invalid business_id or status filter.'),
            '401': errorResponse('Authentication required.'),
            '403': errorResponse('Active business membership required.'),
            '503': errorResponse('Business listings schema unavailable.'),
          },
        },
        post: {
          operationId: 'createOwnerBusinessListing',
          summary:
            'Create a new business listing or link an existing catalog item',
          description:
            'Creates a draft/pending_review listing submission or links an existing catalog item by item_id or item_slug. Auto-approves only when the business is verified and the caller already holds a verified business_claim for that exact item.',
          tags: ['Platform Telemetry'],
          security: [{ SupabaseAuth: [] }],
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['business_id', 'relationship_role'],
                  properties: {
                    business_id: { type: 'string', format: 'uuid' },
                    item_id: { type: 'string', format: 'uuid' },
                    item_slug: { type: 'string', maxLength: 160 },
                    listing_kind: {
                      type: 'string',
                      enum: [
                        'product',
                        'service',
                        'place',
                        'organization',
                        'digital',
                      ],
                    },
                    relationship_role: {
                      type: 'string',
                      enum: [
                        'owner',
                        'manufacturer',
                        'brand_owner',
                        'authorized_seller',
                        'seller',
                        'distributor',
                        'operator',
                        'service_provider',
                        'developer',
                        'contractor',
                      ],
                    },
                    title: { type: 'string', maxLength: 200 },
                    category_slug: { type: ['string', 'null'], maxLength: 100 },
                    summary: { type: ['string', 'null'], maxLength: 2000 },
                    website_url: { type: ['string', 'null'], maxLength: 500 },
                    address: { type: ['string', 'null'], maxLength: 500 },
                    province: { type: ['string', 'null'], maxLength: 80 },
                    price_vnd: { type: ['integer', 'null'], minimum: 0 },
                    submit_for_review: { type: 'boolean' },
                  },
                },
              },
            },
          },
          responses: {
            '201': {
              description: 'Created or linked business listing.',
              content: jsonBody({
                type: 'object',
                required: ['ok', 'data'],
                properties: {
                  ok: { type: 'boolean', example: true },
                  data: {
                    type: 'object',
                    required: ['listing'],
                    properties: {
                      listing: {
                        $ref: '#/components/schemas/OwnerBusinessListing',
                      },
                    },
                  },
                },
              }),
            },
            '400': errorResponse('Invalid listing input.'),
            '401': errorResponse('Authentication required.'),
            '403': errorResponse('Owner, admin, or manager role required.'),
            '404': errorResponse('Target catalog item not found.'),
            '409': errorResponse(
              'Duplicate business listing or exclusive relationship role conflict.'
            ),
            '429': rateLimitedResponse(
              'Listing mutation rate limit exceeded (30 requests per 10 minutes per user across POST and PATCH).',
              600,
              30,
              {
                'Cache-Control': PRIVATE_NO_STORE_CACHE_CONTROL_HEADER,
                Vary: ORIGIN_VARY_HEADER,
                'X-Content-Type-Options': X_CONTENT_TYPE_OPTIONS_HEADER,
                'Access-Control-Expose-Headers': {
                  description:
                    'Exposes retry and rate-limit response headers to browser clients. `X-Rate-Data-Freshness` is NOT included.',
                  schema: {
                    type: 'string',
                    example:
                      'RateLimit-Limit, RateLimit-Remaining, RateLimit-Reset, RateLimit-Policy, Retry-After',
                  },
                },
              }
            ),
            '503': errorResponse('Business listings schema unavailable.'),
          },
        },
        patch: {
          operationId: 'updateOwnerBusinessListing',
          summary:
            'Update a draft/rejected listing, submit for review, or archive',
          description:
            'Allows active owners, admins, or managers to edit draft/rejected listings, submit drafts for review, or archive listings.',
          tags: ['Platform Telemetry'],
          security: [{ SupabaseAuth: [] }],
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['listing_id'],
                  properties: {
                    listing_id: { type: 'string', format: 'uuid' },
                    action: {
                      type: 'string',
                      enum: ['update', 'submit', 'archive'],
                    },
                    listing_kind: { type: 'string' },
                    relationship_role: { type: 'string' },
                    title: { type: 'string', maxLength: 200 },
                    category_slug: { type: ['string', 'null'], maxLength: 100 },
                    summary: { type: ['string', 'null'], maxLength: 2000 },
                    website_url: { type: ['string', 'null'], maxLength: 500 },
                    address: { type: ['string', 'null'], maxLength: 500 },
                    province: { type: ['string', 'null'], maxLength: 80 },
                    price_vnd: { type: ['integer', 'null'], minimum: 0 },
                  },
                },
              },
            },
          },
          responses: {
            '200': {
              description: 'Updated business listing.',
              content: jsonBody({
                type: 'object',
                required: ['ok', 'data'],
                properties: {
                  ok: { type: 'boolean', example: true },
                  data: {
                    type: 'object',
                    required: ['listing'],
                    properties: {
                      listing: {
                        $ref: '#/components/schemas/OwnerBusinessListing',
                      },
                    },
                  },
                },
              }),
            },
            '400': errorResponse('Invalid listing update.'),
            '401': errorResponse('Authentication required.'),
            '403': errorResponse('Owner, admin, or manager role required.'),
            '404': errorResponse('Listing not found.'),
            '409': errorResponse('Invalid listing state transition.'),
            '429': rateLimitedResponse(
              'Listing mutation rate limit exceeded (30 requests per 10 minutes per user across POST and PATCH).',
              600,
              30,
              {
                'Cache-Control': PRIVATE_NO_STORE_CACHE_CONTROL_HEADER,
                Vary: ORIGIN_VARY_HEADER,
                'X-Content-Type-Options': X_CONTENT_TYPE_OPTIONS_HEADER,
                'Access-Control-Expose-Headers': {
                  description:
                    'Exposes retry and rate-limit response headers to browser clients. `X-Rate-Data-Freshness` is NOT included.',
                  schema: {
                    type: 'string',
                    example:
                      'RateLimit-Limit, RateLimit-Remaining, RateLimit-Reset, RateLimit-Policy, Retry-After',
                  },
                },
              }
            ),
            '503': errorResponse('Business listings schema unavailable.'),
          },
        },
      },
      '/api/v1/rate/business/reviews/{reviewId}/reply': {
        post: {
          operationId: 'replyToBusinessReview',
          summary:
            'Post or update an official verified business reply to a review',
          description:
            'Allows active members of a verified business with an approved listing (or verified business claim) matching the target review item/product/merchant to write seller_reply and seller_reply_at.',
          tags: ['Reviews'],
          security: [{ SupabaseAuth: [] }],
          parameters: [
            {
              name: 'reviewId',
              in: 'path',
              required: true,
              description: 'UUID of the target review.',
              schema: { type: 'string', format: 'uuid' },
            },
          ],
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['seller_reply'],
                  properties: {
                    business_id: { type: 'string', format: 'uuid' },
                    seller_reply: { type: 'string', maxLength: 5000 },
                  },
                },
              },
            },
          },
          responses: {
            '200': {
              description: 'Updated review with official business reply.',
              content: jsonBody({
                type: 'object',
                required: ['ok', 'data'],
                properties: {
                  ok: { type: 'boolean', example: true },
                  data: {
                    type: 'object',
                    required: ['review'],
                    properties: {
                      review: {
                        type: 'object',
                        properties: {
                          id: { type: 'string', format: 'uuid' },
                          seller_reply: { type: 'string' },
                          seller_reply_at: {
                            type: 'string',
                            format: 'date-time',
                          },
                        },
                        additionalProperties: true,
                      },
                    },
                  },
                },
              }),
            },
            '400': errorResponse('Invalid reviewId or seller_reply.'),
            '401': errorResponse('Authentication required.'),
            '403': errorResponse(
              'Verified business with approved listing or verified claim required.'
            ),
            '404': errorResponse('Review not found.'),
            '429': rateLimitedResponse(
              'Review reply rate limit exceeded (30 requests per 10 minutes per user).',
              600,
              30,
              {
                'Cache-Control': PRIVATE_NO_STORE_CACHE_CONTROL_HEADER,
                Vary: ORIGIN_VARY_HEADER,
                'X-Content-Type-Options': X_CONTENT_TYPE_OPTIONS_HEADER,
                'Access-Control-Expose-Headers': {
                  description:
                    'Exposes retry and rate-limit response headers to browser clients. `X-Rate-Data-Freshness` is NOT included.',
                  schema: {
                    type: 'string',
                    example:
                      'RateLimit-Limit, RateLimit-Remaining, RateLimit-Reset, RateLimit-Policy, Retry-After',
                  },
                },
              }
            ),
            '503': errorResponse('Reviews schema unavailable.'),
          },
        },
      },
      '/api/v1/rate/admin/businesses': {
        get: {
          operationId: 'listAdminBusinessesAndListings',
          summary: 'List businesses or business listings for admin moderation',
          description:
            'Protected by timing-safe moderation secret (`RATE_MODERATION_ADMIN_SECRET` or `RATE_REVALIDATE_SECRET`). Lists pending/verified/suspended/revoked businesses or business listings.',
          tags: ['Platform Telemetry'],
          parameters: [
            {
              name: 'entity',
              in: 'query',
              required: false,
              description: 'Entity queue to list: businesses or listings.',
              schema: {
                type: 'string',
                enum: ['businesses', 'listings'],
                default: 'businesses',
              },
            },
            {
              name: 'status',
              in: 'query',
              required: false,
              description: 'Optional status filter for the selected entity.',
              schema: { type: 'string' },
            },
            {
              name: 'limit',
              in: 'query',
              required: false,
              description: 'Maximum rows to return (1-100, default 50).',
              schema: {
                type: 'integer',
                minimum: 1,
                maximum: 100,
                default: 50,
              },
            },
          ],
          responses: {
            '200': {
              description:
                'Moderation queue for businesses or business listings.',
              content: jsonBody({
                type: 'object',
                required: ['ok', 'data'],
                properties: {
                  ok: { type: 'boolean', example: true },
                  data: {
                    description:
                      'Returns `{ businesses }` when `entity=businesses` (default) or `{ listings }` when `entity=listings`.',
                    oneOf: [
                      {
                        title: 'AdminBusinessesQueue',
                        type: 'object',
                        required: ['businesses'],
                        additionalProperties: false,
                        properties: {
                          businesses: {
                            type: 'array',
                            items: {
                              $ref: '#/components/schemas/AdminBusinessRow',
                            },
                          },
                        },
                      },
                      {
                        title: 'AdminBusinessListingsQueue',
                        type: 'object',
                        required: ['listings'],
                        additionalProperties: false,
                        properties: {
                          listings: {
                            type: 'array',
                            items: {
                              $ref: '#/components/schemas/AdminBusinessListingRow',
                            },
                          },
                        },
                      },
                    ],
                  },
                },
              }),
            },
            '400': errorResponse('Invalid entity or status filter.'),
            '401': errorResponse('Unauthorized moderation token.'),
            '503': errorResponse(
              'Moderation secret not configured (`code: "MODERATION_NOT_CONFIGURED"`), or transient PostgREST/gateway upstream outage (HTTP 0/204/429/502/503/504; `code: "ADMIN_BUSINESSES_QUERY_FAILED"` or `"ADMIN_LISTINGS_QUERY_FAILED"`).'
            ),
          },
        },
        patch: {
          operationId: 'moderateAdminBusinessOrListing',
          summary:
            'Verify/suspend/revoke a business or approve/reject/archive a listing',
          description:
            'Protected by timing-safe moderation secret (`RATE_MODERATION_ADMIN_SECRET` or `RATE_REVALIDATE_SECRET`). Moderates businesses or business listings and returns 409 on unique verified domain or exclusive role conflicts.',
          tags: ['Platform Telemetry'],
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['entity', 'status'],
                  properties: {
                    entity: { type: 'string', enum: ['business', 'listing'] },
                    business_id: { type: 'string', format: 'uuid' },
                    listing_id: { type: 'string', format: 'uuid' },
                    status: { type: 'string' },
                    verify_domain: { type: 'boolean' },
                    moderation_note: {
                      type: ['string', 'null'],
                      maxLength: 1000,
                    },
                    item_id: { type: ['string', 'null'], format: 'uuid' },
                    reviewed_by: { type: 'string', maxLength: 120 },
                  },
                },
              },
            },
          },
          responses: {
            '200': {
              description: 'Moderated business or listing record.',
              content: jsonBody({
                type: 'object',
                required: ['ok', 'data'],
                properties: {
                  ok: { type: 'boolean', example: true },
                  data: {
                    description:
                      'Returns `{ business }` when `entity="business"` or `{ listing }` when `entity="listing"`.',
                    oneOf: [
                      {
                        title: 'AdminModeratedBusiness',
                        type: 'object',
                        required: ['business'],
                        additionalProperties: false,
                        properties: {
                          business: {
                            $ref: '#/components/schemas/AdminBusinessRow',
                          },
                        },
                      },
                      {
                        title: 'AdminModeratedBusinessListing',
                        type: 'object',
                        required: ['listing'],
                        additionalProperties: false,
                        properties: {
                          listing: {
                            $ref: '#/components/schemas/AdminBusinessListingRow',
                          },
                        },
                      },
                    ],
                  },
                },
              }),
            },
            '400': errorResponse('Invalid entity, id, or status.'),
            '401': errorResponse('Unauthorized moderation token.'),
            '404': errorResponse('Business or listing not found.'),
            '409': errorResponse(
              'Duplicate verified domain or exclusive listing role conflict.'
            ),
            '503': errorResponse('Moderation secret or schema unavailable.'),
          },
        },
      },
      '/api/v1/rate/admin/place-claims': {
        get: {
          operationId: 'listAdminPlaceClaims',
          summary: 'List place ownership claims for admin review',
          description:
            'Protected by timing-safe moderation secret (`RATE_MODERATION_ADMIN_SECRET` or `RATE_REVALIDATE_SECRET`). Lists business claims with optional status filter, omitting `verification_token_hash`.',
          tags: ['Platform Telemetry'],
          parameters: [
            {
              name: 'status',
              in: 'query',
              required: false,
              description: 'Filter claims by status.',
              schema: {
                type: 'string',
                enum: ['pending', 'verified', 'rejected', 'revoked'],
              },
            },
            {
              name: 'limit',
              in: 'query',
              required: false,
              description: 'Maximum rows to return (1-100, default 50).',
              schema: { type: 'integer', minimum: 1, maximum: 100 },
            },
          ],
          responses: {
            '200': {
              description: 'List of place ownership claims.',
              content: jsonBody({
                type: 'object',
                required: ['ok', 'data'],
                properties: {
                  ok: { type: 'boolean', example: true },
                  data: {
                    type: 'object',
                    required: ['claims'],
                    properties: {
                      claims: {
                        type: 'array',
                        items: {
                          $ref: '#/components/schemas/PlaceClaimItem',
                        },
                      },
                    },
                  },
                },
              }),
            },
            '400': errorResponse('Invalid status filter.'),
            '401': errorResponse('Unauthorized moderation token.'),
            '503': errorResponse(
              'Moderation secret not configured (`code: "MODERATION_NOT_CONFIGURED"`) or transient PostgREST/gateway upstream outage (HTTP 0/204/429/502/503/504; `code: "QUERY_FAILED"`).'
            ),
          },
        },
        patch: {
          operationId: 'reviewAdminPlaceClaim',
          summary: 'Verify, reject, or revoke a place ownership claim',
          description:
            'Protected by timing-safe moderation secret (`RATE_MODERATION_ADMIN_SECRET` or `RATE_REVALIDATE_SECRET`). Transitions a claim to `verified`, `rejected`, or `revoked` and returns 409 if another verified owner already exists for the item.',
          tags: ['Platform Telemetry'],
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['claim_id', 'status'],
                  properties: {
                    claim_id: { type: 'string', format: 'uuid' },
                    status: {
                      type: 'string',
                      enum: ['verified', 'rejected', 'revoked'],
                    },
                    reviewed_by: { type: 'string', maxLength: 120 },
                    note: { type: 'string', maxLength: 500 },
                  },
                },
              },
            },
          },
          responses: {
            '200': {
              description: 'Updated place ownership claim.',
              content: jsonBody({
                type: 'object',
                required: ['ok', 'data'],
                properties: {
                  ok: { type: 'boolean', example: true },
                  data: {
                    type: 'object',
                    required: ['claim'],
                    properties: {
                      claim: {
                        $ref: '#/components/schemas/PlaceClaimItem',
                      },
                    },
                  },
                },
              }),
            },
            '400': errorResponse('Invalid claim_id or status.'),
            '401': errorResponse('Unauthorized moderation token.'),
            '404': errorResponse('Claim not found.'),
            '409': errorResponse(
              'Another verified owner claim already exists for this place.'
            ),
            '503': errorResponse(
              'Moderation secret not configured (`code: "MODERATION_NOT_CONFIGURED"`), business claims schema unavailable (`code: "schema_unavailable"`), or transient PostgREST/gateway upstream outage (HTTP 0/204/429/502/503/504; `code: "QUERY_FAILED"`).'
            ),
          },
        },
      },
      '/api/v1/rate/admin/place-photos': {
        get: {
          operationId: 'listAdminPlacePhotosQueue',
          summary: 'List pending and reported place photos for moderation',
          description:
            'Protected by timing-safe moderation secret (`RATE_MODERATION_ADMIN_SECRET` or `RATE_REVALIDATE_SECRET`). Lists pending or reported place photos.',
          tags: ['Platform Telemetry'],
          responses: {
            '200': {
              description: 'Moderation queue entries.',
              content: jsonBody({
                type: 'object',
                required: ['ok', 'data'],
                properties: {
                  ok: { type: 'boolean', example: true },
                  data: {
                    type: 'object',
                    required: ['photos'],
                    properties: {
                      photos: {
                        type: 'array',
                        items: {
                          $ref: '#/components/schemas/PlacePhotoItem',
                        },
                      },
                    },
                  },
                },
              }),
            },
            '401': errorResponse('Unauthorized moderation token.'),
            '503': errorResponse('Moderation secret not configured.'),
          },
        },
        patch: {
          operationId: 'moderateAdminPlacePhoto',
          summary: 'Approve, reject, or delete a place photo in moderation',
          description:
            'Protected by timing-safe moderation secret (`RATE_MODERATION_ADMIN_SECRET` or `RATE_REVALIDATE_SECRET`). Approves, rejects with reason, or deletes a photo and its storage objects.',
          tags: ['Platform Telemetry'],
          responses: {
            '200': {
              description: 'Moderation action applied.',
              content: jsonBody({
                type: 'object',
                required: ['ok', 'data'],
                properties: {
                  ok: { type: 'boolean', example: true },
                  data: {
                    description:
                      'Returns `{ photo }` for `approve`/`reject` or `{ deleted: true, id }` for `delete`.',
                    oneOf: [
                      {
                        title: 'AdminModeratedPlacePhoto',
                        type: 'object',
                        required: ['photo'],
                        additionalProperties: false,
                        properties: {
                          photo: {
                            anyOf: [
                              { $ref: '#/components/schemas/PlacePhotoItem' },
                              { type: 'null' },
                            ],
                          },
                        },
                      },
                      {
                        title: 'AdminDeletedPlacePhoto',
                        type: 'object',
                        required: ['deleted', 'id'],
                        additionalProperties: false,
                        properties: {
                          deleted: { type: 'boolean', example: true },
                          id: { type: 'string', format: 'uuid' },
                        },
                      },
                    ],
                  },
                },
              }),
            },
            '400': errorResponse('Invalid photo_id or action.'),
            '401': errorResponse('Unauthorized moderation token.'),
            '404': errorResponse('Photo not found.'),
            '503': errorResponse('Moderation secret or schema unavailable.'),
          },
        },
      },
      '/api/v1/rate/admin/reviews': {
        get: {
          operationId: 'listAdminCommunityReviewsQueue',
          summary: 'List community reviews for moderation',
          description:
            'Protected by timing-safe moderation secret (`RATE_MODERATION_ADMIN_SECRET` or `RATE_REVALIDATE_SECRET`). Lists community reviews with `review_flags` metadata filtered by status (`pending`, `approved`, `rejected`, `all`).',
          tags: ['Platform Telemetry'],
          responses: {
            '200': {
              description: 'Community review moderation queue entries.',
              content: jsonBody({
                type: 'object',
                required: ['ok', 'data'],
                properties: {
                  ok: { type: 'boolean', example: true },
                  data: {
                    type: 'object',
                    required: ['reviews'],
                    properties: {
                      reviews: {
                        type: 'array',
                        items: {
                          $ref: '#/components/schemas/AdminCommunityReviewItem',
                        },
                      },
                    },
                  },
                },
              }),
            },
            '401': errorResponse('Unauthorized moderation token.'),
            '503': errorResponse(
              'Moderation secret not configured (`code: "MODERATION_NOT_CONFIGURED"`), moderation client/schema unavailable (`code: "MODERATION_UNAVAILABLE"` or `"SCHEMA_UNAVAILABLE"`), or transient PostgREST/gateway upstream outage (HTTP 0/204/429/5xx; `code: "QUERY_FAILED"`).'
            ),
          },
        },
        patch: {
          operationId: 'moderateAdminCommunityReview',
          summary: 'Approve or reject a community review in moderation',
          description:
            'Protected by timing-safe moderation secret (`RATE_MODERATION_ADMIN_SECRET` or `RATE_REVALIDATE_SECRET`). Atomically commits a community review verdict via `rate.commit_community_review_verdict` guarded by `(generation, inputHash)`.',
          tags: ['Platform Telemetry'],
          responses: {
            '200': {
              description: 'Moderation verdict committed.',
              content: jsonBody({
                type: 'object',
                required: ['ok', 'data'],
                properties: {
                  ok: { type: 'boolean', example: true },
                  data: {
                    type: 'object',
                    required: ['review'],
                    properties: {
                      review: {
                        $ref: '#/components/schemas/AdminCommunityReviewModerationResult',
                      },
                    },
                  },
                },
              }),
            },
            '400': errorResponse(
              'Invalid reviewId, action, generation, or inputHash.'
            ),
            '401': errorResponse('Unauthorized moderation token.'),
            '409': errorResponse(
              'Stale generation or inputHash; review was edited or already moderated.'
            ),
            '503': errorResponse(
              'Moderation secret not configured (`code: "MODERATION_NOT_CONFIGURED"`), review moderation RPC/schema unavailable (`code: "schema_unavailable"`), or transient PostgREST/gateway upstream outage (HTTP 0/204/429/5xx; `code: "UPDATE_FAILED"`).'
            ),
          },
        },
      },
      '/api/v1/rate/revalidate': {
        post: {
          operationId: 'revalidateRateDataCache',
          summary:
            'On-demand Next.js Data Cache & ISR tag/path revalidation webhook',
          description:
            'Surgically invalidates deterministic Next.js Data Cache tags (`rate:products`, `rate:product:<slug>`, `rate:merchants`, `rate:deals`, etc.) or route paths after crawler queue workers or database triggers update master products, offers, or reviews. Requires `Authorization: Bearer <RATE_REVALIDATE_SECRET>` or `X-Rate-Revalidate-Token`.',
          tags: ['Platform Telemetry'],
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: {
                    tags: {
                      type: 'array',
                      items: { type: 'string' },
                      example: ['rate:products', 'rate:deals'],
                    },
                    slugs: {
                      type: 'array',
                      items: { type: 'string' },
                      example: ['apple-iphone-16-pro-max'],
                    },
                    categories: {
                      type: 'array',
                      items: { type: 'string' },
                      example: ['smartphones'],
                    },
                    merchants: {
                      type: 'array',
                      items: { type: 'string' },
                      example: ['shopee-88201679'],
                    },
                    paths: {
                      type: 'array',
                      items: { type: 'string' },
                      example: ['/smartphones/apple-iphone-16-pro-max'],
                    },
                  },
                },
              },
            },
          },
          responses: {
            '200': {
              description:
                'Successfully invalidated requested cache tags and paths.',
              content: jsonBody({
                type: 'object',
                required: ['ok', 'data'],
                properties: {
                  ok: { type: 'boolean', example: true },
                  data: {
                    type: 'object',
                    required: ['revalidated'],
                    properties: {
                      revalidated: { type: 'boolean', example: true },
                      tags: { type: 'array', items: { type: 'string' } },
                      paths: { type: 'array', items: { type: 'string' } },
                      revalidatedAt: { type: 'string', format: 'date-time' },
                    },
                  },
                },
              }),
            },
            '400': errorResponse(
              'Malformed JSON or empty revalidation target lists.'
            ),
            '401': errorResponse(
              'Missing or invalid `RATE_REVALIDATE_SECRET` token.'
            ),
            '503': errorResponse(
              'Revalidation is not configured on this deployment (`RATE_REVALIDATE_SECRET` unset).'
            ),
          },
        },
      },
      '/api/v1/rate/assistant/sessions': {
        post: {
          operationId: 'createAssistantSession',
          summary: 'Create a DOS Claw shopping assistant session',
          description:
            'Creates an isolated DOS Claw OpenClaw session bound to the caller identity (signed-in DOS.Me user `uid:<userId>` or HMAC-signed guest cookie `rate_ai_anon` -> `anon:<id>`). Returns a cryptographically signed `sessionToken` and sets `HttpOnly; SameSite=Lax; Secure` session cookies with `Cache-Control: private, no-store`. Same-origin requests only.',
          tags: ['Platform Telemetry'],
          requestBody: {
            required: false,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  additionalProperties: false,
                  properties: {
                    locale: {
                      type: 'string',
                      enum: ['vi', 'en'],
                      example: 'vi',
                    },
                    pageContext: {
                      $ref: '#/components/schemas/AssistantPageContext',
                    },
                  },
                },
              },
            },
          },
          responses: {
            '201': {
              description:
                'Session created and bound to the caller with HMAC ownership token.',
              headers: { ...ASSISTANT_PRIVATE_RESPONSE_HEADERS },
              content: jsonBody({
                type: 'object',
                required: ['ok', 'data'],
                properties: {
                  ok: { type: 'boolean', example: true },
                  data: {
                    type: 'object',
                    required: ['sessionId', 'sessionToken', 'tier', 'quota'],
                    properties: {
                      sessionId: {
                        type: 'string',
                        example: 'ses_01JExampleSessionId1234',
                      },
                      sessionToken: { type: 'string' },
                      tier: { type: 'string', enum: ['guest', 'user'] },
                      quota: {
                        type: 'object',
                        required: ['limitPerDay', 'loginUnlocksDailyLimit'],
                        properties: {
                          limitPerDay: { type: 'integer', example: 10 },
                          loginUnlocksDailyLimit: {
                            type: 'integer',
                            example: 50,
                          },
                        },
                      },
                    },
                  },
                },
              }),
            },
            '400': assistantErrorResponse(
              'Malformed JSON or invalid session options.'
            ),
            '403': assistantErrorResponse('Cross-origin request rejected.'),
            '404': assistantErrorResponse(
              'Assistant session not found (`code: "SESSION_NOT_FOUND"`).'
            ),
            '413': assistantErrorResponse('Request body exceeds 16 KB limit.'),
            '429': assistantRateLimitedResponse(
              'Best-effort per-instance session creation burst rate limit exceeded (`RATE_LIMITED`: 30/min per caller+IP, 60/min per guest IP) or upstream rate limit (`UPSTREAM_RATE_LIMITED`, omits `RateLimit-*` and `RateLimit-Policy` headers and uses upstream `Retry-After` capped at 120s, default 15s). Always returns `Cache-Control: private, no-store`, `Vary: Origin, Cookie, Authorization`, and `X-Content-Type-Options: nosniff`. Local 429s emit `RateLimit-Policy` (`30;w=60` per caller+IP or `60;w=60` per guest IP).',
              30,
              {
                rateLimitLimitDescription:
                  'Maximum session creation requests permitted in the active 60s window (30 per caller+IP, or 60 per guest IP; omitted on `UPSTREAM_RATE_LIMITED`).',
                policyExample: '30;w=60',
                rateLimitPolicyDescription:
                  'Structured RFC RateLimit-Policy header for the active 60s control bucket (`30;w=60` per caller+IP, or `60;w=60` per guest IP; omitted on `UPSTREAM_RATE_LIMITED`).',
              }
            ),
            '500': assistantErrorResponse(
              'Unexpected internal error while creating an assistant session (`code: "INTERNAL_ERROR"`).'
            ),
            '502': assistantErrorResponse(
              'Sanitized upstream assistant error.'
            ),
            '503': assistantErrorResponse(
              'DOS Claw assistant is unavailable or waking up (`AGENT_STARTING`).',
              {
                retryAfterDescription:
                  'Optional seconds to wait before retrying. Emitted on `AGENT_STARTING` 503 responses (parsed from upstream `Retry-After`, capped at 60s, default 2s); omitted on other 503 responses.',
                retryAfterExample: 2,
              }
            ),
            '504': assistantErrorResponse(
              'Upstream assistant request timed out.'
            ),
          },
        },
        get: {
          operationId: 'listAssistantSessionEvents',
          summary: 'List recent events for an owned assistant session',
          description:
            'Returns sanitized conversation events for a caller-owned DOS Claw session. Requires cryptographic session ownership verification via `X-Rate-Assistant-Session-Token` header or `rate_ai_sid` cookie bound to the caller identity. Always responds with `Cache-Control: private, no-store`.',
          tags: ['Platform Telemetry'],
          parameters: [
            {
              name: 'sessionId',
              in: 'query',
              required: true,
              description:
                'Session identifier matching `^ses_[A-Za-z0-9._-]{8,256}$`.',
              schema: { type: 'string' },
            },
            {
              name: 'limit',
              in: 'query',
              required: false,
              description: 'Maximum events to return (1-100, default 50).',
              schema: { type: 'integer', minimum: 1, maximum: 100 },
            },
            {
              name: 'after',
              in: 'query',
              required: false,
              description: 'Optional opaque pagination cursor.',
              schema: { type: 'string' },
            },
            {
              name: 'X-Rate-Assistant-Session-Token',
              in: 'header',
              required: false,
              description:
                'Optional 64-hex HMAC session ownership token (alternative to the `rate_ai_sid` HttpOnly cookie).',
              schema: { type: 'string' },
            },
          ],
          responses: {
            '200': {
              description: 'Sanitized session event history.',
              headers: { ...ASSISTANT_PRIVATE_RESPONSE_HEADERS },
              content: jsonBody({
                type: 'object',
                required: ['ok', 'data'],
                properties: {
                  ok: { type: 'boolean', example: true },
                  data: {
                    type: 'object',
                    required: ['sessionId', 'tier', 'events'],
                    properties: {
                      sessionId: { type: 'string' },
                      tier: { type: 'string', enum: ['guest', 'user'] },
                      events: {
                        type: 'array',
                        items: {
                          $ref: '#/components/schemas/AssistantSessionEvent',
                        },
                      },
                      truncated: { type: 'boolean' },
                    },
                  },
                },
              }),
            },
            '400': assistantErrorResponse(
              'Invalid sessionId or pagination parameter.'
            ),
            '403': assistantErrorResponse(
              'Cross-origin request or session ownership mismatch.'
            ),
            '404': assistantErrorResponse('Assistant session not found.'),
            '429': assistantRateLimitedResponse(
              'Best-effort per-instance session event burst rate limit exceeded (`RATE_LIMITED`: 30/min per caller+IP) or upstream rate limit (`UPSTREAM_RATE_LIMITED`, omits `RateLimit-*` and `RateLimit-Policy` headers and uses upstream `Retry-After` capped at 120s, default 15s). Always returns `Cache-Control: private, no-store`, `Vary: Origin, Cookie, Authorization`, and `X-Content-Type-Options: nosniff`. Local 429s emit `RateLimit-Policy: 30;w=60`.',
              30,
              {
                rateLimitLimitDescription:
                  'Maximum session event requests permitted in the active 60s window (30 per caller+IP; omitted on `UPSTREAM_RATE_LIMITED`).',
                policyExample: '30;w=60',
                rateLimitPolicyDescription:
                  'Structured RFC RateLimit-Policy header for the active 60s control bucket (`30;w=60` per caller+IP; omitted on `UPSTREAM_RATE_LIMITED`).',
              }
            ),
            '500': assistantErrorResponse(
              'Unexpected internal error while listing assistant session events (`code: "INTERNAL_ERROR"`).'
            ),
            '502': assistantErrorResponse(
              'Sanitized upstream assistant error.'
            ),
            '503': assistantErrorResponse(
              'DOS Claw assistant is unavailable or waking up (`AGENT_STARTING`).',
              {
                retryAfterDescription:
                  'Optional seconds to wait before retrying. Emitted on `AGENT_STARTING` 503 responses (parsed from upstream `Retry-After`, capped at 60s, default 2s); omitted on other 503 responses.',
                retryAfterExample: 2,
              }
            ),
            '504': assistantErrorResponse(
              'Upstream assistant request timed out.'
            ),
          },
        },
      },
      '/api/v1/rate/assistant/messages': {
        post: {
          operationId: 'sendAssistantMessage',
          summary: 'Send a message to DOS Claw assistant and stream SSE reply',
          description:
            'Validates message and optional untrusted `pageContext` (wrapped in `[PAGE_CONTEXT_JSON]...[/PAGE_CONTEXT_JSON]`), enforces caller session ownership, evaluates best-effort per-instance per-minute burst limits first (guest 5/min per IP; signed-in DOS.Me user 15/min), and enforces durable cross-instance daily quotas via PostgreSQL `consume_api_rate_limit` in actor-before-global order (guest 10/day per session and 50/day per network, plus a partitioned shared guest daily sub-cap configured via `RATE_ASSISTANT_GUEST_GLOBAL_DAILY_LIMIT`, default 60% of global limit so member capacity stays reserved; signed-in DOS.Me user 50/day bypassing the guest sub-cap; plus a site-wide global daily safety cap configured via `RATE_ASSISTANT_GLOBAL_DAILY_LIMIT`, default 2000/day, failing closed with `503 QUOTA_STORE_UNAVAILABLE` in production when the durable quota store is unavailable while allowing preview/development fallback when no Supabase admin client is configured). Forwards accepted requests with `Idempotency-Key` and 1x retry on `503 agent_starting`, and pipes `text/event-stream` with `Cache-Control: private, no-store` and client `AbortSignal` cancellation.',
          tags: ['Platform Telemetry'],
          parameters: [
            {
              name: 'Idempotency-Key',
              in: 'header',
              required: false,
              description:
                'Optional client-provided idempotency key (8-128 chars) forwarded to DOS Claw.',
              schema: { type: 'string' },
            },
            {
              name: 'X-Rate-Assistant-Session-Token',
              in: 'header',
              required: false,
              description:
                'Optional 64-hex HMAC session ownership token (alternative to `sessionToken` body field or `rate_ai_sid` HttpOnly cookie).',
              schema: { type: 'string' },
            },
          ],
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  additionalProperties: false,
                  required: ['sessionId', 'message'],
                  properties: {
                    sessionId: {
                      type: 'string',
                      minLength: 12,
                      maxLength: 264,
                    },
                    sessionToken: {
                      type: 'string',
                      minLength: 16,
                      maxLength: 256,
                    },
                    message: {
                      type: 'string',
                      minLength: 1,
                      maxLength: 4000,
                    },
                    idempotencyKey: {
                      type: 'string',
                      minLength: 8,
                      maxLength: 128,
                    },
                    pageContext: {
                      $ref: '#/components/schemas/AssistantPageContext',
                    },
                  },
                },
              },
            },
          },
          responses: {
            '200': {
              description:
                'Server-Sent Events (`text/event-stream`) stream from DOS Claw or sanitized JSON fallback.',
              headers: {
                ...ASSISTANT_PRIVATE_RESPONSE_HEADERS,
                'RateLimit-Limit': {
                  description:
                    'Active daily message limit for the caller tier (10/day for guests, 50/day for signed-in DOS.Me users). `RateLimit-Policy` is not emitted on 200 responses.',
                  schema: { type: 'integer', example: 10 },
                },
                'RateLimit-Remaining': {
                  description:
                    'Remaining messages in the active daily quota window (bounded by the stricter applicable network or global daily bucket where enforced).',
                  schema: { type: 'integer', example: 9 },
                },
                'RateLimit-Reset': {
                  description:
                    'Seconds until the active daily quota window resets (up to 86400s).',
                  schema: { type: 'integer', example: 86400 },
                },
              },
              content: {
                'text/event-stream': {
                  schema: { type: 'string' },
                },
                ...jsonBody({
                  type: 'object',
                  required: ['ok', 'data'],
                  properties: {
                    ok: { type: 'boolean', example: true },
                    text: { type: 'string' },
                    data: {
                      description:
                        'Sanitized upstream JSON reply payload (object, array, or primitive).',
                    },
                  },
                }),
              },
            },
            '400': assistantErrorResponse(
              'Invalid JSON, empty message, or invalid pageContext.'
            ),
            '403': assistantErrorResponse(
              'Cross-origin request or session ownership mismatch.'
            ),
            '404': assistantErrorResponse('Assistant session not found.'),
            '413': assistantErrorResponse('Request body exceeds 16 KB limit.'),
            '429': assistantRateLimitedResponse(
              'Durable daily quota (per-session, per-network, or per-user) or per-instance burst limit exceeded (`RATE_LIMITED`, structured `{ ok: false, error: { code, tier, limitPerDay, loginUnlocksDailyLimit, retryAfterSeconds } }`), shared guest daily sub-cap reached while member capacity remains (`GUEST_GLOBAL_QUOTA_EXCEEDED`, structured `{ ok: false, error: { code, tier: "guest", quotaScope: "guest_global_daily", limitPerDay, loginUnlocksDailyLimit: 50, retryAfterSeconds } }`), site-wide global cap reached (`GLOBAL_QUOTA_EXCEEDED`, structured `{ ok: false, error: { code, tier, quotaScope: "global_daily", limitPerDay, retryAfterSeconds } }`), or upstream rate limit (`UPSTREAM_RATE_LIMITED`, omits `RateLimit-*` and `RateLimit-Policy` headers and uses upstream `Retry-After` capped at 120s, default 15s). Always returns `Cache-Control: private, no-store`, `Vary: Origin, Cookie, Authorization`, and `X-Content-Type-Options: nosniff`. Local 429s emit `RateLimit-Policy` (`w=60` for minute burst buckets, `w=86400` for daily quota buckets).',
              10,
              {
                rateLimitLimitDescription:
                  'Active quota limit: 5/min guest burst, 15/min signed-in burst, 10/day guest session, 50/day guest network or signed-in daily, or caller `limitPerDay` on `GUEST_GLOBAL_QUOTA_EXCEEDED` / `GLOBAL_QUOTA_EXCEEDED` (omitted on `UPSTREAM_RATE_LIMITED`).',
                rateLimitResetDescription:
                  'Seconds until the triggered burst or daily quota window resets (1-60s for burst limits, up to 86400s for daily limits; omitted on `UPSTREAM_RATE_LIMITED`).',
                policyExample: '10;w=86400',
                rateLimitPolicyDescription:
                  'Structured RFC RateLimit-Policy header for the triggered local bucket (`5;w=60` guest burst, `15;w=60` signed-in burst, `10;w=86400` guest session, `50;w=86400` guest network or signed-in daily, or `<limitPerDay>;w=86400` on `GUEST_GLOBAL_QUOTA_EXCEEDED` / `GLOBAL_QUOTA_EXCEEDED`; omitted on `UPSTREAM_RATE_LIMITED`).',
              }
            ),
            '500': assistantErrorResponse(
              'Unexpected internal error while handling the assistant message (`code: "INTERNAL_ERROR"`).'
            ),
            '502': assistantErrorResponse(
              'Sanitized upstream assistant error.'
            ),
            '503': assistantErrorResponse(
              'Assistant unavailable, durable quota verification unavailable (`QUOTA_STORE_UNAVAILABLE`), or waking up (`AGENT_STARTING`).',
              {
                retryAfterDescription:
                  'Optional seconds to wait before retrying. Emitted on `AGENT_STARTING` 503 responses (parsed from upstream `Retry-After`, capped at 60s, default 2s) and on `QUOTA_STORE_UNAVAILABLE` 503 responses (5s); omitted on other 503 responses.',
                retryAfterExample: 2,
              }
            ),
            '504': assistantErrorResponse(
              'Upstream assistant request timed out.'
            ),
          },
        },
      },
      '/api/v1/rate/assistant/interrupt': {
        post: {
          operationId: 'interruptAssistantRun',
          summary: 'Interrupt an active DOS Claw assistant run',
          description:
            'Interrupts an in-flight response for a caller-owned assistant session after strict origin and HMAC session ownership verification. Always responds with `Cache-Control: private, no-store`.',
          tags: ['Platform Telemetry'],
          parameters: [
            {
              name: 'X-Rate-Assistant-Session-Token',
              in: 'header',
              required: false,
              description:
                'Optional 64-hex HMAC session ownership token (alternative to `sessionToken` body field or `rate_ai_sid` HttpOnly cookie).',
              schema: { type: 'string' },
            },
          ],
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  additionalProperties: false,
                  required: ['sessionId', 'runId'],
                  properties: {
                    sessionId: {
                      type: 'string',
                      minLength: 12,
                      maxLength: 264,
                    },
                    runId: {
                      type: 'string',
                      minLength: 1,
                      maxLength: 128,
                    },
                    sessionToken: {
                      type: 'string',
                      minLength: 16,
                      maxLength: 256,
                    },
                  },
                },
              },
            },
          },
          responses: {
            '200': {
              description: 'Active assistant run interrupted.',
              headers: { ...ASSISTANT_PRIVATE_RESPONSE_HEADERS },
              content: jsonBody({
                type: 'object',
                required: ['ok', 'data'],
                properties: {
                  ok: { type: 'boolean', example: true },
                  data: {
                    type: 'object',
                    required: ['sessionId', 'runId', 'interrupted'],
                    properties: {
                      sessionId: { type: 'string' },
                      runId: { type: 'string' },
                      interrupted: { type: 'boolean', example: true },
                    },
                  },
                },
              }),
            },
            '400': assistantErrorResponse(
              'Invalid JSON or malformed sessionId or runId.'
            ),
            '403': assistantErrorResponse(
              'Cross-origin request or session ownership mismatch.'
            ),
            '404': assistantErrorResponse('Assistant session not found.'),
            '413': assistantErrorResponse('Request body exceeds 16 KB limit.'),
            '429': assistantRateLimitedResponse(
              'Best-effort per-instance interrupt burst rate limit exceeded (`RATE_LIMITED`: 30/min per caller+IP) or upstream rate limit (`UPSTREAM_RATE_LIMITED`, omits `RateLimit-*` and `RateLimit-Policy` headers and uses upstream `Retry-After` capped at 120s, default 15s). Always returns `Cache-Control: private, no-store`, `Vary: Origin, Cookie, Authorization`, and `X-Content-Type-Options: nosniff`. Local 429s emit `RateLimit-Policy: 30;w=60`.',
              30,
              {
                rateLimitLimitDescription:
                  'Maximum interrupt requests permitted in the active 60s window (30 per caller+IP; omitted on `UPSTREAM_RATE_LIMITED`).',
                policyExample: '30;w=60',
                rateLimitPolicyDescription:
                  'Structured RFC RateLimit-Policy header for the active 60s control bucket (`30;w=60` per caller+IP; omitted on `UPSTREAM_RATE_LIMITED`).',
              }
            ),
            '500': assistantErrorResponse(
              'Unexpected internal error while interrupting the assistant run (`code: "INTERNAL_ERROR"`).'
            ),
            '502': assistantErrorResponse(
              'Sanitized upstream assistant error.'
            ),
            '503': assistantErrorResponse('DOS Claw assistant is unavailable.'),
            '504': assistantErrorResponse(
              'Upstream assistant request timed out.'
            ),
          },
        },
      },
      '/api/health': {
        get: {
          operationId: 'getHealthStatus',
          summary: 'Liveness & readiness health check probe',
          description:
            'Returns service metadata (`status`, `service: "rate-web"`, `version`, ISO-8601 `timestamp`, `commit`: the Git SHA the deployment was built from, or null outside Vercel) and `checks.database`, the result of a small read with the app\'s own database client (3 s timeout, reused for up to 15 s per instance), with `Cache-Control: no-store, max-age=0` for load balancers and uptime monitors.',
          tags: ['Platform Telemetry'],
          responses: {
            '200': {
              description:
                'Service is healthy: `status: "ok"`, `checks.database: "ok"`.',
              headers: {
                'Cache-Control': {
                  description:
                    'Disables browser and CDN caching (`no-store, max-age=0`) so responses are never served from a browser or CDN cache; the database check itself may be reused for up to 15 s per instance.',
                  schema: { type: 'string', example: 'no-store, max-age=0' },
                },
                'X-Content-Type-Options': X_CONTENT_TYPE_OPTIONS_HEADER,
              },
              content: jsonBody({
                type: 'object',
                required: [
                  'status',
                  'service',
                  'version',
                  'timestamp',
                  'checks',
                ],
                properties: {
                  status: { type: 'string', enum: ['ok'] },
                  service: { type: 'string', example: 'rate-web' },
                  version: { type: 'string' },
                  timestamp: { type: 'string', format: 'date-time' },
                  commit: { type: ['string', 'null'] },
                  checks: {
                    type: 'object',
                    required: ['database'],
                    properties: {
                      database: { type: 'string', enum: ['ok'] },
                    },
                  },
                },
              }),
            },
            '503': {
              description:
                'The database cannot be read: `status: "degraded"`, `checks.database: "error"`. The cause is logged server-side, not returned.',
              headers: {
                'Cache-Control': {
                  description:
                    'Disables browser and CDN caching (`no-store, max-age=0`) so responses are never served from a browser or CDN cache; the database check itself may be reused for up to 15 s per instance.',
                  schema: { type: 'string', example: 'no-store, max-age=0' },
                },
                'X-Content-Type-Options': X_CONTENT_TYPE_OPTIONS_HEADER,
              },
              content: jsonBody({
                type: 'object',
                required: [
                  'status',
                  'service',
                  'version',
                  'timestamp',
                  'checks',
                ],
                properties: {
                  status: { type: 'string', enum: ['degraded'] },
                  service: { type: 'string', example: 'rate-web' },
                  version: { type: 'string' },
                  timestamp: { type: 'string', format: 'date-time' },
                  commit: { type: ['string', 'null'] },
                  checks: {
                    type: 'object',
                    required: ['database'],
                    properties: {
                      database: { type: 'string', enum: ['error'] },
                    },
                  },
                },
              }),
            },
          },
        },
      },
    },
    components: {
      headers: { ...OPENAPI_COMPONENT_HEADERS },
      securitySchemes: {
        bearerAuth: {
          type: 'http',
          scheme: 'bearer',
          bearerFormat: 'JWT',
          description: 'Supabase Auth access token of the signed-in user.',
        },
      },
      schemas: {
        SupportedEcommercePlatform: {
          type: 'string',
          enum: supportedPlatforms,
          description:
            '22 supported Vietnamese e-commerce marketplaces and authorized electronics retailers.',
        },
        CanonicalRateCategorySlug: {
          type: 'string',
          enum: categorySlugs,
          description:
            '38 canonical product, service, place, and organization categories on Rate.',
        },
        CanonicalDirectorySlug: {
          type: 'string',
          enum: CANONICAL_DIRECTORY_SLUGS,
          description:
            '5 vertical directory slugs covering all 38 canonical Rate categories (`tech_electronics`, `services`, `retail`, `places`, `organizations`).',
        },
        PriceVerdictLevel: {
          type: 'string',
          // The values the answers carry (DOS/Rate#1377).
          enum: [...EXTENSION_PRICE_VERDICTS],
          description:
            'Evidence-based price verdict comparing observed listing price and claimed original price against the historical median and cross-retailer floor.',
        },
        ExtensionQuarantineIngestPayload: {
          type: 'object',
          required: ['url', 'title', 'price', 'userConsentOptIn'],
          properties: {
            platform: {
              $ref: '#/components/schemas/SupportedEcommercePlatform',
              description:
                'Optional; derived from `url` when omitted. When given it must match the URL.',
            },
            externalItemId: {
              type: 'string',
              minLength: 1,
              maxLength: 128,
              example: '29512841920',
              description: 'Optional; derived from `url` when omitted.',
            },
            externalShopId: {
              type: ['string', 'null'],
              maxLength: 120,
              example: '88201679',
            },
            url: {
              type: 'string',
              format: 'uri',
              maxLength: 1024,
              example: 'https://shopee.vn/product/88201679/29512841920',
            },
            title: {
              type: 'string',
              minLength: 3,
              maxLength: 320,
              example: 'Apple iPhone 16 Pro Max 256GB Chính Hãng VN/A',
            },
            selectedVariant: {
              type: ['string', 'null'],
              maxLength: 160,
              example: '256GB Titan Tự Nhiên',
            },
            price: {
              type: 'integer',
              minimum: 1,
              maximum: 500000000,
              example: 28990000,
            },
            originalPrice: {
              type: ['integer', 'null'],
              minimum: 1,
              maximum: 500000000,
              example: 34990000,
            },
            ratingStar: {
              type: ['number', 'null'],
              minimum: 0,
              maximum: 5,
              example: 4.9,
            },
            ratingCount: {
              type: ['integer', 'null'],
              minimum: 0,
              maximum: 10000000,
              example: 120,
            },
            userConsentOptIn: {
              type: 'boolean',
              description:
                'Must be explicitly true (user opt-in required before any crowd signal is queued for verification).',
              example: true,
            },
          },
        },
        ProductSaleState: {
          type: 'string',
          enum: [
            'on_sale',
            'sold_out',
            'discontinued',
            'coming_soon',
            'not_listed',
            'no_stock',
          ],
          description:
            'Whether the model can be bought in Vietnam now: `on_sale` (an in-stock price), `discontinued` / `coming_soon` (curated, or from the launch status when no store has stock), `sold_out` (stores list it, none in stock), `not_listed` (no store lists it), `no_stock` (no in-stock price, and the listings cannot tell `sold_out` from `not_listed`). List, compare and detail bodies count the store listings the same way, so a model with no price is `sold_out` or `not_listed` there; `no_stock` is left for a model that has an in-stock listing but no current price yet.',
        },
        ProductDealRadarSignal: {
          type: 'object',
          required: ['verdict', 'savingsPct', 'fakeMarkupPct', 'spreadPct'],
          description:
            'Product-level Deal Radar signal: the four export fields. Carried as `deal_radar` on list, compare, versus, leaderboard and watchlist items (and as `radar_signal` on leaderboard items and the versus products). The detail, lookup, inspect and extension lookup answers carry the fuller `ProductDealRadarSignalDetail` as `data.radarSignal`.',
          properties: {
            verdict: {
              type: 'string',
              enum: ['genuine_deal', 'fake_sale_trap', 'none'],
              example: 'genuine_deal',
            },
            savingsPct: {
              type: 'number',
              example: 8.5,
            },
            fakeMarkupPct: {
              type: 'number',
              example: 0,
            },
            spreadPct: {
              type: 'number',
              example: 12.4,
            },
          },
        },
        ProductDealRadarSignalDetail: {
          description:
            'The full Deal Radar signal: the four export fields plus the radar entries behind them, each null when the product is not on that list.',
          allOf: [
            RADAR_REF,
            {
              type: 'object',
              required: ['genuineDeal', 'fakeSaleTrap', 'priceSpread'],
              properties: {
                genuineDeal: {
                  anyOf: [
                    {
                      $ref: '#/components/schemas/CrossPlatformDealRadarItem',
                    },
                    { type: 'null' },
                  ],
                  description:
                    'The genuine-deal entry (cheapest store below the cross-retailer median). Its `verdict` is `genuine_all_time_low` (the multi-platform price floor) only from 3 offers up, else `best_market_deal`.',
                },
                fakeSaleTrap: {
                  anyOf: [
                    {
                      $ref: '#/components/schemas/CrossPlatformDealRadarItem',
                    },
                    { type: 'null' },
                  ],
                  description:
                    'The fake-sale-trap entry (inflated original price).',
                },
                priceSpread: {
                  anyOf: [
                    {
                      $ref: '#/components/schemas/CrossPlatformPriceSpreadItem',
                    },
                    { type: 'null' },
                  ],
                  description: 'The cross-store price spread entry.',
                },
              },
            },
          ],
        },
        AssistantPageContext: {
          type: 'object',
          additionalProperties: false,
          required: ['pageType'],
          description:
            'Untrusted client page context validated and framed inside `[PAGE_CONTEXT_JSON]...[/PAGE_CONTEXT_JSON]` before forwarding to DOS Claw.',
          properties: {
            pageType: {
              type: 'string',
              enum: [
                'home',
                'pdv',
                'product',
                'category',
                'leaderboard',
                'compare',
                'deals',
                'merchant',
                'business',
                'chain',
                'reviewer',
                'inspect',
                'other',
              ],
            },
            locale: { type: 'string', enum: ['vi', 'en'] },
            pathname: { type: 'string', maxLength: 240 },
            category: { type: 'string', maxLength: 80 },
            slug: { type: 'string', maxLength: 160 },
            title: { type: 'string', maxLength: 240 },
            variant: { type: 'string', maxLength: 120 },
            traySlugs: {
              type: 'array',
              items: { type: 'string', maxLength: 160 },
              maxItems: 8,
            },
            filters: {
              type: 'object',
              additionalProperties: {
                oneOf: [
                  { type: 'string', maxLength: 120 },
                  { type: 'number' },
                  { type: 'boolean' },
                ],
              },
            },
          },
        },
        ApiError: {
          type: 'object',
          required: ['ok', 'error'],
          additionalProperties: true,
          description:
            'Every 4xx body. Some answers add fields: `/versus` 404 adds `requested_pair`, `/extension/lookup` 400 adds `capabilities`, `/extension/ingest` 400 adds `details`.',
          properties: {
            ok: { type: 'boolean', const: false, example: false },
            error: {
              type: 'string',
              example: 'Product not found',
            },
            code: {
              type: 'string',
              description:
                'Machine-readable cause when there is one, e.g. `NOT_FOUND` on 404s and `RATE_LIMIT_EXCEEDED` on rate-limited 429 responses across public read/inspection/evidence/extension routes (such as `/products`, `/lookup`, `/inspect`, `/origin-lookup`, `/origin-evidence/{uid}`, `/og`, `/markdown`, `/combo-cart`, `/buy-or-wait`, `/ai-digest`, `/extension/*`, `/places/{id}/google-photos`), watchlist/email/onboarding/request/telemetry/rewards routes (such as `/watchlist/unsubscribe`, `/watchlist/intent-*`, `/email/*`, `/onboarding/welcome`, `/requests`, `/requests/my-watches`, `/requests/{id}/watch`, `/telemetry/item-view`, `/rewards/summary`), and community/business/place mutation routes (such as `/reviews`, `/reviews/{id}`, `/api/reviews/{id}/vote`, `/products/{slug}/social-link`, `/merchants/{id}/bait-report`, `/reviewers/{slug}/claim`, `/places/{id}/photos`, `/places/{id}/photos/{photoId}/report`, `/places/{id}/claim`, `/business`, `/business/listings`, `/business/reviews/{reviewId}/reply`). (`POST /watchlist` emits `RATE_LIMITED`; `/assistant/*` emits `RATE_LIMITED`, `UPSTREAM_RATE_LIMITED`, or a quota-specific code such as `GUEST_GLOBAL_QUOTA_EXCEEDED` or `GLOBAL_QUOTA_EXCEEDED`.)',
              example: 'NOT_FOUND',
            },
          },
        },
        MerchantOffer: {
          type: 'object',
          additionalProperties: true,
          description:
            'A marketplace listing of the product (`rate.products`) with its seller.',
          properties: {
            id: { type: 'string' },
            platform: { type: 'string' },
            title: { type: 'string' },
            price_current: { type: 'number' },
            price_original: { type: ['number', 'null'] },
            currency: PRICE_CURRENCY_SCHEMA,
            availability: { type: ['string', 'null'] },
            implausiblyLow: {
              type: 'boolean',
              description:
                'Present (`true`) when the listing price is far below every other in-stock store.',
            },
            isNonNew: {
              type: 'boolean',
              description:
                'Present (`true`) when the listing indicates an already-activated or non-new unit (DOS/Rate#4818).',
            },
            url: { type: 'string' },
            merchant: {
              type: ['object', 'null'],
              additionalProperties: true,
              properties: {
                id: { type: 'string' },
                name: { type: 'string' },
                is_official: { type: 'boolean' },
                risk_score: {
                  type: ['number', 'null'],
                  minimum: 0,
                  maximum: 100,
                  description:
                    'Combined seller risk; null for a seller with no DOSafe score and no stored review score (DOS/Rate#1484).',
                },
                dosafe_risk_score: {
                  type: ['number', 'null'],
                  minimum: 0,
                  maximum: 100,
                  description:
                    'DOSafe scam risk strictly backed by verified DOSafe threat_intel provenance; null when no DOSafe threat record exists (never derived from Rate pricing heuristics, DOS/Rate#4817).',
                },
                pricing_risk_score: {
                  type: ['integer', 'null'],
                  minimum: 0,
                  maximum: 100,
                  description:
                    'Rate pricing-anomaly risk score (0-100) from fake-sale and bait-price heuristics, kept strictly separate from DOSafe scam risk (DOS/Rate#4817).',
                },
                pricing_risk: {
                  anyOf: [
                    { $ref: '#/components/schemas/MerchantPricingRisk' },
                    { type: 'null' },
                  ],
                },
                review_risk_score: {
                  type: ['integer', 'null'],
                  minimum: 0,
                  maximum: 100,
                  description:
                    'Risk measured on the seller reviews only; null for a seller with no analysed review, as the merchant endpoints answer (DOS/Rate#1376).',
                },
              },
            },
          },
        },
        MerchantSummary: {
          type: 'object',
          additionalProperties: true,
          description:
            'A merchant trust profile, as `/merchants`, `/merchants/directory`, `/merchants/{id}` and the lookup `merchantProfile` carry it.',
          properties: {
            id: { type: 'string', format: 'uuid' },
            platform: { type: 'string' },
            platform_shop_id: { type: 'string' },
            name: { type: 'string' },
            slug: { type: ['string', 'null'] },
            url: { type: ['string', 'null'] },
            is_official: { type: 'boolean' },
            rating_star: { type: ['number', 'null'] },
            follower_count: { type: 'integer' },
            location: { type: ['string', 'null'] },
            dosafe_risk_score: {
              type: ['number', 'null'],
              minimum: 0,
              maximum: 100,
              description:
                'DOSafe scam risk strictly backed by verified DOSafe threat_intel provenance; null when no DOSafe threat record exists (never derived from Rate pricing heuristics, DOS/Rate#1465, #4817).',
            },
            pricing_risk_score: {
              type: ['integer', 'null'],
              minimum: 0,
              maximum: 100,
              description:
                'Rate pricing-anomaly risk score (0-100) from fake-sale and bait-price heuristics, kept strictly separate from DOSafe scam risk (DOS/Rate#4817).',
            },
            pricing_risk: {
              anyOf: [
                { $ref: '#/components/schemas/MerchantPricingRisk' },
                { type: 'null' },
              ],
            },
            review_risk_score: {
              type: ['integer', 'null'],
              minimum: 0,
              maximum: 100,
              description:
                'Risk measured on the store reviews only; null for a store with no analysed review.',
            },
            risk_score: {
              type: ['number', 'null'],
              minimum: 0,
              maximum: 100,
              description:
                'Combined risk from the known signals (DOSafe score, analysed reviews); may carry decimals. Null when neither is known (DOS/Rate#1484).',
            },
            trust_score: {
              type: ['number', 'null'],
              minimum: 0,
              maximum: 100,
              description:
                '100 minus `risk_score`. Null for a store with neither a DOSafe score nor analysed reviews; such stores sort last by trust and count in no risk tier (DOS/Rate#1484).',
            },
            product_count: { type: 'integer' },
            min_price: { type: ['number', 'null'] },
            max_price: { type: ['number', 'null'] },
            review_risk_breakdown: {
              anyOf: [
                { $ref: '#/components/schemas/MerchantRiskBreakdown' },
                { type: 'null' },
              ],
            },
            updated_at: { type: ['string', 'null'], format: 'date-time' },
          },
        },
        MerchantPricingRisk: {
          type: 'object',
          additionalProperties: false,
          description:
            'Rate pricing-anomaly risk detail (fake-sale ratio, bait pricing, out-of-stock SEO bait patterns), separate from DOSafe scam risk (DOS/Rate#4817).',
          required: [
            'score',
            'reason_codes',
            'fake_sale_ratio_pct',
            'bait_price_ratio_pct',
            'seo_bait_oos_ratio_pct',
          ],
          properties: {
            score: {
              type: 'integer',
              minimum: 0,
              maximum: 100,
            },
            reason_codes: {
              type: 'array',
              items: {
                type: 'string',
                enum: [
                  'ELEVATED_FAKE_SALE_RATIO',
                  'HIGH_BAIT_PRICE_LISTING_RATIO',
                  'SEO_BAIT_OUT_OF_STOCK_PATTERN',
                  'LOW_STORE_RATING_PENALTY',
                ],
              },
            },
            fake_sale_ratio_pct: {
              type: ['number', 'null'],
              minimum: 0,
              maximum: 100,
            },
            bait_price_ratio_pct: {
              type: ['number', 'null'],
              minimum: 0,
              maximum: 100,
            },
            seo_bait_oos_ratio_pct: {
              type: ['number', 'null'],
              minimum: 0,
              maximum: 100,
            },
          },
        },
        WatchlistItem: {
          type: 'object',
          additionalProperties: true,
          properties: {
            master_product_id: { type: 'string', format: 'uuid' },
            slug: { type: 'string' },
            product_href: {
              type: 'string',
              description:
                'The product page in its own category (e.g. `/laptops/<slug>`), for a link that never takes a 308 hop.',
            },
            name: { type: 'string' },
            display_name: DISPLAY_NAME_SCHEMA,
            brand: { type: 'string' },
            current_min_price: { type: 'number' },
            current_max_price: { type: 'number' },
            merchant_count: { type: 'integer' },
            platform_count: { type: 'integer' },
            offer_platforms: { type: 'array', items: { type: 'string' } },
            best_offer: {
              anyOf: [
                { $ref: '#/components/schemas/WatchlistBestOffer' },
                { type: 'null' },
              ],
            },
            deal_radar: RADAR_REF,
            radar_signal: RADAR_DETAIL_REF,
            size_required: {
              type: 'boolean',
              description:
                'Present (true) when an Item slug with several sizes is watched at its default size.',
            },
          },
        },
        InspectionResult: {
          type: 'object',
          additionalProperties: true,
          description:
            'What `/lookup` answers under `data`, and the base of the `/inspect` answer.',
          properties: {
            query: { type: 'string' },
            matchedType: {
              type: 'string',
              enum: [
                'product_listing',
                'master_product',
                'merchant',
                'search_suggestions',
                'not_found',
              ],
            },
            parsedUrl: { $ref: '#/components/schemas/ParsedProductUrl' },
            masterProduct: {
              type: ['object', 'null'],
              additionalProperties: true,
              properties: {
                name: { type: 'string' },
                display_name: DISPLAY_NAME_SCHEMA,
              },
            },
            matchedOffer: {
              anyOf: [
                { $ref: '#/components/schemas/MerchantOffer' },
                { type: 'null' },
              ],
            },
            allOffers: {
              type: 'array',
              items: { $ref: '#/components/schemas/MerchantOffer' },
            },
            discountAnalysis: {
              anyOf: [
                { $ref: '#/components/schemas/OfferDiscountAnalysis' },
                { type: 'null' },
              ],
            },
            priceHistory: {
              anyOf: [
                {
                  $ref: '#/components/schemas/MasterProductPriceHistorySummary',
                },
                { type: 'null' },
              ],
            },
            reviewSummary: {
              anyOf: [
                { $ref: '#/components/schemas/ReviewAnalysisSummary' },
                { type: 'null' },
              ],
            },
            merchantProfile: { anyOf: [MERCHANT_REF, { type: 'null' }] },
            suggestions: {
              type: 'array',
              items: {
                type: 'object',
                additionalProperties: true,
                properties: {
                  name: { type: 'string' },
                  display_name: DISPLAY_NAME_SCHEMA,
                },
              },
            },
            radarSignal: { anyOf: [RADAR_DETAIL_REF, { type: 'null' }] },
          },
        },
        ReviewAnalysisSummary: {
          type: 'object',
          additionalProperties: true,
          properties: {
            total_analyzed: { type: 'integer' },
            authentic_pct: { type: 'number' },
            suspicious_pct: { type: 'number' },
            fake_pct: { type: 'number' },
            pros: { type: 'array', items: { type: 'string' } },
            cons: { type: 'array', items: { type: 'string' } },
            ai_summary: { type: ['string', 'null'] },
          },
        },
        ReviewItem: {
          type: 'object',
          additionalProperties: true,
          properties: {
            id: { type: 'string', format: 'uuid' },
            author_name: { type: 'string' },
            rating_star: { type: 'number' },
            comment: { type: 'string' },
            variation: { type: ['string', 'null'] },
            created_at: { type: 'string', format: 'date-time' },
            edited_at: {
              type: ['string', 'null'],
              format: 'date-time',
              description:
                'ISO 8601 timestamp of the latest community review edit, or null when unedited (may be omitted when null on mutation responses).',
            },
            seller_reply: {
              type: ['string', 'null'],
              maxLength: 5000,
              description:
                'Sanitized merchant reply text for marketplace reviews, or null when absent (may be omitted when null on mutation responses).',
            },
            seller_reply_at: {
              type: ['string', 'null'],
              format: 'date-time',
              description:
                'ISO 8601 timestamp of the merchant reply, or null when no seller reply is present (may be omitted when null on mutation responses).',
            },
            reviewer_type: { type: 'string', enum: ['user', 'expert'] },
            upvotes: { type: 'integer' },
            downvotes: { type: 'integer' },
            report_count: { type: 'integer' },
            include_in_rating: { type: 'boolean' },
            criteria_ratings: {
              type: 'object',
              additionalProperties: { type: 'number' },
            },
            verdict: {
              type: ['string', 'null'],
              enum: ['authentic', 'suspicious', 'fake', 'unanalyzed', null],
            },
            fake_probability: { type: ['number', 'null'] },
            flag_category: {
              type: 'string',
              enum: [
                'authentic',
                'low_value_coin_spam',
                'seeding_fake',
                'competitor_sabotage',
                'review_bombing',
              ],
            },
            reason: { type: ['string', 'null'] },
            images: {
              type: 'array',
              maxItems: 6,
              items: { type: 'string', format: 'uri' },
              description: 'Sanitized HTTPS review photo URLs (at most 6).',
            },
            value_tier: {
              type: ['string', 'null'],
              enum: ['basic', 'complete', 'excellent', null],
              description:
                'Public quality tier of the review; null when it is not scored yet or is gated. The 0-100 value score is private to the writer.',
            },
          },
        },
        MerchantRecentReviewItem: {
          type: 'object',
          additionalProperties: true,
          description:
            'Recent audited buyer review entry returned inside `data.recent_reviews[]` by GET /api/v1/rate/merchants/{id}.',
          required: [
            ...AUDITED_REVIEW_BASE_REQUIRED,
            'product_id',
            'product_title',
            'product_display_name',
            'master_slug',
            'master_category_slug',
            'value_tier',
          ],
          properties: {
            ...AUDITED_REVIEW_BASE_PROPERTIES,
            product_id: { type: 'string', format: 'uuid' },
            product_title: {
              type: 'string',
              description: 'Raw marketplace listing title.',
            },
            product_display_name: {
              type: 'string',
              description:
                'Localized product display title for the requested `?locale=` (`vi` or `en`, defaulting to `vi`), falling back to `product_title`.',
            },
            product_display_names: LOCALIZED_DISPLAY_NAMES_MAP_SCHEMA,
            master_slug: { type: ['string', 'null'] },
            master_category_slug: { type: ['string', 'null'] },
            value_tier: {
              type: ['string', 'null'],
              enum: ['basic', 'complete', 'excellent', null],
              description:
                'Public quality tier of the review; null when it is not scored yet or is gated.',
            },
          },
        },
        RecentReviewSampleItem: {
          type: 'object',
          additionalProperties: true,
          description:
            'Recent audited review sample entry returned inside `data.recentReviewsSample[]` by GET /api/v1/rate/stats.',
          required: [
            ...AUDITED_REVIEW_BASE_REQUIRED,
            'productTitle',
            'product_display_name',
            'masterSlug',
            'masterId',
            'masterRouteHref',
          ],
          properties: {
            ...AUDITED_REVIEW_BASE_PROPERTIES,
            productTitle: {
              type: 'string',
              description: 'Raw marketplace listing title.',
            },
            product_display_name: {
              type: 'string',
              description:
                'Localized product display title for the requested `?locale=` (`vi` or `en`, defaulting to `vi`), falling back to `productTitle`.',
            },
            productDisplayNames: LOCALIZED_DISPLAY_NAMES_MAP_SCHEMA,
            masterSlug: { type: ['string', 'null'] },
            masterId: { type: ['string', 'null'], format: 'uuid' },
            masterRouteHref: { type: ['string', 'null'] },
          },
        },
        PlatformStatsPayload: {
          type: 'object',
          additionalProperties: true,
          description:
            'Live platform telemetry, category product counts, and recent AI-audited review samples returned under `data` by GET /api/v1/rate/stats.',
          required: [
            'masterProductsCount',
            'listingsCount',
            'merchantsCount',
            'priceObservationsCount',
            'totalReviewsCount',
            'authenticReviewsCount',
            'filteredSeedingCount',
            'authenticRatioPct',
            'categoriesWithCounts',
            'recentReviewsSample',
          ],
          properties: {
            masterProductsCount: { type: 'integer', minimum: 0 },
            listingsCount: { type: 'integer', minimum: 0 },
            merchantsCount: { type: 'integer', minimum: 0 },
            priceObservationsCount: { type: 'integer', minimum: 0 },
            totalReviewsCount: { type: 'integer', minimum: 0 },
            authenticReviewsCount: { type: 'integer', minimum: 0 },
            filteredSeedingCount: { type: 'integer', minimum: 0 },
            authenticRatioPct: {
              type: 'number',
              minimum: 0,
              maximum: 100,
            },
            categoriesWithCounts: {
              type: 'array',
              items: {
                type: 'object',
                additionalProperties: true,
                required: [
                  'id',
                  'parent_id',
                  'name',
                  'slug',
                  'icon',
                  'display_order',
                  'productCount',
                  'routeHref',
                ],
                properties: {
                  id: { type: 'string', format: 'uuid' },
                  parent_id: { type: ['string', 'null'], format: 'uuid' },
                  name: { type: 'string' },
                  slug: { type: 'string' },
                  icon: { type: ['string', 'null'] },
                  display_order: { type: 'integer' },
                  productCount: { type: 'integer', minimum: 0 },
                  routeHref: { type: 'string' },
                },
              },
            },
            recentReviewsSample: {
              type: 'array',
              items: {
                $ref: '#/components/schemas/RecentReviewSampleItem',
              },
            },
          },
        },
        ExpertCitation: {
          type: 'object',
          properties: {
            id: { type: 'string', format: 'uuid' },
            source_slug: { type: 'string', example: 'rtings' },
            source_name: { type: 'string', example: 'RTINGS.com' },
            source_domain: { type: 'string', example: 'rtings.com' },
            source_kind: {
              type: 'string',
              enum: [
                'lab_benchmark',
                'editorial_publication',
                'public_telemetry',
              ],
            },
            is_automated_benchmark: {
              type: 'boolean',
              description:
                'True when this citation originates from a first-party Rate automated benchmark (`source_kind = "public_telemetry"` on `rate.vn`), in which case `source_url` links to `https://rate.vn/methodology#automated-benchmark`.',
            },
            source_url: { type: 'string', format: 'uri' },
            raw_score: { type: 'number', example: 8.2 },
            raw_scale_max: { type: 'number', example: 10 },
            normalized_score_5: { type: 'number', example: 4.1 },
            normalized_score_10: { type: 'number', example: 8.2 },
            tested_variant_note: { type: ['string', 'null'] },
            published_at: { type: 'string', format: 'date-time' },
          },
        },
        ComboCartSelectedAllocation: {
          type: 'object',
          additionalProperties: true,
          properties: {
            itemSlug: { type: 'string' },
            itemName: { type: 'string' },
            display_name: DISPLAY_NAME_SCHEMA,
            offerId: { type: 'string' },
            offerTitle: { type: 'string' },
            offerUrl: { type: 'string' },
            platform: { type: 'string' },
            storeKey: { type: 'string' },
            merchantId: { type: ['string', 'null'] },
            merchantName: { type: 'string' },
            isOfficial: { type: 'boolean' },
            riskScore: { type: ['number', 'null'] },
            trustScore: { type: ['number', 'null'] },
            priceVnd: { type: 'integer' },
          },
        },
        MerchantTrustBadge: {
          type: 'object',
          additionalProperties: true,
          required: [
            'verifiedSafe',
            'badgeCode',
            'reasons',
            'failedReasons',
            'signals',
          ],
          properties: {
            storeKey: { type: 'string' },
            merchantId: { type: ['string', 'null'] },
            merchantName: { type: 'string' },
            platform: { type: 'string' },
            auditScope: {
              type: 'string',
              enum: ['merchant_wide', 'cart_only_unverified'],
            },
            cartOfferCount: { type: 'integer' },
            cartFakeDiscountCount: { type: 'integer' },
            pricingRiskScore: {
              type: ['integer', 'null'],
              minimum: 0,
              maximum: 100,
              description:
                'Maximum known Rate pricing anomaly risk score (0-100) observed for this merchant in the combo cart; null when unavailable.',
            },
            verifiedSafe: { type: 'boolean' },
            badgeCode: {
              type: ['string', 'null'],
              enum: ['verified_safe', null],
            },
            reasons: { type: 'array', items: { type: 'string' } },
            failedReasons: { type: 'array', items: { type: 'string' } },
            signals: {
              type: 'object',
              properties: {
                dosafeRiskScore: { type: ['number', 'null'] },
                reviewRiskScore: { type: ['number', 'null'] },
                combinedTrustScore: { type: ['number', 'null'] },
                isOfficial: { type: 'boolean' },
                offerCount: { type: 'integer' },
                activeFakeDiscountCount: { type: ['integer', 'null'] },
              },
            },
          },
        },
        ComboCartStoreGroup: {
          type: 'object',
          additionalProperties: true,
          properties: {
            storeKey: { type: 'string' },
            merchantId: { type: ['string', 'null'] },
            merchantName: { type: 'string' },
            platform: { type: 'string' },
            isOfficial: { type: 'boolean' },
            riskScore: { type: ['number', 'null'] },
            trustScore: { type: ['number', 'null'] },
            itemCount: { type: 'integer' },
            itemsSubtotalVnd: { type: 'integer' },
            shippingVnd: { type: 'integer' },
            storeTotalVnd: { type: 'integer' },
            items: {
              type: 'array',
              items: {
                $ref: '#/components/schemas/ComboCartSelectedAllocation',
              },
            },
            trustBadge: {
              $ref: '#/components/schemas/MerchantTrustBadge',
            },
          },
        },
        ComboCartPlan: {
          type: 'object',
          additionalProperties: true,
          properties: {
            kind: {
              type: 'string',
              enum: ['single_store', 'multi_store'],
            },
            distinctStoreCount: { type: 'integer' },
            itemsSubtotalVnd: { type: 'integer' },
            shippingVnd: { type: 'integer' },
            totalVnd: { type: 'integer' },
            allOfficial: { type: 'boolean' },
            avgTrustScore: { type: ['number', 'null'] },
            allocations: {
              type: 'array',
              items: {
                $ref: '#/components/schemas/ComboCartSelectedAllocation',
              },
            },
            storeGroups: {
              type: 'array',
              items: {
                $ref: '#/components/schemas/ComboCartStoreGroup',
              },
            },
          },
        },
        RateCategoryItem: {
          type: 'object',
          additionalProperties: true,
          required: [
            'id',
            'parent_id',
            'name',
            'slug',
            'icon',
            'display_order',
          ],
          properties: {
            id: { type: 'string', format: 'uuid' },
            parent_id: { type: ['string', 'null'], format: 'uuid' },
            name: { type: 'string' },
            slug: { type: 'string' },
            icon: { type: ['string', 'null'] },
            display_order: { type: 'integer' },
          },
        },
        CategoryDirectoryFacets: {
          type: 'object',
          additionalProperties: true,
          required: [
            'currentCategory',
            'categories',
            'brands',
            'totalUnfiltered',
          ],
          properties: {
            currentCategory: {
              anyOf: [
                { $ref: '#/components/schemas/RateCategoryItem' },
                { type: 'null' },
              ],
            },
            categories: {
              type: 'array',
              items: { $ref: '#/components/schemas/RateCategoryItem' },
            },
            brands: {
              type: 'array',
              items: {
                type: 'object',
                required: ['name', 'count'],
                properties: {
                  name: { type: 'string' },
                  count: { type: 'integer', minimum: 0 },
                },
              },
            },
            totalUnfiltered: { type: 'integer', minimum: 0 },
          },
        },
        VersusPriceComparison: {
          type: 'object',
          additionalProperties: true,
          required: [
            'min_price_a',
            'min_price_b',
            'cheaper_slug',
            'price_delta_vnd',
            'price_delta_percent',
          ],
          properties: {
            min_price_a: { type: 'number' },
            min_price_b: { type: 'number' },
            cheaper_slug: {
              type: 'string',
              description:
                "Slug of the lower-priced product, or `'equal'` / `'unknown'` when prices match or are missing.",
            },
            price_delta_vnd: { type: 'number' },
            price_delta_percent: { type: 'number' },
          },
        },
        VersusCriteriaWeights: {
          type: 'object',
          additionalProperties: { type: 'number' },
          properties: {
            screen: { type: 'number' },
            performance: { type: 'number' },
            camera: { type: 'number' },
            battery: { type: 'number' },
            value: { type: 'number' },
          },
        },
        VersusPersonaResult: {
          type: 'object',
          additionalProperties: true,
          required: [
            'persona',
            'basis',
            'is_tie',
            'winner_slug',
            'score_a_5',
            'score_a_10',
            'score_b_5',
            'score_b_10',
          ],
          properties: {
            persona: {
              type: 'string',
              enum: [
                'default',
                'photography',
                'gaming',
                'endurance',
                'business',
                'value_hunter',
                'custom',
              ],
            },
            basis: {
              type: 'string',
              enum: ['rating', 'rating_and_criteria'],
            },
            is_tie: { type: 'boolean' },
            winner_slug: { type: 'string' },
            score_a_5: { type: 'number' },
            score_a_10: { type: 'number' },
            score_b_5: { type: 'number' },
            score_b_10: { type: 'number' },
          },
        },
        ExtensionVariantCandidate: {
          type: 'object',
          additionalProperties: true,
          required: ['storageGb', 'label', 'slug', 'minPrice', 'maxPrice'],
          properties: {
            storageGb: { type: 'integer' },
            label: { type: 'string' },
            slug: { type: 'string' },
            minPrice: { type: 'number' },
            maxPrice: { type: 'number' },
          },
        },
        ProductLeaderboardStanding: {
          type: 'object',
          additionalProperties: true,
          required: [
            'criterion',
            'rank',
            'totalInCategory',
            'score5',
            'score10',
            'categorySlug',
          ],
          properties: {
            criterion: { type: 'string' },
            rank: { type: 'integer', minimum: 1 },
            totalInCategory: { type: 'integer', minimum: 1 },
            score5: { type: 'number', minimum: 0, maximum: 5 },
            score10: { type: 'number', minimum: 0, maximum: 10 },
            categorySlug: {
              $ref: '#/components/schemas/CanonicalRateCategorySlug',
            },
          },
        },
        ParsedProductUrl: {
          type: 'object',
          additionalProperties: true,
          required: [
            'isUrl',
            'platform',
            'platformShopId',
            'platformItemId',
            'internalSlug',
          ],
          properties: {
            isUrl: { type: 'boolean' },
            platform: {
              type: ['string', 'null'],
              enum: [...Object.keys(EXTENSION_CAPABILITY_MATRIX), 'rate', null],
            },
            platformShopId: { type: ['string', 'null'] },
            platformItemId: { type: ['string', 'null'] },
            internalSlug: { type: ['string', 'null'] },
          },
        },
        PriceHistoryPoint: {
          type: 'object',
          additionalProperties: true,
          required: [
            'id',
            'product_id',
            'merchant_name',
            'platform',
            'is_official',
            'price',
            'price_original',
            'recorded_at',
            'source',
          ],
          properties: {
            id: { type: 'integer' },
            product_id: { type: 'string' },
            merchant_name: { type: 'string' },
            platform: { type: 'string' },
            is_official: { type: 'boolean' },
            price: { type: 'number' },
            price_original: { type: ['number', 'null'] },
            currency: PRICE_CURRENCY_SCHEMA,
            recorded_at: { type: 'string', format: 'date-time' },
            source: { type: ['string', 'null'] },
          },
        },
        OfferDiscountAnalysis: {
          type: 'object',
          additionalProperties: true,
          required: [
            'product_id',
            'merchant_name',
            'platform',
            'price_current',
            'price_original',
            'claimed_discount_pct',
            'real_discount_vs_median_pct',
            'historical_min_price',
            'historical_max_price',
            'historical_median_price',
            'observation_count',
            'verdict',
            'badge_label',
            'explanation',
          ],
          properties: {
            product_id: { type: 'string' },
            merchant_name: { type: 'string' },
            platform: { type: 'string' },
            price_current: { type: 'number' },
            price_original: { type: ['number', 'null'] },
            currency: PRICE_CURRENCY_SCHEMA,
            claimed_discount_pct: { type: 'number' },
            real_discount_vs_median_pct: { type: 'number' },
            historical_min_price: { type: 'number' },
            historical_max_price: { type: 'number' },
            historical_median_price: { type: 'number' },
            observation_count: { type: 'integer', minimum: 0 },
            verdict: {
              type: 'string',
              enum: [
                'fake_discount',
                'suspicious_discount',
                'genuine_deal',
                'normal_price',
              ],
            },
            badge_label: { type: 'string' },
            explanation: { type: 'string' },
            availability: {
              type: 'string',
              enum: ['in_stock', 'out_of_stock', 'discontinued'],
            },
          },
        },
        MasterProductPriceHistorySummary: {
          type: 'object',
          additionalProperties: true,
          required: [
            'points',
            'byOffer',
            'lowestEverPrice',
            'lowestEverDate',
            'lowestEverMerchant',
            'highestEverPrice',
            'currentMinPrice',
            'fakeDiscountCount',
            'genuineDealCount',
          ],
          properties: {
            points: {
              type: 'array',
              items: { $ref: '#/components/schemas/PriceHistoryPoint' },
            },
            byOffer: {
              type: 'object',
              additionalProperties: {
                $ref: '#/components/schemas/OfferDiscountAnalysis',
              },
            },
            lowestEverPrice: { type: ['number', 'null'] },
            lowestEverDate: { type: ['string', 'null'], format: 'date-time' },
            lowestEverMerchant: { type: ['string', 'null'] },
            highestEverPrice: { type: ['number', 'null'] },
            currentMinPrice: { type: ['number', 'null'] },
            fakeDiscountCount: { type: 'integer', minimum: 0 },
            genuineDealCount: { type: 'integer', minimum: 0 },
          },
        },
        WatchlistBestOffer: {
          type: 'object',
          additionalProperties: true,
          required: [
            'id',
            'title',
            'price',
            'original_price',
            'url',
            'platform',
            'merchant_name',
            'is_official_mall',
          ],
          properties: {
            id: { type: 'string' },
            title: { type: 'string' },
            price: { type: 'number' },
            original_price: { type: 'number' },
            url: { type: 'string' },
            platform: { type: 'string' },
            merchant_name: { type: 'string' },
            is_official_mall: { type: 'boolean' },
          },
        },
        PlatformCapability: {
          type: 'object',
          additionalProperties: true,
          required: [
            'platform',
            'displayName',
            'lookup',
            'exactItemMatch',
            'crossCatalogMatch',
            'crowdVerifyQueue',
          ],
          properties: {
            platform: {
              $ref: '#/components/schemas/SupportedEcommercePlatform',
            },
            displayName: { type: 'string' },
            lookup: { type: 'boolean' },
            exactItemMatch: { type: 'boolean' },
            crossCatalogMatch: { type: 'boolean' },
            crowdVerifyQueue: { type: 'boolean' },
          },
        },
        MerchantRiskBreakdown: {
          type: 'object',
          additionalProperties: true,
          properties: {
            total_reviews: { type: 'integer', minimum: 0 },
            authentic_count: { type: 'integer', minimum: 0 },
            coin_spam_count: { type: 'integer', minimum: 0 },
            seeding_fake_count: { type: 'integer', minimum: 0 },
            sabotage_or_bombing_count: { type: 'integer', minimum: 0 },
            suspicious_ratio_pct: {
              type: 'number',
              minimum: 0,
              maximum: 100,
            },
          },
        },
        CrossPlatformDealRadarItem: {
          type: 'object',
          additionalProperties: true,
          required: [
            'id',
            'verdict',
            'verdictBadgeVi',
            'productSlug',
            'productName',
            'brand',
            'categorySlug',
            'productHref',
            'imageUrl',
            'platform',
            'merchantId',
            'merchantName',
            'isOfficialMall',
            'merchantRiskScore',
            'offerUrl',
            'priceCurrent',
            'priceOriginal',
            'marketMedianPrice',
            'marketMinPrice',
            'marketMaxPrice',
            'savingsVsMedianVnd',
            'savingsVsMedianPct',
            'marketOfferCount',
            'claimedDiscountPct',
            'fakeMarkupPct',
            'jreviewsScore10',
            'explanationVi',
          ],
          properties: {
            id: { type: 'string' },
            verdict: {
              type: 'string',
              enum: [
                'genuine_all_time_low',
                'best_market_deal',
                'inflated_fake_sale',
              ],
            },
            verdictBadgeVi: { type: 'string' },
            productSlug: { type: 'string' },
            itemSlug: { type: 'string' },
            variantKey: { type: ['string', 'null'] },
            productName: { type: 'string' },
            displayNames: LOCALIZED_DISPLAY_NAMES_MAP_SCHEMA,
            brand: { type: 'string' },
            categorySlug: {
              $ref: '#/components/schemas/CanonicalRateCategorySlug',
            },
            productHref: { type: 'string' },
            imageUrl: { type: ['string', 'null'] },
            platform: { type: 'string' },
            merchantId: { type: 'string' },
            merchantName: { type: 'string' },
            isOfficialMall: { type: 'boolean' },
            merchantRiskScore: { type: ['number', 'null'] },
            offerUrl: { type: 'string' },
            currency: PRICE_CURRENCY_SCHEMA,
            priceCurrent: { type: 'number' },
            priceOriginal: { type: ['number', 'null'] },
            marketMedianPrice: { type: 'number' },
            marketMinPrice: { type: 'number' },
            marketMaxPrice: { type: 'number' },
            savingsVsMedianVnd: { type: 'number' },
            savingsVsMedianPct: { type: 'number' },
            marketOfferCount: { type: 'integer' },
            claimedDiscountPct: { type: 'number' },
            fakeMarkupPct: { type: 'number' },
            jreviewsScore10: { type: ['number', 'null'] },
            explanationVi: { type: 'string' },
          },
        },
        CrossPlatformPriceSpreadItem: {
          type: 'object',
          additionalProperties: true,
          required: [
            'id',
            'productSlug',
            'productName',
            'brand',
            'categorySlug',
            'productHref',
            'imageUrl',
            'platformCount',
            'offerCount',
            'minPrice',
            'maxPrice',
            'medianPrice',
            'spreadVnd',
            'spreadPct',
            'cheapestPlatform',
            'cheapestMerchantName',
            'cheapestOfferUrl',
            'priciestPlatform',
            'priciestMerchantName',
            'explanationVi',
          ],
          properties: {
            id: { type: 'string' },
            productSlug: { type: 'string' },
            itemSlug: { type: 'string' },
            variantKey: { type: ['string', 'null'] },
            productName: { type: 'string' },
            displayNames: LOCALIZED_DISPLAY_NAMES_MAP_SCHEMA,
            brand: { type: 'string' },
            categorySlug: {
              $ref: '#/components/schemas/CanonicalRateCategorySlug',
            },
            productHref: { type: 'string' },
            imageUrl: { type: ['string', 'null'] },
            currency: PRICE_CURRENCY_SCHEMA,
            platformCount: {
              type: 'integer',
              minimum: 0,
              description:
                'Count of distinct in-band platforms participating in the comparable price spread after median-band outlier filtering (excludes outlier-only platforms).',
            },
            offerCount: {
              type: 'integer',
              minimum: 0,
              description:
                'Cluster-wide count of all valid offers for the product across all platforms (before median-band spread outlier filtering).',
            },
            minPrice: { type: 'number' },
            maxPrice: { type: 'number' },
            medianPrice: {
              type: 'number',
              description:
                'Cluster-wide median price computed across all valid offers for the product.',
            },
            spreadVnd: { type: 'number' },
            spreadPct: { type: 'number' },
            cheapestPlatform: { type: 'string' },
            cheapestMerchantName: { type: 'string' },
            cheapestOfferUrl: { type: 'string' },
            priciestPlatform: { type: 'string' },
            priciestMerchantName: { type: 'string' },
            explanationVi: { type: 'string' },
          },
        },
        AdminBusinessRow: {
          type: 'object',
          description:
            'Business profile row returned by admin moderation endpoints (`GET`/`PATCH /api/v1/rate/admin/businesses`).',
          required: [
            'id',
            'slug',
            'name',
            'legal_name',
            'primary_type',
            'business_roles',
            'country_code',
            'website_url',
            'primary_domain',
            'contact_email',
            'contact_phone',
            'tax_id',
            'description',
            'verification_status',
            'domain_verified_at',
            'verified_at',
            'verified_by',
            'created_by',
            'created_at',
            'updated_at',
          ],
          properties: {
            id: { type: 'string', format: 'uuid' },
            slug: { type: 'string' },
            name: { type: 'string' },
            legal_name: { type: ['string', 'null'] },
            primary_type: { type: 'string', enum: [...BUSINESS_TYPES] },
            business_roles: {
              type: 'array',
              items: { type: 'string', enum: [...BUSINESS_TYPES] },
            },
            country_code: { type: 'string' },
            website_url: { type: ['string', 'null'] },
            primary_domain: { type: ['string', 'null'] },
            contact_email: { type: ['string', 'null'] },
            contact_phone: { type: ['string', 'null'] },
            tax_id: { type: ['string', 'null'] },
            description: { type: ['string', 'null'] },
            verification_status: {
              type: 'string',
              enum: [...BUSINESS_VERIFICATION_STATUSES],
            },
            domain_verified_at: {
              type: ['string', 'null'],
              format: 'date-time',
            },
            verified_at: { type: ['string', 'null'], format: 'date-time' },
            verified_by: { type: ['string', 'null'] },
            created_by: { type: 'string' },
            created_at: { type: 'string', format: 'date-time' },
            updated_at: { type: 'string', format: 'date-time' },
          },
        },
        AdminBusinessListingRow: {
          type: 'object',
          description:
            'Business listing row returned by admin moderation endpoints (`GET`/`PATCH /api/v1/rate/admin/businesses`).',
          required: [
            'id',
            'business_id',
            'business_name',
            'business_domain',
            'item_id',
            'master_product_id',
            'merchant_id',
            'claim_id',
            'listing_kind',
            'relationship_role',
            'title',
            'category_slug',
            'summary',
            'website_url',
            'address',
            'province',
            'price_vnd',
            'status',
            'moderation_note',
            'reviewed_by',
            'reviewed_at',
            'created_by',
            'created_at',
            'updated_at',
          ],
          properties: {
            id: { type: 'string', format: 'uuid' },
            business_id: { type: 'string', format: 'uuid' },
            business_name: { type: ['string', 'null'] },
            business_domain: { type: ['string', 'null'] },
            item_id: { type: ['string', 'null'], format: 'uuid' },
            master_product_id: { type: ['string', 'null'], format: 'uuid' },
            merchant_id: { type: ['string', 'null'], format: 'uuid' },
            claim_id: { type: ['string', 'null'], format: 'uuid' },
            listing_kind: { type: 'string', enum: [...LISTING_KINDS] },
            relationship_role: {
              type: 'string',
              enum: [...LISTING_RELATIONSHIP_ROLES],
            },
            title: { type: 'string' },
            category_slug: { type: ['string', 'null'] },
            summary: { type: ['string', 'null'] },
            website_url: { type: ['string', 'null'] },
            address: { type: ['string', 'null'] },
            province: { type: ['string', 'null'] },
            price_vnd: { type: ['number', 'null'] },
            status: { type: 'string', enum: [...BUSINESS_LISTING_STATUSES] },
            moderation_note: { type: ['string', 'null'] },
            reviewed_by: { type: ['string', 'null'] },
            reviewed_at: { type: ['string', 'null'], format: 'date-time' },
            created_by: { type: 'string' },
            created_at: { type: 'string', format: 'date-time' },
            updated_at: { type: 'string', format: 'date-time' },
          },
        },
        ComboCartItemDiagnostic: {
          type: 'object',
          description:
            'Per-item offer filtering and coverage diagnostic returned in `GET /api/v1/rate/combo-cart`.',
          required: [
            'slug',
            'name',
            'totalOffers',
            'inStockValidOffers',
            'baitExcludedCount',
            'qualifyingOfferCount',
            'candidateStoreCount',
            'covered',
          ],
          properties: {
            slug: { type: 'string' },
            name: { type: 'string' },
            totalOffers: { type: 'integer', minimum: 0 },
            inStockValidOffers: { type: 'integer', minimum: 0 },
            baitExcludedCount: { type: 'integer', minimum: 0 },
            qualifyingOfferCount: { type: 'integer', minimum: 0 },
            candidateStoreCount: { type: 'integer', minimum: 0 },
            covered: { type: 'boolean' },
          },
        },
        PublicBusinessProfile: {
          type: 'object',
          description:
            'Verified public business profile returned by `GET /api/v1/rate/businesses` and `GET /api/v1/rate/businesses/{slug}`.',
          required: [
            'id',
            'slug',
            'name',
            'legal_name',
            'primary_type',
            'business_roles',
            'country_code',
            'website_url',
            'primary_domain',
            'additional_domains',
            'logo_url',
            'description',
            'verification_status',
            'domain_verified_at',
            'verified_at',
            'approved_listing_count',
            'created_at',
            'updated_at',
          ],
          properties: {
            id: { type: 'string', format: 'uuid' },
            slug: { type: 'string' },
            name: { type: 'string' },
            legal_name: { type: ['string', 'null'] },
            primary_type: { type: 'string', enum: [...BUSINESS_TYPES] },
            business_roles: {
              type: 'array',
              items: { type: 'string', enum: [...BUSINESS_TYPES] },
            },
            country_code: { type: 'string' },
            website_url: { type: ['string', 'null'] },
            primary_domain: { type: ['string', 'null'] },
            additional_domains: {
              type: 'array',
              items: { type: 'string' },
            },
            logo_url: { type: ['string', 'null'] },
            description: { type: ['string', 'null'] },
            verification_status: {
              type: 'string',
              enum: [...BUSINESS_VERIFICATION_STATUSES],
            },
            domain_verified_at: {
              type: ['string', 'null'],
              format: 'date-time',
            },
            verified_at: { type: ['string', 'null'], format: 'date-time' },
            approved_listing_count: { type: 'integer', minimum: 0 },
            created_at: { type: 'string', format: 'date-time' },
            updated_at: { type: 'string', format: 'date-time' },
          },
        },
        PublicBusinessListing: {
          type: 'object',
          description:
            'Approved public business listing linked to a Rate catalog item (`GET /api/v1/rate/businesses/{slug}`).',
          required: [
            'id',
            'business_id',
            'item_id',
            'master_product_id',
            'merchant_id',
            'listing_kind',
            'relationship_role',
            'title',
            'category_slug',
            'summary',
            'website_url',
            'address',
            'province',
            'price_vnd',
            'status',
            'item_slug',
            'item_name',
            'item_entity_type',
            'item_category_slug',
            'item_thumbnail',
            'average_rating',
            'user_rating_weighted',
            'authentic_review_count',
            'total_reviews',
            'min_price',
            'public_href',
            'created_at',
            'updated_at',
          ],
          properties: {
            id: { type: 'string', format: 'uuid' },
            business_id: { type: 'string', format: 'uuid' },
            item_id: { type: ['string', 'null'], format: 'uuid' },
            resolved_item_id: { type: ['string', 'null'], format: 'uuid' },
            master_product_id: { type: ['string', 'null'], format: 'uuid' },
            merchant_id: { type: ['string', 'null'], format: 'uuid' },
            listing_kind: { type: 'string', enum: [...LISTING_KINDS] },
            relationship_role: {
              type: 'string',
              enum: [...LISTING_RELATIONSHIP_ROLES],
            },
            title: { type: 'string' },
            category_slug: { type: ['string', 'null'] },
            summary: { type: ['string', 'null'] },
            website_url: { type: ['string', 'null'] },
            address: { type: ['string', 'null'] },
            province: { type: ['string', 'null'] },
            price_vnd: { type: ['number', 'null'] },
            status: { type: 'string', enum: [...BUSINESS_LISTING_STATUSES] },
            item_slug: { type: ['string', 'null'] },
            item_name: { type: ['string', 'null'] },
            item_entity_type: { type: ['string', 'null'] },
            item_category_slug: { type: ['string', 'null'] },
            item_thumbnail: { type: ['string', 'null'] },
            average_rating: {
              type: ['number', 'null'],
              minimum: 0,
              maximum: 5,
            },
            user_rating_weighted: {
              type: ['number', 'null'],
              minimum: 0,
              maximum: 5,
            },
            authentic_review_count: { type: ['integer', 'null'], minimum: 0 },
            total_reviews: { type: 'integer', minimum: 0 },
            min_price: { type: ['number', 'null'] },
            public_href: { type: ['string', 'null'] },
            created_at: { type: 'string', format: 'date-time' },
            updated_at: { type: 'string', format: 'date-time' },
          },
        },
        OwnerBusinessListingCounts: {
          type: 'object',
          description:
            'Per-status listing counts for an authenticated owner business workspace.',
          required: [
            'total',
            'draft',
            'pending_review',
            'approved',
            'rejected',
            'archived',
          ],
          properties: {
            total: { type: 'integer', minimum: 0 },
            draft: { type: 'integer', minimum: 0 },
            pending_review: { type: 'integer', minimum: 0 },
            approved: { type: 'integer', minimum: 0 },
            rejected: { type: 'integer', minimum: 0 },
            archived: { type: 'integer', minimum: 0 },
          },
        },
        OwnerBusinessSummary: {
          type: 'object',
          description:
            'Authenticated business profile summary returned by `GET`/`POST`/`PATCH /api/v1/rate/business`.',
          required: [
            'id',
            'slug',
            'name',
            'legal_name',
            'primary_type',
            'business_roles',
            'country_code',
            'website_url',
            'primary_domain',
            'additional_domains',
            'contact_email',
            'contact_phone',
            'tax_id',
            'logo_url',
            'description',
            'verification_status',
            'domain_verified_at',
            'verified_at',
            'member_role',
            'listing_counts',
            'created_at',
            'updated_at',
          ],
          properties: {
            id: { type: 'string', format: 'uuid' },
            slug: { type: 'string' },
            name: { type: 'string' },
            legal_name: { type: ['string', 'null'] },
            primary_type: { type: 'string', enum: [...BUSINESS_TYPES] },
            business_roles: {
              type: 'array',
              items: { type: 'string', enum: [...BUSINESS_TYPES] },
            },
            country_code: { type: 'string' },
            website_url: { type: ['string', 'null'] },
            primary_domain: { type: ['string', 'null'] },
            additional_domains: {
              type: 'array',
              items: { type: 'string' },
            },
            contact_email: { type: ['string', 'null'] },
            contact_phone: { type: ['string', 'null'] },
            tax_id: { type: ['string', 'null'] },
            logo_url: { type: ['string', 'null'] },
            description: { type: ['string', 'null'] },
            verification_status: {
              type: 'string',
              enum: [...BUSINESS_VERIFICATION_STATUSES],
            },
            domain_verified_at: {
              type: ['string', 'null'],
              format: 'date-time',
            },
            verified_at: { type: ['string', 'null'], format: 'date-time' },
            member_role: {
              type: 'string',
              enum: [...BUSINESS_MEMBER_ROLES],
            },
            listing_counts: {
              $ref: '#/components/schemas/OwnerBusinessListingCounts',
            },
            created_at: { type: 'string', format: 'date-time' },
            updated_at: { type: 'string', format: 'date-time' },
          },
        },
        OwnerBusinessListing: {
          type: 'object',
          description:
            'Authenticated owner business listing returned by `GET`/`POST`/`PATCH /api/v1/rate/business/listings`.',
          required: [
            'id',
            'business_id',
            'item_id',
            'master_product_id',
            'merchant_id',
            'claim_id',
            'listing_kind',
            'relationship_role',
            'title',
            'category_slug',
            'summary',
            'website_url',
            'address',
            'province',
            'price_vnd',
            'status',
            'moderation_note',
            'reviewed_at',
            'item_slug',
            'item_name',
            'item_entity_type',
            'item_category_slug',
            'item_thumbnail',
            'average_rating',
            'user_rating_weighted',
            'authentic_review_count',
            'total_reviews',
            'min_price',
            'public_href',
            'created_at',
            'updated_at',
          ],
          properties: {
            id: { type: 'string', format: 'uuid' },
            business_id: { type: 'string', format: 'uuid' },
            item_id: { type: ['string', 'null'], format: 'uuid' },
            resolved_item_id: { type: ['string', 'null'], format: 'uuid' },
            master_product_id: { type: ['string', 'null'], format: 'uuid' },
            merchant_id: { type: ['string', 'null'], format: 'uuid' },
            claim_id: { type: ['string', 'null'], format: 'uuid' },
            listing_kind: { type: 'string', enum: [...LISTING_KINDS] },
            relationship_role: {
              type: 'string',
              enum: [...LISTING_RELATIONSHIP_ROLES],
            },
            title: { type: 'string' },
            category_slug: { type: ['string', 'null'] },
            summary: { type: ['string', 'null'] },
            website_url: { type: ['string', 'null'] },
            address: { type: ['string', 'null'] },
            province: { type: ['string', 'null'] },
            price_vnd: { type: ['number', 'null'] },
            status: { type: 'string', enum: [...BUSINESS_LISTING_STATUSES] },
            moderation_note: { type: ['string', 'null'] },
            reviewed_at: { type: ['string', 'null'], format: 'date-time' },
            item_slug: { type: ['string', 'null'] },
            item_name: { type: ['string', 'null'] },
            item_entity_type: { type: ['string', 'null'] },
            item_category_slug: { type: ['string', 'null'] },
            item_thumbnail: { type: ['string', 'null'] },
            average_rating: {
              type: ['number', 'null'],
              minimum: 0,
              maximum: 5,
            },
            user_rating_weighted: {
              type: ['number', 'null'],
              minimum: 0,
              maximum: 5,
            },
            authentic_review_count: { type: ['integer', 'null'], minimum: 0 },
            total_reviews: { type: 'integer', minimum: 0 },
            min_price: { type: ['number', 'null'] },
            public_href: { type: ['string', 'null'] },
            created_at: { type: 'string', format: 'date-time' },
            updated_at: { type: 'string', format: 'date-time' },
          },
        },
        OwnerLegacyClaim: {
          type: 'object',
          description:
            'Legacy `rate.business_claims` record returned in `GET /api/v1/rate/business`.',
          required: [
            'id',
            'item_id',
            'merchant_id',
            'business_id',
            'business_email',
            'verification_method',
            'status',
            'verified_at',
            'created_at',
            'item_slug',
            'item_name',
            'item_category_slug',
            'public_href',
          ],
          properties: {
            id: { type: 'string', format: 'uuid' },
            item_id: { type: 'string', format: 'uuid' },
            merchant_id: { type: ['string', 'null'], format: 'uuid' },
            business_id: { type: ['string', 'null'], format: 'uuid' },
            business_email: { type: ['string', 'null'] },
            verification_method: { type: 'string' },
            status: { type: 'string', enum: [...PLACE_CLAIM_STATUSES] },
            verified_at: { type: ['string', 'null'], format: 'date-time' },
            created_at: { type: 'string', format: 'date-time' },
            item_slug: { type: ['string', 'null'] },
            item_name: { type: ['string', 'null'] },
            item_category_slug: { type: ['string', 'null'] },
            public_href: { type: ['string', 'null'] },
          },
        },
        OwnerBusinessReviewItem: {
          type: 'object',
          description:
            'Customer review on a verified business listing returned in `GET /api/v1/rate/business`.',
          required: [
            'id',
            'business_id',
            'listing_id',
            'item_id',
            'item_name',
            'public_href',
            'author_name',
            'rating_star',
            'comment',
            'seller_reply',
            'seller_reply_at',
            'created_at',
          ],
          properties: {
            id: { type: 'string', format: 'uuid' },
            business_id: { type: 'string', format: 'uuid' },
            listing_id: { type: ['string', 'null'], format: 'uuid' },
            item_id: { type: ['string', 'null'], format: 'uuid' },
            item_name: { type: ['string', 'null'] },
            public_href: { type: ['string', 'null'] },
            author_name: { type: 'string' },
            rating_star: { type: 'number', minimum: 1, maximum: 5 },
            comment: { type: ['string', 'null'] },
            seller_reply: { type: ['string', 'null'] },
            seller_reply_at: { type: ['string', 'null'], format: 'date-time' },
            created_at: { type: ['string', 'null'], format: 'date-time' },
          },
        },
        PlacePhotoItem: {
          type: 'object',
          description:
            'Place photo record returned by public, owner, and admin place-photos endpoints (`place-photos.ts` `PlacePhotoApiItem`).',
          required: [
            'id',
            'place_id',
            'uploader_display_name',
            'source',
            'review_id',
            'url',
            'thumb_url',
            'width',
            'height',
            'status',
            'is_primary',
            'created_at',
          ],
          properties: {
            id: { type: 'string', format: 'uuid' },
            place_id: { type: 'string', format: 'uuid' },
            place_title: { type: ['string', 'null'] },
            place_slug: { type: ['string', 'null'] },
            uploader_display_name: { type: 'string' },
            source: { type: 'string', enum: [...PLACE_PHOTO_SOURCES] },
            review_id: { type: ['string', 'null'], format: 'uuid' },
            url: { type: 'string', format: 'uri' },
            thumb_url: { type: 'string', format: 'uri' },
            width: { type: 'integer', minimum: 0 },
            height: { type: 'integer', minimum: 0 },
            status: { type: 'string', enum: [...PLACE_PHOTO_STATUSES] },
            is_primary: { type: 'boolean' },
            created_at: { type: 'string', format: 'date-time' },
            is_own: { type: 'boolean' },
            moderation_reason: { type: ['string', 'null'] },
            report_count: { type: 'integer', minimum: 0 },
          },
        },
        PlaceClaimItem: {
          type: 'object',
          description:
            'Place ownership claim record returned by public and admin place-claims endpoints (`place-claims.ts` `PlaceClaimApiItem`, omitting `verification_token_hash`).',
          required: [
            'id',
            'item_id',
            'merchant_id',
            'business_email',
            'verification_method',
            'status',
            'verified_at',
            'revoked_at',
            'reviewed_by',
            'metadata',
            'created_at',
            'updated_at',
          ],
          properties: {
            id: { type: 'string', format: 'uuid' },
            item_id: { type: 'string', format: 'uuid' },
            place_title: { type: ['string', 'null'] },
            place_slug: { type: ['string', 'null'] },
            merchant_id: { type: ['string', 'null'], format: 'uuid' },
            claimant_user_id: { type: 'string', format: 'uuid' },
            business_email: { type: ['string', 'null'] },
            verification_method: {
              type: 'string',
              enum: [...PLACE_CLAIM_VERIFICATION_METHODS],
            },
            status: { type: 'string', enum: [...PLACE_CLAIM_STATUSES] },
            verified_at: { type: ['string', 'null'], format: 'date-time' },
            revoked_at: { type: ['string', 'null'], format: 'date-time' },
            reviewed_by: { type: ['string', 'null'] },
            metadata: {
              type: ['object', 'null'],
              additionalProperties: true,
              description:
                'Structured claim evidence and verification metadata.',
              properties: {
                place_id: { type: 'string', format: 'uuid' },
                website_host: { type: 'string' },
                dns_txt_host: { type: 'string' },
                dns_txt_verified_at: { type: 'string', format: 'date-time' },
                evidence_note: { type: 'string' },
                review_note: { type: 'string' },
              },
            },
            created_at: { type: 'string', format: 'date-time' },
            updated_at: { type: 'string', format: 'date-time' },
          },
        },
        AdminCommunityReviewItem: {
          type: 'object',
          description:
            'Community review moderation queue row returned by `GET /api/v1/rate/admin/reviews` (`admin-reviews-handler.ts`).',
          required: [
            'id',
            'product_id',
            'master_product_id',
            'item_id',
            'target_title',
            'target_slug',
            'author_name',
            'rating_star',
            'rating_exact',
            'comment',
            'writer_verdict',
            'variation',
            'writer_pros',
            'writer_cons',
            'writer_criterion_points',
            'created_at',
            'edited_at',
            'helpfulness_weight',
            'generation',
            'input_hash',
            'verdict',
            'flag_category',
            'include_in_rating',
            'reason',
            'signals',
            'detector',
            'detector_version',
            'analyzed_at',
          ],
          properties: {
            id: { type: 'string', format: 'uuid' },
            product_id: { type: ['string', 'null'], format: 'uuid' },
            master_product_id: { type: ['string', 'null'], format: 'uuid' },
            item_id: { type: ['string', 'null'], format: 'uuid' },
            target_title: { type: ['string', 'null'] },
            target_slug: { type: ['string', 'null'] },
            author_name: { type: 'string' },
            rating_star: { type: 'number', minimum: 0, maximum: 5 },
            rating_exact: { type: ['number', 'null'], minimum: 0, maximum: 5 },
            comment: { type: ['string', 'null'] },
            writer_verdict: { type: ['string', 'null'] },
            variation: { type: ['string', 'null'] },
            writer_pros: { type: 'array', items: { type: 'string' } },
            writer_cons: { type: 'array', items: { type: 'string' } },
            writer_criterion_points: {
              type: 'object',
              description:
                'Per-criterion writer pros and cons keyed by criterion key.',
              additionalProperties: CRITERION_POINTS_ADDITIONAL_PROPERTIES,
            },
            created_at: { type: 'string', format: 'date-time' },
            edited_at: { type: ['string', 'null'], format: 'date-time' },
            helpfulness_weight: { type: 'number', minimum: 0 },
            generation: { type: 'integer', minimum: 1 },
            input_hash: { type: 'string' },
            verdict: {
              type: 'string',
              enum: ['authentic', 'suspicious', 'fake', 'unanalyzed'],
            },
            flag_category: {
              type: ['string', 'null'],
              enum: [
                'authentic',
                'low_value_coin_spam',
                'seeding_fake',
                'competitor_sabotage',
                'review_bombing',
                null,
              ],
            },
            include_in_rating: { type: 'boolean' },
            reason: { type: ['string', 'null'] },
            signals: {
              type: 'object',
              additionalProperties: true,
              description:
                'Dynamic detector signal map stored in `rate.review_flags.signals`.',
            },
            detector: { type: 'string' },
            detector_version: { type: 'string' },
            analyzed_at: { type: ['string', 'null'], format: 'date-time' },
          },
        },
        AdminCommunityReviewModerationResult: {
          type: 'object',
          description:
            'Committed community review moderation verdict returned by `PATCH /api/v1/rate/admin/reviews` (`community-review-moderation.ts` `CommitCommunityVerdictRow`).',
          required: [
            'applied',
            'review_id',
            'master_product_id',
            'item_id',
            'verdict',
            'flag_category',
            'include_in_rating',
            'reason',
            'helpfulness_weight',
          ],
          properties: {
            applied: { type: 'boolean' },
            review_id: { type: 'string', format: 'uuid' },
            master_product_id: { type: ['string', 'null'], format: 'uuid' },
            item_id: { type: ['string', 'null'], format: 'uuid' },
            verdict: {
              type: ['string', 'null'],
              enum: ['authentic', 'suspicious', 'fake', 'unanalyzed', null],
            },
            flag_category: {
              type: ['string', 'null'],
              enum: [
                'authentic',
                'low_value_coin_spam',
                'seeding_fake',
                'competitor_sabotage',
                'review_bombing',
                null,
              ],
            },
            include_in_rating: { type: ['boolean', 'null'] },
            reason: { type: ['string', 'null'] },
            helpfulness_weight: { type: ['number', 'null'], minimum: 0 },
          },
        },
        AssistantSessionEvent: {
          type: 'object',
          additionalProperties: true,
          description:
            'Sanitized DOS Claw assistant session event returned by `GET /api/v1/rate/assistant/sessions`.',
          properties: {
            id: { type: 'string' },
            type: {
              type: 'string',
              description:
                'Event type (e.g. `user.message`, `agent.message`, `tool.result`, `citations`, `session.status_running`, `session.status_idle`).',
            },
            run_id: { type: 'string' },
            runId: { type: 'string' },
            text: { type: 'string' },
            delta: { type: 'string' },
            content: {
              oneOf: [
                { type: 'string' },
                {
                  type: 'array',
                  items: {
                    type: 'object',
                    additionalProperties: true,
                    properties: {
                      type: { type: 'string' },
                      text: { type: 'string' },
                    },
                  },
                },
              ],
            },
            citations: {
              type: 'array',
              items: {
                type: 'object',
                additionalProperties: true,
                properties: {
                  slug: { type: 'string' },
                  url: { type: 'string' },
                  observedAt: { type: ['string', 'null'] },
                },
              },
            },
            stop_reason: {
              type: ['object', 'null'],
              additionalProperties: true,
              properties: {
                type: { type: 'string' },
              },
            },
            created_at: { type: 'string', format: 'date-time' },
          },
        },
        BuyOrWaitSignals: {
          type: 'object',
          required: [
            'omnibusStatus',
            'omnibusVerdict',
            'isOmnibusCertified',
            'observedSpanDays',
            'validObservationCount',
            'percentile90d',
            'cycle90dSignal',
            'lowestInStockPriceVnd',
            'claimedOriginalPriceVnd',
            'priorFloorPriceVnd',
            'low90dVnd',
            'high90dVnd',
            'median90dVnd',
            'deltaVsPriorFloorPct',
            'claimedVsPriorFloorMarkupPct',
            'trustedOfferCount',
            'inStockOfferCount',
            'outOfStockOfferCount',
            'reviewTrustStatus',
            'reviewAuthenticPct',
            'reviewTotalAnalyzed',
            'stockCount',
            'windowTruncated',
          ],
          properties: {
            omnibusStatus: {
              type: 'string',
              enum: [
                'omnibus_30d_certified',
                'partial_window',
                'blackout_gap',
                'insufficient_history',
              ],
            },
            omnibusVerdict: {
              type: 'string',
              enum: [
                'fake_strikethrough_above_floor',
                'exaggerated_strikethrough',
                'verified_omnibus_reduction',
                'below_30d_floor',
                'at_or_above_30d_floor',
                'unverified_window',
              ],
            },
            isOmnibusCertified: { type: 'boolean' },
            observedSpanDays: { type: 'integer', minimum: 0 },
            validObservationCount: { type: 'integer', minimum: 0 },
            percentile90d: {
              type: ['number', 'null'],
              minimum: 0,
              maximum: 100,
            },
            cycle90dSignal: {
              type: 'string',
              enum: [
                'buy_now_floor',
                'fair_market',
                'above_recent_floor',
                'insufficient_data',
              ],
            },
            lowestInStockPriceVnd: { type: ['number', 'null'] },
            claimedOriginalPriceVnd: { type: ['number', 'null'] },
            priorFloorPriceVnd: { type: ['number', 'null'] },
            low90dVnd: { type: ['number', 'null'] },
            high90dVnd: { type: ['number', 'null'] },
            median90dVnd: { type: ['number', 'null'] },
            deltaVsPriorFloorPct: { type: ['number', 'null'] },
            claimedVsPriorFloorMarkupPct: { type: ['number', 'null'] },
            trustedOfferCount: { type: 'integer', minimum: 0 },
            inStockOfferCount: { type: 'integer', minimum: 0 },
            outOfStockOfferCount: { type: 'integer', minimum: 0 },
            reviewTrustStatus: {
              type: 'string',
              enum: ['verified', 'caution', 'unverified'],
            },
            reviewAuthenticPct: {
              type: ['number', 'null'],
              minimum: 0,
              maximum: 100,
            },
            reviewTotalAnalyzed: { type: 'integer', minimum: 0 },
            stockCount: { type: 'integer', minimum: 0 },
            windowTruncated: { type: 'boolean' },
          },
        },
        BuyOrWaitResult: {
          type: 'object',
          required: [
            'slug',
            'locale',
            'currency',
            'verdict',
            'dataStatus',
            'insufficientData',
            'confidence',
            'confidenceBand',
            'suggestedTargetPriceVnd',
            'reasons',
            'signals',
            'observedAt',
            'canonicalUrl',
          ],
          properties: {
            slug: { type: 'string' },
            locale: { type: 'string', enum: ['vi', 'en'] },
            currency: PRICE_CURRENCY_SCHEMA,
            verdict: {
              type: 'string',
              enum: [
                'buy_now',
                'good_price',
                'wait_for_drop',
                'avoid_inflated',
              ],
            },
            dataStatus: {
              type: 'string',
              enum: ['ok', 'insufficient_data'],
            },
            insufficientData: { type: 'boolean' },
            confidence: { type: 'integer', minimum: 0, maximum: 100 },
            confidenceBand: {
              type: 'string',
              enum: ['high', 'medium', 'low'],
            },
            suggestedTargetPriceVnd: { type: ['integer', 'null'] },
            reasons: {
              type: 'array',
              minItems: 2,
              maxItems: 4,
              items: { type: 'string' },
            },
            signals: { $ref: '#/components/schemas/BuyOrWaitSignals' },
            observedAt: { type: 'string', format: 'date-time' },
            canonicalUrl: { type: 'string', format: 'uri' },
          },
        },
        AiDigestDealItem: {
          type: 'object',
          required: [
            'id',
            'verdict',
            'comparisonScope',
            'productSlug',
            'productName',
            'brand',
            'categorySlug',
            'canonicalUrl',
            'platform',
            'merchantName',
            'isOfficialMall',
            'merchantRiskScore',
            'offerUrl',
            'currency',
            'priceCurrent',
            'priceOriginal',
            'marketMedianPrice',
            'savingsVsMedianVnd',
            'savingsVsMedianPct',
            'marketOfferCount',
            'claimedDiscountPct',
            'fakeMarkupPct',
            'ratingSource',
            'ratingStars5',
            'ratingStarsText',
            'expertRatingStars5',
            'expertRatingStarsText',
            'summary',
            'observedAt',
          ],
          properties: {
            id: { type: 'string' },
            verdict: {
              type: 'string',
              enum: [
                'lowest_current_price',
                'best_market_deal',
                'inflated_fake_sale',
              ],
              description:
                'Current-market deal verdict compared against analyzed listings (`lowest_current_price` is not a historical all-time low).',
            },
            comparisonScope: {
              type: 'string',
              enum: ['current_market_offers'],
              description:
                'Comparison scope for `verdict` and savings calculations.',
            },
            productSlug: { type: 'string' },
            productName: { type: 'string' },
            brand: { type: 'string' },
            categorySlug: {
              $ref: '#/components/schemas/CanonicalRateCategorySlug',
            },
            canonicalUrl: { type: 'string', format: 'uri' },
            platform: { type: 'string' },
            merchantName: { type: 'string' },
            isOfficialMall: { type: 'boolean' },
            merchantRiskScore: { type: ['number', 'null'] },
            offerUrl: { type: ['string', 'null'], format: 'uri' },
            currency: PRICE_CURRENCY_SCHEMA,
            priceCurrent: { type: 'number' },
            priceOriginal: { type: ['number', 'null'] },
            marketMedianPrice: { type: 'number' },
            savingsVsMedianVnd: { type: 'number' },
            savingsVsMedianPct: { type: 'number' },
            marketOfferCount: { type: 'integer', minimum: 0 },
            claimedDiscountPct: { type: 'number' },
            fakeMarkupPct: { type: 'number' },
            ratingSource: {
              type: 'string',
              enum: ['expert', 'buyer', 'marketplace', 'none'],
              description:
                'Provenance of `ratingStars5`. `expertRatingStars5` and `expertRatingStarsText` are populated only when this is `"expert"`.',
            },
            ratingStars5: {
              type: ['number', 'null'],
              minimum: 0,
              maximum: 5,
            },
            ratingStarsText: { type: ['string', 'null'] },
            expertRatingStars5: {
              type: ['number', 'null'],
              minimum: 0,
              maximum: 5,
              description:
                '5-star expert rating, null unless `ratingSource` is `"expert"`.',
            },
            expertRatingStarsText: {
              type: ['string', 'null'],
              description:
                'Formatted 5-star expert rating text, null unless `ratingSource` is `"expert"`.',
            },
            summary: { type: 'string' },
            observedAt: { type: ['string', 'null'], format: 'date-time' },
          },
        },
        AiDigestSpreadItem: {
          type: 'object',
          required: [
            'id',
            'productSlug',
            'productName',
            'brand',
            'categorySlug',
            'canonicalUrl',
            'currency',
            'platformCount',
            'offerCount',
            'minPrice',
            'maxPrice',
            'medianPrice',
            'spreadVnd',
            'spreadPct',
            'cheapestPlatform',
            'cheapestMerchantName',
            'cheapestOfferUrl',
            'priciestPlatform',
            'priciestMerchantName',
            'summary',
            'observedAt',
          ],
          properties: {
            id: { type: 'string' },
            productSlug: { type: 'string' },
            productName: { type: 'string' },
            brand: { type: 'string' },
            categorySlug: {
              $ref: '#/components/schemas/CanonicalRateCategorySlug',
            },
            canonicalUrl: { type: 'string', format: 'uri' },
            currency: PRICE_CURRENCY_SCHEMA,
            platformCount: { type: 'integer', minimum: 0 },
            offerCount: { type: 'integer', minimum: 0 },
            minPrice: { type: 'number' },
            maxPrice: { type: 'number' },
            medianPrice: { type: 'number' },
            spreadVnd: { type: 'number' },
            spreadPct: { type: 'number' },
            cheapestPlatform: { type: 'string' },
            cheapestMerchantName: { type: 'string' },
            cheapestOfferUrl: { type: ['string', 'null'], format: 'uri' },
            priciestPlatform: { type: 'string' },
            priciestMerchantName: { type: 'string' },
            summary: { type: 'string' },
            observedAt: { type: ['string', 'null'], format: 'date-time' },
          },
        },
        AiDigestCategoryCount: {
          type: 'object',
          required: [
            'categorySlug',
            'count',
            'genuineDeals',
            'fakeSaleTraps',
            'priceSpreadLeaders',
          ],
          properties: {
            categorySlug: {
              $ref: '#/components/schemas/CanonicalRateCategorySlug',
            },
            count: { type: 'integer', minimum: 0 },
            genuineDeals: { type: 'integer', minimum: 0 },
            fakeSaleTraps: { type: 'integer', minimum: 0 },
            priceSpreadLeaders: { type: 'integer', minimum: 0 },
          },
        },
        AiDigestPayload: {
          type: 'object',
          required: [
            'schemaVersion',
            'generatedAt',
            'comparisonScope',
            'locale',
            'category',
            'limit',
            'officialOnly',
            'platform',
            'minTrust',
            'ratingScale',
            'canonicalUrl',
            'summary',
            'categoryCounts',
            'genuineDeals',
            'fakeSaleTraps',
            'priceSpreadLeaders',
          ],
          properties: {
            schemaVersion: { type: 'string', example: '1.0' },
            generatedAt: {
              type: ['string', 'null'],
              format: 'date-time',
              description:
                'ISO-8601 timestamp when the underlying radar snapshot was generated, or null when unavailable.',
            },
            comparisonScope: {
              type: 'string',
              enum: ['current_market_offers'],
            },
            locale: { type: 'string', enum: ['vi', 'en'] },
            category: {
              type: 'string',
              enum: [...ALL_CANONICAL_CATEGORY_SLUGS, 'all'],
            },
            limit: { type: 'integer', minimum: 1, maximum: 20 },
            officialOnly: { type: 'boolean', default: false },
            platform: {
              type: 'string',
              enum: [...supportedPlatforms, 'all'],
              default: 'all',
            },
            minTrust: {
              type: 'number',
              minimum: 0,
              maximum: 100,
              default: 0,
              description:
                'Minimum merchant trust score (`0` to `100` with at most 1 decimal place, enforced server-side by `parseAiDigestMinTrustStrict`).',
            },
            ratingScale: { type: 'string', enum: ['5-star'] },
            canonicalUrl: { type: 'string', format: 'uri' },
            summary: {
              type: 'object',
              required: [
                'totalClustersAnalyzed',
                'totalOffersAnalyzed',
                'totalMerchantsAnalyzed',
                'genuineDealCount',
                'fakeSaleTrapCount',
                'priceSpreadCount',
                'categoryCount',
              ],
              properties: {
                totalClustersAnalyzed: { type: 'integer', minimum: 0 },
                totalOffersAnalyzed: { type: 'integer', minimum: 0 },
                totalMerchantsAnalyzed: { type: 'integer', minimum: 0 },
                genuineDealCount: { type: 'integer', minimum: 0 },
                fakeSaleTrapCount: { type: 'integer', minimum: 0 },
                priceSpreadCount: { type: 'integer', minimum: 0 },
                categoryCount: { type: 'integer', minimum: 0 },
              },
            },
            categoryCounts: {
              type: 'array',
              items: { $ref: '#/components/schemas/AiDigestCategoryCount' },
            },
            genuineDeals: {
              type: 'array',
              items: { $ref: '#/components/schemas/AiDigestDealItem' },
            },
            fakeSaleTraps: {
              type: 'array',
              items: { $ref: '#/components/schemas/AiDigestDealItem' },
            },
            priceSpreadLeaders: {
              type: 'array',
              items: { $ref: '#/components/schemas/AiDigestSpreadItem' },
            },
          },
        },
        AiDailyShortBeat: {
          type: 'object',
          required: ['timeRange', 'text'],
          properties: {
            timeRange: { type: 'string', maxLength: 16, example: '0-5s' },
            text: { type: 'string', maxLength: 220 },
          },
        },
        AiDailyShortScript: {
          type: 'object',
          required: [
            'id',
            'verdictType',
            'durationSec',
            'title',
            'hook',
            'beats',
            'cta',
            'hashtags',
            'productSlug',
            'canonicalUrl',
            'observedAt',
          ],
          properties: {
            id: { type: 'string', maxLength: 180 },
            verdictType: {
              type: 'string',
              enum: ['real_deal', 'fake_sale_alert', 'price_check'],
            },
            durationSec: { type: 'integer', minimum: 30, maximum: 45 },
            title: { type: 'string', maxLength: 120 },
            hook: { type: 'string', maxLength: 180 },
            beats: {
              type: 'array',
              items: { $ref: '#/components/schemas/AiDailyShortBeat' },
            },
            cta: { type: 'string', maxLength: 160 },
            hashtags: {
              type: 'array',
              maxItems: 6,
              items: { type: 'string', maxLength: 32 },
            },
            productSlug: { type: 'string', maxLength: 160 },
            canonicalUrl: { type: 'string', format: 'uri' },
            observedAt: { type: ['string', 'null'], format: 'date-time' },
          },
        },
        AiDailyShortsPack: {
          type: 'object',
          required: [
            'schemaVersion',
            'format',
            'locale',
            'generatedAt',
            'ratingScale',
            'comparisonScope',
            'canonicalUrl',
            'scripts',
          ],
          properties: {
            schemaVersion: { type: 'string', enum: ['1.0'], example: '1.0' },
            format: { type: 'string', enum: ['shorts'] },
            locale: { type: 'string', enum: ['vi', 'en'] },
            generatedAt: {
              type: ['string', 'null'],
              format: 'date-time',
              description:
                'ISO-8601 timestamp when the underlying radar snapshot was generated, or null when unavailable.',
            },
            ratingScale: { type: 'string', enum: ['5-star'] },
            comparisonScope: {
              type: 'string',
              enum: ['current_market_offers'],
            },
            canonicalUrl: { type: 'string', format: 'uri' },
            scripts: {
              type: 'array',
              maxItems: 20,
              description:
                'Short-form video/post scripts capped in total by the `limit` query parameter (1 to 20).',
              items: { $ref: '#/components/schemas/AiDailyShortScript' },
            },
          },
        },
      },
    },
  };
}

/**
 * The OpenAPI document, including the Item model's parameters, fields and schemas (DOS/Rate#1158).
 */
export function buildRateOpenApiSpec(
  ...args: Parameters<typeof buildBaseRateOpenApiSpec>
): RateOpenApiDocument {
  const spec = buildBaseRateOpenApiSpec(...args);
  return withAgentDiscoveryOpenApiMetadata(withItemModelDocs(spec));
}

const NON_PUBLIC_RATE_LIMIT_200_PATHS = new Set<string>([
  '/api/v1/rate/places/{id}/google-photos',
  '/api/v1/rate/assistant/sessions',
]);

/**
 * Public agent GET paths listed in `PUBLIC_API_ENDPOINTS` whose route handlers
 * do not yet emit the `X-Rate-Data-Freshness` response header at runtime.
 * Every public agent GET route now emits `X-Rate-Data-Freshness` (DOS/Rate#6246).
 */
const UNINSTRUMENTED_FRESHNESS_GET_PATHS = new Set<string>();

const FRESHNESS_HEADER_PUBLIC_GET_PATHS = new Set<string>([
  ...PUBLIC_API_ENDPOINTS.map((endpoint) =>
    endpoint.replace(/\[([^\]]+)\]/g, '{$1}')
  ).filter((pathKey) => !UNINSTRUMENTED_FRESHNESS_GET_PATHS.has(pathKey)),
  '/api/v1/rate/openapi.json',
]);

/**
 * Ensures public GET endpoints advertise RFC RateLimit-* headers and
 * `X-Rate-Data-Freshness` (where emitted at runtime) on 200 responses, and
 * every JSON 2xx response schema declares explicit `required` keys so OpenAPI
 * response-schema coverage stays strictly typed (> 90%).
 */
function withAgentDiscoveryOpenApiMetadata(
  spec: RateOpenApiDocument
): RateOpenApiDocument {
  for (const [pathKey, pathItem] of Object.entries(spec.paths)) {
    for (const [method, op] of Object.entries(pathItem)) {
      if (!op || typeof op !== 'object' || !op.responses) continue;
      const isPublicGet =
        method === 'get' && (!op.security || op.security.length === 0);

      for (const [status, response] of Object.entries(op.responses)) {
        if (!status.startsWith('2')) continue;
        const jsonSchema = response.content?.['application/json']?.schema;
        if (
          jsonSchema &&
          typeof jsonSchema === 'object' &&
          !('$ref' in jsonSchema) &&
          jsonSchema.type === 'object' &&
          typeof jsonSchema.properties === 'object' &&
          jsonSchema.properties !== null &&
          !Array.isArray(jsonSchema.required)
        ) {
          const props = jsonSchema.properties as Record<string, unknown>;
          const inferredRequired: string[] = [];
          if (Object.prototype.hasOwnProperty.call(props, 'ok')) {
            inferredRequired.push('ok');
          }
          if (inferredRequired.length > 0) {
            setOwnProperty(jsonSchema, 'required', inferredRequired);
          }
        }

        if (isPublicGet && status === '200') {
          const needsRateLimit =
            Boolean(jsonSchema) &&
            !NON_PUBLIC_RATE_LIMIT_200_PATHS.has(pathKey);
          const needsFreshness = FRESHNESS_HEADER_PUBLIC_GET_PATHS.has(pathKey);
          if (needsRateLimit || needsFreshness) {
            const existingHeaders = response.headers ?? {};
            const mergedHeaders: Record<
              string,
              {
                description: string;
                schema: { type: string; example?: string | number };
              }
            > = { ...existingHeaders };
            if (needsRateLimit) {
              for (const [headerName, headerDoc] of Object.entries(
                PUBLIC_RATE_LIMIT_RESPONSE_HEADERS
              )) {
                if (
                  !Object.prototype.hasOwnProperty.call(
                    mergedHeaders,
                    headerName
                  )
                ) {
                  setOwnProperty(mergedHeaders, headerName, headerDoc);
                }
              }
            }
            if (
              needsFreshness &&
              !Object.prototype.hasOwnProperty.call(
                mergedHeaders,
                DATA_FRESHNESS_HEADER
              )
            ) {
              setOwnProperty(
                mergedHeaders,
                DATA_FRESHNESS_HEADER,
                RATE_DATA_FRESHNESS_HEADER_SPEC
              );
            }
            setOwnProperty(response, 'headers', mergedHeaders);
          }
        }
      }
    }
  }
  return spec;
}

type JsonObject = Record<string, unknown>;

const responseSchema = (
  op: OpenApiOperation | undefined
): JsonObject | null => {
  const responses = ownRecordProp(op, 'responses');
  const ok = ownRecordProp(responses, '200');
  const content = ownRecordProp(ok, 'content');
  const json = ownRecordProp(content, 'application/json');
  const schema = ownRecordProp(json, 'schema');
  return typeof schema === 'object' && schema !== null
    ? (schema as JsonObject)
    : null;
};

const propertiesOf = (schema: JsonObject | null): JsonObject | null => {
  const props = ownRecordProp(schema, 'properties');
  return typeof props === 'object' && props !== null
    ? (props as JsonObject)
    : null;
};

/** Adds the Item model's API v1 surface to the document (design doc 5.2). */
function withItemModelDocs(spec: RateOpenApiDocument): RateOpenApiDocument {
  const listPath = ownRecordProp(spec.paths, '/api/v1/rate/products');
  const list = ownRecordProp(listPath, 'get') as OpenApiOperation | undefined;
  if (list) {
    const existingParams = ownRecordProp(list, 'parameters');
    const params = Array.isArray(existingParams)
      ? [...(existingParams as OpenApiParameter[])]
      : [];
    const at = params.findIndex((p) => p.name === 'sort');
    params.splice(at < 0 ? params.length : at, 0, {
      name: 'group',
      in: 'query',
      description:
        'Set to `item` to list Items (one row per product line, with its size variants) instead of variants. Takes `category`, `brands`, `q`, `minPrice`, `maxPrice` (on the Item "from" price) and the price, merchant and newest sorts; spec filters and `rating_desc` answer 400. The default stays `variant`.',
      schema: { type: 'string', enum: ['variant', 'item'], default: 'variant' },
    });
    setOwnProperty(list, 'parameters', params);
    const ok = ownRecordProp(list.responses, '200') as
      OpenApiResponse | undefined;
    if (ok) {
      setOwnProperty(
        ok,
        'description',
        `${ok.description} With \`group=item\`: \`group\` is \`item\` and \`data\` holds \`RateItem\` rows, each with \`variants\` (\`RateItemVariant[]\`).`
      );
    }
  }

  const detailPath = ownRecordProp(spec.paths, '/api/v1/rate/products/{slug}');
  const detail = ownRecordProp(detailPath, 'get') as
    OpenApiOperation | undefined;
  if (detail) {
    const existingDetailParams = ownRecordProp(detail, 'parameters');
    const detailParams = Array.isArray(existingDetailParams)
      ? [...(existingDetailParams as OpenApiParameter[])]
      : [];
    const slug = detailParams.find((p) => p.name === 'slug');
    if (slug) {
      setOwnProperty(
        slug,
        'description',
        'Product slug (e.g. apple-iphone-16-128gb) or Item slug (e.g. apple-iphone-16).'
      );
    }
    setOwnProperty(detail, 'parameters', [
      ...detailParams,
      {
        name: 'v',
        in: 'query',
        description:
          'The variant key to answer with (e.g. `256gb`). Without it, an old variant slug answers its own size and an Item slug its default variant.',
        schema: { type: 'string' },
      },
    ]);
    const detailDataSchema = ownRecordProp(
      propertiesOf(responseSchema(detail)),
      'data'
    );
    const data = propertiesOf(
      typeof detailDataSchema === 'object' && detailDataSchema !== null
        ? (detailDataSchema as JsonObject)
        : null
    );
    if (data) {
      const product = ownRecordProp(data, 'product') as JsonObject | undefined;
      if (product) {
        setOwnProperty(
          product,
          'description',
          "The selected variant (`?v=`, the slug's own size, else the Item's default)."
        );
      }
      setOwnProperty(data, 'item', { $ref: '#/components/schemas/RateItem' });
      setOwnProperty(data, 'variants', {
        type: 'array',
        description: 'Every published size of the Item.',
        items: { $ref: '#/components/schemas/RateItemVariant' },
      });
      setOwnProperty(data, 'selected_variant', {
        type: 'string',
        description: 'The variant key `product` is.',
      });
      setOwnProperty(data, 'unknown_variant_offers', {
        type: 'array',
        description:
          'Offers of the Item whose listing states no size, in the same shape as `offers`. They never feed a variant price.',
        items: { $ref: '#/components/schemas/MerchantOffer' },
      });
    }
  }

  const reviewsPath = ownRecordProp(spec.paths, '/api/v1/rate/reviews');
  const reviews = ownRecordProp(reviewsPath, 'get') as
    OpenApiOperation | undefined;
  if (reviews) {
    const existingReviewsParams = ownRecordProp(reviews, 'parameters');
    const params = Array.isArray(existingReviewsParams)
      ? [...(existingReviewsParams as OpenApiParameter[])]
      : [];
    const slug = params.find((p) => p.name === 'slug');
    if (slug) {
      setOwnProperty(
        slug,
        'description',
        'Master product slug (e.g. apple-iphone-16-128gb) or Item slug (e.g. apple-iphone-16).'
      );
    }
    const slugAt = params.findIndex((p) => p.name === 'slug');
    params.splice(slugAt < 0 ? params.length : slugAt + 1, 0, {
      name: 'v',
      in: 'query',
      required: false,
      description:
        'Optional variant size slug (`variant_key`, e.g. `256gb`) when resolving `slug`. Without it, an old variant slug answers its own size and an Item slug answers its default variant. Ignored when `masterProductId` is provided.',
      schema: { type: 'string' },
    });
    setOwnProperty(reviews, 'parameters', params);
  }

  const lookupPath = ownRecordProp(spec.paths, '/api/v1/rate/extension/lookup');
  const lookup = ownRecordProp(lookupPath, 'get') as
    OpenApiOperation | undefined;
  // The lookup fields sit under `data`, as the route answers them.
  const lookupDataSchema = ownRecordProp(
    propertiesOf(responseSchema(lookup)),
    'data'
  );
  const lookupProps = propertiesOf(
    typeof lookupDataSchema === 'object' && lookupDataSchema !== null
      ? (lookupDataSchema as JsonObject)
      : null
  );
  if (lookupProps) {
    setOwnProperty(lookupProps, 'item', {
      $ref: '#/components/schemas/RateItem',
    });
    setOwnProperty(lookupProps, 'selectedVariant', {
      type: ['string', 'null'],
      description:
        "The variant key of the size the listing or page states, or of the Item's only variant; null when it is not known (`matchStatus` is then `ambiguous_variant` when the Item has several sizes). `variantCandidates` lists the Item's sized variants, empty for a category without storage.",
    });
  }

  setOwnProperty(spec.components.schemas, 'ItemSizePanelData', {
    type: 'object',
    description:
      'On-demand variant size panel payload returned by GET /api/v1/rate/item-size/{slug}.',
    required: [
      'product',
      'offers',
      'priceHistory',
      'radarSignal',
      'stats',
      'saleState',
      'saleStateKey',
    ],
    properties: {
      product: {
        type: 'object',
        required: ['id', 'slug', 'name', 'brand', 'model_key', 'image'],
        properties: {
          id: { type: 'string', format: 'uuid' },
          slug: { type: 'string' },
          name: { type: 'string' },
          display_name: DISPLAY_NAME_SCHEMA,
          display_names: {
            type: 'object',
            additionalProperties: { type: 'string' },
          },
          brand: { type: 'string' },
          model_key: { type: 'string' },
          image: { type: ['string', 'null'] },
        },
      },
      offers: {
        type: 'array',
        items: { $ref: '#/components/schemas/MerchantOffer' },
      },
      priceHistory: {
        $ref: '#/components/schemas/MasterProductPriceHistorySummary',
      },
      radarSignal: RADAR_DETAIL_REF,
      stats: {
        type: 'object',
        required: ['minPrice', 'maxPrice', 'sellerCount'],
        properties: {
          minPrice: { type: 'number' },
          maxPrice: { type: 'number' },
          sellerCount: { type: 'integer' },
        },
      },
      saleState: { $ref: '#/components/schemas/ProductSaleState' },
      saleStateKey: { type: ['string', 'null'] },
    },
  });
  setOwnProperty(spec.components.schemas, 'ExtensionObservationV1', {
    type: 'object',
    additionalProperties: false,
    description:
      'Strict ExtensionObservation v1 snapshot validated by parseExtensionObservationV1 before quarantine storage.',
    required: [
      'schema_version',
      'marketplace',
      'listing_url',
      'external_item_id',
      'external_shop_id',
      'sku_id',
      'variant_label',
      'price_vnd',
      'list_price_vnd',
      'stock_state',
      'stock_qty',
      'observed_at',
      'extractor',
    ],
    properties: {
      schema_version: { type: 'integer', enum: [1] },
      marketplace: { $ref: '#/components/schemas/SupportedEcommercePlatform' },
      listing_url: {
        type: 'string',
        format: 'uri',
        maxLength: EXTENSION_OBSERVATION_LIMITS.urlMax,
        description:
          'HTTPS listing URL on a host belonging to `marketplace`, without query, fragment, semicolon, whitespace, or userinfo.',
      },
      external_item_id: {
        type: 'string',
        minLength: 1,
        maxLength: EXTENSION_OBSERVATION_LIMITS.itemIdMax,
        pattern: '^[A-Za-z0-9_.-]+$',
      },
      external_shop_id: {
        type: ['string', 'null'],
        minLength: 1,
        maxLength: EXTENSION_OBSERVATION_LIMITS.idMax,
        pattern: '^[A-Za-z0-9_.-]+$',
      },
      sku_id: {
        type: ['string', 'null'],
        minLength: 1,
        maxLength: EXTENSION_OBSERVATION_LIMITS.idMax,
        pattern: '^[A-Za-z0-9_.-]+$',
      },
      variant_label: {
        type: ['string', 'null'],
        minLength: 1,
        maxLength: EXTENSION_OBSERVATION_LIMITS.variantMax,
      },
      price_vnd: {
        type: 'integer',
        minimum: EXTENSION_OBSERVATION_LIMITS.priceMin,
        maximum: EXTENSION_OBSERVATION_LIMITS.priceMax,
      },
      list_price_vnd: {
        type: ['integer', 'null'],
        minimum: EXTENSION_OBSERVATION_LIMITS.priceMin,
        maximum: EXTENSION_OBSERVATION_LIMITS.priceMax,
        description:
          'Optional strikethrough price in VND; must be >= `price_vnd` when non-null.',
      },
      stock_state: {
        type: 'string',
        enum: [...EXTENSION_STOCK_STATES],
      },
      stock_qty: {
        type: ['integer', 'null'],
        minimum: 0,
        maximum: EXTENSION_OBSERVATION_LIMITS.stockQtyMax,
      },
      observed_at: {
        type: 'string',
        format: 'date-time',
        description:
          'ISO 8601 timestamp with timezone offset (within the past 24 hours and at most 10 minutes ahead of server time).',
      },
      extractor: {
        type: 'object',
        additionalProperties: false,
        required: ['source', 'extension_version'],
        properties: {
          source: {
            type: 'string',
            enum: [...EXTENSION_EXTRACTOR_SOURCES],
          },
          extension_version: {
            type: 'string',
            minLength: 1,
            maxLength: EXTENSION_OBSERVATION_LIMITS.extensionVersionMax,
            pattern: '^[0-9A-Za-z.+-]+$',
          },
        },
      },
    },
  });
  setOwnProperty(spec.components.schemas, 'RateItem', {
    type: 'object',
    description:
      'A product line across its sizes. Prices are "from" prices over its published variants; counts include listings with no stated size.',
    properties: {
      id: { type: 'string', format: 'uuid' },
      item_key: { type: 'string', example: 'apple:iphone-16' },
      slug: { type: 'string', example: 'apple-iphone-16' },
      name: { type: 'string' },
      display_name: DISPLAY_NAME_SCHEMA,
      brand: { type: 'string' },
      model: { type: 'string' },
      category_id: { type: ['string', 'null'], format: 'uuid' },
      min_price: { type: 'number' },
      max_price: { type: 'number' },
      price_variant_count: { type: 'integer' },
      merchant_count: { type: 'integer' },
      listing_count: { type: 'integer' },
      unknown_variant_listing_count: { type: 'integer' },
    },
  });
  setOwnProperty(spec.components.schemas, 'RateItemVariant', {
    type: 'object',
    description: 'One size of an Item.',
    properties: {
      id: { type: 'string', format: 'uuid' },
      slug: { type: 'string', example: 'apple-iphone-16-256gb' },
      name: { type: 'string' },
      variant_key: { type: 'string', example: '256gb' },
      variant_name: { type: ['string', 'null'] },
      storage_gb: { type: ['integer', 'null'] },
      min_price: { type: 'number' },
      max_price: { type: 'number' },
      merchant_count: { type: 'integer' },
    },
  });
  setOwnProperty(spec.components.schemas, 'ChainBranchSummary', {
    type: 'object',
    description:
      'Published Place branch summary linked via `part_of_chain` to a `chains` or `banks` Item.',
    required: [
      'item_id',
      'slug',
      'name',
      'category_slug',
      'thumbnail_url',
      'rating_score',
      'user_rating_weighted',
      'authentic_review_count',
      'expert_rating',
      'expert_source_count',
      'address',
      'province_code',
      'district_code',
      'price_min',
      'price_max',
      'price_tier',
      'price_unit',
      'opening_hours',
      'phone',
      'star_rating',
    ],
    properties: {
      item_id: { type: 'string', format: 'uuid' },
      slug: { type: 'string' },
      name: { type: 'string' },
      display_name: DISPLAY_NAME_SCHEMA,
      category_slug: { type: ['string', 'null'] },
      thumbnail_url: { type: ['string', 'null'] },
      rating_score: { type: ['number', 'null'], minimum: 0, maximum: 5 },
      user_rating_weighted: {
        type: ['number', 'null'],
        minimum: 0,
        maximum: 5,
      },
      authentic_review_count: { type: 'integer', minimum: 0 },
      expert_rating: {
        type: ['number', 'null'],
        minimum: 0,
        maximum: 10,
        description:
          'Stored expert rating on a 0-10 scale (`null` when absent). UI surfaces display 5-star ratings.',
      },
      expert_score_origin: EXPERT_SCORE_ORIGIN_SCHEMA,
      expert_source_count: { type: 'integer', minimum: 0 },
      address: { type: ['string', 'null'] },
      province_code: { type: ['string', 'null'] },
      district_code: { type: ['string', 'null'] },
      price_min: { type: ['number', 'null'] },
      price_max: { type: ['number', 'null'] },
      price_tier: { type: ['string', 'null'] },
      price_unit: { type: ['string', 'null'] },
      opening_hours: { type: ['string', 'null'] },
      phone: { type: ['string', 'null'] },
      star_rating: { type: ['number', 'null'], minimum: 0, maximum: 5 },
    },
  });
  setOwnProperty(spec.components.schemas, 'ChainBranchesPayload', {
    type: 'object',
    description:
      'Paginated chain or bank branch directory payload returned under `data` by GET /api/v1/rate/chains/{slug}/branches.',
    required: [
      'total',
      'filtered_total',
      'limit',
      'offset',
      'provinces',
      'districts',
      'branches',
    ],
    properties: {
      total: { type: 'integer', minimum: 0 },
      filtered_total: { type: 'integer', minimum: 0 },
      limit: { type: 'integer', minimum: 1, maximum: 100 },
      offset: { type: 'integer', minimum: 0 },
      provinces: {
        type: 'array',
        items: {
          type: 'object',
          required: ['code', 'count'],
          properties: {
            code: { type: 'string' },
            count: { type: 'integer', minimum: 0 },
          },
        },
      },
      districts: {
        type: 'array',
        items: {
          type: 'object',
          required: ['code', 'province_code', 'count'],
          properties: {
            code: { type: 'string' },
            province_code: { type: 'string' },
            count: { type: 'integer', minimum: 0 },
          },
        },
      },
      branches: {
        type: 'array',
        items: { $ref: '#/components/schemas/ChainBranchSummary' },
      },
    },
  });
  setOwnProperty(spec.components.schemas, 'ShoppingIntentCriteria', {
    type: 'object',
    description:
      'Deterministic shopping intent criteria parsed from natural language or adjusted via interactive criteria chips.',
    required: [
      'categorySlug',
      'minPriceVnd',
      'maxPriceVnd',
      'minRamGb',
      'minStorageGb',
      'brands',
      'trustedMerchantsOnly',
      'genuineDealsOnly',
      'minStars5',
      'keywords',
    ],
    properties: {
      categorySlug: {
        type: ['string', 'null'],
        enum: [...DEAL_CATEGORY_SLUGS, null],
      },
      minPriceVnd: {
        type: ['integer', 'null'],
        minimum: 1000,
        maximum: MAX_VALID_VND_PRICE,
      },
      maxPriceVnd: {
        type: ['integer', 'null'],
        minimum: 1000,
        maximum: MAX_VALID_VND_PRICE,
      },
      minRamGb: {
        type: ['integer', 'null'],
        minimum: 1,
        maximum: 2048,
      },
      minStorageGb: {
        type: ['integer', 'null'],
        minimum: 1,
        maximum: 65536,
      },
      brands: {
        type: 'array',
        maxItems: 5,
        items: { type: 'string', maxLength: 40 },
      },
      trustedMerchantsOnly: { type: 'boolean' },
      genuineDealsOnly: { type: 'boolean' },
      minStars5: {
        type: ['number', 'null'],
        minimum: 0.1,
        maximum: 5,
        description:
          'Minimum product rating strictly on the 5-star scale (`0.1..5.0`), or `null` when unspecified.',
      },
      keywords: {
        type: 'array',
        maxItems: 8,
        items: { type: 'string', maxLength: 40 },
      },
    },
  });
  setOwnProperty(spec.components.schemas, 'ShoppingIntentCriteriaInput', {
    type: 'object',
    minProperties: 1,
    description:
      'Partial or complete shopping intent criteria accepted by `POST /api/v1/rate/watchlist/intent-match` (at least one active filter field must be set).',
    anyOf: [
      {
        required: ['categorySlug'],
        properties: { categorySlug: { type: 'string' } },
      },
      {
        required: ['minPriceVnd'],
        properties: { minPriceVnd: { type: 'integer' } },
      },
      {
        required: ['maxPriceVnd'],
        properties: { maxPriceVnd: { type: 'integer' } },
      },
      {
        required: ['minRamGb'],
        properties: { minRamGb: { type: 'integer' } },
      },
      {
        required: ['minStorageGb'],
        properties: { minStorageGb: { type: 'integer' } },
      },
      {
        required: ['minStars5'],
        properties: { minStars5: { type: 'number' } },
      },
      {
        required: ['trustedMerchantsOnly'],
        properties: {
          trustedMerchantsOnly: { type: 'boolean', enum: [true] },
        },
      },
      {
        required: ['genuineDealsOnly'],
        properties: {
          genuineDealsOnly: { type: 'boolean', enum: [true] },
        },
      },
      {
        required: ['brands'],
        properties: {
          brands: {
            type: 'array',
            minItems: 1,
            items: { type: 'string', maxLength: 40 },
          },
        },
      },
      {
        required: ['keywords'],
        properties: {
          keywords: {
            type: 'array',
            minItems: 1,
            items: { type: 'string', maxLength: 40 },
          },
        },
      },
    ],
    properties: {
      categorySlug: {
        type: ['string', 'null'],
        enum: [...DEAL_CATEGORY_SLUGS, null],
      },
      minPriceVnd: {
        type: ['integer', 'null'],
        minimum: 1000,
        maximum: MAX_VALID_VND_PRICE,
      },
      maxPriceVnd: {
        type: ['integer', 'null'],
        minimum: 1000,
        maximum: MAX_VALID_VND_PRICE,
      },
      minRamGb: {
        type: ['integer', 'null'],
        minimum: 1,
        maximum: 2048,
      },
      minStorageGb: {
        type: ['integer', 'null'],
        minimum: 1,
        maximum: 65536,
      },
      brands: {
        type: 'array',
        maxItems: 5,
        items: { type: 'string', maxLength: 40 },
      },
      trustedMerchantsOnly: { type: 'boolean' },
      genuineDealsOnly: { type: 'boolean' },
      minStars5: {
        type: ['number', 'null'],
        minimum: 0.1,
        maximum: 5,
        description:
          'Minimum product rating strictly on the 5-star scale (`0.1..5.0`), or `null` when unspecified.',
      },
      keywords: {
        type: 'array',
        maxItems: 8,
        items: { type: 'string', maxLength: 40 },
      },
    },
  });
  setOwnProperty(spec.components.schemas, 'ShoppingIntentSummaryChip', {
    type: 'object',
    description: 'Localized summary chip representing one active criterion.',
    required: ['key', 'kind', 'label'],
    properties: {
      key: { type: 'string' },
      kind: {
        type: 'string',
        enum: [
          'category',
          'budget',
          'ram',
          'storage',
          'brand',
          'trusted',
          'deal',
          'rating',
          'keyword',
        ],
      },
      label: { type: 'string' },
    },
  });
  setOwnProperty(spec.components.schemas, 'ShoppingIntentBestOffer', {
    type: 'object',
    description:
      'Lowest verified in-stock marketplace or retailer offer matching the intent criteria.',
    required: [
      'id',
      'platform',
      'merchantName',
      'priceVnd',
      'originalPriceVnd',
      'isOfficialMall',
      'isTrustedMerchant',
      'verifiedSafe',
      'trustScore',
      'url',
    ],
    properties: {
      id: { type: 'string' },
      platform: { type: 'string' },
      merchantName: { type: 'string' },
      priceVnd: { type: 'integer', minimum: 1, maximum: MAX_VALID_VND_PRICE },
      originalPriceVnd: { type: ['integer', 'null'] },
      isOfficialMall: { type: 'boolean' },
      isTrustedMerchant: { type: 'boolean' },
      verifiedSafe: { type: 'boolean' },
      baitPriceWarning: { type: 'boolean' },
      trustScore: { type: ['number', 'null'], minimum: 0, maximum: 100 },
      url: { type: 'string' },
    },
  });
  setOwnProperty(spec.components.schemas, 'ShoppingIntentMatchItem', {
    type: 'object',
    description:
      'Ranked catalog product match with 5-star ratings, merchant trust signals, and Deal Radar verdict.',
    required: [
      'masterProductId',
      'slug',
      'name',
      'displayName',
      'brand',
      'categorySlug',
      'productHref',
      'imageUrl',
      'currency',
      'lowestVerifiedPriceVnd',
      'maxPriceVnd',
      'ramGb',
      'storageGb',
      'ratingStars5',
      'buyerStars5',
      'reviewCount',
      'expertStars5',
      'merchantCount',
      'platformCount',
      'bestOffer',
      'dealVerdict',
      'savingsVsMedianPct',
      'savingsVsMedianVnd',
      'matchedTags',
      'matchScore',
      'observedAt',
    ],
    properties: {
      masterProductId: { type: 'string' },
      slug: { type: 'string' },
      name: { type: 'string' },
      displayName: DISPLAY_NAME_SCHEMA,
      brand: { type: 'string' },
      categorySlug: {
        type: 'string',
      },
      productHref: { type: 'string' },
      imageUrl: { type: ['string', 'null'] },
      currency: PRICE_CURRENCY_SCHEMA,
      lowestVerifiedPriceVnd: {
        type: 'number',
        minimum: 1,
        maximum: MAX_VALID_VND_PRICE,
      },
      maxPriceVnd: {
        type: 'number',
        minimum: 1,
        maximum: MAX_VALID_VND_PRICE,
      },
      ramGb: { type: ['integer', 'null'] },
      storageGb: { type: ['integer', 'null'] },
      ratingStars5: {
        type: ['number', 'null'],
        minimum: 0,
        maximum: 5,
        description: 'Effective 5-star product rating (`0..5`).',
      },
      buyerStars5: {
        type: ['number', 'null'],
        minimum: 0,
        maximum: 5,
        description: 'Authentic buyer 5-star rating (`0..5`).',
      },
      reviewCount: { type: ['integer', 'null'], minimum: 0 },
      expertStars5: {
        type: ['number', 'null'],
        minimum: 0,
        maximum: 5,
        description:
          'Expert consensus or automated benchmark rating converted to 5-star scale (`0..5`).',
      },
      expertScoreOrigin: {
        type: ['string', 'null'],
        enum: ['external_expert', 'automated_benchmark', 'mixed', null],
        description:
          'Provenance of `expertStars5` (`external_expert`, `automated_benchmark` for Rate first-party telemetry benchmarks, or `mixed`).',
      },
      merchantCount: { type: 'integer', minimum: 0 },
      platformCount: { type: 'integer', minimum: 0 },
      bestOffer: {
        anyOf: [
          { $ref: '#/components/schemas/ShoppingIntentBestOffer' },
          { type: 'null' },
        ],
      },
      dealVerdict: {
        type: 'string',
        enum: ['all_time_low', 'genuine_deal', 'fake_sale_trap', 'none'],
        description:
          'Current multi-store market verdict for the selected offer (`all_time_low` indicates the lowest current offer across 3+ active stores at least 2% below market median).',
      },
      savingsVsMedianPct: { type: ['number', 'null'] },
      savingsVsMedianVnd: { type: ['number', 'null'] },
      matchedTags: {
        type: 'array',
        items: { type: 'string' },
      },
      matchScore: { type: 'integer', minimum: 1, maximum: 100 },
      observedAt: { type: ['string', 'null'] },
    },
  });
  setOwnProperty(spec.components.schemas, 'ShoppingIntentCheckItemInput', {
    type: 'object',
    description:
      'One saved shopping intent entry in a batch intent-check request.',
    required: ['criteria'],
    properties: {
      id: {
        type: 'string',
        minLength: 1,
        maxLength: 64,
        pattern: '^[a-zA-Z0-9._:-]{1,64}$',
        description:
          'Client-saved shopping intent identifier echoed back in `results[].id`.',
      },
      criteria: {
        $ref: '#/components/schemas/ShoppingIntentCriteriaInput',
      },
    },
  });
  setOwnProperty(spec.components.schemas, 'ShoppingIntentCheckResultItem', {
    type: 'object',
    description:
      'Batch match result and deterministic deal signature for one saved shopping intent.',
    required: [
      'id',
      'criteria',
      'summaryChips',
      'totalCandidatesScanned',
      'count',
      'matches',
      'dealSignature',
      'freshness',
    ],
    properties: {
      id: { type: 'string' },
      criteria: {
        $ref: '#/components/schemas/ShoppingIntentCriteria',
      },
      summaryChips: {
        type: 'array',
        items: {
          $ref: '#/components/schemas/ShoppingIntentSummaryChip',
        },
      },
      totalCandidatesScanned: {
        type: 'integer',
        minimum: 0,
      },
      count: {
        type: 'integer',
        minimum: 0,
      },
      matches: {
        type: 'array',
        items: {
          $ref: '#/components/schemas/ShoppingIntentMatchItem',
        },
      },
      dealSignature: {
        type: 'string',
        pattern: '^v1:[0-9a-f]{24}$',
        description:
          'Deterministic SHA-256 digest (`v1:<24-hex>`) over matched product IDs, lowest verified prices, and Deal Radar verdicts.',
      },
      freshness: {
        type: 'string',
      },
    },
  });
  return spec;
}
