import { describe, it, expect, vi, afterAll } from "vitest";
import request from "supertest";
import { EventEmitter } from "events";
import { createServer, get } from "http";
import type { AddressInfo } from "net";
import type { Request, Response } from "express";
import type { LiveUpdate, Order } from "../../shared/types.js";

import { createRealtime } from "../src/realtime.js";
import {
  makeTestApp,
  cleanUpTempDirs,
  seedBar,
  sessionCookie,
} from "./helpers.js";

afterAll(cleanUpTempDirs);

/**
 * Stands in for a browser holding the connection open. The bar it watches now
 * comes from the session on res.locals, the way attachSession would leave it.
 * Pass null to stand in for someone with no session. Give a name to stand in
 * for a guest instead of the bartender.
 */
function fakeListener(barId: number | null, name?: string) {
  const req = new EventEmitter();

  const session =
    name === undefined
      ? { barId, role: "bartender" as const }
      : { barId, role: "guest" as const, name };

  const written: string[] = [];
  const res = {
    locals:
      barId === null
        ? ({} as Record<string, unknown>)
        : // Signed in a moment ago, so a sign-out from now on counts.
          { session, sessionIssuedAt: Date.now() - 1000 },
    writeHead: vi.fn(),
    write: (chunk: string) => written.push(chunk),
    end: vi.fn(),
    status: vi.fn(() => res),
    json: vi.fn(() => res),
  };

  return {
    req: req as unknown as Request,
    res: res as unknown as Response,
    written,
    messages: (): LiveUpdate[] =>
      written
        .filter((c) => c.startsWith("data: "))
        .map((c) => JSON.parse(c.slice(6)) as LiveUpdate),
  };
}

/** A stand-in order, since a new_order update carries the whole thing. */
const anOrder = (id = 1): Order => ({
  id,
  bar_id: 1,
  customer_name: "Mads",
  drink_id: 1,
  drink_title: "Negroni",
  status: "new",
  created_at: "2026-01-01 00:00:00",
  updated_at: "2026-01-01 00:00:00",
});

describe("live updates", () => {
  it("sends an update to people watching that bar", () => {
    const realtime = createRealtime();
    const listener = fakeListener(1);
    realtime.subscribe(listener.req, listener.res);

    realtime.broadcast(1, { type: "new_order", order: anOrder(7) }, "Mads");

    expect(listener.messages()).toEqual([
      expect.objectContaining({
        type: "new_order",
        order: expect.objectContaining({ id: 7 }),
      }),
    ]);
  });

  it("does not send it to people watching a different bar", () => {
    const realtime = createRealtime();
    const mine = fakeListener(1);
    const theirs = fakeListener(2);
    realtime.subscribe(mine.req, mine.res);
    realtime.subscribe(theirs.req, theirs.res);

    realtime.broadcast(1, { type: "new_order", order: anOrder() }, "Mads");

    expect(mine.messages()).toHaveLength(1);
    expect(theirs.messages()).toHaveLength(0);
  });

  it("matches the bar whether the id arrives as text or a number", () => {
    const realtime = createRealtime();
    const listener = fakeListener(3);
    realtime.subscribe(listener.req, listener.res);

    realtime.broadcast(
      "3",
      { type: "order_status_updated", order: anOrder() },
      "Mads"
    );

    expect(listener.messages()).toHaveLength(1);
  });

  it("stamps every update with a time", () => {
    const realtime = createRealtime();
    const listener = fakeListener(1);
    realtime.subscribe(listener.req, listener.res);

    realtime.broadcast(1, { type: "order_deleted", orderId: 2 }, "Mads");

    expect(listener.messages()[0]?.timestamp).toEqual(expect.any(String));
  });

  it("forgets someone once they go away", () => {
    const realtime = createRealtime();
    const listener = fakeListener(1);
    realtime.subscribe(listener.req, listener.res);
    expect(realtime.listenerCount).toBe(1);

    (listener.req as unknown as EventEmitter).emit("close");

    expect(realtime.listenerCount).toBe(0);

    realtime.broadcast(1, { type: "new_order", order: anOrder() }, "Mads");
    expect(listener.messages()).toHaveLength(0);
  });

  it("drops anyone whose connection breaks mid-send", () => {
    const realtime = createRealtime();
    const broken = fakeListener(1);
    realtime.subscribe(broken.req, broken.res);

    // Breaks only once it is connected, as a dropped connection would.
    (broken.res as unknown as { write: () => void }).write = () => {
      throw new Error("socket closed");
    };

    expect(() =>
      realtime.broadcast(1, { type: "new_order", order: anOrder() }, "Mads")
    ).not.toThrow();
    expect(realtime.listenerCount).toBe(0);
  });

  it("turns away a connection with no session", () => {
    const realtime = createRealtime();
    const listener = fakeListener(null);

    realtime.subscribe(listener.req, listener.res);

    expect(listener.res.status).toHaveBeenCalledWith(401);
    expect(realtime.listenerCount).toBe(0);
  });

  it("tells the browser how long to wait before trying again", () => {
    const realtime = createRealtime();
    const listener = fakeListener(1);

    realtime.subscribe(listener.req, listener.res);

    expect(listener.written.join("")).toContain("retry:");
  });
});

// A menu change is about nobody, which is what lets it go to the whole room.
// An order is about one person, and must not.
describe("something everyone should hear", () => {
  it("reaches a guest as well as the bartender", () => {
    const realtime = createRealtime();
    const bartender = fakeListener(1);
    const guest = fakeListener(1, "Mads");
    realtime.subscribe(bartender.req, bartender.res);
    realtime.subscribe(guest.req, guest.res);

    realtime.announce(1, { type: "menu_changed" });

    expect(bartender.messages()).toEqual([
      expect.objectContaining({ type: "menu_changed" }),
    ]);
    expect(guest.messages()).toEqual([
      expect.objectContaining({ type: "menu_changed" }),
    ]);
  });

  it("still stops at the bar it was announced to", () => {
    const realtime = createRealtime();
    const mine = fakeListener(1, "Mads");
    const theirs = fakeListener(2, "Ada");
    realtime.subscribe(mine.req, mine.res);
    realtime.subscribe(theirs.req, theirs.res);

    realtime.announce(1, { type: "menu_changed" });

    expect(mine.messages()).toHaveLength(1);
    expect(theirs.messages()).toHaveLength(0);
  });

  // The rule announce is allowed to skip is the one broadcast must keep.
  it("has not loosened what an order update does", () => {
    const realtime = createRealtime();
    const mads = fakeListener(1, "Mads");
    const ada = fakeListener(1, "Ada");
    realtime.subscribe(mads.req, mads.res);
    realtime.subscribe(ada.req, ada.res);

    realtime.broadcast(1, { type: "new_order", order: anOrder() }, "Mads");

    expect(mads.messages()).toHaveLength(1);
    expect(ada.messages()).toHaveLength(0);
  });
});

describe("the updates address", () => {
  it("answers with a stream that stays open", async () => {
    const { app, db } = makeTestApp();
    seedBar(db);
    const server = createServer(app).listen(0);
    const { port } = server.address() as AddressInfo;

    // A real request, because the reply never ends and supertest waits for
    // one that does.
    const { headers, firstChunk } = await new Promise<{
      headers: Record<string, string | string[] | undefined>;
      firstChunk: string;
    }>((resolve, reject) => {
      const req = get(
        {
          host: "127.0.0.1",
          port,
          path: "/api/events",
          headers: { Cookie: sessionCookie({ barId: 1, role: "bartender" }) },
        },
        (res) => {
          res.once("data", (chunk) => {
            resolve({ headers: res.headers, firstChunk: chunk.toString() });
            req.destroy();
          });
        }
      );
      req.on("error", reject);
    });

    expect(headers["content-type"]).toContain("text/event-stream");
    expect(headers["cache-control"]).toContain("no-cache");
    expect(headers["x-accel-buffering"]).toBe("no");
    expect(firstChunk).toContain("retry:");

    server.close();
  });

  it("turns away a connection with no session", async () => {
    const { app } = makeTestApp();

    const res = await request(app).get("/api/events");

    expect(res.status).toBe(401);
  });
});

describe("a guest only hears about their own orders", () => {
  it("sends an order to the guest who placed it", () => {
    const realtime = createRealtime();
    const mads = fakeListener(1, "Mads");
    realtime.subscribe(mads.req, mads.res);

    realtime.broadcast(1, { type: "new_order", order: anOrder() }, "Mads");

    expect(mads.messages()).toHaveLength(1);
  });

  it("keeps someone else's order from the other guests", () => {
    const realtime = createRealtime();
    const mads = fakeListener(1, "Mads");
    const bo = fakeListener(1, "Bo");
    realtime.subscribe(mads.req, mads.res);
    realtime.subscribe(bo.req, bo.res);

    realtime.broadcast(1, { type: "new_order", order: anOrder() }, "Mads");

    expect(bo.messages()).toHaveLength(0);
    expect(mads.messages()).toHaveLength(1);
  });

  it("still sends everything to the bartender", () => {
    const realtime = createRealtime();
    const bartender = fakeListener(1);
    realtime.subscribe(bartender.req, bartender.res);

    realtime.broadcast(1, { type: "new_order", order: anOrder() }, "Mads");
    realtime.broadcast(1, { type: "new_order", order: anOrder(2) }, "Bo");

    expect(bartender.messages()).toHaveLength(2);
  });
});

describe("orders reach the people watching", () => {
  it("sends an update when an order is placed", async () => {
    const { app, db } = makeTestApp();
    const { barId, drinkId } = seedBar(db);

    const listener = fakeListener(barId);
    app.locals.realtime.subscribe(listener.req, listener.res);

    await request(app)
      .post("/api/orders")
      .set("Cookie", sessionCookie({ barId, role: "guest", name: "Mads" }))
      .send({ drinkId, drinkTitle: "Negroni" });

    expect(listener.messages()).toEqual([
      expect.objectContaining({ type: "new_order" }),
    ]);
  });

  it("does not tell one guest what another ordered", async () => {
    const { app, db } = makeTestApp();
    const { barId, drinkId } = seedBar(db);

    const bo = fakeListener(barId, "Bo");
    app.locals.realtime.subscribe(bo.req, bo.res);

    await request(app)
      .post("/api/orders")
      .set("Cookie", sessionCookie({ barId, role: "guest", name: "Mads" }))
      .send({ drinkId });

    expect(bo.messages()).toHaveLength(0);
  });

  it("tells a guest when their own order moves along", async () => {
    const { app, db } = makeTestApp();
    const { barId, drinkId } = seedBar(db);

    const mads = fakeListener(barId, "Mads");
    const bo = fakeListener(barId, "Bo");
    app.locals.realtime.subscribe(mads.req, mads.res);
    app.locals.realtime.subscribe(bo.req, bo.res);

    const placed = await request(app)
      .post("/api/orders")
      .set("Cookie", sessionCookie({ barId, role: "guest", name: "Mads" }))
      .send({ drinkId });

    await request(app)
      .patch(`/api/orders/${placed.body.id}/status`)
      .set("Cookie", sessionCookie({ barId, role: "bartender" }))
      .send({ status: "accepted" });

    expect(mads.messages().map((m) => m.type)).toEqual([
      "new_order",
      "order_status_updated",
    ]);
    expect(bo.messages()).toHaveLength(0);
  });

  it("tells only the right guest when an order is cancelled", async () => {
    const { app, db } = makeTestApp();
    const { barId, drinkId } = seedBar(db);

    const placed = await request(app)
      .post("/api/orders")
      .set("Cookie", sessionCookie({ barId, role: "guest", name: "Mads" }))
      .send({ drinkId });

    const mads = fakeListener(barId, "Mads");
    const bo = fakeListener(barId, "Bo");
    app.locals.realtime.subscribe(mads.req, mads.res);
    app.locals.realtime.subscribe(bo.req, bo.res);

    await request(app)
      .delete(`/api/orders/${placed.body.id}`)
      .set("Cookie", sessionCookie({ barId, role: "bartender" }));

    expect(mads.messages().map((m) => m.type)).toEqual(["order_deleted"]);
    expect(bo.messages()).toHaveLength(0);
  });
});

// A sign-in can be withdrawn while the page is open. Each request checks the
// cookie, but this connection was only checked when it opened.
describe("a withdrawn sign-in stops hearing anything", () => {
  /** Stands in for a regular: a guest who proved a password for their name. */
  function fakeRegular(barId: number, name: string) {
    const listener = fakeListener(barId, name);
    const locals = listener.res.locals as { session: Record<string, unknown> };
    locals.session["authenticated"] = true;
    return listener;
  }

  const bartender = (barId: number) =>
    sessionCookie({ barId, role: "bartender" });

  it("closes the guests' connections when the QR link is renewed", async () => {
    const { app, db } = makeTestApp();
    const { barId } = seedBar(db);
    const realtime = app.locals.realtime;

    const guest = fakeListener(barId, "Bo");
    const host = fakeListener(barId);
    realtime.subscribe(guest.req, guest.res);
    realtime.subscribe(host.req, host.res);

    await request(app)
      .post(`/api/bars/${barId}/rotate-guest-link`)
      .set("Cookie", bartender(barId))
      .expect(200);

    expect(guest.res.end).toHaveBeenCalled();
    expect(host.res.end).not.toHaveBeenCalled();
    expect(realtime.listenerCount).toBe(1);
  });

  it("closes only the renamed regular's connection", async () => {
    const { app, db } = makeTestApp();
    const { barId } = seedBar(db);
    const realtime = app.locals.realtime;
    const accountId = Number(
      db
        .prepare(
          "INSERT INTO guest_accounts (bar_id, name, password_hash) VALUES (?, 'Ada', 'x')"
        )
        .run(barId).lastInsertRowid
    );

    const ada = fakeRegular(barId, "Ada");
    const bo = fakeListener(barId, "Bo");
    realtime.subscribe(ada.req, ada.res);
    realtime.subscribe(bo.req, bo.res);

    await request(app)
      .put(`/api/bars/${barId}/regulars/${accountId}`)
      .set("Cookie", bartender(barId))
      .send({ name: "Ada Lovelace" })
      .expect(200);

    expect(ada.res.end).toHaveBeenCalled();
    expect(bo.res.end).not.toHaveBeenCalled();
  });

  it("closes everyone's connection to a retired bar, and no other bar's", async () => {
    const { app, db } = makeTestApp();
    const { barId } = seedBar(db);
    const other = seedBar(db, { name: "Other Bar" }).barId;
    const realtime = app.locals.realtime;

    const guest = fakeListener(barId, "Bo");
    const host = fakeListener(barId);
    const elsewhere = fakeListener(other);
    realtime.subscribe(guest.req, guest.res);
    realtime.subscribe(host.req, host.res);
    realtime.subscribe(elsewhere.req, elsewhere.res);

    await request(app)
      .delete(`/api/bars/${barId}`)
      .set("Cookie", bartender(barId))
      .send({ confirmationName: "Test Bar" })
      .expect(200);

    expect(guest.res.end).toHaveBeenCalled();
    expect(host.res.end).toHaveBeenCalled();
    expect(elsewhere.res.end).not.toHaveBeenCalled();
  });

  it("leaves everyone connected after an ordinary change", async () => {
    const { app, db } = makeTestApp();
    const { barId, drinkId } = seedBar(db);
    const realtime = app.locals.realtime;

    const guest = fakeListener(barId, "Bo");
    const host = fakeListener(barId);
    realtime.subscribe(guest.req, guest.res);
    realtime.subscribe(host.req, host.res);

    await request(app)
      .post("/api/orders")
      .set("Cookie", sessionCookie({ barId, role: "guest", name: "Bo" }))
      .send({ drinkId })
      .expect(201);

    expect(guest.res.end).not.toHaveBeenCalled();
    expect(host.res.end).not.toHaveBeenCalled();
    expect(realtime.listenerCount).toBe(2);
  });
});
