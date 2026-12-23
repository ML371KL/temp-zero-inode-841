// Регрессии правок 24.12.2026: на версии e849a5a падают все, кроме замера скорости и «0 мин»;
// разделы «Доработка 1» — на версии df16f05, «Доработка 2» — на b94172f. Страница целиком — page.mjs.
//
//   node scripts/regress.mjs                     — на этой версии
//   WEB_DIR=/путь/к/старому/web node scripts/regress.mjs — на другой
//
// Срез рынка — docs/snapshot-2026-12-23.json.gz (23.12.2026, 17:00 UTC, BTC 46 762).
// Эталоны посчитаны здесь своим кодом: своя функция распределения, свой Блэк-76,
// своя улыбка, свой перебор. Модули панели — только то, что проверяется.

import { readFileSync, readdirSync, existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { runAll } from './page.mjs';

const ROOT = new URL('../', import.meta.url);
const WEB = process.env.WEB_DIR ? pathToFileURL(path.resolve(process.env.WEB_DIR) + '/') : new URL('web/', ROOT);
const load = async (name) => (existsSync(new URL(name, WEB)) ? import(new URL(name, WEB)) : {});
const [M, S, Q, Fr, P, R, T, V, A] = await Promise.all(['model.js', 'surface.js', 'quant.js', 'frame.js', 'pay.js', 'rates.js', 'terms.js', 'view.js', 'archive.js'].map(load));

const DAY = 86_400_000;
const pc = (x, d = 2) => (x == null || !Number.isFinite(x) ? String(x) : `${(x * 100).toFixed(d)}%`);

// ───────────────────────────────────────────── свои формулы

/** Функция распределения: ряд Тейлора в центре, цепная дробь в хвосте. */
function cdf(x) {
  const z = Math.abs(x);
  const phi = Math.exp((-z * z) / 2) / Math.sqrt(2 * Math.PI);
  let up;
  if (z < 3) {
    let term = z;
    let sum = z;
    for (let k = 1; k < 80; k++) sum += (term *= (z * z) / (2 * k + 1));
    up = 0.5 - phi * sum;
  } else {
    let f = 0;
    for (let k = 60; k > 0; k--) f = k / (z + f);
    up = phi / (z + f);
  }
  return x > 0 ? 1 - up : up;
}
function put(F, K, s, T_) {
  const v = s * Math.sqrt(T_);
  const d = Math.log(F / K) / v + v / 2;
  return K * cdf(v - d) - F * cdf(-d);
}
const call = (F, K, s, T_) => put(F, K, s, T_) + F - K;
const teff = (days) => (days - (2 / 3) * (30 / 1440)) / 365;

/** Своя улыбка: экспирации из тикеров, IV линейно по ln(K/F), между датами — по σ²T. */
function market(snap) {
  const mon = 'JANFEBMARAPRMAYJUNJULAUGSEPOCTNOVDEC';
  const by = new Map();
  let index = 0;
  for (const t of snap.options) {
    const [, d, k] = t.symbol.split('-');
    const m = /^(\d+)([A-Z]{3})(\d\d)$/.exec(d);
    const e = Date.UTC(2000 + +m[3], mon.indexOf(m[2]) / 3, +m[1], 8);
    if (!(+t.markIv > 0) || e <= snap.now) continue;
    index ||= +t.indexPrice;
    if (!by.has(e)) by.set(e, { T: (e - snap.now) / DAY / 365, iv: new Map() });
    const x = by.get(e);
    x.F = +t.underlyingPrice;
    x.iv.set(+k, [...(x.iv.get(+k) ?? []), +t.markIv]);
  }
  const ex = [...by.values()].sort((a, b) => a.T - b.T);
  for (const e of ex) e.pts = [...e.iv].map(([K, l]) => [Math.log(K / e.F), l.reduce((a, b) => a + b) / l.length]).sort((a, b) => a[0] - b[0]);
  const line = (pts, x) => {
    if (x <= pts[0][0]) return pts[0][1];
    for (let j = 1; j < pts.length; j++) if (x <= pts[j][0]) return pts[j - 1][1] + ((x - pts[j - 1][0]) / (pts[j][0] - pts[j - 1][0])) * (pts[j][1] - pts[j - 1][1]);
    return pts[pts.length - 1][1];
  };
  const mix = (T_, f) => {
    if (T_ <= ex[0].T) return f(ex[0], null, 0);
    for (let j = 1; j < ex.length; j++) if (T_ <= ex[j].T) return f(ex[j - 1], ex[j], (T_ - ex[j - 1].T) / (ex[j].T - ex[j - 1].T));
    return f(ex[ex.length - 1], null, 0);
  };
  const vol = (K, T_) => mix(T_, (a, b, u) => {
    const s = (e) => line(e.pts, Math.log(K / e.F));
    return b ? Math.sqrt(((1 - u) * s(a) ** 2 * a.T + u * s(b) ** 2 * b.T) / T_) : s(a);
  });
  const fwd = (T_) => snap.spot * Math.exp(T_ * mix(T_, (a, b, u) => {
    const r = (e) => Math.log(e.F / index) / e.T;
    return b ? (1 - u) * r(a) + u * r(b) : r(a);
  }));
  return { vol, fwd };
}

const snapshot = () => {
  const snap = JSON.parse(gunzipSync(readFileSync(new URL('docs/snapshot-2026-12-23.json.gz', ROOT))).toString());
  for (const q of Object.values(snap.quotes)) for (const l of [...(q.buyLowPrice || []), ...(q.sellHighPrice || [])]) l.expiredAt = String(snap.now + DAY);
  return snap;
};

/** Кадр панели на срезе — до конца всех фоновых задач. */
function frame(snap, { ui = {}, basis = null, riskFree = 0.0445, history, ...rest } = {}) {
  const inp = {
    products: snap.products, quotes: new Map(Object.entries(snap.quotes)), now: snap.now, spot: snap.spot,
    surface: S.buildSurface(snap.options, snap.now), optionsAt: snap.now,
    history: history === undefined ? new M.History(snap.klines) : history,
    riskFree, riskFreeBtc: 0.001, stats: null, basis,
    ui: { vip: false, amount: 10000, bad: '', maxP: 0.15, measure: 'max', mode: 'strategy', horizon: '90', cagr: '', terms: [], durations: [], convQty: '0.1', ...ui },
    ...rest,
  };
  const fs = Fr.createFrameState();
  let f = Fr.computeFrame(fs, inp);
  for (let k = 0; k < 5 && (fs.job || !f.ready); k++) {
    while (fs.job) Fr.runPathSlice(fs, 1e9);
    f = Fr.computeFrame(fs, inp);
  }
  return f;
}

export async function run({ ok, section }) {
  const snap = snapshot();
  const mkt = market(snap);
  const test = async (name, fn) => {
    try {
      const res = await fn();
      ok(name, Array.isArray(res) ? res[0] : res, Array.isArray(res) ? res[1] : '');
    } catch (e) {
      ok(name, false, `ошибка: ${e.message}`);
    }
  };
  const f = frame(snap);

  section('Правки 24.12.2026 — ставка T-bill');
  await test('без единого источника ставка неизвестна, а не ноль', () => R.pickRate({ horizonDays: 90, now: snap.now }) === null);
  const curve = (date) => ({ date, tenors: { '3 Mo': { days: 91, rate: 0.0445 }, '6 Mo': { days: 182, rate: 0.0465 }, '1 Yr': { days: 365, rate: 0.0474 } } });
  await test('очередь: файл → браузер (до 10 дней) → SOFR → депозит', () => {
    const now = Date.UTC(2026, 11, 23, 18);
    const all = { file: curve('2026-12-22'), cached: curve('2026-12-21'), sofr: { rate: 0.042 }, deposit: 0.0164, horizonDays: 90, now };
    const a = R.pickRate(all);
    const b = R.pickRate({ ...all, file: null });
    const c = R.pickRate({ ...all, file: curve('2026-12-10'), cached: curve('2026-12-11') });
    const d = R.pickRate({ ...all, file: null, cached: null, sofr: null });
    return [a.source === 'file' && !a.warn && a.rate === 0.0445 && b.source === 'cached' && b.warn && c.source === 'sofr' && c.warn && d.source === 'deposit' && d.warn, [a, b, c, d].map((x) => x.source).join(' → ')];
  });
  await test('данные старше 7 дней — предупреждение рядом с числом', () => {
    const at = (d) => R.pickRate({ file: curve(d), horizonDays: 180, now: Date.UTC(2026, 11, 23, 18) });
    return at('2026-12-15').warn.includes('15.12.2026') && at('2026-12-16').warn === '' && at('2026-12-16').rate === 0.0465;
  });
  await test('кадр без ставки не советует ничего', () => {
    const g = frame(snap, { riskFree: null });
    return [g.decision.state === 'wait' && !g.best.length && Object.values(g.anchors).every((a) => !a) && !g.strategy?.rows.length, g.decision.reason];
  });
  if (!process.env.WEB_DIR) {
    const { update } = await import('./treasury.mjs');
    const csv = (rows) => `Date,"1 Mo","3 Mo","6 Mo","1 Yr"\n${rows.join('\n')}\n`;
    const dir = mkdtempSync(path.join(tmpdir(), 'tb-'));
    const net = (map) => async (u) => {
      const y = /csv\/(\d+)\//.exec(u)[1];
      const body = map[y];
      return body === undefined ? { status: 404, ok: false, text: async () => '' } : { status: 200, ok: true, text: async () => body };
    };
    const read = () => JSON.parse(readFileSync(path.join(dir, 'treasury.json'), 'utf8'));
    await test('задание GitHub: 1 января файл нового года отвечает 404 — берётся прошлогодний', async () => {
      const r = await update(dir, { now: Date.UTC(2027, 0, 1, 21, 35), load: net({ 2026: csv(['12/30/2026,4.3,4.4,4.6,4.7', '12/31/2026,4.31,4.45,4.65,4.74']) }) });
      return [r.ok && read().date === '2026-12-31' && Math.abs(read().tenors['3 Mo'].rate - 0.0445) < 1e-12, read().date];
    });
    await test('пустой ответ, страница ошибки и выходной ничего не портят', async () => {
      const before = readFileSync(path.join(dir, 'treasury.json'), 'utf8');
      writeFileSync(path.join(dir, 'чужой.txt'), 'x');
      const a = await update(dir, { now: Date.UTC(2027, 0, 2, 21, 35), load: net({ 2027: 'Date\n', 2026: '<html>' }) });
      const b = await update(dir, { now: Date.UTC(2027, 0, 3, 21, 35), load: async () => { throw new Error('сеть'); } });
      return a.ok && b.ok && !a.changed && !b.changed && readFileSync(path.join(dir, 'treasury.json'), 'utf8') === before && existsSync(path.join(dir, 'чужой.txt'));
    });
    await test('данных нет дольше недели — задание кончается ошибкой, файл цел', async () => {
      const r = await update(dir, { now: Date.UTC(2027, 0, 12, 21, 35), load: net({}) });
      return !r.ok && read().date === '2026-12-31';
    });
    rmSync(dir, { recursive: true });
  }

  section('Потеря в худших 5 % — по всей улыбке');
  await test('Buy Low и Sell High против перебора границы (Рокафеллар — Урясев)', () => {
    let worst = 0;
    let n = 0;
    for (const r of [...f.buy, ...f.sell]) {
      const T_ = r.timing.tauDays / 365;
      const F = mkt.fwd(T_);
      const down = r.direction === 'BuyLow';
      let best = Infinity;
      for (let k = 0; k <= 1500; k++) {
        const c = down ? r.strike * (0.15 + (0.85 * k) / 1500) : r.strike * (1 + (3 * k) / 1500);
        best = Math.min(best, Math.abs(r.strike - c) + (down ? put : call)(F, c, mkt.vol(c, T_), teff(r.timing.tauDays)) / 0.05);
      }
      worst = Math.max(worst, Math.abs(best / (down ? r.strike : snap.spot) - r.lossRN.stress));
      n++;
    }
    return [n > 300 && worst < 0.003, `строк ${n}, расхождение до ${(worst * 100).toFixed(2)} п.п.`];
  });
  await test('64d 41 000: 51,6 %, а не 37,4 %', () => {
    const r = f.buy.find((x) => x.duration === '64d' && x.strike === 41000);
    return [Math.abs(r.lossRN.stress - 0.516) < 0.003, pc(r.lossRN.stress)];
  });

  section('Историческая выборка — по цене пута у денег');
  await test('пут «на деньгах» по выборке стоит как на рынке', () => {
    const h = new M.History(snap.klines);
    const seen = new Set();
    let worst = 0;
    for (const r of f.buy) {
      if (seen.has(r.duration)) continue;
      seen.add(r.duration);
      const T_ = r.timing.tauDays / 365;
      const F = mkt.fwd(T_);
      const g = F / snap.spot;
      const sample = h.scaled(r.timing.tauDays, r.sigmaAtm, r.Teff, g);
      let p = 0;
      let m = 0;
      for (const x of sample) {
        m += Math.exp(x);
        p += Math.max(0, g - Math.exp(x));
      }
      const want = put(F, F, mkt.vol(F, T_), teff(r.timing.tauDays)) / F;
      worst = Math.max(worst, Math.abs(p / sample.length / g / want - 1), Math.abs(m / sample.length / g - 1));
    }
    return [worst < 1e-6, `сроков ${seen.size}, наибольшее расхождение ${(worst * 100).toExponential(1)} %`];
  });
  await test('«лучшее матожидание» — не суточная оферта у самой цены', () => {
    const a = f.anchors.expected.row;
    return [a.duration === '36d' && a.strike === 32000, `${a.duration} ${a.strike}: ${pc(f.anchors.expected.value, 1)}`];
  });

  section('Траектории стратегии — по всей улыбке');
  await test('один расчёт внутри горизонта: «закончить в BTC» = P за сделку, без сдвига', () => {
    // Своя вероятность: разность цен пута по страйку на улыбке, сглаженной
    // квадратичной регрессией по десяти ближайшим узлам.
    let worst = 0;
    let n = 0;
    for (const r of f.buy.filter((x) => x.duration === '64d')) {
      const T_ = r.timing.tauDays / 365;
      const F = mkt.fwd(T_);
      const Te = teff(r.timing.tauDays);
      const prob = (K) => {
        const xs = Array.from({ length: 15 }, (_, j) => Math.log(K / F) + (j - 7) * 0.012);
        let s2 = 0, s4 = 0, y0 = 0, y1 = 0, y2 = 0;
        for (const x of xs) { const u = x - xs[7]; const y = mkt.vol(F * Math.exp(x), T_); s2 += u * u; s4 += u ** 4; y0 += y; y1 += y * u; y2 += y * u * u; }
        const k = y1 / s2;
        const s = mkt.vol(K, T_);
        const px = (dx) => put(F, K * Math.exp(dx), s + k * dx, Te);
        return (px(1e-3) - px(-1e-3)) / (K * (Math.exp(1e-3) - Math.exp(-1e-3)));
      };
      const want = prob(r.strike);
      worst = Math.max(worst, Math.abs(want - r.stratRisk));
      n++;
    }
    return [n > 15 && worst < 0.007, `строк ${n}, расхождение до ${(worst * 100).toFixed(2)} п.п.`];
  });
  await test('геометрический рост BTC в траекториях равен предпосылке', () => {
    const g = frame(snap, { ui: { cagr: '10' } });
    return [Math.abs(g.strategy.btcAnnualGeo - 0.1) < 1e-9 && g.strategy.scenario.scenarioVol > 0.7, `${pc(g.strategy.btcAnnualGeo)}, разброс ${pc(g.strategy.scenario.scenarioVol, 1)}`];
  });
  await test('при росте 10 % лучше USDT нет ни одной оферты (прежде 19–37)', () => {
    const g = frame(snap, { ui: { cagr: '10', amount: '' } });
    const n = g.buy.filter((r) => r.stratGeo > g.strategy.usdtGeo).length;
    return [n === 0, `${n}`];
  });
  await test('кусок фоновой работы на 365 днях — не длиннее 50 мс', () => {
    const inp = {
      products: snap.products, quotes: new Map(Object.entries(snap.quotes)), now: snap.now, spot: snap.spot, surface: S.buildSurface(snap.options, snap.now), optionsAt: snap.now,
      history: new M.History(snap.klines), riskFree: 0.0474, riskFreeBtc: 0.001, stats: null, basis: 60000,
      ui: { vip: true, amount: 10000, maxP: 0.15, measure: 'max', mode: 'strategy', horizon: '365', cagr: '', terms: [], durations: [], convQty: '0.1' },
    };
    const fs = Fr.createFrameState();
    let top = 0;
    let first = 0;
    for (let k = 0; k < 4; k++) {
      const t0 = performance.now();
      Fr.computeFrame(fs, inp);
      if (k) first = Math.max(first, performance.now() - t0);
      while (fs.job) {
        const t = performance.now();
        Fr.runPathSlice(fs);
        top = Math.max(top, performance.now() - t);
      }
    }
    // На раннере GitHub процессор в разы медленнее, поэтому там порог шире.
    return [top < (process.env.CI ? 200 : 50), `кусок до ${top.toFixed(0)} мс, кадр до ${first.toFixed(0)} мс`];
  });

  section('Следующие циклы — на свой срок');
  await test('ставка следующего цикла не зависит от того, сколько осталось до расчёта', () => {
    // Bybit держит одну волатильность оферты 50 % при рынке 60 %; за три часа до
    // закрытия окна лестница показывает другую ставку, а цикл тот же.
    const flat = { expiries: [1, 40].map((d) => ({ expiry: d * DAY, forward: 100, T: d / 365, smile: [-1, -0.2, -0.1, 0, 0.1, 0.2, 1].map((x) => ({ x, iv: 0.6 })) })), index: 100, now: 0, builtAt: 0 };
    const gains = [1.125, 1.95].map((tau) => {
      const df = Math.exp((-0.04 * (tau + 20 / 1440)) / 365);
      const rows = [94, 96, 98].map((K) => ({ productId: 'a', direction: 'BuyLow', strike: K, offerVol: 0.5, sigmaAtm: 0.6, apy: (1 / (df - put(100, K, 0.5, teff(tau)) / K) - 1) * 365, timing: { tauDays: tau } }));
      const L = M.laddersFrom(rows, 100, { surface: flat, riskFree: 0.04, riskFreeBtc: 0 }).get('a|BuyLow');
      return L.cycleGain ? [...L.cycleGain(2, 1)] : [...L.apy].map((a) => a / 365);
    });
    const want = [94, 96, 98].map((K) => 1 / (Math.exp((-0.04 * (2 + 20 / 1440)) / 365) - put(100, K, 0.5, teff(2)) / K) - 1);
    const err = Math.max(...gains.flatMap((g) => g.map((x, j) => Math.abs(x / want[j] - 1))));
    return [err < 1e-6, `расхождение с формулой на весь цикл ${(err * 100).toFixed(4)} %`];
  });

  section('Рост BTC');
  await test('по умолчанию прогноза нет: средняя цена на траекториях равна форварду', () => {
    const out = [90, 180, 365].map((H) => {
      const g = H === 90 ? f : frame(snap, { ui: { horizon: String(H) } });
      const want = (mkt.fwd(H / 365) / snap.spot) ** (365 / H) - 1;
      return [g.scenarioInfo.cagr === null && Math.abs(g.strategy.btcAnnual - want) < 1e-9, `${H} дн.: ${pc(g.strategy.btcAnnual)}`];
    });
    return [out.every((x) => x[0]), out.map((x) => x[1]).join(', ')];
  });
  await test('граница «лучше USDT» подтверждается расчётом на другом росте', () => {
    const g10 = frame(snap, { ui: { cagr: '10', amount: '' } });
    const r = [...g10.strategy.near, ...g10.strategy.rows].find((x) => Number.isFinite(x.growth?.usdtFrom));
    const at = (g) => frame(snap, { ui: { cagr: String((g * 100).toFixed(4)), amount: '' } }).buy.find((x) => x.productId === r.productId && x.strike === r.strike);
    const g0 = r.growth.usdtFrom;
    // Граница не зависит от того, с какой предпосылки её искали.
    const free = frame(snap, { ui: { amount: '' } });
    const same = [...free.strategy.near, ...free.strategy.rows].filter((x) => x.growth && !Number.isFinite(x.growth.usdtFrom));
    const usdt = f.strategy.usdtGeo;
    return [at(g0 + 0.02).stratGeo > usdt && at(g0 - 0.02).stratGeo < usdt && same.every((x) => frame(snap, { ui: { cagr: '100', amount: '' } }).buy.find((y) => y.productId === x.productId && y.strike === x.strike).stratGeo < usdt), `${r.duration} ${r.strike}: от ${pc(g0, 1)}; без такого роста ${same.length}`];
  });
  await test('смесь BTC и USDT с той же потерей в худших 5 % — против перебора доли', () => {
    const h = new M.History(snap.klines);
    h.useScenario({ cagr: f.scenarioInfo.cagr, surface: S.buildSurface(snap.options, snap.now), spot: snap.spot, now: snap.now, id: 't' });
    const base = h.scenarioPaths(90);
    const end = Array.from({ length: base.paths }, (_, p) => base.ratio[p * base.width + base.bars]);
    const U = 1 + (0.0445 * 90) / 365;
    const m = 0.05 * end.length;
    const es = (v) => { const s = [...v].sort((a, b) => a - b); let a = 0; for (let k = 0; k < Math.floor(m); k++) a += s[k]; return (a + (m - Math.floor(m)) * s[Math.floor(m)]) / m; };
    const r = f.strategy.near[0];
    let lo = 0, hi = 1;
    for (let k = 0; k < 40; k++) { const w = (lo + hi) / 2; if (es(end.map((x) => w * x + (1 - w) * U)) - 1 < r.growth.worst) hi = w; else lo = w; }
    const geo = Math.exp(end.reduce((a, x) => a + Math.log(lo * x + (1 - lo) * U), 0) / end.length) ** (365 / 90) - 1;
    return [Math.abs(lo - r.growth.mixShare) < 1e-6 && Math.abs(geo - r.growth.mixGeo) < 1e-8, `${pc(lo, 1)} BTC → ${pc(geo)}`];
  });

  section('Пустой ответ стратегии — четыре разных случая');
  await test('ничего не лучше USDT — ответ с базами сравнения', () => {
    const s = frame(snap, { ui: { horizon: '180', vip: true }, riskFree: 0.0465 }).strategy;
    return [s.reason === 'usdt' && s.near.length === 3 && Number.isFinite(s.btcAnnual) && Math.abs((1 + s.usdtGeo) ** (180 / 365) - (1 + (0.0465 * 180) / 365)) < 1e-12, s.reason];
  });
  await test('все сроки длиннее горизонта; пропущенные названы', () => {
    const key = `s:${new Date(Number(snap.products.find((p) => p.duration === '183d').settlementTime)).toISOString().slice(0, 10)}`;
    const a = frame(snap, { ui: { terms: [key], durations: ['183d'] } }).strategy;
    return [a.reason === 'horizon' && f.strategy.skipped.map((x) => x.duration).join() === '92d,183d', `${a.reason}; ${f.strategy.skipped.map((x) => x.duration)}`];
  });
  await test('нет опционов и нет истории — не «держать USDT»', () => {
    const a = frame(snap, { surface: null });
    const b = frame(snap, { history: null });
    return [a.strategy.reason === 'options' && a.decision.state === 'wait' && !b.strategy && b.decision.state !== 'wait', `${a.strategy?.reason}, ${a.decision?.reason}`];
  });

  section('Sell High');
  await test('цена покупки 70 000: шанс выйти меньше 20 % — показаны оба набора', () => {
    const b = frame(snap, { basis: 70000 }).bestSell;
    // Единственная безубыточная — 64d 71 000: платит 5 % рыночной цены, на карточку не идёт, но названа.
    return [b.mode === 'both' && b.chance < 0.2 && b.wait.length > 0 && b.junk?.strike === 71000, `${b.mode}, шанс ${pc(b.chance, 1)}, ожидание ${b.wait?.length}`];
  });
  await test('итог — разница с удержанием в деньгах и от сегодняшней цены', () => {
    const g = frame(snap, { basis: 60000 });
    const h = frame(snap, { basis: 90000 });
    const id = (r) => `${r.productId}|${r.strike}`;
    const other = new Map(h.analyzed.map((r) => [id(r), r.vsHold]));
    const rows = g.analyzed.filter((r) => Number.isFinite(r.vsHold));
    const cards = [...g.bestSell.rows, ...g.bestSell.wait];
    // От цены покупки не зависит; на 0,1 BTC деньги — доля × 4 676 $.
    return [rows.length > 80 && rows.every((r) => Math.abs(r.vsHold - other.get(id(r))) < 1e-12 && Math.abs(r.vsHoldMoney - r.vsHold * snap.spot * 0.1) < 1e-9) && cards.every((r) => r.vsHold > -0.05 && r.vsHold < 0), cards.map((r) => pc(r.vsHold, 1)).join(' ')];
  });
  await test('«быстрее всего» — наименьшее ожидание среди шансов от 20 %', () => {
    const g = frame(snap, { basis: 47000 });
    const pool = g.analyzed.filter((r) => r.profitable && r.pExitHorizon >= 0.2);
    const want = Math.min(...pool.map((r) => r.expExitDays));
    const got = g.bestSell.rows.find((r) => (r.bestTag ?? '').includes('быстрее всего'));
    return [g.bestSell.mode === 'exit' && got.expExitDays === want && g.bestSell.rows.every((r) => r.pExitHorizon >= 0.2), `${got.duration} ${got.strike}: ${got.expExitDays.toFixed(1)} дн., шанс ${pc(got.pExitHorizon, 0)}`];
  });
  await test('оферты, которые за риск почти не платят, на карточки не идут', () => {
    const all = [47000, 60000, 70000, 90000].flatMap((b) => { const s = frame(snap, { basis: b }).bestSell; return [...s.rows, ...(s.wait ?? [])]; });
    // Своя доля платы: процент против цены колла, ставка по монете 0,1 %.
    const share = (r) => { const T_ = r.timing.tauDays / 365; const c = call(mkt.fwd(T_), r.strike, mkt.vol(r.strike, T_), teff(r.timing.tauDays)) / mkt.fwd(T_); const i0 = Math.exp((0.001 * r.timing.lockDays) / 365) - 1; return (r.i - i0) / (1 / (1 / (1 + i0) - c) - 1 - i0); };
    const low = Math.min(...all.map(share));
    return [low >= 0.25 - 1e-6, `наименьшая доля на карточках ${pc(low, 0)}`];
  });
  await test('шанс лимитной продажи за горизонт — не ниже шанса Sell High', () => {
    const g = frame(snap, { basis: 60000 });
    const rows = g.analyzed.filter((r) => r.pExitHorizon > 0.01 && r.strike > snap.spot * 1.05);
    return [rows.length > 40 && rows.every((r) => r.pTouchHorizon > r.pExitHorizon - 0.01), `строк ${rows.length}`];
  });

  section('Лимит на сумму');
  await test('оферта, куда не помещается 10 000 USDT, не попадает в советы', () => {
    const lists = [f.best, f.frontier, Object.values(f.anchors).filter(Boolean).map((a) => a.row), f.strategy.rows, f.strategy.near ?? [], f.decision.list];
    const bad = lists.flat().filter((r) => r.maxInvest < 10000).length;
    const seen = f.buy.filter((r) => r.maxInvest < 10000).length;
    return [bad === 0 && seen > 50, `в советах ${bad}, в таблице осталось ${seen}`];
  });
  await test('деньги — с суммы, которая помещается; без суммы лимит не ограничивает', () => {
    const r = f.buy.find((x) => x.maxInvest < 2000);
    const e = frame(snap, { ui: { amount: '' } });
    return [Math.abs(r.money.interest - r.maxInvest * r.i) < 1e-9 && r.fits === false && e.buy.every((x) => x.fits && x.sum === 10000), `${r.duration} ${r.strike}: процент с ${r.maxInvest}`];
  });
  await test('у Sell High лимит в BTC', () => {
    const g = frame(snap, { basis: 60000, ui: { convQty: '5' } });
    const tight = g.sell.filter((r) => r.maxInvest < 5);
    return [tight.length > 0 && tight.every((r) => r.fits === false) && [...g.bestSell.rows, ...g.bestSell.wait].every((r) => r.maxInvest >= 5), `не помещается ${tight.length} из ${g.sell.length}`];
  });

  section('Плохой исход не больше …');
  await test('сумма такая, что средняя потеря в худших 5 % — ровно заданная, и не выше лимита', () => {
    const g = frame(snap, { ui: { bad: '200' } });
    const over = g.buy.filter((r) => r.sum * r.lossRN.stress > 200 + 1e-6 || r.sum > r.maxInvest + 1e-6 || r.sum > 10000);
    const exact = g.buy.filter((r) => r.sum < 10000 && r.sum < r.maxInvest - 1e-6 && Math.abs(r.sum * r.lossRN.stress - 200) < 1e-6).length;
    const r = g.decision.best;
    return [over.length === 0 && exact > 80 && Math.abs(r.money.gain - r.pay.gain * r.sum) < 1e-9, `${exact} оферт урезаны ровно до 200; лучшая — ${r.sum.toFixed(0)} USDT`];
  });

  section('«Платят / нужно»');
  await test('доля платы и преимущество — против своей записи формулы', () => {
    const N = { d: [0.75, 1.75, 7.75, 35.75, 63.75, 91.75] };
    let worst = 0;
    let n = 0;
    const need = (tau, p) => {
      const g = P.needShare('BuyLow', tau, p);
      return g?.need ?? null;
    };
    for (const r of f.buy) {
      const T_ = r.timing.tauDays / 365;
      const L = r.timing.lockDays / 365;
      const df = Math.exp(-0.0445 * L);
      const i0 = 1 / df - 1;
      const fair = 1 / (df - put(mkt.fwd(T_), r.strike, mkt.vol(r.strike, T_), teff(r.timing.tauDays)) / r.strike) - 1;
      const paid = (r.apy * r.timing.yieldDays) / 365;
      const share = (paid - i0) / (fair - i0);
      worst = Math.max(worst, Math.abs(share - r.pay.paid));
      if (r.pay.need != null) worst = Math.max(worst, Math.abs(((share - need(r.timing.tauDays, r.pRN)) * (fair - i0)) / L - r.pay.edge));
      n++;
    }
    return [n > 100 && worst < 1e-5 && N.d.length === 6, `строк ${n}, расхождение ${worst.toExponential(1)}`];
  });
  await test('36d 32 000 на срезе: около +1,4 п.п. и 14 $ на 10 000', () => {
    const r = f.decision.best;
    return [r.duration === '36d' && r.strike === 32000 && Math.abs(r.pay.edge - 0.0136) < 0.0015 && Math.abs(r.money.gain - 13.6) < 1.5, `${pc(r.pay.edge)}, ${r.money.gain.toFixed(1)} $`];
  });
  await test('сроки длиннее 130 дней и шанс ниже 2,5 % — без оценки и не в советах', () => {
    const far = f.buy.filter((r) => r.timing.tauDays > 130 || r.pRN < 0.025);
    return [far.length > 20 && far.every((r) => r.pay.edge === null) && f.decision.list.every((r) => !far.includes(r)), `строк ${far.length}`];
  });
  await test('таблица: в узлах — сама себя, между ними — между соседями', () => {
    const a = P.needShare('BuyLow', 35.75, 0.1).need;
    const b = P.needShare('BuyLow', 63.75, 0.1).need;
    const m = P.needShare('BuyLow', Math.sqrt(35.75 * 63.75), 0.1).need;
    return [Math.abs(m - (a + b) / 2) < 1e-12 && P.needShare('SellHigh', 1.75, 0.1).need > 1, `${pc(a, 0)} и ${pc(b, 0)} → ${pc(m, 0)}`];
  });
  await test('решение: меньше 3 п.п. — держать, 3 и больше — брать, нет окупающихся — держать', () => {
    const row = (edge, o = {}) => ({ duration: '36d', strike: 32000, i: 0.01, spot: 46000, sum: 10000, pConv: 0.06, fits: true, timing: { yieldDays: 36, tauDays: 36.6 }, pay: { edge, edgeSd: 0.01, gain: edge / 10, paid: 0.6, need: 0.4 }, money: { gain: edge * 1000, bad: 2000, interest: 100 }, size: {}, ...o });
    const say = (rows, missing = '') => {
      const d = P.decide(rows, { maxP: 0.15, missing });
      return [d, V.decisionWords({ decision: d, scale: [], buy: rows }, { maxP: 0.15 })];
    };
    const [a, wa] = say([row(0.029)]);
    const [b, wb] = say([row(0.03)]);
    const [c, wc] = say([row(-0.01)]);
    const [d, wd] = say([row(0.05, { quoteStale: true })]);
    const [e, we] = say([row(0.05, { pConv: 0.3 }), row(0.05, { fits: false })]);
    return [
      a.kind === 'small' && wa.todo[0] === 'Держать USDT' && b.state === 'take' && wb.todo[0].startsWith('Взять 36') && wb.todo[1].includes('10') &&
        c.kind === 'none' && wc.todo[1] === 'Ни одна оферта не окупается' && d.state === 'wait' && wd.status === 'Совета сейчас нет' && e.kind === 'none' && we.todo[1] === 'Подходящей оферты нет',
      [wa, wb, wc, wd, we].map((w) => w.todo.join(' / ')).join(' · '),
    ];
  });

  section('Лимитный ордер');
  await test('шанс касания — против моделирования траекторий', () => {
    let seed = 7;
    const rnd = () => { seed = (seed + 0x6d2b79f5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
    const out = [];
    let worst = 0;
    for (const [K, dir] of [[90, 'BuyLow'], [96, 'BuyLow'], [108, 'SellHigh']]) {
      const s = 0.6, T_ = 30 / 365, b = 0.05, n = 6000, m = 400;
      let hit = 0, end = 0;
      for (let p = 0; p < n; p++) {
        let x = 0, t = false;
        const dt = T_ / m;
        for (let k = 0; k < m; k++) {
          const y = x + (b - (s * s) / 2) * dt + s * Math.sqrt(dt) * Math.sqrt(-2 * Math.log(rnd() || 1e-12)) * Math.cos(2 * Math.PI * rnd());
          const B = Math.log(K / 100);
          // Броуновский мост: касание между шагами.
          if (!t && ((dir === 'BuyLow' ? y <= B : y >= B) || rnd() < Math.exp((-2 * (x - B) * (y - B)) / (s * s * dt)))) t = true;
          x = y;
        }
        if (t) hit++;
        if (dir === 'BuyLow' ? x <= Math.log(K / 100) : x >= Math.log(K / 100)) end++;
      }
      const F = 100 * Math.exp(b * T_);
      const v = s * Math.sqrt(T_);
      const d2 = Math.log(F / K) / v - v / 2;
      const got = P.touchProbability({ direction: dir, spot: 100, forward: F, strike: K, sigma: s, T: T_, p: dir === 'BuyLow' ? cdf(-d2) : cdf(d2) });
      worst = Math.max(worst, Math.abs(got - hit / n));
      out.push(`${K}: ${pc(got, 0)}/${pc(hit / n, 0)}`);
    }
    return [worst < 0.02, out.join(' · ')];
  });
  await test('Buy Low против лимита: разница равна недоплате, процентам T-bill и комиссии', () => {
    // По ценам опционов оферта стоит (1+i)(1 − Put/K), лимитный ордер — единицу.
    let worst = 0;
    const rows = f.buy.filter((r) => r.strike < snap.spot * 0.99);
    for (const r of rows) {
      const v = P.versusLimit(r, { spot: snap.spot });
      const T_ = r.timing.tauDays / 365;
      const carry = mkt.fwd(T_) / snap.spot - 1;
      const offer = (1 + (r.apy * r.timing.yieldDays) / 365) * (1 - put(mkt.fwd(T_), r.strike, mkt.vol(r.strike, T_), teff(r.timing.tauDays)) / r.strike);
      worst = Math.max(worst, Math.abs(v.diff - (1 + v.pTouch * (carry / 2 - 0.001) - offer)));
      if (!(v.pTouch >= v.pSettle)) worst = 1;
    }
    return [rows.length > 100 && worst < 1e-6, `строк ${rows.length}, расхождение ${worst.toExponential(1)}`];
  });

  section('Фильтр сроков, график, мелкое');
  await test('фильтр сроков переживает смену меток: «64d» завтра — «63d»', () => {
    const later = snap.products.map((p) => (T.termKey(p.duration, p.settlementTime).startsWith('s:') ? { ...p, duration: `${Number.parseInt(p.duration, 10) - 1}d` } : p));
    const a = T.reviveTerms({ legacy: ['64d', '1d'], products: snap.products });
    const b = T.reviveTerms({ saved: a.terms, products: later });
    const left = later.filter((p) => T.matchTerms(new Set(b.terms), p.duration, { settle: Number(p.settlementTime) }));
    const labels = [...new Set(left.map((p) => p.duration))].sort().join();
    return [b.dropped.length === 0 && labels === '1d,63d', labels];
  });
  await test('исчезнувший срок снимается, а не прячет всю страницу', () => {
    const r = T.reviveTerms({ saved: ['s:2026-12-18', 'd:1d'], legacy: ['57d'], products: snap.products });
    return [r.terms.join() === 'd:1d' && r.dropped.length === 2, `снято: ${r.dropped}`];
  });
  await test('после 08:00 график находит такой же новый продукт', () => {
    const now = snap.now + DAY;
    const next = snap.products.map((p) => ({ ...p, productId: `n${p.productId}`, subscribeEndAt: String(Number(p.subscribeEndAt) + DAY), settlementTime: String(Number(p.settlementTime) + (Number.parseInt(p.duration, 10) > 5 && p.duration !== '8h' ? 0 : DAY)), duration: Number.parseInt(p.duration, 10) > 5 && p.duration !== '8h' ? `${Number.parseInt(p.duration, 10) - 1}d` : p.duration }));
    const old = snap.products.find((p) => p.duration === '64d' && !p.isVipProduct);
    const short = snap.products.find((p) => p.duration === '1d' && p.isVipProduct);
    const a = T.liveProduct(next, old, now);
    const b = T.liveProduct(next, short, now);
    return [a.productId === `n${old.productId}` && b.productId === `n${short.productId}`, `${old.duration} → ${a.duration}, ${short.duration} VIP → ${b.duration}`];
  });
  await test('цена шага — только внутри одного срока', () => {
    let last = {};
    const bad = f.frontier.filter((r) => { const had = last[r.duration]; last[r.duration] = 1; return had ? !Number.isFinite(r.marginal) : r.marginal != null; });
    return [f.frontier.length > 4 && bad.length === 0, `строк ${f.frontier.length}`];
  });
  await test('якорь-компас — доля платы, а не пункты σ', () => 'paid' in f.anchors && 'edge' in f.anchors && !('market' in f.anchors));
  await test('перцентиль — по доле платы; сводка ставок прошлой версии не берётся', () => {
    const row = f.buy.find((r) => r.duration === '36d');
    const key = Q.bucketKey(row.timing.yieldDays, false, 'BuyLow', row.moneyness);
    const L = Q.QUANTILE_LEVELS;
    const stats = (kind, c) => ({ kind, quantileLevels: L, buckets: { [key]: { n: 50, days: 5, q: L.map((_, j) => c * (0.7 + 0.1 * j)) } } });
    const at = (s) => frame(snap, { stats: s }).buy.find((r) => r.productId === row.productId && r.strike === row.strike).aprPercentile;
    return [Math.abs(at(stats('share', row.pay.paid)) - 0.5) < 1e-9 && at(stats(undefined, row.apy)) == null, `доля ${pc(row.pay.paid, 0)} → 50-й`];
  });
  await test('архив пишет долю платы рядом со ставкой', () => {
    const p = A.samplePoints([f.buy[0], { ...f.buy[1], optionsStale: true }], snap.now);
    return [p.length === 2 && p[0].e8.length === 1 && p[0].share[0] === Math.round(f.buy[0].pay.paid * 1e4) && p[1].share.length === 0, ''];
  });
  await test('все модули и стили — одной версии, шрифт лежит на странице', () => {
    const html = readFileSync(new URL('index.html', WEB), 'utf8');
    const files = readdirSync(WEB).filter((n) => n.endsWith('.js'));
    const v = /style\.css\?v=([\w.-]+)"/.exec(html)[1];
    const miss = files.filter((n) => !html.includes(`"./${n}": "./${n}?v=${v}"`));
    const css = readFileSync(new URL('style.css', WEB), 'utf8');
    const fonts = [...css.matchAll(/url\(([^)]+)\)/g)].map((m) => m[1]);
    return [v === '2026-12-24.1' && !miss.length && html.includes(`app.js?v=${v}"></script>`) && fonts.length === 2 && fonts.every((n) => existsSync(new URL(n, WEB))), `${v}, модулей ${files.length}${miss.length ? `, без версии ${miss}` : ''}`];
  });
  await test('нигде не сказано, что Buy Low «строго лучше» лимитного ордера', () => {
    const docs = ['docs/БЭКТЕСТ.md', 'docs/МАТЕМАТИКА.md', 'docs/ПРОЕКТ.md', 'README.md'].map((n) => [n, readFileSync(new URL(process.env.WEB_DIR ? `../${n}` : n, process.env.WEB_DIR ? WEB : ROOT), 'utf8')]);
    docs.push(['guide.html', readFileSync(new URL('guide.html', WEB), 'utf8')]);
    const bad = docs.filter(([, t]) => /строго лучше\s+лимитного/.test(t)).map(([n]) => n);
    return [bad.length === 0, bad.join(', ')];
  });
  // ─────────────────────────────────────────────── доработка 1: на df16f05 падают все
  const page = await runAll(['старый файл ставки', 'только депозит', 'опционы пустые', 'продать, опционы пустые', 'висит ставка', 'висит лестница', 'висят опционы', 'продать без истории', 'ожидание у длинных сроков', 'продать: до и после цены', 'график после 08:00', 'VIP в пятницу', 'часы спешат', 'окно подписки']);
  const page2 = await runAll(['устарела одна', 'устарела советуемая', 'устарела десятая часть', 'примечание стратегии']);
  const seen = (n) => {
    if (page[n].error) throw new Error(page[n].error);
    return page[n];
  };
  const uiOf = (o = {}) => ({ amount: 10000, bad: '', maxP: 0.15, horizon: '90', terms: [], convQty: '0.1', ...o });
  const words = (g, o) => V.decisionWords(g, uiOf(o));

  section('Доработка 1 — нет данных, нет совета');
  await test('файл ставки старше 10 дней: очередь доходит до SOFR, повтор через минуты', () => {
    const s = seen('старый файл ставки');
    return [s.sofr > 0 && s.file > 1 && /SOFR/.test(s.fact) && !/Взять/.test(s.todo), `${s.fact.slice(0, 27)}; ${s.todo}; запросов SOFR ${s.sofr}, файла ${s.file}`];
  });
  await test('ни файла, ни SOFR: по депозиту Bybit «взять» не советуется', () => {
    const s = seen('только депозит');
    return [s.status === 'Совета сейчас нет' && !/Взять/.test(s.todo) && /депозит Bybit/.test(s.act) && !/сверх T-bill/.test(s.act), s.act.slice(0, 90)];
  });
  await test('по депозиту «держать» остаётся, но слова — о депозите', () => {
    const g = frame(snap, { ui: { terms: ['d:1d'] }, riskFree: 0.0164, rate: { source: 'deposit' } });
    const w = words(g, { terms: ['d:1d'] });
    return [w.todo[0] === 'Держать USDT' && /депозит. Bybit/.test(w.eye) && !/T-bill/.test(JSON.stringify(w)), w.eye];
  });
  await test('список опционов пуст: совета нет во всех задачах', () => {
    const a = seen('опционы пустые');
    const b = seen('продать, опционы пустые');
    const texts = [a.todo, a.act, a.task, b.act, b.task].join(' ');
    return [a.status === 'Совета сейчас нет' && !/окупается|Страйков|лимитный|Выход/.test(texts) && /Цены опционов не загрузились/.test(a.task) && /Цены опционов не загрузились/.test(b.task), a.task];
  });
  await test('опционы только на две ближние даты: остальные сроки не оцениваются', () => {
    const exp = (t) => S.parseOptionSymbol(t.symbol).expiry;
    const dates = [...new Set(snap.options.map(exp))].sort((a, b) => a - b);
    const cut = S.buildSurface(snap.options.filter((t) => exp(t) <= dates[1]), snap.now);
    const g = frame(snap, { surface: cut });
    const far = g.buy.filter((r) => r.timing.settle > dates[1]);
    const w = words(g);
    // Короткие сроки, у которых цены есть, отдельным фильтром оцениваются.
    const own = frame(snap, { surface: cut, ui: { terms: ['d:1d'] } });
    return [g.decision.state === 'wait' && far.length > 80 && !g.best.some((r) => far.includes(r)) && !g.strategy.rows.length && /Нет цен опционов для сроков/.test(w.act) && own.decision.state === 'hold', w.act];
  });
  await test('в фильтре только 183d: «истории мало», а не «не окупается»', () => {
    const key = `s:${new Date(Number(snap.products.find((p) => p.duration === '183d').settlementTime)).toISOString().slice(0, 10)}`;
    const g = frame(snap, { ui: { terms: [key] } });
    const all = [words(g, { terms: [key] }), V.parkHtml(g, uiOf()), V.sellHtml(g, uiOf(), snap.spot), V.whyHtml(g, uiOf()), V.facts(g, uiOf(), { rate: null, histVol: 0.5 })[1]];
    const text = JSON.stringify(all);
    return [g.decision.state === 'wait' && /Истории хватает на сроки до 130 дней/.test(text) && !/не окупается|Ни на одном|нужно по истории/.test(text), all[0].act];
  });
  await test('«окупаются N из M» — из посчитанных, без сроков, где оценки нет', () => {
    const at = (maxP) => { const n = f.buy.filter((r) => r.pay.edge != null && r.pConv <= maxP).length; const v = V.facts(f, uiOf({ maxP }), { rate: null, histVol: 0.5 })[1].value; return [v.endsWith(`из ${n}`), v]; };
    const [a, b] = [at(1), at(0.15)];
    return [a[0] && b[0] && f.buy.filter((r) => r.pay.edge != null).length < f.buy.length, `${a[1]}, с шансом до 15 % — ${b[1]}; всего оферт ${f.buy.length}`];
  });
  await test('«Продать» без истории: вместо карточек — чего не хватает', () => {
    const s = seen('продать без истории');
    return [/История цен не загрузилась/.test(s.task) && !/вернее всего|0 мин|183/.test(s.task) && !/0 мин/.test(s.table), s.task.slice(-120)];
  });
  await test('расчёт позже горизонта: «Ждать» — прочерк, а не «0 мин»', () => {
    const s = seen('ожидание у длинных сроков');
    return [s.zero === 0 && s.far === 71 && s.dash === 71, `«0 мин» у ${s.zero} из ${s.rows}, прочерк у ${s.dash}`];
  });
  await test('зависший запрос не держит запуск: ставка, одна лестница, опционы', () => {
    const [a, b, c] = ['висит ставка', 'висит лестница', 'висят опционы'].map(seen);
    return [a.ok && b.ok && c.ok, [a, b, c].map((x) => `${(x.after / 1000).toFixed(0)} с`).join(', ')];
  });

  section('Доработка 1 — Sell High на одних траекториях, без прогноза');
  await test('шанс лимитного ордера не ниже шанса оферты: 90, 180, 365 дней, без прогноза и с ростом 20 %', () => {
    let bad = 0;
    let n = 0;
    let near = 0;
    for (const horizon of ['90', '180', '365']) {
      for (const cagr of ['', '20']) {
        const g = frame(snap, { basis: 60000, ui: { horizon, cagr } });
        for (const r of g.analyzed.filter((x) => x.pExitHorizon != null)) {
          n++;
          if (r.pTouchHorizon < r.pExitHorizon) bad++;
          if (r.strike > snap.spot && !(r.pTouchHorizon < 1)) near++;
        }
      }
    }
    return [n > 700 && bad === 0 && near === 0, `строк ${n}, невозможных пар ${bad}`];
  });
  await test('касание внутри суток: против часовых максимумов истории', () => {
    // Своя проверка поправки 0,5826·σ·√сутки: часовые свечи среза, окна 30 дней.
    const h = snap.klines['60'].series;
    const day = h.map((x, i) => i).filter((i) => new Date(h[i][0]).getUTCHours() === 7);
    const lr = day.slice(1).map((i, k) => Math.log(h[i][1] / h[day[k]][1]));
    const m = lr.reduce((a, b) => a + b) / lr.length;
    const up = Math.exp(0.5826 * Math.sqrt(lr.reduce((a, b) => a + (b - m) ** 2, 0) / lr.length));
    const rate = (fn, k) => { let c = 0; let n = 0; for (let a = 0; a + 30 < day.length; a++, n++) if (fn(a) >= k * h[day[a]][1]) c++; return c / n; };
    const max = (a, step) => { let v = 0; for (let i = day[a] + step; i <= day[a + 30]; i += step) v = Math.max(v, h[i][1]); return v; };
    const out = [1.03, 1.06, 1.1].map((k) => [rate((a) => max(a, 1), k), rate((a) => max(a, 24) * up, k), rate((a) => max(a, 24), k)]);
    const err = (j) => out.reduce((s, x) => s + Math.abs(x[j] - x[0]), 0) / out.length;
    // И то же на панели: её шанс выше суточного и отвечает той же поправке.
    const g = frame(snap, { basis: 60000 });
    const row = g.analyzed.find((r) => r.duration === '64d' && r.strike === 56000);
    return [err(1) < err(2) && err(1) < 0.05 && row.pTouchHorizon > 0.35 && row.pTouchHorizon < 0.5, out.map((x) => x.map((v) => pc(v, 0)).join('/')).join(' · ')];
  });
  await test('«к держать BTC»: у одной сделки — ровно недоплата против цены колла', () => {
    // Своя запись: (1 + i)(F − колл) − F в долях цены и рост к концу горизонта; после
    // продажи доллары лежат под T-bill.
    const g = frame(snap, { basis: 60000 });
    let worst = 0;
    let n = 0;
    for (const r of g.analyzed.filter((x) => x.duration === '64d')) {
      const T_ = r.timing.tauDays / 365;
      const F = mkt.fwd(T_);
      const i = (r.apy * r.timing.yieldDays) / 365;
      const under = ((1 + i) * (F - call(F, r.strike, mkt.vol(r.strike, T_), teff(r.timing.tauDays))) - F) / snap.spot;
      const grow = mkt.fwd(90 / 365) / F;
      const usdt = 1 + (0.0445 * (90 - r.timing.tauDays)) / 365;
      const want = under * grow + r.pExitHorizon * (1 + i) * (r.strike / snap.spot) * (usdt - grow);
      worst = Math.max(worst, Math.abs(want - r.vsHold));
      n++;
    }
    return [n > 20 && worst < 2e-4, `строк ${n}, расхождение до ${(worst * 100).toFixed(3)} п.п.`];
  });
  await test('оферта, которая платит меньше цены колла, не выходит «лучше удержания»', () => {
    const g = frame(snap, { basis: 60000 });
    const rows = g.analyzed.filter((r) => r.vsHold != null && r.pay?.paid < 1);
    const near = rows.find((r) => r.duration === '8h');
    return [rows.length > 80 && rows.every((r) => r.vsHold < 0) && near.vsHoldMoney > -20, `строк ${rows.length}; 8h ${near.strike}: ${near.vsHoldMoney.toFixed(1)} $`];
  });
  await test('до и после ввода цены покупки под «к держать BTC» — одна величина', () => {
    const s = seen('продать: до и после цены');
    const rows = Object.entries(s.before).filter(([, v]) => /\$/.test(v));
    const short = (k) => k.replace(/ (дней|день|дня)/, 'd').replace(/ (часов|часа)/, 'h').replace(' · ', ' ');
    const num = (x) => Number(x.replace('−', '-').replace(/[^\d,.-].*$/, '').replace(',', '.'));
    const diff = rows.map(([k, v]) => Math.abs(num(v) - num(s.after[short(k)] ?? 'x')));
    return [rows.length >= 6 && diff.every((d) => d <= 0.51), rows.map(([k, v]) => `${short(k)}: ${num(v)} и ${num(s.after[short(k)] ?? 'x')}`).slice(0, 4).join(' · ')];
  });

  section('Доработка 1 — таблица «нужно»');
  await test('таблица «нужно»: строки Buy Low у ориентиров, посчитанных независимо', () => {
    // Вторая проверка, своя реализация: 1 день — 89 / 95 / 93 / 90 / 90 при шансе 5 / 10 / 15 / 25 / 40 %;
    // 8 часов без множителя потери — 103 / 98 / 95 / 93 / 92 минус приведение платы (до 6 пунктов).
    const at = (d) => [0.05, 0.1, 0.15, 0.25, 0.4].map((p) => P.needShare('BuyLow', d, p).need * 100);
    const [h, d] = [at(0.75), at(1.75)];
    const near = (x, y, lo, hi) => x.every((v, j) => v - y[j] >= lo && v - y[j] <= hi);
    const long = [0.1, 0.15, 0.25, 0.4].every((p) => P.needShare('BuyLow', 35.75, p).need > [0.584, 0.676, 0.753, 0.825][[0.1, 0.15, 0.25, 0.4].indexOf(p)] + 0.02);
    return [near(d, [89, 95, 93, 90, 90], -1, 4) && near(h, [103, 98, 95, 93, 92], -7, 1) && long, `8h ${h.map((x) => x.toFixed(0)).join('/')}, 1d ${d.map((x) => x.toFixed(0)).join('/')}`];
  });
  await test('таблицы руководства равны need.js', async () => {
    const { NEED } = await import(new URL('need.js', WEB));
    const html = readFileSync(new URL('guide.html', WEB), 'utf8');
    const cells = [...html.matchAll(/<td>(\d+) <span class="soft">±(\d+)<\/span><\/td>/g)].map((m) => [Number(m[1]), Number(m[2])]);
    const want = [NEED.buy, NEED.sell].flatMap((s) => s.tenors.flatMap((t) => t.need.map((x, j) => [Math.round(x * 100), Math.round(t.sd[j] * 100)])));
    return [cells.length === 84 && NEED.buy.tenors[0].need[3] < 1 && cells.every((c, j) => c[0] === want[j][0] && c[1] === want[j][1]), `ячеек ${cells.length}`];
  });

  section('Доработка 1 — решение и тексты');
  const fake = (edge, o = {}) => ({ productId: 'x', direction: 'BuyLow', duration: '36d', strike: 32000, i: 0.01, spot: 46000, sum: 10000, pConv: 0.06, pRN: 0.06, fits: true, timing: { yieldDays: 36, tauDays: 36.6, lockDays: 36.6, settle: 1 }, pay: { edge, edgeSd: 0.01, gain: edge / 10, paid: 0.6, need: 0.4 }, money: { gain: edge * 1000, bad: 2000, interest: 100, base: 40 }, size: {}, ...o });
  const say = (rows, o = {}) => { const d = P.decide(rows, { maxP: 0.15, ...o }); return [d, V.decisionWords({ decision: d, scale: [], buy: rows }, uiOf())]; };
  await test('преимущество меньше двух погрешностей — «Держать USDT»', () => {
    const wide = fake(0.044, { pay: { edge: 0.044, edgeSd: 0.115, gain: 0.004, paid: 0.6, need: 0.4 } });
    const [a, wa] = say([wide]);
    // Рядом есть оферта поменьше, но надёжная, — советуется она.
    const [b, wb] = say([wide, fake(0.035, { strike: 34000 })]);
    // Одной погрешности мало: +4,4 при ±3 — тоже «держать».
    const [c] = say([fake(0.044, { pay: { edge: 0.044, edgeSd: 0.03, gain: 0.004, paid: 0.6, need: 0.4 } })]);
    return [c.kind === 'unsure' && a.kind === 'unsure' && wa.todo[0] === 'Держать USDT' && /11,5/.test(wa.act) && b.kind === 'take' && b.best.strike === 34000 && /34/.test(wb.todo[0]), `${wa.todo.join(' / ')}; ${wb.todo[0]}`];
  });
  await test('2,96 п.п.: «Держать USDT» и «+2,9 %», а не «+3,0 %»', () => {
    const [d, w] = say([fake(0.0296)]);
    const [t, v] = say([fake(0.03)]);
    return [d.state === 'hold' && w.big.startsWith('+2,9') && t.state === 'take' && v.big.startsWith('+3,0'), `${w.big} и ${v.big}`];
  });
  await test('порог 0,5 % печатается как 0,5 %', () => {
    const g = frame(snap, { ui: { maxP: 0.005 } });
    const text = [V.scaleHtml(g, uiOf({ maxP: 0.005 })), V.parkHtml(g, uiOf({ maxP: 0.005 })), words(g, { maxP: 0.005 }).act].join(' ');
    return [/0,5\s%/.test(text) && !/(?<![\d,])1\s%/.test(text), text.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').slice(-80)];
  });
  await test('«лучшая к T-bill» — лучшая из всех подходящих, а не из строк шкалы', () => {
    const far = fake(-0.0185, { strike: 30000, pay: { edge: -0.0185, edgeSd: 0.01, gain: -0.002, paid: 0.1, need: 0.4 } });
    const close = fake(-0.0187, { strike: 34000, pay: { edge: -0.0187, edgeSd: 0.01, gain: -0.002, paid: 0.35, need: 0.4 } });
    const d = P.decide([far, close], { maxP: 0.15 });
    const w = V.decisionWords({ decision: d, scale: P.payScale([far, close], { maxP: 0.15 }), buy: [far, close] }, uiOf());
    return [/30/.test(w.cap), w.cap];
  });
  await test('ярлык «ближе всех к окупаемости» — только если это правда по всем офертам', () => {
    const tags = f.best.map((r) => r.bestTag ?? '').join('|');
    const pays = f.buy.some((r) => r.pay?.edge > 0);
    return [pays && !/ближе всех/.test(tags) && f.best.length > 0, `окупаются есть, ярлыки: ${tags}`];
  });
  await test('с VIP обычный двойник того же срока и страйка не показывается', () => {
    const g = frame(snap, { ui: { vip: true, maxP: 0.5 } });
    const key = (r) => `${r.timing.settle}|${r.strike}`;
    const twins = g.buy.filter((r) => !P.adviceBlock(r, 0.5) && r.pay.edge > 0);
    return [new Set(twins.map(key)).size < twins.length && new Set(g.decision.list.map(key)).size === g.decision.list.length, `окупающихся ${twins.length}, в списке ${g.decision.list.length}`];
  });
  await test('«какие сроки окупаются»: те же оферты, что на шкале, знак тот же, 8 часов — раз в сутки', () => {
    const rows = V.yearByTerm(f.scale);
    const byTerm = new Map(rows.map((x) => [x.row.duration, x]));
    const ok = f.scale.filter((g) => g.row).every((g) => byTerm.get(g.duration)?.row === g.row && Math.sign(byTerm.get(g.duration).year) === Math.sign(g.row.pay.edge));
    const h = byTerm.get('8h');
    return [ok && rows.length > 6 && Math.abs(h.year / h.row.pay.gain - 365) < 1e-9, `8h: ${(h.year / h.row.pay.gain).toFixed(0)} сделок в год, ${(h.year * 10000).toFixed(0)} $`];
  });
  await test('365 дней: фронт стратегии не строится, базы сравнения остаются', () => {
    const s = frame(snap, { ui: { horizon: '365', cagr: '60' } }).strategy;
    const t = frame(snap, { ui: { horizon: '180' } }).strategy;
    return [s.reason === 'thin' && !s.rows.length && Number.isFinite(s.btcAnnual) && Number.isFinite(s.usdtGeo) && s.scenario.independent < 10 && t.reason !== 'thin', `отрезков ${s.scenario.independent.toFixed(1)} и ${t.scenario.independent.toFixed(1)}`];
  });
  await test('сдвиг ставки до 5 % назван в «Купить» и «Продать»', () => {
    const g = frame(snap, { basis: 60000 });
    return [[V.buyHtml(f, uiOf(), snap.spot), V.sellHtml(g, uiOf(), snap.spot)].every((h) => /сдвинуться до 5/.test(h)), ''];
  });

  section('Доработка 1 — время');
  await test('график после 08:00 остаётся на своём сроке', () => {
    const s = seen('график после 08:00');
    return [s.before === '1 день' && s.gap === '63 дня' && s.after === '1 день', `${s.before} → ${s.closing} → ${s.gap} → ${s.after}`];
  });
  await test('галочка VIP в пятницу не меняет сохранённую настройку', () => {
    const s = seen('VIP в пятницу');
    return [s.off === false && s.saved === true && s.saturday === true, JSON.stringify(s)];
  });
  await test('часы компьютера спешат на 90 секунд: котировки живые, совет есть', () => {
    const s = seen('часы спешат');
    return [s.status !== 'Совета сейчас нет' && s.stream === 'котировки живые' && /спешат на 90 с/.test(s.diag), `${s.stream}; ${s.todo}`];
  });
  await test('шапка: окно оферты, о которой решение, а не 8-часовой', () => {
    const s = seen('окно подписки');
    const own = T.subscriptionWindow(snap.products, null, snap.now);
    const h8 = snap.products.find((x) => x.duration === '8h');
    return [/36 дней закроется через 15 ч/.test(s.closes) && /8 часов/.test(s.title) && own.at !== Number(h8.subscribeEndAt), s.closes];
  });

  // ─────────────────────────────────────────────── доработка 2: на b94172f падают все
  section('Доработка 2');
  await test('советуемая оферта — первой строкой «Припарковать»', () => {
    const loose = fake(0.09, { strike: 41000, pay: { edge: 0.09, edgeSd: 0.08, gain: 0.009, paid: 0.6, need: 0.4 } });
    const sure = fake(0.04, { strike: 34000 });
    const d = P.decide([loose, sure], { maxP: 0.15 });
    const html = V.parkHtml({ decision: d, scale: [] }, uiOf());
    return [d.best === sure && html.indexOf('34\u00a0000') > 0 && html.indexOf('34\u00a0000') < html.indexOf('41\u00a0000'), `взять ${d.best?.strike}`];
  });
  await test('первый экран: сроки окупающихся — в пределах порога шанса', () => {
    const near = fake(0.02, { duration: '1d', strike: 46000, pConv: 0.38, spot: 46762, timing: { yieldDays: 1, tauDays: 1.6, lockDays: 1.6, settle: 2 } });
    const far = fake(0.01, { spot: 46762 });
    const g = { decision: P.decide([near, far], { maxP: 0.15 }), scale: [], buy: [near, far] };
    const x = V.facts(g, uiOf(), { rate: null, histVol: 0.5 })[1];
    return [x.value === '1 из 1' && /36/.test(x.text) && !/день|1,/.test(x.text), `${x.value}. ${x.text}`];
  });
  await test('«Продать»: вывод — по истории, лимитный ордер — только если лучше на всех сроках', () => {
    const g = frame(snap, { basis: 60000 });
    const v = frame(snap, { basis: 60000, ui: { vip: true } });
    const say2 = (z) => /<p class="lead">(.*?)<\/p>/.exec(V.sellHtml({ ...z, basis: null }, uiOf(), snap.spot))[1];
    const worse = (z) => [...V.sellHtml({ ...z, basis: null }, uiOf(), snap.spot).matchAll(/data-l="Лимит лучше за сделку на"[^>]*>([^<]*)/g)].some((m) => m[1].includes('−'));
    return [/^По истории/.test(say2(g)) && /лимитный ордер/.test(say2(g)) === !worse(g) && worse(v) && !/лимитный ордер/.test(say2(v)), `${say2(v)}`];
  });
  await test('«Продать»: плюс к удержанию объяснён одной строкой', () => {
    const g = frame(snap, { basis: 47000, ui: { horizon: '365', vip: true }, riskFree: 0.0474 });
    const plus = g.analyzed.filter((r) => r.vsHold > 0).length;
    const html = V.sellHtml(g, uiOf({ horizon: '365' }), snap.spot);
    const shown = [...(g.bestSell.rows ?? []), ...(g.bestSell.wait ?? [])].some((r) => r.vsHold > 0);
    return [plus > 0 && shown && /растут быстрее фьючерсов/.test(html), `оферт с плюсом ${plus}`];
  });
  await test('«Продать»: при вписанном росте плюс не приписан фьючерсам', () => {
    const g = frame(snap, { basis: 60000, ui: { cagr: '-30' } });
    const html = V.sellHtml(g, uiOf({ cagr: '-30' }), snap.spot);
    const shown = [...(g.bestSell.rows ?? []), ...(g.bestSell.wait ?? [])].some((r) => r.vsHold > 0);
    return [shown && /при вашем росте BTC/.test(html) && !/растут быстрее фьючерсов/.test(html), 'рост −30 %'];
  });
  await test('«к держать BTC» при вписанном росте 20 % — от форварда с этим ростом', () => {
    // Своя запись для одной сделки: распределение растянуто в lift раз, колл = lift·Call(F, K/lift).
    const g = frame(snap, { basis: 60000, ui: { cagr: '20' } });
    const free = frame(snap, { basis: 60000 });
    const h = new M.History(snap.klines);
    h.useScenario({ cagr: 0.2, surface: S.buildSurface(snap.options, snap.now), spot: snap.spot, now: snap.now, id: 't2' });
    const base = h.scenarioPaths(90);
    const mean = (j) => { let a = 0; for (let p = 0; p < base.paths; p++) a += base.ratio[p * base.width + j]; return a / base.paths; };
    let worst = 0;
    const out = [];
    for (const r of g.analyzed.filter((x) => x.duration === '64d')) {
      const days = r.timing.tauDays;
      const j = [...base.times].findIndex((t) => Math.abs(t - days) < 1e-3);
      const F = mkt.fwd(days / 365);
      const lift = (mean(j) * snap.spot) / F;
      const i = (r.apy * r.timing.yieldDays) / 365;
      const K = r.strike / lift;
      const under = ((1 + i) * lift * (F - call(F, K, mkt.vol(K, days / 365), teff(days))) - lift * F) / snap.spot;
      const grow = mean(base.bars) / mean(j);
      const want = under * grow + r.pExitHorizon * (1 + i) * (r.strike / snap.spot) * (1 + (0.0445 * (90 - days)) / 365 - grow);
      worst = Math.max(worst, Math.abs(want - r.vsHold));
      if (r.strike === 47000 || r.strike === 69000) out.push(`${r.strike}: ${pc(r.vsHold, 1)}`);
    }
    const was = free.analyzed.find((x) => x.duration === '64d' && x.strike === 47000).vsHold;
    return [worst < 3e-4 && was > -0.02, `${out.join(', ')}; расхождение до ${(worst * 100).toFixed(3)} п.п.`];
  });
  await test('порог роста: ошибка не больше 2 пунктов на всём диапазоне', () => {
    // Свой поиск — с шагом в пункт тем же прогоном; срез, горизонт 180 дней.
    const h = new M.History(snap.klines);
    const surface = S.surfaceAt(S.buildSurface(snap.options, snap.now), snap.now);
    h.useScenario({ surface, spot: snap.spot, now: snap.now, id: 't3' });
    const base = h.scenarioPaths(180);
    const g = frame(snap, { ui: { horizon: '180', amount: '' } });
    const market = { surface, riskFree: 0.0445, riskFreeBtc: 0.001 };
    const U = 1 + (0.0445 * 180) / 365;
    let worst = 0;
    let n = 0;
    for (const term of ['36d', '64d', '92d']) {
      const rows = g.buy.filter((r) => r.duration === term);
      const ladder = M.laddersFrom(rows, snap.spot, market).get(`${rows[0].productId}|BuyLow`);
      const it = M.growthBands({ rows, base, ladder, spot: snap.spot, horizonDays: 180, riskFree: 0.0445 });
      let st = it.next();
      while (!st.done) st = it.next();
      const sched = Q.settlementSchedule(rows[0].timing, 180);
      const first = new Array(rows.length).fill(null);
      for (let x = -60; x <= 120; x++) M.runProduct({ rows, base, sched, ladder, spot: snap.spot, horizonDays: 180, riskFree: 0.0445, growth: x / 100 }).forEach((r, j) => { if (first[j] == null && r.valueGeo > U) first[j] = x / 100; });
      rows.forEach((r, j) => {
        const p = st.value[j].usdtFrom;
        if (first[j] == null || !Number.isFinite(p)) return;
        n++;
        worst = Math.max(worst, p - first[j], first[j] - 0.01 - p);
      });
    }
    return [n > 20 && worst <= 0.02, `порогов ${n}, ошибка до ${(worst * 100).toFixed(1)} п.п.`];
  });
  await test('преимущество около нуля: «почти вровень», а не «минус 0,0 п.п.»', () => {
    const [, w] = say([fake(-0.0003)]);
    return [!/0,0/.test(w.big + w.act) && /почти вровень с T-bill/.test(w.act), `${w.big}; ${w.act.slice(-60)}`];
  });
  await test('шапка не мигает из-за одной истёкшей котировки, но замечает оферту из решения', () => {
    const [a, b, c] = ['устарела одна', 'устарела советуемая', 'устарела десятая часть'].map((n) => {
      if (page2[n].error) throw new Error(page2[n].error);
      return page2[n];
    });
    return [a.stream === 'котировки живые' && /устарели 1 из/.test(b.stream) && /устарели/.test(c.stream), `${a.stream}; ${b.stream}; ${c.stream}`];
  });
  await test('примечание под «Стратегией» — не больше двух фраз', () => {
    const t = page2['примечание стратегии'].note;
    return [t.length > 20 && (t.match(/\.(?: |$)/g) ?? []).length <= 2 && !/−\d+ % в год/.test(t), t];
  });
}

if (process.argv[1]?.endsWith('regress.mjs')) {
  let good = 0;
  let bad = 0;
  await run({
    section: (t) => console.log(`\n── ${t}`),
    ok: (name, cond, detail = '') => {
      if (cond) good++;
      else bad++;
      console.log(`  ${cond ? 'ok  ' : 'FAIL'} ${name}${detail ? ` — ${detail}` : ''}`);
    },
  });
  console.log(`\nИтого: ${good} успешно, ${bad} провалено`);
  process.exit(bad ? 1 : 0);
}
