// Pushes order updates to everyone looking at a bar.
//
// The browser opens one long-lived request per person and we write to it as
// things happen. Browsers reconnect on their own if it drops, which is the
// whole reason for doing it this way.

import type { Request, Response } from "express";
import type { LiveUpdate } from "../../shared/types.js";
import { currentSession, sessionIssuedAt } from "./auth/middleware.js";
import { stillSignedIn, type IssuedSession } from "./auth/signOut.js";
import type { Db } from "./db/queries.js";

const KEEPALIVE_MS = 25000;

// Omit over a union keeps only the shared keys, so spread it across each
// member first. Without this an update is just { type }.
type WithoutTimestamp<T> = T extends unknown ? Omit<T, "timestamp"> : never;

type Update = WithoutTimestamp<LiveUpdate>;

interface Listener {
  barId: number;
  role: IssuedSession["role"];
  /** The guest's name, so we only send them their own orders. */
  name: string | undefined;
  /** The sign-in this connection was opened with, to check again later. */
  session: IssuedSession;
  res: Response;
}

/** Compression middleware adds flush; push it out now if it is there. */
function flush(res: Response): void {
  (res as Response & { flush?: () => void }).flush?.();
}

export interface Realtime {
  subscribe(req: Request, res: Response): void;
  /**
   * `customerName` is whose order this is about. The bartender is told about
   * every order; a guest is only told about their own. Saying the name is
   * required so a new kind of update can't quietly go out to the whole room.
   */
  broadcast(barId: number | string, data: Update, customerName: string): void;
  /**
   * To everyone watching this bar, guests included. Only for updates that say
   * nothing about any one person — "the menu moved, look again" names nobody,
   * which is why it does not have to.
   */
  announce(barId: number | string, data: Update): void;
  /**
   * Closes every connection whose sign-in no longer stands — a new code, a
   * new QR link, a retired bar, a renamed regular. The browser then tries
   * again and is turned away.
   */
  dropSignedOut(db: Db): void;
  closeAll(): void;
  readonly listenerCount: number;
}

/** Reaches the live updates hub from inside a route. */
export function liveUpdates(req: Request): Realtime | undefined {
  return req.app.locals["realtime"] as Realtime | undefined;
}

export function createRealtime(): Realtime {
  const clients = new Set<Listener>();

  function subscribe(req: Request, res: Response): void {
    // The bar comes from the cookie, so a browser only ever watches the bar it
    // signed in to — no listening in on another by changing the address.
    const session = currentSession(res);
    const iat = sessionIssuedAt(res);

    if (!session || iat === undefined) {
      res.status(401).json({ error: "Please sign in" });
      return;
    }

    const barId = session.barId;

    res.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      // Ignored by Caddy, which already streams these. Here so the bar still
      // works behind other proxies.
      "X-Accel-Buffering": "no",
    });

    // Tell the browser to wait 3 seconds between attempts if this drops.
    res.write("retry: 3000\n\n");
    flush(res);

    const client: Listener = {
      barId,
      role: session.role,
      name: session.name,
      session: { ...session, iat },
      res,
    };
    clients.add(client);

    // Something has to go down the wire now and then, or an idle connection
    // gets closed by whatever sits in between.
    const keepAlive = setInterval(() => {
      res.write(": still here\n\n");
      flush(res);
    }, KEEPALIVE_MS);
    keepAlive.unref?.();

    const drop = () => {
      clearInterval(keepAlive);
      clients.delete(client);
    };

    req.on("close", drop);
    req.on("error", drop);
  }

  /**
   * Writes to everyone watching this bar. `onlyFor` names the guest an update
   * is about; leave it out and every listener gets it, which is only right for
   * an update that is about nobody.
   */
  function send(
    barId: number | string,
    data: Update,
    onlyFor?: string
  ): void {
    const wanted = Number(barId);
    const payload = `data: ${JSON.stringify({
      ...data,
      timestamp: new Date().toISOString(),
    })}\n\n`;

    for (const client of clients) {
      if (client.barId !== wanted) continue;
      // An order carries the name of whoever ordered it, so a guest is only
      // sent their own. Otherwise every browser in the room would get a list
      // of who is here and what they are drinking.
      if (
        onlyFor !== undefined &&
        client.role === "guest" &&
        client.name !== onlyFor
      ) {
        continue;
      }
      try {
        client.res.write(payload);
        flush(client.res);
      } catch {
        clients.delete(client);
      }
    }
  }

  function broadcast(
    barId: number | string,
    data: Update,
    customerName: string
  ): void {
    send(barId, data, customerName);
  }

  function announce(barId: number | string, data: Update): void {
    send(barId, data);
  }

  function end(client: Listener): void {
    clients.delete(client);
    try {
      client.res.end();
    } catch {
      // Already gone.
    }
  }

  function dropSignedOut(db: Db): void {
    for (const client of clients) {
      if (!stillSignedIn(db, client.session)) end(client);
    }
  }

  function closeAll(): void {
    for (const client of clients) {
      try {
        client.res.end();
      } catch {
        // Already gone.
      }
    }
    clients.clear();
  }

  return {
    subscribe,
    broadcast,
    announce,
    dropSignedOut,
    closeAll,
    get listenerCount() {
      return clients.size;
    },
  };
}
