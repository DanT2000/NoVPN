// HTTP-адаптер: реальный API. Реализует тот же ApiClient, что и mock.
// Пути соответствуют роутам backend (apps/manager). Переключение — в ../index.ts.

import type {
  AppClient,
  AppSettings,
  SubClient,
  UserDevicesSummary,
  Announcement,
  AnnouncementInput,
  BootstrapData,
  CheckCodeResult,
  Device,
  IssueDeviceRequest,
  IssueDeviceResult,
  ProxyAccount,
  PublicBootstrapData,
  AdminRotateSubscriptionResult,
  RotateSubscriptionResult,
  RoutingCheckResult,
  RoutingFileFull,
  RoutingFileMeta,
  Server,
  TelegramSettings,
  TestServerConnectionResult,
  TestTelegramResult,
  User,
  ServerSelfTest,
  GroupRules,
  GroupRuleKey,
  UserGroup,
  GroupApplyPreview,
} from '@novpn/shared';
import type {
  AddEntriesInput,
  AddServerInput,
  ApiClient,
  CreateUserInput,
  DesktopChannelConfig,
  DesktopManifest,
  DesktopMirrorResult,
  DesktopStatus,
  DesktopVersionInfo,
  EditServerInput,
  Ok,
  SaveTelegramInput,
  ServerHealth,
  ServerProxyConfig,
  StatsPoint,
  TrafficBreakdown,
  PanelUpdateState,
  ServerMetricPoint,
  ServerLoadSummary,
  UpdateUserPatch,
} from '../types';

const BASE = (import.meta.env.VITE_API_BASE_URL ?? '').replace(/\/$/, '');

async function req<T>(method: string, path: string, body?: unknown): Promise<T> {
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers: { 'Content-Type': 'application/json' },
    credentials: 'include',
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  // Тело может оказаться НЕ JSON: 502/504 от шлюза (nginx/Cloudflare) отдают HTML,
  // ответ мог обрезаться. Голый JSON.parse тогда бросил бы «Unexpected token <»
  // ещё до обработки статуса — и понятная «Ошибка 5xx» с мягким разлогином на 401
  // не сработали бы. Разбираем осторожно: не-JSON → data=null, дальше по статусу.
  let data: unknown = null;
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = null;
    }
  }
  const asObj = (data && typeof data === 'object' ? (data as Record<string, unknown>) : null);
  if (!res.ok) {
    // Протухла админ-сессия → не показываем «дохлую» ошибку, а мягко разлогиниваем
    // (AppStore ловит событие и показывает экран входа).
    if (res.status === 401 && typeof window !== 'undefined' && (path.startsWith('/api/admin') || path === '/api/bootstrap')) {
      window.dispatchEvent(new Event('novpn:auth-expired'));
    }
    const err = asObj?.error;
    const nested = err && typeof err === 'object' ? (err as Record<string, unknown>).message : undefined;
    const flat = asObj?.message;
    const message =
      (typeof nested === 'string' && nested) || (typeof flat === 'string' && flat) || `Ошибка ${res.status}`;
    throw new Error(message);
  }
  return data as T;
}

export const httpApi: ApiClient = {
  getInitialData: () => req<BootstrapData>('GET', '/api/bootstrap'),
  getPublicData: () => req<PublicBootstrapData>('GET', '/api/public/bootstrap'),

  checkCode: (code) => req<CheckCodeResult>('POST', '/api/public/check-code', { code }),
  tokenLogin: (token) => req<CheckCodeResult>('POST', '/api/public/token-login', { token }),
  publicLogout: () => req<Ok>('POST', '/api/public/logout'),
  issueDevice: (r: IssueDeviceRequest) => req<IssueDeviceResult>('POST', '/api/public/devices', r),
  reissueDevice: (id) => req<IssueDeviceResult>('POST', `/api/public/devices/${id}/reissue`),
  revokeDevice: (id) => req<Ok>('POST', `/api/public/devices/${id}/revoke`),
  deleteDevice: (id) => req<{ ok: boolean; pending?: boolean; message?: string }>('DELETE', `/api/public/devices/${id}`),
  renameDevice: (id, name) => req<Device>('POST', `/api/public/devices/${id}/rename`, { name }),
  cleanupDevices: (ids) => req<{ deleted: number; kept?: number; keptIds?: string[] }>('POST', '/api/public/devices/cleanup', { ids }),

  adminLogin: (password) => req<{ ok: boolean; mustChangePassword?: boolean }>('POST', '/api/admin/login', { password }),
  adminLogout: () => req<Ok>('POST', '/api/admin/logout'),
  changeAdminPassword: (current, next) => req<Ok>('POST', '/api/admin/password', { current, next }),
  restartPanel: () => req<Ok>('POST', '/api/admin/restart'),
  broadcast: (text) => req<{ total: number; sent: number; failed: number }>('POST', '/api/admin/broadcast', { text }),
  rotateSubscription: () => req<RotateSubscriptionResult>('POST', '/api/public/rotate-subscription'),
  issueProxy: (serverId, userId) => req<ProxyAccount>('POST', '/api/public/proxy', { serverId, userId }),
  revokeProxyAccount: (id) => req<Ok>('POST', `/api/public/proxy/${id}/revoke`),

  exportBackup: async (password) => {
    const res = await fetch(`${BASE}/api/admin/backup/export`, {
      method: 'POST', credentials: 'include',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password }),
    });
    if (!res.ok) {
      const t = await res.text();
      let msg = `Ошибка ${res.status}`;
      try { msg = JSON.parse(t).error?.message || msg; } catch {}
      throw new Error(msg);
    }
    return res.blob();
  },
  restoreBackup: (fileBase64, password) =>
    req<{ ok: boolean; users: number }>('POST', '/api/admin/backup/restore', { file: fileBase64, password }),

  createUser: (input: CreateUserInput) => req<User>('POST', '/api/admin/users', input),
  updateUser: (id, patch: UpdateUserPatch) => req<User>('PATCH', `/api/admin/users/${id}`, patch),
  extendUser: (id, days) => req<User>('POST', `/api/admin/users/${id}/extend`, { days }),
  setUserActive: (id, active) => req<User>('POST', `/api/admin/users/${id}/active`, { active }),
  reissueCode: (id) => req<User>('POST', `/api/admin/users/${id}/reissue-code`),
  setCode: (id, code) => req<User>('POST', `/api/admin/users/${id}/code`, { code }),
  reissueLink: (id) => req<User>('POST', `/api/admin/users/${id}/reissue-link`),
  rotateUserSubscription: (id) => req<AdminRotateSubscriptionResult>('POST', `/api/admin/users/${id}/rotate-subscription`),
  setCodeLogin: (id, enabled, forever) => req<User>('POST', `/api/admin/users/${id}/code-login`, { enabled, forever: !!forever }),
  deleteUser: (id) => req<Ok>('DELETE', `/api/admin/users/${id}`),
  getUserDiag: (id) => req<{ entries: Array<{ at: string; kind: string; text: string; receivedAt: string }> }>('GET', `/api/admin/users/${id}/diag`),
  getUserClients: (id) => req<{ clients: SubClient[] }>('GET', `/api/admin/users/${id}/clients`),
  getUserAppDevices: (id) => req<UserDevicesSummary>('GET', `/api/admin/users/${id}/app-devices`),
  setUserAppDeviceState: (id, key, state) =>
    req<{ ok: true; summary: UserDevicesSummary }>('POST', `/api/admin/users/${id}/app-devices/state`, { key, state }),
  forgetUserAppDevice: (id, key) =>
    req<{ ok: true; summary: UserDevicesSummary }>('DELETE', `/api/admin/users/${id}/app-devices?key=${encodeURIComponent(key)}`),
  getMyAppDevices: () => req<UserDevicesSummary>('GET', '/api/public/app-devices'),
  setMyAppDeviceState: (key, state) => req<{ ok: true; summary: UserDevicesSummary }>('POST', '/api/public/app-devices/state', { key, state }),
  listAnnouncements: () => req<{ announcements: Announcement[] }>('GET', '/api/admin/announcements'),
  createAnnouncement: (input: AnnouncementInput) => req<Announcement>('POST', '/api/admin/announcements', input),
  deleteAnnouncement: (id) => req<{ ok: boolean }>('DELETE', `/api/admin/announcements/${id}`),
  listGroups: () => req<{ groups: UserGroup[] }>('GET', '/api/admin/groups'),
  createGroup: (name: string, rules?: GroupRules) => req<UserGroup>('POST', '/api/admin/groups', { name, rules }),
  saveGroup: (name: string, patch: { rules?: GroupRules; newName?: string }) => req<UserGroup>('PUT', `/api/admin/groups/${encodeURIComponent(name)}`, patch),
  deleteGroup: (name: string) => req<{ ok: boolean }>('DELETE', `/api/admin/groups/${encodeURIComponent(name)}`),
  previewGroup: (name: string, rules?: GroupRules, only?: GroupRuleKey[]) => req<GroupApplyPreview>('POST', `/api/admin/groups/${encodeURIComponent(name)}/preview`, { rules, only }),
  applyGroup: (name: string, rules?: GroupRules, only?: GroupRuleKey[]) =>
    req<{ ok: boolean; changed: number; revoked: number; failed: string[]; group: UserGroup }>('POST', `/api/admin/groups/${encodeURIComponent(name)}/apply`, { rules, only }),

  testServerConnection: (input: AddServerInput) =>
    req<TestServerConnectionResult>('POST', '/api/admin/servers/test-ssh', input),
  addServer: (input: AddServerInput) => req<Server>('POST', '/api/admin/servers', input),
  editServer: (id: string, input: EditServerInput) => req<Server>('PATCH', `/api/admin/servers/${id}`, input),
  installServerProxies: (id: string, types: { http: boolean; https: boolean; socks: boolean }) =>
    req<{ ok: boolean; proxy: ServerProxyConfig; server: Server; warning?: string }>('POST', `/api/admin/servers/${id}/install-proxies`, types),
  speedtestInstall: (id: string, allow?: string[], port?: number) =>
    req<{ ok: boolean; server: Server }>('POST', `/api/admin/servers/${id}/speedtest/install`, { allow: allow ?? [], port: port ?? null }),
  speedtestSelf: (id: string) =>
    req<{ ok: boolean; result: ServerSelfTest; server: Server }>('POST', `/api/admin/servers/${id}/speedtest/self`, {}),
  speedtestAllow: (id: string, allow: string[]) =>
    req<{ ok: boolean; server: Server }>('PUT', `/api/admin/servers/${id}/speedtest/allow`, { allow }),
  speedtestOpen: (id: string) =>
    req<{ ok: boolean; url: string; ip: string; server: Server }>('POST', `/api/admin/servers/${id}/speedtest/open`, {}),
  speedtestRemove: (id: string) => req<{ ok: boolean; server: Server }>('POST', `/api/admin/servers/${id}/speedtest/remove`, {}),
  setSshGuard: (id: string, spec: { bruteforce: boolean; allow: string[] }) =>
    req<{ ok: boolean; panelIp: string | null; server: Server }>('PUT', `/api/admin/servers/${id}/ssh-guard`, spec),
  addRelay: (id: string, viaServerId: string, userIds: string[] | null, look?: { name?: string; icon?: string | null }) =>
    req<{ ok: boolean; server: Server }>('POST', `/api/admin/servers/${id}/relays`, { viaServerId, userIds, ...(look ?? {}) }),
  updateRelay: (id: string, relayId: string, patch: { enabled?: boolean; userIds?: string[] | null; name?: string; icon?: string | null; label?: string }) =>
    req<{ ok: boolean; server: Server }>('PUT', `/api/admin/servers/${id}/relays/${encodeURIComponent(relayId)}`, patch),
  addEntries: (id: string, input: AddEntriesInput) =>
    req<{ ok: boolean; server: Server; added: number; messages: string[] }>('POST', `/api/admin/servers/${id}/entries`, input),
  orderRelays: (id: string, ids: string[]) => req<{ ok: boolean; server: Server }>('PUT', `/api/admin/servers/${id}/relays-order`, { ids }),
  setServerDefaultPath: (id: string, path: string | null) => req<{ ok: boolean; server: Server }>('PUT', `/api/admin/servers/${id}/default-path`, { path }),
  removeRelay: (id: string, relayId: string) =>
    req<{ ok: boolean; server: Server; warning: string | null }>('DELETE', `/api/admin/servers/${id}/relays/${encodeURIComponent(relayId)}`),
  checkRelay: (id: string, relayId: string) =>
    req<{ ok: boolean; server: Server }>('POST', `/api/admin/servers/${id}/relays/${encodeURIComponent(relayId)}/check`, {}),
  myIp: (serverId?: string) =>
    req<{ ip: string | null; source: 'request' | 'server' | null }>('GET', `/api/admin/my-ip${serverId ? `?server=${encodeURIComponent(serverId)}` : ''}`),
  getServerProxy: (id: string) => req<{ proxy: ServerProxyConfig | null; host: string }>('GET', `/api/admin/servers/${id}/proxy`),
  provisionServer: (id: string, components: string[], ports?: { portXray?: number; portAwg?: number }, opts?: { migrate?: boolean; ssh?: { host: string; port: number; user: string; secret: string }; sshGuard?: { bruteforce: boolean; allow: string[] } }) =>
    req<{ ok: boolean; running: boolean }>('POST', `/api/admin/servers/${id}/provision`, { components, ...ports, ...(opts?.migrate ? { migrate: true } : {}), ...(opts?.ssh ? { ssh: opts.ssh } : {}), ...(opts?.sshGuard ? { sshGuard: opts.sshGuard } : {}) }),
  provisionStatus: (id: string) =>
    req<{ state: 'idle' | 'running' | 'done' | 'error'; message: string; restored?: boolean }>('GET', `/api/admin/servers/${id}/provision-status`),
  verifyInstall: (id: string) => req<import('@novpn/shared').InstallCheckResult>('POST', `/api/admin/servers/${id}/verify-install`),
  resyncDevices: (id: string) =>
    req<{ ok: boolean; xray: number; awg: number; message?: string }>('POST', `/api/admin/servers/${id}/resync-devices`),
  dnsCheck: (id: string) =>
    req<{ domain: string; resolved: string[]; boxIp: string | null; match: boolean; domainIsIp: boolean }>('GET', `/api/admin/servers/${id}/dns-check`),
  uninstallServer: (id: string, purgeKeys?: boolean) => req<Ok>('POST', `/api/admin/servers/${id}/uninstall`, { purgeKeys: !!purgeKeys }),
  setServerAutoIssue: (id, on) => req<Server>('POST', `/api/admin/servers/${id}/auto-issue`, { on }),
  deleteServer: (id, purgeEndpoint?: boolean) => req<Ok>('DELETE', `/api/admin/servers/${id}`, { purgeEndpoint: !!purgeEndpoint }),
  getEndpointProfile: (host: string) => req<{ profile: import('../types').EndpointProfileView; config: import('../types').EndpointConfigView }>('GET', `/api/admin/endpoint-profile?host=${encodeURIComponent(host)}`),
  saveEndpointConfig: (id: string, patch) => req<{ ok: boolean; config: import('../types').EndpointConfigView }>('PUT', `/api/admin/servers/${id}/endpoint-config`, patch),
  changeServerPort: (id, component, port, keepLegacy) => req<{ ok: boolean; oldPort?: number; newPort?: number; legacyKept?: boolean }>('POST', `/api/admin/servers/${id}/change-port`, { component, port, keepLegacy }),
  disableLegacyPort: (id, proto, port) => req<Ok>('POST', `/api/admin/servers/${id}/disable-legacy`, { proto, port }),
  changeServerMask: (id, sni, keepLegacy) => req<{ ok: boolean; unchanged?: boolean; sni: string; links?: number }>('POST', `/api/admin/servers/${id}/mask`, { sni, keepLegacy }),
  disableLegacyMask: (id, sni) => req<Ok>('POST', `/api/admin/servers/${id}/mask/disable-legacy`, { sni }),
  hardenServerSsh: (id, privateKey) => req<{ ok: boolean; publicKey?: string }>('POST', `/api/admin/servers/${id}/harden-ssh`, { privateKey }),
  generateSshKey: (label) => req<{ privateKey: string; publicKey: string }>('POST', '/api/admin/ssh-keygen', { label }),

  saveTelegram: (input: SaveTelegramInput) => req<TelegramSettings>('PUT', '/api/admin/telegram', input),
  testTelegram: (token) => req<TestTelegramResult>('POST', '/api/admin/telegram/test', { token }),

  saveApps: (apps: AppClient[]) => req<AppClient[]>('PUT', '/api/admin/apps', { apps }),
  uploadAppFile: async (appId, platform, file) => {
    // Стримим файл как есть (octet-stream) — без base64, без лимита памяти/размера.
    const res = await fetch(`${BASE}/api/admin/apps/${appId}/${encodeURIComponent(platform)}/file?name=${encodeURIComponent(file.name)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/octet-stream' },
      credentials: 'include',
      body: file,
    });
    const text = await res.text();
    const data = text ? JSON.parse(text) : null;
    if (!res.ok) throw new Error((data && (data.error?.message || data.message)) || `Ошибка ${res.status}`);
    return data as AppClient;
  },
  deleteAppFile: (appId, platform) => req<AppClient>('DELETE', `/api/admin/apps/${appId}/${encodeURIComponent(platform)}/file`),
  saveSettings: (input: AppSettings) => req<AppSettings>('PUT', '/api/admin/settings', input),
  getStats: (days: number) => req<{ days: number; series: StatsPoint[] }>('GET', `/api/admin/stats?days=${days}`),
  getHealth: (hours?: number) => req<{ hours?: number; servers: ServerHealth[] }>('GET', `/api/admin/health${hours ? `?hours=${hours}` : ''}`),
  getTraffic: (p) => {
    const q = new URLSearchParams();
    if (p.from) q.set('from', p.from);
    if (p.to) q.set('to', p.to);
    if (p.serverId) q.set('serverId', p.serverId);
    if (p.by) q.set('by', p.by);
    return req<TrafficBreakdown>('GET', `/api/admin/traffic?${q.toString()}`);
  },
  getServerMetrics: (id, hours) =>
    req<{ serverId: string; name: string; hours: number; series: ServerMetricPoint[]; summary?: ServerLoadSummary }>('GET', `/api/admin/servers/${id}/metrics?hours=${hours}`),
  getPanelUpdate: () => req<PanelUpdateState>('GET', '/api/admin/panel/update'),
  runPanelUpdate: () => req<{ ok: boolean; status: number; version: string }>('POST', '/api/admin/panel/update'),

  getDesktop: () => req<DesktopStatus>('GET', '/api/admin/desktop'),
  saveDesktopConfig: (patch) =>
    req<{ config: DesktopChannelConfig; applied: DesktopMirrorResult; current: DesktopManifest | null; versions: DesktopVersionInfo[] }>(
      'PUT',
      '/api/admin/desktop/config',
      patch,
    ),
  checkDesktopUpdate: () => req<DesktopMirrorResult>('POST', '/api/admin/desktop/check'),
  uploadDesktopRelease: async (file) => {
    // Сырой zip телом (application/zip); backend читает express.raw.
    const res = await fetch(`${BASE}/api/admin/desktop/upload`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/zip' },
      credentials: 'include',
      body: file,
    });
    const text = await res.text();
    const data = text ? JSON.parse(text) : null;
    if (!res.ok) throw new Error((data && (data.error?.message || data.message)) || `Ошибка ${res.status}`);
    return data as { ok: boolean; version?: string; current: DesktopManifest | null; versions: DesktopVersionInfo[] };
  },

  getRoutingFiles: () => req<{ files: RoutingFileMeta[] }>('GET', '/api/admin/routing'),
  getRoutingFile: (name) => req<RoutingFileFull>('GET', `/api/admin/routing/${name}`),
  saveRoutingFile: (name, content) =>
    req<{ meta: RoutingFileMeta; changed: boolean }>('PUT', `/api/admin/routing/${name}`, { content }),
  saveRoutingSource: (name, patch) => req<{ meta: RoutingFileMeta }>('PUT', `/api/admin/routing/${name}/source`, patch),
  checkRoutingSource: (name) => req<RoutingCheckResult>('POST', `/api/admin/routing/${name}/check`),

  getAutoRoute: () => req<import('@novpn/shared').AutoRouteState>('GET', '/api/admin/autoroute'),
  addAutoRouteSource: (input) => req<import('@novpn/shared').AutoRouteSource>('POST', '/api/admin/autoroute/sources', input),
  updateAutoRouteSource: (id, patch) =>
    req<import('@novpn/shared').AutoRouteSource>('PATCH', `/api/admin/autoroute/sources/${id}`, patch),
  deleteAutoRouteSource: (id) => req<Ok>('DELETE', `/api/admin/autoroute/sources/${id}`),
  reorderAutoRouteSources: (ids) =>
    req<{ sources: import('@novpn/shared').AutoRouteSource[] }>('POST', '/api/admin/autoroute/sources/reorder', { ids }),
  checkAutoRouteSource: (id) =>
    req<{ ok: boolean; reason: string; count: number | null; source: import('@novpn/shared').AutoRouteSource | null }>(
      'POST',
      `/api/admin/autoroute/sources/${id}/check`,
    ),
  buildAutoRoute: (opts) => req<import('@novpn/shared').AutoRouteBuildResult>('POST', '/api/admin/autoroute/build', opts ?? {}),
  rollbackAutoRoute: (version) => req<{ ok: boolean; reason: string }>('POST', '/api/admin/autoroute/rollback', { version }),
  searchAutoRoute: (q) =>
    req<{ query: string; hits: import('@novpn/shared').AutoRouteSearchHit[] }>('GET', `/api/admin/autoroute/search?q=${encodeURIComponent(q)}`),

  // ── резервная маршрутизация ──
  getBackup: () =>
    req<{ shared: import('@novpn/shared').BackupSubscription[]; personal: import('@novpn/shared').BackupSubscription[] }>('GET', '/api/admin/backup'),
  addBackup: (body) => req<import('@novpn/shared').BackupSubscription>('POST', '/api/admin/backup', body),
  updateBackup: (id, body) => req<import('@novpn/shared').BackupSubscription>('PATCH', `/api/admin/backup/${id}`, body),
  refreshBackup: (id) => req<import('@novpn/shared').BackupSubscription>('POST', `/api/admin/backup/${id}/refresh`),
  deleteBackup: (id) => req<Ok>('DELETE', `/api/admin/backup/${id}`),
  getBackupServers: (id) => req<import('../types').BackupServersResult>('GET', `/api/admin/backup/${id}/servers`),
};
