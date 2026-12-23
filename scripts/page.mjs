// Страница целиком, без браузера: настоящий web/app.js на срезе рынка, а подменены
// сеть, часы, поток котировок и документ. Проверяет то, чего не видно по отдельным
// функциям: порядок загрузки, зависшие запросы, перекат в 08:00 UTC, тексты на экране.
//
//   node scripts/page.mjs ИМЯ            — один случай, ответ в JSON
//   WEB_DIR=/путь/к/web node scripts/page.mjs ИМЯ — на другой версии
//
// Каждый случай — свой процесс (regress.mjs зовёт runScenario): модули страницы хранят
// состояние. Время идёт в speed раз быстрее, вместе с таймерами и пределами ожидания.

import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { gunzipSync } from 'node:zlib';
import path from 'node:path';
import { availableParallelism } from 'node:os';

const DAY = 86_400_000;
const ROOT = new URL('../', import.meta.url);
const WEB = process.env.WEB_DIR ? pathToFileURL(path.resolve(process.env.WEB_DIR) + '/') : new URL('web/', ROOT);

/** Все случаи names: { имя: ответ или { error } } — не больше процессов сразу, чем тянет машина. */
export async function runAll(names) {
  const out = {};
  const queue = [...names];
  const worker = async () => {
    for (let n = queue.shift(); n; n = queue.shift()) out[n] = await runScenario(n).catch((e) => ({ error: e.message }));
  };
  await Promise.all(Array.from({ length: Math.max(2, Math.floor(availableParallelism() / 2)) }, worker));
  return out;
}

/** Запустить случай отдельным процессом. */
export function runScenario(name) {
  return new Promise((resolve, reject) => {
    execFile(process.execPath, [fileURLToPath(import.meta.url), name], { env: process.env, maxBuffer: 1 << 26, timeout: 120_000 }, (e, out, err) => {
      const line = out.split('\n').find((l) => l.startsWith('{"ok"'));
      if (line) resolve(JSON.parse(line).value);
      else reject(new Error((err || e?.message || 'нет ответа').slice(0, 400)));
    });
  });
}

class Node {
  constructor(tag = '') {
    this.tag = tag;
    this.html = '';
    this.kids = [];
    this.parts = new Map();
    this.attrs = {};
    this.dataset = {};
    this.style = {};
    this.on = {};
    this.value = '';
    this.hidden = false;
  }
  get textContent() {
    return this.kids.length ? this.kids.map((k) => k.textContent).join(' ') : this.html.replace(/<[^>]+>/g, ' ');
  }
  set textContent(v) {
    this.innerHTML = String(v);
  }
  get innerHTML() {
    return this.html;
  }
  set innerHTML(v) {
    this.html = String(v);
    this.kids = [];
  }
  append(...k) {
    this.kids.push(...k);
  }
  querySelector(sel) {
    if (!this.parts.has(sel)) this.parts.set(sel, new Node(sel));
    return this.parts.get(sel);
  }
  querySelectorAll() {
    return [];
  }
  get parentElement() {
    return (this.up ??= new Node());
  }
  setAttribute(k, v) {
    this.attrs[k] = v;
  }
  hasAttribute() {
    return false;
  }
  addEventListener(name, fn) {
    this.on[name] = fn;
  }
}

export const snapshot = () => JSON.parse(gunzipSync(readFileSync(new URL('docs/snapshot-2026-12-23.json.gz', ROOT))).toString());

const json = (body) => ({ ok: true, status: 200, json: async () => body, text: async () => JSON.stringify(body) });
const curve = (snap, daysAgo) => ({ date: new Date(snap.now - daysAgo * DAY).toISOString().slice(0, 10), tenors: { '3 Mo': { days: 91, rate: 0.0445 }, '6 Mo': { days: 182, rate: 0.0465 }, '1 Yr': { days: 365, rate: 0.0474 } }, hasStats: false });
const NEVER = Symbol('висит');
const DOWN = Symbol('не отвечает');

/**
 * Открыть страницу. net(url) — ответ вместо обычного: тело, NEVER, DOWN; undefined —
 * обычный. skewMs — на сколько часы компьютера спешат против биржи.
 */
async function open({ snap = snapshot(), prefs = {}, net = () => undefined, at = 0, speed = process.env.CI ? 4 : 10, skewMs = 0, ls = {} } = {}) {
  const Real = Date;
  const t0 = Real.now();
  let shift = 0;
  const exchange = () => snap.now + at + (Real.now() - t0) * speed + shift;
  const now = () => Math.round(exchange() + skewMs);
  globalThis.Date = class extends Real {
    constructor(...a) {
      super(...(a.length ? a : [now()]));
    }
    static now() {
      return now();
    }
  };
  const { setTimeout: later, setInterval: every } = globalThis;
  globalThis.setTimeout = (fn, ms = 0, ...a) => later(fn, ms / speed, ...a);
  globalThis.setInterval = (fn, ms = 0, ...a) => every(fn, Math.max(1, ms / speed), ...a);
  AbortSignal.timeout = (ms) => {
    const c = new AbortController();
    later(() => c.abort(new Error('истёк предел ожидания')), ms / speed);
    return c.signal;
  };
  const store = new Map(Object.entries({ 'dual-assets-radar-ui': JSON.stringify(prefs), ...ls }));
  globalThis.localStorage = { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, String(v)) };
  const ids = new Map();
  const $ = (id) => {
    if (!ids.has(id)) ids.set(id, new Node(id));
    return ids.get(id);
  };
  globalThis.document = { getElementById: $, querySelector: () => null, querySelectorAll: () => [], createElementNS: (_, n) => new Node(n), body: new Node('body'), documentElement: new Node('html') };
  globalThis.window = { __theme: { remember: () => false }, innerWidth: 1440, innerHeight: 900 };
  globalThis.location = { hash: '' };
  globalThis.addEventListener = () => {};
  const problems = [];
  console.error = (...a) => problems.push(a.map((x) => x?.message ?? x).join(' '));

  const market = { snap };
  const live = (q, life = 50_000) => {
    const f = (l) => (l || []).map((x) => ({ ...x, expiredAt: String(Math.round(exchange() + (market.expired?.has(x) ? -5_000 : life))) }));
    return { ...q, buyLowPrice: f(q.buyLowPrice), sellHighPrice: f(q.sellHighPrice) };
  };
  const answer = (u) => {
    const url = new URL(u);
    const q = url.searchParams;
    const S = market.snap;
    const bybit = (result) => ({ retCode: 0, result, time: Math.round(exchange()) });
    if (url.host === 'raw.githubusercontent.com') return url.pathname.endsWith('treasury.json') ? curve(S, 1) : DOWN;
    if (url.host === 'markets.newyorkfed.org') return { refRates: [{ effectiveDate: new Real(S.now - DAY).toISOString().slice(0, 10), percentRate: 4.17 }] };
    if (url.pathname.endsWith('/advance/product')) return bybit({ list: S.products });
    if (url.pathname.endsWith('/product-extra-info')) return bybit({ list: S.quotes[q.get('productId')] ? [live(S.quotes[q.get('productId')])] : [] });
    if (url.pathname.endsWith('/tickers')) return bybit({ list: q.get('category') === 'option' ? S.options : [{ lastPrice: String(S.spot) }] });
    if (url.pathname.endsWith('/earn/product')) return bybit({ list: [{ estimateApr: q.get('coin') === 'BTC' ? '0.1%' : '1.64%', tierAprDetails: [] }] });
    if (url.pathname.endsWith('/kline')) {
      const end = Number(q.get('end') ?? Infinity);
      return bybit({ list: S.klines[q.get('interval')].series.filter((r) => r[0] <= end).slice(-1000).reverse().map((r) => [String(r[0]), '0', '0', '0', String(r[1])]) });
    }
    return DOWN;
  };
  const hits = {};
  globalThis.fetch = (u, { signal } = {}) =>
    new Promise((resolve, reject) => {
      const url = String(u);
      const name = new URL(url).pathname.split('/').pop() + (url.includes('category=option') ? ':опционы' : '');
      hits[name] = (hits[name] ?? 0) + 1;
      signal?.addEventListener('abort', () => reject(signal.reason));
      const own = net(url, market);
      const body = own === undefined ? answer(url) : own;
      if (body === NEVER) return;
      later(() => (body === DOWN ? reject(new Error('обрыв')) : resolve(json(body))), 2);
    });
  // Поток: полный снимок котировок раз в секунду, цена — дважды в секунду.
  globalThis.WebSocket = class {
    constructor(url) {
      later(() => this.onopen?.({}), 2);
      this.readyState = 1;
      this.offers = url.endsWith('/fp');
    }
    send(m) {
      if (JSON.parse(m).op !== 'subscribe') return;
      every(() => {
        const wire = (l) => (l || []).map((x) => ({ s: x.selectPrice, a: x.apyE8, m: x.maxInvestmentAmount, x: x.expiredAt }));
        const data = this.offers
          ? { topic: 'earn.dualassets.offers', data: Object.entries(market.snap.quotes).map(([id, z]) => ({ p: id, b: wire(live(z).buyLowPrice), s: wire(live(z).sellHighPrice) })) }
          : { data: { lastPrice: String(market.snap.spot) } };
        this.onmessage?.({ data: JSON.stringify(data) });
      }, 1000 / speed);
    }
    close() {}
  };

  await import(new URL('app.js', WEB));
  const text = (id) => $(id).textContent.replace(/[\s\u00a0]+/g, ' ').trim();
  const sleep = (ms) => new Promise((r) => later(r, ms / speed));
  /** Ждать, пока условие не выполнится, не дольше ms времени страницы. */
  const until = async (fn, ms = 60_000) => {
    // Медленной машине — запас по настоящему времени: здесь важно «дождались или нет».
    const stop = Real.now() + Math.max(ms / speed, 10_000);
    while (!fn() && Real.now() < stop) await new Promise((r) => later(r, 20));
    return Boolean(fn());
  };
  return {
    $, text, sleep, until, hits, market, problems, store,
    hero: () => ({ status: text('d-status'), big: text('d-big'), todo: text('d-todo'), act: text('d-act'), cap: text('d-cap') }),
    settled: () => until(() => text('d-status') && !/Загружа/.test(text('d-status'))),
    set: (id, value) => $(id).oninput({ target: { value } }),
    jump: (ms) => (shift += ms),
    elapsed: () => exchange() - snap.now - at,
  };
}

/** Поток, в котором у части оферт ставка истекла: pick(оферта, номер) — какие. */
async function expired(pick) {
  const p = await open();
  await p.settled();
  await p.sleep(2_500);
  let k = 0;
  const S = p.market.snap;
  p.market.expired = new Set();
  for (const x of S.products.filter((y) => !y.isVipProduct)) for (const l of S.quotes[x.productId].buyLowPrice) if (pick(x, l, k++)) p.market.expired.add(l);
  const want = () => /устарели/.test(p.text('ws-text'));
  await p.until(want, 8_000);
  return { stream: p.text('ws-text') };
}

const no = (part, what = DOWN) => (u) => (u.includes(part) ? what : undefined);
const noOptions = (u) => (u.includes('category=option') ? { retCode: 0, result: { list: [] } } : undefined);
const SELL = { task: 'sell', convPrice: '60000', convQty: '0.1', convWasDual: false, open: { sells: true } };

export const SCENARIOS = {
  /** Файл ставки открылся, но ему 12 дней: очередь доходит до SOFR, повтор — через минуты. */
  async 'старый файл ставки'() {
    const snap = snapshot();
    const p = await open({ snap, net: (u) => (u.includes('treasury.json') ? curve(snap, 12) : undefined) });
    await p.until(() => p.hits['1.json'] > 0, 5_000);
    await p.settled();
    await p.sleep(3_000);
    const first = { ...p.hero(), fact: p.text('facts').slice(0, 90) };
    await p.until(() => p.hits['treasury.json'] > 1, 90_000);
    return { ...first, sofr: p.hits['1.json'] ?? 0, file: p.hits['treasury.json'] };
  },
  /** Ни файла, ни SOFR: остаётся депозит Bybit, «взять» по нему не советуется. */
  async 'только депозит'() {
    const p = await open({ net: (u) => (u.includes('treasury.json') || u.includes('newyorkfed') ? DOWN : undefined) });
    await p.settled();
    await p.sleep(3_000);
    return p.hero();
  },
  async 'опционы пустые'() {
    const p = await open({ net: noOptions, prefs: { task: 'buy' } });
    await p.settled();
    await p.sleep(3_000);
    return { ...p.hero(), task: p.text('task-body') };
  },
  async 'продать, опционы пустые'() {
    const p = await open({ net: noOptions, prefs: SELL });
    await p.settled();
    await p.sleep(3_000);
    return { ...p.hero(), task: p.text('task-body') };
  },
  /** Висит один источник: страница обязана решить без него. */
  async 'висит ставка'() {
    const p = await open({ net: no('treasury.json', NEVER) });
    const ok = await p.until(() => /Держать|Взять/.test(p.text('d-todo')), 25_000);
    return { ok, after: p.elapsed(), ...p.hero() };
  },
  async 'висит лестница'() {
    const snap = snapshot();
    const id = snap.products[3].productId;
    const p = await open({ snap, net: no(`productId=${id}`, NEVER) });
    const ok = await p.until(() => /Держать|Взять/.test(p.text('d-todo')), 25_000);
    return { ok, after: p.elapsed(), ...p.hero() };
  },
  async 'висят опционы'() {
    const p = await open({ net: no('category=option', NEVER) });
    const ok = await p.until(() => p.text('d-status') === 'Совета сейчас нет', 25_000);
    return { ok, after: p.elapsed(), ...p.hero() };
  },
  async 'продать без истории'() {
    const p = await open({ net: no('/kline'), prefs: SELL });
    await p.settled();
    await p.until(() => /История цен не загрузилась|0 мин/.test(p.text('task-body')), 10_000);
    await p.sleep(1_500);
    return { task: p.text('task-body'), table: p.$('sell-table').querySelector('tbody').textContent.slice(0, 400) };
  },
  /** Полная таблица Sell High: у оферт с расчётом позже горизонта ожидания нет. */
  async 'ожидание у длинных сроков'() {
    const p = await open({ prefs: { ...SELL, cols: { sell: true }, expanded: { sell: true } } });
    await p.settled();
    await p.until(() => /Выход|Без убытка/.test(p.text('task-body')), 20_000);
    await p.sleep(2_000);
    const head = p.$('sell-table').querySelector('thead').innerHTML.split('<th>').slice(1).map((x) => x.replace(/<.*/s, ''));
    const k = head.findIndex((h) => h.startsWith('Ждать'));
    const rows = p.$('sell-table').querySelector('tbody').innerHTML.split('<tr').slice(1).map((r) => r.split('<td').slice(1).map((c) => c.replace(/^[^>]*>/, '').replace(/<[^>]+>/g, '').replace(/\u00a0/g, ' ')));
    const far = rows.filter((r) => /^(92|183)d/.test(r[0]));
    return { zero: rows.filter((r) => r[k] === '0 мин').length, far: far.length, dash: far.filter((r) => r[k] === '—').length, rows: rows.length };
  },
  /** «К держать BTC» до и после ввода цены покупки — одна величина. */
  async 'продать: до и после цены'() {
    const p = await open({ prefs: { ...SELL, convPrice: '', open: { sells: true }, expanded: { sell: true } } });
    await p.settled();
    await p.until(() => /<table/.test(p.$('task-body').innerHTML), 20_000);
    await p.sleep(2_000);
    const cells = (html, name) => {
      const head = [...html.matchAll(/<th>(.*?)<\/th>/g)].map((m) => m[1]);
      const k = head.findIndex((h) => h.startsWith(name));
      return Object.fromEntries(html.split('<tr ').slice(1).map((r) => r.split('<td').slice(1).map((c) => c.replace(/^[^>]*>/, '').replace(/<[^>]+>/g, '').replace(/[\s\u00a0]+/g, ' ').trim())).map((r) => [r[0], r[k]]));
    };
    const before = cells(p.$('task-body').innerHTML, 'К «держать');
    p.set('conv-price', '47000');
    await p.until(() => /Выход без убытка/.test(p.text('task-body')), 20_000);
    await p.sleep(2_000);
    const t = p.$('sell-table');
    const html = `${t.querySelector('thead').innerHTML}${t.querySelector('tbody').innerHTML}`.replace(/<tr class/g, '<tr  class');
    const head = [...html.matchAll(/<th>(.*?)<\/th>/g)].map((m) => m[1]);
    const k = head.findIndex((h) => h.startsWith('К «держать'));
    const after = {};
    for (const r of html.split('<tr  class').slice(1)) {
      const c = r.split('<td').slice(1).map((x) => x.replace(/^[^>]*>/, '').replace(/<[^>]+>/g, '').replace(/[\s\u00a0]+/g, ' ').trim());
      after[`${c[0]} ${c[1]}`] = c[k];
    }
    return { before, after };
  },
  /** Перекат: в последнюю минуту окна открытых продуктов нет, график ждёт свой срок. */
  async 'график после 08:00'() {
    const snap = snapshot();
    const short = snap.products.find((x) => x.duration === '1d' && !x.isVipProduct);
    const end = Number(short.subscribeEndAt);
    const p = await open({ snap, at: end - 100_000 - snap.now, prefs: { open: { charts: true } } });
    await p.settled();
    document.body.on.click({ target: { closest: (s) => (s === '[data-product]' ? { dataset: { product: short.productId } } : null) } });
    const title = () => /(\d+ (?:дней|день|дня|часов))(?: · VIP)?$/.exec(p.text('ladder'))?.[1] ?? p.text('ladder');
    await p.until(() => title() === '1 день', 10_000);
    const before = title();
    p.jump(50_000);
    await p.sleep(5_000);
    const closing = title();
    // Новые продукты: сначала выходит только 64d, через полминуты — остальные.
    const move = (x) => {
      const rolling = Number.parseInt(x.duration, 10) <= 5 || x.duration.endsWith('h');
      const add = (key) => String(Number(x[key]) + DAY);
      return { ...x, productId: `9${x.productId}`, subscribeStartAt: add('subscribeStartAt'), subscribeEndAt: add('subscribeEndAt'), ...(rolling ? { settlementTime: add('settlementTime'), expectReceiveAt: add('expectReceiveAt') } : { duration: `${Number.parseInt(x.duration, 10) - 1}d` }) };
    };
    const next = snap.products.map(move);
    const quotes = Object.fromEntries(Object.entries(snap.quotes).map(([id, q]) => [`9${id}`, { ...q, productId: `9${id}` }]));
    p.market.snap = { ...snap, products: next.filter((x) => x.duration === '63d'), quotes };
    p.jump(Math.max(0, 55_000 - 5_000));
    await p.until(() => title() === '63 дня', 40_000);
    const gap = title();
    p.market.snap = { ...snap, products: next, quotes };
    await p.until(() => title() === '1 день', 120_000);
    return { before, closing, gap, after: title() };
  },
  /** Пятница: галочка VIP действует на один день, настройка остаётся. */
  async 'VIP в пятницу'() {
    const snap = snapshot();
    const at = Date.UTC(2026, 11, 25, 6) - snap.now;
    const shift = (x) => ({ ...x, ...Object.fromEntries(['subscribeStartAt', 'subscribeEndAt', 'settlementTime', 'expectReceiveAt'].map((k) => [k, String(Number(x[k]) + 2 * DAY)])) });
    const p = await open({ snap: { ...snap, products: snap.products.map(shift) }, at, prefs: { vip: true } });
    await p.sleep(2_000);
    p.$('vip').onchange({ target: { checked: false } });
    await p.sleep(2_000);
    const off = p.$('vip').checked;
    p.jump(DAY);
    await p.sleep(2_000);
    return { off, saved: JSON.parse(p.store.get('dual-assets-radar-ui')).vip, saturday: p.$('vip').checked };
  },
  async 'часы спешат'() {
    const p = await open({ skewMs: 90_000, prefs: { open: { diag: true } } });
    await p.settled();
    await p.sleep(5_000);
    return { ...p.hero(), stream: p.text('ws-text'), diag: p.text('diag') };
  },
  'устарела одна': () => expired((x, l, k) => k === 0),
  'устарела советуемая': () => expired((x, l) => x.duration === '36d' && Number(l.selectPrice) === 32000),
  'устарела десятая часть': () => expired((x, l, k) => k % 4 === 0),
  async 'примечание стратегии'() {
    const p = await open({ prefs: { mode: 'strategy', open: { fronts: true } } });
    await p.settled();
    await p.until(() => p.text('strategy-note').length > 20, 20_000);
    return { note: p.text('strategy-note') };
  },
  /** Шапка: окно оферты, о которой решение, а не 8-часового продукта. */
  async 'окно подписки'() {
    const p = await open();
    await p.settled();
    await p.sleep(1_500);
    return { ...p.hero(), closes: p.text('closes'), title: (p.$('closes').title ?? '').replace(/\u00a0/g, ' ') };
  },
};

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const fn = SCENARIOS[process.argv[2]];
  if (!fn) {
    console.log(`Случаи: ${Object.keys(SCENARIOS).join(' · ')}`);
    process.exit(1);
  }
  const value = await fn();
  process.stdout.write(`${JSON.stringify({ ok: true, value })}\n`, () => process.exit(0));
}
