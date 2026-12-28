import { describe, it, expect, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

import DrinkCard from "../src/components/customer/DrinkCard";
import DrinkGrid from "../src/components/customer/DrinkGrid";
import { statusCard, statusPill, statusRail } from "../src/utils/orderStatus";
import { translations, type TranslationKeys } from "../src/utils/translations";
import type { OrderStatus } from "../src/types";
import { aDrink } from "./helpers";

const t = (key: TranslationKeys) => translations.en[key] as string;

const cardActions = {
  onViewRecipe: vi.fn(),
  onOrder: vi.fn(),
  onToggleFavourite: vi.fn(),
  disabled: false,
  disabledText: "",
  loading: false,
  t,
};

// Names say what a drink is; amounts say how to make it. The guest gets the
// first whether or not the bartender shared the recipe.
describe("what is in a drink, as the guest reads it", () => {
  it("says what is in it when nobody wrote a description", () => {
    render(
      <DrinkCard
        {...cardActions}
        drink={aDrink({
          guest_description: null,
          ingredient_names: ["Campari", "rød vermouth"],
        })}
      />
    );

    expect(screen.getByText("Campari, rød vermouth")).toBeInTheDocument();
  });

  // Never both, or the card says overlapping things twice.
  it("keeps the description someone wrote instead", () => {
    render(
      <DrinkCard
        {...cardActions}
        drink={aDrink({
          guest_description: "Bitter, bubbly, orange.",
          ingredient_names: ["Campari", "rød vermouth"],
        })}
      />
    );

    expect(screen.getByText("Bitter, bubbly, orange.")).toBeInTheDocument();
    expect(screen.queryByText(/Campari/)).not.toBeInTheDocument();
  });

  it("opens the panel for a drink with no shared recipe but something in it", async () => {
    const onViewRecipe = vi.fn();
    render(
      <DrinkCard
        {...cardActions}
        onViewRecipe={onViewRecipe}
        drink={aDrink({ recipe: null, ingredient_names: ["Campari"] })}
      />
    );

    await userEvent.click(
      screen.getByRole("button", { name: t("viewIngredients") })
    );

    expect(onViewRecipe).toHaveBeenCalledOnce();
  });

  it("offers nothing to open for a drink with neither", () => {
    render(
      <DrinkCard
        {...cardActions}
        drink={aDrink({ recipe: null, ingredient_names: [] })}
      />
    );

    expect(
      screen.queryByRole("button", { name: t("viewIngredients") })
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: t("viewRecipe") })
    ).not.toBeInTheDocument();
  });
});

describe("a drink on the menu", () => {
  // in_stock arrives as 0 or 1, and used to be typed as a boolean.
  it("offers a drink that is in stock", async () => {
    const onOrder = vi.fn();
    render(
      <DrinkCard {...cardActions} onOrder={onOrder} drink={aDrink({ in_stock: 1 })} />
    );

    await userEvent.click(screen.getByRole("button", { name: /order/i }));

    expect(onOrder).toHaveBeenCalledOnce();
  });

  it("marks a favourite as one, and an ordinary drink as not", () => {
    const { rerender } = render(
      <DrinkCard {...cardActions} drink={aDrink({ is_favourite: 1 })} />
    );
    expect(
      screen.getByTitle("Remove from favourites")
    ).toBeInTheDocument();

    rerender(<DrinkCard {...cardActions} drink={aDrink({ is_favourite: 0 })} />);
    expect(screen.getByTitle("Add to favourites")).toBeInTheDocument();
  });

  it("shows a drink with no picture without breaking", () => {
    render(<DrinkCard {...cardActions} drink={aDrink({ image_url: null })} />);

    // Without a picture the name is set large in the picture's place, so it
    // appears twice; the heading is the one a screen reader announces.
    expect(screen.getByRole("heading", { name: "Negroni" })).toBeInTheDocument();
    expect(screen.queryByRole("img")).toBeNull();
  });
});

describe("a section of the menu", () => {
  const drinks = [
    aDrink({ id: 1, title: "Negroni" }),
    aDrink({ id: 2, title: "Aviation" }),
  ];

  it("lists every drink under its heading", () => {
    render(
      <DrinkGrid
        {...cardActions}
        drinks={drinks}
        heading="Gin"
      />
    );

    // The heading carries a count alongside the name.
    expect(screen.getByRole("heading", { name: "Gin · 2" })).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Negroni" })).toBeInTheDocument();
    expect(
      screen.getByRole("heading", { name: "Aviation" })
    ).toBeInTheDocument();
  });

  it("can be linked to from the menu on the left", () => {
    const { container } = render(
      <DrinkGrid
        {...cardActions}
        drinks={drinks}
        id="favourites"
        heading="Favourites"
      />
    );

    expect(container.querySelector("section")).toHaveAttribute(
      "id",
      "favourites"
    );
  });
});

describe("how an order looks at each step", () => {
  const every: OrderStatus[] = [
    "new",
    "accepted",
    "rejected",
    "ready",
    "processed",
  ];

  it("has a look for every step, with nothing left over", () => {
    for (const status of every) {
      expect(statusPill(status)).toBeTruthy();
      expect(statusRail(status)).toBeTruthy();
      expect(statusCard(status)).toBeTruthy();
    }
  });

  it("tells the steps apart by more than one thing", () => {
    // The card and the bar down the left edge both have to differ, so an
    // order is still readable to someone who cannot pick out the colours.
    expect(new Set(every.map(statusCard)).size).toBe(every.length);
    expect(new Set(every.map(statusRail)).size).toBe(every.length);
  });
});
