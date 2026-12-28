import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

import App from "../src/App";
import { aBar, fakeApi, FakeEventSource, signIn } from "./helpers";

const FIRST = aBar();
const SECOND = aBar({ id: 2, name: "The Anchor" });

beforeEach(() => {
  localStorage.clear();
  FakeEventSource.reset();
  vi.stubGlobal("EventSource", FakeEventSource);
  fakeApi((path) => {
    if (path === "/api/bars") return [FIRST, SECOND];
    if (path === "/api/auth/me")
      return { success: true, userType: "bartender", bar: FIRST };
    if (path === "/api/auth/bartender")
      return { success: true, userType: "bartender", bar: SECOND };
    if (path.includes("/orders/bar/")) return [];
    if (path.includes("/drinks/bar/")) return [];
    return undefined;
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
  window.history.pushState({}, "", "/");
});

// Picking another bar reopened live updates while still signed in to the
// first one, and signing in to the second did not open them again, so the
// queue listened to the wrong bar until a reload.
describe("a bartender switching to another bar", () => {
  it("gets live updates for the new bar once signed in there", async () => {
    signIn({ bar: FIRST, as: "bartender" });
    window.history.pushState({}, "", "/");
    render(<App />);

    await waitFor(() => expect(FakeEventSource.live).toHaveLength(1));
    const before = FakeEventSource.opened.length;

    await userEvent.click(
      await screen.findByRole("button", { name: /The Anchor/ })
    );
    await userEvent.click(
      screen.getByRole("button", { name: "Bartender Login" })
    );

    // Nothing new while the old sign-in still holds.
    expect(FakeEventSource.opened).toHaveLength(before);

    await userEvent.type(screen.getByPlaceholderText("Enter Password"), "pw");
    await userEvent.click(screen.getByRole("button", { name: "Login" }));

    await waitFor(() =>
      expect(window.location.pathname).toMatch(/^\/bartender/)
    );
    // One connection, opened after the new sign-in.
    await waitFor(() =>
      expect(FakeEventSource.opened.length).toBeGreaterThan(before)
    );
    expect(FakeEventSource.live).toHaveLength(1);
    expect(FakeEventSource.live[0]).toBe(FakeEventSource.opened[FakeEventSource.opened.length - 1]);
  });
});
