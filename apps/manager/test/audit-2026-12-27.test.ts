// Регрессии по аудиту 27.12.2026 (панель 1.9.2) — на уровне HTTP:
//  - резервный пул не выдаётся человеку, исчерпавшему лимит трафика;
//  - из большой пачки диагностики сохраняются ПОСЛЕДНИЕ записи;
//  - страница подписки человека «только NoVPN» не предлагает чужие приложения;
//  - смена адреса сервера переносит его ключи и порты (хранятся по домену).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import type { AddressInfo } from 'node:net';
import type { Server as HttpServer } from 'node:http';

const tmp = path.join(os.tmpdir(), `novpn-audit1227-${process.pid}-${Math.floor(process.hrtime()[1])}`);
fs.mkdirSync(tmp, { recursive: true });
process.env.DATABASE_PATH = path.join(tmp, 'database.sqlite');
process.env.ENCRYPTION_KEY = '0'.repeat(64);
process.env.SESSION_SECRET = 'test-secret';
process.env.ADMIN_PASSWORD = 'test-admin-pass-audit1227';

const repo = await import('../src/repo.js');
const backup = await import('../src/backupRepo.js');
const { seedIfEmpty } = await import('../src/seed.js');
const { createApp } = await import('../src/app.js');

seedIfEmpty();

let server: HttpServer;
let base = '';
let seq = 0;

const mkUser = (patch: Record<string, unknown> = {}) => {
  seq += 1;
  const u = repo.insertUser({
    name: `Аудит-${seq}`, comment: '', category: null, tags: [], code: `au${String(seq).padStart(4, '0')}`,
    deviceLimit: null, expiresAt: null, trafficLimitGb: null, resetPolicy: 'never',
    allowedServers: [], allowedProtocols: ['xray'],
    ...patch,
  } as never);
  return { user: u, token: repo.getSubToken(u.id)! };
};

before(async () => {
  await new Promise<void>((resolve) => {
    server = createApp().listen(0, '127.0.0.1', () => {
      base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      resolve();
    });
  });
});
after(() => server?.close());

test('резервный пул: исчерпавшему лимит трафика не выдаётся', async () => {
  const ok = mkUser();
  assert.equal((await fetch(`${base}/sub/${ok.token}/backup`)).status, 200, 'в пределах лимита — отдаём');
  const over = mkUser({ trafficLimitGb: 10 });
  repo.updateUserFields(over.user.id, { traffic_used_gb: 10 });
  assert.equal((await fetch(`${base}/sub/${over.token}/backup`)).status, 404, 'лимит исчерпан — резерва нет');
});

test('диагностика: из пачки Android в 300 записей сохраняются последние', async () => {
  const { user, token } = mkUser();
  const items = Array.from({ length: 300 }, (_, i) => ({ at: `2026-12-27T10:00:${String(i % 60).padStart(2, '0')}`, kind: 'health', text: `запись ${i}` }));
  const r = await fetch(`${base}/sub/${token}/diag`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ items }) });
  assert.equal(r.status, 200);
  assert.equal(((await r.json()) as { saved: number }).saved, 300);
  assert.equal(backup.listClientDiag(user.id, 500)[0]!.text, 'запись 299', 'самая свежая запись дошла');
});

test('страница подписки: человеку «только NoVPN» чужие приложения не предлагаются', async () => {
  // Страница показывает только включённые клиенты с Xray и хотя бы одной платформой.
  const foreign = repo.listApps().find((a) => !/novpn/i.test(a.client) && a.enabled && a.compat.includes('xray') && a.platforms.length > 0);
  if (!foreign) return; // в каталоге нет чужих приложений — проверять нечего
  const open = mkUser();
  const only = mkUser({ appOnly: true });
  if (!repo.getUser(only.user.id)?.appOnly) repo.updateUserFields(only.user.id, { app_only: 1 });
  const page = async (t: string) => (await fetch(`${base}/sub/${t}`, { headers: { accept: 'text/html' } })).text();
  const card = `<div class="app-n">${foreign.client}</div>`;
  assert.ok((await page(open.token)).includes(card), 'обычному человеку приложение показано');
  assert.ok(!(await page(only.token)).includes(card), '«только NoVPN» — чужого приложения нет');
});

test('смена адреса сервера: ключи и порты переезжают на новое имя', async () => {
  const s = repo.insertServer({ name: 'Переезд', country: 'FI', host: 'old-host.example.test', protocols: ['xray'], endpointOk: true });
  repo.saveEndpointPorts(s.host, { xray: 8443 });
  const login = await fetch(`${base}/api/admin/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ password: 'test-admin-pass-audit1227' }) });
  const cookie = (login.headers.get('set-cookie') ?? '').split(';')[0]!;
  assert.ok(cookie, 'вход админа на тестовой панели');
  const r = await fetch(`${base}/api/admin/servers/${s.id}`, {
    method: 'PATCH', headers: { 'content-type': 'application/json', cookie }, body: JSON.stringify({ vpnHost: 'new-host.example.test' }),
  });
  assert.equal(r.status, 200);
  assert.equal(repo.getServer(s.id)!.host, 'new-host.example.test');
  assert.equal(repo.getEndpointPorts('new-host.example.test').xray, 8443, 'порт Xray сохранён под новым адресом');
  // Правка без смены адреса (форма всегда шлёт vpnHost) профиль не трогает.
  await fetch(`${base}/api/admin/servers/${s.id}`, { method: 'PATCH', headers: { 'content-type': 'application/json', cookie }, body: JSON.stringify({ vpnHost: 'new-host.example.test', name: 'Переезд 2' }) });
  assert.equal(repo.getEndpointPorts('new-host.example.test').xray, 8443);
});
