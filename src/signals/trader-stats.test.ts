import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync } from "fs";

const dir = "/tmp/pw-test-stats-" + process.pid;
mkdirSync(dir, { recursive: true });
process.env.DATA_DIR = dir; // before db.ts loads (trader-stats saves to it), so the real tracker.db is never touched
const { closedStats, queuedStats, recordStats, tradeStats, wantStats } = await import("./trader-stats.js");
const { loadTraderStats } = await import("../db.js");

test("the most recently requested board jumps the stats queue; fresh traders are skipped", () => {
  recordStats("0xfresh", []);
  wantStats(["0xA", "0xB"]);
  wantStats(["0xC", "0xb", "0xFresh"]);
  assert.deepEqual(queuedStats(), ["0xc", "0xb", "0xa"]);
});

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

test("recorded stats are saved, so a restart keeps them", () => {
  recordStats("0xSaved", []);
  assert.ok(loadTraderStats().some((r) => r.wallet === "0xsaved"));
});

test("any trader's finished bets give a score, in the category they fit best, saved with their stats", () => {
  const bets = Array.from({ length: 12 }, (_, i) => ({ ...pos(i % 3 ? 100 : -50), slug: "bitcoin-up" }));
  recordStats("0xScored", bets);
  const saved = JSON.parse(loadTraderStats().find((r) => r.wallet === "0xscored")!.stats);
  assert.equal(saved.score.market, "crypto");
  assert.ok(saved.score.score > 0.5 && saved.score.score < 1);
  assert.equal(tradeStats("0xscored")!.score!.score, saved.score.score);
  recordStats("0xEmpty", []);
  assert.equal(tradeStats("0xempty")!.score, null);
  assert.equal(tradeStats("0xnever"), null);
});
