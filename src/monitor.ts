import "dotenv/config";
import { fetchPositions } from "./api/positions.js";
import { getWatchlist, recordPositionState } from "./db.js";
import { alertPositionExit, alertPositionReduced, alertPriceMove } from "./utils/discord.js";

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

  for (const entry of watchlist) {
    const positions = await fetchPositions(entry.wallet);
    const pos = positions.find((p) => p.conditionId === entry.conditionId);

    const trader  = (entry.username ?? entry.wallet.slice(0, 8)).padEnd(16);
    const title   = (entry.title ?? entry.conditionId.slice(0, 40)).padEnd(44).slice(0, 44);
    const outcome = entry.outcome.padEnd(3);

    if (!pos || pos.size === 0) {
      console.log(
        `[${ts()}] [EXIT]     ${trader} | ${title} | ${outcome} | entry $${entry.entryPrice.toFixed(3)} (size was ${entry.sizeAtFlag.toFixed(2)})`
      );
      recordPositionState(entry.conditionId, entry.wallet, pos?.curPrice ?? null, 0, "closed");
      await alertPositionExit(entry);
      continue;
    }

    const sizeDropPct = (entry.sizeAtFlag - pos.size) / entry.sizeAtFlag;
    const priceMoved  = Math.abs(pos.curPrice - entry.entryPrice) / entry.entryPrice;
    const state       = sizeDropPct > 0.20 ? "partial" : "open";

    recordPositionState(entry.conditionId, entry.wallet, pos.curPrice, pos.size, state);

    if (sizeDropPct > 0.20) {
      console.log(
        `[${ts()}] [REDUCED]  ${trader} | ${title} | ${outcome} | size ${entry.sizeAtFlag.toFixed(2)} → ${pos.size.toFixed(2)} (-${(sizeDropPct * 100).toFixed(0)}%) | cur $${pos.curPrice.toFixed(3)}`
      );
      await alertPositionReduced(entry, pos.size, pos.curPrice);
    } else if (priceMoved > 0.15) {
      console.log(
        `[${ts()}] [PRICE]    ${trader} | ${title} | ${outcome} | entry $${entry.entryPrice.toFixed(3)} → $${pos.curPrice.toFixed(3)} (${pct(pos.curPrice, entry.entryPrice)})`
      );
      await alertPriceMove(entry, pos.curPrice);
    } else {
      console.log(
        `[${ts()}] [OK]       ${trader} | ${title} | ${outcome} | $${pos.curPrice.toFixed(3)} | size ${pos.size.toFixed(2)}`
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
