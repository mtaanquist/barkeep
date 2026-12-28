import React, { useEffect, useMemo, useState } from "react";
import { useApp } from "../../hooks/useApp";
import type { Bar, Language } from "../../types";
import { useTranslation } from "../../utils/translations";
import Field from "../shared/Field";
import ToggleRow from "../shared/ToggleRow";
import { nextTimeOfDay, timeOfDay } from "../../utils/lastOrders";
import { ApiError } from "../../utils/api";

const INPUT =
  "h-14 px-3.5 rounded-md border border-border bg-surface-raised text-body focus:outline-none focus:border-border-strong focus:shadow-focus";

const SettingsTab: React.FC = () => {
  const {
    currentBar,
    language,
    loading,
    setCurrentBar,
    setLanguage,
    setLoading,
    setError,
    apiCall,
  } = useApp();

  const t = useTranslation(language);

  // What the bar is set to now. The form shows this plus whatever has been
  // typed, so a change saved from another screen shows up here too.
  const stored = useMemo(
    () => ({
      name: currentBar?.name ?? "",
      language: (currentBar?.language ?? "en") as Language,
      skipApproval: currentBar?.skip_approval === 1,
      ordersClosed: currentBar?.orders_closed === 1,
      lastOrdersAt: timeOfDay(currentBar?.last_orders_at ?? null),
      maxActiveOrders: currentBar?.max_active_orders ?? 1,
    }),
    [currentBar]
  );

  type Edits = Partial<
    typeof stored & {
      newGuestPassword: string;
      newBartenderPassword: string;
      currentBartenderPassword: string;
    }
  >;
  const [edits, setEdits] = useState<Edits>({});
  const form = {
    newGuestPassword: "",
    newBartenderPassword: "",
    currentBartenderPassword: "",
    ...stored,
    ...edits,
  };

  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [linkRotated, setLinkRotated] = useState(false);

  // The copy held since sign-in may be old, so ask for the bar as it is now.
  const barId = currentBar?.id;
  useEffect(() => {
    if (!barId) return;
    let cancelled = false;
    apiCall<Bar>(`/bars/${barId}`)
      .then((bar) => {
        if (!cancelled) setCurrentBar(bar);
      })
      .catch(() => {
        // Keep showing what we have.
      });
    return () => {
      cancelled = true;
    };
  }, [barId, apiCall, setCurrentBar]);

  const update = (patch: Edits) => {
    setEdits((prev) => ({ ...prev, ...patch }));
    setSaved(false);
  };

  /** Only what was actually changed, so saving never undoes someone else. */
  const changes = () => {
    const changed = <K extends keyof typeof stored>(key: K) =>
      edits[key] !== undefined && edits[key] !== stored[key];
    const body: Record<string, unknown> = {};

    if (changed("name")) body.name = form.name.trim();
    if (changed("language")) body.language = form.language;
    if (changed("skipApproval")) body.skipApproval = form.skipApproval;
    if (changed("ordersClosed")) body.ordersClosed = form.ordersClosed;
    // A clock face means the next time it reads that, which after ten in the
    // evening is tomorrow morning. Sent only when changed, or saving after
    // last orders would push it on a day and reopen the bar.
    if (changed("lastOrdersAt"))
      body.lastOrdersAt = form.lastOrdersAt
        ? nextTimeOfDay(form.lastOrdersAt).toISOString()
        : null;
    if (changed("maxActiveOrders"))
      body.maxActiveOrders = form.maxActiveOrders;
    // Left out entirely when blank, so a code is never cleared by saving
    // something else on the page.
    if (form.newGuestPassword) body.newGuestPassword = form.newGuestPassword;
    if (form.newBartenderPassword) {
      body.newBartenderPassword = form.newBartenderPassword;
      body.currentBartenderPassword = form.currentBartenderPassword;
    }
    return body;
  };

  // Everyone still holding the old QR code is out, so it asks first.
  const rotateLink = async () => {
    if (!currentBar || !confirm(t("confirmRotateGuestLink"))) return;

    setSaving(true);
    try {
      await apiCall(`/bars/${currentBar.id}/rotate-guest-link`, {
        method: "POST",
      });
      setLinkRotated(true);
    } catch (err) {
      setError(err instanceof Error ? err.message : t("errorGeneric"));
    } finally {
      setSaving(false);
    }
  };

  const save = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!currentBar) return;

    const body = changes();
    // Nothing to send; the server would only say so.
    if (Object.keys(body).length === 0) {
      setSaved(true);
      return;
    }

    setSaving(true);
    setLoading(true);

    try {
      const bar = await apiCall<Bar>(`/bars/${currentBar.id}`, {
        method: "PUT",
        body: JSON.stringify(body),
      });

      setCurrentBar(bar);
      setEdits({});
      // The app reads in whatever the bar is set to, so this takes effect
      // on the screen you are looking at.
      setLanguage(bar.language);
      setSaved(true);
    } catch (err) {
      setError(
        err instanceof ApiError && err.code === "password_incorrect"
          ? t("errorWrongPassword")
          : err instanceof ApiError && err.code === "bar_name_taken"
            ? t("errorBarNameTaken")
            : err instanceof Error
              ? err.message
              : t("errorGeneric")
      );
    } finally {
      setSaving(false);
      setLoading(false);
    }
  };

  return (
    <form onSubmit={save} className="max-w-160 xl:max-w-none">
      <div className="bg-surface border border-border rounded-md overflow-hidden">
        <div className="px-5 py-4 border-b border-border">
          <h2 className="text-heading">{t("barSettings")}</h2>
        </div>

        {/* Two columns where there is room: what the bar is on the left,
            how it is run and who gets in on the right. */}
        <div className="xl:flex xl:items-stretch">
          <div className="xl:w-160 xl:shrink-0 xl:border-r xl:border-border">
            <div className="px-5 py-4.5 flex flex-col gap-4">
              <span className="font-mono text-caption uppercase text-text-muted">
                {t("sectionTheBar")}
              </span>

              <Field label={t("barName")} hint={t("barNameHelp")}>
                <input
                  type="text"
                  value={form.name}
                  onChange={(e) => update({ name: e.target.value })}
                  className={INPUT}
                  required
                  minLength={2}
                />
              </Field>

              <Field label={t("language")}>
                <select
                  value={form.language}
                  onChange={(e) =>
                    update({ language: e.target.value as Language })
                  }
                  className={INPUT}
                >
                  <option value="en">{t("englishName")}</option>
                  <option value="da">{t("danishName")}</option>
                </select>
              </Field>

              <ToggleRow
                on={form.skipApproval}
                onChange={(skipApproval) => update({ skipApproval })}
                title={t("autoAccept")}
                help={t("autoAcceptHelp")}
              />
            </div>
          </div>

          <div className="flex-1 min-w-0 border-t border-border xl:border-t-0">
            {/* The one group here that gets used during the party. */}
            <div className="px-5 py-4.5 flex flex-col gap-4">
              <span className="font-mono text-caption uppercase text-text-muted">
                {t("queue")}
              </span>

              <ToggleRow
                on={form.ordersClosed}
                onChange={(ordersClosed) => update({ ordersClosed })}
                title={t("ordersClosedLabel")}
                help={t("ordersClosedHelp")}
              />

              <Field
                label={t("lastOrdersTime")}
                hint={t("lastOrdersTimeHelp")}
              >
                <input
                  type="time"
                  value={form.lastOrdersAt}
                  onChange={(e) => update({ lastOrdersAt: e.target.value })}
                  className={`${INPUT} w-40`}
                />
              </Field>

              <Field
                label={t("maxActiveOrders")}
                hint={t("maxActiveOrdersHelp")}
              >
                <input
                  type="number"
                  min={1}
                  max={10}
                  value={form.maxActiveOrders}
                  onChange={(e) =>
                    update({ maxActiveOrders: Number(e.target.value) })
                  }
                  className={`${INPUT} w-24`}
                />
              </Field>
            </div>

            <div className="h-px bg-border" />

            <div className="px-5 py-4.5 flex flex-col gap-4">
              <span className="font-mono text-caption uppercase text-text-muted">
                {t("sectionAccess")}
              </span>

              {/* Only ever a new one: the codes are stored hashed, so there is
              nothing to show and nothing to reveal. */}
              <Field label={t("guestCode")} hint={t("guestCodeHelp")}>
                <input
                  type="text"
                  autoComplete="off"
                  value={form.newGuestPassword}
                  onChange={(e) => update({ newGuestPassword: e.target.value })}
                  placeholder={t("codeUnchanged")}
                  className={INPUT}
                />
              </Field>

              <Field label={t("bartenderCode")} hint={t("codeUnchanged")}>
                <input
                  type="password"
                  autoComplete="new-password"
                  value={form.newBartenderPassword}
                  onChange={(e) =>
                    update({ newBartenderPassword: e.target.value })
                  }
                  className={INPUT}
                />
              </Field>

              {/* Asked for only when changing it, so a tablet left signed in
              can't be used to lock the host out. */}
              {form.newBartenderPassword && (
                <Field label={t("currentBartenderCode")}>
                  <input
                    type="password"
                    autoComplete="current-password"
                    required
                    value={form.currentBartenderPassword}
                    onChange={(e) =>
                      update({ currentBartenderPassword: e.target.value })
                    }
                    className={INPUT}
                  />
                </Field>
              )}

              <div className="flex flex-col gap-1.5">
                <span className="text-label">{t("guestLink")}</span>
                <div className="flex items-center gap-3">
                  <button
                    type="button"
                    onClick={rotateLink}
                    disabled={saving || loading}
                    className="h-14 px-4 shrink-0 rounded-md border border-border-strong bg-surface-raised text-label transition-colors duration-(--duration-instant) hover:bg-surface-sunken disabled:opacity-50 disabled:cursor-not-allowed cursor-pointer"
                  >
                    {t("rotateGuestLink")}
                  </button>
                  {linkRotated && (
                    <p role="status" className="text-body text-text-muted">
                      {t("guestLinkRotated")}
                    </p>
                  )}
                </div>
                <span className="text-body text-text-muted">
                  {t("rotateGuestLinkHelp")}
                </span>
              </div>
            </div>
          </div>
        </div>

        <div className="px-5 py-3 border-t border-border bg-surface-sunken flex items-center gap-3">
          {saved && (
            <p
              role="status"
              className="font-mono text-caption uppercase text-text-muted"
            >
              {t("settingsSaved")}
            </p>
          )}
          <span className="flex-1" />
          <button
            type="submit"
            disabled={saving || loading || form.name.trim().length < 2}
            className="h-14 px-5 rounded-md bg-text text-text-inverse text-label transition-colors duration-(--duration-instant) hover:bg-neutral-800 disabled:bg-disabled-bg disabled:text-disabled-fg disabled:cursor-not-allowed cursor-pointer"
          >
            {saving ? t("savingSettings") : t("saveSettings")}
          </button>
        </div>
      </div>
    </form>
  );
};

export default SettingsTab;
