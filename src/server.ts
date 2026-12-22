import "dotenv/config";
import express, { type Request, type Response, type NextFunction } from "express";
import { createServer } from "http";
import { readFileSync, statSync } from "fs";
import { join } from "path";
import { timingSafeEqual } from "crypto";
import { runPipeline, bestScore, MARKET_CONFIGS, type MarketKey, type Signal } from "./main.js";
import {
  fetchPositionsByWallet, fetchPositions, fetchTrades, fetchTraderStats, fetchMarketDetail, fetchMarketQuote, fetchPortfolioValue, type ClosedPosition,
} from "./polymarket/positions.js";
import {
  getConvictionHistory, getWatchlist, addToWatchlist, removeFromWatchlist, DATA_DIR,
  getTrackedSignals, addToWaitlist, positionState,
  getMoves, getFlows, getFlowByCategory, getFlowByHour, getActivityGrid, getPriceHistory,
  getMovesForCondition, getTraderCountsSince, createApiKey, listApiKeys, revokeApiKeys, useApiKey, deleteUserData,
  createLinkCode, redeemLinkCode, getAlertSettings, setAlertSettings, unlinkTelegram, addFollow, removeFollow, MAX_FOLLOWS,
  getFollows, getMarketFollows, addMarketFollow, removeMarketFollow, getPriceAlerts, setPriceAlert, removePriceAlert, recordVisit,
} from "./db.js";
import { fetchCheckedLeaderboard, type LeaderboardEntry, type LeaderboardPeriod } from "./polymarket/leaderboard.js";
import { resolveOutcomes, signalReturn, summarize } from "./signals/track-record.js";
import { enrichSignals } from "./signals/signals.js";
import { recordStats, startStatsWorker, tradeStats, wantStats } from "./signals/trader-stats.js";
import { kalshiFor, syncKalshi, wantKalshi } from "./signals/kalshi.js";
import { alertAfterRefresh, alertFollows, alertPrices } from "./alerts/alerts.js";
import { botUsername, startTelegramBot, telegramEnabled } from "./alerts/telegram.js";
import { healthStatus } from "./utils/health.js";
import { memo, missBudget, Busy } from "./utils/fetch.js";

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
if (process.env.NODE_ENV === "production" && !process.env.DATA_DIR) {
  console.error("DATA_DIR must be set in production (point it at the persistent volume, e.g. /data)");
  process.exit(1);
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

// Track record and signals with their history and 24h badges. All of it changes only when a refresh
// writes snapshots, moves or outcomes, so build it then instead of on every request.
// The 24h windows are therefore up to one refresh interval old.
let tracked = getTrackedSignals();
let enriched = new Map<MarketKey, ReturnType<typeof enrichSignals>>();

function rebuild(): void {
  tracked = getTrackedSignals();
  const dayAgo = Date.now() - 86_400_000;
  const ctx = {
    tracked,
    prices:       getPriceHistory(new Date(Date.now() - 3 * 86_400_000).toISOString()),
    countsBefore: getTraderCountsSince(new Date(dayAgo).toISOString()),
    moves:        getMoves(Math.floor(dayAgo / 1000), 0, 50_000),
  };
  enriched = new Map([...latest].map(([m, v]) => [m, enrichSignals(v.signals, ctx)]));
}
rebuild();

let refreshing = false;
let lastStarted = 0;
async function refreshAll(): Promise<void> {
  if (refreshing) return; // a slow run must not overlap the next tick
  refreshing = true;
  lastStarted = Date.now();
  const before = new Set(allSignals().map((s) => `${s.conditionId}::${s.outcome}`)); // to spot new signals for alerts
  try {
    const closedCache = new Map<string, Promise<ClosedPosition[] | null>>(); // one closed-positions fetch per trader per refresh
    for (const market of MARKETS) {
      try {
        const signals = await runPipeline(market, TRADER_LIMIT, closedCache);
        latest.set(market, { updatedAt: new Date().toISOString(), signals });
        rebuild();
      } catch (e) {
        console.error(`[refresh] ${market} failed, keeping previous signals:`, (e as Error).message);
      }
    }
    // the refresh already fetched closed positions for every scored trader: keep them as win-rate stats
    for (const [wallet, pending] of closedCache) {
      const closed = await pending;
      if (closed) recordStats(wallet, closed);
    }
    try {
      const n = await resolveOutcomes(new Set(allSignals().map((s) => `${s.conditionId}::${s.outcome}`)));
      if (n) console.log(`[track-record] ${n} signal(s) resolved`);
      rebuild();
    } catch (e) {
      console.error("[track-record] resolution check failed:", (e as Error).message);
    }
    void syncKalshi(allSignals()); // in the background: it has its own guard and logs its own errors
    // exits: sells from the hour before this refresh began (moves include each whale's last 50 trades, old ones too)
    alertAfterRefresh(before, allSignals(), getMoves(Math.floor(lastStarted / 1000) - 3600, 0, 5000))
      .catch((e) => console.error("[alerts] refresh alerts failed:", (e as Error).message));
  } catch (e) {
    console.error("[refresh] run failed:", (e as Error).message); // must not crash the server; next tick retries
  } finally {
    refreshing = false;
  }
}

// ─── HTTP ─────────────────────────────────────────────────────────────────────

const app = express();
app.disable("x-powered-by");
if (process.env.NODE_ENV === "production") app.set("trust proxy", 1); // one proxy hop (Fly/Railway), so req.ip is the client
app.use(express.json());

const startedAt = Date.now();
app.get("/health", (_req: Request, res: Response) => {
  const h = healthStatus([...latest.values()].map((v) => v.updatedAt), startedAt, REFRESH_MINUTES);
  res.status(h.ok ? 200 : 503).json({
    ok: h.ok, lastRefresh: h.lastRefresh, refreshing,
    updatedAt: Object.fromEntries([...latest].map(([m, v]) => [m, v.updatedAt])),
  });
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
// Also served to paying API customers as /v1/signals
function signalsHandler(req: Request, res: Response) {
  const market = req.query.market as MarketKey | undefined;
  if (market !== undefined && !MARKETS.includes(market)) {
    res.status(400).json({ error: `unknown market, expected one of: ${MARKETS.join(", ")}` });
    return;
  }
  const picked = market ? [market] : MARKETS;
  const seen = new Set<string>(); // politics/elections share a leaderboard, so markets can repeat
  const signals = picked
    .flatMap((m) => enriched.get(m) ?? [])
    .sort((a, b) => (b.convictionScore ?? 0) - (a.convictionScore ?? 0))
    .filter((s) => {
      const key = `${s.conditionId}::${s.outcome}`;
      return !seen.has(key) && seen.add(key);
    })
    .map((s) => ({ ...s, kalshi: kalshiFor(s) }));
  res.json({
    updatedAt: Object.fromEntries(picked.map((m) => [m, latest.get(m)?.updatedAt ?? null])),
    signals,
  });
}
app.get("/api/signals", signalsHandler);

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

// GET /api/analytics?hours=168&delayHours=4 → where the money went, in the window ending delayHours ago
app.get("/api/analytics", (req: Request, res: Response) => {
  const hours = clamp(req.query.hours, 168, 1, 720);
  const until = nowSec() - clamp(req.query.delayHours, 0, 0, 24) * 3600;
  const since = until - hours * 3600;
  const flows = getFlows(since, until).map((f) => ({ ...f, net: f.buyUsd - f.sellUsd }));
  const byCategory = getFlowByCategory(since, until);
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
    hourly:   getFlowByHour(since, until),
    activity: getActivityGrid(until - 30 * 86400, until), // always the full 30 days kept
  });
});

const PERIODS: Record<string, LeaderboardPeriod> = { day: "DAY", week: "WEEK", month: "MONTH", all: "ALL" };
const boards = new Map<string, { at: number; rows: LeaderboardEntry[] }>();

const boardLoads = new Map<string, Promise<LeaderboardEntry[]>>(); // one load per board at a time

function loadBoard(key: string, category: Parameters<typeof fetchCheckedLeaderboard>[1], period: LeaderboardPeriod, sort: "PNL" | "VOLUME") {
  let load = boardLoads.get(key);
  if (!load) {
    load = fetchCheckedLeaderboard(100, category, period, sort)
      .then((rows) => { boards.set(key, { at: Date.now(), rows }); return rows; })
      .finally(() => boardLoads.delete(key));
    boardLoads.set(key, load);
  }
  return load;
}

// Win rate and wins vs losses from each trader's recent closed positions, plus our quality score for
// traders the signal pipeline has scored (null for the rest). Attached on every response, not cached
// with the board, so traders fill in as the background worker and refreshes reach them.
const withStats = (rows: LeaderboardEntry[]) => {
  wantStats(rows.map((r) => r.proxyWallet));
  return rows.map((r) => ({ ...r, stats: tradeStats(r.proxyWallet), score: bestScore(r.proxyWallet)?.score ?? null }));
};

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
  try {
    // checking profits takes several seconds, so an old board is served while the new one loads
    const loading = hit && Date.now() - hit.at < 5 * 60_000 ? null : loadBoard(cacheKey, category, period, sort);
    if (hit) loading?.catch((e) => console.warn("[leaderboard] reload failed:", (e as Error).message));
    res.json(withStats(hit?.rows ?? await loading!));
  } catch (e) {
    res.status(502).json({ error: (e as Error).message });
  }
});

// ─── Trader profiles and market pages ─────────────────────────────────────────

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
        score: bestScore(wallet),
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
    res.status(e instanceof Busy ? 429 : 502).json({ error: (e as Error).message });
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
    res.status(e instanceof Busy ? 429 : 502).json({ error: (e as Error).message });
  }
});

// Every signal ever flagged, with how it has done since. Also /v1/track-record for API customers.
function trackRecordHandler(_req: Request, res: Response) {
  res.json({
    ...summarize(tracked),
    signals: tracked.slice(0, 500).map((s) => ({ ...s, return: signalReturn(s) })),
  });
}
app.get("/api/track-record", trackRecordHandler);

// ─── Paid API keys: managed by the website's server, which checks the user's plan ─

const USER_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i; // Supabase user ids are UUIDs
const MAX_KEYS_PER_USER = 3;

const userIdOf = (req: Request, res: Response): string | null => {
  const id = String(req.query.userId ?? req.body?.userId ?? "");
  if (USER_ID.test(id)) return id;
  res.status(400).json({ error: "userId must be a UUID" });
  return null;
};

app.get("/api/keys", (req: Request, res: Response) => {
  const userId = userIdOf(req, res);
  if (userId) res.json(listApiKeys(userId));
});

// The response holds the new key: the only time it is ever shown
app.post("/api/keys", (req: Request, res: Response) => {
  const userId = userIdOf(req, res);
  if (!userId) return;
  if (listApiKeys(userId).length >= MAX_KEYS_PER_USER) {
    res.status(409).json({ error: `at most ${MAX_KEYS_PER_USER} keys; revoke one first` });
    return;
  }
  res.json(createApiKey(userId));
});

// DELETE /api/keys?userId=…&prefix=pw_xxxxxxx → one key; without prefix → every key the user holds
app.delete("/api/keys", (req: Request, res: Response) => {
  const userId = userIdOf(req, res);
  if (userId) res.json({ revoked: revokeApiKeys(userId, req.query.prefix ? String(req.query.prefix) : undefined) });
});

// ─── Telegram alerts: managed by the website's server, which checks the user is Pro ─

const SITE_URL = (process.env.SITE_URL ?? "").replace(/\/$/, "");

app.get("/api/alerts", (req: Request, res: Response) => {
  const userId = userIdOf(req, res);
  if (userId) res.json({ enabled: telegramEnabled, ...getAlertSettings(userId) });
});

// A one-time link that opens the bot; pressing Start in Telegram links the chat to this user
app.post("/api/alerts/link", async (req: Request, res: Response) => {
  const userId = userIdOf(req, res);
  if (!userId) return;
  if (!telegramEnabled) {
    res.status(503).json({ error: "Telegram alerts are not configured" });
    return;
  }
  try {
    res.json({ url: `https://t.me/${await botUsername()}?start=${createLinkCode(userId)}` });
  } catch (e) {
    res.status(502).json({ error: (e as Error).message });
  }
});

app.post("/api/alerts/settings", (req: Request, res: Response) => {
  const userId = userIdOf(req, res);
  if (!userId) return;
  setAlertSettings(userId, req.body?.newSignals === true, req.body?.exits === true);
  res.json(getAlertSettings(userId));
});

const maxFollows = (v: unknown) => clamp(v, MAX_FOLLOWS, 1, MAX_FOLLOWS); // the user's plan limit, sent by the website

app.post("/api/alerts/follows", (req: Request, res: Response) => {
  const userId = userIdOf(req, res);
  if (!userId) return;
  const wallet = String(req.body?.wallet ?? "").toLowerCase();
  if (!WALLET.test(wallet)) {
    res.status(400).json({ error: "wallet must be a 0x address" });
    return;
  }
  const max = maxFollows(req.body?.max);
  if (!addFollow(userId, wallet, clamp(req.body?.minUsd, 1000, 0, 1e9), max)) {
    res.status(409).json({ error: `at most ${max} follows` });
    return;
  }
  res.json(getAlertSettings(userId));
});

app.delete("/api/alerts/follows", (req: Request, res: Response) => {
  const userId = userIdOf(req, res);
  if (!userId) return;
  removeFollow(userId, String(req.query.wallet ?? "").toLowerCase());
  res.json(getAlertSettings(userId));
});

// Stops alerts (the user disconnected, or is no longer Pro); follows are kept for if they come back
app.delete("/api/alerts", (req: Request, res: Response) => {
  const userId = userIdOf(req, res);
  if (userId) res.json({ unlinked: unlinkTelegram({ userId }) });
});

// The user deleted their account: forget everything stored for them
app.delete("/api/users", (req: Request, res: Response) => {
  const userId = userIdOf(req, res);
  if (!userId) return;
  deleteUserData(userId);
  res.json({ deleted: true });
});

// ─── Dashboard: the traders and market sides a user follows (any plan) ─────────

app.get("/api/follows", (req: Request, res: Response) => {
  const userId = userIdOf(req, res);
  if (!userId) return;
  res.json({ traders: getFollows(userId).map((f) => f.wallet), markets: getMarketFollows(userId).map(({ conditionId, outcome }) => ({ conditionId, outcome })) });
});

// Its own budget, so dashboards and the public pages can't starve each other
const dashboardBudget = missBudget(120);
const followedTrader = memo<object>(2 * 60_000, 500, dashboardBudget);
const marketQuote = memo<Awaited<ReturnType<typeof fetchMarketQuote>>>(2 * 60_000, 500, dashboardBudget);
const quoteOf = (conditionId: string, outcome: string) =>
  marketQuote(`${conditionId}:${outcome}`, () => fetchMarketQuote(conditionId, outcome));

// GET /api/dashboard?userId=…&max=5 → each follow with live data; `data` is null for one that couldn't be loaded
app.get("/api/dashboard", async (req: Request, res: Response) => {
  const userId = userIdOf(req, res);
  if (!userId) return;
  const alerts = getPriceAlerts(userId);
  const max = maxFollows(req.query.max); // after a downgrade the extra follows are kept, not shown
  const [traders, markets] = await Promise.all([
    Promise.all(getFollows(userId).slice(0, max).map(async ({ wallet }) => ({
      wallet,
      score: bestScore(wallet)?.score ?? null,
      winRate: tradeStats(wallet)?.winRate ?? null,
      data: await followedTrader(wallet, async () => {
        const [value, stats, trades] = await Promise.all([fetchPortfolioValue(wallet), fetchTraderStats(wallet), fetchTrades(wallet)]);
        return {
          name: trades.find((t) => t.name)?.name ?? null,
          value,
          pnl30d: stats.pnl.length > 1 ? stats.pnl.at(-1)!.v - stats.pnl[0].v : null,
          trades,
        };
      }).catch(() => null),
    }))),
    Promise.all(getMarketFollows(userId).slice(0, max).map(async (m) => {
      const moves = getMovesForCondition(m.conditionId, 50);
      const data = await quoteOf(m.conditionId, m.outcome).catch(() => null);
      if (data?.title && !data.closed) wantKalshi({ conditionId: m.conditionId, outcome: m.outcome, title: data.title });
      const alert = alerts.find((a) => a.conditionId === m.conditionId && a.outcome === m.outcome);
      return {
        ...m,
        icon: moves.find((x) => x.icon)?.icon ?? allSignals().find((s) => s.conditionId === m.conditionId)?.icon ?? null,
        moves,
        data,
        kalshi: kalshiFor(m),
        alert: alert ? { target: alert.target, above: alert.above } : null,
      };
    })),
  ]);
  wantStats(traders.map((t) => t.wallet));
  res.json({ traders, markets, lastVisit: recordVisit(userId), telegram: { enabled: telegramEnabled, linked: getAlertSettings(userId).linked } });
});

app.post("/api/follows/markets", async (req: Request, res: Response) => {
  const userId = userIdOf(req, res);
  if (!userId) return;
  const conditionId = String(req.body?.conditionId ?? "").toLowerCase();
  const outcome = String(req.body?.outcome ?? "");
  if (!/^0x[0-9a-f]{64}$/.test(conditionId)) {
    res.status(400).json({ error: "conditionId must be a 0x-prefixed 64-hex id" });
    return;
  }
  try {
    const quote = await quoteOf(conditionId, outcome);
    if (!quote) {
      res.status(404).json({ error: "no such market or outcome" });
      return;
    }
    const max = maxFollows(req.body?.max);
    if (!addMarketFollow(userId, conditionId, outcome, quote.finalPrice ?? quote.price, max)) {
      res.status(409).json({ error: `at most ${max} markets` });
      return;
    }
    res.json({ ok: true });
  } catch (e) {
    res.status(e instanceof Busy ? 429 : 502).json({ error: (e as Error).message });
  }
});

app.delete("/api/follows/markets", (req: Request, res: Response) => {
  const userId = userIdOf(req, res);
  if (!userId) return;
  removeMarketFollow(userId, String(req.query.conditionId ?? "").toLowerCase(), String(req.query.outcome ?? ""));
  res.json({ ok: true });
});

// POST { userId, conditionId, outcome, target: 0.6 } → one Telegram message when the side gets there; target null removes it
app.post("/api/follows/markets/alert", async (req: Request, res: Response) => {
  const userId = userIdOf(req, res);
  if (!userId) return;
  const conditionId = String(req.body?.conditionId ?? "").toLowerCase();
  const outcome = String(req.body?.outcome ?? "");
  const target = req.body?.target;
  if (target === null) {
    removePriceAlert(userId, conditionId, outcome);
    res.json({ ok: true });
    return;
  }
  if (typeof target !== "number" || !(target > 0 && target < 1)) {
    res.status(400).json({ error: "target must be a price between 0 and 1" });
    return;
  }
  if (!getMarketFollows(userId).some((m) => m.conditionId === conditionId && m.outcome === outcome)) {
    res.status(404).json({ error: "not a tracked market" });
    return;
  }
  try {
    const quote = await quoteOf(conditionId, outcome);
    if (quote?.price == null || quote.closed || quote.finalPrice != null || Math.round(quote.price * 100) === Math.round(target * 100)) {
      res.status(409).json({ error: "the market is closed or already at that price" });
      return;
    }
    setPriceAlert({ userId, conditionId, outcome, target, above: target > quote.price });
    res.json({ ok: true });
  } catch (e) {
    res.status(e instanceof Busy ? 429 : 502).json({ error: (e as Error).message });
  }
});

// What the bot says back. /start <code> comes from the account page's link.
function botReply(text: string, chatId: number): string {
  const site = SITE_URL || "the website";
  const [command, arg] = text.split(/\s+/);
  if (command === "/start" && arg) {
    return redeemLinkCode(arg, chatId)
      ? "✅ Connected. Alerts for new signals, whale exits and whales you follow will arrive here. Change them on your account page. Send /stop to turn them off."
      : `That link has expired. Open your account page on ${site} and press Connect Telegram again.`;
  }
  if (command === "/stop") {
    return unlinkTelegram({ chatId })
      ? "Alerts stopped. Reconnect from your account page any time."
      : "This chat isn't connected to an account.";
  }
  return `I send Pro alerts from ${site}. To connect, open your account page there and press Connect Telegram. /stop turns alerts off.`;
}

// ─── Paid API (/v1): each customer's own key, rate limited per key ────────────

const V1_PER_MINUTE = 60;
// shortcut: in memory, so a restart resets every key's minute; move to SQLite if customers abuse restarts
const windows = new Map<string, { start: number; count: number }>();

// Per IP, before the key check, so guessing keys is throttled. Counts only failures.
// shortcut: in memory and single instance; use a shared store if scaled out
const badKeys = new Map<string, { start: number; count: number }>();
const BAD_KEYS_PER_MINUTE = 20;

const v1 = express.Router();
v1.use((req: Request, res: Response, next: NextFunction) => {
  const ip = req.ip ?? "?", t = Date.now();
  let b = badKeys.get(ip);
  if (!b || t - b.start >= 60_000) {
    if (badKeys.size > 10_000) badKeys.clear(); // bound memory
    badKeys.set(ip, (b = { start: t, count: 0 }));
  }
  if (b.count >= BAD_KEYS_PER_MINUTE) {
    res.setHeader("Retry-After", String(Math.ceil((b.start + 60_000 - t) / 1000)));
    res.status(429).json({ error: "too many invalid keys" });
    return;
  }
  const bearer = /^Bearer\s+(\S+)$/i.exec(String(req.headers.authorization ?? ""))?.[1];
  const key = bearer ?? String(req.headers["x-api-key"] ?? "");
  const hash = key ? useApiKey(key) : null;
  if (!hash) {
    b.count++;
    res.status(401).json({ error: "missing or invalid API key: send it as 'Authorization: Bearer <key>'" });
    return;
  }
  const now = Date.now();
  let w = windows.get(hash);
  if (!w || now - w.start >= 60_000) windows.set(hash, (w = { start: now, count: 0 }));
  if (++w.count > V1_PER_MINUTE) {
    res.setHeader("Retry-After", String(Math.ceil((w.start + 60_000 - now) / 1000)));
    res.status(429).json({ error: `rate limit: ${V1_PER_MINUTE} requests per minute` });
    return;
  }
  res.setHeader("X-RateLimit-Limit", String(V1_PER_MINUTE));
  res.setHeader("X-RateLimit-Remaining", String(V1_PER_MINUTE - w.count));
  next();
});
v1.get("/signals", signalsHandler);
v1.get("/track-record", trackRecordHandler);
app.use("/v1", v1);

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

app.use((_req: Request, res: Response) => { res.status(404).json({ error: "not found" }); });

// Bad JSON bodies and other thrown errors: answer JSON, never Express's HTML page with a stack trace
app.use((err: { status?: number }, _req: Request, res: Response, _next: NextFunction) => {
  res.status(err.status && err.status < 500 ? err.status : 500).json({ error: err.status && err.status < 500 ? "bad request" : "server error" });
});

process.on("unhandledRejection", (e) => console.error("[unhandled]", e));

// Without a key (local development) only this machine can connect
const server = createServer(app).listen({ port: PORT, host: API_KEY ? undefined : "127.0.0.1" }, () => {
  console.log(`Signals API on :${PORT} — refresh every ${REFRESH_MINUTES} min, auth ${API_KEY ? "on" : "OFF (dev)"}`);
  void syncKalshi(allSignals()); // last run's signals, so Kalshi prices show before the first refresh ends
  refreshAll();
  startStatsWorker();
  startTelegramBot(botReply);
  setInterval(() => { void alertFollows(); void alertPrices(); }, 2 * 60_000);
  loadBoard("MONTH:OVERALL:PNL", "OVERALL", "MONTH", "PNL").catch(() => {}); // the first board people open
  // Check the wall clock every minute rather than one long interval: Node timers stop
  // counting while the machine sleeps, which left data a day stale on a laptop.
  setInterval(() => {
    if (Date.now() - lastStarted >= REFRESH_MINUTES * 60_000) refreshAll();
  }, 60_000);
});

// Hosts send SIGTERM on deploy: stop taking requests, then exit
process.on("SIGTERM", () => server.close(() => process.exit(0)));
