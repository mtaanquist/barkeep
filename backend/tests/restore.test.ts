import { describe, it, expect, beforeEach, afterAll } from "vitest";
import request from "supertest";
import AdmZip from "adm-zip";
import Database from "better-sqlite3";
import fs from "fs";
import path from "path";
import type { Express } from "express";

import {
  makeTempDir,
  makeTestApp,
  makeEmptyDatabase,
  cleanUpTempDirs,
  seedBar,
  operatorCookie,
  fakeBucket,
} from "./helpers.js";
import { runMigrations } from "../src/db/migrate.js";
import { signSession } from "../src/auth/session.js";
import type { Db } from "../src/db/queries.js";

afterAll(cleanUpTempDirs);

const PASSWORD = "back-of-house";
const MIGRATIONS_DIR = path.join(import.meta.dirname, "../src/db/migrations");

// Enough of a JPEG for the photo check, which reads the first bytes.
const A_PHOTO = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0x10, 0x4a, 0x46]);

async function download(app: Express, { uploads = false } = {}): Promise<AdmZip> {
  const res = await request(app)
    .get(`/api/operator/export${uploads ? "?uploads=1" : ""}`)
    .set("Cookie", operatorCookie())
    .buffer(true)
    .parse((response, callback) => {
      const chunks: Buffer[] = [];
      response.on("data", (chunk: Buffer) => chunks.push(chunk));
      response.on("end", () => callback(null, Buffer.concat(chunks)));
    });
  expect(res.status).toBe(200);
  return new AdmZip(res.body as Buffer);
}

function restore(app: Express, zip: Buffer, cookie = operatorCookie()) {
  return request(app)
    .post("/api/operator/restore")
    .set("Cookie", cookie)
    .attach("backup", zip, "barkeep.zip");
}

const barNames = (db: Db): string[] =>
  (db.prepare("SELECT name FROM bars ORDER BY id").all() as { name: string }[]).map(
    (row) => row.name
  );

/** A zip shaped like a download, around a database file on disk. */
function zipAround(dbFile: string, manifest: Record<string, unknown> = {}): Buffer {
  const zip = new AdmZip();
  zip.addFile(
    "manifest.json",
    Buffer.from(JSON.stringify({ app: "barkeep", ...manifest }))
  );
  zip.addFile("data/bar.db", fs.readFileSync(dbFile));
  return zip.toBuffer();
}

describe("restoring from a downloaded copy", () => {
  let source: ReturnType<typeof makeTestApp>;
  let target: ReturnType<typeof makeTestApp>;

  beforeEach(() => {
    source = makeTestApp({ operatorPassword: PASSWORD });
    const { drinkId } = seedBar(source.db, { name: "The Spotted Cow" });
    source.db
      .prepare(
        "INSERT INTO orders (bar_id, customer_name, drink_id, drink_title) SELECT id, 'Ada', ?, 'Negroni' FROM bars"
      )
      .run(drinkId);

    target = makeTestApp({ operatorPassword: PASSWORD });
    seedBar(target.db, { name: "Something Else" });
  });

  it("turns away anyone who is not signed in as the operator", async () => {
    const zip = (await download(source.app)).toBuffer();
    const res = await request(target.app)
      .post("/api/operator/restore")
      .attach("backup", zip, "barkeep.zip");

    expect(res.status).toBe(401);
    expect(barNames(target.db)).toEqual(["Something Else"]);
  });

  it("puts the copy's bars and orders in place of what was there", async () => {
    const zip = (await download(source.app)).toBuffer();

    const res = await restore(target.app, zip);

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ bars: 1, orders: 1, photos: 0 });
    expect(barNames(target.db)).toEqual(["The Spotted Cow"]);
  });

  it("keeps the data from before beside the database", async () => {
    const zip = (await download(source.app)).toBuffer();

    const res = await restore(target.app, zip);

    const saved = path.join(path.dirname(target.db.name), res.body.savedAs as string);
    const before = new Database(saved, { readonly: true });
    const names = (before.prepare("SELECT name FROM bars").all() as { name: string }[])
      .map((row) => row.name);
    before.close();
    expect(names).toEqual(["Something Else"]);
  });

  it("does not let a second restore write over what the first one saved", async () => {
    const zip = (await download(source.app)).toBuffer();

    const first = await restore(target.app, zip);
    const second = await restore(target.app, zip);

    expect(second.body.savedAs).not.toBe(first.body.savedAs);
  });

  it("carries on numbering new bars after the copy's", async () => {
    // A bar that was made and then removed leaves a gap the copy remembers.
    seedBar(source.db, { name: "Gone Soon" });
    source.db.prepare("DELETE FROM bars WHERE name = 'Gone Soon'").run();
    const zip = (await download(source.app)).toBuffer();

    await restore(target.app, zip);
    const next = seedBar(target.db, { name: "New One" });

    expect(next.barId).toBe(3);
  });

  it("signs everyone out, since a bar's number may now mean another bar", async () => {
    const barId = (target.db.prepare("SELECT id FROM bars").get() as { id: number }).id;
    const cookie = `session=${signSession({ barId, role: "bartender" }, Date.now() - 1000)}`;
    expect((await request(target.app).get("/api/auth/me").set("Cookie", cookie)).status).toBe(200);

    await restore(target.app, (await download(source.app)).toBuffer());

    expect((await request(target.app).get("/api/auth/me").set("Cookie", cookie)).status).toBe(401);
  });

  it("refuses a copy made by a newer version, and changes nothing", async () => {
    const zip = await download(source.app);
    zip.updateFile(
      "manifest.json",
      Buffer.from(JSON.stringify({ app: "barkeep", lastMigration: "2999-01-01-from-the-future.sql" }))
    );

    const res = await restore(target.app, zip.toBuffer());

    expect(res.status).toBe(409);
    expect(res.body.code).toBe("backup_too_new");
    expect(barNames(target.db)).toEqual(["Something Else"]);
  });

  // The note can be edited by hand; the database inside is what really counts.
  it("also looks inside the database for a newer version", async () => {
    const dir = makeTempDir();
    const file = path.join(dir, "bar.db");
    await source.db.backup(file);
    const copy = new Database(file);
    copy.prepare("INSERT INTO migrations (name) VALUES ('2999-01-01-from-the-future.sql')").run();
    copy.close();

    const res = await restore(target.app, zipAround(file));

    expect(res.status).toBe(409);
    expect(barNames(target.db)).toEqual(["Something Else"]);
  });

  it("brings an older copy up to date before putting it in place", async () => {
    // A database as an earlier release left it: only the first few changes.
    const older = makeTempDir("barkeep-older-");
    for (const file of fs.readdirSync(MIGRATIONS_DIR).sort().slice(0, 6)) {
      fs.copyFileSync(path.join(MIGRATIONS_DIR, file), path.join(older, file));
    }
    const db = makeEmptyDatabase();
    runMigrations(db, { migrationsDir: older });
    db.prepare(
      "INSERT INTO bars (name, bartender_password_hash, guest_password_hash) VALUES ('Old Faithful', 'x', 'y')"
    ).run();
    const file = db.name;
    db.close();

    const res = await restore(target.app, zipAround(file));

    expect(res.status).toBe(200);
    expect(barNames(target.db)).toEqual(["Old Faithful"]);
  });

  it("turns away a file that is not a copy, and changes nothing", async () => {
    const res = await restore(target.app, Buffer.from("not a zip at all"));

    expect(res.status).toBe(400);
    expect(res.body.code).toBe("not_a_backup");
    expect(barNames(target.db)).toEqual(["Something Else"]);
  });

  it("turns away a zip with no database in it", async () => {
    const zip = new AdmZip();
    zip.addFile("manifest.json", Buffer.from(JSON.stringify({ app: "barkeep" })));

    const res = await restore(target.app, zip.toBuffer());

    expect(res.status).toBe(400);
    expect(barNames(target.db)).toEqual(["Something Else"]);
  });

  it("changes nothing when the copy's rows do not fit together", async () => {
    const dir = makeTempDir();
    const file = path.join(dir, "bar.db");
    await source.db.backup(file);
    const copy = new Database(file);
    copy.pragma("foreign_keys = OFF");
    copy.prepare(
      "INSERT INTO orders (bar_id, customer_name, drink_id, drink_title) VALUES (999, 'Ghost', 1, 'Negroni')"
    ).run();
    copy.close();

    const res = await restore(target.app, zipAround(file));

    expect(res.status).toBe(400);
    expect(barNames(target.db)).toEqual(["Something Else"]);
  });

  it("puts the photos back when the copy has them", async () => {
    fs.writeFileSync(path.join(source.uploadsDir, "drink-abc.jpg"), A_PHOTO);
    const zip = (await download(source.app, { uploads: true })).toBuffer();

    const res = await restore(target.app, zip);

    expect(res.body.photos).toBe(1);
    expect(fs.readFileSync(path.join(target.uploadsDir, "drink-abc.jpg"))).toEqual(A_PHOTO);
  });

  it("puts the photos in the bucket when one is set up", async () => {
    const bucket = fakeBucket({ prefix: "barkeep" });
    const inBucket = makeTestApp({ operatorPassword: PASSWORD, photos: bucket.photos });
    fs.writeFileSync(path.join(source.uploadsDir, "drink-abc.jpg"), A_PHOTO);
    const zip = (await download(source.app, { uploads: true })).toBuffer();

    const res = await restore(inBucket.app, zip);

    expect(res.body.photos).toBe(1);
    expect(bucket.objects.get("barkeep/drink-abc.jpg")?.body).toEqual(A_PHOTO);
    expect(fs.readdirSync(inBucket.uploadsDir)).toEqual([]);
  });

  // Photos are served from the bar's own address, so a page slipped in among
  // them would run in a guest's browser.
  it("leaves out anything in the photo folder that is not a picture", async () => {
    const zip = await download(source.app);
    zip.addFile("uploads/menu.html", Buffer.from("<script>alert(1)</script>"));
    zip.addFile("uploads/sneaky.jpg", Buffer.from("<script>alert(1)</script>"));
    zip.addFile("uploads/photo.png", A_PHOTO);
    zip.addFile("uploads/deeper/drink.jpg", A_PHOTO);

    const res = await restore(target.app, zip.toBuffer());

    expect(res.status).toBe(200);
    expect(res.body.photos).toBe(0);
    expect(res.body.photosSkipped).toBe(3);
    expect(fs.readdirSync(target.uploadsDir)).toEqual([]);
  });
});
