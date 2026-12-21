import React, { useEffect, useState } from "react";
import { saidPlainly } from "../utils/apiErrors";
import { Coffee } from "lucide-react";
import { useLocation, useNavigate } from "react-router-dom";
import { useApp } from "../hooks/useApp";
import { useSessionManager } from "../hooks/useSessionManager";
import type { Drink } from "../types";
import { useTranslation } from "../utils/translations";
import { ordersAreClosed } from "../utils/lastOrders";
import { useGuestMenu } from "../hooks/useGuestMenu";
import { useCloseOnEscape } from "../hooks/useCloseOnEscape";
import RandomDrinkModal from "./RandomDrinkModal";
import ConfirmOrderModal from "./customer/ConfirmOrderModal";
import DrinkGrid from "./customer/DrinkGrid";
import GuestShell from "./customer/GuestShell";
import OrderPlacedModal from "./customer/OrderPlacedModal";
import PastOrdersPanel from "./customer/PastOrdersPanel";
import {
  FilterSheet,
  MenuChipRail,
  MenuSidebar,
  MenuSurpriseRow,
} from "./customer/MenuFilters";

/** Statuses that mean a guest still has a drink on the go. */
const IN_PROGRESS = ["new", "accepted", "ready"];

const CustomerInterface: React.FC = () => {
  const {
    currentBar,
    customerName,
    drinks,
    language,
    loading,
    orders,
    setViewingRecipe,
    setLoading,
    setError,
    apiCall,
  } = useApp();

  const t = useTranslation(language);
  const { clearSession } = useSessionManager();
  const navigate = useNavigate();
  const location = useLocation();

  const menu = useGuestMenu();

  // History is a panel over the menu rather than a screen instead of it, but
  // it still has an address, so it can be linked to and backed out of.
  const historyOpen = location.pathname.endsWith("/past-orders");

  const [showOrderPlaced, setShowOrderPlaced] = useState(false);
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [randomDrink, setRandomDrink] = useState<Drink | null>(null);
  // The drink a guest has tapped but not yet said yes to.
  const [pendingDrink, setPendingDrink] = useState<Drink | null>(null);

  // Escape closes the surprise-me pick.
  useCloseOnEscape(() => setRandomDrink(null), !!randomDrink);

  // Last orders: what is already in still arrives, nothing new goes in.
  // Re-read on a timer so a guest holding the menu open at one minute to
  // sees it close, rather than finding out by tapping Order.
  const [now, setNow] = useState(() => Date.now());
  const closed = ordersAreClosed(currentBar, now);

  useEffect(() => {
    const closesAt = currentBar?.last_orders_at;
    if (!closesAt || closed) return;

    const wait = new Date(closesAt).getTime() - Date.now();
    if (wait <= 0 || wait > 2 ** 31 - 1) return;

    const timer = setTimeout(() => setNow(Date.now()), wait);
    return () => clearTimeout(timer);
  }, [currentBar?.last_orders_at, closed]);

  // The bar sets how many drinks a guest can have on the way at once.
  const inProgress = orders.filter(
    (order) =>
      order.customer_name === customerName && IN_PROGRESS.includes(order.status)
  );
  const limit = currentBar?.max_active_orders ?? 1;
  const atLimit = inProgress.length >= limit;
  const limitText =
    limit === 1
      ? t("oneOrderLimit")
      : t("orderLimit").replace("{n}", String(limit));

  const placeOrder = async (drink: Drink) => {
    if (atLimit) {
      alert(limitText);
      return false;
    }

    setLoading(true);
    try {
      await apiCall("/orders", {
        method: "POST",
        body: JSON.stringify({
          barId: currentBar!.id,
          customerName,
          drinkId: drink.id,
        }),
      });
      setShowOrderPlaced(true);
      await menu.refreshOrders();
      return true;
    } catch (err) {
      setError(saidPlainly(err, t, "errorOrderFailed"));
      return false;
    } finally {
      setLoading(false);
    }
  };

  const confirmOrder = async () => {
    const drink = pendingDrink;
    if (!drink) return;

    setPendingDrink(null);
    const placed = await placeOrder(drink);

    // Ordering again closes the history, because what matters next is the
    // drink coming, which the dock is carrying.
    if (placed && historyOpen) navigate("/customer");
  };

  const toggleFavourite = async (drink: Drink) => {
    if (!currentBar || !customerName) return;

    try {
      await apiCall(`/drinks/bar/${currentBar.id}/favourites`, {
        method: drink.is_favourite ? "DELETE" : "POST",
        body: JSON.stringify({ customerName, drinkId: drink.id }),
      });

      await Promise.all([menu.refreshDrinks(), menu.refreshFavourites()]);
    } catch (err) {
      setError(
        saidPlainly(err, t, "errorFavouriteFailed")
      );
    }
  };

  const cancelOrder = async (orderId: number) => {
    if (!currentBar || !customerName) return;
    if (!window.confirm(t("confirmCancelOrder"))) return;

    setLoading(true);
    try {
      await apiCall(`/orders/${orderId}`, {
        method: "DELETE",
        body: JSON.stringify({ barId: currentBar.id, customerName }),
      });
      await menu.refreshOrders();
    } catch (err) {
      setError(saidPlainly(err, t, "errorCancelFailed"));
    } finally {
      setLoading(false);
    }
  };

  /** Any drink but the one already showing, so a second go feels like one. */
  const pickRandom = () => {
    const pool =
      menu.available.length > 1 && randomDrink
        ? menu.available.filter((d) => d.id !== randomDrink.id)
        : menu.available;

    if (pool.length === 0) return;
    setRandomDrink(pool[Math.floor(Math.random() * pool.length)]);
  };

  const canSurprise =
    menu.available.length > 0 && !atLimit && !closed && !loading;

  // The same handful of props go to every section of the menu.
  const cardActions = {
    onViewRecipe: setViewingRecipe,
    onOrder: setPendingDrink,
    onToggleFavourite: toggleFavourite,
    disabled: atLimit || closed || loading,
    disabledText: closed ? t("orderingClosed") : limitText,
    loading,
    t,
  };

  const filters = {
    categories: menu.categories,
    spirits: menu.spirits,
    byCategory: menu.byCategory,
    bySpirit: menu.bySpirit,
    filter: menu.filter,
    onFilter: menu.setFilter,
    t,
  };

  const nothingToShow =
    menu.spirits.length === 0 &&
    menu.categories.length === 0 &&
    menu.favourites.length === 0;

  return (
    <GuestShell
      onCancelOrder={cancelOrder}
      loading={loading}
      underHeader={
        <>
          <MenuChipRail
            {...filters}
            favouriteCount={menu.favourites.length}
            totalCount={menu.available.length}
            onOpenFilters={() => setFiltersOpen(true)}
          />
          <MenuSurpriseRow
            canSurprise={canSurprise}
            onSurpriseMe={pickRandom}
            t={t}
          />
        </>
      }
    >
      {filtersOpen && (
        <FilterSheet
          {...filters}
          onFilter={(next) => {
            menu.setFilter(next);
            setFiltersOpen(false);
          }}
          onClose={() => setFiltersOpen(false)}
        />
      )}

      {showOrderPlaced && (
        <OrderPlacedModal onClose={() => setShowOrderPlaced(false)} t={t} />
      )}

      {historyOpen && (
        <PastOrdersPanel
          orders={orders}
          drinks={drinks}
          customerName={customerName}
          inProgress={inProgress.length}
          atLimit={atLimit}
          loading={loading}
          dialogOnTop={!!pendingDrink}
          t={t}
          onClose={() => navigate("/customer")}
          onOrderAgain={setPendingDrink}
          onNotMe={clearSession}
        />
      )}

      {pendingDrink && (
        <ConfirmOrderModal
          drink={pendingDrink}
          onConfirm={confirmOrder}
          onCancel={() => setPendingDrink(null)}
          loading={loading}
          t={t}
        />
      )}

      {randomDrink && (
        <RandomDrinkModal
          drink={randomDrink}
          visible
          // No second asking here: this panel names the drink and is already
          // the guest saying yes to it.
          onOrder={() => {
            const chosen = randomDrink;
            setRandomDrink(null);
            placeOrder(chosen);
          }}
          onTryAnother={pickRandom}
          onCancel={() => setRandomDrink(null)}
          loading={loading}
          hasOrderInProgress={atLimit}
          t={t}
        />
      )}

      <div className="max-w-7xl mx-auto flex">
        <MenuSidebar
          {...filters}
          favouriteCount={menu.favourites.length}
          totalCount={menu.available.length}
          canSurprise={canSurprise}
          onSurpriseMe={pickRandom}
        />

        <div className="flex-1 min-w-0 px-4 lg:px-6 py-6 space-y-8">
          {closed && (
            <div className="p-4 rounded-md border-2 border-border-strong bg-surface-sunken">
              <p className="text-heading">{t("barClosed")}</p>
              <p className="text-body text-text-muted mt-0.5">
                {t("barClosedHelp")}
              </p>
            </div>
          )}

          {nothingToShow ? (
            <div className="p-8 text-center text-text-muted">
              <Coffee className="w-12 h-12 mx-auto mb-3 opacity-50" />
              <p className="text-body">{t("noDrinksAvailable")}</p>
            </div>
          ) : (
            <>
              {menu.favourites.length > 0 && (
                <DrinkGrid
                  id="favourites"
                  className="mb-8"
                  heading={t("favourites")}
                  drinks={menu.favourites}
                  {...cardActions}
                />
              )}

              {menu.filter.type === "category" && (
                <DrinkGrid
                  heading={menu.filter.value}
                  drinks={menu.filtered}
                  {...cardActions}
                />
              )}

              {menu.filter.type === "spirit" && (
                <DrinkGrid
                  heading={menu.filter.value}
                  drinks={menu.filtered}
                  {...cardActions}
                />
              )}

              {menu.filter.type === "all" && (
                <>
                  {menu.categories.map((category) => (
                    <DrinkGrid
                      key={category}
                      id={`category-${category.replace(/[^a-zA-Z0-9]/g, "")}`}
                      heading={category}
                      drinks={menu.byCategory[category]}
                      {...cardActions}
                    />
                  ))}

                  {menu.spirits.map((spirit) => (
                    <DrinkGrid
                      key={spirit}
                      id={`spirit-${spirit.replace(/[^a-zA-Z0-9]/g, "")}`}
                      heading={spirit}
                      drinks={menu.bySpirit[spirit]}
                      {...cardActions}
                    />
                  ))}
                </>
              )}
            </>
          )}
        </div>
      </div>
    </GuestShell>
  );
};

export default CustomerInterface;
