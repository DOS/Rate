/**
 * Public (anon) Supabase client for the Rate platform.
 *
 * Service-role clients live in `@repo/shared-data/server` so that code shipped to
 * browsers or exposed through public web routes never imports a client that
 * bypasses RLS.
 */
import { createClient, SupabaseClient } from '@supabase/supabase-js';

let _publicClient: SupabaseClient | null = null;

// Unpaired UTF-16 surrogates and zero-width/bidi format characters.
const LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;
const BIDI_ZERO_WIDTH_RE = /[\u200B-\u200F\u202A-\u202E\u2060-\u2064\uFEFF]/u;
// Strictly printable non-whitespace ASCII tokens for HTTP apikey/Authorization headers.
const SUPABASE_API_KEY_RE = /^[\x21-\x7E]{8,4096}$/;

function hasNoLoneSurrogates(value: string): boolean {
  LONE_SURROGATE_RE.lastIndex = 0;
  return !LONE_SURROGATE_RE.test(value);
}

/**
 * Safely read the first non-empty string environment variable from `process.env`
 * using own-property lookup inside try/catch (guards against missing `process`,
 * throwing getters, revoked Proxies, non-string values, and Object.prototype pollution).
 */
export function readSupabaseEnvVar(...names: readonly string[]): string {
  if (typeof process === 'undefined' || process === null) return '';
  let env: unknown;
  try {
    env = process.env;
  } catch {
    return '';
  }
  if (env === null || typeof env !== 'object') return '';
  const envObj = env as Record<string, unknown>;
  for (let i = 0; i < names.length; i += 1) {
    const name = names[i];
    if (typeof name !== 'string' || !name) continue;
    let raw: unknown;
    try {
      if (!Object.prototype.hasOwnProperty.call(envObj, name)) continue;
      raw = envObj[name];
    } catch {
      continue;
    }
    if (typeof raw === 'string') {
      const trimmed = raw.trim();
      if (trimmed.length > 0) return trimmed;
    }
  }
  return '';
}

/**
 * Get the public anon client (respects RLS) for browser / client-side components.
 * Throws when the anon key is missing instead of falling back to a privileged key.
 */
export function isValidSupabaseHttpUrl(rawUrl: string): boolean {
  if (typeof rawUrl !== 'string') return false;
  const trimmed = rawUrl.trim();
  if (
    !trimmed ||
    trimmed.length > 512 ||
    trimmed.includes('\\') ||
    !hasNoLoneSurrogates(trimmed) ||
    /\p{Cc}/u.test(trimmed) ||
    /\s/.test(trimmed) ||
    BIDI_ZERO_WIDTH_RE.test(trimmed)
  ) {
    return false;
  }
  try {
    const parsed = new URL(trimmed);
    return (
      (parsed.protocol === 'https:' || parsed.protocol === 'http:') &&
      Boolean(parsed.hostname) &&
      !parsed.hostname.startsWith('.') &&
      !parsed.hostname.endsWith('.') &&
      !parsed.hostname.includes('..') &&
      parsed.username === '' &&
      parsed.password === '' &&
      parsed.search === '' &&
      parsed.hash === ''
    );
  } catch {
    return false;
  }
}

export function isValidSupabaseApiKey(rawKey: string): boolean {
  if (typeof rawKey !== 'string') return false;
  const trimmed = rawKey.trim();
  return (
    hasNoLoneSurrogates(trimmed) &&
    !BIDI_ZERO_WIDTH_RE.test(trimmed) &&
    SUPABASE_API_KEY_RE.test(trimmed)
  );
}

export function getPublicClient(): SupabaseClient {
  if (!_publicClient) {
    const supabaseUrl = readSupabaseEnvVar(
      'NEXT_PUBLIC_SUPABASE_URL',
      'SUPABASE_URL'
    );
    const supabaseAnonKey = readSupabaseEnvVar(
      'NEXT_PUBLIC_SUPABASE_ANON_KEY',
      'SUPABASE_ANON_KEY'
    );
    if (!supabaseUrl || !supabaseAnonKey) {
      throw new Error(
        'Missing NEXT_PUBLIC_SUPABASE_URL or NEXT_PUBLIC_SUPABASE_ANON_KEY environment variables.'
      );
    }
    if (!isValidSupabaseHttpUrl(supabaseUrl)) {
      throw new Error(
        'Invalid NEXT_PUBLIC_SUPABASE_URL: must use http:// or https:// protocol.'
      );
    }
    if (!isValidSupabaseApiKey(supabaseAnonKey)) {
      throw new Error(
        'Invalid NEXT_PUBLIC_SUPABASE_ANON_KEY: must be a non-empty token without whitespace or control characters.'
      );
    }
    _publicClient = createClient(supabaseUrl, supabaseAnonKey);
  }
  return _publicClient;
}
