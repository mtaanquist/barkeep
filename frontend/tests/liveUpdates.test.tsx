import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { act, render, screen, waitFor } from "@testing-library/react";
import type React from "react";

import { LiveUpdatesProvider } from "../src/context/LiveUpdatesContext";
import { useApp } from "../src/hooks/useApp";
import { useLiveUpdates } from "../src/hooks/useLiveUpdates";
import { AppProvider } from "../src/context/AppContext";
import {
  aBar,
  aDrink,
  anOrder,
  fakeApi,
  FakeEventSource,
  notSignedIn,
  signIn,
  type FakeApi,
} from "./helpers";

let api: FakeApi;
let served: ReturnType<typeof anOrder>[];
let barOnServer: ReturnType<typeof aBar>;
/** Whether the server still takes this browser's sign-in. */
let stillSignedIn: boolean;

/** Shows just enough to see what the live connection did. */
const Probe: React.FC = () => {
  const { orders, userType, error, currentBar } = useApp();
  const { isConnected, connectionError, reconnect } = useLiveUpdates();

  return (
    <div>
      <span data-testid="orders">{orders.map((o) => o.id).join(",")}</span>
      <span data-testid="closed">{String(currentBar?.orders_closed)}</span>
      <span data-testid="connected">{String(isConnected)}</span>
      {connectionError && <span data-testid="notice">lost</span>}
      <button onClick={reconnect}>try again</button>
      <span data-testid="who">{userType ?? "nobody"}</span>
      {error && <span role="alert">{error}</span>}
    </div>
  );
};

const show = () =>
  render(
    <AppProvider>
      <LiveUpdatesProvider>
        <Probe />
      </LiveUpdatesProvider>
    </AppProvider>
  );

beforeEach(() => {
  FakeEventSource.reset();
  vi.stubGlobal("EventSource", FakeEventSource);
  signIn();
  served = [anOrder({ id: 7 }), anOrder({ id: 8 })];
  barOnServer = aBar();
  stillSignedIn = true;
  api = fakeApi((path) => {
    if (!stillSignedIn) return notSignedIn();
    if (path === "/api/bars/1") return barOnServer;
    if (path.includes("/orders/bar/")) return served;
    if (path.includes("/drinks/bar/")) return [aDrink()];
    return undefined;
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("live updates", () => {
  it("watches the bar the guest is in", async () => {
    show();

    // The bar comes from the sign-in cookie now, not the address.
    await waitFor(() => expect(FakeEventSource.live).toHaveLength(1));
    expect(FakeEventSource.live[0].url).toBe("/api/events");
  });

  it("fetches the orders again when one arrives or changes", async () => {
    show();
    await waitFor(() => expect(FakeEventSource.live).toHaveLength(1));

    // Nothing is fetched until something happens; the page loads the first
    // list itself.
    expect(api.countOf("/orders/bar/1")).toBe(0);

    act(() =>
      FakeEventSource.live[0].send({
        type: "new_order",
        order: anOrder({ id: 8 }),
      })
    );

    await screen.findByText("7,8");
    expect(api.countOf("/orders/bar/1")).toBe(1);
  });

  it("takes an order off the list when it is cancelled", async () => {
    show();
    await waitFor(() => expect(FakeEventSource.live).toHaveLength(1));

    act(() =>
      FakeEventSource.live[0].send({
        type: "new_order",
        order: anOrder({ id: 8 }),
      })
    );
    await screen.findByText("7,8");

    act(() =>
      FakeEventSource.live[0].send({ type: "order_deleted", orderId: 7 })
    );

    expect(screen.getByTestId("orders")).toHaveTextContent("8");
  });

  // Marking one bottle out of stock can take a dozen drinks off the menu.
  // Which ones is the server's to work out, so the menu is asked again rather
  // than guessed at here.
  it("fetches the menu again when it changes", async () => {
    show();
    await waitFor(() => expect(FakeEventSource.live).toHaveLength(1));

    expect(api.countOf("/drinks/bar/1")).toBe(0);

    act(() => FakeEventSource.live[0].send({ type: "menu_changed" }));

    await waitFor(() => expect(api.countOf("/drinks/bar/1")).toBe(1));
  });

  // The connection used to be torn down and reopened every time an order came
  // in, because apiCall was rebuilt on every render.
  // A guest who opened the menu while orders were closed kept seeing it
  // closed after the bartender reopened, until they reloaded.
  it("reads the bar again when its settings change", async () => {
    signIn({ bar: aBar({ orders_closed: 1 }) });
    show();
    await waitFor(() => expect(FakeEventSource.live).toHaveLength(1));
    expect(screen.getByTestId("closed")).toHaveTextContent("1");

    act(() => FakeEventSource.live[0].send({ type: "bar_changed" }));

    await waitFor(() =>
      expect(screen.getByTestId("closed")).toHaveTextContent("0")
    );
  });

  // Whatever was said while the connection was down never arrives.
  it("reads the bar again when the connection comes back", async () => {
    show();
    await waitFor(() => expect(FakeEventSource.live).toHaveLength(1));

    act(() => FakeEventSource.live[0].connect());
    act(() => FakeEventSource.live[0].drop());
    barOnServer = aBar({ orders_closed: 1 });
    act(() => FakeEventSource.live[0].connect());

    await waitFor(() =>
      expect(screen.getByTestId("closed")).toHaveTextContent("1")
    );
  });

  it("keeps the same connection while orders come and go", async () => {
    show();
    await waitFor(() => expect(FakeEventSource.live).toHaveLength(1));
    const first = FakeEventSource.live[0];

    for (const id of [9, 10, 11]) {
      served = [...served, anOrder({ id })];
      act(() => first.send({ type: "new_order", order: anOrder({ id }) }));
      await screen.findByText(served.map((o) => o.id).join(","));
    }

    expect(FakeEventSource.opened).toHaveLength(1);
    expect(first.closed).toBe(false);
  });

  it("stays quiet about a blip, and speaks up if it lasts", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    show();

    await waitFor(() => expect(FakeEventSource.live).toHaveLength(1));
    act(() => FakeEventSource.live[0].connect());
    expect(screen.getByTestId("connected")).toHaveTextContent("true");

    act(() => FakeEventSource.live[0].drop());
    act(() => void vi.advanceTimersByTime(10_000));
    expect(screen.queryByTestId("notice")).toBeNull();

    act(() => void vi.advanceTimersByTime(6_000));
    expect(screen.getByTestId("notice")).toBeInTheDocument();
  });

  it("says nothing if it comes back before anyone would notice", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    show();

    await waitFor(() => expect(FakeEventSource.live).toHaveLength(1));
    act(() => FakeEventSource.live[0].drop());
    act(() => void vi.advanceTimersByTime(5_000));
    act(() => FakeEventSource.live[0].connect());
    act(() => void vi.advanceTimersByTime(30_000));

    expect(screen.queryByTestId("notice")).toBeNull();
  });

  it("hangs up when the page goes away", async () => {
    const { unmount } = show();
    await waitFor(() => expect(FakeEventSource.live).toHaveLength(1));

    unmount();

    expect(FakeEventSource.live).toHaveLength(0);
  });

  it("does not connect at all until someone is signed in", async () => {
    localStorage.clear();
    show();

    await new Promise((r) => setTimeout(r, 50));

    expect(FakeEventSource.opened).toHaveLength(0);
  });
});

// The server keeps no record of what it sent, so an order placed while the
// tablet was asleep was simply never shown.
describe("coming back after a drop", () => {
  it("fetches the orders and the menu again", async () => {
    show();
    await waitFor(() => expect(FakeEventSource.live).toHaveLength(1));
    const source = FakeEventSource.live[0];

    // The first open is the page loading; it already has what it needs.
    act(() => source.connect());
    expect(api.countOf("/orders/bar/1")).toBe(0);
    expect(api.countOf("/drinks/bar/1")).toBe(0);

    act(() => source.drop());
    act(() => source.connect());

    await screen.findByText("7,8");
    await waitFor(() => expect(api.countOf("/drinks/bar/1")).toBe(1));
    expect(api.countOf("/orders/bar/1")).toBe(1);
  });
});

// A sign-in can end with the page open: it runs out after a long party, or the
// host changes the code. The page used to sit there with every button failing.
describe("a sign-in that has ended", () => {
  it("goes back to the start when the live connection is turned away", async () => {
    show();
    await waitFor(() => expect(FakeEventSource.live).toHaveLength(1));
    act(() => FakeEventSource.live[0].connect());

    stillSignedIn = false;
    act(() => FakeEventSource.live[0].refuse());

    await waitFor(() =>
      expect(screen.getByTestId("who")).toHaveTextContent("nobody")
    );
    expect(screen.getByRole("alert")).toHaveTextContent(
      "You have been signed out"
    );
    expect(localStorage.getItem("homeBarSystem_userType")).toBeNull();
  });

  it("goes back to the start when any request is turned away", async () => {
    show();
    await waitFor(() => expect(FakeEventSource.live).toHaveLength(1));

    stillSignedIn = false;
    act(() => FakeEventSource.live[0].send({ type: "menu_changed" }));

    await waitFor(() =>
      expect(screen.getByTestId("who")).toHaveTextContent("nobody")
    );
  });

  it("stays put through an ordinary drop", async () => {
    show();
    await waitFor(() => expect(FakeEventSource.live).toHaveLength(1));
    act(() => FakeEventSource.live[0].connect());

    act(() => FakeEventSource.live[0].drop());

    await new Promise((r) => setTimeout(r, 50));
    expect(screen.getByTestId("who")).toHaveTextContent("guest");
    expect(api.countOf("/auth/me")).toBe(1); // only the check on load
  });
});
