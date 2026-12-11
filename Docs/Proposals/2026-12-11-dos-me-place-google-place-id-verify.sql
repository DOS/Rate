-- VERIFY the PROPOSAL 2026-12-11-dos-me-place-google-place-id.sql (DOS/Rate#3575). Read-only.
-- Run after the migration on preview, beta and production. Every check returns 0.

-- V1 the column exists once, as nullable text with no default; expect 0
SELECT 1 - count(*) FROM information_schema.columns
WHERE table_schema = 'rate' AND table_name = 'place_details' AND column_name = 'google_place_id'
  AND data_type = 'text' AND is_nullable = 'YES' AND column_default IS NULL;

-- V2 the format check is there and names the id pattern; expect 0
SELECT 1 - count(*) FROM pg_constraint c
WHERE c.conrelid = 'rate.place_details'::regclass AND c.conname = 'ck_rate_place_details_google_place_id'
  AND pg_get_constraintdef(c.oid) LIKE '%google_place_id%' AND pg_get_constraintdef(c.oid) LIKE '%{10,255}%';

-- V3 anon and authenticated read the column, rate_worker reads and updates it; expect 0
SELECT count(*) FROM (VALUES
  ('anon', 'SELECT'), ('authenticated', 'SELECT'), ('rate_worker', 'SELECT'), ('rate_worker', 'UPDATE')
) AS g(role, priv)
WHERE NOT has_column_privilege(g.role, 'rate.place_details', 'google_place_id', g.priv);

-- V4 no stored id is malformed (the check holds on every row); expect 0
SELECT count(*) FROM rate.place_details
WHERE google_place_id IS NOT NULL AND google_place_id !~ '^[A-Za-z0-9_-]{10,255}$';

-- V5 the column carries its comment, so the next reader knows photos are never stored; expect 0
SELECT 1 - count(*) FROM pg_description d
WHERE d.objoid = 'rate.place_details'::regclass
  AND d.objsubid = (SELECT a.attnum FROM pg_attribute a WHERE a.attrelid = 'rate.place_details'::regclass AND a.attname = 'google_place_id')
  AND d.description LIKE '%DOS/Rate#3575%';
