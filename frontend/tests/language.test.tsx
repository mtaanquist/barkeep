import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

import App from "../src/App";
import { translations } from "../src/utils/translations";
import ChangePasswordModal from "../src/components/customer/ChangePasswordModal";
import {
  aBar,
  aDrink,
  fakeApi,
  FakeEventSource,
  signIn,
  withApp,
} from "./helpers";

const LANGUAGE_KEY = "homeBarSystem_language";

/** Serves the bar list a guest sees on the landing page. */
const serve = (bar = aBar()) =>
  fakeApi((path) => {
    if (path === "/api/bars") return [bar];
    if (path.includes("/bars/1")) return bar;
    return undefined;
  });

beforeEach(() => {
  FakeEventSource.reset();
  vi.stubGlobal("EventSource", FakeEventSource);
  window.history.pushState({}, "", "/");
});

afterEach(() => {
  vi.unstubAllGlobals();
  localStorage.clear();
  window.history.pushState({}, "", "/");
});

describe("choosing a language on the landing page", () => {
  // The bug: picking a bar used to overwrite the guest's choice with the bar's
  // own language (usually English), so Dansk was lost the moment they moved on.
  it("keeps the guest's Dansk choice when they pick an English bar", async () => {
    serve(aBar({ language: "en" }));
    render(<App />);

    await userEvent.click(await screen.findByRole("button", { name: "Dansk" }));
    await userEvent.click(
      await screen.findByRole("button", { name: /The Spotted Cow/ })
    );

    // The login screen is now in Danish, and stays that way.
    expect(
      await screen.findByRole("button", { name: "Gæst login" })
    ).toBeTruthy();
    expect(JSON.parse(localStorage.getItem(LANGUAGE_KEY) ?? '""')).toBe("da");
  });

  // A guest who never touches the toggle still gets the bar's own language.
  it("falls back to the bar's language when the guest has not chosen", async () => {
    serve(aBar({ language: "da" }));
    render(<App />);

    await userEvent.click(
      await screen.findByRole("button", { name: /The Spotted Cow/ })
    );

    expect(
      await screen.findByRole("button", { name: "Gæst login" })
    ).toBeTruthy();
  });
});

// A Danish bar telling a guest "Drink is currently out of stock" is worse than
// telling them nothing useful — the server writes in English.
describe("what a guest is told when something goes wrong", () => {
  it("says it in the bar's language, not the server's", async () => {
    signIn({ bar: aBar({ language: "da" }) });

    fakeApi((path, options) => {
      if (path.includes("/favourites/")) return [];
      if (path.includes("/drinks/bar/"))
        return [aDrink({ id: 1, title: "Negroni" })];
      if (path.includes("/orders/bar/")) return [];
      if (path === "/api/orders" && options.method === "POST") return undefined;
      return undefined;
    });

    window.history.pushState({}, "", "/customer");
    render(<App />);

    await userEvent.click(
      (await screen.findAllByRole("button", { name: "Bestil" }))[0]
    );
    // Ordering asks first, in the bar's language as well.
    await userEvent.click(
      screen.getByRole("button", { name: "Ja, bestil den" })
    );

    expect(
      await screen.findByText(/Noget gik galt\. Din bestilling blev ikke lagt/)
    ).toBeInTheDocument();
  });
});

// These screens skipped the translations, so a Danish bar showed English.
describe("Danish all the way through", () => {
  it("says the landing page and the sign-in in Danish", async () => {
    serve(aBar({ language: "en" }));
    render(<App />);

    await userEvent.click(await screen.findByRole("button", { name: "Dansk" }));
    expect(await screen.findByText("Kom i gang")).toBeTruthy();

    await userEvent.click(
      await screen.findByRole("button", { name: /The Spotted Cow/ })
    );
    expect(await screen.findByText("Log ind på The Spotted Cow")).toBeTruthy();
    expect(screen.getByRole("button", { name: /Skift bar/ })).toBeTruthy();

    // The eye next to the password had nothing for a screen reader to say.
    await userEvent.click(screen.getByRole("button", { name: "Gæst login" }));
    const eye = screen.getByRole("button", { name: "Vis adgangskode" });
    await userEvent.click(eye);
    expect(
      screen.getByRole("button", { name: "Skjul adgangskode" })
    ).toBeTruthy();
  });

  // A three-letter password got the server's English back in a Danish bar.
  it("says a new password is too short before sending it", async () => {
    const bar = aBar({ language: "da" });
    signIn({ bar });
    const api = serve(bar);

    render(<ChangePasswordModal onClose={() => {}} />, { wrapper: withApp });

    await userEvent.type(screen.getByPlaceholderText("Nuværende adgangskode"), "gammel");
    await userEvent.type(screen.getByPlaceholderText("Ny adgangskode"), "abc");
    await userEvent.type(screen.getByPlaceholderText(translations.da.repeatNewPassword), "abc");
    await userEvent.click(screen.getByRole("button", { name: "Skift adgangskode" }));

    expect(
      await screen.findByText("Adgangskoden skal være på mindst 4 tegn")
    ).toBeTruthy();
    expect(api.calls.some((call) => call.method === "PUT")).toBe(false);
  });
});
