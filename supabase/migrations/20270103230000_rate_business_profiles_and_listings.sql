-- =============================================================================
-- Migration: 20270103230000_rate_business_profiles_and_listings.sql
-- Purpose (DOS/DOS.Me#2529, Refs DOS/Rate#3683): Multi-role, website-anchored
-- Business schema in schema `rate`:
--   1. Table `rate.businesses` for business profiles supporting multiple roles,
--      Trustpilot-style primary domain anchoring, verification lifecycle, and
--      optional loose link to `public.organizations.id`.
--   2. Table `rate.business_members` for per-business user memberships and
--      access roles.
--   3. Table `rate.business_listings` for business-submitted or claimed item
--      listings with relationship roles, moderation workflow, and exclusivity
--      uniqueness guards.
--   4. Additive nullable link `rate.business_claims.business_id` referencing
--      `rate.businesses(id)` with partial index and authenticated SELECT grant.
--   5. Guard trigger `rate.business_tables_guard()` preserving `created_at`
--      and refreshing `updated_at = now()` on UPDATE across all three tables.
--   6. Strict RLS and least-privilege column grants with zero privileges for
--      `PUBLIC`, `authenticator`, and `rate_worker`.
--
-- Replay-safe: safe to execute twice consecutively on PostgreSQL 17.
-- Scoped strictly to schema `rate` (no cross-schema foreign keys).
-- =============================================================================

BEGIN;

SET LOCAL lock_timeout = '5s';

-- =============================================================================
-- 1. Table `rate.businesses`
-- =============================================================================

CREATE TABLE IF NOT EXISTS rate.businesses (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  slug                text NOT NULL,
  name                text NOT NULL,
  legal_name          text,
  primary_type        text NOT NULL DEFAULT 'seller',
  business_roles      text[] NOT NULL DEFAULT ARRAY['seller']::text[],
  country_code        char(2) NOT NULL DEFAULT 'VN',
  website_url         text,
  primary_domain      text,
  additional_domains  text[] NOT NULL DEFAULT '{}'::text[],
  contact_email       text,
  contact_phone       text,
  tax_id              text,
  logo_url            text,
  description         text,
  dos_organization_id uuid,
  verification_status text NOT NULL DEFAULT 'unverified',
  domain_verified_at  timestamptz,
  verified_at         timestamptz,
  verified_by         text,
  created_by          uuid NOT NULL REFERENCES auth.users(id) ON DELETE RESTRICT,
  metadata            jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT businesses_slug_check CHECK (
    slug ~ '^[a-z0-9]+(?:-[a-z0-9]+)*$'
    AND char_length(slug) BETWEEN 2 AND 120
  ),
  CONSTRAINT businesses_name_check CHECK (
    char_length(btrim(name)) BETWEEN 2 AND 160
  ),
  CONSTRAINT businesses_legal_name_check CHECK (
    legal_name IS NULL OR char_length(btrim(legal_name)) BETWEEN 2 AND 200
  ),
  CONSTRAINT businesses_primary_type_check CHECK (
    primary_type IN (
      'manufacturer',
      'brand',
      'seller',
      'distributor',
      'service_provider',
      'place_operator',
      'developer_contractor',
      'other'
    )
  ),
  CONSTRAINT businesses_roles_check CHECK (
    cardinality(business_roles) BETWEEN 1 AND 8
    AND business_roles <@ ARRAY[
      'manufacturer',
      'brand',
      'seller',
      'distributor',
      'service_provider',
      'place_operator',
      'developer_contractor',
      'other'
    ]::text[]
    AND primary_type = ANY(business_roles)
  ),
  CONSTRAINT businesses_country_code_check CHECK (
    country_code ~ '^[A-Z]{2}$'
  ),
  CONSTRAINT businesses_website_url_check CHECK (
    website_url IS NULL
    OR (char_length(website_url) <= 500 AND website_url ~* '^https?://')
  ),
  CONSTRAINT businesses_primary_domain_check CHECK (
    primary_domain IS NULL
    OR (
      primary_domain = lower(btrim(primary_domain))
      AND char_length(primary_domain) BETWEEN 3 AND 253
      AND primary_domain ~ '^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$'
    )
  ),
  CONSTRAINT businesses_additional_domains_check CHECK (
    cardinality(additional_domains) <= 10
  ),
  CONSTRAINT businesses_contact_email_check CHECK (
    contact_email IS NULL OR char_length(contact_email) <= 320
  ),
  CONSTRAINT businesses_contact_phone_check CHECK (
    contact_phone IS NULL OR char_length(contact_phone) <= 40
  ),
  CONSTRAINT businesses_tax_id_check CHECK (
    tax_id IS NULL OR char_length(tax_id) <= 64
  ),
  CONSTRAINT businesses_logo_url_check CHECK (
    logo_url IS NULL
    OR (char_length(logo_url) <= 500 AND logo_url ~* '^https://')
  ),
  CONSTRAINT businesses_description_check CHECK (
    description IS NULL OR char_length(description) <= 2000
  ),
  CONSTRAINT businesses_verification_status_check CHECK (
    verification_status IN ('unverified', 'pending', 'verified', 'suspended', 'revoked')
  ),
  CONSTRAINT businesses_verified_by_check CHECK (
    verified_by IS NULL OR char_length(verified_by) <= 120
  ),
  CONSTRAINT businesses_metadata_object_check CHECK (
    jsonb_typeof(metadata) = 'object'
  )
);

COMMENT ON TABLE rate.businesses IS
  'Multi-role, website-anchored business profiles on Rate.vn (DOS/DOS.Me#2529, Refs DOS/Rate#3683). Writes go through service_role; public reads are column-restricted to verified profiles.';

CREATE UNIQUE INDEX IF NOT EXISTS uq_rate_businesses_slug
  ON rate.businesses (slug);

CREATE UNIQUE INDEX IF NOT EXISTS uq_rate_businesses_verified_domain
  ON rate.businesses (primary_domain)
  WHERE primary_domain IS NOT NULL AND verification_status = 'verified';

CREATE INDEX IF NOT EXISTS idx_rate_businesses_primary_domain
  ON rate.businesses (primary_domain)
  WHERE primary_domain IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_rate_businesses_verification_status
  ON rate.businesses (verification_status, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_rate_businesses_primary_type
  ON rate.businesses (primary_type, verification_status);

CREATE INDEX IF NOT EXISTS idx_rate_businesses_created_by
  ON rate.businesses (created_by);

CREATE INDEX IF NOT EXISTS idx_rate_businesses_dos_org
  ON rate.businesses (dos_organization_id)
  WHERE dos_organization_id IS NOT NULL;

-- =============================================================================
-- 2. Table `rate.business_members`
-- =============================================================================

CREATE TABLE IF NOT EXISTS rate.business_members (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id uuid NOT NULL REFERENCES rate.businesses(id) ON DELETE CASCADE,
  user_id     uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  role        text NOT NULL DEFAULT 'owner',
  status      text NOT NULL DEFAULT 'active',
  invited_by  uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT business_members_role_check CHECK (
    role IN ('owner', 'admin', 'manager', 'responder')
  ),
  CONSTRAINT business_members_status_check CHECK (
    status IN ('active', 'invited', 'suspended', 'removed')
  )
);

COMMENT ON TABLE rate.business_members IS
  'Membership roles linking authenticated users to rate.businesses profiles (DOS/DOS.Me#2529, Refs DOS/Rate#3683). Direct reads are restricted to own rows and service_role.';

CREATE UNIQUE INDEX IF NOT EXISTS uq_rate_business_members_business_user
  ON rate.business_members (business_id, user_id);

CREATE INDEX IF NOT EXISTS idx_rate_business_members_user_active
  ON rate.business_members (user_id, business_id)
  WHERE status = 'active';

CREATE INDEX IF NOT EXISTS idx_rate_business_members_business_role
  ON rate.business_members (business_id, role, status);

CREATE INDEX IF NOT EXISTS idx_rate_business_members_invited_by
  ON rate.business_members (invited_by)
  WHERE invited_by IS NOT NULL;

-- =============================================================================
-- 3. Table `rate.business_listings`
-- =============================================================================

CREATE TABLE IF NOT EXISTS rate.business_listings (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id       uuid NOT NULL REFERENCES rate.businesses(id) ON DELETE CASCADE,
  item_id           uuid REFERENCES rate.items(id) ON DELETE SET NULL,
  master_product_id uuid REFERENCES rate.master_products(id) ON DELETE SET NULL,
  merchant_id       uuid REFERENCES rate.merchants(id) ON DELETE SET NULL,
  claim_id          uuid REFERENCES rate.business_claims(id) ON DELETE SET NULL,
  listing_kind      text NOT NULL DEFAULT 'product',
  relationship_role text NOT NULL DEFAULT 'owner',
  title             text NOT NULL,
  category_slug     text,
  summary           text,
  website_url       text,
  address           text,
  province          text,
  price_vnd         bigint,
  status            text NOT NULL DEFAULT 'draft',
  moderation_note   text,
  reviewed_by       text,
  reviewed_at       timestamptz,
  created_by        uuid NOT NULL REFERENCES auth.users(id) ON DELETE RESTRICT,
  metadata          jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT business_listings_kind_check CHECK (
    listing_kind IN ('product', 'service', 'place', 'organization', 'digital')
  ),
  CONSTRAINT business_listings_relationship_role_check CHECK (
    relationship_role IN (
      'owner',
      'manufacturer',
      'brand_owner',
      'authorized_seller',
      'seller',
      'distributor',
      'operator',
      'service_provider',
      'developer',
      'contractor'
    )
  ),
  CONSTRAINT business_listings_title_check CHECK (
    char_length(btrim(title)) BETWEEN 2 AND 200
  ),
  CONSTRAINT business_listings_category_slug_check CHECK (
    category_slug IS NULL OR char_length(category_slug) <= 100
  ),
  CONSTRAINT business_listings_summary_check CHECK (
    summary IS NULL OR char_length(summary) <= 2000
  ),
  CONSTRAINT business_listings_website_url_check CHECK (
    website_url IS NULL
    OR (char_length(website_url) <= 500 AND website_url ~* '^https?://')
  ),
  CONSTRAINT business_listings_address_check CHECK (
    address IS NULL OR char_length(address) <= 500
  ),
  CONSTRAINT business_listings_province_check CHECK (
    province IS NULL OR char_length(province) <= 80
  ),
  CONSTRAINT business_listings_price_vnd_check CHECK (
    price_vnd IS NULL OR (price_vnd >= 0 AND price_vnd <= 1000000000000)
  ),
  CONSTRAINT business_listings_status_check CHECK (
    status IN ('draft', 'pending_review', 'approved', 'rejected', 'archived')
  ),
  CONSTRAINT business_listings_moderation_note_check CHECK (
    moderation_note IS NULL OR char_length(moderation_note) <= 1000
  ),
  CONSTRAINT business_listings_reviewed_by_check CHECK (
    reviewed_by IS NULL OR char_length(reviewed_by) <= 120
  ),
  CONSTRAINT business_listings_metadata_object_check CHECK (
    jsonb_typeof(metadata) = 'object'
  )
);

COMMENT ON TABLE rate.business_listings IS
  'Business-managed item listings with multi-role catalog relationships and moderation workflow (DOS/DOS.Me#2529, Refs DOS/Rate#3683).';

CREATE INDEX IF NOT EXISTS idx_rate_business_listings_business_status
  ON rate.business_listings (business_id, status, updated_at DESC);

CREATE INDEX IF NOT EXISTS idx_rate_business_listings_item
  ON rate.business_listings (item_id, status)
  WHERE item_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_rate_business_listings_master
  ON rate.business_listings (master_product_id)
  WHERE master_product_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_rate_business_listings_merchant
  ON rate.business_listings (merchant_id)
  WHERE merchant_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_rate_business_listings_claim
  ON rate.business_listings (claim_id)
  WHERE claim_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_rate_business_listings_created_by
  ON rate.business_listings (created_by);

CREATE UNIQUE INDEX IF NOT EXISTS uq_rate_business_listings_biz_item_role
  ON rate.business_listings (business_id, item_id, relationship_role)
  WHERE item_id IS NOT NULL AND status IN ('draft', 'pending_review', 'approved');

CREATE UNIQUE INDEX IF NOT EXISTS uq_rate_business_listings_exclusive_role
  ON rate.business_listings (item_id, relationship_role)
  WHERE item_id IS NOT NULL
    AND status = 'approved'
    AND relationship_role IN ('owner', 'manufacturer', 'brand_owner', 'operator');

-- =============================================================================
-- 4. Additive link on `rate.business_claims`
-- =============================================================================

ALTER TABLE rate.business_claims
  ADD COLUMN IF NOT EXISTS business_id uuid REFERENCES rate.businesses(id) ON DELETE SET NULL;

COMMENT ON COLUMN rate.business_claims.business_id IS
  'Optional link to the claiming rate.businesses profile (DOS/DOS.Me#2529, Refs DOS/Rate#3683).';

CREATE INDEX IF NOT EXISTS idx_rate_business_claims_business
  ON rate.business_claims (business_id)
  WHERE business_id IS NOT NULL;

GRANT SELECT (business_id) ON TABLE rate.business_claims TO authenticated;

-- =============================================================================
-- 5. Timestamp Guard Trigger (`rate.business_tables_guard`)
-- =============================================================================

CREATE OR REPLACE FUNCTION rate.business_tables_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  NEW.created_at := OLD.created_at;
  NEW.updated_at := now();
  RETURN NEW;
END;
$$;

COMMENT ON FUNCTION rate.business_tables_guard() IS
  'Preserves created_at and refreshes updated_at on UPDATE for rate.businesses, rate.business_members, and rate.business_listings (DOS/DOS.Me#2529).';

REVOKE ALL ON FUNCTION rate.business_tables_guard()
  FROM PUBLIC, anon, authenticated, authenticator, rate_worker, service_role;

DROP TRIGGER IF EXISTS trg_rate_businesses_guard ON rate.businesses;
CREATE TRIGGER trg_rate_businesses_guard
  BEFORE UPDATE ON rate.businesses
  FOR EACH ROW
  EXECUTE FUNCTION rate.business_tables_guard();

DROP TRIGGER IF EXISTS trg_rate_business_members_guard ON rate.business_members;
CREATE TRIGGER trg_rate_business_members_guard
  BEFORE UPDATE ON rate.business_members
  FOR EACH ROW
  EXECUTE FUNCTION rate.business_tables_guard();

DROP TRIGGER IF EXISTS trg_rate_business_listings_guard ON rate.business_listings;
CREATE TRIGGER trg_rate_business_listings_guard
  BEFORE UPDATE ON rate.business_listings
  FOR EACH ROW
  EXECUTE FUNCTION rate.business_tables_guard();

-- =============================================================================
-- 6. RLS & Least-Privilege Table / Column ACLs
-- =============================================================================

ALTER TABLE rate.businesses ENABLE ROW LEVEL SECURITY;
ALTER TABLE rate.business_members ENABLE ROW LEVEL SECURITY;
ALTER TABLE rate.business_listings ENABLE ROW LEVEL SECURITY;

-- 6a. `rate.businesses`
REVOKE ALL ON TABLE rate.businesses
  FROM PUBLIC, anon, authenticated, authenticator, rate_worker, service_role;

GRANT SELECT (
  id,
  slug,
  name,
  legal_name,
  primary_type,
  business_roles,
  country_code,
  website_url,
  primary_domain,
  additional_domains,
  logo_url,
  description,
  verification_status,
  domain_verified_at,
  verified_at,
  created_at,
  updated_at
) ON TABLE rate.businesses TO anon;

GRANT SELECT (
  id,
  slug,
  name,
  legal_name,
  primary_type,
  business_roles,
  country_code,
  website_url,
  primary_domain,
  additional_domains,
  contact_email,
  contact_phone,
  tax_id,
  logo_url,
  description,
  dos_organization_id,
  verification_status,
  domain_verified_at,
  verified_at,
  created_by,
  metadata,
  created_at,
  updated_at
) ON TABLE rate.businesses TO authenticated;

GRANT ALL ON TABLE rate.businesses TO service_role;

DROP POLICY IF EXISTS "Public reads verified businesses" ON rate.businesses;
CREATE POLICY "Public reads verified businesses"
  ON rate.businesses
  FOR SELECT
  TO anon
  USING (verification_status = 'verified');

DROP POLICY IF EXISTS "Authenticated reads verified or member businesses" ON rate.businesses;
CREATE POLICY "Authenticated reads verified or member businesses"
  ON rate.businesses
  FOR SELECT
  TO authenticated
  USING (
    verification_status = 'verified'
    OR EXISTS (
      SELECT 1
      FROM rate.business_members m
      WHERE m.business_id = rate.businesses.id
        AND m.user_id = (SELECT auth.uid())
        AND m.status = 'active'
    )
  );

DROP POLICY IF EXISTS "Service role manages businesses" ON rate.businesses;
CREATE POLICY "Service role manages businesses"
  ON rate.businesses
  FOR ALL
  TO service_role
  USING (true)
  WITH CHECK (true);

-- 6b. `rate.business_members`
REVOKE ALL ON TABLE rate.business_members
  FROM PUBLIC, anon, authenticated, authenticator, rate_worker, service_role;

GRANT SELECT (
  id,
  business_id,
  user_id,
  role,
  status,
  created_at,
  updated_at
) ON TABLE rate.business_members TO authenticated;

GRANT ALL ON TABLE rate.business_members TO service_role;

DROP POLICY IF EXISTS "Members read own business memberships" ON rate.business_members;
CREATE POLICY "Members read own business memberships"
  ON rate.business_members
  FOR SELECT
  TO authenticated
  USING (user_id = (SELECT auth.uid()));

DROP POLICY IF EXISTS "Service role manages business_members" ON rate.business_members;
CREATE POLICY "Service role manages business_members"
  ON rate.business_members
  FOR ALL
  TO service_role
  USING (true)
  WITH CHECK (true);

-- 6c. `rate.business_listings`
REVOKE ALL ON TABLE rate.business_listings
  FROM PUBLIC, anon, authenticated, authenticator, rate_worker, service_role;

GRANT SELECT (
  id,
  business_id,
  item_id,
  master_product_id,
  merchant_id,
  listing_kind,
  relationship_role,
  title,
  category_slug,
  summary,
  website_url,
  address,
  province,
  price_vnd,
  status,
  created_at,
  updated_at
) ON TABLE rate.business_listings TO anon;

GRANT SELECT (
  id,
  business_id,
  item_id,
  master_product_id,
  merchant_id,
  claim_id,
  listing_kind,
  relationship_role,
  title,
  category_slug,
  summary,
  website_url,
  address,
  province,
  price_vnd,
  status,
  moderation_note,
  reviewed_at,
  created_by,
  metadata,
  created_at,
  updated_at
) ON TABLE rate.business_listings TO authenticated;

GRANT ALL ON TABLE rate.business_listings TO service_role;

DROP POLICY IF EXISTS "Public reads approved listings of verified businesses" ON rate.business_listings;
CREATE POLICY "Public reads approved listings of verified businesses"
  ON rate.business_listings
  FOR SELECT
  TO anon
  USING (
    status = 'approved'
    AND EXISTS (
      SELECT 1
      FROM rate.businesses b
      WHERE b.id = rate.business_listings.business_id
        AND b.verification_status = 'verified'
    )
  );

DROP POLICY IF EXISTS "Authenticated reads approved or member business listings" ON rate.business_listings;
CREATE POLICY "Authenticated reads approved or member business listings"
  ON rate.business_listings
  FOR SELECT
  TO authenticated
  USING (
    (
      status = 'approved'
      AND EXISTS (
        SELECT 1
        FROM rate.businesses b
        WHERE b.id = rate.business_listings.business_id
          AND b.verification_status = 'verified'
      )
    )
    OR EXISTS (
      SELECT 1
      FROM rate.business_members m
      WHERE m.business_id = rate.business_listings.business_id
        AND m.user_id = (SELECT auth.uid())
        AND m.status = 'active'
    )
  );

DROP POLICY IF EXISTS "Service role manages business_listings" ON rate.business_listings;
CREATE POLICY "Service role manages business_listings"
  ON rate.business_listings
  FOR ALL
  TO service_role
  USING (true)
  WITH CHECK (true);

-- =============================================================================
-- 7. Invariant Self-Checks
-- =============================================================================

DO $verify_business_schema_invariants$
DECLARE
  v_table         text;
  v_rls_enabled   boolean;
  v_idx           text;
  v_col           text;
  v_auth_oid      oid := pg_catalog.to_regrole('authenticator');
  v_anon_oid      oid := pg_catalog.to_regrole('anon');
  v_auth_user_oid oid := pg_catalog.to_regrole('authenticated');
  v_worker_oid    oid := pg_catalog.to_regrole('rate_worker');
  v_service_oid   oid := pg_catalog.to_regrole('service_role');
  v_role_oid      oid;
  v_guard_oid     regprocedure := 'rate.business_tables_guard()'::regprocedure;
BEGIN
  -- Verify RLS is enabled on all three new tables
  FOREACH v_table IN ARRAY ARRAY['businesses', 'business_members', 'business_listings'] LOOP
    SELECT c.relrowsecurity INTO v_rls_enabled
    FROM pg_catalog.pg_class c
    JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'rate'
      AND c.relname = v_table;

    IF v_rls_enabled IS DISTINCT FROM true THEN
      RAISE EXCEPTION 'RLS must be enabled on rate.%', v_table;
    END IF;
  END LOOP;

  -- Verify all expected indexes exist
  FOREACH v_idx IN ARRAY ARRAY[
    'uq_rate_businesses_slug',
    'uq_rate_businesses_verified_domain',
    'idx_rate_businesses_primary_domain',
    'idx_rate_businesses_verification_status',
    'idx_rate_businesses_primary_type',
    'idx_rate_businesses_created_by',
    'idx_rate_businesses_dos_org',
    'uq_rate_business_members_business_user',
    'idx_rate_business_members_user_active',
    'idx_rate_business_members_business_role',
    'idx_rate_business_members_invited_by',
    'idx_rate_business_listings_business_status',
    'idx_rate_business_listings_item',
    'idx_rate_business_listings_master',
    'idx_rate_business_listings_merchant',
    'idx_rate_business_listings_claim',
    'idx_rate_business_listings_created_by',
    'uq_rate_business_listings_biz_item_role',
    'uq_rate_business_listings_exclusive_role',
    'idx_rate_business_claims_business'
  ] LOOP
    IF NOT EXISTS (
      SELECT 1
      FROM pg_catalog.pg_indexes
      WHERE schemaname = 'rate'
        AND indexname = v_idx
    ) THEN
      RAISE EXCEPTION 'Missing expected index rate.%', v_idx;
    END IF;
  END LOOP;

  -- Verify zero EXECUTE on trigger guard function for all runtime roles
  FOREACH v_role_oid IN ARRAY ARRAY[v_anon_oid, v_auth_user_oid, v_auth_oid, v_worker_oid, v_service_oid] LOOP
    IF v_role_oid IS NOT NULL
       AND pg_catalog.has_function_privilege(v_role_oid, v_guard_oid, 'EXECUTE') THEN
      RAISE EXCEPTION 'Role % must not have EXECUTE on rate.business_tables_guard()', v_role_oid::regrole;
    END IF;
  END LOOP;

  -- Verify zero authenticator and rate_worker privileges on all three tables
  FOREACH v_role_oid IN ARRAY ARRAY[v_auth_oid, v_worker_oid] LOOP
    IF v_role_oid IS NOT NULL THEN
      FOREACH v_table IN ARRAY ARRAY[
        'rate.businesses',
        'rate.business_members',
        'rate.business_listings'
      ] LOOP
        IF pg_catalog.has_table_privilege(v_role_oid, v_table, 'SELECT')
           OR pg_catalog.has_table_privilege(v_role_oid, v_table, 'INSERT')
           OR pg_catalog.has_table_privilege(v_role_oid, v_table, 'UPDATE')
           OR pg_catalog.has_table_privilege(v_role_oid, v_table, 'DELETE') THEN
          RAISE EXCEPTION 'Role % must not have table privileges on %', v_role_oid::regrole, v_table;
        END IF;
      END LOOP;
    END IF;
  END LOOP;

  -- Verify anon column restrictions and zero writes / zero membership reads
  IF v_anon_oid IS NOT NULL THEN
    FOREACH v_col IN ARRAY ARRAY[
      'contact_email',
      'contact_phone',
      'tax_id',
      'dos_organization_id',
      'verified_by',
      'created_by',
      'metadata'
    ] LOOP
      IF pg_catalog.has_column_privilege(v_anon_oid, 'rate.businesses', v_col, 'SELECT') THEN
        RAISE EXCEPTION 'anon must not have SELECT on rate.businesses.%', v_col;
      END IF;
    END LOOP;

    FOREACH v_col IN ARRAY ARRAY[
      'claim_id',
      'moderation_note',
      'reviewed_by',
      'reviewed_at',
      'created_by',
      'metadata'
    ] LOOP
      IF pg_catalog.has_column_privilege(v_anon_oid, 'rate.business_listings', v_col, 'SELECT') THEN
        RAISE EXCEPTION 'anon must not have SELECT on rate.business_listings.%', v_col;
      END IF;
    END LOOP;

    IF pg_catalog.has_table_privilege(v_anon_oid, 'rate.business_members', 'SELECT')
       OR pg_catalog.has_table_privilege(v_anon_oid, 'rate.business_members', 'INSERT')
       OR pg_catalog.has_table_privilege(v_anon_oid, 'rate.business_members', 'UPDATE')
       OR pg_catalog.has_table_privilege(v_anon_oid, 'rate.business_members', 'DELETE') THEN
      RAISE EXCEPTION 'anon must not have any privileges on rate.business_members';
    END IF;

    FOREACH v_table IN ARRAY ARRAY['rate.businesses', 'rate.business_listings'] LOOP
      IF pg_catalog.has_table_privilege(v_anon_oid, v_table, 'INSERT')
         OR pg_catalog.has_table_privilege(v_anon_oid, v_table, 'UPDATE')
         OR pg_catalog.has_table_privilege(v_anon_oid, v_table, 'DELETE') THEN
        RAISE EXCEPTION 'anon must not have write privileges on %', v_table;
      END IF;
    END LOOP;
  END IF;

  -- Verify authenticated column restrictions, zero writes, and business_claims.business_id grant
  IF v_auth_user_oid IS NOT NULL THEN
    IF pg_catalog.has_column_privilege(v_auth_user_oid, 'rate.businesses', 'verified_by', 'SELECT') THEN
      RAISE EXCEPTION 'authenticated must not have SELECT on rate.businesses.verified_by';
    END IF;

    IF pg_catalog.has_column_privilege(v_auth_user_oid, 'rate.business_members', 'invited_by', 'SELECT') THEN
      RAISE EXCEPTION 'authenticated must not have SELECT on rate.business_members.invited_by';
    END IF;

    IF pg_catalog.has_column_privilege(v_auth_user_oid, 'rate.business_listings', 'reviewed_by', 'SELECT') THEN
      RAISE EXCEPTION 'authenticated must not have SELECT on rate.business_listings.reviewed_by';
    END IF;

    FOREACH v_table IN ARRAY ARRAY[
      'rate.businesses',
      'rate.business_members',
      'rate.business_listings'
    ] LOOP
      IF pg_catalog.has_table_privilege(v_auth_user_oid, v_table, 'INSERT')
         OR pg_catalog.has_table_privilege(v_auth_user_oid, v_table, 'UPDATE')
         OR pg_catalog.has_table_privilege(v_auth_user_oid, v_table, 'DELETE') THEN
        RAISE EXCEPTION 'authenticated must not have write privileges on %', v_table;
      END IF;
    END LOOP;

    IF NOT pg_catalog.has_column_privilege(v_auth_user_oid, 'rate.business_claims', 'business_id', 'SELECT') THEN
      RAISE EXCEPTION 'authenticated must have SELECT on rate.business_claims.business_id';
    END IF;

    IF pg_catalog.has_column_privilege(v_auth_user_oid, 'rate.business_claims', 'verification_token_hash', 'SELECT') THEN
      RAISE EXCEPTION 'authenticated must not have SELECT on rate.business_claims.verification_token_hash';
    END IF;
  END IF;
END
$verify_business_schema_invariants$;

COMMIT;
