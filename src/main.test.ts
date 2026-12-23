import { test } from "node:test";
import assert from "node:assert/strict";

process.env.DATA_DIR = "/tmp/pw-test-main-" + process.pid; // main.ts imports db.ts, which opens its file on import
const { matchesMarket, calculateTraderScore, buildSignals, MARKET_CONFIGS } = await import("./main.js");

test("market keywords match whole slug words only", () => {
  const crypto = MARKET_CONFIGS.crypto.slugPatterns;
  assert.ok(matchesMarket("what-price-will-ethereum-hit-in-november-2026", crypto));
  assert.ok(matchesMarket("eth-above-4000", crypto));
  assert.ok(!matchesMarket("will-the-netherlands-win-the-world-cup", crypto));
  assert.ok(!matchesMarket("console-sales-2026", crypto));
  assert.ok(matchesMarket("2026-midterm-elections", MARKET_CONFIGS.elections.slugPatterns)); // plural
  assert.ok(!matchesMarket("what-will-anthropics-ipo-valuation-be", MARKET_CONFIGS.mentions.slugPatterns));
  assert.ok(matchesMarket("what-will-trump-say-during-the-debate", MARKET_CONFIGS.mentions.slugPatterns));
  assert.ok(!matchesMarket(null, crypto));
});

test("trader score weighs recent wins, win size and domain focus", () => {
  const pos = (realizedPnl: number, slug: string, day: number) => ({
    proxyWallet: "w", conditionId: "c", realizedPnl, size: 1, outcome: "Yes", title: null, slug,
    endDate: new Date(Date.UTC(2026, 0, day)).toISOString(),
  });
  const s = calculateTraderScore(
    [pos(300, "bitcoin-up", 3), pos(-100, "netherlands-win", 2), pos(100, "eth-up", 1)],
    MARKET_CONFIGS.crypto.slugPatterns,
  );
  assert.equal(s.accuracy, 2 / 3);
  assert.equal(s.pnlQuality, 200 / 300);                     // avg win 200, avg loss 100
  assert.equal(s.domainExpertise, 2 / 3);                    // netherlands is not crypto
  const w = [1, 0.95, 0.9025];                               // newest first
  assert.ok(Math.abs(s.recencyAccuracy - (w[0] + w[2]) / (w[0] + w[1] + w[2])) < 1e-12);
  assert.equal(calculateTraderScore([], []).composite, 0);
});

test("trader score: too few decided bets scores 0, and break-even bets count neither way", () => {
  const bets = (...pnls: number[]) => pnls.map((realizedPnl, i) => ({
    proxyWallet: "w", conditionId: "c" + i, realizedPnl, size: 1, outcome: "Yes", title: null, slug: "btc-up", endDate: null,
  }));
  assert.equal(calculateTraderScore(bets(1), ["btc"]).composite, 0);
  assert.equal(calculateTraderScore(bets(...Array(9).fill(5), ...Array(41).fill(0)), ["btc"]).composite, 0);
  const s = calculateTraderScore(bets(...Array(14).fill(5), ...Array(36).fill(0)), ["btc"]);
  assert.equal(s.accuracy, 1);
  assert.ok(s.composite >= 0.99);
});

test("buildSignals: 3 traders on one side, through game night, not after", () => {
  const pos = (over = {}) => ({
    proxyWallet: "w", asset: "", conditionId: "game", size: 1000, avgPrice: 0.5, curPrice: 0.5, initialValue: 500, currentValue: 500,
    cashPnl: 0, percentPnl: 0, realizedPnl: 0, outcome: "Knicks", title: "Jazz vs. Knicks", slug: null,
    eventSlug: "nba-uta-nyk-2026-12-23", endDate: "2026-12-23", icon: null, redeemable: false, ...over,
  });
  const holder = (wallet: string, over = {}) => ({ rank: 1, wallet, username: null, accuracy: 60, compositeScore: 0.6, pnl: 1, positions: [pos(over)] });
  const three = [holder("a"), holder("b"), holder("c")];
  const lateGame = Date.parse("2026-12-24T03:30:00Z"); // 10:30pm in New York
  const [s, ...rest] = buildSignals(three, "sports", lateGame);
  assert.deepEqual([rest.length, s.outcome, s.traders.length, s.convictionScore], [0, "Knicks", 3, 1.8]);
  assert.ok(!("positions" in s.traders[0]));
  const count = (h: typeof three, now = lateGame) => buildSignals(h, "sports", now).length;
  assert.equal(count(three, Date.parse("2026-12-25T00:00:00Z")), 0);             // long over
  assert.equal(count(three.slice(1)), 0);                                        // two is not a signal
  assert.equal(count([...three.slice(1), holder("d", { outcome: "Jazz" })]), 0); // nor is a split
  assert.equal(count(["a", "b", "c"].map((w) => holder(w, { curPrice: 0.95 }))), 0);
  assert.equal(count(["a", "b", "c"].map((w) => holder(w, { size: 100 }))), 0);  // $150 in all
});
