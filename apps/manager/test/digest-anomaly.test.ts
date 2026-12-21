// Сводка за сутки и тревога о необычном расходе (21.12.2026: «сколько трафика за день было,
// кто больше всех; у одного больше, чем у трёх следующих вместе — сообщить»).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';

const tmp = path.join(os.tmpdir(), `novpn-digest-${process.pid}-${Math.floor(process.hrtime()[1])}`);
fs.mkdirSync(tmp, { recursive: true });
process.env.DATABASE_PATH = path.join(tmp, 'database.sqlite');
process.env.ENCRYPTION_KEY = '0'.repeat(64);
process.env.SESSION_SECRET = 'test';

const repo = await import('../src/repo.js');
const { db } = await import('../src/db.js');
const { staleSources, STALE_SOURCE_MS } = await import('../src/services/autoroute.js');
const { linkHelp } = await import('../src/services/telegram.js');

const G = 1e9;

test('trafficAnomaly: лидер больше трёх следующих вместе и не меньше 5 ГБ', () => {
  const who = (xs: number[]) => xs.map((b, i) => ({ userId: `u${i}`, userName: `П${i}`, bytes: b * G }));
  // Порядок входа не важен: лидер 9, трое следующих 6+1+1 = 8 → 9 > 8.
  assert.equal(repo.trafficAnomaly(who([6, 1, 1, 1, 9]))?.name, 'П4');
  assert.equal(repo.trafficAnomaly(who([6, 1, 1, 1, 9]))?.others, 3);
  assert.equal(repo.trafficAnomaly(who([6, 1, 1, 1]))?.name, 'П0');
  assert.equal(repo.trafficAnomaly(who([6, 2, 2, 2])), null, '6 = 2+2+2 — не больше');
  assert.equal(repo.trafficAnomaly(who([4, 0.1])), null, 'меньше 5 ГБ — не тревожим');
  assert.equal(repo.trafficAnomaly(who([7]))?.others, 0, 'один человек с 7 ГБ — тревога');
  assert.equal(repo.trafficAnomaly([]), null);
});

function seed(): void {
  const srv = 's_dg';
  db.prepare("INSERT OR IGNORE INTO servers(id, name, host, created_at) VALUES(?,?,?,?)").run(srv, 'Франция 1', '10.0.0.9', repo.nowIso());
  const mk = (name: string, gbs: number) => {
    const u = repo.insertUser({
      name, comment: '', category: 'Общие', tags: [], code: String(Math.floor(Math.random() * 1e6)), deviceLimit: null, expiresAt: null,
      trafficLimitGb: null, resetPolicy: 'never', allowedServers: [srv], allowedProtocols: ['xray'], allowedProxies: [], codeLoginEnabled: false,
    } as any);
    const dev = `d_${u.id}`;
    db.prepare("INSERT INTO devices(id, user_id, server_id, protocol, name, is_active, created_at) VALUES(?,?,?,?,?,1,?)").run(dev, u.id, srv, 'xray', `${name}-телефон`, repo.nowIso());
    const h = repo.hourKey(new Date(Date.now() - 3 * 3600_000));
    db.prepare('INSERT INTO traffic_hourly(hour, device_id, bytes) VALUES(?,?,?)').run(h, dev, Math.round(gbs * G));
  };
  mk('Олег', 9);
  mk('Мама', 1);
  mk('Илья', 0.5);
  mk('Ядвига', 0.2);
}

test('сводка: трафик за сутки, кто больше всех, пометка о необычном', () => {
  seed();
  const text = repo.buildDailyDigest();
  assert.match(text, /Трафик за сутки: 10\.7 ГБ/);
  assert.match(text, /1\. Олег — 9\.0 ГБ/);
  assert.match(text, /2\. Мама — 1\.0 ГБ/);
  assert.match(text, /⚠️ Необычно: Олег — 9\.0 ГБ, больше, чем 3 следующих вместе \(1\.7 ГБ\)/);
  assert.match(text, /Всего с начала учёта/);
});

test('тревога о необычном расходе — раз в сутки на человека', () => {
  const now = Date.now();
  const a = repo.trafficAnomalyAlertIfDue(now);
  assert.ok(a);
  assert.match(a!, /необычный расход трафика/);
  assert.match(a!, /Олег — 9\.0 ГБ за последние сутки/);
  assert.match(a!, /Олег-телефон \(Франция 1\)/);
  assert.equal(repo.trafficAnomalyAlertIfDue(now + 3600_000), null, 'через час — не повторяем');
});

test('списки AutoRoute: тревога, только если включённый источник не скачивается дольше суток', () => {
  const now = Date.parse('2026-12-21T12:00:00Z');
  const base = { title: 'Re:filter', url: 'https://raw.githubusercontent.com/x/y/main/a.lst', enabled: true, status: 'error', statusReason: 'адрес не найден (DNS)' };
  const old = new Date(now - STALE_SOURCE_MS - 1).toISOString();
  const fresh = new Date(now - 3600_000).toISOString();
  assert.equal(staleSources([{ ...base, lastOkAt: old }], now).length, 1);
  assert.equal(staleSources([{ ...base, lastOkAt: fresh }], now).length, 0, 'сбой час назад — ещё рано');
  assert.equal(staleSources([{ ...base, lastOkAt: old, status: 'ok' }], now).length, 0, 'сейчас скачивается — тишина');
  assert.equal(staleSources([{ ...base, lastOkAt: old, enabled: false }], now).length, 0, 'выключенный не считаем');
  assert.equal(staleSources([{ ...base, lastOkAt: null, createdAt: old }], now).length, 1, 'никогда не скачивался — от создания');
  assert.equal(staleSources([{ ...base, lastOkAt: old }], now)[0]!.reason, 'адрес не найден (DNS)');
});

test('бот без привязки: даёт адрес сайта и пошаговую инструкцию', () => {
  const h = linkHelp('👋 Привет! Я бот NoVPN.', 'https://vpn.example.ru', 'NoVPN');
  assert.match(h.text, /сайт vpn\.example\.ru/);
  assert.match(h.text, /1️⃣[\s\S]*2️⃣[\s\S]*3️⃣/);
  assert.equal(h.kb[0]![0]!.url, 'https://vpn.example.ru');
  assert.equal(linkHelp('x', '', 'NoVPN').kb.length, 0, 'без адреса — без кнопки');
});
