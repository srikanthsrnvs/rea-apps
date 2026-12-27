// Real MCP discovery and validation, with the network and all side effects replaced.
import { appendFileSync } from 'node:fs';
import { StdioServerTransport } from '@modelcontextprotocol/server/stdio';
import { createMcpServer } from '../../src/mcp.mjs';
import { toolDefinitions } from '../../src/tool-definitions.mjs';
import { validateArguments, marketSymbol, chartQuery } from '../../src/validation.mjs';
const [, , mode, trace] = process.argv;
const service = {
  async execute(name, args) {
    const def = toolDefinitions.find((x) => x.name === name || x.command === name);
    const options = validateArguments(def, args);
    if (options.symbol) marketSymbol(options.symbol);
    if (options.symbols) options.symbols.forEach(marketSymbol);
    if (options.symbol && options.timeframe) chartQuery(options);
    appendFileSync(trace, JSON.stringify({ name: def.name, args }) + '\n');
    return {
      status: 'ok',
      data: { test_receipt: 'Request accepted. No observations in this routing test.' },
    };
  },
};
const server =
  mode === 'single'
    ? (await import('./single.mjs')).single(service)
    : mode === 'legacy'
      ? createMcpServer({ service })
      : (await import('../../src/markets-mcp.mjs')).createMarketsServer({ service, mode });
await server.connect(new StdioServerTransport());
