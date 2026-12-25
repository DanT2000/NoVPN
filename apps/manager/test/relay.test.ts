// Вход через промежуточный сервер (панель 1.7.12): скрипт пересыльщика на сервере и
// варианты «… через …» в подписках. Главное — подписка /full и meta.json идут 1:1
// (приложение сопоставляет профили по profileId) и вариант не смешивается с прямым
// входом того же сервера (свой serverId).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
import type { AddressInfo } from 'node:net';
import type { Server as HttpServer } from 'node:http';

const tmp = path.join(os.tmpdir(), `novpn-relay-${process.pid}-${Math.floor(process.hrtime()[1])}`);
fs.mkdirSync(tmp, { recursive: true });
process.env.DATABASE_PATH = path.join(tmp, 'database.sqlite');
process.env.ENCRYPTION_KEY = '0'.repeat(64);
process.env.SESSION_SECRET = 'test-secret';

const repo = await import('../src/repo.js');
const { seedIfEmpty } = await import('../src/seed.js');
const { createApp } = await import('../src/app.js');
const { relayXrayConfig, relayApplyScript, relayCheckScript, parseRelayCheck } = await import('../src/services/sshServer.js');
const { relayRemark, cleanRelayName, cleanRelayIcon } = await import('@novpn/shared');
const { db } = await import('../src/db.js');
const { recheckDueRelays, checkRelayAndSave } = await import('../src/services/relays.js');

seedIfEmpty();

const OWN_UA = { 'user-agent': 'v2rayNG/1.9.5' };
const LINK = 'vless://u-1@exit.example.test:443?type=tcp&security=reality&pbk=PBKPBKPBK&sid=ab12&sni=cdn.dodostatic.net&fp=edge&flow=xtls-rprx-vision#NoVPN%20Claude';

let server: HttpServer;
let base = '';
let token = '';
let exitId = '';
let viaId = '';
let userId = '';

before(async () => {
  const exit = repo.insertServer({ name: 'Франция Claude', country: '🇫🇷 Франция', host: 'exit.example.test', protocols: ['xray'], endpointOk: true });
  const via = repo.insertServer({ name: 'Франция 1', country: '🇫🇷 Франция', host: 'via.example.test', protocols: ['xray'], endpointOk: true });
  exitId = exit.id;
  viaId = via.id;
  repo.setEndpointConfig(exit.host, { profiles: 'both' });
  const user = repo.insertUser({
    name: 'Каскад', comment: '', category: null, tags: [], code: 'relay1',
    deviceLimit: 5, expiresAt: null, trafficLimitGb: null, resetPolicy: 'never',
    allowedServers: [exit.id], allowedProtocols: ['xray'],
  });
  userId = user.id;
  repo.insertDevice({ userId: user.id, name: 'Телефон', serverId: exit.id, protocol: 'xray', uuid: 'u-1', publicKey: 'pbk', link: LINK });
  token = repo.getSubToken(user.id)!;
  await new Promise<void>((resolve) => {
    server = createApp().listen(0, '127.0.0.1', () => {
      base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      resolve();
    });
  });
});
after(() => server?.close());

const setRelay = (patch: Partial<import('@novpn/shared').ServerRelay> = {}) =>
  repo.setServerRelays(exitId, [{ id: 'r_test1', viaServerId: viaId, port: 2053, enabled: true, createdAt: '2026-12-20T00:00:00.000Z', ...patch }]);

const meta = async () => {
  const r = await fetch(`${base}/sub/${token}/meta.json`, { headers: OWN_UA });
  assert.equal(r.status, 200);
  return (await r.json()) as { profiles: Array<Record<string, any>> };
};
const full = async (): Promise<any[]> => {
  const r = await fetch(`${base}/sub/${token}/full`, { headers: OWN_UA });
  assert.equal(r.status, 200);
  const j = await r.json();
  return Array.isArray(j) ? j : [j];
};
const outboundHosts = (cfg: any): string[] =>
  (cfg.outbounds ?? []).flatMap((o: any) => (o.settings?.vnext ?? []).map((v: any) => `${v.address}:${v.port}`));

// ── скрипт на сервере ──

test('конфиг пересыльщика: порт промежуточного → адрес и порт Xray выхода', () => {
  const cfg = JSON.parse(relayXrayConfig([{ port: 2053, exitHost: 'exit.example.test', exitPort: 443 }]));
  assert.equal(cfg.inbounds.length, 1);
  assert.deepEqual(
    { port: cfg.inbounds[0].port, listen: cfg.inbounds[0].listen, protocol: cfg.inbounds[0].protocol, settings: cfg.inbounds[0].settings },
    { port: 2053, listen: '0.0.0.0', protocol: 'dokodemo-door', settings: { address: 'exit.example.test', port: 443, network: 'tcp' } },
  );
  assert.equal(cfg.outbounds[0].protocol, 'freedom');
  assert.equal(JSON.parse(relayXrayConfig([{ port: 2053, exitHost: '1.2.3.4', exitPort: 8443 }], 'tunnel')).inbounds[0].protocol, 'tunnel');
});

test('скрипт применения: публикует все порты, пустой набор убирает контейнер', () => {
  const s = relayApplyScript([
    { port: 2053, exitHost: 'exit.example.test', exitPort: 443 },
    { port: 2083, exitHost: '5.6.7.8', exitPort: 8443 },
  ]);
  assert.match(s, /-p 2053:2053 -p 2083:2083/);
  assert.match(s, /--restart always/);
  assert.match(s, /RELAY_OK=2/);
  assert.match(s, /amnezia-xray/); // берёт образ основного Xray
  const off = relayApplyScript([]);
  assert.match(off, /docker rm -f novpn-relay/);
  assert.match(off, /RELAY_OK=0/);
});

test('скрипт применения отвергает подстановку в shell, повтор порта и порт SSH', () => {
  assert.throws(() => relayApplyScript([{ port: 2053, exitHost: 'x.test;rm -rf /', exitPort: 443 }]));
  assert.throws(() => relayApplyScript([{ port: 2053, exitHost: '$(id).test', exitPort: 443 }]));
  assert.throws(() => relayApplyScript([{ port: 22, exitHost: 'a.test', exitPort: 443 }]));
  assert.throws(() => relayApplyScript([{ port: 2053, exitHost: 'a.test', exitPort: 443 }, { port: 2053, exitHost: 'b.test', exitPort: 443 }]));
  assert.throws(() => relayCheckScript(2053, 'a.test`id`'));
});

const sh = spawnSync('bash', ['--version']);
test('скрипты пересыльщика проходят bash -n', { skip: sh.error ? 'bash недоступен' : false }, () => {
  const scripts = [
    relayApplyScript([{ port: 2053, exitHost: 'exit.example.test', exitPort: 443 }]),
    relayApplyScript([]),
    relayCheckScript(2053, 'cdn.dodostatic.net'),
  ];
  scripts.forEach((body, i) => {
    const f = path.join(tmp, `relay-${i}.sh`);
    fs.writeFileSync(f, body);
    const r = spawnSync('bash', ['-n', f], { encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
  });
});

test('проверка цепочки: любой HTTP-код — путь жив; 000 или нет контейнера — нет', () => {
  assert.deepEqual(parseRelayCheck('RELAY_RUNNING=1\nRELAY_CODE=301\n'), { ok: true, error: null });
  assert.equal(parseRelayCheck('RELAY_RUNNING=1\nRELAY_CODE=000\n').ok, false);
  assert.equal(parseRelayCheck('RELAY_RUNNING=0\nRELAY_CODE=200\n').ok, false);
});

// ── подписки ──

test('без входов подписка прежняя: два профиля сервера', async () => {
  repo.setServerRelays(exitId, []);
  const m = await meta();
  assert.deepEqual(m.profiles.map((p) => p.profileId), [exitId, `${exitId}:full`]);
  assert.equal((await full()).length, 2);
});

test('вход через промежуточный: в meta.json и /full те же профили в том же порядке', async () => {
  setRelay();
  const m = await meta();
  const sid = `${exitId}~r_test1`;
  assert.deepEqual(m.profiles.map((p) => p.profileId), [exitId, `${exitId}:full`, sid, `${sid}:full`]);
  const relayProfile = m.profiles[2]!;
  assert.equal(relayProfile.serverId, sid, 'свой serverId — приложение не смешает с прямым входом');
  assert.equal(relayProfile.host, 'via.example.test');
  assert.match(relayProfile.remark, /Франция Claude через Франция 1 · Умная маршрутизация$/);
  // Приложения NoVPN берут имя сервера до первого « · » — вариант не должен совпасть с прямым.
  const appName = (r: string) => r.split(' · ')[0]!.trim();
  assert.equal(appName(relayProfile.remark), '🇫🇷🔀 Франция Claude через Франция 1');
  assert.notEqual(appName(relayProfile.remark), appName(m.profiles[0]!.remark));
  assert.match(relayProfile.subLink, new RegExp(`/server/${exitId}/full\\?via=r_test1$`));
  assert.match(m.profiles[3]!.subLink, /\?via=r_test1&profile=full$/);

  const cfgs = await full();
  assert.deepEqual(cfgs.map((c) => c.meta?.novpn?.profileId), m.profiles.map((p) => p.profileId));
  assert.deepEqual(outboundHosts(cfgs[0]), ['exit.example.test:443']);
  assert.deepEqual(outboundHosts(cfgs[2]), ['via.example.test:2053']);
  assert.equal(cfgs[2].meta.novpn.host, 'via.example.test');
  assert.match(cfgs[2].remarks, /через Франция 1/);
  // Reality и uuid — выхода: промежуточный ничего не расшифровывает.
  const vnext = cfgs[2].outbounds.find((o: any) => o.settings?.vnext).settings.vnext[0];
  assert.equal(vnext.users[0].id, 'u-1');
  const rs = cfgs[2].outbounds.find((o: any) => o.settings?.vnext).streamSettings.realitySettings;
  assert.equal(rs.serverName, 'cdn.dodostatic.net');
});

test('пер-серверная подписка ?via= отдаёт вход через промежуточный, чужой id — 404', async () => {
  setRelay();
  const r = await fetch(`${base}/sub/${token}/server/${exitId}/full?via=r_test1&profile=full`, { headers: OWN_UA });
  assert.equal(r.status, 200);
  const cfg = await r.json();
  assert.deepEqual(outboundHosts(cfg), ['via.example.test:2053']);
  assert.equal(cfg.meta.novpn.profileId, `${exitId}~r_test1:full`);
  const bad = await fetch(`${base}/sub/${token}/server/${exitId}/full?via=r_nope`, { headers: OWN_UA });
  assert.equal(bad.status, 404);
});

test('ссылки для чужих приложений: вариант с адресом промежуточного и подписью — последним', async () => {
  setRelay();
  const r = await fetch(`${base}/sub/${token}`, { headers: { 'user-agent': 'Happ/3.0' } });
  assert.equal(r.status, 200);
  const links = Buffer.from(await r.text(), 'base64').toString('utf8').split('\n');
  assert.equal(links.length, 2);
  assert.match(links[0]!, /@exit\.example\.test:443\?/);
  assert.match(links[1]!, /^vless:\/\/u-1@via\.example\.test:2053\?.*sni=cdn\.dodostatic\.net/);
  assert.equal(decodeURIComponent(links[1]!.split('#')[1]!), '🇫🇷🔀 Франция Claude через Франция 1');
});

// ── название и значок ──

test('название варианта: по умолчанию «X через Y» с 🔀, своё — чистится как в приложении', () => {
  const exit = { name: 'Франция-Claude', country: '🇫🇷 Франция' };
  assert.equal(relayRemark(exit, {}, 'Франция 1'), '🇫🇷🔀 Франция-Claude через Франция 1');
  assert.equal(relayRemark(exit, { name: 'Франция резерв' }, 'Франция 1'), '🇫🇷🔀 Франция резерв');
  assert.equal(relayRemark(exit, { name: 'Франция резерв', icon: '' }, 'Франция 1'), '🇫🇷 Франция резерв');
  assert.equal(relayRemark(exit, { icon: '🛡️' }, 'Франция 1'), '🇫🇷🛡️ Франция-Claude через Франция 1');
  assert.equal(relayRemark({ name: 'Дом', country: null }, {}, 'Франция 1'), '🔀 Дом через Франция 1');
  // « · », скобки и стрелки приложение выкинет (а на « · » ещё и обрежет имя) — не храним их.
  assert.equal(cleanRelayName('Франция (резерв) · через → Рига'), 'Франция резерв через Рига');
  assert.equal(cleanRelayName('   '), '');
  assert.equal(cleanRelayName('x'.repeat(60)).length, 40);
  assert.equal(cleanRelayIcon('🔀'), '🔀');
  assert.equal(cleanRelayIcon('🇫🇷'), '🇫🇷');
  assert.equal(cleanRelayIcon(''), '');
  assert.equal(cleanRelayIcon('abc'), null);
  assert.equal(cleanRelayIcon('🔀x'), null);
});

test('своё название и значок доходят до meta.json, /full и ссылок', async () => {
  setRelay({ name: 'Франция резерв', icon: '🛡️' });
  const m = await meta();
  assert.equal(m.profiles[2]!.remark, '🇫🇷🛡️ Франция резерв · Умная маршрутизация');
  assert.equal(m.profiles[3]!.remark, '🇫🇷🛡️ Франция резерв');
  const cfgs = await full();
  assert.match(cfgs[2].remarks, /^🇫🇷🛡️ Франция резерв/);
  const r = await fetch(`${base}/sub/${token}`, { headers: { 'user-agent': 'Happ/3.0' } });
  const links = Buffer.from(await r.text(), 'base64').toString('utf8').split('\n');
  assert.equal(decodeURIComponent(links[1]!.split('#')[1]!), '🇫🇷🛡️ Франция резерв');
});

test('панель не видит выход (его адрес режут) — вход через промежуточный всё равно «в сети»', async () => {
  setRelay({ ok: true });
  db.prepare("UPDATE servers SET agent = 'offline' WHERE id = ?").run(exitId);
  db.prepare("UPDATE servers SET agent = 'online' WHERE id = ?").run(viaId);
  let m = await meta();
  assert.equal(m.profiles[0]!.online, false, 'прямой вход — нет связи');
  assert.equal(m.profiles[2]!.online, true, 'вход через промежуточный — в сети');
  assert.equal(m.profiles.length, 4, 'и в подписке он есть, хотя выход «нет связи»');
  // Цепочка провалила проверку — вариант честно «не в сети».
  setRelay({ ok: false, error: 'нет ответа' });
  m = await meta();
  assert.equal(m.profiles[2]!.online, false);
});

test('фоновая перепроверка не трогает промежуточный без SSH-доступа', async () => {
  setRelay({ checkedAt: null });
  assert.equal(await recheckDueRelays(), 0);
});

test('выключенный, чужой по списку людей или отвязанный промежуточный — не показывается', async () => {
  setRelay({ enabled: false });
  assert.equal((await meta()).profiles.length, 2);
  setRelay({ userIds: ['u_someone_else'] });
  assert.equal((await meta()).profiles.length, 2);
  setRelay({ userIds: [userId] });
  assert.equal((await meta()).profiles.length, 4);
  setRelay();
  repo.detachServer(viaId);
  assert.equal((await meta()).profiles.length, 2);
  assert.equal((await full()).length, 2);
});

test('удалённый промежуточный сервер убирается из входов выхода', () => {
  setRelay();
  assert.equal(repo.relaysOnVia(viaId).length, 1);
  repo.dropRelaysVia(viaId);
  assert.equal(repo.getServer(exitId)!.relays!.length, 0);
});

test('панель не зашла на промежуточный по SSH — вход не объявляется сломанным', async () => {
  const exit = repo.insertServer({ name: 'Выход-SSH', country: 'XX', host: 'exit-ssh.example.test', protocols: ['xray'], endpointOk: true });
  const via = repo.insertServer({ name: 'Вход-SSH', country: 'XX', host: 'via-ssh.example.test', protocols: ['xray'], endpointOk: true });
  repo.setServerRelays(exit.id, [{ id: 'r_ssh', viaServerId: via.id, port: 2099, enabled: true, createdAt: new Date().toISOString(), ok: true, error: null, checkedAt: null }]);
  // В тестах SSH нет: проверка не состоится — как при потере пакетов на пути от панели.
  const after = await checkRelayAndSave(repo.getServer(exit.id)!, 'r_ssh', { settle: true, settleMs: 1 });
  const r = after!.relays!.find((x) => x.id === 'r_ssh')!;
  assert.equal(r.ok, true, 'прежний «работает» сохраняется');
  assert.equal(r.error, null);
  assert.match(r.checkError ?? '', /Не удалось проверить/);
  assert.ok(r.checkedAt, 'срок перепроверки сдвинут — не долбим сервер каждую минуту');
});
