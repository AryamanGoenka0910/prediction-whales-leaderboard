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

| Route | Returns |
| - | - |
| `GET /health` | Liveness and last refresh time per market (no key needed) |
| `GET /api/markets` | Market keys and labels |
| `GET /api/signals` | Every market's signals, strongest first |
| `GET /api/signals?market=crypto` | One market |
| `GET /api/signals/:conditionId/history` | Past snapshots of one signal |
| `GET /api/moves?hours=&minUsd=&limit=` | Recent trades by the scored traders, newest first |
| `GET /api/analytics?hours=` | Money in and out per market and category, hourly flow, activity by weekday and hour |
| `GET /api/leaderboard?period=&category=&sort=` | Polymarket leaderboard: `day\|week\|month\|all`, `overall` or a market key, `pnl\|volume` |
| `GET /api/track-record` | Every signal ever flagged with its return since, plus hit rate by market and conviction band |
| `POST /api/waitlist` | Save an email for the Pro launch: `{email}` |
| `GET /api/watchlist` | Watched positions with the trader's live price, size and state |
| `POST /api/watchlist` | Watch a position: `{conditionId, wallet, outcome, username?, title?, entryPrice?, sizeAtFlag?, market?}` |
| `DELETE /api/watchlist/:conditionId` | Stop watching |

Every `/api` route needs the `x-api-key` header. Keep the key on the website's server
(a Next.js server component or route handler) so browsers never call this API directly.
Each signal carries a `tradeUrl` to the Polymarket event. Settings are in `.env.example`.

---

### Monitor watchlist

Polls your watchlist every N minutes and logs price/size changes.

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
