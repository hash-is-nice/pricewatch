// A tiny stand-in for Chrome's extension APIs, so background.js can be run and
// tested in plain node. Only what PriceWatch uses is faked.
//
// load() starts a fresh copy of the background worker and returns handles for
// the test: send() plays the popup, sendFromTab() plays a content script.

const path = require("node:path");
const ROOT = path.join(__dirname, "..", "..");

function load({ storage = {}, tabs = [], fetchImpl } = {}) {
  const listeners = { message: [], alarm: [], installed: [], startup: [], clicked: [], permissionAdded: [] };
  const state = {
    storage: structuredClone(storage), notifications: [], alarms: {}, opened: [], tabs, tabReplies: {},
    badge: { text: "" },
    notificationError: null, // set to a message to make Chrome refuse the next notifications
    // Site patterns the user has allowed. null stands for "everything", which
    // keeps the tests that are not about permissions short.
    allowed: null,
    released: [],
  };
  const event = (list) => ({ addListener: (fn) => list.push(fn) });

  globalThis.chrome = {
    runtime: { onInstalled: event(listeners.installed), onStartup: event(listeners.startup), onMessage: event(listeners.message) },
    alarms: {
      onAlarm: event(listeners.alarm),
      get: async (name) => state.alarms[name],
      create: (name, info) => { state.alarms[name] = { name, ...info }; },
    },
    storage: {
      local: {
        get: async (key) => {
          const keys = typeof key === "string" ? [key] : key;
          return structuredClone(Object.fromEntries(keys.filter((k) => k in state.storage).map((k) => [k, state.storage[k]])));
        },
        set: async (items) => { Object.assign(state.storage, structuredClone(items)); },
        remove: async (key) => { delete state.storage[key]; },
      },
    },
    action: {
      setBadgeText: async ({ text }) => { state.badge.text = text; },
      setBadgeBackgroundColor: async ({ color }) => { state.badge.color = color; },
      setBadgeTextColor: async ({ color }) => { state.badge.textColor = color; },
    },
    notifications: {
      // Like Chrome: the callback runs later, and a failure is only visible as
      // chrome.runtime.lastError while that callback is running.
      create: (id, options, callback) => {
        const error = state.notificationError;
        if (!error) state.notifications.push({ id, ...options });
        setTimeout(() => {
          if (error) chrome.runtime.lastError = { message: error };
          try { if (callback) callback(id); } finally { delete chrome.runtime.lastError; }
        }, 0);
      },
      clear: () => {},
      onClicked: event(listeners.clicked),
    },
    permissions: {
      contains: async ({ origins }) => state.allowed === null || origins.every((o) => state.allowed.includes(o)),
      remove: async ({ origins }) => {
        state.released.push(...origins);
        if (state.allowed) state.allowed = state.allowed.filter((o) => !origins.includes(o));
        return true;
      },
      onAdded: event(listeners.permissionAdded),
    },
    tabs: {
      query: async () => state.tabs,
      // A tab with no entry in tabReplies behaves like one with no content script.
      sendMessage: async (tabId) => {
        if (!(tabId in state.tabReplies)) throw new Error("Could not establish connection. Receiving end does not exist.");
        return state.tabReplies[tabId];
      },
      create: (info) => { state.opened.push(info.url); },
    },
  };
  globalThis.self = globalThis;
  globalThis.importScripts = (...files) => {
    for (const file of files) {
      delete require.cache[require.resolve(path.join(ROOT, file))];
      require(path.join(ROOT, file));
    }
  };
  globalThis.fetch = fetchImpl ?? (async () => { throw new TypeError("no network in tests"); });

  delete require.cache[require.resolve(path.join(ROOT, "background.js"))];
  require(path.join(ROOT, "background.js"));

  function dispatch(msg, sender) {
    return new Promise((resolve) => {
      let async = false;
      for (const fn of listeners.message) if (fn(msg, sender, resolve) === true) async = true;
      if (!async) resolve(undefined); // nobody took the message
    });
  }

  return {
    state,
    listeners,
    send: (msg) => dispatch(msg, { id: "ext" }),
    sendFromTab: (msg, url) => dispatch(msg, { id: "ext", tab: { id: 1, url } }),
    fireAlarm: async (name) => { for (const fn of listeners.alarm) await fn({ name }); },
    // Plays the user pressing Allow on Chrome's permission prompt.
    grant: async (pattern) => {
      state.allowed = [...(state.allowed ?? []), pattern];
      for (const fn of listeners.permissionAdded) await fn({ origins: [pattern] });
    },
    watches: () => state.storage.watches ?? [],
  };
}

// A fetch stand-in: routes is { "https://...": "<html>" | { status, body, type, redirectedTo } }.
// type is the Content-Type header; redirectedTo is where the request ended up.
function fakeFetch(routes, log = []) {
  return async (url, options) => {
    log.push({ url, options });
    const hit = routes[url];
    if (hit == null) throw new TypeError("Failed to fetch");
    const status = typeof hit === "string" ? 200 : hit.status ?? 200;
    const body = typeof hit === "string" ? hit : hit.body ?? "";
    return {
      ok: status >= 200 && status < 300,
      status,
      url: hit.redirectedTo ?? url,
      redirected: Boolean(hit.redirectedTo),
      headers: { get: (name) => (name.toLowerCase() === "content-type" ? hit.type ?? null : null) },
      text: async () => body,
    };
  };
}

const page = (price) => `<html><head><title>Lamp | Shop</title><script type="application/ld+json">{"@type":"Product","offers":{"@type":"Offer","price":"${price}","priceCurrency":"GBP"}}</script></head><body></body></html>`;

// Lets queued background work (notifications, saves) finish.
const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

module.exports = { load, fakeFetch, page, settle };
