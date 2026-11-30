// HL Radar dashboard (vanilla JS, no build step).
const $ = (s, el = document) => el.querySelector(s);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

async function api(path, opts = {}) {
  const res = await fetch(path, { ...opts, headers: { 'Content-Type': 'application/json' } });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || res.statusText);
  return data;
}

// ---------- formatting ----------
const isNum = (x) => typeof x === 'number' && Number.isFinite(x);
const usd = (x, d = 0) => (!isNum(x) ? '–' : (x < 0 ? '-' : '') + '$' + compact(Math.abs(x), d));
function compact(x, d = 0) {
  if (x >= 1e9) return (x / 1e9).toFixed(2) + 'B';
  if (x >= 1e6) return (x / 1e6).toFixed(2) + 'M';
  if (x >= 1e4) return (x / 1e3).toFixed(1) + 'k';
  return x.toLocaleString(undefined, { maximumFractionDigits: d });
}
const pct = (x, d = 1) => (!isNum(x) ? '–' : (x * 100).toFixed(d) + '%');
const f2 = (x, d = 2) => (!isNum(x) ? '–' : x.toFixed(d));
const sgn = (x) => (x > 0 ? 'pos' : x < 0 ? 'neg' : '');
const short = (a) => (a ? a.slice(0, 6) + '…' + a.slice(-4) : '');
const ago = (t) => {
  if (!t) return '–';
  const s = (Date.now() - t) / 1000;
  if (s < 90) return `${Math.round(s)}s ago`;
  if (s < 5400) return `${Math.round(s / 60)}m ago`;
  if (s < 172800) return `${Math.round(s / 3600)}h ago`;
  return `${Math.round(s / 86400)}d ago`;
};
const hold = (h) => (!isNum(h) ? '–' : h < 1 ? `${Math.round(h * 60)}m` : h < 48 ? `${h.toFixed(1)}h` : `${(h / 24).toFixed(1)}d`);
const sideChip = (s) => (s > 0 ? '<span class="chip long">LONG</span>' : '<span class="chip short">SHORT</span>');
const coinName = (c) => esc(c.includes(':') ? `${c.split(':')[1]}` : c) + (c.includes(':') ? ` <span class="muted">${esc(c.split(':')[0])}</span>` : '');

let META = null;
let STATUS = null;
let CONFIG = null;
const CLASS_COLORS = { index: '#4fd8ff', equity: '#8f7bff', commodity: '#ffb347', fx: '#a6e86a', major: '#ecebf3', largecap: '#b4b3c4', alt: '#7d8ea3', smallcap: '#4a4958', meme: '#ff5fae' };
// Explanations live in hover tooltips: a small "?" mark carrying the text.
const strip = (h) => String(h ?? '').replace(/<[^>]*>/g, '').replace(/&amp;/g, '&');
const tip = (text) => `<span class="tip" title="${esc(strip(text))}">?</span>`;
// Page header in the Oazy style: mono label, title with its explanation on hover, actions on the right.
const pageHead = ({ label, title, lede = '', actions = '', back = false }) => `<div class="page-head"><div><span class="label">${back ? '<a href="#filters">← settings</a> · ' : '// '}${label}</span><h1>${title}${lede ? ` ${tip(lede)}` : ''}</h1></div>${actions ? `<div class="actions">${actions}</div>` : ''}</div>`;

// ---------- generic sortable table ----------
function table(el, rows, cols, { onClick, sortKey, desc = true, empty = 'Nothing here yet.' } = {}) {
  if (!rows.length) { el.innerHTML = `<div class="empty">${empty}</div>`; return; }
  let key = sortKey, d = desc;
  const render = () => {
    const col = cols.find((c) => c.key === key);
    const sorted = col ? [...rows].sort((a, b) => {
      const va = col.sort ? col.sort(a) : a[key], vb = col.sort ? col.sort(b) : b[key];
      return (d ? -1 : 1) * ((va ?? -Infinity) > (vb ?? -Infinity) ? 1 : (va ?? -Infinity) < (vb ?? -Infinity) ? -1 : 0);
    }) : rows;
    el.innerHTML = `<div class="tablewrap"><table><thead><tr>${cols.map((c) => `<th class="${c.l ? 'l' : ''}" data-k="${c.key}" title="${esc(c.tip || '')}">${c.label}${c.key === key ? (d ? ' ▾' : ' ▴') : ''}</th>`).join('')}</tr></thead>
      <tbody>${sorted.map((r, i) => `<tr class="${onClick ? 'click' : ''}" data-i="${rows.indexOf(r)}">${cols.map((c) => `<td class="${c.l ? 'l' : ''} ${c.cls ? c.cls(r) : ''}">${c.fmt ? c.fmt(r, i) : esc(r[c.key])}</td>`).join('')}</tr>`).join('')}</tbody></table></div>`;
    el.querySelectorAll('th').forEach((th) => th.onclick = () => { if (key === th.dataset.k) d = !d; else { key = th.dataset.k; d = true; } render(); });
    if (onClick) el.querySelectorAll('tbody tr').forEach((tr) => tr.onclick = () => onClick(rows[tr.dataset.i]));
  };
  render();
}

// ---------- tiny SVG charts ----------
function lineChart(series, { w = 900, h = 220, fmtY = (v) => v.toFixed(2), baseline = null } = {}) {
  const all = series.flatMap((s) => s.pts);
  if (all.length < 2) return '<div class="empty">Not enough data</div>';
  const xs = all.map((p) => p[0]), ys = all.map((p) => p[1]);
  const x0 = Math.min(...xs), x1 = Math.max(...xs);
  let y0 = Math.min(...ys), y1 = Math.max(...ys);
  if (baseline !== null) { y0 = Math.min(y0, baseline); y1 = Math.max(y1, baseline); }
  if (y1 === y0) y1 = y0 + 1;
  const pad = { l: 56, r: 10, t: 10, b: 22 };
  const X = (x) => pad.l + ((x - x0) / Math.max(1, x1 - x0)) * (w - pad.l - pad.r);
  const Y = (y) => pad.t + (1 - (y - y0) / (y1 - y0)) * (h - pad.t - pad.b);
  const ticks = [0, 0.25, 0.5, 0.75, 1].map((t) => y0 + t * (y1 - y0));
  const dates = [0, 0.5, 1].map((t) => x0 + t * (x1 - x0));
  return `<svg viewBox="0 0 ${w} ${h}" width="100%" preserveAspectRatio="none" style="max-height:${h}px">
    ${ticks.map((v) => `<line x1="${pad.l}" x2="${w - pad.r}" y1="${Y(v)}" y2="${Y(v)}" stroke="rgba(236,235,243,0.08)" stroke-width="1"/><text x="${pad.l - 6}" y="${Y(v) + 4}" text-anchor="end">${fmtY(v)}</text>`).join('')}
    ${baseline !== null ? `<line x1="${pad.l}" x2="${w - pad.r}" y1="${Y(baseline)}" y2="${Y(baseline)}" stroke="#7d7c8f" stroke-dasharray="3 3"/>` : ''}
    ${dates.map((t, i) => `<text x="${X(t)}" y="${h - 4}" text-anchor="${['start', 'middle', 'end'][i]}">${new Date(t).toISOString().slice(0, 10)}</text>`).join('')}
    ${series.map((s) => `<polyline fill="none" stroke="${s.color}" stroke-width="${s.width || 2}" points="${s.pts.map((p) => `${X(p[0]).toFixed(1)},${Y(p[1]).toFixed(1)}`).join(' ')}"/>`).join('')}
  </svg>`;
}

function barChart(items, { w = 900, h = 160, fmt = (v) => pct(v, 0) } = {}) {
  if (!items.length) return '<div class="empty">No data</div>';
  const max = Math.max(...items.map((i) => Math.abs(i.v)), 1e-9);
  const pad = { t: 14, b: 20 };
  const mid = pad.t + (h - pad.t - pad.b) / 2;
  const bw = (w - 20) / items.length;
  return `<svg viewBox="0 0 ${w} ${h}" width="100%" style="max-height:${h}px">
    <line x1="0" x2="${w}" y1="${mid}" y2="${mid}" stroke="rgba(236,235,243,0.12)"/>
    ${items.map((it, i) => {
      const bh = (Math.abs(it.v) / max) * ((h - pad.t - pad.b) / 2);
      const x = 10 + i * bw + bw * 0.15;
      const y = it.v >= 0 ? mid - bh : mid;
      return `<rect x="${x}" y="${y}" width="${bw * 0.7}" height="${Math.max(1, bh)}" rx="2" fill="${it.v >= 0 ? '#4cf2c4' : '#ff6b8b'}"><title>${esc(it.label)}: ${fmt(it.v)}</title></rect>
        <text x="${x + bw * 0.35}" y="${h - 4}" text-anchor="middle">${esc(it.label)}</text>
        <text x="${x + bw * 0.35}" y="${it.v >= 0 ? y - 3 : y + bh + 11}" text-anchor="middle">${fmt(it.v)}</text>`;
    }).join('')}
  </svg>`;
}

function mixBar(mix) {
  const parts = Object.entries(mix || {}).sort((a, b) => b[1] - a[1]);
  let left = 0;
  const title = parts.map(([k, v]) => `${META?.classes[k]?.label || k}: ${pct(v, 0)}`).join('\n');
  return `<div class="bar" title="${esc(title)}" style="min-width:110px">${parts.map(([k, v]) => { const s = `<i style="left:${left * 100}%;width:${v * 100}%;background:${CLASS_COLORS[k] || '#666'}"></i>`; left += v; return s; }).join('')}</div>`;
}
const legend = () => Object.entries(META.classes).map(([k, c]) => `<span class="chip"><span style="display:inline-block;width:8px;height:8px;border-radius:2px;background:${CLASS_COLORS[k]};margin-right:5px"></span>${esc(c.label)}</span>`).join('');

// ---------- status bar ----------
async function refreshStatus() {
  const s = await api('/api/status');
  STATUS = s;
  const p = s.progress;
  const what = p.job === 'followed' ? 'Updating followed wallets' : p.job === 'stocks' ? 'Finding traders' : 'Scanning';
  $('#status').innerHTML = s.running
    ? `<span><b>${what}</b> · ${esc(p.phase)} ${p.done}/${p.total}</span><button class="btn" id="stop">Stop</button>`
    : `<span>${s.liveUpdatedAt ? `Positions updated ${ago(s.liveUpdatedAt)}` : ''}</span>`;
  $('#stop')?.addEventListener('click', async () => { await api('/api/scan/stop', { method: 'POST' }); refreshStatus(); });
  paintSearch();
  return s;
}

// ---------- Following ----------
let FOLLOWS = new Set();
let FOLLOW_NAMES = {};
const star = (addr) => `<button class="star ${FOLLOWS.has(addr) ? 'on' : ''}" data-follow="${addr}" title="${FOLLOWS.has(addr) ? 'Following. Click to unfollow' : 'Follow this wallet (its trades show up in Copy)'}">${FOLLOWS.has(addr) ? '★' : '☆'}</button>`;
function paintStars() {
  document.querySelectorAll('[data-follow]').forEach((b) => {
    const on = FOLLOWS.has(b.dataset.follow);
    b.classList.toggle('on', on);
    if (b.classList.contains('star')) b.textContent = on ? '★' : '☆';
    else b.textContent = on ? '★ Following' : '☆ Follow';
  });
}
async function setFollow(addresses, on) {
  const list = await api('/api/follows', { method: 'POST', body: JSON.stringify({ addresses, follow: on }) });
  FOLLOWS = new Set(list.map((w) => w.address));
  paintStars();
  renderSignals();
}
// Capture phase, so a star inside a clickable table row doesn't also open the wallet.
document.addEventListener('click', (e) => {
  const b = e.target.closest('[data-follow]');
  if (!b) return;
  e.preventDefault();
  e.stopPropagation();
  setFollow([b.dataset.follow], !FOLLOWS.has(b.dataset.follow)).catch((err) => alertMsg(err.message));
}, true);
const alertMsg = (m) => { const el = $('#fmsg'); if (el) el.textContent = m; else console.warn(m); };
const walletLink = (a) => `<a href="#" data-w="${a}" class="mono">${short(a)}</a>${FOLLOW_NAMES[a] ? ` <span class="muted">${esc(FOLLOW_NAMES[a])}</span>` : ''}`;
const bindWalletLinks = (el) => el.querySelectorAll('[data-w]').forEach((x) => x.onclick = (e) => { e.preventDefault(); openWallet(x.dataset.w); });

// Sum a list of trade events per wallet (for compact alert cards).
function byWallet(events) {
  const m = new Map();
  for (const e of events) {
    const w = m.get(e.address) || { address: e.address, notional: 0, qty: 0, first: e.time, last: e.lastTime ?? e.time, n: 0 };
    w.notional += e.notional; w.qty += e.qty; w.n++;
    w.first = Math.min(w.first, e.time); w.last = Math.max(w.last, e.lastTime ?? e.time);
    m.set(e.address, w);
  }
  return [...m.values()];
}
// Short local timestamp, e.g. "Nov 26, 14:05".
const when = (t) => new Date(t).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
// Duration in ms as "45m", "3.2h", "1.5d".
const span = (ms) => hold(ms / 3600e3);
const until = (a, b) => (new Date(a).toDateString() === new Date(b).toDateString()
  ? new Date(b).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' }) : when(b));

// Recent clustered entry: 2+ followed traders opened the same coin and side in the last window.
function clusterCard(a, win) {
  const ws = byWallet(a.events).sort((x, y) => x.first - y.first);
  const first = Math.min(...ws.map((w) => w.first));
  const latest = Math.max(...ws.map((w) => w.first));
  const lastFill = Math.max(...ws.map((w) => w.last));
  const line = (w) => {
    const t = w.last - w.first > 5 * 60e3
      ? `${when(w.first)} to ${until(w.first, w.last)} <span class="muted">(${w.n > 1 ? `${w.n} entries, ` : 'filled over '}${span(w.last - w.first)})</span>`
      : when(w.first);
    return `<div class="aw">${walletLink(w.address)}<span>${usd(w.notional)} @ ${f2(w.notional / w.qty, 4)}</span><span title="${ago(w.first)}">${t}</span></div>`;
  };
  const tight = a.tight.n >= 2
    ? `<span class="chip strong" title="the most traders whose first entry falls inside one ${win}-minute window">${a.tight.n} in ${span(Math.max(a.tight.spanMs, 60e3))}</span>` : '';
  return `
    <div class="card alert ${a.clustered ? 'tight' : ''}"><div style="display:flex;justify-content:space-between;gap:8px"><b>${coinName(a.coin)} ${sideChip(a.side)} ${tight}</b><span class="muted" title="most recent fill: ${new Date(lastFill).toLocaleString()}">last added ${ago(lastFill)}</span></div>
    <div>${a.entities} followed traders opened ${usd(a.notional)} total · <span class="${a.stillHolding === a.entities ? 'pos' : 'warn'}">${a.stillHolding} of ${a.entities} still holding</span></div>
    <div class="muted" style="font-size:12px;margin:2px 0 6px">Got in ${span(latest - first)} apart: first ${when(first)}, last to join ${when(latest)}</div>
    <div class="awl">${ws.map(line).join('')}</div></div>`;
}

// Current consensus on one coin among followed traders.
function signalCard(r, win) {
  const agreeSide = r.side > 0 ? r.long : r.short;
  const holders = r.holders;
  const conflict = r.against > 0;
  const move = r.moveFromEntry;
  const tight = agreeSide.tight;
  const known = holders.filter((h) => h.side === r.side && h.opened).length;
  const missing = agreeSide.wallets - known;
  const entryLine = known >= 2
    ? (tight.n >= 2
      ? `<b>${tight.n} of ${r.agree}</b> got in within ${span(Math.max(tight.spanMs, 60e3))} (${when(tight.from)} to ${until(tight.from, tight.to)})${agreeSide.spreadMs > tight.spanMs ? `; all entries span ${span(agreeSide.spreadMs)}` : ''}`
      : `Entries spread over ${span(agreeSide.spreadMs)}, none within ${win} min of each other`) + (missing ? ` · ${missing} entry time${missing > 1 ? 's' : ''} unknown` : '')
    : `Entry time${agreeSide.wallets > 1 ? 's' : ''} unknown for ${missing} of ${agreeSide.wallets} wallets (opened before the analysed history; re-analyse to update)`;
  const row = (h) => `<tr class="${h.side === r.side ? '' : 'against'}">
      <td class="l">${star(h.address)} ${walletLink(h.address)}</td><td>${sideChip(h.side)}</td>
      <td>${usd(h.notional)}${isNum(h.exposure) ? ` <span class="muted">${f2(h.exposure, 1)}x eq</span>` : ''}</td>
      <td>${f2(h.entryPx, 4)}</td><td title="${h.opened ? new Date(h.opened).toLocaleString() : ''}">${h.opened ? (Date.now() - h.opened < 2 * 86400e3 ? when(h.opened) : ago(h.opened)) : '–'}</td>
      <td class="${sgn(h.uPnl)}">${usd(h.uPnl)}</td></tr>`;
  return `<div class="card sig ${r.status}">
    <div style="display:flex;justify-content:space-between;gap:8px;align-items:baseline">
      <b style="font-size:15px">${coinName(r.coin)} ${sideChip(r.side)} ${conflict ? `<span class="chip short" title="followed traders on the other side">${r.agree} vs ${r.against}</span>` : `<span class="chip long">${r.agree} agree</span>`} ${r.clustered ? '<span class="chip strong">clustered entry</span>' : ''}${r.fresh ? '' : ' <span class="chip" title="no agreeing entry in the fresh window">old</span>'}</b>
      <span class="muted">mark ${f2(r.mark, 4)} ${isNum(r.change24h) ? `<span class="${sgn(r.change24h)}">${pct(r.change24h)} 24h</span>` : ''}</span>
    </div>
    <div style="margin:4px 0">${r.agree} followed trader${r.agree > 1 ? 's' : ''} ${r.side > 0 ? 'long' : 'short'} ${usd(agreeSide.notional)} · avg entry <b>${f2(r.avgEntry, 4)}</b> · price <span class="${sgn(move)}">${isNum(move) ? (move >= 0 ? '+' : '') + pct(move, 2) : '–'}</span> ${isNum(move) ? (move >= 0 ? 'in their favour' : 'against them') : ''} · open PnL <span class="${sgn(agreeSide.uPnl)}">${usd(agreeSide.uPnl)}</span></div>
    <div class="muted" style="font-size:12px;margin-bottom:6px">${entryLine}</div>
    <div class="tablewrap"><table class="mini"><thead><tr><th class="l">Wallet</th><th>Side</th><th>Size</th><th>Entry</th><th>Opened</th><th>Open PnL</th></tr></thead><tbody>${holders.map(row).join('')}</tbody></table></div>
  </div>`;
}

// ---------- Signals: consensus of followed wallets, or copy mode (every trade) ----------
let SIG_MODE = (() => { try { return localStorage.getItem('hlr.copyView') || 'copy'; } catch { return 'copy'; } })();
let COPY_FILTER = { wallet: '', kind: '', minUsd: 0 };
// Stocks & ETFs only: hides every crypto / commodity position and trade in both Signals modes.
const SIG_STOCKS = true;
const isStockCls = (cls) => cls === 'index' || cls === 'equity';
function stocksOnly(c) {
  if (!SIG_STOCKS) return c;
  const positions = Object.fromEntries(Object.entries(c.positions || {}).map(([a, ps]) => [a, ps.filter((p) => isStockCls(p.cls))]));
  return { ...c, rows: c.rows.filter((r) => isStockCls(r.cls)), events: c.events.filter((e) => isStockCls(e.cls)),
    clusters: c.clusters.filter((g) => isStockCls(g.cls ?? g.events?.[0]?.cls)), positions };
}

function renderCopy(el, c, head) {
  const holding = (addr, coin, side) => (c.positions[addr] || []).some((p) => p.coin === coin && p.side === side);
  const ev = c.events;
  const allPos = Object.entries(c.positions).flatMap(([address, ps]) => ps.map((p) => ({ ...p, address, equity: c.followed.find((w) => w.address === address)?.accountValue })));
  const opens = ev.filter((e) => e.kind === 'open').length;
  el.innerHTML = `${head}
    <div class="stats">
      <div title="${opens} opens or adds, ${ev.length - opens} closes"><b>${ev.length}</b><span>trades, last ${c.freshHours}h</span></div>
      <div><b>${allPos.length}</b><span>open positions</span></div>
      <div><b>${usd(allPos.reduce((s, p) => s + p.notional, 0))}</b><span>held in total</span></div>
    </div>
    <h2>Open now</h2>
    <div class="card" id="cpos"></div>
    <h2>Trades</h2>
    <div class="filters">
      <select id="cwallet"><option value="">All followed wallets</option>${c.followed.map((w) => `<option value="${w.address}" ${COPY_FILTER.wallet === w.address ? 'selected' : ''}>${short(w.address)}${w.name ? ` ${esc(w.name)}` : ''}</option>`).join('')}</select>
      <select id="ckind"><option value="">Opens and closes</option><option value="open" ${COPY_FILTER.kind === 'open' ? 'selected' : ''}>Opens/adds only</option><option value="close" ${COPY_FILTER.kind === 'close' ? 'selected' : ''}>Closes only</option></select>
      <label class="muted" title="Hide trades smaller than this">min $ <input id="cmin" type="number" step="1000" value="${COPY_FILTER.minUsd || ''}" placeholder="0" class="inp" style="width:110px"/></label>
    </div>
    <div class="card" id="cfeed"></div><div id="cmore" style="margin-top:10px"></div>`;
  let showAll = false;
  const draw = () => {
    const all = ev.filter((e) => (!COPY_FILTER.wallet || e.address === COPY_FILTER.wallet) && (!COPY_FILTER.kind || e.kind === COPY_FILTER.kind) && e.notional >= (COPY_FILTER.minUsd || 0));
    const rows = showAll ? all : [...all].sort((a, b) => b.time - a.time).slice(0, 30);
    $('#cmore').innerHTML = all.length > 30 ? `<button class="btn sm" id="cmorebtn">${showAll ? 'Show latest 30' : `Show all ${all.length}`}</button>` : '';
    $('#cmorebtn')?.addEventListener('click', () => { showAll = !showAll; draw(); });
    table($('#cfeed'), rows, [
      { key: 'time', label: 'When', l: true, fmt: (e) => `${when(e.time)} <span class="muted">${ago(e.time)}</span>` },
      { key: 'address', label: 'Wallet', l: true, fmt: (e) => `${star(e.address)} ${walletLink(e.address)}` },
      { key: 'coin', label: 'Asset', l: true, fmt: (e) => `<b>${coinName(e.coin)}</b>` },
      { key: 'kind', label: 'Action', fmt: (e) => `${e.kind === 'open' ? (e.flip ? 'Flip to' : 'Open/add') : 'Close'} ${sideChip(e.side)}` },
      { key: 'notional', label: 'Size', fmt: (e) => usd(e.notional) },
      { key: 'equityPct', label: '% equity', fmt: (e) => pct(e.equityPct, 0) },
      { key: 'avgPx', label: 'Avg px', fmt: (e) => f2(e.avgPx, 4) },
      { key: 'mark', label: 'Mark now', fmt: (e) => f2(c.marks[e.coin], 4), sort: (e) => c.marks[e.coin] },
      { key: 'move', label: 'Since', fmt: (e) => { const m = c.marks[e.coin] && e.avgPx ? e.side * (c.marks[e.coin] / e.avgPx - 1) : null; return e.kind === 'open' && isNum(m) ? `<span class="${sgn(m)}">${m >= 0 ? '+' : ''}${pct(m, 2)}</span>` : ''; }, tip: 'for opens: price move since their avg fill, + = in their favour' },
      { key: 'pnl', label: 'Realized', fmt: (e) => (e.kind === 'close' ? usd(e.pnl) : ''), cls: (e) => (e.kind === 'close' ? sgn(e.pnl) : '') },
      { key: 'held', label: 'Still in', fmt: (e) => (e.kind === 'open' ? (holding(e.address, e.coin, e.side) ? '<span class="chip long">holding</span>' : '<span class="chip">closed</span>') : ''), sort: (e) => (e.kind === 'open' ? +holding(e.address, e.coin, e.side) : -1) },
    ], { sortKey: 'time', onClick: (e) => openWallet(e.address), empty: `No trades by followed wallets in the last ${c.freshHours}h (or positions not refreshed yet).` });
  };
  draw();
  $('#cwallet').onchange = (e) => { COPY_FILTER.wallet = e.target.value; draw(); };
  $('#ckind').onchange = (e) => { COPY_FILTER.kind = e.target.value; draw(); };
  $('#cmin').oninput = (e) => { COPY_FILTER.minUsd = Number(e.target.value) || 0; draw(); };
  table($('#cpos'), allPos, [
    { key: 'address', label: 'Wallet', l: true, fmt: (p) => `${star(p.address)} ${walletLink(p.address)}` },
    { key: 'coin', label: 'Asset', l: true, fmt: (p) => `<b>${coinName(p.coin)}</b>` },
    { key: 'side', label: 'Side', fmt: (p) => sideChip(p.side) },
    { key: 'notional', label: 'Notional', fmt: (p) => usd(p.notional) },
    { key: 'exposure', label: 'x Equity', fmt: (p) => (p.equity ? `${f2(p.notional / p.equity, 2)}x` : '–'), sort: (p) => (p.equity ? p.notional / p.equity : null) },
    { key: 'entryPx', label: 'Entry', fmt: (p) => f2(p.entryPx, 4) },
    { key: 'markPx', label: 'Mark', fmt: (p) => f2(p.markPx, 4) },
    { key: 'uPnl', label: 'Open PnL', fmt: (p) => usd(p.uPnl), cls: (p) => sgn(p.uPnl) },
    { key: 'leverage', label: 'Lev', fmt: (p) => `${p.leverage}x` },
    { key: 'opened', label: 'Opened', fmt: (p) => (p.opened ? `${when(p.opened)} <span class="muted">${ago(p.opened)}</span>` : '–') },
  ], { sortKey: 'opened', empty: 'Followed wallets hold nothing right now.' });
}


// Wallets you follow, with an add-by-address box (bottom of the Copy page).
const followedBlock = `<h2>Wallets you follow <span class="muted" id="fcount"></span></h2><div id="fclean"></div><div style="display:flex;gap:8px;margin-bottom:10px"><input id="faddr" placeholder="0x… address to follow" class="inp"/><button class="btn" id="fadd">Follow</button></div><div id="flist" class="card"></div>`;
function drawFollowed(c) {
  // Wallets followed earlier (e.g. crypto finalists) that hardly trade stocks only slow updates down: offer to drop them.
  const noStocks = c.followed.filter((w) => w.analysed && (w.stockShare ?? 0) < 0.2);
  $('#fcount').textContent = `(${c.followed.length})`;
  $('#fclean').innerHTML = noStocks.length ? `<p><button class="btn sm" id="funf" title="${esc(noStocks.map((w) => short(w.address)).join(', '))}">Unfollow the ${noStocks.length} that hardly trade stocks</button></p>` : '';
  $('#funf')?.addEventListener('click', () => setFollow(noStocks.map((w) => w.address), false));
  table($('#flist'), c.followed, [
      { key: 'address', label: 'Wallet', l: true, fmt: (w) => `${followBtn(w.address)} <span class="mono">${short(w.address)}</span> ${w.name ? `<span class="muted">${esc(w.name)}</span>` : ''}${w.entity !== w.address ? '<span class="chip" title="linked by funding to another scanned wallet">linked</span>' : ''}` },
      { key: 'stockShare', label: 'In stocks', fmt: (w) => pct(w.stockShare, 0), tip: 'share of their trading volume in stocks, indices and ETFs' },
      { key: 'accountValue', label: 'Account', fmt: (w) => usd(w.accountValue) },
      { key: 'totalPnl', label: 'Profit (all assets)', fmt: (w) => usd(w.totalPnl), cls: (w) => sgn(w.totalPnl) },
      { key: 'winRate', label: 'Win', fmt: (w) => pct(w.winRate, 0) },
      { key: 'medianHoldHours', label: 'Hold', fmt: (w) => hold(w.medianHoldHours) },
      { key: 'nPositions', label: 'Open pos.', fmt: (w) => w.nPositions ?? '–' },
      { key: 'liveAt', label: 'Updated', fmt: (w) => ago(w.liveAt) },
    ], { sortKey: 'score', onClick: (w) => openWallet(w.address) });
}


// ---------- Live: followed wallets' fills pushed from the server the moment Hyperliquid reports them ----------
let LIVE = { connected: false, fills: [], status: null };
let ALERTS = (() => { try { return localStorage.getItem('hlr.alerts') === '1'; } catch { return false; } })();
let liveTimer = null;
const reloadCopy = () => { clearTimeout(liveTimer); liveTimer = setTimeout(() => renderSignals(), 250); };
function beep() {
  try {
    const ctx = beep.ctx ||= new AudioContext();
    const o = ctx.createOscillator(), g = ctx.createGain();
    o.frequency.value = 880; g.gain.setValueAtTime(0.15, ctx.currentTime); g.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.25);
    o.connect(g).connect(ctx.destination); o.start(); o.stop(ctx.currentTime + 0.25);
  } catch { /* sound is optional */ }
}
const fillText = (f) => `${f.dir} ${f.coin.split(':').pop()} ${usd(f.notional)} @ ${f2(f.px, 4)}`;
function paintLive() {
  const dot = $('#livedot');
  if (dot) { dot.className = `livedot ${LIVE.connected ? 'on' : ''}`; dot.title = LIVE.connected ? `Live: trades of ${LIVE.status?.streamed ?? 0} followed wallet(s) arrive the instant they fill${LIVE.status?.polled ? `; ${LIVE.status.polled} more checked every 4s (Hyperliquid streams at most 10 wallets)` : ''}` : 'Reconnecting to the live feed…'; }
  const box = $('#livefills');
  if (!box) return;
  const rows = LIVE.fills.filter((f) => isStockCls(f.cls)).slice(0, 8);
  box.innerHTML = rows.map((f) => `<div class="lf ${Date.now() - f.receivedAt < 4000 ? 'flash' : ''}" title="Arrived ${((f.receivedAt - f.time) / 1000).toFixed(1)}s after the fill">
    <span class="mono muted">${new Date(f.time).toLocaleTimeString()}</span>${walletLink(f.address)}<b class="${f.side === 'B' ? 'pos' : 'neg'}">${esc(fillText(f))}</b>
    <span class="muted">${((f.receivedAt - f.time) / 1000).toFixed(1)}s</span></div>`).join('');
  bindWalletLinks(box);
}
function startLive() {
  const es = new EventSource('/api/live/stream');
  es.addEventListener('status', (e) => { LIVE.status = JSON.parse(e.data); LIVE.connected = LIVE.status.connected; paintLive(); });
  es.addEventListener('fill', (e) => {
    const f = JSON.parse(e.data);
    LIVE.fills.unshift(f);
    LIVE.fills.length = Math.min(LIVE.fills.length, 50);
    paintLive();
    if (ALERTS && isStockCls(f.cls)) {
      beep();
      try { if (Notification.permission === 'granted') new Notification(`${short(f.address)}: ${fillText(f)}`, { tag: f.address + f.coin, silent: true }); } catch { /* notifications are optional */ }
    }
    reloadCopy();
  });
  es.addEventListener('positions', reloadCopy);
  es.onerror = () => { LIVE.connected = false; paintLive(); };
}

async function renderSignals(sig) {
  const el = $('#tab-signals');
  const raw = sig || await api('/api/signals');
  const c = stocksOnly(raw);
  FOLLOWS = new Set(c.followed.map((w) => w.address));
  FOLLOW_NAMES = Object.fromEntries(c.followed.filter((w) => w.name).map((w) => [w.address, w.name]));
  const win = c.windowMinutes;
  const live = c.rows.filter((r) => r.status === 'consensus' || r.status === 'contested');
  const busy = STATUS?.running;
  const job = busy && STATUS.progress.job === 'followed';
  const refreshBtn = `<button class="btn" id="frefresh" ${!c.followed.length || busy ? 'disabled' : ''} title="Re-reads positions and recent trades of every wallet you follow (seconds). Wallets last analysed over a day ago also get a full re-analysis. New trades already arrive live; positions also refresh every 2 minutes on their own.">${job ? `Updating ${STATUS.progress.done}/${STATUS.progress.total}…` : 'Update now'}</button>`;
  const copy = SIG_MODE === 'copy';
  const modeToggle = `<div class="seg" role="tablist"><button data-mode="copy" class="${copy ? 'active' : ''}">All trades</button><button data-mode="consensus" class="${copy ? '' : 'active'}">Where they agree</button></div>`;
  const head = `${pageHead({ label: 'copy', title: copy ? 'Every <em>trade</em> they make' : 'Where they <em>agree</em>',
    lede: copy ? `Stock and ETF trades by the ${c.followed.length || ''} wallet${c.followed.length === 1 ? '' : 's'} you follow in the last ${c.freshHours}h, and what they hold right now.`
      : `Stocks that 2 or more of the wallets you follow hold on the same side right now.`,
    actions: `<span id="livedot" class="livedot"></span><button class="btn ${ALERTS ? 'on' : ''}" id="alerts" title="Beep and show a desktop notification on every new stock trade">${ALERTS ? 'Alerts on' : 'Alerts off'}</button>${modeToggle}${refreshBtn}<span id="fmsg" class="muted" style="font-size:12px"></span>` })}
    <div id="livefills" class="livefills"></div>`;
  if (!c.followed.length) {
    const rank = await api('/api/stocks');
    const core = rank.finalists.filter((r) => r.tier === 'core');
    el.innerHTML = `${head}<div class="card"><h3 style="margin-top:0">You're not following anyone yet</h3>
      <p>Go to <a href="#stocks">Traders</a> and press Follow on the traders you want to copy. Their trades and positions show up here.</p>
      <div style="display:flex;gap:8px;flex-wrap:wrap">${core.length ? `<button class="btn primary" id="followcore">Follow the top ${Math.min(10, core.length)} trader${core.length > 1 ? 's' : ''}</button>` : ''}
      <input id="faddr" placeholder="or paste a 0x… address" class="inp"/><button class="btn" id="fadd">Follow</button></div></div>`;
    $('#followcore')?.addEventListener('click', () => setFollow(core.slice(0, 10).map((r) => r.address), true));
  } else if (copy) {
    renderCopy(el, c, head);
    el.insertAdjacentHTML('beforeend', followedBlock);
    drawFollowed(c);
  } else {
    el.innerHTML = `${head}
      <div class="stats">
        <div><b>${live.filter((r) => r.status === 'consensus').length}</b><span>all on one side</span></div>
        <div title="followed traders on both sides"><b>${live.filter((r) => r.status === 'contested').length}</b><span>split</span></div>
        <div title="2+ followed traders got in within ${win} min of each other"><b>${c.clusters.filter((x) => x.clustered).length}</b><span>bought together</span></div>
      </div>
      <h2>Held by 2 or more</h2>
      <div id="sigs" class="grid sigs">${live.length ? live.map((r) => signalCard(r, win)).join('') : '<div class="empty">No asset is held by 2+ followed traders on the same side right now.</div>'}</div>
      <h2>Bought together (last ${c.freshHours}h) ${tip(`2+ followed traders opening the same asset in the same direction. Tight clusters (within ${win} min) come first.`)}</h2>
      <div id="alerts" class="grid cols-2">${c.clusters.length ? c.clusters.map((a) => clusterCard(a, win)).join('') : '<div class="empty">No shared entries in the window.</div>'}</div>
      <h2>Every position ${tip('Including assets only one followed trader holds, and splits. Click a row for the holders.')}</h2>
      <div id="cons" class="card"></div><div id="holders"></div>
      ${followedBlock}`;
    table($('#cons'), c.rows, [
      { key: 'coin', label: 'Asset', l: true, fmt: (r) => `<b>${coinName(r.coin)}</b>`, sort: (r) => r.coin },
      { key: 'status', label: 'Status', l: true, fmt: (r) => ({ consensus: '<span class="chip long">consensus</span>', contested: '<span class="chip moderate">contested</span>', split: '<span class="chip short">split</span>', single: '<span class="chip">single</span>' }[r.status]), sort: (r) => -['consensus', 'contested', 'split', 'single'].indexOf(r.status) },
      { key: 'side', label: 'Side', fmt: (r) => (r.side ? sideChip(r.side) : '<span class="chip">MIXED</span>') },
      { key: 'agree', label: 'L / S traders', fmt: (r) => `<span class="pos">${r.long.traders}</span> / <span class="neg">${r.short.traders}</span>`, sort: (r) => r.agree * 10 - r.against },
      { key: 'longN', label: 'Long $', fmt: (r) => usd(r.long.notional), sort: (r) => r.long.notional },
      { key: 'shortN', label: 'Short $', fmt: (r) => usd(r.short.notional), sort: (r) => r.short.notional },
      { key: 'avgEntry', label: 'Avg entry', fmt: (r) => f2(r.avgEntry, 4) },
      { key: 'mark', label: 'Mark', fmt: (r) => f2(r.mark, 4) },
      { key: 'moveFromEntry', label: 'vs entry', fmt: (r) => (isNum(r.moveFromEntry) ? pct(r.moveFromEntry, 2) : '–'), cls: (r) => sgn(r.moveFromEntry), tip: 'price move since the agreeing side\'s average entry, + = in their favour' },
      { key: 'spread', label: 'Entry spread', fmt: (r) => { const s = r.side > 0 ? r.long : r.short; return r.side && isNum(s.spreadMs) ? span(s.spreadMs) : '–'; }, sort: (r) => -((r.side > 0 ? r.long : r.short).spreadMs ?? Infinity) },
      { key: 'change24h', label: '24h', fmt: (r) => pct(r.change24h), cls: (r) => sgn(r.change24h) },
    ], { sortKey: 'status', empty: 'Followed wallets hold nothing right now (or positions are not refreshed yet).', onClick: (r) => {
      $('#holders').innerHTML = `<h2>${coinName(r.coin)} holders</h2><div class="card" id="htab"></div>`;
      table($('#htab'), r.holders, [
        { key: 'address', label: 'Wallet', l: true, fmt: (h) => `${star(h.address)} ${walletLink(h.address)}` },
        { key: 'side', label: 'Side', fmt: (h) => sideChip(h.side) },
        { key: 'notional', label: 'Notional', fmt: (h) => usd(h.notional) },
        { key: 'exposure', label: 'x Equity', fmt: (h) => `${f2(h.exposure)}x` },
        { key: 'entryPx', label: 'Entry', fmt: (h) => f2(h.entryPx, 4) },
        { key: 'uPnl', label: 'Open PnL', fmt: (h) => usd(h.uPnl), cls: (h) => sgn(h.uPnl) },
        { key: 'leverage', label: 'Lev', fmt: (h) => `${h.leverage}x` },
        { key: 'opened', label: 'Opened', fmt: (h) => (h.opened ? `${when(h.opened)} <span class="muted">${ago(h.opened)}</span>` : '–') },
      ], { sortKey: 'notional' });
      bindWalletLinks($('#holders'));
      $('#holders').scrollIntoView({ behavior: 'smooth' });
    } });
    drawFollowed(c);
  }
  el.querySelectorAll('[data-mode]').forEach((b) => b.onclick = () => {
    SIG_MODE = b.dataset.mode;
    try { localStorage.setItem('hlr.copyView', SIG_MODE); } catch { /* per-browser convenience only */ }
    renderSignals(raw);
  });
  bindWalletLinks(el);
  paintLive();
  $('#alerts')?.addEventListener('click', async () => {
    ALERTS = !ALERTS;
    try { localStorage.setItem('hlr.alerts', ALERTS ? '1' : '0'); } catch { /* per-browser convenience only */ }
    if (ALERTS) { beep(); try { if (Notification.permission === 'default') await Notification.requestPermission(); } catch { /* optional */ } }
    renderSignals(raw);
  });
  $('#frefresh')?.addEventListener('click', async () => {
    $('#frefresh').disabled = true;
    try { await api('/api/follows/refresh', { method: 'POST', body: '{}' }); } catch (e) { alertMsg(e.message); }
    await refreshStatus();
    renderSignals();
  });
  $('#fadd')?.addEventListener('click', () => {
    const a = $('#faddr').value.trim();
    if (!/^0x[0-9a-fA-F]{40}$/.test(a)) return alertMsg('That is not a valid address');
    setFollow([a.toLowerCase()], true);
  });
}

// ---------- Finalists ----------
const walletCols = (withFailed) => [
  { key: 'rank', label: '#', fmt: (r, i) => i + 1, sort: (r) => -r.score },
  { key: 'address', label: 'Wallet', l: true, fmt: (r) => `${star(r.address)}${r.tier === 'core' ? '<span class="chip strong" title="passes every strict gate">core</span>' : r.tier === 'extended' ? '<span class="chip moderate" title="passes the looser extended-tier gates; counts half in the consensus">ext</span>' : ''}<span class="mono">${short(r.address)}</span> ${r.name ? `<span class="muted">${esc(r.name)}</span>` : ''} ${r.source === 'vault' ? '<span class="chip">vault</span>' : ''}${r.entity !== r.address ? '<span class="chip" title="linked by funding to another scanned wallet">linked</span>' : ''}` },
  { key: 'score', label: 'Skill', fmt: (r) => `<b>${f2(r.score, 0)}</b>` },
  { key: 'accountValue', label: 'Equity', fmt: (r) => usd(r.accountValue) },
  { key: 'totalPnl', label: 'Realized PnL', fmt: (r) => usd(r.totalPnl), cls: (r) => sgn(r.totalPnl) },
  { key: 'totalReturn', label: 'Return', fmt: (r) => pct(r.totalReturn, 0), cls: (r) => sgn(r.totalReturn) },
  { key: 'annSharpe', label: 'Sharpe', fmt: (r) => f2(r.annSharpe) },
  { key: 'dsr', label: 'DSR', fmt: (r) => f2(Math.max(r.dsr, r.tradeDsr)), sort: (r) => Math.max(r.dsr, r.tradeDsr), tip: 'Deflated Sharpe (best of daily / per-trade): probability the edge is real after correcting for how many wallets were screened' },
  { key: 'maxDrawdown', label: 'Max DD', fmt: (r) => pct(r.maxDrawdown, 0) },
  { key: 'positiveMonthShare', label: '+Months', fmt: (r) => pct(r.positiveMonthShare, 0) },
  { key: 'nTrades', label: 'Trades', fmt: (r) => r.nTrades },
  { key: 'winRate', label: 'Win', fmt: (r) => pct(r.winRate, 0) },
  { key: 'profitFactor', label: 'PF', fmt: (r) => f2(r.profitFactor) },
  { key: 'medianHoldHours', label: 'Hold', fmt: (r) => hold(r.medianHoldHours) },
  { key: 'medianLeverage', label: 'Lev', fmt: (r) => `${f2(r.medianLeverage, 1)}x` },
  { key: 'slCoverage', label: 'Stops', fmt: (r) => pct(r.slCoverage, 0) },
  { key: 'assetMix', label: 'Asset mix', fmt: (r) => mixBar(r.assetMix), sort: (r) => r.tradfiShare },
  ...(withFailed ? [{ key: 'failed', label: 'Failed gates', l: true, cls: () => 'wrap', fmt: (r) => r.failed.length ? r.failed.map((f) => `<span class="chip short" title="${esc(META.gates[f]?.label || f)}">${esc(META.gates[f]?.short || f)}</span>`).join('') : '<span class="chip long">passes all</span>', sort: (r) => -r.failed.length }] : []),
];

async function renderFinalists(rank) {
  const el = $('#tab-finalists');
  const max = Math.max(...rank.funnel.map((f) => f.remaining), 1);
  let lastLayer = null;
  const nearMiss = rank.rows.filter((r) => !r.tier && (r.failedExtended || r.failed).length === 1);
  el.innerHTML = `${pageHead({ label: 'all-asset radar', title: 'Every asset, <em>from the leaderboard</em>',
      back: true, lede: `The original radar: the top ${CONFIG.universe.deepScanCount} leaderboard wallets by return and size, any asset (mostly crypto). For stocks, use Traders.`,
      actions: `<button class="btn" id="cryptoscan" ${STATUS?.running ? 'disabled' : ''}>Run all-asset scan</button>` })}
    <div class="grid cols-2">
      <div class="card funnel"><h3 style="margin-top:0">Filter funnel</h3>${rank.funnel.map((f) => {
        const head = f.layer !== lastLayer ? `<div class="layer">${esc(f.layer)}</div>` : '';
        lastLayer = f.layer;
        return `${head}<div class="row"><span>${esc(f.label)}</span><div class="fb" style="width:${Math.max(0.4, (Math.log10(1 + f.remaining) / Math.log10(1 + max)) * 100)}%"></div><span class="mono" style="text-align:right">${f.remaining.toLocaleString()}</span></div>`;
      }).join('')}<p class="muted" style="font-size:12px">Bar lengths are log-scaled. Gates apply in order; every gate is explained in the Filters tab.</p></div>
      <div class="card"><h3 style="margin-top:0">Finalists</h3>
        <p class="sub" style="margin:0"><b>Core</b>: pass every strict gate (top ${CONFIG.finalists.count}). <b>Extended</b>: pass slightly looser luck, consistency and loss gates but every safety rule (top ${CONFIG.extended.count}); they count ${pct(CONFIG.extended.weight, 0)} in the consensus. Both drive the Signals and Trade feed tabs.</p>
        <div class="grid cols-4" style="margin-top:12px">
          <div class="kpi"><div class="v">${rank.finalists.filter((r) => r.tier === 'core').length} + ${rank.finalists.filter((r) => r.tier === 'extended').length}</div><div class="l">core + extended finalists</div></div>
          <div class="kpi"><div class="v">${usd(rank.finalists.reduce((s, r) => s + (r.accountValue || 0), 0))}</div><div class="l">combined equity</div></div>
          <div class="kpi"><div class="v">${nearMiss.length}</div><div class="l">near misses (fail 1 gate)</div></div>
        </div>
        <div style="margin-top:12px">${legend()}</div>
      </div>
    </div>
    <h2>Finalists</h2><div class="card" id="fin"></div>
    <h2>Near misses ${tip('Failed exactly one gate. Worth a manual look, or a sign a threshold is too strict.')}</h2><div class="card" id="near"></div>`;
  $('#cryptoscan')?.addEventListener('click', async () => { await api('/api/scan/start', { method: 'POST', body: '{}' }); refreshStatus(); });
  table($('#fin'), rank.finalists, walletCols(false), { sortKey: 'score', onClick: (r) => openWallet(r.address), empty: 'No finalists yet. Run a scan, or loosen a gate in the Filters tab.' });
  table($('#near'), nearMiss, walletCols(true), { sortKey: 'score', onClick: (r) => openWallet(r.address) });
}

async function renderWallets(rank) {
  const el = $('#tab-wallets');
  el.innerHTML = `${pageHead({ label: 'wallets', title: 'Every scanned <em>wallet</em>', back: true, lede: 'All deep-scanned wallets and the gates they failed. Paste any address to analyse it.' })}
    <div style="display:flex;gap:8px;margin-bottom:12px"><input id="addr" placeholder="0x… wallet address" style="flex:1;max-width:460px;background:var(--panel2);color:var(--text);border:1px solid var(--line);border-radius:8px;padding:6px 10px;font:inherit"/><button class="btn primary" id="add">Analyse wallet</button><span id="addmsg" class="muted"></span></div>
    <div class="card" id="all"></div>`;
  table($('#all'), rank.rows, walletCols(true), { sortKey: 'score', onClick: (r) => openWallet(r.address) });
  $('#add').onclick = async () => {
    const a = $('#addr').value.trim();
    if (!/^0x[0-9a-fA-F]{40}$/.test(a)) { $('#addmsg').textContent = 'Not a valid address'; return; }
    $('#addmsg').textContent = 'Analysing (can take a minute)…';
    try { await api(`/api/wallet/${a}/scan`, { method: 'POST' }); $('#addmsg').textContent = ''; await loadAll(); openWallet(a.toLowerCase()); }
    catch (e) { $('#addmsg').textContent = e.message; }
  };
}

// ---------- Traders (stocks & ETFs) ----------
// Remember which fold-out boxes are open, so the periodic refresh doesn't snap them shut.
const FOLDS = new Set();
document.addEventListener('toggle', (e) => { const f = e.target.dataset?.fold; if (f) (e.target.open ? FOLDS.add(f) : FOLDS.delete(f)); }, true);
const followBtn = (a) => `<button class="btn follow sm ${FOLLOWS.has(a) ? 'on' : ''}" data-follow="${a}">${FOLLOWS.has(a) ? '★ Following' : '☆ Follow'}</button>`;
const traderCols = (withFailed) => [
  { key: 'follow', label: '', fmt: (r) => followBtn(r.address), sort: (r) => +FOLLOWS.has(r.address) },
  { key: 'address', label: 'Wallet', l: true, fmt: (r) => `<span class="mono">${short(r.address)}</span>${r.name ? ` <span class="muted">${esc(r.name)}</span>` : ''}` },
  { key: 'stPnl', label: 'Stock profit', fmt: (r) => usd(r.stocks?.pnl), cls: (r) => sgn(r.stocks?.pnl), sort: (r) => r.stocks?.pnl },
  { key: 'stShare', label: 'In stocks', fmt: (r) => pct(r.stocks?.share, 0), sort: (r) => r.stocks?.share, tip: 'share of their trading volume in stocks, indices and ETFs' },
  { key: 'stWin', label: 'Win rate', fmt: (r) => pct(r.stocks?.winRate, 0), sort: (r) => r.stocks?.winRate },
  { key: 'stHold', label: 'Typical hold', fmt: (r) => hold(r.stocks?.medianHoldHours ?? r.medianHoldHours), sort: (r) => r.stocks?.medianHoldHours ?? r.medianHoldHours },
  { key: 'stTrades', label: 'Trades', fmt: (r) => r.stocks?.nTrades ?? '–', sort: (r) => r.stocks?.nTrades },
  { key: 'maxDrawdown', label: 'Worst dip', fmt: (r) => pct(r.maxDrawdown, 0), tip: 'largest peak-to-trough drop of their account' },
  { key: 'accountValue', label: 'Account', fmt: (r) => usd(r.accountValue) },
  { key: 'stCoins', label: 'Trades mostly', l: true, cls: () => 'wrap', fmt: (r) => (r.stocks?.topCoins || []).slice(0, 3).map((c) => `<span class="chip">${coinName(c.coin)}</span>`).join(''), sort: (r) => r.stocks?.topCoins?.[0]?.coin },
  ...(withFailed ? [{ key: 'failed', label: 'Missed', l: true, cls: () => 'wrap', fmt: (r) => r.failed.map((f) => `<span class="chip short" title="${esc(META.gates[f]?.why || '')}">${esc(META.gates[f]?.short || f)}</span>`).join(''), sort: (r) => -r.failed.length }] : []),
];

// The search controls, shown on Traders and on Settings. refreshStatus() swaps them when the scan state changes.
function searchInner(id) {
  const busy = STATUS?.running;
  const p = STATUS?.progress;
  if (busy && p.job === 'stocks') {
    const what = p.mode === 'leaderboard' ? 'Checking leaderboard' : p.until ? `Watching, ${Math.max(0, (p.until - Date.now()) / 3600e3).toFixed(1)}h left` : 'Searching';
    return `<span class="muted" title="${esc(p.phase)} ${p.done}/${p.total}">${what} · ${p.done}/${p.total}</span><button class="btn" data-stop>Stop</button>`;
  }
  return `<button class="btn" data-find="${id}" data-kind="leaderboard" ${busy ? 'disabled' : ''} title="Checks every sizeable, profitable leaderboard wallet for stock trading, then analyses the ones that trade stocks. About 1 to 2 hours.">Check leaderboard</button>
    <button class="btn primary" data-find="${id}" data-kind="watch" ${busy ? 'disabled' : ''} title="Checks the leaderboard, then watches every live stock trade for 24 hours and analyses each new wallet it sees. Finds traders who are not on the leaderboard or trade only now and then.">Watch 24 hours</button><span class="muted" data-smsg="${id}" style="font-size:12px"></span>`;
}
const searchControls = (id) => `<div class="search" data-search="${id}">${searchInner(id)}</div>`;
function paintSearch() {
  document.querySelectorAll('[data-search]').forEach((c) => {
    const html = searchInner(c.dataset.search);
    if (c.dataset.last === undefined) { c.dataset.last = html; return; } // first check after render: already current
    if (c.dataset.last === html) return;
    c.innerHTML = html;
    c.dataset.last = html;
    bindSearch(c);
  });
}
function bindSearch(el) {
  el.querySelectorAll('[data-find]').forEach((b) => b.onclick = async () => {
    const id = b.dataset.find;
    b.disabled = true;
    try {
      const r = await api('/api/stocks/scan', { method: 'POST', body: JSON.stringify(b.dataset.kind === 'watch' ? { mode: 'watch', hours: 24 } : { mode: 'leaderboard' }) });
      if (!r.started) el.querySelector(`[data-smsg="${id}"]`).textContent = r.reason;
    } catch (e) { el.querySelector(`[data-smsg="${id}"]`).textContent = e.message; }
    await refreshStatus();
    renderStocks();
    if (activeTab === 'filters') renderFilters();
  });
  el.querySelectorAll('[data-stop]').forEach((b) => b.onclick = async () => { b.disabled = true; await api('/api/scan/stop', { method: 'POST' }); await refreshStatus(); renderStocks(); });
}

let CHECKING = false;
async function renderStocks(st) {
  const el = $('#tab-stocks');
  const s = st || await api('/api/stocks');
  const u = s.universe;
  const max = Math.max(...s.funnel.map((f) => f.remaining), 1);
  let lastLayer = null;
  const sg = CONFIG.stocksGates;
  const stillIn = (id) => s.funnel.find((f) => f.id === id)?.remaining ?? 0;
  // One list: core first, then extended, each by skill score.
  const list = [...s.finalists].sort((a, b) => (a.tier === b.tier ? b.score - a.score : a.tier === 'core' ? -1 : 1));
  const others = s.rows.filter((r) => !r.tier && (r.stocks?.share ?? 0) >= Math.max(0.4, sg.stocks.minShare - 0.2) && r.failed.length <= 2);
  const typed = $('#chkaddr')?.value || '', msg = $('#chkmsg')?.textContent || ''; // survive the periodic refresh
  el.innerHTML = `${pageHead({ label: 'traders', title: 'Stock traders <em>to copy</em>',
      lede: `Hyperliquid wallets that put at least ${pct(sg.stocks.minShare, 0)} of their trading into stocks, indices and ETFs, hold ${hold(sg.style.minMedianHoldHours)} to ${hold(sg.style.maxMedianHoldHours)}, and pass every skill check. Follow the ones you like; their trades show up in Copy.`,
      actions: `<div class="check" title="Paste any wallet address to download its full history and run every check on it. Takes about a minute."><input id="chkaddr" class="inp" placeholder="Check a wallet: 0x…"/><button class="btn" id="chk">Check</button></div>${searchControls('t')}` })}
    <div id="chkmsg" class="muted" style="margin:-14px 0 14px;font-size:13px"></div>
    <div class="card" id="sfin"></div>
    <details class="fold" data-fold="near" ${FOLDS.has('near') ? 'open' : ''}><summary title="Trade mostly stocks but miss 1 or 2 checks. Hover a red chip to see why.">Almost made it <span class="muted">(${others.length})</span></summary><div class="card" id="soth"></div></details>
    <details class="fold" data-fold="how" ${FOLDS.has('how') ? 'open' : ''}><summary title="Traders are found two ways: leaderboard wallets with money on the stock markets, and wallets seen trading stocks live. Each one is then checked on its full history.">How these were picked</summary>
      <div class="stats">
        <div><b>${u.pool.toLocaleString()}</b><span>stock traders found</span></div>
        <div><b>${stillIn('deep').toLocaleString()}</b><span>checked in depth</span></div>
        <div><b>${list.length}</b><span>passed</span></div>
        <div><b>${u.markets.length}</b><span>stock &amp; ETF markets${u.fetchedAt ? `, updated ${ago(u.fetchedAt)}` : ''}</span></div>
      </div>
      <div class="card funnel">${s.funnel.map((f) => {
        const head = f.layer !== lastLayer ? `<div class="layer">${esc(f.layer)}</div>` : '';
        lastLayer = f.layer;
        return `${head}<div class="row"><span>${esc(f.label)}</span><div class="fb" style="width:${Math.max(0.4, (Math.log10(1 + f.remaining) / Math.log10(1 + max)) * 100)}%"></div><span class="mono" style="text-align:right">${f.remaining.toLocaleString()}</span></div>`;
      }).join('')}</div>
    </details>`;
  table($('#sfin'), list, traderCols(false), { sortKey: 'stPnl', onClick: (r) => openWallet(r.address),
    empty: 'No traders pass yet. Press "Find traders" (takes 1 to 2 hours), or loosen the checks in Settings.' });
  table($('#soth'), others, traderCols(true), { sortKey: 'stPnl', onClick: (r) => openWallet(r.address) });
  bindSearch(el);
  $('#chkaddr').value = typed;
  $('#chkmsg').textContent = msg;
  if (CHECKING) $('#chk').disabled = true;
  const check = async () => {
    const a = $('#chkaddr').value.trim();
    if (!/^0x[0-9a-fA-F]{40}$/.test(a)) { $('#chkmsg').textContent = 'That is not a wallet address (0x followed by 40 characters).'; return; }
    $('#chk').disabled = true;
    CHECKING = true;
    $('#chkmsg').textContent = 'Downloading its history and running the checks (about a minute)…';
    try { await api(`/api/wallet/${a}/scan`, { method: 'POST' }); $('#chkmsg').textContent = ''; openWallet(a.toLowerCase()); loadAll(); }
    catch (e) { $('#chkmsg').textContent = e.message; }
    CHECKING = false;
    if ($('#chk')) $('#chk').disabled = false;
  };
  $('#chk').onclick = check;
  $('#chkaddr').onkeydown = (e) => { if (e.key === 'Enter') check(); };
}

// ---------- Trade feed ----------
async function renderFeed() {
  const el = $('#tab-feed');
  const c = await api('/api/consensus');
  el.innerHTML = `<h2>Trade feed</h2><p class="sub">All-asset finalists' fills from the last ${CONFIG.signals.freshHours}h, grouped into trades. Big = at least ${usd(CONFIG.signals.bigTradeUsd)} or ${pct(CONFIG.signals.bigTradeEquityPct, 0)} of the wallet's equity.</p>
    <label class="muted"><input type="checkbox" id="bigonly" checked/> big trades only</label><div class="card" id="feedt" style="margin-top:10px"></div>`;
  const draw = () => {
    const rows = $('#bigonly').checked ? c.events.filter((e) => e.big) : c.events;
    table($('#feedt'), rows, [
      { key: 'time', label: 'When', l: true, fmt: (e) => `${ago(e.time)} <span class="muted">${new Date(e.time).toLocaleString()}</span>` },
      { key: 'address', label: 'Wallet', l: true, fmt: (e) => `<span class="mono">${short(e.address)}</span>` },
      { key: 'coin', label: 'Asset', l: true, fmt: (e) => `<b>${coinName(e.coin)}</b>` },
      { key: 'kind', label: 'Action', fmt: (e) => `${e.kind === 'open' ? (e.flip ? 'Flip to' : 'Open') : 'Close'} ${sideChip(e.side)}` },
      { key: 'notional', label: 'Notional', fmt: (e) => usd(e.notional) },
      { key: 'equityPct', label: '% equity', fmt: (e) => pct(e.equityPct, 0) },
      { key: 'avgPx', label: 'Avg px', fmt: (e) => f2(e.avgPx, 4) },
      { key: 'pnl', label: 'Realized', fmt: (e) => (e.kind === 'close' ? usd(e.pnl) : ''), cls: (e) => sgn(e.pnl) },
      { key: 'score', label: 'Skill', fmt: (e) => f2(e.score, 0) },
    ], { sortKey: 'time', onClick: (e) => openWallet(e.address), empty: 'No trades in the window (or positions not refreshed yet).' });
  };
  $('#bigonly').onchange = draw;
  draw();
}

// ---------- Settings ----------
// The handful of Traders checks people actually change. Each maps to one value in config.stocksGates or stocksScan;
// `to`/`from` convert between the plain unit shown and the stored value.
const PLAIN = [
  { id: 'share', g: 'stocks', k: 'minShare', label: 'Minimum share of trading in stocks & ETFs', slider: true, to: (v) => v / 100, from: (v) => Math.round(v * 100),
    hint: 'Share of the wallet\'s trading volume in single stocks, stock indices (Nasdaq-100, S&P 500) and ETFs. Coins, gold, oil and FX don\'t count.' },
  { id: 'minHold', g: 'style', k: 'minMedianHoldHours', label: 'Shortest typical hold (minutes)', to: (v) => v / 60, from: (v) => Math.round(v * 60), hint: 'Skips scalpers you can\'t follow by hand.' },
  { id: 'maxHold', g: 'style', k: 'maxMedianHoldHours', label: 'Longest typical hold (days)', to: (v) => v * 24, from: (v) => +(v / 24).toFixed(1), hint: 'Skips long-term holders.' },
  { id: 'trades', g: 'stocks', k: 'minTrades', label: 'Minimum stock trades', hint: 'Fewer trades than this is too little to judge.' },
  { id: 'days', g: 'longevity', k: 'minDays', label: 'Minimum track record (days)' },
  { id: 'dd', g: 'drawdown', k: 'maxDrawdown', label: 'Largest account drop allowed (%)', to: (v) => v / 100, from: (v) => Math.round(v * 100) },
  { id: 'lev', g: 'leverage', k: 'maxP90Leverage', label: 'Highest leverage allowed (x)' },
  { id: 'equity', s: 'stocksScan', k: 'minAccountValue', label: 'Smallest account to look at ($)' },
];
const LUCK = [['Strict', 0.5], ['Normal', 0.3], ['Loose', 0.15]];

async function renderFilters() {
  const el = $('#tab-filters');
  const sg = CONFIG.stocksGates;
  const g = CONFIG.gates;
  const plainKeys = new Set(PLAIN.filter((p) => p.g).map((p) => `${p.g}.${p.k}`).concat('luck.minDeflatedSharpe'));
  const val = (p) => { const v = p.g ? sg[p.g][p.k] : CONFIG[p.s][p.k]; return p.from ? p.from(v) : v; };
  const luck = sg.luck.minDeflatedSharpe;
  const layers = {};
  for (const [id, info] of Object.entries(META.gates)) (layers[info.layer] ||= []).push([id, info]);
  const labels = { minTrades: 'min trades', minActiveDays: 'min active days', minDays: 'min days', maxDaysSinceLastTrade: 'max days since last trade', minMedianHoldHours: 'min median hold (h)', maxMedianHoldHours: 'max median hold (h)', maxTradesPerDay: 'max trades/day', minVolume: 'min volume $', minMedianTradeNotional: 'min median trade $', maxMemeShare: 'max meme share (0-1)', minStopCoverage: 'min stop coverage (0-1)', minSaneStopShare: 'min sane-stop share (0-1)', minEvaluatedTrades: 'min trades with order history', worstTradeFloor: 'worst trade floor (-0.15 = -15%)', p5TradeFloor: 'worst-5% trade floor', requirePositiveExTop1Pct: 'profitable without top 1% trades', requireBothHalvesPositive: 'both halves profitable', maxFillsPerDay: 'max fills/day', minCounterpartyValue: 'min counterparty value $', minDeflatedSharpe: 'min deflated Sharpe (0-1)', minPsr: 'min PSR vs 0 (0-1)', minPositiveMonthShare: 'min positive months (0-1)', minPositiveWeekShare: 'min positive weeks (0-1)', maxDrawdown: 'max drawdown (0-1)', maxTopTradeShare: 'max best-trade share (0-1)', minProfitFactor: 'min profit factor', maxP90Leverage: 'max p90 leverage', maxCurrentLeverage: 'max current leverage', maxLiquidations: 'max liquidations', minOpenPnlPct: 'min open PnL (-0.25 = -25%)', softOpenPnlPct: 'open loss checked vs history below (-0.1 = -10%)', maxOpenVsWorstTrade: 'max open loss vs worst closed trade (x)', minWorstOpenLoss: 'worst open loss ever (-0.25 = -25%)', maxMtmDrawdown: 'max drawdown incl. open PnL (0-1)', minWorstMae: 'worst trade underwater (-0.25 = -25%)', maxRescuedBags: 'max losers ridden back to even', deepLossPct: 'deep loser threshold (0.1 = 10% of equity)', maxLoserHoldRatio: 'max loser/winner hold ratio', minPriceCoverage: 'min price coverage to judge (0-1)', minShare: 'min stocks share of volume (0-1)', requireProfit: 'stocks book must be profitable', sampleMinutes: 'minutes of live trades per round', minMarketVolume: 'min market daily volume $', maxCandidates: 'max wallets screened per round', minAccountValue: 'min equity $', minAllTimePnl: 'min all-time PnL $', maxMonthlyTurnover: 'max monthly turnover (x equity)', maxAgeHours: 're-check wallets after (h)' };
  // One card per gate group; `attr` says which gate set the inputs belong to, `skip` hides keys shown above.
  const gateCards = (gs, attr, skip = new Set()) => Object.entries(layers).map(([layer, list]) => `<div class="card"><h3 style="margin-top:0">${esc(layer)}</h3>${list.filter(([id]) => gs[id]).map(([id, info]) => `
      <div style="margin-bottom:10px"><div class="gh"><span title="${esc(info.why)}">${esc(info.label)}</span><input type="checkbox" ${attr}="${id}" data-k="enabled" ${gs[id].enabled ? 'checked' : ''}/></div>
      ${Object.entries(gs[id]).filter(([k]) => k !== 'enabled' && !skip.has(`${id}.${k}`)).map(([k, v]) => `<label>${esc(labels[k] || k)} ${typeof v === 'boolean' ? `<input type="checkbox" ${attr}="${id}" data-k="${k}" ${v ? 'checked' : ''}/>` : `<input type="number" step="any" ${attr}="${id}" data-k="${k}" value="${v}"/>`}</label>`).join('')}</div>`).join('')}</div>`).join('');
  const shareP = PLAIN[0];
  el.innerHTML = `${pageHead({ label: 'settings', title: 'Settings', lede: 'Changes apply right away: the Traders list is re-checked from saved data, no new search needed. Find traders runs a new search for wallets.', actions: searchControls('s') })}
    <div class="card plain">
      <h3 style="margin-top:0">Which traders count ${tip('Changes apply right away to the Traders list. No new search needed.')}</h3>
      <div class="slider">
        <div class="gh" title="${esc(shareP.hint)}"><span>${shareP.label} ${tip(shareP.hint)}</span><b id="shareout">${val(shareP)}%</b></div>
        <input type="range" min="10" max="100" step="5" value="${val(shareP)}" data-p="share" title="${esc(shareP.hint)}"/>
      </div>
      <div class="pgrid">${PLAIN.slice(1).map((p) => `<label title="${esc(p.hint || '')}"><span>${p.label}</span><input type="number" step="any" min="0" data-p="${p.id}" value="${val(p)}"/></label>`).join('')}
        <label title="How sure we must be that their results aren't luck. Strict is the default."><span>Luck check</span><select data-p="luck">${LUCK.map(([n, v]) => `<option value="${v}" ${v === luck ? 'selected' : ''}>${n}</option>`).join('')}${LUCK.some(([, v]) => v === luck) ? '' : `<option value="${luck}" selected>Custom (${luck})</option>`}</select></label>
      </div>
      <div id="savemsg" class="muted" style="margin-top:14px;font-size:13px"></div>
    </div>
    <div class="card plain" style="margin-top:16px;display:flex;justify-content:space-between;align-items:center;gap:12px;flex-wrap:wrap">
      <span>Following <b id="nfollow">${FOLLOWS.size}</b> wallet${FOLLOWS.size === 1 ? '' : 's'}</span>
      <button class="btn" id="unfall" ${FOLLOWS.size ? '' : 'disabled'} title="Stops following every wallet. Copy will be empty until you follow some again.">Unfollow all</button>
    </div>

    <details class="fold" data-fold="adv" ${FOLDS.has('adv') ? 'open' : ''}><summary title="Every check behind the Traders list, the search settings, and the older all-asset radar.">Advanced</summary>
      <p><button class="btn sm" id="reset">Reset everything to defaults</button></p>
      <details class="fold" data-fold="advgates" ${FOLDS.has('advgates') ? 'open' : ''}><summary>All Traders checks</summary><div class="cfg">${gateCards(sg, 'data-sg', plainKeys)}</div></details>
      <details class="fold" data-fold="advsearch" ${FOLDS.has('advsearch') ? 'open' : ''}><summary>Search and Copy page</summary><div class="cfg">
        <div class="card"><h3 style="margin-top:0">Trader search</h3>${Object.entries(CONFIG.stocksScan).filter(([k]) => k !== 'minAccountValue').map(([k, v]) => `<label>${esc(labels[k] || k)} <input type="number" step="any" data-s="stocksScan" data-k="${k}" value="${v}"/></label>`).join('')}</div>
        <div class="card"><h3 style="margin-top:0">Copy page</h3>${Object.entries(CONFIG.signals).map(([k, v]) => `<label>${esc(k)} <input type="number" step="any" data-s="signals" data-k="${k}" value="${v}"/></label>`).join('')}
          ${Object.entries(CONFIG.scan).map(([k, v]) => `<label>${esc(k)} <input type="number" step="any" data-s="scan" data-k="${k}" value="${v}"/></label>`).join('')}</div>
      </div></details>
      <details class="fold" data-fold="advradar" ${FOLDS.has('advradar') ? 'open' : ''}><summary title="The original leaderboard radar for any asset, crypto included. Kept separate from Traders.">All-asset radar</summary>
        <p><a href="#radar">Open the all-asset radar</a> · <a href="#wallets">Every scanned wallet</a></p>
        <div class="cfg">${gateCards(g, 'data-g')}
          <div class="card"><h3 style="margin-top:0">Universe & finalists</h3>
          ${Object.entries(CONFIG.universe).map(([k, v]) => `<label>${esc(k)} ${typeof v === 'boolean' ? `<input type="checkbox" data-s="universe" data-k="${k}" ${v ? 'checked' : ''}/>` : `<input type="number" step="any" data-s="universe" data-k="${k}" value="${v}"/>`}</label>`).join('')}
          <label>finalists count <input type="number" data-s="finalists" data-k="count" value="${CONFIG.finalists.count}"/></label>
          <label>N trials override (0 = auto) <input type="number" data-s="root" data-k="nTrialsOverride" value="${CONFIG.nTrialsOverride}"/></label></div>
        </div></details>
      <details class="fold" data-fold="advhow" ${FOLDS.has('advhow') ? 'open' : ''}><summary>How the checks work</summary><div class="method">
        <p>Plenty of wallets look great by pure chance, the same way some coin-flippers throw 10 heads in a row. So no single number is trusted. Each wallet's full trade history is downloaded and has to pass every check: enough trades over enough time, still active, a holding style you can follow, real money behind it, a statistical luck test that accounts for how many wallets were compared (deflated Sharpe ratio), profit spread over many months and trades, controlled losses, sane leverage, and no hidden losing positions. The ones left are ranked by a skill score. Full write-up: <code>docs/FILTERS.md</code>.</p>
        <p><b>Skill score</b> (0-100): ${Object.entries(META.weights).map(([k, w]) => `${k} ${Math.round(w * 100)}%`).join(' · ')}.</p>
      </div></details>
    </details>`;
  const save = async () => {
    const over = { gates: {}, stocksGates: {}, universe: {}, finalists: {}, signals: {}, scan: {}, stocksScan: {} };
    el.querySelectorAll('[data-g]').forEach((i) => { (over.gates[i.dataset.g] ||= {})[i.dataset.k] = i.type === 'checkbox' ? i.checked : Number(i.value); });
    el.querySelectorAll('[data-sg]').forEach((i) => { (over.stocksGates[i.dataset.sg] ||= {})[i.dataset.k] = i.type === 'checkbox' ? i.checked : Number(i.value); });
    el.querySelectorAll('[data-s]').forEach((i) => { const v = i.type === 'checkbox' ? i.checked : Number(i.value); if (i.dataset.s === 'root') over[i.dataset.k] = v; else over[i.dataset.s][i.dataset.k] = v; });
    for (const p of PLAIN) {
      const n = Number(el.querySelector(`[data-p="${p.id}"]`).value);
      if (!Number.isFinite(n)) continue;
      const v = p.to ? p.to(n) : n;
      if (p.g) (over.stocksGates[p.g] ||= {})[p.k] = v; else over[p.s][p.k] = v;
    }
    (over.stocksGates.luck ||= {}).minDeflatedSharpe = Number(el.querySelector('[data-p="luck"]').value);
    $('#savemsg').textContent = 'Saving…';
    CONFIG = await api('/api/config', { method: 'POST', body: JSON.stringify(over) });
    const st = await api('/api/stocks');
    $('#savemsg').innerHTML = `Saved. <b>${st.finalists.length}</b> trader${st.finalists.length === 1 ? '' : 's'} pass now (<a href="#stocks">see the list</a>).`;
    renderStocks(st);
  };
  el.querySelectorAll('input, select').forEach((i) => { if (!i.dataset.watch) i.addEventListener('change', save); });
  const slider = el.querySelector('[data-p="share"]');
  slider.addEventListener('input', () => { $('#shareout').textContent = `${slider.value}%`; });
  // Two clicks, so a stray click can't wipe the list.
  $('#unfall').onclick = async (e) => {
    const b = e.currentTarget;
    if (!b.dataset.armed) { b.dataset.armed = '1'; b.textContent = `Click again to unfollow ${FOLLOWS.size}`; b.classList.add('danger'); setTimeout(() => { if (b.isConnected) { delete b.dataset.armed; b.textContent = 'Unfollow all'; b.classList.remove('danger'); } }, 4000); return; }
    await setFollow([...FOLLOWS], false);
    renderFilters();
  };
  $('#reset').onclick = async () => { CONFIG = await api('/api/config/reset', { method: 'POST' }); renderFilters(); loadAll(); };
  bindSearch(el);
}

// ---------- Wallet drawer ----------
async function openWallet(addr) {
  const d = $('#drawer');
  d.classList.remove('hidden');
  const body = $('#drawer-body');
  body.innerHTML = '<div class="muted">Loading…</div>';
  let w;
  try { w = await api(`/api/wallet/${addr}`); } catch (e) {
    body.innerHTML = `<h2 class="mono">${esc(addr)}</h2><div style="margin-bottom:10px"><button class="btn follow" data-follow="${esc(addr)}">${FOLLOWS.has(addr) ? '★ Following' : '☆ Follow'}</button></div><div class="empty">${esc(e.message)}${FOLLOWS.has(addr) ? '. "Re-analyse & refresh followed" on the Signals tab will analyse it.' : ''}</div>`;
    paintStars();
    return;
  }
  const m = w.metrics;
  const comp = w.components;
  body.innerHTML = `
    <h2 style="margin-right:40px"><span class="mono">${esc(m.address)}</span> ${w.meta?.displayName ? `<span class="muted">${esc(w.meta.displayName)}</span>` : ''}</h2>
    <div style="margin:-4px 0 10px"><button class="btn follow" data-follow="${m.address}">${FOLLOWS.has(m.address) ? '★ Following' : '☆ Follow'}</button></div>
    <div class="muted" style="margin:-6px 0 12px">${w.failed.length ? `<span class="neg">misses ${w.failed.length} check${w.failed.length > 1 ? 's' : ''}</span> (see Gates below)` : w.tier ? '<span class="pos">passes every check</span>' : 'passes every check but ranks outside the list'} ·
      <a href="https://app.hyperliquid.xyz/explorer/address/${m.address}" target="_blank" rel="noopener">HL explorer</a> ·
      <a href="https://hypurrscan.io/address/${m.address}" target="_blank" rel="noopener">Hypurrscan</a> · scanned ${ago(w.scannedAt)}</div>
    <div class="grid cols-4">
      <div class="card kpi"><div class="v">${f2(w.score, 0)}</div><div class="l">skill score</div></div>
      <div class="card kpi"><div class="v">${usd(m.accountValue)}</div><div class="l">equity</div></div>
      <div class="card kpi"><div class="v ${sgn(m.totalPnl)}">${usd(m.totalPnl)}</div><div class="l">realized PnL (${Math.round(m.spanDays)}d)</div></div>
      <div class="card kpi"><div class="v">${f2(m.annSharpe)}</div><div class="l">Sharpe (luck benchmark ${f2(m.luckBenchmarkAnnSharpe)})</div></div>
    </div>
    <h3>Equity index (realized, deposit-neutral) vs account value</h3>
    <div class="card">${lineChart([{ pts: w.series.days.map((t, i) => [t, w.series.curve[i]]), color: '#8f7bff' }], { fmtY: (v) => pct(v - 1, 0), baseline: 1 })}
      ${lineChart([{ pts: w.series.accountValue, color: '#4fd8ff', width: 1.5 }], { h: 120, fmtY: (v) => usd(v) })}</div>
    <h3>Monthly returns</h3><div class="card">${barChart(w.series.monthly.map((x) => ({ label: x.month.slice(2), v: x.ret })))}</div>
    <div class="grid cols-2">
      <div><h3>Gates</h3><div class="card">${w.gates.map((g) => `<div class="gate"><span class="${!g.enabled ? 'off' : g.pass ? 'ok' : 'bad'}">${!g.enabled ? '○' : g.pass ? '✓' : '✗'}</span><div><b>${esc(g.label)}</b> <span class="muted" style="font-size:11px">${esc(g.layer)}</span><div class="d">${esc(g.detail)}${g.note ? ` · <span class="warn">${esc(g.note)}</span>` : ''}</div></div></div>`).join('')}</div></div>
      <div><h3>Skill score parts</h3><div class="card">${Object.entries(comp).map(([k, v]) => `<div style="display:grid;grid-template-columns:120px 1fr 40px;gap:8px;align-items:center;padding:3px 0"><span class="muted">${esc(k)}</span><div class="bar"><i style="left:0;width:${v * 100}%;background:var(--accent)"></i></div><span class="mono">${Math.round(v * 100)}</span></div>`).join('')}
        <p class="muted" style="font-size:12px">Weights: ${Object.entries(META.weights).map(([k, x]) => `${k} ${Math.round(x * 100)}%`).join(', ')}</p></div>
        <h3>Asset mix (by volume)</h3><div class="card">${Object.entries(m.assetMix).sort((a, b) => b[1] - a[1]).map(([k, v]) => `<div style="display:grid;grid-template-columns:130px 1fr 50px;gap:8px;align-items:center;padding:2px 0"><span class="muted">${esc(META.classes[k]?.label || k)}</span><div class="bar"><i style="left:0;width:${v * 100}%;background:${CLASS_COLORS[k]}"></i></div><span class="mono">${pct(v, 0)}</span></div>`).join('')}
        <div style="margin-top:8px">${m.topCoins.map((c) => `<span class="chip">${coinName(c.coin)} ${pct(c.share, 0)} <span class="${sgn(c.pnl)}">${usd(c.pnl)}</span></span>`).join(' ')}</div></div>
      </div>
    </div>
    ${m.stocks && m.stocks.share > 0 ? `<h3>Stocks &amp; ETFs</h3>
    <div class="card"><div class="grid cols-4">${[
      ['Share of volume', pct(m.stocks.share, 0)], ['Stocks PnL', `<span class="${sgn(m.stocks.pnl)}">${usd(m.stocks.pnl)}</span>${isNum(m.stocks.pnlShare) ? ` <span class="muted">(${pct(m.stocks.pnlShare, 0)} of total)</span>` : ''}`],
      ['Stock trades', m.stocks.nTrades], ['Median stock hold', hold(m.stocks.medianHoldHours)],
      ['Stock win rate', pct(m.stocks.winRate, 0)], ['Stock profit factor', f2(m.stocks.profitFactor)], ['Stock return (sum, % equity)', pct(m.stocks.returnPct, 1)], ['p90 stock hold', hold(m.stocks.p90HoldHours)],
    ].map(([l, v]) => `<div class="kpi"><div class="l">${l}</div><div style="font-weight:600">${v}</div></div>`).join('')}</div>
      <div style="margin-top:8px">${(m.stocks.topCoins || []).map((c) => `<span class="chip">${coinName(c.coin)} ${pct(c.share, 0)}</span>`).join(' ')}</div></div>` : ''}
    <h3>Key stats</h3>
    <div class="card"><div class="grid cols-4">${[
      ['Trades', m.nTrades], ['Active days', m.activeDays], ['Median hold', hold(m.medianHoldHours)], ['Trades/day', f2(m.tradesPerDay, 1)],
      ['Win rate', pct(m.winRate)], ['Payoff ratio', f2(m.payoffRatio)], ['Profit factor', f2(m.profitFactor)], ['Expectancy/trade', pct(m.expectancyPct, 2)],
      ['Sortino', f2(m.annSortino)], ['PSR (vs 0)', f2(m.psr)], ['DSR daily', f2(m.dsr)], ['DSR per-trade', f2(m.tradeDsr)],
      ['Max drawdown', pct(m.maxDrawdown)], ['+ Months', `${pct(m.positiveMonthShare, 0)} of ${m.nMonths}`], ['Sharpe 1st / 2nd half', `${f2(m.sharpeFirstHalf)} / ${f2(m.sharpeSecondHalf)}`], ['Best trade share', pct(m.topTradeShare)],
      ['Median leverage', `${f2(m.medianLeverage, 1)}x`], ['p90 leverage', `${f2(m.p90Leverage, 1)}x`], ['Current leverage', `${f2(m.currentLeverage, 1)}x`], ['Liquidations (material / all)', `${m.materialLiquidations ?? '–'} / ${m.liquidations}`],
      ['Stops used', `${pct(m.tpsl.slCoverage, 0)} of ${m.tpsl.evaluated}`], ['Median stop dist', pct(m.tpsl.medianStopPct, 2)], ['Take-profits', pct(m.tpsl.tpCoverage, 0)], ['Median R:R', f2(m.tpsl.medianRR)],
      ['Volume', usd(m.volume)], ['Maker share', pct(m.makerShare, 0)], ['Worst trade', pct(m.worstTradePct)], ['Open PnL', pct(m.openPnlPct)],
    ].map(([l, v]) => `<div class="kpi"><div class="l">${l}</div><div style="font-weight:600">${v}</div></div>`).join('')}</div></div>
    <h3>Bag holding check (positions replayed against hourly prices)</h3>
    <div class="card">${m.mtm ? `<div class="grid cols-4">${[
      ['Drawdown incl. open PnL', `${pct(m.mtm.mtmMaxDrawdown)} <span class="muted">(realized ${pct(m.maxDrawdown)})</span>`],
      ['Worst open loss ever', pct(m.mtm.worstOpenLossPct)],
      ['Worst trade underwater', `${pct(m.mtm.worstMaePct)} <span class="muted">(closed at worst ${pct(m.mtm.worstRealizedPct)})</span>`],
      ['Losers ridden back to even', `${m.mtm.rescuedBags} of ${m.mtm.bagTrades} deep losers`],
      ['Loser vs winner hold', m.mtm.loserHoldRatio === null ? 'n/a' : `${f2(m.mtm.loserHoldRatio, 1)}x <span class="muted">(${hold(m.mtm.loserHoldHours)} vs ${hold(m.mtm.winnerHoldHours)})</span>`],
      ['Time with 10%+ open loss', pct(m.mtm.deepOpenLossShare, 1)],
      ['Time below equity peak', pct(m.mtm.mtmUnderwaterShare, 0)],
      ['Price coverage', pct(m.mtm.priceCoverage, 0)],
    ].map(([l, v]) => `<div class="kpi"><div class="l">${l}</div><div style="font-weight:600">${v}</div></div>`).join('')}</div>
      <div id="dbag" style="margin-top:10px"></div>` : '<div class="muted">No price history for this wallet yet. Re-run the scan to compute it.</div>'}</div>
    <h3>Open positions</h3><div class="card" id="dpos"></div>
    <h3>Funding & flows</h3><div class="card">
      <div class="grid cols-4">
        <div class="kpi"><div class="l">Bridge deposits</div><div>${usd(m.flows.bridgeIn)}</div></div>
        <div class="kpi"><div class="l">Bridge withdrawals</div><div>${usd(m.flows.bridgeOut)}</div></div>
        <div class="kpi"><div class="l">Transfers in / out</div><div>${usd(m.flows.transfersIn)} / ${usd(m.flows.transfersOut)}</div></div>
        <div class="kpi"><div class="l">Pro signals</div><div>${m.pro?.isVault ? 'vault · ' : ''}${m.pro?.subAccounts || 0} sub-accounts · ${m.pro?.apiAgents || 0} API agents</div></div>
      </div>
      <div id="dcp" style="margin-top:10px"></div></div>
    <h3>Recent trades</h3><div class="card" id="dtr"></div>`;
  if (m.mtm) table($('#dbag'), m.mtm.worstTrades || [], [
    { key: 'openTime', label: 'Opened', l: true, fmt: (t) => new Date(t.openTime).toLocaleString() },
    { key: 'coin', label: 'Asset', l: true, fmt: (t) => `<b>${coinName(t.coin)}</b>` },
    { key: 'side', label: 'Side', fmt: (t) => sideChip(t.side) },
    { key: 'holdHours', label: 'Held', fmt: (t) => hold(t.holdHours) + (t.isOpen ? ' (open)' : '') },
    { key: 'maePct', label: 'Worst point', fmt: (t) => pct(t.maePct), cls: () => 'neg' },
    { key: 'netPnlPct', label: 'Closed at', fmt: (t) => (t.isOpen ? '<span class="muted">still open</span>' : pct(t.netPnlPct)), cls: (t) => sgn(t.netPnlPct) },
  ], { sortKey: 'maePct', desc: false, empty: 'No trades went underwater.' });
  table($('#dpos'), w.live || [], [
    { key: 'coin', label: 'Asset', l: true, fmt: (p) => `<b>${coinName(p.coin)}</b>` },
    { key: 'side', label: 'Side', fmt: (p) => sideChip(p.side) },
    { key: 'notional', label: 'Notional', fmt: (p) => usd(p.notional) },
    { key: 'entryPx', label: 'Entry', fmt: (p) => f2(p.entryPx, 4) },
    { key: 'markPx', label: 'Mark', fmt: (p) => f2(p.markPx, 4) },
    { key: 'uPnl', label: 'Open PnL', fmt: (p) => usd(p.uPnl), cls: (p) => sgn(p.uPnl) },
    { key: 'leverage', label: 'Lev', fmt: (p) => `${p.leverage}x ${esc(p.leverageType || '')}` },
    { key: 'liqPx', label: 'Liq px', fmt: (p) => f2(p.liqPx, 4) },
  ], { sortKey: 'notional', empty: 'No open positions.' });
  table($('#dcp'), m.flows.counterparties || [], [
    { key: 'address', label: 'Counterparty', l: true, fmt: (c) => `<span class="mono">${esc(c.address)}</span>` },
    { key: 'inUsd', label: 'Sent to wallet', fmt: (c) => usd(c.inUsd) },
    { key: 'outUsd', label: 'Received from wallet', fmt: (c) => usd(c.outUsd) },
    { key: 'value', label: 'Their HL balance', fmt: (c) => (c.value === undefined ? '<span class="muted">not checked</span>' : usd(c.value)) },
  ], { sortKey: 'inUsd', empty: 'No on-Hyperliquid transfers; funds came via the bridge.' });
  table($('#dtr'), [...w.trades].reverse(), [
    { key: 'openTime', label: 'Opened', l: true, fmt: (t) => new Date(t.openTime).toLocaleString() },
    { key: 'coin', label: 'Asset', l: true, fmt: (t) => `<b>${coinName(t.coin)}</b>` },
    { key: 'side', label: 'Side', fmt: (t) => sideChip(t.side) },
    { key: 'holdMs', label: 'Held', fmt: (t) => (t.isOpen ? '<span class="warn">open</span>' : hold((t.closeTime - t.openTime) / 3600e3)), sort: (t) => (t.closeTime || Date.now()) - t.openTime },
    { key: 'maxNotional', label: 'Max size', fmt: (t) => usd(t.maxNotional) },
    { key: 'leverage', label: 'x Equity', fmt: (t) => `${f2(t.leverage, 1)}x` },
    { key: 'entryPx', label: 'Entry', fmt: (t) => f2(t.entryPx, 4) },
    { key: 'exitPx', label: 'Exit', fmt: (t) => f2(t.exitPx, 4) },
    { key: 'netPnl', label: 'Net PnL', fmt: (t) => `${usd(t.netPnl)}${t.liquidated ? ' <span class="chip short">liq</span>' : ''}`, cls: (t) => sgn(t.netPnl) },
    { key: 'retPct', label: '% equity', fmt: (t) => pct(t.retPct, 2), cls: (t) => sgn(t.retPct) },
  ], { sortKey: 'openTime' });
  paintStars();
}
$('#drawer-close').onclick = () => $('#drawer').classList.add('hidden');
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') $('#drawer').classList.add('hidden'); });
// Clicking anywhere outside the wallet panel closes it (a click on another wallet row opens that one instead).
document.addEventListener('click', (e) => {
  const d = $('#drawer');
  if (d.classList.contains('hidden') || d.contains(e.target) || e.target.closest('tr.click, [data-w]')) return;
  d.classList.add('hidden');
});

// ---------- tabs & boot ----------
const TAB_ALIAS = { finalists: 'radar', feed: 'radar', copy: 'signals', traders: 'stocks', settings: 'filters' };
let activeTab = TAB_ALIAS[location.hash.slice(1)] || location.hash.slice(1) || 'stocks';
if (!document.getElementById(`tab-${activeTab}`)?.classList.contains('tab')) activeTab = 'stocks';
function showTab(t) {
  activeTab = t;
  document.querySelectorAll('#tabs button').forEach((b) => b.classList.toggle('active', b.dataset.tab === t));
  document.querySelectorAll('.tab').forEach((s) => s.classList.toggle('active', s.id === `tab-${t}`));
  history.replaceState(null, '', `#${t}`);
}
document.querySelectorAll('#tabs button').forEach((b) => b.onclick = () => { showTab(b.dataset.tab); if (b.dataset.tab === 'filters') renderFilters(); });
window.addEventListener('hashchange', () => { const t = TAB_ALIAS[location.hash.slice(1)] || location.hash.slice(1); if (t && t !== activeTab && $(`#tab-${t}`)) { showTab(t); if (t === 'filters') renderFilters(); } });

async function loadAll() {
  const [rank, sig, st] = await Promise.all([api('/api/ranking'), api('/api/signals'), api('/api/stocks')]);
  FOLLOWS = new Set(sig.followed.map((w) => w.address));
  await Promise.all([renderSignals(sig), renderFinalists(rank), renderStocks(st), renderWallets(rank), renderFeed()]);
}

(async function boot() {
  [META, CONFIG] = await Promise.all([api('/api/meta'), api('/api/config')]);
  showTab(activeTab);
  await refreshStatus();
  await loadAll();
  renderFilters();
  startLive();
  let wasRunning = false;
  let lastLoad = Date.now();
  setInterval(async () => {
    const s = await refreshStatus().catch(() => null);
    if (!s) return;
    // While scanning, refresh the tables every so often so finalists appear as they're found.
    if (s.running && Date.now() - lastLoad > 60e3) { lastLoad = Date.now(); loadAll(); }
    if (wasRunning && !s.running) loadAll();
    wasRunning = s.running;
  }, 5000);
  setInterval(() => { if (!document.hidden) loadAll(); }, 120000);
})();
