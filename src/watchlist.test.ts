import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync } from "fs";
import Database from "better-sqlite3";

// Start from the old schema (watchlist keyed on condition_id alone) to check the rebuild keeps rows
const dir = "/tmp/pw-test-watch-" + process.pid;
mkdirSync(dir, { recursive: true });
const old = new Database(`${dir}/tracker.db`);
old.exec(`CREATE TABLE watchlist (condition_id TEXT PRIMARY KEY, wallet TEXT NOT NULL, username TEXT, title TEXT,
  outcome TEXT NOT NULL, entry_price REAL NOT NULL, size_at_flag REAL NOT NULL, flagged_at TEXT NOT NULL, market_file TEXT NOT NULL);
  INSERT INTO watchlist VALUES ('c1', 'w1', 'u', 't', 'Yes', 0.4, 100, '2026-01-01', 'crypto');`);
old.close();

process.env.DATA_DIR = dir;
const { getWatchlist, addToWatchlist, removeFromWatchlist, positionState } = await import("./db.js");

const entry = (wallet: string) => ({
  conditionId: "c1", wallet, username: null, title: null, outcome: "Yes",
  entryPrice: 0.4, sizeAtFlag: 100, flaggedAt: "2026-01-02", marketFile: "crypto",
});

test("old watchlist rows survive and several traders can be watched on one market", () => {
  assert.deepEqual(getWatchlist().map((e) => e.wallet), ["w1"]);
  assert.equal(addToWatchlist(entry("w1")), false); // already watched
  assert.equal(addToWatchlist(entry("w2")), true);  // second trader, same market
  assert.equal(removeFromWatchlist("c1", "w1", "Yes"), true);
  assert.deepEqual(getWatchlist().map((e) => e.wallet), ["w2"]);
});

test("position state: partial only past a 20% trim", () => {
  assert.equal(positionState(100, 0), "closed");
  assert.equal(positionState(100, 85), "open");
  assert.equal(positionState(100, 79), "partial");
  assert.equal(positionState(0, 50), "open");
});
