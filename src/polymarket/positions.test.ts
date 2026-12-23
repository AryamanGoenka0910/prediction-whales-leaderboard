import { test } from "node:test";
import assert from "node:assert/strict";
import { finishedPositions, netPositions, thin, type Position } from "./positions.js";

const pos = (conditionId: string, outcome: string, size: number, curPrice = 0.5): Position => ({
  proxyWallet: "0x1", asset: `${conditionId}-${outcome}`, conditionId, size, avgPrice: 0.4, curPrice,
  initialValue: 0, currentValue: 0, cashPnl: 0, percentPnl: 0, realizedPnl: 0, outcome,
  title: null, slug: null, eventSlug: null, endDate: null, icon: null, redeemable: false,
});

test("netPositions keeps only the net side of a two-sided book", () => {
  const out = netPositions([pos("a", "Yes", 100, 0.3), pos("a", "No", 60, 0.7), pos("b", "No", 50), pos("c", "Yes", 40), pos("c", "No", 40)]);
  assert.deepEqual(out.map((p) => [p.conditionId, p.outcome, p.size]), [["a", "Yes", 40], ["b", "No", 50]]);
  assert.ok(Math.abs(out[0].currentValue - 12) < 1e-9); // 40 net shares at $0.30
});

test("thin keeps evenly spaced points including both ends", () => {
  const pts = Array.from({ length: 101 }, (_, i) => i);
  const out = thin(pts, 5);
  assert.deepEqual(out, [0, 25, 50, 75, 100]);
  assert.equal(thin(pts, 200), pts); // short series untouched
  assert.deepEqual(thin([], 5), []);
});

test("finishedPositions counts settled losers nobody collected, newest 50 of both lists", () => {
  const win = { condition_id: "w", realized_pnl: 10, total_pnl: 10, last_event_at: 100 };
  const loss = { condition_id: "l", realized_pnl: 0, total_pnl: -30, last_event_at: 200 };
  assert.deepEqual(finishedPositions("0x1", [win], [loss]).map((p) => [p.conditionId, p.realizedPnl]), [["l", -30], ["w", 10]]);
  const old = Array.from({ length: 50 }, (_, i) => ({ ...win, last_event_at: i }));
  const got = finishedPositions("0x1", old, [loss]);
  assert.deepEqual([got.length, got[0].conditionId], [50, "l"]);
});
