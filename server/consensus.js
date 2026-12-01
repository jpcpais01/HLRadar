// Aggregates finalists' live positions and recent fills into consensus views and signals.
import { classify } from './assets.js';
import { median } from './stats.js';

const num = (x) => Number(x || 0);

// finalists: [{address, score, entity, accountValue}]; positions: {address: [{coin, side, notional, entryPx, markPx, uPnl, leverage}]}
// openTimes: {address: {coin: ms}} when the current position was opened (from fills), optional.
export function consensus(finalists, positions, openTimes = {}, cfg = {}) {
  const freshMs = (cfg.freshHours ?? 48) * 3600e3;
  const now = Date.now();
  // Collapse wallets of the same entity (e.g. funded by the same wallet) so one trader with 3 accounts counts once.
  const entities = new Map();
  for (const f of finalists) {
    const key = f.entity || f.address;
    if (!entities.has(key)) entities.set(key, { key, wallets: [], weight: 0, equity: 0 });
    const e = entities.get(key);
    e.wallets.push(f);
    e.weight = Math.max(e.weight, f.score / 100);
    e.equity += Math.max(0, f.accountValue || 0);
  }
  const totalWeight = [...entities.values()].reduce((s, e) => s + e.weight, 0) || 1;

  const byCoin = new Map();
  for (const e of entities.values()) {
    const perCoin = new Map();
    for (const w of e.wallets) {
      for (const p of positions[w.address] || []) {
        if (!perCoin.has(p.coin)) perCoin.set(p.coin, { signedNtl: 0, uPnl: 0, cost: 0, opened: null, wallets: [] });
        const c = perCoin.get(p.coin);
        c.signedNtl += p.side * p.notional;
        c.uPnl += p.uPnl;
        c.cost += p.entryPx * Math.abs(p.szi || p.notional / (p.markPx || 1));
        c.wallets.push(w.address);
        const ot = openTimes[w.address]?.[p.coin];
        if (ot && (!c.opened || ot > c.opened)) c.opened = ot;
      }
    }
    for (const [coin, c] of perCoin) {
      if (!c.signedNtl) continue;
      if (!byCoin.has(coin)) byCoin.set(coin, { coin, cls: classify(coin), holders: [] });
      byCoin.get(coin).holders.push({
        entity: e.key, wallets: c.wallets, weight: e.weight, side: Math.sign(c.signedNtl), notional: Math.abs(c.signedNtl),
        exposure: Math.abs(c.signedNtl) / Math.max(1, e.equity), uPnl: c.uPnl, opened: c.opened,
        fresh: c.opened ? now - c.opened <= freshMs : false,
      });
    }
  }

  const rows = [];
  for (const r of byCoin.values()) {
    const h = r.holders;
    const wIn = h.reduce((s, x) => s + x.weight, 0);
    const wSigned = h.reduce((s, x) => s + x.weight * x.side, 0);
    const longs = h.filter((x) => x.side > 0);
    const shorts = h.filter((x) => x.side < 0);
    const direction = wIn ? wSigned / wIn : 0; // -1..1, agreement among holders
    const breadth = wIn / totalWeight; // share of finalist skill-weight in this coin
    const conviction = median(h.map((x) => x.exposure)); // typical position size as multiple of equity
    const freshShare = wIn ? h.filter((x) => x.fresh).reduce((s, x) => s + x.weight, 0) / wIn : 0;
    const independent = Math.max(longs.length, shorts.length);
    const strength = independent >= 2
      ? 100 * Math.abs(direction) * Math.sqrt(breadth) * (0.6 + 0.4 * freshShare) * Math.min(1, conviction / 0.5) ** 0.3
      : 0;
    rows.push({
      coin: r.coin, cls: r.cls, nLong: longs.length, nShort: shorts.length,
      longNotional: longs.reduce((s, x) => s + x.notional, 0), shortNotional: shorts.reduce((s, x) => s + x.notional, 0),
      direction, breadth, conviction, freshShare, uPnl: h.reduce((s, x) => s + x.uPnl, 0),
      strength, label: strength >= 40 ? 'strong' : strength >= 20 ? 'moderate' : strength > 0 ? 'weak' : 'single holder',
      bias: direction > 0.2 ? 'LONG' : direction < -0.2 ? 'SHORT' : 'MIXED',
      holders: h,
    });
  }
  rows.sort((a, b) => b.strength - a.strength || b.longNotional + b.shortNotional - (a.longNotional + a.shortNotional));
  return { rows, nEntities: entities.size, nWallets: finalists.length };
}

// Group recent fills into trade events: consecutive fills of one wallet in one coin and direction, < 30 min apart.
export function tradeEvents(fillsByAddress, finalistInfo, cfg = {}) {
  const events = [];
  for (const [address, fills] of Object.entries(fillsByAddress)) {
    const info = finalistInfo[address] || {};
    const sorted = [...fills].sort((a, b) => a.time - b.time);
    let cur = null;
    const flush = () => { if (cur) events.push(cur); cur = null; };
    for (const f of sorted) {
      if (f.coin.startsWith('@')) continue;
      // posSide = side of the position being opened or closed (+1 long, -1 short); a flip counts as opening the new side.
      const kind = /^Open|>/.test(f.dir) ? 'open' : /^Close/.test(f.dir) ? 'close' : 'other';
      if (kind === 'other') continue;
      const posSide = /Open Short|Close Short|Long > Short/.test(f.dir) ? -1 : 1;
      const key = `${f.coin}|${kind}|${posSide}`;
      if (!cur || cur.key !== key || f.time - cur.lastTime > 30 * 60e3) {
        flush();
        cur = { key, address, entity: info.entity || address, score: info.score, coin: f.coin, cls: classify(f.coin), kind, side: posSide,
          time: f.time, lastTime: f.time, notional: 0, qty: 0, pnl: 0, fills: 0, flip: f.dir.includes('>'),
          startPos: f.startPosition != null ? num(f.startPosition) : null };
      }
      const n = num(f.px) * num(f.sz);
      cur.notional += n;
      cur.qty += num(f.sz);
      cur.pnl += num(f.closedPnl);
      cur.fills++;
      cur.lastTime = f.time;
      // Position size after this fill (signed): tells an open from an add and a full close from a trim.
      cur.endPos = f.startPosition != null ? num(f.startPosition) + (f.side === 'B' ? 1 : -1) * num(f.sz) : null;
      cur.avgPx = cur.notional / cur.qty;
    }
    flush();
  }
  for (const e of events) {
    const eq = finalistInfo[e.address]?.accountValue || 0;
    e.equityPct = eq > 0 ? e.notional / eq : null;
    e.big = e.notional >= (cfg.bigTradeUsd ?? 250000) || (e.equityPct ?? 0) >= (cfg.bigTradeEquityPct ?? 0.25);
    delete e.key;
  }
  return events.sort((a, b) => b.time - a.time);
}

// Two or more independent finalists opening the same coin in the same direction within the fresh window.
export function clusterAlerts(events, cfg = {}) {
  const freshMs = (cfg.freshHours ?? 48) * 3600e3;
  const now = Date.now();
  const groups = new Map();
  for (const e of events) {
    if (e.kind !== 'open' || now - e.time > freshMs) continue;
    const k = `${e.coin}|${e.side}`;
    if (!groups.has(k)) groups.set(k, { coin: e.coin, side: e.side, cls: e.cls, entities: new Set(), notional: 0, first: e.time, last: e.time, events: [] });
    const g = groups.get(k);
    g.entities.add(e.entity);
    g.notional += e.notional;
    g.first = Math.min(g.first, e.time);
    g.last = Math.max(g.last, e.time);
    g.events.push(e);
  }
  return [...groups.values()].filter((g) => g.entities.size >= 2)
    .map((g) => ({ ...g, entities: g.entities.size }))
    .sort((a, b) => b.entities - a.entities || b.notional - a.notional);
}

// Largest group of entries that fall inside one window of `windowMs` (entries: [{time, ...}] sorted by time).
export function tightestWindow(entries, windowMs) {
  const s = [...entries].sort((a, b) => a.time - b.time);
  let best = { n: s.length ? 1 : 0, spanMs: 0, from: s[0]?.time ?? null, to: s[0]?.time ?? null };
  for (let i = 0, j = 0; j < s.length; j++) {
    while (s[j].time - s[i].time > windowMs) i++;
    const n = j - i + 1;
    if (n > best.n || (n === best.n && s[j].time - s[i].time < best.spanMs)) best = { n, spanMs: s[j].time - s[i].time, from: s[i].time, to: s[j].time };
  }
  return best;
}

const STATUS_RANK = { consensus: 0, contested: 1, split: 2, single: 3 };

// Consensus among the wallets the user follows.
// wallets: [{address, entity, score, tier, accountValue}]; positions/openTimes as in consensus(); events from tradeEvents()
// over the followed wallets' recent fills; market: {coin: {mark}}.
// A coin is a signal when 2+ independent followed traders (wallets linked by funding count once) hold it on the same side.
export function followedConsensus(wallets, positions, openTimes = {}, events = [], market = {}, cfg = {}) {
  const windowMs = (cfg.clusterMinutes ?? 15) * 60e3;
  const freshMs = (cfg.freshHours ?? 48) * 3600e3;
  const now = cfg.now ?? Date.now();
  const byAddr = Object.fromEntries(wallets.map((w) => [w.address, w]));
  const entityOf = (a) => byAddr[a]?.entity || a;

  const coins = new Map();
  for (const w of wallets) {
    for (const p of positions[w.address] || []) {
      if (!coins.has(p.coin)) coins.set(p.coin, { coin: p.coin, cls: classify(p.coin), holders: [] });
      const eq = Math.max(0, w.accountValue || 0);
      coins.get(p.coin).holders.push({
        address: w.address, entity: entityOf(w.address), score: w.score, tier: w.tier, side: p.side, szi: p.szi, notional: p.notional,
        entryPx: p.entryPx, markPx: p.markPx, uPnl: p.uPnl, leverage: p.leverage, liqPx: p.liqPx, exposure: eq ? p.notional / eq : null,
        opened: openTimes[w.address]?.[p.coin] ?? null,
      });
    }
  }

  const sideSummary = (hs) => {
    const qty = hs.reduce((s, h) => s + Math.abs(h.szi || 0), 0);
    const opened = hs.map((h) => h.opened).filter(Boolean);
    // One entry time per trader: the earliest of its wallets.
    const perEntity = new Map();
    for (const h of hs) if (h.opened) perEntity.set(h.entity, Math.min(perEntity.get(h.entity) ?? Infinity, h.opened));
    return {
      traders: new Set(hs.map((h) => h.entity)).size, wallets: hs.length,
      notional: hs.reduce((s, h) => s + h.notional, 0), uPnl: hs.reduce((s, h) => s + h.uPnl, 0),
      avgEntry: qty ? hs.reduce((s, h) => s + h.entryPx * Math.abs(h.szi || 0), 0) / qty : null,
      firstOpen: opened.length ? Math.min(...opened) : null, lastOpen: opened.length ? Math.max(...opened) : null,
      spreadMs: opened.length > 1 ? Math.max(...opened) - Math.min(...opened) : null,
      tight: tightestWindow([...perEntity.values()].map((time) => ({ time })), windowMs),
    };
  };

  const rows = [];
  for (const c of coins.values()) {
    const longs = c.holders.filter((h) => h.side > 0), shorts = c.holders.filter((h) => h.side < 0);
    const L = sideSummary(longs), S = sideSummary(shorts);
    const side = L.traders > S.traders ? 1 : S.traders > L.traders ? -1 : 0;
    const agree = side > 0 ? L : side < 0 ? S : null;
    const against = side > 0 ? S : side < 0 ? L : null;
    const total = new Set(c.holders.map((h) => h.entity)).size;
    const status = total < 2 ? 'single' : side === 0 ? 'split' : agree.traders >= 2 ? (against.traders ? 'contested' : 'consensus') : 'split';
    const mark = market[c.coin]?.mark || c.holders[0]?.markPx || null;
    const lead = agree || (L.notional >= S.notional ? L : S);
    rows.push({
      coin: c.coin, cls: c.cls, mark, side, status, total,
      agree: agree?.traders ?? 0, against: against?.traders ?? 0, long: L, short: S,
      avgEntry: lead.avgEntry,
      // How far price has moved from the agreeing side's average entry, in their favour (+) or against them (-).
      moveFromEntry: mark && lead.avgEntry && side ? side * (mark / lead.avgEntry - 1) : null,
      clustered: !!agree && agree.tight.n >= 2,
      fresh: !!agree?.lastOpen && now - agree.lastOpen <= freshMs,
      change24h: market[c.coin]?.prev ? market[c.coin].mark / market[c.coin].prev - 1 : null,
      funding: market[c.coin]?.funding ?? null,
      holders: c.holders.sort((a, b) => (b.side === side) - (a.side === side) || (a.opened ?? Infinity) - (b.opened ?? Infinity)),
    });
  }
  rows.sort((a, b) => STATUS_RANK[a.status] - STATUS_RANK[b.status] || b.agree - a.agree || b.clustered - a.clustered
    || (b.fresh - a.fresh) || (b.long.notional + b.short.notional) - (a.long.notional + a.short.notional));

  // Recent entries where 2+ followed traders opened the same coin and side; tight = the most that got in within the window.
  const held = (addr, coin, side) => (positions[addr] || []).some((p) => p.coin === coin && p.side === side);
  const clusters = clusterAlerts(events, cfg).map((g) => {
    const firstByEntity = new Map();
    for (const e of g.events) firstByEntity.set(e.entity, Math.min(firstByEntity.get(e.entity) ?? Infinity, e.time));
    const tight = tightestWindow([...firstByEntity.values()].map((time) => ({ time })), windowMs);
    const stillHolding = new Set(g.events.filter((e) => held(e.address, g.coin, g.side)).map((e) => e.entity)).size;
    return { ...g, tight, stillHolding, clustered: tight.n >= 2 };
  }).sort((a, b) => b.clustered - a.clustered || b.tight.n - a.tight.n || b.last - a.last);

  return {
    rows, clusters,
    nWallets: wallets.length, nTraders: new Set(wallets.map((w) => entityOf(w.address))).size,
    windowMinutes: windowMs / 60e3, freshHours: freshMs / 3600e3,
  };
}
