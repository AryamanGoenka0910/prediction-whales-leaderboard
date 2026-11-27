// Discord webhook alerts — set DISCORD_WEBHOOK_URL in .env to enable

const WEBHOOK_URL = process.env.DISCORD_WEBHOOK_URL;

// Discord embed colors
const COLOR_GREEN  = 0x68d391;
const COLOR_RED    = 0xfc8181;
const COLOR_YELLOW = 0xecc94b;
const COLOR_BLUE   = 0x667eea;

interface DiscordEmbed {
  title?: string;
  description?: string;
  color?: number;
  fields?: { name: string; value: string; inline?: boolean }[];
  footer?: { text: string };
  timestamp?: string;
}

async function sendWebhook(embeds: DiscordEmbed[]): Promise<void> {
  if (!WEBHOOK_URL) return;
  try {
    const res = await fetch(WEBHOOK_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ embeds }),
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) {
      console.warn(`[discord] Webhook failed: HTTP ${res.status}`);
    }
  } catch (err) {
    console.warn(`[discord] Webhook error: ${(err as Error).message}`);
  }
}

// ─── Alert: pipeline finished with conviction markets ─────────────────────────

export async function alertBulkConviction(
  markets: { title: string; outcome: string; curPrice: number; traders: number; convictionScore: number }[],
  marketCategory: string
): Promise<void> {
  if (markets.length === 0 || !WEBHOOK_URL) return;

  const list = markets
    .slice(0, 10)
    .map((m) =>
      `**${m.outcome}** @ $${m.curPrice.toFixed(3)} — ${m.traders} traders (score ${m.convictionScore.toFixed(2)})\n${m.title}`
    )
    .join("\n\n");

  await sendWebhook([{
    title: `📊 ${marketCategory} — ${markets.length} high-conviction market${markets.length === 1 ? "" : "s"}`,
    description: list,
    color: COLOR_BLUE,
    footer: { text: "Polymarket Tracker" },
    timestamp: new Date().toISOString(),
  }]);
}

// ─── Alert: watchlist position fully exited ───────────────────────────────────

export async function alertPositionExit(entry: {
  username: string | null;
  title: string | null;
  outcome: string;
  entryPrice: number;
  sizeAtFlag: number;
}): Promise<void> {
  if (!WEBHOOK_URL) return;
  await sendWebhook([{
    title: `🔴 Position Exited`,
    description: `**${entry.title ?? "Unknown market"}** → ${entry.outcome}`,
    color: COLOR_RED,
    fields: [
      { name: "Trader",    value: entry.username ?? "anon",                   inline: true },
      { name: "Entry",     value: `$${entry.entryPrice.toFixed(3)}`,           inline: true },
      { name: "Size was",  value: entry.sizeAtFlag.toFixed(2),                 inline: true },
    ],
    timestamp: new Date().toISOString(),
  }]);
}

// ─── Alert: position size reduced >20% ───────────────────────────────────────

export async function alertPositionReduced(
  entry: { username: string | null; title: string | null; outcome: string; entryPrice: number; sizeAtFlag: number },
  currentSize: number,
  currentPrice: number
): Promise<void> {
  if (!WEBHOOK_URL) return;
  const dropPct = (((entry.sizeAtFlag - currentSize) / entry.sizeAtFlag) * 100).toFixed(0);
  await sendWebhook([{
    title: `🟡 Position Reduced`,
    description: `**${entry.title ?? "Unknown market"}** → ${entry.outcome}`,
    color: COLOR_YELLOW,
    fields: [
      { name: "Trader",    value: entry.username ?? "anon",                        inline: true },
      { name: "Size",      value: `${entry.sizeAtFlag.toFixed(2)} → ${currentSize.toFixed(2)} (-${dropPct}%)`, inline: true },
      { name: "Cur price", value: `$${currentPrice.toFixed(3)}`,                   inline: true },
    ],
    timestamp: new Date().toISOString(),
  }]);
}

// ─── Alert: price moved >15% from entry ──────────────────────────────────────

export async function alertPriceMove(
  entry: { username: string | null; title: string | null; outcome: string; entryPrice: number },
  currentPrice: number
): Promise<void> {
  if (!WEBHOOK_URL) return;
  const movePct = (((currentPrice - entry.entryPrice) / entry.entryPrice) * 100).toFixed(1);
  const up = currentPrice >= entry.entryPrice;
  await sendWebhook([{
    title: up ? `📈 Price Up` : `📉 Price Down`,
    description: `**${entry.title ?? "Unknown market"}** → ${entry.outcome}`,
    color: up ? COLOR_GREEN : COLOR_RED,
    fields: [
      { name: "Trader", value: entry.username ?? "anon",                                         inline: true },
      { name: "Move",   value: `$${entry.entryPrice.toFixed(3)} → $${currentPrice.toFixed(3)} (${up ? "+" : ""}${movePct}%)`, inline: true },
    ],
    timestamp: new Date().toISOString(),
  }]);
}
