import express, { type Router } from "express";
import bcrypt from "bcrypt";

import type { SignedIn, UserType } from "../../../shared/types.js";
import {
  HttpError,
  optionalText,
  requireId,
  requireText,
  route,
} from "../http.js";
import {
  clearSessionCookie,
  setSessionCookie,
} from "../auth/session.js";
import {
  currentSession,
  requireGuest,
  requireRegular,
} from "../auth/middleware.js";
import {
  changeGuestPassword,
  claimGuestName,
  resolveGuest,
} from "../auth/guestAccounts.js";
import { closedAtEarlierParty } from "../orders/closing.js";
import { liveUpdates } from "../realtime.js";
import {
  buildUpdate,
  findBar,
  publicBar,
  run,
  type BarRow,
  type Db,
} from "../db/queries.js";

/** Which stored password a sign-in should be checked against. */
const PASSWORD_FIELD = {
  bartender: "bartender_password_hash",
  guest: "guest_password_hash",
} as const satisfies Record<UserType, keyof BarRow>;

/**
 * The reply to a sign-in. The whole bar goes back, so the pages never have to
 * piece one together from loose fields and lose its settings doing it.
 */
function signedInAs(
  bar: BarRow,
  userType: UserType,
  authenticated = false
): SignedIn {
  return {
    success: true,
    userType,
    bar: publicBar(bar),
    // Only a guest can be a proven regular; the flag is noise on a bartender.
    ...(userType === "guest" ? { authenticated } : {}),
  };
}

export default function createAuthRoutes(db: Db): Router {
  const router = express.Router();

  /** Both sign-ins differ only in which password they check. */
  async function signIn(body: unknown, userType: UserType): Promise<BarRow> {
    const barId = requireId(body, "barId");
    const password = requireText(body, "password");

    const bar = findBar(db, barId);
    const matches = await bcrypt.compare(password, bar[PASSWORD_FIELD[userType]]);

    if (!matches) throw new HttpError(401, "Invalid password", "password_incorrect");

    return bar;
  }

  router.post(
    "/bartender",
    route(async (req, res) => {
      const bar = await signIn(req.body, "bartender");
      setSessionCookie(res, { barId: bar.id, role: "bartender" });

      // The bartender arriving is the bar opening. Last night's closing —
      // whether it was the switch or the time — is cleared, so nobody has
      // to remember to undo it before the next party. Tonight's is kept, so
      // a second tablet signing in doesn't reopen the bar.
      const { clearSwitch, clearLastOrders } = closedAtEarlierParty(bar);
      if (clearSwitch || clearLastOrders) {
        const { clause, values } = buildUpdate({
          orders_closed: clearSwitch ? 0 : undefined,
          orders_closed_at: clearSwitch ? null : undefined,
          last_orders_at: clearLastOrders ? null : undefined,
        });
        run(db, `UPDATE bars SET ${clause} WHERE id = ?`, ...values, bar.id);
        // Guests' open pages still think the bar is closed.
        liveUpdates(req)?.announce(bar.id, { type: "bar_changed" });
        return res.json(signedInAs(findBar(db, bar.id), "bartender"));
      }

      res.json(signedInAs(bar, "bartender"));
    })
  );

  router.post(
    "/guest",
    route(async (req, res) => {
      const customerName = requireText(req.body, "customerName", {
        min: 2,
        label: "Customer name",
      });
      const bar = await signIn(req.body, "guest");

      // The bar's shared password got them this far; a claimed name still has to
      // be proved with its own. An unclaimed name walks straight in.
      const resolved = await resolveGuest(
        db,
        bar.id,
        customerName,
        optionalText(req.body, "accountPassword")
      );

      setSessionCookie(res, {
        barId: bar.id,
        role: "guest",
        name: resolved.name,
        ...(resolved.authenticated ? { authenticated: true } : {}),
      });

      res.json({
        ...signedInAs(bar, "guest", resolved.authenticated),
        customerName: resolved.name,
      });
    })
  );

  // Who the cookie says you are. Replaces the old /verify, which took your word
  // for it and checked nothing.
  router.get(
    "/me",
    route((_req, res) => {
      const session = currentSession(res);
      if (!session) throw HttpError.unauthorized("Not signed in", "not_signed_in");

      const bar = findBar(db, session.barId);
      const reply = signedInAs(bar, session.role, session.authenticated === true);

      res.json(
        session.role === "guest" && session.name
          ? { ...reply, customerName: session.name }
          : reply
      );
    })
  );

  // "Make this name yours": a guest already signed in under a name sets a
  // password on it, from inside the bar. It claims the name and their session
  // becomes a regular's, so the longer-lived things open up on the next reload.
  router.post(
    "/guest/claim",
    route(async (req, res) => {
      const { barId, name } = requireGuest(res);
      const password = requireText(req.body, "password", { label: "Password" });

      await claimGuestName(db, barId, name, password);

      // Re-issue the cookie as a proven regular, so the claim sticks.
      setSessionCookie(res, { barId, role: "guest", name, authenticated: true });

      const bar = findBar(db, barId);
      res.json({ ...signedInAs(bar, "guest", true), customerName: name });
    })
  );

  // A regular changes their own name's password. requireRegular guarantees the
  // cookie already proved this is their name, so we only need the old password.
  router.put(
    "/guest/password",
    route(async (req, res) => {
      const { barId, name } = requireRegular(res);
      const currentPassword = requireText(req.body, "currentPassword");
      const newPassword = requireText(req.body, "newPassword", {
        label: "New password",
      });

      await changeGuestPassword(db, barId, name, currentPassword, newPassword);
      // Signs out every other device on the old password; this one stays.
      setSessionCookie(res, { barId, role: "guest", name, authenticated: true });

      res.json({ success: true });
    })
  );

  // Sign out: drop the cookie.
  router.post(
    "/logout",
    route((_req, res) => {
      clearSessionCookie(res);
      res.json({ success: true });
    })
  );

  return router;
}
