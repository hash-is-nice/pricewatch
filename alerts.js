// PriceWatch alert rules: given a watch and a fresh price reading, decide
// whether to notify. No Chrome APIs in here, so it runs in node for tests.
//
// With no target price: alert on any drop from the last price.
// With a target price:  stay quiet until the price is at or under the target,
//   then alert when it first gets there, again on each new low after that,
//   and again if it climbs back above the target and returns a day or more later.
//   A price that flickers either side of the target does not alert every time.
//
// Every alert is also remembered on the watch as watch.drop, so the popup and
// the toolbar badge can show it even if the desktop notification never appears.

(function (root) {
  "use strict";

  const EPSILON = 0.005; // prices closer than half a penny count as equal
  const REARM_MS = 24 * 60 * 60 * 1000;

  function clearAlertMemory(watch) {
    watch.lastAlertedPrice = null;
    watch.lastAlertedAt = null;
    watch.aboveSinceAlert = false;
  }

  // Remember "the user already knows about this price" without notifying.
  function silence(watch, price, now) {
    watch.lastAlertedPrice = price;
    watch.lastAlertedAt = now;
    watch.aboveSinceAlert = false;
  }

  // Cleans up what the user typed. Returns a number, null for "no target",
  // or undefined when it isn't a usable price.
  function parseTarget(input) {
    if (input == null || input === "") return null;
    let n = input;
    if (typeof input !== "number") {
      let text = String(input).replace(/[£$€\s]/g, "");
      // "12,50" is twelve and a half; "1,250" and "1,250.00" are thousands.
      text = /^\d+,\d{1,2}$/.test(text) ? text.replace(",", ".") : text.replace(/,/g, "");
      n = Number(text);
    }
    if (!Number.isFinite(n) || n > 1e9) return undefined;
    const rounded = Math.round(n * 100) / 100;
    return rounded > 0 ? rounded : undefined; // a fraction of a penny is not a price
  }

  // Sets or clears the target on a watch. If the price is already under the
  // new target nothing has changed for the user, so that price is remembered
  // quietly and only further drops will alert. A remembered "under your
  // target" drop goes when the price is no longer under the new target.
  function setTarget(watch, target, now) {
    watch.targetPrice = target;
    clearAlertMemory(watch);
    const alreadyUnder = target != null && watch.lastPrice != null && watch.lastPrice <= target + EPSILON;
    if (alreadyUnder) silence(watch, watch.lastPrice, now);
    else if (watch.drop && watch.drop.kind === "target") watch.drop = null;
    return { alreadyUnder };
  }

  // Folds a reading { price, currency, from } into the watch and returns
  // { alert, skipped }. alert is null or { kind: "drop" | "target", was, now,
  // target, currency }. skipped is "currency" when the reading was ignored.
  //   via        "tab" (the page the user has open) or "fetch"
  function applyReading(watch, r, { now, via }) {
    const hadPrice = watch.lastPrice != null;
    const currencyChanged = Boolean(hadPrice && watch.currency && r.currency && r.currency !== watch.currency);
    if (currencyChanged && via !== "tab") {
      // A background fetch came back in another currency (shops convert by
      // location). Comparing £ with $ would be nonsense, so keep what we have.
      return { alert: null, skipped: "currency" };
    }

    const kindChanged = hadPrice && Boolean(watch.priceFrom) !== Boolean(r.from); // exact price vs "from" price
    const comparable = hadPrice && !currencyChanged && !kindChanged;
    const currency = r.currency || (currencyChanged ? null : watch.currency) || null;
    const target = watch.targetPrice > 0 ? watch.targetPrice : null;
    const was = comparable ? watch.lastPrice : null;
    let alert = null;

    if (target != null) {
      const hit = r.price <= target + EPSILON;
      if (currencyChanged || kindChanged) {
        // Not a like-for-like price. Take it as the new starting point, quietly.
        if (hit) silence(watch, r.price, now);
        else clearAlertMemory(watch);
      } else if (!hit) {
        if (watch.lastAlertedPrice != null) watch.aboveSinceAlert = true;
      } else {
        const first = watch.lastAlertedPrice == null;
        const newLow = !first && r.price < watch.lastAlertedPrice - EPSILON;
        const backAgain = !first && watch.aboveSinceAlert && now - (watch.lastAlertedAt || 0) >= REARM_MS;
        if (first || newLow || backAgain) {
          alert = { kind: "target", was, now: r.price, target, currency };
          silence(watch, r.price, now);
        } else {
          watch.aboveSinceAlert = false;
        }
      }
    } else if (comparable && r.price < watch.lastPrice - EPSILON) {
      alert = { kind: "drop", was, now: r.price, target: null, currency };
    }

    // Remember the alert until the price moves again. "seen" turns true when
    // the popup has shown it, which is what clears the toolbar badge.
    const moved = !comparable || Math.abs(r.price - watch.lastPrice) > EPSILON;
    if (alert) watch.drop = { kind: alert.kind, was, at: now, seen: false };
    else if (watch.drop && moved) watch.drop = null;

    watch.lastPrice = r.price;
    watch.currency = currency;
    watch.priceFrom = Boolean(r.from);
    return { alert, skipped: null };
  }

  // How many watches have a drop the user has not looked at yet.
  function unseenCount(watches) {
    return watches.filter((w) => w.drop && !w.drop.seen).length;
  }

  // Marks remembered drops as looked at. Returns true if any changed.
  // only: a list of { id, at } naming the drops that were actually shown;
  // leave it out to mark every drop.
  function markSeen(watches, only) {
    let changed = false;
    for (const w of watches) {
      if (only && !only.some((d) => d && d.id === w.id && d.at === w.drop?.at)) continue;
      if (w.drop && !w.drop.seen) {
        w.drop.seen = true;
        changed = true;
      }
    }
    return changed;
  }

  const api = { EPSILON, REARM_MS, parseTarget, setTarget, applyReading, unseenCount, markSeen };
  root.PriceAlerts = api;
  if (typeof module !== "undefined" && module.exports) module.exports = api;
})(typeof globalThis !== "undefined" ? globalThis : this);
