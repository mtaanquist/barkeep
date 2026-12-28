import { describe, it, expect, beforeEach, afterAll } from "vitest";
import type { Express } from "express";
import request from "supertest";
import AdmZip from "adm-zip";
import sharp from "sharp";
import fs from "fs";
import path from "path";

import type { Db } from "../src/db/queries.js";
import { readPhotoBucket } from "../src/config.js";
import { FolderStorage } from "../src/photoStorage.js";
import {
  prepareStoredPhotos,
  sweepUnusedPhotos,
} from "../src/uploads.js";
import { copyPhotos } from "../src/cli/copy-photos.js";
import {
  cleanUpTempDirs,
  fakeBucket,
  makeTempDir,
  makeTestApp,
  makeTestDatabase,
  operatorCookie,
  seedBar,
  sessionCookie,
  type FakeBucket,
} from "./helpers.js";

afterAll(cleanUpTempDirs);

const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64"
);

const A_DAY = 24 * 60 * 60 * 1000;

describe("photos kept in a bucket", () => {
  let app: Express;
  let db: Db;
  let uploadsDir: string;
  let bucket: FakeBucket;
  let barId: number;

  beforeEach(() => {
    bucket = fakeBucket({ prefix: "barkeep" });
    ({ app, db, uploadsDir } = makeTestApp({
      photos: bucket.photos,
      operatorPassword: "back-of-house",
    }));
    ({ barId } = seedBar(db));
  });

  const asBartender = () => sessionCookie({ barId, role: "bartender" });

  const uploadPhoto = async () => {
    const res = await request(app)
      .post("/api/drinks/upload-image")
      .set("Cookie", asBartender())
      .attach("image", PNG, { filename: "drink.png", contentType: "image/png" });
    expect(res.status).toBe(200);
    return res.body as { imageUrl: string; filename: string };
  };

  const createDrink = (imageUrl: string, title = "Negroni") =>
    request(app)
      .post("/api/drinks")
      .set("Cookie", asBartender())
      .send({ title, recipe: "gin", imageUrl });

  const putInBucket = (name: string, body: Buffer, ageMs = 0) =>
    bucket.objects.set(`barkeep/${name}`, {
      body,
      modifiedAt: new Date(Date.now() - ageMs),
    });

  it("sends an upload to the bucket and leaves nothing in the folder", async () => {
    const photo = await uploadPhoto();

    expect(photo.imageUrl).toBe(`/uploads/${photo.filename}`);
    expect(bucket.objects.has(`barkeep/${photo.filename}`)).toBe(true);
    expect(fs.readdirSync(uploadsDir)).toEqual([]);
    expect(fs.readdirSync(bucket.photos.incomingDir)).not.toContain(
      photo.filename
    );
  });

  it("serves a photo from the bucket at its usual address", async () => {
    const photo = await uploadPhoto();

    const res = await request(app).get(photo.imageUrl);

    expect(res.status).toBe(200);
    expect(res.headers["content-type"]).toBe("image/webp");
    expect(res.headers["x-content-type-options"]).toBe("nosniff");
    expect(res.headers["cache-control"]).toMatch(/max-age=\d+/);
    expect(Buffer.from(res.body as Buffer)).toEqual(
      bucket.objects.get(`barkeep/${photo.filename}`)?.body
    );
  });

  it("answers a missing photo with not found", async () => {
    const res = await request(app).get("/uploads/drink-gone.webp");
    expect(res.status).toBe(404);
  });

  it("removes the old photo from the bucket when a drink gets a new one", async () => {
    const first = await uploadPhoto();
    const drink = await createDrink(first.imageUrl);
    const second = await uploadPhoto();

    await request(app)
      .put(`/api/drinks/${drink.body.id}`)
      .set("Cookie", asBartender())
      .send({ imageUrl: second.imageUrl });

    expect(bucket.objects.has(`barkeep/${first.filename}`)).toBe(false);
    expect(bucket.objects.has(`barkeep/${second.filename}`)).toBe(true);
  });

  it("keeps a photo another drink still uses when one is deleted", async () => {
    const photo = await uploadPhoto();
    const one = await createDrink(photo.imageUrl, "First");
    await createDrink(photo.imageUrl, "Second");

    await request(app)
      .delete(`/api/drinks/${one.body.id}`)
      .set("Cookie", asBartender());

    expect(bucket.objects.has(`barkeep/${photo.filename}`)).toBe(true);
  });

  it("saves a new drink without a photo the bucket doesn't have", async () => {
    const res = await createDrink("/uploads/drink-renamed-since.png");

    expect(res.status).toBe(201);
    expect(res.body.image_url).toBeNull();
  });

  it("sweeps old photos nothing uses, and leaves the rest", async () => {
    putInBucket("drink-orphan.webp", PNG, 2 * A_DAY);
    putInBucket("drink-just-uploaded.webp", PNG);
    putInBucket("drink-in-use.webp", PNG, 90 * A_DAY);
    db.prepare(
      "INSERT INTO drinks (bar_id, title, recipe, image_url) VALUES (?, 'Old', 'gin', '/uploads/drink-in-use.webp')"
    ).run(barId);

    const removed = await sweepUnusedPhotos({ db, photos: bucket.photos });

    expect(removed).toEqual(["drink-orphan.webp"]);
    expect([...bucket.objects.keys()].sort()).toEqual([
      "barkeep/drink-in-use.webp",
      "barkeep/drink-just-uploaded.webp",
    ]);
  });

  it("leaves other things in the bucket outside its own folder alone", async () => {
    bucket.objects.set("someone-else/drink-old.webp", {
      body: PNG,
      modifiedAt: new Date(Date.now() - 90 * A_DAY),
    });

    await sweepUnusedPhotos({ db, photos: bucket.photos });

    expect(bucket.objects.has("someone-else/drink-old.webp")).toBe(true);
  });

  it("converts an old photo in the bucket on start and points the drink at it", async () => {
    const big = await sharp({
      create: { width: 2400, height: 1600, channels: 3, background: "#c33" },
    })
      .jpeg()
      .toBuffer();
    putInBucket("drink-old.jpg", big);
    db.prepare(
      "INSERT INTO drinks (bar_id, title, recipe, image_url) VALUES (?, 'Old', 'gin', '/uploads/drink-old.jpg')"
    ).run(barId);

    const prepared = await prepareStoredPhotos({ db, photos: bucket.photos });

    expect(prepared).toEqual(["drink-old.jpg"]);
    expect(bucket.objects.has("barkeep/drink-old.jpg")).toBe(false);
    const settled = bucket.objects.get("barkeep/drink-old.webp");
    expect(settled).toBeDefined();
    const shape = await sharp(settled?.body).metadata();
    expect(shape.format).toBe("webp");
    expect(Math.max(shape.width ?? 0, shape.height ?? 0)).toBe(1600);
    const drink = db
      .prepare("SELECT image_url FROM drinks WHERE title = 'Old'")
      .get() as { image_url: string };
    expect(drink.image_url).toBe("/uploads/drink-old.webp");
  });

  it("does not fetch every photo on each start", async () => {
    putInBucket("drink-ready.webp", PNG);
    bucket.requests.length = 0;

    expect(await prepareStoredPhotos({ db, photos: bucket.photos })).toEqual([]);
    expect(bucket.requests).not.toContain("GetObjectCommand");
  });

  it("puts photos from the bucket into a data download", async () => {
    putInBucket("drink-a.webp", Buffer.from("first photo"));
    putInBucket("drink-b.webp", Buffer.from("second photo"));

    const res = await request(app)
      .get("/api/operator/export?uploads=1")
      .set("Cookie", operatorCookie())
      .buffer(true)
      .parse((response, callback) => {
        const chunks: Buffer[] = [];
        response.on("data", (chunk: Buffer) => chunks.push(chunk));
        response.on("end", () => callback(null, Buffer.concat(chunks)));
      });

    expect(res.status).toBe(200);
    const zip = new AdmZip(res.body as Buffer);
    expect(zip.readAsText("uploads/drink-a.webp")).toBe("first photo");
    expect(zip.readAsText("uploads/drink-b.webp")).toBe("second photo");
    const manifest = JSON.parse(zip.readAsText("manifest.json")) as Record<
      string,
      unknown
    >;
    expect(manifest["photos"]).toBe(2);
  });
});

describe("copying the photos folder into a bucket", () => {
  it("copies each photo once and leaves the folder as it was", async () => {
    const db = makeTestDatabase();
    const folder = makeTempDir("barkeep-uploads-");
    const ready = await sharp({
      create: { width: 10, height: 10, channels: 3, background: "#000" },
    })
      .webp()
      .toBuffer();
    fs.writeFileSync(path.join(folder, "drink-a.webp"), ready);
    fs.writeFileSync(path.join(folder, "drink-b.webp"), ready);
    const bucket = fakeBucket();
    const from = new FolderStorage(folder);

    const first = await copyPhotos({ db, from, to: bucket.photos });
    const again = await copyPhotos({ db, from, to: bucket.photos });

    expect(first.copied.sort()).toEqual(["drink-a.webp", "drink-b.webp"]);
    expect(again.copied).toEqual([]);
    expect(again.skipped.sort()).toEqual(["drink-a.webp", "drink-b.webp"]);
    expect(fs.readdirSync(folder).sort()).toEqual([
      "drink-a.webp",
      "drink-b.webp",
    ]);
  });
});

describe("the bucket settings", () => {
  it("keeps photos in the folder unless a bucket is named", () => {
    expect(readPhotoBucket({})).toBeNull();
  });

  it("refuses a bucket with no keys, rather than quietly use the folder", () => {
    expect(() => readPhotoBucket({ S3_BUCKET: "drinks" })).toThrow(
      /S3_ACCESS_KEY_ID/
    );
  });

  it("reads a full setup", () => {
    expect(
      readPhotoBucket({
        S3_BUCKET: "drinks",
        S3_ENDPOINT: "https://fsn1.your-objectstorage.com",
        S3_REGION: "fsn1",
        S3_ACCESS_KEY_ID: "key",
        S3_SECRET_ACCESS_KEY: "secret",
      })
    ).toMatchObject({ bucket: "drinks", region: "fsn1" });
  });
});
