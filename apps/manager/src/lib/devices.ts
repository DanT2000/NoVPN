// Устройства человека по приложениям, забирающим подписку (sub_clients), — для общего лимита
// устройств (21.12.2026: «раньше количество устройств было только у Амнезии, сейчас — общее»).
//
// Одна запись sub_clients — это «приложение на HWID» (или на User-Agent, если HWID нет). Но
// физическое устройство бывает видно несколькими записями: Happ после переустановки получает
// новый HWID (iOS), Happ и NoVPN на одном телефоне — две записи с разными HWID. Поэтому
// устройства собираем из записей: одинаковый HWID — одно устройство; одинаковая модель (с
// производителем или без: «Xiaomi 23124RA7EO» ~ «23124RA7EO») — одно устройство. Две
// одинаковые модели у одного человека сольются в одно — считаем в пользу человека.

export type ClientState = 'ok' | 'off' | 'over';

export interface ClientRow {
  key: string;
  app: string;
  ua?: string | null;
  hwid: string | null;
  model: string | null;
  os?: string | null;
  state: ClientState;
  firstSeen: string;
  lastSeen: string;
  hits?: number;
}

/** Сколько устройство «занимает место» после последнего обращения. Дольше молчит — место свободно. */
export const DEVICE_WINDOW_MS = 30 * 86400_000;

/** Приложение без версии: «NoVPN Android 0.2.16» → «NoVPN Android», «Happ 4.8.0» → «Happ». */
export function appFamily(app: string): string {
  return app.replace(/\s+v?\d+(?:\.\d+)+.*$/, '').trim() || app;
}

/** Не устройство: браузер, открывший ссылку, служебные скрипты; и наше приложение без HWID —
 *  старые версии (HWID не слали) и почти всегда дубль того же телефона/ПК с новым приложением
 *  (на проде такая запись была почти у каждого). Такие записи не считаем и не блокируем:
 *  старое приложение отказ толком не покажет, а различить его копии всё равно нечем. */
export function isServiceClient(c: { app: string; hwid: string | null }): boolean {
  if (/^(mozilla|node|curl|wget|python|go-http-client|okhttp|java|axios|undici|неизвестно)\b/i.test(c.app)) return true;
  return /^NoVPN\b/.test(appFamily(c.app)) && !c.hwid;
}

const normModel = (m: string | null): string => (m ?? '').toLowerCase().replace(/[^a-z0-9а-яё]/g, '');

/** Одно ли это физическое устройство. */
export function sameDevice(a: Pick<ClientRow, 'app' | 'hwid' | 'model'>, b: Pick<ClientRow, 'app' | 'hwid' | 'model'>): boolean {
  if (a.hwid && b.hwid && a.hwid === b.hwid) return true;
  const ma = normModel(a.model);
  const mb = normModel(b.model);
  if (ma && mb) {
    const [s, l] = ma.length <= mb.length ? [ma, mb] : [mb, ma];
    return s.length >= 4 && l.endsWith(s);
  }
  // Ни модели, ни общего HWID: без HWID вовсе — одно на приложение (v2rayN без HWID).
  if (!a.model && !b.model && !a.hwid && !b.hwid) return appFamily(a.app) === appFamily(b.app);
  return false;
}

export interface DeviceGroup {
  /** Ключ самой свежей записи — им устройство называют в API («отключить это»). */
  key: string;
  rows: ClientRow[];
  title: string;
  apps: string[];
  lastSeen: string;
  firstSeen: string;
  /** off — отключено человеком/админом; over — не пустили сверх лимита; ok — работает. */
  state: ClientState;
}

/** Собрать записи в устройства (служебные отбрасываются). Свежие первыми. */
export function groupDevices(rows: readonly ClientRow[]): DeviceGroup[] {
  const real = rows.filter((r) => !isServiceClient(r));
  const parent = real.map((_, i) => i);
  const find = (i: number): number => (parent[i] === i ? i : (parent[i] = find(parent[i]!)));
  for (let i = 0; i < real.length; i++)
    for (let j = i + 1; j < real.length; j++) if (sameDevice(real[i]!, real[j]!)) parent[find(i)] = find(j);
  const by = new Map<number, ClientRow[]>();
  real.forEach((r, i) => {
    const k = find(i);
    const list = by.get(k) ?? [];
    list.push(r);
    by.set(k, list);
  });
  const out: DeviceGroup[] = [];
  for (const list of by.values()) {
    list.sort((a, b) => b.lastSeen.localeCompare(a.lastSeen));
    const newest = list[0]!;
    // Отключено, если отключена хоть одна запись (новое приложение на отключённом телефоне —
    // тоже отключено); иначе работает, если работает хоть одна; иначе — «не пустили».
    const state: ClientState = list.some((r) => r.state === 'off') ? 'off' : list.some((r) => r.state === 'ok') ? 'ok' : 'over';
    // Самая полная модель: «Xiaomi 23124RA7EO» понятнее, чем «23124RA7EO».
    const withModel = list.filter((r) => r.model).sort((a, b) => b.model!.length - a.model!.length)[0];
    const apps = [...new Set(list.map((r) => appFamily(r.app)))];
    const title = withModel?.model ?? (apps.includes('NoVPN Windows') ? 'Компьютер с Windows' : apps[0] ?? 'Устройство');
    out.push({
      key: newest.key,
      rows: list,
      title,
      apps,
      lastSeen: newest.lastSeen,
      firstSeen: list.reduce((m, r) => (r.firstSeen < m ? r.firstSeen : m), newest.firstSeen),
      state,
    });
  }
  return out.sort((a, b) => b.lastSeen.localeCompare(a.lastSeen));
}

/** Устройства, которые сейчас занимают место в лимите: работают и выходили на связь за окно. */
export function countedDevices(groups: readonly DeviceGroup[], nowMs = Date.now()): DeviceGroup[] {
  return groups.filter((g) => g.state === 'ok' && nowMs - Date.parse(g.lastSeen) < DEVICE_WINDOW_MS);
}

export type AdmitVerdict = 'ok' | 'off' | 'over';

/**
 * Пускать ли приложение, забирающее подписку. `rows` — все записи человека, `c` — пришедший
 * клиент, `awg` — активные конфиги AmneziaWG (тоже устройства), `limit` — лимит (null — без).
 *  - служебный клиент (браузер и т. п.) — пускаем, не считаем;
 *  - устройство отключено — 'off';
 *  - устройство уже занимает место (или известно и место есть) — 'ok';
 *  - новое устройство сверх лимита — 'over'.
 */
export function admitVerdict(
  rows: readonly ClientRow[],
  c: Pick<ClientRow, 'app' | 'hwid' | 'model'>,
  awg: number,
  limit: number | null,
  nowMs = Date.now(),
): AdmitVerdict {
  if (isServiceClient(c)) return 'ok';
  const groups = groupDevices(rows);
  const mine = groups.find((g) => g.rows.some((r) => sameDevice(r, c)));
  if (mine?.state === 'off') return 'off';
  if (limit == null) return 'ok';
  const counted = countedDevices(groups, nowMs);
  if (mine && counted.includes(mine)) return 'ok';
  return counted.length + awg < limit ? 'ok' : 'over';
}
