// Telegram-бот: работает через прокси (прод в РФ не достаёт api.telegram.org напрямую).
// Умеет: привязка по токену личной ссылки (/start <token>, deep-link из кабинета)
// или по 6-значному коду, пока он жив; и выдача конфига (/config).

import { ProxyAgent } from 'undici';
import * as repo from '../repo.js';
import { decryptSecret } from '../lib/crypto.js';
import { getServerProxy } from './keyvault.js';
import { issueForUser, revokeDeviceOnServer } from './issue.js';
import { accessStop, botFeedbackOn, parseContact, parseFeedbackPayload, stopMessage } from './access.js';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function getToken(): string {
  const enc = repo.getTelegramTokenEnc();
  if (!enc) return '';
  try {
    return decryptSecret(enc);
  } catch {
    return '';
  }
}

/** Серверы-прокси бота по порядку (галочки; прежний одиночный выбор — как список из одного). */
export function tgProxyServerIds(tg: { proxyServerIds?: string[]; proxyServerId?: string | null }): string[] {
  if (tg.proxyServerIds?.length) return [...new Set(tg.proxyServerIds)];
  return tg.proxyServerId ? [tg.proxyServerId] : [];
}

/** Прокси для Telegram по порядку попыток. 02.11.2026 бот ходил через прокси одного
 *  сервера, и когда Ригу заблокировали, оповещения админу молча не уходили. Теперь —
 *  все отмеченные серверы: не отвечает один, бот берёт следующий. */
export function resolveTgProxyUrls(): string[] {
  const tg = repo.getTelegram();
  if (!tg?.proxyOn) return [];
  const enc = encodeURIComponent;
  if (tg.proxySource === 'server') {
    const out: string[] = [];
    for (const id of tgProxyServerIds(tg)) {
      const srv = repo.getServer(id);
      if (!srv || srv.detached) continue;
      const p = getServerProxy(srv.host);
      if (!p) continue;
      if (p.httpsPort && p.httpsHost) out.push(`https://${enc(p.user)}:${enc(p.pass)}@${p.httpsHost}:${p.httpsPort}`);
      if (p.httpPort) out.push(`http://${enc(p.user)}:${enc(p.pass)}@${srv.host}:${p.httpPort}`);
    }
    return out;
  }
  const manual = manualTgProxyUrl(tg);
  return manual ? [manual] : [];
}

/** Последний прокси, через который Telegram ответил: с него начинаем следующую попытку. */
let preferredTgProxy: string | null = null;

/** Порядок попыток: сначала последний сработавший, затем остальные по списку. */
export function orderTgProxies(list: string[], preferred: string | null): string[] {
  return preferred && list.includes(preferred) ? [preferred, ...list.filter((u) => u !== preferred)] : list;
}

/** Прокси, через который сейчас стоит идти (для разовых запросов вроде загрузки файла). */
export function resolveTgProxyUrl(): string | null {
  return orderTgProxies(resolveTgProxyUrls(), preferredTgProxy)[0] ?? null;
}

function manualTgProxyUrl(tg: ReturnType<typeof repo.getTelegram>): string | null {
  const enc = encodeURIComponent;
  if (tg.proxyHost && tg.proxyPort && (tg.proxyType === 'http' || tg.proxyType === 'https')) {
    const encPass = (tg as unknown as { proxyPassEnc?: string }).proxyPassEnc;
    // decryptSecret бросает на нечитаемом шифртексте (сменился/потерялся
    // ENCRYPTION_KEY). Это НЕ должно ронять процесс через unhandledRejection —
    // отдаём прокси без пароля, вызывающий обработает отказ связи штатно.
    let pass = '';
    if (encPass) {
      try {
        pass = decryptSecret(encPass);
      } catch {
        pass = '';
      }
    }
    const authp = tg.proxyLogin ? `${enc(tg.proxyLogin)}:${enc(pass)}@` : '';
    return `${tg.proxyType}://${authp}${tg.proxyHost}:${tg.proxyPort}`;
  }
  return null;
}

// Пул соединений с прокси переиспользуем: раньше на КАЖДЫЙ вызов создавался
// новый ProxyAgent и не закрывался (~агент/25с при polling + по агенту на каждого
// получателя рассылки) — утечка сокетов вплоть до EMFILE. Держим по агенту на URL
// (их несколько — по одному на отмеченный сервер); выпавшие из списка закрываем.
const agents = new Map<string, ProxyAgent>();
function dispatcherFor(proxyUrl: string | null): ProxyAgent | undefined {
  if (!proxyUrl) return undefined;
  let a = agents.get(proxyUrl);
  if (!a) {
    a = new ProxyAgent(proxyUrl);
    agents.set(proxyUrl, a);
  }
  return a;
}
function pruneAgents(keep: string[]): void {
  for (const [url, a] of agents) {
    if (keep.includes(url)) continue;
    try {
      void a.close();
    } catch {
      /* игнор */
    }
    agents.delete(url);
  }
}

/** Код ошибки Telegram (429 и т.п.) и retry_after — для корректного backoff. */
export class TgApiError extends Error {
  constructor(message: string, readonly code?: number, readonly retryAfter?: number) {
    super(message);
  }
}

/** Вызов Telegram Bot API через прокси. `signal` — внешняя отмена (стоп бота). */
export async function tgApi<T = any>(
  method: string,
  params: Record<string, unknown> = {},
  tokenOverride?: string,
  signal?: AbortSignal,
): Promise<T> {
  const token = tokenOverride ?? getToken();
  if (!token) throw new Error('Токен бота не задан.');
  const list = resolveTgProxyUrls();
  pruneAgents(list);
  // Прокси по очереди: первым — последний сработавший. Не отвечает (сервер лёг или
  // заблокирован) — берём следующий отмеченный, а не молчим.
  const tries: Array<string | null> = list.length ? orderTgProxies(list, preferredTgProxy) : [null];
  const waitS = typeof params.timeout === 'number' ? params.timeout : 0;
  let lastErr: unknown = null;
  for (const proxyUrl of tries) {
    const timeout = AbortSignal.timeout((waitS + 15) * 1000);
    const opts: RequestInit & { dispatcher?: ProxyAgent } = {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(params),
      signal: signal ? AbortSignal.any([timeout, signal]) : timeout,
    };
    const disp = dispatcherFor(proxyUrl);
    if (disp) opts.dispatcher = disp;
    let r: Response;
    try {
      r = await fetch(`https://api.telegram.org/bot${token}/${method}`, opts);
    } catch (e) {
      if (signal?.aborted) throw e; // бота остановили — перебирать незачем
      lastErr = e;
      continue;
    }
    if (proxyUrl) preferredTgProxy = proxyUrl;
    const d = (await r.json()) as {
      ok: boolean;
      result?: T;
      description?: string;
      error_code?: number;
      parameters?: { retry_after?: number };
    };
    if (!d.ok) throw new TgApiError(d.description ?? 'Telegram error', d.error_code, d.parameters?.retry_after);
    return d.result as T;
  }
  throw lastErr instanceof Error ? lastErr : new Error('Telegram недоступен ни через один прокси.');
}

// Защита от перебора кодов через бота: не более N попыток на чат за окно.
const linkAttempts = new Map<number, { count: number; resetAt: number }>();
function linkGuard(chatId: number): boolean {
  const now = Date.now();
  const WINDOW = 10 * 60 * 1000;
  const MAX = 5;
  // Периодически подчищаем истёкшие записи, чтобы map не рос бесконечно.
  if (linkAttempts.size > 500) for (const [k, v] of linkAttempts) if (now > v.resetAt) linkAttempts.delete(k);
  const rec = linkAttempts.get(chatId);
  if (!rec || now > rec.resetAt) {
    linkAttempts.set(chatId, { count: 1, resetAt: now + WINDOW });
    return true;
  }
  if (rec.count >= MAX) return false;
  rec.count += 1;
  return true;
}

// ── Бот (long-polling) ──
const RESTART_DELAY_MS = 1200;
let running = false;
let offset = 0;
let loopId = 0;
let lastTokenSig = '';
let activeAbort: AbortController | null = null;

/** Дешёвая подпись токена (не сам секрет) — чтобы заметить смену бота. */
function tokenSig(token: string): string {
  return `${token.slice(0, 6)}:${token.length}`;
}

function saveBotUsername(username: string | undefined): void {
  if (!username) return;
  try {
    const cur = repo.getTelegram();
    if ((cur as { botUsername?: string }).botUsername === username) return;
    repo.saveTelegramRaw({ ...cur, botUsername: username });
  } catch {
    /* запись username не критична — не роняем бота */
  }
}

export function stopBot(): void {
  running = false;
  loopId += 1; // инвалидируем текущий цикл
  // Немедленно рвём висящий long-poll (getUpdates до 25с), иначе старый и новый
  // циклы спорят за getUpdates и Telegram отвечает 409.
  try {
    activeAbort?.abort();
  } catch {
    /* игнор */
  }
}

export async function startBot(): Promise<void> {
  // Чтение настроек/токена может бросить (SQLITE_BUSY при бэкапе, битая БД).
  // Не даём этому превратиться в unhandledRejection и уронить панель.
  let token = '';
  try {
    const tg = repo.getTelegram();
    token = getToken();
    if (!tg?.enabled || !token) return;
  } catch {
    return;
  }
  // Токен сменился → у нового бота своя нумерация update_id. Если оставить старый
  // (большой) offset, getUpdates молча подтверждает все апдейты нового бота и он
  // «мёртв» до перезапуска процесса. Сбрасываем offset при смене токена.
  const sig = tokenSig(token);
  if (sig !== lastTokenSig) {
    offset = 0;
    lastTokenSig = sig;
  }
  running = true;
  void pollLoop(++loopId);
}

export function restartBot(): void {
  stopBot();
  setTimeout(() => {
    startBot().catch((e) => console.error('[NoVPN] restartBot:', e instanceof Error ? e.message : e));
  }, RESTART_DELAY_MS);
}

async function pollLoop(myLoop: number): Promise<void> {
  let webhookCleared = false;
  while (running && myLoop === loopId) {
    const abort = new AbortController();
    activeAbort = abort;
    try {
      // Снимаем возможный webhook (иначе getUpdates даёт 409). Повторяем, пока не
      // выйдет: раньше это делалось один раз до цикла, и при недоступном прокси
      // webhook так и оставался → вечный 409, бот молчал навсегда.
      if (!webhookCleared) {
        await tgApi('deleteWebhook', { drop_pending_updates: false }, undefined, abort.signal);
        webhookCleared = true;
      }
      // Узнаём username, пока не знаем (для кнопки «Привязать Telegram» в кабинете).
      try {
        const cur = repo.getTelegram() as { botUsername?: string };
        if (!cur?.botUsername) {
          const me = await tgApi<{ username?: string }>('getMe', {}, undefined, abort.signal);
          saveBotUsername(me.username);
        }
      } catch {
        /* username узнаем на следующей итерации */
      }
      const updates = await tgApi<Array<Record<string, any>>>(
        'getUpdates',
        { offset, timeout: 25, allowed_updates: ['message', 'callback_query'] },
        undefined,
        abort.signal,
      );
      // Нас могли выключить/сменить, пока висел long-poll — не обрабатываем чужие апдейты.
      if (!running || myLoop !== loopId) break;
      for (const u of updates) {
        offset = (u.update_id as number) + 1;
        try {
          await handleUpdate(u);
        } catch {
          /* один сбойный апдейт не должен ронять цикл */
        }
        if (!running || myLoop !== loopId) break;
      }
    } catch (e) {
      if (!running || myLoop !== loopId) break; // отменили — тихо выходим
      // 409 Conflict — висит другой getUpdates или остался webhook: сбросим флаг,
      // на следующей итерации снова снимем webhook.
      const code = e instanceof TgApiError ? e.code : undefined;
      if (code === 409 || (e instanceof Error && /conflict/i.test(e.message))) webhookCleared = false;
      const retryMs = e instanceof TgApiError && e.retryAfter ? e.retryAfter * 1000 : 8000;
      await sleep(retryMs);
    }
  }
}

// Одновременно допускаем только одну рассылку: повторное нажатие «Отправить» не
// должно запускать вторую параллельно (кратное превышение лимитов Telegram).
let broadcasting = false;
const MSG_TIMEOUT_MS = 6000; // на одно сообщение (не 15с — чтобы мёртвый токен не вешал рассылку надолго)
const CONSEC_FAIL_ABORT = 5; // подряд столько провалов ⇒ токен/прокси мертвы, прекращаем

/** Экстренная рассылка всем активным привязанным пользователям (по одному сообщению).
 *  Последовательно, с паузой (лимит Telegram ~30 сообщений/сек). Заблокировавшие бота
 *  молча пропускаются. При мёртвом токене/прокси прекращает рано, а не висит часами. */
// Уведомления администратору (ошибки + ежедневная сводка) в его личный чат.
// Чат берём из настроек (adminTelegramChatId — свой Telegram-ID, узнаётся через /id).
// Управление осталось в веб-панели; сюда приходят ТОЛЬКО уведомления, не команды.
const notifyThrottle = new Map<string, number>();
export async function notifyAdmin(text: string, opts: { key?: string; minGapMs?: number } = {}): Promise<void> {
  let chatId = '';
  let enabled = false;
  try {
    chatId = String(repo.getSettings().adminTelegramChatId || '').trim();
    enabled = !!repo.getTelegram()?.enabled;
  } catch {
    return;
  }
  if (!enabled || !chatId || !getToken()) return;
  // Троттлинг одинаковых уведомлений (одна и та же ошибка каждую минуту → одно сообщение).
  const key = opts.key ?? text;
  const gap = opts.minGapMs ?? 5 * 60 * 1000;
  const now = Date.now();
  if (now - (notifyThrottle.get(key) ?? 0) < gap) return;
  notifyThrottle.set(key, now);
  if (notifyThrottle.size > 200) notifyThrottle.clear();
  try {
    await tgApi('sendMessage', { chat_id: chatId, text, disable_web_page_preview: true }, undefined, AbortSignal.timeout(15000));
  } catch (e) {
    // Бот/сеть недоступны — работу не роняем, но и не молчим: 20.12.2026 владелец не получил
    // уведомление, и понять, ушло ли оно, было не по чему. Отметка в «Логах» (warn — в Telegram
    // не пересылается, петли нет), не чаще раза в 30 минут.
    const now2 = Date.now();
    if (now2 - lastNotifyFailAt > 30 * 60 * 1000) {
      lastNotifyFailAt = now2;
      const why = e instanceof Error ? e.message : 'ошибка';
      try {
        repo.addJobError('панель', `Не удалось отправить уведомление в Telegram (${why.slice(0, 120)}): «${text.replace(/\s+/g, ' ').slice(0, 90)}»`, 'warn');
      } catch {
        /* журнал недоступен — тем более молчим */
      }
    }
  }
}
let lastNotifyFailAt = 0;

/** Личное уведомление пользователю. Молча ничего не делает, если бот выключен или
 *  человек не привязал Telegram: уведомление — приятное дополнение, а не операция,
 *  ради которой стоит ронять фоновую задачу. */
export async function notifyUser(userId: string, text: string): Promise<boolean> {
  try {
    if (!getToken() || !repo.getTelegram()?.enabled) return false;
    const chatId = repo.getTelegramChatId(userId);
    if (!chatId) return false;
    await tgApi('sendMessage', { chat_id: chatId, text, disable_web_page_preview: true }, undefined, AbortSignal.timeout(15000));
    return true;
  } catch {
    return false;
  }
}

/** Общий цикл рассылки по всем привязанным: надёжность (мьютекс, ретрай 429,
 *  пропуск заблокировавших, обрыв при мёртвой инфраструктуре) одна на все виды.
 *  `makeReq(chatId)` строит метод и параметры Telegram (текст или фото + флаги). */
async function broadcastLoop(
  makeReq: (chatId: number) => { method: string; params: Record<string, unknown> },
  logLabel: string,
): Promise<{ total: number; sent: number; failed: number; aborted: boolean }> {
  if (!getToken()) throw new Error('Бот не настроен: задайте токен в настройках Telegram.');
  let enabled = false;
  try {
    enabled = !!repo.getTelegram()?.enabled;
  } catch {
    enabled = false;
  }
  if (!enabled) throw new Error('Бот выключен. Включите бота в настройках Telegram и повторите.');
  if (broadcasting) throw new Error('Рассылка уже выполняется. Дождитесь её завершения.');
  broadcasting = true;
  let sent = 0;
  let failed = 0;
  let consecFail = 0;
  let aborted = false;
  let targets: Array<{ id: string; name: string; chatId: number }> = [];
  const send1 = async (chatId: number) => {
    const { method, params } = makeReq(chatId);
    await tgApi(method, params, undefined, AbortSignal.timeout(MSG_TIMEOUT_MS));
  };
  try {
    // Внутри try: если чтение целей бросит (SQLITE_BUSY при бэкапе), finally снимет
    // флаг — иначе мьютекс залип бы навсегда и все рассылки блокировались.
    targets = repo.listTelegramTargets();
    for (const t of targets) {
      try {
        await send1(t.chatId);
        sent += 1;
        consecFail = 0;
      } catch (e) {
        // 429 — превышение частоты: подождём retry_after и повторим один раз.
        if (e instanceof TgApiError && e.code === 429 && e.retryAfter) {
          await sleep(Math.min(e.retryAfter * 1000, 30000));
          try {
            await send1(t.chatId);
            sent += 1;
            consecFail = 0;
            await sleep(60);
            continue;
          } catch {
            /* повтор не удался — считаем провалом ниже */
          }
        }
        // Заблокировал/удалил бота (403), устаревший chat_id (400) — штатный случай:
        // Telegram ОТВЕТИЛ, значит токен и прокси живы. Такие адресаты просто
        // пропускаются и НЕ считаются в consecFail — иначе 5 подряд заблокировавших
        // бота (порядок целей произвольный) прервали бы всю рассылку (#9).
        // В consecFail попадают только признаки мёртвой инфраструктуры (таймаут/сеть/5xx).
        failed += 1;
        const definiteReply = e instanceof TgApiError && typeof e.code === 'number' && e.code >= 400 && e.code < 500;
        if (definiteReply) {
          consecFail = 0;
        } else {
          consecFail += 1;
          if (consecFail >= CONSEC_FAIL_ABORT) {
            aborted = true;
            break;
          }
        }
      }
      await sleep(60); // ~16 сообщений/сек — с запасом под лимит Telegram
    }
  } finally {
    broadcasting = false;
  }
  repo.addLog(
    `${logLabel}: отправлено ${sent} из ${targets.length}${failed ? `, не доставлено ${failed}` : ''}${aborted ? ' (прервана: бот/прокси недоступны)' : ''}`,
  );
  return { total: targets.length, sent, failed, aborted };
}

export async function broadcastToLinked(text: string): Promise<{ total: number; sent: number; failed: number; aborted: boolean }> {
  const body = text.trim();
  if (!body) throw new Error('Пустое сообщение.');
  return broadcastLoop(
    (chatId) => ({ method: 'sendMessage', params: { chat_id: chatId, text: body, disable_web_page_preview: true } }),
    'Экстренная рассылка',
  );
}

type KbBtn = { text: string; callback_data: string } | { text: string; url: string };
type Kb = Array<Array<KbBtn>>;

async function send(chatId: number | string, text: string, opts: { markdown?: boolean; kb?: Kb } = {}): Promise<void> {
  try {
    await tgApi('sendMessage', {
      chat_id: chatId,
      text,
      ...(opts.markdown ? { parse_mode: 'Markdown' } : {}),
      ...(opts.kb ? { reply_markup: { inline_keyboard: opts.kb } } : {}),
      disable_web_page_preview: true,
    });
  } catch {
    /* игнор */
  }
}

/** Навигация по меню БЕЗ засорения чата: если действие пришло из нажатия кнопки
 *  (есть message_id), редактируем существующее сообщение вместо новой стопки. При
 *  ошибке (сообщение слишком старое / идентичное) — фолбэк на обычную отправку. */
async function editOrSend(chatId: number, msgId: number | undefined, text: string, opts: { kb?: Kb } = {}): Promise<void> {
  if (msgId != null) {
    try {
      await tgApi('editMessageText', {
        chat_id: chatId,
        message_id: msgId,
        text,
        reply_markup: { inline_keyboard: opts.kb ?? [] },
        disable_web_page_preview: true,
      });
      return;
    } catch {
      /* сообщение устарело/идентично/удалено — уходим на send */
    }
  }
  await send(chatId, text, opts);
}

/** Идентификатор пользователя Telegram для привязки. */
function handleOf(from: Record<string, any>, chatId: number): string {
  return from?.username ? `@${from.username}` : `id:${chatId}`;
}

/** Разбор команды бота. Учитывает суффикс @botname (Telegram добавляет его в
 *  группах и подсказках) и отделяет полезную нагрузку. `/configfoo` командой НЕ
 *  считается. */
export function parseCommand(text: string): { name: 'start' | 'menu' | 'config' | 'id'; payload: string } | null {
  const m = /^\/(start|menu|config|id)(?:@\S+)?(?:\s+([\s\S]*))?$/i.exec(text);
  if (!m) return null;
  return { name: m[1]!.toLowerCase() as 'start' | 'menu' | 'config' | 'id', payload: (m[2] ?? '').trim() };
}

function siteUrl(): string {
  const d = repo.getSettings()?.domain || '';
  return d ? (/^https?:\/\//i.test(d) ? d : `https://${d}`) : '';
}

/** Персональная ссылка пользователя на сайт (детальная настройка). Открывается в браузере. */
function siteUrlForUser(user: { id: string }): string | null {
  const base = repo.publicBaseUrl();
  const tok = repo.getAccessToken(user.id);
  return base && tok ? `${base}/k/${tok}` : null;
}

/** Как привязать Telegram — ответ тем, кого бот ещё не знает. Раньше была одна строка
 *  «откройте личный кабинет на сайте» — без адреса сайта и без шагов (владелец 21.12.2026:
 *  «так ты сайт дай… что за сайт для начала?»). */
export function linkHelp(lead: string, base: string, brand: string): { text: string; kb: Kb } {
  const host = base.replace(/^https?:\/\//i, '');
  const text =
    `${lead}\n\n` +
    `Чтобы я вас узнал, привяжите Telegram — это делается один раз:\n\n` +
    `1️⃣ Откройте свой личный кабинет ${brand} — по личной ссылке, которую прислал администратор` +
    (host ? ` (сайт ${host}).` : '.') +
    `\n2️⃣ Нажмите там «Привязать Telegram».\n` +
    `3️⃣ Telegram вернёт вас сюда — нажмите «Запустить».\n\n` +
    `После этого здесь можно получать настройки для подключения, смотреть свои устройства и инструкции.\n\n` +
    `Нет личной ссылки — напишите администратору.`;
  return { text, kb: base ? [[{ text: `🌐 Открыть ${host}`, url: base }]] : [] };
}

async function sendLinkHelp(chatId: number, lead: string): Promise<void> {
  const h = linkHelp(lead, repo.publicBaseUrl(), repo.brandName());
  const kb = [...h.kb, ...adminContactKb()];
  await send(chatId, h.text, kb.length ? { kb } : {});
}

/** Кнопка «написать администратору»: через бота, если админ разрешил, иначе — контакт из
 *  настроек. Ни того, ни другого — без кнопки. */
function adminContactKb(): Kb {
  if (botFeedbackOn()) return [[{ text: '✍️ Написать администратору', callback_data: 'fb' }]];
  const c = parseContact(repo.getSettings().contactUrl);
  // Telegram не принимает mailto: в кнопках — почту показываем текстом (stopMessage).
  return c && /^https?:/i.test(c.url) ? [[{ text: `✍️ ${c.label}`, url: c.url }]] : [];
}

// ── Обратная связь: человек пишет боту, админ получает и отвечает через «Ответить» ──
// Включается галочкой в настройках (botFeedback). Работает и для тех, у кого доступ закрыт:
// им она нужнее всех.
const FB_STATE_MS = 15 * 60_000;
const FB_MAX_PER_HOUR = 10;
const feedbackState = new Map<number, { userId: string | null; at: number }>();
const feedbackSent = new Map<number, number[]>();

function feedbackActive(chatId: number): { userId: string | null; at: number } | null {
  const st = feedbackState.get(chatId);
  if (!st) return null;
  if (Date.now() - st.at > FB_STATE_MS) {
    feedbackState.delete(chatId);
    return null;
  }
  return st;
}

/** Не больше FB_MAX_PER_HOUR сообщений в час с одного чата — админу не должен идти поток. */
export function feedbackAllowed(chatId: number, now = Date.now()): boolean {
  if (feedbackSent.size > 500) for (const [k, v] of feedbackSent) if (!v.some((t) => now - t < 3600_000)) feedbackSent.delete(k);
  const recent = (feedbackSent.get(chatId) ?? []).filter((t) => now - t < 3600_000);
  if (recent.length >= FB_MAX_PER_HOUR) {
    feedbackSent.set(chatId, recent);
    return false;
  }
  feedbackSent.set(chatId, [...recent, now]);
  return true;
}

async function startFeedback(chatId: number, userId: string | null): Promise<void> {
  if (!botFeedbackOn()) {
    await send(chatId, 'Сейчас написать администратору через бота нельзя. Свяжитесь с ним так, как обычно.', { kb: adminContactKb() });
    return;
  }
  if (feedbackState.size > 500) for (const k of [...feedbackState.keys()]) feedbackActive(k);
  feedbackState.set(chatId, { userId, at: Date.now() });
  await send(chatId, '✍️ Напишите сообщение — передам администратору. Можно приложить картинку или файл.\n\nПередумали — /cancel');
}

/** Кто пишет и что у него с доступом — чтобы админу не искать человека в панели. */
export function feedbackHeader(user: Parameters<typeof accessStop>[0] & { name: string } | null, from: Record<string, any>): string {
  const nick = from?.username ? `@${from.username}` : [from?.first_name, from?.last_name].filter(Boolean).join(' ') || 'без имени';
  if (!user) return `✉️ Сообщение от ${nick} — в панели не найден`;
  const stop = accessStop(user);
  return `✉️ Сообщение от «${user.name}» (${nick})${stop ? `\n${stop.title}` : ''}`;
}

async function forwardFeedback(chatId: number, msg: Record<string, any>, st: { userId: string | null }): Promise<void> {
  const admin = Number(String(repo.getSettings().adminTelegramChatId ?? '').trim());
  if (!admin || !botFeedbackOn()) {
    feedbackState.delete(chatId);
    await send(chatId, 'Сейчас написать администратору через бота нельзя.');
    return;
  }
  if (!feedbackAllowed(chatId)) {
    await send(chatId, 'Слишком много сообщений подряд. Подождите немного — администратор уже получил предыдущие.');
    return;
  }
  const user = st.userId ? repo.getUser(st.userId) : findUser(chatId, handleOf(msg.from ?? {}, chatId));
  const head = feedbackHeader(user, msg.from ?? {});
  const tail = '\n\n↩️ Чтобы ответить, нажмите на это сообщение → «Ответить».';
  const remember = (id: unknown) => {
    if (typeof id === 'number') repo.saveFeedbackMessage({ adminChatId: admin, adminMsgId: id, chatId, userId: user?.id ?? null });
  };
  try {
    const text = typeof msg.text === 'string' ? msg.text.trim() : '';
    if (text) {
      const r = await tgApi<{ message_id?: number }>('sendMessage', { chat_id: admin, text: `${head}\n\n${text.slice(0, 3500)}${tail}`, disable_web_page_preview: true });
      remember(r?.message_id);
    } else {
      const h = await tgApi<{ message_id?: number }>('sendMessage', { chat_id: admin, text: `${head}${tail}` });
      remember(h?.message_id);
      const c = await tgApi<{ message_id?: number }>('copyMessage', { chat_id: admin, from_chat_id: chatId, message_id: msg.message_id });
      remember(c?.message_id);
    }
  } catch {
    await send(chatId, 'Не получилось передать сообщение. Попробуйте ещё раз через несколько минут.');
    return;
  }
  feedbackState.set(chatId, { userId: st.userId, at: Date.now() });
  await send(chatId, '✅ Передал администратору. Ответ придёт сюда же.\n\nМожно дописать ещё, а можно вернуться в /menu.');
}

/** Админ нажал «Ответить» на сообщении человека. true — это был ответ, и он обработан. */
async function answerFeedback(chatId: number, msg: Record<string, any>): Promise<boolean> {
  const to = msg.reply_to_message?.message_id;
  if (typeof to !== 'number') return false;
  const target = repo.getFeedbackMessage(chatId, to);
  if (!target) return false;
  try {
    const text = typeof msg.text === 'string' ? msg.text.trim() : '';
    if (text) await tgApi('sendMessage', { chat_id: target.chatId, text: `💬 Ответ администратора:\n\n${text.slice(0, 3900)}` });
    else {
      await tgApi('sendMessage', { chat_id: target.chatId, text: '💬 Ответ администратора:' });
      await tgApi('copyMessage', { chat_id: target.chatId, from_chat_id: chatId, message_id: msg.message_id });
    }
    // Человек, скорее всего, ответит сразу — не заставляем снова жать кнопку.
    if (botFeedbackOn()) feedbackState.set(target.chatId, { userId: target.userId, at: Date.now() });
    await send(chatId, '✅ Отправлено.');
  } catch (e) {
    await send(chatId, e instanceof TgApiError && e.code === 403 ? 'Не доставлено: человек остановил бота.' : 'Не доставлено: Telegram не ответил. Попробуйте ещё раз.');
  }
  return true;
}

/** Клавиатура под сообщением с конфигом: «Открыть на сайте» (URL) + приложения + меню. */
function siteButtonKb(user: { id: string }): Kb {
  const kb: Kb = [];
  const url = siteUrlForUser(user);
  if (url) kb.push([{ text: '🌐 Открыть на сайте', url }]);
  kb.push([{ text: '⬇️ Приложения', callback_data: 'apps' }, { text: '‹ Меню', callback_data: 'menu' }]);
  return kb;
}

const PROTO_LABEL: Record<string, string> = { xray: 'Xray (VLESS)', amneziawg: 'AmneziaWG' };

// Идентификация по неизменяемому chat_id (безопасно от подмены @username);
// handle — только фолбэк для legacy-привязок без chat_id.
function findUser(chatId: number, handle: string) {
  return repo.findBotUser(chatId, handle);
}

function mainMenu(user: { name: string; deviceLimit: number | null; id: string }): { text: string; kb: Kb } {
  // Лимит устройств общий (1.7.17): приложения по подписке + конфиги AmneziaWG.
  const used = repo.countUserDevices(user.id);
  const hasXray = repo.countActiveDevices(user.id, 'xray') > 0;
  const text =
    `Меню — ${user.name}\n` +
    (hasXray ? 'Xray-подписка: активна\n' : '') +
    `Устройств: ${used}${user.deviceLimit != null ? ` из ${user.deviceLimit}` : ' (без лимита)'}\n\n` +
    `Выберите действие:`;
  const kb: Kb = [
    [{ text: '➕ Получить конфиг', callback_data: 'getcfg' }],
    [
      { text: '📱 Мои устройства', callback_data: 'devices' },
      { text: '📖 Как подключить', callback_data: 'howto' },
    ],
    [{ text: '⬇️ Приложения', callback_data: 'apps' }],
  ];
  const siteLink = siteUrlForUser(user);
  if (siteLink) kb.push([{ text: '🌐 Открыть на сайте', url: siteLink }]);
  kb.push(...adminContactKb());
  return { text, kb };
}

async function showMenu(chatId: number, user: { name: string; deviceLimit: number | null; id: string }, msgId?: number): Promise<void> {
  const m = mainMenu(user);
  await editOrSend(chatId, msgId, m.text, { kb: m.kb });
}

// ── Админская рассылка через бота ──
// Админ (adminTelegramChatId) шлёт /broadcast, затем ОДНИМ сообщением текст и/или
// картинку с подписью; бот показывает превью и по кнопке рассылает всем — обычно
// или «тихо» (без звука, для ночи). Состояние держим в памяти процесса бота.
type BroadcastDraft = { stage: 'compose' } | { stage: 'confirm'; photo?: string; caption?: string; text?: string };
const broadcastState = new Map<number, BroadcastDraft>();

function isAdminChat(chatId: number): boolean {
  const a = Number(String(repo.getSettings().adminTelegramChatId || '').trim());
  return !!a && a === chatId;
}

async function startBroadcast(chatId: number): Promise<void> {
  broadcastState.set(chatId, { stage: 'compose' });
  await send(
    chatId,
    'Рассылка всем привязанным пользователям.\n\nПришлите ОДНИМ сообщением текст и/или картинку (картинку — с подписью). Для отмены: /cancel',
  );
}

async function captureBroadcast(chatId: number, msg: Record<string, any>): Promise<void> {
  if (typeof msg.text === 'string' && /^\/cancel(@\w+)?$/i.test(msg.text.trim())) {
    broadcastState.delete(chatId);
    await send(chatId, 'Рассылка отменена.');
    return;
  }
  const photos = Array.isArray(msg.photo) ? msg.photo : null;
  const photo = photos && photos.length ? String(photos[photos.length - 1].file_id) : undefined;
  const caption = typeof msg.caption === 'string' ? msg.caption : undefined;
  const text = typeof msg.text === 'string' ? msg.text.trim() : undefined;
  if (!photo && !text) {
    await send(chatId, 'Пусто. Пришлите текст или картинку с подписью. Для отмены: /cancel');
    return;
  }
  broadcastState.set(chatId, { stage: 'confirm', photo, caption, text });
  const kb: Kb = [
    [{ text: '📣 Отправить всем', callback_data: 'bc:send' }],
    [{ text: '🌙 Тихо (без звука)', callback_data: 'bc:silent' }],
    [{ text: 'Отмена', callback_data: 'bc:cancel' }],
  ];
  const preview = photo ? `Картинка${caption ? ` + подпись:\n\n${caption}` : ' (без подписи)'}` : `Текст:\n\n${text}`;
  await send(chatId, `Проверьте рассылку 👇\n\n${preview}\n\nОтправить всем?`, { kb });
}

async function runBroadcast(chatId: number, silent: boolean): Promise<void> {
  const d = broadcastState.get(chatId);
  if (!d || d.stage !== 'confirm') {
    await send(chatId, 'Нечего отправлять. Начните заново: /broadcast');
    return;
  }
  broadcastState.delete(chatId);
  await send(chatId, silent ? 'Отправляю тихо…' : 'Отправляю…');
  try {
    const r = d.photo
      ? await broadcastLoop(
          (cid) => ({ method: 'sendPhoto', params: { chat_id: cid, photo: d.photo, caption: d.caption || undefined, disable_notification: silent } }),
          'Рассылка администратора',
        )
      : await broadcastLoop(
          (cid) => ({ method: 'sendMessage', params: { chat_id: cid, text: (d.text || '').trim(), disable_web_page_preview: true, disable_notification: silent } }),
          'Рассылка администратора',
        );
    await send(
      chatId,
      `Готово. Отправлено ${r.sent} из ${r.total}${r.failed ? `, не доставлено ${r.failed}` : ''}${r.aborted ? ' (прервано: бот/прокси недоступны)' : ''}.`,
    );
  } catch (e) {
    await send(chatId, `Не удалось разослать: ${e instanceof Error ? e.message : 'ошибка'}`);
  }
}

export async function handleUpdate(u: Record<string, any>): Promise<void> {
  if (u.callback_query) return handleCallback(u.callback_query);
  const msg = u.message ?? u.edited_message;
  if (!msg) return;
  // Только личные чаты. Привязка в группе навесила бы аккаунт на весь чат: любой
  // участник получал бы конфиги и список устройств чужого пользователя.
  if (msg.chat?.type && msg.chat.type !== 'private') return;
  const chatId = msg.chat.id as number;
  if (u.message && isAdminChat(chatId) && (await answerFeedback(chatId, msg))) return;
  // Админ в режиме составления рассылки — ЛЮБОЕ сообщение (в т.ч. фото без текста)
  // считаем контентом рассылки.
  if (isAdminChat(chatId) && broadcastState.get(chatId)?.stage === 'compose') {
    return captureBroadcast(chatId, msg);
  }
  // Человек пишет администратору: всё, что не команда, уходит ему (правку сообщения не шлём —
  // пришёл бы дубль). Команда заканчивает разговор.
  const fb = feedbackActive(chatId);
  if (fb && u.message) {
    if (typeof msg.text !== 'string' || !/^\//.test(msg.text.trim())) return forwardFeedback(chatId, msg, fb);
    feedbackState.delete(chatId);
    if (/^\/cancel(@\w+)?$/i.test(msg.text.trim())) return send(chatId, 'Хорошо, ничего не отправляю.');
  }
  if (typeof msg.text !== 'string') return;
  const text = (msg.text as string).trim();
  // /broadcast и /cancel — только для администратора.
  if (isAdminChat(chatId)) {
    if (/^\/broadcast(@\w+)?$/i.test(text)) return startBroadcast(chatId);
    if (/^\/cancel(@\w+)?$/i.test(text) && broadcastState.has(chatId)) {
      broadcastState.delete(chatId);
      return send(chatId, 'Рассылка отменена.');
    }
  }
  const handle = handleOf(msg.from ?? {}, chatId);

  // Команды меню/конфига для уже привязанных. Строгий разбор: «/config» — это
  // команда (с опциональным @botname), а «/configfoo» — нет. «/start <payload>» —
  // это привязка, обрабатываем её ниже.
  const cmd = parseCommand(text);
  // /id — узнать свой Telegram ID (работает всегда, даже без привязки). Нужен, чтобы
  // передать администратору для выдачи доступа/админки по ID.
  if (cmd?.name === 'id') {
    await send(chatId, `Ваш Telegram ID: ${chatId}\n\nСкопируйте его и передайте администратору — по нему можно выдать доступ или права в панели.`);
    return;
  }
  if (cmd && cmd.name !== 'start') {
    const linked = findUser(chatId, handle);
    if (linked) {
      if (cmd.name === 'config') return startGetConfig(chatId, linked);
      return showMenu(chatId, linked);
    }
  }

  // Привязка. Основной способ — переход из кабинета по кнопке: там deep-link
  // /start <токен>. Токен длинный и не подбирается. Короткий код тоже принимаем,
  // пока он ещё жив у мигрированных пользователей.
  let payload = '';
  if (cmd?.name === 'start') {
    payload = cmd.payload;
    // Кнопка «Написать администратору» из приложения или со страницы подписки.
    const fbStart = parseFeedbackPayload(payload);
    if (fbStart) return startFeedback(chatId, fbStart.userId ?? findUser(chatId, handle)?.id ?? null);
    if (!payload) {
      const linked = findUser(chatId, handle);
      if (linked) return showMenu(chatId, linked);
      await sendLinkHelp(chatId, `👋 Привет! Я бот ${repo.brandName()}.`);
      return;
    }
  } else if (cmd) {
    // /menu, /config и т.п. без привязки — подсказываем, как привязаться.
    await sendLinkHelp(chatId, 'Сначала привяжите Telegram — так я узнаю, чей это аккаунт.');
    return;
  } else {
    payload = text;
  }

  // Привязка по 6-значному коду — только для тех, у кого вход по коду СЕЙЧАС
  // разрешён (не истёк), и с защитой от перебора (иначе бот — открытый брутфорс
  // 10^6 кодов с угоном чужого аккаунта). Личная ссылка (длинный токен) не
  // подбирается — для неё ограничений нет.
  let user = null as ReturnType<typeof repo.getUserByAccessToken>;
  if (/^\d{6}$/.test(payload)) {
    if (!linkGuard(chatId)) {
      await send(chatId, 'Слишком много попыток. Попробуйте позже или откройте личную ссылку с сайта.');
      return;
    }
    const cand = repo.getUserByCode(payload);
    const until = cand ? repo.getCodeLoginUntil(cand.id) : null;
    if (cand && until && new Date(until) > new Date()) user = cand;
  } else {
    user = repo.getUserByAccessToken(payload);
  }
  if (!user) {
    const linked = findUser(chatId, handle);
    if (linked) return showMenu(chatId, linked);
    await sendLinkHelp(chatId, 'Не получилось привязать: ссылка устарела или уже использована.');
    return;
  }
  repo.updateUserFields(user.id, { telegram: handle });
  repo.setTelegramChatId(user.id, chatId);
  repo.addHistory(user.id, `Привязан Telegram: ${handle}`);
  await send(chatId, `✅ Готово, ${user.name}! Telegram привязан — теперь я вас знаю.`);
  await showMenu(chatId, user);
}

async function handleCallback(cb: Record<string, any>): Promise<void> {
  // Всегда «гасим» кнопку, чтобы у пользователя не крутился спиннер.
  try {
    await tgApi('answerCallbackQuery', { callback_query_id: cb.id });
  } catch {
    /* игнор */
  }
  const chat = cb.message?.chat;
  const chatId = chat?.id as number | undefined;
  // Устаревший callback без message (Telegram отдал только inline_message_id) или
  // нажатие в группе — ничего сделать не можем/не должны.
  if (typeof chatId !== 'number' || (chat?.type && chat.type !== 'private')) return;
  const data = String(cb.data ?? '');
  // Кнопки рассылки — админские, до привязки пользователя (админ может им не быть).
  if (data.startsWith('bc:') && isAdminChat(chatId)) {
    if (data === 'bc:send') void runBroadcast(chatId, false).catch(() => {});
    else if (data === 'bc:silent') void runBroadcast(chatId, true).catch(() => {});
    else if (data === 'bc:cancel') {
      broadcastState.delete(chatId);
      await send(chatId, 'Рассылка отменена.');
    }
    return;
  }
  const handle = handleOf(cb.from ?? {}, chatId);
  const user = findUser(chatId, handle);
  // Написать администратору может и тот, кого бот не знает.
  if (data === 'fb') return startFeedback(chatId, user?.id ?? null);
  if (!user) {
    await sendLinkHelp(chatId, 'Сначала привяжите Telegram — так я узнаю, чей это аккаунт.');
    return;
  }
  repo.setTelegramChatId(user.id, chatId); // бэкофилл chat_id для рассылки
  repo.noteUserRequest(user.id);
  const msgId = typeof cb.message?.message_id === 'number' ? (cb.message.message_id as number) : undefined;
  if (data === 'menu') return showMenu(chatId, user, msgId);
  if (data === 'getcfg') return startGetConfig(chatId, user, msgId);
  // Выпуск не блокирует poll-loop: SSH может тянуться 30–60с, и await заморозил бы бота
  // для ВСЕХ. issueAndSend сам шлёт «Выпускаю…» и результат/ошибку — запускаем в фоне.
  if (data.startsWith('proto:')) {
    void issueAndSend(chatId, user, data.slice(6) as 'xray' | 'amneziawg').catch(() => {});
    return;
  }
  if (data === 'devices') return sendDevices(chatId, user, msgId);
  if (data.startsWith('del:')) return confirmDeleteDevice(chatId, user, data.slice(4), msgId);
  if (data.startsWith('delyes:')) {
    // Отзыв на сервере идёт по SSH (может тянуться) — в фоне, не блокируя poll-loop.
    void deleteDevice(chatId, user, data.slice(7), msgId).catch(() => {});
    return;
  }
  if (data === 'howto') return sendHowto(chatId, user, msgId);
  if (data === 'apps') return sendApps(chatId, user, msgId);
}

/** Подтверждение удаления конфига (F). Проверяем владение прежде чем предлагать. */
async function confirmDeleteDevice(chatId: number, user: ReturnType<typeof findUser> & object, deviceId: string, msgId?: number): Promise<void> {
  const d = repo.getDevice(deviceId);
  if (!d || d.userId !== user.id) return sendDevices(chatId, user, msgId);
  await editOrSend(chatId, msgId, `Удалить конфиг «${d.name}» (${PROTO_LABEL[d.protocol] ?? d.protocol})?\n\nДоступ по нему сразу перестанет работать. Это действие необратимо — при необходимости выпустите новый конфиг.`, {
    kb: [
      [{ text: '🗑 Да, удалить', callback_data: `delyes:${d.id}` }],
      [{ text: '‹ Отмена', callback_data: 'devices' }],
    ],
  });
}

/** Удаление конфига через бота: реальный отзыв на сервере + отметка в БД (как в
 *  веб-кабинете). Сервер недоступен → revoke_pending, sync повторит (ключ не осиротеет). */
async function deleteDevice(chatId: number, user: ReturnType<typeof findUser> & object, deviceId: string, msgId?: number): Promise<void> {
  const d = repo.getDevice(deviceId);
  if (!d || d.userId !== user.id) return sendDevices(chatId, user, msgId);
  await editOrSend(chatId, msgId, `Удаляю «${d.name}»…`);
  const revoked = await revokeDeviceOnServer(d.id);
  repo.updateDeviceFields(d.id, revoked ? { is_active: 0, revoked_at: repo.nowIso(), revoke_pending: 0 } : { is_active: 0, revoked_at: null, revoke_pending: 1 });
  repo.addHistory(user.id, `Удалён конфиг «${d.name}» через Telegram`);
  if (!revoked) await send(chatId, 'Сервер сейчас недоступен — доступ снят, отзыв на сервере повторится автоматически.');
  await sendDevices(chatId, user, msgId);
}

async function startGetConfig(chatId: number, user: ReturnType<typeof findUser> & object, msgId?: number): Promise<void> {
  const stop = accessStop(user);
  if (stop) return void send(chatId, `${stop.title}\n\n${stopMessage(stop, parseContact(repo.getSettings().contactUrl))}`, { kb: adminContactKb() });
  // Лимит устройств НЕ проверяем здесь: переиспользование существующего Xray-конфига
  // (подписка одна на все устройства) лимитом не считается, а раньше эта пред-проверка
  // ложно блокировала выдачу «своего же» конфига пользователю на лимите. Единый
  // источник правды — issueForUser; для AWG он корректно откажет с понятным текстом.
  // Сервер, на котором реально выпустим. Берём первый РАБОЧИЙ (существующий и не
  // отвязанный) из allowedServers, а не слепо [0]: иначе удалённый/отвязанный сервер
  // первым в списке ломал выдачу, хотя дальше есть живые.
  const server = user.allowedServers.map((sid) => repo.getServer(sid)).find((s) => !!s && !s.detached) ?? null;
  if (!server) return void send(chatId, 'Для вашего доступа не назначен рабочий сервер. Обратитесь к администратору.');
  const serverId = server.id;
  // Предлагаем ТОЛЬКО протоколы, установленные на этом сервере (как в веб-визарде) —
  // иначе выбор гарантированно упирался бы в «сервер не поддерживает протокол».
  const protos = (user.allowedProtocols.filter((p) => p === 'xray' || p === 'amneziawg') as Array<'xray' | 'amneziawg'>).filter((p) =>
    server.protocols.includes(p),
  );
  if (protos.length === 0) return void send(chatId, 'На вашем сервере нет доступных вам протоколов. Обратитесь к администратору.');
  if (protos.length === 1) {
    void issueAndSend(chatId, user, protos[0]!).catch(() => {}); // в фоне, не блокируя poll-loop
    return;
  }
  const kb: Kb = protos.map((p) => [{ text: PROTO_LABEL[p]!, callback_data: `proto:${p}` }]);
  kb.push([{ text: '‹ Меню', callback_data: 'menu' }]);
  await editOrSend(chatId, msgId, 'Какой протокол выпустить?', { kb });
}

const escHtml = (s: string): string => s.replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]!));
const safeFileName = (s: string): string =>
  ((s || 'config').replace(/[^\p{L}\p{N}._-]+/gu, '_').replace(/^[._-]+|[._-]+$/g, '').slice(0, 40) || 'config');

/** Конфиг моноширинным блоком — в Telegram копируется по тапу (нажал → скопировалось).
 *  Экранируем HTML (безопасно: ссылки/.conf без спецсимволов, но на всякий случай).
 *  block=true → <pre> (многострочный, с кнопкой копирования у блока). */
async function sendCopyable(chatId: number, caption: string, payload: string, opts: { block?: boolean; kb?: Kb } = {}): Promise<boolean> {
  const body = opts.block ? `<pre>${escHtml(payload)}</pre>` : `<code>${escHtml(payload)}</code>`;
  const text = caption ? `${escHtml(caption)}\n\n${body}` : body;
  try {
    await tgApi('sendMessage', {
      chat_id: chatId,
      text,
      parse_mode: 'HTML',
      disable_web_page_preview: true,
      ...(opts.kb ? { reply_markup: { inline_keyboard: opts.kb } } : {}),
    });
    return true;
  } catch {
    return false;
  }
}

/** Отправить конфиг ФАЙЛОМ (собирается на лету из текста, на диске не хранится).
 *  Через прокси-диспетчер бота, как tgApi, но multipart (sendDocument). */
async function sendDocumentText(chatId: number, filename: string, content: string, caption: string, kb?: Kb): Promise<boolean> {
  const token = getToken();
  if (!token) return false;
  try {
    const form = new FormData();
    form.append('chat_id', String(chatId));
    form.append('document', new Blob([content], { type: 'text/plain; charset=utf-8' }), filename);
    if (caption) form.append('caption', caption);
    if (kb) form.append('reply_markup', JSON.stringify({ inline_keyboard: kb }));
    const req: RequestInit & { dispatcher?: ProxyAgent } = { method: 'POST', body: form, signal: AbortSignal.timeout(30000) };
    const disp = dispatcherFor(resolveTgProxyUrl());
    if (disp) req.dispatcher = disp;
    const r = await fetch(`https://api.telegram.org/bot${token}/sendDocument`, req);
    const d = (await r.json()) as { ok?: boolean };
    return !!d?.ok;
  } catch {
    return false;
  }
}

async function issueAndSend(chatId: number, user: ReturnType<typeof findUser> & object, protocol: 'xray' | 'amneziawg'): Promise<void> {
  if (!user.allowedProtocols.includes(protocol)) return void send(chatId, 'Этот протокол вам недоступен.');
  // Первый РАБОЧИЙ сервер (существующий и не отвязанный), а не слепо [0].
  const okServer = user.allowedServers.map((sid) => repo.getServer(sid)).find((s) => !!s && !s.detached) ?? null;
  if (!okServer) return void send(chatId, 'Для вашего доступа не назначен рабочий сервер. Обратитесь к администратору.');
  const serverId = okServer.id;
  await send(chatId, `Выпускаю конфиг (${PROTO_LABEL[protocol]})…`);
  const siteKb = siteButtonKb(user);
  try {
    const out = await issueForUser(user, 'Telegram', serverId, protocol);
    if (protocol === 'xray') {
      // Подписочная модель, как в кабинете: одна ссылка-подписка на ВСЕ устройства
      // (приложение само тянет и обновляет конфиги со всех разрешённых серверов).
      // Продвинутый режим (глоб. настройка, по умолчанию вкл) → /full: обход белых
      // списков + аварийный фоллбэк. Та же логика, что в веб-кабинете.
      const base = out.subscriptionUrl ?? repo.subscriptionUrl(user.id) ?? out.link ?? '';
      const advanced = repo.getSettings().xrayWhitelist !== false;
      // /full добавляем ТОЛЬКО к настоящей ссылке-подписке (…/sub/<токен>), а не к
      // запасному vless://-конфигу, иначе получился бы битый vless://…/full.
      const subUrl = advanced && base.includes('/sub/') && !base.endsWith('/full') ? `${base}/full` : base;
      // Ссылка моноширинным блоком — нажал по ней в Telegram → скопировалось.
      const ok = await sendCopyable(chatId, '✅ Готово! Подписка Xray (одна на все устройства). Нажмите на ссылку ниже — она скопируется:', subUrl);
      if (!ok) {
        await send(chatId, 'Не удалось отправить ссылку. Откройте личный кабинет на сайте.', { kb: siteKb });
        return;
      }
      await send(
        chatId,
        '📖 Как подключить (Xray):\n1. Скопируйте ссылку выше (тап по ней).\n2. Откройте приложение Happ или V2RayTun → «+» → «Добавить подписку / Импорт из буфера».\n3. Вставьте ссылку → подключитесь.',
        { kb: siteKb },
      );
      return;
    }
    // AmneziaWG: два способа — ссылка vpn:// (копировать) и файл .conf (скачать).
    const conf = out.conf ?? '';
    const fname = `NoVPN-${safeFileName(user.name)}.conf`;
    let anySent = false;
    // 1) vpn:// — копируемый (для приложения AmneziaVPN, импорт в один тап).
    if (out.vpnKey) {
      anySent = (await sendCopyable(chatId, '✅ Готово! Способ 1 — ссылка vpn:// для приложения AmneziaVPN. Нажмите — скопируется:', out.vpnKey)) || anySent;
    }
    // 2) .conf ФАЙЛОМ (для приложения AmneziaWG). Собирается на лету, не хранится.
    if (conf) {
      const fileOk = await sendDocumentText(chatId, fname, conf, '📎 Способ 2 — файл конфигурации для приложения AmneziaWG (импорт из файла).');
      // Фолбэк, если файл не ушёл: тем же конфигом текстом (копируется по тапу).
      // ВАЖНО: считаем доставку успешной ТОЛЬКО если файл ИЛИ фолбэк реально отправились —
      // иначе ниже уйдёт инструкция «как подключить», а конфига у человека не будет.
      const textOk = fileOk || (await sendCopyable(chatId, 'Файл не отправился — вот конфиг текстом, сохраните как .conf:', conf, { block: true }));
      if (fileOk || textOk) anySent = true;
    }
    if (!anySent) {
      await send(chatId, 'Не удалось отправить конфиг. Откройте личный кабинет на сайте.', { kb: siteKb });
      return;
    }
    await send(
      chatId,
      '📖 Как подключить (AmneziaWG):\n• Приложение AmneziaVPN — откройте ссылку vpn:// (импорт в один тап).\n• Приложение AmneziaWG — импортируйте файл .conf выше.',
      { kb: siteKb },
    );
  } catch (e) {
    await send(chatId, 'Не удалось выпустить конфиг: ' + (e instanceof Error ? e.message : 'ошибка') + '\nПопробуйте ещё раз чуть позже.', {
      kb: [[{ text: 'Повторить', callback_data: `proto:${protocol}` }], [{ text: '‹ Меню', callback_data: 'menu' }]],
    });
  }
}

async function sendDevices(chatId: number, user: ReturnType<typeof findUser> & object, msgId?: number): Promise<void> {
  const devices = repo.listDevicesOfUser(user.id).filter((d) => d.isActive);
  if (devices.length === 0) {
    await editOrSend(chatId, msgId, 'У вас пока нет активных конфигов.', { kb: [[{ text: '➕ Получить конфиг', callback_data: 'getcfg' }], [{ text: '‹ Меню', callback_data: 'menu' }]] });
    return;
  }
  const lines = devices.map((d, i) => {
    const srv = repo.getServer(d.serverId);
    return `${i + 1}. ${d.name} — ${PROTO_LABEL[d.protocol] ?? d.protocol}${srv ? ` · ${srv.name}` : ''}`;
  });
  // Кнопка удаления на каждый конфиг (F): нажатие → подтверждение → отзыв на сервере.
  const kb: Kb = devices.map((d, i) => [{ text: `🗑 Удалить #${i + 1} — ${d.name}`, callback_data: `del:${d.id}` }]);
  kb.push([{ text: '➕ Получить конфиг', callback_data: 'getcfg' }, { text: '‹ Меню', callback_data: 'menu' }]);
  await editOrSend(chatId, msgId, `📱 Ваши устройства (${devices.length}):\n\n` + lines.join('\n'), { kb });
}

async function sendHowto(chatId: number, user: ReturnType<typeof findUser> & object, msgId?: number): Promise<void> {
  const protos = user.allowedProtocols;
  const parts: string[] = ['📖 Как подключить', ''];
  if (protos.includes('xray')) {
    parts.push(
      '▸ Xray (Happ / V2RayTun):',
      '1. «Получить конфиг» → придёт ссылка-подписка.',
      '2. Скопируйте её (тап по ссылке в сообщении).',
      '3. В приложении: «+» → «Добавить подписку / Импорт из буфера» → вставьте.',
      '',
    );
  }
  if (protos.includes('amneziawg')) {
    parts.push(
      '▸ AmneziaWG:',
      '• AmneziaVPN — откройте ссылку vpn:// (импорт в один тап).',
      '• AmneziaWG — импортируйте файл .conf.',
      '',
    );
  }
  parts.push('Нажмите «Получить конфиг» и следуйте шагам. Для детальной настройки — «Открыть на сайте».');
  const kb: Kb = [[{ text: '➕ Получить конфиг', callback_data: 'getcfg' }, { text: '⬇️ Приложения', callback_data: 'apps' }]];
  const siteLink = siteUrlForUser(user);
  if (siteLink) kb.push([{ text: '🌐 Открыть на сайте', url: siteLink }]);
  kb.push([{ text: '‹ Меню', callback_data: 'menu' }]);
  await editOrSend(chatId, msgId, parts.join('\n'), { kb });
}

async function sendApps(chatId: number, user: ReturnType<typeof findUser> & object, msgId?: number): Promise<void> {
  // Показываем приложения ТОЛЬКО под протокол, который человек себе уже выдал
  // (Amnezia-конфиг → Amnezia-приложения, Xray → Xray). Если конфига ещё нет —
  // по разрешённым протоколам (что можно выпустить).
  const hasXray = repo.countActiveDevices(user.id, 'xray') > 0;
  const hasAwg = repo.countActiveDevices(user.id, 'amneziawg') > 0;
  const none = !hasXray && !hasAwg;
  const showXray = hasXray || (none && user.allowedProtocols.includes('xray'));
  const showAwg = hasAwg || (none && user.allowedProtocols.includes('amneziawg'));
  const apps = repo.listApps().filter((a) => a.enabled);

  const nameLink = (a: { client: string; source: string; platforms: Array<{ url?: string | null }> }): string => {
    const link = a.source || a.platforms.find((p) => p.url)?.url || '';
    return `• ${a.client}${link ? ` — ${link}` : ''}`;
  };
  const desktopUrl = apps.find((a) => a.id === 'novpn-desktop')?.platforms.find((p) => p.platform === 'Windows')?.url || '';

  const parts: string[] = ['⬇️ Приложения', ''];
  if (showXray) {
    parts.push('▸ Для Xray-подписки:');
    if (desktopUrl) parts.push(`🖥 Компьютер (Windows) — NoVPN Desktop, наше приложение: ${desktopUrl}`);
    parts.push('📱 Телефон и остальное:');
    parts.push(...apps.filter((a) => a.compat.includes('xray') && a.id !== 'novpn-desktop').map(nameLink));
    parts.push('');
  }
  if (showAwg) {
    parts.push('▸ Для AmneziaWG:');
    parts.push(...apps.filter((a) => a.compat.includes('amneziawg') || a.compat.includes('amnezia-app')).map(nameLink));
    parts.push('');
  }
  parts.push('Выбрать приложение под вашу систему (Android / iOS / компьютер) удобнее на сайте.');
  const kb: Kb = [];
  const url = siteUrlForUser(user);
  if (url) kb.push([{ text: '🌐 Открыть на сайте', url }]);
  kb.push([{ text: '‹ Меню', callback_data: 'menu' }]);
  await editOrSend(chatId, msgId, parts.join('\n').replace(/\n{3,}/g, '\n\n').trim(), { kb });
}
