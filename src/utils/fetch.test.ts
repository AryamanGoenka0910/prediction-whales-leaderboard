import { test } from "node:test";
import assert from "node:assert/strict";
import { fetchPaged, withDeadline } from "./fetch.js";

test("fetchPaged follows cursors and stops at max", async () => {
  const urls: string[] = [];
  globalThis.fetch = (async (url: string) => {
    urls.push(url);
    const n = urls.length;
    return new Response(JSON.stringify({ data: [n, n + 10], pagination: { next_cursor: n < 5 ? `c${n}` : null } }));
  }) as typeof fetch;

  assert.deepEqual(await fetchPaged<number>("http://x/?a=1", 3), [1, 11, 2]);
  assert.deepEqual(urls, ["http://x/?a=1", "http://x/?a=1&cursor=c1"]);

  urls.length = 0;
  assert.equal((await fetchPaged<number>("http://x/?a=1", 100)).length, 10); // ends on null cursor
});

test("memo caches per key and stops loading new keys once the minute's budget is spent", async () => {
  const { memo, Busy } = await import("./fetch.js");
  let loads = 0;
  const cache = memo<number>(60_000, 10);
  const load = async () => ++loads;

  assert.equal(await cache("a", load), 1);
  assert.equal(await cache("a", load), 1); // hit: no new load
  for (let i = 0; i < 29; i++) await cache(`k${i}`, load); // 30 misses in all
  assert.equal(loads, 30);
  await assert.rejects(cache("new", load), Busy); // budget spent, nothing stale to serve
  assert.equal(await cache("k28", load), 30);      // cached keys still served
  assert.equal(loads, 30);
});

test("withDeadline: gives up on a call that never settles, even when aborted", async () => {
  let aborted = false;
  await assert.rejects(withDeadline(20, (signal) => {
    signal.addEventListener("abort", () => { aborted = true; });
    return new Promise(() => {});
  }), /no answer in 0.02s/);
  assert.ok(aborted);
  assert.equal(await withDeadline(1000, async () => 7), 7);
  await assert.rejects(withDeadline(1000, async () => { throw new Error("HTTP 500"); }), /HTTP 500/);
});
