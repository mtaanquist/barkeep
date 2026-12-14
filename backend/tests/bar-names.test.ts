import { describe, it, expect, beforeEach, afterAll } from "vitest";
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
  operatorCookie,
  sessionCookie,
} from "./helpers.js";
import type { Db } from "../src/db/queries.js";

afterAll(cleanUpTempDirs);

const MIGRATIONS_DIR = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "../src/db/migrations"
);

const THIS_ONE = "2026-12-14-one-live-bar-per-name.sql";

const PASSWORD = "back-of-house";

const newBar = (name: string) => ({
  name,
  bartenderPassword: "shaker",
  guestPassword: "gin",
});

describe("one live bar per name", () => {
  let app: Express;
  let db: Db;

  beforeEach(() => {
    ({ app, db } = makeTestApp({ operatorPassword: PASSWORD }));
  });

  const create = (name: string) =>
    request(app).post("/api/bars").send(newBar(name));

  const names = () =>
    (db.prepare("SELECT name FROM bars WHERE deleted_at IS NULL").all() as {
      name: string;
    }[]).map((row) => row.name);

  it("lets only one of two bars made at the same moment have the name", async () => {
    // Both get past the early check while the other is still hashing.
    const [first, second] = await Promise.all([
      create("Fredagsbar"),
      create("Fredagsbar"),
    ]);

    expect([first.status, second.status].sort()).toEqual([201, 409]);
    expect(names()).toEqual(["Fredagsbar"]);
  });

  it("treats a name in different capitals as the same name", async () => {
    await create("Fredagsbar").expect(201);

    const res = await create("fredagsbar");

    expect(res.status).toBe(409);
    expect(res.body.code).toBe("bar_name_taken");
  });

  it("won't rename a bar to a name another bar has", async () => {
    await create("Fredagsbar").expect(201);
    const other = await create("Lørdagsbar").expect(201);

    const res = await request(app)
      .put(`/api/bars/${other.body.id}`)
      .set("Cookie", sessionCookie({ barId: other.body.id, role: "bartender" }))
      .send({ name: "Fredagsbar" });

    expect(res.status).toBe(409);
    expect(res.body.code).toBe("bar_name_taken");
    expect(names().sort()).toEqual(["Fredagsbar", "Lørdagsbar"]);
  });

  it("lets a bar keep its own name when other settings are saved", async () => {
    const bar = await create("Fredagsbar").expect(201);

    await request(app)
      .put(`/api/bars/${bar.body.id}`)
      .set("Cookie", sessionCookie({ barId: bar.body.id, role: "bartender" }))
      .send({ name: "Fredagsbar", skipApproval: true })
      .expect(200);
  });

  it("frees the name of a retired bar, and won't restore it over the new one", async () => {
    const old = await create("Fredagsbar").expect(201);

    await request(app)
      .delete(`/api/operator/bars/${old.body.id}`)
      .set("Cookie", operatorCookie())
      .send({ confirmationName: "Fredagsbar" })
      .expect(200);

    await create("Fredagsbar").expect(201);

    const restore = await request(app)
      .post(`/api/operator/bars/${old.body.id}/restore`)
      .set("Cookie", operatorCookie());

    expect(restore.status).toBe(409);
    expect(restore.body.code).toBe("bar_name_taken");
    expect(names()).toEqual(["Fredagsbar"]);
  });
});

describe("the bar name migration, on a database that already has clashes", () => {
  const aDatabaseWithClashes = (): Db => {
    const before = makeTempDir();
    for (const file of fs.readdirSync(MIGRATIONS_DIR)) {
      if (file.endsWith(".sql") && file !== THIS_ONE) {
        fs.copyFileSync(path.join(MIGRATIONS_DIR, file), path.join(before, file));
      }
    }

    const db = makeEmptyDatabase();
    runMigrations(db, { migrationsDir: before });

    const add = db.prepare(
      `INSERT INTO bars (name, bartender_password_hash, guest_password_hash, deleted_at)
       VALUES (?, 'x', 'y', ?)`
    );
    add.run("Fredagsbar", null); // 1, keeps its name
    add.run("Fredagsbar", null); // 2
    add.run("FREDAGSBAR", null); // 3
    add.run("Fredagsbar", "2026-12-01 10:00:00"); // 4, retired, left alone
    add.run("Lørdagsbar", null); // 5, no clash
    return db;
  };

  const nameOf = (db: Db, id: number) =>
    (db.prepare("SELECT name FROM bars WHERE id = ?").get(id) as { name: string })
      .name;

  it("keeps the oldest bar's name and numbers the rest", () => {
    const db = aDatabaseWithClashes();

    expect(runMigrations(db)).toEqual([THIS_ONE]);

    expect(nameOf(db, 1)).toBe("Fredagsbar");
    expect(nameOf(db, 2)).toBe("Fredagsbar (2)");
    expect(nameOf(db, 3)).toBe("FREDAGSBAR (3)");
    expect(nameOf(db, 4)).toBe("Fredagsbar");
    expect(nameOf(db, 5)).toBe("Lørdagsbar");
  });

  it("then holds the line", () => {
    const db = aDatabaseWithClashes();
    runMigrations(db);

    expect(() =>
      db
        .prepare(
          `INSERT INTO bars (name, bartender_password_hash, guest_password_hash)
           VALUES ('fredagsbar', 'x', 'y')`
        )
        .run()
    ).toThrow(/UNIQUE/);
  });

  it("is safe to start twice", () => {
    const db = aDatabaseWithClashes();
    runMigrations(db);
    expect(runMigrations(db)).toEqual([]);
  });
});
