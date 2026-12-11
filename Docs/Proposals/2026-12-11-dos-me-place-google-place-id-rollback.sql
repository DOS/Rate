-- ROLLBACK of 2026-12-11-dos-me-place-google-place-id.sql (DOS/Rate#3575). Apply only through the DOS-Me
-- main path, never by hand on Production.
--
-- Drops the column and its check. Place ids already written are lost; the importer job writes them again
-- (dry run first) once the column is back. The web app tolerates the missing column: the Google photo
-- bridge turns itself off and every place page keeps its logo or icon.

ALTER TABLE rate.place_details
  DROP COLUMN IF EXISTS google_place_id;
