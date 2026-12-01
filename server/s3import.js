// Every wallet that traded a stock market, from Hyperliquid's own fill archive on S3 (requester pays).
// s3://hl-mainnet-node-data/node_fills_by_block holds every fill the chain made, as hourly .lz4 files of
// JSON lines; each line is one block: {block_time, block_number, events: [[user, fill], ...]}.
// We only keep who traded stocks, how often and how much; the wallets then go through the normal checks.
import { StringDecoder } from 'node:string_decoder';
import { S3, callerIdentity } from './aws.js';
import { decodeFrames } from './lz4.js';
import { classify, isStockEtf } from './assets.js';

export const BUCKET = 'hl-mainnet-node-data';
export const REGION = 'ap-northeast-1'; // the bucket's region (S3 redirects us if this ever changes)
export const PREFIX = 'node_fills_by_block/';
export const USD_PER_GB = 0.114; // AWS data transfer out of Tokyo to the internet, first 10 TB/month
export const FREE_GB_PER_MONTH = 100; // AWS's free data transfer out per account per month

export const makeS3 = ({ keyId, secret }) => new S3({ bucket: BUCKET, region: REGION, keyId, secret });

export const HOURLY = `${PREFIX}hourly/`; // node_fills_by_block/hourly/YYYYMMDD/H.lz4 (hours not zero-padded)

const ymd = (t) => new Date(t).toISOString().slice(0, 10).replace(/-/g, '');

export const ACCESS_HELP = 'AWS refused this key (AccessDenied). In AWS: IAM > Users > your user > Permissions must list AmazonS3ReadOnlyAccess (or s3:GetObject and s3:ListBucket on hl-mainnet-node-data), and the access key must be Active. A brand-new AWS account can take a few minutes to activate: try again shortly.';

// One day's hourly files. Lists the day folder; if the bucket won't let us list, asks for each hour's size instead
// (that needs only s3:GetObject). Without list rights S3 answers 403 for a missing file too, so a 403 counts as
// "missing" only once another file of the same run was readable.
async function dayFiles(s3, day, state) {
  const prefix = `${HOURLY}${day}/`;
  if (state.canList) {
    try {
      const files = (await s3.list(prefix, { delimiter: null })).files.filter((f) => f.key.endsWith('.lz4'));
      state.ok = true;
      return files.map((f) => ({ ...f, day }));
    } catch (e) {
      if (e.code !== 'AccessDenied') throw e;
      state.canList = false;
      state.lastErr = e;
    }
  }
  const out = [];
  await Promise.all(Array.from({ length: 24 }, async (_, h) => {
    const key = `${prefix}${h}.lz4`;
    try {
      const size = await s3.head(key);
      if (size != null) { out.push({ key, size, day }); state.ok = true; }
    } catch (e) {
      if (e.code !== 'AccessDenied') throw e;
      state.denied = true;
      state.lastErr ||= e;
    }
  }));
  return out;
}

// The files of the latest `n` days that have any (today included), with their total size.
export async function plan(s3, n, now = Date.now()) {
  const state = { canList: true, ok: false, denied: false };
  const days = [];
  const files = [];
  for (let back = 0; days.length < n && back < n + 3; back++) {
    const day = ymd(now - back * 86400e3);
    const f = await dayFiles(s3, day, state);
    if (f.length) { days.unshift(day); files.push(...f); }
  }
  if (!state.ok && state.denied) throw Object.assign(new Error(ACCESS_HELP), awsDetail(state.lastErr), { status: 403 });
  files.sort((a, b) => a.key.localeCompare(b.key, undefined, { numeric: true }));
  const bytes = files.reduce((s, f) => s + f.size, 0);
  return { days, files, bytes, listed: state.canList, ...cost(bytes) };
}

// The AWS facts of an error, for the dashboard: which call, where, and what AWS said.
export const awsDetail = (e) => (e?.url ? { aws: { code: e.code, message: e.message.replace(/^AWS [^:]+: /, ''), status: e.status, method: e.method, url: e.url, region: e.region, requestId: e.requestId } } : {});

// Three cheap calls that show where a key fails: who it is (STS), listing yesterday's folder, and reading the first
// 1 KB of one file. Costs well under a cent.
export async function testKey({ keyId, secret }, now = Date.now()) {
  const s3 = makeS3({ keyId, secret });
  const day = ymd(now - 86400e3);
  const key = `${HOURLY}${day}/0.lz4`;
  const steps = [];
  const step = async (name, fn) => {
    try { steps.push({ name, ok: true, detail: await fn() }); } catch (e) { steps.push({ name, ok: false, detail: e.message, ...awsDetail(e) }); }
  };
  await step('Who is this key (STS GetCallerIdentity)', async () => { const id = await callerIdentity({ keyId, secret }); return `${id.arn} (account ${id.account})`; });
  await step(`List s3://${BUCKET}/${HOURLY}${day}/`, async () => { const r = await s3.list(`${HOURLY}${day}/`, { delimiter: null }); return `${r.files.length} files`; });
  await step(`Read 1 KB of s3://${BUCKET}/${key}`, async () => { const b = await s3.getRange(key); return `${b.length} bytes${b.length >= 4 && b.readUInt32LE(0) === 0x184d2204 ? ', valid LZ4' : ''}`; });
  return { steps };
}

export function cost(bytes) {
  const gb = bytes / 1e9;
  return { gb, usd: gb * USD_PER_GB, usdAfterFree: Math.max(0, gb - FREE_GB_PER_MONTH) * USD_PER_GB };
}

const stockCache = new Map();
const isStockCoin = (coin) => {
  if (!coin.includes(':')) return false; // stocks are HIP-3 markets: dex:TICKER
  let v = stockCache.get(coin);
  if (v === undefined) { v = isStockEtf(classify(coin)); stockCache.set(coin, v); }
  return v;
};

// Adds every stock fill in one .lz4 file to `agg` (Map address -> {n, ntl, coins, lastSeen}). Returns stock fills seen.
// stockCoins: the markets Hyperliquid lists as stocks/ETFs right now; without it, the asset classifier decides.
export function scanFile(buf, agg, stockCoins = null) {
  let tail = '';
  let fills = 0;
  const text = new StringDecoder('utf8'); // a character can straddle two blocks
  const line = (s) => {
    if (!s.includes(':') || !/"coin":"[a-z0-9]+:/i.test(s)) return; // no HIP-3 fill in this block: skip the JSON parse
    let o;
    try { o = JSON.parse(s); } catch { return; }
    const events = Array.isArray(o) ? [o] : o.events || [];
    for (const ev of events) {
      const [user, f] = ev;
      if (!f || typeof user !== 'string') continue;
      if (!(stockCoins?.has(f.coin) || isStockCoin(f.coin))) continue;
      fills++;
      const a = user.toLowerCase();
      const ntl = Number(f.px) * Number(f.sz);
      const w = agg.get(a) || { address: a, n: 0, ntl: 0, coins: {}, lastSeen: 0 };
      w.n++; w.ntl += ntl; w.coins[f.coin] = (w.coins[f.coin] || 0) + ntl; w.lastSeen = Math.max(w.lastSeen, f.time || 0);
      agg.set(a, w);
    }
  };
  decodeFrames(buf, (chunk) => {
    const parts = (tail + text.write(chunk)).split('\n');
    tail = parts.pop();
    for (const p of parts) line(p);
  });
  tail += text.end();
  if (tail) line(tail);
  return fills;
}
