import { z } from 'zod';
import {
  isExplicitServiceModelKey,
  MAX_MODEL_KEY_LENGTH,
} from '../rules/model-key.js';
import { MAX_VALID_VND_PRICE } from '../rules/price-limits.js';
import {
  CUSTOM_FIELD_KEY_RE,
  MAX_CUSTOM_FIELD_ABS_NUMBER,
  MAX_CUSTOM_FIELD_KEY_LENGTH,
  MAX_CUSTOM_FIELD_LIST_ITEM_LENGTH,
  MAX_CUSTOM_FIELD_LIST_ITEMS,
  MAX_CUSTOM_FIELD_STRING_LENGTH,
  MAX_CUSTOM_FIELDS,
} from '../rules/custom-fields.js';
import {
  hardenArraySchema,
  hardenObjectSchema,
  hardenRecordSchema,
  hardenRevokedProxySchema,
  hardenStringSchema,
  hasNoLoneSurrogates,
  HttpUrlSchema,
  safeUnknownRecordSchema,
  StatusSchema,
  stripLoneSurrogates,
} from './common.schema.js';

/**
 * 10 Field Groups Specifications for Devices (PhoneArena + GSMArena unified schema)
 * Supports Phones, Tablets, Laptops, Wearables
 */

export const AvailabilitySchema = hardenObjectSchema(
  z.object({
    announced: z.string().max(500).refine(hasNoLoneSurrogates).optional(),
    status: z.string().max(500).refine(hasNoLoneSurrogates).optional(),
    prices_msrp: z.string().max(500).refine(hasNoLoneSurrogates).optional(),
  }),
  32
);

export const DesignSchema = hardenObjectSchema(
  z.object({
    dimensions: z.string().max(500).refine(hasNoLoneSurrogates).optional(),
    weight_g: z.number().finite().positive().max(25000).optional(),
    materials: z.string().max(500).refine(hasNoLoneSurrogates).optional(),
    build: z.string().max(500).refine(hasNoLoneSurrogates).optional(),
    resistance: z.string().max(500).refine(hasNoLoneSurrogates).optional(),
    biometrics: z.string().max(500).refine(hasNoLoneSurrogates).optional(),
    keys: z.string().max(500).refine(hasNoLoneSurrogates).optional(),
    colors: hardenArraySchema(
      z.array(z.string().max(80).refine(hasNoLoneSurrogates)).max(50),
      50
    ).optional(),
  }),
  32
);

export const DisplaySchema = hardenObjectSchema(
  z.object({
    size_inch: z.number().finite().positive().max(120).optional(),
    type: z.string().max(500).refine(hasNoLoneSurrogates).optional(),
    resolution: z.string().max(500).refine(hasNoLoneSurrogates).optional(),
    refresh_rate_hz: z.number().finite().positive().max(1000).optional(),
    ppi: z.number().finite().positive().max(5000).optional(),
    protection: z.string().max(500).refine(hasNoLoneSurrogates).optional(),
    features: z.string().max(500).refine(hasNoLoneSurrogates).optional(),
  }),
  32
);

export const HardwareSchema = hardenObjectSchema(
  z.object({
    chipset: z.string().max(500).refine(hasNoLoneSurrogates).optional(),
    cpu: z.string().max(500).refine(hasNoLoneSurrogates).optional(),
    gpu: z.string().max(500).refine(hasNoLoneSurrogates).optional(),
    ram_gb: z.number().finite().positive().max(2048).optional(),
    storage_gb: z.number().finite().positive().max(65536).optional(),
    storage_expansion: z
      .string()
      .max(500)
      .refine(hasNoLoneSurrogates)
      .optional(),
    os: z.string().max(500).refine(hasNoLoneSurrogates).optional(),
  }),
  32
);

export const BatterySchema = hardenObjectSchema(
  z.object({
    capacity_mah: z.number().finite().positive().max(500000).optional(),
    type: z.string().max(500).refine(hasNoLoneSurrogates).optional(),
    charging: z.string().max(500).refine(hasNoLoneSurrogates).optional(),
    fast_charging_w: z.number().finite().nonnegative().max(1000).optional(),
    reverse_charging: z
      .union([z.boolean(), z.string().max(500).refine(hasNoLoneSurrogates)])
      .optional(),
  }),
  32
);

export const CameraSchema = hardenObjectSchema(
  z.object({
    rear_setup: z.string().max(500).refine(hasNoLoneSurrogates).optional(),
    main_camera: z.string().max(500).refine(hasNoLoneSurrogates).optional(),
    second_camera: z.string().max(500).refine(hasNoLoneSurrogates).optional(),
    third_camera: z.string().max(500).refine(hasNoLoneSurrogates).optional(),
    fourth_camera: z.string().max(500).refine(hasNoLoneSurrogates).optional(),
    flash: z.string().max(500).refine(hasNoLoneSurrogates).optional(),
    video_recording: z.string().max(500).refine(hasNoLoneSurrogates).optional(),
    front_camera: z.string().max(500).refine(hasNoLoneSurrogates).optional(),
  }),
  32
);

export const ConnectivitySchema = hardenObjectSchema(
  z.object({
    bluetooth: z.string().max(500).refine(hasNoLoneSurrogates).optional(),
    wlan: z.string().max(500).refine(hasNoLoneSurrogates).optional(),
    usb: z.string().max(500).refine(hasNoLoneSurrogates).optional(),
    sensors: z.string().max(500).refine(hasNoLoneSurrogates).optional(),
    location: z.string().max(500).refine(hasNoLoneSurrogates).optional(),
    nfc: z.boolean().optional(),
    other: z.string().max(500).refine(hasNoLoneSurrogates).optional(),
  }),
  32
);

export const CellularSchema = hardenObjectSchema(
  z.object({
    has_5g: z.boolean().optional(),
    bands_5g: z.string().max(500).refine(hasNoLoneSurrogates).optional(),
    bands_4g: z.string().max(500).refine(hasNoLoneSurrogates).optional(),
    bands_3g: z.string().max(500).refine(hasNoLoneSurrogates).optional(),
    bands_2g: z.string().max(500).refine(hasNoLoneSurrogates).optional(),
    technology: z.string().max(500).refine(hasNoLoneSurrogates).optional(),
    data_speed: z.string().max(500).refine(hasNoLoneSurrogates).optional(),
    sim_type: z.string().max(500).refine(hasNoLoneSurrogates).optional(),
    volte: z.boolean().optional(),
    vowifi: z.boolean().optional(),
  }),
  32
);

export const MultimediaSchema = hardenObjectSchema(
  z.object({
    loudspeaker: z.string().max(500).refine(hasNoLoneSurrogates).optional(),
    headphone_jack_35mm: z.boolean().optional(),
    audio_features: z.string().max(500).refine(hasNoLoneSurrogates).optional(),
  }),
  32
);

export const RegulatorySchema = hardenObjectSchema(
  z.object({
    fcc_approval: z.string().max(500).refine(hasNoLoneSurrogates).optional(),
    sar_head: z.string().max(500).refine(hasNoLoneSurrogates).optional(),
    sar_body: z.string().max(500).refine(hasNoLoneSurrogates).optional(),
    sar_simultaneous: z
      .string()
      .max(500)
      .refine(hasNoLoneSurrogates)
      .optional(),
    certifications: z.string().max(500).refine(hasNoLoneSurrogates).optional(),
  }),
  32
);

export const CustomFieldValueSchema = hardenRevokedProxySchema(
  z.union([
    hardenStringSchema(
      z
        .string()
        .min(1)
        .max(MAX_CUSTOM_FIELD_STRING_LENGTH)
        .refine(
          (value) => value.trim().length > 0 && hasNoLoneSurrogates(value)
        )
    ),
    z
      .number()
      .finite()
      .min(-MAX_CUSTOM_FIELD_ABS_NUMBER)
      .max(MAX_CUSTOM_FIELD_ABS_NUMBER),
    z.boolean(),
    hardenArraySchema(
      z
        .array(
          hardenStringSchema(
            z
              .string()
              .min(1)
              .max(MAX_CUSTOM_FIELD_LIST_ITEM_LENGTH)
              .refine(
                (value) => value.trim().length > 0 && hasNoLoneSurrogates(value)
              )
          )
        )
        .min(1)
        .max(MAX_CUSTOM_FIELD_LIST_ITEMS),
      MAX_CUSTOM_FIELD_LIST_ITEMS
    ),
  ])
);

/**
 * Per-category facts outside the 10 spec groups (DOS/Rate#1923), such as an air
 * conditioner's `capacity_btu` or a supplement's `dosage_form`. Writers run
 * `sanitizeCustomFields` from `@repo/shared-data/rules` first, which coerces keys to
 * snake_case and enforces these bounds.
 */
export const CustomFieldsSchema = hardenRecordSchema(
  z
    .record(
      z
        .string()
        .max(MAX_CUSTOM_FIELD_KEY_LENGTH)
        .regex(CUSTOM_FIELD_KEY_RE)
        .refine((key) => key !== 'constructor' && key !== 'prototype'),
      CustomFieldValueSchema
    )
    .refine((fields) => Object.keys(fields).length <= MAX_CUSTOM_FIELDS, {
      message: `custom_fields holds at most ${MAX_CUSTOM_FIELDS} entries`,
    }),
  { maxKeys: MAX_CUSTOM_FIELDS, rejectUnsafeKeys: true }
);

export const ProductSpecificationsSchema = hardenObjectSchema(
  z
    .object({
      category_slug: z.string().max(64).refine(hasNoLoneSurrogates).optional(),
      custom_fields: CustomFieldsSchema.optional(),
      availability: AvailabilitySchema.optional(),
      design: DesignSchema.optional(),
      display: DisplaySchema.optional(),
      hardware: HardwareSchema.optional(),
      battery: BatterySchema.optional(),
      camera: CameraSchema.optional(),
      connectivity: ConnectivitySchema.optional(),
      cellular: CellularSchema.optional(),
      multimedia: MultimediaSchema.optional(),
      regulatory: RegulatorySchema.optional(),
    })
    .passthrough(),
  128
);

export const KeySpecsSchema = hardenObjectSchema(
  z
    .object({
      screen: z.string().max(200).refine(hasNoLoneSurrogates).optional(),
      chip: z.string().max(200).refine(hasNoLoneSurrogates).optional(),
      camera: z.string().max(200).refine(hasNoLoneSurrogates).optional(),
      battery: z.string().max(200).refine(hasNoLoneSurrogates).optional(),
      storage: z.string().max(200).refine(hasNoLoneSurrogates).optional(),
      ram: z.string().max(200).refine(hasNoLoneSurrogates).optional(),
    })
    .passthrough(),
  64
);

// Defined with the price rules so `@repo/shared-data/rules` stays free of zod.
export { MAX_VALID_VND_PRICE };

export const EntityTypeSchema = z.enum([
  'product',
  'service',
  'place',
  'organization',
]);
export type EntityType = z.infer<typeof EntityTypeSchema>;

export const PlacePriceTierSchema = z.enum(['$', '$$', '$$$', '$$$$']);
export type PlacePriceTier = z.infer<typeof PlacePriceTierSchema>;

export const PlacePriceUnitSchema = z.enum([
  'vnd_per_person',
  'vnd_per_night_ref',
]);
export type PlacePriceUnit = z.infer<typeof PlacePriceUnitSchema>;

const PLACE_KEY_RE = /^[a-z0-9_-]{1,128}:[a-z0-9_-]{1,80}:[a-z0-9_-]{1,128}$/;
const BRANCH_GROUP_KEY_RE = /^[a-z0-9_-]{1,128}$/;
const GEOHASH7_RE = /^[0-9bcdefghjkmnpqrstuvwxyz]{7}$/;
const ADMIN_CODE_RE = /^[a-z0-9_-]{1,64}$/;

/**
 * Runtime Zod contract matching `rate.place_details` 1:1 (Wave E4 PA2).
 */
export const PlaceDetailSchema = hardenObjectSchema(
  z
    .object({
      masterId: z.string().uuid(),
      placeKey: z.string().regex(PLACE_KEY_RE, {
        message:
          'placeKey must match ^[a-z0-9_-]{1,128}:[a-z0-9_-]{1,80}:[a-z0-9_-]{1,128}$',
      }),
      branchGroupKey: z.string().regex(BRANCH_GROUP_KEY_RE, {
        message: 'branchGroupKey must match ^[a-z0-9_-]{1,128}$',
      }),
      geoLat: z.number().finite().min(-90).max(90).nullable().optional(),
      geoLng: z.number().finite().min(-180).max(180).nullable().optional(),
      geohash7: z
        .string()
        .regex(GEOHASH7_RE, {
          message: 'geohash7 must be 7 lowercase base32 characters',
        })
        .nullable()
        .optional(),
      address: z
        .string()
        .max(500)
        .transform(stripLoneSurrogates)
        .nullable()
        .optional(),
      provinceCode: z.string().regex(ADMIN_CODE_RE, {
        message: 'provinceCode must match ^[a-z0-9_-]{1,64}$',
      }),
      districtCode: z
        .string()
        .regex(ADMIN_CODE_RE, {
          message: 'districtCode must match ^[a-z0-9_-]{1,64}$',
        })
        .nullable()
        .optional(),
      priceMin: z
        .number()
        .int()
        .positive()
        .max(MAX_VALID_VND_PRICE)
        .nullable()
        .optional(),
      priceMax: z
        .number()
        .int()
        .positive()
        .max(MAX_VALID_VND_PRICE)
        .nullable()
        .optional(),
      priceTier: PlacePriceTierSchema.nullable().optional(),
      priceUnit: PlacePriceUnitSchema.nullable().optional(),
      openingHours: z
        .string()
        .max(500)
        .transform(stripLoneSurrogates)
        .nullable()
        .optional(),
      phone: z
        .string()
        .max(64)
        .transform(stripLoneSurrogates)
        .nullable()
        .optional(),
      website: HttpUrlSchema.nullable().optional(),
      cuisine: z
        .string()
        .max(200)
        .transform(stripLoneSurrogates)
        .nullable()
        .optional(),
      starRating: z
        .number()
        .finite()
        .min(1)
        .max(5)
        .refine((v) => Math.abs(v * 10 - Math.round(v * 10)) < 1e-9, {
          message: 'starRating must be in 0.1 steps between 1.0 and 5.0',
        })
        .nullable()
        .optional(),
      sourceIds: safeUnknownRecordSchema(64).default({}),
      overtureConfidence: z
        .number()
        .finite()
        .min(0)
        .max(1)
        .nullable()
        .optional(),
    })
    .superRefine((detail, ctx) => {
      const hasLat = detail.geoLat !== null && detail.geoLat !== undefined;
      const hasLng = detail.geoLng !== null && detail.geoLng !== undefined;
      if (hasLat !== hasLng) {
        ctx.addIssue({
          code: 'custom',
          path: [hasLat ? 'geoLng' : 'geoLat'],
          message:
            'geoLat and geoLng must both be provided or both omitted/null',
        });
      }
      if (
        detail.priceMin !== null &&
        detail.priceMin !== undefined &&
        detail.priceMax !== null &&
        detail.priceMax !== undefined &&
        detail.priceMax < detail.priceMin
      ) {
        ctx.addIssue({
          code: 'custom',
          path: ['priceMax'],
          message: 'priceMax must be greater than or equal to priceMin',
        });
      }
    }),
  64
);

export type PlaceDetail = z.infer<typeof PlaceDetailSchema>;

export const MasterProductSchema = hardenObjectSchema(
  z.object({
    id: z.string().uuid(),
    category_id: z.string().uuid().nullable().optional(),
    brand: z.string().min(1).max(120).refine(hasNoLoneSurrogates),
    model: z.string().min(1).max(200).refine(hasNoLoneSurrogates),
    variant_name: z
      .string()
      .max(200)
      .refine(hasNoLoneSurrogates)
      .nullable()
      .optional(),
    model_key: z.string().min(1).max(200).refine(hasNoLoneSurrogates),
    name: z.string().min(1).max(300).refine(hasNoLoneSurrogates),
    slug: z.string().min(1).max(200).refine(hasNoLoneSurrogates),
    description: z
      .string()
      .max(50_000)
      .refine(hasNoLoneSurrogates)
      .nullable()
      .optional(),
    ram_gb: z.number().finite().positive().max(2048).nullable().optional(),
    storage_gb: z.number().finite().positive().max(65536).nullable().optional(),
    screen_size_inch: z
      .number()
      .finite()
      .positive()
      .max(120)
      .nullable()
      .optional(),
    battery_mah: z
      .number()
      .finite()
      .positive()
      .max(500000)
      .nullable()
      .optional(),
    // null = not known (DOS/Rate#1196); an omitted value defaults like the column.
    has_5g: z.boolean().nullable().default(false),
    specifications: ProductSpecificationsSchema.default({}),
    key_specs: KeySpecsSchema.default({}),
    images: hardenArraySchema(z.array(HttpUrlSchema).max(100), 100).default([]),
    thumbnail: HttpUrlSchema.nullable().optional(),
    colors: hardenArraySchema(
      z.array(z.string().max(80).refine(hasNoLoneSurrogates)).max(50),
      50
    ).default([]),
    min_price: z
      .number()
      .finite()
      .nonnegative()
      .max(MAX_VALID_VND_PRICE)
      .default(0),
    max_price: z
      .number()
      .finite()
      .nonnegative()
      .max(MAX_VALID_VND_PRICE)
      .default(0),
    merchant_count: z.number().int().nonnegative().default(0),
    total_reviews: z.number().int().nonnegative().default(0),
    average_rating: z.number().finite().min(0).max(5).nullable().default(null),
    entity_type: EntityTypeSchema.default('product').optional(),
    expert_rating: z.number().finite().min(0).max(5).nullable().optional(),
    expert_score_origin: z
      .enum(['external_expert', 'automated_benchmark', 'mixed'])
      .nullable()
      .optional(),
    expert_review_count: z.number().int().nonnegative().nullable().optional(),
    expert_review_summary: z
      .string()
      .max(10_000)
      .refine(hasNoLoneSurrogates)
      .nullable()
      .optional(),
    expert_criteria_scores: safeUnknownRecordSchema(128).default({}).optional(),
    user_rating_weighted: z
      .number()
      .finite()
      .min(0)
      .max(5)
      .nullable()
      .optional(),
    // The one rating (DOS/Rate#1545, design #1531 D3): Bayesian, k = 3,
    // mu = 4.2, stored at 3 decimals; null while no review counts.
    rating_score: z.number().finite().min(0).max(5).nullable().optional(),
    rating_weight_sum: z.number().finite().nonnegative().optional(),
    // Per criterion, only past D9's display threshold:
    // { key: { score, weight_sum, writers } }.
    criteria_scores: safeUnknownRecordSchema(128).default({}).optional(),
    authentic_review_count: z
      .number()
      .int()
      .nonnegative()
      .default(0)
      .optional(),
    status: StatusSchema.default('draft'),
    metadata: safeUnknownRecordSchema(128).default({}),
    created_at: z.string().max(64).refine(hasNoLoneSurrogates).optional(),
    updated_at: z.string().max(64).refine(hasNoLoneSurrogates).optional(),
  }),
  128
);

/**
 * Runtime Zod Contract for Scraper -> Open-Core Engine Ingestion (Audit T15)
 */
export const SupportedEcommercePlatformSchema = z.enum([
  'shopee',
  'lazada',
  'tiki',
  'tiktok',
  'cellphones',
  'tgdd',
  'fptshop',
  'hoangha',
  'didongviet',
  'phongvu',
  'dienmayxanh',
  'topzone',
  'gearvn',
  'nguyenkim',
  'shopdunk',
  'hacom',
  'clickbuy',
  'viettelstore',
  'pico',
  'mediamart',
  'memoryzone',
  'anphatpc',
]);

export type SupportedEcommercePlatform = z.infer<
  typeof SupportedEcommercePlatformSchema
>;

export const SUPPORTED_SERVICE_PLATFORMS = [
  'vietcombank',
  'acb',
  'vnpt',
  'fpttelecom',
  'vpbank',
  'vib',
  'techcombank',
  'sacombank',
  'tpbank',
  'hsbc',
  'shinhan',
  'vietinbank',
  'agribank',
  'mbbank',
  'ocb',
  'msb',
  'bidv',
  'hdbank',
  'nhanhoa',
  'pavietnam',
  'hostvn',
  'bkns',
  'longvan',
  'vinahost',
] as const;

export const SupportedServicePlatformSchema = z.enum(
  SUPPORTED_SERVICE_PLATFORMS
);

export type SupportedServicePlatform = z.infer<
  typeof SupportedServicePlatformSchema
>;

/**
 * Retail chains ingested from first-party catalogs only. They are not extension
 * platforms: `SupportedEcommercePlatformSchema` stays at the 22 the extension supports.
 */
export const SUPPORTED_RETAIL_INGESTION_PLATFORMS = [
  'avakids',
  'pharmacity',
  'kidsplaza',
  'concung',
] as const;

export const SupportedIngestionPlatformSchema = z.enum([
  ...SupportedEcommercePlatformSchema.options,
  ...SUPPORTED_SERVICE_PLATFORMS,
  ...SUPPORTED_RETAIL_INGESTION_PLATFORMS,
]);

export type SupportedIngestionPlatform = z.infer<
  typeof SupportedIngestionPlatformSchema
>;

export const SupportedPriceCurrencySchema = z.enum(['VND', 'PCT']);

export type SupportedPriceCurrency = z.infer<
  typeof SupportedPriceCurrencySchema
>;

export const ScrapedReviewerSchema = hardenObjectSchema(
  z.object({
    key: z.string().max(128).refine(hasNoLoneSurrogates).optional(),
    isAnonymous: z.boolean().optional(),
    profileUrl: HttpUrlSchema.optional(),
    joinedAt: z.string().max(64).refine(hasNoLoneSurrogates).optional(),
    totalReviews: z.number().int().nonnegative().optional(),
    helpfulVotes: z.number().int().nonnegative().optional(),
    verifiedPurchase: z.boolean().optional(),
    purchasedAt: z.string().max(64).refine(hasNoLoneSurrogates).optional(),
    repeatPurchase: z.boolean().optional(),
  }),
  32
);

export const ScrapedReviewSchema = hardenObjectSchema(
  z.object({
    reviewId: z.string().max(128).refine(hasNoLoneSurrogates),
    author: z.string().max(200).refine(hasNoLoneSurrogates),
    /** Keyed HMAC of the original author name, computed by Rate-Services; not reversible. */
    authorKey: z
      .string()
      .regex(/^[A-Za-z0-9_-]{16,128}$/)
      .optional()
      // A malformed key is dropped, never a reason to reject the listing: analysis uses author_name.
      .catch(undefined),
    authorAvatar: HttpUrlSchema.optional(),
    ratingStar: z.number().finite().min(1).max(5),
    comment: z.string().max(10_000).refine(hasNoLoneSurrogates),
    variation: z.string().max(250).refine(hasNoLoneSurrogates).optional(),
    createdAt: z.string().max(64).refine(hasNoLoneSurrogates).optional(),
    images: hardenArraySchema(z.array(HttpUrlSchema).max(50), 50).default([]),
    videos: hardenArraySchema(z.array(HttpUrlSchema).max(20), 20).optional(),
    sellerReply: z.string().max(5000).refine(hasNoLoneSurrogates).optional(),
    sellerReplyAt: z.string().max(64).refine(hasNoLoneSurrogates).optional(),
    likeCount: z.number().int().nonnegative().optional(),
    reviewer: ScrapedReviewerSchema.optional(),
  }),
  32
);

export const ScrapedProductSchema = hardenObjectSchema(
  z.object({
    platform: SupportedIngestionPlatformSchema.optional(),
    itemId: z.string().min(1).max(128).refine(hasNoLoneSurrogates),
    shopId: z.string().min(1).max(128).refine(hasNoLoneSurrogates),
    url: HttpUrlSchema,
    title: z.string().min(1).max(1000).refine(hasNoLoneSurrogates),
    brand: z.string().max(120).refine(hasNoLoneSurrogates).optional(),
    description: z.string().max(50_000).refine(hasNoLoneSurrogates).optional(),
    entity_type: EntityTypeSchema.optional(),
    category_slug: z.string().max(64).refine(hasNoLoneSurrogates).optional(),
    priceMin: z.number().finite().nonnegative().max(MAX_VALID_VND_PRICE),
    priceMax: z.number().finite().nonnegative().max(MAX_VALID_VND_PRICE),
    priceBeforeDiscount: z
      .number()
      .finite()
      .nonnegative()
      .transform((v) => (v > MAX_VALID_VND_PRICE ? undefined : v))
      .optional(),
    currency: SupportedPriceCurrencySchema.default('VND'),
    historicalSold: z.number().int().nonnegative().default(0),
    /** Marketplace sold label (e.g. "20k+") when historicalSold is only its floor. */
    // Cosmetic: a malformed label is dropped, never a reason to reject the listing.
    historicalSoldDisplay: z
      .string()
      .trim()
      .min(1)
      .max(16)
      .refine(hasNoLoneSurrogates)
      .optional()
      .catch(undefined),
    stock: z.number().int().nonnegative().optional(),
    ratingStar: z.number().finite().min(0).max(5).default(0),
    ratingCount: z.number().int().nonnegative().default(0),
    ratingScoreDistribution: hardenArraySchema(
      z.array(z.number().int().nonnegative()).max(10),
      10
    ).optional(),
    images: hardenArraySchema(z.array(HttpUrlSchema).max(100), 100).default([]),
    models: hardenArraySchema(
      z
        .array(
          hardenObjectSchema(
            z.object({
              modelId: z.string().max(128).refine(hasNoLoneSurrogates),
              name: z.string().max(300).refine(hasNoLoneSurrogates),
              price: z.number().finite().nonnegative(),
              stock: z.number().int().nonnegative().optional(),
              sku: z.string().max(200).refine(hasNoLoneSurrogates).optional(),
            }),
            16
          )
        )
        .max(200),
      200
    )
      .default([])
      .transform((models) =>
        models.filter((m) => m.price <= MAX_VALID_VND_PRICE)
      ),
    attributes: hardenArraySchema(
      z
        .array(
          hardenObjectSchema(
            z.object({
              name: z.string().max(200).refine(hasNoLoneSurrogates),
              value: z.string().max(1000).refine(hasNoLoneSurrogates),
            }),
            16
          )
        )
        .max(200),
      200
    ).default([]),
    shop: hardenObjectSchema(
      z.object({
        shopId: z.string().min(1).max(128).refine(hasNoLoneSurrogates),
        name: z.string().min(1).max(250).refine(hasNoLoneSurrogates),
        isMall: z.boolean(),
        ratingStar: z.number().finite().min(0).max(5).optional(),
        followerCount: z.number().int().nonnegative().optional(),
        location: z.string().max(200).refine(hasNoLoneSurrogates).optional(),
        url: HttpUrlSchema.optional(),
      }),
      16
    ),
    reviews: hardenArraySchema(
      z.array(ScrapedReviewSchema).max(500),
      500
    ).default([]),
    pricesOnly: z.boolean().optional(),
    metadata: safeUnknownRecordSchema(128).optional(),
    /**
     * Optional explicit service Item/Variant key override (`brand:service-line:variant`),
     * validated against `isModelKey` plus the web-safe `?v=` variant pattern
     * (`/^[a-z0-9][a-z0-9-]{0,40}$/`, no underscores) (DOS/Rate#2057).
     */
    explicitModelKey: z
      .string()
      .max(MAX_MODEL_KEY_LENGTH)
      .refine((value) => isExplicitServiceModelKey(value), {
        message:
          'explicitModelKey must be a valid model_key with a non-placeholder web-safe variant_key (/^[a-z0-9][a-z0-9-]{0,40}$/)',
      })
      .optional(),
    /** Optional trimmed display label for the explicit variant (e.g. "Cloud 16GB", "12 tháng"). */
    explicitVariantName: z
      .string()
      .trim()
      .min(1)
      .max(80)
      .refine((value) => hasNoLoneSurrogates(value) && !/\p{Cc}/u.test(value), {
        message:
          'explicitVariantName must not contain control characters or lone surrogates',
      })
      .optional(),
    /** Optional numeric variant sort order (0..9999) so plans/tenors sort numerically. */
    explicitSortOrder: z.number().int().min(0).max(9999).optional(),
    /** Optional display name for the parent `rate.items` row when newly seeded. */
    explicitItemName: z
      .string()
      .trim()
      .min(1)
      .max(200)
      .refine((value) => hasNoLoneSurrogates(value) && !/\p{Cc}/u.test(value), {
        message:
          'explicitItemName must not contain control characters or lone surrogates',
      })
      .optional(),
  }),
  128
);

export type Availability = z.infer<typeof AvailabilitySchema>;
export type Design = z.infer<typeof DesignSchema>;
export type Display = z.infer<typeof DisplaySchema>;
export type Hardware = z.infer<typeof HardwareSchema>;
export type Battery = z.infer<typeof BatterySchema>;
export type Camera = z.infer<typeof CameraSchema>;
export type Connectivity = z.infer<typeof ConnectivitySchema>;
export type Cellular = z.infer<typeof CellularSchema>;
export type Multimedia = z.infer<typeof MultimediaSchema>;
export type Regulatory = z.infer<typeof RegulatorySchema>;
export type ProductSpecifications = z.infer<typeof ProductSpecificationsSchema>;
export type KeySpecs = z.infer<typeof KeySpecsSchema>;
export type MasterProduct = z.infer<typeof MasterProductSchema>;
export type ValidatedScrapedProduct = z.infer<typeof ScrapedProductSchema>;
