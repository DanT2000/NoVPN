// A6 — Серверы. Список серверов с метриками, редактированием и управлением выдачей.

import type React from 'react';
import { useEffect, useState } from 'react';
import type { Server } from '@novpn/shared';
import { PROTOCOL_LABELS } from '@novpn/shared';
import { useApp } from '../store/AppStore';
import { api } from '../api';
import type { ServerProxyConfig, EndpointConfigView } from '../api/types';
import { copyText, downloadText } from '../lib/clipboard';
import { Chip, Dot, EmptyState, Field, ScreenHeader, Toggle } from '../components/ui';
import { serverAgentView, serverEndpointView } from '../lib/status';
import { gb, plural, rel } from '../lib/format';
import { COUNTRIES, countryValue } from '../lib/countries';
import { isAllowEntry, parseAllowList } from '../lib/allowlist';

type Proto = 'xray' | 'amneziawg' | 'http' | 'https' | 'socks5';

// HTTPS-прокси выпускает TLS-сертификат через certbot по HTTP-01 — это работает
// только для ДОМЕНА (не голого IP). Чип HTTPS доступен лишь когда адрес сервера — домен.
const isIpLike = (h: string) => /^\d{1,3}(\.\d{1,3}){3}$/.test(h.trim()) || h.includes(':');
const hostIsDomain = (h: string) => {
  const t = (h || '').trim();
  return !!t && !isIpLike(t) && /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,}$/i.test(t);
};

function ProxyBox({ proxy }: { proxy: ServerProxyConfig }) {
  const { showToast } = useApp();
  const line = (label: string, val: string) => (
    <div className="row-between" style={{ gap: 8 }}>
      <span className="small muted">{label}</span>
      <span className="mono small" style={{ wordBreak: 'break-all' }}>{val}</span>
    </div>
  );
  return (
    <div className="notice notice-green" style={{ display: 'grid', gap: 4 }}>
      <div style={{ fontWeight: 700 }}>Прокси установлены</div>
      {line('Логин', proxy.user)}
      {line('Пароль', proxy.pass)}
      {proxy.httpPort ? line('HTTP', `${proxy.user}:${proxy.pass}@host:${proxy.httpPort}`) : null}
      {proxy.socksPort ? line('SOCKS5', `${proxy.user}:${proxy.pass}@host:${proxy.socksPort}`) : null}
      {proxy.httpsPort ? line('HTTPS', `${proxy.user}:${proxy.pass}@${proxy.httpsHost}:${proxy.httpsPort}`) : null}
      <button
        className="btn btn-outline btn-sm"
        style={{ marginTop: 6, justifySelf: 'start' }}
        onClick={async () => {
          await copyText(`login: ${proxy.user}\npassword: ${proxy.pass}` +
            (proxy.httpPort ? `\nHTTP: host:${proxy.httpPort}` : '') +
            (proxy.socksPort ? `\nSOCKS5: host:${proxy.socksPort}` : '') +
            (proxy.httpsPort ? `\nHTTPS: ${proxy.httpsHost}:${proxy.httpsPort}` : ''));
          showToast('Скопировано');
        }}
      >
        Копировать
      </button>
    </div>
  );
}

const FB_TYPES: Array<{ v: 'https' | 'http' | 'socks'; label: string }> = [
  { v: 'https', label: 'HTTPS' },
  { v: 'http', label: 'HTTP' },
  { v: 'socks', label: 'SOCKS5' },
];

/** Гибкий разбор времени автосброса → часы (дробное). ЛЮБОЙ разделитель (точка,
 *  запятая, двоеточие, пробел, дефис, слэш) означает «часы‹разделитель›минуты»:
 *  «1.30» = «1 30» = «1,30» = «1:30» → час тридцать. Одно число — это часы; пусто
 *  или «0» → 0 (таймер не запускается). Минуты клампятся к 0–59. */
export function parseTimeoutHours(raw: string): number {
  const s = raw.trim();
  if (!s) return 0;
  const hm = s.match(/^(\d+)\s*[.,:\s\-/]\s*(\d{1,2})$/);
  if (hm) {
    const h = parseInt(hm[1]!, 10);
    const m = Math.min(59, parseInt(hm[2]!, 10));
    return h + m / 60;
  }
  const h = parseInt(s, 10);
  return Number.isFinite(h) && h > 0 ? h : 0;
}

/** Часы (дробное) → «Ч:ММ» для показа. Ровные часы — без минут («2»). 0 → «0». */
export function formatTimeoutHours(hours: number | null | undefined): string {
  if (!hours || hours <= 0) return '0';
  const total = Math.round(hours * 60);
  const h = Math.floor(total / 60);
  const m = total % 60;
  return m === 0 ? String(h) : `${h}:${String(m).padStart(2, '0')}`;
}

/** Пер-серверные настройки генерации конфига (маршрутизация НА УСТРОЙСТВЕ). У каждого
 *  сервера могут быть свои обход-домены, LAN-доступ и набор запасных прокси. */
/** Пояснение по наведению: длинные объяснения не загромождают форму (просьба владельца 03.11.2026). */
function Info({ text }: { text: string }) {
  return (
    <span title={text} aria-label={text} style={{ cursor: 'help', color: 'var(--text-muted-2, #888)', marginLeft: 4 }}>
      ⓘ
    </span>
  );
}

function EndpointConfigPanel({ server }: { server: Server }) {
  const { showToast } = useApp();
  const [cfg, setCfg] = useState<EndpointConfigView | null>(null);
  const [wl, setWl] = useState('');
  const [busy, setBusy] = useState(false);
  // Поле времени автосброса — свободный текст («1:30», «1,5»…), приводим при сохранении.
  const [timeoutText, setTimeoutText] = useState('0');

  useEffect(() => {
    let alive = true;
    api.getEndpointProfile(server.host).then((r) => {
      if (!alive) return;
      setCfg(r.config);
      setWl((r.config.whitelistDomains ?? []).join('\n'));
    }).catch(() => { if (alive) setCfg({ xrayWhitelist: true, profiles: 'both', smartDirection: 'match-vpn', smartSource: 'autoroute', whitelistDomains: undefined, lanAccess: false, fakeDns: false, fullTimeoutHours: 0, fallbackTypes: null }); });
    return () => { alive = false; };
  }, [server.host]);

  // Показ поля синхронизируем с сохранённым значением («1.5» → «1:30»).
  useEffect(() => {
    if (cfg) setTimeoutText(formatTimeoutHours(cfg.fullTimeoutHours));
  }, [cfg?.fullTimeoutHours]);

  if (!cfg) return <div className="small muted">Загрузка настроек…</div>;

  const save = async (patch: Partial<EndpointConfigView>) => {
    setBusy(true);
    try {
      const r = await api.saveEndpointConfig(server.id, patch);
      setCfg(r.config);
      showToast('Настройки сервера сохранены');
    } catch (e) {
      showToast(e instanceof Error ? e.message : 'Не удалось сохранить');
    } finally {
      setBusy(false);
    }
  };
  const fb = cfg.fallbackTypes; // null = все
  const toggleFb = (v: 'https' | 'http' | 'socks') => {
    const cur = fb ?? ['https', 'http', 'socks'];
    const next = cur.includes(v) ? cur.filter((x) => x !== v) : [...cur, v];
    void save({ fallbackTypes: next.length === 3 ? null : next });
  };

  return (
    <div className="field" style={{ borderTop: '1px solid var(--border-inner)', paddingTop: 12 }}>
      <span className="field-label">
        Маршрутизация на устройствах людей
        <Info text="Уходит в конфиг на устройство человека, а не в службу на сервере. У каждого сервера своя: в одной стране один список обхода, в другой — другой." />
      </span>

      <div className="body small muted" style={{ margin: '0 0 4px' }}>Профили</div>
      <div className="chip-row" style={{ marginBottom: 6 }}>
        <Chip label="Умный профиль + полный VPN" active={cfg.profiles === 'both'} disabled={busy} onClick={() => void save({ profiles: 'both' })} />
        <Chip label="Только полный VPN" active={cfg.profiles === 'full'} disabled={busy} onClick={() => void save({ profiles: 'full' })} />
        <Chip label="Только умный профиль" active={cfg.profiles === 'smart'} disabled={busy} onClick={() => void save({ profiles: 'smart' })} />
      </div>
      <div className="body small muted" style={{ marginBottom: 10 }}>
        {cfg.profiles === 'both'
          ? 'Умный — первым, полный — по выбору человека.'
          : cfg.profiles === 'smart'
            ? 'Только умный: полного VPN у человека не будет.'
            : 'Весь трафик через VPN; список доменов не применяется.'}
        <Info text="Умный (рекомендуемый): что не работает в России — через VPN, остальное напрямую. Полный: весь трафик в туннель; лишний трафик идёт в лимиты человека." />
      </div>

      {cfg.profiles === 'both' ? (
        <div className="field" style={{ marginBottom: 10 }}>
          <span className="field-label">
            Возврат с полного на умный через
            <Info text="Не лимит сессии, а напоминание: включил полный VPN «на разок» и забыл — приложение само вернёт умный профиль через это время. Работает в приложении NoVPN; Happ и v2rayNG выбирают профиль сами." />
          </span>
          <div className="row" style={{ gap: 8, alignItems: 'center' }}>
            <input
              className="input"
              style={{ maxWidth: 110 }}
              type="text"
              inputMode="text"
              placeholder="0"
              value={timeoutText}
              disabled={busy}
              onChange={(e) => setTimeoutText(e.target.value)}
              onBlur={() => {
                const hours = parseTimeoutHours(timeoutText);
                setTimeoutText(formatTimeoutHours(hours));
                if (hours !== (cfg.fullTimeoutHours ?? 0)) void save({ fullTimeoutHours: hours });
              }}
            />
            <span className="small muted">
              {parseTimeoutHours(timeoutText) > 0
                ? `= ${formatTimeoutHours(parseTimeoutHours(timeoutText))} (ч:мм)`
                : '(0 — не возвращать; 1:30 — полтора часа; 2 — два часа)'}
            </span>
          </div>
        </div>
      ) : null}

      {cfg.profiles !== 'full' ? (
        <>
          <div className="body small muted" style={{ margin: '6px 0 4px' }}>Умный профиль</div>
          <div className="chip-row" style={{ marginBottom: 4 }}>
            <Chip
              label="Умная маршрутизация: база AutoRoute → в VPN, остальное напрямую"
              active={cfg.smartDirection === 'match-vpn'}
              disabled={busy}
              onClick={() => void save({ smartSource: 'autoroute', smartDirection: 'match-vpn' })}
            />
            <Chip
              label="Свой список → напрямую, остальное через VPN"
              active={cfg.smartDirection === 'match-direct'}
              disabled={busy}
              onClick={() => void save({ smartSource: 'local', smartDirection: 'match-direct' })}
            />
          </div>
          <div className="body small muted" style={{ marginBottom: 10 }}>
            {cfg.smartDirection === 'match-direct'
              ? 'Всё через VPN, кроме списка ниже.'
              : 'Основной режим: база из AutoRoute + свои домены ниже.'}
          </div>
        </>
      ) : null}

      <div className="chip-row" style={{ marginBottom: 6 }}>
        <Chip label={<span title="Через VPN открывается локальная сеть за сервером (например, у домашнего сервера).">{cfg.lanAccess ? 'Локальная сеть сервера: вкл' : 'Локальная сеть сервера: выкл'}</span>} active={cfg.lanAccess} disabled={busy} onClick={() => void save({ lanAccess: !cfg.lanAccess })} />
        {cfg.profiles !== 'full' ? (
          <Chip label={<span title="Обычно не нужна. Помогает, когда имени сайта в трафике не видно (ECH, не-HTTP): без неё такие соединения распределяются только по IP. Приложения со своим DNS-over-HTTPS её обходят.">{cfg.fakeDns ? 'Подмена DNS: вкл' : 'Подмена DNS: выкл'}</span>} active={cfg.fakeDns} disabled={busy} onClick={() => void save({ fakeDns: !cfg.fakeDns })} />
        ) : null}
      </div>
      {cfg.profiles !== 'full' ? (
        <div className="body small muted" style={{ marginBottom: 10 }}>Подмена DNS обычно не нужна — наведите на неё, чтобы узнать когда.</div>
      ) : null}

      <div className="body small muted" style={{ margin: '10px 0 4px' }}>
        Запасные каналы, если Xray заблокируют
        <Info text="Прокси этого сервера, на которые приложение переключится при блокировке Xray. Работают только установленные на сервере прокси." />
      </div>
      <div className="chip-row" style={{ marginBottom: 6 }}>
        {FB_TYPES.map((t) => {
          // Прокси нет на сервере — канал не работает, и «вкл» на нём вводило в заблуждение.
          const installed = (server.protocols as string[]).includes(t.v === 'socks' ? 'socks5' : t.v);
          const on = installed && (!fb || fb.includes(t.v));
          return <Chip key={t.v} label={installed ? t.label : `${t.label} — не установлен`} size="sm" active={on} disabled={busy || !installed} onClick={() => toggleFb(t.v)} />;
        })}
      </div>

      <Field
        label="Свои домены этого сервера (по одному в строке)"
        hint={
          cfg.smartDirection === 'match-direct'
            ? 'Идут напрямую, мимо VPN. Просто «ya.ru» = и поддомены; «full:go.yandex» = точное совпадение. Пусто → глобальный/встроенный список. Меняется без переустановки.'
            : 'Дополняют список «в VPN»: просто «example.com» = и поддомены; «full:x.y» = точное совпадение. В полном профиле не применяются. Меняется без переустановки.'
        }
      >
        <textarea
          className="textarea mono"
          style={{ minHeight: 120, fontSize: 12 }}
          spellCheck={false}
          placeholder={'ya.ru\nmail.ru\nvk.com\nozon.ru\ngosuslugi.ru'}
          value={wl}
          onChange={(e) => setWl(e.target.value)}
          onBlur={() => {
            const lines = wl.split('\n').map((l) => l.trim()).filter(Boolean);
            void save({ whitelistDomains: lines.length ? lines : null } as Partial<EndpointConfigView>);
          }}
        />
      </Field>
    </div>
  );
}

/** Безопасный перевод сервера на вход по SSH-ключу: ставим ключ → тест-вход → только
 *  потом отключаем пароль (никогда не отключаем пароль до подтверждённого входа ключом). */
/* Компоненты сервера на карточке: что стоит (✓/✗ по самопроверке) и «Доустановить» у того,
   что не встало. 10.11.2026: HTTPS на «Франции 1» не выпустил сертификат при переносе, а
   панель числила его установленным; доустановить можно было лишь из глубины «Изменить». */
const COMP_CHECK_KEY: Record<string, string> = { xray: 'xray', amneziawg: 'awg', http: 'http', https: 'https', socks5: 'socks' };
const COMP_LABEL: Record<string, string> = { xray: 'Xray', amneziawg: 'AmneziaWG', http: 'HTTP-прокси', https: 'HTTPS-прокси', socks5: 'SOCKS5-прокси' };
const PROXY_COMPS = ['http', 'https', 'socks5'];

function ComponentsRow({ server }: { server: Server }) {
  const { showConfirm, showToast, reload } = useApp();
  const [busy, setBusy] = useState<string | null>(null);
  const [step, setStep] = useState<string | null>(null);
  const protos = server.protocols as string[];
  if (!protos.length) return null;
  const checks = server.installCheck?.checks ?? [];
  const checkOf = (p: string) => checks.find((c) => c.key === COMP_CHECK_KEY[p]) ?? null;

  const repairProxies = async (p: string) => {
    setBusy(p);
    try {
      const r = await api.installServerProxies(server.id, { http: protos.includes('http'), https: protos.includes('https'), socks: protos.includes('socks5') });
      await reload();
      showToast(r.warning ?? `${COMP_LABEL[p]}: установлено`);
    } catch (e) {
      showToast(e instanceof Error ? e.message : 'Не удалось установить прокси');
    } finally {
      setBusy(null);
    }
  };
  const repairVpn = async (p: string) => {
    setBusy(p);
    setStep('Запуск установки…');
    const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
    try {
      await api.provisionServer(server.id, protos);
      const started = Date.now();
      for (;;) {
        await sleep(4000);
        if (Date.now() - started > 20 * 60 * 1000) throw new Error('Установка заняла слишком долго — проверьте сервер кнопкой «Проверить установку».');
        const st = await api.provisionStatus(server.id);
        if (st.message) setStep(st.message);
        if (st.state === 'done' || st.state === 'error') {
          await reload();
          showToast(st.message || 'Установка завершена');
          return;
        }
      }
    } catch (e) {
      showToast(e instanceof Error ? e.message : 'Ошибка установки');
    } finally {
      setBusy(null);
      setStep(null);
    }
  };
  const repair = (p: string) => {
    const proxy = PROXY_COMPS.includes(p);
    showConfirm({
      title: `Доустановить ${COMP_LABEL[p]}?`,
      text: proxy
        ? `Панель заново поставит прокси на «${server.name}» (${protos.filter((x) => PROXY_COMPS.includes(x)).map((x) => COMP_LABEL[x]).join(', ')}) с теми же портами и логинами людей; работающие прокси на несколько секунд перезапустятся.` +
          (p === 'https' ? ' Для HTTPS домен сервера должен уже указывать на этот сервер, а порт 80 — быть открыт снаружи.' : '')
        : `Панель переустановит ПО «${server.name}» с сохранёнными ключами — выданные конфиги продолжат работать. Займёт несколько минут; на это время люди на этом сервере отключатся и подключатся сами.`,
      confirmLabel: 'Доустановить',
      onConfirm: () => void (proxy ? repairProxies(p) : repairVpn(p)),
    });
  };

  return (
    <div style={{ borderTop: '1px solid var(--border-inner)', paddingTop: 10 }}>
      <div className="eyebrow" style={{ marginBottom: 6 }}>Компоненты</div>
      <div className="row" style={{ gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
        {protos.map((p) => {
          const c = checkOf(p);
          const bad = c ? !c.ok : false;
          return (
            <span
              key={p}
              className="badge"
              title={c ? `${c.ok ? 'работает' : 'не работает'}: ${c.detail}` : 'ещё не проверялся — «Проверить установку» в «Изменить»'}
              style={{
                background: bad ? 'var(--warn-bg, #fff3cd)' : 'var(--surface-btn-2, #2a2a2a)',
                color: bad ? 'var(--warn-fg, #8a5a00)' : c ? 'var(--ok-fg, #2a9d3c)' : 'var(--text-muted)',
              }}
            >
              {c ? (c.ok ? '✓' : '✗') : '·'} {COMP_LABEL[p] ?? PROTOCOL_LABELS[p as keyof typeof PROTOCOL_LABELS] ?? p}
            </span>
          );
        })}
      </div>
      {protos.filter((p) => checkOf(p)?.ok === false).map((p) => (
        <div key={p} className="row" style={{ gap: 8, marginTop: 8, flexWrap: 'wrap', alignItems: 'center' }}>
          <span className="small" style={{ color: 'var(--amber-fg)', flex: '1 1 260px' }}>
            {COMP_LABEL[p]} не работает: {checkOf(p)!.detail}
          </span>
          <button className="btn btn-secondary btn-sm" disabled={!!busy || server.detached} onClick={() => repair(p)}>
            {busy === p ? (step ?? 'Устанавливаем… (до нескольких минут)') : 'Доустановить'}
          </button>
        </div>
      ))}
    </div>
  );
}

/* Итог самопроверки установки + проверка по кнопке: что реально работает на сервере.
   02.11.2026 установка Франции встала наполовину, а сервер в списке выглядел исправным. */
function InstallCheckView({ server, disabled }: { server: Server; disabled: boolean }) {
  const { showToast, reload } = useApp();
  const [busy, setBusy] = useState(false);
  const c = server.installCheck;
  return (
    <div style={{ marginTop: 8 }}>
      {c ? (
        <div
          className={`notice small ${c.ok ? '' : 'notice-amber'}`}
          style={{ marginBottom: 6, color: c.ok ? 'var(--ok-fg, #2a9d3c)' : undefined }}
        >
          {c.ok ? '✓ Всё установлено: ' : '⚠ Установлено не всё: '}
          {c.error ? `установка оборвалась — ${c.error}` : c.summary}
          <span className="muted"> · проверено {fmtAt(c.at)}</span>
        </div>
      ) : null}
      <button
        className="btn btn-outline btn-sm"
        disabled={disabled || busy}
        onClick={async () => {
          setBusy(true);
          try {
            const r = await api.verifyInstall(server.id);
            showToast(r.ok ? `Всё работает: ${r.summary}` : `Не всё работает: ${r.summary}`);
            await reload();
          } catch (e) {
            showToast(e instanceof Error ? e.message : 'Не удалось проверить сервер');
          } finally {
            setBusy(false);
          }
        }}
      >
        {busy ? 'Проверяем…' : 'Проверить установку'}
      </button>
    </div>
  );
}

/** Имя файла ключа: латиница из имени сервера (как подпись ключа), иначе «server». */
const keyFileName = (serverName: string): string =>
  `novpn-${serverName.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'server'}_ed25519`;

/* Перевод сервера с пароля на SSH-ключ (28.11.2026). Ключ — свой (вставить) или созданный
   панелью: его сохраняют себе — копией в менеджер паролей или файлом. Для созданного ключа
   кнопка перевода доступна только после «Я сохранил ключ»: пароль будет отключён, и без
   ключа самому на сервер уже не войти (панель войдёт — у неё копия). */
function SshHardenPanel({ server }: { server: Server }) {
  const { showToast, reload } = useApp();
  const [open, setOpen] = useState(false);
  const [key, setKey] = useState('');
  const [pub, setPub] = useState('');
  const [generated, setGenerated] = useState(false);
  const [saved, setSaved] = useState(false);
  const [busy, setBusy] = useState<'gen' | 'apply' | null>(null);

  const reset = () => {
    setOpen(false);
    setKey('');
    setPub('');
    setGenerated(false);
    setSaved(false);
  };

  if (server.sshKeyAuth) {
    return (
      <div className="field" style={{ borderTop: '1px solid var(--border-inner)', paddingTop: 12 }}>
        <span className="field-label">SSH-доступ</span>
        <div className="body small" style={{ color: 'var(--ok-fg, #2a9d3c)' }}>✓ Вход только по ключу, вход по паролю отключён.</div>
      </div>
    );
  }
  return (
    <div className="field" style={{ borderTop: '1px solid var(--border-inner)', paddingTop: 12 }}>
      <span className="field-label">SSH-доступ: перейти с пароля на ключ</span>
      <div className="body small muted" style={{ marginBottom: 8 }}>
        Вход по паролю <b>отключится</b> — на сервер можно будет войти <b>только по SSH-ключу</b>: и панели,
        и вам. Так безопаснее: подобрать или подсмотреть пароль будет нечем. Панель поставит ключ на сервер,
        проверит вход им и <b>только при успехе</b> отключит пароль; если проверка не пройдёт — пароль
        останется, ничего не сломается.
      </div>
      {!open ? (
        <button className="btn btn-outline btn-sm" onClick={() => setOpen(true)}>Перейти на вход по ключу</button>
      ) : (
        <>
          <Field
            label="Приватный SSH-ключ"
            hint={generated ? 'Ключ создан панелью. Сохраните его себе — без него вы сами на сервер больше не войдёте.' : 'Вставьте свой приватный ключ целиком (OpenSSH или PEM) — или создайте новый кнопкой ниже.'}
          >
            <textarea
              className="textarea mono"
              style={{ minHeight: 120, fontSize: 12 }}
              spellCheck={false}
              placeholder={'-----BEGIN OPENSSH PRIVATE KEY-----\n…\n-----END OPENSSH PRIVATE KEY-----'}
              value={key}
              onChange={(e) => {
                setKey(e.target.value);
                setGenerated(false);
                setSaved(false);
                setPub('');
              }}
            />
          </Field>
          <div className="row" style={{ gap: 8, flexWrap: 'wrap', marginTop: 8 }}>
            <button
              className="btn btn-outline btn-sm"
              disabled={busy !== null}
              onClick={async () => {
                setBusy('gen');
                try {
                  const k = await api.generateSshKey(server.name);
                  setKey(k.privateKey);
                  setPub(k.publicKey);
                  setGenerated(true);
                  setSaved(false);
                } catch (e) {
                  showToast(e instanceof Error ? e.message : 'Не удалось создать ключ');
                } finally {
                  setBusy(null);
                }
              }}
            >
              {busy === 'gen' ? 'Создаём…' : key.trim() ? '🔑 Создать другой ключ' : '🔑 Создать ключ'}
            </button>
            {key.trim() ? (
              <>
                <button className="btn btn-outline btn-sm" onClick={async () => showToast((await copyText(key)) ? 'Ключ скопирован — вставьте его в менеджер паролей' : 'Не удалось скопировать')}>
                  Скопировать
                </button>
                <button className="btn btn-outline btn-sm" onClick={() => downloadText(keyFileName(server.name), key.endsWith('\n') ? key : `${key}\n`, 'application/octet-stream')}>
                  ⬇ Скачать файл
                </button>
              </>
            ) : null}
          </div>
          {pub ? (
            <div className="body small muted" style={{ marginTop: 8, wordBreak: 'break-all' }}>
              Публичная часть (её можно показывать, например добавить в панель хостера): <span className="mono">{pub}</span>
            </div>
          ) : null}
          {generated ? (
            <label className="row body small" style={{ gap: 8, marginTop: 10, alignItems: 'center', cursor: 'pointer' }}>
              <input type="checkbox" checked={saved} onChange={(e) => setSaved(e.target.checked)} />
              Я сохранил ключ (скопировал в менеджер паролей или скачал файл)
            </label>
          ) : null}
          <div className="row" style={{ gap: 8, marginTop: 10 }}>
            <button
              className="btn btn-secondary btn-sm"
              disabled={busy !== null || !key.trim() || (generated && !saved)}
              onClick={async () => {
                setBusy('apply');
                try {
                  await api.hardenServerSsh(server.id, key.trim());
                  showToast('Готово: вход только по ключу, вход по паролю отключён');
                  reset();
                  await reload();
                } catch (e) {
                  showToast(e instanceof Error ? e.message : 'Не удалось перевести на ключ');
                } finally {
                  setBusy(null);
                }
              }}
            >
              {busy === 'apply' ? 'Проверяем ключ…' : 'Проверить и отключить пароль'}
            </button>
            <button className="btn btn-outline btn-sm" onClick={reset}>Отмена</button>
          </div>
        </>
      )}
    </div>
  );
}

/* Защита SSH — по желанию владельца сервера (по умолчанию выключена). Боты круглые сутки
   подбирают пароли ко всем серверам в интернете и занимают места до входа — тогда sshd
   сбрасывает и саму панель (05.11.2026: ложное «сервер недоступен»). */
function SshGuardPanel({ server }: { server: Server }) {
  const { showToast, showConfirm, reload } = useApp();
  const g = server.sshGuard ?? null;
  const key = `${g?.bruteforce ? 1 : 0}|${(g?.allow ?? []).join(',')}`;
  const [bf, setBf] = useState(!!g?.bruteforce);
  const [allowText, setAllowText] = useState((g?.allow ?? []).join(', '));
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    setBf(!!g?.bruteforce);
    setAllowText((g?.allow ?? []).join(', '));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [server.id, key]);
  const allow = parseAllowList(allowText);
  const bad = allow.filter((a) => !isAllowEntry(a));
  const changed = bf !== !!g?.bruteforce || allow.join(',') !== (g?.allow ?? []).join(',');

  async function apply() {
    setBusy(true);
    try {
      const r = await api.setSshGuard(server.id, { bruteforce: bf, allow });
      await reload();
      showToast(bf || allow.length ? `Защита SSH включена${r.panelIp ? ` · адрес панели ${r.panelIp} разрешён` : ''}` : 'Защита SSH выключена');
    } catch (e) {
      showToast(e instanceof Error ? e.message : 'Не удалось изменить защиту SSH');
    } finally {
      setBusy(false);
    }
  }
  function confirmApply() {
    if (!allow.length) return void apply();
    showConfirm({
      title: 'Входить по SSH только с этих адресов?',
      text: `С других адресов войти по SSH будет нельзя — только через панель или веб-консоль хостера. Адрес панели добавится сам. Если ваш адрес сменится, вы сами по SSH не войдёте.`,
      confirmLabel: 'Включить',
      onConfirm: () => void apply(),
    });
  }

  return (
    <div className="field" style={{ borderTop: '1px solid var(--border-inner)', paddingTop: 12 }}>
      <span className="field-label">
        Защита SSH
        <Info text="Боты круглые сутки подбирают пароли ко всем серверам в интернете. Адрес панели не блокируется никогда. Если после применения панель не сможет войти на сервер, через 10 минут сервер сам снимет защиту." />
      </span>
      {g ? (
        <div className="body small" style={{ color: 'var(--ok-fg, #2a9d3c)', marginBottom: 6 }}>
          ✓ {[g.bruteforce ? 'подбор пароля блокируется' : '', g.allow.length ? `вход только с ${g.allow.length} ${plural(g.allow.length, 'адреса', 'адресов', 'адресов')} и адреса панели` : ''].filter(Boolean).join(' · ')}
          <span className="muted"> · с {fmtAt(g.appliedAt)}</span>
        </div>
      ) : null}
      <div className="row" style={{ gap: 10, alignItems: 'center' }}>
        <Toggle on={bf} onChange={setBf} ariaLabel="Блокировать подбор пароля" />
        <span className="body small">Блокировать подбор пароля</span>
      </div>
      <div className="body small muted" style={{ margin: '4px 0 8px' }}>3 неверных пароля за 10 минут — адрес блокируется на сутки.</div>
      <span className="small" style={{ fontWeight: 600 }}>
        Входить по SSH только с адресов
        <Info text="Необязательно. Только если у вас постоянный (статический) IP: у большинства домашних и мобильных подключений адрес меняется, и тогда вы сами по SSH не войдёте. Адрес панели добавляется сам — она доступ не потеряет. Пусто — входить можно с любых адресов." />
      </span>
      <input
        className="input mono"
        style={{ marginTop: 4 }}
        name="ssh-allow"
        autoComplete="off"
        spellCheck={false}
        placeholder="пусто — с любых адресов"
        value={allowText}
        onChange={(e) => setAllowText(e.target.value)}
      />
      {bad.length ? <div className="notice notice-red small" style={{ marginTop: 6 }}>Не адрес: {bad.join(', ')}. Нужен IPv4 (203.0.113.7) или подсеть (203.0.113.0/24).</div> : null}
      <div className="row" style={{ gap: 8, marginTop: 8 }}>
        <button className="btn btn-secondary btn-sm" disabled={busy || !changed || bad.length > 0} onClick={confirmApply}>
          {busy ? 'Применяем и проверяем вход…' : 'Применить'}
        </button>
      </div>
    </div>
  );
}

/* Вход через промежуточный сервер (каскад). Путь до адреса этого сервера блокируют —
   люди подключаются к другому нашему серверу, а тот пересылает трафик сюда. Сайты видят
   адрес этого сервера; промежуточный ничего не расшифровывает (Reality насквозь). */
function RelayAudience({ server, value, onChange }: { server: Server; value: string[] | null; onChange: (v: string[] | null) => void }) {
  const { data } = useApp();
  const people = (data?.users ?? []).filter((u) => u.allowedServers.includes(server.id)).sort((a, b) => a.name.localeCompare(b.name, 'ru'));
  const picked = new Set(value ?? []);
  return (
    <div style={{ marginTop: 6 }}>
      <div className="row" style={{ gap: 14, flexWrap: 'wrap' }}>
        <label className="row body small" style={{ gap: 6, alignItems: 'center', cursor: 'pointer' }}>
          <input type="radio" checked={value === null} onChange={() => onChange(null)} /> Всем людям этого сервера
        </label>
        <label className="row body small" style={{ gap: 6, alignItems: 'center', cursor: 'pointer' }}>
          <input type="radio" checked={value !== null} onChange={() => onChange(value ?? [])} /> Только выбранным
        </label>
      </div>
      {value !== null ? (
        <div style={{ maxHeight: 180, overflowY: 'auto', marginTop: 6, padding: '4px 8px', border: '1px solid var(--border-inner)', borderRadius: 8 }}>
          {people.length === 0 ? <div className="small muted">У этого сервера нет людей.</div> : null}
          {people.map((u) => (
            <label key={u.id} className="row body small" style={{ gap: 6, alignItems: 'center', padding: '2px 0', cursor: 'pointer' }}>
              <input
                type="checkbox"
                checked={picked.has(u.id)}
                onChange={(e) => {
                  const next = new Set(picked);
                  if (e.target.checked) next.add(u.id);
                  else next.delete(u.id);
                  onChange([...next]);
                }}
              />
              {u.name}
              {!u.isActive ? <span className="muted"> · отключён</span> : null}
            </label>
          ))}
        </div>
      ) : null}
    </div>
  );
}

function RelayPanel({ server }: { server: Server }) {
  const { data, showToast, showConfirm, reload } = useApp();
  const servers = data?.servers ?? [];
  const relays = server.relays ?? [];
  const used = new Set(relays.map((r) => r.viaServerId));
  const candidates = servers.filter((s) => s.id !== server.id && !s.detached && !used.has(s.id));
  const [viaId, setViaId] = useState('');
  const [audience, setAudience] = useState<string[] | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [editing, setEditing] = useState<string | null>(null);
  const [editAudience, setEditAudience] = useState<string[] | null>(null);
  const nameOf = (id: string) => servers.find((s) => s.id === id)?.name ?? 'удалённый сервер';
  if (server.detached || !server.protocols.includes('xray')) return null;

  async function run(key: string, fn: () => Promise<string | null | void>) {
    setBusy(key);
    try {
      const msg = await fn();
      await reload();
      if (msg) showToast(msg);
    } catch (e) {
      showToast(e instanceof Error ? e.message : 'Не получилось');
    } finally {
      setBusy(null);
    }
  }
  const add = () =>
    run('add', async () => {
      if (audience !== null && audience.length === 0) return 'Отметьте хотя бы одного человека или выберите «Всем».';
      const r = await api.addRelay(server.id, viaId, audience);
      setViaId('');
      setAudience(null);
      const rel = (r.server.relays ?? []).find((x) => x.viaServerId === viaId);
      return rel?.ok ? `Готово: вход через «${nameOf(viaId)}» работает` : `Вход добавлен, но проверка не прошла${rel?.error ? `: ${rel.error}` : ''}`;
    });

  return (
    <div className="field" style={{ borderTop: '1px solid var(--border-inner)', paddingTop: 12 }}>
      <span className="field-label">
        Вход через другой сервер
        <Info text="Если до адреса этого сервера перестали доходить (блокируют путь), люди подключаются к другому нашему серверу, а он пересылает всё сюда. Сайты по-прежнему видят адрес этого сервера, промежуточный ничего не расшифровывает. В приложении появится отдельный сервер «<этот сервер> через <промежуточный>» — можно быстро переключиться и обратно." />
      </span>
      {relays.map((r) => {
        const st = r.ok === true ? { t: '✓ работает', c: 'var(--green-fg, #2a9d3c)' } : r.ok === false ? { t: `✗ ${r.error ?? 'не работает'}`, c: 'var(--red-fg, #c0392b)' } : { t: 'ещё не проверялся', c: 'var(--muted-fg, #888)' };
        const who = r.userIds?.length ? `${r.userIds.length} ${plural(r.userIds.length, 'человеку', 'людям', 'людям')}` : 'всем людям сервера';
        return (
          <div key={r.id} style={{ padding: '8px 0', borderBottom: '1px dashed var(--border-inner)' }}>
            <div className="body small" style={{ fontWeight: 600 }}>
              через «{nameOf(r.viaServerId)}» · порт {r.port}
            </div>
            <div className="body small" style={{ color: st.c }}>
              {st.t}
              {r.checkedAt ? <span className="muted"> · проверено {fmtAt(r.checkedAt)}</span> : null}
            </div>
            <div className="row" style={{ gap: 10, alignItems: 'center', marginTop: 4 }}>
              <Toggle
                on={r.enabled}
                ariaLabel="Показывать людям"
                onChange={(v) => void run(r.id, async () => (await api.updateRelay(server.id, r.id, { enabled: v }), v ? 'Вход показывается в подписках' : 'Вход скрыт из подписок'))}
              />
              <span className="body small">Показывать: {r.enabled ? who : 'никому (скрыт)'}</span>
            </div>
            {editing === r.id ? (
              <>
                <RelayAudience server={server} value={editAudience} onChange={setEditAudience} />
                <div className="row" style={{ gap: 8, marginTop: 6 }}>
                  <button
                    className="btn btn-secondary btn-sm"
                    disabled={busy !== null || (editAudience !== null && editAudience.length === 0)}
                    onClick={() =>
                      void run(r.id, async () => {
                        await api.updateRelay(server.id, r.id, { userIds: editAudience });
                        setEditing(null);
                        return 'Сохранено';
                      })
                    }
                  >
                    Сохранить
                  </button>
                  <button className="btn btn-outline btn-sm" onClick={() => setEditing(null)}>
                    Отмена
                  </button>
                </div>
              </>
            ) : null}
            <div className="row" style={{ gap: 8, marginTop: 6, flexWrap: 'wrap' }}>
              <button className="btn btn-secondary btn-sm" disabled={busy !== null} onClick={() => void run(r.id, async () => {
                const x = await api.checkRelay(server.id, r.id);
                const rel = (x.server.relays ?? []).find((y) => y.id === r.id);
                return rel?.ok ? 'Цепочка работает' : `Не работает${rel?.error ? `: ${rel.error}` : ''}`;
              })}>
                {busy === r.id ? 'Минутку…' : 'Проверить'}
              </button>
              {editing !== r.id ? (
                <button className="btn btn-outline btn-sm" disabled={busy !== null} onClick={() => { setEditAudience(r.userIds?.length ? r.userIds : null); setEditing(r.id); }}>
                  Кому показывать
                </button>
              ) : null}
              <button
                className="btn btn-danger-outline btn-sm"
                disabled={busy !== null}
                onClick={() =>
                  showConfirm({
                    title: `Убрать вход через «${nameOf(r.viaServerId)}»?`,
                    text: 'Вариант «… через …» пропадёт из подписок при следующем обновлении, перенаправление на промежуточном сервере снимется. Сам этот сервер не меняется.',
                    confirmLabel: 'Убрать',
                    onConfirm: () => void run(r.id, async () => (await api.removeRelay(server.id, r.id)).warning ?? 'Вход убран'),
                  })
                }
              >
                Убрать
              </button>
            </div>
          </div>
        );
      })}
      {candidates.length ? (
        <div style={{ marginTop: 8 }}>
          <div className="row" style={{ gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
            <select className="input" style={{ maxWidth: 260 }} value={viaId} onChange={(e) => setViaId(e.target.value)}>
              <option value="">Через какой сервер…</option>
              {candidates.map((s) => (
                <option key={s.id} value={s.id}>
                  {[s.flagEmoji, s.name].filter(Boolean).join(' ')}
                </option>
              ))}
            </select>
            <button className="btn btn-secondary btn-sm" disabled={!viaId || busy !== null} onClick={() => void add()}>
              {busy === 'add' ? 'Настраиваем и проверяем…' : 'Добавить вход'}
            </button>
          </div>
          {viaId ? (
            <>
              <RelayAudience server={server} value={audience} onChange={setAudience} />
              <div className="body small muted" style={{ marginTop: 6 }}>
                На «{nameOf(viaId)}» откроется отдельный порт. Трафик таких подключений проходит через него дважды (вход и выход) — учитывайте лимит трафика и процессор у хостера.
              </div>
            </>
          ) : null}
        </div>
      ) : relays.length === 0 ? (
        <div className="body small muted">Нужен ещё хотя бы один подключённый сервер.</div>
      ) : null}
    </div>
  );
}

/* Маска Reality — сайт, под который сервер маскируется (его имя видно в каждом подключении,
   а при проверке сервера отвечает настоящий сайт). Проверенные 03.11.2026 с серверов в
   Финляндии и Франции: TLS 1.3 + HTTP/2, нет в списках РКН. Лучше разные маски на разных
   серверах. Российские сайты на зарубежном сервере выглядят подозрительно. */
const MASK_PRESETS = ['www.lenovo.com', 'www.asus.com', 'www.samsung.com', 'www.lg.com', 'www.hp.com', 'www.dell.com', 'www.ikea.com', 'www.bosch.com'];

function MaskPanel({ server }: { server: Server }) {
  const { showToast, showConfirm, reload } = useApp();
  const mask = server.realityMask;
  const [value, setValue] = useState('');
  const [busy, setBusy] = useState(false);
  if (!mask?.sni)
    return (
      <div className="card" style={{ padding: '10px 14px' }}>
        <span className="field-label">Маска (сайт, под который маскируется сервер)</span>
        <div className="body small muted">Появится после установки Xray на сервер.</div>
      </div>
    );
  const next = value.trim().toLowerCase();

  function change() {
    showConfirm({
      title: `Сменить маску на ${next}?`,
      text: `Было: ${mask!.sni} → станет: ${next}. Нажмите «Сменить» — панель проверит сайт с сервера и переключит. Прежняя маска ещё поработает, пока приложения не обновят подписку (Happ — раз в 12 часов, приложение NoVPN — при запуске); отключите её кнопкой через неделю.`,
      confirmLabel: 'Сменить',
      onConfirm: async () => {
        setBusy(true);
        try {
          const r = await api.changeServerMask(server.id, next, true);
          showToast(r.unchanged ? 'Маска уже такая' : `Маска: ${r.sni}${r.links ? ` · обновлено ссылок: ${r.links}` : ''}`);
          setValue('');
          await reload();
        } catch (e) {
          showToast(e instanceof Error ? e.message : 'Не удалось сменить маску');
        } finally {
          setBusy(false);
        }
      },
    });
  }

  return (
    <div className="card" style={{ padding: '10px 14px' }}>
      <span className="field-label">
        Маска
        <Info text="Сайт, под который маскируется сервер: его имя видно в каждом подключении, а при проверке сервера отвечает настоящий сайт. Лучше разные маски на разных серверах; российский сайт на зарубежном сервере выглядит подозрительно." />
      </span>
      <div className="body small mono">Сейчас: <b>{mask.sni}</b></div>
      {mask.legacy.map((m) => (
        <div key={m.sni} className="body small muted" style={{ display: 'flex', gap: 8, alignItems: 'center', marginTop: 6, flexWrap: 'wrap' }}>
          <span>
            Ещё принимается прежняя: <span className="mono">{m.sni}</span> (с {fmtAt(m.since)})
          </span>
          <button
            className="btn btn-outline btn-sm"
            disabled={busy}
            onClick={() =>
              showConfirm({
                title: 'Отключить прежнюю маску?',
                text: `Приложения, которые ещё не обновили подписку, перестанут подключаться к «${server.name}». Обычно хватает недели после смены маски.`,
                confirmLabel: 'Отключить',
                onConfirm: async () => {
                  await api.disableLegacyMask(server.id, m.sni);
                  showToast(`Прежняя маска ${m.sni} отключена`);
                  await reload();
                },
              })
            }
          >
            Отключить
          </button>
        </div>
      ))}
      <div className="row" style={{ gap: 8, marginTop: 8, flexWrap: 'wrap' }}>
        {/* Не логин: без этого браузер вставлял сюда сохранённое имя «admin» (ниже поле пароля SSH). */}
        <input className="input mono" style={{ maxWidth: 240 }} placeholder="www.asus.com" name="reality-mask" autoComplete="off" spellCheck={false} value={value} onChange={(e) => setValue(e.target.value)} />
        <button className="btn btn-secondary btn-sm" disabled={busy || !next || next === mask.sni} onClick={change}>
          {busy ? 'Проверяем сайт и меняем…' : 'Сменить маску'}
        </button>
      </div>
      <div className="row" style={{ gap: 6, marginTop: 6, flexWrap: 'wrap' }}>
        {MASK_PRESETS.filter((p) => p !== mask.sni).map((p) => (
          <button key={p} className="btn btn-outline btn-sm mono" onClick={() => setValue(p)}>{p}</button>
        ))}
      </div>
      <div className="body small muted" style={{ marginTop: 6 }}>Ключи и конфиги не меняются, людям ничего нажимать не нужно.</div>
    </div>
  );
}

const fmtMbps = (v: number): string => (v >= 1000 ? `${(v / 1000).toFixed(2)} Гбит/с` : `${Math.round(v)} Мбит/с`);
const fmtAt = (iso: string): string =>
  new Date(iso).toLocaleString('ru-RU', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });

/* Тест скорости: OpenSpeedTest в Docker на самом сервере. Меряет реальный канал между
   браузером админа и этим сервером — не «нарисованные» цифры, а потолок того, что даст
   VPN. Порт открыт только адресам из списка; «Открыть тест» сам добавляет текущий.
   Второй режим — самотест: сервер сам меряет свой канал до узла Speedtest, потому что
   тест из браузера упирается в домашний интернет админа, а не в сервер. */
function SpeedtestPanel({ server }: { server: Server }) {
  const { showToast, showConfirm, reload } = useApp();
  const st = server.speedtest ?? null;
  const tests = server.selfTests ?? [];
  const allowKey = (st?.allow ?? []).join(',');
  const [busy, setBusy] = useState<null | 'install' | 'open' | 'allow' | 'remove'>(null);
  const [selfBusy, setSelfBusy] = useState(false);
  const [port, setPort] = useState('');
  const [allowText, setAllowText] = useState(allowKey.split(',').filter(Boolean).join('\n'));
  const [myIp, setMyIp] = useState<string | null>(null);
  useEffect(() => {
    setAllowText(allowKey.split(',').filter(Boolean).join('\n'));
  }, [server.id, allowKey]);
  useEffect(() => {
    // С id сервера: если панель видит только локальный адрес админа (общая локалка),
    // она переспросит сервер, с какого публичного адреса к нему приходит.
    void api.myIp(server.id).then((r) => setMyIp(r.ip)).catch(() => null);
  }, [server.id]);
  const parse = () => allowText.split(/[\s,;]+/).map((s) => s.trim()).filter(Boolean);
  const fail = (e: unknown) => showToast(e instanceof Error ? e.message : 'Не получилось');

  async function run(kind: 'install' | 'allow' | 'remove', fn: () => Promise<unknown>, ok: string) {
    setBusy(kind);
    try {
      await fn();
      await reload();
      showToast(ok);
    } catch (e) {
      fail(e);
    } finally {
      setBusy(null);
    }
  }
  async function selfTest() {
    setSelfBusy(true);
    try {
      const r = await api.speedtestSelf(server.id);
      await reload();
      showToast(`Сервер: ↓ ${fmtMbps(r.result.downloadMbps)} · ↑ ${fmtMbps(r.result.uploadMbps)}`);
    } catch (e) {
      fail(e);
    } finally {
      setSelfBusy(false);
    }
  }
  async function open() {
    // Вкладку открываем ДО запроса — иначе браузер сочтёт её всплывающей и заблокирует.
    const w = window.open('', '_blank');
    setBusy('open');
    try {
      const r = await api.speedtestOpen(server.id);
      if (w) w.location.href = r.url;
      else window.open(r.url, '_blank');
      await reload();
    } catch (e) {
      w?.close();
      fail(e);
    } finally {
      setBusy(null);
    }
  }
  return (
    <div className="field" style={{ borderTop: '1px solid var(--border-inner)', paddingTop: 12 }}>
      <span className="field-label">Тест скорости</span>
      {!st ? (
        <>
          <span className="small muted">
            Поставит OpenSpeedTest в Docker на сам сервер. Тест идёт из вашего браузера прямо к серверу — реальный
            канал, без VPN и посредников. Страница теста будет открыта только адресам из списка ниже.
          </span>
          <Field label="Порт страницы теста" hint="Пусто — 3000 или ближайший свободный; занятость проверяется на сервере.">
            <input
              className="input mono"
              style={{ maxWidth: 160 }}
              inputMode="numeric"
              placeholder="3000"
              value={port}
              onChange={(e) => setPort(e.target.value.replace(/\D/g, '').slice(0, 5))}
            />
          </Field>
        </>
      ) : (
        <>
          <div className="body small mono">
            Порт <b>{st.port}</b> · http://{server.host}:{st.port}/
          </div>
          <span className="small muted">
            «Открыть тест» сам добавит ваш текущий адрес{myIp ? ` (${myIp})` : ''} в список и откроет страницу в новой
            вкладке. Тест меряет канал между этим браузером и сервером.
          </span>
        </>
      )}
      <Field
        label="Разрешённые адреса (по одному в строке: IPv4 или подсеть 1.2.3.0/24)"
        hint="Пусто — тест закрыт для всех. Остальным адресам порт закрыт на уровне файрвола сервера."
      >
        <textarea
          className="textarea mono"
          style={{ minHeight: 70, fontSize: 12 }}
          spellCheck={false}
          placeholder={myIp ?? '1.2.3.4'}
          value={allowText}
          onChange={(e) => setAllowText(e.target.value)}
        />
      </Field>
      <div className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
        {myIp && !parse().includes(myIp) ? (
          <button className="btn btn-outline btn-sm" disabled={!!busy} onClick={() => setAllowText((t) => (t.trim() ? `${t.trim()}\n${myIp}` : myIp))}>
            + Мой адрес {myIp}
          </button>
        ) : null}
        {!st ? (
          <button
            className="btn btn-secondary btn-sm"
            disabled={!!busy}
            onClick={() =>
              showConfirm({
                title: 'Установить тест скорости?',
                text: 'Панель по SSH запустит контейнер OpenSpeedTest и закроет его порт для всех, кроме адресов из списка. Занимает около минуты.',
                confirmLabel: 'Установить',
                onConfirm: () =>
                  void run('install', () => api.speedtestInstall(server.id, parse(), port.trim() ? Number(port) : undefined), 'Тест скорости установлен'),
              })
            }
          >
            {busy === 'install' ? 'Устанавливаем…' : 'Установить'}
          </button>
        ) : (
          <>
            <button className="btn btn-primary btn-sm" disabled={!!busy} onClick={() => void open()}>
              {busy === 'open' ? 'Открываем…' : 'Открыть тест'}
            </button>
            <button className="btn btn-secondary btn-sm" disabled={!!busy} onClick={() => void run('allow', () => api.speedtestAllow(server.id, parse()), 'Список адресов применён')}>
              {busy === 'allow' ? 'Применяем…' : 'Применить список'}
            </button>
            <button
              className="btn btn-danger-outline btn-sm"
              disabled={!!busy}
              onClick={() =>
                showConfirm({
                  title: 'Удалить тест скорости?',
                  text: 'Контейнер и правила файрвола будут убраны с сервера.',
                  confirmLabel: 'Удалить',
                  onConfirm: () => void run('remove', () => api.speedtestRemove(server.id), 'Тест скорости удалён'),
                })
              }
            >
              Удалить
            </button>
          </>
        )}
      </div>

      {/* Самотест: сервер меряет СВОЙ канал — потолок сервера, а не домашнего интернета */}
      <div style={{ marginTop: 14, paddingTop: 10, borderTop: '1px dashed var(--border-inner)' }}>
        <div className="field-label">Самотест сервера</div>
        <span className="small muted">
          Сервер сам меряет свой канал: 8 параллельных потоков до Cloudflare, Scaleway Paris (чистый HTTP, без
          шифрования) и OVH, скачивание и отдача по 12 секунд. Это потолок самого сервера, он не зависит от вашего
          домашнего интернета. Рядом показывается загрузка процессора во время теста: если она под 100%, упёрлись
          в CPU, а не в канал. Занимает около 40 секунд, ничего на сервер не ставит.
        </span>
        <div className="row" style={{ gap: 8, marginTop: 6 }}>
          <button className="btn btn-secondary btn-sm" disabled={!!busy || selfBusy} onClick={() => void selfTest()}>
            {selfBusy ? 'Меряем… (около минуты)' : 'Запустить самотест'}
          </button>
        </div>
        {tests.length ? (
          <div className="stack" style={{ gap: 4, marginTop: 8 }}>
            {tests.map((t, i) => (
              <div key={t.at} className="body small" style={{ display: 'flex', gap: 12, flexWrap: 'wrap', opacity: i === 0 ? 1 : 0.65 }}>
                <span className="mono muted" style={{ minWidth: 112 }}>{fmtAt(t.at)}</span>
                <span>
                  ↓ <b>{fmtMbps(t.downloadMbps)}</b>
                </span>
                <span>
                  ↑ <b>{fmtMbps(t.uploadMbps)}</b>
                </span>
                {t.pingMs != null ? <span>{t.pingMs} мс</span> : null}
                {t.cpuPct != null ? (
                  <span style={{ color: t.cpuPct >= 90 ? 'var(--danger, #d0483e)' : undefined }} title="Загрузка процессора сервера во время скачивания">
                    CPU {t.cpuPct}%{t.cpuPct >= 90 ? ' — упёрлись в процессор, не в сеть' : ''}
                  </span>
                ) : null}
                <span className="muted">
                  {[t.server, t.isp].filter(Boolean).join(' · ')}
                  {t.tool !== 'cloudflare' ? ` · ${t.tool}` : ''}
                </span>
                {t.note ? <span className="muted" style={{ flexBasis: '100%' }}>{t.note}</span> : null}
              </div>
            ))}
          </div>
        ) : null}
      </div>
    </div>
  );
}

function ServerEditForm({ server, onClose }: { server: Server; onClose: () => void }) {
  const { editServer, showToast, reload, showConfirm, deleteServer } = useApp();
  const [provBusy, setProvBusy] = useState<string | null>(null);
  // Текущий шаг установки («Шаг 2 из 4: …») — чтобы долгая установка не выглядела зависшей.
  const [provMsg, setProvMsg] = useState<string | null>(null);

  function reinstall() {
    showConfirm({
      title: 'Установить / переустановить ПО?',
      text:
        'Установит по SSH xray/AmneziaWG (и прокси, если включены). Операция занимает несколько минут. ' +
        'Если ключи сервера сохранены в панели — ранее выданные конфиги продолжат работать; иначе их придётся перевыпустить.',
      confirmLabel: 'Установить',
      onConfirm: () => runReinstall(),
    });
  }
  async function runReinstall() {
    setProvBusy('install');
    setProvMsg('Запуск установки…');
    const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
    try {
      const comps = server.protocols.length ? (server.protocols as string[]) : ['xray', 'amneziawg'];
      await api.provisionServer(server.id, comps);
      const started = Date.now();
      for (;;) {
        await sleep(4000);
        // Сборка AmneziaWG из исходников на слабом сервере идёт минутами — ждём с запасом.
        if (Date.now() - started > 20 * 60 * 1000) throw new Error('Установка заняла слишком долго — проверьте сервер кнопкой «Проверить установку».');
        const st = await api.provisionStatus(server.id);
        if (st.message) setProvMsg(st.message);
        if (st.state === 'done') {
          await reload();
          showToast(st.message || (st.restored ? 'Переустановлено, ключи восстановлены' : 'Установка завершена'));
          return;
        }
        if (st.state === 'error') {
          await reload();
          throw new Error(st.message);
        }
      }
    } catch (e) {
      showToast(e instanceof Error ? e.message : 'Ошибка установки');
    } finally {
      setProvBusy(null);
      setProvMsg(null);
    }
  }
  function uninstall(purge: boolean) {
    showConfirm({
      title: purge ? 'Удалить ПО и ключи?' : 'Удалить ПО с сервера?',
      text: purge
        ? 'С сервера будут удалены xray/awg/прокси И забыты ключи домена — восстановление по домену станет невозможным. Пользователи и коды в панели остаются.'
        : 'С сервера будет удалено ПО (xray/awg/прокси). Ключи домена сохранятся — можно переустановить с восстановлением. Пользователи и коды остаются.',
      confirmLabel: 'Удалить',
      danger: true,
      onConfirm: async () => {
        setProvBusy('uninstall');
        try {
          await api.uninstallServer(server.id, purge);
          await reload();
          showToast('ПО удалено с сервера');
        } catch (e) {
          showToast(e instanceof Error ? e.message : 'Ошибка удаления');
        } finally {
          setProvBusy(null);
        }
      },
    });
  }

  const [pxHttp, setPxHttp] = useState(server.protocols.includes('http'));
  const [pxHttps, setPxHttps] = useState((server.protocols as string[]).includes('https'));
  const [pxSocks, setPxSocks] = useState(server.protocols.includes('socks5'));
  const [pxBusy, setPxBusy] = useState(false);
  const [pxResult, setPxResult] = useState<ServerProxyConfig | null>(null);
  const [pxErr, setPxErr] = useState<string | null>(null);
  // HTTPS доступен только на домене (certbot). Гейтим по СОХРАНЁННОМУ адресу — именно
  // его использует certbot на бэке; впишешь домен и сохранишь — опция включится.
  const httpsOk = hostIsDomain(server.host);

  function installProxies() {
    if (!pxHttp && !(pxHttps && httpsOk) && !pxSocks) {
      setPxErr('Отметьте хотя бы один тип прокси.');
      return;
    }
    if (pxHttps && !httpsOk) {
      setPxErr('HTTPS-прокси требует домен сервера (не IP). Впишите домен и сохраните сервер.');
      return;
    }
    setPxErr(null);
    showConfirm({
      title: 'Установить прокси на сервере?',
      text:
        'Панель по SSH соберёт на сервере 3proxy и настроит выбранные типы.' +
        (pxHttps ? ' Для HTTPS дополнительно поставит certbot/stunnel и выпустит TLS-сертификат (нужен домен и свободный порт 80).' : '') +
        ' Операция занимает несколько минут.',
      confirmLabel: 'Установить',
      onConfirm: () => runInstallProxies(),
    });
  }
  async function runInstallProxies() {
    setPxBusy(true);
    setPxErr(null);
    try {
      const r = await api.installServerProxies(server.id, { http: pxHttp, https: pxHttps && httpsOk, socks: pxSocks });
      setPxResult(r.proxy);
      await reload();
      showToast('Прокси установлены');
    } catch (e) {
      setPxErr(e instanceof Error ? e.message : 'Не удалось установить прокси');
    } finally {
      setPxBusy(false);
    }
  }
  async function showExisting() {
    try {
      const r = await api.getServerProxy(server.id);
      if (r.proxy) setPxResult(r.proxy);
      else setPxErr('Прокси ещё не установлены на этом сервере.');
    } catch {
      setPxErr('Не удалось получить данные прокси.');
    }
  }
  const [name, setName] = useState(server.name);
  const [country, setCountry] = useState(server.country ?? '');
  const [flagEmoji, setFlagEmoji] = useState(server.flagEmoji ?? '');
  const [vpnHost, setVpnHost] = useState(server.host);
  const [sshPort, setSshPort] = useState('22');
  const [sshUser, setSshUser] = useState('root');
  const [sshAuth, setSshAuth] = useState<'password' | 'key'>('password');
  const [secret, setSecret] = useState('');
  const [protocols, setProtocols] = useState<Proto[]>(server.protocols as Proto[]);
  const [xPub, setXPub] = useState('');
  const [xSid, setXSid] = useState('');
  const [xSni, setXSni] = useState('');
  const [awgPub, setAwgPub] = useState('');
  const [saving, setSaving] = useState(false);

  const toggle = (p: Proto) => setProtocols((prev) => (prev.includes(p) ? prev.filter((x) => x !== p) : [...prev, p]));

  async function save() {
    setSaving(true);
    try {
      const serverKeys =
        xPub || xSid || xSni || awgPub
          ? { xrayRealityPubKey: xPub || undefined, xrayShortId: xSid || undefined, xraySni: xSni || undefined, awgServerPubKey: awgPub || undefined }
          : undefined;
      // SSH-поля (порт/пользователь/метод/секрет) шлём ТОЛЬКО когда админ ввёл новый
      // секрет, т.е. осознанно задаёт SSH-доступ. Иначе форма затирала бы реальные
      // порт/пользователя дефолтами 22/root (они не подгружаются в форму по соображениям
      // безопасности) при любой правке — напр. смене названия. Бэкенд поля с undefined
      // не трогает, так что существующий SSH-доступ сохраняется.
      const sshCreds = secret.trim();
      await editServer(server.id, {
        name: name.trim() || server.name,
        country: country.trim() || null,
        flagEmoji: flagEmoji || null,
        vpnHost: vpnHost.trim() || server.host,
        ...(sshCreds
          ? { sshPort: parseInt(sshPort, 10) || 22, sshUser: sshUser.trim() || 'root', authMethod: sshAuth, secret: sshCreds }
          : {}),
        components: protocols,
        serverKeys,
      });
      showToast('Сервер изменён');
      onClose();
    } catch (e) {
      showToast(e instanceof Error ? e.message : 'Не удалось сохранить сервер');
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="stack" style={{ gap: 12, borderTop: '1px solid var(--border-inner)', paddingTop: 12 }}>
      <div className="grid-2">
        <Field label="Название"><input className="input" value={name} onChange={(e) => setName(e.target.value)} /></Field>
        <Field label="Страна (флаг)">
          <select className="select" value={country} onChange={(e) => setCountry(e.target.value)}>
            <option value="">— не указана —</option>
            {COUNTRIES.map((c) => (
              <option key={c.code} value={countryValue(c)}>
                {c.flag} {c.name}
              </option>
            ))}
            {country && !COUNTRIES.some((c) => countryValue(c) === country) ? (
              <option value={country}>{country}</option>
            ) : null}
          </select>
        </Field>
        <Field label="Значок в подписке" hint="Свой значок вместо флага страны (напр. 🏠). Пусто = флаг.">
          <div className="chip-row">
            {['', '🏠', '⭐', '🚀', '🔒', '🌐', '⚡', '🛡️'].map((e) => (
              <Chip key={e || 'none'} label={e || 'флаг'} size="sm" active={flagEmoji === e} onClick={() => setFlagEmoji(e)} />
            ))}
          </div>
        </Field>
      </div>

      {/* Маршрутизация — то, ради чего открывают сервер: сразу под названием, без прокрутки. */}
      <EndpointConfigPanel server={server} />

      {/* Маска Reality — на виду: её меняют, когда сервер начинают блокировать. */}
      <MaskPanel server={server} />

      {/* Техническая часть — свёрнута: домен и SSH, протоколы, ключи, прокси, установка ПО,
          порты. Меняется редко; всё, что нужно каждый день, выше. */}
      <details className="card" style={{ padding: '10px 14px' }}>
        <summary style={{ cursor: 'pointer', fontWeight: 600, fontSize: 14 }}>
          Техническая часть — домен и SSH, протоколы, ключи, прокси, установка ПО, порты
        </summary>
      <div className="grid-2" style={{ marginTop: 10 }}>
        <Field label="Домен или IP (VPN-endpoint)"><input className="input mono" value={vpnHost} onChange={(e) => setVpnHost(e.target.value)} /></Field>
        <Field label="SSH-порт"><input className="input" inputMode="numeric" value={sshPort} onChange={(e) => setSshPort(e.target.value.replace(/\D/g, ''))} /></Field>
        <Field label="SSH-пользователь"><input className="input" name="ssh-user" autoComplete="off" value={sshUser} onChange={(e) => setSshUser(e.target.value)} /></Field>
        <Field label="Способ входа по SSH">
          <div className="chip-row">
            <Chip label="Пароль" size="sm" active={sshAuth === 'password'} onClick={() => setSshAuth('password')} />
            <Chip label="Приватный ключ" size="sm" active={sshAuth === 'key'} onClick={() => setSshAuth('key')} />
          </div>
        </Field>
      </div>
      <Field label={sshAuth === 'key' ? 'Новый приватный ключ (пусто = не менять)' : 'Новый SSH-пароль (пусто = не менять)'}>
        {sshAuth === 'key' ? (
          <textarea className="textarea mono" rows={4} value={secret} onChange={(e) => setSecret(e.target.value)} placeholder="-----BEGIN OPENSSH PRIVATE KEY-----" />
        ) : (
          <input className="input" type="password" name="ssh-password" autoComplete="new-password" value={secret} onChange={(e) => setSecret(e.target.value)} placeholder="••••••" />
        )}
      </Field>

      <div className="field">
        <span className="field-label">VPN-протоколы этого сервера</span>
        <div className="chip-row">
          {(['xray', 'amneziawg'] as Proto[]).map((p) => (
            <Chip key={p} label={PROTOCOL_LABELS[p]} size="sm" active={protocols.includes(p)} onClick={() => toggle(p)} />
          ))}
        </div>
        <span className="small muted">
          Для нового сервера просто нажмите «Установить / переустановить ПО» ниже — панель сама поставит
          отмеченные протоколы. Отмечать вручную нужно, только если регистрируете УЖЕ установленный сервер
          (тогда впишите его серверные ключи ниже). Прокси настраиваются отдельным блоком.
        </span>
      </div>

      <details>
        <summary className="small muted" style={{ cursor: 'pointer' }}>Серверные ключи (заполните при добавлении протокола; пусто = не менять)</summary>
        <div className="grid-2" style={{ marginTop: 10 }}>
          <Field label="Xray Reality pubkey"><input className="input mono" value={xPub} onChange={(e) => setXPub(e.target.value)} placeholder="pbk…" /></Field>
          <Field label="Xray shortId"><input className="input mono" value={xSid} onChange={(e) => setXSid(e.target.value)} placeholder="sid…" /></Field>
          <Field label="Xray SNI"><input className="input mono" value={xSni} onChange={(e) => setXSni(e.target.value)} placeholder="www.microsoft.com" /></Field>
          <Field label="AmneziaWG server pubkey"><input className="input mono" value={awgPub} onChange={(e) => setAwgPub(e.target.value)} placeholder="awg pubkey…" /></Field>
        </div>
      </details>

      {/* Прокси-комплект — реальная установка по SSH */}
      <div className="field" style={{ borderTop: '1px solid var(--border-inner)', paddingTop: 12 }}>
        <span className="field-label">Прокси на сервере (устанавливаются реально по SSH)</span>
        <div className="chip-row">
          <Chip label="HTTP" size="sm" active={pxHttp} onClick={() => setPxHttp((v) => !v)} />
          <Chip
            label="HTTPS"
            size="sm"
            active={pxHttps && httpsOk}
            disabled={!httpsOk}
            onClick={() => { if (httpsOk) setPxHttps((v) => !v); }}
          />
          <Chip label="SOCKS5" size="sm" active={pxSocks} onClick={() => setPxSocks((v) => !v)} />
        </div>
        <span className="small muted">
          3proxy (HTTP/SOCKS5) + certbot/stunnel (HTTPS).
        </span>
        {!httpsOk ? (
          <div className="body small muted" style={{ marginTop: 6 }}>
            HTTPS-прокси доступен только когда адрес сервера — <b>домен</b> (сейчас указан
            IP). Впишите домен в поле «{'Домен или IP'}» выше, сохраните сервер — и опция
            включится. HTTP/SOCKS5 работают и на IP.
          </div>
        ) : pxHttps ? (
          <div className="notice notice-amber small" style={{ marginTop: 6 }}>
            <b>Для HTTPS-прокси нужен свободный порт 80.</b> По домену сервера certbot
            выпустит TLS-сертификат; на время выпуска порт <b>80</b> должен быть свободен
            (панель откроет его в файрволе автоматически). HTTPS-прокси слушает порт 8443.
          </div>
        ) : null}
        {pxErr ? <div className="notice notice-red small">{pxErr}</div> : null}
        {pxResult ? <ProxyBox proxy={pxResult} /> : null}
        <div className="row" style={{ gap: 8, marginTop: 8 }}>
          <button className="btn btn-secondary btn-sm" disabled={pxBusy} onClick={() => void installProxies()}>
            {pxBusy ? 'Устанавливаем… (до нескольких минут)' : 'Установить / обновить прокси'}
          </button>
          <button className="btn btn-outline btn-sm" onClick={() => void showExisting()}>
            Показать текущие
          </button>
        </div>
      </div>

      {/* Установка/переустановка ПО по SSH */}
      <div className="field" style={{ borderTop: '1px solid var(--border-inner)', paddingTop: 12 }}>
        <span className="field-label">Установка ПО на сервере (по SSH)</span>
        <div className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
          <button className="btn btn-secondary btn-sm" disabled={!!provBusy} onClick={() => void reinstall()}>
            {provBusy === 'install' ? 'Устанавливаем… (до нескольких минут)' : 'Установить / переустановить ПО'}
          </button>
          <button className="btn btn-outline btn-sm" disabled={!!provBusy} onClick={() => uninstall(false)}>
            Удалить ПО (ключи сохранить)
          </button>
          <button className="btn btn-danger-outline btn-sm" disabled={!!provBusy} onClick={() => uninstall(true)}>
            Удалить ПО и ключи
          </button>
          <button
            className="btn btn-outline btn-sm"
            disabled={!!provBusy}
            title="Залить на сервер все выданные конфиги из панели. Лечит случай «в панели конфиг есть, а подключиться нельзя» (пир потерялся на сервере)."
            onClick={async () => {
              setProvBusy('resync');
              try {
                const r = await api.resyncDevices(server.id);
                showToast(r.message ?? `Синхронизировано: Xray ${r.xray}, AmneziaWG ${r.awg}`);
              } catch (e) {
                showToast(e instanceof Error ? e.message : 'Не удалось синхронизировать');
              } finally {
                setProvBusy(null);
              }
            }}
          >
            {provBusy === 'resync' ? 'Синхронизирую…' : 'Синхронизировать конфиги'}
          </button>
        </div>
        {provBusy === 'install' && provMsg ? <div className="body small" style={{ marginTop: 6 }}>⏳ {provMsg}</div> : null}
        <InstallCheckView server={server} disabled={!!provBusy} />
        <span className="small muted">Переустановка сохраняет ключи — выданные конфиги продолжают работать.</span>
      </div>

      {/* Публичные порты endpoint'а */}
      {server.ports ? (
        <div className="field" style={{ borderTop: '1px solid var(--border-inner)', paddingTop: 12 }}>
          <span className="field-label">Публичные порты</span>
          <div className="body small mono" style={{ display: 'flex', gap: 14, flexWrap: 'wrap' }}>
            <span>Xray: <b>{server.ports.xray}</b></span>
            <span>AmneziaWG: <b>{server.ports.awg}</b> UDP</span>
          </div>
          {server.legacyPorts && server.legacyPorts.length > 0 ? (
            <div className="body small muted" style={{ marginTop: 6 }}>
              Совместимость (старые порты, работают через alias): {server.legacyPorts.map((l) => `${l.proto}:${l.port}`).join(', ')}
            </div>
          ) : null}
          <div className="body small muted" style={{ marginTop: 6 }}>
            Порт задаётся при установке. Смена порта — через переустановку с указанием порта;
            старый порт можно оставить для совместимости, чтобы уже выданные конфиги не сломались.
          </div>
        </div>
      ) : null}

      {/* SSH hardening: перевод на вход по ключу */}
      <SshHardenPanel server={server} />

      {/* Защита SSH: блокировка подбора пароля, вход только с адресов */}
      <SshGuardPanel server={server} />

      {/* Тест скорости между админом и этим сервером */}
      <SpeedtestPanel server={server} />

      {/* Вход через промежуточный сервер (каскад) */}
      <RelayPanel server={server} />

        {/* Отвязать — редкое действие: бокс уходит, endpoint (домен, порты, ключи, конфиги) остаётся. */}
        <div className="field" style={{ borderTop: '1px solid var(--border-inner)', paddingTop: 12 }}>
          <span className="field-label">Отвязать физический сервер</span>
          <span className="small muted">Домен, порты, ключи и все выданные конфиги сохранятся; SSH-доступ будет очищен. Для переезда на другой бокс используйте «Перенести».</span>
          <div>
            <button
              className="btn btn-outline btn-sm"
              onClick={() =>
                showConfirm({
                  title: 'Отвязать сервер?',
                  text: `«${server.name}» будет отвязан, но endpoint (домен ${server.host}, порты, ключи) и все выданные конфиги СОХРАНЯТСЯ. Позже можно подключить новый сервер на тот же домен — старые конфиги снова заработают.`,
                  confirmLabel: 'Отвязать',
                  onConfirm: async () => {
                    await deleteServer(server.id, false);
                    showToast('Сервер отвязан (endpoint сохранён)');
                  },
                })
              }
            >
              Отвязать
            </button>
          </div>
        </div>
      </details>

      <div className="row" style={{ gap: 8 }}>
        <button className="btn btn-primary btn-sm" disabled={saving} onClick={() => void save()}>
          {saving ? 'Сохраняем…' : 'Сохранить сервер'}
        </button>
        <button className="btn btn-outline btn-sm" onClick={onClose}>Отмена</button>
      </div>
    </div>
  );
}

function Metric({ label, value, color }: { label: string; value: React.ReactNode; color?: string }) {
  return (
    <div style={{ minWidth: 0 }}>
      <div className="eyebrow" style={{ marginBottom: 4 }}>{label}</div>
      <div
        style={{
          fontSize: 15,
          fontWeight: 700,
          color: color ?? 'var(--text-primary)',
          overflow: 'hidden',
          textOverflow: 'ellipsis',
          whiteSpace: 'nowrap',
        }}
        title={typeof value === 'string' ? value : undefined}
      >
        {value}
      </div>
    </div>
  );
}

export function Servers() {
  const { data, isMobile, goAdmin, setServerAutoIssue, deleteServer, showToast, showConfirm } = useApp();
  const [editing, setEditing] = useState<string | null>(null);
  // Синхронизация конфигов вынесена в футер строки: раньше она жила только внутри
  // формы «Изменить», ниже прокси и серверных ключей, и там её никто не находил.
  const [syncing, setSyncing] = useState<string | null>(null);
  if (!data) return null;

  const servers = data.servers;
  const n = servers.length;
  const statCols = isMobile ? '1fr 1fr' : 'repeat(auto-fit, minmax(130px, 1fr))';

  return (
    <>
      <ScreenHeader
        eyebrow="Серверы"
        title={`${n} ${plural(n, 'сервер', 'сервера', 'серверов')}`}
        right={
          <button className="btn btn-primary" onClick={() => goAdmin('server-wizard')}>
            + Добавить сервер
          </button>
        }
      />

      {n === 0 ? (
        <EmptyState
          title="Серверов пока нет"
          text="Добавьте первый сервер, чтобы выдавать конфиги пользователям."
          action={
            <button className="btn btn-primary" onClick={() => goAdmin('server-wizard')}>
              + Добавить сервер
            </button>
          }
        />
      ) : (
        <div className="stack" style={{ gap: 14 }}>
          {servers.map((s) => {
            const agentV = serverAgentView(s);
            const endpointV = serverEndpointView(s);
            const dotColor = s.detached ? 'var(--text-faint, #888)' : s.agent === 'online' ? 'var(--green-dot)' : 'var(--red-fg)';
            const title = s.country ? `${s.name} · ${s.country}` : s.name;

            return (
              <div key={s.id} className="card" style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
                {/* Заголовок карточки */}
                <div className="row-between" style={{ gap: 12, alignItems: 'center' }}>
                  <div className="row" style={{ gap: 10, minWidth: 0, flexWrap: 'wrap' }}>
                    <Dot color={dotColor} />
                    <span style={{ fontWeight: 700, fontSize: 15 }}>{s.flagEmoji ? `${s.flagEmoji} ` : ''}{title}</span>
                    {s.installCheck && !s.installCheck.ok ? (
                      <span
                        className="badge"
                        style={{ background: 'var(--warn-bg, #fff3cd)', color: 'var(--warn-fg, #8a5a00)' }}
                        title={s.installCheck.error ? `Установка оборвалась: ${s.installCheck.error}` : `Самопроверка: ${s.installCheck.summary}`}
                      >
                        установлено не всё
                      </span>
                    ) : null}
                    {s.detached ? <span className="badge" style={{ background: 'var(--surface-btn-2, #333)', color: 'var(--text-muted-2)' }} title="Физический сервер отвязан. Endpoint (домен/порты/ключи/конфиги) сохранён — подключите новый сервер на тот же домен.">endpoint сохранён</span> : null}
                  </div>
                  <span
                    className="mono small"
                    style={{ color: 'var(--text-muted)', textAlign: 'right', wordBreak: 'break-all' }}
                  >
                    {s.host}
                  </span>
                </div>

                {/* Метрики */}
                <div style={{ display: 'grid', gridTemplateColumns: statCols, gap: 12 }}>
                  <Metric label="Связь с сервером" value={agentV.label} color={agentV.fg} />
                  <Metric label="VPN-адрес" value={endpointV.label} color={endpointV.fg} />

                  <Metric label="Трафик" value={gb(s.trafficGb)} />
                  <Metric label="Пользователи" value={String(s.users)} />
                  <Metric label="Синхронизация" value={rel(s.lastSyncAt)} />
                </div>

                <ComponentsRow server={s} />

                {/* Сводка маршрутизации: видна сразу, без захода в «Изменить» —
                    именно эти настройки раньше терялись в глубине формы. */}
                {s.routing ? (
                  <div
                    className="row-between"
                    style={{ gap: 12, flexWrap: 'wrap', marginTop: 12, paddingTop: 10, borderTop: '1px solid var(--border-inner)' }}
                  >
                    <div style={{ minWidth: 0 }}>
                      <div className="eyebrow" style={{ marginBottom: 4 }}>Маршрутизация</div>
                      <div className="row" style={{ gap: 8, flexWrap: 'wrap', alignItems: 'baseline' }}>
                        <b style={{ fontSize: 14, color: s.routing.profiles === 'full' ? 'var(--amber-fg)' : 'var(--text-primary)' }}>
                          {s.routing.profiles === 'both'
                            ? 'Умная маршрутизация + Полный VPN'
                            : s.routing.profiles === 'smart'
                              ? 'Только умная маршрутизация'
                              : 'Только полный VPN'}
                        </b>
                        <span className="small muted">
                          {s.routing.profiles !== 'full'
                            ? s.routing.direction === 'match-direct'
                              ? 'свой список — напрямую'
                              : s.routing.source === 'autoroute'
                                ? 'база AutoRoute'
                                : 'свой список'
                            : 'без исключений'}
                          {s.routing.ownExceptions > 0 ? ` · своих доменов: ${s.routing.ownExceptions}` : ''}
                          {' · '}LAN: {s.routing.lanAccess ? 'вкл' : 'выкл'}
                          {' · '}запасные: {s.routing.fallbackTypes === null ? 'все' : s.routing.fallbackTypes.length ? s.routing.fallbackTypes.join(', ').toUpperCase() : 'нет'}
                        </span>
                      </div>
                    </div>
                    <button className="btn btn-outline btn-sm" onClick={() => setEditing(s.id)}>Настроить</button>
                  </div>
                ) : null}

                {/* Футер */}
                <div
                  className="row-between"
                  style={{ gap: 12, flexWrap: 'wrap', borderTop: '1px solid var(--border-inner)', paddingTop: 12 }}
                >
                  <div className="row" style={{ gap: 10 }}>
                    <Toggle
                      on={s.autoIssue}
                      onChange={(v) => void setServerAutoIssue(s.id, v)}
                      ariaLabel="Автоматическая выдача"
                    />
                    <span className="small">Автоматическая выдача</span>
                  </div>
                  <div className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
                    <button
                      className="btn btn-outline btn-sm"
                      onClick={() => setEditing((cur) => (cur === s.id ? null : s.id))}
                    >
                      {editing === s.id ? 'Скрыть' : 'Изменить'}
                    </button>
                    <button
                      className="btn btn-outline btn-sm"
                      title="Перенести этот сервер на новый бокс: домен/ключи/конфиги сохраняются, меняется только машина"
                      onClick={() => goAdmin('server-migrate', { serverId: s.id })}
                    >
                      Перенести
                    </button>
                    <button
                      className="btn btn-outline btn-sm"
                      disabled={syncing === s.id}
                      title="Залить на сервер все выданные конфиги из панели. Лечит «в панели конфиг есть, а подключиться нельзя»."
                      onClick={async () => {
                        setSyncing(s.id);
                        try {
                          const r = await api.resyncDevices(s.id);
                          showToast(r.message ?? `Синхронизировано: Xray ${r.xray}, AmneziaWG ${r.awg}`);
                        } catch (e) {
                          showToast(e instanceof Error ? e.message : 'Не удалось синхронизировать');
                        } finally {
                          setSyncing(null);
                        }
                      }}
                    >
                      {syncing === s.id ? 'Синхронизирую…' : 'Синхронизировать'}
                    </button>
                    <button
                      className="btn btn-danger-outline btn-sm"
                      onClick={() =>
                        showConfirm({
                          title: 'Удалить полностью?',
                          text: `ОПАСНО: «${s.name}», его ключи endpoint'а и ВСЕ выданные на него конфиги будут удалены безвозвратно. Старые конфиги перестанут работать навсегда. Обычно нужно «Отвязать».`,
                          confirmLabel: 'Удалить полностью',
                          danger: true,
                          onConfirm: async () => {
                            await deleteServer(s.id, true);
                            showToast('Сервер и endpoint удалены');
                          },
                        })
                      }
                    >
                      Удалить
                    </button>
                  </div>
                </div>

                {editing === s.id ? <ServerEditForm server={s} onClose={() => setEditing(null)} /> : null}
              </div>
            );
          })}
        </div>
      )}
    </>
  );
}
