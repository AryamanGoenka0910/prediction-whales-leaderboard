export interface RetryOptions {
  retries?: number;
  initialDelayMs?: number;
}

export async function fetchWithRetry<T>(
  url: string,
  options: RetryOptions = {}
): Promise<T> {
  const { retries = 3, initialDelayMs = 300 } = options;

  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const res = await fetch(url, {
        headers: { "User-Agent": "mentions-leaderboard/1.0" },
        signal: AbortSignal.timeout(20_000), // a hung call must not stall the whole refresh
      });

      if (res.status === 404) {
        return null as T;
      }

      if (!res.ok) {
        throw new Error(`HTTP ${res.status}: ${res.statusText} — ${url}`);
      }

      return (await res.json()) as T;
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
