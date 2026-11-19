import { test } from "node:test";
import assert from "node:assert/strict";

process.env.DATA_DIR = "/tmp/pw-test-moves-" + process.pid; // keep the test off the real database
const { saveMoves, getMoves, getFlows, getFlowByCategory } = await import("./db.js");

const now = Math.floor(Date.now() / 1000);
const move = (over: object) => ({
  tx: "0x1", wallet: "w1", conditionId: "c1", outcome: "Yes", side: "BUY" as const,
  size: 100, price: 0.5, usd: 50, ts: now - 60, title: "T", eventSlug: "e", icon: null,
  username: "u", market: "crypto", ...over,
});

test("moves are deduplicated, filtered and netted per market side", () => {
  const batch = [
    move({}),
    move({}),                                              // same fill seen again on the next refresh
    move({ tx: "0x2", wallet: "w2", usd: 30, size: 60 }),
    move({ tx: "0x3", side: "SELL", usd: 20, size: 40 }),
    move({ tx: "0x4", ts: now - 40 * 86400 }),             // older than retention: pruned
  ];
  saveMoves(batch);
  saveMoves(batch);

  assert.equal(getMoves(0, 0, 100).length, 3);
  assert.deepEqual(getMoves(0, 25, 100).map((m) => m.usd).sort(), [30, 50]);

  const [flow] = getFlows(0);
  assert.deepEqual([flow.buyUsd, flow.sellUsd, flow.trades, flow.traders], [80, 20, 3, 2]);
  assert.equal(getFlowByCategory(0)[0].market, "crypto");
});

test("flows stop at the until bound, for the delayed Free view", () => {
  const t = Math.floor(Date.now() / 1000);
  saveMoves([move({ tx: "0xold", ts: t - 5 * 3600, usd: 10 }), move({ tx: "0xnew", ts: t - 60, usd: 7 })]);
  const delayed = getFlows(t - 24 * 3600, t - 4 * 3600).find((f) => f.conditionId === "c1");
  assert.equal(delayed?.buyUsd, 10); // the one-minute-old buy is left out
});
