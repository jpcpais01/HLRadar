// Real-time fills of followed wallets.
// Hyperliquid's websocket pushes each fill of a subscribed wallet the moment it happens (all dexes, stocks included).
// HL allows at most 10 distinct users across user-specific subscriptions per IP, so the first 10 followed wallets
// stream; any beyond that are polled with userFillsByTime every few seconds. Each new fill goes straight to the
// browsers (server-sent events), then the wallet's positions are re-read from the REST API.
import { classify } from './assets.js';

const WS_URL = process.env.HL_WS_URL || 'wss://api.hyperliquid.xyz/ws';
export const WS_MAX_USERS = 10;
const POLL_MS = 4000;
const POSITIONS_DEBOUNCE_MS = 1200;

export class LiveStream {
  constructor(scanner) {
    this.scanner = scanner;
    this.clients = new Set();
    this.ws = null;
    this.subscribed = new Set();
    this.seen = new Set();
    this.connected = false;
    this.backoff = 1000;
    this.pending = new Map();
    this.pollFrom = {};
    this.lastFillAt = null;
  }

  start() {
    if (typeof WebSocket === 'undefined') { console.error('live stream: no WebSocket in this Node version, polling only'); }
    else this.connect();
    setInterval(() => this.ping(), 45000);
    setInterval(() => this.poll().catch(() => {}), POLL_MS);
  }

  followed() { return Object.keys(this.scanner.follows); }
  streamed() { return this.followed().slice(0, WS_MAX_USERS); }
  status() { return { connected: this.connected, streamed: this.streamed().length, polled: Math.max(0, this.followed().length - WS_MAX_USERS), lastFillAt: this.lastFillAt }; }

  connect() {
    const ws = new WebSocket(WS_URL);
    this.ws = ws;
    this.subscribed = new Set();
    ws.onopen = () => { this.connected = true; this.backoff = 1000; this.sync(); this.broadcast('status', this.status()); };
    ws.onmessage = (m) => {
      let d;
      try { d = JSON.parse(m.data); } catch { return; }
      if (d.channel !== 'userFills' || !d.data) return;
      const fills = d.data.fills || [];
      // The first message per subscription is a snapshot of past fills: remember them, don't announce them.
      if (d.data.isSnapshot) { for (const f of fills) this.seen.add(key(f)); return; }
      this.onFills(String(d.data.user).toLowerCase(), fills);
    };
    ws.onclose = () => {
      this.connected = false;
      this.broadcast('status', this.status());
      setTimeout(() => this.connect(), this.backoff);
      this.backoff = Math.min(this.backoff * 2, 30000);
    };
    ws.onerror = () => { /* onclose follows and reconnects */ };
  }

  // Match subscriptions to the current follow list. Call after follows change.
  sync() {
    if (!this.connected) return;
    const want = new Set(this.streamed());
    for (const a of this.subscribed) if (!want.has(a)) this.send('unsubscribe', a);
    for (const a of want) if (!this.subscribed.has(a)) this.send('subscribe', a);
    this.subscribed = want;
    this.broadcast('status', this.status());
  }

  send(method, user) {
    try { this.ws.send(JSON.stringify({ method, subscription: { type: 'userFills', user, aggregateByTime: true } })); } catch { /* reconnect resubscribes */ }
  }

  ping() { if (this.connected) try { this.ws.send(JSON.stringify({ method: 'ping' })); } catch { /* ignore */ } }

  // Wallets past the websocket limit: ask for fills since the last check.
  async poll() {
    const extra = this.followed().slice(WS_MAX_USERS);
    for (const a of extra) {
      const from = this.pollFrom[a] ?? Date.now() - 60e3;
      const fills = await this.scanner.hl.info({ type: 'userFillsByTime', user: a, startTime: from, aggregateByTime: true }).catch(() => null);
      if (!Array.isArray(fills)) continue;
      if (this.pollFrom[a] === undefined) for (const f of fills) this.seen.add(key(f));
      else this.onFills(a, fills);
      this.pollFrom[a] = Math.max(from, ...fills.map((f) => f.time + 1));
    }
  }

  onFills(addr, fills) {
    const fresh = fills.filter((f) => !this.seen.has(key(f)));
    if (!fresh.length) return;
    for (const f of fresh) this.seen.add(key(f));
    const live = this.scanner.live;
    live.fills[addr] = [...(live.fills[addr] || []), ...fresh].sort((a, b) => a.time - b.time);
    this.lastFillAt = Date.now();
    for (const f of fresh) this.broadcast('fill', { address: addr, coin: f.coin, cls: classify(f.coin), dir: f.dir, side: f.side, px: Number(f.px), sz: Number(f.sz), notional: Number(f.px) * Number(f.sz), closedPnl: Number(f.closedPnl), time: f.time, receivedAt: Date.now() });
    // Positions change with the fill: re-read them once the burst of partial fills settles.
    clearTimeout(this.pending.get(addr));
    this.pending.set(addr, setTimeout(async () => {
      this.pending.delete(addr);
      const since = Date.now() - this.scanner.config.signals.freshHours * 3600e3;
      try { await this.scanner.fetchLive(addr, since); for (const f of live.fills[addr] || []) this.seen.add(key(f)); } catch { /* the 2-minute refresh catches up */ }
      this.broadcast('positions', { address: addr });
    }, POSITIONS_DEBOUNCE_MS));
  }

  // Server-sent events to the dashboard.
  attach(req, res) {
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive' });
    res.write(`event: status\ndata: ${JSON.stringify(this.status())}\n\n`);
    this.clients.add(res);
    const keep = setInterval(() => res.write(': keep-alive\n\n'), 20000);
    req.on('close', () => { clearInterval(keep); this.clients.delete(res); });
  }

  broadcast(event, data) {
    const msg = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const c of this.clients) c.write(msg);
  }
}

const key = (f) => `${f.hash}|${f.tid}|${f.time}|${f.coin}`;
