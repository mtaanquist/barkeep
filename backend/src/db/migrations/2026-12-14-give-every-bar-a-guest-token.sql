-- Migration: every bar gets its own secret QR link.
--
-- Bars with no token used to accept a fixed link that anyone could work out
-- from the bar's number. Those bars get a random one now, so QR codes printed
-- for them stop working and need printing again. Only empty ones are filled,
-- so this is safe to run twice.
UPDATE bars
   SET guest_token = lower(hex(randomblob(24)))
 WHERE guest_token IS NULL OR guest_token = '';
