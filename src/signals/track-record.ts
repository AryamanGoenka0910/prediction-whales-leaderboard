import { batchedPromiseAll, fetchPaged, fetchWithRetry } from "../utils/fetch.js";
import { getTrackedSignals, saveOutcome, saveSignalPrice, type TrackedSignal } from "../db.js";

// ─── Resolution: mark tracked signals won or lost once their market settles ───

interface RawToken {
  token_id?: string;
  condition_id?: string;
  outcome?: string;
  resolved?: boolean;
  final_price?: number | string | null;
}

const TOKENS_PER_CALL = 10;

// Also prices each open signal that is no longer in the feed (inFeed: its conditionId::outcome keys),
// so its return follows the market instead of freezing at the last price the feed saw
export async function resolveOutcomes(inFeed: Set<string> = new Set()): Promise<number> {
  const open = getTrackedSignals().filter((s) => s.finalPrice === null);
  const conditions = [...new Set(open.map((s) => s.conditionId))];
  const openKeys = new Set(open.map((s) => `${s.conditionId}::${s.outcome}`));
  let resolved = 0;
  const toPrice: { conditionId: string; outcome: string; tokenId: string }[] = [];

  // the tokens route rejects more than 10 conditions per call (HTTP 400), which used to abort every check
  for (let i = 0; i < conditions.length; i += TOKENS_PER_CALL) {
    const url = `https://data-api.polymarket.com/v2/tokens?condition=${conditions.slice(i, i + TOKENS_PER_CALL).join(",")}`;
    const tokens = await fetchPaged<RawToken>(url, 1000);
    for (const t of tokens) {
      if (!t.condition_id || !t.outcome) continue;
      const key = `${t.condition_id}::${t.outcome}`;
      if (!openKeys.has(key)) continue;
      if (t.resolved && t.final_price != null) {
        saveOutcome(t.condition_id, t.outcome, Number(t.final_price));
        resolved++;
      } else if (!inFeed.has(key) && t.token_id) {
        toPrice.push({ conditionId: t.condition_id, outcome: t.outcome, tokenId: t.token_id });
      }
    }
  }

  // a failed lookup just keeps the previous price
  await batchedPromiseAll(toPrice, async (s) => {
    const r = await fetchWithRetry<{ data: { price: number }[] | null }>(
      `https://data-api.polymarket.com/v2/prices-history?token_id=${s.tokenId}&interval=1h`
    ).catch(() => null);
    const last = r?.data?.at(-1)?.price;
    if (typeof last === "number" && Number.isFinite(last)) saveSignalPrice(s.conditionId, s.outcome, last);
  }, 5, 200);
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
    since: rows.at(-1)?.firstAt ?? null, // rows are newest first
    overall: performance("All signals", rows),
    byMarket: markets.map((m) => performance(m, rows.filter((s) => s.market === m))),
    byBand: BANDS.map(([name]) => performance(name, rows.filter((s) => band(s) === name))).filter((p) => p.signals > 0),
  };
}
