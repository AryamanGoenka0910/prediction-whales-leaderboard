import { batchedPromiseAll, fetchPaged, fetchWithRetry } from "../utils/fetch.js";

const BASE_URL = "https://data-api.polymarket.com";

export type MarketCategory = "MENTIONS" | "CRYPTO" | "SPORTS" | "ECONOMICS" | "POLITICS" | "FINANCE";

export interface LeaderboardEntry {
  rank: number;
  proxyWallet: string;
  userName: string | null;
  pnl: number;
  vol: number;
  profileImage: string | null;
  xUsername: string | null;
  verifiedBadge: boolean;
}

interface RawLeaderboardEntry {
  rank?: number | string;
  user_id?: string;
  user_name?: string | null;
  pnl?: number | string;
  volume?: number | string;
  profile_image?: string | null;
  x_username?: string | null;
  verified?: boolean;
}

export type LeaderboardPeriod = "DAY" | "WEEK" | "MONTH" | "ALL";

export async function fetchLeaderboard(
  limit: number,
  category: MarketCategory | "OVERALL" = "MENTIONS",
  period: LeaderboardPeriod = "MONTH",
  orderBy: "PNL" | "VOLUME" = "PNL"
): Promise<LeaderboardEntry[]> {
  console.log(`[leaderboard] Fetching ${category} leaderboard — limit=${limit}`);
  const url = `${BASE_URL}/v2/leaderboard?category=${category}&timePeriod=${period}&orderBy=${orderBy}&limit=${Math.min(limit, 500)}`;
  const rows = await fetchPaged<RawLeaderboardEntry>(url, limit);

  const results = rows
    .filter((raw) => raw.user_id)
    .map((raw, i): LeaderboardEntry => ({
      rank: Number(raw.rank ?? i + 1),
      proxyWallet: raw.user_id!,
      userName: raw.user_name || null,
      pnl: Number(raw.pnl ?? 0),
      vol: Number(raw.volume ?? 0),
      profileImage: raw.profile_image || null,
      xUsername: raw.x_username || null,
      verifiedBadge: raw.verified ?? false,
    }));

  console.log(`[leaderboard] Fetched ${results.length} entries`);
  return results;
}

// ─── Checking the leaderboard's profits ───────────────────────────────────────
// Polymarket's leaderboard credits some wallets with profits they never made (Dec 2026: dozens of 5-minute
// Bitcoin bots at $1.3M each that earned about $1K). Each trader's own profit history agrees with their closed trades.

export interface ProfitHistory { change: number; swing: number } // over the period: end minus start, and highest minus lowest

const HISTORY = { DAY: "1d", WEEK: "1w", MONTH: "1m&fidelity=1d" } as const;
const HISTORY_TTL_MS = { DAY: 15 * 60_000, WEEK: 3 * 3_600_000, MONTH: 3 * 3_600_000, ALL: 3 * 3_600_000 };
const histories = new Map<string, { at: number; value: ProfitHistory }>();

async function profitHistory(wallet: string, period: LeaderboardPeriod): Promise<ProfitHistory | null> {
  const key = `${period}:${wallet}`;
  const hit = histories.get(key);
  if (hit && Date.now() - hit.at < HISTORY_TTL_MS[period]) return hit.value;
  let value: ProfitHistory;
  if (period === "ALL") {
    const total = (await fetchWithRetry<{ data: { all_time_pnl?: { economic_pnl?: number } | null } | null }>(
      `${BASE_URL}/v2/user-stats?user=${wallet}`))?.data?.all_time_pnl?.economic_pnl;
    if (total == null) return null;
    value = { change: total, swing: Math.abs(total) };
  } else {
    const points = ((await fetchWithRetry<{ data: { points?: { economic_pnl?: number | null }[] } | null }>(
      `${BASE_URL}/v2/user-pnl?user=${wallet}&interval=${HISTORY[period]}`))?.data?.points ?? [])
      .map((p) => p.economic_pnl).filter((v): v is number => v != null);
    if (points.length < 2) return null;
    value = { change: points.at(-1)! - points[0], swing: Math.max(...points) - Math.min(...points) };
  }
  if (histories.size > 10_000) histories.clear(); // bound memory
  histories.set(key, { at: Date.now(), value });
  return value;
}

// Overall: the trader's own figure replaces the leaderboard's. One category: there is no history per category, and an
// honest gain there can be cancelled by losses elsewhere, so a row goes only if the trader's total never moved by even
// half the claimed gain. Rows without a history can't be checked and are left out.
export function checkedRows(rows: LeaderboardEntry[], history: (ProfitHistory | null)[], overall: boolean, orderBy: "PNL" | "VOLUME"): LeaderboardEntry[] {
  const kept = rows.flatMap((r, i) => {
    const h = history[i];
    if (!h) return [];
    if (overall) return [{ ...r, pnl: h.change }];
    return h.swing >= Math.abs(r.pnl) / 2 ? [r] : [];
  });
  if (overall && orderBy === "PNL") kept.sort((a, b) => b.pnl - a.pnl);
  return kept.map((r, i) => ({ ...r, rank: i + 1 }));
}

// The leaderboard with false profits taken out. Asks for more rows than needed, as over half the top 100 can go.
// shortcut: all-time category boards are unchecked (a full history is 7MB per trader); check them if false rows show up there
export async function fetchCheckedLeaderboard(
  limit: number,
  category: MarketCategory | "OVERALL",
  period: LeaderboardPeriod = "MONTH",
  orderBy: "PNL" | "VOLUME" = "PNL"
): Promise<LeaderboardEntry[]> {
  const overall = category === "OVERALL";
  if (period === "ALL" && !overall) return fetchLeaderboard(limit, category, period, orderBy);
  const rows = await fetchLeaderboard(Math.min(500, Math.ceil(limit * 2.5)), category, period, orderBy);
  const history = await batchedPromiseAll(rows, (r) => profitHistory(r.proxyWallet, period).catch(() => null), 10, 0);
  const missing = history.filter((h) => !h).length;
  if (missing > rows.length / 2) throw new Error(`${missing}/${rows.length} profit histories failed for ${category}`);
  const checked = checkedRows(rows, history, overall, orderBy);
  console.log(`[leaderboard] ${category} ${period}: kept ${checked.length}/${rows.length} after checking profits`);
  return checked.slice(0, limit);
}
