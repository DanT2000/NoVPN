// Вход через промежуточный сервер (панель 1.7.12): набор перенаправлений сервера, проверка
// цепочки и её фоновая перепроверка. Список входов хранится у сервера-выхода
// (servers.relays), на промежуточном — контейнер novpn-relay со всеми его перенаправлениями.
import type { Server } from '@novpn/shared';
import * as repo from '../repo.js';
import { sshCheckRelay, sshHasSshAccess, REALITY_SNI, type RelaySpec } from './sshServer.js';
import { notifyAdmin } from './telegram.js';

/** Набор перенаправлений промежуточного сервера — из базы, в момент применения. */
export function relaySpecsOf(viaId: string): RelaySpec[] {
  return repo
    .relaysOnVia(viaId)
    .map(({ exit, relay }) => ({ port: relay.port, exitHost: exit.host, exitPort: exit.ports?.xray ?? repo.DEFAULT_PORTS.xray }));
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
  opts: { settle?: boolean; settleMs?: number } = {},
): Promise<Server | null> {
  const relay = (exit.relays ?? []).find((r) => r.id === relayId);
  if (!relay) return repo.getServer(exit.id);
  const via = repo.getServer(relay.viaServerId);
  type Outcome = { ok: boolean; error: string | null } | { unchecked: string };
  const once = async (): Promise<Outcome> => {
    if (!via) return { ok: false, error: 'Промежуточный сервер удалён из панели.' };
    try {
      return await sshCheckRelay(via, relay.port, relayCheckSni(exit));
    } catch (e) {
      return { unchecked: `Не удалось проверить: ${e instanceof Error ? e.message : String(e)}` };
    }
  };
  let res = await once();
  if (opts.settle && 'ok' in res && !res.ok && via) {
    await new Promise((r) => setTimeout(r, opts.settleMs ?? RELAY_SETTLE_MS));
    const again = await once();
    // Повтор прошёл — сбой был случайным. Повтор не состоялся — первая поломка не подтверждена.
    res = 'ok' in again ? again : { unchecked: again.unchecked };
  }
  const fresh = repo.getServer(exit.id);
  if (!fresh) return null;
  const at = new Date().toISOString();
  return repo.setServerRelays(
    fresh.id,
    (fresh.relays ?? []).map((r) =>
      r.id !== relayId
        ? r
        : 'ok' in res
          ? { ...r, ok: res.ok, error: res.error, checkError: null, checkedAt: at }
          : { ...r, checkError: res.unchecked, checkedAt: at },
    ),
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
      const via = repo.getServer(relay.viaServerId);
      if (!via || via.detached || !(await sshHasSshAccess(via.id))) continue;
      const before = relay.ok;
      const fresh = await checkRelayAndSave(exit, relay.id, { settle: true });
      n++;
      const after = (fresh?.relays ?? []).find((r) => r.id === relay.id);
      if (!after) continue;
      if (before !== false && after.ok === false) {
        void notifyAdmin(`Вход в «${exit.name}» через «${via.name}» перестал работать: ${after.error ?? 'нет ответа'}`, {
          key: `relay:${relay.id}`,
          minGapMs: 6 * 3600 * 1000,
        }).catch(() => {});
      } else if (before === false && after.ok === true) {
        void notifyAdmin(`Вход в «${exit.name}» через «${via.name}» снова работает.`, { key: `relay-ok:${relay.id}`, minGapMs: 0 }).catch(() => {});
      }
    }
  }
  return n;
}
