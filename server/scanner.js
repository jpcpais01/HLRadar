// Orchestrates the stock-trader search: discovery (leaderboard sweep + live trades) -> quick screen -> deep per-wallet
// analysis -> live tracking of followed wallets and finalists.
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { HLClient } from './hl.js';
import { computeMetrics, buildTrades, parsePositions } from './analyze.js';
import { setMeta, classify, isStockEtf } from './assets.js';
import { DEFAULT_CONFIG, mergeConfig, rankWallets, evaluateGates, stocksConfig } from './filters.js';
import { tradeEvents, followedConsensus } from './consensus.js';
import { PriceStore } from './prices.js';
import { makeS3, plan, scanFile } from './s3import.js';

const DAY = 86400e3;
const num = (x) => Number(x || 0);
const win = (row, k) => {
  const w = (row.windowPerformances || []).find((x) => x[0] === k);
  return w ? { pnl: num(w[1].pnl), roi: num(w[1].roi), vlm: num(w[1].vlm) } : { pnl: 0, roi: 0, vlm: 0 };
};
const STABLES = new Set(['USDC', 'USDT', 'USDT0', 'USDE', 'USDH', 'USDHL', 'FEUSD']);

export class Scanner {
  constructor({ dataDir = 'data' } = {}) {
    this.dataDir = dataDir;
    this.walletDir = path.join(dataDir, 'wallets');
    this.rawDir = path.join(dataDir, 'raw');
    fs.mkdirSync(this.walletDir, { recursive: true });
    fs.mkdirSync(this.rawDir, { recursive: true });
    this.funders = readJson(path.join(dataDir, 'funders.json')) || {};
    this.follows = readJson(path.join(dataDir, 'follows.json')) || {}; // {address: {addedAt}}
    this.config = mergeConfig(DEFAULT_CONFIG, readJson(path.join(dataDir, 'config.json')));
    // Old default re-analysed followed wallets every hour (slow, and positions/trades are live anyway): now daily.
    if (this.config.signals.reanalyzeAfterHours === 1) this.config.signals.reanalyzeAfterHours = 24;
    this.hl = new HLClient({ cacheDir: path.join(dataDir, 'cache'), weightPerMinute: this.config.scan.weightPerMinute });
    this.prices = new PriceStore({ hl: this.hl, dir: path.join(dataDir, 'prices') });
    this.stocksUniverse = readJson(path.join(dataDir, 'stocks.json')) || { screened: {} };
    this.analyses = new Map();
    for (const f of fs.readdirSync(this.walletDir)) {
      const a = readJson(path.join(this.walletDir, f));
      if (a?.metrics) this.analyses.set(a.metrics.address, a);
    }
    this.entities = {};
    this.computeEntities();
    this.live = { updatedAt: 0, positions: {}, fills: {}, openTimes: {}, equity: {}, fetchedAt: {}, market: {} };
    this.progress = { phase: 'idle', done: 0, total: 0, current: null, errors: [], startedAt: null };
    this.running = false;
    this.stopRequested = false;
  }

  saveConfig(over) {
    this.config = mergeConfig(DEFAULT_CONFIG, mergeConfig(this.config, over));
    fs.writeFileSync(path.join(this.dataDir, 'config.json'), JSON.stringify(this.config, null, 2));
    return this.config;
  }
  resetConfig() {
    this.config = structuredClone(DEFAULT_CONFIG);
    fs.writeFileSync(path.join(this.dataDir, 'config.json'), JSON.stringify(this.config, null, 2));
    return this.config;
  }

  // Stop button: every loop checks stopRequested; an archive download in flight is cut off at once.
  stop() {
    this.stopRequested = true;
    this.abort?.abort();
    if (this.running) this.progress.phase = 'Stopping…';
    return { stopping: true };
  }

  // Deletes everything the searches built up (pool, analyses, raw downloads, API and price caches, funders) and
  // keeps the followed wallets with their own analyses, plus settings and the AWS key.
  resetData() {
    if (this.running) return { ok: false, reason: 'a search or update is running: stop it first' };
    const keep = new Set(Object.keys(this.follows));
    const bytesIn = (dir) => { let n = 0; for (const f of fs.readdirSync(dir, { withFileTypes: true })) { const p = path.join(dir, f.name); n += f.isDirectory() ? bytesIn(p) : fs.statSync(p).size; } return n; };
    let files = 0, bytes = 0;
    const rm = (p) => { try { const st = fs.statSync(p); bytes += st.isDirectory() ? bytesIn(p) : st.size; files++; fs.rmSync(p, { recursive: true, force: true }); } catch { /* already gone */ } };
    for (const dir of [this.walletDir, this.rawDir]) {
      for (const f of fs.readdirSync(dir)) if (!keep.has(f.split('.')[0].toLowerCase())) rm(path.join(dir, f));
    }
    for (const name of ['cache', 'prices', 'stocks.json', 'funders.json', 'universe.json']) rm(path.join(this.dataDir, name));
    for (const a of [...this.analyses.keys()]) if (!keep.has(a)) this.analyses.delete(a);
    this.stocksUniverse = { screened: {} };
    this.funders = {};
    this.hl.cacheDir && fs.mkdirSync(this.hl.cacheDir, { recursive: true });
    this.prices = new PriceStore({ hl: this.hl, dir: path.join(this.dataDir, 'prices') });
    this.computeEntities();
    this.progress = { phase: 'idle', done: 0, total: 0, current: null, errors: [], startedAt: null };
    return { ok: true, files, bytes, kept: this.analyses.size };
  }

  // Luck benchmark: how many wallets the search compared, i.e. every stock trader in the pool (min 1,000).
  nTrials() {
    return this.config.nTrialsOverride || Math.max(1000, this.stocksUniverse?.pool?.length || 0);
  }

  // ---------- Stage 1: quick screen (portfolio + positions, ~22 weight per wallet) ----------
  // Drops wallets that would fail cheap gates before spending ~600 weight on their fills and orders.
  async quickScreen(c) {
    const g = stocksConfig(this.config).gates;
    const [portfolio, state] = await Promise.all([this.hl.portfolio(c.address), this.hl.clearinghouseState(c.address)]);
    const all = (portfolio || []).find((p) => p[0] === 'perpAllTime' || p[0] === 'allTime')?.[1];
    const firstTs = all?.accountValueHistory?.[0]?.[0] ?? Date.now();
    const historyDays = (Date.now() - firstTs) / DAY;
    const av = num(state?.marginSummary?.accountValue);
    const lev = av > 0 ? num(state?.marginSummary?.totalNtlPos) / av : 0;
    const reasons = [];
    if (g.longevity.enabled && historyDays < g.longevity.minDays) reasons.push(`history ${historyDays.toFixed(0)}d`);
    // Cheap luck checks on HL's own (deposit-neutral) PnL history, deliberately looser than the final gates.
    // pnlHistory and accountValueHistory share timestamps; a drawdown is measured against equity at the PnL peak.
    const pnl = (all?.pnlHistory || []).map((p) => num(p[1]));
    const avs = (all?.accountValueHistory || []).map((p) => num(p[1]));
    if (pnl.length > 10 && avs.length === pnl.length) {
      const total = pnl[pnl.length - 1] - pnl[0];
      let peakI = 0, worst = 0, maxJump = 0;
      for (let i = 0; i < pnl.length; i++) {
        if (pnl[i] > pnl[peakI]) peakI = i;
        // Equity at the peak, or what the account would hold now without the loss if money was deposited since
        // (a small account that peaked early and later traded a big deposit isn't a 1000% loser).
        const eq = Math.max(avs[peakI], avs[i] + (pnl[peakI] - pnl[i]), 1);
        worst = Math.max(worst, (pnl[peakI] - pnl[i]) / eq);
        if (i) maxJump = Math.max(maxJump, pnl[i] - pnl[i - 1]);
      }
      if (g.concentration.enabled && total > 0 && maxJump / total > 0.7) reasons.push(`${Math.round((100 * maxJump) / total)}% of lifetime PnL in one step`);
      if (g.drawdown.enabled && worst > 0.6) reasons.push(`lost ${Math.round(100 * Math.min(worst, 9.99))}% of equity from a PnL peak`);
    }
    if (g.leverage.enabled && lev > g.leverage.maxCurrentLeverage) reasons.push(`leverage ${lev.toFixed(1)}x now`);
    // Size / profit / turnover prefilter. portfolio covers every dex (an xyz-only wallet shows 0 on the main
    // clearinghouse but its real equity here).
    {
      const s = this.config.stocksScan;
      const eq = avs.length ? avs[avs.length - 1] : av;
      const allPnl = pnl.length ? pnl[pnl.length - 1] : 0;
      const month = (portfolio || []).find((p) => p[0] === 'perpMonth' || p[0] === 'month')?.[1];
      const turnover = num(month?.vlm) / Math.max(1, eq);
      if (eq < s.minAccountValue) reasons.push(`equity $${Math.round(eq).toLocaleString()}`);
      if (allPnl < s.minAllTimePnl) reasons.push(`all-time PnL $${Math.round(allPnl).toLocaleString()}`);
      if (turnover > s.maxMonthlyTurnover) reasons.push(`monthly turnover ${Math.round(turnover)}x equity (market maker / HFT)`);
    }
    return { pass: reasons.length === 0, reasons, portfolio };
  }

  // ---------- Stage 2: deep analysis of one wallet ----------
  // pages = 0 fetches only the latest 2000 fills (cheap first pass); `prev` reuses everything but fills.
  async fetchRaw(addr, portfolio, { pages = this.config.scan.maxFillPages, prev = null } = {}) {
    const cfg = this.config.scan;
    const start = Date.now() - cfg.lookbackDays * DAY;
    const fills = await this.hl.fillsSince(addr, start, { maxPages: pages, latest: prev?.fills });
    const [pf, orders, ledger, subs, agents] = prev ? [prev.portfolio, prev.orders, prev.ledger, prev.subs, prev.agents] : await Promise.all([
      portfolio || this.hl.portfolio(addr), this.hl.historicalOrders(addr), this.hl.ledger(addr, Date.now() - 365 * DAY),
      this.hl.subAccounts(addr).catch(() => null), this.hl.extraAgents(addr).catch(() => null),
    ]);
    const dexes = this.dexesFor(fills);
    const states = await Promise.all(dexes.map((d) => this.hl.clearinghouseState(addr, d).catch(() => null)));
    const raw = { addr, fetchedAt: Date.now(), fills, portfolio: pf, orders, ledger, subs, agents, dexes, states };
    // Raw data is kept (gzipped) so analysis changes can be re-run offline (Scanner.reanalyzeAll).
    fs.writeFileSync(path.join(this.rawDir, `${addr}.json.gz`), zlib.gzipSync(JSON.stringify(raw)));
    return raw;
  }

  // Two passes: a cheap one on the latest 2000 fills; only wallets that pass the style/asset/leverage gates on that
  // sample get the full fill history (which is most of the API cost).
  async analyzeWallet(address, meta = {}, { portfolio, offline = false, twoPass = true } = {}) {
    const addr = address.toLowerCase();
    let raw;
    if (offline) raw = JSON.parse(zlib.gunzipSync(fs.readFileSync(path.join(this.rawDir, `${addr}.json.gz`))));
    else if (!twoPass) raw = await this.fetchRaw(addr, portfolio);
    else {
      raw = await this.fetchRaw(addr, portfolio, { pages: 0 });
      const first = this.computeFor(addr, raw, meta, false);
      const cheap = ['active', 'style', 'assetClass', 'leverage', 'openRisk', 'stocks'];
      const ok = evaluateGates(first.metrics, stocksConfig(this.config)).filter((g) => cheap.includes(g.id) && g.enabled).every((g) => g.pass);
      if (ok && raw.fills.length >= 2000) raw = await this.fetchRaw(addr, portfolio, { prev: raw });
    }
    return this.finishAnalysis(addr, raw, meta, offline);
  }

  computeFor(addr, raw, meta, offline, prices = null) {
    const { fills, orders, ledger, states } = raw;
    return computeMetrics({
      address: addr, fills, portfolio: raw.portfolio, orders, ledger, states, nTrials: this.nTrials(), topK: this.config.finalists.count,
      now: offline ? raw.fetchedAt : Date.now(), cfg: stocksConfig(this.config).gates.riskManagement, prices, mtmCfg: stocksConfig(this.config).gates.bagHolding,
    });
  }

  async finishAnalysis(addr, raw, meta, offline) {
    const { subs, agents, dexes } = raw;
    // Hourly candles for every coin held 1h+, to mark positions to market (bag-holding detection). Shared cache;
    // offline re-analysis still fetches missing candles unless HL_OFFLINE_PRICES=1.
    let prices = null;
    try { prices = await this.prices.forFills(raw.fills, { now: offline ? raw.fetchedAt : Date.now(), offline: process.env.HL_OFFLINE_PRICES === '1' }); }
    catch (e) { this.progress.errors.push(`prices ${addr}: ${e.message}`); }
    const res = this.computeFor(addr, raw, meta, offline, prices);
    res.metrics.pro = {
      subAccounts: Array.isArray(subs) ? subs.length : 0,
      apiAgents: Array.isArray(agents) ? agents.filter((a) => !/mobile|qr|app/i.test(a.name || '')).length : 0,
      isVault: meta.source === 'vault',
    };
    // Funding counterparties: how big are the wallets that send money in (or receive it)?
    const prev = this.analyses.get(addr)?.metrics.flows.counterparties || [];
    for (const cp of res.metrics.flows.counterparties.slice(0, this.config.scan.counterpartyLookups)) {
      const old = prev.find((p) => p.address === cp.address);
      if (offline) { cp.value = old?.value; continue; }
      try {
        const [perp, spot] = await Promise.all([this.hl.clearinghouseState(cp.address), this.hl.spotClearinghouseState(cp.address)]);
        const stable = (spot?.balances || []).filter((b) => STABLES.has(b.coin)).reduce((s, b) => s + num(b.total), 0);
        cp.value = num(perp?.marginSummary?.accountValue) + stable;
      } catch { cp.value = null; }
    }
    const out = { ...res, meta, dexes, scannedAt: raw.fetchedAt };
    this.analyses.set(addr, out);
    fs.writeFileSync(path.join(this.walletDir, `${addr}.json`), JSON.stringify(out));
    return out;
  }

  async reanalyzeAll() {
    for (const f of fs.readdirSync(this.rawDir)) {
      const addr = f.replace('.json.gz', '');
      const meta = this.analyses.get(addr)?.meta || {};
      try { await this.analyzeWallet(addr, meta, { offline: true }); } catch (e) { console.error(addr, e.message); }
    }
    this.computeEntities();
  }

  dexesFor(fills) {
    const set = new Set(['']);
    for (const f of fills) if (f.coin.includes(':')) set.add(f.coin.split(':')[0]);
    return [...set];
  }

  async loadMeta() {
    const [meta] = await this.hl.metaAndAssetCtxs('', 600e3);
    setMeta(meta.universe);
  }

  // For every wallet that funds 2+ scanned wallets, look at its own transfers: a wallet that pays out to many
  // different addresses is an exchange / bridge / payment hub and must not link traders together.
  async checkFunders() {
    const counts = new Map();
    for (const a of this.analyses.values()) {
      for (const cp of a.metrics.flows.counterparties || []) if (cp.inUsd > 0) counts.set(cp.address, (counts.get(cp.address) || 0) + 1);
    }
    for (const [addr, n] of counts) {
      if (n < 2 || this.funders[addr]) continue;
      try {
        const led = await this.hl.ledger(addr, Date.now() - 30 * DAY);
        const dests = new Set((led || []).filter((u) => (u.delta?.user || '').toLowerCase() === addr).map((u) => (u.delta.destination || '').toLowerCase()));
        this.funders[addr] = { recipients30d: dests.size, hub: dests.size > 15, checkedAt: Date.now() };
      } catch { /* try again next time */ }
    }
    fs.writeFileSync(path.join(this.dataDir, 'funders.json'), JSON.stringify(this.funders));
  }

  // Wallets that fund each other, or share a funder that is not a hub, are treated as one entity.
  computeEntities() {
    const addrs = [...this.analyses.keys()];
    const parent = Object.fromEntries(addrs.map((a) => [a, a]));
    const find = (a) => (parent[a] === a ? a : (parent[a] = find(parent[a])));
    const union = (a, b) => { const ra = find(a), rb = find(b); if (ra !== rb) parent[ra] = rb; };
    const funders = new Map();
    for (const a of addrs) {
      for (const cp of this.analyses.get(a).metrics.flows.counterparties || []) {
        if (parent[cp.address] !== undefined) union(a, cp.address);
        if (cp.inUsd > 0) {
          if (!funders.has(cp.address)) funders.set(cp.address, new Set());
          funders.get(cp.address).add(a);
        }
      }
    }
    for (const [funder, set] of funders) {
      if (set.size < 2 || this.funders[funder]?.hub !== false || set.size > 6) continue; // unknown or hub: don't link
      const [first, ...rest] = [...set];
      rest.forEach((r) => union(first, r));
    }
    const groups = {};
    for (const a of addrs) (groups[find(a)] ||= []).push(a);
    this.entities = {};
    for (const [root, members] of Object.entries(groups)) for (const m of members) this.entities[m] = members.length > 1 ? root : m;
  }


  // ---------- Stage 3: live tracking of finalists and followed wallets ----------
  // Positions + recent fills for one wallet: ~2 weight per dex for positions, 20+ for fills.
  async fetchLive(addr, since) {
    const a = this.analyses.get(addr);
    const states = await Promise.all((a?.dexes || ['']).map((d) => this.hl.clearinghouseState(addr, d).catch(() => null)));
    const live = parsePositions(states);
    const recent = await this.hl.info({ type: 'userFillsByTime', user: addr, startTime: since, aggregateByTime: true });
    const fills = Array.isArray(recent) ? recent : [];
    // When was each open position opened? Prefer a fresh opening fill, else the analysed open trade.
    const openTimes = {};
    for (const t of (a?.trades || []).filter((x) => x.isOpen)) openTimes[t.coin] = t.openTime;
    for (const t of buildTrades(fills, addr).filter((x) => x.isOpen && !x.truncated)) openTimes[t.coin] = t.openTime;
    this.live.positions[addr] = live.positions;
    this.live.fills[addr] = fills;
    this.live.openTimes[addr] = openTimes;
    this.live.equity[addr] = live.accountValue;
    this.live.fetchedAt[addr] = Date.now();
  }

  trackedAddresses() {
    const stocks = this.stocksRanking().finalists;
    return [...new Set([...stocks.map((f) => f.metrics.address), ...Object.keys(this.follows)])];
  }

  // addrs = null refreshes everything tracked (finalists + followed) and drops wallets no longer tracked.
  // onEach is called after each wallet (progress counting). 4 wallets at a time; the rate limiter still applies.
  async refreshLive(addrs = null, { onEach = null } = {}) {
    const all = addrs === null;
    const list = all ? this.trackedAddresses() : addrs;
    const since = Date.now() - this.config.signals.freshHours * 3600e3;
    const queue = [...list];
    await Promise.all(Array.from({ length: Math.min(4, queue.length) }, async () => {
      while (queue.length) {
        const addr = queue.shift();
        try { await this.fetchLive(addr, since); } catch (e) { this.progress.errors.push(`live ${addr}: ${e.message}`); }
        onEach?.(addr);
      }
    }));
    if (all) {
      const keep = new Set(list);
      for (const k of ['positions', 'fills', 'openTimes', 'equity', 'fetchedAt']) for (const a of Object.keys(this.live[k])) if (!keep.has(a)) delete this.live[k][a];
    }
    const dexes = new Set(['', ...list.flatMap((a) => this.analyses.get(a)?.dexes || [''])]);
    for (const dex of dexes) {
      try {
        const [meta, ctxs] = await this.hl.metaAndAssetCtxs(dex);
        meta.universe.forEach((a, i) => {
          const c = ctxs[i];
          this.live.market[a.name] = { mark: num(c.markPx), prev: num(c.prevDayPx), funding: num(c.funding), oi: num(c.openInterest), vlm: num(c.dayNtlVlm) };
        });
      } catch { /* market context is optional */ }
    }
    this.live.updatedAt = Date.now();
    return this.live;
  }

  // ---------- Followed wallets ----------
  setFollow(addresses, on) {
    for (const a of addresses) {
      const addr = String(a).toLowerCase();
      if (!/^0x[0-9a-f]{40}$/.test(addr)) throw new Error(`not a wallet address: ${a}`);
      if (on) this.follows[addr] ||= { addedAt: Date.now() };
      else delete this.follows[addr];
    }
    fs.writeFileSync(path.join(this.dataDir, 'follows.json'), JSON.stringify(this.follows, null, 2));
    return this.followedList();
  }

  followedList() {
    const { rows } = this.stocksRanking();
    const byAddr = new Map(rows.map((r, i) => [r.metrics.address, { r, rank: i + 1 }]));
    return Object.entries(this.follows).map(([address, f]) => {
      const hit = byAddr.get(address);
      const r = hit?.r;
      return {
        address, addedAt: f.addedAt, analysed: !!r, rank: hit?.rank ?? null, entity: r?.entity || address, name: r?.meta?.displayName,
        score: r?.score ?? null, tier: r?.tier ?? null, failed: r?.failed || [], scannedAt: r?.scannedAt ?? null,
        accountValue: this.live.equity[address] || r?.metrics.accountValue || 0, medianHoldHours: r?.metrics.medianHoldHours ?? null,
        winRate: r?.metrics.winRate ?? null, totalPnl: r?.metrics.totalPnl ?? null, stockShare: r?.metrics.stocks?.share ?? null,
        nPositions: this.live.positions[address]?.length ?? null, liveAt: this.live.fetchedAt[address] || null,
      };
    }).sort((a, b) => (b.score ?? -1) - (a.score ?? -1));
  }

  // Re-analyse (full fill history, gates, score) only the followed wallets, then refresh their positions.
  // Shares the scanner's rate limiter, so it stays under the HL weight budget (~800 weight per wallet re-analysis).
  // Positions and recent trades of every followed wallet (seconds), then a full re-analysis only of wallets whose
  // analysis is older than signals.reanalyzeAfterHours (24h): their live trades already stream in.
  async refreshFollowed({ reanalyze = true, maxAgeHours = this.config.signals.reanalyzeAfterHours ?? 24 } = {}) {
    if (this.running) return { started: false, reason: 'a scan or refresh is already running' };
    const addrs = Object.keys(this.follows);
    this.running = true;
    this.stopRequested = false;
    this.progress = { phase: 'Updating positions', job: 'followed', done: 0, total: addrs.length, current: null, errors: [], startedAt: Date.now() };
    (async () => {
      try {
        await this.loadMeta();
        await this.refreshLive(addrs, { onEach: () => { this.progress.done++; } }); // positions first, so Copy updates within seconds
        const stale = addrs.filter((a) => {
          const an = this.analyses.get(a);
          return reanalyze && (!an || Date.now() - an.scannedAt > maxAgeHours * 3600e3);
        });
        if (stale.length) this.progress = { ...this.progress, phase: 'Re-analysing (once a day)', done: 0, total: stale.length, skipped: addrs.length - stale.length };
        for (const a of stale) {
          if (this.stopRequested) break;
          this.progress.current = a;
          try { await this.analyzeWallet(a, this.analyses.get(a)?.meta || { source: 'followed' }); }
          catch (e) { this.progress.errors.push(`${a}: ${e.message}`); }
          this.progress.done++;
        }
        if (stale.length) {
          await this.checkFunders(); this.computeEntities();
          this.progress = { ...this.progress, phase: 'Updating positions', done: 0, total: stale.length };
          await this.refreshLive(stale, { onEach: () => { this.progress.done++; } });
        }
        this.progress.phase = this.stopRequested ? 'stopped' : 'done';
      } catch (e) {
        this.progress.phase = 'error';
        this.progress.errors.push(e.message);
      } finally {
        this.progress.current = null;
        this.running = false;
      }
    })();
    return { started: true, wallets: addrs.length };
  }

  // ---------- Stocks & ETFs ----------
  // Stock/ETF markets on every builder dex (HIP-3) with real volume, busiest first.
  async stockMarkets() {
    const minVlm = this.config.stocksScan.minMarketVolume;
    const dexes = (await this.hl.perpDexs().catch(() => [])).filter(Boolean).map((d) => d.name);
    const out = [];
    for (const dex of ['', ...dexes]) {
      try {
        const [meta, ctxs] = await this.hl.metaAndAssetCtxs(dex);
        meta.universe.forEach((a, i) => {
          const vlm = num(ctxs[i]?.dayNtlVlm);
          if (!a.isDelisted && isStockEtf(classify(a.name)) && vlm >= minVlm) out.push({ coin: a.name, dex, cls: classify(a.name), vlm });
        });
      } catch { /* a dex without meta is skipped */ }
    }
    return out.sort((a, b) => b.vlm - a.vlm);
  }

  // There is no "top traders per market" endpoint and most stock traders are missing from the main leaderboard, so
  // sample who is trading: recentTrades returns the last 10 trades of a market, with both counterparties.
  // Busy markets are polled more often (interval halves when all 10 trades are new, doubles when few are).
  async sampleStockTraders(markets, minutes) {
    const users = new Map();
    const state = markets.map((m) => ({ ...m, every: 15e3, next: 0, seen: new Set(), trades: 0 }));
    const end = Date.now() + minutes * 60e3;
    let sampled = 0;
    while (Date.now() < end && !this.stopRequested && state.length) {
      const m = state.reduce((a, b) => (b.next < a.next ? b : a));
      if (m.next > Date.now()) await new Promise((r) => setTimeout(r, Math.min(m.next - Date.now(), 1000)));
      if (m.next > Date.now()) continue;
      let trades = [];
      try { trades = await this.hl.info({ type: 'recentTrades', coin: m.coin }); } catch { trades = []; }
      const fresh = (Array.isArray(trades) ? trades : []).filter((t) => !m.seen.has(t.tid));
      for (const t of fresh) {
        m.seen.add(t.tid);
        const ntl = num(t.px) * num(t.sz);
        for (const u of t.users || []) {
          const a = u.toLowerCase();
          const x = users.get(a) || { address: a, n: 0, ntl: 0, coins: {}, lastSeen: 0 };
          x.n++; x.ntl += ntl; x.coins[m.coin] = (x.coins[m.coin] || 0) + ntl; x.lastSeen = Math.max(x.lastSeen, t.time);
          users.set(a, x);
        }
      }
      m.trades += fresh.length;
      sampled += fresh.length;
      m.every = fresh.length >= 9 ? Math.max(3e3, m.every / 2) : fresh.length <= 3 ? Math.min(600e3, m.every * 2) : m.every;
      m.next = Date.now() + m.every;
      this.progress.done = Math.min(this.progress.total, Math.round((minutes * 60e3 - (end - Date.now())) / 1000));
      this.progress.sampled = sampled;
      this.progress.traders = users.size;
    }
    return { users: [...users.values()], sampled, perMarket: Object.fromEntries(state.map((m) => [m.coin, m.trades])) };
  }

  // Leaderboard wallets that hold money on a stock dex right now (clearinghouseState per dex, 2 weight each).
  // Stock traders that are on the leaderboard but outside the main scan's top picks land in the pool this way.
  async leaderboardStockTraders(markets) {
    const s = this.config.stocksScan;
    const byDex = {};
    for (const m of markets) if (m.dex) byDex[m.dex] = (byDex[m.dex] || 0) + m.vlm;
    const total = Object.values(byDex).reduce((x, y) => x + y, 0) || 1;
    const dexes = Object.keys(byDex).filter((d) => byDex[d] / total >= 0.02);
    const lb = await this.hl.leaderboard();
    const rows = (lb.leaderboardRows || []).filter((r) => {
      const at = win(r, 'allTime'), mo = win(r, 'month');
      return num(r.accountValue) >= s.minAccountValue && at.pnl >= s.minAllTimePnl && mo.vlm > 0;
    });
    const checked = this.stocksUniverse.lbChecked || {};
    const todo = rows.filter((r) => !(Date.now() - (checked[r.ethAddress.toLowerCase()] || 0) < 7 * 86400e3));
    this.progress = { ...this.progress, phase: `Checking ${todo.length} leaderboard wallets for stock positions`, total: todo.length, done: 0 };
    const found = [];
    // A few requests in flight: these calls are light (2 weight), so round-trip latency, not the rate limit, is the bottleneck.
    let next = 0;
    const worker = async () => { while (next < todo.length && !this.stopRequested) await check(todo[next++]); };
    const check = async (r) => {
      const addr = r.ethAddress.toLowerCase();
      let eq = 0, pos = 0;
      for (const d of dexes) {
        try {
          const st = await this.hl.clearinghouseState(addr, d);
          eq += num(st?.marginSummary?.accountValue);
          pos += (st?.assetPositions || []).length;
        } catch { /* skip this dex */ }
      }
      checked[addr] = Date.now();
      if (eq > 0 || pos > 0) found.push({ address: addr, n: 0, ntl: 0, coins: {}, lastSeen: 0, lb: true, stockEquity: eq, displayName: r.displayName });
      this.progress.done++;
      this.progress.traders = found.length;
    };
    this.stocksUniverse.lbChecked = checked;
    await Promise.all(Array.from({ length: 6 }, worker));
    return found;
  }

  addToPool(users) {
    const pool = new Map((this.stocksUniverse.pool || []).map((u) => [u.address, u]));
    for (const u of users) {
      const old = pool.get(u.address);
      pool.set(u.address, old ? { ...old, ...u, n: old.n + u.n, ntl: old.ntl + u.ntl, coins: { ...old.coins, ...u.coins }, lastSeen: Math.max(old.lastSeen, u.lastSeen), lb: old.lb || u.lb, s3: old.s3 || u.s3 } : u);
    }
    this.stocksUniverse.pool = [...pool.values()].sort((a, b) => (b.lb ? 1 : 0) - (a.lb ? 1 : 0) || b.ntl - a.ntl).slice(0, 150000);
  }

  // only: limit to some pool entries (e.g. the leaderboard sweep's). Returns how many wallets were screened.
  async screenStockPool(maxAgeHours, { only = null, tally = null } = {}) {
    let n = 0;
    const s = this.config.stocksScan;
    const screened = (this.stocksUniverse.screened ||= {});
    const fresh = (t) => t && Date.now() - t < maxAgeHours * 3600e3;
    const todo = this.stocksUniverse.pool.filter((u) => (!only || only(u)) && !fresh(screened[u.address]?.at) && !fresh(this.analyses.get(u.address)?.scannedAt)).slice(0, s.maxCandidates);
    const ck = this.progress.check; // run-wide counts (archive check), else per-batch
    if (!ck) this.progress = { ...this.progress, phase: 'Screening stock traders', total: todo.length, done: 0, screenedOut: 0 };
    const note = () => {
      if (!ck) return;
      this.progress.done = ck.done;
      this.progress.phase = `Checking archive wallets: ${ck.done.toLocaleString()} of ${ck.total.toLocaleString()} · ${ck.out.toLocaleString()} out at the quick check · ${ck.deep.toLocaleString()} deep-checked · ${ck.passed} new passing`;
    };
    note();
    for (const u of todo) {
      if (this.stopRequested) break;
      this.progress.current = u.address;
      try {
        const q = await this.quickScreen(u);
        if (!q.pass) { screened[u.address] = { at: Date.now(), reasons: q.reasons }; this.progress.screenedOut = (this.progress.screenedOut || 0) + 1; if (ck) ck.out++; }
        else {
          const prev = this.analyses.get(u.address)?.meta;
          const meta = { ...(prev || {}), displayName: prev?.displayName || u.displayName, source: prev?.source || (u.lb ? 'leaderboard' : 'stocks') };
          const a = await this.analyzeWallet(u.address, meta, { portfolio: q.portfolio });
          screened[u.address] = { at: Date.now(), analysed: true, share: a.metrics.stocks?.share };
          if (ck) ck.deep++;
        }
      } catch (e) {
        // Remember failures too, so one bad wallet can't come back in every batch forever.
        screened[u.address] = { at: Date.now(), error: e.message };
        this.progress.errors.push(`${u.address}: ${e.message}`);
        if (this.progress.errors.length > 200) this.progress.errors.splice(0, 100);
      }
      if (ck) { ck.done++; note(); } else this.progress.done++;
      if (++n % 20 === 0) { this.saveStocksUniverse(); await this.checkFunders(); this.computeEntities(); tally?.(); note(); }
    }
    this.progress.current = null;
    this.saveStocksUniverse();
    await this.checkFunders();
    this.computeEntities();
    return todo.length;
  }

  // One run: (leaderboard sweep, at most weekly per wallet) -> sample live stock trades -> screen + deep-scan new wallets.
  // watch = true repeats sample + screen until stopped, so traders who only trade now and then get caught too.
  // mode 'leaderboard': only the leaderboard sweep, then every wallet it found is screened (no live watching).
  // hours: with watch, stop after this many hours (the "Watch 24 hours" button).
  async runStocksScan({ sampleMinutes = this.config.stocksScan.sampleMinutes, maxAgeHours = this.config.stocksScan.maxAgeHours, watch = false, leaderboard = true, mode = null, hours = null } = {}) {
    if (this.running) return { started: false, reason: 'a scan or refresh is already running' };
    this.running = true;
    this.stopRequested = false;
    const until = hours ? Date.now() + hours * 3600e3 : null;
    this.progress = { phase: 'Finding stock & ETF markets', job: 'stocks', mode: mode || (watch ? 'watch' : 'once'), watch, until, cycle: 0, done: 0, total: 0, current: null, errors: [], startedAt: Date.now() };
    (async () => {
      try {
        await this.loadMeta();
        this.stocksUniverse ||= {};
        let markets = await this.stockMarkets();
        this.stocksUniverse.markets = markets;
        if (leaderboard) {
          try { this.addToPool(await this.leaderboardStockTraders(markets)); this.saveStocksUniverse(); }
          catch (e) { this.progress.errors.push(`leaderboard: ${e.message}`); }
        }
        if (mode === 'leaderboard') {
          // Screen everything the sweep found, 400 at a time, until none is left.
          while (!this.stopRequested && await this.screenStockPool(maxAgeHours, { only: (u) => u.lb }) > 0) { /* next batch */ }
          this.progress.phase = this.stopRequested ? 'stopped' : 'done';
          return;
        }
        do {
          if (this.stopRequested || (until && Date.now() > until)) break;
          this.progress.cycle++;
          if (this.progress.cycle > 1) { markets = await this.stockMarkets().catch(() => markets); this.stocksUniverse.markets = markets; }
          this.progress = { ...this.progress, phase: `${watch ? `Watching (round ${this.progress.cycle}${until ? `, ${Math.max(0, (until - Date.now()) / 3600e3).toFixed(1)}h left` : ''}): s` : 'S'}ampling trades on ${markets.length} stock & ETF markets`, total: Math.round(sampleMinutes * 60), done: 0 };
          const sample = await this.sampleStockTraders(markets, sampleMinutes);
          this.addToPool(sample.users);
          Object.assign(this.stocksUniverse, {
            fetchedAt: Date.now(), sampledTrades: (this.stocksUniverse.sampledTrades || 0) + sample.sampled,
            lastSample: { minutes: sampleMinutes, trades: sample.sampled, traders: sample.users.length },
          });
          this.saveStocksUniverse();
          await this.screenStockPool(maxAgeHours);
        } while (watch && !this.stopRequested && !(until && Date.now() > until));
        this.progress.phase = this.stopRequested ? 'stopped' : 'done';
      } catch (e) {
        this.progress.phase = 'error';
        this.progress.errors.push(e.message);
      } finally {
        this.progress.current = null;
        this.running = false;
      }
    })();
    return { started: true };
  }

  // ---------- Import from Hyperliquid's fill archive on S3 (the user's AWS key pays the transfer) ----------
  async s3Plan({ keyId, secret, days }) {
    return plan(makeS3({ keyId, secret }), days);
  }

  // Downloads the latest `days` of hourly fill files, collects every wallet that traded a stock market, adds them
  // to the search pool, then screens and analyses all of them (same checks as every other search).
  async runS3Import({ keyId, secret, days = 7, maxAgeHours = this.config.stocksScan.maxAgeHours }) {
    if (this.running) return { started: false, reason: 'a search or update is already running' };
    const s3 = makeS3({ keyId, secret });
    const p = await plan(s3, days); // fails fast on a bad key, before anything starts
    if (!p.files.length) return { started: false, reason: 'no fill files found in the archive' };
    this.running = true;
    this.stopRequested = false;
    this.abort = new AbortController();
    this.progress = { phase: `Downloading ${p.files.length} hourly files (${p.gb.toFixed(1)} GB)`, job: 'stocks', mode: 's3', stage: 'download', done: 0, total: p.files.length, current: null, errors: [], startedAt: Date.now(), bytes: 0, traders: 0 };
    (async () => {
      try {
        await this.loadMeta();
        this.stocksUniverse ||= {};
        this.stocksUniverse.markets ||= await this.stockMarkets().catch(() => []);
        const agg = new Map();
        let fills = 0;
        for (const f of p.files) {
          if (this.stopRequested) break;
          this.progress.current = f.key;
          try { fills += scanFile(await s3.get(f.key, { signal: this.abort.signal }), agg); } catch (e) { if (!this.stopRequested) this.progress.errors.push(`${f.key}: ${e.message}`); }
          this.progress.done++;
          this.progress.bytes += f.size;
          this.progress.traders = agg.size;
          if (!this.stopRequested) this.progress.phase = `Downloading hourly files: ${(this.progress.bytes / 1e9).toFixed(1)} of ${p.gb.toFixed(1)} GB, ${agg.size.toLocaleString()} stock traders so far`;
        }
        // Keep only the 3 biggest markets per wallet: the pool is saved to disk and can hold tens of thousands.
        const slim = (w) => ({ ...w, coins: Object.fromEntries(Object.entries(w.coins).sort((x, y) => y[1] - x[1]).slice(0, 3)), s3: true });
        this.addToPool([...agg.values()].map(slim));
        this.stocksUniverse.lastS3 = { at: Date.now(), days: p.days, files: this.progress.done, bytes: this.progress.bytes, fills, traders: agg.size };
        this.saveStocksUniverse();
        if (!this.stopRequested) await this.checkArchiveWallets(maxAgeHours);
        this.progress.phase = this.stopRequested ? 'stopped' : 'done';
      } catch (e) {
        this.progress.phase = 'error';
        this.progress.errors.push(e.message);
      } finally {
        this.progress.current = null;
        this.running = false;
      }
    })();
    return { started: true, files: p.files.length, gb: p.gb };
  }

  // Archive wallets not checked yet (biggest stock traders first). Survives restarts: it is read from the saved pool.
  archiveTodo(maxAgeHours = this.config.stocksScan.maxAgeHours) {
    const screened = this.stocksUniverse.screened || {};
    const fresh = (t) => t && Date.now() - t < maxAgeHours * 3600e3;
    return (this.stocksUniverse.pool || []).filter((u) => u.s3 && !fresh(screened[u.address]?.at) && !fresh(this.analyses.get(u.address)?.scannedAt));
  }

  // Quick check then deep check of every archive wallet, with one running count for the whole run (not per batch).
  async checkArchiveWallets(maxAgeHours = this.config.stocksScan.maxAgeHours) {
    const total = this.archiveTodo(maxAgeHours).length;
    const start = new Set(this.stocksRanking().finalists.map((r) => r.metrics.address));
    this.progress = { ...this.progress, stage: 'check', check: { total, done: 0, out: 0, deep: 0, passed: 0 }, done: 0, total };
    const tally = () => {
      const fin = this.stocksRanking().finalists;
      this.progress.check.passed = fin.filter((r) => !start.has(r.metrics.address)).length;
    };
    while (!this.stopRequested && await this.screenStockPool(maxAgeHours, { only: (u) => u.s3, tally })) { /* next batch */ }
    tally();
    // stopped: the user pressed Stop, so a restart must not start it again on its own (Continue still does).
    this.stocksUniverse.lastS3 = { ...(this.stocksUniverse.lastS3 || {}), checkedAt: Date.now(), passed: this.progress.check.passed, stopped: this.stopRequested };
    this.saveStocksUniverse();
  }

  // The Continue button, and the automatic resume on start: checks archive wallets left over from an earlier run.
  async resumeArchive() {
    if (this.running) return { started: false, reason: 'a search or update is already running' };
    const left = this.archiveTodo().length;
    if (!left) return { started: false, reason: 'every archive wallet is already checked' };
    this.running = true;
    this.stopRequested = false;
    this.progress = { phase: 'Checking archive wallets', job: 'stocks', mode: 's3', stage: 'check', done: 0, total: left, current: null, errors: [], startedAt: Date.now() };
    (async () => {
      try {
        await this.loadMeta();
        this.stocksUniverse.markets ||= await this.stockMarkets().catch(() => []);
        await this.checkArchiveWallets();
        this.progress.phase = this.stopRequested ? 'stopped' : 'done';
      } catch (e) {
        this.progress.phase = 'error';
        this.progress.errors.push(e.message);
      } finally {
        this.progress.current = null;
        this.running = false;
      }
    })();
    return { started: true, left };
  }

  saveStocksUniverse() {
    fs.writeFileSync(path.join(this.dataDir, 'stocks.json'), JSON.stringify(this.stocksUniverse));
  }

  stocksRanking() {
    const list = [...this.analyses.values()].map((a) => ({ ...a, entity: this.entities[a.metrics.address] || a.metrics.address }));
    return rankWallets(list, stocksConfig(this.config), this.stocksTrials());
  }

  // Luck benchmark for the Stocks tab: the wallets this search actually compared, i.e. every stock trader seen.
  stocksTrials() { return this.nTrials(); }

  signalsView() {
    const list = this.followedList();
    const wallets = list.map((w) => ({ address: w.address, entity: w.entity, score: w.score ?? 0, tier: w.tier, accountValue: w.accountValue }));
    const info = Object.fromEntries(wallets.map((w) => [w.address, w]));
    const fills = Object.fromEntries(wallets.map((w) => [w.address, this.live.fills[w.address] || []]));
    const events = tradeEvents(fills, info, this.config.signals);
    const view = followedConsensus(wallets, this.live.positions, this.live.openTimes, events, this.live.market, this.config.signals);
    const marks = {};
    for (const e of events) if (this.live.market[e.coin]) marks[e.coin] = this.live.market[e.coin].mark;
    const positions = Object.fromEntries(wallets.map((w) => [w.address, (this.live.positions[w.address] || []).map((p) => ({ ...p, cls: classify(p.coin), opened: this.live.openTimes[w.address]?.[p.coin] ?? null }))]));
    return { ...view, followed: list, events, marks, positions, updatedAt: this.live.updatedAt };
  }

}

function readJson(p) {
  try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return null; }
}
