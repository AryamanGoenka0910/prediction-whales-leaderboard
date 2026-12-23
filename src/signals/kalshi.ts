import Anthropic from "@anthropic-ai/sdk";
import { fetchWithRetry } from "../utils/fetch.js";
import { marketEnded } from "../polymarket/positions.js";
import { getKalshiMatches, saveKalshiMatch, type KalshiMatch } from "../db.js";

// Kalshi's price beside each signal. Claude (the cheapest model, at low effort) picks the Kalshi market
// that settles the same way, from a short list this file narrows down for free; each answer is saved,
// so a market costs one call ever, both sides included (a "no match" is retried weekly, as Kalshi lists
// new markets). About 3,000 tokens a call: $0.0004 at Haiku's $0.10 per million.

const KALSHI            = "https://api.elections.kalshi.com/trade-api/v2";
const MODEL             = "claude-haiku-5-5"; // lowest cost, as asked
const EVENTS_TTL_MS     = 6 * 3_600_000;
const RECHECK_NONE_MS   = 7 * 86_400_000;
const MAX_CALLS_PER_DAY = 200; // cost guard, about 8 cents a day at worst
const CANDIDATE_EVENTS  = 9;
const MAX_MARKETS_EACH  = 80;
const MAX_LINES         = 40; // markets Claude sees

interface KEvent { event_ticker: string; series_ticker: string; title: string; sub_title?: string }
interface KMarket {
  ticker: string; status?: string; yes_sub_title?: string; rules_primary?: string;
  yes_bid_dollars?: string; yes_ask_dollars?: string; last_price_dollars?: string;
}
interface SignalRef { conditionId: string; outcome: string; title: string; endDate?: string | null }

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
// Kalshi answers bursts with 429: space calls out and back off from 1s
async function kalshi<T>(path: string): Promise<T | null> {
  await sleep(150);
  return fetchWithRetry<T | null>(`${KALSHI}${path}`, { retries: 5, initialDelayMs: 1000 });
}

// ─── Narrowing the 20k+ open Kalshi events to a few candidates, without Claude ─

const STOP = new Set([
  "will", "the", "win", "who", "what", "how", "by", "in", "of", "on", "to", "be", "a", "an", "and", "or", "at", "for",
  "before", "after", "next", "than", "is", "are", "this", "that", "vs", "which", "get", "its", "any", "with",
]);

// Polymarket's word → Kalshi's word for the same thing
// (a Map, not an object: a title word like "constructor" must not hit Object.prototype)
const SYNONYMS = new Map(Object.entries({
  dip: "low", reach: "high", bitcoin: "btc", ethereum: "eth", solana: "sol",
  nba: "basketball", nfl: "football", finals: "champion", democrats: "democratic party", republicans: "republican party",
}));

// Lowercased words without accents, numbers without commas, long words cut to 5 letters so
// "mayor"/"mayoral" and "nomination"/"nominee" meet. Day numbers (1-31) are dropped: "December 31"
// otherwise ties a question to every unrelated market closing that day.
export function tokens(text: string): string[] {
  const words = text.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase()
    .replace(/(\d),(?=\d)/g, "$1").split(/[^a-z0-9]+/)
    .flatMap((w) => (SYNONYMS.get(w) ?? w).split(" "));
  return [...new Set(words
    .filter((w) => w && !STOP.has(w) && !/^\d{1,2}$/.test(w) && (w.length >= 3 || /\d/.test(w)))
    .map((w) => (/^\d+$/.test(w) ? w : w.slice(0, 5))))];
}

interface Index { events: KEvent[]; toks: string[][]; idf: Map<string, number> }

export function buildIndex(events: KEvent[]): Index {
  const toks = events.map((e) => tokens(`${e.title} ${e.sub_title ?? ""}`));
  const df = new Map<string, number>();
  for (const ts of toks) for (const t of ts) df.set(t, (df.get(t) ?? 0) + 1);
  const idf = new Map([...df].map(([t, n]) => [t, Math.log(events.length / n)]));
  return { events, toks, idf };
}

// Events sharing the most rare words with `text`, at most two per Kalshi series so near-copies
// (the same vote-share market per county) don't take every slot
function rank(index: Index, text: string, k: number, skip = new Set<KEvent>()): KEvent[] {
  const want = new Set(tokens(text));
  const perSeries = new Map<string, number>();
  const out: KEvent[] = [];
  for (const x of index.toks
    .map((ts, i) => ({ i, score: ts.reduce((a, t) => a + (want.has(t) ? index.idf.get(t)! : 0), 0) }))
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score)) {
    const ev = index.events[x.i];
    const n = perSeries.get(ev.series_ticker) ?? 0;
    if (n >= 2 || skip.has(ev)) continue;
    perSeries.set(ev.series_ticker, n + 1);
    out.push(ev);
    if (out.length === k) break;
  }
  return out;
}

// The best matches on every word, plus the best on the question without its names: Kalshi often lists
// one market per candidate or team under a nameless event ("2027 Pro Basketball Champion"), which
// team-specific events outrank on names alone
export function candidates(index: Index, title: string): KEvent[] {
  const byAll = rank(index, title, CANDIDATE_EVENTS - 3);
  const nameless = title.split(/\s+/)
    .filter((w) => !/^[A-Z]/.test(w) || SYNONYMS.has(w.toLowerCase().replace(/[^a-z]/g, "")))
    .join(" ");
  return [...byAll, ...rank(index, nameless, 3, new Set(byAll))];
}

let index: { at: number; value: Index } | null = null;

async function eventIndex(): Promise<Index> {
  if (index && Date.now() - index.at < EVENTS_TTL_MS) return index.value;
  const list: KEvent[] = [];
  let cursor = "";
  do {
    const page = await kalshi<{ events: KEvent[]; cursor?: string }>(
      `/events?status=open&limit=200${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`,
    );
    if (!page?.events?.length) break;
    list.push(...page.events);
    cursor = page.cursor ?? "";
  } while (cursor);
  index = { at: Date.now(), value: buildIndex(list) };
  console.log(`[kalshi] indexed ${list.length} open events`);
  return index.value;
}

// ─── Claude picks the market ──────────────────────────────────────────────────

const SYSTEM = `You match a Polymarket market to the Kalshi market that settles on the same real-world outcome.
You get one Polymarket question with the outcome a trader bought, then Kalshi markets, one per line: ticker | event | YES means | rules.
Pick the Kalshi market decided by the same event and the same candidate, team or price level.
- quality "exact": same event, same candidate/team/level, same deadline or date.
- quality "close": same event and candidate/team/level, but the deadline or price source differs slightly, e.g. Polymarket "dip to $1,500 by December 31, 2026" vs Kalshi "below $1,500 in 2026".
- quality "none" with ticker "": nothing qualifies. A different level, candidate, date, or stage of a race (nomination vs general election, first round vs final winner) is not a match. When unsure, answer none.
side: "yes" if the Polymarket outcome happening makes the Kalshi market settle YES, "no" if it makes it settle NO. Polymarket "Will X win?" with outcome "No" against Kalshi "X wins" is side "no".
Names can be spelled or romanized differently on the two sites ("Puma Shen" is "Shen Bo-yang").`;

const SCHEMA = {
  type: "object",
  properties: {
    ticker:  { type: "string" },
    side:    { type: "string", enum: ["yes", "no"] },
    quality: { type: "string", enum: ["exact", "close", "none"] },
  },
  required: ["ticker", "side", "quality"],
  additionalProperties: false,
};

// The lines sharing the most rare words with the question, so Claude reads (and we pay for) fewer
export function closest(idx: Index, title: string, lines: string[], max = MAX_LINES): string[] {
  const want = new Set(tokens(title));
  const unseen = Math.log(idx.events.length + 1); // a word in no event title is the rarest kind
  // not the ticker: its digits match unrelated price levels
  const score = (l: string) => tokens(l.slice(l.indexOf(" | "))).reduce((a, t) => a + (want.has(t) ? idx.idf.get(t) ?? unseen : 0), 0);
  return lines.map((l) => ({ l, s: score(l) })).sort((a, b) => b.s - a.s).slice(0, max).map((x) => x.l);
}

let client: Anthropic | null = null;
const spent = { day: "", calls: 0, input: 0, output: 0 };

async function pick(s: SignalRef, idx: Index): Promise<KalshiMatch | null> {
  const lines: string[] = [];
  const seriesOf = new Map<string, string>();
  for (const ev of candidates(idx, s.title)) {
    const page = await kalshi<{ markets: KMarket[] }>(`/markets?event_ticker=${encodeURIComponent(ev.event_ticker)}&limit=200`);
    for (const m of (page?.markets ?? []).filter((m) => !m.status || m.status === "active").slice(0, MAX_MARKETS_EACH)) {
      seriesOf.set(m.ticker, ev.series_ticker);
      const event = ev.sub_title ? `${ev.title} (${ev.sub_title})` : ev.title;
      lines.push(`${m.ticker} | ${event} | ${m.yes_sub_title ?? ""} | ${(m.rules_primary ?? "").slice(0, 200)}`.replace(/\s+/g, " "));
    }
  }
  const none = (): KalshiMatch => ({
    conditionId: s.conditionId, outcome: s.outcome, ticker: null, series: null, side: null,
    quality: "none", checkedAt: new Date().toISOString(),
  });
  if (!lines.length) return none(); // nothing on Kalshi shares a word with it: no need to ask

  client ??= new Anthropic();
  spent.calls++;
  const res = await client.messages.create({
    model: MODEL,
    max_tokens: 4000,
    output_config: { effort: "low", format: { type: "json_schema", schema: SCHEMA } },
    system: SYSTEM,
    messages: [{
      role: "user",
      content: `Polymarket: ${s.title}\nOutcome bought: ${s.outcome}\nPolymarket end date: ${s.endDate ?? "unknown"}\n\nKalshi markets:\n${closest(idx, s.title, lines).join("\n")}`,
    }],
  });
  spent.input += res.usage.input_tokens;
  spent.output += res.usage.output_tokens;
  if (res.stop_reason !== "end_turn") return null; // refusal or cut off: leave unsaved, try next run
  const text = res.content.find((b) => b.type === "text")?.text ?? "";
  const out = JSON.parse(text) as { ticker: string; side: "yes" | "no"; quality: "exact" | "close" | "none" };
  // the model's answer is untrusted: only a ticker from the list we sent counts
  if (out.quality === "none" || !seriesOf.has(out.ticker)) return none();
  return { ...none(), ticker: out.ticker, series: seriesOf.get(out.ticker)!, side: out.side, quality: out.quality };
}

// ─── Matches and prices, refreshed after each signals refresh ─────────────────

const keyOf = (s: { conditionId: string; outcome: string }) => `${s.conditionId}::${s.outcome}`;
const matches = new Map(getKalshiMatches().map((m) => [keyOf(m), m]));
const prices  = new Map<string, { bid: number; ask: number; last: number }>();

// Each side of a market is the other's opposite, so one answer covers both
export const otherSide = (m: KalshiMatch, outcome: string): KalshiMatch =>
  ({ ...m, outcome, side: m.side === "yes" ? "no" : m.side === "no" ? "yes" : null });

const fresh = (m: KalshiMatch | undefined) => !!m && (m.quality !== "none" || Date.now() - Date.parse(m.checkedAt) <= RECHECK_NONE_MS);

// Markets users track, matched and priced along with the signals
// shortcut: in memory, so after a restart one waits until its dashboard is opened again
const wanted = new Map<string, SignalRef>();
export function wantKalshi(s: SignalRef): void {
  wanted.delete(keyOf(s));
  wanted.set(keyOf(s), s);
  if (wanted.size > 1000) wanted.delete(wanted.keys().next().value!);
}

let running = false;
let warned = false;

export async function syncKalshi(fromFeed: SignalRef[]): Promise<void> {
  if (running) return;
  running = true;
  try {
    const signals = [...fromFeed, ...wanted.values()];
    const due = signals.filter((s) => !fresh(matches.get(keyOf(s))) && !marketEnded(s.endDate));
    if (due.length && !process.env.ANTHROPIC_API_KEY) {
      if (!warned) console.warn("[kalshi] ANTHROPIC_API_KEY not set: no new Kalshi matches");
      warned = true;
    } else if (due.length) {
      const idx = await eventIndex();
      const today = new Date().toISOString().slice(0, 10);
      if (spent.day !== today) Object.assign(spent, { day: today, calls: 0, input: 0, output: 0 });
      let found = 0;
      for (const s of due) {
        try {
          const sibling = [...matches.values()].find((m) => m.conditionId === s.conditionId && m.outcome !== s.outcome && fresh(m));
          if (!sibling && spent.calls >= MAX_CALLS_PER_DAY) continue;
          const m = sibling ? otherSide(sibling, s.outcome) : await pick(s, idx);
          if (!m) continue;
          saveKalshiMatch(m);
          matches.set(keyOf(m), m);
          if (m.ticker) found++;
        } catch (e) {
          console.error(`[kalshi] match failed for "${s.title}":`, (e as Error).message);
        }
      }
      console.log(`[kalshi] checked ${due.length} market side(s), ${found} matched. Claude today: ${spent.calls} calls, ${spent.input} tokens in, ${spent.output} out`);
    }

    const tickers = [...new Set(signals.map((s) => matches.get(keyOf(s))?.ticker).filter((t): t is string => !!t))];
    for (let i = 0; i < tickers.length; i += 50) {
      const batch = tickers.slice(i, i + 50);
      const page = await kalshi<{ markets: KMarket[] }>(`/markets?tickers=${batch.join(",")}&limit=50`);
      for (const m of page?.markets ?? []) {
        prices.set(m.ticker, {
          bid: Number(m.yes_bid_dollars ?? 0), ask: Number(m.yes_ask_dollars ?? 0), last: Number(m.last_price_dollars ?? 0),
        });
      }
    }
  } catch (e) {
    console.error("[kalshi] sync failed:", (e as Error).message);
  } finally {
    running = false;
  }
}

// Kalshi's price for the same side the whales bought, or null when there's no match or no price yet
export function kalshiFor(s: { conditionId: string; outcome: string }) {
  const m = matches.get(keyOf(s));
  const p = m?.ticker ? prices.get(m.ticker) : undefined;
  if (!m?.ticker || !p) return null;
  const yes = p.bid > 0 && p.ask > 0 ? (p.bid + p.ask) / 2 : p.last; // midpoint; last trade if one side is empty
  return {
    ticker: m.ticker,
    quality: m.quality as "exact" | "close",
    price: m.side === "no" ? 1 - yes : yes,
    url: `https://kalshi.com/markets/${m.series!.toLowerCase()}`,
  };
}
