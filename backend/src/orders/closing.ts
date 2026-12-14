import type { Bar } from "../../../shared/types.js";
import type { BarRow } from "../db/queries.js";

/**
 * Whether the bar is taking orders. Two ways it can stop: the bartender
 * flicks the switch, or the time they set for last orders has come round.
 *
 * Worked out when it is asked rather than by a timer, so a restart in the
 * middle of the evening cannot lose it.
 */
export function ordersAreClosed(
  bar: Pick<Bar, "orders_closed" | "last_orders_at">,
  now: Date = new Date()
): boolean {
  if (bar.orders_closed === 1) return true;
  if (!bar.last_orders_at) return false;

  const closesAt = new Date(bar.last_orders_at);
  return !Number.isNaN(closesAt.getTime()) && now >= closesAt;
}

/** Long enough that a closing this old was last night's, not tonight's. */
export const NEW_PARTY_AFTER_MS = 6 * 60 * 60 * 1000;

/**
 * Whether the bar was closed at an earlier party, so a bartender signing in
 * now should open it again. A closing from tonight is left alone, so a second
 * tablet signing in at 01:00 doesn't undo last orders.
 */
export function closedAtEarlierParty(
  bar: Pick<BarRow, "orders_closed" | "orders_closed_at" | "last_orders_at">,
  now: number = Date.now()
): { clearSwitch: boolean; clearLastOrders: boolean } {
  const longAgo = (when: number) => now - when >= NEW_PARTY_AFTER_MS;
  const lastOrders = bar.last_orders_at ? new Date(bar.last_orders_at).getTime() : NaN;

  return {
    // Closed before this was recorded counts as long ago, as it always did.
    clearSwitch:
      bar.orders_closed === 1 &&
      (bar.orders_closed_at === null || longAgo(bar.orders_closed_at)),
    // A time still to come is tonight's plan; keep it.
    clearLastOrders:
      bar.last_orders_at !== null &&
      (Number.isNaN(lastOrders) || longAgo(lastOrders)),
  };
}
