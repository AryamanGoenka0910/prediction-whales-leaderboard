import { fetchPaged, fetchWithRetry, batchedPromiseAll } from "../utils/fetch.js";

const DATA_API = "https://data-api.polymarket.com";

export interface Position {
  proxyWallet: string;
  asset: string;
  conditionId: string;
  size: number;
  avgPrice: number;
  curPrice: number;
  initialValue: number;
  currentValue: number;
  cashPnl: number;
  percentPnl: number;
  realizedPnl: number;
  outcome: "Yes" | "No" | string;
  title: string | null;
  slug: string | null;
  eventSlug: string | null;
  endDate: string | null;
  icon: string | null;
  redeemable: boolean;
}

interface RawPosition {
  proxy_wallet?: string;
  token_id?: string;
  condition_id?: string;
  current_size?: number | string;
  avg_price?: number | string;
  current_price?: number | string;
  total_cost_usdc?: number | string;
  current_value?: number | string;
  total_pnl?: number | string | null;
  percent_pnl?: number | string | null;
  realized_pnl?: number | string | null;
  outcome?: string;
  title?: string | null;
  slug?: string | null;
  event_slug?: string | null;
  end_date?: string | null;
  last_event_at?: number | null;
  icon?: string | null;
  redeemable?: boolean;
}

export interface ClosedPosition {
  proxyWallet: string;
  conditionId: string;
  realizedPnl: number;
  size: number;
  outcome: string;
  title: string | null;
  slug: string | null;
  endDate: string | null;
}

const FINISHED_ROWS = 50;

// A trader's most recent finished bets. A losing bet settles at $0 with nothing to collect, so it is never "closed":
// it stays in Polymarket's REDEEMABLE list. Counting only CLOSED hid most losses (50 wins, 0 losses for some traders).
export function finishedPositions(wallet: string, closed: RawPosition[], uncollected: RawPosition[]): ClosedPosition[] {
  return [...closed, ...uncollected]
    .sort((x, y) => (y.last_event_at ?? 0) - (x.last_event_at ?? 0))
    .slice(0, FINISHED_ROWS)
    .map((r) => ({
      proxyWallet: r.proxy_wallet ?? wallet,
      conditionId: r.condition_id ?? "",
      realizedPnl: Number(r.total_pnl ?? r.realized_pnl ?? 0), // an uncollected result is still in unrealized_pnl
      size: Number(r.current_size ?? 0),
      outcome: r.outcome ?? "Unknown",
      title: r.title ?? null,
      slug: r.slug ?? null,
      // v2 end_date is the market's date, not when the trader closed; scoring wants recency of the close
      endDate: r.last_event_at ? new Date(r.last_event_at * 1000).toISOString() : r.end_date ?? null,
    }));
}

export async function fetchClosedPositions(wallet: string): Promise<ClosedPosition[]> {
  const latest = (status: string) => fetchPaged<RawPosition>(
    `${DATA_API}/v2/positions?user=${wallet}&status=${status}&limit=${FINISHED_ROWS}&sortBy=TIMESTAMP&sortDirection=DESC`, FINISHED_ROWS);
  const [closed, uncollected] = await Promise.all([latest("CLOSED"), latest("REDEEMABLE")]);
  return finishedPositions(wallet, closed, uncollected);
}

// Open positions for each distinct wallet, a few at a time; null where the fetch failed
export async function fetchPositionsByWallet(wallets: string[]): Promise<Map<string, Position[] | null>> {
  const unique = [...new Set(wallets)];
  const lists = await batchedPromiseAll(unique, (w) => fetchPositions(w).catch(() => null), 5, 200);
  return new Map(unique.map((w, i) => [w, lists[i]]));
}

export async function fetchPositions(wallet: string): Promise<Position[]> {
  // status defaults to OPEN on v2
  const url = `${DATA_API}/v2/positions?user=${wallet}&limit=500`;
  const raw = await fetchPaged<RawPosition>(url, 5000);

  return raw.map((r): Position => ({
    proxyWallet: r.proxy_wallet ?? wallet,
    asset: r.token_id ?? "",
    conditionId: r.condition_id ?? "",
    size: Number(r.current_size ?? 0),
    avgPrice: Number(r.avg_price ?? 0),
    curPrice: Number(r.current_price ?? 0),
    initialValue: Number(r.total_cost_usdc ?? 0),
    currentValue: Number(r.current_value ?? 0),
    cashPnl: Number(r.total_pnl ?? 0),
    percentPnl: Number(r.percent_pnl ?? 0),
    realizedPnl: Number(r.realized_pnl ?? 0),
    outcome: r.outcome ?? "Unknown",
    title: r.title ?? null,
    slug: r.slug ?? null,
    eventSlug: r.event_slug ?? null,
    endDate: r.end_date ?? null,
    icon: r.icon ?? null,
    redeemable: r.redeemable ?? false,
  }));
}

export interface Trade {
  tx: string;
  wallet: string;
  conditionId: string;
  outcome: string;
  side: "BUY" | "SELL";
  size: number;
  price: number;
  ts: number; // unix seconds
  title: string | null;
  eventSlug: string | null;
  icon: string | null;
  name: string | null; // the trader's display name
}

interface RawTrade {
  name?: string | null;
  transaction_hash?: string;
  condition_id?: string;
  outcome?: string;
  side?: string;
  size?: number | string;
  price?: number | string;
  timestamp?: number;
  title?: string | null;
  event_slug?: string | null;
  icon?: string | null;
}

export async function fetchTrades(wallet: string): Promise<Trade[]> {
  const raw = await fetchPaged<RawTrade>(`${DATA_API}/v2/trades?user=${wallet}&limit=50`, 50);
  return raw
    .filter((r) => r.transaction_hash && r.condition_id && r.timestamp && (r.side === "BUY" || r.side === "SELL"))
    .map((r): Trade => ({
      tx: r.transaction_hash!,
      wallet,
      conditionId: r.condition_id!,
      outcome: r.outcome ?? "Unknown",
      side: r.side as "BUY" | "SELL",
      size: Number(r.size ?? 0),
      price: Number(r.price ?? 0),
      ts: r.timestamp!,
      title: r.title || null,
      eventSlug: r.event_slug || null,
      icon: r.icon || null,
      name: r.name || null,
    }));
}

// One trader holding both sides of a market (market makers, hedgers) is betting only on the difference:
// each Yes+No pair pays $1 whatever happens. Keep the bigger side, shrunk to the net shares; drop a flat book.
export function netPositions(positions: Position[]): Position[] {
  const byCondition = new Map<string, Position[]>();
  for (const p of positions) (byCondition.get(p.conditionId) ?? byCondition.set(p.conditionId, []).get(p.conditionId)!).push(p);
  const out: Position[] = [];
  for (const legs of byCondition.values()) {
    if (legs.length === 1) { out.push(legs[0]); continue; }
    const [top, ...rest] = [...legs].sort((a, b) => b.size - a.size);
    const size = top.size - rest.reduce((s, p) => s + p.size, 0);
    if (size > 1e-6) out.push({ ...top, size, currentValue: size * top.curPrice, initialValue: size * top.avgPrice });
  }
  return out;
}

// ─── Trader profile and market detail ─────────────────────────────────────────

// Keep at most n points, evenly spaced, always including the last
export function thin<T>(points: T[], n: number): T[] {
  if (points.length <= n) return points;
  const step = (points.length - 1) / (n - 1);
  return Array.from({ length: n }, (_, i) => points[Math.round(i * step)]);
}

interface RawPnlPoint { timestamp: number; economic_pnl?: number | null; volume?: number | null }

// Total value of open positions. Summing fetchPositions takes 15s for traders with thousands of them.
export async function fetchPortfolioValue(wallet: string): Promise<number | null> {
  return (await fetchWithRetry<{ data: { value?: number } | null }>(`${DATA_API}/v2/value?user=${wallet}`))?.data?.value ?? null;
}

export async function fetchTraderStats(wallet: string) {
  const [stats, pnl] = await Promise.all([
    fetchWithRetry<{ data: { trades?: number; biggest_win?: number; join_date?: number; all_time_pnl?: RawPnlPoint | null } | null }>(
      `${DATA_API}/v2/user-stats?user=${wallet}`
    ),
    fetchWithRetry<{ data: { points?: RawPnlPoint[] } | null }>(`${DATA_API}/v2/user-pnl?user=${wallet}&interval=1m`),
  ]);
  const s = stats?.data;
  return {
    markets:    s?.trades ?? null, // Polymarket's "trades" here counts distinct markets traded
    biggestWin: s?.biggest_win ?? null,
    joinedAt:   s?.join_date ?? null,
    allTimePnl: s?.all_time_pnl?.economic_pnl ?? null,
    volume:     s?.all_time_pnl?.volume ?? null,
    // 30 days of hourly points, thinned for a chart
    pnl: thin((pnl?.data?.points ?? []).filter((p) => p.economic_pnl != null), 120)
      .map((p) => ({ t: p.timestamp, v: p.economic_pnl! })),
  };
}

interface RawToken { token_id?: string; outcome?: string; outcome_index?: number; title?: string; event_slug?: string; closed?: boolean; resolved?: boolean; final_price?: number | null }
interface RawHolder { proxy_wallet?: string; name?: string; amount?: number; avg_price?: number; current_value?: number; total_pnl?: number; outcome_index?: number }

const fetchTokens = async (conditionId: string) =>
  (await fetchPaged<RawToken>(`${DATA_API}/v2/tokens?condition=${conditionId}`, 10))
    .filter((t) => t.token_id)
    .sort((a, b) => (a.outcome_index ?? 0) - (b.outcome_index ?? 0));

// One side of a market for a dashboard row: two calls, where the full market page makes four or more
export async function fetchMarketQuote(conditionId: string, outcome: string) {
  const token = (await fetchTokens(conditionId)).find((t) => t.outcome === outcome);
  if (!token) return null;
  const history = (await fetchWithRetry<{ data: { timestamp: number; price: number }[] | null }>(
    `${DATA_API}/v2/prices-history?token_id=${token.token_id}&interval=1d`
  ))?.data ?? [];
  return {
    title: token.title ?? null,
    closed: !!token.closed,
    finalPrice: token.resolved ? token.final_price ?? null : null,
    price: history.at(-1)?.price ?? null,
    priceDayAgo: history[0]?.price ?? null,
  };
}

export async function fetchMarketDetail(conditionId: string) {
  const tokens = await fetchTokens(conditionId);
  if (tokens.length === 0) return null;

  const [histories, holderGroups] = await Promise.all([
    Promise.all(tokens.map((t) =>
      fetchWithRetry<{ data: { timestamp: number; price: number }[] | null }>(
        `${DATA_API}/v2/prices-history?token_id=${t.token_id}&interval=1m`
      ).then((r) => thin(r?.data ?? [], 150).map((p) => ({ t: p.timestamp, v: p.price })))
    )),
    fetchWithRetry<{ data: { holders?: RawHolder[] }[] | null }>(
      `${DATA_API}/v2/holders?condition=${conditionId}&include_pnl=true&limit=20`
    ),
  ]);
  const holders = (holderGroups?.data ?? []).flatMap((g) => g.holders ?? []);

  return {
    conditionId,
    title: tokens[0].title ?? null,
    eventSlug: tokens[0].event_slug ?? null,
    closed: !!tokens[0].closed,
    outcomes: tokens.map((t, i) => ({
      outcome: t.outcome ?? `Outcome ${i + 1}`,
      resolved: !!t.resolved,
      finalPrice: t.final_price ?? null,
      history: histories[i],
      holders: holders
        .filter((h) => h.outcome_index === (t.outcome_index ?? i) && h.proxy_wallet)
        .map((h) => ({
          wallet: h.proxy_wallet!,
          name: h.name || null,
          shares: h.amount ?? 0,
          avgPrice: h.avg_price ?? null,
          value: h.current_value ?? null,
          pnl: h.total_pnl ?? null,
        })),
    })),
  };
}
