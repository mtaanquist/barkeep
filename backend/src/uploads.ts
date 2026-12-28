// Every read, write and delete of a drink photo goes through this file, so
// nothing else needs to know where the photos are kept. That is a folder on
// this machine or a bucket at a storage provider; see photoStorage.ts.

import fs from "fs";
import path from "path";
import { once } from "events";
import { randomUUID } from "node:crypto";
import { type RequestHandler } from "express";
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
import {
  FolderStorage,
  plainName,
  type PhotoStorage,
} from "./photoStorage.js";

const UPLOAD_PREFIX = "/uploads/";

const MAX_PHOTO_BYTES = 5 * 1024 * 1024;

/** True for photos we store ourselves, as opposed to a web address. */
export function isStoredPhoto(imageUrl: unknown): imageUrl is string {
  return typeof imageUrl === "string" && imageUrl.startsWith(UPLOAD_PREFIX);
}

interface PhotoStore {
  db: Db;
  photos: PhotoStorage;
}

/** True when a photo we store is really there. */
export function photoExists(
  photos: PhotoStorage,
  imageUrl: string
): Promise<boolean> {
  return photos.has(plainName(imageUrl));
}

/**
 * Serves the photos at /uploads, from the same address as everything else so
 * the stored /uploads/... names just work.
 */
export function servePhotos(photos: PhotoStorage): RequestHandler {
  return photos.serve();
}

/**
 * Takes in the "image" field of an upload. Anyone allowed to upload has to be
 * checked before this runs, so an unsigned request can't drop files here.
 */
export function receivePhoto(photos: PhotoStorage): RequestHandler {
  const incomingDir = photos.incomingDir;
  return multer({
    storage: multer.diskStorage({
      destination(_req, _file, cb) {
        fs.mkdirSync(incomingDir, { recursive: true });
        cb(null, incomingDir);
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
export async function keepUploadedPhoto(
  photos: PhotoStorage,
  filePath: string
): Promise<string> {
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

  const ready = settled ?? filePath;
  const name = path.basename(ready);

  try {
    await photos.save(name, ready);
  } finally {
    // In a bucket the copy here was only on its way through.
    if (!(photos instanceof FolderStorage)) fs.rmSync(ready, { force: true });
  }

  return `${UPLOAD_PREFIX}${name}`;
}

/** How many photos there are, for the note in a data download. */
export async function countPhotos(photos: PhotoStorage): Promise<number> {
  try {
    return (await photos.list()).filter((photo) => !photo.name.startsWith("."))
      .length;
  } catch {
    return 0;
  }
}

/**
 * Puts every photo into a data download, under the given folder name. From a
 * bucket they are fetched one at a time, so a large menu is never all held in
 * memory at once.
 */
export async function addPhotosTo(
  archive: ZipArchive,
  photos: PhotoStorage,
  folder: string
): Promise<void> {
  if (photos instanceof FolderStorage) {
    if (fs.existsSync(photos.dir)) archive.directory(photos.dir, folder);
    return;
  }

  for (const { name } of await photos.list()) {
    if (name.startsWith(".")) continue;
    const body = await photos.open(name);
    if (!body) continue;
    const added = once(archive, "entry");
    archive.append(body, { name: `${folder}/${name}` });
    await added;
  }
}

/**
 * Puts back one photo from a data download. The file has to be a picture we
 * accept, under the extension that picture is kept as, or it is left out:
 * anything else served from our own address could run in a guest's page.
 * Gives back whether it was kept.
 */
export async function restorePhoto(
  photos: PhotoStorage,
  name: string,
  filePath: string
): Promise<boolean> {
  const simpleName = /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name);
  const type = simpleName ? sniffImageFile(filePath) : null;

  try {
    if (!type || path.extname(name).toLowerCase() !== extensionFor(type)) {
      return false;
    }
    await photos.save(name, filePath);
    return true;
  } finally {
    fs.rmSync(filePath, { force: true });
  }
}

/**
 * Deletes a photo, unless some other drink is still using it. Only ever
 * touches stored photos, never anything else.
 */
export async function deletePhotoIfUnused(
  { db, photos }: PhotoStore,
  imageUrl: unknown,
  { exceptDrinkId = null }: { exceptDrinkId?: number | null } = {}
): Promise<boolean> {
  if (!isStoredPhoto(imageUrl)) return false;

  const stillUsed = db
    .prepare(
      `SELECT 1 FROM drinks
       WHERE image_url = ? AND (? IS NULL OR id != ?)
       LIMIT 1`
    )
    .get(imageUrl, exceptDrinkId, exceptDrinkId);

  if (stillUsed) return false;

  return photos.remove(plainName(imageUrl));
}

/**
 * Whether the catch-up below needs to look at a photo. In the folder it looks
 * at every one, as it always has. In a bucket only at ones not yet WebP: each
 * look means fetching the whole photo, and everything that reaches a bucket
 * has already been prepared on the way in.
 */
function worthPreparing(photos: PhotoStorage, name: string): boolean {
  if (name.startsWith(".")) return photos instanceof FolderStorage;
  return photos instanceof FolderStorage || !name.endsWith(".webp");
}

/**
 * Brings stored photos up to how we keep them now. Names the ones it changed.
 * Safe to run again, and one bad photo does not stop the rest.
 *
 * Changing the format changes the name, so the drinks are pointed at the new
 * photo before the old one goes — a crash part way through leaves every drink
 * pointing at a photo that is really there. More than one can share a photo.
 */
export async function prepareStoredPhotos({
  db,
  photos,
}: PhotoStore): Promise<string[]> {
  const prepared: string[] = [];

  for (const { name } of await photos.list()) {
    if (!worthPreparing(photos, name)) continue;

    try {
      const changed = await photos.withLocalFile(name, async (filePath) => {
        const settled = await preparePhoto(filePath);
        if (!settled) return false;

        const newName = path.basename(settled);
        // Two photos whose names differ only by their type would otherwise
        // settle on the same name and quietly destroy each other.
        if (newName !== name && !(photos instanceof FolderStorage)) {
          if (await photos.has(newName)) {
            throw new Error(`${newName} is already taken`);
          }
        }

        await photos.save(newName, settled);

        if (newName !== name) {
          db.prepare("UPDATE drinks SET image_url = ? WHERE image_url = ?").run(
            `${UPLOAD_PREFIX}${newName}`,
            `${UPLOAD_PREFIX}${name}`
          );
          // Last, so nothing ever points at a photo that has gone.
          await photos.remove(name);
        }
        return true;
      });

      if (changed) prepared.push(name);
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
export async function sweepUnusedPhotos({
  db,
  photos,
  minimumAgeMs = 24 * 60 * 60 * 1000,
  now = Date.now(),
}: PhotoStore & { minimumAgeMs?: number; now?: number }): Promise<string[]> {
  const inUse = new Set(
    all<{ image_url: string | null }>(
      db,
      "SELECT DISTINCT image_url FROM drinks WHERE image_url IS NOT NULL"
    )
      .map((row) => row.image_url)
      .filter(isStoredPhoto)
      .map((url) => plainName(url))
  );

  const removed: string[] = [];

  for (const { name, modifiedAt } of await photos.list()) {
    if (inUse.has(name)) continue;
    if (now - modifiedAt < minimumAgeMs) continue;

    await photos.remove(name);
    removed.push(name);
  }

  return removed;
}
