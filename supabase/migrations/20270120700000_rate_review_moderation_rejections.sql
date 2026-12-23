-- =============================================================================
-- Migration: 20270120700000_rate_review_moderation_rejections.sql
-- Purpose (Open-Core reference mirror, Refs DOS/Rate#4638, DOS/DOS.Me#3242):
--   Persist durable moderation rejections across edits and deletions (> 24h)
--   so an author whose community review was flagged or rejected by a moderator
--   cannot wait out the 24h quota ledger, delete the review, and get a clean
--   resubmission auto-approved.
--
-- IMPORTANT: This file is the Open-Core reference mirror in `DOS/Rate`.
-- Official deployment to shared Prod Supabase (`gulptwduchsjcsbndmua`) is
-- executed strictly through the `DOS/DOS.Me/supabase/migrations/` ledger.
--
-- Replay-safe: safe to execute twice consecutively on PostgreSQL 17.
-- =============================================================================

BEGIN;

SET LOCAL lock_timeout = '5s';

-- =============================================================================
-- 1. Durable Rejection Ledger (`rate.review_moderation_rejections`)
-- =============================================================================
-- No FK / ON DELETE CASCADE from `rate.reviews` and no 24h purge: rows survive
-- review deletion permanently until an admin explicitly approves a subsequent
-- submission for the same (author_key, scope_key).

CREATE TABLE IF NOT EXISTS rate.review_moderation_rejections (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  author_key text NOT NULL,
  master_product_id uuid NOT NULL,
  item_id uuid NULL,
  scope_key text NOT NULL,
  last_verdict text NOT NULL CHECK (last_verdict IN ('fake', 'suspicious')),
  last_flag_category text NULL CHECK (
    last_flag_category IS NULL OR last_flag_category IN (
      'authentic',
      'low_value_coin_spam',
      'seeding_fake',
      'competitor_sabotage',
      'review_bombing'
    )
  ),
  rejected_at timestamptz NOT NULL DEFAULT now(),
  cleared_at timestamptz NULL,
  CONSTRAINT review_moderation_rejections_author_scope_unique UNIQUE (author_key, scope_key)
);

CREATE INDEX IF NOT EXISTS idx_review_moderation_rejections_active_master
  ON rate.review_moderation_rejections (author_key, master_product_id)
  WHERE cleared_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_review_moderation_rejections_active_item
  ON rate.review_moderation_rejections (author_key, item_id)
  WHERE cleared_at IS NULL AND item_id IS NOT NULL;

COMMENT ON TABLE rate.review_moderation_rejections IS
  'Durable per-author/per-target moderation rejection tombstones that survive review deletion (> 24h) until explicitly cleared by admin approval (DOS/Rate#4638).';

ALTER TABLE rate.review_moderation_rejections ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE rate.review_moderation_rejections
  FROM PUBLIC, anon, authenticated, service_role;

DO $$
BEGIN
  IF pg_catalog.to_regrole('authenticator') IS NOT NULL THEN
    REVOKE ALL ON TABLE rate.review_moderation_rejections FROM authenticator;
  END IF;
  IF pg_catalog.to_regrole('rate_worker') IS NOT NULL THEN
    REVOKE ALL ON TABLE rate.review_moderation_rejections FROM rate_worker;
  END IF;
END $$;

GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE rate.review_moderation_rejections
  TO service_role;

DROP POLICY IF EXISTS "Service role full access review_moderation_rejections"
  ON rate.review_moderation_rejections;
CREATE POLICY "Service role full access review_moderation_rejections"
  ON rate.review_moderation_rejections
  FOR ALL
  TO service_role
  USING (true)
  WITH CHECK (true);

-- =============================================================================
-- 2. BEFORE DELETE Trigger on `rate.reviews`
-- =============================================================================
-- Records any deleted community review whose latest `review_flags.verdict` is
-- `fake` or `suspicious`, regardless of review age (> 24h).

CREATE OR REPLACE FUNCTION rate.record_flagged_review_deletion()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_flag_verdict text;
  v_flag_category text;
  v_author_uid uuid;
  v_master_id uuid;
  v_item_id uuid;
  v_scope_key text;
BEGIN
  IF OLD.origin IS DISTINCT FROM 'community' THEN
    RETURN OLD;
  END IF;

  SELECT f.verdict, f.flag_category
  INTO v_flag_verdict, v_flag_category
  FROM rate.review_flags f
  WHERE f.review_id = OLD.id;

  IF v_flag_verdict IS NULL OR v_flag_verdict NOT IN ('fake', 'suspicious') THEN
    RETURN OLD;
  END IF;

  SELECT a.author_user_id
  INTO v_author_uid
  FROM rate.review_authors a
  WHERE a.review_id = OLD.id;

  IF v_author_uid IS NULL THEN
    RETURN OLD;
  END IF;

  v_master_id := NULL;
  v_item_id := OLD.item_id;

  IF OLD.product_id IS NOT NULL THEN
    SELECT p.cluster_id, COALESCE(v_item_id, p.item_id)
    INTO v_master_id, v_item_id
    FROM rate.products p
    WHERE p.id = OLD.product_id;
  END IF;

  IF v_master_id IS NOT NULL AND v_item_id IS NULL THEN
    SELECT m.item_id
    INTO v_item_id
    FROM rate.master_products m
    WHERE m.id = v_master_id;
  END IF;

  IF v_master_id IS NULL AND v_item_id IS NOT NULL THEN
    SELECT m.id
    INTO v_master_id
    FROM rate.master_products m
    WHERE m.item_id = v_item_id
    ORDER BY m.id
    LIMIT 1;
  END IF;

  IF v_master_id IS NULL AND v_item_id IS NULL THEN
    RETURN OLD;
  END IF;

  v_scope_key := CASE
    WHEN v_item_id IS NOT NULL THEN 'item:' || v_item_id::text
    ELSE 'master:' || v_master_id::text
  END;

  INSERT INTO rate.review_moderation_rejections (
    author_key,
    master_product_id,
    item_id,
    scope_key,
    last_verdict,
    last_flag_category,
    rejected_at,
    cleared_at
  )
  VALUES (
    v_author_uid::text,
    COALESCE(v_master_id, v_item_id),
    v_item_id,
    v_scope_key,
    v_flag_verdict,
    v_flag_category,
    pg_catalog.now(),
    NULL
  )
  ON CONFLICT (author_key, scope_key) DO UPDATE
  SET master_product_id = EXCLUDED.master_product_id,
      item_id = COALESCE(EXCLUDED.item_id, rate.review_moderation_rejections.item_id),
      last_verdict = EXCLUDED.last_verdict,
      last_flag_category = EXCLUDED.last_flag_category,
      rejected_at = EXCLUDED.rejected_at,
      cleared_at = NULL;

  RETURN OLD;
END;
$$;

REVOKE ALL ON FUNCTION rate.record_flagged_review_deletion()
  FROM PUBLIC, anon, authenticated, service_role;

DROP TRIGGER IF EXISTS trg_reviews_record_flagged_deletion ON rate.reviews;
CREATE TRIGGER trg_reviews_record_flagged_deletion
  BEFORE DELETE ON rate.reviews
  FOR EACH ROW
  EXECUTE FUNCTION rate.record_flagged_review_deletion();

-- =============================================================================
-- 3. Update `rate.commit_community_review_verdict` to maintain tombstones
-- =============================================================================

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
  v_author_uid uuid;
  v_effective_master_id uuid;
  v_scope_key text;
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

  -- Canonical lock order matching edit_community_review & store_review_values.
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

  -- 5. Maintain durable moderation rejection tombstone.
  SELECT a.author_user_id
  INTO v_author_uid
  FROM rate.review_authors a
  WHERE a.review_id = p_review_id;

  IF v_author_uid IS NOT NULL AND (v_master_id IS NOT NULL OR v_item_id IS NOT NULL) THEN
    v_effective_master_id := v_master_id;
    IF v_effective_master_id IS NULL AND v_item_id IS NOT NULL THEN
      SELECT m.id
      INTO v_effective_master_id
      FROM rate.master_products m
      WHERE m.item_id = v_item_id
      ORDER BY m.id
      LIMIT 1;
    END IF;
    v_scope_key := CASE
      WHEN v_item_id IS NOT NULL THEN 'item:' || v_item_id::text
      ELSE 'master:' || v_master_id::text
    END;

    IF p_include_in_rating = false AND p_verdict IN ('fake', 'suspicious') THEN
      INSERT INTO rate.review_moderation_rejections (
        author_key,
        master_product_id,
        item_id,
        scope_key,
        last_verdict,
        last_flag_category,
        rejected_at,
        cleared_at
      )
      VALUES (
        v_author_uid::text,
        COALESCE(v_effective_master_id, v_item_id),
        v_item_id,
        v_scope_key,
        p_verdict,
        p_flag_category,
        pg_catalog.now(),
        NULL
      )
      ON CONFLICT (author_key, scope_key) DO UPDATE
      SET master_product_id = EXCLUDED.master_product_id,
          item_id = COALESCE(EXCLUDED.item_id, rate.review_moderation_rejections.item_id),
          last_verdict = EXCLUDED.last_verdict,
          last_flag_category = EXCLUDED.last_flag_category,
          rejected_at = EXCLUDED.rejected_at,
          cleared_at = NULL;
    ELSIF p_include_in_rating = true AND v_clean_detector_version LIKE '%admin%' THEN
      UPDATE rate.review_moderation_rejections r
      SET cleared_at = pg_catalog.now()
      WHERE r.author_key = v_author_uid::text
        AND r.cleared_at IS NULL
        AND (
          r.scope_key = v_scope_key
          OR (v_item_id IS NOT NULL AND r.item_id = v_item_id)
          OR (v_effective_master_id IS NOT NULL AND r.master_product_id = v_effective_master_id)
        );
    END IF;
  END IF;

  -- 6. Refresh master product and/or item rating aggregates.
  IF v_master_id IS NOT NULL THEN
    PERFORM rate.refresh_master_product_rating(v_master_id);
    IF v_item_id IS NOT NULL AND v_master_item_id IS DISTINCT FROM v_item_id THEN
      PERFORM rate.refresh_item_rating(v_item_id);
    END IF;
  ELSIF v_item_id IS NOT NULL THEN
    PERFORM rate.refresh_item_rating(v_item_id);
  END IF;

  -- 7. Read back synchronized helpfulness_weight and return applied = true.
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

-- =============================================================================
-- 4. Post-Condition Verification
-- =============================================================================

DO $verify$
DECLARE
  v_rls boolean;
  v_fn_oid regprocedure := 'rate.record_flagged_review_deletion()'::regprocedure;
  v_proconfig text[];
BEGIN
  SELECT relrowsecurity INTO v_rls
  FROM pg_catalog.pg_class
  WHERE oid = 'rate.review_moderation_rejections'::regclass;

  IF NOT COALESCE(v_rls, false) THEN
    RAISE EXCEPTION 'rate.review_moderation_rejections must have RLS enabled';
  END IF;

  SELECT proconfig INTO v_proconfig
  FROM pg_catalog.pg_proc
  WHERE oid = v_fn_oid;

  IF NOT (COALESCE(v_proconfig, ARRAY[]::text[]) && ARRAY['search_path=', 'search_path=""']) THEN
    RAISE EXCEPTION 'rate.record_flagged_review_deletion must pin SET search_path = ''''';
  END IF;
END
$verify$;

COMMIT;
