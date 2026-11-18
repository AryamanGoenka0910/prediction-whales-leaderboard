import { test } from "node:test";
import assert from "node:assert/strict";

process.env.DATA_DIR = "/tmp/pw-test-main-" + process.pid; // main.ts imports db.ts, which opens its file on import
const { matchesMarket, calculateTraderScore, MARKET_CONFIGS } = await import("./main.js");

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
