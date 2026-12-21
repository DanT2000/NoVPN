// Файлы с GitHub — с запасными путями.
//
// 21.12.2026: зеркало ghfast.top, через которое панель брала списки AutoRoute, перестало
// существовать (домен не резолвится). Пять источников из шести с конца ноября стояли на
// «Ошибка запроса: fetch failed», база жила на старом кеше, а снаружи этого почти не было
// видно. Корень — одна точка отказа, зашитая прямо в адрес источника. Теперь в базе
// хранится обычный адрес raw.githubusercontent.com, а панель пробует его и по очереди
// зеркала. С хоста прода на 21.12 доступны raw.githubusercontent.com, fastly/cdn.jsdelivr.net
// и ghproxy.net (в августе было наоборот — поэтому и нужен список, а не один адрес).

const RAW = 'https://raw.githubusercontent.com/';

/** Префиксы прокси-зеркал вида `https://зеркало/https://raw.githubusercontent.com/…`. */
const PROXY_PREFIXES = ['https://ghfast.top/', 'https://ghproxy.net/', 'https://gh-proxy.com/', 'https://mirror.ghproxy.com/'];

/** Обычный адрес файла на GitHub: снимает префикс прокси-зеркала, а ссылки вида
 *  github.com/<владелец>/<репо>/raw|blob/<ветка>/<путь> переводит на raw. Чужие адреса
 *  возвращает как есть. */
export function canonicalGithubUrl(url: string): string {
  let u = url.trim();
  for (const p of PROXY_PREFIXES) {
    if (u.startsWith(p + 'https://')) {
      u = u.slice(p.length);
      break;
    }
  }
  const m = u.match(/^https:\/\/github\.com\/([^/]+)\/([^/]+)\/(?:raw|blob)\/(.+)$/);
  if (m) u = `${RAW}${m[1]}/${m[2]}/${m[3]}`;
  return u;
}

/** Адреса для скачивания по порядку: сам GitHub, затем зеркала. Для не-GitHub адреса —
 *  только он сам. jsDelivr отдаёт ветку с задержкой до 12 ч, поэтому он не первым. */
export function githubMirrors(url: string): string[] {
  const c = canonicalGithubUrl(url);
  if (!c.startsWith(RAW)) return [url.trim()];
  const out = [c];
  const parts = c.slice(RAW.length).split('/');
  if (parts.length >= 4) {
    const [owner, repo, ...rest] = parts;
    const tail = rest[0] === 'refs' && rest[1] === 'heads' ? rest.slice(2) : rest;
    const [branch, ...file] = tail;
    if (branch && file.length) {
      const p = file.join('/');
      out.push(`https://fastly.jsdelivr.net/gh/${owner}/${repo}@${branch}/${p}`, `https://cdn.jsdelivr.net/gh/${owner}/${repo}@${branch}/${p}`);
    }
  }
  out.push(`https://ghproxy.net/${c}`);
  return out;
}

/** Короткое имя хоста для текста ошибки. */
export function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return url.slice(0, 40);
  }
}

/** Понятная причина сетевой ошибки fetch: Node кладёт код (ENOTFOUND, ECONNRESET…)
 *  в `cause`, а в `message` — общее «fetch failed», по которому ничего не понять. */
export function fetchErrorText(e: unknown): string {
  if (!(e instanceof Error)) return 'сбой';
  const cause = (e as Error & { cause?: { code?: string; message?: string } }).cause;
  if (e.name === 'TimeoutError' || e.name === 'AbortError') return 'не ответил вовремя';
  if (cause?.code === 'ENOTFOUND') return 'адрес не найден (DNS)';
  if (cause?.code) return cause.code;
  return cause?.message || e.message || 'сбой';
}
