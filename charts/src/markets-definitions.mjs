// The public catalog is deliberately independent of the adapter registry.
const text = (description, maxLength = 80) => ({
  type: 'string',
  minLength: 1,
  maxLength,
  ...(description && { description }),
});
const choice = (...values) => ({ type: 'string', enum: values });
const number = (minimum, maximum) => ({
  type: 'number',
  minimum,
  ...(maximum !== undefined && { maximum }),
});
const integer = (minimum, maximum) => ({ type: 'integer', minimum, maximum });
const list = (items, maxItems, description) => ({
  type: 'array',
  items,
  minItems: 1,
  maxItems,
  uniqueItems: true,
  ...(description && { description }),
});
const symbols = (max) =>
  list(text(undefined, 64), max, 'Tickers like BTC, ETH, NVDA, SPY, GOLD, US10Y, VIX or EXCHANGE:TICKER.');
const dates = {
  from: text('Start date or UTC timestamp.', 40),
  to: text('End date or UTC timestamp.', 40),
};
const hours = number(0.25, 168);
const limit = integer(1, 50);
const timeframe = text('Bar size, e.g. 5m, 1h, 4h, D, W.', 12);
function tool(name, description, properties, required) {
  return {
    name: 'markets_' + name,
    command: name,
    description,
    effect: 'read',
    online: true,
    inputSchema: { type: 'object', properties, required, additionalProperties: false },
  };
}
export const marketTools = [
  tool(
    'quote',
    'Current prices and changes. For indicators or valuation (RSI, MACD, EMA/SMA, market_cap, pe, 52w_high, 52w_low, rating), specify metrics and optionally timeframes. Batch tickers in one call.',
    {
      symbols: symbols(20),
      metrics: list(
        choice(
          'RSI',
          'MACD',
          'EMA20',
          'EMA50',
          'EMA200',
          'SMA20',
          'SMA50',
          'SMA200',
          'close',
          'volume',
          'change_pct',
          'market_cap',
          'pe',
          '52w_high',
          '52w_low',
          'rating',
        ),
        10,
      ),
      timeframes: list(choice('1m', '5m', '15m', '1h', '4h', 'D', 'W', 'M'), 6),
    },
    ['symbols'],
  ),
  tool(
    'history',
    'Chart data. One ticker gives OHLCV candles. Two to six compares aligned returns and correlation. Use period or dates. Does not open a window.',
    {
      symbols: symbols(6),
      timeframe,
      count: integer(1, 5000),
      period: choice(
        'year_to_date',
        'last_calendar_month',
        'last_30_days',
        'last_90_days',
        'last_365_days',
      ),
      ...dates,
    },
    ['symbols'],
  ),
  tool(
    'scan',
    'Find tickers by name with kind="search" (returns exchange-qualified "id" like NYSE:TM — pass that exact id to markets_quote/markets_history), rank movers (gainers, losers, active, volume_gainers), or screen stocks/crypto by cap, volume and RSI.',
    {
      kind: choice('search', 'gainers', 'losers', 'active', 'volume_gainers', 'screen'),
      query: text('Name or ticker for search.'),
      market: text('america or crypto', 40),
      min_market_cap: number(0),
      min_average_volume: number(0),
      min_volume: number(0),
      rsi_min: number(0, 100),
      rsi_max: number(0, 100),
      sort_by: choice('volume', 'market-cap', 'rsi', 'price', 'average-volume', 'change'),
      sort_order: choice('asc', 'desc'),
      limit,
      offset: integer(0, 100000),
    },
    ['kind'],
  ),
  tool(
    'perps',
    'Perpetuals & crypto derivatives. Pass coin (e.g. BTC, ETH, SOL) whenever a specific asset is named. liquidations + coin gives live spot-centered liquidation clusters & imminent positions (omit coin for market-wide 24h totals). stops + coin gives nearby & largest stop-loss/take-profit clusters. top_traders (+ coin) gives long/short consensus. cohorts (+ coin) groups by P&L or size. funding (sort: highest|lowest) ranks APR extremes. open_interest (+ coin) gives recent OI bars (contracts & USD) or top markets. options_iv (+ coin: BTC/ETH) gives Deribit IV term structure.',
    {
      metric: choice(
        'liquidations',
        'stops',
        'top_traders',
        'cohorts',
        'funding',
        'open_interest',
        'whales',
        'deposits',
        'leaderboard',
        'sentiment',
        'wallet',
        'pulse',
        'hlp',
        'venue_share',
        'etf_flows',
        'options_iv',
      ),
      coin: text('Ticker such as BTC, ETH, SOL, HYPE.', 32),
      interval: text('e.g. 1h, 4h, 1d', 16),
      cohort_type: choice('pnl', 'size', 'all'),
      side: choice('long', 'short'),
      sort: choice('highest', 'lowest', 'pnl', 'total', 'realized', 'unrealized', 'roi', 'realized_roi', 'unrealized_roi'),
      min_oi_usd: number(0),
      min_usd: number(0),
      hours: number(1, 168),
      window: text('Leaderboard window: 24h, 7d, 30d, ytd, alltime.', 16),
      address: text('Public 0x wallet address.', 42),
      limit,
    },
    ['metric'],
  ),
  tool(
    'liquidity',
    'BTC ONLY (other coins like ETH, SOL, XRP are unsupported — do NOT call for non-BTC assets; explain the BTC-only limit instead). book = aggregated BTC resting depth, imbalance, value areas and absorption. liquidation_events = actual past BTC liquidations. large_orders = big BTC market prints. taker_flow = BTC CVD history. For projected perp liquidation or stop-loss clusters on any coin use markets_perps.',
    {
      metric: choice(
        'book',
        'snapshot',
        'coverage',
        'large_orders',
        'liquidation_events',
        'taker_flow',
        'price',
        'open_interest',
        'liquidations',
      ),
      timeframe,
      hours,
      min_usd: number(0),
      limit: integer(1, 100),
      market: text('Optional BTC venue ID for metric="price" only (e.g. binance:BTCUSDT). Never pass a coin name like ETH or SOL.', 64),
      ...dates,
    },
    ['metric'],
  ),
  tool(
    'research',
    'Company SEC filings and audited financials (TTM, margins, FCF, YoY growth) by ticker, filing full-text search by query, US macro rates & yield curve (SOFR, EFFR, 2Y/10Y/30Y, 2s10s, debt), fx exchange rates, DeFi TVL (defi), stablecoin supply/flows (stablecoins), or crypto fear_greed index.',
    {
      metric: choice('filings', 'financials', 'search', 'rates', 'fx', 'defi', 'stablecoins', 'fear_greed'),
      ticker: text('US ticker or CIK.', 24),
      query: text('Search phrase or DeFi protocol/category filter.', 200),
      forms: text('Comma separated, e.g. 10-Q,10-K.', 64),
      base: text('Base currency, default USD.', 3),
      currencies: text('Comma separated, e.g. EUR,JPY.', 128),
      ...dates,
      limit,
    },
    ['metric'],
  ),
];
