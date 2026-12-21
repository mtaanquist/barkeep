import { describe, it, expect, beforeEach, afterAll } from "vitest";
import request from "supertest";
import bcrypt from "bcrypt";
import type { Express } from "express";

import { makeTestApp, cleanUpTempDirs, seedBar } from "./helpers.js";
import { signSession, type Session } from "../src/auth/session.js";
import type { Db } from "../src/db/queries.js";

afterAll(cleanUpTempDirs);

// A sign-in from a moment ago, so anything done now comes after it.
const earlier = (session: Session) =>
  `session=${signSession(session, Date.now() - 1000)}`;

const cookieFrom = (res: request.Response): string[] =>
  res.headers["set-cookie"] as unknown as string[];

describe("signing people out before their cookie runs out", () => {
  let app: Express;
  let db: Db;
  let barId: number;

  beforeEach(() => {
    ({ app, db } = makeTestApp());
    ({ barId } = seedBar(db));
    app.locals.realtime = { broadcast: () => {}, announce: () => {} };
    db.prepare(
      "UPDATE bars SET bartender_password_hash = ?, guest_password_hash = ? WHERE id = ?"
    ).run(bcrypt.hashSync("shaker", 4), bcrypt.hashSync("gin1", 4), barId);
  });

  const bartender = () => earlier({ barId, role: "bartender" });
  const guest = (name = "Mads") => earlier({ barId, role: "guest", name });
  const regular = (name = "Ada") =>
    earlier({ barId, role: "guest", name, authenticated: true });

  const whoIs = (cookie: string | string[]) =>
    request(app)
      .get("/api/auth/me")
      .set("Cookie", typeof cookie === "string" ? [cookie] : cookie);

  const addRegular = (name = "Ada", password = "secret") =>
    Number(
      db
        .prepare(
          "INSERT INTO guest_accounts (bar_id, name, password_hash) VALUES (?, ?, ?)"
        )
        .run(barId, name, bcrypt.hashSync(password, 4)).lastInsertRowid
    );

  it("keeps everyone signed in who was signed in before the upgrade", async () => {
    expect((await whoIs(bartender())).status).toBe(200);
    expect((await whoIs(guest())).status).toBe(200);
  });

  it("signs out other bartenders when the bartender code changes, but not whoever changed it", async () => {
    const tablet = bartender();
    const laptop = bartender();

    const changed = await request(app)
      .put(`/api/bars/${barId}`)
      .set("Cookie", laptop)
      .send({ newBartenderPassword: "stirred", currentBartenderPassword: "shaker" });
    expect(changed.status).toBe(200);

    expect((await whoIs(tablet)).status).toBe(401);
    expect((await whoIs(cookieFrom(changed))).status).toBe(200);
  });

  it("signs guests out when the guest code changes", async () => {
    const mads = guest();

    await request(app)
      .put(`/api/bars/${barId}`)
      .set("Cookie", bartender())
      .send({ newGuestPassword: "fest" });

    expect((await whoIs(mads)).status).toBe(401);
    expect((await whoIs(bartender())).status).toBe(200);
  });

  it("signs guests out when the QR link is rotated", async () => {
    const mads = guest();

    await request(app)
      .post(`/api/bars/${barId}/rotate-guest-link`)
      .set("Cookie", bartender());

    expect((await whoIs(mads)).status).toBe(401);
  });

  it("signs out a regular when the bartender resets their password", async () => {
    const accountId = addRegular();
    const ada = regular();

    await request(app)
      .put(`/api/bars/${barId}/regulars/${accountId}/password`)
      .set("Cookie", bartender())
      .send({ newPassword: "fresh1" });

    expect((await whoIs(ada)).status).toBe(401);
  });

  it("signs out a regular's other devices when they change their own password", async () => {
    addRegular();
    const phone = regular();
    const laptop = regular();

    const changed = await request(app)
      .put("/api/auth/guest/password")
      .set("Cookie", laptop)
      .send({ currentPassword: "secret", newPassword: "fresh1" });
    expect(changed.status).toBe(200);

    expect((await whoIs(phone)).status).toBe(401);
    expect((await whoIs(cookieFrom(changed))).status).toBe(200);
  });

  it("signs out a regular whose name the bartender changes", async () => {
    const accountId = addRegular();
    const ada = regular();

    await request(app)
      .put(`/api/bars/${barId}/regulars/${accountId}`)
      .set("Cookie", bartender())
      .send({ name: "Ada L." });

    expect((await whoIs(ada)).status).toBe(401);
  });

  // Someone who walked in as "Anna" before Anna arrived must not keep her
  // name, her orders and her live updates once she claims it.
  it("pushes out a guest using a name that has since been claimed", async () => {
    const impostor = guest("Anna");
    expect((await whoIs(impostor)).status).toBe(200);

    addRegular("anna");

    expect((await whoIs(impostor)).status).toBe(401);
    const orders = await request(app)
      .get(`/api/orders/bar/${barId}`)
      .set("Cookie", impostor);
    expect(orders.status).toBe(401);
  });

  it("shuts a retired bar's sign-ins out", async () => {
    const tablet = bartender();

    db.prepare("UPDATE bars SET deleted_at = datetime('now') WHERE id = ?").run(barId);

    const drinks = await request(app)
      .get(`/api/drinks/bar/${barId}`)
      .set("Cookie", tablet);
    expect(drinks.status).toBe(401);
  });

  it("does not bring sign-ins back when a retired bar is restored", async () => {
    const tablet = bartender();
    const bar = db.prepare("SELECT name FROM bars WHERE id = ?").get(barId) as {
      name: string;
    };

    await request(app)
      .delete(`/api/bars/${barId}`)
      .set("Cookie", tablet)
      .send({ confirmationName: bar.name });
    db.prepare("UPDATE bars SET deleted_at = NULL WHERE id = ?").run(barId);

    expect((await whoIs(tablet)).status).toBe(401);
  });
});
