// Вход через промежуточный сервер (панель 1.7.12): набор перенаправлений сервера, проверка
// цепочки и её фоновая перепроверка. Список входов хранится у сервера-выхода
// (servers.relays), на промежуточном — контейнер novpn-relay со всеми его перенаправлениями.
import type { RelayItem, Server, ServerRelay } from '@novpn/shared';
import { parseEntryLine, relayKind } from '@novpn/shared';
import * as repo from '../repo.js';
import { sshApplyRelays, sshCheckRelay, sshHasSshAccess, REALITY_SNI, type RelaySpec } from './sshServer.js';
import { notifyAdmin } from './telegram.js';
import { fetchSubItems, probeItems, probeLink, probeProxy } from './entries.js';

/** Набор перенаправлений промежуточного сервера — из базы, в момент применения. */
export function relaySpecsOf(viaId: string): RelaySpec[] {
  return repo
    .relaysOnVia(viaId)
    .map(({ exit, relay }) => ({ port: relay.port, exitHost: exit.host, exitPort: exit.ports?.xray ?? repo.DEFAULT_PORTS.xray }));
}

/** Переприменить перенаправления после переустановки, переноса или смены адреса/порта сервера.
 *  Раньше проброс ставился только при добавлении входа: сервер-вход переустановили — на нём нет
 *  контейнера; у выхода сменили порт — вход шлёт на старый. Применять без перемен дёшево:
 *  скрипт выходит сразу и живых соединений не рвёт. */
export async function reapplyRelaysFor(server: Pick<Server, 'id' | 'relays'>): Promise<void> {
  const vias = new Set<string>();
  if (repo.relaysOnVia(server.id).length) vias.add(server.id);
  for (const r of server.relays ?? []) if (relayKind(r) === 'server') vias.add(r.viaServerId);
  for (const id of vias) {
    const via = repo.getServer(id);
    if (!via || via.detached || !(await sshHasSshAccess(id))) continue;
    try {
      await sshApplyRelays(via, () => relaySpecsOf(id));
    } catch (e) {
      repo.addJobError(via.name, `Входы через этот сервер не обновлены: ${e instanceof Error ? e.message : 'ошибка'}`);
    }
  }
}

/** Маска Reality выхода: из выданной ссылки (так точнее всего), иначе из настроек. */
export function relayCheckSni(exit: Server): string {
  for (const d of repo.listDevices()) {
    if (d.serverId !== exit.id || d.protocol !== 'xray' || !d.link) continue;
    const m = /[?&]sni=([^&#]+)/.exec(d.link);
    if (m) {
      try {
        return decodeURIComponent(m[1]!);
      } catch {
        /* следующую */
      }
    }
  }
  return exit.realityMask?.sni || REALITY_SNI;
}

/** Подписку-вход перечитываем не чаще раза в час (кнопка «Проверить» — сразу). */
export const SUB_REFETCH_MS = 60 * 60 * 1000;

/** Пауза перед повторной проверкой, если первая показала поломку (фоновая перепроверка). */
export const RELAY_SETTLE_MS = 20_000;

/** Проверить цепочку «промежуточный → выход → сайт-маска» и записать результат. Сам выход
 *  панель не трогает: его адрес может быть недоступен и ей.
 *
 *  24.12.2026: панель писала «ошибка SSH» и слала «вход перестал работать», хотя владелец
 *  сидел через этот вход: путь от панели (из дома) до серверов теряет пакеты, и один
 *  сорвавшийся SSH-вход считался поломкой входа. Теперь:
 *  - не зашли по SSH → `checkError`, прежний ok/error не трогаем (это не ответ о входе);
 *  - `settle` (фоновая перепроверка): поломку подтверждаем повтором через RELAY_SETTLE_MS. */
export async function checkRelayAndSave(
  exit: Server,
  relayId: string,
  opts: { settle?: boolean; settleMs?: number; refetch?: boolean } = {},
): Promise<Server | null> {
  const relay = (exit.relays ?? []).find((r) => r.id === relayId);
  if (!relay) return repo.getServer(exit.id);
  const kind = relayKind(relay);
  const via = kind === 'server' ? repo.getServer(relay.viaServerId) : null;
  // Подписку-вход перечитываем раз в час (или по просьбе), серверы проверяем каждый раз.
  let sub: Pick<ServerRelay, 'items' | 'fetchedAt' | 'fetchError'> | null = null;
  if (kind === 'sub' && relay.subUrl && (opts.refetch || !relay.fetchedAt || Date.now() - Date.parse(relay.fetchedAt) >= SUB_REFETCH_MS)) {
    const f = await fetchSubItems(relay.subUrl);
    const at = new Date().toISOString();
    // Сбой провайдера не стирает прежний список: вход должен пережить разовую ошибку.
    sub = f.items.length ? { items: f.items, fetchedAt: at, fetchError: null } : { items: relay.items ?? [], fetchedAt: at, fetchError: f.error };
  }
  type Outcome = { ok: boolean; error: string | null; ms?: number | null; items?: RelayItem[] } | { unchecked: string };
  const once = async (): Promise<Outcome> => {
    if (kind === 'server') {
      if (!via) return { ok: false, error: 'Промежуточный сервер удалён из панели.' };
      try {
        return await sshCheckRelay(via, relay.port, relayCheckSni(exit));
      } catch (e) {
        return { unchecked: `Не удалось проверить: ${e instanceof Error ? e.message : String(e)}` };
      }
    }
    if (kind === 'proxy') {
      const p = parseEntryLine(relay.url ?? '');
      if ('error' in p || p.kind !== 'proxy') return { ok: false, error: 'адрес прокси не разобрать' };
      const r = await probeProxy(p.proxy, { host: exit.host, port: exit.ports?.xray ?? repo.DEFAULT_PORTS.xray }, relayCheckSni(exit));
      return { ok: r.ok, error: r.error, ms: r.ms };
    }
    if (kind === 'link') {
      const r = await probeLink(relay.url ?? '');
      return { ok: r.ok, error: r.error, ms: r.ms };
    }
    const items = await probeItems(sub?.items ?? relay.items ?? []);
    const alive = items.filter((it) => it.ok);
    if (!items.length) return { ok: false, error: sub?.fetchError ?? relay.fetchError ?? 'в подписке нет серверов', items };
    return { ok: alive.length > 0, error: alive.length ? null : (items[0]?.error ?? 'ни один сервер подписки не отвечает'), items };
  };
  let res = await once();
  if (opts.settle && 'ok' in res && !res.ok && (via || kind !== 'server')) {
    // Проброс мог пропасть вместе с контейнером (переустановка сервера-входа, чистка Docker) —
    // ставим его заново до повтора. Если он на месте, скрипт ничего не трогает.
    if (via) await sshApplyRelays(via, () => relaySpecsOf(via.id)).catch(() => {});
    await new Promise((r) => setTimeout(r, opts.settleMs ?? RELAY_SETTLE_MS));
    const again = await once();
    // Повтор прошёл — сбой был случайным. Повтор не состоялся — первая поломка не подтверждена.
    res = 'ok' in again ? again : { unchecked: again.unchecked };
  }
  const fresh = repo.getServer(exit.id);
  if (!fresh) return null;
  const at = new Date().toISOString();
  const out = res;
  return repo.setServerRelays(
    fresh.id,
    (fresh.relays ?? []).map((r) => {
      if (r.id !== relayId) return r;
      const base = sub ? { ...r, ...sub } : r;
      if (!('ok' in out)) return { ...base, checkError: out.unchecked, checkedAt: at };
      return {
        ...base,
        ok: out.ok,
        error: out.error,
        checkError: null,
        checkedAt: at,
        ...(out.ms !== undefined ? { latencyMs: out.ms } : {}),
        ...(out.items ? { items: out.items } : {}),
      };
    }),
  );
}

/** Как часто перепроверять включённые входы в фоне. */
export const RELAY_RECHECK_MS = 10 * 60 * 1000;

/** Перепроверка включённых входов, у которых подошёл срок. Пропадание входа — сообщение
 *  админу (не чаще раза в 6 часов на вход); восстановление — тоже. */
export async function recheckDueRelays(now = Date.now()): Promise<number> {
  let n = 0;
  for (const exit of repo.listServers()) {
    if (exit.detached) continue;
    for (const relay of exit.relays ?? []) {
      if (!relay.enabled) continue;
      if (relay.checkedAt && now - Date.parse(relay.checkedAt) < RELAY_RECHECK_MS) continue;
      let title: string;
      if (relayKind(relay) === 'server') {
        const via = repo.getServer(relay.viaServerId);
        if (!via || via.detached || !(await sshHasSshAccess(via.id))) continue;
        title = `через «${via.name}»`;
      } else title = `«${relay.label || relay.name || 'вход'}»`;
      const before = relay.ok;
      const fresh = await checkRelayAndSave(exit, relay.id, { settle: true });
      n++;
      const after = (fresh?.relays ?? []).find((r) => r.id === relay.id);
      if (!after) continue;
      if (before !== false && after.ok === false) {
        void notifyAdmin(`Вход в «${exit.name}» ${title} перестал работать: ${after.error ?? 'нет ответа'}`, {
          key: `relay:${relay.id}`,
          minGapMs: 6 * 3600 * 1000,
        }).catch(() => {});
      } else if (before === false && after.ok === true) {
        void notifyAdmin(`Вход в «${exit.name}» ${title} снова работает.`, { key: `relay-ok:${relay.id}`, minGapMs: 0 }).catch(() => {});
      }
    }
  }
  return n;
}
