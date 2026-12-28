// Where drink photos are kept: a folder on this machine (the default) or a
// bucket at a storage provider. Only uploads.ts talks to this; everything else
// goes through uploads.ts.

import fs from "fs";
import os from "os";
import path from "path";
import { Readable } from "stream";
import express, { type RequestHandler } from "express";
import {
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
} from "@aws-sdk/client-s3";

/** One stored photo, by its file name. */
export interface StoredPhoto {
  name: string;
  /** When it was last written, in milliseconds. */
  modifiedAt: number;
}

export interface PhotoStorage {
  /** Said in the startup log, so whoever runs the bar can see which is in use. */
  readonly description: string;
  /** A folder on this machine where a new upload lands before it is kept. */
  readonly incomingDir: string;
  list(): Promise<StoredPhoto[]>;
  has(name: string): Promise<boolean>;
  /** Puts in a copy of a file on this machine. The file itself is left alone. */
  save(name: string, localPath: string): Promise<void>;
  remove(name: string): Promise<boolean>;
  /** The photo's bytes, or null when there is no such photo. */
  open(name: string): Promise<Readable | null>;
  /**
   * Runs `work` with the photo as a file on this machine. For the folder that
   * is the photo itself; for a bucket it is a copy that is removed afterwards.
   */
  withLocalFile<T>(name: string, work: (filePath: string) => Promise<T>): Promise<T>;
  /** Answers GET requests for /uploads/<name>. */
  serve(): RequestHandler;
}

/**
 * Only a plain file name, never a path. A name from a request or the database
 * can't reach outside the photos.
 */
export function plainName(name: string): string {
  return path.basename(name);
}

const SERVE_FOR = "7d";
const SERVE_FOR_SECONDS = 7 * 24 * 60 * 60;

export class FolderStorage implements PhotoStorage {
  readonly description: string;
  readonly incomingDir: string;

  constructor(readonly dir: string) {
    this.description = dir;
    // Straight into the folder, so keeping an upload is just leaving it there.
    this.incomingDir = dir;
  }

  private fileFor(name: string): string {
    return path.join(this.dir, plainName(name));
  }

  async list(): Promise<StoredPhoto[]> {
    if (!fs.existsSync(this.dir)) return [];
    const photos: StoredPhoto[] = [];
    for (const entry of fs.readdirSync(this.dir, { withFileTypes: true })) {
      if (!entry.isFile()) continue;
      const stats = fs.statSync(path.join(this.dir, entry.name));
      photos.push({ name: entry.name, modifiedAt: stats.mtimeMs });
    }
    return photos;
  }

  async has(name: string): Promise<boolean> {
    return fs.existsSync(this.fileFor(name));
  }

  async save(name: string, localPath: string): Promise<void> {
    const target = this.fileFor(name);
    if (path.resolve(localPath) === target) return;
    // Copied rather than moved, since a move cannot cross disks. Written under
    // a passing name first, so a guest never gets half a photo.
    fs.mkdirSync(this.dir, { recursive: true });
    fs.copyFileSync(localPath, `${target}.part`);
    fs.renameSync(`${target}.part`, target);
  }

  async remove(name: string): Promise<boolean> {
    const filePath = this.fileFor(name);
    if (!fs.existsSync(filePath)) return false;
    fs.unlinkSync(filePath);
    return true;
  }

  async open(name: string): Promise<Readable | null> {
    const filePath = this.fileFor(name);
    if (!fs.existsSync(filePath)) return null;
    return fs.createReadStream(filePath);
  }

  async withLocalFile<T>(
    name: string,
    work: (filePath: string) => Promise<T>
  ): Promise<T> {
    return work(this.fileFor(name));
  }

  serve(): RequestHandler {
    fs.mkdirSync(this.dir, { recursive: true });
    return express.static(this.dir, {
      maxAge: SERVE_FOR,
      fallthrough: false,
      // Serve the file as exactly the type its extension says, so a browser
      // won't sniff a stored file into something it can run.
      setHeaders: (res) => res.setHeader("X-Content-Type-Options", "nosniff"),
    });
  }
}

/** The type a photo is sent as, from its extension. Never from the bucket. */
const TYPE_BY_EXTENSION: Record<string, string> = {
  ".webp": "image/webp",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".png": "image/png",
  ".gif": "image/gif",
  ".avif": "image/avif",
};

export function photoTypeFor(name: string): string {
  return (
    TYPE_BY_EXTENSION[path.extname(name).toLowerCase()] ??
    "application/octet-stream"
  );
}

export interface BucketSettings {
  bucket: string;
  /** Left out for Amazon itself; the provider's address otherwise. */
  endpoint?: string | undefined;
  region: string;
  accessKeyId: string;
  secretAccessKey: string;
  /** A folder inside the bucket, so one bucket can hold more than one bar. */
  prefix?: string | undefined;
}

function isMissing(error: unknown): boolean {
  const failure = error as {
    name?: string;
    $metadata?: { httpStatusCode?: number };
  };
  return (
    failure?.name === "NoSuchKey" ||
    failure?.name === "NotFound" ||
    failure?.$metadata?.httpStatusCode === 404
  );
}

export class BucketStorage implements PhotoStorage {
  readonly description: string;
  readonly incomingDir: string;
  private readonly bucket: string;
  private readonly prefix: string;

  constructor(
    settings: BucketSettings,
    private readonly client: S3Client = makeClient(settings)
  ) {
    this.bucket = settings.bucket;
    const prefix = (settings.prefix ?? "").replace(/^\/+|\/+$/g, "");
    this.prefix = prefix ? `${prefix}/` : "";
    this.description = `bucket ${settings.bucket}${
      this.prefix ? `/${this.prefix}` : ""
    }${settings.endpoint ? ` at ${settings.endpoint}` : ""}`;
    // Uploads land here first, to be checked and shrunk before they are sent
    // on. Not the photos folder: nothing should build up in a mounted folder.
    this.incomingDir = path.join(os.tmpdir(), "barkeep-incoming");
  }

  private keyFor(name: string): string {
    return `${this.prefix}${plainName(name)}`;
  }

  async list(): Promise<StoredPhoto[]> {
    const photos: StoredPhoto[] = [];
    let token: string | undefined;
    do {
      const page = await this.client.send(
        new ListObjectsV2Command({
          Bucket: this.bucket,
          Prefix: this.prefix,
          ContinuationToken: token,
        })
      );
      for (const object of page.Contents ?? []) {
        const name = (object.Key ?? "").slice(this.prefix.length);
        // Anything in a deeper folder isn't one of ours.
        if (!name || name.includes("/")) continue;
        photos.push({
          name,
          modifiedAt: object.LastModified?.getTime() ?? Date.now(),
        });
      }
      token = page.IsTruncated ? page.NextContinuationToken : undefined;
    } while (token);
    return photos;
  }

  async has(name: string): Promise<boolean> {
    try {
      await this.client.send(
        new HeadObjectCommand({ Bucket: this.bucket, Key: this.keyFor(name) })
      );
      return true;
    } catch (error) {
      if (isMissing(error)) return false;
      throw error;
    }
  }

  async save(name: string, localPath: string): Promise<void> {
    // Photos are small once prepared, so it is sent in one piece.
    await this.client.send(
      new PutObjectCommand({
        Bucket: this.bucket,
        Key: this.keyFor(name),
        Body: await fs.promises.readFile(localPath),
        ContentType: photoTypeFor(name),
      })
    );
  }

  async remove(name: string): Promise<boolean> {
    if (!(await this.has(name))) return false;
    await this.client.send(
      new DeleteObjectCommand({ Bucket: this.bucket, Key: this.keyFor(name) })
    );
    return true;
  }

  async open(name: string): Promise<Readable | null> {
    try {
      const reply = await this.client.send(
        new GetObjectCommand({ Bucket: this.bucket, Key: this.keyFor(name) })
      );
      return reply.Body instanceof Readable ? reply.Body : null;
    } catch (error) {
      if (isMissing(error)) return null;
      throw error;
    }
  }

  async withLocalFile<T>(
    name: string,
    work: (filePath: string) => Promise<T>
  ): Promise<T> {
    const workDir = await fs.promises.mkdtemp(
      path.join(os.tmpdir(), "barkeep-photo-")
    );
    try {
      const body = await this.open(name);
      if (!body) throw new Error(`${plainName(name)} is not in the bucket`);
      const filePath = path.join(workDir, plainName(name));
      await fs.promises.writeFile(filePath, body);
      return await work(filePath);
    } finally {
      await fs.promises.rm(workDir, { recursive: true, force: true });
    }
  }

  serve(): RequestHandler {
    // Passed through this server rather than sent from the bucket's own
    // address, so the whole bar stays on one address and the bucket can stay
    // private.
    return (req, res, next) => {
      if (req.method !== "GET" && req.method !== "HEAD") return next();

      const name = decodeURIComponent(req.path.replace(/^\/+/, ""));
      if (!name || name !== plainName(name) || name.startsWith(".")) {
        res.status(404).end();
        return;
      }

      this.open(name)
        .then((body) => {
          if (!body) {
            res.status(404).end();
            return;
          }
          res.setHeader("Content-Type", photoTypeFor(name));
          res.setHeader("Cache-Control", `public, max-age=${SERVE_FOR_SECONDS}`);
          res.setHeader("X-Content-Type-Options", "nosniff");
          if (req.method === "HEAD") {
            body.destroy();
            res.end();
            return;
          }
          body.on("error", (error) => {
            console.error(`Could not send ${name}:`, error);
            res.destroy();
          });
          res.on("close", () => body.destroy());
          body.pipe(res);
        })
        .catch((error: unknown) => {
          console.error(`Could not fetch ${name} from the bucket:`, error);
          if (!res.headersSent) res.status(502).end();
        });
    };
  }
}

function makeClient(settings: BucketSettings): S3Client {
  return new S3Client({
    region: settings.region,
    ...(settings.endpoint ? { endpoint: settings.endpoint } : {}),
    // Providers other than Amazon expect the bucket in the path, not in the
    // host name.
    forcePathStyle: Boolean(settings.endpoint),
    credentials: {
      accessKeyId: settings.accessKeyId,
      secretAccessKey: settings.secretAccessKey,
    },
    // Recent versions of the library add checks some providers turn away.
    // Only add them where a request really needs one.
    requestChecksumCalculation: "WHEN_REQUIRED",
    responseChecksumValidation: "WHEN_REQUIRED",
  });
}

/** The bucket when one is set up, otherwise the folder. */
export function choosePhotoStorage(
  uploadsDir: string,
  bucket: BucketSettings | null
): PhotoStorage {
  return bucket ? new BucketStorage(bucket) : new FolderStorage(uploadsDir);
}
