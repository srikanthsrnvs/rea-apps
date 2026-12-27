import { McpServer, fromJsonSchema } from '@modelcontextprotocol/server';
import { StdioServerTransport } from '@modelcontextprotocol/server/stdio';
import { createCharts } from './service.mjs';
import { marketTools } from './markets-definitions.mjs';
import { executeMarket, marketSummary, marketError } from './markets.mjs';

export function registerMarkets(
  server,
  service,
  { tools = marketTools, resolve = (name, args) => [name, args], renderer = false } = {},
) {
  for (const tool of tools)
    server.registerTool(
      tool.name,
      {
        description: tool.description,
        inputSchema: fromJsonSchema(tool.inputSchema),
        annotations: {
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: true,
        },
      },
      async (args, context) => {
        let output;
        try {
          const [name, input] = resolve(tool.name, args);
          output = await executeMarket(service, name, input, { signal: context?.signal });
        } catch (error) {
          output = marketError(error);
        }
        // Hermes forwards both payloads whenever they differ. Only a renderer
        // needs the original series. Keep model-only structured output identical.
        const summary = marketSummary(output, { renderer });
        return {
          content: [{ type: 'text', text: JSON.stringify(summary) }],
          structuredContent: renderer ? output : summary,
          isError: output.status === 'error',
        };
      },
    );
  return server;
}
export function createMarketsServer({ service = createCharts(), renderer = false } = {}) {
  return registerMarkets(new McpServer({ name: 'markets', version: '0.3.0' }), service, { renderer });
}
export async function serveMarkets(options) {
  const server = createMarketsServer(options);
  const stop = () => {
    void server.close().then(() => process.exit(0));
  };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  await server.connect(new StdioServerTransport());
}
