import fs from "fs";
import os from "os";
import path from "path";
import Database from "better-sqlite3";
import type { Express } from "express";
import { Readable } from "stream";
import type { S3Client } from "@aws-sdk/client-s3";

import { openDatabase } from "../src/db/index.js";
import { createApp } from "../src/app.js";
import { signSession } from "../src/auth/session.js";
import { signOperator } from "../src/auth/operator.js";
import type { Db } from "../src/db/queries.js";
import { BucketStorage, type PhotoStorage } from "../src/photoStorage.js";
import type { UserType } from "../../shared/types.js";

const tempDirs: string[] = [];

/** A scratch folder that gets cleaned up after the test file finishes. */
export function makeTempDir(prefix = "barkeep-test-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

export function cleanUpTempDirs(): void {
  while (tempDirs.length) {
    fs.rmSync(tempDirs.pop() as string, { recursive: true, force: true });
  }
}

/** A fresh, fully migrated database in its own folder. */
export function makeTestDatabase(): Db {
  return openDatabase(path.join(makeTempDir(), "bar.db"));
}

/** A database with no tables at all, for testing the migration steps. */
export function makeEmptyDatabase(): Db {
  const db = new Database(path.join(makeTempDir(), "bar.db"));
  db.pragma("foreign_keys = ON");
  return db;
}

export interface TestApp {
  app: Express;
  db: Db;
  uploadsDir: string;
}

/** The app, wired to a throwaway database and uploads folder. */
export function makeTestApp({
  operatorPassword,
  photos,
}: { operatorPassword?: string; photos?: PhotoStorage } = {}): TestApp {
  const db = makeTestDatabase();
  const uploadsDir = makeTempDir("barkeep-uploads-");
  // Pointed at a folder with no web pages in it, so the tests only ever see
  // the API and never the single-page-app catch-all.
  const frontendDir = makeTempDir("barkeep-frontend-");

  return {
    app: createApp({
      db,
      uploadsDir,
      frontendDir,
      operatorPassword,
      ...(photos ? { photos } : {}),
    }),
    db,
    uploadsDir,
  };
}

export interface SeededBar {
  barId: number;
  drinkId: number;
}

/** A bar with one drink, since most things need something to order. */
export function seedBar(db: Db, { name = "Test Bar" } = {}): SeededBar {
  const bar = db
    .prepare(
      `INSERT INTO bars (name, bartender_password_hash, guest_password_hash)
       VALUES (?, 'x', 'y')`
    )
    .run(name);
  const barId = Number(bar.lastInsertRowid);

  const drink = db
    .prepare(
      "INSERT INTO drinks (bar_id, title, recipe) VALUES (?, 'Negroni', 'gin, campari, vermouth')"
    )
    .run(barId);

  return { barId, drinkId: Number(drink.lastInsertRowid) };
}

/**
 * A Cookie header carrying a signed session, so a test can act as a bartender
 * or a guest without going through a password.
 */
export function sessionCookie(session: {
  barId: number;
  role: UserType;
  name?: string;
  authenticated?: boolean;
}): string {
  return `session=${signSession(session)}`;
}

/** A Cookie header carrying a signed operator session. */
export function operatorCookie(): string {
  return `operator=${signOperator()}`;
}

export interface FakeBucket {
  photos: BucketStorage;
  /** What is in the bucket, by key. */
  objects: Map<string, { body: Buffer; modifiedAt: Date; type?: string }>;
  /** Every request the bar made, by its kind, e.g. "GetObjectCommand". */
  requests: string[];
}

/**
 * A bucket held in memory, standing in for a storage provider. It answers the
 * handful of requests the bar makes the way a real one does, missing photos
 * included.
 */
export function fakeBucket({ prefix }: { prefix?: string } = {}): FakeBucket {
  const objects: FakeBucket["objects"] = new Map();
  const requests: string[] = [];

  const missing = (): Error =>
    Object.assign(new Error("The specified key does not exist."), {
      name: "NoSuchKey",
      $metadata: { httpStatusCode: 404 },
    });

  const client = {
    async send(command: { constructor: { name: string }; input: Record<string, unknown> }) {
      const kind = command.constructor.name;
      requests.push(kind);
      const key = String(command.input["Key"] ?? "");

      switch (kind) {
        case "PutObjectCommand": {
          const type = command.input["ContentType"];
          objects.set(key, {
            body: Buffer.from(command.input["Body"] as Buffer),
            modifiedAt: new Date(),
            ...(typeof type === "string" ? { type } : {}),
          });
          return {};
        }
        case "HeadObjectCommand":
          if (!objects.has(key)) throw missing();
          return {};
        case "GetObjectCommand": {
          const object = objects.get(key);
          if (!object) throw missing();
          return { Body: Readable.from([object.body]) };
        }
        case "DeleteObjectCommand":
          objects.delete(key);
          return {};
        case "ListObjectsV2Command": {
          const start = String(command.input["Prefix"] ?? "");
          return {
            Contents: [...objects.entries()]
              .filter(([name]) => name.startsWith(start))
              .map(([Key, object]) => ({ Key, LastModified: object.modifiedAt })),
            IsTruncated: false,
          };
        }
        default:
          throw new Error(`The fake bucket does not know ${kind}`);
      }
    },
  } as unknown as S3Client;

  const photos = new BucketStorage(
    {
      bucket: "barkeep-test",
      region: "us-east-1",
      accessKeyId: "test",
      secretAccessKey: "test",
      prefix,
    },
    client
  );

  return { photos, objects, requests };
}
