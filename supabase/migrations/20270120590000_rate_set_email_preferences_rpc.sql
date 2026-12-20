-- =============================================================================
-- Migration: 20270120590000_rate_set_email_preferences_rpc.sql
-- Purpose (Open-Core reference mirror, Refs DOS/Rate#4461):
--   Provide a SECURITY DEFINER RPC `rate.set_email_preferences(p_marketing_opt_in
--   boolean)` so authenticated Rate.vn users can toggle their own
--   `rate.user_email_preferences.marketing_unsubscribed_at` preference without
--   requiring `service_role` in the web runtime, while keeping
--   `rate.user_email_preferences` read-only (`SELECT` only) for `authenticated`.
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
--   DROP FUNCTION IF EXISTS rate.set_email_preferences(boolean);
--   COMMIT;
-- =============================================================================

BEGIN;

SET LOCAL lock_timeout = '5s';

-- =============================================================================
-- 1. SECURITY DEFINER RPC: `rate.set_email_preferences`
-- =============================================================================

CREATE OR REPLACE FUNCTION rate.set_email_preferences(
  p_marketing_opt_in boolean
)
RETURNS TABLE (
  marketing_opt_in boolean,
  marketing_unsubscribed_at timestamptz,
  updated_at timestamptz
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_uid             uuid := auth.uid();
  v_claims          jsonb := COALESCE(
    NULLIF(pg_catalog.current_setting('request.jwt.claims', true), '')::jsonb,
    '{}'::jsonb
  );
  v_now             timestamptz := pg_catalog.now();
  v_unsubscribed_at timestamptz;
BEGIN
  IF v_uid IS NULL OR COALESCE(v_claims ->> 'is_anonymous', 'false') = 'true' THEN
    RAISE EXCEPTION 'authentication required' USING ERRCODE = '42501';
  END IF;

  IF p_marketing_opt_in IS NULL THEN
    RAISE EXCEPTION 'p_marketing_opt_in must not be null' USING ERRCODE = '22004';
  END IF;

  v_unsubscribed_at := CASE
    WHEN p_marketing_opt_in THEN NULL
    ELSE v_now
  END;

  RETURN QUERY
  INSERT INTO rate.user_email_preferences AS ep (
    user_id,
    marketing_unsubscribed_at,
    updated_at
  )
  VALUES (
    v_uid,
    v_unsubscribed_at,
    v_now
  )
  ON CONFLICT (user_id) DO UPDATE
  SET marketing_unsubscribed_at = CASE
        WHEN EXCLUDED.marketing_unsubscribed_at IS NULL THEN NULL
        ELSE COALESCE(ep.marketing_unsubscribed_at, EXCLUDED.marketing_unsubscribed_at)
      END,
      updated_at = EXCLUDED.updated_at
  RETURNING
    (ep.marketing_unsubscribed_at IS NULL),
    ep.marketing_unsubscribed_at,
    ep.updated_at;
END;
$$;

COMMENT ON FUNCTION rate.set_email_preferences(boolean) IS
  'Atomically upserts the authenticated user''s marketing email preference in rate.user_email_preferences without requiring service_role or direct table write grants.';

REVOKE ALL ON FUNCTION rate.set_email_preferences(boolean)
  FROM PUBLIC, anon, authenticated, service_role;

DO $revoke_set_email_preferences_extra_roles$
BEGIN
  IF pg_catalog.to_regrole('authenticator') IS NOT NULL THEN
    REVOKE ALL ON FUNCTION rate.set_email_preferences(boolean) FROM authenticator;
  END IF;
  IF pg_catalog.to_regrole('rate_worker') IS NOT NULL THEN
    REVOKE ALL ON FUNCTION rate.set_email_preferences(boolean) FROM rate_worker;
  END IF;
END
$revoke_set_email_preferences_extra_roles$;

GRANT EXECUTE ON FUNCTION rate.set_email_preferences(boolean)
  TO authenticated;

-- =============================================================================
-- 2. Post-Condition Verification
-- =============================================================================

DO $verify$
DECLARE
  v_rls_enabled   boolean;
  v_role_oid      oid;
  v_fn_oid        regprocedure := 'rate.set_email_preferences(boolean)'::regprocedure;
  v_secdef        boolean;
  v_proconfig     text[];
  v_anon_oid      oid := pg_catalog.to_regrole('anon');
  v_auth_user_oid oid := pg_catalog.to_regrole('authenticated');
  v_auth_oid      oid := pg_catalog.to_regrole('authenticator');
  v_worker_oid    oid := pg_catalog.to_regrole('rate_worker');
  v_service_oid   oid := pg_catalog.to_regrole('service_role');
BEGIN
  -- Verify rate.user_email_preferences remains RLS-enabled and read-only for authenticated
  SELECT c.relrowsecurity INTO v_rls_enabled
  FROM pg_catalog.pg_class c
  JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname = 'rate'
    AND c.relname = 'user_email_preferences';

  IF v_rls_enabled IS DISTINCT FROM true THEN
    RAISE EXCEPTION 'RLS must remain enabled on rate.user_email_preferences';
  END IF;

  FOREACH v_role_oid IN ARRAY ARRAY[v_anon_oid, v_auth_oid, v_worker_oid] LOOP
    IF v_role_oid IS NOT NULL THEN
      IF pg_catalog.has_table_privilege(v_role_oid, 'rate.user_email_preferences', 'SELECT')
         OR pg_catalog.has_table_privilege(v_role_oid, 'rate.user_email_preferences', 'INSERT')
         OR pg_catalog.has_table_privilege(v_role_oid, 'rate.user_email_preferences', 'UPDATE')
         OR pg_catalog.has_table_privilege(v_role_oid, 'rate.user_email_preferences', 'DELETE') THEN
        RAISE EXCEPTION 'Role % must not have any table privileges on rate.user_email_preferences', v_role_oid::regrole;
      END IF;
    END IF;
  END LOOP;

  IF v_auth_user_oid IS NOT NULL THEN
    IF NOT pg_catalog.has_table_privilege(v_auth_user_oid, 'rate.user_email_preferences', 'SELECT') THEN
      RAISE EXCEPTION 'authenticated must retain SELECT on rate.user_email_preferences';
    END IF;
    IF pg_catalog.has_table_privilege(v_auth_user_oid, 'rate.user_email_preferences', 'INSERT')
       OR pg_catalog.has_table_privilege(v_auth_user_oid, 'rate.user_email_preferences', 'UPDATE')
       OR pg_catalog.has_table_privilege(v_auth_user_oid, 'rate.user_email_preferences', 'DELETE') THEN
      RAISE EXCEPTION 'authenticated must not have write privileges on rate.user_email_preferences';
    END IF;
  END IF;

  IF v_service_oid IS NOT NULL THEN
    IF NOT (
      pg_catalog.has_table_privilege(v_service_oid, 'rate.user_email_preferences', 'SELECT')
      AND pg_catalog.has_table_privilege(v_service_oid, 'rate.user_email_preferences', 'INSERT')
      AND pg_catalog.has_table_privilege(v_service_oid, 'rate.user_email_preferences', 'UPDATE')
      AND pg_catalog.has_table_privilege(v_service_oid, 'rate.user_email_preferences', 'DELETE')
    ) THEN
      RAISE EXCEPTION 'service_role must retain full privileges on rate.user_email_preferences';
    END IF;
  END IF;

  -- Verify SECURITY DEFINER RPC has SET search_path = '' and strict ACLs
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
END
$verify$;

COMMIT;
