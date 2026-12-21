// Общий лимит устройств (1.7.17): раньше лимит был только у AmneziaWG, а Xray-подписку можно
// было раздать хоть десятку людей. Теперь считаем устройства, забирающие подписку (Happ,
// NoVPN…), вместе с AmneziaWG; новое устройство сверх лимита не пускаем; человек сам
// отключает ненужное в личном кабинете.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import type { AddressInfo } from 'node:net';
import type { Server as HttpServer } from 'node:http';

const tmp = path.join(os.tmpdir(), `novpn-devlimit-${process.pid}-${Math.floor(process.hrtime()[1])}`);
fs.mkdirSync(tmp, { recursive: true });
process.env.DATABASE_PATH = path.join(tmp, 'database.sqlite');
process.env.ENCRYPTION_KEY = '0'.repeat(64);
process.env.SESSION_SECRET = 'test-secret';

const repo = await import('../src/repo.js');
const { seedIfEmpty } = await import('../src/seed.js');
const { createApp } = await import('../src/app.js');
const { appFamily, isServiceClient, sameDevice, groupDevices, admitVerdict, DEVICE_WINDOW_MS } = await import('../src/lib/devices.js');
type Row = import('../src/lib/devices.js').ClientRow;

seedIfEmpty();

const NOW = Date.parse('2026-12-21T12:00:00Z');
const ago = (days: number) => new Date(NOW - days * 86400_000).toISOString();
const row = (p: Partial<Row> & { key: string; app: string }): Row => ({ hwid: null, model: null, state: 'ok', firstSeen: ago(5), lastSeen: ago(1), ...p });

test('приложение без версии и служебные клиенты', () => {
  assert.equal(appFamily('NoVPN Android 0.2.16'), 'NoVPN Android');
  assert.equal(appFamily('Happ 4.8.0'), 'Happ');
  assert.equal(appFamily('v2rayN 7.12.5'), 'v2rayN');
  assert.equal(appFamily('INCY'), 'INCY');
  assert.ok(isServiceClient({ app: 'Mozilla', hwid: null }), 'браузер, открывший ссылку');
  assert.ok(isServiceClient({ app: 'node', hwid: null }));
  assert.ok(isServiceClient({ app: 'NoVPN', hwid: null }), 'старое NoVPN без HWID — дубль, не считаем');
  assert.ok(isServiceClient({ app: 'NoVPN Android 0.2.14', hwid: null }), 'наше приложение без HWID не держим');
  assert.ok(!isServiceClient({ app: 'NoVPN Android 0.2.16', hwid: 'h1' }));
  assert.ok(!isServiceClient({ app: 'Happ 4.8.0', hwid: null }));
});

test('одно ли устройство: HWID, модель с производителем и без, разные модели', () => {
  // Happ и NoVPN на одном Xiaomi: разные HWID, модель с производителем и без.
  assert.ok(sameDevice({ app: 'Happ 4.8.0', hwid: 'a', model: '23124RA7EO' }, { app: 'NoVPN Android 0.2.16', hwid: 'b', model: 'Xiaomi 23124RA7EO' }));
  // Happ на iPhone после переустановки: новый HWID, та же модель.
  assert.ok(sameDevice({ app: 'Happ 6.6.0', hwid: 'x1', model: 'iPhone 15 Pro' }, { app: 'Happ 6.5.0', hwid: 'x2', model: 'iPhone 15 Pro' }));
  assert.ok(!sameDevice({ app: 'Happ', hwid: 'x1', model: 'iPhone 15 Pro' }, { app: 'Happ', hwid: 'x2', model: 'iPhone 15 Pro Max' }));
  assert.ok(sameDevice({ app: 'NoVPN Windows 0.3.48', hwid: 'w', model: null }, { app: 'NoVPN Windows 0.3.41', hwid: 'w', model: null }));
  assert.ok(!sameDevice({ app: 'NoVPN Windows 0.3.48', hwid: 'w1', model: null }, { app: 'NoVPN Windows 0.3.48', hwid: 'w2', model: null }));
  assert.ok(sameDevice({ app: 'v2rayN 7.12.5', hwid: null, model: null }, { app: 'v2rayN 7.13.0', hwid: null, model: null }));
});

test('сборка устройств: служебные отброшены, телефон с двумя приложениями — одно', () => {
  const g = groupDevices([
    row({ key: 'h:a', app: 'Happ 4.8.0', hwid: 'a', model: '23124RA7EO' }),
    row({ key: 'h:b', app: 'NoVPN Android 0.2.16', hwid: 'b', model: 'Xiaomi 23124RA7EO', lastSeen: ago(0.5) }),
    row({ key: 'h:w', app: 'NoVPN Windows 0.3.48', hwid: 'w' }),
    row({ key: 'u:Mozilla/5.0', app: 'Mozilla' }),
    row({ key: 'u:v2rayNG/1.9.5', app: 'NoVPN' }),
  ]);
  assert.equal(g.length, 2);
  assert.equal(g[0]!.key, 'h:b', 'ключ — самая свежая запись');
  assert.deepEqual(g[0]!.apps.sort(), ['Happ', 'NoVPN Android']);
  assert.equal(g[0]!.title, 'Xiaomi 23124RA7EO', 'самая полная модель');
  assert.equal(g[1]!.title, 'Компьютер с Windows');
});

test('пускать ли: известное — да, новое сверх лимита — нет, отключённое — нет, молчащее 30 дней место не держит', () => {
  const rows = [
    row({ key: 'h:p1', app: 'Happ 4.8.0', hwid: 'p1', model: 'iPhone 14' }),
    row({ key: 'h:w', app: 'NoVPN Windows 0.3.48', hwid: 'w' }),
  ];
  const fresh = { app: 'Happ 4.8.0', hwid: 'n1', model: 'Galaxy S24' };
  assert.equal(admitVerdict(rows, { app: 'Happ 4.13.0', hwid: 'p1', model: 'iPhone 14' }, 0, 2, NOW), 'ok', 'своё устройство');
  assert.equal(admitVerdict(rows, { app: 'Happ 4.13.0', hwid: 'p9', model: 'iPhone 14' }, 0, 2, NOW), 'ok', 'переустановленный Happ — то же устройство');
  assert.equal(admitVerdict(rows, fresh, 0, 2, NOW), 'over', 'третье при лимите 2');
  assert.equal(admitVerdict(rows, fresh, 0, 3, NOW), 'ok');
  assert.equal(admitVerdict(rows, fresh, 1, 3, NOW), 'over', 'конфиг AmneziaWG тоже занимает место');
  assert.equal(admitVerdict(rows, fresh, 5, null, NOW), 'ok', 'без лимита — всех');
  assert.equal(admitVerdict(rows, { app: 'Mozilla', hwid: null, model: null }, 0, 2, NOW), 'ok', 'браузер не считаем и не держим');
  const off = [row({ ...rows[0]!, state: 'off' }), rows[1]!];
  assert.equal(admitVerdict(off, { app: 'NoVPN Android 0.2.16', hwid: 'zz', model: 'Apple iPhone 14' }, 0, null, NOW), 'off', 'отключённое — и в другом приложении');
  assert.equal(admitVerdict(off, fresh, 0, 2, NOW), 'ok', 'отключённое место не занимает');
  const stale = [row({ ...rows[0]!, lastSeen: new Date(NOW - DEVICE_WINDOW_MS - 1000).toISOString() }), rows[1]!];
  assert.equal(admitVerdict(stale, fresh, 0, 2, NOW), 'ok', 'молчит дольше 30 дней — место свободно');
});

let server: HttpServer;
let base = '';
let token = '';
let userId = '';

before(async () => {
  const srv = repo.insertServer({ name: 'Франция 1', country: '🇫🇷 Франция', host: 'fr1.example.test', protocols: ['xray'], endpointOk: true });
  const user = repo.insertUser({
    name: 'Лимит', comment: '', category: null, tags: [], code: 'devlim1',
    deviceLimit: 2, expiresAt: null, trafficLimitGb: null, resetPolicy: 'never',
    allowedServers: [srv.id], allowedProtocols: ['xray'],
  });
  userId = user.id;
  repo.insertDevice({ userId: user.id, name: 'Xray', serverId: srv.id, protocol: 'xray', uuid: 'u-dl', publicKey: 'pbk', link: 'vless://u-dl@fr1.example.test:443?type=tcp&security=reality&pbk=P&sid=1&sni=a.b&fp=chrome#FR' });
  token = repo.getSubToken(user.id)!;
  await new Promise<void>((resolve) => {
    server = createApp().listen(0, '127.0.0.1', () => {
      base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      resolve();
    });
  });
});
after(() => server?.close());

const happ = (hwid: string, model: string) => ({ 'user-agent': 'Happ/4.13.0', 'x-hwid': hwid, 'x-device-model': model });
const ownApp = (hwid: string, model: string) => ({ 'user-agent': 'v2rayNG/1.9.5', 'x-novpn-app': 'android/0.2.16', 'x-hwid': hwid, 'x-device-model': model });

test('подписка: третье устройство при лимите 2 получает заглушку, наше приложение — отказ 403 «devices»', async () => {
  const sub = (h: Record<string, string>) => fetch(`${base}/sub/${token}`, { headers: h });
  const b64 = async (r: Response) => Buffer.from(await r.text(), 'base64').toString('utf8');

  assert.match(await b64(await sub(happ('p1', 'iPhone 14'))), /fr1\.example\.test/, 'первое — конфиги');
  const meta = await fetch(`${base}/sub/${token}/meta.json`, { headers: ownApp('a1', 'Xiaomi 23124RA7EO') });
  assert.equal(meta.status, 200, 'второе (наше приложение) — пускаем');
  // Happ на том же Xiaomi — то же устройство, место не занимает.
  assert.match(await b64(await sub(happ('h2', '23124RA7EO'))), /fr1\.example\.test/);
  assert.equal(repo.countUserDevices(userId), 2);

  const third = await b64(await sub(happ('p3', 'Galaxy S24')));
  assert.doesNotMatch(third, /fr1\.example\.test/, 'третье — без конфигов');
  assert.match(decodeURIComponent(third), /Лимит устройств исчерпан/);
  const own3 = await fetch(`${base}/sub/${token}/meta.json`, { headers: ownApp('a3', 'Pixel 8') });
  assert.equal(own3.status, 403);
  const body = (await own3.json()) as { error: { type: string; message: string } };
  assert.equal(body.error.type, 'devices');
  assert.match(body.error.message, /лимит устройств \(2\)/i);
  assert.equal(repo.countUserDevices(userId), 2, 'не пущенные места не занимают');

  const s = repo.userDevicesSummary(userId);
  assert.equal(s.used, 2);
  assert.equal(s.devices.filter((d) => d.state === 'over').length, 2, 'попытки видны в карточке');
});

test('отключил устройство — оно получает отказ, место освобождается; включить сверх лимита нельзя', async () => {
  let s = repo.userDevicesSummary(userId);
  const iphone = s.devices.find((d) => d.title === 'iPhone 14')!;
  assert.ok(iphone);
  assert.deepEqual(repo.setUserDeviceState(userId, iphone.key, 'off'), { ok: true });
  const r = await fetch(`${base}/sub/${token}`, { headers: happ('p1', 'iPhone 14') });
  assert.match(decodeURIComponent(Buffer.from(await r.text(), 'base64').toString('utf8')), /Устройство отключено/);
  assert.equal(repo.countUserDevices(userId), 1);

  // Место свободно — новый Galaxy проходит.
  const g = await fetch(`${base}/sub/${token}`, { headers: happ('p3', 'Galaxy S24') });
  assert.match(Buffer.from(await g.text(), 'base64').toString('utf8'), /fr1\.example\.test/);
  assert.equal(repo.countUserDevices(userId), 2);

  // Включить iPhone обратно нельзя — лимит занят.
  assert.deepEqual(repo.setUserDeviceState(userId, iphone.key, 'ok'), { ok: false, reason: 'limit' });
  s = repo.userDevicesSummary(userId);
  assert.equal(s.devices.find((d) => d.key === iphone.key)?.state, 'off');

  // Убрать устройство из списка — место освобождается, iPhone включается.
  const galaxy = s.devices.find((d) => d.title === 'Galaxy S24')!;
  assert.ok(repo.forgetUserDevice(userId, galaxy.key));
  assert.deepEqual(repo.setUserDeviceState(userId, iphone.key, 'ok'), { ok: true });
  assert.equal(repo.countUserDevices(userId), 2);
});

test('без лимита — пускаем всех, но устройства видны', async () => {
  repo.updateUserFields(userId, { device_limit: null });
  for (const [h, m] of [['q1', 'Redmi Note 13'], ['q2', 'iPad Air'], ['q3', 'TECNO LJ9']] as const) {
    const r = await fetch(`${base}/sub/${token}`, { headers: happ(h, m) });
    assert.match(Buffer.from(await r.text(), 'base64').toString('utf8'), /fr1\.example\.test/);
  }
  assert.ok(repo.countUserDevices(userId) >= 5);
});
