// Встроенные правила AutoRoute — то, что обязано быть в умном профиле независимо от
// внешних источников. Сейчас это Telegram: MTProto ходит на IP дата-центров БЕЗ DNS,
// доменные правила его не видят, а в списках источников его подсети встречаются лишь
// отдельными /32 (владелец: «Telegram через умную не работает»).
//
// Основа — официальный https://core.telegram.org/resources/cidr.txt (сам URL из России
// недоступен, поэтому зашит, а не скачивается). Но официальным списком дело не
// исчерпывается: часть боевых сетей мессенджера в нём отсутствует, и на них Telegram
// работал «через раз». Каждый диапазон ниже сверен по RIPE RDAP — источник и дата в
// комментарии. Автообновление поверх этого делают источники «Telegram · подсети»
// (см. сидирование в db.ts): туда попадает то, что появится позже.
import type { ParsedRule } from './routingRules.js';

export const BUILTIN_SOURCE_ID = 'rs_builtin';
export const BUILTIN_SOURCE_TITLE = 'Встроенные · Telegram и нейросети';

export const TELEGRAM_CIDRS: string[] = [
  // Официальный cidr.txt (сверено 28.08.2026).
  '91.105.192.0/23',
  '91.108.4.0/22',
  '91.108.8.0/22',
  '91.108.12.0/22',
  '91.108.16.0/22',
  '91.108.20.0/22',
  '91.108.56.0/22',
  '149.154.160.0/20',
  '185.76.151.0/24',
  '2001:67c:4e8::/48',
  '2001:b28:f23c::/48',
  '2001:b28:f23d::/48',
  '2001:b28:f23f::/48',
  '2a0a:f280::/32',
  // В официальном списке ИХ НЕТ, а трафик туда идёт. RDAP RIPE, 28.08.2026:
  // 5.28.192.0/18 — TELEGRAM-MESSENGER-INFRA-NET (проверены все /21 внутри диапазона);
  '5.28.192.0/18',
  // 95.161.64.0/20 — TM-SUBNETS, те же контакты (TMI12-RIPE, ND2624-RIPE), что и у
  // 91.108.4.0/22 «Telegram_Messenger_Network»; подтверждается и данными AS62041.
  '95.161.64.0/20',
];

export const TELEGRAM_DOMAINS: string[] = [
  'telegram.org',
  'telegram.me',
  't.me',
  'telesco.pe',
  'tdesktop.com',
  'telegram.dog',
  'telegra.ph',
  'tg.dev',
  'tx.me',
  'cdn-telegram.org',
  'comments.app',
  'graph.org',
  'contest.com',
  'usercontent.dev',
  // Когда до дата-центров не достучаться напрямую, клиент ищет их адреса через
  // DoH-резолверы — это его штатный обход блокировки (ConnectionsManager.java:
  // dns.google.com/resolve, mozilla.cloudflare-dns.com/dns-query, плюс Firebase).
  // Если эти запросы идут мимо туннеля и блокируются, приложение не может
  // восстановиться — ровно то самое «Telegram работает через раз».
  // cloudflare-dns.com уже приходит из базы AutoRoute и покрывает mozilla-поддомен.
  'dns.google.com',
  'dns.google',
  'firebaseremoteconfig.googleapis.com',
];

/** ChatGPT/OpenAI: домены, которых нет ни в одном внешнем списке, а без них сервис
 *  ведёт себя так, будто «у вас другой IP». Основные (`openai.com`, `chatgpt.com`)
 *  приходят из базы и покрывают поддомены суффиксом — здесь только пробелы.
 *  `challenges.cloudflare.com` СЮДА НЕ ДОБАВЛЕН намеренно: он общий для тысяч сайтов,
 *  и завернув его в туннель, мы сломали бы проверку у российских сайтов, которые идут
 *  напрямую (их капча решалась бы с зарубежного адреса). */
export const OPENAI_DOMAINS: string[] = [
  'openai.org',
  'featuregates.org',
  'statsigapi.net',
  // Редактор кода мы отправили напрямую (см. DIRECT_DOMAINS и пресеты приложений), а его
  // ИИ-помощники обязаны идти через туннель — разделить их по имени процесса нельзя,
  // расширения работают внутри того же Code.exe. Значит, разделяем по доменам.
  'cursor.com',
  // Copilot В БАЗЕ есть, но не влезал в потолок 24 000 доменов телефонного конфига:
  // `api.githubcopilot.com` проходил, а сам `githubcopilot.com` — уже нет. Та же
  // ловушка, что была с Telegram. Встроенные правила идут первыми и потолок их не режет.
  'githubcopilot.com',
  'copilot-proxy.githubusercontent.com',
  'copilot-telemetry.githubusercontent.com',
];

/** Claude и Claude Code (Anthropic): сервис из России не работает, и ВСЁ его хозяйство
 *  обязано идти через туннель — независимо от того, что сегодня лежит во внешних
 *  списках (владелец 16.12.2026: «свои добавим поверх»). Основные домены во внешней
 *  базе есть, но база меняется без нас; здесь — гарантия, плюс пробелы, найденные по
 *  журналу движка: телеметрия Claude Code (`http-intake.logs.us5.datadoghq.com`)
 *  уходила напрямую, а оплата и поддержка в базе покрыты лишь отдельными хостами
 *  (`buy.stripe.com`, `downloads.intercomcdn.com`).
 *  `challenges.cloudflare.com` и здесь НЕ добавляем — см. OPENAI_DOMAINS. */
export const CLAUDE_DOMAINS: string[] = [
  'anthropic.com',
  'claude.ai',
  'claude.com',
  'claude.site',
  'claudeusercontent.com',
  'clau.de',
  // Телеметрия и ошибки Claude Code / Claude Desktop.
  'datadoghq.com',
  'sentry.io',
  // Оплата подписки и чат поддержки.
  'stripe.com',
  'stripe.network',
  'intercom.io',
  'intercomcdn.com',
];

/** Нейросети и их хозяйство — ВСЕГДА через VPN, независимо от внешних списков
 *  (владелец 21.12.2026: «все нейросети… категорично»). В тот день ChatGPT в Edge
 *  писал «у вас другой IP»: внешняя база chatgpt.com содержала, но правила — не
 *  гарантия, если домен из базы выпадет или упрётся в потолок телефонного конфига.
 *  Встроенные идут первыми и потолок их не режет. Тот же состав зашит в NoVPN Desktop
 *  (core.rs, AI_DOMAINS) — там он стоит выше списков и приложений «напрямую».
 *  Пересечения с OPENAI_DOMAINS/CLAUDE_DOMAINS снимает builtinRules(). */
export const AI_DOMAINS: string[] = [
  // OpenAI: ChatGPT, Codex, Sora, API.
  'openai.com',
  'chatgpt.com',
  'chat.com',
  'oaistatic.com',
  'oaiusercontent.com',
  'sora.com',
  // Google: Gemini, AI Studio, NotebookLM, Gemini CLI.
  'gemini.google.com',
  'gemini.google',
  'aistudio.google.com',
  'ai.google.dev',
  'makersuite.google.com',
  'alkalimakersuite-pa.clients6.google.com',
  'generativelanguage.googleapis.com',
  'cloudcode-pa.googleapis.com',
  'notebooklm.google.com',
  'notebooklm.google',
  'labs.google',
  'deepmind.google',
  'deepmind.com',
  // Microsoft Copilot.
  'copilot.microsoft.com',
  'copilot.cloud.microsoft',
  'sydney.bing.com',
  // xAI, Perplexity, Mistral, Meta AI.
  'x.ai',
  'grok.com',
  'perplexity.ai',
  'perplexity.com',
  'pplx.ai',
  'mistral.ai',
  'meta.ai',
  // Редакторы с ИИ и помощники для кода.
  'cursor.sh',
  'cursorapi.com',
  'windsurf.com',
  'codeium.com',
  'codeiumdata.com',
  'jetbrains.ai',
  'augmentcode.com',
  'tabnine.com',
  'sourcegraph.com',
  'v0.dev',
  'v0.app',
  'bolt.new',
  'lovable.dev',
  'replit.com',
  // Агрегаторы и API моделей.
  'poe.com',
  'openrouter.ai',
  'groq.com',
  'together.ai',
  'together.xyz',
  'fireworks.ai',
  'replicate.com',
  'cohere.com',
  'cohere.ai',
  'character.ai',
  // Картинки, видео, голос, музыка.
  'midjourney.com',
  'ideogram.ai',
  'leonardo.ai',
  'krea.ai',
  'runwayml.com',
  'pika.art',
  'lumalabs.ai',
  'heygen.com',
  'synthesia.io',
  'elevenlabs.io',
  'suno.com',
  'suno.ai',
  'udio.com',
  // Голосовой режим ChatGPT (WebRTC через LiveKit) и флаги функций (Statsig).
  'livekit.cloud',
  'statsig.com',
];

/** Подсети Anthropic (AS399358): Claude Code ходит и по голому адресу, без имени, —
 *  доменное правило такой запрос не видит. */
export const CLAUDE_CIDRS: string[] = ['160.79.104.0/23', '2607:6bc0::/48'];

/** Домены, которые обязаны идти НАПРЯМУЮ, даже если внешний список считает иначе.
 *
 *  GitHub. Внешние списки заворачивают в VPN только ЧАСТЬ его хозяйства
 *  (`api.github.com` и Copilot), а `github.com`, `raw.githubusercontent.com`,
 *  `release-assets.githubusercontent.com`, `codeload` остаются напрямую. Получается
 *  разрыв: клиент авторизуется в API с адреса VPN, а файлы тянет со своего — GitHub
 *  Desktop и git начинают вести себя странно, и владелец видит «GitHub нормально не
 *  работает». Разрыв вреднее любого из двух направлений, поэтому сводим ВСЁ к одному:
 *  напрямую, потому что в России GitHub открывается и без туннеля.
 *
 *  Встроенные правила идут первыми в сборке и побеждают в конфликтах, так что это
 *  перекрывает внешний список. Кому провайдер GitHub всё-таки режет — заводит свой
 *  источник с действием «в VPN» и ставит его выше. */
export const DIRECT_DOMAINS: string[] = [
  'github.com',
  'githubassets.com',
  'github.io',
  'ghcr.io',
  // Именно эти хосты, а НЕ весь githubusercontent.com суффиксом: на его поддоменах
  // живёт Copilot (copilot-proxy, copilot-telemetry), а он в России заблокирован и
  // обязан идти через VPN. Широкое правило утащило бы его напрямую и сломало.
  'raw.githubusercontent.com',
  'objects.githubusercontent.com',
  'release-assets.githubusercontent.com',
  'avatars.githubusercontent.com',
];

/** Встроенное правило: то же, что у источника, плюс собственное действие. */
export interface BuiltinRule extends ParsedRule {
  action: 'vpn' | 'direct';
}

/** Правила в порядке приоритета: подсети первыми — они и есть смысл списка. */
export function builtinRules(): BuiltinRule[] {
  return [
    ...TELEGRAM_CIDRS.map((v) => ({ kind: 'ip' as const, value: v, action: 'vpn' as const })),
    ...CLAUDE_CIDRS.map((v) => ({ kind: 'ip' as const, value: v, action: 'vpn' as const })),
    ...TELEGRAM_DOMAINS.map((v) => ({ kind: 'domain' as const, value: v, action: 'vpn' as const })),
    ...[...new Set([...OPENAI_DOMAINS, ...CLAUDE_DOMAINS, ...AI_DOMAINS])].map((v) => ({
      kind: 'domain' as const,
      value: v,
      action: 'vpn' as const,
    })),
    ...DIRECT_DOMAINS.map((v) => ({ kind: 'domain' as const, value: v, action: 'direct' as const })),
  ];
}
