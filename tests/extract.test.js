// Offline tests for extract.js. No packages needed:
//   node tests/extract.test.js
// The fixtures are small pieces of real pages, so these pass without internet.

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const X = require("../extract.js");

const fixture = (name) => fs.readFileSync(path.join(__dirname, "fixtures", name), "utf8");
let passed = 0;
function test(name, fn) {
  try {
    fn();
    passed += 1;
  } catch (e) {
    console.error(`FAIL  ${name}\n      ${e.message}`);
    process.exitCode = 1;
  }
}

// ---- reading price text
test("plain prices", () => {
  assert.deepEqual(X.parsePrice("£161.99"), { price: 161.99, currency: "GBP", from: false });
  assert.deepEqual(X.parsePrice("US $25.00"), { price: 25, currency: "USD", from: false });
  assert.deepEqual(X.parsePrice("GBP 10.00"), { price: 10, currency: "GBP", from: false });
  assert.deepEqual(X.parsePrice("£42.99 each"), { price: 42.99, currency: "GBP", from: false });
});
test("thousands and European formats", () => {
  assert.equal(X.parsePrice("$1,299.00").price, 1299);
  assert.equal(X.parsePrice("1.299,00 €").price, 1299);
  assert.equal(X.parsePrice("1 299,00 €").price, 1299);
  assert.equal(X.parsePrice("£1,299").price, 1299);
  assert.equal(X.parsePrice("EUR 12,50").price, 12.5);
  assert.equal(X.parsePrice("1.299,00 €").currency, "EUR");
});
test("ranges and 'from' prices keep the low end and say so", () => {
  assert.deepEqual(X.parsePrice("£10.00 to £25.00"), { price: 10, currency: "GBP", from: true });
  assert.deepEqual(X.parsePrice("£12.50+"), { price: 12.5, currency: "GBP", from: true });
});
test("other dollars are not mistaken for US dollars", () => {
  assert.equal(X.parsePrice("C $15.00").currency, "CAD");
  assert.equal(X.parsePrice("AU $9.95").currency, "AUD");
});
test("text with no price gives null", () => {
  assert.equal(X.parsePrice("Free"), null);
  assert.equal(X.parsePrice(""), null);
  assert.equal(X.parsePrice(null), null);
});

// ---- telling products apart
test("product keys ignore tracking junk", () => {
  assert.equal(X.productKey("https://www.amazon.co.uk/Some-Name/dp/B00MNV8E0C/ref=sr_1_1?crid=1&th=1"), "amazon.co.uk:B00MNV8E0C");
  assert.equal(X.productKey("https://www.amazon.co.uk/gp/product/B00MNV8E0C"), "amazon.co.uk:B00MNV8E0C");
  assert.equal(X.productKey("https://www.ebay.co.uk/itm/407040496091?_trksid=abc"), "ebay.co.uk:407040496091");
  assert.equal(X.productKey("https://www.etsy.com/uk/listing/837615700/a-mug?ref=search"), "etsy.com:837615700");
  assert.equal(X.productKey("https://www.etsy.com/listing/837615700"), "etsy.com:837615700");
  assert.equal(X.productKey("https://shop.example/p/lamp/?utm_source=x&colour=oak#reviews"), "shop.example/p/lamp?colour=oak");
  assert.equal(X.productKey("chrome://extensions"), null);
});
test("the same ASIN on two Amazon sites is two products", () => {
  assert.notEqual(X.productKey("https://www.amazon.com/dp/B00MNV8E0C"), X.productKey("https://www.amazon.co.uk/dp/B00MNV8E0C"));
});
test("store detection", () => {
  assert.equal(X.storeFor("https://www.amazon.co.uk/dp/B00MNV8E0C"), "amazon");
  assert.equal(X.storeFor("https://www.ebay.com/itm/1"), "ebay");
  assert.equal(X.storeFor("https://www.etsy.com/uk/listing/1"), "etsy");
  assert.equal(X.storeFor("https://notamazon.example/dp/B00MNV8E0C"), null);
  assert.equal(X.isStoreProduct("https://www.ebay.co.uk/sch/i.html?_nkw=lego"), false);
  assert.equal(X.isStoreProduct("https://www.ebay.co.uk/itm/407040496091"), true);
});

// ---- Amazon
test("Amazon: reads the price you pay, not the sponsored row or Subscribe & Save", () => {
  const r = X.fromHtml(fixture("amazon-in-stock.html"), "https://www.amazon.co.uk/dp/B00MNV8E0C");
  assert.deepEqual(r, { price: 8.82, currency: "GBP", from: false, source: "amazon-pricetopay" });
});
test("Amazon: falls back to the page's price data when the visible block is missing", () => {
  const html = fixture("amazon-in-stock.html").replace(/<div id="corePriceDisplay[\s\S]*?(?=<div[^>]*twister-plus)/, "");
  const r = X.fromHtml(html, "https://www.amazon.co.uk/dp/B00MNV8E0C");
  assert.deepEqual(r, { price: 8.82, currency: "GBP", from: false, source: "amazon-json" });
});
test("Amazon: out of stock gives null instead of another product's price", () => {
  assert.equal(X.fromHtml(fixture("amazon-out-of-stock.html"), "https://www.amazon.com/dp/B09B8V1LZ3"), null);
});
test("Amazon: a bare $ follows the site's home currency", () => {
  const html = '<span class="a-price priceToPay"><span class="a-offscreen"> </span><span class="a-price-symbol">$</span><span class="a-price-whole">1,049<span class="a-price-decimal">.</span></span><span class="a-price-fraction">50</span></span>';
  assert.deepEqual(X.fromHtml(html, "https://www.amazon.ca/dp/B00MNV8E0C"), { price: 1049.5, currency: "CAD", from: false, source: "amazon-pricetopay" });
  assert.equal(X.fromHtml(html, "https://www.amazon.com/dp/B00MNV8E0C").currency, "USD");
});

// ---- eBay
test("eBay: live page", () => {
  const r = X.fromHtml(fixture("ebay-live.html"), "https://www.ebay.co.uk/itm/407040496091");
  assert.deepEqual(r, { price: 161.99, currency: "GBP", from: false, source: "ebay-primary" });
});
test("eBay: raw HTML with unquoted attributes, ignoring the was-price and the converted estimate", () => {
  const r = X.fromHtml(fixture("ebay-raw.html"), "https://www.ebay.co.uk/itm/405425872360");
  assert.deepEqual(r, { price: 42.99, currency: "GBP", from: false, source: "ebay-primary" });
});
test("eBay: falls back to JSON-LD, using the offer price not the list price", () => {
  const html = fixture("ebay-live.html").replace(/<div class="x-price-primary"[\s\S]*?<\/div>/, "");
  const r = X.fromHtml(html, "https://www.ebay.co.uk/itm/407040496091");
  assert.deepEqual(r, { price: 161.99, currency: "GBP", from: false, source: "ebay-json-ld" });
});

// ---- Etsy
test("Etsy: sale price, not the struck-through original or the postage total", () => {
  const r = X.fromHtml(fixture("etsy-live.html"), "https://www.etsy.com/uk/listing/4448501401/mug");
  assert.deepEqual(r, { price: 9.9, currency: "GBP", from: true, source: "etsy-buybox" });
});
test("Etsy: a captcha page gives null and is recognised as blocked", () => {
  const wall = "<html><head><title>etsy.com</title></head><body><p>Please enable JS and disable any ad blocker</p><script>var dd={'rt':'c'}</script><div>captcha</div></body></html>";
  assert.equal(X.fromHtml(wall, "https://www.etsy.com/uk/listing/1/x"), null);
  assert.equal(X.looksBlocked(wall), true);
});

// ---- any other site
test("generic: JSON-LD inside @graph, cheapest of several offers", () => {
  const r = X.fromHtml(fixture("generic-jsonld.html"), "https://shop.example/p/lamp");
  assert.deepEqual(r, { price: 1299, currency: "GBP", from: true, source: "json-ld" });
});
test("generic: AggregateOffer low price", () => {
  const html = '<script type="application/ld+json">{"@type":"Product","offers":{"@type":"AggregateOffer","lowPrice":"19.00","highPrice":"29.00","priceCurrency":"EUR"}}</script>';
  assert.deepEqual(X.fromHtml(html, "https://shop.example/a"), { price: 19, currency: "EUR", from: true, source: "json-ld" });
});
test("generic: meta tags and microdata", () => {
  const meta = '<meta property="product:price:amount" content="24.50"><meta property="product:price:currency" content="GBP">';
  assert.deepEqual(X.fromHtml(meta, "https://shop.example/b"), { price: 24.5, currency: "GBP", from: false, source: "meta" });
  const micro = '<span itemprop="price" content="12.99">£12.99</span><meta itemprop="priceCurrency" content="GBP">';
  assert.deepEqual(X.fromHtml(micro, "https://shop.example/c"), { price: 12.99, currency: "GBP", from: false, source: "meta" });
});
test("generic: broken JSON-LD is skipped, last-resort guess still works", () => {
  const html = '<html><head><title>Lamp £45.00 | Shop</title><script type="application/ld+json">{oops</script></head><body></body></html>';
  assert.deepEqual(X.fromHtml(html, "https://shop.example/d"), { price: 45, currency: "GBP", from: false, source: "guess" });
});
test("no price anywhere gives null", () => {
  assert.equal(X.fromHtml("<html><body><p>Hello</p></body></html>", "https://shop.example/e"), null);
  assert.equal(X.fromHtml("", "https://shop.example/e"), null);
});

test("JSON-LD and meta prices with three decimals are not read as thousands", () => {
  const ld = `<script type="application/ld+json">{"@type":"Product","offers":{"@type":"Offer","price":"12.990","priceCurrency":"KWD"}}</script>`;
  assert.equal(X.fromHtml(ld, "https://shop.example/f").price, 12.99);
  const meta = `<meta property="product:price:amount" content="12.990"><meta property="product:price:currency" content="KWD">`;
  assert.equal(X.fromHtml(meta, "https://shop.example/g").price, 12.99);
});
test("amazon: a per-unit price after an empty price block is never read as the price", () => {
  const html = `<span class="a-price aok-align-center priceToPay"><span aria-hidden="true"><span class="a-price-symbol">£</span></span></span>
    <span class="a-price a-text-price"><span class="a-offscreen">£0.17</span></span>`;
  assert.equal(X.fromHtml(html, "https://www.amazon.co.uk/dp/B000000000"), null);
});
test("amazon: the old-style product address counts as a product page", () => {
  assert.equal(X.isStoreProduct("https://www.amazon.co.uk/exec/obidos/ASIN/B000000000"), true);
});

test("site pattern: one shop, its subdomains, http and https", () => {
  assert.equal(X.sitePattern("https://www.amazon.co.uk/dp/B000000000"), "*://*.amazon.co.uk/*");
  assert.equal(X.sitePattern("http://shop.example/p/lamp?x=1"), "*://*.shop.example/*");
  assert.equal(X.sitePattern("https://m.shop.example/p"), "*://*.shop.example/*");
  assert.equal(X.sitePattern("http://localhost:8791/product"), "*://localhost/*");
  assert.equal(X.sitePattern("http://192.168.1.20/item"), "*://192.168.1.20/*");
  assert.equal(X.sitePattern("chrome://extensions"), null);
});

test("money formatting", () => {
  assert.match(X.formatMoney(8.82, "GBP"), /£8\.82/);
  assert.equal(X.formatMoney(8.5, null), "8.50");
  assert.equal(X.formatMoney(8.5, "NOT-A-CODE"), "8.50");
});

console.log(`${passed} passed${process.exitCode ? ", some FAILED" : ""}`);
