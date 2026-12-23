/**
 * @repo/shared-data
 *
 * Shared data schemas, types, and API clients for the Rate platform
 * This package serves as the contract between frontend and backend
 */

// Export Zod 4 runtime and all schemas/types
export { z } from 'zod';
export * from './schemas/index.js';

// Export API clients
export * from './clients/index.js';

// Export constants
export * from './constants/index.js';

// Item / variant key helpers: model_key = item_key:variant_key (DOS/Rate#1149)
export * from './rules/model-key.js';

// Per-category specifications.custom_fields helpers (DOS/Rate#1923)
export * from './rules/custom-fields.js';

// Typed Item <-> Item relation catalog & payload types (DOS/Rate#2082)
export * from './rules/relation-types.js';

// Canonical DOS Chain product-origin attestation core (DOS/Rate#4696)
export * from './origin/product-origin-attestation.js';

// `rate` schema types generated from supabase/migrations (pnpm gen:db-types)
export type { Database, Json } from './database.types.js';

// Version for API compatibility checking
export const SHARED_DATA_VERSION = '2.0.0';
