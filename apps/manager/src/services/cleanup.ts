// Автоочистка людей (1.10.0): ни подключений, ни попыток дольше N дней (настройка
// «Удалять людей без активности», по умолчанию год). Сначала предупреждаем администратора,
// через неделю — удаляем тем же путём, что кнопка «Удалить».

import { INACTIVE_DELETE_DAYS_DEFAULT } from '@novpn/shared';
import * as repo from '../repo.js';
import { deleteUserEverywhere } from './issue.js';
import { notifyAdmin } from './telegram.js';

const CHECK_GAP_MS = 6 * 3600_000;
/** За один заход удаляем немного: снятие доступа идёт по SSH, а цикл синхронизации общий. */
const REMOVE_PER_PASS = 10;
let lastCheckAt = 0;

const list = (items: repo.InactiveUser[]): string =>
  items.slice(0, 15).map((u) => `• ${u.name} — ${u.idleDays} дн.`).join('\n') + (items.length > 15 ? `\n…и ещё ${items.length - 15}` : '');

export function inactiveDeleteDays(): number {
  const v = repo.getSettings().inactiveDeleteDays;
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : INACTIVE_DELETE_DAYS_DEFAULT;
}

export async function cleanupInactiveUsers(opts: { force?: boolean; now?: number } = {}): Promise<{ warned: number; removed: number }> {
  const now = opts.now ?? Date.now();
  if (!opts.force && now - lastCheckAt < CHECK_GAP_MS) return { warned: 0, removed: 0 };
  lastCheckAt = now;
  const days = inactiveDeleteDays();
  const due = repo.inactiveUsersDue(days, now);
  if (due.warn.length) {
    for (const u of due.warn) repo.markInactiveWarned(u.id, new Date(now).toISOString());
    repo.addLog(`Без активности: ${due.warn.map((u) => u.name).join(', ')} — будут удалены через ${repo.INACTIVE_WARN_DAYS} дн.`);
    void notifyAdmin(
      `🧹 ${repo.brandName()}: давно не пользуются и не пытались подключиться:\n${list(due.warn)}\n\n` +
        `Через ${repo.INACTIVE_WARN_DAYS} дней панель их удалит. Чтобы оставить — откройте карточку человека и сохраните её, ` +
        `или поменяйте срок в «Настройки → Безопасность».`,
      { key: `inactive-warn:${now}`, minGapMs: 0 },
    ).catch(() => {});
  }
  const removed: repo.InactiveUser[] = [];
  for (const u of due.remove.slice(0, REMOVE_PER_PASS)) {
    await deleteUserEverywhere(u.id);
    repo.addLog(`Удалён без активности: «${u.name}» (${u.idleDays} дн. без подключений и попыток)`);
    removed.push(u);
  }
  if (removed.length)
    void notifyAdmin(`🧹 ${repo.brandName()}: удалены без активности дольше ${days} дн.:\n${list(removed)}`, { key: `inactive-del:${now}`, minGapMs: 0 }).catch(() => {});
  return { warned: due.warn.length, removed: removed.length };
}
