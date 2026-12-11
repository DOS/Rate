-- PROPOSAL for DOS-Me (DOS/Rate#3575, JOY's decisions on DOS/Rate#3555, 2026-12-10). NOT applied from here.
-- Zero DDL on the shared Production Supabase from DOS/Rate: this file is only the text to carry into a DOS-Me
-- migration, which reaches Production through the DOS-Me ledger and its CI (selective promotion to main).
--
-- Why: the temporary Google Places photo bridge on place detail pages needs each place's Google place id.
-- Google's terms allow keeping the place id (and only the place id): no photo, photo name, address or review.
-- The id is stored once, by a guarded importer job (a Text Search by name and address, accepted only within
-- 250 m of the place), and read by the place page and the gallery route.
--
-- What it does: adds one nullable column, `rate.place_details.google_place_id`, with a format check. A
-- nullable column with no default is a catalog change only: no table rewrite, no data change, and the
-- existing policies and grants cover it unchanged (anon and authenticated SELECT, rate_worker SELECT,
-- INSERT and UPDATE, service_role ALL). The id is a public identifier, so the existing public read of
-- place_details exposing it is intended. It is deliberately not UNIQUE: two catalog rows can describe one
-- Google place (a duplicate listing), and a unique key would make the job's second write fail.
--
-- Idempotent: `IF NOT EXISTS`, so a second run changes nothing. The web app reads the column on its own
-- (not in the place detail select list), so it ships before or after this migration without a page error:
-- until the column exists the bridge is simply off.

ALTER TABLE rate.place_details
  ADD COLUMN IF NOT EXISTS google_place_id TEXT
    CONSTRAINT ck_rate_place_details_google_place_id
    CHECK (google_place_id IS NULL OR google_place_id ~ '^[A-Za-z0-9_-]{10,255}$');

COMMENT ON COLUMN rate.place_details.google_place_id IS
  'Google Places place id (DOS/Rate#3575), the only Google data kept: photos are shown live and never stored. NULL until the guarded importer job resolves it.';
