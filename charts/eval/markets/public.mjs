// Live smoke test restricted to anonymous public prices, FX and the local recorder.
import { StdioServerTransport } from '@modelcontextprotocol/server/stdio';
import { createCharts } from '../../src/service.mjs';
import { createMarketsServer } from '../../src/markets-mcp.mjs';
const backend = createCharts({ store: { load: async () => null } });
const allowed = new Set([
  'charts_quotes',
  'charts_candles',
  'charts_snapshot',
  'charts_compare',
  'charts_fx_rates',
  'charts_lm_book',
  'charts_lm_snapshot',
]);
const service = {
  execute(name, args, context) {
    if (!allowed.has(name)) throw new Error('Outside the smoke test.');
    return backend.execute(name, args, context);
  },
};
await createMarketsServer({ service }).connect(new StdioServerTransport());
