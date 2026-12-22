import { test } from "node:test";
import assert from "node:assert/strict";
import { checkedRows, type LeaderboardEntry } from "./leaderboard.js";

const row = (proxyWallet: string, pnl: number): LeaderboardEntry =>
  ({ rank: 9, proxyWallet, userName: null, pnl, vol: 1, profileImage: null, xUsername: null, verifiedBadge: false });
const rows = [row("bot", 1_300_000), row("offset", 340_000), row("real", 200_000), row("unknown", 100)];
const history = [{ change: 1_000, swing: 2_000 }, { change: -30_000, swing: 370_000 }, { change: 210_000, swing: 220_000 }, null];

test("overall board uses each trader's own profit and re-ranks", () => {
  assert.deepEqual(checkedRows(rows, history, true, "PNL").map((r) => [r.rank, r.proxyWallet, r.pnl]),
    [[1, "real", 210_000], [2, "bot", 1_000], [3, "offset", -30_000]]);
  assert.deepEqual(checkedRows(rows, history, true, "VOLUME").map((r) => r.proxyWallet), ["bot", "offset", "real"]);
});

test("category board drops impossible gains but keeps one cancelled by losses elsewhere", () => {
  assert.deepEqual(checkedRows(rows, history, false, "PNL").map((r) => [r.rank, r.proxyWallet, r.pnl]),
    [[1, "offset", 340_000], [2, "real", 200_000]]);
});
