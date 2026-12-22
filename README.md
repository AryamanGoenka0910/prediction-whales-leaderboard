# Mentions Leaderboard

Polymarket smart money tracker — finds top traders by monthly PnL, filters by accuracy, and surfaces high-conviction markets where 3+ traders are on the same side.

## Setup

```bash
npm install
```

## Commands

### Run the pipeline

Fetches leaderboard, checks accuracy, finds high-conviction markets, and saves results to `data/`.

```bash
npm start
```

With options:
```bash
npm start -- --market=mentions --limit=100
```

**Markets:** `mentions`, `elections`, `crypto`, `sports`, `economics`, `politics`, `finance`
**Default:** `--market=mentions --limit=100`

---

### Run the signals API (production backend)

Refreshes every market on a timer and serves the latest signals as JSON.

```bash
API_KEY=some-long-secret npm run serve
```

The server refuses to start without `API_KEY`. For local runs with no auth: `NODE_ENV=development npm run serve`.

| Route | Returns |
| - | - |
| `GET /health` | 200 with last refresh time; 503 if no market refreshed within 3x `REFRESH_MINUTES` (no key needed) |
| `GET /api/markets` | Market keys and labels |
| `GET /api/signals` | Every market's signals, strongest first |
| `GET /api/signals?market=crypto` | One market |
| `GET /api/signals/:conditionId/history` | Past snapshots of one signal |
| `GET /api/market/:conditionId` | Market detail: outcomes, price history, top holders, recent whale trades, any signals on it |
| `GET /api/traders/:wallet` | Trader profile: stats, 30-day PnL, open positions, recent trades, signals they're in, our score |
| `GET /api/moves?hours=&minUsd=&limit=` | Recent trades by the scored traders, newest first |
| `GET /api/analytics?hours=` | Money in and out per market and category, hourly flow, activity by weekday and hour |
| `GET /api/leaderboard?period=&category=&sort=` | Polymarket leaderboard: `day\|week\|month\|all`, `overall` or a market key, `pnl\|volume`, with false profits removed (`src/polymarket/leaderboard.ts`); each row has our `score` (null if unscored) |
| `GET /api/track-record` | Every signal ever flagged with its return since, plus hit rate by market and conviction band |
| `POST /api/waitlist` | Save an email for the Pro launch: `{email}` |
| `GET /api/watchlist` | Watched positions with the trader's live price, size and state (`partial` = sold more than 20%) |
| `POST /api/watchlist` | Watch one trader's position: `{conditionId, wallet, outcome, entryPrice, sizeAtFlag, username?, title?, market?}`; `wallet` is a 0x address, prices and sizes above 0 |
| `DELETE /api/watchlist/:conditionId?wallet=&outcome=` | Stop watching that trader's position |

Every `/api` route needs the `x-api-key` header. Keep the key on the website's server
(a Next.js server component or route handler) so browsers never call this API directly.
Each signal carries a `tradeUrl` to the Polymarket event, plus `firstFlaggedAt`, `firstPrice`, `priceHistory`,
`tradersDayAgo` and `whaleBuyUsd24h` / `whaleSellUsd24h` (its own whales' trades on that side in the last day,
as of the last refresh). Market and trader pages are cached 5 minutes; new lookups are capped at 30 a minute
across both (429 beyond that) so public pages can't use up the Polymarket rate limit the refresh needs. Settings are in `.env.example`.

### Deploy (Fly.io or Railway)

Run exactly **one instance**: Telegram long polling allows one poller per bot token, and the rate limits and caches are in memory.

1. Build from the `Dockerfile` (Node 22). Mount a persistent volume at `/data`.
2. Set env: `NODE_ENV=production`, `DATA_DIR=/data`, `API_KEY` (same value as the website's `SIGNALS_API_KEY`), plus optional `TELEGRAM_BOT_TOKEN`, `SITE_URL`, `ANTHROPIC_API_KEY`, `DISCORD_WEBHOOK_URL`. In production the server exits at startup if `API_KEY` or `DATA_DIR` is missing.
3. Fly: `fly launch --no-deploy`, `fly volumes create data --size 1`, add `[mounts] source="data" destination="/data"` and an HTTP check on `/health` to `fly.toml`, then `fly deploy`. Railway: add a volume mounted at `/data`.
4. Point the website's `SIGNALS_API_URL` at the deployed address.
5. Backups: `npm run backup` writes a consistent copy to `$DATA_DIR/backups/` and keeps the newest 7. Run it daily (Fly: `fly ssh console -C "npm run backup"` from a scheduler, or a cron in the container) and copy the files off the volume.

---

### Monitor watchlist

Polls your watchlist every N minutes and logs price/size changes. Discord gets one alert per change
(exit, a trim of more than 20%, or a price move of more than 15% from entry), not one per poll.

```bash
npx tsx src/monitor.ts
```

With custom interval:
```bash
npx tsx src/monitor.ts --interval=5
```

## Typical workflow

1. `npm run serve` — start the API; it refreshes every market on its own
2. The UI (`../prediction-whales`) reads `GET /api/signals` from its server side
3. `POST /api/watchlist` to track a signal, then `npm run monitor` for Discord alerts when that trader exits or trims
