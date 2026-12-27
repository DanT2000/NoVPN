// Выпуск/отзыв конфигов на VPN-сервере ПО SSH (manager → сервер).
// Лёгкий путь без агента на самом VPS (важно для сервера с 1GB RAM):
// panel по SSH выполняет те же команды (xray через docker exec, awg через awg set).

import { randomUUID } from 'node:crypto';
import { Client } from 'ssh2';
import ssh2 from 'ssh2';
import type { Server, ServerPorts } from '@novpn/shared';
import { decryptSecret, encryptSecret } from '../lib/crypto.js';
import { getServerSsh, setServerSshKey, disableServerSshPassword } from '../repo.js';
import { getServerKeys } from './keyvault.js';
import { xrayClientsScript, type XrayClientsChange } from './xrayClients.js';

// Параметры маскировки Xray-reality. SNI vk.com оказался заезжен reality-серверами
// и режется российским DPI (проверено на реальной сети: vk.com виснет, а
// cdn.dodostatic.net проходит). fingerprint edge + spiderX '/' — как в рабочих
// конфигах. dest (reality-стил) указывает на тот же домен, он отдаёт TLS 1.3.
export const REALITY_SNI = 'cdn.dodostatic.net';
export const REALITY_FP = 'edge';
export const REALITY_SPX = '/';
/** Образ Xray — с ЗАКРЕПЛЁННОЙ версией. Без тега ставился latest, а Xray ≥ 26.9.8 отвергает
 *  REALITY-клиентов с fingerprint edge (XTLS/Xray-core#7259) — 31.10.2026 перенос на новый
 *  бокс поставил 26.10.29, и все Xray-устройства остались без связи. Обновлять — только
 *  проверив edge-клиентом. */
export const XRAY_IMAGE = 'teddysun/xray:26.7.28';

/** Генератор server.json Xray при установке (python3; argv: SNI, privateKey, shortId).
 *  Вынесен в константу, чтобы тест прогнал его настоящим python и зафиксировал контракт
 *  с клиентами: minClientVer для mihomo, sniffing, api-inbound для статистики. */
export const XRAY_SERVER_JSON_PY = `import json,sys
sni,priv,sid=sys.argv[1],sys.argv[2],sys.argv[3]
cfg={"log":{"loglevel":"warning"},
 # Статистика по клиентам — панель читает через api statsquery; HandlerService — выдача и
 # отзыв ключей на ходу, без перезапуска Xray (см. services/xrayClients.ts).
 "stats":{},
 "api":{"tag":"api","services":["StatsService","HandlerService"]},
 "policy":{"levels":{"0":{"statsUserUplink":True,"statsUserDownlink":True}},
           "system":{"statsInboundUplink":True,"statsInboundDownlink":True}},
 "inbounds":[{"listen":"0.0.0.0","port":443,"protocol":"vless","tag":"vless-reality",
   "settings":{"clients":[],"decryption":"none"},
   # minClientVer: mihomo (движок NoVPN Desktop) шлёт версию REALITY-клиента 1.8.2, а Xray
   # ≥ 26.7.11 без явного minClientVer требует ≥ 26.3.27 и молча отвергает его
   # («REALITY authentication failed», mihomo#2967 — wontfix). Xray-клиенты (Happ, v2rayNG,
   # Amnezia) от этого не зависят. Предупреждение Xray про GFW к нам не относится.
   "streamSettings":{"network":"tcp","security":"reality",
     "realitySettings":{"show":False,"dest":sni+":443","xver":0,"minClientVer":"1.8.2",
       "serverNames":[sni],"privateKey":priv,"shortIds":[sid]}},
   "sniffing":{"enabled":True,"destOverride":["http","tls","quic"]}},
   {"listen":"127.0.0.1","port":10085,"protocol":"dokodemo-door",
    "settings":{"address":"127.0.0.1"},"tag":"api"}],
 "outbounds":[{"protocol":"freedom","tag":"direct"}],
 "routing":{"rules":[{"type":"field","inboundTag":["api"],"outboundTag":"api"}]}}
print(json.dumps(cfg,indent=2))`;

function creds(serverId: string) {
  const s = getServerSsh(serverId);
  if (!s) throw new Error('Сервер не найден.');
  // SSH-ключ панели приоритетнее пароля (после hardening пароль может быть отключён).
  if (s.keyEnc) {
    return { host: s.host, port: s.port, username: s.user, privateKey: decryptSecret(s.keyEnc) };
  }
  if (!s.passwordEnc) throw new Error('Для сервера не задан SSH-доступ — выпуск конфигов невозможен.');
  const secret = decryptSecret(s.passwordEnc);
  // Приватный ключ или пароль — определяем по содержимому.
  const auth = /PRIVATE KEY/.test(secret) ? { privateKey: secret } : { password: secret };
  return { host: s.host, port: s.port, username: s.user, ...auth };
}

function runScript(
  c: { host: string; port: number; username: string; password?: string; privateKey?: string },
  script: string,
  timeoutMs = 30000,
): Promise<string> {
  return new Promise((resolve, reject) => {
    const conn = new Client();
    let out = '';
    let err = '';
    const timer = setTimeout(() => {
      conn.end();
      reject(new Error('SSH: таймаут'));
    }, timeoutMs);
    conn.on('ready', () => {
      conn.exec('bash -s', (e, stream) => {
        if (e) {
          clearTimeout(timer);
          conn.end();
          return reject(e);
        }
        stream.on('close', (code: number) => {
          clearTimeout(timer);
          conn.end();
          code === 0 ? resolve(out) : reject(new Error(`SSH exit ${code}: ${err.slice(0, 300)}`));
        });
        stream.on('data', (d: Buffer) => (out += d.toString()));
        stream.stderr.on('data', (d: Buffer) => (err += d.toString()));
        stream.end(script);
      });
    });
    conn.on('error', (e) => {
      clearTimeout(timer);
      reject(e);
    });
    conn.connect({
      host: c.host, port: c.port, username: c.username, password: c.password, privateKey: c.privateKey,
      // Медленный сервер за NAT + Nginx Proxy Manager (напр. домашний, SSH через доп. TCP-хоп)
      // не успевал KEX+auth за 15с → «Timed out while waiting for handshake». Даём 30с и
      // keepalive: держит exec-стрим живым и быстро детектит мёртвый TCP через прокси.
      readyTimeout: 30000, keepaliveInterval: 10000, keepaliveCountMax: 3,
    });
  });
}


const san = (n: string) => (n.replace(/[^\w .-]/g, '').trim().slice(0, 40) || 'device');
const grab = (out: string, k: string) => out.match(new RegExp('^' + k + '=(.+)$', 'm'))?.[1]?.trim();

// Защита от инъекции в удалённые shell/python-скрипты. Для штатно выпущенных
// конфигов значения генерирует сам сервер (uuid из /proc/…/random/uuid, ключи awg),
// но uuid/public_key/ip могут прийти и из ИМПОРТА чужой БД или от админа. Пропускаем
// в скрипт ТОЛЬКО строго ожидаемый алфавит; иначе — отказ (или пропуск в bulk-resync).
const isUuid = (v: string | null | undefined): v is string => !!v && /^[0-9a-fA-F-]{8,64}$/.test(v);
const isWgKey = (v: string | null | undefined): v is string => !!v && /^[A-Za-z0-9+/=]{40,50}$/.test(v);
const isIpv4 = (v: string | null | undefined): v is string =>
  !!v && /^(\d{1,3}\.){3}\d{1,3}$/.test(v) && v.split('.').every((o) => Number(o) <= 255);
function assertUuid(v: string): string {
  if (!isUuid(v)) throw new Error('Некорректный идентификатор клиента (uuid).');
  return v;
}
function assertWgKey(v: string): string {
  if (!isWgKey(v)) throw new Error('Некорректный публичный ключ.');
  return v;
}

// Последовательный доступ к серверу: правки server.json/awg0.conf нельзя делать
// параллельно (иначе гонка → битый конфиг → xray -test падает, exit 23).
const serverLocks = new Map<string, Promise<unknown>>();
function withServerLock<T>(serverId: string, fn: () => Promise<T>): Promise<T> {
  const prev = serverLocks.get(serverId) ?? Promise.resolve();
  const run = prev.then(fn, fn);
  serverLocks.set(
    serverId,
    run.catch(() => {}),
  );
  return run;
}

// ── Параметры обфускации AmneziaWG ──
// ВАЖНО: они должны быть УНИКАЛЬНЫ для каждого сервера. Если у всех серверов
// одинаковые «магические» H1..H4, само это число становится подписью → DPI может
// заблокировать все наши серверы одним правилом. Параметры кладём в keyvault
// рядом с ключами: восстановление по домену возвращает и ключ, и параметры,
// поэтому ранее выданные конфиги продолжают работать.
export interface AwgParams {
  Jc: number; Jmin: number; Jmax: number;
  S1: number; S2: number;
  H1: number; H2: number; H3: number; H4: number;
}

const rnd = (min: number, max: number) => min + Math.floor(Math.random() * (max - min + 1));

export function genAwgParams(): AwgParams {
  const Jmin = rnd(8, 40);
  const Jmax = Math.min(1280, Jmin + rnd(20, 60));
  const S1 = rnd(15, 120);
  let S2 = rnd(15, 120);
  while (S2 === S1 + 56) S2 = rnd(15, 120); // требование AmneziaWG: S1+56 ≠ S2
  const hs = new Set<number>();
  while (hs.size < 4) hs.add(rnd(5, 2147483600)); // > 4, чтобы не совпасть с типами WireGuard
  const [H1, H2, H3, H4] = [...hs];
  return { Jc: rnd(3, 10), Jmin, Jmax, S1, S2, H1: H1!, H2: H2!, H3: H3!, H4: H4! };
}

/** Прочитать параметры уже установленного awg0 (чтобы НЕ менять их при переустановке). */
export async function sshReadAwgParams(server: Server): Promise<AwgParams | null> {
  try {
    const out = await runScript(
      creds(server.id),
      `CONF=/etc/amnezia/amneziawg/awg0.conf
[ -f "$CONF" ] || { echo NONE; exit 0; }
p(){ awk -F'= ' -v k="$1" 'index($0,k" ")==1{print $2; exit}' "$CONF"; }
for k in Jc Jmin Jmax S1 S2 H1 H2 H3 H4; do echo "$k=$(p $k)"; done`,
      20000,
    );
    if (/NONE/.test(out)) return null;
    const num = (k: string) => {
      const v = grab(out, k);
      const n = v ? Number(v) : NaN;
      return Number.isFinite(n) ? n : null;
    };
    const p: Record<string, number | null> = {};
    for (const k of ['Jc', 'Jmin', 'Jmax', 'S1', 'S2', 'H1', 'H2', 'H3', 'H4']) p[k] = num(k);
    if (Object.values(p).some((v) => v === null)) return null;
    return p as unknown as AwgParams;
  } catch {
    return null;
  }
}

/**
 * Параметры обфускации перед записью в awg0.conf: целые в допустимых границах (идут в bash
 * без кавычек — это и защита от инъекции). Вне границ — ОШИБКА, а не «значение по
 * умолчанию»: с 13.08.2026 граница стояла 2 000 000 000 при генераторе до 2 147 483 600, и
 * лишнее H молча становилось 1/2/3/4 — то есть БЕЗ маскировки, а панель хранила у себя
 * «правильное» число («Франция 1»: H1=1 при 2012218649 в панели, «Франция»: H3=3).
 * H — uint32, как в AmneziaWG.
 */
export function checkAwgParams(raw: AwgParams): AwgParams {
  const lim: Record<keyof AwgParams, number> = {
    Jc: 128, Jmin: 1280, Jmax: 1280, S1: 1280, S2: 1280, H1: 4294967295, H2: 4294967295, H3: 4294967295, H4: 4294967295,
  };
  const src = raw as unknown as Record<string, unknown>;
  const out = {} as AwgParams;
  for (const k of Object.keys(lim) as Array<keyof AwgParams>) {
    const n = Number(src[k]);
    if (!Number.isInteger(n) || n < 0 || n > lim[k]) {
      throw new Error(`Параметр AmneziaWG ${k}=${String(src[k])} вне допустимого — установка остановлена, чтобы не записать на сервер не то, что знает панель`);
    }
    out[k] = n;
  }
  return out;
}

const AWG_KEYS = ['Jc', 'Jmin', 'Jmax', 'S1', 'S2', 'H1', 'H2', 'H3', 'H4'] as const;
export const sameAwgParams = (a: AwgParams | null, b: AwgParams | null): boolean =>
  !!a && !!b && AWG_KEYS.every((k) => Number(a[k]) === Number(b[k]));

/**
 * Какие параметры маскировки ставить при (пере)установке. Главное — не сломать уже
 * выданные конфиги: параметры клиента и сервера обязаны совпадать до числа.
 *
 * 30.08.2026 смена порта AmneziaWG переустановила «Францию 1» с параметрами из копии в
 * панели, а копия разошлась с сервером ещё 23.08 при переезде на новую машину — все девять
 * выданных конфигов перестали подключаться в ту же минуту. Поэтому истина — то, что на
 * руках у людей (самый свежий выданный конфиг): из сервера и копии берём тот вариант, что
 * с ним совпадает, а если не совпадает ни один — сам набор из конфига. Конфигов нет — то,
 * что стоит на сервере, иначе копия панели, иначе новые случайные.
 */
export function pickAwgParams(o: {
  onServer: AwgParams | null;
  stored: AwgParams | null;
  issued: AwgParams | null;
  fresh: () => AwgParams;
}): { params: AwgParams; source: 'server' | 'stored' | 'issued' | 'new'; storedDiffers: boolean } {
  let params: AwgParams;
  let source: 'server' | 'stored' | 'issued' | 'new';
  if (o.issued) {
    if (sameAwgParams(o.onServer, o.issued)) [params, source] = [o.onServer!, 'server'];
    else if (sameAwgParams(o.stored, o.issued)) [params, source] = [o.stored!, 'stored'];
    else [params, source] = [o.issued, 'issued'];
  } else if (o.onServer) [params, source] = [o.onServer, 'server'];
  else if (o.stored) [params, source] = [o.stored, 'stored'];
  else [params, source] = [o.fresh(), 'new'];
  return { params, source, storedDiffers: !!o.stored && !sameAwgParams(o.stored, params) };
}

/** Установка Docker и скачивание образов с запасными путями (вставляется в скрипт установки).
 *  26.11.2026: у нового сервера сеть хостера подменяла сертификат get.docker.com
 *  («curl: (60) … no alternative certificate subject name»), и установка обрывалась.
 *  Теперь: официальный скрипт → пакет docker.io из репозитория дистрибутива (обычно зеркало
 *  самого хостера); образ — Docker Hub → его копия на mirror.gcr.io (как у openspeedtest).
 *  Проверку сертификатов НЕ отключаем: подменённый скрипт выполнился бы от root. */
export const DOCKER_SH = String.raw`novpn_install_docker() {
  : > /tmp/docker-install.log
  if curl -fsSL --max-time 90 https://get.docker.com -o /tmp/get-docker.sh >>/tmp/docker-install.log 2>&1; then
    sh /tmp/get-docker.sh >>/tmp/docker-install.log 2>&1 || true
  fi
  rm -f /tmp/get-docker.sh
  command -v docker >/dev/null 2>&1 && return 0
  echo "  get.docker.com не сработал — ставлю пакет docker.io из репозитория дистрибутива…"
  # Официальный скрипт мог успеть подключить download.docker.com, до которого нет связи, —
  # такой источник ломает каждый следующий apt-get update.
  rm -f /etc/apt/sources.list.d/docker.list /etc/apt/sources.list.d/docker.sources
  DEBIAN_FRONTEND=noninteractive apt-get -o DPkg::Lock::Timeout=300 update -qq >>/tmp/docker-install.log 2>&1 || true
  DEBIAN_FRONTEND=noninteractive apt-get -o DPkg::Lock::Timeout=300 install -y -qq docker.io >>/tmp/docker-install.log 2>&1 || true
  command -v docker >/dev/null 2>&1
}
novpn_pull() {
  docker image inspect "$1" >/dev/null 2>&1 && return 0
  docker pull -q "$1" >/dev/null 2>&1 && return 0
  docker pull -q "mirror.gcr.io/$1" >/dev/null 2>&1 && docker tag "mirror.gcr.io/$1" "$1" && return 0
  return 1
}`;

/** Свой Go для сборки amneziawg-go, когда Go из репозитория старше нужного (go.mod: 1.25.0).
 *  26.11.2026 тот же сервер: «invalid go version '1.25.0': must match format 1.23» — Go ≤ 1.20
 *  не понимает go.mod и не умеет сам докачать свежий toolchain, сборка падала дважды.
 *  Официальный архив с нескольких зеркал; контрольная сумма зашита здесь (с go.dev/dl), так что
 *  с любого зеркала встаёт только этот файл. Go ≥ 1.21 при нужде сам докачает новее (GOPROXY). */
export const GO_BOOT = {
  version: '1.27.4',
  sha256: {
    amd64: '7226736c2339719cda28fbf3a54d71aa63bcefe376e98cef00034268dab24840',
    arm64: '3392582988a273a87ab5043ee1b2c9c17a2c3c00580bf9326c47a2e0aaaeac92',
  },
};
export const GO_SH = String.raw`NOVPN_GO_VER=${GO_BOOT.version}
NOVPN_GO_SHA_amd64=${GO_BOOT.sha256.amd64}
NOVPN_GO_SHA_arm64=${GO_BOOT.sha256.arm64}
NOVPN_GO_DIR=/usr/local/novpn-go
novpn_fetch_go() {
  local ga sum f base rc
  case "$(uname -m)" in
    x86_64|amd64) ga=amd64; sum=$NOVPN_GO_SHA_amd64;;
    aarch64|arm64) ga=arm64; sum=$NOVPN_GO_SHA_arm64;;
    *) echo "  свой Go: архитектура $(uname -m) не поддержана" >>/tmp/awggo.log; return 1;;
  esac
  f="go$NOVPN_GO_VER.linux-$ga.tar.gz"
  rm -f /tmp/novpn-go.tgz
  for base in https://dl.google.com/go https://golang.google.cn/dl https://mirrors.aliyun.com/golang https://mirrors.ustc.edu.cn/golang https://mirrors.nju.edu.cn/golang; do
    curl -fsSL --max-time 600 "$base/$f" -o /tmp/novpn-go.tgz >>/tmp/awggo.log 2>&1 || { rm -f /tmp/novpn-go.tgz; continue; }
    [ "$(sha256sum /tmp/novpn-go.tgz | cut -d' ' -f1)" = "$sum" ] && break
    echo "  свой Go: $base — контрольная сумма не совпала, пропускаю" >>/tmp/awggo.log
    rm -f /tmp/novpn-go.tgz
  done
  [ -f /tmp/novpn-go.tgz ] || return 1
  rm -rf "$NOVPN_GO_DIR" && mkdir -p "$NOVPN_GO_DIR" && tar -C "$NOVPN_GO_DIR" --strip-components=1 -xzf /tmp/novpn-go.tgz
  rc=$?
  rm -f /tmp/novpn-go.tgz
  [ "$rc" -eq 0 ] && [ -x "$NOVPN_GO_DIR/bin/go" ]
}`;

// ── Провижининг сервера с нуля (xray Reality + AmneziaWG) ──
// Скрипт без bash-${…} (кроме инжектов сверху) — безопасно в JS-шаблоне.
// Параметры обфускации AWG фиксированы → восстановление по домену требует только приватный ключ.
export function buildInstallScript(o: {
  sni: string; realityPriv: string; shortId: string; awgPriv: string; xray: boolean; awg: boolean; awgParams: AwgParams;
  xrayPort: number; awgPort: number;
}): string {
  // Порты — целые в допустимом диапазоне (защита от инъекции: идут в bash без кавычек).
  const port = (v: number, def: number) => (Number.isInteger(v) && v >= 1 && v <= 65535 ? v : def);
  const xrayPort = port(o.xrayPort, 443);
  const awgPort = port(o.awgPort, 51820);
  const q = (s: string) => `'${s.replace(/'/g, "'\\''")}'`;
  const a = checkAwgParams(o.awgParams);
  return `set -e
SNI=${q(o.sni)}
REALITY_PRIV=${q(o.realityPriv)}
SHORT_ID=${q(o.shortId)}
AWG_PRIV=${q(o.awgPriv)}
WANT_XRAY=${o.xray ? '1' : '0'}
WANT_AWG=${o.awg ? '1' : '0'}
IFACE="$(ip route get 8.8.8.8 2>/dev/null | grep -oP 'dev \\K\\S+' | head -1)"
[ -z "$IFACE" ] && IFACE=eth0
# Параметры обфускации — УНИКАЛЬНЫ для сервера (приходят из панели/keyvault).
JC=${a.Jc}; JMIN=${a.Jmin}; JMAX=${a.Jmax}; S1=${a.S1}; S2=${a.S2}
H1=${a.H1}; H2=${a.H2}; H3=${a.H3}; H4=${a.H4}
${DOCKER_SH}
${GO_SH}

if [ "$WANT_XRAY" = "1" ]; then
  echo "== xray =="
  # Docker нужен для Xray (контейнер teddysun/xray). Ставим/поднимаем, если его нет
  # или демон не запущен (на домашних серверах Docker может быть не установлен).
  # Сообщения о сбоях — в поток ошибок: панель показывает именно его.
  if ! command -v docker >/dev/null 2>&1; then
    echo "  ставлю docker…"
    novpn_install_docker || { echo "DOCKER_FAIL: Docker не установился ни скриптом get.docker.com, ни пакетом docker.io:" >&2; tail -6 /tmp/docker-install.log >&2 2>/dev/null; exit 1; }
  fi
  systemctl enable --now docker >/dev/null 2>&1 || service docker start >/dev/null 2>&1 || true
  for i in $(seq 1 20); do docker info >/dev/null 2>&1 && break; sleep 1; done
  docker info >/dev/null 2>&1 || { echo "DOCKER_FAIL: демон Docker не запустился" >&2; exit 1; }
  mkdir -p /opt/amnezia/xray
  novpn_pull ${XRAY_IMAGE} || { echo "XRAY_FAIL: образ ${XRAY_IMAGE} не скачался ни с Docker Hub, ни с mirror.gcr.io" >&2; exit 1; }
  if [ -z "$REALITY_PRIV" ]; then
    KP=$(docker run --rm ${XRAY_IMAGE} xray x25519)
    REALITY_PRIV=$(echo "$KP" | grep -iE 'private' | grep -oE '[A-Za-z0-9_/+-]{40,}' | head -1)
  fi
  REALITY_PUB=$(docker run --rm ${XRAY_IMAGE} xray x25519 -i "$REALITY_PRIV" | grep -iE 'public' | grep -oE '[A-Za-z0-9_/+-]{40,}' | head -1)
  [ -z "$SHORT_ID" ] && SHORT_ID=$(openssl rand -hex 8)
  python3 - "$SNI" "$REALITY_PRIV" "$SHORT_ID" > /opt/amnezia/xray/server.json <<'PY'
${XRAY_SERVER_JSON_PY}
PY
  docker rm -f amnezia-xray >/dev/null 2>&1 || true
  docker run -d --name amnezia-xray --restart always -p ${xrayPort}:443 -v /opt/amnezia/xray:/opt/amnezia/xray ${XRAY_IMAGE} xray run -c /opt/amnezia/xray/server.json >/dev/null
  sleep 3
  docker exec amnezia-xray xray -test -config /opt/amnezia/xray/server.json >/dev/null || { echo "XRAY_FAIL: конфиг Xray не прошёл проверку" >&2; exit 1; }
  echo "REALITY_PRIV=$REALITY_PRIV"; echo "REALITY_PUB=$REALITY_PUB"; echo "SHORT_ID=$SHORT_ID"; echo "SNI=$SNI"
fi

if [ "$WANT_AWG" = "1" ]; then
  echo "== awg =="
  if ! command -v awg >/dev/null 2>&1; then
    export DEBIAN_FRONTEND=noninteractive
    . /etc/os-release 2>/dev/null || true
    # Свежий бокс: cloud-init/unattended-upgrades держат dpkg-lock → apt install падает
    # «could not get lock» (частый сбой провижининга на новом Ubuntu). Ждём освобождения
    # (до ~5 мин) + включаем встроенный таймаут apt для последующих вызовов.
    mkdir -p /etc/apt/apt.conf.d && printf 'DPkg::Lock::Timeout "300";\n' > /etc/apt/apt.conf.d/99lock-timeout 2>/dev/null || true
    for _ in $(seq 1 100); do fuser /var/lib/dpkg/lock-frontend >/dev/null 2>&1 || fuser /var/lib/apt/lists/lock >/dev/null 2>&1 || break; sleep 3; done
    # amneziawg-tools из репозитория amnezia. Ubuntu — PPA; если для текущего релиза
    # пакетов нет (свежий релиз типа resolute/26.04) ИЛИ это Debian — подключаем набор
    # noble (LTS) напрямую по ключу. noble-пакеты ставятся и на Ubuntu 26.04, и на Debian.
    if [ "$ID" = "ubuntu" ]; then
      add-apt-repository -y ppa:amnezia/ppa >/tmp/ppa.log 2>&1 || true
      apt-get update -qq >/dev/null 2>&1 || true
    fi
    if ! apt-cache policy amneziawg-tools 2>/dev/null | grep -qE 'Candidate: [0-9]'; then
      rm -f /etc/apt/sources.list.d/amnezia-ubuntu-ppa-*.sources /etc/apt/sources.list.d/amnezia-ubuntu-ppa-*.list 2>/dev/null || true
      curl -fsSL "https://keyserver.ubuntu.com/pks/lookup?op=get&search=0x75c9dd72c799870e310542e24166f2c257290828" 2>/dev/null | gpg --dearmor -o /usr/share/keyrings/amnezia.gpg 2>/dev/null || true
      echo "deb [signed-by=/usr/share/keyrings/amnezia.gpg] https://ppa.launchpadcontent.net/amnezia/ppa/ubuntu noble main" > /etc/apt/sources.list.d/amnezia.list
      apt-get update -qq >/dev/null 2>&1 || true
    fi
    apt-get install -y -qq amneziawg-tools >/tmp/awgtools.log 2>&1 || true
    command -v awg >/dev/null 2>&1 || { echo "AWG_FAIL: не установились amneziawg-tools" >&2; tail -12 /tmp/awgtools.log >&2 2>/dev/null; exit 1; }
    # Быстрый путь — модуль ядра под ТЕКУЩЕЕ ядро через dkms (Ubuntu). Best-effort.
    apt-get install -y -qq dkms "linux-headers-$(uname -r)" amneziawg-dkms >/tmp/awgdkms.log 2>&1 || true
  fi
  modprobe amneziawg 2>/dev/null || true
  # Если модуль ядра не загрузился (частое на свежих VPS/Debian: работающее ядро старше
  # доступных заголовков) — userspace amneziawg-go: без модуля ядра, работает на любом
  # ядре/дистрибутиве. Собираем из исходников (go есть в репах Ubuntu и Debian).
  AWG_USERSPACE=""
  if ! lsmod 2>/dev/null | grep -q "^amneziawg"; then
    if ! command -v amneziawg-go >/dev/null 2>&1; then
      export DEBIAN_FRONTEND=noninteractive
      apt-get install -y -qq golang-go git make >/tmp/awggo-dep.log 2>&1 || true
      rm -rf /tmp/awg-go
      git clone --depth=1 https://github.com/amnezia-vpn/amneziawg-go /tmp/awg-go >/tmp/awggo.log 2>&1 && \
        ( cd /tmp/awg-go && make >>/tmp/awggo.log 2>&1 && install -m755 amneziawg-go /usr/bin/amneziawg-go ) || true
      # 02.11.2026 Франция: go из репы старше нужного, а свежий Go (toolchain) proxy.golang.org
      # этому адресу отдавал 403 — сборка падала. Повтор через зеркала (| — дальше на любой ошибке).
      command -v amneziawg-go >/dev/null 2>&1 || ( cd /tmp/awg-go && \
        GOPROXY='https://goproxy.cn|https://goproxy.io|https://proxy.golang.org|direct' make >>/tmp/awggo.log 2>&1 && \
        install -m755 amneziawg-go /usr/bin/amneziawg-go ) || true
      # 26.11.2026: Go из репозитория старше 1.21 не понимает go.mod и не докачивает новый —
      # ставим свой (официальный архив, сумма проверяется), собираем им и сразу убираем.
      if ! command -v amneziawg-go >/dev/null 2>&1 && [ -d /tmp/awg-go ]; then
        echo "  Go из репозитория не подошёл — скачиваю Go $NOVPN_GO_VER…"
        novpn_fetch_go && ( cd /tmp/awg-go && PATH="$NOVPN_GO_DIR/bin:$PATH" \
          GOPROXY='https://proxy.golang.org|https://goproxy.cn|https://goproxy.io|direct' make >>/tmp/awggo.log 2>&1 && \
          install -m755 amneziawg-go /usr/bin/amneziawg-go ) || true
        rm -rf "$NOVPN_GO_DIR"
      fi
    fi
    command -v amneziawg-go >/dev/null 2>&1 || { echo "AWG_FAIL: ни модуль ядра, ни userspace" >&2; tail -12 /tmp/awggo.log >&2 2>/dev/null; exit 1; }
    AWG_USERSPACE=1
  fi
  [ -z "$AWG_PRIV" ] && AWG_PRIV=$(awg genkey)
  AWG_PUB=$(printf '%s' "$AWG_PRIV" | awg pubkey)
  mkdir -p /etc/amnezia/amneziawg
  cat > /etc/amnezia/amneziawg/awg0.conf <<CONF
[Interface]
PrivateKey = $AWG_PRIV
Address = 10.8.1.1/24
ListenPort = ${awgPort}
MTU = 1280
Jc = $JC
Jmin = $JMIN
Jmax = $JMAX
S1 = $S1
S2 = $S2
H1 = $H1
H2 = $H2
H3 = $H3
H4 = $H4
PostUp = iptables -t nat -A POSTROUTING -o $IFACE -j MASQUERADE; iptables -A FORWARD -i awg0 -j ACCEPT; iptables -A FORWARD -o awg0 -j ACCEPT; iptables -t mangle -A FORWARD -o awg0 -p tcp -m tcp --tcp-flags SYN,RST SYN -j TCPMSS --set-mss 1240; iptables -t mangle -A FORWARD -i awg0 -p tcp -m tcp --tcp-flags SYN,RST SYN -j TCPMSS --set-mss 1240
PostDown = iptables -t nat -D POSTROUTING -o $IFACE -j MASQUERADE; iptables -D FORWARD -i awg0 -j ACCEPT; iptables -D FORWARD -o awg0 -j ACCEPT; iptables -t mangle -D FORWARD -o awg0 -p tcp -m tcp --tcp-flags SYN,RST SYN -j TCPMSS --set-mss 1240; iptables -t mangle -D FORWARD -i awg0 -p tcp -m tcp --tcp-flags SYN,RST SYN -j TCPMSS --set-mss 1240
CONF
  chmod 600 /etc/amnezia/amneziawg/awg0.conf
  sysctl -qw net.ipv4.ip_forward=1
  grep -q '^net.ipv4.ip_forward=1' /etc/sysctl.conf || echo 'net.ipv4.ip_forward=1' >> /etc/sysctl.conf
  # userspace-режим сохраняем в systemd-сервисе, чтобы awg0 поднимался и после ребута.
  if [ -n "$AWG_USERSPACE" ]; then
    mkdir -p /etc/systemd/system/awg-quick@awg0.service.d
    cat > /etc/systemd/system/awg-quick@awg0.service.d/userspace.conf <<'DROPIN'
[Service]
Environment=WG_QUICK_USERSPACE_IMPLEMENTATION=amneziawg-go
DROPIN
    systemctl daemon-reload 2>/dev/null || true
    export WG_QUICK_USERSPACE_IMPLEMENTATION=amneziawg-go
  fi
  awg-quick down awg0 2>/dev/null || true
  awg-quick up awg0
  systemctl enable awg-quick@awg0 >/dev/null 2>&1 || true
  ip link show awg0 >/dev/null || { echo "AWG0_FAIL: интерфейс awg0 не поднялся" >&2; exit 1; }
  echo "AWG_PRIV=$AWG_PRIV"; echo "AWG_PUB=$AWG_PUB"
fi
# Открыть выбранные публичные порты в файрволе (ufw персистентно + iptables немедленно).
# Нестандартные порты иначе снаружи недоступны, хотя служба слушает.
openp(){ pr="\${2:-tcp}"; if command -v ufw >/dev/null 2>&1 && ufw status 2>/dev/null | grep -qiw active; then ufw allow "$1"/"$pr" >/dev/null 2>&1 || true; fi; iptables -C INPUT -p "$pr" --dport "$1" -j ACCEPT 2>/dev/null || iptables -I INPUT -p "$pr" --dport "$1" -j ACCEPT 2>/dev/null || true; }
[ "$WANT_XRAY" = "1" ] && openp ${xrayPort} tcp
[ "$WANT_AWG" = "1" ] && openp ${awgPort} udp

# Страница проверки связи на 8081. Зачем: когда человек говорит «не подключается»,
# первый вопрос — доходит ли вообще его сеть до сервера. Прокси и VPN-порты для этого
# не годятся (прокси отвечает 407, а браузер показывает пустоту), поэтому отдельная
# страница: открылась — адрес доступен, режут протокол; не открылась — провайдер
# блокирует сам адрес. Отдаёт ОДИН статичный ответ, ничего не проксирует и не читает
# с диска. Порт 8081, а не 80: 80 нужен свободным для выпуска сертификатов.
mkdir -p /opt/novpn-check
cat > /opt/novpn-check/server.py <<'PYCHK'
#!/usr/bin/env python3
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import datetime

PAGE = """<!doctype html><html lang="ru"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Связь есть</title><style>
body{{margin:0;min-height:100vh;display:grid;place-items:center;background:#0f1115;color:#e8eaed;
font:16px/1.6 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;text-align:center}}
.c{{padding:32px}} .ok{{font-size:64px;line-height:1;color:#3ddc84}} h1{{font-size:22px;margin:14px 0 6px}}
.m{{color:#9aa1ad;font-size:14px}} code{{background:#1e222b;padding:2px 8px;border-radius:6px}}
</style></head><body><div class="c">
<div class="ok">&#10003;</div><h1>Связь с сервером есть</h1>
<p class="m">Ваш адрес: <code>{ip}</code></p>
<p class="m">Время сервера: {t} UTC</p>
<p class="m">Раз эта страница открылась, сеть до сервера доходит.</p>
</div></body></html>"""

class H(BaseHTTPRequestHandler):
    server_version = "check"
    sys_version = ""
    def _send(self):
        ip = self.headers.get("X-Forwarded-For") or self.client_address[0]
        body = PAGE.format(ip=ip, t=datetime.datetime.utcnow().strftime("%Y-%m-%d %H:%M")).encode()
        self.send_response(200)
        self.send_header("Content-Type", "text/html; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)
    do_GET = do_POST = do_HEAD = _send
    def log_message(self, *a):
        pass

ThreadingHTTPServer(("0.0.0.0", 8081), H).serve_forever()
PYCHK
cat > /etc/systemd/system/novpn-check.service <<'UNITCHK'
[Unit]
Description=NoVPN: страница проверки связи (8081)
After=network.target

[Service]
ExecStart=/usr/bin/python3 /opt/novpn-check/server.py
Restart=always
RestartSec=3
NoNewPrivileges=true
PrivateTmp=true
ProtectSystem=strict
ProtectHome=true

[Install]
WantedBy=multi-user.target
UNITCHK
systemctl daemon-reload 2>/dev/null || true
systemctl enable --now novpn-check >/dev/null 2>&1 || true
systemctl restart novpn-check >/dev/null 2>&1 || true
openp 8081 tcp

echo INSTALL_DONE`;
}

/** Новый SSH-ключ для перевода сервера на вход по ключу (28.11.2026): ed25519 в формате
 *  OpenSSH — годится и для `ssh -i`, и для панели. Подпись ключа — только латиница
 *  (novpn-<имя>-<дата>): кириллица и пробелы в комментарии ломают часть клиентов. */
export function generateSshKey(label: string): { privateKey: string; publicKey: string } {
  const slug = label.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'server';
  const comment = `novpn-${slug}-${new Date().toISOString().slice(0, 10).replace(/-/g, '')}`;
  const k = ssh2.utils.generateKeyPairSync('ed25519', { comment });
  const privateKey = k.private.replace(/\r\n/g, '\n').replace(/\n*$/, '\n');
  return { privateKey, publicKey: k.public.trim() };
}

/** Безопасный перевод сервера на вход по SSH-КЛЮЧУ (key-only). Строго по порядку:
 *  1) ставим публичный ключ в authorized_keys ПАРОЛЕМ; 2) делаем НОВЫЙ тест-вход этим
 *  ключом; 3) только при успехе сохраняем ключ в БД и отключаем PasswordAuthentication.
 *  Пароль в БД остаётся до подтверждённого серверного отключения — не запираем себя. */
export async function sshHardenToKey(server: Server, privateKey: string): Promise<{ publicKey: string; passwordDisabled: boolean }> {
  const s = getServerSsh(server.id);
  if (!s) throw new Error('Сервер не найден.');
  if (!s.passwordEnc) throw new Error('Для перевода на ключ нужен текущий доступ по паролю.');
  const pw = decryptSecret(s.passwordEnc);
  const parsed = ssh2.utils.parseKey(privateKey);
  if (!parsed || parsed instanceof Error) throw new Error('Некорректный приватный SSH-ключ.');
  const key = Array.isArray(parsed) ? parsed[0]! : parsed;
  const pubLine = `${key.type} ${key.getPublicSSH().toString('base64')} novpn-panel`;
  if (!/^[A-Za-z0-9@:. _+/=-]+$/.test(pubLine)) throw new Error('Не удалось сформировать публичный ключ.');
  const pwCreds = { host: s.host, port: s.port, username: s.user, password: pw };
  // 1) установить публичный ключ (паролем)
  await runScript(pwCreds, `set -e
mkdir -p ~/.ssh && chmod 700 ~/.ssh
touch ~/.ssh/authorized_keys && chmod 600 ~/.ssh/authorized_keys
grep -qxF '${pubLine}' ~/.ssh/authorized_keys || echo '${pubLine}' >> ~/.ssh/authorized_keys
echo KEY_ADDED`, 30000);
  // 2) НОВЫЙ тест-вход ключом
  const keyCreds = { host: s.host, port: s.port, username: s.user, privateKey };
  const t = await runScript(keyCreds, 'echo KEY_LOGIN_OK', 20000).catch(() => '');
  if (!/KEY_LOGIN_OK/.test(t)) throw new Error('Тестовый вход по ключу не удался — пароль НЕ отключён, ничего не менял.');
  // 3) ключ подтверждён → сохраняем в БД (панель теперь ходит ключом)
  setServerSshKey(server.id, encryptSecret(privateKey));
  // 4) отключаем пароль: пишем ПРИОРИТЕТНЫЙ drop-in (00-*, читается раньше при Include)
  //    + правим основной конфиг, reload, и ПРОВЕРЯЕМ эффективное значение через sshd -T.
  //    Пароль в БД чистим ТОЛЬКО если реально отключён (иначе ложное чувство защиты). #4
  const out = await runScript(keyCreds, `set +e
mkdir -p /etc/ssh/sshd_config.d
printf 'PasswordAuthentication no\\nKbdInteractiveAuthentication no\\n' > /etc/ssh/sshd_config.d/00-novpn-harden.conf
sed -i 's/^#\\?PasswordAuthentication.*/PasswordAuthentication no/' /etc/ssh/sshd_config
grep -q '^PasswordAuthentication no' /etc/ssh/sshd_config || echo 'PasswordAuthentication no' >> /etc/ssh/sshd_config
(systemctl reload ssh 2>/dev/null || systemctl reload sshd 2>/dev/null || service ssh reload 2>/dev/null || true)
sleep 1
echo "EFFECTIVE=$(sshd -T 2>/dev/null | awk '/^passwordauthentication/{print $2}')"
echo HARDENED`, 30000);
  const effOff = /EFFECTIVE=no/.test(out);
  if (effOff) disableServerSshPassword(server.id);
  return { publicKey: pubLine, passwordDisabled: effOff };
}

/** Подобрать СВОБОДНЫЙ публичный порт на сервере (через ss по SSH). prefer — желаемый
 *  (напр. 443 для Xray, если свободен). Иначе случайный высокий, независимо от других
 *  компонентов (не последовательный). Избегаем занятых и явно исключённых портов. */
export async function sshPickPort(server: Server, proto: 'tcp' | 'udp', prefer?: number, exclude: number[] = []): Promise<number> {
  // 22/80 избегаем всегда (SSH + ACME/веб). 443 НЕ исключаем — Xray его законно
  // предпочитает (prefer=443), а занятость всё равно проверит ss ниже. #12.
  const bad = new Set([22, 80, ...exclude].filter(Boolean));
  const cand: number[] = [];
  if (prefer && !bad.has(prefer)) cand.push(prefer);
  for (let i = 0; i < 16 && cand.length < 16; i++) {
    const p = 20000 + Math.floor(Math.random() * 40000);
    if (!bad.has(p) && !cand.includes(p)) cand.push(p);
  }
  const flag = proto === 'udp' ? '-uln' : '-tln';
  const list = cand.join(' ');
  const out = await runScript(creds(server.id), `for p in ${list}; do ss ${flag} 2>/dev/null | grep -qE "[:.]$p " && echo "$p=busy" || echo "$p=free"; done`, 20000);
  for (const c of cand) if (new RegExp(`(^|\\n)${c}=free`).test(out)) return c;
  return prefer && !bad.has(prefer) ? prefer : cand[cand.length - 1]!;
}

/** Свободен ли порт на сервере (через ss по SSH). Для подсказки «порт занят». */
export async function sshIsPortFree(server: Server, proto: 'tcp' | 'udp', port: number): Promise<boolean> {
  if (!Number.isInteger(port) || port < 1 || port > 65535) return false;
  const flag = proto === 'udp' ? '-uln' : '-tln';
  const out = await runScript(creds(server.id), `ss ${flag} 2>/dev/null | grep -qE "[:.]${port} " && echo BUSY || echo FREE`, 15000).catch(() => 'FREE');
  return /FREE/.test(out) && !/BUSY/.test(out);
}

/** Самопроверка установки: что РЕАЛЬНО работает на сервере. 02.11.2026 установка Франции
 *  встала наполовину (Xray есть, AmneziaWG нет), а панель сказала лишь «SSH exit 1». */
export interface InstallCheck {
  key: 'xray' | 'awg' | 'http' | 'socks' | 'https' | 'sshguard';
  name: string;
  ok: boolean;
  detail: string;
}
export interface InstallCheckWant {
  xray?: boolean;
  awg?: boolean;
  http?: boolean;
  socks?: boolean;
  https?: boolean;
  /** Защита SSH включена в панели — проверить, что она на месте. */
  sshGuard?: { bruteforce: boolean; allow: boolean; port: number } | null;
}
const CHECK_NAMES: Record<InstallCheck['key'], string> = {
  xray: 'Xray', awg: 'AmneziaWG', http: 'HTTP-прокси', socks: 'SOCKS5-прокси', https: 'HTTPS-прокси', sshguard: 'Защита SSH',
};
const okPort = (v: unknown): number => (Number.isInteger(v) && (v as number) >= 1 && (v as number) <= 65535 ? (v as number) : 0);

/** Скрипт самопроверки (без SSH) — отдельно, чтобы тест проверил его без сервера. Строки
 *  «CHK <ключ> OK|FAIL <пояснение>». */
export function installCheckScript(want: InstallCheckWant, ports: Partial<ServerPorts>): string {
  const tcp = (key: string, port: number) =>
    `if ss -ltn 2>/dev/null | grep -qE "[:.]${port} "; then echo "CHK ${key} OK порт ${port}"; else echo "CHK ${key} FAIL не слушает TCP ${port}"; fi`;
  const lines: string[] = [];
  if (want.xray) {
    const p = okPort(ports.xray) || 443;
    lines.push(`S=$(docker ps --filter name=^amnezia-xray$ --format '{{.Status}}' 2>/dev/null | head -1)
if ! printf '%s' "$S" | grep -q '^Up'; then echo "CHK xray FAIL контейнер не запущен\${S:+ ($S)}"
elif ss -ltn 2>/dev/null | grep -qE "[:.]${p} "; then echo "CHK xray OK порт ${p}"
else echo "CHK xray FAIL не слушает TCP ${p}"; fi`);
  }
  if (want.awg) {
    const p = okPort(ports.awg) || 51820;
    lines.push(`if ! ip link show awg0 >/dev/null 2>&1; then echo "CHK awg FAIL нет интерфейса awg0"
elif ss -uln 2>/dev/null | grep -qE "[:.]${p} "; then echo "CHK awg OK UDP ${p}"
else echo "CHK awg FAIL не слушает UDP ${p}"; fi`);
  }
  if (want.http) lines.push(tcp('http', okPort(ports.http) || 8080));
  if (want.socks) lines.push(tcp('socks', okPort(ports.socks) || 1080));
  if (want.https) lines.push(tcp('https', okPort(ports.https) || 8443));
  const g = want.sshGuard;
  if (g && (g.bruteforce || g.allow)) {
    const parts = ['G_OK=1; G_D=""'];
    if (g.bruteforce)
      parts.push(`if systemctl is-active --quiet fail2ban 2>/dev/null && [ -f ${GUARD_JAIL} ]; then G_D="подбор пароля блокируется"; else G_OK=0; G_D="fail2ban не работает"; fi`);
    if (g.allow)
      parts.push(`if iptables -C INPUT -p tcp --dport ${okPort(g.port) || 22} -j NOVPN_SSH 2>/dev/null; then G_D="\${G_D:+$G_D, }вход только с разрешённых адресов"; else G_OK=0; G_D="\${G_D:+$G_D, }нет правила «вход только с адресов»"; fi`);
    parts.push('if [ "$G_OK" = 1 ]; then echo "CHK sshguard OK $G_D"; else echo "CHK sshguard FAIL $G_D"; fi');
    lines.push(parts.join('\n'));
  }
  return lines.join('\n');
}

export function parseInstallCheck(out: string): InstallCheck[] {
  const res: InstallCheck[] = [];
  for (const m of out.matchAll(/^CHK (xray|awg|http|socks|https|sshguard) (OK|FAIL) ?(.*)$/gm)) {
    const key = m[1] as InstallCheck['key'];
    res.push({ key, name: CHECK_NAMES[key], ok: m[2] === 'OK', detail: (m[3] ?? '').trim() });
  }
  return res;
}

/** «Xray ✓, AmneziaWG ✗ (нет интерфейса awg0)» — для сообщения об установке. */
export function formatInstallCheck(checks: InstallCheck[]): string {
  return checks.map((c) => `${c.name} ${c.ok ? '✓' : `✗ (${c.detail})`}`).join(', ');
}

/** Убрать свой контейнер Xray перед СВЕЖЕЙ установкой (ключей в панели нет): иначе он от
 *  прошлой оборванной попытки держит 443, и новый Xray уходит на случайный порт. */
export async function sshRemoveOwnXray(server: Server): Promise<void> {
  await runScript(creds(server.id), 'docker rm -f amnezia-xray >/dev/null 2>&1 || true; echo OK', 60000);
}

export async function sshVerifyInstall(server: Server, want: InstallCheckWant, ports: Partial<ServerPorts>): Promise<InstallCheck[]> {
  const script = installCheckScript(want, ports);
  if (!script) return [];
  const out = await runScript(creds(server.id), script, 30000);
  return parseInstallCheck(out);
}

/** Настроить/снять алиас старого публичного порта на новый (для совместимости со
 *  старыми конфигами при смене порта). Redirect на входе: OLD → NEW. proto tcp|udp. */
export async function sshSetPortAlias(server: Server, proto: 'tcp' | 'udp', oldPort: number, newPort: number, enable: boolean): Promise<void> {
  const op = (v: number) => (Number.isInteger(v) && v >= 1 && v <= 65535 ? v : 0);
  const o = op(oldPort);
  const n = op(newPort);
  if (!o || !n || o === n) return;
  const rule = `PREROUTING -p ${proto} --dport ${o} -j REDIRECT --to-port ${n}`;
  const script = enable
    ? `set +e
iptables -t nat -C ${rule} 2>/dev/null || iptables -t nat -A ${rule}
command -v ufw >/dev/null 2>&1 && ufw status 2>/dev/null | grep -qiw active && ufw allow ${o}/${proto} >/dev/null 2>&1
echo ALIAS_ON`
    : `set +e
iptables -t nat -D ${rule} 2>/dev/null
command -v ufw >/dev/null 2>&1 && ufw status 2>/dev/null | grep -qiw active && ufw delete allow ${o}/${proto} >/dev/null 2>&1
echo ALIAS_OFF`;
  await runScript(creds(server.id), script, 30000);
}

// Удаляем ТОЛЬКО то, что ставили сами. Чужой Amnezia/VPN на сервере не трогаем:
// раньше `rm -rf /opt/amnezia` сносил чужую установку вместе с нашей.
function buildUninstallScript(): string {
  return `set +e
# наш xray-контейнер и его конфиг
docker rm -f amnezia-xray 2>/dev/null
rm -rf /opt/amnezia/xray
# наш awg0 на хосте (чужие awg/wg интерфейсы и контейнеры не трогаем)
awg-quick down awg0 2>/dev/null
systemctl disable --now awg-quick@awg0 2>/dev/null
rm -f /etc/amnezia/amneziawg/awg0.conf
rmdir --ignore-fail-on-non-empty /etc/amnezia/amneziawg /etc/amnezia /opt/amnezia 2>/dev/null
# наши прокси
systemctl disable --now 3proxy 2>/dev/null
systemctl disable --now novpn-stunnel 2>/dev/null
rm -f /usr/local/bin/3proxy /etc/systemd/system/3proxy.service /etc/systemd/system/novpn-stunnel.service
rm -rf /etc/3proxy /etc/stunnel/novpn.conf /opt/3proxy-src
systemctl daemon-reload 2>/dev/null
echo UNINSTALL_DONE`;
}

/** Установить VPN-комплект (xray/awg). Если переданы ключи — восстановление по домену. */
export async function sshInstallServer(
  server: Server,
  opts: { xray: boolean; awg: boolean; sni?: string; realityPriv?: string; shortId?: string; awgPriv?: string; awgParams: AwgParams; xrayPort?: number; awgPort?: number },
): Promise<{ realityPriv?: string; realityPub?: string; shortId?: string; sni?: string; awgPriv?: string; awgPub?: string }> {
  const script = buildInstallScript({
    sni: opts.sni || REALITY_SNI,
    realityPriv: opts.realityPriv || '',
    shortId: opts.shortId || '',
    awgPriv: opts.awgPriv || '',
    xray: opts.xray,
    awg: opts.awg,
    awgParams: opts.awgParams,
    xrayPort: opts.xrayPort ?? 443,
    awgPort: opts.awgPort ?? 51820,
  });
  const out = await runScript(creds(server.id), script, 600000);
  if (!/INSTALL_DONE/.test(out)) throw new Error('Установка не завершилась: ' + out.slice(-300));
  return {
    realityPriv: grab(out, 'REALITY_PRIV'),
    realityPub: grab(out, 'REALITY_PUB'),
    shortId: grab(out, 'SHORT_ID'),
    sni: grab(out, 'SNI'),
    awgPriv: grab(out, 'AWG_PRIV'),
    awgPub: grab(out, 'AWG_PUB'),
  };
}

export async function sshUninstallServer(server: Server): Promise<void> {
  await runScript(creds(server.id), buildUninstallScript(), 300000);
}

/** Повторно добавить существующие устройства на переустановленный сервер (восстановление). */
export async function sshResyncDevices(
  server: Server,
  items: Array<{ name: string; protocol: string; uuid?: string | null; awgPub?: string | null; clientIp?: string | null; psk?: string | null }>,
): Promise<{ xray: string[]; awg: string[] }> {
  // Только валидные идентификаторы попадают в удалённый скрипт (см. isUuid/isWgKey/isIpv4):
  // битые/чужие значения из импорта пропускаем, чтобы они не инъектировались в shell/python.
  const xray = items.filter((i) => i.protocol === 'xray' && isUuid(i.uuid)).map((i) => ({ id: i.uuid!, name: san(i.name) }));
  const awg = items.filter(
    (i) => i.protocol === 'amneziawg' && isWgKey(i.awgPub) && isIpv4((i.clientIp || '').split('/')[0]),
  );
  const lines: string[] = ['set +e'];
  for (const a of awg) {
    const ip = (a.clientIp || '').split('/')[0];
    const pskEsc = a.psk ? a.psk.replace(/'/g, "'\\''") : '';
    if (a.psk) {
      lines.push(`printf '%s' '${pskEsc}' | awg set awg0 peer '${a.awgPub}' preshared-key /dev/stdin allowed-ips ${ip}/32`);
    } else {
      lines.push(`awg set awg0 peer '${a.awgPub}' allowed-ips ${ip}/32`);
    }
    // Пишем пира в awg0.conf, чтобы пережил перезапуск awg0. PresharedKey ОБЯЗАТЕЛЕН в conf:
    // без него `awg set` держит PSK только в памяти, а awg-quick up (ребут/рестарт) поднимает
    // пира БЕЗ PSK → рукопожатие клиента (с PSK) молча отваливается. Раньше PSK терялся при
    // любом перезапуске интерфейса, в т.ч. при восстановлении сервера на новом боксе.
    if (a.psk) {
      lines.push(`grep -q '${a.awgPub}' /etc/amnezia/amneziawg/awg0.conf || printf '\\n[Peer]\\nPublicKey = %s\\nPresharedKey = %s\\nAllowedIPs = %s/32\\n' '${a.awgPub}' '${pskEsc}' '${ip}' >> /etc/amnezia/amneziawg/awg0.conf`);
    } else {
      lines.push(`grep -q '${a.awgPub}' /etc/amnezia/amneziawg/awg0.conf || printf '\\n[Peer]\\nPublicKey = %s\\nAllowedIPs = %s/32\\n' '${a.awgPub}' '${ip}' >> /etc/amnezia/amneziawg/awg0.conf`);
    }
  }
  lines.push('echo RESYNC_DONE');
  if (awg.length) await withServerLock(server.id, () => runScript(creds(server.id), lines.join('\n'), 120000));
  // Xray — после AWG: сорвётся он, пиры уже на месте. Ошибку не глотаем: вызывающий
  // отмечает «вернули» только то, что сервер принял.
  if (xray.length) await applyXrayClients(server, { add: xray.map((x) => ({ id: x.id, email: x.name })) });
  // Возвращаем идентификаторы, которые РЕАЛЬНО попали в скрипт (прошли валидацию):
  // вызывающий (восстановление по квоте) снимает quota_blocked только с них, а не
  // безусловно — иначе устройство с битым ключом «разблокировалось» бы, не вернувшись.
  return { xray: xray.map((x) => x.id), awg: awg.map((a) => a.awgPub!).filter(Boolean) as string[] };
}

// Сбор статистики AmneziaWG: rx/tx и время последнего рукопожатия по каждому пиру.

export async function sshHasSshAccess(serverId: string): Promise<boolean> {
  const s = getServerSsh(serverId);
  // Доступ есть, если задан ПАРОЛЬ ИЛИ КЛЮЧ. Раньше смотрели только на пароль —
  // после key-only hardening (пароль обнулён, ключ есть) сервер ошибочно считался
  // недоступным, и ломались выпуск/отзыв/sync (creds() при этом ходит ключом). #1/#2.
  return !!(s && (s.passwordEnc || s.keyEnc));
}

/** Реальный аудит сервера ДО добавления (креды из формы, сервера в БД ещё нет). */
export async function sshProbe(c: { host: string; port: number; user: string; secret: string }): Promise<Record<string, string>> {
  const auth = /PRIVATE KEY/.test(c.secret) ? { privateKey: c.secret } : { password: c.secret };
  const script = `set +e
. /etc/os-release 2>/dev/null
echo "OS=$PRETTY_NAME"
echo "RAM=$(free -m | awk '/Mem:/{print $2}')"
command -v docker >/dev/null 2>&1 && echo "DOCKER=yes" || echo "DOCKER=no"
[ -f /opt/amnezia/xray/server.json ] && echo "XRAY=yes" || echo "XRAY=no"
(command -v awg >/dev/null 2>&1 || ls /etc/amnezia/amneziawg/*.conf >/dev/null 2>&1) && echo "AWG=yes" || echo "AWG=no"
VPNC=$(docker ps --format '{{.Names}}' 2>/dev/null | grep -iE 'amnezia|xray|wg|marzban|x-ui' | tr '\\n' ',' | sed 's/,$//')
echo "VPNC=$VPNC"
for p in 443 51820 80; do
  if ss -tuln 2>/dev/null | grep -qE "[:.]$p " ; then echo "P$p=busy"; else echo "P$p=free"; fi
done
echo PROBE_DONE`;
  const out = await runScript({ host: c.host, port: c.port, username: c.user, ...auth }, script, 25000);
  const res: Record<string, string> = {};
  for (const line of out.split('\n')) {
    const m = line.trim().match(/^([A-Z0-9_]+)=(.*)$/);
    if (m && m[1]) res[m[1]] = (m[2] ?? '').trim();
  }
  return res;
}

export async function sshCreateXray(server: Server, deviceName: string, brand = 'NoVPN', xrayPort = 443): Promise<{ uuid: string; link: string; publicKey: string }> {
  const keys = getServerKeys(server.host);
  const pbk = keys?.xrayRealityPubKey;
  const sid = keys?.xrayShortId;
  const sni = keys?.xraySni;
  if (!pbk || !sid || !sni) throw new Error('В панели нет reality-ключей этого сервера. Переустановите/зарегистрируйте сервер.');
  const nm = san(deviceName);
  const email = `${nm}-${Math.floor(Math.random() * 1e9).toString(36)}`; // уникальный email клиента
  const uuid = randomUUID();
  await applyXrayClients(server, { add: [{ id: uuid, email }] });
  const link =
    `vless://${uuid}@${server.host}:${xrayPort}?type=tcp&security=reality&pbk=${pbk}` +
    `&fp=${REALITY_FP}&sni=${encodeURIComponent(sni)}&sid=${sid}&spx=${encodeURIComponent(REALITY_SPX)}` +
    `&flow=xtls-rprx-vision&encryption=none#${encodeURIComponent(brand)}-${encodeURIComponent(nm)}`;
  return { uuid, link, publicKey: pbk };
}

/** Сменить reality-SNI на сервере БЕЗ переустановки: правим serverNames+dest в
 *  server.json и перезапускаем Xray. Ключи (privateKey/shortIds) не трогаем — уже
 *  выданные UUID остаются валидными, меняется только маскировка. Идемпотентно:
 *  если сервер уже на нужном SNI — НЕ перезаписываем и НЕ рестартуем (безопасно
 *  звать из авто-сверки). Пишем во временный файл, тестируем и только потом
 *  подменяем боевой конфиг. Возвращает true, если реально применили изменение. */
export async function sshSetXraySni(server: Server, sni: string = REALITY_SNI): Promise<boolean> {
  // sni подставляется в shell/python argv — валидируем как хостнейм (буквы/цифры/.-),
  // чтобы кавычка/`$(...)` не могли вырваться в команду (защита на будущее: сейчас все
  // вызывающие передают только константу REALITY_SNI, но подпись допускает произвольный SNI).
  if (!/^[A-Za-z0-9.-]{1,253}$/.test(sni)) throw new Error('Некорректный SNI (только буквы, цифры, точки и дефис).');
  const out = await withServerLock(server.id, () => {
    const script = `set -e
for i in $(seq 1 15); do docker exec amnezia-xray true 2>/dev/null && break; sleep 1; done
# Остатки прерванной правки: иначе каждая сверка проверяла старый tmp и падала.
rm -f /opt/amnezia/xray/server.json.tmp /opt/amnezia/xray/server.next.json
python3 - '${sni}' <<'PY'
import json,sys
sni=sys.argv[1]
p='/opt/amnezia/xray/server.json'
c=json.load(open(p))
rs=c['inbounds'][0]['streamSettings']['realitySettings']
# Имя уже принимается — сервер настроен. Свою маску (dest) не трогаем: её меняют руками,
# когда сайт-маска с сервера недоступна (31.10.2026 у Роберта рвался cdn.dodostatic.net).
if sni in (rs.get('serverNames') or []):
    print('ALREADY'); sys.exit(0)
rs['serverNames']=[sni]
rs['dest']=sni+':443'
json.dump(c,open(p+'.tmp','w'),indent=2)
print('WRITTEN')
PY
if [ -f /opt/amnezia/xray/server.json.tmp ]; then
  # Xray узнаёт формат конфига по расширению: «.json.tmp» он отвергал («Failed to get format»).
  mv /opt/amnezia/xray/server.json.tmp /opt/amnezia/xray/server.next.json
  docker exec amnezia-xray xray -test -config /opt/amnezia/xray/server.next.json >/dev/null
  mv /opt/amnezia/xray/server.next.json /opt/amnezia/xray/server.json
  docker restart amnezia-xray >/dev/null
  echo SNI_SET
else
  echo SNI_ALREADY
fi`;
    return runScript(creds(server.id), script, 120000);
  });
  if (/SNI_SET/.test(out)) return true;
  if (/SNI_ALREADY/.test(out)) return false;
  throw new Error('Не удалось сменить SNI на сервере: ' + out.slice(-200));
}

/** Порт «развода по имени» внутри контейнера Xray (только 127.0.0.1). */
export const MASK_ROUTER_PORT = 4431;

/** Правка server.json под маску Reality (python3; argv: путь, маска, прежние маски через
 *  запятую). Пишет <путь>.tmp и печатает WRITTEN, либо SAME, если менять нечего.
 *
 *  Без прежних масок — как при установке: dest = сайт-маска, serverNames = [маска].
 *  С прежними — переходный период (03.11.2026): Reality-сервер не может вести разные имена
 *  на разные сайты, а чужой сайт отвергает рукопожатие с не своим именем — проверено на
 *  испытательном сервере: клиент со старой маской cdn.dodostatic.net при dest www.asus.com
 *  получал «tls: handshake failure». Поэтому dest ведёт на локальный dokodemo, который по
 *  SNI отправляет соединение на настоящий сайт ТОЙ маски, с которой пришёл клиент;
 *  чужие имена — в blackhole (не превращаемся в открытый SNI-прокси). Свои теги
 *  mask-router/mask-direct/mask-block — ничего чужого в конфиге не трогаем, vless-inbound
 *  остаётся первым (на inbounds[0] опираются выпуск/отзыв/ресинк). */
export const XRAY_MASK_PY = `import json,sys
p,sni=sys.argv[1],sys.argv[2]
legacy=[x for x in dict.fromkeys((sys.argv[3] if len(sys.argv)>3 else '').split(',')) if x and x!=sni]
PORT=${MASK_ROUTER_PORT}
c=json.load(open(p))
before=json.dumps(c,sort_keys=True)
ib=next((i for i in c['inbounds'] if i.get('tag')=='vless-reality'),c['inbounds'][0])
rs=ib['streamSettings']['realitySettings']
c['inbounds']=[i for i in c['inbounds'] if i.get('tag')!='mask-router']
c['outbounds']=[o for o in c.get('outbounds',[]) if o.get('tag') not in ('mask-direct','mask-block')]
rt=c.setdefault('routing',{})
rt['rules']=[r for r in rt.get('rules',[]) if 'mask-router' not in (r.get('inboundTag') or [])]
if legacy:
    names=[sni]+legacy
    rs['dest']='127.0.0.1:%d'%PORT
    rs['serverNames']=names
    c['inbounds'].append({"listen":"127.0.0.1","port":PORT,"protocol":"dokodemo-door","tag":"mask-router",
      "settings":{"address":sni,"port":443,"network":"tcp"},
      "sniffing":{"enabled":True,"destOverride":["tls"],"routeOnly":False}})
    c['outbounds'].append({"protocol":"freedom","tag":"mask-direct"})
    c['outbounds'].append({"protocol":"blackhole","tag":"mask-block"})
    rt['rules']=[{"type":"field","inboundTag":["mask-router"],"domain":["full:"+n for n in names],"outboundTag":"mask-direct"},
                 {"type":"field","inboundTag":["mask-router"],"outboundTag":"mask-block"}]+rt['rules']
else:
    rs['dest']=sni+':443'
    rs['serverNames']=[sni]
if json.dumps(c,sort_keys=True)==before:
    print('SAME')
else:
    json.dump(c,open(p+'.tmp','w'),indent=2)
    print('WRITTEN')`;

const HOSTNAME_RE = /^(?=.{1,253}$)[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$/;
export function isValidMask(sni: string): boolean {
  return HOSTNAME_RE.test(sni);
}

/** Применить маску Reality на сервере: новая основная + прежние, которые ещё принимаются.
 *  Перед сменой проверяет с самого сервера, что НОВЫЙ сайт-маска отвечает по TLS 1.3 +
 *  HTTP/2: иначе Reality оборвёт всех клиентов (прежние не проверяем — их недоступность
 *  не повод запрещать уход с них). Ключи и UUID не трогаем. Идемпотентна (без
 *  рестарта, если конфиг уже такой). Возвращает true, если реально применила. */
export async function sshApplyXrayMask(server: Server, sni: string, legacy: string[] = []): Promise<boolean> {
  const names = [sni, ...legacy];
  for (const n of names) if (!isValidMask(n)) throw new Error(`Некорректное имя маски: ${n}`);
  const out = await withServerLock(server.id, () => {
    const script = `set -e
for i in $(seq 1 15); do docker exec amnezia-xray true 2>/dev/null && break; sleep 1; done
P=/opt/amnezia/xray/server.json
for n in ${sni}; do
  if command -v curl >/dev/null 2>&1; then
    V=$(curl -sS -o /dev/null -m 12 --tlsv1.3 --http2 -w '%{http_version}' "https://$n/" 2>/dev/null || true)
    [ "$V" = "2" ] || { echo "MASK_SITE_FAIL $n $V"; exit 0; }
  fi
done
N=/opt/amnezia/xray/server.next.json
rm -f $P.tmp $N
R=$(python3 - $P '${sni}' '${legacy.join(',')}' <<'PY'
${XRAY_MASK_PY}
PY
)
if [ "$R" = "WRITTEN" ]; then
  # Проверка — под именем .json: формат Xray определяет по расширению (03.11.2026 смена
  # маски на Финляндии отвергалась «Failed to get format of server.json.tmp»).
  mv $P.tmp $N
  docker exec amnezia-xray xray -test -config $N >/dev/null
  mv $N $P
  docker restart amnezia-xray >/dev/null
  echo MASK_SET
else
  echo MASK_SAME
fi`;
    return runScript(creds(server.id), script, 180000);
  });
  const fail = /MASK_SITE_FAIL (\S+)/.exec(out);
  if (fail) throw new Error(`Сайт ${fail[1]} не открывается с сервера по TLS 1.3/HTTP2 — такая маска оборвёт подключения. Выберите другой сайт.`);
  if (/MASK_SET/.test(out)) return true;
  if (/MASK_SAME/.test(out)) return false;
  throw new Error('Не удалось сменить маску на сервере: ' + out.slice(-200));
}

// ── Российские сервисы — мимо сервера ──
// 09.11.2026, после блокировки Финляндии: за 4 часа через новый сервер прошло ~100
// соединений к Яндексу, VK, Max, RuStore, Сберу с трёх устройств (полный туннель, Happ,
// AmneziaWG с AllowedIPs 0.0.0.0/0). Российское приложение, которое видит включённый VPN и
// получает запрос с адреса сервера, сдаёт этот адрес — и блокируют вход для всех. Изоляция
// в нашем приложении (умный режим) от этого не спасает тех, кто ходит мимо неё. Поэтому
// на самом сервере: соединения к российским адресам и сервисам не выпускаем — их сервер
// никогда не увидит наш адрес. Это общий выключатель панели (AppSettings.ruGuard).

/** Российские сервисы, которые могут стоять и на зарубежных адресах (CDN): их режем по
 *  имени, остальное — по geoip:ru. Только сервисы, которым через зарубежный VPN делать
 *  нечего; заблокированные в России сайты сюда не попадают — им как раз нужен VPN. */
export const RU_GUARD_DOMAINS = [
  'yandex.ru', 'yandex.net', 'yandex.com', 'ya.ru', 'yastatic.net', 'yandex.by', 'yandex.kz', 'appmetrica.yandex.com',
  'vk.com', 'vk.ru', 'vk.me', 'vkuser.net', 'userapi.com', 'vk-analytics.ru', 'vk-portal.net', 'vkontakte.ru', 'mycdn.me',
  'mail.ru', 'ok.ru', 'odnoklassniki.ru', 'my.com', 'tracker-api.vk-analytics.ru', 'apptracer.ru', 'mytracker.ru',
  'oneme.ru', 'max.ru', 'rustore.ru', 'gosuslugi.ru', 'sberbank.ru', 'sber.ru', 'tbank.ru', 'tinkoff.ru', 'vtb.ru',
  'alfabank.ru', 'ozon.ru', 'ozone.ru', 'wildberries.ru', 'wb.ru', 'avito.ru', 'avito.st', 'kaspersky.ru',
  'mts.ru', 'megafon.ru', 'beeline.ru', 'tele2.ru', 'rutube.ru', 'dzen.ru', 'kinopoisk.ru', 'adfox.ru', 'uxfeedback.ru',
];

/** Правка server.json (python3; argv: путь, 1|0). Пишет <путь>.tmp и печатает WRITTEN,
 *  SAME, если менять нечего, или NO_OUTBOUND, если у конфига нет выхода по умолчанию
 *  (иначе наш blackhole стал бы первым — и выходом для ВСЕГО трафика). Свои теги ru-block,
 *  чужого не трогаем; vless остаётся первым inbound, 'direct' — первым outbound.
 *  IPIfNonMatch: имя, не попавшее под правила по имени, Xray сам резолвит и сверяет с
 *  geoip:ru — так отсекаются и российские сайты, и запросы по голому адресу. */
export const XRAY_RUGUARD_PY = `import json,sys
p,on=sys.argv[1],sys.argv[2]=='1'
EX=set(x for x in (sys.argv[3] if len(sys.argv)>3 else '').split(',') if x)
DOM=${JSON.stringify(RU_GUARD_DOMAINS.map((d) => 'domain:' + d))}
c=json.load(open(p,encoding='utf-8'))
before=json.dumps(c,sort_keys=True)
ib=next((i for i in c['inbounds'] if i.get('tag')=='vless-reality'),c['inbounds'][0])
outs=c.get('outbounds') or []
had=any(o.get('tag')=='ru-block' for o in outs)
c['outbounds']=[o for o in outs if o.get('tag')!='ru-block']
rt=c.setdefault('routing',{})
rt['rules']=[r for r in rt.get('rules',[]) if r.get('outboundTag')!='ru-block' and r.get('ruleTag')!='ru-exempt']
if on:
    if not c['outbounds']:
        print('NO_OUTBOUND'); sys.exit(0)
    if not ib.get('tag'): ib['tag']='vless-reality'
    c['outbounds'].append({"protocol":"blackhole","tag":"ru-block"})
    rt['domainStrategy']='IPIfNonMatch'
    users=sorted(set(cl.get('email') for cl in (ib.get('settings') or {}).get('clients',[]) if cl.get('id') in EX and cl.get('email')))
    if users:
        out=next((o for o in c['outbounds'] if o.get('tag')=='direct'),c['outbounds'][0])
        if not out.get('tag'): out['tag']='direct'
        rt['rules'].append({"type":"field","ruleTag":"ru-exempt","inboundTag":[ib['tag']],"user":users,"outboundTag":out['tag']})
    rt['rules'].append({"type":"field","inboundTag":[ib['tag']],"domain":DOM,"outboundTag":"ru-block"})
    rt['rules'].append({"type":"field","inboundTag":[ib['tag']],"ip":["geoip:ru"],"outboundTag":"ru-block"})
elif had and rt.get('domainStrategy')=='IPIfNonMatch':
    del rt['domainStrategy']
if json.dumps(c,sort_keys=True)==before:
    print('SAME')
else:
    json.dump(c,open(p+'.tmp','w',encoding='utf-8'),indent=2)
    print('WRITTEN')`;

/** Список российских сетей для AWG (python3; argv: JSON RIPE, файл списка). Пишет список
 *  только если он правдоподобный (> 1000 сетей): недокачанный ответ не должен открыть
 *  или, наоборот, закрыть лишнее — тогда остаётся прошлый список. */
export const RU_LIST_PY = `import json,sys,ipaddress
src,out=sys.argv[1],sys.argv[2]
try:
    d=json.load(open(src,encoding='utf-8'))['data']['resources']['ipv4']
    nets=[str(ipaddress.ip_network(x,strict=False)) for x in d if '/' in x]
    if len(nets)>1000:
        open(out+'.new','w',newline='\\n').write('\\n'.join(nets)+'\\n')
except Exception as e:
    sys.stderr.write('ru-list: %s\\n'%e)`;

/** Скрипт включения/выключения на сервере (без SSH — чтобы тест прогнал его кусками).
 *  Xray: правка server.json → проверка `xray -test` на копии → рестарт (счётчики снимаем
 *  до рестарта, как при смене маски). AmneziaWG: трафик идёт ядром мимо Xray, поэтому
 *  своя таблица nftables (inet novpn_ruguard) с набором российских сетей RIPE и юнит,
 *  который поднимает её после перезагрузки. Таблица заменяется атомарно одним `nft -f`.
 *  Маркеры: RUGUARD_XRAY=on|off|same|bad|none|nodefault, RUGUARD_AWG=on <N>|off|none|nolist|nonft|bad. */
/** Ключи Xray-устройств и адреса AWG-пиров людей с «Полным доступом (без защиты)»: им
 *  сервер российское не режет. Только строгий формат — значения идут в скрипт как есть. */
export interface RuGuardExempt {
  uuids: string[];
  ips: string[];
}

export function ruGuardScript(on: boolean, exempt: RuGuardExempt = { uuids: [], ips: [] }): string {
  const flag = on ? '1' : '0';
  const uuids = [...new Set(exempt.uuids.filter((u) => /^[0-9a-f-]{36}$/i.test(u)))].sort();
  const ips = [...new Set(exempt.ips.map((ip) => ip.trim().replace(/\/32$/, '')).filter((ip) => /^(\d{1,3}\.){3}\d{1,3}$/.test(ip)))].sort();
  const xray = `if docker inspect amnezia-xray >/dev/null 2>&1 && [ -f /opt/amnezia/xray/server.json ]; then
  for i in $(seq 1 15); do docker exec amnezia-xray true 2>/dev/null && break; sleep 1; done
  P=/opt/amnezia/xray/server.json
  N=/opt/amnezia/xray/server.next.json
  rm -f $P.tmp $N
  R=$(python3 - $P '${flag}' '${uuids.join(',')}' <<'PY'
${XRAY_RUGUARD_PY}
PY
)
  if [ "$R" = "WRITTEN" ]; then
    mv $P.tmp $N
    if docker exec amnezia-xray xray -test -config $N >/dev/null 2>&1; then
      mv $N $P
      docker restart amnezia-xray >/dev/null
      echo "RUGUARD_XRAY=${on ? 'on' : 'off'}"
    else
      rm -f $N
      echo "RUGUARD_XRAY=bad"
    fi
  elif [ "$R" = "NO_OUTBOUND" ]; then
    echo "RUGUARD_XRAY=nodefault"
  else
    echo "RUGUARD_XRAY=same"
  fi
else
  echo "RUGUARD_XRAY=none"
fi`;
  const awgOff = `nft delete table inet novpn_ruguard 2>/dev/null || true
if [ -f /etc/systemd/system/novpn-ruguard.service ]; then
  systemctl disable novpn-ruguard >/dev/null 2>&1 || true
  rm -f /etc/systemd/system/novpn-ruguard.service
  systemctl daemon-reload || true
fi`;
  const awgOn = `if ! ip link show awg0 >/dev/null 2>&1; then
  echo "RUGUARD_AWG=none"
elif ! command -v nft >/dev/null 2>&1; then
  echo "RUGUARD_AWG=nonft"
else
  mkdir -p /etc/novpn
  L=/etc/novpn/ru4.txt
  rm -f /tmp/novpn-ru4.json $L.new
  # Свежий список (моложе недели) не перекачиваем: переприменение ради исключений
  # не должно ждать RIPE на медленном сервере.
  if [ -s $L ] && [ -z "$(find $L -mmin +10080 2>/dev/null)" ]; then
    :
  elif curl -fsS -m 40 'https://stat.ripe.net/data/country-resource-list/data.json?resource=RU&v4_format=prefix' -o /tmp/novpn-ru4.json 2>/dev/null; then
    python3 - /tmp/novpn-ru4.json $L <<'PY'
${RU_LIST_PY}
PY
    [ -s $L.new ] && mv $L.new $L
  fi
  rm -f /tmp/novpn-ru4.json $L.new
  if [ ! -s $L ]; then
    echo "RUGUARD_AWG=nolist"
  else
    F=/etc/novpn/ruguard.nft
    {
      echo 'table inet novpn_ruguard'
      echo 'delete table inet novpn_ruguard'
      echo 'table inet novpn_ruguard {'
      echo '  set ru4 {'
      echo '    type ipv4_addr'
      echo '    flags interval'
      echo '    auto-merge'
      printf '    elements = { '; paste -sd, $L | tr -d '\\n'; echo ' }'
      echo '  }'${ips.length ? `
      echo '  set exempt4 {'
      echo '    type ipv4_addr'
      echo '    elements = { ${ips.join(', ')} }'
      echo '  }'` : ''}
      echo '  chain guard {'
      echo '    type filter hook forward priority -5; policy accept;'${ips.length ? `
      echo '    iifname "awg0" ip saddr @exempt4 accept'` : ''}
      echo '    iifname "awg0" ip daddr @ru4 meta l4proto tcp reject with tcp reset'
      echo '    iifname "awg0" ip daddr @ru4 reject with icmpx type admin-prohibited'
      echo '  }'
      echo '}'
    } > $F.new
    if nft -c -f $F.new >/dev/null 2>&1 && nft -f $F.new; then
      mv $F.new $F
      cat > /etc/systemd/system/novpn-ruguard.service <<'UNIT'
[Unit]
Description=NoVPN: Russian networks are not reachable through AmneziaWG
After=network-pre.target
Wants=network-pre.target

[Service]
Type=oneshot
RemainAfterExit=yes
ExecStart=/usr/sbin/nft -f /etc/novpn/ruguard.nft

[Install]
WantedBy=multi-user.target
UNIT
      systemctl daemon-reload || true
      systemctl enable novpn-ruguard >/dev/null 2>&1 || true
      echo "RUGUARD_AWG=on $(wc -l < $L)"
    else
      rm -f $F.new
      echo "RUGUARD_AWG=bad"
    fi
  fi
fi`;
  const awg = on ? awgOn : `${awgOff}\necho "RUGUARD_AWG=off"`;
  return `${xray}\n${awg}\n`;
}

/** «Российские сервисы мимо сервера» имеет смысл только для зарубежного сервера: у
 *  домашнего (🏠, Россия) выход и так российский, а резать ему российские адреса значит
 *  сломать человеку всё российское через свой же дом. Отвязанный — без SSH. */
export function ruGuardEligible(s: { name: string; country: string | null; flagEmoji?: string | null; detached?: boolean }): boolean {
  if (s.detached) return false;
  if ((s.country ?? '').trim().toUpperCase() === 'RU') return false;
  return !(s.flagEmoji ?? '').includes('🏠') && !s.name.includes('🏠');
}

export interface RuGuardResult {
  xray: 'on' | 'off' | 'same' | 'bad' | 'none' | 'nodefault' | 'unknown';
  awg: 'on' | 'off' | 'none' | 'nolist' | 'nonft' | 'bad' | 'unknown';
  /** Сколько российских сетей в наборе AWG (только при awg='on'). */
  nets?: number;
}

export function parseRuGuard(out: string): RuGuardResult {
  const x = /RUGUARD_XRAY=(\w+)/.exec(out)?.[1] as RuGuardResult['xray'] | undefined;
  const a = /RUGUARD_AWG=(\w+)(?: (\d+))?/.exec(out);
  const r: RuGuardResult = { xray: x ?? 'unknown', awg: (a?.[1] as RuGuardResult['awg'] | undefined) ?? 'unknown' };
  if (a?.[2]) r.nets = Number(a[2]);
  return r;
}

/** Человеческая строка итога для журнала и уведомлений. */
export function formatRuGuard(r: RuGuardResult): string {
  const x = { on: 'Xray — включено', off: 'Xray — выключено', same: 'Xray — без изменений', bad: 'Xray — конфиг не прошёл проверку, оставлен прежний', none: 'Xray не установлен', nodefault: 'Xray — нет выхода по умолчанию, не трогали', unknown: 'Xray — нет ответа' }[r.xray];
  const a = { on: `AmneziaWG — включено (${r.nets ?? '?'} сетей)`, off: 'AmneziaWG — выключено', none: 'AmneziaWG не установлен', nolist: 'AmneziaWG — не скачался список сетей RIPE', nonft: 'AmneziaWG — нет nftables', bad: 'AmneziaWG — правило не прошло проверку', unknown: 'AmneziaWG — нет ответа' }[r.awg];
  return `${x}; ${a}`;
}

/** Включить/выключить «российские сервисы мимо сервера». Идемпотентна: Xray
 *  перезапускается, только если конфиг реально поменялся (рестарт рвёт текущие
 *  соединения на пару секунд). Ошибка — только когда Xray отверг конфиг или нет ответа. */
export async function sshApplyRuGuard(server: Server, on: boolean, exempt?: RuGuardExempt): Promise<RuGuardResult> {
  const out = await withServerLock(server.id, () => runScript(creds(server.id), ruGuardScript(on, exempt), 240000));
  const r = parseRuGuard(out);
  if (r.xray === 'bad' || r.xray === 'unknown') throw new Error(`Не удалось применить: ${formatRuGuard(r)}. ${out.slice(-200)}`);
  return r;
}


export async function sshCreateAwg(
  server: Server,
  deviceName: string,
  awgPort = 51820,
  /** Адреса, занятые по базе панели: пир, снятый за лимит или паузу, в awg0.conf не виден, но
   *  вернётся со своим адресом — отдать его другому нельзя. */
  reservedIps: string[] = [],
): Promise<{ conf: string; publicKey: string; privateKey: string; presharedKey: string; clientIp: string }> {
  const keys = getServerKeys(server.host);
  const srvPub = keys?.awgServerPubKey;
  if (!srvPub) throw new Error('В панели нет AmneziaWG-ключа этого сервера. Переустановите/зарегистрируйте сервер.');
  const nm = san(deviceName);
  const reserved = [...new Set(reservedIps.map((ip) => /^10\.8\.1\.(\d{1,3})(?:\/\d+)?$/.exec(ip.trim())?.[1]).filter((x): x is string => !!x))];
  const script = `set -e
CONF=/etc/amnezia/amneziawg/awg0.conf
CPRIV=$(awg genkey); CPUB=$(printf '%s' "$CPRIV" | awg pubkey); PSK=$(awg genpsk)
USED=$({ grep -oE 'AllowedIPs = 10\\.8\\.1\\.[0-9]+' "$CONF" | grep -oE '[0-9]+$' || true; printf '%s\\n' ${reserved.join(' ') || '1'}; })
N=2; while echo "$USED" | grep -qx "$N"; do N=$((N+1)); done
[ "$N" -le 254 ] || { echo "AWG_FAIL: на сервере закончились адреса AmneziaWG (занято 253)" >&2; exit 1; }
CIP=10.8.1.$N
printf '%s' "$PSK" | awg set awg0 peer "$CPUB" preshared-key /dev/stdin allowed-ips \${CIP}/32
printf '\\n[Peer]\\n# ${nm}\\nPublicKey = %s\\nPresharedKey = %s\\nAllowedIPs = %s/32\\n' "$CPUB" "$PSK" "$CIP" >> "$CONF"
p(){ awk -F'= ' -v k="$1" 'index($0,k" ")==1{print $2; exit}' "$CONF"; }
echo "CPRIV=$CPRIV"; echo "CPUB=$CPUB"; echo "PSK=$PSK"; echo "CIP=$CIP"
echo "Jc=$(p Jc)"; echo "Jmin=$(p Jmin)"; echo "Jmax=$(p Jmax)"; echo "S1=$(p S1)"; echo "S2=$(p S2)"
echo "H1=$(p H1)"; echo "H2=$(p H2)"; echo "H3=$(p H3)"; echo "H4=$(p H4)"`;
  const out = await withServerLock(server.id, () => runScript(creds(server.id), script, 60000));
  const cpriv = grab(out, 'CPRIV');
  const cpub = grab(out, 'CPUB');
  const psk = grab(out, 'PSK');
  const cip = grab(out, 'CIP');
  if (!cpriv || !cpub || !psk || !cip) throw new Error('Не удалось создать AmneziaWG-пира на сервере.');

  // Параметры обфускации ОБЯЗАНЫ совпадать с серверными: они уникальны для
  // каждого сервера. Раньше при сбое парсинга сюда молча подставлялись
  // захардкоженные значения — конфиг выглядел рабочим, но не подключался.
  // Лучше честная ошибка, чем «выдал, а оно не работает».
  const obf: Record<string, string> = {};
  for (const k of ['Jc', 'Jmin', 'Jmax', 'S1', 'S2', 'H1', 'H2', 'H3', 'H4']) {
    const v = grab(out, k);
    if (!v) throw new Error(`Не удалось прочитать параметр обфускации ${k} с сервера — конфиг не выдан, чтобы не отдать неработающий. Проверьте awg0.conf на сервере.`);
    obf[k] = v;
  }

  const conf = `[Interface]
PrivateKey = ${cpriv}
Address = ${cip}/32
DNS = 1.1.1.1
MTU = 1280
Jc = ${obf.Jc}
Jmin = ${obf.Jmin}
Jmax = ${obf.Jmax}
S1 = ${obf.S1}
S2 = ${obf.S2}
H1 = ${obf.H1}
H2 = ${obf.H2}
H3 = ${obf.H3}
H4 = ${obf.H4}

[Peer]
PublicKey = ${srvPub}
PresharedKey = ${psk}
Endpoint = ${server.host}:${awgPort}
AllowedIPs = 0.0.0.0/0, ::/0
PersistentKeepalive = 25`;
  return { conf, publicKey: cpub, privateKey: cpriv, presharedKey: psk, clientIp: cip };
}

// Установка прокси-комплекта (HTTP/SOCKS5 через 3proxy на хосте; HTTPS через
// certbot+stunnel поверх HTTP-прокси). Идемпотентно, переиспользует логин/пароль.
export async function sshInstallProxies(
  server: Server,
  opts: { http?: boolean; https?: boolean; socks?: boolean; httpPort?: number; socksPort?: number; httpsPort?: number },
): Promise<{ user: string; pass: string; httpPort: number | null; httpsPort: number | null; socksPort: number | null; httpsHost: string | null; httpsError: string | null }> {
  const domain = server.host;
  // host задаёт админ — прежде чем подставлять в install-скрипт (DOMAIN=…, certbot -d),
  // проверяем, что это валидный хост (буквы/цифры/дефис/точки), а не shell-инъекция.
  if (!/^[A-Za-z0-9.-]{1,253}$/.test(domain)) throw new Error('Некорректный хост сервера.');
  const wantHttps = !!opts.https;
  // HTTPS через certbot (HTTP-01) выпускается ТОЛЬКО на домен, не на голый IP — иначе
  // challenge не проходит и весь install падает. Отклоняем заранее понятной ошибкой (#13/#5).
  if (wantHttps && /^\d{1,3}(\.\d{1,3}){3}$/.test(domain)) {
    throw new Error('HTTPS-прокси требует домен сервера (не IP): по домену certbot выпускает TLS-сертификат. Впишите домен в адрес сервера и сохраните.');
  }
  // HTTP-прокси нужен и сам по себе, и как бэкенд для HTTPS(stunnel).
  const wantHttp = !!opts.http || wantHttps;
  const wantSocks = !!opts.socks;
  const script = `set -e
export DEBIAN_FRONTEND=noninteractive
HTTP_PORT=${opts.httpPort || 8080}; SOCKS_PORT=${opts.socksPort || 1080}; HTTPS_PORT=${opts.httpsPort || 8443}; DOMAIN=${domain}
# Сохраняем ВСЕ существующие логины (novpn + выданные пользователям), иначе
# переустановка прокси сотрёт per-user учётки из конфига.
USERSLINE=$(grep -h '^users ' /etc/3proxy/3proxy.cfg 2>/dev/null | sed 's/^users //' | tr '\\n' ' ')
USERSLINE=$(echo $USERSLINE)
PUSER=$(echo "$USERSLINE" | awk '{print $1}' | cut -d: -f1)
PPASS=$(echo "$USERSLINE" | awk '{print $1}' | sed 's/^[^:]*:CL://')
PUSER=\${PUSER:-novpn}
PPASS=\${PPASS:-$(head -c 12 /dev/urandom | base64 | tr -dc 'A-Za-z0-9' | head -c 16)}
if [ -z "$USERSLINE" ]; then USERSLINE="$PUSER:CL:$PPASS"; fi
# allow — логины через ЗАПЯТУЮ (в allow пробел разделяет поля users/источник/цель,
# иначе 3proxy читает второй логин как IP и падает «Invalid IP … line»).
ALLOWU=$(echo "$USERSLINE" | tr ' ' '\\n' | cut -d: -f1 | paste -sd, -)

# --- 3proxy (http + socks): собираем из исходников (в apt Ubuntu 24.04 пакета нет) ---
if [ ! -x /usr/local/bin/3proxy ]; then
  # Инструменты сборки (свежий Ubuntu может не иметь git/make/gcc). Ждём dpkg-lock.
  mkdir -p /etc/apt/apt.conf.d && printf 'DPkg::Lock::Timeout "300";\n' > /etc/apt/apt.conf.d/99lock-timeout 2>/dev/null || true
  for _ in $(seq 1 100); do fuser /var/lib/dpkg/lock-frontend >/dev/null 2>&1 || fuser /var/lib/apt/lists/lock >/dev/null 2>&1 || break; sleep 3; done
  apt-get install -y -qq build-essential git >/tmp/build-deps.log 2>&1 || true
  command -v git >/dev/null 2>&1 || { echo "PROXY_FAIL: не удалось поставить git/build-essential"; tail -8 /tmp/build-deps.log 2>/dev/null; exit 1; }
  cd /opt; rm -rf 3proxy-src
  git clone --depth 1 https://github.com/3proxy/3proxy 3proxy-src >/tmp/3pclone.log 2>&1 || { echo "PROXY_FAIL: git clone 3proxy"; tail -5 /tmp/3pclone.log; exit 1; }
  cd 3proxy-src; ln -sf Makefile.Linux Makefile; make -j2 >/tmp/3p.log 2>&1 || { echo "PROXY_FAIL: make 3proxy"; tail -8 /tmp/3p.log; exit 1; }
  BIN=$(find . -name 3proxy -type f -perm -u+x | head -1)
  [ -n "$BIN" ] && install -m0755 "$BIN" /usr/local/bin/3proxy || { echo "PROXY_FAIL: бинарь 3proxy не собрался"; exit 1; }
fi
mkdir -p /etc/3proxy /var/log/3proxy
{
  echo "nscache 65536"; echo "nserver 1.1.1.1"; echo "nserver 8.8.8.8"
  echo "timeouts 1 5 30 60 180 1800 15 60"
  # Учёт трафика по пользователям: строка на закрытие соединения. D — суточная
  # ротация (счётчик файлов у 3proxy — отдельная директива, в аргумент log его
  # класть нельзя). Формат: время логин байты_вх байты_исх.
  echo "log /var/log/3proxy/3p.log D"; echo 'logformat "L%t %U %I %O"'
  echo "users $USERSLINE"; echo "auth strong"; echo "allow $ALLOWU"
  ${wantHttp ? 'echo "proxy -n -a -p$HTTP_PORT -i0.0.0.0 -e0.0.0.0"' : 'true'}
  ${wantSocks ? 'echo "socks -p$SOCKS_PORT -i0.0.0.0 -e0.0.0.0"' : 'true'}
} > /etc/3proxy/3proxy.cfg
chmod 600 /etc/3proxy/3proxy.cfg
cat > /etc/systemd/system/3proxy.service <<'SVC'
[Unit]
Description=3proxy (NoVPN)
After=network.target
[Service]
ExecStart=/usr/local/bin/3proxy /etc/3proxy/3proxy.cfg
Restart=always
RestartSec=3
[Install]
WantedBy=multi-user.target
SVC
systemctl daemon-reload; systemctl enable 3proxy >/dev/null 2>&1 || true; systemctl restart 3proxy
# Открыть порты прокси в файрволе — иначе снаружи недоступны, хотя локально
# работают. ufw (если активен, персистентно) + iptables (немедленно).
openp(){ if command -v ufw >/dev/null 2>&1 && ufw status 2>/dev/null | grep -qiw active; then ufw allow "$1"/tcp >/dev/null 2>&1 || true; fi; iptables -C INPUT -p tcp --dport "$1" -j ACCEPT 2>/dev/null || iptables -I INPUT -p tcp --dport "$1" -j ACCEPT 2>/dev/null || true; }
${wantHttp ? 'openp $HTTP_PORT' : 'true'}
${wantSocks ? 'openp $SOCKS_PORT' : 'true'}
${wantHttps ? 'openp $HTTPS_PORT' : 'true'}
${
  wantHttps
    ? `
# --- HTTPS через certbot + stunnel. НЕ фатально: если сертификат не выпустился (DNS ещё
# не пропагировался / порт 80 недоступен) — ставим только HTTP/SOCKS, сервер поднимается,
# HTTPS добавится позже переустановкой. Одна проблема с cert не рушит всю установку. ---
# Свежий бокс (только прокси): cloud-init/unattended-upgrades держат dpkg-lock →
# apt install падал бы «could not get lock». Ждём + встроенный таймаут apt (как в awg-ветке).
mkdir -p /etc/apt/apt.conf.d && printf 'DPkg::Lock::Timeout "300";\n' > /etc/apt/apt.conf.d/99lock-timeout 2>/dev/null || true
for _ in $(seq 1 100); do fuser /var/lib/dpkg/lock-frontend >/dev/null 2>&1 || fuser /var/lib/apt/lists/lock >/dev/null 2>&1 || break; sleep 3; done
apt-get install -y -qq certbot stunnel4 >/tmp/apt.log 2>&1 || true
# certbot --standalone слушает ВХОДЯЩИЙ :80 для ACME HTTP-01 — открываем порт 80 в
# файрволе, иначе на ufw-серверах challenge не доходит и сертификат не выпускается (#13).
openp 80
if [ ! -f "/etc/letsencrypt/live/$DOMAIN/fullchain.pem" ]; then
  certbot certonly --standalone --non-interactive --agree-tos --register-unsafely-without-email -d "$DOMAIN" >/tmp/cb.log 2>&1 || true
fi
if [ -f "/etc/letsencrypt/live/$DOMAIN/fullchain.pem" ]; then
  mkdir -p /etc/stunnel
  printf 'pid = /run/stunnel-novpn.pid\\n[https-proxy]\\naccept = 0.0.0.0:%s\\nconnect = 127.0.0.1:%s\\ncert = /etc/letsencrypt/live/%s/fullchain.pem\\nkey = /etc/letsencrypt/live/%s/privkey.pem\\n' "$HTTPS_PORT" "$HTTP_PORT" "$DOMAIN" "$DOMAIN" > /etc/stunnel/novpn.conf
  cat > /etc/systemd/system/novpn-stunnel.service <<'SVC2'
[Unit]
Description=NoVPN stunnel (HTTPS proxy)
After=network.target 3proxy.service
[Service]
ExecStart=/usr/bin/stunnel /etc/stunnel/novpn.conf
Type=forking
PIDFile=/run/stunnel-novpn.pid
Restart=always
RestartSec=3
[Install]
WantedBy=multi-user.target
SVC2
  systemctl daemon-reload; systemctl enable novpn-stunnel >/dev/null 2>&1 || true; systemctl restart novpn-stunnel || true
  HTTPS_PUB="$HTTPS_PORT"
else
  echo "HTTPS_SKIP: сертификат для $DOMAIN не выпущен (домен должен указывать на этот сервер и порт 80 открыт) — HTTPS-прокси пропущен, HTTP/SOCKS работают"
  # Причина от Let's Encrypt (напр. «Timeout during connect») — панель покажет её в карточке.
  echo "HTTPS_ERR=$(grep -m1 -oE 'Detail: .*' /tmp/cb.log 2>/dev/null | cut -c9-240 | tr -d '\r\n')"
fi
`
    : 'systemctl disable --now novpn-stunnel >/dev/null 2>&1 || true'
}
echo "PUSER=$PUSER"; echo "PPASS=$PPASS"
echo "HTTP_PORT=${wantHttp ? '$HTTP_PORT' : ''}"
echo "SOCKS_PORT=${wantSocks ? '$SOCKS_PORT' : ''}"
echo "HTTPS_PORT=${wantHttps ? '$HTTPS_PUB' : ''}"`;
  // Сборка 3proxy + apt/certbot могут занять несколько минут.
  const out = await runScript(creds(server.id), script, 420000);
  const user = grab(out, 'PUSER');
  const pass = grab(out, 'PPASS');
  if (!user || !pass) throw new Error('Не удалось установить прокси на сервере.');
  const num = (k: string) => {
    const v = grab(out, k);
    return v ? Number(v) : null;
  };
  // HTTPS просили, а он не встал (нет сертификата) — честно говорим почему, а не молчим.
  const httpsError = wantHttps && !num('HTTPS_PORT') ? grab(out, 'HTTPS_ERR') || 'сертификат не выпущен' : null;
  return { user, pass, httpPort: num('HTTP_PORT'), socksPort: num('SOCKS_PORT'), httpsPort: num('HTTPS_PORT'), httpsHost: wantHttps ? domain : null, httpsError };
}

// ── Сбор данных с сервера ──
// Скрипты разделов и их разбор отделены от SSH: один и тот же раздел панель берёт и
// отдельным заходом (sshSyncAwg и т.п.), и вместе с остальными за ОДИН заход (sshCollect).

/** AmneziaWG: rx/tx и время последнего рукопожатия по каждому пиру. */
const AWG_SECTION = `awg show awg0 dump | awk 'NR>1{print $1" "$5" "$6" "$7}'`;
export type AwgPeerStat = { publicKey: string; handshake: number; rx: number; tx: number };
export function parseAwgSection(out: string): AwgPeerStat[] {
  const peers: AwgPeerStat[] = [];
  for (const line of out.split('\n')) {
    const p = line.trim().split(/\s+/);
    if (p.length >= 4 && p[0] && p[0].length > 20) {
      peers.push({ publicKey: p[0], handshake: Number(p[1]) || 0, rx: Number(p[2]) || 0, tx: Number(p[3]) || 0 });
    }
  }
  return peers;
}

/** Xray: карта email→uuid из server.json (JSON-ом: email может содержать пробелы —
 *  legacy / 3x-ui клиенты) и счётчики stats API с прошлого замера. */
const XRAY_SECTION = `echo '---MAP---'
python3 -c "import json,sys;c=json.load(open('/opt/amnezia/xray/server.json'));json.dump([[(x.get('email') or x['id']),x['id']] for x in c['inbounds'][0]['settings']['clients']],sys.stdout)" 2>/dev/null || true
echo
echo '---STATS---'
docker exec amnezia-xray xray api statsquery --server=127.0.0.1:10085 --reset 2>/dev/null || true`;
export type XrayUserStat = { uuid: string; up: number; down: number };
export function parseXraySection(out: string): XrayUserStat[] {
  const mapPart = out.split('---MAP---')[1]?.split('---STATS---')[0] ?? '';
  const statPart = out.split('---STATS---')[1] ?? '';
  const emailToUuid = new Map<string, string>();
  try {
    for (const pair of JSON.parse(mapPart.trim() || '[]') as Array<[string, string]>) {
      if (pair?.[0] && pair?.[1]) emailToUuid.set(pair[0], pair[1]);
    }
  } catch {
    /* нет server.json / битый JSON — вернём пусто */
  }
  const up = new Map<string, number>();
  const down = new Map<string, number>();
  try {
    // statsquery отдаёт { "stat": [ {"name":"user>>>email>>>traffic>>>uplink","value":"123"} ] }.
    const j = JSON.parse(statPart.trim() || '{}');
    for (const s of (j.stat ?? []) as Array<{ name?: string; value?: string }>) {
      const m = String(s.name ?? '').match(/^user>>>(.+?)>>>traffic>>>(uplink|downlink)$/);
      if (!m) continue;
      const v = Number(s.value ?? 0) || 0;
      if (m[2] === 'uplink') up.set(m[1]!, v);
      else down.set(m[1]!, v);
    }
  } catch {
    /* нет статистики / неполный JSON — вернём то, что смогли (обычно пусто) */
  }
  const res: XrayUserStat[] = [];
  for (const [email, uuid] of emailToUuid) res.push({ uuid, up: up.get(email) ?? 0, down: down.get(email) ?? 0 });
  return res;
}

/** Прокси (3proxy): трафик по логинам за сегодня из свежего суточного лога. Заодно чистим
 *  логи старше 14 дней (3proxy с суточной ротацией без счётчика копит файлы). */
const PROXY_SECTION = `find /var/log/3proxy -name '3p.log.*' -mtime +14 -delete 2>/dev/null; f=$(ls -t /var/log/3proxy/3p.log.* 2>/dev/null | head -1); [ -n "$f" ] && awk '$2!="-"{t[$2]+=$3+$4} END{for(u in t)print u" "t[u]}' "$f" || true`;
export type ProxyLoginStat = { login: string; bytes: number };
export function parseProxySection(out: string): ProxyLoginStat[] {
  const res: ProxyLoginStat[] = [];
  for (const line of out.split('\n')) {
    const p = line.trim().split(/\s+/);
    if (p.length >= 2 && p[0]) res.push({ login: p[0], bytes: Number(p[1]) || 0 });
  }
  return res;
}

/** Мгновенные метрики нагрузки сервера: всё читается из /proc и df.
 *  CPU — два замера /proc/stat с паузой в секунду (мгновенная загрузка, а не load average,
 *  который на многоядерных вводит в заблуждение). Сеть — НАКОПИТЕЛЬНО (байты с загрузки),
 *  скорость панель считает по дельте.
 *  Сеть считаем ТОЛЬКО по настоящим сетевым картам (у них есть /sys/class/net/<имя>/device).
 *  Xray живёт в Docker: каждый байт проходит ещё и docker0 с veth, и сумма по всем
 *  интерфейсам показывала трафик втрое больше настоящего (27.12.2026, панель 1.9.1).
 *  Настоящих карт не нашлось (контейнерная виртуализация) — считаем, как раньше, всё кроме lo. */
export interface ServerMetrics {
  cpuPct: number;
  memTotal: number;
  memUsed: number;
  diskTotal: number;
  diskUsed: number;
  netRx: number;
  netTx: number;
  uptimeSec: number;
}
const METRICS_SECTION = `r1=$(awk '/^cpu /{t=0; for(i=2;i<=NF;i++) t+=$i; print t" "($5+$6)}' /proc/stat)
sleep 1
r2=$(awk '/^cpu /{t=0; for(i=2;i<=NF;i++) t+=$i; print t" "($5+$6)}' /proc/stat)
CPU=$(echo "$r1 $r2" | awk '{dt=$3-$1; di=$4-$2; if(dt>0){v=100*(dt-di)/dt; if(v<0)v=0; if(v>100)v=100; printf "%.1f", v} else printf "0"}')
MEM=$(awk '/^MemTotal:/{t=$2} /^MemAvailable:/{a=$2} END{printf "%d %d", t*1024, (t-a)*1024}' /proc/meminfo)
DISK=$(df -B1 / 2>/dev/null | awk 'NR==2{printf "%d %d", $2, $3}')
PHY=" $(for d in /sys/class/net/*; do [ -e "$d/device" ] && printf '%s ' "$(basename "$d")"; done)"
NET=$(awk -v phy="$PHY" 'NR>2{gsub(/:/," "); if($1=="lo") next; ax+=$2; at+=$10; if(index(phy," "$1" ")>0){rx+=$2; tx+=$10; n++}} END{if(n>0) printf "%d %d", rx, tx; else printf "%d %d", ax, at}' /proc/net/dev)
UP=$(awk '{printf "%d", $1}' /proc/uptime)
echo "METRICS $CPU $MEM $DISK $NET $UP"`;
export function parseMetricsSection(out: string): ServerMetrics | null {
  const line = out.split('\n').find((l) => l.startsWith('METRICS '));
  if (!line) return null;
  const p = line.trim().split(/\s+/).slice(1).map(Number);
  // cpu, memTotal, memUsed, diskTotal, diskUsed, netRx, netTx, uptime
  if (p.length < 8 || p.some((v) => !Number.isFinite(v))) return null;
  return { cpuPct: p[0]!, memTotal: p[1]!, memUsed: p[2]!, diskTotal: p[3]!, diskUsed: p[4]!, netRx: p[5]!, netTx: p[6]!, uptimeSec: p[7]! };
}

export async function sshSyncAwg(serverId: string): Promise<AwgPeerStat[]> {
  return parseAwgSection(await runScript(creds(serverId), AWG_SECTION, 45000));
}

/** Собрать статистику Xray по клиентам с прошлого замера.
 *  Требует включённого stats API (api-inbound 127.0.0.1:10085 + policy level 0).
 *  statsquery --reset возвращает трафик С МОМЕНТА ПРОШЛОГО ЗАМЕРА и обнуляет
 *  счётчик — панель сама копит накопленное (устойчиво к рестарту контейнера,
 *  который обнуляет in-memory статистику Xray). Связка email→uuid берётся из
 *  server.json, поэтому работает и для старых, уже выданных конфигов.
 *  Если stats API не включён — вернёт пустой список (не ошибка).
 *  ВАЖНО: statsquery --reset ДЕСТРУКТИВНО (обнуляет серверные счётчики) — НЕ ретраим,
 *  иначе транзиентный обрыв после reset потерял бы дельту трафика (недоучёт квоты). */
export async function sshSyncXray(serverId: string): Promise<XrayUserStat[]> {
  return parseXraySection(await runScript(creds(serverId), XRAY_SECTION, 45000));
}

export async function sshReadProxyTraffic(serverId: string): Promise<ProxyLoginStat[]> {
  return parseProxySection(await runScript(creds(serverId), PROXY_SECTION, 45000));
}

/** Лёгкая проверка живости сервера по SSH. Бросает, если сервер не ответил. */
export async function sshPing(serverId: string): Promise<void> {
  await runScript(creds(serverId), 'echo ok', 40000);
}

export async function sshReadMetrics(serverId: string): Promise<ServerMetrics | null> {
  return parseMetricsSection(await runScript(creds(serverId), METRICS_SECTION, 40000));
}

/** Что снять за один заход. */
export interface CollectWant {
  metrics: boolean;
  awg: boolean;
  xray: boolean;
  proxy: boolean;
}
export interface CollectResult {
  metrics?: ServerMetrics | null;
  awg?: AwgPeerStat[];
  xray?: XrayUserStat[];
  proxy?: ProxyLoginStat[];
}
const SECTION_MARK = '@@NOVPN-SECTION@@';
const SECTIONS: Array<[keyof CollectWant, string]> = [
  ['metrics', METRICS_SECTION],
  ['awg', AWG_SECTION],
  ['xray', XRAY_SECTION],
  ['proxy', PROXY_SECTION],
];

/** Скрипт одного захода: нужные разделы, каждый в своей подоболочке под меткой — сбой
 *  одного раздела не обрывает остальные. */
export function collectScript(want: CollectWant): string {
  const parts = ['set +e'];
  for (const [k, body] of SECTIONS) if (want[k]) parts.push(`echo '${SECTION_MARK} ${k}'`, `(\n${body}\n)`);
  return parts.join('\n');
}

/** Разобрать вывод одного захода по разделам. Раздел без метки (сеанс оборвался раньше) —
 *  отсутствует в результате: вызывающий трактует его как «не снято», а не как «пусто». */
export function parseCollect(out: string, want: CollectWant): CollectResult {
  const text: Partial<Record<keyof CollectWant, string>> = {};
  let cur: keyof CollectWant | null = null;
  const buf: string[] = [];
  const flush = () => {
    if (cur) text[cur] = buf.join('\n');
    buf.length = 0;
  };
  for (const line of out.split('\n')) {
    const m = line.startsWith(SECTION_MARK) ? (line.slice(SECTION_MARK.length).trim() as keyof CollectWant) : null;
    if (m && SECTIONS.some(([k]) => k === m)) {
      flush();
      cur = m;
    } else if (cur) buf.push(line);
  }
  flush();
  const r: CollectResult = {};
  if (want.metrics && text.metrics !== undefined) r.metrics = parseMetricsSection(text.metrics);
  if (want.awg && text.awg !== undefined) r.awg = parseAwgSection(text.awg);
  if (want.xray && text.xray !== undefined) r.xray = parseXraySection(text.xray);
  if (want.proxy && text.proxy !== undefined) r.proxy = parseProxySection(text.proxy);
  return r;
}

/** Снять всё нужное за ОДИН вход по SSH (1.7.18). Раньше каждый проход открывал на сервер
 *  2–4 отдельных входа в минуту (метрики, AWG, Xray, прокси); на слабом тарифе это заметная
 *  доля процессора: 25.12.2026 «Франция-Claude» (1/10 ядра у HostVDS) упёрлась в квоту, и
 *  ~40 % её лимита съедал ежеминутный `docker exec xray api statsquery` — запуск второй
 *  копии Xray ради счётчиков. Поэтому Xray-раздел вызывающий просит реже (sync.ts). */
export async function sshCollect(serverId: string, want: CollectWant): Promise<CollectResult> {
  return parseCollect(await runScript(creds(serverId), collectScript(want), 90000), want);
}

/** Правка списка людей в Xray. Сериализуется по серверу: параллельные правки server.json
 *  портили бы конфиг. По умолчанию — на ходу, без перезапуска (services/xrayClients.ts). */
async function applyXrayClients(server: Server, change: XrayClientsChange): Promise<'same' | 'hot' | 'restart'> {
  const script = xrayClientsScript(change, XRAY_IMAGE);
  const out = await withServerLock(server.id, () => runScript(creds(server.id), script, 180000));
  const mode = grab(out, 'XRAY_APPLY');
  if (mode !== 'same' && mode !== 'hot' && mode !== 'restart') throw new Error('Не удалось изменить список ключей Xray на сервере.');
  return mode;
}

export async function sshRevokeXray(server: Server, uuid: string): Promise<void> {
  await applyXrayClients(server, { remove: [assertUuid(uuid)] });
}

export async function sshRevokeAwg(server: Server, publicKey: string): Promise<void> {
  await revokeAwgPeers(server, [publicKey]);
}

async function revokeAwgPeers(server: Server, publicKeys: string[]): Promise<void> {
  const keys = publicKeys.map(assertWgKey); // защита от инъекции (значение может быть из импорта)
  const script = `set -e
${keys.map((k) => `awg set awg0 peer "${k}" remove || true`).join('\n')}
PUBS="${keys.join(' ')}" python3 -c "import os,re;p='/etc/amnezia/amneziawg/awg0.conf';t=open(p).read()
for k in os.environ['PUBS'].split(): t=re.sub(r'\\n\\[Peer\\][^\\[]*?PublicKey = '+re.escape(k)+r'[^\\[]*','\\n',t)
open(p,'w').write(t)"
echo OK`;
  await withServerLock(server.id, () => runScript(creds(server.id), script, 60000));
}

/** Отозвать сразу несколько конфигов одного сервера — одним заходом на протокол, а не по
 *  входу на каждый ключ. Возвращает id устройств с подтверждённым отзывом. */
export async function sshRevokeMany(
  server: Server,
  items: Array<{ id: string; protocol: string; uuid?: string | null; publicKey?: string | null }>,
): Promise<Set<string>> {
  const ok = new Set<string>();
  const xray = items.filter((i) => i.protocol === 'xray' && isUuid(i.uuid));
  const awg = items.filter((i) => i.protocol === 'amneziawg' && isWgKey(i.publicKey));
  // Без ключа отзывать на сервере нечего.
  for (const i of items) if (i.protocol === 'xray' ? !i.uuid : !i.publicKey) ok.add(i.id);
  let failed: unknown = null;
  if (xray.length) {
    try {
      await applyXrayClients(server, { remove: xray.map((i) => i.uuid!) });
      for (const i of xray) ok.add(i.id);
    } catch (e) {
      failed = e;
    }
  }
  if (awg.length) {
    try {
      await revokeAwgPeers(server, awg.map((i) => i.publicKey!));
      for (const i of awg) ok.add(i.id);
    } catch (e) {
      failed = e;
    }
  }
  if (failed && ok.size === 0) throw failed;
  return ok;
}

// Пересборка /etc/3proxy/3proxy.cfg (python, запускается на сервере): читает
// существующий конфиг, добавляет/убирает логин, НЕ затирая остальных, и пишет
// заголовок → users (через ПРОБЕЛ) → auth/allow (логины через ЗАПЯТУЮ!) →
// сервисные строки. Экспортируется, чтобы регресс-тест гонял ровно этот код.
// КРИТИЧНО: в allow пробел разделяет ПОЛЯ (users/источник/цель) — пробел между
// логинами 3proxy читает как IP-источник и падает «Invalid IP … line».
export const PROXY_REBUILD_PY = `import sys
mode,login,passwd=sys.argv[1],sys.argv[2],sys.argv[3]
p=sys.argv[4] if len(sys.argv)>4 else '/etc/3proxy/3proxy.cfg'
try:
    lines=open(p).read().splitlines()
except FileNotFoundError:
    print('NOCFG'); sys.exit(1)
users={}; services=[]; header=[]
for ln in lines:
    s=ln.strip()
    if not s: continue
    if s.startswith('users '):
        for tok in s[6:].split():
            if ':CL:' in tok:
                u,pw=tok.split(':CL:',1); users[u]=pw
    elif s.startswith('proxy') or s.startswith('socks'):
        services.append(s)
    elif s.startswith('auth') or s.startswith('allow') or s.startswith('deny'):
        pass
    else:
        header.append(s)
if mode=='add': users[login]=passwd
elif mode=='remove': users.pop(login,None)
if not any(h.startswith('log ') for h in header):
    header.append('log /var/log/3proxy/3p.log D')
    header.append('logformat "L%t %U %I %O"')
out=list(header)
if users:
    out.append('users '+' '.join('%s:CL:%s'%(u,pw) for u,pw in users.items()))
    out.append('auth strong')
    out.append('allow '+','.join(users.keys()))
else:
    out.append('auth none')
out+=services
open(p,'w').write('\\n'.join(out)+'\\n')
print('OK users=%d'%len(users))`;

// Добавить/удалить пользователя 3proxy, НЕ затирая остальных. Порты открываем
// РЕАЛЬНЫЕ (сервер мог поставить прокси на авто-подобранные порты, не дефолтные).
function buildProxyUserScript(mode: 'add' | 'remove', login: string, pass: string, ports: number[] = [8080, 1080, 8443]): string {
  const py = PROXY_REBUILD_PY;
  const opens = ports.filter((p) => Number.isInteger(p) && p >= 1 && p <= 65535).map((p) => `openp ${p}`).join('; ');
  return `set -e
mkdir -p /var/log/3proxy
python3 - '${mode}' '${login}' '${pass}' <<'PY'
${py}
PY
chmod 600 /etc/3proxy/3proxy.cfg
systemctl restart 3proxy
# Открыть порты прокси в файрволе (иначе снаружи недоступны, хотя локально работают).
openp(){ if command -v ufw >/dev/null 2>&1 && ufw status 2>/dev/null | grep -qiw active; then ufw allow "$1"/tcp >/dev/null 2>&1 || true; fi; iptables -C INPUT -p tcp --dport "$1" -j ACCEPT 2>/dev/null || iptables -I INPUT -p tcp --dport "$1" -j ACCEPT 2>/dev/null || true; }
${opens}
echo PROXY_USER_OK`;
}

export async function sshAddProxyUser(server: Server, login: string, pass: string): Promise<void> {
  const ports = [server.ports?.http, server.ports?.socks, server.ports?.https].filter((p): p is number => !!p);
  const out = await withServerLock(server.id, () => runScript(creds(server.id), buildProxyUserScript('add', login, pass, ports.length ? ports : undefined), 60000));
  if (/NOCFG/.test(out)) throw new Error('На сервере не установлены прокси — сначала установите их в настройках сервера.');
  if (!/PROXY_USER_OK/.test(out)) throw new Error('Не удалось добавить прокси-логин на сервере.');
}

export async function sshRevokeProxyUser(server: Server, login: string): Promise<void> {
  await withServerLock(server.id, () => runScript(creds(server.id), buildProxyUserScript('remove', login, ''), 60000));
}

// ── Тест скорости на сервере ────────────────────────────────────────────────
// OpenSpeedTest в Docker: страница открывается в браузере админа и меряет канал
// между ним и ЭТИМ сервером — реальные цифры, а не «нарисованные» графиками. Порт
// открыт только адресам из списка (иначе это публичный генератор трафика на нашем
// сервере); пустой список = закрыт для всех.

/** Один адрес из списка доступа: IPv4 или IPv4/CIDR. Список уходит в shell-скрипт и
 *  правила iptables — ничего, кроме цифр, точек и слэша, туда попасть не должно. */
export function isAllowEntry(s: string): boolean {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})(?:\/(\d{1,2}))?$/.exec(s.trim());
  if (!m) return false;
  if ([m[1], m[2], m[3], m[4]].some((o) => Number(o) > 255)) return false;
  return m[5] === undefined || Number(m[5]) <= 32;
}

/** Скрипт файрвола теста: цепочка NOVPN_SPEED пропускает адреса из списка и режет
 *  остальных. Docker публикует порт через DNAT, и правила INPUT его не видят — поэтому
 *  проверка стоит в DOCKER-USER по исходному порту назначения (как советует сама
 *  документация Docker), а INPUT — на случай прямого доступа. Скрипт лежит на сервере
 *  и запускается при загрузке после docker, иначе после перезагрузки порт был бы
 *  открыт всем. IPv6 режем целиком: список адресов — только IPv4. */
export function speedtestFwScript(port: number, allow: string[]): string {
  const ips = allow.filter(isAllowEntry).join(' ');
  return `#!/bin/sh
PORT=${port}
ALLOW="${ips}"
iptables -N NOVPN_SPEED 2>/dev/null || true
iptables -F NOVPN_SPEED
for ip in $ALLOW; do iptables -A NOVPN_SPEED -s "$ip" -j RETURN; done
iptables -A NOVPN_SPEED -j DROP
iptables -N DOCKER-USER 2>/dev/null || true
iptables -C DOCKER-USER -p tcp -m conntrack --ctorigdstport $PORT --ctdir ORIGINAL -j NOVPN_SPEED 2>/dev/null || iptables -I DOCKER-USER 1 -p tcp -m conntrack --ctorigdstport $PORT --ctdir ORIGINAL -j NOVPN_SPEED
iptables -C INPUT -p tcp --dport $PORT -j NOVPN_SPEED 2>/dev/null || iptables -I INPUT 1 -p tcp --dport $PORT -j NOVPN_SPEED
if command -v ip6tables >/dev/null 2>&1; then ip6tables -C INPUT -p tcp --dport $PORT -j DROP 2>/dev/null || ip6tables -I INPUT 1 -p tcp --dport $PORT -j DROP 2>/dev/null || true; fi
exit 0
`;
}

/** Скрипт установки — отдельной функцией, чтобы тест мог прогнать его через `bash -n`. */
export function speedtestInstallScript(port: number, allow: string[]): string {
  const fw = speedtestFwScript(port, allow);
  return `set -e
PORT=${port}
command -v docker >/dev/null 2>&1 || { echo "SPEED_FAIL: на сервере нет Docker — сначала «Установить / переустановить ПО»"; exit 1; }
# Образ: Docker Hub, а если он недоступен (РФ) — зеркало gcr.
docker image inspect openspeedtest/latest >/dev/null 2>&1 || docker pull -q openspeedtest/latest >/dev/null 2>&1 || { docker pull -q mirror.gcr.io/openspeedtest/latest >/dev/null 2>&1 && docker tag mirror.gcr.io/openspeedtest/latest openspeedtest/latest; } || true
docker image inspect openspeedtest/latest >/dev/null 2>&1 || { echo "SPEED_FAIL: образ openspeedtest/latest не скачался (Docker Hub и зеркало недоступны)"; exit 1; }
docker rm -f novpn-speedtest >/dev/null 2>&1 || true
docker run -d --name novpn-speedtest --restart unless-stopped -p $PORT:3000 openspeedtest/latest >/dev/null || { echo "SPEED_FAIL: контейнер не запустился (порт $PORT занят?)"; exit 1; }
mkdir -p /opt/novpn
cat > /opt/novpn/speedtest-fw.sh <<'FW'
${fw}FW
chmod 755 /opt/novpn/speedtest-fw.sh
cat > /etc/systemd/system/novpn-speedtest-fw.service <<'SVC'
[Unit]
Description=NoVPN speedtest firewall (allowlist)
After=docker.service network-online.target
Wants=docker.service
[Service]
Type=oneshot
ExecStart=/opt/novpn/speedtest-fw.sh
RemainAfterExit=yes
[Install]
WantedBy=multi-user.target
SVC
systemctl daemon-reload; systemctl enable novpn-speedtest-fw >/dev/null 2>&1 || true
/opt/novpn/speedtest-fw.sh
sleep 2
docker ps --format '{{.Names}}' | grep -qx novpn-speedtest || { echo "SPEED_FAIL: контейнер упал сразу после запуска"; docker logs --tail 5 novpn-speedtest 2>&1 || true; exit 1; }
echo "SPEED_OK=$PORT"`;
}

export async function sshInstallSpeedtest(server: Server, port: number, allow: string[]): Promise<void> {
  if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error('Некорректный порт теста скорости.');
  const out = await runScript(creds(server.id), speedtestInstallScript(port, allow), 240000);
  if (!grab(out, 'SPEED_OK')) {
    const fail = /SPEED_FAIL:([^\n]*)/.exec(out)?.[1]?.trim();
    throw new Error(fail || 'Не удалось установить тест скорости.');
  }
}

/** Переписать список адресов на сервере и применить сразу (без переустановки). */
export async function sshApplySpeedtestAllow(server: Server, port: number, allow: string[]): Promise<void> {
  const fw = speedtestFwScript(port, allow);
  const script = `set -e
mkdir -p /opt/novpn
cat > /opt/novpn/speedtest-fw.sh <<'FW'
${fw}FW
chmod 755 /opt/novpn/speedtest-fw.sh
/opt/novpn/speedtest-fw.sh
echo "FW_OK=1"`;
  const out = await runScript(creds(server.id), script, 60000);
  if (!grab(out, 'FW_OK')) throw new Error('Не удалось применить список адресов на сервере.');
}

export async function sshRemoveSpeedtest(server: Server, port: number): Promise<void> {
  const script = `docker rm -f novpn-speedtest >/dev/null 2>&1 || true
systemctl disable --now novpn-speedtest-fw >/dev/null 2>&1 || true
rm -f /etc/systemd/system/novpn-speedtest-fw.service /opt/novpn/speedtest-fw.sh; systemctl daemon-reload 2>/dev/null || true
iptables -D DOCKER-USER -p tcp -m conntrack --ctorigdstport ${port} --ctdir ORIGINAL -j NOVPN_SPEED 2>/dev/null || true
iptables -D INPUT -p tcp --dport ${port} -j NOVPN_SPEED 2>/dev/null || true
iptables -F NOVPN_SPEED 2>/dev/null; iptables -X NOVPN_SPEED 2>/dev/null
ip6tables -D INPUT -p tcp --dport ${port} -j DROP 2>/dev/null || true
echo "RM_OK=1"`;
  const out = await runScript(creds(server.id), script, 60000);
  if (!grab(out, 'RM_OK')) throw new Error('Не удалось удалить тест скорости.');
}

/** С какого адреса панель приходит на сервер по SSH — это публичный адрес сети, где
 *  стоит панель. Нужен для списка доступа к тесту скорости, когда админ сидит в той же
 *  локалке, что и панель: панель видит его как 192.168.x.x, а сервер увидит роутер. */
export async function sshPeerIp(server: Server): Promise<string | null> {
  const out = await runScript(creds(server.id), 'echo "PEER=$(echo "$SSH_CONNECTION" | cut -d" " -f1)"', 20000);
  const ip = grab(out, 'PEER');
  return ip && isAllowEntry(ip) ? ip : null;
}

// ── Защита SSH (по желанию владельца сервера) ───────────────────────────────
// 05.11.2026: боты подбирали пароль root (6–8 тыс. попыток в сутки) и занимали все места
// до входа (MaxStartups 10) — sshd сбрасывал саму панель, приходило ложное «сервер
// недоступен». Защита ВЫКЛЮЧЕНА по умолчанию: включает владелец сервера галочкой.
// Адрес панели (keep) всегда разрешён и никогда не банится — иначе панель заперла бы себя.
export interface SshGuardSpec {
  bruteforce: boolean;
  allow: string[];
}
const GUARD_SSHD = '/etc/ssh/sshd_config.d/10-novpn-bruteforce.conf';
const GUARD_JAIL = '/etc/fail2ban/jail.d/novpn.local';
const GUARD_TIMER = '/run/novpn-ssh-guard-rollback';

const sshPortOf = (port: number): number => (Number.isInteger(port) && port >= 1 && port <= 65535 ? port : 22);
const guardIps = (list: string[]): string[] => [...new Set(list.map((x) => x.trim()).filter(isAllowEntry))];
// fail2ban, настроенный кем-то ещё (jail.local или свои файлы в jail.d), оставляем
// работать — убираем только свой файл. Наш был единственным — выключаем службу.
const F2B_RELEASE = `if [ -f /etc/fail2ban/jail.local ] || ls /etc/fail2ban/jail.d/ 2>/dev/null | grep -qvE '^defaults-debian\\.conf$'; then systemctl restart fail2ban >/dev/null 2>&1; else systemctl disable --now fail2ban >/dev/null 2>&1; fi`;

/** Снять защиту целиком (только своё). Он же — страховка: если после применения панель
 *  не войдёт заново, сервер сам запустит его через 10 минут. */
export function sshGuardOffScript(port: number): string {
  const P = sshPortOf(port);
  return `#!/bin/sh
# NoVPN: снять защиту SSH.
rm -f ${GUARD_SSHD}
sshd -t 2>/dev/null && { systemctl reload ssh 2>/dev/null || systemctl reload sshd 2>/dev/null; }
systemctl disable --now novpn-ssh-allow >/dev/null 2>&1
rm -f /etc/systemd/system/novpn-ssh-allow.service /opt/novpn/ssh-allow.sh
systemctl daemon-reload 2>/dev/null
while iptables -D INPUT -p tcp --dport ${P} -j NOVPN_SSH 2>/dev/null; do :; done
iptables -F NOVPN_SSH 2>/dev/null; iptables -X NOVPN_SSH 2>/dev/null
while ip6tables -D INPUT -p tcp --dport ${P} -j DROP 2>/dev/null; do :; done
if [ -f ${GUARD_JAIL} ]; then
  rm -f ${GUARD_JAIL}
  ${F2B_RELEASE}
fi
exit 0
`;
}

/** Файрвол «вход по SSH только с адресов»: цепочка NOVPN_SSH пропускает список и режет
 *  остальных. Лежит на сервере и запускается при загрузке — иначе после перезагрузки
 *  вход снова открыт всем. IPv6 к SSH закрываем целиком: список — только IPv4. */
export function sshAllowFwScript(port: number, allow: string[]): string {
  return `#!/bin/sh
PORT=${sshPortOf(port)}
ALLOW="${guardIps(allow).join(' ')}"
iptables -N NOVPN_SSH 2>/dev/null || true
iptables -F NOVPN_SSH
iptables -A NOVPN_SSH -i lo -j RETURN
for ip in $ALLOW; do iptables -A NOVPN_SSH -s "$ip" -j RETURN; done
iptables -A NOVPN_SSH -j DROP
iptables -C INPUT -p tcp --dport $PORT -j NOVPN_SSH 2>/dev/null || iptables -I INPUT 1 -p tcp --dport $PORT -j NOVPN_SSH
if command -v ip6tables >/dev/null 2>&1; then ip6tables -C INPUT -p tcp --dport $PORT -j DROP 2>/dev/null || ip6tables -I INPUT 1 -p tcp --dport $PORT -j DROP 2>/dev/null || true; fi
exit 0
`;
}

/** Применить защиту. Перед изменениями взводит страховку (через 10 минут — снять всё);
 *  снимает её уже НОВОЕ соединение панели — см. sshApplySshGuard. */
export function sshGuardApplyScript(spec: SshGuardSpec, port: number, keep: string[]): string {
  const P = sshPortOf(port);
  const allow = guardIps(spec.allow);
  const keepIps = guardIps(keep);
  // Адрес панели — всегда в списке, иначе «только с адресов» заперло бы её саму.
  const fwAllow = allow.length ? guardIps([...keepIps, ...allow]) : [];
  const ignore = ['127.0.0.1/8', '::1', ...guardIps([...keepIps, ...allow])].join(' ');
  const lines = [
    'set +e',
    'mkdir -p /opt/novpn',
    `cat > /opt/novpn/ssh-guard-off.sh <<'OFF'\n${sshGuardOffScript(P)}OFF`,
    'chmod 755 /opt/novpn/ssh-guard-off.sh',
    `T=$(cat ${GUARD_TIMER} 2>/dev/null); [ -n "$T" ] && systemctl stop "$T.timer" >/dev/null 2>&1`,
    'T="novpn-ssh-guard-rollback-$(date +%s)"',
    'systemd-run --quiet --unit="$T" --on-active=600 /opt/novpn/ssh-guard-off.sh >/dev/null 2>&1 || { echo "GUARD_FAIL: не удалось взвести страховку (systemd-run)"; exit 1; }',
    `echo "$T" > ${GUARD_TIMER}`,
  ];
  if (spec.bruteforce) {
    lines.push(
      `cat > ${GUARD_SSHD} <<'CONF'
# NoVPN: защита SSH от подбора пароля (включается в панели). Боты не займут все места
# до входа: не больше 4 одновременных попыток с адреса, мест 30, на вход 30 секунд.
MaxStartups 30:30:100
PerSourceMaxStartups 4
LoginGraceTime 30
CONF`,
      // OpenSSH до 8.5 не знает PerSourceMaxStartups — без неё, но защиту не бросаем.
      `sshd -t 2>/dev/null || sed -i '/^PerSourceMaxStartups/d' ${GUARD_SSHD}`,
      `if ! sshd -t 2>/tmp/nv-sshd.err; then rm -f ${GUARD_SSHD}; echo "GUARD_FAIL: sshd не принял настройки: $(head -c 200 /tmp/nv-sshd.err)"; exit 1; fi`,
      'systemctl reload ssh 2>/dev/null || systemctl reload sshd 2>/dev/null',
      'export DEBIAN_FRONTEND=noninteractive NEEDRESTART_MODE=a',
      `if ! command -v fail2ban-client >/dev/null 2>&1; then
  command -v apt-get >/dev/null 2>&1 || { echo "GUARD_FAIL: fail2ban ставится только через apt (Debian/Ubuntu) — поставьте его вручную"; exit 1; }
  apt-get -o DPkg::Lock::Timeout=180 update -qq >/tmp/nv-f2b.log 2>&1
  apt-get -o DPkg::Lock::Timeout=180 install -y -qq fail2ban >>/tmp/nv-f2b.log 2>&1 || { echo "GUARD_FAIL: fail2ban не установился: $(tail -c 200 /tmp/nv-f2b.log)"; exit 1; }
fi`,
      `cat > ${GUARD_JAIL} <<'CONF'
# NoVPN: бан подбора пароля SSH (включается в панели). Адрес панели не банится никогда.
[DEFAULT]
ignoreip = ${ignore}
bantime  = 1d
findtime = 10m
maxretry = 3

[sshd]
enabled = true
port    = ${P}
backend = systemd
mode    = aggressive
CONF`,
      'systemctl enable --quiet fail2ban 2>/dev/null; systemctl restart fail2ban; sleep 3',
      // Без журнала systemd (или python3-systemd) — читать файлы журналов.
      `systemctl is-active --quiet fail2ban || { sed -i 's/^backend = systemd/backend = auto/' ${GUARD_JAIL}; systemctl restart fail2ban; sleep 3; }`,
      'systemctl is-active --quiet fail2ban || { echo "GUARD_FAIL: fail2ban не запустился: $(journalctl -u fail2ban -n 3 --no-pager 2>/dev/null | tail -c 200)"; exit 1; }',
    );
  } else {
    lines.push(
      `rm -f ${GUARD_SSHD}; sshd -t 2>/dev/null && { systemctl reload ssh 2>/dev/null || systemctl reload sshd 2>/dev/null; }`,
      `if [ -f ${GUARD_JAIL} ]; then rm -f ${GUARD_JAIL}; ${F2B_RELEASE}; fi`,
    );
  }
  if (fwAllow.length) {
    lines.push(
      `cat > /opt/novpn/ssh-allow.sh <<'FW'\n${sshAllowFwScript(P, fwAllow)}FW`,
      'chmod 755 /opt/novpn/ssh-allow.sh',
      `cat > /etc/systemd/system/novpn-ssh-allow.service <<'SVC'
[Unit]
Description=NoVPN: SSH only from allowed addresses
After=network-online.target docker.service
[Service]
Type=oneshot
ExecStart=/opt/novpn/ssh-allow.sh
RemainAfterExit=yes
[Install]
WantedBy=multi-user.target
SVC`,
      'systemctl daemon-reload; systemctl enable novpn-ssh-allow >/dev/null 2>&1',
      '/opt/novpn/ssh-allow.sh',
    );
  } else {
    lines.push(
      'systemctl disable --now novpn-ssh-allow >/dev/null 2>&1; rm -f /etc/systemd/system/novpn-ssh-allow.service /opt/novpn/ssh-allow.sh; systemctl daemon-reload 2>/dev/null',
      `while iptables -D INPUT -p tcp --dport ${P} -j NOVPN_SSH 2>/dev/null; do :; done; iptables -F NOVPN_SSH 2>/dev/null; iptables -X NOVPN_SSH 2>/dev/null`,
      `while ip6tables -D INPUT -p tcp --dport ${P} -j DROP 2>/dev/null; do :; done`,
    );
  }
  lines.push('echo "GUARD_OK=1"');
  return lines.join('\n') + '\n';
}

/** Снять страховку. Его запускает НОВОЕ соединение — значит, панель по-прежнему входит. */
export const SSH_GUARD_CONFIRM_SCRIPT = `T=$(cat ${GUARD_TIMER} 2>/dev/null); [ -n "$T" ] && systemctl stop "$T.timer" >/dev/null 2>&1; rm -f ${GUARD_TIMER}; echo "CONFIRM_OK=1"`;

/** Включить/изменить/снять защиту SSH. Сначала узнаём адрес панели (его видит сервер),
 *  применяем, затем входим ЗАНОВО: не вошли — страховка через 10 минут снимет защиту сама. */
export async function sshApplySshGuard(server: Server, spec: SshGuardSpec): Promise<{ panelIp: string | null }> {
  const c = creds(server.id);
  const panelIp = await sshPeerIp(server).catch(() => null);
  const allow = guardIps(spec.allow);
  if (allow.length && !panelIp)
    throw new Error('Не удалось узнать адрес панели (сервер видит её по IPv6?) — «вход только с адресов» не включён, чтобы панель не потеряла доступ.');
  if (!spec.bruteforce && !allow.length) {
    // Без финального «exit 0» — иначе отметка об успехе после него не выполнится.
    const off = await runScript(c, `${sshGuardOffScript(c.port).replace(/exit 0\n$/, '')}${SSH_GUARD_CONFIRM_SCRIPT}`, 60000);
    if (!grab(off, 'CONFIRM_OK')) throw new Error('Не удалось снять защиту SSH.');
    return { panelIp };
  }
  const out = await runScript(c, sshGuardApplyScript({ bruteforce: spec.bruteforce, allow }, c.port, panelIp ? [panelIp] : []), 300000);
  if (!grab(out, 'GUARD_OK')) {
    const fail = /GUARD_FAIL:([^\n]*)/.exec(out)?.[1]?.trim();
    throw new Error(fail || 'Не удалось включить защиту SSH.');
  }
  try {
    const ok = await runScript(c, SSH_GUARD_CONFIRM_SCRIPT, 30000);
    if (!grab(ok, 'CONFIRM_OK')) throw new Error('нет ответа');
  } catch {
    throw new Error('После включения защиты панель не смогла войти на сервер заново. Через 10 минут сервер сам снимет защиту, и вход вернётся.');
  }
  return { panelIp };
}

// ── Самотест сервера ────────────────────────────────────────────────────────
// Тест из браузера админа упирается в ЕГО домашний канал (500 Мбит), а сервер может
// быть 10-гигабитным. Поэтому второй режим: сервер сам меряет свой канал. Ookla для
// этого не годится: узел он выбирает по GeoIP адреса сервера (адрес «в Нидерландах»,
// ближайшими вышли египетские узлы) и меряет одним потоком — получались 58/166 Мбит на
// гигабитном канале. Меряем сами: 8 параллельных потоков до ближайшего узла Cloudflare
// (anycast — узел выбирается реальным маршрутом) плюс Scaleway Paris (чистый HTTP, без
// TLS: виден сетевой потолок без затрат CPU) и OVH; скачивание и отдача по 12 секунд, без
// установки пакетов. Суммарные байты всех потоков / время самого долгого (целые мс:
// первая версия считала время через awk с плавающей точкой и на сервере получала 0).

export interface SelfTestResult {
  downloadMbps: number;
  uploadMbps: number;
  pingMs: number | null;
  server: string | null;
  isp: string | null;
  tool: string;
  url: string | null;
  cpuPct: number | null;
  note: string | null;
}

export const SELF_SPEEDTEST_SCRIPT = `set +e
CF=https://speed.cloudflare.com
STREAMS=8; SECS=12
TMP=$(mktemp -d /tmp/novpn-st.XXXXXX)
command -v curl >/dev/null 2>&1 || { export DEBIAN_FRONTEND=noninteractive; apt-get install -y -qq curl >/dev/null 2>&1; }
command -v curl >/dev/null 2>&1 || { echo "SELF_FAIL: на сервере нет curl"; exit 1; }
now_ms() { date +%s%3N; }
# Узел Cloudflare, до которого меряем (colo), и адрес сервера, каким его видит мир.
TRACE=$(curl -s -m 10 "$CF/cdn-cgi/trace" 2>/dev/null)
COLO=$(echo "$TRACE" | sed -n 's/^colo=//p' | head -1); MYIP=$(echo "$TRACE" | sed -n 's/^ip=//p' | head -1)
# Задержка: время TCP-соединения (ICMP на серверах часто закрыт).
PING=$(curl -s -o /dev/null -m 10 -w '%{time_connect}' "$CF/cdn-cgi/trace" 2>/dev/null)
# Источники скачивания. cf — HTTPS, куски по 50 МБ (больше ~60 МБ Cloudflare отвечает 403). scw (Scaleway, Париж) — чистый HTTP:
# без затрат CPU на шифрование виден сетевой потолок. ovh — HTTPS, второй независимый узел.
src_url() { case "$1" in
  cf) echo "$CF/__down?bytes=50000000";;
  scw) echo "http://ping.online.net/1000Mo.dat";;
  ovh) echo "https://proof.ovh.net/files/1Gb.dat";;
esac; }
# Один поток: качает куски (Cloudflare — по 50 МБ, файлы — Range по 100 МБ), пока не выйдут SECS секунд. Время — целые
# миллисекунды, без awk и плавающей точки: на серверном awk это уже давало нули.
down_stream() {
  # Cloudflare на Range отвечает 403 — ему размер задаёт параметр bytes; файлы Scaleway/OVH режем Range по 100 МБ.
  url=$(src_url "$1"); case "$1" in cf) RANGE=;; *) RANGE="-r 0-99999999";; esac
  s=$(now_ms); end=$(( $(date +%s) + SECS )); tot=0; code=
  while [ $(date +%s) -lt $end ]; do
    r=$(curl -s -o /dev/null -m $SECS $RANGE -w '%{size_download} %{http_code}' "$url" 2>/dev/null)
    b=$(echo "$r" | cut -d' ' -f1); c=$(echo "$r" | cut -d' ' -f2); [ -n "$b" ] || b=0; [ -n "$code" ] || code=$c
    tot=$((tot + b)); [ "$b" -gt 0 ] 2>/dev/null || break
  done
  e=$(now_ms); echo "$1 $tot $((e - s)) $code" > "$2"
}
cpu_line() { head -1 /proc/stat; }
C0=$(cpu_line)
i=0; while [ $i -lt $STREAMS ]; do
  case $((i % 4)) in 2) src=scw;; 3) src=ovh;; *) src=cf;; esac
  down_stream $src "$TMP/d$i" & i=$((i+1))
done; wait
C1=$(cpu_line)
CPU=$(printf '%s\n%s\n' "$C0" "$C1" | awk 'NR==1{for(i=2;i<=NF;i++)t0+=$i; i0=$5+$6} NR==2{for(i=2;i<=NF;i++)t1+=$i; i1=$5+$6} END{d=t1-t0; if(d>0) printf "%d", 100*(1-(i1-i0)/d); else print 0}')
DBYTES=0; DMS=0; SCF=0; SSCW=0; SOVH=0; CODES=
for f in "$TMP"/d*; do
  read src bytes ms code < "$f"
  DBYTES=$((DBYTES + bytes)); [ "$ms" -gt "$DMS" ] 2>/dev/null && DMS=$ms; CODES="$CODES $src:$code"
  case "$src" in cf) SCF=$((SCF + bytes));; scw) SSCW=$((SSCW + bytes));; ovh) SOVH=$((SOVH + bytes));; esac
done
# Отдача: файл из нулей, STREAMS потоков POST по 50 МБ до Cloudflare, пока не выйдут SECS секунд.
head -c 50000000 /dev/zero > "$TMP/up.bin" 2>/dev/null
up_stream() {
  s=$(now_ms); end=$(( $(date +%s) + SECS )); tot=0; code=
  while [ $(date +%s) -lt $end ]; do
    r=$(curl -s -o /dev/null -m $SECS -X POST --data-binary "@$TMP/up.bin" -H 'Content-Type: application/octet-stream' -H 'Expect:' -w '%{size_upload} %{http_code}' "$CF/__up" 2>/dev/null)
    b=$(echo "$r" | cut -d' ' -f1); c=$(echo "$r" | cut -d' ' -f2); [ -n "$b" ] || b=0; [ -n "$code" ] || code=$c
    tot=$((tot + b)); [ "$b" -gt 0 ] 2>/dev/null || break
  done
  e=$(now_ms); echo "cf $tot $((e - s)) $code" > "$1"
}
i=0; while [ $i -lt $STREAMS ]; do up_stream "$TMP/u$i" & i=$((i+1)); done; wait
UBYTES=0; UMS=0; UCODE=
for f in "$TMP"/u*; do
  read src bytes ms code < "$f"
  UBYTES=$((UBYTES + bytes)); [ "$ms" -gt "$UMS" ] 2>/dev/null && UMS=$ms; [ -n "$UCODE" ] || UCODE=$code
done
rm -rf "$TMP"
case "$DBYTES" in ''|*[!0-9]*) DBYTES=0;; esac
[ "$DBYTES" -gt 0 ] || { echo "SELF_FAIL: ни один источник не отдал ни байта (коды:$CODES)"; exit 1; }
echo "CFTEST2=$DBYTES $DMS $UBYTES $UMS $PING $COLO $MYIP $STREAMS $CPU cf=$SCF scw=$SSCW ovh=$SOVH up=$UCODE codes=$(echo $CODES | tr ' ' ',')"
`;

const mbps = (v: number): number => Math.round(v * 10) / 10;

/** Разбор вывода самотеста:
 *  CFTEST2=<байт скачано> <мс> <байт отдано> <мс> <tcp-connect с> <colo> <ip> <потоков> <cpu%> cf=<байт> scw=<байт> ovh=<байт> up=<код> codes=<src:код,…> */
export function parseSelfTest(out: string): SelfTestResult {
  const cf = grab(out, 'CFTEST2');
  if (cf) {
    const parts = cf.trim().split(/\s+/);
    const [db, dms, ub, ums, ping, colo, ip, streams, cpu] = parts;
    const kv = new Map(parts.slice(9).map((x) => x.split('=') as [string, string]));
    const n = (v?: string): number => Number(v) || 0;
    const rate = (bytes: number, ms: number): number => (ms > 0 ? mbps((bytes * 8) / (ms / 1000) / 1e6) : 0);
    const per = (k: string): string => `${rate(n(kv.get(k)), n(dms))}`;
    const note = `Cloudflare ${per('cf')} · Scaleway Paris ${per('scw')} · OVH ${per('ovh')} Мбит/с; ответы ${kv.get('codes') ?? '?'}, отдача ${kv.get('up') ?? '?'}`;
    return {
      downloadMbps: rate(n(db), n(dms)),
      uploadMbps: rate(n(ub), n(ums)),
      pingMs: n(ping) > 0 ? Math.round(n(ping) * 10000) / 10 : null,
      server: `Cloudflare ${colo || '?'} + Scaleway + OVH · ${streams || 8} потоков`,
      isp: ip ? `адрес сервера ${ip}` : null,
      tool: 'cloudflare',
      url: null,
      cpuPct: cpu !== undefined && cpu !== '' ? Math.max(0, Math.min(100, n(cpu))) : null,
      note,
    };
  }
  const fail = /SELF_FAIL:([^\n]*)/.exec(out)?.[1]?.trim();
  throw new Error(fail || 'Самотест не выполнился.');
}

export async function sshSelfSpeedtest(server: Server): Promise<SelfTestResult> {
  // Две фазы по 12 с + служебные запросы: около 40 с; запас на медленный apt для curl.
  const out = await runScript(creds(server.id), SELF_SPEEDTEST_SCRIPT, 180000);
  return parseSelfTest(out);
}

// ── Вход через промежуточный сервер (каскад, панель 1.7.12) ──
// Промежуточный сервер ничего не расшифровывает: отдельный контейнер Xray (novpn-relay)
// принимает TCP на своём порту и пересылает байты на Xray сервера-выхода. Reality идёт
// насквозь от телефона до выхода, ключи и uuid — выхода, сайты видят адрес выхода.
// Нужен, когда путь до адреса выхода блокируют, а сам адрес хочется сохранить.

export interface RelaySpec {
  /** Порт на промежуточном сервере (снаружи). */
  port: number;
  /** Адрес сервера-выхода (домен или IPv4) и порт его Xray. */
  exitHost: string;
  exitPort: number;
}

const isHostName = (v: string): boolean =>
  (v.length <= 253 && /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,62}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,62}[A-Za-z0-9])?)+$/.test(v)) || isIpv4(v);
const isPort = (p: number): boolean => Number.isInteger(p) && p >= 1 && p <= 65535;

function checkRelaySpecs(specs: RelaySpec[]): RelaySpec[] {
  const ports = new Set<number>();
  for (const s of specs) {
    if (!isPort(s.port) || s.port === 22 || !isPort(s.exitPort)) throw new Error('Некорректный порт перенаправления.');
    if (!isHostName(s.exitHost)) throw new Error('Некорректный адрес сервера-выхода.');
    if (ports.has(s.port)) throw new Error(`Порт ${s.port} занят другим перенаправлением.`);
    ports.add(s.port);
  }
  return specs;
}

/** Конфиг Xray пересыльщика. dokodemo-door в новых Xray переименован в tunnel — скрипт
 *  пробует оба (проверено на Xray 26.3: принимаются оба названия). */
export function relayXrayConfig(specs: RelaySpec[], protocol: 'dokodemo-door' | 'tunnel' = 'dokodemo-door'): string {
  return JSON.stringify(
    {
      log: { loglevel: 'warning' },
      inbounds: specs.map((s) => ({
        tag: `relay-${s.port}`,
        listen: '0.0.0.0',
        port: s.port,
        protocol,
        settings: { address: s.exitHost, port: s.exitPort, network: 'tcp' },
      })),
      outbounds: [{ protocol: 'freedom', tag: 'direct' }],
    },
    null,
    1,
  );
}

/** Скрипт применения всего набора перенаправлений сервера (пустой набор — убрать
 *  контейнер). Отдельной функцией, чтобы тест прогнал его через `bash -n`. Ошибки — в
 *  stderr строкой RELAY_FAIL: …, иначе runScript их не донесёт. */
export function relayApplyScript(specs: RelaySpec[], fallbackImage = XRAY_IMAGE): string {
  checkRelaySpecs(specs);
  const DIR = '/opt/novpn/relay';
  if (specs.length === 0) {
    return `docker rm -f novpn-relay >/dev/null 2>&1 || true
rm -rf ${DIR}
echo "RELAY_OK=0"`;
  }
  const publish = specs.map((s) => `-p ${s.port}:${s.port}`).join(' ');
  return `set -e
DIR=${DIR}
fail() { echo "RELAY_FAIL: $1" >&2; exit 1; }
command -v docker >/dev/null 2>&1 || fail "на сервере нет Docker — сначала «Установить / переустановить ПО»"
# Тот же образ, что у основного Xray этого сервера: он уже скачан и проверен.
IMG=$(docker inspect -f '{{.Config.Image}}' amnezia-xray 2>/dev/null || true)
[ -n "$IMG" ] || IMG='${fallbackImage}'
docker image inspect "$IMG" >/dev/null 2>&1 || docker pull -q "$IMG" >/dev/null 2>&1 || { docker pull -q "mirror.gcr.io/$IMG" >/dev/null 2>&1 && docker tag "mirror.gcr.io/$IMG" "$IMG"; } || true
docker image inspect "$IMG" >/dev/null 2>&1 || fail "образ Xray ($IMG) не скачался"
mkdir -p "$DIR"
cat > "$DIR/dd.json" <<'RELAY_DD'
${relayXrayConfig(specs, 'dokodemo-door')}
RELAY_DD
cat > "$DIR/tn.json" <<'RELAY_TN'
${relayXrayConfig(specs, 'tunnel')}
RELAY_TN
# Набор не изменился и пересыльщик работает — не трогаем: пересоздание рвёт всех, кто идёт
# через этот сервер.
if docker ps --format '{{.Names}} {{.Image}}' | grep -qxF "novpn-relay $IMG" && [ -f "$DIR/config.json" ] && { cmp -s "$DIR/dd.json" "$DIR/config.json" || cmp -s "$DIR/tn.json" "$DIR/config.json"; }; then
  echo "RELAY_OK=${specs.length}"; exit 0
fi
if docker run --rm -v "$DIR:$DIR:ro" "$IMG" xray -test -c "$DIR/dd.json" >/dev/null 2>&1; then cp "$DIR/dd.json" "$DIR/config.json"
elif docker run --rm -v "$DIR:$DIR:ro" "$IMG" xray -test -c "$DIR/tn.json" >/dev/null 2>&1; then cp "$DIR/tn.json" "$DIR/config.json"
else
  docker run --rm -v "$DIR:$DIR:ro" "$IMG" xray -test -c "$DIR/dd.json" 2>&1 | tail -3 >&2 || true
  fail "Xray не принял конфиг перенаправления"
fi
docker rm -f novpn-relay >/dev/null 2>&1 || true
docker run -d --name novpn-relay --restart always ${publish} -v "$DIR:$DIR:ro" "$IMG" xray run -c "$DIR/config.json" >/dev/null || fail "контейнер не запустился (порт занят?)"
sleep 2
docker ps --format '{{.Names}}' | grep -qx novpn-relay || { docker logs --tail 5 novpn-relay >&2 2>&1 || true; fail "контейнер упал сразу после запуска"; }
echo "RELAY_OK=${specs.length}"`;
}

/** Проверка цепочки без ключей: с самого промежуточного сервера TLS-запрос на свой порт
 *  перенаправления. Reality выхода, не узнав клиента, проксирует запрос на сайт-маску —
 *  любой HTTP-код значит, что путь «промежуточный → выход → маска» живой. */
export function relayCheckScript(port: number, sni: string): string {
  if (!isPort(port)) throw new Error('Некорректный порт.');
  if (!isHostName(sni)) throw new Error('Некорректная маска (SNI).');
  return `RUN=0; docker ps --format '{{.Names}}' 2>/dev/null | grep -qx novpn-relay && RUN=1
echo "RELAY_RUNNING=$RUN"
CODE=$(curl -sk -o /dev/null -w '%{http_code}' --max-time 12 --resolve "${sni}:${port}:127.0.0.1" "https://${sni}:${port}/" 2>/dev/null || true)
echo "RELAY_CODE=\${CODE:-000}"`;
}

export interface RelayCheck {
  ok: boolean;
  error: string | null;
}
export function parseRelayCheck(out: string): RelayCheck {
  const running = grab(out, 'RELAY_RUNNING') === '1';
  const code = grab(out, 'RELAY_CODE') ?? '000';
  if (!running) return { ok: false, error: 'Пересыльщик на промежуточном сервере не запущен.' };
  if (!/^[1-5]\d\d$/.test(code)) return { ok: false, error: 'Сервер-выход не отвечает через промежуточный сервер.' };
  return { ok: true, error: null };
}

/** Применить набор перенаправлений на промежуточном сервере. Набор берётся ВНУТРИ
 *  блокировки сервера: два одновременных добавления не затрут друг друга. */
export function sshApplyRelays(via: Server, getSpecs: () => RelaySpec[]): Promise<number> {
  return withServerLock(via.id, async () => {
    const script = relayApplyScript(getSpecs());
    let out: string;
    try {
      out = await runScript(creds(via.id), script, 240000);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      const fail = /RELAY_FAIL:([^\n]*)/.exec(msg)?.[1]?.trim();
      throw new Error(fail ? `${via.name}: ${fail}` : `${via.name}: ${msg}`);
    }
    const n = grab(out, 'RELAY_OK');
    if (n === undefined) throw new Error(`${via.name}: перенаправление не применилось.`);
    return Number(n);
  });
}

export async function sshCheckRelay(via: Server, port: number, sni: string): Promise<RelayCheck> {
  const out = await runScript(creds(via.id), relayCheckScript(port, sni), 40000);
  return parseRelayCheck(out);
}
