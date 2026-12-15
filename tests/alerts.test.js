// Offline tests for the alert rules in alerts.js:
//   node tests/alerts.test.js

const assert = require("node:assert/strict");
const A = require("../alerts.js");

const HOUR = 60 * 60 * 1000;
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

const gbp = (price, from = false) => ({ price, currency: "GBP", from });
const watchAt = (lastPrice, targetPrice = null) => {
  const w = { lastPrice, currency: lastPrice == null ? null : "GBP", priceFrom: false, targetPrice: null };
  A.setTarget(w, targetPrice, 0);
  return w;
};
// Feeds prices one hour apart and returns the kinds of alert sent ("-" for none).
function run(watch, prices, { startAt = HOUR, step = HOUR, via = "fetch" } = {}) {
  return prices.map((p, i) => {
    const { alert } = A.applyReading(watch, typeof p === "number" ? gbp(p) : p, { now: startAt + i * step, via });
    return alert ? alert.kind : "-";
  }).join(" ");
}

test("no target: alerts on every drop, never on a rise or no change", () => {
  assert.equal(run(watchAt(50), [50, 49.99, 55, 54, 54]), "- drop - drop -");
});
test("no target: a first price is never a drop", () => {
  assert.equal(run(watchAt(null), [40]), "-");
});
test("no target: half-penny noise is not a drop", () => {
  assert.equal(run(watchAt(50), [49.996]), "-");
});

test("target: drops that stay above the target are silent", () => {
  assert.equal(run(watchAt(80, 50), [70, 60, 50.01]), "- - -");
});
test("target: alerts when the price crosses it, and on each new low after", () => {
  const w = watchAt(80, 50);
  assert.equal(run(w, [60, 50, 50, 48, 49, 47.5]), "- target - target - target");
  assert.equal(w.lastAlertedPrice, 47.5);
});
test("target: the alert carries the old price, the new price and the target", () => {
  const w = watchAt(80, 50);
  const { alert } = A.applyReading(w, gbp(45), { now: HOUR, via: "fetch" });
  assert.deepEqual(alert, { kind: "target", was: 80, now: 45, target: 50, currency: "GBP" });
});
test("target: flickering either side of it does not alert each time", () => {
  assert.equal(run(watchAt(60, 50), [49.99, 50.5, 49.99, 50.5, 49.99]), "target - - - -");
});
test("target: back under it a day or more after climbing above alerts again", () => {
  const w = watchAt(60, 50);
  assert.equal(run(w, [49.99, 80]), "target -");
  assert.equal(run(w, [49.99], { startAt: 30 * HOUR }), "target");
});
test("target: staying under for days does not re-alert without going above first", () => {
  const w = watchAt(60, 50);
  assert.equal(run(w, [45, 45, 45, 45], { step: 30 * HOUR }), "target - - -");
});
test("target: a watch added with no price alerts when its first price is under target", () => {
  assert.equal(run(watchAt(null, 50), [45]), "target");
});
test("target: already under when set means quiet now, alert on a further drop", () => {
  const w = watchAt(45);
  assert.deepEqual(A.setTarget(w, 50, 0), { alreadyUnder: true });
  assert.equal(run(w, [45, 45, 44]), "- - target");
});
test("target: changing it starts afresh", () => {
  const w = watchAt(60, 50);
  assert.equal(run(w, [48]), "target");
  assert.deepEqual(A.setTarget(w, 40, 5 * HOUR), { alreadyUnder: false });
  assert.equal(run(w, [45, 39]), "- target");
});
test("target: clearing it goes back to any-drop alerts", () => {
  const w = watchAt(60, 50);
  A.setTarget(w, null, 0);
  assert.equal(run(w, [59]), "drop");
});
test("target: what was typed is read sensibly", () => {
  assert.equal(A.parseTarget("12,50"), 12.5, "a comma before one or two digits is a decimal");
  assert.equal(A.parseTarget("1,250"), 1250);
  assert.equal(A.parseTarget("£1,250.00"), 1250);
  assert.equal(A.parseTarget("0.004"), undefined, "a fraction of a penny is not a target");
  assert.equal(A.parseTarget(""), null);
});
test("target: a remembered 'under your target' drop goes when the target moves out of reach", () => {
  const w = watchAt(60, 50);
  run(w, [45]);
  assert.equal(w.drop.kind, "target");
  A.setTarget(w, 48, 2 * HOUR); // 45 is still under 48
  assert.equal(w.drop.kind, "target");
  A.setTarget(w, 30, 2 * HOUR);
  assert.equal(w.drop, null);
});
test("seen: only the drops that were shown are marked", () => {
  const a = { id: "a", drop: { kind: "drop", was: 10, at: 5, seen: false } };
  const b = { id: "b", drop: { kind: "drop", was: 10, at: 6, seen: false } };
  A.markSeen([a, b], [{ id: "a", at: 5 }, { id: "b", at: 1 }]); // b's drop is newer than the one shown
  assert.deepEqual([a.drop.seen, b.drop.seen], [true, false]);
  A.markSeen([a, b]);
  assert.equal(b.drop.seen, true);
});
test("target: exactly on the target counts", () => {
  assert.equal(run(watchAt(60, 50), [50]), "target");
});

test("currency: a background reading in another currency is ignored", () => {
  const w = watchAt(50);
  const out = A.applyReading(w, { price: 20, currency: "USD", from: false }, { now: HOUR, via: "fetch" });
  assert.deepEqual(out, { alert: null, skipped: "currency" });
  assert.equal(w.lastPrice, 50);
  assert.equal(w.currency, "GBP");
});
test("currency: the open tab wins, but switching currency never alerts", () => {
  const w = watchAt(60, 50);
  const out = A.applyReading(w, { price: 20, currency: "USD", from: false }, { now: HOUR, via: "tab" });
  assert.equal(out.alert, null);
  assert.equal(w.currency, "USD");
  assert.equal(w.lastPrice, 20);
  assert.equal(run(w, [{ price: 20, currency: "USD", from: false }, { price: 19, currency: "USD", from: false }], { via: "tab" }), "- target");
});
test("'from' prices: switching between an exact and a from price never alerts", () => {
  const w = watchAt(25);
  assert.equal(run(w, [gbp(10, true), gbp(25, false), gbp(10, true), gbp(9, true)]), "- - - drop");
});

test("target input is cleaned up", () => {
  assert.equal(A.parseTarget("£1,250.50"), 1250.5);
  assert.equal(A.parseTarget(" 49.999 "), 50);
  assert.equal(A.parseTarget(""), null);
  assert.equal(A.parseTarget(null), null);
  assert.equal(A.parseTarget("abc"), undefined);
  assert.equal(A.parseTarget(-5), undefined);
  assert.equal(A.parseTarget(0), undefined);
});

test("drop memory: an alert is remembered on the watch as unseen", () => {
  const w = watchAt(50);
  A.applyReading(w, gbp(40), { now: HOUR, via: "fetch" });
  assert.deepEqual(w.drop, { kind: "drop", was: 50, at: HOUR, seen: false });
});
test("drop memory: kept while the price holds, cleared when it moves without an alert", () => {
  const w = watchAt(50);
  run(w, [40, 40]);
  assert.equal(w.drop.was, 50);
  run(w, [45]);
  assert.equal(w.drop, null);
});
test("drop memory: a further drop replaces it and is unseen again", () => {
  const w = watchAt(50);
  run(w, [40]);
  w.drop.seen = true;
  A.applyReading(w, gbp(35), { now: 5 * HOUR, via: "fetch" });
  assert.deepEqual(w.drop, { kind: "drop", was: 40, at: 5 * HOUR, seen: false });
});
test("drop memory: a target hit is remembered as a target", () => {
  const w = watchAt(80, 50);
  run(w, [60]);
  assert.equal(w.drop ?? null, null, "a drop that stays above the target is not remembered");
  run(w, [45]);
  assert.equal(w.drop.kind, "target");
  assert.equal(w.drop.was, 60);
});
test("drop memory: cleared when the price is no longer like for like", () => {
  const w = watchAt(50);
  run(w, [40]);
  A.applyReading(w, gbp(40, true), { now: 3 * HOUR, via: "tab" });
  assert.equal(w.drop, null);
});
test("unseen drops are counted, and marking them seen says whether anything changed", () => {
  const a = watchAt(50), b = watchAt(50), c = watchAt(50);
  run(a, [40]);
  run(b, [40]);
  assert.equal(A.unseenCount([a, b, c]), 2);
  assert.equal(A.markSeen([a, b, c]), true);
  assert.equal(A.unseenCount([a, b, c]), 0);
  assert.equal(A.markSeen([a, b, c]), false);
  assert.equal(a.drop.was, 50, "seen drops are still remembered");
});

console.log(`${passed} passed${process.exitCode ? ", some FAILED" : ""}`);
