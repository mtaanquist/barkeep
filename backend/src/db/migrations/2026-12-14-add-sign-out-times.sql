-- Migration: a way to sign people out before their cookie runs out.
--
-- Each holds a moment, in milliseconds. A sign-in made before it no longer
-- counts. Empty means nobody has been signed out that way yet, so everyone
-- already signed in stays signed in after the upgrade.
--
-- bars.bartender_sessions_from  set when the bartender code changes
-- bars.guest_sessions_from      set when the guest code or QR link changes
-- guest_accounts.sessions_from  set when a regular's password or name changes
ALTER TABLE bars ADD COLUMN bartender_sessions_from INTEGER;
ALTER TABLE bars ADD COLUMN guest_sessions_from INTEGER;
ALTER TABLE guest_accounts ADD COLUMN sessions_from INTEGER;
