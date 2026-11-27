# Needs validation

These are prioritized leads without severity. They are not confirmed vulnerabilities.

## billing:telegram-link-code-survives-alert-revocation

**Pending Telegram link code survives subscription-lapse alert revocation and re-links a non-paying user**

**Affected boundary:** plan entitlement (Pro only) to Telegram alert delivery.

**Claimed root cause:** `unlinkTelegram({userId})` deletes only the `telegram_links` row. It does not delete the user's outstanding `telegram_codes`. Neither `redeemLinkCode` nor the alert worker knows about plans. So entitlement is enforced only when the website creates the link and by the one-time revoke in the Stripe webhook.

**Source trace**
1. Entry point: `prediction-whales/app/account-actions.ts:130` (`connectTelegram`). A Pro user, past the `proUser` guard, asks for a link. The API mints a code valid for 1 hour (`createLinkCode`).
2. Propagation: `prediction-whales/lib/stripe.ts:67` (`syncCustomer`). After the plan lapses, `revokeAlerts(userId)` sends `DELETE /api/alerts?userId`.
3. Propagation: `mentions-leaderboard/src/db.ts:514` (`unlinkTelegram`). It deletes only `telegram_links`; `telegram_codes` and `follows` remain.
4. Sink: `mentions-leaderboard/src/db.ts:475` (`redeemLinkCode`). An unexpired code is accepted and `telegram_links` is upserted for the now non-paying user, with no plan check. The alert worker then delivers to that chat.

**Verified evidence**
- `mentions-leaderboard/src/db.ts:514`: `unlinkTelegram` deletes only from `telegram_links`.
- `mentions-leaderboard/src/db.ts:476`: `redeemLinkCode` selects the code by value and age only.
- `mentions-leaderboard/src/db.ts:492` and `:521`: `getAlertUsers` and `getFollows` have no plan check.
- `mentions-leaderboard/src/db.ts:469`: `createLinkCode` deletes only that user's old codes and expired codes. Nothing deletes codes on unlink.
- `prediction-whales/lib/stripe.ts:67`: `revokeAlerts` is the only enforcement point after link creation.

**Blockers**
- No sandbox here can enforce a memory limit, so the bounded local check was not run.
- A deployment fact: whether a subscription can lapse within 1 hour of minting the code. Cancelling at the end of the billing period keeps the status active. The window therefore needs an immediate cancellation or a failed payment inside the code's 1-hour lifetime.

**Local resolution plan (bounded)**
1. Use a scratch `DATA_DIR`, a dummy UUID `uid` and no network.
2. Call `createLinkCode(uid)`, then `unlinkTelegram({userId: uid})`, then `redeemLinkCode(code, 123)`.
3. Expect a non-null `uid` back, a `telegram_links` row for `uid`, and `getAlertUsers()` to include it.
4. Run this inside a sandbox with a memory limit.

**Likely smallest fix (for the owner to confirm):** in `unlinkTelegram`, also run `DELETE FROM telegram_codes WHERE user_id = ?` when it is called with `userId`. Add a regression test that reproduces steps 1–3 and expects `redeemLinkCode` to return null.
