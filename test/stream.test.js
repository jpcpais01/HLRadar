import test from 'node:test';
import assert from 'node:assert/strict';
import { LiveStream } from '../server/stream.js';

test('live stream: new fills are pushed once, stored, and positions re-read', async () => {
  const a = '0x' + '1'.repeat(40);
  let refreshed = 0;
  const scanner = { follows: { [a]: {} }, live: { fills: {} }, config: { signals: { freshHours: 48 } }, fetchLive: async () => { refreshed++; } };
  const s = new LiveStream(scanner);
  const out = [];
  s.clients.add({ write: (m) => out.push(m) });
  const f = { coin: 'xyz:NVDA', px: '190', sz: '10', side: 'B', dir: 'Open Long', closedPnl: '0', time: Date.now(), hash: '0xabc', tid: 1 };
  s.onFills(a, [f]);
  s.onFills(a, [f]); // duplicate delivery
  const fills = out.filter((m) => m.startsWith('event: fill'));
  assert.equal(fills.length, 1);
  const data = JSON.parse(fills[0].split('data: ')[1]);
  assert.equal(data.cls, 'equity');
  assert.equal(data.notional, 1900);
  assert.equal(scanner.live.fills[a].length, 1);
  await new Promise((r) => setTimeout(r, 1400));
  assert.equal(refreshed, 1);
  assert.ok(out.some((m) => m.startsWith('event: positions')));
});
