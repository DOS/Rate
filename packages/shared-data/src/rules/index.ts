/**
 * Business rules about prices (DOS/Rate#1089) and catalog keys
 * (DOS/Rate#1149), shared by rate.vn, the importer and the crawlers.
 * Plain functions and constants only: no zod and
 * no Supabase client, so client components can import
 * `@repo/shared-data/rules` without pulling either into the bundle.
 */
export { MAX_VALID_VND_PRICE } from './price-limits.js';
export * from './offer-plausibility.js';
export * from './listing-price-floor.js';
export * from './spec-template.js';
export * from './model-key.js';
export * from './review-summary.js';
export * from './rating-criteria.js';
export * from './review-form.js';
export * from './product-points.js';
export * from './review-depth.js';
export * from './review-value.js';
export * from './extension-observation.js';
export * from './offer-origin.js';
export * from './custom-fields.js';
export * from './relation-types.js';
export * from './place-brand.js';
export * from './offer-freshness.js';
export * from './required-key-specs.js';
export * from './listing-condition.js';
