// Read on a clock far from UTC, so hours and days stored in UTC can't pass for
// local ones by accident. Set before anything reads the time.
const ZONE = "Etc/GMT-14";
const previousZone = process.env["TZ"];
process.env["TZ"] = ZONE;

import { describe, it, expect, beforeEach, afterAll } from "vitest";
import request from "supertest";
import type { Express } from "express";

import {
  makeTestApp,
  cleanUpTempDirs,
  seedBar,
  sessionCookie,
} from "./helpers.js";
import type { Db } from "../src/db/queries.js";

afterAll(() => {
  cleanUpTempDirs();
  if (previousZone === undefined) delete process.env["TZ"];
  else process.env["TZ"] = previousZone;
});

const HOUR = 60 * 60 * 1000;

/** How SQLite writes datetime('now'): UTC, without the T and the Z. */
const asStored = (when: Date): string =>
  when.toISOString().slice(0, 19).replace("T", " ");

describe("order statistics on the bar's own clock", () => {
  let app: Express;
  let db: Db;
  let barId: number;
  let drinkId: number;

  beforeEach(() => {
    ({ app, db } = makeTestApp());
    ({ barId, drinkId } = seedBar(db));
  });

  const orderAt = (when: Date): void => {
    db.prepare(
      `INSERT INTO orders (bar_id, customer_name, drink_id, drink_title, status, created_at, updated_at)
       VALUES (?, 'Ada', ?, 'Negroni', 'completed', ?, ?)`
    ).run(barId, drinkId, asStored(when), asStored(when));
  };

  const asBartender = () => sessionCookie({ barId, role: "bartender" });

  const analytics = () =>
    request(app)
      .get(`/api/orders/bar/${barId}/analytics`)
      .set("Cookie", asBartender());

  const dashboard = () =>
    request(app)
      .get(`/api/bars/${barId}/dashboard`)
      .set("Cookie", asBartender());

  it("is actually running on a clock far from UTC", () => {
    expect(new Date().getTimezoneOffset()).toBe(-14 * 60);
  });

  it("counts today's orders from local midnight, not UTC midnight", async () => {
    const now = Date.now();
    const times = Array.from(
      { length: 48 },
      (_, n) => new Date(now - n * HOUR - 60_000)
    );
    times.forEach(orderAt);

    const today = new Date().toDateString();
    const expected = times.filter((t) => t.toDateString() === today).length;

    const fromAnalytics = await analytics();
    expect(fromAnalytics.status).toBe(200);
    expect(fromAnalytics.body.ordersToday).toBe(expected);

    const fromDashboard = await dashboard();
    expect(fromDashboard.status).toBe(200);
    expect(fromDashboard.body.stats.todayOrders).toBe(expected);
  });

  it("shows the busiest hour as the bar's clock read it", async () => {
    const busy = new Date(Date.now() - 2 * HOUR);
    for (let i = 0; i < 3; i += 1) orderAt(busy);
    orderAt(new Date(Date.now() - 6 * HOUR));

    const res = await analytics();

    const hour = String(busy.getHours()).padStart(2, "0");
    expect(res.body.peakHours[0]).toEqual({ hour: `${hour}:00`, count: 3 });
  });

  it("gives an average on the first day instead of nothing", async () => {
    for (let i = 0; i < 3; i += 1) orderAt(new Date(Date.now() - HOUR));

    const res = await analytics();

    expect(res.body.averageOrdersPerDay).toBe(3);
  });

  it("counts part days as part days", async () => {
    // 30 orders, the first 1.9 days ago: about 15.8 a day, not 30.
    orderAt(new Date(Date.now() - 1.9 * 24 * HOUR));
    for (let i = 0; i < 29; i += 1) orderAt(new Date(Date.now() - HOUR));

    const res = await analytics();

    expect(res.body.averageOrdersPerDay).toBeCloseTo(30 / 1.9, 0);
  });
});
