// Входы к серверу (панель 1.8.0, 25.12.2026): кроме «через другой наш сервер» админ
// добавляет купленный прокси, чужой сервер ссылкой или подписку со списком серверов —
// и вход получают все люди сервера (или выбранные), без ручного ввода в приложении.
//
// Владелец: «покупать ещё пару серверов для трёх людей в разных регионах не хочется —
// покупаешь два прокси и добавляешь именно им». Цепочка: человек → вход → наш сервер →
// сайт; сайты и нейросети видят адрес НАШЕГО сервера, вход видит только зашифрованный
// поток (Reality) к нему.
//
// Разбор вставленного текста — тем же правилом, что «Входы» в приложении для ПК
// (apps/desktop entries.rs parse_text): строки продавцов `адрес:порт:логин:пароль`,
// `логин:пароль@адрес:порт`, socks5:// http:// https://, ссылки vless/trojan/ss/vmess.
// В подписку уходит канонический вид: прокси — `socks5://логин:пароль@адрес:порт`
// (логин/пароль экранированы), ссылка — как есть.

export type EntryProxyScheme = 'socks5' | 'http' | 'https';
export type EntryLinkProto = 'vless' | 'trojan' | 'ss' | 'vmess';

export interface EntryProxy {
  /** Вид, если его указали (схемой или выбором в админке). null — определит проверка. */
  scheme: EntryProxyScheme | null;
  host: string;
  port: number;
  user: string | null;
  pass: string | null;
}

export type ParsedEntry =
  | { kind: 'proxy'; proxy: EntryProxy }
  | { kind: 'link'; url: string; proto: EntryLinkProto; host: string; port: number; name: string }
  | { kind: 'sub'; url: string };

const LINK_PREFIXES: EntryLinkProto[] = ['vless', 'vmess', 'trojan', 'ss'];

/** Разобрать одну строку. Ошибка — понятной фразой для админки. */
export function parseEntryLine(raw: string): ParsedEntry | { error: string } {
  const line = String(raw ?? '').trim();
  if (!line) return { error: 'Пустая строка' };
  const lower = line.toLowerCase();
  const proto = LINK_PREFIXES.find((p) => lower.startsWith(`${p}://`));
  if (proto) {
    const info = linkInfo(line);
    if (!info) return { error: 'Не удалось разобрать ссылку' };
    if (!linkOutbound(line)) return { error: 'Такую ссылку пока не поддерживаем (плагины ss, редкие транспорты)' };
    return { kind: 'link', url: line, proto, ...info };
  }
  if (lower.includes('://')) {
    const i = line.indexOf('://');
    const scheme0 = lower.slice(0, i);
    const rest = line.slice(i + 3);
    const scheme: EntryProxyScheme | null =
      scheme0 === 'socks5' || scheme0 === 'socks5h' || scheme0 === 'socks' ? 'socks5' : scheme0 === 'http' ? 'http' : scheme0 === 'https' ? 'https' : null;
    if (!scheme) return { error: 'Нужен socks5://, http://, https://, ссылка vless/trojan/ss/vmess или адрес подписки' };
    const cut = rest.search(/[/?#]/);
    const hostpart = cut >= 0 ? rest.slice(0, cut) : rest;
    const tail = cut >= 0 ? rest.slice(cut) : '';
    // http(s) с путём или без логина и без порта — это адрес подписки, а не прокси.
    if (scheme !== 'socks5' && (tail.replace(/\/+$/, '') !== '' || !/:\d+$/.test(hostpart.replace(/^.*@/, '')))) {
      if (!/^https?:\/\/[^\s/]+/i.test(line)) return { error: 'Неверный адрес подписки' };
      return { kind: 'sub', url: line };
    }
    if (tail.replace(/\/+$/, '') !== '') return { error: 'Это ссылка на страницу или подписку. Нужен один прокси: адрес, порт, логин и пароль' };
    const a = userinfoAt(hostpart);
    if ('error' in a) return a;
    return { kind: 'proxy', proxy: { ...a, scheme, user: dec(a.user), pass: dec(a.pass) } };
  }
  const a = bare(line);
  return 'error' in a ? a : { kind: 'proxy', proxy: a };
}

/** Строки из поля «Вставьте прокси или ссылки» — по одной на строке, пустые пропускаем. */
export function parseEntryLines(text: string): Array<{ line: string; parsed: ParsedEntry | { error: string } }> {
  return String(text ?? '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith('#'))
    .map((line) => ({ line, parsed: parseEntryLine(line) }));
}

/** Канонический адрес прокси для подписки: схема обязательна. */
export function entryProxyUrl(p: EntryProxy, scheme: EntryProxyScheme): string {
  const host = p.host.includes(':') ? `[${p.host}]` : p.host;
  const auth = p.user ? `${encodeURIComponent(p.user)}${p.pass != null ? `:${encodeURIComponent(p.pass)}` : ''}@` : '';
  return `${scheme}://${auth}${host}:${p.port}`;
}

/** Название входа по умолчанию: у прокси — адрес, у ссылки — её имя или адрес. */
export function entryDefaultLabel(e: ParsedEntry): string {
  if (e.kind === 'proxy') return e.proxy.host;
  if (e.kind === 'link') return e.name || e.host;
  try {
    return new URL(e.url).hostname;
  } catch {
    return 'подписка';
  }
}

// ── Xray: исходящее соединение входа (для Happ и других Xray-клиентов) ──

/** Исходящее Xray для входа по каноническому адресу (`socks5://…`, `http(s)://…`) или
 *  ссылке. null — разобрать нельзя. Тег ставит вызывающий. */
export function entryOutbound(url: string): Record<string, unknown> | null {
  const lower = url.trim().toLowerCase();
  if (LINK_PREFIXES.some((p) => lower.startsWith(`${p}://`))) return linkOutbound(url.trim());
  const p = parseEntryLine(url);
  if ('error' in p || p.kind !== 'proxy' || !p.proxy.scheme) return null;
  const { host, port, user, pass, scheme } = p.proxy;
  const server: Record<string, unknown> = { address: host, port };
  if (user) server.users = [{ user, pass: pass ?? '' }];
  if (scheme === 'socks5') return { protocol: 'socks', settings: { servers: [server] } };
  const o: Record<string, unknown> = { protocol: 'http', settings: { servers: [server] } };
  if (scheme === 'https') o.streamSettings = { security: 'tls', tlsSettings: { serverName: host } };
  return o;
}

/** Адрес первого прыжка входа (куда устройство подключается напрямую). */
export function entryHop(url: string): { host: string; port: number } | null {
  const lower = url.trim().toLowerCase();
  if (LINK_PREFIXES.some((p) => lower.startsWith(`${p}://`))) {
    const i = linkInfo(url.trim());
    return i ? { host: i.host, port: i.port } : null;
  }
  const p = parseEntryLine(url);
  return 'error' in p || p.kind !== 'proxy' ? null : { host: p.proxy.host, port: p.proxy.port };
}

// ── разбор строк прокси (как entries.rs) ──

type Addr = Omit<EntryProxy, 'scheme'> & { scheme: null };

function dec(v: string | null): string | null {
  if (v == null) return null;
  try {
    return decodeURIComponent(v);
  } catch {
    return v;
  }
}

function nonempty(v: string | undefined): string | null {
  const t = (v ?? '').trim();
  return t ? t : null;
}

function creds(s: string): { user: string | null; pass: string | null } {
  const i = s.indexOf(':');
  return i >= 0 ? { user: nonempty(s.slice(0, i)), pass: nonempty(s.slice(i + 1)) } : { user: nonempty(s), pass: null };
}

function hostPort(s0: string): { host: string; port: number } | null {
  const s = s0.trim();
  let host: string;
  let portS: string;
  if (s.startsWith('[')) {
    const j = s.indexOf(']:');
    if (j < 0) return null;
    host = s.slice(1, j);
    portS = s.slice(j + 2);
  } else {
    const j = s.lastIndexOf(':');
    if (j < 0) return null;
    host = s.slice(0, j);
    portS = s.slice(j + 1);
  }
  if (!/^\d{1,5}$/.test(portS.trim())) return null;
  const port = Number(portS.trim());
  host = host.trim().replace(/^\.+|\.+$/g, '').toLowerCase();
  const isIp = /^\d{1,3}(\.\d{1,3}){3}$/.test(host) || (host.includes(':') && /^[0-9a-f:.]+$/.test(host));
  const isName = host.includes('.') && /^[a-z0-9.-]+$/.test(host);
  if (port < 1 || port > 65535 || !host || host.length > 253 || !(isIp || isName)) return null;
  return { host, port };
}

function userinfoAt(s: string): Addr | { error: string } {
  const at = s.lastIndexOf('@');
  if (at >= 0) {
    const left = s.slice(0, at);
    const right = s.slice(at + 1);
    const r = hostPort(right);
    if (r) return { scheme: null, ...r, ...creds(left) };
    const l = hostPort(left);
    if (l) return { scheme: null, ...l, ...creds(right) };
    return { error: 'Не найден адрес и порт прокси' };
  }
  const hp = hostPort(s);
  return hp ? { scheme: null, ...hp, user: null, pass: null } : { error: 'Неверный адрес или порт' };
}

function bare(line: string): EntryProxy | { error: string } {
  const parts = line.split(':');
  // «@» бывает и в пароле продавца (`адрес:порт:логин:p@ss`) — четыре части раньше «@».
  if (line.includes('@')) {
    if (parts.length === 4) {
      const hp = hostPort(`${parts[0]}:${parts[1]}`);
      if (hp) return { scheme: null, ...hp, user: nonempty(parts[2]), pass: nonempty(parts[3]) };
    }
    return userinfoAt(line);
  }
  if (parts.length === 2) {
    const hp = hostPort(line);
    return hp ? { scheme: null, ...hp, user: null, pass: null } : { error: 'Неверный адрес или порт' };
  }
  if (parts.length === 4) {
    const a = hostPort(`${parts[0]}:${parts[1]}`);
    if (a) return { scheme: null, ...a, user: nonempty(parts[2]), pass: nonempty(parts[3]) };
    const b = hostPort(`${parts[2]}:${parts[3]}`);
    if (b) return { scheme: null, ...b, user: nonempty(parts[0]), pass: nonempty(parts[1]) };
    return { error: 'Не найден адрес и порт прокси' };
  }
  return { error: 'Не похоже на прокси. Примеры: 1.2.3.4:8000:логин:пароль, socks5://логин:пароль@1.2.3.4:1080' };
}

// ── разбор ссылок ──

function b64(s: string): string | null {
  try {
    let t = s.trim().replace(/-/g, '+').replace(/_/g, '/').replace(/\s+/g, '');
    while (t.length % 4) t += '=';
    const bin = atob(t);
    return new TextDecoder().decode(Uint8Array.from(bin, (c) => c.charCodeAt(0)));
  } catch {
    return null;
  }
}

function fragmentName(link: string): string {
  const i = link.indexOf('#');
  if (i < 0) return '';
  return dec(link.slice(i + 1))?.trim() ?? '';
}

interface VmessJson {
  add?: string;
  port?: string | number;
  id?: string;
  aid?: string | number;
  scy?: string;
  net?: string;
  type?: string;
  host?: string;
  path?: string;
  tls?: string;
  sni?: string;
  alpn?: string;
  fp?: string;
  ps?: string;
}

function vmessJson(link: string): VmessJson | null {
  const body = b64(link.slice('vmess://'.length).split('#')[0]!);
  if (!body) return null;
  try {
    const j = JSON.parse(body) as VmessJson;
    return j && typeof j === 'object' ? j : null;
  } catch {
    return null;
  }
}

interface SsParts {
  method: string;
  password: string;
  host: string;
  port: number;
  plugin: string | null;
}

function ssParts(link: string): SsParts | null {
  const noFrag = link.slice('ss://'.length).split('#')[0]!;
  const [main, query = ''] = noFrag.split('?') as [string, string?];
  const plugin = new URLSearchParams(query).get('plugin');
  const at = main.lastIndexOf('@');
  let userinfo: string;
  let hp: { host: string; port: number } | null;
  if (at >= 0) {
    userinfo = main.slice(0, at);
    hp = hostPort(main.slice(at + 1).replace(/\/+$/, ''));
    const decoded = userinfo.includes(':') ? dec(userinfo) : b64(userinfo);
    if (!decoded || !hp) return null;
    userinfo = decoded;
  } else {
    // Старый вид: всё в base64 — `метод:пароль@адрес:порт`.
    const all = b64(main);
    if (!all) return null;
    const j = all.lastIndexOf('@');
    if (j < 0) return null;
    userinfo = all.slice(0, j);
    hp = hostPort(all.slice(j + 1));
    if (!hp) return null;
  }
  const k = userinfo.indexOf(':');
  if (k < 0) return null;
  return { method: userinfo.slice(0, k), password: userinfo.slice(k + 1), host: hp.host, port: hp.port, plugin: plugin || null };
}

function linkInfo(link: string): { host: string; port: number; name: string } | null {
  const lower = link.toLowerCase();
  if (lower.startsWith('vmess://')) {
    const j = vmessJson(link);
    const port = Number(j?.port);
    if (!j?.add || !Number.isInteger(port) || port < 1 || port > 65535) return null;
    return { host: String(j.add).toLowerCase(), port, name: String(j.ps ?? '').trim() };
  }
  if (lower.startsWith('ss://')) {
    const p = ssParts(link);
    return p ? { host: p.host, port: p.port, name: fragmentName(link) } : null;
  }
  try {
    const u = new URL(link);
    const host = u.hostname.replace(/^\[|\]$/g, '').toLowerCase();
    const port = Number(u.port) || 443;
    if (!host) return null;
    return { host, port, name: fragmentName(link) };
  } catch {
    return null;
  }
}

/** Транспорт и шифрование по параметрам ссылки (общие для vless/trojan/vmess). */
function streamOf(q: (k: string) => string, defaultSecurity: 'none' | 'tls'): Record<string, unknown> | null {
  const net = (q('type') || 'tcp').toLowerCase();
  const security = (q('security') || defaultSecurity).toLowerCase();
  const st: Record<string, unknown> = { network: net === 'raw' ? 'tcp' : net, security };
  const path = q('path');
  const host = q('host');
  if (net === 'ws') st.wsSettings = { path: path || '/', ...(host ? { headers: { Host: host } } : {}) };
  else if (net === 'grpc') st.grpcSettings = { serviceName: q('serviceName') || path, multiMode: q('mode') === 'multi' };
  else if (net === 'httpupgrade') st.httpupgradeSettings = { path: path || '/', ...(host ? { host } : {}) };
  else if (net === 'xhttp' || net === 'splithttp') {
    st.network = 'xhttp';
    st.xhttpSettings = { path: path || '/', ...(host ? { host } : {}), ...(q('mode') ? { mode: q('mode') } : {}) };
  } else if (net !== 'tcp' && net !== 'raw') return null;
  const alpn = q('alpn')
    .split(',')
    .map((x) => x.trim())
    .filter(Boolean);
  if (security === 'reality') {
    st.realitySettings = {
      serverName: q('sni'),
      fingerprint: q('fp') || 'chrome',
      publicKey: q('pbk'),
      shortId: q('sid'),
      spiderX: q('spx') || '/',
    };
  } else if (security === 'tls') {
    st.tlsSettings = {
      serverName: q('sni') || q('peer') || host,
      fingerprint: q('fp') || 'chrome',
      ...(alpn.length ? { alpn } : {}),
      ...(q('allowInsecure') === '1' || q('insecure') === '1' ? { allowInsecure: true } : {}),
    };
  } else if (security !== 'none') return null;
  return st;
}

/** Ссылка vless/trojan/ss/vmess → исходящее Xray. null — не поддерживается. */
export function linkOutbound(link: string): Record<string, unknown> | null {
  const lower = link.toLowerCase();
  if (lower.startsWith('vmess://')) {
    const j = vmessJson(link);
    const info = linkInfo(link);
    if (!j || !info || !j.id) return null;
    const tls = String(j.tls ?? '').toLowerCase() === 'tls';
    const m: Record<string, string> = {
      type: String(j.net || 'tcp'),
      security: tls ? 'tls' : 'none',
      path: String(j.path ?? ''),
      host: String(j.host ?? ''),
      sni: String(j.sni ?? ''),
      alpn: String(j.alpn ?? ''),
      fp: String(j.fp ?? ''),
      serviceName: String(j.path ?? ''),
    };
    const st = streamOf((k) => m[k] ?? '', 'none');
    if (!st) return null;
    return {
      protocol: 'vmess',
      settings: { vnext: [{ address: info.host, port: info.port, users: [{ id: j.id, alterId: Number(j.aid) || 0, security: j.scy || 'auto' }] }] },
      streamSettings: st,
    };
  }
  if (lower.startsWith('ss://')) {
    const p = ssParts(link);
    if (!p || p.plugin) return null;
    return { protocol: 'shadowsocks', settings: { servers: [{ address: p.host, port: p.port, method: p.method, password: p.password }] } };
  }
  let u: URL;
  try {
    u = new URL(link);
  } catch {
    return null;
  }
  const q = (k: string) => u.searchParams.get(k) ?? '';
  const host = u.hostname.replace(/^\[|\]$/g, '');
  const port = Number(u.port) || 443;
  const secret = dec(u.username) ?? '';
  if (!host || !secret) return null;
  if (lower.startsWith('vless://')) {
    const st = streamOf(q, 'none');
    if (!st) return null;
    return {
      protocol: 'vless',
      settings: { vnext: [{ address: host, port, users: [{ id: secret, encryption: q('encryption') || 'none', flow: q('flow') }] }] },
      streamSettings: st,
    };
  }
  if (lower.startsWith('trojan://')) {
    const st = streamOf(q, 'tls');
    if (!st) return null;
    return { protocol: 'trojan', settings: { servers: [{ address: host, port, password: secret }] }, streamSettings: st };
  }
  return null;
}
