import { one, run, type BarRow, type Db, type GuestAccountRow } from "../db/queries.js";
import type { SessionPayload } from "./session.js";

// A cookie can't be taken back once it's handed out, so instead each bar and
// regular keeps a moment before which their sign-ins stop counting. Setting
// it signs out everyone who signed in earlier, wherever they are.

/** Everyone signed in as this bar's bartender, from now on, is out. */
export function signOutBartenders(db: Db, barId: number, now = Date.now()): void {
  run(db, "UPDATE bars SET bartender_sessions_from = ? WHERE id = ?", now, barId);
}

/** Every guest of this bar, regulars included, is out. */
export function signOutGuests(db: Db, barId: number, now = Date.now()): void {
  run(db, "UPDATE bars SET guest_sessions_from = ? WHERE id = ?", now, barId);
}

/** Everyone signed in as this one regular is out. */
export function signOutRegular(db: Db, accountId: number, now = Date.now()): void {
  run(db, "UPDATE guest_accounts SET sessions_from = ? WHERE id = ?", now, accountId);
}

/** What it takes to check a sign-in again: who it was, and when it was made. */
export type IssuedSession = Pick<
  SessionPayload,
  "barId" | "role" | "name" | "authenticated" | "iat"
>;

const madeBefore = (session: IssuedSession, from: number | null): boolean =>
  from !== null && session.iat < from;

/**
 * Whether a cookie that checks out still stands: its bar is open, nobody has
 * signed its holder out since, and a guest's name hasn't been claimed by
 * someone with a password in the meantime.
 */
export function stillSignedIn(db: Db, session: IssuedSession): boolean {
  const bar = one<Pick<BarRow, "bartender_sessions_from" | "guest_sessions_from">>(
    db,
    `SELECT bartender_sessions_from, guest_sessions_from FROM bars
     WHERE id = ? AND deleted_at IS NULL`,
    session.barId
  );
  if (!bar) return false;

  if (session.role === "bartender") {
    return !madeBefore(session, bar.bartender_sessions_from);
  }

  if (madeBefore(session, bar.guest_sessions_from)) return false;
  if (session.name === undefined) return true;

  const account = one<Pick<GuestAccountRow, "sessions_from">>(
    db,
    `SELECT sessions_from FROM guest_accounts
     WHERE bar_id = ? AND name = ? COLLATE NOCASE`,
    session.barId,
    session.name
  );

  // Someone who signed in under a name only proved by its password can't
  // keep it once it is claimed; and a regular's sign-in ends with their name.
  if (!account) return session.authenticated !== true;
  if (session.authenticated !== true) return false;
  return !madeBefore(session, account.sessions_from);
}
