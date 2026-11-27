import { test } from "node:test";
import assert from "node:assert/strict";
import { enrichSignals } from "./signals.js";

const trader = (wallet: string) => ({ rank: 1, username: null, wallet, pnl: 0, accuracy: 0, compositeScore: 0.6, avgPrice: 0.4, size: 100 });
const signal = {
  market: "crypto" as const, conditionId: "c1", title: "T", outcome: "Yes", curPrice: 0.5, eventSlug: null, icon: null,
  endDate: null, tradeUrl: null, convictionScore: 1.8, traders: [trader("w1"), trader("w2")],
};
const move = (over: object) => ({
  tx: "0x", wallet: "w1", conditionId: "c1", outcome: "Yes", side: "BUY" as const, size: 1, price: 0.5, usd: 100,
  ts: 0, title: null, eventSlug: null, icon: null, username: null, market: "crypto", ...over,
});

test("badges sum only this signal's own whales, on this side", () => {
  const [s] = enrichSignals([signal], {
    tracked: [{ conditionId: "c1", outcome: "Yes", title: "T", market: "crypto", firstPrice: 0.3, firstAt: "2026-11-01",
                firstScore: 1.5, lastPrice: 0.5, lastAt: "2026-11-18", finalPrice: null, resolvedAt: null }],
    prices: new Map([["c1::Yes", [0.3, 0.4, 0.5]]]),
    countsBefore: new Map([["c1::Yes", 2]]),
    moves: [
      move({}),                                  // w1 buys 100
      move({ wallet: "w2", side: "SELL", usd: 40 }), // w2 sells 40
      move({ wallet: "w2", usd: 10 }),           // w2 buys 10
      move({ wallet: "w9", usd: 999 }),          // not one of this signal's traders
      move({ outcome: "No", usd: 555 }),         // w1, but the other side
    ],
  });
  assert.equal(s.whaleBuyUsd24h, 110);
  assert.equal(s.whaleSellUsd24h, 40);
  assert.equal(s.tradersDayAgo, 2);
  assert.equal(s.firstPrice, 0.3);
  assert.deepEqual(s.priceHistory, [0.3, 0.4, 0.5]);

  const [bare] = enrichSignals([signal], { tracked: [], prices: new Map(), countsBefore: new Map(), moves: [] });
  assert.deepEqual([bare.whaleBuyUsd24h, bare.tradersDayAgo, bare.firstFlaggedAt], [0, null, null]);
});
