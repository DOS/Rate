-- =============================================================================
-- Migration: 20270120800000_rate_commit_community_review_verdict_hardening.sql
-- Purpose (Open-Core reference mirror, Refs DOS/Rate#4777, DOS/Rate#4638,
--   DOS/Rate#4662, DOS/DOS.Me#3240, DOS/DOS.Me#3327):
--   Synchronize the Open-Core reference mirror of
--   `rate.review_moderation_rejections`, `rate.commit_community_review_verdict`,
--   and its rejection-preservation triggers to 100% parity with the hardened
--   Shared Prod carrier migration shipped in DOS.Me Batch A18
--   (`20270120939960_prod_carrier_3240_rate_commit_community_review_verdict.sql`):
--   1. Bounded `SET LOCAL lock_timeout = '5s'` inside transaction.
--   2. Strict `^v[0-9]+-admin$` regex for human-admin override detection.
--   3. Fail-closed (`applied = false`) on non-admin approvals whenever an
--      active (`cleared_at IS NULL`) `rate.review_moderation_rejections`
--      tombstone row exists (including replacement reviews after
--      delete-and-resubmit or edit-reset).
--   4. Reject `include_in_rating = true` with `verdict = 'fake'` or spam
--      `flag_category` (`ERRCODE = '22023'`).
--   5. Align `rate.review_moderation_rejections` schema (`author_user_id` FK,
--      nullable `master_product_id` + `review_moderation_rejections_target_present`
--      CHECK, unique constraint/index names, no `DELETE` grant for
--      `service_role`), `rate.reviews_record_flagged_deletion()` trigger, and
--      `rate.review_flags_record_rejection_on_reset()` trigger.
--
-- IMPORTANT: This file is the Open-Core reference mirror in `DOS/Rate`.
-- Official deployment to shared Prod Supabase (`gulptwduchsjcsbndmua`) is
-- executed strictly through the `DOS/DOS.Me/supabase/migrations/` ledger.
--
-- Replay-safe: safe to execute twice consecutively on PostgreSQL 17.
-- =============================================================================

BEGIN;

SET LOCAL lock_timeout = '5s';

-- -----------------------------------------------------------------------------
-- 1. Durable Rejection Ledger (rate.review_moderation_rejections)
-- -----------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS rate.review_moderation_rejections (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  author_key text NOT NULL,
  author_user_id uuid NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  master_product_id uuid NULL,
  item_id uuid NULL,
  scope_key text NOT NULL,
  last_verdict text NOT NULL CHECK (last_verdict IN ('fake', 'suspicious')),
  last_flag_category text NULL CHECK (
    last_flag_category IS NULL
    OR last_flag_category IN (
      'authentic',
      'low_value_coin_spam',
      'seeding_fake',
      'competitor_sabotage',
      'review_bombing'
    )
  ),
  rejected_at timestamptz NOT NULL DEFAULT now(),
  cleared_at timestamptz NULL,
  CONSTRAINT review_moderation_rejections_target_present
    CHECK (master_product_id IS NOT NULL OR item_id IS NOT NULL),
  CONSTRAINT review_moderation_rejections_author_scope_key
    UNIQUE (author_key, scope_key)
);

ALTER TABLE rate.review_moderation_rejections OWNER TO postgres;

ALTER TABLE rate.review_moderation_rejections
  ADD COLUMN IF NOT EXISTS author_user_id uuid NULL REFERENCES auth.users(id) ON DELETE CASCADE;

ALTER TABLE rate.review_moderation_rejections
  ALTER COLUMN master_product_id DROP NOT NULL;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_constraint
    WHERE conrelid = 'rate.review_moderation_rejections'::regclass
      AND conname = 'review_moderation_rejections_target_present'
  ) THEN
    ALTER TABLE rate.review_moderation_rejections
      ADD CONSTRAINT review_moderation_rejections_target_present
      CHECK (master_product_id IS NOT NULL OR item_id IS NOT NULL);
  END IF;

  IF EXISTS (
    SELECT 1
    FROM pg_catalog.pg_constraint
    WHERE conrelid = 'rate.review_moderation_rejections'::regclass
      AND conname = 'review_moderation_rejections_author_scope_unique'
  ) AND NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_constraint
    WHERE conrelid = 'rate.review_moderation_rejections'::regclass
      AND conname = 'review_moderation_rejections_author_scope_key'
  ) THEN
    ALTER TABLE rate.review_moderation_rejections
      RENAME CONSTRAINT review_moderation_rejections_author_scope_unique
      TO review_moderation_rejections_author_scope_key;
  ELSIF NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_constraint
    WHERE conrelid = 'rate.review_moderation_rejections'::regclass
      AND conname = 'review_moderation_rejections_author_scope_key'
  ) THEN
    ALTER TABLE rate.review_moderation_rejections
      ADD CONSTRAINT review_moderation_rejections_author_scope_key
      UNIQUE (author_key, scope_key);
  END IF;
END $$;

DROP INDEX IF EXISTS rate.idx_review_moderation_rejections_active_master;
DROP INDEX IF EXISTS rate.idx_review_moderation_rejections_active_item;

CREATE INDEX IF NOT EXISTS idx_rate_review_mod_rejections_author_master_active
  ON rate.review_moderation_rejections (author_key, master_product_id)
  WHERE cleared_at IS NULL AND master_product_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_rate_review_mod_rejections_author_item_active
  ON rate.review_moderation_rejections (author_key, item_id)
  WHERE cleared_at IS NULL AND item_id IS NOT NULL;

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

GRANT SELECT, INSERT, UPDATE ON TABLE rate.review_moderation_rejections
  TO service_role;

DROP POLICY IF EXISTS "Service role full access review_moderation_rejections"
  ON rate.review_moderation_rejections;
DROP POLICY IF EXISTS "Service role manages review_moderation_rejections"
  ON rate.review_moderation_rejections;
CREATE POLICY "Service role manages review_moderation_rejections"
  ON rate.review_moderation_rejections
  FOR ALL
  TO service_role
  USING (true)
  WITH CHECK (true);

COMMENT ON TABLE rate.review_moderation_rejections
  IS 'Durable rejection ledger for flagged/rejected community reviews across review deletion (>24h), preventing delete-and-resubmit auto-approve bypasses (DOS/Rate#4638).';

-- -----------------------------------------------------------------------------
-- 2. Atomic Community Review Moderation RPC
-- -----------------------------------------------------------------------------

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
  v_product_item_id uuid;
  v_master_item_id uuid;
  v_author_user_id uuid;
  v_author_key text;
  v_scope_key text;
  v_live_hash text;
  v_new_verdict text;
  v_new_flag_category text;
  v_new_include boolean;
  v_new_reason text;
  v_weight numeric;
  v_clean_detector_version text;
  v_is_admin_override boolean;
  v_has_active_rejection boolean;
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

  IF p_include_in_rating = true
     AND (
       p_verdict = 'fake'
       OR p_flag_category IN (
         'low_value_coin_spam',
         'seeding_fake',
         'competitor_sabotage',
         'review_bombing'
       )
     ) THEN
    RAISE EXCEPTION 'fake or spam-flagged reviews cannot be included in rating'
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
    SELECT p.cluster_id, p.item_id
    INTO v_master_id, v_product_item_id
    FROM rate.products p
    WHERE p.id = v_review.product_id
    FOR SHARE;

    IF FOUND THEN
      v_item_id := COALESCE(v_item_id, v_product_item_id);
    END IF;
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

  -- 3b. Resolve durable author & target scope and enforce active durable
  --     rejections against automated approvals (closes delete-and-resubmit
  --     bypass). Only an explicit versioned human-admin marker (`v<N>-admin`)
  --     may override and clear an active rejection row.
  v_is_admin_override := (v_clean_detector_version ~ '^v[0-9]+-admin$');

  SELECT a.author_user_id
  INTO v_author_user_id
  FROM rate.review_authors a
  WHERE a.review_id = p_review_id;

  SELECT COALESCE(
    v_author_user_id::text,
    (SELECT k.author_key FROM rate.review_author_keys k WHERE k.review_id = p_review_id)
  )
  INTO v_author_key;

  v_scope_key := COALESCE(
    CASE WHEN v_item_id IS NOT NULL THEN 'item:' || v_item_id::text END,
    CASE WHEN v_master_id IS NOT NULL THEN 'master:' || v_master_id::text END
  );

  IF p_include_in_rating = true
     AND NOT v_is_admin_override
     AND v_author_key IS NOT NULL
     AND v_scope_key IS NOT NULL THEN
    SELECT EXISTS (
      SELECT 1
      FROM rate.review_moderation_rejections rj
      WHERE rj.author_key = v_author_key
        AND rj.cleared_at IS NULL
        AND (
          rj.scope_key = v_scope_key
          OR (v_master_id IS NOT NULL AND rj.master_product_id = v_master_id)
          OR (v_item_id IS NOT NULL AND rj.item_id = v_item_id)
        )
    )
    INTO v_has_active_rejection;

    IF v_has_active_rejection THEN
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

  -- 4b. Update durable rejection ledger for community author identity.
  IF v_author_key IS NOT NULL AND v_scope_key IS NOT NULL THEN
    IF p_include_in_rating = false AND p_verdict IN ('fake', 'suspicious') THEN
      INSERT INTO rate.review_moderation_rejections (
        author_key,
        author_user_id,
        master_product_id,
        item_id,
        scope_key,
        last_verdict,
        last_flag_category,
        rejected_at,
        cleared_at
      )
      VALUES (
        v_author_key,
        v_author_user_id,
        v_master_id,
        v_item_id,
        v_scope_key,
        p_verdict,
        p_flag_category,
        pg_catalog.now(),
        NULL
      )
      ON CONFLICT (author_key, scope_key) DO UPDATE
        SET author_user_id = COALESCE(EXCLUDED.author_user_id, rate.review_moderation_rejections.author_user_id),
            master_product_id = COALESCE(EXCLUDED.master_product_id, rate.review_moderation_rejections.master_product_id),
            item_id = COALESCE(EXCLUDED.item_id, rate.review_moderation_rejections.item_id),
            last_verdict = EXCLUDED.last_verdict,
            last_flag_category = EXCLUDED.last_flag_category,
            rejected_at = EXCLUDED.rejected_at,
            cleared_at = NULL;
    ELSIF p_include_in_rating = true AND v_is_admin_override THEN
      UPDATE rate.review_moderation_rejections rj
      SET cleared_at = pg_catalog.now()
      WHERE rj.author_key = v_author_key
        AND rj.cleared_at IS NULL
        AND (
          rj.scope_key = v_scope_key
          OR (v_master_id IS NOT NULL AND rj.master_product_id = v_master_id)
          OR (v_item_id IS NOT NULL AND rj.item_id = v_item_id)
        );
    END IF;
  END IF;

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

ALTER FUNCTION rate.commit_community_review_verdict(
  uuid, bigint, text, text, text, boolean, text, numeric, jsonb, text, text
) OWNER TO postgres;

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
) IS 'Atomically commits a community review moderation verdict with generation + input_hash CAS guard, detector allowlist, durable rejection ledger sync, weight sync, and master/item rating refresh (DOS/Rate#4638).';

-- -----------------------------------------------------------------------------
-- 3. BEFORE DELETE Trigger: Record Flagged/Rejected Community Review Deletions
-- -----------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION rate.reviews_record_flagged_deletion()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_author_user_id uuid;
  v_author_key text;
  v_flag record;
  v_master_id uuid;
  v_item_id uuid;
  v_product_item_id uuid;
  v_scope_key text;
BEGIN
  IF OLD.origin IS DISTINCT FROM 'community' THEN
    RETURN OLD;
  END IF;

  SELECT a.author_user_id
  INTO v_author_user_id
  FROM rate.review_authors a
  WHERE a.review_id = OLD.id;

  SELECT COALESCE(
    v_author_user_id::text,
    (SELECT k.author_key FROM rate.review_author_keys k WHERE k.review_id = OLD.id)
  )
  INTO v_author_key;

  IF v_author_key IS NULL THEN
    RETURN OLD;
  END IF;

  SELECT rf.verdict, rf.flag_category
  INTO v_flag
  FROM rate.review_flags rf
  WHERE rf.review_id = OLD.id
    AND rf.verdict IN ('fake', 'suspicious')
    AND COALESCE(rf.include_in_rating, false) = false;

  IF NOT FOUND THEN
    RETURN OLD;
  END IF;

  v_master_id := NULL;
  v_item_id := OLD.item_id;

  IF OLD.product_id IS NOT NULL THEN
    SELECT p.cluster_id, p.item_id
    INTO v_master_id, v_product_item_id
    FROM rate.products p
    WHERE p.id = OLD.product_id;

    IF FOUND THEN
      v_item_id := COALESCE(v_item_id, v_product_item_id);
    END IF;
  END IF;

  IF v_master_id IS NOT NULL AND v_item_id IS NULL THEN
    SELECT m.item_id
    INTO v_item_id
    FROM rate.master_products m
    WHERE m.id = v_master_id;
  END IF;

  v_scope_key := COALESCE(
    CASE WHEN v_item_id IS NOT NULL THEN 'item:' || v_item_id::text END,
    CASE WHEN v_master_id IS NOT NULL THEN 'master:' || v_master_id::text END
  );

  IF v_scope_key IS NULL THEN
    RETURN OLD;
  END IF;

  INSERT INTO rate.review_moderation_rejections (
    author_key,
    author_user_id,
    master_product_id,
    item_id,
    scope_key,
    last_verdict,
    last_flag_category,
    rejected_at,
    cleared_at
  )
  VALUES (
    v_author_key,
    v_author_user_id,
    v_master_id,
    v_item_id,
    v_scope_key,
    v_flag.verdict,
    v_flag.flag_category,
    pg_catalog.now(),
    NULL
  )
  ON CONFLICT (author_key, scope_key) DO UPDATE
    SET author_user_id = COALESCE(EXCLUDED.author_user_id, rate.review_moderation_rejections.author_user_id),
        master_product_id = COALESCE(EXCLUDED.master_product_id, rate.review_moderation_rejections.master_product_id),
        item_id = COALESCE(EXCLUDED.item_id, rate.review_moderation_rejections.item_id),
        last_verdict = EXCLUDED.last_verdict,
        last_flag_category = EXCLUDED.last_flag_category,
        rejected_at = EXCLUDED.rejected_at,
        cleared_at = NULL;

  RETURN OLD;
END;
$$;

ALTER FUNCTION rate.reviews_record_flagged_deletion() OWNER TO postgres;

REVOKE ALL ON FUNCTION rate.reviews_record_flagged_deletion()
  FROM PUBLIC, anon, authenticated, service_role;

DO $$
BEGIN
  IF pg_catalog.to_regrole('authenticator') IS NOT NULL THEN
    REVOKE ALL ON FUNCTION rate.reviews_record_flagged_deletion() FROM authenticator;
  END IF;
  IF pg_catalog.to_regrole('rate_worker') IS NOT NULL THEN
    REVOKE ALL ON FUNCTION rate.reviews_record_flagged_deletion() FROM rate_worker;
  END IF;
END $$;

DROP TRIGGER IF EXISTS trg_reviews_record_flagged_deletion ON rate.reviews;
CREATE TRIGGER trg_reviews_record_flagged_deletion
  BEFORE DELETE ON rate.reviews
  FOR EACH ROW
  EXECUTE FUNCTION rate.reviews_record_flagged_deletion();

DROP FUNCTION IF EXISTS rate.record_flagged_review_deletion();

-- -----------------------------------------------------------------------------
-- 4. BEFORE UPDATE Trigger on rate.review_flags: Preserve Rejection on Edit Reset
-- -----------------------------------------------------------------------------
-- Closes the flagged -> edit-to-clean (unanalyzed) -> delete -> resubmit bypass:
-- when edit_community_review resets a regex-flagged or rejected review_flags row
-- from ('fake', 'suspicious') with include_in_rating = false back to 'unanalyzed',
-- record the durable rejection before the flag state is overwritten.

CREATE OR REPLACE FUNCTION rate.review_flags_record_rejection_on_reset()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_review record;
  v_author_user_id uuid;
  v_author_key text;
  v_master_id uuid;
  v_item_id uuid;
  v_product_item_id uuid;
  v_scope_key text;
BEGIN
  IF OLD.verdict NOT IN ('fake', 'suspicious')
     OR COALESCE(OLD.include_in_rating, false) = true
     OR NEW.verdict IS DISTINCT FROM 'unanalyzed' THEN
    RETURN NEW;
  END IF;

  SELECT r.id, r.product_id, r.item_id
  INTO v_review
  FROM rate.reviews r
  WHERE r.id = OLD.review_id
    AND r.origin = 'community';

  IF NOT FOUND THEN
    RETURN NEW;
  END IF;

  SELECT a.author_user_id
  INTO v_author_user_id
  FROM rate.review_authors a
  WHERE a.review_id = OLD.review_id;

  SELECT COALESCE(
    v_author_user_id::text,
    (SELECT k.author_key FROM rate.review_author_keys k WHERE k.review_id = OLD.review_id)
  )
  INTO v_author_key;

  IF v_author_key IS NULL THEN
    RETURN NEW;
  END IF;

  v_master_id := NULL;
  v_item_id := v_review.item_id;

  IF v_review.product_id IS NOT NULL THEN
    SELECT p.cluster_id, p.item_id
    INTO v_master_id, v_product_item_id
    FROM rate.products p
    WHERE p.id = v_review.product_id;

    IF FOUND THEN
      v_item_id := COALESCE(v_item_id, v_product_item_id);
    END IF;
  END IF;

  IF v_master_id IS NOT NULL AND v_item_id IS NULL THEN
    SELECT m.item_id
    INTO v_item_id
    FROM rate.master_products m
    WHERE m.id = v_master_id;
  END IF;

  v_scope_key := COALESCE(
    CASE WHEN v_item_id IS NOT NULL THEN 'item:' || v_item_id::text END,
    CASE WHEN v_master_id IS NOT NULL THEN 'master:' || v_master_id::text END
  );

  IF v_scope_key IS NULL THEN
    RETURN NEW;
  END IF;

  INSERT INTO rate.review_moderation_rejections (
    author_key,
    author_user_id,
    master_product_id,
    item_id,
    scope_key,
    last_verdict,
    last_flag_category,
    rejected_at,
    cleared_at
  )
  VALUES (
    v_author_key,
    v_author_user_id,
    v_master_id,
    v_item_id,
    v_scope_key,
    OLD.verdict,
    OLD.flag_category,
    pg_catalog.now(),
    NULL
  )
  ON CONFLICT (author_key, scope_key) DO UPDATE
    SET author_user_id = COALESCE(EXCLUDED.author_user_id, rate.review_moderation_rejections.author_user_id),
        master_product_id = COALESCE(EXCLUDED.master_product_id, rate.review_moderation_rejections.master_product_id),
        item_id = COALESCE(EXCLUDED.item_id, rate.review_moderation_rejections.item_id),
        last_verdict = EXCLUDED.last_verdict,
        last_flag_category = EXCLUDED.last_flag_category,
        rejected_at = EXCLUDED.rejected_at,
        cleared_at = NULL;

  RETURN NEW;
END;
$$;

ALTER FUNCTION rate.review_flags_record_rejection_on_reset() OWNER TO postgres;

REVOKE ALL ON FUNCTION rate.review_flags_record_rejection_on_reset()
  FROM PUBLIC, anon, authenticated, service_role;

DO $$
BEGIN
  IF pg_catalog.to_regrole('authenticator') IS NOT NULL THEN
    REVOKE ALL ON FUNCTION rate.review_flags_record_rejection_on_reset() FROM authenticator;
  END IF;
  IF pg_catalog.to_regrole('rate_worker') IS NOT NULL THEN
    REVOKE ALL ON FUNCTION rate.review_flags_record_rejection_on_reset() FROM rate_worker;
  END IF;
END $$;

DROP TRIGGER IF EXISTS trg_review_flags_record_rejection_on_reset ON rate.review_flags;
CREATE TRIGGER trg_review_flags_record_rejection_on_reset
  BEFORE UPDATE OF verdict ON rate.review_flags
  FOR EACH ROW
  EXECUTE FUNCTION rate.review_flags_record_rejection_on_reset();

-- -----------------------------------------------------------------------------
-- 5. Post-Condition Verification
-- -----------------------------------------------------------------------------

DO $verify$
DECLARE
  v_rls boolean;
  v_master_notnull boolean;
  v_rpc_oid regprocedure := 'rate.commit_community_review_verdict(uuid,bigint,text,text,text,boolean,text,numeric,jsonb,text,text)'::regprocedure;
  v_del_oid regprocedure := 'rate.reviews_record_flagged_deletion()'::regprocedure;
  v_rst_oid regprocedure := 'rate.review_flags_record_rejection_on_reset()'::regprocedure;
  v_fn_oid regprocedure;
  v_secdef boolean;
  v_proconfig text[];
  v_anon_oid oid := pg_catalog.to_regrole('anon');
  v_auth_oid oid := pg_catalog.to_regrole('authenticated');
  v_service_oid oid := pg_catalog.to_regrole('service_role');
  v_authenticator_oid oid := pg_catalog.to_regrole('authenticator');
  v_worker_oid oid := pg_catalog.to_regrole('rate_worker');
BEGIN
  SELECT relrowsecurity INTO v_rls
  FROM pg_catalog.pg_class
  WHERE oid = 'rate.review_moderation_rejections'::regclass;

  IF NOT COALESCE(v_rls, false) THEN
    RAISE EXCEPTION 'rate.review_moderation_rejections must have RLS enabled';
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_attribute
    WHERE attrelid = 'rate.review_moderation_rejections'::regclass
      AND attname = 'author_user_id'
      AND NOT attisdropped
  ) THEN
    RAISE EXCEPTION 'rate.review_moderation_rejections.author_user_id column is missing';
  END IF;

  SELECT attnotnull INTO v_master_notnull
  FROM pg_catalog.pg_attribute
  WHERE attrelid = 'rate.review_moderation_rejections'::regclass
    AND attname = 'master_product_id'
    AND NOT attisdropped;

  IF COALESCE(v_master_notnull, true) THEN
    RAISE EXCEPTION 'rate.review_moderation_rejections.master_product_id must be nullable';
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_constraint
    WHERE conrelid = 'rate.review_moderation_rejections'::regclass
      AND conname = 'review_moderation_rejections_target_present'
  ) THEN
    RAISE EXCEPTION 'review_moderation_rejections_target_present constraint is missing';
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_constraint
    WHERE conrelid = 'rate.review_moderation_rejections'::regclass
      AND conname = 'review_moderation_rejections_author_scope_key'
  ) THEN
    RAISE EXCEPTION 'review_moderation_rejections_author_scope_key constraint is missing';
  END IF;

  IF v_service_oid IS NOT NULL THEN
    IF NOT (
      pg_catalog.has_table_privilege(v_service_oid, 'rate.review_moderation_rejections', 'SELECT')
      AND pg_catalog.has_table_privilege(v_service_oid, 'rate.review_moderation_rejections', 'INSERT')
      AND pg_catalog.has_table_privilege(v_service_oid, 'rate.review_moderation_rejections', 'UPDATE')
    ) THEN
      RAISE EXCEPTION 'service_role must have SELECT, INSERT, UPDATE on rate.review_moderation_rejections';
    END IF;
    IF pg_catalog.has_table_privilege(v_service_oid, 'rate.review_moderation_rejections', 'DELETE') THEN
      RAISE EXCEPTION 'service_role must not have DELETE on rate.review_moderation_rejections';
    END IF;
  END IF;

  FOREACH v_fn_oid IN ARRAY ARRAY[v_rpc_oid, v_del_oid, v_rst_oid] LOOP
    SELECT prosecdef, proconfig
    INTO v_secdef, v_proconfig
    FROM pg_catalog.pg_proc
    WHERE oid = v_fn_oid;

    IF NOT COALESCE(v_secdef, false) THEN
      RAISE EXCEPTION '% must be SECURITY DEFINER', v_fn_oid;
    END IF;

    IF NOT (COALESCE(v_proconfig, ARRAY[]::text[]) && ARRAY['search_path=', 'search_path=""']) THEN
      RAISE EXCEPTION '% must pin SET search_path = ''''', v_fn_oid;
    END IF;

    IF pg_catalog.has_function_privilege('public', v_fn_oid, 'EXECUTE') THEN
      RAISE EXCEPTION 'PUBLIC must not have EXECUTE on %', v_fn_oid;
    END IF;

    IF v_anon_oid IS NOT NULL AND pg_catalog.has_function_privilege(v_anon_oid, v_fn_oid, 'EXECUTE') THEN
      RAISE EXCEPTION 'anon must not have EXECUTE on %', v_fn_oid;
    END IF;

    IF v_auth_oid IS NOT NULL AND pg_catalog.has_function_privilege(v_auth_oid, v_fn_oid, 'EXECUTE') THEN
      RAISE EXCEPTION 'authenticated must not have EXECUTE on %', v_fn_oid;
    END IF;

    IF v_authenticator_oid IS NOT NULL AND pg_catalog.has_function_privilege(v_authenticator_oid, v_fn_oid, 'EXECUTE') THEN
      RAISE EXCEPTION 'authenticator must not have EXECUTE on %', v_fn_oid;
    END IF;

    IF v_worker_oid IS NOT NULL AND pg_catalog.has_function_privilege(v_worker_oid, v_fn_oid, 'EXECUTE') THEN
      RAISE EXCEPTION 'rate_worker must not have EXECUTE on %', v_fn_oid;
    END IF;
  END LOOP;

  IF v_service_oid IS NOT NULL AND NOT pg_catalog.has_function_privilege(v_service_oid, v_rpc_oid, 'EXECUTE') THEN
    RAISE EXCEPTION 'service_role must have EXECUTE on rate.commit_community_review_verdict';
  END IF;

  IF pg_catalog.to_regprocedure('rate.record_flagged_review_deletion()') IS NOT NULL THEN
    RAISE EXCEPTION 'legacy rate.record_flagged_review_deletion() should have been dropped';
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_trigger
    WHERE tgrelid = 'rate.reviews'::regclass
      AND tgname = 'trg_reviews_record_flagged_deletion'
      AND tgfoid = v_del_oid
      AND NOT tgisinternal
  ) THEN
    RAISE EXCEPTION 'trg_reviews_record_flagged_deletion must call rate.reviews_record_flagged_deletion()';
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_trigger
    WHERE tgrelid = 'rate.review_flags'::regclass
      AND tgname = 'trg_review_flags_record_rejection_on_reset'
      AND tgfoid = v_rst_oid
      AND NOT tgisinternal
  ) THEN
    RAISE EXCEPTION 'trg_review_flags_record_rejection_on_reset must call rate.review_flags_record_rejection_on_reset()';
  END IF;
END
$verify$;

COMMIT;
