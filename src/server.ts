import "dotenv/config";
import express, { type Request, type Response, type NextFunction } from "express";
import { readFileSync, statSync } from "fs";
import { join } from "path";
import { timingSafeEqual } from "crypto";
import { runPipeline, traderScores, MARKET_CONFIGS, type MarketKey, type Signal } from "./main.js";
import {
  fetchPositionsByWallet, fetchPositions, fetchTrades, fetchTraderStats, fetchMarketDetail,
} from "./api/positions.js";
import {
  getConvictionHistory, getWatchlist, addToWatchlist, removeFromWatchlist, DATA_DIR,
  getTrackedSignals, addToWaitlist, positionState,
  getMoves, getFlows, getFlowByCategory, getFlowByHour, getActivityGrid, getPriceHistory,
  getMovesForCondition, getTraderCountsSince,
} from "./db.js";
import { fetchLeaderboard, type LeaderboardEntry, type LeaderboardPeriod } from "./api/leaderboard.js";
import { resolveOutcomes, signalReturn, summarize } from "./track-record.js";

const PORT            = Number(process.env.PORT ?? 8080);
const API_KEY         = process.env.API_KEY ?? "";
const REFRESH_MINUTES = Number(process.env.REFRESH_MINUTES ?? 30);
const TRADER_LIMIT    = Number(process.env.TRADER_LIMIT ?? 100);
const MARKETS         = Object.keys(MARKET_CONFIGS) as MarketKey[];

// Signals are not a public API yet: only the website's server holds the key.
// Fail closed: running without a key needs an explicit NODE_ENV=development.
if (!API_KEY && process.env.NODE_ENV !== "development") {
  throw new Error("API_KEY must be set (or NODE_ENV=development for local runs without auth)");
}

// ─── Latest signals, in memory (seeded from the last run's files) ─────────────

const latest = new Map<MarketKey, { updatedAt: string; signals: Signal[] }>();

for (const market of MARKETS) {
  const file = join(DATA_DIR, `high_conviction_${MARKET_CONFIGS[market].filePrefix}.json`);
  try {
    const signals = (JSON.parse(readFileSync(file, "utf-8")) as Signal[]).map((s) => ({ ...s, market }));
    latest.set(market, { updatedAt: statSync(file).mtime.toISOString(), signals });
  } catch {
    // no previous run for this market
  }
}

// Every signal ever flagged: changes only when a refresh writes snapshots or outcomes, so read it then
let tracked = getTrackedSignals();

let refreshing = false;
let lastStarted = 0;
async function refreshAll(): Promise<void> {
  if (refreshing) return; // a slow run must not overlap the next tick
  refreshing = true;
  lastStarted = Date.now();
  try {
    const closedCache = new Map(); // one closed-positions fetch per trader per refresh
    for (const market of MARKETS) {
      try {
        const signals = await runPipeline(market, TRADER_LIMIT, closedCache);
        tracked = getTrackedSignals();
        latest.set(market, { updatedAt: new Date().toISOString(), signals });
      } catch (e) {
        console.error(`[refresh] ${market} failed, keeping previous signals:`, (e as Error).message);
      }
    }
    try {
      const n = await resolveOutcomes();
      if (n) console.log(`[track-record] ${n} signal(s) resolved`);
      tracked = getTrackedSignals();
    } catch (e) {
      console.error("[track-record] resolution check failed:", (e as Error).message);
    }
  } finally {
    refreshing = false;
  }
}

// ─── HTTP ─────────────────────────────────────────────────────────────────────

const app = express();
app.disable("x-powered-by");
app.use(express.json());

app.get("/health", (_req: Request, res: Response) => {
  res.json({ ok: true, refreshing, updatedAt: Object.fromEntries([...latest].map(([m, v]) => [m, v.updatedAt])) });
});

app.use("/api", (req: Request, res: Response, next: NextFunction) => {
  if (!API_KEY) return next(); // local dev
  const key = Buffer.from(String(req.headers["x-api-key"] ?? ""));
  const want = Buffer.from(API_KEY);
  if (key.length === want.length && timingSafeEqual(key, want)) return next();
  res.status(401).json({ error: "unauthorized" });
});

// GET /api/signals            → every market, strongest first
// GET /api/signals?market=X   → one market
app.get("/api/signals", (req: Request, res: Response) => {
  const market = req.query.market as MarketKey | undefined;
  if (market !== undefined && !MARKETS.includes(market)) {
    res.status(400).json({ error: `unknown market, expected one of: ${MARKETS.join(", ")}` });
    return;
  }
  const picked = market ? [market] : MARKETS;
  const flagged = new Map(tracked.map((t) => [`${t.conditionId}::${t.outcome}`, t]));
  const prices = getPriceHistory(new Date(Date.now() - 3 * 86_400_000).toISOString());
  const dayAgo = Date.now() - 86_400_000;
  const countsBefore = getTraderCountsSince(new Date(dayAgo).toISOString());
  // the last 24h of trades, per market side and wallet, for the "adding" and "exiting" badges
  const recent = new Map<string, Map<string, { buyUsd: number; sellUsd: number }>>();
  for (const m of getMoves(Math.floor(dayAgo / 1000), 0, 50_000)) {
    const key = `${m.conditionId}::${m.outcome}`;
    const byWallet = recent.get(key) ?? recent.set(key, new Map()).get(key)!;
    const w = byWallet.get(m.wallet) ?? byWallet.set(m.wallet, { buyUsd: 0, sellUsd: 0 }).get(m.wallet)!;
    if (m.side === "BUY") w.buyUsd += m.usd; else w.sellUsd += m.usd;
  }
  const seen = new Set<string>(); // politics/elections share a leaderboard, so markets can repeat
  const signals = picked
    .flatMap((m) => latest.get(m)?.signals ?? [])
    .sort((a, b) => (b.convictionScore ?? 0) - (a.convictionScore ?? 0))
    .filter((s) => {
      const key = `${s.conditionId}::${s.outcome}`;
      return !seen.has(key) && seen.add(key);
    })
    .map((s) => {
      const key = `${s.conditionId}::${s.outcome}`;
      const first = flagged.get(key);
      const flows = recent.get(key);
      const ofTraders = s.traders.map((t) => flows?.get(t.wallet)).filter((f) => f !== undefined);
      return {
        ...s,
        firstFlaggedAt: first?.firstAt ?? null,
        firstPrice: first?.firstPrice ?? null,
        priceHistory: (prices.get(key) ?? []).slice(-60), // last 3 days at most
        tradersDayAgo: countsBefore.get(key) ?? null,
        // this signal's own whales, last 24h, on this side
        whaleBuyUsd24h:  ofTraders.reduce((a, f) => a + f.buyUsd, 0),
        whaleSellUsd24h: ofTraders.reduce((a, f) => a + f.sellUsd, 0),
      };
    });
  res.json({
    updatedAt: Object.fromEntries(picked.map((m) => [m, latest.get(m)?.updatedAt ?? null])),
    signals,
  });
});

app.get("/api/signals/:conditionId/history", (req: Request, res: Response) => {
  res.json(getConvictionHistory(req.params.conditionId));
});

// ─── Watchlist (what monitor.ts polls for Discord alerts) ─────────────────────

// Each entry with the tracked trader's live price, size and open/partial/closed state
app.get("/api/watchlist", async (_req: Request, res: Response) => {
  const watchlist = getWatchlist();
  const byWallet = await fetchPositionsByWallet(watchlist.map((e) => e.wallet));
  res.json(watchlist.map((entry) => {
    const positions = byWallet.get(entry.wallet);
    if (!positions) return { ...entry, currentPrice: null, currentSize: null, state: null };
    const pos = positions.find((p) => p.conditionId === entry.conditionId && p.outcome === entry.outcome);
    const currentSize = pos?.size ?? 0;
    return { ...entry, currentPrice: pos?.curPrice ?? null, currentSize, state: positionState(entry.sizeAtFlag, currentSize) };
  }));
});

const WALLET = /^0x[0-9a-fA-F]{40}$/;
const positive = (v: unknown) => typeof v === "number" && Number.isFinite(v) && v > 0;

app.post("/api/watchlist", (req: Request, res: Response) => {
  const b = req.body ?? {};
  if (typeof b.conditionId !== "string" || typeof b.outcome !== "string" || typeof b.wallet !== "string" || !WALLET.test(b.wallet)) {
    res.status(400).json({ error: "conditionId and outcome must be strings, wallet a 0x address" });
    return;
  }
  // the monitor measures moves against these, so a missing value would alert on every poll
  if (!positive(b.entryPrice) || !positive(b.sizeAtFlag)) {
    res.status(400).json({ error: "entryPrice and sizeAtFlag must be numbers above 0" });
    return;
  }
  const added = addToWatchlist({
    conditionId: b.conditionId,
    wallet:      b.wallet,
    outcome:     b.outcome,
    username:    typeof b.username === "string" ? b.username : null,
    title:       typeof b.title === "string" ? b.title : null,
    entryPrice:  b.entryPrice,
    sizeAtFlag:  b.sizeAtFlag,
    marketFile:  typeof b.market === "string" ? b.market : "unknown",
    flaggedAt:   new Date().toISOString(),
  });
  res.json({ ok: true, added });
});

// DELETE /api/watchlist/:conditionId?wallet=0x…&outcome=Yes
app.delete("/api/watchlist/:conditionId", (req: Request, res: Response) => {
  const { wallet, outcome } = req.query;
  if (typeof wallet !== "string" || typeof outcome !== "string") {
    res.status(400).json({ error: "wallet and outcome query parameters are required" });
    return;
  }
  res.json({ ok: true, removed: removeFromWatchlist(req.params.conditionId, wallet, outcome) });
});

// ─── Whale moves, analytics, leaderboard ──────────────────────────────────────

const nowSec = () => Math.floor(Date.now() / 1000);
const clamp = (v: unknown, fallback: number, min: number, max: number) => {
  const n = Number(v);
  return Number.isFinite(n) && v !== undefined && v !== "" ? Math.min(max, Math.max(min, n)) : fallback;
};

// GET /api/moves?hours=168&minUsd=1000&limit=1000 → trades by scored traders, newest first
app.get("/api/moves", (req: Request, res: Response) => {
  const hours = clamp(req.query.hours, 168, 1, 720);
  res.json(getMoves(nowSec() - hours * 3600, clamp(req.query.minUsd, 0, 0, 1e9), clamp(req.query.limit, 1000, 1, 5000)));
});

// GET /api/analytics?hours=168 → where the money went
app.get("/api/analytics", (req: Request, res: Response) => {
  const hours = clamp(req.query.hours, 168, 1, 720);
  const since = nowSec() - hours * 3600;
  const flows = getFlows(since).map((f) => ({ ...f, net: f.buyUsd - f.sellUsd }));
  const byCategory = getFlowByCategory(since);
  res.json({
    hours,
    totals: {
      buyUsd:  byCategory.reduce((a, c) => a + c.buyUsd, 0),
      sellUsd: byCategory.reduce((a, c) => a + c.sellUsd, 0),
      trades:  byCategory.reduce((a, c) => a + c.trades, 0),
      markets: flows.length,
    },
    byCategory,
    inflows:  flows.filter((f) => f.net > 0).sort((a, b) => b.net - a.net).slice(0, 8),
    outflows: flows.filter((f) => f.net < 0).sort((a, b) => a.net - b.net).slice(0, 8),
    hourly:   getFlowByHour(since),
    activity: getActivityGrid(nowSec() - 30 * 86400), // always the full 30 days kept
  });
});

const PERIODS: Record<string, LeaderboardPeriod> = { day: "DAY", week: "WEEK", month: "MONTH", all: "ALL" };
const boards = new Map<string, { at: number; rows: (LeaderboardEntry & { score: number | null })[] }>();

// GET /api/leaderboard?period=month&category=overall&sort=pnl
app.get("/api/leaderboard", async (req: Request, res: Response) => {
  const period = PERIODS[String(req.query.period ?? "month")];
  const key = String(req.query.category ?? "overall");
  const category = key === "overall" ? "OVERALL" : MARKET_CONFIGS[key as MarketKey]?.category;
  const sort = req.query.sort === "volume" ? "VOLUME" : "PNL";
  if (!period || !category) {
    res.status(400).json({ error: "unknown period or category" });
    return;
  }
  const cacheKey = `${period}:${category}:${sort}`;
  const hit = boards.get(cacheKey);
  if (hit && Date.now() - hit.at < 5 * 60_000) {
    res.json(hit.rows);
    return;
  }
  try {
    const rows = (await fetchLeaderboard(100, category, period, sort)).map((r) => ({
      ...r,
      score: traderScores.get(r.proxyWallet)?.score ?? null, // only traders our pipeline has scored
    }));
    boards.set(cacheKey, { at: Date.now(), rows });
    res.json(rows);
  } catch (e) {
    if (hit) res.json(hit.rows); // stale beats nothing
    else res.status(502).json({ error: (e as Error).message });
  }
});

// ─── Trader profiles and market pages ─────────────────────────────────────────

// Five-minute memo per key; failures are not kept, so the next request retries
function memo<T>(ttlMs: number) {
  const hits = new Map<string, { at: number; value: Promise<T> }>();
  return (key: string, load: () => Promise<T>): Promise<T> => {
    const hit = hits.get(key);
    if (hit && Date.now() - hit.at < ttlMs) return hit.value;
    const value = load();
    hits.set(key, { at: Date.now(), value });
    value.catch(() => hits.delete(key));
    if (hits.size > 2000) hits.delete(hits.keys().next().value!); // bound memory: drop the oldest
    return value;
  };
}

const allSignals = () => [...latest.values()].flatMap((v) => v.signals);

const traderCache = memo<object>(5 * 60_000);

app.get("/api/traders/:wallet", async (req: Request, res: Response) => {
  const wallet = req.params.wallet.toLowerCase();
  if (!WALLET.test(wallet)) {
    res.status(400).json({ error: "wallet must be a 0x address" });
    return;
  }
  try {
    res.json(await traderCache(wallet, async () => {
      const [stats, positions, trades] = await Promise.all([
        fetchTraderStats(wallet),
        fetchPositions(wallet),
        fetchTrades(wallet),
      ]);
      const inSignals = allSignals().filter((s) => s.traders.some((t) => t.wallet.toLowerCase() === wallet));
      return {
        wallet,
        name: trades.find((t) => t.name)?.name ?? inSignals[0]?.traders.find((t) => t.wallet.toLowerCase() === wallet)?.username ?? null,
        score: traderScores.get(wallet) ?? null,
        ...stats,
        positions: positions
          .filter((p) => p.size > 0 && p.curPrice > 0 && p.curPrice < 1)
          .sort((a, b) => b.currentValue - a.currentValue)
          .map((p) => ({
            conditionId: p.conditionId, outcome: p.outcome, title: p.title, eventSlug: p.eventSlug, icon: p.icon,
            size: p.size, avgPrice: p.avgPrice, curPrice: p.curPrice, value: p.currentValue, pnl: p.cashPnl, endDate: p.endDate,
          })),
        trades,
        signals: inSignals.map((s) => ({ conditionId: s.conditionId, outcome: s.outcome, title: s.title, market: s.market, convictionScore: s.convictionScore })),
      };
    }));
  } catch (e) {
    res.status(502).json({ error: (e as Error).message });
  }
});

const marketCache = memo<object | null>(5 * 60_000);

app.get("/api/market/:conditionId", async (req: Request, res: Response) => {
  const conditionId = req.params.conditionId.toLowerCase();
  if (!/^0x[0-9a-f]{64}$/.test(conditionId)) {
    res.status(400).json({ error: "conditionId must be a 0x-prefixed 64-hex id" });
    return;
  }
  try {
    const detail = await marketCache(conditionId, () => fetchMarketDetail(conditionId));
    if (!detail) {
      res.status(404).json({ error: "market not found" });
      return;
    }
    res.json({
      ...detail,
      moves: getMovesForCondition(conditionId, 200),
      signals: allSignals()
        .filter((s) => s.conditionId === conditionId)
        .map((s) => ({ outcome: s.outcome, market: s.market, convictionScore: s.convictionScore, traders: s.traders })),
    });
  } catch (e) {
    res.status(502).json({ error: (e as Error).message });
  }
});

// Every signal ever flagged, with how it has done since
app.get("/api/track-record", (_req: Request, res: Response) => {
  res.json({
    ...summarize(tracked),
    signals: tracked.slice(0, 500).map((s) => ({ ...s, return: signalReturn(s) })),
  });
});

app.post("/api/waitlist", (req: Request, res: Response) => {
  const email = String(req.body?.email ?? "").trim().toLowerCase();
  if (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    res.status(400).json({ error: "invalid email" });
    return;
  }
  addToWaitlist(email);
  res.json({ ok: true });
});

app.get("/api/markets", (_req: Request, res: Response) => {
  res.json(MARKETS.map((key) => ({ key, label: MARKET_CONFIGS[key].label })));
});

app.listen(PORT, () => {
  console.log(`Signals API on :${PORT} — refresh every ${REFRESH_MINUTES} min, auth ${API_KEY ? "on" : "OFF (dev)"}`);
  refreshAll();
  // Check the wall clock every minute rather than one long interval: Node timers stop
  // counting while the machine sleeps, which left data a day stale on a laptop.
  setInterval(() => {
    if (Date.now() - lastStarted >= REFRESH_MINUTES * 60_000) refreshAll();
  }, 60_000);
});
