import { fetchClosedPositions, type ClosedPosition } from "../polymarket/positions.js";
import { loadTraderStats, saveTraderStats } from "../db.js";
import { bestScore, type TraderScoreEntry } from "../main.js";

// Win rate and money won vs lost, from a trader's 50 most recent finished bets
export interface TradeStats {
  winRate: number | null; // wins / (wins + losses); break-even positions don't count
  wins: number;
  losses: number;
  gains: number;  // total made on winning positions
  lost: number;   // total lost on losing positions, as a positive number
  closed: number; // positions in the sample
}

export function closedStats(closed: ClosedPosition[]): TradeStats {
  let wins = 0, losses = 0, gains = 0, lost = 0;
  for (const p of closed) {
    if (p.realizedPnl > 0) { wins++; gains += p.realizedPnl; }
    else if (p.realizedPnl < 0) { losses++; lost -= p.realizedPnl; }
  }
  return { winRate: wins + losses ? wins / (wins + losses) : null, wins, losses, gains, lost, closed: closed.length };
}

type SavedStats = TradeStats & { score: TraderScoreEntry | null };

// Held in memory for reads, saved to SQLite so a restart keeps every trader already fetched
const FRESH_MS = 12 * 3_600_000;
const VERSION = 3; // raise when the numbers are worked out differently, so saved ones are fetched again
const stats = new Map<string, SavedStats & { at: number }>(
  loadTraderStats()
    .map((r) => ({ wallet: r.wallet, at: r.at, saved: JSON.parse(r.stats) as SavedStats & { v?: number } }))
    .filter((r) => r.saved.v === VERSION)
    .map((r) => [r.wallet, { ...r.saved, at: r.at }])
);

export function recordStats(wallet: string, closed: ClosedPosition[]): void {
  const w = wallet.toLowerCase(), s = { ...closedStats(closed), score: bestScore(closed) }, at = Date.now();
  stats.set(w, { ...s, at });
  saveTraderStats(w, { ...s, v: VERSION }, at);
}

// null until this trader's bets have been fetched
export function tradeStats(wallet: string): SavedStats | null {
  return stats.get(wallet.toLowerCase()) ?? null;
}

// Traders shown on a leaderboard without stats are fetched in the background, 5 a second: a board of 100 fills in ~20s without bursting Polymarket's rate limit
const MAX_QUEUE = 500;
const queue = new Set<string>();

// The board asked for most recently goes to the front: it's the one someone is looking at now
export function wantStats(wallets: string[]): number {
  const wanted = wallets.map((w) => w.toLowerCase()).filter((w) => {
    const s = stats.get(w);
    return !s || Date.now() - s.at > FRESH_MS;
  });
  const order = [...new Set([...wanted, ...queue])].slice(0, MAX_QUEUE);
  queue.clear();
  for (const w of order) queue.add(w);
  return queue.size;
}

export const queuedStats = () => [...queue]; // for tests

export function startStatsWorker(intervalMs = 1000, batch = 5): void {
  let busy = false;
  setInterval(async () => {
    if (busy || !queue.size) return;
    busy = true;
    const next = [...queue].slice(0, batch);
    for (const w of next) queue.delete(w);
    await Promise.all(next.map(async (w) => {
      try {
        recordStats(w, await fetchClosedPositions(w));
      } catch {
        // dropped; the next leaderboard view queues it again
      }
    }));
    busy = false;
  }, intervalMs);
}
