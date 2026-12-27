// Все HTTP-роуты. Пути совпадают с httpApi фронтенда.

import net from 'node:net';
import crypto from 'node:crypto';
import { resolve4 } from 'node:dns/promises';
import express, { Router } from 'express';
import type { Request } from 'express';
import type {
  AppSettings,
  IssueDeviceResult,
  PublicUserView,
  TelegramSettings,
  User,
} from '@novpn/shared';
import type { AdmitVerdict } from './lib/devices.js';
import { buildWhitelistXrayConfig, effectiveGroupRules, groupDiff, hasGroupRules, parseGroupRuleKeys, pickGroupRules, GROUP_RULE_KEYS, GROUP_RULE_LABELS, cleanRelayName, cleanRelayIcon, reserveKindOf, entryOutbound, entryProxyUrl, entryDefaultLabel, parseEntryLines, relayKind, relayVariantIds, RELAY_MAX, ENTRY_KIND_TITLE, INACTIVE_DELETE_DAYS_DEFAULT } from '@novpn/shared';
import type { ProxyFallback, GroupRules, GroupApplyPreview, Server, ServerRelay, EntryProxyScheme } from '@novpn/shared';
import { config } from './config.js';
import { requireAdmin, requireUserOrAdmin } from './middleware/auth.js';
import { sshHasSshAccess, sshCreateXray, sshCreateAwg, sshRevokeXray, sshRevokeAwg, sshRevokeProxyUser, sshInstallProxies, sshInstallServer, sshUninstallServer, sshResyncDevices, sshProbe, sshReadAwgParams, genAwgParams, sshSetXraySni, sshPickPort, sshSetPortAlias, pickAwgParams, sshIsPortFree, sshHardenToKey, generateSshKey, sshInstallSpeedtest, sshApplySpeedtestAllow, sshRemoveSpeedtest, sshPeerIp, sshSelfSpeedtest, isAllowEntry, REALITY_SNI } from './services/sshServer.js';
import type { AwgParams } from './services/sshServer.js';
import { ensureXrayOnAllowedServers } from './services/issue.js';
import { sshApplyXrayMask, isValidMask, sshVerifyInstall, formatInstallCheck, sshRemoveOwnXray, sshAddProxyUser, sshApplySshGuard, sshApplyRuGuard, formatRuGuard, ruGuardEligible, type RuGuardResult, sshApplyRelays } from './services/sshServer.js';
import type { InstallCheck } from './services/sshServer.js';
import { saveServerKeys, saveServerProxy, getServerProxy, getServerKeys, deleteServerKeys } from './services/keyvault.js';
import { decryptSecret, encryptSecret, encConf, maskTail, randomToken } from './lib/crypto.js';
import { normCount, normGb, normExpiry } from './lib/validate.js';
import { createXrayCfg, createAwgCfg, issueForUser, withUserIssueLock, issueProxyForUser, revokeUserAccessOnServers, revokeDeviceOnServer, deleteUserEverywhere } from './services/issue.js';
import { createBackup, decryptBackup, restoreBackup } from './services/backup.js';
import { vpnLinkFromConf } from './services/amneziaLink.js';
import { renderStopPage, renderSubPage } from './services/subPage.js';
import { accessStop, contactFor, parseContact, stopMessage, type AccessStop } from './services/access.js';
import * as appFiles from './services/appFiles.js';
import { resolveTgProxyUrl, restartBot, tgApi, broadcastToLinked } from './services/telegram.js';
import { rotateSubscription, selfRotateWaitMin } from './services/rotate.js';
import * as guard from './services/loginGuard.js';
import { isDefaultAdminPassword, setAdminPassword, verifyAdminPassword } from './services/adminAuth.js';
import * as repo from './repo.js';
import * as backupRepo from './backupRepo.js';
import { refreshBackup } from './services/backupSync.js';
import { reapplyRelaysFor, relaySpecsOf, checkRelayAndSave, relayCheckSni } from './services/relays.js';
import { fetchSubItems, probeItems, probeLink, probeProxy } from './services/entries.js';
import { checkMirror } from './services/routingSync.js';
import * as autoroute from './services/autoroute.js';
import { renderGuidePage } from './services/guides.js';
import { renderDownloadPage } from './services/downloadPage.js';
import {
  getDesktopConfig,
  setDesktopConfig,
  currentManifest,
  listVersions,
  acceptUpload,
  mirrorCheck,
  type DesktopChannelConfig,
} from './services/desktopChannel.js';
import { checkUpdate as checkPanelUpdate, triggerUpdate as triggerPanelUpdate, currentVersion as panelVersion } from './services/panelUpdate.js';
import { getRuIpList } from './services/ruIpList.js';

export const router = Router();

const err = (type: string, message: string) => ({ error: { type, message } });

const toPublicUserView = repo.toPublicUserView;

/** Устройство принадлежит вошедшему пользователю? Админу разрешено всё —
 *  он управляет устройствами из панели. */
function ownsDevice(req: Request, d: { userId: string | null }): boolean {
  if (req.session?.admin) return true;
  return !!d.userId && d.userId === req.session?.userId;
}

/** Адрес клиента. За edge-прокси реальный адрес приходит в X-Forwarded-For,
 *  express разбирает его сам (trust proxy включён в app.ts). */
function clientIp(req: Request): string {
  return req.ip || req.socket.remoteAddress || 'unknown';
}

/** Адрес, по которому пользователь реально обратился к панели (учитывая обратный
 *  прокси). Нужен, чтобы генерируемые ссылки работали даже без заданного домена. */
function reqOrigin(req: { headers: Record<string, unknown>; protocol?: string }): string {
  const h = req.headers;
  const proto = String(h['x-forwarded-proto'] || req.protocol || 'https').split(',')[0]!.trim();
  const host = String(h['x-forwarded-host'] || h.host || '').split(',')[0]!.trim();
  return host ? `${proto}://${host}` : '';
}

// Версия контракта панель↔клиент (docs/NOVPN-CLIENT-CONTRACT.md). Major растёт только
// при несовместимом изменении; клиент с меньшим major обязан деградировать в Smart.
export const CONTRACT_SCHEMA_VERSION = 1;

// ── health ──
router.get('/healthz', (_req, res) => res.json({ status: 'ok' }));

// ── публично: файлы умной маршрутизации (для NoVPN Desktop) ──
// Клиентам всегда даётся стабильный URL этой панели, даже когда содержимое —
// зеркало внешнего источника. Секретов нет, отдаём без авторизации.
const ROUTING_NAMES = new Set(['upstream', 'apps']);

// sha256 содержимого — для manifest'а и сильного ETag. Считаем лениво и помним по
// (файл, версия): пересчитывать хеш многомегабайтного списка на каждый запрос
// клиента незачем, а версия меняется ровно тогда, когда меняется содержимое.
const routingHashCache = new Map<string, { version: number; sha256: string; bytes: number }>();
function routingDigest(name: string): { version: number; sha256: string; bytes: number; updatedAt: string } | null {
  const row = repo.getRoutingRow(name);
  if (!row) return null;
  const version = Number(row.version ?? 1);
  const cached = routingHashCache.get(name);
  if (cached && cached.version === version) return { ...cached, updatedAt: String(row.updated_at ?? '') };
  const content = String(row.content ?? '');
  const entry = {
    version,
    sha256: crypto.createHash('sha256').update(content, 'utf8').digest('hex'),
    bytes: Buffer.byteLength(content, 'utf8'),
  };
  routingHashCache.set(name, entry);
  return { ...entry, updatedAt: String(row.updated_at ?? '') };
}

// Манифест списков: один запрос, чтобы понять, что изменилось, вместо трёх условных
// GET'ов. Регистрируется ДО /routing/:file — иначе его перехватил бы общий обработчик.
router.get('/routing/manifest.json', (req, res) => {
  const origin = reqOrigin(req as never);
  const files = [...ROUTING_NAMES]
    .map((name) => {
      const d = routingDigest(name);
      return d ? { name, version: d.version, sha256: d.sha256, bytes: d.bytes, updatedAt: d.updatedAt, url: `${origin}/routing/${name}.json` } : null;
    })
    .filter(Boolean);
  // DAT-файлы AutoRoute — тот же датасет, что и upstream.json, в формате V2Ray/Xray.
  const dat = autoroute.datFiles();
  const published = repo.listAutoRouteBuilds().find((b) => b.published);
  for (const [name, buf] of [['geosite', dat.geosite], ['geoip', dat.geoip]] as const) {
    files.push({
      name,
      version: dat.version ?? 0,
      sha256: crypto.createHash('sha256').update(buf).digest('hex'),
      bytes: buf.length,
      updatedAt: published?.builtAt ?? '',
      url: `${origin}/routing/autoroute/${name}.dat`,
    });
  }
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'public, max-age=60');
  res.json({ schemaVersion: CONTRACT_SCHEMA_VERSION, files });
});

// Публичные DAT-файлы сборки AutoRoute: geosite.dat (домены) и geoip.dat (подсети),
// тег `novpn`. Для Xray/sing-box/чужих панелей — тот же датасет, что и upstream.json.
router.get('/routing/autoroute/:file', (req, res) => {
  const name = String(req.params.file ?? '');
  if (name !== 'geosite.dat' && name !== 'geoip.dat') return res.status(404).json(err('not_found', 'Файл не найден.'));
  const dat = autoroute.datFiles();
  const buf = name === 'geosite.dat' ? dat.geosite : dat.geoip;
  const etag = `"${crypto.createHash('sha256').update(buf).digest('hex')}"`;
  res.setHeader('ETag', etag);
  res.setHeader('Cache-Control', 'public, max-age=60');
  const inm = req.headers['if-none-match'];
  if (typeof inm === 'string' && inm.split(',').some((v) => v.trim() === etag)) return res.status(304).end();
  res.setHeader('Content-Type', 'application/octet-stream');
  res.setHeader('Content-Disposition', `attachment; filename="${name}"`);
  res.send(buf);
});

// Российские сети для приложений NoVPN: в «Полном VPN» и на резерве они идут напрямую
// (services/ruIpList.ts). Текст, сеть на строку — формат rule-provider движка. Раньше
// общего '/routing/:file', иначе тот ответил бы 404.
router.get('/routing/ru-ip.txt', (req, res) => {
  const l = getRuIpList();
  if (!l) return res.status(404).type('text/plain').send('');
  const etag = `"${l.sha256}"`;
  res.setHeader('ETag', etag);
  res.setHeader('Cache-Control', 'public, max-age=3600');
  const inm = req.headers['if-none-match'];
  if (typeof inm === 'string' && inm.split(',').some((v) => v.trim() === etag)) return res.status(304).end();
  res.setHeader('Content-Type', 'text/plain; charset=utf-8');
  return res.send(l.text);
});

router.get('/routing/:file', (req, res) => {
  const name = String(req.params.file ?? '').replace(/\.json$/i, '');
  if (!ROUTING_NAMES.has(name)) return res.status(404).json(err('not_found', 'Файл не найден.'));
  const content = repo.getRoutingContent(name);
  if (content == null) return res.status(404).json(err('not_found', 'Файл не найден.'));
  const d = routingDigest(name);
  // Сильный ETag по содержимому: версия растёт и при правках форматирования, а клиенту
  // важно, изменились ли данные. Last-Modified — второй валидатор для клиентов,
  // которые умеют только его.
  const etag = d ? `"${d.sha256}"` : undefined;
  if (etag) res.setHeader('ETag', etag);
  if (d?.updatedAt) {
    const t = Date.parse(d.updatedAt);
    if (!Number.isNaN(t)) res.setHeader('Last-Modified', new Date(t).toUTCString());
  }
  res.setHeader('Cache-Control', 'public, max-age=60');
  // Условный GET: клиент держит last-known-good и не перекачивает неизменившийся список.
  const inm = req.headers['if-none-match'];
  if (etag && typeof inm === 'string' && inm.split(',').some((v) => v.trim() === etag)) {
    return res.status(304).end();
  }
  const ims = req.headers['if-modified-since'];
  if (typeof ims === 'string' && d?.updatedAt) {
    const since = Date.parse(ims);
    const mod = Date.parse(d.updatedAt);
    // Last-Modified округляется до секунды — сравниваем с той же точностью.
    if (!Number.isNaN(since) && !Number.isNaN(mod) && Math.floor(mod / 1000) * 1000 <= since) {
      return res.status(304).end();
    }
  }
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  return res.send(content);
});

// ── публично: страница «Скачать» (NoVPN Desktop + расширение) ──
router.get('/download', (_req, res) => {
  const s = repo.getSettings();
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  return res.send(
    renderDownloadPage({
      appName: repo.brandName(),
      version: currentManifest()?.version ?? null,
      extChromeUrl: s.extChromeUrl,
      extEdgeUrl: s.extEdgeUrl,
      extYandexUrl: s.extYandexUrl,
      extFirefoxUrl: s.extFirefoxUrl,
    }),
  );
});

// ── публично: инструкция приложения (Markdown-гайд с картинками) ──
router.get('/guide/:appId', (req, res) => {
  const html = renderGuidePage(String(req.params.appId ?? ''));
  if (!html) return res.status(404).send('Инструкция не найдена.');
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.setHeader('Cache-Control', 'public, max-age=300');
  return res.send(html);
});

// ── подписка Xray ──
// Клиенты (Happ, v2rayTun, Streisand, NekoBox) умеют «подписку»: раз добавил
// ссылку — дальше сам тянет список конфигов и обновляет их. Отдаём base64 от
// списка vless://-ссылок, как принято в экосистеме.
//
// Токен подписки ОТДЕЛЬНЫЙ от токена входа: подписка живёт в приложении и может
// утечь вместе с ним, но пускать в личный кабинет она не должна.
/** Выдача на только что разрешённый сервер: подписка ждёт её до AUTO_ISSUE_WAIT_MS, чтобы
 *  первое же обновление после «Сохранить» уже несло новый сервер (25.12.2026). Дольше не ждём:
 *  приложение не должно висеть на медленном сервере — тогда сервер появится в следующий раз. */
const AUTO_ISSUE_WAIT_MS = 8000;
function waitAutoIssue(u: NonNullable<ReturnType<typeof repo.getUser>>): Promise<void> {
  return new Promise((resolve) => {
    const t = setTimeout(resolve, AUTO_ISSUE_WAIT_MS);
    ensureXrayOnAllowedServers(u)
      .catch(() => 0)
      .finally(() => {
        clearTimeout(t);
        resolve();
      });
  });
}
/** Асинхронный обработчик без риска необработанного отказа (Express 4 его не ловит). */
function safeAsync(fn: (req: Request, res: express.Response) => Promise<unknown>) {
  return (req: Request, res: express.Response) => {
    fn(req, res).catch((e) => {
      console.error('[route]', req.path.replace(/\/sub\/[^/]+/, '/sub/…'), e instanceof Error ? e.message : e);
      if (!res.headersSent) res.status(500).send('');
    });
  };
}

// Любое обращение к подписке — признак, что человек ещё пользуется (или пытается): по нему
// автоочистка отличает брошенный доступ от живого. Само обращение ничего не меняет.
router.use('/sub/:token', (req, _res, next) => {
  repo.noteSubRequest(String(req.params.token ?? ''));
  next();
});

router.get('/sub/:token', safeAsync(async (req, res) => {
  const u = repo.getUserBySubToken(String(req.params.token ?? ''));
  if (!u) return res.status(404).send('');
  // Доступ закрыт (отключён, срок, лимит) — вместо серверов причина и куда писать.
  const stop = accessStop(u);
  if (stop) return sendStop(res, req, 'links', stop, u);
  // Разрешённый сервер без Xray-конфига — выдаём и ждём до нескольких секунд (waitAutoIssue).
  await waitAutoIssue(u);
  // Одна подписка = ОДИН Xray-конфиг на сервер (дедуп на чтении — см. repo). Варианты
  // «через промежуточный сервер» — после обычных: позиции прежних профилей не сдвигаются.
  const baseEntries = repo.subscriptionXrayEntries(u.id);
  // Цепочки (вход-прокси, чужой сервер) ссылкой не выразить — в списке ссылок только входы
  // через наш сервер.
  const links = [...baseEntries.map((e) => e.link), ...repo.subscriptionRelayEntries(u.id, baseEntries, false).map((e) => e.link)];

  // Один адрес — два ответа. Браузер просит text/html: показываем страницу с
  // приложениями и инструкцией. VPN-приложение просит что угодно другое:
  // отдаём base64-список конфигов. Так человеку достаточно ОДНОЙ ссылки:
  // открыл — понял что делать, вставил в приложение — получил конфиги.
  if (String(req.headers.accept ?? '').includes('text/html')) {
    const base = repo.publicBaseUrl(reqOrigin(req));
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store, private'); // страница содержит личную ссылку-подписку
    return res.send(
      renderSubPage({
        appName: repo.brandName(),
        user: u,
        subUrl: `${base}/sub/${req.params.token}`,
        // «Только приложение NoVPN»: чужие клиенты получили бы профиль-заглушку — не предлагаем
        // их (как в кабинете, см. buildPublicBootstrap).
        apps: u.appOnly ? repo.listApps().filter((a) => /novpn/i.test(a.client)) : repo.listApps(),
        configCount: links.length,
        whitelist: repo.getSettings().xrayWhitelist !== false,
      }),
    );
  }

  const dv = admitClient(u, req as never);
  if (dv !== 'ok') return sendAppOnlyStub(res, req as never, 'links', deviceDenial(dv, u.deviceLimit), u.id);
  if (appOnlyBlocks(u, req as never)) return sendAppOnlyStub(res, req as never, 'links');
  // Заголовки, которые читают клиенты подписок.
  res.setHeader('Content-Type', 'text/plain; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store, private'); // тело = конфиги пользователя, не кэшировать
  res.setHeader('Profile-Title', `base64:${Buffer.from(repo.brandName(), 'utf8').toString('base64')}`);
  res.setHeader('Profile-Update-Interval', '12');
  setUserinfo(res, u);
  setHappAnnounce(res, req as never);
  res.send(Buffer.from(links.join('\n'), 'utf8').toString('base64'));
}));

// Полный Xray-конфиг с обходом «белых списков»: RU-домены напрямую, остальное —
// через reality-прокси. Для V2RayNG/Xray-core (импорт как «свой конфиг»). Тот же
// токен подписки. Отдаём JSON-файлом.
// Сборка полного Xray-конфига для набора ссылок + политики КОНКРЕТНОГО сервера
// (srv=null → глобальная политика для агрегированной подписки). Возвращает JSON или
// null (пусто/все ссылки битые → НЕ отдаём all-direct утечку). Один источник правды
// для агрегированной /full и пер-серверной /server/:id/full.
/** Какие профили Xray выдаёт сервер (в порядке выдачи: умный первым, полный вторым).
 *  Умная маршрутизация включена → оба профиля у ВСЕХ пользователей; выключена → только
 *  полный. Пер-пользовательских запретов нет: на сервере ничего не блокируется, и
 *  человек всё равно мог бы получить полный туннель, поправив конфиг руками. */
function profilesFor(
  _u: NonNullable<ReturnType<typeof repo.getUser>>,
  srv: NonNullable<ReturnType<typeof repo.getServer>>,
  thirdParty = false,
): Array<'smart' | 'full'> {
  const profiles = repo.getEndpointConfig(srv.host).profiles;
  if (profiles === 'full') return ['full'];
  if (profiles === 'smart' || thirdParty) return ['smart'];
  return ['smart', 'full'];
}

/** User-Agent нашего приложения: Android и Windows с первой версии забирают подписку под
 *  ним (Sub.USER_AGENT / sub::USER_AGENT) и сверяют профили с meta.json один к одному —
 *  им отдаём оба профиля, как раньше. */
const OWN_APP_UA = 'v2rayNG/1.9.5';

/** Чужое приложение (Happ, v2rayTun, Streisand…) — ему только «умный» профиль, если это не
 *  выключено в настройках. 09.11.2026: человек на Happ выбрал полный профиль, и VK с
 *  Яндексом видели адрес сервера, а одного такого телефона хватает, чтобы сервер сдали. */
function isThirdPartyClient(req: { headers: Record<string, unknown> }): boolean {
  if (repo.getSettings().thirdPartySmartOnly === false) return false;
  return String(req.headers['user-agent'] ?? '').trim() !== OWN_APP_UA;
}

/** Наше приложение: прежняя подпись (User-Agent) или заголовок X-NoVPN-App (Android
 *  0.2.15+, Windows 0.3.39+). Не зависит от выключателя «чужим только умный режим». */
function isOwnApp(req: { headers: Record<string, unknown> }): boolean {
  if (String(req.headers['user-agent'] ?? '').trim() === OWN_APP_UA) return true;
  return /^(android|windows)\/[\w.-]{1,20}$/i.test(String(req.headers['x-novpn-app'] ?? '').trim());
}

/** «Только приложение NoVPN», а подписку забирает чужое приложение (Happ, v2rayNG, Amnezia…). */
function appOnlyBlocks(u: { appOnly?: boolean }, req: { headers: Record<string, unknown> }): boolean {
  return u.appOnly === true && !isOwnApp(req);
}

export const APP_ONLY_TITLE = '⚠ Подключайтесь через приложение NoVPN';

/** Расход, лимит и срок — приложения показывают их в шапке подписки. total=0 — без лимита,
 *  expire=0 — без срока. Без лимита и срока заголовок не нужен. */
function setUserinfo(res: import('express').Response, u: { trafficLimitGb?: number | null; trafficUsedGb?: number | null; expiresAt?: string | null }): void {
  if (u.trafficLimitGb == null && !u.expiresAt) return;
  const total = u.trafficLimitGb != null ? Math.round(u.trafficLimitGb * 1e9) : 0;
  const used = Math.round((u.trafficUsedGb ?? 0) * 1e9);
  const expire = u.expiresAt ? Math.floor(new Date(u.expiresAt).getTime() / 1000) : 0;
  res.setHeader('Subscription-Userinfo', `upload=0; download=${used}; total=${total}; expire=${expire}`);
}

/** Доступ закрыт. Браузеру — страница с причиной и кнопкой, чужому приложению — «серверы»,
 *  чьи названия и есть сообщение. Нашему приложению — 404, как раньше: по нему оно держит
 *  сохранённые серверы, а причину и контакт берёт из meta.json и рисует свою карточку. */
function sendStop(
  res: import('express').Response,
  req: Request,
  kind: 'links' | 'json',
  stop: AccessStop,
  u: NonNullable<ReturnType<typeof repo.getUser>>,
): unknown {
  if (isOwnApp(req as never)) return res.status(404).send('');
  const contact = contactFor(u.id);
  const base = repo.publicBaseUrl(reqOrigin(req));
  if (String(req.headers.accept ?? '').includes('text/html')) {
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store, private');
    return res.send(renderStopPage({ appName: repo.brandName(), userName: u.name, stop, contact }));
  }
  setUserinfo(res, u);
  // Эта же ссылка, открытая в браузере, показывает причину и кнопку «Написать».
  if (base) res.setHeader('profile-web-page-url', `${base}/sub/${encodeURIComponent(String(req.params.token ?? ''))}`);
  return sendAppOnlyStub(res, req, kind, { title: stop.title, text: stopMessage(stop, contact) }, u.id, true);
}

/** Вместо конфигов — нерабочий профиль, чьё название и есть сообщение (его видно в списке
 *  серверов любого приложения), плюс объявление подписки для Happ. Второй строкой — куда
 *  писать (askAdmin или когда у админа указан контакт). */
function sendAppOnlyStub(
  res: import('express').Response,
  req: Request,
  kind: 'links' | 'json',
  msg?: { title: string; text: string },
  userId?: string,
  askAdmin = false,
): void {
  const download = `${repo.publicBaseUrl(reqOrigin(req))}/download`;
  const titles = [msg?.title ?? APP_ONLY_TITLE];
  const contact = msg ? contactFor(userId) : null;
  if (contact) titles.push(`✉ Администратор: ${contact.hint}`);
  else if (askAdmin) titles.push('✉ Обратитесь к администратору');
  // Кнопка «Поддержка» в Happ: только ссылка, почта туда не ставится.
  if (contact && /^https:/i.test(contact.url)) res.setHeader('support-url', contact.url);
  res.setHeader('Content-Type', kind === 'json' ? 'application/json; charset=utf-8' : 'text/plain; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store, private');
  res.setHeader('Profile-Title', `base64:${Buffer.from(repo.brandName(), 'utf8').toString('base64')}`);
  // Доступ закрыт — проверяем каждый час: продлили, и серверы вернулись сами.
  res.setHeader('Profile-Update-Interval', askAdmin ? '1' : '12');
  const note = msg?.text ?? `Этой подпиской пользуйтесь только в приложении NoVPN. Скачать: ${download}`;
  res.setHeader('announce', `base64:${Buffer.from(note.slice(0, 200), 'utf8').toString('base64')}`);
  const uuid = '00000000-0000-4000-8000-000000000000';
  if (kind === 'links') {
    // Порты разные: одинаковые адреса часть приложений схлопывает в одну строку.
    const links = titles.map((t, i) => `vless://${uuid}@127.0.0.1:${i + 1}?encryption=none&security=none&type=tcp#${encodeURIComponent(t)}`);
    res.send(Buffer.from(links.join('\n'), 'utf8').toString('base64'));
    return;
  }
  const configs = titles.map((remarks, i) => ({
    remarks,
    log: { loglevel: 'warning' },
    outbounds: [
      { tag: 'proxy', protocol: 'vless', settings: { vnext: [{ address: '127.0.0.1', port: i + 1, users: [{ id: uuid, encryption: 'none' }] }] } },
      { tag: 'block', protocol: 'blackhole' },
    ],
    routing: { rules: [{ type: 'field', network: 'tcp,udp', outboundTag: 'block' }] },
  }));
  res.send(JSON.stringify(configs.length === 1 ? configs[0] : configs));
}

/** Название приложения по заголовкам запроса подписки. Наше приложение с 0.2.15/0.3.x
 *  шлёт X-NoVPN-App («android/0.2.15», «windows/0.3.40»), раньше — только наш UA. */
export function subAppName(ua: string | null, novpn: string | null): string {
  const own = /^(android|windows)\/([\w.-]{1,20})$/i.exec(novpn ?? '');
  if (own) return `NoVPN ${own[1]!.toLowerCase() === 'android' ? 'Android' : 'Windows'} ${own[2]}`;
  const s = (ua ?? '').trim();
  if (s === OWN_APP_UA) return 'NoVPN';
  const known: Array<[RegExp, string]> = [
    [/happ/i, 'Happ'], [/v2raytun/i, 'v2RayTun'], [/streisand/i, 'Streisand'], [/hiddify/i, 'Hiddify'],
    [/nekobox|nekoray/i, 'NekoBox'], [/foxray/i, 'FoXray'], [/shadowrocket/i, 'Shadowrocket'], [/v2box/i, 'V2Box'],
    [/karing/i, 'Karing'], [/sing-?box/i, 'sing-box'], [/clash|mihomo|stash/i, 'Clash'], [/v2rayng/i, 'v2rayNG'], [/v2rayn\b/i, 'v2rayN'],
  ];
  for (const [re, name] of known) {
    if (!re.test(s)) continue;
    const v = /\/v?(\d+(?:\.\d+)+)/.exec(s)?.[1];
    return v ? `${name} ${v}` : name;
  }
  return s ? s.split(/[\s/;(]/)[0]!.slice(0, 40) || 'неизвестно' : 'неизвестно';
}

/** Сравнить версии «0.2.14» и «0.2.15» по числам: <0 — первая младше. */
export function cmpVersion(a: string, b: string): number {
  const pa = a.split('.').map((n) => parseInt(n, 10) || 0);
  const pb = b.split('.').map((n) => parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d) return d < 0 ? -1 : 1;
  }
  return 0;
}

/** Кто спрашивает: наше приложение (платформа и версия из X-NoVPN-App), Happ или прочие. */
function clientOf(req: { headers: Record<string, unknown> }): { platform: 'android' | 'windows' | 'happ' | 'other'; version: string | null } {
  const own = /^(android|windows)\/([\w.-]{1,20})$/i.exec(String(req.headers['x-novpn-app'] ?? '').trim());
  if (own) return { platform: own[1]!.toLowerCase() as 'android' | 'windows', version: own[2]! };
  const ua = String(req.headers['user-agent'] ?? '');
  if (/happ/i.test(ua)) return { platform: 'happ', version: /\/v?(\d+(?:\.\d+)+)/.exec(ua)?.[1] ?? null };
  return { platform: 'other', version: null };
}

/** С каких версий наши приложения умеют вход-цепочку (прокси/чужой сервер перед нашим). */
export const CHAIN_MIN_VERSION = { windows: '0.3.55', android: '0.2.18' } as const;

/** Умеет ли клиент вход-цепочку «прокси/чужой сервер → наш сервер». Happ и прочие
 *  Xray-клиенты — да (sockopt.dialerProxy). Старое приложение NoVPN взяло бы из конфига
 *  только наш сервер и подключалось бы напрямую под именем «через прокси» — таким
 *  варианты-цепочки не отдаём (входы через наш сервер — отдаём: там ссылка своя). */
export function chainCapable(req: { headers: Record<string, unknown> }): boolean {
  const c = clientOf(req);
  if (c.platform === 'windows' || c.platform === 'android') return !!c.version && cmpVersion(c.version, CHAIN_MIN_VERSION[c.platform]) >= 0;
  return String(req.headers['user-agent'] ?? '').trim() !== OWN_APP_UA;
}

/** Объявления для этого клиента: «всем» — любому; платформе — только ей (и, если задано,
 *  версиям ниже указанной; версия неизвестна — не показываем: старое приложение окно
 *  всё равно не нарисует). */
export function announcementsFor(c: { platform: string; version: string | null }): Array<{ id: string; text: string; update: boolean }> {
  return repo
    .activeAnnouncements()
    .filter((a) => {
      if (a.audience === 'all') return true;
      if (a.audience !== c.platform) return false;
      if (!a.belowVersion) return true;
      return !!c.version && cmpVersion(c.version, a.belowVersion) < 0;
    })
    .slice(0, 5)
    .map((a) => ({ id: a.id, text: a.text, update: a.update && a.audience !== 'happ' }));
}

/** Happ показывает объявление подписки из заголовка `announce` — отдаём самое свежее. */
function setHappAnnounce(res: import('express').Response, req: { headers: Record<string, unknown> }): void {
  const c = clientOf(req);
  if (c.platform !== 'happ') return;
  const a = announcementsFor(c)[0];
  if (a) res.setHeader('announce', `base64:${Buffer.from(a.text.slice(0, 200), 'utf8').toString('base64')}`);
}

/** Учесть приложение, которое забирает подписку (HWID и модель шлют Happ и др.). Сбой
 *  учёта не должен мешать выдаче подписки. Наше приложение учитываем только по meta.json
 *  (fromMeta): версию и HWID оно шлёт лишь туда — чужим панелям подписок их знать не
 *  нужно, — а его же скачивания подписки дали бы вторую, безымянную строку. */
/**
 * Отметить приложение, забравшее подписку, и решить, пускать ли его (общий лимит устройств,
 * 1.7.17). Наше приложение под своим UA на обычных адресах не отмечаем — его считает meta.json.
 * Сбой учёта никого не запирает: 'ok'.
 */
function admitClient(
  u: { id: string; deviceLimit?: number | null; appOnly?: boolean },
  req: { headers: Record<string, unknown> },
  fromMeta = false,
): AdmitVerdict {
  try {
    const one = (k: string): string | null => {
      const v = String(req.headers[k] ?? '').trim();
      return v ? v.slice(0, 120) : null;
    };
    const ua = one('user-agent');
    if (!fromMeta && ua === OWN_APP_UA) return 'ok';
    const os = [one('x-device-os'), one('x-ver-os')].filter(Boolean).join(' ') || null;
    const c = { app: subAppName(ua, one('x-novpn-app')), ua, hwid: one('x-hwid'), model: one('x-device-model'), os };
    // «Только приложение NoVPN»: чужое получит заглушку — в списке видно, места не занимает.
    if (appOnlyBlocks(u, req)) {
      const cur = repo.listSubClientRows(u.id).find((r) => r.key === repo.subClientKey(c));
      repo.recordSubClient(u.id, c, cur?.state === 'off' ? 'off' : 'over');
      return 'ok';
    }
    return repo.admitSubClient(u.id, c, u.deviceLimit ?? null);
  } catch {
    return 'ok';
  }
}

/** Текст отказа по устройству — для нашего приложения (meta.json) и заглушки чужим. */
function deviceDenial(v: Exclude<AdmitVerdict, 'ok'>, limit: number | null | undefined): { type: string; title: string; text: string } {
  if (v === 'off')
    return {
      type: 'device_off',
      title: '⚠ Устройство отключено',
      text: 'Это устройство отключено в личном кабинете. Включить его можно там же или попросить администратора.',
    };
  return {
    type: 'devices',
    title: '⚠ Лимит устройств исчерпан',
    text: `Достигнут лимит устройств (${limit ?? '—'}). Отключите ненужное устройство в личном кабинете или напишите администратору.`,
  };
}

/** Клиент, который умеет забирать базу маршрутизации DAT-файлами (Happ), получает
 *  КОМПАКТНЫЙ конфиг: вместо 30 000 строк — ссылки `geosite:novpn`/`geoip:novpn`, а сами
 *  базы приезжают по ссылкам из заголовка `routing`. Иначе конфиг весит под мегабайт, и
 *  приложение виснет, когда его пытаешься открыть. Остальным клиентам (v2rayNG, NekoBox,
 *  Streisand) DAT взять неоткуда: незнакомый тег для Xray — ошибка запуска, поэтому им
 *  по-прежнему уходит встроенный список. `?rules=dat|inline` — ручное переопределение. */
function wantsGeoDat(req: { query: Record<string, unknown>; headers: Record<string, unknown> }): boolean {
  const forced = String(req.query.rules ?? '').toLowerCase();
  if (forced === 'dat') return true;
  if (forced === 'inline') return false;
  return /happ/i.test(String(req.headers['user-agent'] ?? ''));
}

/** Профиль маршрутизации Happ: только DNS и ссылки на НАШИ гео-базы, без собственных
 *  правил — правила лежат в самом конфиге (`geosite:novpn`). Формат и доставка заголовком
 *  `routing: happ://routing/onadd/<base64>` — по документации Happ. `LastUpdated` меняется
 *  вместе со сборкой AutoRoute, иначе приложение не перекачает базы. */
function happRoutingLink(origin: string, lanSubnets: string[] = []): string {
  const published = repo.listAutoRouteBuilds().find((b) => b.published);
  const stamp = published?.builtAt ? Math.floor(new Date(published.builtAt).getTime() / 1000) : 0;
  const profile = {
    Name: repo.brandName(),
    GlobalProxy: 'true',
    RemoteDNSType: 'DoH',
    RemoteDNSDomain: 'https://dns.google/dns-query',
    RemoteDNSIP: '8.8.8.8',
    DomesticDNSType: 'DoH',
    DomesticDNSDomain: 'https://common.dot.dns.yandex.net/dns-query',
    DomesticDNSIP: '77.88.8.8',
    Geoipurl: `${origin}/routing/autoroute/geoip.dat`,
    Geositeurl: `${origin}/routing/autoroute/geosite.dat`,
    LastUpdated: String(stamp),
    DnsHosts: {},
    DirectSites: [],
    DirectIp: [],
    ProxySites: [],
    // Домашние подсети серверов с включённым «Доступ в локалку» уводим В ТУННЕЛЬ
    // (ProxyIp), чтобы RDP/доступ к домашней сети работал и в Happ. Пусто у обычных
    // серверов — их локалка остаётся напрямую, как и было.
    ProxyIp: lanSubnets,
    BlockSites: [],
    BlockIp: [],
    DomainStrategy: 'AsIs',
    FakeDNS: 'false',
  };
  return `happ://routing/onadd/${Buffer.from(JSON.stringify(profile), 'utf8').toString('base64')}`;
}

/** serverId варианта «через вход» в подписке и meta.json. */
const relayServerId = (exitId: string, relayId: string): string => `${exitId}~${relayId}`;

/** Вариант входа для сборки конфига. */
interface SubVia {
  /** Вариант (id входа или «id.ключ»). */
  relayId: string;
  /** Куда подключается устройство: промежуточный сервер или (у цепочки) сам выход. */
  host: string;
  remark: string;
  kind: string;
  label: string;
  entryUrl: string | null;
}
const subVia = (r: repo.RelayEntry, exitHost: string): SubVia => ({
  relayId: r.variantId,
  host: r.via ? r.via.host : exitHost,
  remark: r.remark,
  kind: r.relay.kind ?? 'server',
  label: r.label,
  entryUrl: r.entryUrl,
});

function buildUserXrayFull(
  u: NonNullable<ReturnType<typeof repo.getUser>>,
  links: string[],
  srv: ReturnType<typeof repo.getServer>,
  profile: 'smart' | 'full' = 'smart',
  useGeoDat = false,
  /** Вход: через наш сервер ссылки уже указывают на промежуточный (repo.relayXrayLink);
   *  у цепочки (прокси, чужой сервер) — `entryUrl`, основной канал набирается через него. */
  via?: SubVia,
): string | null {
  if (links.length === 0) return null;
  // Значок сервера И флаг страны показываем ВМЕСТЕ, но ФЛАГ СТРАНЫ — ПЕРВЫМ: Happ рисует
  // флаг по ведущему региональному символу. Если значок был первым (напр. 🚀), Happ не
  // опознавал страну и показывал «интернет». Значок = флагу → не дублируем.
  const emoji = srv ? (srv.flagEmoji || '').trim() : '';
  const cflag = srv ? ((srv.country || '').trim().match(/^(\p{Regional_Indicator}{2})/u)?.[1] ?? '') : '';
  const icon = cflag && emoji && cflag !== emoji ? cflag + emoji : cflag || emoji;
  // Вход через промежуточный — своё имя (relayRemark: флаг, значок обхода, «X через Y» или
  // своё название). Без « · »: приложения NoVPN берут имя сервера до первого « · ».
  const title = via ? via.remark : srv ? [icon, srv.name].filter(Boolean).join(' ') : '';
  // Настройки генерации ПЕР-СЕРВЕР (обход-домены, LAN, набор фоллбэк-прокси, полный
  // туннель), с фолбэком на глобальные, если сервер не задан (агрегированная подписка).
  const cfg: ReturnType<typeof repo.getEndpointConfig> = srv
    ? repo.getEndpointConfig(srv.host)
    : {
        xrayWhitelist: repo.getSettings().xrayWhitelist !== false,
        profiles: repo.getSettings().xrayWhitelist === false ? 'full' : 'both',
        smartDirection: 'match-vpn',
        smartSource: 'autoroute',
        whitelistDomains: repo.getSettings().whitelistDomains,
        lanAccess: repo.getSettings().lanAccess === true,
        fakeDns: false,
        fullTimeoutHours: 0,
        fallbackTypes: null,
      };
  // Аварийный фоллбэк — ПЕР-СЕРВЕР: берём ТОЛЬКО прокси ЭТОГО сервера (srv.id), а не все
  // прокси пользователя. Иначе на конфиг одного сервера (напр. домашний полный туннель,
  // где своих прокси нет) навешивались бы прокси ДРУГОГО сервера + observatory/балансиры,
  // и на холодном старте/сбое пробы весь трафик уходил в block («сайты не грузятся»).
  // Нет своих прокси → простой xray-конфиг без «умных» надстроек — ровно как просил владелец.
  const typeOrder: Record<string, number> = { https: 0, http: 1, socks5: 2 };
  const allowFb = (t: 'https' | 'http' | 'socks5') => !cfg.fallbackTypes || cfg.fallbackTypes.includes(t === 'socks5' ? 'socks' : t);
  const proxies: ProxyFallback[] = [];
  // Вход через промежуточный сервер — без аварийных прокси выхода: они на том же адресе
  // выхода, путь до которого и обходим.
  if (!via) {
    for (const row of repo.listProxyAccountRowsOfUser(u.id)) {
      if (srv && row.server_id !== srv.id) continue; // аварийка только со СВОЕГО сервера
      const view = repo.buildProxyAccountView(row);
      if (!view) continue;
      for (const e of [...view.endpoints].sort((a, b) => (typeOrder[a.type] ?? 9) - (typeOrder[b.type] ?? 9))) {
        if (!allowFb(e.type as 'https' | 'http' | 'socks5')) continue;
        proxies.push({ kind: e.type === 'socks5' ? 'socks' : (e.type as 'https' | 'http'), host: e.host, port: e.port, user: view.login, pass: view.password });
      }
    }
  }
  // Полный VPN: никаких доменных правил, всё в туннель, fail-close.
  const disableWhitelist = profile === 'full';
  // Умный профиль. match-vpn (основной): список AutoRoute + свои домены сервера → в VPN,
  // остальное напрямую. match-direct (унаследованный обход белых списков): свой/встроенный
  // RU-список → напрямую, остальное в VPN. Свой список сервера ДОПОЛНЯЕТ основной, а не
  // заменяет его: в обоих направлениях у него то же действие, что и у списка.
  let domains: string[] = cfg.whitelistDomains ?? [];
  let ips: string[] = [];
  let directRoutes: { domains?: string[]; ips?: string[] } | undefined;
  if (!disableWhitelist && cfg.smartDirection === 'match-vpn' && cfg.smartSource === 'autoroute') {
    // Ссылки на теги вместо списка: конфиг ужимается с ~700 КБ до пары килобайт, а база
    // приезжает целиком (без потолка в 30 000 правил) DAT-файлами.
    const sub = useGeoDat ? autoroute.geoTagRules() : autoroute.subscriptionRules();
    domains = [...sub.domains, ...(cfg.whitelistDomains ?? [])];
    ips = sub.ips;
    // Исключения «напрямую» из AutoRoute — перед основным списком.
    if (sub.directDomains.length || sub.directIps.length) directRoutes = { domains: sub.directDomains, ips: sub.directIps };
  }
  // Вход через промежуточный — для приложения ОТДЕЛЬНЫЙ сервер (свой serverId): клиенты
  // группируют умный/полный профили по serverId, и вариант «через …» не должен
  // смешаться с прямым входом того же сервера.
  const sid = srv ? (via ? relayServerId(srv.id, via.relayId) : srv.id) : null;
  const entry = via?.entryUrl ? entryOutbound(via.entryUrl) : null;
  if (via?.entryUrl && !entry) return null; // вход не разобрать — без него вариант шёл бы напрямую
  const novpn: Record<string, unknown> = {
    profileId: sid ? (profile === 'full' ? `${sid}:full` : sid) : null,
    serverId: sid,
    host: via?.host ?? srv?.host ?? null,
    mode: profile,
  };
  // Приложениям NoVPN — вход как есть: у них свой разбор прокси и ссылок (как «Входы»).
  if (via?.entryUrl) novpn.via = { kind: via.kind, url: via.entryUrl, label: via.label };
  // Основной путь к серверу (админ выбрал у сервера): приложение NoVPN ходит им, пока
  // человек сам не выбрал путь. Адрес выхода тот же.
  if (via && srv?.defaultPath === via.relayId) novpn.primary = true;
  return (
    buildWhitelistXrayConfig(links, repo.brandName(), proxies, title, domains, cfg.lanAccess, disableWhitelist, {
      direction: cfg.smartDirection,
      ipRoutes: ips,
      directRoutes,
      fakeDns: cfg.fakeDns,
      novpn,
      entry,
      // Подписывается УМНЫЙ профиль: в приложении рядом два одинаковых имени, и человеку
      // нужно понимать, что первое — «умное». Полный VPN остаётся просто именем сервера.
      remarkSuffix: profile === 'smart' ? ' · Умная маршрутизация' : '',
    }) || null
  );
}

// Заголовки+тело полного конфига (одинаковы для агрегированной и пер-серверной подписки).
function sendUserXrayFull(
  res: import('express').Response,
  u: NonNullable<ReturnType<typeof repo.getUser>>,
  json: string,
  routingLink?: string,
): void {
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  if (routingLink) {
    // Профиль маршрутизации Happ: откуда брать наши гео-базы. Конфиг ссылается на
    // `geosite:novpn`, и без этих файлов Xray не стартует, поэтому маршрутизацию в
    // приложении включаем принудительно. Другие клиенты незнакомые заголовки игнорируют.
    res.setHeader('routing', routingLink);
    res.setHeader('routing-enable', 'true');
  }
  res.setHeader('Cache-Control', 'no-store, private'); // полный конфиг с ключами, не кэшировать
  res.setHeader('Profile-Title', `base64:${Buffer.from(repo.brandName(), 'utf8').toString('base64')}`);
  res.setHeader('Profile-Update-Interval', '12');
  setUserinfo(res, u);
  res.send(json);
}

// ЕДИНАЯ подписка: у КАЖДОГО сервера свой полный конфиг со СВОЕЙ маршрутизацией
// (обход у Finland, полный туннель у домашнего — без смешивания). Несколько серверов →
// JSON-МАССИВ конфигов (формат экосистемы: Happ/v2rayNG/Streisand создают по профилю
// на элемент из одной подписки, человек переключается в приложении). Один сервер →
// один JSON-объект (прежнее поведение, совместимость с уже добавленными ссылками).
router.get('/sub/:token/full', safeAsync(async (req, res) => {
  const u = repo.getUserBySubToken(String(req.params.token ?? ''));
  if (!u) return res.status(404).send('');
  const stop = accessStop(u);
  if (stop) return sendStop(res, req, 'json', stop, u);
  await waitAutoIssue(u);
  // Старейший конфиг первым: у уже подключённых людей первый профиль в приложении
  // остаётся их исходным сервером (entries идут новые-первыми — разворачиваем).
  const entries = repo.subscriptionXrayEntries(u.id).reverse();
  const geoDat = wantsGeoDat(req as never);
  const thirdParty = isThirdPartyClient(req as never) && !u.fullAccess;
  const dv = admitClient(u, req as never);
  if (dv !== 'ok') return sendAppOnlyStub(res, req as never, 'json', deviceDenial(dv, u.deviceLimit), u.id);
  if (appOnlyBlocks(u, req as never)) return sendAppOnlyStub(res, req as never, 'json');
  const parts: string[] = [];
  // Включён ли «Доступ в локалку» хоть у одного сервера подписки: тогда для Happ
  // уводим домашние подсети в туннель (маршрутизация Happ глобальна на подписку).
  let lanAccessOn = false;
  for (const e of entries) {
    const srv = repo.getServer(e.serverId);
    // Устройство на уже удалённом сервере пропускаем — ровно как meta.json ниже
    // (`if (!srv) continue`). Иначе /full отдал бы лишний конфиг, которого нет в
    // meta.profiles[], и матчинг профилей на клиенте разъехался бы на один.
    if (!srv) continue;
    if (repo.getEndpointConfig(srv.host).lanAccess) lanAccessOn = true;
    // Один конфиг на ПРОФИЛЬ: сервер с обоими режимами даёт два — умный первым,
    // «Полный VPN» вторым (если разрешён пользователю). Порядок 1:1 с meta.profiles[].
    for (const profile of profilesFor(u, srv, thirdParty)) {
      const json = buildUserXrayFull(u, [e.link], srv, profile, geoDat);
      if (json) parts.push(json);
    }
  }
  // Входы — ПОСЛЕ всех обычных, в том же порядке, что meta.json.
  for (const r of repo.subscriptionRelayEntries(u.id, entries, chainCapable(req as never))) {
    const srv = repo.getServer(r.serverId);
    if (!srv) continue;
    const via = subVia(r, srv.host);
    for (const profile of profilesFor(u, srv, thirdParty)) {
      const json = buildUserXrayFull(u, [r.link], srv, profile, geoDat, via);
      if (json) parts.push(json);
    }
  }
  if (parts.length === 0) return res.status(404).send(''); // пусто/битое → не отдаём all-direct утечку
  setHappAnnounce(res, req as never);
  // Домашние диапазоны для Happ (только при включённом lanAccess). 10.0.0.0/8 НЕ
  // берём — он пересекается с мобильными/операторскими сетями, увели бы их в туннель.
  const lanSubnets = lanAccessOn ? ['192.168.0.0/16', '172.16.0.0/12'] : [];
  sendUserXrayFull(
    res,
    u,
    parts.length === 1 ? parts[0]! : `[\n${parts.join(',\n')}\n]`,
    geoDat ? happRoutingLink(reqOrigin(req as never), lanSubnets) : undefined,
  );
}));

/**
 * Метаданные подписки для клиентского приложения (NOVPN-CLIENT-CONTRACT).
 *
 * Зачем отдельный эндпоинт, а не /api/public/bootstrap: тот работает по COOKIE-сессии,
 * которую заводит вход по accessToken (токен личного кабинета). У приложения на руках
 * только ссылка-подписка с sub-токеном — другим токеном. Поэтому метаданные отдаём под
 * тем же sub-токеном, которым клиент уже пользуется: заодно клиент всегда спрашивает
 * ИМЕННО ту панель, чьей подпиской он подключён (у разных провайдеров свои панели).
 *
 * Состав servers[] держим 1:1 с агрегированной подпиской /sub/<t>/full — каждому
 * профилю в приложении соответствует ровно одна запись, иначе матчинг разъедется.
 * Ключ сопоставления — host: serverId внутри конфига подписки не передаётся, а remark
 * (имя с флагом) администратор переименовывает.
 */
router.get('/sub/:token/meta.json', safeAsync(async (req, res) => {
  const u = repo.getUserBySubToken(String(req.params.token ?? ''));
  // Отзыв доступа должен реально срабатывать. Клиент держит last-known-good и по
  // сетевой ошибке кэш не стирает — значит «доступ отозван» обязано отличаться от
  // «панель не ответила». Неизвестный токен → 404; токен известен, но доступа больше
  // нет → 403 с машинно-читаемой причиной. И то, и другое — ответ панели, то есть
  // авторитетный сигнал: клиент перестаёт предлагать профили.
  if (!u) return res.status(404).json(err('not_found', 'Подписка не найдена.'));
  // title и contact — для карточки в приложении (с desktop 0.3.60 / Android 0.2.20); старые
  // приложения показывают message, поэтому в нём есть и причина, и куда писать.
  const denial = (d: { type: string; title: string; text: string }, message: string) => {
    const c = contactFor(u.id);
    return { error: { type: d.type, message, title: d.title, text: d.text, contact: c ? { url: c.url, label: c.label } : null } };
  };
  const stop = accessStop(u);
  if (stop) return res.status(403).json(denial(stop, stopMessage(stop, contactFor(u.id))));
  const dv = admitClient(u, req as never, true);
  if (dv !== 'ok') {
    const d = deviceDenial(dv, u.deviceLimit);
    return res.status(403).json(denial(d, d.text));
  }
  await waitAutoIssue(u);
  const origin = reqOrigin(req as never);
  const token = String(req.params.token);
  // Профили — 1:1 с конфигами агрегированной подписки /sub/<t>/full, в том же порядке:
  // старейший сервер первым, у сервера — умный профиль, затем «Полный VPN».
  const entries = [...repo.subscriptionXrayEntries(u.id)].reverse();
  const seen = new Set<string>();
  const profiles: unknown[] = [];
  // Профили одного сервера: умный, затем «Полный VPN». Для входа через промежуточный
  // сервер — те же профили со своим serverId, адресом промежуточного и «через …».
  const pushProfiles = (
    srv: NonNullable<ReturnType<typeof repo.getServer>>,
    via?: repo.RelayEntry,
  ) => {
    const cfg = repo.getEndpointConfig(srv.host);
    // Значок и флаг — ровно как в remarks конфига (флаг страны первым, значок вторым).
    const emoji = (srv.flagEmoji || '').trim();
    const cflag = (srv.country || '').trim().match(/^(\p{Regional_Indicator}{2})/u)?.[1] ?? '';
    const icon = cflag && emoji && cflag !== emoji ? cflag + emoji : cflag || emoji;
    const baseRemark = via ? via.remark : [icon, srv.name].filter(Boolean).join(' ');
    const sid = via ? relayServerId(srv.id, via.variantId) : srv.id;
    // Вход через промежуточный жив, если жив промежуточный и цепочка не провалила проверку.
    // Связь панели с самим выходом не в счёт: её режут так же, как людям.
    // Вход-цепочка — по последней проверке самого входа.
    const online = via ? (via.via ? via.via.agent === 'online' : true) && via.ok !== false : srv.agent === 'online' && srv.endpointOk;
    for (const mode of profilesFor(u, srv)) {
      const q = [via ? `via=${encodeURIComponent(via.variantId)}` : '', mode === 'full' ? 'profile=full' : ''].filter(Boolean).join('&');
      profiles.push({
        profileId: mode === 'full' ? `${sid}:full` : sid,
        serverId: sid,
        host: via?.via ? via.via.host : srv.host,
        remark: mode === 'smart' ? `${baseRemark} · Умная маршрутизация` : baseRemark,
        // Умный профиль — рекомендуемый; полный — по явному желанию человека.
        recommended: mode === 'smart',
        // Основной путь к серверу (см. novpn.primary в /full).
        ...(via && srv.defaultPath === via.variantId ? { primaryPath: true } : {}),
        protocols: srv.protocols,
        online,
        subLink: `${origin}/sub/${token}/server/${srv.id}/full${q ? `?${q}` : ''}`,
        routing: {
          mode,
          // ВНИМАНИЕ на семантику: false (по умолчанию) — приватные подсети идут НАПРЯМУЮ,
          // мимо туннеля; true — они идут ЧЕРЕЗ туннель (самохостер добирается до локалки
          // своего сервера). Это одинаково в обоих режимах.
          lanAccess: cfg.lanAccess,
          // Какие прокси-каналы разрешены как АВАРИЙНЫЙ транспорт, если Xray заблокируют.
          // Это не маршрутизация и не список исключений. null = все доступные.
          fallbackTypes: cfg.fallbackTypes,
          // Сколько собственных доменов сервера дополняют список. В full — 0: правил нет.
          ownExceptions: mode === 'smart' ? (cfg.whitelistDomains?.length ?? 0) : 0,
          // Через сколько ЧАСОВ полный VPN сам вернётся на умный (0 — не возвращать).
          // Исполняет приложение NoVPN: сервер отдаёт два конфига и не знает, каким из
          // них пользуются. Чужие клиенты поле игнорируют, у них переключение ручное.
          fullTimeoutHours: cfg.fullTimeoutHours,
        },
      });
    }
  };
  const kept: Array<{ serverId: string; link: string }> = [];
  for (const e of entries) {
    if (seen.has(e.serverId)) continue;
    seen.add(e.serverId);
    const srv = repo.getServer(e.serverId);
    if (!srv) continue;
    kept.push(e);
    pushProfiles(srv);
  }
  // Входы — после всех обычных, 1:1 с /full (тот же выбор цепочек по клиенту).
  for (const r of repo.subscriptionRelayEntries(u.id, kept, chainCapable(req as never))) {
    const srv = repo.getServer(r.serverId);
    if (srv) pushProfiles(srv, r);
  }
  res.setHeader('Cache-Control', 'no-store');
  res.json({
    schemaVersion: CONTRACT_SCHEMA_VERSION,
    panel: { name: repo.brandName(), origin },
    routingResources: {
      manifest: `${origin}/routing/manifest.json`,
      upstream: `${origin}/routing/upstream.json`,
      apps: `${origin}/routing/apps.json`,
      geosite: `${origin}/routing/autoroute/geosite.dat`,
      geoip: `${origin}/routing/autoroute/geoip.dat`,
    },
    profiles,
    // Объявления администратора для этого приложения (платформа и версия — из X-NoVPN-App).
    // Аддитивное поле: старые приложения его пропускают.
    announcements: announcementsFor(clientOf(req as never)),
    // Резервный пул: сколько аварийных серверов доступно этому пользователю и где
    // их забрать. Сами серверы в обычном списке НЕ показываются — клиент держит
    // их скрытыми и уходит на них только при недоступности обычной инфраструктуры.
    backup: (() => {
      // Пул С УЧЁТОМ настроек и лимитов (корзины whitelist/outage). Состояния корзин
      // отдаём клиенту, чтобы он понимал: доступно / не положено уровню / лимит исчерпан.
      const pool = backupRepo.reservePoolForUser(u.id);
      return {
        available: pool.links.length > 0,
        count: pool.links.length,
        priority: u.priorityAccess,
        whitelist: pool.whitelist,
        outage: pool.outage,
        sub: `${origin}/sub/${token}/backup`,
      };
    })(),
  });
}));

// Резервный пул конкретного пользователя: base64-список ссылок аварийных серверов
// (общий пул при «Приоритетном доступе» + личная резервная подписка). Формат тот же,
// что у обычной подписки — на устройстве его разбирает тот же движок.
router.get('/sub/:token/backup', (req, res) => {
  const u = repo.getUserBySubToken(String(req.params.token ?? ''));
  // Тот же гейт, что у основной подписки: доступ закрыт — резерва нет. Это чужие серверы,
  // доступ к которым панель отозвать не может.
  if (!u || accessStop(u)) return res.status(404).send('');
  // Клиент может запросить конкретную КОРЗИНУ: ?kind=whitelist|outage. Без параметра —
  // обе доступные (обратная совместимость со старыми клиентами, тянущими весь пул).
  if (appOnlyBlocks(u, req as never)) return sendAppOnlyStub(res, req as never, 'links');
  const kp = String(req.query.kind ?? '');
  const kind = kp === 'whitelist' || kp === 'outage' ? kp : undefined;
  const pool = backupRepo.reservePoolForUser(u.id, kind);
  // Подписка «на оба назначения» во всём пуле встречается дважды — ссылки без повторов.
  const links = [...new Set(pool.links.map((e) => e.link).filter(Boolean))];
  res.setHeader('Content-Type', 'text/plain; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Profile-Title', 'NoVPN Reserve');
  // Состояние корзин (ok/off/exhausted) — чтобы клиент показал «лимит исчерпан», а не молчал.
  res.setHeader('X-Reserve-Whitelist', pool.whitelist);
  res.setHeader('X-Reserve-Outage', pool.outage);
  res.send(Buffer.from(links.join('\n'), 'utf8').toString('base64'));
});

// Личная резервная подписка пользователя: добавить/заменить и удалить. Не смешивается
// с обычной подпиской — участвует только в аварийном пуле. Управляется из приложения.
router.put('/sub/:token/backup/personal', (req, res) => {
  const u = repo.getUserBySubToken(String(req.params.token ?? ''));
  if (!u || !u.isActive) return res.status(404).json(err('not_found', 'Подписка не найдена.'));
  const url = String((req.body ?? {}).url ?? '').trim();
  if (!/^https?:\/\//i.test(url)) return res.status(400).json(err('bad_url', 'Ссылка должна начинаться с http:// или https://'));
  // Одна личная резервная подписка на пользователя: если есть — заменяем URL.
  const existing = backupRepo.listBackupSubscriptions(u.id)[0];
  const sub = existing
    ? backupRepo.updateBackupSubscription(existing.id, { url, enabled: 1, etag: null, last_modified: null })!
    : backupRepo.insertBackupSubscription({ ownerUserId: u.id, title: 'Личная резервная', url });
  void refreshBackup(sub.id).catch(() => {});
  res.json({ ok: true, id: sub.id });
});

router.delete('/sub/:token/backup/personal', (req, res) => {
  const u = repo.getUserBySubToken(String(req.params.token ?? ''));
  if (!u || !u.isActive) return res.status(404).json(err('not_found', 'Подписка не найдена.'));
  for (const s of backupRepo.listBackupSubscriptions(u.id)) backupRepo.deleteBackupSubscription(s.id);
  res.json({ ok: true });
});

// Журнал диагностики от клиента (§13): телефон копит записи о том, что проверял и
// как решил, и досылает их, когда интернет восстановился. Помогает понять причину
// сбоев на этапе тестирования. Отправку можно выключить в настройках приложения.
router.post('/sub/:token/diag', (req, res) => {
  const u = repo.getUserBySubToken(String(req.params.token ?? ''));
  if (!u || !u.isActive) return res.status(404).json(err('not_found', 'Подписка не найдена.'));
  // Режем СРАЗУ: тело (до 1 МБ JSON) могло нести десятки тысяч мелких объектов — незачем
  // гонять их через map/filter. Берём ПОСЛЕДНИЕ записи: Android шлёт всё накопленное одним
  // запросом (до 300, старые первыми) и по ответу 2xx помечает отправленным всё — при
  // прежнем «первые 100» самые свежие записи, ближайшие к сбою, терялись навсегда.
  const items = Array.isArray((req.body ?? {}).items) ? (req.body.items as unknown[]).slice(-backupRepo.DIAG_BATCH_MAX) : [];
  const entries = items
    .map((it) => it as { at?: unknown; kind?: unknown; text?: unknown })
    .filter((it) => it && typeof it.text === 'string')
    .map((it) => ({ at: String(it.at ?? ''), kind: String(it.kind ?? ''), text: String(it.text ?? '') }));
  const saved = backupRepo.addClientDiag(u.id, entries);
  res.json({ ok: true, saved });
});

// Админ: журнал диагностики конкретного пользователя.
router.get('/api/admin/users/:id/diag', requireAdmin, (req, res) => {
  const u = repo.getUser(req.params.id!);
  if (!u) return res.status(404).json(err('not_found', 'Пользователь не найден.'));
  res.json({ entries: backupRepo.listClientDiag(u.id) });
});

// ── admin: объявления в приложениях ──
router.get('/api/admin/announcements', requireAdmin, (_req, res) => {
  res.json({ announcements: repo.listAnnouncements() });
});
router.post('/api/admin/announcements', requireAdmin, (req, res) => {
  const b = req.body ?? {};
  const text = String(b.text ?? '').trim();
  if (!text || text.length > 500) return res.status(400).json(err('validation', 'Текст объявления — от 1 до 500 символов.'));
  const audience = String(b.audience ?? 'all');
  if (!['all', 'android', 'windows', 'happ'].includes(audience)) return res.status(400).json(err('validation', 'Неизвестно, кому показывать.'));
  const below = b.belowVersion == null || b.belowVersion === '' ? null : String(b.belowVersion).trim();
  if (below && !/^\d{1,4}(\.\d{1,4}){0,3}$/.test(below)) return res.status(400).json(err('validation', 'Версия — числа через точку, например 0.2.15.'));
  const days = b.days == null || b.days === '' ? null : Number(b.days);
  if (days != null && (!Number.isFinite(days) || days < 1)) return res.status(400).json(err('validation', 'Срок — целое число дней от 1.'));
  const a = repo.createAnnouncement({
    text,
    audience: audience as 'all' | 'android' | 'windows' | 'happ',
    belowVersion: audience === 'android' || audience === 'windows' ? below : null,
    update: b.update === true && audience !== 'happ',
    days,
  });
  repo.addLog(`Объявление в приложениях (${audience}${a.belowVersion ? ` ниже ${a.belowVersion}` : ''}): ${text.slice(0, 80)}`);
  res.json(a);
});
router.delete('/api/admin/announcements/:id', requireAdmin, (req, res) => {
  if (!repo.deleteAnnouncement(String(req.params.id ?? ''))) return res.status(404).json(err('not_found', 'Объявление не найдено.'));
  repo.addLog('Объявление в приложениях убрано');
  res.json({ ok: true });
});

// Какие приложения забирают подписку человека (по HWID или User-Agent), свежие первыми.
router.get('/api/admin/users/:id/clients', requireAdmin, (req, res) => {
  const u = repo.getUser(req.params.id!);
  if (!u) return res.status(404).json(err('not_found', 'Пользователь не найден.'));
  res.json({ clients: repo.listSubClients(u.id) });
});

// ── общий лимит устройств: список и «отключить/включить/убрать» (1.7.17) ──

/** Отключить/включить устройство человека — общее для админа и личного кабинета. */
function setAppDeviceState(userId: string, key: string, state: unknown, who: 'admin' | 'self'): { status: number; body: unknown } {
  if (state !== 'ok' && state !== 'off') return { status: 400, body: err('bad_state', 'Состояние — ok или off.') };
  const title = repo.userDevicesSummary(userId).devices.find((d) => d.key === key)?.title ?? 'устройство';
  const r = repo.setUserDeviceState(userId, key, state);
  if (!r.ok) {
    return r.reason === 'limit'
      ? { status: 409, body: err('devices', 'Места в лимите устройств нет — сначала отключите другое устройство.') }
      : { status: 404, body: err('not_found', 'Устройство не найдено.') };
  }
  const by = who === 'admin' ? 'администратором' : 'в личном кабинете';
  repo.addHistory(userId, `Устройство «${title}» ${state === 'off' ? 'отключено' : 'включено'} ${by}`);
  return { status: 200, body: { ok: true, summary: repo.userDevicesSummary(userId) } };
}

router.get('/api/admin/users/:id/app-devices', requireAdmin, (req, res) => {
  const u = repo.getUser(req.params.id!);
  if (!u) return res.status(404).json(err('not_found', 'Пользователь не найден.'));
  res.json(repo.userDevicesSummary(u.id));
});

router.post('/api/admin/users/:id/app-devices/state', requireAdmin, (req, res) => {
  const u = repo.getUser(req.params.id!);
  if (!u) return res.status(404).json(err('not_found', 'Пользователь не найден.'));
  const r = setAppDeviceState(u.id, String(req.body?.key ?? ''), req.body?.state, 'admin');
  res.status(r.status).json(r.body);
});

router.delete('/api/admin/users/:id/app-devices', requireAdmin, (req, res) => {
  const u = repo.getUser(req.params.id!);
  if (!u) return res.status(404).json(err('not_found', 'Пользователь не найден.'));
  if (!repo.forgetUserDevice(u.id, String(req.query.key ?? ''))) return res.status(404).json(err('not_found', 'Устройство не найдено.'));
  res.json({ ok: true, summary: repo.userDevicesSummary(u.id) });
});

// Личный кабинет: свои устройства. Только вошедший человек (админ — через карточку).
router.get('/api/public/app-devices', requireUserOrAdmin, (req, res) => {
  const uid = req.session?.userId;
  if (!uid) return res.status(400).json(err('no_user', 'Откройте личный кабинет по своей ссылке.'));
  res.json(repo.userDevicesSummary(uid));
});

router.post('/api/public/app-devices/state', requireUserOrAdmin, (req, res) => {
  const uid = req.session?.userId;
  if (!uid) return res.status(400).json(err('no_user', 'Откройте личный кабинет по своей ссылке.'));
  const r = setAppDeviceState(uid, String(req.body?.key ?? ''), req.body?.state, 'self');
  res.status(r.status).json(r.body);
});

// Отчёт клиента о резервном расходе: внешние серверы мы по SSH не опрашиваем,
// поэтому сколько трафика ушло через резерв, знает только приложение. Присылает
// host сервера и байты за интервал; подписку сопоставляем по host на бэкенде.
router.post('/sub/:token/backup/usage', (req, res) => {
  const u = repo.getUserBySubToken(String(req.params.token ?? ''));
  if (!u || !u.isActive) return res.status(404).json(err('not_found', 'Подписка не найдена.'));
  const body = req.body ?? {};
  const items: Array<{ host?: unknown; bytes?: unknown; kind?: unknown }> = Array.isArray(body.items)
    ? body.items
    : [{ host: body.host, bytes: body.bytes }];
  let counted = 0;
  for (const it of items.slice(0, 50)) {
    const host = String(it.host ?? '').trim();
    const bytes = Math.trunc(Number(it.bytes));
    // kind — в каком режиме клиент был на резерве (новые приложения); нужен для подписок
    // «на оба назначения», чтобы расход лёг в правильный лимит.
    const ck = it.kind === 'outage' || it.kind === 'whitelist' ? it.kind : undefined;
    if (host && Number.isFinite(bytes) && bytes > 0 && backupRepo.attributeBackupTraffic(u.id, host, bytes, ck)) counted += 1;
  }
  res.json({ ok: true, counted });
});

// Пер-серверная подписка: ОДИН сервер со СВОИМ обходом/политикой (не общий балансир).
// В приложении = отдельный профиль на сервер. Ссылки формируются в bootstrap.servers[].subLink.
router.get('/sub/:token/server/:id/full', (req, res) => {
  const u = repo.getUserBySubToken(String(req.params.token ?? ''));
  if (!u) return res.status(404).send('');
  const stop = accessStop(u);
  if (stop) return sendStop(res, req, 'json', stop, u);
  const serverId = String(req.params.id ?? '');
  // Доступ строго как у subscriptionXrayLinks: сервер разрешён, xray-протокол, не отвязан.
  if (!u.allowedProtocols.includes('xray') || !u.allowedServers.includes(serverId)) return res.status(404).send('');
  const srv = repo.getServer(serverId);
  if (!srv || srv.detached || !srv.protocols.includes('xray')) return res.status(404).send('');
  let links = repo.subscriptionXrayLinks(u.id, serverId);
  // ?via=<вариант> — тот же сервер, но через вход (если он этому человеку показан).
  const viaId = String(req.query.via ?? '');
  let via: SubVia | undefined;
  if (viaId) {
    const r = repo
      .subscriptionRelayEntries(u.id, repo.subscriptionXrayEntries(u.id, serverId), chainCapable(req as never))
      .find((x) => x.variantId === viaId);
    if (!r) return res.status(404).send('');
    via = subVia(r, srv.host);
    links = [r.link];
  }
  // ?profile=full — отдельный импорт профиля «Полный VPN» (только если он положен).
  const wanted = String(req.query.profile ?? '') === 'full' ? 'full' : 'smart';
  const dv = admitClient(u, req as never);
  if (dv !== 'ok') return sendAppOnlyStub(res, req as never, 'json', deviceDenial(dv, u.deviceLimit), u.id);
  if (appOnlyBlocks(u, req as never)) return sendAppOnlyStub(res, req as never, 'json');
  const allowed = profilesFor(u, srv, isThirdPartyClient(req as never) && !u.fullAccess);
  const profile = allowed.includes(wanted) ? wanted : allowed[0]!;
  const geoDat = wantsGeoDat(req as never);
  const json = buildUserXrayFull(u, links, srv, profile, geoDat, via);
  if (!json) return res.status(404).send('');
  setHappAnnounce(res, req as never);
  // Пер-серверная подписка: маршрутизация Happ строго по ЭТОМУ серверу. Включён
  // «Доступ в локалку» → домашние подсети уводим в туннель (RDP/доступ к домашней
  // сети). 10.0.0.0/8 не берём — пересекается с мобильными сетями.
  const lanSubnets = repo.getEndpointConfig(srv.host).lanAccess ? ['192.168.0.0/16', '172.16.0.0/12'] : [];
  sendUserXrayFull(res, u, json, geoDat ? happRoutingLink(reqOrigin(req as never), lanSubnets) : undefined);
});

// ── bootstrap ──
// ТОЛЬКО для админа: содержит коды доступа всех пользователей и конфиги всех
// устройств. Публичная часть сайта пользуется /api/public/bootstrap.
router.get('/api/bootstrap', requireAdmin, (_req, res) => {
  // Пока пароль дефолтный — НЕ раскрываем данные (коды/токены/устройства/прокси):
  // отдаём пустышку с флагом смены, чтобы UI показал экран смены пароля. Полные данные —
  // только после установки своего пароля.
  if (isDefaultAdminPassword())
    return res.json({
      users: [], devices: [], servers: [], apps: [], settings: repo.getSettings(),
      telegram: { enabled: false, tokenMasked: null, mode: 'polling', proxyOn: false, proxyType: 'http', proxyHost: '', proxyPort: '', proxyLogin: '', proxyPassSet: false, template: '', status: 'stopped', linkedUserIds: [] },
      adminLog: [], jobErrors: [], history: {},
      dbHealth: { dbPath: '', container: true, confirmedPersistent: true, risky: false },
      mustChangePassword: true,
    });
  res.json(repo.buildBootstrap());
});

// Данные публичной части. Без входа по коду — только справочники;
// со входом — плюс свои устройства. Чужое не отдаётся никогда.
router.get('/api/public/bootstrap', (req, res) => {
  if (req.session?.userId) repo.noteUserRequest(String(req.session.userId));
  res.json(repo.buildPublicBootstrap(req.session?.userId, reqOrigin(req)));
});

/** Общие проверки доступа, одинаковые для входа по коду и по ссылке. */
function accessError(u: User): { type: string; message: string; contact: { url: string; label: string } | null } | null {
  const stop = accessStop(u);
  if (!stop) return null;
  const c = contactFor(u.id);
  return { type: stop.type, message: stopMessage(stop, c), contact: c ? { url: c.url, label: c.label } : null };
}

// ── public: check code ──
// Старый способ входа. Работает только у тех, кому он был разрешён при переходе
// на ссылки, и только до code_login_until. Защищён от перебора: 6 цифр — это
// миллион вариантов, без лимита попыток рабочий код находится за час.
router.post('/api/public/check-code', (req, res) => {
  // Отдельный от админского входа bucket: перебор кода не должен блокировать
  // вход администратора с того же IP, и наоборот.
  const ip = `code:${clientIp(req)}`;
  const gate = guard.checkAllowed(ip);
  if (!gate.allowed) return res.status(429).json(err('rate_limited', gate.message!));

  const code = String(req.body?.code ?? '');
  const u = repo.getUserByCode(code);
  if (!u) {
    const v = guard.noteFailure(ip);
    return res.json(err(v.allowed ? 'not_found' : 'rate_limited', v.allowed ? 'Код не найден. Проверьте правильность ввода.' : v.message!));
  }
  // Вход по коду разрешён не всем и не навсегда.
  const until = repo.getCodeLoginUntil(u.id);
  if (!until || new Date(until) < new Date()) {
    guard.noteFailure(ip);
    return res.json(err('disabled', 'Вход по коду больше не работает. Откройте личную ссылку, которую вам отправил администратор.'));
  }
  const bad = accessError(u);
  // Отказ доступа по ВАЛИДНОМУ коду тоже расходует бюджет перебора: иначе такой
  // ответ был бы «бесплатным» зондом, отличающим существующий код от несуществующего.
  if (bad) {
    guard.noteFailure(ip);
    return res.json({ error: bad });
  }
  // Вход по коду числом устройств НЕ ограничиваем: лимит относится к выпуску
  // AmneziaWG-устройств и проверяется при выдаче, а не при входе.

  guard.noteSuccess(ip);
  // Регенерируем сессию при входе (анти-фиксация: заранее подложенный SID не станет
  // авторизованным). Личность берётся из свежей сессии, не из тела запроса.
  req.session.regenerate((e) => {
    if (e) return res.status(500).json(err('server', 'Ошибка сессии, повторите вход.'));
    req.session.userId = u.id;
    res.json({ user: toPublicUserView(u), codeLoginUntil: until });
  });
});

// ── public: вход по личной ссылке ──
// Основной способ: токен длинный, перебирать бессмысленно, набирать руками не надо.
router.post('/api/public/token-login', (req, res) => {
  const token = String(req.body?.token ?? '');
  const u = token ? repo.getUserByAccessToken(token) : null;
  if (!u) return res.json(err('not_found', 'Ссылка недействительна. Попросите у администратора новую.'));
  const bad = accessError(u);
  if (bad) return res.json({ error: bad });
  req.session.regenerate((e) => {
    if (e) return res.status(500).json(err('server', 'Ошибка сессии, повторите вход.'));
    req.session.userId = u.id;
    res.json({ user: toPublicUserView(u) });
  });
});

// Разрешение личной ссылки в подписку для НАШИХ клиентов (Desktop/Android). Ссылку
// вида https://<домен>/k/<accessToken> мы отправляем пользователю; клиент вытаскивает
// токен и зовёт этот эндпоинт, получая прямые URL подписки (обычной/полной/meta) — и
// дальше работает как с обычной подпиской, без ввода кодов/паролей руками.
router.get('/api/public/resolve', (req, res) => {
  const token = String(req.query.token ?? '');
  const u = token ? repo.getUserByAccessToken(token) : null;
  if (!u) return res.status(404).json(err('not_found', 'Ссылка недействительна. Попросите у администратора новую.'));
  const bad = accessError(u);
  if (bad) return res.status(403).json({ error: bad });
  const subToken = repo.getSubToken(u.id);
  if (!subToken) return res.status(404).json(err('not_found', 'Подписка ещё не выдана.'));
  // Как у всех выдаваемых ссылок: домен из настроек главнее, публичный адрес — только https
  // (иначе приложение сохраняло http://-подписку, и Android её не пускал).
  const origin = repo.publicBaseUrl(reqOrigin(req));
  res.json({
    sub: `${origin}/sub/${subToken}`,
    full: `${origin}/sub/${subToken}/full`,
    meta: `${origin}/sub/${subToken}/meta.json`,
  });
});

// Перевыпуск подписки самим пользователем (кабинет): поделился с кем-то — и передумал.
// Меняются адрес подписки, личная ссылка, ключи Xray, прокси; чужие входы в кабинет
// завершаются, текущий — остаётся (он и показывает человеку новую ссылку).
router.post('/api/public/rotate-subscription', requireUserOrAdmin, async (req, res) => {
  const userId = req.session.userId;
  if (!userId) return res.status(403).json(err('unauthorized', 'Войдите в личный кабинет по своей ссылке.'));
  const u = repo.getUser(String(userId));
  if (!u) return res.status(404).json(err('not_found', 'Пользователь не найден.'));
  const bad = accessError(u);
  if (bad) return res.status(403).json({ error: bad });
  const wait = selfRotateWaitMin(u.id);
  if (wait > 0) {
    return res.status(429).json(err('rate_limited', `Подписку недавно перевыпускали. Повторить можно через ${wait} мин.`));
  }
  try {
    res.json(await rotateSubscription(u.id, { origin: reqOrigin(req), keepSid: req.sessionID, by: 'user' }));
  } catch (e) {
    res.status(400).json(err('server', e instanceof Error ? e.message : 'Не удалось перевыпустить подписку.'));
  }
});

router.post('/api/public/logout', (req, res) => {
  delete req.session.userId;
  res.json({ ok: true });
});


/** «Только приложение NoVPN»: человеку в кабинете не отдаём vless-ссылку и .conf — только
 *  подписку, которую примет лишь наше приложение. Админ видит всё. */
function hideIssued(out: IssueDeviceResult): IssueDeviceResult {
  return { ...out, link: undefined, conf: undefined, vpnKey: undefined, device: repo.hideRawConfig(out.device) } as IssueDeviceResult;
}

// ── public: issue device ──
router.post('/api/public/devices', requireUserOrAdmin, async (req, res) => {
  try {
    const { name, serverId, protocol } = req.body ?? {};
    // Личность — из сессии; userId из тела принимается только от админа,
    // который выпускает конфиг за пользователя из панели. Иначе любой мог бы
    // выпустить конфиг за другого, просто подставив чужой id.
    const targetId = req.session.admin && req.body?.userId ? String(req.body.userId) : String(req.session.userId);
    const u = repo.getUser(targetId);
    if (!u) return res.status(404).json(err('not_found', 'Пользователь не найден.'));
    // Статус/срок/квоту проверяет issueForUser, где админ (byAdmin) не ограничен —
    // чтобы предвыпустить конфиг приостановленному. Здесь блокируем только неадмина.
    if (!u.isActive && !req.session.admin) return res.status(403).json(err('disabled', 'Доступ отключён.'));
    if (protocol !== 'xray' && protocol !== 'amneziawg') return res.status(400).json(err('validation', 'Неизвестный протокол.'));
    // Лимит устройств (только AmneziaWG) и все проверки — внутри issueForUser,
    // единый источник правды. Дублирующая пред-проверка убрана, чтобы не расходиться.
    const out = await issueForUser(u, String(name || 'Устройство'), String(serverId), protocol, { byAdmin: !!req.session.admin });
    res.json(u.appOnly && !req.session.admin ? hideIssued(out) : out);
  } catch (e) {
    res.status(400).json(err('server', e instanceof Error ? e.message : 'Ошибка выпуска конфига.'));
  }
});

router.post('/api/public/devices/:id/reissue', requireUserOrAdmin, async (req, res) => {
  try {
    const d = repo.getDevice(req.params.id!);
    if (!d || !d.userId) return res.status(404).json(err('not_found', 'Устройство не найдено.'));
    if (!ownsDevice(req, d)) return res.status(404).json(err('not_found', 'Устройство не найдено.'));
    const u = repo.getUser(d.userId);
    if (!u) return res.status(404).json(err('not_found', 'Пользователь не найден.'));
    if (d.protocol !== 'xray' && d.protocol !== 'amneziawg') return res.status(400).json(err('validation', 'Протокол не поддерживается.'));
    // Перевыпуск — это ВЫПУСК свежего рабочего конфига, поэтому подчиняется тому же
    // гейту доступа, что и обычная выдача: приостановленный/истёкший/исчерпавший квоту
    // НЕ-админ иначе восстановил бы VPN из живой сессии, обойдя отключение и лимит
    // трафика (в т.ч. enforcement квоты AWG/Xray). Админ (byAdmin) — без ограничений.
    if (!req.session.admin) {
      const bad = accessError(u);
      if (bad) return res.status(403).json({ error: bad });
    }
    const server = repo.getServer(d.serverId);
    if (!server) return res.status(404).json(err('not_found', 'Сервер этого конфига удалён. Выпустите новый конфиг.'));
    // И той же ОБЛАСТИ, что обычная выдача (issueForUser): сервер и протокол должны быть
    // по-прежнему разрешены человеку. Администратор убрал у человека сервер — его устройство
    // лишь помечается отключённым и ещё несколько дней видно в кабинете; без этой проверки
    // кнопка «Перевыпустить» возвращала рабочий конфиг на снятый сервер (27.12.2026).
    if (!req.session.admin) {
      if (!u.allowedServers.includes(d.serverId))
        return res.status(403).json(err('forbidden', 'Этот сервер вам больше недоступен. Обратитесь к администратору.'));
      if (!(u.allowedProtocols as string[]).includes(d.protocol) || !(server.protocols as string[]).includes(d.protocol))
        return res.status(403).json(err('forbidden', 'Этот способ подключения вам больше недоступен. Обратитесь к администратору.'));
    }
    // Лимит устройств + отзыв старого + активация нового — под ПЕР-ПОЛЬЗОВАТЕЛЬСКОЙ
    // блокировкой (как обычная выдача issueForUser). Иначе параллельные reissue/issue
    // обошли бы лимит AmneziaWG: проверка «сосчитать активные → активировать» не
    // атомарна через await, и две реактивации отключённых устройств прошли бы разом.
    const result = await withUserIssueLock(
      u.id,
      async (): Promise<{ limit: true } | { limit: false; out: IssueDeviceResult }> => {
        // Перевыпуск НЕАКТИВНОГО AWG-устройства = его повторная активация → тот же лимит,
        // что и новый выпуск (иначе лимит обходится реактивацией). Админ — без лимита.
        if (
          !req.session.admin && !d.isActive && d.protocol === 'amneziawg' &&
          u.deviceLimit != null && repo.countUserDevices(u.id) >= u.deviceLimit
        ) {
          return { limit: true };
        }

        // СНАЧАЛА отзываем старый доступ на сервере. Иначе перевыпуск лишь забывает
        // старый ключ в панели, а на сервере он продолжает работать — навсегда и уже
        // без возможности отозвать (панель его перезатёрла). Именно ради этого
        // перевыпуск обычно и жмут: ключ утёк.
        const oldRow = repo.getDeviceRow(d.id);
        if (oldRow && (await sshHasSshAccess(server.id))) {
          if (oldRow.protocol === 'xray' && oldRow.uuid) await sshRevokeXray(server, oldRow.uuid);
          else if (oldRow.protocol === 'amneziawg' && oldRow.public_key) await sshRevokeAwg(server, oldRow.public_key);
        }

        let out: IssueDeviceResult;
        // quota_blocked: 0 — перевыпуск даёт СВЕЖИЙ живой пир на сервере, поэтому запись
        // возвращается в нормальное состояние enforcement. Если пользователь всё ещё сверх
        // лимита (админский перевыпуск), следующий цикл sync сам снимет пир заново; иначе
        // остался бы is_active=1 И quota_blocked=1 с рабочим пиром, который sync не трогает.
        if (d.protocol === 'xray') {
          const r = await createXrayCfg(server, d.name);
          const device = repo.updateDeviceFields(d.id, { is_active: 1, revoked_at: null, revoke_pending: 0, quota_blocked: 0, uuid: r.uuid, public_key: r.publicKey, link: r.link, conf: null })!;
          out = { device, link: r.link };
        } else {
          const r = await createAwgCfg(server, d.name);
          const device = repo.updateDeviceFields(d.id, {
            is_active: 1, revoked_at: null, revoke_pending: 0, quota_blocked: 0, public_key: r.publicKey, private_key_enc: encryptSecret(r.privateKey),
            preshared_key_enc: encryptSecret(r.presharedKey), client_ip: r.clientIp, conf: encConf(r.conf), link: null,
          })!;
          const vk = vpnLinkFromConf(r.conf, `${repo.brandName()} — ${server.name}`);
          out = { device, conf: r.conf, vpnKeyAvailable: !!vk, vpnKey: vk ?? undefined };
        }
        repo.addHistory(u.id, `Перевыпущен конфиг «${d.name}»`);
        return { limit: false, out };
      },
    );
    if (result.limit) {
      return res.status(403).json(err('devices', `Достигнут лимит устройств (${u.deviceLimit}). Отключите другое устройство.`));
    }
    res.json(u.appOnly && !req.session.admin ? hideIssued(result.out) : result.out);
  } catch (e) {
    res.status(400).json(err('server', e instanceof Error ? e.message : 'Ошибка.'));
  }
});

router.post('/api/public/devices/:id/revoke', requireUserOrAdmin, async (req, res) => {
  const d = repo.getDevice(req.params.id!);
  if (!d) return res.status(404).json(err('not_found', 'Устройство не найдено.'));
  if (!ownsDevice(req, d)) return res.status(404).json(err('not_found', 'Устройство не найдено.'));
  // Реальный отзыв на сервере. Подтверждён → ставим revoked_at (запись очистится
  // автоматически через grace). Сервер недоступен → revoke_pending: доступ снят в
  // панели, но запись НЕ удаляем и sync повторит отзыв (иначе конфиг осиротел бы живым).
  const revoked = await revokeDeviceOnServer(d.id);
  repo.updateDeviceFields(
    d.id,
    revoked ? { is_active: 0, revoked_at: repo.nowIso(), revoke_pending: 0 } : { is_active: 0, revoked_at: null, revoke_pending: 1 },
  );
  res.json({ ok: true, pending: !revoked });
});

router.delete('/api/public/devices/:id', requireUserOrAdmin, async (req, res) => {
  const d = repo.getDevice(req.params.id!);
  if (!d || !ownsDevice(req, d)) return res.status(404).json(err('not_found', 'Устройство не найдено.'));
  // Удалять запись безопасно ТОЛЬКО когда серверный отзыв подтверждён. Если конфиг
  // ещё активен или отзыв «висит» (revoke_pending), сначала отзываем; не удалось —
  // сохраняем запись как pending (sync повторит), иначе живой ключ осиротеет навсегда.
  const row = repo.getDeviceRow(d.id);
  if (d.isActive || row?.revoke_pending) {
    const revoked = await revokeDeviceOnServer(d.id);
    if (!revoked) {
      repo.updateDeviceFields(d.id, { is_active: 0, revoked_at: null, revoke_pending: 1 });
      return res.json({ ok: false, pending: true, message: 'Сервер недоступен — запись сохранена, отзыв повторится автоматически.' });
    }
  }
  repo.deleteDevice(req.params.id!);
  res.json({ ok: true });
});

// Переименовать конфиг (пользователь в кабинете или админ из карточки).
router.post('/api/public/devices/:id/rename', requireUserOrAdmin, (req, res) => {
  const d = repo.getDevice(req.params.id!);
  if (!d || !ownsDevice(req, d)) return res.status(404).json(err('not_found', 'Устройство не найдено.'));
  const name = String(req.body?.name ?? '').trim();
  if (!name) return res.status(400).json(err('validation', 'Укажите название.'));
  const updated = repo.renameDevice(d.id, name);
  res.json(updated);
});

// Массовая очистка конфигов: отзываем на сервере и удаляем записи. Идентичный путь
// для кабинета (пользователь чистит свои) и админки (админ чистит любые — ownsDevice
// пускает admin). Клиент присылает только те id, что оставил отмеченными.
router.post('/api/public/devices/cleanup', requireUserOrAdmin, async (req, res) => {
  const rawIds = Array.isArray(req.body?.ids) ? (req.body.ids as unknown[]).map(String) : [];
  // Ограничение: отзыв идёт по SSH последовательно, длинный список — риск таймаута.
  const ids = rawIds.slice(0, 100);
  if (ids.length === 0) return res.json({ deleted: 0, kept: 0, keptIds: [] });
  let deleted = 0;
  let kept = 0;
  const keptIds: string[] = []; // id, что оставили (сервер был недоступен) — для точной синхронизации кэша
  for (const id of ids) {
    const d = repo.getDevice(id);
    if (!d || !ownsDevice(req, d)) continue; // чужое/несуществующее — молча пропускаем
    // Отзываем на сервере, если конфиг ещё активен ИЛИ отзыв не подтверждён (revoke_pending):
    // иначе удаление осиротит живой ключ (неактивное устройство могло не отозваться на
    // недоступном сервере). Только с подтверждённым отзывом запись безопасно удалять.
    const row = repo.getDeviceRow(d.id);
    if (d.isActive || row?.revoke_pending) {
      const revoked = await revokeDeviceOnServer(d.id);
      if (!revoked) {
        // Сервер недоступен — не удаляем физически. revoke_pending: доступ снят в панели,
        // sync повторит отзыв; revoked_at НЕ ставим, чтобы автоочистка не удалила до подтверждения.
        repo.updateDeviceFields(d.id, { is_active: 0, revoked_at: null, revoke_pending: 1 });
        kept += 1;
        keptIds.push(d.id);
        continue;
      }
    }
    repo.deleteDevice(d.id);
    if (d.userId) repo.addHistory(d.userId, `Удалён конфиг «${d.name}» (очистка)`);
    deleted += 1;
  }
  res.json({ deleted, kept, keptIds });
});

// Выдать/получить прокси-аккаунт пользователя на сервере.
router.post('/api/public/proxy', requireUserOrAdmin, async (req, res) => {
  try {
    const { serverId } = req.body ?? {};
    const targetId = req.session.admin && req.body?.userId ? String(req.body.userId) : String(req.session.userId);
    const u = repo.getUser(targetId);
    if (!u) return res.status(404).json(err('not_found', 'Пользователь не найден.'));
    // issueProxyForUser проверяет статус/срок/квоту; админ (byAdmin) не ограничен.
    if (!u.isActive && !req.session.admin) return res.status(403).json(err('disabled', 'Доступ отключён.'));
    const acc = await issueProxyForUser(u, String(serverId), { byAdmin: !!req.session.admin });
    res.json(acc);
  } catch (e) {
    res.status(400).json(err('server', e instanceof Error ? e.message : 'Не удалось выдать прокси.'));
  }
});

// Отозвать прокси-аккаунт (удаляет логин на сервере).
router.post('/api/public/proxy/:id/revoke', requireUserOrAdmin, async (req, res) => {
  const row = repo.getProxyAccountRow(req.params.id!);
  if (!row) return res.status(404).json(err('not_found', 'Прокси не найден.'));
  // Владелец или админ.
  if (!req.session.admin && row.user_id !== String(req.session.userId))
    return res.status(404).json(err('not_found', 'Прокси не найден.'));
  try {
    const server = repo.getServer(row.server_id);
    if (server && (await sshHasSshAccess(server.id))) await sshRevokeProxyUser(server, row.login);
    repo.deactivateProxyAccount(row.id);
    res.json({ ok: true });
  } catch (e) {
    res.status(400).json(err('server', e instanceof Error ? e.message : 'Не удалось отозвать прокси.'));
  }
});

// ── admin: auth ──
// Логина нет — панель одноадминная. Тот же лимит попыток, что и на коде: с
// паролем по умолчанию «admin» подбор иначе тривиален.
router.post('/api/admin/login', (req, res) => {
  const ip = `admin:${clientIp(req)}`;
  const gate = guard.checkAllowed(ip);
  if (!gate.allowed) return res.status(429).json(err('rate_limited', gate.message!));

  const { password } = req.body ?? {};
  const ok = verifyAdminPassword(String(password ?? ''));
  if (!ok) {
    const v = guard.noteFailure(ip);
    return res.json({ ok: false, message: v.allowed ? undefined : v.message });
  }
  guard.noteSuccess(ip);
  req.session.regenerate((e) => {
    if (e) return res.status(500).json({ ok: false, message: 'Ошибка сессии, повторите вход.' });
    req.session.admin = true;
    res.json({ ok: true, mustChangePassword: isDefaultAdminPassword() });
  });
});

// Смена пароля администратора из панели.
router.post('/api/admin/password', requireAdmin, (req, res) => {
  const current = String(req.body?.current ?? '');
  const next = String(req.body?.next ?? '');
  // При первой обязательной смене (пароль ещё дефолтный) текущий НЕ спрашиваем:
  // сессия уже подтверждает админа, а дефолт и так известен — это лишняя преграда.
  // В обычной смене (пароль уже задан) текущий проверяем.
  if (!isDefaultAdminPassword() && !verifyAdminPassword(current))
    return res.status(400).json(err('validation', 'Текущий пароль неверен.'));
  if (next.length < 6) return res.status(400).json(err('validation', 'Новый пароль — минимум 6 символов.'));
  setAdminPassword(next);
  repo.addLog('Изменён пароль администратора');
  res.json({ ok: true });
});

// Перезапуск панели (после смены домена/порта). Контейнер поднимется сам:
// в docker-compose стоит restart: unless-stopped.
router.post('/api/admin/restart', requireAdmin, (_req, res) => {
  repo.addLog('Перезапуск панели по кнопке из настроек');
  res.json({ ok: true });
  setTimeout(() => process.exit(0), 400);
});

// Экстренная рассылка: админ пишет текст — бот отправляет всем привязанным.
router.post('/api/admin/broadcast', requireAdmin, async (req, res) => {
  try {
    const text = String(req.body?.text ?? '').trim();
    if (!text) return res.status(400).json(err('validation', 'Введите текст сообщения.'));
    if (text.length > 4000) return res.status(400).json(err('validation', 'Слишком длинное сообщение (макс. 4000 символов).'));
    const r = await broadcastToLinked(text);
    if (r.aborted)
      return res.json({ ...r, message: `Рассылка прервана: бот или прокси недоступны. Доставлено ${r.sent} из ${r.total}.` });
    res.json(r);
  } catch (e) {
    res.status(400).json(err('server', e instanceof Error ? e.message : 'Не удалось разослать.'));
  }
});
router.post('/api/admin/logout', (req, res) => {
  req.session.destroy(() => res.json({ ok: true }));
});

// ── admin: users ──
router.post('/api/admin/users', requireAdmin, (req, res) => {
  const b = req.body ?? {};
  const name = String(b.name ?? '').trim();
  if (!name) return res.status(400).json(err('validation', 'Укажите имя пользователя.'));
  // Код — внутренний идентификатор (и метка для Telegram-бота). Основной способ
  // входа это личная ссылка, поэтому код можно не задавать: сгенерируем сами.
  // Вручную заданный код принимаем, если он валиден и свободен.
  let code = String(b.code ?? '').trim();
  if (code) {
    if (!/^\d{6}$/.test(code)) return res.status(400).json(err('validation', 'Код должен состоять из 6 цифр.'));
    if (repo.codeExists(code)) return res.status(400).json(err('validation', 'Такой код уже используется — выберите другой.'));
  } else {
    code = repo.genUniqueCode();
  }
  const allowedServers: string[] = Array.isArray(b.allowedServers) ? b.allowedServers : [];
  if (allowedServers.length === 0) return res.status(400).json(err('validation', 'Выберите хотя бы один сервер.'));
  const allowedProtocols = (Array.isArray(b.allowedProtocols) ? b.allowedProtocols : []).filter((p: string) => p === 'xray' || p === 'amneziawg');
  const allowedProxies = (Array.isArray(b.allowedProxies) ? b.allowedProxies : []).filter((p: string) => p === 'http' || p === 'https' || p === 'socks5');
  if (allowedProtocols.length === 0 && allowedProxies.length === 0)
    return res.status(400).json(err('validation', 'Выберите хотя бы один протокол или прокси.'));

  const dl = normCount(b.deviceLimit);
  if (!dl.ok) return res.status(400).json(err('validation', 'Лимит устройств должен быть целым числом ≥ 0.'));
  const tl = normGb(b.trafficLimitGb);
  if (!tl.ok) return res.status(400).json(err('validation', 'Лимит трафика должен быть числом ≥ 0.'));
  const exp = normExpiry(b.expiresAt);
  if (!exp.ok) return res.status(400).json(err('validation', 'Срок действия должен быть корректной датой.'));

  const u = repo.insertUser({
    name, comment: String(b.comment ?? ''), category: typeof b.category === 'string' ? b.category : 'Общие', tags: Array.isArray(b.tags) ? b.tags : [],
    code, deviceLimit: dl.value, expiresAt: exp.value, trafficLimitGb: tl.value,
    resetPolicy: b.resetPolicy === 'monthly' ? 'monthly' : 'never', allowedServers,
    allowedProtocols, allowedProxies,
    codeLoginEnabled: b.codeLoginEnabled === true,
  });
  repo.addLog(`Создан пользователь «${u.name}»`);
  repo.addHistory(u.id, 'Пользователь создан');
  // Права, которые форма подставила из правил группы, — той же правкой, что и карточка.
  const extra: Record<string, unknown> = {};
  for (const k of ['priorityAccess', 'fullAccess', 'appOnly'] as const) if (b[k] === true) extra[k] = true;
  if (Object.keys(extra).length) {
    const r = patchUser(u, extra);
    if (r.ok) return res.json(r.user);
  }
  res.json(u);
});

// Включить/выключить вход по коду для пользователя. forever=true — бессрочно, без
// автосброса через codeLoginDays (для тех, кому код нужен постоянно).
router.post('/api/admin/users/:id/code-login', requireAdmin, (req, res) => {
  const u = repo.getUser(req.params.id!);
  if (!u) return res.status(404).json(err('not_found', 'Пользователь не найден.'));
  const enabled = req.body?.enabled === true;
  const forever = enabled && req.body?.forever === true;
  repo.setCodeLogin(u.id, enabled, forever);
  repo.addLog(`${enabled ? (forever ? 'Включён бессрочно' : 'Включён') : 'Отключён'} вход по коду «${u.name}»`);
  res.json(repo.getUser(u.id));
});

type PatchUserResult =
  | { ok: true; user: NonNullable<ReturnType<typeof repo.getUser>>; revoked: number }
  | { ok: false; message: string };

/** Правка профиля человека — одна для карточки и для «Применить ко всем в группе»: проверки,
 *  запись, лимит «в месяц», полный доступ на серверах, снятие конфигов вне разрешённого.
 *  Поля, которых нет в теле, не трогаются. */
function patchUser(u: NonNullable<ReturnType<typeof repo.getUser>>, b: Record<string, any>): PatchUserResult {
  const fields: Record<string, unknown> = {};
  if (b.name !== undefined) fields.name = String(b.name);
  if (b.comment !== undefined) fields.comment = String(b.comment);
  if (b.category !== undefined) fields.category = String(b.category);
  if (b.tags !== undefined) fields.tags = JSON.stringify(b.tags);
  if (b.deviceLimit !== undefined) {
    const r = normCount(b.deviceLimit);
    if (!r.ok) return { ok: false, message: 'Лимит устройств должен быть целым числом ≥ 0.' };
    fields.device_limit = r.value;
  }
  if (b.trafficLimitGb !== undefined) {
    const r = normGb(b.trafficLimitGb);
    if (!r.ok) return { ok: false, message: 'Лимит трафика должен быть числом ≥ 0.' };
    fields.traffic_limit_gb = r.value;
  }
  if (b.expiresAt !== undefined) {
    // null/пусто = снять срок; мусорную строку отвергаем, иначе NaN-сравнение тихо
    // сделало бы пользователя бессрочным.
    const r = normExpiry(b.expiresAt);
    if (!r.ok) return { ok: false, message: 'Срок действия должен быть корректной датой.' };
    fields.expires_at = r.value;
  }
  const policy = b.resetPolicy !== undefined ? (b.resetPolicy === 'monthly' ? 'monthly' : 'never') : null;
  if (b.priorityAccess !== undefined) fields.priority_access = b.priorityAccess ? 1 : 0;
  const fullAccess = b.fullAccess !== undefined ? b.fullAccess === true : null;
  if (fullAccess !== null) fields.full_access = fullAccess ? 1 : 0;
  if (b.allowedServers !== undefined) {
    if (!Array.isArray(b.allowedServers)) return { ok: false, message: 'Список серверов должен быть массивом.' };
    fields.allowed_servers = JSON.stringify(b.allowedServers);
  }
  let protocolsSet = b.allowedProtocols !== undefined;
  if (protocolsSet)
    fields.allowed_protocols = JSON.stringify(
      (Array.isArray(b.allowedProtocols) ? (b.allowedProtocols as string[]) : []).filter((p) => p === 'xray' || p === 'amneziawg'),
    );
  if (b.allowedProxies !== undefined)
    fields.allowed_proxies = JSON.stringify(
      (Array.isArray(b.allowedProxies) ? (b.allowedProxies as string[]) : []).filter((p) => p === 'http' || p === 'https' || p === 'socks5'),
    );
  // «Только приложение NoVPN»: Amnezia и прокси работают только в чужих приложениях —
  // у такого человека их нет, что бы ни пришло в теле (и уже выданные снимаются ниже).
  const appOnly = b.appOnly !== undefined ? b.appOnly === true : u.appOnly === true;
  if (b.appOnly !== undefined) fields.app_only = appOnly ? 1 : 0;
  if (appOnly) {
    fields.allowed_protocols = JSON.stringify(['xray']);
    fields.allowed_proxies = JSON.stringify([]);
    protocolsSet = true;
  }
  let updated = repo.updateUserFields(u.id, fields);
  // Лимит «в месяц» / «за всё время»: базовая линия считается в repo, чтобы расход
  // текущего месяца не обнулился при переводе.
  if (policy && policy !== u.resetPolicy) {
    repo.setResetPolicy(u.id, policy);
    repo.addHistory(u.id, policy === 'monthly' ? 'Лимит трафика считается за месяц' : 'Лимит трафика считается за всё время');
    updated = repo.getUser(u.id);
  }
  // «Полный доступ (без защиты)» живёт на серверах — перестраиваем исключения в фоне.
  if (fullAccess !== null && fullAccess !== (u.fullAccess === true)) {
    repo.addLog(`Полный доступ (без защиты) «${u.name}»: ${fullAccess ? 'включён' : 'выключен'}`);
    repo.addHistory(u.id, `Полный доступ (без защиты) ${fullAccess ? 'включён' : 'выключен'}`);
    if (repo.getSettings().ruGuard === true) void applyRuGuardAll().catch(() => {});
  }
  if (b.appOnly !== undefined && appOnly !== (u.appOnly === true)) {
    repo.addLog(`Только приложение NoVPN «${u.name}»: ${appOnly ? 'включено' : 'выключено'}`);
    repo.addHistory(u.id, `Только приложение NoVPN: ${appOnly ? 'включено' : 'выключено'}`);
  }
  // Сузили allowedServers/allowedProtocols → уже выданные конфиги вне нового списка
  // помечаем на отзыв (is_active=0, revoke_pending=1): sync-цикл снимет их с сервера
  // (retry-проход). Подписка их уже не отдаёт (см. subscriptionXrayLinks). Fix #1.
  let revoked = 0;
  if (updated && (b.allowedServers !== undefined || protocolsSet)) {
    for (const d of outOfScopeDevices(updated)) {
      repo.updateDeviceFields(d.id, { is_active: 0, revoke_pending: 1, revoked_at: null });
      revoked += 1;
    }
    if (revoked) repo.addLog(`Профиль «${updated.name}»: снято ${revoked} конфиг(ов) вне разрешённых серверов/протоколов`);
  }
  if (!updated) return { ok: false, message: 'Пользователь не найден.' };
  return { ok: true, user: updated, revoked };
}

/** Активные конфиги человека вне его разрешённых серверов/протоколов. Пустой список
 *  серверов = «ни одного сервера» (симметрично issue.ts и subscriptionXrayEntries). */
function outOfScopeDevices(u: { id: string; allowedServers: string[]; allowedProtocols: string[] }) {
  const okServers = new Set(u.allowedServers);
  const okProtos = new Set<string>(u.allowedProtocols);
  return repo.listDevicesOfUser(u.id).filter((d) => d.isActive && (!okServers.has(d.serverId) || !okProtos.has(d.protocol)));
}

router.patch('/api/admin/users/:id', requireAdmin, (req, res) => {
  const u = repo.getUser(req.params.id!);
  if (!u) return res.status(404).json(err('not_found', 'Пользователь не найден.'));
  const r = patchUser(u, req.body ?? {});
  if (!r.ok) return res.status(400).json(err('validation', r.message));
  // Разрешили новый сервер — выдаём Xray сразу, не дожидаясь обновления подписки и в обход
  // 10-минутного антидребезга (25.12.2026). Только для карточки: «Применить ко всем» в группе
  // не запускает выдачу пачкой (каждая выдача перезапускает Xray на сервере).
  const before = new Set(u.allowedServers);
  if (r.user && r.user.allowedServers.some((id) => !before.has(id))) void ensureXrayOnAllowedServers(r.user, { force: true }).catch(() => {});
  res.json(r.user);
});

// ── admin: группы людей (1.7.0) ──
// Группа = категория людей + правила. «Применить ко всем» прогоняет каждого участника через
// ту же правку, что и карточка человека (patchUser), — со снятием лишних конфигов.

/** Тело правки человека по правилам группы: только то, что группа задаёт. */
function bodyFromRules(rules: GroupRules): Record<string, unknown> {
  const r = effectiveGroupRules(rules);
  const b: Record<string, unknown> = {};
  for (const k of GROUP_RULE_KEYS) if (r[k] !== undefined) b[k] = r[k];
  return b;
}

/** Что изменится у человека от правил группы — для предпросмотра. */
function previewFor(u: NonNullable<ReturnType<typeof repo.getUser>>, rules: GroupRules): GroupApplyPreview['people'][number] {
  const r = effectiveGroupRules(rules);
  const diff = groupDiff(u, rules);
  const changes = diff.map((k) => {
    const v = r[k];
    if (typeof v === 'boolean') return `${GROUP_RULE_LABELS[k]}: ${v ? 'вкл' : 'выкл'}`;
    if (k === 'deviceLimit' || k === 'trafficLimitGb') return `${GROUP_RULE_LABELS[k]}: ${v == null ? '∞' : `${v}${k === 'trafficLimitGb' ? ' ГБ' : ''}`}`;
    if (k === 'resetPolicy') return `${GROUP_RULE_LABELS[k]}: ${v === 'monthly' ? 'в месяц' : 'за всё время'}`;
    return GROUP_RULE_LABELS[k];
  });
  const after = { id: u.id, allowedServers: r.allowedServers ?? u.allowedServers, allowedProtocols: r.allowedProtocols ?? u.allowedProtocols };
  return { userId: u.id, name: u.name, changes, revokeConfigs: diff.length ? outOfScopeDevices(after).length : 0 };
}

router.get('/api/admin/groups', requireAdmin, (_req, res) => {
  res.json({ groups: repo.listGroups() });
});

router.post('/api/admin/groups', requireAdmin, (req, res) => {
  const name = repo.normGroupName(req.body?.name);
  if (!name) return res.status(400).json(err('validation', 'Название группы — от 1 до 40 символов.'));
  if (repo.getGroup(name)) return res.status(409).json(err('validation', 'Такая группа уже есть.'));
  repo.saveGroupRules(name, repo.normGroupRules(req.body?.rules));
  repo.addLog(`Создана группа «${name}»`);
  res.json(repo.getGroup(name));
});

// Сохранить правила (и, если пришло newName, переименовать вместе с людьми).
router.put('/api/admin/groups/:name', requireAdmin, (req, res) => {
  const name = String(req.params.name ?? '');
  if (!repo.getGroup(name)) return res.status(404).json(err('not_found', 'Группа не найдена.'));
  let target = name;
  if (req.body?.newName !== undefined) {
    const nn = repo.normGroupName(req.body.newName);
    if (!nn) return res.status(400).json(err('validation', 'Название группы — от 1 до 40 символов.'));
    if (nn !== name) {
      if (repo.getGroup(nn)) return res.status(409).json(err('validation', 'Группа с таким названием уже есть.'));
      const moved = repo.renameGroup(name, nn);
      repo.addLog(`Группа «${name}» переименована в «${nn}» (людей: ${moved})`);
      target = nn;
    }
  }
  if (req.body?.rules !== undefined) {
    repo.saveGroupRules(target, repo.normGroupRules(req.body.rules));
    repo.addLog(`Группа «${target}»: правила сохранены`);
  }
  res.json(repo.getGroup(target));
});

router.delete('/api/admin/groups/:name', requireAdmin, (req, res) => {
  const g = repo.getGroup(String(req.params.name ?? ''));
  if (!g) return res.status(404).json(err('not_found', 'Группа не найдена.'));
  if (g.members > 0) return res.status(409).json(err('validation', 'В группе есть люди — сначала переведите их в другую группу.'));
  repo.deleteGroup(g.name);
  repo.addLog(`Удалена группа «${g.name}»`);
  res.json({ ok: true });
});

// Предпросмотр: что изменится у каждого участника (rules из тела — несохранённые правки формы).
router.post('/api/admin/groups/:name/preview', requireAdmin, (req, res) => {
  const g = repo.getGroup(String(req.params.name ?? ''));
  if (!g) return res.status(404).json(err('not_found', 'Группа не найдена.'));
  const all = req.body?.rules !== undefined ? repo.normGroupRules(req.body.rules) : g.rules;
  // only — «только изменённое»: применяются лишь выбранные правила, остальные у людей не трогаем.
  const rules = pickGroupRules(all, parseGroupRuleKeys(req.body?.only));
  const preview: GroupApplyPreview = { people: repo.listGroupMembers(g.name).map((u) => previewFor(u, rules)) };
  res.json(preview);
});

// Применить правила группы ко всем участникам (rules из тела сначала сохраняются).
router.post('/api/admin/groups/:name/apply', requireAdmin, (req, res) => {
  const g = repo.getGroup(String(req.params.name ?? ''));
  if (!g) return res.status(404).json(err('not_found', 'Группа не найдена.'));
  let rules = g.rules;
  if (req.body?.rules !== undefined) {
    rules = repo.normGroupRules(req.body.rules);
    repo.saveGroupRules(g.name, rules);
  }
  if (!hasGroupRules(rules)) return res.status(400).json(err('validation', 'У группы не задано ни одного правила.'));
  const only = parseGroupRuleKeys(req.body?.only);
  rules = pickGroupRules(rules, only);
  if (!hasGroupRules(rules)) return res.status(400).json(err('validation', 'Не выбрано ни одного правила для применения.'));
  const what = only ? `: ${only.filter((k) => rules[k] !== undefined).map((k) => GROUP_RULE_LABELS[k]).join(', ')}` : '';
  const body = bodyFromRules(rules);
  let changed = 0;
  let revoked = 0;
  const failed: string[] = [];
  for (const u of repo.listGroupMembers(g.name)) {
    if (!groupDiff(u, rules).length) continue;
    const r = patchUser(u, body);
    if (!r.ok) {
      failed.push(`${u.name}: ${r.message}`);
      continue;
    }
    changed += 1;
    revoked += r.revoked;
    repo.addHistory(u.id, `Применены правила группы «${g.name}»${what}`);
  }
  repo.addLog(`Группа «${g.name}»: правила применены${what} — изменено у ${changed}, снято конфигов ${revoked}${failed.length ? `; не применилось: ${failed.join('; ')}` : ''}`);
  res.json({ ok: true, changed, revoked, failed, group: repo.getGroup(g.name) });
});

// Перевыпуск личной ссылки: старая сразу перестаёт работать.
// Нужен, если ссылка утекла или человек просит новую.
router.post('/api/admin/users/:id/reissue-link', requireAdmin, (req, res) => {
  const u = repo.getUser(req.params.id!);
  if (!u) return res.status(404).json(err('not_found', 'Пользователь не найден.'));
  repo.resetAccessToken(u.id);
  repo.addLog(`Перевыпущена личная ссылка «${u.name}»`);
  repo.addHistory(u.id, 'Перевыпущена личная ссылка');
  res.json(repo.getUser(u.id));
});

// Перевыпуск подписки целиком (адрес, личная ссылка, ключи Xray, прокси, входы в
// кабинет). Админу — без ограничения частоты и без проверки статуса пользователя.
router.post('/api/admin/users/:id/rotate-subscription', requireAdmin, async (req, res) => {
  const u = repo.getUser(req.params.id!);
  if (!u) return res.status(404).json(err('not_found', 'Пользователь не найден.'));
  try {
    const result = await rotateSubscription(u.id, { origin: reqOrigin(req), by: 'admin' });
    res.json({ user: repo.getUser(u.id), result });
  } catch (e) {
    res.status(400).json(err('server', e instanceof Error ? e.message : 'Не удалось перевыпустить подписку.'));
  }
});

router.post('/api/admin/users/:id/extend', requireAdmin, (req, res) => {
  const u = repo.getUser(req.params.id!);
  if (!u) return res.status(404).json(err('not_found', 'Пользователь не найден.'));
  // Ограничиваем days разумным диапазоном: без этого огромное/NaN значение давало
  // RangeError (Invalid time value) → 500. ±100 лет более чем достаточно.
  const raw = Number(req.body?.days ?? 0);
  const days = Number.isFinite(raw) ? Math.max(-36500, Math.min(36500, Math.trunc(raw))) : 0;
  const base = u.expiresAt && new Date(u.expiresAt) > new Date() ? new Date(u.expiresAt) : new Date();
  const expiresAt = new Date(base.getTime() + days * 86400000).toISOString();
  const updated = repo.updateUserFields(u.id, { expires_at: expiresAt });
  repo.addLog(`Продлён доступ «${u.name}» на ${days} дн`);
  res.json(updated);
});

router.post('/api/admin/users/:id/active', requireAdmin, async (req, res) => {
  const u = repo.getUser(req.params.id!);
  if (!u) return res.status(404).json(err('not_found', 'Пользователь не найден.'));
  const active = !!req.body?.active;
  repo.updateUserFields(u.id, { is_active: active ? 1 : 0 });
  if (!active) {
    // Сначала реально отзываем конфиги на VPN-серверах, затем помечаем в БД —
    // иначе отключённый пользователь продолжал бы пользоваться VPN.
    const { confirmed } = await revokeUserAccessOnServers(u.id);
    const ok = new Set(confirmed);
    // Приостановка — временная: revoked_at НЕ ставим (конфиги переживут паузу до
    // реактивации). Если серверный отзыв не подтвердился (сервер был недоступен) —
    // revoke_pending=2 (приостановка): sync повторит отзыв, но запись сохранит.
    for (const d of repo.listDevices().filter((x) => x.userId === u.id && x.isActive))
      repo.updateDeviceFields(d.id, { is_active: 0, revoke_pending: ok.has(d.id) ? 0 : 2 });
    repo.deactivateUserProxyAccounts(u.id);
  }
  res.json(repo.getUser(u.id));
});

router.post('/api/admin/users/:id/reissue-code', requireAdmin, (req, res) => {
  const u = repo.getUser(req.params.id!);
  if (!u) return res.status(404).json(err('not_found', 'Пользователь не найден.'));
  const code = repo.genUniqueCode();
  const updated = repo.updateUserFields(u.id, { code });
  repo.addLog(`Перевыпущен код для «${u.name}»`);
  res.json(updated);
});

router.post('/api/admin/users/:id/code', requireAdmin, (req, res) => {
  const u = repo.getUser(req.params.id!);
  if (!u) return res.status(404).json(err('not_found', 'Пользователь не найден.'));
  const code = String(req.body?.code ?? '').trim();
  if (!/^\d{6}$/.test(code)) return res.status(400).json(err('validation', 'Код — 6 цифр.'));
  if (repo.codeExists(code, u.id)) return res.status(400).json(err('validation', 'Такой код уже используется — выберите другой.'));
  res.json(repo.updateUserFields(u.id, { code })); // как reissue-code — возвращаем самого пользователя
});

router.delete('/api/admin/users/:id', requireAdmin, async (req, res) => {
  await deleteUserEverywhere(req.params.id!);
  res.json({ ok: true });
});

// ── admin: servers ──
function tcpReachable(host: string, port: number, timeoutMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    const sock = new net.Socket();
    const done = (v: boolean) => {
      sock.destroy();
      resolve(v);
    };
    sock.setTimeout(timeoutMs);
    sock.once('connect', () => done(true));
    sock.once('timeout', () => done(false));
    sock.once('error', () => done(false));
    sock.connect(port, host);
  });
}

router.post('/api/admin/servers/test-ssh', requireAdmin, async (req, res) => {
  const b = req.body ?? {};
  const host = String(b.host || b.vpnHost || '').trim();
  const port = Number(b.sshPort) || 22;
  if (!host) return res.json({ ok: false, audit: [{ name: 'Хост', ok: false, note: 'адрес не указан' }] });
  // Реальная проверка: доступен ли SSH-порт хоста.
  const reachable = await tcpReachable(host, port, 5000);
  const audit = [
    {
      name: `SSH-порт ${port} на ${host}`,
      ok: reachable,
      note: reachable ? 'порт открыт, хост доступен' : 'не удалось подключиться — проверьте адрес/порт/файрвол',
    },
  ];
  if (!reachable) return res.json({ ok: false, audit });

  const secret = String(b.secret ?? '');
  if (!secret) {
    audit.push({ name: 'Вход по SSH', ok: false, note: 'укажите пароль или приватный ключ — без них панель не сможет управлять сервером' });
    return res.json({ ok: false, audit });
  }
  // Реальный аудит: заходим по SSH и смотрим, что на сервере.
  try {
    const p = await sshProbe({ host, port, user: String(b.sshUser || 'root'), secret });
    audit.push({ name: 'Вход по SSH', ok: true, note: `${p.OS || 'ОС определена'}${p.RAM ? `, RAM ${p.RAM} МБ` : ''}` });
    audit.push({ name: 'Docker', ok: p.DOCKER === 'yes', note: p.DOCKER === 'yes' ? 'установлен' : 'нет — будет установлен при провижининге' });

    const found: string[] = [];
    if (p.XRAY === 'yes') found.push('Xray');
    if (p.AWG === 'yes') found.push('AmneziaWG (на хосте)');
    if (p.VPNC) found.push(`контейнеры: ${p.VPNC}`);
    if (found.length) {
      const free = p.P443 !== 'busy' && p.P51820 !== 'busy';
      audit.push({
        name: '⚠️ На сервере уже есть VPN',
        ok: false,
        note:
          `Обнаружено: ${found.join('; ')}. ` +
          (free
            ? 'Наши порты (443/tcp, 51820/udp) свободны — установим свой VPN РЯДОМ, ваш существующий продолжит работать, мы его не трогаем и не удаляем. '
            : 'ВНИМАНИЕ: наши порты заняты — установка их перехватит, и существующий VPN на них перестанет работать. ') +
          'Панель обслуживает только те конфиги, которые выдаёт сама: старые конфиги вашего VPN она не видит и не сможет ими управлять.',
      });
    } else {
      audit.push({ name: 'Существующий VPN', ok: true, note: 'не обнаружен — установка будет чистой' });
    }
    const portsOk = p.P443 !== 'busy' && p.P51820 !== 'busy';
    audit.push({
      name: 'Порты 443/tcp и 51820/udp',
      ok: portsOk,
      note: portsOk ? 'свободны' : `заняты: ${[p.P443 === 'busy' ? '443' : '', p.P51820 === 'busy' ? '51820' : ''].filter(Boolean).join(', ')} — установка их займёт под себя`,
    });
    return res.json({ ok: true, audit });
  } catch (e) {
    audit.push({ name: 'Вход по SSH', ok: false, note: `не удалось войти: ${e instanceof Error ? e.message : 'ошибка'} — проверьте логин/пароль (или ключ)` });
    return res.json({ ok: false, audit });
  }
});

router.post('/api/admin/servers', requireAdmin, (req, res) => {
  const b = req.body ?? {};
  const components: string[] = Array.isArray(b.components) ? b.components : [];
  const protocols = components.filter((p) => ['xray', 'amneziawg', 'http', 'https', 'socks5'].includes(p));
  const publicHost = String(b.vpnHost || b.host || '');
  // Reattach: если по этому домену уже есть ОТВЯЗАННЫЙ сервер — переиспользуем его
  // строку (endpoint/ключи/конфиги живы), а не плодим дубль. Возвращаем восстановленный.
  const detachedSame = repo.listServers().find((x) => x.detached && x.host === publicHost);
  if (detachedSame) {
    repo.reattachServer(detachedSame.id, {
      host: b.host, port: b.sshPort, user: b.sshUser,
      passEnc: b.secret ? encryptSecret(String(b.secret)) : undefined,
    });
    if (protocols.length) repo.updateServerFields(detachedSame.id, { protocols: JSON.stringify(protocols) });
    repo.addLog(`Переподключён сервер к сохранённому endpoint «${detachedSame.name}» (${publicHost}) — старые конфиги восстановлены`);
    return res.json(repo.getServer(detachedSame.id));
  }
  // Одноразовый enrollment-token (для будущего агент-режима).
  const enrollToken = randomToken();
  // Если переданы серверные ключи — сервер уже установлен, панель работает по SSH.
  const hasKeys = !!(b.serverKeys && (b.serverKeys.awgServerPubKey || b.serverKeys.xrayRealityPubKey));
  const s = repo.insertServer({
    name: String(b.name ?? 'Сервер'), country: b.country ?? null, host: String(b.vpnHost || b.host || ''),
    protocols, agent: hasKeys ? 'online' : 'never', endpointOk: hasKeys,
    sshHost: b.host, sshPort: b.sshPort, sshUser: b.sshUser,
    // Секрет (пароль ИЛИ приватный ключ) — тип определяется по содержимому при подключении.
    sshPassEnc: b.secret ? encryptSecret(String(b.secret)) : null,
    enrollSecretEnc: encryptSecret(enrollToken),
  });
  if (b.flagEmoji) repo.updateServerFields(s.id, { flag_emoji: [...String(b.flagEmoji).replace(/\?/g, '')].slice(0, 8).join('') });
  if (hasKeys) {
    // Принимаем и ПРИВАТНЫЕ ключи + параметры обфускации — это регистрация уже
    // установленного сервера (или восстановление панели): с ними ранее выданные
    // конфиги продолжают работать, а переустановка на том же домене их вернёт.
    saveServerKeys(s.host, {
      xrayRealityPubKey: b.serverKeys.xrayRealityPubKey,
      xrayRealityPrivKey: b.serverKeys.xrayRealityPrivKey,
      xrayShortId: b.serverKeys.xrayShortId,
      xraySni: b.serverKeys.xraySni,
      awgServerPubKey: b.serverKeys.awgServerPubKey,
      awgServerPrivKey: b.serverKeys.awgServerPrivKey,
      awgParams: b.serverKeys.awgParams ? JSON.stringify(b.serverKeys.awgParams) : undefined,
    });
  }
  repo.addLog(`Добавлен сервер «${s.name}»`);
  res.json({ ...s, enrollToken });
});

router.patch('/api/admin/servers/:id', requireAdmin, (req, res) => {
  const s = repo.getServer(req.params.id!);
  if (!s) return res.status(404).json(err('not_found', 'Сервер не найден.'));
  const b = req.body ?? {};
  const fields: Record<string, unknown> = {};
  if (b.name !== undefined) fields.name = String(b.name);
  if (b.country !== undefined) fields.country = b.country || null;
  if (b.flagEmoji !== undefined) fields.flag_emoji = b.flagEmoji ? [...String(b.flagEmoji).replace(/\?/g, '')].slice(0, 8).join('') : null;
  const vpnHost = b.vpnHost ?? b.host;
  if (vpnHost !== undefined && String(vpnHost).trim()) fields.host = String(vpnHost).trim();
  if (b.sshHost !== undefined) fields.ssh_host = b.sshHost;
  if (b.sshPort !== undefined) fields.ssh_port = Number(b.sshPort) || 22;
  if (b.sshUser !== undefined) fields.ssh_user = b.sshUser;
  // Новый секрет (пароль или ключ) — только если пришёл непустой (иначе не трогаем).
  // Сбрасываем и сохранённый SSH-ключ: creds() предпочитает ключ паролю, и при переносе
  // на НОВЫЙ бокс панель иначе ломилась бы туда старым ключом (auth fail), игнорируя
  // только что введённый пароль.
  if (b.secret) { fields.ssh_pass_enc = encryptSecret(String(b.secret)); fields.ssh_key_enc = null; }
  if (Array.isArray(b.components)) {
    const protocols = b.components.filter((p: string) => p === 'xray' || p === 'amneziawg' || p === 'http' || p === 'https' || p === 'socks5');
    fields.protocols = JSON.stringify(protocols);
  }
  const updated = repo.updateServerFields(s.id, fields) ?? s;
  // Адрес сменили — ключи, порты и настройки сервера (хранятся по домену) едут следом.
  if (updated.host !== s.host && repo.moveEndpointProfile(s.host, updated.host, s.id)) {
    repo.addLog(`Сервер «${updated.name}»: адрес изменён (${s.host} → ${updated.host}), ключи и порты перенесены`);
  }
  // Обновление серверных ключей (для выпуска конфигов) — по домену.
  if (b.serverKeys && (b.serverKeys.awgServerPubKey || b.serverKeys.xrayRealityPubKey)) {
    saveServerKeys(updated.host, {
      xrayRealityPubKey: b.serverKeys.xrayRealityPubKey,
      xrayShortId: b.serverKeys.xrayShortId,
      xraySni: b.serverKeys.xraySni,
      awgServerPubKey: b.serverKeys.awgServerPubKey,
    });
    repo.updateServerFields(s.id, { agent: 'online', endpoint_ok: 1 });
  }
  repo.addLog(`Изменён сервер «${updated.name}»`);
  // Входы шлют на адрес сервера — сменился адрес, обновляем их (фоном).
  if (updated.host !== s.host) void reapplyRelaysFor(updated).catch(() => {});
  res.json(repo.getServer(s.id));
});

// Полный автоматический провижининг сервера (xray + awg + прокси) с нуля по SSH.
// Статус установки в памяти (установка длится минуты — делаем асинхронно, edge рвёт долгие запросы).
const provisionStatus = new Map<string, { state: 'running' | 'done' | 'error'; message: string; restored?: boolean; at: number }>();

/** Вернуть на сервер прокси-логины людей. Установка прокси переписывает конфиг 3proxy, и
 *  личные логины пропадали (03.11.2026 — Финляндия и Франция после «Установить прокси»):
 *  запасной канал у людей молча переставал работать. */
async function resyncProxyLogins(s: NonNullable<ReturnType<typeof repo.getServer>>): Promise<{ ok: number; failed: number }> {
  let ok = 0;
  let failed = 0;
  for (const a of repo.listServerProxyAccounts(s.id)) {
    if ((a as { quota_blocked?: number | null }).quota_blocked) continue; // снят по квоте — не возвращаем
    try {
      await sshAddProxyUser(s, a.login, decryptSecret(a.pass_enc));
      ok++;
    } catch {
      failed++;
    }
  }
  return { ok, failed };
}

/** Что проверять у защиты SSH: включена в панели — должна стоять на сервере. */
function sshGuardWant(s: { id: string; sshGuard?: { bruteforce: boolean; allow: string[] } | null }) {
  const g = s.sshGuard;
  if (!g || (!g.bruteforce && !g.allow.length)) return null;
  return { bruteforce: g.bruteforce, allow: g.allow.length > 0, port: repo.getServerSsh(s.id)?.port ?? 22 };
}

/** Применить защиту SSH на сервере и запомнить в панели (выключено целиком — NULL). */
async function applySshGuard(s: NonNullable<ReturnType<typeof repo.getServer>>, spec: { bruteforce: boolean; allow: string[] }): Promise<string | null> {
  const r = await sshApplySshGuard(s, spec);
  const on = spec.bruteforce || spec.allow.length > 0;
  repo.updateServerFields(s.id, { ssh_guard: on ? JSON.stringify({ ...spec, panelIp: r.panelIp, appliedAt: repo.nowIso() }) : null });
  return r.panelIp;
}

/** Привести сервер к общему выключателю (AppSettings.ruGuard): включён и сервер
 *  зарубежный — включить, иначе убрать (домашний сервер не получает его никогда). */
async function applyRuGuard(s: NonNullable<ReturnType<typeof repo.getServer>>): Promise<RuGuardResult> {
  const on = repo.getSettings().ruGuard === true && ruGuardEligible(s);
  return sshApplyRuGuard(s, on, on ? repo.getRuGuardExempt(s.id) : undefined);
}

/** После смены выключателя — на всех серверах с SSH, параллельно (у каждого свой замок).
 *  Итог по каждому — в журнал, сбой — в ошибки фоновых задач (уйдёт и в Telegram). */
async function applyRuGuardAll(): Promise<void> {
  const list = repo.listServers().filter((s) => !s.detached);
  await Promise.allSettled(
    list.map(async (s) => {
      if (!(await sshHasSshAccess(s.id).catch(() => false))) return;
      try {
        const r = await applyRuGuard(s);
        repo.addLog(`Российские сервисы мимо сервера «${s.name}»: ${formatRuGuard(r)}`);
      } catch (e) {
        repo.addJobError(s.name, `Российские сервисы мимо сервера: ${e instanceof Error ? e.message : 'ошибка'}`);
      }
    }),
  );
}

/**
 * Перенаправления прежних портов («старый оставлен для совместимости» при смене порта)
 * живут в iptables самого сервера. Переустановка на новой машине их не переносила — маски
 * Xray возвращала, а порты нет: после переезда «Франции 1» (09.11.2026) конфиги AWG со
 * старым портом 51820 стучались в закрытый. Возвращаем при каждом восстановлении.
 */
async function reapplyLegacyPorts(s: Server, want: { xray?: boolean; awg?: boolean }): Promise<void> {
  for (const l of repo.getLegacyPorts(s.host)) {
    if ((l.proto === 'awg' && !want.awg) || (l.proto === 'xray' && !want.xray)) continue;
    try {
      await sshSetPortAlias(s, l.proto === 'awg' ? 'udp' : 'tcp', l.port, l.target, true);
    } catch (e) {
      repo.addJobError(s.name, `Прежний порт ${l.proto} ${l.port} → ${l.target} не перенаправлен: ${e instanceof Error ? e.message : 'ошибка'}`);
    }
  }
}

async function runProvision(
  serverId: string,
  comps: string[],
  ports: { xray?: number; awg?: number } = {},
  guard?: { bruteforce: boolean; allow: string[] } | null,
): Promise<void> {
  const req_portXray = ports.xray;
  const req_portAwg = ports.awg;
  const s = repo.getServer(serverId);
  if (!s) return;
  const want = {
    xray: comps.includes('xray'), awg: comps.includes('amneziawg'),
    http: comps.includes('http'), https: comps.includes('https'), socks: comps.includes('socks5'),
  };
  try {
    const prev = getServerKeys(s.host);
    const restoring = !!(prev?.xrayRealityPrivKey || prev?.awgServerPrivKey);
    provisionStatus.set(serverId, { state: 'running', message: `Шаг 1 из 4: подготовка${restoring ? ' (ключи сервера восстанавливаются)' : ''}…`, at: Date.now() });

    // Параметры обфускации AmneziaWG — уникальны для сервера, и их НЕЛЬЗЯ менять, иначе
    // выданные конфиги отвалятся. Раньше копия в панели (keyvault) шла первой и молча
    // перезаписывала сервер — 30.08.2026 так умерли все AWG-конфиги «Франции 1». Теперь
    // решает то, что на руках у людей (см. pickAwgParams).
    let stored: AwgParams | null = null;
    if (prev?.awgParams) {
      try {
        stored = JSON.parse(prev.awgParams) as AwgParams;
      } catch {
        stored = null;
      }
    }
    const picked = pickAwgParams({
      onServer: await sshReadAwgParams(s),
      stored,
      issued: repo.awgParamsIssued(s.id) as AwgParams | null,
      fresh: genAwgParams,
    });
    const awgParams: AwgParams = picked.params;
    if (picked.storedDiffers) {
      repo.addJobError(
        s.name,
        `Параметры маскировки AmneziaWG в панели расходились с ${picked.source === 'server' ? 'сервером' : 'выданными конфигами'} — оставлены те, что у людей на руках`,
        'warn',
      );
    }

    // Публичные порты endpoint'а. Восстановление по домену → берём сохранённые (старые
    // конфиги живут). Новый endpoint → auto-pick: Xray предпочитает 443 (если свободен),
    // AmneziaWG — случайный НЕ-дефолтный UDP (Amnezia рекомендует нестандартный).
    // Явные значения из формы (portXray/portAwg) имеют приоритет.
    // Восстановление (реальные ключи по домену) → сохранённые порты (старые конфиги
    // живут). Свежий endpoint → auto-pick. Гейт по `restoring` (реальные ключи), а НЕ
    // по факту строки server_keys — она могла появиться от upsert настроек без ключей. #7.
    const savedPorts = repo.getEndpointPorts(s.host);
    // Восстановление, но порты в server_keys НЕ персистились (старая установка): не брать
    // молча DEFAULT — вытащить порт из уже выданных конфигов, иначе клиенты целятся в
    // старый порт, а сервер поднимется на дефолтном → AWG/Xray отвалятся. Аналог #1.
    const explicit = repo.getSavedEndpointPorts(s.host);
    if (restoring && explicit.awg == null) { const p = repo.awgPortFromDevice(s.id); if (p) savedPorts.awg = p; }
    if (restoring && explicit.xray == null) { const p = repo.xrayPortFromDevice(s.id); if (p) savedPorts.xray = p; }
    const reqPortXray = Number(req_portXray);
    const reqPortAwg = Number(req_portAwg);
    // Свежая установка (ключей в панели нет): контейнер amnezia-xray от прошлой оборванной
    // попытки держит 443, и Xray уходил на случайный порт (02.11.2026 Франция — 47265).
    // Установщик всё равно пересоздаёт контейнер — убираем его до выбора порта.
    if (!restoring && want.xray) await sshRemoveOwnXray(s).catch(() => {});
    let portXray = restoring ? savedPorts.xray : 443;
    let portAwg = restoring ? savedPorts.awg : 51820;
    if (Number.isInteger(reqPortXray) && reqPortXray >= 1 && reqPortXray <= 65535) portXray = reqPortXray;
    else if (!restoring && want.xray) portXray = await sshPickPort(s, 'tcp', 443).catch(() => 443);
    if (Number.isInteger(reqPortAwg) && reqPortAwg >= 1 && reqPortAwg <= 65535) portAwg = reqPortAwg;
    else if (!restoring && want.awg) portAwg = await sshPickPort(s, 'udp', undefined, [portXray]).catch(() => 51820);
    // Прокси-порты тоже авто-подбираем: раньше были жёстко 8080/1080/8443 без проверки
    // занятости → «наслаивались» на уже занятые на сервере порты. Теперь берём свободные,
    // исключая xray и друг друга (все TCP). При восстановлении — сохранённые.
    let portHttp = restoring ? savedPorts.http : 8080;
    let portSocks = restoring ? savedPorts.socks : 1080;
    let portHttps = restoring ? savedPorts.https : 8443;
    if (!restoring) {
      const usedTcp = [portXray];
      if (want.http || want.https) { portHttp = await sshPickPort(s, 'tcp', 8080, usedTcp).catch(() => 8080); usedTcp.push(portHttp); }
      if (want.socks) { portSocks = await sshPickPort(s, 'tcp', 1080, usedTcp).catch(() => 1080); usedTcp.push(portSocks); }
      if (want.https) { portHttps = await sshPickPort(s, 'tcp', 8443, usedTcp).catch(() => 8443); usedTcp.push(portHttps); }
    }
    // Подсказка «порт занят»: если админ задал порт ВРУЧНУЮ и он отличается от нашего
    // текущего — проверяем, что он свободен на сервере, иначе понятная ошибка (не молча
    // валимся при install). Свой текущий порт при переустановке «занят» нами — не проверяем.
    if (Number.isInteger(reqPortXray) && want.xray && !(restoring && portXray === savedPorts.xray) && !(await sshIsPortFree(s, 'tcp', portXray))) {
      throw new Error(`Порт Xray ${portXray} уже занят на сервере — выберите другой.`);
    }
    if (Number.isInteger(reqPortAwg) && want.awg && !(restoring && portAwg === savedPorts.awg) && !(await sshIsPortFree(s, 'udp', portAwg))) {
      throw new Error(`Порт AmneziaWG ${portAwg} уже занят на сервере — выберите другой.`);
    }

    provisionStatus.set(serverId, { state: 'running', message: 'Шаг 2 из 4: ставим Xray и AmneziaWG — до 3–5 минут, если AmneziaWG собирается из исходников…', at: Date.now() });
    const installed = want.xray || want.awg
      ? await sshInstallServer(s, {
          xray: want.xray, awg: want.awg,
          sni: restoring ? prev?.xraySni : undefined,
          realityPriv: restoring ? prev?.xrayRealityPrivKey : undefined,
          shortId: restoring ? prev?.xrayShortId : undefined,
          awgPriv: restoring ? prev?.awgServerPrivKey : undefined,
          awgParams,
          xrayPort: portXray, awgPort: portAwg,
        })
      : {};
    repo.saveEndpointPorts(s.host, { xray: portXray, awg: portAwg, http: portHttp, socks: portSocks, https: portHttps });
    provisionStatus.set(serverId, { state: 'running', message: 'Шаг 3 из 4: конфиги людей, прокси, тест скорости, защита SSH…', at: Date.now() });
    saveServerKeys(s.host, {
      xrayRealityPrivKey: installed.realityPriv, xrayRealityPubKey: installed.realityPub,
      xrayShortId: installed.shortId, xraySni: installed.sni,
      awgServerPrivKey: installed.awgPriv, awgServerPubKey: installed.awgPub,
      awgParams: JSON.stringify(awgParams),
    });
    let httpsReason: string | null = null;
    if (want.http || want.https || want.socks) {
      provisionStatus.set(serverId, { state: 'running', message: 'Шаг 3 из 4: ставим прокси…', at: Date.now() });
      const proxy = await sshInstallProxies(s, { http: want.http, https: want.https, socks: want.socks, httpPort: portHttp, socksPort: portSocks, httpsPort: portHttps });
      saveServerProxy(s.host, proxy);
      if (proxy.httpsError) httpsReason = await httpsFailReason(s, proxy.httpsError);
      const back = await resyncProxyLogins(repo.getServer(s.id) ?? s);
      if (back.failed) repo.addJobError(s.name, `Прокси-логины людей: не вернулись ${back.failed} — нажмите «Установить прокси» ещё раз`);
    }
    if (restoring) {
      const devs = repo.getServerDevicesForResync(s.id).map((d) => ({
        name: d.name, protocol: d.protocol, uuid: d.uuid, awgPub: d.publicKey, clientIp: d.clientIp,
        psk: d.presharedKeyEnc ? decryptSecret(d.presharedKeyEnc) : null,
      }));
      if (devs.length) await sshResyncDevices(s, devs);
      await reapplyLegacyPorts(s, want);
    }
    // Переходный период маски: установка пишет server.json только с основной маской, а
    // приложения со старой подпиской ещё ходят с прежней — возвращаем её приём.
    const legacyMasks = repo.getLegacyMasks(s.host).map((m) => m.sni);
    const curMask = getServerKeys(s.host)?.xraySni;
    if (want.xray && restoring && legacyMasks.length && curMask) {
      try {
        await sshApplyXrayMask(s, curMask, legacyMasks);
      } catch (e) {
        repo.addJobError(s.name, `Прежняя маска не восстановлена: ${e instanceof Error ? e.message : 'ошибка'}`);
      }
    }
    // Российские сервисы мимо сервера: установка пишет server.json заново, без правила, —
    // возвращаем его (и на новом боксе после переноса).
    if ((want.xray || want.awg) && repo.getSettings().ruGuard === true) {
      try {
        await applyRuGuard(s);
      } catch (e) {
        repo.addJobError(s.name, `Российские сервисы мимо сервера: ${e instanceof Error ? e.message : 'ошибка'} — нажмите «Синхронизировать»`);
      }
    }
    // Тест скорости: на новом боксе его нет, а в панели он числится установленным — ссылка
    // вела в пустоту (03.11.2026, Финляндия после переноса). Ставим заново с теми же настройками.
    if (restoring && s.speedtest?.port) {
      try {
        await sshInstallSpeedtest(s, s.speedtest.port, s.speedtest.allow ?? []);
      } catch (e) {
        repo.addJobError(s.name, `Тест скорости после переноса: ${e instanceof Error ? e.message : 'ошибка'}`);
      }
    }
    // Этот сервер принимает входы для других или сам доступен через них — возвращаем пробросы
    // (после переустановки контейнера нет, порт мог смениться).
    await reapplyRelaysFor(repo.getServer(s.id) ?? s);
    const guardWarnings: string[] = [];
    const g = guard ?? (restoring ? s.sshGuard : null);
    if (g && (g.bruteforce || g.allow.length)) {
      provisionStatus.set(serverId, { state: 'running', message: 'Шаг 3 из 4: защита SSH…', at: Date.now() });
      try {
        await applySshGuard(s, { bruteforce: g.bruteforce, allow: g.allow });
      } catch (e) {
        guardWarnings.push(`защита SSH не включена (${e instanceof Error ? e.message : 'ошибка'})`);
      }
    }
    const proto = new Set(comps.filter((p) => ['xray', 'amneziawg', 'http', 'https', 'socks5'].includes(p)));
    // Не сбрасываем уже установленные прокси, если их не трогали в этой установке.
    // ИСКЛЮЧЕНИЕ — перенос на новый бокс (restoring): на нём стоит ровно то, что
    // поставили сейчас; «наследовать» прокси со старого бокса = обещать пользователям
    // мёртвый прокси (креды есть, 3proxy на новом боксе нет).
    if (!restoring) for (const p of ['http', 'https', 'socks5']) if ((s.protocols as string[]).includes(p)) proto.add(p);
    const protocols = [...proto];
    // detached: 0 — перенос/переустановка отвязанного сервера снова делает его живым.
    // Иначе после «успешного» переноса sync его пропускал, подписки исключали (404),
    // а бот считал нерабочим — при зелёном статусе в UI.
    repo.updateServerFields(s.id, { protocols: JSON.stringify(protocols), agent: 'online', endpoint_ok: 1, detached: 0, last_sync_at: repo.nowIso() });
    // Самопроверка: что РЕАЛЬНО работает (02.11.2026 Франция встала наполовину, а сервер
    // выглядел в админке исправным). Итог хранится у сервера и виден в списке.
    provisionStatus.set(serverId, { state: 'running', message: 'Шаг 4 из 4: проверяем, что всё работает…', at: Date.now() });
    const warnings: string[] = [...guardWarnings];
    const checks = await sshVerifyInstall(
      s,
      { xray: want.xray, awg: want.awg, http: want.http, socks: want.socks, https: want.https, sshGuard: sshGuardWant(repo.getServer(s.id) ?? s) },
      { xray: portXray, awg: portAwg, http: portHttp, socks: portSocks, https: portHttps },
    ).catch((e): InstallCheck[] => {
      warnings.push(`самопроверка не выполнилась (${e instanceof Error ? e.message : 'ошибка'})`);
      return [];
    }).then((c) => withHttpsReason(c, httpsReason));
    const summary = formatInstallCheck(checks);
    const vpnBad = checks.filter((c) => !c.ok && (c.key === 'xray' || c.key === 'awg'));
    for (const c of checks) if (!c.ok && c.key !== 'xray' && c.key !== 'awg') warnings.push(`${c.name} не работает (${c.detail})`);
    repo.setInstallCheck(s.id, { at: repo.nowIso(), ok: checks.every((c) => c.ok), summary, error: null, checks });
    repo.addLog(`${restoring ? 'Переустановлен' : 'Установлен'} сервер «${s.name}» (${protocols.join(', ')})${summary ? `; проверка: ${summary}` : ''}${warnings.length ? `; внимание: ${warnings.join('; ')}` : ''}`);
    if (vpnBad.length) {
      const message = `Установлено не всё: ${summary}.`;
      repo.addJobError(s.name, message);
      provisionStatus.set(serverId, { state: 'error', message, at: Date.now() });
      return;
    }
    const message = `Установка завершена${summary ? `. Проверка: ${summary}` : ''}${warnings.length ? `. Внимание: ${warnings.join('; ')}` : ''}.`;
    provisionStatus.set(serverId, { state: 'done', message, restored: restoring, at: Date.now() });
  } catch (e) {
    const msg = e instanceof Error ? e.message : 'Ошибка установки.';
    repo.addJobError(s.name, `Установка: ${msg}`); // видно на «Обзоре»
    repo.setInstallCheck(s.id, { at: repo.nowIso(), ok: false, summary: '', error: msg, checks: [] });
    provisionStatus.set(serverId, { state: 'error', message: msg, at: Date.now() });
  }
}

// Если для домена уже есть ключи — восстановление (старые конфиги живут). Асинхронно.
router.post('/api/admin/servers/:id/provision', requireAdmin, async (req, res) => {
  const s = repo.getServer(req.params.id!);
  if (!s) return res.status(404).json(err('not_found', 'Сервер не найден.'));
  const newSsh = req.body?.migrate === true && !!req.body?.ssh?.host && !!req.body?.ssh?.secret;
  if (!newSsh && !(await sshHasSshAccess(s.id))) return res.status(400).json(err('ssh', 'Для сервера не задан SSH-доступ.'));
  if (provisionStatus.get(s.id)?.state === 'running') return res.json({ ok: true, running: true });
  // Перенос на новый бокс (мастер «Перенести»): обещание — «те же ключи, все конфиги
  // живут». Без ПРИВАТНЫХ ключей в keyvault это была бы чистая установка с новыми
  // ключами (все выданные конфиги умерли бы) при зелёном «успех» — отказываем заранее.
  if (req.body?.migrate === true) {
    const k = getServerKeys(s.host);
    if (!k?.xrayRealityPrivKey && !k?.awgServerPrivKey) {
      return res.status(400).json(err('no_keys', 'В панели нет приватных ключей этого сервера — перенос с сохранением конфигов невозможен. Используйте обычную переустановку (конфиги придётся перевыпустить).'));
    }
    // Доступ к новому серверу записываем ТОЛЬКО после этой проверки: раньше мастер менял его
    // заранее, и при отказе панель теряла доступ к старому, ещё рабочему серверу.
    const to = req.body?.ssh;
    if (to?.host && to?.secret) {
      repo.updateServerFields(s.id, {
        ssh_host: String(to.host).trim(),
        ssh_port: Number(to.port) || 22,
        ssh_user: String(to.user ?? '').trim() || 'root',
        ssh_pass_enc: encryptSecret(String(to.secret)),
        ssh_key_enc: null,
      });
    }
  }
  const comps: string[] = Array.isArray(req.body?.components) ? req.body.components : ['xray', 'amneziawg'];
  // Явные порты из формы (режим «Вручную»). Пусто → auto/сохранённые в runProvision.
  const ports = { xray: Number(req.body?.portXray) || undefined, awg: Number(req.body?.portAwg) || undefined };
  // Защита SSH из мастера — только если её отметили. Без неё установка защиту не трогает.
  let guard: { bruteforce: boolean; allow: string[] } | null = null;
  if (req.body?.sshGuard) {
    const allow = normalizeAllow(req.body.sshGuard.allow ?? []);
    if (!allow) return res.status(400).json(err('validation', 'Адреса для входа по SSH — только IPv4 (1.2.3.4) или подсети (1.2.3.0/24).'));
    guard = { bruteforce: req.body.sshGuard.bruteforce === true, allow };
  }
  provisionStatus.set(s.id, { state: 'running', message: 'Запуск установки…', at: Date.now() });
  void runProvision(s.id, comps, ports, guard); // не ждём — статус опрашивается отдельно
  res.json({ ok: true, running: true });
});

router.get('/api/admin/servers/:id/provision-status', requireAdmin, (req, res) => {
  res.json(provisionStatus.get(req.params.id!) ?? { state: 'idle', message: '' });
});

// Пересинхронизация выданных конфигов с сервером: заливает на сервер ВСЕ активные
// устройства из базы (ключи/PSK/IP). Лечит «дрейф» — когда конфиг в панели есть, а пира
// на сервере нет (после ручного восстановления awg0.conf из бэкапа, замены бокса,
// потери пиров при перезапуске интерфейса). Пользователь у такого конфига не может
// подключиться, хотя в панели всё выглядит нормально.
router.post('/api/admin/servers/:id/resync-devices', requireAdmin, async (req, res) => {
  const s = repo.getServer(req.params.id!);
  if (!s) return res.status(404).json(err('not_found', 'Сервер не найден.'));
  if (!(await sshHasSshAccess(s.id))) return res.status(400).json(err('ssh', 'Для сервера не задан SSH-доступ.'));
  try {
    const devs = repo.getServerDevicesForResync(s.id).map((d) => ({
      name: d.name, protocol: d.protocol, uuid: d.uuid, awgPub: d.publicKey, clientIp: d.clientIp,
      psk: d.presharedKeyEnc ? decryptSecret(d.presharedKeyEnc) : null,
    }));
    if (!devs.length) return res.json({ ok: true, xray: 0, awg: 0, message: 'Активных конфигов нет.' });
    const r = await sshResyncDevices(s, devs);
    // Российские сервисы мимо сервера — та же кнопка доводит сервер до общего выключателя
    // (на случай, если при включении сервер был недоступен).
    let ruGuard = '';
    try {
      const g = await applyRuGuard(s);
      if (g.xray === 'on' || g.xray === 'off' || g.awg === 'on') ruGuard = `, российские сервисы: ${formatRuGuard(g)}`;
    } catch (e) {
      ruGuard = `, российские сервисы: ${e instanceof Error ? e.message : 'ошибка'}`;
    }
    const summary = `Xray: ${r.xray.length}, AmneziaWG: ${r.awg.length}${ruGuard}`;
    repo.addLog(`Синхронизированы конфиги с «${s.name}» (${summary})`);
    res.json({ ok: true, xray: r.xray.length, awg: r.awg.length, ...(ruGuard ? { message: `Синхронизировано (${summary})` } : {}) });
  } catch (e) {
    res.status(500).json(err('server', e instanceof Error ? e.message : 'Не удалось синхронизировать.'));
  }
});

// DNS-сверка для мастера «Перенести сервер»: резолвим клиентский домен сервера и
// сравниваем с IP нового бокса (ssh_host). match=true → домен уже указывает на новый
// бокс, конфиги пользователей поедут туда. Пока false — админ ждёт пропагацию.
router.get('/api/admin/servers/:id/dns-check', requireAdmin, async (req, res) => {
  const s = repo.getServer(req.params.id!);
  if (!s) return res.status(404).json(err('not_found', 'Сервер не найден.'));
  res.json(await domainVsBox(s));
});

/** Куда сейчас указывает домен сервера и совпадает ли это с адресом самого бокса. */
async function domainVsBox(s: { id: string; host: string }): Promise<{ domain: string; resolved: string[]; boxIp: string | null; match: boolean; domainIsIp: boolean }> {
  const sshHost = repo.getServerSsh(s.id)?.host ?? null; // новый бокс: IP или hostname (ssh_host)
  const safeResolve = async (h: string): Promise<string[]> => {
    if (net.isIP(h) > 0) return [h];
    try { return await resolve4(h); } catch { return []; }
  };
  const resolved = await safeResolve(s.host);
  // ssh_host может быть hostname (админ ввёл имя, а не IP) — сравниваем по резолву,
  // иначе вечный ложный «DNS не догнал».
  const boxIps = sshHost ? await safeResolve(sshHost) : [];
  const boxIp = boxIps[0] ?? sshHost;
  const domainIsIp = net.isIP(s.host) > 0; // домен = сам IP → сверка не нужна
  const match = domainIsIp || resolved.some((ip) => boxIps.includes(ip));
  return { domain: s.host, resolved, boxIp, match, domainIsIp };
}

/** Почему не встал HTTPS-прокси: ответ Let's Encrypt и, если домен ещё указывает не на этот
 *  сервер (09.11.2026: перенос «Франции 1» — сертификат просили до смены DNS), подсказка. */
async function httpsFailReason(s: { id: string; host: string }, certbot: string): Promise<string> {
  const dns = await domainVsBox(s).catch(() => null);
  const hint =
    dns && !dns.match && !dns.domainIsIp
      ? `домен ${s.host} указывает на ${dns.resolved.join(', ') || 'неизвестный адрес'}, а сервер — ${dns.boxIp ?? '?'}: дождитесь обновления DNS и нажмите «Доустановить»`
      : 'порт 80 должен быть открыт снаружи (файрвол хостера), домен — указывать на этот сервер';
  return `сертификат не выпущен: ${certbot}; ${hint}`;
}

/** Подставить причину отказа HTTPS в самопроверку — вместо общего «не слушает 8443». */
function withHttpsReason(checks: InstallCheck[], reason: string | null): InstallCheck[] {
  if (!reason) return checks;
  return checks.map((c) => (c.key === 'https' && !c.ok ? { ...c, detail: reason } : c));
}

// Сменить reality-SNI на сервере (без переустановки). vk.com режется DPI —
// переводим на cdn.dodostatic.net. Ключи не трогаются, UUID остаются валидными;
// клиентские ссылки обновляет миграция БД.
router.post('/api/admin/servers/:id/reality-sni', requireAdmin, async (req, res) => {
  const s = repo.getServer(req.params.id!);
  if (!s) return res.status(404).json(err('not_found', 'Сервер не найден.'));
  if (!(await sshHasSshAccess(s.id))) return res.status(400).json(err('ssh', 'Для сервера не задан SSH-доступ.'));
  try {
    await sshSetXraySni(s);
    saveServerKeys(s.host, { xraySni: REALITY_SNI });
    repo.addLog(`reality-SNI на «${s.name}» → ${REALITY_SNI}`);
    res.json({ ok: true, sni: REALITY_SNI });
  } catch (e) {
    res.status(400).json(err('server', e instanceof Error ? e.message : 'Не удалось сменить SNI.'));
  }
});

// Самопроверка установки по кнопке: что реально работает на сервере сейчас.
router.post('/api/admin/servers/:id/verify-install', requireAdmin, async (req, res) => {
  const s = repo.getServer(req.params.id!);
  if (!s) return res.status(404).json(err('not_found', 'Сервер не найден.'));
  if (!(await sshHasSshAccess(s.id))) return res.status(400).json(err('ssh', 'Для сервера не задан SSH-доступ.'));
  const p = s.protocols as string[];
  try {
    const checks = await sshVerifyInstall(
      s,
      { xray: p.includes('xray'), awg: p.includes('amneziawg'), http: p.includes('http'), socks: p.includes('socks5'), https: p.includes('https'), sshGuard: sshGuardWant(s) },
      repo.getEndpointPorts(s.host),
    );
    const result = { at: repo.nowIso(), ok: checks.every((c) => c.ok), summary: formatInstallCheck(checks) || 'проверять нечего', error: null, checks };
    repo.setInstallCheck(s.id, result);
    res.json(result);
  } catch (e) {
    res.status(400).json(err('server', e instanceof Error ? e.message : 'Не удалось проверить сервер.'));
  }
});

// Смена маски Reality (сайта, под который маскируется сервер) без переустановки.
// keepLegacy (по умолчанию) — прежняя маска ещё принимается, пока приложения не обновят
// подписку; её отключают вручную, как старый порт. Ключи и UUID не меняются.
router.post('/api/admin/servers/:id/mask', requireAdmin, async (req, res) => {
  const s = repo.getServer(req.params.id!);
  if (!s) return res.status(404).json(err('not_found', 'Сервер не найден.'));
  const sni = String(req.body?.sni ?? '').trim().toLowerCase();
  // Без выданных Xray-устройств (новый сервер) держать прежнюю маску незачем.
  const keepLegacy = req.body?.keepLegacy !== false && repo.hasActiveXrayDevices(s.id);
  if (!isValidMask(sni)) return res.status(400).json(err('validation', 'Укажите домен сайта, например www.asus.com.'));
  if (!(await sshHasSshAccess(s.id))) return res.status(400).json(err('ssh', 'Для сервера не задан SSH-доступ.'));
  const old = getServerKeys(s.host)?.xraySni ?? null;
  if (!old) return res.status(400).json(err('state', 'На сервере не установлен Xray.'));
  if (old === sni) return res.json({ ok: true, unchanged: true, sni });
  const prevLegacy = repo.getLegacyMasks(s.host).filter((m) => m.sni !== sni);
  const legacy = keepLegacy && !prevLegacy.some((m) => m.sni === old) ? [...prevLegacy, { sni: old, since: repo.nowIso() }] : prevLegacy;
  try {
    await sshApplyXrayMask(s, sni, legacy.map((m) => m.sni));
    saveServerKeys(s.host, { xraySni: sni });
    repo.setLegacyMasks(s.host, legacy);
    const links = repo.retargetXrayLinksSni(s.id, sni);
    repo.addLog(`Сервер «${s.name}»: маска ${old} → ${sni}${legacy.length ? ` (прежние ещё принимаются: ${legacy.map((m) => m.sni).join(', ')})` : ''}; ссылок обновлено ${links}`);
    res.json({ ok: true, sni, legacy, links });
  } catch (e) {
    res.status(400).json(err('server', e instanceof Error ? e.message : 'Не удалось сменить маску.'));
  }
});

// Перестать принимать прежнюю маску (когда приложения уже обновили подписку).
router.post('/api/admin/servers/:id/mask/disable-legacy', requireAdmin, async (req, res) => {
  const s = repo.getServer(req.params.id!);
  if (!s) return res.status(404).json(err('not_found', 'Сервер не найден.'));
  const drop = String(req.body?.sni ?? '').trim().toLowerCase();
  const cur = getServerKeys(s.host)?.xraySni;
  if (!cur) return res.status(400).json(err('state', 'На сервере не установлен Xray.'));
  const legacy = repo.getLegacyMasks(s.host).filter((m) => m.sni !== drop);
  try {
    await sshApplyXrayMask(s, cur, legacy.map((m) => m.sni));
    repo.setLegacyMasks(s.host, legacy);
    repo.addLog(`Сервер «${s.name}»: прежняя маска ${drop} больше не принимается`);
    res.json({ ok: true, legacy });
  } catch (e) {
    res.status(400).json(err('server', e instanceof Error ? e.message : 'Ошибка.'));
  }
});

// Полное удаление ПО с сервера (xray/awg/прокси). Пользователи и подписки в панели не трогаются.
router.post('/api/admin/servers/:id/uninstall', requireAdmin, async (req, res) => {
  const s = repo.getServer(req.params.id!);
  if (!s) return res.status(404).json(err('not_found', 'Сервер не найден.'));
  if (!(await sshHasSshAccess(s.id))) return res.status(400).json(err('ssh', 'Для сервера не задан SSH-доступ.'));
  try {
    await sshUninstallServer(s);
    // purgeKeys: полностью забыть ключи домена (иначе они хранятся для восстановления).
    if (req.body?.purgeKeys) deleteServerKeys(s.host);
    repo.updateServerFields(s.id, { agent: 'never', endpoint_ok: 0, protocols: '[]' });
    repo.addLog(`Удалено ПО с сервера «${s.name}»${req.body?.purgeKeys ? ' (с ключами)' : ''}`);
    res.json({ ok: true });
  } catch (e) {
    res.status(400).json(err('server', e instanceof Error ? e.message : 'Ошибка удаления.'));
  }
});

// Реальная установка прокси-комплекта (HTTP/HTTPS/SOCKS) на сервер по SSH.
router.post('/api/admin/servers/:id/install-proxies', requireAdmin, async (req, res) => {
  const s = repo.getServer(req.params.id!);
  if (!s) return res.status(404).json(err('not_found', 'Сервер не найден.'));
  if (!(await sshHasSshAccess(s.id))) return res.status(400).json(err('ssh', 'Для сервера не задан SSH-доступ.'));
  const b = req.body ?? {};
  const want = { http: !!b.http, https: !!b.https, socks: !!b.socks };
  if (!want.http && !want.https && !want.socks) return res.status(400).json(err('validation', 'Выберите хотя бы один тип прокси.'));
  try {
    const had = new Set(s.protocols as string[]);
    // Порты: у стоящих прокси — прежние (они в выданных ссылках), новым — свободные. Раньше
    // всегда ставились 8080/1080/8443: занятый порт ронял прокси, а ссылки вели на старый.
    const saved = repo.getEndpointPorts(s.host);
    const used = [saved.xray];
    const pick = async (was: boolean, savedPort: number, need: boolean): Promise<number> => {
      const port = was || !need ? savedPort : await sshPickPort(s, 'tcp', savedPort, used).catch(() => savedPort);
      used.push(port);
      return port;
    };
    const portHttp = await pick(had.has('http') || had.has('https'), saved.http, want.http || want.https);
    const portSocks = await pick(had.has('socks5'), saved.socks, want.socks);
    const portHttps = await pick(had.has('https'), saved.https, want.https);
    const p = await sshInstallProxies(s, { ...want, httpPort: portHttp, socksPort: portSocks, httpsPort: portHttps });
    saveServerProxy(s.host, p);
    repo.saveEndpointPorts(s.host, { http: portHttp, socks: portSocks, https: portHttps });
    const httpsReason = p.httpsError ? await httpsFailReason(s, p.httpsError) : null;
    // Конфиг прокси пишется целиком: на сервере остаётся ровно то, что отмечено. Снятые типы
    // убираем и из панели — иначе она обещала бы людям прокси, которого уже нет.
    const cur = new Set((s.protocols as string[]).filter((x) => x !== 'http' && x !== 'https' && x !== 'socks5'));
    if (want.http) cur.add('http');
    if (want.https) cur.add('https');
    if (want.socks) cur.add('socks5');
    repo.updateServerFields(s.id, { protocols: JSON.stringify([...cur]) });
    const fresh = repo.getServer(s.id) ?? s;
    const back = await resyncProxyLogins(fresh);
    if (back.failed) repo.addJobError(s.name, `Прокси-логины людей: не вернулись ${back.failed} из ${back.ok + back.failed}`);
    // Самопроверка сразу — иначе в карточке висел прежний «HTTPS-прокси ✗».
    const pr = fresh.protocols as string[];
    const checks = await sshVerifyInstall(
      fresh,
      { xray: pr.includes('xray'), awg: pr.includes('amneziawg'), http: pr.includes('http'), socks: pr.includes('socks5'), https: pr.includes('https'), sshGuard: sshGuardWant(fresh) },
      repo.getEndpointPorts(fresh.host),
    ).catch((): InstallCheck[] => []);
    const checks2 = withHttpsReason(checks, httpsReason);
    if (checks2.length) repo.setInstallCheck(s.id, { at: repo.nowIso(), ok: checks2.every((c) => c.ok), summary: formatInstallCheck(checks2), error: null, checks: checks2 });
    repo.addLog(`Установлены прокси на «${s.name}»${back.ok ? `; прокси-логинов людей возвращено: ${back.ok}` : ''}${httpsReason ? `; HTTPS: ${httpsReason}` : ''}`);
    if (httpsReason) repo.addJobError(s.name, `HTTPS-прокси: ${httpsReason}`);
    res.json({ ok: true, proxy: p, server: repo.getServer(s.id), ...(httpsReason ? { warning: `HTTPS не установлен — ${httpsReason}` } : {}) });
  } catch (e) {
    res.status(400).json(err('server', e instanceof Error ? e.message : 'Ошибка установки прокси.'));
  }
});

// ── Защита SSH (по желанию владельца сервера) ──
// Блокировка подбора пароля и, по желанию, вход по SSH только с адресов. Применяется со
// страховкой: если после изменения панель не войдёт заново, сервер через 10 минут сам
// снимет защиту. Адрес панели всегда разрешён и не блокируется.
router.put('/api/admin/servers/:id/ssh-guard', requireAdmin, async (req, res) => {
  const s = repo.getServer(req.params.id!);
  if (!s) return res.status(404).json(err('not_found', 'Сервер не найден.'));
  if (s.detached || !(await sshHasSshAccess(s.id))) return res.status(400).json(err('ssh', 'Для сервера не задан SSH-доступ.'));
  const allow = normalizeAllow(req.body?.allow ?? []);
  if (!allow) return res.status(400).json(err('validation', 'Адреса — только IPv4 (1.2.3.4) или подсети (1.2.3.0/24).'));
  const spec = { bruteforce: req.body?.bruteforce === true, allow };
  try {
    const panelIp = await applySshGuard(s, spec);
    const what = [spec.bruteforce ? 'блокировка подбора пароля' : '', allow.length ? `вход только с ${allow.join(', ')} и адреса панели` : ''].filter(Boolean).join('; ');
    repo.addLog(`Защита SSH на «${s.name}»: ${what || 'выключена'}`);
    res.json({ ok: true, panelIp, server: repo.getServer(s.id) });
  } catch (e) {
    res.status(400).json(err('server', e instanceof Error ? e.message : 'Не удалось изменить защиту SSH.'));
  }
});

// ── Вход через промежуточный сервер (1.7.12) ──
// Путь до адреса сервера блокируют, а сам адрес (и то, как сайты видят человека) хочется
// сохранить: другой наш сервер принимает подключение и пересылает его сюда. Список — у
// сервера-выхода; на промежуточном — контейнер novpn-relay со всеми его перенаправлениями.

function normalizeRelayUsers(v: unknown): string[] | null {
  if (v == null) return null;
  if (!Array.isArray(v)) return null;
  const ids = [...new Set(v.map((x) => String(x ?? '').trim()).filter((x) => /^[\w-]{1,64}$/.test(x)))];
  return ids.length ? ids.slice(0, 500) : null;
}
/** Своё название и значок варианта: название чистится по правилу приложений (что не
 *  покажется — не сохраняем), значок — только эмодзи. null — значок не эмодзи. Поле, которого
 *  нет в запросе, остаётся undefined; '' у значка — «без значка», null — «по умолчанию 🔀». */
function relayLook(b: Record<string, unknown>): { name?: string | null; icon?: string | null } | null {
  const out: { name?: string | null; icon?: string | null } = {};
  if ('name' in b) out.name = cleanRelayName(typeof b.name === 'string' ? b.name : '') || null;
  if ('icon' in b) {
    if (b.icon === null || b.icon === undefined) out.icon = null;
    else {
      const icon = cleanRelayIcon(String(b.icon));
      if (icon === null) return null;
      out.icon = icon;
    }
  }
  return out;
}

router.post('/api/admin/servers/:id/relays', requireAdmin, async (req, res) => {
  const exit = repo.getServer(req.params.id!);
  if (!exit) return res.status(404).json(err('not_found', 'Сервер не найден.'));
  if (exit.detached || !exit.protocols.includes('xray')) return res.status(400).json(err('validation', 'Вход через другой сервер — только для подключённого сервера с Xray.'));
  const via = repo.getServer(String(req.body?.viaServerId ?? ''));
  if (!via || via.id === exit.id) return res.status(400).json(err('validation', 'Выберите другой сервер — через него будут заходить.'));
  if (!relayLook(req.body ?? {})) return res.status(400).json(err('validation', 'Значок — только эмодзи (например 🔀), до 8 символов.'));
  if (via.detached || !(await sshHasSshAccess(via.id))) return res.status(400).json(err('ssh', `Для «${via.name}» не задан SSH-доступ.`));
  if ((exit.relays ?? []).some((r) => r.viaServerId === via.id)) return res.status(400).json(err('validation', `Вход через «${via.name}» уже есть.`));
  const taken = [
    ...Object.values(via.ports ?? {}).filter((p): p is number => typeof p === 'number'),
    ...repo.relaysOnVia(via.id).map((x) => x.relay.port),
  ];
  let port: number;
  try {
    port = await sshPickPort(via, 'tcp', 2053, taken);
  } catch (e) {
    return res.status(400).json(err('ssh', `«${via.name}» не отвечает по SSH: ${e instanceof Error ? e.message : String(e)}`));
  }
  const look = relayLook(req.body ?? {});
  if (!look) return res.status(400).json(err('validation', 'Значок — только эмодзи (например 🔀), до 8 символов.'));
  const relay: ServerRelay = {
    id: `r_${crypto.randomBytes(4).toString('hex')}`,
    viaServerId: via.id,
    port,
    enabled: true,
    userIds: normalizeRelayUsers(req.body?.userIds),
    name: look.name ?? null,
    icon: look.icon ?? null,
    createdAt: new Date().toISOString(),
    checkedAt: null,
    ok: null,
    error: null,
  };
  // Сначала в базу (набор для сервера берётся из неё внутри блокировки), при ошибке — назад.
  repo.setServerRelays(exit.id, [...(exit.relays ?? []), relay]);
  try {
    await sshApplyRelays(via, () => relaySpecsOf(via.id));
  } catch (e) {
    const cur = repo.getServer(exit.id);
    if (cur) repo.setServerRelays(cur.id, (cur.relays ?? []).filter((r) => r.id !== relay.id));
    return res.status(400).json(err('server', e instanceof Error ? e.message : 'Не удалось настроить промежуточный сервер.'));
  }
  repo.addLog(`Вход в «${exit.name}» через «${via.name}» (порт ${port})`);
  // Свежая запись сервера: в `exit` (прочитан до сохранения) нового входа ещё нет, и проверка
  // молча выходила — вход оставался «не проверен» до фоновой перепроверки.
  const server = await checkRelayAndSave(repo.getServer(exit.id) ?? exit, relay.id);
  res.json({ ok: true, server });
});

router.put('/api/admin/servers/:id/relays/:rid', requireAdmin, (req, res) => {
  const exit = repo.getServer(req.params.id!);
  if (!exit) return res.status(404).json(err('not_found', 'Сервер не найден.'));
  const relay = (exit.relays ?? []).find((r) => r.id === req.params.rid);
  if (!relay) return res.status(404).json(err('not_found', 'Такого входа нет.'));
  const b = req.body ?? {};
  const look = relayLook(b);
  if (!look) return res.status(400).json(err('validation', 'Значок — только эмодзи (например 🔀), до 8 символов.'));
  const next: ServerRelay = {
    ...relay,
    ...('enabled' in b ? { enabled: b.enabled === true } : {}),
    ...('userIds' in b ? { userIds: normalizeRelayUsers(b.userIds) } : {}),
    ...('name' in b ? { name: look.name ?? null } : {}),
    ...('icon' in b ? { icon: look.icon ?? null } : {}),
  };
  if ('label' in b && relayKind(relay) !== 'server') next.label = cleanRelayName(typeof b.label === 'string' ? b.label : '') || relay.label || null;
  const server = repo.setServerRelays(exit.id, (exit.relays ?? []).map((r) => (r.id === relay.id ? next : r)));
  repo.addLog(`Вход в «${exit.name}» ${relayTitle(next)}: ${next.enabled ? 'показывается' : 'скрыт'}${next.userIds?.length ? ` (людей: ${next.userIds.length})` : ''}`);
  res.json({ ok: true, server });
});

router.delete('/api/admin/servers/:id/relays/:rid', requireAdmin, async (req, res) => {
  const exit = repo.getServer(req.params.id!);
  if (!exit) return res.status(404).json(err('not_found', 'Сервер не найден.'));
  const relay = (exit.relays ?? []).find((r) => r.id === req.params.rid);
  if (!relay) return res.status(404).json(err('not_found', 'Такого входа нет.'));
  const server = repo.setServerRelays(exit.id, (exit.relays ?? []).filter((r) => r.id !== relay.id));
  const via = relayKind(relay) === 'server' ? repo.getServer(relay.viaServerId) : null;
  let warning: string | null = null;
  if (via && !via.detached) {
    try {
      await sshApplyRelays(via, () => relaySpecsOf(via.id));
    } catch (e) {
      warning = `Из подписок убран, но на «${via.name}» перенаправление осталось: ${e instanceof Error ? e.message : String(e)}`;
    }
  }
  repo.addLog(`Убран вход в «${exit.name}» ${relayTitle(relay)}`);
  res.json({ ok: true, server, warning });
});

/** Подпись входа в журнале и сообщениях: «через Франция 1» или «прокси «1.2.3.4»». */
function relayTitle(r: ServerRelay): string {
  if (relayKind(r) === 'server') return `через «${repo.getServer(r.viaServerId)?.name ?? 'удалённый сервер'}»`;
  return `${ENTRY_KIND_TITLE[relayKind(r)]} «${r.label || r.name || 'вход'}»`;
}

// Входы-цепочки (1.8.0): прокси, чужой сервер ссылкой, подписка. Одна или несколько строк
// за раз; каждую панель сразу проверяет. Прокси без указанного вида — пробуем SOCKS5 и
// HTTP; не ответил ни так, ни так — не добавляем (иначе неизвестно, что отдавать людям).
router.post('/api/admin/servers/:id/entries', requireAdmin, async (req, res) => {
  const exit = repo.getServer(req.params.id!);
  if (!exit) return res.status(404).json(err('not_found', 'Сервер не найден.'));
  if (exit.detached || !exit.protocols.includes('xray')) return res.status(400).json(err('validation', 'Входы — только для подключённого сервера с Xray.'));
  const b = req.body ?? {};
  const lines = parseEntryLines(String(b.text ?? ''));
  if (!lines.length) return res.status(400).json(err('validation', 'Вставьте прокси, ссылку на сервер или адрес подписки.'));
  if (lines.length > 20) return res.status(400).json(err('validation', 'За раз — не больше 20 строк.'));
  const look = relayLook(b);
  if (!look) return res.status(400).json(err('validation', 'Значок — только эмодзи (например 🔀), до 8 символов.'));
  const schemeIn = String(b.scheme ?? 'auto');
  const forced: EntryProxyScheme | null = schemeIn === 'socks5' || schemeIn === 'http' || schemeIn === 'https' ? schemeIn : null;
  const single = lines.length === 1;
  const userIds = normalizeRelayUsers(b.userIds);
  const label0 = single ? cleanRelayName(typeof b.label === 'string' ? b.label : '') : '';
  const target = { host: exit.host, port: exit.ports?.xray ?? repo.DEFAULT_PORTS.xray };
  const sni = relayCheckSni(exit);
  const existing = new Set((exit.relays ?? []).flatMap((r) => [r.url, r.subUrl].filter((x): x is string => !!x)));
  const at = new Date().toISOString();
  type LineResult = { label: string; ok: boolean; message: string; relay?: ServerRelay };
  const results: LineResult[] = await Promise.all(
    lines.map(async ({ parsed }, i): Promise<LineResult> => {
      const n = `Строка ${i + 1}`;
      if ('error' in parsed) return { label: n, ok: false, message: `${n}: ${parsed.error}` };
      const label = label0 || cleanRelayName(entryDefaultLabel(parsed)) || 'вход';
      const base: ServerRelay = {
        id: `r_${crypto.randomBytes(4).toString('hex')}`,
        kind: parsed.kind,
        viaServerId: '',
        port: 0,
        enabled: true,
        userIds,
        name: single ? (look.name ?? null) : null,
        icon: look.icon ?? null,
        label,
        createdAt: at,
        checkedAt: at,
        checkError: null,
      };
      if (parsed.kind === 'proxy') {
        const p = { ...parsed.proxy, scheme: forced ?? parsed.proxy.scheme };
        const r = await probeProxy(p, target, sni);
        if (!r.scheme)
          return { label, ok: false, message: `«${label}»: не удалось определить вид прокси — ${r.error ?? 'нет ответа'}. Выберите вид (SOCKS5 или HTTP) и добавьте снова.` };
        const url = entryProxyUrl(p, r.scheme);
        if (existing.has(url)) return { label, ok: false, message: `«${label}»: такой вход уже есть` };
        return { label, ok: r.ok, message: r.ok ? `«${label}»: работает (${r.ms} мс)` : `«${label}»: добавлен, но проверка не прошла — ${r.error}`, relay: { ...base, url, ok: r.ok, error: r.error, latencyMs: r.ms } };
      }
      if (parsed.kind === 'link') {
        if (existing.has(parsed.url)) return { label, ok: false, message: `«${label}»: такой вход уже есть` };
        const r = await probeLink(parsed.url);
        return { label, ok: r.ok, message: r.ok ? `«${label}»: сервер входа отвечает` : `«${label}»: добавлен, но ${r.error}`, relay: { ...base, url: parsed.url, ok: r.ok, error: r.error, latencyMs: r.ms } };
      }
      if (existing.has(parsed.url)) return { label, ok: false, message: `«${label}»: эта подписка уже добавлена` };
      const f = await fetchSubItems(parsed.url);
      if (!f.items.length) return { label, ok: false, message: `«${label}»: ${f.error ?? 'в подписке нет серверов'}` };
      const items = await probeItems(f.items);
      const alive = items.filter((it) => it.ok).length;
      return {
        label,
        ok: alive > 0,
        message: `«${label}»: серверов ${items.length}${f.total > items.length ? ` из ${f.total}` : ''}, отвечают ${alive}`,
        relay: { ...base, subUrl: parsed.url, items, fetchedAt: at, fetchError: null, ok: alive > 0, error: alive ? null : (items[0]?.error ?? 'ни один сервер не отвечает') },
      };
    }),
  );
  const fresh = repo.getServer(exit.id);
  if (!fresh) return res.status(404).json(err('not_found', 'Сервер не найден.'));
  const room = Math.max(0, RELAY_MAX - (fresh.relays ?? []).length);
  const toAdd = results.filter((r) => r.relay).slice(0, room).map((r) => r.relay!);
  const dropped = results.filter((r) => r.relay).length - toAdd.length;
  const server = toAdd.length ? repo.setServerRelays(fresh.id, [...(fresh.relays ?? []), ...toAdd]) : fresh;
  for (const r of toAdd) repo.addLog(`Вход в «${exit.name}»: ${relayTitle(r)}${r.userIds?.length ? ` (людей: ${r.userIds.length})` : ''}`);
  const messages = results.map((r) => r.message);
  if (dropped > 0) messages.push(`Не добавлено ${dropped}: у сервера уже ${RELAY_MAX} входов — это предел.`);
  res.json({ ok: true, server, added: toAdd.length, messages });
});

/** Порядок входов: в нём варианты стоят в подписке и пути — в приложении. */
router.put('/api/admin/servers/:id/relays-order', requireAdmin, (req, res) => {
  const exit = repo.getServer(req.params.id!);
  if (!exit) return res.status(404).json(err('not_found', 'Сервер не найден.'));
  const ids = Array.isArray(req.body?.ids) ? req.body.ids.map((x: unknown) => String(x)) : null;
  const cur = exit.relays ?? [];
  if (!ids || ids.length !== cur.length || new Set(ids).size !== ids.length || !cur.every((r) => ids.includes(r.id)))
    return res.status(400).json(err('validation', 'Список входов изменился — обновите страницу.'));
  const byId = new Map(cur.map((r) => [r.id, r]));
  const server = repo.setServerRelays(exit.id, ids.map((id: string) => byId.get(id)!));
  res.json({ ok: true, server });
});

// Основной путь к серверу для людей (1.9.0): один из вариантов входа или «напрямую» (null).
// Приложение NoVPN подключается им, пока человек сам не выбрал путь; выбор человека главнее.
router.put('/api/admin/servers/:id/default-path', requireAdmin, (req, res) => {
  const exit = repo.getServer(req.params.id!);
  if (!exit) return res.status(404).json(err('not_found', 'Сервер не найден.'));
  const raw = req.body?.path;
  const path = raw == null || raw === '' ? null : String(raw);
  if (path && !relayVariantIds(exit.relays ?? []).includes(path))
    return res.status(400).json(err('validation', 'Такого входа у сервера нет — обновите страницу.'));
  const server = repo.setServerDefaultPath(exit.id, path);
  const title = path ? (() => {
    const [rid] = path.split('.');
    const r = (exit.relays ?? []).find((x) => x.id === rid);
    return r ? relayTitle(r) : 'через вход';
  })() : 'напрямую';
  repo.addLog(`Основной путь к «${exit.name}»: ${title}`);
  res.json({ ok: true, server });
});

router.post('/api/admin/servers/:id/relays/:rid/check', requireAdmin, async (req, res) => {
  const exit = repo.getServer(req.params.id!);
  if (!exit) return res.status(404).json(err('not_found', 'Сервер не найден.'));
  if (!(exit.relays ?? []).some((r) => r.id === req.params.rid)) return res.status(404).json(err('not_found', 'Такого входа нет.'));
  const server = await checkRelayAndSave(exit, req.params.rid!, { refetch: true });
  res.json({ ok: true, server });
});

// ── Тест скорости на сервере (OpenSpeedTest в Docker) ──
// Страница теста открыта только адресам из списка: иначе это публичный генератор
// трафика на нашем сервере. «Открыть тест» сам добавляет текущий адрес админа —
// адрес меняется (дом, 4G), и просить вписывать его руками каждый раз глупо.
const SPEEDTEST_PORT = 3000;
function normalizeAllow(list: unknown): string[] | null {
  if (!Array.isArray(list)) return null;
  const out: string[] = [];
  for (const v of list) {
    const s = String(v ?? '').trim();
    if (!s) continue;
    if (!isAllowEntry(s)) return null;
    if (!out.includes(s)) out.push(s);
  }
  return out.slice(0, 50);
}
/** Адрес админа как IPv4 для списка доступа; IPv6 и «unknown» → null. */
function speedtestIp(req: Request): string | null {
  const ip = clientIp(req).replace(/^::ffff:/, '');
  return isAllowEntry(ip) ? ip : null;
}
/** Частные диапазоны: такой адрес панель видит, когда админ и панель в одной локальной
 *  сети (дом). До VPN-сервера он никогда не доходит — там виден публичный адрес роутера. */
function isPrivateIp(ip: string): boolean {
  return /^(10\.|127\.|192\.168\.|169\.254\.|172\.(1[6-9]|2\d|3[01])\.|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.)/.test(ip);
}
/** Публичный адрес админа для списка доступа. Если панель видит частный адрес (общая
 *  локалка с админом), спрашиваем сам VPN-сервер, с какого адреса к нему пришла
 *  SSH-сессия панели: это публичный адрес той же локалки, с него пойдёт и тест. */
async function speedtestPublicIp(req: Request, s: { id: string }): Promise<{ ip: string | null; source: 'request' | 'server' | null }> {
  const own = speedtestIp(req);
  if (own && !isPrivateIp(own)) return { ip: own, source: 'request' };
  const fallback = { ip: own, source: own ? ('request' as const) : null };
  if (!(await sshHasSshAccess(s.id))) return fallback;
  const peer = await sshPeerIp(s as Parameters<typeof sshPeerIp>[0]).catch(() => null);
  return peer ? { ip: peer, source: 'server' } : fallback;
}
router.get('/api/admin/my-ip', requireAdmin, async (req, res) => {
  const sid = typeof req.query.server === 'string' ? req.query.server : '';
  const s = sid ? repo.getServer(sid) : null;
  if (!s) {
    const ip = speedtestIp(req);
    return res.json({ ip, source: ip ? 'request' : null });
  }
  res.json(await speedtestPublicIp(req, s));
});

router.post('/api/admin/servers/:id/speedtest/install', requireAdmin, async (req, res) => {
  const s = repo.getServer(req.params.id!);
  if (!s) return res.status(404).json(err('not_found', 'Сервер не найден.'));
  if (!(await sshHasSshAccess(s.id))) return res.status(400).json(err('ssh', 'Для сервера не задан SSH-доступ.'));
  const allow = normalizeAllow(req.body?.allow ?? s.speedtest?.allow ?? []);
  if (!allow) return res.status(400).json(err('validation', 'Адреса — только IPv4 (1.2.3.4) или подсети (1.2.3.0/24).'));
  // Порт: заданный админом (проверяем на сервере, что свободен), иначе 3000 или
  // ближайший свободный — «а вдруг 3000 занят» решается здесь, а не руками.
  const rawPort = req.body?.port;
  let port: number;
  if (rawPort !== undefined && rawPort !== null && String(rawPort).trim() !== '') {
    const wanted = Number(rawPort);
    if (!Number.isInteger(wanted) || wanted < 1024 || wanted > 65535) return res.status(400).json(err('validation', 'Порт — число от 1024 до 65535.'));
    if (wanted !== s.speedtest?.port && !(await sshIsPortFree(s, 'tcp', wanted).catch(() => false))) {
      return res.status(400).json(err('port', `Порт ${wanted} на сервере занят — укажите другой или оставьте поле пустым.`));
    }
    port = wanted;
  } else {
    port = s.speedtest?.port ?? (await sshPickPort(s, 'tcp', SPEEDTEST_PORT).catch(() => SPEEDTEST_PORT));
  }
  try {
    await sshInstallSpeedtest(s, port, allow);
    repo.updateServerFields(s.id, { speedtest: JSON.stringify({ port, allow, installedAt: new Date().toISOString() }) });
    repo.addLog(`Установлен тест скорости на «${s.name}» (порт ${port})`);
    res.json({ ok: true, server: repo.getServer(s.id) });
  } catch (e) {
    res.status(400).json(err('server', e instanceof Error ? e.message : 'Ошибка установки теста скорости.'));
  }
});

router.put('/api/admin/servers/:id/speedtest/allow', requireAdmin, async (req, res) => {
  const s = repo.getServer(req.params.id!);
  if (!s) return res.status(404).json(err('not_found', 'Сервер не найден.'));
  if (!s.speedtest) return res.status(400).json(err('state', 'Тест скорости на этом сервере не установлен.'));
  const allow = normalizeAllow(req.body?.allow);
  if (!allow) return res.status(400).json(err('validation', 'Адреса — только IPv4 (1.2.3.4) или подсети (1.2.3.0/24).'));
  try {
    await sshApplySpeedtestAllow(s, s.speedtest.port, allow);
    repo.updateServerFields(s.id, { speedtest: JSON.stringify({ ...s.speedtest, allow }) });
    res.json({ ok: true, server: repo.getServer(s.id) });
  } catch (e) {
    res.status(400).json(err('server', e instanceof Error ? e.message : 'Не удалось применить список адресов.'));
  }
});

// Открыть тест для себя: текущий адрес админа добавляется в список (если его там нет)
// и возвращается ссылка на страницу теста. Тест меряет канал браузер ↔ этот сервер.
router.post('/api/admin/servers/:id/speedtest/open', requireAdmin, async (req, res) => {
  const s = repo.getServer(req.params.id!);
  if (!s) return res.status(404).json(err('not_found', 'Сервер не найден.'));
  if (!s.speedtest) return res.status(400).json(err('state', 'Тест скорости на этом сервере не установлен.'));
  const { ip } = await speedtestPublicIp(req, s);
  if (!ip) return res.status(400).json(err('ip', 'Не удалось определить ваш адрес (IPv6 не поддерживается) — впишите его в список вручную.'));
  if (isPrivateIp(ip)) return res.status(400).json(err('ip', `Панель видит только ваш локальный адрес (${ip}), а сервер не ответил, какой адрес у вашей сети снаружи. Впишите публичный адрес в список вручную.`));
  try {
    if (!s.speedtest.allow.includes(ip)) {
      const allow = [...s.speedtest.allow, ip].slice(-50);
      await sshApplySpeedtestAllow(s, s.speedtest.port, allow);
      repo.updateServerFields(s.id, { speedtest: JSON.stringify({ ...s.speedtest, allow }) });
    }
    res.json({ ok: true, url: `http://${s.host}:${s.speedtest.port}/?Run`, ip, server: repo.getServer(s.id) });
  } catch (e) {
    res.status(400).json(err('server', e instanceof Error ? e.message : 'Не удалось открыть тест.'));
  }
});

// Самотест: сервер сам меряет свой канал до узла Speedtest — потолок сервера,
// независимо от домашнего канала админа. Не требует установленного OpenSpeedTest.
router.post('/api/admin/servers/:id/speedtest/self', requireAdmin, async (req, res) => {
  const s = repo.getServer(req.params.id!);
  if (!s) return res.status(404).json(err('not_found', 'Сервер не найден.'));
  if (!(await sshHasSshAccess(s.id))) return res.status(400).json(err('ssh', 'Для сервера не задан SSH-доступ.'));
  try {
    const r = await sshSelfSpeedtest(s);
    const result = { at: new Date().toISOString(), ...r };
    const list = [result, ...(s.selfTests ?? [])].slice(0, 10);
    repo.updateServerFields(s.id, { selftest: JSON.stringify(list) });
    repo.addLog(`Самотест «${s.name}»: ↓ ${result.downloadMbps} ↑ ${result.uploadMbps} Мбит/с (${result.tool})`);
    res.json({ ok: true, result, server: repo.getServer(s.id) });
  } catch (e) {
    res.status(400).json(err('server', e instanceof Error ? e.message : 'Самотест не выполнился.'));
  }
});

router.post('/api/admin/servers/:id/speedtest/remove', requireAdmin, async (req, res) => {
  const s = repo.getServer(req.params.id!);
  if (!s) return res.status(404).json(err('not_found', 'Сервер не найден.'));
  if (!s.speedtest) return res.status(400).json(err('state', 'Тест скорости на этом сервере не установлен.'));
  try {
    await sshRemoveSpeedtest(s, s.speedtest.port);
    repo.updateServerFields(s.id, { speedtest: null });
    repo.addLog(`Удалён тест скорости с «${s.name}»`);
    res.json({ ok: true, server: repo.getServer(s.id) });
  } catch (e) {
    res.status(400).json(err('server', e instanceof Error ? e.message : 'Не удалось удалить тест скорости.'));
  }
});

// Получить конфиг прокси сервера (логин/пароль/порты) — для показа админу.
router.get('/api/admin/servers/:id/proxy', requireAdmin, (req, res) => {
  const s = repo.getServer(req.params.id!);
  if (!s) return res.status(404).json(err('not_found', 'Сервер не найден.'));
  res.json({ proxy: getServerProxy(s.host), host: s.host });
});

router.post('/api/admin/servers/:id/auto-issue', requireAdmin, (req, res) => {
  const on = !!req.body?.on;
  res.json(repo.updateServerFields(req.params.id!, { auto_issue: on ? 1 : 0 }));
});

// По умолчанию — ОТВЯЗАТЬ физический сервер, СОХРАНИВ endpoint (домен/порты/ключи/
// конфиги живут; можно позже подключить новый сервер на тот же домен). Полное удаление
// endpoint'а с ключами — только при явном purgeEndpoint=true (опасное действие).
router.delete('/api/admin/servers/:id', requireAdmin, (req, res) => {
  const s = repo.getServer(req.params.id!);
  if (!s) return res.status(404).json(err('not_found', 'Сервер не найден.'));
  const purge = req.body?.purgeEndpoint === true;
  if (purge) {
    repo.deleteServer(s.id);
    repo.deleteEndpointProfile(s.host);
    deleteServerKeys(s.host);
    // Входы через промежуточный: удалённый сервер был промежуточным — убираем его входы у
    // выходов; был выходом — снимаем его перенаправления с промежуточных (фоном, без ошибок).
    repo.dropRelaysVia(s.id);
    for (const viaId of new Set((s.relays ?? []).map((r) => r.viaServerId))) {
      const via = repo.getServer(viaId);
      if (via && !via.detached) void sshApplyRelays(via, () => relaySpecsOf(via.id)).catch(() => {});
    }
    repo.addLog(`Полностью удалён сервер и endpoint «${s.name}» (${s.host}) — старые конфиги больше не работают`);
  } else {
    repo.detachServer(s.id);
    repo.addLog(`Сервер «${s.name}» отвязан (endpoint сохранён: домен/порты/ключи/конфиги живут)`);
  }
  res.json({ ok: true, purged: purge });
});

// Профиль endpoint'а по домену — для мастера (нашли сохранённую конфигурацию?).
router.get('/api/admin/endpoint-profile', requireAdmin, (req, res) => {
  const host = String(req.query.host ?? '').trim();
  if (!host) return res.status(400).json(err('validation', 'Не указан host.'));
  res.json({ profile: repo.getEndpointProfile(host), config: repo.getEndpointConfig(host) });
});

// Пер-серверные настройки генерации конфига (обход/LAN/фоллбэк). null-поле = наследовать
// глобальную настройку. Хранится по домену (переживает замену физического сервера).
router.put('/api/admin/servers/:id/endpoint-config', requireAdmin, (req, res) => {
  const s = repo.getServer(req.params.id!);
  if (!s) return res.status(404).json(err('not_found', 'Сервер не найден.'));
  const b = req.body ?? {};
  const patch: Parameters<typeof repo.setEndpointConfig>[1] = {};
  if ('xrayWhitelist' in b) patch.xrayWhitelist = b.xrayWhitelist === null ? null : !!b.xrayWhitelist;
  if ('lanAccess' in b) patch.lanAccess = b.lanAccess === null ? null : !!b.lanAccess;
  if ('fakeDns' in b) patch.fakeDns = b.fakeDns === null ? null : !!b.fakeDns;
  if ('fullTimeoutHours' in b) {
    // Часы, допускаются дробные (0.5 — полчаса). Мусор и отрицательные — как «не возвращать».
    const v = Number(b.fullTimeoutHours);
    patch.fullTimeoutHours = b.fullTimeoutHours === null || !Number.isFinite(v) || v <= 0 ? null : Math.min(v, 24 * 30);
  }
  if ('whitelistDomains' in b) patch.whitelistDomains = b.whitelistDomains === null ? null : (Array.isArray(b.whitelistDomains) ? b.whitelistDomains.map((x: unknown) => String(x).trim()).filter(Boolean) : null);
  if ('fallbackTypes' in b) patch.fallbackTypes = b.fallbackTypes === null ? null : (Array.isArray(b.fallbackTypes) ? b.fallbackTypes.filter((x: unknown) => x === 'https' || x === 'http' || x === 'socks') : null);
  // Профили подписки и параметры умного профиля.
  // Три варианта: оба профиля, только полный, только умный. Неизвестное значение —
  // null, то есть «наследовать глобальную настройку», а не молча выбрать за человека.
  if ('profiles' in b)
    patch.profiles = b.profiles === 'full' ? 'full' : b.profiles === 'smart' ? 'smart' : b.profiles === 'both' ? 'both' : null;
  if ('smartDirection' in b) patch.smartDirection = b.smartDirection === 'match-direct' ? 'match-direct' : b.smartDirection === 'match-vpn' ? 'match-vpn' : null;
  if ('smartSource' in b) patch.smartSource = b.smartSource === 'local' ? 'local' : b.smartSource === 'autoroute' ? 'autoroute' : null;
  repo.setEndpointConfig(s.host, patch);
  res.json({ ok: true, config: repo.getEndpointConfig(s.host) });
});

// Смена публичного порта БЕЗ поломки старых конфигов: старый порт становится legacy
// (iptables REDIRECT old→new), новый — primary. Старые выданные конфиги продолжают
// работать через alias. keepLegacy=false — сразу без совместимости (старые отвалятся).
router.post('/api/admin/servers/:id/change-port', requireAdmin, async (req, res) => {
  const s = repo.getServer(req.params.id!);
  if (!s) return res.status(404).json(err('not_found', 'Сервер не найден.'));
  const comp = String(req.body?.component ?? '');
  const newPort = Number(req.body?.port);
  const keepLegacy = req.body?.keepLegacy !== false;
  if (comp !== 'xray' && comp !== 'awg') return res.status(400).json(err('validation', 'component: xray|awg.'));
  if (!Number.isInteger(newPort) || newPort < 1 || newPort > 65535) return res.status(400).json(err('validation', 'Некорректный порт.'));
  const proto = comp === 'xray' ? 'tcp' : 'udp';
  const protoKey = comp === 'xray' ? 'xray' : 'awg';
  const oldPort = comp === 'xray' ? s.ports!.xray : s.ports!.awg;
  if (oldPort === newPort) return res.json({ ok: true, unchanged: true });
  // Не даём занять SSH/ACME. Встречный компонент НЕ проверяем: Xray — TCP,
  // AmneziaWG — UDP, один и тот же номер порта у них не конфликтует (разные
  // транспорты). Иначе AWG нельзя было бы поставить на 443, где слушает Xray/TCP,
  // а 443/UDP как раз лучший вариант (маскировка под QUIC/HTTP3).
  if ([22, 80].includes(newPort)) return res.status(400).json(err('validation', `Порт ${newPort} занят (SSH/80). Выберите другой.`));
  try {
    // Переустанавливаем службу на новом порту (ключи/uuid сохраняются — из профиля).
    await runProvision(s.id, s.protocols as string[], comp === 'xray' ? { xray: newPort } : { awg: newPort });
    // runProvision ГАСИТ ошибки внутрь provisionStatus и НЕ бросает. Если переустановка
    // на новом порту не удалась (порт занят/сбой install) — в БД остаётся СТАРЫЙ порт,
    // подписка ещё отдаёт старый, а мы НЕ должны ставить REDIRECT старый→новый (увёл бы
    // клиентов на мёртвый порт). Проверяем успех и при провале выходим с ошибкой. #HIGH
    const pst = provisionStatus.get(s.id);
    if (pst?.state !== 'done') throw new Error(pst?.message || 'Переустановка на новом порту не удалась — порт не изменён.');
    // REDIRECT в iptables НЕ цепочечный, поэтому все существующие legacy-порты
    // пере-указываем на НОВЫЙ primary (снимаем старое правило по сохранённому target,
    // ставим port→newPort), иначе самые старые конфиги отвалились бы. #3/#5
    for (const l of repo.getLegacyPorts(s.host).filter((x) => x.proto === protoKey)) {
      await sshSetPortAlias(s, proto, l.port, l.target, false);
      await sshSetPortAlias(s, proto, l.port, newPort, true);
    }
    repo.retargetLegacyPorts(s.host, protoKey, newPort);
    // Только что заменённый primary oldPort сам становится legacy → newPort.
    if (keepLegacy) {
      await sshSetPortAlias(s, proto, oldPort, newPort, true);
      repo.addLegacyPort(s.host, protoKey, oldPort, newPort);
    }
    repo.addLog(`Сервер «${s.name}»: порт ${comp} ${oldPort} → ${newPort}${keepLegacy ? ` (старый ${oldPort} оставлен для совместимости)` : ''}`);
    res.json({ ok: true, oldPort, newPort, legacyKept: keepLegacy });
  } catch (e) {
    res.status(400).json(err('server', e instanceof Error ? e.message : 'Ошибка смены порта.'));
  }
});

// Перевести сервер на вход по SSH-ключу (key-only) БЕЗОПАСНО: ставим ключ → тест-вход
// ключом → и только при успехе отключаем пароль. Приватный ключ шифруется, наружу не отдаётся.
router.post('/api/admin/servers/:id/harden-ssh', requireAdmin, async (req, res) => {
  const s = repo.getServer(req.params.id!);
  if (!s) return res.status(404).json(err('not_found', 'Сервер не найден.'));
  const privateKey = String(req.body?.privateKey ?? '').trim();
  if (!privateKey || !/PRIVATE KEY/.test(privateKey)) return res.status(400).json(err('validation', 'Вставьте приватный SSH-ключ (OpenSSH/PEM).'));
  try {
    const r = await sshHardenToKey(s, privateKey);
    repo.addLog(`Сервер «${s.name}»: включён вход по SSH-ключу${r.passwordDisabled ? ', парольная аутентификация отключена' : ' (пароль отключить не удалось подтвердить — проверьте sshd_config)'}`);
    res.json({ ok: true, publicKey: r.publicKey, passwordDisabled: r.passwordDisabled });
  } catch (e) {
    res.status(400).json(err('server', e instanceof Error ? e.message : 'Не удалось перевести на ключ.'));
  }
});

// Новый SSH-ключ для перевода сервера с пароля на ключ: панель создаёт пару, админ сохраняет
// приватный ключ себе (менеджер паролей или файл) и отдаёт его в harden-ssh. Сама выдача
// ничего на сервере не меняет; ключ нигде не хранится, пока его не примет harden-ssh.
router.post('/api/admin/ssh-keygen', requireAdmin, (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.json(generateSshKey(String(req.body?.label ?? '')));
});

// Отключить legacy-порт (после отключения старые конфиги через него перестанут работать).
router.post('/api/admin/servers/:id/disable-legacy', requireAdmin, async (req, res) => {
  const s = repo.getServer(req.params.id!);
  if (!s) return res.status(404).json(err('not_found', 'Сервер не найден.'));
  const proto0 = String(req.body?.proto ?? ''); // 'xray' | 'awg'
  const port = Number(req.body?.port);
  if (proto0 !== 'xray' && proto0 !== 'awg') return res.status(400).json(err('validation', 'proto: xray|awg.'));
  const proto = proto0 === 'awg' ? 'udp' : 'tcp';
  if (!Number.isInteger(port) || port < 1 || port > 65535) return res.status(400).json(err('validation', 'Некорректный порт.'));
  // Снимаем правило по СОХРАНЁННОМУ target алиаса (а не по текущему primary — они
  // совпадают после retarget, но так надёжнее). #3
  const legacy = repo.getLegacyPorts(s.host).find((l) => l.proto === (proto0 === 'awg' ? 'awg' : 'xray') && l.port === port);
  const target = legacy?.target ?? (proto0 === 'awg' ? s.ports!.awg : s.ports!.xray);
  try {
    await sshSetPortAlias(s, proto, port, target, false);
    repo.removeLegacyPort(s.host, (proto0 === 'awg' ? 'awg' : 'xray'), port);
    repo.addLog(`Сервер «${s.name}»: отключён legacy-порт ${proto0}:${port}`);
    res.json({ ok: true });
  } catch (e) {
    res.status(400).json(err('server', e instanceof Error ? e.message : 'Ошибка.'));
  }
});

// ── admin: telegram ──
router.put('/api/admin/telegram', requireAdmin, (req, res) => {
  const b = req.body ?? {};
  const cur = repo.getTelegram();
  const next: TelegramSettings = {
    ...cur,
    enabled: !!b.enabled,
    mode: b.mode === 'webhook' ? 'webhook' : 'polling',
    proxyOn: !!b.proxyOn,
    proxySource: b.proxySource === 'server' ? 'server' : 'manual',
    // Несколько серверов по порядку (не отвечает один — бот берёт следующий). Старый
    // одиночный proxyServerId — первый из списка, для совместимости.
    proxyServerIds: Array.isArray(b.proxyServerIds)
      ? [...new Set((b.proxyServerIds as unknown[]).filter((x): x is string => typeof x === 'string' && !!x))].slice(0, 20)
      : b.proxyServerId ? [String(b.proxyServerId)] : [],
    proxyServerId: Array.isArray(b.proxyServerIds) ? (b.proxyServerIds.find((x: unknown) => typeof x === 'string' && x) ?? null) : (b.proxyServerId ?? null),
    // socks5 undici ProxyAgent не умеет — раньше он молча сохранялся, а прокси
    // отключался (прямой заблокированный коннект). Сводим к рабочему http.
    proxyType: b.proxyType === 'https' ? 'https' : 'http',
    proxyHost: String(b.proxyHost ?? ''),
    proxyPort: String(b.proxyPort ?? ''),
    proxyLogin: String(b.proxyLogin ?? ''),
    template: String(b.template ?? cur.template),
  };
  if (b.token) {
    // Токен шифруется и хранится отдельно; наружу — только маска.
    const enc = encryptSecret(String(b.token));
    (next as unknown as { tokenEnc?: string }).tokenEnc = enc; // сохранится в JSON; наружу не отдаём
    next.tokenMasked = maskTail(String(b.token));
    // Новый токен → возможно, ДРУГОЙ бот. Сбрасываем сохранённый username, иначе
    // deep-link «Привязать Telegram» и кнопка в кабинете вели бы на старого бота.
    // pollLoop перечитает username через getMe.
    (next as unknown as { botUsername?: string }).botUsername = undefined;
  }
  if (b.proxyPass) {
    (next as unknown as { proxyPassEnc?: string }).proxyPassEnc = encryptSecret(String(b.proxyPass));
    next.proxyPassSet = true;
  }
  next.status = next.enabled ? (next.tokenMasked ? 'running' : 'stopped') : 'stopped';
  repo.saveTelegramRaw(next);
  restartBot(); // применяем новые настройки к боту (вкл/выкл, токен, прокси)
  // Ответ — как при загрузке страницы: без секретов и с НАСТОЯЩИМ списком привязанных.
  // Раньше отдавалась сохранённая копия, где linkedUserIds всегда пуст, и после «Сохранить»
  // админ видел «никто не привязан» (03.11.2026).
  res.json(repo.getTelegramSafe());
});

router.post('/api/admin/telegram/test', requireAdmin, async (req, res) => {
  // Если новый токен не введён — проверяем СОХРАНЁННЫЙ (расшифровываем).
  let token = String(req.body?.token ?? '').trim();
  if (!token) {
    const enc = repo.getTelegramTokenEnc();
    if (enc) {
      try {
        token = decryptSecret(enc);
      } catch {
        /* игнор — упадёт на валидации ниже */
      }
    }
  }
  if (!/^\d+:[A-Za-z0-9_-]{30,}$/.test(token))
    return res.json({ ok: false, message: 'Токен не задан или неверного формата (ожидается 123456:AA...).' });
  const proxyUrl = resolveTgProxyUrl();
  try {
    const me = await tgApi<{ username?: string }>('getMe', {}, token);
    if (me?.username) return res.json({ ok: true, message: `Бот @${me.username} отвечает${proxyUrl ? ' (через прокси)' : ''}.` });
    return res.json({ ok: false, message: 'Telegram не вернул данные бота.' });
  } catch (e) {
    const msg = e instanceof Error ? e.message : '';
    const timedOut = /timeout|aborted|fetch failed/i.test(msg);
    if (/unauthorized/i.test(msg)) return res.json({ ok: false, message: 'Telegram отклонил токен (Unauthorized). Проверьте токен.' });
    return res.json({
      ok: false,
      message: proxyUrl
        ? 'Не удалось связаться с Telegram через прокси. Проверьте, что прокси на сервере работает.'
        : timedOut
          ? 'Telegram недоступен напрямую с сервера (вероятно, заблокирован). Включите прокси для бота и повторите.'
          : `Ошибка связи с Telegram: ${msg}`,
    });
  }
});

// ── admin: apps ──
router.put('/api/admin/apps', requireAdmin, (req, res) => {
  const apps = Array.isArray(req.body?.apps) ? req.body.apps : [];
  const saved = repo.replaceApps(apps);
  // Файлы, на которые больше нет ссылок в каталоге, удаляем с диска.
  try {
    appFiles.cleanupOrphans();
  } catch {
    /* чистка файлов не критична для сохранения каталога */
  }
  res.json(saved);
});

// Стрим-загрузка файла приложения на диск (Content-Type: application/octet-stream,
// тело = сырые байты; express.json его не трогает). Имя оригинала — в ?name=.
router.post('/api/admin/apps/:id/:platform/file', requireAdmin, async (req, res) => {
  const app = repo.getApp(String(req.params.id));
  if (!app) return res.status(404).json(err('not_found', 'Приложение не найдено.'));
  const platform = String(req.params.platform);
  if (!app.platforms.some((p) => p.platform === platform))
    return res.status(400).json(err('validation', 'У приложения нет такой платформы.'));
  const origName = String(req.query.name ?? '').trim() || `${app.id}-${platform}`;
  try {
    const { name, size } = await appFiles.saveUpload(app.id, platform, origName, req);
    const updated = repo.setAppDownload(app.id, platform, name, size);
    repo.addLog(`Загружен файл приложения «${app.client}» (${platform}, ${(size / 1048576).toFixed(1)} МБ)`);
    res.json(updated);
  } catch (e) {
    res.status(500).json(err('server', e instanceof Error ? e.message : 'Не удалось сохранить файл.'));
  }
});

// Снять файл с платформы (удалить с диска + из каталога).
router.delete('/api/admin/apps/:id/:platform/file', requireAdmin, (req, res) => {
  const appId = String(req.params.id);
  const platform = String(req.params.platform);
  appFiles.removeFiles(appId, platform);
  const updated = repo.setAppDownload(appId, platform, null, null);
  res.json(updated ?? { ok: true });
});

// Публичное скачивание файла приложения (стримом с диска). Файлы — общедоступный
// софт (Happ/NekoBox/…), секретов нет; отдаём без авторизации, как страницу подписки.
router.get('/apps/file/:appId/:platform', (req, res) => {
  const app = repo.getApp(String(req.params.appId));
  const entry = app?.platforms.find((p) => p.platform === String(req.params.platform));
  if (!app || !entry?.downloadName) return res.status(404).send('');
  const full = appFiles.filePath(app.id, entry.platform, entry.downloadName);
  if (!full) return res.status(404).send('');
  appFiles.streamDownload(res, full, entry.downloadName);
});

// ── admin: умная маршрутизация ──
const ROUTING_MAX_BYTES = 8 * 1024 * 1024;
router.get('/api/admin/routing', requireAdmin, (_req, res) => {
  res.json({ files: repo.listRoutingFiles() });
});
router.get('/api/admin/routing/:name', requireAdmin, (req, res) => {
  const f = repo.getRoutingFull(String(req.params.name));
  if (!f) return res.status(404).json(err('not_found', 'Файл не найден.'));
  res.json(f);
});
router.put('/api/admin/routing/:name', requireAdmin, (req, res) => {
  const name = String(req.params.name);
  if (!repo.getRoutingRow(name)) return res.status(404).json(err('not_found', 'Файл не найден.'));
  const content = typeof req.body?.content === 'string' ? req.body.content : '';
  try {
    JSON.parse(content);
  } catch {
    return res.status(400).json(err('validation', 'Содержимое не является валидным JSON.'));
  }
  if (Buffer.byteLength(content, 'utf8') > ROUTING_MAX_BYTES)
    return res.status(413).json(err('too_large', 'Файл больше 8 МБ.'));
  const { meta, changed } = repo.saveRoutingContent(name, content);
  if (changed) repo.addLog(`Умная маршрутизация: сохранён ${name}.json (v${meta.version})`);
  res.json({ meta, changed });
});
router.put('/api/admin/routing/:name/source', requireAdmin, (req, res) => {
  const name = String(req.params.name);
  if (!repo.getRoutingRow(name)) return res.status(404).json(err('not_found', 'Файл не найден.'));
  const b = req.body ?? {};
  const patch: { mode?: 'local' | 'mirror'; sourceUrl?: string; autoSync?: boolean } = {};
  if (b.mode !== undefined) patch.mode = b.mode === 'mirror' ? 'mirror' : 'local';
  if (b.sourceUrl !== undefined) {
    const u = String(b.sourceUrl).trim().slice(0, 2048);
    if (u && !/^https?:\/\//i.test(u))
      return res.status(400).json(err('validation', 'URL должен начинаться с http:// или https://.'));
    patch.sourceUrl = u;
  }
  if (b.autoSync !== undefined) patch.autoSync = !!b.autoSync;
  res.json({ meta: repo.saveRoutingSource(name, patch) });
});
router.post('/api/admin/routing/:name/check', requireAdmin, async (req, res) => {
  const name = String(req.params.name);
  if (!repo.getRoutingRow(name)) return res.status(404).json(err('not_found', 'Файл не найден.'));
  try {
    const result = await checkMirror(name as 'upstream' | 'apps', { apply: false });
    res.json(result);
  } catch (e) {
    res.status(400).json(err('server', e instanceof Error ? e.message : 'Ошибка проверки.'));
  }
});

// ── admin: AutoRoute (Upstream собирается из многих источников) ──
const AR_ACTIONS = new Set(['vpn', 'direct', 'block']);
const AR_FORMATS = new Set(['auto', 'json', 'lst', 'txt', 'srs']);

function arSourceInput(b: any): { ok: true; value: any } | { ok: false; message: string } {
  const url = String(b?.url ?? '').trim().slice(0, 2048);
  if (!/^https?:\/\//i.test(url)) return { ok: false, message: 'URL должен начинаться с http:// или https://.' };
  const format = b?.format === undefined ? 'auto' : String(b.format);
  if (!AR_FORMATS.has(format)) return { ok: false, message: 'Неизвестный формат источника.' };
  const action = b?.action === undefined ? 'vpn' : String(b.action);
  if (!AR_ACTIONS.has(action)) return { ok: false, message: 'Неизвестное действие источника.' };
  return { ok: true, value: { title: String(b?.title ?? '').trim().slice(0, 120), url, format, action, enabled: b?.enabled !== false } };
}

router.get('/api/admin/autoroute', requireAdmin, (req, res) => {
  res.json(autoroute.getState(reqOrigin(req as never)));
});
router.post('/api/admin/autoroute/sources', requireAdmin, (req, res) => {
  const parsed = arSourceInput(req.body ?? {});
  if (!parsed.ok) return res.status(400).json(err('validation', parsed.message));
  const s = repo.addAutoRouteSource(parsed.value);
  repo.addLog(`AutoRoute: добавлен источник «${s.title || s.url}»`);
  res.json(s);
});
router.patch('/api/admin/autoroute/sources/:id', requireAdmin, (req, res) => {
  const b = req.body ?? {};
  const patch: Record<string, unknown> = {};
  if (b.title !== undefined) patch.title = String(b.title).trim().slice(0, 120);
  if (b.enabled !== undefined) patch.enabled = !!b.enabled;
  if (b.action !== undefined) {
    if (!AR_ACTIONS.has(String(b.action))) return res.status(400).json(err('validation', 'Неизвестное действие источника.'));
    patch.action = String(b.action);
  }
  if (b.format !== undefined) {
    if (!AR_FORMATS.has(String(b.format))) return res.status(400).json(err('validation', 'Неизвестный формат источника.'));
    patch.format = String(b.format);
  }
  if (b.url !== undefined) {
    const u = String(b.url).trim().slice(0, 2048);
    if (!/^https?:\/\//i.test(u)) return res.status(400).json(err('validation', 'URL должен начинаться с http:// или https://.'));
    patch.url = u;
  }
  const s = repo.updateAutoRouteSource(String(req.params.id), patch as never);
  if (!s) return res.status(404).json(err('not_found', 'Источник не найден.'));
  res.json(s);
});
router.delete('/api/admin/autoroute/sources/:id', requireAdmin, (req, res) => {
  const s = repo.getAutoRouteSource(String(req.params.id));
  if (!repo.deleteAutoRouteSource(String(req.params.id))) return res.status(404).json(err('not_found', 'Источник не найден.'));
  repo.addLog(`AutoRoute: удалён источник «${s?.title || s?.url || req.params.id}»`);
  res.json({ ok: true });
});
router.post('/api/admin/autoroute/sources/reorder', requireAdmin, (req, res) => {
  const ids = Array.isArray(req.body?.ids) ? (req.body.ids as unknown[]).map(String) : [];
  res.json({ sources: repo.reorderAutoRouteSources(ids) });
});
router.post('/api/admin/autoroute/sources/:id/check', requireAdmin, async (req, res) => {
  try {
    const r = await autoroute.refreshSource(String(req.params.id));
    res.json({ ...r, source: repo.getAutoRouteSource(String(req.params.id)) });
  } catch (e) {
    res.status(400).json(err('server', e instanceof Error ? e.message : 'Ошибка проверки.'));
  }
});
router.post('/api/admin/autoroute/build', requireAdmin, async (req, res) => {
  try {
    // refresh=false — пересобрать из уже скачанного (мгновенно, например после
    // смены приоритетов); по умолчанию сначала обновляем источники.
    const result = req.body?.refresh === false ? autoroute.buildDataset() : await autoroute.refreshAllAndBuild();
    res.json(result);
  } catch (e) {
    res.status(400).json(err('server', e instanceof Error ? e.message : 'Ошибка сборки.'));
  }
});
router.post('/api/admin/autoroute/rollback', requireAdmin, (req, res) => {
  const version = Number(req.body?.version);
  if (!Number.isInteger(version) || version <= 0) return res.status(400).json(err('validation', 'Неверная версия.'));
  const r = autoroute.rollbackTo(autoroute.DATASET, version);
  if (!r.ok) return res.status(404).json(err('not_found', r.reason));
  res.json(r);
});
// Поиск по опубликованной сборке: откуда пришло правило, какое действие, приоритет.
router.get('/api/admin/autoroute/search', requireAdmin, (req, res) => {
  const q = String(req.query.q ?? '').slice(0, 253);
  res.json({ query: q, hits: autoroute.searchRules(q) });
});

// ── admin: резервная маршрутизация (внешние резервные подписки) ──
// Общий пул администратора (owner=NULL) виден и управляется здесь; личные
// резервные подписки пользователей показываем справочно (для их учёта расхода).
router.get('/api/admin/backup', requireAdmin, (_req, res) => {
  res.json({ shared: backupRepo.listBackupSubscriptions(null), personal: backupRepo.listBackupSubscriptions().filter((s) => s.ownerUserId) });
});

router.get('/api/admin/backup/:id/servers', requireAdmin, (req, res) => {
  const sub = backupRepo.getBackupSubscription(req.params.id!);
  if (!sub) return res.status(404).json(err('not_found', 'Резервная подписка не найдена.'));
  res.json({ subscription: sub, servers: backupRepo.listBackupServers(sub.id), usage: backupRepo.backupTrafficBySub(sub.id) });
});

router.post('/api/admin/backup', requireAdmin, (req, res) => {
  const b = req.body ?? {};
  const url = String(b.url ?? '').trim();
  if (!/^https?:\/\//i.test(url)) return res.status(400).json(err('bad_url', 'Ссылка должна начинаться с http:// или https://'));
  const sub = backupRepo.insertBackupSubscription({
    ownerUserId: null, // общий пул админа
    title: String(b.title ?? '').slice(0, 200),
    url,
    userAgent: b.userAgent ? String(b.userAgent).slice(0, 200) : null,
    hwid: b.hwid ? String(b.hwid).slice(0, 200) : null,
    enabled: b.enabled !== false,
    kind: reserveKindOf(b.kind),
    sort: Number.isFinite(Number(b.sort)) ? Math.trunc(Number(b.sort)) : 0,
    availableFor: b.availableFor === 'priority' ? 'priority' : 'all',
    limitGb: b.limitGb == null || b.limitGb === '' ? null : Math.max(0, Number(b.limitGb)) || null,
  });
  repo.addLog(`Резервная подписка добавлена: ${sub.title || sub.url}`);
  // Первый фетч сразу, чтобы админ увидел серверы и статистику без ожидания цикла.
  void refreshBackup(sub.id).catch(() => {});
  res.json(sub);
});

router.patch('/api/admin/backup/:id', requireAdmin, (req, res) => {
  const cur = backupRepo.getBackupSubscription(req.params.id!);
  if (!cur) return res.status(404).json(err('not_found', 'Резервная подписка не найдена.'));
  const b = req.body ?? {};
  const fields: Record<string, unknown> = {};
  if (b.title !== undefined) fields.title = String(b.title).slice(0, 200);
  if (b.url !== undefined) {
    const url = String(b.url).trim();
    if (!/^https?:\/\//i.test(url)) return res.status(400).json(err('bad_url', 'Ссылка должна начинаться с http:// или https://'));
    fields.url = url;
    fields.etag = null; // URL сменился — прежние условные заголовки недействительны
    fields.last_modified = null;
  }
  if (b.userAgent !== undefined) fields.user_agent = b.userAgent ? String(b.userAgent).slice(0, 200) : null;
  if (b.hwid !== undefined) fields.hwid = b.hwid ? String(b.hwid).slice(0, 200) : null;
  if (b.enabled !== undefined) fields.enabled = b.enabled ? 1 : 0;
  if (b.kind !== undefined) fields.kind = reserveKindOf(b.kind);
  if (b.sort !== undefined) fields.sort = Math.trunc(Number(b.sort)) || 0;
  if (b.availableFor !== undefined) fields.available_for = b.availableFor === 'priority' ? 'priority' : 'all';
  if (b.limitGb !== undefined) fields.limit_gb = b.limitGb == null || b.limitGb === '' ? null : Math.max(0, Number(b.limitGb)) || null;
  const updated = backupRepo.updateBackupSubscription(cur.id, fields);
  res.json(updated);
});

router.post('/api/admin/backup/:id/refresh', requireAdmin, async (req, res) => {
  const cur = backupRepo.getBackupSubscription(req.params.id!);
  if (!cur) return res.status(404).json(err('not_found', 'Резервная подписка не найдена.'));
  // Express 4 не ловит reject из async-обработчика: без try/catch отказ внутри
  // refreshBackup (обрыв чтения тела, throw в парсере) не отправил бы ответ вовсе —
  // запрос админа висел бы до таймаута. Ошибка фетча и так пишется в last_error.
  try {
    await refreshBackup(cur.id);
  } catch (e) {
    return res.status(502).json(err('server', e instanceof Error ? e.message : 'Не удалось обновить резервную подписку.'));
  }
  res.json(backupRepo.getBackupSubscription(cur.id));
});

router.delete('/api/admin/backup/:id', requireAdmin, (req, res) => {
  const cur = backupRepo.getBackupSubscription(req.params.id!);
  if (!cur) return res.status(404).json(err('not_found', 'Резервная подписка не найдена.'));
  backupRepo.deleteBackupSubscription(cur.id);
  repo.addLog(`Резервная подписка удалена: ${cur.title || cur.url}`);
  res.json({ ok: true });
});

// ── admin: канал обновлений NoVPN Desktop ──
router.get('/api/admin/desktop', requireAdmin, (_req, res) => {
  res.json({ current: currentManifest(), config: getDesktopConfig(), versions: listVersions() });
});
router.put('/api/admin/desktop/config', requireAdmin, async (req, res) => {
  const b = req.body ?? {};
  const patch: Partial<DesktopChannelConfig> = {};
  if (b.mode !== undefined) patch.mode = b.mode === 'pin' || b.mode === 'manual' ? b.mode : 'auto';
  if (b.pinnedVersion !== undefined) patch.pinnedVersion = b.pinnedVersion ? String(b.pinnedVersion) : null;
  const cfg = setDesktopConfig(patch);
  // Применяем сразу: pin → выложить из архива, auto → подтянуть свежую версию.
  let applied: Awaited<ReturnType<typeof mirrorCheck>>;
  try {
    applied = await mirrorCheck({ force: true });
  } catch (e) {
    applied = { ok: false, action: 'error', error: e instanceof Error ? e.message : 'ошибка' };
  }
  res.json({ config: cfg, applied, current: currentManifest(), versions: listVersions() });
});
// Загрузка релиза разработчиком: тело = сырой zip (application/zip|octet-stream).
router.post('/api/admin/desktop/upload', requireAdmin, express.raw({ type: () => true, limit: 210 * 1024 * 1024 }), (req, res) => {
  const buf = req.body as unknown;
  if (!Buffer.isBuffer(buf) || buf.length === 0) return res.status(400).json(err('validation', 'Пустое тело загрузки.'));
  const r = acceptUpload(buf);
  if (!r.ok) return res.status(400).json(err('validation', r.error ?? 'Не удалось принять релиз.'));
  repo.addLog(`NoVPN Desktop: загружен релиз ${r.version} через админку`);
  res.json({ ok: true, version: r.version, current: currentManifest(), versions: listVersions() });
});
router.post('/api/admin/desktop/check', requireAdmin, async (_req, res) => {
  try {
    res.json(await mirrorCheck({ force: true }));
  } catch (e) {
    res.status(400).json(err('server', e instanceof Error ? e.message : 'Ошибка проверки.'));
  }
});

// ── admin: settings ──
router.put('/api/admin/settings', requireAdmin, (req, res) => {
  // Мержим поверх текущих: частичное тело не должно обнулять несвязанные поля
  // (раньше сохранялось body как есть — полная перезапись). Плюс лёгкая нормализация
  // числовых (>=0) и списочных полей, чтобы битый ввод не портил конфиг (#19).
  const patch = (req.body ?? {}) as Partial<AppSettings>;
  const cur = repo.getSettings();
  const next: AppSettings = { ...cur, ...patch };
  const clamp = (v: unknown, d: number) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.floor(v) : d);
  next.codeAttempts = clamp(next.codeAttempts, cur.codeAttempts ?? 5);
  next.codeCooldownMin = clamp(next.codeCooldownMin, cur.codeCooldownMin ?? 15);
  next.inactiveDisableDays = clamp(next.inactiveDisableDays, cur.inactiveDisableDays ?? 0);
  next.codeLoginDays = clamp(next.codeLoginDays, cur.codeLoginDays ?? 15);
  next.inactiveDeleteDays = clamp(next.inactiveDeleteDays, cur.inactiveDeleteDays ?? INACTIVE_DELETE_DAYS_DEFAULT);
  // Короткий срок — почти наверняка опечатка, а цена ей — удалённые люди.
  if (next.inactiveDeleteDays > 0 && next.inactiveDeleteDays < 30)
    return res.status(400).json(err('validation', 'Автоудаление людей: не меньше 30 дней (0 — не удалять).'));
  next.contactUrl = String(next.contactUrl ?? '').trim().slice(0, 300);
  if (next.contactUrl && !parseContact(next.contactUrl))
    return res.status(400).json(err('validation', 'Контакт администратора: укажите ссылку, @ник в Telegram или адрес почты.'));
  next.botFeedback = next.botFeedback === true;
  if (next.whitelistDomains != null && !Array.isArray(next.whitelistDomains)) next.whitelistDomains = cur.whitelistDomains;
  if (typeof next.brandName === 'string') next.brandName = next.brandName.slice(0, 64).trim();
  if (typeof next.updateHookUrl === 'string') next.updateHookUrl = next.updateHookUrl.trim().slice(0, 500);
  if (typeof next.updateHookToken === 'string') next.updateHookToken = next.updateHookToken.trim().slice(0, 200);
  next.lanAccess = next.lanAccess === true;
  next.xrayWhitelist = next.xrayWhitelist !== false;
  next.thirdPartySmartOnly = next.thirdPartySmartOnly !== false;
  next.ruGuard = next.ruGuard === true;
  const saved = repo.saveSettings(next);
  // Выключатель живёт на серверах: применяем в фоне (каждый сервер — до минуты),
  // итог по каждому — в журнале, сбой — в ошибках фоновых задач.
  if (next.ruGuard !== (cur.ruGuard === true)) {
    repo.addLog(`Российские сервисы мимо серверов: ${next.ruGuard ? 'включено' : 'выключено'} — применяем на серверах`);
    void applyRuGuardAll().catch(() => {});
  }
  res.json(saved);
});

// ── admin: графики истории + здоровье/аптайм серверов ──
router.get('/api/admin/stats', requireAdmin, (req, res) => {
  const days = Math.min(90, Math.max(1, Number(req.query.days) || 7));
  res.json({ days, series: repo.getStatsSeries(days * 86400000) });
});

// Расход с разбивкой «кто израсходовал»: общий график показывает только сумму, а по
// аномальному часу/дню нужно видеть конкретных людей и их конфиги. from/to — час
// (YYYY-MM-DDTHH) или день (YYYY-MM-DD, раскрывается в T00..T23), включительно;
// by — как группировать ряд (по часам или по дням); можно ограничить одним сервером.
router.get('/api/admin/traffic', requireAdmin, (req, res) => {
  const key = (v: unknown, edge: 'from' | 'to'): string | null => {
    const s = String(v ?? '').trim();
    if (/^\d{4}-\d{2}-\d{2}T\d{2}$/.test(s)) return s;
    if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return `${s}T${edge === 'from' ? '00' : '23'}`;
    return null;
  };
  const to = key(req.query.to, 'to') ?? new Date().toISOString().slice(0, 13);
  const from = key(req.query.from, 'from') ?? `${new Date(Date.now() - 29 * 86400000).toISOString().slice(0, 10)}T00`;
  const by: repo.TrafficBy = String(req.query.by ?? '') === 'hour' ? 'hour' : 'day';
  const serverId = String(req.query.serverId ?? '').trim() || null;
  // Сервер должен существовать — иначе молча вернули бы пустоту как «нет расхода».
  if (serverId && !repo.getServer(serverId)) return res.status(404).json(err('not_found', 'Сервер не найден.'));
  res.json({
    from,
    to,
    by,
    serverId,
    since: repo.getTrafficSince(), // с какого часа вообще копятся подробности
    keepDays: 30,
    series: repo.getTrafficSeries(from, to, serverId, by),
    who: repo.getTrafficWho(from, to, serverId),
  });
});
router.get('/api/admin/health', requireAdmin, (req, res) => {
  // Последняя нагрузка по каждому серверу — чтобы «здоровье» отвечало не только
  // «работает или нет», но и «что с ним сейчас»; плюс средняя и пиковая за
  // выбранный период (24 ч / неделя / месяц — просьба владельца 26.12.2026:
  // мгновенное «сейчас» и пик мало говорят, нужна средняя).
  const hours = Math.min(24 * 30, Math.max(1, Number(req.query.hours) || 24));
  const latest = repo.getLatestServerMetrics();
  const servers = repo.listServers().map((s) => {
    const online = s.agent === 'online';
    const u24 = repo.serverUptime(s.id, 86400000, online);
    const u7 = repo.serverUptime(s.id, 7 * 86400000, online);
    const m = latest[s.id] ?? null;
    return {
      id: s.id, name: s.name, country: s.country ?? null, online, lastSyncAt: s.lastSyncAt ?? null, endpointOk: s.endpointOk,
      uptime24h: Math.round(u24.uptimePct * 10) / 10, uptime7d: Math.round(u7.uptimePct * 10) / 10,
      lastChangeAt: u24.lastChangeAt,
      load: m
        ? {
            at: m.at,
            cpuPct: Math.round(m.cpuPct * 10) / 10,
            memUsed: m.memUsed, memTotal: m.memTotal,
            diskUsed: m.diskUsed, diskTotal: m.diskTotal,
            uptimeSec: m.uptimeSec,
            // Сеть сейчас + средняя и пик за период — видно и обычную нагрузку,
            // и доходят ли всплески до потолка канала.
            ...(() => {
              const now = repo.getServerNetNow(s.id);
              const sum = repo.getServerLoadSummary(s.id, hours * 3600000);
              return {
                net: { rxBps: now.rxBps, txBps: now.txBps, avgRxBps: sum.avgRxBps, avgTxBps: sum.avgTxBps, peakRxBps: sum.peakRxBps, peakTxBps: sum.peakTxBps },
                period: { hours, samples: sum.samples, cpuAvg: sum.cpuAvg, cpuPeak: sum.cpuPeak, memAvgPct: sum.memAvgPct },
              };
            })(),
          }
        : null,
    };
  });
  res.json({ hours, servers });
});

// Ряд нагрузки одного сервера (графики CPU/ОЗУ/диск/сеть). Скорость сети считаем
// здесь: в базе лежат накопительные счётчики интерфейсов, клиенту нужна скорость.
/** Сжать ряд снимков до `max` корзин: ЦП и ОЗУ — средние, счётчики сети и диск — последние
 *  в корзине (скорость считается по разнице счётчиков и от сжатия не искажается). */
export function thinMetrics(rows: repo.ServerMetricSample[], max: number): repo.ServerMetricSample[] {
  if (rows.length <= max) return rows;
  const size = Math.ceil(rows.length / max);
  const out: repo.ServerMetricSample[] = [];
  for (let i = 0; i < rows.length; i += size) {
    const part = rows.slice(i, i + size);
    const avg = (f: (r: repo.ServerMetricSample) => number) => part.reduce((a, r) => a + f(r), 0) / part.length;
    out.push({ ...part[part.length - 1]!, cpuPct: avg((r) => r.cpuPct), memUsed: Math.round(avg((r) => r.memUsed)) });
  }
  return out;
}
router.get('/api/admin/servers/:id/metrics', requireAdmin, (req, res) => {
  const s = repo.getServer(String(req.params.id ?? ''));
  if (!s) return res.status(404).json(err('not_found', 'Сервер не найден.'));
  const hours = Math.min(24 * 30, Math.max(1, Number(req.query.hours) || 24));
  // Снимок раз в минуту: за месяц их ~43 тысячи — на график хватает полутора тысяч корзин.
  const rows = thinMetrics(repo.getServerMetrics(s.id, hours * 3600000), 1500);
  const series = rows.map((r, i) => {
    const prev = i > 0 ? rows[i - 1]! : null;
    const dt = prev ? (new Date(r.at).getTime() - new Date(prev.at).getTime()) / 1000 : 0;
    // Счётчик мог обнулиться (перезагрузка) — отрицательную дельту не показываем.
    const rate = (cur: number, was: number) => (dt > 0 && cur >= was ? Math.round((cur - was) / dt) : 0);
    return {
      at: r.at,
      cpuPct: Math.round(r.cpuPct * 10) / 10,
      memUsed: r.memUsed, memTotal: r.memTotal,
      diskUsed: r.diskUsed, diskTotal: r.diskTotal,
      uptimeSec: r.uptimeSec,
      netRxBps: prev ? rate(r.netRx, prev.netRx) : 0,
      netTxBps: prev ? rate(r.netTx, prev.netTx) : 0,
    };
  });
  // Средняя и пик за весь период — считаем по всем снимкам, а не по сжатым корзинам графика.
  res.json({ serverId: s.id, name: s.name, hours, series, summary: repo.getServerLoadSummary(s.id, hours * 3600000) });
});

// ── admin: обновление самой панели (только вручную) ──
// Панель — Docker-образ, который CI собирает из GitHub, поэтому «подменить себя»
// нельзя: проверяем версию на GitHub, а по кнопке дёргаем хук пересборки.
router.get('/api/admin/panel/update', requireAdmin, async (_req, res) => {
  try {
    res.json(await checkPanelUpdate());
  } catch (e) {
    res.status(400).json(err('server', e instanceof Error ? e.message : 'Не удалось проверить обновление.'));
  }
});
router.post('/api/admin/panel/update', requireAdmin, async (_req, res) => {
  try {
    const r = await triggerPanelUpdate();
    // Ответ уходит ДО перезапуска: пересборка идёт на стороне CI, панель погаснет позже.
    res.json({ ...r, version: panelVersion() });
  } catch (e) {
    res.status(400).json(err('server', e instanceof Error ? e.message : 'Не удалось запустить обновление.'));
  }
});

// ── admin: бэкап базы ──
// Скачать зашифрованный паролем бэкап. Файл самодостаточен: восстанавливается
// на новой панели с любым ENCRYPTION_KEY.
router.post('/api/admin/backup/export', requireAdmin, (req, res) => {
  try {
    const password = String(req.body?.password ?? '');
    const buf = createBackup(password);
    const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-');
    res.setHeader('Content-Type', 'application/octet-stream');
    res.setHeader('Content-Disposition', `attachment; filename="novpn-backup-${stamp}.novpnbak"`);
    repo.addLog('Скачан бэкап базы');
    res.send(buf);
  } catch (e) {
    res.status(400).json(err('validation', e instanceof Error ? e.message : 'Не удалось создать бэкап.'));
  }
});

// Восстановить базу из бэкапа. Файл приходит как base64 в JSON (чтобы не тащить
// multipart). После успеха панель перезапускается и поднимается уже с новой базой.
router.post('/api/admin/backup/restore', requireAdmin, (req, res) => {
  try {
    const password = String(req.body?.password ?? '');
    const b64 = String(req.body?.file ?? '');
    if (!b64) return res.status(400).json(err('validation', 'Файл не передан.'));
    const buf = Buffer.from(b64, 'base64');
    const { sqlite, encKey } = decryptBackup(buf, password);
    const { users } = restoreBackup(sqlite, encKey);
    repo.addLog(`Восстановление из бэкапа (${users} пользователей) — перезапуск`);
    res.json({ ok: true, users });
    // Даём ответу уйти и перезапускаемся: db.ts подхватит .pending-restore.
    setTimeout(() => process.exit(0), 400);
  } catch (e) {
    res.status(400).json(err('validation', e instanceof Error ? e.message : 'Не удалось восстановить.'));
  }
});
