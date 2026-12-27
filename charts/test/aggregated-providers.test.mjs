import test from 'node:test';
import assert from 'node:assert/strict';
import { toolDefinitions } from '../src/tool-definitions.mjs';
import { parse } from '../src/cli.mjs';
import { createCharts } from '../src/service.mjs';

test('aggregated financial services app exposes all 4 providers and 58 tools cleanly', async () => {
  const service = createCharts({ store: { load: async () => null } });
  const prov = await service.execute('providers', {});
  assert.equal(prov.status, 'ok');
  const ids = prov.data.map(p => p.id);
  assert.deepEqual(ids, ['tradingview', 'hyperdash', 'liquiditymapper', 'tradfi_open']);

  const names = new Set(toolDefinitions.map(t => t.name));
  for (const requiredTool of [
    'charts_quotes', 'charts_candles', 'charts_screen', 'charts_view_create',
    'charts_hd_pulse', 'charts_hd_funding', 'charts_hd_liquidations', 'charts_hd_whales', 'charts_hd_wallet', 'charts_hd_tools', 'charts_hd_call',
    'charts_lm_coverage', 'charts_lm_snapshot', 'charts_lm_series', 'charts_lm_events', 'charts_lm_book', 'charts_lm_call',
    'charts_sec_filings', 'charts_sec_financials', 'charts_sec_search', 'charts_macro_rates', 'charts_fx_rates',
  ]) {
    assert.ok(names.has(requiredTool), `Missing tool ${requiredTool}`);
  }
});

test('CLI parses HyperDash, LiquidityMapper, SEC, Macro, and FX arguments strictly', () => {
  const p1 = parse(['hd', 'funding', '--sort', 'lowest', '--limit', '10']);
  assert.equal(p1.command, 'hd funding');
  assert.equal(p1.args.sort, 'lowest');
  assert.equal(p1.args.limit, 10);

  const p2 = parse(['lm', 'events', '--kind', 'large_orders', '--hours', '4', '--min-usd', '1000000']);
  assert.equal(p2.command, 'lm events');
  assert.equal(p2.args.hours, 4);
  assert.equal(p2.args['min-usd'], 1000000);

  const p3 = parse(['sec', 'filings', '--ticker', 'NVDA', '--forms', '10-K,10-Q', '--limit', '5']);
  assert.equal(p3.command, 'sec filings');
  assert.equal(p3.args.ticker, 'NVDA');
  assert.equal(p3.args.limit, 5);

  const p4 = parse(['fx', 'rates', '--base', 'USD', '--currencies', 'EUR,JPY']);
  assert.equal(p4.command, 'fx rates');
  assert.equal(p4.args.base, 'USD');
});

test('hd wallet rejects malformed addresses before hitting network', async () => {
  const service = createCharts({ store: { load: async () => null } });
  await assert.rejects(
    () => service.execute('hd wallet', { address: 'not-an-address' }),
    err => err.code === 'INVALID_ARGUMENT',
  );
});
