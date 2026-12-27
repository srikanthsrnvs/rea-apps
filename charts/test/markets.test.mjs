import test from 'node:test';
import assert from 'node:assert/strict';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { marketTools } from '../src/markets-definitions.mjs';
import { planMarketCall as plan, executeMarket, marketSummary, marketError } from '../src/markets.mjs';
import { cohortSnapshot } from '../src/providers/cohort-snapshot.mjs';
import { createCharts } from '../src/service.mjs';

const bin = fileURLToPath(new URL('../bin/markets', import.meta.url));
const expected = [
  'markets_quote',
  'markets_history',
  'markets_scan',
  'markets_perps',
  'markets_liquidity',
  'markets_research',
];
const privatePattern =
  /hyperdash|liquiditymapper|tradingview|charts_|\b(?:hd|lm)_|callback|auth_|password|providerName/iu;
test('CLI and MCP advertise the same read-only Markets tools', async () => {
  const cli = spawnSync(process.execPath, [bin, 'tools'], { encoding: 'utf8' });
  assert.equal(cli.status, 0);
  assert.doesNotMatch(cli.stdout, privatePattern);
  assert.deepEqual(JSON.parse(cli.stdout).tools, marketTools);
  assert.deepEqual(
    marketTools.map((t) => t.name),
    expected,
  );
  const client = new Client({ name: 'markets-test', version: '1' });
  try {
    await client.connect(
      new StdioClientTransport({ command: process.execPath, args: [bin, 'mcp'], stderr: 'pipe' }),
    );
    const { tools } = await client.listTools();
    assert.deepEqual(tools.map((t) => t.name).sort(), [...expected].sort());
    assert.doesNotMatch(JSON.stringify(tools), privatePattern);
    for (const tool of tools) assert.equal(tool.annotations.readOnlyHint, true);
    for (const [name, args] of [
      ['markets_perps', { metric: 'funding', address: 'wrong' }],
      ['markets_scan', { kind: 'search' }],
      ['markets_quote', { symbols: ['UNKNOWN'] }],
      ['markets_history', { symbols: ['BTC'], period: 'last_30_days', from: '2025-01-01' }],
    ]) {
      const r = await client.callTool({ name, arguments: args });
      assert.equal(r.isError, true);
      assert.equal(r.structuredContent.error.code, 'INVALID_ARGUMENT');
      assert.doesNotMatch(JSON.stringify(r), privatePattern);
    }
  } finally {
    await client.close();
  }
});
test('batch prices, snapshots, candles, comparison and filters route without guessing an exchange', () => {
  assert.deepEqual(plan('markets_quote', { symbols: ['bitcoin', 'ETH', 'NASDAQ:AMD'] }), {
    tool: 'charts_quotes',
    arguments: { symbols: ['COINBASE:BTCUSD', 'COINBASE:ETHUSD', 'NASDAQ:AMD'] },
  });
  assert.equal(plan('quote', { symbols: ['NVDA'], metrics: ['RSI', 'MACD'] }).tool, 'charts_snapshot');
  assert.deepEqual(plan('history', { symbols: ['Bitcoin'], timeframe: '1h', count: 48 }).arguments, {
    symbol: 'COINBASE:BTCUSD',
    timeframe: '1h',
    count: 48,
  });
  assert.deepEqual(
    plan('history', { symbols: ['BTC', 'ETH'], period: 'last_calendar_month' }).arguments,
    {
      symbols: ['COINBASE:BTCUSD', 'COINBASE:ETHUSD'],
      period: 'last_calendar_month',
      'include-data': true,
    },
  );
  assert.equal(
    plan('history', { symbols: ['NVDA'], from: '2026-12-01' }).arguments.from,
    '2026-12-01T00:00:00Z',
  );
  assert.deepEqual(
    plan('scan', { kind: 'screen', min_market_cap: 1e10, rsi_max: 35, limit: 5 }).arguments,
    { 'min-market-cap': 1e10, 'rsi-max': 35, limit: 5 },
  );
  assert.equal(plan('scan', { kind: 'active' }).arguments.kind, 'mostActive');
  assert.equal(plan('scan', { kind: 'search', query: 'manufacturer' }).tool, 'charts_symbols_search');
});
test('every perps, liquidity and research metric has an explicit bounded route', () => {
  const routes = {
    perps: {
      liquidations: ['hd_liquidations', { coin: 'BTC' }],
      stops: ['hd_stops', { coin: 'BTC' }],
      top_traders: ['hd_consensus', { coin: 'ETH' }],
      cohorts: ['hd_cohorts', { cohort_type: 'pnl', coin: 'BTC' }],
      funding: ['hd_funding', { sort: 'lowest', limit: 3 }],
      open_interest: ['hd_oi', { coin: 'SOL' }],
      whales: ['hd_whales', { side: 'short', coin: 'ETH' }],
      deposits: ['hd_whales', { min_usd: 1e6 }],
      leaderboard: ['hd_whales', { sort: 'pnl' }],
      sentiment: ['hd_sentiment', { coin: 'BTC' }],
      wallet: ['hd_wallet', { address: '0x' + 'a'.repeat(40) }],
      pulse: ['hd_pulse'],
      hlp: ['hd_hlp'],
      venue_share: ['hd_hlp'],
      etf_flows: ['hd_hlp', { coin: 'BTC' }],
      options_iv: ['hd_options', { coin: 'BTC' }],
    },
    liquidity: {
      book: ['lm_book'],
      coverage: ['lm_coverage'],
      snapshot: ['lm_snapshot'],
      large_orders: ['lm_events'],
      liquidation_events: ['lm_events', { hours: 6, limit: 5 }],
      price: ['lm_series'],
      taker_flow: ['lm_series'],
      liquidations: ['lm_series'],
      open_interest: ['lm_series'],
    },
    research: {
      filings: ['sec_filings', { ticker: 'NVDA', forms: '10-Q' }],
      financials: ['sec_financials', { ticker: 'AAPL' }],
      search: ['sec_search', { query: 'expense' }],
      rates: ['macro_rates'],
      fx: ['fx_rates', { base: 'USD', currencies: 'EUR,JPY' }],
      defi: ['defi_tvl', { query: 'aave', limit: 5 }],
      stablecoins: ['defi_stablecoins', { limit: 5 }],
      fear_greed: ['crypto_fear_greed', { limit: 7 }],
    },
  };
  for (const [group, cases] of Object.entries(routes)) {
    const metrics = marketTools.find((d) => d.command === group).inputSchema.properties.metric.enum;
    assert.deepEqual([...metrics].sort(), Object.keys(cases).sort());
    for (const [metric, [name, fields]] of Object.entries(cases))
      assert.equal(plan(group, { metric, ...fields }).tool, 'charts_' + name);
  }
  assert.equal(plan('perps', { metric: 'liquidations', coin: 'Bitcoin' }).arguments.coin, 'BTC');
  assert.equal(plan('perps', { metric: 'top_traders', coin: 'COINBASE:BTCUSD' }).arguments.coin, 'BTC');
  assert.equal(plan('liquidity', { metric: 'liquidation_events' }).arguments.kind, 'liquidations');
  assert.equal(
    plan('perps', { metric: 'whales', side: 'long', coin: 'ETH' }).arguments.kind,
    'positions',
  );
});
test('invalid combinations fail before any request or credential access', async () => {
  for (const [name, args] of [
    ['quote', { symbols: ['BTC', 'bitcoin'] }],
    ['quote', { symbols: ['AAPL'], timeframes: ['1h'] }],
    ['history', { symbols: ['BTC'], from: '2026-02-31' }],
    ['history', { symbols: ['BTC'], timeframe: 'bad' }],
    ['scan', { kind: 'search', query: 'a', rsi_max: 70 }],
    ['scan', { kind: 'screen', rsi_min: 70, rsi_max: 30 }],
    ['perps', { metric: 'funding', address: '0x0' }],
    ['perps', { metric: 'wallet', address: '0x0' }],
    ['perps', { metric: 'liquidations', interval: '1h' }],
    ['perps', { metric: 'whales', tool: 'anything' }],
    ['liquidity', { metric: 'book', market: 'ETH' }],
    ['liquidity', { metric: 'price', market: 'venue:ETHUSD' }],
    ['liquidity', { metric: 'large_orders', hours: 3, from: '2026-01-01' }],
    ['research', { metric: 'fx', currencies: 'EUR,XX' }],
    ['research', { metric: 'rates', ticker: 'NVDA' }],
    ['research', { metric: 'filings' }],
    ['charts_hd_call', { tool: 'anything' }],
  ]) {
    await assert.rejects(
      executeMarket(
        {
          execute() {
            assert.fail('network access');
          },
        },
        name,
        args,
      ),
      (e) => e.code === 'INVALID_ARGUMENT',
    );
  }
});
test('OHLC rows stay in structured results and out of model context', async () => {
  const service = createCharts({
    store: { load: async () => null },
    sdk: {
      getCandles: async () => [1, 2, 3].map((time) => ({ time, open: 2, close: 2, high: 3, low: 1 })),
    },
  });
  const single = await executeMarket(service, 'history', { symbols: ['BTC'], count: 3 });
  assert.equal(single.data.length, 3);
  const text = marketSummary(single);
  assert.equal(text.data, undefined);
  assert.equal(text.summary.observations, 3);
  assert.equal(text.summary.high.value, 3);
  assert.equal(text.summary.low.value, 1);
  assert.equal(text.summary.rangePercent, 200);
  assert.match(text.summaryNote, /Do not repeat this call/u);
  assert.equal(text.latestBar.time, 3);
  const compare = await executeMarket(service, 'history', { symbols: ['BTC', 'ETH'], count: 3 });
  assert.ok(compare.data.chart.rows);
  assert.equal(marketSummary(compare).data.chart.rows, undefined);
});
test('models receive clean responses, timestamps, partial warnings and actionable pagination', async () => {
  const service = {
    execute: async () => ({
      status: 'partial',
      provider: 'hyperdash',
      fetchedAt: 'now',
      data: {
        hyperdashUrl: 'https://hyperdash.com/user',
        hyperdash_links: {},
        mark: null,
        t: 12,
        stats: { error: 'sensitive' },
      },
      warnings: ['partial'],
      viewerUrl: 'http://localhost',
      upstreamTool: 'hidden',
    }),
  };
  const r = await executeMarket(service, 'perps', { metric: 'top_traders', coin: 'BTC' });
  assert.doesNotMatch(JSON.stringify(r), /hyperdash|sensitive|localhost|hidden/iu);
  assert.equal(r.data.mark, null);
  assert.equal(r.data.t, 12);
  assert.equal(r.status, 'partial');
  const page = await executeMarket(
    { execute: async () => ({ nextRequest: { tool: 'charts_screen' }, pagination: { nextOffset: 5 } }) },
    'scan',
    { kind: 'screen', rsi_min: 25, limit: 5 },
  );
  assert.deepEqual(page.nextRequest, {
    tool: 'markets_scan',
    arguments: { kind: 'screen', rsi_min: 25, limit: 5, offset: 5 },
  });
  assert.doesNotMatch(JSON.stringify(marketError(new Error('secret'))), /secret/u);
});
test('cohorts select the latest aligned observation even with oldest-first data or an incomplete new hour', () => {
  const rows = Array.from({ length: 80 }, (_, i) => ({
    t: 1000 * (1 + Math.floor(i / 2)),
    coin: 'BTC',
    cohort_type: 'pnl',
    cohort: i % 2 ? 'rekt' : 'profitable',
  }));
  rows.push({ ...rows[0], t: 41000 });
  for (const data of [rows, [...rows].reverse()]) {
    const got = cohortSnapshot({ data });
    assert.deepEqual(
      got.data.map((r) => r.t),
      [40000, 40000],
    );
    assert.equal(got.newerPartialObservation, true);
    assert.equal(got.incomplete, false);
    assert.equal(got.asOf, '1970-01-01T00:00:40.000Z');
  }
});
test('failures use static error text, fiat-source gaps stay visible and absent coins never imply a BTC forecast', async () => {
  const unavailable = await executeMarket(
    {
      execute: async () => {
        throw Object.assign(new Error('secret'), { code: 'PROVIDER_ERROR' });
      },
    },
    'research',
    { metric: 'rates' },
  );
  assert.equal(unavailable.status, 'error');
  assert.doesNotMatch(JSON.stringify(unavailable), /secret/);
  const make = (data) => ({ execute: async () => ({ status: 'ok', data }) });
  const rates = await executeMarket(make({ nyFedReferenceRates: [] }), 'research', { metric: 'rates' });
  assert.equal(rates.status, 'partial');
  const totals = await executeMarket(make([]), 'perps', { metric: 'liquidations' });
  assert.equal(totals.scope, 'all markets');
  assert.match(totals.scopeNote, /Supply coin/u);
  const wrong = await executeMarket(make({ coin: 'ETH' }), 'liquidity', { metric: 'book' });
  assert.equal(wrong.status, 'error');
  const opt = await executeMarket(make({ coin: 'BTC', venue: 'Deribit' }), 'perps', { metric: 'options_iv', coin: 'BTC' });
  assert.equal(opt.source, 'Deribit');
});
test('model-only MCP deduplicates candles while renderer mode keeps all 48 bars', async () => {
  for (const renderer of [true, false]) {
    const script = `
      import {createMarketsServer} from './src/markets-mcp.mjs';
      import {StdioServerTransport} from '@modelcontextprotocol/server/stdio';
      const service={execute:async()=>({status:'ok',summary:{observations:48},coverage:{returnedBars:48},
        data:Array.from({length:48},(_,time)=>({time,close:100+time}))})};
      await createMarketsServer({service,renderer:${renderer}}).connect(new StdioServerTransport());
    `;
    const client = new Client({ name: 'markets-summary', version: '1' });
    try {
      await client.connect(
        new StdioClientTransport({
          command: process.execPath,
          args: ['--input-type=module', '--eval', script],
          cwd: fileURLToPath(new URL('..', import.meta.url)),
          stderr: 'pipe',
        }),
      );
      const r = await client.callTool({
        name: 'markets_history',
        arguments: { symbols: ['BTC'], timeframe: '1h', count: 48 },
      });
      const text = JSON.parse(r.content[0].text);
      assert.equal(text.latestBar.close, 147);
      if (renderer) assert.equal(r.structuredContent.data.length, 48);
      else {
        assert.deepEqual(r.structuredContent, text);
        assert.equal(text.fullDataLocation, undefined);
        assert.equal(text.data, undefined);
      }
    } finally {
      await client.close();
    }
  }
});

import { executePlan, readPlan, validatePlan } from '../src/markets-plan.mjs';

test('planner validates the entire batch before the first adapter call', async () => {
  const quote = { op: 'quote', symbols: ['ETH'] };
  let calls = 0;
  const service = {
    execute: async () => {
      calls++;
      return { status: 'ok' };
    },
  };
  for (const bad of [
    { requests: [quote, { op: 'auth' }] },
    { requests: [quote, { op: 'perps', metric: 'raw_call' }] },
    { requests: [quote, { op: 'quote', symbols: ['Ethereum'] }] },
    { requests: [quote, { op: 'liquidity', metric: 'book', coin: 'ETH' }] },
    { requests: [quote, { op: 'liquidity', metric: 'book' }] },
    { requests: [quote], extra: true },
    { requests: Array(7).fill(quote) },
  ])
    await assert.rejects(executePlan(service, bad), { code: 'INVALID_ARGUMENT' });
  assert.deepEqual(await executePlan(service, { requests: [] }), { status: 'ok', results: [] });
  assert.equal(calls, 0);
  assert.deepEqual(validatePlan({ requests: [{ op: 'liquidity', coin: 'BTC', metric: 'book' }] }), [
    { op: 'liquidity', args: { metric: 'book' } },
  ]);
});
test('planner distinguishes data availability, partial failure, and rendering', async () => {
  const payload = {
    requests: [
      { op: 'history', symbols: ['BTC'], timeframe: '1h', count: 2 },
      { op: 'research', metric: 'rates' },
    ],
  };
  const service = {
    execute: async (name) => {
      if (name === 'charts_candles')
        return {
          status: 'ok',
          data: [{ close: 1 }, { close: 2 }],
          summary: { observations: 2 },
          coverage: { returnedBars: 2 },
        };
      throw new Error('confidential upstream diagnostic');
    },
  };
  for (const renderer of [true, false]) {
    const { status, results } = await executePlan(service, payload, { renderer });
    assert.equal(status, 'partial');
    assert.equal(results[0].result.rendered, false);
    assert.equal(renderer ? results[0].result.data.length : results[0].result.latestBar.close, 2);
    assert.equal(results[1].result.status, 'error');
    assert.doesNotMatch(JSON.stringify(results), /confidential/);
  }
});
test('request parser rejects oversized or malformed JSON and the CLI validates without fetching', async () => {
  await assert.rejects(readPlan(['{wrong']), { code: 'INVALID_ARGUMENT' });
  await assert.rejects(readPlan([' '.repeat(32768), '{}']), { code: 'INVALID_ARGUMENT' });
  const cli = (arg, input = '') => spawnSync(process.execPath, [bin, arg], { input, encoding: 'utf8' });
  const prompt = JSON.parse(cli('prompt').stdout).prompt;
  assert.doesNotMatch(prompt, privatePattern);
  const plan = {
    requests: [{ op: 'quote', symbols: ['NVDA'], metrics: ['close', 'RSI'], timeframes: ['D'] }],
  };
  assert.deepEqual(JSON.parse(cli('check', JSON.stringify(plan)).stdout).requests, plan.requests);
  assert.equal(cli('run', '{"requests":[]} trailing prose').status, 1);
});

test('expanded macro/commodity/crypto tickers, crypto screen, valuation metrics, and parallel cross-provider plans work', async () => {
  assert.deepEqual(plan('quote', { symbols: ['GOLD', 'SPX', 'VIX', 'US10Y', 'IBIT', 'AAVE'] }).arguments.symbols, [
    'TVC:GOLD',
    'SP:SPX',
    'CBOE:VIX',
    'TVC:US10Y',
    'NASDAQ:IBIT',
    'COINBASE:AAVEUSD',
  ]);
  assert.equal(
    plan('quote', { symbols: ['NVDA'], metrics: ['close', 'market_cap', 'pe', 'rating'], timeframes: ['D'] }).tool,
    'charts_snapshot',
  );
  assert.equal(
    plan('scan', { kind: 'screen', market: 'crypto', rsi_max: 35, sort_by: 'change', limit: 5 }).arguments.market,
    'crypto',
  );
  // Cross-provider plans run buckets in parallel while preserving result order
  const order = [];
  let inFlight = 0;
  let maxConcurrent = 0;
  const service = {
    execute: async (tool) => {
      inFlight++;
      maxConcurrent = Math.max(maxConcurrent, inFlight);
      await new Promise((r) => setTimeout(r, tool === 'charts_quotes' ? 40 : 25));
      order.push(tool);
      inFlight--;
      return { status: 'ok', data: { tool } };
    },
  };
  const out = await executePlan(service, {
    requests: [
      { op: 'quote', symbols: ['BTC'] },
      { op: 'perps', metric: 'top_traders', coin: 'BTC' },
      { op: 'research', metric: 'rates' },
    ],
  });
  assert.equal(out.status, 'ok');
  assert.ok(maxConcurrent >= 2, `Expected concurrent cross-provider execution, got maxConcurrent=${maxConcurrent}`);
  assert.deepEqual(
    out.results.map((r) => r.op),
    ['quote', 'perps', 'research'],
  );
});
