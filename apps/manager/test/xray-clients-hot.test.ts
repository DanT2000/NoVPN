// Добавление и снятие людей в Xray без перезапуска (1.10.0): скрипт целиком, с настоящим
// python и поддельным docker — чтобы видеть, что именно ушло бы на сервер.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
import { xrayClientsScript } from '../src/services/xrayClients.js';

const OK = 'teddysun/xray:26.7.28';
const py = ['python3', 'python'].find((x) => spawnSync(x, ['-c', 'print(1)']).stdout?.toString().trim() === '1');
const bash = spawnSync('bash', ['-c', 'echo ok']).stdout?.toString().trim() === 'ok';
const skip = !py || !bash ? 'нет python или bash' : false;

const conf = (services: string[], clients: Array<Record<string, unknown>>) => ({
  api: { tag: 'api', services },
  inbounds: [
    { tag: 'vless-reality', port: 443, protocol: 'vless', settings: { clients }, streamSettings: { realitySettings: { minClientVer: '1.8.2' } } },
    { tag: 'api', listen: '127.0.0.1', port: 10085, protocol: 'dokodemo-door', settings: {} },
  ],
});
const cl = (n: number) => ({ id: `0000000${n}-0000-4000-8000-000000000000`, email: `u${n}`, flow: 'xtls-rprx-vision', level: 0 });

function run(cfg: unknown, change: Parameters<typeof xrayClientsScript>[0], opt: { image?: string; api?: 'ok' | 'dead' | 'badtag'; badConf?: boolean } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'novpn-hot-'));
  const u = dir.replace(/\\/g, '/').replace(/^([A-Za-z]):/, (_m, d: string) => `/${d.toLowerCase()}`);
  fs.writeFileSync(path.join(dir, 'server.json'), JSON.stringify(cfg));
  const bin = path.join(dir, 'bin');
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'python3'), `#!/bin/bash\nexec ${py} "$@"\n`, { mode: 0o755 });
  fs.writeFileSync(path.join(bin, 'timeout'), '#!/bin/bash\nshift\nexec "$@"\n', { mode: 0o755 });
  fs.writeFileSync(
    path.join(bin, 'docker'),
    `#!/bin/bash
echo "$*" >> "${u}/calls.txt"
case "$*" in
  inspect*) echo '${opt.image ?? OK}';;
  *"api rmu"*) ${opt.api === 'dead' ? 'exit 1' : opt.api === 'badtag' ? 'echo "handler not found: x"; echo "Removed 0 user(s) in total."' : 'shift 8; N=0; for a in "$@"; do case "$a" in -*|xray|api|rmu) ;; *) N=$((N+1));; esac; done; echo "Removed $N user(s) in total."'};;
  *"api adu"*) ${opt.api === 'dead' ? 'exit 1' : 'echo "Added 1 user(s) in total."'};;
  *"xray -test"*) ${opt.badConf ? 'exit 1' : 'exit 0'};;
esac
`,
    { mode: 0o755 },
  );
  const script = xrayClientsScript(change, OK).replaceAll('/opt/amnezia/xray', u);
  fs.writeFileSync(path.join(dir, 'run.sh'), script);
  const r = spawnSync('bash', ['-c', `export PATH="${u}/bin:$PATH"; bash "${u}/run.sh"`], { encoding: 'utf8', env: { ...process.env, PYTHONIOENCODING: 'utf-8' } });
  const out = {
    code: r.status, mode: /XRAY_APPLY=(\w+)/.exec(r.stdout)?.[1], err: r.stderr,
    calls: fs.existsSync(path.join(dir, 'calls.txt')) ? fs.readFileSync(path.join(dir, 'calls.txt'), 'utf8') : '',
    cfg: JSON.parse(fs.readFileSync(path.join(dir, 'server.json'), 'utf8')) as ReturnType<typeof conf>,
    left: fs.readdirSync(dir).filter((f) => /next|novpn-/.test(f)),
  };
  fs.rmSync(dir, { recursive: true, force: true });
  return out;
}
const ids = (c: ReturnType<typeof conf>) => (c.inbounds[0]!.settings as { clients: Array<{ id: string }> }).clients.map((x) => x.id);

test('добавить и убрать — на ходу, без перезапуска, файл обновлён', { skip }, () => {
  const r = run(conf(['StatsService', 'HandlerService'], [cl(1), cl(2)]), { add: [{ id: cl(3).id, email: 'u3' }], remove: [cl(1).id.toUpperCase()] });
  assert.equal(r.code, 0, r.err);
  assert.equal(r.mode, 'hot');
  assert.doesNotMatch(r.calls, /restart/);
  assert.deepEqual(ids(r.cfg), [cl(2).id, cl(3).id]);
  assert.deepEqual(r.left, []);
});

test('менять нечего — Xray не трогаем', { skip }, () => {
  const r = run(conf(['StatsService', 'HandlerService'], [cl(1)]), { add: [{ id: cl(1).id, email: 'u1' }], remove: [cl(9).id] });
  assert.equal(r.mode, 'same');
  assert.doesNotMatch(r.calls, /restart|adu|rmu/);
});

test('первый раз на старом сервере — один перезапуск, служба включена', { skip }, () => {
  const r = run(conf(['StatsService'], [cl(1)]), { add: [{ id: cl(2).id, email: 'u2' }] });
  assert.equal(r.mode, 'restart');
  assert.match(r.calls, /restart amnezia-xray/);
  assert.deepEqual(r.cfg.api.services, ['StatsService', 'HandlerService']);
});

test('другая версия Xray — службу не включаем, перезапуск', { skip }, () => {
  const r = run(conf(['StatsService'], [cl(1)]), { add: [{ id: cl(2).id, email: 'u2' }] }, { image: 'teddysun/xray:1.8.0' });
  assert.equal(r.mode, 'restart');
  assert.deepEqual(r.cfg.api.services, ['StatsService']);
});

for (const api of ['dead', 'badtag'] as const)
  test(`API отказал (${api}) — запасной путь, ключ всё равно снят`, { skip }, () => {
    const r = run(conf(['StatsService', 'HandlerService'], [cl(1), cl(2)]), { remove: [cl(1).id] }, { api });
    assert.equal(r.mode, 'restart');
    assert.deepEqual(ids(r.cfg), [cl(2).id]);
  });

test('Xray не принял новый файл — прежний остаётся, ошибка видна', { skip }, () => {
  const r = run(conf(['StatsService'], [cl(1)]), { add: [{ id: cl(2).id, email: 'u2' }] }, { badConf: true });
  assert.notEqual(r.code, 0);
  assert.match(r.err, /XRAY_FAIL/);
  assert.deepEqual(ids(r.cfg), [cl(1).id]);
  assert.doesNotMatch(r.calls, /restart/);
});
