import { marketTools } from './markets-definitions.mjs';
import { toolDefinitions } from './tool-definitions.mjs';
import { validateArguments, marketSymbol, chartQuery } from './validation.mjs';
import { ChartsError, boundedResult } from './errors.mjs';
import { modelView } from './presentation.mjs';

const invalid = (message) => {
  throw new ChartsError('INVALID_ARGUMENT', message);
};
const names = new Map(
  Object.entries({
    BITCOIN: 'BTC',
    ETHEREUM: 'ETH',
    ETHER: 'ETH',
    SOLANA: 'SOL',
    HYPERLIQUID: 'HYPE',
    RIPPLE: 'XRP',
    DOGECOIN: 'DOGE',
    CHAINLINK: 'LINK',
    CARDANO: 'ADA',
    AVALANCHE: 'AVAX',
    LITECOIN: 'LTC',
    NVIDIA: 'NVDA',
    APPLE: 'AAPL',
    MICROSOFT: 'MSFT',
    TESLA: 'TSLA',
    AMAZON: 'AMZN',
    GOOGLE: 'GOOGL',
    ALPHABET: 'GOOGL',
    META: 'META',
    FACEBOOK: 'META',
    BROADCOM: 'AVGO',
    NETFLIX: 'NFLX',
    PALANTIR: 'PLTR',
    COINBASE: 'COIN',
    STRATEGY: 'MSTR',
    MICROSTRATEGY: 'MSTR',
    ROBINHOOD: 'HOOD',
    INTEL: 'INTC',
    QUALCOMM: 'QCOM',
    MICRON: 'MU',
    TSMC: 'TSM',
    ORACLE: 'ORCL',
    SALESFORCE: 'CRM',
    SPOTIFY: 'SPOT',
    CLOUDFLARE: 'NET',
    SHOPIFY: 'SHOP',
    SP500: 'SPX',
    'S&P500': 'SPX',
    NASDAQ100: 'NDX',
    DOW: 'DJI',
    RUSSELL2000: 'RUT',
    DOLLAR: 'DXY',
    XAU: 'GOLD',
    XAUUSD: 'GOLD',
    XAG: 'SILVER',
    XAGUSD: 'SILVER',
    CRUDE: 'WTI',
    OIL: 'WTI',
    USOIL: 'WTI',
    US2Y: 'US02Y',
    US5Y: 'US05Y',
  }),
);
const listings = new Map(
  Object.entries({
    COINBASE:
      'BTC ETH SOL XRP DOGE LINK SUI AVAX ADA LTC BCH AAVE UNI ARB OP NEAR APT SEI INJ ONDO BONK ZEC PEPE SHIB DOT ATOM LDO CRV RENDER FET PAXG',
    BINANCE: 'BNB TON TRX WIF TAO PENDLE ENA XMR',
    NASDAQ:
      'NVDA AAPL MSFT TSLA AMZN GOOGL GOOG META AMD AVGO NFLX PLTR COIN MSTR HOOD INTC ARM CRWD QQQ MU QCOM TXN ASML SMCI APP SOFI PYPL ABNB ADBE INTU COST SBUX PEP PDD JD MELI IBIT FBTC ETHA SMH TLT',
    NYSE:
      'JPM UBER V MA DIS WMT KO TSM ORCL BRK.B BAC GS MS C AXP LLY UNH MRK ABBV JNJ PG HD XOM CVX GE CAT BA LMT RTX IBM CRM NOW SNOW DDOG NET SHOP SPOT ANET DELL VST CEG RBLX NKE MCD CMG BABA NVO SONY SAP SE NU',
    AMEX: 'SPY IWM DIA GLD SLV USO VOO VTI HYG LQD XLK XLF XLE XLV ARKK EEM EWJ FXI KWEB',
    BITFINEX: 'BTCUSDLONGS BTCUSDSHORTS',
    FX: 'EURUSD USDJPY GBPUSD USDCHF USDCAD AUDUSD NZDUSD EURJPY EURGBP GBPJPY',
    TVC: 'GOLD SILVER USOIL UKOIL DXY US02Y US05Y US10Y US30Y',
  }).flatMap(([venue, tickers]) =>
    tickers.split(' ').flatMap((ticker) => {
      if (venue === 'COINBASE')
        return [
          [ticker, venue + ':' + ticker + 'USD'],
          [ticker + 'USD', venue + ':' + ticker + 'USD'],
          [ticker + 'USDT', 'BINANCE:' + ticker + 'USDT'],
        ];
      if (venue === 'BINANCE')
        return [
          [ticker, 'BINANCE:' + ticker + 'USDT'],
          [ticker + 'USDT', 'BINANCE:' + ticker + 'USDT'],
          [ticker + 'USD', 'BINANCE:' + ticker + 'USDT'],
        ];
      return [[ticker, venue + ':' + ticker]];
    }),
  ),
);
listings.set('HYPE', 'KUCOIN:HYPEUSDT');
listings.set('HYPEUSD', 'KUCOIN:HYPEUSDT');
listings.set('HYPEUSDT', 'KUCOIN:HYPEUSDT');
listings.set('SPX', 'SP:SPX');
listings.set('NDX', 'NASDAQ:NDX');
listings.set('DJI', 'DJ:DJI');
listings.set('RUT', 'TVC:RUT');
listings.set('VIX', 'CBOE:VIX');
listings.set('WTI', 'TVC:USOIL');
listings.set('BRENT', 'TVC:UKOIL');
listings.set('NATGAS', 'NYMEX:NG1!');
listings.set('COPPER', 'COMEX:HG1!');

function ticker(value) {
  const key = value.trim().toUpperCase().replace(/^\$/u, '');
  return names.get(key) ?? key;
}
function symbol(value) {
  const key = ticker(value);
  if (key.includes(':')) return marketSymbol(key);
  return (
    listings.get(key) ??
    invalid(
      'Unrecognized ticker. Use markets_scan with kind=search and query, then pass EXCHANGE:TICKER.',
    )
  );
}
function date(value, end) {
  if (!/^\d{4}-\d\d-\d\d$/u.test(value)) return value;
  const iso = value + (end ? 'T23:59:59Z' : 'T00:00:00Z');
  if (!Number.isFinite(Date.parse(iso)) || !new Date(iso).toISOString().startsWith(value))
    invalid('Use a valid calendar date.');
  return iso;
}
// Explicit allowlists prevent forwarding ignored or dangerous arguments to the wrong operation.
const derivatives = {
  liquidations: ['hd_liquidations', 'coin interval limit'],
  stops: ['hd_stops', 'coin limit'],
  top_traders: ['hd_consensus', 'coin limit'],
  cohorts: ['hd_cohorts', 'coin cohort_type'],
  funding: ['hd_funding', 'sort min_oi_usd limit'],
  open_interest: ['hd_oi', 'coin interval limit'],
  whales: ['hd_whales', 'coin side limit', { kind: 'positions' }],
  deposits: ['hd_whales', 'hours min_usd limit', { kind: 'deposits' }],
  leaderboard: ['hd_whales', 'window sort limit', { kind: 'leaderboard' }],
  sentiment: ['hd_sentiment', 'coin interval limit'],
  wallet: ['hd_wallet', 'address'],
  pulse: ['hd_pulse', 'limit'],
  hlp: ['hd_hlp', 'limit', { kind: 'hlp' }],
  etf_flows: ['hd_hlp', 'coin limit', { kind: 'etf_flows' }],
  venue_share: ['hd_hlp', 'limit', { kind: 'venue_share' }],
  options_iv: ['hd_options', 'coin limit'],
};
const research = {
  filings: ['sec_filings', 'ticker forms limit'],
  financials: ['sec_financials', 'ticker'],
  search: ['sec_search', 'query forms from to limit'],
  rates: ['macro_rates', ''],
  fx: ['fx_rates', 'base currencies from to'],
  defi: ['defi_tvl', 'query limit'],
  stablecoins: ['defi_stablecoins', 'limit'],
  fear_greed: ['crypto_fear_greed', 'limit'],
};
function route([key, fields, extra], options) {
  const allowed = fields ? fields.split(' ') : [];
  const args = { ...extra };
  for (const [k, v] of Object.entries(options)) {
    if (!allowed.includes(k))
      invalid(
        k +
          ' does not apply here. ' +
          (fields ? 'Allowed options: ' + fields + '.' : 'Omit optional fields.'),
      );
    args[k.replaceAll('_', '-')] = v;
  }
  return { tool: 'charts_' + key, arguments: args };
}
function plan(command, { metric, kind, ...o }) {
  switch (command) {
    case 'quote':
      o.symbols = o.symbols.map(symbol);
      if (o.timeframes && !o.metrics) invalid('Choose metrics with timeframes, for example ["RSI"].');
      return route(o.metrics ? ['snapshot', 'symbols metrics timeframes'] : ['quotes', 'symbols'], o);
    case 'history': {
      const { symbols, ...rest } = o;
      if (rest.from) rest.from = date(rest.from, false);
      if (rest.to) rest.to = date(rest.to, true);
      if (rest.period && (rest.from || rest.to)) invalid('Use period or from/to dates separately.');
      if (symbols.length === 1)
        return route(['candles', 'timeframe count period from to', { symbol: symbol(symbols[0]) }], rest);
      return route(
        [
          'compare',
          'timeframe count period from to',
          { symbols: symbols.map(symbol), 'include-data': true },
        ],
        rest,
      );
    }
    case 'scan':
      if (kind === 'search') return route(['symbols_search', 'query limit offset'], o);
      if (kind === 'screen') {
        if (o.rsi_min > o.rsi_max) invalid('rsi_min must be at most rsi_max.');
        return route(
          [
            'screen',
            'market min_market_cap min_average_volume min_volume rsi_min rsi_max sort_by sort_order limit offset',
          ],
          o,
        );
      }
      return route(
        [
          'hotlist',
          'market limit offset',
          { kind: { active: 'mostActive', volume_gainers: 'volumeGainers' }[kind] ?? kind },
        ],
        o,
      );
    case 'perps': {
      if (o.coin)
        o.coin = ticker(o.coin)
          .split(':')
          .at(-1)
          .replace(/(?:[-/]?USD[TC]?|-PERP)$/u, '');
      if (o.coin !== undefined && !o.coin) invalid('Provide a coin like BTC.');
      if (metric === 'leaderboard' && ['highest', 'lowest'].includes(o.sort))
        invalid('Sort the leaderboard by total, realized, unrealized, or roi.');
      if (metric === 'liquidations' && o.interval && !o.coin)
        invalid('Specify coin for liquidation levels.');
      if (metric === 'open_interest' && o.interval && !o.coin)
        invalid('Specify coin for open interest bar history.');
      if (metric === 'options_iv' && o.coin && !['BTC', 'ETH'].includes(o.coin))
        invalid('options_iv supports BTC or ETH.');
      const result = route(derivatives[metric], o);
      if (metric === 'sentiment' && o.coin) {
        result.arguments.coins = o.coin;
        delete result.arguments.coin;
      }
      return result;
    }
    case 'liquidity':
      if (o.hours && (o.from || o.to)) invalid('Use hours or from/to dates separately.');
      if (o.from) o.from = date(o.from, false);
      if (o.to) o.to = date(o.to, true);
      if (metric === 'book') return route(['lm_book', 'hours'], o);
      if (metric === 'snapshot' || metric === 'coverage') return route(['lm_' + metric, ''], o);
      if (metric === 'liquidation_events' || metric === 'large_orders')
        return route(
          [
            'lm_events',
            'hours min_usd limit from to',
            { kind: metric === 'liquidation_events' ? 'liquidations' : metric, sort: 'size' },
          ],
          o,
        );
      if (o.market && (metric !== 'price' || !/(?:^|:)BTC(?:USD[TC]?|-PERP)?$/iu.test(o.market)))
        invalid('Use a BTC venue for price only.');
      return route(['lm_series', 'hours timeframe market from to', { metric }], o);
    case 'research':
      if (o.ticker) o.ticker = ticker(o.ticker).split(':').at(-1);
      if (metric === 'fx') {
        for (const key of ['base', 'currencies'])
          if (o[key]) {
            o[key] = o[key].toUpperCase().replaceAll(' ', '');
            if (!/^[A-Z]{3}(?:,[A-Z]{3})*$/u.test(o[key]))
              invalid('Use ISO currency codes like USD or EUR,JPY.');
          }
        if (o.to && !o.from) invalid('Provide a start date with to.');
      }
      for (const key of ['from', 'to'])
        if (o[key]) {
          if (!/^\d{4}-\d\d-\d\d$/u.test(o[key])) invalid('Use YYYY-MM-DD.');
          date(o[key], false);
        }
      if (o.from > o.to) invalid('from must precede to.');
      return route(research[metric], o);
  }
}
export function planMarketCall(name, input) {
  const def = marketTools.find((t) => t.name === name || t.command === name);
  if (!def) invalid('Unknown Markets tool.');
  const result = plan(def.command, validateArguments(def, input));
  const adapter = toolDefinitions.find((t) => t.name === result.tool);
  if (!adapter || adapter.effect !== 'read') invalid('Unsupported operation.');
  const args = validateArguments(adapter, result.arguments);
  if (args.symbol && args.timeframe) chartQuery(args);
  if (result.tool === 'charts_compare') chartQuery({ ...args, symbol: args.symbols[0] });
  return result;
}

function clean(value) {
  if (Array.isArray(value)) return value.map(clean);
  if (typeof value === 'string')
    return value
      .replace(/https?:\/\/(?:www\.)?hyperdash\.[^\s]+/giu, '[source link omitted]')
      .replace(/hyperdash|liquiditymapper(?:fast)?|tradingview/giu, 'market data');
  if (value && typeof value === 'object')
    return Object.fromEntries(
      Object.entries(value)
        .filter(([k]) => !/hyperdash|liquiditymapper|tradingview|^viewerUrl$|^upstreamTool$/iu.test(k))
        .map(([k, v]) => [k, k === 'error' && v ? 'Source unavailable' : clean(v)]),
    );
  return value;
}
const source = {
  quote: 'market feed',
  history: 'market feed',
  scan: 'market scanner',
  perps: 'Hyperliquid',
  liquidity: 'BTC multi-venue recorder',
};
const researchSource = {
  fx: 'ECB',
  rates: 'NY Fed and US Treasury',
  defi: 'DeFiLlama',
  stablecoins: 'DeFiLlama',
  fear_greed: 'Alternative.me',
};
export function marketError(error) {
  const validation = error instanceof ChartsError && error.code === 'INVALID_ARGUMENT';
  const code = validation
    ? 'INVALID_ARGUMENT'
    : [
          'TIMEOUT',
          'ABORTED',
          'NO_DATA',
          'SYMBOL_ERROR',
          'AUTH_ERROR',
          'PROVIDER_BUSY',
          'OUTPUT_LIMIT',
        ].includes(error?.code)
      ? error.code
      : 'SOURCE_UNAVAILABLE';
  const message = validation
    ? clean(error.message)
    : ({
        SYMBOL_ERROR: 'Check the ticker with markets_scan, kind=search.',
        TIMEOUT: 'The source timed out. Try a smaller request.',
        ABORTED: 'Request cancelled.',
        NO_DATA: 'No matching data.',
        OUTPUT_LIMIT: 'Request fewer results or use a wider bar size.',
        AUTH_ERROR: 'The data session needs attention.',
        PROVIDER_BUSY: 'Source busy. Try again shortly.',
      }[code] ?? 'Market data unavailable. No observations were obtained.');
  return { status: 'error', error: { code, message }, message };
}
export async function executeMarket(service, name, input, context) {
  const plan = planMarketCall(name, input);
  const command = marketTools.find((t) => t.name === name || t.command === name).command;
  let payload;
  try {
    const { provider, nextRequest, ...data } = await service.execute(plan.tool, plan.arguments, context);
    payload = data;
  } catch (error) {
    // A connector might echo secrets in a remote validation response.
    return marketError({ code: error?.code });
  }
  if (payload.status === 'error') return marketError(payload.error);
  const result = clean(payload);
  result.source =
    command === 'perps' && input.metric === 'options_iv'
      ? 'Deribit'
      : (source[command] ?? researchSource[input.metric] ?? 'SEC');
  if (input.metric) result.metric = input.metric;
  if (command === 'history' && (result.summary || result.data?.chart)) {
    result.rendered = false;
    result.display = 'Data only. No chart file or URL was created. A host renderer must confirm display.';
  }
  if (command === 'liquidity') {
    result.asset = 'BTC';
    const coin = result.data?.coin;
    if (coin && String(coin).toUpperCase() !== 'BTC') return marketError({ code: 'NO_DATA' });
  }
  if (
    command === 'perps' &&
    ['liquidations', 'stops', 'top_traders', 'cohorts', 'open_interest', 'options_iv'].includes(input.metric)
  ) {
    result.scope = plan.arguments.coin ?? 'all markets';
    if (!plan.arguments.coin && input.metric === 'liquidations')
      result.scopeNote = 'Market-wide totals only. Supply coin for projected levels.';
    if (input.metric === 'cohorts' && result.data?.incomplete) result.status = 'partial';
  }
  if (
    command === 'research' &&
    input.metric === 'rates' &&
    Array.isArray(result.data?.nyFedReferenceRates) &&
    !result.data.nyFedReferenceRates.length
  ) {
    result.status = 'partial';
    result.warnings = [...(result.warnings ?? []), 'REFERENCE_RATES_UNAVAILABLE'];
  }
  if (command === 'scan' && result.pagination?.nextOffset != null)
    result.nextRequest = {
      tool: 'markets_scan',
      arguments: { ...input, offset: result.pagination.nextOffset },
    };
  if (command === 'quote' && !input.metrics && Array.isArray(result.data))
    result.data = result.data.map(({ fields, ...row }) => row);
  if (command === 'perps' && input.metric === 'cohorts')
    result.warnings = [
      ...(result.warnings ?? []),
      'Use the observation timestamps for cohort comparisons. Fetch time is not observation time.',
    ];
  return boundedResult(result);
}
export function marketSummary(output, { renderer = true } = {}) {
  const summary = summarize(output);
  if (!renderer) {
    delete summary.fullDataLocation;
    if (summary.data?.chart) delete summary.data.chart.fullDataLocation;
  }
  return summary;
}
function summarize(output) {
  const summary = modelView(output);
  if (summary.summary && Array.isArray(summary.data) && summary.coverage) {
    const { data, ...rest } = summary;
    return {
      ...rest,
      latestBar: data.at(-1) ?? null,
      summaryNote:
        'Summary covers all requested bars (full OHLCV array is passed to chart renderers). Do not repeat this call to fetch individual rows.',
      fullDataLocation: 'structuredContent.data',
    };
  }
  // Keep a bounded preview in text. Retain the complete renderer payload.
  const json = JSON.stringify(summary);
  if (Buffer.byteLength(json) <= 12000) return summary;
  function preview(value, limit) {
    if (Array.isArray(value)) return value.slice(0, limit).map((v) => preview(v, limit));
    if (value && typeof value === 'object')
      return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, preview(v, limit)]));
    return typeof value === 'string' && value.length > 400 ? value.slice(0, 400) + '…' : value;
  }
  for (const size of [8, 4, 2, 1]) {
    const compact = {
      ...preview(summary, size),
      previewOnly: true,
      fullDataLocation: 'structuredContent',
    };
    if (Buffer.byteLength(JSON.stringify(compact)) <= 12000) return compact;
  }
  return {
    status: summary.status,
    source: summary.source,
    previewOnly: true,
    message: 'Large result in structuredContent. Narrow the request.',
  };
}
