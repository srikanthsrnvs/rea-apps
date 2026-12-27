// Experimental control only. Same adapter planner, one flat schema.
import { McpServer } from '@modelcontextprotocol/server';
import { registerMarkets } from '../../src/markets-mcp.mjs';
import { marketTools } from '../../src/markets-definitions.mjs';
export function single(service) {
  const fields = { task: { type: 'string', enum: marketTools.map((t) => t.command) } };
  for (const {
    inputSchema: { properties },
  } of marketTools) {
    for (const [key, field] of Object.entries(properties)) {
      if (fields[key]?.enum)
        fields[key] = { type: 'string', enum: [...new Set([...fields[key].enum, ...field.enum])] };
      else if (!fields[key] || field.maximum > fields[key].maximum) fields[key] = field;
    }
  }
  const tool = {
    name: 'markets',
    description: marketTools
      .map(
        (t) =>
          t.command +
          ' (' +
          Object.keys(t.inputSchema.properties).join(', ') +
          '): ' +
          t.description.replace('markets_perps', 'perps'),
      )
      .join('\n'),
    inputSchema: { type: 'object', required: ['task'], properties: fields, additionalProperties: false },
  };
  return registerMarkets(new McpServer({ name: 'markets', version: '0.3.0' }), service, {
    tools: [tool],
    resolve: (_, { task, ...args }) => [task, args],
  });
}
