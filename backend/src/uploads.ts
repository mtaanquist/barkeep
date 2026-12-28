// Every read, write and delete of a drink photo goes through this file, so
// nothing else needs to know the photos are files in a folder. Keeping them
// somewhere else later (#117) means changing this file, not the routes.

import fs from "fs";
import path from "path";
import { randomUUID } from "node:crypto";
import express, { type RequestHandler } from "express";
import multer from "multer";
import type { ZipArchive } from "archiver";

import { all } from "./db/queries.js";
import type { Db } from "./db/queries.js";
import { HttpError } from "./http.js";
import {
  extensionFor,
  isAllowedImageType,
  preparePhoto,
  sniffImageFile,
  type AllowedImageType,
} from "./images.js";

const UPLOAD_PREFIX = "/uploads/";

const MAX_PHOTO_BYTES = 5 * 1024 * 1024;

/** True for photos we store ourselves, as opposed to a web address. */
export function isStoredPhoto(imageUrl: unknown): imageUrl is string {
  return typeof imageUrl === "string" && imageUrl.startsWith(UPLOAD_PREFIX);
}

interface PhotoStore {
  db: Db;
  uploadsDir: string;
}

/** Where a stored photo is on disk. Only ever inside the photos folder. */
function fileFor(uploadsDir: string, imageUrl: string): string {
  return path.join(uploadsDir, path.basename(imageUrl));
}

/** True when a photo we store is really there. */
export function photoExists(uploadsDir: string, imageUrl: string): boolean {
  return fs.existsSync(fileFor(uploadsDir, imageUrl));
}

/**
 * Serves the photos at /uploads, from the same address as everything else so
 * the stored /uploads/... names just work.
 */
export function servePhotos(uploadsDir: string): RequestHandler {
  fs.mkdirSync(uploadsDir, { recursive: true });
  return express.static(uploadsDir, {
    maxAge: "7d",
    fallthrough: false,
    // Serve the file as exactly the type its extension says, so a browser
    // won't sniff a stored file into something it can run.
    setHeaders: (res) => res.setHeader("X-Content-Type-Options", "nosniff"),
  });
}

/**
 * Takes in the "image" field of an upload. Anyone allowed to upload has to be
 * checked before this runs, so an unsigned request can't drop files here.
 */
export function receivePhoto(uploadsDir: string): RequestHandler {
  return multer({
    storage: multer.diskStorage({
      destination(_req, _file, cb) {
        fs.mkdirSync(uploadsDir, { recursive: true });
        cb(null, uploadsDir);
      },
      filename(_req, file, cb) {
        // The extension comes from the type we accepted, not the name the
        // browser sent, so a "photo.svg" can't be served back as an SVG.
        // Random, so a photo not yet on any menu can't be found by guessing.
        const ext = extensionFor(file.mimetype as AllowedImageType);
        cb(null, `drink-${randomUUID()}${ext}`);
      },
    }),
    limits: { fileSize: MAX_PHOTO_BYTES },
    fileFilter(_req, file, cb) {
      // Raster pictures only. SVG and everything else is turned away, because
      // an SVG served from our own address could run script in a guest's page.
      if (isAllowedImageType(file.mimetype)) {
        cb(null, true);
      } else {
        cb(new Error("Only image files are allowed!"));
      }
    },
  }).single("image");
}

/**
 * Checks a photo that has just arrived and gets it ready to show. Gives back
 * the name to store on the drink. Anything that isn't a picture we accept is
 * removed again, not left for the sweep to find a day later.
 */
export async function keepUploadedPhoto(filePath: string): Promise<string> {
  // The upload filter trusted the browser's label; this checks the bytes
  // really are one of the pictures we accept.
  if (!sniffImageFile(filePath)) {
    fs.unlinkSync(filePath);
    throw HttpError.badRequest("Only image files are allowed.");
  }

  // A photo off a phone is far bigger than anything here shows it at, and a
  // menu of them is what made the bar slow to open. This also settles it into
  // the one format we keep, which may change the name.
  let settled: string | null;
  try {
    settled = await preparePhoto(filePath);
  } catch (error) {
    fs.unlinkSync(filePath);

    // Worth saying which, because "not a picture" and "too big to open" send
    // whoever is fixing it looking in different places, and anything else
    // here is the server's fault, not the photo's.
    const why = error instanceof Error ? error.message : String(error);

    if (/pixel limit/i.test(why)) {
      throw HttpError.badRequest(
        "That picture is too large to open. Please use a smaller one."
      );
    }

    if (/unsupported|corrupt|bad|header|magic/i.test(why)) {
      throw HttpError.badRequest("Only image files are allowed.");
    }

    console.error("Could not prepare an uploaded photo:", error);
    throw error;
  }

  if (settled && settled !== filePath) fs.unlinkSync(filePath);

  return `${UPLOAD_PREFIX}${path.basename(settled ?? filePath)}`;
}

/** How many photos there are, for the note in a data download. */
export function countPhotos(uploadsDir: string): number {
  try {
    return fs
      .readdirSync(uploadsDir, { withFileTypes: true })
      .filter((entry) => entry.isFile() && !entry.name.startsWith("."))
      .length;
  } catch {
    return 0;
  }
}

/** Puts every photo into a data download, under the given folder name. */
export function addPhotosTo(
  archive: ZipArchive,
  uploadsDir: string,
  folder: string
): void {
  archive.directory(uploadsDir, folder);
}

/**
 * Puts back one photo from a data download. The file has to be a picture we
 * accept, under the extension that picture is kept as, or it is left out:
 * anything else served from our own address could run in a guest's page.
 * Gives back whether it was kept.
 */
export function restorePhoto(
  uploadsDir: string,
  name: string,
  filePath: string
): boolean {
  const plainName = /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name);
  const type = plainName ? sniffImageFile(filePath) : null;

  if (!type || path.extname(name).toLowerCase() !== extensionFor(type)) {
    fs.rmSync(filePath, { force: true });
    return false;
  }

  // Copied rather than moved: the photos folder is usually a different disk
  // from the scratch folder, and a move cannot cross between them. Written
  // under a passing name first, so a guest never gets half a photo.
  fs.mkdirSync(uploadsDir, { recursive: true });
  const destination = fileFor(uploadsDir, name);
  fs.copyFileSync(filePath, `${destination}.part`);
  fs.renameSync(`${destination}.part`, destination);
  fs.rmSync(filePath, { force: true });
  return true;
}

/**
 * Deletes a photo, unless some other drink is still using it. Only ever
 * touches files inside the photos folder.
 */
export function deletePhotoIfUnused(
  { db, uploadsDir }: PhotoStore,
  imageUrl: unknown,
  { exceptDrinkId = null }: { exceptDrinkId?: number | null } = {}
): boolean {
  if (!isStoredPhoto(imageUrl)) return false;

  const stillUsed = db
    .prepare(
      `SELECT 1 FROM drinks
       WHERE image_url = ? AND (? IS NULL OR id != ?)
       LIMIT 1`
    )
    .get(imageUrl, exceptDrinkId, exceptDrinkId);

  if (stillUsed) return false;

  const filePath = fileFor(uploadsDir, imageUrl);
  if (!fs.existsSync(filePath)) return false;

  fs.unlinkSync(filePath);
  return true;
}

/**
 * Brings photos already on disk up to how we keep them now. Names the ones it
 * changed. Safe to run again, and one bad file does not stop the rest.
 *
 * Changing the format changes the name, so the drinks are pointed at the new
 * file before the old one goes — a crash part way through leaves every drink
 * pointing at a photo that is really there. More than one can share a photo.
 */
export async function prepareStoredPhotos({
  db,
  uploadsDir,
}: PhotoStore): Promise<string[]> {
  if (!fs.existsSync(uploadsDir)) return [];

  const prepared: string[] = [];

  for (const name of fs.readdirSync(uploadsDir)) {
    const filePath = path.join(uploadsDir, name);

    try {
      if (!fs.statSync(filePath).isFile()) continue;

      const settled = await preparePhoto(filePath);
      if (!settled) continue;

      const newName = path.basename(settled);
      if (newName !== name) {
        db.prepare("UPDATE drinks SET image_url = ? WHERE image_url = ?").run(
          `${UPLOAD_PREFIX}${newName}`,
          `${UPLOAD_PREFIX}${name}`
        );
        // Last, so nothing ever points at a photo that has gone.
        fs.unlinkSync(filePath);
      }

      prepared.push(name);
    } catch (error) {
      console.error(`Could not prepare ${name}:`, error);
    }
  }

  return prepared;
}

/**
 * Removes photos no drink refers to. A photo is uploaded before the drink is
 * saved, so anything recent is left alone in case someone is still filling in
 * the form.
 */
export function sweepUnusedPhotos({
  db,
  uploadsDir,
  minimumAgeMs = 24 * 60 * 60 * 1000,
  now = Date.now(),
}: PhotoStore & { minimumAgeMs?: number; now?: number }): string[] {
  if (!fs.existsSync(uploadsDir)) return [];

  const inUse = new Set(
    all<{ image_url: string | null }>(
      db,
      "SELECT DISTINCT image_url FROM drinks WHERE image_url IS NOT NULL"
    )
      .map((row) => row.image_url)
      .filter(isStoredPhoto)
      .map((url) => path.basename(url))
  );

  const removed: string[] = [];

  for (const name of fs.readdirSync(uploadsDir)) {
    if (inUse.has(name)) continue;

    const filePath = path.join(uploadsDir, name);
    const stats = fs.statSync(filePath);
    if (!stats.isFile()) continue;
    if (now - stats.mtimeMs < minimumAgeMs) continue;

    fs.unlinkSync(filePath);
    removed.push(name);
  }

  return removed;
}
