import { test } from "node:test";
import assert from "node:assert/strict";

process.env.DATA_DIR = "/tmp/pw-test-" + process.pid; // db.ts opens its file on import; keep the test off the real one
const { summarize, signalReturn } = await import("./track-record.js");

const row = (over: object) => ({
  conditionId: "c", outcome: "Yes", title: "t", market: "crypto",
  firstPrice: 0.25, firstAt: "2026-01-01", firstScore: 3.5,
  lastPrice: 0.5, lastAt: "2026-01-02", finalPrice: null, resolvedAt: null, ...over,
});

test("returns use the final price once resolved, the last seen price before", () => {
  assert.equal(signalReturn(row({})), 1);                 // 25¢ → 50¢, still open
  assert.equal(signalReturn(row({ finalPrice: 1 })), 3);  // 25¢ → $1
  assert.equal(signalReturn(row({ finalPrice: 0 })), -1); // lost everything
});

test("summarize counts hit rate on resolved signals only", () => {
  const s = summarize([
    row({ finalPrice: 1 }),
    row({ finalPrice: 0, market: "sports", firstScore: 4.2 }),
    row({ firstAt: "2025-12-01" }),
  ]);
  assert.equal(s.since, "2025-12-01");
  assert.equal(s.overall.signals, 3);
  assert.equal(s.overall.resolved, 2);
  assert.equal(s.overall.hitRate, 0.5);
  assert.equal(s.overall.avgReturn, 1); // (3 − 1 + 1) / 3
  assert.deepEqual(s.byMarket.map((m) => [m.name, m.signals]), [["crypto", 2], ["sports", 1]]);
  assert.deepEqual(s.byBand.map((b) => [b.name, b.signals]), [["4+", 1], ["3–4", 2]]);
  assert.equal(summarize([]).overall.hitRate, null);
});
