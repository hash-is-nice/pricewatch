// PriceWatch demo shop. A pretend product page on your own computer whose price you
// can change, so you can see a real price drop notification without waiting
// for a real shop to change its price.
//
//   node tests/demo-shop/server.js
//
//   Product page (watch this one):  http://localhost:8791/product
//   Control page (change the price): http://localhost:8791/
//
// No packages. It only listens on this computer (127.0.0.1), nothing goes online.
// Stop it with Ctrl+C. The price goes back to the start each time it runs.

const http = require("http");

const PORT = Number(process.env.PORT) || 8791;
const NAME = "PriceWatch Demo Desk Lamp";
const START_PRICE = 49.99;
let price = START_PRICE;

const money = (n) => `£${n.toFixed(2)}`;

function productPage() {
  // The price is in the page twice: as JSON-LD (the hidden product data shops
  // publish, which PriceWatch reads first) and as visible text.
  const data = {
    "@context": "https://schema.org",
    "@type": "Product",
    name: NAME,
    offers: { "@type": "Offer", price: price.toFixed(2), priceCurrency: "GBP", availability: "https://schema.org/InStock" },
  };
  return `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${NAME} | Demo Shop</title>
<script type="application/ld+json">${JSON.stringify(data)}</script>
<style>
  body { margin: 0; font: 16px/1.5 -apple-system, "Helvetica Neue", sans-serif; background: #f4f4f1; color: #151515; }
  main { max-width: 520px; margin: 12vh auto; padding: 32px; background: #fff; border-radius: 14px; }
  .tag { font-size: 12px; letter-spacing: .08em; text-transform: uppercase; color: #6a6a6a; }
  h1 { margin: 6px 0 14px; font-size: 26px; }
  .price { font-size: 40px; font-weight: 700; }
  p { color: #555; }
</style></head><body><main>
  <div class="tag">Demo shop, not a real product</div>
  <h1>${NAME}</h1>
  <div class="price">${money(price)}</div>
  <p>In stock. This page exists only to test PriceWatch alerts.</p>
</main></body></html>`;
}

function controlPage() {
  const btn = (label, value) =>
    `<form method="post" action="/price"><input type="hidden" name="price" value="${value.toFixed(2)}"><button>${label}</button></form>`;
  return `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>PriceWatch demo shop control</title>
<style>
  body { margin: 0; font: 15px/1.55 -apple-system, "Helvetica Neue", sans-serif; background: #0b0d0b; color: #e9efe9; }
  main { max-width: 560px; margin: 8vh auto; padding: 0 24px; }
  h1 { font-size: 20px; margin: 0 0 4px; }
  .now { font-size: 56px; font-weight: 700; color: #9dff5b; margin: 10px 0 18px; }
  .row { display: flex; flex-wrap: wrap; gap: 10px; margin-bottom: 26px; }
  form { margin: 0; display: flex; gap: 8px; }
  button { font: inherit; padding: 9px 14px; border-radius: 8px; border: 1px solid #2c342c; background: #161a16; color: inherit; cursor: pointer; }
  button:hover { border-color: #9dff5b; }
  input[type=number] { font: inherit; width: 110px; padding: 9px 10px; border-radius: 8px; border: 1px solid #2c342c; background: #0b0d0b; color: inherit; }
  ol { padding-left: 20px; color: #b8c2b8; }
  code, a { color: #9dff5b; }
</style></head><body><main>
  <h1>Demo shop price</h1>
  <div class="now">${money(price)}</div>
  <div class="row">
    ${btn("Drop £5", Math.max(0.01, price - 5))}
    ${btn("Drop £1", Math.max(0.01, price - 1))}
    ${btn("Raise £5", price + 5)}
    ${btn(`Reset to ${money(START_PRICE)}`, START_PRICE)}
    <form method="post" action="/price"><input type="number" name="price" min="0.01" step="0.01" placeholder="Set price"><button>Set</button></form>
  </div>
  <ol>
    <li>In PriceWatch, watch <a href="/product">http://localhost:${PORT}/product</a>.</li>
    <li>Come back here and drop the price.</li>
    <li>Open PriceWatch and press Check now. A notification should appear.</li>
  </ol>
</main></body></html>`;
}

function send(res, status, body, headers = {}) {
  res.writeHead(status, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", ...headers });
  res.end(body);
}

http
  .createServer((req, res) => {
    const path = new URL(req.url, `http://localhost:${PORT}`).pathname;

    if (req.method === "GET" && path === "/product") return send(res, 200, productPage());
    if (req.method === "GET" && path === "/") return send(res, 200, controlPage());

    if (req.method === "POST" && path === "/price") {
      let body = "";
      req.on("data", (chunk) => {
        body += chunk;
        if (body.length > 1000) req.destroy();
      });
      req.on("end", () => {
        const next = Number(new URLSearchParams(body).get("price"));
        if (Number.isFinite(next) && next > 0 && next < 100000) {
          price = Math.round(next * 100) / 100;
          console.log(`Price is now ${money(price)}`);
        }
        send(res, 303, "", { Location: "/" });
      });
      return;
    }

    send(res, 404, "Not found");
  })
  .listen(PORT, "127.0.0.1", () => {
    console.log(`Demo shop running. Product: http://localhost:${PORT}/product   Control: http://localhost:${PORT}/`);
  });
