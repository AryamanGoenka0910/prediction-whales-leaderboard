import Database from "better-sqlite3";
import { existsSync, mkdirSync, readFileSync } from "fs";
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
  CREATE TABLE IF NOT EXISTS watchlist (
    condition_id  TEXT PRIMARY KEY,
    wallet        TEXT NOT NULL,
    username      TEXT,
    title         TEXT,
    outcome       TEXT NOT NULL,
    entry_price   REAL NOT NULL,
    size_at_flag  REAL NOT NULL,
    flagged_at    TEXT NOT NULL,
    market_file   TEXT NOT NULL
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

  CREATE TABLE IF NOT EXISTS position_history (
    id           INTEGER PRIMARY KEY AUTOINCREMENT,
    condition_id TEXT NOT NULL,
    wallet       TEXT NOT NULL,
    cur_price    REAL,
    cur_size     REAL,
    state        TEXT,
    recorded_at  TEXT NOT NULL DEFAULT (datetime('now'))
  );

  CREATE INDEX IF NOT EXISTS idx_history_cid
    ON position_history(condition_id, recorded_at);

  CREATE TABLE IF NOT EXISTS signal_outcomes (
    condition_id TEXT NOT NULL,
    outcome      TEXT NOT NULL,
    final_price  REAL NOT NULL,
    resolved_at  TEXT NOT NULL,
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

  CREATE TABLE IF NOT EXISTS waitlist (
    email      TEXT PRIMARY KEY,
    created_at TEXT NOT NULL
  );
`);

// ─── One-time migration from watchlist.json ───────────────────────────────────

const rowCount = (db.prepare("SELECT COUNT(*) as n FROM watchlist").get() as { n: number }).n;
if (rowCount === 0) {
  const legacyPath = join(DATA_DIR, "watchlist.json");
  if (existsSync(legacyPath)) {
    try {
      const items = JSON.parse(readFileSync(legacyPath, "utf-8")) as Record<string, unknown>[];
      const ins = db.prepare(`
        INSERT OR IGNORE INTO watchlist
          (condition_id, wallet, username, title, outcome, entry_price, size_at_flag, flagged_at, market_file)
        VALUES (?,?,?,?,?,?,?,?,?)
      `);
      db.transaction((rows: typeof items) => {
        for (const r of rows) {
          ins.run(
            r["conditionId"], r["wallet"], r["username"] ?? null, r["title"] ?? null,
            r["outcome"], r["entryPrice"], r["sizeAtFlag"], r["flaggedAt"], r["marketFile"] ?? "unknown"
          );
        }
      })(items);
      console.log(`[db] Migrated ${items.length} entries from watchlist.json`);
    } catch (e) {
      console.warn("[db] watchlist.json migration failed:", (e as Error).message);
    }
  }
}

// ─── Watchlist ────────────────────────────────────────────────────────────────

export interface WatchEntry {
  conditionId: string;
  wallet:      string;
  username:    string | null;
  title:       string | null;
  outcome:     string;
  entryPrice:  number;
  sizeAtFlag:  number;
  flaggedAt:   string;
  marketFile:  string;
}

export function getWatchlist(): WatchEntry[] {
  return (db.prepare("SELECT * FROM watchlist").all() as Record<string, unknown>[]).map(r => ({
    conditionId: r["condition_id"] as string,
    wallet:      r["wallet"]       as string,
    username:    (r["username"]    as string | null) ?? null,
    title:       (r["title"]       as string | null) ?? null,
    outcome:     r["outcome"]      as string,
    entryPrice:  r["entry_price"]  as number,
    sizeAtFlag:  r["size_at_flag"] as number,
    flaggedAt:   r["flagged_at"]   as string,
    marketFile:  r["market_file"]  as string,
  }));
}

export function addToWatchlist(entry: WatchEntry): boolean {
  const exists = db.prepare("SELECT 1 FROM watchlist WHERE condition_id = ?").get(entry.conditionId);
  if (exists) return false;
  db.prepare(`
    INSERT INTO watchlist
      (condition_id, wallet, username, title, outcome, entry_price, size_at_flag, flagged_at, market_file)
    VALUES (?,?,?,?,?,?,?,?,?)
  `).run(
    entry.conditionId, entry.wallet, entry.username, entry.title,
    entry.outcome, entry.entryPrice, entry.sizeAtFlag, entry.flaggedAt, entry.marketFile
  );
  return true;
}

export function removeFromWatchlist(conditionId: string): void {
  db.prepare("DELETE FROM watchlist WHERE condition_id = ?").run(conditionId);
}

// ─── Conviction Snapshots ─────────────────────────────────────────────────────

export interface ConvictionSnapshot {
  conditionId:     string;
  outcome:         string;
  title:           string | null;
  curPrice:        number;
  traderCount:     number;
  convictionScore: number;
  market:          string;
  snapshottedAt:   string;
}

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

export function getConvictionHistory(conditionId: string): ConvictionSnapshot[] {
  return (
    db.prepare(`
      SELECT * FROM conviction_snapshots
      WHERE condition_id = ?
      ORDER BY snapshotted_at DESC
      LIMIT 100
    `).all(conditionId) as Record<string, unknown>[]
  ).map(r => ({
    conditionId:     r["condition_id"]     as string,
    outcome:         r["outcome"]          as string,
    title:           (r["title"]           as string | null) ?? null,
    curPrice:        r["cur_price"]        as number,
    traderCount:     r["trader_count"]     as number,
    convictionScore: r["conviction_score"] as number,
    market:          r["market"]           as string,
    snapshottedAt:   r["snapshotted_at"]   as string,
  }));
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
  lastPrice:   number;        // price the last time it was in the feed
  lastAt:      string;
  finalPrice:  number | null; // 1 won, 0 lost, null while unresolved
  resolvedAt:  string | null;
}

// One row per signal ever flagged: its first and latest snapshot, plus the outcome once known
export function getTrackedSignals(): TrackedSignal[] {
  return db.prepare(`
    SELECT f.condition_id AS conditionId, f.outcome, f.title, f.market,
           f.cur_price AS firstPrice, f.snapshotted_at AS firstAt, f.conviction_score AS firstScore,
           l.cur_price AS lastPrice,  l.snapshotted_at AS lastAt,
           o.final_price AS finalPrice, o.resolved_at AS resolvedAt
    FROM (SELECT MIN(id) AS fid, MAX(id) AS lid FROM conviction_snapshots GROUP BY condition_id, outcome) g
    JOIN conviction_snapshots f ON f.id = g.fid
    JOIN conviction_snapshots l ON l.id = g.lid
    LEFT JOIN signal_outcomes o ON o.condition_id = f.condition_id AND o.outcome = f.outcome
    WHERE f.cur_price >= 0.05 -- rows saved before the pipeline's price floor existed
    ORDER BY f.snapshotted_at DESC
  `).all() as TrackedSignal[];
}

export function saveOutcome(conditionId: string, outcome: string, finalPrice: number): void {
  db.prepare(`
    INSERT OR IGNORE INTO signal_outcomes (condition_id, outcome, final_price, resolved_at) VALUES (?,?,?,?)
  `).run(conditionId, outcome, finalPrice, new Date().toISOString());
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

const BUY  = "SUM(CASE WHEN side = 'BUY'  THEN usd ELSE 0 END)";
const SELL = "SUM(CASE WHEN side = 'SELL' THEN usd ELSE 0 END)";

export interface Flow {
  conditionId: string; outcome: string; title: string | null; eventSlug: string | null; icon: string | null;
  buyUsd: number; sellUsd: number; trades: number; traders: number;
}

// Money in and out of each market side
export function getFlows(sinceTs: number): Flow[] {
  return db.prepare(`
    SELECT condition_id AS conditionId, outcome, MAX(title) AS title, MAX(event_slug) AS eventSlug, MAX(icon) AS icon,
           ${BUY} AS buyUsd, ${SELL} AS sellUsd, COUNT(*) AS trades, COUNT(DISTINCT wallet) AS traders
    FROM whale_moves WHERE ts >= ? GROUP BY condition_id, outcome
  `).all(sinceTs) as Flow[];
}

export function getFlowByCategory(sinceTs: number) {
  return db.prepare(`
    SELECT market, ${BUY} AS buyUsd, ${SELL} AS sellUsd, COUNT(*) AS trades, COUNT(DISTINCT wallet) AS traders
    FROM whale_moves WHERE ts >= ? GROUP BY market ORDER BY SUM(usd) DESC
  `).all(sinceTs) as { market: string; buyUsd: number; sellUsd: number; trades: number; traders: number }[];
}

export function getFlowByHour(sinceTs: number) {
  return db.prepare(`
    SELECT (ts / 3600) * 3600 AS t, ${BUY} AS buyUsd, ${SELL} AS sellUsd
    FROM whale_moves WHERE ts >= ? GROUP BY t ORDER BY t
  `).all(sinceTs) as { t: number; buyUsd: number; sellUsd: number }[];
}

// Trades by weekday (0 = Sunday) and hour, both UTC
export function getActivityGrid(sinceTs: number) {
  return db.prepare(`
    SELECT CAST(strftime('%w', ts, 'unixepoch') AS INTEGER) AS dow,
           CAST(strftime('%H', ts, 'unixepoch') AS INTEGER) AS hour,
           COUNT(*) AS trades, SUM(usd) AS usd
    FROM whale_moves WHERE ts >= ? GROUP BY dow, hour
  `).all(sinceTs) as { dow: number; hour: number; trades: number; usd: number }[];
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

// ─── Position History ─────────────────────────────────────────────────────────

export function recordPositionState(
  conditionId: string,
  wallet:      string,
  curPrice:    number | null,
  curSize:     number | null,
  state:       string
): void {
  db.prepare(`
    INSERT INTO position_history (condition_id, wallet, cur_price, cur_size, state, recorded_at)
    VALUES (?,?,?,?,?,?)
  `).run(conditionId, wallet, curPrice, curSize, state, new Date().toISOString());
}
