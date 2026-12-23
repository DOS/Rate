-- =============================================================================
-- Migration: 20270120600000_rate_commit_community_review_verdict.sql
-- Purpose (Open-Core reference mirror, Refs DOS/Rate#4638):
--   Provide a SECURITY DEFINER RPC `rate.commit_community_review_verdict` so
--   Rate's server-only hybrid auto-moderation and admin moderation console can
--   atomically commit verdicts for `origin = 'community'` reviews, recompute
--   `helpfulness_weight` via `trg_review_flags_sync_weight`, and refresh
--   `rate.master_products` / `rate.items` rating aggregates.
--
-- IMPORTANT: This file is the Open-Core reference mirror in `DOS/Rate`.
-- Official deployment to shared Prod Supabase (`gulptwduchsjcsbndmua`) is
-- executed strictly through the `DOS/DOS.Me/supabase/migrations/` ledger.
--
-- Replay-safe: safe to execute twice consecutively on PostgreSQL 17.
--
-- Rollback reference (manual emergency rollback only; never run on prod without
-- owner approval):
--   BEGIN;
--   DROP FUNCTION IF EXISTS rate.commit_community_review_verdict(
--     uuid, integer, text, text, text, boolean, text, numeric, jsonb, text, text
--   );
--   COMMIT;
-- =============================================================================

BEGIN;

SET LOCAL lock_timeout = '5s';

-- =============================================================================
-- 1. SECURITY DEFINER RPC: `rate.commit_community_review_verdict`
-- =============================================================================

CREATE OR REPLACE FUNCTION rate.commit_community_review_verdict(
  p_review_id uuid,
  p_generation integer,
  p_input_hash text,
  p_verdict text,
  p_flag_category text,
  p_include_in_rating boolean,
  p_reason text,
  p_probability numeric DEFAULT NULL,
  p_signals jsonb DEFAULT '{}'::jsonb,
  p_detector text DEFAULT 'rate-community-guard',
  p_detector_version text DEFAULT 'v4'
)
RETURNS TABLE (
  applied boolean,
  review_id uuid,
  master_product_id uuid,
  item_id uuid,
  verdict text,
  flag_category text,
  include_in_rating boolean,
  reason text,
  helpfulness_weight numeric
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_product_id         uuid;
  v_master_product_id  uuid;
  v_item_id            uuid;
  v_live_hash          text;
  v_weight             numeric;
  v_flag_gen           bigint;
  v_flag_hash          text;
  v_flag_verdict       text;
  v_flag_category      text;
  v_flag_include       boolean;
  v_flag_reason        text;
  v_signals            jsonb;
  v_updated            integer := 0;
BEGIN
  IF p_review_id IS NULL THEN
    RAISE EXCEPTION 'p_review_id must not be null' USING ERRCODE = '22004';
  END IF;

  IF p_generation IS NULL OR p_generation < 1 THEN
    RAISE EXCEPTION 'p_generation must be a positive integer' USING ERRCODE = '22023';
  END IF;

  IF p_input_hash IS NULL OR pg_catalog.btrim(p_input_hash) = '' THEN
    RAISE EXCEPTION 'p_input_hash must not be empty' USING ERRCODE = '22023';
  END IF;

  IF p_verdict IS NULL OR p_verdict NOT IN ('authentic', 'suspicious', 'fake', 'unanalyzed') THEN
    RAISE EXCEPTION 'invalid verdict: %', p_verdict USING ERRCODE = '22023';
  END IF;

  IF p_flag_category IS NOT NULL
     AND p_flag_category NOT IN (
       'authentic',
       'low_value_coin_spam',
       'seeding_fake',
       'competitor_sabotage',
       'review_bombing'
     ) THEN
    RAISE EXCEPTION 'invalid flag_category: %', p_flag_category USING ERRCODE = '22023';
  END IF;

  IF p_include_in_rating IS NULL THEN
    RAISE EXCEPTION 'p_include_in_rating must not be null' USING ERRCODE = '22004';
  END IF;

  IF p_probability IS NOT NULL AND (p_probability < 0 OR p_probability > 1) THEN
    RAISE EXCEPTION 'p_probability must be between 0 and 1' USING ERRCODE = '22023';
  END IF;

  -- Preserve DOS/Rate#342: community moderation must always write a preserved
  -- community detector so the crawl analyzer never overwrites community verdicts.
  IF p_detector IS NULL OR p_detector NOT IN ('rate-community-guard', 'rate-jreviews-guard') THEN
    RAISE EXCEPTION 'invalid detector for community review: %', p_detector USING ERRCODE = '22023';
  END IF;

  IF p_detector_version IS NULL OR pg_catalog.btrim(p_detector_version) = '' THEN
    RAISE EXCEPTION 'p_detector_version must not be empty' USING ERRCODE = '22023';
  END IF;

  -- Coerce NULL or empty JSON array to empty JSON object so callers omitting
  -- signals satisfy rate.signals_valid(signals).
  v_signals := CASE
    WHEN p_signals IS NULL OR p_signals = '[]'::jsonb THEN '{}'::jsonb
    ELSE p_signals
  END;

  IF NOT rate.signals_valid(v_signals) THEN
    RAISE EXCEPTION 'invalid signals payload' USING ERRCODE = '22023';
  END IF;

  -- Lock the community review row first (same reviews -> review_flags lock
  -- order as edit_community_review and commit_review_verdict).
  SELECT
    r.product_id,
    r.item_id,
    r.helpfulness_weight,
    rate.review_input_hash(r.author_name, r.rating_star, r.comment)
  INTO
    v_product_id,
    v_item_id,
    v_weight,
    v_live_hash
  FROM rate.reviews r
  WHERE r.id = p_review_id
    AND r.origin = 'community'
  FOR NO KEY UPDATE;

  IF NOT FOUND THEN
    RETURN QUERY SELECT
      false,
      p_review_id,
      NULL::uuid,
      NULL::uuid,
      NULL::text,
      NULL::text,
      NULL::boolean,
      NULL::text,
      NULL::numeric;
    RETURN;
  END IF;

  IF v_product_id IS NOT NULL THEN
    SELECT p.cluster_id, COALESCE(v_item_id, p.item_id)
    INTO v_master_product_id, v_item_id
    FROM rate.products p
    WHERE p.id = v_product_id;
  END IF;

  SELECT
    f.generation,
    f.input_hash,
    f.verdict,
    f.flag_category,
    f.include_in_rating,
    f.reason
  INTO
    v_flag_gen,
    v_flag_hash,
    v_flag_verdict,
    v_flag_category,
    v_flag_include,
    v_flag_reason
  FROM rate.review_flags f
  WHERE f.review_id = p_review_id
  FOR UPDATE;

  IF NOT FOUND
     OR v_flag_gen IS DISTINCT FROM p_generation::bigint
     OR v_flag_hash IS DISTINCT FROM p_input_hash
     OR v_live_hash IS DISTINCT FROM p_input_hash THEN
    RETURN QUERY SELECT
      false,
      p_review_id,
      v_master_product_id,
      v_item_id,
      v_flag_verdict,
      v_flag_category,
      v_flag_include,
      v_flag_reason,
      v_weight;
    RETURN;
  END IF;

  UPDATE rate.review_flags f
  SET verdict = p_verdict,
      flag_category = p_flag_category,
      include_in_rating = p_include_in_rating,
      reason = p_reason,
      fake_probability = p_probability,
      signals = v_signals,
      detector = p_detector,
      detector_version = p_detector_version,
      generation = f.generation + 1,
      analyzed_at = pg_catalog.now()
  WHERE f.review_id = p_review_id
    AND f.generation = p_generation::bigint
    AND f.input_hash = p_input_hash;

  GET DIAGNOSTICS v_updated = ROW_COUNT;

  IF v_updated <> 1 THEN
    RETURN QUERY SELECT
      false,
      p_review_id,
      v_master_product_id,
      v_item_id,
      v_flag_verdict,
      v_flag_category,
      v_flag_include,
      v_flag_reason,
      v_weight;
    RETURN;
  END IF;

  -- Read back the recomputed helpfulness_weight updated by
  -- trg_review_flags_sync_weight on rate.review_flags.
  SELECT r.helpfulness_weight
  INTO v_weight
  FROM rate.reviews r
  WHERE r.id = p_review_id;

  IF v_master_product_id IS NOT NULL THEN
    PERFORM rate.refresh_master_product_rating(v_master_product_id);
  END IF;
  IF v_item_id IS NOT NULL THEN
    PERFORM rate.refresh_item_rating(v_item_id);
  END IF;

  RETURN QUERY SELECT
    true,
    p_review_id,
    v_master_product_id,
    v_item_id,
    p_verdict,
    p_flag_category,
    p_include_in_rating,
    p_reason,
    v_weight;
END;
$$;

COMMENT ON FUNCTION rate.commit_community_review_verdict(
  uuid, integer, text, text, text, boolean, text, numeric, jsonb, text, text
) IS
  'Atomically commits a moderation verdict for a community review guarded by (generation, input_hash), preserves community detector ownership (#342), and refreshes master product / item rating aggregates.';

REVOKE ALL ON FUNCTION rate.commit_community_review_verdict(
  uuid, integer, text, text, text, boolean, text, numeric, jsonb, text, text
) FROM PUBLIC, anon, authenticated, service_role;

DO $revoke_commit_community_review_verdict_extra_roles$
BEGIN
  IF pg_catalog.to_regrole('authenticator') IS NOT NULL THEN
    REVOKE ALL ON FUNCTION rate.commit_community_review_verdict(
      uuid, integer, text, text, text, boolean, text, numeric, jsonb, text, text
    ) FROM authenticator;
  END IF;
  IF pg_catalog.to_regrole('rate_worker') IS NOT NULL THEN
    REVOKE ALL ON FUNCTION rate.commit_community_review_verdict(
      uuid, integer, text, text, text, boolean, text, numeric, jsonb, text, text
    ) FROM rate_worker;
  END IF;
END
$revoke_commit_community_review_verdict_extra_roles$;

GRANT EXECUTE ON FUNCTION rate.commit_community_review_verdict(
  uuid, integer, text, text, text, boolean, text, numeric, jsonb, text, text
) TO service_role;

-- =============================================================================
-- 2. Post-Condition Verification
-- =============================================================================

DO $verify$
DECLARE
  v_fn_oid        regprocedure := 'rate.commit_community_review_verdict(uuid,integer,text,text,text,boolean,text,numeric,jsonb,text,text)'::regprocedure;
  v_secdef        boolean;
  v_proconfig     text[];
  v_anon_oid      oid := pg_catalog.to_regrole('anon');
  v_auth_oid      oid := pg_catalog.to_regrole('authenticated');
  v_service_oid   oid := pg_catalog.to_regrole('service_role');
  v_worker_oid    oid := pg_catalog.to_regrole('rate_worker');
BEGIN
  SELECT prosecdef, proconfig
  INTO v_secdef, v_proconfig
  FROM pg_catalog.pg_proc
  WHERE oid = v_fn_oid;

  IF NOT COALESCE(v_secdef, false) THEN
    RAISE EXCEPTION 'rate.commit_community_review_verdict must be SECURITY DEFINER';
  END IF;

  IF NOT (COALESCE(v_proconfig, ARRAY[]::text[]) && ARRAY['search_path=', 'search_path=""']) THEN
    RAISE EXCEPTION 'rate.commit_community_review_verdict must pin SET search_path = ''''';
  END IF;

  IF pg_catalog.has_function_privilege('public', v_fn_oid, 'EXECUTE') THEN
    RAISE EXCEPTION 'PUBLIC must not have EXECUTE on rate.commit_community_review_verdict';
  END IF;

  IF v_anon_oid IS NOT NULL AND pg_catalog.has_function_privilege(v_anon_oid, v_fn_oid, 'EXECUTE') THEN
    RAISE EXCEPTION 'anon must not have EXECUTE on rate.commit_community_review_verdict';
  END IF;

  IF v_auth_oid IS NOT NULL AND pg_catalog.has_function_privilege(v_auth_oid, v_fn_oid, 'EXECUTE') THEN
    RAISE EXCEPTION 'authenticated must not have EXECUTE on rate.commit_community_review_verdict';
  END IF;

  IF v_worker_oid IS NOT NULL AND pg_catalog.has_function_privilege(v_worker_oid, v_fn_oid, 'EXECUTE') THEN
    RAISE EXCEPTION 'rate_worker must not have EXECUTE on rate.commit_community_review_verdict';
  END IF;

  IF v_service_oid IS NOT NULL AND NOT pg_catalog.has_function_privilege(v_service_oid, v_fn_oid, 'EXECUTE') THEN
    RAISE EXCEPTION 'service_role must have EXECUTE on rate.commit_community_review_verdict';
  END IF;
END
$verify$;

COMMIT;
