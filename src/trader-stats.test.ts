import { test } from "node:test";
import assert from "node:assert/strict";
import { closedStats } from "./trader-stats.js";

const pos = (realizedPnl: number) => ({
  proxyWallet: "w", conditionId: "c", realizedPnl, size: 1, outcome: "Yes", title: null, slug: null, endDate: null,
});

test("win rate ignores break-even positions; gains and losses are separate totals", () => {
  const s = closedStats([pos(300), pos(-100), pos(0), pos(50), pos(-25)]);
  assert.equal(s.winRate, 0.5);           // 2 wins, 2 losses; the 0 is ignored
  assert.equal(s.gains, 350);
  assert.equal(s.lost, 125);
  assert.equal(s.closed, 5);
  assert.equal(closedStats([pos(0)]).winRate, null);
  assert.equal(closedStats([]).winRate, null);
});
