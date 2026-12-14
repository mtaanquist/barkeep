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

const THIS_ONE = "2026-12-14-give-every-bar-a-guest-token.sql";

afterAll(cleanUpTempDirs);

describe("giving every bar its own QR link", () => {
  /**
   * Two bars as they stood before: one never rotated, so it still has no
   * token, and one whose host already made a new link.
   */
  const barsBefore = (): Db => {
    const before = makeTempDir();
    for (const file of fs.readdirSync(MIGRATIONS_DIR)) {
      if (file.endsWith(".sql") && file < THIS_ONE) {
        fs.copyFileSync(
          path.join(MIGRATIONS_DIR, file),
          path.join(before, file)
        );
      }
    }

    const db = makeEmptyDatabase();
    runMigrations(db, { migrationsDir: before });

    const insert = db.prepare(
      `INSERT INTO bars (name, bartender_password_hash, guest_password_hash, guest_token)
       VALUES (?, 'x', 'y', ?)`
    );
    insert.run("Never Rotated", null);
    insert.run("Also Never", "");
    insert.run("Already Rotated", "kept-as-it-is");
    return db;
  };

  const tokens = (db: Db): Record<string, string | null> =>
    Object.fromEntries(
      (
        db.prepare("SELECT name, guest_token FROM bars").all() as {
          name: string;
          guest_token: string | null;
        }[]
      ).map((row) => [row.name, row.guest_token])
    );

  it("fills in a random link for bars that had none, and keeps the rest", () => {
    const db = barsBefore();

    expect(runMigrations(db)).toContain(THIS_ONE);

    const after = tokens(db);
    expect(after["Never Rotated"]).toMatch(/^[0-9a-f]{48}$/);
    expect(after["Also Never"]).toMatch(/^[0-9a-f]{48}$/);
    expect(after["Never Rotated"]).not.toBe(after["Also Never"]);
    expect(after["Already Rotated"]).toBe("kept-as-it-is");
  });

  it("is safe to start twice", () => {
    const db = barsBefore();
    runMigrations(db);
    const first = tokens(db);

    expect(runMigrations(db)).toEqual([]);
    expect(tokens(db)).toEqual(first);
  });
});
