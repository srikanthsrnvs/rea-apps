# Markets

Markets combines market feeds, perpetual positioning, multi-venue Bitcoin liquidity, corporate disclosures, interest rates and foreign exchange. An agent chooses a question and an asset. The service selects the data source. The default server exposes six read-only tools.

## Quick start

Use Node 24.21 or newer. From this directory run the following commands.

```sh
npm ci --ignore-scripts
node bin/markets tools
node bin/markets quote --symbols '["BTC","ETH"]'
node bin/markets history --symbols '["BTC"]' --timeframe 1h --count 48 --agent-view
node bin/markets history --symbols '["BTC","ETH"]' --period last_calendar_month --agent-view
node bin/markets scan --kind screen --min_market_cap 10000000000 --rsi_max 35 --limit 5
node bin/markets perps --metric top_traders --coin BTC
node bin/markets liquidity --metric book
node bin/markets research --metric filings --ticker NVDA --forms 10-Q --limit 2
```

On Linux the repository installer accepts `--markets-only`. The physical directory and the original executable retain their old names so existing integrations can migrate independently.

## Planning with a smaller model

Use the prompt from `node bin/markets prompt` as the planner instruction. Send the question with “Return the Markets requests JSON for” and give the model no other tools during this step. Validate the resulting JSON before dispatch. The planner permits up to six distinct reads. An empty list means no lookup. The planner requires an explicit BTC asset for recorder requests. The validated MCP arguments omit this fixed asset.

```sh
plan='{"requests":[{"op":"history","symbols":["BTC"],"timeframe":"1h","count":48},{"op":"perps","metric":"top_traders","coin":"BTC"}]}'
printf '%s' "$plan" | node bin/markets check
printf '%s' "$plan" | node bin/markets run
```

Use `check` for validation only. Use the original plan with `run` for compact results or `run --renderer` for full series. Read the status and warnings for every result. The [Hermes comparison](eval/markets/README.md) includes an interactive local invocation and test results.

## MCP in Hermes

Use the following entry under the profile's `mcp_servers` key. Register just this server for Markets.

```yaml
mcp_servers:
  markets:
    command: /absolute/path/to/node
    args: [/absolute/path/to/rea-apps/charts/bin/markets, mcp]
    supports_parallel_tool_calls: false
    timeout: 45
```

Read the [model guide](ai.md) for examples and coverage. Default MCP sends the same compact JSON in both channels so Hermes can deduplicate it. Use `markets mcp --renderer` to retain the complete structured dataset for a chart client. The private Symphony broker enables this automatically. A history request prepares a dataset. The host displays it. A source may return delayed, partial or empty observations. Check the observation time and warnings before describing freshness.

## Availability and verification

Pricing and research support public reads. Some derivatives data require the host's existing authorized connector. Cross-venue liquidity requires the Bitcoin recorder on the host. Credentials stay in the adapter layer. The Markets server has no login, transaction, arbitrary RPC, filesystem or viewer-control tools.

Use `npm test` for deterministic checks. The [evaluation harness](eval/markets/README.md) runs a local model in an isolated Hermes profile. The [compatibility reference](docs/compatibility.md) covers the original CLI, account linking, interactive editor and installation. The [adapter guide](docs/adapter-guide.md) documents maintenance constraints.
