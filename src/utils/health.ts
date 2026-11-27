// Stale when no market refreshed within 3 refresh intervals. A grace period after startup
// (the first refresh takes a while) counts as healthy.
export function healthStatus(
  updatedAt: (string | null)[], startedAt: number, refreshMinutes: number, now = Date.now(),
): { ok: boolean; lastRefresh: string | null } {
  const times = updatedAt.flatMap((t) => (t ? [Date.parse(t)] : []));
  const last = times.length ? Math.max(...times) : null;
  const limit = 3 * refreshMinutes * 60_000;
  const ok = last !== null ? now - last <= limit : now - startedAt <= limit;
  return { ok, lastRefresh: last === null ? null : new Date(last).toISOString() };
}
