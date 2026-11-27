import { fetchPaged } from "../utils/fetch.js";
import { getTrackedSignals, saveOutcome, type TrackedSignal } from "../db.js";

// ─── Resolution: mark tracked signals won or lost once their market settles ───

interface RawToken {
  condition_id?: string;
  outcome?: string;
  resolved?: boolean;
  final_price?: number | string | null;
}

const TOKENS_PER_CALL = 10;

export async function resolveOutcomes(): Promise<number> {
  const open = getTrackedSignals().filter((s) => s.finalPrice === null);
  const conditions = [...new Set(open.map((s) => s.conditionId))];
  const openKeys = new Set(open.map((s) => `${s.conditionId}::${s.outcome}`));
  let resolved = 0;

  // the tokens route rejects more than 10 conditions per call (HTTP 400), which used to abort every check
  for (let i = 0; i < conditions.length; i += TOKENS_PER_CALL) {
    const url = `https://data-api.polymarket.com/v2/tokens?condition=${conditions.slice(i, i + TOKENS_PER_CALL).join(",")}`;
    const tokens = await fetchPaged<RawToken>(url, 1000);
    for (const t of tokens) {
      if (!t.resolved || t.final_price == null || !t.condition_id || !t.outcome) continue;
      if (!openKeys.has(`${t.condition_id}::${t.outcome}`)) continue;
      saveOutcome(t.condition_id, t.outcome, Number(t.final_price));
      resolved++;
    }
  }
  return resolved;
}

// ─── Summary ──────────────────────────────────────────────────────────────────

export interface Performance {
  name: string;
  signals: number;
  resolved: number;
  wins: number;
  hitRate: number | null;   // wins / resolved; null until something resolves
  avgReturn: number | null; // from first-flagged price; resolved at final price, open at last seen price
}

const BANDS: [string, number][] = [["4+", 4], ["3–4", 3], ["2–3", 2], ["Under 2", -Infinity]];

// shortcut: an open signal that left the feed keeps its last seen price until it resolves,
// upgrade to a live price lookup if open returns start to matter
export const signalReturn = (s: TrackedSignal): number =>
  ((s.finalPrice ?? s.lastPrice) - s.firstPrice) / s.firstPrice;

function performance(name: string, rows: TrackedSignal[]): Performance {
  const resolved = rows.filter((s) => s.finalPrice !== null);
  const wins = resolved.filter((s) => s.finalPrice! > 0.5).length;
  return {
    name,
    signals: rows.length,
    resolved: resolved.length,
    wins,
    hitRate: resolved.length ? wins / resolved.length : null,
    avgReturn: rows.length ? rows.reduce((a, s) => a + signalReturn(s), 0) / rows.length : null,
  };
}

export function summarize(rows: TrackedSignal[]) {
  const markets = [...new Set(rows.map((s) => s.market))];
  const band = (s: TrackedSignal) => BANDS.find(([, min]) => s.firstScore >= min)![0];
  return {
    overall: performance("All signals", rows),
    byMarket: markets.map((m) => performance(m, rows.filter((s) => s.market === m))),
    byBand: BANDS.map(([name]) => performance(name, rows.filter((s) => band(s) === name))).filter((p) => p.signals > 0),
  };
}
