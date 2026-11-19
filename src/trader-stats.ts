import { fetchClosedPositions, type ClosedPosition } from "./api/positions.js";

// Win rate and money won vs lost, from a trader's most recent closed positions (Polymarket returns up to 50)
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

// shortcut: in memory, so a restart starts empty and refills from the next refresh and the queue
const FRESH_MS = 12 * 3_600_000;
const stats = new Map<string, TradeStats & { at: number }>();

export function recordStats(wallet: string, closed: ClosedPosition[]): void {
  stats.set(wallet.toLowerCase(), { ...closedStats(closed), at: Date.now() });
}

export function tradeStats(wallet: string): TradeStats | null {
  return stats.get(wallet.toLowerCase()) ?? null;
}

// Traders shown on a leaderboard without stats are fetched in the background, one every 1.5s:
// the pages fill in over a couple of minutes without bursting Polymarket's rate limit
const MAX_QUEUE = 500;
const queue = new Set<string>();

export function wantStats(wallets: string[]): number {
  for (const w of wallets) {
    const s = stats.get(w.toLowerCase());
    if ((!s || Date.now() - s.at > FRESH_MS) && queue.size < MAX_QUEUE) queue.add(w.toLowerCase());
  }
  return queue.size;
}

export function startStatsWorker(intervalMs = 1500): void {
  let busy = false;
  setInterval(async () => {
    if (busy) return;
    const next = queue.values().next().value;
    if (!next) return;
    busy = true;
    queue.delete(next);
    try {
      recordStats(next, await fetchClosedPositions(next));
    } catch {
      // dropped; the next leaderboard view queues it again
    } finally {
      busy = false;
    }
  }, intervalMs);
}
