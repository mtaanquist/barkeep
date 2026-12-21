-- Migration: when the bartender stopped taking orders with the switch.
--
-- A bartender signing in reopens a bar closed last night, but not one closed
-- an hour ago by someone else at the same party. This tells the two apart.
-- In milliseconds. Empty for a bar closed before the upgrade, which counts as
-- closed long ago, the same as before.
ALTER TABLE bars ADD COLUMN orders_closed_at INTEGER;
