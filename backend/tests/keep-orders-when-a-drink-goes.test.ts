import { describe, it, expect, beforeEach, afterAll, vi } from "vitest";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import request from "supertest";
import type { Express } from "express";

import { runMigrations } from "../src/db/migrate.js";
import {
  makeTestApp,
  makeEmptyDatabase,
  makeTempDir,
  cleanUpTempDirs,
  seedBar,
  sessionCookie,
} from "./helpers.js";
import type { Db } from "../src/db/queries.js";

afterAll(cleanUpTempDirs);

const MIGRATIONS_DIR = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "../src/db/migrations"
);

const THIS_ONE = "2026-12-15-keep-orders-when-a-drink-goes.sql";

describe("deleting a drink", () => {
  let app: Express;
  let db: Db;
  let barId: number;
  let drinkId: number;

  beforeEach(() => {
    ({ app, db } = makeTestApp());
    ({ barId, drinkId } = seedBar(db));
    app.locals.realtime = { announce: vi.fn(), broadcast: vi.fn() };
  });

  const order = (status: string) =>
    db
      .prepare(
        `INSERT INTO orders (bar_id, customer_name, drink_id, drink_title, status)
         VALUES (?, 'Ada', ?, 'Negroni', ?)`
      )
      .run(barId, drinkId, status);

  it("keeps the orders for it, open and finished, by name", async () => {
    order("new");
    order("completed");

    await request(app)
      .delete(`/api/drinks/${drinkId}`)
      .set("Cookie", sessionCookie({ barId, role: "bartender" }))
      .expect(200);

    const queue = await request(app)
      .get(`/api/orders/bar/${barId}`)
      .set("Cookie", sessionCookie({ barId, role: "bartender" }));

    expect(queue.status).toBe(200);
    expect(queue.body).toHaveLength(2);
    for (const kept of queue.body) {
      expect(kept.drink_id).toBeNull();
      expect(kept.drink_title).toBe("Negroni");
    }

    // Ada's page still finds the drink she is waiting for.
    const waiting = await request(app)
      .get(`/api/orders/bar/${barId}/customer/Ada`)
      .set("Cookie", sessionCookie({ barId, role: "guest", name: "Ada" }));
    expect(waiting.body).toMatchObject({ status: "new", drink_title: "Negroni" });
  });

  it("lets an open order for it still be made and handed over", async () => {
    const { lastInsertRowid } = order("new");

    await request(app)
      .delete(`/api/drinks/${drinkId}`)
      .set("Cookie", sessionCookie({ barId, role: "bartender" }))
      .expect(200);

    const res = await request(app)
      .patch(`/api/orders/${lastInsertRowid}/status`)
      .set("Cookie", sessionCookie({ barId, role: "bartender" }))
      .send({ status: "accepted" });

    expect(res.status).toBe(200);
    expect(res.body.status).toBe("accepted");
  });

  it("still lets removing a whole bar take its orders with it", () => {
    order("completed");

    db.prepare("DELETE FROM bars WHERE id = ?").run(barId);

    expect(db.prepare("SELECT COUNT(*) AS n FROM orders").get()).toEqual({ n: 0 });
  });
});

describe("the migration that keeps orders, on a database with a party in it", () => {
  const aBarInUse = (): Db => {
    const before = makeTempDir();
    for (const file of fs.readdirSync(MIGRATIONS_DIR)) {
      if (file.endsWith(".sql") && file !== THIS_ONE) {
        fs.copyFileSync(path.join(MIGRATIONS_DIR, file), path.join(before, file));
      }
    }

    const db = makeEmptyDatabase();
    runMigrations(db, { migrationsDir: before });

    const { barId, drinkId } = seedBar(db);
    const add = db.prepare(
      `INSERT INTO orders (id, bar_id, customer_name, drink_id, drink_title, status, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    );
    add.run(1, barId, "Ada", drinkId, "Negroni", "completed", "2026-12-01 20:00:00", "2026-12-01 20:05:00");
    add.run(2, barId, "Bo", drinkId, "Negroni", "new", "2026-12-14 21:00:00", "2026-12-14 21:00:00");
    // Gaps in the numbering, as real ones have after deletes.
    add.run(40, barId, "Cai", drinkId, "Negroni", "ready", "2026-12-14 21:10:00", "2026-12-14 21:12:00");

    // Left behind at some point with the checks off: a drink and a bar that
    // are no longer there.
    db.pragma("foreign_keys = OFF");
    add.run(41, barId, "Dag", 999, "Old Fashioned", "completed", "2026-11-01 20:00:00", "2026-11-01 20:00:00");
    add.run(42, 999, "Eli", drinkId, "Negroni", "completed", "2026-11-01 20:00:00", "2026-11-01 20:00:00");
    db.pragma("foreign_keys = ON");

    return db;
  };

  const rows = (db: Db) =>
    db.prepare("SELECT * FROM orders ORDER BY id").all() as Record<string, unknown>[];

  it("keeps every order as it was, numbers and times included", () => {
    const db = aBarInUse();
    const before = rows(db).filter((row) => row["id"] !== 42);

    expect(runMigrations(db)).toEqual([THIS_ONE]);

    const after = rows(db);
    expect(after).toEqual(
      before.map((row) => (row["id"] === 41 ? { ...row, drink_id: null } : row))
    );
  });

  it("then lets a drink go without its orders", () => {
    const db = aBarInUse();
    runMigrations(db);

    db.prepare("DELETE FROM drinks").run();

    const after = rows(db);
    expect(after).toHaveLength(4);
    expect(after.every((row) => row["drink_id"] === null)).toBe(true);
  });

  it("never hands out a number an earlier order had", () => {
    const db = aBarInUse();
    runMigrations(db);

    const { lastInsertRowid } = db
      .prepare(
        `INSERT INTO orders (bar_id, customer_name, drink_id, drink_title)
         VALUES (1, 'Fie', 1, 'Negroni')`
      )
      .run();

    expect(Number(lastInsertRowid)).toBe(43);
  });

  it("keeps the lookups that make the queue quick", () => {
    const db = aBarInUse();
    runMigrations(db);

    const names = (
      db.prepare("PRAGMA index_list(orders)").all() as { name: string }[]
    ).map((index) => index.name);

    expect(names).toEqual(
      expect.arrayContaining(["idx_orders_bar_status", "idx_orders_created_at"])
    );
    expect(db.pragma("foreign_key_check")).toEqual([]);
  });

  it("is safe to start twice", () => {
    const db = aBarInUse();
    runMigrations(db);
    expect(runMigrations(db)).toEqual([]);
  });
});
