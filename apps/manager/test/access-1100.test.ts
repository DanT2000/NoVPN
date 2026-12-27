// Панель 1.10.0: доступ закончился — ключи снимаются с серверов (обратимо), вместо серверов
// человек видит причину и куда писать; автоочистка давно неактивных; обратная связь через бота.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import type { AddressInfo } from 'node:net';
import type { Server as HttpServer } from 'node:http';

const tmp = path.join(os.tmpdir(), `novpn-a1100-${process.pid}-${Math.floor(process.hrtime()[1])}`);
fs.mkdirSync(tmp, { recursive: true });
process.env.DATABASE_PATH = path.join(tmp, 'database.sqlite');
process.env.ENCRYPTION_KEY = '0'.repeat(64);
process.env.SESSION_SECRET = 'test-secret';
process.env.ADMIN_PASSWORD = 'test-admin-pass-1100';

const repo = await import('../src/repo.js');
const { db } = await import('../src/db.js');
const { encryptSecret } = await import('../src/lib/crypto.js');
const { seedIfEmpty } = await import('../src/seed.js');
const { createApp } = await import('../src/app.js');
const access = await import('../src/services/access.js');
const { cleanupInactiveUsers } = await import('../src/services/cleanup.js');
const { cpuHeldHigh } = await import('../src/services/sync.js');
const tgm = await import('../src/services/telegram.js');
const { thinMetrics } = await import('../src/routes.js');

seedIfEmpty();
let server: HttpServer;
let base = '';
let seq = 0;
const DAY = 86400000;
const past = () => new Date(Date.now() - 2 * DAY).toISOString();
const future = () => new Date(Date.now() + 30 * DAY).toISOString();

const mk = (patch: Record<string, unknown> = {}) => {
  seq += 1;
  const s = repo.insertServer({ name: `S${seq}`, country: 'FI', host: `s${seq}.example.test`, protocols: ['xray', 'amneziawg'], endpointOk: true });
  const u = repo.insertUser({
    name: `Человек-${seq}`, comment: '', category: null, tags: [], code: `ax${String(seq).padStart(4, '0')}`,
    deviceLimit: null, expiresAt: null, trafficLimitGb: null, resetPolicy: 'never',
    allowedServers: [s.id], allowedProtocols: ['xray', 'amneziawg'], ...patch,
  } as never);
  const dev = repo.insertDevice({ userId: u.id, name: 'Телефон', serverId: s.id, protocol: 'xray', uuid: `uuid-${seq}`, publicKey: 'pbk', link: `vless://uuid-${seq}@${s.host}:443?security=reality&sni=x.test#n` });
  return { s, u, dev, token: repo.getSubToken(u.id)! };
};
const settings = (patch: Record<string, unknown>) => repo.saveSettings({ ...repo.getSettings(), ...patch } as never);

before(async () => {
  await new Promise<void>((resolve) => {
    server = createApp().listen(0, '127.0.0.1', () => {
      base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      resolve();
    });
  });
});
after(() => server?.close());

test('срок истёк — ключ снимается; продлили — возвращается тот же', () => {
  const { u, dev } = mk({ expiresAt: past() });
  assert.ok(repo.listDevicesToBlockForQuota().some((d) => d.id === dev.id), 'истёкший срок снимает ключ');
  repo.setQuotaBlocked(dev.id, true);
  assert.ok(!repo.listDevicesToRestoreFromQuota().some((d) => d.id === dev.id), 'пока не продлён — не возвращаем');
  repo.updateUserFields(u.id, { expires_at: future() });
  const back = repo.listDevicesToRestoreFromQuota().find((d) => d.id === dev.id);
  assert.equal(back?.uuid, dev.uuid ?? `uuid-${seq}`, 'тот же ключ — перенастраивать приложение не нужно');
});

test('срок в будущем и без срока — ключи не трогаем', () => {
  const a = mk({ expiresAt: future() });
  const b = mk();
  const ids = repo.listDevicesToBlockForQuota().map((d) => d.id);
  assert.ok(!ids.includes(a.dev.id) && !ids.includes(b.dev.id));
});

test('чужому приложению: «сервер» с причиной, объявление и ссылка; контакта нет — «обратитесь к администратору»', async () => {
  settings({ contactUrl: '', botFeedback: false });
  const { token } = mk({ expiresAt: past() });
  const r = await fetch(`${base}/sub/${token}`, { headers: { 'user-agent': 'Happ/3.1.0' } });
  assert.equal(r.status, 200);
  const body = Buffer.from(await r.text(), 'base64').toString('utf8');
  assert.match(decodeURIComponent(body), /Срок доступа истёк/);
  const ann = r.headers.get('announce') ?? '';
  const text = Buffer.from(ann.replace(/^base64:/, ''), 'base64').toString('utf8');
  assert.match(text, /Обратитесь к администратору/);
  assert.ok([...text].length <= 200, 'Happ режет объявление длиннее 200 знаков');
  assert.match(r.headers.get('profile-web-page-url') ?? '', new RegExp(`/sub/${token}$`));
  assert.equal(r.headers.get('support-url'), null, 'писать некуда — ссылки нет');
});

test('контакт задан — он в заголовке, на странице и в meta.json; токена кабинета нигде нет', async () => {
  settings({ contactUrl: '@novpn_admin' });
  const { token, u } = mk({ expiresAt: past() });
  const r = await fetch(`${base}/sub/${token}/full`, { headers: { 'user-agent': 'Happ/3.1.0' } });
  assert.equal(r.headers.get('support-url'), 'https://t.me/novpn_admin');
  const page = await (await fetch(`${base}/sub/${token}`, { headers: { accept: 'text/html', 'user-agent': 'Mozilla/5.0' } })).text();
  assert.match(page, /Срок доступа истёк/);
  assert.match(page, /https:\/\/t\.me\/novpn_admin/);
  const meta = await fetch(`${base}/sub/${token}/meta.json`);
  assert.equal(meta.status, 403);
  const j = (await meta.json()) as { error?: Record<string, unknown> } & Record<string, unknown>;
  const flat = JSON.stringify(j);
  assert.match(flat, /Срок доступа истёк/);
  assert.match(flat, /t\.me\/novpn_admin/);
  const cabinet = repo.getAccessToken(u.id);
  for (const t of [page, flat, r.headers.get('support-url') ?? '']) assert.ok(!cabinet || !t.includes(cabinet), 'ссылка на кабинет не утекает');
  settings({ contactUrl: '' });
});

test('нашему приложению при закрытом доступе — 404: оно держит сохранённые серверы', async () => {
  const { token } = mk({ isActive: true, expiresAt: past() });
  assert.equal((await fetch(`${base}/sub/${token}/full`, { headers: { 'user-agent': 'v2rayNG/1.9.5' } })).status, 404);
});

test('контакт: ник, ссылка, почта; мусор не принимается', () => {
  assert.equal(access.parseContact('@some_nick')?.url, 'https://t.me/some_nick');
  assert.equal(access.parseContact('t.me/some_nick')?.label, 'Написать в Telegram');
  assert.equal(access.parseContact('help@example.com')?.url, 'mailto:help@example.com');
  assert.equal(access.parseContact('https://example.com/help')?.label, 'Написать администратору');
  for (const bad of ['', '   ', 'javascript:alert(1)', 'data:text/html,x', 'просто текст', 'http://user:pw@example.com', 'слово']) assert.equal(access.parseContact(bad), null, bad);
});

test('ссылка на бота: подпись проверяется, чужое имя не подставить', () => {
  const p = access.feedbackPayload('u_abc-1');
  assert.match(p, /^[\w-]{1,64}$/);
  assert.deepEqual(access.parseFeedbackPayload(p), { userId: 'u_abc-1' });
  assert.deepEqual(access.parseFeedbackPayload(p.replace('abc', 'xyz')), { userId: null });
  assert.deepEqual(access.parseFeedbackPayload('fb'), { userId: null });
  assert.equal(access.parseFeedbackPayload('AbCd1234'), null);
});

test('автоочистка: предупреждение, через неделю удаление; ожившего и свежего не трогаем', async () => {
  settings({ inactiveDeleteDays: 60 });
  const old = mk();
  const alive = mk();
  const revived = mk();
  const long = new Date(Date.now() - 80 * DAY).toISOString();
  for (const x of [old, alive, revived])
    db.prepare('UPDATE users SET created_at=?, updated_at=?, last_activity_at=NULL, last_request_at=NULL WHERE id=?').run(long, long, x.u.id);
  repo.noteSubRequest(alive.token); // приложение хотя бы спрашивало подписку — это попытка
  const t0 = Date.now();
  const first = await cleanupInactiveUsers({ force: true, now: t0 });
  assert.equal(first.removed, 0, 'без предупреждения не удаляем');
  assert.ok(first.warned >= 2);
  assert.ok(repo.getUser(old.u.id));
  await cleanupInactiveUsers({ force: true, now: t0 + 3 * DAY });
  assert.ok(repo.getUser(old.u.id), 'неделя не прошла');
  repo.noteUserRequest(revived.u.id);
  await cleanupInactiveUsers({ force: true, now: t0 + 8 * DAY });
  assert.ok(!repo.getUser(old.u.id), 'через неделю после предупреждения — удалён');
  assert.ok(repo.getUser(alive.u.id));
  assert.ok(repo.getUser(revived.u.id));
  settings({ inactiveDeleteDays: 0 });
  assert.deepEqual(await cleanupInactiveUsers({ force: true, now: t0 + 4000 * DAY }), { warned: 0, removed: 0 }, '0 — выключено');
});

test('трафик удалённого устройства остаётся за человеком', () => {
  const { u, dev } = mk();
  db.prepare('INSERT INTO traffic_hourly(hour, device_id, bytes) VALUES(?,?,?)').run(repo.hourKey(), dev.id, 6e9);
  assert.equal(repo.getUsersTraffic30()[u.id], 6);
  repo.deleteDevice(dev.id);
  assert.equal(repo.getUsersTraffic30()[u.id], 6, 'удаление устройства не стирает историю');
});

test('процессор «держится»: нужны замеры, накрывающие 13 минут', () => {
  const at = (m: number, cpuPct: number) => ({ at: new Date(Date.now() - m * 60000).toISOString(), cpuPct });
  assert.equal(cpuHeldHigh([at(15, 95), at(8, 96), at(0, 97)]), true);
  assert.equal(cpuHeldHigh([at(2, 95), at(1, 96), at(0, 97)]), false, 'всплеск на две минуты — не «держится»');
  assert.equal(cpuHeldHigh([at(15, 95), at(8, 40), at(0, 97)]), false);
});

test('график за месяц сжимается, счётчики сети не искажаются', () => {
  const rows = Array.from({ length: 5000 }, (_, i) => ({ at: new Date(i * 60000).toISOString(), cpuPct: i % 2 ? 100 : 0, memUsed: 10, memTotal: 20, rxTotal: i, txTotal: i })) as never[];
  const out = thinMetrics(rows, 1500) as unknown as Array<{ cpuPct: number; rxTotal: number }>;
  assert.ok(out.length <= 1500 && out.length > 1000);
  assert.equal(out.at(-1)!.rxTotal, 4999);
  assert.ok(Math.abs(out[0]!.cpuPct - 50) < 1);
  assert.equal(thinMetrics(rows.slice(0, 100), 1500).length, 100);
});

// ── бот ──
const ADMIN = 777;
const calls: Array<{ method: string; body: Record<string, any> }> = [];
async function withBot(fn: () => Promise<void>): Promise<void> {
  const real = globalThis.fetch;
  let id = 1000;
  calls.length = 0;
  globalThis.fetch = (async (url: string, opts: { body?: string }) => {
    calls.push({ method: String(url).split('/').pop()!, body: JSON.parse(opts?.body ?? '{}') });
    return new Response(JSON.stringify({ ok: true, result: { message_id: ++id } }));
  }) as never;
  try { await fn(); } finally { globalThis.fetch = real; }
}
const msg = (chat: number, text: string | null, extra: Record<string, unknown> = {}) => ({
  update_id: 1, message: { message_id: 5, chat: { id: chat, type: 'private' }, from: { id: chat, first_name: 'Тест' }, ...(text == null ? {} : { text }), ...extra },
});
const to = (chat: number) => calls.filter((c) => c.body.chat_id === chat);

test('бот: человек с истёкшим сроком пишет админу, ответ админа доходит обратно', async () => {
  repo.saveTelegramRaw({ ...repo.getTelegram(), enabled: true, proxyOn: false, botUsername: 'novpn_bot', tokenEnc: encryptSecret('123456:' + 'A'.repeat(35)) } as never);
  settings({ botFeedback: true, adminTelegramChatId: String(ADMIN), contactUrl: '' });
  assert.equal(access.botFeedbackOn(), true);
  const { u, token } = mk({ expiresAt: past() });
  const link = access.contactFor(u.id)!;
  assert.match(link.url, /^https:\/\/t\.me\/novpn_bot\?start=fb-/);
  const r = await fetch(`${base}/sub/${token}/full`, { headers: { 'user-agent': 'Happ/3.1.0' } });
  assert.equal(r.headers.get('support-url'), link.url);

  await withBot(async () => {
    await tgm.handleUpdate(msg(42, `/start ${new URL(link.url).searchParams.get('start')}`));
    assert.match(to(42)[0]!.body.text, /Напишите сообщение/);
    await tgm.handleUpdate(msg(42, 'Продлите, пожалуйста'));
    const got = to(ADMIN).find((c) => c.method === 'sendMessage')!;
    assert.match(got.body.text, new RegExp(u.name), 'админ видит, кто пишет');
    assert.match(got.body.text, /Срок доступа истёк/);
    assert.match(got.body.text, /Продлите, пожалуйста/);
  });
  const row = db.prepare('SELECT admin_msg_id AS id FROM feedback_messages WHERE chat_id=42').get() as { id: number };
  await withBot(async () => {
    await tgm.handleUpdate(msg(ADMIN, 'Продлил', { reply_to_message: { message_id: row.id } }));
    assert.match(to(42)[0]!.body.text, /Ответ администратора[\s\S]*Продлил/);
  });
  // Картинка уходит копией, а не теряется.
  await withBot(async () => {
    await tgm.handleUpdate(msg(42, null, { photo: [{ file_id: 'x' }] }));
    assert.ok(to(ADMIN).some((c) => c.method === 'copyMessage'));
  });
});

test('бот: галочка снята — сообщение админу не уходит', async () => {
  settings({ botFeedback: false });
  await withBot(async () => {
    await tgm.handleUpdate(msg(43, '/start fb'));
    await tgm.handleUpdate(msg(43, 'Привет'));
    assert.equal(to(ADMIN).length, 0);
  });
  assert.equal(access.contactFor('x'), null);
});

test('бот: не больше 10 сообщений в час с одного чата', () => {
  const t = Date.now();
  for (let i = 0; i < 10; i++) assert.equal(tgm.feedbackAllowed(9001, t + i), true);
  assert.equal(tgm.feedbackAllowed(9001, t + 11), false);
  assert.equal(tgm.feedbackAllowed(9001, t + 3700_000), true);
});
