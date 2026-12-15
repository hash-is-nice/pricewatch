// PriceWatch price extraction.
//
// Everything here works on plain HTML text, with no DOM. That matters because
// this one file is loaded in three places:
//   1. the service worker (background.js), which has no DOMParser,
//   2. the content script (content.js), which hands it pieces of the live page,
//   3. node, for the tests in tests/.
//
// The main entry point is PriceExtract.fromHtml(html, url). It returns a
// "reading": { price, currency, from, source } or null when no price is found.
//   price    number, e.g. 161.99
//   currency ISO code such as "GBP", or null when it can't be told
//   from     true when the price is the low end of a range ("from £10")
//   source   which rule found it, handy when debugging

(function (root) {
  "use strict";

  // ---------------------------------------------------------------- stores

  const STORES = [
    { id: "amazon", host: /(^|\.)amazon\.[a-z.]{2,6}$/ },
    { id: "ebay", host: /(^|\.)ebay\.[a-z.]{2,6}$/ },
    { id: "etsy", host: /(^|\.)etsy\.com$/ },
  ];

  // Parts of the live page the content script hands over for each store.
  // Keeping the list tight is what stops a sponsored product's price being
  // mistaken for the real one.
  const SCOPES = {
    amazon: [
      "#corePriceDisplay_desktop_feature_div",
      "#corePrice_feature_div",
      "#corePrice_desktop",
      "#apex_desktop",
      ".twister-plus-buying-options-price-data",
      "#priceblock_ourprice",
      "#priceblock_dealprice",
      "#priceblock_saleprice",
    ],
    ebay: [".x-price-primary", 'script[type="application/ld+json"]'],
    etsy: ['[data-buy-box-region="price"]', 'script[type="application/ld+json"]'],
  };

  function parseUrl(url) {
    try {
      const u = new URL(url);
      return u.protocol === "http:" || u.protocol === "https:" ? u : null;
    } catch {
      return null;
    }
  }

  function storeFor(url) {
    const u = parseUrl(url);
    if (!u) return null;
    const host = u.hostname.toLowerCase();
    const store = STORES.find((s) => s.host.test(host));
    return store ? store.id : null;
  }

  const TRACKING_PARAMS = /^(utm_\w+|gclid|fbclid|msclkid|mc_cid|mc_eid|ref|ref_|_trksid|_trkparms)$/i;

  // A stable name for "the same product", so a tab URL full of tracking
  // junk still matches the watch it belongs to.
  // Returns null for anything that isn't a web URL.
  function productKey(url) {
    const u = parseUrl(url);
    if (!u) return null;
    const host = u.hostname.toLowerCase().replace(/^(www|m|smile)\./, "");
    const store = storeFor(url);
    const path = u.pathname;

    if (store === "amazon") {
      const m = path.match(/\/(?:dp|gp\/product|gp\/aw\/d|exec\/obidos\/ASIN)\/([A-Za-z0-9]{10})(?=[/?]|$)/);
      if (m) return `${host}:${m[1].toUpperCase()}`;
    } else if (store === "ebay") {
      const m = path.match(/\/itm\/(?:[^/]+\/)?(\d{9,})(?=[/?]|$)/);
      if (m) return `${host}:${m[1]}`;
    } else if (store === "etsy") {
      const m = path.match(/\/listing\/(\d+)/);
      if (m) return `${host}:${m[1]}`;
    }

    // Any other site: the address without tracking parameters or #fragment.
    const params = [...u.searchParams.entries()]
      .filter(([k]) => !TRACKING_PARAMS.test(k))
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    const query = params.length ? "?" + params.map(([k, v]) => `${k}=${v}`).join("&") : "";
    return `${host}${path.replace(/\/+$/, "")}${query}`;
  }

  // The site a URL belongs to, written the way Chrome's permission prompt
  // wants it: "*://*.shop.example/*". That covers http and https, and the
  // shop's own subdomains, so "shop.example" forwarding to "www.shop.example"
  // stays inside what you allowed. Returns null for anything that isn't a
  // web address.
  function sitePattern(url) {
    const u = parseUrl(url);
    if (!u) return null;
    const host = u.hostname.toLowerCase();
    // Numbered addresses and single-word hosts (localhost) have no subdomains.
    if (!host.includes(".") || /^[\d.]+$/.test(host) || host.startsWith("[")) return `*://${host}/*`;
    return `*://*.${host.replace(/^(www|m|smile)\./, "")}/*`;
  }

  // True when the URL is a product page on one of the three known stores.
  function isStoreProduct(url) {
    const store = storeFor(url);
    if (!store) return false;
    const u = parseUrl(url);
    if (store === "amazon") return /\/(?:dp|gp\/product|gp\/aw\/d|exec\/obidos\/ASIN)\/[A-Za-z0-9]{10}/.test(u.pathname);
    if (store === "ebay") return /\/itm\//.test(u.pathname);
    return /\/listing\/\d+/.test(u.pathname);
  }

  // ----------------------------------------------------------- text helpers

  const ENTITIES = {
    amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ",
    pound: "£", euro: "€", yen: "¥", cent: "¢", dollar: "$",
  };

  function decodeEntities(text) {
    return String(text).replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (whole, code) => {
      if (code[0] === "#") {
        const n = code[1] === "x" || code[1] === "X" ? parseInt(code.slice(2), 16) : parseInt(code.slice(1), 10);
        return Number.isFinite(n) && n > 0 && n < 0x110000 ? String.fromCodePoint(n) : whole;
      }
      const hit = ENTITIES[code.toLowerCase()];
      return hit ?? whole;
    });
  }

  function stripTags(html) {
    return decodeEntities(
      String(html)
        .replace(/<script\b[\s\S]*?<\/script>/gi, " ")
        .replace(/<style\b[\s\S]*?<\/style>/gi, " ")
        .replace(/<!--[\s\S]*?-->/g, " ")
        .replace(/<[^>]+>/g, " ")
    ).replace(/[\s  ]+/g, " ").trim();
  }

  // ------------------------------------------------------- price + currency

  const CURRENCY_CODES = [
    "GBP", "USD", "EUR", "CAD", "AUD", "NZD", "JPY", "CHF", "SEK", "NOK", "DKK", "PLN",
    "CZK", "HUF", "INR", "MXN", "BRL", "SGD", "HKD", "AED", "SAR", "TRY", "ILS", "ZAR",
    "KRW", "CNY", "RON", "BGN", "EGP", "MYR", "PHP", "THB", "TWD",
  ];
  const CODE_RE = new RegExp(`\\b(${CURRENCY_CODES.join("|")})\\b`);

  // Best guess at the currency named in a short piece of price text.
  // A bare "$" is read as US dollars; "C $", "AU $" and friends are caught first.
  function currencyFrom(text) {
    if (!text) return null;
    const t = String(text);
    const code = t.match(CODE_RE);
    if (code) return code[1];
    if (/\bUS\s?\$/.test(t)) return "USD";
    if (/\bC(?:A|DN)?\s?\$/.test(t)) return "CAD";
    if (/\bAU?\s?\$/.test(t)) return "AUD";
    if (/\bNZ\s?\$/.test(t)) return "NZD";
    if (/\bHK\s?\$/.test(t)) return "HKD";
    if (/\bS\s?\$/.test(t)) return "SGD";
    if (/\bR\s?\$/.test(t)) return "BRL";
    if (t.includes("£")) return "GBP";
    if (t.includes("€")) return "EUR";
    if (t.includes("₹")) return "INR";
    if (t.includes("¥")) return "JPY";
    if (t.includes("zł")) return "PLN";
    if (t.includes("$")) return "USD";
    return null;
  }

  const NUMBER_RE = /\d{1,3}(?:[.,\s  ']\d{3})+(?:[.,]\d{1,2})?(?!\d)|\d+(?:[.,]\d{1,2})?(?!\d)/g;

  // "1,299.00", "1.299,00", "1 299,00", "12.5", "1,299" -> a number.
  function toNumber(raw) {
    let s = String(raw).replace(/[\s  ']/g, "");
    const decimal = s.match(/[.,](\d{1,2})$/);
    if (decimal) {
      const whole = s.slice(0, decimal.index).replace(/[.,]/g, "");
      s = `${whole}.${decimal[1]}`;
    } else {
      s = s.replace(/[.,]/g, ""); // only thousands separators left
    }
    const n = Number(s);
    return Number.isFinite(n) ? n : null;
  }

  // Reads a short piece of price text such as "£161.99", "US $25.00",
  // "EUR 12,50", "£10.00 to £25.00" or "£12.50+".
  // Returns { price, currency, from } or null.
  function parsePrice(text) {
    if (text == null) return null;
    const t = decodeEntities(String(text)).replace(/[  ]/g, " ").trim();
    if (!t) return null;
    const numbers = t.match(NUMBER_RE);
    if (!numbers) return null;
    const values = numbers.map(toNumber).filter((n) => n != null);
    if (!values.length) return null;

    // "£10.00 to £25.00", "£10.00 - £25.00": keep the low end, flag as "from".
    const isRange = values.length >= 2 && /\d\s*(?:to|bis|–|—|-)\s*(?:[^\d\s]{0,4}\s?)?\d/i.test(t);
    const price = isRange ? Math.min(values[0], values[1]) : values[0];
    if (!(price > 0)) return null;
    const from = isRange || /\d\s?\+(?!\d)/.test(t) || /\b(from|ab|dès|desde|vanaf)\b/i.test(t);
    return { price, currency: currencyFrom(t), from };
  }

  // Money for display. Falls back to a plain number when the currency is unknown.
  function formatMoney(price, currency) {
    if (price == null || !Number.isFinite(price)) return "";
    if (currency) {
      try {
        return new Intl.NumberFormat(undefined, { style: "currency", currency }).format(price);
      } catch {
        // unknown code: fall through
      }
    }
    return price.toFixed(2);
  }

  // ---------------------------------------------------------------- JSON-LD
  // JSON-LD is the structured product data many shops embed for search engines.

  function jsonLdBlocks(html) {
    const blocks = [];
    const re = /<script\b[^>]*type\s*=\s*["']?application\/ld\+json["']?[^>]*>([\s\S]*?)<\/script>/gi;
    let m;
    while ((m = re.exec(html))) {
      const text = m[1].replace(/^\s*(?:<!--|\/\/<!\[CDATA\[|<!\[CDATA\[)/, "").replace(/(?:-->|\/\/\]\]>|\]\]>)\s*$/, "").trim();
      if (!text) continue;
      try {
        blocks.push(JSON.parse(text));
      } catch {
        // Some sites ship broken JSON-LD. Skip it.
      }
    }
    return blocks;
  }

  function hasType(node, names) {
    const t = node && node["@type"];
    const list = Array.isArray(t) ? t : [t];
    return list.some((x) => typeof x === "string" && names.includes(x.replace(/^https?:\/\/schema\.org\//, "")));
  }

  // Walks any JSON-LD shape (arrays, @graph, nested objects) and collects nodes of the given types.
  function findNodes(data, names, out = [], depth = 0) {
    if (!data || typeof data !== "object" || depth > 8) return out;
    if (Array.isArray(data)) {
      for (const item of data) findNodes(item, names, out, depth + 1);
      return out;
    }
    if (hasType(data, names)) out.push(data);
    for (const key of Object.keys(data)) {
      const value = data[key];
      if (value && typeof value === "object") findNodes(value, names, out, depth + 1);
    }
    return out;
  }

  function num(value) {
    if (typeof value === "number") return Number.isFinite(value) ? value : null;
    if (typeof value === "string") {
      // A plain number here uses a dot for decimals, however many there are
      // ("12.990" is 12.99, not twelve thousand).
      const plain = value.trim();
      if (/^\d+(?:\.\d+)?$/.test(plain)) return Number(plain);
      const parsed = parsePrice(value);
      return parsed ? parsed.price : null;
    }
    return null;
  }

  function readOffer(offer) {
    if (!offer || typeof offer !== "object") return [];
    if (Array.isArray(offer)) return offer.flatMap(readOffer);
    const spec = Array.isArray(offer.priceSpecification) ? offer.priceSpecification[0] : offer.priceSpecification;
    const currency = offer.priceCurrency || (spec && spec.priceCurrency) || null;

    if (hasType(offer, ["AggregateOffer"])) {
      const low = num(offer.lowPrice);
      if (low != null && low > 0) {
        const high = num(offer.highPrice);
        return [{ price: low, currency, from: high != null && high > low }];
      }
      return readOffer(offer.offers);
    }
    const price = num(offer.price) ?? (spec ? num(spec.price) : null);
    return price != null && price > 0 ? [{ price, currency, from: false }] : [];
  }

  function fromJsonLd(html) {
    const blocks = jsonLdBlocks(html);
    if (!blocks.length) return null;
    const products = findNodes(blocks, ["Product", "ProductGroup", "IndividualProduct", "Book"]);
    let offers = products.flatMap((p) => readOffer(p.offers));
    if (!offers.length) offers = findNodes(blocks, ["Offer", "AggregateOffer"]).flatMap(readOffer);
    if (!offers.length) return null;

    // Several offers usually means several variations: report the cheapest as a "from" price.
    const cheapest = offers.reduce((a, b) => (b.price < a.price ? b : a));
    const differ = offers.some((o) => Math.abs(o.price - cheapest.price) > 0.005);
    return {
      price: cheapest.price,
      currency: typeof cheapest.currency === "string" ? cheapest.currency.toUpperCase() : null,
      from: cheapest.from || differ,
      source: "json-ld",
    };
  }

  // -------------------------------------------------------------- meta tags

  function attrs(tag) {
    const out = {};
    const re = /([a-zA-Z_:][\w:.-]*)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/g;
    let m;
    while ((m = re.exec(tag))) out[m[1].toLowerCase()] = decodeEntities(m[2] ?? m[3] ?? m[4] ?? "");
    return out;
  }

  function fromMeta(html) {
    const found = {};
    const re = /<meta\b[^>]*>/gi;
    let m;
    while ((m = re.exec(html))) {
      const a = attrs(m[0]);
      const name = (a.property || a.name || a.itemprop || "").toLowerCase();
      if (name && a.content != null && !(name in found)) found[name] = a.content;
    }
    // Microdata: <span itemprop="price" content="12.99"> on any tag.
    const micro = /<[a-z0-9]+\b[^>]*\bitemprop\s*=\s*["']?(price|priceCurrency)["']?[^>]*>/gi;
    while ((m = micro.exec(html))) {
      const a = attrs(m[0]);
      const name = m[1].toLowerCase();
      if (a.content != null && !(name in found)) found[name] = a.content;
    }
    const amount = found["product:price:amount"] ?? found["og:price:amount"] ?? found["product:sale_price:amount"] ?? found["price"];
    // A plain number uses a dot for decimals ("12.990" is 12.99).
    const plain = typeof amount === "string" && /^\d+(?:\.\d+)?$/.test(amount.trim()) ? Number(amount.trim()) : null;
    const parsed = plain != null ? { price: plain, currency: null } : parsePrice(amount);
    if (!parsed) return null;
    const currency = found["product:price:currency"] ?? found["og:price:currency"] ?? found["pricecurrency"] ?? parsed.currency;
    return { price: parsed.price, currency: currency ? String(currency).toUpperCase() : null, from: false, source: "meta" };
  }

  // ------------------------------------------------------------ store rules

  // Amazon. The price you pay sits in a block with the class "priceToPay".
  // Its hidden text is often empty, so the visible symbol, whole and fraction
  // parts are stitched together. A JSON blob in the page is the backup.
  // Anything outside these (sponsored rows, "1 offer from", struck-through
  // list prices) is ignored, and an out-of-stock page returns null.
  const AMAZON_CURRENCY = {
    "com": "USD", "co.uk": "GBP", "ca": "CAD", "com.au": "AUD", "com.mx": "MXN", "com.br": "BRL",
    "de": "EUR", "fr": "EUR", "it": "EUR", "es": "EUR", "nl": "EUR", "ie": "EUR", "com.be": "EUR",
    "se": "SEK", "pl": "PLN", "in": "INR", "co.jp": "JPY", "sg": "SGD", "ae": "AED", "sa": "SAR",
    "com.tr": "TRY", "eg": "EGP",
  };

  // A bare "$" means different dollars on amazon.ca, .com.au and so on, so
  // the site's home currency settles it. A spelled-out code ("GBP 10.00") wins.
  function amazonCurrency(symbolText, url) {
    const text = decodeEntities(symbolText || "").trim();
    const u = parseUrl(url);
    const tld = u ? (u.hostname.toLowerCase().match(/amazon\.([a-z.]+)$/) || [])[1] : null;
    const home = tld ? AMAZON_CURRENCY[tld] || null : null;
    if (!text || text === "$") return home ?? currencyFrom(text);
    return currencyFrom(text) ?? home;
  }

  function amazon(html, url) {
    const block = html.match(/class="[^"]*\bpriceToPay\b[^"]*"[^>]*>([\s\S]{0,900})/);
    if (block) {
      // Stop at the next price block, so a per-unit or list price that
      // follows is never read as the price to pay.
      const body = block[1].split(/<span[^>]*class="(?:[^"]*\s)?a-price(?:\s[^"]*)?"/)[0];
      const offscreen = body.match(/class="a-offscreen"[^>]*>([^<]*)</);
      const direct = offscreen ? parsePrice(offscreen[1]) : null;
      if (direct && /[.,]\d{2}\s*$/.test(decodeEntities(offscreen[1]).trim())) {
        return { price: direct.price, currency: amazonCurrency(offscreen[1].replace(/[\d.,\s]/g, ""), url), from: false, source: "amazon-pricetopay" };
      }
      const symbol = body.match(/class="a-price-symbol"[^>]*>([^<]*)</);
      const whole = body.match(/class="a-price-whole"[^>]*>([^<]*)</);
      const fraction = body.match(/class="a-price-fraction"[^>]*>(\d*)</);
      if (whole) {
        const digits = whole[1].replace(/\D/g, "");
        const cents = fraction && fraction[1] ? fraction[1] : "00";
        const price = Number(`${digits}.${cents}`);
        if (digits && Number.isFinite(price) && price > 0) {
          return { price, currency: amazonCurrency(symbol ? symbol[1] : "", url), from: false, source: "amazon-pricetopay" };
        }
      }
    }

    const blob = html.match(/twister-plus-buying-options-price-data[^>]*>\s*(\{[\s\S]*?\})\s*<\/div>/);
    if (blob) {
      try {
        const data = JSON.parse(decodeEntities(blob[1]));
        const options = Object.values(data).flat().filter((o) => o && typeof o.priceAmount === "number");
        const pick = options.find((o) => o.buyingOptionType === "NEW") ?? options[0];
        if (pick && pick.priceAmount > 0) {
          return {
            price: pick.priceAmount,
            currency: amazonCurrency(pick.currencySymbol ?? "", url),
            from: false,
            source: "amazon-json",
          };
        }
      } catch {
        // not JSON after all
      }
    }

    const legacy = html.match(/id="priceblock_(?:ourprice|dealprice|saleprice)"[^>]*>([^<]+)</);
    const parsed = legacy ? parsePrice(legacy[1]) : null;
    return parsed ? { price: parsed.price, currency: amazonCurrency(legacy[1].replace(/[\d.,\s]/g, ""), url), from: false, source: "amazon-legacy" } : null;
  }

  // eBay. The main price is in ".x-price-primary". The "was" price uses a
  // STRIKETHROUGH class and the converted estimate lives in ".x-price-approx",
  // so neither is matched here. JSON-LD is the backup.
  function ebay(html) {
    // eBay's own HTML leaves the quotes off attributes (class=x-price-primary),
    // while a live page handed over by the content script has them. Both match.
    const block = html.match(/class=(?:"[^"]*\bx-price-primary\b[^"]*"|x-price-primary\b)[^>]*>([\s\S]{0,700})/);
    if (block) {
      const spans = block[1].matchAll(/<span\b[^>]*class=(?:"(ux-textspans[^"]*)"|(ux-textspans[^\s>]*))[^>]*>([^<]*)<\/span>/g);
      for (const [, quoted, bare, text] of spans) {
        const cls = quoted || bare;
        if (/STRIKETHROUGH|SECONDARY/i.test(cls)) continue;
        const parsed = parsePrice(text);
        if (parsed) return { ...parsed, source: "ebay-primary" };
      }
    }
    const ld = fromJsonLd(html);
    return ld ? { ...ld, source: "ebay-json-ld" } : null;
  }

  // Etsy. The buy box price region holds the live price, next to a
  // struck-through original price during a sale and some screen-reader-only
  // labels. Those are removed before reading. JSON-LD is the backup.
  function etsy(html) {
    const start = html.search(/data-buy-box-region="price"/);
    if (start !== -1) {
      const region = html
        .slice(start, start + 2500)
        .replace(/<(\w+)\b[^>]*class="[^"]*\bwt-text-strikethrough\b[^"]*"[^>]*>[\s\S]*?<\/\1>/g, " ")
        .replace(/<(\w+)\b[^>]*class="[^"]*\bwt-screen-reader-only\b[^"]*"[^>]*>[\s\S]*?<\/\1>/g, " ");
      const text = stripTags(region.slice(region.indexOf(">") + 1));
      const hit = text.match(/(?:[A-Z]{2,3}\s?)?[£$€¥₹]\s?\d[\d.,]*\+?|\d[\d.,]*\s?(?:€|zł|kr)\+?/);
      const parsed = hit ? parsePrice(hit[0]) : null;
      if (parsed) return { ...parsed, source: "etsy-buybox" };
    }
    const ld = fromJsonLd(html);
    return ld ? { ...ld, source: "etsy-json-ld" } : null;
  }

  const STORE_RULES = { amazon, ebay, etsy };

  // ------------------------------------------------------------------ entry

  function titleFrom(html) {
    const m = String(html).match(/<title\b[^>]*>([\s\S]*?)<\/title>/i);
    return m ? decodeEntities(m[1]).replace(/\s+/g, " ").trim().slice(0, 200) : "";
  }

  // Looks like a bot wall or captcha page rather than a product page.
  function looksBlocked(html) {
    const head = String(html).slice(0, 6000);
    return /captcha|robot check|are you a human|pardon our interruption|access denied|enable js and disable any ad blocker|automated access/i.test(head)
      && String(html).length < 60000;
  }

  function round2(n) {
    return Math.round(n * 100) / 100;
  }

  // The one function everything else calls.
  function fromHtml(html, url) {
    if (!html) return null;
    const text = String(html);
    const store = storeFor(url);
    let reading = null;

    if (store) {
      // Known store: its own rule or nothing. No guessing, because a guess on
      // these pages tends to be somebody else's price.
      reading = STORE_RULES[store](text, url);
    } else {
      reading = fromJsonLd(text) ?? fromMeta(text) ?? guess(text);
    }
    if (!reading || !(reading.price > 0)) return null;
    return {
      price: round2(reading.price),
      currency: reading.currency || null,
      from: Boolean(reading.from),
      source: reading.source,
    };
  }

  // Last resort for unknown sites: the first amount with a currency symbol in
  // the page title, then in the first stretch of visible text. Often wrong, so
  // it is never used on the known stores.
  function guess(html) {
    const symbolPrice = /(?:[£$€]\s?\d[\d.,]*\d|[£$€]\s?\d|\d[\d.,]*\s?€)/;
    const inTitle = titleFrom(html).match(symbolPrice);
    const bodyStart = html.search(/<body\b/i);
    const inBody = stripTags(html.slice(bodyStart === -1 ? 0 : bodyStart, (bodyStart === -1 ? 0 : bodyStart) + 60000)).match(symbolPrice);
    const parsed = parsePrice((inTitle ?? inBody ?? [null])[0]);
    return parsed ? { ...parsed, from: false, source: "guess" } : null;
  }

  const api = {
    SCOPES,
    storeFor,
    sitePattern,
    productKey,
    isStoreProduct,
    parsePrice,
    currencyFrom,
    formatMoney,
    fromHtml,
    fromJsonLd,
    fromMeta,
    titleFrom,
    looksBlocked,
  };

  root.PriceExtract = api;
  if (typeof module !== "undefined" && module.exports) module.exports = api;
})(typeof globalThis !== "undefined" ? globalThis : this);
