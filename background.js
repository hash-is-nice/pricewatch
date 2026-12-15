// PriceWatch service worker (the extension's background script).
// It keeps the list of watches, checks prices on a timer, sends notifications
// and keeps the toolbar badge up to date. Price reading lives in extract.js,
// alert rules in alerts.js.

importScripts("extract.js", "alerts.js");

const X = self.PriceExtract;
const A = self.PriceAlerts;

const CHECK_ALARM = "pricewatch-check";
const ALARM_PERIOD_MIN = 60; // how often Chrome wakes this worker
const CHECK_EVERY_MS = 60 * 60 * 1000; // how often each watch is checked
const DUE_SLACK_MS = 5 * 60 * 1000; // alarms drift a little; don't skip a whole hour over a few seconds
const FETCH_TIMEOUT_MS = 15000;
const TAB_TIMEOUT_MS = 3000; // how long an open tab gets to answer before the background fetch is used
const MAX_PAGE_BYTES = 2 * 1024 * 1024; // read at most this much of a page
const RUN_BUDGET_MS = 4 * 60 * 1000; // Chrome stops a worker that works for about five minutes
const MAX_PRICE = 1e9;
const PENDING_ADD_MS = 2 * 60 * 1000; // how long a "Watch" press waits for the permission prompt

// ------------------------------------------------------------------ timer

async function ensureAlarm() {
  // Only create the alarm when it is missing: creating it again restarts the countdown.
  const existing = await chrome.alarms.get(CHECK_ALARM);
  if (!existing) chrome.alarms.create(CHECK_ALARM, { delayInMinutes: 1, periodInMinutes: ALARM_PERIOD_MIN });
}

// Chrome forgets the badge when it restarts, so it is put back here too.
async function wake() {
  await ensureAlarm();
  await updateBadge();
  // Left over from an early version that had licence keys. Nothing reads it now.
  await chrome.storage.local.remove("license");
}

// PriceWatch only reads the sites you have said yes to (Chrome asks the first
// time you watch something on a shop). This checks one address.
async function allowed(url) {
  const pattern = X.sitePattern(url);
  if (!pattern) return false;
  return chrome.permissions.contains({ origins: [pattern] }).catch(() => false);
}

chrome.runtime.onInstalled.addListener(wake);
chrome.runtime.onStartup.addListener(wake);
chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === CHECK_ALARM) return checkAllWatches({ force: false }).catch(() => {});
});

// ---------------------------------------------------------------- storage

async function getWatches() {
  const { watches = [] } = await chrome.storage.local.get("watches");
  for (const w of watches) {
    // Watches saved by the first version have no key or store yet.
    if (!w.key) w.key = X.productKey(w.url);
    if (w.store === undefined) w.store = X.storeFor(w.url);
  }
  return watches;
}

// Every change to the list goes through this queue, one at a time, so a
// price check finishing can never overwrite a watch you just added or removed.
// fn gets the fresh list, may change it, and its return value is passed back.
let queue = Promise.resolve();
function mutate(fn) {
  const run = queue.then(async () => {
    const watches = await getWatches();
    const result = await fn(watches);
    await chrome.storage.local.set({ watches });
    return result;
  });
  queue = run.catch(() => {});
  return run;
}

// ---------------------------------------------------------- reading prices

function withTimeout(promise, ms) {
  let timer;
  const timeout = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("timeout")), ms); });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

// 1) Ask an open tab showing the same product (Amazon, eBay, Etsy only).
async function readOpenTab(target) {
  if (!target.store || !target.key) return null;
  const tabs = await chrome.tabs.query({});
  for (const tab of tabs) {
    if (!tab.url || X.productKey(tab.url) !== target.key) continue;
    try {
      const res = await withTimeout(chrome.tabs.sendMessage(tab.id, { type: "pw-scrape" }), TAB_TIMEOUT_MS);
      const reading = res && cleanReading(res.reading);
      if (reading) return { reading, title: res.title || tab.title || "", via: "tab" };
    } catch {
      // No content script in that tab (it was open before the extension loaded),
      // or the tab is frozen and didn't answer. Try the next one.
    }
  }
  return null;
}

// True for addresses on this computer or the local network (localhost,
// 192.168.x.x and so on).
function isPrivateHost(hostname) {
  const h = String(hostname).toLowerCase().replace(/^\[|\]$/g, "");
  if (h === "localhost" || h.endsWith(".localhost") || h.endsWith(".local") || h === "0.0.0.0") return true;
  if (h === "::1" || h === "::" || /^f[cd][0-9a-f]{2}:/.test(h) || /^fe[89ab][0-9a-f]:/.test(h)) return true;
  const ip = h.match(/^(\d{1,3})\.(\d{1,3})\.\d{1,3}\.\d{1,3}$/);
  if (!ip) return false;
  const [a, b] = [Number(ip[1]), Number(ip[2])];
  return a === 127 || a === 10 || (a === 192 && b === 168) || (a === 172 && b >= 16 && b <= 31) || (a === 169 && b === 254);
}

// Reads the page text, stopping at MAX_PAGE_BYTES so a huge download can't
// fill the worker's memory.
async function readBody(res) {
  if (!res.body || !res.body.getReader) return res.text().catch(() => "");
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let html = "";
  let bytes = 0;
  try {
    while (bytes < MAX_PAGE_BYTES) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      html += decoder.decode(value, { stream: true });
    }
  } catch {
    // The connection dropped part-way. Use what arrived.
  }
  reader.cancel().catch(() => {});
  return html;
}

function discard(res) {
  if (res.body && res.body.cancel) res.body.cancel().catch(() => {});
}

// 2) Fetch the page in the background. Cookies are never sent, so your
// logged-in sessions are left alone.
async function readByFetch(target) {
  if (!(await allowed(target.url))) return { reading: null, via: "fetch", error: "no-permission" };
  let res;
  try {
    res = await fetch(target.url, {
      credentials: "omit",
      redirect: "follow",
      cache: "no-store",
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      headers: { Accept: "text/html,application/xhtml+xml" },
    });
  } catch (e) {
    return { reading: null, via: "fetch", error: e && e.name === "TimeoutError" ? "timeout" : "network" };
  }

  // A public link that forwards to this computer or the local network is not
  // a shop. Don't read what came back.
  const finalHost = res.redirected && res.url ? hostOf(res.url) : null;
  if (finalHost && isPrivateHost(finalHost) && !isPrivateHost(hostOf(target.url))) {
    discard(res);
    return { reading: null, via: "fetch", error: "redirect" };
  }

  const type = (res.headers && res.headers.get && res.headers.get("content-type")) || "";
  if (res.ok && type && !/html|xml|text\/plain/i.test(type)) {
    discard(res);
    return { reading: null, via: "fetch", error: "not-a-page" };
  }

  const html = await readBody(res);
  if (!res.ok) {
    const blocked = [401, 403, 429, 503].includes(res.status) || X.looksBlocked(html);
    return { reading: null, via: "fetch", error: blocked ? "blocked" : `http-${res.status}` };
  }
  const reading = X.fromHtml(html, target.url);
  if (reading) return { reading, title: X.titleFrom(html), via: "fetch" };
  return { reading: null, title: X.titleFrom(html), via: "fetch", error: X.looksBlocked(html) ? "blocked" : "no-price" };
}

async function getReading(target) {
  const fromTab = await readOpenTab(target).catch(() => null);
  return fromTab ?? readByFetch(target);
}

// A reading that came from a web page (through content.js) is checked before
// it is trusted. Returns a tidy { price, currency, from } or null.
function cleanReading(r) {
  if (!r || !Number.isFinite(r.price) || !(r.price > 0) || r.price > MAX_PRICE) return null;
  const currency = typeof r.currency === "string" && /^[A-Z]{3}$/.test(r.currency) ? r.currency : null;
  return { price: r.price, currency, from: Boolean(r.from) };
}

// Folds one result into a watch. Returns an alert to send, or null.
// The decision itself (drop, target hit, or nothing) is made in alerts.js.
function applyResult(watch, result, now) {
  watch.lastChecked = now;
  if (!result.reading) {
    watch.lastError = result.error || "no-price";
    return null;
  }
  const { alert, skipped } = A.applyReading(watch, result.reading, { now, via: result.via });
  if (skipped) {
    watch.lastError = skipped;
    return null;
  }
  watch.lastSuccess = now;
  watch.lastError = null;
  watch.via = result.via;
  if (!watch.title && result.title) watch.title = String(result.title).slice(0, 200);
  return alert;
}

// ---------------------------------------------------------- notifications

// The number on the toolbar icon: how many watches have a drop you have not
// looked at yet. It does not depend on desktop notifications, which the
// computer can hide (Focus modes, notification settings) without telling Chrome.
// Updates run one after another, so an older count can never land on top of a newer one.
let badgeQueue = Promise.resolve();
function updateBadge() {
  const run = badgeQueue.then(async () => {
    const count = A.unseenCount(await getWatches());
    await chrome.action.setBadgeBackgroundColor({ color: "#0d7a7e" });
    if (chrome.action.setBadgeTextColor) await chrome.action.setBadgeTextColor({ color: "#ffffff" });
    await chrome.action.setBadgeText({ text: count ? String(count) : "" });
  });
  badgeQueue = run.catch(() => {});
  return run;
}

function notify(watch, alert) {
  const name = watch.title || hostOf(watch.url);
  const money = (n) => X.formatMoney(n, alert.currency);
  const was = alert.was != null ? ` (was ${money(alert.was)})` : "";
  const isTarget = alert.kind === "target";
  chrome.notifications.create(`pw|${watch.id}|${Date.now()}`, {
    type: "basic",
    iconUrl: "icons/icon128.png",
    title: `${isTarget ? "Target hit" : "Price drop"}: ${name}`.slice(0, 120),
    message: isTarget
      ? `Now ${money(alert.now)}, under your ${money(alert.target)} target${was}`
      : `Now ${money(alert.now)}${was}`,
    priority: isTarget ? 2 : 1,
  }, () => {
    // Chrome only reports its own refusals here. If the computer hides the
    // alert, Chrome still says it worked, which is why the badge exists.
    const failed = chrome.runtime.lastError;
    if (failed) chrome.storage.local.set({ notifyError: { message: String(failed.message || failed), at: Date.now() } });
    else chrome.storage.local.remove("notifyError");
  });
}

// Clicking a notification opens the product.
chrome.notifications.onClicked.addListener(async (notificationId) => {
  const [tag, watchId] = notificationId.split("|");
  if (tag !== "pw") return;
  const watch = (await getWatches()).find((w) => w.id === watchId);
  if (watch && cleanUrl(watch.url)) chrome.tabs.create({ url: watch.url });
  chrome.notifications.clear(notificationId);
});

function hostOf(url) {
  try {
    return new URL(url).hostname.replace(/^www\./, "");
  } catch {
    return url;
  }
}

// ----------------------------------------------------------------- checks

function isDue(watch, now) {
  return now >= (watch.lastChecked || 0) + CHECK_EVERY_MS - DUE_SLACK_MS;
}

// Saves one result against the watch with that id (if it still exists).
async function recordResult(id, result) {
  const sent = await mutate((watches) => {
    const watch = watches.find((w) => w.id === id);
    if (!watch) return null;
    const alert = applyResult(watch, result, Date.now());
    return alert ? { watch: { ...watch }, alert } : null;
  });
  if (sent) notify(sent.watch, sent.alert);
  // Every time, not only after an alert: a price moving on can also wipe an
  // unseen drop, and the number on the icon has to go with it.
  await updateBadge();
}

// One check run at a time. Each watch is saved as soon as it finishes, so a
// slow or interrupted run loses nothing; whatever was missed is still due next time.
let running = null; // the run in flight
let runningForced = false;
let forcedNext = null; // a "Check now" waiting for a timed run to finish
function checkAllWatches({ force }) {
  if (!running) {
    runningForced = force;
    running = runCheck({ force }).finally(() => { running = null; });
    return running;
  }
  if (!force || runningForced) return running;
  // The hourly run is in flight and only covers watches that are due. "Check
  // now" means everything, so a full run follows as soon as this one ends.
  if (!forcedNext) {
    forcedNext = running.catch(() => {}).then(() => {
      forcedNext = null;
      return checkAllWatches({ force: true });
    });
  }
  return forcedNext;
}

// force: check everything now (the "Check now" button). Otherwise only the
// watches that are due. Returns how many were checked and how many were left.
async function runCheck({ force }) {
  const started = Date.now();
  const watches = await getWatches();
  // Longest-waiting first, so a run that is cut short never starves the same watches twice.
  const due = watches
    .filter((w) => force || isDue(w, started))
    .sort((a, b) => (a.lastChecked || 0) - (b.lastChecked || 0));
  let checked = 0;
  for (const watch of due) {
    if (Date.now() - started > RUN_BUDGET_MS) break; // the rest stay due for the next run
    const result = await getReading(watch).catch(() => ({ reading: null, via: "fetch", error: "network" }));
    await recordResult(watch.id, result);
    checked += 1;
  }
  return { checked, waiting: watches.length - checked };
}

// --------------------------------------------------------------- messages

// Tidies an address the user typed. Returns null for anything that isn't a
// web address. A user name or password in the address is never kept.
function cleanUrl(input) {
  try {
    const u = new URL(String(input).trim());
    if (u.protocol !== "http:" && u.protocol !== "https:") return null;
    u.hash = "";
    u.username = "";
    u.password = "";
    return u.href;
  } catch {
    return null;
  }
}

const POPUP_HANDLERS = {
  async list() {
    // Chrome drops the timer if the extension is switched off and on again,
    // and tells nobody. Opening the popup puts it back.
    await ensureAlarm();
    return { ok: true, watches: await getWatches() };
  },

  async add(msg) {
    await chrome.storage.local.remove("pendingAdd"); // this is that add (see onAdded below)
    const url = cleanUrl(msg.url);
    if (!url) return { ok: false, error: "bad-url" };
    const targetPrice = A.parseTarget(msg.targetPrice);
    if (targetPrice === undefined) return { ok: false, error: "bad-target" };
    const target = { url, key: X.productKey(url), store: X.storeFor(url) };
    const existing = await getWatches();
    if (existing.some((w) => w.key === target.key)) return { ok: false, error: "duplicate" };

    // Ask the open tab first: on eBay and Etsy the background fetch is blocked,
    // but the page is usually right in front of you when you click Watch.
    const result = await getReading(target).catch(() => ({ reading: null, via: "fetch", error: "network" }));
    await ensureAlarm();
    return mutate((watches) => {
      if (watches.some((w) => w.key === target.key)) return { ok: false, error: "duplicate" };
      const watch = {
        id: crypto.randomUUID(),
        url,
        key: target.key,
        store: target.store,
        title: String(msg.title || "").slice(0, 200),
        targetPrice: null,
        lastPrice: null,
        currency: null,
        priceFrom: false,
        addedAt: Date.now(),
      };
      const now = Date.now();
      applyResult(watch, result, now);
      // The target goes on after the first price, so adding a product that is
      // already under your target doesn't fire an alert straight away.
      const { alreadyUnder } = A.setTarget(watch, targetPrice, now);
      watches.push(watch);
      return { ok: true, watch, alreadyUnder };
    });
  },

  async setTarget(msg) {
    const targetPrice = A.parseTarget(msg.targetPrice);
    if (targetPrice === undefined) return { ok: false, error: "bad-target" };
    const res = await mutate((watches) => {
      const watch = watches.find((w) => w.id === msg.id);
      if (!watch) return { ok: false, error: "gone" };
      const { alreadyUnder } = A.setTarget(watch, targetPrice, Date.now());
      return { ok: true, watch, alreadyUnder };
    });
    await updateBadge(); // a new target can retire a "under your target" drop
    return res;
  },

  async remove(msg) {
    const res = await mutate((watches) => {
      const index = watches.findIndex((w) => w.id === msg.id);
      const [gone] = index !== -1 ? watches.splice(index, 1) : [];
      // Hand back access to a shop once nothing on it is watched any more.
      const pattern = gone ? X.sitePattern(gone.url) : null;
      const unused = pattern && !watches.some((w) => X.sitePattern(w.url) === pattern);
      return { ok: true, release: unused ? pattern : null };
    });
    if (res.release) await chrome.permissions.remove({ origins: [res.release] }).catch(() => {});
    await updateBadge();
    return { ok: true };
  },

  // The popup has shown these drops, so the badge can clear. The drops stay on
  // their watches for the "dropped from" line. msg.drops lists what was on
  // screen ({ id, at }), so a drop that arrives a moment later is not marked
  // as seen before anyone has seen it.
  async seen(msg) {
    const only = Array.isArray(msg.drops) ? msg.drops : null;
    if (A.unseenCount(await getWatches())) await mutate((watches) => A.markSeen(watches, only));
    await updateBadge();
    return { ok: true };
  },

  async checkNow() {
    const summary = await checkAllWatches({ force: true });
    return { ok: true, ...summary, watches: await getWatches() };
  },
};

// Chrome's permission prompt can close the popup before it has finished adding
// the watch. The popup leaves a note (pendingAdd) just before it asks, and if
// the note is still there a moment after you say yes, the add is finished here.
chrome.permissions.onAdded.addListener(async () => {
  await new Promise((resolve) => setTimeout(resolve, 1500)); // give a popup that is still open the first go
  const { pendingAdd = null } = await chrome.storage.local.get("pendingAdd");
  if (!pendingAdd) return;
  await chrome.storage.local.remove("pendingAdd");
  if (Date.now() - (pendingAdd.at || 0) > PENDING_ADD_MS || !(await allowed(pendingAdd.url))) return;
  await POPUP_HANDLERS.add({ url: pendingAdd.url, targetPrice: pendingAdd.targetPrice }).catch(() => {});
});

// A product page you have open reports its own price (see content.js).
// Everything in the message comes from a web page, so it is checked first.
async function onPageReading(msg, sender) {
  const tabUrl = sender.tab && (sender.url || sender.tab.url);
  const reading = cleanReading(msg.reading);
  if (!tabUrl || !reading || (sender.frameId ?? 0) !== 0) return { ok: false };
  const key = X.productKey(tabUrl);
  if (!key) return { ok: false };
  const matches = (await getWatches()).filter((w) => w.key === key);
  for (const watch of matches) {
    await recordResult(watch.id, { reading, title: String(msg.title || "").slice(0, 200), via: "tab" });
  }
  return { ok: true, matched: matches.length };
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || typeof msg.type !== "string") return false;
  let work;
  if (msg.type === "pageReading") {
    work = onPageReading(msg, sender);
  } else if (!sender.tab && Object.hasOwn(POPUP_HANDLERS, msg.type)) {
    // Only the extension's own pages (the popup) may change the list.
    work = POPUP_HANDLERS[msg.type](msg);
  } else {
    return false;
  }
  work.then(sendResponse, (e) => sendResponse({ ok: false, error: String((e && e.message) || e) }));
  return true; // tells Chrome the answer comes later
});
