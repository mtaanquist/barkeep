-- Two live bars may not share a name, whatever the capitals. Retired bars are
-- left out, so retiring a bar frees its name.
--
-- Bars that already clash keep the oldest one's name; the others get their
-- number added, as in "Fredagsbar (12)", so the operator can tell them apart
-- and rename them.
UPDATE bars
   SET name = name || ' (' || id || ')'
 WHERE deleted_at IS NULL
   AND EXISTS (
     SELECT 1 FROM bars AS older
      WHERE older.deleted_at IS NULL
        AND older.name = bars.name COLLATE NOCASE
        AND older.id < bars.id
   );

CREATE UNIQUE INDEX IF NOT EXISTS idx_bars_live_name
    ON bars (name COLLATE NOCASE)
 WHERE deleted_at IS NULL;
