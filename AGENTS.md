# AGENTS.md

Signals API for Prediction Whales: Express + SQLite, TypeScript run with `tsx`. It scores top Polymarket traders and
flags markets where 3 or more of them hold the same side. The website is the sibling repo `../prediction-whales`.
Routes, settings and deployment are in `README.md` and `.env.example`.

## Commands

```bash
npm install
API_KEY=dev-local-key NODE_ENV=development npm run serve   # port 8080; no hot reload, restart after changes
npx tsc --noEmit                                           # type check
npm test
```

- `npm test` runs the files listed in `package.json`. **Add a new test file to that list or it never runs.**
- Tests that touch the database set `DATA_DIR` to a temp folder before importing `db.ts`. Never test against `data/`.
- A `NODE_MODULE_VERSION` error from `better-sqlite3` means a different Node version installed it: switch to that
  version or run `npm rebuild better-sqlite3`.
- Starting the server calls Polymarket straight away. For a quick local run use a small `TRADER_LIMIT`, a spare
  `PORT` and a temporary `DATA_DIR`, and leave `TELEGRAM_BOT_TOKEN` and `ANTHROPIC_API_KEY` blank.

## Where things are

| Path | What it does |
| - | - |
| `src/server.ts` | Every route, the refresh timer, caches |
| `src/main.ts` | The pipeline: score traders, net positions, build signals; category settings in `MARKET_CONFIGS` |
| `src/db.ts` | SQLite schema and all queries |
| `src/polymarket/` | Polymarket calls: positions, leaderboard |
| `src/signals/` | Win rates, track record, Kalshi matching |
| `src/auth.ts` | The key checks and rate limits for `/api` and `/v1` |
| `src/alerts/` | Telegram alerts |
| `src/utils/fetch.ts` | Paging and batching for outside calls; use these so rate limits hold |

## Easy to get wrong

- **Losing bets never become `CLOSED` on Polymarket.** They stay `REDEEMABLE` at $0. Win rates and scores must use
  `fetchClosedPositions`, which reads both lists. Counting only `CLOSED` once hid most losses.
- **Polymarket's leaderboard contains false profits.** Use `fetchCheckedLeaderboard`, not the raw endpoint.
- **Net hedges first.** Run `netPositions` before filtering, or the far side of a hedge counts as its own bet.
- **`endDate` is only a date.** Use `marketEnded`; comparing it with the clock hides games before they start.
- **Changed how win rates are worked out?** Raise `VERSION` in `src/signals/trader-stats.ts` so saved ones are refetched.
- **New table with a user id?** Add it to `deleteUserData` in `src/db.ts`, or deleting an account leaves data behind.
- **Kalshi matching costs money.** Claude is asked once per signal and the answer is saved. Keep it that way.
- **One running instance only.** Rate limits and caches are in memory, and Telegram allows one poller per bot.

## Rules

- `/api/*` is for the website's server and needs `x-api-key`. `/v1/*` is for paying customers with their own keys.
  Validate everything that comes from a request.
- If a response shape changes, update the types in `../prediction-whales/lib/signals.ts` in the same piece of work.
- Never commit, print or log secrets. `.env` and `data/` stay out of git; `data/` holds user emails.
- Pre-launch: no backwards-compatibility shims.
- `launch-prep` is the main branch. Commit or push only when asked.
- Before finishing, run the type check and the tests. New logic needs a small test.
