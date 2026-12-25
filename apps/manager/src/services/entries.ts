// Входы-цепочки (панель 1.8.0): купленный прокси, чужой сервер ссылкой, подписка со
// списком серверов. Панель проверяет их сама, из своей сети (без SSH):
//  - прокси — через него до адреса нашего сервера и TLS-рукопожатие с маской Reality.
//    Это ровно путь человека до сервера: прокси жив, пускает на порт сервера, и до
//    сервера с него доходит;
//  - чужой сервер — что он отвечает (TCP и, если у него TLS/Reality, рукопожатие). Пустит
//    ли он к нашему серверу, панель без движка не узнает — это видно в приложении
//    («Проверить пути»);
//  - подписка — забрать список (как резервные подписки) и проверить каждый сервер.
import net from 'node:net';
import tls from 'node:tls';
import type { EntryProxy, EntryProxyScheme, RelayItem } from '@novpn/shared';
import { linkOutbound, parseEntryLine, relayItemKey, RELAY_SUB_MAX } from '@novpn/shared';
import { parseSubscription } from '../lib/subParse.js';
import { safeFetch, readTextCapped } from '../lib/safeFetch.js';

export interface ProbeResult {
  ok: boolean;
  error: string | null;
  ms: number | null;
}

export const ENTRY_PROBE_TIMEOUT_MS = 10_000;

/** Буфер чтения поверх сокета: «дай N байт» / «до разделителя». */
class Reader {
  private buf = Buffer.alloc(0);
  private waiters: Array<() => void> = [];
  private err: Error | null = null;
  private readonly onData = (d: Buffer) => {
    this.buf = Buffer.concat([this.buf, d]);
    this.wake();
  };
  private readonly onEnd = (e?: Error) => {
    this.err ??= e instanceof Error ? e : new Error('прокси закрыл соединение');
    this.wake();
  };
  constructor(private readonly sock: net.Socket) {
    sock.on('data', this.onData);
    sock.on('error', this.onEnd);
    sock.on('close', () => this.onEnd());
  }
  private wake() {
    const w = this.waiters;
    this.waiters = [];
    for (const f of w) f();
  }
  async read(n: number): Promise<Buffer> {
    while (this.buf.length < n) {
      if (this.err) throw this.err;
      await new Promise<void>((r) => this.waiters.push(r));
    }
    const out = this.buf.subarray(0, n);
    this.buf = this.buf.subarray(n);
    return out;
  }
  async readUntil(sep: string, max = 16 * 1024): Promise<string> {
    for (;;) {
      const i = this.buf.indexOf(sep);
      if (i >= 0) {
        const out = this.buf.subarray(0, i + sep.length).toString('latin1');
        this.buf = this.buf.subarray(i + sep.length);
        return out;
      }
      if (this.buf.length > max) throw new Error('прокси прислал слишком длинный ответ');
      if (this.err) throw this.err;
      await new Promise<void>((r) => this.waiters.push(r));
    }
  }
  /** Отдать сокет дальше (TLS): больше не читаем. */
  detach(): void {
    this.sock.off('data', this.onData);
  }
}

class NotThisKind extends Error {}

/** Сколько ждать ответа на приветствие SOCKS5, прежде чем считать прокси HTTP-шным. */
const SOCKS_HELLO_MS = 3000;

/** Прокси ответил на своём языке (SOCKS5/HTTP): вид определён, даже если дальше ошибка. */
interface Spoke {
  spoke: boolean;
}

const SOCKS_REPLY: Record<number, string> = {
  1: 'прокси: общая ошибка',
  2: 'прокси не пускает на этот адрес',
  3: 'прокси: сеть недоступна',
  4: 'прокси не достучался до сервера',
  5: 'сервер отказал прокси в соединении',
  6: 'прокси: время ожидания истекло',
  7: 'прокси не умеет CONNECT',
  8: 'прокси не понимает такой адрес',
};

function connectTcp(host: string, port: number, deadline: number): Promise<net.Socket> {
  return new Promise((resolve, reject) => {
    const sock = net.connect({ host, port });
    const t = setTimeout(() => {
      sock.destroy();
      reject(new Error('нет ответа (время вышло)'));
    }, Math.max(1, deadline - Date.now()));
    sock.once('connect', () => {
      clearTimeout(t);
      resolve(sock);
    });
    sock.once('error', (e: NodeJS.ErrnoException) => {
      clearTimeout(t);
      reject(new Error(e.code === 'ECONNREFUSED' ? 'порт закрыт (соединение отклонено)' : e.code === 'ENOTFOUND' ? 'адрес не найден (DNS)' : e.message));
    });
  });
}

function tlsHandshake(socket: net.Socket | undefined, opts: { host?: string; port?: number; servername: string }, deadline: number): Promise<tls.TLSSocket> {
  return new Promise((resolve, reject) => {
    const servername = net.isIP(opts.servername) ? undefined : opts.servername;
    const t0 = socket ? { socket } : { host: opts.host, port: opts.port };
    const s = tls.connect({ ...t0, servername, rejectUnauthorized: false, ALPNProtocols: ['h2', 'http/1.1'] });
    const t = setTimeout(() => {
      s.destroy();
      reject(new Error('TLS-рукопожатие не завершилось (время вышло)'));
    }, Math.max(1, deadline - Date.now()));
    s.once('secureConnect', () => {
      clearTimeout(t);
      resolve(s);
    });
    s.once('error', (e) => {
      clearTimeout(t);
      reject(new Error(`TLS: ${e.message}`));
    });
  });
}

async function socks5Connect(sock: net.Socket, p: EntryProxy, host: string, port: number, st: Spoke): Promise<void> {
  const r = new Reader(sock);
  const auth = !!p.user;
  sock.write(Buffer.from(auth ? [5, 2, 0, 2] : [5, 1, 0]));
  // HTTP-прокси на байты SOCKS5 молчит, ждёт строку запроса: долго не ждём — это «не тот вид».
  let hello: Buffer;
  let quiet: NodeJS.Timeout | undefined;
  try {
    hello = await Promise.race([
      r.read(2),
      new Promise<never>((_, rej) => {
        quiet = setTimeout(() => rej(new Error('молчит')), SOCKS_HELLO_MS);
      }),
    ]);
  } catch {
    throw new NotThisKind('прокси не ответил как SOCKS5');
  } finally {
    clearTimeout(quiet);
  }
  if (hello[0] !== 5) throw new NotThisKind('прокси не ответил как SOCKS5');
  st.spoke = true;
  if (hello[1] === 0xff) throw new Error(auth ? 'прокси не принял способ входа' : 'прокси требует логин и пароль');
  if (hello[1] === 2) {
    const u = Buffer.from(p.user ?? '', 'utf8');
    const pw = Buffer.from(p.pass ?? '', 'utf8');
    sock.write(Buffer.concat([Buffer.from([1, u.length]), u, Buffer.from([pw.length]), pw]));
    const ans = await r.read(2);
    if (ans[1] !== 0) throw new Error('прокси не принял логин или пароль');
  }
  const ip = net.isIP(host);
  const addr =
    ip === 4
      ? Buffer.from([1, ...host.split('.').map(Number)])
      : (() => {
          const h = Buffer.from(host, 'utf8');
          return Buffer.concat([Buffer.from([3, h.length]), h]);
        })();
  sock.write(Buffer.concat([Buffer.from([5, 1, 0]), addr, Buffer.from([port >> 8, port & 0xff])]));
  const head = await r.read(4);
  if (head[1] !== 0) throw new Error(SOCKS_REPLY[head[1]!] ?? `прокси отказал (код ${head[1]})`);
  const atyp = head[3];
  const rest = atyp === 1 ? 4 : atyp === 4 ? 16 : (await r.read(1))[0]!;
  await r.read(rest + 2);
  r.detach();
}

async function httpConnect(sock: net.Socket, p: EntryProxy, host: string, port: number, st: Spoke): Promise<void> {
  const r = new Reader(sock);
  const target = net.isIP(host) === 6 ? `[${host}]:${port}` : `${host}:${port}`;
  const auth = p.user ? `Proxy-Authorization: Basic ${Buffer.from(`${p.user}:${p.pass ?? ''}`, 'utf8').toString('base64')}\r\n` : '';
  sock.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n${auth}\r\n`);
  let head: string;
  try {
    head = await r.readUntil('\r\n\r\n');
  } catch (e) {
    throw new NotThisKind(e instanceof Error ? e.message : 'прокси не ответил как HTTP');
  }
  const m = /^HTTP\/1\.[01] (\d{3})/.exec(head);
  if (!m) throw new NotThisKind('прокси не ответил как HTTP');
  st.spoke = true;
  const code = Number(m[1]);
  if (code === 407) throw new Error('прокси не принял логин или пароль (407)');
  if (code === 403) throw new Error('прокси не пускает на этот адрес (403)');
  if (code !== 200) throw new Error(`прокси ответил ${code}`);
  r.detach();
}

/** Одна попытка: через прокси данного вида до host:port и TLS с маской. */
async function probeKind(
  p: EntryProxy,
  scheme: EntryProxyScheme,
  target: { host: string; port: number },
  sni: string,
  timeoutMs: number,
  st: Spoke,
): Promise<number> {
  const started = Date.now();
  const deadline = started + timeoutMs;
  const socks: net.Socket[] = [];
  let timer: NodeJS.Timeout | undefined;
  try {
    let sock = await connectTcp(p.host, p.port, deadline);
    socks.push(sock);
    if (scheme === 'https') {
      sock = await tlsHandshake(sock, { servername: p.host }, deadline);
      socks.push(sock);
    }
    const late = new Promise<never>((_, rej) => {
      timer = setTimeout(() => rej(new Error('прокси не ответил (время вышло)')), Math.max(1, deadline - Date.now()));
    });
    const talk = scheme === 'socks5' ? socks5Connect(sock, p, target.host, target.port, st) : httpConnect(sock, p, target.host, target.port, st);
    talk.catch(() => {}); // проиграл гонку таймеру — ошибку уже не ждём
    await Promise.race([talk, late]);
    clearTimeout(timer);
    const t = await tlsHandshake(sock, { servername: sni }, deadline).catch((e: Error) => {
      throw new Error(`прокси соединил, но сервер не ответил: ${e.message}`);
    });
    socks.push(t);
    return Date.now() - started;
  } finally {
    clearTimeout(timer);
    for (const s of socks.reverse()) s.destroy();
  }
}

/** Проверить прокси-вход: через него до нашего сервера и рукопожатие с маской Reality.
 *  Вид не указан — пробуем SOCKS5, затем HTTP (как приложение для ПК). */
export async function probeProxy(
  p: EntryProxy,
  target: { host: string; port: number },
  sni: string,
  timeoutMs = ENTRY_PROBE_TIMEOUT_MS,
): Promise<ProbeResult & { scheme: EntryProxyScheme | null }> {
  const kinds: EntryProxyScheme[] = p.scheme ? [p.scheme] : ['socks5', 'http'];
  let last = 'не удалось проверить';
  for (const k of kinds) {
    const st: Spoke = { spoke: false };
    try {
      const ms = await probeKind(p, k, target, sni, timeoutMs, st);
      return { ok: true, error: null, ms, scheme: k };
    } catch (e) {
      last = e instanceof Error ? e.message : String(e);
      // Прокси ответил на этом языке — вид известен, ошибка настоящая (логин, сервер…).
      if (st.spoke) return { ok: false, error: last, ms: null, scheme: k };
      // До прокси не достучались вовсе — второй вид пробовать бессмысленно.
      if (!(e instanceof NotThisKind)) break;
    }
  }
  return { ok: false, error: last, ms: null, scheme: p.scheme };
}

/** Чужой сервер-вход (ссылка): отвечает ли он сам — TCP и, если у него TLS/Reality,
 *  рукопожатие. Пустит ли он к нашему серверу, без движка не узнать. */
export async function probeLink(url: string, timeoutMs = ENTRY_PROBE_TIMEOUT_MS): Promise<ProbeResult> {
  const p = parseEntryLine(url);
  const ob = linkOutbound(url);
  if ('error' in p || p.kind !== 'link' || !ob) return { ok: false, error: 'ссылку не разобрать', ms: null };
  const st = (ob.streamSettings ?? {}) as { security?: string; realitySettings?: { serverName?: string }; tlsSettings?: { serverName?: string } };
  const sni = st.security === 'reality' ? st.realitySettings?.serverName : st.security === 'tls' ? st.tlsSettings?.serverName || p.host : null;
  const started = Date.now();
  const deadline = started + timeoutMs;
  let sock: net.Socket | null = null;
  try {
    if (sni) sock = await tlsHandshake(undefined, { host: p.host, port: p.port, servername: sni }, deadline);
    else sock = await connectTcp(p.host, p.port, deadline);
    return { ok: true, error: null, ms: Date.now() - started };
  } catch (e) {
    return { ok: false, error: `сервер входа не отвечает: ${e instanceof Error ? e.message : String(e)}`, ms: null };
  } finally {
    sock?.destroy();
  }
}

const SUB_FETCH_TIMEOUT_MS = 20_000;
const SUB_MAX_BYTES = 4 * 1024 * 1024;
const SUB_UA = 'v2rayNG/1.9.5';

/** Забрать подписку-вход и разобрать серверы (только те, что можно поставить входом). */
export async function fetchSubItems(url: string): Promise<{ items: RelayItem[]; error: string | null; total: number }> {
  let res: Response;
  try {
    res = await safeFetch(url, { headers: { 'User-Agent': SUB_UA, Accept: 'text/plain, application/json, */*' }, timeoutMs: SUB_FETCH_TIMEOUT_MS });
  } catch (e) {
    return { items: [], total: 0, error: `не удалось забрать подписку: ${e instanceof Error ? e.message : 'ошибка сети'}` };
  }
  if (res.status < 200 || res.status >= 300) return { items: [], total: 0, error: `подписка ответила ${res.status}` };
  let body: string;
  try {
    body = await readTextCapped(res, SUB_MAX_BYTES);
  } catch {
    return { items: [], total: 0, error: 'ответ подписки слишком большой' };
  }
  const nodes = parseSubscription(body).nodes;
  const items: RelayItem[] = [];
  const seen = new Set<string>();
  for (const n of nodes) {
    if (!linkOutbound(n.link)) continue;
    const key = relayItemKey(n.link);
    if (seen.has(key)) continue;
    seen.add(key);
    items.push({ key, name: n.name, url: n.link, host: n.host, port: n.port, ok: null, error: null });
    if (items.length >= RELAY_SUB_MAX) break;
  }
  if (!items.length) return { items, total: nodes.length, error: nodes.length ? 'в подписке нет серверов, которые можно поставить входом' : 'в подписке не нашлось серверов' };
  return { items, total: nodes.length, error: null };
}

/** Проверить серверы подписки параллельно (пачками). */
export async function probeItems(items: RelayItem[], timeoutMs = ENTRY_PROBE_TIMEOUT_MS): Promise<RelayItem[]> {
  const out: RelayItem[] = [];
  for (let i = 0; i < items.length; i += 8) {
    const part = await Promise.all(items.slice(i, i + 8).map(async (it) => ({ it, r: await probeLink(it.url, timeoutMs) })));
    for (const { it, r } of part) out.push({ ...it, ok: r.ok, error: r.error });
  }
  return out;
}
