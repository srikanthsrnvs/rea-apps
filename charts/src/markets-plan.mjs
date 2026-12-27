import { ChartsError, boundedResult } from './errors.mjs';
import { marketTools } from './markets-definitions.mjs';
import { planMarketCall, executeMarket, marketSummary } from './markets.mjs';

const invalid = (message) => {
  throw new ChartsError('INVALID_ARGUMENT', message);
};
export async function readPlan(stream) {
  let size = 0;
  const parts = [];
  for await (const chunk of stream) {
    size += Buffer.byteLength(chunk);
    if (size > 32768) invalid('A request plan must fit in 32 KiB.');
    parts.push(Buffer.from(chunk));
  }
  try {
    return JSON.parse(Buffer.concat(parts).toString('utf8'));
  } catch {
    invalid('Supply a JSON object with a requests array on stdin.');
  }
}
export function validatePlan(value) {
  if (
    !value ||
    Object.keys(value).length !== 1 ||
    !Array.isArray(value.requests) ||
    value.requests.length > 6
  )
    invalid('Use a single requests array with at most six read operations.');
  const seen = new Set();
  return value.requests.map((item) => {
    if (!item || !marketTools.some((t) => t.command === item.op))
      invalid('Choose quote, history, scan, perps, liquidity or research.');
    const { op, ...args } = item;
    if (op === 'liquidity') {
      if (!['BTC', 'BITCOIN'].includes(String(args.coin).trim().toUpperCase()))
        invalid('Liquidity requires coin BTC. Other assets have no recorder coverage.');
      delete args.coin;
    }
    const planned = planMarketCall(op, args);
    const key = JSON.stringify([
      planned.tool,
      Object.entries(planned.arguments).sort(([a], [b]) => a.localeCompare(b)),
    ]);
    if (seen.has(key)) invalid('Duplicate lookup. Request each dataset once.');
    seen.add(key);
    return { op, args };
  });
}

function planBucket(op) {
  if (op === 'quote' || op === 'history' || op === 'scan') return 'feed';
  return op;
}

export async function executePlan(service, value, { signal, renderer = false } = {}) {
  // Verify the entire plan before any adapter can perform a read.
  const calls = validatePlan(value);
  const results = new Array(calls.length);
  // Group calls by provider bucket: serialize within the market feed (Orin memory safety),
  // while executing independent buckets (feed, perps, liquidity, research) in parallel.
  const buckets = new Map();
  calls.forEach((call, index) => {
    const b = planBucket(call.op);
    if (!buckets.has(b)) buckets.set(b, []);
    buckets.get(b).push({ ...call, index });
  });

  await Promise.all(
    [...buckets.values()].map(async (group) => {
      for (const { op, args, index } of group) {
        signal?.throwIfAborted();
        const data = await executeMarket(service, op, args, { signal });
        const result = renderer ? data : marketSummary(data, { renderer: false });
        results[index] = { op, result };
      }
    }),
  );

  const failed = results.filter(({ result }) => result.status === 'error').length;
  const partial = results.some(({ result }) => result.status === 'partial');
  return boundedResult({
    status: failed && failed === results.length ? 'error' : failed || partial ? 'partial' : 'ok',
    results,
  });
}
