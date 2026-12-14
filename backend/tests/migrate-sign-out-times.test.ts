import { describe, it, expect, afterAll } from "vitest";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";

import { runMigrations } from "../src/db/migrate.js";
import {
  makeEmptyDatabase,
  makeTempDir,
  cleanUpTempDirs,
} from "./helpers.js";
import type { Db } from "../src/db/queries.js";

const MIGRATIONS_DIR = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "../src/db/migrations"
);

const THIS_ONE = "2026-12-14-add-sign-out-times.sql";

afterAll(cleanUpTempDirs);

describe("the sign-out times migration, on a database with a party in it", () => {
  const aBarInUse = (): Db => {
    const before = makeTempDir();
    for (const file of fs.readdirSync(MIGRATIONS_DIR)) {
      if (file.endsWith(".sql") && file < THIS_ONE) {
        fs.copyFileSync(path.join(MIGRATIONS_DIR, file), path.join(before, file));
      }
    }

    const db = makeEmptyDatabase();
    runMigrations(db, { migrationsDir: before });

    db.prepare(
      `INSERT INTO bars (name, bartender_password_hash, guest_password_hash, guest_token)
       VALUES ('Hos Astrid', 'hash-a', 'hash-b', 'token')`
    ).run();
    db.prepare(
      "INSERT INTO guest_accounts (bar_id, name, password_hash) VALUES (1, 'Ada', 'hash-c')"
    ).run();
    return db;
  };

  // Empty means nobody has been signed out, so the upgrade signs out no one.
  it("adds the times empty, leaving everything else as it was", () => {
    const db = aBarInUse();

    expect(runMigrations(db)).toContain(THIS_ONE);

    const bar = db.prepare("SELECT * FROM bars WHERE id = 1").get() as Record<string, unknown>;
    expect(bar.bartender_sessions_from).toBeNull();
    expect(bar.guest_sessions_from).toBeNull();
    expect(bar.name).toBe("Hos Astrid");
    expect(bar.guest_token).toBe("token");

    const account = db
      .prepare("SELECT * FROM guest_accounts WHERE id = 1")
      .get() as Record<string, unknown>;
    expect(account.sessions_from).toBeNull();
    expect(account.password_hash).toBe("hash-c");
  });

  it("is safe to start twice", () => {
    const db = aBarInUse();
    runMigrations(db);
    expect(runMigrations(db)).toEqual([]);
  });
});
