import { test } from "node:test";
import assert from "node:assert/strict";
import { buildIndex, candidates, tokens } from "./kalshi.js";

test("tokens: Polymarket wording maps to Kalshi's, day numbers dropped, object keys safe", () => {
  const t = tokens("Will Bitcoin dip to $45,000 by December 31, 2026?");
  for (const w of ["btc", "low", "45000", "decem", "2026"]) assert.ok(t.includes(w), w);
  assert.ok(!t.includes("31"));
  assert.deepEqual(tokens("Marine Le Pen"), ["marin", "pen"]);
  assert.deepEqual(tokens("constructor toString"), ["const", "tostr"]);
});

test("candidates: a nameless championship event still makes the list behind team-specific ones", () => {
  const ev = (event_ticker: string, title: string) => ({ event_ticker, series_ticker: event_ticker.split("-")[0], title });
  const events = [
    ev("KXNBA-27", "2027 Pro Basketball Champion"),
    ...Array.from({ length: 8 }, (_, i) => ev(`KXTEAM${i}-27`, `Oklahoma City Thunder stat ${i} (2027)`)),
    ...Array.from({ length: 40 }, (_, i) => ev(`KXOTHER${i}-27`, `Unrelated market ${i}`)),
  ];
  const got = candidates(buildIndex(events), "Will Oklahoma City Thunder win the 2027 NBA Finals?").map((e) => e.event_ticker);
  assert.ok(got.includes("KXNBA-27"), got.join(","));
  assert.ok(got.length <= 9);
});
