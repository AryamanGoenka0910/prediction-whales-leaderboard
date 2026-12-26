export interface RetryOptions {
  retries?: number;
  initialDelayMs?: number;
}

// Always settles within ms. Aborting isn't enough: a reply cut off while the machine slept once never settled,
// aborted or not, and the refresh waiting on it blocked every later one.
export function withDeadline<T>(ms: number, run: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const controller = new AbortController();
  let timer: NodeJS.Timeout;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(new Error(`no answer in ${ms / 1000}s`));
      controller.abort();
    }, ms);
  });
  return Promise.race([run(controller.signal), late]).finally(() => clearTimeout(timer));
}

export async function fetchWithRetry<T>(
  url: string,
  options: RetryOptions = {}
): Promise<T> {
  const { retries = 3, initialDelayMs = 300 } = options;

  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      return await withDeadline(20_000, async (signal) => {
        const res = await fetch(url, { headers: { "User-Agent": "mentions-leaderboard/1.0" }, signal });

        if (res.status === 404) {
          return null as T;
        }

        if (!res.ok) {
          throw new Error(`HTTP ${res.status}: ${res.statusText} — ${url}`);
        }

        return (await res.json()) as T;
      });
    } catch (err) {
      if (attempt === retries) throw err;
      const delay = initialDelayMs * 2 ** attempt;
      console.warn(`  [retry ${attempt + 1}/${retries}] ${url} — ${(err as Error).message}`);
      await sleep(delay);
    }
  }

  throw new Error("unreachable");
}

interface Page<T> { data: T[] | null; pagination?: { next_cursor?: string | null } }

// Data API v2: every list is { data, pagination } and pages by opaque cursor.
export async function fetchPaged<T>(url: string, max: number): Promise<T[]> {
  const out: T[] = [];
  let cursor: string | null | undefined;
  do {
    const page = await fetchWithRetry<Page<T> | null>(
      cursor ? `${url}&cursor=${encodeURIComponent(cursor)}` : url
    );
    out.push(...(page?.data ?? []));
    cursor = page?.pagination?.next_cursor;
  } while (cursor && out.length < max);
  return out.slice(0, max);
}

export async function batchedPromiseAll<T, R>(
  items: T[],
  fn: (item: T) => Promise<R>,
  batchSize: number,
  delayBetweenBatchesMs = 200
): Promise<R[]> {
  const results: R[] = [];

  for (let i = 0; i < items.length; i += batchSize) {
    const batch = items.slice(i, i + batchSize);
    const batchResults = await Promise.all(batch.map(fn));
    results.push(...batchResults);

    if (i + batchSize < items.length) {
      await sleep(delayBetweenBatchesMs);
    }
  }

  return results;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// ─── Cache for public pages that fan out to Polymarket ────────────────────────

// Thrown when the miss budget is spent and there is nothing stale to serve
export class Busy extends Error {}

// Cache misses across every memo on the same budget: public pages pick the key, and each miss makes several Polymarket
// calls from the same IP the refresh uses, so a crawler must not be able to spend its rate limit
export const missBudget = (perMinute: number) => ({ perMinute, start: 0, misses: 0 });
const publicPages = missBudget(30);

// Cache per key for ttlMs, at most maxEntries; failed loads are dropped so the next request retries
export function memo<T>(ttlMs: number, maxEntries = 500, budget = publicPages) {
  const hits = new Map<string, { at: number; value: Promise<T> }>();
  return (key: string, load: () => Promise<T>): Promise<T> => {
    const hit = hits.get(key);
    if (hit && Date.now() - hit.at < ttlMs) return hit.value;
    if (Date.now() - budget.start >= 60_000) Object.assign(budget, { start: Date.now(), misses: 0 });
    if (budget.misses >= budget.perMinute) return hit ? hit.value : Promise.reject(new Busy("busy, try again shortly"));
    budget.misses++;
    const value = load();
    hits.delete(key); // re-insert so Map order is age order
    hits.set(key, { at: Date.now(), value });
    value.catch(() => { if (hits.get(key)?.value === value) hits.delete(key); });
    if (hits.size > maxEntries) hits.delete(hits.keys().next().value!);
    return value;
  };
}
