import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

import App from "../src/App";
import {
  aBar,
  fakeApi,
  FakeEventSource,
  Refusal,
  signIn,
} from "./helpers";

const SUMMER = {
  id: 4,
  bar_id: 1,
  name: "Sommer",
  created_at: "2026-07-13 12:00:00",
};

beforeEach(() => {
  FakeEventSource.reset();
  vi.stubGlobal("EventSource", FakeEventSource);
  vi.stubGlobal("confirm", () => true);
  signIn({ as: "bartender", bar: aBar({ language: "da" }) });
  fakeApi((path, options) => {
    if (path === "/api/categories/4" && options.method === "DELETE")
      return new Refusal(400, {
        error:
          "Cannot delete category: 2 drink(s) are assigned to this category. Please reassign or remove those drinks first.",
        code: "category_in_use",
      });
    if (path.includes("/categories/bar/")) return [SUMMER];
    if (path.includes("/drinks/bar/")) return [];
    if (path.includes("/orders/bar/")) return [];
    return undefined;
  });
  window.history.pushState({}, "", "/bartender/categories");
});

afterEach(() => {
  vi.unstubAllGlobals();
  window.history.pushState({}, "", "/");
});

// A Danish bar was shown the server's own English when something went wrong.
describe("a Danish bartender", () => {
  it("is told in Danish why a category cannot go", async () => {
    render(<App />);

    await userEvent.click(
      await screen.findByRole("button", { name: "Slet kategori" })
    );

    expect(
      await screen.findByText(
        "Der er stadig drinks i denne kategori. Flyt dem til en anden først."
      )
    ).toBeInTheDocument();
    expect(screen.queryByText(/Cannot delete category/)).toBeNull();
  });

  it("sees when a category was made in Danish", async () => {
    render(<App />);

    expect(await screen.findByText("Oprettet 13.7.2026")).toBeInTheDocument();
  });
});
