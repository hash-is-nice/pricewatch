// Tests for the background worker, run in node with a fake Chrome:
//   node tests/background.test.js

const assert = require("node:assert/strict");
const { load, fakeFetch, page, settle } = require("./helpers/fake-chrome.js");

const LAMP = "https://shop.example/p/lamp";
const EBAY = "https://www.ebay.co.uk/itm/407040496091";
const HOUR = 60 * 60 * 1000;

let passed = 0;
const tests = [];
const test = (name, fn) => tests.push([name, fn]);

test("worker loads and creates its alarm once", async () => {
  const bg = load();
  for (const fn of bg.listeners.installed) await fn();
  assert.equal(bg.state.alarms["pricewatch-check"].periodInMinutes, 60);
  bg.state.alarms["pricewatch-check"].marker = true;
  for (const fn of bg.listeners.startup) await fn();
  assert.equal(bg.state.alarms["pricewatch-check"].marker, true, "existing alarm must not be recreated");
});

test("add: fetches without cookies and stores price, currency and title", async () => {
  const log = [];
  const bg = load({ fetchImpl: fakeFetch({ [LAMP]: page("45.00") }, log) });
  const res = await bg.send({ type: "add", url: LAMP + "#reviews" });
  assert.equal(res.ok, true);
  assert.equal(res.watch.lastPrice, 45);
  assert.equal(res.watch.currency, "GBP");
  assert.equal(res.watch.title, "Lamp | Shop");
  assert.equal(res.watch.url, LAMP);
  assert.equal(log[0].options.credentials, "omit");
  assert.equal(bg.watches().length, 1);
});

test("add: rejects bad addresses and duplicates", async () => {
  const bg = load({ fetchImpl: fakeFetch({ [LAMP]: page("45.00") }) });
  assert.equal((await bg.send({ type: "add", url: "not a url" })).error, "bad-url");
  assert.equal((await bg.send({ type: "add", url: "chrome://extensions" })).error, "bad-url");
  assert.equal((await bg.send({ type: "add", url: LAMP })).ok, true);
  assert.equal((await bg.send({ type: "add", url: LAMP + "?utm_source=x" })).error, "duplicate");
  assert.equal(bg.watches().length, 1);
});

test("add: asks the open tab first, so a blocked shop still gets a price", async () => {
  const bg = load({
    tabs: [{ id: 7, url: EBAY + "?hash=abc", title: "LEGO set | eBay" }],
    fetchImpl: fakeFetch({ [EBAY]: { status: 403 } }),
  });
  bg.state.tabReplies[7] = { reading: { price: 161.99, currency: "GBP", from: false }, title: "LEGO set | eBay" };
  const res = await bg.send({ type: "add", url: EBAY });
  assert.equal(res.watch.lastPrice, 161.99);
  assert.equal(res.watch.via, "tab");
  assert.equal(res.watch.lastError, null);
});

test("add: a blocked shop with no tab open is saved with a clear reason", async () => {
  const bg = load({ fetchImpl: fakeFetch({ [EBAY]: { status: 403 } }) });
  const res = await bg.send({ type: "add", url: EBAY });
  assert.equal(res.ok, true);
  assert.equal(res.watch.lastPrice, null);
  assert.equal(res.watch.lastError, "blocked");
});

test("check: a drop sends one notification, a rise or no change sends none", async () => {
  const routes = { [LAMP]: page("45.00") };
  const bg = load({ fetchImpl: fakeFetch(routes) });
  await bg.send({ type: "add", url: LAMP });

  routes[LAMP] = page("45.00");
  await bg.send({ type: "checkNow" });
  routes[LAMP] = page("50.00");
  await bg.send({ type: "checkNow" });
  await settle();
  assert.equal(bg.state.notifications.length, 0);

  routes[LAMP] = page("39.99");
  const res = await bg.send({ type: "checkNow" });
  await settle();
  assert.equal(res.checked, 1);
  assert.equal(bg.state.notifications.length, 1);
  assert.match(bg.state.notifications[0].message, /£39\.99.*£50\.00/);
  assert.equal(bg.state.notifications[0].iconUrl, "icons/icon128.png");
  assert.equal(bg.watches()[0].lastPrice, 39.99);
});

test("check: the hourly alarm skips watches that are not due yet", async () => {
  const log = [];
  const bg = load({ fetchImpl: fakeFetch({ [LAMP]: page("45.00") }, log) });
  await bg.send({ type: "add", url: LAMP });
  await bg.fireAlarm("pricewatch-check");
  await settle();
  assert.equal(log.length, 1, "just added, so not due");

  bg.state.storage.watches[0].lastChecked = Date.now() - HOUR;
  await bg.fireAlarm("pricewatch-check");
  await settle();
  assert.equal(log.length, 2);
});

test("check: a failed check keeps the old price and records why", async () => {
  const routes = { [LAMP]: page("45.00") };
  const bg = load({ fetchImpl: fakeFetch(routes) });
  await bg.send({ type: "add", url: LAMP });
  routes[LAMP] = { status: 503 };
  await bg.send({ type: "checkNow" });
  assert.equal(bg.watches()[0].lastPrice, 45);
  assert.equal(bg.watches()[0].lastError, "blocked");
  routes[LAMP] = "<html><body>Sold out</body></html>";
  await bg.send({ type: "checkNow" });
  assert.equal(bg.watches()[0].lastError, "no-price");
});

test("check: a background price in another currency is not compared", async () => {
  const routes = { [LAMP]: page("45.00") };
  const bg = load({ fetchImpl: fakeFetch(routes) });
  await bg.send({ type: "add", url: LAMP });
  routes[LAMP] = page("20.00").replace("GBP", "USD");
  await bg.send({ type: "checkNow" });
  await settle();
  assert.equal(bg.state.notifications.length, 0);
  assert.equal(bg.watches()[0].lastPrice, 45);
  assert.equal(bg.watches()[0].currency, "GBP");
  assert.equal(bg.watches()[0].lastError, "currency");
});

test("check: an exact price and a 'from' price are not compared", async () => {
  const bg = load({ fetchImpl: fakeFetch({ [EBAY]: { status: 403 } }) });
  await bg.send({ type: "add", url: EBAY });
  await bg.sendFromTab({ type: "pageReading", reading: { price: 25, currency: "GBP", from: false } }, EBAY);
  await bg.sendFromTab({ type: "pageReading", reading: { price: 10, currency: "GBP", from: true } }, EBAY);
  await settle();
  assert.equal(bg.state.notifications.length, 0);
  assert.equal(bg.watches()[0].lastPrice, 10);
  assert.equal(bg.watches()[0].priceFrom, true);
});

test("open page: its price updates the matching watch and can trigger a drop alert", async () => {
  const bg = load({ fetchImpl: fakeFetch({ [EBAY]: { status: 403 } }) });
  await bg.send({ type: "add", url: EBAY });
  let res = await bg.sendFromTab({ type: "pageReading", reading: { price: 161.99, currency: "GBP", from: false }, title: "LEGO set | eBay" }, EBAY + "?_trksid=1");
  assert.equal(res.matched, 1);
  assert.equal(bg.watches()[0].lastPrice, 161.99);
  assert.equal(bg.watches()[0].title, "LEGO set | eBay");
  assert.equal(bg.watches()[0].lastError, null);

  res = await bg.sendFromTab({ type: "pageReading", reading: { price: 149.99, currency: "GBP", from: false } }, EBAY);
  await settle();
  assert.equal(bg.state.notifications.length, 1);
  assert.match(bg.state.notifications[0].title, /LEGO set/);
});

test("open page: prices for unwatched products and junk readings are ignored", async () => {
  const bg = load({ fetchImpl: fakeFetch({ [EBAY]: { status: 403 } }) });
  await bg.send({ type: "add", url: EBAY });
  assert.equal((await bg.sendFromTab({ type: "pageReading", reading: { price: 5, currency: "GBP" } }, "https://www.ebay.co.uk/itm/111111111111")).matched, 0);
  assert.equal((await bg.sendFromTab({ type: "pageReading", reading: { price: "free" } }, EBAY)).ok, false);
  assert.equal(bg.watches()[0].lastPrice, null);
});

test("only the popup may change the list", async () => {
  const bg = load({ fetchImpl: fakeFetch({ [LAMP]: page("45.00") }) });
  const { watch } = await bg.send({ type: "add", url: LAMP });
  assert.equal(await bg.sendFromTab({ type: "remove", id: watch.id }, "https://evil.example/"), undefined);
  assert.equal(bg.watches().length, 1);
  assert.equal((await bg.send({ type: "remove", id: watch.id })).ok, true);
  assert.equal(bg.watches().length, 0);
});

test("a watch removed while a check is running stays removed", async () => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  let slow = false;
  const bg = load({
    fetchImpl: async (url) => {
      if (slow) await gate;
      return { ok: true, status: 200, text: async () => page("45.00") };
    },
  });
  const { watch } = await bg.send({ type: "add", url: LAMP });
  slow = true;
  const checking = bg.send({ type: "checkNow" });
  await settle();
  await bg.send({ type: "remove", id: watch.id });
  release();
  await checking;
  assert.equal(bg.watches().length, 0);
});

test("target: set when adding, quiet above it, alert when the price gets under", async () => {
  const routes = { [LAMP]: page("60.00") };
  const bg = load({ fetchImpl: fakeFetch(routes) });
  const res = await bg.send({ type: "add", url: LAMP, targetPrice: "50" });
  assert.equal(res.watch.targetPrice, 50);
  assert.equal(res.alreadyUnder, false);

  routes[LAMP] = page("55.00");
  await bg.send({ type: "checkNow" });
  await settle();
  assert.equal(bg.state.notifications.length, 0, "a drop that stays above the target is silent");

  routes[LAMP] = page("49.00");
  await bg.send({ type: "checkNow" });
  await settle();
  assert.equal(bg.state.notifications.length, 1);
  assert.match(bg.state.notifications[0].title, /^Target hit: /);
  assert.match(bg.state.notifications[0].message, /£49\.00.*£50\.00 target.*was £55\.00/);

  await bg.send({ type: "checkNow" });
  await settle();
  assert.equal(bg.state.notifications.length, 1, "same price again is not a new alert");
});

test("target: adding a product already under the target does not alert", async () => {
  const bg = load({ fetchImpl: fakeFetch({ [LAMP]: page("45.00") }) });
  const res = await bg.send({ type: "add", url: LAMP, targetPrice: 50 });
  assert.equal(res.alreadyUnder, true);
  await bg.send({ type: "checkNow" });
  await settle();
  assert.equal(bg.state.notifications.length, 0);
});

test("target: can be set, changed and cleared on an existing watch", async () => {
  const bg = load({ fetchImpl: fakeFetch({ [LAMP]: page("45.00") }) });
  const { watch } = await bg.send({ type: "add", url: LAMP });
  assert.equal(watch.targetPrice, null);
  let res = await bg.send({ type: "setTarget", id: watch.id, targetPrice: "40.5" });
  assert.equal(res.watch.targetPrice, 40.5);
  assert.equal(res.alreadyUnder, false);
  res = await bg.send({ type: "setTarget", id: watch.id, targetPrice: "" });
  assert.equal(res.watch.targetPrice, null);
  assert.equal((await bg.send({ type: "setTarget", id: watch.id, targetPrice: "cheap" })).error, "bad-target");
  assert.equal((await bg.send({ type: "setTarget", id: "nope", targetPrice: 5 })).error, "gone");
  assert.equal((await bg.send({ type: "add", url: LAMP + "2", targetPrice: -1 })).error, "bad-target");
});

test("clicking a notification opens the product", async () => {
  const bg = load({ fetchImpl: fakeFetch({ [LAMP]: page("45.00") }) });
  const { watch } = await bg.send({ type: "add", url: LAMP });
  for (const fn of bg.listeners.clicked) await fn(`pw|${watch.id}|123`);
  assert.deepEqual(bg.state.opened, [LAMP]);
});

test("watches saved by the first version still work", async () => {
  const bg = load({
    storage: { watches: [{ id: "old", url: LAMP, title: "", targetPrice: null, lastPrice: 50, lastChecked: 0 }] },
    fetchImpl: fakeFetch({ [LAMP]: page("40.00") }),
  });
  await bg.send({ type: "checkNow" });
  await settle();
  assert.equal(bg.watches()[0].key, "shop.example/p/lamp");
  assert.equal(bg.watches()[0].lastPrice, 40);
  assert.equal(bg.state.notifications.length, 1);
});

// ---- badge, drop memory and notification problems

test("badge: a drop shows a count on the toolbar icon until the popup is opened", async () => {
  const routes = { [LAMP]: page("45.00") };
  const bg = load({ fetchImpl: fakeFetch(routes) });
  await bg.send({ type: "add", url: LAMP });
  await settle();
  assert.equal(bg.state.badge.text, "");

  routes[LAMP] = page("39.99");
  await bg.send({ type: "checkNow" });
  await settle();
  assert.equal(bg.state.badge.text, "1");
  assert.equal(bg.watches()[0].drop.was, 45);
  assert.equal(bg.watches()[0].drop.seen, false);

  const res = await bg.send({ type: "seen" });
  await settle();
  assert.equal(res.ok, true);
  assert.equal(bg.state.badge.text, "");
  assert.equal(bg.watches()[0].drop.seen, true);
  assert.equal(bg.watches()[0].drop.was, 45, "the popup still knows what it dropped from");
});

test("badge: counts each watch with an unseen drop, and removing one lowers it", async () => {
  const routes = { [LAMP]: page("45.00"), [LAMP + "2"]: page("30.00") };
  const bg = load({ fetchImpl: fakeFetch(routes) });
  const { watch } = await bg.send({ type: "add", url: LAMP });
  await bg.send({ type: "add", url: LAMP + "2" });
  routes[LAMP] = page("40.00");
  routes[LAMP + "2"] = page("25.00");
  await bg.send({ type: "checkNow" });
  await settle();
  assert.equal(bg.state.badge.text, "2");
  await bg.send({ type: "remove", id: watch.id });
  await settle();
  assert.equal(bg.state.badge.text, "1");
});

test("badge: put back when Chrome starts, since Chrome forgets it", async () => {
  const bg = load({
    storage: { watches: [{ id: "a", url: LAMP, lastPrice: 40, currency: "GBP", drop: { kind: "drop", was: 50, at: 1, seen: false } }] },
  });
  for (const fn of bg.listeners.startup) await fn();
  await settle();
  assert.equal(bg.state.badge.text, "1");
});

test("badge: only the popup may mark drops as seen", async () => {
  const routes = { [LAMP]: page("45.00") };
  const bg = load({ fetchImpl: fakeFetch(routes) });
  await bg.send({ type: "add", url: LAMP });
  routes[LAMP] = page("39.99");
  await bg.send({ type: "checkNow" });
  await bg.sendFromTab({ type: "seen" }, LAMP);
  await settle();
  assert.equal(bg.state.badge.text, "1");
});

test("badge: goes away when the price moves again and the drop is forgotten", async () => {
  const routes = { [LAMP]: page("45.00") };
  const bg = load({ fetchImpl: fakeFetch(routes) });
  await bg.send({ type: "add", url: LAMP });
  routes[LAMP] = page("39.99");
  await bg.send({ type: "checkNow" });
  await settle();
  assert.equal(bg.state.badge.text, "1");

  routes[LAMP] = page("42.00"); // back up: no alert, and the old drop no longer applies
  await bg.send({ type: "checkNow" });
  await settle();
  assert.equal(bg.watches()[0].drop, null);
  assert.equal(bg.state.badge.text, "", "no drop left to show, so no number on the icon");
});

test("notification: if Chrome refuses it, the reason is saved for the popup, and cleared once one works", async () => {
  const routes = { [LAMP]: page("45.00") };
  const bg = load({ fetchImpl: fakeFetch(routes) });
  await bg.send({ type: "add", url: LAMP });

  bg.state.notificationError = "Unable to download all specified images.";
  routes[LAMP] = page("40.00");
  await bg.send({ type: "checkNow" });
  await settle();
  assert.equal(bg.state.notifications.length, 0);
  assert.equal(bg.state.storage.notifyError.message, "Unable to download all specified images.");
  assert.equal(bg.state.badge.text, "1", "the badge still shows the drop");

  bg.state.notificationError = null;
  routes[LAMP] = page("35.00");
  await bg.send({ type: "checkNow" });
  await settle();
  assert.equal(bg.state.notifications.length, 1);
  assert.equal("notifyError" in bg.state.storage, false);
});

// ---- everything is included: no plans, no limits

test("no limits: more than five watches, each checked hourly, targets for everyone", async () => {
  const routes = Object.fromEntries([1, 2, 3, 4, 5, 6, 7].map((n) => [`https://shop.example/p/${n}`, page("45.00")]));
  const bg = load({ fetchImpl: fakeFetch(routes) });
  for (const url of Object.keys(routes)) assert.equal((await bg.send({ type: "add", url })).ok, true);
  assert.equal(bg.watches().length, 7);
  assert.equal((await bg.send({ type: "list" })).plan, undefined, "the popup is no longer told about a plan");
  assert.equal((await bg.send({ type: "setTarget", id: bg.watches()[0].id, targetPrice: "40" })).ok, true);
  for (const w of bg.state.storage.watches) w.lastChecked = Date.now() - HOUR;
  await bg.fireAlarm("pricewatch-check");
  assert.ok(bg.watches().every((w) => Date.now() - w.lastChecked < 5000), "all seven are due after an hour");
});

test("an old licence record is cleared when the worker wakes", async () => {
  const bg = load({ storage: { license: { key: "OLD", valid: true, tier: "pro" } } });
  for (const fn of bg.listeners.installed) await fn();
  assert.equal(bg.state.storage.license, undefined);
});

// ---- fixes from the code review

test("check now: pressed during the hourly run, it still checks every watch", async () => {
  const OTHER = "https://shop.example/p/other";
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const log = [];
  let slow = false;
  const inner = fakeFetch({ [LAMP]: page("45.00"), [OTHER]: page("20.00") }, log);
  const bg = load({ fetchImpl: async (url, options) => { if (slow && url === LAMP) await gate; return inner(url, options); } });
  await bg.send({ type: "add", url: LAMP });
  await bg.send({ type: "add", url: OTHER });
  bg.state.storage.watches[0].lastChecked = Date.now() - 2 * HOUR; // only the lamp is due
  log.length = 0;
  slow = true;
  const alarm = bg.fireAlarm("pricewatch-check"); // starts the hourly run, which waits on the lamp
  await settle();
  const pressed = bg.send({ type: "checkNow" });
  await settle();
  slow = false;
  release();
  const res = await pressed;
  await alarm;
  assert.equal(res.checked, 2, "the button's own run covers both watches");
  assert.ok(log.some((l) => l.url === OTHER), "the watch that was not due got checked");
});

test("check: the longest-waiting watch goes first", async () => {
  const A1 = "https://shop.example/p/a";
  const B1 = "https://shop.example/p/b";
  const log = [];
  const bg = load({ fetchImpl: fakeFetch({ [A1]: page("10.00"), [B1]: page("10.00") }, log) });
  await bg.send({ type: "add", url: A1 });
  await bg.send({ type: "add", url: B1 });
  bg.state.storage.watches[0].lastChecked = Date.now() - 2 * HOUR;
  bg.state.storage.watches[1].lastChecked = Date.now() - 5 * HOUR;
  log.length = 0;
  await bg.fireAlarm("pricewatch-check");
  assert.deepEqual(log.map((l) => l.url), [B1, A1]);
});

test("timer: put back when the popup opens, in case Chrome dropped it", async () => {
  const bg = load();
  assert.equal(bg.state.alarms["pricewatch-check"], undefined);
  await bg.send({ type: "list" });
  assert.equal(bg.state.alarms["pricewatch-check"].periodInMinutes, 60);
});

test("badge: only the drops the popup showed are marked as seen", async () => {
  const OTHER = "https://shop.example/p/other";
  const routes = { [LAMP]: page("45.00"), [OTHER]: page("20.00") };
  const bg = load({ fetchImpl: fakeFetch(routes) });
  await bg.send({ type: "add", url: LAMP });
  await bg.send({ type: "add", url: OTHER });
  routes[LAMP] = page("40.00");
  routes[OTHER] = page("15.00");
  await bg.send({ type: "checkNow" });
  assert.equal(bg.state.badge.text, "2");
  const lamp = bg.watches().find((w) => w.url === LAMP);
  await bg.send({ type: "seen", drops: [{ id: lamp.id, at: lamp.drop.at }] });
  assert.equal(bg.state.badge.text, "1", "the drop that was never on screen keeps its badge");
  assert.equal(bg.watches().find((w) => w.url === OTHER).drop.seen, false);
});

test("target: moving the target above reach retires an 'under your target' drop", async () => {
  const routes = { [LAMP]: page("60.00") };
  const bg = load({ fetchImpl: fakeFetch(routes) });
  const id = (await bg.send({ type: "add", url: LAMP, targetPrice: "50" })).watch.id;
  routes[LAMP] = page("45.00");
  await bg.send({ type: "checkNow" });
  assert.equal(bg.watches()[0].drop.kind, "target");
  assert.equal(bg.state.badge.text, "1");
  await bg.send({ type: "setTarget", id, targetPrice: "30" }); // 45 is no longer under the target
  assert.equal(bg.watches()[0].drop, null);
  assert.equal(bg.state.badge.text, "");
});

test("open page: an impossible price, an odd currency and a huge title are not trusted", async () => {
  const bg = load({ fetchImpl: fakeFetch({ [EBAY]: { status: 403 } }) });
  await bg.send({ type: "add", url: EBAY });
  assert.equal((await bg.sendFromTab({ type: "pageReading", reading: { price: Infinity, currency: "GBP" } }, EBAY)).ok, false);
  assert.equal((await bg.sendFromTab({ type: "pageReading", reading: { price: 1e12, currency: "GBP" } }, EBAY)).ok, false);
  assert.equal(bg.watches()[0].lastPrice, null);
  const res = await bg.sendFromTab({ type: "pageReading", reading: { price: 25, currency: "<b>pounds</b>" }, title: "x".repeat(5000) }, EBAY);
  assert.equal(res.matched, 1);
  assert.equal(bg.watches()[0].lastPrice, 25);
  assert.equal(bg.watches()[0].currency, null);
  assert.equal(bg.watches()[0].title.length, 200);
});

test("add: a user name and password in the address are never kept", async () => {
  const bg = load({ fetchImpl: fakeFetch({ [LAMP]: page("45.00") }) });
  const res = await bg.send({ type: "add", url: "https://tom:secret@shop.example/p/lamp#reviews" });
  assert.equal(res.watch.url, LAMP);
});

test("fetch: a public link that forwards to this computer is not read", async () => {
  const routes = { [LAMP]: { body: page("45.00"), redirectedTo: "http://127.0.0.1:8080/admin" } };
  const bg = load({ fetchImpl: fakeFetch(routes) });
  const res = await bg.send({ type: "add", url: LAMP });
  assert.equal(res.watch.lastPrice, null);
  assert.equal(res.watch.lastError, "redirect");
  // An ordinary forward (to the shop's www address, say) is fine.
  routes[LAMP] = { body: page("45.00"), redirectedTo: "https://www.shop.example/p/lamp" };
  await bg.send({ type: "checkNow" });
  assert.equal(bg.watches()[0].lastPrice, 45);
});

test("fetch: a watch on this computer (the demo shop) still works", async () => {
  const LOCAL = "http://localhost:8791/product";
  const bg = load({ fetchImpl: fakeFetch({ [LOCAL]: { body: page("49.99"), redirectedTo: "http://localhost:8791/product/" } }) });
  assert.equal((await bg.send({ type: "add", url: LOCAL })).watch.lastPrice, 49.99);
});

test("fetch: a file that is not a web page is not read for a price", async () => {
  const bg = load({ fetchImpl: fakeFetch({ [LAMP]: { body: page("45.00"), type: "application/zip" } }) });
  const res = await bg.send({ type: "add", url: LAMP });
  assert.equal(res.watch.lastError, "not-a-page");
});

// ---- access is asked for one shop at a time

test("permission: a shop you have not allowed is never fetched", async () => {
  const log = [];
  const bg = load({ fetchImpl: fakeFetch({ [LAMP]: page("45.00") }, log) });
  bg.state.allowed = [];
  const res = await bg.send({ type: "add", url: LAMP });
  assert.equal(res.watch.lastError, "no-permission");
  assert.equal(log.length, 0, "no request leaves the browser without your OK");
  await bg.grant("*://*.shop.example/*");
  await bg.send({ type: "checkNow" });
  assert.equal(bg.watches()[0].lastPrice, 45);
});

test("permission: if the prompt closed the popup, the worker finishes the add", async () => {
  const bg = load({ fetchImpl: fakeFetch({ [LAMP]: page("45.00") }) });
  bg.state.allowed = [];
  bg.state.storage.pendingAdd = { url: LAMP, targetPrice: "40", at: Date.now() };
  await bg.grant("*://*.shop.example/*");
  assert.equal(bg.watches().length, 1);
  assert.equal(bg.watches()[0].lastPrice, 45);
  assert.equal(bg.watches()[0].targetPrice, 40);
  assert.equal(bg.state.storage.pendingAdd, undefined);
});

test("permission: a popup that stayed open does the add itself, once", async () => {
  const bg = load({ fetchImpl: fakeFetch({ [LAMP]: page("45.00") }) });
  bg.state.allowed = [];
  bg.state.storage.pendingAdd = { url: LAMP, targetPrice: "", at: Date.now() };
  const granted = bg.grant("*://*.shop.example/*"); // the worker waits a moment before stepping in
  assert.equal((await bg.send({ type: "add", url: LAMP })).ok, true);
  await granted;
  assert.equal(bg.watches().length, 1);
});

test("permission: a stale note is ignored", async () => {
  const bg = load({ fetchImpl: fakeFetch({ [LAMP]: page("45.00") }) });
  bg.state.allowed = [];
  bg.state.storage.pendingAdd = { url: LAMP, targetPrice: "", at: Date.now() - 10 * 60 * 1000 };
  await bg.grant("*://*.shop.example/*");
  assert.equal(bg.watches().length, 0);
});

test("permission: access to a shop is handed back when its last watch is removed", async () => {
  const OTHER = "https://www.shop.example/p/other";
  const bg = load({ fetchImpl: fakeFetch({ [LAMP]: page("45.00"), [OTHER]: page("20.00") }) });
  const a = (await bg.send({ type: "add", url: LAMP })).watch.id;
  const b = (await bg.send({ type: "add", url: OTHER })).watch.id;
  await bg.send({ type: "remove", id: a });
  assert.deepEqual(bg.state.released, [], "another watch still uses that shop");
  await bg.send({ type: "remove", id: b });
  assert.deepEqual(bg.state.released, ["*://*.shop.example/*"]);
});

(async () => {
  for (const [name, fn] of tests) {
    try {
      await fn();
      passed += 1;
    } catch (e) {
      console.error(`FAIL  ${name}\n      ${e.message}`);
      process.exitCode = 1;
    }
  }
  console.log(`${passed} passed${process.exitCode ? ", some FAILED" : ""}`);
})();
