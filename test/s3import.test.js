import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import zlib from 'node:zlib';
import { decodeFrames } from '../server/lz4.js';
import { scanFile, cost, plan } from '../server/s3import.js';
import { signV4 } from '../server/aws.js';

const fx = (f) => new URL(`./fixtures/${f}`, import.meta.url);
const text = zlib.gunzipSync(fs.readFileSync(fx('fills.ndjson.gz'))).toString('utf8');
const decode = (buf) => { const parts = []; decodeFrames(buf, (c) => parts.push(Buffer.from(c))); return Buffer.concat(parts).toString('utf8'); };

test('lz4 frames decode exactly, linked and independent blocks', () => {
  assert.equal(decode(fs.readFileSync(fx('fills-linked.lz4'))), text);
  assert.equal(decode(fs.readFileSync(fx('fills-indep.lz4'))), text);
});

test('scanFile keeps only stock fills and adds them up per wallet', () => {
  const want = new Map();
  let fills = 0;
  for (const line of text.split('\n').filter(Boolean)) {
    for (const [user, f] of JSON.parse(line).events) {
      if (!/^(xyz|para):/.test(f.coin)) continue; // the fixture's stock markets; crypto is left out
      fills++;
      const w = want.get(user) || { n: 0, ntl: 0 };
      w.n++; w.ntl += Number(f.px) * Number(f.sz);
      want.set(user, w);
    }
  }
  const agg = new Map();
  assert.equal(scanFile(fs.readFileSync(fx('fills-linked.lz4')), agg), fills);
  assert.equal(agg.size, want.size);
  for (const [a, w] of want) {
    assert.equal(agg.get(a).n, w.n);
    assert.ok(Math.abs(agg.get(a).ntl - w.ntl) < 1e-6);
  }
  assert.ok(fills > 0 && [...agg.values()].every((w) => Object.keys(w.coins).every((c) => c.includes(':'))));
});

test('cost: 0.114 $/GB, first 100 GB a month free', () => {
  const c = cost(6e9);
  assert.ok(Math.abs(c.usd - 0.684) < 1e-9);
  assert.equal(c.usdAfterFree, 0);
  assert.ok(Math.abs(cost(110e9).usdAfterFree - 1.14) < 1e-9);
});

// AWS's published Signature V4 test suite, case get-vanilla.
test('signV4 matches the AWS test vector', () => {
  const auth = signV4({
    method: 'GET', path: '/', headers: { host: 'example.amazonaws.com', 'x-amz-date': '20150830T123600Z' },
    payloadHash: 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855', region: 'us-east-1', service: 'service',
    keyId: 'AKIDEXAMPLE', secret: 'wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY',
  });
  assert.equal(auth, 'AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/20150830/us-east-1/service/aws4_request, SignedHeaders=host;x-amz-date, Signature=5fa00fa31553b73ebf1942676e86291e8372ff2a2260956d9b8aae1d763fbf31');
});

// A stand-in for the bucket: `files` maps key -> size; canList false makes listing and missing keys answer 403,
// like a bucket policy that grants only s3:GetObject.
function fakeS3(files, { canList = true, denyAll = false } = {}) {
  const denied = () => Object.assign(new Error('AWS AccessDenied: Access Denied'), { code: 'AccessDenied', status: 403 });
  return {
    async list(prefix) {
      if (!canList || denyAll) throw denied();
      return { prefixes: [], files: Object.entries(files).filter(([k]) => k.startsWith(prefix)).map(([key, size]) => ({ key, size })) };
    },
    async head(key) {
      if (denyAll) throw denied();
      if (key in files) return files[key];
      if (!canList) throw denied();
      return null;
    },
  };
}

test('plan finds the latest days, by listing or (when listing is refused) by asking for each hour', async () => {
  const now = Date.UTC(2026, 10, 30, 5);
  const files = {};
  for (const day of ['20261127', '20261128', '20261129']) for (let h = 0; h < 24; h++) files[`node_fills_by_block/hourly/${day}/${h}.lz4`] = 1e6;
  for (let h = 0; h < 5; h++) files[`node_fills_by_block/hourly/20261130/${h}.lz4`] = 1e6;
  for (const canList of [true, false]) {
    const p = await plan(fakeS3(files, { canList }), 2, now);
    assert.deepEqual(p.days, ['20261129', '20261130']);
    assert.equal(p.files.length, 29);
    assert.equal(p.files[0].key, 'node_fills_by_block/hourly/20261129/0.lz4');
    assert.equal(p.files.at(-1).key, 'node_fills_by_block/hourly/20261130/4.lz4');
    assert.equal(p.listed, canList);
  }
  await assert.rejects(plan(fakeS3(files, { denyAll: true }), 2, now), /AmazonS3ReadOnlyAccess/);
});
