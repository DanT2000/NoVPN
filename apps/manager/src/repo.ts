// Слой доступа к данным + сборка bootstrap. Единственное место SQL-запросов.

import crypto from 'node:crypto';
import type {
  AppClient,
  AppSettings,
  BootstrapData,
  Device,
  JobError,
  LogEntry,
  ProxyAccount,
  ProxyEndpoint,
  ProxyType,
  LegacyPort,
  LegacyMask,
  InstallCheckResult,
  PublicBootstrapData,
  PublicUserView,
  RoutingFileMeta,
  RoutingFileFull,
  RoutingSourceStats,
  AutoRouteSource,
  AutoRouteSourceInput,
  AutoRouteSourcePatch,
  AutoRouteBuild,
  AutoRouteBuildSource,
  Server,
  ServerPorts,
  ServerRelay,
  SubClient,
  UserDevicesSummary,
  Announcement,
  AnnouncementInput,
  TelegramSettings,
  User,
  GroupRules,
  UserGroup,
} from '@novpn/shared';
import { relayKind, relayRemark, relayVariantId, variantOfRelay } from '@novpn/shared';
import { config } from './config.js';
import { db, getSetting, setSetting } from './db.js';
import { analyzeShape } from './lib/routingJson.js';
import { admitVerdict, countedDevices, groupDevices, type AdmitVerdict, type ClientRow, type ClientState } from './lib/devices.js';
import { detectSourceFormat } from './lib/routingConvert.js';
import { decryptSecret, encConf, decConf } from './lib/crypto.js';
import { domainKey } from './lib/domain.js';
import { rowToApp, rowToDevice, rowToServer, rowToUser } from './mappers.js';
import { vpnLinkFromConf } from './services/amneziaLink.js';
import { checkDbIsolation } from './services/dbHealth.js';
import { isDefaultAdminPassword } from './services/adminAuth.js';
import { getServerProxy } from './services/keyvault.js';

export const nowIso = () => new Date().toISOString();
export const newId = (prefix: string) => `${prefix}_${crypto.randomBytes(6).toString('base64url')}`;

// ── users ──
// Расход за 30 дней подмешиваем из почасового учёта одним запросом на весь список —
// он нужен для сортировки «кто больше тратит сейчас», а не за всё время.
export function listUsers(): User[] {
  const t30 = getUsersTraffic30();
  const tm = getUsersTrafficMonths();
  const dev = getUsersDevicesUsed();
  return (db.prepare('SELECT * FROM users WHERE deleted_at IS NULL ORDER BY created_at DESC').all() as any[]).map((r) => ({
    ...rowToUser(r),
    traffic30Gb: t30[r.id] ?? 0,
    devicesUsed: dev[r.id] ?? 0,
    trafficMonthGb: tm[r.id]?.cur ?? 0,
    trafficPrevMonthGb: tm[r.id]?.prev ?? 0,
  }));
}
export function getUser(id: string): User | null {
  const r = db.prepare('SELECT * FROM users WHERE id = ? AND deleted_at IS NULL').get(id) as any;
  if (!r) return null;
  const tm = getUsersTrafficMonths(id)[id];
  return { ...rowToUser(r), traffic30Gb: getUsersTraffic30()[id] ?? 0, devicesUsed: countUserDevices(id), trafficMonthGb: tm?.cur ?? 0, trafficPrevMonthGb: tm?.prev ?? 0 };
}
export function getUserByCode(code: string): User | null {
  const r = db.prepare('SELECT * FROM users WHERE code = ? AND deleted_at IS NULL').get(code) as any;
  return r ? rowToUser(r) : null;
}

/** Пользователь по токену личной ссылки. Основной способ входа. */
export function getUserByAccessToken(token: string): User | null {
  const r = db.prepare('SELECT * FROM users WHERE access_token = ? AND deleted_at IS NULL').get(token) as any;
  return r ? rowToUser(r) : null;
}
/** Пользователь по токену подписки Xray. */
export function getUserBySubToken(token: string): User | null {
  const r = db.prepare('SELECT * FROM users WHERE sub_token = ? AND deleted_at IS NULL').get(token) as any;
  return r ? rowToUser(r) : null;
}
// Отметка «человек обращался»: любое обращение к подписке, кабинету или боту, в том числе
// когда доступ закрыт. Пишем не чаще раза в час на человека.
const REQUEST_NOTE_MS = 3600_000;
const requestNotedAt = new Map<string, number>();
function dueToNote(key: string): boolean {
  const now = Date.now();
  if (now - (requestNotedAt.get(key) ?? 0) < REQUEST_NOTE_MS) return false;
  if (requestNotedAt.size > 5000) requestNotedAt.clear(); // чужие токены в памяти не копим
  requestNotedAt.set(key, now);
  return true;
}
export function noteSubRequest(token: string): void {
  if (!token || token.length > 100 || !dueToNote(`t:${token}`)) return;
  try {
    db.prepare('UPDATE users SET last_request_at = ? WHERE sub_token = ? AND deleted_at IS NULL').run(nowIso(), token);
  } catch {
    /* отметка не важнее самой подписки */
  }
}
export function noteUserRequest(userId: string): void {
  if (!dueToNote(`u:${userId}`)) return;
  try {
    db.prepare('UPDATE users SET last_request_at = ? WHERE id = ? AND deleted_at IS NULL').run(nowIso(), userId);
  } catch {
    /* не критично */
  }
}

/** За сколько дней до автоудаления предупредить администратора. */
export const INACTIVE_WARN_DAYS = 7;
export interface InactiveUser { id: string; name: string; idleDays: number }

/** Кого пора предупредить и кого — удалить: ни подключений, ни обращений дольше `days` дней.
 *  Правка карточки админом (updated_at) тоже считается жизнью. Удаляем только тех, о ком
 *  предупредили не меньше INACTIVE_WARN_DAYS назад; ожил — отметка снимается. */
export function inactiveUsersDue(days: number, now = Date.now()): { warn: InactiveUser[]; remove: InactiveUser[] } {
  if (!Number.isFinite(days) || days <= 0) return { warn: [], remove: [] };
  const rows = db
    .prepare(
      `SELECT u.id, u.name, u.inactive_warned_at AS warnedAt,
              MAX(COALESCE(julianday(u.last_request_at),0), COALESCE(julianday(u.last_activity_at),0),
                  COALESCE(julianday(u.created_at),0), COALESCE(julianday(u.updated_at),0),
                  COALESCE((SELECT MAX(julianday(c.last_seen)) FROM sub_clients c WHERE c.user_id = u.id),0),
                  COALESCE((SELECT MAX(julianday(d.last_seen_at)) FROM devices d WHERE d.user_id = u.id),0)) AS active
         FROM users u WHERE u.deleted_at IS NULL`,
    )
    .all() as Array<{ id: string; name: string; warnedAt: string | null; active: number }>;
  const nowJd = now / 86400000 + 2440587.5;
  const warnFrom = Math.max(1, days - INACTIVE_WARN_DAYS);
  const warn: InactiveUser[] = [];
  const remove: InactiveUser[] = [];
  for (const r of rows) {
    const idle = nowJd - r.active;
    const it = { id: r.id, name: r.name, idleDays: Math.floor(idle) };
    if (idle < warnFrom) {
      if (r.warnedAt) db.prepare('UPDATE users SET inactive_warned_at = NULL WHERE id = ?').run(r.id);
      continue;
    }
    if (!r.warnedAt) warn.push(it);
    else if (idle >= days && now - Date.parse(r.warnedAt) >= INACTIVE_WARN_DAYS * 86400000) remove.push(it);
  }
  return { warn, remove };
}
/** Отметить предупреждение. Не через updateUserFields: тот двигает updated_at, а он — «жизнь». */
export function markInactiveWarned(id: string, at = nowIso()): void {
  db.prepare('UPDATE users SET inactive_warned_at = ? WHERE id = ?').run(at, id);
}

// ── обратная связь через бота ──
export function saveFeedbackMessage(m: { adminChatId: number; adminMsgId: number; chatId: number; userId: string | null }): void {
  db.prepare('INSERT OR REPLACE INTO feedback_messages(admin_chat_id, admin_msg_id, chat_id, user_id, at) VALUES(?,?,?,?,?)').run(
    m.adminChatId, m.adminMsgId, m.chatId, m.userId, nowIso(),
  );
  db.prepare('DELETE FROM feedback_messages WHERE at < ?').run(new Date(Date.now() - 90 * 86400000).toISOString());
}
export function getFeedbackMessage(adminChatId: number, adminMsgId: number): { chatId: number; userId: string | null } | null {
  return (
    (db
      .prepare('SELECT chat_id AS chatId, user_id AS userId FROM feedback_messages WHERE admin_chat_id = ? AND admin_msg_id = ?')
      .get(adminChatId, adminMsgId) as { chatId: number; userId: string | null } | undefined) ?? null
  );
}

export function getSubToken(userId: string): string | null {
  const r = db.prepare('SELECT sub_token FROM users WHERE id = ?').get(userId) as { sub_token: string | null } | undefined;
  return r?.sub_token ?? null;
}

export function getAccessToken(userId: string): string | null {
  const r = db.prepare('SELECT access_token FROM users WHERE id = ?').get(userId) as { access_token: string | null } | undefined;
  return r?.access_token ?? null;
}
/** До какого момента пользователю разрешён вход по 6-значному коду.
 *  NULL = вход по коду недоступен (так у всех, кого завели после перехода на ссылки). */
export function getCodeLoginUntil(userId: string): string | null {
  const r = db.prepare('SELECT code_login_until FROM users WHERE id = ?').get(userId) as { code_login_until: string | null } | undefined;
  return r?.code_login_until ?? null;
}
/** Выдать пользователю новую личную ссылку (старая сразу перестаёт работать). */
export function resetAccessToken(userId: string): string {
  const token = crypto.randomBytes(18).toString('base64url');
  db.prepare('UPDATE users SET access_token = ?, updated_at = ? WHERE id = ?').run(token, nowIso(), userId);
  return token;
}
/** Новый адрес подписки (/sub/<токен>): старый сразу отвечает 404 — приложения,
 *  куда его добавили, перестают получать конфиги. */
export function resetSubToken(userId: string): string {
  const token = crypto.randomBytes(18).toString('base64url');
  db.prepare('UPDATE users SET sub_token = ?, updated_at = ? WHERE id = ?').run(token, nowIso(), userId);
  return token;
}
/** Когда пользователь последний раз перевыпускал подписку (для ограничения частоты). */
export function getSubRotatedAt(userId: string): string | null {
  const r = db.prepare('SELECT sub_rotated_at FROM users WHERE id = ?').get(userId) as { sub_rotated_at: string | null } | undefined;
  return r?.sub_rotated_at ?? null;
}
export function markSubRotated(userId: string): void {
  db.prepare('UPDATE users SET sub_rotated_at = ? WHERE id = ?').run(nowIso(), userId);
}
export function codeExists(code: string, exceptId?: string): boolean {
  const r = db.prepare('SELECT id FROM users WHERE code = ? AND deleted_at IS NULL').get(code) as any;
  return !!r && r.id !== exceptId;
}
export function genUniqueCode(): string {
  let c: string;
  do {
    c = String(100000 + crypto.randomInt(900000));
  } while (codeExists(c));
  return c;
}

export interface NewUserRow {
  name: string;
  comment: string;
  category: string | null;
  tags: string[];
  code: string;
  deviceLimit: number | null;
  expiresAt: string | null;
  trafficLimitGb: number | null;
  resetPolicy: 'never' | 'monthly';
  allowedServers: string[];
  allowedProtocols: Array<'xray' | 'amneziawg'>;
  allowedProxies?: Array<'http' | 'https' | 'socks5'>;
  /** Разрешить вход по коду. По умолчанию нет — основной способ это личная ссылка. */
  codeLoginEnabled?: boolean;
}

// «Бессрочно включено» для входа по коду. Сравнение в check-code — до этой даты.
export const CODE_LOGIN_FOREVER = '2999-01-01T00:00:00.000Z';

/** Срок жизни входа по коду из настроек: now + codeLoginDays (0 = бессрочно). */
function codeLoginUntilFromSettings(): string {
  const days = Number(getSettings()?.codeLoginDays ?? 15);
  return days > 0 ? new Date(Date.now() + days * 86400000).toISOString() : CODE_LOGIN_FOREVER;
}

export function insertUser(u: NewUserRow): User {
  const id = newId('u');
  const now = nowIso();
  db.prepare(
    `INSERT INTO users(id,name,comment,category,tags,code,device_limit,expires_at,traffic_limit_gb,traffic_used_gb,
      reset_policy,allowed_servers,allowed_protocols,allowed_proxies,is_active,telegram,created_at,updated_at,
      access_token,code_login_until,sub_token)
     VALUES(@id,@name,@comment,@category,@tags,@code,@device_limit,@expires_at,@traffic_limit_gb,0,
      @reset_policy,@allowed_servers,@allowed_protocols,@allowed_proxies,1,NULL,@now,@now,
      @access_token,@code_login_until,@sub_token)`,
  ).run({
    id, name: u.name, comment: u.comment, category: u.category, tags: JSON.stringify(u.tags), code: u.code,
    device_limit: u.deviceLimit, expires_at: u.expiresAt, traffic_limit_gb: u.trafficLimitGb,
    reset_policy: u.resetPolicy, allowed_servers: JSON.stringify(u.allowedServers),
    allowed_protocols: JSON.stringify(u.allowedProtocols),
    allowed_proxies: JSON.stringify(u.allowedProxies ?? []), now,
    // Личная ссылка выдаётся сразу. Вход по коду — только если админ включил.
    access_token: crypto.randomBytes(18).toString('base64url'),
    code_login_until: u.codeLoginEnabled ? codeLoginUntilFromSettings() : null,
    sub_token: crypto.randomBytes(18).toString('base64url'),
  });
  return getUser(id)!;
}

/** Включить/выключить вход по коду для пользователя.
 *  При включении срок берётся из настроек (codeLoginDays): через столько дней
 *  вход по коду сам отключится. 0 = без срока. forever = true — бессрочно для
 *  ЭТОГО человека, даже если в настройках задан срок (кому код нужен постоянно). */
export function setCodeLogin(userId: string, enabled: boolean, forever = false): void {
  let until: string | null = null;
  if (enabled) {
    const days = Number(getSettings()?.codeLoginDays ?? 15);
    until = forever || days <= 0 ? CODE_LOGIN_FOREVER : new Date(Date.now() + days * 86400000).toISOString();
  }
  db.prepare('UPDATE users SET code_login_until = ?, updated_at = ? WHERE id = ?').run(until, nowIso(), userId);
}

export function updateUserFields(id: string, fields: Record<string, unknown>): User | null {
  const cols = Object.keys(fields);
  if (cols.length) {
    const set = cols.map((c) => `${c} = @${c}`).join(', ');
    db.prepare(`UPDATE users SET ${set}, updated_at = @updated_at WHERE id = @id`).run({ ...fields, id, updated_at: nowIso() });
  }
  return getUser(id);
}
// ── группы людей (1.7.0) ──
// Группа — это категория человека (users.category) плюс правила в user_groups. Категория
// без строки там — группа без правил: так все прежние категории стали группами сами.

/** Имя группы: без лишних пробелов, до 40 символов; пусто/длиннее — null. */
export function normGroupName(raw: unknown): string | null {
  const s = String(raw ?? '').replace(/\s+/g, ' ').trim();
  return s && s.length <= 40 ? s : null;
}

/** Правила группы из присланного JSON: только известные поля и только корректного вида. */
export function normGroupRules(raw: unknown): GroupRules {
  const r = (raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}) as Record<string, unknown>;
  const out: GroupRules = {};
  const strs = (v: unknown, ok: (x: string) => boolean): string[] | undefined =>
    Array.isArray(v) ? [...new Set(v.filter((x): x is string => typeof x === 'string' && ok(x)))] : undefined;
  const srv = strs(r.allowedServers, (x) => x.length > 0 && x.length <= 80);
  if (srv) out.allowedServers = srv;
  const pr = strs(r.allowedProtocols, (x) => x === 'xray' || x === 'amneziawg');
  if (pr) out.allowedProtocols = pr as GroupRules['allowedProtocols'];
  const px = strs(r.allowedProxies, (x) => x === 'http' || x === 'https' || x === 'socks5');
  if (px) out.allowedProxies = px as GroupRules['allowedProxies'];
  for (const k of ['priorityAccess', 'fullAccess', 'appOnly'] as const) if (typeof r[k] === 'boolean') out[k] = r[k] as boolean;
  if (r.deviceLimit === null) out.deviceLimit = null;
  else if (typeof r.deviceLimit === 'number' && Number.isInteger(r.deviceLimit) && r.deviceLimit >= 0 && r.deviceLimit <= 1000) out.deviceLimit = r.deviceLimit;
  if (r.trafficLimitGb === null) out.trafficLimitGb = null;
  else if (typeof r.trafficLimitGb === 'number' && Number.isFinite(r.trafficLimitGb) && r.trafficLimitGb >= 0 && r.trafficLimitGb <= 1e6) out.trafficLimitGb = r.trafficLimitGb;
  if (r.resetPolicy === 'monthly' || r.resetPolicy === 'never') out.resetPolicy = r.resetPolicy;
  return out;
}

const parseRules = (s: unknown): GroupRules => {
  try {
    return normGroupRules(JSON.parse(String(s ?? '{}')));
  } catch {
    return {};
  }
};

/** Все группы: заведённые явно и категории людей; больше участников — выше. */
export function listGroups(): UserGroup[] {
  const map = new Map<string, UserGroup>();
  for (const r of db.prepare('SELECT name, rules FROM user_groups').all() as Array<{ name: string; rules: string }>) {
    map.set(r.name, { name: r.name, rules: parseRules(r.rules), members: 0 });
  }
  const counts = db
    .prepare("SELECT category AS name, COUNT(*) AS n FROM users WHERE deleted_at IS NULL AND category IS NOT NULL AND category != '' GROUP BY category")
    .all() as Array<{ name: string; n: number }>;
  for (const c of counts) {
    const g = map.get(c.name) ?? { name: c.name, rules: {}, members: 0 };
    g.members = c.n;
    map.set(c.name, g);
  }
  return [...map.values()].sort((a, b) => b.members - a.members || a.name.localeCompare(b.name, 'ru'));
}

export function getGroup(name: string): UserGroup | null {
  return listGroups().find((g) => g.name === name) ?? null;
}

/** Создать группу или заменить её правила. */
export function saveGroupRules(name: string, rules: GroupRules): void {
  const now = nowIso();
  db.prepare(
    'INSERT INTO user_groups(name, rules, created_at, updated_at) VALUES(?, ?, ?, ?) ON CONFLICT(name) DO UPDATE SET rules = excluded.rules, updated_at = excluded.updated_at',
  ).run(name, JSON.stringify(normGroupRules(rules)), now, now);
}

/** Переименовать группу вместе с людьми в ней (новое имя должно быть свободно). */
export function renameGroup(from: string, to: string): number {
  return db.transaction(() => {
    const row = db.prepare('SELECT rules FROM user_groups WHERE name = ?').get(from) as { rules: string } | undefined;
    db.prepare('DELETE FROM user_groups WHERE name = ?').run(from);
    if (row) saveGroupRules(to, parseRules(row.rules));
    return db.prepare('UPDATE users SET category = ?, updated_at = ? WHERE category = ? AND deleted_at IS NULL').run(to, nowIso(), from).changes;
  })();
}

/** Удалить группу (только правила; людей в ней быть не должно — проверяет роут). */
export function deleteGroup(name: string): void {
  db.prepare('DELETE FROM user_groups WHERE name = ?').run(name);
}

export function listGroupMembers(name: string): User[] {
  return listUsers().filter((u) => (u.category ?? '') === name);
}

export function softDeleteUser(id: string): void {
  db.prepare('UPDATE users SET deleted_at = ? WHERE id = ?').run(nowIso(), id);
  // Базовое состояние: доступ снят, серверный отзыв ОЖИДАЕТ подтверждения. revoked_at
  // (таймер автоочистки) НЕ ставим здесь — его выставит вызывающий только тем
  // устройствам, чей отзыв на сервере подтверждён (revokeUserAccessOnServers). Иначе
  // при недоступном сервере запись удалилась бы через 3 дня, осиротив живой конфиг.
  db.prepare('UPDATE devices SET is_active = 0, revoke_pending = 1, revoked_at = NULL WHERE user_id = ? AND is_active = 1').run(id);
  // Прокси-логины пользователя тоже гасим (раньше оставались is_active=1 навсегда).
  db.prepare('UPDATE proxy_accounts SET is_active = 0 WHERE user_id = ? AND is_active = 1').run(id);
}

/** Пометить отзыв устройства ПОДТВЕРЖДЁННЫМ. Для удаления пользователя (forCleanup)
 *  ставим revoked_at — запись очистится через grace-период; для приостановки —
 *  оставляем revoked_at пустым (конфиг переживёт паузу до реактивации). */
export function markDeviceRevokeConfirmed(id: string, forCleanup: boolean): void {
  db.prepare('UPDATE devices SET is_active = 0, revoke_pending = 0, revoked_at = ? WHERE id = ?').run(
    forCleanup ? nowIso() : null,
    id,
  );
}

/** Устройства с ожидающим серверным отзывом (сервер был недоступен) — sync повторит.
 *  pending=1 → после подтверждения ставится revoked_at (автоочистка); pending=2 →
 *  приостановка: отзыв подтверждаем, но запись храним (переживёт до реактивации). */
export function listRevokePendingDevices(): Array<{
  id: string; userId: string | null; protocol: string; uuid: string | null; publicKey: string | null; serverId: string; pending: number;
}> {
  return db
    .prepare(
      'SELECT id, user_id AS userId, protocol, uuid, public_key AS publicKey, server_id AS serverId, revoke_pending AS pending FROM devices WHERE revoke_pending != 0',
    )
    .all() as Array<{ id: string; userId: string | null; protocol: string; uuid: string | null; publicKey: string | null; serverId: string; pending: number }>;
}

// ── devices ──
export function listDevices(): Device[] {
  return (db.prepare('SELECT * FROM devices ORDER BY created_at DESC').all() as any[]).map(rowToDevice);
}
export function getDevice(id: string): Device | null {
  const r = db.prepare('SELECT * FROM devices WHERE id = ?').get(id) as any;
  return r ? rowToDevice(r) : null;
}
/** Сырая строка устройства (с uuid/public_key) — для отзыва на сервере. */
export function getDeviceRow(
  id: string,
): { uuid: string | null; public_key: string | null; protocol: string; server_id: string; revoke_pending: number } | null {
  return (db.prepare('SELECT uuid, public_key, protocol, server_id, revoke_pending FROM devices WHERE id = ?').get(id) as any) ?? null;
}
export function countActiveDevices(userId: string, protocol?: string): number {
  const sql = protocol
    ? 'SELECT COUNT(*) AS n FROM devices WHERE user_id = ? AND is_active = 1 AND protocol = ?'
    : 'SELECT COUNT(*) AS n FROM devices WHERE user_id = ? AND is_active = 1';
  const args = protocol ? [userId, protocol] : [userId];
  return (db.prepare(sql).get(...args) as { n: number }).n;
}

/** Активный Xray-конфиг пользователя на сервере (одна конфигурация работает на
 *  любом числе устройств — не плодим по конфигу на устройство). null, если нет. */
export function findActiveXrayDevice(userId: string, serverId: string): Device | null {
  const r = db
    .prepare("SELECT id FROM devices WHERE user_id = ? AND server_id = ? AND protocol = 'xray' AND is_active = 1 ORDER BY created_at DESC LIMIT 1")
    .get(userId, serverId) as { id: string } | undefined;
  return r ? getDevice(r.id) : null;
}

// ── прокси-аккаунты (per-user логин на сервере) ──
const PROXY_TYPES: ProxyType[] = ['http', 'https', 'socks5'];

interface ProxyRow {
  id: string;
  user_id: string | null;
  server_id: string;
  login: string;
  pass_enc: string;
  is_active: number;
  created_at: string;
  received_bytes?: number;
  sent_bytes?: number;
  rx_raw?: number;
  last_seen_at?: string | null;
}

export function findActiveProxyAccount(userId: string, serverId: string): ProxyRow | null {
  return (
    (db
      .prepare('SELECT * FROM proxy_accounts WHERE user_id = ? AND server_id = ? AND is_active = 1 ORDER BY created_at DESC LIMIT 1')
      .get(userId, serverId) as ProxyRow | undefined) ?? null
  );
}
export function getProxyAccountRow(id: string): ProxyRow | null {
  return (db.prepare('SELECT * FROM proxy_accounts WHERE id = ?').get(id) as ProxyRow | undefined) ?? null;
}
export function insertProxyAccountRow(d: { userId: string; serverId: string; login: string; passEnc: string }): ProxyRow {
  const id = newId('px');
  db.prepare('INSERT INTO proxy_accounts(id,user_id,server_id,login,pass_enc,is_active,created_at) VALUES(?,?,?,?,?,1,?)').run(
    id,
    d.userId,
    d.serverId,
    d.login,
    d.passEnc,
    nowIso(),
  );
  return getProxyAccountRow(id)!;
}
export function deactivateProxyAccount(id: string): void {
  db.prepare('UPDATE proxy_accounts SET is_active = 0 WHERE id = ?').run(id);
}
/** Когда доступ приостановлен: исчерпан лимит трафика ЛИБО истёк срок. До 1.10.0 срок
 *  проверялся только при выдаче подписки — уже настроенный VPN продолжал работать сколько
 *  угодно. Ключи снимаются обратимо (quota_blocked): продлили срок — вернулись те же. */
const SQL_STOPPED = `((u.traffic_limit_gb IS NOT NULL AND u.traffic_used_gb >= u.traffic_limit_gb)
           OR (u.expires_at IS NOT NULL AND julianday(u.expires_at) < julianday('now')))`;
const SQL_NOT_STOPPED = `(u.traffic_limit_gb IS NULL OR u.traffic_used_gb < u.traffic_limit_gb)
          AND (u.expires_at IS NULL OR julianday(u.expires_at) IS NULL OR julianday(u.expires_at) >= julianday('now'))`;

/** Активные прокси-аккаунты людей, чей доступ приостановлен (лимит или срок) — их логины
 *  надо погасить на сервере (иначе сохранённые creds работали бы дальше). */
export function listProxyAccountsOverQuota(): Array<{ id: string; login: string; serverId: string }> {
  return db
    .prepare(
      `SELECT p.id AS id, p.login AS login, p.server_id AS serverId
         FROM proxy_accounts p JOIN users u ON u.id = p.user_id
        WHERE p.is_active = 1 AND p.quota_blocked = 0 AND u.deleted_at IS NULL
          AND ${SQL_STOPPED}`,
    )
    .all() as Array<{ id: string; login: string; serverId: string }>;
}
export function setProxyQuotaBlocked(id: string, blocked: boolean): void {
  db.prepare('UPDATE proxy_accounts SET quota_blocked = ? WHERE id = ?').run(blocked ? 1 : 0, id);
}
/** Прокси-логины, снятые по квоте (quota_blocked=1), чей пользователь СНОВА под лимитом —
 *  поднять логин на сервере тем же паролем (симметрия с AWG/Xray restore). */
export function listProxyAccountsToRestore(): Array<{ id: string; login: string; pass: string; serverId: string }> {
  const rows = db
    .prepare(
      `SELECT p.id AS id, p.login AS login, p.pass_enc AS passEnc, p.server_id AS serverId
         FROM proxy_accounts p JOIN users u ON u.id = p.user_id
        WHERE p.quota_blocked = 1 AND p.is_active = 1 AND u.deleted_at IS NULL AND u.is_active = 1
          AND ${SQL_NOT_STOPPED}`,
    )
    .all() as Array<{ id: string; login: string; passEnc: string; serverId: string }>;
  return rows.map((r) => ({ id: r.id, login: r.login, serverId: r.serverId, pass: decryptSecret(r.passEnc) }));
}
/** Устройства (AWG/Xray) пользователей, ИСЧЕРПАВШИХ квоту — их пир/uuid надо снять с
 *  сервера (иначе уже импортированный конфиг тоннелит сверх лимита). Ключи/запись в
 *  БД сохраняются (quota_blocked=1) — при восстановлении лимита пир вернётся без reissue. */
/** Кому пора сказать, что трафик заканчивается: осталось меньше `share` от лимита,
 *  но лимит ещё не исчерпан. Предупредить надо ДО отключения — «внезапно перестало
 *  работать» человек воспринимает как поломку, а не как исчерпанный тариф. */
/** У кого срок закончится в ближайшие `days` дней (ещё не закончился). */
export function listUsersExpiringSoon(days: number): Array<{ id: string; expiresAt: string }> {
  return db
    .prepare(
      `SELECT id, expires_at AS expiresAt FROM users
        WHERE deleted_at IS NULL AND is_active = 1 AND expires_at IS NOT NULL
          AND julianday(expires_at) > julianday('now') AND julianday(expires_at) <= julianday('now') + ?`,
    )
    .all(days) as Array<{ id: string; expiresAt: string }>;
}

export function listUsersLowOnTraffic(share = 0.1): Array<{ id: string; usedGb: number; limitGb: number; monthly: number }> {
  return db
    .prepare(
      `SELECT id, traffic_used_gb AS usedGb, traffic_limit_gb AS limitGb, reset_policy = 'monthly' AS monthly
         FROM users
        WHERE deleted_at IS NULL AND is_active = 1
          AND traffic_limit_gb IS NOT NULL AND traffic_limit_gb > 0
          AND traffic_used_gb < traffic_limit_gb
          AND traffic_used_gb >= traffic_limit_gb * (1 - ?)`,
    )
    .all(share) as Array<{ id: string; usedGb: number; limitGb: number; monthly: number }>;
}

export function listDevicesToBlockForQuota(): Array<{ id: string; serverId: string; protocol: string; userId: string }> {
  // userId нужен, чтобы сказать человеку, ПОЧЕМУ у него перестало работать: для
  // AmneziaWG пир просто исчезает с сервера, и клиент никакой ошибки не показывает.
  return db
    .prepare(
      `SELECT d.id AS id, d.server_id AS serverId, d.protocol AS protocol, d.user_id AS userId
         FROM devices d JOIN users u ON u.id = d.user_id
        WHERE d.is_active = 1 AND d.quota_blocked = 0 AND u.deleted_at IS NULL
          AND d.protocol IN ('xray','amneziawg')
          AND ${SQL_STOPPED}`,
    )
    .all() as Array<{ id: string; serverId: string; protocol: string; userId: string }>;
}
/** Устройства, снятые по квоте (quota_blocked=1), чей пользователь СНОВА под лимитом —
 *  вернуть пир на сервер (тем же ключом → клиентский .conf работает без изменений). */
export function listDevicesToRestoreFromQuota(): Array<{
  id: string; serverId: string; name: string; protocol: string; uuid: string | null; awgPub: string | null; clientIp: string | null; psk: string | null;
}> {
  const rows = db
    .prepare(
      `SELECT d.id AS id, d.server_id AS serverId, d.name AS name, d.protocol AS protocol, d.uuid AS uuid,
              d.public_key AS awgPub, d.client_ip AS clientIp, d.preshared_key_enc AS pskEnc
         FROM devices d JOIN users u ON u.id = d.user_id
        WHERE d.quota_blocked = 1 AND d.is_active = 1 AND u.deleted_at IS NULL AND u.is_active = 1
          AND ${SQL_NOT_STOPPED}`,
    )
    .all() as Array<{ id: string; serverId: string; name: string; protocol: string; uuid: string | null; awgPub: string | null; clientIp: string | null; pskEnc: string | null }>;
  return rows.map((r) => ({
    id: r.id, serverId: r.serverId, name: r.name, protocol: r.protocol, uuid: r.uuid, awgPub: r.awgPub,
    clientIp: r.clientIp, psk: r.pskEnc ? decryptSecret(r.pskEnc) : null,
  }));
}
/** Адреса AmneziaWG, занятые на сервере по базе, — включая снятых за лимит, срок или паузу. */
export function listServerClientIps(serverId: string): string[] {
  return (
    db.prepare("SELECT client_ip AS ip FROM devices WHERE server_id = ? AND client_ip IS NOT NULL AND client_ip != ''").all(serverId) as Array<{ ip: string }>
  ).map((r) => r.ip);
}
export function setQuotaBlocked(id: string, blocked: boolean): void {
  db.prepare('UPDATE devices SET quota_blocked = ? WHERE id = ?').run(blocked ? 1 : 0, id);
}

/** Деактивировать ВСЕ прокси-аккаунты пользователя (при отключении/удалении). */
export function deactivateUserProxyAccounts(userId: string): void {
  db.prepare('UPDATE proxy_accounts SET is_active = 0 WHERE user_id = ? AND is_active = 1').run(userId);
}
export function listProxyAccountRowsOfUser(userId: string): ProxyRow[] {
  return db.prepare('SELECT * FROM proxy_accounts WHERE user_id = ? AND is_active = 1 ORDER BY created_at DESC').all(userId) as ProxyRow[];
}
/** Активные прокси-аккаунты сервера — для сопоставления логина с трафиком в sync. */
export function listServerProxyAccounts(serverId: string): ProxyRow[] {
  return db.prepare('SELECT * FROM proxy_accounts WHERE server_id = ? AND is_active = 1').all(serverId) as ProxyRow[];
}
export function getProxyCounters(id: string): { total: number; rxRaw: number } {
  const r = db.prepare('SELECT received_bytes, sent_bytes, rx_raw FROM proxy_accounts WHERE id = ?').get(id) as
    | { received_bytes: number | null; sent_bytes: number | null; rx_raw: number | null }
    | undefined;
  return { total: (r?.received_bytes ?? 0) + (r?.sent_bytes ?? 0), rxRaw: r?.rx_raw ?? 0 };
}
export function updateProxyAccountTraffic(id: string, f: { receivedBytes: number; sentBytes: number; rxRaw: number; lastSeenAt?: string }): void {
  db.prepare(
    'UPDATE proxy_accounts SET received_bytes = ?, sent_bytes = ?, rx_raw = ?' +
      (f.lastSeenAt ? ', last_seen_at = ?' : '') +
      ' WHERE id = ?',
  ).run(...(f.lastSeenAt ? [f.receivedBytes, f.sentBytes, f.rxRaw, f.lastSeenAt, id] : [f.receivedBytes, f.sentBytes, f.rxRaw, id]));
}

/** Доступные пользователю на сервере типы прокси = разрешено пользователю ∩
 *  реально установлено на сервере. */
export function availableProxyTypes(user: User, server: Server): ProxyType[] {
  const allow = new Set(user.allowedProxies);
  const inst = new Set(server.protocols as string[]);
  return PROXY_TYPES.filter((t) => allow.has(t) && inst.has(t));
}

/** Собрать ProxyAccount для показа владельцу/админу: пароль расшифрован (у прокси
 *  он нужен для подключения), эндпоинты — по портам сервера ∩ типам пользователя. */
export function buildProxyAccountView(row: ProxyRow): ProxyAccount | null {
  const server = getServer(row.server_id);
  if (!server) return null;
  const user = row.user_id ? getUser(row.user_id) : null;
  const px = getServerProxy(server.host);
  const allow = new Set<ProxyType>(user ? user.allowedProxies : PROXY_TYPES);
  const endpoints: ProxyEndpoint[] = [];
  if (px) {
    if (px.httpPort && allow.has('http')) endpoints.push({ type: 'http', host: server.host, port: px.httpPort });
    if (px.socksPort && allow.has('socks5')) endpoints.push({ type: 'socks5', host: server.host, port: px.socksPort });
    if (px.httpsPort && allow.has('https')) endpoints.push({ type: 'https', host: px.httpsHost || server.host, port: px.httpsPort });
  }
  return {
    id: row.id,
    userId: row.user_id ?? null,
    serverId: server.id,
    serverName: server.name,
    serverHost: server.host,
    login: row.login,
    password: decryptSecret(row.pass_enc),
    endpoints,
    trafficGb: ((row.received_bytes ?? 0) + (row.sent_bytes ?? 0)) / 1e9,
    lastSeenAt: row.last_seen_at ?? null,
    isActive: !!row.is_active,
    createdAt: row.created_at,
  };
}

/** Прокси-аккаунты пользователя как готовые view (для кабинета). Логины вне
 *  разрешённого (см. proxyInScope) не показываем сразу — на сервере их снимет sync. */
export function listProxyAccountsOfUser(userId: string): ProxyAccount[] {
  const user = getUser(userId);
  return listProxyAccountRowsOfUser(userId)
    .filter((r) => !user || proxyInScope(r.server_id, user.allowedServers))
    .map((r) => buildProxyAccountView(r))
    .filter((x): x is ProxyAccount => x !== null);
}

/** Прокси-логин человеку положен, пока его сервер в списке разрешённых. Раньше сужение
 *  доступа снимало только VPN-конфиги (outOfScopeDevices в routes.ts), а прокси-логины
 *  жили дальше — на сервере и в кабинете: 21.12.2026 у владельца висели «Франция 1» и
 *  прокси удалённого сервера при одной разрешённой «Франции-Claude».
 *  Пустой список ТИПОВ прокси логин сознательно не снимает: на 21.12 так жил рабочий
 *  прокси с живым трафиком, и молча рвать его из-за галочки было бы сюрпризом. */
export function proxyInScope(serverId: string, allowedServers: readonly string[]): boolean {
  return allowedServers.includes(serverId);
}

/** Активные прокси-логины вне разрешённого человеку — sync снимает их с сервера. */
export function listProxyAccountsOutOfScope(): Array<{ id: string; login: string; serverId: string; userId: string }> {
  const rows = db
    .prepare(
      `SELECT p.id AS id, p.login AS login, p.server_id AS serverId, p.user_id AS userId, u.allowed_servers AS allowedServers
         FROM proxy_accounts p JOIN users u ON u.id = p.user_id
        WHERE p.is_active = 1`,
    )
    .all() as Array<{ id: string; login: string; serverId: string; userId: string; allowedServers: string | null }>;
  const list = (s: string | null): string[] => {
    try {
      const v = JSON.parse(s || '[]');
      return Array.isArray(v) ? v.map(String) : [];
    } catch {
      return [];
    }
  };
  return rows
    .filter((r) => !proxyInScope(r.serverId, list(r.allowedServers)))
    .map(({ id, login, serverId, userId }) => ({ id, login, serverId, userId }));
}
// Устройства сервера с ключами — для синхронизации трафика. Берём ВСЕ (в т.ч.
// отозванные, но не удалённые): пользователь мог перевыпустить конфиг, а телефон
// остался на старом пире — его трафик всё равно нужно показать.
export function listServerDeviceKeys(
  serverId: string,
): Array<{ id: string; userId: string | null; publicKey: string | null; uuid: string | null; protocol: string }> {
  return (
    db.prepare('SELECT id, user_id, public_key, uuid, protocol FROM devices WHERE server_id = ? AND public_key IS NOT NULL').all(serverId) as any[]
  ).map((r) => ({ id: r.id, userId: r.user_id ?? null, publicKey: r.public_key ?? null, uuid: r.uuid ?? null, protocol: r.protocol }));
}
/** Активные устройства сервера с полями для повторного провижининга (после восстановления). */
export function getServerDevicesForResync(
  serverId: string,
): Array<{ name: string; protocol: string; uuid: string | null; publicKey: string | null; clientIp: string | null; presharedKeyEnc: string | null }> {
  // quota_blocked = 0: НЕ воскрешаем пиров, снятых за превышение квоты — иначе при
  // восстановлении сервера over-quota пользователь снова получал бы рабочий туннель
  // (enforcement его больше не снимет: listDevicesToBlockForQuota требует quota_blocked=0).
  return (
    db.prepare('SELECT name, protocol, uuid, public_key, client_ip, preshared_key_enc FROM devices WHERE server_id = ? AND is_active = 1 AND quota_blocked = 0').all(serverId) as any[]
  ).map((r) => ({ name: r.name, protocol: r.protocol, uuid: r.uuid ?? null, publicKey: r.public_key ?? null, clientIp: r.client_ip ?? null, presharedKeyEnc: r.preshared_key_enc ?? null }));
}

/** Параметры обфускации AmneziaWG, вытащенные из УЖЕ ВЫДАННОГО клиентского конфига
 *  этого сервера. Спасательный источник при восстановлении сервера на НОВОМ боксе,
 *  когда keyvault.awg_params пуст (сервер провижинился до появления колонки awg_params):
 *  без этого genAwgParams() сгенерил бы НОВЫЕ случайные, и ВСЕ выданные AWG-конфиги
 *  перестали бы подключаться (обфускация обязана совпадать). */
export function awgParamsFromDevice(
  serverId: string,
): { Jc: number; Jmin: number; Jmax: number; S1: number; S2: number; H1: number; H2: number; H3: number; H4: number } | null {
  const r = db
    .prepare("SELECT conf FROM devices WHERE server_id = ? AND protocol = 'amneziawg' AND conf IS NOT NULL ORDER BY created_at ASC LIMIT 1")
    .get(serverId) as { conf: string | null } | undefined;
  const conf = decConf(r?.conf);
  if (!conf) return null;
  const p = (k: string): number | null => {
    const m = conf.match(new RegExp('^' + k + '\\s*=\\s*(\\d+)', 'm'));
    return m ? Number(m[1]) : null;
  };
  const v = { Jc: p('Jc'), Jmin: p('Jmin'), Jmax: p('Jmax'), S1: p('S1'), S2: p('S2'), H1: p('H1'), H2: p('H2'), H3: p('H3'), H4: p('H4') };
  if (Object.values(v).some((x) => x == null)) return null;
  return v as { Jc: number; Jmin: number; Jmax: number; S1: number; S2: number; H1: number; H2: number; H3: number; H4: number };
}

/** Параметры обфускации из САМОГО СВЕЖЕГО действующего AWG-конфига сервера — то, что
 *  сейчас на руках у людей (см. pickAwgParams). null — конфигов нет или в них не все поля. */
export function awgParamsIssued(
  serverId: string,
): { Jc: number; Jmin: number; Jmax: number; S1: number; S2: number; H1: number; H2: number; H3: number; H4: number } | null {
  const r = db
    .prepare("SELECT conf FROM devices WHERE server_id = ? AND protocol = 'amneziawg' AND conf IS NOT NULL AND revoked_at IS NULL ORDER BY created_at DESC LIMIT 1")
    .get(serverId) as { conf: string | null } | undefined;
  const conf = decConf(r?.conf);
  if (!conf) return null;
  const p = (k: string): number | null => {
    const m = conf.match(new RegExp('^' + k + '\\s*=\\s*(\\d+)', 'm'));
    return m ? Number(m[1]) : null;
  };
  const v = { Jc: p('Jc'), Jmin: p('Jmin'), Jmax: p('Jmax'), S1: p('S1'), S2: p('S2'), H1: p('H1'), H2: p('H2'), H3: p('H3'), H4: p('H4') };
  if (Object.values(v).some((x) => x == null)) return null;
  return v as { Jc: number; Jmin: number; Jmax: number; S1: number; S2: number; H1: number; H2: number; H3: number; H4: number };
}

/** Порт AmneziaWG из УЖЕ ВЫДАННОГО клиентского конфига (строка «Endpoint = host:port»).
 *  Спасательный источник при восстановлении, когда порты в server_keys не сохранены
 *  (старая установка до персиста портов): иначе restore взял бы DEFAULT 51820, а
 *  клиентские .conf целятся в старый порт → AWG отваливается. */
export function awgPortFromDevice(serverId: string): number | null {
  const r = db
    .prepare("SELECT conf FROM devices WHERE server_id = ? AND protocol = 'amneziawg' AND conf IS NOT NULL ORDER BY created_at ASC LIMIT 1")
    .get(serverId) as { conf: string | null } | undefined;
  const conf = decConf(r?.conf);
  const m = conf?.match(/^Endpoint\s*=\s*\S+?:(\d+)\s*$/m);
  const port = m ? Number(m[1]) : NaN;
  return Number.isInteger(port) && port >= 1 && port <= 65535 ? port : null;
}
/** Порт Xray из уже выданной ссылки устройства (vless://uuid@host:port?...). */
export function xrayPortFromDevice(serverId: string): number | null {
  const r = db
    .prepare("SELECT link FROM devices WHERE server_id = ? AND protocol = 'xray' AND link IS NOT NULL ORDER BY created_at ASC LIMIT 1")
    .get(serverId) as { link: string | null } | undefined;
  const m = r?.link?.match(/@[^/?#:]+:(\d+)/);
  const port = m ? Number(m[1]) : NaN;
  return Number.isInteger(port) && port >= 1 && port <= 65535 ? port : null;
}

/** Накопленный трафик устройства и последнее сырое показание счётчиков сервера.
 *  received_bytes/sent_bytes — накопленное за всё время, rx_raw/tx_raw — что
 *  показывал сервер в прошлый замер (для вычисления прироста). */
export function getDeviceCounters(id: string): { rxTotal: number; txTotal: number; rxRaw: number; txRaw: number } {
  const r = db.prepare('SELECT received_bytes, sent_bytes, rx_raw, tx_raw FROM devices WHERE id = ?').get(id) as
    | { received_bytes: number | null; sent_bytes: number | null; rx_raw: number | null; tx_raw: number | null }
    | undefined;
  return {
    rxTotal: r?.received_bytes ?? 0,
    txTotal: r?.sent_bytes ?? 0,
    rxRaw: r?.rx_raw ?? 0,
    txRaw: r?.tx_raw ?? 0,
  };
}

/**
 * Отключить устройства, которые не выходили на связь дольше N дней.
 * ВАЖНО: last_seen_at пишется только для AmneziaWG (по handshake). У Xray
 * активность пока не отслеживается, поэтому его устройства сюда не попадают —
 * это осознанно: не отключаем то, о неактивности чего не знаем наверняка.
 * Возвращает число отключённых.
 */
export interface DisabledDevice {
  id: string;
  userId: string | null;
  name: string;
  serverId: string;
  protocol: string;
  uuid: string | null;
  publicKey: string | null;
}
/** Отключить неактивные устройства (флаг в БД) и вернуть их — чтобы вызывающий
 *  ещё и отозвал их конфиги на сервере по SSH. */
export function disableInactiveDevices(days: number): DisabledDevice[] {
  if (!days || days <= 0) return [];
  const cutoff = new Date(Date.now() - days * 86400000).toISOString();
  // Сервер был недоступен хоть часть этого срока — о неактивности ничего не знаем: люди не
  // могли подключиться (или панель не видела). Ждём полного срока непрерывной связи.
  const blind = new Set(
    (
      db
        .prepare(
          `SELECT s.id FROM servers s WHERE s.agent != 'online' OR s.detached = 1
              OR EXISTS (SELECT 1 FROM server_status_events e WHERE e.server_id = s.id AND e.at > ?)`,
        )
        .all(cutoff) as Array<{ id: string }>
    ).map((r) => r.id),
  );
  // Только AmneziaWG: по нему у нас есть достоверная активность (handshake).
  const all = db
    .prepare(
      // quota_blocked=0: у снятого по квоте пира НЕТ handshake по построению, поэтому
      // его «неактивность» — следствие enforcement, а не пользователя. Иначе запись
      // отключилась бы и очистилась, и возврат по сбросу квоты стал бы невозможен (#8).
      "SELECT id, user_id AS userId, name, server_id AS serverId, protocol, uuid, public_key AS publicKey FROM devices WHERE is_active = 1 AND quota_blocked = 0 AND protocol = 'amneziawg' AND last_seen_at IS NOT NULL AND last_seen_at < ?",
    )
    .all(cutoff) as DisabledDevice[];
  const rows = all.filter((r) => !blind.has(r.serverId));
  for (const r of rows) {
    // Отзыв на сервере делает вызывающий (sync) и подтверждает его через
    // markDeviceRevokeConfirmed(…, true). Здесь — pending=1: доступ снят, автоочистка
    // не тронет запись, пока серверный отзыв не подтверждён (иначе конфиг осиротеет).
    db.prepare('UPDATE devices SET is_active = 0, revoke_pending = 1, revoked_at = NULL WHERE id = ?').run(r.id);
    if (r.userId) addHistory(r.userId, `Устройство «${r.name}» отключено автоматически: неактивно более ${days} дн`);
  }
  if (rows.length) addLog(`Автоотключение неактивных устройств: ${rows.length}`);
  return rows;
}

/** Пересчёт расхода трафика и последней активности пользователя из ВСЕХ его
 *  устройств ПЛЮС трафик уже удалённых конфигов (retired_traffic_gb): иначе
 *  удаление/очистка конфига уменьшало бы расход и возвращало квоту. */
export function recomputeUserUsage(userId: string): void {
  const row = db
    .prepare('SELECT COALESCE(SUM(traffic_gb),0) AS tg, MAX(last_seen_at) AS ls FROM devices WHERE user_id = ?')
    .get(userId) as { tg: number; ls: string | null };
  const retired = (db.prepare('SELECT retired_traffic_gb AS r FROM users WHERE id = ?').get(userId) as { r: number } | undefined)?.r ?? 0;
  // Трафик прокси-аккаунтов тоже входит в квоту — иначе через прокси (аварийный
  // доступ) можно было бы качать без учёта, обойдя лимит по гигабайтам.
  const px = db
    .prepare('SELECT COALESCE(SUM(received_bytes + sent_bytes),0) AS b, MAX(last_seen_at) AS ls FROM proxy_accounts WHERE user_id = ?')
    .get(userId) as { b: number; ls: string | null };
  const lastSeen = [row.ls, px.ls].filter(Boolean).sort().pop() ?? null; // самый свежий из устройств/прокси
  // Месячная политика: из накопленного вычитаем базовую линию начала периода, поэтому
  // расход показывается ЗА ТЕКУЩИЙ период. baseline по умолчанию 0 → для 'never'-политики
  // и старых записей поведение прежнее (весь накопленный расход).
  const baseline = (db.prepare('SELECT usage_baseline_gb AS b FROM users WHERE id = ?').get(userId) as { b: number } | undefined)?.b ?? 0;
  const cumulative = (row.tg ?? 0) + retired + (px.b ?? 0) / 1e9;
  db.prepare('UPDATE users SET traffic_used_gb = @tg, last_activity_at = COALESCE(@ls, last_activity_at) WHERE id = @id').run({
    tg: Math.max(0, cumulative - baseline),
    ls: lastSeen,
    id: userId,
  });
}

/** Общий накопленный расход пользователя (без вычета baseline), ГБ — устройства +
 *  удалённые (retired) + прокси. Нужен для установки базовой линии при месячном сбросе. */
function cumulativeUsageGb(userId: string): number {
  const tg = (db.prepare('SELECT COALESCE(SUM(traffic_gb),0) AS t FROM devices WHERE user_id = ?').get(userId) as { t: number }).t;
  const retired = (db.prepare('SELECT retired_traffic_gb AS r FROM users WHERE id = ?').get(userId) as { r: number } | undefined)?.r ?? 0;
  const px = (db.prepare('SELECT COALESCE(SUM(received_bytes + sent_bytes),0) AS b FROM proxy_accounts WHERE user_id = ?').get(userId) as { b: number }).b;
  return (tg ?? 0) + retired + (px ?? 0) / 1e9;
}

/** Месячный сброс квоты для пользователей с reset_policy='monthly'. Раз в календарный
 *  месяц (UTC) фиксирует базовую линию = текущий накопленный расход, помечает период и
 *  пересчитывает traffic_used_gb (→ ~0). Разблокировку по квоте затем делает обычный цикл
 *  синка (usage < limit). Идемпотентно: срабатывает раз на период. Возвращает число сброшенных. */
export function resetMonthlyQuotas(): number {
  const month = nowIso().slice(0, 7); // YYYY-MM (UTC)
  const users = db
    .prepare(
      "SELECT id FROM users WHERE reset_policy = 'monthly' AND deleted_at IS NULL AND (usage_period IS NULL OR usage_period != ?)",
    )
    .all(month) as Array<{ id: string }>;
  for (const u of users) {
    const baseline = cumulativeUsageGb(u.id);
    db.prepare('UPDATE users SET usage_baseline_gb = @b, usage_period = @m WHERE id = @id').run({ b: baseline, m: month, id: u.id });
    recomputeUserUsage(u.id);
  }
  if (users.length) addLog(`Месячный сброс квоты: ${users.length}`);
  return users.length;
}

/** Сменить, как считается лимит трафика: «в месяц» или «за всё время». На «в месяц»
 *  базовую линию ставим так, чтобы расход этого месяца (помесячный учёт) сохранился:
 *  иначе переведённый 20-го числа получил бы весь лимит заново. */
export function setResetPolicy(userId: string, policy: 'never' | 'monthly'): void {
  if (policy === 'monthly') {
    const monthGb = getUsersTrafficMonths(userId)[userId]?.cur ?? 0;
    const baseline = Math.max(0, cumulativeUsageGb(userId) - monthGb);
    db.prepare("UPDATE users SET reset_policy = 'monthly', usage_baseline_gb = @b, usage_period = @m WHERE id = @id").run({
      b: baseline,
      m: monthKey(),
      id: userId,
    });
  } else {
    db.prepare("UPDATE users SET reset_policy = 'never', usage_baseline_gb = 0, usage_period = NULL WHERE id = ?").run(userId);
  }
  recomputeUserUsage(userId);
}

/** Суммарный трафик сервера — из ПЕРСИСТЕНТНЫХ накопленных счётчиков всех его
 *  устройств и прокси-аккаунтов (не из «увиденных за один цикл синка»). Иначе цикл,
 *  в котором из-за холодного SSH/частичного замера видна лишь часть устройств,
 *  схлопывал бы итог сервера до нуля, а следующий цикл возвращал бы его назад —
 *  и график считал этот «возврат» фантомным трафиком (см. sync.ts). */
export function serverTrafficGb(serverId: string): number {
  const dev = (db.prepare('SELECT COALESCE(SUM(received_bytes + sent_bytes),0) AS b FROM devices WHERE server_id = ?').get(serverId) as { b: number }).b;
  const prx = (db.prepare('SELECT COALESCE(SUM(received_bytes + sent_bytes),0) AS b FROM proxy_accounts WHERE server_id = ?').get(serverId) as { b: number }).b;
  return (dev + prx) / 1e9;
}

export function insertDevice(d: {
  userId: string | null; name: string; serverId: string; protocol: string;
  uuid?: string | null; publicKey?: string | null; privateKeyEnc?: string | null; presharedKeyEnc?: string | null;
  clientIp?: string | null; link?: string | null; conf?: string | null; source?: string; managementLevel?: string;
}): Device {
  const id = newId('d');
  db.prepare(
    `INSERT INTO devices(id,user_id,name,server_id,protocol,is_active,created_at,uuid,public_key,private_key_enc,
      preshared_key_enc,client_ip,link,conf,source,management_level,monitoring_available)
     VALUES(@id,@user_id,@name,@server_id,@protocol,1,@created_at,@uuid,@public_key,@private_key_enc,
      @preshared_key_enc,@client_ip,@link,@conf,@source,@management_level,1)`,
  ).run({
    id, user_id: d.userId, name: d.name, server_id: d.serverId, protocol: d.protocol, created_at: nowIso(),
    uuid: d.uuid ?? null, public_key: d.publicKey ?? null, private_key_enc: d.privateKeyEnc ?? null,
    preshared_key_enc: d.presharedKeyEnc ?? null, client_ip: d.clientIp ?? null, link: d.link ?? null,
    conf: encConf(d.conf), source: d.source ?? 'managed', management_level: d.managementLevel ?? 'managed',
  });
  return getDevice(id)!;
}
export function updateDeviceFields(id: string, fields: Record<string, unknown>): Device | null {
  const cols = Object.keys(fields);
  if (cols.length) {
    const set = cols.map((c) => `${c} = @${c}`).join(', ');
    db.prepare(`UPDATE devices SET ${set} WHERE id = @id`).run({ ...fields, id });
  }
  return getDevice(id);
}
/** Одноразово шифрует существующие открытые .conf (AmneziaWG) в БД. Идемпотентно:
 *  уже зашифрованные (префикс v1.) пропускаются. Вызывается при старте. */
export function migrateEncryptConfs(): number {
  const rows = db
    .prepare("SELECT id, conf FROM devices WHERE conf IS NOT NULL AND conf <> '' AND conf NOT LIKE 'v1.%'")
    .all() as Array<{ id: string; conf: string }>;
  if (!rows.length) return 0;
  const upd = db.prepare('UPDATE devices SET conf = ? WHERE id = ?');
  const tx = db.transaction(() => {
    for (const r of rows) upd.run(encConf(r.conf), r.id);
  });
  tx();
  return rows.length;
}

export function deleteDevice(id: string): void {
  // Перед удалением «списываем» трафик устройства на пользователя, иначе расход
  // (сумма по устройствам) уменьшился бы и вернул часть квоты. Затем пересчитываем.
  const d = db.prepare('SELECT user_id, traffic_gb FROM devices WHERE id = ?').get(id) as
    | { user_id: string | null; traffic_gb: number | null }
    | undefined;
  const tx = db.transaction(() => {
    // Паспорт конфига — чтобы его расход остался в истории (графики, «кто израсходовал»).
    db.prepare(
      `INSERT OR REPLACE INTO deleted_devices(id, user_id, name, protocol, server_id, deleted_at)
       SELECT id, user_id, name, protocol, server_id, ? FROM devices WHERE id = ?`,
    ).run(nowIso(), id);
    if (d?.user_id && d.traffic_gb) {
      db.prepare('UPDATE users SET retired_traffic_gb = retired_traffic_gb + ? WHERE id = ?').run(d.traffic_gb, d.user_id);
    }
    db.prepare('DELETE FROM devices WHERE id = ?').run(id);
  });
  tx();
  if (d?.user_id) recomputeUserUsage(d.user_id);
}

/** Переименовать устройство (пользователь/админ). Пустое имя не допускаем. */
export function renameDevice(id: string, name: string): Device | null {
  const n = name.trim().slice(0, 60);
  if (!n) return getDevice(id);
  db.prepare('UPDATE devices SET name = ? WHERE id = ?').run(n, id);
  return getDevice(id);
}

/** Автоочистка ОТДЕЛЬНО отозванных записей старше graceDays: конфиг уже мёртв
 *  на сервере (индивидуально отозван/истёк по неактивности), запись только
 *  засоряет список и включить её нельзя. Приостановка пользователя (setUserActive)
 *  revoked_at НЕ ставит — её конфиги сюда не попадают и переживают паузу.
 *  Через deleteDevice: трафик списывается, расход не «возвращается». Число удалённых. */
export function cleanupRevokedDevices(graceDays = 3): number {
  const cutoff = new Date(Date.now() - graceDays * 86400000).toISOString();
  // revoke_pending = 0: удаляем ТОЛЬКО с подтверждённым серверным отзывом — иначе
  // живой (не отозванный) конфиг осиротел бы на сервере без возможности отзыва.
  const ids = db
    .prepare('SELECT id FROM devices WHERE is_active = 0 AND revoke_pending = 0 AND revoked_at IS NOT NULL AND revoked_at < ?')
    .all(cutoff) as Array<{ id: string }>;
  for (const r of ids) deleteDevice(r.id);
  return ids.length;
}

// ── servers ──
export function listServers(): Server[] {
  // «Пользователи» считаем реально: сколько живых пользователей имеют активный
  // конфиг на этом сервере (раньше колонка users никем не заполнялась → всегда 0).
  const counts = db
    .prepare(
      `SELECT d.server_id AS sid, COUNT(DISTINCT d.user_id) AS n
         FROM devices d JOIN users u ON u.id = d.user_id AND u.deleted_at IS NULL
        WHERE d.is_active = 1 GROUP BY d.server_id`,
    )
    .all() as Array<{ sid: string; n: number }>;
  const byServer = new Map(counts.map((c) => [c.sid, c.n]));
  return (db.prepare('SELECT * FROM servers ORDER BY created_at ASC').all() as any[]).map((r) =>
    withEndpoint({
      ...rowToServer(r),
      users: byServer.get(r.id) ?? 0,
    }),
  );
}
export function getServer(id: string): Server | null {
  const r = db.prepare('SELECT * FROM servers WHERE id = ?').get(id) as any;
  return r ? withEndpoint(rowToServer(r)) : null;
}

// ── Endpoint Profile: порты и legacy-алиасы (в server_keys, по домену — переживают
// удаление физического сервера, как и ключи) ──
export const DEFAULT_PORTS: ServerPorts = { xray: 443, awg: 51820, http: 8080, socks: 1080, https: 8443 };

export function getEndpointPorts(rawHost: string): ServerPorts {
  const host = domainKey(rawHost);
  const r = db.prepare('SELECT port_xray, port_awg, port_http, port_socks, port_https FROM server_keys WHERE domain = ?').get(host) as any;
  return {
    xray: r?.port_xray ?? DEFAULT_PORTS.xray,
    awg: r?.port_awg ?? DEFAULT_PORTS.awg,
    http: r?.port_http ?? DEFAULT_PORTS.http,
    socks: r?.port_socks ?? DEFAULT_PORTS.socks,
    https: r?.port_https ?? DEFAULT_PORTS.https,
  };
}
/** Порты, ЯВНО сохранённые в server_keys (null = не персистились; getEndpointPorts тогда
 *  молча отдаёт DEFAULT_PORTS, что при restore опасно — см. awgPortFromDevice). */
export function getSavedEndpointPorts(rawHost: string): { xray: number | null; awg: number | null } {
  const r = db.prepare('SELECT port_xray, port_awg FROM server_keys WHERE domain = ?').get(domainKey(rawHost)) as { port_xray?: number | null; port_awg?: number | null } | undefined;
  return { xray: r?.port_xray ?? null, awg: r?.port_awg ?? null };
}
export function saveEndpointPorts(rawHost: string, p: Partial<ServerPorts>): void {
  const host = domainKey(rawHost);
  // upsert: строка server_keys может ещё не существовать (порты выбраны до установки).
  db.prepare('INSERT INTO server_keys(domain, updated_at) VALUES(?, ?) ON CONFLICT(domain) DO NOTHING').run(host, nowIso());
  const cur = getEndpointPorts(host);
  const next = { ...cur, ...p };
  db.prepare('UPDATE server_keys SET port_xray=?, port_awg=?, port_http=?, port_socks=?, port_https=?, updated_at=? WHERE domain=?')
    .run(next.xray, next.awg, next.http, next.socks, next.https, nowIso(), host);
}
export function getLegacyPorts(rawHost: string): LegacyPort[] {
  const host = domainKey(rawHost);
  const r = db.prepare('SELECT legacy_ports FROM server_keys WHERE domain = ?').get(host) as { legacy_ports?: string } | undefined;
  try {
    const arr = JSON.parse(r?.legacy_ports || '[]');
    return Array.isArray(arr) ? arr : [];
  } catch {
    return [];
  }
}
export function addLegacyPort(rawHost: string, proto: LegacyPort['proto'], port: number, target: number): void {
  const host = domainKey(rawHost);
  db.prepare('INSERT INTO server_keys(domain, updated_at) VALUES(?, ?) ON CONFLICT(domain) DO NOTHING').run(host, nowIso());
  const list = getLegacyPorts(host).filter((l) => !(l.proto === proto && l.port === port));
  list.push({ proto, port, target, since: nowIso() });
  db.prepare('UPDATE server_keys SET legacy_ports = ? WHERE domain = ?').run(JSON.stringify(list), host);
}
export function removeLegacyPort(rawHost: string, proto: LegacyPort['proto'], port: number): LegacyPort | null {
  const host = domainKey(rawHost);
  const list = getLegacyPorts(host);
  const found = list.find((l) => l.proto === proto && l.port === port) ?? null;
  db.prepare('UPDATE server_keys SET legacy_ports = ? WHERE domain = ?').run(JSON.stringify(list.filter((l) => l !== found)), host);
  return found;
}
/** Пере-указать цель всех legacy-алиасов данного протокола на новый порт (в БД). */
export function retargetLegacyPorts(rawHost: string, proto: LegacyPort['proto'], newTarget: number): void {
  const host = domainKey(rawHost);
  const list = getLegacyPorts(host).map((l) => (l.proto === proto ? { ...l, target: newTarget } : l));
  db.prepare('UPDATE server_keys SET legacy_ports = ? WHERE domain = ?').run(JSON.stringify(list), host);
}
/** Прежние маски Reality, которые сервер ещё принимает (переходный период после смены). */
export function getLegacyMasks(rawHost: string): LegacyMask[] {
  const host = domainKey(rawHost);
  const r = db.prepare('SELECT legacy_snis FROM server_keys WHERE domain = ?').get(host) as { legacy_snis?: string } | undefined;
  try {
    const arr = JSON.parse(r?.legacy_snis || '[]');
    return Array.isArray(arr) ? arr.filter((m) => m && typeof m.sni === 'string') : [];
  } catch {
    return [];
  }
}
export function setLegacyMasks(rawHost: string, list: LegacyMask[]): void {
  const host = domainKey(rawHost);
  db.prepare('INSERT INTO server_keys(domain, updated_at) VALUES(?, ?) ON CONFLICT(domain) DO NOTHING').run(host, nowIso());
  db.prepare('UPDATE server_keys SET legacy_snis = ?, updated_at = ? WHERE domain = ?').run(JSON.stringify(list), nowIso(), host);
}
/** Новая маска в уже выданных Xray-ссылках сервера (uuid/ключи не трогаем): подписка
 *  отдаёт ссылки из БД, и приложения подхватят маску при следующем обновлении подписки. */
export function retargetXrayLinksSni(serverId: string, sni: string): number {
  const rows = db.prepare("SELECT id, link FROM devices WHERE server_id = ? AND protocol = 'xray' AND link IS NOT NULL").all(serverId) as Array<{ id: string; link: string }>;
  const upd = db.prepare('UPDATE devices SET link = ? WHERE id = ?');
  let n = 0;
  db.transaction(() => {
    for (const r of rows) {
      const next = r.link.replace(/([?&]sni=)[^&#]*/, `$1${encodeURIComponent(sni)}`);
      if (next !== r.link) {
        upd.run(next, r.id);
        n++;
      }
    }
  })();
  return n;
}
/** Итог самопроверки установки сервера (null — снять). */
export function setInstallCheck(serverId: string, check: InstallCheckResult | null): void {
  db.prepare('UPDATE servers SET install_check = ? WHERE id = ?').run(check ? JSON.stringify(check) : null, serverId);
}
/** Есть ли на сервере выданные Xray-устройства (без них переходный период маски не нужен). */
export function hasActiveXrayDevices(serverId: string): boolean {
  return !!db.prepare("SELECT 1 FROM devices WHERE server_id = ? AND protocol = 'xray' AND revoked_at IS NULL LIMIT 1").get(serverId);
}
/** Профиль endpoint'а для мастера: есть ли сохранённые ключи/порты по этому домену. */
export function getEndpointProfile(rawHost: string): { exists: boolean; ports: ServerPorts; legacyPorts: LegacyPort[]; hasXrayKeys: boolean; hasAwgKeys: boolean; updatedAt: string | null } {
  const host = domainKey(rawHost);
  const r = db.prepare('SELECT xray_reality_pubkey, awg_server_pubkey, updated_at FROM server_keys WHERE domain = ?').get(host) as any;
  return {
    exists: !!r,
    ports: getEndpointPorts(host),
    legacyPorts: getLegacyPorts(host),
    hasXrayKeys: !!r?.xray_reality_pubkey,
    hasAwgKeys: !!r?.awg_server_pubkey,
    updatedAt: r?.updated_at ?? null,
  };
}
export function deleteEndpointProfile(rawHost: string): void {
  db.prepare('DELETE FROM server_keys WHERE domain = ?').run(domainKey(rawHost));
}
/** У сервера сменили адрес (поле «Домен или IP»): его ключи, порты, маскировка и настройки
 *  лежат в server_keys ПО ДОМЕНУ — переносим строку на новое имя. Без этого сервер под
 *  новым адресом выглядел чистым: порты откатывались к стандартным, «нет reality-ключей»,
 *  а следующая установка выпускала новые ключи и убивала все выданные конфиги.
 *  Не переносим, если под новым именем уже есть сохранённый профиль (сервер берёт его)
 *  или старым именем пользуется другой сервер. Возвращает true, если перенесли. */
export function moveEndpointProfile(oldHost: string, newHost: string, serverId: string): boolean {
  const from = domainKey(oldHost);
  const to = domainKey(newHost);
  if (!from || !to || from === to) return false;
  return db.transaction((): boolean => {
    if (!db.prepare('SELECT 1 FROM server_keys WHERE domain = ?').get(from)) return false;
    if (db.prepare('SELECT 1 FROM server_keys WHERE domain = ?').get(to)) return false;
    const shared = (db.prepare('SELECT host FROM servers WHERE id != ?').all(serverId) as Array<{ host: string }>).some(
      (s) => domainKey(s.host) === from,
    );
    if (shared) return false;
    db.prepare('UPDATE server_keys SET domain = ?, updated_at = ? WHERE domain = ?').run(to, nowIso(), from);
    return true;
  })();
}

/** Пер-серверные настройки генерации конфига (маршрутизация НА УСТРОЙСТВЕ). Каждое
 *  поле: значение сервера или наследование глобальной настройки (NULL). fallbackTypes
 *  фильтрует, какие прокси-каналы использовать как запасные. */
export type FallbackType = 'https' | 'http' | 'socks';
export interface EndpointConfig {
  /** Совместимость: false ⇔ сервер выдаёт ТОЛЬКО полный туннель (profiles === 'full'). */
  xrayWhitelist: boolean;
  /** 'both' — умный + полный, 'full' — только полный, 'smart' — только умный. */
  profiles: 'both' | 'full' | 'smart';
  /** Направление умного профиля: список → VPN (основной) или список → напрямую (унаследованный). */
  smartDirection: 'match-vpn' | 'match-direct';
  /** Откуда список умного профиля: сборка AutoRoute или только свой список сервера. */
  smartSource: 'autoroute' | 'local';
  whitelistDomains: string[] | undefined;
  lanAccess: boolean;
  /** Подмена DNS в умном профиле: домен восстанавливается даже когда его не видно
   *  в трафике (ECH, не-HTTP протоколы). По умолчанию выключено. */
  fakeDns: boolean;
  /** Через сколько часов полный VPN сам вернётся на умный. 0 — не возвращать. */
  fullTimeoutHours: number;
  fallbackTypes: FallbackType[] | null; // null = все доступные
}
export function getEndpointConfig(rawHost: string): EndpointConfig {
  const host = domainKey(rawHost);
  const r = db.prepare(
    'SELECT xray_whitelist, profiles, full_default, smart_direction, smart_source, whitelist_domains, lan_access, fake_dns, full_timeout_hours, fallback_types FROM server_keys WHERE domain = ?',
  ).get(host) as any;
  const g = getSettings();
  // Профили: явное значение сервера, иначе выводим из старого флага (false → только полный).
  const legacyFullOnly = r?.xray_whitelist == null ? g.xrayWhitelist === false : r.xray_whitelist === 0;
  // 'smart' из ранней версии схемы читаем как 'both': полный профиль выдаётся всем.
  // 'smart' раньше означал «оба профиля» (ранняя схема). Теперь это отдельный вариант
  // «только умный», поэтому старое значение читаем как 'both' лишь при отсутствии нового
  // столбца — а он есть, и значит 'smart' пишем осознанно.
  const profiles: EndpointConfig['profiles'] =
    r?.profiles === 'full' ? 'full' : r?.profiles === 'smart' ? 'smart' : r?.profiles === 'both' ? 'both' : legacyFullOnly ? 'full' : 'both';
  const jsonArr = (s: unknown): string[] | undefined => {
    if (typeof s !== 'string') return undefined;
    try {
      const a = JSON.parse(s);
      return Array.isArray(a) ? a : undefined;
    } catch {
      return undefined;
    }
  };
  return {
    xrayWhitelist: profiles !== 'full',
    profiles,
    smartDirection: r?.smart_direction === 'match-direct' ? 'match-direct' : 'match-vpn',
    smartSource: r?.smart_source === 'local' ? 'local' : 'autoroute',
    // Битый JSON → наследуем ГЛОБАЛЬНЫЙ список (а не молча RU-дефолт билдера). #14
    whitelistDomains: r?.whitelist_domains != null ? (jsonArr(r.whitelist_domains) ?? g.whitelistDomains) : g.whitelistDomains,
    lanAccess: r?.lan_access == null ? g.lanAccess === true : r.lan_access === 1,
    fakeDns: r?.fake_dns === 1,
    fullTimeoutHours: Math.max(0, Number(r?.full_timeout_hours ?? 0) || 0),
    fallbackTypes: (jsonArr(r?.fallback_types) as FallbackType[] | undefined) ?? null,
  };
}
export function setEndpointConfig(
  rawHost: string,
  patch: Partial<{
    xrayWhitelist: boolean | null;
    profiles: 'both' | 'full' | 'smart' | null;
    smartDirection: 'match-vpn' | 'match-direct' | null;
    smartSource: 'autoroute' | 'local' | null;
    whitelistDomains: string[] | null;
    lanAccess: boolean | null;
    fakeDns: boolean | null;
    fullTimeoutHours: number | null;
    fallbackTypes: FallbackType[] | null;
  }>,
): void {
  const host = domainKey(rawHost);
  db.prepare('INSERT INTO server_keys(domain, updated_at) VALUES(?, ?) ON CONFLICT(domain) DO NOTHING').run(host, nowIso());
  const set: string[] = [];
  const vals: Record<string, unknown> = { host };
  // Старый флаг и новые профили — одна настройка: держим их согласованными в обе стороны,
  // чтобы код, который ещё читает xray_whitelist, не разошёлся с профилями.
  if ('xrayWhitelist' in patch && !('profiles' in patch)) {
    set.push('xray_whitelist = @xw', 'profiles = @pf');
    vals.xw = patch.xrayWhitelist == null ? null : patch.xrayWhitelist ? 1 : 0;
    vals.pf = patch.xrayWhitelist == null ? null : patch.xrayWhitelist ? 'both' : 'full';
  }
  if ('profiles' in patch) {
    set.push('profiles = @pf', 'xray_whitelist = @xw');
    vals.pf = patch.profiles ?? null;
    vals.xw = patch.profiles == null ? null : patch.profiles === 'full' ? 0 : 1;
  }
  if ('smartDirection' in patch) { set.push('smart_direction = @sd'); vals.sd = patch.smartDirection ?? null; }
  if ('smartSource' in patch) { set.push('smart_source = @ss'); vals.ss = patch.smartSource ?? null; }
  if ('lanAccess' in patch) { set.push('lan_access = @la'); vals.la = patch.lanAccess == null ? null : patch.lanAccess ? 1 : 0; }
  if ('fakeDns' in patch) { set.push('fake_dns = @fd'); vals.fd = patch.fakeDns == null ? null : patch.fakeDns ? 1 : 0; }
  if ('fullTimeoutHours' in patch) { set.push('full_timeout_hours = @fth'); vals.fth = patch.fullTimeoutHours == null ? null : Math.max(0, patch.fullTimeoutHours); }
  if ('whitelistDomains' in patch) { set.push('whitelist_domains = @wd'); vals.wd = patch.whitelistDomains == null ? null : JSON.stringify(patch.whitelistDomains); }
  if ('fallbackTypes' in patch) { set.push('fallback_types = @ft'); vals.ft = patch.fallbackTypes == null ? null : JSON.stringify(patch.fallbackTypes); }
  if (set.length) db.prepare(`UPDATE server_keys SET ${set.join(', ')}, updated_at = @now WHERE domain = @host`).run({ ...vals, now: nowIso() });
}
function withEndpoint(s: Server): Server {
  s.ports = getEndpointPorts(s.host);
  s.legacyPorts = getLegacyPorts(s.host);
  const sniRow = db.prepare('SELECT xray_sni FROM server_keys WHERE domain = ?').get(domainKey(s.host)) as { xray_sni?: string | null } | undefined;
  s.realityMask = { sni: sniRow?.xray_sni ?? null, legacy: getLegacyMasks(s.host) };
  // «Свои исключения» считаем по ЯВНО заданному списку сервера: getEndpointConfig
  // подставляет глобальный, когда своего нет, и по нему счётчик был бы враньём.
  const own = db.prepare('SELECT whitelist_domains FROM server_keys WHERE domain = ?').get(domainKey(s.host)) as
    | { whitelist_domains?: string | null }
    | undefined;
  let ownExceptions = 0;
  if (own?.whitelist_domains) {
    try {
      const a = JSON.parse(own.whitelist_domains);
      if (Array.isArray(a)) ownExceptions = a.length;
    } catch {
      ownExceptions = 0;
    }
  }
  const cfg = getEndpointConfig(s.host);
  s.routing = {
    mode: cfg.profiles === 'full' ? 'full' : 'smart',
    profiles: cfg.profiles,
    direction: cfg.smartDirection,
    source: cfg.smartSource,
    lanAccess: cfg.lanAccess,
    fallbackTypes: cfg.fallbackTypes,
    ownExceptions,
    fullTimeoutHours: cfg.fullTimeoutHours,
  };
  return s;
}


/** Патч публичного endpoint'а в уже выданной vless-ссылке: host:port подменяются на
 *  ТЕКУЩИЕ (uuid/ключи/метка сохраняются). Так смена порта/домена доезжает до
 *  подписки без перевыпуска устройства. */
export function patchXrayLinkEndpoint(link: string, host: string, port: number): string {
  return link.replace(/@[^:@/?#]+:\d+\?/, `@${host}:${port}?`);
}
/** То же для AmneziaWG .conf: строка Endpoint. */
export function patchAwgConfEndpoint(conf: string, host: string, port: number): string {
  return conf.replace(/^Endpoint\s*=.*$/m, `Endpoint = ${host}:${port}`);
}

/** Отвязать физический сервер, СОХРАНИВ endpoint: домен, порты, ключи (server_keys)
 *  и все выданные конфиги остаются; SSH-доступ очищается, sync пропускает. */
export function detachServer(id: string): void {
  db.prepare("UPDATE servers SET detached = 1, agent = 'never', endpoint_ok = 0, ssh_pass_enc = NULL, ssh_key_enc = NULL WHERE id = ?").run(id);
}
export function reattachServer(id: string, ssh: { host?: string; port?: number; user?: string; passEnc?: string | null }): void {
  db.prepare('UPDATE servers SET detached = 0, ssh_host = COALESCE(?, ssh_host), ssh_port = COALESCE(?, ssh_port), ssh_user = COALESCE(?, ssh_user), ssh_pass_enc = COALESCE(?, ssh_pass_enc) WHERE id = ?')
    .run(ssh.host ?? null, ssh.port ?? null, ssh.user ?? null, ssh.passEnc ?? null, id);
}
export function insertServer(s: {
  name: string; country: string | null; host: string; protocols: string[]; agent?: string; endpointOk?: boolean;
  sshHost?: string; sshPort?: number; sshUser?: string; sshPassEnc?: string | null; enrollSecretEnc?: string | null;
}): Server {
  const id = newId('s');
  db.prepare(
    `INSERT INTO servers(id,name,country,host,agent,endpoint_ok,service_health,protocols,is_default,auto_issue,
      last_sync_at,recommended,ssh_host,ssh_port,ssh_user,ssh_pass_enc,enroll_secret_enc,created_at)
     VALUES(@id,@name,@country,@host,@agent,@endpoint_ok,'unknown',@protocols,0,1,@now,0,@ssh_host,@ssh_port,@ssh_user,@sshpass,@enroll,@now)`,
  ).run({
    id, name: s.name, country: s.country, host: s.host, agent: s.agent ?? 'never',
    endpoint_ok: s.endpointOk ? 1 : 0, protocols: JSON.stringify(s.protocols), now: nowIso(),
    ssh_host: s.sshHost ?? null, ssh_port: s.sshPort ?? null, ssh_user: s.sshUser ?? null,
    sshpass: s.sshPassEnc ?? null, enroll: s.enrollSecretEnc ?? null,
  });
  return getServer(id)!;
}

/** SSH-доступ к серверу (расшифрованный) — для выпуска конфигов из панели. */
export function getServerSsh(id: string): { host: string; port: number; user: string; passwordEnc: string | null; keyEnc: string | null } | null {
  const r = db.prepare('SELECT host, ssh_host, ssh_port, ssh_user, ssh_pass_enc, ssh_key_enc FROM servers WHERE id = ?').get(id) as any;
  if (!r) return null;
  return { host: r.ssh_host || r.host, port: r.ssh_port || 22, user: r.ssh_user || 'root', passwordEnc: r.ssh_pass_enc ?? null, keyEnc: r.ssh_key_enc ?? null };
}
export function setServerSshKey(id: string, keyEnc: string | null): void {
  db.prepare('UPDATE servers SET ssh_key_enc = ? WHERE id = ?').run(keyEnc, id);
}
export function disableServerSshPassword(id: string): void {
  db.prepare('UPDATE servers SET ssh_pass_enc = NULL WHERE id = ?').run(id);
}
export function deleteServer(id: string): void {
  // Удаление сервера удаляет привязанные к нему устройства (подписки). Трафик удаляемых
  // устройств «списываем» в retired_traffic_gb пользователей — иначе расход (сумма по
  // устройствам) уменьшился бы и вернул часть квоты (обход лимита удалением сервера).
  const rows = db.prepare('SELECT user_id, traffic_gb FROM devices WHERE server_id = ? AND user_id IS NOT NULL AND traffic_gb > 0').all(id) as Array<{ user_id: string; traffic_gb: number }>;
  const affected = new Set<string>();
  const tx = db.transaction(() => {
    for (const r of rows) {
      db.prepare('UPDATE users SET retired_traffic_gb = retired_traffic_gb + ? WHERE id = ?').run(r.traffic_gb, r.user_id);
      affected.add(r.user_id);
    }
    db.prepare(
      `INSERT OR REPLACE INTO deleted_devices(id, user_id, name, protocol, server_id, deleted_at)
       SELECT id, user_id, name, protocol, server_id, ? FROM devices WHERE server_id = ?`,
    ).run(nowIso(), id);
    db.prepare('DELETE FROM devices WHERE server_id = ?').run(id);
    // Вычищаем id удалённого сервера из allowed_servers ВСЕХ пользователей: иначе он
    // остаётся «фантомом» — в форме выдачи показывается сырым id (3 сервера при 2 реальных),
    // а Telegram-бот берёт allowed_servers[0] и может упереться в несуществующий сервер.
    const us = db.prepare("SELECT id, allowed_servers FROM users WHERE allowed_servers LIKE ?").all('%' + id + '%') as Array<{ id: string; allowed_servers: string | null }>;
    for (const u of us) {
      let arr: string[];
      try { arr = JSON.parse(u.allowed_servers || '[]'); } catch { arr = []; }
      const next = arr.filter((x) => x !== id);
      if (next.length !== arr.length) db.prepare('UPDATE users SET allowed_servers = ? WHERE id = ?').run(JSON.stringify(next), u.id);
    }
    db.prepare('DELETE FROM servers WHERE id = ?').run(id);
  });
  tx();
  for (const uid of affected) recomputeUserUsage(uid);
}
export function updateServerFields(id: string, fields: Record<string, unknown>): Server | null {
  const cols = Object.keys(fields);
  if (cols.length) {
    const set = cols.map((c) => `${c} = @${c}`).join(', ');
    db.prepare(`UPDATE servers SET ${set} WHERE id = @id`).run({ ...fields, id });
  }
  return getServer(id);
}

// ── agent enrollment / heartbeat ──
export function setServerEnrollSecret(id: string, enc: string): void {
  db.prepare('UPDATE servers SET enroll_secret_enc = ? WHERE id = ?').run(enc, id);
}
/** Найти сервер по одноразовому enrollment-токену и закрепить за ним агента. */
export function enrollAgent(
  matches: (enc: string) => boolean,
  publicKeyPem: string,
  version: string,
): { serverId: string } | null {
  const rows = db
    .prepare("SELECT id, enroll_secret_enc FROM servers WHERE enroll_secret_enc IS NOT NULL AND agent_public_key IS NULL")
    .all() as Array<{ id: string; enroll_secret_enc: string }>;
  for (const r of rows) {
    if (matches(r.enroll_secret_enc)) {
      db.prepare(
        "UPDATE servers SET agent_public_key = ?, agent = 'online', agent_version = ?, last_sync_at = ?, enroll_secret_enc = NULL WHERE id = ?",
      ).run(publicKeyPem, version, nowIso(), r.id);
      return { serverId: r.id };
    }
  }
  return null;
}
export function getServerAgentKey(serverId: string): string | null {
  const r = db.prepare('SELECT agent_public_key FROM servers WHERE id = ?').get(serverId) as any;
  return r?.agent_public_key ?? null;
}
export function agentHeartbeat(serverId: string, healthy: boolean, version: string): void {
  db.prepare("UPDATE servers SET agent = 'online', last_sync_at = ?, agent_version = ?, service_health = ? WHERE id = ?").run(
    nowIso(),
    version,
    healthy ? 'healthy' : 'degraded',
    serverId,
  );
}
/** Обновить трафик/handshake устройства по uuid или public_key. */
export function applyTrafficSample(serverId: string, key: string, received: number | null, sent: number | null, lastAt: string | null): void {
  const total = (received ?? 0) + (sent ?? 0);
  db.prepare(
    `UPDATE devices SET received_bytes = COALESCE(?, received_bytes), sent_bytes = COALESCE(?, sent_bytes),
       traffic_gb = ?, last_seen_at = COALESCE(?, last_seen_at)
     WHERE server_id = ? AND (uuid = ? OR public_key = ?)`,
  ).run(received, sent, total / 1e9, lastAt, serverId, key, key);
}

// ── apps ──
export function listApps(): AppClient[] {
  return (db.prepare('SELECT id, data FROM app_clients ORDER BY sort ASC').all() as any[]).map(rowToApp);
}
export function replaceApps(apps: AppClient[]): AppClient[] {
  const tx = db.transaction(() => {
    db.prepare('DELETE FROM app_clients').run();
    const stmt = db.prepare('INSERT INTO app_clients(id, sort, data) VALUES(?,?,?)');
    apps.forEach((a, i) => stmt.run(a.id, i, JSON.stringify(a)));
  });
  tx();
  return listApps();
}
export function getApp(id: string): AppClient | null {
  const r = db.prepare('SELECT id, data FROM app_clients WHERE id = ?').get(id) as any;
  return r ? rowToApp(r) : null;
}
/** Привязать/снять файл на диске к платформе приложения (после стрим-загрузки). */
export function setAppDownload(appId: string, platform: string, name: string | null, size: number | null): AppClient | null {
  const app = getApp(appId);
  if (!app) return null;
  const entry = app.platforms.find((p) => p.platform === platform);
  if (!entry) return null;
  entry.downloadName = name;
  entry.downloadSize = size;
  db.prepare('UPDATE app_clients SET data = ? WHERE id = ?').run(JSON.stringify(app), appId);
  return app;
}
/** Все привязки файлов (appId+platform+имя) — для нахождения/чистки файлов на диске. */
export function allDownloadRefs(): Array<{ appId: string; platform: string; name: string }> {
  const out: Array<{ appId: string; platform: string; name: string }> = [];
  for (const a of listApps())
    for (const p of a.platforms) if (p.downloadName) out.push({ appId: a.id, platform: p.platform, name: p.downloadName });
  return out;
}

// ── умная маршрутизация (routing files) ──
const ROUTING_ORDER: RoutingFileMeta['name'][] = ['upstream', 'apps'];

function parseSourceStats(s: unknown): RoutingSourceStats | null {
  if (typeof s !== 'string' || !s) return null;
  try {
    return JSON.parse(s) as RoutingSourceStats;
  } catch {
    return null;
  }
}
function rowToRoutingMeta(r: any): RoutingFileMeta {
  const sourceUrl = r.source_url ?? '';
  return {
    name: r.name,
    version: r.version ?? 1,
    updatedAt: r.updated_at,
    size: Buffer.byteLength(String(r.content ?? ''), 'utf8'),
    valid: true,
    rootType: r.root_type ?? null,
    entryCount: r.entry_count ?? null,
    mode: r.mode === 'mirror' ? 'mirror' : 'local',
    sourceUrl,
    sourceFormat: detectSourceFormat(sourceUrl),
    autoSync: r.auto_sync === 1,
    intervalHours: 1,
    lastCheckAt: r.last_check_at ?? null,
    lastOkAt: r.last_ok_at ?? null,
    status: r.status ?? 'idle',
    statusReason: r.status_reason ?? '',
    lastAdded: r.last_added ?? null,
    lastRemoved: r.last_removed ?? null,
    sourceStats: parseSourceStats(r.source_stats),
  };
}

export function listRoutingFiles(): RoutingFileMeta[] {
  return (db.prepare('SELECT * FROM routing_files').all() as any[])
    .map(rowToRoutingMeta)
    .sort((a, b) => ROUTING_ORDER.indexOf(a.name) - ROUTING_ORDER.indexOf(b.name));
}
/** Сырая строка (со служебными полями etag/last_modified) — для сервиса зеркала. */
export function getRoutingRow(name: string): any | null {
  return db.prepare('SELECT * FROM routing_files WHERE name = ?').get(name) ?? null;
}
export function getRoutingFull(name: string): RoutingFileFull | null {
  const r = getRoutingRow(name);
  if (!r) return null;
  return { ...rowToRoutingMeta(r), content: String(r.content ?? '') };
}
/** Только содержимое (для публичной отдачи /routing/<name>.json). null → нет файла. */
export function getRoutingContent(name: string): string | null {
  const r = db.prepare('SELECT content FROM routing_files WHERE name = ?').get(name) as { content: string } | undefined;
  return r ? String(r.content ?? '') : null;
}

/** Ручное сохранение из редактора. Версия растёт только при реальном изменении
 *  СТРОКИ (уважаем форматирование администратора). Возвращает {meta, changed}. */
export function saveRoutingContent(name: string, content: string): { meta: RoutingFileMeta; changed: boolean } {
  const cur = getRoutingRow(name);
  if (!cur) throw new Error('Неизвестный файл маршрутизации.');
  if (String(cur.content ?? '') === content) return { meta: rowToRoutingMeta(cur), changed: false };
  const shape = analyzeShape(content);
  db.prepare(
    'UPDATE routing_files SET content = ?, version = version + 1, updated_at = ?, root_type = ?, entry_count = ? WHERE name = ?',
  ).run(content, nowIso(), shape.rootType, shape.count, name);
  return { meta: getRoutingFull(name)!, changed: true };
}

/** Применить обновление из внешнего источника (авто-режим). Всегда пишет новую
 *  версию + отмечает успешную синхронизацию. Вызывается, когда сервис уже решил,
 *  что версию МОЖНО принять (валидна, структура совпала, не подозрительна). */
export function applyRoutingMirror(
  name: string,
  content: string,
  opts: {
    etag: string | null;
    lastModified: string | null;
    added: number | null;
    removed: number | null;
    rootType: string;
    count: number | null;
    stats?: RoutingSourceStats | null;
  },
): RoutingFileMeta {
  const now = nowIso();
  db.prepare(
    `UPDATE routing_files SET content = ?, version = version + 1, updated_at = ?, root_type = ?, entry_count = ?,
       etag = ?, last_modified = ?, last_check_at = ?, last_ok_at = ?, status = 'ok', status_reason = ?,
       last_added = ?, last_removed = ?, source_stats = ? WHERE name = ?`,
  ).run(
    content, now, opts.rootType, opts.count, opts.etag, opts.lastModified, now, now,
    'Обновлено из источника.', opts.added, opts.removed, opts.stats ? JSON.stringify(opts.stats) : null, name,
  );
  return getRoutingFull(name)!;
}

/** Обновить только состояние проверки (без изменения content/version): 304,
 *  «без изменений», ошибка, отклонение. etag/lastModified пишем лишь когда передали. */
export function updateRoutingSyncState(
  name: string,
  s: { lastCheckAt: string; status: RoutingFileMeta['status']; statusReason: string; etag?: string | null; lastModified?: string | null },
): RoutingFileMeta {
  const cur = getRoutingRow(name);
  if (!cur) throw new Error('Неизвестный файл маршрутизации.');
  const etag = s.etag !== undefined ? s.etag : cur.etag;
  const lastModified = s.lastModified !== undefined ? s.lastModified : cur.last_modified;
  const lastOk = s.status === 'nochange' ? s.lastCheckAt : cur.last_ok_at;
  db.prepare(
    'UPDATE routing_files SET last_check_at = ?, status = ?, status_reason = ?, etag = ?, last_modified = ?, last_ok_at = ? WHERE name = ?',
  ).run(s.lastCheckAt, s.status, s.statusReason, etag, lastModified, lastOk, name);
  return getRoutingFull(name)!;
}

/** Сохранить настройки источника (режим/URL/автосинк). */
export function saveRoutingSource(
  name: string,
  patch: { mode?: 'local' | 'mirror'; sourceUrl?: string; autoSync?: boolean },
): RoutingFileMeta {
  const cur = getRoutingRow(name);
  if (!cur) throw new Error('Неизвестный файл маршрутизации.');
  const mode = patch.mode ?? cur.mode;
  const sourceUrl = patch.sourceUrl ?? cur.source_url;
  const autoSync = patch.autoSync ?? cur.auto_sync === 1;
  // Сменился URL → сбрасываем conditional-GET состояние и стат-у: они относились к
  // прежнему источнику (иначе можно словить ложный 304 или показать чужую статистику).
  const urlChanged = patch.sourceUrl !== undefined && sourceUrl !== cur.source_url;
  if (urlChanged) {
    db.prepare(
      "UPDATE routing_files SET mode = ?, source_url = ?, auto_sync = ?, etag = NULL, last_modified = NULL, source_stats = NULL, status = 'idle', status_reason = '' WHERE name = ?",
    ).run(mode === 'mirror' ? 'mirror' : 'local', sourceUrl, autoSync ? 1 : 0, name);
  } else {
    db.prepare('UPDATE routing_files SET mode = ?, source_url = ?, auto_sync = ? WHERE name = ?').run(
      mode === 'mirror' ? 'mirror' : 'local',
      sourceUrl,
      autoSync ? 1 : 0,
      name,
    );
  }
  return getRoutingFull(name)!;
}

/** Файлы, которые надо авто-проверять по расписанию (зеркало + автосинк + URL). */
export function listRoutingSyncTargets(): Array<{ name: RoutingFileMeta['name'] }> {
  // Файлы, которыми управляет AutoRoute, из старого одноисточникового зеркала
  // исключаются: иначе часовой синк затирал бы результат сборки содержимым
  // одного случайного URL.
  return db
    .prepare(
      `SELECT name FROM routing_files
        WHERE mode = 'mirror' AND auto_sync = 1 AND source_url != ''
          AND name NOT IN (SELECT DISTINCT dataset FROM routing_sources)`,
    )
    .all() as Array<{ name: RoutingFileMeta['name'] }>;
}

// ── AutoRoute: источники и сборки ────────────────────────────────────────────

function rowToAutoRouteSource(r: any): AutoRouteSource {
  return {
    id: r.id,
    dataset: r.dataset,
    title: r.title || r.url,
    url: r.url,
    format: r.format ?? 'auto',
    resolvedFormat: r.resolved_format ?? null,
    action: r.action ?? 'vpn',
    enabled: r.enabled === 1,
    priority: r.priority ?? 0,
    lastCheckAt: r.last_check_at ?? null,
    lastOkAt: r.last_ok_at ?? null,
    status: r.status ?? 'idle',
    statusReason: r.status_reason ?? '',
    ruleCount: r.cached_count ?? null,
    stats: parseSourceStats(r.stats),
  };
}

export function listAutoRouteSources(dataset = 'upstream'): AutoRouteSource[] {
  return (db.prepare('SELECT * FROM routing_sources WHERE dataset = ? ORDER BY priority, rowid').all(dataset) as any[]).map(
    rowToAutoRouteSource,
  );
}
/** Датасеты, которыми управляет AutoRoute (у которых есть хотя бы один источник).
 *  По ним ходит часовое автообновление. */
export function listAutoRouteDatasets(): string[] {
  return (db.prepare('SELECT DISTINCT dataset FROM routing_sources ORDER BY dataset').all() as Array<{ dataset: string }>).map(
    (r) => r.dataset,
  );
}
export function getAutoRouteSourceRow(id: string): any | null {
  return db.prepare('SELECT * FROM routing_sources WHERE id = ?').get(id) ?? null;
}
export function getAutoRouteSource(id: string): AutoRouteSource | null {
  const r = getAutoRouteSourceRow(id);
  return r ? rowToAutoRouteSource(r) : null;
}

export function addAutoRouteSource(input: AutoRouteSourceInput, dataset = 'upstream'): AutoRouteSource {
  const id = `rs_${crypto.randomBytes(6).toString('base64url')}`;
  const next =
    ((db.prepare('SELECT MAX(priority) AS m FROM routing_sources WHERE dataset = ?').get(dataset) as { m: number | null }).m ?? -1) + 1;
  db.prepare(
    `INSERT INTO routing_sources(id, dataset, title, url, format, action, enabled, priority, created_at)
     VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    id,
    dataset,
    (input.title ?? '').trim(),
    input.url.trim(),
    input.format ?? 'auto',
    input.action ?? 'vpn',
    input.enabled === false ? 0 : 1,
    next,
    nowIso(),
  );
  return getAutoRouteSource(id)!;
}

export function updateAutoRouteSource(id: string, patch: AutoRouteSourcePatch): AutoRouteSource | null {
  const cur = getAutoRouteSourceRow(id);
  if (!cur) return null;
  const sets: string[] = [];
  const vals: unknown[] = [];
  const put = (col: string, v: unknown) => {
    sets.push(`${col} = ?`);
    vals.push(v);
  };
  if (patch.title !== undefined) put('title', patch.title.trim());
  if (patch.action !== undefined) put('action', patch.action);
  if (patch.enabled !== undefined) put('enabled', patch.enabled ? 1 : 0);
  if (patch.priority !== undefined) put('priority', patch.priority);
  if (patch.format !== undefined) put('format', patch.format);
  // Смена URL или формата обесценивает кеш и валидаторы условного GET: иначе
  // получим 304 на новый адрес и продолжим отдавать правила от старого источника.
  const urlChanged = patch.url !== undefined && patch.url.trim() !== String(cur.url ?? '');
  const formatChanged = patch.format !== undefined && patch.format !== cur.format;
  if (patch.url !== undefined) put('url', patch.url.trim());
  if (urlChanged || formatChanged) {
    put('etag', null);
    put('last_modified', null);
    put('cached', null);
    put('cached_count', null);
    put('resolved_format', null);
    put('stats', null);
    put('status', 'idle');
    put('status_reason', '');
    put('last_ok_at', null);
  }
  if (!sets.length) return rowToAutoRouteSource(cur);
  vals.push(id);
  db.prepare(`UPDATE routing_sources SET ${sets.join(', ')} WHERE id = ?`).run(...vals);
  return getAutoRouteSource(id);
}

export function deleteAutoRouteSource(id: string): boolean {
  const r = db.prepare('DELETE FROM routing_sources WHERE id = ?').run(id);
  return r.changes > 0;
}

/** Переставить источники: порядок ids задаёт приоритет (0 — самый приоритетный).
 *  Не перечисленные остаются позади в прежнем относительном порядке. */
export function reorderAutoRouteSources(ids: string[], dataset = 'upstream'): AutoRouteSource[] {
  const all = listAutoRouteSources(dataset);
  const known = new Set(all.map((s) => s.id));
  const ordered = ids.filter((i) => known.has(i));
  const rest = all.filter((s) => !ordered.includes(s.id)).map((s) => s.id);
  const final = [...ordered, ...rest];
  const stmt = db.prepare('UPDATE routing_sources SET priority = ? WHERE id = ?');
  db.transaction(() => final.forEach((id, i) => stmt.run(i, id)))();
  return listAutoRouteSources(dataset);
}

/** Состояние после проверки источника. `cached` пишем ТОЛЬКО при успехе —
 *  иначе теряется last-known-good и сборка обеднеет из-за временной недоступности. */
export function setAutoRouteSourceState(
  id: string,
  s: {
    lastCheckAt?: string;
    lastOkAt?: string;
    status?: string;
    statusReason?: string;
    etag?: string | null;
    lastModified?: string | null;
    resolvedFormat?: string;
    stats?: RoutingSourceStats | null;
    cached?: string;
    cachedCount?: number;
  },
): void {
  const sets: string[] = [];
  const vals: unknown[] = [];
  const put = (col: string, v: unknown) => {
    sets.push(`${col} = ?`);
    vals.push(v);
  };
  if (s.lastCheckAt !== undefined) put('last_check_at', s.lastCheckAt);
  if (s.lastOkAt !== undefined) put('last_ok_at', s.lastOkAt);
  if (s.status !== undefined) put('status', s.status);
  if (s.statusReason !== undefined) put('status_reason', s.statusReason);
  if (s.etag !== undefined) put('etag', s.etag);
  if (s.lastModified !== undefined) put('last_modified', s.lastModified);
  if (s.resolvedFormat !== undefined) put('resolved_format', s.resolvedFormat);
  if (s.stats !== undefined) put('stats', s.stats ? JSON.stringify(s.stats) : null);
  if (s.cached !== undefined) put('cached', s.cached);
  if (s.cachedCount !== undefined) put('cached_count', s.cachedCount);
  if (!sets.length) return;
  vals.push(id);
  db.prepare(`UPDATE routing_sources SET ${sets.join(', ')} WHERE id = ?`).run(...vals);
}

function rowToAutoRouteBuild(r: any): AutoRouteBuild {
  let sources: AutoRouteBuildSource[] = [];
  try {
    sources = JSON.parse(String(r.summary ?? '[]')) as AutoRouteBuildSource[];
  } catch {
    sources = [];
  }
  return {
    version: r.version,
    builtAt: r.built_at,
    sha256: r.sha256,
    domains: r.domains ?? 0,
    ips: r.ips ?? 0,
    added: r.added ?? 0,
    removed: r.removed ?? 0,
    conflicts: r.conflicts ?? 0,
    sourcesChanged: r.sources_changed ?? 0,
    sources,
    published: r.published === 1,
  };
}

export function listAutoRouteBuilds(dataset = 'upstream', limit = 20): AutoRouteBuild[] {
  return (
    db.prepare('SELECT * FROM routing_builds WHERE dataset = ? ORDER BY version DESC LIMIT ?').all(dataset, limit) as any[]
  ).map(rowToAutoRouteBuild);
}
export function getAutoRouteBuildRules(dataset: string, version: number): string | null {
  const r = db.prepare('SELECT rules FROM routing_builds WHERE dataset = ? AND version = ?').get(dataset, version) as
    | { rules: string }
    | undefined;
  return r ? String(r.rules ?? '[]') : null;
}
export function getPublishedAutoRouteVersion(dataset = 'upstream'): number | null {
  const r = db.prepare('SELECT version FROM routing_builds WHERE dataset = ? AND published = 1').get(dataset) as
    | { version: number }
    | undefined;
  return r ? r.version : null;
}

/** Записать новую сборку. Версия — следующая по счёту для датасета. */
export function insertAutoRouteBuild(
  dataset: string,
  b: {
    sha256: string;
    domains: number;
    ips: number;
    added: number;
    removed: number;
    conflicts: number;
    sourcesChanged: number;
    sources: AutoRouteBuildSource[];
    rules: string;
  },
): AutoRouteBuild {
  const max = (db.prepare('SELECT MAX(version) AS m FROM routing_builds WHERE dataset = ?').get(dataset) as { m: number | null }).m ?? 0;
  const version = max + 1;
  db.prepare(
    `INSERT INTO routing_builds(dataset, version, built_at, sha256, domains, ips, added, removed, conflicts, sources_changed, summary, rules, published)
     VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)`,
  ).run(
    dataset,
    version,
    nowIso(),
    b.sha256,
    b.domains,
    b.ips,
    b.added,
    b.removed,
    b.conflicts,
    b.sourcesChanged,
    JSON.stringify(b.sources),
    b.rules,
  );
  // История не растёт бесконечно: держим последние 30 сборок на датасет.
  db.prepare(
    `DELETE FROM routing_builds WHERE dataset = ? AND published = 0 AND version <= (
       SELECT MIN(version) FROM (SELECT version FROM routing_builds WHERE dataset = ? ORDER BY version DESC LIMIT 30)
     ) - 1`,
  ).run(dataset, dataset);
  return rowToAutoRouteBuild(db.prepare('SELECT * FROM routing_builds WHERE dataset = ? AND version = ?').get(dataset, version));
}

/** Отметить версию опубликованной (ровно одна на датасет). */
export function markAutoRouteBuildPublished(dataset: string, version: number): void {
  db.transaction(() => {
    db.prepare('UPDATE routing_builds SET published = 0 WHERE dataset = ?').run(dataset);
    db.prepare('UPDATE routing_builds SET published = 1 WHERE dataset = ? AND version = ?').run(dataset, version);
  })();
}

/** Запомнить числовой chat_id привязанного пользователя (для бот-рассылки).
 *  Пишем только при изменении, чтобы не дёргать updated_at на каждом сообщении. */
export function setTelegramChatId(userId: string, chatId: number): void {
  // Один chat_id принадлежит РОВНО одному пользователю. Раньше привязка обновляла
  // только целевую строку, не снимая chat_id с других — на один Telegram оказывались
  // навешаны две записи (напр. после удаления и пересоздания пользователя), и бот
  // «залипал» на первой попавшейся (часто удалённой) строке. Сначала снимаем chat_id
  // со всех остальных, затем ставим целевой — атомарно.
  const tx = db.transaction((uid: string, cid: number) => {
    db.prepare('UPDATE users SET telegram_chat_id = NULL WHERE telegram_chat_id = ? AND id != ?').run(cid, uid);
    db.prepare('UPDATE users SET telegram_chat_id = ? WHERE id = ?').run(cid, uid);
  });
  tx(userId, chatId);
}

/** Пользователь по НЕИЗМЕНЯЕМОМУ chat_id Telegram. Удалённые не резолвятся. */
export function getUserByTelegramChatId(chatId: number): User | null {
  const r = db
    .prepare('SELECT id FROM users WHERE telegram_chat_id = ? AND deleted_at IS NULL ORDER BY rowid LIMIT 1')
    .get(chatId) as { id: string } | undefined;
  return r ? getUser(r.id) : null;
}

/** Идентификация пользователя в боте — ТОЛЬКО по неизменяемому chat_id.
 *  @username в Telegram переиспользуемы: идентификация по handle позволяла новому
 *  владельцу чужого username захватить аккаунт (устройства, выпуск конфигов). Handle
 *  храним лишь для отображения; для привязки нужен явный токен личной ссылки/код,
 *  после чего chat_id зафиксирован. */
export function findBotUser(chatId: number, _handle?: string): User | null {
  return getUserByTelegramChatId(chatId);
}

/** Привязанные к Telegram пользователи — цели экстренной рассылки. Только активные,
 *  не удалённые, каждый chat_id один раз (иначе дубль сообщений и двойной расход лимита). */
/** Chat id конкретного пользователя — для личных уведомлений (остаток трафика,
 *  отключение по квоте). null, если он не привязал Telegram. */
export function getTelegramChatId(userId: string): number | null {
  const r = db
    .prepare('SELECT telegram_chat_id AS chatId FROM users WHERE id = ? AND deleted_at IS NULL')
    .get(userId) as { chatId: number | null } | undefined;
  return r?.chatId ?? null;
}

export function listTelegramTargets(): Array<{ id: string; name: string; chatId: number }> {
  return (
    db
      .prepare(
        `SELECT MIN(id) AS id, MIN(name) AS name, telegram_chat_id AS chatId
           FROM users
          WHERE telegram_chat_id IS NOT NULL AND deleted_at IS NULL AND is_active = 1
          GROUP BY telegram_chat_id`,
      )
      .all() as Array<{ id: string; name: string; chatId: number }>
  ).map((r) => ({ id: r.id, name: r.name, chatId: r.chatId }));
}

// ── settings / telegram ──
export function getSettings(): AppSettings {
  return getSetting<AppSettings>('settings', {} as AppSettings);
}
export function saveSettings(s: AppSettings): AppSettings {
  setSetting('settings', s);
  return s;
}
/** Имя бренда/сервиса для меток конфигов и Profile-Title подписки. Задаётся админом
 *  в настройках (brandName); если пусто — фолбэк на config.appName (env APP_NAME). */
export function brandName(): string {
  return (getSettings().brandName || '').trim() || config.appName;
}
export function getTelegram(): TelegramSettings {
  return getSetting<TelegramSettings>('telegram', {} as TelegramSettings);
}
/** Безопасная версия — без зашифрованных секретов (для bootstrap/ответов наружу). */
export function getTelegramSafe(): TelegramSettings {
  const { tokenEnc: _t, proxyPassEnc: _p, ...safe } = getTelegram() as TelegramSettings & {
    tokenEnc?: string;
    proxyPassEnc?: string;
  };
  // linkedUserIds раньше не заполнялся (всегда []), из-за чего раздел «Привязанные
  // пользователи» в панели был всегда пуст. Формируем из пользователей с привязкой.
  const linkedUserIds = (
    db.prepare('SELECT id FROM users WHERE telegram IS NOT NULL AND deleted_at IS NULL').all() as Array<{ id: string }>
  ).map((r) => r.id);
  return { ...safe, linkedUserIds };
}
/** Зашифрованный токен сохранённого бота (для проверки соединения к текущему). */
export function getTelegramTokenEnc(): string | null {
  return (getTelegram() as { tokenEnc?: string }).tokenEnc ?? null;
}
export function saveTelegramRaw(t: TelegramSettings): TelegramSettings {
  setSetting('telegram', t);
  return t;
}

// ── logs / history ──
// admin_log — журнал аудита. Без ограничения он растёт вечно (в отличие от
// job_errors, который режется до 100), а earliestDataIso() сканирует его целиком на
// каждом bootstrap. Держим последние ADMIN_LOG_CAP записей — недавнего аудита с
// запасом, а рост таблицы ограничен.
const ADMIN_LOG_CAP = 2000;
export function addLog(text: string): void {
  db.prepare('INSERT INTO admin_log(at, text) VALUES(?, ?)').run(nowIso(), text);
  db.prepare('DELETE FROM admin_log WHERE id NOT IN (SELECT id FROM admin_log ORDER BY id DESC LIMIT ?)').run(ADMIN_LOG_CAP);
}
export function listLog(limit = 30): LogEntry[] {
  return db.prepare('SELECT at, text FROM admin_log ORDER BY id DESC LIMIT ?').all(limit) as LogEntry[];
}
export function listJobErrors(limit = 20): JobError[] {
  return db.prepare('SELECT at, server, text, level FROM job_errors ORDER BY id DESC LIMIT ?').all(limit) as JobError[];
}
// Хук на новую запись журнала (регистрируется в index.ts → Telegram-уведомление).
// Через хук, а не прямой импорт telegram, чтобы не плодить цикл repo↔telegram.
let jobErrorHook: ((e: JobError) => void) | null = null;
export function setJobErrorHook(fn: ((e: JobError) => void) | null): void {
  jobErrorHook = fn;
}
/** Записать запись журнала фоновой операции (установка/синхронизация) — видна в «Логах».
 *  level: 'error' (по умолчанию) | 'warn' | 'info'. */
export function addJobError(server: string, text: string, level: 'error' | 'warn' | 'info' = 'error'): JobError {
  const at = nowIso();
  const t = text.slice(0, 300);
  db.prepare('INSERT INTO job_errors(at, server, text, level) VALUES(?,?,?,?)').run(at, server, t, level);
  // держим только последние 100
  db.prepare('DELETE FROM job_errors WHERE id NOT IN (SELECT id FROM job_errors ORDER BY id DESC LIMIT 100)').run();
  const rec: JobError = { at, server, text: t, level };
  try {
    jobErrorHook?.(rec);
  } catch {
    /* уведомление не должно ломать запись лога */
  }
  return rec;
}

/** Текст ежедневной сводки администратору: трафик, активные пользователи/устройства,
 *  статус серверов, ошибки за сутки. Возвращает null, если сводку слать не нужно
 *  (сегодня уже слали). Идемпотентно по дню через meta last_digest_day. */
export function buildDailyDigestIfDue(): string | null {
  const today = nowIso().slice(0, 10); // YYYY-MM-DD (UTC)
  const lastDay = getSetting<string>('last_digest_day', '');
  if (lastDay === today) return null;
  setSetting('last_digest_day', today);
  if (!lastDay) return null; // первый запуск — не слать «пустую» сводку, просто отметить день
  return buildDailyDigest();
}

const gb = (bytes: number): string => `${(bytes / 1e9).toFixed(bytes >= 100e9 ? 0 : 1)} ГБ`;

/** Текст сводки за прошедшие сутки (последние 24 часа почасового учёта). */
export function buildDailyDigest(nowMs = Date.now()): string {
  const num = (sql: string, ...a: unknown[]) => (db.prepare(sql).get(...a) as { n: number }).n;
  const now = new Date(nowMs).toISOString();
  const dayAgo = new Date(nowMs - 86400000).toISOString();
  const fromH = hourKey(new Date(nowMs - 86400000));
  const toH = hourKey(new Date(nowMs - 3600000)); // текущий (неполный) час не берём
  const who = getTrafficWho(fromH, toH);
  const dayBytes = who.reduce((a, w) => a + w.bytes, 0);
  const prevWho = getTrafficWho(hourKey(new Date(nowMs - 2 * 86400000)), hourKey(new Date(nowMs - 86400000 - 3600000)));
  const prevBytes = prevWho.reduce((a, w) => a + w.bytes, 0);
  const total = num('SELECT COALESCE(SUM(traffic_gb),0) AS n FROM servers');
  const activeUsers = num("SELECT COUNT(*) AS n FROM users WHERE deleted_at IS NULL AND is_active=1 AND (expires_at IS NULL OR expires_at > ?) AND (traffic_limit_gb IS NULL OR traffic_used_gb < traffic_limit_gb)", now);
  const activeDevices = num('SELECT COUNT(*) AS n FROM devices d JOIN users u ON u.id=d.user_id WHERE d.is_active=1 AND u.deleted_at IS NULL');
  const online = num("SELECT COUNT(*) AS n FROM servers WHERE agent='online'");
  const servers = num('SELECT COUNT(*) AS n FROM servers');
  const errors = num('SELECT COUNT(*) AS n FROM job_errors WHERE at >= ? AND level = ?', dayAgo, 'error');
  const lines: string[] = [`📊 ${brandName()} — сводка за сутки`, ''];
  lines.push(`Трафик за сутки: ${gb(dayBytes)}` + (prevBytes > 0 ? ` (днём раньше ${gb(prevBytes)})` : ''));
  const top = who.filter((w) => w.bytes >= 1e7).slice(0, 3);
  if (top.length) {
    lines.push('Больше всех:');
    top.forEach((w, i) => lines.push(`  ${i + 1}. ${w.userName} — ${gb(w.bytes)}`));
  }
  const an = trafficAnomaly(who);
  if (an) lines.push(`⚠️ Необычно: ${an.name} — ${gb(an.bytes)}, больше, чем ${an.others} следующих вместе (${gb(an.restBytes)}).`);
  lines.push('');
  lines.push(`• Активные пользователи: ${activeUsers}`);
  lines.push(`• Активные конфиги: ${activeDevices}`);
  lines.push(`• Серверы онлайн: ${online} из ${servers}`);
  lines.push(`• Ошибки за сутки: ${errors}${errors > 0 ? ' ⚠️' : ' ✅'}`);
  lines.push(`• Всего с начала учёта: ${total.toFixed(0)} ГБ`);
  // Нагрузка за сутки: средняя и пик по каждому серверу (просьба владельца —
  // «среднее за сутки в сводку»; мгновенные всплески без средней пугают зря).
  const load = (db.prepare('SELECT id, name FROM servers ORDER BY name').all() as Array<{ id: string; name: string }>)
    .map((s) => ({ name: s.name, l: getServerLoadSummary(s.id, 86400000) }))
    .filter((x) => x.l.samples > 1);
  if (load.length) {
    lines.push('');
    lines.push('Нагрузка за сутки (в среднем, в скобках — пик):');
    for (const { name, l } of load) {
      lines.push(`  ${name}: ЦП ${Math.round(l.cpuAvg)}% (${Math.round(l.cpuPeak)}%) · сеть ${mbitTxt(l.avgTxBps)} (${mbitTxt(l.peakTxBps)}) Мбит/с`);
    }
  }
  return lines.join('\n');
}

/** Мбит/с из байт/с, коротко: 0.4 / 3.2 / 41. */
function mbitTxt(bps: number): string {
  const v = (bps * 8) / 1e6;
  return v >= 10 ? String(Math.round(v)) : v.toFixed(1);
}

/** Порог «необычного» расхода: меньше этого за сутки не тревожим, как бы ни было неравно. */
export const ANOMALY_MIN_BYTES = 5e9;

/**
 * Необычный расход: лидер израсходовал больше, чем трое следующих вместе (и не меньше
 * `ANOMALY_MIN_BYTES`). Признак «кто-то раздаёт доступ / качает» — просьба владельца
 * от 21.12.2026. `who` — по убыванию расхода.
 */
export function trafficAnomaly(
  who: ReadonlyArray<{ userId?: string | null; userName: string; bytes: number }>,
  minBytes = ANOMALY_MIN_BYTES,
): { userId: string | null; name: string; bytes: number; restBytes: number; others: number } | null {
  const sorted = [...who].sort((a, b) => b.bytes - a.bytes);
  const lead = sorted[0];
  if (!lead || lead.bytes < minBytes) return null;
  const rest = sorted.slice(1, 4);
  const restBytes = rest.reduce((a, w) => a + w.bytes, 0);
  if (lead.bytes <= restBytes) return null;
  return { userId: lead.userId ?? null, name: lead.userName, bytes: lead.bytes, restBytes, others: rest.length };
}

/**
 * Тревога о необычном расходе за последние сутки — не чаще раза в сутки на человека.
 * Возвращает текст уведомления или null. Отметки — в БД, чтобы перезапуск не повторял.
 */
export function trafficAnomalyAlertIfDue(nowMs = Date.now()): string | null {
  const who = getTrafficWho(hourKey(new Date(nowMs - 86400000)), hourKey(new Date(nowMs)));
  const an = trafficAnomaly(who);
  if (!an) return null;
  const key = an.userId ?? an.name;
  const sent = getSetting<Record<string, string>>('traffic_anomaly_alerts', {});
  const last = sent[key];
  if (last && nowMs - Date.parse(last) < 86400000) return null;
  const fresh: Record<string, string> = {};
  for (const [k, v] of Object.entries(sent)) if (nowMs - Date.parse(v) < 7 * 86400000) fresh[k] = v;
  fresh[key] = new Date(nowMs).toISOString();
  setSetting('traffic_anomaly_alerts', fresh);
  const lead = who.find((w) => (w.userId ?? w.userName) === key);
  const dev = lead?.devices.slice(0, 2).map((d) => `${d.name || d.protocol} (${d.serverName}) — ${gb(d.bytes)}`).join('; ');
  const rest = who.filter((w) => w !== lead).slice(0, 3).map((w) => `${w.userName} ${gb(w.bytes)}`).join(', ');
  return (
    `📈 ${brandName()}: необычный расход трафика\n\n` +
    `${an.name} — ${gb(an.bytes)} за последние сутки: больше, чем ${an.others} следующих вместе` +
    (rest ? ` (${rest})` : '') + '.' +
    (dev ? `\nБольше всего: ${dev}.` : '') +
    `\n\nПодробно — в панели: «Обзор» → «История», выберите день на графике трафика.`
  );
}
// ── статистика/аптайм (для графиков истории и мониторинга здоровья) ──

/** Снимок метрик в stats_samples. Throttled (по умолчанию не чаще раза в 9 мин),
 *  вызывается из sync-цикла. Старое (>120 дней) чистится. */
export function recordStatsSample(minGapMin = 9): void {
  const last = db.prepare('SELECT at FROM stats_samples ORDER BY id DESC LIMIT 1').get() as { at: string } | undefined;
  if (last && Date.now() - new Date(last.at).getTime() < minGapMin * 60000) return;
  const now = nowIso();
  const num = (sql: string, ...a: unknown[]) => (db.prepare(sql).get(...a) as { n: number }).n;
  const traffic = num('SELECT COALESCE(SUM(traffic_gb),0) AS n FROM servers');
  const activeUsers = num(
    "SELECT COUNT(*) AS n FROM users WHERE deleted_at IS NULL AND is_active=1 AND (expires_at IS NULL OR expires_at > ?) AND (traffic_limit_gb IS NULL OR traffic_used_gb < traffic_limit_gb)",
    now,
  );
  const activeDevices = num('SELECT COUNT(*) AS n FROM devices d JOIN users u ON u.id=d.user_id WHERE d.is_active=1 AND u.deleted_at IS NULL');
  // Реально используемые: конфиги, бывшие на связи за последние сутки (handshake/трафик).
  const usedSince = new Date(Date.now() - 86400000).toISOString();
  const usedDevices = num('SELECT COUNT(*) AS n FROM devices d JOIN users u ON u.id=d.user_id WHERE d.is_active=1 AND u.deleted_at IS NULL AND d.last_seen_at IS NOT NULL AND d.last_seen_at >= ?', usedSince);
  const online = num("SELECT COUNT(*) AS n FROM servers WHERE agent='online'");
  const total = num('SELECT COUNT(*) AS n FROM servers');
  db.prepare('INSERT INTO stats_samples(at,traffic_gb,active_users,active_devices,used_devices,online_servers,total_servers) VALUES(?,?,?,?,?,?,?)').run(now, traffic, activeUsers, activeDevices, usedDevices, online, total);
  db.prepare('DELETE FROM stats_samples WHERE at < ?').run(new Date(Date.now() - 120 * 86400000).toISOString());
}

export interface StatsSample { at: string; trafficGb: number; activeUsers: number; activeDevices: number; usedDevices: number; onlineServers: number; totalServers: number }
export function getStatsSeries(sinceMs: number): StatsSample[] {
  const since = new Date(Date.now() - sinceMs).toISOString();
  return db
    .prepare('SELECT at, traffic_gb AS trafficGb, active_users AS activeUsers, active_devices AS activeDevices, used_devices AS usedDevices, online_servers AS onlineServers, total_servers AS totalServers FROM stats_samples WHERE at >= ? ORDER BY at ASC')
    .all(since) as StatsSample[];
}

// ── почасовой расход по устройствам («кто израсходовал столько трафика») ──
// stats_samples хранит только общий итог, поэтому аномальный час/день по нему не
// разложить. Здесь копим ту же дельту, что и накопительные счётчики устройства.
// Ключ — час в UTC («2026-09-05T14»): день = сумма часов, поэтому один и тот же
// запрос отвечает и «кто сидел в этот час», и «кто съел месяц».

/** Сколько суток держим подробности: месяц — дальше они не нужны, только место. */
const TRAFFIC_KEEP_DAYS = 30;

/** Ключ часа YYYY-MM-DDTHH (UTC). Такие строки сравниваются как даты. */
export function hourKey(d = new Date()): string {
  return d.toISOString().slice(0, 13);
}

/** Прибавить расход устройства к текущему часу (вызывается из sync). */
export function addTrafficSample(deviceId: string, bytes: number): void {
  if (!deviceId || !Number.isFinite(bytes) || bytes <= 0) return;
  db.prepare(
    'INSERT INTO traffic_hourly(hour, device_id, bytes) VALUES(?,?,?) ON CONFLICT(hour, device_id) DO UPDATE SET bytes = bytes + excluded.bytes',
  ).run(hourKey(), deviceId, Math.round(bytes));
  // Тот же расход — в помесячный учёт человека (почасовой живёт 30 дней, месяцы — всегда).
  db.prepare(
    `INSERT INTO traffic_monthly(month, user_id, bytes)
       SELECT ?, user_id, ? FROM devices WHERE id = ? AND user_id IS NOT NULL
     ON CONFLICT(month, user_id) DO UPDATE SET bytes = bytes + excluded.bytes`,
  ).run(monthKey(), Math.round(bytes), deviceId);
}

/** Чистка подробностей старше месяца. */
export function pruneTraffic(keepDays = TRAFFIC_KEEP_DAYS): void {
  db.prepare('DELETE FROM traffic_hourly WHERE hour < ?').run(hourKey(new Date(Date.now() - keepDays * 86400000)));
  // Приложения, не забиравшие подписку 90 дней, из учёта убираем.
  db.prepare('DELETE FROM sub_clients WHERE last_seen < ?').run(new Date(Date.now() - 90 * 86400000).toISOString());
  // Подробностей по удалённому конфигу больше нет — паспорт не нужен.
  db.prepare('DELETE FROM deleted_devices WHERE deleted_at < ?').run(new Date(Date.now() - (keepDays + 2) * 86400000).toISOString());
}

/** Конфиги для истории расхода: действующие и удалённые. */
const SQL_HISTORY_DEVICES = `(SELECT id, user_id, name, protocol, server_id FROM devices
          UNION ALL
          SELECT x.id, x.user_id, x.name || ' (удалён)', x.protocol, x.server_id FROM deleted_devices x
           WHERE NOT EXISTS (SELECT 1 FROM devices y WHERE y.id = x.id))`;

export type TrafficBy = 'hour' | 'day';
export interface TrafficPoint { key: string; bytes: number }
export interface TrafficWhoDevice { deviceId: string; name: string; protocol: string; serverName: string; bytes: number }
export interface TrafficWho { userId: string | null; userName: string; bytes: number; devices: TrafficWhoDevice[] }

/** Ряд расхода по часам или по дням за диапазон часов (включительно); можно по серверу. */
export function getTrafficSeries(fromHour: string, toHour: string, serverId: string | null | undefined, by: TrafficBy): TrafficPoint[] {
  const args: unknown[] = [fromHour, toHour];
  let where = 't.hour >= ? AND t.hour <= ?';
  if (serverId) { where += ' AND d.server_id = ?'; args.push(serverId); }
  const key = by === 'day' ? 'substr(t.hour, 1, 10)' : 't.hour';
  return db
    .prepare(
      `SELECT ${key} AS key, COALESCE(SUM(t.bytes),0) AS bytes
         FROM traffic_hourly t JOIN ${SQL_HISTORY_DEVICES} d ON d.id = t.device_id
        WHERE ${where} GROUP BY ${key} ORDER BY key ASC`,
    )
    .all(...args) as TrafficPoint[];
}

/** Кто сколько израсходовал за диапазон часов, с раскрытием до устройств. */
export function getTrafficWho(fromHour: string, toHour: string, serverId?: string | null): TrafficWho[] {
  const args: unknown[] = [fromHour, toHour];
  let where = 't.hour >= ? AND t.hour <= ?';
  if (serverId) { where += ' AND d.server_id = ?'; args.push(serverId); }
  const rows = db
    .prepare(
      `SELECT d.user_id AS userId, COALESCE(u.name,'(удалён)') AS userName, d.id AS deviceId,
              COALESCE(d.name,'') AS deviceName, COALESCE(d.protocol,'') AS protocol,
              COALESCE(s.name, d.server_id) AS serverName, COALESCE(SUM(t.bytes),0) AS bytes
         FROM traffic_hourly t
         JOIN ${SQL_HISTORY_DEVICES} d ON d.id = t.device_id
         LEFT JOIN users u ON u.id = d.user_id
         LEFT JOIN servers s ON s.id = d.server_id
        WHERE ${where}
        GROUP BY d.id ORDER BY bytes DESC`,
    )
    .all(...args) as Array<TrafficWhoDevice & { userId: string | null; userName: string; deviceName: string }>;
  const byUser = new Map<string, TrafficWho>();
  for (const r of rows) {
    const key = r.userId ?? '—';
    let u = byUser.get(key);
    if (!u) {
      u = { userId: r.userId, userName: r.userName, bytes: 0, devices: [] };
      byUser.set(key, u);
    }
    u.bytes += r.bytes;
    u.devices.push({ deviceId: r.deviceId, name: r.deviceName, protocol: r.protocol, serverName: r.serverName, bytes: r.bytes });
  }
  return [...byUser.values()].sort((a, b) => b.bytes - a.bytes);
}

/** С какого часа есть подробности (чтобы честно показать «копится с …»). */
export function getTrafficSince(): string | null {
  const r = db.prepare('SELECT MIN(hour) AS h FROM traffic_hourly').get() as { h: string | null } | undefined;
  return r?.h ?? null;
}

/** Расход за последние 30 дней по пользователям (из почасового учёта) — для
 *  сортировки списка и карточки. Пусто, пока учёт не накопился. */
export function getUsersTraffic30(): Record<string, number> {
  const since = hourKey(new Date(Date.now() - 30 * 86400000));
  const rows = db
    .prepare(
      `SELECT d.user_id AS userId, COALESCE(SUM(t.bytes),0) AS bytes
         FROM traffic_hourly t JOIN ${SQL_HISTORY_DEVICES} d ON d.id = t.device_id
        WHERE t.hour >= ? AND d.user_id IS NOT NULL GROUP BY d.user_id`,
    )
    .all(since) as Array<{ userId: string; bytes: number }>;
  const out: Record<string, number> = {};
  for (const r of rows) out[r.userId] = r.bytes / 1e9;
  return out;
}

/** Месяц YYYY-MM (UTC) — ключ помесячного учёта. */
export function monthKey(d = new Date()): string {
  return d.toISOString().slice(0, 7);
}

/** Расход по людям за текущий и прошлый календарный месяц (UTC), ГБ. */
export function getUsersTrafficMonths(userId?: string): Record<string, { cur: number; prev: number }> {
  const now = new Date();
  const cur = monthKey(now);
  const prev = monthKey(new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 1)));
  const rows = (
    userId
      ? db.prepare('SELECT month, user_id AS userId, bytes FROM traffic_monthly WHERE month IN (?, ?) AND user_id = ?').all(cur, prev, userId)
      : db.prepare('SELECT month, user_id AS userId, bytes FROM traffic_monthly WHERE month IN (?, ?)').all(cur, prev)
  ) as Array<{ month: string; userId: string; bytes: number }>;
  const out: Record<string, { cur: number; prev: number }> = {};
  for (const r of rows) {
    const o = (out[r.userId] ??= { cur: 0, prev: 0 });
    if (r.month === cur) o.cur = r.bytes / 1e9;
    else o.prev = r.bytes / 1e9;
  }
  return out;
}

/** Устройства людей с «Полным доступом (без защиты)» на сервере — исключения из защиты:
 *  ключи Xray и адреса AWG-пиров. */
export function getRuGuardExempt(serverId: string): { uuids: string[]; ips: string[] } {
  const rows = db
    .prepare(
      `SELECT d.protocol AS protocol, d.uuid AS uuid, d.client_ip AS ip
         FROM devices d JOIN users u ON u.id = d.user_id
        WHERE d.server_id = ? AND u.full_access = 1 AND u.deleted_at IS NULL AND d.revoked_at IS NULL`,
    )
    .all(serverId) as Array<{ protocol: string; uuid: string | null; ip: string | null }>;
  return {
    uuids: rows.filter((r) => r.protocol === 'xray' && r.uuid).map((r) => r.uuid!),
    ips: rows.filter((r) => r.protocol === 'amneziawg' && r.ip).map((r) => r.ip!),
  };
}

// ── объявления для приложений ──
const annRow = (r: any): Announcement => ({
  id: r.id,
  text: r.text,
  audience: (['all', 'android', 'windows', 'happ'].includes(r.audience) ? r.audience : 'all') as Announcement['audience'],
  belowVersion: r.below_version ?? null,
  update: r.update_button === 1,
  createdAt: r.created_at,
  expiresAt: r.expires_at ?? null,
});
/** Все объявления, свежие первыми (для админки, вместе с истёкшими). */
export function listAnnouncements(): Announcement[] {
  return (db.prepare('SELECT * FROM announcements ORDER BY created_at DESC').all() as any[]).map(annRow);
}
/** Действующие сейчас (не истекшие), свежие первыми. */
export function activeAnnouncements(): Announcement[] {
  return (db.prepare('SELECT * FROM announcements WHERE expires_at IS NULL OR expires_at > ? ORDER BY created_at DESC').all(nowIso()) as any[]).map(annRow);
}
export function createAnnouncement(i: AnnouncementInput): Announcement {
  const id = newId('ann');
  const now = new Date();
  const days = i.days == null ? null : Math.max(1, Math.min(365, Math.floor(i.days)));
  db.prepare(
    'INSERT INTO announcements(id, text, audience, below_version, update_button, created_at, expires_at) VALUES(?,?,?,?,?,?,?)',
  ).run(id, i.text, i.audience, i.belowVersion ?? null, i.update ? 1 : 0, now.toISOString(), days ? new Date(now.getTime() + days * 86400000).toISOString() : null);
  return annRow(db.prepare('SELECT * FROM announcements WHERE id = ?').get(id));
}
export function deleteAnnouncement(id: string): boolean {
  return db.prepare('DELETE FROM announcements WHERE id = ?').run(id).changes > 0;
}

/** Отметить приложение, забравшее подписку: одно на HWID, без HWID — на User-Agent. */
export function recordSubClient(
  userId: string,
  c: { app: string; ua: string | null; hwid: string | null; model: string | null; os: string | null },
  state: ClientState = 'ok',
): void {
  const now = nowIso();
  db.prepare(
    `INSERT INTO sub_clients(user_id, client_key, app, ua, hwid, model, os, first_seen, last_seen, hits, state)
     VALUES(@userId, @key, @app, @ua, @hwid, @model, @os, @now, @now, 1, @state)
     ON CONFLICT(user_id, client_key) DO UPDATE SET app = excluded.app, ua = excluded.ua,
       model = COALESCE(excluded.model, model), os = COALESCE(excluded.os, os),
       last_seen = excluded.last_seen, hits = hits + 1, state = excluded.state`,
  ).run({ userId, key: subClientKey(c), app: c.app, ua: c.ua, hwid: c.hwid, model: c.model, os: c.os, now, state });
}

export const subClientKey = (c: { hwid: string | null; ua: string | null }): string => (c.hwid ? `h:${c.hwid}` : `u:${c.ua ?? ''}`);

export function listSubClients(userId: string): SubClient[] {
  return (
    db
      .prepare('SELECT app, ua, hwid, model, os, first_seen, last_seen, hits FROM sub_clients WHERE user_id = ? ORDER BY last_seen DESC LIMIT 50')
      .all(userId) as Array<{ app: string; ua: string | null; hwid: string | null; model: string | null; os: string | null; first_seen: string; last_seen: string; hits: number }>
  ).map((r) => ({ app: r.app, ua: r.ua, hwid: r.hwid, model: r.model, os: r.os, firstSeen: r.first_seen, lastSeen: r.last_seen, hits: r.hits }));
}

// ── общий лимит устройств (приложения по подписке + AmneziaWG) ──

/** Все записи приложений человека — сырьё для сборки устройств (lib/devices). */
export function listSubClientRows(userId: string): ClientRow[] {
  return (
    db
      .prepare('SELECT client_key, app, ua, hwid, model, os, state, first_seen, last_seen, hits FROM sub_clients WHERE user_id = ? ORDER BY last_seen DESC')
      .all(userId) as Array<{ client_key: string; app: string; ua: string | null; hwid: string | null; model: string | null; os: string | null; state: string; first_seen: string; last_seen: string; hits: number }>
  ).map((r) => ({
    key: r.client_key,
    app: r.app,
    ua: r.ua,
    hwid: r.hwid,
    model: r.model,
    os: r.os,
    state: r.state === 'off' || r.state === 'over' ? r.state : 'ok',
    firstSeen: r.first_seen,
    lastSeen: r.last_seen,
    hits: r.hits,
  }));
}

/** Занято мест в лимите: устройства с приложениями (за 30 дней) + активные конфиги AmneziaWG. */
export function countUserDevices(userId: string): number {
  return countedDevices(groupDevices(listSubClientRows(userId))).length + countActiveDevices(userId, 'amneziawg');
}

/** Занято мест у всех людей разом (для списка): два запроса вместо двух на человека. */
export function getUsersDevicesUsed(): Record<string, number> {
  const rows = db
    .prepare('SELECT user_id, client_key, app, hwid, model, state, first_seen, last_seen FROM sub_clients')
    .all() as Array<{ user_id: string; client_key: string; app: string; hwid: string | null; model: string | null; state: string; first_seen: string; last_seen: string }>;
  const by = new Map<string, ClientRow[]>();
  for (const r of rows) {
    const list = by.get(r.user_id) ?? [];
    list.push({ key: r.client_key, app: r.app, hwid: r.hwid, model: r.model, state: r.state === 'off' || r.state === 'over' ? r.state : 'ok', firstSeen: r.first_seen, lastSeen: r.last_seen });
    by.set(r.user_id, list);
  }
  const out: Record<string, number> = {};
  for (const [uid, list] of by) out[uid] = countedDevices(groupDevices(list)).length;
  const awg = db.prepare("SELECT user_id, COUNT(*) AS n FROM devices WHERE is_active = 1 AND protocol = 'amneziawg' GROUP BY user_id").all() as Array<{ user_id: string; n: number }>;
  for (const a of awg) out[a.user_id] = (out[a.user_id] ?? 0) + a.n;
  return out;
}

/** Устройства человека для карточки и личного кабинета. */
export function userDevicesSummary(userId: string): UserDevicesSummary {
  const groups = groupDevices(listSubClientRows(userId));
  const counted = new Set(countedDevices(groups));
  const awg = countActiveDevices(userId, 'amneziawg');
  const user = getUser(userId);
  return {
    devices: groups.map((g) => ({ key: g.key, title: g.title, apps: g.apps, firstSeen: g.firstSeen, lastSeen: g.lastSeen, state: g.state, counted: counted.has(g) })),
    awg,
    used: counted.size + awg,
    limit: user?.deviceLimit ?? null,
  };
}

/**
 * Пустить ли приложение, забирающее подписку (и отметить его). Новое устройство сверх лимита
 * записывается как «не пустили» (видно в карточке), но места не занимает.
 */
export function admitSubClient(
  userId: string,
  c: { app: string; ua: string | null; hwid: string | null; model: string | null; os: string | null },
  limit: number | null,
): AdmitVerdict {
  return db.transaction((): AdmitVerdict => {
    const verdict = admitVerdict(listSubClientRows(userId), c, countActiveDevices(userId, 'amneziawg'), limit);
    recordSubClient(userId, c, verdict);
    return verdict;
  })();
}

/** Отключить/включить устройство (все его приложения). Включение сверх лимита — отказ. */
export function setUserDeviceState(userId: string, key: string, state: 'ok' | 'off'): { ok: true } | { ok: false; reason: 'not_found' | 'limit' } {
  return db.transaction(() => {
    const groups = groupDevices(listSubClientRows(userId));
    const g = groups.find((x) => x.rows.some((r) => r.key === key));
    if (!g) return { ok: false as const, reason: 'not_found' as const };
    if (state === 'ok') {
      const limit = getUser(userId)?.deviceLimit ?? null;
      const others = countedDevices(groups).filter((x) => x !== g).length + countActiveDevices(userId, 'amneziawg');
      if (limit != null && others >= limit) return { ok: false as const, reason: 'limit' as const };
    }
    const upd = db.prepare('UPDATE sub_clients SET state = ?, last_seen = CASE WHEN ? = \'ok\' THEN ? ELSE last_seen END WHERE user_id = ? AND client_key = ?');
    const now = nowIso();
    for (const r of g.rows) upd.run(state, state, now, userId, r.key);
    return { ok: true as const };
  })();
}

/** Убрать устройство из списка (место освобождается; заберёт подписку снова — появится заново). */
export function forgetUserDevice(userId: string, key: string): boolean {
  const g = groupDevices(listSubClientRows(userId)).find((x) => x.rows.some((r) => r.key === key));
  if (!g) return false;
  const del = db.prepare('DELETE FROM sub_clients WHERE user_id = ? AND client_key = ?');
  for (const r of g.rows) del.run(userId, r.key);
  return true;
}

// ── нагрузка серверов (CPU/ОЗУ/диск/сеть) ──

export interface ServerMetricSample {
  at: string;
  cpuPct: number;
  memUsed: number;
  memTotal: number;
  diskUsed: number;
  diskTotal: number;
  netRx: number;
  netTx: number;
  uptimeSec: number;
}

/** Снимок нагрузки сервера. Throttled (не чаще minGapMin), старое (>30 дней) чистим. */
export function recordServerMetrics(
  serverId: string,
  m: { cpuPct: number; memUsed: number; memTotal: number; diskUsed: number; diskTotal: number; netRx: number; netTx: number; uptimeSec: number },
  minGapMin = 5,
): void {
  const last = db.prepare('SELECT at FROM server_metrics WHERE server_id=? ORDER BY id DESC LIMIT 1').get(serverId) as { at: string } | undefined;
  if (last && Date.now() - new Date(last.at).getTime() < minGapMin * 60000) return;
  db.prepare(
    'INSERT INTO server_metrics(server_id,at,cpu_pct,mem_used,mem_total,disk_used,disk_total,net_rx,net_tx,uptime_sec) VALUES(?,?,?,?,?,?,?,?,?,?)',
  ).run(serverId, nowIso(), m.cpuPct, m.memUsed, m.memTotal, m.diskUsed, m.diskTotal, m.netRx, m.netTx, m.uptimeSec);
  db.prepare('DELETE FROM server_metrics WHERE at < ?').run(new Date(Date.now() - 30 * 86400000).toISOString());
}

/** Ряд метрик сервера за период (для графиков нагрузки). */
export function getServerMetrics(serverId: string, sinceMs: number): ServerMetricSample[] {
  const since = new Date(Date.now() - sinceMs).toISOString();
  return db
    .prepare(
      `SELECT at, cpu_pct AS cpuPct, mem_used AS memUsed, mem_total AS memTotal,
              disk_used AS diskUsed, disk_total AS diskTotal, net_rx AS netRx, net_tx AS netTx, uptime_sec AS uptimeSec
         FROM server_metrics WHERE server_id=? AND at >= ? ORDER BY at ASC`,
    )
    .all(serverId, since) as ServerMetricSample[];
}

/** Нагрузка сервера за период одним запросом: средняя и пиковая (ЦП, ОЗУ, сеть).
 *  Сеть в среднем = байты за период / время (по дельтам счётчиков), а не среднее
 *  мгновенных скоростей — так пропуски снимков не искажают итог. Пары с обнулённым
 *  счётчиком (перезагрузка) пропускаем. Считается в SQL: за месяц это ~43 тыс.
 *  снимков на сервер, тащить их в JS ради трёх чисел незачем. */
export interface ServerLoadSummary {
  samples: number;
  cpuAvg: number;
  cpuPeak: number;
  memAvgPct: number;
  avgRxBps: number;
  avgTxBps: number;
  peakRxBps: number;
  peakTxBps: number;
}
export function getServerLoadSummary(serverId: string, sinceMs: number): ServerLoadSummary {
  const since = new Date(Date.now() - sinceMs).toISOString();
  const r = db
    .prepare(
      `WITH r AS (
         SELECT at, cpu_pct, mem_used, mem_total, net_rx, net_tx,
                (julianday(at) - julianday(LAG(at) OVER w)) * 86400.0 AS dt,
                net_rx - LAG(net_rx) OVER w AS drx,
                net_tx - LAG(net_tx) OVER w AS dtx
           FROM server_metrics WHERE server_id = ? AND at >= ?
         WINDOW w AS (ORDER BY at)
       ), ok AS (SELECT * FROM r WHERE dt > 0 AND drx >= 0 AND dtx >= 0)
       SELECT (SELECT COUNT(*) FROM r) AS samples,
              (SELECT AVG(cpu_pct) FROM r) AS cpuAvg,
              (SELECT MAX(cpu_pct) FROM r) AS cpuPeak,
              (SELECT AVG(CASE WHEN mem_total > 0 THEN 100.0 * mem_used / mem_total END) FROM r) AS memAvgPct,
              (SELECT SUM(dt) FROM ok) AS sumDt,
              (SELECT SUM(drx) FROM ok) AS sumRx,
              (SELECT SUM(dtx) FROM ok) AS sumTx,
              (SELECT MAX(drx / dt) FROM ok) AS peakRx,
              (SELECT MAX(dtx / dt) FROM ok) AS peakTx`,
    )
    .get(serverId, since) as {
    samples: number; cpuAvg: number | null; cpuPeak: number | null; memAvgPct: number | null;
    sumDt: number | null; sumRx: number | null; sumTx: number | null; peakRx: number | null; peakTx: number | null;
  };
  const dt = r.sumDt ?? 0;
  const r1 = (v: number | null) => Math.round((v ?? 0) * 10) / 10;
  return {
    samples: r.samples,
    cpuAvg: r1(r.cpuAvg),
    cpuPeak: r1(r.cpuPeak),
    memAvgPct: r1(r.memAvgPct),
    avgRxBps: dt > 0 ? Math.round((r.sumRx ?? 0) / dt) : 0,
    avgTxBps: dt > 0 ? Math.round((r.sumTx ?? 0) / dt) : 0,
    peakRxBps: Math.round(r.peakRx ?? 0),
    peakTxBps: Math.round(r.peakTx ?? 0),
  };
}

/** Скорость сети по двум последним снимкам — «сейчас». */
export function getServerNetNow(serverId: string): { rxBps: number; txBps: number } {
  const rows = db
    .prepare('SELECT at, net_rx AS netRx, net_tx AS netTx FROM server_metrics WHERE server_id=? ORDER BY at DESC LIMIT 2')
    .all(serverId) as Array<{ at: string; netRx: number; netTx: number }>;
  if (rows.length < 2) return { rxBps: 0, txBps: 0 };
  const [b, a] = [rows[0]!, rows[1]!];
  const dt = (new Date(b.at).getTime() - new Date(a.at).getTime()) / 1000;
  if (dt <= 0 || b.netRx < a.netRx || b.netTx < a.netTx) return { rxBps: 0, txBps: 0 };
  return { rxBps: Math.round((b.netRx - a.netRx) / dt), txBps: Math.round((b.netTx - a.netTx) / dt) };
}

/** Последний снимок по каждому серверу — для списка «здоровье серверов». */
export function getLatestServerMetrics(): Record<string, ServerMetricSample> {
  const rows = db
    .prepare(
      `SELECT m.server_id AS serverId, m.at, m.cpu_pct AS cpuPct, m.mem_used AS memUsed, m.mem_total AS memTotal,
              m.disk_used AS diskUsed, m.disk_total AS diskTotal, m.net_rx AS netRx, m.net_tx AS netTx, m.uptime_sec AS uptimeSec
         FROM server_metrics m
         JOIN (SELECT server_id, MAX(id) AS id FROM server_metrics GROUP BY server_id) t ON t.id = m.id`,
    )
    .all() as Array<ServerMetricSample & { serverId: string }>;
  const out: Record<string, ServerMetricSample> = {};
  for (const r of rows) {
    const { serverId, ...rest } = r;
    out[serverId] = rest;
  }
  return out;
}

/** Событие смены состояния сервера — пишем только при изменении (компактно). */
export function recordServerStatus(serverId: string, online: boolean): void {
  const last = db.prepare('SELECT online FROM server_status_events WHERE server_id=? ORDER BY id DESC LIMIT 1').get(serverId) as { online: number } | undefined;
  const cur = online ? 1 : 0;
  if (!last || last.online !== cur) {
    db.prepare('INSERT INTO server_status_events(server_id,at,online) VALUES(?,?,?)').run(serverId, nowIso(), cur);
    db.prepare('DELETE FROM server_status_events WHERE server_id=? AND id NOT IN (SELECT id FROM server_status_events WHERE server_id=? ORDER BY id DESC LIMIT 200)').run(serverId, serverId);
  }
}

/** Аптайм сервера за окно (мс). Считаем только по НАБЛЮДАЁМОМУ периоду (с первого
 *  события в окне), чтобы не выдумывать историю до начала мониторинга. */
export function serverUptime(serverId: string, windowMs: number, currentOnline: boolean): { uptimePct: number; changes: number; lastChangeAt: string | null } {
  const now = Date.now();
  const start = now - windowMs;
  const evs = db.prepare('SELECT at, online FROM server_status_events WHERE server_id=? ORDER BY at ASC').all(serverId) as Array<{ at: string; online: number }>;
  if (evs.length === 0) return { uptimePct: currentOnline ? 100 : 0, changes: 0, lastChangeAt: null };
  const firstTs = new Date(evs[0]!.at).getTime();
  const effStart = Math.max(start, firstTs);
  let state = evs[0]!.online;
  let idx = 0;
  for (; idx < evs.length; idx++) {
    const t = new Date(evs[idx]!.at).getTime();
    if (t <= effStart) state = evs[idx]!.online;
    else break;
  }
  let lastTs = effStart;
  let onlineMs = 0;
  let changes = 0;
  for (; idx < evs.length; idx++) {
    const t = new Date(evs[idx]!.at).getTime();
    if (t > now) break;
    if (state) onlineMs += t - lastTs;
    lastTs = t;
    state = evs[idx]!.online;
    changes++;
  }
  if (state) onlineMs += now - lastTs;
  const total = now - effStart;
  return { uptimePct: total > 0 ? Math.max(0, Math.min(100, (onlineMs / total) * 100)) : (currentOnline ? 100 : 0), changes, lastChangeAt: evs[evs.length - 1]!.at };
}

// Без прунинга user_history растёт вечно, а allHistory() грузит её ЦЕЛИКОМ на
// каждом bootstrap админки (горячий путь). Держим последние HISTORY_PER_USER
// записей на пользователя — истории в карточке хватает, а размер таблицы ограничен
// числом пользователей × N, и bootstrap перестаёт раздуваться.
const HISTORY_PER_USER = 100;
export function addHistory(userId: string, text: string): void {
  db.prepare('INSERT INTO user_history(user_id, at, text) VALUES(?, ?, ?)').run(userId, nowIso(), text);
  db.prepare(
    `DELETE FROM user_history WHERE user_id = ? AND id NOT IN
       (SELECT id FROM user_history WHERE user_id = ? ORDER BY id DESC LIMIT ?)`,
  ).run(userId, userId, HISTORY_PER_USER);
}
export function historyFor(userId: string): LogEntry[] {
  return db.prepare('SELECT at, text FROM user_history WHERE user_id = ? ORDER BY id DESC').all(userId) as LogEntry[];
}
export function allHistory(): Record<string, LogEntry[]> {
  const rows = db.prepare('SELECT user_id, at, text FROM user_history ORDER BY id DESC').all() as Array<{ user_id: string; at: string; text: string }>;
  const out: Record<string, LogEntry[]> = {};
  for (const r of rows) (out[r.user_id] ??= []).push({ at: r.at, text: r.text });
  return out;
}

// ── bootstrap ──
/** Урезанное представление пользователя для публичной части. */
export function toPublicUserView(u: User): PublicUserView {
  return {
    id: u.id, name: u.name, code: u.code, deviceLimit: u.deviceLimit, expiresAt: u.expiresAt,
    trafficLimitGb: u.trafficLimitGb, trafficUsedGb: u.trafficUsedGb, allowedServers: u.allowedServers,
    allowedProtocols: u.allowedProtocols, isActive: u.isActive,
    telegramLinked: !!u.telegram, codeLoginUntil: u.codeLoginUntil,
    appOnly: u.appOnly === true,
    devicesUsed: u.devicesUsed ?? 0,
  };
}

/** Полные данные для панели админа. Содержат коды доступа и конфиги ВСЕХ —
 *  отдавать только по requireAdmin. */
export function buildBootstrap(): BootstrapData {
  return {
    users: listUsers(),
    devices: listDevices(),
    servers: listServers(),
    apps: listApps(),
    telegram: getTelegramSafe(),
    settings: getSettings(),
    adminLog: listLog(),
    jobErrors: listJobErrors(),
    history: allHistory(),
    dbHealth: checkDbIsolation(earliestDataIso()),
    mustChangePassword: isDefaultAdminPassword(),
    groups: listGroups(),
  };
}

/** Время самой ранней записи в базе (для самотеста персистентности): если данные
 *  старше текущего процесса — том очевидно постоянный. */
function earliestDataIso(): string | null {
  const r = db
    .prepare('SELECT MIN(t) AS t FROM (SELECT created_at AS t FROM users UNION ALL SELECT at AS t FROM admin_log)')
    .get() as { t: string | null } | undefined;
  return r?.t ?? null;
}

/** Устройства одного пользователя (с конфигами — это его собственные).
 *  Для AmneziaWG добавляем ссылку vpn:// — она собирается из самого .conf. */
export function listDevicesOfUser(userId: string): Device[] {
  return (db.prepare('SELECT * FROM devices WHERE user_id = ? ORDER BY created_at DESC').all(userId) as any[])
    .map(rowToDevice)
    .map((d) => {
      if (d.protocol !== 'amneziawg' || !d.conf) return d;
      // Endpoint (host:port) в AWG .conf подменяем на ТЕКУЩИЙ порт сервера — смена
      // порта доезжает до клиента без перевыпуска (симметрично Xray-ссылке). #6/#8.
      const srv = getServer(d.serverId);
      const conf = srv && !srv.detached ? patchAwgConfEndpoint(d.conf, srv.host, srv.ports?.awg ?? DEFAULT_PORTS.awg) : d.conf;
      return { ...d, conf, vpnKey: vpnLinkFromConf(conf, d.name) };
    });
}

/** Ссылки для Xray-подписки: ОДИН активный конфиг на каждый сервер. У части
 *  пользователей до внедрения дедупа накопились дубли (по конфигу на каждое
 *  устройство одного сервера) — подписка отдавала их все, приложение показывало
 *  «кучу разных девайсов» и могло цепляться за устаревший. Оставляем по одному
 *  самому свежему на сервер (список отсортирован created_at DESC). */
export function subscriptionXrayLinks(userId: string, onlyServerId?: string): string[] {
  return subscriptionXrayEntries(userId, onlyServerId).map((e) => e.link);
}

/** То же, но с serverId у каждой ссылки: агрегированной подписке нужно отделять
 *  серверы с полным туннелем и стабильно выбирать «основной» сервер. Порядок —
 *  как у listDevicesOfUser (новые конфиги первыми). */
export function subscriptionXrayEntries(userId: string, onlyServerId?: string): Array<{ serverId: string; link: string }> {
  const seen = new Set<string>();
  const links: Array<{ serverId: string; link: string }> = [];
  // Защита на чтении: подписка отдаёт конфиги ТОЛЬКО с серверов/протоколов, которые
  // пользователю разрешены СЕЙЧАС. Иначе сужение allowedServers/allowedProtocols в
  // профиле не убирало бы уже выданные out-of-scope конфиги из подписки до серверного
  // отзыва (functional-test #1). Xray в allowedProtocols — обязательное условие.
  const u = getUser(userId);
  const xrayAllowed = !u || u.allowedProtocols.includes('xray');
  const allowedServers = u ? new Set(u.allowedServers) : null;
  for (const d of listDevicesOfUser(userId)) {
    if (!d.isActive || d.protocol !== 'xray' || !d.link) continue;
    if (!xrayAllowed) continue;
    // Пер-серверная подписка: только один заданный сервер (для /sub/:t/server/:id/full).
    if (onlyServerId && d.serverId !== onlyServerId) continue;
    // Пустой allowedServers = «ни одного сервера» (как при выдаче в issue.ts и в
    // buildPublicBootstrap). Прежний `.size > 0` инвертировал пустой список в «все»
    // — снятие всех серверов у профиля не убирало уже выданные конфиги из подписки.
    if (allowedServers && !allowedServers.has(d.serverId)) continue;
    if (seen.has(d.serverId)) continue;
    seen.add(d.serverId);
    // Endpoint в ссылке подменяем на ТЕКУЩИЙ host:port сервера: смена порта/домена
    // доезжает до подписчиков автоматически, без перевыпуска (uuid/ключи те же).
    const srv = getServer(d.serverId);
    links.push({ serverId: d.serverId, link: srv && !srv.detached ? patchXrayLinkEndpoint(d.link, srv.host, srv.ports?.xray ?? DEFAULT_PORTS.xray) : d.link });
  }
  return links;
}

// ── Вход через промежуточный сервер (1.7.12) ──
// Список хранится у сервера-ВЫХОДА (servers.relays): «к этому серверу можно зайти через
// такой-то». Промежуточный сервер ничего не знает о людях — только пересылает TCP.

export function setServerRelays(id: string, relays: ServerRelay[]): Server | null {
  // Основной путь через вход, которого больше нет, — снова «напрямую».
  const cur = getServer(id)?.defaultPath ?? null;
  const keep = cur && relays.some((r) => variantOfRelay(cur, r.id));
  return updateServerFields(id, { relays: JSON.stringify(relays), ...(cur && !keep ? { default_path: null } : {}) });
}

/** Основной путь к серверу для людей: id варианта входа или null — напрямую. */
export function setServerDefaultPath(id: string, variantId: string | null): Server | null {
  return updateServerFields(id, { default_path: variantId });
}

/** Все перенаправления, которые держит промежуточный сервер (по всем серверам-выходам). */
export function relaysOnVia(viaId: string): Array<{ exit: Server; relay: ServerRelay }> {
  const out: Array<{ exit: Server; relay: ServerRelay }> = [];
  for (const exit of listServers()) for (const relay of exit.relays ?? []) if (relay.viaServerId === viaId) out.push({ exit, relay });
  return out;
}

/** Промежуточный сервер удалён — его перенаправления у серверов-выходов больше не нужны. */
export function dropRelaysVia(viaId: string): void {
  for (const exit of listServers()) {
    const left = (exit.relays ?? []).filter((r) => r.viaServerId !== viaId);
    if (left.length !== (exit.relays ?? []).length) setServerRelays(exit.id, left);
  }
}

export interface ActiveRelay {
  relay: ServerRelay;
  /** Вход через наш сервер: промежуточный сервер. У других видов — null. */
  via: Server | null;
  /** Вариант в подписке: id входа или «id.ключ» у сервера подписки-входа. */
  variantId: string;
  /** Как вход называется после «через». */
  label: string;
  /** Прокси, чужой сервер, сервер подписки: адрес входа (канонический прокси или ссылка). */
  entryUrl: string | null;
  /** Жив по последней проверке (null — не проверялся). */
  ok: boolean | null;
}
/** Входы, которые показываем человеку для сервера-выхода: включённые, человек в списке
 *  (или список пуст); через наш сервер — промежуточный жив в панели. `chains` — клиент
 *  умеет цепочку «вход → наш сервер» (прокси, чужой сервер, подписка); иначе только
 *  входы через наш сервер — их ссылка и так ведёт на промежуточный. */
export function activeRelaysFor(exit: Server, userId: string, chains = false): ActiveRelay[] {
  if (exit.detached) return [];
  const out: ActiveRelay[] = [];
  for (const relay of exit.relays ?? []) {
    if (!relay.enabled) continue;
    if (relay.userIds && relay.userIds.length > 0 && !relay.userIds.includes(userId)) continue;
    const kind = relayKind(relay);
    if (kind === 'server') {
      const via = getServer(relay.viaServerId);
      if (!via || via.detached || via.id === exit.id) continue;
      out.push({ relay, via, variantId: relay.id, label: via.name, entryUrl: null, ok: relay.ok ?? null });
      continue;
    }
    if (!chains) continue;
    if (kind === 'sub') {
      for (const it of relay.items ?? []) {
        out.push({ relay, via: null, variantId: relayVariantId(relay.id, it.key), label: it.name || it.host, entryUrl: it.url, ok: it.ok ?? null });
      }
      continue;
    }
    if (!relay.url) continue;
    out.push({ relay, via: null, variantId: relay.id, label: relay.label || 'вход', entryUrl: relay.url, ok: relay.ok ?? null });
  }
  return out;
}

/** Ссылка того же конфига, но вход — через промежуточный сервер: адрес и порт
 *  промежуточного, всё остальное (uuid, ключи Reality, маска) — выхода. Имя — как в
 *  приложении NoVPN (relayRemark): флаг, значок обхода, своё название или «X через Y». */
export function relayXrayLink(link: string, via: Server, port: number, remark: string): string {
  return renameLink(patchXrayLinkEndpoint(link, via.host, port), remark);
}

/** Та же ссылка под другим именем (#…). */
export function renameLink(link: string, remark: string): string {
  const i = link.indexOf('#');
  const base = i >= 0 ? link.slice(0, i) : link;
  return `${base}#${encodeURIComponent(remark)}`;
}

export interface RelayEntry extends ActiveRelay {
  serverId: string;
  /** Ссылка варианта: через наш сервер — на промежуточный; у цепочек — ссылка выхода
   *  (вход прописывается в конфиге отдельно, в ссылку его не уложить). */
  link: string;
  /** Имя варианта у человека (без приписки профиля). */
  remark: string;
}
/** Варианты входов к уже выбранным конфигам подписки, в том же порядке серверов и в
 *  порядке входов у сервера. Отдельным списком: подписка кладёт их ПОСЛЕ обычных, чтобы
 *  позиции прежних профилей в чужих приложениях не сдвигались. Доступность самого выхода
 *  с панели не важна: панель может не доставать до него ровно так же, как люди. */
export function subscriptionRelayEntries(userId: string, base: Array<{ serverId: string; link: string }>, chains: boolean): RelayEntry[] {
  const out: RelayEntry[] = [];
  for (const e of base) {
    const exit = getServer(e.serverId);
    if (!exit) continue;
    for (const a of activeRelaysFor(exit, userId, chains)) {
      const remark = relayRemark(exit, a.relay.kind === 'sub' ? { icon: a.relay.icon } : a.relay, a.label);
      const link = a.via ? relayXrayLink(e.link, a.via, a.relay.port, remark) : renameLink(e.link, remark);
      out.push({ ...a, serverId: e.serverId, link, remark });
    }
  }
  return out;
}

/** Убрать из ответа готовый конфиг для сторонних приложений (vless-ссылку, .conf, vpn://). */
export function hideRawConfig<T extends { link?: string | null; conf?: string | null; vpnKey?: string | null }>(d: T): T {
  return { ...d, link: null, conf: null, ...(d.vpnKey !== undefined ? { vpnKey: null } : {}) };
}

/** Данные публичной части. Без userId — только справочники (серверы, приложения):
 *  ни кодов, ни конфигов, ни чужих устройств. */
/** Публичный адрес подписки Xray для пользователя. */
/** Публичный базовый адрес панели СО СХЕМОЙ. Домен из настроек человек часто
 *  вводит без https:// («panel.example.ru») — нормализуем, иначе ссылки-подписки
 *  и адреса в /sub получаются битыми (VPN-приложению нужен полный URL). */
export function publicBaseUrl(fallbackOrigin?: string): string {
  const domain = (getSettings()?.domain || '').trim().replace(/\/+$/, '');
  if (domain) return /^https?:\/\//i.test(domain) ? domain : `https://${domain}`;
  // Домен не задан: предпочитаем адрес, по которому пользователь реально обратился
  // (request origin), и только в последнюю очередь PUBLIC_URL из окружения (в деве
  // это localhost) — иначе выданные ссылки молча вели бы на localhost.
  const fo = (fallbackOrigin || '').trim().replace(/\/+$/, '');
  if (fo) return /^https?:\/\//i.test(fo) ? upgradePublicHttp(fo) : `https://${fo}`;
  const envUrl = (config.publicUrl || '').trim().replace(/\/+$/, '');
  return envUrl ? (/^https?:\/\//i.test(envUrl) ? envUrl : `https://${envUrl}`) : '';
}

/** Адрес, который не бывает за публичным TLS: localhost и *.localhost, частные и петлевые
 *  IP, голый IP вообще (сертификата на него обычно нет), *.local / *.lan / *.test и т. п. */
function isLocalOrIpHost(host: string): boolean {
  const h = host.toLowerCase().replace(/:\d+$/, '').replace(/^\[|\]$/g, '');
  if (h === 'localhost' || h.endsWith('.localhost')) return true;
  if (/^[0-9.]+$/.test(h) || h.includes(':')) return true; // IPv4 / IPv6
  return /\.(local|lan|home|internal|test|intranet)$/.test(h) || !h.includes('.');
}

/** Автоматически определённый адрес (заголовки прокси) с публичным доменом — всегда https.
 *  06.12.2026: прокси перед панелью Роберта передавал X-Forwarded-Proto «http», панель
 *  выдавала http://-ссылку, а Android открытый HTTP не пускает («CLEARTEXT … not permitted»).
 *  Наружу панель всё равно доступна только по https (http отвечает 301 на https). */
function upgradePublicHttp(origin: string): string {
  const m = /^http:\/\/([^/]+)$/i.exec(origin);
  return m && !isLocalOrIpHost(m[1]!) ? `https://${m[1]}` : origin;
}

export function subscriptionUrl(userId: string, fallbackOrigin?: string): string | null {
  const t = getSubToken(userId);
  if (!t) return null;
  const base = publicBaseUrl(fallbackOrigin);
  return base ? `${base}/sub/${t}` : null;
}

export function buildPublicBootstrap(userId?: string, fallbackOrigin?: string): PublicBootstrapData {
  const tg = getTelegramSafe();
  const user = userId ? getUser(userId) : null;
  // Deep-link привязки: /start <токен пользователя>. Токен длинный, не подбирается.
  const token = user ? getAccessToken(user.id) : null;
  const botLink =
    tg.enabled && tg.botUsername && token ? `https://t.me/${tg.botUsername}?start=${token}` : null;
  // База и sub-токен для ПЕР-СЕРВЕРНЫХ ссылок подписки: у каждого разрешённого сервера
  // своя подписка /sub/<t>/server/<id>/full со СВОИМ обходом/политикой (не общий балансир).
  const subT = user ? getSubToken(user.id) : null;
  const subBase = publicBaseUrl(fallbackOrigin);
  const allowedSet = user ? new Set(user.allowedServers) : null;
  return {
    user: user && user.isActive ? toPublicUserView(user) : null,
    // «Только приложение NoVPN»: готовые ссылки и .conf для других приложений не отдаём —
    // человеку остаётся подписка, которую примет только наше приложение.
    devices: user ? listDevicesOfUser(user.id).map((d) => (user.appOnly ? hideRawConfig(d) : d)) : [],
    servers: listServers().map((s) => ({
      id: s.id,
      name: s.name,
      country: s.country,
      flagEmoji: s.flagEmoji ?? null,
      host: s.host,
      protocols: s.protocols,
      recommended: s.recommended,
      online: s.agent === 'online' && s.endpointOk,
      // Пер-серверная подписка доступна, только если сервер разрешён пользователю,
      // поддерживает xray и не отвязан; иначе null (общий subLink остаётся всегда).
      subLink:
        subT && subBase && allowedSet?.has(s.id) && s.protocols.includes('xray') && !s.detached
          ? `${subBase}/sub/${subT}/server/${s.id}/full`
          : null,
    })),
    // «Только приложение NoVPN»: в кабинете предлагаем только наши приложения.
    apps: user?.appOnly ? listApps().filter((a) => /novpn/i.test(a.client)) : listApps(),
    telegram: { enabled: tg.enabled, botUsername: tg.botUsername ?? null },
    botLink,
    subLink: user ? subscriptionUrl(user.id, fallbackOrigin) : null,
    proxyAccounts: user ? listProxyAccountsOfUser(user.id) : [],
    allowedProxies: user ? user.allowedProxies : [],
    // Отсутствие поля = ВКЛ (старые панели): продвинутый режим по умолчанию включён.
    xrayWhitelist: getSettings().xrayWhitelist !== false,
  };
}
