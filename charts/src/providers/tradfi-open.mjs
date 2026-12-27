import { ChartsError } from '../errors.mjs';

const SEC_USER_AGENT = process.env.SEC_USER_AGENT || 'TruffleFinanceREA/1.0 (engineering@deepshard.org)';

export const tradfiOpenProvider = {
  id: 'tradfi_open',
  implementation: 'SEC EDGAR + NY Fed Reference Rates + US Treasury Fiscal Data + ECB Frankfurter FX + DeFiLlama + Crypto Fear & Greed (100% free & open source)',
  official: true,
  apiKeyRequired: false,
  capabilities: [
    'sec_filings', 'sec_xbrl_financials', 'sec_fulltext_search',
    'ny_fed_sofr_effr', 'us_treasury_yield_curve_and_debt', 'ecb_fx_spot_and_history',
    'defillama_tvl_and_stablecoins', 'crypto_fear_greed',
  ],
  orderExecution: false,
  hostBrowser: false,
};

let tickerMapCache = null;
let llamaProtocolsCache = { at: 0, rows: null };

function round(v, digits = 2) {
  const n = Number(v);
  if (!Number.isFinite(n)) return null;
  const f = 10 ** digits;
  return Math.round(n * f) / f;
}

async function secFetchJson(url, signal) {
  const r = await fetch(url, {
    headers: { 'User-Agent': SEC_USER_AGENT, Accept: 'application/json' },
    signal,
  });
  if (!r.ok) throw new ChartsError('PROVIDER_ERROR', `SEC EDGAR request failed (HTTP ${r.status}).`);
  return r.json();
}

async function resolveTickerToCik(ticker, signal) {
  const clean = String(ticker || '').trim().toUpperCase().replace(/^[A-Z]+:/u, '');
  if (/^\d{1,10}$/u.test(clean)) return { cik: clean.padStart(10, '0'), ticker: clean, title: null };
  if (!tickerMapCache) {
    const raw = await secFetchJson('https://www.sec.gov/files/company_tickers.json', signal);
    tickerMapCache = new Map();
    for (const row of Object.values(raw || {})) {
      if (row?.ticker && row?.cik_str !== undefined) {
        tickerMapCache.set(String(row.ticker).toUpperCase(), {
          cik: String(row.cik_str).padStart(10, '0'),
          ticker: String(row.ticker).toUpperCase(),
          title: row.title || null,
        });
      }
    }
  }
  const hit = tickerMapCache.get(clean) || tickerMapCache.get(clean.replaceAll('.', '-'));
  if (!hit) throw new ChartsError('NOT_FOUND', `Ticker "${clean}" not found in SEC EDGAR company index.`);
  return hit;
}

function spanDays(start, end) {
  if (!start || !end) return null;
  const a = Date.parse(start);
  const b = Date.parse(end);
  if (!Number.isFinite(a) || !Number.isFinite(b)) return null;
  return Math.round((b - a) / 86_400_000);
}

/**
 * Extract clean annual & standalone-quarterly XBRL series across ALL tag candidates.
 * - Merges across tag transitions (e.g. NVDA switching RevenueFromContract... -> Revenues)
 * - Strictly filters flow metrics by period duration (70–115d quarterly, 330–395d annual)
 *   so 6M/9M YTD cumulative figures NEVER overwrite 3M standalone quarters.
 */
function extractFactSeries(usGaap, tagCandidates, {
  kind = 'flow',
  unitPreference = ['USD', 'USD/shares', 'shares'],
  maxAnnual = 4,
  maxQuarterly = 6,
} = {}) {
  const annualMap = new Map();
  const quarterlyMap = new Map();
  const ytdMap = new Map();
  const usedTags = new Set();
  let primaryUnit = null;

  for (let prio = 0; prio < tagCandidates.length; prio++) {
    const tag = tagCandidates[prio];
    const concept = usGaap?.[tag];
    if (!concept?.units) continue;
    const unit = unitPreference.find(u => Array.isArray(concept.units[u]) && concept.units[u].length > 0);
    if (!unit) continue;
    if (!primaryUnit) primaryUnit = unit;
    if (unit !== primaryUnit) continue;

    for (const r of concept.units[unit]) {
      if (!r || (r.form !== '10-K' && r.form !== '10-Q') || typeof r.val !== 'number' || !Number.isFinite(r.val) || !r.end) {
        continue;
      }
      const days = spanDays(r.start, r.end);
      let target;
      if (kind === 'flow') {
        if (r.form === '10-K') {
          if (days === null || days < 330 || days > 395) continue;
          target = annualMap;
        } else if (days !== null && days >= 70 && days <= 115) {
          // Strict standalone 3-month quarter
          target = quarterlyMap;
        } else if (days !== null && days >= 150 && days <= 300) {
          // 6M / 9M YTD cumulative (common on 10-Q cash flow statements!)
          target = ytdMap;
        } else {
          continue;
        }
      } else {
        target = r.form === '10-K' ? annualMap : quarterlyMap;
      }
      const key = r.end;
      const prev = target.get(key);
      // Prefer most recently filed; tie-break by tag priority
      const filed = String(r.filed || '');
      const prevFiled = String(prev?.filed || '');
      if (!prev || filed > prevFiled || (filed === prevFiled && prio < prev._prio)) {
        target.set(key, {
          end: r.end,
          start: r.start || null,
          days,
          val: r.val,
          form: r.form,
          fy: r.fy ?? null,
          fp: r.fp ?? null,
          filed: r.filed || null,
          _tag: tag,
          _prio: prio,
        });
        usedTags.add(tag);
      }
    }
  }

  if (!annualMap.size && !quarterlyMap.size && !ytdMap.size) return null;
  const clean = list => list
    .sort((a, b) => String(b.end).localeCompare(String(a.end)))
    .map(({ _tag, _prio, ...rest }) => rest);

  const latestAnnual = clean([...annualMap.values()]).slice(0, maxAnnual);
  const latestQuarterly = clean([...quarterlyMap.values()]).slice(0, maxQuarterly);
  const latestYtd = kind === 'flow' ? clean([...ytdMap.values()]).slice(0, 2) : [];
  const primaryTag = [...annualMap.values(), ...quarterlyMap.values(), ...ytdMap.values()]
    .sort((a, b) => String(b.end).localeCompare(String(a.end)))[0]?._tag ?? [...usedTags][0];

  // Compute TTM (sum of 4 latest standalone quarters within ~14 months) for flow metrics
  let ttm = null;
  if (kind === 'flow' && latestQuarterly.length >= 4) {
    const q4 = latestQuarterly.slice(0, 4);
    const totalSpan = spanDays(q4[3].start || q4[3].end, q4[0].end);
    if (totalSpan !== null && totalSpan >= 330 && totalSpan <= 405) {
      ttm = {
        val: Number(q4.reduce((sum, x) => sum + x.val, 0).toFixed(4)),
        asOf: q4[0].end,
        quarters: q4.length,
      };
    }
  }

  return {
    tag: primaryTag,
    unit: primaryUnit,
    ttm,
    latestAnnual,
    latestQuarterly,
    ...(latestYtd.length ? { latestYtd } : {}),
  };
}

async function fetchYieldBenchmarks(signal) {
  // Fast zero-key HTTP scanner read for live US Treasury par yields (2Y/5Y/10Y/30Y), DXY & VIX
  try {
    const symbols = ['TVC:US02Y', 'TVC:US05Y', 'TVC:US10Y', 'TVC:US30Y', 'TVC:DXY', 'CBOE:VIX'];
    const r = await fetch('https://scanner.tradingview.com/global/scan', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        symbols: { tickers: symbols, query: { types: [] } },
        columns: ['close', 'change', 'change_abs', 'update_mode'],
      }),
      signal,
    });
    if (!r.ok) return null;
    const body = await r.json();
    const out = {};
    for (const row of body?.data || []) {
      const sym = String(row.s || '');
      const [close, changePct, changeAbs] = row.d || [];
      if (typeof close === 'number' && Number.isFinite(close)) {
        const key = sym.split(':').at(-1);
        out[key] = { value: round(close, 3), changePct: round(changePct, 2), changeAbs: round(changeAbs, 3) };
      }
    }
    if (out.US10Y && out.US02Y) {
      out.spread2s10sBps = Math.round((out.US10Y.value - out.US02Y.value) * 100);
    }
    return Object.keys(out).length ? out : null;
  } catch {
    return null;
  }
}

export async function executeTradfiOpen(command, o, signal) {
  const wrap = (data, providerName = 'tradfi_open', extra = {}) => ({
    provider: providerName,
    data,
    ...extra,
  });

  switch (command) {
    case 'sec filings': {
      const meta = await resolveTickerToCik(o.ticker, signal);
      const sub = await secFetchJson(`https://data.sec.gov/submissions/CIK${meta.cik}.json`, signal);
      const rec = sub?.filings?.recent || {};
      const formsFilter = o.forms
        ? new Set(String(o.forms).split(',').map(s => s.trim().toUpperCase()).filter(Boolean))
        : null;
      const limit = o.limit ?? 15;
      const filings = [];
      const n = (rec.accessionNumber || []).length;
      const cikInt = String(Number(meta.cik));
      for (let i = 0; i < n && filings.length < limit; i++) {
        const form = String(rec.form?.[i] || '');
        if (formsFilter && !formsFilter.has(form.toUpperCase())) continue;
        const accn = String(rec.accessionNumber?.[i] || '');
        const accnNoDash = accn.replaceAll('-', '');
        const doc = String(rec.primaryDocument?.[i] || '');
        filings.push({
          form,
          filingDate: rec.filingDate?.[i] || null,
          reportDate: rec.reportDate?.[i] || null,
          accessionNumber: accn,
          description: rec.primaryDocDescription?.[i] || form,
          url: doc ? `https://www.sec.gov/Archives/edgar/data/${cikInt}/${accnNoDash}/${doc}` : null,
        });
      }
      return wrap({
        ticker: meta.ticker,
        cik: meta.cik,
        companyName: sub.name || meta.title,
        sic: sub.sic || null,
        sicDescription: sub.sicDescription || null,
        exchanges: sub.exchanges || [],
        fiscalYearEnd: sub.fiscalYearEnd || null,
        filings,
      }, 'sec_edgar');
    }

    case 'sec financials': {
      const meta = await resolveTickerToCik(o.ticker, signal);
      const facts = await secFetchJson(`https://data.sec.gov/api/xbrl/companyfacts/CIK${meta.cik}.json`, signal);
      const gaap = facts?.facts?.['us-gaap'] || {};
      const metrics = {
        revenue: extractFactSeries(gaap, [
          'Revenues',
          'RevenueFromContractWithCustomerExcludingAssessedTax',
          'RevenueFromContractWithCustomerIncludingAssessedTax',
          'SalesRevenueNet',
        ], { kind: 'flow' }),
        grossProfit: extractFactSeries(gaap, ['GrossProfit'], { kind: 'flow' }),
        operatingIncome: extractFactSeries(gaap, ['OperatingIncomeLoss'], { kind: 'flow' }),
        netIncome: extractFactSeries(gaap, ['NetIncomeLoss'], { kind: 'flow' }),
        epsDiluted: extractFactSeries(gaap, ['EarningsPerShareDiluted'], { kind: 'flow', unitPreference: ['USD/shares'] }),
        researchAndDevelopment: extractFactSeries(gaap, ['ResearchAndDevelopmentExpense'], { kind: 'flow' }),
        operatingCashFlow: extractFactSeries(gaap, ['NetCashProvidedByUsedInOperatingActivities'], { kind: 'flow' }),
        capex: extractFactSeries(gaap, [
          'PaymentsToAcquirePropertyPlantAndEquipment',
          'PaymentsToAcquireProductiveAssets',
          'PaymentsToAcquirePropertyAndEquipment',
          'PropertyPlantAndEquipmentAdditions',
        ], { kind: 'flow' }),
        cashAndEquivalents: extractFactSeries(gaap, [
          'CashAndCashEquivalentsAtCarryingValue',
          'CashCashEquivalentsAndShortTermInvestments',
        ], { kind: 'instant' }),
        longTermDebt: extractFactSeries(gaap, ['LongTermDebtNoncurrent', 'LongTermDebt'], { kind: 'instant' }),
        totalAssets: extractFactSeries(gaap, ['Assets'], { kind: 'instant' }),
        stockholdersEquity: extractFactSeries(gaap, ['StockholdersEquity'], { kind: 'instant' }),
      };

      const growth = {};
      for (const k of ['revenue', 'netIncome', 'operatingIncome']) {
        const ann = metrics[k]?.latestAnnual || [];
        if (ann.length >= 2 && ann[1].val && ann[1].val !== 0) {
          growth[`${k}AnnualYoYPct`] = round(((ann[0].val - ann[1].val) / Math.abs(ann[1].val)) * 100, 2);
        }
        const qtrs = metrics[k]?.latestQuarterly || [];
        if (qtrs.length >= 2) {
          // Find same quarter ~1 year earlier (330..400 days prior)
          const q0 = qtrs[0];
          const prior = qtrs.find(q => {
            const d = spanDays(q.end, q0.end);
            return d !== null && d >= 330 && d <= 400;
          });
          if (prior && prior.val && prior.val !== 0) {
            growth[`${k}QuarterlyYoYPct`] = round(((q0.val - prior.val) / Math.abs(prior.val)) * 100, 2);
          }
        }
      }

      const sameEnd = (a, b) => {
        if (!a || !b) return false;
        const d = spanDays(a, b);
        return d !== null && Math.abs(d) <= 15;
      };
      const useTtm = Boolean(metrics.revenue?.ttm);
      const revAsOf = useTtm ? metrics.revenue.ttm.asOf : (metrics.revenue?.latestAnnual?.[0]?.end ?? null);
      const pickAligned = m => {
        if (!m || !revAsOf) return null;
        if (useTtm && m.ttm && sameEnd(m.ttm.asOf, revAsOf)) return m.ttm.val;
        const ann = (m.latestAnnual || []).find(r => sameEnd(r.end, revAsOf));
        return ann ? ann.val : null;
      };

      const revRef = useTtm ? metrics.revenue.ttm.val : (metrics.revenue?.latestAnnual?.[0]?.val ?? null);
      const gpRef = pickAligned(metrics.grossProfit);
      const opRef = pickAligned(metrics.operatingIncome);
      const niRef = pickAligned(metrics.netIncome);

      // Compute aligned FCF: strictly match OCF and CapEx on the exact same period end!
      const ocfAnn = metrics.operatingCashFlow?.latestAnnual?.[0] ?? null;
      const capexAnn = ocfAnn ? (metrics.capex?.latestAnnual || []).find(r => sameEnd(r.end, ocfAnn.end)) : null;
      const ocfTtm = metrics.operatingCashFlow?.ttm ?? null;
      const capexTtm = ocfTtm && metrics.capex?.ttm && sameEnd(metrics.capex.ttm.asOf, ocfTtm.asOf) ? metrics.capex.ttm : null;
      const ocfRef = (useTtm && ocfTtm && sameEnd(ocfTtm.asOf, revAsOf)) ? ocfTtm.val : (ocfAnn && sameEnd(ocfAnn.end, revAsOf) ? ocfAnn.val : null);
      const capexRef = (useTtm && capexTtm && sameEnd(capexTtm.asOf, revAsOf)) ? capexTtm.val : (capexAnn && sameEnd(capexAnn.end, revAsOf) ? capexAnn.val : null);
      const fcfRef = ocfRef != null && capexRef != null ? ocfRef - Math.abs(capexRef) : null;

      // Also provide latest YTD cash flow FCF when available (e.g., 9M 10-Q cash flows)
      const ocfYtd = metrics.operatingCashFlow?.latestYtd?.[0] ?? null;
      const capexYtd = ocfYtd ? (metrics.capex?.latestYtd || []).find(r => sameEnd(r.end, ocfYtd.end) && Math.abs((r.days || 0) - (ocfYtd.days || 0)) <= 10) : null;
      const ytdCashFlow = ocfYtd ? {
        start: ocfYtd.start,
        end: ocfYtd.end,
        days: ocfYtd.days,
        fp: ocfYtd.fp,
        operatingCashFlowUsd: ocfYtd.val,
        capexUsd: capexYtd ? Math.abs(capexYtd.val) : null,
        freeCashFlowUsd: capexYtd ? ocfYtd.val - Math.abs(capexYtd.val) : null,
      } : null;

      const latestInstant = m => {
        const all = [...(m?.latestQuarterly || []), ...(m?.latestAnnual || [])]
          .sort((a, b) => String(b.end).localeCompare(String(a.end)));
        return all[0] ?? null;
      };
      const cashRow = latestInstant(metrics.cashAndEquivalents);
      const debtRow = latestInstant(metrics.longTermDebt);

      const summary = {
        basis: useTtm ? 'TTM' : 'latest_annual',
        asOf: revAsOf,
        revenueUsd: revRef,
        grossMarginPct: revRef && gpRef != null ? round((gpRef / revRef) * 100, 2) : null,
        operatingMarginPct: revRef && opRef != null ? round((opRef / revRef) * 100, 2) : null,
        netMarginPct: revRef && niRef != null ? round((niRef / revRef) * 100, 2) : null,
        operatingCashFlowUsd: ocfRef,
        capexUsd: capexRef != null ? Math.abs(capexRef) : null,
        freeCashFlowUsd: fcfRef,
        ...(ytdCashFlow ? { latestYtdCashFlow: ytdCashFlow } : {}),
        cashUsd: cashRow?.val ?? null,
        longTermDebtUsd: debtRow?.val ?? null,
        netCashUsd: cashRow && debtRow ? cashRow.val - debtRow.val : null,
      };

      return wrap({
        ticker: meta.ticker,
        cik: meta.cik,
        entityName: facts.entityName || meta.title,
        summary,
        growthSummary: growth,
        metrics,
      }, 'sec_edgar');
    }

    case 'sec search': {
      const params = new URLSearchParams({ q: o.query });
      if (o.forms) params.set('forms', o.forms);
      if (o.from) params.set('startdt', o.from.slice(0, 10));
      if (o.to) params.set('enddt', o.to.slice(0, 10));
      const data = await secFetchJson(`https://efts.sec.gov/LATEST/search-index?${params.toString()}`, signal);
      const limit = o.limit ?? 12;
      const hits = (data?.hits?.hits || []).slice(0, limit).map(h => {
        const src = h._source || {};
        const cik = String((src.ciks || [])[0] || '').replace(/^0+/u, '');
        const adsh = String(src.adsh || '').replaceAll('-', '');
        return {
          entity: (src.display_names || [])[0] || null,
          form: src.form || null,
          fileDate: src.file_date || null,
          periodEnding: src.period_ending || null,
          accessionNumber: src.adsh || null,
          url: cik && adsh ? `https://www.sec.gov/Archives/edgar/data/${cik}/${adsh}/` : null,
        };
      });
      return wrap({ query: o.query, totalHits: data?.hits?.total?.value ?? hits.length, hits }, 'sec_edgar');
    }

    case 'macro rates': {
      const [nyFedRes, debtRes, ratesRes, curve] = await Promise.all([
        fetch('https://markets.newyorkfed.org/api/rates/all/latest.json', { signal }).then(r => r.ok ? r.json() : null).catch(() => null),
        fetch('https://api.fiscaldata.treasury.gov/services/api/fiscal_service/v2/accounting/od/debt_to_penny?sort=-record_date&page[size]=5', { signal }).then(r => r.ok ? r.json() : null).catch(() => null),
        fetch('https://api.fiscaldata.treasury.gov/services/api/fiscal_service/v2/accounting/od/avg_interest_rates?sort=-record_date&page[size]=18', { signal }).then(r => r.ok ? r.json() : null).catch(() => null),
        fetchYieldBenchmarks(signal),
      ]);
      const refRates = (nyFedRes?.refRates || []).map(r => ({
        type: r.type,
        effectiveDate: r.effectiveDate,
        percentRate: r.percentRate ?? null,
        volumeInBillions: r.volumeInBillions ?? null,
        targetRateFrom: r.targetRateFrom ?? null,
        targetRateTo: r.targetRateTo ?? null,
        average30day: r.average30day ?? null,
        average90day: r.average90day ?? null,
        average180day: r.average180day ?? null,
      }));
      const debt = (debtRes?.data || []).slice(0, 3).map(d => ({
        date: d.record_date,
        debtHeldByPublicUsd: Number(d.debt_held_public_amt),
        intragovHoldingsUsd: Number(d.intragov_hold_amt),
        totalPublicDebtUsd: Number(d.tot_pub_debt_out_amt),
      }));
      const latestDate = ratesRes?.data?.[0]?.record_date || null;
      const treasuryAvgRates = (ratesRes?.data || [])
        .filter(r => r.record_date === latestDate)
        .map(r => ({ security: r.security_desc, type: r.security_type_desc, avgInterestRatePct: Number(r.avg_interest_rate_amt) }));
      if (!refRates.length && !debt.length && !treasuryAvgRates.length && !curve) {
        throw new ChartsError('PROVIDER_ERROR', 'All macro rate sources failed to respond.');
      }
      return wrap({
        benchmarkYieldCurve: curve,
        nyFedReferenceRates: refRates,
        usTreasuryDebtToThePenny: debt,
        usTreasuryAvgInterestRates: { recordDate: latestDate, securities: treasuryAvgRates },
      }, 'us_macro_open');
    }

    case 'fx rates': {
      const base = (o.base || 'USD').toUpperCase();
      const params = new URLSearchParams({ base });
      if (o.currencies) params.set('symbols', String(o.currencies).toUpperCase());
      const pathPart = o.from && o.to
        ? `${o.from.slice(0, 10)}..${o.to.slice(0, 10)}`
        : o.from
          ? o.from.slice(0, 10)
          : 'latest';
      const r = await fetch(`https://api.frankfurter.dev/v1/${pathPart}?${params.toString()}`, { signal });
      if (!r.ok) throw new ChartsError('PROVIDER_ERROR', `Frankfurter ECB FX request failed (HTTP ${r.status}).`);
      const fx = await r.json();
      return wrap(fx, 'ecb_frankfurter');
    }

    case 'defi tvl': {
      const lim = o.limit ?? 15;
      const q = String(o.query || '').trim().toLowerCase();
      if (q) {
        if (!llamaProtocolsCache.rows || Date.now() - llamaProtocolsCache.at > 300_000) {
          const r = await fetch('https://api.llama.fi/protocols', { signal });
          if (!r.ok) throw new ChartsError('PROVIDER_ERROR', `DeFi TVL request failed (HTTP ${r.status}).`);
          llamaProtocolsCache = { at: Date.now(), rows: await r.json() };
        }
        const matched = (llamaProtocolsCache.rows || [])
          .filter(p => String(p.name || '').toLowerCase().includes(q) || String(p.symbol || '').toLowerCase() === q || String(p.category || '').toLowerCase().includes(q))
          .sort((a, b) => (b.tvl || 0) - (a.tvl || 0))
          .slice(0, lim)
          .map(p => ({
            name: p.name,
            symbol: p.symbol || null,
            category: p.category || null,
            tvlUsd: Math.round(p.tvl || 0),
            change1dPct: round(p.change_1d, 2),
            change7dPct: round(p.change_7d, 2),
            chains: (p.chains || []).slice(0, 6),
          }));
        return wrap({ query: o.query, protocols: matched }, 'defi_open');
      }
      const r = await fetch('https://api.llama.fi/v2/chains', { signal });
      if (!r.ok) throw new ChartsError('PROVIDER_ERROR', `DeFi chains request failed (HTTP ${r.status}).`);
      const chains = (await r.json())
        .filter(c => typeof c.tvl === 'number' && c.tvl > 0)
        .sort((a, b) => b.tvl - a.tvl);
      const totalTvlUsd = Math.round(chains.reduce((s, c) => s + c.tvl, 0));
      return wrap({
        totalDefiTvlUsd: totalTvlUsd,
        chainsCount: chains.length,
        topChains: chains.slice(0, lim).map(c => ({
          name: c.name,
          tokenSymbol: c.tokenSymbol || null,
          tvlUsd: Math.round(c.tvl),
          sharePct: totalTvlUsd > 0 ? round((c.tvl / totalTvlUsd) * 100, 2) : null,
        })),
      }, 'defi_open');
    }

    case 'defi stablecoins': {
      const lim = o.limit ?? 12;
      const r = await fetch('https://stablecoins.llama.fi/stablecoins?includePrices=true', { signal });
      if (!r.ok) throw new ChartsError('PROVIDER_ERROR', `Stablecoins request failed (HTTP ${r.status}).`);
      const body = await r.json();
      const assets = (body?.peggedAssets || [])
        .map(a => {
          const cur = a.circulating?.peggedUSD ?? 0;
          const prevDay = a.circulatingPrevDay?.peggedUSD ?? 0;
          const prevWeek = a.circulatingPrevWeek?.peggedUSD ?? 0;
          const prevMonth = a.circulatingPrevMonth?.peggedUSD ?? 0;
          return {
            name: a.name,
            symbol: a.symbol,
            pegType: a.pegType,
            circulatingUsd: Math.round(cur),
            change1dUsd: prevDay ? Math.round(cur - prevDay) : null,
            change7dUsd: prevWeek ? Math.round(cur - prevWeek) : null,
            change30dUsd: prevMonth ? Math.round(cur - prevMonth) : null,
            change7dPct: prevWeek > 0 ? round(((cur - prevWeek) / prevWeek) * 100, 2) : null,
            price: round(a.price, 4),
          };
        })
        .filter(a => a.circulatingUsd > 0)
        .sort((a, b) => b.circulatingUsd - a.circulatingUsd);
      const totalUsd = assets.reduce((s, a) => s + a.circulatingUsd, 0);
      const total7dChangeUsd = assets.reduce((s, a) => s + (a.change7dUsd || 0), 0);
      return wrap({
        totalStablecoinSupplyUsd: totalUsd,
        total7dChangeUsd,
        topStablecoins: assets.slice(0, lim),
      }, 'defi_open');
    }

    case 'crypto fear_greed': {
      const lim = Math.min(Math.max(Number(o.limit ?? 7), 1), 30);
      const r = await fetch(`https://api.alternative.me/fng/?limit=${lim}`, { signal });
      if (!r.ok) throw new ChartsError('PROVIDER_ERROR', `Fear & Greed request failed (HTTP ${r.status}).`);
      const body = await r.json();
      const rows = (body?.data || []).map(x => ({
        date: x.timestamp ? new Date(Number(x.timestamp) * 1000).toISOString().slice(0, 10) : null,
        value: Number(x.value),
        classification: x.value_classification,
      }));
      return wrap({ latest: rows[0] ?? null, history: rows }, 'sentiment_open');
    }

    default:
      throw new ChartsError('UNKNOWN_TOOL', `Unknown TradFi Open command: ${command}`);
  }
}
