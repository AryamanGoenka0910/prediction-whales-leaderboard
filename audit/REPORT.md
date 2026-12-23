# Security audit report: prediction-whales-stack, run 1

## 1. Run

- **Profile:** quick. This is a **partial pass**, not complete coverage. See section 7.
- **Scope:** `prediction-whales/` (Next.js website) and `mentions-leaderboard/` (signals API).
  - **Out of scope:** `python-mentions/`, `mentions_venv/`, `node_modules/` and `mentions-leaderboard/data/`.
- **Source refs:**
  - `prediction-whales` at `0b085bf` (branch `launch-prep`, clean)
  - `mentions-leaderboard` at `b2354cd` (branch `launch-prep`, clean)
- **Budget:** none set.
  - **Agents spent:** 11, all as planned.
  - **Breakdown:** 4 reconnaissance, 5 hunters, 1 final coverage critic and 1 candidate verifier.
- **Execution:** sandboxed, source and local only, but in practice **source-only**.
  - The macOS host blocks network and target writes through `sandbox-exec`.
  - It cannot OS-enforce a per-process memory limit, so no target code was executed.
  - No deployed endpoint, Supabase project, Stripe account, Telegram or Polymarket service was contacted.
- **Prior runs:** none. No carried confirmations and no changed-source revalidations.

## 2. Security posture

The core trust boundaries hold in source:
- **Session-bound user IDs:** every website action takes the user ID from the verified Supabase session.
- **Shared API key:** the API's `/api` surface sits behind a constant-time shared key and fails closed in production.
- **Customer keys:** they are 192-bit random values stored only as SHA-256 hashes.
- **Stripe webhooks:** signature-verified and order-independent.
- **Redirects:** constrained to the same site.
- **Free/Pro gate:** applied on the server before data reaches the browser.

No vulnerability was confirmed. One lead remains open: a subscription lapse does not revoke a pending Telegram link code.

## 3. Confirmed findings

None.

## 4. Confirmed finding details

None.

## 5. NEEDS VALIDATION

These leads have no severity and are not confirmed vulnerabilities.

| Lead | Repository trace | Blocker | Local next step | Owner-observed check |
|---|---|---|---|---|
| Pending Telegram link code survives subscription-lapse alert revocation (`billing:telegram-link-code-survives-alert-revocation`) | `prediction-whales/app/account-actions.ts:130` → `prediction-whales/lib/stripe.ts:67` → `mentions-leaderboard/src/db.ts:514` → `mentions-leaderboard/src/db.ts:475` | No memory-limited sandbox, so the DB-level check was not run. Whether a lapse can happen within the 1h code TTL depends on deployment. | In a scratch `DATA_DIR` with a dummy UUID: `createLinkCode(uid)`, then `unlinkTelegram({userId: uid})`, then `redeemLinkCode(code, 123)`. Expect a link row and `getAlertUsers()` to include the user. | Not applicable |

See `NEEDS-VALIDATION.md` for the full trace and evidence.

## 6. Hardening notes and positive patterns

These notes come from the hunters. None meets the finding bar, because no affected principal or resource is demonstrated.

**Website**
- `prediction-whales/lib/plan.ts`: `safePath` is not idempotent.
  - A dot-segment input such as `/.//evil.com` probably normalizes to `//evil.com`.
  - It is safe today only because every caller applies `safePath` twice.
  - Fix: return the fallback when the result starts with `//`, and add tests.
- `prediction-whales/lib/format.ts` `toCsv`: the formula prefix check doesn't cover a leading tab or CR. Add `\t` and `\r` to the character class.
- `sendMagicLink` and `/api/waitlist` have no app-level throttle or row cap. Rely on Supabase rate limits and captcha, or add a per-IP limit.
- `unfollowWhale` doesn't validate the wallet. Use the same `0x[0-9a-fA-F]{40}` check as `followWhale`.
- `getClaims` accepts a session JWT until it expires, so sign-out is not immediate for server actions.
- Free users see aggregate counts that include signals under 4h old: the home page live stats and the track-record summary tiles. They don't see market identities. Gate these too if signal volume is meant to be hidden.
- `prediction-whales/.env.local` exists locally. It is gitignored and untracked. Make sure it is never uploaded in a deploy bundle.

**API**
- `mentions-leaderboard/src/alerts.ts`: `conditionId` and `SITE_URL` go into a Telegram HTML `href` unescaped. Validate `conditionId` as hex.
- `mentions-leaderboard/src/utils/discord.ts`: titles and usernames are not escaped for Discord markdown, and no `allowed_mentions` is set. Embeds don't trigger pings, so the risk is link spoofing in the operator's own channel.
- `/v1` doesn't check the key owner's current plan; revocation depends on the Stripe webhook.
  - A missed webhook leaves keys live.
  - A revoke that lands between `createKey`'s plan check and the insert can leave one live key for a lapsed user.
- `/v1` rate accounting is per key, and a customer can hold 3 keys. `badKeys.clear()` after 10k IPs resets every counter.
- The `syncCustomer` webhook can lose an update when two deliveries run concurrently. `customer.deleted` is not handled.
- `telegram_links.chat_id` is not UNIQUE, so one chat can be linked to several accounts.
- `mentions-leaderboard/Dockerfile` has no `USER` directive, so the API runs as root. Add `USER node` and give that user ownership of `/data`.
- If `NODE_ENV=development` is ever set in a deployed environment, the whole `/api` surface opens. Refuse to start in development mode on a non-loopback bind.

**Positive patterns**
- The webhook re-lists every subscription instead of trusting the event payload.
- `revokeApiKeys` is scoped by `user_id`, and a test asserts it.
- The shared key and customer keys are in separate namespaces.
- All SQL is parameterized.
- The 96-bit Telegram link codes are single-use and redeemed in a transaction.
- React escaping is used everywhere; there is no `dangerouslySetInnerHTML`.
- Outbound links use fixed `https://` prefixes.
- No secrets are tracked in git.

## 7. Coverage

Ledger: **14 units**: 9 covered, 1 candidate, 0 blocked and 4 deferred.

The final coverage critic did not accept a clean stop. Under the quick profile, its additions were recorded as `deferred` (`quick_profile_final_critic`) and not hunted.

**Deferred units**
- Background jobs and outbound fetches:
  - Outbound URL construction in `src/api/positions.ts` and `src/price-match.ts`.
  - AI matching spend.
  - Watchlist values used by the monitor and alert workers.
- `/api` input handling and validation for the history, watchlist, moves, analytics, leaderboard and follow routes. Only the traders and market routes are known to validate.
- The Telegram alert and follow lifecycle on downgrade, unlink and re-link, including `POST /api/alerts/link`.
- Website server actions, access control. This unit was reassigned and its first attempt archived. CSRF (server-action origin checks) and session invalidation were selected but never checked, and `app/account/page.tsx` unauthenticated access was not checked explicitly.

**Excluded domains:** AI/LLM, cloud/IaC, supply chain/CI, desktop/mobile and memory safety. The reasons are in `architecture.md` section 8.

**Recommended next run:** a `standard` profile pass over the four deferred units, on a host that can run the local checks. That run would resolve the needs-validation lead.
