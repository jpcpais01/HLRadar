// The filter "orchestra": hard gates (pass/fail with a reason) + a skill score used to rank survivors.
// Gates only read precomputed metrics, so changing thresholds in the UI re-ranks instantly without refetching.
import { clamp, expectedMaxSharpe, psrFromMoments } from './stats.js';

export const DEFAULT_CONFIG = {
  // ---- Stage 0: leaderboard prefilter (cheap, runs on every wallet in the leaderboard) ----
  universe: {
    minAccountValue: 25000,
    minAllTimeVolume: 10e6,
    minAllTimePnl: 10000,
    requirePositiveMonth: true,
    maxMonthlyTurnover: 800, // month volume / account value; above this is market-making / HFT territory
    deepScanCount: 600, // how many prefiltered wallets get the full (rate-limited) analysis
    includeVaults: true, // vault leaders are literally small funds on HL
    minVaultTvl: 100000,
  },
  // ---- Deep scan ----
  scan: {
    lookbackDays: 180,
    maxFillPages: 4, // x2000 fills
    weightPerMinute: 1000, // HL allows 1200/min per IP
    counterpartyLookups: 3, // largest funding counterparties checked per wallet
  },
  // ---- Hard gates ----
  gates: {
    sample: { enabled: true, minTrades: 40, minActiveDays: 20 },
    longevity: { enabled: true, minDays: 60 },
    active: { enabled: true, maxDaysSinceLastTrade: 14 },
    style: { enabled: true, minMedianHoldHours: 0.25, maxMedianHoldHours: 168, maxTradesPerDay: 50, maxFillsPerDay: 400 },
    volume: { enabled: true, minVolume: 2e6, minMedianTradeNotional: 5000 },
    assetClass: { enabled: true, maxMemeShare: 0.35 },
    // Off for the all-asset radar; on in the Traders tab's own gate set (stocksGates).
    stocks: { enabled: false, minShare: 0.6, requireProfit: true, minTrades: 20 },
    // Stop orders: on real data most profitable HL wallets exit manually, so stop-order usage feeds the score by
    // default and the hard gate is on realized loss control. Raise minStopCoverage to require stop orders.
    riskManagement: { enabled: true, minStopCoverage: 0, minSaneStopShare: 0, minEvaluatedTrades: 10, worstTradeFloor: -0.15, p5TradeFloor: -0.04 },
    funding: { enabled: false, minCounterpartyValue: 1e6 },
    luck: { enabled: true, minDeflatedSharpe: 0.5, minPsr: 0.95 },
    consistency: { enabled: true, minPositiveMonthShare: 0.6, minPositiveWeekShare: 0.55, requireBothHalvesPositive: true },
    drawdown: { enabled: true, maxDrawdown: 0.35 },
    concentration: { enabled: true, maxTopTradeShare: 0.3, requirePositiveExTop1Pct: true },
    payoff: { enabled: true, minProfitFactor: 1.15 },
    leverage: { enabled: true, maxP90Leverage: 15, maxCurrentLeverage: 15, maxLiquidations: 0 },
    openRisk: { enabled: true, minOpenPnlPct: -0.25, softOpenPnlPct: -0.1, maxOpenVsWorstTrade: 5 },
    // Bag holding: positions replayed against hourly prices, so open-position pain counts even if it was later closed green.
    bagHolding: { enabled: true, minWorstOpenLoss: -0.25, maxMtmDrawdown: 0.35, minWorstMae: -0.25, maxRescuedBags: 2, deepLossPct: 0.1, maxLoserHoldRatio: 4, minPriceCoverage: 0.5 },
  },
  finalists: { count: 25 },
  // Second tier: wallets that miss a strict gate but pass these slightly looser versions. The hard safety rules
  // (leverage, material liquidations, memecoins, open losses, max drawdown, activity) are NOT relaxed.
  extended: {
    enabled: true,
    count: 100,
    weight: 0.5, // their vote in the consensus, relative to a core finalist with the same skill score
    gates: {
      luck: { minDeflatedSharpe: 0.15, minPsr: 0.85 },
      consistency: { minPositiveMonthShare: 0.5, minPositiveWeekShare: 0.5 },
      riskManagement: { p5TradeFloor: -0.06, worstTradeFloor: -0.2 },
      concentration: { maxTopTradeShare: 0.4 },
      style: { maxMedianHoldHours: 336 },
      volume: { minVolume: 1e6 },
      sample: { minTrades: 30 },
      payoff: { minProfitFactor: 1.1 },
    },
  },
  // Number of "trials" for multiple-testing correction. 0 = use number of wallets that passed the size/volume prefilter.
  nTrialsOverride: 0,
  // ---- Stocks & ETFs discovery (Stocks tab). Most HIP-3 stock traders are not on the main leaderboard, so candidates
  // come from sampling live trades on the stock/ETF markets of every builder dex (xyz:NVDA, xyz:XYZ100, ...). ----
  stocksScan: { sampleMinutes: 20, minMarketVolume: 250000, maxCandidates: 400, minAccountValue: 10000, minAllTimePnl: 5000, maxMonthlyTurnover: 800, maxAgeHours: 24 },
  signals: { bigTradeUsd: 250000, bigTradeEquityPct: 0.25, freshHours: 48, clusterMinutes: 15, reanalyzeAfterHours: 24 },
};

// Traders tab gates: the same checks, tuned for stock traders (holds up to 3 weeks, smaller size bar, stocks gate on).
DEFAULT_CONFIG.stocksGates = mergeConfig(DEFAULT_CONFIG.gates, {
  stocks: { enabled: true },
  style: { maxMedianHoldHours: 504 },
  volume: { minVolume: 1e6, minMedianTradeNotional: 500 },
});

export const GATE_INFO = {
  sample: { layer: 'Data & style', label: 'Enough trades', short: 'sample', why: 'Fewer than ~40 closing trades (or 20 active days) is too small a sample to tell skill from noise.' },
  longevity: { layer: 'Data & style', label: 'Track record length', short: 'history', why: 'A few lucky weeks are common; surviving months of regime changes is not.' },
  active: { layer: 'Data & style', label: 'Still active', short: 'inactive', why: 'We want to copy wallets that are trading now.' },
  style: { layer: 'Data & style', label: 'Intraday / few-day style', short: 'style', why: 'Median hold between 15 min and 7 days. Rejects market makers/HFT (not copyable) and long-term holders.' },
  volume: { layer: 'Data & style', label: 'Serious volume', short: 'volume', why: 'Large, sustained volume means real capital and real conviction, and filters out dust accounts.' },
  assetClass: { layer: 'Your filters', label: 'Not a memecoin gambler', short: 'memes', why: 'Memecoin PnL is dominated by lottery-like jumps. Equities, indices, commodities and majors reward analysis more.' },
  stocks: { layer: 'Your filters', label: 'Trades stocks & ETFs', short: 'stocks', why: 'Most of the volume (60%+) is in single stocks, stock indices and ETFs (Nasdaq-100, S&P 500, NVDA, TSLA, SOXL and so on), the stocks part is profitable on its own, and stock trades are held within the hold-time range.' },
  riskManagement: { layer: 'Your filters', label: 'Uses stops, sanely', short: 'stops', why: 'Losses are cut: no single trade lost more than 15% of equity and the worst 5% of trades lose under 4% each. Stop orders placed while a trade was open (at a distance that is neither noise-tight nor past liquidation) raise the score; set a minimum stop coverage to make them mandatory.' },
  funding: { layer: 'Your filters', label: 'Funded by a large wallet', short: 'funding', why: 'At least one on-HL funding counterparty holds over $1M. Off by default: most deposits arrive through the bridge, which hides the source.' },
  luck: { layer: 'Skill vs luck', label: 'Beats the luck benchmark', short: 'luck', why: 'Deflated Sharpe Ratio: the probability that the Sharpe ratio beats what the luckiest zero-skill wallets would show, given how many wallets we screened, the shortlist size, fat tails and track length. Uses daily and per-trade returns; either can pass.' },
  consistency: { layer: 'Skill vs luck', label: 'Consistent over time', short: 'consistency', why: 'Most months (or weeks) profitable, and profitable in both halves of the history, an out-of-sample check.' },
  drawdown: { layer: 'Skill vs luck', label: 'Controlled drawdown', short: 'drawdown', why: 'Gamblers who later got lucky usually show deep drawdowns first.' },
  concentration: { layer: 'Skill vs luck', label: 'Not one lucky trade', short: 'one trade', why: 'Biggest trade under 30% of profit, and still profitable after removing the best 1% of trades.' },
  payoff: { layer: 'Skill vs luck', label: 'Healthy win/payoff mix', short: 'payoff', why: 'Profit factor above 1.15, and not the "picking up pennies" pattern (very high win rate with rare huge losses).' },
  leverage: { layer: 'Skill vs luck', label: 'Sane leverage, no liquidations', short: 'leverage', why: 'Huge leverage turns noise into huge PnL both ways. A liquidation that cost 2%+ of equity is a risk-management failure (tiny liquidations of small isolated side positions are ignored).' },
  openRisk: { layer: 'Skill vs luck', label: 'Not hiding losses', short: 'open loss', why: 'Realized stats look great if you never close losers. Rejects wallets sitting on an open loss over 25% of equity right now, or over 10% when that is 5x+ the worst loss they have ever closed.' },
  bagHolding: { layer: 'Skill vs luck', label: "Doesn't sit on losers", short: 'bag holder', why: 'Replays every position against hourly prices. Rejects wallets that, at any point in the history, carried open losses beyond 25% of equity, had a mark-to-market drawdown (open PnL included) over 35%, let a single trade go 25%+ of equity underwater, repeatedly rode 10%+ losers back to breakeven ("rescued bags"), or hold losers 4x longer than winners. Realized PnL hides all of these.' },
};

const pct = (x) => (x === null || x === undefined ? 'n/a' : `${(x * 100).toFixed(1)}%`);
const f2 = (x) => (x === null || x === undefined || !Number.isFinite(x) ? 'n/a' : x.toFixed(2));

export function evaluateGates(m, cfg) {
  const g = cfg.gates;
  const out = [];
  const add = (id, pass, detail, note) => out.push({ id, ...GATE_INFO[id], enabled: g[id]?.enabled !== false, pass, detail, note });

  add('sample', m.nTrades >= g.sample.minTrades && m.activeDays >= g.sample.minActiveDays, `${m.nTrades} trades, ${m.activeDays} active days`);
  const histDays = Math.max(m.spanDays, (Date.now() - (m.historyStart || Date.now())) / 86400e3);
  add('longevity', histDays >= g.longevity.minDays, `${histDays.toFixed(0)} days of history`);
  add('active', m.daysSinceLastTrade <= g.active.maxDaysSinceLastTrade, `last trade ${f2(m.daysSinceLastTrade)} days ago`);
  add('style', m.medianHoldHours !== null && m.medianHoldHours >= g.style.minMedianHoldHours && m.medianHoldHours <= g.style.maxMedianHoldHours && m.tradesPerDay <= g.style.maxTradesPerDay && (m.fillsPerDay ?? 0) <= (g.style.maxFillsPerDay ?? Infinity),
    `median hold ${f2(m.medianHoldHours)}h (${m.holdMethod || 'round trips'}), ${f2(m.tradesPerDay)} closes/day, ${f2(m.fillsPerDay)} fills/day`);
  add('volume', m.volume >= g.volume.minVolume && m.medianTradeNotional >= g.volume.minMedianTradeNotional,
    `$${(m.volume / 1e6).toFixed(1)}M volume, median trade $${Math.round(m.medianTradeNotional).toLocaleString()}`);
  add('assetClass', m.memeShare <= g.assetClass.maxMemeShare, `memes ${pct(m.memeShare)}, TradFi ${pct(m.tradfiShare)} of volume`);

  const st = m.stocks || { share: 0, pnl: 0, nTrades: 0, medianHoldHours: null };
  const sg = g.stocks || DEFAULT_CONFIG.gates.stocks;
  const stHold = st.medianHoldHours ?? m.medianHoldHours;
  add('stocks', st.share >= sg.minShare && (!sg.requireProfit || st.pnl > 0) && st.nTrades >= (sg.minTrades ?? 0) && stHold !== null && stHold >= g.style.minMedianHoldHours && stHold <= g.style.maxMedianHoldHours,
    `stocks/ETFs ${pct(st.share)} of volume, ${st.nTrades} trades, PnL $${Math.round(st.pnl).toLocaleString()}, median stock hold ${f2(stHold)}h`);

  const t = m.tpsl;
  const enoughOrders = t.evaluated >= g.riskManagement.minEvaluatedTrades;
  const stopsOk = !enoughOrders || (t.slCoverage >= g.riskManagement.minStopCoverage && t.saneStopShare >= g.riskManagement.minSaneStopShare);
  add('riskManagement', stopsOk && m.worstTradePct >= g.riskManagement.worstTradeFloor && m.p5TradePct >= (g.riskManagement.p5TradeFloor ?? -1),
    enoughOrders ? `stops on ${pct(t.slCoverage)} of ${t.evaluated} recent trades (sane ${pct(t.saneStopShare)}, median ${pct(t.medianStopPct)} away); worst trade ${pct(m.worstTradePct)}, worst-5% ${pct(m.p5TradePct)}`
      : `only ${t.evaluated} trades covered by order history; worst trade ${pct(m.worstTradePct)}, worst-5% ${pct(m.p5TradePct)}`,
    enoughOrders ? null : 'Stop usage not judged: not enough order history');

  const bigCp = (m.flows.counterparties || []).filter((c) => (c.value || 0) >= g.funding.minCounterpartyValue);
  add('funding', bigCp.length > 0, bigCp.length ? `${bigCp.length} funding counterparties above $${(g.funding.minCounterpartyValue / 1e6).toFixed(1)}M` : 'no large on-HL funding counterparty found');

  const luckPass = (m.dsr >= g.luck.minDeflatedSharpe || m.tradeDsr >= g.luck.minDeflatedSharpe) && Math.max(m.psr, m.tradePsr) >= g.luck.minPsr;
  add('luck', luckPass, `DSR daily ${f2(m.dsr)}, per-trade ${f2(m.tradeDsr)}; Sharpe ${f2(m.annSharpe)} vs luck benchmark ${f2(m.luckBenchmarkAnnSharpe)}`);

  const useMonths = m.nMonths >= 3;
  const consPass = (useMonths ? m.positiveMonthShare >= g.consistency.minPositiveMonthShare : (m.positiveWeekShare ?? 0) >= g.consistency.minPositiveWeekShare)
    && (!g.consistency.requireBothHalvesPositive || (m.sharpeFirstHalf > 0 && m.sharpeSecondHalf > 0));
  add('consistency', consPass, `${useMonths ? `${pct(m.positiveMonthShare)} of ${m.nMonths} months` : `${pct(m.positiveWeekShare)} of weeks`} positive; Sharpe 1st half ${f2(m.sharpeFirstHalf)}, 2nd half ${f2(m.sharpeSecondHalf)}`);
  add('drawdown', m.maxDrawdown <= g.drawdown.maxDrawdown, `max drawdown ${pct(m.maxDrawdown)}`);
  add('concentration', m.totalPnl > 0 && (m.topTradeShare ?? 1) <= g.concentration.maxTopTradeShare && (!g.concentration.requirePositiveExTop1Pct || m.pnlExTop1Pct > 0),
    `best trade = ${pct(m.topTradeShare)} of profit; PnL without top 1% of trades $${Math.round(m.pnlExTop1Pct).toLocaleString()}`);
  const pennies = m.winRate > 0.85 && m.payoffRatio !== null && m.payoffRatio < 0.25;
  add('payoff', m.profitFactor >= g.payoff.minProfitFactor && !pennies, `profit factor ${f2(m.profitFactor)}, win rate ${pct(m.winRate)}, payoff ${f2(m.payoffRatio)}${pennies ? ' (pennies pattern)' : ''}`);
  add('leverage', m.p90Leverage <= g.leverage.maxP90Leverage && m.currentLeverage <= g.leverage.maxCurrentLeverage && (m.materialLiquidations ?? m.liquidations) <= g.leverage.maxLiquidations,
    `p90 trade leverage ${f2(m.p90Leverage)}x, now ${f2(m.currentLeverage)}x, ${m.materialLiquidations ?? m.liquidations} material liquidations (${m.liquidations} total)`);
  // An open loss far bigger than anything the wallet ever realizes is the bag-holding tell, even below the hard floor.
  const o = g.openRisk;
  const hugeVsHistory = m.openPnlPct < (o.softOpenPnlPct ?? -1) && -m.openPnlPct > (o.maxOpenVsWorstTrade ?? Infinity) * Math.max(-m.worstTradePct, 0.005);
  add('openRisk', m.openPnlPct >= o.minOpenPnlPct && !hugeVsHistory,
    `open PnL ${pct(m.openPnlPct)} of equity; worst closed trade ${pct(m.worstTradePct)}${hugeVsHistory ? ` (open loss is ${f2(m.openPnlPct / Math.min(m.worstTradePct, -0.005))}x the worst loss it ever closed)` : ''}`);

  const b = g.bagHolding || DEFAULT_CONFIG.gates.bagHolding;
  const x = m.mtm;
  if (!x) {
    add('bagHolding', true, 'no price history yet (re-run the scan)', 'Not judged: missing price history');
  } else {
    const fails = [];
    if (x.worstOpenLossPct < b.minWorstOpenLoss) fails.push('open loss');
    if (x.mtmMaxDrawdown > b.maxMtmDrawdown) fails.push('drawdown');
    if (x.worstMaePct < b.minWorstMae) fails.push('worst trade');
    if (x.rescuedBags > b.maxRescuedBags) fails.push('rescued bags');
    if (x.loserHoldRatio !== null && x.loserHoldRatio > b.maxLoserHoldRatio) fails.push('hold ratio');
    // Missing candles can only hide pain, never invent it: a failure on partial data still counts.
    const thin = x.priceCoverage < b.minPriceCoverage;
    add('bagHolding', fails.length === 0,
      `worst open loss ${pct(x.worstOpenLossPct)}, drawdown with open PnL ${pct(x.mtmMaxDrawdown)} (realized ${pct(m.maxDrawdown)}), worst trade went ${pct(x.worstMaePct)} underwater, ${x.rescuedBags} losers ridden back from ${pct(-b.deepLossPct)}+, losers held ${x.loserHoldRatio === null ? 'n/a' : f2(x.loserHoldRatio) + 'x'} as long as winners; prices cover ${pct(x.priceCoverage)} of holding time`,
      fails.length ? `Failed on: ${fails.join(', ')}` : thin ? 'Only partly judged: price history is incomplete' : null);
  }
  return out;
}

// Skill score 0-100: weighted blend of normalized components. Each component is 0..1.
export const SCORE_WEIGHTS = {
  luck: 0.22, riskAdjusted: 0.1, consistency: 0.14, drawdown: 0.08, payoff: 0.08,
  discipline: 0.12, assetQuality: 0.1, sample: 0.06, leverage: 0.05, professional: 0.05,
};

// How quickly losers get cut, from the mark-to-market replay: 1 = losers never went deep and are not held longer
// than winners; 0 = a trade went 30%+ of equity underwater or losers are held 5x+ longer. null without price data.
export function cutsLosers(m) {
  const x = m.mtm;
  if (!x) return null;
  const depth = clamp(1 + x.worstMaePct / 0.3, 0, 1);
  const hold = x.loserHoldRatio === null ? 0.5 : clamp(1 - (x.loserHoldRatio - 1) / 4, 0, 1);
  const rescued = clamp(1 - x.rescuedBags / 4, 0, 1);
  return 0.5 * depth + 0.25 * hold + 0.25 * rescued;
}

export function scoreComponents(m) {
  const t = m.tpsl;
  const stops = t.evaluated >= 10
    ? 0.5 * (t.slCoverage ?? 0) + 0.3 * (t.saneStopShare ?? 0) + 0.2 * clamp(1 + m.worstTradePct / 0.15, 0, 1)
    : 0.35 + 0.3 * clamp(1 + m.worstTradePct / 0.15, 0, 1); // unknown stop usage: neutral-ish
  // Discipline = stop usage blended with how fast losers are actually cut (open-loss depth, hold asymmetry).
  const cut = cutsLosers(m);
  const disc = cut === null ? stops : 0.5 * stops + 0.5 * cut;
  // Drawdown counts open losses too: the worse of the realized and the mark-to-market drawdown.
  const dd = Math.max(m.maxDrawdown, m.mtm && m.mtm.priceCoverage >= 0.5 ? m.mtm.mtmMaxDrawdown : 0);
  const cons = m.nMonths >= 3 ? m.positiveMonthShare : m.positiveWeekShare ?? 0;
  const pro = clamp(
    (m.pro?.subAccounts > 0 ? 0.3 : 0) + (m.pro?.apiAgents > 0 ? 0.3 : 0) + (m.pro?.isVault ? 0.4 : 0)
    + ((m.flows.counterparties || []).some((c) => (c.value || 0) >= 1e6) ? 0.3 : 0), 0, 1);
  return {
    luck: clamp(0.5 * m.dsr + 0.5 * m.tradeDsr, 0, 1),
    riskAdjusted: clamp(m.annSortino / 5, 0, 1),
    consistency: clamp(((cons ?? 0) - 0.4) / 0.5, 0, 1),
    drawdown: clamp(1 - dd / 0.5, 0, 1),
    payoff: clamp((m.profitFactor - 1) / 1.5, 0, 1),
    discipline: clamp(disc, 0, 1),
    assetQuality: clamp(m.assetQuality, 0, 1),
    sample: clamp(Math.log(1 + m.nTrades) / Math.log(500), 0, 1),
    leverage: clamp(1 - m.p90Leverage / 20, 0, 1),
    professional: pro,
  };
}

export function skillScore(m) {
  const c = scoreComponents(m);
  return 100 * Object.entries(SCORE_WEIGHTS).reduce((s, [k, w]) => s + w * c[k], 0);
}

// DSR depends on N (wallets screened) and k (shortlist size), which are settings, so recompute it here.
export function applyLuck(m, nTrials, topK) {
  const li = m.luckInputs;
  if (!li) return;
  const bD = expectedMaxSharpe(nTrials, li.daily.T, topK);
  const bT = expectedMaxSharpe(nTrials, li.trade.T, topK);
  m.dsr = psrFromMoments(li.daily, bD);
  m.tradeDsr = psrFromMoments(li.trade, bT);
  m.luckBenchmarkAnnSharpe = bD * Math.sqrt(365);
  m.tradeLuckBenchmark = bT;
}

export function rankWallets(analyses, cfg, nTrials = 10000) {
  // The luck benchmark depends on how many wallets we shortlist in total (core + extended).
  const k = cfg.finalists.count + (cfg.extended?.enabled ? cfg.extended.count : 0);
  for (const a of analyses) applyLuck(a.metrics, nTrials, k);
  const extCfg = cfg.extended?.enabled ? mergeConfig(cfg, { gates: cfg.extended.gates }) : cfg;
  const rows = analyses.map((a) => {
    const gates = evaluateGates(a.metrics, cfg);
    const failed = gates.filter((g) => g.enabled && !g.pass).map((g) => g.id);
    let failedExtended = failed;
    if (failed.length && cfg.extended?.enabled) failedExtended = evaluateGates(a.metrics, extCfg).filter((g) => g.enabled && !g.pass).map((g) => g.id);
    const tier = !failed.length ? 'core' : cfg.extended?.enabled && !failedExtended.length ? 'extended' : null;
    return { ...a, gates, failed, failedExtended, tier, score: skillScore(a.metrics), components: scoreComponents(a.metrics) };
  });
  rows.sort((a, b) => a.failed.length - b.failed.length || b.score - a.score);
  const core = rows.filter((r) => r.tier === 'core').slice(0, cfg.finalists.count);
  const extended = rows.filter((r) => r.tier === 'extended').sort((a, b) => b.score - a.score).slice(0, cfg.extended?.count ?? 0);
  const finalists = [...core, ...extended];
  // Funnel: wallets surviving each enabled gate, applied in order.
  const funnel = [];
  let alive = rows;
  for (const id of Object.keys(GATE_INFO)) {
    if (cfg.gates[id]?.enabled === false) continue;
    alive = alive.filter((r) => r.gates.find((g) => g.id === id).pass);
    funnel.push({ id, label: GATE_INFO[id].label, layer: GATE_INFO[id].layer, remaining: alive.length });
  }
  const extendedCount = rows.filter((r) => r.tier).length;
  if (cfg.extended?.enabled) funnel.push({ id: 'extended', label: 'Core + extended tier (looser luck/consistency)', layer: 'Finalists', remaining: extendedCount });
  return { rows, finalists, funnel };
}

// The Traders tab ranks with its own complete gate set (config.stocksGates), edited on its own settings page, so every
// number shown there is exactly the one used. Only the extended tier's looser overlay is shared, minus hold and size.
export function stocksConfig(cfg) {
  const sg = cfg.stocksGates || DEFAULT_CONFIG.stocksGates;
  const gates = mergeConfig(DEFAULT_CONFIG.stocksGates, sg);
  gates.stocks.enabled = true;
  const ext = mergeConfig(cfg.extended || DEFAULT_CONFIG.extended, { gates: { style: { maxMedianHoldHours: gates.style.maxMedianHoldHours }, volume: { minVolume: gates.volume.minVolume } } });
  return { ...cfg, gates, extended: ext };
}

export function mergeConfig(base, over) {
  if (!over || typeof over !== 'object') return structuredClone(base);
  const out = Array.isArray(base) ? [...base] : { ...base };
  for (const [k, v] of Object.entries(over)) {
    if (v && typeof v === 'object' && !Array.isArray(v) && base[k] && typeof base[k] === 'object') out[k] = mergeConfig(base[k], v);
    else if (k in base) out[k] = v;
  }
  return out;
}
