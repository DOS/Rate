-- =============================================================================
-- Migration: 20270120600000_rate_commit_community_review_verdict.sql
-- Purpose (Open-Core reference mirror, Refs DOS/Rate#4638, DOS/DOS.Me#3240):
--   Exact mirror of `DOS/DOS.Me#3242` (`20270121000000_rate_commit_community_review_verdict.sql`).
--   Adds `rate.commit_community_review_verdict(...)`, an atomic, generation- and
--   input-hash-guarded moderation RPC for community reviews (`origin = 'community'`).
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
--     uuid, bigint, text, text, text, boolean, text, numeric, jsonb, text, text
--   );
--   COMMIT;
-- =============================================================================

BEGIN;

SET LOCAL lock_timeout = '5s';

CREATE OR REPLACE FUNCTION rate.commit_community_review_verdict(
  p_review_id uuid,
  p_generation bigint,
  p_input_hash text,
  p_verdict text,
  p_flag_category text,
  p_include_in_rating boolean,
  p_reason text,
  p_probability numeric DEFAULT NULL,
  p_signals jsonb DEFAULT NULL,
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
  v_review record;
  v_flag record;
  v_master_id uuid;
  v_item_id uuid;
  v_master_item_id uuid;
  v_live_hash text;
  v_new_verdict text;
  v_new_flag_category text;
  v_new_include boolean;
  v_new_reason text;
  v_weight numeric;
  v_clean_detector_version text;
BEGIN
  IF p_detector IS NULL
     OR p_detector NOT IN ('rate-community-guard', 'rate-jreviews-guard') THEN
    RAISE EXCEPTION 'Invalid detector for community review moderation: %',
      COALESCE(p_detector, '<null>')
      USING ERRCODE = '22023';
  END IF;

  v_clean_detector_version := NULLIF(pg_catalog.btrim(COALESCE(p_detector_version, '')), '');
  IF v_clean_detector_version IS NULL THEN
    RAISE EXCEPTION 'detector_version must be non-empty'
      USING ERRCODE = '22023';
  END IF;

  IF p_verdict IS NULL
     OR p_verdict NOT IN ('authentic', 'suspicious', 'fake', 'unanalyzed') THEN
    RAISE EXCEPTION 'Invalid verdict: %', COALESCE(p_verdict, '<null>')
      USING ERRCODE = '22023';
  END IF;

  IF p_flag_category IS NOT NULL
     AND p_flag_category NOT IN (
       'authentic',
       'low_value_coin_spam',
       'seeding_fake',
       'competitor_sabotage',
       'review_bombing'
     ) THEN
    RAISE EXCEPTION 'Invalid flag_category: %', p_flag_category
      USING ERRCODE = '22023';
  END IF;

  IF p_include_in_rating IS NULL THEN
    RAISE EXCEPTION 'include_in_rating must not be null'
      USING ERRCODE = '22023';
  END IF;

  IF p_verdict = 'unanalyzed' AND p_include_in_rating = true THEN
    RAISE EXCEPTION 'unanalyzed reviews cannot be included in rating'
      USING ERRCODE = '22023';
  END IF;

  IF p_probability IS NOT NULL AND (p_probability < 0 OR p_probability > 1) THEN
    RAISE EXCEPTION 'probability must be between 0 and 1'
      USING ERRCODE = '22023';
  END IF;

  IF p_signals IS NOT NULL AND NOT rate.signals_valid(p_signals) THEN
    RAISE EXCEPTION 'signals must satisfy rate.signals_valid'
      USING ERRCODE = '22023';
  END IF;

  -- 1. Lock the community review row first (blocks concurrent edits/deletes).
  --    Fail closed if missing or if origin <> 'community'.
  SELECT
    r.id,
    r.product_id,
    r.item_id,
    r.author_name,
    r.rating_star,
    r.comment,
    r.helpfulness_weight
  INTO v_review
  FROM rate.reviews r
  WHERE r.id = p_review_id
    AND r.origin = 'community'
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN QUERY
    SELECT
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

  -- Resolve master_product_id and item_id from product link / item-direct review.
  v_master_id := NULL;
  v_item_id := v_review.item_id;
  v_master_item_id := NULL;

  IF v_review.product_id IS NOT NULL THEN
    SELECT p.cluster_id, COALESCE(v_item_id, p.item_id)
    INTO v_master_id, v_item_id
    FROM rate.products p
    WHERE p.id = v_review.product_id
    FOR SHARE;
  END IF;

  IF v_master_id IS NOT NULL THEN
    SELECT m.item_id
    INTO v_master_item_id
    FROM rate.master_products m
    WHERE m.id = v_master_id;

    v_item_id := COALESCE(v_item_id, v_master_item_id);
  END IF;

  -- Canonical lock order (matching edit_community_review & store_review_values):
  -- Lock all affected master_products in deterministic id order, then rate.items,
  -- so rate.refresh_item_rating's FOR UPDATE SKIP LOCKED never skips a master.
  IF v_item_id IS NOT NULL THEN
    PERFORM 1
    FROM rate.master_products m
    WHERE m.item_id = v_item_id
       OR (v_master_id IS NOT NULL AND m.id = v_master_id)
    ORDER BY m.id
    FOR UPDATE;

    PERFORM 1
    FROM rate.items i
    WHERE i.id = v_item_id
    FOR UPDATE;
  ELSIF v_master_id IS NOT NULL THEN
    PERFORM 1
    FROM rate.master_products m
    WHERE m.id = v_master_id
    FOR UPDATE;
  END IF;

  -- 2. Lock the matching review_flags row.
  SELECT
    f.generation,
    f.input_hash,
    f.verdict,
    f.flag_category,
    f.include_in_rating,
    f.reason
  INTO v_flag
  FROM rate.review_flags f
  WHERE f.review_id = p_review_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN QUERY
    SELECT
      false,
      p_review_id,
      v_master_id,
      v_item_id,
      NULL::text,
      NULL::text,
      NULL::boolean,
      NULL::text,
      v_review.helpfulness_weight;
    RETURN;
  END IF;

  -- 3. Verify generation, stored input_hash, and live review content hash.
  v_live_hash := rate.review_input_hash(
    v_review.author_name,
    v_review.rating_star,
    v_review.comment
  );

  IF p_generation IS NULL
     OR p_input_hash IS NULL
     OR v_flag.generation IS DISTINCT FROM p_generation
     OR v_flag.input_hash IS DISTINCT FROM p_input_hash
     OR p_input_hash IS DISTINCT FROM v_live_hash THEN
    RETURN QUERY
    SELECT
      false,
      p_review_id,
      v_master_id,
      v_item_id,
      v_flag.verdict,
      v_flag.flag_category,
      v_flag.include_in_rating,
      v_flag.reason,
      v_review.helpfulness_weight;
    RETURN;
  END IF;

  -- 4. Atomically commit verdict on rate.review_flags.
  --    Advance generation so a slow/retried concurrent caller holding the old
  --    generation fails closed (applied = false) instead of overwriting.
  --    Reset stale fake_probability when verdict changes and p_probability is NULL.
  --    Trigger trg_review_flags_sync_weight synchronously updates
  --    rate.reviews.helpfulness_weight.
  UPDATE rate.review_flags f
  SET verdict = p_verdict,
      flag_category = p_flag_category,
      include_in_rating = p_include_in_rating,
      reason = p_reason,
      fake_probability = CASE
        WHEN p_probability IS NOT NULL THEN p_probability
        WHEN p_verdict IS DISTINCT FROM f.verdict THEN NULL
        ELSE f.fake_probability
      END,
      signals = COALESCE(p_signals, f.signals),
      detector = p_detector,
      detector_version = v_clean_detector_version,
      generation = f.generation + 1,
      analyzed_at = pg_catalog.now()
  WHERE f.review_id = p_review_id
  RETURNING f.verdict, f.flag_category, f.include_in_rating, f.reason
  INTO v_new_verdict, v_new_flag_category, v_new_include, v_new_reason;

  -- 5. Refresh master product and/or item rating aggregates.
  IF v_master_id IS NOT NULL THEN
    PERFORM rate.refresh_master_product_rating(v_master_id);
    IF v_item_id IS NOT NULL AND v_master_item_id IS DISTINCT FROM v_item_id THEN
      PERFORM rate.refresh_item_rating(v_item_id);
    END IF;
  ELSIF v_item_id IS NOT NULL THEN
    PERFORM rate.refresh_item_rating(v_item_id);
  END IF;

  -- 6. Read back synchronized helpfulness_weight and return applied = true.
  SELECT r.helpfulness_weight
  INTO v_weight
  FROM rate.reviews r
  WHERE r.id = p_review_id;

  RETURN QUERY
  SELECT
    true,
    p_review_id,
    v_master_id,
    v_item_id,
    v_new_verdict,
    v_new_flag_category,
    v_new_include,
    v_new_reason,
    v_weight;
END;
$$;

REVOKE ALL ON FUNCTION rate.commit_community_review_verdict(
  uuid, bigint, text, text, text, boolean, text, numeric, jsonb, text, text
) FROM PUBLIC, anon, authenticated, service_role;

DO $$
BEGIN
  IF pg_catalog.to_regrole('authenticator') IS NOT NULL THEN
    REVOKE ALL ON FUNCTION rate.commit_community_review_verdict(
      uuid, bigint, text, text, text, boolean, text, numeric, jsonb, text, text
    ) FROM authenticator;
  END IF;
  IF pg_catalog.to_regrole('rate_worker') IS NOT NULL THEN
    REVOKE ALL ON FUNCTION rate.commit_community_review_verdict(
      uuid, bigint, text, text, text, boolean, text, numeric, jsonb, text, text
    ) FROM rate_worker;
  END IF;
END $$;

GRANT EXECUTE ON FUNCTION rate.commit_community_review_verdict(
  uuid, bigint, text, text, text, boolean, text, numeric, jsonb, text, text
) TO service_role;

COMMENT ON FUNCTION rate.commit_community_review_verdict(
  uuid, bigint, text, text, text, boolean, text, numeric, jsonb, text, text
) IS 'Atomically commits a community review moderation verdict with generation + input_hash CAS guard, detector allowlist, weight sync, and master/item rating refresh (DOS/Rate#4638).';

-- Post-condition verification
DO $verify$
DECLARE
  v_fn_oid        regprocedure := 'rate.commit_community_review_verdict(uuid,bigint,text,text,text,boolean,text,numeric,jsonb,text,text)'::regprocedure;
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
