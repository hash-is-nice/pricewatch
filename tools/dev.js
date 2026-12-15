// PriceWatch dev helper. For building and testing only: leave the tools/
// folder out of anything uploaded to the Chrome Web Store.
//
// Each action runs as soon as the page opens, so only open these addresses on
// purpose. Web pages and other extensions cannot open or message this page
// (the manifest lists no web_accessible_resources), so it is only ever you.
//
// Why it exists: Chrome keeps its own copy of the background code and does not
// notice when the files on disk change, so a new popup can end up talking to
// old background code. This page fixes that without the Extensions page.
//
// Open it in a tab, with the extension's ID in place of <id>:
//   chrome-extension://<id>/tools/dev.html?do=reload   reload the whole extension from disk
//   chrome-extension://<id>/tools/dev.html?do=check    run a price check now, the way the hourly timer does
//   chrome-extension://<id>/tools/dev.html?do=status   show what the toolbar badge says
//   chrome-extension://<id>/tools/dev.html?do=target&price=20   set the "Alert under" price (&price=clear removes it)
// Add &match=localhost to check or target only the watches whose address contains that text.
//
// It changes nothing in the extension itself and needs no extra permissions.

const CHECK_ALARM = "pricewatch-check"; // same name as in background.js
const out = document.getElementById("out");
const say = (text) => { out.textContent = text; };

async function closeThisTab() {
  const tab = await chrome.tabs.getCurrent();
  if (tab) chrome.tabs.remove(tab.id);
}

async function run() {
  const params = new URLSearchParams(location.search);
  const action = params.get("do");
  // &match=localhost limits check and target to watches whose address contains that text.
  const match = params.get("match") || "";
  const matches = (w) => String(w.url || "").includes(match);

  if (action === "reload") {
    say("Reloading PriceWatch from disk. This tab will close.");
    // Same as the circular arrow on the Extensions page. Watches are kept.
    setTimeout(() => chrome.runtime.reload(), 400);
    return;
  }

  if (action === "check") {
    // The timer only checks watches that are due, so mark them all as due,
    // then ring the timer early. The hourly rhythm carries on afterwards.
    const { watches = [] } = await chrome.storage.local.get("watches");
    const due = watches.filter(matches);
    for (const w of due) w.lastChecked = 0;
    await chrome.storage.local.set({ watches });
    chrome.alarms.create(CHECK_ALARM, { when: Date.now() + 300, periodInMinutes: 60 });
    say(`Checking ${due.length} watch${due.length === 1 ? "" : "es"} now. This tab will close.`);
    setTimeout(closeThisTab, 1500);
    return;
  }

  if (action === "target") {
    // Sets (or with &price=clear, clears) the "Alert under" price on the
    // matching watches, using the same rule code the popup's box ends up
    // calling. A missing price does nothing, so a half-typed address can't
    // wipe every target.
    const typed = params.get("price");
    if (!typed) return say("Add &price=20 to set a target, or &price=clear to remove it.");
    const target = typed === "clear" ? null : PriceAlerts.parseTarget(typed);
    if (target === undefined) return say("That price isn't usable. Try &price=20");
    const { watches = [] } = await chrome.storage.local.get("watches");
    const chosen = watches.filter(matches);
    for (const w of chosen) PriceAlerts.setTarget(w, target, Date.now());
    await chrome.storage.local.set({ watches });
    say(`Target ${target == null ? "cleared" : `set to ${target}`} on ${chosen.length} watch${chosen.length === 1 ? "" : "es"}. This tab will close.`);
    setTimeout(closeThisTab, 1500);
    return;
  }

  if (action === "status") {
    // Shows what the toolbar badge says right now, and puts it in the tab's
    // title so it can be read from outside the page.
    const badge = await chrome.action.getBadgeText({});
    const { watches = [], notifyError = null } = await chrome.storage.local.get(["watches", "notifyError"]);
    const unseen = watches.filter((w) => w.drop && !w.drop.seen).length;
    const blocked = watches.filter((w) => w.lastError === "no-permission").length;
    const line = `badge "${badge}", unseen drops ${unseen}, watches ${watches.length}, not allowed ${blocked}, notification error ${notifyError ? notifyError.message : "none"}`;
    document.title = `PW ${line}`;
    say(`Toolbar ${line}. This tab will close.`);
    setTimeout(closeThisTab, 5000);
    return;
  }

  say("Add ?do=reload, ?do=check, ?do=status or ?do=target&price=20 to the address. See the notes at the top of tools/dev.js.");
}

run().catch((e) => say(`Something went wrong: ${(e && e.message) || e}`));
