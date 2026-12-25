// Входы-цепочки (панель 1.8.0): купленный прокси, чужой сервер ссылкой, подписка со
// списком серверов. Главное:
//  - строки продавцов разбираются как в приложении для ПК;
//  - вариант уходит только тем, кто умеет цепочку (Happ, NoVPN Windows 0.3.55+, Android
//    0.2.18+): старое приложение подключалось бы напрямую под именем «через прокси»;
//  - в конфиге основной канал набирается через вход (sockopt.dialerProxy), адрес выхода прежний;
//  - панель проверяет прокси сама: через него до сервера и TLS-рукопожатие.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import net from 'node:net';
import tls from 'node:tls';
import { spawnSync } from 'node:child_process';
import type { AddressInfo } from 'node:net';
import type { Server as HttpServer } from 'node:http';

const tmp = path.join(os.tmpdir(), `novpn-entries-${process.pid}-${Math.floor(process.hrtime()[1])}`);
fs.mkdirSync(tmp, { recursive: true });
process.env.DATABASE_PATH = path.join(tmp, 'database.sqlite');
process.env.ENCRYPTION_KEY = '0'.repeat(64);
process.env.SESSION_SECRET = 'test-secret';
process.env.ADMIN_PASSWORD = 'test-admin-pass-entries';

const repo = await import('../src/repo.js');
const { seedIfEmpty } = await import('../src/seed.js');
const { createApp } = await import('../src/app.js');
const shared = await import('@novpn/shared');
const { parseEntryLine, parseEntryLines, entryProxyUrl, entryOutbound, linkOutbound, relayItemKey, buildWhitelistXrayConfig } = shared;
const { probeProxy, probeLink } = await import('../src/services/entries.js');

seedIfEmpty();

const LINK = 'vless://u-1@exit.example.test:443?type=tcp&security=reality&pbk=PBKPBKPBK&sid=ab12&sni=cdn.dodostatic.net&fp=edge&flow=xtls-rprx-vision#NoVPN%20Claude';
const NEW_WIN = { 'user-agent': 'v2rayNG/1.9.5', 'x-novpn-app': 'windows/0.3.55' };
const OLD_WIN = { 'user-agent': 'v2rayNG/1.9.5', 'x-novpn-app': 'windows/0.3.54' };
const OLD_UA = { 'user-agent': 'v2rayNG/1.9.5' };
const HAPP = { 'user-agent': 'Happ/3.0' };

let server: HttpServer;
let base = '';
let token = '';
let exitId = '';

before(async () => {
  const exit = repo.insertServer({ name: 'Франция Claude', country: '🇫🇷 Франция', host: 'exit.example.test', protocols: ['xray'], endpointOk: true });
  exitId = exit.id;
  repo.setEndpointConfig(exit.host, { profiles: 'both' });
  const user = repo.insertUser({
    name: 'Цепочка', comment: '', category: null, tags: [], code: 'chain1',
    deviceLimit: 5, expiresAt: null, trafficLimitGb: null, resetPolicy: 'never',
    allowedServers: [exit.id], allowedProtocols: ['xray'],
  });
  repo.insertDevice({ userId: user.id, name: 'ПК', serverId: exit.id, protocol: 'xray', uuid: 'u-1', publicKey: 'pbk', link: LINK });
  token = repo.getSubToken(user.id)!;
  await new Promise<void>((resolve) => {
    server = createApp().listen(0, '127.0.0.1', () => {
      base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      resolve();
    });
  });
});
after(() => server?.close());

const PROXY_URL = 'socks5://user1:p%40ss@1.2.3.4:1080';
const setProxyEntry = (patch: Partial<import('@novpn/shared').ServerRelay> = {}) =>
  repo.setServerRelays(exitId, [
    { id: 'r_px', kind: 'proxy', viaServerId: '', port: 0, url: PROXY_URL, label: 'Москва', enabled: true, createdAt: '2026-12-25T00:00:00.000Z', ...patch },
  ]);

const meta = async (h: Record<string, string>) => {
  const r = await fetch(`${base}/sub/${token}/meta.json`, { headers: h });
  assert.equal(r.status, 200);
  return (await r.json()) as { profiles: Array<Record<string, any>> };
};
const full = async (h: Record<string, string>): Promise<any[]> => {
  const r = await fetch(`${base}/sub/${token}/full`, { headers: h });
  assert.equal(r.status, 200);
  const j = await r.json();
  return Array.isArray(j) ? j : [j];
};

// ── разбор строк ──

test('строки продавцов прокси: все привычные виды', () => {
  const p = (s: string) => {
    const r = parseEntryLine(s);
    assert.ok(!('error' in r) && r.kind === 'proxy', `${s} → ${JSON.stringify(r)}`);
    return r.proxy;
  };
  assert.deepEqual(p('1.2.3.4:8000:login:pass'), { scheme: null, host: '1.2.3.4', port: 8000, user: 'login', pass: 'pass' });
  assert.deepEqual(p('login:pass:1.2.3.4:8000'), { scheme: null, host: '1.2.3.4', port: 8000, user: 'login', pass: 'pass' });
  assert.deepEqual(p('login:pass@1.2.3.4:8000'), { scheme: null, host: '1.2.3.4', port: 8000, user: 'login', pass: 'pass' });
  assert.deepEqual(p('1.2.3.4:8000@login:pass'), { scheme: null, host: '1.2.3.4', port: 8000, user: 'login', pass: 'pass' });
  assert.deepEqual(p('1.2.3.4:8000:login:p@ss'), { scheme: null, host: '1.2.3.4', port: 8000, user: 'login', pass: 'p@ss' });
  assert.deepEqual(p('1.2.3.4:8000'), { scheme: null, host: '1.2.3.4', port: 8000, user: null, pass: null });
  assert.deepEqual(p('socks5://u:p%40ss@proxy.example.ru:1080'), { scheme: 'socks5', host: 'proxy.example.ru', port: 1080, user: 'u', pass: 'p@ss' });
  assert.deepEqual(p('http://u:p@1.2.3.4:3128'), { scheme: 'http', host: '1.2.3.4', port: 3128, user: 'u', pass: 'p' });
  assert.deepEqual(p('https://1.2.3.4:443/'), { scheme: 'https', host: '1.2.3.4', port: 443, user: null, pass: null });
});

test('адрес подписки, ссылки и мусор', () => {
  const sub = parseEntryLine('https://provider.example/api/sub/AbC123');
  assert.equal(!('error' in sub) && sub.kind, 'sub');
  assert.equal(!('error' in parseEntryLine('https://provider.example')) && (parseEntryLine('https://provider.example') as any).kind, 'sub');
  const l = parseEntryLine('vless://id@srv.example:8443?security=tls&type=ws&path=%2Fws&sni=srv.example#Петр');
  assert.ok(!('error' in l) && l.kind === 'link');
  assert.equal((l as any).host, 'srv.example');
  assert.equal((l as any).port, 8443);
  assert.equal((l as any).name, 'Петр');
  assert.ok('error' in parseEntryLine('socks5://1.2.3.4:1080/path'));
  assert.ok('error' in parseEntryLine('ftp://1.2.3.4:21'));
  assert.ok('error' in parseEntryLine('привет'));
  assert.ok('error' in parseEntryLine('1.2.3.4:99999'));
  // Несколько строк: пустые и #комментарии пропускаем.
  assert.equal(parseEntryLines('1.2.3.4:1:a:b\n\n# мой\nsocks5://5.6.7.8:1080\n').length, 2);
});

test('канонический адрес прокси экранирует логин и пароль и разбирается обратно', () => {
  const url = entryProxyUrl({ scheme: null, host: '1.2.3.4', port: 1080, user: 'u@x', pass: 'p:a/ss' }, 'socks5');
  assert.equal(url, 'socks5://u%40x:p%3Aa%2Fss@1.2.3.4:1080');
  const back = parseEntryLine(url);
  assert.ok(!('error' in back) && back.kind === 'proxy');
  assert.equal((back as any).proxy.user, 'u@x');
  assert.equal((back as any).proxy.pass, 'p:a/ss');
});

test('исходящее Xray: прокси и ссылки всех видов', () => {
  assert.deepEqual(entryOutbound('socks5://u:p@1.2.3.4:1080'), { protocol: 'socks', settings: { servers: [{ address: '1.2.3.4', port: 1080, users: [{ user: 'u', pass: 'p' }] }] } });
  assert.deepEqual(entryOutbound('http://1.2.3.4:3128'), { protocol: 'http', settings: { servers: [{ address: '1.2.3.4', port: 3128 }] } });
  assert.equal((entryOutbound('https://u:p@px.example:443') as any).streamSettings.security, 'tls');
  const v = linkOutbound('vless://id-1@srv.example:8443?security=tls&type=ws&path=%2Fws&host=cdn.example&sni=srv.example#x') as any;
  assert.equal(v.protocol, 'vless');
  assert.equal(v.settings.vnext[0].address, 'srv.example');
  assert.equal(v.streamSettings.network, 'ws');
  assert.equal(v.streamSettings.wsSettings.path, '/ws');
  assert.equal(v.streamSettings.tlsSettings.serverName, 'srv.example');
  const t = linkOutbound('trojan://secret@tr.example:443?sni=tr.example#t') as any;
  assert.equal(t.protocol, 'trojan');
  assert.equal(t.settings.servers[0].password, 'secret');
  assert.equal(t.streamSettings.security, 'tls');
  const ss = linkOutbound(`ss://${Buffer.from('aes-256-gcm:pw').toString('base64url')}@ss.example:8388#s`) as any;
  assert.deepEqual(ss.settings.servers[0], { address: 'ss.example', port: 8388, method: 'aes-256-gcm', password: 'pw' });
  const ssOld = linkOutbound(`ss://${Buffer.from('chacha20-ietf-poly1305:pw@1.2.3.4:8388').toString('base64')}#old`) as any;
  assert.equal(ssOld.settings.servers[0].method, 'chacha20-ietf-poly1305');
  assert.equal(linkOutbound('ss://YWVzLTI1Ni1nY206cHc@ss.example:8388?plugin=obfs-local'), null, 'плагины ss не поддерживаем');
  const vm = linkOutbound(`vmess://${Buffer.from(JSON.stringify({ add: 'vm.example', port: '443', id: 'vid', net: 'ws', path: '/v', tls: 'tls', ps: 'Вм' })).toString('base64')}`) as any;
  assert.equal(vm.protocol, 'vmess');
  assert.equal(vm.settings.vnext[0].users[0].id, 'vid');
  assert.equal(vm.streamSettings.security, 'tls');
});

test('конфиг цепочки: основной канал через вход, адрес выхода прежний', () => {
  const cfg = JSON.parse(buildWhitelistXrayConfig([LINK], 'NoVPN', [], 'X', [], false, true, { entry: entryOutbound(PROXY_URL) }));
  const vless = cfg.outbounds.find((o: any) => o.protocol === 'vless');
  assert.equal(vless.settings.vnext[0].address, 'exit.example.test');
  assert.equal(vless.streamSettings.sockopt.dialerProxy, 'entry');
  assert.equal(vless.streamSettings.realitySettings.serverName, 'cdn.dodostatic.net');
  const entry = cfg.outbounds.find((o: any) => o.tag === 'entry');
  assert.equal(entry.protocol, 'socks');
  assert.deepEqual(entry.settings.servers[0].users[0], { user: 'user1', pass: 'p@ss' });
  assert.equal(cfg.outbounds[0].tag, 'proxy-t0-0', 'по умолчанию трафик идёт в основной канал, а не во вход');
});

test('ключ сервера подписки не зависит от имени', () => {
  assert.equal(relayItemKey('vless://a@b:1?x=1#Имя'), relayItemKey('vless://a@b:1?x=1#Другое'));
  assert.notEqual(relayItemKey('vless://a@b:1'), relayItemKey('vless://a@b:2'));
});

// ── подписка ──

test('новое приложение NoVPN получает вариант через прокси, 1:1 в meta.json и /full', async () => {
  setProxyEntry();
  const m = await meta(NEW_WIN);
  const sid = `${exitId}~r_px`;
  assert.deepEqual(m.profiles.map((p) => p.profileId), [exitId, `${exitId}:full`, sid, `${sid}:full`]);
  assert.equal(m.profiles[2]!.host, 'exit.example.test', 'устройство подключается к выходу (через прокси)');
  assert.match(m.profiles[2]!.remark, /^🇫🇷🔀 Франция Claude через Москва · Умная маршрутизация$/);
  assert.match(m.profiles[2]!.subLink, /\?via=r_px$/);
  const cfgs = await full(NEW_WIN);
  assert.deepEqual(cfgs.map((c) => c.meta?.novpn?.profileId), m.profiles.map((p) => p.profileId));
  const v = cfgs[2];
  assert.deepEqual(v.meta.novpn.via, { kind: 'proxy', url: PROXY_URL, label: 'Москва' });
  assert.equal(v.outbounds.find((o: any) => o.protocol === 'vless').streamSettings.sockopt.dialerProxy, 'entry');
  assert.equal(v.outbounds.find((o: any) => o.tag === 'entry').settings.servers[0].address, '1.2.3.4');
  // Прямой вход без входа-цепочки.
  assert.equal(cfgs[0].outbounds.some((o: any) => o.tag === 'entry'), false);
});

test('старое приложение NoVPN и ссылки для чужих приложений вариант-цепочку не получают', async () => {
  setProxyEntry();
  assert.equal((await meta(OLD_WIN)).profiles.length, 2);
  assert.equal((await full(OLD_WIN)).length, 2);
  assert.equal((await meta(OLD_UA)).profiles.length, 2);
  const r = await fetch(`${base}/sub/${token}`, { headers: HAPP });
  const links = Buffer.from(await r.text(), 'base64').toString('utf8').split('\n');
  assert.equal(links.length, 1, 'цепочку ссылкой не выразить');
  // ?via= старому приложению — 404, новому — конфиг.
  assert.equal((await fetch(`${base}/sub/${token}/server/${exitId}/full?via=r_px`, { headers: OLD_WIN })).status, 404);
  assert.equal((await fetch(`${base}/sub/${token}/server/${exitId}/full?via=r_px`, { headers: NEW_WIN })).status, 200);
});

test('основной путь (1.9.0): вариант помечен в /full и meta.json, вход убран — снова напрямую', async () => {
  setProxyEntry();
  repo.setServerDefaultPath(exitId, 'r_px');
  const m = await meta(NEW_WIN);
  assert.deepEqual(m.profiles.map((p) => p.primaryPath ?? false), [false, false, true, true]);
  const cfgs = await full(NEW_WIN);
  assert.deepEqual(cfgs.map((c) => c.meta.novpn.primary ?? false), [false, false, true, true]);
  // Пер-серверная подписка варианта — тоже с отметкой.
  const one = await (await fetch(`${base}/sub/${token}/server/${exitId}/full?via=r_px`, { headers: NEW_WIN })).json();
  assert.equal((Array.isArray(one) ? one[0] : one).meta.novpn.primary, true);
  // Вход выключен — варианта нет, отметить нечего: приложение пойдёт напрямую.
  setProxyEntry({ enabled: false });
  assert.equal((await full(NEW_WIN)).some((c) => c.meta.novpn.primary), false);
  // Вход убран совсем — основной путь сбрасывается.
  repo.setServerRelays(exitId, []);
  assert.equal(repo.getServer(exitId)!.defaultPath, null);
  // Порядок входов поменяли — основной путь остаётся.
  setProxyEntry();
  repo.setServerDefaultPath(exitId, 'r_px');
  repo.setServerRelays(exitId, [...repo.getServer(exitId)!.relays!]);
  assert.equal(repo.getServer(exitId)!.defaultPath, 'r_px');
  repo.setServerDefaultPath(exitId, null);
});

test('варианты входов сервера: подписка-вход — по серверу из неё', () => {
  const ids = shared.relayVariantIds([
    { id: 'a', kind: 'proxy', viaServerId: '', port: 0, enabled: true, createdAt: '' },
    { id: 'b', kind: 'sub', viaServerId: '', port: 0, enabled: true, createdAt: '', items: [{ key: 'k1' }, { key: 'k2' }] as any },
    { id: 'c', viaServerId: 'srv', port: 2053, enabled: false, createdAt: '' },
  ]);
  assert.deepEqual(ids, ['a', 'b.k1', 'b.k2', 'c']);
  assert.equal(shared.variantOfRelay('b.k1', 'b'), true);
  assert.equal(shared.variantOfRelay('bb', 'b'), false);
});

test('Happ получает вариант-цепочку в /full', async () => {
  setProxyEntry();
  const cfgs = await full(HAPP);
  const chain = cfgs.find((c) => c.outbounds.some((o: any) => o.tag === 'entry'));
  assert.ok(chain, 'есть конфиг с входом');
  assert.match(chain.remarks, /через Москва/);
});

test('проверка «не работает» — вариант не в сети; выключен или не тому человеку — нет', async () => {
  setProxyEntry({ ok: false, error: 'нет ответа' });
  assert.equal((await meta(NEW_WIN)).profiles[2]!.online, false);
  setProxyEntry({ enabled: false });
  assert.equal((await meta(NEW_WIN)).profiles.length, 2);
  setProxyEntry({ userIds: ['u_other'] });
  assert.equal((await meta(NEW_WIN)).profiles.length, 2);
});

test('подписка-вход: вариант на каждый сервер, порядок — как у входов', async () => {
  const a = 'vless://x1@a.example:443?security=tls&sni=a.example#Альфа';
  const b = 'trojan://pw@b.example:443?sni=b.example#Бета';
  repo.setServerRelays(exitId, [
    {
      id: 'r_sub', kind: 'sub', viaServerId: '', port: 0, subUrl: 'https://p.example/sub', label: 'p.example', enabled: true, createdAt: '2026-12-25T00:00:00.000Z',
      items: [
        { key: relayItemKey(a), name: 'Альфа', url: a, host: 'a.example', port: 443, ok: true },
        { key: relayItemKey(b), name: 'Бета', url: b, host: 'b.example', port: 443, ok: false },
      ],
    },
    { id: 'r_px', kind: 'proxy', viaServerId: '', port: 0, url: PROXY_URL, label: 'Москва', enabled: true, createdAt: '2026-12-25T00:00:00.000Z' },
  ]);
  const m = await meta(NEW_WIN);
  const smart = m.profiles.filter((p) => p.routing.mode === 'smart');
  assert.deepEqual(
    smart.map((p) => p.serverId),
    [exitId, `${exitId}~r_sub.${relayItemKey(a)}`, `${exitId}~r_sub.${relayItemKey(b)}`, `${exitId}~r_px`],
  );
  assert.match(smart[1]!.remark, /через Альфа/);
  assert.equal(smart[1]!.online, true);
  assert.equal(smart[2]!.online, false);
  const cfgs = await full(NEW_WIN);
  const beta = cfgs.find((c) => c.meta.novpn.serverId === `${exitId}~r_sub.${relayItemKey(b)}`);
  assert.equal(beta.outbounds.find((o: any) => o.tag === 'entry').protocol, 'trojan');
});

// ── API ──

const admin = async () => {
  const login = await fetch(`${base}/api/admin/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ password: 'test-admin-pass-entries' }) });
  const c = (login.headers.get('set-cookie') ?? '').split(';')[0]!;
  assert.ok(c, 'вход админа на тестовой панели');
  return c;
};

test('порядок входов меняется, чужой список — отказ', async () => {
  repo.setServerRelays(exitId, [
    { id: 'r_a', kind: 'proxy', viaServerId: '', port: 0, url: 'socks5://1.1.1.1:1', label: 'A', enabled: true, createdAt: 'x' },
    { id: 'r_b', kind: 'proxy', viaServerId: '', port: 0, url: 'socks5://1.1.1.2:1', label: 'B', enabled: true, createdAt: 'x' },
  ]);
  const cookie = await admin();
  const put = (ids: string[]) =>
    fetch(`${base}/api/admin/servers/${exitId}/relays-order`, { method: 'PUT', headers: { 'content-type': 'application/json', cookie }, body: JSON.stringify({ ids }) });
  const ok = await put(['r_b', 'r_a']);
  assert.equal(ok.status, 200);
  assert.deepEqual(repo.getServer(exitId)!.relays!.map((r) => r.id), ['r_b', 'r_a']);
  assert.equal((await put(['r_b'])).status, 400);
});

// ── проверка прокси панелью ──

const hasOpenssl = !spawnSync('openssl', ['version']).error;
let tlsTarget: tls.Server | null = null;
let tlsPort = 0;
const proxies: net.Server[] = [];

/** TLS-сервер вместо «нашего сервера» (самоподписанный сертификат). */
async function startTlsTarget(): Promise<void> {
  const key = path.join(tmp, 'k.pem');
  const crt = path.join(tmp, 'c.pem');
  const r = spawnSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', key, '-out', crt, '-days', '1', '-subj', '/CN=cdn.test'], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  tlsTarget = tls.createServer({ key: fs.readFileSync(key), cert: fs.readFileSync(crt) }, (s) => s.end());
  await new Promise<void>((res) => tlsTarget!.listen(0, '127.0.0.1', () => res()));
  tlsPort = (tlsTarget.address() as AddressInfo).port;
}

/** Мини-SOCKS5 с логином и паролем: соединяет только с 127.0.0.1. */
function socksServer(user: string, pass: string): Promise<number> {
  const srv = net.createServer((c) => {
    let stage = 0;
    let buf = Buffer.alloc(0);
    c.on('error', () => {});
    c.on('data', (d) => {
      buf = Buffer.concat([buf, d]);
      if (stage === 0 && buf.length >= 2 && buf.length >= 2 + buf[1]!) {
        buf = buf.subarray(2 + buf[1]!);
        c.write(Buffer.from([5, 2]));
        stage = 1;
      }
      if (stage === 1 && buf.length >= 2) {
        const ul = buf[1]!;
        if (buf.length < 3 + ul) return;
        const pl = buf[2 + ul]!;
        if (buf.length < 3 + ul + pl) return;
        const u = buf.subarray(2, 2 + ul).toString();
        const p = buf.subarray(3 + ul, 3 + ul + pl).toString();
        buf = buf.subarray(3 + ul + pl);
        if (u !== user || p !== pass) return void c.end(Buffer.from([1, 1]));
        c.write(Buffer.from([1, 0]));
        stage = 2;
      }
      if (stage === 2 && buf.length >= 10 && buf[3] === 1) {
        const port = buf.readUInt16BE(8);
        buf = buf.subarray(10);
        stage = 3;
        const up = net.connect(port, '127.0.0.1', () => {
          c.write(Buffer.from([5, 0, 0, 1, 127, 0, 0, 1, 0, 0]));
          c.pipe(up).pipe(c);
        });
        up.on('error', () => c.end(Buffer.from([5, 5, 0, 1, 0, 0, 0, 0, 0, 0])));
      }
    });
  });
  proxies.push(srv);
  return new Promise((res) => srv.listen(0, '127.0.0.1', () => res((srv.address() as AddressInfo).port)));
}

/** Мини-HTTP-прокси (CONNECT) с Basic-авторизацией. */
function httpProxy(user: string, pass: string): Promise<number> {
  const want = `Basic ${Buffer.from(`${user}:${pass}`).toString('base64')}`;
  const srv = net.createServer((c) => {
    let head = '';
    c.on('error', () => {});
    const onData = (d: Buffer) => {
      head += d.toString('latin1');
      if (!head.includes('\r\n\r\n')) return;
      c.off('data', onData);
      const m = /^CONNECT ([^:\s]+):(\d+) /.exec(head);
      if (!m) return void c.end('HTTP/1.1 400 Bad Request\r\n\r\n');
      if (!head.includes(`Proxy-Authorization: ${want}`)) return void c.end('HTTP/1.1 407 Proxy Authentication Required\r\n\r\n');
      const up = net.connect(Number(m[2]), '127.0.0.1', () => {
        c.write('HTTP/1.1 200 Connection established\r\n\r\n');
        c.pipe(up).pipe(c);
      });
      up.on('error', () => c.end('HTTP/1.1 502 Bad Gateway\r\n\r\n'));
    };
    c.on('data', onData);
  });
  proxies.push(srv);
  return new Promise((res) => srv.listen(0, '127.0.0.1', () => res((srv.address() as AddressInfo).port)));
}

after(() => {
  tlsTarget?.close();
  for (const p of proxies) p.close();
});

test('проверка прокси: SOCKS5 и HTTP определяются сами, неверный пароль — понятная ошибка', { skip: hasOpenssl ? false : 'нет openssl' }, async () => {
  await startTlsTarget();
  const target = { host: '127.0.0.1', port: tlsPort };
  const sp = await socksServer('u', 'p');
  const hp = await httpProxy('u', 'p');
  const s = await probeProxy({ scheme: null, host: '127.0.0.1', port: sp, user: 'u', pass: 'p' }, target, 'cdn.test', 5000);
  assert.equal(s.ok, true, s.error ?? '');
  assert.equal(s.scheme, 'socks5');
  const h = await probeProxy({ scheme: null, host: '127.0.0.1', port: hp, user: 'u', pass: 'p' }, target, 'cdn.test', 8000);
  assert.equal(h.ok, true, h.error ?? '');
  assert.equal(h.scheme, 'http', 'HTTP-прокси на SOCKS5 молчит — определили как HTTP');
  const bad = await probeProxy({ scheme: null, host: '127.0.0.1', port: sp, user: 'u', pass: 'wrong' }, target, 'cdn.test', 5000);
  assert.equal(bad.ok, false);
  assert.equal(bad.scheme, 'socks5', 'вид понятен, хоть пароль и неверный');
  assert.match(bad.error ?? '', /логин или пароль/);
  const bad2 = await probeProxy({ scheme: 'http', host: '127.0.0.1', port: hp, user: 'u', pass: 'wrong' }, target, 'cdn.test', 5000);
  assert.match(bad2.error ?? '', /407/);
  // Сервер за прокси не отвечает.
  const dead = await probeProxy({ scheme: 'socks5', host: '127.0.0.1', port: sp, user: 'u', pass: 'p' }, { host: '127.0.0.1', port: 1 }, 'cdn.test', 5000);
  assert.equal(dead.ok, false);
  // Прокси выключен — без попытки второго вида, вид неизвестен.
  const closed = await probeProxy({ scheme: null, host: '127.0.0.1', port: 1, user: null, pass: null }, target, 'cdn.test', 3000);
  assert.equal(closed.ok, false);
  assert.equal(closed.scheme, null);
});

test('проверка чужого сервера-входа: отвечает ли он сам', { skip: hasOpenssl ? false : 'нет openssl' }, async () => {
  if (!tlsTarget) await startTlsTarget();
  const ok = await probeLink(`trojan://pw@127.0.0.1:${tlsPort}?sni=cdn.test#t`, 5000);
  assert.equal(ok.ok, true, ok.error ?? '');
  const no = await probeLink('trojan://pw@127.0.0.1:1?sni=cdn.test#t', 3000);
  assert.equal(no.ok, false);
  assert.match(no.error ?? '', /не отвечает/);
});
