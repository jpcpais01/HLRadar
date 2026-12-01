import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Scanner } from '../server/scanner.js';

test('Delete all data keeps followed wallets, settings and the AWS key, and nothing else', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hlr-'));
  const A = '0x' + 'a'.repeat(40), B = '0x' + 'b'.repeat(40);
  fs.mkdirSync(path.join(dir, 'wallets'));
  fs.mkdirSync(path.join(dir, 'raw'));
  fs.mkdirSync(path.join(dir, 'cache'));
  for (const a of [A, B]) {
    fs.writeFileSync(path.join(dir, 'wallets', `${a}.json`), JSON.stringify({ metrics: { address: a, flows: { counterparties: [] } } }));
    fs.writeFileSync(path.join(dir, 'raw', `${a}.json.gz`), 'x');
  }
  fs.writeFileSync(path.join(dir, 'cache', 'abc.json'), '{}');
  fs.writeFileSync(path.join(dir, 'follows.json'), JSON.stringify({ [A]: { addedAt: 1 } }));
  fs.writeFileSync(path.join(dir, 'config.json'), '{}');
  fs.writeFileSync(path.join(dir, 'aws.json'), '{}');
  fs.writeFileSync(path.join(dir, 'stocks.json'), JSON.stringify({ pool: [{ address: B }], screened: {} }));
  fs.writeFileSync(path.join(dir, 'funders.json'), '{}');
  const s = new Scanner({ dataDir: dir });
  assert.equal(s.analyses.size, 2);
  const r = s.resetData();
  assert.equal(r.ok, true);
  assert.equal(r.kept, 1);
  assert.deepEqual([...s.analyses.keys()], [A]);
  assert.deepEqual(fs.readdirSync(path.join(dir, 'wallets')), [`${A}.json`]);
  assert.deepEqual(fs.readdirSync(path.join(dir, 'raw')), [`${A}.json.gz`]);
  assert.deepEqual(fs.readdirSync(path.join(dir, 'cache')), []);
  for (const f of ['follows.json', 'config.json', 'aws.json']) assert.ok(fs.existsSync(path.join(dir, f)), f);
  for (const f of ['stocks.json', 'funders.json']) assert.ok(!fs.existsSync(path.join(dir, f)), f);
  assert.equal(s.stocksUniverse.pool, undefined);
  s.running = true;
  assert.equal(s.resetData().ok, false);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('Stop cuts off an archive download in flight', async () => {
  const s = new Scanner({ dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'hlr-')) });
  s.abort = new AbortController();
  const slow = new Promise((resolve, reject) => { s.abort.signal.addEventListener('abort', () => reject(new Error('aborted'))); setTimeout(resolve, 10000); });
  s.running = true;
  setTimeout(() => s.stop(), 20);
  const t = Date.now();
  await assert.rejects(slow);
  assert.ok(Date.now() - t < 1000);
  assert.equal(s.stopRequested, true);
  fs.rmSync(s.dataDir, { recursive: true, force: true });
});

test('archive check: one running count across batches, failed wallets are not retried forever, and it resumes', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hlr-'));
  const s = new Scanner({ dataDir: dir });
  const addr = (i) => '0x' + String(i).padStart(40, '0');
  s.stocksUniverse = { screened: {}, pool: Array.from({ length: 7 }, (_, i) => ({ address: addr(i), n: 1, ntl: 100 - i, coins: {}, lastSeen: 0, s3: true })) };
  s.config.stocksScan.maxCandidates = 3; // forces three batches
  s.checkFunders = async () => {};
  s.computeEntities = () => {};
  s.stocksRanking = () => ({ finalists: [] });
  let calls = 0;
  s.quickScreen = async (u) => {
    calls++;
    const i = Number(u.address.slice(-1));
    if (i < 2) throw new Error('HL said no');
    return i < 5 ? { pass: false, reasons: ['equity'] } : { pass: true };
  };
  s.analyzeWallet = async (a) => ({ metrics: { address: a, stocks: { share: 1 } } });
  assert.equal(s.archiveTodo().length, 7);
  s.progress = { errors: [] };
  await s.checkArchiveWallets(24);
  assert.equal(calls, 7); // each wallet once, errors included
  assert.deepEqual(s.progress.check, { total: 7, done: 7, out: 3, deep: 2, passed: 0 });
  assert.equal(s.archiveTodo().length, 0);
  assert.equal((await s.resumeArchive()).started, false);
  fs.rmSync(dir, { recursive: true, force: true });
});
