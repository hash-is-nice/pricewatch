// Live check: fetches real product pages the same way the background worker
// does (no cookies) and prints what extract.js makes of them.
//   node tests/live-check.js                      a few default Amazon pages
//   node tests/live-check.js <url> [<url> ...]    your own URLs
// This needs internet and the results change as prices change, so it is kept
// apart from the offline tests. eBay and Etsy block this kind of request
// ("blocked" below is expected for them): they are read from the open tab.

const X = require("../extract.js");

const DEFAULTS = [
  "https://www.amazon.co.uk/dp/1847941834",
  "https://www.amazon.co.uk/dp/B00MNV8E0C",
  "https://www.amazon.com/dp/0735211299",
  "https://www.amazon.co.uk/dp/B0CHX1W1XY",
  "https://www.ebay.co.uk/itm/407040496091",
  "https://www.etsy.com/uk/listing/837615700",
];

async function check(url) {
  try {
    const res = await fetch(url, {
      redirect: "follow",
      signal: AbortSignal.timeout(15000),
      headers: {
        Accept: "text/html,application/xhtml+xml",
        "Accept-Language": "en-GB,en;q=0.9",
        "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
      },
    });
    const html = await res.text();
    if (!res.ok) return `HTTP ${res.status}${[401, 403, 429, 503].includes(res.status) || X.looksBlocked(html) ? " (blocked)" : ""}`;
    const r = X.fromHtml(html, url);
    if (!r) return X.looksBlocked(html) ? "blocked" : "no price found (out of stock?)";
    return `${r.from ? "from " : ""}${X.formatMoney(r.price, r.currency)}  [${r.currency ?? "?"}, ${r.source}]  ${X.titleFrom(html).slice(0, 50)}`;
  } catch (e) {
    return `failed: ${e.name === "TimeoutError" ? "timeout" : e.message}`;
  }
}

(async () => {
  const urls = process.argv.slice(2).length ? process.argv.slice(2) : DEFAULTS;
  for (const url of urls) console.log(`${url}\n    ${await check(url)}`);
})();
