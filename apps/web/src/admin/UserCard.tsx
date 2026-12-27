// A5 — Карточка пользователя. Единый профиль (как при создании), код, срок,
// выпуск конфигов, устройства, история.

import { useState } from 'react';
import type { Device, GroupRules, IssueDeviceResult, Protocol, ProxyType, Server, SubClient, User } from '@novpn/shared';
import { GROUP_RULE_LABELS, PROTOCOL_LABELS, effectiveGroupRules, groupDiff, hasGroupRules } from '@novpn/shared';
import { useApp } from '../store/AppStore';
import { api } from '../api';
import { CategoryPicker, Chip, ConfigBox, Dot, EmptyState, Field, Panel, Pill, ProgressBar, ScreenHeader, Toggle } from '../components/ui';
import { CleanupDialog, RenameDialog, isInactive } from '../components/DeviceDialogs';
import { Qr } from '../components/Qr';
import { dateShort, daysLeft, gb, rel, DAY_MS } from '../lib/format';
import { countActiveDevices, devStatusOf, serverAgentView, statusOf } from '../lib/status';
import { copyText, downloadText } from '../lib/clipboard';
import { publicBase } from '../lib/urls';
import { AppDevicesList } from '../components/AppDevices';

const CATEGORIES = ['Общие', 'Семья', 'Друзья', 'Работа', 'Админ'] as const;
const digits = (s: string) => s.replace(/\D+/g, '');
const posInt = (s: string): number | null => {
  const n = parseInt(s, 10);
  return Number.isFinite(n) && n > 0 ? n : null;
};
const posNum = (s: string): number | null => {
  const n = parseFloat(s.replace(',', '.'));
  return Number.isFinite(n) && n > 0 ? n : null;
};
/** Дата+время записи диагностики (моно, компактно): «11 сент., 14:30». */
const diagTime = (iso: string): string =>
  new Date(iso)
    .toLocaleString('ru-RU', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })
    .replace(/\s*г\.?/, '');

type DiagEntry = { at: string; kind: string; text: string; receivedAt: string };

/** Какие VPN-протоколы реально установлены хотя бы на одном из выбранных серверов. */
function installedOn(servers: Server[], ids: string[]): Protocol[] {
  const set = new Set<Protocol>();
  for (const s of servers) if (ids.includes(s.id)) for (const p of s.protocols) set.add(p);
  return [...set];
}

export function UserCard() {
  const { data, nav, goAdmin } = useApp();
  if (!data) return null;

  const user = data.users.find((u) => u.id === nav.params.userId);
  if (!user) {
    return (
      <EmptyState
        title="Пользователь не найден"
        text="Возможно, он был удалён."
        action={
          <button className="btn btn-primary" onClick={() => goAdmin('users')}>
            К списку
          </button>
        }
      />
    );
  }

  return <UserCardInner key={user.id} user={user} />;
}

function StatCard({ label, value, sub }: { label: string; value: string; sub?: string }) {
  return (
    <div className="card">
      <div className="eyebrow" style={{ marginBottom: 6 }}>
        {label}
      </div>
      <div className="mono" style={{ fontSize: 18, fontWeight: 700, wordBreak: 'break-word' }}>
        {value}
      </div>
      {sub ? (
        <div className="small muted" style={{ marginTop: 4 }}>
          {sub}
        </div>
      ) : null}
    </div>
  );
}

type DlMode = '1' | '10' | 'unlim' | 'custom';
type TrafMode = 'unlim' | 'custom';

function UserCardInner({ user }: { user: User }) {
  const {
    data, isMobile, goAdmin, showToast, showConfirm,
    updateUser, extendUser, setUserActive, reissueCode, setCode, reissueLink, rotateUserSubscription, setCodeLogin, deleteUser,
    reissueDevice, revokeDevice, issueDevice, renameDevice, cleanupDevices,
  } = useApp();
  // Ввод своего кода (6 цифр). null — форма скрыта.
  const [codeEdit, setCodeEdit] = useState<string | null>(null);
  const saveCustomCode = async () => {
    const c = (codeEdit ?? '').trim();
    if (!/^\d{6}$/.test(c)) return showToast('Код — 6 цифр.');
    try {
      await setCode(user.id, c);
      setCodeEdit(null);
      showToast('Код задан');
    } catch (e) {
      showToast(e instanceof Error ? e.message : 'Не удалось задать код');
    }
  };

  const servers = data?.servers ?? [];

  // ── Профиль (единая форма как при создании) ──
  const [name, setName] = useState(user.name);
  const [category, setCategory] = useState<string>(user.category ?? 'Общие');
  const [comment, setComment] = useState(user.comment);
  const [tagsRaw, setTagsRaw] = useState(user.tags.join(', '));

  const [dlMode, setDlMode] = useState<DlMode>(
    user.deviceLimit == null ? 'unlim' : user.deviceLimit === 1 ? '1' : user.deviceLimit === 10 ? '10' : 'custom',
  );
  const [dlCustom, setDlCustom] = useState(user.deviceLimit && ![1, 10].includes(user.deviceLimit) ? String(user.deviceLimit) : '3');
  const [trafMode, setTrafMode] = useState<TrafMode>(user.trafficLimitGb == null ? 'unlim' : 'custom');
  const [trafCustom, setTrafCustom] = useState(user.trafficLimitGb == null ? '' : String(user.trafficLimitGb));
  // Как считается лимит: за всё время или за календарный месяц (сбрасывается 1-го числа).
  const [resetPolicy, setResetPolicy] = useState<User['resetPolicy']>(user.resetPolicy);

  const [allowedServers, setAllowedServers] = useState<string[]>([...user.allowedServers]);
  const [protocols, setProtocols] = useState<Protocol[]>([...user.allowedProtocols]);
  const [proxies, setProxies] = useState<ProxyType[]>([...(user.allowedProxies ?? [])]);
  // Приоритетный доступ — привилегия к общему резервному пулу NoVPN. Сохраняется
  // тем же «Сохранить профиль», что и остальные поля.
  const [priorityAccess, setPriorityAccess] = useState(user.priorityAccess);
  // «Полный доступ (без защиты)»: сервер не режет человеку российское, полный профиль —
  // в любом приложении. Применяется на серверах в фоне после сохранения.
  const [fullAccess, setFullAccess] = useState(user.fullAccess === true);
  // «Только приложение NoVPN»: без Amnezia и прокси, чужим приложениям — только сообщение.
  const [appOnly, setAppOnly] = useState(user.appOnly === true);
  const [savingProfile, setSavingProfile] = useState(false);
  // Правила группы человека (если у группы они есть) — для подстановки и пометки отличий.
  const groupRulesOf = (name: string): GroupRules | null => {
    const g = (data?.groups ?? []).find((x) => x.name === name);
    return g && hasGroupRules(g.rules) ? g.rules : null;
  };
  /** Подставить правила группы в форму (сохраняет админ сам — кнопкой «Сохранить профиль»). */
  const fillFromRules = (raw: GroupRules) => {
    const r = effectiveGroupRules(raw);
    if (r.allowedServers) setAllowedServers([...r.allowedServers]);
    if (r.allowedProtocols) setProtocols([...r.allowedProtocols]);
    if (r.allowedProxies) setProxies([...r.allowedProxies]);
    if (r.priorityAccess !== undefined) setPriorityAccess(r.priorityAccess);
    if (r.fullAccess !== undefined) setFullAccess(r.fullAccess);
    if (r.appOnly !== undefined) setAppOnly(r.appOnly);
    if (r.deviceLimit !== undefined) {
      const v = r.deviceLimit;
      setDlMode(v == null ? 'unlim' : v === 1 ? '1' : v === 10 ? '10' : 'custom');
      if (v != null && v !== 1 && v !== 10) setDlCustom(String(v));
    }
    if (r.trafficLimitGb !== undefined) {
      setTrafMode(r.trafficLimitGb == null ? 'unlim' : 'custom');
      setTrafCustom(r.trafficLimitGb == null ? '' : String(r.trafficLimitGb));
    }
    if (r.resetPolicy) setResetPolicy(r.resetPolicy);
  };

  // ── Личная ссылка ──
  // Домен берём из настроек, а если не задан — из адресной строки, чтобы
  // ссылка была рабочей сразу, без похода в настройки.
  const accessLink = user.accessToken
    ? `${publicBase(data?.settings.domain)}/k/${user.accessToken}`
    : 'ссылка не выдана';
  const codeLoginActive = !!user.codeLoginUntil && new Date(user.codeLoginUntil) > new Date();
  const reissueLinkFor = () =>
    showConfirm({
      title: 'Выдать новую ссылку?',
      text: `Старая ссылка «${user.name}» сразу перестанет работать. Новую нужно будет отправить человеку заново.`,
      confirmLabel: 'Выдать новую',
      onConfirm: async () => {
        await reissueLink(user.id);
        showToast('Ссылка перевыпущена');
      },
    });
  // Перевыпуск подписки целиком: человек поделился подпиской/ссылкой и хочет отозвать.
  const rotateSubFor = () =>
    showConfirm({
      title: 'Перевыпустить подписку?',
      text:
        `У «${user.name}» перестанут работать адрес подписки, личная ссылка, ключи Xray и прокси — ` +
        'у всех, кому их передавали; чужие входы в кабинет завершатся. На серверах Xray на секунду ' +
        'перезапустится. Новую личную ссылку нужно отправить человеку' +
        (user.telegram ? ' (Telegram привязан — она придёт туда сама).' : '.'),
      confirmLabel: 'Перевыпустить',
      danger: true,
      onConfirm: async () => {
        const r = await rotateUserSubscription(user.id);
        const parts = [`ключей Xray: ${r.rotated}`];
        if (r.proxiesRotated) parts.push(`прокси: ${r.proxiesRotated}`);
        let msg = `Подписка перевыпущена (${parts.join(', ')})`;
        if (r.failedServers.length) msg += `. Не ответили: ${r.failedServers.join(', ')} — старые ключи там снимутся автоматически`;
        if (r.telegramNotified) msg += '. Новая ссылка отправлена в Telegram';
        showToast(msg);
      },
    });
  // Бессрочный код: срок 2999 год — так помечает панель тех, кому код нужен постоянно.
  const codeLoginForever = codeLoginActive && new Date(user.codeLoginUntil!).getFullYear() >= 2999;
  const toggleCodeLogin = async (on: boolean, forever = false) => {
    try {
      await setCodeLogin(user.id, on, forever);
      showToast(!on ? 'Вход по коду выключен' : forever ? 'Вход по коду включён бессрочно' : 'Вход по коду включён');
    } catch (e) {
      showToast(e instanceof Error ? e.message : 'Не удалось изменить');
    }
  };

  // ── Срок ──
  const [extendDays, setExtendDays] = useState('');

  // ── Выпуск конфига ──
  const [issueOpen, setIssueOpen] = useState(false);
  const [issServerPick, setIssServer] = useState<string>(user.allowedServers[0] ?? '');
  // Выбор действует, пока сервер разрешён человеку. Разрешённые серверы поменяли (A → B) —
  // в списке остаётся только B, а в состоянии лежал A: выпуск падал с «Сервер недоступен
  // для этого пользователя», и при единственном варианте onChange не мог это исправить.
  const issServer = user.allowedServers.includes(issServerPick) ? issServerPick : (user.allowedServers[0] ?? '');
  const issuableFor = (sid: string): Protocol[] => {
    const inst = servers.find((s) => s.id === sid)?.protocols ?? [];
    return (['xray', 'amneziawg'] as Protocol[]).filter((p) => inst.includes(p) && user.allowedProtocols.includes(p as User['allowedProtocols'][number]));
  };
  const [issProto, setIssProto] = useState<Protocol>(() => issuableFor(user.allowedServers[0] ?? '')[0] ?? 'xray');
  const [issName, setIssName] = useState('');
  const [issuing, setIssuing] = useState(false);
  const [issued, setIssued] = useState<IssueDeviceResult | null>(null);
  const [issErr, setIssErr] = useState<string | null>(null);
  const [cleanupOpen, setCleanupOpen] = useState(false);
  const [renameTarget, setRenameTarget] = useState<Device | null>(null);

  // ── Диагностика подключения (ленивая загрузка при раскрытии) ──
  const [diagOpen, setDiagOpen] = useState(false);
  const [diagEntries, setDiagEntries] = useState<DiagEntry[] | null>(null);
  const [diagLoading, setDiagLoading] = useState(false);
  const [diagErr, setDiagErr] = useState<string | null>(null);
  // ── Приложения, которые забирают подписку (ленивая загрузка) ──
  const [clientsOpen, setClientsOpen] = useState(false);
  const [clients, setClients] = useState<SubClient[] | null>(null);
  const [clientsLoading, setClientsLoading] = useState(false);
  const [clientsErr, setClientsErr] = useState<string | null>(null);
  async function loadClients() {
    setClientsLoading(true);
    setClientsErr(null);
    try {
      setClients((await api.getUserClients(user.id)).clients);
    } catch (e) {
      setClientsErr(e instanceof Error ? e.message : 'Не удалось загрузить');
    } finally {
      setClientsLoading(false);
    }
  }
  async function loadDiag() {
    setDiagLoading(true);
    setDiagErr(null);
    try {
      const r = await api.getUserDiag(user.id);
      setDiagEntries(r.entries);
    } catch (e) {
      setDiagErr(e instanceof Error ? e.message : 'Не удалось загрузить диагностику');
    } finally {
      setDiagLoading(false);
    }
  }

  if (!data) return null;

  // Лимит устройств общий (1.7.17): приложения по подписке + конфиги AmneziaWG. Пока
  // сервер не прислал devicesUsed (старая панель) — по-старому, только AmneziaWG.
  const devicesUsed = user.devicesUsed ?? countActiveDevices(user.id, data.devices, 'amneziawg');
  const userDevices = data.devices.filter((d) => d.userId === user.id);
  const inactiveDevices = userDevices.filter((d) => isInactive(d));
  const history = data.history[user.id] ?? [];
  const usagePct = user.trafficLimitGb ? Math.min(100, (user.trafficUsedGb / user.trafficLimitGb) * 100) : 0;
  const installed = installedOn(servers, allowedServers);

  // VPN-протоколы к показу: только установленные на доступных серверах.
  const protocolOptions: Array<{ key: Protocol; label: string }> = (['xray', 'amneziawg'] as Protocol[])
    .filter((p) => installed.includes(p))
    .map((p) => ({ key: p, label: p === 'xray' ? 'Xray' : 'Amnezia' }));
  // Прокси к показу: установленные на доступных серверах.
  const proxyOptions: Array<{ key: ProxyType; label: string }> = (['http', 'socks5', 'https'] as ProxyType[])
    .filter((p) => installed.includes(p))
    .map((p) => ({ key: p, label: p === 'http' ? 'HTTP' : p === 'https' ? 'HTTPS' : 'SOCKS5' }));
  function toggleProxy(p: ProxyType) {
    setProxies((prev) => (prev.includes(p) ? prev.filter((x) => x !== p) : [...prev, p]));
  }

  let expLine: string;
  if (!user.expiresAt) expLine = 'Бессрочно';
  else if (new Date(user.expiresAt).getTime() < Date.now()) expLine = `Срок истёк ${dateShort(user.expiresAt)}`;
  else expLine = `Осталось ${daysLeft(user.expiresAt) ?? 0} дн · до ${dateShort(user.expiresAt)}`;

  const myRules = groupRulesOf(user.category ?? '');
  const myDiff = myRules ? groupDiff(user, myRules) : [];
  const groupNote = !myRules ? (
    'можно выбрать из списка или задать свою; правила группы — в разделе «Группы»'
  ) : myDiff.length ? (
    <span>
      <span style={{ color: 'var(--amber-fg)' }}>отличается от группы: {myDiff.map((k) => GROUP_RULE_LABELS[k]).join(', ')}</span>{' '}
      <button type="button" className="btn btn-outline btn-sm" style={{ padding: '2px 8px', marginLeft: 4 }} onClick={() => { fillFromRules(myRules); showToast('Подставлены правила группы — сохраните профиль'); }}>
        Как в группе
      </button>
    </span>
  ) : (
    'как в группе'
  );
  const issuable = issuableFor(issServer);
  const effIssProto = issuable.includes(issProto) ? issProto : issuable[0];

  function toggleServer(id: string) {
    setAllowedServers((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]));
  }
  function changeCategory(v: string) {
    setCategory(v);
    if (v !== 'Админ') setProtocols((prev) => prev.filter((p) => p === 'xray' || p === 'amneziawg'));
    // Перевели в группу с правилами — сразу подставляем их (сохранить — «Сохранить профиль»).
    const rules = v !== (user.category ?? '') ? groupRulesOf(v) : null;
    if (rules) {
      fillFromRules(rules);
      showToast(`Подставлены правила группы «${v}» — проверьте и сохраните профиль`);
    }
  }
  function toggleProtocol(p: Protocol) {
    setProtocols((prev) => (prev.includes(p) ? prev.filter((x) => x !== p) : [...prev, p]));
  }

  async function saveProfile() {
    if (allowedServers.length === 0) {
      showToast('Выберите хотя бы один сервер');
      return;
    }
    const eff = appOnly ? (['xray'] as Protocol[]) : protocols.filter((p) => (p === 'xray' || p === 'amneziawg') && installed.includes(p));
    const effProxies = appOnly ? [] : proxies.filter((p) => installed.includes(p));
    if (eff.length === 0 && effProxies.length === 0) {
      showToast('Выберите хотя бы один установленный протокол или прокси');
      return;
    }
    const deviceLimit = dlMode === '1' ? 1 : dlMode === '10' ? 10 : dlMode === 'unlim' ? null : posInt(dlCustom);
    const trafficLimitGb = trafMode === 'unlim' ? null : posNum(trafCustom);
    // «Своё» с пустым полем или нулём давало null — то есть БЕЗ ЛИМИТА, с сообщением об
    // успехе: админ хотел ограничить, а снял ограничение. Просим ввести число.
    if (dlMode !== '1' && dlMode !== '10' && dlMode !== 'unlim' && deviceLimit == null) {
      showToast('Укажите лимит устройств числом или выберите «Без лимита»');
      return;
    }
    if (trafMode !== 'unlim' && trafficLimitGb == null) {
      showToast('Укажите лимит трафика в ГБ или выберите «Без лимита»');
      return;
    }
    setSavingProfile(true);
    try {
      await updateUser(user.id, {
        name: name.trim() || user.name,
        category,
        comment,
        tags: tagsRaw.split(',').map((t) => t.trim()).filter(Boolean),
        deviceLimit,
        trafficLimitGb,
        resetPolicy,
        allowedServers,
        allowedProtocols: eff as User['allowedProtocols'],
        allowedProxies: effProxies,
        priorityAccess,
        fullAccess,
        appOnly,
      });
      showToast(
        fullAccess !== (user.fullAccess === true) && data?.settings.ruGuard
          ? 'Профиль сохранён. Серверы перестраивают исключение в фоне (около минуты)'
          : 'Профиль сохранён',
      );
    } catch (e) {
      showToast(e instanceof Error ? e.message : 'Не удалось сохранить профиль');
    } finally {
      setSavingProfile(false);
    }
  }

  function disableUser() {
    showConfirm({
      title: 'Отключить доступ?',
      text: `«${user.name}» не сможет подключаться, все активные устройства будут отозваны.`,
      confirmLabel: 'Отключить',
      danger: true,
      onConfirm: async () => {
        await setUserActive(user.id, false);
      },
    });
  }
  function removeUser() {
    showConfirm({
      title: 'Удалить пользователя?',
      text: `«${user.name}» и все его конфиги будут удалены безвозвратно.`,
      confirmLabel: 'Удалить',
      danger: true,
      onConfirm: async () => {
        await deleteUser(user.id);
        showToast('Удалено');
        goAdmin('users');
      },
    });
  }
  function reissue() {
    showConfirm({
      title: 'Перевыпустить код?',
      text: 'Старый код перестанет работать. Пользователю нужно сообщить новый.',
      confirmLabel: 'Перевыпустить',
      onConfirm: async () => {
        const u = await reissueCode(user.id);
        showToast(`Код перевыпущен: ${u.code}`);
      },
    });
  }
  async function doExtend(days: number) {
    await extendUser(user.id, days);
    showToast(`Продлено на ${days} дн`);
  }
  function extendCustom() {
    const n = parseInt(extendDays, 10);
    if (Number.isFinite(n) && n > 0) {
      void doExtend(n);
      setExtendDays('');
    }
  }
  async function makeUnlimited() {
    await updateUser(user.id, { expiresAt: null });
    showToast('Срок снят — доступ бессрочный');
  }
  async function setExactDays(days: number) {
    const expiresAt = new Date(Date.now() + days * DAY_MS).toISOString();
    await updateUser(user.id, { expiresAt });
    showToast(`Срок: ${days} дн от сегодня`);
  }

  function confirmRevoke(deviceId: string, deviceName: string) {
    showConfirm({
      title: 'Отключить устройство?',
      text: `«${deviceName}» перестанет подключаться.`,
      confirmLabel: 'Отключить',
      danger: true,
      onConfirm: async () => {
        await revokeDevice(deviceId);
        showToast('Отключено');
      },
    });
  }

  async function doIssue() {
    if (!issServer || !effIssProto || issuing) return;
    setIssuing(true);
    setIssErr(null);
    try {
      const r = await issueDevice({ userId: user.id, name: issName.trim() || 'Устройство', serverId: issServer, protocol: effIssProto as 'xray' | 'amneziawg' });
      setIssued(r);
    } catch (e) {
      setIssErr(e instanceof Error ? e.message : 'Ошибка выпуска конфига');
    } finally {
      setIssuing(false);
    }
  }

  return (
    <div className="stack">
      <ScreenHeader
        back={() => goAdmin('users')}
        title={user.name}
        right={
          <>
            <Pill s={statusOf(user)} />
            {user.isActive ? (
              <button className="btn btn-outline" onClick={disableUser}>
                Отключить
              </button>
            ) : (
              <button
                className="btn btn-secondary"
                onClick={async () => {
                  try {
                    await setUserActive(user.id, true);
                  } catch (e) {
                    showToast(e instanceof Error ? e.message : 'Не удалось включить');
                  }
                }}
              >
                Включить
              </button>
            )}
            <button className="btn btn-danger-outline" onClick={removeUser}>
              Удалить
            </button>
          </>
        }
      />

      <div style={{ display: 'grid', gridTemplateColumns: isMobile ? '1fr 1fr' : 'repeat(5, 1fr)', gap: 12 }}>
        <StatCard label="Статус" value={statusOf(user).label} />
        <StatCard label="Устройства" value={`${devicesUsed}/${user.deviceLimit ?? '∞'}`} />
        {/* Квота (сбрасывается раз в месяц или копится) и реальный расход за 30 дней — разные
            вещи; раньше обе цифры шли одной строкой мелким шрифтом и путались (21.12.2026). */}
        <StatCard
          label={user.resetPolicy === 'monthly' ? 'Квота за месяц' : 'Квота трафика'}
          value={`${gb(user.trafficUsedGb)} / ${gb(user.trafficLimitGb)}`}
        />
        <StatCard label="Трафик за 30 дней" value={gb(user.traffic30Gb ?? 0)} />
        <StatCard label="Активность" value={rel(user.lastActivityAt)} />
      </div>
      {/* Откуда взялась цифра трафика: часть могла остаться от уже удалённых конфигов
          (она списана на человека, чтобы удаление конфига не возвращало квоту), плюс
          свежий расход за месяц из почасового учёта. */}
      {(() => {
        // Календарные месяцы — с названием, чтобы не путать с «за 30 дней» (скользящее окно).
        const monthName = (offset: number) => {
          const d = new Date();
          d.setUTCDate(1);
          d.setUTCMonth(d.getUTCMonth() + offset);
          const n = d.toLocaleString('ru-RU', { month: 'long', timeZone: 'UTC' });
          return n.charAt(0).toUpperCase() + n.slice(1);
        };
        const parts = [
          (user.trafficMonthGb ?? 0) > 0 ? `${monthName(0)} (с 1-го числа): ${gb(user.trafficMonthGb ?? 0)}` : '',
          (user.trafficPrevMonthGb ?? 0) > 0 ? `${monthName(-1)}: ${gb(user.trafficPrevMonthGb ?? 0)}` : '',
          (user.retiredTrafficGb ?? 0) > 0.05 ? `в квоте от удалённых конфигов: ${gb(user.retiredTrafficGb ?? 0)}` : '',
        ].filter(Boolean);
        return parts.length ? (
          <div className="small muted mono" style={{ marginTop: -4 }}>
            {parts.join(' · ')}
          </div>
        ) : null;
      })()}

      {/* Код + Срок в две колонки */}
      <div className="grid-2">
        <Panel title="Способ входа">
          {/* Личная ссылка — основной способ. Её отправляют человеку, вводить
              ничего не надо, а длинный токен не подобрать. */}
          <Field label="Личная ссылка — отправьте её человеку">
            <div className="row" style={{ gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
              <input className="input mono" readOnly value={accessLink} style={{ flex: '1 1 260px', fontSize: 12 }} />
              <button
                className="btn btn-primary btn-sm"
                disabled={!user.accessToken}
                onClick={async () => {
                  showToast((await copyText(accessLink)) ? 'Ссылка скопирована' : 'Не удалось скопировать');
                }}
              >
                Копировать
              </button>
              <button className="btn btn-outline btn-sm" onClick={reissueLinkFor}>
                Новая ссылка
              </button>
            </div>
          </Field>
          <div className="body small muted" style={{ marginTop: -4 }}>
            «Новая ссылка» мгновенно ломает старую — на случай, если утекла.
          </div>

          {/* Перевыпуск подписки — шире, чем «Новая ссылка»: меняет всё, чем человек
              мог поделиться (подписка, ключи Xray, прокси, входы в кабинет). */}
          <div style={{ height: 1, background: 'var(--border)', margin: '14px 0' }} />
          <div className="row" style={{ gap: 10, alignItems: 'center', justifyContent: 'space-between' }}>
            <span>
              <span style={{ fontWeight: 600 }}>Перевыпуск подписки</span>
              <span className="body small muted" style={{ display: 'block', marginTop: 2 }}>
                Если подпиской поделились: новые адрес подписки, личная ссылка, ключи Xray и прокси.
                Старые перестают работать у всех.
              </span>
            </span>
            <button className="btn btn-outline btn-sm" onClick={rotateSubFor} style={{ flexShrink: 0 }}>
              Перевыпустить
            </button>
          </div>

          {/* Вход по коду — запасной способ, по умолчанию выключен. */}
          <div style={{ height: 1, background: 'var(--border)', margin: '14px 0' }} />
          <label className="row" style={{ gap: 10, alignItems: 'center', cursor: 'pointer', justifyContent: 'space-between' }}>
            <span>
              <span style={{ fontWeight: 600 }}>Вход по коду доступа</span>
              <span className="body small muted" style={{ display: 'block', marginTop: 2 }}>
                Запасной 6-значный код для входа на сайте.
              </span>
            </span>
            <Toggle on={codeLoginActive} onChange={(v) => void toggleCodeLogin(v)} ariaLabel="Вход по коду" />
          </label>
          {/* Срок действия: по умолчанию код сам отключается через N дней из настроек;
              кому он нужен постоянно — делаем бессрочным, автосброс его не тронет. */}
          {codeLoginActive ? (
            <div className="row" style={{ gap: 8, alignItems: 'center', marginTop: 8, flexWrap: 'wrap' }}>
              <span className="small muted">
                {codeLoginForever ? 'Бессрочно — сам не отключится.' : `Отключится сам ${dateShort(user.codeLoginUntil!)}.`}
              </span>
              <button className="btn btn-outline btn-sm" onClick={() => void toggleCodeLogin(true, !codeLoginForever)}>
                {codeLoginForever ? 'Ограничить сроком из настроек' : 'Сделать бессрочным'}
              </button>
            </div>
          ) : null}
          {codeLoginActive ? (
            <div className="row" style={{ gap: 12, flexWrap: 'wrap', alignItems: 'center', marginTop: 10 }}>
              <span className="mono" style={{ fontSize: 22, fontWeight: 700, letterSpacing: '0.06em' }}>
                {user.code}
              </span>
              <button
                className="btn btn-secondary btn-sm"
                onClick={async () => {
                  showToast((await copyText(user.code)) ? 'Код скопирован' : 'Не удалось скопировать');
                }}
              >
                Копировать код
              </button>
              <button className="btn btn-outline btn-sm" onClick={reissue}>
                Новый код
              </button>
              <button className="btn btn-outline btn-sm" onClick={() => setCodeEdit(codeEdit == null ? user.code : null)}>
                {codeEdit == null ? 'Задать свой' : 'Отмена'}
              </button>
            </div>
          ) : null}
          {codeLoginActive && codeEdit != null ? (
            <div className="row" style={{ gap: 8, flexWrap: 'wrap', alignItems: 'center', marginTop: 8 }}>
              <input
                className="input mono"
                style={{ maxWidth: 140, letterSpacing: '0.06em' }}
                inputMode="numeric"
                maxLength={6}
                placeholder="6 цифр"
                value={codeEdit}
                onChange={(e) => setCodeEdit(e.target.value.replace(/\D/g, '').slice(0, 6))}
              />
              <button className="btn btn-primary btn-sm" onClick={() => void saveCustomCode()}>Сохранить код</button>
            </div>
          ) : null}
        </Panel>

        <Panel title="Срок действия">
          <div style={{ fontWeight: 600 }}>{expLine}</div>
          <div className="chip-row">
            <Chip label="+7 дн" onClick={() => void doExtend(7)} />
            <Chip label="+30 дн" onClick={() => void doExtend(30)} />
            <Chip label="+90 дн" onClick={() => void doExtend(90)} />
            <Chip label="∞ снять срок" active={!user.expiresAt} onClick={() => void makeUnlimited()} />
          </div>
          <div className="row" style={{ gap: 8 }}>
            <input
              className="input"
              inputMode="numeric"
              placeholder="дней от сегодня"
              value={extendDays}
              onChange={(e) => setExtendDays(digits(e.target.value))}
              style={{ maxWidth: 150 }}
            />
            <button className="btn btn-outline btn-sm" onClick={extendCustom}>
              Продлить
            </button>
            <button
              className="btn btn-outline btn-sm"
              onClick={() => {
                const n = parseInt(extendDays, 10);
                if (Number.isFinite(n) && n > 0) {
                  void setExactDays(n);
                  setExtendDays('');
                }
              }}
            >
              Задать срок
            </button>
          </div>
        </Panel>
      </div>

      {/* ЕДИНЫЙ ПРОФИЛЬ — как при создании, поля предзаполнены */}
      <Panel
        title="Профиль"
        extra={
          <button className="btn btn-primary btn-sm" disabled={savingProfile} onClick={() => void saveProfile()}>
            {savingProfile ? 'Сохраняем…' : 'Сохранить профиль'}
          </button>
        }
      >
        <div className="grid-2">
          <Field label="Имя">
            <input className="input" value={name} onChange={(e) => setName(e.target.value)} />
          </Field>
          <Field label="Группа" hint={groupNote}>
            <CategoryPicker
              value={category}
              onChange={changeCategory}
              suggestions={[...(data?.groups ?? []).map((g) => g.name), ...CATEGORIES, ...(data?.users.map((u) => u.category ?? '') ?? [])]}
            />
          </Field>
          <Field label="Комментарий">
            <input className="input" placeholder="Виден только вам" value={comment} onChange={(e) => setComment(e.target.value)} />
          </Field>
          <Field label="Теги">
            <input className="input" placeholder="vip, промо" value={tagsRaw} onChange={(e) => setTagsRaw(e.target.value)} />
          </Field>
        </div>

        <div className="grid-2" style={{ marginTop: 4 }}>
          <div className="field">
            <span className="field-label">Лимит устройств</span>
            <span className="small muted" style={{ marginTop: -2 }}>Все приложения (Happ, NoVPN и др.) и конфиги AmneziaWG вместе.</span>
            <div className="chip-row">
              <Chip label="1" active={dlMode === '1'} onClick={() => setDlMode('1')} />
              <Chip label="10" active={dlMode === '10'} onClick={() => setDlMode('10')} />
              <Chip label="∞" active={dlMode === 'unlim'} onClick={() => setDlMode('unlim')} />
              <Chip label="Своё" active={dlMode === 'custom'} onClick={() => setDlMode('custom')} />
            </div>
            {dlMode === 'custom' && (
              <input
                className="input"
                inputMode="numeric"
                placeholder="число"
                value={dlCustom}
                onChange={(e) => setDlCustom(digits(e.target.value))}
                style={{ maxWidth: 200, marginTop: 8 }}
              />
            )}
          </div>
          <div className="field">
            <span className="field-label">Лимит трафика</span>
            <div className="chip-row">
              <Chip label="∞" active={trafMode === 'unlim'} onClick={() => setTrafMode('unlim')} />
              <Chip label="Лимит, ГБ" active={trafMode === 'custom'} onClick={() => setTrafMode('custom')} />
            </div>
            {trafMode === 'custom' && (
              <>
                <input
                  className="input"
                  inputMode="decimal"
                  placeholder="ГБ"
                  value={trafCustom}
                  onChange={(e) => setTrafCustom(e.target.value.replace(/[^\d.,]/g, ''))}
                  style={{ maxWidth: 200, marginTop: 8 }}
                />
                <div className="chip-row" style={{ marginTop: 8 }}>
                  <Chip label="За всё время" active={resetPolicy === 'never'} onClick={() => setResetPolicy('never')} />
                  <Chip label="В месяц" active={resetPolicy === 'monthly'} onClick={() => setResetPolicy('monthly')} />
                </div>
                <span className="small muted">
                  {resetPolicy === 'monthly'
                    ? 'Лимит обновляется 1-го числа каждого месяца; расход этого месяца уже учтён.'
                    : 'Лимит на весь срок, сам не обновляется.'}
                </span>
              </>
            )}
          </div>
          <div className="field">
            <span className="field-label">Расход трафика</span>
            <ProgressBar pct={usagePct} />
            <div className="small muted" style={{ marginTop: 4 }}>
              {gb(user.trafficUsedGb)} / {gb(user.trafficLimitGb)}
            </div>
          </div>
        </div>

        <div className="field" style={{ marginTop: 4 }}>
          <span className="field-label">Разрешённые серверы</span>
          {servers.length === 0 ? (
            <span className="small muted">Нет доступных серверов.</span>
          ) : (
            <div className="stack" style={{ gap: 0 }}>
              {servers.map((s) => {
                const checked = allowedServers.includes(s.id);
                return (
                  <button
                    key={s.id}
                    type="button"
                    className="divide-row"
                    onClick={() => toggleServer(s.id)}
                    style={{ width: '100%', background: 'none', border: 0, borderBottom: '1px solid var(--border-inner)', cursor: 'pointer', textAlign: 'left' }}
                  >
                    <span className="row" style={{ gap: 10, minWidth: 0 }}>
                      <span
                        aria-hidden
                        style={{
                          width: 18, height: 18, borderRadius: 5, flex: 'none',
                          border: `1px solid ${checked ? 'var(--accent)' : 'var(--border-input)'}`,
                          background: checked ? 'var(--accent)' : 'transparent',
                          color: '#fff', display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: 12,
                        }}
                      >
                        {checked ? '✓' : ''}
                      </span>
                      <Dot color={serverAgentView(s).dot} />
                      <span style={{ fontWeight: 600 }}>
                        {s.name} ({s.country ?? '—'})
                      </span>
                    </span>
                    <span className="mono small muted" style={{ overflow: 'hidden', textOverflow: 'ellipsis' }}>
                      {s.protocols.map((p) => PROTOCOL_LABELS[p]).join(' · ') || s.host}
                    </span>
                  </button>
                );
              })}
            </div>
          )}
        </div>

        <div className="field">
          <span className="field-label">Разрешённые VPN-протоколы</span>
          {protocolOptions.length === 0 ? (
            <span className="small muted">На выбранных серверах нет установленных VPN-протоколов.</span>
          ) : (
            <div className="chip-row">
              {protocolOptions.map((p) => (
                <Chip
                  key={p.key}
                  label={p.label}
                  disabled={appOnly}
                  active={appOnly ? p.key === 'xray' : protocols.includes(p.key)}
                  onClick={() => toggleProtocol(p.key)}
                />
              ))}
            </div>
          )}
        </div>
        {proxyOptions.length > 0 ? (
          <div className="field">
            <span className="field-label">Прокси (пользователь выдаст себе в кабинете)</span>
            <div className="chip-row">
              {proxyOptions.map((p) => (
                <Chip key={p.key} label={p.label} disabled={appOnly} active={!appOnly && proxies.includes(p.key)} onClick={() => toggleProxy(p.key)} />
              ))}
            </div>
            <span className="small muted">{appOnly ? 'Недоступно: включено «Только приложение NoVPN».' : 'Каждому пользователю выдаётся отдельный логин.'}</span>
          </div>
        ) : null}

        {/* Приоритетный доступ — привилегия к общему резервному пулу NoVPN (внешние
            подписки-резервы). Стоит рядом с остальными правами профиля. */}
        <div className="field" style={{ marginTop: 4 }}>
          <label className="row" style={{ gap: 10, alignItems: 'center', cursor: 'pointer', justifyContent: 'space-between' }}>
            <span>
              <span style={{ fontWeight: 600 }}>Приоритетный доступ</span>
              <span className="body small muted" style={{ display: 'block', marginTop: 2 }}>
                Доступ к общему резервному пулу NoVPN.
              </span>
            </span>
            <Toggle on={priorityAccess} onChange={setPriorityAccess} ariaLabel="Приоритетный доступ" />
          </label>
        </div>

        {/* Полный доступ (без защиты) — исключение из «Российские сервисы мимо серверов». */}
        <div className="field" style={{ marginTop: 4 }}>
          <label className="row" style={{ gap: 10, alignItems: 'center', cursor: 'pointer', justifyContent: 'space-between' }}>
            <span>
              <span style={{ fontWeight: 600 }}>Полный доступ (без защиты)</span>
              <span className="body small muted" style={{ display: 'block', marginTop: 2 }}>
                Серверы не режут этому человеку российские сервисы, а полный режим он получает в
                любом приложении, не только в NoVPN. Для экстренных случаев: российское приложение
                у него может сдать адрес сервера.
              </span>
            </span>
            <Toggle on={fullAccess} onChange={setFullAccess} ariaLabel="Полный доступ без защиты" />
          </label>
        </div>

        {/* Только приложение NoVPN — без Amnezia, прокси и чужих приложений. */}
        <div className="field" style={{ marginTop: 4 }}>
          <label className="row" style={{ gap: 10, alignItems: 'center', cursor: 'pointer', justifyContent: 'space-between' }}>
            <span>
              <span style={{ fontWeight: 600 }}>Только приложение NoVPN</span>
              <span className="body small muted" style={{ display: 'block', marginTop: 2 }}>
                Amnezia и прокси не выдаются (выданные снимутся при сохранении). Happ и другие чужие
                приложения вместо серверов получат сообщение «Подключайтесь через приложение NoVPN».
                Тем, у кого айфон и Happ, не включайте.
              </span>
            </span>
            <Toggle on={appOnly} onChange={setAppOnly} ariaLabel="Только приложение NoVPN" />
          </label>
        </div>
      </Panel>

      <Panel
        title="Устройства и конфиги"
        extra={
          <div className="row" style={{ gap: 8 }}>
            {inactiveDevices.length > 0 ? (
              <button className="btn btn-outline btn-sm" onClick={() => setCleanupOpen(true)}>
                Очистить неактивные ({inactiveDevices.length})
              </button>
            ) : null}
            <button
              className="btn btn-outline btn-sm"
              onClick={() => {
                setIssueOpen((v) => !v);
                setIssued(null);
                setIssErr(null);
              }}
            >
              {issueOpen ? 'Закрыть' : '+ Выпустить конфиг'}
            </button>
          </div>
        }
      >
        {issueOpen ? (
          <div className="card stack" style={{ gap: 12, marginBottom: 8 }}>
            {!issued ? (
              <>
                <Field label="Сервер">
                  <select
                    className="select"
                    value={issServer}
                    onChange={(e) => {
                      setIssServer(e.target.value);
                      // Сохраняем выбранный протокол, если новый сервер его поддерживает,
                      // иначе берём первый доступный. Раньше всегда сбрасывалось на xray.
                      const avail = issuableFor(e.target.value);
                      setIssProto((prev) => (avail.includes(prev) ? prev : (avail[0] ?? 'xray')));
                    }}
                  >
                    {user.allowedServers.map((sid) => {
                      const srv = servers.find((s) => s.id === sid);
                      return (
                        <option key={sid} value={sid}>
                          {srv ? `${srv.name}${srv.country ? ` (${srv.country})` : ''}` : sid}
                        </option>
                      );
                    })}
                  </select>
                </Field>
                {issuable.length === 0 ? (
                  <div className="notice notice-amber small">
                    На этом сервере нет установленных протоколов, разрешённых пользователю. Добавьте протокол в
                    настройках сервера или разрешите его пользователю.
                  </div>
                ) : (
                  <Field label="Протокол">
                    <div className="chip-row">
                      {issuable.map((p) => (
                        <Chip key={p} label={PROTOCOL_LABELS[p]} active={effIssProto === p} size="sm" onClick={() => setIssProto(p)} />
                      ))}
                    </div>
                  </Field>
                )}
                <Field label="Название устройства">
                  <input className="input" placeholder="Например, Телефон" value={issName} onChange={(e) => setIssName(e.target.value)} />
                </Field>
                {issErr ? <div className="notice notice-red small">{issErr}</div> : null}
                <button className="btn btn-primary btn-sm" disabled={!issServer || issuable.length === 0 || issuing} onClick={() => void doIssue()}>
                  {issuing ? 'Выпускаем…' : 'Создать конфиг'}
                </button>
              </>
            ) : (
              <>
                <div className="notice notice-green small">Конфиг готов — скопируй и передай пользователю.</div>
                <Qr text={(issued.link ?? issued.conf)!} caption="Или отсканируйте QR" />
                <div className="field-label">{issued.link ? 'Ссылка (Xray)' : 'Конфигурация AmneziaWG (.conf)'}</div>
                <ConfigBox text={(issued.link ?? issued.conf)!} />
                {issued.vpnKeyNote ? <div className="notice notice-amber small">{issued.vpnKeyNote}</div> : null}
                <div className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
                  <button
                    className="btn btn-primary btn-sm"
                    onClick={async () => {
                      await copyText((issued.link ?? issued.conf)!);
                      showToast(issued.link ? 'Ссылка скопирована' : 'Конфигурация скопирована');
                    }}
                  >
                    Копировать
                  </button>
                  <button
                    className="btn btn-outline btn-sm"
                    onClick={() =>
                      issued.link
                        ? downloadText(`novpn-${issued.device.name}.txt`, issued.link)
                        : downloadText(`novpn-${issued.device.name}.conf`, issued.conf!)
                    }
                  >
                    Скачать
                  </button>
                  <button className="btn btn-outline btn-sm" onClick={() => { setIssued(null); setIssName(''); }}>
                    Ещё один
                  </button>
                </div>
              </>
            )}
          </div>
        ) : null}
        {userDevices.length === 0 ? (
          <span className="small muted">Конфигов пока нет.</span>
        ) : (
          userDevices.map((d) => {
            const serverName = servers.find((s) => s.id === d.serverId)?.name ?? d.serverId;
            return (
              <div key={d.id} className="divide-row">
                <div style={{ minWidth: 0 }}>
                  <div style={{ fontWeight: 600 }}>{d.name}</div>
                  <div className="small muted">
                    {serverName} · {PROTOCOL_LABELS[d.protocol]} ·{' '}
                    {d.lastSeenAt ? rel(d.lastSeenAt) : `ни разу не подключался · создан ${rel(d.createdAt)}`}
                  </div>
                </div>
                <div className="row" style={{ gap: 8, flexWrap: 'wrap', justifyContent: 'flex-end' }}>
                  <span className="mono small">{gb(d.trafficGb)}</span>
                  <Pill s={devStatusOf(d)} size="sm" />
                  {d.isActive && (
                    <>
                      <button
                        className="btn btn-outline btn-sm"
                        onClick={async () => {
                          try {
                            // Показываем НОВЫЙ доступ так же, как при выпуске (QR/ссылка/.conf/
                            // копировать/скачать) — иначе старый конфиг уже мёртв, а новый негде взять.
                            const r = await reissueDevice(d.id);
                            // Раскрываем панель выпуска — результат (QR/ссылка/.conf) рендерится
                            // только внутри неё; иначе старый конфиг уже мёртв, а новый негде взять.
                            setIssErr(null);
                            setIssueOpen(true);
                            setIssued(r);
                            showToast('Конфиг перевыпущен');
                          } catch (e) {
                            showToast(e instanceof Error ? e.message : 'Не удалось перевыпустить');
                          }
                        }}
                      >
                        Перевыпустить
                      </button>
                      <button className="btn btn-outline btn-sm" onClick={() => setRenameTarget(d)}>
                        Переименовать
                      </button>
                      <button className="btn btn-danger-outline btn-sm" onClick={() => confirmRevoke(d.id, d.name)}>
                        Отключить
                      </button>
                    </>
                  )}
                </div>
              </div>
            );
          })
        )}
      </Panel>

      {cleanupOpen ? (
        <CleanupDialog
          devices={inactiveDevices}
          serverName={(id) => servers.find((s) => s.id === id)?.name ?? id}
          onClose={() => setCleanupOpen(false)}
          onCleanup={async (ids) => {
            const n = await cleanupDevices(ids);
            showToast(n ? `Удалено конфигов: ${n}` : 'Ничего не удалено');
          }}
        />
      ) : null}
      {renameTarget ? (
        <RenameDialog
          device={renameTarget}
          onClose={() => setRenameTarget(null)}
          onRename={async (name) => {
            await renameDevice(renameTarget.id, name);
            showToast('Название изменено');
          }}
        />
      ) : null}

      <Panel title="Telegram">
        <div>{user.telegram ? `Привязан: ${user.telegram}` : 'Не привязан'}</div>
        <span className="small muted">Привязка выполняется пользователем через бота.</span>
      </Panel>

      <AppDevicesPanel userId={user.id} />

      <Panel
        title="Все приложения подробно"
        extra={
          <button
            className="btn btn-outline btn-sm"
            onClick={() => {
              const next = !clientsOpen;
              setClientsOpen(next);
              if (next && clients === null && !clientsLoading) void loadClients();
            }}
          >
            {clientsOpen ? 'Свернуть' : 'Показать'}
          </button>
        }
      >
        {clientsOpen ? (
          <>
            <div className="body small muted" style={{ marginBottom: 10 }}>
              Каждое приложение, забиравшее подписку, с версией, моделью и кодом (HWID) — как его
              видит панель. Выше эти записи собраны в устройства.
            </div>
            {clientsErr ? <div className="notice notice-red small">{clientsErr}</div> : null}
            {clientsLoading && clients === null ? (
              <span className="small muted">Загрузка…</span>
            ) : clients && clients.length > 0 ? (
              clients.map((c, i) => (
                <div key={i} className="divide-row">
                  <span className="small">
                    <b>{c.app}</b>
                    {c.model || c.os ? <span className="muted"> · {[c.model, c.os].filter(Boolean).join(', ')}</span> : null}
                    {c.hwid ? <span className="muted mono"> · …{c.hwid.slice(-6)}</span> : null}
                  </span>
                  <span className="small muted" style={{ textAlign: 'right', flex: 'none' }}>
                    {rel(c.lastSeen)}
                  </span>
                </div>
              ))
            ) : !clientsErr ? (
              <span className="small muted">Пока никто не забирал подписку после обновления панели</span>
            ) : null}
          </>
        ) : null}
      </Panel>

      <Panel
        title="Диагностика подключения"
        extra={
          <button
            className="btn btn-outline btn-sm"
            onClick={() => {
              const next = !diagOpen;
              setDiagOpen(next);
              if (next && diagEntries === null && !diagLoading) void loadDiag();
            }}
          >
            {diagOpen ? 'Свернуть' : 'Показать'}
          </button>
        }
      >
        {diagOpen ? (
          <>
            <div className="body small muted" style={{ marginBottom: 10 }}>
              Что приложение проверяло и как решало при сбоях подключения. Присылает телефон,
              если в настройках включена отправка диагностики.
            </div>
            <div className="row" style={{ marginBottom: 10 }}>
              <button className="btn btn-outline btn-sm" disabled={diagLoading} onClick={() => void loadDiag()}>
                {diagLoading ? 'Обновляем…' : 'Обновить'}
              </button>
            </div>
            {diagErr ? <div className="notice notice-red small">{diagErr}</div> : null}
            {diagLoading && diagEntries === null ? (
              <span className="small muted">Загрузка…</span>
            ) : diagEntries && diagEntries.length > 0 ? (
              diagEntries.map((e, i) => (
                <div key={i} className="divide-row">
                  <span className="small muted mono" style={{ flex: 'none' }}>
                    {diagTime(e.at)}
                  </span>
                  <span
                    className="small"
                    style={{
                      textAlign: 'right',
                      color: e.kind === 'error' ? 'var(--red-fg)' : e.kind === 'reserve' ? 'var(--amber-fg)' : undefined,
                    }}
                  >
                    {e.text}
                  </span>
                </div>
              ))
            ) : !diagErr ? (
              <span className="small muted">Пока нет записей</span>
            ) : null}
          </>
        ) : null}
      </Panel>

      <Panel title="История изменений">
        {history.length > 0 ? (
          history.map((h, i) => (
            <div key={i} className="divide-row">
              <span className="small muted mono">{dateShort(h.at)}</span>
              <span className="small" style={{ textAlign: 'right' }}>
                {h.text}
              </span>
            </div>
          ))
        ) : (
          <div className="divide-row">
            <span className="small muted mono">{dateShort(user.createdAt)}</span>
            <span className="small">Пользователь создан</span>
          </div>
        )}
      </Panel>
    </div>
  );
}

/** Устройства человека для общего лимита: что работает, что отключено, кого не пустили. */
function AppDevicesPanel({ userId }: { userId: string }) {
  const { showToast, showConfirm } = useApp();
  return (
    <Panel title="Устройства">
      <AppDevicesList
        load={() => api.getUserAppDevices(userId)}
        setState={(key, state) => api.setUserAppDeviceState(userId, key, state)}
        forget={(key) => api.forgetUserAppDevice(userId, key)}
        showToast={showToast}
        confirm={(title, text, onConfirm) => showConfirm({ title, text, confirmLabel: 'Убрать', onConfirm })}
        audience="admin"
      />
    </Panel>
  );
}
