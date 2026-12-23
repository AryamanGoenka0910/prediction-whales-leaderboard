import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync } from "fs";

const dir = "/tmp/pw-test-keys-" + process.pid;
mkdirSync(dir, { recursive: true });
process.env.DATA_DIR = dir; // before db.ts loads, so the real tracker.db is never touched
const { deleteUserData, addFollow, getFollows, getMarketFollows, addMarketFollow, getPriceAlerts, setPriceAlert, recordVisit } = await import("./db.js");

test("deleteUserData removes only that user's data", () => {
  const carol = "33333333-3333-3333-3333-333333333333";
  const dave = "44444444-4444-4444-4444-444444444444";
  addFollow(carol, "0x" + "a".repeat(40), 1000);
  addFollow(dave, "0x" + "b".repeat(40), 1000);
  addMarketFollow(carol, "0xc", "Yes", 0.4);
  setPriceAlert({ userId: carol, conditionId: "0xc", outcome: "Yes", target: 0.6, above: true });
  recordVisit(carol);

  deleteUserData(carol);
  assert.deepEqual(getFollows(carol), []);
  assert.deepEqual([getMarketFollows(carol), getPriceAlerts(carol), recordVisit(carol)], [[], [], null]);
  assert.equal(getFollows(dave).length, 1);
});
