import { test } from "node:test";
import assert from "node:assert/strict";
import { netPositions, thin, type Position } from "./positions.js";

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
