import { test } from "node:test";
import assert from "node:assert/strict";
import { buildIndex, candidates, closest, gameMarket, otherDay, otherSide, tokens } from "./kalshi.js";

test("tokens: Polymarket wording maps to Kalshi's, day numbers dropped, object keys safe", () => {
  const t = tokens("Will Bitcoin dip to $45,000 by December 31, 2026?");
  for (const w of ["btc", "low", "45000", "dec", "2026"]) assert.ok(t.includes(w), w);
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
  assert.ok(got.length <= 12);
});

test("closest: the matching market survives the cut to a few lines", () => {
  const idx = buildIndex([{ event_ticker: "A", series_ticker: "A", title: "How low will BTC get in December?" }, { event_ticker: "B", series_ticker: "B", title: "Next NATO chief" }]);
  const lines = [...Array.from({ length: 60 }, (_, i) => `T${i} | How low will BTC get in December? | Below $${70 + i},000.00`), "ZEC-45000 | How low will ZEC get in December? | Below $20.00", "HIT | How low will BTC get in December? | Below $45,000.00"];
  const got = closest(idx, "Will Bitcoin dip to $45,000 in December?", lines, 5);
  assert.equal(got.length, 5);
  assert.ok(got[0].startsWith("HIT"));
});

test("otherSide flips the Kalshi side and keeps a no-match a no-match", () => {
  const m = { conditionId: "c", outcome: "Yes", ticker: "T", series: "S", side: "yes" as const, quality: "exact" as const, checkedAt: "" };
  assert.deepEqual([otherSide(m, "No").side, otherSide(m, "No").outcome], ["no", "No"]);
  assert.equal(otherSide({ ...m, ticker: null, side: null, quality: "none" }, "No").side, null);
});

test("candidates: an event the question fully covers makes the list behind ones about the person", () => {
  const ev = (event_ticker: string, title: string) => ({ event_ticker, series_ticker: event_ticker.split("-")[0], title });
  const events = [
    ev("KXPRESPERSON-28", "2028 U.S. Presidential Election winner?"),
    ...Array.from({ length: 8 }, (_, i) => ev(`KXN${i}-28`, `Gavin Newsom 2028 presidential election thing number${i}`)),
    ...Array.from({ length: 5 }, (_, i) => ev(`KXC${i}-28`, `Uninsured rate${i} and 2028 outcome`)),
    ...Array.from({ length: 60 }, (_, i) => ev(`KXOTHER${i}-27`, `Unrelated market${i}`)),
  ];
  const got = candidates(buildIndex(events), "Will Gavin Newsom win the 2028 US Presidential Election?").map((e) => e.event_ticker);
  assert.ok(got.includes("KXPRESPERSON-28"), got.join(","));
});

test("gameMarket: the same game by team codes and date; never a spread, a total or another day", () => {
  const events = ["KXNBAGAME-26DEC23UTANYK", "KXNBAGAME-26DEC27UTASAC", "KXNHLGAME-26DEC26MTLVGK"].map((event_ticker) => ({ event_ticker }));
  const game = (eventSlug: string | null, title: string, outcome: string) => gameMarket({ conditionId: "c", eventSlug, title, outcome }, events);
  assert.equal(game("nba-uta-nyk-2026-12-23", "Jazz vs. Knicks", "Knicks")?.ticker, "KXNBAGAME-26DEC23UTANYK-NYK");
  assert.equal(game("nba-uta-nyk-2026-12-23", "Jazz vs. Knicks", "Jazz")?.ticker, "KXNBAGAME-26DEC23UTANYK-UTA");
  assert.equal(game("nhl-las-mon-2026-12-26", "Golden Knights vs. Canadiens", "Canadiens")?.ticker, "KXNHLGAME-26DEC26MTLVGK-MTL");
  assert.equal(game("nba-uta-nyk-2026-12-23", "Spread: Knicks (-8.5)", "Knicks"), null);
  assert.equal(game("nba-uta-nyk-2026-12-23", "Jazz vs. Knicks: O/U 221.5", "Over"), null);
  assert.equal(game("nba-uta-nyk-2026-12-24", "Jazz vs. Knicks", "Knicks"), null);
  assert.equal(game("2028-election", "Will X win?", "Yes"), undefined);
});

test("otherDay: a price on one day never matches another day; deadlines are left to Claude", () => {
  const title = "Will the price of Bitcoin be above $46,000 on December 23?";
  assert.equal(otherDay(title, "KXBTCD-26DEC2517-T45999.99"), true);
  assert.equal(otherDay(title, "KXBTCD-26DEC2317-T45999.99"), false);
  assert.equal(otherDay("Will Bitcoin dip to $40,000 by December 31, 2026?", "KXBTCMINY-27JAN01-40000.00"), false);
});
