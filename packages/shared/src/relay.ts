// Вход через промежуточный сервер: как вариант называется у человека. Одна функция и для
// подписки (панель), и для предпросмотра в админке — чтобы админ видел ровно то, что
// покажет приложение.
//
// Приложения NoVPN (Windows, Android) чистят имя сервера из подписки:
//  - ведущие значки (флаг, эмодзи) сохраняют;
//  - в тексте оставляют только буквы, цифры, пробел и «- _ # . ·»;
//  - берут всё до первого « · » (дальше — приписка профиля «Умная маршрутизация»).
// Поэтому своё название чистим тем же правилом и без «·».

import type { RelayKind, ServerRelay } from './types.js';

/** Значок обхода по умолчанию — видно, что это не прямой вход. */
export const RELAY_DEFAULT_ICON = '🔀';
export const RELAY_NAME_MAX = 40;

const isIconCp = (cp: number): boolean => cp >= 0x2600 || cp === 0xfe0f || cp === 0x200d || cp === 0x20e3;

/** Своё название варианта так, как его покажет приложение. Пусто — название по умолчанию. */
export function cleanRelayName(raw: string | null | undefined): string {
  const kept = Array.from(String(raw ?? ''))
    .filter((c) => /[\p{L}\p{N}]/u.test(c) || ' -_#.'.includes(c))
    .join('');
  return kept.split(/\s+/).filter(Boolean).join(' ').slice(0, RELAY_NAME_MAX).trim();
}

/** Значок — только эмодзи (до 4 символов вместе с флагом/модификаторами), иначе null. */
export function cleanRelayIcon(raw: string | null | undefined): string | null {
  const s = String(raw ?? '').trim();
  if (!s) return '';
  const cps = Array.from(s);
  if (cps.length > 8 || !cps.every((c) => isIconCp(c.codePointAt(0)!))) return null;
  return s;
}

/** Флаг страны из поля «Страна» сервера («🇫🇷 Франция» → «🇫🇷»). */
export function countryFlagOf(country: string | null | undefined): string {
  return (country || '').trim().match(/^(\p{Regional_Indicator}{2})/u)?.[1] ?? '';
}

/**
 * Имя варианта «через промежуточный» в подписке: флаг страны выхода + значок (по умолчанию
 * 🔀) + своё название или «<выход> через <промежуточный>». Флаг первым — по нему Happ
 * рисует страну.
 */
export function relayRemark(
  exit: { name: string; country?: string | null },
  relay: { name?: string | null; icon?: string | null },
  viaName: string,
): string {
  const icon = relay.icon === '' ? '' : relay.icon || RELAY_DEFAULT_ICON;
  const title = cleanRelayName(relay.name) || cleanRelayName(`${exit.name} через ${viaName}`) || 'Сервер';
  const head = countryFlagOf(exit.country) + icon;
  return head ? `${head} ${title}` : title;
}

// ── входы всех видов (панель 1.8.0) ──


/** Вид входа; записи до 1.8.0 — через наш сервер. */
export const relayKind = (r: Pick<ServerRelay, 'kind'>): RelayKind => r.kind ?? 'server';

/** Сколько входов у одного сервера и серверов в одной подписке-входе. Каждый вход —
 *  вариант в подписке у каждого человека, так что больше не нужно. */
export const RELAY_MAX = 30;
export const RELAY_SUB_MAX = 20;

/** Вид входа словами (подпись в админке). */
export const ENTRY_KIND_TITLE: Record<RelayKind, string> = {
  server: 'через наш сервер',
  proxy: 'прокси',
  link: 'чужой сервер',
  sub: 'подписка',
};

/** Ключ сервера подписки-входа: от ссылки без имени (#…). Короткий и устойчивый, пока
 *  у продавца не поменялись адрес или ключ. */
export function relayItemKey(url: string): string {
  const base = url.split('#')[0]!.trim();
  let h = 0x811c9dc5;
  for (let i = 0; i < base.length; i++) {
    h ^= base.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(36);
}

/** Вариант входа в подписке: `входId` или `входId.ключСервера` (у подписки-входа). Идёт в
 *  serverId варианта («выход~вариант») и в `?via=`. */
export const relayVariantId = (relayId: string, itemKey?: string | null): string => (itemKey ? `${relayId}.${itemKey}` : relayId);

/** Все варианты входов сервера (id как в `relayVariantId`): у подписки-входа — по серверу
 *  из неё, у остальных — сам вход. Для выбора основного пути и его проверки. */
export function relayVariantIds(relays: ReadonlyArray<ServerRelay>): string[] {
  const out: string[] = [];
  for (const r of relays) {
    if (relayKind(r) === 'sub') for (const it of r.items ?? []) out.push(relayVariantId(r.id, it.key));
    else out.push(r.id);
  }
  return out;
}

/** Вариант относится ко входу `relayId` (сам вход или сервер его подписки). */
export const variantOfRelay = (variantId: string, relayId: string): boolean => variantId === relayId || variantId.startsWith(`${relayId}.`);
