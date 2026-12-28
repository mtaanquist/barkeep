import Database from "better-sqlite3";
import fs from "fs";
import os from "os";
import path from "path";
import { pipeline } from "stream/promises";
import { Transform } from "stream";
import yauzl from "yauzl";

import type { RestoreResult } from "../../shared/types.js";
import { HttpError } from "./http.js";
import { one, type Db } from "./db/queries.js";
import { openDatabase } from "./db/index.js";
import { newestMigration } from "./db/migrate.js";
import { restorePhoto } from "./uploads.js";
import type { PhotoStorage } from "./photoStorage.js";

// Reads back the zip that the operator panel's download makes, and puts it in
// place of what the bar has now. The data from before is saved beside the
// database first, so a restore of the wrong file can be undone.

const MAX_MANIFEST_BYTES = 64 * 1024;
const MAX_DATABASE_BYTES = 2 * 1024 * 1024 * 1024;
// Well over the 5MB upload limit, for photos kept before they were shrunk.
const MAX_PHOTO_BYTES = 25 * 1024 * 1024;

/** The tables that describe the app, not the bar, and stay as they are. */
const LEFT_ALONE = new Set(["migrations", "sqlite_sequence"]);

export interface RestoreOptions {
  db: Db;
  photos: PhotoStorage;
  /** The uploaded zip. Left for the caller to remove. */
  zipPath: string;
  /** Where the change files are. Tests point this at their own. */
  migrationsDir?: string;
  now?: Date;
}

const notABackup = (): HttpError =>
  HttpError.badRequest(
    "That file is not a Barkeep copy. Use a file from Download a copy.",
    "not_a_backup"
  );

/** One restore at a time for each database, or two could land on top of each other. */
const busy = new WeakSet<Db>();

interface Unpacked {
  manifest: Record<string, unknown>;
  databasePath: string;
  photos: { name: string; filePath: string }[];
  photosSkipped: number;
}

/** Copies one entry out to a file, stopping if it runs past the limit. */
function extract(
  zip: yauzl.ZipFile,
  entry: yauzl.Entry,
  destination: string,
  limit: number
): Promise<void> {
  return new Promise((resolve, reject) => {
    zip.openReadStream(entry, (error, stream) => {
      if (error) return reject(error);

      // The size in the zip's index is checked by the reader, but a cap here
      // means a lying file can't fill the disk before that check catches up.
      let seen = 0;
      const cap = new Transform({
        transform(chunk: Buffer, _encoding, done) {
          seen += chunk.length;
          if (seen > limit) done(new Error("entry too large"));
          else done(null, chunk);
        },
      });

      pipeline(stream, cap, fs.createWriteStream(destination)).then(
        resolve,
        reject
      );
    });
  });
}

/** Takes the parts we know out of the zip into a scratch folder. */
function unpack(zipPath: string, workDir: string): Promise<Unpacked> {
  const photoDir = path.join(workDir, "photos");
  fs.mkdirSync(photoDir);

  return new Promise((resolve, reject) => {
    yauzl.open(zipPath, { lazyEntries: true }, (openError, zip) => {
      if (openError) return reject(notABackup());

      let manifest: Record<string, unknown> | null = null;
      let databasePath: string | null = null;
      const photos: Unpacked["photos"] = [];
      let photosSkipped = 0;

      const fail = (error: unknown): void => {
        zip.close();
        reject(error);
      };

      zip.on("error", () => fail(notABackup()));
      zip.on("end", () => {
        if (!manifest || !databasePath) return reject(notABackup());
        resolve({ manifest, databasePath, photos, photosSkipped });
      });

      zip.on("entry", (entry: yauzl.Entry) => {
        const name = entry.fileName;
        const next = (): void => zip.readEntry();

        if (name.endsWith("/")) return next();

        if (name === "manifest.json") {
          if (entry.uncompressedSize > MAX_MANIFEST_BYTES) return fail(notABackup());
          const target = path.join(workDir, "manifest.json");
          extract(zip, entry, target, MAX_MANIFEST_BYTES)
            .then(() => {
              const parsed: unknown = JSON.parse(fs.readFileSync(target, "utf8"));
              if (typeof parsed !== "object" || parsed === null) throw notABackup();
              manifest = parsed as Record<string, unknown>;
              next();
            })
            .catch(() => fail(notABackup()));
          return;
        }

        if (name === "data/bar.db") {
          if (entry.uncompressedSize > MAX_DATABASE_BYTES) {
            return fail(HttpError.badRequest("The database in that file is too large."));
          }
          const target = path.join(workDir, "bar.db");
          extract(zip, entry, target, MAX_DATABASE_BYTES)
            .then(() => {
              databasePath = target;
              next();
            })
            .catch(() => fail(notABackup()));
          return;
        }

        // Photos sit loose in one folder. Anything deeper, or oversized, is
        // not something the download makes.
        const photo = /^uploads\/([^/]+)$/.exec(name)?.[1];
        if (photo !== undefined) {
          if (entry.uncompressedSize > MAX_PHOTO_BYTES) {
            photosSkipped += 1;
            return next();
          }
          const target = path.join(photoDir, String(photos.length));
          extract(zip, entry, target, MAX_PHOTO_BYTES)
            .then(() => {
              photos.push({ name: photo, filePath: target });
              next();
            })
            .catch(() => fail(notABackup()));
          return;
        }

        next();
      });

      zip.readEntry();
    });
  });
}

/**
 * Checks the database in the copy is one of ours and not from a newer app,
 * then brings it up to date in its scratch folder. The live database is not
 * touched by any of this.
 */
function prepareIncoming(
  databasePath: string,
  manifest: Record<string, unknown>,
  migrationsDir: string | undefined
): void {
  let newestInCopy: string | null;

  try {
    const copy = new Database(databasePath, { readonly: true, fileMustExist: true });
    try {
      const ok = copy.pragma("quick_check", { simple: true });
      const hasTables =
        one<{ n: number }>(
          copy,
          `SELECT COUNT(*) AS n FROM sqlite_master
           WHERE type = 'table' AND name IN ('bars', 'migrations')`
        )?.n === 2;
      if (ok !== "ok" || !hasTables) throw notABackup();

      newestInCopy =
        one<{ name: string | null }>(copy, "SELECT MAX(name) AS name FROM migrations")
          ?.name ?? null;
    } finally {
      copy.close();
    }
  } catch (error) {
    if (error instanceof HttpError) throw error;
    throw notABackup();
  }

  // Checked against the database itself as well as the note, since the note
  // is only what the download said at the time.
  const noted =
    typeof manifest["lastMigration"] === "string" ? manifest["lastMigration"] : null;
  const known = newestMigration(migrationsDir);
  const newest = [noted, newestInCopy].filter((n): n is string => !!n).sort().at(-1);

  if (known && newest && newest > known) {
    throw HttpError.conflict(
      "That copy was made by a newer version of Barkeep. Update this one first, then restore.",
      "backup_too_new"
    );
  }

  // An older copy gets the same updates the bar would get on start.
  try {
    const copy = openDatabase(databasePath);
    copy.close();
  } catch (error) {
    console.error("Could not bring the restored copy up to date:", error);
    throw HttpError.badRequest(
      "That copy could not be brought up to date, so nothing was changed.",
      "backup_unreadable"
    );
  }
}

const quoted = (name: string): string => `"${name.replace(/"/g, '""')}"`;

function columnsOf(db: Db, schema: "main" | "incoming", table: string): string[] {
  return (
    db.prepare(`PRAGMA ${schema}.table_info(${quoted(table)})`).all() as {
      name: string;
    }[]
  ).map((column) => column.name);
}

/**
 * Swaps the bar's data for the copy's, in one go. The open database stays
 * open, so nothing else in the app has to know it happened, and if any part
 * fails the whole thing is undone.
 */
function swapIn(db: Db, databasePath: string, now: number): void {
  db.prepare("ATTACH DATABASE ? AS incoming").run(databasePath);

  try {
    const tables = (
      db
        .prepare(
          `SELECT name FROM main.sqlite_master
           WHERE type = 'table' AND name NOT LIKE 'sqlite_%'`
        )
        .all() as { name: string }[]
    )
      .map((row) => row.name)
      .filter((name) => !LEFT_ALONE.has(name));

    const plan = tables.map((table) => {
      const columns = columnsOf(db, "main", table);
      const available = new Set(columnsOf(db, "incoming", table));
      if (!columns.every((column) => available.has(column))) {
        throw HttpError.badRequest(
          "That copy does not match this version of Barkeep, so nothing was changed.",
          "backup_unreadable"
        );
      }
      return { table, columns: columns.map(quoted).join(", ") };
    });

    const hasSequence = (schema: string): boolean =>
      !!db
        .prepare(
          `SELECT 1 FROM ${schema}.sqlite_master WHERE name = 'sqlite_sequence'`
        )
        .get();

    db.transaction(() => {
      // Tables are filled in the order they were made, which need not put a
      // table before the ones pointing at it. Links are checked at the end.
      db.pragma("defer_foreign_keys = ON");

      // Everything out first: removing a bar also removes its drinks, so
      // clearing after filling would take the new rows with it.
      for (const { table } of plan) db.exec(`DELETE FROM main.${quoted(table)}`);
      for (const { table, columns } of plan) {
        db.exec(
          `INSERT INTO main.${quoted(table)} (${columns})
           SELECT ${columns} FROM incoming.${quoted(table)}`
        );
      }

      // So new rows keep numbering on from where the copy left off.
      if (hasSequence("main") && hasSequence("incoming")) {
        db.exec("DELETE FROM main.sqlite_sequence");
        db.exec(
          "INSERT INTO main.sqlite_sequence (name, seq) SELECT name, seq FROM incoming.sqlite_sequence"
        );
      }

      // A cookie from before names a bar by number, and that number may mean
      // a different bar now. Everyone signs in again.
      db.prepare(
        "UPDATE bars SET bartender_sessions_from = ?, guest_sessions_from = ?"
      ).run(now, now);
    })();
  } finally {
    db.exec("DETACH DATABASE incoming");
  }
}

/**
 * A name for the data from before, down to the second and never one already
 * there, so a second restore can't write over what the first one saved.
 */
function savedName(dir: string, now: Date): string {
  const stamp = now.toISOString().slice(0, 19).replace(/:/g, "-");
  for (let n = 1; ; n += 1) {
    const name = `before-restore-${stamp}${n > 1 ? `-${n}` : ""}.db`;
    if (!fs.existsSync(path.join(dir, name))) return name;
  }
}

/** Puts a data download back in place of the bar's current data. */
export async function restoreFromExport({
  db,
  photos: photoStorage,
  zipPath,
  migrationsDir,
  now = new Date(),
}: RestoreOptions): Promise<RestoreResult> {
  if (busy.has(db)) {
    throw HttpError.conflict("A restore is already running.", "restore_running");
  }
  busy.add(db);

  const workDir = await fs.promises.mkdtemp(
    path.join(os.tmpdir(), "barkeep-restore-")
  );

  try {
    const unpacked = await unpack(zipPath, workDir);
    if (unpacked.manifest["app"] !== "barkeep") throw notABackup();

    prepareIncoming(unpacked.databasePath, unpacked.manifest, migrationsDir);

    // The data as it is now, kept beside the database in case this was the
    // wrong file. Named like a download, so it is easy to tell which is which.
    const savedAs = savedName(path.dirname(db.name), now);
    await db.backup(path.join(path.dirname(db.name), savedAs));

    // Photos first. They are only ever added, so if the database part then
    // fails, the bar is as it was with a few unused photos the daily tidy-up
    // clears.
    let photos = 0;
    let photosSkipped = unpacked.photosSkipped;
    for (const { name, filePath } of unpacked.photos) {
      if (await restorePhoto(photoStorage, name, filePath)) photos += 1;
      else photosSkipped += 1;
    }

    try {
      swapIn(db, unpacked.databasePath, now.getTime());
    } catch (error) {
      if (error instanceof HttpError) throw error;
      console.error("Could not put the restored copy in place:", error);
      throw HttpError.badRequest(
        "That copy could not be put in place, so nothing was changed.",
        "backup_unreadable"
      );
    }

    const counts = one<{ bars: number; orders: number }>(
      db,
      "SELECT (SELECT COUNT(*) FROM bars) AS bars, (SELECT COUNT(*) FROM orders) AS orders"
    );

    return {
      bars: counts?.bars ?? 0,
      orders: counts?.orders ?? 0,
      photos,
      photosSkipped,
      savedAs,
    };
  } finally {
    busy.delete(db);
    await fs.promises.rm(workDir, { recursive: true, force: true });
  }
}
