import { ChartsError } from '../errors.mjs';

const DEFAULT_BASE = process.env.LIQUIDITY_MAPPER_URL || 'http://127.0.0.1:8787';

export const liquidityMapperProvider = {
  id: 'liquiditymapper',
  implementation: 'LiquidityMapperFast (local recorder MCP + v2 REST)',
  endpoint: DEFAULT_BASE,
  official: true,
  capabilities: [
    'ltf_orderbook_heatmap', 'resting_liquidity_bands', 'multi_venue_taker_flow_cvd',
    'per_venue_open_interest', 'liquidations_feed', 'large_market_orders',
    'liquidation_and_stop_levels', 'volume_profile', 'value_areas', 'absorption_clusters',
    'interactive_webgl_viewer',
  ],
  viewerUrl: `${DEFAULT_BASE}/`,
  orderExecution: false,
  hostBrowser: false,
};

let lmSessionId = null;
let lmSeq = 0;

function baseUrl() {
  return (process.env.LIQUIDITY_MAPPER_URL || 'http://127.0.0.1:8787').replace(/\/+$/u, '');
}

async function lmPostMcp(body, signal, sessionId = null) {
  const headers = {
    'Content-Type': 'application/json',
    Accept: 'application/json, text/event-stream',
    ...(sessionId ? { 'Mcp-Session-Id': sessionId } : {}),
  };
  return fetch(`${baseUrl()}/mcp`, { method: 'POST', headers, body: JSON.stringify(body), signal });
}

async function ensureLmSession(signal, force = false) {
  if (lmSessionId && !force) return lmSessionId;
  const r = await lmPostMcp({
    jsonrpc: '2.0', id: ++lmSeq, method: 'initialize',
    params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'rea-finance-charts', version: '0.3.0' } },
  }, signal);
  if (!r.ok) {
    throw new ChartsError('PROVIDER_ERROR', `LiquidityMapperFast at ${baseUrl()} unreachable or MCP unavailable (HTTP ${r.status}).`);
  }
  lmSessionId = r.headers.get('mcp-session-id') || r.headers.get('Mcp-Session-Id') || null;
  try {
    await lmPostMcp({ jsonrpc: '2.0', method: 'notifications/initialized' }, signal, lmSessionId);
  } catch { /* optional */ }
  return lmSessionId;
}

export async function callLiquidityMapperMcp(toolName, args = {}, signal) {
  for (let attempt = 0; attempt < 2; attempt++) {
    const sid = await ensureLmSession(signal, attempt > 0);
    const r = await lmPostMcp({
      jsonrpc: '2.0', id: ++lmSeq, method: 'tools/call',
      params: { name: toolName, arguments: args },
    }, signal, sid);
    if ((r.status === 400 || r.status === 404) && attempt === 0) {
      lmSessionId = null;
      continue;
    }
    if (!r.ok) throw new ChartsError('PROVIDER_ERROR', `LiquidityMapperFast ${toolName} failed (HTTP ${r.status}).`);
    const parsed = await r.json();
    if (parsed.error) throw new ChartsError('PROVIDER_ERROR', String(parsed.error.message || 'LiquidityMapperFast MCP error'));
    const res = parsed.result || {};
    const text = (res.content || []).filter(c => c?.type === 'text' && c.text).map(c => c.text).join('\n').trim();
    let data = text;
    if (text.startsWith('{') || text.startsWith('[')) {
      try { data = JSON.parse(text); } catch { /* keep raw text */ }
    }
    if (res.isError) {
      throw new ChartsError('PROVIDER_ERROR', typeof data === 'string' ? data : JSON.stringify(data));
    }
    return data;
  }
  throw new ChartsError('PROVIDER_ERROR', `LiquidityMapperFast ${toolName} failed after retry.`);
}

async function fetchJsonOrNull(url, signal) {
  try {
    const r = await fetch(url, { signal });
    if (!r.ok) return null;
    return await r.json();
  } catch {
    return null;
  }
}

export async function executeLiquidityMapper(command, o, signal) {
  const wrap = (data, extra = {}) => ({
    provider: 'liquiditymapper',
    viewerUrl: `${baseUrl()}/`,
    data,
    ...extra,
  });

  switch (command) {
    case 'lm coverage': {
      const [health, cov] = await Promise.all([
        fetchJsonOrNull(`${baseUrl()}/api/health`, signal),
        callLiquidityMapperMcp('get_coverage', {}, signal),
      ]);
      return wrap({ health, coverage: cov });
    }

    case 'lm snapshot': {
      const snap = await callLiquidityMapperMcp('get_market_snapshot', {}, signal);
      return wrap(snap);
    }

    case 'lm series': {
      const args = {
        metric: o.metric || 'taker_flow',
        timeframe: o.timeframe || '1h',
        ...(o.hours !== undefined ? { hours: o.hours } : {}),
        ...(o.from ? { from: o.from } : {}),
        ...(o.to ? { to: o.to } : {}),
        ...(o.market ? { market: o.market } : {}),
      };
      const series = await callLiquidityMapperMcp('get_series', args, signal);
      return wrap(series);
    }

    case 'lm events': {
      const args = {
        kind: o.kind || 'large_orders',
        ...(o.hours !== undefined ? { hours: o.hours } : {}),
        ...(o.from ? { from: o.from } : {}),
        ...(o.to ? { to: o.to } : {}),
        ...(o['min-usd'] !== undefined ? { min_usd: o['min-usd'] } : {}),
        ...(o.limit !== undefined ? { limit: o.limit } : {}),
        ...(o.sort ? { sort: o.sort } : {}),
      };
      const events = await callLiquidityMapperMcp('find_events', args, signal);
      return wrap(events);
    }

    case 'lm book': {
      const hours = o.hours ?? 4;
      const nowMs = Date.now();
      const fromMs = nowMs - hours * 3600_000;
      const qs = `from=${fromMs}&to=${nowMs}`;
      const [snap, valueAreas, absorption, markets] = await Promise.all([
        callLiquidityMapperMcp('get_market_snapshot', {}, signal),
        fetchJsonOrNull(`${baseUrl()}/api/v2/value-areas?${qs}`, signal),
        fetchJsonOrNull(`${baseUrl()}/api/v2/absorption?${qs}`, signal),
        fetchJsonOrNull(`${baseUrl()}/api/markets`, signal),
      ]);
      const bands = snap?.book?.withinPct || [];
      const imbalances = bands.map(b => {
        const tot = (b.bidsUsd || 0) + (b.asksUsd || 0);
        const ratio = tot > 0 ? Number((((b.bidsUsd - b.asksUsd) / tot) * 100).toFixed(2)) : 0;
        return { ...b, netBidMinusAskUsd: Math.round((b.bidsUsd || 0) - (b.asksUsd || 0)), imbalancePct: ratio };
      });
      return wrap({
        coin: snap?.coin || 'BTC',
        asOf: snap?.asOf,
        price: snap?.price,
        booksCounted: snap?.book?.books ?? 0,
        restingLiquidityBands: imbalances,
        takerFlowUsd: snap?.takerFlowUsd,
        valueAreas: valueAreas ? (Array.isArray(valueAreas) ? valueAreas.slice(-12) : valueAreas) : null,
        absorptionClusters: absorption ? (Array.isArray(absorption) ? absorption.slice(-15) : absorption) : null,
        activeVenues: Array.isArray(markets) ? markets.map(m => m.id).slice(0, 25) : [],
      });
    }

    case 'lm levels': {
      const args = {
        kind: o.kind || 'stops',
        traders: o.traders || 'everyone',
        within_pct: o['within-pct'] ?? 10,
      };
      const out = await callLiquidityMapperMcp('get_levels', args, signal);
      return wrap({ coin: 'BTC', ...out });
    }

    case 'lm volume_profile': {
      const hours = o.hours ?? 24;
      const toIso = o.to || new Date().toISOString();
      const fromIso = o.from || new Date(Date.parse(toIso) - hours * 3600_000).toISOString();
      const raw = await callLiquidityMapperMcp('get_volume_by_price', { from: fromIso, to: toIso }, signal);
      // Keep top high-volume nodes compact while preserving POC / VAH / VAL
      if (raw && typeof raw === 'object' && Array.isArray(raw.bins) && raw.bins.length > 25) {
        const topNodes = [...raw.bins]
          .sort((a, b) => (b.volumeUsd ?? b.totalUsd ?? b.volume ?? 0) - (a.volumeUsd ?? a.totalUsd ?? a.volume ?? 0))
          .slice(0, 15);
        return wrap({ coin: 'BTC', from: fromIso, to: toIso, ...raw, binsCount: raw.bins.length, topVolumeNodes: topNodes, bins: undefined });
      }
      return wrap({ coin: 'BTC', from: fromIso, to: toIso, ...(raw && typeof raw === 'object' ? raw : { profile: raw }) });
    }

    case 'lm call': {
      const out = await callLiquidityMapperMcp(o.tool, o.arguments ?? {}, signal);
      return wrap(out, { upstreamTool: o.tool });
    }

    default:
      throw new ChartsError('UNKNOWN_TOOL', `Unknown LiquidityMapper command: ${command}`);
  }
}
