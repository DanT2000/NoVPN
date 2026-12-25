// Средняя и пиковая нагрузка сервера за период (26.12.2026: «не сейчас, а среднее
// за 24 часа / неделю / месяц») и строка нагрузки в ежедневной сводке.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';

const tmp = path.join(os.tmpdir(), `novpn-load-${process.pid}-${Math.floor(process.hrtime()[1])}`);
fs.mkdirSync(tmp, { recursive: true });
process.env.DATABASE_PATH = path.join(tmp, 'database.sqlite');
process.env.ENCRYPTION_KEY = '0'.repeat(64);
process.env.SESSION_SECRET = 'test';

const repo = await import('../src/repo.js');
const { db } = await import('../src/db.js');

const SRV = 's_load';
db.prepare('INSERT OR IGNORE INTO servers(id, name, host, created_at) VALUES(?,?,?,?)').run(SRV, 'Франция 1', '10.0.0.7', repo.nowIso());

/** Общая точка отсчёта — иначе интервалы между снимками «плывут» на миллисекунды. */
const T0 = Date.now();
/** Снимок `minAgo` минут назад: ЦП, накопительные счётчики сети (байты). */
function put(minAgo: number, cpu: number, rx: number, tx: number): void {
  db.prepare(
    'INSERT INTO server_metrics(server_id,at,cpu_pct,mem_used,mem_total,disk_used,disk_total,net_rx,net_tx,uptime_sec) VALUES(?,?,?,?,?,?,?,?,?,?)',
  ).run(SRV, new Date(T0 - minAgo * 60000).toISOString(), cpu, 1e9, 2e9, 1, 2, rx, tx, 100);
}

test('средняя сети — байты за период / время, пик — лучшая пара, обнуление пропускаем', () => {
  // 4 снимка через минуту: 60 МБ за первую минуту, 0 за вторую, затем перезагрузка (счётчик упал).
  put(30, 10, 0, 0);
  put(29, 50, 60e6, 120e6);
  put(28, 30, 60e6, 120e6);
  put(27, 90, 1e6, 1e6); // обнулился — пара пропускается
  const s = repo.getServerLoadSummary(SRV, 3600_000);
  assert.equal(s.samples, 4);
  assert.equal(s.cpuAvg, 45); // (10+50+30+90)/4
  assert.equal(s.cpuPeak, 90);
  assert.equal(s.memAvgPct, 50);
  // Учтены две пары (120 с): 60 МБ приёма → 0,5 МБ/с, 120 МБ отдачи → 1 МБ/с.
  assert.equal(s.avgRxBps, 500_000);
  assert.equal(s.avgTxBps, 1_000_000);
  assert.equal(s.peakRxBps, 1_000_000);
  assert.equal(s.peakTxBps, 2_000_000);
  // Окно короче — старые снимки не попадают.
  assert.equal(repo.getServerLoadSummary(SRV, 28.5 * 60000).samples, 2);
});

test('сеть «сейчас» — по двум последним снимкам, после обнуления 0', () => {
  assert.deepEqual(repo.getServerNetNow(SRV), { rxBps: 0, txBps: 0 });
  put(26, 20, 1e6 + 6e6, 1e6 + 12e6);
  assert.deepEqual(repo.getServerNetNow(SRV), { rxBps: 100_000, txBps: 200_000 });
});

test('пустой сервер — нули, без падения', () => {
  const s = repo.getServerLoadSummary('s_none', 86400_000);
  assert.equal(s.samples, 0);
  assert.equal(s.cpuAvg, 0);
  assert.equal(s.avgTxBps, 0);
});

test('сводка за сутки: строка нагрузки по серверу', () => {
  const text = repo.buildDailyDigest();
  assert.match(text, /Нагрузка за сутки \(в среднем, в скобках — пик\):/);
  assert.match(text, /Франция 1: ЦП 40% \(90%\) · сеть [\d.]+ \([\d.]+\) Мбит\/с/);
});
