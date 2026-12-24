import { fetchMarketQuote, fetchTrades, type Trade } from "../polymarket/positions.js";
import { claimAlert, getAlertUsers, getFollows, getPriceAlerts, removePriceAlert, unlinkTelegram, type AlertSettings, type AlertUser, type Move, type PriceAlert } from "../db.js";
import { escapeHtml, sendTelegram, telegramEnabled } from "./telegram.js";
import { batchedPromiseAll } from "../utils/fetch.js";

// Pro alerts on Telegram: new signals and whales selling out of them (after each refresh), and every
// trade by a whale the user follows and price targets on tracked markets (polled every 2 minutes). One message per user per run.

export interface AlertEvent { key: string; line: string }

interface SignalLike {
  conditionId: string; outcome: string; title: string; curPrice: number; market: string; convictionScore: number;
  traders: { wallet: string; username: string | null }[];
}

const SITE = (process.env.SITE_URL ?? "").replace(/\/$/, "");
const EXIT_MIN_USD = 500;
const MAX_LINES = 10;

const keyOf = (s: { conditionId: string; outcome: string }) => `${s.conditionId}::${s.outcome}`;
const usd = (n: number) => `$${Math.round(n).toLocaleString("en-US")}`;
const cents = (p: number) => `${Math.round(p * 100)}¢`;
const short = (w: string) => `${w.slice(0, 6)}…${w.slice(-4)}`;

// The market's title, linked to its page on the site when SITE_URL is set
function market(conditionId: string, outcome: string, title: string | null): string {
  const text = escapeHtml(title ?? conditionId.slice(0, 12));
  return SITE && /^0x[0-9a-fA-F]+$/.test(conditionId) ? `<a href="${SITE}/markets/${conditionId}?outcome=${encodeURIComponent(outcome)}">${text}</a>` : text;
}

// A user's own filter, by category and strength
export const wanted = (user: Pick<AlertSettings, "minScore" | "muted">) => (s: SignalLike) =>
  s.convictionScore >= user.minScore && !user.muted.includes(s.market);

// Signals in the feed now that weren't before this refresh
export function signalEvents(before: Set<string>, now: SignalLike[]): AlertEvent[] {
  return now.filter((s) => !before.has(keyOf(s))).map((s) => ({
    key: `signal:${keyOf(s)}`,
    line: `🐋 New signal: <b>${escapeHtml(s.outcome)}</b> at ${cents(s.curPrice)} · ${s.traders.length} whales · ${market(s.conditionId, s.outcome, s.title)}`,
  }));
}

// A signal's own whales selling that side, $500 or more. `signals` may list one signal twice (before and after a
// refresh): a whale who sold everything is only in the earlier one.
export function exitEvents(moves: Move[], signals: SignalLike[]): AlertEvent[] {
  const whales = new Map<string, Set<string>>();
  for (const s of signals) {
    const set = whales.get(keyOf(s)) ?? whales.set(keyOf(s), new Set()).get(keyOf(s))!;
    for (const t of s.traders) set.add(t.wallet.toLowerCase());
  }
  return moves
    .filter((m) => m.side === "SELL" && m.usd >= EXIT_MIN_USD && whales.get(keyOf(m))?.has(m.wallet.toLowerCase()))
    .map((m) => ({
      key: `exit:${m.tx}:${m.wallet}:${keyOf(m)}`,
      line: `🔻 ${escapeHtml(m.username ?? short(m.wallet))} sold ${usd(m.usd)} of <b>${escapeHtml(m.outcome)}</b> at ${cents(m.price)} · ${market(m.conditionId, m.outcome, m.title)}`,
    }));
}

// Trades by one followed whale, at or above the user's size floor
export function followEvents(trades: Trade[], minUsd: number): AlertEvent[] {
  return trades
    .filter((t) => t.size * t.price >= minUsd)
    .map((t) => ({
      key: `trade:${t.tx}:${t.wallet}:${keyOf(t)}:${t.side}`,
      line: `${t.side === "BUY" ? "🟢" : "🔴"} ${escapeHtml(t.name ?? short(t.wallet))} ${t.side === "BUY" ? "bought" : "sold"} ${usd(t.size * t.price)} of <b>${escapeHtml(t.outcome)}</b> at ${cents(t.price)} · ${market(t.conditionId, t.outcome, t.title)}`,
    }));
}

export function formatMessage(lines: string[]): string {
  const shown = lines.slice(0, MAX_LINES);
  const more = lines.length - shown.length;
  return [...shown, ...(more > 0 ? [`…and ${more} more${SITE ? ` on <a href="${SITE}/signals">the site</a>` : ""}`] : [])].join("\n\n");
}

// Alerts Telegram failed to take, sent again with the user's next message or 2 minutes later, for about half an hour
// shortcut: in memory, so a restart during a Telegram outage loses them; store them if that happens
const unsent = new Map<string, { events: AlertEvent[]; tries: number }>();
const MAX_TRIES = 15;

// Sends what the user hasn't had yet; a chat that blocked the bot is unlinked
export async function deliver(user: AlertUser, events: AlertEvent[]): Promise<void> {
  const waiting = unsent.get(user.userId);
  unsent.delete(user.userId);
  const fresh = [...(waiting?.events ?? []), ...events.filter((e) => claimAlert(user.userId, e.key))];
  if (!fresh.length) return;
  const sent = await sendTelegram(user.chatId, formatMessage(fresh.map((e) => e.line)));
  if (sent === "blocked") unlinkTelegram({ chatId: user.chatId });
  if (sent !== "failed") return;
  const tries = (waiting?.tries ?? 0) + 1;
  if (tries >= MAX_TRIES) return console.error(`[alerts] gave up on ${fresh.length} alert(s) after ${tries} tries`);
  const added = unsent.get(user.userId)?.events ?? []; // another run may have failed meanwhile
  unsent.set(user.userId, { events: [...fresh, ...added], tries });
}

export async function retryUnsent(): Promise<void> {
  if (!unsent.size) return;
  const users = new Map(getAlertUsers().map((u) => [u.userId, u]));
  for (const id of [...unsent.keys()]) {
    const user = users.get(id);
    if (user) await deliver(user, []);
    else unsent.delete(id); // turned alerts off
  }
}

// After a refresh: new signals (unless the feed was empty, i.e. a cold start) and whale exits since it began
export async function alertAfterRefresh(before: SignalLike[], signals: SignalLike[], moves: Move[]): Promise<void> {
  if (!telegramEnabled) return;
  const exits = exitEvents(moves, [...before, ...signals]);
  for (const user of getAlertUsers()) {
    // both sides are filtered, so a signal that grows strong enough for this user counts as new to them
    const newSignals = user.newSignals && before.length
      ? signalEvents(new Set(before.filter(wanted(user)).map(keyOf)), signals.filter(wanted(user))) : [];
    await deliver(user, [...newSignals, ...(user.exits ? exits : [])]);
  }
}

const FOLLOW_WINDOW_S = 15 * 60; // trades older than this are history, not news (also skips backlog after linking)
let polling = false;

export async function alertFollows(): Promise<void> {
  if (!telegramEnabled || polling) return;
  polling = true;
  try {
    await retryUnsent();
    const follows = getFollows();
    if (!follows.length) return;
    const wallets = [...new Set(follows.map((f) => f.wallet))];
    const lists = await batchedPromiseAll(wallets, (w) => fetchTrades(w).catch(() => [] as Trade[]), 5, 200);
    const since = Math.floor(Date.now() / 1000) - FOLLOW_WINDOW_S;
    const recent = new Map(wallets.map((w, i) => [w, lists[i].filter((t) => t.ts >= since)]));
    for (const user of getAlertUsers()) {
      const events = follows
        .filter((f) => f.userId === user.userId)
        .flatMap((f) => followEvents(recent.get(f.wallet) ?? [], f.minUsd));
      await deliver(user, events);
    }
  } catch (e) {
    console.error("[alerts] follow check failed:", (e as Error).message);
  } finally {
    polling = false;
  }
}

export const priceHit = (a: Pick<PriceAlert, "target" | "above">, price: number) => (a.above ? price >= a.target : price <= a.target);

let pricing = false;

export async function alertPrices(): Promise<void> {
  if (!telegramEnabled || pricing) return;
  pricing = true;
  try {
    const alerts = getPriceAlerts();
    const sides = [...new Map(alerts.map((a) => [keyOf(a), a])).values()];
    const quotes = await batchedPromiseAll(sides, (a) => fetchMarketQuote(a.conditionId, a.outcome).catch(() => null), 5, 200);
    const quoteOf = new Map(sides.map((a, i) => [keyOf(a), quotes[i]]));
    const chatOf = new Map(getAlertUsers().map((u) => [u.userId, u.chatId]));
    for (const a of alerts) {
      const q = quoteOf.get(keyOf(a)), chatId = chatOf.get(a.userId);
      const price = q?.finalPrice ?? q?.price;
      if (!q || price == null || chatId === undefined) continue;
      if (priceHit(a, price)) {
        const line = `🎯 <b>${escapeHtml(a.outcome)}</b> ${q.finalPrice != null ? "settled at" : a.above ? "rose to" : "fell to"} ${cents(price)} (your target: ${cents(a.target)}) · ${market(a.conditionId, a.outcome, q.title)}`;
        const sent = await sendTelegram(chatId, line);
        if (sent === "failed") continue; // keep it, and try again in 2 minutes
        if (sent === "blocked") unlinkTelegram({ chatId });
        else removePriceAlert(a.userId, a.conditionId, a.outcome);
      } else if (q.finalPrice != null) removePriceAlert(a.userId, a.conditionId, a.outcome); // settled the other way: can never hit
    }
  } catch (e) {
    console.error("[alerts] price check failed:", (e as Error).message);
  } finally {
    pricing = false;
  }
}
