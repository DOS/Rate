-- Phase 1A Related Items (rate.item_relations), organization entity_type,
-- item-direct community reviews, and 4 Real Estate categories + rating_criteria v8
-- (DOS/DOS.Me#2074).
--
-- Introduces:
--   1. Lock-safe entity_type widening FIRST (canonical lock order:
--      rate.master_products -> rate.items, preventing lock upgrades): widens
--      master_products_entity_type_check and items_entity_type_check to
--      ('product', 'service', 'place', 'organization') NOT VALID, validated
--      post-COMMIT under lock_timeout = '5s'.
--   2. Item-direct community review schema on rate.reviews: nullable item_id
--      with NOT VALID FK fk_reviews_item -> rate.items(id) ON DELETE CASCADE,
--      nullable product_id, mutually exclusive chk_reviews_target_present
--      NOT VALID, and post-COMMIT indexes idx_rate_reviews_item and
--      uq_rate_reviews_item_platform_review.
--   3. Updated item/sizeless helpers: rate.is_sizeless_category_slug(text)
--      (+4 Real Estate slugs), rate.master_products_sync_item(), and
--      rate.retire_item_unknown_variant(uuid) (+ 'organization').
--   4. rate.relation_types (seeded with 6 cross-vertical relation types) and
--      rate.item_relations (PG17 UNIQUE NULLS NOT DISTINCT, no-self CHECK,
--      strict URL CHECK, composite source/target/facet indexes, updated_at
--      trigger, strict RLS hiding unpublished edges/endpoints, column-scoped
--      public SELECT omitting metadata, least-privilege grants with no
--      DELETE/TRUNCATE for rate_worker).
--   5. Public read RPCs (STABLE SECURITY DEFINER SET search_path = ''):
--      rate.get_item_relations(uuid) and rate.get_category_relation_facets(text).
--   6. Updated review and rating functions/triggers for item-direct community
--      reviews (reviews_set_origin, submit_community_review v1 duplicate guard,
--      submit_community_review_v2 with unpublished anti-oracle guard and Real
--      Estate broker spam guard, edit_community_review and
--      delete_community_review with PG17-safe lock ordering avoiding FOR SHARE
--      on LEFT JOIN nullable side, index-driven UNION ALL rollups in
--      refresh_item_rating, item_criteria_summary, and master_rating_extras,
--      refresh_review_vote_counts, refresh_item_criteria_summaries,
--      reviews/review_flags/review_values rating-extras triggers, and
--      store_review_values).
--   7. 4 Real Estate categories (display_order 28..31) and 21 rating_criteria
--      rows at criteria_version = 8 (leaving v1..v7 untouched; v7 reserved for
--      DOS/Rate#2065).
--   8. Zero-authenticator ACL verification guard across all new tables and
--      all new/updated functions.
--
-- Replay-safe: safe to execute twice consecutively on PostgreSQL 17.

BEGIN;
SET LOCAL lock_timeout = '5s';

-- 1. Lock-safe entity_type widening (canonical order: master_products -> items) --------------

DO $widen_entity_type$
DECLARE
  v_con record;
  v_has_mp_target boolean := false;
  v_has_items_target boolean := false;
  v_target_valid constant text :=
    'CHECK ((entity_type = ANY (ARRAY[''product''::text, ''service''::text, ''place''::text, ''organization''::text])))';
  v_target_not_valid constant text :=
    'CHECK ((entity_type = ANY (ARRAY[''product''::text, ''service''::text, ''place''::text, ''organization''::text]))) NOT VALID';
BEGIN
  -- Lock rate.master_products FIRST.
  FOR v_con IN
    SELECT DISTINCT c.conname, pg_catalog.pg_get_constraintdef(c.oid) AS condef
    FROM pg_catalog.pg_constraint c
    JOIN pg_catalog.pg_attribute a
      ON a.attrelid = c.conrelid
     AND a.attnum = ANY (c.conkey)
    WHERE c.conrelid = 'rate.master_products'::pg_catalog.regclass
      AND c.contype = 'c'
      AND a.attname = 'entity_type'
      AND NOT a.attisdropped
  LOOP
    IF v_con.conname = 'master_products_entity_type_check'
       AND v_con.condef IN (v_target_valid, v_target_not_valid) THEN
      v_has_mp_target := true;
    ELSE
      EXECUTE pg_catalog.format(
        'ALTER TABLE rate.master_products DROP CONSTRAINT %I',
        v_con.conname
      );
    END IF;
  END LOOP;

  IF NOT v_has_mp_target THEN
    ALTER TABLE rate.master_products
      ADD CONSTRAINT master_products_entity_type_check
      CHECK (entity_type IN ('product', 'service', 'place', 'organization'))
      NOT VALID;
  END IF;

  -- Lock rate.items SECOND (before any FK referencing rate.items is added).
  FOR v_con IN
    SELECT DISTINCT c.conname, pg_catalog.pg_get_constraintdef(c.oid) AS condef
    FROM pg_catalog.pg_constraint c
    JOIN pg_catalog.pg_attribute a
      ON a.attrelid = c.conrelid
     AND a.attnum = ANY (c.conkey)
    WHERE c.conrelid = 'rate.items'::pg_catalog.regclass
      AND c.contype = 'c'
      AND a.attname = 'entity_type'
      AND NOT a.attisdropped
  LOOP
    IF v_con.conname = 'items_entity_type_check'
       AND v_con.condef IN (v_target_valid, v_target_not_valid) THEN
      v_has_items_target := true;
    ELSE
      EXECUTE pg_catalog.format(
        'ALTER TABLE rate.items DROP CONSTRAINT %I',
        v_con.conname
      );
    END IF;
  END LOOP;

  IF NOT v_has_items_target THEN
    ALTER TABLE rate.items
      ADD CONSTRAINT items_entity_type_check
      CHECK (entity_type IN ('product', 'service', 'place', 'organization'))
      NOT VALID;
  END IF;
END
$widen_entity_type$;

-- 2. Item-direct community review schema on rate.reviews -------------------------------------

ALTER TABLE rate.reviews
  ADD COLUMN IF NOT EXISTS item_id uuid;

COMMENT ON COLUMN rate.reviews.item_id IS
  'Direct rate.items reference for listing-less community reviews (e.g. places, organizations, real estate projects).';

DO $reviews_item_direct_ddl$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM pg_catalog.pg_attribute
    WHERE attrelid = 'rate.reviews'::pg_catalog.regclass
      AND attname = 'product_id'
      AND attnotnull
      AND NOT attisdropped
  ) THEN
    ALTER TABLE rate.reviews ALTER COLUMN product_id DROP NOT NULL;
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_constraint
    WHERE conrelid = 'rate.reviews'::pg_catalog.regclass
      AND conname = 'fk_reviews_item'
  ) THEN
    ALTER TABLE rate.reviews
      ADD CONSTRAINT fk_reviews_item
      FOREIGN KEY (item_id) REFERENCES rate.items(id) ON DELETE CASCADE
      NOT VALID;
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_constraint
    WHERE conrelid = 'rate.reviews'::pg_catalog.regclass
      AND conname = 'chk_reviews_target_present'
  ) THEN
    ALTER TABLE rate.reviews
      ADD CONSTRAINT chk_reviews_target_present
      CHECK (
        (product_id IS NOT NULL AND item_id IS NULL)
        OR (origin <> 'crawl' AND product_id IS NULL AND item_id IS NOT NULL)
      )
      NOT VALID;
  END IF;
END
$reviews_item_direct_ddl$;

-- 3. Update sizeless and organization-aware item sync helpers --------------------------------

CREATE OR REPLACE FUNCTION rate.is_sizeless_category_slug(p_slug text)
RETURNS boolean
LANGUAGE sql
IMMUTABLE
SET search_path = ''
AS $$
  SELECT COALESCE(p_slug, '') = ANY (ARRAY[
    'earbuds',
    'tvs', 'air-conditioners', 'refrigerators', 'washing-machines', 'air-purifiers',
    'bank-savings', 'internet-telecom',
    'supplements', 'cosmetics', 'mother-baby',
    'restaurants', 'cafes', 'hotels', 'homestays',
    'dental-clinics', 'gyms-fitness',
    'spas-aesthetics', 'english-centers', 'credit-cards',
    'monitors', 'cameras', 'vps-hosting',
    'real-estate-projects', 'real-estate-developers',
    'real-estate-contractors', 'property-management'
  ]);
$$;

CREATE OR REPLACE FUNCTION rate.master_products_sync_item()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_key          text;
  v_slug         text;
  v_cat_slug     text;
  v_item_name    text;
  v_entity_type  text := COALESCE(NEW.entity_type, 'product');
  v_created_item boolean := false;
  v_next_status  text;
  v_old_status   text;
  v_cur_entity   text;
  v_cur_cat      uuid;
  v_next_entity  text;
  v_next_cat     uuid;
BEGIN
  IF NEW.category_id IS NOT NULL THEN
    SELECT c.slug INTO v_cat_slug FROM rate.categories c WHERE c.id = NEW.category_id;
  END IF;

  IF TG_OP = 'INSERT' OR NEW.model_key IS DISTINCT FROM OLD.model_key OR NEW.item_id IS NULL THEN
    v_key := pg_catalog.split_part(NEW.model_key, ':', 1) || ':' || pg_catalog.split_part(NEW.model_key, ':', 2);
    NEW.variant_key := NULLIF(pg_catalog.split_part(NEW.model_key, ':', 3), '');
    NEW.item_id := NULL;
    SELECT i.id INTO NEW.item_id FROM rate.items i WHERE i.item_key = v_key;
    IF NEW.item_id IS NULL THEN
      v_slug := rate.item_slug_from_master(NEW.slug, NEW.model_key);
      v_item_name := CASE
        WHEN rate.is_sizeless_category_slug(v_cat_slug)
             OR v_entity_type IN ('service', 'place', 'organization')
          THEN NEW.name
        ELSE rate.item_name_from_master(NEW.name)
      END;
      BEGIN
        INSERT INTO rate.items (item_key, slug, name, brand, model, category_id, status, entity_type)
        VALUES (
          v_key, v_slug, v_item_name, NEW.brand, NEW.model, NEW.category_id,
          CASE
            WHEN NEW.status = 'published' THEN 'published'
            WHEN COALESCE(NEW.status, 'draft') <> 'archived' THEN 'draft'
            ELSE 'archived'
          END,
          v_entity_type
        )
        ON CONFLICT (item_key) DO NOTHING;
        v_created_item := FOUND;
      EXCEPTION WHEN unique_violation THEN
        INSERT INTO rate.items (item_key, slug, name, brand, model, category_id, status, entity_type)
        VALUES (
          v_key,
          pg_catalog.left(v_slug, 190) || '-' || pg_catalog.left(pg_catalog.md5(v_key), 8),
          v_item_name, NEW.brand, NEW.model, NEW.category_id,
          CASE
            WHEN NEW.status = 'published' THEN 'published'
            WHEN COALESCE(NEW.status, 'draft') <> 'archived' THEN 'draft'
            ELSE 'archived'
          END,
          v_entity_type
        )
        ON CONFLICT (item_key) DO NOTHING;
        v_created_item := FOUND;
      END;
      SELECT i.id INTO NEW.item_id FROM rate.items i WHERE i.item_key = v_key;
    END IF;
  END IF;

  IF NEW.item_id IS NOT NULL AND NOT v_created_item THEN
    SELECT CASE
             WHEN NEW.status = 'published'
                  OR COALESCE(pg_catalog.bool_or(mp.status = 'published'), false)
               THEN 'published'
             WHEN COALESCE(NEW.status, 'draft') <> 'archived'
                  OR COALESCE(pg_catalog.bool_or(COALESCE(mp.status, 'draft') <> 'archived'), false)
               THEN 'draft'
             ELSE 'archived'
           END
    INTO v_next_status
    FROM rate.master_products mp
    WHERE mp.item_id = NEW.item_id
      AND mp.id IS DISTINCT FROM NEW.id;

    SELECT i.entity_type, i.category_id
    INTO v_cur_entity, v_cur_cat
    FROM rate.items i
    WHERE i.id = NEW.item_id;

    v_next_entity := v_cur_entity;
    v_next_cat := v_cur_cat;

    IF TG_OP = 'INSERT' OR NEW.item_id IS DISTINCT FROM OLD.item_id THEN
      -- Precedence on attach/insert: service/place/organization upgrades default 'product',
      -- and non-null category_id fills missing category or overrides unpublished defaults.
      IF v_entity_type <> 'product'
         AND (
           v_cur_entity = 'product'
           OR NEW.status = 'published'
           OR NOT EXISTS (
             SELECT 1 FROM rate.master_products mp
             WHERE mp.item_id = NEW.item_id
               AND mp.id IS DISTINCT FROM NEW.id
               AND mp.status = 'published'
               AND COALESCE(mp.entity_type, 'product') <> 'product'
           )
         ) THEN
        v_next_entity := v_entity_type;
      END IF;

      IF NEW.category_id IS NOT NULL
         AND (
           v_cur_cat IS NULL
           OR NEW.status = 'published'
           OR NOT EXISTS (
             SELECT 1 FROM rate.master_products mp
             WHERE mp.item_id = NEW.item_id
               AND mp.id IS DISTINCT FROM NEW.id
               AND mp.status = 'published'
               AND mp.category_id IS NOT NULL
           )
         ) THEN
        v_next_cat := NEW.category_id;
      END IF;
    ELSE
      IF NEW.entity_type IS DISTINCT FROM OLD.entity_type THEN
        IF v_entity_type <> 'product'
           OR NOT EXISTS (
             SELECT 1 FROM rate.master_products mp
             WHERE mp.item_id = NEW.item_id
               AND mp.id IS DISTINCT FROM NEW.id
               AND COALESCE(mp.entity_type, 'product') <> 'product'
               AND (mp.status = 'published' OR NEW.status <> 'published')
           ) THEN
          v_next_entity := v_entity_type;
        END IF;
      ELSIF NEW.status = 'published'
            AND OLD.status IS DISTINCT FROM 'published'
            AND v_entity_type <> 'product'
            AND v_cur_entity = 'product' THEN
        v_next_entity := v_entity_type;
      END IF;

      IF NEW.category_id IS DISTINCT FROM OLD.category_id THEN
        IF NEW.category_id IS NOT NULL THEN
          IF NEW.status = 'published'
             OR v_cur_cat IS NULL
             OR NOT EXISTS (
               SELECT 1 FROM rate.master_products mp
               WHERE mp.item_id = NEW.item_id
                 AND mp.id IS DISTINCT FROM NEW.id
                 AND mp.status = 'published'
                 AND mp.category_id IS NOT NULL
             ) THEN
            v_next_cat := NEW.category_id;
          END IF;
        ELSE
          SELECT mp.category_id
          INTO v_next_cat
          FROM rate.master_products mp
          WHERE mp.item_id = NEW.item_id
            AND mp.id IS DISTINCT FROM NEW.id
            AND mp.category_id IS NOT NULL
          ORDER BY (mp.status = 'published') DESC, mp.id
          LIMIT 1;
        END IF;
      ELSIF NEW.category_id IS NOT NULL
            AND NEW.status = 'published'
            AND OLD.status IS DISTINCT FROM 'published' THEN
        v_next_cat := NEW.category_id;
      END IF;
    END IF;

    UPDATE rate.items
    SET status = v_next_status,
        entity_type = COALESCE(v_next_entity, entity_type),
        category_id = v_next_cat
    WHERE id = NEW.item_id
      AND (status, entity_type, category_id) IS DISTINCT FROM (
        v_next_status, COALESCE(v_next_entity, entity_type), v_next_cat
      );
  END IF;

  IF TG_OP = 'UPDATE' AND OLD.item_id IS NOT NULL AND OLD.item_id IS DISTINCT FROM NEW.item_id THEN
    SELECT CASE
             WHEN COALESCE(pg_catalog.bool_or(mp.status = 'published'), false) THEN 'published'
             WHEN COALESCE(pg_catalog.bool_or(COALESCE(mp.status, 'draft') <> 'archived'), false) THEN 'draft'
             ELSE 'archived'
           END
    INTO v_old_status
    FROM rate.master_products mp
    WHERE mp.item_id = OLD.item_id
      AND mp.id IS DISTINCT FROM NEW.id;

    UPDATE rate.items
    SET status = v_old_status
    WHERE id = OLD.item_id
      AND status IS DISTINCT FROM v_old_status;
  END IF;

  RETURN NEW;
END $$;

CREATE OR REPLACE FUNCTION rate.retire_item_unknown_variant(p_item_id uuid)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_unknown  uuid;
  v_status   text;
  v_moved    integer := 0;
  v_swept    integer := 0;
  v_override text := COALESCE(pg_catalog.current_setting('rate.variant_override', true), '');
BEGIN
  IF p_item_id IS NULL THEN
    RETURN 0;
  END IF;

  IF EXISTS (
    SELECT 1
    FROM rate.items i
    LEFT JOIN rate.categories c ON c.id = i.category_id
    WHERE i.id = p_item_id
      AND (
        rate.is_sizeless_category_slug(COALESCE(c.slug, i.specifications ->> 'category_slug'))
        OR i.entity_type IN ('service', 'place', 'organization')
      )
  ) THEN
    RETURN 0;
  END IF;

  SELECT mp.id INTO v_unknown
  FROM rate.master_products mp
  WHERE mp.item_id = p_item_id AND mp.variant_key = 'unknown' AND mp.status IS DISTINCT FROM 'archived';
  IF v_unknown IS NULL THEN
    SELECT mp.id INTO v_unknown
    FROM rate.master_products mp
    WHERE mp.item_id = p_item_id AND mp.variant_key = 'unknown' AND mp.status = 'archived'
      AND mp.metadata ->> 'retired_by' = 'retire_item_unknown_variant';
    IF v_unknown IS NULL THEN
      RETURN 0;
    END IF;
    PERFORM pg_catalog.set_config('rate.variant_override', 'on', true);
    UPDATE rate.products p
    SET cluster_id = NULL,
        variant_source = NULL,
        metadata = COALESCE(p.metadata, '{}'::jsonb)
          || jsonb_build_object('retired_unknown_variant', v_unknown,
                                'variant_source_before_retire', p.variant_source)
    WHERE p.cluster_id = v_unknown;
    GET DIAGNOSTICS v_moved = ROW_COUNT;
    PERFORM pg_catalog.set_config('rate.variant_override', v_override, true);
    IF v_moved > 0 THEN
      PERFORM rate.refresh_master_market_stats(v_unknown);
      PERFORM rate.refresh_item_stats(p_item_id);
    END IF;
    RETURN v_moved;
  END IF;

  PERFORM 1 FROM rate.products p WHERE p.cluster_id = v_unknown ORDER BY p.id FOR UPDATE;
  SELECT mp.status INTO v_status FROM rate.master_products mp WHERE mp.id = v_unknown FOR UPDATE;

  IF NOT FOUND OR v_status IS NOT DISTINCT FROM 'archived' OR NOT EXISTS (
       SELECT 1 FROM rate.master_products mp
       WHERE mp.item_id = p_item_id AND mp.status IS DISTINCT FROM 'archived'
         AND mp.variant_key ~ '^[0-9]+(gb|tb)$') THEN
    RETURN 0;
  END IF;

  PERFORM pg_catalog.set_config('rate.variant_override', 'on', true);
  UPDATE rate.products p
  SET cluster_id = NULL,
      variant_source = NULL,
      metadata = COALESCE(p.metadata, '{}'::jsonb)
        || jsonb_build_object('retired_unknown_variant', v_unknown,
                              'variant_source_before_retire', p.variant_source)
  WHERE p.cluster_id = v_unknown;
  GET DIAGNOSTICS v_moved = ROW_COUNT;
  PERFORM pg_catalog.set_config('rate.variant_override', v_override, true);

  UPDATE rate.master_products mp
  SET status = 'archived',
      metadata = COALESCE(mp.metadata, '{}'::jsonb)
        || jsonb_build_object('status_before_retire', v_status, 'retired_by', 'retire_item_unknown_variant')
  WHERE mp.id = v_unknown;

  PERFORM pg_catalog.set_config('rate.variant_override', 'on', true);
  UPDATE rate.products p
  SET cluster_id = NULL,
      variant_source = NULL,
      metadata = COALESCE(p.metadata, '{}'::jsonb)
        || jsonb_build_object('retired_unknown_variant', v_unknown,
                              'variant_source_before_retire', p.variant_source)
  WHERE p.cluster_id = v_unknown;
  GET DIAGNOSTICS v_swept = ROW_COUNT;
  PERFORM pg_catalog.set_config('rate.variant_override', v_override, true);

  v_moved := v_moved + v_swept;
  PERFORM rate.refresh_master_market_stats(v_unknown);
  PERFORM rate.refresh_item_stats(p_item_id);
  RETURN v_moved;
END $$;

-- 4. Related Items tables (rate.relation_types and rate.item_relations) ----------------------

CREATE TABLE IF NOT EXISTS rate.relation_types (
  code                      text PRIMARY KEY,
  forward_label_vi          text NOT NULL,
  forward_label_en          text NOT NULL,
  reverse_label_vi          text NOT NULL,
  reverse_label_en          text NOT NULL,
  allowed_source_categories text[] NOT NULL DEFAULT '{}',
  allowed_target_categories text[] NOT NULL DEFAULT '{}',
  is_clickable_field        boolean NOT NULL DEFAULT true,
  display_order             smallint NOT NULL DEFAULT 0,
  created_at                timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT relation_types_code_format CHECK (code ~ '^[a-z0-9_]{2,48}$')
);

COMMENT ON TABLE rate.relation_types IS
  'Controlled vocabulary of typed bidirectional Item-to-Item relation types (Related Items).';

INSERT INTO rate.relation_types (
  code,
  forward_label_vi,
  forward_label_en,
  reverse_label_vi,
  reverse_label_en,
  allowed_source_categories,
  allowed_target_categories,
  is_clickable_field,
  display_order
) VALUES
  (
    'developed_by',
    'Chủ đầu tư',
    'Developer',
    'Dự án đã phát triển',
    'Developed Projects',
    ARRAY['real-estate-projects'],
    ARRAY['real-estate-developers'],
    true,
    1
  ),
  (
    'built_by',
    'Nhà thầu xây dựng',
    'Contractor',
    'Dự án đã thi công',
    'Constructed Projects',
    ARRAY['real-estate-projects'],
    ARRAY['real-estate-contractors'],
    true,
    2
  ),
  (
    'managed_by',
    'Đơn vị quản lý vận hành',
    'Property Manager',
    'Dự án đang quản lý',
    'Managed Projects',
    ARRAY['real-estate-projects'],
    ARRAY['property-management'],
    true,
    3
  ),
  (
    'issued_by',
    'Ngân hàng phát hành',
    'Issued By',
    'Sản phẩm tài chính phát hành',
    'Issued Financial Products',
    ARRAY['credit-cards', 'bank-savings'],
    ARRAY['banks'],
    true,
    4
  ),
  (
    'part_of_chain',
    'Thuộc chuỗi thương hiệu',
    'Part of Chain',
    'Chi nhánh thuộc chuỗi',
    'Chain Branches',
    ARRAY[
      'restaurants', 'cafes', 'hotels', 'homestays',
      'dental-clinics', 'gyms-fitness', 'spas-aesthetics', 'english-centers'
    ],
    '{}'::text[],
    true,
    5
  ),
  (
    'made_by',
    'Hãng sản xuất',
    'Manufacturer',
    'Sản phẩm của hãng',
    'Products by Manufacturer',
    ARRAY[
      'smartphones', 'tablets', 'laptops', 'smartwatches', 'earbuds',
      'tvs', 'air-conditioners', 'refrigerators', 'washing-machines',
      'air-purifiers', 'monitors', 'cameras'
    ],
    '{}'::text[],
    true,
    6
  )
ON CONFLICT (code) DO UPDATE
SET forward_label_vi = EXCLUDED.forward_label_vi,
    forward_label_en = EXCLUDED.forward_label_en,
    reverse_label_vi = EXCLUDED.reverse_label_vi,
    reverse_label_en = EXCLUDED.reverse_label_en,
    allowed_source_categories = EXCLUDED.allowed_source_categories,
    allowed_target_categories = EXCLUDED.allowed_target_categories,
    is_clickable_field = EXCLUDED.is_clickable_field,
    display_order = EXCLUDED.display_order;

CREATE TABLE IF NOT EXISTS rate.item_relations (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  source_item_id  uuid NOT NULL REFERENCES rate.items(id) ON DELETE CASCADE,
  target_item_id  uuid NOT NULL REFERENCES rate.items(id) ON DELETE CASCADE,
  relation_type   text NOT NULL REFERENCES rate.relation_types(code) ON DELETE RESTRICT,
  role_label      text,
  phase_or_scope  text,
  is_primary      boolean NOT NULL DEFAULT false,
  sort_order      smallint NOT NULL DEFAULT 0,
  confidence      numeric(3, 2) CHECK (confidence IS NULL OR (confidence >= 0 AND confidence <= 1)),
  source_url      text CHECK (
    source_url IS NULL
    OR (
      pg_catalog.char_length(source_url) <= 2048
      AND source_url ~ '^https?://[^[:space:][:cntrl:]]+\.[^[:space:][:cntrl:]]+'
    )
  ),
  status          text NOT NULL DEFAULT 'published' CHECK (status IN ('draft', 'published', 'archived')),
  metadata        jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(metadata) = 'object'),
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT chk_item_relations_no_self CHECK (source_item_id <> target_item_id),
  CONSTRAINT uq_item_relations_pair_role_scope
    UNIQUE NULLS NOT DISTINCT (source_item_id, target_item_id, relation_type, role_label, phase_or_scope)
);

COMMENT ON TABLE rate.item_relations IS
  'Typed bidirectional Item-to-Item relations (Related Items), e.g. Real Estate project -> developer/contractor/manager.';

DROP TRIGGER IF EXISTS trg_item_relations_set_updated_at ON rate.item_relations;
CREATE TRIGGER trg_item_relations_set_updated_at
  BEFORE UPDATE ON rate.item_relations
  FOR EACH ROW EXECUTE FUNCTION rate.set_updated_at_timestamp();

CREATE INDEX IF NOT EXISTS idx_item_relations_source
  ON rate.item_relations (source_item_id, status, relation_type, sort_order);

CREATE INDEX IF NOT EXISTS idx_item_relations_target
  ON rate.item_relations (target_item_id, status, relation_type, sort_order);

CREATE INDEX IF NOT EXISTS idx_item_relations_type_target
  ON rate.item_relations (relation_type, target_item_id)
  WHERE status = 'published';

ALTER TABLE rate.relation_types ENABLE ROW LEVEL SECURITY;
ALTER TABLE rate.item_relations ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Public can view relation_types" ON rate.relation_types;
CREATE POLICY "Public can view relation_types"
  ON rate.relation_types
  FOR SELECT
  TO anon, authenticated, rate_worker
  USING (true);

DROP POLICY IF EXISTS "Service role manage relation_types" ON rate.relation_types;
CREATE POLICY "Service role manage relation_types"
  ON rate.relation_types
  FOR ALL
  TO service_role
  USING (true)
  WITH CHECK (true);

DROP POLICY IF EXISTS "Public can view published item_relations" ON rate.item_relations;
CREATE POLICY "Public can view published item_relations"
  ON rate.item_relations
  FOR SELECT
  TO anon, authenticated
  USING (
    status = 'published'
    AND EXISTS (
      SELECT 1 FROM rate.items s
      WHERE s.id = source_item_id AND s.status = 'published'
    )
    AND EXISTS (
      SELECT 1 FROM rate.items t
      WHERE t.id = target_item_id AND t.status = 'published'
    )
  );

DROP POLICY IF EXISTS "Rate worker read item_relations" ON rate.item_relations;
CREATE POLICY "Rate worker read item_relations"
  ON rate.item_relations
  FOR SELECT
  TO rate_worker
  USING (true);

DROP POLICY IF EXISTS "Rate worker insert item_relations" ON rate.item_relations;
CREATE POLICY "Rate worker insert item_relations"
  ON rate.item_relations
  FOR INSERT
  TO rate_worker
  WITH CHECK (true);

DROP POLICY IF EXISTS "Rate worker update item_relations" ON rate.item_relations;
CREATE POLICY "Rate worker update item_relations"
  ON rate.item_relations
  FOR UPDATE
  TO rate_worker
  USING (true)
  WITH CHECK (true);

DROP POLICY IF EXISTS "Service role manage item_relations" ON rate.item_relations;
CREATE POLICY "Service role manage item_relations"
  ON rate.item_relations
  FOR ALL
  TO service_role
  USING (true)
  WITH CHECK (true);

REVOKE ALL ON TABLE rate.relation_types, rate.item_relations
  FROM PUBLIC, anon, authenticated, authenticator, rate_worker, service_role;

GRANT SELECT ON TABLE rate.relation_types TO anon, authenticated;
GRANT SELECT (
  id, source_item_id, target_item_id, relation_type,
  role_label, phase_or_scope, is_primary, sort_order,
  confidence, source_url, status, created_at, updated_at
) ON TABLE rate.item_relations TO anon, authenticated;
GRANT SELECT ON TABLE rate.relation_types TO rate_worker;
GRANT SELECT, INSERT, UPDATE ON TABLE rate.item_relations TO rate_worker;
GRANT ALL ON TABLE rate.relation_types, rate.item_relations TO service_role;

-- 5. Public Related Items RPCs ---------------------------------------------------------------

CREATE OR REPLACE FUNCTION rate.get_item_relations(p_item_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_forward jsonb := '[]'::jsonb;
  v_reverse jsonb := '[]'::jsonb;
  v_reverse_stats jsonb := '[]'::jsonb;
BEGIN
  IF p_item_id IS NULL THEN
    RETURN pg_catalog.jsonb_build_object(
      'forward', v_forward,
      'reverse', v_reverse,
      'reverse_stats', v_reverse_stats
    );
  END IF;

  -- Enforce publication boundary: never disclose relations for missing/draft/archived items.
  IF NOT EXISTS (
    SELECT 1
    FROM rate.items i
    WHERE i.id = p_item_id
      AND i.status = 'published'
  ) THEN
    RETURN pg_catalog.jsonb_build_object(
      'forward', v_forward,
      'reverse', v_reverse,
      'reverse_stats', v_reverse_stats
    );
  END IF;

  SELECT COALESCE(
    pg_catalog.jsonb_agg(
      pg_catalog.jsonb_build_object(
        'id', ir.id,
        'relation_type', ir.relation_type,
        'forward_label_vi', rt.forward_label_vi,
        'forward_label_en', rt.forward_label_en,
        'is_clickable_field', rt.is_clickable_field,
        'display_order', rt.display_order,
        'role_label', ir.role_label,
        'phase_or_scope', ir.phase_or_scope,
        'is_primary', ir.is_primary,
        'sort_order', ir.sort_order,
        'confidence', ir.confidence,
        'source_url', ir.source_url,
        'item', pg_catalog.jsonb_build_object(
          'id', t.id,
          'item_key', t.item_key,
          'slug', t.slug,
          'name', t.name,
          'brand', t.brand,
          'entity_type', t.entity_type,
          'category_slug', tc.slug,
          'category_name', tc.name,
          'thumbnail', COALESCE(t.thumbnail, t.images[1]),
          'expert_rating', t.expert_rating,
          'rating_score', t.rating_score,
          'user_rating_weighted', t.user_rating_weighted,
          'authentic_review_count', t.authentic_review_count
        )
      )
      ORDER BY rt.display_order ASC, ir.is_primary DESC, ir.sort_order ASC, t.name ASC, ir.id ASC
    ),
    '[]'::jsonb
  )
  INTO v_forward
  FROM rate.item_relations ir
  JOIN rate.relation_types rt ON rt.code = ir.relation_type
  JOIN rate.items t ON t.id = ir.target_item_id
  LEFT JOIN rate.categories tc ON tc.id = t.category_id
  WHERE ir.source_item_id = p_item_id
    AND ir.status = 'published'
    AND t.status = 'published';

  SELECT COALESCE(
    pg_catalog.jsonb_agg(
      pg_catalog.jsonb_build_object(
        'id', ir.id,
        'relation_type', ir.relation_type,
        'reverse_label_vi', rt.reverse_label_vi,
        'reverse_label_en', rt.reverse_label_en,
        'display_order', rt.display_order,
        'role_label', ir.role_label,
        'phase_or_scope', ir.phase_or_scope,
        'is_primary', ir.is_primary,
        'sort_order', ir.sort_order,
        'confidence', ir.confidence,
        'source_url', ir.source_url,
        'item', pg_catalog.jsonb_build_object(
          'id', s.id,
          'item_key', s.item_key,
          'slug', s.slug,
          'name', s.name,
          'brand', s.brand,
          'entity_type', s.entity_type,
          'category_slug', sc.slug,
          'category_name', sc.name,
          'thumbnail', COALESCE(s.thumbnail, s.images[1]),
          'expert_rating', s.expert_rating,
          'rating_score', s.rating_score,
          'user_rating_weighted', s.user_rating_weighted,
          'authentic_review_count', s.authentic_review_count,
          'min_price', s.min_price,
          'max_price', s.max_price
        )
      )
      ORDER BY rt.display_order ASC, ir.is_primary DESC, ir.sort_order ASC,
               COALESCE(s.expert_rating, s.rating_score, s.user_rating_weighted, 0) DESC,
               s.name ASC, ir.id ASC
    ),
    '[]'::jsonb
  )
  INTO v_reverse
  FROM rate.item_relations ir
  JOIN rate.relation_types rt ON rt.code = ir.relation_type
  JOIN rate.items s ON s.id = ir.source_item_id
  LEFT JOIN rate.categories sc ON sc.id = s.category_id
  WHERE ir.target_item_id = p_item_id
    AND ir.status = 'published'
    AND s.status = 'published';

  WITH reverse_edges AS (
    SELECT
      ir.relation_type,
      rt.reverse_label_vi,
      rt.reverse_label_en,
      rt.display_order,
      s.id AS source_item_id,
      s.expert_rating,
      COALESCE(NULLIF(s.rating_score, 0), NULLIF(s.user_rating_weighted, 0)) AS effective_user_rating,
      COALESCE(s.authentic_review_count, 0) AS authentic_review_count
    FROM rate.item_relations ir
    JOIN rate.relation_types rt ON rt.code = ir.relation_type
    JOIN rate.items s ON s.id = ir.source_item_id
    WHERE ir.target_item_id = p_item_id
      AND ir.status = 'published'
      AND s.status = 'published'
  ),
  edge_counts AS (
    SELECT relation_type, pg_catalog.count(*)::integer AS relation_count
    FROM reverse_edges
    GROUP BY relation_type
  ),
  distinct_sources AS (
    SELECT DISTINCT ON (relation_type, source_item_id)
      relation_type,
      reverse_label_vi,
      reverse_label_en,
      display_order,
      source_item_id,
      expert_rating,
      effective_user_rating,
      authentic_review_count
    FROM reverse_edges
    ORDER BY relation_type, source_item_id
  ),
  grouped AS (
    SELECT
      d.relation_type,
      d.reverse_label_vi,
      d.reverse_label_en,
      d.display_order,
      pg_catalog.count(*)::integer AS item_count,
      ec.relation_count,
      pg_catalog.round(
        pg_catalog.avg(d.expert_rating) FILTER (WHERE d.expert_rating IS NOT NULL AND d.expert_rating > 0),
        2
      ) AS avg_expert_rating,
      pg_catalog.round(
        pg_catalog.avg(d.effective_user_rating) FILTER (WHERE d.effective_user_rating IS NOT NULL),
        2
      ) AS avg_user_rating,
      COALESCE(pg_catalog.sum(d.authentic_review_count), 0)::integer AS total_authentic_reviews
    FROM distinct_sources d
    JOIN edge_counts ec ON ec.relation_type = d.relation_type
    GROUP BY d.relation_type, d.reverse_label_vi, d.reverse_label_en, d.display_order, ec.relation_count
  )
  SELECT COALESCE(
    pg_catalog.jsonb_agg(
      pg_catalog.jsonb_build_object(
        'relation_type', g.relation_type,
        'reverse_label_vi', g.reverse_label_vi,
        'reverse_label_en', g.reverse_label_en,
        'display_order', g.display_order,
        'item_count', g.item_count,
        'relation_count', g.relation_count,
        'avg_expert_rating', g.avg_expert_rating,
        'avg_user_rating', g.avg_user_rating,
        'total_authentic_reviews', g.total_authentic_reviews
      )
      ORDER BY g.display_order ASC, g.relation_type ASC
    ),
    '[]'::jsonb
  )
  INTO v_reverse_stats
  FROM grouped g;

  RETURN pg_catalog.jsonb_build_object(
    'forward', v_forward,
    'reverse', v_reverse,
    'reverse_stats', v_reverse_stats
  );
END $$;

CREATE OR REPLACE FUNCTION rate.get_category_relation_facets(p_category_slug text)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_cat_id uuid;
  v_result jsonb := '[]'::jsonb;
BEGIN
  IF p_category_slug IS NULL OR pg_catalog.btrim(p_category_slug) = '' THEN
    RETURN v_result;
  END IF;

  SELECT c.id INTO v_cat_id
  FROM rate.categories c
  WHERE c.slug = pg_catalog.btrim(p_category_slug);

  IF v_cat_id IS NULL THEN
    RETURN v_result;
  END IF;

  WITH per_target AS (
    SELECT
      rt.code AS relation_type,
      rt.forward_label_vi,
      rt.forward_label_en,
      rt.display_order,
      t.id AS target_item_id,
      t.slug AS target_slug,
      t.name AS target_name,
      tc.slug AS target_category_slug,
      t.expert_rating,
      t.rating_score,
      pg_catalog.count(DISTINCT ir.source_item_id)::integer AS item_count
    FROM rate.items s
    JOIN rate.item_relations ir ON ir.source_item_id = s.id
    JOIN rate.relation_types rt ON rt.code = ir.relation_type
    JOIN rate.items t ON t.id = ir.target_item_id
    LEFT JOIN rate.categories tc ON tc.id = t.category_id
    WHERE s.category_id = v_cat_id
      AND s.status = 'published'
      AND ir.status = 'published'
      AND t.status = 'published'
    GROUP BY
      rt.code, rt.forward_label_vi, rt.forward_label_en, rt.display_order,
      t.id, t.slug, t.name, tc.slug, t.expert_rating, t.rating_score
  ),
  per_type AS (
    SELECT
      pt.relation_type,
      pt.forward_label_vi,
      pt.forward_label_en,
      pt.display_order,
      pg_catalog.jsonb_agg(
        pg_catalog.jsonb_build_object(
          'item_id', pt.target_item_id,
          'slug', pt.target_slug,
          'name', pt.target_name,
          'category_slug', pt.target_category_slug,
          'expert_rating', pt.expert_rating,
          'rating_score', pt.rating_score,
          'count', pt.item_count
        )
        ORDER BY pt.item_count DESC, pt.target_name ASC, pt.target_item_id ASC
      ) AS targets
    FROM per_target pt
    GROUP BY pt.relation_type, pt.forward_label_vi, pt.forward_label_en, pt.display_order
  )
  SELECT COALESCE(
    pg_catalog.jsonb_agg(
      pg_catalog.jsonb_build_object(
        'relation_type', gt.relation_type,
        'forward_label_vi', gt.forward_label_vi,
        'forward_label_en', gt.forward_label_en,
        'display_order', gt.display_order,
        'targets', gt.targets
      )
      ORDER BY gt.display_order ASC, gt.relation_type ASC
    ),
    '[]'::jsonb
  )
  INTO v_result
  FROM per_type gt;

  RETURN v_result;
END $$;

-- 6. Item-direct community review functions, rating rollups, and triggers --------------------

CREATE OR REPLACE FUNCTION rate.reviews_set_origin()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
DECLARE
  v_parent text;
BEGIN
  -- rate.submit_community_review[_v2] is the only writer of rate_comm_* ids.
  IF NEW.platform_review_id LIKE 'rate\_comm\_%' THEN
    NEW.origin := 'community';
  ELSIF NEW.origin = 'community' THEN
    RAISE EXCEPTION 'origin community is reserved for rate.submit_community_review'
      USING ERRCODE = '22023';
  ELSIF NEW.platform_review_id LIKE 'syn-rv-%' OR NEW.platform_review_id LIKE 'bf-rv-%' THEN
    -- The synthetic / backfilled review id conventions are never public.
    NEW.origin := 'synthetic';
  ELSIF NEW.origin = 'crawl' THEN
    IF NEW.product_id IS NULL THEN
      RAISE EXCEPTION 'crawl reviews require product_id'
        USING ERRCODE = '23514';
    END IF;
    -- A review on a fabricated listing is fabricated too.
    SELECT p.origin INTO v_parent FROM rate.products p WHERE p.id = NEW.product_id;
    IF v_parent IS NOT NULL AND v_parent <> 'crawl' THEN
      NEW.origin := v_parent;
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_reviews_set_origin ON rate.reviews;
CREATE TRIGGER trg_reviews_set_origin
  BEFORE INSERT OR UPDATE OF platform_review_id, origin, product_id ON rate.reviews
  FOR EACH ROW EXECUTE FUNCTION rate.reviews_set_origin();

CREATE OR REPLACE FUNCTION rate.item_criteria_summary(p_item_id uuid)
RETURNS TABLE (rating_score numeric, rating_weight_sum numeric, criteria_scores jsonb)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_has_values boolean := pg_catalog.to_regprocedure('rate.review_completeness_factor(jsonb)') IS NOT NULL
                          AND pg_catalog.to_regclass('rate.review_values') IS NOT NULL;
  v_join text := '';
  v_weight text := 'LEAST(3.0, r.helpfulness_weight)::numeric';
BEGIN
  IF p_item_id IS NULL THEN
    RETURN;
  END IF;

  IF v_has_values THEN
    v_join := 'LEFT JOIN rate.review_values v ON v.review_id = r.id';
    v_weight := 'LEAST(3.0, r.helpfulness_weight * rate.review_completeness_factor(v.value_breakdown))::numeric';
  END IF;

  RETURN QUERY EXECUTE pg_catalog.format($q$
    WITH eligible AS (
      SELECT %1$s AS w,
             COALESCE(r.rating_exact, r.rating_star)::numeric AS star,
             r.criteria_ratings
      FROM rate.products p
      JOIN rate.reviews r ON r.product_id = p.id
      JOIN rate.review_flags f ON f.review_id = r.id
      %2$s
      WHERE p.item_id = $1
        AND p.origin = 'crawl'
        AND r.origin IN ('crawl', 'community')
        AND r.reviewer_type = 'user'
        AND COALESCE(f.include_in_rating, true)
        AND r.helpfulness_weight > 0
      UNION ALL
      SELECT %1$s AS w,
             COALESCE(r.rating_exact, r.rating_star)::numeric AS star,
             r.criteria_ratings
      FROM rate.reviews r
      JOIN rate.review_flags f ON f.review_id = r.id
      %2$s
      WHERE r.product_id IS NULL
        AND r.item_id = $1
        AND r.origin = 'community'
        AND r.reviewer_type = 'user'
        AND COALESCE(f.include_in_rating, true)
        AND r.helpfulness_weight > 0
    ),
    overall AS (
      SELECT pg_catalog.round(COALESCE(pg_catalog.sum(w), 0), 2) AS weight_sum,
             CASE WHEN pg_catalog.sum(w) > 0
                  THEN pg_catalog.round((3 * 4.2 + pg_catalog.sum(w * star)) / (3 + pg_catalog.sum(w)), 3)
             END AS score
      FROM eligible
      WHERE star BETWEEN 1 AND 5
    ),
    per_criterion AS (
      SELECT c.key,
             pg_catalog.count(*) AS writers,
             pg_catalog.round(pg_catalog.sum(e.w), 2) AS weight_sum,
             pg_catalog.sum(LEAST(1.0, e.w)) AS shown_sum,
             pg_catalog.round((3 * 4.2 + pg_catalog.sum(e.w * (c.value #>> '{}')::numeric)) / (3 + pg_catalog.sum(e.w)), 3) AS score
      FROM eligible e
      CROSS JOIN LATERAL pg_catalog.jsonb_each(
        CASE WHEN pg_catalog.jsonb_typeof(e.criteria_ratings) = 'object' THEN e.criteria_ratings
             ELSE '{}'::jsonb END
      ) AS c(key, value)
      WHERE c.key ~ '^[a-z_]{2,32}$'
        AND pg_catalog.jsonb_typeof(c.value) = 'number'
        AND (c.value #>> '{}')::numeric BETWEEN 1 AND 5
      GROUP BY c.key
    )
    SELECT o.score,
           o.weight_sum,
           COALESCE(
             (SELECT pg_catalog.jsonb_object_agg(pc.key, pg_catalog.jsonb_build_object(
                       'score', pc.score, 'weight_sum', pc.weight_sum, 'writers', pc.writers))
              FROM per_criterion pc
              WHERE pc.writers >= 3 AND pc.shown_sum >= 1.5),
             '{}'::jsonb
           )
    FROM overall o
  $q$, v_weight, v_join) USING p_item_id;
END $$;

CREATE OR REPLACE FUNCTION rate.master_rating_extras(p_master_id uuid)
RETURNS TABLE (rating_score numeric, rating_weight_sum numeric, criteria_scores jsonb)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_item uuid := rate.master_rating_item(p_master_id);
  v_eligible_sql text;
BEGIN
  IF v_item IS NULL THEN
    v_eligible_sql := $sql$
      -- P6: the stored weight times the completeness factor (D6), capped at 3.
      SELECT LEAST(3.0, r.helpfulness_weight * rate.review_completeness_factor(v.value_breakdown))::numeric AS w,
             COALESCE(r.rating_exact, r.rating_star)::numeric AS star,
             r.criteria_ratings
      FROM rate.products p
      JOIN rate.reviews r ON r.product_id = p.id
      JOIN rate.review_flags f ON f.review_id = r.id
      LEFT JOIN rate.review_values v ON v.review_id = r.id
      WHERE p.cluster_id = $1
        AND p.origin = 'crawl'
        AND r.origin IN ('crawl', 'community')
        AND r.reviewer_type = 'user'
        AND COALESCE(f.include_in_rating, true)
        AND r.helpfulness_weight > 0
    $sql$;
  ELSE
    v_eligible_sql := $sql$
      -- P6: the stored weight times the completeness factor (D6), capped at 3.
      SELECT LEAST(3.0, r.helpfulness_weight * rate.review_completeness_factor(v.value_breakdown))::numeric AS w,
             COALESCE(r.rating_exact, r.rating_star)::numeric AS star,
             r.criteria_ratings
      FROM rate.products p
      JOIN rate.reviews r ON r.product_id = p.id
      JOIN rate.review_flags f ON f.review_id = r.id
      LEFT JOIN rate.review_values v ON v.review_id = r.id
      WHERE p.item_id = $1
        AND p.origin = 'crawl'
        AND r.origin IN ('crawl', 'community')
        AND r.reviewer_type = 'user'
        AND COALESCE(f.include_in_rating, true)
        AND r.helpfulness_weight > 0
      UNION ALL
      SELECT LEAST(3.0, r.helpfulness_weight * rate.review_completeness_factor(v.value_breakdown))::numeric AS w,
             COALESCE(r.rating_exact, r.rating_star)::numeric AS star,
             r.criteria_ratings
      FROM rate.reviews r
      JOIN rate.review_flags f ON f.review_id = r.id
      LEFT JOIN rate.review_values v ON v.review_id = r.id
      WHERE r.product_id IS NULL
        AND r.item_id = $1
        AND r.origin = 'community'
        AND r.reviewer_type = 'user'
        AND COALESCE(f.include_in_rating, true)
        AND r.helpfulness_weight > 0
    $sql$;
  END IF;

  RETURN QUERY EXECUTE pg_catalog.format($q$
    WITH eligible AS (
      %s
    ),
    overall AS (
      SELECT pg_catalog.round(COALESCE(pg_catalog.sum(w), 0), 2) AS weight_sum,
             CASE WHEN pg_catalog.sum(w) > 0
                  THEN pg_catalog.round((3 * 4.2 + pg_catalog.sum(w * star)) / (3 + pg_catalog.sum(w)), 3)
             END AS score
      FROM eligible
      WHERE star BETWEEN 1 AND 5
    ),
    per_criterion AS (
      SELECT c.key,
             pg_catalog.count(*) AS writers,
             pg_catalog.round(pg_catalog.sum(e.w), 2) AS weight_sum,
             pg_catalog.sum(LEAST(1.0, e.w)) AS shown_sum,
             pg_catalog.round((3 * 4.2 + pg_catalog.sum(e.w * (c.value #>> '{}')::numeric)) / (3 + pg_catalog.sum(e.w)), 3) AS score
      FROM eligible e
      CROSS JOIN LATERAL pg_catalog.jsonb_each(
        CASE WHEN pg_catalog.jsonb_typeof(e.criteria_ratings) = 'object' THEN e.criteria_ratings
             ELSE '{}'::jsonb END
      ) AS c(key, value)
      WHERE c.key ~ '^[a-z_]{2,32}$'
        AND pg_catalog.jsonb_typeof(c.value) = 'number'
        AND (c.value #>> '{}')::numeric BETWEEN 1 AND 5
      GROUP BY c.key
    )
    SELECT o.score,
           o.weight_sum,
           COALESCE(
             (SELECT pg_catalog.jsonb_object_agg(pc.key, pg_catalog.jsonb_build_object(
                       'score', pc.score, 'weight_sum', pc.weight_sum, 'writers', pc.writers))
              FROM per_criterion pc
              WHERE pc.writers >= 3 AND pc.shown_sum >= 1.5),
             '{}'::jsonb
           )
    FROM overall o
  $q$, v_eligible_sql)
  USING COALESCE(v_item, p_master_id);
END $$;

CREATE OR REPLACE FUNCTION rate.refresh_item_rating(p_item_id uuid)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_weighted numeric;
  v_n        integer;
BEGIN
  IF p_item_id IS NULL THEN
    RETURN;
  END IF;

  -- Lock the Item row first so concurrent vote/edit/delete paths on item-direct or
  -- cluster_id IS NULL reviews serialize on rate.items without lost updates.
  PERFORM 1
  FROM rate.items i
  WHERE i.id = p_item_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN;
  END IF;

  WITH eligible AS (
    SELECT r.rating_star, r.helpfulness_weight, r.reviewer_type
    FROM rate.products p
    JOIN rate.reviews r ON r.product_id = p.id
    JOIN rate.review_flags f ON f.review_id = r.id
    WHERE p.item_id = p_item_id
      AND p.origin = 'crawl'
      AND r.origin IN ('crawl', 'community')
      AND COALESCE(f.include_in_rating, true)
      AND r.helpfulness_weight > 0
    UNION ALL
    SELECT r.rating_star, r.helpfulness_weight, r.reviewer_type
    FROM rate.reviews r
    JOIN rate.review_flags f ON f.review_id = r.id
    WHERE r.product_id IS NULL
      AND r.item_id = p_item_id
      AND r.origin = 'community'
      AND COALESCE(f.include_in_rating, true)
      AND r.helpfulness_weight > 0
  )
  SELECT
    COALESCE(pg_catalog.round(
      (pg_catalog.sum(e.rating_star * e.helpfulness_weight) FILTER (WHERE e.reviewer_type = 'user'))
      / NULLIF(pg_catalog.sum(e.helpfulness_weight) FILTER (WHERE e.reviewer_type = 'user'), 0),
      2
    ), 0),
    COALESCE((pg_catalog.count(*) FILTER (WHERE e.reviewer_type = 'user'))::integer, 0)
  INTO v_weighted, v_n
  FROM eligible e;

  UPDATE rate.master_products m
  SET user_rating_weighted = v_weighted,
      authentic_review_count = v_n,
      updated_at = pg_catalog.now()
  WHERE m.id IN (
    SELECT mp.id FROM rate.master_products mp
    WHERE mp.item_id = p_item_id
      AND (mp.user_rating_weighted, mp.authentic_review_count) IS DISTINCT FROM (v_weighted, v_n)
    ORDER BY mp.id
    FOR UPDATE SKIP LOCKED
  );

  UPDATE rate.items i
  SET user_rating_weighted = v_weighted,
      authentic_review_count = v_n
  WHERE i.id = p_item_id
    AND (i.user_rating_weighted, i.authentic_review_count) IS DISTINCT FROM (v_weighted, v_n);

  PERFORM rate.refresh_item_criteria_summary(p_item_id, false);
END $$;

CREATE OR REPLACE FUNCTION rate.refresh_review_vote_counts(p_review_id uuid)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_up integer;
  v_down integer;
  v_rep integer;
  v_cat text;
  v_verdict text;
  v_inc boolean;
  v_master uuid;
  v_item uuid;
BEGIN
  IF p_review_id IS NULL THEN
    RETURN;
  END IF;

  -- Preserve 20261210160000: FOR NO KEY UPDATE on reviews avoids FK check deadlocks on review_votes.
  PERFORM 1
  FROM rate.reviews r
  WHERE r.id = p_review_id
  FOR NO KEY UPDATE;

  IF NOT FOUND THEN
    RETURN;
  END IF;

  SELECT
    pg_catalog.count(*) FILTER (WHERE vote = 'up'),
    pg_catalog.count(*) FILTER (WHERE vote = 'down'),
    pg_catalog.count(*) FILTER (WHERE reported)
  INTO v_up, v_down, v_rep
  FROM rate.review_votes
  WHERE review_id = p_review_id;

  SELECT f.flag_category, f.verdict, COALESCE(f.include_in_rating, true)
  INTO v_cat, v_verdict, v_inc
  FROM rate.review_flags f
  WHERE f.review_id = p_review_id;

  UPDATE rate.reviews
  SET upvotes = v_up,
      downvotes = v_down,
      report_count = v_rep,
      helpfulness_weight = CASE
        WHEN NOT COALESCE(v_inc, true) THEN 0.00
        ELSE rate.compute_review_weight(
          v_up, v_down, v_rep,
          COALESCE(v_cat, 'authentic'),
          COALESCE(v_verdict, 'unanalyzed')
        )
      END
  WHERE id = p_review_id;

  SELECT p.cluster_id, COALESCE(p.item_id, r.item_id)
  INTO v_master, v_item
  FROM rate.reviews r
  LEFT JOIN rate.products p ON p.id = r.product_id
  WHERE r.id = p_review_id;

  -- Canonical lock order: master_products before items when cluster_id is present;
  -- item-only listings (cluster_id IS NULL) and item-direct reviews refresh rate.items directly.
  IF v_master IS NOT NULL THEN
    PERFORM rate.refresh_master_product_rating(v_master);
  ELSIF v_item IS NOT NULL THEN
    PERFORM rate.refresh_item_rating(v_item);
  END IF;
END;
$$;

CREATE OR REPLACE FUNCTION rate.refresh_item_criteria_summaries(p_items uuid[])
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_item uuid;
BEGIN
  IF p_items IS NULL OR pg_catalog.cardinality(p_items) = 0 THEN
    RETURN;
  END IF;

  FOR v_item IN
    SELECT DISTINCT u
    FROM pg_catalog.unnest(p_items) AS u
    WHERE u IS NOT NULL
    ORDER BY 1
  LOOP
    PERFORM rate.refresh_item_criteria_summary(v_item, true);
  END LOOP;
END $$;

CREATE OR REPLACE FUNCTION rate.reviews_refresh_rating_extras()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    PERFORM rate.refresh_rating_extras_of_products(ARRAY(
      SELECT product_id FROM changed_new WHERE product_id IS NOT NULL
    ));
    PERFORM rate.refresh_item_criteria_summaries(ARRAY(
      SELECT item_id FROM changed_new WHERE product_id IS NULL AND item_id IS NOT NULL
    ));
  ELSIF TG_OP = 'UPDATE' THEN
    PERFORM rate.refresh_rating_extras_of_products(ARRAY(
      SELECT x.product_id
      FROM changed_new n
      JOIN changed_old o ON o.id = n.id,
           LATERAL (VALUES (n.product_id), (o.product_id)) x(product_id)
      WHERE x.product_id IS NOT NULL
        AND (n.product_id, n.item_id, n.rating_star, n.rating_exact, n.criteria_ratings,
             n.helpfulness_weight, n.reviewer_type, n.origin)
            IS DISTINCT FROM
            (o.product_id, o.item_id, o.rating_star, o.rating_exact, o.criteria_ratings,
             o.helpfulness_weight, o.reviewer_type, o.origin)
    ));
    PERFORM rate.refresh_item_criteria_summaries(ARRAY(
      SELECT x.item_id
      FROM changed_new n
      JOIN changed_old o ON o.id = n.id,
           LATERAL (VALUES
             (CASE WHEN n.product_id IS NULL THEN n.item_id END),
             (CASE WHEN o.product_id IS NULL THEN o.item_id END)
           ) x(item_id)
      WHERE x.item_id IS NOT NULL
        AND (n.product_id, n.item_id, n.rating_star, n.rating_exact, n.criteria_ratings,
             n.helpfulness_weight, n.reviewer_type, n.origin)
            IS DISTINCT FROM
            (o.product_id, o.item_id, o.rating_star, o.rating_exact, o.criteria_ratings,
             o.helpfulness_weight, o.reviewer_type, o.origin)
    ));
  ELSE
    PERFORM rate.refresh_rating_extras_of_products(ARRAY(
      SELECT product_id FROM changed_old WHERE product_id IS NOT NULL
    ));
    PERFORM rate.refresh_item_criteria_summaries(ARRAY(
      SELECT item_id FROM changed_old WHERE product_id IS NULL AND item_id IS NOT NULL
    ));
  END IF;
  RETURN NULL;
END $$;

CREATE OR REPLACE FUNCTION rate.review_flags_refresh_rating_extras()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    PERFORM rate.refresh_rating_extras_of_products(ARRAY(
      SELECT r.product_id
      FROM changed_new f
      JOIN rate.reviews r ON r.id = f.review_id
      WHERE r.product_id IS NOT NULL
    ));
    PERFORM rate.refresh_item_criteria_summaries(ARRAY(
      SELECT r.item_id
      FROM changed_new f
      JOIN rate.reviews r ON r.id = f.review_id
      WHERE r.product_id IS NULL AND r.item_id IS NOT NULL
    ));
  ELSIF TG_OP = 'UPDATE' THEN
    PERFORM rate.refresh_rating_extras_of_products(ARRAY(
      SELECT r.product_id
      FROM changed_new n
      JOIN changed_old o ON o.review_id = n.review_id
      JOIN rate.reviews r ON r.id = n.review_id
      WHERE r.product_id IS NOT NULL
        AND n.include_in_rating IS DISTINCT FROM o.include_in_rating
    ));
    PERFORM rate.refresh_item_criteria_summaries(ARRAY(
      SELECT r.item_id
      FROM changed_new n
      JOIN changed_old o ON o.review_id = n.review_id
      JOIN rate.reviews r ON r.id = n.review_id
      WHERE r.product_id IS NULL
        AND r.item_id IS NOT NULL
        AND n.include_in_rating IS DISTINCT FROM o.include_in_rating
    ));
  ELSE
    PERFORM rate.refresh_rating_extras_of_products(ARRAY(
      SELECT r.product_id
      FROM changed_old f
      JOIN rate.reviews r ON r.id = f.review_id
      WHERE r.product_id IS NOT NULL
    ));
    PERFORM rate.refresh_item_criteria_summaries(ARRAY(
      SELECT r.item_id
      FROM changed_old f
      JOIN rate.reviews r ON r.id = f.review_id
      WHERE r.product_id IS NULL AND r.item_id IS NOT NULL
    ));
  END IF;
  RETURN NULL;
END $$;

CREATE OR REPLACE FUNCTION rate.review_values_refresh_rating_extras()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    PERFORM rate.refresh_rating_extras_of_products(ARRAY(
      SELECT r.product_id
      FROM changed_new n
      JOIN rate.reviews r ON r.id = n.review_id
      WHERE r.product_id IS NOT NULL
        AND rate.review_completeness_factor(n.value_breakdown) <> 1
    ));
    PERFORM rate.refresh_item_criteria_summaries(ARRAY(
      SELECT r.item_id
      FROM changed_new n
      JOIN rate.reviews r ON r.id = n.review_id
      WHERE r.product_id IS NULL
        AND r.item_id IS NOT NULL
        AND rate.review_completeness_factor(n.value_breakdown) <> 1
    ));
  ELSIF TG_OP = 'UPDATE' THEN
    PERFORM rate.refresh_rating_extras_of_products(ARRAY(
      SELECT r.product_id
      FROM changed_new n
      JOIN changed_old o ON o.review_id = n.review_id
      JOIN rate.reviews r ON r.id = n.review_id
      WHERE r.product_id IS NOT NULL
        AND rate.review_completeness_factor(n.value_breakdown)
            IS DISTINCT FROM rate.review_completeness_factor(o.value_breakdown)
    ));
    PERFORM rate.refresh_item_criteria_summaries(ARRAY(
      SELECT r.item_id
      FROM changed_new n
      JOIN changed_old o ON o.review_id = n.review_id
      JOIN rate.reviews r ON r.id = n.review_id
      WHERE r.product_id IS NULL
        AND r.item_id IS NOT NULL
        AND rate.review_completeness_factor(n.value_breakdown)
            IS DISTINCT FROM rate.review_completeness_factor(o.value_breakdown)
    ));
  ELSE
    PERFORM rate.refresh_rating_extras_of_products(ARRAY(
      SELECT r.product_id
      FROM changed_old o
      JOIN rate.reviews r ON r.id = o.review_id
      WHERE r.product_id IS NOT NULL
        AND rate.review_completeness_factor(o.value_breakdown) <> 1
    ));
    PERFORM rate.refresh_item_criteria_summaries(ARRAY(
      SELECT r.item_id
      FROM changed_old o
      JOIN rate.reviews r ON r.id = o.review_id
      WHERE r.product_id IS NULL
        AND r.item_id IS NOT NULL
        AND rate.review_completeness_factor(o.value_breakdown) <> 1
    ));
  END IF;
  RETURN NULL;
END $$;

CREATE OR REPLACE FUNCTION rate.submit_community_review(
  p_master_product_id uuid,
  p_author_name text,
  p_rating_star integer,
  p_comment text,
  p_variation text DEFAULT NULL,
  p_reviewer_type text DEFAULT 'user',
  p_criteria_ratings jsonb DEFAULT '{}'::jsonb
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_uid uuid := auth.uid();
  v_claims jsonb := COALESCE(NULLIF(pg_catalog.current_setting('request.jwt.claims', true), '')::jsonb, '{}'::jsonb);
  v_claim_role text := COALESCE(v_claims ->> 'role', '');
  v_is_service boolean;
  v_item_id uuid;
  v_product_id uuid;
  v_review_id uuid;
  v_created_at timestamptz;
  v_clean_author text;
  v_clean_comment text;
  v_clean_variation text;
  v_clean_type text;
  v_clean_criteria jsonb;
  v_comment_len integer;
  v_recent integer;
  v_verdict text := 'unanalyzed';
  v_flag_category text := NULL;
  v_reason text := 'Đánh giá cộng đồng đang chờ phân tích, chưa được tính vào điểm trung bình.';
BEGIN
  v_is_service := v_claim_role = 'service_role';

  IF v_uid IS NULL AND NOT v_is_service THEN
    RAISE EXCEPTION 'Bạn cần đăng nhập để gửi đánh giá' USING ERRCODE = '42501';
  END IF;

  IF NOT v_is_service AND COALESCE(v_claims ->> 'is_anonymous', 'false') = 'true' THEN
    RAISE EXCEPTION 'Bạn cần đăng nhập bằng tài khoản thật để gửi đánh giá' USING ERRCODE = '42501';
  END IF;

  IF p_master_product_id IS NULL THEN
    RAISE EXCEPTION 'master_product_id is required' USING ERRCODE = '22023';
  END IF;

  v_clean_author := pg_catalog.left(pg_catalog.btrim(COALESCE(p_author_name, '')), 80);
  IF pg_catalog.char_length(v_clean_author) < 2 THEN
    v_clean_author := 'Người dùng Rate.vn';
  END IF;

  v_clean_comment := pg_catalog.btrim(COALESCE(p_comment, ''));
  v_comment_len := pg_catalog.char_length(v_clean_comment);
  IF v_comment_len < 15 OR v_comment_len > 3000 THEN
    RAISE EXCEPTION 'Nội dung đánh giá phải từ 15 đến 3000 ký tự' USING ERRCODE = '22023';
  END IF;

  IF p_rating_star IS NULL OR p_rating_star < 1 OR p_rating_star > 5 THEN
    RAISE EXCEPTION 'Số sao đánh giá phải từ 1 đến 5' USING ERRCODE = '22023';
  END IF;

  v_clean_type := CASE
    WHEN p_reviewer_type = 'expert' AND v_is_service THEN 'expert'
    ELSE 'user'
  END;

  v_clean_criteria := CASE
    WHEN p_criteria_ratings IS NOT NULL AND jsonb_typeof(p_criteria_ratings) = 'object'
    THEN p_criteria_ratings
    ELSE '{}'::jsonb
  END;

  v_clean_variation := NULLIF(pg_catalog.left(pg_catalog.btrim(COALESCE(p_variation, '')), 120), '');

  SELECT m.item_id INTO v_item_id
  FROM rate.master_products m
  WHERE m.id = p_master_product_id;

  IF NOT FOUND THEN
    SELECT i.id INTO v_item_id
    FROM rate.items i
    WHERE i.id = p_master_product_id;
  END IF;

  SELECT p.id INTO v_product_id
  FROM rate.products p
  WHERE p.origin = 'crawl'
    AND (
      p.cluster_id = p_master_product_id
      OR (v_item_id IS NOT NULL AND p.item_id = v_item_id)
    )
  ORDER BY (p.cluster_id = p_master_product_id) DESC NULLS LAST,
           p.price_current ASC NULLS LAST,
           p.created_at ASC
  LIMIT 1;

  IF v_product_id IS NULL THEN
    RAISE EXCEPTION 'Không tìm thấy listing liên kết cho sản phẩm chuẩn hóa này' USING ERRCODE = 'P0002';
  END IF;

  IF v_uid IS NOT NULL THEN
    PERFORM pg_catalog.pg_advisory_xact_lock(
      pg_catalog.hashtextextended('rate.submit_community_review:' || v_uid::text, 0)
    );

    -- Check duplicates across both listing-backed and item-direct community reviews.
    IF EXISTS (
      SELECT 1
      FROM rate.review_authors a
      JOIN rate.reviews r ON r.id = a.review_id
      LEFT JOIN rate.products p ON p.id = r.product_id
      WHERE a.author_user_id = v_uid
        AND (
          p.cluster_id = p_master_product_id
          OR (v_item_id IS NOT NULL AND (p.item_id = v_item_id OR r.item_id = v_item_id))
        )
    ) THEN
      RAISE EXCEPTION 'Bạn đã gửi đánh giá cho sản phẩm này' USING ERRCODE = '23505';
    END IF;

    SELECT
      (SELECT pg_catalog.count(*)
       FROM rate.review_authors
       WHERE author_user_id = v_uid
         AND created_at > pg_catalog.now() - interval '24 hours')
      +
      (SELECT pg_catalog.count(*)
       FROM rate.review_deleted_submissions
       WHERE author_user_id = v_uid
         AND submitted_at > pg_catalog.now() - interval '24 hours')
    INTO v_recent;

    IF v_recent >= 5 THEN
      RAISE EXCEPTION 'Bạn đã gửi quá 5 đánh giá trong 24 giờ, vui lòng thử lại sau' USING ERRCODE = '54000';
    END IF;
  END IF;

  IF v_clean_comment ~* '(nhận xu|kiếm xu|lấy xu|comment lấy xu|hình ảnh chỉ mang tính chất|video chỉ mang tính chất)' THEN
    v_verdict := 'suspicious';
    v_flag_category := 'low_value_coin_spam';
    v_reason := 'Phát hiện cụm từ bình luận cày xu mẫu, loại khỏi điểm trung bình.';
  ELSIF v_clean_comment ~* '(inbox zalo|liên hệ zalo|nhắn zalo|http://|https://|shopee\.ee|s\.shopee)' THEN
    v_verdict := 'suspicious';
    v_flag_category := 'seeding_fake';
    v_reason := 'Phát hiện đường dẫn quảng cáo hoặc điều hướng ngoài luồng, loại khỏi điểm trung bình.';
  ELSIF p_rating_star <= 2 AND v_clean_comment ~* '(shop lừa đảo sang shop|mua bên shop khác tốt hơn|đừng mua shop này qua shop)' THEN
    v_verdict := 'suspicious';
    v_flag_category := 'competitor_sabotage';
    v_reason := 'Nghi vấn điều hướng sang đối thủ, loại khỏi điểm trung bình.';
  ELSIF v_comment_len < 30 THEN
    v_verdict := 'suspicious';
    v_flag_category := 'low_value_coin_spam';
    v_reason := 'Nội dung quá ngắn để kiểm chứng trải nghiệm, loại khỏi điểm trung bình.';
  END IF;

  INSERT INTO rate.reviews (
    product_id,
    platform_review_id,
    author_name,
    rating_star,
    comment,
    variation,
    is_verified_buyer,
    reviewer_type,
    criteria_ratings,
    upvotes,
    downvotes,
    report_count,
    helpfulness_weight
  )
  VALUES (
    v_product_id,
    'rate_comm_' || pg_catalog.replace(pg_catalog.gen_random_uuid()::text, '-', ''),
    v_clean_author,
    p_rating_star::smallint,
    v_clean_comment,
    v_clean_variation,
    NULL,
    v_clean_type,
    v_clean_criteria,
    0,
    0,
    0,
    0.00
  )
  RETURNING id, created_at INTO v_review_id, v_created_at;

  IF v_uid IS NOT NULL THEN
    INSERT INTO rate.review_authors (review_id, author_user_id)
    VALUES (v_review_id, v_uid);
  END IF;

  INSERT INTO rate.review_flags (
    review_id,
    verdict,
    fake_probability,
    flag_category,
    include_in_rating,
    reason,
    signals,
    detector,
    detector_version,
    input_hash
  )
  VALUES (
    v_review_id,
    v_verdict,
    NULL,
    v_flag_category,
    false,
    v_reason,
    '{}'::jsonb,
    'rate-community-guard',
    'v2',
    rate.review_input_hash(v_clean_author, p_rating_star::smallint, v_clean_comment)
  );

  RETURN jsonb_build_object(
    'id', v_review_id,
    'product_id', v_product_id,
    'author_name', v_clean_author,
    'rating_star', p_rating_star,
    'comment', v_clean_comment,
    'variation', v_clean_variation,
    'reviewer_type', v_clean_type,
    'criteria_ratings', v_clean_criteria,
    'verdict', v_verdict,
    'flag_category', v_flag_category,
    'fake_probability', NULL,
    'include_in_rating', false,
    'helpfulness_weight', 0,
    'reason', v_reason,
    'created_at', v_created_at
  );
END;
$$;

CREATE OR REPLACE FUNCTION rate.submit_community_review_v2(
  p_master_product_id uuid,
  p_criteria_ratings jsonb,
  p_verdict text,
  p_pros jsonb,
  p_cons jsonb,
  p_criterion_points jsonb DEFAULT '{}'::jsonb,
  p_comment text DEFAULT NULL,
  p_author_name text DEFAULT NULL,
  p_variation text DEFAULT NULL,
  p_reviewer_type text DEFAULT 'user'
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_uid uuid := auth.uid();
  v_claims jsonb := COALESCE(NULLIF(pg_catalog.current_setting('request.jwt.claims', true), '')::jsonb, '{}'::jsonb);
  v_is_service boolean;
  v_item_id uuid;
  v_master_status text;
  v_item_status text;
  v_category text;
  v_version integer;
  v_criterion record;
  v_value jsonb;
  v_star numeric;
  v_clean_criteria jsonb := '{}'::jsonb;
  v_weighted numeric := 0;
  v_weights integer := 0;
  v_skipped integer := 0;
  v_rating_exact numeric(2, 1);
  v_rating_star smallint;
  v_verdict text;
  v_verdict_len integer;
  v_pros text[];
  v_cons text[];
  v_key text;
  v_points jsonb;
  v_cr_pros text[];
  v_cr_cons text[];
  v_criterion_lines jsonb := '[]'::jsonb;
  v_comment text;
  v_comment_len integer;
  v_all_text text;
  v_clean_author text;
  v_clean_variation text;
  v_clean_type text;
  v_product_id uuid;
  v_recent integer;
  v_review_id uuid;
  v_created_at timestamptz;
  v_line_count integer := 0;
  v_i integer;
  v_flag_verdict text := 'unanalyzed';
  v_flag_category text := NULL;
  v_reason text := 'Đánh giá cộng đồng đang chờ phân tích, chưa được tính vào điểm trung bình.';
BEGIN
  v_is_service := COALESCE(v_claims ->> 'role', '') = 'service_role';

  IF v_uid IS NULL AND NOT v_is_service THEN
    RAISE EXCEPTION 'Bạn cần đăng nhập để gửi đánh giá' USING ERRCODE = '42501';
  END IF;
  IF NOT v_is_service AND COALESCE(v_claims ->> 'is_anonymous', 'false') = 'true' THEN
    RAISE EXCEPTION 'Bạn cần đăng nhập bằng tài khoản thật để gửi đánh giá' USING ERRCODE = '42501';
  END IF;
  IF p_master_product_id IS NULL THEN
    RAISE EXCEPTION 'master_product_id is required' USING ERRCODE = '22023', DETAIL = 'master_product_id';
  END IF;

  SELECT m.item_id, m.status, c.slug
  INTO v_item_id, v_master_status, v_category
  FROM rate.master_products m
  LEFT JOIN rate.categories c ON c.id = m.category_id
  WHERE m.id = p_master_product_id;

  IF NOT FOUND THEN
    SELECT i.id, i.status, c.slug
    INTO v_item_id, v_item_status, v_category
    FROM rate.items i
    LEFT JOIN rate.categories c ON c.id = i.category_id
    WHERE i.id = p_master_product_id;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'Không tìm thấy sản phẩm' USING ERRCODE = 'P0002', DETAIL = 'master_product_id';
    END IF;
  ELSIF v_item_id IS NOT NULL THEN
    SELECT i.status, COALESCE(v_category, c.slug)
    INTO v_item_status, v_category
    FROM rate.items i
    LEFT JOIN rate.categories c ON c.id = i.category_id
    WHERE i.id = v_item_id;
  END IF;

  -- Anti-oracle guard: non-service callers cannot submit reviews on unpublished items or variants.
  IF NOT v_is_service
     AND (
       (v_master_status IS NOT NULL AND v_master_status IS DISTINCT FROM 'published')
       OR (v_item_id IS NOT NULL AND v_item_status IS DISTINCT FROM 'published')
     ) THEN
    RAISE EXCEPTION 'Không tìm thấy sản phẩm' USING ERRCODE = 'P0002', DETAIL = 'master_product_id';
  END IF;

  SELECT pg_catalog.max(criteria_version) INTO v_version
  FROM rate.rating_criteria WHERE category_slug = v_category;
  IF v_version IS NULL THEN
    RAISE EXCEPTION 'Danh mục này chưa có tiêu chí chấm điểm' USING ERRCODE = '22023', DETAIL = 'criteria';
  END IF;

  IF p_criteria_ratings IS NULL OR jsonb_typeof(p_criteria_ratings) <> 'object' THEN
    RAISE EXCEPTION 'Hãy chấm điểm các tiêu chí' USING ERRCODE = '22023', DETAIL = 'criteria';
  END IF;
  FOR v_key IN SELECT jsonb_object_keys(p_criteria_ratings) LOOP
    IF NOT EXISTS (SELECT 1 FROM rate.rating_criteria
                   WHERE criteria_version = v_version AND category_slug = v_category AND key = v_key) THEN
      RAISE EXCEPTION 'Tiêu chí không thuộc danh mục này' USING ERRCODE = '22023', DETAIL = 'criteria.' || pg_catalog.left(v_key, 40);
    END IF;
  END LOOP;
  FOR v_criterion IN
    SELECT key, weight, required FROM rate.rating_criteria
    WHERE criteria_version = v_version AND category_slug = v_category
    ORDER BY position
  LOOP
    v_value := p_criteria_ratings -> v_criterion.key;
    IF v_value IS NULL OR jsonb_typeof(v_value) = 'null' THEN
      IF v_criterion.required THEN
        RAISE EXCEPTION 'Tiêu chí này là bắt buộc' USING ERRCODE = '22023', DETAIL = 'criteria.' || v_criterion.key;
      END IF;
      v_skipped := v_skipped + 1;
      CONTINUE;
    END IF;
    IF jsonb_typeof(v_value) <> 'number' THEN
      RAISE EXCEPTION 'Số sao phải từ 1 đến 5, bước 0,5' USING ERRCODE = '22023', DETAIL = 'criteria.' || v_criterion.key;
    END IF;
    v_star := (v_value #>> '{}')::numeric;
    IF v_star < 1 OR v_star > 5 OR v_star * 2 <> pg_catalog.trunc(v_star * 2) THEN
      RAISE EXCEPTION 'Số sao phải từ 1 đến 5, bước 0,5' USING ERRCODE = '22023', DETAIL = 'criteria.' || v_criterion.key;
    END IF;
    v_star := pg_catalog.round(v_star, 1);
    v_clean_criteria := v_clean_criteria || jsonb_build_object(v_criterion.key, v_star);
    v_weighted := v_weighted + v_star * v_criterion.weight;
    v_weights := v_weights + v_criterion.weight;
  END LOOP;
  IF v_skipped > 2 THEN
    RAISE EXCEPTION 'Chỉ được bỏ qua tối đa 2 tiêu chí' USING ERRCODE = '22023', DETAIL = 'criteria';
  END IF;
  v_rating_exact := pg_catalog.round(v_weighted / v_weights, 1);
  v_rating_star := pg_catalog.round(v_rating_exact)::smallint;

  v_verdict := rate.review_text_stored(p_verdict);
  v_verdict_len := rate.review_text_length(v_verdict);
  IF v_verdict_len < 20 OR v_verdict_len > 300 THEN
    RAISE EXCEPTION 'Phần kết luận cần từ 20 đến 300 ký tự' USING ERRCODE = '22023', DETAIL = 'verdict';
  END IF;
  IF NOT rate.review_point_has_content(v_verdict) THEN
    RAISE EXCEPTION 'Phần kết luận chưa có nội dung' USING ERRCODE = '22023', DETAIL = 'verdict';
  END IF;

  v_pros := rate.review_point_list(p_pros, 'pro', 1, 5, 'pros');
  v_cons := rate.review_point_list(p_cons, 'con', 1, 5, 'cons');
  FOR v_i IN 1 .. pg_catalog.array_length(v_cons, 1) LOOP
    IF rate.review_point_compare(v_cons[v_i]) IN (SELECT rate.review_point_compare(x) FROM unnest(v_pros) x) THEN
      RAISE EXCEPTION 'Một dòng không thể vừa là ưu điểm vừa là nhược điểm'
        USING ERRCODE = '22023', DETAIL = 'cons.' || (v_i - 1);
    END IF;
  END LOOP;

  IF p_criterion_points IS NOT NULL AND jsonb_typeof(p_criterion_points) NOT IN ('object', 'null') THEN
    RAISE EXCEPTION 'Ưu nhược theo tiêu chí không hợp lệ' USING ERRCODE = '22023', DETAIL = 'criterion_points';
  END IF;
  IF p_criterion_points IS NOT NULL AND jsonb_typeof(p_criterion_points) = 'object' THEN
    FOR v_key, v_points IN SELECT * FROM jsonb_each(p_criterion_points) LOOP
      IF NOT EXISTS (SELECT 1 FROM rate.rating_criteria
                     WHERE criteria_version = v_version AND category_slug = v_category AND key = v_key) THEN
        RAISE EXCEPTION 'Tiêu chí không thuộc danh mục này'
          USING ERRCODE = '22023', DETAIL = 'criterion_points.' || pg_catalog.left(v_key, 40);
      END IF;
      IF jsonb_typeof(v_points) <> 'object' THEN
        RAISE EXCEPTION 'Ưu nhược theo tiêu chí không hợp lệ'
          USING ERRCODE = '22023', DETAIL = 'criterion_points.' || v_key;
      END IF;
      v_cr_pros := rate.review_point_list(v_points -> 'pros', 'pro', 0, 3, 'criterion_points.' || v_key || '.pros');
      v_cr_cons := rate.review_point_list(v_points -> 'cons', 'con', 0, 3, 'criterion_points.' || v_key || '.cons');
      FOR v_i IN 1 .. COALESCE(pg_catalog.array_length(v_cr_cons, 1), 0) LOOP
        IF rate.review_point_compare(v_cr_cons[v_i]) IN (SELECT rate.review_point_compare(x) FROM unnest(v_cr_pros) x) THEN
          RAISE EXCEPTION 'Một dòng không thể vừa là ưu điểm vừa là nhược điểm'
            USING ERRCODE = '22023', DETAIL = 'criterion_points.' || v_key || '.cons.' || (v_i - 1);
        END IF;
      END LOOP;
      v_criterion_lines := v_criterion_lines || jsonb_build_object('key', v_key, 'pros', to_jsonb(v_cr_pros), 'cons', to_jsonb(v_cr_cons));
    END LOOP;
  END IF;

  v_comment := rate.review_text_stored(p_comment);
  v_comment_len := pg_catalog.char_length(v_comment);
  IF v_comment_len > 3000 THEN
    RAISE EXCEPTION 'Nội dung đánh giá tối đa 3000 ký tự' USING ERRCODE = '22023', DETAIL = 'comment';
  END IF;
  IF v_comment_len = 0 THEN
    v_comment := v_verdict;
  END IF;

  v_clean_author := pg_catalog.left(pg_catalog.btrim(COALESCE(p_author_name, '')), 80);
  IF pg_catalog.char_length(v_clean_author) < 2 THEN
    v_clean_author := 'Người dùng Rate.vn';
  END IF;
  v_clean_variation := NULLIF(pg_catalog.left(pg_catalog.btrim(COALESCE(p_variation, '')), 120), '');
  v_clean_type := CASE WHEN p_reviewer_type = 'expert' AND v_is_service THEN 'expert' ELSE 'user' END;

  SELECT p.id INTO v_product_id
  FROM rate.products p
  WHERE p.origin = 'crawl'
    AND (
      p.cluster_id = p_master_product_id
      OR (v_item_id IS NOT NULL AND p.item_id = v_item_id)
    )
  ORDER BY (p.cluster_id = p_master_product_id) DESC NULLS LAST,
           p.price_current ASC NULLS LAST,
           p.created_at ASC
  LIMIT 1;

  -- Allow item-direct community reviews (product_id = NULL, item_id = v_item_id) when
  -- no crawled listing exists for a valid Item (places, organizations, real estate).
  IF v_product_id IS NULL AND v_item_id IS NULL THEN
    RAISE EXCEPTION 'Không tìm thấy listing liên kết cho sản phẩm chuẩn hóa này' USING ERRCODE = 'P0002';
  END IF;

  IF v_uid IS NOT NULL THEN
    PERFORM pg_catalog.pg_advisory_xact_lock(
      pg_catalog.hashtextextended('rate.submit_community_review:' || v_uid::text, 0)
    );
    IF EXISTS (
      SELECT 1
      FROM rate.review_authors a
      JOIN rate.reviews r ON r.id = a.review_id
      LEFT JOIN rate.products p ON p.id = r.product_id
      WHERE a.author_user_id = v_uid
        AND (
          p.cluster_id = p_master_product_id
          OR (v_item_id IS NOT NULL AND (p.item_id = v_item_id OR r.item_id = v_item_id))
        )
    ) THEN
      RAISE EXCEPTION 'Bạn đã gửi đánh giá cho sản phẩm này' USING ERRCODE = '23505';
    END IF;
    SELECT
      (SELECT pg_catalog.count(*)
       FROM rate.review_authors
       WHERE author_user_id = v_uid
         AND created_at > pg_catalog.now() - interval '24 hours')
      +
      (SELECT pg_catalog.count(*)
       FROM rate.review_deleted_submissions
       WHERE author_user_id = v_uid
         AND submitted_at > pg_catalog.now() - interval '24 hours')
    INTO v_recent;
    IF v_recent >= 5 THEN
      RAISE EXCEPTION 'Bạn đã gửi quá 5 đánh giá trong 24 giờ, vui lòng thử lại sau' USING ERRCODE = '54000';
    END IF;
  END IF;

  v_all_text := pg_catalog.concat_ws(E'\n', v_comment, v_verdict,
    pg_catalog.array_to_string(v_pros, E'\n'), pg_catalog.array_to_string(v_cons, E'\n'),
    (SELECT pg_catalog.string_agg(line, E'\n') FROM jsonb_array_elements(v_criterion_lines) e,
       LATERAL (SELECT jsonb_array_elements_text(e -> 'pros') UNION ALL SELECT jsonb_array_elements_text(e -> 'cons')) AS t(line)));
  IF v_all_text ~* '(nhận xu|kiếm xu|lấy xu|comment lấy xu|hình ảnh chỉ mang tính chất|video chỉ mang tính chất)' THEN
    v_flag_verdict := 'suspicious';
    v_flag_category := 'low_value_coin_spam';
    v_reason := 'Phát hiện cụm từ bình luận cày xu mẫu, loại khỏi điểm trung bình.';
  ELSIF v_all_text ~* '(inbox zalo|liên hệ zalo|nhắn zalo|http://|https://|shopee\.ee|s\.shopee)' THEN
    v_flag_verdict := 'suspicious';
    v_flag_category := 'seeding_fake';
    v_reason := 'Phát hiện đường dẫn quảng cáo hoặc điều hướng ngoài luồng, loại khỏi điểm trung bình.';
  ELSIF v_all_text ~* '(cắt lỗ|giỏ hàng cđt|inbox lấy bảng giá|hỗ trợ vay 0%)' THEN
    v_flag_verdict := 'suspicious';
    v_flag_category := 'seeding_fake';
    v_reason := 'Phát hiện nội dung môi giới rao bán bất động sản, loại khỏi điểm trung bình.';
  ELSIF v_rating_star <= 2 AND v_all_text ~* '(shop lừa đảo sang shop|mua bên shop khác tốt hơn|đừng mua shop này qua shop)' THEN
    v_flag_verdict := 'suspicious';
    v_flag_category := 'competitor_sabotage';
    v_reason := 'Nghi vấn điều hướng sang đối thủ, loại khỏi điểm trung bình.';
  END IF;

  INSERT INTO rate.reviews (
    product_id, item_id, platform_review_id, author_name, rating_star, rating_exact, comment, verdict,
    variation, is_verified_buyer, reviewer_type, criteria_ratings, criteria_version,
    upvotes, downvotes, report_count, helpfulness_weight
  )
  VALUES (
    v_product_id,
    CASE WHEN v_product_id IS NULL THEN v_item_id ELSE NULL END,
    'rate_comm_' || pg_catalog.replace(pg_catalog.gen_random_uuid()::text, '-', ''),
    v_clean_author, v_rating_star, v_rating_exact, v_comment, v_verdict, v_clean_variation, NULL,
    v_clean_type, v_clean_criteria, v_version, 0, 0, 0, 0.00
  )
  RETURNING id, created_at INTO v_review_id, v_created_at;

  INSERT INTO rate.review_points (review_id, criterion_key, kind, body, position, method)
  SELECT v_review_id, NULL, 'pro', line, ord - 1, 'writer' FROM unnest(v_pros) WITH ORDINALITY AS t(line, ord)
  UNION ALL
  SELECT v_review_id, NULL, 'con', line, ord - 1, 'writer' FROM unnest(v_cons) WITH ORDINALITY AS t(line, ord)
  UNION ALL
  SELECT v_review_id, e ->> 'key', 'pro', line, ord - 1, 'writer'
  FROM jsonb_array_elements(v_criterion_lines) e,
       jsonb_array_elements_text(e -> 'pros') WITH ORDINALITY AS t(line, ord)
  UNION ALL
  SELECT v_review_id, e ->> 'key', 'con', line, ord - 1, 'writer'
  FROM jsonb_array_elements(v_criterion_lines) e,
       jsonb_array_elements_text(e -> 'cons') WITH ORDINALITY AS t(line, ord);
  GET DIAGNOSTICS v_line_count = ROW_COUNT;

  IF v_uid IS NOT NULL THEN
    INSERT INTO rate.review_authors (review_id, author_user_id) VALUES (v_review_id, v_uid);
  END IF;

  INSERT INTO rate.review_flags (
    review_id, verdict, fake_probability, flag_category, include_in_rating, reason, signals,
    detector, detector_version, input_hash
  )
  VALUES (
    v_review_id, v_flag_verdict, NULL, v_flag_category, false, v_reason, '{}'::jsonb,
    'rate-community-guard', 'v3',
    rate.review_input_hash(v_clean_author, v_rating_star, v_comment)
  );

  RETURN jsonb_build_object(
    'id', v_review_id,
    'product_id', v_product_id,
    'item_id', v_item_id,
    'author_name', v_clean_author,
    'rating_star', v_rating_star,
    'rating_exact', v_rating_exact,
    'criteria_ratings', v_clean_criteria,
    'criteria_version', v_version,
    'verdict', v_verdict,
    'comment', v_comment,
    'variation', v_clean_variation,
    'reviewer_type', v_clean_type,
    'points', v_line_count,
    'flag_verdict', v_flag_verdict,
    'flag_category', v_flag_category,
    'include_in_rating', false,
    'reason', v_reason,
    'created_at', v_created_at
  );
END;
$$;

CREATE OR REPLACE FUNCTION rate.edit_community_review(
  p_review_id uuid,
  p_criteria_ratings jsonb DEFAULT NULL,
  p_verdict text DEFAULT NULL,
  p_pros jsonb DEFAULT NULL,
  p_cons jsonb DEFAULT NULL,
  p_comment text DEFAULT NULL,
  p_variation text DEFAULT NULL,
  p_rating_star integer DEFAULT NULL,
  p_criterion_points jsonb DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_uid uuid := auth.uid();
  v_claims jsonb := COALESCE(NULLIF(pg_catalog.current_setting('request.jwt.claims', true), '')::jsonb, '{}'::jsonb);
  v_probe record;
  v_review record;
  v_master_id uuid;
  v_item_id uuid;
  v_master_item_id uuid;
  v_category text;
  v_version integer;
  v_criterion record;
  v_value jsonb;
  v_star numeric;
  v_clean_criteria jsonb := '{}'::jsonb;
  v_weighted numeric := 0;
  v_weights integer := 0;
  v_skipped integer := 0;
  v_rating_exact numeric(2, 1);
  v_rating_star smallint;
  v_verdict text;
  v_verdict_len integer;
  v_pros text[];
  v_cons text[];
  v_key text;
  v_points jsonb;
  v_cr_pros text[];
  v_cr_cons text[];
  v_criterion_lines jsonb := '[]'::jsonb;
  v_comment text;
  v_comment_len integer;
  v_criterion_points_text text;
  v_all_text text;
  v_clean_variation text;
  v_line_count integer := 0;
  v_i integer;
  v_flag_verdict text := 'unanalyzed';
  v_flag_category text := NULL;
  v_reason text := 'Đánh giá cộng đồng đang chờ phân tích, chưa được tính vào điểm trung bình.';
  v_edited_at timestamptz;
BEGIN
  IF v_uid IS NULL OR COALESCE(v_claims ->> 'is_anonymous', 'false') = 'true' THEN
    RAISE EXCEPTION 'Bạn cần đăng nhập bằng tài khoản thật để chỉnh sửa đánh giá'
      USING ERRCODE = '42501';
  END IF;

  IF p_review_id IS NULL THEN
    RAISE EXCEPTION 'review_id is required'
      USING ERRCODE = '22023', DETAIL = 'review_id';
  END IF;

  IF p_criteria_ratings IS NOT NULL
     AND jsonb_typeof(p_criteria_ratings) = 'object'
     AND (SELECT pg_catalog.count(*) FROM jsonb_object_keys(p_criteria_ratings)) > 32 THEN
    RAISE EXCEPTION 'Tiêu chí đánh giá không hợp lệ'
      USING ERRCODE = '22023', DETAIL = 'criteria';
  END IF;

  PERFORM pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended('rate.submit_community_review:' || v_uid::text, 0)
  );

  SELECT r.id, r.origin, r.product_id, p.cluster_id, COALESCE(p.item_id, r.item_id) AS item_id
  INTO v_probe
  FROM rate.reviews r
  LEFT JOIN rate.products p ON p.id = r.product_id
  WHERE r.id = p_review_id
    AND r.origin IN ('crawl', 'community');

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Không tìm thấy đánh giá'
      USING ERRCODE = 'P0002', DETAIL = 'review_id';
  END IF;

  IF v_probe.origin IS DISTINCT FROM 'community'
     OR NOT EXISTS (
       SELECT 1
       FROM rate.review_authors a
       WHERE a.review_id = p_review_id
         AND a.author_user_id = v_uid
     ) THEN
    RAISE EXCEPTION 'Bạn không có quyền chỉnh sửa đánh giá này'
      USING ERRCODE = '42501';
  END IF;

  -- PG17 lock safety: lock rate.reviews FIRST without outer-joining rate.products,
  -- then conditionally FOR SHARE rate.products only when product_id IS NOT NULL.
  SELECT r.id, r.product_id, r.item_id AS review_item_id, r.author_name, r.origin, r.reviewer_type,
         r.criteria_version AS existing_criteria_version, r.created_at,
         r.comment AS existing_comment, r.verdict AS existing_verdict, r.variation AS existing_variation
  INTO v_review
  FROM rate.reviews r
  WHERE r.id = p_review_id
    AND r.origin IN ('crawl', 'community')
  FOR NO KEY UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Không tìm thấy đánh giá'
      USING ERRCODE = 'P0002', DETAIL = 'review_id';
  END IF;

  IF v_review.origin IS DISTINCT FROM 'community'
     OR NOT EXISTS (
       SELECT 1
       FROM rate.review_authors a
       WHERE a.review_id = p_review_id
         AND a.author_user_id = v_uid
     ) THEN
    RAISE EXCEPTION 'Bạn không có quyền chỉnh sửa đánh giá này'
      USING ERRCODE = '42501';
  END IF;

  v_master_id := NULL;
  v_item_id := v_review.review_item_id;
  IF v_review.product_id IS NOT NULL THEN
    SELECT p.cluster_id, p.item_id
    INTO v_master_id, v_item_id
    FROM rate.products p
    WHERE p.id = v_review.product_id
    FOR SHARE;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'Không tìm thấy đánh giá'
        USING ERRCODE = 'P0002', DETAIL = 'review_id';
    END IF;
  END IF;

  v_category := NULL;

  -- Canonical lock order: master_products FOR UPDATE -> items FOR UPDATE before reading
  -- category_id so concurrent recategorization or item-direct reviews validate cleanly.
  IF v_master_id IS NOT NULL THEN
    SELECT m.item_id, (SELECT c.slug FROM rate.categories c WHERE c.id = m.category_id)
    INTO v_master_item_id, v_category
    FROM rate.master_products m
    WHERE m.id = v_master_id
    FOR UPDATE;
    v_item_id := COALESCE(v_item_id, v_master_item_id);
  END IF;

  IF v_item_id IS NOT NULL THEN
    SELECT COALESCE(v_category, (SELECT c.slug FROM rate.categories c WHERE c.id = i.category_id))
    INTO v_category
    FROM rate.items i
    WHERE i.id = v_item_id
    FOR UPDATE;
  END IF;

  IF v_category IS NOT NULL THEN
    SELECT pg_catalog.max(criteria_version) INTO v_version
    FROM rate.rating_criteria
    WHERE category_slug = v_category;
  END IF;

  IF v_review.existing_criteria_version IS NOT NULL AND v_version IS NULL THEN
    RAISE EXCEPTION 'Danh mục này chưa có tiêu chí chấm điểm'
      USING ERRCODE = '22023', DETAIL = 'criteria';
  END IF;

  IF v_version IS NOT NULL THEN
    IF p_criteria_ratings IS NULL OR jsonb_typeof(p_criteria_ratings) <> 'object' THEN
      RAISE EXCEPTION 'Hãy chấm điểm các tiêu chí'
        USING ERRCODE = '22023', DETAIL = 'criteria';
    END IF;

    FOR v_key IN SELECT jsonb_object_keys(p_criteria_ratings) LOOP
      IF NOT EXISTS (
        SELECT 1
        FROM rate.rating_criteria
        WHERE criteria_version = v_version
          AND category_slug = v_category
          AND key = v_key
      ) THEN
        RAISE EXCEPTION 'Tiêu chí không thuộc danh mục này'
          USING ERRCODE = '22023', DETAIL = 'criteria.' || pg_catalog.left(v_key, 40);
      END IF;
    END LOOP;

    FOR v_criterion IN
      SELECT key, weight, required
      FROM rate.rating_criteria
      WHERE criteria_version = v_version
        AND category_slug = v_category
      ORDER BY position
    LOOP
      v_value := p_criteria_ratings -> v_criterion.key;
      IF v_value IS NULL OR jsonb_typeof(v_value) = 'null' THEN
        IF v_criterion.required THEN
          RAISE EXCEPTION 'Tiêu chí này là bắt buộc'
            USING ERRCODE = '22023', DETAIL = 'criteria.' || v_criterion.key;
        END IF;
        v_skipped := v_skipped + 1;
        CONTINUE;
      END IF;

      IF jsonb_typeof(v_value) <> 'number' THEN
        RAISE EXCEPTION 'Số sao phải từ 1 đến 5, bước 0,5'
          USING ERRCODE = '22023', DETAIL = 'criteria.' || v_criterion.key;
      END IF;

      v_star := (v_value #>> '{}')::numeric;
      IF v_star < 1 OR v_star > 5 OR v_star * 2 <> pg_catalog.trunc(v_star * 2) THEN
        RAISE EXCEPTION 'Số sao phải từ 1 đến 5, bước 0,5'
          USING ERRCODE = '22023', DETAIL = 'criteria.' || v_criterion.key;
      END IF;

      v_star := pg_catalog.round(v_star, 1);
      v_clean_criteria := v_clean_criteria || jsonb_build_object(v_criterion.key, v_star);
      v_weighted := v_weighted + v_star * v_criterion.weight;
      v_weights := v_weights + v_criterion.weight;
    END LOOP;

    IF v_skipped > 2 THEN
      RAISE EXCEPTION 'Chỉ được bỏ qua tối đa 2 tiêu chí'
        USING ERRCODE = '22023', DETAIL = 'criteria';
    END IF;
    IF v_weights <= 0 THEN
      RAISE EXCEPTION 'Hãy chấm điểm các tiêu chí'
        USING ERRCODE = '22023', DETAIL = 'criteria';
    END IF;

    v_rating_exact := pg_catalog.round(v_weighted / v_weights, 1);
    v_rating_star := pg_catalog.round(v_rating_exact)::smallint;

    v_verdict := rate.review_text_stored(p_verdict);
    v_verdict_len := rate.review_text_length(v_verdict);
    IF v_verdict_len < 20 OR v_verdict_len > 300 THEN
      RAISE EXCEPTION 'Phần kết luận cần từ 20 đến 300 ký tự'
        USING ERRCODE = '22023', DETAIL = 'verdict';
    END IF;
    IF NOT rate.review_point_has_content(v_verdict) THEN
      RAISE EXCEPTION 'Phần kết luận chưa có nội dung'
        USING ERRCODE = '22023', DETAIL = 'verdict';
    END IF;

    v_pros := rate.review_point_list(p_pros, 'pro', 1, 5, 'pros');
    v_cons := rate.review_point_list(p_cons, 'con', 1, 5, 'cons');
    FOR v_i IN 1 .. pg_catalog.array_length(v_cons, 1) LOOP
      IF rate.review_point_compare(v_cons[v_i]) IN (
        SELECT rate.review_point_compare(x) FROM unnest(v_pros) x
      ) THEN
        RAISE EXCEPTION 'Một dòng không thể vừa là ưu điểm vừa là nhược điểm'
          USING ERRCODE = '22023', DETAIL = 'cons.' || (v_i - 1);
      END IF;
    END LOOP;

    IF p_criterion_points IS NOT NULL AND jsonb_typeof(p_criterion_points) NOT IN ('object', 'null') THEN
      RAISE EXCEPTION 'Ưu nhược theo tiêu chí không hợp lệ'
        USING ERRCODE = '22023', DETAIL = 'criterion_points';
    END IF;

    IF p_criterion_points IS NOT NULL AND jsonb_typeof(p_criterion_points) = 'object' THEN
      FOR v_key, v_points IN SELECT * FROM jsonb_each(p_criterion_points) LOOP
        IF NOT EXISTS (
          SELECT 1
          FROM rate.rating_criteria
          WHERE criteria_version = v_version
            AND category_slug = v_category
            AND key = v_key
        ) THEN
          RAISE EXCEPTION 'Tiêu chí không thuộc danh mục này'
            USING ERRCODE = '22023', DETAIL = 'criterion_points.' || pg_catalog.left(v_key, 40);
        END IF;

        IF jsonb_typeof(v_points) <> 'object' THEN
          RAISE EXCEPTION 'Ưu nhược theo tiêu chí không hợp lệ'
            USING ERRCODE = '22023', DETAIL = 'criterion_points.' || v_key;
        END IF;

        v_cr_pros := rate.review_point_list(
          v_points -> 'pros', 'pro', 0, 3, 'criterion_points.' || v_key || '.pros'
        );
        v_cr_cons := rate.review_point_list(
          v_points -> 'cons', 'con', 0, 3, 'criterion_points.' || v_key || '.cons'
        );

        FOR v_i IN 1 .. COALESCE(pg_catalog.array_length(v_cr_cons, 1), 0) LOOP
          IF rate.review_point_compare(v_cr_cons[v_i]) IN (
            SELECT rate.review_point_compare(x) FROM unnest(v_cr_pros) x
          ) THEN
            RAISE EXCEPTION 'Một dòng không thể vừa là ưu điểm vừa là nhược điểm'
              USING ERRCODE = '22023', DETAIL = 'criterion_points.' || v_key || '.cons.' || (v_i - 1);
          END IF;
        END LOOP;

        v_criterion_lines := v_criterion_lines || jsonb_build_object(
          'key', v_key,
          'pros', to_jsonb(v_cr_pros),
          'cons', to_jsonb(v_cr_cons)
        );
      END LOOP;
    END IF;

    IF p_comment IS NULL THEN
      IF v_review.existing_comment IS NOT NULL
         AND v_review.existing_comment IS DISTINCT FROM COALESCE(v_review.existing_verdict, '') THEN
        v_comment := v_review.existing_comment;
      ELSE
        v_comment := v_verdict;
      END IF;
    ELSE
      v_comment := rate.review_text_stored(p_comment);
      v_comment_len := pg_catalog.char_length(v_comment);
      IF v_comment_len > 3000 THEN
        RAISE EXCEPTION 'Nội dung đánh giá tối đa 3000 ký tự'
          USING ERRCODE = '22023', DETAIL = 'comment';
      END IF;
      IF v_comment_len = 0 THEN
        v_comment := v_verdict;
      END IF;
    END IF;

    IF p_criterion_points IS NULL THEN
      SELECT pg_catalog.string_agg(rp.body, E'\n')
      INTO v_criterion_points_text
      FROM rate.review_points rp
      WHERE rp.review_id = p_review_id
        AND rp.method = 'writer'
        AND rp.criterion_key IS NOT NULL
        AND EXISTS (
          SELECT 1
          FROM rate.rating_criteria rc
          WHERE rc.criteria_version = v_version
            AND rc.category_slug = v_category
            AND rc.key = rp.criterion_key
        );
    ELSE
      SELECT pg_catalog.string_agg(line, E'\n')
      INTO v_criterion_points_text
      FROM jsonb_array_elements(v_criterion_lines) e,
           LATERAL (
             SELECT jsonb_array_elements_text(e -> 'pros')
             UNION ALL
             SELECT jsonb_array_elements_text(e -> 'cons')
           ) AS t(line);
    END IF;

    v_all_text := pg_catalog.concat_ws(
      E'\n',
      v_comment,
      v_verdict,
      pg_catalog.array_to_string(v_pros, E'\n'),
      pg_catalog.array_to_string(v_cons, E'\n'),
      v_criterion_points_text
    );

    IF v_all_text ~* '(nhận xu|kiếm xu|lấy xu|comment lấy xu|hình ảnh chỉ mang tính chất|video chỉ mang tính chất)' THEN
      v_flag_verdict := 'suspicious';
      v_flag_category := 'low_value_coin_spam';
      v_reason := 'Phát hiện cụm từ bình luận cày xu mẫu, loại khỏi điểm trung bình.';
    ELSIF v_all_text ~* '(inbox zalo|liên hệ zalo|nhắn zalo|http://|https://|shopee\.ee|s\.shopee)' THEN
      v_flag_verdict := 'suspicious';
      v_flag_category := 'seeding_fake';
      v_reason := 'Phát hiện đường dẫn quảng cáo hoặc điều hướng ngoài luồng, loại khỏi điểm trung bình.';
    ELSIF v_all_text ~* '(cắt lỗ|giỏ hàng cđt|inbox lấy bảng giá|hỗ trợ vay 0%)' THEN
      v_flag_verdict := 'suspicious';
      v_flag_category := 'seeding_fake';
      v_reason := 'Phát hiện nội dung môi giới rao bán bất động sản, loại khỏi điểm trung bình.';
    ELSIF v_rating_star <= 2 AND v_all_text ~* '(shop lừa đảo sang shop|mua bên shop khác tốt hơn|đừng mua shop này qua shop)' THEN
      v_flag_verdict := 'suspicious';
      v_flag_category := 'competitor_sabotage';
      v_reason := 'Nghi vấn điều hướng sang đối thủ, loại khỏi điểm trung bình.';
    END IF;
  ELSE
    IF p_verdict IS NOT NULL
       OR (p_pros IS NOT NULL AND jsonb_typeof(p_pros) <> 'null')
       OR (p_cons IS NOT NULL AND jsonb_typeof(p_cons) <> 'null')
       OR (p_criterion_points IS NOT NULL AND jsonb_typeof(p_criterion_points) <> 'null') THEN
      RAISE EXCEPTION 'Danh mục này chưa có tiêu chí chấm điểm'
        USING ERRCODE = '22023', DETAIL = 'criteria';
    END IF;

    IF p_rating_star IS NULL OR p_rating_star < 1 OR p_rating_star > 5 THEN
      RAISE EXCEPTION 'Số sao đánh giá phải từ 1 đến 5'
        USING ERRCODE = '22023', DETAIL = 'rating_star';
    END IF;
    v_rating_star := p_rating_star::smallint;
    v_rating_exact := NULL;
    v_verdict := NULL;

    IF p_comment IS NULL THEN
      v_comment := rate.review_text_stored(v_review.existing_comment);
    ELSE
      v_comment := rate.review_text_stored(p_comment);
    END IF;
    v_comment_len := pg_catalog.char_length(v_comment);
    IF v_comment_len < 15 OR v_comment_len > 3000 THEN
      RAISE EXCEPTION 'Nội dung đánh giá phải từ 15 đến 3000 ký tự'
        USING ERRCODE = '22023', DETAIL = 'comment';
    END IF;

    IF p_criteria_ratings IS NOT NULL AND jsonb_typeof(p_criteria_ratings) <> 'null' THEN
      IF jsonb_typeof(p_criteria_ratings) <> 'object' THEN
        RAISE EXCEPTION 'Tiêu chí đánh giá không hợp lệ'
          USING ERRCODE = '22023', DETAIL = 'criteria';
      END IF;
      IF (SELECT pg_catalog.count(*) FROM jsonb_object_keys(p_criteria_ratings)) > 32 THEN
        RAISE EXCEPTION 'Tiêu chí đánh giá không hợp lệ'
          USING ERRCODE = '22023', DETAIL = 'criteria';
      END IF;
      FOR v_key, v_value IN SELECT * FROM jsonb_each(p_criteria_ratings) LOOP
        IF v_key !~ '^[a-z_]{2,32}$' THEN
          RAISE EXCEPTION 'Tiêu chí không hợp lệ'
            USING ERRCODE = '22023', DETAIL = 'criteria.' || pg_catalog.left(v_key, 40);
        END IF;
        IF jsonb_typeof(v_value) <> 'number' THEN
          RAISE EXCEPTION 'Số sao phải từ 1 đến 5, bước 0,5'
            USING ERRCODE = '22023', DETAIL = 'criteria.' || v_key;
        END IF;
        v_star := (v_value #>> '{}')::numeric;
        IF v_star < 1 OR v_star > 5 OR v_star * 2 <> pg_catalog.trunc(v_star * 2) THEN
          RAISE EXCEPTION 'Số sao phải từ 1 đến 5, bước 0,5'
            USING ERRCODE = '22023', DETAIL = 'criteria.' || v_key;
        END IF;
      END LOOP;
      SELECT COALESCE(
        pg_catalog.jsonb_object_agg(
          e.key,
          to_jsonb(pg_catalog.round((e.value #>> '{}')::numeric, 1))
        ),
        '{}'::jsonb
      )
      INTO v_clean_criteria
      FROM jsonb_each(p_criteria_ratings) e;
    END IF;

    IF v_comment ~* '(nhận xu|kiếm xu|lấy xu|comment lấy xu|hình ảnh chỉ mang tính chất|video chỉ mang tính chất)' THEN
      v_flag_verdict := 'suspicious';
      v_flag_category := 'low_value_coin_spam';
      v_reason := 'Phát hiện cụm từ bình luận cày xu mẫu, loại khỏi điểm trung bình.';
    ELSIF v_comment ~* '(inbox zalo|liên hệ zalo|nhắn zalo|http://|https://|shopee\.ee|s\.shopee)' THEN
      v_flag_verdict := 'suspicious';
      v_flag_category := 'seeding_fake';
      v_reason := 'Phát hiện đường dẫn quảng cáo hoặc điều hướng ngoài luồng, loại khỏi điểm trung bình.';
    ELSIF v_comment ~* '(cắt lỗ|giỏ hàng cđt|inbox lấy bảng giá|hỗ trợ vay 0%)' THEN
      v_flag_verdict := 'suspicious';
      v_flag_category := 'seeding_fake';
      v_reason := 'Phát hiện nội dung môi giới rao bán bất động sản, loại khỏi điểm trung bình.';
    ELSIF v_rating_star <= 2 AND v_comment ~* '(shop lừa đảo sang shop|mua bên shop khác tốt hơn|đừng mua shop này qua shop)' THEN
      v_flag_verdict := 'suspicious';
      v_flag_category := 'competitor_sabotage';
      v_reason := 'Nghi vấn điều hướng sang đối thủ, loại khỏi điểm trung bình.';
    ELSIF v_comment_len < 30 THEN
      v_flag_verdict := 'suspicious';
      v_flag_category := 'low_value_coin_spam';
      v_reason := 'Nội dung quá ngắn để kiểm chứng trải nghiệm, loại khỏi điểm trung bình.';
    END IF;
  END IF;

  IF p_variation IS NULL THEN
    v_clean_variation := v_review.existing_variation;
  ELSE
    v_clean_variation := NULLIF(pg_catalog.left(pg_catalog.btrim(p_variation), 120), '');
  END IF;

  IF p_criterion_points IS NULL AND v_version IS NOT NULL THEN
    DELETE FROM rate.review_points rp
    WHERE rp.review_id = p_review_id
      AND rp.method = 'writer'
      AND (
        rp.criterion_key IS NULL
        OR NOT EXISTS (
          SELECT 1
          FROM rate.rating_criteria rc
          WHERE rc.criteria_version = v_version
            AND rc.category_slug = v_category
            AND rc.key = rp.criterion_key
        )
      );
  ELSE
    DELETE FROM rate.review_points
    WHERE review_id = p_review_id
      AND method = 'writer';
  END IF;

  DELETE FROM rate.review_values
  WHERE review_id = p_review_id;

  UPDATE rate.reviews
  SET rating_star = v_rating_star,
      rating_exact = v_rating_exact,
      comment = v_comment,
      verdict = v_verdict,
      variation = v_clean_variation,
      criteria_ratings = v_clean_criteria,
      criteria_version = v_version,
      edited_at = pg_catalog.now(),
      helpfulness_weight = 0.00,
      value_score = NULL,
      value_breakdown = NULL,
      value_tier = NULL
  WHERE id = p_review_id
  RETURNING edited_at INTO v_edited_at;

  IF v_version IS NOT NULL THEN
    INSERT INTO rate.review_points (review_id, criterion_key, kind, body, position, method)
    SELECT p_review_id, NULL, 'pro', line, ord - 1, 'writer'
    FROM unnest(v_pros) WITH ORDINALITY AS t(line, ord)
    UNION ALL
    SELECT p_review_id, NULL, 'con', line, ord - 1, 'writer'
    FROM unnest(v_cons) WITH ORDINALITY AS t(line, ord)
    UNION ALL
    SELECT p_review_id, e ->> 'key', 'pro', line, ord - 1, 'writer'
    FROM jsonb_array_elements(v_criterion_lines) e,
         jsonb_array_elements_text(e -> 'pros') WITH ORDINALITY AS t(line, ord)
    UNION ALL
    SELECT p_review_id, e ->> 'key', 'con', line, ord - 1, 'writer'
    FROM jsonb_array_elements(v_criterion_lines) e,
         jsonb_array_elements_text(e -> 'cons') WITH ORDINALITY AS t(line, ord);

    SELECT pg_catalog.count(*)::integer
    INTO v_line_count
    FROM rate.review_points
    WHERE review_id = p_review_id
      AND method = 'writer';
  END IF;

  INSERT INTO rate.review_flags (
    review_id, verdict, fake_probability, flag_category, include_in_rating, reason, signals,
    detector, detector_version, generation, input_hash, analyzed_at
  )
  VALUES (
    p_review_id, v_flag_verdict, NULL, v_flag_category, false, v_reason, '{}'::jsonb,
    'rate-community-guard', 'v3', 1,
    rate.review_input_hash(v_review.author_name, v_rating_star, v_comment),
    pg_catalog.now()
  )
  ON CONFLICT (review_id) DO UPDATE
    SET verdict = EXCLUDED.verdict,
        fake_probability = NULL,
        flag_category = EXCLUDED.flag_category,
        include_in_rating = false,
        reason = EXCLUDED.reason,
        signals = '{}'::jsonb,
        detector = EXCLUDED.detector,
        detector_version = EXCLUDED.detector_version,
        generation = rate.review_flags.generation + 1,
        input_hash = EXCLUDED.input_hash,
        analyzed_at = EXCLUDED.analyzed_at;

  IF v_master_id IS NOT NULL THEN
    PERFORM rate.refresh_master_product_rating(v_master_id);
  ELSIF v_item_id IS NOT NULL THEN
    PERFORM rate.refresh_item_rating(v_item_id);
  END IF;

  RETURN jsonb_build_object(
    'id', p_review_id,
    'product_id', v_review.product_id,
    'master_product_id', v_master_id,
    'item_id', v_item_id,
    'author_name', v_review.author_name,
    'rating_star', v_rating_star,
    'rating_exact', v_rating_exact,
    'criteria_ratings', v_clean_criteria,
    'criteria_version', v_version,
    'verdict', v_verdict,
    'comment', v_comment,
    'variation', v_clean_variation,
    'reviewer_type', v_review.reviewer_type,
    'points', v_line_count,
    'flag_verdict', v_flag_verdict,
    'flag_category', v_flag_category,
    'include_in_rating', false,
    'reason', v_reason,
    'created_at', v_review.created_at,
    'edited_at', v_edited_at
  );
END;
$$;

CREATE OR REPLACE FUNCTION rate.delete_community_review(p_review_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_uid uuid := auth.uid();
  v_claims jsonb := COALESCE(NULLIF(pg_catalog.current_setting('request.jwt.claims', true), '')::jsonb, '{}'::jsonb);
  v_probe record;
  v_review record;
  v_master_id uuid;
  v_item_id uuid;
  v_submitted_at timestamptz;
BEGIN
  IF v_uid IS NULL OR COALESCE(v_claims ->> 'is_anonymous', 'false') = 'true' THEN
    RAISE EXCEPTION 'Bạn cần đăng nhập bằng tài khoản thật để xóa đánh giá'
      USING ERRCODE = '42501';
  END IF;

  IF p_review_id IS NULL THEN
    RAISE EXCEPTION 'review_id is required'
      USING ERRCODE = '22023', DETAIL = 'review_id';
  END IF;

  PERFORM pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended('rate.submit_community_review:' || v_uid::text, 0)
  );

  SELECT r.id, r.origin, r.product_id, p.cluster_id, COALESCE(p.item_id, r.item_id) AS item_id
  INTO v_probe
  FROM rate.reviews r
  LEFT JOIN rate.products p ON p.id = r.product_id
  WHERE r.id = p_review_id
    AND r.origin IN ('crawl', 'community');

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Không tìm thấy đánh giá'
      USING ERRCODE = 'P0002', DETAIL = 'review_id';
  END IF;

  IF v_probe.origin IS DISTINCT FROM 'community'
     OR NOT EXISTS (
       SELECT 1
       FROM rate.review_authors a
       WHERE a.review_id = p_review_id
         AND a.author_user_id = v_uid
     ) THEN
    RAISE EXCEPTION 'Bạn không có quyền xóa đánh giá này'
      USING ERRCODE = '42501';
  END IF;

  PERFORM 1
  FROM rate.review_votes rv
  WHERE rv.review_id = p_review_id
  ORDER BY rv.voter_id
  FOR UPDATE;

  -- PG17 lock safety: lock rate.reviews FIRST without outer-joining rate.products,
  -- then conditionally FOR SHARE rate.products only when product_id IS NOT NULL.
  SELECT r.id, r.origin, r.product_id, r.item_id AS review_item_id
  INTO v_review
  FROM rate.reviews r
  WHERE r.id = p_review_id
    AND r.origin IN ('crawl', 'community')
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Không tìm thấy đánh giá'
      USING ERRCODE = 'P0002', DETAIL = 'review_id';
  END IF;

  v_master_id := NULL;
  v_item_id := v_review.review_item_id;
  IF v_review.product_id IS NOT NULL THEN
    SELECT p.cluster_id, p.item_id
    INTO v_master_id, v_item_id
    FROM rate.products p
    WHERE p.id = v_review.product_id
    FOR SHARE;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'Không tìm thấy đánh giá'
        USING ERRCODE = 'P0002', DETAIL = 'review_id';
    END IF;
  END IF;

  SELECT a.created_at
  INTO v_submitted_at
  FROM rate.review_authors a
  WHERE a.review_id = p_review_id
    AND a.author_user_id = v_uid;

  IF v_review.origin IS DISTINCT FROM 'community' OR NOT FOUND THEN
    RAISE EXCEPTION 'Bạn không có quyền xóa đánh giá này'
      USING ERRCODE = '42501';
  END IF;

  PERFORM rate.purge_deleted_review_submissions(interval '24 hours', 50);

  IF v_submitted_at IS NOT NULL AND v_submitted_at > pg_catalog.now() - interval '24 hours' THEN
    INSERT INTO rate.review_deleted_submissions (review_id, author_user_id, submitted_at)
    VALUES (p_review_id, v_uid, v_submitted_at)
    ON CONFLICT (review_id) DO NOTHING;
  END IF;

  DELETE FROM rate.reviews
  WHERE id = p_review_id;

  IF v_master_id IS NOT NULL THEN
    PERFORM rate.refresh_master_product_rating(v_master_id);
  ELSIF v_item_id IS NOT NULL THEN
    PERFORM rate.refresh_item_rating(v_item_id);
  END IF;

  RETURN jsonb_build_object(
    'ok', true,
    'id', p_review_id,
    'master_product_id', v_master_id,
    'item_id', v_item_id
  );
END;
$$;

CREATE OR REPLACE FUNCTION rate.store_review_values(p_values jsonb)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_row jsonb;
  v_index integer := 0;
  v_b jsonb;
  v_score numeric;
  v_sum numeric;
  v_c numeric;
  v_gaps text[];
  v_tier text;
  v_changed integer;
  v_upserted_ids uuid[] := '{}'::uuid[];
  v_affected_masters uuid[] := '{}'::uuid[];
  v_affected_items uuid[] := '{}'::uuid[];
BEGIN
  IF jsonb_typeof(p_values) IS DISTINCT FROM 'array' THEN
    RAISE EXCEPTION 'p_values must be a JSON array' USING ERRCODE = '22023';
  END IF;
  IF jsonb_array_length(p_values) > 1000 OR pg_catalog.octet_length(p_values::text) > 2097152 THEN
    RAISE EXCEPTION 'at most 1000 rows and 2 MB per call' USING ERRCODE = '22023';
  END IF;
  FOR v_row IN SELECT value FROM jsonb_array_elements(p_values) LOOP
    v_b := v_row -> 'breakdown';
    IF jsonb_typeof(v_row) IS DISTINCT FROM 'object'
       OR jsonb_typeof(v_row -> 'id') IS DISTINCT FROM 'string'
       OR (v_row ->> 'id') !~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'
       OR jsonb_typeof(v_row -> 'score') IS DISTINCT FROM 'number'
       OR jsonb_typeof(v_b) IS DISTINCT FROM 'object'
       OR v_row - ARRAY['id', 'score', 'breakdown', 'edited_at'] <> '{}'::jsonb
       OR (v_row ? 'edited_at' AND jsonb_typeof(v_row -> 'edited_at') NOT IN ('string', 'null'))
       OR v_b - ARRAY['version', 'gated', 'score', 'completeness', 'weightCompleteness',
                      'specificity', 'verified', 'helpful', 'trust', 'tier', 'gaps'] <> '{}'::jsonb
       OR NOT v_b ?& ARRAY['version', 'gated', 'score', 'completeness', 'weightCompleteness',
                          'specificity', 'verified', 'helpful', 'trust', 'tier', 'gaps']
       OR v_b -> 'version' IS DISTINCT FROM '1'::jsonb
       OR jsonb_typeof(v_b -> 'gated') IS DISTINCT FROM 'boolean'
       OR jsonb_typeof(v_b -> 'score') IS DISTINCT FROM 'number'
       OR jsonb_typeof(v_b -> 'completeness') IS DISTINCT FROM 'number'
       OR jsonb_typeof(v_b -> 'weightCompleteness') IS DISTINCT FROM 'number'
       OR jsonb_typeof(v_b -> 'specificity') IS DISTINCT FROM 'number'
       OR jsonb_typeof(v_b -> 'verified') IS DISTINCT FROM 'number'
       OR jsonb_typeof(v_b -> 'helpful') IS DISTINCT FROM 'number'
       OR jsonb_typeof(v_b -> 'trust') IS DISTINCT FROM 'number'
       OR jsonb_typeof(v_b -> 'tier') NOT IN ('string', 'null')
       OR jsonb_typeof(v_b -> 'gaps') IS DISTINCT FROM 'array'
       OR EXISTS (SELECT 1 FROM jsonb_array_elements(v_b -> 'gaps') g
                  WHERE jsonb_typeof(g) IS DISTINCT FROM 'string') THEN
      RAISE EXCEPTION 'row % is not a review value', v_index USING ERRCODE = '22023';
    END IF;
    IF v_row ? 'edited_at' THEN
      IF jsonb_typeof(v_row -> 'edited_at') NOT IN ('string', 'null') THEN
        RAISE EXCEPTION 'row % is not a review value', v_index USING ERRCODE = '22023';
      END IF;
      IF jsonb_typeof(v_row -> 'edited_at') = 'string' THEN
        BEGIN
          PERFORM (v_row ->> 'edited_at')::timestamptz;
        EXCEPTION WHEN others THEN
          RAISE EXCEPTION 'row % is not a review value', v_index USING ERRCODE = '22023';
        END;
      END IF;
    END IF;
    v_score := (v_row ->> 'score')::numeric;
    v_c := (v_b ->> 'completeness')::numeric;
    v_sum := v_c + (v_b ->> 'specificity')::numeric
           + (v_b ->> 'verified')::numeric + (v_b ->> 'helpful')::numeric
           + (v_b ->> 'trust')::numeric;
    v_gaps := ARRAY(SELECT jsonb_array_elements_text(v_b -> 'gaps'));
    v_tier := v_b ->> 'tier';
    IF v_c NOT IN (0, 5, 10, 15, 20, 25, 30, 35)
       OR v_c - (v_b ->> 'weightCompleteness')::numeric NOT IN (0, 5)
       OR (v_c - (v_b ->> 'weightCompleteness')::numeric = 5)
          IS DISTINCT FROM ('pros_cons' = ANY (v_gaps) AND NOT 'photo' = ANY (v_gaps) AND v_c > 0)
       OR (v_b ->> 'specificity')::numeric NOT IN (0, 5, 12, 17, 20)
       OR (v_b ->> 'verified')::numeric NOT IN (0, 15)
       OR (v_b ->> 'helpful')::numeric NOT BETWEEN 0 AND 20
       OR (v_b ->> 'trust')::numeric NOT BETWEEN 0 AND 10
       OR v_score NOT BETWEEN 0 AND 100
       OR (v_b ->> 'score')::numeric <> v_score
       OR pg_catalog.abs(v_sum - v_score) > 0.01
       OR pg_catalog.cardinality(v_gaps) <> (SELECT pg_catalog.count(DISTINCT g) FROM unnest(v_gaps) g)
       OR NOT v_gaps <@ ARRAY['detail', 'criteria', 'verdict', 'pros_cons', 'criterion_points',
                               'photo', 'verified']
       OR (CASE WHEN (v_b ->> 'gated')::boolean
               THEN v_sum <> 0 OR v_score <> 0 OR v_tier IS NOT NULL OR pg_catalog.cardinality(v_gaps) <> 0
               ELSE v_tier IS DISTINCT FROM CASE WHEN v_c < 30 THEN 'basic'
                                                 WHEN v_score >= 70 THEN 'excellent'
                                                 ELSE 'complete' END
           END) THEN
      RAISE EXCEPTION 'row % has values out of range', v_index USING ERRCODE = '22023';
    END IF;
    v_index := v_index + 1;
  END LOOP;

  PERFORM 1 FROM rate.reviews r
  WHERE r.id IN (SELECT (e ->> 'id')::uuid FROM jsonb_array_elements(p_values) e)
  ORDER BY r.id
  FOR NO KEY UPDATE;

  WITH upserted AS (
    INSERT INTO rate.review_values AS rv (review_id, value_score, value_breakdown, updated_at)
    SELECT b.review_id, b.value_score, b.value_breakdown, pg_catalog.now()
    FROM (SELECT DISTINCT ON ((e ->> 'id')::uuid)
                 (e ->> 'id')::uuid AS review_id,
                 pg_catalog.round((e ->> 'score')::numeric, 2) AS value_score,
                 e -> 'breakdown' AS value_breakdown,
                 CASE WHEN e ? 'edited_at' AND jsonb_typeof(e -> 'edited_at') = 'string'
                      THEN (e ->> 'edited_at')::timestamptz
                      ELSE NULL::timestamptz END AS expected_edited_at
          FROM jsonb_array_elements(p_values) WITH ORDINALITY AS a(e, n)
          ORDER BY (e ->> 'id')::uuid, n DESC) b
    JOIN rate.reviews r ON r.id = b.review_id
    WHERE r.edited_at IS NOT DISTINCT FROM b.expected_edited_at
    ORDER BY b.review_id
    ON CONFLICT (review_id) DO UPDATE
      SET value_score = EXCLUDED.value_score,
          value_breakdown = EXCLUDED.value_breakdown,
          updated_at = EXCLUDED.updated_at
      WHERE (rv.value_score, rv.value_breakdown)
            IS DISTINCT FROM (EXCLUDED.value_score, EXCLUDED.value_breakdown)
    RETURNING review_id
  )
  SELECT COALESCE(pg_catalog.array_agg(u.review_id), '{}'::uuid[])
  INTO v_upserted_ids
  FROM upserted u;

  v_changed := COALESCE(pg_catalog.cardinality(v_upserted_ids), 0);

  UPDATE rate.reviews r
  SET value_tier = b.value_breakdown ->> 'tier'
  FROM (SELECT DISTINCT ON ((e ->> 'id')::uuid)
               (e ->> 'id')::uuid AS review_id,
               e -> 'breakdown' AS value_breakdown,
               CASE WHEN e ? 'edited_at' AND jsonb_typeof(e -> 'edited_at') = 'string'
                    THEN (e ->> 'edited_at')::timestamptz
                    ELSE NULL::timestamptz END AS expected_edited_at
        FROM jsonb_array_elements(p_values) WITH ORDINALITY AS a(e, n)
        ORDER BY (e ->> 'id')::uuid, n DESC) b
  WHERE r.id = b.review_id
    AND r.edited_at IS NOT DISTINCT FROM b.expected_edited_at
    AND r.value_tier IS DISTINCT FROM (b.value_breakdown ->> 'tier');

  IF v_changed > 0
     AND pg_catalog.to_regprocedure('rate.refresh_rating_extras_of_products(uuid[])') IS NOT NULL THEN
    SELECT COALESCE(pg_catalog.array_agg(DISTINCT COALESCE(p.item_id, m.item_id, r.item_id)), '{}'::uuid[])
    INTO v_affected_items
    FROM rate.reviews r
    LEFT JOIN rate.products p ON p.id = r.product_id
    LEFT JOIN rate.master_products m ON m.id = p.cluster_id
    WHERE r.id = ANY (v_upserted_ids)
      AND COALESCE(p.item_id, m.item_id, r.item_id) IS NOT NULL;

    -- Collect both direct listing masters and sibling variants of affected Items so locking
    -- in deterministic id order covers all masters that could race with refresh_item_rating.
    SELECT COALESCE(pg_catalog.array_agg(DISTINCT mid), '{}'::uuid[])
    INTO v_affected_masters
    FROM (
      SELECT p.cluster_id AS mid
      FROM rate.reviews r
      JOIN rate.products p ON p.id = r.product_id
      WHERE r.id = ANY (v_upserted_ids)
        AND p.cluster_id IS NOT NULL
      UNION
      SELECT mp.id AS mid
      FROM rate.master_products mp
      WHERE mp.item_id = ANY (v_affected_items)
    ) affected;

    IF pg_catalog.cardinality(v_affected_masters) > 0 THEN
      PERFORM 1
      FROM rate.master_products m
      WHERE m.id = ANY (v_affected_masters)
      ORDER BY m.id
      FOR UPDATE;
    END IF;

    IF pg_catalog.cardinality(v_affected_items) > 0 THEN
      PERFORM 1
      FROM rate.items i
      WHERE i.id = ANY (v_affected_items)
      ORDER BY i.id
      FOR UPDATE;
    END IF;

    IF pg_catalog.cardinality(v_affected_masters) > 0
       OR pg_catalog.cardinality(v_affected_items) > 0 THEN
      PERFORM rate.refresh_rating_extras_of_products(
        ARRAY(
          SELECT DISTINCT r.product_id
          FROM rate.reviews r
          WHERE r.id = ANY (v_upserted_ids)
            AND r.product_id IS NOT NULL
        )
      );

      PERFORM rate.refresh_item_criteria_summaries(
        ARRAY(
          SELECT DISTINCT r.item_id
          FROM rate.reviews r
          WHERE r.id = ANY (v_upserted_ids)
            AND r.product_id IS NULL
            AND r.item_id IS NOT NULL
        )
      );

      -- Mirror user_rating_weighted and authentic_review_count from locked rate.items onto
      -- locked sibling variants in case a concurrent refresh_item_rating skipped locked masters.
      IF pg_catalog.cardinality(v_affected_items) > 0 THEN
        UPDATE rate.master_products m
        SET user_rating_weighted = i.user_rating_weighted,
            authentic_review_count = i.authentic_review_count,
            updated_at = pg_catalog.now()
        FROM rate.items i
        WHERE m.item_id = i.id
          AND i.id = ANY (v_affected_items)
          AND (COALESCE(m.user_rating_weighted, 0), COALESCE(m.authentic_review_count, 0))
              IS DISTINCT FROM (COALESCE(i.user_rating_weighted, 0), i.authentic_review_count);
      END IF;
    END IF;
  END IF;

  RETURN v_changed;
END $$;

-- 7. Seed 4 Real Estate categories and rating_criteria (criteria_version = 8) ----------------
-- Note: criteria_version = 7 is reserved by DOS/Rate#2065 (existing categories criteria revision).

INSERT INTO rate.categories (name, slug, icon, display_order)
VALUES
  ('Dự Án BĐS', 'real-estate-projects', 'building-2', 28),
  ('Chủ Đầu Tư BĐS', 'real-estate-developers', 'landmark', 29),
  ('Nhà Thầu BĐS', 'real-estate-contractors', 'hard-hat', 30),
  ('Quản Lý Vận Hành', 'property-management', 'shield-check', 31)
ON CONFLICT (slug) DO UPDATE
SET name = EXCLUDED.name,
    icon = EXCLUDED.icon,
    display_order = EXCLUDED.display_order;

INSERT INTO rate.rating_criteria (criteria_version, category_slug, key, weight, position, required)
VALUES
  -- real-estate-projects (sum = 100, required = 1)
  (8, 'real-estate-projects', 'build_quality', 25, 0, false),
  (8, 'real-estate-projects', 'location', 20, 1, false),
  (8, 'real-estate-projects', 'legal_progress', 20, 2, false),
  (8, 'real-estate-projects', 'amenities', 15, 3, false),
  (8, 'real-estate-projects', 'management_ops', 10, 4, false),
  (8, 'real-estate-projects', 'value', 10, 5, true),
  -- real-estate-developers (sum = 100, required = 1)
  (8, 'real-estate-developers', 'legal_track_record', 30, 0, true),
  (8, 'real-estate-developers', 'delivery_timeliness', 25, 1, false),
  (8, 'real-estate-developers', 'handover_quality', 20, 2, false),
  (8, 'real-estate-developers', 'transparency', 15, 3, false),
  (8, 'real-estate-developers', 'after_sales', 10, 4, false),
  -- real-estate-contractors (sum = 100, required = 1)
  (8, 'real-estate-contractors', 'structural_quality', 30, 0, true),
  (8, 'real-estate-contractors', 'schedule_adherence', 25, 1, false),
  (8, 'real-estate-contractors', 'safety_compliance', 20, 2, false),
  (8, 'real-estate-contractors', 'finishing_me', 15, 3, false),
  (8, 'real-estate-contractors', 'warranty', 10, 4, false),
  -- property-management (sum = 100, required = 1)
  (8, 'property-management', 'security_hygiene', 25, 0, false),
  (8, 'property-management', 'response_attitude', 25, 1, false),
  (8, 'property-management', 'financial_transparency', 25, 2, false),
  (8, 'property-management', 'maintenance', 15, 3, false),
  (8, 'property-management', 'value', 10, 4, true)
ON CONFLICT (criteria_version, category_slug, key) DO UPDATE
SET weight = EXCLUDED.weight,
    position = EXCLUDED.position,
    required = EXCLUDED.required;

-- 8. Least-privilege function grants & zero-authenticator ACL invariant ----------------------

REVOKE ALL ON FUNCTION rate.is_sizeless_category_slug(text)
  FROM PUBLIC, anon, authenticated, authenticator, rate_worker, service_role;
REVOKE ALL ON FUNCTION rate.master_products_sync_item()
  FROM PUBLIC, anon, authenticated, authenticator, rate_worker, service_role;
REVOKE ALL ON FUNCTION rate.retire_item_unknown_variant(uuid)
  FROM PUBLIC, anon, authenticated, authenticator, rate_worker, service_role;
REVOKE ALL ON FUNCTION rate.get_item_relations(uuid)
  FROM PUBLIC, anon, authenticated, authenticator, rate_worker, service_role;
REVOKE ALL ON FUNCTION rate.get_category_relation_facets(text)
  FROM PUBLIC, anon, authenticated, authenticator, rate_worker, service_role;
REVOKE ALL ON FUNCTION rate.reviews_set_origin()
  FROM PUBLIC, anon, authenticated, authenticator, rate_worker, service_role;
REVOKE ALL ON FUNCTION rate.item_criteria_summary(uuid)
  FROM PUBLIC, anon, authenticated, authenticator, rate_worker, service_role;
REVOKE ALL ON FUNCTION rate.master_rating_extras(uuid)
  FROM PUBLIC, anon, authenticated, authenticator, rate_worker, service_role;
REVOKE ALL ON FUNCTION rate.refresh_item_rating(uuid)
  FROM PUBLIC, anon, authenticated, authenticator, rate_worker, service_role;
REVOKE ALL ON FUNCTION rate.refresh_review_vote_counts(uuid)
  FROM PUBLIC, anon, authenticated, authenticator, rate_worker, service_role;
REVOKE ALL ON FUNCTION rate.refresh_item_criteria_summaries(uuid[])
  FROM PUBLIC, anon, authenticated, authenticator, rate_worker, service_role;
REVOKE ALL ON FUNCTION rate.reviews_refresh_rating_extras()
  FROM PUBLIC, anon, authenticated, authenticator, rate_worker, service_role;
REVOKE ALL ON FUNCTION rate.review_flags_refresh_rating_extras()
  FROM PUBLIC, anon, authenticated, authenticator, rate_worker, service_role;
REVOKE ALL ON FUNCTION rate.review_values_refresh_rating_extras()
  FROM PUBLIC, anon, authenticated, authenticator, rate_worker, service_role;
REVOKE ALL ON FUNCTION rate.submit_community_review(uuid, text, integer, text, text, text, jsonb)
  FROM PUBLIC, anon, authenticated, authenticator, rate_worker, service_role;
REVOKE ALL ON FUNCTION rate.submit_community_review_v2(uuid, jsonb, text, jsonb, jsonb, jsonb, text, text, text, text)
  FROM PUBLIC, anon, authenticated, authenticator, rate_worker, service_role;
REVOKE ALL ON FUNCTION rate.edit_community_review(uuid, jsonb, text, jsonb, jsonb, text, text, integer, jsonb)
  FROM PUBLIC, anon, authenticated, authenticator, rate_worker, service_role;
REVOKE ALL ON FUNCTION rate.delete_community_review(uuid)
  FROM PUBLIC, anon, authenticated, authenticator, rate_worker, service_role;
REVOKE ALL ON FUNCTION rate.store_review_values(jsonb)
  FROM PUBLIC, anon, authenticated, authenticator, rate_worker, service_role;

GRANT EXECUTE ON FUNCTION rate.is_sizeless_category_slug(text) TO service_role;
GRANT EXECUTE ON FUNCTION rate.retire_item_unknown_variant(uuid) TO service_role;
GRANT EXECUTE ON FUNCTION rate.get_item_relations(uuid) TO anon, authenticated, rate_worker, service_role;
GRANT EXECUTE ON FUNCTION rate.get_category_relation_facets(text) TO anon, authenticated, rate_worker, service_role;
GRANT EXECUTE ON FUNCTION rate.item_criteria_summary(uuid) TO service_role;
GRANT EXECUTE ON FUNCTION rate.master_rating_extras(uuid) TO service_role;
GRANT EXECUTE ON FUNCTION rate.refresh_item_rating(uuid) TO service_role;
GRANT EXECUTE ON FUNCTION rate.refresh_review_vote_counts(uuid) TO service_role;
GRANT EXECUTE ON FUNCTION rate.refresh_item_criteria_summaries(uuid[]) TO service_role;
GRANT EXECUTE ON FUNCTION rate.submit_community_review(uuid, text, integer, text, text, text, jsonb)
  TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION rate.submit_community_review_v2(uuid, jsonb, text, jsonb, jsonb, jsonb, text, text, text, text)
  TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION rate.edit_community_review(uuid, jsonb, text, jsonb, jsonb, text, text, integer, jsonb)
  TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION rate.delete_community_review(uuid) TO authenticated;
GRANT EXECUTE ON FUNCTION rate.store_review_values(jsonb) TO service_role, rate_worker;

-- Verify zero privileges remain for authenticator on new tables and all new/updated functions.
DO $verify_zero_authenticator$
DECLARE
  v_auth_oid oid := pg_catalog.to_regrole('authenticator');
  v_tbl text;
  v_tbl_oid regclass;
  v_proc text;
  v_proc_oid regprocedure;
BEGIN
  IF v_auth_oid IS NULL THEN
    RETURN;
  END IF;

  FOREACH v_tbl IN ARRAY ARRAY[
    'rate.relation_types',
    'rate.item_relations'
  ] LOOP
    v_tbl_oid := pg_catalog.to_regclass(v_tbl);
    IF v_tbl_oid IS NOT NULL AND (
      EXISTS (
        SELECT 1 FROM pg_catalog.pg_class c
        CROSS JOIN LATERAL pg_catalog.aclexplode(COALESCE(c.relacl, pg_catalog.acldefault('r', c.relowner))) a
        WHERE c.oid = v_tbl_oid AND a.grantee = v_auth_oid
      )
      OR EXISTS (
        SELECT 1 FROM pg_catalog.pg_attribute attr
        CROSS JOIN LATERAL pg_catalog.aclexplode(attr.attacl) a
        WHERE attr.attrelid = v_tbl_oid AND NOT attr.attisdropped AND attr.attacl IS NOT NULL AND a.grantee = v_auth_oid
      )
    ) THEN
      RAISE EXCEPTION 'authenticator privileges remain on table % (current_user=%)', v_tbl, current_user;
    END IF;
  END LOOP;

  FOREACH v_proc IN ARRAY ARRAY[
    'rate.is_sizeless_category_slug(text)',
    'rate.master_products_sync_item()',
    'rate.retire_item_unknown_variant(uuid)',
    'rate.get_item_relations(uuid)',
    'rate.get_category_relation_facets(text)',
    'rate.reviews_set_origin()',
    'rate.item_criteria_summary(uuid)',
    'rate.master_rating_extras(uuid)',
    'rate.refresh_item_rating(uuid)',
    'rate.refresh_review_vote_counts(uuid)',
    'rate.refresh_item_criteria_summaries(uuid[])',
    'rate.reviews_refresh_rating_extras()',
    'rate.review_flags_refresh_rating_extras()',
    'rate.review_values_refresh_rating_extras()',
    'rate.submit_community_review(uuid, text, integer, text, text, text, jsonb)',
    'rate.submit_community_review_v2(uuid, jsonb, text, jsonb, jsonb, jsonb, text, text, text, text)',
    'rate.edit_community_review(uuid, jsonb, text, jsonb, jsonb, text, text, integer, jsonb)',
    'rate.delete_community_review(uuid)',
    'rate.store_review_values(jsonb)'
  ] LOOP
    v_proc_oid := pg_catalog.to_regprocedure(v_proc);
    IF v_proc_oid IS NOT NULL AND EXISTS (
      SELECT 1 FROM pg_catalog.pg_proc p
      CROSS JOIN LATERAL pg_catalog.aclexplode(COALESCE(p.proacl, pg_catalog.acldefault('f', p.proowner))) a
      WHERE p.oid = v_proc_oid AND a.grantee = v_auth_oid
    ) THEN
      RAISE EXCEPTION 'authenticator EXECUTE privilege remains on function % (current_user=%)', v_proc, current_user;
    END IF;
  END LOOP;
END
$verify_zero_authenticator$;

COMMIT;

-- Post-COMMIT index builds on rate.reviews (avoids holding AccessExclusiveLock on
-- master_products/items/reviews during index scans).
BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE INDEX IF NOT EXISTS idx_rate_reviews_item
  ON rate.reviews (item_id)
  WHERE item_id IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS uq_rate_reviews_item_platform_review
  ON rate.reviews (item_id, platform_review_id)
  WHERE product_id IS NULL AND item_id IS NOT NULL AND platform_review_id IS NOT NULL;

COMMIT;

-- Post-COMMIT constraint validation (SHARE UPDATE EXCLUSIVE, never blocks reads/writes).
DO $validate_item_relations_constraints$
BEGIN
  SET LOCAL lock_timeout = '5s';

  IF EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint c
    WHERE c.conrelid = 'rate.master_products'::pg_catalog.regclass
      AND c.conname = 'master_products_entity_type_check'
      AND NOT c.convalidated
  ) THEN
    ALTER TABLE rate.master_products VALIDATE CONSTRAINT master_products_entity_type_check;
  END IF;

  IF EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint c
    WHERE c.conrelid = 'rate.items'::pg_catalog.regclass
      AND c.conname = 'items_entity_type_check'
      AND NOT c.convalidated
  ) THEN
    ALTER TABLE rate.items VALIDATE CONSTRAINT items_entity_type_check;
  END IF;

  IF EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint c
    WHERE c.conrelid = 'rate.reviews'::pg_catalog.regclass
      AND c.conname = 'fk_reviews_item'
      AND NOT c.convalidated
  ) THEN
    ALTER TABLE rate.reviews VALIDATE CONSTRAINT fk_reviews_item;
  END IF;

  IF EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint c
    WHERE c.conrelid = 'rate.reviews'::pg_catalog.regclass
      AND c.conname = 'chk_reviews_target_present'
      AND NOT c.convalidated
  ) THEN
    ALTER TABLE rate.reviews VALIDATE CONSTRAINT chk_reviews_target_present;
  END IF;
END
$validate_item_relations_constraints$;
