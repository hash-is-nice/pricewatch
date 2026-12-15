// PriceWatch content script. Chrome runs this inside Amazon, eBay and Etsy
// pages (the list is in manifest.json), after extract.js.
//
// It reads the price from the page you are actually looking at, which works
// even when those shops block the background fetch. It does two things:
//   1. answers the background worker when it asks for the price ("pw-scrape"),
//   2. reports the price once when a product page loads, so a watch refreshes
//      just by you visiting the page.
// It never changes the page.

(() => {
  const X = globalThis.PriceExtract;
  if (!X || !X.isStoreProduct(location.href)) return;

  // Collects the few parts of the page that hold the real price and hands
  // them to the same extractor the background worker uses.
  function scrape() {
    const store = X.storeFor(location.href);
    if (!store || !X.isStoreProduct(location.href)) return null;
    const picked = [];
    for (const selector of X.SCOPES[store]) {
      for (const el of document.querySelectorAll(selector)) {
        if (picked.some((p) => p === el || p.contains(el))) continue;
        picked.push(el);
      }
    }
    if (!picked.length) return null;
    return X.fromHtml(picked.map((el) => el.outerHTML).join("\n"), location.href);
  }

  function report() {
    const reading = scrape();
    if (!reading) return false;
    try {
      chrome.runtime
        .sendMessage({ type: "pageReading", reading, title: document.title })
        .catch(() => {});
    } catch {
      // The extension was reloaded while this tab stayed open. Nothing to do.
    }
    return true;
  }

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (msg && msg.type === "pw-scrape") {
      sendResponse({ reading: scrape(), title: document.title });
    }
    return false;
  });

  // Report on load. Some pages fill the price in a moment later, so try once more.
  if (!report()) setTimeout(report, 2500);
})();
