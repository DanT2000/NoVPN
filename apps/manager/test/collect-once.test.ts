// Один вход по SSH за проход (панель 1.7.18). 25.12.2026 «Франция-Claude» (1/10 ядра у HostVDS)
// упёрлась в квоту хостера: панель заходила на сервер 2–4 раза в минуту, а счётчики Xray читала
// запуском второй копии Xray (`docker exec … xray api statsquery`) — ~40 % лимита сервера.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';

const tmp = path.join(os.tmpdir(), `novpn-collect-${process.pid}-${Math.floor(process.hrtime()[1])}`);
fs.mkdirSync(tmp, { recursive: true });
process.env.DATABASE_PATH = path.join(tmp, 'database.sqlite');
process.env.ENCRYPTION_KEY = '0'.repeat(64);
process.env.SESSION_SECRET = 'test-secret';

const { collectScript, parseCollect } = await import('../src/services/sshServer.js');
const { xrayStatsDue, XRAY_STATS_GAP_MS } = await import('../src/services/sync.js');

const ALL = { metrics: true, awg: true, xray: true, proxy: true };
const KEY = 'A'.repeat(43) + '=';

test('скрипт захода: только нужные разделы, каждый под своей меткой', () => {
  const s = collectScript({ metrics: true, awg: false, xray: false, proxy: true });
  assert.match(s, /@@NOVPN-SECTION@@ metrics/);
  assert.match(s, /@@NOVPN-SECTION@@ proxy/);
  assert.doesNotMatch(s, /@@NOVPN-SECTION@@ (awg|xray)/);
  assert.doesNotMatch(s, /statsquery/, 'без раздела Xray вторая копия Xray не запускается');
  assert.match(collectScript(ALL), /statsquery --server=127\.0\.0\.1:10085 --reset/);
});

const sh = spawnSync('bash', ['-c', 'true']);
test('скрипт захода проходит bash -n', { skip: sh.error ? 'bash недоступен' : false }, () => {
  const r = spawnSync('bash', ['-n'], { input: collectScript(ALL) });
  assert.equal(r.status, 0, String(r.stderr));
});

test('разбор захода: разделы раскладываются по своим разборщикам', () => {
  const out = [
    '@@NOVPN-SECTION@@ metrics',
    'METRICS 12.5 1000 400 50000 20000 777 888 3600',
    '@@NOVPN-SECTION@@ awg',
    `${KEY} 1735100000 100 200`,
    '@@NOVPN-SECTION@@ xray',
    '---MAP---',
    '[["dev-1","uuid-1"],["dev 2","uuid-2"]]',
    '---STATS---',
    '{"stat":[{"name":"user>>>dev-1>>>traffic>>>uplink","value":"5"},{"name":"user>>>dev 2>>>traffic>>>downlink","value":"7"}]}',
    '@@NOVPN-SECTION@@ proxy',
    'alice 1234',
  ].join('\n');
  const r = parseCollect(out, ALL);
  assert.equal(r.metrics?.cpuPct, 12.5);
  assert.equal(r.metrics?.uptimeSec, 3600);
  assert.deepEqual(r.awg, [{ publicKey: KEY, handshake: 1735100000, rx: 100, tx: 200 }]);
  assert.deepEqual(r.xray, [
    { uuid: 'uuid-1', up: 5, down: 0 },
    { uuid: 'uuid-2', up: 0, down: 7 },
  ]);
  assert.deepEqual(r.proxy, [{ login: 'alice', bytes: 1234 }]);
});

test('оборванный заход: недошедший раздел — «не снято», а не «пусто»', () => {
  const r = parseCollect('@@NOVPN-SECTION@@ metrics\nMETRICS 1 2 3 4 5 6 7 8\n@@NOVPN-SECTION@@ awg\n', ALL);
  assert.ok(r.metrics);
  assert.deepEqual(r.awg, []);
  assert.equal(r.xray, undefined, 'Xray не дошёл — счётчики не трогаем');
  assert.equal(r.proxy, undefined);
});

test('счётчики Xray — не чаще раза в 5 минут', () => {
  assert.equal(XRAY_STATS_GAP_MS, 5 * 60 * 1000);
  assert.equal(xrayStatsDue('s-new'), true, 'первый проход после старта панели — снимаем');
});
