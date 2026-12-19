-- =============================================================================
-- Migration: 20270120580000_rate_onboarding_emails.sql
-- Purpose (Open-Core reference mirror for DOS/DOS.Me#3065, Refs DOS/Rate#4426,
-- DOS/Rate#4417):
--   Standalone Rate.vn onboarding email persistence and atomic claim/complete
--   RPCs in schema `rate`, decoupled from DOS.ID auth emails (no-reply@dos.me):
--   1. Table `rate.user_onboarding_emails`: at-most-once per-user onboarding
--      email ledger storing status (`pending` | `sent` | `failed` | `unknown` |
--      `skipped`), atomic `claim_nonce`, locale (`vi` | `en` | `cs`), provider
--      metadata, and capped `attempt_count` (1..3). Zero PII stored.
--   2. Table `rate.user_email_preferences`: RFC 8058 unsubscribe source of
--      truth per `user_id` (`marketing_unsubscribed_at`).
--   3. Strict `auth.uid()` read-only RLS and least-privilege grants on both
--      tables: `authenticated` may only SELECT its own row (column-level
--      SELECT excluding `claim_nonce` on `rate.user_onboarding_emails`); zero
--      direct writes for `authenticated` or `anon`; zero access for `anon`,
--      `authenticator`, and `rate_worker`; full CRUD for `service_role`.
--   4. Two `SECURITY DEFINER` RPCs with `SET search_path = ''`, `REVOKE ALL`
--      from `PUBLIC, anon, authenticator, rate_worker, service_role`, and
--      `GRANT EXECUTE TO authenticated`:
--      - `rate.claim_onboarding_email(p_locale text DEFAULT 'vi')`
--      - `rate.complete_onboarding_email(p_claim_nonce uuid, p_status text,
--         p_provider_message_id text DEFAULT NULL,
--         p_last_error_code text DEFAULT NULL)`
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
--   DROP FUNCTION IF EXISTS rate.complete_onboarding_email(uuid, text, text, text);
--   DROP FUNCTION IF EXISTS rate.claim_onboarding_email(text);
--   DROP TABLE IF EXISTS rate.user_onboarding_emails;
--   DROP TABLE IF EXISTS rate.user_email_preferences;
--   COMMIT;
-- =============================================================================

BEGIN;

SET LOCAL lock_timeout = '5s';

-- =============================================================================
-- 1. Tables `rate.user_onboarding_emails` & `rate.user_email_preferences`
-- =============================================================================

CREATE TABLE IF NOT EXISTS rate.user_onboarding_emails (
  user_id             uuid PRIMARY KEY
                      REFERENCES auth.users(id) ON DELETE CASCADE,
  locale              text NOT NULL DEFAULT 'vi',
  status              text NOT NULL,
  claim_nonce         uuid NOT NULL DEFAULT gen_random_uuid(),
  provider            text NOT NULL DEFAULT 'brevo',
  provider_message_id text NULL,
  attempt_count       integer NOT NULL DEFAULT 1,
  last_error_code     text NULL,
  sent_at             timestamptz NULL,
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT user_onboarding_emails_locale_check CHECK (
    locale IN ('vi', 'en', 'cs')
  ),
  CONSTRAINT user_onboarding_emails_status_check CHECK (
    status IN ('pending', 'sent', 'failed', 'unknown', 'skipped')
  ),
  CONSTRAINT user_onboarding_emails_provider_check CHECK (
    char_length(provider) BETWEEN 1 AND 64
  ),
  CONSTRAINT user_onboarding_emails_provider_message_id_check CHECK (
    provider_message_id IS NULL OR char_length(provider_message_id) <= 255
  ),
  CONSTRAINT user_onboarding_emails_attempt_count_check CHECK (
    attempt_count BETWEEN 1 AND 3
  ),
  CONSTRAINT user_onboarding_emails_last_error_code_check CHECK (
    last_error_code IS NULL OR char_length(last_error_code) <= 64
  ),
  CONSTRAINT user_onboarding_emails_sent_at_check CHECK (
    (status = 'sent') = (sent_at IS NOT NULL)
  )
);

COMMENT ON TABLE rate.user_onboarding_emails IS
  'At-most-once Rate.vn standalone onboarding email delivery ledger per user (zero PII).';

CREATE TABLE IF NOT EXISTS rate.user_email_preferences (
  user_id                   uuid PRIMARY KEY
                            REFERENCES auth.users(id) ON DELETE CASCADE,
  marketing_unsubscribed_at timestamptz NULL,
  updated_at                timestamptz NOT NULL DEFAULT now()
);

COMMENT ON TABLE rate.user_email_preferences IS
  'RFC 8058 email unsubscribe source of truth per DOS.ID user on Rate.vn (zero PII).';

-- =============================================================================
-- 2. Row Level Security & Least-Privilege Table Grants
-- =============================================================================

ALTER TABLE rate.user_onboarding_emails ENABLE ROW LEVEL SECURITY;
ALTER TABLE rate.user_email_preferences ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE rate.user_onboarding_emails
  FROM PUBLIC, anon, authenticated;
REVOKE ALL ON TABLE rate.user_email_preferences
  FROM PUBLIC, anon, authenticated;

DO $revoke_onboarding_tables_extra_roles$
BEGIN
  IF pg_catalog.to_regrole('authenticator') IS NOT NULL THEN
    REVOKE ALL ON TABLE rate.user_onboarding_emails FROM authenticator;
    REVOKE ALL ON TABLE rate.user_email_preferences FROM authenticator;
  END IF;
  IF pg_catalog.to_regrole('rate_worker') IS NOT NULL THEN
    REVOKE ALL ON TABLE rate.user_onboarding_emails FROM rate_worker;
    REVOKE ALL ON TABLE rate.user_email_preferences FROM rate_worker;
  END IF;
END
$revoke_onboarding_tables_extra_roles$;

GRANT SELECT (
  user_id,
  locale,
  status,
  provider,
  provider_message_id,
  attempt_count,
  last_error_code,
  sent_at,
  created_at,
  updated_at
) ON TABLE rate.user_onboarding_emails
  TO authenticated;
GRANT SELECT ON TABLE rate.user_email_preferences
  TO authenticated;

GRANT ALL ON TABLE rate.user_onboarding_emails
  TO service_role;
GRANT ALL ON TABLE rate.user_email_preferences
  TO service_role;

DROP POLICY IF EXISTS "Users read own onboarding email status" ON rate.user_onboarding_emails;
CREATE POLICY "Users read own onboarding email status"
  ON rate.user_onboarding_emails
  FOR SELECT
  TO authenticated
  USING (user_id = (SELECT auth.uid()));

DROP POLICY IF EXISTS "Service role manages user_onboarding_emails" ON rate.user_onboarding_emails;
CREATE POLICY "Service role manages user_onboarding_emails"
  ON rate.user_onboarding_emails
  FOR ALL
  TO service_role
  USING (true)
  WITH CHECK (true);

DROP POLICY IF EXISTS "Users read own email preferences" ON rate.user_email_preferences;
CREATE POLICY "Users read own email preferences"
  ON rate.user_email_preferences
  FOR SELECT
  TO authenticated
  USING (user_id = (SELECT auth.uid()));

DROP POLICY IF EXISTS "Service role manages user_email_preferences" ON rate.user_email_preferences;
CREATE POLICY "Service role manages user_email_preferences"
  ON rate.user_email_preferences
  FOR ALL
  TO service_role
  USING (true)
  WITH CHECK (true);

-- =============================================================================
-- 3. SECURITY DEFINER RPC: `rate.claim_onboarding_email`
-- =============================================================================

CREATE OR REPLACE FUNCTION rate.claim_onboarding_email(
  p_locale text DEFAULT 'vi'
)
RETURNS TABLE (
  claimed boolean,
  claim_nonce uuid,
  status text,
  attempt_count integer
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_uid           uuid := auth.uid();
  v_claims        jsonb := COALESCE(
    NULLIF(pg_catalog.current_setting('request.jwt.claims', true), '')::jsonb,
    '{}'::jsonb
  );
  v_locale        text;
  v_unsubscribed  boolean := false;
  v_claim_nonce   uuid;
  v_status        text;
  v_attempt_count integer;
BEGIN
  IF v_uid IS NULL OR COALESCE(v_claims ->> 'is_anonymous', 'false') = 'true' THEN
    RAISE EXCEPTION 'Authentication required' USING ERRCODE = '42501';
  END IF;

  v_locale := CASE
    WHEN pg_catalog.lower(pg_catalog.btrim(COALESCE(p_locale, ''))) IN ('vi', 'en', 'cs')
      THEN pg_catalog.lower(pg_catalog.btrim(p_locale))
    ELSE 'vi'
  END;

  -- Check RFC 8058 unsubscribe preference before claiming.
  SELECT COALESCE(ep.marketing_unsubscribed_at IS NOT NULL, false)
  INTO v_unsubscribed
  FROM rate.user_email_preferences ep
  WHERE ep.user_id = v_uid;

  IF COALESCE(v_unsubscribed, false) THEN
    INSERT INTO rate.user_onboarding_emails (
      user_id,
      locale,
      status,
      provider,
      attempt_count
    )
    VALUES (
      v_uid,
      v_locale,
      'skipped',
      'brevo',
      1
    )
    ON CONFLICT (user_id) DO NOTHING;

    UPDATE rate.user_onboarding_emails e
    SET status = 'skipped',
        updated_at = pg_catalog.now()
    WHERE e.user_id = v_uid
      AND e.status = 'failed';

    SELECT e.status, e.attempt_count
    INTO v_status, v_attempt_count
    FROM rate.user_onboarding_emails e
    WHERE e.user_id = v_uid;

    RETURN QUERY SELECT false, NULL::uuid, COALESCE(v_status, 'skipped'::text), COALESCE(v_attempt_count, 1);
    RETURN;
  END IF;

  -- Atomic first-time claim (at-most-once lock).
  INSERT INTO rate.user_onboarding_emails (
    user_id,
    locale,
    status,
    claim_nonce,
    provider,
    attempt_count
  )
  SELECT
    v_uid,
    v_locale,
    'pending',
    pg_catalog.gen_random_uuid(),
    'brevo',
    1
  WHERE NOT EXISTS (
    SELECT 1
    FROM rate.user_email_preferences ep
    WHERE ep.user_id = v_uid
      AND ep.marketing_unsubscribed_at IS NOT NULL
  )
  ON CONFLICT (user_id) DO NOTHING
  RETURNING
    rate.user_onboarding_emails.claim_nonce,
    rate.user_onboarding_emails.status,
    rate.user_onboarding_emails.attempt_count
  INTO v_claim_nonce, v_status, v_attempt_count;

  IF FOUND THEN
    RETURN QUERY SELECT true, v_claim_nonce, v_status, v_attempt_count;
    RETURN;
  END IF;

  -- Conditional atomic reclaim ONLY for status = 'failed' with attempt_count < 3
  -- after the mandatory 15-minute cooldown, rotating claim_nonce in the same
  -- UPDATE. Never reclaims pending, unknown, sent, or skipped.
  UPDATE rate.user_onboarding_emails e
  SET status = 'pending',
      locale = v_locale,
      claim_nonce = pg_catalog.gen_random_uuid(),
      attempt_count = e.attempt_count + 1,
      last_error_code = NULL,
      updated_at = pg_catalog.now()
  WHERE e.user_id = v_uid
    AND e.status = 'failed'
    AND e.attempt_count < 3
    AND e.updated_at <= pg_catalog.now() - interval '15 minutes'
    AND NOT EXISTS (
      SELECT 1
      FROM rate.user_email_preferences ep
      WHERE ep.user_id = v_uid
        AND ep.marketing_unsubscribed_at IS NOT NULL
    )
  RETURNING e.claim_nonce, e.status, e.attempt_count
  INTO v_claim_nonce, v_status, v_attempt_count;

  IF FOUND THEN
    RETURN QUERY SELECT true, v_claim_nonce, v_status, v_attempt_count;
    RETURN;
  END IF;

  -- Handle rare race where user unsubscribed between initial check and write.
  SELECT COALESCE(ep.marketing_unsubscribed_at IS NOT NULL, false)
  INTO v_unsubscribed
  FROM rate.user_email_preferences ep
  WHERE ep.user_id = v_uid;

  IF COALESCE(v_unsubscribed, false) THEN
    INSERT INTO rate.user_onboarding_emails (
      user_id,
      locale,
      status,
      provider,
      attempt_count
    )
    VALUES (
      v_uid,
      v_locale,
      'skipped',
      'brevo',
      1
    )
    ON CONFLICT (user_id) DO NOTHING;

    UPDATE rate.user_onboarding_emails e
    SET status = 'skipped',
        updated_at = pg_catalog.now()
    WHERE e.user_id = v_uid
      AND e.status = 'failed';

    SELECT e.status, e.attempt_count
    INTO v_status, v_attempt_count
    FROM rate.user_onboarding_emails e
    WHERE e.user_id = v_uid;

    RETURN QUERY SELECT false, NULL::uuid, COALESCE(v_status, 'skipped'::text), COALESCE(v_attempt_count, 1);
    RETURN;
  END IF;

  -- Return current non-claimable state without exposing claim_nonce.
  SELECT e.status, e.attempt_count
  INTO v_status, v_attempt_count
  FROM rate.user_onboarding_emails e
  WHERE e.user_id = v_uid;

  RETURN QUERY SELECT false, NULL::uuid, COALESCE(v_status, 'unknown'::text), COALESCE(v_attempt_count, 1);
END;
$$;

COMMENT ON FUNCTION rate.claim_onboarding_email(text) IS
  'Atomically claims at-most-once Rate.vn onboarding email delivery for auth.uid(), respecting RFC 8058 unsubscribe and 15-minute failed retry cooldown (max 3 attempts).';

REVOKE ALL ON FUNCTION rate.claim_onboarding_email(text)
  FROM PUBLIC, anon, authenticated, service_role;

DO $revoke_claim_onboarding_extra_roles$
BEGIN
  IF pg_catalog.to_regrole('authenticator') IS NOT NULL THEN
    REVOKE ALL ON FUNCTION rate.claim_onboarding_email(text) FROM authenticator;
  END IF;
  IF pg_catalog.to_regrole('rate_worker') IS NOT NULL THEN
    REVOKE ALL ON FUNCTION rate.claim_onboarding_email(text) FROM rate_worker;
  END IF;
END
$revoke_claim_onboarding_extra_roles$;

GRANT EXECUTE ON FUNCTION rate.claim_onboarding_email(text)
  TO authenticated;

-- =============================================================================
-- 4. SECURITY DEFINER RPC: `rate.complete_onboarding_email`
-- =============================================================================

CREATE OR REPLACE FUNCTION rate.complete_onboarding_email(
  p_claim_nonce uuid,
  p_status text,
  p_provider_message_id text DEFAULT NULL,
  p_last_error_code text DEFAULT NULL
)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_uid        uuid := auth.uid();
  v_claims     jsonb := COALESCE(
    NULLIF(pg_catalog.current_setting('request.jwt.claims', true), '')::jsonb,
    '{}'::jsonb
  );
  v_msg_id     text;
  v_error_code text;
  v_updated    integer := 0;
BEGIN
  IF v_uid IS NULL OR COALESCE(v_claims ->> 'is_anonymous', 'false') = 'true' THEN
    RAISE EXCEPTION 'Authentication required' USING ERRCODE = '42501';
  END IF;

  IF p_claim_nonce IS NULL THEN
    RAISE EXCEPTION 'p_claim_nonce is required' USING ERRCODE = '22023';
  END IF;

  IF p_status IS NULL OR p_status NOT IN ('sent', 'failed', 'unknown') THEN
    RAISE EXCEPTION 'p_status must be one of sent, failed, unknown' USING ERRCODE = '22023';
  END IF;

  IF p_status = 'sent' THEN
    v_msg_id := pg_catalog.left(
      NULLIF(pg_catalog.btrim(COALESCE(p_provider_message_id, '')), ''),
      255
    );
    v_error_code := NULL;
  ELSE
    v_msg_id := NULL;
    v_error_code := pg_catalog.left(
      NULLIF(pg_catalog.btrim(COALESCE(p_last_error_code, '')), ''),
      64
    );
  END IF;

  UPDATE rate.user_onboarding_emails e
  SET status = p_status,
      provider_message_id = v_msg_id,
      last_error_code = v_error_code,
      sent_at = CASE WHEN p_status = 'sent' THEN pg_catalog.now() ELSE NULL END,
      updated_at = pg_catalog.now()
  WHERE e.user_id = v_uid
    AND e.status = 'pending'
    AND e.claim_nonce = p_claim_nonce;

  GET DIAGNOSTICS v_updated = ROW_COUNT;
  RETURN v_updated = 1;
END;
$$;

COMMENT ON FUNCTION rate.complete_onboarding_email(uuid, text, text, text) IS
  'Finalizes a pending Rate.vn onboarding email attempt for auth.uid() when claim_nonce matches, recording sent/failed/unknown outcome.';

REVOKE ALL ON FUNCTION rate.complete_onboarding_email(uuid, text, text, text)
  FROM PUBLIC, anon, authenticated, service_role;

DO $revoke_complete_onboarding_extra_roles$
BEGIN
  IF pg_catalog.to_regrole('authenticator') IS NOT NULL THEN
    REVOKE ALL ON FUNCTION rate.complete_onboarding_email(uuid, text, text, text) FROM authenticator;
  END IF;
  IF pg_catalog.to_regrole('rate_worker') IS NOT NULL THEN
    REVOKE ALL ON FUNCTION rate.complete_onboarding_email(uuid, text, text, text) FROM rate_worker;
  END IF;
END
$revoke_complete_onboarding_extra_roles$;

GRANT EXECUTE ON FUNCTION rate.complete_onboarding_email(uuid, text, text, text)
  TO authenticated;

-- =============================================================================
-- 5. Post-Condition Verification
-- =============================================================================

DO $verify$
DECLARE
  v_rls_enabled   boolean;
  v_tbl           text;
  v_con           text;
  v_role_oid      oid;
  v_fn_oid        regprocedure;
  v_secdef        boolean;
  v_proconfig     text[];
  v_anon_oid      oid := pg_catalog.to_regrole('anon');
  v_auth_user_oid oid := pg_catalog.to_regrole('authenticated');
  v_auth_oid      oid := pg_catalog.to_regrole('authenticator');
  v_worker_oid    oid := pg_catalog.to_regrole('rate_worker');
  v_service_oid   oid := pg_catalog.to_regrole('service_role');
  v_claim_oid     regprocedure := 'rate.claim_onboarding_email(text)'::regprocedure;
  v_complete_oid  regprocedure := 'rate.complete_onboarding_email(uuid, text, text, text)'::regprocedure;
BEGIN
  -- Verify RLS and primary keys on both tables
  FOREACH v_tbl IN ARRAY ARRAY[
    'user_onboarding_emails',
    'user_email_preferences'
  ] LOOP
    SELECT c.relrowsecurity INTO v_rls_enabled
    FROM pg_catalog.pg_class c
    JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'rate'
      AND c.relname = v_tbl;

    IF v_rls_enabled IS DISTINCT FROM true THEN
      RAISE EXCEPTION 'RLS must be enabled on rate.%', v_tbl;
    END IF;

    IF NOT EXISTS (
      SELECT 1
      FROM pg_catalog.pg_constraint c
      JOIN pg_catalog.pg_class t ON t.oid = c.conrelid
      JOIN pg_catalog.pg_namespace n ON n.oid = t.relnamespace
      WHERE n.nspname = 'rate'
        AND t.relname = v_tbl
        AND c.contype = 'p'
    ) THEN
      RAISE EXCEPTION 'Missing primary key on rate.%', v_tbl;
    END IF;
  END LOOP;

  -- Verify all expected CHECK constraints on rate.user_onboarding_emails
  FOREACH v_con IN ARRAY ARRAY[
    'user_onboarding_emails_locale_check',
    'user_onboarding_emails_status_check',
    'user_onboarding_emails_provider_check',
    'user_onboarding_emails_provider_message_id_check',
    'user_onboarding_emails_attempt_count_check',
    'user_onboarding_emails_last_error_code_check',
    'user_onboarding_emails_sent_at_check'
  ] LOOP
    IF NOT EXISTS (
      SELECT 1
      FROM pg_catalog.pg_constraint c
      JOIN pg_catalog.pg_class t ON t.oid = c.conrelid
      JOIN pg_catalog.pg_namespace n ON n.oid = t.relnamespace
      WHERE n.nspname = 'rate'
        AND t.relname = 'user_onboarding_emails'
        AND c.contype = 'c'
        AND c.conname = v_con
    ) THEN
      RAISE EXCEPTION 'Missing expected CHECK constraint % on rate.user_onboarding_emails', v_con;
    END IF;
  END LOOP;

  -- Verify least-privilege table grants on both tables
  FOREACH v_tbl IN ARRAY ARRAY[
    'rate.user_onboarding_emails',
    'rate.user_email_preferences'
  ] LOOP
    -- Zero access for anon, authenticator, rate_worker
    FOREACH v_role_oid IN ARRAY ARRAY[v_anon_oid, v_auth_oid, v_worker_oid] LOOP
      IF v_role_oid IS NOT NULL THEN
        IF pg_catalog.has_table_privilege(v_role_oid, v_tbl, 'SELECT')
           OR pg_catalog.has_table_privilege(v_role_oid, v_tbl, 'INSERT')
           OR pg_catalog.has_table_privilege(v_role_oid, v_tbl, 'UPDATE')
           OR pg_catalog.has_table_privilege(v_role_oid, v_tbl, 'DELETE') THEN
          RAISE EXCEPTION 'Role % must not have any table privileges on %', v_role_oid::regrole, v_tbl;
        END IF;
      END IF;
    END LOOP;

    -- authenticated has zero direct writes on either table
    IF v_auth_user_oid IS NOT NULL THEN
      IF pg_catalog.has_table_privilege(v_auth_user_oid, v_tbl, 'INSERT')
         OR pg_catalog.has_table_privilege(v_auth_user_oid, v_tbl, 'UPDATE')
         OR pg_catalog.has_table_privilege(v_auth_user_oid, v_tbl, 'DELETE') THEN
        RAISE EXCEPTION 'authenticated must not have write privileges on %', v_tbl;
      END IF;
    END IF;

    -- service_role has full CRUD
    IF v_service_oid IS NOT NULL THEN
      IF NOT (
        pg_catalog.has_table_privilege(v_service_oid, v_tbl, 'SELECT')
        AND pg_catalog.has_table_privilege(v_service_oid, v_tbl, 'INSERT')
        AND pg_catalog.has_table_privilege(v_service_oid, v_tbl, 'UPDATE')
        AND pg_catalog.has_table_privilege(v_service_oid, v_tbl, 'DELETE')
      ) THEN
        RAISE EXCEPTION 'service_role must have full privileges on %', v_tbl;
      END IF;
    END IF;
  END LOOP;

  -- Verify authenticated column-level SELECT on user_onboarding_emails (no claim_nonce)
  -- and table-level SELECT on user_email_preferences
  IF v_auth_user_oid IS NOT NULL THEN
    IF pg_catalog.has_table_privilege(v_auth_user_oid, 'rate.user_onboarding_emails', 'SELECT') THEN
      RAISE EXCEPTION 'authenticated must not have table-wide SELECT on rate.user_onboarding_emails';
    END IF;
    IF pg_catalog.has_column_privilege(v_auth_user_oid, 'rate.user_onboarding_emails', 'claim_nonce', 'SELECT') THEN
      RAISE EXCEPTION 'authenticated must not have SELECT on rate.user_onboarding_emails.claim_nonce';
    END IF;
    IF NOT (
      pg_catalog.has_column_privilege(v_auth_user_oid, 'rate.user_onboarding_emails', 'user_id', 'SELECT')
      AND pg_catalog.has_column_privilege(v_auth_user_oid, 'rate.user_onboarding_emails', 'locale', 'SELECT')
      AND pg_catalog.has_column_privilege(v_auth_user_oid, 'rate.user_onboarding_emails', 'status', 'SELECT')
      AND pg_catalog.has_column_privilege(v_auth_user_oid, 'rate.user_onboarding_emails', 'provider', 'SELECT')
      AND pg_catalog.has_column_privilege(v_auth_user_oid, 'rate.user_onboarding_emails', 'provider_message_id', 'SELECT')
      AND pg_catalog.has_column_privilege(v_auth_user_oid, 'rate.user_onboarding_emails', 'attempt_count', 'SELECT')
      AND pg_catalog.has_column_privilege(v_auth_user_oid, 'rate.user_onboarding_emails', 'last_error_code', 'SELECT')
      AND pg_catalog.has_column_privilege(v_auth_user_oid, 'rate.user_onboarding_emails', 'sent_at', 'SELECT')
      AND pg_catalog.has_column_privilege(v_auth_user_oid, 'rate.user_onboarding_emails', 'created_at', 'SELECT')
      AND pg_catalog.has_column_privilege(v_auth_user_oid, 'rate.user_onboarding_emails', 'updated_at', 'SELECT')
    ) THEN
      RAISE EXCEPTION 'authenticated must have SELECT on safe columns of rate.user_onboarding_emails';
    END IF;
    IF NOT pg_catalog.has_table_privilege(v_auth_user_oid, 'rate.user_email_preferences', 'SELECT') THEN
      RAISE EXCEPTION 'authenticated must have SELECT on rate.user_email_preferences';
    END IF;
  END IF;

  -- Verify both SECURITY DEFINER RPCs have SET search_path = '' and strict ACLs
  FOREACH v_fn_oid IN ARRAY ARRAY[v_claim_oid, v_complete_oid] LOOP
    SELECT p.prosecdef, p.proconfig
    INTO v_secdef, v_proconfig
    FROM pg_catalog.pg_proc p
    WHERE p.oid = v_fn_oid;

    IF v_secdef IS DISTINCT FROM true THEN
      RAISE EXCEPTION 'Function % must be SECURITY DEFINER', v_fn_oid;
    END IF;

    IF v_proconfig IS NULL OR NOT (
      'search_path=' = ANY (v_proconfig)
      OR 'search_path=""' = ANY (v_proconfig)
    ) THEN
      RAISE EXCEPTION 'Function % must set search_path = ''''', v_fn_oid;
    END IF;

    IF pg_catalog.has_function_privilege('public', v_fn_oid, 'EXECUTE') THEN
      RAISE EXCEPTION 'PUBLIC must not have EXECUTE on %', v_fn_oid;
    END IF;

    FOREACH v_role_oid IN ARRAY ARRAY[v_anon_oid, v_auth_oid, v_worker_oid, v_service_oid] LOOP
      IF v_role_oid IS NOT NULL
         AND pg_catalog.has_function_privilege(v_role_oid, v_fn_oid, 'EXECUTE') THEN
        RAISE EXCEPTION 'Role % must not have EXECUTE on %', v_role_oid::regrole, v_fn_oid;
      END IF;
    END LOOP;

    IF v_auth_user_oid IS NOT NULL
       AND NOT pg_catalog.has_function_privilege(v_auth_user_oid, v_fn_oid, 'EXECUTE') THEN
      RAISE EXCEPTION 'authenticated must have EXECUTE on %', v_fn_oid;
    END IF;
  END LOOP;
END
$verify$;

COMMIT;
