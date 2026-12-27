// Почему человеку закрыт доступ и куда ему писать. Один источник правды для подписки
// (заглушка вместо серверов), meta.json приложений NoVPN, страницы в браузере и кабинета.

import crypto from 'node:crypto';
import { config } from '../config.js';
import * as repo from '../repo.js';

export interface AccessStop {
  type: 'disabled' | 'expired' | 'traffic';
  /** Короткая строка — ею же называется «сервер»-заглушка в чужих приложениях. */
  title: string;
  /** Одна-две фразы для карточки, объявления и страницы. */
  text: string;
}

export interface AccessContact {
  url: string;
  /** Надпись на кнопке. */
  label: string;
  /** Коротко, чтобы было видно и там, где кнопки нет: «t.me/nick», адрес почты, сайт. */
  hint: string;
}

interface AccessUser {
  isActive: boolean;
  expiresAt?: string | null;
  trafficLimitGb?: number | null;
  trafficUsedGb?: number | null;
  resetPolicy?: string;
}

const dayRu = (iso: string): string =>
  new Date(iso).toLocaleDateString('ru-RU', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'Europe/Moscow' });

/** null — доступ открыт. Порядок: отключён → срок → трафик. */
export function accessStop(u: AccessUser): AccessStop | null {
  if (!u.isActive) return { type: 'disabled', title: '⛔ Доступ отключён', text: 'Доступ отключён администратором.' };
  if (u.expiresAt && new Date(u.expiresAt) < new Date())
    return { type: 'expired', title: '⏳ Срок доступа истёк', text: `Срок доступа закончился ${dayRu(u.expiresAt)}.` };
  if (u.trafficLimitGb != null && (u.trafficUsedGb ?? 0) >= u.trafficLimitGb)
    return {
      type: 'traffic',
      title: '📦 Лимит трафика исчерпан',
      text:
        `Израсходовано ${(u.trafficUsedGb ?? 0).toFixed(1)} из ${u.trafficLimitGb} ГБ.` +
        (u.resetPolicy === 'monthly' ? ' Доступ вернётся сам в начале следующего месяца.' : ''),
    };
  return null;
}

/** Разобрать контакт из настроек: ссылка, @ник, t.me/ник или почта. null — не распознан. */
export function parseContact(raw: string | null | undefined): AccessContact | null {
  const s = String(raw ?? '').trim();
  if (!s || s.length > 300 || /\s/.test(s)) return null;
  const nick = /^@([A-Za-z0-9_]{4,32})$/.exec(s);
  if (nick) return { url: `https://t.me/${nick[1]}`, label: 'Написать в Telegram', hint: `@${nick[1]}` };
  if (/^(mailto:)?[^\s@/:]+@[^\s@/]+\.[^\s@/.]{2,}$/i.test(s)) {
    const mail = s.replace(/^mailto:/i, '');
    return { url: `mailto:${mail}`, label: 'Написать на почту', hint: mail };
  }
  let u: URL;
  try {
    u = new URL(/^https?:\/\//i.test(s) ? s : `https://${s}`);
  } catch {
    return null;
  }
  if (!/^https?:$/.test(u.protocol) || !/\.[a-zа-яё0-9-]{2,}$/i.test(u.hostname) || u.username || u.password) return null;
  const tg = /^(www\.)?(t\.me|telegram\.me)$/i.test(u.hostname);
  if (tg) u.protocol = 'https:';
  return {
    url: u.toString(),
    label: tg ? 'Написать в Telegram' : 'Написать администратору',
    hint: (u.host + (u.pathname === '/' ? '' : u.pathname)).slice(0, 60),
  };
}

// Подпись ссылки «написать через бота»: токен кабинета в неё не кладём — ссылка уходит в
// приложение по токену ПОДПИСКИ, а он кабинет открывать не должен.
const FB_SIG_LEN = 16;
function feedbackSig(userId: string): string {
  return crypto.createHmac('sha256', config.encryptionKey || 'novpn-dev').update(`feedback:${userId}`).digest('hex').slice(0, FB_SIG_LEN);
}

/** Параметр /start для бота: «fb» — без имени, «fb-<id>-<подпись>» — бот знает, кто пишет. */
export function feedbackPayload(userId?: string | null): string {
  const p = userId ? `fb-${userId}-${feedbackSig(userId)}` : 'fb';
  // Telegram пропускает в /start до 64 знаков A-Za-z0-9_-.
  return /^[\w-]{1,64}$/.test(p) ? p : 'fb';
}

/** Разбор параметра /start: null — это не обратная связь. */
export function parseFeedbackPayload(payload: string): { userId: string | null } | null {
  if (payload === 'fb') return { userId: null };
  const m = /^fb-([\w-]+)-([0-9a-f]{16})$/.exec(payload);
  if (!m) return null;
  const want = Buffer.from(feedbackSig(m[1]!));
  const got = Buffer.from(m[2]!);
  return { userId: want.length === got.length && crypto.timingSafeEqual(want, got) ? m[1]! : null };
}

/** Можно ли сейчас писать администратору через бота. */
export function botFeedbackOn(): boolean {
  const s = repo.getSettings();
  const tg = repo.getTelegram();
  return s.botFeedback === true && !!tg?.enabled && !!repo.getTelegramTokenEnc() && !!String(s.adminTelegramChatId ?? '').trim();
}

/** Куда писать: контакт из настроек, иначе бот (если админ разрешил), иначе никуда —
 *  тогда говорим просто «обратитесь к администратору», без кнопки. */
export function contactFor(userId?: string | null): AccessContact | null {
  const own = parseContact(repo.getSettings().contactUrl);
  if (own) return own;
  const bot = repo.getTelegram()?.botUsername;
  if (!bot || !botFeedbackOn()) return null;
  return { url: `https://t.me/${bot}?start=${feedbackPayload(userId)}`, label: 'Написать администратору', hint: `t.me/${bot}` };
}

/** Полный текст для человека: причина и что делать. */
export function stopMessage(stop: { text: string }, contact: AccessContact | null): string {
  return `${stop.text} ${contact ? `Напишите администратору: ${contact.hint}` : 'Обратитесь к администратору.'}`;
}
