// Ссылки подписки всегда https для публичного домена (06.12.2026). У человека Роберта Android
// написал «CLEARTEXT communication to vpn.dev.appswire.ru not permitted»: приложение взяло
// адрес подписки из /api/public/resolve, а панель строила его из X-Forwarded-Proto прокси
// («http»), не глядя на домен из настроек. Android открытый HTTP не пускает вовсе.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import type { AddressInfo } from 'node:net';
import type { Server as HttpServer } from 'node:http';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'novpn-pburl-'));
process.env.DATABASE_PATH = path.join(tmp, 'database.sqlite');
process.env.ENCRYPTION_KEY = '0'.repeat(64);
process.env.SESSION_SECRET = 'test-secret';

const repo = await import('../src/repo.js');
const { createApp } = await import('../src/app.js');

let server: HttpServer;
let base = '';
before(async () => {
  await new Promise<void>((resolve) => {
    server = createApp().listen(0, '127.0.0.1', () => {
      base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      resolve();
    });
  });
});
after(() => server?.close());

const setDomain = (domain: string) => repo.saveSettings({ ...repo.getSettings(), domain });

test('домен не задан: публичный адрес из прокси с «http» становится https', () => {
  setDomain('');
  assert.equal(repo.publicBaseUrl('http://vpn.dev.appswire.ru'), 'https://vpn.dev.appswire.ru');
  assert.equal(repo.publicBaseUrl('http://panel.example.org:8443'), 'https://panel.example.org:8443');
  assert.equal(repo.publicBaseUrl('https://vpn.dev.appswire.ru'), 'https://vpn.dev.appswire.ru');
});

test('локальные адреса и голый IP остаются как есть — там https может не быть', () => {
  setDomain('');
  for (const o of ['http://localhost:3000', 'http://127.0.0.1:3000', 'http://192.168.2.15:3000', 'http://10.0.0.5', 'http://172.20.1.2:80', 'http://203.0.113.5', 'http://panel.lan', 'http://box.local', 'http://dev.localhost:5173', 'http://site.test', 'http://[::1]:3000'])
    assert.equal(repo.publicBaseUrl(o), o, o);
});

test('домен в настройках главнее, явный http в настройках не трогаем', () => {
  setDomain('vpn.example.org');
  assert.equal(repo.publicBaseUrl('http://other.example.org'), 'https://vpn.example.org');
  setDomain('http://plain.example.org');
  assert.equal(repo.publicBaseUrl('https://x.example.org'), 'http://plain.example.org', 'админ сам так задал');
  setDomain('');
});

test('/api/public/resolve: за прокси с «http» отдаёт https-адреса и учитывает домен', async () => {
  setDomain('');
  const u = repo.insertUser({
    name: 'Резолв', comment: '', category: '', tags: [], code: '990001',
    deviceLimit: null, expiresAt: null, trafficLimitGb: null, resetPolicy: 'never',
    allowedServers: [], allowedProtocols: ['xray'], allowedProxies: [],
  } as any);
  const access = repo.getAccessToken(u.id) ?? repo.resetAccessToken(u.id);
  const sub = repo.getSubToken(u.id) ?? repo.resetSubToken(u.id);
  const get = async () => {
    const r = await fetch(`${base}/api/public/resolve?token=${encodeURIComponent(access)}`, {
      headers: { 'x-forwarded-proto': 'http', 'x-forwarded-host': 'vpn.dev.appswire.ru' },
    });
    assert.equal(r.status, 200);
    return (await r.json()) as { sub: string; full: string; meta: string };
  };
  const a = await get();
  assert.equal(a.sub, `https://vpn.dev.appswire.ru/sub/${sub}`);
  assert.equal(a.full, `https://vpn.dev.appswire.ru/sub/${sub}/full`);
  assert.equal(a.meta, `https://vpn.dev.appswire.ru/sub/${sub}/meta.json`);
  setDomain('vpn.example.org');
  const b = await get();
  assert.equal(b.sub, `https://vpn.example.org/sub/${sub}`, 'домен из настроек главнее заголовков прокси');
  setDomain('');
});
