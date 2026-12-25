// Графики нагрузки одного сервера: ЦП, ОЗУ, диск, сеть — за сутки/неделю/месяц.
// Открывается кликом по серверу в «Здоровье серверов». Точка приходит раз в минуту,
// за месяц это ~43 тысячи; сжимаем до ~120 корзин на график. Линии — по среднему
// в корзине (обычная нагрузка) или по максимуму (пики: хватает ли канала и ЦП).
// Подписи — средняя и пик за весь период: панель считает их по всем снимкам.

import { useEffect, useState } from 'react';
import { api } from '../api';
import type { ServerLoadSummary, ServerMetricPoint } from '../api/types';
import { LineChart, type Bar } from '../components/Chart';
import { Chip } from '../components/ui';
import { gb } from '../lib/format';

export const WINDOWS: Array<{ hours: number; label: string }> = [
  { hours: 24, label: '24 часа' },
  { hours: 24 * 7, label: 'Неделя' },
  { hours: 24 * 30, label: 'Месяц' },
];

const pad = (n: number) => String(n).padStart(2, '0');
/** Мбит/с из байт/с — привычная единица для «упираемся ли в канал». */
export const mbit = (bps: number) => {
  const v = (bps * 8) / 1e6;
  return `${v >= 100 ? Math.round(v) : v >= 10 ? v.toFixed(1) : v.toFixed(2)} Мбит/с`;
};

/** Сжать ряд до `target` корзин. avg — для процентов, max — для сети (пики). */
function bucketize(pts: ServerMetricPoint[], pick: (p: ServerMetricPoint) => number, mode: 'avg' | 'max', hours: number, target = 120): Bar[] {
  if (pts.length === 0) return [];
  const size = Math.max(1, Math.ceil(pts.length / target));
  const out: Bar[] = [];
  for (let i = 0; i < pts.length; i += size) {
    const chunk = pts.slice(i, i + size);
    const vals = chunk.map(pick);
    const value = mode === 'max' ? Math.max(...vals) : vals.reduce((s, v) => s + v, 0) / vals.length;
    const d = new Date(chunk[0]!.at);
    const label = hours <= 24 ? `${pad(d.getHours())}:${pad(d.getMinutes())}` : `${pad(d.getDate())}.${pad(d.getMonth() + 1)} ${pad(d.getHours())}:00`;
    out.push({ label, value });
  }
  return out;
}

/** Подпись периода в родительном падеже: «в среднем за сутки». */
export const periodLabel = (hours: number) => (hours <= 24 ? 'за сутки' : hours <= 24 * 7 ? 'за неделю' : 'за месяц');

export function ServerCharts({ serverId, name, hours, onHours }: { serverId: string; name: string; hours: number; onHours: (h: number) => void }) {
  const [pts, setPts] = useState<ServerMetricPoint[] | null>(null);
  const [sum, setSum] = useState<ServerLoadSummary | null>(null);
  // Как сжимать линии: по среднему в корзине или по максимуму (пики).
  const [mode, setMode] = useState<'avg' | 'max'>('avg');

  useEffect(() => {
    let alive = true;
    setPts(null);
    setSum(null);
    api
      .getServerMetrics(serverId, hours)
      .then((r) => { if (alive) { setPts(r.series); setSum(r.summary ?? null); } })
      .catch(() => { if (alive) setPts([]); });
    return () => { alive = false; };
  }, [serverId, hours]);

  const pct = (u: number, t: number) => (t > 0 ? (u / t) * 100 : 0);
  const peak = (pick: (p: ServerMetricPoint) => number) => (pts && pts.length ? Math.max(...pts.map(pick)) : 0);
  const mean = (pick: (p: ServerMetricPoint) => number) => (pts && pts.length ? pts.reduce((a, p) => a + pick(p), 0) / pts.length : 0);
  const last = pts && pts.length ? pts[pts.length - 1]! : null;
  // Средняя/пик — из сводки панели (по всем снимкам); старая панель её не шлёт — считаем по ряду.
  const cpuAvg = sum ? sum.cpuAvg : mean((p) => p.cpuPct);
  const cpuPeak = sum ? sum.cpuPeak : peak((p) => p.cpuPct);
  const memAvg = sum ? sum.memAvgPct : mean((p) => pct(p.memUsed, p.memTotal));
  const txAvg = sum ? sum.avgTxBps : mean((p) => p.netTxBps);
  const txPeak = sum ? sum.peakTxBps : peak((p) => p.netTxBps);
  const rxAvg = sum ? sum.avgRxBps : mean((p) => p.netRxBps);
  const rxPeak = sum ? sum.peakRxBps : peak((p) => p.netRxBps);

  const charts: Array<{ title: string; note: string; bars: Bar[]; format: (v: number) => string }> = pts
    ? [
        {
          title: 'Процессор',
          note: `в среднем ${Math.round(cpuAvg)}% · пик ${Math.round(cpuPeak)}%`,
          bars: bucketize(pts, (p) => p.cpuPct, mode, hours),
          format: (v) => `${Math.round(v)}%`,
        },
        {
          title: 'Память',
          note: last ? `в среднем ${Math.round(memAvg)}% · сейчас ${Math.round(pct(last.memUsed, last.memTotal))}% (${gb(last.memUsed / 1e9)} из ${gb(last.memTotal / 1e9)})` : '',
          bars: bucketize(pts, (p) => pct(p.memUsed, p.memTotal), mode, hours),
          format: (v) => `${Math.round(v)}%`,
        },
        {
          title: 'Диск',
          note: last ? `занято ${Math.round(pct(last.diskUsed, last.diskTotal))}% (${gb(last.diskUsed / 1e9)} из ${gb(last.diskTotal / 1e9)})` : '',
          bars: bucketize(pts, (p) => pct(p.diskUsed, p.diskTotal), 'avg', hours),
          format: (v) => `${Math.round(v)}%`,
        },
        {
          title: 'Сеть · отдача (к пользователям)',
          note: `в среднем ${mbit(txAvg)} · пик ${mbit(txPeak)}`,
          bars: bucketize(pts, (p) => (p.netTxBps * 8) / 1e6, mode, hours),
          format: (v) => `${v >= 10 ? Math.round(v) : v.toFixed(1)} Мбит/с`,
        },
        {
          title: 'Сеть · приём',
          note: `в среднем ${mbit(rxAvg)} · пик ${mbit(rxPeak)}`,
          bars: bucketize(pts, (p) => (p.netRxBps * 8) / 1e6, mode, hours),
          format: (v) => `${v >= 10 ? Math.round(v) : v.toFixed(1)} Мбит/с`,
        },
      ]
    : [];

  return (
    <div style={{ marginTop: 10, borderTop: '1px solid var(--border-inner)', paddingTop: 12 }}>
      <div className="row-between" style={{ gap: 10, flexWrap: 'wrap', marginBottom: 10 }}>
        <span style={{ fontWeight: 600 }}>Нагрузка: {name}</span>
        <div className="chip-row">
          {WINDOWS.map((w) => (
            <Chip key={w.hours} label={w.label} size="sm" active={hours === w.hours} onClick={() => onHours(w.hours)} />
          ))}
          <span className="small muted" style={{ margin: '0 2px 0 8px' }}>линии:</span>
          <Chip label="среднее" size="sm" active={mode === 'avg'} onClick={() => setMode('avg')} />
          <Chip label="пики" size="sm" active={mode === 'max'} onClick={() => setMode('max')} />
        </div>
      </div>
      {pts === null ? (
        <div className="small muted" style={{ padding: '18px 0', textAlign: 'center' }}>Загрузка…</div>
      ) : pts.length === 0 ? (
        <div className="small muted" style={{ padding: '18px 0', textAlign: 'center' }}>
          Нагрузка ещё не снята — точки копятся раз в минуту, график появится через несколько минут.
        </div>
      ) : (
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(300px, 1fr))', gap: 16 }}>
          {charts.map((c) => (
            <div key={c.title}>
              <div className="row-between" style={{ marginBottom: 6, gap: 8 }}>
                <span className="small" style={{ fontWeight: 600 }}>{c.title}</span>
                <span className="small muted mono">{c.note}</span>
              </div>
              {/* Нагрузка — непрерывная величина, её ход читается линией, а не столбиками. */}
              <LineChart bars={c.bars} height={110} format={c.format} empty="Нет точек за период." />
            </div>
          ))}
        </div>
      )}
      <div className="body small muted" style={{ marginTop: 10 }}>
        Справа над графиком — средняя и пик {periodLabel(hours)} по всем снимкам. Линии сжаты до ~120 точек: «среднее» показывает обычную нагрузку, «пики» — максимум в каждом отрезке (упирается ли канал или процессор). Снимок раз в минуту, поэтому всплеск короче минуты покажется чуть ниже реального.
      </div>
    </div>
  );
}
