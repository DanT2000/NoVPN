// Периодическая синхронизация статистики с VPN-серверов по SSH.
// AmneziaWG: awg show awg0 dump → rx/tx + last-handshake по пирам.
// Xray: xray api statsquery --reset → трафик по клиентам (нужен stats API), раз в 5 минут.
// Всё нужное за проход снимается ОДНИМ входом по SSH (sshCollect, 1.7.18).
// Сервер может отдавать и то, и другое одновременно (Finland).

import { accessStop, contactFor } from './access.js';
import { cleanupInactiveUsers } from './cleanup.js';
import tls from 'node:tls';
import * as repo from '../repo.js';
import { getSetting, setSetting } from '../db.js';
import { sshHasSshAccess, sshCollect, sshPing, sshRevokeProxyUser, sshAddProxyUser, sshResyncDevices, sshSetXraySni, REALITY_SNI } from './sshServer.js';
import type { CollectResult, ServerMetrics } from './sshServer.js';
import { getServerKeys } from './keyvault.js';
import { revokeOnServers } from './issue.js';
import { notifyAdmin, notifyUser } from './telegram.js';
import { recheckDueRelays } from './relays.js';

const PROXY_PROTOS = ['http', 'https', 'socks5'];

let running = false;
// Сервера, у которых reality-SNI уже сверен с сохранённым в этом процессе — чтобы
// не дёргать SSH каждый цикл. sshSetXraySni идемпотентна (без рестарта, если совпало).
const sniReconciled = new Set<string>();

// Дебаунс sync-ошибок: сервер за NAT / упавший заваливал бы журнал (кап 100 строк) и
// вытеснял полезное у других серверов. Пишем не чаще раза в 30 мин; успешный проход
// сбрасывает счётчик. ВАЖНО: таймаут рукопожатия/коннекта = сервер НЕДОСТУПЕН ЦЕЛИКОМ,
// дедупим по СЕРВЕРУ (одна ошибка «сервер недоступен», а не 4 — по каждой операции).
// Прикладную ошибку конкретной операции дедупим по (сервер+операция), как раньше.
const lastSyncErrAt = new Map<string, number>();
// «Keepalive timeout» — ssh2 оборвал зависшее соединение (3 пропущенных пинга по 10 с): это
// тоже связь, а не поломка операции. 20.12.2026 такой сбой по «Франции 1» ушёл в журнал как
// ошибка синхронизации AWG — похоже на падение сервера, хотя он работал (следующий проход прошёл).
export const UNREACHABLE_RE = /timed out|timeout|keepalive|handshake|not connected|no response|ECONNREFUSED|ECONNRESET|ETIMEDOUT|EHOSTUNREACH|ENETUNREACH|таймаут/i;
function logSyncError(serverName: string, serverId: string, op: string, e: unknown): void {
  const msg = e instanceof Error ? e.message : 'сервер недоступен';
  // «Недоступен» — не сразу: решение в конце прохода (settleUnreachable).
  if (UNREACHABLE_RE.test(msg)) return noteUnreachable(serverId, msg);
  const key = `${serverId}|${op}`;
  const now = Date.now();
  if (now - (lastSyncErrAt.get(key) ?? 0) < 30 * 60 * 1000) return;
  lastSyncErrAt.set(key, now);
  repo.addJobError(serverName, `${op}: ${msg}`);
}

// Одна неудача — ещё не «недоступен». 06.11.2026 одно соединение панели из ~70 не дошло
// до Франции (короткая потеря пакетов в пути, повтор через 30 с прошёл), а уведомление
// пришло. Теперь «Сервер недоступен» пишем (и шлём уведомление), только если связи не
// было UNREACHABLE_STREAK проходов подряд. Проход с хоть одной сорвавшейся операцией
// считается неудачным; полностью успешный — обнуляет счёт.
export const UNREACHABLE_STREAK = 2;
const cycleUnreachable = new Map<string, string>();
const unreachableStreak = new Map<string, number>();
/** Когда по серверу ушла тревога «недоступен» — чтобы сообщить, что он вернулся, и сколько его не было. */
const downAlertAt = new Map<string, number>();
export function noteUnreachable(serverId: string, msg: string): void {
  if (!cycleUnreachable.has(serverId)) cycleUnreachable.set(serverId, msg);
}
/** Что показала перепроверка перед тревогой: панель снова вошла по SSH (`ok`), по SSH не
 *  вошла, но VPN-порт отвечает (`vpn-only` — людям сбой не мешает), не отвечает ничего
 *  (`down` — настоящая тревога). */
export type DownVerdict = 'ok' | 'vpn-only' | 'down';

/**
 * Итог прохода по серверу: подряд неудачных проходов. На втором — тревога, но не сразу.
 *
 * 16.11.2026 в 02:06 и 02:17 (ночью) владельцу пришло «Сервер недоступен» по обеим «Франциям»,
 * хотя в те же минуты панель каждые 5 минут снимала с них нагрузку по SSH, а люди сидели в
 * VPN: по дороге из дома во Францию сорвалось по одному SSH-входу в двух проходах подряд.
 * Поэтому: проход, где до сервера хоть раз достучались (`contact`), неудачным не считается;
 * а перед тревогой панель сама перепроверяет (`verify`) — заново входит по SSH и стучится в
 * VPN-порт. Будим человека, только когда не отвечает ни то, ни другое.
 */
export async function settleUnreachable(
  serverName: string,
  serverId: string,
  opts: { contact?: boolean; verify?: () => Promise<DownVerdict> } = {},
): Promise<number> {
  const msg = cycleUnreachable.get(serverId);
  cycleUnreachable.delete(serverId);
  const key = `${serverId}|__unreachable__`;
  // До сервера не достучались, но и сбоя СВЯЗИ не было — ошибка другого рода (не разрешилось
  // имя, сервер отказал во входе). Это не «проход успешен»: раньше такой проход снимал
  // тревогу и слал «✅ сервер снова на связи», хотя панель на него так и не зашла.
  // Состояние не трогаем — ни серию, ни тревогу.
  if (msg === undefined && opts.contact === false) return unreachableStreak.get(serverId) ?? 0;
  if (msg === undefined || opts.contact) {
    // Проход целиком успешный — снимаем и «недоступен» (новый сбой сообщим заново).
    // Не в clearSyncErr: при частичном сбое (одна операция прошла, другая нет) уведомление
    // повторялось бы каждый проход.
    unreachableStreak.delete(serverId);
    lastSyncErrAt.delete(key);
    const since = downAlertAt.get(serverId);
    if (since !== undefined) {
      downAlertAt.delete(serverId);
      const min = Math.max(1, Math.round((Date.now() - since) / 60000));
      repo.addJobError(serverName, `Сервер снова на связи (после тревоги прошло ~${min} мин)`, 'info');
      void notifyAdmin(`✅ ${repo.brandName()}: сервер «${serverName}» снова на связи — после тревоги прошло ~${min} мин.`, { key: `up:${serverId}`, minGapMs: 0 }).catch(() => {});
    }
    return 0;
  }
  const n = (unreachableStreak.get(serverId) ?? 0) + 1;
  unreachableStreak.set(serverId, n);
  if (n < UNREACHABLE_STREAK) return n;
  if (Date.now() - (lastSyncErrAt.get(key) ?? 0) < 30 * 60 * 1000) return n;
  const verdict: DownVerdict = opts.verify ? await opts.verify().catch((): DownVerdict => 'down') : 'down';
  if (verdict === 'ok') {
    // Повторный вход прошёл — сервер жив, сбоила дорога. Только отметка в журнале.
    unreachableStreak.delete(serverId);
    repo.addJobError(serverName, `Связь панели с сервером сбоила ${n} ${passes(n)} подряд (${msg}), повторная проверка прошла — сервер работает`, 'info');
    return 0;
  }
  lastSyncErrAt.set(key, Date.now());
  if (verdict === 'vpn-only') {
    // Уровень warn в Telegram не уходит (см. хук в index.ts) — будить незачем.
    repo.addJobError(serverName, `Панель не может зайти на сервер по SSH (${msg}, ${n} ${passes(n)} подряд), но VPN на нём отвечает — людям это не мешает`, 'warn');
    return n;
  }
  if (!downAlertAt.has(serverId)) downAlertAt.set(serverId, Date.now());
  repo.addJobError(
    serverName,
    `Сервер недоступен: ${msg} (нет связи ${n} ${passes(n)} подряд${opts.verify ? '; повторный вход и VPN-порт тоже не ответили' : ''})`,
  );
  return n;
}

/** Пауза между повторными SSH-входами перепроверки. */
export const VERIFY_GAP_MS = 10_000;

/** Перепроверка перед тревогой: два повторных SSH-входа, затем TLS-рукопожатие с VPN-портом. */
async function verifyServerDown(s: { id: string; host: string; protocols: string[] }): Promise<DownVerdict> {
  for (let i = 0; i < 2; i++) {
    if (i) await new Promise((r) => setTimeout(r, VERIFY_GAP_MS));
    try {
      await sshPing(s.id);
      return 'ok';
    } catch {
      /* следующая попытка */
    }
  }
  if (!s.protocols.includes('xray')) return 'down'; // AmneziaWG — UDP, рукопожатием не проверить
  const port = repo.getEndpointPorts(s.host).xray;
  const sni = getServerKeys(s.host)?.xraySni ?? undefined;
  for (let i = 0; i < 2; i++) if (await tlsAnswers(s.host, port, sni)) return 'vpn-only';
  return 'down';
}

/** Отвечает ли порт TLS-рукопожатием (Reality отдаёт сертификат сайта-маски). */
export function tlsAnswers(host: string, port: number, servername?: string, timeoutMs = 8000): Promise<boolean> {
  return new Promise((resolve) => {
    let done = false;
    const finish = (ok: boolean) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      sock.destroy();
      resolve(ok);
    };
    const sock = tls.connect({ host, port, servername, rejectUnauthorized: false }, () => finish(true));
    const timer = setTimeout(() => finish(false), timeoutMs);
    sock.once('error', () => finish(false));
  });
}
const passes = (n: number): string => {
  const a = n % 100;
  const b = n % 10;
  return a > 10 && a < 20 ? 'проходов' : b === 1 ? 'проход' : b >= 2 && b <= 4 ? 'прохода' : 'проходов';
};
function clearSyncErr(serverId: string, op: string): void {
  lastSyncErrAt.delete(`${serverId}|${op}`);
}

// Нагрузку снимаем каждый проход (раз в минуту): реже — и пики сетевой скорости (нужны,
// чтобы понять, хватает ли канала) размажутся до неузнаваемости. Точка в минуту = ~1.5 МБ
// в месяц на сервер.
const METRICS_GAP_MIN = 0.8; // чуть меньше прохода: дрожание таймера не должно съедать каждый второй снимок
let lastAnomalyCheckAt = 0;
// Счётчики Xray — раз в 5 минут. `xray api statsquery` запускает вторую копию Xray (~1–2,4 с
// процессора на слабом тарифе): раз в минуту это ~40 % квоты сервера на 1/10 ядра (25.12.2026,
// «Франция-Claude» упёрлась в лимит хостера). Трафик не теряется — Xray копит счётчики до
// следующего чтения (--reset обнуляет только прочитанное).
export const XRAY_STATS_GAP_MS = 5 * 60 * 1000;
const lastXrayStatsAt = new Map<string, number>();
/** Пора ли снимать счётчики Xray с сервера в этом проходе. */
export function xrayStatsDue(serverId: string, now = Date.now()): boolean {
  return now - (lastXrayStatsAt.get(serverId) ?? 0) >= XRAY_STATS_GAP_MS;
}

const asGb = (b: number) => `${(b / 1e9).toFixed(1)} ГБ`;

/** Предупреждения по нагрузке. Пороги консервативные, чтобы не спамить: диск важнее
 *  всего — он забивается логами тихо и роняет сервер без единого сигнала. CPU шлём
 *  только если держится высоким несколько замеров подряд, иначе всплеск = ложная тревога. */
async function checkLoadAlerts(name: string, id: string, m: ServerMetrics): Promise<void> {
  const pct = (used: number, total: number) => (total > 0 ? (used / total) * 100 : 0);
  const day = 12 * 3600 * 1000; // не чаще двух раз в сутки на каждый вид
  const disk = pct(m.diskUsed, m.diskTotal);
  if (disk >= 90) {
    await notifyAdmin(
      `Сервер «${name}»: диск занят на ${disk.toFixed(0)}% (${asGb(m.diskUsed)} из ${asGb(m.diskTotal)}). Стоит почистить логи, иначе сервер встанет.`,
      { key: `load-disk:${id}`, minGapMs: day },
    );
  }
  const mem = pct(m.memUsed, m.memTotal);
  if (mem >= 92) {
    await notifyAdmin(`Сервер «${name}»: память занята на ${mem.toFixed(0)}% (${asGb(m.memUsed)} из ${asGb(m.memTotal)}).`, {
      key: `load-mem:${id}`,
      minGapMs: day,
    });
  }
  // CPU: только устойчивая нагрузка — все замеры за последние 15 минут ≥90%.
  if (m.cpuPct >= 90) {
    if (cpuHeldHigh(repo.getServerMetrics(id, 16 * 60 * 1000))) {
      await notifyAdmin(`Сервер «${name}»: процессор держится на ${m.cpuPct.toFixed(0)}% уже ~15 минут.`, {
        key: `load-cpu:${id}`,
        minGapMs: day,
      });
    }
  }
}

/** Процессор держится: замеры накрывают не меньше 13 минут, их хотя бы три, и все ≥ порога. */
export function cpuHeldHigh(rows: Array<{ at: string; cpuPct: number }>, pct = 90): boolean {
  if (rows.length < 3) return false;
  const span = Date.parse(rows[rows.length - 1]!.at) - Date.parse(rows[0]!.at);
  return span >= 13 * 60_000 && rows.every((r) => r.cpuPct >= pct);
}

export async function syncAllServers(): Promise<void> {
  if (running) return;
  running = true;
  try {
    // Месячный сброс квоты (reset_policy='monthly') — раз в календарный месяц; после него
    // usage падает, и enforcement ниже сам разблокирует пиров. Идемпотентно (раз на период).
    try {
      repo.resetMonthlyQuotas();
    } catch (e) {
      repo.addJobError('панель', `Месячный сброс квоты: ${e instanceof Error ? e.message : 'ошибка'}`);
    }
    // Автоочистка отозванных/отключённых записей старше grace: конфиг на сервере
    // уже мёртв, запись только засоряет список пользователя и включить её нельзя.
    try {
      const removed = repo.cleanupRevokedDevices();
      if (removed) repo.addLog(`Автоочистка отозванных конфигов: ${removed}`);
    } catch (e) {
      repo.addJobError('панель', `Автоочистка отозванных: ${e instanceof Error ? e.message : 'ошибка'}`);
    }
    // Повтор отложенных отзывов: устройства, чей серверный отзыв не прошёл (сервер был
    // недоступен при revoke/cleanup/удалении). Пока отзыв не подтверждён — запись не
    // чистится (revoke_pending=1), а «отключённый» конфиг мог бы жить на сервере. Здесь
    // добиваем отзыв, как только сервер снова доступен.
    try {
      const pending = repo.listRevokePendingDevices();
      const done = await revokeOnServers(pending);
      // Намерение закодировано в pending: 1 → чистить (revoked_at), 2 → приостановка
      // (подтверждаем отзыв, но запись храним до реактивации).
      for (const d of pending) if (done.has(d.id)) repo.markDeviceRevokeConfirmed(d.id, d.pending === 1);
    } catch (e) {
      repo.addJobError('панель', `Повтор отложенных отзывов: ${e instanceof Error ? e.message : 'ошибка'}`);
    }
    // Автоотключение неактивных устройств (если включено в настройках) — и
    // реальный отзыв на сервере, иначе отключённый конфиг продолжал бы работать.
    try {
      const days = Number(repo.getSettings()?.inactiveDisableDays ?? 0);
      if (days > 0) {
        // Сервер недоступен — останется revoke_pending=1: retry-проход добьёт отзыв позже, а
        // запись не удалится, пока он не подтверждён.
        for (const id of await revokeOnServers(repo.disableInactiveDevices(days))) repo.markDeviceRevokeConfirmed(id, true);
      }
    } catch (e) {
      repo.addJobError('панель', `Автоотключение устройств: ${e instanceof Error ? e.message : 'ошибка'}`);
    }
    // Люди без подключений и попыток дольше настроенного срока: предупреждение, затем удаление.
    try {
      await cleanupInactiveUsers();
    } catch (e) {
      repo.addJobError('панель', `Автоочистка людей: ${e instanceof Error ? e.message : 'ошибка'}`);
    }
    for (const s of repo.listServers()) {
      if (s.detached) continue; // endpoint сохранён, физического сервера нет — sync пропускает
      if (!(await sshHasSshAccess(s.id))) {
        // Без SSH-кредов сервер не опросить. Молчаливый `continue` оставлял прежний
        // статус — обычно «online», и упавший/потерявший креды сервер вечно горел
        // зелёным (та же односторонняя защёлка, что чинил offline-путь ниже, но мимо
        // него). Подтвердить живость нечем → честно помечаем offline.
        if (s.agent === 'online' || s.endpointOk) repo.updateServerFields(s.id, { agent: 'offline', endpoint_ok: 0 });
        continue;
      }

      // Достучались ли до сервера в этом проходе хоть раз (метрики или синхронизация) —
      // тогда сорвавшаяся соседняя операция не делает проход «без связи».
      let contact = false;

      const hasAwg = s.protocols.includes('amneziawg');
      const hasXray = s.protocols.includes('xray');
      const hasProxy = (s.protocols as string[]).some((p) => PROXY_PROTOS.includes(p));

      // Всё за проход — ОДНИМ входом по SSH: нагрузка (CPU/ОЗУ/диск/сеть) каждый раз, AWG и
      // прокси каждый раз (дёшево), Xray — раз в 5 минут (см. XRAY_STATS_GAP_MS). Метрики
      // пишем ДО проверки порогов, чтобы свежий замер попал в оценку «держится ли CPU».
      const wantXray = hasXray && xrayStatsDue(s.id);
      // Отметку ставим ДО захода: --reset деструктивен, повтор в следующем проходе после
      // оборванного сеанса потерял бы дельту не больше, чем раньше (не ретраим).
      if (wantXray) lastXrayStatsAt.set(s.id, Date.now());
      let col: CollectResult = {};
      try {
        col = await sshCollect(s.id, { metrics: true, awg: hasAwg, xray: wantXray, proxy: hasProxy });
        contact = true;
        clearSyncErr(s.id, 'Сбор данных');
      } catch (e) {
        logSyncError(s.name, s.id, 'Сбор данных', e);
      }
      if (col.metrics) {
        repo.recordServerMetrics(s.id, col.metrics, METRICS_GAP_MIN);
        await checkLoadAlerts(s.name, s.id, col.metrics);
      }

      // Авто-сверка reality-SNI: если сохранённый SNI сервера = наш дефолт
      // (миграция уже перевела на cdn.dodostatic.net), но server.json на сервере
      // ещё не приведён — применяем один раз за процесс. Закрывает разрыв
      // «ссылки обновлены, а сервер нет» без ручного действия и без UI.
      if (hasXray && contact && !sniReconciled.has(s.id)) {
        try {
          if (getServerKeys(s.host)?.xraySni === REALITY_SNI) {
            await sshSetXraySni(s);
          }
          sniReconciled.add(s.id);
        } catch (e) {
          logSyncError(s.name, s.id, 'Сверка reality-SNI', e);
        }
      }
      const devices = repo.listServerDeviceKeys(s.id);
      const affected = new Set<string>();
      const reachable = contact;

      // --- AmneziaWG ---
      if (col.awg) {
        const peers = col.awg;
        const byKey = new Map(peers.map((p) => [p.publicKey, p]));
        for (const d of devices) {
          if (d.protocol !== 'amneziawg' || !d.publicKey) continue;
          const p = byKey.get(d.publicKey);
          if (!p) continue;

          // Счётчики ядра обнуляются при перезапуске интерфейса (awg-quick
          // down/up, ребут). Раньше сырое значение писалось поверх накопленного,
          // и потреблённый трафик обнулялся — квоту можно было сбросить
          // перезапуском. Копим сами: прирост с прошлого замера, падение
          // счётчика трактуем как сброс.
          const prev = repo.getDeviceCounters(d.id);
          const rxDelta = p.rx >= prev.rxRaw ? p.rx - prev.rxRaw : p.rx;
          const txDelta = p.tx >= prev.txRaw ? p.tx - prev.txRaw : p.tx;
          const rxTotal = prev.rxTotal + rxDelta;
          const txTotal = prev.txTotal + txDelta;

          const fields: Record<string, unknown> = {
            received_bytes: rxTotal,
            sent_bytes: txTotal,
            rx_raw: p.rx,
            tx_raw: p.tx,
            traffic_gb: (rxTotal + txTotal) / 1e9,
          };
          if (p.handshake > 0) fields.last_seen_at = new Date(p.handshake * 1000).toISOString();
          repo.updateDeviceFields(d.id, fields);
          // Тот же прирост кладём в посуточную разбивку — по ней потом видно,
          // кто именно израсходовал трафик в конкретный день.
          repo.addTrafficSample(d.id, rxDelta + txDelta);
          if (d.userId) affected.add(d.userId);
        }
      }

      // --- Xray (stats API, statsquery --reset даёт дельту с прошлого замера) ---
      if (col.xray) {
        const stats = col.xray;
        const byUuid = new Map(stats.map((x) => [x.uuid, x]));
        const now = repo.nowIso();
        for (const d of devices) {
          if (d.protocol !== 'xray' || !d.uuid) continue;
          const x = byUuid.get(d.uuid);
          if (!x) continue;
          // --reset вернул уже дельту → просто прибавляем к накопленному.
          const prev = repo.getDeviceCounters(d.id);
          const rxTotal = prev.rxTotal + (x.down || 0); // приём пользователем = downlink
          const txTotal = prev.txTotal + (x.up || 0); // отдача пользователем = uplink

          const fields: Record<string, unknown> = {
            received_bytes: rxTotal,
            sent_bytes: txTotal,
            traffic_gb: (rxTotal + txTotal) / 1e9,
          };
          // Был трафик в этом цикле → устройство сейчас активно.
          if ((x.up || 0) + (x.down || 0) > 0) fields.last_seen_at = now;
          repo.updateDeviceFields(d.id, fields);
          // Тот же прирост — в посуточную разбивку (кто израсходовал и когда).
          repo.addTrafficSample(d.id, (x.up || 0) + (x.down || 0));
          if (d.userId) affected.add(d.userId);
        }
      }

      // --- Прокси (3proxy): трафик по логинам из логов, суточный файл ---
      if (col.proxy) {
        const traffic = col.proxy;
        const byLogin = new Map(traffic.map((t) => [t.login, t.bytes]));
        const now = repo.nowIso();
        for (const acc of repo.listServerProxyAccounts(s.id)) {
          const raw = byLogin.get(acc.login);
          if (raw == null) continue;
          // raw — суммарный трафик за СЕГОДНЯ. При суточной ротации лога он
          // падает (новый файл) → трактуем как сброс и берём весь raw.
          const prev = repo.getProxyCounters(acc.id);
          const delta = raw >= prev.rxRaw ? raw - prev.rxRaw : raw;
          const total = prev.total + delta;
          repo.updateProxyAccountTraffic(acc.id, {
            receivedBytes: total,
            sentBytes: 0,
            rxRaw: raw,
            lastSeenAt: delta > 0 ? now : undefined,
          });
          // Трафик прокси теперь входит в квоту → пересчитать расход пользователя,
          // даже если у него не было трафика по устройствам в этом цикле.
          if (acc.user_id) affected.add(acc.user_id);
        }
      }
      // Сбоила именно связь (таймаут, обрыв) — такое бывает на один проход и само проходит.
      const flaky = cycleUnreachable.has(s.id);
      const streak = await settleUnreachable(s.name, s.id, { contact: contact || reachable, verify: () => verifyServerDown(s) });

      if (reachable) {
        repo.updateServerFields(s.id, {
          agent: 'online',
          endpoint_ok: 1,
          last_sync_at: repo.nowIso(),
          // Итог из накопленных счётчиков всех устройств сервера в БД (updateDeviceFields
          // выше уже записал текущий цикл). Устойчиво к частичному замеру: устройства,
          // не попавшие в этот цикл, сохраняют прошлое значение и не обнуляют итог.
          traffic_gb: repo.serverTrafficGb(s.id),
        });
      } else if (!flaky || streak >= UNREACHABLE_STREAK) {
        // Раньше статус был односторонней защёлкой: «online» ставился при
        // установке и не снимался никогда — упавший сервер вечно горел зелёным.
        // Но и один сорвавшийся вход — ещё не «offline»: с 1.7.18 вход за проход один, и
        // единственный потерянный по дороге пакет гасил сервер в панели, писал событие в
        // историю доступности и отдавал приложениям online:false. Гасим, когда связь не
        // вернулась за UNREACHABLE_STREAK проходов (повторная проверка «жив» серию
        // обнуляет) либо ошибка не про связь (отказ во входе — само не пройдёт).
        repo.updateServerFields(s.id, { agent: 'offline', endpoint_ok: 0 });
      }
      for (const uid of affected) repo.recomputeUserUsage(uid);
    }

    // Квота исчерпана → гасим прокси-логины на серверах ОБРАТИМО (quota_blocked=1,
    // is_active остаётся 1), симметрично AWG/Xray. При возврате под лимит логин
    // поднимается заново тем же паролем. Флаг ставим ТОЛЬКО после подтверждённого
    // снятия на сервере (иначе живой логин осиротеет сверх квоты).
    try {
      for (const acc of repo.listProxyAccountsOverQuota()) {
        const server = repo.getServer(acc.serverId);
        if (!server) { repo.deactivateProxyAccount(acc.id); continue; } // сервера нет — гасить негде
        if (!(await sshHasSshAccess(server.id))) continue; // недоступен — повторим в следующем цикле
        try {
          await sshRevokeProxyUser(server, acc.login);
          repo.setProxyQuotaBlocked(acc.id, true);
        } catch {
          /* сервер недоступен — повторим в следующем цикле */
        }
      }
      // Возврат под лимит → поднимаем снятые по квоте прокси-логины обратно.
      for (const acc of repo.listProxyAccountsToRestore()) {
        const server = repo.getServer(acc.serverId);
        if (!server || !(await sshHasSshAccess(server.id))) continue;
        try {
          await sshAddProxyUser(server, acc.login, acc.pass);
          repo.setProxyQuotaBlocked(acc.id, false);
        } catch {
          /* недоступен — повторим */
        }
      }
    } catch (e) {
      repo.addJobError('панель', `Enforcement прокси по квоте: ${e instanceof Error ? e.message : 'ошибка'}`);
    }

    // Прокси-логины на серверах вне разрешённого человеку (сервер убран из его списка
    // или удалён) — снимаем с сервера и гасим. Отметку в базе ставим
    // только после подтверждённого снятия: недоступный сервер — повторим в следующем цикле.
    try {
      for (const acc of repo.listProxyAccountsOutOfScope()) {
        const server = repo.getServer(acc.serverId);
        if (!server) {
          repo.deactivateProxyAccount(acc.id); // сервера нет — гасить негде
          continue;
        }
        if (!(await sshHasSshAccess(server.id))) continue;
        try {
          await sshRevokeProxyUser(server, acc.login);
          repo.deactivateProxyAccount(acc.id);
          repo.addHistory(acc.userId, `Прокси-доступ на «${server.name}» снят: сервер больше не разрешён`);
        } catch {
          /* сервер недоступен — повторим в следующем цикле */
        }
      }
    } catch (e) {
      repo.addJobError('панель', `Снятие лишних прокси-логинов: ${e instanceof Error ? e.message : 'ошибка'}`);
    }

    // Квота по AmneziaWG/Xray: снимаем пир/uuid С СЕРВЕРА при исчерпании лимита (иначе
    // уже импортированный конфиг тоннелит сверх квоты — у WireGuard нет авто-отключения).
    // Запись и ключи храним (quota_blocked=1); при восстановлении лимита пир возвращаем
    // тем же ключом — клиентский .conf работает без изменений, reissue не нужен.
    try {
      const quotaBlockedUsers = new Set<string>();
      const toBlock = repo.listDevicesToBlockForQuota().filter((d) => !!repo.getServer(d.serverId));
      const blocked = await revokeOnServers(
        toBlock.map((d) => {
          const row = repo.getDeviceRow(d.id);
          return { ...d, uuid: row?.uuid ?? null, publicKey: row?.public_key ?? null };
        }),
      );
      for (const d of toBlock) {
        if (!blocked.has(d.id)) continue; // сервер недоступен — quota_blocked=0, повторим
        repo.setQuotaBlocked(d.id, true);
        // Человеку надо сказать, почему у него перестало работать. Для AmneziaWG это
        // особенно важно: пир просто исчезает с сервера, клиент никакой ошибки не
        // показывает — со стороны это выглядит как «VPN сломался сам по себе».
        if (d.userId) quotaBlockedUsers.add(d.userId);
      }
      // Восстановление: пользователь снова под лимитом → возвращаем снятые пиры на сервер.
      const restore = repo.listDevicesToRestoreFromQuota();
      const byServer = new Map<string, typeof restore>();
      for (const d of restore) (byServer.get(d.serverId) ?? byServer.set(d.serverId, []).get(d.serverId)!).push(d);
      for (const [serverId, items] of byServer) {
        const server = repo.getServer(serverId);
        if (!server || !(await sshHasSshAccess(server.id))) continue;
        try {
          const applied = await sshResyncDevices(server, items.map((d) => ({ name: d.name, protocol: d.protocol, uuid: d.uuid, awgPub: d.awgPub, clientIp: d.clientIp, psk: d.psk })));
          const okXray = new Set(applied.xray);
          const okAwg = new Set(applied.awg);
          // Снимаем quota_blocked только с пиров, реально применённых на сервере (#17):
          // устройство с битым/пропущенным ключом останется blocked и повторится.
          for (const d of items) {
            const ok = d.protocol === 'xray' ? !!d.uuid && okXray.has(d.uuid) : !!d.awgPub && okAwg.has(d.awgPub);
            if (ok) repo.setQuotaBlocked(d.id, false);
          }
        } catch {
          /* сервер недоступен — повторим */
        }
      }
      // Предупреждение ДО отключения: осталось меньше 10% лимита. Пишем не на
      // каждые 0.1 ГБ (иначе при лимите 100–200 ГБ человек получил бы сотню
      // сообщений за один спуск), а на переходах через грубые ПОРОГИ остатка.
      // Ключ хранит последний порог, о котором предупредили.
      const LOW_THRESHOLDS = [10, 5, 2, 1]; // проценты остатка, от мягкого к срочному
      for (const u of repo.listUsersLowOnTraffic(0.1)) {
        // Помесячный лимит каждый месяц начинается заново — и предупреждения вместе с ним.
        const key = `low-traffic:${u.id}:${u.limitGb}${u.monthly ? `:${repo.monthKey()}` : ''}`;
        const leftGb = Math.max(0, u.limitGb - u.usedGb);
        const leftPct = u.limitGb > 0 ? (leftGb / u.limitGb) * 100 : 0;
        // Самый низкий (самый срочный) уже пройденный порог.
        const crossed = LOW_THRESHOLDS.filter((t) => leftPct <= t);
        const level = crossed.length ? crossed[crossed.length - 1]! : null;
        if (level === null) continue; // ещё выше 10% — в норме сюда не попадём
        const stored = getSetting<number>(key, 0);
        const fresh = stored === 0; // ещё ни разу не предупреждали в этом цикле
        const moreUrgent = level < stored; // опустились к более срочному порогу
        // Остаток снова поднялся выше 5% — счётчик обнулился по тарифу, начинаем
        // цикл предупреждений заново (иначе после сброса человек их не получал бы).
        const cycledBack = !fresh && level >= 10 && stored < 10;
        if (!fresh && !moreUrgent && !cycledBack) continue;
        setSetting(key, level);
        await notifyUser(
          u.id,
          `Трафик заканчивается: осталось ${leftGb.toFixed(1)} ГБ из ${u.limitGb} ГБ.

` +
            'Когда лимит исчерпается, доступ приостановится. Обратитесь к администратору, чтобы продлить срок или увеличить лимит.',
        );
      }

      // Срок скоро закончится — предупреждаем один раз на каждую дату окончания.
      for (const u of repo.listUsersExpiringSoon(3)) {
        const key = `expiring:${u.id}`;
        if (getSetting<string>(key, '') === u.expiresAt) continue;
        setSetting(key, u.expiresAt);
        const c = contactFor(u.id);
        await notifyUser(
          u.id,
          `Срок доступа заканчивается ${new Date(u.expiresAt).toLocaleString('ru-RU', { day: 'numeric', month: 'long', hour: '2-digit', minute: '2-digit', timeZone: 'Europe/Moscow' })} (МСК).\n\n` +
            `После этого VPN перестанет работать, пока срок не продлят. ${c ? `Написать администратору: ${c.url.replace(/^mailto:/, '')}` : 'Обратитесь к администратору.'}`,
        );
      }

      // Отправляем по одному сообщению на человека, а не на каждое устройство.
      for (const userId of quotaBlockedUsers) {
        const u = repo.getUser(userId);
        if (!u) continue;
        const stop = accessStop(u);
        if (stop?.type === 'expired') {
          const c = contactFor(userId);
          await notifyUser(
            userId,
            `${stop.title}. ${stop.text}\n\nVPN приостановлен. ${c ? `Написать администратору: ${c.url.replace(/^mailto:/, '')}` : 'Обратитесь к администратору.'} ` +
              'Когда срок продлят, всё заработает само — перевыпускать и настраивать ничего не нужно.',
          );
          continue;
        }
        const limit = u.trafficLimitGb ?? 0;
        const restores = u.resetPolicy === 'monthly';
        await notifyUser(
          userId,
          `Лимит трафика исчерпан: ${(u.trafficUsedGb ?? 0).toFixed(1)} из ${limit} ГБ.

` +
            (restores
              ? 'Доступ восстановится автоматически в начале следующего месяца (сброс по вашему тарифу). '
              : 'Обратитесь к администратору, чтобы увеличить лимит или продлить срок. ') +
            'Конфигурации перевыпускать не нужно — заработают сразу после сброса/увеличения лимита.',
        );
      }
    } catch (e) {
      repo.addJobError('панель', `Enforcement квоты AWG/Xray: ${e instanceof Error ? e.message : 'ошибка'}`);
    }

    // Входы через промежуточный сервер: перепроверка цепочки раз в 10 минут (статус в
    // приложениях и сообщение админу, если вход перестал работать).
    try {
      await recheckDueRelays();
    } catch (e) {
      repo.addJobError('панель', `Проверка входов через промежуточный: ${e instanceof Error ? e.message : 'ошибка'}`, 'warn');
    }

    // Мониторинг: аптайм серверов (событие при смене online/offline), снимок метрик
    // для графиков истории, и ежедневная сводка администратору в Telegram.
    try {
      for (const s of repo.listServers()) if (!s.detached) repo.recordServerStatus(s.id, s.agent === 'online');
      repo.recordStatsSample();
      repo.pruneTraffic(); // почасовые подробности расхода держим месяц
      if (repo.getSettings().dailyDigest !== false) {
        const digest = repo.buildDailyDigestIfDue();
        if (digest) void notifyAdmin(digest, { key: 'daily-digest', minGapMs: 0 }).catch(() => {});
      }
      // Необычный расход (один съел больше, чем трое следующих вместе) — проверка раз в час.
      if (repo.getSettings().notifyTrafficAnomaly !== false && Date.now() - lastAnomalyCheckAt > 3600_000) {
        lastAnomalyCheckAt = Date.now();
        const alert = repo.trafficAnomalyAlertIfDue();
        if (alert) void notifyAdmin(alert, { key: 'traffic-anomaly', minGapMs: 0 }).catch(() => {});
      }
    } catch (e) {
      repo.addJobError('панель', `Мониторинг/сводка: ${e instanceof Error ? e.message : 'ошибка'}`, 'warn');
    }
  } finally {
    running = false;
  }
}

export function startSyncLoop(intervalMs = 60_000): void {
  const t = setInterval(() => void syncAllServers(), intervalMs);
  t.unref?.();
  // первый прогон вскоре после старта
  setTimeout(() => void syncAllServers(), 8_000).unref?.();
}
