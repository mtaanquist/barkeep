import { describe, it, expect, beforeEach, afterAll, vi } from "vitest";
import request from "supertest";
import bcrypt from "bcrypt";

import {
  makeTestApp,
  cleanUpTempDirs,
  seedBar,
  sessionCookie,
} from "./helpers.js";
import type { Express } from "express";
import type { Db } from "../src/db/queries.js";

afterAll(cleanUpTempDirs);

describe("what a host can set on a bar", () => {
  let app: Express;
  let db: Db;
  let barId: number;
  let drinkId: number;
  let announce: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    ({ app, db } = makeTestApp());
    ({ barId, drinkId } = seedBar(db));
    announce = vi.fn();
    app.locals.realtime = { broadcast: () => {}, announce };
  });

  const asBartender = (id = barId) =>
    sessionCookie({ barId: id, role: "bartender" });
  const asGuest = (name: string, id = barId) =>
    sessionCookie({ barId: id, role: "guest", name });

  const setBar = (body: Record<string, unknown>) =>
    request(app).put(`/api/bars/${barId}`).set("Cookie", asBartender()).send(body);

  const order = (customerName = "Mads") =>
    request(app)
      .post("/api/orders")
      .set("Cookie", asGuest(customerName))
      .send({ drinkId, drinkTitle: "Negroni" });

  // Open pages read the bar once. Without this a guest kept seeing the bar
  // closed after it reopened, and a second bartender screen saved old values.
  it("tells everyone watching the bar to look again", async () => {
    const res = await setBar({ ordersClosed: true });

    expect(res.status).toBe(200);
    expect(announce).toHaveBeenCalledWith(barId, { type: "bar_changed" });
  });

  describe("last orders", () => {
    it("stops taking new ones, and says so plainly", async () => {
      await setBar({ ordersClosed: true });

      const res = await order();

      expect(res.status).toBe(400);
      expect(res.body.error).toMatch(/stopped taking orders/i);
    });

    // The queue has to keep working, or drinks already ordered never get made.
    it("leaves what is already in the queue alone", async () => {
      const placed = await order();
      expect(placed.status).toBe(201);

      await setBar({ ordersClosed: true });

      const served = await request(app)
        .patch(`/api/orders/${placed.body.id}/status`)
        .set("Cookie", asBartender())
        .send({ status: "accepted" });

      expect(served.status).toBe(200);
    });

    it("opens again when it is turned back off", async () => {
      await setBar({ ordersClosed: true });
      await setBar({ ordersClosed: false });

      expect((await order()).status).toBe(201);
    });
  });

  describe("last orders at a set time", () => {
    const at = (minutesFromNow: number) =>
      new Date(Date.now() + minutesFromNow * 60_000).toISOString();

    it("keeps taking orders until the time comes round", async () => {
      await setBar({ lastOrdersAt: at(60) });

      expect((await order()).status).toBe(201);
    });

    it("stops once it has passed, without anyone touching the switch", async () => {
      await setBar({ lastOrdersAt: at(-1) });

      const res = await order();
      expect(res.status).toBe(400);
      expect(res.body.error).toMatch(/stopped taking orders/i);
    });

    // Worked out when the order is placed rather than latched when the time
    // is saved, so nothing has to be running for it to take effect.
    it("closes on its own with nobody touching the bar in between", async () => {
      await setBar({ lastOrdersAt: at(5) });
      expect((await order()).status).toBe(201);

      vi.useFakeTimers();
      vi.setSystemTime(new Date(Date.now() + 10 * 60_000));

      expect((await order("Astrid")).status).toBe(400);
      vi.useRealTimers();
    });

    it("can be cleared again", async () => {
      await setBar({ lastOrdersAt: at(-1) });
      await setBar({ lastOrdersAt: null });

      expect((await order()).status).toBe(201);
    });

    it("refuses something that is not a time", async () => {
      expect((await setBar({ lastOrdersAt: "half past" })).status).toBe(400);
    });
  });

  // Nobody should have to remember to undo last night before the next party.
  describe("opening up again", () => {
    let ownBarId: number;

    /** A bar made through the API, so its codes really work. */
    beforeEach(async () => {
      const made = await request(app).post("/api/bars").send({
        name: "Hos Astrid",
        bartenderPassword: "letmein",
        guestPassword: "fest",
      });
      ownBarId = made.body.id;

      db.prepare(
        "INSERT INTO drinks (bar_id, title, recipe) VALUES (?, 'Negroni', 'gin')"
      ).run(ownBarId);
    });

    const ownDrinkId = () =>
      (
        db
          .prepare("SELECT id FROM drinks WHERE bar_id = ?")
          .get(ownBarId) as { id: number }
      ).id;

    const setOwnBar = (body: Record<string, unknown>) =>
      request(app)
        .put(`/api/bars/${ownBarId}`)
        .set("Cookie", asBartender(ownBarId))
        .send(body);

    const orderAtOwnBar = () =>
      request(app)
        .post("/api/orders")
        .set("Cookie", asGuest("Mads", ownBarId))
        .send({ drinkId: ownDrinkId(), drinkTitle: "Negroni" });

    const signInAsBartender = () =>
      request(app)
        .post("/api/auth/bartender")
        .send({ barId: ownBarId, password: "letmein" });

    const hoursAgo = (h: number) => Date.now() - h * 60 * 60 * 1000;

    /** Closed at last night's party: the switch and the time, hours ago. */
    const closedLastNight = () =>
      db
        .prepare(
          "UPDATE bars SET orders_closed = 1, orders_closed_at = ?, last_orders_at = ? WHERE id = ?"
        )
        .run(hoursAgo(10), new Date(hoursAgo(10)).toISOString(), ownBarId);

    it("clears last night's switch and time when the bartender arrives", async () => {
      closedLastNight();
      expect((await orderAtOwnBar()).status).toBe(400);

      const signedIn = await signInAsBartender();

      expect(signedIn.status).toBe(200);
      expect(signedIn.body.bar).toMatchObject({
        orders_closed: 0,
        last_orders_at: null,
      });
      expect((await orderAtOwnBar()).status).toBe(201);
    });

    // Guests' open pages kept showing the bar closed until they reloaded.
    it("tells everyone watching when the bartender reopens the bar", async () => {
      closedLastNight();
      announce.mockClear();

      await signInAsBartender();

      expect(announce).toHaveBeenCalledWith(ownBarId, { type: "bar_changed" });
    });

    it("says nothing when signing in changes nothing", async () => {
      await setOwnBar({ ordersClosed: true });
      announce.mockClear();

      await signInAsBartender();

      expect(announce).not.toHaveBeenCalled();
    });

    // A second tablet signing in at the same party is not the bar opening.
    it("keeps the switch if it was turned on tonight", async () => {
      await setOwnBar({ ordersClosed: true });

      const signedIn = await signInAsBartender();

      expect(signedIn.body.bar).toMatchObject({ orders_closed: 1 });
      expect((await orderAtOwnBar()).status).toBe(400);
    });

    it("keeps a last-orders time that passed a moment ago", async () => {
      const lastOrders = new Date(Date.now() - 10 * 60_000).toISOString();
      await setOwnBar({ lastOrdersAt: lastOrders });

      const signedIn = await signInAsBartender();

      expect(signedIn.body.bar).toMatchObject({ last_orders_at: lastOrders });
      expect((await orderAtOwnBar()).status).toBe(400);
    });

    it("keeps a last-orders time that is still to come", async () => {
      const lastOrders = new Date(Date.now() + 60 * 60_000).toISOString();
      await setOwnBar({ lastOrdersAt: lastOrders });

      const signedIn = await signInAsBartender();

      expect(signedIn.body.bar).toMatchObject({ last_orders_at: lastOrders });
    });

    // Saving Settings again must not make an old closing look like tonight's.
    it("keeps the time the switch was first turned on", async () => {
      closedLastNight();
      await setOwnBar({ ordersClosed: true });

      const signedIn = await signInAsBartender();

      expect(signedIn.body.bar).toMatchObject({ orders_closed: 0 });
    });

    // Closed before the upgrade, so with no time recorded: as long ago.
    it("reopens a bar closed before the time was recorded", async () => {
      db.prepare(
        "UPDATE bars SET orders_closed = 1, orders_closed_at = NULL WHERE id = ?"
      ).run(ownBarId);

      const signedIn = await signInAsBartender();

      expect(signedIn.body.bar).toMatchObject({ orders_closed: 0 });
    });

    it("leaves a bar that was already open alone", async () => {
      const signedIn = await signInAsBartender();

      expect(signedIn.body.bar).toMatchObject({ orders_closed: 0 });
    });

    // A guest turning up is not the bar opening.
    it("does not reopen for a guest signing in", async () => {
      await setOwnBar({ ordersClosed: true });

      const guest = await request(app)
        .post("/api/auth/guest")
        .send({ barId: ownBarId, password: "fest", customerName: "Mads" });

      expect(guest.status).toBe(200);
      expect((await orderAtOwnBar()).status).toBe(400);
    });
  });

  describe("how many at a time", () => {
    it("is one unless the bar says otherwise", async () => {
      expect((await order()).status).toBe(201);
      expect((await order()).status).toBe(400);
    });

    it("lets a bar allow more", async () => {
      await setBar({ maxActiveOrders: 2 });

      expect((await order()).status).toBe(201);
      expect((await order()).status).toBe(201);
      expect((await order()).status).toBe(400);
    });

    it("counts each guest on their own", async () => {
      await order("Mads");

      expect((await order("Astrid")).status).toBe(201);
    });

    it("refuses a limit nobody meant to type", async () => {
      expect((await setBar({ maxActiveOrders: 0 })).status).toBe(400);
      expect((await setBar({ maxActiveOrders: 99 })).status).toBe(400);
      expect((await setBar({ maxActiveOrders: 1.5 })).status).toBe(400);
    });
  });

  describe("the guest link", () => {
    const tokenOf = (url: string) => new URL(url).searchParams.get("token");

    it("lets a guest in with the link on the bar's QR code", async () => {
      const qr = await request(app)
        .get(`/api/bars/${barId}/qrcode`)
        .set("Cookie", asBartender());

      const login = await request(app)
        .post(`/api/bars/${barId}/guest-token-login`)
        .send({ token: tokenOf(qr.body.url), customerName: "Mads" });

      expect(login.status).toBe(200);
    });

    it("turns the old link off once a new one is made", async () => {
      const before = await request(app)
        .get(`/api/bars/${barId}/qrcode`)
        .set("Cookie", asBartender());
      const oldToken = tokenOf(before.body.url);

      await request(app)
        .post(`/api/bars/${barId}/rotate-guest-link`)
        .set("Cookie", asBartender());

      const after = await request(app)
        .get(`/api/bars/${barId}/qrcode`)
        .set("Cookie", asBartender());
      expect(tokenOf(after.body.url)).not.toBe(oldToken);

      const withOld = await request(app)
        .post(`/api/bars/${barId}/guest-token-login`)
        .send({ token: oldToken, customerName: "Mads" });
      expect(withOld.status).toBe(401);

      const withNew = await request(app)
        .post(`/api/bars/${barId}/guest-token-login`)
        .send({ token: tokenOf(after.body.url), customerName: "Mads" });
      expect(withNew.status).toBe(200);
    });

    // The link every bar once had, worked out from nothing but its number.
    it("refuses the old fixed link that anyone could work out", async () => {
      const guessed = Buffer.from(`${barId}:guest_access`).toString("base64");

      const login = await request(app)
        .post(`/api/bars/${barId}/guest-token-login`)
        .send({ token: guessed, customerName: "Mads" });

      expect(login.status).toBe(401);
    });

    it("gives a new bar its own link from the start", async () => {
      const made = await request(app).post("/api/bars").send({
        name: "Fresh Bar",
        bartenderPassword: "bartender-pass",
        guestPassword: "guest-pass",
      });
      expect(made.status).toBe(201);

      const login = await request(app)
        .post(`/api/bars/${made.body.id}/guest-token-login`)
        .send({
          token: Buffer.from(`${made.body.id}:guest_access`).toString("base64"),
          customerName: "Mads",
        });
      expect(login.status).toBe(401);

      const qr = await request(app)
        .get(`/api/bars/${made.body.id}/qrcode`)
        .set("Cookie", made.headers["set-cookie"] as unknown as string[]);
      const withLink = await request(app)
        .post(`/api/bars/${made.body.id}/guest-token-login`)
        .send({ token: tokenOf(qr.body.url), customerName: "Mads" });
      expect(withLink.status).toBe(200);
    });

    // It is the one thing here that would let a stranger in.
    it("never sends the token out with a bar", async () => {
      await request(app)
        .post(`/api/bars/${barId}/rotate-guest-link`)
        .set("Cookie", asBartender());

      const one = await request(app).get(`/api/bars/${barId}`);
      const list = await request(app).get("/api/bars");
      const saved = await setBar({ name: "Somewhere Else" });

      expect(one.body).not.toHaveProperty("guest_token");
      expect(list.body[0]).not.toHaveProperty("guest_token");
      expect(saved.body).not.toHaveProperty("guest_token");
    });
  });

  describe("protecting the bar from a tablet left signed in", () => {
    const useCode = (code: string) =>
      db
        .prepare("UPDATE bars SET bartender_password_hash = ? WHERE id = ?")
        .run(bcrypt.hashSync(code, 4), barId);

    const signIn = (password: string) =>
      request(app)
        .post("/api/auth/bartender")
        .send({ barId, password });

    it("needs the current bartender code to set a new one", async () => {
      useCode("shaker");

      const without = await setBar({ newBartenderPassword: "stolen" });
      expect(without.status).toBe(403);
      expect(without.body.code).toBe("password_incorrect");

      const wrong = await setBar({
        newBartenderPassword: "stolen",
        currentBartenderPassword: "guess",
      });
      expect(wrong.status).toBe(403);
      expect((await signIn("shaker")).status).toBe(200);

      const right = await setBar({
        newBartenderPassword: "stirred",
        currentBartenderPassword: "shaker",
      });
      expect(right.status).toBe(200);
      expect((await signIn("stirred")).status).toBe(200);
    });

    it("leaves other settings free to change without it", async () => {
      expect((await setBar({ name: "Somewhere New" })).status).toBe(200);
    });

    it("retires a deleted bar rather than wiping it, so it can come back", async () => {
      const bar = db
        .prepare("SELECT name FROM bars WHERE id = ?")
        .get(barId) as { name: string };

      const res = await request(app)
        .delete(`/api/bars/${barId}`)
        .set("Cookie", asBartender())
        .send({ confirmationName: bar.name });
      expect(res.status).toBe(200);

      const row = db
        .prepare("SELECT deleted_at FROM bars WHERE id = ?")
        .get(barId) as { deleted_at: string | null } | undefined;
      expect(row?.deleted_at).toEqual(expect.any(String));
      const drinksLeft = db
        .prepare("SELECT COUNT(*) AS n FROM drinks WHERE bar_id = ?")
        .get(barId) as { n: number };
      expect(drinksLeft.n).toBeGreaterThan(0);
    });
  });
});
