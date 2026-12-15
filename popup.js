// PriceWatch popup. It only shows things and sends requests: every change to
// the list is made by the background worker (background.js).

const X = globalThis.PriceExtract;
const A = globalThis.PriceAlerts;

const $ = (id) => document.getElementById(id);
const listEl = $("list");
const statusEl = $("status");
const form = $("add-form");
const urlInput = $("url");
const targetInput = $("target");
const watchBtn = $("watch");
const checkBtn = $("check");

// Watches whose drop you had not seen when this popup opened. They keep a
// "NEW" tag until the popup closes, even though the badge clears straight away.
const freshDrops = new Set();

const PROBLEMS = {
  blocked: "This shop blocks background checks. Open the page and the price updates by itself.",
  "no-price": "Couldn't find a price on the page. It may be out of stock.",
  currency: "The background check came back in another currency. Open the page to refresh.",
  timeout: "The site took too long to answer. It will be tried again.",
  network: "Couldn't reach the site. It will be tried again.",
  "no-permission": "PriceWatch doesn't have your OK to read this shop.",
  redirect: "That link forwards somewhere that isn't a shop page, so it wasn't read.",
  "not-a-page": "That link is a file, not a web page, so there is no price to read.",
};

const ERRORS = {
  "bad-url": "That doesn't look like a web address.",
  duplicate: "You're already watching that product.",
  "bad-target": "The target price needs to be a number above zero.",
  gone: "That watch no longer exists.",
};

const NEEDS_OK = "PriceWatch can only watch a shop you've said yes to. Press Watch again and choose Allow.";

// Asks Chrome for access to one shop. Chrome shows its own prompt the first
// time and answers straight away after that. This has to be the first thing a
// click does, or Chrome refuses to show the prompt.
function askFor(url) {
  const pattern = X.sitePattern(url);
  if (!pattern) return Promise.resolve(true); // not a web address; the worker will say so
  return chrome.permissions.request({ origins: [pattern] }).catch(() => false);
}

const ALREADY_UNDER = "It's already under your target, so you'll hear about further drops.";

function send(msg) {
  return chrome.runtime.sendMessage(msg).catch(() => null);
}

function setStatus(text, warn = false) {
  statusEl.textContent = text;
  statusEl.classList.toggle("warn", warn);
}

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text != null) node.textContent = text;
  return node;
}

function hostOf(url) {
  try {
    return new URL(url).hostname.replace(/^www\./, "");
  } catch {
    return url;
  }
}

// "just now", "12 min ago", "3 h ago", "4 days ago"
function since(time) {
  const mins = Math.round((Date.now() - time) / 60000);
  if (mins < 1) return "just now";
  if (mins < 60) return `${mins} min ago`;
  const hours = Math.round(mins / 60);
  if (hours < 48) return `${hours} h ago`;
  return `${Math.round(hours / 24)} days ago`;
}

function ago(time) {
  return time ? `checked ${since(time)}` : "not checked yet";
}

// The line under the price after an alert, e.g. "Dropped from £49.99 · 12 min ago".
function dropText(w) {
  const d = w.drop;
  const fell = d.was != null && w.lastPrice != null && d.was > w.lastPrice + A.EPSILON;
  const target = d.kind === "target";
  const what = fell
    ? `Dropped from ${X.formatMoney(d.was, w.currency)}${target ? ", under your target" : ""}`
    : target ? "Now under your target" : "Price drop";
  return `${what} · ${since(d.at)}`;
}

function priceText(w) {
  if (w.lastPrice == null) return "No price yet";
  return (w.priceFrom ? "from " : "") + X.formatMoney(w.lastPrice, w.currency);
}

function problemText(w) {
  if (!w.lastError) return "";
  if (PROBLEMS[w.lastError]) return PROBLEMS[w.lastError];
  if (w.lastError.startsWith("http-")) return `The site answered with error ${w.lastError.slice(5)}.`;
  return "The last check failed. It will be tried again.";
}

async function refresh() {
  const res = await send({ type: "list" });
  render(res?.watches ?? []);
}

// ------------------------------------------------------------------- list

// Page titles come from websites, so everything is added with textContent
// (never innerHTML) to keep stray HTML from running in the popup.
function render(watches) {
  listEl.replaceChildren();
  if (!watches.length) {
    listEl.append(el("li", "empty", "Nothing watched yet. Paste a product link above and press Watch."));
    return;
  }
  for (const w of watches) {
    const li = el("li");
    const info = el("div", "info");

    const title = el("div", "title");
    const link = el("a", null, w.title || hostOf(w.url));
    link.title = w.title || w.url;
    // Only ever open web addresses, whatever is in storage.
    if (/^https?:\/\//i.test(w.url)) {
      link.href = w.url;
      link.addEventListener("click", (e) => {
        e.preventDefault();
        chrome.tabs.create({ url: w.url });
      });
    }
    title.append(link);

    const price = el("div", w.lastPrice == null ? "price none" : "price", priceText(w));
    const via = w.via === "tab" ? " from the open page" : "";
    const meta = el("div", "meta", `${hostOf(w.url)} · ${ago(w.lastSuccess || w.lastChecked)}${w.lastSuccess ? via : ""}`);
    info.append(title, price);
    if (w.drop) {
      if (!w.drop.seen) freshDrops.add(w.id);
      const drop = el("div", "drop");
      if (freshDrops.has(w.id)) drop.append(el("span", "new", "NEW"));
      drop.append(dropText(w));
      info.append(drop);
    }
    info.append(meta);

    const problem = problemText(w);
    if (problem) {
      const line = el("div", "problem", problem);
      if (w.lastError === "no-permission") {
        const allow = el("button", "allow", "Allow");
        allow.type = "button";
        allow.addEventListener("click", async () => {
          if (!(await askFor(w.url))) return;
          setStatus("Checking…");
          await send({ type: "checkNow" });
          setStatus("");
          refresh();
        });
        line.append(" ", allow);
      }
      info.append(line);
    }
    info.append(targetControl(w));

    const del = el("button", "del", "×");
    del.type = "button";
    del.title = "Stop watching";
    del.setAttribute("aria-label", "Stop watching");
    del.addEventListener("click", async () => {
      await send({ type: "remove", id: w.id });
      refresh();
    });

    li.append(info, del);
    listEl.append(li);
  }
  // These drops are now on screen, so the toolbar badge can clear. Only the
  // ones shown are named, so a drop arriving this instant keeps its badge.
  const shown = watches.filter((w) => w.drop && !w.drop.seen).map((w) => ({ id: w.id, at: w.drop.at }));
  if (shown.length) send({ type: "seen", drops: shown });
}

// ---------------------------------------------------------------- notice

// Warns when Chrome itself is not showing PriceWatch notifications. Chrome
// can't tell when the computer hides one (a Focus mode, say), so there is no
// warning for that: the badge and the "Dropped from" line cover it.
async function renderNotice() {
  const level = await new Promise((resolve) => chrome.notifications.getPermissionLevel(resolve)).catch(() => "granted");
  const { notifyError = null } = await chrome.storage.local.get("notifyError").catch(() => ({}));
  let text = "";
  if (level === "denied") {
    text = "Chrome has notifications switched off for PriceWatch. Price drops still show here and on the toolbar icon.";
  } else if (notifyError) {
    text = `Chrome couldn't show the last alert (${notifyError.message}). Price drops still show here and on the toolbar icon.`;
  }
  $("notice").textContent = text;
  $("notice").hidden = !text;
}

// The "Alert under" box on each watch. Saves when you press Enter or click away.
// An empty box means no target: you get an alert on any drop.
function targetControl(w) {
  const label = el("label", "target", "Alert under");
  const input = el("input");
  input.type = "number";
  input.min = "0.01";
  input.step = "0.01";
  input.inputMode = "decimal";
  input.value = w.targetPrice ?? "";
  input.title = w.currency ? `Target price in ${w.currency}` : "Target price";
  label.append(input);

  input.placeholder = "any drop";
  input.addEventListener("change", async () => {
    // A number box reports "" for text it can't read ("£40", "40..5"). That
    // must not be taken as "remove my target".
    if (input.validity.badInput) {
      setStatus(ERRORS["bad-target"], true);
      input.value = w.targetPrice ?? "";
      return;
    }
    const res = await send({ type: "setTarget", id: w.id, targetPrice: input.value.trim() });
    if (!res?.ok) {
      setStatus(ERRORS[res?.error] ?? "Couldn't save that target.", true);
      input.value = w.targetPrice ?? "";
      return;
    }
    const t = res.watch.targetPrice;
    setStatus(
      t == null
        ? "Target removed. You'll get an alert on any drop."
        : res.alreadyUnder
          ? ALREADY_UNDER
          : `You'll get an alert under ${X.formatMoney(t, res.watch.currency)}.`
    );
    input.blur();
    refresh();
  });

  const under = w.targetPrice != null && w.lastPrice != null && w.lastPrice <= w.targetPrice + A.EPSILON;
  if (under) {
    const badge = el("span", "under");
    badge.append(el("i"), "under target");
    label.append(badge);
  }
  return label;
}

// ---------------------------------------------------------------- actions

form.addEventListener("submit", async (e) => {
  e.preventDefault();
  const url = urlInput.value.trim();
  if (targetInput.validity.badInput) return setStatus(ERRORS["bad-target"], true);
  const targetPrice = targetInput.value.trim();
  // Chrome's prompt can close this popup. The note lets the worker finish the
  // add if that happens (see permissions.onAdded in background.js).
  chrome.storage.local.set({ pendingAdd: { url, targetPrice, at: Date.now() } });
  if (!(await askFor(url))) {
    chrome.storage.local.remove("pendingAdd");
    return setStatus(NEEDS_OK, true);
  }
  setStatus("Checking the price…");
  watchBtn.disabled = true;
  let res;
  try {
    res = await send({ type: "add", url, title: await titleFor(url), targetPrice });
  } finally {
    watchBtn.disabled = false;
  }
  if (!res?.ok) {
    setStatus(ERRORS[res?.error] ?? "Couldn't add that. Try again.", true);
    await refresh();
    return;
  }
  const w = res.watch;
  setStatus(
    w.lastPrice != null
      ? `Watching at ${priceText(w)}.${res.alreadyUnder ? " " + ALREADY_UNDER : ""}`
      : "Watching. No price yet: open the product page once and it will be picked up.",
    w.lastPrice == null
  );
  urlInput.value = "";
  targetInput.value = "";
  refresh();
});

checkBtn.addEventListener("click", async () => {
  checkBtn.disabled = true;
  setStatus("Checking…");
  const res = await send({ type: "checkNow" });
  checkBtn.disabled = false;
  if (!res?.ok) {
    setStatus("The check didn't finish. Try again.", true);
  } else {
    let text = `Checked ${res.checked} ${res.checked === 1 ? "watch" : "watches"}.`;
    if (res.waiting) text += ` ${res.waiting} more will be checked on the next hourly run.`;
    setStatus(text);
  }
  refresh();
});

async function activeTab() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true }).catch(() => []);
  return tab ?? null;
}

// Use the open tab's title only when the URL being added is that tab's page.
async function titleFor(url) {
  const tab = await activeTab();
  return tab?.url && X.productKey(tab.url) === X.productKey(url) ? tab.title ?? "" : "";
}

// Pre-fill with the current tab's address for convenience.
activeTab().then((tab) => {
  if (tab?.url && /^https?:/.test(tab.url)) urlInput.value = tab.url;
});

// Redraw whenever the background worker saves a change, unless you are in
// the middle of typing a target (a redraw would wipe the box). During a
// "Check now" the worker saves once per watch, so redraws are bundled: the
// list is rebuilt once things go quiet, not under your cursor on every save.
let redraw = null;
let latest = null;
chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== "local") return;
  if (changes.notifyError) renderNotice();
  if (!changes.watches) return;
  latest = changes.watches.newValue ?? [];
  clearTimeout(redraw);
  redraw = setTimeout(() => {
    if (listEl.contains(document.activeElement) && document.activeElement.tagName === "INPUT") return;
    render(latest);
  }, 200);
});

refresh();
renderNotice();
