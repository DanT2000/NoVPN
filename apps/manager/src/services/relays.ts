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

/** Проверить цепочку «промежуточный → выход → сайт-маска» и записать результат. Сам выход
 *  панель не трогает: его адрес может быть недоступен и ей. */
export async function checkRelayAndSave(exit: Server, relayId: string): Promise<Server | null> {
  const relay = (exit.relays ?? []).find((r) => r.id === relayId);
  if (!relay) return repo.getServer(exit.id);
  const via = repo.getServer(relay.viaServerId);
  let res: { ok: boolean; error: string | null };
  if (!via) res = { ok: false, error: 'Промежуточный сервер удалён из панели.' };
  else {
    try {
      res = await sshCheckRelay(via, relay.port, relayCheckSni(exit));
    } catch (e) {
      res = { ok: false, error: `Не удалось проверить: ${e instanceof Error ? e.message : String(e)}` };
    }
  }
  const fresh = repo.getServer(exit.id);
  if (!fresh) return null;
  return repo.setServerRelays(
    fresh.id,
    (fresh.relays ?? []).map((r) => (r.id === relayId ? { ...r, ok: res.ok, error: res.error, checkedAt: new Date().toISOString() } : r)),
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
      const fresh = await checkRelayAndSave(exit, relay.id);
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
