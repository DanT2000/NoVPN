// A3 — Создание пользователя. Форма из четырёх панелей + отправка.

import { useState } from 'react';
import type { Protocol, ProxyType } from '@novpn/shared';
import { GROUP_RULE_LABELS, GROUP_RULE_KEYS, effectiveGroupRules, hasGroupRules } from '@novpn/shared';
import { useApp } from '../store/AppStore';
import type { CreateUserInput } from '../api/types';
import { CategoryPicker, Chip, Dot, Field, Panel, ScreenHeader, Toggle } from '../components/ui';
import { DAY_MS } from '../lib/format';
import { serverAgentView } from '../lib/status';

const CATEGORIES = ['Общие', 'Семья', 'Друзья', 'Работа', 'Админ'] as const;

type DlMode = '1' | '10' | 'unlim' | 'custom';
type ExpMode = '7' | '30' | 'never' | 'custom';
type TrafMode = 'unlim' | 'custom';

const digits = (s: string) => s.replace(/\D+/g, '');
const posInt = (s: string): number | null => {
  const n = parseInt(s, 10);
  return Number.isFinite(n) && n > 0 ? n : null;
};
const posNum = (s: string): number | null => {
  const n = parseFloat(s.replace(',', '.'));
  return Number.isFinite(n) && n > 0 ? n : null;
};

export function UserCreate() {
  const { data, goAdmin, createUser } = useApp();

  const servers = data?.servers ?? [];
  // Сервер по умолчанию из настроек, иначе первый доступный.
  const firstServerId = data?.settings.defaultServerId ?? servers[0]?.id;
  const defaultProtos: Protocol[] = (data?.settings.defaultProtocols ?? ['xray', 'amneziawg']).filter(
    (p) => p === 'xray' || p === 'amneziawg',
  ) as Protocol[];

  // Основное
  const [name, setName] = useState('');
  const [comment, setComment] = useState('');
  const [category, setCategory] = useState<string>('Общие');
  const [tagsRaw, setTagsRaw] = useState('');

  // Лимиты
  const [dlMode, setDlMode] = useState<DlMode>('custom');
  const [dlCustom, setDlCustom] = useState('3');
  const [expMode, setExpMode] = useState<ExpMode>('never');
  const [expCustom, setExpCustom] = useState('');
  const [trafMode, setTrafMode] = useState<TrafMode>('unlim');
  const [trafCustom, setTrafCustom] = useState('');
  // Счёт лимита: «за всё время», если правило группы не говорит «в месяц».
  const [resetPolicy, setResetPolicy] = useState<'never' | 'monthly'>('never');
  // Права, которые задаёт группа (в этой форме их отдельных переключателей нет).
  const [priorityAccess, setPriorityAccess] = useState(false);
  const [fullAccess, setFullAccess] = useState(false);
  // «Только приложение NoVPN»: без Amnezia и прокси, чужим приложениям — сообщение.
  const [appOnly, setAppOnly] = useState(false);
  // Что подставила группа — показываем под полем «Группа».
  const [fromGroup, setFromGroup] = useState<string | null>(null);

  // Доступ
  const [allowedServers, setAllowedServers] = useState<string[]>(() => (firstServerId ? [firstServerId] : []));
  const [protocols, setProtocols] = useState<Protocol[]>(defaultProtos.length ? defaultProtos : ['xray', 'amneziawg']);
  // Прокси — отдельное разрешение (не VPN-протокол). Пользователь сможет выдать
  // их себе в кабинете, если они установлены на сервере.
  const [proxies, setProxies] = useState<ProxyType[]>([]);

  // Вход по коду — опционально. Основной способ доступа это личная ссылка,
  // код по умолчанию выключен. Сам код панель генерирует сама (нужен как
  // внутренний идентификатор), задавать его вручную незачем.
  const [codeLoginEnabled, setCodeLoginEnabled] = useState(false);
  // Свой код — опционально. Пусто → сервер сгенерирует. 6 цифр, уникальность на сервере.
  const [customCode, setCustomCode] = useState('');

  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  if (!data) return null;

  function toggleServer(id: string) {
    setAllowedServers((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]));
  }

  function changeCategory(v: string) {
    setCategory(v);
    // Новый человек в группе сразу получает её правила: подставляем их в форму.
    const g = (data?.groups ?? []).find((x) => x.name === v);
    if (!g || !hasGroupRules(g.rules)) {
      setFromGroup(null);
      // У «Приоритетного доступа» и «Полного VPN» в этой форме нет своих переключателей —
      // они приходят только из правил группы. Группу сменили на ту, где правил нет, —
      // снимаем их, иначе новый человек молча получал права прежней группы.
      setPriorityAccess(false);
      setFullAccess(false);
      return;
    }
    const r = effectiveGroupRules(g.rules);
    if (r.allowedServers) setAllowedServers([...r.allowedServers]);
    if (r.allowedProtocols) setProtocols([...r.allowedProtocols]);
    if (r.allowedProxies) setProxies([...r.allowedProxies]);
    if (r.deviceLimit !== undefined) {
      const dl = r.deviceLimit;
      setDlMode(dl == null ? 'unlim' : dl === 1 ? '1' : dl === 10 ? '10' : 'custom');
      if (dl != null && dl !== 1 && dl !== 10) setDlCustom(String(dl));
    }
    if (r.trafficLimitGb !== undefined) {
      setTrafMode(r.trafficLimitGb == null ? 'unlim' : 'custom');
      setTrafCustom(r.trafficLimitGb == null ? '' : String(r.trafficLimitGb));
    }
    setResetPolicy(r.resetPolicy ?? 'never');
    setPriorityAccess(r.priorityAccess === true);
    setFullAccess(r.fullAccess === true);
    setAppOnly(r.appOnly === true);
    setFromGroup(GROUP_RULE_KEYS.filter((k) => g.rules[k] !== undefined).map((k) => GROUP_RULE_LABELS[k]).join(', '));
  }

  function toggleProtocol(p: Protocol) {
    setProtocols((prev) => (prev.includes(p) ? prev.filter((x) => x !== p) : [...prev, p]));
  }
  function toggleProxy(p: ProxyType) {
    setProxies((prev) => (prev.includes(p) ? prev.filter((x) => x !== p) : [...prev, p]));
  }

  const protocolOptions: Array<{ key: Protocol; label: string }> = [
    { key: 'xray', label: 'Xray' },
    { key: 'amneziawg', label: 'Amnezia' },
  ];
  const proxyOptions: Array<{ key: ProxyType; label: string }> = [
    { key: 'http', label: 'HTTP' },
    { key: 'socks5', label: 'SOCKS5' },
    { key: 'https', label: 'HTTPS' },
  ];

  async function submit() {
    const effProtocols = appOnly
      ? (['xray'] as Array<'xray' | 'amneziawg'>)
      : protocols.filter((p): p is 'xray' | 'amneziawg' => p === 'xray' || p === 'amneziawg');

    if (!name.trim()) {
      setError('Укажите имя пользователя.');
      return;
    }
    if (allowedServers.length === 0) {
      setError('Выберите хотя бы один сервер.');
      return;
    }
    if (effProtocols.length === 0 && proxies.length === 0) {
      setError('Выберите хотя бы один протокол или прокси.');
      return;
    }
    if (customCode && !/^\d{6}$/.test(customCode)) {
      setError('Свой код должен состоять из 6 цифр (или оставьте поле пустым).');
      return;
    }
    setError(null);

    const deviceLimit =
      dlMode === '1' ? 1 : dlMode === '10' ? 10 : dlMode === 'unlim' ? null : posInt(dlCustom);
    // «Своё» с пустым полем или нулём давало null — без лимита / бессрочно. Просим число.
    if (dlMode !== '1' && dlMode !== '10' && dlMode !== 'unlim' && deviceLimit == null) {
      setError('Укажите лимит устройств числом или выберите «Без лимита».');
      return;
    }
    if (trafMode !== 'unlim' && posNum(trafCustom) == null) {
      setError('Укажите лимит трафика в ГБ или выберите «Без лимита».');
      return;
    }
    let expiresAt: string | null = null;
    if (expMode !== 'never') {
      const days = expMode === '7' ? 7 : expMode === '30' ? 30 : posInt(expCustom);
      if (days == null) {
        setError('Укажите срок в днях числом или выберите «Бессрочно».');
        return;
      }
      expiresAt = days == null ? null : new Date(Date.now() + days * DAY_MS).toISOString();
    }
    const trafficLimitGb = trafMode === 'unlim' ? null : posNum(trafCustom);

    const input: CreateUserInput = {
      name: name.trim(),
      comment: comment.trim(),
      category,
      tags: tagsRaw.split(',').map((t) => t.trim()).filter(Boolean),
      deviceLimit,
      expiresAt,
      trafficLimitGb,
      resetPolicy,
      allowedServers,
      allowedProtocols: effProtocols,
      allowedProxies: appOnly ? [] : proxies,
      priorityAccess,
      fullAccess,
      appOnly,
      // Пусто → код генерирует сервер. Иначе — свой 6-значный (уникальность на сервере).
      code: customCode.trim(),
      codeLoginEnabled,
    };

    setSubmitting(true);
    try {
      const created = await createUser(input);
      goAdmin('user-created', { userId: created.id });
    } catch (e) {
      setSubmitting(false);
      // Показываем реальную ошибку сервера (напр. «Такой код уже используется»), а не общий текст.
      setError(e instanceof Error ? e.message : 'Не удалось создать пользователя. Попробуйте ещё раз.');
    }
  }

  return (
    <div className="stack">
      <ScreenHeader back={() => goAdmin('users')} title="Новый пользователь" />

      <Panel title="Основное">
        <Field label="Имя">
          <input className="input" placeholder="Например, Иван" value={name} onChange={(e) => setName(e.target.value)} />
        </Field>
        <Field label="Комментарий">
          <input className="input" placeholder="Виден только вам" value={comment} onChange={(e) => setComment(e.target.value)} />
        </Field>
        <Field
          label="Группа"
          hint={fromGroup ? `подставлены правила группы: ${fromGroup}` : 'можно выбрать из списка или задать свою (напр. «Церковь»); правила групп — в разделе «Группы»'}
        >
          <CategoryPicker value={category} onChange={changeCategory} suggestions={[...(data.groups ?? []).map((g) => g.name), ...CATEGORIES]} />
        </Field>
        <Field label="Теги">
          <input className="input" placeholder="vip, промо" value={tagsRaw} onChange={(e) => setTagsRaw(e.target.value)} />
        </Field>
      </Panel>

      <Panel title="Лимиты">
        <div className="field">
          <span className="field-label">Лимит устройств</span>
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
              style={{ maxWidth: 200 }}
            />
          )}
        </div>

        <div className="field">
          <span className="field-label">Срок действия</span>
          <div className="chip-row">
            <Chip label="7 дней" active={expMode === '7'} onClick={() => setExpMode('7')} />
            <Chip label="30 дней" active={expMode === '30'} onClick={() => setExpMode('30')} />
            <Chip label="∞" active={expMode === 'never'} onClick={() => setExpMode('never')} />
            <Chip label="Своё" active={expMode === 'custom'} onClick={() => setExpMode('custom')} />
          </div>
          {expMode === 'custom' && (
            <input
              className="input"
              inputMode="numeric"
              placeholder="дней"
              value={expCustom}
              onChange={(e) => setExpCustom(digits(e.target.value))}
              style={{ maxWidth: 200 }}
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
            <input
              className="input"
              inputMode="decimal"
              placeholder="ГБ"
              value={trafCustom}
              onChange={(e) => setTrafCustom(e.target.value.replace(/[^\d.,]/g, ''))}
              style={{ maxWidth: 200 }}
            />
          )}
        </div>

      </Panel>

      <Panel title="Серверы и протоколы">
        <div className="field">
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
                      {s.host}
                    </span>
                  </button>
                );
              })}
            </div>
          )}
        </div>

        <div className="field">
          <span className="field-label">Разрешённые VPN-протоколы</span>
          <div className="chip-row">
            {protocolOptions.map((p) => (
              <Chip key={p.key} label={p.label} disabled={appOnly} active={appOnly ? p.key === 'xray' : protocols.includes(p.key)} onClick={() => toggleProtocol(p.key)} />
            ))}
          </div>
        </div>

        <div className="field">
          <label className="row" style={{ gap: 10, alignItems: 'center', cursor: 'pointer', justifyContent: 'space-between' }}>
            <span>
              <span style={{ fontWeight: 600 }}>Только приложение NoVPN</span>
              <span className="body small muted" style={{ display: 'block', marginTop: 2 }}>
                Без Amnezia и прокси; Happ и другие чужие приложения получат вместо серверов сообщение
                «Подключайтесь через приложение NoVPN». Для айфонов с Happ не включайте.
              </span>
            </span>
            <Toggle on={appOnly} onChange={setAppOnly} ariaLabel="Только приложение NoVPN" />
          </label>
        </div>

        <div className="field">
          <span className="field-label">Прокси (пользователь выдаст себе в кабинете)</span>
          <div className="chip-row">
            {proxyOptions.map((p) => (
              <Chip key={p.key} label={p.label} disabled={appOnly} active={!appOnly && proxies.includes(p.key)} onClick={() => toggleProxy(p.key)} />
            ))}
          </div>
          <span className="small muted">
            Появятся в кабинете, только если соответствующий прокси установлен на сервере
            (Серверы → «Прокси на сервере»). Каждому пользователю выдаётся отдельный логин.
          </span>
        </div>
      </Panel>

      <Panel title="Способ входа">
        <div className="body small muted" style={{ marginBottom: 10 }}>
          Основной способ — личная ссылка. Она выдаётся автоматически, и после создания
          её можно скопировать и отправить человеку. Вводить код не нужно.
        </div>
        <label className="row" style={{ gap: 10, alignItems: 'flex-start', cursor: 'pointer' }}>
          <input
            type="checkbox"
            checked={codeLoginEnabled}
            onChange={(e) => setCodeLoginEnabled(e.target.checked)}
            style={{ marginTop: 3 }}
          />
          <span>
            <span style={{ fontWeight: 600 }}>Разрешить вход по коду доступа</span>
            <span className="body small muted" style={{ display: 'block', marginTop: 2 }}>
              Запасной способ: 6-значный код для входа на сайте. По умолчанию выключен —
              код короткий и подбирается, ссылка надёжнее.
            </span>
          </span>
        </label>
        <div style={{ marginTop: 12 }}>
          <div className="body small muted" style={{ marginBottom: 6 }}>
            Свой код (необязательно) — оставьте пустым, и панель сгенерирует его сама.
          </div>
          <input
            className="input mono"
            style={{ maxWidth: 160, letterSpacing: '0.06em' }}
            inputMode="numeric"
            maxLength={6}
            placeholder="6 цифр"
            value={customCode}
            onChange={(e) => setCustomCode(e.target.value.replace(/\D/g, '').slice(0, 6))}
          />
        </div>
      </Panel>

      {error && <div className="notice notice-red">{error}</div>}

      <button className="btn btn-primary btn-lg btn-block" onClick={submit} disabled={submitting}>
        {submitting ? 'Создание…' : 'Создать пользователя'}
      </button>
    </div>
  );
}
