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

afterAll(cleanUpTempDirs);

// The bartender's screens say these in the bar's language, which only works
// if each one carries its tag. Without one, a Danish bar is shown English.
describe("what a bartender can run into is tagged", () => {
  let app: Express;
  let db: Db;
  let barId: number;
  let drinkId: number;

  beforeEach(() => {
    ({ app, db } = makeTestApp());
    ({ barId, drinkId } = seedBar(db));
  });

  const asBartender = () => sessionCookie({ barId, role: "bartender" });

  it("a category that already exists, or still has drinks", async () => {
    const made = await request(app)
      .post("/api/categories")
      .set("Cookie", asBartender())
      .send({ barId, name: "Sour" });
    expect(made.status).toBe(201);

    const twice = await request(app)
      .post("/api/categories")
      .set("Cookie", asBartender())
      .send({ barId, name: "Sour" });
    expect(twice.body.code).toBe("category_exists");

    db.prepare("UPDATE drinks SET category_id = ? WHERE id = ?").run(
      made.body.id,
      drinkId
    );
    const gone = await request(app)
      .delete(`/api/categories/${made.body.id}`)
      .set("Cookie", asBartender())
      .send({ barId });
    expect(gone.body.code).toBe("category_in_use");
  });

  it("an ingredient that already exists", async () => {
    const add = () =>
      request(app)
        .post("/api/ingredients")
        .set("Cookie", asBartender())
        .send({ name: "Campari" });

    await add();
    expect((await add()).body.code).toBe("ingredient_exists");
  });

  it("an order another screen already moved on, or removed", async () => {
    const { lastInsertRowid } = db
      .prepare(
        "INSERT INTO orders (bar_id, customer_name, drink_id, drink_title, status) VALUES (?, 'Ada', ?, 'Negroni', 'ready')"
      )
      .run(barId, drinkId);

    const moved = await request(app)
      .patch(`/api/orders/${lastInsertRowid}/status`)
      .set("Cookie", asBartender())
      .send({ status: "accepted" });
    expect(moved.body.code).toBe("order_moved_on");

    const missing = await request(app)
      .patch("/api/orders/999/status")
      .set("Cookie", asBartender())
      .send({ status: "accepted" });
    expect(missing.status).toBe(404);
    expect(missing.body.code).toBe("already_gone");
  });
});
