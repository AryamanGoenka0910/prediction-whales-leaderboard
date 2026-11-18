import { fetchPaged } from "../utils/fetch.js";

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
