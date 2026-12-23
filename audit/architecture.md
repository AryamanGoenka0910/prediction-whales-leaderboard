# Architecture: prediction-whales-stack (run 1, quick profile)

Target root: `/Users/aryamangoenka/Desktop/GoenkaFund/mentions`. All paths below are relative to it. In scope: `prediction-whales/` (website) and `mentions-leaderboard/` (signals API). Out of scope: `python-mentions/`, `mentions_venv/`, `node_modules/`, `mentions-leaderboard/data/`.

## 1. Product, principals, protected resources

Prediction Whales flags Polymarket markets where several top traders hold the same side and sells Free / Pro / API plans.

- **Anonymous visitor:** reads gated pages, requests a magic link (`prediction-whales/app/account-actions.ts:11-23`), joins the waitlist (`prediction-whales/app/actions.ts:7-18`).
- **Free user** (Supabase session, no active subscription): same views; server-side 4-hour delay, top-10 signals, 5 rows per table (`prediction-whales/lib/plan.ts:7-9`, gate at `lib/plan.ts` `gateSignals` and `publicTrackRecord`; per-page filters in `app/signals`, `app/moves`, `app/whales/[wallet]`, `app/markets/[conditionId]`, `app/track-record`, `app/analytics`, `app/leaderboard`).
- **Pro user** (subscriptions.status active/trialing): live data, CSV, Telegram alerts, up to 20 follows.
- **API customer** (plan `api`): up to 3 `pw_` keys, `/v1/signals` and `/v1/track-record` at 60/min/key.
- **Telegram user:** any chat can message the bot; authority comes only from a one-time 1-hour link code (`mentions-leaderboard/src/db.ts:463-487`, `src/server.ts:467-481`).
- **Stripe:** webhook sender (`prediction-whales/app/api/stripe/webhook/route.ts`).
- **Website server:** holds `SIGNALS_API_KEY` (shared secret for `/api/*`), `SUPABASE_SERVICE_ROLE_KEY`, `STRIPE_SECRET_KEY`; it is the only intended caller of `/api/*` and picks `userId` from the verified session.

Protected resources: paid data before the Free delay (the Pro product), API keys, Telegram links/follows, subscription rows, waitlist emails, operator spend (AI matching, Polymarket rate limits), Discord/Telegram channels.

## 2. Comparable baseline

Stripe-subscription SaaS with Supabase magic-link auth and a bearer-key data API; Telegram Bot API long polling. No closer comparable is source-grounded.

## 3. Stack, deployment, offline limits

- Website: Next.js 16.4.6 (App Router, server actions, `proxy.ts` session refresh, `cacheComponents`), React 19, Supabase SSR, Stripe SDK. No deploy config in repo (expected Vercel).
- API: Node 22, Express 4, better-sqlite3, tsx; `mentions-leaderboard/Dockerfile` (NODE_ENV=production, DATA_DIR=/data, no USER directive). Background jobs: Polymarket refresh, stats worker, Telegram long poll, follow alerts, price-match matching via AI matching.
- Execution: this run is source-only. The host cannot OS-enforce a per-process memory limit, so no target code (tests, servers, harnesses) is executed. Decisive runtime facts become `needs_validation`.

## 4. Entry surfaces and key paths

- Website server actions: `prediction-whales/app/account-actions.ts` (magic link, checkout, API upgrade, billing portal, create/revoke key, Telegram connect/settings/disconnect, follow/unfollow) and `prediction-whales/app/actions.ts` (waitlist). All call the API through `prediction-whales/lib/signals.ts` `api()` with `x-api-key`.
- Route handlers: `prediction-whales/app/auth/callback/route.ts` (code exchange, `safePath`), `prediction-whales/app/api/stripe/webhook/route.ts` → `lib/stripe.ts` `syncCustomer` (Supabase upsert via service role, revoke keys/alerts through API).
- Pages with params: `app/whales/[wallet]`, `app/markets/[conditionId]`, `app/leaderboard`, `app/analytics`, `app/login`.
- API `/api/*` (`mentions-leaderboard/src/server.ts:133-139` shared-key gate, `timingSafeEqual`): signals, history, watchlist, moves, analytics, leaderboard, traders, market, keys, alerts, follows, waitlist. `userId` arrives in query/body, UUID-validated, otherwise trusted.
- API `/v1/*` (`src/server.ts:486-529`): per-customer key (SHA-256 lookup), per-IP bad-key limiter, per-key 60/min, both in memory.
- `/health` unauthenticated.
- Telegram poller (`src/telegram.ts:54-78`) → `botReply` (`src/server.ts:467-481`).
- Outbound renderers of third-party (Polymarket/price-match) strings: React text and `<img src>`/`<a href>` on the website; Telegram HTML (`src/alerts.ts`, `escapeHtml` in `src/telegram.ts`); Discord webhook text (`src/utils/discord.ts`); CSV (`prediction-whales/lib/format.ts` `toCsv`).
- Persistence: SQLite `tracker.db` (api_keys hashes, telegram_links, follows, waitlist, signals); Supabase `public.subscriptions` (RLS select-own; writes via service role).

## 5. Trust boundaries and strongest controls

| Boundary | Strongest source-visible control |
|---|---|
| Browser → website actions | Supabase session via `getViewer()` (`lib/plan.ts`, `getClaims`), userId taken from session |
| Website → API `/api/*` | shared `API_KEY`, constant-time compare; fails closed unless NODE_ENV=development |
| Customer → `/v1` | hashed per-user key, revoked by webhook when plan ≠ api |
| Stripe → webhook | `constructEvent` signature verification; 503 when unconfigured |
| Magic-link callback → redirect | `safePath` (tested in `lib/plan.test.ts`) |
| Telegram chat → account link | random one-time 1h code |
| Free → Pro data | server-side gating per page |
| Third-party strings → renderers | React escaping; `escapeHtml` for Telegram; none for Discord; CSV formula prefix |

## 6. Starting paths

`prediction-whales/app/account-actions.ts`, `prediction-whales/app/actions.ts`, `prediction-whales/lib/plan.ts`, `prediction-whales/lib/stripe.ts`, `prediction-whales/lib/signals.ts`, `prediction-whales/app/api/stripe/webhook/route.ts`, `prediction-whales/app/auth/callback/route.ts`, `prediction-whales/proxy.ts`, `mentions-leaderboard/src/server.ts`, `mentions-leaderboard/src/db.ts`, `mentions-leaderboard/src/telegram.ts`, `mentions-leaderboard/src/alerts.ts`, `mentions-leaderboard/src/utils/discord.ts`, `mentions-leaderboard/src/api/positions.ts`, `mentions-leaderboard/src/main.ts`, `mentions-leaderboard/src/price-match.ts`.

## 7. Prior coverage

No prior run or ledger exists for this repo. Nothing is carried or excluded.

## 8. Companion selection

- `WEB-PROTOCOL-AND-AUTH.md`: session cookies and server actions (CSRF, session), magic-link callback binding, API-key scope/exposure for `/api` and `/v1`.
- `PROTOCOLS-RPC-AND-MESSAGING.md`: Stripe webhook delivery (duplicate/out-of-order events) and the Telegram long-poll bot (peer identity to principal).
- `CLIENT-SIDE.md`: third-party strings and URLs rendered in the browser (`href`, `img src`).
- `RESOURCE-EXHAUSTION-AND-AVAILABILITY.md`: unauthenticated waitlist/magic-link work and in-memory `/v1` limiters.
- `DATA-ISOLATION-AND-LIFECYCLE.md`: Free/Pro gating across derived pages and caches.
- Not selected: AI-AND-LLM (AI matching only picks a ticker from a fixed list in `src/price-match.ts`; no tools, no user-controlled prompt), CLOUD-AND-DEPLOYMENT (no IaC beyond one Dockerfile), SUPPLY-CHAIN (no CI or release pipeline in repo), DESKTOP-MOBILE, MEMORY-SAFETY (no native code).
