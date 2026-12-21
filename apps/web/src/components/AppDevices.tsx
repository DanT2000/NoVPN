// Список устройств человека для общего лимита (1.7.17) — один на карточку в админке и личный
// кабинет. Устройство = телефон/компьютер, на котором приложения забирают подписку (Happ и
// NoVPN на одном телефоне — одно устройство). Отключённое не получает конфигов и места не занимает.

import { useEffect, useState } from 'react';
import type { UserDevice, UserDevicesSummary } from '@novpn/shared';
import { Pill } from './ui';
import { rel } from '../lib/format';
import type { StatusView } from '../lib/status';

const STATE_VIEW: Record<UserDevice['state'], StatusView> = {
  ok: { key: 'ok', label: 'работает', fg: 'var(--green-fg)', bg: 'var(--green-bg)', dot: 'var(--green-dot)' },
  off: { key: 'off', label: 'отключено', fg: 'var(--gray-fg)', bg: 'var(--gray-bg)', dot: 'var(--gray-fg)' },
  over: { key: 'over', label: 'не пущено', fg: 'var(--amber-fg)', bg: 'var(--amber-bg)', dot: 'var(--amber-fg)' },
};

export function AppDevicesList({
  load,
  setState,
  forget,
  showToast,
  confirm,
  audience,
}: {
  load: () => Promise<UserDevicesSummary>;
  setState: (key: string, state: 'ok' | 'off') => Promise<{ summary: UserDevicesSummary }>;
  forget?: (key: string) => Promise<{ summary: UserDevicesSummary }>;
  showToast: (text: string) => void;
  confirm?: (title: string, text: string, onConfirm: () => Promise<void>) => void;
  audience: 'admin' | 'self';
}) {
  const [sum, setSum] = useState<UserDevicesSummary | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    load()
      .then((s) => { if (alive) setSum(s); })
      .catch((e: unknown) => { if (alive) setErr(e instanceof Error ? e.message : 'Не удалось загрузить'); });
    return () => { alive = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const act = async (key: string, fn: () => Promise<{ summary: UserDevicesSummary }>, done: string) => {
    setBusy(key);
    try {
      setSum((await fn()).summary);
      showToast(done);
    } catch (e) {
      showToast(e instanceof Error ? e.message : 'Не получилось');
    } finally {
      setBusy(null);
    }
  };

  if (err) return <div className="notice notice-red small">{err}</div>;
  if (!sum) return <span className="small muted">Загрузка…</span>;

  const full = sum.limit != null && sum.used >= sum.limit;
  return (
    <div className="stack" style={{ gap: 10 }}>
      <div className="body small">
        Занято <b>{sum.used}</b>{sum.limit != null ? <> из <b>{sum.limit}</b></> : ' (без лимита)'}
        {sum.awg > 0 ? <span className="muted"> · из них конфигов AmneziaWG: {sum.awg}</span> : null}
      </div>
      <div className="body small muted">
        {audience === 'self'
          ? 'Здесь устройства, на которых подключена ваша подписка. Не узнаёте устройство или оно больше не нужно — отключите: оно перестанет получать доступ, а место освободится.'
          : 'Устройства, на которых подключена подписка. Новое устройство сверх лимита не получает конфигов («не пущено»). Отключённое не работает и места не занимает; молчащее больше 30 дней место тоже освобождает.'}
      </div>
      {full ? (
        <div className="notice notice-amber small">
          Лимит устройств заполнен — новое устройство не подключится, пока не отключить одно из этих.
        </div>
      ) : null}
      {sum.devices.length === 0 ? (
        <span className="small muted">Пока ни одно приложение не забирало подписку.</span>
      ) : (
        <div>
          {sum.devices.map((d) => {
            const v = STATE_VIEW[d.state];
            const quiet = d.state === 'ok' && !d.counted;
            return (
              <div key={d.key} className="divide-row" style={{ alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
                <div style={{ minWidth: 0, flex: '1 1 220px' }}>
                  <div className="row" style={{ gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
                    <b style={{ fontSize: 14 }}>{d.title}</b>
                    <Pill s={v} size="sm" />
                  </div>
                  <div className="small muted" style={{ marginTop: 2 }}>
                    {d.apps.join(', ')} · {rel(d.lastSeen)}
                    {quiet ? ' · давно не выходило на связь — место не занимает' : ''}
                  </div>
                </div>
                <div className="row" style={{ gap: 6, flex: 'none' }}>
                  {d.state === 'ok' ? (
                    <button className="btn btn-outline btn-sm" disabled={busy === d.key} onClick={() => void act(d.key, () => setState(d.key, 'off'), 'Устройство отключено')}>
                      Отключить
                    </button>
                  ) : (
                    <button className="btn btn-outline btn-sm" disabled={busy === d.key} onClick={() => void act(d.key, () => setState(d.key, 'ok'), 'Устройство включено')}>
                      {d.state === 'over' ? 'Пустить' : 'Включить'}
                    </button>
                  )}
                  {forget && confirm ? (
                    <button
                      className="btn btn-danger-outline btn-sm"
                      disabled={busy === d.key}
                      onClick={() =>
                        confirm('Убрать устройство из списка?', 'Место в лимите освободится. Если приложение на нём снова заберёт подписку, устройство появится заново (и будет пущено, если есть место). Чтобы устройство не работало — «Отключить».', () =>
                          act(d.key, () => forget(d.key), 'Устройство убрано'),
                        )
                      }
                    >
                      Убрать
                    </button>
                  ) : null}
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
