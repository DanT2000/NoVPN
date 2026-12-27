// Страница подписки: тот же адрес /sub/<токен>, что и для VPN-приложения.
//
// Приложение получает base64-список конфигов, браузер — эту страницу. Так одна
// ссылка закрывает всё: человеку можно отправить её и не объяснять ничего —
// откроет в браузере и увидит, что ставить и куда нажимать; вставит в
// приложение — получит конфиги.
//
// Страница самодостаточная (без сборки фронтенда): её отдаёт backend, и она
// должна открываться, даже если SPA недоступна.

import type { AppClient, AppPlatform, User } from '@novpn/shared';
import { isOwnFileUrl } from '@novpn/shared';
import { hasGuide } from './guides.js';

const esc = (s: string): string =>
  s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!));

/** Дописать https://, если у ссылки нет схемы (админ мог ввести «example.com»),
 *  иначе href стал бы относительным путём вместо внешнего сайта. */
const normUrl = (u: string): string => (/^https?:\/\//i.test(u.trim()) ? u.trim() : `https://${u.trim()}`);

/** Ссылка «добавить подписку одним нажатием» — из схемы, заданной в каталоге.
 *  Схема либо оканчивается на '=' (параметр), либо на '/' — тогда просто дописываем. */
function oneTap(app: AppClient, subUrl: string): string | null {
  const sc = app.urlScheme;
  if (!sc) return null;
  return sc.endsWith('=') ? sc + encodeURIComponent(subUrl) : sc + subUrl;
}

function storeLabel(url: string): string {
  if (/play\.google\.com/i.test(url)) return 'Google Play';
  if (/apps\.apple\.com|itunes\.apple/i.test(url)) return 'App Store';
  if (/(microsoft\.com\/.*store|apps\.microsoft)/i.test(url)) return 'Microsoft Store';
  return 'Установить';
}

const PLATFORMS: AppPlatform[] = ['Android', 'iOS', 'Windows', 'macOS', 'Linux'];

/** Короткая инструкция к нашему приложению прямо в карточке: человек открыл
 *  страницу с телефона или с компьютера — и видит, что делать, не уходя на
 *  отдельную страницу. Полная инструкция — по кнопке рядом. */
function novpnHowto(appId: string, hasTap: boolean): string {
  const add = hasTap
    ? 'Вернитесь на эту страницу и нажмите <b>«Добавить подписку»</b> — приложение откроется с уже вставленной ссылкой. Или скопируйте ссылку выше и вставьте её в приложении вручную.'
    : 'Скопируйте ссылку выше и вставьте её в приложении на первом экране.';

  if (appId === 'novpn-android') {
    return `<details class="howto"><summary>Как установить — 4 шага</summary><ol>
<li>Нажмите <b>«Скачать»</b>. Android спросит разрешение устанавливать приложения из этого источника — разрешите, файл скачан с вашей же панели.</li>
<li>Откройте скачанный файл и нажмите <b>«Установить»</b>. Если система предложит проверку — соглашайтесь, это обычная проверка Play Защиты.</li>
<li>${add}</li>
<li>Нажмите <b>«Запустить»</b> и разрешите создание VPN-подключения. Затем откройте <b>«Работа в фоне»</b> в приложении и разрешите то, что там перечислено — иначе телефон будет закрывать VPN, когда экран выключен.</li>
</ol></details>`;
  }

  return `<details class="howto"><summary>Как установить — 4 шага</summary><ol>
<li>Нажмите <b>«Скачать»</b> и запустите файл. Ставится за пару секунд, без прав администратора.</li>
<li>Если Windows покажет окно <b>«Защитник SmartScreen»</b> — нажмите <b>«Подробнее»</b>, затем <b>«Выполнить в любом случае»</b>. Приложение новое, у Windows ещё нет его репутации.</li>
<li>${add}</li>
<li>Пройдите быструю настройку и нажмите <b>«Запустить»</b>. Через VPN пойдёт только нужное, остальное — напрямую. Значок приложения — в трее рядом с часами.</li>
</ol></details>`;
}

export function renderSubPage(opts: {
  appName: string;
  user: User;
  subUrl: string;
  apps: AppClient[];
  /** Сколько конфигов сейчас в подписке. */
  configCount: number;
  /** Продвинутый режим X-Ray (обход + фоллбэк) включён глобально. */
  whitelist: boolean;
}): string {
  const { appName, user, subUrl, apps, configCount, whitelist } = opts;
  // Эффективная подписка = как в кабинете/боте: при включённом обходе — /full (JSON с
  // обходом белых списков), иначе плоская. Одна и та же ссылка везде — без «где-то full,
  // где-то нет». Используем её и для основной ссылки, и для «Добавить подписку» (one-tap).
  const sub = whitelist && configCount > 0 ? `${subUrl}/full` : subUrl;

  // Только клиенты, умеющие Xray: подписка — это Xray. Порядок: наш NoVPN Desktop
  // первым (one-tap «Добавить подписку» и инструкция прямо в карточке), затем Happ —
  // он проверен на всех системах, — потом остальные.
  const rank = (a: AppClient): number => (a.id.startsWith('novpn-') ? 0 : a.id === 'happ' ? 1 : 2);
  const xrayApps = apps.filter((a) => a.enabled && a.compat.includes('xray')).sort((a, b) => rank(a) - rank(b));

  const cards = PLATFORMS.map((plat) => {
    const list = xrayApps
      .map((a) => ({ a, e: a.platforms.find((p) => p.platform === plat) }))
      .filter((x) => x.e);
    if (!list.length) return '';
    const items = list
      .map(({ a, e }) => {
        const tap = oneTap(a, sub);
        const icon = a.icon
          ? `<img class="ico" src="${esc(a.icon)}" alt="">`
          : `<div class="ico ph">${esc(a.client.slice(0, 1))}</div>`;
        // Скачать прямо с сервера — приоритетно: файл из админки, иначе файл канала панели
        // (/android/novpn.apk — у панели без своего канала это перенаправление на центральную).
        // Иначе — ссылка в магазин.
        const own = isOwnFileUrl(e!.url);
        const dlHref = e!.downloadName ? `/apps/file/${encodeURIComponent(a.id)}/${encodeURIComponent(e!.platform)}` : own ? e!.url!.trim() : '';
        const dl = dlHref ? `<a class="btn btn-primary" href="${esc(dlHref)}">⬇ Скачать</a>` : '';
        const install = e!.url && !own
          ? `<a class="btn ${dl ? 'btn-sec' : 'btn-primary'}" href="${esc(normUrl(e!.url))}" target="_blank" rel="noopener">${esc(storeLabel(e!.url))}</a>`
          : '';
        const add = tap ? `<a class="btn btn-sec" href="${esc(tap)}">Добавить подписку</a>` : '';
        const guide = hasGuide(a.id)
          ? `<a class="btn btn-sec" href="/guide/${encodeURIComponent(a.id)}" target="_blank" rel="noopener">📖 Инструкция</a>`
          : '';
        // Сайт приложения — когда это не та же ссылка, что «Установить»: у Happ на iOS и
        // macOS магазин и сайт разные, и ссылка на сам сайт нужна отдельно.
        const site =
          !a.id.startsWith('novpn-') && /^https?:\/\//i.test(a.source || '') && normUrl(a.source) !== normUrl(e!.url || '')
            ? `<a class="btn btn-sec" href="${esc(normUrl(a.source))}" target="_blank" rel="noopener">Сайт</a>`
            : '';
        const howto = a.id.startsWith('novpn-') ? novpnHowto(a.id, !!tap) : '';
        return `<div class="app">${icon}<div class="app-b"><div class="app-n">${esc(a.client)}</div>${
          a.instruction ? `<div class="app-i">${esc(a.instruction)}</div>` : ''
        }<div class="row">${dl}${install}${add}${guide}${site}</div>${howto}</div></div>`;
      })
      .join('');
    return `<section class="plat" data-plat="${esc(plat)}" hidden>${items}</section>`;
  }).join('');

  const tabs = PLATFORMS.filter((p) => xrayApps.some((a) => a.platforms.some((x) => x.platform === p)))
    .map((p) => `<button class="tab" data-tab="${esc(p)}">${esc(p)}</button>`)
    .join('');

  const expiry = user.expiresAt
    ? new Date(user.expiresAt).toLocaleDateString('ru-RU', { day: '2-digit', month: 'long', year: 'numeric' })
    : 'бессрочно';
  const traffic =
    user.trafficLimitGb != null
      ? `${(user.trafficUsedGb ?? 0).toFixed(1)} из ${user.trafficLimitGb} ГБ`
      : `${(user.trafficUsedGb ?? 0).toFixed(1)} ГБ`;

  return `<!doctype html>
<html lang="ru"><head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="robots" content="noindex, nofollow">
<title>${esc(appName)} — подключение</title>
<style>
  :root{--bg:#0f1115;--card:#171a21;--card2:#1e222b;--tx:#e8eaed;--mut:#9aa1ad;--acc:#4c8dff;--bd:#272c36;--r:14px}
  @media (prefers-color-scheme: light){:root{--bg:#f4f5f7;--card:#fff;--card2:#f0f2f5;--tx:#14161a;--mut:#666e7a;--bd:#e2e5ea}}
  *{box-sizing:border-box}
  body{margin:0;background:var(--bg);color:var(--tx);font:15px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;
       padding:20px 16px 48px}
  .wrap{max-width:460px;margin:0 auto}
  h1{font-size:22px;margin:0 0 4px}
  .sub{color:var(--mut);font-size:14px;margin:0 0 20px}
  .card{background:var(--card);border:1px solid var(--bd);border-radius:var(--r);padding:16px;margin-bottom:14px}
  .lbl{font-size:11px;letter-spacing:.06em;text-transform:uppercase;color:var(--mut);margin-bottom:8px}
  .link{width:100%;background:var(--card2);border:1px solid var(--bd);border-radius:10px;padding:10px;
        font:12px/1.4 ui-monospace,SFMono-Regular,Menlo,monospace;color:var(--tx);word-break:break-all}
  .btn{display:inline-flex;align-items:center;justify-content:center;gap:6px;border:0;border-radius:10px;
       padding:9px 14px;font-size:14px;font-weight:600;cursor:pointer;text-decoration:none;white-space:nowrap}
  .btn-primary{background:var(--acc);color:#fff}
  .btn-sec{background:var(--card2);color:var(--tx);border:1px solid var(--bd)}
  .btn-wide{width:100%;margin-top:10px;padding:12px}
  .row{display:flex;gap:8px;flex-wrap:wrap;margin-top:10px}
  .meta{display:flex;gap:18px;flex-wrap:wrap;color:var(--mut);font-size:13px;margin-top:10px}
  .meta b{color:var(--tx);font-weight:600}
  .tabs{display:flex;gap:6px;overflow-x:auto;margin:22px 0 12px;padding-bottom:4px}
  .tab{background:var(--card);border:1px solid var(--bd);color:var(--mut);border-radius:999px;
       padding:7px 14px;font-size:13px;cursor:pointer;white-space:nowrap}
  .tab.on{background:var(--acc);border-color:var(--acc);color:#fff}
  .app{display:flex;gap:12px;background:var(--card);border:1px solid var(--bd);border-radius:var(--r);
       padding:14px;margin-bottom:10px}
  .ico{width:44px;height:44px;border-radius:11px;flex:none;object-fit:cover}
  .ico.ph{background:var(--card2);display:flex;align-items:center;justify-content:center;font-weight:700}
  .app-b{min-width:0;flex:1}
  .app-n{font-weight:600}
  .app-i{color:var(--mut);font-size:13px;margin-top:2px}
  .howto{margin-top:10px;font-size:13px;color:var(--mut)}
  .howto summary{cursor:pointer;color:var(--acc);font-weight:600;list-style:none}
  .howto summary::-webkit-details-marker{display:none}
  .howto summary::before{content:"▸ "}
  .howto[open] summary::before{content:"▾ "}
  .howto ol{margin:8px 0 0;padding-left:18px}
  .howto li{margin:5px 0;line-height:1.45}
  .howto b{color:var(--tx)}
  .step{color:var(--mut);font-size:13px;margin:18px 0 8px}
  .toast{position:fixed;left:50%;bottom:24px;transform:translateX(-50%);background:#000c;color:#fff;
         padding:10px 16px;border-radius:10px;font-size:14px;opacity:0;transition:opacity .2s;pointer-events:none}
  .toast.on{opacity:1}
</style></head><body>
<div class="wrap">
  <h1>${esc(appName)}</h1>
  <p class="sub">Подключение для «${esc(user.name)}»</p>

  <div class="card">
    <div class="lbl">Ссылка-подписка${whitelist && configCount > 0 ? ' (с обходом белых списков)' : ''}</div>
    <div class="link" id="lnk">${esc(sub)}</div>
    ${whitelist && configCount > 0 ? `<div class="app-i" style="margin-bottom:10px">Российские сайты (госуслуги, банки, VK, Яндекс, Ozon…) идут напрямую, остальное — через VPN. Приложение само подтянет серверы и маршрутизацию.</div>` : ''}
    <button class="btn btn-primary btn-wide" data-copy>Скопировать ссылку</button>
    ${whitelist && configCount > 0 ? `<a class="btn btn-sec btn-wide" style="margin-top:8px" href="${esc(sub)}" download="${esc(appName)}-whitelist.json">Скачать файлом (для импорта конфига)</a>` : ''}
    <div class="meta">
      <span>Конфигураций: <b>${configCount}</b></span>
      <span>Действует: <b>${esc(expiry)}</b></span>
      <span>Трафик: <b>${esc(traffic)}</b></span>
    </div>
  </div>

  <div class="step">Выберите вашу систему — покажем, что установить.</div>
  <div class="tabs">${tabs}</div>
  ${cards}
</div>
<div class="toast" id="t"></div>
<script>
  var SUB = ${JSON.stringify(sub).replace(/</g, '\\u003c')};
  function toast(m){var t=document.getElementById('t');t.textContent=m;t.className='toast on';
    setTimeout(function(){t.className='toast'},1800)}
  function copyText(txt,id){
    if(navigator.clipboard){navigator.clipboard.writeText(txt).then(function(){toast('Ссылка скопирована')},
      function(){toast('Скопируйте вручную')})}
    else{var el=document.getElementById(id);if(!el)return;var r=document.createRange();r.selectNode(el);
      var s=getSelection();s.removeAllRanges();s.addRange(r);
      try{document.execCommand('copy');toast('Ссылка скопирована')}catch(_){toast('Скопируйте вручную')}
      s.removeAllRanges()}
  }
  document.addEventListener('click',function(e){
    if(e.target.closest('[data-copy]')) return copyText(SUB,'lnk');
  });
  // Вкладка системы: по умолчанию — угаданная по устройству.
  var ua=navigator.userAgent, def=/android/i.test(ua)?'Android':/iphone|ipad|ipod/i.test(ua)?'iOS':
    /mac/i.test(ua)?'macOS':/linux/i.test(ua)?'Linux':'Windows';
  var tabs=[].slice.call(document.querySelectorAll('.tab'));
  function pick(p){
    tabs.forEach(function(t){t.classList.toggle('on',t.dataset.tab===p)});
    [].forEach.call(document.querySelectorAll('.plat'),function(s){s.hidden=s.dataset.plat!==p});
  }
  tabs.forEach(function(t){t.addEventListener('click',function(){pick(t.dataset.tab)})});
  pick(tabs.some(function(t){return t.dataset.tab===def})?def:(tabs[0]&&tabs[0].dataset.tab));
</script>
</body></html>`;
}

/** Страница вместо подключения: доступ закрыт. Причина, что делать и (если админ указал,
 *  куда писать) кнопка. Без ссылок и серверов — подключаться сейчас нечем. */
export function renderStopPage(d: {
  appName: string;
  userName: string;
  stop: { type: string; title: string; text: string };
  contact: { url: string; label: string; hint: string } | null;
}): string {
  const icon = Array.from(d.stop.title)[0] ?? '⛔';
  const title = d.stop.title.replace(/^\S+\s+/, '');
  const back =
    d.stop.type === 'disabled'
      ? ''
      : '<p class="note">Когда доступ продлят, всё заработает само: приложение и ссылка остаются прежними, настраивать заново ничего не нужно.</p>';
  return `<!doctype html>
<html lang="ru"><head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="robots" content="noindex, nofollow">
<title>${esc(title)} — ${esc(d.appName)}</title>
<style>
  :root{--bg:#0f1115;--card:#171a21;--tx:#e8eaed;--mut:#9aa1ad;--acc:#4c8dff;--bd:#272c36}
  @media (prefers-color-scheme: light){:root{--bg:#f4f5f7;--card:#fff;--tx:#14161a;--mut:#666e7a;--bd:#e2e5ea}}
  *{box-sizing:border-box}
  body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:var(--bg);color:var(--tx);
       font:15px/1.55 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;padding:20px 16px}
  .card{width:100%;max-width:420px;background:var(--card);border:1px solid var(--bd);border-radius:16px;padding:28px 22px;text-align:center}
  .ico{font-size:40px;line-height:1}
  h1{font-size:21px;margin:14px 0 6px}
  p{margin:0 0 6px}
  .note{color:var(--mut);font-size:13px;margin-top:14px}
  .btn{display:block;margin-top:18px;background:var(--acc);color:#fff;border-radius:10px;padding:13px;font-weight:600;text-decoration:none}
  .who{color:var(--mut);font-size:13px;margin-top:18px}
</style></head><body>
<div class="card">
  <div class="ico">${esc(icon)}</div>
  <h1>${esc(title)}</h1>
  <p>${esc(d.stop.text)}</p>
  ${
    d.contact
      ? `<a class="btn" href="${esc(d.contact.url)}" rel="noopener">${esc(d.contact.label)}</a><p class="note">${esc(d.contact.hint)}</p>`
      : '<p>Обратитесь к администратору.</p>'
  }
  ${back}
  <p class="who">${esc(d.appName)} · доступ для «${esc(d.userName)}»</p>
</div>
</body></html>`;
}
