import "dotenv/config";
import { fetchPositionsByWallet } from "./polymarket/positions.js";
import { getWatchlist, positionState } from "./db.js";
import { alertPositionExit, alertPositionReduced, alertPriceMove } from "./alerts/discord.js";

// Last alert sent per watched position, so each change alerts once rather than every poll.
// shortcut: in memory, so a restart re-sends one alert per position already exited or moved; persist it if that gets noisy
const lastAlert = new Map<string, string>();

function parseInterval(): number {
  const arg = process.argv.find((a) => a.startsWith("--interval="));
  if (arg) {
    const n = parseInt(arg.split("=")[1], 10);
    if (!isNaN(n) && n > 0) return n;
  }
  return 5;
}

function ts(): string {
  return new Date().toISOString().replace("T", " ").slice(0, 16);
}

function pct(current: number, base: number): string {
  const change = ((current - base) / base) * 100;
  return (change >= 0 ? "+" : "") + change.toFixed(1) + "%";
}

async function poll(): Promise<void> {
  const watchlist = getWatchlist();

  if (watchlist.length === 0) {
    console.log(`[${ts()}] Watchlist empty — nothing to monitor.`);
    return;
  }

  const byWallet = await fetchPositionsByWallet(watchlist.map((e) => e.wallet));

  for (const entry of watchlist) {
    const trader  = (entry.username ?? entry.wallet.slice(0, 8)).padEnd(16);
    const title   = (entry.title ?? entry.conditionId.slice(0, 40)).padEnd(44).slice(0, 44);
    const outcome = entry.outcome.padEnd(3);

    const positions = byWallet.get(entry.wallet);
    if (!positions) {
      console.log(`[${ts()}] [ERROR]    ${trader} | ${title} | positions fetch failed, retrying next poll`);
      continue;
    }
    const pos   = positions.find((p) => p.conditionId === entry.conditionId && p.outcome === entry.outcome);
    const size  = pos?.size ?? 0;
    const state = positionState(entry.sizeAtFlag, size);
    const priceMoved = pos && entry.entryPrice > 0 ? Math.abs(pos.curPrice - entry.entryPrice) / entry.entryPrice : 0;
    const alert = state !== "open" ? state
      : priceMoved > 0.15 ? (pos!.curPrice >= entry.entryPrice ? "price-up" : "price-down")
      : "open";

    const key = `${entry.conditionId}::${entry.wallet}::${entry.outcome}`;
    const changed = lastAlert.get(key) !== alert;
    lastAlert.set(key, alert);

    if (state === "closed") {
      console.log(
        `[${ts()}] [EXIT]     ${trader} | ${title} | ${outcome} | entry $${entry.entryPrice.toFixed(3)} (size was ${entry.sizeAtFlag.toFixed(2)})`
      );
      if (changed) await alertPositionExit(entry);
    } else if (state === "partial") {
      const dropPct = (entry.sizeAtFlag - size) / entry.sizeAtFlag;
      console.log(
        `[${ts()}] [REDUCED]  ${trader} | ${title} | ${outcome} | size ${entry.sizeAtFlag.toFixed(2)} → ${size.toFixed(2)} (-${(dropPct * 100).toFixed(0)}%) | cur $${pos!.curPrice.toFixed(3)}`
      );
      if (changed) await alertPositionReduced(entry, size, pos!.curPrice);
    } else if (alert !== "open") {
      console.log(
        `[${ts()}] [PRICE]    ${trader} | ${title} | ${outcome} | entry $${entry.entryPrice.toFixed(3)} → $${pos!.curPrice.toFixed(3)} (${pct(pos!.curPrice, entry.entryPrice)})`
      );
      if (changed) await alertPriceMove(entry, pos!.curPrice);
    } else {
      console.log(
        `[${ts()}] [OK]       ${trader} | ${title} | ${outcome} | $${pos!.curPrice.toFixed(3)} | size ${size.toFixed(2)}`
      );
    }
  }
}

async function main(): Promise<void> {
  const intervalMin = parseInterval();
  const intervalMs  = intervalMin * 60 * 1000;

  console.log(`\n  Monitor started — polling every ${intervalMin} min`);
  console.log(`  Alerts: ${process.env.DISCORD_WEBHOOK_URL ? "Discord enabled" : "Discord disabled (no DISCORD_WEBHOOK_URL)"}\n`);

  await poll();
  setInterval(() => { poll().catch(console.error); }, intervalMs);
}

main().catch((err) => {
  console.error("[fatal]", err);
  process.exit(1);
});
