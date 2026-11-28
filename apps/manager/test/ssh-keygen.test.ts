// Ключ для перевода сервера с пароля на SSH-ключ создаётся прямо в панели (28.11.2026):
// владелец хранит ключ в менеджере паролей (копирует текст), другие — файлом. Ключ —
// ed25519 в формате OpenSSH: годится и для `ssh -i`, и для самой панели (ssh2).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import type { AddressInfo } from 'node:net';
import type { Server as HttpServer } from 'node:http';
import ssh2 from 'ssh2';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'novpn-sshkeygen-'));
process.env.DATABASE_PATH = path.join(tmp, 'database.sqlite');
process.env.ENCRYPTION_KEY = '0'.repeat(64);
process.env.SESSION_SECRET = 'test-secret';
process.env.ADMIN_PASSWORD = 'test-admin-pass-sshkeygen';

const { generateSshKey } = await import('../src/services/sshServer.js');
const { createApp } = await import('../src/app.js');

let server: HttpServer;
let base = '';
let cookie = '';
before(async () => {
  await new Promise<void>((resolve) => {
    server = createApp().listen(0, '127.0.0.1', () => {
      base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      resolve();
    });
  });
  const login = await fetch(`${base}/api/admin/login`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ password: 'test-admin-pass-sshkeygen' }),
  });
  cookie = (login.headers.get('set-cookie') ?? '').split(';')[0]!;
  assert.ok(cookie, 'вход админа на тестовой панели');
});
after(() => server?.close());

test('ключ ed25519 в формате OpenSSH, панель его читает, публичная часть совпадает', () => {
  const k = generateSshKey('Роберт Helsinki #1');
  assert.match(k.privateKey, /^-----BEGIN OPENSSH PRIVATE KEY-----\n[\s\S]+\n-----END OPENSSH PRIVATE KEY-----\n$/);
  assert.match(k.publicKey, /^ssh-ed25519 [A-Za-z0-9+/]+=* novpn-[A-Za-z0-9._-]+$/);
  // Подпись — только латиница: кириллица и пробелы в комментарии ключа ломают часть клиентов.
  assert.match(k.publicKey, / novpn-helsinki-1-\d{8}$/);
  const parsed = ssh2.utils.parseKey(k.privateKey);
  assert.ok(parsed && !(parsed instanceof Error), 'панель (ssh2) читает созданный ключ');
  const key = Array.isArray(parsed) ? parsed[0]! : parsed;
  assert.equal(key.type, 'ssh-ed25519');
  assert.equal(k.publicKey.split(' ')[1], key.getPublicSSH().toString('base64'));
  assert.notEqual(generateSshKey('x').privateKey, k.privateKey, 'каждый раз новый ключ');
  assert.match(generateSshKey('Роберт').publicKey, / novpn-server-\d{8}$/, 'имя без латиницы — «server»');
});

test('выдача ключа: только админу и без кэширования', async () => {
  const anon = await fetch(`${base}/api/admin/ssh-keygen`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
  assert.equal(anon.status, 401);
  const r = await fetch(`${base}/api/admin/ssh-keygen`, {
    method: 'POST', headers: { 'content-type': 'application/json', cookie }, body: JSON.stringify({ label: 'Франция 1' }),
  });
  assert.equal(r.status, 200);
  assert.match(r.headers.get('cache-control') ?? '', /no-store/);
  const b = (await r.json()) as { privateKey: string; publicKey: string };
  assert.match(b.privateKey, /BEGIN OPENSSH PRIVATE KEY/);
  assert.match(b.publicKey, /^ssh-ed25519 \S+ novpn-1-\d{8}$/);
});
