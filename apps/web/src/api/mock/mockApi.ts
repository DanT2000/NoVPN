// Mock-адаптер: полностью функциональный in-memory backend для работы фронтенда
// без сервера. Реализует ApiClient. Компоненты его напрямую не видят.

import type {
  AppClient,
  AppSettings,
  UserDevicesSummary,
  BootstrapData,
  CheckCodeResult,
  Device,
  IssueDeviceRequest,
  IssueDeviceResult,
  ProxyAccount,
  PublicBootstrapData,
  PublicUserView,
  AdminRotateSubscriptionResult,
  RotateSubscriptionResult,
  Server,
  TelegramSettings,
  TestServerConnectionResult,
  TestTelegramResult,
  User,
  GroupRules,
  GroupRuleKey,
  UserGroup,
} from '@novpn/shared';
import { effectiveGroupRules, groupDiff, pickGroupRules, GROUP_RULE_LABELS } from '@novpn/shared';
import type {
  AddEntriesInput,
  AddServerInput,
  ApiClient,
  CreateUserInput,
  EditServerInput,
  Ok,
  SaveTelegramInput,
  UpdateUserPatch,
} from '../types';
import {
  ADMIN_LOG,
  APPS,
  buildAwgConf,
  buildVlessLink,
  DEVICES,
  HISTORY,
  JOB_ERRORS,
  SERVERS,
  SETTINGS,
  TELEGRAM,
  USERS,
} from './mockData';
import { genUuid } from '../../lib/gen';

/** Мок перевыпуска: новый токен ссылки и новые ключи у активных Xray-конфигов. */
function mockRotate(u: User): RotateSubscriptionResult {
  u.accessToken = 'tok-' + Math.random().toString(36).slice(2, 14);
  let rotated = 0;
  for (const d of state.devices) {
    if (d.userId !== u.id || !d.isActive || d.protocol !== 'xray') continue;
    const nu = genUuid();
    d.link = (d.link ?? '').replace(/vless:\/\/[^@]+@/, `vless://${nu}@`);
    rotated += 1;
  }
  return {
    accessLink: `https://vpn.example.ru/k/${u.accessToken}`,
    subLink: `https://vpn.example.ru/sub/sub-${u.id}`,
    rotated, failedServers: [], proxiesRotated: 0, sessionsClosed: 1, telegramNotified: !!u.telegram,
  };
}

const wait = (ms = 300) => new Promise<void>((r) => setTimeout(r, ms));
const clone = <T>(v: T): T => structuredClone(v);

// ── master state (мутируемое) ──
const state = {
  users: clone(USERS),
  devices: clone(DEVICES),
  servers: clone(SERVERS),
  apps: clone(APPS),
  telegram: clone(TELEGRAM),
  settings: clone(SETTINGS),
  adminLog: clone(ADMIN_LOG),
  jobErrors: clone(JOB_ERRORS),
  history: clone(HISTORY),
};

let seq = 1000;
const nextId = (p: string) => `${p}${++seq}`;
const nowIso = () => new Date().toISOString();
const log = (text: string) => state.adminLog.unshift({ at: nowIso(), text });

function toPublic(u: User): PublicUserView {
  return {
    id: u.id, name: u.name, code: u.code, deviceLimit: u.deviceLimit, expiresAt: u.expiresAt,
    trafficLimitGb: u.trafficLimitGb, trafficUsedGb: u.trafficUsedGb, allowedServers: u.allowedServers,
    allowedProtocols: u.allowedProtocols.filter((p): p is 'xray' | 'amneziawg' => p === 'xray' || p === 'amneziawg'),
    isActive: u.isActive, telegramLinked: !!u.telegram, codeLoginUntil: u.codeLoginUntil,
  };
}

function issueConfig(device: Device, server: Server): IssueDeviceResult {
  if (device.protocol === 'xray') {
    const link = buildVlessLink(genUuid(), server, device.name);
    device.link = link;
    device.conf = null;
    return { device, link };
  }
  const conf = buildAwgConf(server, 2 + Math.floor(Math.random() * 250));
  device.conf = conf;
  device.link = null;
  return {
    device,
    conf,
    vpnKeyAvailable: false,
    vpnKeyNote: 'Официальный ключ vpn:// пока недоступен через текущий стек. Используйте .conf в совместимых приложениях.',
  };
}

// Сессия мока: кто вошёл по коду. Повторяет поведение сервера, чтобы
// разработка на моке не расходилась с продом.
let mockUserId: string | null = null;
let mockAdmin = false;

// Демо: устройства человека для общего лимита.
const mockAppDevices: UserDevicesSummary['devices'] = [
  { key: 'h:a1', title: 'Xiaomi 2407FPN8EG', apps: ['NoVPN Android', 'Happ'], firstSeen: new Date(Date.now() - 9 * 86400000).toISOString(), lastSeen: new Date(Date.now() - 4 * 60000).toISOString(), state: 'ok', counted: true },
  { key: 'h:w1', title: 'Компьютер с Windows', apps: ['NoVPN Windows'], firstSeen: new Date(Date.now() - 20 * 86400000).toISOString(), lastSeen: new Date(Date.now() - 2 * 3600000).toISOString(), state: 'ok', counted: true },
  { key: 'h:p3', title: 'iPhone 15 Pro', apps: ['Happ'], firstSeen: new Date(Date.now() - 86400000).toISOString(), lastSeen: new Date(Date.now() - 3600000).toISOString(), state: 'over', counted: false },
];
function mockDevicesSummary(): UserDevicesSummary {
  const used = mockAppDevices.filter((d) => d.counted).length;
  return { devices: mockAppDevices.map((d) => ({ ...d, apps: [...d.apps] })), awg: 0, used, limit: 2 };
}

export const mockApi: ApiClient = {
  async getInitialData(): Promise<BootstrapData> {
    await wait(180);
    if (!mockAdmin) throw new Error('Требуется вход администратора.');
    return {
      users: clone(state.users), devices: clone(state.devices), servers: clone(state.servers),
      apps: clone(state.apps), telegram: clone(state.telegram), settings: clone(state.settings),
      adminLog: clone(state.adminLog), jobErrors: clone(state.jobErrors), history: clone(state.history),
      dbHealth: { dbPath: '/data/database.sqlite', container: true, confirmedPersistent: true, risky: false },
      mustChangePassword: false,
      groups: mockGroupsList(),
    };
  },

  async getPublicData(): Promise<PublicBootstrapData> {
    await wait(120);
    const u = mockUserId ? state.users.find((x) => x.id === mockUserId) ?? null : null;
    return {
      user: u && u.isActive ? toPublic(u) : null,
      devices: u ? clone(state.devices.filter((d) => d.userId === u.id)) : [],
      servers: clone(state.servers).map((s) => ({
        id: s.id, name: s.name, country: s.country, flagEmoji: s.flagEmoji ?? null, host: s.host, protocols: s.protocols,
        recommended: s.recommended, online: s.agent === 'online' && s.endpointOk,
        subLink:
          u && s.protocols.includes('xray') && u.allowedServers.includes(s.id) && !s.detached
            ? `https://vpn.example.ru/sub/sub-${u.id}/server/${s.id}/full`
            : null,
      })),
      apps: clone(state.apps),
      telegram: { enabled: state.telegram.enabled, botUsername: state.telegram.botUsername ?? null },
      botLink:
        u && state.telegram.enabled && state.telegram.botUsername
          ? `https://t.me/${state.telegram.botUsername}?start=${u.accessToken ?? ''}`
          : null,
      subLink: u ? `https://vpn.example.ru/sub/sub-${u.id}` : null,
      proxyAccounts: [],
      allowedProxies: u ? u.allowedProxies : [],
      xrayWhitelist: state.settings.xrayWhitelist !== false,
    };
  },

  async rotateSubscription(): Promise<RotateSubscriptionResult> {
    await wait(600);
    const u = mockUserId ? state.users.find((x) => x.id === mockUserId) : undefined;
    if (!u) throw new Error('Войдите в личный кабинет по своей ссылке.');
    return mockRotate(u);
  },

  async publicLogout(): Promise<Ok> {
    mockUserId = null;
    return { ok: true };
  },

  async tokenLogin(token: string): Promise<CheckCodeResult> {
    await wait(200);
    const u = state.users.find((x) => x.accessToken === token);
    if (!u) return { error: { type: 'not_found', message: 'Ссылка недействительна. Попросите у администратора новую.' } };
    if (!u.isActive) return { error: { type: 'disabled', message: 'Доступ отключён. Обратитесь к администратору.' } };
    mockUserId = u.id;
    return { user: toPublic(u) };
  },

  async checkCode(code: string): Promise<CheckCodeResult> {
    await wait(450);
    const u = state.users.find((x) => x.code === code);
    if (!u) return { error: { type: 'not_found', message: 'Код не найден. Проверьте правильность ввода.' } };
    if (!u.isActive) return { error: { type: 'disabled', message: 'Доступ отключён. Обратитесь к администратору.' } };
    if (u.expiresAt && new Date(u.expiresAt) < new Date())
      return { error: { type: 'expired', message: 'Срок действия доступа истёк.' } };
    if (u.trafficLimitGb != null && u.trafficUsedGb >= u.trafficLimitGb)
      return { error: { type: 'traffic', message: 'Лимит трафика исчерпан. Обратитесь к администратору.' } };
    // Вход по коду числом устройств не ограничиваем — лимит (только AmneziaWG)
    // проверяется при выпуске конфига, а не при входе (как в реальном бэкенде).
    mockUserId = u.id;
    return { user: toPublic(u) };
  },

  async issueDevice(req: IssueDeviceRequest): Promise<IssueDeviceResult> {
    await wait(650);
    const server = state.servers.find((s) => s.id === req.serverId)!;
    const device: Device = {
      id: nextId('d'), userId: req.userId, name: req.name, serverId: req.serverId, protocol: req.protocol,
      isActive: true, lastSeenAt: null, trafficGb: 0, createdAt: nowIso(), osHint: null,
      source: 'managed', managementLevel: 'managed', monitoringAvailable: true,
    };
    state.devices.push(device);
    return issueConfig(device, server);
  },

  async reissueDevice(deviceId: string): Promise<IssueDeviceResult> {
    await wait(500);
    const device = state.devices.find((d) => d.id === deviceId)!;
    device.isActive = true;
    const server = state.servers.find((s) => s.id === device.serverId)!;
    return issueConfig(device, server);
  },

  async revokeDevice(deviceId: string): Promise<Ok> {
    await wait(300);
    const d = state.devices.find((x) => x.id === deviceId);
    if (d) d.isActive = false;
    return { ok: true };
  },

  async deleteDevice(deviceId: string): Promise<{ ok: boolean; pending?: boolean; message?: string }> {
    await wait(300);
    state.devices = state.devices.filter((d) => d.id !== deviceId);
    return { ok: true };
  },

  async renameDevice(deviceId: string, name: string): Promise<Device> {
    await wait(200);
    const d = state.devices.find((x) => x.id === deviceId)!;
    d.name = name.trim().slice(0, 60) || d.name;
    return d;
  },

  async cleanupDevices(ids: string[]): Promise<{ deleted: number; kept: number; keptIds: string[] }> {
    await wait(400);
    const before = state.devices.length;
    state.devices = state.devices.filter((d) => !ids.includes(d.id));
    return { deleted: before - state.devices.length, kept: 0, keptIds: [] };
  },

  async adminLogin(password: string): Promise<{ ok: boolean }> {
    await wait(400);
    const ok = password === 'admin';
    if (ok) mockAdmin = true;
    return { ok };
  },

  async adminLogout(): Promise<Ok> {
    mockAdmin = false;
    return { ok: true };
  },
  async changeAdminPassword(_current: string, _next: string): Promise<Ok> {
    await wait(200);
    return { ok: true };
  },
  async restartPanel(): Promise<Ok> {
    await wait(200);
    return { ok: true };
  },
  async broadcast(_text: string): Promise<{ total: number; sent: number; failed: number }> {
    await wait(200);
    return { total: 0, sent: 0, failed: 0 };
  },
  async issueProxy(serverId: string, _userId?: string): Promise<ProxyAccount> {
    await wait(300);
    const s = state.servers.find((x) => x.id === serverId);
    return {
      id: nextId('px'), userId: mockUserId, serverId, serverName: s?.name ?? '', serverHost: s?.host ?? 'host',
      login: 'demo' + Math.random().toString(36).slice(2, 7), password: Math.random().toString(36).slice(2, 12),
      endpoints: [{ type: 'http', host: s?.host ?? 'host', port: 8080 }], trafficGb: 0, lastSeenAt: null,
      isActive: true, createdAt: nowIso(),
    };
  },
  async revokeProxyAccount(_id: string): Promise<Ok> {
    await wait(200);
    return { ok: true };
  },

  async exportBackup(_password: string): Promise<Blob> {
    await wait(200);
    return new Blob([JSON.stringify(state, null, 2)], { type: 'application/octet-stream' });
  },
  async restoreBackup(_fileBase64: string, _password: string): Promise<{ ok: boolean; users: number }> {
    await wait(200);
    return { ok: true, users: state.users.length };
  },

  async createUser(input: CreateUserInput): Promise<User> {
    await wait(400);
    const u: User = {
      id: nextId('u'), name: input.name, comment: input.comment ?? '', category: input.category ?? 'Общие',
      tags: input.tags ?? [], code: input.code, deviceLimit: input.deviceLimit, expiresAt: input.expiresAt,
      trafficLimitGb: input.trafficLimitGb, trafficUsedGb: 0, resetPolicy: input.resetPolicy,
      allowedServers: input.allowedServers,
      allowedProtocols: input.allowedProtocols.filter((p): p is 'xray' | 'amneziawg' => p === 'xray' || p === 'amneziawg'),
      allowedProxies: input.allowedProxies ?? [],
      // Тип User теперь требует признак приоритетного доступа — новым по умолчанию нет.
      priorityAccess: false,
      isActive: true, telegram: null, createdAt: nowIso(), lastActivityAt: null,
      // Новым — только личная ссылка: вход по коду для них не открывается.
      accessToken: 'tok-' + Math.random().toString(36).slice(2, 14), codeLoginUntil: null,
    };
    state.users.push(u);
    log(`Создан пользователь «${u.name}»`);
    return clone(u);
  },

  async updateUser(id: string, patch: UpdateUserPatch): Promise<User> {
    await wait(300);
    const u = state.users.find((x) => x.id === id)!;
    Object.assign(u, patch);
    return clone(u);
  },

  async extendUser(id: string, days: number): Promise<User> {
    await wait(300);
    const u = state.users.find((x) => x.id === id)!;
    const base = u.expiresAt && new Date(u.expiresAt) > new Date() ? new Date(u.expiresAt) : new Date();
    u.expiresAt = new Date(base.getTime() + days * 86400000).toISOString();
    log(`Продлён доступ «${u.name}» на ${days} дн`);
    return clone(u);
  },

  async setUserActive(id: string, active: boolean): Promise<User> {
    await wait(300);
    const u = state.users.find((x) => x.id === id)!;
    u.isActive = active;
    if (!active) state.devices.filter((d) => d.userId === id).forEach((d) => (d.isActive = false));
    return clone(u);
  },

  async rotateUserSubscription(id: string): Promise<AdminRotateSubscriptionResult> {
    await wait(600);
    const u = state.users.find((x) => x.id === id)!;
    const result = mockRotate(u);
    log(`Перевыпущена подписка «${u.name}» (администратором)`);
    return { user: clone(u), result };
  },

  async reissueLink(id: string): Promise<User> {
    await wait(250);
    const u = state.users.find((x) => x.id === id)!;
    u.accessToken = 'tok-' + Math.random().toString(36).slice(2, 14);
    log(`Перевыпущена личная ссылка «${u.name}»`);
    return clone(u);
  },
  async setCodeLogin(id: string, enabled: boolean, forever?: boolean): Promise<User> {
    await wait(150);
    const u = state.users.find((x) => x.id === id)!;
    u.codeLoginUntil = enabled ? (forever ? '2999-01-01T00:00:00.000Z' : new Date(Date.now() + 15 * 86400000).toISOString()) : null;
    return clone(u);
  },

  async reissueCode(id: string): Promise<User> {
    await wait(300);
    const u = state.users.find((x) => x.id === id)!;
    let c: string;
    do {
      c = String(Math.floor(100000 + Math.random() * 900000));
    } while (state.users.some((x) => x.code === c));
    u.code = c;
    log(`Перевыпущен код для «${u.name}»`);
    return clone(u);
  },

  async setCode(id: string, code: string): Promise<User> {
    await wait(200);
    const u = state.users.find((x) => x.id === id)!;
    if (!/^\d{6}$/.test(code)) throw new Error('Код — 6 цифр.');
    if (state.users.some((x) => x.code === code && x.id !== id)) throw new Error('Такой код уже используется — выберите другой.');
    u.code = code;
    log(`Задан свой код для «${u.name}»`);
    return clone(u);
  },


  async deleteUser(id: string): Promise<Ok> {
    await wait(300);
    state.users = state.users.filter((u) => u.id !== id);
    state.devices = state.devices.filter((d) => d.userId !== id);
    return { ok: true };
  },

  async testServerConnection(_input: AddServerInput): Promise<TestServerConnectionResult> {
    await wait(1400);
    return {
      ok: true,
      audit: [
        { name: 'SSH-доступ', ok: true, note: 'root@… подключение успешно' },
        { name: 'ОС', ok: true, note: 'Ubuntu 24.04 LTS' },
        { name: 'Docker', ok: true, note: 'v27.1 установлен' },
        { name: 'Xray', ok: false, note: 'не установлен — будет установлен' },
        { name: 'AmneziaWG', ok: false, note: 'не установлен — будет установлен' },
        { name: 'UDP 51820', ok: true, note: 'порт свободен' },
      ],
    };
  },

  async addServer(input: AddServerInput): Promise<Server> {
    await wait(400);
    const s: Server = {
      id: nextId('s'), name: input.name, country: input.country ?? null, flagEmoji: input.flagEmoji ?? null, host: input.vpnHost || input.host,
      agent: 'online', endpointOk: true,
      protocols: input.components.filter((p): p is 'xray' | 'amneziawg' => p === 'xray' || p === 'amneziawg'),
      trafficGb: 0, users: 0, autoIssue: true, lastSyncAt: nowIso(), recommended: false,
      agentVersion: '1.0.0',
    };
    state.servers.push(s);
    log(`Добавлен сервер «${s.name}»`);
    return clone(s);
  },

  async editServer(id: string, input: EditServerInput): Promise<Server> {
    await wait(300);
    const s = state.servers.find((x) => x.id === id)!;
    if (input.name !== undefined) s.name = input.name;
    if (input.country !== undefined) s.country = input.country ?? null;
    if (input.flagEmoji !== undefined) s.flagEmoji = input.flagEmoji ?? null;
    if (input.vpnHost) s.host = input.vpnHost;
    if (input.components)
      s.protocols = input.components.filter(
        (p): p is 'xray' | 'amneziawg' => p === 'xray' || p === 'amneziawg',
      );
    log(`Изменён сервер «${s.name}»`);
    return clone(s);
  },

  async myIp() {
    return { ip: '203.0.113.7', source: 'request' as const };
  },
  async speedtestInstall(id: string, allow: string[] = [], port?: number) {
    await wait(600);
    const s = state.servers.find((x) => x.id === id)!;
    s.speedtest = { port: port ?? 3000, allow, installedAt: new Date().toISOString() };
    log(`Установлен тест скорости на «${s.name}»`);
    return { ok: true, server: clone(s) };
  },
  async speedtestSelf(id: string) {
    await wait(900);
    const s = state.servers.find((x) => x.id === id)!;
    const result = { at: new Date().toISOString(), downloadMbps: 9412.3, uploadMbps: 8877.1, pingMs: 1.4, server: 'Cloudflare CDG + Scaleway + OVH · 8 потоков', isp: 'адрес сервера 203.0.113.9', tool: 'cloudflare', url: null, cpuPct: 41, note: 'Cloudflare 5100 · Scaleway Paris 2800 · OVH 1512 Мбит/с; ответы cf:200,scw:206,ovh:206, отдача 200' };
    s.selfTests = [result, ...(s.selfTests ?? [])].slice(0, 10);
    log(`Самотест «${s.name}»: ↓ ${result.downloadMbps} ↑ ${result.uploadMbps} Мбит/с`);
    return { ok: true, result, server: clone(s) };
  },
  async speedtestAllow(id: string, allow: string[]) {
    await wait(300);
    const s = state.servers.find((x) => x.id === id)!;
    if (s.speedtest) s.speedtest = { ...s.speedtest, allow };
    return { ok: true, server: clone(s) };
  },
  async setSshGuard(id: string, spec: { bruteforce: boolean; allow: string[] }) {
    await wait(400);
    const s = state.servers.find((x) => x.id === id)!;
    const panelIp = '203.0.113.9';
    s.sshGuard = spec.bruteforce || spec.allow.length ? { ...spec, panelIp, appliedAt: new Date().toISOString() } : null;
    return { ok: true, panelIp, server: clone(s) };
  },
  async addRelay(id: string, viaServerId: string, userIds: string[] | null, look?: { name?: string; icon?: string | null }) {
    await wait(600);
    const s = state.servers.find((x) => x.id === id)!;
    const port = 2053 + (s.relays?.length ?? 0) * 30;
    s.relays = [
      ...(s.relays ?? []),
      { id: `r_${Math.random().toString(16).slice(2, 10)}`, viaServerId, port, enabled: true, userIds, name: look?.name || null, icon: look?.icon ?? null, createdAt: new Date().toISOString(), checkedAt: new Date().toISOString(), ok: true, error: null },
    ];
    return { ok: true, server: clone(s) };
  },
  async addEntries(id: string, input: AddEntriesInput) {
    await wait(700);
    const s = state.servers.find((x) => x.id === id)!;
    const lines = input.text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    const at = new Date().toISOString();
    const added = lines.map((line, i) => ({
      id: `r_${Math.random().toString(16).slice(2, 10)}`,
      kind: /^(vless|vmess|trojan|ss):\/\//i.test(line) ? ('link' as const) : ('proxy' as const),
      viaServerId: '',
      port: 0,
      url: line,
      label: (input.label && lines.length === 1 ? input.label : line.split(/[:@/]/).filter(Boolean)[1] ?? `вход ${i + 1}`).slice(0, 40),
      enabled: true,
      userIds: input.userIds,
      name: lines.length === 1 ? input.name || null : null,
      icon: input.icon ?? null,
      createdAt: at,
      checkedAt: at,
      ok: true,
      error: null,
      latencyMs: 80 + i * 20,
    }));
    s.relays = [...(s.relays ?? []), ...added];
    return { ok: true, server: clone(s), added: added.length, messages: added.map((r) => `«${r.label}»: работает (${r.latencyMs} мс)`) };
  },
  async orderRelays(id: string, ids: string[]) {
    await wait(150);
    const s = state.servers.find((x) => x.id === id)!;
    const byId = new Map((s.relays ?? []).map((r) => [r.id, r]));
    s.relays = ids.map((x) => byId.get(x)!).filter(Boolean);
    return { ok: true, server: clone(s) };
  },
  async setServerDefaultPath(id: string, path: string | null) {
    await wait(150);
    const s = state.servers.find((x) => x.id === id)!;
    s.defaultPath = path;
    return { ok: true, server: clone(s) };
  },
  async updateRelay(id: string, relayId: string, patch: { enabled?: boolean; userIds?: string[] | null; name?: string; icon?: string | null; label?: string }) {
    await wait(200);
    const s = state.servers.find((x) => x.id === id)!;
    s.relays = (s.relays ?? []).map((r) => (r.id === relayId ? { ...r, ...patch } : r));
    return { ok: true, server: clone(s) };
  },
  async removeRelay(id: string, relayId: string) {
    await wait(300);
    const s = state.servers.find((x) => x.id === id)!;
    s.relays = (s.relays ?? []).filter((r) => r.id !== relayId);
    return { ok: true, server: clone(s), warning: null };
  },
  async checkRelay(id: string, relayId: string) {
    await wait(500);
    const s = state.servers.find((x) => x.id === id)!;
    s.relays = (s.relays ?? []).map((r) => (r.id === relayId ? { ...r, ok: true, error: null, checkedAt: new Date().toISOString() } : r));
    return { ok: true, server: clone(s) };
  },
  async speedtestOpen(id: string) {
    await wait(300);
    const s = state.servers.find((x) => x.id === id)!;
    const ip = '203.0.113.7';
    if (s.speedtest && !s.speedtest.allow.includes(ip)) s.speedtest = { ...s.speedtest, allow: [...s.speedtest.allow, ip] };
    return { ok: true, url: `http://${s.host}:${s.speedtest?.port ?? 3000}/?Run`, ip, server: clone(s) };
  },
  async speedtestRemove(id: string) {
    await wait(300);
    const s = state.servers.find((x) => x.id === id)!;
    s.speedtest = null;
    return { ok: true, server: clone(s) };
  },

  async installServerProxies(id: string, types: { http: boolean; https: boolean; socks: boolean }) {
    await wait(600);
    const s = state.servers.find((x) => x.id === id)!;
    const set = new Set(s.protocols as string[]);
    if (types.http) set.add('http');
    if (types.https) set.add('https');
    if (types.socks) set.add('socks5');
    s.protocols = [...set] as Server['protocols'];
    const proxy = {
      user: 'novpn', pass: 'demo-pass-1234',
      httpPort: types.http || types.https ? 8080 : null,
      httpsPort: types.https ? 8443 : null,
      socksPort: types.socks ? 1080 : null,
      httpsHost: types.https ? s.host : null,
    };
    return { ok: true, proxy, server: clone(s) };
  },
  async getServerProxy(id: string) {
    await wait(150);
    const s = state.servers.find((x) => x.id === id)!;
    return { proxy: null, host: s.host };
  },
  async provisionServer(id: string, components: string[], _ports?: { portXray?: number; portAwg?: number }, _opts?: { migrate?: boolean; sshGuard?: { bruteforce: boolean; allow: string[] } }) {
    await wait(600);
    const s = state.servers.find((x) => x.id === id)!;
    s.protocols = components.filter((p) => ['xray', 'amneziawg', 'http', 'https', 'socks5'].includes(p)) as Server['protocols'];
    s.agent = 'online';
    s.endpointOk = true;
    return { ok: true, running: false };
  },
  async provisionStatus(_id: string) {
    await wait(150);
    return { state: 'done' as const, message: 'Установка завершена.', restored: false };
  },
  async verifyInstall(id: string) {
    await wait(300);
    const s = state.servers.find((x) => x.id === id);
    const r = { at: new Date().toISOString(), ok: true, summary: 'Xray ✓, AmneziaWG ✓', error: null, checks: [] };
    if (s) s.installCheck = r;
    return r;
  },
  async resyncDevices(_id: string) {
    await wait(400);
    return { ok: true, xray: 3, awg: 5 };
  },
  async dnsCheck(_id: string) {
    await wait(150);
    return { domain: 'demo.example.com', resolved: ['203.0.113.10'], boxIp: '203.0.113.10', match: true, domainIsIp: false };
  },
  async uninstallServer(id: string, _purgeKeys?: boolean): Promise<Ok> {
    await wait(500);
    const s = state.servers.find((x) => x.id === id)!;
    s.agent = 'never';
    s.endpointOk = false;
    s.protocols = [];
    return { ok: true };
  },

  async setServerAutoIssue(id: string, on: boolean): Promise<Server> {
    await wait(200);
    const s = state.servers.find((x) => x.id === id)!;
    s.autoIssue = on;
    return clone(s);
  },

  async deleteServer(id: string, purgeEndpoint?: boolean): Promise<Ok> {
    await wait(250);
    if (purgeEndpoint) {
      state.servers = state.servers.filter((s) => s.id !== id);
      state.devices = state.devices.filter((d) => d.serverId !== id);
    } else {
      const s = state.servers.find((x) => x.id === id);
      if (s) { s.detached = true; s.agent = 'never'; s.endpointOk = false; }
    }
    return { ok: true };
  },
  async getEndpointProfile(host: string) {
    await wait(150);
    const s = state.servers.find((x) => x.host === host);
    return {
      profile: { exists: !!s, ports: s?.ports ?? { xray: 443, awg: 51820, http: 8080, socks: 1080, https: 8443 }, legacyPorts: s?.legacyPorts ?? [], hasXrayKeys: !!s, hasAwgKeys: !!s, updatedAt: s ? new Date().toISOString() : null },
      config: (s as any)?._cfg ?? { xrayWhitelist: true, profiles: 'both' as const, smartDirection: 'match-vpn' as const, smartSource: 'autoroute' as const, whitelistDomains: undefined, lanAccess: false, fallbackTypes: null },
    };
  },
  async saveEndpointConfig(id: string, patch: any) {
    await wait(200);
    const s = state.servers.find((x) => x.id === id) as any;
    const cur = s?._cfg ?? { xrayWhitelist: true, profiles: 'both' as const, smartDirection: 'match-vpn' as const, smartSource: 'autoroute' as const, whitelistDomains: undefined, lanAccess: false, fallbackTypes: null };
    const next = { ...cur, ...patch };
    if (s) s._cfg = next;
    return { ok: true, config: next };
  },
  async changeServerPort(id: string, component: 'xray' | 'awg', port: number, keepLegacy: boolean) {
    await wait(400);
    const s = state.servers.find((x) => x.id === id);
    if (s) {
      s.ports = s.ports ?? { xray: 443, awg: 51820, http: 8080, socks: 1080, https: 8443 };
      const old = component === 'xray' ? s.ports.xray : s.ports.awg;
      if (keepLegacy && old !== port) { s.legacyPorts = [...(s.legacyPorts ?? []), { proto: component, port: old, target: port, since: new Date().toISOString() }]; }
      if (component === 'xray') s.ports.xray = port; else s.ports.awg = port;
      return { ok: true, oldPort: old, newPort: port, legacyKept: keepLegacy };
    }
    return { ok: true };
  },
  async disableLegacyPort(id: string, proto: 'xray' | 'awg', port: number): Promise<Ok> {
    await wait(200);
    const s = state.servers.find((x) => x.id === id);
    if (s) s.legacyPorts = (s.legacyPorts ?? []).filter((l) => !(l.proto === proto && l.port === port));
    return { ok: true };
  },
  async changeServerMask(id: string, sni: string, keepLegacy: boolean) {
    await wait(300);
    const s = state.servers.find((x) => x.id === id);
    if (s) {
      const old = s.realityMask?.sni ?? 'cdn.dodostatic.net';
      const legacy = (s.realityMask?.legacy ?? []).filter((m) => m.sni !== sni);
      if (keepLegacy && old !== sni && !legacy.some((m) => m.sni === old)) legacy.push({ sni: old, since: new Date().toISOString() });
      s.realityMask = { sni, legacy };
    }
    return { ok: true, sni, links: 0 };
  },
  async disableLegacyMask(id: string, sni: string): Promise<Ok> {
    await wait(200);
    const s = state.servers.find((x) => x.id === id);
    if (s?.realityMask) s.realityMask = { ...s.realityMask, legacy: s.realityMask.legacy.filter((m) => m.sni !== sni) };
    return { ok: true };
  },
  async hardenServerSsh(id: string, _privateKey: string) {
    await wait(500);
    const s = state.servers.find((x) => x.id === id);
    if (s) s.sshKeyAuth = true;
    return { ok: true, publicKey: 'ssh-ed25519 AAAA...demo novpn-panel' };
  },
  async generateSshKey(_label: string) {
    await wait(200);
    return {
      privateKey: '-----BEGIN OPENSSH PRIVATE KEY-----\nДЕМО-КЛЮЧ — В ДЕМО-РЕЖИМЕ НАСТОЯЩИЙ НЕ СОЗДАЁТСЯ\n-----END OPENSSH PRIVATE KEY-----\n',
      publicKey: 'ssh-ed25519 AAAA...demo novpn-demo',
    };
  },

  async saveTelegram(input: SaveTelegramInput): Promise<TelegramSettings> {
    await wait(350);
    const t = state.telegram;
    t.enabled = input.enabled;
    t.mode = input.mode;
    t.proxyOn = input.proxyOn;
    t.proxyType = input.proxyType;
    t.proxyHost = input.proxyHost;
    t.proxyPort = input.proxyPort;
    t.proxyLogin = input.proxyLogin;
    t.template = input.template;
    if (input.token) t.tokenMasked = `••••${input.token.slice(-4)}`;
    if (input.proxyPass) t.proxyPassSet = true;
    t.status = input.enabled ? (t.tokenMasked ? 'running' : 'stopped') : 'stopped';
    return clone(t);
  },

  async testTelegram(token: string): Promise<TestTelegramResult> {
    await wait(1100);
    if (!token || token.length < 10) return { ok: false, message: 'Токен не задан или слишком короткий.' };
    return { ok: true, message: 'Бот @novpn_helper_bot отвечает. Webhook доступен.' };
  },

  async saveApps(apps: AppClient[]): Promise<AppClient[]> {
    await wait(300);
    state.apps = clone(apps);
    return clone(state.apps);
  },

  async uploadAppFile(appId: string, platform: string, file: File): Promise<AppClient> {
    await wait(300);
    const app = state.apps.find((a) => a.id === appId)!;
    const entry = app.platforms.find((p) => p.platform === platform)!;
    entry.downloadName = file.name;
    entry.downloadSize = file.size;
    return clone(app);
  },
  async deleteAppFile(appId: string, platform: string): Promise<AppClient> {
    await wait(150);
    const app = state.apps.find((a) => a.id === appId)!;
    const entry = app.platforms.find((p) => p.platform === platform)!;
    entry.downloadName = null;
    entry.downloadSize = null;
    return clone(app);
  },

  async saveSettings(input: AppSettings): Promise<AppSettings> {
    await wait(300);
    state.settings = clone(input);
    return clone(state.settings);
  },
  async getStats(days: number) {
    await wait(200);
    // Синтетическая история для демо/скриншотов: НАКОПИТЕЛЬНЫЙ трафик (растёт быстрее в
    // пики) → на графике «за период» видны суточные пики; usedDevices — реальная
    // активность (осциллирует по времени суток).
    const now = Date.now();
    const points = Math.min(220, Math.max(24, days * 8));
    const stepMs = (days * 86400000) / points;
    const baseTotal = state.servers.reduce((s, v) => s + (v.trafficGb || 0), 0) || 600;
    const perStep = (baseTotal * 0.85) / points; // средний прирост за шаг
    const onlineServers = state.servers.filter((s) => s.agent === 'online').length;
    let cum = baseTotal * 0.35;
    const series = Array.from({ length: points }, (_, i) => {
      const t = now - (points - 1 - i) * stepMs;
      const dayFrac = ((t / 86400000) % 1 + 1) % 1; // время суток 0..1
      const daily = 0.5 + 0.5 * Math.sin(dayFrac * Math.PI * 2 - Math.PI / 2); // пик днём
      const wobble = 0.85 + 0.3 * Math.sin(i * 1.7); // лёгкая неравномерность
      cum += perStep * (0.35 + 1.4 * daily) * wobble;
      return {
        at: new Date(t).toISOString(),
        trafficGb: Math.round(cum * 10) / 10,
        activeUsers: Math.round(2 + 3 * daily),
        activeDevices: 6,
        usedDevices: Math.max(1, Math.round(1 + 5 * daily * wobble)),
        onlineServers,
        totalServers: state.servers.length,
      };
    });
    return { days, series };
  },
  async getTraffic(p: { from?: string; to?: string; serverId?: string | null; by?: 'hour' | 'day' }) {
    await wait(180);
    // Синтетика для демо: ряд по дням/часам + «кто израсходовал» из текущих устройств.
    const by = p.by ?? 'day';
    const to = p.to ?? new Date().toISOString().slice(0, 10);
    const from = p.from ?? new Date(Date.now() - 29 * 86400000).toISOString().slice(0, 10);
    const step = by === 'hour' ? 3600000 : 86400000;
    const n = Math.max(1, Math.round((Date.parse(to.slice(0, 10)) - Date.parse(from.slice(0, 10))) / step) + 1);
    const series = Array.from({ length: Math.min(n, 744) }, (_, i) => ({
      key: new Date(Date.parse(from.slice(0, 10)) + i * step).toISOString().slice(0, by === 'hour' ? 13 : 10),
      bytes: Math.round((8 + 26 * Math.abs(Math.sin(i * 1.3))) * (by === 'hour' ? 4e7 : 1e9)),
    }));
    const devs = state.devices.filter((d) => !p.serverId || d.serverId === p.serverId);
    const byUser = new Map<string, { userId: string | null; userName: string; bytes: number; devices: Array<{ deviceId: string; name: string; protocol: string; serverName: string; bytes: number }> }>();
    devs.forEach((d, i) => {
      const u = state.users.find((x) => x.id === d.userId);
      const key = d.userId ?? '—';
      const bytes = Math.round((1 + 9 * Math.abs(Math.sin(i * 2.1))) * 1e9);
      let e = byUser.get(key);
      if (!e) { e = { userId: d.userId ?? null, userName: u?.name ?? '(удалён)', bytes: 0, devices: [] }; byUser.set(key, e); }
      e.bytes += bytes;
      e.devices.push({ deviceId: d.id, name: d.name ?? '', protocol: d.protocol ?? '', serverName: state.servers.find((s) => s.id === d.serverId)?.name ?? '—', bytes });
    });
    return {
      from, to, by, serverId: p.serverId ?? null,
      since: from, keepDays: 30, series,
      who: [...byUser.values()].sort((a, b) => b.bytes - a.bytes),
    };
  },
  async getPanelUpdate() {
    await wait(150);
    return { current: '1.0.0', latest: '1.0.1', updateAvailable: true, hookConfigured: false, checkedAt: new Date().toISOString() };
  },
  async runPanelUpdate() {
    await wait(300);
    return { ok: true, status: 200, version: '1.0.0' };
  },
  async listAnnouncements() {
    await wait(100);
    return { announcements: mockAnnouncements };
  },
  async createAnnouncement(input: { text: string; audience: 'all' | 'android' | 'windows' | 'happ'; belowVersion?: string | null; update?: boolean; days?: number | null }) {
    await wait(150);
    const a = {
      id: `ann_${Date.now()}`, text: input.text, audience: input.audience, belowVersion: input.belowVersion ?? null, update: !!input.update,
      createdAt: new Date().toISOString(), expiresAt: input.days ? new Date(Date.now() + input.days * 86400000).toISOString() : null,
    };
    mockAnnouncements.unshift(a);
    return a;
  },
  async listGroups() {
    await wait(80);
    return { groups: mockGroupsList() };
  },
  async createGroup(name: string, rules?: GroupRules) {
    await wait(80);
    mockGroupRules.set(name, rules ?? {});
    return mockGroupsList().find((g) => g.name === name)!;
  },
  async saveGroup(name: string, patch: { rules?: GroupRules; newName?: string }) {
    await wait(80);
    const target = patch.newName && patch.newName !== name ? patch.newName : name;
    if (target !== name) {
      mockGroupRules.set(target, mockGroupRules.get(name) ?? {});
      mockGroupRules.delete(name);
      for (const u of state.users) if (u.category === name) u.category = target;
    }
    if (patch.rules) mockGroupRules.set(target, patch.rules);
    return mockGroupsList().find((g) => g.name === target)!;
  },
  async deleteGroup(name: string) {
    await wait(80);
    mockGroupRules.delete(name);
    return { ok: true };
  },
  async previewGroup(name: string, rules?: GroupRules, only?: GroupRuleKey[]) {
    await wait(80);
    const r = pickGroupRules(rules ?? mockGroupRules.get(name) ?? {}, only);
    return {
      people: state.users
        .filter((u) => u.category === name)
        .map((u) => ({ userId: u.id, name: u.name, changes: groupDiff(u, r).map((k) => GROUP_RULE_LABELS[k]), revokeConfigs: 0 })),
    };
  },
  async applyGroup(name: string, rules?: GroupRules, only?: GroupRuleKey[]) {
    await wait(120);
    const r = effectiveGroupRules(pickGroupRules(rules ?? mockGroupRules.get(name) ?? {}, only));
    if (rules) mockGroupRules.set(name, rules);
    let changed = 0;
    for (const u of state.users) {
      if (u.category !== name || !groupDiff(u, r).length) continue;
      Object.assign(u, r);
      changed += 1;
    }
    return { ok: true, changed, revoked: 0, failed: [], group: mockGroupsList().find((g) => g.name === name)! };
  },
  async deleteAnnouncement(id: string) {
    await wait(100);
    const i = mockAnnouncements.findIndex((a) => a.id === id);
    if (i >= 0) mockAnnouncements.splice(i, 1);
    return { ok: true };
  },
  async getUserClients(_id: string) {
    await wait(150);
    const now = Date.now();
    return {
      clients: [
        { app: 'NoVPN Android 0.2.15', ua: 'v2rayNG/1.9.5', hwid: 'a1b2c3', model: 'Xiaomi 2407FPN8EG', os: 'Android 16', firstSeen: new Date(now - 9 * 86400000).toISOString(), lastSeen: new Date(now - 4 * 60000).toISOString(), hits: 312 },
        { app: 'Happ 3.13.0', ua: 'Happ/3.13.0', hwid: 'f00d42', model: 'iPhone15,2', os: 'iOS 18.1', firstSeen: new Date(now - 30 * 86400000).toISOString(), lastSeen: new Date(now - 3 * 3600000).toISOString(), hits: 57 },
      ],
    };
  },
  async getUserAppDevices(_id: string) {
    await wait(120);
    return mockDevicesSummary();
  },
  async setUserAppDeviceState(_id: string, key: string, state: 'ok' | 'off') {
    await wait(120);
    const d = mockAppDevices.find((x) => x.key === key);
    if (d) { d.state = state; d.counted = state === 'ok'; }
    return { ok: true as const, summary: mockDevicesSummary() };
  },
  async forgetUserAppDevice(_id: string, key: string) {
    await wait(120);
    const i = mockAppDevices.findIndex((x) => x.key === key);
    if (i >= 0) mockAppDevices.splice(i, 1);
    return { ok: true as const, summary: mockDevicesSummary() };
  },
  async getMyAppDevices() {
    await wait(120);
    return mockDevicesSummary();
  },
  async setMyAppDeviceState(key: string, state: 'ok' | 'off') {
    return this.setUserAppDeviceState('', key, state);
  },
  async getUserDiag(_id: string) {
    await wait(150);
    const now = Date.now();
    return {
      entries: [
        { at: new Date(now - 2 * 60000).toISOString(), kind: 'reserve', text: 'Основной сервер не отвечал — переключился на резервный.', receivedAt: new Date(now - 90000).toISOString() },
        { at: new Date(now - 5 * 60000).toISOString(), kind: 'info', text: 'Проверка соединения: узел доступен, задержка 42 мс.', receivedAt: new Date(now - 4 * 60000).toISOString() },
      ],
    };
  },
  async getServerMetrics(id: string, hours: number) {
    await wait(160);
    // Синтетика: точка в минуту, как на проде; нагрузка дышит по времени суток.
    const n = Math.min(hours * 60, 24 * 60 * 30);
    const now = Date.now();
    const series = Array.from({ length: n }, (_, i) => {
      const t = now - (n - 1 - i) * 60000;
      const day = ((t / 86400000) % 1 + 1) % 1;
      const w = 0.5 + 0.5 * Math.sin(day * Math.PI * 2 - Math.PI / 2);
      return {
        at: new Date(t).toISOString(),
        cpuPct: Math.round((5 + 40 * w + 8 * Math.abs(Math.sin(i * 0.7))) * 10) / 10,
        memUsed: 0.9e9 + 1.4e9 * w, memTotal: 4e9,
        diskUsed: 11e9 + i * 1e3, diskTotal: 40e9,
        uptimeSec: 864000 + i * 60,
        netRxBps: Math.round(1e6 + 9e6 * w * Math.abs(Math.sin(i * 0.31))),
        netTxBps: Math.round(4e6 + 60e6 * w * Math.abs(Math.sin(i * 0.23))),
      };
    });
    const avg = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0);
    const summary = {
      samples: series.length,
      cpuAvg: Math.round(avg(series.map((p) => p.cpuPct)) * 10) / 10,
      cpuPeak: Math.max(0, ...series.map((p) => p.cpuPct)),
      memAvgPct: Math.round(avg(series.map((p) => (p.memUsed / p.memTotal) * 100)) * 10) / 10,
      avgRxBps: Math.round(avg(series.map((p) => p.netRxBps))),
      avgTxBps: Math.round(avg(series.map((p) => p.netTxBps))),
      peakRxBps: Math.max(0, ...series.map((p) => p.netRxBps)),
      peakTxBps: Math.max(0, ...series.map((p) => p.netTxBps)),
    };
    return { serverId: id, name: state.servers.find((s) => s.id === id)?.name ?? id, hours, series, summary };
  },
  async getHealth(hours = 24) {
    await wait(200);
    const servers = state.servers.map((s, i) => {
      const online = s.agent === 'online';
      return {
        id: s.id, name: s.name, country: s.country ?? null, online, lastSyncAt: s.lastSyncAt ?? null, endpointOk: s.endpointOk,
        uptime24h: online ? [99.9, 100, 98.7][i % 3]! : 41.2,
        uptime7d: online ? [99.6, 99.9, 97.4][i % 3]! : 63.5,
        lastChangeAt: s.lastSyncAt ?? null,
        load: online
          ? {
              at: new Date().toISOString(),
              cpuPct: [12.4, 38.1, 7.9][i % 3]!,
              memUsed: [1.2e9, 2.6e9, 0.9e9][i % 3]!,
              memTotal: 4e9,
              diskUsed: [11e9, 27e9, 6e9][i % 3]!,
              diskTotal: 40e9,
              uptimeSec: [864000, 172800, 43200][i % 3]!,
              net: { rxBps: 3.2e6, txBps: 41e6, avgRxBps: 2.1e6, avgTxBps: 19e6, peakRxBps: 12e6, peakTxBps: 118e6 },
              period: { hours, samples: hours * 60, cpuAvg: [9.8, 27.4, 5.1][i % 3]!, cpuPeak: [61, 93, 22][i % 3]!, memAvgPct: [28, 61, 21][i % 3]! },
            }
          : null,
      };
    });
    return { hours, servers };
  },

  // ── канал обновлений NoVPN Desktop (in-memory) ──
  async getDesktop() {
    await wait(120);
    return { current: DESKTOP_CUR, config: { ...DESKTOP_CFG }, versions: DESKTOP_VERSIONS };
  },
  async saveDesktopConfig(patch) {
    await wait(120);
    if (patch.mode) DESKTOP_CFG.mode = patch.mode;
    if (patch.pinnedVersion !== undefined) DESKTOP_CFG.pinnedVersion = patch.pinnedVersion;
    return { config: { ...DESKTOP_CFG }, applied: { ok: true, action: 'nochange', version: DESKTOP_CUR.version }, current: DESKTOP_CUR, versions: DESKTOP_VERSIONS };
  },
  async uploadDesktopRelease(_file: File) {
    await wait(300);
    return { ok: true, version: DESKTOP_CUR.version, current: DESKTOP_CUR, versions: DESKTOP_VERSIONS };
  },
  async checkDesktopUpdate() {
    await wait(200);
    return { ok: true, action: 'nochange', version: DESKTOP_CUR.version };
  },

  // ── умная маршрутизация (in-memory) ──
  async getRoutingFiles() {
    await wait(120);
    return { files: (['upstream', 'apps'] as const).map((n) => routingMeta(n)) };
  },
  async getRoutingFile(name) {
    await wait(120);
    return { ...routingMeta(name), content: ROUTING[name].content };
  },
  async saveRoutingFile(name, content) {
    await wait(150);
    const f = ROUTING[name];
    if (f.content === content) return { meta: routingMeta(name), changed: false };
    f.content = content;
    f.version += 1;
    f.updatedAt = new Date().toISOString();
    return { meta: routingMeta(name), changed: true };
  },
  async saveRoutingSource(name, patch) {
    await wait(120);
    const f = ROUTING[name];
    if (patch.mode !== undefined) f.mode = patch.mode;
    if (patch.sourceUrl !== undefined) f.sourceUrl = patch.sourceUrl;
    if (patch.autoSync !== undefined) f.autoSync = patch.autoSync;
    return { meta: routingMeta(name) };
  },
  async checkRoutingSource(name) {
    await wait(250);
    const f = ROUTING[name];
    f.lastCheckAt = new Date().toISOString();
    if (!f.sourceUrl) return { ok: false, changed: false, status: 'error' as const, reason: 'Не задан URL источника.', count: null, added: null, removed: null };
    return { ok: true, changed: false, status: 'nochange' as const, reason: 'Обновлений нет.', count: f.entryCount, added: 0, removed: 0 };
  },

  // ── AutoRoute (демо-данные) ──
  async getAutoRoute() {
    await wait(150);
    return {
      dataset: 'upstream',
      sources: AR_SOURCES.map((s) => ({ ...s })),
      builds: AR_BUILDS.map((b) => ({ ...b })),
      publishedVersion: AR_BUILDS.find((b) => b.published)?.version ?? null,
      publicUrl: 'https://demo.novpn/routing/upstream.json',
      dat: { geosite: 'https://demo.novpn/routing/autoroute/geosite.dat', geoip: 'https://demo.novpn/routing/autoroute/geoip.dat' },
      subscription: { rules: 11936, cap: 30000, truncated: false },
    };
  },
  async addAutoRouteSource(input) {
    await wait(200);
    const s = {
      id: `rs_${Math.random().toString(36).slice(2, 8)}`,
      dataset: 'upstream',
      title: input.title || input.url,
      url: input.url,
      format: input.format ?? ('auto' as const),
      resolvedFormat: null,
      action: input.action ?? ('vpn' as const),
      enabled: input.enabled !== false,
      priority: AR_SOURCES.length,
      lastCheckAt: null,
      lastOkAt: null,
      status: 'idle' as const,
      statusReason: '',
      ruleCount: null,
      stats: null,
    };
    AR_SOURCES.push(s);
    return { ...s };
  },
  async updateAutoRouteSource(id, patch) {
    await wait(150);
    const s = AR_SOURCES.find((x) => x.id === id);
    if (!s) throw new Error('Источник не найден.');
    Object.assign(s, patch);
    return { ...s };
  },
  async deleteAutoRouteSource(id) {
    await wait(150);
    const i = AR_SOURCES.findIndex((x) => x.id === id);
    if (i >= 0) AR_SOURCES.splice(i, 1);
    return { ok: true };
  },
  async reorderAutoRouteSources(ids) {
    await wait(120);
    AR_SOURCES.sort((a, b) => ids.indexOf(a.id) - ids.indexOf(b.id));
    AR_SOURCES.forEach((s, i) => (s.priority = i));
    return { sources: AR_SOURCES.map((s) => ({ ...s })) };
  },
  async checkAutoRouteSource(id) {
    await wait(400);
    const s = AR_SOURCES.find((x) => x.id === id);
    if (!s) throw new Error('Источник не найден.');
    s.lastCheckAt = new Date().toISOString();
    s.lastOkAt = s.lastCheckAt;
    s.status = 'ok';
    s.statusReason = '';
    s.ruleCount = s.ruleCount ?? 1200;
    return { ok: true, reason: 'Обновлено.', count: s.ruleCount, source: { ...s } };
  },
  async buildAutoRoute() {
    await wait(600);
    const version = (AR_BUILDS[0]?.version ?? 0) + 1;
    AR_BUILDS.forEach((b) => (b.published = false));
    const build = {
      version,
      builtAt: new Date().toISOString(),
      sha256: Math.random().toString(16).slice(2).padEnd(64, '0'),
      domains: 12480,
      ips: 640,
      added: 412,
      removed: 38,
      conflicts: 7,
      sourcesChanged: AR_SOURCES.filter((s) => s.enabled).length,
      sources: AR_SOURCES.filter((s) => s.enabled).map((s) => ({
        sourceId: s.id,
        title: s.title,
        rules: s.ruleCount ?? 0,
        won: s.ruleCount ?? 0,
        conflicts: 0,
      })),
      published: true,
    };
    AR_BUILDS.unshift(build);
    return { ok: true, reason: `Собрано ${build.domains + build.ips} правил.`, build, conflicts: [] };
  },
  async rollbackAutoRoute(version) {
    await wait(300);
    AR_BUILDS.forEach((b) => (b.published = b.version === version));
    return { ok: true, reason: `Опубликована версия v${version}.` };
  },
  async searchAutoRoute(q) {
    await wait(120);
    const hits = q.trim()
      ? [{ kind: 'domain' as const, value: q.trim().toLowerCase(), action: 'vpn' as const, sourceId: 'rs_refilter', sourceTitle: 'Re:filter', priority: 0 }]
      : [];
    return { query: q, hits };
  },

  // ── резервная маршрутизация (in-memory) ──
  async getBackup() {
    await wait(150);
    return {
      shared: BACKUP_SUBS.filter((s) => s.ownerUserId === null).map((s) => ({ ...s })),
      personal: BACKUP_SUBS.filter((s) => s.ownerUserId !== null).map((s) => ({ ...s })),
    };
  },
  async addBackup(body) {
    await wait(250);
    const now = nowIso();
    const sub: import('@novpn/shared').BackupSubscription = {
      id: nextId('bk'), ownerUserId: null, title: body.title || body.url, url: body.url,
      userAgent: body.userAgent?.trim() ? body.userAgent.trim() : null,
      hwid: body.hwid?.trim() ? body.hwid.trim() : null,
      enabled: body.enabled !== false,
      kind: body.kind === 'outage' || body.kind === 'both' ? body.kind : 'whitelist',
      sort: Number(body.sort) || 0,
      availableFor: body.availableFor === 'priority' ? 'priority' : 'all',
      limitGb: body.limitGb == null ? null : Number(body.limitGb) || null,
      provider: { upload: null, download: null, total: null, expire: null },
      format: null, serverCount: 0, lastFetchedAt: null, lastError: null,
      internalBytes: 0, createdAt: now, updatedAt: now,
    };
    BACKUP_SUBS.unshift(sub);
    BACKUP_SERVERS[sub.id] = [];
    log(`Добавлена резервная подписка «${sub.title}»`);
    return { ...sub };
  },
  async updateBackup(id, body) {
    await wait(200);
    const s = BACKUP_SUBS.find((x) => x.id === id);
    if (!s) throw new Error('Подписка не найдена.');
    if (body.title !== undefined) s.title = body.title;
    if (body.url !== undefined) s.url = body.url;
    if (body.userAgent !== undefined) s.userAgent = body.userAgent?.trim() ? body.userAgent.trim() : null;
    if (body.hwid !== undefined) s.hwid = body.hwid?.trim() ? body.hwid.trim() : null;
    if (body.enabled !== undefined) s.enabled = body.enabled;
    s.updatedAt = nowIso();
    return { ...s };
  },
  async refreshBackup(id) {
    await wait(500);
    const s = BACKUP_SUBS.find((x) => x.id === id);
    if (!s) throw new Error('Подписка не найдена.');
    // Демо-фетч: заполняем состав и статистику провайдера правдоподобными числами.
    const servers: import('@novpn/shared').BackupServer[] = [
      { id: `${id}-1`, subscriptionId: id, name: 'Reserve NL', host: 'nl.reserve.example', port: 443, protocol: 'vless', enabled: true },
      { id: `${id}-2`, subscriptionId: id, name: 'Reserve DE', host: 'de.reserve.example', port: 8443, protocol: 'trojan', enabled: true },
    ];
    BACKUP_SERVERS[id] = servers;
    s.serverCount = servers.length;
    s.format = 'base64';
    s.lastFetchedAt = nowIso();
    s.lastError = null;
    s.provider = { upload: 12e9, download: 88e9, total: 500e9, expire: Math.floor(Date.now() / 1000) + 45 * 86400 };
    s.internalBytes = Math.round(9e9 + Math.random() * 30e9);
    return { ...s };
  },
  async deleteBackup(id): Promise<Ok> {
    await wait(200);
    const i = BACKUP_SUBS.findIndex((x) => x.id === id);
    if (i >= 0) BACKUP_SUBS.splice(i, 1);
    delete BACKUP_SERVERS[id];
    return { ok: true };
  },
  async getBackupServers(id) {
    await wait(180);
    const s = BACKUP_SUBS.find((x) => x.id === id);
    if (!s) throw new Error('Подписка не найдена.');
    const servers = (BACKUP_SERVERS[id] ?? []).map((x) => ({ ...x }));
    // Разбивка нашего расхода по людям: берём приоритетных пользователей демо-данных.
    const usage = state.users
      .filter((u) => u.priorityAccess)
      .map((u, i) => ({ userId: u.id, name: u.name, bytes: Math.round((2 + 5 * ((i % 3) + 1)) * 1e9) }));
    return { subscription: { ...s }, servers, usage };
  },
};

// Демо-состояние канала обновлений десктопа.
const DESKTOP_CUR = {
  version: '0.2.5',
  url: 'https://vpn.appswire.ru/desktop/novpn.exe',
  sha256: '67955377d0c49f7e432fb8bc3c04f0a8769f5730c40a4c745e7ba8e1dca9b609',
  signature: 'ny+P2M…',
  sizeBytes: 16185753,
  notes: 'Новая иконка; смена папки установки не ломает запуск; свой DNS.',
  releasedAt: '2026-08-20',
};
const DESKTOP_VERSIONS = [{ version: '0.2.5', sizeBytes: 16185753 }];
const DESKTOP_CFG: { mode: 'auto' | 'pin' | 'manual'; pinnedVersion: string | null } = { mode: 'auto', pinnedVersion: null };

// Демо-состояние трёх файлов для mock-режима.
const ROUTING: Record<'upstream' | 'apps', {
  content: string; version: number; updatedAt: string; mode: 'local' | 'mirror'; sourceUrl: string;
  autoSync: boolean; lastCheckAt: string | null; lastOkAt: string | null; entryCount: number | null;
}> = {
  upstream: { content: '{\n  "items": []\n}', version: 1, updatedAt: new Date().toISOString(), mode: 'local', sourceUrl: '', autoSync: false, lastCheckAt: null, lastOkAt: null, entryCount: 0 },
  apps: { content: '{\n  "items": []\n}', version: 1, updatedAt: new Date().toISOString(), mode: 'local', sourceUrl: '', autoSync: false, lastCheckAt: null, lastOkAt: null, entryCount: 0 },
};

// Демо-состояние AutoRoute: пара источников и история сборок — чтобы экран было
// видно в mock-режиме без бэкенда.
const AR_SOURCES: import('@novpn/shared').AutoRouteSource[] = [
  {
    id: 'rs_refilter', dataset: 'upstream', title: 'Re:filter', url: 'https://community.antifilter.download/list/domains.lst',
    format: 'auto', resolvedFormat: 'lst', action: 'vpn', enabled: true, priority: 0,
    lastCheckAt: new Date(Date.now() - 36e5).toISOString(), lastOkAt: new Date(Date.now() - 36e5).toISOString(),
    status: 'ok', statusReason: '', ruleCount: 11840, stats: { format: 'lst', lines: 12100, valid: 11900, skipped: 200, dups: 60 },
  },
  {
    id: 'rs_v2fly_ai', dataset: 'upstream', title: 'V2Fly OpenAI', url: 'https://raw.githubusercontent.com/v2fly/domain-list-community/master/data/openai',
    format: 'auto', resolvedFormat: 'txt', action: 'vpn', enabled: true, priority: 1,
    lastCheckAt: new Date(Date.now() - 72e5).toISOString(), lastOkAt: new Date(Date.now() - 72e5).toISOString(),
    status: 'ok', statusReason: '', ruleCount: 96, stats: { format: 'txt', lines: 120, valid: 100, skipped: 20, dups: 4 },
  },
];
const AR_BUILDS: import('@novpn/shared').AutoRouteBuild[] = [
  {
    version: 3, builtAt: new Date(Date.now() - 36e5).toISOString(), sha256: 'a1b2c3'.padEnd(64, '0'),
    domains: 11900, ips: 36, added: 412, removed: 38, conflicts: 7, sourcesChanged: 2,
    sources: [
      { sourceId: 'rs_refilter', title: 'Re:filter', rules: 11840, won: 11840, conflicts: 0 },
      { sourceId: 'rs_v2fly_ai', title: 'V2Fly OpenAI', rules: 96, won: 89, conflicts: 7 },
    ],
    published: true,
  },
];
// Демо-состояние резервной маршрутизации: один общий пул и одна личная подписка —
// чтобы экран было видно в mock-режиме без бэкенда.
const BACKUP_SUBS: import('@novpn/shared').BackupSubscription[] = [
  {
    id: 'bk_shared_1', ownerUserId: null, title: 'Аварийный пул (сборный)',
    url: 'https://sub.reserve.example/abcd1234', userAgent: 'v2rayNG/1.9.5', hwid: null, enabled: true,
    kind: 'whitelist', sort: 0, availableFor: 'all', limitGb: null,
    provider: { upload: 12e9, download: 88e9, total: 500e9, expire: Math.floor(Date.now() / 1000) + 45 * 86400 },
    format: 'base64', serverCount: 2, lastFetchedAt: new Date(Date.now() - 36e5).toISOString(), lastError: null,
    internalBytes: 21e9, createdAt: new Date(Date.now() - 20 * 86400000).toISOString(), updatedAt: new Date(Date.now() - 36e5).toISOString(),
  },
  {
    id: 'bk_personal_1', ownerUserId: 'u3', title: 'Личный резерв офиса',
    url: 'https://sub.other.example/office-xyz', userAgent: null, hwid: 'HWID-OFFICE-01', enabled: true,
    kind: 'outage', sort: 0, availableFor: 'all', limitGb: 10,
    provider: { upload: 3e9, download: 40e9, total: null, expire: null },
    format: 'base64', serverCount: 1, lastFetchedAt: new Date(Date.now() - 72e5).toISOString(), lastError: null,
    internalBytes: 6e9, createdAt: new Date(Date.now() - 8 * 86400000).toISOString(), updatedAt: new Date(Date.now() - 72e5).toISOString(),
  },
];
const BACKUP_SERVERS: Record<string, import('@novpn/shared').BackupServer[]> = {
  bk_shared_1: [
    { id: 'bk_shared_1-1', subscriptionId: 'bk_shared_1', name: 'Reserve NL', host: 'nl.reserve.example', port: 443, protocol: 'vless', enabled: true },
    { id: 'bk_shared_1-2', subscriptionId: 'bk_shared_1', name: 'Reserve DE', host: 'de.reserve.example', port: 8443, protocol: 'trojan', enabled: true },
  ],
  bk_personal_1: [
    { id: 'bk_personal_1-1', subscriptionId: 'bk_personal_1', name: 'Office reserve', host: 'x.other.example', port: 443, protocol: 'vless', enabled: true },
  ],
};

function mockFormat(url: string): 'json' | 'lst' | 'txt' | 'srs' {
  const ext = (url.split(/[?#]/)[0] ?? '').toLowerCase().match(/\.([a-z0-9]+)$/)?.[1];
  return ext === 'lst' || ext === 'txt' || ext === 'srs' ? ext : 'json';
}
function routingMeta(name: 'upstream' | 'apps') {
  const f = ROUTING[name];
  return {
    name, version: f.version, updatedAt: f.updatedAt,
    size: new TextEncoder().encode(f.content).length, valid: true,
    rootType: 'object' as const, entryCount: f.entryCount,
    mode: f.mode, sourceUrl: f.sourceUrl, sourceFormat: mockFormat(f.sourceUrl), autoSync: f.autoSync, intervalHours: 1,
    lastCheckAt: f.lastCheckAt, lastOkAt: f.lastOkAt, status: 'idle' as const, statusReason: '',
    lastAdded: null, lastRemoved: null, sourceStats: null,
  };
}

/** Объявления в приложениях для демо-режима. */
const mockAnnouncements: Array<{ id: string; text: string; audience: 'all' | 'android' | 'windows' | 'happ'; belowVersion: string | null; update: boolean; createdAt: string; expiresAt: string | null }> = [];

// ── группы (мок): правила в памяти, участники — по категории людей ──
const mockGroupRules = new Map<string, GroupRules>();
function mockGroupsList(): UserGroup[] {
  const names = new Set<string>([...mockGroupRules.keys(), ...state.users.map((u) => u.category ?? '').filter(Boolean)]);
  return [...names].map((name) => ({ name, rules: mockGroupRules.get(name) ?? {}, members: state.users.filter((u) => u.category === name).length }));
}
