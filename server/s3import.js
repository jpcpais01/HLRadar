// Every wallet that traded a stock market, from Hyperliquid's own fill archive on S3 (requester pays).
// s3://hl-mainnet-node-data/node_fills_by_block holds every fill the chain made, as hourly .lz4 files of
// JSON lines; each line is one block: {block_time, block_number, events: [[user, fill], ...]}.
// We only keep who traded stocks, how often and how much; the wallets then go through the normal checks.
import { StringDecoder } from 'node:string_decoder';
import { S3 } from './aws.js';
import { decodeFrames } from './lz4.js';
import { classify, isStockEtf } from './assets.js';

export const BUCKET = 'hl-mainnet-node-data';
export const REGION = 'ap-northeast-1'; // the bucket's region (S3 redirects us if this ever changes)
export const PREFIX = 'node_fills_by_block/';
export const USD_PER_GB = 0.114; // AWS data transfer out of Tokyo to the internet, first 10 TB/month
export const FREE_GB_PER_MONTH = 100; // AWS's free data transfer out per account per month

export const makeS3 = ({ keyId, secret }) => new S3({ bucket: BUCKET, region: REGION, keyId, secret });

// Day folders (YYYYMMDD/) under the prefix, oldest first. Looks one level deeper too (e.g. hourly/YYYYMMDD/).
export async function listDays(s3) {
  const top = await s3.list(PREFIX);
  let days = top.prefixes.filter((p) => /\/\d{8}\/$/.test(p));
  if (!days.length) for (const sub of top.prefixes) days.push(...(await s3.list(sub)).prefixes.filter((p) => /\/\d{8}\/$/.test(p)));
  return days.map((prefix) => ({ prefix, day: prefix.match(/(\d{8})\/$/)[1] })).sort((a, b) => a.day.localeCompare(b.day));
}

// The files of the latest `n` complete-or-current days, with their total size.
export async function plan(s3, n) {
  const days = (await listDays(s3)).slice(-n);
  const files = [];
  for (const d of days) files.push(...(await s3.list(d.prefix, { delimiter: null })).files.filter((f) => f.key.endsWith('.lz4')).map((f) => ({ ...f, day: d.day })));
  files.sort((a, b) => a.key.localeCompare(b.key, undefined, { numeric: true }));
  const bytes = files.reduce((s, f) => s + f.size, 0);
  return { days: days.map((d) => d.day), files, bytes, ...cost(bytes) };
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
export function scanFile(buf, agg) {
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
      if (!isStockCoin(f.coin)) continue;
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
