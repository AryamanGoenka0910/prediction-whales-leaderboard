import { test } from "node:test";
import assert from "node:assert/strict";
import { fetchPaged } from "./fetch.js";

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
