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

// A trader's best score across categories, from their finished bets; null when there is nothing to judge
export function bestScore(closed: ClosedPosition[]): TraderScoreEntry | null {
  let best: TraderScoreEntry | null = null;
  for (const market of Object.keys(MARKET_CONFIGS) as MarketKey[]) {
    const s = calculateTraderScore(closed, MARKET_CONFIGS[market].slugPatterns);
    if (s.composite > (best?.score ?? 0)) best = { score: s.composite, accuracy: s.accuracy, market };
  }
  return best;
}

export type Holder = Omit<Signal["traders"][number], "avgPrice" | "size"> & { positions: Position[] };

// The open bets that can count towards a signal in this category
function livePositions(positions: Position[], market: MarketKey, now: number): Position[] {
  // net first, so a hedge's far leg can't slip past the price filter and count on its own
  return netPositions(positions).filter(
    (p) =>
      matchesMarket(p.eventSlug, MARKET_CONFIGS[market].slugPatterns) &&
      p.curPrice > 0 &&
      p.curPrice < 0.90 &&
      p.size > 0 &&
      !marketEnded(p.endDate, now)
  );
}

// Market sides that 3 or more qualified traders hold, strongest first
export function buildSignals(holders: Holder[], market: MarketKey, now = Date.now()): Signal[] {
  const conviction: Record<string, Omit<Signal, "convictionScore">> = {};

  for (const { positions, ...trader } of holders) {
    for (const pos of livePositions(positions, market, now)) {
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

// Swaps in the reloaded positions (by wallet). Everyone else keeps theirs, at the newest price seen for that side.
export function updateHolders(holders: Holder[], fresh: Map<string, Position[]>, market: MarketKey, now = Date.now()): Holder[] {
  const prices = new Map([...fresh.values()].flat().filter((p) => p.asset).map((p) => [p.asset, p.curPrice]));
  return holders.map((h) => {
    const reloaded = fresh.get(h.wallet);
    return {
      ...h,
      positions: reloaded
        ? livePositions(reloaded, market, now)
        : h.positions.map((p) => ({ ...p, curPrice: prices.get(p.asset) ?? p.curPrice })),
    };
  });
}

// Longer than the gap between checks, so a missed check or a position that shows up late is still caught
const RECHECK_WINDOW_S = 15 * 60;

// Between full refreshes: look at every scored trader's latest trades, and reload the positions of those who just traded
export async function recheck(
  holders: Map<MarketKey, Holder[]>,
  before: Signal[]
): Promise<Map<MarketKey, { signals: Signal[]; holders: Holder[] }>> {
  const traders = new Map<string, { username: string | null; market: MarketKey }>();
  for (const [market, list] of holders) {
    for (const h of list) if (!traders.has(h.wallet)) traders.set(h.wallet, { username: h.username, market });
  }
  const trades = await batchedPromiseAll([...traders.keys()], async (wallet) => ({ wallet, trades: await fetchTrades(wallet).catch(() => null) }), 5, 300);
  const failed = trades.filter((t) => t.trades === null).length;
  if (failed > trades.length / 2) throw new Error(`${failed}/${trades.length} trade fetches failed`);

  const since = Date.now() / 1000 - RECHECK_WINDOW_S;
  const active = trades.filter((t) => t.trades?.some((x) => x.ts >= since)).map((t) => t.wallet);
  const fresh = new Map<string, Position[]>();
  await batchedPromiseAll(active, async (wallet) => {
    const positions = await fetchPositions(wallet).catch(() => null); // on failure keep what we had
    if (positions) fresh.set(wallet, positions);
  }, 5, 300);

  saveMoves(trades.flatMap((t) => (t.trades ?? []).map((x) => ({ ...x, usd: x.size * x.price, ...traders.get(t.wallet)! }))));
  const known = new Set(before.map((s) => `${s.conditionId}::${s.outcome}`));
  const out = new Map<MarketKey, { signals: Signal[]; holders: Holder[] }>();
  for (const [market, list] of holders) {
    const updated = updateHolders(list, fresh, market);
    const signals = buildSignals(updated, market);
    // record when a signal first appeared; the full refresh snapshots the rest
    saveConvictionSnapshots(signals.filter((s) => !known.has(`${s.conditionId}::${s.outcome}`)), market);
    out.set(market, { signals, holders: updated });
  }
  console.log(`[check] ${traders.size} traders, ${active.length} traded, ${fresh.size} reloaded`);
  return out;
}

// closedCache: pass one Map across a refresh so markets sharing a leaderboard (elections, politics)
// fetch each trader's closed positions once
export async function runPipeline(
  market: MarketKey,
  limit: number,
  closedCache = new Map<string, Promise<ClosedPosition[] | null>>()
): Promise<{ signals: Signal[]; holders: Holder[] }> {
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
        positions:      livePositions(positions, market, Date.now()), // the server keeps these in memory until the next refresh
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

  return { signals: hotMarkets, holders };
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
