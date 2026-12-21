import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

import App from "../src/App";
import { ACTIVITY_KEY } from "../src/hooks/useSessionManager";
import { aBar, fakeApi, FakeEventSource, type FakeApi } from "./helpers";

const BAR = aBar();
let api: FakeApi;

beforeEach(() => {
  localStorage.clear();
  FakeEventSource.reset();
  vi.stubGlobal("EventSource", FakeEventSource);
  api = fakeApi((path) => {
    if (path === "/api/bars") return [BAR];
    if (path === "/api/auth/bartender") {
      return { success: true, userType: "bartender", bar: BAR };
    }
    if (path.includes("/orders/bar/")) return [];
    if (path.includes("/drinks/bar/")) return [];
    return undefined;
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
  window.history.pushState({}, "", "/");
});

const atTheDoor = async () => {
  window.history.pushState({}, "", "/");
  render(<App />);
  await userEvent.click(
    await screen.findByRole("button", { name: /The Spotted Cow/ })
  );
  await userEvent.click(screen.getByRole("button", { name: "Bartender Login" }));
};

const typeCodeAndSignIn = async () => {
  await userEvent.type(screen.getByPlaceholderText("Enter Password"), "letmein");
  await userEvent.click(screen.getByRole("button", { name: "Login" }));
};

// Choosing Bartender used to count as signed in before the code was typed, so
// the live connection opened early, was turned away, and never came back.
describe("a bartender signing in from the front door", () => {
  it("does not open the live connection before the code is typed", async () => {
    await atTheDoor();

    await new Promise((r) => setTimeout(r, 50));
    expect(FakeEventSource.opened).toHaveLength(0);
  });

  it("opens it once signed in", async () => {
    await atTheDoor();
    await typeCodeAndSignIn();

    await waitFor(() => expect(FakeEventSource.live).toHaveLength(1));
    expect(window.location.pathname).toMatch(/^\/bartender/);
    expect(api.countOf("/api/auth/bartender")).toBe(1);
  });

  // An idle time left over from an earlier visit signed them straight out.
  it("starts the idle clock afresh", async () => {
    localStorage.setItem(ACTIVITY_KEY, String(Date.now() - 3 * 24 * 3600_000));

    await atTheDoor();
    await typeCodeAndSignIn();

    await waitFor(() =>
      expect(window.location.pathname).toMatch(/^\/bartender/)
    );
    await new Promise((r) => setTimeout(r, 50));
    expect(window.location.pathname).toMatch(/^\/bartender/);
    expect(
      Date.now() - Number(localStorage.getItem(ACTIVITY_KEY))
    ).toBeLessThan(60_000);
  });
});
