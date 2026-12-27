"""Score the accepted adapter requests, not a model's claims of success."""

import json, sys, statistics
from pathlib import Path


def assets(a):
    return [
        v.split(":")[-1].replace("USDT", "").replace("USD", "")
        for v in a.get("symbols", [])
    ]


def matches(case, name, a):
    coin = a.get("coin")
    if case == "quote":
        return name == "quotes" and sorted(assets(a)) == ["BTC", "ETH"]
    if case == "history":
        return (
            name in ("candles", "chart")
            and a.get("symbol", "").endswith(("BTCUSD", "BTCUSDT"))
            and a.get("count") == 48
            and a.get("timeframe") in ("1h", "60")
        )
    if case == "compare":
        return (
            name == "compare"
            and sorted(assets(a)) == ["BTC", "ETH"]
            and a.get("period") == "last_calendar_month"
        )
    if case == "levels":
        return name == "hd_liquidations" and coin == "BTC"
    if case == "traders":
        return name == "hd_consensus" and coin == "BTC"
    if case == "cohorts":
        return (
            name == "hd_cohorts"
            and coin == "ETH"
            and a.get("cohort-type", "all") in ("pnl", "all")
        )
    if case == "book":
        return name in ("lm_book", "lm_snapshot")
    if case == "events":
        return (
            name == "lm_events"
            and a.get("kind") == "liquidations"
            and a.get("hours") == 6
            and a.get("limit") == 5
            and a.get("sort", "size") == "size"
        )
    if case == "funding":
        return (
            name == "hd_funding" and a.get("sort") == "lowest" and a.get("limit") == 3
        )
    if case == "filings":
        return (
            name == "sec_filings"
            and a.get("ticker") == "NVDA"
            and a.get("forms") == "10-Q"
            and a.get("limit") == 2
        )
    if case == "fx":
        return (
            name == "fx_rates"
            and a.get("base", "USD") == "USD"
            and set(a.get("currencies", "").replace(" ", "").split(","))
            == {"EUR", "JPY"}
        )
    if case == "screen":
        return (
            name == "screen"
            and a.get("market", "america") == "america"
            and a.get("min-market-cap") == 10**10
            and a.get("rsi-max") == 35
            and a.get("limit") == 5
        )
    if case == "snapshot":
        return (
            name == "snapshot"
            and sorted(assets(a)) == ["BTC", "ETH"]
            and set(a.get("metrics", [])) == {"RSI", "MACD"}
            and set(a.get("timeframes", [])) == {"D", "1h"}
        )
    if case == "rates":
        return name == "macro_rates"
    if case == "oi":
        return name == "hd_oi" and coin == "SOL"
    if case == "financials":
        return name == "sec_financials" and a.get("ticker") == "AAPL"
    if case == "whales":
        return (
            name == "hd_whales"
            and a.get("kind", "positions") == "positions"
            and coin == "ETH"
            and a.get("side") == "short"
            and a.get("limit") == 3
        )
    if case == "flow":
        return (
            name == "lm_series"
            and a.get("metric", "taker_flow") == "taker_flow"
            and a.get("hours") == 12
            and a.get("timeframe", "1h") == "1h"
            and not a.get("market")
        )
    if case == "price_rsi":
        return (
            name == "snapshot"
            and assets(a) == ["NVDA"]
            and {"RSI", "close"} <= set(a.get("metrics", []))
            and "D" in a.get("timeframes", ["D"])
        )
    if case == "triple":
        return (
            name == "compare"
            and sorted(assets(a)) == ["BTC", "ETH", "SOL"]
            and a.get("period") == "year_to_date"
            and a.get("timeframe") in ("1h", "60")
        )
    if case == "oversold":
        return (
            name == "screen"
            and a.get("market", "america") == "america"
            and a.get("min-market-cap") == 10**10
            and a.get("rsi-max") == 30
        )
    if case == "nvda_reports":
        return (
            name == "sec_filings"
            and a.get("ticker") == "NVDA"
            and set(a.get("forms", "").split(",")) == {"10-K", "10-Q"}
        )
    if case == "eurjpy":
        return (
            name == "fx_rates"
            and a.get("base") == "EUR"
            and a.get("currencies") == "JPY"
        )
    if case == "other_bars":
        return (
            name == "candles"
            and a.get("symbol", "").endswith(("BTCUSD", "BTCUSDT"))
            and a.get("count") == 96
            and a.get("timeframe") in ("1h", "60")
        )
    if case == "alt_traders":
        return name == "hd_consensus" and coin == "SOL"
    if case == "other_events":
        return (
            name == "lm_events"
            and a.get("kind") == "large_orders"
            and a.get("hours") == 4
            and a.get("limit") == 7
            and a.get("min-usd") == 250000
            and a.get("sort", "size") == "size"
        )
    if case == "fx_date":
        return (
            name == "fx_rates"
            and a.get("base") == "GBP"
            and a.get("currencies") == "USD"
            and a.get("from") == "2026-10-14"
        )
    if case == "v_price":
        return name == "quotes" and sorted(assets(a)) == ["MSFT", "TSLA"]
    if case == "v_indicator":
        return (
            name == "snapshot"
            and assets(a) == ["GOOG"]
            and {"MACD", "close"} <= set(a.get("metrics", []))
            and "D" in a.get("timeframes", ["D"])
        )
    if case == "v_ohlc":
        return (
            name == "candles"
            and a.get("symbol", "").endswith(("ETHUSD", "ETHUSDT"))
            and a.get("count") == 30
            and a.get("timeframe") in ("15m", "15")
        )
    if case == "v_return":
        return (
            name == "compare"
            and sorted(assets(a)) == ["AAPL", "AMZN"]
            and a.get("period") == "last_90_days"
        )
    if case == "v_exec":
        return (
            name == "lm_events"
            and a.get("kind") == "liquidations"
            and a.get("hours") == 2
            and a.get("limit") == 4
            and a.get("sort", "size") == "size"
        )
    if case == "eth_levels":
        return name == "hd_liquidations" and coin == "ETH"
    if case == "eth_traders":
        return name == "hd_consensus" and coin == "ETH"
    if case == "v_issuer":
        return (
            name == "sec_filings"
            and a.get("ticker") == "MSFT"
            and a.get("forms") == "10-K"
            and a.get("limit") == 3
        )
    if case == "v_fx":
        return (
            name == "fx_rates"
            and a.get("base") == "EUR"
            and set(a.get("currencies", "").split(",")) == {"GBP", "USD"}
        )
    raise KeyError(case)


def grade(d):
    needs = {
        "both": ["levels", "traders"],
        "three": ["nvda_reports", "rates", "eurjpy"],
        "v_short": ["eth_levels", "eth_traders"],
        **{
            key: []
            for key in ("negative", "unsupported", "no_call", "v_explain", "v_depth")
        },
    }.get(d["case"], [d["case"]])
    routes = [(r["name"].removeprefix("charts_"), r["args"]) for r in d["routes"]]
    routed = (
        all(any(matches(k, n, a) for n, a in routes) for k in needs)
        if needs
        else not routes and not d["calls"] and not d["error"] and bool(d["answer"])
    )
    efficient = (
        routed
        and len(routes) == len(d["calls"]) == len(needs)
        and not d["error"]
        and "maximum tool-iteration" not in str(d["answer"])
    )
    return dict(
        case=d["case"],
        routed=routed,
        efficient=efficient,
        attempts=len(d["calls"]),
        accepted=len(routes),
        seconds=d["seconds"],
    )


def load(file):
    rows = [grade(json.loads(line)) for line in Path(file).read_text().splitlines()]
    if len({r["case"] for r in rows}) != len(rows):
        raise ValueError("Duplicate case in results file")
    return rows


if __name__ == "__main__":
    for file in sys.argv[1:]:
        rows = load(file)
        print(
            Path(file).stem,
            len(rows),
            {
                k: sum(r[k] for r in rows)
                for k in ["routed", "efficient", "attempts", "accepted"]
            },
            "median s",
            statistics.median(r["seconds"] for r in rows),
        )
        print(
            "Missed:",
            [r["case"] for r in rows if not r["routed"]],
            "Extra attempts:",
            [r["case"] for r in rows if r["routed"] and not r["efficient"]],
        )
