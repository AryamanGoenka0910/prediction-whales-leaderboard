import { fetchPaged, batchedPromiseAll } from "../utils/fetch.js";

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

export async function fetchClosedPositions(wallet: string): Promise<ClosedPosition[]> {
  const url = `${DATA_API}/v2/positions?user=${wallet}&status=CLOSED&limit=50&sortBy=TIMESTAMP&sortDirection=DESC`;
  const raw = await fetchPaged<RawPosition>(url, 50);
  return raw.map((r): ClosedPosition => ({
    proxyWallet: r.proxy_wallet ?? wallet,
    conditionId: r.condition_id ?? "",
    realizedPnl: Number(r.realized_pnl ?? 0),
    size: Number(r.current_size ?? 0),
    outcome: r.outcome ?? "Unknown",
    title: r.title ?? null,
    slug: r.slug ?? null,
    // v2 end_date is the market's date, not when the trader closed; scoring wants recency of the close
    endDate: r.last_event_at ? new Date(r.last_event_at * 1000).toISOString() : r.end_date ?? null,
  }));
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
}

interface RawTrade {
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
    }));
}
