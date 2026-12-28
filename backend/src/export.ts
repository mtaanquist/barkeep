import { ZipArchive } from "archiver";
import fs from "fs";
import os from "os";
import path from "path";
import { finished } from "stream/promises";
import type { Response } from "express";

import { one, type Db } from "./db/queries.js";
import { addPhotosTo, countPhotos } from "./uploads.js";
import type { PhotoStorage } from "./photoStorage.js";

export interface ExportOptions {
  db: Db;
  photos: PhotoStorage;
  /** Drink photos are the bulk of the size, so they are asked for. */
  includeUploads: boolean;
}

/** What the copy is called when it lands in a downloads folder. */
export function exportName(now: Date = new Date()): string {
  const pad = (value: number): string => String(value).padStart(2, "0");
  const stamp = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(
    now.getDate()
  )}-${pad(now.getHours())}${pad(now.getMinutes())}`;
  return `barkeep-${stamp}.zip`;
}

/** A few lines in the archive saying what it is and when it was taken. */
async function describe(
  db: Db,
  photos: PhotoStorage,
  includeUploads: boolean
): Promise<Record<string, unknown>> {
  const lastMigration = one<{ name: string }>(
    db,
    "SELECT name FROM migrations ORDER BY name DESC LIMIT 1"
  );
  const counts = one<{ bars: number; orders: number }>(
    db,
    "SELECT (SELECT COUNT(*) FROM bars) AS bars, (SELECT COUNT(*) FROM orders) AS orders"
  );

  return {
    app: "barkeep",
    takenAt: new Date().toISOString(),
    database: "data/bar.db",
    lastMigration: lastMigration?.name ?? null,
    bars: counts?.bars ?? 0,
    orders: counts?.orders ?? 0,
    photos: await countPhotos(photos),
    photosIncluded: includeUploads,
  };
}

/**
 * Streams a copy of the bar's data to the browser as one zip file.
 *
 * Only named files go in. The folder holding the database also holds the key
 * that signs sign-in cookies, which must never leave the machine.
 */
export async function streamExport(
  { db, photos, includeUploads }: ExportOptions,
  res: Response
): Promise<void> {
  const workDir = await fs.promises.mkdtemp(
    path.join(os.tmpdir(), "barkeep-export-")
  );

  try {
    // Counted before the copy is taken, so a bar that is still serving can
    // only ever make the archive hold more than the note claims. A note that
    // promised more than the file has would be the worse way round.
    const manifest = await describe(db, photos, includeUploads);

    // A plain file copy would miss whatever is still in the write-ahead log,
    // so let SQLite settle it into one file for us.
    const snapshot = path.join(workDir, "bar.db");
    await db.backup(snapshot);

    // Nothing is sent until the copy worked, so a failure up to here can still
    // be answered with an ordinary error.
    res.setHeader("Content-Type", "application/zip");
    res.setHeader(
      "Content-Disposition",
      `attachment; filename="${exportName()}"`
    );

    const archive = new ZipArchive({ zlib: { level: 6 } });

    // Once bytes are flowing there is no way to send an error instead, so a
    // failure here drops the connection rather than finish a broken file.
    const giveUp = (error: unknown): void => {
      if (res.destroyed) return;
      console.error("Export failed:", error);
      res.destroy();
    };
    archive.on("error", giveUp);
    res.on("close", () => {
      if (!res.writableEnded) archive.abort();
    });

    archive.pipe(res);
    archive.append(JSON.stringify(manifest, null, 2), {
      name: "manifest.json",
    });
    archive.file(snapshot, { name: "data/bar.db" });
    const browserGone = finished(res).catch(() => undefined);
    // From a bucket the photos arrive one by one, and the download can be
    // cancelled while they do.
    if (includeUploads) {
      await Promise.race([
        addPhotosTo(archive, photos, "uploads").catch(giveUp),
        browserGone,
      ]);
    }
    if (res.destroyed) return;

    // A download cancelled part way stops the archive, and a stopped archive
    // never finishes. So also stop waiting once the browser has gone, or the
    // copy of the database below would never be cleaned up.
    const done = archive.finalize().catch(giveUp);
    await Promise.race([done, browserGone]);
  } finally {
    await fs.promises.rm(workDir, { recursive: true, force: true });
  }
}
