// Файлы GitHub с запасными путями: 21.12.2026 зеркало ghfast.top исчезло, и списки
// AutoRoute почти месяц не обновлялись — адрес источника был привязан к одному зеркалу.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { canonicalGithubUrl, fetchErrorText, githubMirrors } from '../src/lib/githubMirror.js';

const RAW = 'https://raw.githubusercontent.com/itdoginfo/allow-domains/main/Russia/inside-raw.lst';

test('canonicalGithubUrl: снимает префикс зеркала и переводит github.com/raw|blob на raw', () => {
  assert.equal(canonicalGithubUrl(`https://ghfast.top/${RAW}`), RAW);
  assert.equal(canonicalGithubUrl(`https://ghproxy.net/${RAW}`), RAW);
  assert.equal(canonicalGithubUrl('https://github.com/itdoginfo/allow-domains/raw/main/Russia/inside-raw.lst'), RAW);
  assert.equal(canonicalGithubUrl('https://github.com/itdoginfo/allow-domains/blob/main/Russia/inside-raw.lst'), RAW);
  assert.equal(canonicalGithubUrl('https://community.antifilter.download/list/domains.lst'), 'https://community.antifilter.download/list/domains.lst');
});

test('githubMirrors: сам GitHub первым, затем jsDelivr и ghproxy; чужой адрес — один', () => {
  const m = githubMirrors(`https://ghfast.top/${RAW}`);
  assert.equal(m[0], RAW, 'первым — сам GitHub, а не мёртвое зеркало из адреса');
  assert.ok(m.includes('https://fastly.jsdelivr.net/gh/itdoginfo/allow-domains@main/Russia/inside-raw.lst'));
  assert.ok(m.includes('https://cdn.jsdelivr.net/gh/itdoginfo/allow-domains@main/Russia/inside-raw.lst'));
  assert.equal(m[m.length - 1], `https://ghproxy.net/${RAW}`);
  assert.ok(!m.some((u) => u.includes('ghfast.top')));
  assert.deepEqual(githubMirrors('https://community.antifilter.download/list/domains.lst'), ['https://community.antifilter.download/list/domains.lst']);
  // refs/heads/<ветка> в пути raw — jsDelivr получает просто ветку.
  const r = githubMirrors('https://raw.githubusercontent.com/o/r/refs/heads/dev/a/b.lst');
  assert.ok(r.includes('https://fastly.jsdelivr.net/gh/o/r@dev/a/b.lst'));
});

test('fetchErrorText: код сети вместо общего «fetch failed»', () => {
  const dns = Object.assign(new TypeError('fetch failed'), { cause: { code: 'ENOTFOUND' } });
  assert.equal(fetchErrorText(dns), 'адрес не найден (DNS)');
  const reset = Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNRESET' } });
  assert.equal(fetchErrorText(reset), 'ECONNRESET');
  const t = new Error('x');
  t.name = 'TimeoutError';
  assert.equal(fetchErrorText(t), 'не ответил вовремя');
});
