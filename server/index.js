// HTTP server: JSON API + static dashboard. No dependencies, Node 18+.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Scanner } from './scanner.js';
import { GATE_INFO, SCORE_WEIGHTS, DEFAULT_CONFIG } from './filters.js';
import { CLASSES } from './assets.js';
import { LiveStream } from './stream.js';
import { testKey, awsDetail } from './s3import.js';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const PORT = Number(process.env.PORT || 8787);
const scanner = new Scanner({ dataDir: process.env.HL_DATA_DIR || path.join(root, 'data') });
const stream = new LiveStream(scanner);

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.json': 'application/json' };

function send(res, code, body) {
  res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body));
}
async function readBody(req) {
  let s = '';
  for await (const chunk of req) s += chunk;
  return s ? JSON.parse(s) : {};
}

// Compact row for tables (full detail comes from /api/wallet/:addr).
function summary(r) {
  const m = r.metrics;
  return {
    address: m.address, entity: r.entity, source: r.meta?.source, name: r.meta?.displayName, score: r.score, failed: r.failed, failedExtended: r.failedExtended, tier: r.tier,
    accountValue: m.accountValue, totalPnl: m.totalPnl, totalReturn: m.totalReturn, annSharpe: m.annSharpe, dsr: m.dsr, tradeDsr: m.tradeDsr,
    maxDrawdown: m.maxDrawdown, nTrades: m.nTrades, winRate: m.winRate, profitFactor: m.profitFactor, medianHoldHours: m.medianHoldHours,
    medianLeverage: m.medianLeverage, assetMix: m.assetMix, tradfiShare: m.tradfiShare, memeShare: m.memeShare, slCoverage: m.tpsl.slCoverage,
    positiveMonthShare: m.positiveMonthShare, volume: m.volume, openPositions: m.openPositions, scannedAt: r.scannedAt,
    stocks: m.stocks && { share: m.stocks.share, pnl: m.stocks.pnl, pnlShare: m.stocks.pnlShare, nTrades: m.stocks.nTrades, winRate: m.stocks.winRate, profitFactor: m.stocks.profitFactor, medianHoldHours: m.stocks.medianHoldHours, topCoins: m.stocks.topCoins },
  };
}

const awsFile = path.join(scanner.dataDir, 'aws.json');
const awsCreds = () => { try { const c = JSON.parse(fs.readFileSync(awsFile, 'utf8')); return c.keyId && c.secret ? c : null; } catch { return null; } };
const clampDays = (d) => Math.max(1, Math.min(30, Math.round(Number(d) || 7)));
// A key in the body is used (and saved for next time once AWS accepts it); an empty body uses the saved one.
function useCreds(b) {
  const keyId = String(b.keyId || '').trim(), secret = String(b.secret || '').trim();
  if (keyId && secret) return { keyId, secret };
  const c = awsCreds();
  if (!c) throw Object.assign(new Error('Paste your AWS access key ID and secret first'), { status: 400 });
  return { keyId: c.keyId, secret: c.secret };
}
const saveCreds = (c) => fs.writeFileSync(awsFile, JSON.stringify(c), { mode: 0o600 });

const routes = {
  'GET /api/status': () => ({
    progress: scanner.progress, running: scanner.running, followed: Object.keys(scanner.follows).length,
    analysed: scanner.analyses.size, nTrials: scanner.nTrials(), liveUpdatedAt: scanner.live.updatedAt, api: scanner.hl.stats, stream: stream.status(),
  }),
  'GET /api/meta': () => ({ gates: GATE_INFO, weights: SCORE_WEIGHTS, classes: CLASSES, defaults: DEFAULT_CONFIG }),
  'GET /api/config': () => scanner.config,
  'POST /api/config': async (req) => scanner.saveConfig(await readBody(req)),
  'POST /api/config/reset': () => scanner.resetConfig(),
  'POST /api/data/reset': () => scanner.resetData(),
  'GET /api/stocks': () => {
    const { rows, finalists, funnel } = scanner.stocksRanking();
    const u = scanner.stocksUniverse || {};
    // Only wallets that actually trade stocks/ETFs are interesting here; the rest of the scanned set is noise.
    const minShow = 0.2;
    const relevant = rows.filter((r) => (r.metrics.stocks?.share ?? 0) >= minShow);
    return {
      nTrials: scanner.stocksTrials(),
      universe: { fetchedAt: u.fetchedAt || null, markets: u.markets || [], sampledTrades: u.sampledTrades || 0, pool: (u.pool || []).length, fromLeaderboard: (u.pool || []).filter((x) => x.lb).length, lastSample: u.lastSample || null,
        screenedOut: Object.values(u.screened || {}).filter((x) => !x.analysed).length },
      funnel: [
        { id: 'pool', label: 'Stock traders found (live trades + leaderboard)', layer: 'Universe', remaining: (u.pool || []).length },
        { id: 'deep', label: 'Deep-scanned wallets (all sources)', layer: 'Universe', remaining: rows.length },
        ...funnel,
      ],
      finalists: finalists.map(summary),
      rows: relevant.map(summary),
    };
  },
  'POST /api/stocks/scan': async (req) => {
    const b = await readBody(req);
    // body: {mode: 'leaderboard'} or {mode: 'watch', hours: 24}; older {watch, sampleMinutes} still works.
    if (b.mode === 'leaderboard') return scanner.runStocksScan({ mode: 'leaderboard' });
    if (b.mode === 'watch') return scanner.runStocksScan({ watch: true, hours: b.hours ?? 24 });
    return scanner.runStocksScan({ sampleMinutes: b.sampleMinutes ?? scanner.config.stocksScan.sampleMinutes, watch: !!b.watch, leaderboard: b.leaderboard !== false });
  },
  // Hyperliquid's fill archive on S3. The key is kept only in data/aws.json on this computer and never sent back.
  'GET /api/s3/creds': () => { const c = awsCreds(); return { saved: !!c, keyId: c ? `${c.keyId.slice(0, 4)}…${c.keyId.slice(-4)}` : null }; },
  'POST /api/s3/estimate': async (req) => {
    const b = await readBody(req);
    const creds = useCreds(b);
    const p = await scanner.s3Plan({ ...creds, days: clampDays(b.days) });
    saveCreds(creds);
    return { days: p.days, files: p.files.length, bytes: p.bytes, gb: p.gb, usd: p.usd, usdAfterFree: p.usdAfterFree };
  },
  'POST /api/s3/import': async (req) => {
    const b = await readBody(req);
    const creds = useCreds(b);
    const r = await scanner.runS3Import({ ...creds, days: clampDays(b.days) });
    if (r.started) saveCreds(creds);
    return r;
  },
  'POST /api/s3/test': async (req) => {
    const creds = useCreds(await readBody(req));
    const r = await testKey(creds);
    if (r.steps[0].ok) saveCreds(creds);
    return r;
  },
  'GET /api/s3/pending': () => ({ left: scanner.archiveTodo().length, last: scanner.stocksUniverse?.lastS3 || null }),
  'POST /api/s3/continue': () => scanner.resumeArchive(),
  'POST /api/s3/forget': () => { fs.rmSync(awsFile, { force: true }); return { saved: false }; },
  'POST /api/scan/stop': () => scanner.stop(),
  'GET /api/signals': () => scanner.signalsView(),
  'GET /api/follows': () => scanner.followedList(),
  // body: {address | addresses: [...], follow: true|false}
  'POST /api/follows': async (req) => {
    const b = await readBody(req);
    const list = b.addresses || (b.address ? [b.address] : []);
    const out = scanner.setFollow(list, b.follow !== false);
    stream.sync();
    if (b.follow !== false) scanner.refreshLive(list.map((a) => a.toLowerCase())).catch(() => {});
    return out;
  },
  'POST /api/follows/refresh': async (req) => scanner.refreshFollowed(await readBody(req)),
};

async function handle(req, res) {
  const url = new URL(req.url, 'http://x');
  const key = `${req.method} ${url.pathname}`;
  try {
    if (key === 'GET /api/live/stream') return stream.attach(req, res);
    if (routes[key]) return send(res, 200, await routes[key](req));
    let m = url.pathname.match(/^\/api\/wallet\/(0x[0-9a-fA-F]{40})$/);
    if (m && req.method === 'GET') {
      const addr = m[1].toLowerCase();
      // Judged by the Traders checks (stocksGates), which is what the dashboard is for.
      const { rows } = scanner.stocksRanking();
      const r = rows.find((x) => x.metrics.address === addr);
      if (!r) return send(res, 404, { error: 'not analysed yet' });
      return send(res, 200, { ...r, rank: rows.indexOf(r) + 1, live: scanner.live.positions[addr] || r.positions });
    }
    m = url.pathname.match(/^\/api\/wallet\/(0x[0-9a-fA-F]{40})\/scan$/);
    if (m && req.method === 'POST') {
      await scanner.loadMeta();
      // Full history every time: a wallet someone typed in is worth the whole download.
      const a = await scanner.analyzeWallet(m[1], { source: 'manual' }, { twoPass: false });
      await scanner.checkFunders();
      scanner.computeEntities();
      return send(res, 200, { ok: true, address: a.metrics.address });
    }
    if (url.pathname.startsWith('/api/')) return send(res, 404, { error: 'not found' });
    // static
    const file = path.join(root, 'public', url.pathname === '/' ? 'index.html' : path.normalize(url.pathname).replace(/^(\.\.[/\\])+/, ''));
    if (!file.startsWith(path.join(root, 'public'))) return send(res, 403, { error: 'forbidden' });
    fs.readFile(file, (err, data) => {
      if (err) { res.writeHead(404); return res.end('not found'); }
      res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream' });
      res.end(data);
    });
  } catch (e) {
    send(res, e.status || 500, { error: e.message, ...(e.aws ? { aws: e.aws } : e.url ? awsDetail(e) : {}) });
  }
}

http.createServer(handle).listen(PORT, () => {
  console.log(`HL Radar running at http://localhost:${PORT}`);
  console.log(`  ${scanner.analyses.size} wallets already analysed in ${scanner.dataDir}`);
});

// Keep positions of followed wallets and finalists fresh.
const LIVE_MS = Number(process.env.HL_LIVE_MS || 120000);
// While a search runs, only followed wallets are refreshed (they feed the Copy page); new fills arrive instantly via the stream.
setInterval(() => { scanner.refreshLive(scanner.running ? Object.keys(scanner.follows) : null).catch((e) => console.error('live refresh:', e.message)); }, LIVE_MS);
stream.start();
if (scanner.analyses.size) scanner.refreshLive().catch(() => {});
// First start with no data: check the leaderboard for stock traders.
// An archive check cut short by a restart picks up where it stopped (no new download).
if (process.env.HL_AUTOSCAN !== '0' && !scanner.stocksUniverse?.lastS3?.stopped && scanner.archiveTodo().length) scanner.resumeArchive();
else if (process.env.HL_AUTOSCAN === '1' || (!scanner.analyses.size && process.env.HL_AUTOSCAN !== '0')) scanner.runStocksScan({ mode: 'leaderboard' });
