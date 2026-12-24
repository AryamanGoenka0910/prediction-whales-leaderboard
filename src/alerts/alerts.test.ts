import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync } from "fs";

const dir = "/tmp/pw-test-alerts-" + process.pid;
mkdirSync(dir, { recursive: true });
process.env.DATA_DIR = dir; // before db.ts loads, so the real tracker.db is never touched
process.env.TELEGRAM_BOT_TOKEN = "test"; // fetch is stubbed where it would be used
const { deliver, retryUnsent, signalEvents, exitEvents, followEvents, formatMessage, priceHit, wanted } = await import("./alerts.js");
const db = await import("../db.js");

const sig = (conditionId: string, outcome: string, wallets: string[]) => ({
  conditionId, outcome, title: `Will <${conditionId}> happen?`, curPrice: 0.42, market: "crypto", convictionScore: 2,
  traders: wallets.map((wallet) => ({ wallet, username: null })),
});
const move = (over: Partial<import("../db.js").Move>): import("../db.js").Move => ({
  tx: "0xt", wallet: "0xw1", conditionId: "c1", outcome: "Yes", side: "SELL", size: 2000, price: 0.5, usd: 1000, ts: 1,
  title: "T", eventSlug: null, icon: null, username: "whale", market: "crypto", ...over,
});

test("signalEvents: only signals missing from the previous feed; titles are HTML-escaped", () => {
  const events = signalEvents(new Set(["c1::Yes"]), [sig("c1", "Yes", ["0xw1"]), sig("c2", "No", ["0xw2"])]);
  assert.equal(events.length, 1);
  assert.equal(events[0].key, "signal:c2::No");
  assert.ok(events[0].line.includes("&lt;c2&gt;") && !events[0].line.includes("<c2>"));
});

test("wanted: only the user's categories and strength; a signal that grows past the floor is new to them", () => {
  const weak = { ...sig("c1", "Yes", []), convictionScore: 1.9 }, strong = { ...weak, convictionScore: 2 };
  const mine = wanted({ minScore: 2, muted: ["sports"] });
  assert.deepEqual([mine(weak), mine(strong), mine({ ...strong, market: "sports" })], [false, true, false]);
  const before = new Set([weak].filter(mine).map((s) => `${s.conditionId}::${s.outcome}`));
  assert.equal(signalEvents(before, [strong].filter(mine)).length, 1);
});

test("exitEvents: a signal's own whales selling that side, $500 or more", () => {
  const signals = [sig("c1", "Yes", ["0xW1"])];
  const got = exitEvents([
    move({}),                                // counts (wallet case differs from the signal's)
    move({ tx: "0xb", side: "BUY" }),        // a buy is not an exit
    move({ tx: "0xs", usd: 499 }),           // too small
    move({ tx: "0xo", wallet: "0xother" }),  // not one of this signal's whales
    move({ tx: "0xn", outcome: "No" }),      // other side of the market
  ], signals);
  assert.deepEqual(got.map((e) => e.key), ["exit:0xt:0xw1:c1::Yes"]);
});

test("followEvents: trades at or above the user's floor, in dollars", () => {
  const trade = (tx: string, size: number, price: number) => ({
    tx, wallet: "0xw", conditionId: "c", outcome: "Yes", side: "BUY" as const, size, price, ts: 1,
    title: null, eventSlug: null, icon: null, name: "Whale",
  });
  assert.deepEqual(followEvents([trade("a", 2000, 0.5), trade("b", 100, 0.5)], 1000).map((e) => e.key), ["trade:a:0xw:c::Yes:BUY"]);
});

test("formatMessage: at most 10 lines, then a count", () => {
  const msg = formatMessage(Array.from({ length: 13 }, (_, i) => `line ${i}`));
  assert.ok(msg.includes("line 9") && !msg.includes("line 10") && msg.includes("…and 3 more"));
});

test("linking: a code works once, keeps settings on relink; alerts are claimed once", () => {
  const user = "33333333-3333-3333-3333-333333333333";
  const code = db.createLinkCode(user);
  assert.equal(db.redeemLinkCode(code, 111), user);
  assert.equal(db.redeemLinkCode(code, 111), null);
  db.setAlertSettings(user, { newSignals: false, exits: true, minScore: 3, muted: ["sports", "crypto"] });
  assert.equal(db.redeemLinkCode(db.createLinkCode(user), 222), user);
  assert.deepEqual(db.getAlertUsers().find((u) => u.userId === user), { userId: user, chatId: 222, newSignals: false, exits: true, minScore: 3, muted: ["sports", "crypto"] });

  assert.ok(db.addFollow(user, "0xabc", 500));
  assert.deepEqual(db.getFollows().map((f) => f.wallet), ["0xabc"]);
  db.unlinkTelegram({ chatId: 222 });
  assert.deepEqual(db.getFollows(), []);                 // unlinked users get nothing...
  assert.equal(db.getAlertSettings(user).follows.length, 1); // ...but keep their follows

  const unused = db.createLinkCode(user);
  db.unlinkTelegram({ userId: user }); // the plan lapsed
  assert.equal(db.redeemLinkCode(unused, 333), null);

  assert.equal(db.claimAlert(user, "k"), true);
  assert.equal(db.claimAlert(user, "k"), false);
});

test("follows: plan limits, per user, and re-tracking a market keeps its starting price", () => {
  const [a, b] = ["44444444-4444-4444-4444-444444444444", "55555555-5555-5555-5555-555555555555"];
  assert.ok(db.addFollow(a, "0x1", 1000, 1));
  assert.equal(db.addFollow(a, "0x2", 1000, 1), false); // at the limit
  assert.ok(db.addFollow(a, "0x1", 500, 1));            // already followed: an update, not a new one
  assert.ok(db.addMarketFollow(a, "0xc", "Yes", 0.4, 1));
  assert.ok(db.addMarketFollow(a, "0xc", "Yes", 0.9, 1));
  assert.equal(db.addMarketFollow(a, "0xc", "No", 0.6, 1), false);
  assert.deepEqual(db.getMarketFollows(a).map((m) => [m.outcome, m.startPrice]), [["Yes", 0.4]]);
  db.removeMarketFollow(b, "0xc", "Yes");               // someone else's request can't touch it
  assert.equal(db.getMarketFollows(a).length, 1);
  db.removeMarketFollow(a, "0xc", "Yes");
  assert.equal(db.getMarketFollows(a).length, 0);
});

test("price alerts: only on tracked sides, one per side, removed with the side", () => {
  const u = "66666666-6666-6666-6666-666666666666";
  const alert = { userId: u, conditionId: "0xd", outcome: "Yes", target: 0.6, above: true };
  assert.equal(db.setPriceAlert(alert), false); // not tracked
  db.addMarketFollow(u, "0xd", "Yes", 0.4);
  assert.ok(db.setPriceAlert(alert));
  assert.ok(db.setPriceAlert({ ...alert, target: 0.3, above: false }));
  assert.deepEqual(db.getPriceAlerts(u).map((a) => [a.target, a.above]), [[0.3, false]]);
  assert.equal(db.getPriceAlerts().filter((a) => a.userId === u).length, 0); // no Telegram: nothing for the worker
  db.removeMarketFollow(u, "0xd", "Yes");
  assert.equal(db.getPriceAlerts(u).length, 0);
  assert.deepEqual([priceHit({ target: 0.6, above: true }, 0.6), priceHit({ target: 0.6, above: true }, 0.59), priceHit({ target: 0.3, above: false }, 0.2)], [true, false, true]);
});

test("recordVisit: loads within half an hour are one visit", () => {
  const u = "77777777-7777-7777-7777-777777777777";
  assert.equal(db.recordVisit(u, 10_000), null);
  assert.equal(db.recordVisit(u, 10_600), null);
  assert.equal(db.recordVisit(u, 20_000), 10_600);
  assert.equal(db.recordVisit(u, 20_060), 10_600); // a reload keeps the same "since"
});

test("exitEvents: a whale who sold everything is only in the signal from before the refresh", () => {
  const before = [sig("c1", "Yes", ["0xw1", "0xw2"])], now = [sig("c1", "Yes", ["0xw2"])];
  assert.equal(exitEvents([move({})], now).length, 0);
  assert.equal(exitEvents([move({})], [...before, ...now]).length, 1);
  assert.equal(exitEvents([move({ wallet: "0xw2" })], [...before, ...now]).length, 1);
});

test("deliver: an alert Telegram didn't take is sent again, once", async () => {
  const userId = "99999999-9999-9999-9999-999999999999";
  db.redeemLinkCode(db.createLinkCode(userId), 999);
  const user = db.getAlertUsers().find((u) => u.userId === userId)!;
  const realFetch = globalThis.fetch, texts: string[] = [];
  let up = false;
  globalThis.fetch = (async (_url: string, init: RequestInit) => {
    if (!up) return new Response("{}", { status: 502 });
    texts.push(JSON.parse(String(init.body)).text);
    return Response.json({ ok: true, result: {} });
  }) as typeof fetch;
  try {
    await deliver(user, [{ key: "k1", line: "one" }]);
    up = true;
    await retryUnsent();
    await retryUnsent();
    await deliver(user, [{ key: "k1", line: "one" }]);
    assert.deepEqual(texts, ["one"]);
  } finally {
    globalThis.fetch = realFetch;
  }
});
