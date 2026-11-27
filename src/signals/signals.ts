import type { Signal } from "../main.js";
import type { Move, TrackedSignal } from "../db.js";

export interface SignalContext {
  tracked:      TrackedSignal[];       // every signal ever flagged
  prices:       Map<string, number[]>; // recent price at each snapshot, oldest first
  countsBefore: Map<string, number>;   // trader count at each signal's earliest snapshot in the last 24h
  moves:        Move[];                // trades by scored traders in the last 24h
}

const keyOf = (s: { conditionId: string; outcome: string }) => `${s.conditionId}::${s.outcome}`;

// Adds track-record fields and the last day's whale activity to each signal
export function enrichSignals(signals: Signal[], ctx: SignalContext) {
  const flagged = new Map(ctx.tracked.map((t) => [keyOf(t), t]));

  // per market side and wallet, for the "adding" and "exiting" badges
  const recent = new Map<string, Map<string, { buyUsd: number; sellUsd: number }>>();
  for (const m of ctx.moves) {
    const key = keyOf(m);
    const byWallet = recent.get(key) ?? recent.set(key, new Map()).get(key)!;
    const w = byWallet.get(m.wallet) ?? byWallet.set(m.wallet, { buyUsd: 0, sellUsd: 0 }).get(m.wallet)!;
    if (m.side === "BUY") w.buyUsd += m.usd; else w.sellUsd += m.usd;
  }

  return signals.map((s) => {
    const key = keyOf(s);
    const first = flagged.get(key);
    const flows = recent.get(key);
    const ofTraders = s.traders.map((t) => flows?.get(t.wallet)).filter((f) => f !== undefined);
    return {
      ...s,
      firstFlaggedAt: first?.firstAt ?? null,
      firstPrice: first?.firstPrice ?? null,
      priceHistory: (ctx.prices.get(key) ?? []).slice(-60), // last 3 days at most
      tradersDayAgo: ctx.countsBefore.get(key) ?? null,
      // this signal's own whales, last 24h, on this side
      whaleBuyUsd24h:  ofTraders.reduce((a, f) => a + f.buyUsd, 0),
      whaleSellUsd24h: ofTraders.reduce((a, f) => a + f.sellUsd, 0),
    };
  });
}
