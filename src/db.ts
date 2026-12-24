import Database from "better-sqlite3";
import { randomBytes } from "crypto";
import { mkdirSync } from "fs";
import { join, dirname } from "path";
import { fileURLToPath } from "url";

const __dirname = dirname(fileURLToPath(import.meta.url));
// DATA_DIR env: point at the persistent disk in production
export const DATA_DIR = process.env.DATA_DIR ?? join(__dirname, "../data");
const DB_PATH    = join(DATA_DIR, "tracker.db");

mkdirSync(DATA_DIR, { recursive: true });

const db = new Database(DB_PATH);
db.pragma("journal_mode = WAL");
db.pragma("foreign_keys = ON");

// ─── Schema ───────────────────────────────────────────────────────────────────

db.exec(`
  CREATE TABLE IF NOT EXISTS trader_stats (
    wallet TEXT PRIMARY KEY,
    stats  TEXT    NOT NULL,
    at     INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS conviction_snapshots (
    id               INTEGER PRIMARY KEY AUTOINCREMENT,
    condition_id     TEXT    NOT NULL,
    outcome          TEXT    NOT NULL,
    title            TEXT,
    cur_price        REAL,
    trader_count     INTEGER NOT NULL,
    conviction_score REAL    NOT NULL,
    market           TEXT    NOT NULL,
    snapshotted_at   TEXT    NOT NULL DEFAULT (datetime('now'))
  );

  CREATE INDEX IF NOT EXISTS idx_snapshots_cid
    ON conviction_snapshots(condition_id, snapshotted_at);

  CREATE TABLE IF NOT EXISTS signal_outcomes (
    condition_id TEXT NOT NULL,
    outcome      TEXT NOT NULL,
    final_price  REAL NOT NULL,
    resolved_at  TEXT NOT NULL,
    PRIMARY KEY (condition_id, outcome)
  );

  -- latest market price of an open signal that has left the feed, so its return isn't frozen
  CREATE TABLE IF NOT EXISTS signal_prices (
    condition_id TEXT NOT NULL,
    outcome      TEXT NOT NULL,
    price        REAL NOT NULL,
    priced_at    TEXT NOT NULL,
    PRIMARY KEY (condition_id, outcome)
  );

  CREATE TABLE IF NOT EXISTS whale_moves (
    tx           TEXT    NOT NULL,
    wallet       TEXT    NOT NULL,
    condition_id TEXT    NOT NULL,
    outcome      TEXT    NOT NULL,
    side         TEXT    NOT NULL,
    size         REAL    NOT NULL,
    price        REAL    NOT NULL,
    usd          REAL    NOT NULL,
    ts           INTEGER NOT NULL,
    title        TEXT,
    event_slug   TEXT,
    icon         TEXT,
    username     TEXT,
    market       TEXT    NOT NULL,
    PRIMARY KEY (tx, wallet, condition_id, outcome, side, size, price)
  );

  CREATE INDEX IF NOT EXISTS idx_moves_ts ON whale_moves(ts);
  CREATE INDEX IF NOT EXISTS idx_moves_condition ON whale_moves(condition_id, ts);

  CREATE TABLE IF NOT EXISTS waitlist (
    email      TEXT PRIMARY KEY,
    created_at TEXT NOT NULL
  );

  -- Telegram alerts for Pro users (user_id = the website's user id; the website decides who is Pro)
  CREATE TABLE IF NOT EXISTS telegram_links (
    user_id     TEXT PRIMARY KEY,
    chat_id     INTEGER NOT NULL,
    linked_at   TEXT NOT NULL,
    new_signals INTEGER NOT NULL DEFAULT 1,
    exits       INTEGER NOT NULL DEFAULT 1,
    min_score   REAL    NOT NULL DEFAULT 2, -- new signals: only at this conviction score or more
    muted       TEXT    NOT NULL DEFAULT '' -- new signals: categories turned off, comma-separated
  );

  -- One-time codes behind the t.me/<bot>?start=<code> link on the account page
  CREATE TABLE IF NOT EXISTS telegram_codes (
    code       TEXT PRIMARY KEY,
    user_id    TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS follows (
    user_id    TEXT NOT NULL,
    wallet     TEXT NOT NULL,
    min_usd    REAL NOT NULL DEFAULT 1000,
    created_at TEXT NOT NULL,
    PRIMARY KEY (user_id, wallet)
  );

  -- Market sides a user tracks on their dashboard, with the price when they started
  CREATE TABLE IF NOT EXISTS market_follows (
    user_id      TEXT NOT NULL,
    condition_id TEXT NOT NULL,
    outcome      TEXT NOT NULL,
    start_price  REAL,
    created_at   TEXT NOT NULL,
    PRIMARY KEY (user_id, condition_id, outcome)
  );

  -- "Tell me when this side hits 60¢": one per tracked side, deleted once sent (above: 1 = when it rises to target)
  CREATE TABLE IF NOT EXISTS price_alerts (
    user_id      TEXT NOT NULL,
    condition_id TEXT NOT NULL,
    outcome      TEXT NOT NULL,
    target       REAL NOT NULL,
    above        INTEGER NOT NULL,
    PRIMARY KEY (user_id, condition_id, outcome)
  );

  -- Dashboard visits: last_load moves on every load, prev_visit only when a new visit starts
  CREATE TABLE IF NOT EXISTS dashboard_visits (
    user_id    TEXT PRIMARY KEY,
    last_load  INTEGER NOT NULL,
    prev_visit INTEGER
  );

  -- Every alert sent, so a restart or an overlapping window never sends one twice
  CREATE TABLE IF NOT EXISTS alerts_sent (
    user_id   TEXT    NOT NULL,
    event_key TEXT    NOT NULL,
    sent_at   INTEGER NOT NULL,
    PRIMARY KEY (user_id, event_key)
  );

  CREATE INDEX IF NOT EXISTS idx_alerts_sent_at ON alerts_sent(sent_at);
`);

// ─── Conviction Snapshots ─────────────────────────────────────────────────────

export function saveConvictionSnapshots(
  markets: { conditionId: string; outcome: string; title: string; curPrice: number; convictionScore: number; traders: unknown[] }[],
  market: string
): void {
  const stmt = db.prepare(`
    INSERT INTO conviction_snapshots
      (condition_id, outcome, title, cur_price, trader_count, conviction_score, market, snapshotted_at)
    VALUES (?,?,?,?,?,?,?,?)
  `);
  const now = new Date().toISOString();
  db.transaction((items: typeof markets) => {
    for (const m of items) {
      stmt.run(m.conditionId, m.outcome, m.title, m.curPrice, m.traders.length, m.convictionScore, market, now);
    }
  })(markets);
}

// ─── Track record ─────────────────────────────────────────────────────────────

export interface TrackedSignal {
  conditionId: string;
  outcome:     string;
  title:       string | null;
  market:      string;
  firstPrice:  number;        // price when the signal was first flagged
  firstAt:     string;
  firstScore:  number;
  lastPrice:   number;        // latest known price: the live price once it has left the feed
  lastAt:      string;        // the last time it was in the feed
  finalPrice:  number | null; // 1 won, 0 lost, null while unresolved
  resolvedAt:  string | null;
}

// One row per signal ever flagged: its first and latest snapshot, plus the outcome once known
export function getTrackedSignals(): TrackedSignal[] {
  return db.prepare(`
    SELECT f.condition_id AS conditionId, f.outcome, f.title, f.market,
           f.cur_price AS firstPrice, f.snapshotted_at AS firstAt, f.conviction_score AS firstScore,
           CASE WHEN p.priced_at > l.snapshotted_at THEN p.price ELSE l.cur_price END AS lastPrice,
           l.snapshotted_at AS lastAt,
           o.final_price AS finalPrice, o.resolved_at AS resolvedAt
    FROM (SELECT MIN(id) AS fid, MAX(id) AS lid FROM conviction_snapshots GROUP BY condition_id, outcome) g
    JOIN conviction_snapshots f ON f.id = g.fid
    JOIN conviction_snapshots l ON l.id = g.lid
    LEFT JOIN signal_outcomes o ON o.condition_id = f.condition_id AND o.outcome = f.outcome
    LEFT JOIN signal_prices p ON p.condition_id = f.condition_id AND p.outcome = f.outcome
    WHERE f.cur_price >= 0.05 -- rows saved before the pipeline's price floor existed
    ORDER BY f.snapshotted_at DESC
  `).all() as TrackedSignal[];
}

export function saveOutcome(conditionId: string, outcome: string, finalPrice: number): void {
  db.prepare(`
    INSERT OR IGNORE INTO signal_outcomes (condition_id, outcome, final_price, resolved_at) VALUES (?,?,?,?)
  `).run(conditionId, outcome, finalPrice, new Date().toISOString());
}

export function saveSignalPrice(conditionId: string, outcome: string, price: number): void {
  db.prepare(`
    INSERT INTO signal_prices (condition_id, outcome, price, priced_at) VALUES (?,?,?,?)
    ON CONFLICT (condition_id, outcome) DO UPDATE SET price = excluded.price, priced_at = excluded.priced_at
  `).run(conditionId, outcome, price, new Date().toISOString());
}

// ─── Whale moves: trades by the traders who passed scoring ────────────────────

export interface Move {
  tx: string; wallet: string; conditionId: string; outcome: string; side: "BUY" | "SELL";
  size: number; price: number; usd: number; ts: number;
  title: string | null; eventSlug: string | null; icon: string | null;
  username: string | null; market: string; // market = the leaderboard category the trader qualified in
}

const MOVE_RETENTION_DAYS = 30;

export function saveMoves(moves: Move[]): void {
  const ins = db.prepare(`
    INSERT OR IGNORE INTO whale_moves
      (tx, wallet, condition_id, outcome, side, size, price, usd, ts, title, event_slug, icon, username, market)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)
  `);
  db.transaction((rows: Move[]) => {
    for (const m of rows) {
      ins.run(m.tx, m.wallet, m.conditionId, m.outcome, m.side, m.size, m.price, m.usd, m.ts,
              m.title, m.eventSlug, m.icon, m.username, m.market);
    }
    db.prepare("DELETE FROM whale_moves WHERE ts < ?").run(Math.floor(Date.now() / 1000) - MOVE_RETENTION_DAYS * 86400);
  })(moves);
}

const MOVE_COLS = `tx, wallet, condition_id AS conditionId, outcome, side, size, price, usd, ts,
                   title, event_slug AS eventSlug, icon, username, market`;

export function getMoves(sinceTs: number, minUsd: number, limit: number): Move[] {
  return db.prepare(`
    SELECT ${MOVE_COLS} FROM whale_moves WHERE ts >= ? AND usd >= ? ORDER BY ts DESC LIMIT ?
  `).all(sinceTs, minUsd, limit) as Move[];
}

export function getMovesForCondition(conditionId: string, limit: number): Move[] {
  return db.prepare(`
    SELECT ${MOVE_COLS} FROM whale_moves WHERE condition_id = ? ORDER BY ts DESC LIMIT ?
  `).all(conditionId, limit) as Move[];
}

// Per signal: whales holding it at its earliest snapshot since `sinceIso` (its first one, if newer)
export function getTraderCountsSince(sinceIso: string): Map<string, number> {
  const rows = db.prepare(`
    SELECT condition_id AS c, outcome AS o, trader_count AS n FROM conviction_snapshots
    WHERE id IN (SELECT MIN(id) FROM conviction_snapshots WHERE snapshotted_at >= ? GROUP BY condition_id, outcome)
  `).all(sinceIso) as { c: string; o: string; n: number }[];
  return new Map(rows.map((r) => [`${r.c}::${r.o}`, r.n]));
}

const BUY  = "SUM(CASE WHEN side = 'BUY'  THEN usd ELSE 0 END)";
const SELL = "SUM(CASE WHEN side = 'SELL' THEN usd ELSE 0 END)";

export interface Flow {
  conditionId: string; outcome: string; title: string | null; eventSlug: string | null; icon: string | null;
  buyUsd: number; sellUsd: number; trades: number; traders: number;
}

// Money in and out of each market side
// untilTs: exclusive upper bound, so a delayed (Free) view can stop short of now
const END = Number.MAX_SAFE_INTEGER;

export function getFlows(sinceTs: number, untilTs = END): Flow[] {
  return db.prepare(`
    SELECT condition_id AS conditionId, outcome, MAX(title) AS title, MAX(event_slug) AS eventSlug, MAX(icon) AS icon,
           ${BUY} AS buyUsd, ${SELL} AS sellUsd, COUNT(*) AS trades, COUNT(DISTINCT wallet) AS traders
    FROM whale_moves WHERE ts >= ? AND ts < ? GROUP BY condition_id, outcome
  `).all(sinceTs, untilTs) as Flow[];
}

export function getFlowByCategory(sinceTs: number, untilTs = END) {
  return db.prepare(`
    SELECT market, ${BUY} AS buyUsd, ${SELL} AS sellUsd, COUNT(*) AS trades, COUNT(DISTINCT wallet) AS traders
    FROM whale_moves WHERE ts >= ? AND ts < ? GROUP BY market ORDER BY SUM(usd) DESC
  `).all(sinceTs, untilTs) as { market: string; buyUsd: number; sellUsd: number; trades: number; traders: number }[];
}

export function getFlowByHour(sinceTs: number, untilTs = END) {
  return db.prepare(`
    SELECT (ts / 3600) * 3600 AS t, ${BUY} AS buyUsd, ${SELL} AS sellUsd
    FROM whale_moves WHERE ts >= ? AND ts < ? GROUP BY t ORDER BY t
  `).all(sinceTs, untilTs) as { t: number; buyUsd: number; sellUsd: number }[];
}

// Trades by weekday (0 = Sunday) and hour, both UTC
export function getActivityGrid(sinceTs: number, untilTs = END) {
  return db.prepare(`
    SELECT CAST(strftime('%w', ts, 'unixepoch') AS INTEGER) AS dow,
           CAST(strftime('%H', ts, 'unixepoch') AS INTEGER) AS hour,
           COUNT(*) AS trades, SUM(usd) AS usd
    FROM whale_moves WHERE ts >= ? AND ts < ? GROUP BY dow, hour
  `).all(sinceTs, untilTs) as { dow: number; hour: number; trades: number; usd: number }[];
}

// Price of every signal at each recent snapshot, oldest first, for sparklines
export function getPriceHistory(sinceIso: string): Map<string, number[]> {
  const rows = db.prepare(`
    SELECT condition_id AS c, outcome AS o, cur_price AS p FROM conviction_snapshots
    WHERE snapshotted_at >= ? ORDER BY id
  `).all(sinceIso) as { c: string; o: string; p: number }[];
  const out = new Map<string, number[]>();
  for (const r of rows) {
    const key = `${r.c}::${r.o}`;
    const list = out.get(key) ?? out.set(key, []).get(key)!;
    list.push(r.p);
  }
  return out;
}

// ─── Waitlist ─────────────────────────────────────────────────────────────────

export function addToWaitlist(email: string): void {
  db.prepare("INSERT OR IGNORE INTO waitlist (email, created_at) VALUES (?,?)").run(email, new Date().toISOString());
}

// ─── Telegram alerts ──────────────────────────────────────────────────────────

const LINK_CODE_TTL_S = 3600;
export const MAX_FOLLOWS = 20;

export function createLinkCode(userId: string): string {
  const code = randomBytes(12).toString("base64url");
  const now = Math.floor(Date.now() / 1000);
  db.prepare("DELETE FROM telegram_codes WHERE user_id = ? OR created_at < ?").run(userId, now - LINK_CODE_TTL_S);
  db.prepare("INSERT INTO telegram_codes (code, user_id, created_at) VALUES (?,?,?)").run(code, userId, now);
  return code;
}

// Links the chat to the code's user (keeping their settings if they linked before); null if the code is bad or old
export function redeemLinkCode(code: string, chatId: number): string | null {
  const row = db.prepare("SELECT user_id AS userId FROM telegram_codes WHERE code = ? AND created_at >= ?")
    .get(code, Math.floor(Date.now() / 1000) - LINK_CODE_TTL_S) as { userId: string } | undefined;
  if (!row) return null;
  db.transaction(() => {
    db.prepare(`
      INSERT INTO telegram_links (user_id, chat_id, linked_at) VALUES (?,?,?)
      ON CONFLICT(user_id) DO UPDATE SET chat_id = excluded.chat_id, linked_at = excluded.linked_at
    `).run(row.userId, chatId, new Date().toISOString());
    db.prepare("DELETE FROM telegram_codes WHERE code = ?").run(code);
  })();
  return row.userId;
}

export interface AlertSettings { newSignals: boolean; exits: boolean; minScore: number; muted: string[] }
export interface AlertUser extends AlertSettings { userId: string; chatId: number }
export interface Follow { userId: string; wallet: string; minUsd: number }

export function getAlertUsers(): AlertUser[] {
  return (db.prepare(`
    SELECT user_id AS userId, chat_id AS chatId, new_signals AS newSignals, exits, min_score AS minScore, muted FROM telegram_links
  `).all() as { userId: string; chatId: number; newSignals: number; exits: number; minScore: number; muted: string }[])
    .map((r) => ({ ...r, newSignals: !!r.newSignals, exits: !!r.exits, muted: r.muted ? r.muted.split(",") : [] }));
}

export function getAlertSettings(userId: string) {
  const link = getAlertUsers().find((u) => u.userId === userId) ?? null;
  return {
    linked: !!link,
    newSignals: link?.newSignals ?? true,
    exits: link?.exits ?? true,
    minScore: link?.minScore ?? 2,
    muted: link?.muted ?? [],
    follows: getFollows(userId).map(({ wallet, minUsd }) => ({ wallet, minUsd })),
  };
}

export function setAlertSettings(userId: string, s: AlertSettings): void {
  db.prepare("UPDATE telegram_links SET new_signals = ?, exits = ?, min_score = ?, muted = ? WHERE user_id = ?")
    .run(+s.newSignals, +s.exits, s.minScore, s.muted.join(","), userId);
}

// Follows stay, so linking again (or resubscribing) brings them back
export function unlinkTelegram(by: { userId: string } | { chatId: number }): number {
  if ("userId" in by) {
    // an unused link code would let someone who stopped paying reconnect
    db.prepare("DELETE FROM telegram_codes WHERE user_id = ?").run(by.userId);
    return db.prepare("DELETE FROM telegram_links WHERE user_id = ?").run(by.userId).changes;
  }
  return db.prepare("DELETE FROM telegram_links WHERE chat_id = ?").run(by.chatId).changes;
}

// userId omitted: every follow of a linked user, for the alert worker
export function getFollows(userId?: string): Follow[] {
  return db.prepare(`
    SELECT f.user_id AS userId, f.wallet, f.min_usd AS minUsd FROM follows f
    ${userId ? "WHERE f.user_id = ?" : "JOIN telegram_links l ON l.user_id = f.user_id"}
    ORDER BY f.created_at
  `).all(...(userId ? [userId] : [])) as Follow[];
}

// max: the user's plan limit, which the website knows
export function addFollow(userId: string, wallet: string, minUsd: number, max = MAX_FOLLOWS): boolean {
  const count = (db.prepare("SELECT COUNT(*) AS n FROM follows WHERE user_id = ?").get(userId) as { n: number }).n;
  const exists = db.prepare("SELECT 1 FROM follows WHERE user_id = ? AND wallet = ?").get(userId, wallet);
  if (!exists && count >= max) return false;
  db.prepare(`
    INSERT INTO follows (user_id, wallet, min_usd, created_at) VALUES (?,?,?,?)
    ON CONFLICT(user_id, wallet) DO UPDATE SET min_usd = excluded.min_usd
  `).run(userId, wallet, minUsd, new Date().toISOString());
  return true;
}

export function removeFollow(userId: string, wallet: string): void {
  db.prepare("DELETE FROM follows WHERE user_id = ? AND wallet = ?").run(userId, wallet);
}

export interface MarketFollow { conditionId: string; outcome: string; startPrice: number | null; since: string }

export function getMarketFollows(userId: string): MarketFollow[] {
  return db.prepare(`
    SELECT condition_id AS conditionId, outcome, start_price AS startPrice, created_at AS since
    FROM market_follows WHERE user_id = ? ORDER BY created_at
  `).all(userId) as MarketFollow[];
}

// Tracking the same side again keeps the original starting price
export function addMarketFollow(userId: string, conditionId: string, outcome: string, startPrice: number | null, max = MAX_FOLLOWS): boolean {
  const mine = getMarketFollows(userId);
  if (mine.some((m) => m.conditionId === conditionId && m.outcome === outcome)) return true;
  if (mine.length >= max) return false;
  db.prepare("INSERT INTO market_follows (user_id, condition_id, outcome, start_price, created_at) VALUES (?,?,?,?,?)")
    .run(userId, conditionId, outcome, startPrice, new Date().toISOString());
  return true;
}

export function removeMarketFollow(userId: string, conditionId: string, outcome: string): void {
  db.prepare("DELETE FROM market_follows WHERE user_id = ? AND condition_id = ? AND outcome = ?").run(userId, conditionId, outcome);
  removePriceAlert(userId, conditionId, outcome);
}

export interface PriceAlert { userId: string; conditionId: string; outcome: string; target: number; above: boolean }

// userId omitted: every alert of a linked user, for the alert worker
export function getPriceAlerts(userId?: string): PriceAlert[] {
  return (db.prepare(`
    SELECT p.user_id AS userId, p.condition_id AS conditionId, p.outcome, p.target, p.above FROM price_alerts p
    ${userId ? "WHERE p.user_id = ?" : "JOIN telegram_links l ON l.user_id = p.user_id"}
  `).all(...(userId ? [userId] : [])) as (Omit<PriceAlert, "above"> & { above: number })[]).map((p) => ({ ...p, above: !!p.above }));
}

// Only on a side the user tracks, so the follow limit also bounds alerts
export function setPriceAlert(a: PriceAlert): boolean {
  return db.prepare(`
    INSERT OR REPLACE INTO price_alerts (user_id, condition_id, outcome, target, above)
    SELECT user_id, condition_id, outcome, ?, ? FROM market_follows WHERE user_id = ? AND condition_id = ? AND outcome = ?
  `).run(a.target, +a.above, a.userId, a.conditionId, a.outcome).changes > 0;
}

export function removePriceAlert(userId: string, conditionId: string, outcome: string): void {
  db.prepare("DELETE FROM price_alerts WHERE user_id = ? AND condition_id = ? AND outcome = ?").run(userId, conditionId, outcome);
}

const VISIT_GAP_S = 30 * 60; // loads closer together than this are one visit

// Records a dashboard load; returns when the previous visit ended (unix seconds), null on the first
export function recordVisit(userId: string, now = Math.floor(Date.now() / 1000)): number | null {
  const row = db.prepare("SELECT last_load AS last, prev_visit AS prev FROM dashboard_visits WHERE user_id = ?")
    .get(userId) as { last: number; prev: number | null } | undefined;
  const prev = !row ? null : now - row.last > VISIT_GAP_S ? row.last : row.prev;
  db.prepare("INSERT OR REPLACE INTO dashboard_visits (user_id, last_load, prev_visit) VALUES (?,?,?)").run(userId, now, prev);
  return prev;
}

// True the first time an alert is claimed for a user, false ever after (rows kept 14 days)
export function claimAlert(userId: string, eventKey: string): boolean {
  const now = Math.floor(Date.now() / 1000);
  db.prepare("DELETE FROM alerts_sent WHERE sent_at < ?").run(now - 14 * 86400);
  return db.prepare("INSERT OR IGNORE INTO alerts_sent (user_id, event_key, sent_at) VALUES (?,?,?)")
    .run(userId, eventKey, now).changes > 0;
}

// Account deleted on the website: every row tied to the user goes
export function deleteUserData(userId: string): void {
  db.transaction(() => {
    for (const table of ["telegram_links", "telegram_codes", "follows", "market_follows", "price_alerts", "dashboard_visits", "alerts_sent"]) {
      db.prepare(`DELETE FROM ${table} WHERE user_id = ?`).run(userId);
    }
  })();
}

// ─── Trader stats (win rate etc.), kept so a restart doesn't blank the leaderboard ──

export function saveTraderStats(wallet: string, stats: object, at: number): void {
  db.prepare("INSERT OR REPLACE INTO trader_stats (wallet, stats, at) VALUES (?, ?, ?)").run(wallet, JSON.stringify(stats), at);
}

export function loadTraderStats(): { wallet: string; stats: string; at: number }[] {
  return db.prepare("SELECT wallet, stats, at FROM trader_stats").all() as { wallet: string; stats: string; at: number }[];
}
