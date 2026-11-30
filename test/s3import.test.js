import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import zlib from 'node:zlib';
import { decodeFrames } from '../server/lz4.js';
import { scanFile, cost } from '../server/s3import.js';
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
