import "dotenv/config"; // first: db.ts reads env at import time
import { writeFile, mkdir } from "fs/promises";
import { join } from "path";
import { pathToFileURL } from "url";
import { fetchCheckedLeaderboard, type MarketCategory } from "./polymarket/leaderboard.js";
import { fetchPositions, fetchClosedPositions, fetchTrades, marketEnded, netPositions, type ClosedPosition, type Position } from "./polymarket/positions.js";
import { batchedPromiseAll } from "./utils/fetch.js";
import { saveConvictionSnapshots, saveMoves, DATA_DIR, type Move } from "./db.js";

// ─── Market Configs ───────────────────────────────────────────────────────────
export type MarketKey = "mentions" | "elections" | "crypto" | "sports" | "economics" | "politics" | "finance";

interface MarketConfig {
  label: string;
  category: MarketCategory;
  filePrefix: string;
  slugPatterns: string[];
}

export const MARKET_CONFIGS: Record<MarketKey, MarketConfig> = {
  mentions: {
    label: "Mentions",
    category: "MENTIONS",
    filePrefix: "mentions",
    slugPatterns: ["say", "mention", "say-during", "say-in"],
  },
  elections: {
    label: "Elections",
    category: "POLITICS",
    filePrefix: "elections",
    slugPatterns: ["election", "presidential", "senate", "house", "governor", "primary", "vote", "ballot"],
  },
  crypto: {
    label: "Crypto",
    category: "CRYPTO",
    filePrefix: "crypto",
    slugPatterns: ["bitcoin", "btc", "ethereum", "eth", "crypto", "solana", "sol", "coinbase"],
  },
  sports: {
    label: "Sports",
    category: "SPORTS",
    filePrefix: "sports",
    slugPatterns: ["nba", "nfl", "nhl", "mlb", "ufc", "championship", "super-bowl", "world-series", "playoffs"],
  },
  economics: {
    label: "Economics",
    category: "ECONOMICS",
    filePrefix: "economic",
    slugPatterns: ["cpi", "inflation", "nonfarm", "payroll", "unemployment", "gdp", "fomc", "fed-rate", "interest-rate", "federal-reserve", "rate-hike", "rate-cut", "basis-points"],
  },
  politics: {
    label: "Politics",
    category: "POLITICS",
    filePrefix: "politics",
    slugPatterns: ["iran", "russia", "ukraine", "china", "biden", "trump", "congress", "supreme-court", "scotus", "impeachment", "midterm"],
  },
  finance: {
    label: "Finance",
    category: "FINANCE",
    filePrefix: "finance",
    slugPatterns: ["sp500", "s-p-500", "nasdaq", "dow-jones", "stock", "earnings", "ipo", "market-cap", "hedge-fund", "wall-street"],
  },
};

// ─── CLI Parsing ─────────────────────────────────────────────────────────────

function parseArgs(): { limit: number; market: MarketKey } {
  const args = process.argv.slice(2);
  let limit = 100;
  let market: MarketKey = "mentions";

  for (const arg of args) {
    const [key, val] = arg.split("=");

    if (key === "--limit" && val) {
      const parsed = parseInt(val, 10);
      if (!isNaN(parsed) && parsed > 0) limit = parsed;
    }

    if (key === "--market" && val) {
      const lower = val.toLowerCase() as MarketKey;
      if (lower in MARKET_CONFIGS) {
        market = lower;
      } else {
        console.error(`[error] Unknown market: "${val}". Valid options: ${Object.keys(MARKET_CONFIGS).join(", ")}`);
        process.exit(1);
      }
    }
  }

  return { limit, market };
}

// ─── Smarter Trader Scoring ──────────────────────────────────────────────────
//
// Composite score (0–1) from three signals:
//   40%  Recency-weighted accuracy   (recent wins weighted more via 0.95^i decay)
//   35%  PnL quality                 (avg_win / (avg_win + avg_loss))
//   25%  Domain expertise            (% of closed trades in the target market domain)

// Whole dash-separated words (plural allowed): "eth" matches "eth-etf", never "netherlands";
// "election" matches "midterm-elections"
export const matchesMarket = (slug: string | null, patterns: string[]): boolean =>
  !!slug && patterns.some((pat) => new RegExp(`(^|-)${pat}s?(-|$)`).test(slug));

interface TraderScore {
  accuracy:        number;  // raw win rate
  recencyAccuracy: number;  // recency-weighted win rate
  pnlQuality:      number;  // profit factor ratio (0-1)
  domainExpertise: number;  // % of trades in target domain
  composite:       number;  // final weighted score
}

const MIN_DECIDED = 10; // fewer wins and losses than this prove nothing: one lucky bet would score 1.00

export function calculateTraderScore(
  closedPositions: ClosedPosition[],
  slugPatterns: string[]
): TraderScore {
  if (closedPositions.length === 0) {
    return { accuracy: 0, recencyAccuracy: 0, pnlQuality: 0.5, domainExpertise: 0, composite: 0 };
  }

  // Sort most-recent first (undefined endDate goes to back)
  const sorted = [...closedPositions].sort((a, b) => {
    const ta = a.endDate ? new Date(a.endDate).getTime() : 0;
    const tb = b.endDate ? new Date(b.endDate).getTime() : 0;
    return tb - ta;
  });

  // 1. Raw + recency-weighted accuracy (exponential decay 0.95^i)
  const DECAY = 0.95;
  let weightedWins = 0, totalWeight = 0, totalWins = 0;
  const decided = sorted.filter((p) => p.realizedPnl !== 0); // break-even bets don't count, as in closedStats
  for (let i = 0; i < decided.length; i++) {
    const w   = Math.pow(DECAY, i);
    const win = decided[i].realizedPnl > 0;
    if (win) { weightedWins += w; totalWins++; }
    totalWeight += w;
  }
  const accuracy        = decided.length ? totalWins / decided.length : 0;
  const recencyAccuracy = totalWeight > 0 ? weightedWins / totalWeight : 0;

  // 2. PnL quality: avg_win / (avg_win + avg_loss), normalised to 0–1
  const wins   = sorted.filter((p) => p.realizedPnl > 0);
  const losses = sorted.filter((p) => p.realizedPnl < 0);
  let pnlQuality = 0.5;
  if (wins.length > 0 && losses.length > 0) {
    const avgWin  = wins.reduce((s, p) => s + p.realizedPnl, 0) / wins.length;
    const avgLoss = Math.abs(losses.reduce((s, p) => s + p.realizedPnl, 0) / losses.length);
    pnlQuality = avgWin / (avgWin + avgLoss);
  } else if (wins.length > 0) {
    pnlQuality = 1.0;
  } else if (losses.length > 0) {
    pnlQuality = 0.0;
  }

  // 3. Domain expertise: fraction of trades whose slug matches target market
  const domainTrades = sorted.filter((p) => matchesMarket(p.slug, slugPatterns)).length;
  const domainExpertise = domainTrades / sorted.length;

  const composite = decided.length < MIN_DECIDED ? 0 : 0.40 * recencyAccuracy + 0.35 * pnlQuality + 0.25 * domainExpertise;

  return { accuracy, recencyAccuracy, pnlQuality, domainExpertise, composite };
}

// ─── Main ─────────────────────────────────────────────────────────────────────

export interface Signal {
  market: MarketKey;
  conditionId: string;
  title: string;
  outcome: string;
  curPrice: number;
  eventSlug: string | null;
  icon: string | null;
  endDate: string | null;
  tradeUrl: string | null;
  convictionScore: number;
  traders: {
    rank: number; username: string | null; wallet: string;
    pnl: number; accuracy: number; compositeScore: number;
    avgPrice: number; size: number;
  }[];
}

export interface TraderScoreEntry { score: number; accuracy: number; market: MarketKey }

// Each category's scores from its latest run, replaced whole so a trader's score can fall as well as rise.
// shortcut: in memory, so it is empty after a restart until the first refresh finishes
const scoresByMarket = new Map<MarketKey, Map<string, TraderScoreEntry>>();

// A trader's best current score across categories, for the server's leaderboard and profiles
export function bestScore(wallet: string): TraderScoreEntry | null {
  let best: TraderScoreEntry | null = null;
  for (const scores of scoresByMarket.values()) {
    const s = scores.get(wallet);
    if (s && (!best || s.score > best.score)) best = s;
  }
  return best;
}

type Holder = Omit<Signal["traders"][number], "avgPrice" | "size"> & { positions: Position[] };

// Market sides that 3 or more qualified traders hold, strongest first
export function buildSignals(holders: Holder[], market: MarketKey, now = Date.now()): Signal[] {
  const conviction: Record<string, Omit<Signal, "convictionScore">> = {};

  for (const { positions, ...trader } of holders) {
    // net first, so a hedge's far leg can't slip past the price filter and count on its own
    const live = netPositions(positions).filter(
      (p) =>
        matchesMarket(p.eventSlug, MARKET_CONFIGS[market].slugPatterns) &&
        p.curPrice > 0 &&
        p.curPrice < 0.90 &&
        p.size > 0 &&
        !marketEnded(p.endDate, now)
    );
    for (const pos of live) {
      const signal = (conviction[`${pos.conditionId}::${pos.outcome}`] ??= {
        conditionId: pos.conditionId,
        title:       pos.title ?? pos.eventSlug ?? "Unknown",
        outcome:     pos.outcome,
        curPrice:    pos.curPrice,
        eventSlug:   pos.eventSlug,
        icon:        pos.icon,
        endDate:     pos.endDate,
        tradeUrl:    pos.eventSlug ? `https://polymarket.com/event/${pos.eventSlug}` : null,
        market,
        traders:     [],
      });
      signal.traders.push({ ...trader, avgPrice: pos.avgPrice, size: pos.size });
    }
  }

  // Noise floor: three lottery tickets are not a signal
  const MIN_PRICE = 0.05;
  const MIN_WHALE_CAPITAL = 1000; // USD, combined current value of the traders' positions

  return Object.values(conviction)
    .filter((m) =>
      m.traders.length > 2 &&
      m.curPrice >= MIN_PRICE &&
      m.traders.reduce((s, t) => s + t.size, 0) * m.curPrice >= MIN_WHALE_CAPITAL
    )
    .map((m) => ({ ...m, convictionScore: parseFloat(m.traders.reduce((s, t) => s + t.compositeScore, 0).toFixed(3)) }))
    .sort((a, b) => b.convictionScore - a.convictionScore);
}

// closedCache: pass one Map across a refresh so markets sharing a leaderboard (elections, politics)
// fetch each trader's closed positions once
export async function runPipeline(
  market: MarketKey,
  limit: number,
  closedCache = new Map<string, Promise<ClosedPosition[] | null>>()
): Promise<Signal[]> {
  const config = MARKET_CONFIGS[market];

  console.log("╔════════════════════════════════════════════════╗");
  console.log(`║  Polymarket ${config.label.padEnd(8)} Leaderboard Pipeline  ║`);
  console.log("╚════════════════════════════════════════════════╝");
  console.log(`  Market  : ${config.label}`);
  console.log(`  Limit   : ${limit}`);
  console.log("");

  // 1. Fetch leaderboard
  const traders = await fetchCheckedLeaderboard(limit, config.category);
  if (traders.length === 0) {
    throw new Error(`No leaderboard entries returned for ${market}`);
  }

  const withUsername = traders.filter((t) => t.userName).length;
  const totalPnl     = traders.reduce((s, t) => s + t.pnl, 0);
  console.log("\n─── Leaderboard Summary ────────────────────────");
  console.log(`  Traders fetched  : ${traders.length}`);
  console.log(`  With username    : ${withUsername}`);
  console.log(`  Total PnL        : $${totalPnl.toLocaleString("en-US", { maximumFractionDigits: 2 })}`);

  // 2. Score each trader (recency-accuracy + PnL quality + domain expertise)
  console.log(`\n[scoring] Evaluating traders...`);

  const scoredResults = await batchedPromiseAll(
    traders,
    async (trader) => {
      let pending = closedCache.get(trader.proxyWallet);
      if (!pending) {
        pending = fetchClosedPositions(trader.proxyWallet).catch(() => null);
        closedCache.set(trader.proxyWallet, pending);
      }
      const closed = await pending;
      return { trader, failed: closed === null, score: calculateTraderScore(closed ?? [], config.slugPatterns) };
    },
    5,
    300
  );

  // A rate-limited run would score everyone 0 and publish an empty list; fail so the caller keeps the last good one
  const failed = scoredResults.filter((r) => r.failed).length;
  if (failed > traders.length / 2) {
    throw new Error(`${failed}/${traders.length} closed-position fetches failed for ${market}`);
  }

  scoresByMarket.set(market, new Map(scoredResults
    .filter((r) => !r.failed && r.score.composite > 0) // too few bets to judge: unscored
    .map((r) => [r.trader.proxyWallet, { score: r.score.composite, accuracy: r.score.accuracy, market }])));

  // Minimum composite score threshold (replaces hard 70% accuracy cutoff)
  const MIN_COMPOSITE = 0.50;
  const qualifiedTraders = scoredResults.filter((r) => r.score.composite >= MIN_COMPOSITE);

  console.log(`  → ${qualifiedTraders.length}/${traders.length} traders passed composite score ≥ ${MIN_COMPOSITE}`);
  if (qualifiedTraders.length > 0) {
    const avg = qualifiedTraders.reduce((s, r) => s + r.score.composite, 0) / qualifiedTraders.length;
    console.log(`  → Avg composite score: ${avg.toFixed(3)}`);
  }

  // 3. Fetch current positions for qualified traders
  console.log(`\n[positions] Fetching positions for ${qualifiedTraders.length} qualified traders...`);

  const moves: Move[] = [];
  const positionResults = await batchedPromiseAll(
    qualifiedTraders,
    async ({ trader, score }) => {
      const [positions, trades] = await Promise.all([
        fetchPositions(trader.proxyWallet).catch(() => null),
        fetchTrades(trader.proxyWallet).catch(() => []), // the feed is secondary: never fail a signal run over it
      ]);
      for (const t of trades) {
        moves.push({ ...t, usd: t.size * t.price, username: trader.userName, market });
      }
      return positions && {
        rank:           trader.rank,
        wallet:         trader.proxyWallet,
        username:       trader.userName,
        accuracy:       parseFloat((score.accuracy * 100).toFixed(1)),
        compositeScore: parseFloat(score.composite.toFixed(4)),
        pnl:            trader.pnl,
        positions,
      };
    },
    5,
    300
  );

  // One trader who can't be loaded is left out; if most can't, keep the last good signals
  const holders = positionResults.filter((r) => r !== null);
  const missing = positionResults.length - holders.length;
  if (missing > positionResults.length / 2) {
    throw new Error(`${missing}/${positionResults.length} open-position fetches failed for ${market}`);
  }
  if (missing) console.warn(`  → ${missing} trader(s) left out: open positions could not be loaded`);

  // 4. High-conviction: 3+ traders same side, ranked by sum of composite scores
  const hotMarkets = buildSignals(holders, market);

  // 5. Persist results
  await mkdir(DATA_DIR, { recursive: true });
  const convictionPath = join(DATA_DIR, `high_conviction_${config.filePrefix}.json`);
  await writeFile(convictionPath, JSON.stringify(hotMarkets, null, 2), "utf-8");

  // Save snapshots to SQLite
  try {
    saveMoves(moves);
    saveConvictionSnapshots(hotMarkets, market);
  } catch (e) {
    console.warn("[db] Could not save snapshots:", (e as Error).message);
  }

  // 6. Print summary
  console.log(`\n─── High Conviction Markets (3+ traders, sorted by score) ─────`);
  if (hotMarkets.length === 0) {
    console.log("  None found.");
  } else {
    for (const m of hotMarkets) {
      console.log(
        `\n  [${m.traders.length} traders | score ${m.convictionScore.toFixed(2)}] ${m.title} → ${m.outcome} @ $${m.curPrice.toFixed(3)}`
      );
      for (const t of m.traders) {
        console.log(
          `    #${t.rank} ${(t.username ?? "anon").padEnd(16)} | composite ${t.compositeScore.toFixed(3)} | PnL $${t.pnl.toLocaleString()} | raw acc ${t.accuracy}%`
        );
      }
    }
  }
  console.log(`\n✓ Conviction saved: ${convictionPath}`);

  return hotMarkets;
}

// CLI entry — skipped when server.ts imports this module
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { limit, market } = parseArgs();
  runPipeline(market, limit)
    .catch((err) => {
      console.error("[fatal]", err);
      process.exit(1);
    });
}
