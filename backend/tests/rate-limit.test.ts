import { describe, it, expect, afterAll } from "vitest";
import request from "supertest";

import { createApp } from "../src/app.js";
import {
  makeTestDatabase,
  makeTempDir,
  cleanUpTempDirs,
} from "./helpers.js";
import {
  ADMIN_ATTEMPT_LIMIT,
  BAR_CREATION_LIMIT,
} from "../src/rateLimit.js";

afterAll(cleanUpTempDirs);

const OPERATOR_PASSWORD = "operator-secret";

/** An app with throttling switched on (it is off by default under test). */
function makeApp() {
  return createApp({
    db: makeTestDatabase(),
    uploadsDir: makeTempDir(),
    frontendDir: makeTempDir(),
    rateLimit: true,
    operatorPassword: OPERATOR_PASSWORD,
  });
}

describe("throttling wrong passwords", () => {
  it("turns a run of wrong passwords away once the limit is passed", async () => {
    const app = makeApp();

    // The limiter lets this many wrong tries through before it steps in.
    for (let i = 0; i < ADMIN_ATTEMPT_LIMIT; i++) {
      const res = await request(app)
        .post("/api/operator/login")
        .send({ password: "wrong" });
      expect(res.status).toBe(401);
    }

    const blocked = await request(app)
      .post("/api/operator/login")
      .send({ password: "wrong" });

    expect(blocked.status).toBe(429);
    expect(blocked.body.error).toMatch(/too many/i);
  });

  it("does not count the ones that get in, so a real crowd is never locked out", async () => {
    const app = makeApp();

    // Well past the limit, but every one succeeds, so none of them count.
    for (let i = 0; i < ADMIN_ATTEMPT_LIMIT + 5; i++) {
      const res = await request(app)
        .post("/api/operator/login")
        .send({ password: OPERATOR_PASSWORD });
      expect(res.status).toBe(200);
    }
  });
});

describe("throttling new bars", () => {
  // Anyone can make a bar, so a script could otherwise make thousands.
  it("stops one visitor making bar after bar", async () => {
    const app = makeApp();
    const makeBar = (n: number) =>
      request(app).post("/api/bars").send({
        name: `Bar ${n}`,
        bartenderPassword: "shaker",
        guestPassword: "gin1",
      });

    for (let i = 0; i < BAR_CREATION_LIMIT; i++) {
      expect((await makeBar(i)).status).toBe(201);
    }

    const blocked = await makeBar(BAR_CREATION_LIMIT);
    expect(blocked.status).toBe(429);
  }, 30_000);

  it("leaves the rest of the bar routes alone", async () => {
    const app = makeApp();
    for (let i = 0; i < BAR_CREATION_LIMIT + 3; i++) {
      expect((await request(app).get("/api/bars")).status).toBe(200);
    }
  });
});
