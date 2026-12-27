import fs from 'node:fs';
import { cohortSnapshot } from './cohort-snapshot.mjs';
import os from 'node:os';
import path from 'node:path';
import { ChartsError } from '../errors.mjs';

export const hyperdashProvider = {
  id: 'hyperdash',
  implementation: 'hyperdash-mcp-http',
  endpoint: process.env.HYPERDASH_MCP_URL || 'https://data.hyperdash.com/mcp',
  official: true,
  capabilities: [
    'perps_pulse', 'funding_screener', 'open_interest', 'top_trader_consensus',
    'cohort_positioning', 'sentiment_scanner', 'liquidations', 'liquidation_heatmap',
    'whale_positions', 'whale_deposits', 'pnl_leaderboard', 'wallet_analytics',
    'hlp_vault', 'etf_flows', 'venue_share', 'options_iv', 'all_258_mcp_tools',
  ],
  orderExecution: false,
  hostBrowser: false,
};

function resolveHyperdashConfig() {
  let url = process.env.HYPERDASH_MCP_URL || 'https://data.hyperdash.com/mcp';
  const headers = {};
  if (process.env.HYPERDASH_AUTH_HEADER) {
    headers.Authorization = process.env.HYPERDASH_AUTH_HEADER;
  } else if (process.env.HYPERDASH_API_KEY) {
    headers.Authorization = process.env.HYPERDASH_API_KEY.startsWith('Bearer ')
      ? process.env.HYPERDASH_API_KEY
      : `Bearer ${process.env.HYPERDASH_API_KEY}`;
  } else {
    // Load existing user-configured HyperDash MCP credentials from local Antigravity config (never logged or returned)
    const candidates = [
      path.join(os.homedir(), '.gemini', 'antigravity', 'mcp_config.json'),
      path.join(os.homedir(), '.gemini', 'config', 'mcp_config.json'),
    ];
    for (const file of candidates) {
      try {
        if (!fs.existsSync(file)) continue;
        const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
        const entry = (parsed.mcpServers || parsed)['hyperdash-data'];
        if (entry?.serverUrl) url = String(entry.serverUrl);
        if (entry?.headers && typeof entry.headers === 'object') {
          for (const [k, v] of Object.entries(entry.headers)) {
            if (typeof v === 'string' && v.trim()) headers[k] = v;
          }
          break;
        }
      } catch {
        // Ignore unreadable local config candidates
      }
    }
  }
  return { url, headers };
}

class Semaphore {
  constructor(limit) {
    this.limit = limit;
    this.active = 0;
    this.queue = [];
  }
  async run(fn) {
    if (this.active >= this.limit) {
      await new Promise(resolve => this.queue.push(resolve));
    }
    this.active += 1;
    try {
      return await fn();
    } finally {
      this.active -= 1;
      const next = this.queue.shift();
      if (next) next();
    }
  }
}

function parseMcpBody(text, contentType = '') {
  const ctype = String(contentType).toLowerCase();
  if (ctype.includes('text/event-stream') || text.startsWith('event:') || text.includes('\ndata:')) {
    let last = null;
    for (const line of text.split(/\r?\n/u)) {
      if (!line.startsWith('data:')) continue;
      const raw = line.slice(5).trim();
      if (!raw) continue;
      try {
        const obj = JSON.parse(raw);
        if (obj && typeof obj === 'object' && ('result' in obj || 'error' in obj)) last = obj;
      } catch { /* skip non-JSON SSE chunks */ }
    }
    return last;
  }
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function tryJson(text) {
  if (typeof text !== 'string') return text;
  const s = text.trim();
  if (!s.startsWith('{') && !s.startsWith('[')) return s;
  try { return JSON.parse(s); } catch { return s; }
}

function num(v, fallback = 0) {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

function round(v, digits = 2) {
  const f = 10 ** digits;
  return Math.round(num(v) * f) / f;
}

function isoTime(ms) {
  const t = Number(ms);
  return Number.isFinite(t) && t > 1e11 ? new Date(t).toISOString() : null;
}

function trimRows(obj, maxRows = 25) {
  if (Array.isArray(obj)) {
    return obj.length > maxRows ? { rows: obj.slice(0, maxRows), totalReturned: obj.length, truncated: true } : obj;
  }
  if (obj && typeof obj === 'object') {
    const out = { ...obj };
    for (const key of ['data', 'rows', 'items', 'markets', 'positions', 'buckets', 'entries']) {
      if (Array.isArray(out[key]) && out[key].length > maxRows) {
        out.totalAvailable = out[key].length;
        out[key] = out[key].slice(0, maxRows);
        out.truncated = true;
      }
    }
    return out;
  }
  return obj;
}

function enrichPositionBias(row) {
  if (!row || typeof row !== 'object') return row;
  const longUsd = num(row.long_notional);
  const shortUsd = num(row.short_notional);
  const totalUsd = longUsd + shortUsd;
  const longPct = totalUsd > 0 ? round((longUsd / totalUsd) * 100, 1) : null;
  const shortPct = totalUsd > 0 ? round((shortUsd / totalUsd) * 100, 1) : null;
  const bias = longPct == null ? null : longPct >= 52 ? 'long' : shortPct >= 52 ? 'short' : 'balanced';
  const asOf = isoTime(row.snapshot_time ?? row.t);
  return {
    ...row,
    longNotionalUsd: Math.round(longUsd),
    shortNotionalUsd: Math.round(shortUsd),
    totalNotionalUsd: Math.round(totalUsd),
    longPct,
    shortPct,
    bias,
    ...(asOf ? { asOf } : {}),
  };
}

const sem = new Semaphore(4);
let cachedSessionId = null;
let cachedTools = null;
let cachedMids = { at: 0, map: null };
let rpcSeq = 0;

async function mcpPost(url, authHeaders, body, signal, sessionId = null) {
  const headers = {
    'Content-Type': 'application/json',
    Accept: 'application/json, text/event-stream',
    ...authHeaders,
    ...(sessionId ? { 'Mcp-Session-Id': sessionId } : {}),
  };
  return fetch(url, { method: 'POST', headers, body: JSON.stringify(body), signal });
}

async function ensureSession(signal, force = false) {
  const { url, headers } = resolveHyperdashConfig();
  if (!headers.Authorization && !Object.keys(headers).length) {
    throw new ChartsError('AUTH_REQUIRED', 'HyperDash credentials not found. Set HYPERDASH_API_KEY or configure hyperdash-data in ~/.gemini/antigravity/mcp_config.json.');
  }
  if (cachedSessionId && !force) return { url, headers, sessionId: cachedSessionId };
  const r1 = await mcpPost(url, headers, {
    jsonrpc: '2.0', id: ++rpcSeq, method: 'initialize',
    params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'rea-finance-charts', version: '0.3.0' } },
  }, signal);
  if (!r1.ok) throw new ChartsError('PROVIDER_ERROR', `HyperDash MCP initialize failed (HTTP ${r1.status}).`);
  cachedSessionId = r1.headers.get('mcp-session-id') || r1.headers.get('Mcp-Session-Id') || null;
  try {
    await mcpPost(url, headers, { jsonrpc: '2.0', method: 'notifications/initialized' }, signal, cachedSessionId);
  } catch { /* notification ack optional */ }
  return { url, headers, sessionId: cachedSessionId };
}

export async function listHyperdashTools(signal) {
  if (cachedTools) return cachedTools;
  return sem.run(async () => {
    const { url, headers, sessionId } = await ensureSession(signal);
    const r = await mcpPost(url, headers, { jsonrpc: '2.0', id: ++rpcSeq, method: 'tools/list', params: {} }, signal, sessionId);
    if (!r.ok) throw new ChartsError('PROVIDER_ERROR', `HyperDash tools/list failed (HTTP ${r.status}).`);
    const parsed = parseMcpBody(await r.text(), r.headers.get('content-type') || '');
    const tools = parsed?.result?.tools ?? [];
    cachedTools = tools;
    return tools;
  });
}

export async function callHyperdashTool(toolName, args = {}, signal) {
  return sem.run(async () => {
    for (let attempt = 0; attempt < 3; attempt++) {
      const { url, headers, sessionId } = await ensureSession(signal, attempt > 0);
      const r = await mcpPost(url, headers, {
        jsonrpc: '2.0', id: ++rpcSeq, method: 'tools/call',
        params: { name: toolName, arguments: args },
      }, signal, sessionId);
      if ((r.status === 400 || r.status === 404 || r.status === 410) && attempt === 0) {
        cachedSessionId = null;
        continue;
      }
      if (r.status === 429 && attempt < 2) {
        await new Promise(res => setTimeout(res, 500 * (attempt + 1)));
        continue;
      }
      if (!r.ok) throw new ChartsError('PROVIDER_ERROR', `HyperDash tool ${toolName} failed (HTTP ${r.status}).`);
      const parsed = parseMcpBody(await r.text(), r.headers.get('content-type') || '');
      if (!parsed) throw new ChartsError('PROTOCOL_ERROR', `HyperDash tool ${toolName} returned unparseable output.`);
      if (parsed.error) throw new ChartsError('PROVIDER_ERROR', String(parsed.error.message || 'HyperDash MCP error'));
      const res = parsed.result || {};
      const textParts = (res.content || []).filter(c => c?.type === 'text' && c.text).map(c => c.text);
      const joined = textParts.join('\n').trim();
      if ((joined.includes('"rate_limited"') || joined.includes('"status":429')) && attempt < 2) {
        await new Promise(res2 => setTimeout(res2, 550 * (attempt + 1)));
        continue;
      }
      const data = res.structuredContent ?? tryJson(joined);
      if (res.isError) {
        throw new ChartsError('PROVIDER_ERROR', typeof data === 'string' ? data.slice(0, 320) : JSON.stringify(data).slice(0, 320));
      }
      return data;
    }
    throw new ChartsError('PROVIDER_ERROR', `HyperDash tool ${toolName} exhausted retries.`);
  });
}

async function resolveLiveMark(coin, signal) {
  const key = coin.toUpperCase();
  if (cachedMids.map && Date.now() - cachedMids.at < 20_000 && cachedMids.map.has(key)) {
    return cachedMids.map.get(key);
  }
  try {
    const raw = await callHyperdashTool('list_mids', {}, signal);
    const map = new Map();
    const rows = Array.isArray(raw?.data) ? raw.data : Array.isArray(raw) ? raw : [];
    if (rows.length) {
      for (const r of rows) {
        const k = String(r.coin || r.market || r.symbol || '').toUpperCase();
        const px = num(r.mid ?? r.px ?? r.mark_px ?? r.price, NaN);
        if (k && Number.isFinite(px) && px > 0) map.set(k, px);
      }
    } else if (raw && typeof raw === 'object') {
      const obj = raw.mids || raw.data || raw;
      if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
        for (const [k, v] of Object.entries(obj)) {
          const px = num(v, NaN);
          if (Number.isFinite(px) && px > 0) map.set(k.toUpperCase(), px);
        }
      }
    }
    if (map.size > 0) cachedMids = { at: Date.now(), map };
    return map.get(key) ?? null;
  } catch {
    return null;
  }
}

const INTERVAL_MS = {
  '1m': 60_000, '5m': 300_000, '15m': 900_000, '30m': 1_800_000,
  '1h': 3_600_000, '4h': 14_400_000, '1d': 86_400_000,
};

const LEADERBOARD_SORT_MAP = {
  pnl: 'total',
  total: 'total',
  realized: 'realized',
  unrealized: 'unrealized',
  roi: 'roi',
  realized_roi: 'realized_roi',
  unrealized_roi: 'unrealized_roi',
};

const LEADERBOARD_WINDOWS = new Set(['alltime', '24h', '7d', '30d', 'ytd']);

function formatSpotPriceArg(v) {
  if (!Number.isFinite(v) || v <= 0) return '0';
  if (v >= 100) return String(Math.round(v));
  if (v >= 1) return v.toFixed(4).replace(/\.?0+$/u, '');
  return v.toFixed(6).replace(/\.?0+$/u, '');
}

export async function executeHyperdash(command, o, signal) {
  const wrap = (data, extra = {}) => ({ provider: 'hyperdash', data, ...extra });

  switch (command) {
    case 'hd tools': {
      const all = await listHyperdashTools(signal);
      const q = (o.query || '').trim().toLowerCase();
      const filtered = q
        ? all.filter(t => t.name.toLowerCase().includes(q) || String(t.description || '').toLowerCase().includes(q))
        : all;
      const off = o.offset ?? 0;
      const lim = o.limit ?? 30;
      return wrap(
        filtered.slice(off, off + lim).map(t => ({
          name: t.name,
          description: String(t.description || '').slice(0, 220),
          required: t.inputSchema?.required ?? [],
          properties: Object.keys(t.inputSchema?.properties ?? {}),
        })),
        { pagination: { offset: off, limit: lim, totalCount: filtered.length, nextOffset: off + lim < filtered.length ? off + lim : null } },
      );
    }

    case 'hd call': {
      const raw = await callHyperdashTool(o.tool, o.arguments ?? {}, signal);
      return wrap(trimRows(raw, o.limit ?? 25), { upstreamTool: o.tool });
    }

    case 'hd pulse': {
      const lim = o.limit ?? 10;
      const [fundingPos, fundingNeg, oi, consensus, liqs] = await Promise.all([
        callHyperdashTool('get_funding_screener', { limit: lim, sort: 'highest' }, signal).catch(e => ({ error: e.message })),
        callHyperdashTool('get_funding_screener', { limit: lim, sort: 'lowest' }, signal).catch(e => ({ error: e.message })),
        callHyperdashTool('get_open_interest_changes', {}, signal).catch(e => ({ error: e.message })),
        callHyperdashTool('get_top_trader_consensus', {}, signal).catch(e => ({ error: e.message })),
        callHyperdashTool('get_liquidation_totals_by_market', { limit: lim }, signal).catch(e => ({ error: e.message })),
      ]);
      const oiRows = Array.isArray(oi?.data)
        ? oi.data
            .filter(r => num(r.oi_usd) > 0)
            .sort((a, b) => num(b.oi_usd) - num(a.oi_usd))
            .slice(0, lim)
        : oi;
      const consRows = Array.isArray(consensus?.data)
        ? consensus.data.slice(0, 12).map(enrichPositionBias)
        : consensus;
      return wrap({
        fundingHighestApr: trimRows(fundingPos, lim),
        fundingLowestApr: trimRows(fundingNeg, lim),
        openInterestTopMarkets: oiRows,
        topTraderConsensus: consRows,
        liquidationTotals: trimRows(liqs, lim),
      });
    }

    case 'hd funding': {
      const args = {
        limit: o.limit ?? 15,
        ...(o.sort ? { sort: o.sort } : {}),
        ...(o['min-oi-usd'] !== undefined ? { min_open_interest_usd: String(o['min-oi-usd']) } : {}),
      };
      return wrap(trimRows(await callHyperdashTool('get_funding_screener', args, signal), o.limit ?? 20));
    }

    case 'hd oi': {
      const lim = o.limit ?? 20;
      if (o.coin) {
        const coin = o.coin.toUpperCase();
        const interval = o.interval && INTERVAL_MS[o.interval] ? o.interval : '1h';
        const barMs = INTERVAL_MS[interval];
        // Request a tight recent window so oldest-first pagination always covers NOW (never 7 days stale!)
        const lookbackBars = Math.max(lim + 6, 36);
        const start_time = Date.now() - lookbackBars * barMs;
        const [raw, mark] = await Promise.all([
          callHyperdashTool('get_open_interest', { coin, interval, start_time, limit: Math.min(500, lookbackBars + 24) }, signal),
          resolveLiveMark(coin, signal),
        ]);
        const rows = Array.isArray(raw?.data) ? raw.data : [];
        const recent = rows.slice(-lim).map(b => ({
          t: b.t,
          at: isoTime(b.t),
          open: round(b.open, 4),
          high: round(b.high, 4),
          low: round(b.low, 4),
          close: round(b.close, 4),
        }));
        const first = recent[0] ?? null;
        const latest = recent.at(-1) ?? null;
        const changePct = first && latest && first.open > 0
          ? round(((latest.close - first.open) / first.open) * 100, 2)
          : null;
        return wrap({
          coin,
          interval,
          unit: 'contracts',
          markPx: mark,
          asOf: latest?.at ?? null,
          summary: latest ? {
            latestOi: latest.close,
            ...(mark ? { latestOiUsd: Math.round(latest.close * mark) } : {}),
            startOi: first.open,
            changePct,
            barsReturned: recent.length,
          } : null,
          data: recent,
        });
      }
      const raw = await callHyperdashTool('get_open_interest_changes', {}, signal);
      const rows = (Array.isArray(raw?.data) ? raw.data : [])
        .filter(r => num(r.oi_usd) > 0)
        .map(r => {
          const oiNow = num(r.oi_usd);
          const oi24 = num(r.oi_usd_24h);
          const chg24Usd = oi24 > 0 ? oiNow - oi24 : null;
          const chg24Pct = oi24 > 0 ? round(((oiNow - oi24) / oi24) * 100, 2) : null;
          return {
            coin: r.coin,
            markPx: num(r.mark_px, null),
            oiUsd: Math.round(oiNow),
            oi24hAgoUsd: oi24 > 0 ? Math.round(oi24) : null,
            change24hUsd: chg24Usd != null ? Math.round(chg24Usd) : null,
            change24hPct: chg24Pct,
            asOf: isoTime(r.snapshot_time),
          };
        })
        .sort((a, b) => b.oiUsd - a.oiUsd);
      return wrap({
        asOf: rows[0]?.asOf ?? null,
        totalActiveMarkets: rows.length,
        data: rows.slice(0, lim),
      });
    }

    case 'hd consensus': {
      const [consensus, netPos] = await Promise.all([
        callHyperdashTool('get_top_trader_consensus', {}, signal),
        callHyperdashTool('get_net_positioning_by_market', {}, signal).catch(() => null),
      ]);
      const coinFilter = o.coin ? o.coin.toUpperCase() : null;
      const filterCoin = d => {
        if (!d?.data || !Array.isArray(d.data)) return trimRows(d, o.limit ?? 20);
        const matched = coinFilter
          ? d.data.filter(r => String(r.coin || r.market || '').toUpperCase().replace(/-PERP$/u, '') === coinFilter)
          : d.data.slice(0, o.limit ?? 20);
        return {
          asOf: isoTime(matched[0]?.snapshot_time),
          data: matched.map(enrichPositionBias),
        };
      };
      return wrap({ topTraderConsensus: filterCoin(consensus), netPositioning: netPos ? filterCoin(netPos) : null });
    }

    case 'hd cohorts': {
      const start_time = Date.now() - 12 * 3_600_000;
      const args = {
        start_time,
        ...(o.coin ? { coin: o.coin.toUpperCase() } : {}),
        ...(o['cohort-type'] ? { cohort_type: o['cohort-type'] } : {}),
      };
      const snapped = cohortSnapshot(await callHyperdashTool('get_cohort_positioning', args, signal));
      if (snapped && Array.isArray(snapped.data)) {
        snapped.data = snapped.data.map(enrichPositionBias);
      }
      return wrap(snapped);
    }

    case 'hd sentiment': {
      const interval = o.interval && ['1h', '4h', '1d'].includes(o.interval) ? o.interval : '1h';
      const args = {
        interval,
        ...(o.coins ? { coins: o.coins } : {}),
        ...(o.view ? { view: o.view } : {}),
      };
      return wrap(trimRows(await callHyperdashTool('get_sentiment_scanner', args, signal), o.limit ?? 20));
    }

    case 'hd liquidations': {
      if (o.coin) {
        const coin = o.coin.toUpperCase();
        const interval = o.interval && ['1h', '4h', '1d'].includes(o.interval) ? o.interval : '1h';
        const nearPromise = callHyperdashTool('list_positions_near_liquidation', {
          market: coin, max_distance_pct: '5', min_notional: '100000', limit: 25,
        }, signal).catch(() => null);
        const markPromise = resolveLiveMark(coin, signal);
        const [nearRaw, midMark] = await Promise.all([nearPromise, markPromise]);
        const nearRows = Array.isArray(nearRaw?.data) ? nearRaw.data : [];
        const mark = midMark ?? num(nearRows[0]?.mark_px, null);

        // Upstream get_liquidation_heatmap returns oldest-first with limit in [1, 6].
        // Pass a recent start_time + limit=6 so we always land on the CURRENT live bar (not T-24h!).
        const span = ['BTC', 'ETH'].includes(coin) ? 0.14 : 0.22;
        const barMs = INTERVAL_MS[interval] ?? 3_600_000;
        const baseHmArgs = {
          coin,
          interval,
          limit: 6,
          ...(mark ? { min_px: formatSpotPriceArg(mark * (1 - span)), max_px: formatSpotPriceArg(mark * (1 + span)) } : {}),
        };
        let hmRaw = await callHyperdashTool('get_liquidation_heatmap', { ...baseHmArgs, start_time: Date.now() - 5 * barMs }, signal);
        let allBands = Array.isArray(hmRaw?.data) ? hmRaw.data : [];
        if (!allBands.length) {
          hmRaw = await callHyperdashTool('get_liquidation_heatmap', { ...baseHmArgs, limit: 1 }, signal);
          allBands = Array.isArray(hmRaw?.data) ? hmRaw.data : [];
        }
        const latestT = allBands.reduce((acc, r) => Math.max(acc, num(r.t)), 0);
        const curBands = latestT ? allBands.filter(r => num(r.t) === latestT) : allBands;
        const refMark = mark ?? num(curBands[0]?.mark_px, 0);

        const shortsAbove = [];
        const longsBelow = [];
        for (const r of curBands) {
          const bmin = num(r.band_min);
          const bmax = num(r.band_max);
          const mid = (bmin + bmax) / 2;
          const ssz = num(r.short_size);
          const lsz = num(r.long_size);
          if (ssz > 0 && mid >= refMark) {
            shortsAbove.push({
              priceMid: round(mid, mid >= 100 ? 0 : 4),
              bandMin: bmin,
              bandMax: bmax,
              shortSize: round(ssz, 4),
              notionalUsd: Math.round(ssz * mid),
              distancePct: refMark > 0 ? round(((mid - refMark) / refMark) * 100, 2) : null,
              positions: num(r.positions),
            });
          }
          if (lsz > 0 && mid <= refMark) {
            longsBelow.push({
              priceMid: round(mid, mid >= 100 ? 0 : 4),
              bandMin: bmin,
              bandMax: bmax,
              longSize: round(lsz, 4),
              notionalUsd: Math.round(lsz * mid),
              distancePct: refMark > 0 ? round(((mid - refMark) / refMark) * 100, 2) : null,
              positions: num(r.positions),
            });
          }
        }
        const cap = Math.min(Math.max(Number(o.limit ?? 8), 3), 20);
        shortsAbove.sort((a, b) => b.notionalUsd - a.notionalUsd);
        longsBelow.sort((a, b) => b.notionalUsd - a.notionalUsd);

        const imminentPositions = nearRows
          .map(p => ({
            side: p.side,
            notionalUsd: Math.round(num(p.notional)),
            size: round(p.size, 4),
            entryPx: round(p.entry_px, refMark >= 100 ? 2 : 4),
            liquidationPx: round(p.liquidation_px, refMark >= 100 ? 2 : 4),
            distancePct: round(p.distance_pct, 2),
          }))
          .sort((a, b) => b.notionalUsd - a.notionalUsd)
          .slice(0, Math.min(cap, 10));

        return wrap({
          coin,
          interval,
          markPx: refMark || null,
          asOf: isoTime(latestT) || isoTime(nearRows[0]?.snapshot_time),
          windowPct: Math.round(span * 100),
          shortClustersAbove: shortsAbove.slice(0, cap),
          longClustersBelow: longsBelow.slice(0, cap),
          imminentPositions,
        }, { mode: 'heatmap', coin });
      }
      return wrap(trimRows(await callHyperdashTool('get_liquidation_totals_by_market', { limit: o.limit ?? 15 }, signal), o.limit ?? 20), { mode: 'totals' });
    }

    case 'hd whales': {
      const kind = o.kind || 'positions';
      const lim = o.limit ?? 15;
      if (kind === 'deposits') {
        const args = { hours: o.hours ?? 24, limit: lim, ...(o['min-usd'] !== undefined ? { min_usd: String(o['min-usd']) } : {}) };
        return wrap(trimRows(await callHyperdashTool('list_whale_deposits', args, signal), lim), { kind });
      }
      if (kind === 'leaderboard') {
        const win = LEADERBOARD_WINDOWS.has(String(o.window || '').toLowerCase()) ? String(o.window).toLowerCase() : '7d';
        const sortKey = LEADERBOARD_SORT_MAP[String(o.sort || 'total').toLowerCase()] || 'total';
        const args = { window: win, limit: lim, sort: sortKey };
        return wrap(trimRows(await callHyperdashTool('get_pnl_leaderboard', args, signal), lim), { kind, window: win, sort: sortKey });
      }
      const args = { limit: lim, ...(o.coin ? { market: o.coin.toUpperCase() } : {}), ...(o.side ? { side: o.side } : {}) };
      return wrap(trimRows(await callHyperdashTool('list_largest_positions', args, signal), lim), { kind: 'positions' });
    }

    case 'hd wallet': {
      const address = o.address.trim();
      const [stats, positions] = await Promise.all([
        callHyperdashTool('get_wallet_stats', { address }, signal).catch(e => ({ error: e.message })),
        callHyperdashTool('get_account_positions', { address }, signal).catch(e => ({ error: e.message })),
      ]);
      return wrap({
        address,
        hyperdashUrl: `https://hyperdash.com/address/${address}`,
        stats,
        positions: trimRows(positions, 25),
      });
    }

    case 'hd hlp': {
      const kind = o.kind || 'hlp';
      const lim = o.limit ?? 14;
      if (kind === 'venue_share') {
        const raw = await callHyperdashTool('venue_share', { limit: Math.max(lim, 20) }, signal);
        const rows = (Array.isArray(raw?.data) ? raw.data : [])
          .map(r => {
            const parsed = typeof r.data === 'string' ? tryJson(r.data) : r.data;
            return {
              venue: r.venue,
              asOf: isoTime(r.snapshot_time),
              ...(parsed && typeof parsed === 'object' ? parsed : { detail: parsed }),
            };
          })
          .sort((a, b) => num(b.volume_usd_24h ?? b.volume_24h) - num(a.volume_usd_24h ?? a.volume_24h));
        return wrap({ asOf: rows[0]?.asOf ?? null, data: rows.slice(0, lim) }, { kind });
      }
      if (kind === 'etf_flows') {
        const asset = (o.coin || 'BTC').toUpperCase();
        // Upstream returns oldest-first; fetch up to 1000 rows and group the most recent trading days!
        const raw = await callHyperdashTool('etf_flows', { asset, limit: 1000 }, signal);
        const rows = Array.isArray(raw?.data) ? raw.data : [];
        const byDate = new Map();
        for (const r of rows) {
          if (!r?.date) continue;
          if (!byDate.has(r.date)) byDate.set(r.date, []);
          byDate.get(r.date).push(r);
        }
        const dates = [...byDate.keys()].sort((a, b) => b.localeCompare(a)).slice(0, lim);
        const daily = dates.map(d => {
          const dayRows = byDate.get(d);
          // Prefer issuer rows per fund when present to avoid double-counting SoSoValue + Farside
          const byFund = new Map();
          for (const r of dayRows) {
            const f = String(r.fund || 'UNKNOWN').toUpperCase();
            const prev = byFund.get(f);
            if (!prev || (r.source === 'issuer' && prev.source !== 'issuer')) byFund.set(f, r);
          }
          const funds = [...byFund.values()].map(r => ({
            fund: r.fund,
            flowUsd: Math.round(num(r.flow_usd)),
            netAssetsUsd: r.net_assets_usd != null ? Math.round(num(r.net_assets_usd)) : null,
            source: r.source,
          })).sort((a, b) => Math.abs(b.flowUsd) - Math.abs(a.flowUsd));
          const totalFlowUsd = funds.reduce((sum, x) => sum + x.flowUsd, 0);
          return { date: d, totalFlowUsd, funds: funds.slice(0, 8) };
        }).filter(d => d.totalFlowUsd !== 0 || d.funds.some(f => f.netAssetsUsd != null));
        return wrap({ asset, latestDate: daily[0]?.date ?? null, daily: daily.slice(0, lim) }, { kind, asset });
      }
      // HLP vault: pass recent start_time so we get TODAY's vault equity & daily PnL (never 90 days stale!)
      const start_time = Date.now() - Math.max(14, lim + 4) * 86_400_000;
      const raw = await callHyperdashTool('get_hlp', { interval: '1d', start_time, limit: Math.min(200, (lim + 4) * 8) }, signal);
      const rows = Array.isArray(raw?.data) ? raw.data : [];
      const totals = rows
        .filter(r => r.strategy === 'total')
        .sort((a, b) => num(b.t) - num(a.t))
        .slice(0, lim)
        .map(r => ({
          date: isoTime(r.t)?.slice(0, 10) ?? null,
          accountValueUsd: Math.round(num(r.account_value)),
          dailyPnlUsd: Math.round(num(r.pnl)),
        }));
      const latestT = rows.reduce((acc, r) => Math.max(acc, num(r.t)), 0);
      const latestBreakdown = rows
        .filter(r => num(r.t) === latestT)
        .map(r => ({
          strategy: r.strategy,
          accountValueUsd: Math.round(num(r.account_value)),
          dailyPnlUsd: Math.round(num(r.pnl)),
        }));
      return wrap({
        asOf: isoTime(latestT),
        latestTotal: totals[0] ?? null,
        dailyTotals: totals,
        latestStrategies: latestBreakdown,
      }, { kind: 'hlp' });
    }

    case 'hd options': {
      const coin = (o.coin || 'BTC').toUpperCase();
      if (!['BTC', 'ETH'].includes(coin)) {
        throw new ChartsError('INVALID_ARGUMENT', 'options_iv currently supports BTC or ETH.');
      }
      const raw = await callHyperdashTool('options_iv', { coin, mode: 'latest', limit: 20 }, signal);
      const rows = (Array.isArray(raw?.data) ? raw.data : []).map(r => {
        const inner = typeof r.data === 'string' ? tryJson(r.data) : r.data;
        return { kind: r.kind || null, asOf: isoTime(r.snapshot_time), data: inner && typeof inner === 'object' ? inner : null };
      });
      const latestRow = rows.find(r => r.kind === 'latest' || r.kind === 'current') ?? rows.at(-1) ?? null;
      const weekAgoRow = rows.find(r => r.kind === 'week_ago') ?? null;
      const cur = latestRow?.data || {};
      const wk = weekAgoRow?.data || null;
      const termStructure = (Array.isArray(cur.term) ? cur.term : []).slice(0, o.limit ?? 16).map(t => ({
        expiryDate: isoTime(t.expiryMs)?.slice(0, 10) ?? null,
        days: round(t.days, 2),
        strike: t.strike != null ? round(t.strike, 0) : null,
        atmIvPct: t.atmIv != null ? round(t.atmIv, 2) : null,
      }));
      const iv30Pct = cur.iv30 != null ? round(cur.iv30, 2) : null;
      const iv30WeekAgoPct = wk?.iv30 != null ? round(wk.iv30, 2) : null;
      return wrap({
        coin,
        venue: 'Deribit',
        asOf: latestRow?.asOf ?? null,
        underlyingPx: cur.underlying != null ? round(cur.underlying, 2) : null,
        iv30Pct,
        iv30WeekAgoPct,
        iv30Change7dPts: iv30Pct != null && iv30WeekAgoPct != null ? round(iv30Pct - iv30WeekAgoPct, 2) : null,
        termStructure,
      }, { kind: 'options_iv', coin });
    }

    case 'hd stops': {
      const lim = o.limit ?? 10;
      if (o.coin) {
        const coin = o.coin.toUpperCase();
        const [summaryRaw, topRaw, allLevelsRaw, mark] = await Promise.all([
          callHyperdashTool('get_stop_summary', {}, signal).catch(() => null),
          callHyperdashTool('get_top_stop_levels', { coin, limit: Math.min(30, Math.max(lim, 12)) }, signal),
          callHyperdashTool('get_stop_levels', { coin }, signal).catch(() => null),
          resolveLiveMark(coin, signal),
        ]);
        const summaryRow = (Array.isArray(summaryRaw?.data) ? summaryRaw.data : [])
          .find(r => String(r.coin || r.market || '').toUpperCase() === coin) ?? null;
        const mapLevel = r => {
          const px = num(r.trigger_px ?? r.px ?? r.price, null);
          const sz = num(r.size, null);
          const notional = r.notional != null ? Math.round(num(r.notional)) : (px && sz ? Math.round(Math.abs(sz) * px) : null);
          return {
            side: r.side,
            ...(r.kind || r.order_type ? { kind: r.kind || r.order_type } : {}),
            ...(r.orders != null ? { orders: num(r.orders) } : {}),
            triggerPx: px,
            size: sz != null ? round(sz, 4) : null,
            notionalUsd: notional,
            distancePct: mark && px ? round(((px - mark) / mark) * 100, 2) : null,
          };
        };
        const spanPct = ['BTC', 'ETH'].includes(coin) ? 15 : 25;
        const bucketLevels = (Array.isArray(allLevelsRaw?.data) ? allLevelsRaw.data : [])
          .map(mapLevel)
          .filter(x => x.triggerPx != null && x.notionalUsd > 0 && x.distancePct != null && Math.abs(x.distancePct) <= spanPct);
        const nearbyAbove = bucketLevels
          .filter(x => x.distancePct > 0)
          .sort((a, b) => b.notionalUsd - a.notionalUsd)
          .slice(0, Math.min(lim, 8));
        const nearbyBelow = bucketLevels
          .filter(x => x.distancePct < 0)
          .sort((a, b) => b.notionalUsd - a.notionalUsd)
          .slice(0, Math.min(lim, 8));
        const largestOverall = (Array.isArray(topRaw?.data) ? topRaw.data : [])
          .map(mapLevel)
          .slice(0, Math.min(lim, 8));
        return wrap({
          coin,
          markPx: mark,
          asOf: isoTime(summaryRow?.snapshot_time),
          nearbyWindowPct: spanPct,
          summary: summaryRow,
          nearbyAbove,
          nearbyBelow,
          largestOverall,
        }, { kind: 'stops', coin });
      }
      const summaryRaw = await callHyperdashTool('get_stop_summary', {}, signal);
      return wrap(trimRows(summaryRaw, lim), { kind: 'stops' });
    }

    default:
      throw new ChartsError('UNKNOWN_TOOL', `Unknown HyperDash command: ${command}`);
  }
}
