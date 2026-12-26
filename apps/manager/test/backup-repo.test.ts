// Резервный пул: общий пул виден только по «Приоритетному доступу», личная
// подписка — только владельцу; учёт внутреннего расхода и разбивка по людям.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';

const tmp = path.join(os.tmpdir(), `novpn-backup-${process.pid}-${Math.floor(process.hrtime()[1])}`);
fs.mkdirSync(tmp, { recursive: true });
process.env.DATABASE_PATH = path.join(tmp, 'database.sqlite');
process.env.ENCRYPTION_KEY = '0'.repeat(64);
process.env.SESSION_SECRET = 'test';

const repo = await import('../src/repo.js');
const backup = await import('../src/backupRepo.js');

let codeSeq = 100000;
const mkUser = (name: string) =>
  repo.insertUser({
    name,
    comment: '',
    category: 'Общие',
    tags: [],
    code: String(codeSeq++),
    deviceLimit: null,
    expiresAt: null,
    trafficLimitGb: null,
    resetPolicy: 'never',
    allowedServers: [],
    allowedProtocols: ['xray'],
    allowedProxies: [],
    codeLoginEnabled: false,
  } as any);

const nodesOf = (n: number) =>
  Array.from({ length: n }, (_, i) => ({
    name: `S${i}`,
    link: `vless://uuid@s${i}.ext.example:443#S${i}`,
    host: `s${i}.ext.example`,
    port: 443,
    protocol: 'vless',
  }));

test('общий пул: available_for=priority — только приоритетным; all — всем', () => {
  const priv = mkUser('Привилегированный');
  const plain = mkUser('Обычный');
  repo.updateUserFields(priv.id, { priority_access: 1 });

  // priority-only: обычный не видит, приоритетный видит.
  const sp = backup.insertBackupSubscription({ ownerUserId: null, title: 'Общий-приор', url: 'https://prov.example/sp', availableFor: 'priority' });
  backup.setBackupFetchResult(sp.id, { format: 'plain', servers: nodesOf(3) });
  assert.equal(backup.backupServerLinksForUser(plain.id).length, 0, 'priority-only — обычному пусто');
  assert.equal(backup.backupServerLinksForUser(priv.id).length, 3, 'priority-only — приоритетному 3');
  backup.deleteBackupSubscription(sp.id); // убираем, чтобы не протекал в другие тесты

  // available_for=all: доступен И обычному (замысел: обычные получают резерв по умолчанию).
  const sa = backup.insertBackupSubscription({ ownerUserId: null, title: 'Общий-все', url: 'https://prov.example/sa', availableFor: 'all' });
  backup.setBackupFetchResult(sa.id, { format: 'plain', servers: nodesOf(2) });
  assert.equal(backup.backupServerLinksForUser(plain.id).length, 2, 'all — обычному тоже видно');
  assert.equal(backup.backupServerLinksForUser(priv.id).length, 2, 'all — приоритетному видно');
  backup.deleteBackupSubscription(sa.id);
});

test('reservePoolForUser: настроечный гейт корзины и мягкий месячный лимит', () => {
  const u = mkUser('Резерв');
  // whitelist-корзина, общий пул, доступен всем.
  const s = backup.insertBackupSubscription({ ownerUserId: null, title: 'WL', url: 'https://prov.example/wl', kind: 'whitelist', availableFor: 'all' });
  backup.setBackupFetchResult(s.id, { format: 'plain', servers: nodesOf(2) });

  // По умолчанию (RESERVE_DEFAULTS: whitelistForRegular=true, лимит 5 ГБ) — доступно.
  let pool = backup.reservePoolForUser(u.id, 'whitelist');
  assert.equal(pool.whitelist, 'ok');
  assert.equal(pool.links.length, 2);

  // Исчерпали месячный лимит (5 ГБ) — корзина 'exhausted', ссылки не выдаём.
  backup.addMonthlyUsage(u.id, 'whitelist', 6e9);
  pool = backup.reservePoolForUser(u.id, 'whitelist');
  assert.equal(pool.whitelist, 'exhausted', 'сверх лимита — исчерпана');
  assert.equal(pool.links.length, 0);

  backup.deleteBackupSubscription(s.id);
});

test('личная подписка видна только владельцу и не требует привилегии', () => {
  const a = mkUser('А');
  const b = mkUser('Б');
  const personal = backup.insertBackupSubscription({ ownerUserId: a.id, title: 'Личная', url: 'https://prov.example/personal' });
  backup.setBackupFetchResult(personal.id, { format: 'plain', servers: nodesOf(2) });

  assert.equal(backup.backupServerLinksForUser(a.id).length, 2, 'владельцу — 2');
  assert.equal(backup.backupServerLinksForUser(b.id).length, 0, 'чужому — 0');
});

test('выключенная подписка выпадает из пула', () => {
  const u = mkUser('В');
  const sub = backup.insertBackupSubscription({ ownerUserId: u.id, url: 'https://prov.example/x' });
  backup.setBackupFetchResult(sub.id, { format: 'plain', servers: nodesOf(2) });
  assert.equal(backup.backupServerLinksForUser(u.id).length, 2);
  backup.updateBackupSubscription(sub.id, { enabled: 0 });
  assert.equal(backup.backupServerLinksForUser(u.id).length, 0);
});

test('ошибка фетча сохраняет прежние серверы и пишет last_error', () => {
  const sub = backup.insertBackupSubscription({ ownerUserId: null, url: 'https://prov.example/y' });
  backup.setBackupFetchResult(sub.id, { format: 'plain', servers: nodesOf(2) });
  assert.equal(backup.listBackupServers(sub.id).length, 2);
  backup.setBackupFetchResult(sub.id, { servers: [], error: 'провайдер ответил 500' });
  assert.equal(backup.listBackupServers(sub.id).length, 2, 'серверы не стёрты');
  assert.equal(backup.getBackupSubscription(sub.id)!.lastError, 'провайдер ответил 500');
});

test('внутренний учёт расхода накапливается и разбивается по людям', () => {
  const u1 = mkUser('Расход1');
  const u2 = mkUser('Расход2');
  const sub = backup.insertBackupSubscription({ ownerUserId: null, url: 'https://prov.example/z' });
  backup.addBackupTraffic(u1.id, sub.id, 1000);
  backup.addBackupTraffic(u1.id, sub.id, 500);
  backup.addBackupTraffic(u2.id, sub.id, 200);
  const by = backup.backupTrafficBySub(sub.id);
  assert.equal(by.length, 2);
  assert.equal(by[0].bytes, 1500, 'сортировка по расходу, первый — 1500');
  assert.equal(backup.getBackupSubscription(sub.id)!.internalBytes, 1700);
});

test('расход относится на подписку по host сервера (отчёт клиента)', () => {
  const u = mkUser('Атрибуция');
  const sub = backup.insertBackupSubscription({ ownerUserId: u.id, url: 'https://prov.example/attr' });
  backup.setBackupFetchResult(sub.id, {
    format: 'plain',
    servers: [{ name: 'S', link: 'vless://uuid@r.attr.example:443#S', host: 'r.attr.example', port: 443, protocol: 'vless' }],
  });
  // Клиент шлёт host сервера — подписку сопоставляем на бэкенде.
  assert.equal(backup.attributeBackupTraffic(u.id, 'r.attr.example', 5000), true);
  assert.equal(backup.attributeBackupTraffic(u.id, 'unknown.host', 5000), false, 'чужой host не засчитывается');
  assert.equal(backup.getBackupSubscription(sub.id)!.internalBytes, 5000);
});

test('журнал диагностики клиента копится и обрезается до 200', () => {
  const u = mkUser('Диагностика');
  backup.addClientDiag(u.id, [{ at: '2026-01-01T10:00:00', kind: 'info', text: 'Подключено' }]);
  backup.addClientDiag(u.id, [{ at: '2026-01-01T10:01:00', kind: 'diagnosis', text: 'ru=+ ext=- → RESTRICTED' }]);
  let list = backup.listClientDiag(u.id);
  assert.equal(list.length, 2);
  assert.equal(list[0].text, 'ru=+ ext=- → RESTRICTED', 'новые первыми');
  // Четырьмя пачками загоняем больше лимита хранения и проверяем обрезку.
  for (let b = 0; b < 4; b++) {
    backup.addClientDiag(u.id, Array.from({ length: 100 }, (_, i) => ({ at: `t${b}-${i}`, kind: 'info', text: `e${b}-${i}` })));
  }
  list = backup.listClientDiag(u.id, 500);
  assert.equal(list.length, 200, 'показываем не больше 200');
  assert.equal(list[0].text, 'e3-99', 'последняя запись — первой');
});

// Android шлёт всё накопленное одним запросом (до 300, старые первыми) и по ответу 2xx
// считает отправленным всё. Раньше панель брала первые 100 — самые свежие записи терялись.
test('из большой пачки диагностики сохраняются последние записи, а не первые', () => {
  const u = mkUser('Большая пачка');
  const saved = backup.addClientDiag(u.id, Array.from({ length: 450 }, (_, i) => ({ at: `t${i}`, kind: 'info', text: `e${i}` })));
  assert.equal(saved, backup.DIAG_BATCH_MAX);
  const list = backup.listClientDiag(u.id, 500);
  assert.equal(list[0].text, 'e449', 'самая свежая запись на месте');
  assert.ok(!list.some((e) => e.text === 'e0'), 'самые старые отброшены');
});

// Личная резервная подписка человека общими лимитами не ограничена — и расходовать их не должна.
test('трафик через личную резервную подписку не съедает месячный лимит общего пула', () => {
  const u = mkUser('Личный резерв');
  const sub = backup.insertBackupSubscription({ ownerUserId: u.id, url: 'https://prov.example/personal-limit' });
  backup.setBackupFetchResult(sub.id, {
    format: 'plain',
    servers: [{ name: 'P', link: 'vless://uuid@own.personal.example:443#P', host: 'own.personal.example', port: 443, protocol: 'vless' }],
  });
  assert.equal(backup.attributeBackupTraffic(u.id, 'own.personal.example', 6e9), true);
  assert.equal(backup.getBackupSubscription(sub.id)!.internalBytes, 6e9, 'расход по подписке учтён');
  assert.equal(backup.monthlyUsageGb(u.id, 'whitelist'), 0, 'корзина общего пула не тронута');
  assert.equal(backup.monthlyUsageGb(u.id, 'outage'), 0);
});

test('статистика провайдера из Subscription-Userinfo сохраняется', () => {
  const sub = backup.insertBackupSubscription({ ownerUserId: null, url: 'https://prov.example/stats' });
  backup.setBackupFetchResult(sub.id, {
    format: 'base64',
    servers: nodesOf(1),
    provider: { upload: 10, download: 20, total: 1000, expire: 1767225600 },
  });
  const s = backup.getBackupSubscription(sub.id)!;
  assert.equal(s.provider.download, 20);
  assert.equal(s.provider.total, 1000);
  assert.equal(s.provider.expire, 1767225600);
  assert.equal(s.serverCount, 1);
});

// 21.12.2026: одна подписка — и для обхода белых списков, и аварийная (две галочки).
test('подписка «на оба назначения»: в обеих корзинах, без повторов во всём пуле, расход — в названный лимит', () => {
  const u = mkUser('Оба назначения');
  const s = backup.insertBackupSubscription({ ownerUserId: null, title: 'Оба', url: 'https://prov.example/both', kind: 'both', availableFor: 'all' });
  assert.equal(backup.getBackupSubscription(s.id)!.kind, 'both');
  // Свои адреса: nodesOf() даёт те же host, что и подписки соседних тестов.
  const own = [0, 1].map((i) => ({ name: `B${i}`, link: `vless://uuid@both${i}.example:443#B${i}`, host: `both${i}.example`, port: 443, protocol: 'vless' }));
  backup.setBackupFetchResult(s.id, { format: 'plain', servers: own });

  const mine = (xs: Array<{ subscriptionId: string }>) => xs.filter((l) => l.subscriptionId === s.id);
  const wl = mine(backup.backupServerLinksForUser(u.id, 'whitelist')) as ReturnType<typeof backup.backupServerLinksForUser>;
  const out = mine(backup.backupServerLinksForUser(u.id, 'outage')) as ReturnType<typeof backup.backupServerLinksForUser>;
  assert.equal(wl.length, 2);
  assert.equal(out.length, 2);
  assert.ok(wl.every((l) => l.kind === 'whitelist'));
  assert.ok(out.every((l) => l.kind === 'outage'));
  // Весь пул (старые клиенты без ?kind): ссылки встречаются в обеих корзинах — выдача их схлопывает.
  const all = mine(backup.reservePoolForUser(u.id).links) as ReturnType<typeof backup.backupServerLinksForUser>;
  assert.equal(all.length, 4, 'в пуле дважды — по разу в каждой корзине');
  assert.equal(new Set(all.map((l) => l.link)).size, 2);

  // Новые приложения называют режим — расход ложится в его лимит; без режима — в обход.
  assert.equal(backup.attributeBackupTraffic(u.id, 'both0.example', 3e9, 'outage'), true);
  assert.equal(backup.monthlyUsageGb(u.id, 'outage'), 3);
  assert.equal(backup.monthlyUsageGb(u.id, 'whitelist'), 0);
  assert.equal(backup.attributeBackupTraffic(u.id, 'both1.example', 1e9), true);
  assert.equal(backup.monthlyUsageGb(u.id, 'whitelist'), 1);
  backup.deleteBackupSubscription(s.id);
});
