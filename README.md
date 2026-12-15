# PriceWatch

A small Chrome extension. Paste a product link and it tells you when the price drops.

Free, with no account, no sign-up and no tracking. Everything stays in your browser.

- Watch as many products as you like, on any shop.
- Each one is checked every hour while Chrome is open.
- Get a desktop notification on any drop, or only when the price goes under a target you set.
- A number on the toolbar icon shows drops you have not looked at yet, so a hidden notification is never missed.

Built with plain HTML, CSS and JavaScript. Manifest V3, no build step, no dependencies.

## Install

PriceWatch is not on the Chrome Web Store, so it is loaded from this folder.

1. Download this repository (green **Code** button, then **Download ZIP**) and unzip it, or clone it.
2. Open `chrome://extensions` in Chrome and switch on **Developer mode** (top right).
3. Click **Load unpacked** and pick the folder.
4. Pin PriceWatch to the toolbar, open a product page, click the icon and press **Watch**.
5. The first time you watch something on a shop, Chrome asks whether PriceWatch may read that site. Choose **Allow**.

To update, replace the folder's files and press the reload arrow on the extension's card. Do not press **Remove**: that deletes your watches.

## How a price is read

For each watch, in this order:

1. **The open tab.** If the product is open in a tab (Amazon, eBay and Etsy only), the price is read from the page you are looking at. This works even when the shop blocks background requests.
2. **A background fetch.** Otherwise the page is fetched in the background, without your cookies, and the price is read from the HTML.
3. **Neither worked.** The last price is kept and the popup says why (blocked, out of stock and so on).

| Shop | Background fetch | Open tab |
|---|---|---|
| Amazon | Usually works, sometimes a bot check | Works |
| eBay | Blocked | Works |
| Etsy | Blocked | Works |
| Other sites | Structured data, then meta tags, then a careful guess | Not used |

So on eBay and Etsy the price refreshes when you visit the page, or on a check while the tab is open.

On the three named shops only the main price block is read. If that block is missing (out of stock, for instance) nothing is returned, because guessing there tends to pick up a sponsored product's price.

## Alerts

- **No target set:** you get a notification on any drop from the last price.
- **Target set** ("Alert under" in the popup): drops that stay above the target are silent. You are notified when the price first gets to the target or under, again on each new low, and again if it climbs back above and returns a day or more later. A price that flickers either side of the target does not alert each time.
- If the price is already under the target when you set it, nothing fires. You hear about further drops.
- The target is in the currency the watch shows. Clear the box to go back to any-drop alerts.
- Every alert also puts a number on the toolbar icon and a "Dropped from" line under the price in the popup. Opening the popup clears the number; the line stays until the price moves again. This matters because your computer can hide a notification (a Focus mode, or notifications switched off for Chrome) and Chrome still reports it as shown.

The rules live in `alerts.js`.

## Privacy and permissions

- **What leaves your browser:** only ordinary page requests to the product links you chose to watch, about once an hour each. They are sent without cookies, so shops do not see you as logged in. Nothing else is sent anywhere: no analytics, no accounts, no server of ours.
- **Where your list is kept:** in Chrome's local storage on your computer. It is not synced.
- **Permissions:** `storage` (your list), `alarms` (the hourly timer), `notifications` (the alerts) and `activeTab` (fills in the address of the page you are on when you click the icon).
- **Website access is asked for one shop at a time.** PriceWatch has no blanket access to the web. The first time you watch a product on a shop, Chrome asks whether it may read that site, and a shop you have not allowed is never contacted. When you remove the last watch on a shop, the access is handed back.
- A content script runs on Amazon, eBay and Etsy pages. It does nothing unless the page is a product page, where it reads the price. It never changes the page.

## Files

- `manifest.json` extension settings.
- `background.js` the service worker: the watch list, the hourly check, notifications, the toolbar badge.
- `extract.js` reads a price out of HTML. Shared by the worker, the content script, the popup and the tests.
- `alerts.js` decides when a new price deserves a notification.
- `content.js` runs inside Amazon, eBay and Etsy product pages and reports the price.
- `popup.html`, `popup.js` the popup.
- `icons/` the icon PNGs. `tools/make-icons.py` redraws them (Python standard library only).
- `fonts/` the popup's typeface, Figtree, bundled so nothing loads from the web.
- `tests/` plain node scripts, no packages.
- `tools/` helpers for development. Not needed to use the extension.

## Development

```
node tests/extract.test.js      # the price reader, offline, against trimmed real pages
node tests/alerts.test.js       # the alert rules, offline
node tests/background.test.js   # the worker, run against a fake Chrome
node tests/live-check.js        # fetches real pages; needs internet, results vary
node tests/demo-shop/server.js  # a pretend shop on localhost:8791 with buttons to drop the price
```

Chrome keeps its own copy of the background code. After changing `background.js`, `alerts.js` or `extract.js`, reload the extension (the arrow on its card in `chrome://extensions`) before testing, or Chrome runs the old code. Tabs that were already open need a refresh before the extension can read them.

`tools/dev.html` does that reload from a tab, and can also run a price check, set a target or report the toolbar badge. The addresses are listed at the top of `tools/dev.js`.

## Known limitations

- Prices are only checked while Chrome is running.
- eBay and Etsy only refresh while their page is open in a tab (see above).
- Shop pages change. If a shop stops returning prices, its rule in `extract.js` needs updating; `tests/live-check.js` shows it quickly for Amazon.
- A background fetch can come back in another currency than your tab shows (shops convert by location). Those readings are ignored, not compared.
- Amazon: the main desktop layout is covered. Kindle-only pages and "see all buying options" pages have no main price block and return nothing.
- eBay auctions show the current bid as the price.
- Items with variations show a "from" price until one is picked.

## Licence

The code is under the [MIT licence](LICENSE). The bundled Figtree typeface is under the SIL Open Font License 1.1 (`fonts/OFL.txt`).

PriceWatch is a personal project and is not connected to Amazon, eBay, Etsy or any other shop.
