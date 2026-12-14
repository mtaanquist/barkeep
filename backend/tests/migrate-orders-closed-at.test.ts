import { describe, it, expect, afterAll } from "vitest";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";

import { runMigrations } from "../src/db/migrate.js";
import { makeEmptyDatabase, makeTempDir, cleanUpTempDirs } from "./helpers.js";
import type { Db } from "../src/db/queries.js";

const MIGRATIONS_DIR = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "../src/db/migrations"
);

const THIS_ONE = "2026-12-14-remember-when-orders-closed.sql";

afterAll(cleanUpTempDirs);

// A bar closed with the switch before the upgrade has no time recorded. It
// must still reopen when the bartender arrives at the next party.
describe("the orders-closed time migration, on a bar closed last night", () => {
  const aClosedBar = (): Db => {
    const before = makeTempDir();
    for (const file of fs.readdirSync(MIGRATIONS_DIR)) {
      if (file.endsWith(".sql") && file < THIS_ONE) {
        fs.copyFileSync(path.join(MIGRATIONS_DIR, file), path.join(before, file));
      }
    }

    const db = makeEmptyDatabase();
    runMigrations(db, { migrationsDir: before });
    db.prepare(
      `INSERT INTO bars (name, bartender_password_hash, guest_password_hash, guest_token, orders_closed)
       VALUES ('Hos Astrid', 'hash-a', 'hash-b', 'token', 1)`
    ).run();
    return db;
  };

  it("adds the time empty and keeps the bar closed", () => {
    const db = aClosedBar();

    expect(runMigrations(db)).toContain(THIS_ONE);

    const bar = db.prepare("SELECT * FROM bars WHERE id = 1").get() as Record<string, unknown>;
    expect(bar.orders_closed_at).toBeNull();
    expect(bar.orders_closed).toBe(1);
    expect(bar.name).toBe("Hos Astrid");
  });
});
