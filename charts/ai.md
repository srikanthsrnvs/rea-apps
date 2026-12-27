# Markets agent guide

Choose the tool by the data requested. Copy the full name from the host's tool list. Use bare tickers for common assets (stocks, ETFs, crypto, SPX, VIX, DXY, GOLD, US10Y). Keep an explicit exchange when the user supplies one. If the ticker is unknown, search and use the returned exchange-qualified symbol. Batch symbols and avoid repeating a successful lookup.

| Request | Tool | Arguments |
| --- | --- | --- |
| Price of two assets | `markets_quote` | `{"symbols":["BTC","NVDA"]}` |
| Indicators & valuation | `markets_quote` | `{"symbols":["NVDA"],"metrics":["close","RSI","market_cap","pe"],"timeframes":["D"]}` |
| A chart | `markets_history` | `{"symbols":["BTC"],"timeframe":"1h","count":48}` |
| Compare returns and correlation | `markets_history` | `{"symbols":["BTC","ETH"],"period":"last_calendar_month"}` |
| Resolve an unfamiliar ticker | `markets_scan` | `{"kind":"search","query":"Nvidia"}` |
| Stock or crypto screener | `markets_scan` | `{"kind":"screen","market":"america","min_market_cap":10000000000,"rsi_max":35,"limit":5}` |
| Projected liquidation clusters | `markets_perps` | `{"metric":"liquidations","coin":"BTC"}` |
| Stop-loss / take-profit clusters | `markets_perps` | `{"metric":"stops","coin":"BTC"}` |
| Long and short positioning | `markets_perps` | `{"metric":"top_traders","coin":"BTC"}` |
| Performance groups | `markets_perps` | `{"metric":"cohorts","coin":"BTC","cohort_type":"pnl"}` |
| Lowest funding | `markets_perps` | `{"metric":"funding","sort":"lowest","limit":3}` |
| Deribit options implied volatility | `markets_perps` | `{"metric":"options_iv","coin":"BTC"}` |
| Resting BTC order book | `markets_liquidity` | `{"metric":"book"}` |
| Actual past BTC liquidations | `markets_liquidity` | `{"metric":"liquidation_events","hours":6,"limit":5}` |
| Corporate disclosures | `markets_research` | `{"metric":"filings","ticker":"NVDA","forms":"10-Q","limit":2}` |
| Reported earnings (TTM/margins/FCF) | `markets_research` | `{"metric":"financials","ticker":"AAPL"}` |
| US rates & Treasury yield curve | `markets_research` | `{"metric":"rates"}` |
| Currency conversion | `markets_research` | `{"metric":"fx","base":"USD","currencies":"JPY,EUR"}` |
| DeFi TVL / stablecoins / Fear & Greed | `markets_research` | `{"metric":"defi","query":"aave"}` / `{"metric":"stablecoins"}` / `{"metric":"fear_greed"}` |

Use one market history call per comparison. Choose a named calendar period or explicit dates. The final candle can still be open. The host needs the structured data to draw a chart. Only say it is displayed when the host confirms rendering.

Keep the coin on follow-up questions. The liquidity recorder covers BTC only. When asked for other coins' multi-venue depth, explain that limit. Distinguish estimated levels, executed liquidations, bid/ask depth and trader exposure. Position sizes and trader counts have different denominators. Match timestamps before comparing groups. Report gaps and stale observations. A successful fetch alone establishes no observation time.

For adapter development see [maintenance notes](docs/adapter-guide.md) and [authentication](docs/auth-protocol.md).
