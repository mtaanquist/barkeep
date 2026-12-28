import fs from "fs";
import path from "path";
import { pathToFileURL } from "node:url";

import { openDatabase, closeDatabase } from "../db/index.js";
import { DB_PATH, UPLOADS_DIR, readPhotoBucket } from "../config.js";
import {
  BucketStorage,
  FolderStorage,
  type PhotoStorage,
} from "../photoStorage.js";
import { prepareStoredPhotos } from "../uploads.js";
import type { Db } from "../db/queries.js";

// Moving to a bucket: copies the photos already in the folder across, so the
// menu still has them once the bar starts with S3_BUCKET set.

const USAGE = `Copy the drink photos in UPLOADS_DIR into the bucket set by S3_BUCKET.

  npm run copy-photos

Safe to run again: photos already in the bucket are skipped. Nothing in the
folder is removed, so keep it until the bar is running from the bucket.`;

export interface CopyResult {
  copied: string[];
  skipped: string[];
}

/** Copies every photo from the folder into the bucket, skipping ones there. */
export async function copyPhotos({
  db,
  from,
  to,
}: {
  db: Db;
  from: FolderStorage;
  to: PhotoStorage;
}): Promise<CopyResult> {
  // Shrink and convert first, the way the bar does on start, so only
  // photos ready to show end up in the bucket.
  await prepareStoredPhotos({ db, photos: from });

  const result: CopyResult = { copied: [], skipped: [] };
  for (const { name } of await from.list()) {
    if (name.startsWith(".")) continue;
    if (await to.has(name)) {
      result.skipped.push(name);
      continue;
    }
    await to.save(name, path.join(from.dir, name));
    result.copied.push(name);
  }
  return result;
}

async function main(argv: string[]): Promise<number> {
  if (argv.includes("--help") || argv.includes("-h")) {
    console.log(USAGE);
    return 0;
  }

  const bucket = readPhotoBucket();
  if (!bucket) {
    console.error("S3_BUCKET is not set, so there is nowhere to copy to.");
    console.error(`\n${USAGE}`);
    return 1;
  }
  if (!fs.existsSync(UPLOADS_DIR)) {
    console.error(`There is no photos folder at ${UPLOADS_DIR}.`);
    return 1;
  }

  const db = openDatabase(DB_PATH);
  try {
    const to = new BucketStorage(bucket);
    const { copied, skipped } = await copyPhotos({
      db,
      from: new FolderStorage(UPLOADS_DIR),
      to,
    });
    console.log(
      `Copied ${copied.length} photo(s) to ${to.description}. ${skipped.length} were already there.`
    );
    return 0;
  } finally {
    closeDatabase(db);
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  main(process.argv.slice(2))
    .then((code) => process.exit(code))
    .catch((error: unknown) => {
      console.error(error instanceof Error ? error.message : error);
      process.exit(1);
    });
}
