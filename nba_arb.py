import asyncio
import aiohttp

# ── Config ────────────────────────────────────────────────────────────────────
GAME_ID = "401811038"
KALSHI_T1 = "https://api.elections.kalshi.com/trade-api/v2/markets/KXNBAGAME-26APR10LACPOR-LAC"
KALSHI_T2 = "https://api.elections.kalshi.com/trade-api/v2/markets/KXNBAGAME-26APR10LACPOR-POR"
DIVERGENCE_THRESHOLD = 3  # cents — flag if |ESPN% - Kalshi mid| >= this

ESPN_PROB_URL = f"https://sports.core.api.espn.com/v2/sports/basketball/leagues/nba/events/{GAME_ID}/competitions/{GAME_ID}/probabilities?limit=1000"
ESPN_GAME_URL = f"https://site.api.espn.com/apis/site/v2/sports/basketball/nba/summary?event={GAME_ID}"

# ── Helpers ───────────────────────────────────────────────────────────────────
def abbr_from_url(url: str) -> str:
    return url.split("/")[-1].split("-")[-1]

def mid(market: dict) -> float:
    return (float(market["yes_bid_dollars"]) + float(market["yes_ask_dollars"])) / 2 * 100

# ── Poll ──────────────────────────────────────────────────────────────────────
async def poll(session: aiohttp.ClientSession):
    async with (
        session.get(ESPN_PROB_URL) as prob_res,
        session.get(ESPN_GAME_URL) as game_res,
        session.get(KALSHI_T1)     as t1_res,
        session.get(KALSHI_T2)     as t2_res,
    ):
        prob_data, game_data, t1_data, t2_data = await asyncio.gather(
            prob_res.json(content_type=None),
            game_res.json(content_type=None),
            t1_res.json(content_type=None),
            t2_res.json(content_type=None),
        )

    # ESPN: latest win probability entry
    items: list = prob_data.get("items", [])
    latest = items[-1] if items else None

    # ESPN: map team abbreviation → win probability
    competitors: list = (
        game_data.get("header", {})
                 .get("competitions", [{}])[0]
                 .get("competitors", [])
    )
    espn_win_pct: dict[str, float] = {}
    if latest:
        for c in competitors:
            abbr = c.get("team", {}).get("abbreviation")
            if abbr:
                key = "homeWinPercentage" if c["homeAway"] == "home" else "awayWinPercentage"
                espn_win_pct[abbr] = float(latest[key]) * 100

    for url, data in [(KALSHI_T1, t1_data), (KALSHI_T2, t2_data)]:
        market = data.get("market")
        abbr = abbr_from_url(url)
        if not market:
            print(f"  {abbr}: Kalshi returned no data")
            continue

        name  = market.get("yes_sub_title") or abbr
        espn  = espn_win_pct.get(abbr)
        kalshi_mid = mid(market)
        yes_bid = int(float(market["yes_bid_dollars"]) * 100)
        yes_ask = int(float(market["yes_ask_dollars"]) * 100)
        no_bid  = int(float(market["no_bid_dollars"])  * 100)
        no_ask  = int(float(market["no_ask_dollars"])  * 100)

        espn_str   = f"{espn:.1f}%" if espn is not None else "  ?  "
        divergence = (espn - kalshi_mid) if espn is not None else None
        flag = ""
        if divergence is not None and abs(divergence) >= DIVERGENCE_THRESHOLD:
            direction = ">" if divergence > 0 else "<"
            flag = f"  ⚡ ESPN {direction} Kalshi by {abs(divergence):.1f}¢"

        print(
            f"  {name:<18}  ESPN: {espn_str:>6}  "
            f"YES {yes_bid}¢/{yes_ask}¢  NO {no_bid}¢/{no_ask}¢  mid: {kalshi_mid:.0f}¢"
            + flag
        )

async def main():
    print("Polling ESPN + Kalshi every 5s... (Ctrl+C to stop)\n")
    async with aiohttp.ClientSession() as session:
        while True:
            try:
                await poll(session)
            except Exception as e:
                print(f"  error: {e}")
            await asyncio.sleep(5)

if __name__ == "__main__":
    asyncio.run(main())
