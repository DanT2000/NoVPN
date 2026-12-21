// Прокси-аккаунты: доступные типы (права ∩ установлено), CRUD, сборка view с
// эндпоинтами по портам сервера и разрешениям пользователя.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';

const tmp = path.join(os.tmpdir(), `novpn-px-${process.pid}-${Math.floor(process.hrtime()[1])}`);
fs.mkdirSync(tmp, { recursive: true });
process.env.DATABASE_PATH = path.join(tmp, 'database.sqlite');
process.env.ENCRYPTION_KEY = '0'.repeat(64);
process.env.SESSION_SECRET = 'test-secret';

const repo = await import('../src/repo.js');
const kv = await import('../src/services/keyvault.js');
const { encryptSecret } = await import('../src/lib/crypto.js');

let seq = 0;
function seed(allowedProxies: Array<'http' | 'https' | 'socks5'>) {
  seq += 1;
  const server = repo.insertServer({
    name: `S${seq}`, country: null, host: `px${seq}.example`, protocols: ['http', 'socks5', 'https'], endpointOk: true,
  });
  kv.saveServerProxy(server.host, {
    user: 'novpn', pass: 'shared', httpPort: 8080, socksPort: 1080, httpsPort: 8443, httpsHost: `secure-${server.host}`,
  });
  const user = repo.insertUser({
    name: `U${seq}`, comment: '', category: null, tags: [], code: `c${seq}`,
    deviceLimit: null, expiresAt: null, trafficLimitGb: null, resetPolicy: 'never',
    allowedServers: [server.id], allowedProtocols: ['xray'], allowedProxies,
  });
  return { server, user };
}

test('availableProxyTypes = разрешено пользователю ∩ установлено на сервере', () => {
  const { server, user } = seed(['http', 'https']); // socks5 не разрешён пользователю
  const types = repo.availableProxyTypes(user, server);
  assert.deepEqual([...types].sort(), ['http', 'https']);
});

test('CRUD аккаунта: insert → findActive → deactivate', () => {
  const { server, user } = seed(['http']);
  const row = repo.insertProxyAccountRow({ userId: user.id, serverId: server.id, login: 'u-abc', passEnc: encryptSecret('secret123') });
  const found = repo.findActiveProxyAccount(user.id, server.id);
  assert.ok(found);
  assert.equal(found!.id, row.id);
  repo.deactivateProxyAccount(row.id);
  assert.equal(repo.findActiveProxyAccount(user.id, server.id), null);
});

test('учёт трафика: накопление и суточный сброс', () => {
  const { server, user } = seed(['http']);
  const row = repo.insertProxyAccountRow({ userId: user.id, serverId: server.id, login: 'u-traf', passEnc: encryptSecret('p') });
  // Эмуляция цикла sync: raw — сегодняшний суммарный трафик, копим прирост.
  function tick(raw: number) {
    const prev = repo.getProxyCounters(row.id);
    const delta = raw >= prev.rxRaw ? raw - prev.rxRaw : raw; // падение = ротация суток
    repo.updateProxyAccountTraffic(row.id, { receivedBytes: prev.total + delta, sentBytes: 0, rxRaw: raw });
  }
  tick(1000); // первый замер
  tick(3000); // прирост 2000
  assert.equal(repo.getProxyCounters(row.id).total, 3000);
  tick(500); // лог сброшен (новый день) → прибавляем весь raw
  assert.equal(repo.getProxyCounters(row.id).total, 3500);
  assert.equal(repo.buildProxyAccountView(repo.getProxyAccountRow(row.id)!)!.trafficGb, 3500 / 1e9);
});

test('buildProxyAccountView: пароль расшифрован, эндпоинты по правам пользователя', () => {
  const { server, user } = seed(['http', 'https']); // без socks
  const row = repo.insertProxyAccountRow({ userId: user.id, serverId: server.id, login: 'u-xyz', passEnc: encryptSecret('p@ss') });
  const view = repo.buildProxyAccountView(row)!;
  assert.equal(view.password, 'p@ss');
  const types = view.endpoints.map((e) => e.type).sort();
  assert.deepEqual(types, ['http', 'https']); // socks5 исключён — не разрешён пользователю
  const https = view.endpoints.find((e) => e.type === 'https')!;
  assert.equal(https.host, `secure-${server.host}`); // домен сертификата
  assert.equal(https.port, 8443);
  const http = view.endpoints.find((e) => e.type === 'http')!;
  assert.equal(http.port, 8080);
});

// 21.12.2026: владелец оставил себе одну «Францию-Claude», а в кабинете висели прокси
// «Франции 1» и удалённого сервера — сужение доступа снимало только VPN-конфиги.
test('прокси вне разрешённого: скрыт в кабинете и попадает в очередь на снятие', () => {
  const { server: a, user } = seed(['http']);
  const { server: b } = seed(['http']);
  const inA = repo.insertProxyAccountRow({ userId: user.id, serverId: a.id, login: 'u-in', passEnc: encryptSecret('p') });
  const inB = repo.insertProxyAccountRow({ userId: user.id, serverId: b.id, login: 'u-out', passEnc: encryptSecret('p') });

  const shown = repo.listProxyAccountsOfUser(user.id).map((x) => x.id);
  assert.deepEqual(shown, [inA.id], 'в кабинете — только прокси разрешённого сервера');
  const queue = repo.listProxyAccountsOutOfScope().filter((x) => x.userId === user.id).map((x) => x.id);
  assert.deepEqual(queue, [inB.id], 'на снятие — прокси сервера вне списка');

  // Снятые галочки типов прокси логин разрешённого сервера НЕ снимают (живой трафик).
  repo.updateUserFields(user.id, { allowed_proxies: '[]' });
  assert.ok(!repo.listProxyAccountsOutOfScope().some((x) => x.id === inA.id));

  // Сервер убрали из списка — логин уходит в очередь.
  repo.updateUserFields(user.id, { allowed_servers: '[]' });
  const all = repo.listProxyAccountsOutOfScope().filter((x) => x.userId === user.id).map((x) => x.id).sort();
  assert.deepEqual(all, [inA.id, inB.id].sort());

  // Снятый логин больше не в очереди.
  repo.deactivateProxyAccount(inB.id);
  assert.ok(!repo.listProxyAccountsOutOfScope().some((x) => x.id === inB.id));
});

test('proxyInScope: логин положен, пока сервер в списке разрешённых', () => {
  assert.equal(repo.proxyInScope('s1', ['s1']), true);
  assert.equal(repo.proxyInScope('s2', ['s1']), false);
  assert.equal(repo.proxyInScope('s1', []), false);
});
