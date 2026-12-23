// Независимая перепроверка расчётов панели на живых данных.
//
//   node scripts/audit.mjs
//
// Отличие от selftest.mjs: там проверяются формулы сами по себе, здесь —
// весь конвейер целиком на настоящих котировках, причём ключевые величины
// пересчитываются вторым, независимым способом: аналитику сверяем с
// Монте-Карло, отбор — с полным перебором.

import {
  fetchProducts,
  fetchQuote,
  fetchOptionTickers,
  fetchSpot,
  fetchRiskFree,
  fetchKlines,
} from '../web/feeds.js';
import { buildSurface, surfaceAt, volAt, forwardAt, atmVarianceCurve, totalVariance, forwardVol } from '../web/surface.js';
import { empiricalCdf } from '../web/quant.js';
import {
  History,
  buildRows,
  pickBest,
  pickBestSell,
  analyzeSellHigh,
  exitFrontier,
  frontierWithMargins,
  pickAnchors,
  pickExitAnchors,
  computeStrategy,
  markHorizonRisk,
  annualize,
  sampleCagr,
  MIN_INDEPENDENT_WINDOWS,
} from '../web/model.js';
import {
  productTiming,
  settlementSchedule,
  interestRate,
  basisFromConversion,
  effectiveApr,
  chainedApr,
  black76Put,
  black76Call,
  twapEffectiveT,
  apyFromE8,
  rnLossProfile,
  empiricalLossProfile,
  empiricalMeanGross,
  martingaleShift,
  median,
  normInv,
  YEAR_DAYS,
  MS_DAY,
} from '../web/quant.js';

let failed = 0;
let passed = 0;
const problems = [];

function ok(name, cond, detail = '') {
  if (cond) {
    passed++;
    console.log(`  ok   ${name}${detail ? ' — ' + detail : ''}`);
  } else {
    failed++;
    problems.push(`${name}${detail ? ' — ' + detail : ''}`);
    console.log(`  FAIL ${name}${detail ? ' — ' + detail : ''}`);
  }
}

const pc = (x, d = 2) => (x == null || !Number.isFinite(x) ? '—' : `${(x * 100).toFixed(d)}%`);

// ─────────────────────────────────────────── детерминированный Монте-Карло

// Генератор mulberry32 с фиксированным зерном: аудит должен быть воспроизводим.
function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// Пара нормальных из равномерных, преобразование Бокса — Мюллера.
function* normals(seed, n) {
  const u = rng(seed);
  for (let k = 0; k < n; k += 2) {
    const u1 = Math.max(u(), 1e-12);
    const u2 = u();
    const r = Math.sqrt(-2 * Math.log(u1));
    yield r * Math.cos(2 * Math.PI * u2);
    yield r * Math.sin(2 * Math.PI * u2);
  }
}

/**
 * Прямое моделирование цены сеттлмента под мерой Q и подсчёт нужных величин.
 * Возвращает вероятность срабатывания и ожидание выплаты на единицу вложения.
 */
function monteCarlo({ F, K, sigma, T, direction, i, n = 400_000, seed = 12345 }) {
  const vol = sigma * Math.sqrt(T);
  const drift = -0.5 * vol * vol;
  let trigger = 0;
  let payoff = 0;
  for (const z of normals(seed, n)) {
    const S = F * Math.exp(drift + vol * z);
    if (direction === 'BuyLow') {
      if (S <= K) trigger++;
      payoff += (1 + i) * Math.min(1, S / K);
    } else {
      if (S >= K) trigger++;
      payoff += ((1 + i) * Math.min(S, K)) / F;
    }
  }
  return { p: trigger / n, value: payoff / n, se: 0.5 / Math.sqrt(n) };
}


/**
 * Монте-Карло для профиля глубины: та же мера Q, но прямым моделированием.
 * Проверяет и среднюю потерю, и квантиль цены, то есть обе половины профиля.
 */
function monteCarloLoss({ F, K, sigma, T, n = 400_000, seed = 777 }) {
  const rnd = rng(seed);
  const v = sigma * Math.sqrt(T);
  const prices = new Float64Array(n);
  let loss = 0;
  for (let k = 0; k < n; k++) {
    const u1 = Math.max(rnd(), 1e-12);
    const z = Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * rnd());
    const s = F * Math.exp(v * z - (v * v) / 2);
    prices[k] = s;
    loss += Math.max(0, K - s);
  }
  prices.sort();
  // Средняя потеря в худших 5% исходов — прямо по смоделированным ценам.
  const worst = Math.floor(0.05 * n);
  let tail = 0;
  for (let k = 0; k < worst; k++) tail += Math.max(0, K - prices[k]);
  return { loss: loss / n / K, quantile: prices[Math.floor(0.05 * (n - 1))], es: tail / worst / K };
}

const DUR_RE = /^(\d+(?:\.\d+)?)([hd])$/i;
function durDays(text) {
  const m = DUR_RE.exec(String(text || ''));
  if (!m) return 1e9;
  return m[2].toLowerCase() === 'h' ? Number(m[1]) / 24 : Number(m[1]);
}

// ─────────────────────────────────────────── сбор живых данных

console.log('Загрузка живых данных…');
const now = Date.now();
const [products, options, spot, riskFree, riskFreeBtc] = await Promise.all([
  fetchProducts(),
  fetchOptionTickers(),
  fetchSpot(),
  fetchRiskFree('USDT'),
  fetchRiskFree('BTC'),
]);
const surface = buildSurface(options, now);
const quotes = new Map();
for (const p of products.filter((x) => x.status === 'Available')) {
  const q = await fetchQuote(p.productId);
  if (q) quotes.set(String(q.productId), q);
}
const [h1, h4, d1] = await Promise.all([fetchKlines('60', 4), fetchKlines('240', 3), fetchKlines('D', 3)]);
const history = new History({ 60: h1, 240: h4, D: d1 });

const opts = {
  products,
  quotes,
  now,
  spot,
  surface,
  history,
  riskFree,
  riskFreeBtc,
  // Сумма не введена: лимиты не отсекают, деньги строк — на 10 000 USDT.
  amount: 0,
  vip: true,
  measure: 'max',
  horizonDays: 90,
};
const buy = buildRows({ ...opts, direction: 'BuyLow' });
const sell = buildRows({ ...opts, direction: 'SellHigh' });

console.log(
  `спот ${spot.toFixed(2)} · продуктов ${products.length} · оферт Buy Low ${buy.length} · Sell High ${sell.length}\n`,
);

// ─────────────────────────────────────────── 1. Тайминг

console.log('── 1. Тайминг и начисление');
{
  let labelBad = 0;
  let cycleBad = [];
  let lockBad = 0;
  for (const p of products) {
    const t = productTiming(p, now);
    if (!t.labelMatches) labelBad++;
    // Цикл обязан быть больше начисления следующего цикла не больше чем на
    // сутки: дедлайн подписки общий и наступает раз в сутки. У недельных и
    // календарных серий начисление следующего цикла короче срока оферты.
    const extra = t.cycleDays - t.nextYieldDays;
    if (!(extra > 0 && extra <= 1.0001)) cycleBad.push(`${p.duration}: +${extra.toFixed(4)}д`);
    // Проверка осмысленна только для открытых окон: у закрытого продукта
    // подписаться уже нельзя, и остаток блокировки естественно короче срока.
    if (t.open && !(t.lockDays >= t.yieldDays)) lockBad++;
  }
  ok('окно начисления совпадает с меткой срока у всех продуктов', labelBad === 0, `расхождений ${labelBad}`);
  ok('простой между циклами в пределах суток у всех продуктов', cycleBad.length === 0, cycleBad.join(', ') || 'ок');
  ok('блокировка не короче начисления', lockBad === 0);

  const r = buy[0];
  const t = r.timing;
  ok(
    'эффективный APR = APY·D/L на живой строке',
    Math.abs(r.aprEff - (r.apy * t.yieldDays) / t.lockDays) < 1e-12,
    `${pc(r.aprEff)}`,
  );
  ok(
    'APR в цикле = APY·D_след/цикл на живой строке',
    Math.abs(r.aprChained - (r.apy * t.nextYieldDays) / t.cycleDays) < 1e-12,
    `${pc(r.aprChained)}`,
  );
  // Серии продуктов по расписанию, а не «завтра выйдет такой же».
  const kinds = new Map();
  for (const p of products) {
    const t2 = productTiming(p, now);
    kinds.set(`${p.duration}`, `${t2.cycleKind} ${t2.cycleDays.toFixed(2)}/${t2.nextYieldDays.toFixed(2)}`);
  }
  console.log(`       серии: ${[...kinds].map(([d, k]) => `${d} ${k}`).join(' · ')}`);
  const fridayBad = products.filter((p) => {
    const t2 = productTiming(p, now);
    if (t2.cycleKind === 'rolling') return false;
    // Независимо: следующий сеттлмент календарной серии — пятница в 07:59:59 UTC.
    const next = new Date(t2.settle + t2.cycleDays * MS_DAY);
    return next.getUTCDay() !== 5 || next.getUTCHours() !== new Date(t2.settle).getUTCHours();
  });
  ok('следующий сеттлмент календарных серий — пятница в то же время', fridayBad.length === 0, `нарушений ${fridayBad.length}`);
  // Только у скользящих серий: там следующий цикл — тот же срок плюс простой.
  // У календарных следующий цикл другой длины (57d → квартал 90/91), и после
  // переката, пока окно подписки длинное, APR в цикле законно выше.
  ok(
    'APR в цикле не выше эффективного у скользящих серий',
    buy.filter((x) => x.timing.cycleKind === 'rolling').every((x) => x.aprChained <= x.aprEff + 1e-12),
  );
  ok(
    'процент за срок = APY·D/365',
    buy.every((x) => Math.abs(x.i - (x.apy * x.timing.yieldDays) / YEAR_DAYS) < 1e-15),
  );
}

// ─────────────────────────────────────────── 2. Вероятности против Монте-Карло

console.log('\n── 2. Вероятность конвертации: аналитика против Монте-Карло');
{
  // Логнормальная часть: N(−d₂) на σ своего страйка против Монте-Карло той же
  // меры. Рабочая «P рын.» — из улыбки, она сверяется ниже отдельно.
  const sample = [...buy].sort((a, b) => a.pLognormal - b.pLognormal).filter((r) => r.sigma > 0);
  const picks = [sample[0], sample[Math.floor(sample.length / 4)], sample[Math.floor(sample.length / 2)], sample[sample.length - 1]];
  let worst = 0;
  for (const r of picks) {
    if (!r) continue;
    const mc = monteCarlo({ F: r.forward, K: r.strike, sigma: r.sigma, T: r.Teff, direction: 'BuyLow', i: r.i });
    const diff = Math.abs(mc.p - r.pLognormal);
    worst = Math.max(worst, diff);
    ok(
      `P(конв) логнормальная ${r.duration} страйк ${r.strike}`,
      diff < 4 * mc.se + 1e-4,
      `аналитика ${pc(r.pLognormal)}, Монте-Карло ${pc(mc.p)}, расхождение ${(diff * 100).toFixed(3)} п.п.`,
    );
  }
  ok('максимальное расхождение по вероятности мало', worst < 0.003, `${(worst * 100).toFixed(3)} п.п.`);

  // Вероятность из улыбки — производная цены пута по страйку. Эталон считается
  // отдельно: конечная разность цен по улыбке, сглаженной своей невзвешенной
  // квадратичной регрессией по десяти ближайшим котировкам (в панели — трикуб).
  const fitQuad = (pts, x0) => {
    let S0 = 0, S1 = 0, S2 = 0, S3 = 0, S4 = 0, T0 = 0, T1 = 0, T2 = 0;
    for (const { x, iv } of pts) {
      const u = x - x0;
      S0++; S1 += u; S2 += u * u; S3 += u ** 3; S4 += u ** 4; T0 += iv; T1 += iv * u; T2 += iv * u * u;
    }
    const A = [[S0, S1, S2], [S1, S2, S3], [S2, S3, S4]];
    const B = [T0, T1, T2];
    const det = (m) => m[0][0] * (m[1][1] * m[2][2] - m[1][2] * m[2][1]) - m[0][1] * (m[1][0] * m[2][2] - m[1][2] * m[2][0]) + m[0][2] * (m[1][0] * m[2][1] - m[1][1] * m[2][0]);
    const D = det(A);
    const c = [0, 1, 2].map((j) => det(A.map((row, i) => row.map((v, k) => (k === j ? B[i] : v)))) / D);
    return (x) => c[0] + c[1] * (x - x0) + c[2] * (x - x0) ** 2;
  };
  let worstSmile = 0;
  let worstSmileRow = '';
  let smileChecked = 0;
  for (const r of [...buy, ...sell].filter((x) => x.exactExpiry && x.sigma > 0)) {
    const e = surface.expiries.reduce((a, b) => (Math.abs(b.expiry - r.timing.settle) < Math.abs(a.expiry - r.timing.settle) ? b : a));
    const xK = Math.log(r.strike / e.forward);
    if (xK < e.smile[0].x || xK > e.smile[e.smile.length - 1].x) continue;
    const pts = [...e.smile].sort((a, b) => Math.abs(a.x - xK) - Math.abs(b.x - xK)).slice(0, 10);
    const f = fitQuad(pts, xK);
    const shift = r.sigma - f(xK);
    const px = (k) => black76Put(r.forward, k, f(Math.log(k / e.forward)) + shift, r.Teff);
    const h = r.strike * 1e-4;
    const dPut = (px(r.strike + h) - px(r.strike - h)) / (2 * h);
    const want = r.direction === 'BuyLow' ? dPut : 1 - dPut;
    if (Math.abs(want - r.pRN) > worstSmile) {
      worstSmile = Math.abs(want - r.pRN);
      worstSmileRow = `${r.duration} ${r.direction} ${r.strike}: ${pc(r.pRN)} против ${pc(want)}`;
    }
    smileChecked++;
  }
  // Допуск — один пункт: два сглаживателя (трикуб у панели, невзвешенный здесь)
  // законно расходятся на крутых суточных улыбках у денег. Ошибка в формуле
  // давала бы расхождение порядка самой поправки — до 8 п.п.
  ok(
    'P рын. = производная цены по отдельно сглаженной улыбке',
    smileChecked > 50 && worstSmile < 0.01,
    `строк ${smileChecked}, максимум расхождения ${(worstSmile * 100).toFixed(2)} п.п. (${worstSmileRow})`,
  );
  // Порядок вероятностей внутри лестниц — и рыночной, и нормированной истории.
  let pairs = 0;
  let monoBad = 0;
  for (const rows of [buy, sell]) {
    const by = new Map();
    for (const r of rows) {
      if (!by.has(r.productId)) by.set(r.productId, []);
      by.get(r.productId).push(r);
    }
    for (const list of by.values()) {
      const srt = [...list].sort((a, b) => a.strike - b.strike);
      for (let k = 1; k < srt.length; k++) {
        for (const key of ['pRN', 'pHistScaled']) {
          const a = srt[k - 1][key];
          const b = srt[k][key];
          if (a == null || b == null) continue;
          pairs++;
          if (srt[k].direction === 'BuyLow' ? b < a - 1e-12 : b > a + 1e-12) monoBad++;
        }
      }
    }
  }
  ok('вероятности монотонны внутри каждой лестницы', monoBad === 0, `пар соседей ${pairs}, нарушений ${monoBad}`);

  // Справедливая стоимость: аналитика против того же Монте-Карло.
  const r = picks[2];
  if (r) {
    const mc = monteCarlo({ F: r.forward, K: r.strike, sigma: r.sigma, T: r.Teff, direction: 'BuyLow', i: r.i });
    const df = Math.exp((-(riskFree ?? 0) * r.timing.lockDays) / YEAR_DAYS);
    ok(
      'справедливая стоимость против Монте-Карло',
      Math.abs(mc.value * df - r.fairValue) < 5e-4,
      `аналитика ${r.fairValue.toFixed(6)}, Монте-Карло ${(mc.value * df).toFixed(6)}`,
    );
  }

  // Sell High: вероятность продажи должна дополнять вероятность падения ниже страйка.
  const s = sell.find((x) => x.sigma > 0 && Number.isFinite(x.pRN));
  if (s) {
    const mc = monteCarlo({ F: s.forward, K: s.strike, sigma: s.sigma, T: s.Teff, direction: 'SellHigh', i: s.i });
    ok(
      `P(продажи) логнормальная ${s.duration} страйк ${s.strike}`,
      Math.abs(mc.p - s.pLognormal) < 4 * mc.se + 1e-4,
      `аналитика ${pc(s.pLognormal)}, Монте-Карло ${pc(mc.p)}`,
    );
  }
}

// ─────────────────────────────────────────── 3. Волатильность оферты

console.log('\n── 3. Волатильность оферты и премия');
{
  let bad = 0;
  let worstResidual = 0;
  // Дисконт за срок блокировки по альтернативной ставке — тот же, что в оценке.
  const dfOf = (r, rate) => Math.exp((-(rate ?? 0) * r.timing.lockDays) / YEAR_DAYS);
  for (const r of buy) {
    if (!(r.offerVol > 0)) continue;
    // По определению: Put(σ оферты)/K = DF − 1/(1+i). Часть процента — просто
    // стоимость денег за срок блокировки, за опцион платится только остаток.
    const target = r.strike * (dfOf(r, riskFree) - 1 / (1 + r.i));
    const price = black76Put(r.forward, r.strike, r.offerVol, r.Teff);
    const residual = Math.abs(price - target) / r.strike;
    worstResidual = Math.max(worstResidual, residual);
    if (residual > 1e-6) bad++;
  }
  ok('волатильность оферты решает своё уравнение', bad === 0, `максимальная невязка ${worstResidual.toExponential(2)}`);
  // Оферта ниже альтернативной ставки: правая часть уравнения не превышает
  // внутреннюю стоимость, и σ у неё нет. Признак обязан совпадать с прямым счётом.
  const belowBad = buy.filter((r) => {
    const rhs = r.strike * (dfOf(r, riskFree) - 1 / (1 + r.i));
    const want = !(rhs > Math.max(0, r.strike - r.forward) + 1e-12);
    return Boolean(r.belowRiskFree) !== want || (want && r.offerVol != null);
  });
  ok(
    'признак «ниже альт. ставки» совпадает с прямым счётом',
    belowBad.length === 0,
    `помечено ${buy.filter((r) => r.belowRiskFree).length} из ${buy.length}, нарушений ${belowBad.length}`,
  );

  let signBad = [];
  for (const r of buy) {
    if (r.volEdge == null || r.edgeApr == null) continue;
    // Знаки премии по волатильности и по доходности обязаны совпадать: обе
    // теперь учитывают стоимость денег. Расхождение допустимо только в полосе
    // второго порядка: премия в деньгах дисконтирует и опционную ногу,
    // (1+i)·DF·(1−P/K), а уравнение σ берёт цену опциона как выручку сегодня.
    // Ширина полосы — (1+i)·P/K·(1−DF) в годовых на срок блокировки.
    const df = dfOf(r, riskFree);
    const band = ((1 + r.i) * (black76Put(r.forward, r.strike, r.sigma, r.Teff) / r.strike) * (1 - df) * YEAR_DAYS) / r.timing.lockDays;
    if (Math.sign(r.volEdge) !== Math.sign(r.edgeApr) && Math.abs(r.edgeApr) > band + 1e-9 && Math.abs(r.volEdge) > 1e-9) {
      signBad.push(`${r.duration}/${r.strike}: σ ${pc(r.volEdge)} против APR ${pc(r.edgeApr)}`);
    }
  }
  ok('знаки премии по волатильности и по доходности согласованы', signBad.length === 0, signBad.slice(0, 3).join('; ') || 'ок');

  // Кривая «эквивалент цены опциона» на графике лестницы. Проверяем, что она
  // действительно получена из цены опциона, а не из чего-то ещё: обратный
  // пересчёт ставки в цену пута обязан вернуть исходную цену.
  let fairBad = 0;
  let fairWorst = 0;
  for (const r of buy) {
    if (!Number.isFinite(r.fairAprEff) || !(r.sigma > 0)) continue;
    const iFair = (r.fairAprEff * r.timing.lockDays) / YEAR_DAYS;
    const priceFromRate = r.strike * (dfOf(r, riskFree) - 1 / (1 + iFair));
    const priceDirect = black76Put(r.forward, r.strike, r.sigma, r.Teff);
    const rel = Math.abs(priceFromRate - priceDirect) / r.strike;
    fairWorst = Math.max(fairWorst, rel);
    if (rel > 1e-9) fairBad++;
  }
  ok('кривая справедливой ставки восстанавливает цену опциона', fairBad === 0, `максимальная невязка ${fairWorst.toExponential(2)}`);

  // Взаимное расположение двух кривых обязано совпадать со знаком премии:
  // ставка Bybit ниже справедливой ровно тогда, когда премия отрицательна.
  const orderBad = buy.filter(
    (r) =>
      Number.isFinite(r.fairAprEff) &&
      Number.isFinite(r.aprEff) &&
      Number.isFinite(r.volEdge) &&
      Math.abs(r.aprEff - r.fairAprEff) > 1e-9 &&
      Math.sign(r.aprEff - r.fairAprEff) !== Math.sign(r.volEdge),
  );
  ok('положение кривых согласовано со знаком премии', orderBad.length === 0, `расхождений ${orderBad.length}`);

  const sellSign = sell.filter((r) => {
    if (r.offerVol == null) return false;
    const target = r.forward * (dfOf(r, riskFreeBtc) - 1 / (1 + r.i));
    return Math.abs(black76Call(r.forward, r.strike, r.offerVol, r.Teff) - target) / r.forward > 1e-6;
  });
  ok('волатильность оферты Sell High решает своё уравнение', sellSign.length === 0, `нарушений ${sellSign.length}`);
}

// ─────────────────────────────────────────── 4. Поверхность волатильности

console.log('\n── 4. Поверхность волатильности');
{
  ok('экспирации собраны', surface.expiries.length >= 5, `${surface.expiries.length}`);
  let monoBad = 0;
  for (const e of surface.expiries) {
    for (let k = 1; k < e.smile.length; k++) if (e.smile[k].x <= e.smile[k - 1].x) monoBad++;
  }
  ok('улыбка упорядочена по страйкам', monoBad === 0);

  // Полная дисперсия обязана расти со сроком: иначе поверхность допускает
  // календарный арбитраж, и интерполяция даёт мнимую волатильность.
  let varBad = [];
  for (let T = 2 / 365; T < 0.9; T *= 1.6) {
    const a = volAt(surface, spot, spot, T);
    const b = volAt(surface, spot, spot, T * 1.6);
    if (a != null && b != null && b * b * T * 1.6 < a * a * T - 1e-9) {
      varBad.push(`T=${(T * 365).toFixed(1)}д`);
    }
  }
  ok('полная дисперсия не убывает со сроком (нет календарного арбитража)', varBad.length === 0, varBad.join(', ') || 'ок');

  const exact = buy.filter((r) => r.exactExpiry).length;
  ok('часть офёрт попадает точно в котируемую экспирацию', exact > 0, `${exact} из ${buy.length}`);

  let fwdBad = 0;
  for (const r of buy) if (!(r.forward > 0) || Math.abs(r.forward / spot - 1) > 0.5) fwdBad++;
  ok('форварды в разумных пределах', fwdBad === 0);
}

// ─────────────────────────────────────────── 5. Фронт Парето полным перебором

console.log('\n── 5. Фронт Парето: сверка с полным перебором');
{
  // Альтернативная ставка — точка фронта при нулевом риске: «держать USDT».
  // Оферты ниже неё (или без σ из-за неё) доминированы бездействием.
  const usdtPoint = { aprEff: riskFree ?? 0, pConv: 0 };
  const usable = buy.filter((r) => Number.isFinite(r.pConv) && Number.isFinite(r.aprEff) && !r.belowRiskFree);
  // Доминирование: строго не хуже по обоим и строго лучше хотя бы по одному.
  const dominated = (a) =>
    [usdtPoint, ...usable].some((b) => b !== a && b.aprEff >= a.aprEff && b.pConv <= a.pConv && (b.aprEff > a.aprEff || b.pConv < a.pConv));

  const bruteFront = usable.filter((r) => !dominated(r));
  const modelFront = usable.filter((r) => r.pareto);

  const missing = bruteFront.filter((r) => !r.pareto);
  const extra = modelFront.filter((r) => dominated(r));
  ok('во фронте нет доминируемых оферт', extra.length === 0, `лишних ${extra.length}`);
  ok(
    'фронт совпадает с полным перебором',
    missing.length === 0,
    missing.length ? `пропущено ${missing.length}: ${missing.slice(0, 3).map((r) => `${r.duration}/${r.strike}`).join(', ')}` : `${modelFront.length} строк`,
  );

  // Каждая оферта вне фронта обязана быть побита кем-то из фронта или USDT.
  const uncovered = usable.filter(
    (a) => !a.pareto && ![usdtPoint, ...modelFront].some((b) => b.aprEff >= a.aprEff && b.pConv <= a.pConv),
  );
  ok('каждая оферта вне фронта побита офертой с фронта', uncovered.length === 0, `непокрытых ${uncovered.length}`);

  // Перекошенная оферта не может быть на фронте по построению: соседний страйк
  // того же продукта даёт и большую ставку, и меньший риск.
  ok(
    'перекосы лестницы не попадают на фронт',
    buy.filter((r) => r.laddered && r.pareto).length === 0,
    `перекошенных всего ${buy.filter((r) => r.laddered).length}`,
  );

  const steps = frontierWithMargins(buy);
  ok('фронт отсортирован по возрастанию риска', steps.every((r, k) => k === 0 || r.pConv >= steps[k - 1].pConv));
  ok('доходность вдоль фронта не убывает', steps.every((r, k) => k === 0 || r.aprEff >= steps[k - 1].aprEff - 1e-12));
  // Цена шага — только между строками одного срока: между сроками она обманывала.
  let margBad = 0;
  let priced = 0;
  for (let k = 0; k < steps.length; k++) {
    let prev = null;
    for (let j = 0; j < k; j++) if (steps[j].duration === steps[k].duration) prev = steps[j];
    if (!prev) {
      if (steps[k].marginal !== null) margBad++;
      continue;
    }
    priced++;
    const expected = (steps[k].aprEff - prev.aprEff) / (steps[k].pConv - prev.pConv);
    if (Math.abs(steps[k].marginal - expected) > 1e-9) margBad++;
  }
  ok('цена шага считается только внутри одного срока и верно', margBad === 0, `шагов внутри срока ${priced} из ${steps.length}`);
}

// ─────────────────────────────────────────── 6. Якоря

console.log('\n── 6. Якоря: сверка с полным перебором');
{
  const anchors = pickAnchors(buy, { measure: opts.measure, riskFree });
  // Якорь не берёт оферту ниже альтернативной ставки: её доминирует «держать USDT».
  // Матожидание к тому же не берётся по короткой исторической выборке (мера здесь
  // «худшая из двух»): меньше MIN_INDEPENDENT_WINDOWS независимых окон.
  const thinHist = (r) => r.histInfo != null && r.histInfo.independent < MIN_INDEPENDENT_WINDOWS;
  const val = (r, key) => (key === 'edge' || key === 'paid' ? r.pay?.[key] : r[key]);
  const maxBy = (key) =>
    buy
      .filter((r) => Number.isFinite(val(r, key)) && !r.belowRiskFree && !(key === 'expNet' && thinHist(r)))
      .reduce((a, b) => (val(b, key) > val(a, key) ? b : a));

  for (const [id, key] of [
    ['edge', 'edge'],
    ['paid', 'paid'],
    ['money', 'edgeApr'],
    ['expected', 'expNet'],
    ['yield', 'aprEff'],
  ]) {
    const brute = maxBy(key);
    const got = anchors[id]?.row;
    ok(
      `якорь ${id} = максимум по ${key}`,
      got && Math.abs(val(got, key) - val(brute, key)) < 1e-12,
      `${got?.duration}/${got?.strike} ${pc(got && val(got, key))} против ${brute.duration}/${brute.strike} ${pc(val(brute, key))}`,
    );
  }

  if (anchors.expected) {
    ok(
      'пометка «ниже альт. ставки» у матожидания соответствует сравнению',
      Boolean(anchors.expected.belowAlt) === anchors.expected.value < riskFree,
      `${pc(anchors.expected.value)} против ${pc(riskFree)}`,
    );
  }

  // Проверка на скрытую ловушку: якорь может оказаться доминируемой офертой.
  const usable = buy.filter((r) => Number.isFinite(r.pConv) && Number.isFinite(r.aprEff));
  for (const [id, a] of Object.entries(anchors)) {
    if (!a) continue;
    const r = a.row;
    const better = usable.filter(
      (b) => b !== r && b.aprEff >= r.aprEff && b.pConv <= r.pConv && (b.aprEff > r.aprEff || b.pConv < r.pConv),
    );
    // Доминируемый якорь — не ошибка, но панель обязана об этом предупреждать.
    ok(
      `якорь ${id}: признак доминирования выставлен корректно`,
      Boolean(a.dominator) === better.length > 0,
      better.length ? `доминируется ${better.length} офертами, предупреждение ${a.dominator ? 'есть' : 'ОТСУТСТВУЕТ'}` : 'на фронте',
    );
    if (a.dominator) {
      console.log(
        `       якорь ${id} (${r.duration}/${r.strike}, APR ${pc(r.aprEff)}, P ${pc(r.pConv)}, страйк ${pc(r.moneyness)} от спота) ` +
          `побит ${a.dominator.duration}/${a.dominator.strike} (APR ${pc(a.dominator.aprEff)}, P ${pc(a.dominator.pConv)}, ` +
          `страйк ${pc(a.dominator.moneyness)} от спота)`,
      );
    }
  }
}

// ─────────────────────────────────────────── 7. Блок «Оптимальные Buy Low»

console.log('\n── 7. Отбор в блок «Оптимальные Buy Low»');
{
  for (const maxP of [0.05, 0.09, 0.15, 0.3]) {
    const best = pickBest({ rows: buy, maxP });
    const overThreshold = best.filter((r) => r.pConv > maxP);
    ok(`порог ${pc(maxP, 0)}: ни одна карточка не превышает порог`, overThreshold.length === 0, `${best.length} карточек`);

    // Внутри порога фронт подмножества обязан совпадать с глобальным фронтом,
    // ограниченным этим порогом: доминирующая оферта всегда имеет меньший риск,
    // а значит тоже проходит фильтр.
    const within = buy.filter((r) => Number.isFinite(r.pConv) && r.pConv <= maxP && Number.isFinite(r.aprEff));
    const globalFrontWithin = within.filter((r) => r.pareto);
    const shownFront = best.filter((r) => r.pareto);
    const missing = globalFrontWithin.filter((r) => !best.includes(r) && globalFrontWithin.length <= 6);
    ok(
      `порог ${pc(maxP, 0)}: фронт внутри порога совпадает с глобальным`,
      missing.length === 0,
      `на фронте внутри порога ${globalFrontWithin.length}, показано ${shownFront.length}`,
    );
    ok(`порог ${pc(maxP, 0)}: в блоке только оферты с фронта`, best.every((r) => r.pareto));

    // Карточки идут от осторожных к доходным.
    const sorted = best.every((r, k) => k === 0 || best[k - 1].pConv <= r.pConv);
    ok(`порог ${pc(maxP, 0)}: карточки упорядочены от осторожных к доходным`, sorted);

    // Максимум доходности внутри порога обязан присутствовать — но именно как
    // одна из карточек, а не как весь блок.
    const onFront = within.filter((r) => r.pareto && Number.isFinite(r.aprEff));
    if (onFront.length) {
      const topApr = onFront.reduce((a, b) => (b.aprEff > a.aprEff ? b : a));
      ok(
        `порог ${pc(maxP, 0)}: максимум доходности показан и подписан`,
        best.includes(topApr) && (topApr.bestTag ?? '').includes('максимум доходности'),
        `${topApr.duration}/${topApr.strike} ${pc(topApr.aprEff)}`,
      );
      const priced = onFront.filter((r) => Number.isFinite(r.pay?.edge));
      if (priced.length) {
        const top = priced.reduce((a, b) => (b.pay.edge > a.pay.edge ? b : a));
        // «Ближе всех» — утверждение обо всём рынке: ярлык есть тогда и только тогда,
        // когда ближе нет ни одной пригодной оферты.
        const closer = buy.filter((r) => !r.quoteStale && !r.optionsStale && !r.noQuotes && !r.laddered && r.pay?.edge > top.pay.edge).length;
        const tag = top.pay.edge > 0 ? 'наибольшее преимущество' : 'ближе всех к окупаемости';
        const want = top.pay.edge > 0 || closer === 0;
        ok(
          `порог ${pc(maxP, 0)}: ярлык «${tag}» — ${want ? 'у лучшей по «платят − нужно»' : 'не ставится, есть оферты ближе'}`,
          best.includes(top) && best.some((r) => (r.bestTag ?? '').includes(tag)) === want && (!want || top.bestTag.includes(tag)),
          `${top.duration}/${top.strike} ${pc(top.pay.edge)}, ближе ${closer}`,
        );
      }
      // Главная регрессия, ради которой блок и переделан: шесть карточек
      // подряд с верхнего края прятали всю осторожную часть фронта.
      if (onFront.length > 6) {
        const span = Math.max(...best.map((r) => r.pConv)) - Math.min(...best.map((r) => r.pConv));
        const full = Math.max(...onFront.map((r) => r.pConv)) - Math.min(...onFront.map((r) => r.pConv));
        ok(
          `порог ${pc(maxP, 0)}: карточки покрывают размах фронта, а не его край`,
          span > full * 0.8,
          `размах карточек ${pc(span)} против ${pc(full)} у фронта из ${onFront.length} точек`,
        );
      }
    }
  }
}

// ─────────────────────────────────────────── 8. Согласованность строк

console.log('\n── 8. Внутренняя согласованность строк');
{
  let badMoneyness = 0;
  let badZ = 0;
  let badMoney = 0;
  let badProb = 0;
  for (const r of buy) {
    if (Math.abs(r.moneyness - (r.strike / spot - 1)) > 1e-12) badMoneyness++;
    // Страйк Buy Low котируется ниже цены на момент котировки, но спот идёт
    // потоком и за секунды может опуститься ниже страйка. Ловим только заметное
    // превышение, а не эту неизбежную рассинхронизацию.
    if (r.moneyness > 0.005) badZ++;
    if (r.money) {
      const expected = 10000 * (1 + r.i);
      if (Math.abs(r.money.payoutUsdt - expected) > 1e-9) badMoney++;
      if (Math.abs(r.money.btcIfConverted - expected / r.strike) > 1e-12) badMoney++;
    }
    if (r.pRN != null && (r.pRN < 0 || r.pRN > 1)) badProb++;
    if (r.pHist != null && (r.pHist < 0 || r.pHist > 1)) badProb++;
  }
  ok('удалённость от спота посчитана верно', badMoneyness === 0);
  ok('страйки Buy Low не выше спота более чем на 0.5%', badZ === 0, `нарушений ${badZ}`);
  ok('денежные величины согласованы со ставкой', badMoney === 0);
  ok('вероятности лежат в [0,1]', badProb === 0);

  // Осторожный режим берёт максимум там, где историческая оценка опирается на
  // достаточную выборку, и только рыночную там, где не опирается. Подробные
  // проверки обеих ветвей — в разделе 9.
  const measured = buy.filter((r) => r.pRN != null && r.pHist != null);
  const useMax = measured.every((r) => {
    const thinRow = r.histInfo != null && r.histInfo.independent < 30;
    const h = r.pHistScaled ?? r.pHist;
    const want = thinRow ? r.pRN : Math.max(r.pRN, h);
    return Math.abs(r.pConv - want) < 1e-12;
  });
  ok('осторожный режим учитывает вес исторической выборки', useMax, `проверено строк ${measured.length}`);

  // Монотонность внутри одного продукта: дальше страйк — ниже риск и ниже ставка.
  const byProduct = new Map();
  for (const r of buy) {
    if (!byProduct.has(r.productId)) byProduct.set(r.productId, []);
    byProduct.get(r.productId).push(r);
  }
  let monoP = [];
  let monoApr = [];
  for (const [pid, list] of byProduct) {
    const s = [...list].sort((a, b) => a.strike - b.strike);
    for (let k = 1; k < s.length; k++) {
      if (s[k].pRN != null && s[k - 1].pRN != null && s[k].pRN < s[k - 1].pRN - 1e-9) monoP.push(pid);
      if (s[k].apy < s[k - 1].apy - 1e-9) monoApr.push(`${s[k].duration}/${s[k].strike}`);
    }
  }
  ok('внутри продукта риск растёт со страйком', monoP.length === 0, `нарушений ${monoP.length}`);
  // Это свойство котировок биржи, а не расчёта: на длинных сроках Bybit
  // регулярно выдаёт лестницы, где более рискованный страйк платит меньше.
  // Панель такие оферты помечает, поэтому здесь достаточно учёта.
  const flagged = buy.filter((r) => r.laddered).length;
  ok(
    'перекосы лестницы найдены и помечены',
    flagged >= monoApr.length,
    `нарушений монотонности ${monoApr.length}, помечено оферт ${flagged}`,
  );
  console.log(
    `       примеры: ${monoApr.slice(0, 3).join(', ') || 'нет'} · доля помеченных ${((flagged / buy.length) * 100).toFixed(1)}%`,
  );
}

// ─────────────────────────────────────────── 9. Историческая мера

console.log('\n── 9. Историческая мера');
{
  const withHist = buy.filter((r) => r.histInfo);
  ok('историческая оценка посчитана для всех строк', withHist.length === buy.length, `${withHist.length} из ${buy.length}`);
  const thin = withHist.filter((r) => r.histInfo.independent < 20);
  console.log(
    `       глубина выборки: минимум ${Math.min(...withHist.map((r) => r.histInfo.independent)).toFixed(0)} ` +
      `независимых окон, строк с выборкой тоньше 20 окон: ${thin.length}`,
  );
  let shortfallBad = 0;
  for (const r of buy) {
    if (r.shortfall == null) continue;
    if (r.shortfall < 0 || r.shortfall > 1) shortfallBad++;
    // Ожидаемая потеря не может быть больше вероятности её наступления.
    if (r.pHist != null && r.shortfall > r.pHist + 1e-9) shortfallBad++;
  }
  ok('ожидаемая потеря не превышает вероятность конвертации', shortfallBad === 0, `нарушений ${shortfallBad}`);

  const scaled = buy.filter((r) => r.pHistScaled != null);
  ok(
    'нормированная историческая мера лежит в [0,1]',
    scaled.every((r) => r.pHistScaled >= 0 && r.pHistScaled <= 1),
    `строк ${scaled.length} из ${buy.length}`,
  );
  let monoScaled = 0;
  const groups = new Map();
  for (const r of scaled) {
    if (!groups.has(r.productId)) groups.set(r.productId, []);
    groups.get(r.productId).push(r);
  }
  for (const list of groups.values()) {
    const srt = [...list].sort((a, b) => a.strike - b.strike);
    for (let k = 1; k < srt.length; k++) if (srt[k].pHistScaled < srt[k - 1].pHistScaled - 1e-12) monoScaled++;
  }
  ok('нормированная мера растёт со страйком внутри продукта', monoScaled === 0, `нарушений ${monoScaled}`);
  const shrunk = scaled.filter((r) => r.pHistScaled < r.pHist).length;
  console.log(`       нормировка снизила вероятность у ${shrunk} строк из ${scaled.length}`);

  // Осторожный режим не должен опираться на историческую частоту там, где она
  // построена на горстке независимых окон.
  const thinSample = buy.filter((r) => r.histInfo && r.histInfo.independent < 30 && r.pRN != null && r.pHist != null);
  const thickSample = buy.filter((r) => r.histInfo && r.histInfo.independent >= 30 && r.pRN != null && r.pHist != null);
  ok(
    'тонкая историческая выборка исключена из осторожной оценки',
    thinSample.every((r) => Math.abs(r.pConv - r.pRN) < 1e-12),
    `строк с тонкой выборкой ${thinSample.length}`,
  );
  ok(
    'на плотной выборке осторожная оценка берёт максимум',
    thickSample.every((r) => Math.abs(r.pConv - Math.max(r.pRN, r.pHistScaled ?? r.pHist)) < 1e-12),
    `строк с плотной выборкой ${thickSample.length}`,
  );
}

// ─────────────────────────────────────────── 10. Блок Sell High

console.log('\n── 10. Sell High: себестоимость, безубыток, отбор');
{
  // Сценарий, который реально бывает: конвертация случилась выше рынка.
  const convStrike = spot * 1.06;
  const convApy = 0.4;
  const convDays = 1;
  const basis = basisFromConversion(convStrike, convApy, convDays);
  const qty = 0.2;

  // Себестоимость: за A долларов пришло A(1+i)/K монет, значит цена монеты K/(1+i).
  const iConv = interestRate(convApy, convDays);
  const spent = 10000;
  const gotBtc = (spent * (1 + iConv)) / convStrike;
  ok(
    'себестоимость = потрачено / получено',
    Math.abs(basis - spent / gotBtc) < 1e-9,
    `${basis.toFixed(2)} против ${(spent / gotBtc).toFixed(2)}`,
  );
  ok('себестоимость ниже страйка конвертации', basis < convStrike);

  const analyzed = analyzeSellHigh({ rows: sell, basis, qty, spot, history, measure: 'max' });

  // Признак безубыточности обязан совпадать с прямым сравнением денег.
  let flagBad = [];
  for (const r of analyzed) {
    const revenue = qty * (1 + r.i) * r.strike;
    const cost = qty * basis;
    const byMoney = revenue >= cost - 1e-9;
    if (byMoney !== r.profitable) flagBad.push(`${r.duration}/${r.strike}`);
  }
  ok('признак безубытка совпадает с прямым счётом денег', flagBad.length === 0, flagBad.slice(0, 3).join(', ') || 'ок');

  // Порог безубытка обязан быть ровно той точкой, где прибыль обращается в ноль.
  let beBad = 0;
  for (const r of analyzed) {
    const atBreakeven = qty * (1 + r.i) * r.breakeven - qty * basis;
    if (Math.abs(atBreakeven) > 1e-6) beBad++;
  }
  ok('на пороге безубытка прибыль равна нулю', beBad === 0, `нарушений ${beBad}`);

  ok(
    'выручка и прибыль согласованы',
    analyzed.every(
      (r) => Math.abs(r.usdtIfSold - qty * (1 + r.i) * r.strike) < 1e-9 && Math.abs(r.profitUsdt - (r.usdtIfSold - qty * basis)) < 1e-9,
    ),
  );
  ok(
    'запас над порогом согласован с прибылью по знаку',
    analyzed.every((r) => Math.sign(r.cushion) === Math.sign(r.profitUsdt) || Math.abs(r.profitUsdt) < 1e-6),
  );

  // Выплата Sell High: проданный колл. Сверяем оценку с Монте-Карло.
  const s = analyzed.find((r) => r.sigma > 0 && r.i > 0);
  if (s) {
    const mc = monteCarlo({ F: s.forward, K: s.strike, sigma: s.sigma, T: s.Teff, direction: 'SellHigh', i: s.i });
    // Дисконт Sell High идёт по ставке заимствования BTC: выплата уже
    // нормирована на форвард, и долларовая ставка в неё не входит.
    const df = Math.exp((-(riskFreeBtc ?? 0) * s.timing.lockDays) / YEAR_DAYS);
    ok(
      'справедливая стоимость Sell High против Монте-Карло',
      Math.abs(mc.value * df - s.fairValue) < 1e-3,
      `аналитика ${s.fairValue.toFixed(6)}, Монте-Карло ${(mc.value * df).toFixed(6)}`,
    );
  }

  // Ожидаемая доходность Sell High обязана считаться от стоимости биткоина,
  // а не от единицы: иначе теряется весь исторический дрейф цены. И считаться
  // она обязана по ТОЙ ЖЕ серии, из которой взята вероятность: сырая и
  // нормированная выборки описывают разные рынки.
  const withHist = analyzed.filter((r) => r.expNetApr != null && r.shortfall != null);
  let driftBad = 0;
  let seriesBad = 0;
  for (const r of withHist.slice(0, 40)) {
    const h = history.returns(r.timing.tauDays);
    const meanGross = h ? empiricalMeanGross(h.sorted) : null;
    if (meanGross == null) continue;
    const expected = (((1 + r.i) * (meanGross - r.shortfall) - 1) * YEAR_DAYS) / r.timing.lockDays;
    if (Math.abs(expected - r.expNetApr) > 1e-9) driftBad++;
    // Нормированная серия обязана давать свой собственный shortfall и своё EV.
    const sc = history.scaled(r.timing.tauDays, r.sigmaAtm, r.Teff, r.forward / spot);
    if (sc) {
      const mg = empiricalMeanGross(sc);
      const want = (((1 + r.i) * (mg - r.shortfallScaled) - 1) * YEAR_DAYS) / r.timing.lockDays;
      if (!(Math.abs(want - r.expNetAprScaled) < 1e-9)) seriesBad++;
    }
  }
  ok('ожидаемая доходность Sell High учитывает дрейф цены', driftBad === 0, `нарушений ${driftBad}`);
  ok('нормированная серия даёт своё EV, а не чужое', seriesBad === 0, `нарушений ${seriesBad}`);

  // Циклы до безубытка: рост количества монет обязан закрывать разрыв.
  let recBad = [];
  for (const r of analyzed) {
    const rec = r.recovery;
    if (rec.cycles == null || rec.cycles === 0) continue;
    // Первый цикл начисляет срок оферты, следующие — начисление своего цикла.
    const i1 = (r.apy * r.timing.nextYieldDays) / YEAR_DAYS;
    const grown = (1 + r.i) * (1 + i1) ** (rec.cycles - 1);
    if (grown < basis / spot - 1e-9) recBad.push(`${r.duration}/${r.strike}`);
    const fewer = rec.cycles > 1 ? (1 + r.i) * (1 + i1) ** (rec.cycles - 2) : 0;
    if (fewer >= basis / spot) recBad.push(`${r.duration}/${r.strike}: лишний цикл`);
    // Длительность обязана учитывать простой между окнами подписки.
    const expectedDays = r.timing.lockDays + (rec.cycles - 1) * r.timing.cycleDays;
    if (Math.abs(rec.days - expectedDays) > 1e-9) recBad.push(`срок ${r.duration}`);
  }
  ok('циклы до безубытка закрывают разрыв и учитывают простой', recBad.length === 0, recBad.slice(0, 3).join(', ') || 'ок');

  // Горизонт, на котором построен весь блок выхода.
  const H = 90;

  // Отбор в режиме выхода: фронт по максимуму обеих величин.
  const best = pickBestSell({ rows: analyzed });
  // Выход — от шанса 20% у безубыточной живой оферты, которая хоть что-то платит
  // за риск; шанс меньше — оба набора; шанса нет — ожидание.
  const junk = (r) => r.belowRiskFree || (Number.isFinite(r.pay?.paid) && r.pay.paid < 0.25);
  const exits = analyzed.filter((r) => r.profitable && !r.quoteStale && r.timing.tauDays <= H);
  const exitP = Math.max(0, ...exits.filter((r) => !junk(r)).map((r) => r.pExitHorizon));
  ok('режим определён верно', best.mode === (exitP >= 0.2 ? 'exit' : exits.some((r) => r.pExitHorizon > 0) ? 'both' : 'wait'), `${best.mode}, лучший шанс ${pc(exitP, 1)}`);
  ok('в любом режиме карточки рассчитаются внутри горизонта', best.rows.every((r) => r.timing.tauDays <= H), `карточек ${best.rows.length}`);
  if (best.mode === 'exit') {
    ok('в режиме выхода показаны только безубыточные', best.rows.every((r) => r.profitable));
    const pool = analyzed.filter(
      (r) => r.profitable && Number.isFinite(r.profitAxis) && r.pExitHorizon > 0,
    );
    const dominated = (a) =>
      pool.some(
        (b) =>
          b !== a &&
          b.profitAxis >= a.profitAxis &&
          b.pExitHorizon >= a.pExitHorizon &&
          (b.profitAxis > a.profitAxis || b.pExitHorizon > a.pExitHorizon),
      );
    const brute = pool.filter((r) => !dominated(r));
    const model = pool.filter((r) => r.sellPareto);
    ok(
      'фронт выхода совпадает с полным перебором',
      brute.length === model.length && brute.every((r) => r.sellPareto),
      `перебор ${brute.length}, модель ${model.length}`,
    );

    // Главная регрессия этого блока: равномерный срез по номеру строки не знал
    // ни об одной метрике и перешагивал и чемпиона по скорости выхода, и лучший
    // типичный исход. Оба лежат в середине фронта, куда номера 0, len/5, 2·len/5
    // просто не попадают. Проверяем каждый именованный ответ явно.
    const reach = analyzed.filter((r) => r.profitable && !r.quoteStale && !junk(r) && r.pExitHorizon >= 0.2);
    const onFront = reach.filter((r) => r.sellPareto);
    // «Быстрее всего» — наименьшее ожидание среди ВСЕХ с шансом от 20%; остальные
    // ярлыки — по фронту.
    const named = [
      ['быстрее всего', 'expExitDays', -1, reach],
      ['наибольшая ожидаемая прибыль', 'exitSpeed', 1, onFront],
      ['меньше всего теряет к удержанию', 'vsHold', 1, onFront],
      ['дороже всего', 'profitAxis', 1, onFront],
    ];
    for (const [tag, key, sign, from] of named) {
      const pool2 = from.filter((r) => Number.isFinite(r[key]));
      if (!pool2.length) continue;
      const champ = pool2.reduce((a, b) => (sign * (b[key] - a[key]) > 0 ? b : a));
      ok(
        `ярлык «${tag}» — у действительного лидера`,
        best.rows.includes(champ) && (champ.bestTag ?? '').includes(tag),
        `${champ.duration}/${champ.strike} ${key}=${key === 'expExitDays' ? champ[key].toFixed(1) : pc(champ[key])}, ярлык «${champ.bestTag ?? '—'}»`,
      );
    }
    ok('в режиме выхода у каждой карточки шанс от 20%', best.rows.every((r) => r.pExitHorizon >= 0.2));
    // Сид у reduce не ставим: строка без конечного шанса выйти прошла бы через
    // все сравнения нетронутой и подменила бы победителя на первую попавшуюся.
    const surePool = onFront.filter((r) => Number.isFinite(r.pExitHorizon));
    if (surePool.length) {
      const surest = surePool.reduce((a, b) => (b.pExitHorizon > a.pExitHorizon ? b : a));
      ok(
        'самый вероятный выход показан и подписан',
        best.rows.includes(surest) && (surest.bestTag ?? '').includes('вернее всего'),
        `${surest.duration}/${surest.strike} шанс ${pc(surest.pExitHorizon, 1)}, ярлык «${surest.bestTag ?? '—'}»`,
      );
    }

    // Добор карточек не должен сбиваться в кучу у краёв, занятых именованными
    // ответами. Меряем это двумя способами: разными страйками и равномерностью
    // покрытия оси. Первая версия правки давала три карточки на одном страйке.
    if (best.rows.length >= 4) {
      const strikes = new Set(best.rows.map((r) => r.strike));
      ok(
        'карточки выхода не дублируют страйк',
        strikes.size >= Math.min(best.rows.length, 4),
        `разных страйков ${strikes.size} из ${best.rows.length}`,
      );
      const ps = best.rows.map((r) => r.pExitHorizon).filter(Number.isFinite).sort((a, b) => a - b);
      const span = ps[ps.length - 1] - ps[0];
      const gaps = ps.slice(1).map((v, k) => v - ps[k]);
      // Ни один разрыв не должен съедать больше половины размаха: именно так
      // выглядит «все карточки в одном углу, а середина потеряна».
      ok(
        'карточки выхода покрывают ось равномерно',
        span > 0 && Math.max(...gaps) <= span * 0.5 + 1e-9,
        `размах ${pc(span, 1)}, наибольший разрыв ${pc(Math.max(...gaps), 1)}`,
      );
    }

    // Якоря: ответы, максимум которых к осям фронта не монотонен и потому лежать
    // на фронте не обязан. Проверяем и сам максимум, и честность пометки «побит».
    const anchors = pickExitAnchors(analyzed);
    const anchorPool = analyzed.filter((r) => r.profitable && !r.quoteStale);
    for (const [aid, key] of [
      ['hold', 'vsHold'],
      ['median', 'vsHoldMedian'],
      ['paid', 'paid'],
    ]) {
      const a = anchors[aid];
      const val = (r) => (key === 'paid' ? r.pay?.paid : r[key]);
      const pool3 = anchorPool.filter((r) => Number.isFinite(val(r)));
      if (!pool3.length) {
        ok(`якорь «${aid}» отсутствует, когда нечего выбирать`, a == null);
        continue;
      }
      const champ = pool3.reduce((x, y) => (val(y) > val(x) ? y : x));
      ok(
        `якорь «${aid}» — действительный максимум ${key}`,
        a != null && Math.abs(a.value - val(champ)) < 1e-12,
        `${champ.duration}/${champ.strike} ${pc(val(champ), 1)}`,
      );
      if (!a) continue;
      const domBrute = anchorPool.some(
        (b) =>
          b !== a.row &&
          Number.isFinite(b.profitAxis) &&
          Number.isFinite(b[a.axis]) &&
          Number.isFinite(a.row.profitAxis) &&
          Number.isFinite(a.row[a.axis]) &&
          b.profitAxis >= a.row.profitAxis &&
          b[a.axis] >= a.row[a.axis] &&
          (b.profitAxis > a.row.profitAxis || b[a.axis] > a.row[a.axis]),
      );
      ok(
        `пометка «вне фронта» у якоря «${aid}» соответствует перебору`,
        Boolean(a.dominator) === domBrute,
        domBrute ? `побит ${a.dominator?.duration}/${a.dominator?.strike}` : 'на фронте',
      );
    }
  }

  // Тот же набор, но при недостижимой себестоимости: должен включиться режим ожидания.
  const deep = analyzeSellHigh({ rows: sell, basis: spot * 4, qty, spot, history, measure: 'max' });
  const waiting = pickBestSell({ rows: deep });
  ok('при недостижимой себестоимости включается режим ожидания', waiting.mode === 'wait');
  // Ось режима ожидания та же, что у режима выхода: шанс срабатывания за общий
  // горизонт, только здесь он минимизируется.
  const wAxis = waiting.axis ?? 'pConv';
  ok(
    'в режиме ожидания риск минимален среди показанных',
    waiting.rows.every((r, k) => k === 0 || r[wAxis] >= waiting.rows[k - 1][wAxis] - 1e-12),
    `ось ${wAxis}`,
  );
  // Риск за горизонт есть только у оферт, которые рассчитаются внутри него:
  // оферта с первым сеттлментом позже горизонта не бывает «минимумом риска».
  ok('в режиме ожидания все карточки рассчитаются внутри горизонта', waiting.rows.every((r) => r.timing.tauDays <= H), `карточек ${waiting.rows.length}`);
  const deepPool = deep.filter((r) => !junk(r) && r.timing.tauDays <= H && Number.isFinite(r.aprEff) && Number.isFinite(r[wAxis]));
  const waitDominated = (a) =>
    deepPool.some(
      (b) => b !== a && b.aprEff >= a.aprEff && b[wAxis] <= a[wAxis] && (b.aprEff > a.aprEff || b[wAxis] < a[wAxis]),
    );
  ok('в режиме ожидания показаны только недоминируемые', waiting.rows.every((r) => !waitDominated(r)));
  // Тот же дефект жил и в режиме ожидания, только в другом виде: отбор брал шесть
  // первых строк от осторожного края, и оферта с максимальной ставкой не
  // показывалась никогда.
  {
    const pool = waiting.rows.length ? deepPool.filter((r) => r.waitPareto) : [];
    const src = pool.length ? pool : deepPool;
    if (src.length) {
      const rich = src.reduce((a, b) => (b.aprEff > a.aprEff ? b : a));
      ok(
        'в режиме ожидания максимум ставки показан и подписан',
        waiting.rows.includes(rich) && (rich.bestTag ?? '').includes('максимум ставки'),
        `${rich.duration}/${rich.strike} ${pc(rich.aprEff)}, ярлык «${rich.bestTag ?? '—'}»`,
      );
      const safe = src.reduce((a, b) => (b[wAxis] < a[wAxis] ? b : a));
      ok(
        'в режиме ожидания минимум риска показан и подписан',
        waiting.rows.includes(safe) && (safe.bestTag ?? '').includes('минимум риска'),
        `${safe.duration}/${safe.strike} ${pc(safe[wAxis], 2)}`,
      );
    }
  }

  // Направление осторожной оценки вероятности.
  // Историческая нога здесь — нормированная серия, та же, что и на стороне
  // Buy Low, и с тем же порогом по весу выборки: сырая описывает рынок
  // пятилетней давности, и мерить ею сегодняшний выход нельзя.
  const cautious = (r, exit) => {
    const b = r.pHistScaled ?? r.pHist;
    if (r.pRN == null || b == null) return null;
    const thin = r.histInfo != null && r.histInfo.independent < MIN_INDEPENDENT_WINDOWS;
    return thin ? r.pRN : exit ? Math.min(r.pRN, b) : Math.max(r.pRN, b);
  };
  // Знак осторожности построчный: безубыточная строка берёт меньшую из двух,
  // убыточная — большую, даже если рядом есть безубыточные.
  const exitRows = analyzed.filter((r) => cautious(r, r.profitable) != null);
  const waitRows = deep.filter((r) => cautious(r, false) != null);
  ok(
    'осторожная вероятность Sell High построчная: безубыточная — меньшая, убыточная — большая',
    exitRows.every((r) => Math.abs(r.pConv - cautious(r, r.profitable)) < 1e-12),
    `проверено ${exitRows.length}, убыточных среди них ${exitRows.filter((r) => !r.profitable).length}`,
  );
  ok(
    'в режиме ожидания осторожная вероятность — большая из двух',
    waitRows.every((r) => Math.abs(r.pConv - cautious(r, false)) < 1e-12),
    `проверено ${waitRows.length}`,
  );
  ok(
    'на тонкой выборке осторожная оценка Sell High возвращается к рынку',
    analyzed
      .filter((r) => r.histInfo && r.histInfo.independent < MIN_INDEPENDENT_WINDOWS && r.pRN != null)
      .every((r) => Math.abs(r.pConv - r.pRN) < 1e-12),
    `тонких строк ${analyzed.filter((r) => r.histInfo && r.histInfo.independent < MIN_INDEPENDENT_WINDOWS).length}`,
  );

  // Перекосы лестницы на стороне Sell High: безопаснее — страйк выше.
  let ladderBad = [];
  const byProduct = new Map();
  for (const r of sell) {
    if (!byProduct.has(r.productId)) byProduct.set(r.productId, []);
    byProduct.get(r.productId).push(r);
  }
  for (const list of byProduct.values()) {
    const s2 = [...list].sort((a, b) => b.strike - a.strike);
    for (let k = 1; k < s2.length; k++) if (s2[k].apy < s2[k - 1].apy - 1e-9) ladderBad.push(`${s2[k].duration}/${s2[k].strike}`);
  }
  // Прибыль выхода — свойство самой оферты, а не размера позиции. Раньше она
  // считалась только при введённом количестве, и до ввода отбор был слеп.
  const noQty = analyzeSellHigh({ rows: sell, basis, qty: 0, spot, history, measure: 'max' });
  ok(
    'доходность выхода считается и без указанного количества',
    noQty.every((r) => Number.isFinite(r.profitPct)),
    `строк ${noQty.length}`,
  );
  ok(
    'прибыль выхода = (1+i)K/себестоимость − 1',
    analyzed.every((r) => Math.abs(r.profitPct - (((1 + r.i) * r.strike) / basis - 1)) < 1e-12),
  );

  // Горизонт выхода: приведение вероятностей к общему сроку.
  {
    const withH = analyzed.filter((r) => Number.isFinite(r.pExitHorizon));
    ok(
      'шанс выхода посчитан для всех строк, которые рассчитаются за горизонт',
      withH.length === analyzed.filter((r) => r.timing.tauDays <= H).length,
      `${withH.length} из ${analyzed.length}`,
    );
    ok('шанс выхода лежит в [0,1]', withH.every((r) => r.pExitHorizon >= 0 && r.pExitHorizon <= 1));
    ok(
      'у оферты с первым сеттлментом за горизонтом шанса за горизонт нет',
      analyzed.filter((r) => r.timing.tauDays > H).every((r) => r.pExitHorizon == null && r.horizonInfo?.cycles === 0),
      `таких оферт ${analyzed.filter((r) => r.timing.tauDays > H).length}`,
    );
    // Чем выше страйк, тем труднее до него дойти.
    let mono = 0;
    const grp = new Map();
    for (const r of withH) {
      if (!grp.has(r.productId)) grp.set(r.productId, []);
      grp.get(r.productId).push(r);
    }
    for (const list of grp.values()) {
      const srt = [...list].sort((a, b) => a.strike - b.strike);
      for (let k = 1; k < srt.length; k++) if (srt[k].pExitHorizon > srt[k - 1].pExitHorizon + 1e-12) mono++;
    }
    ok('шанс выхода убывает со страйком', mono === 0, `нарушений ${mono}`);

    // Зависимость соседних циклов обязана снижать оценку против границы
    // независимости. Тонкость, стоившая ложного провала 2026-09-01: прежняя
    // граница 1-(1-p₁)ⁿ подставляла вероятность ПЕРВОГО цикла во все циклы,
    // то есть молча предполагала стационарность маргиналов. Сырой ряд BTC
    // дрейфует вверх, и вероятность касания верхнего страйка растёт от цикла
    // к циклу (замер на 23d/92500: 11.1% → 20.6% → 28.7%), поэтому объединение
    // законно превышало такую границу — вычисление при этом было верным,
    // лобовой пересчёт union по тем же траекториям совпадает до 1e-12.
    // Корректная граница для положительно зависимых величин — независимость
    // с НАСТОЯЩИМИ маргиналами каждой контрольной точки (неравенство
    // ассоциированности): P(union) ≤ 1 − Π(1 − mₖ). Маргиналы берутся из тех
    // же сценарных траекторий, что и сама оценка.
    const spBase = history.scenarioPaths(H);
    // Отсортированные значения контрольной точки k для данной сетки (τ, цикл):
    // считаются один раз на сетку, дальше каждая строка стоит n бинарных поисков.
    const pointDists = new Map();
    // Контрольные точки — по расписанию серии (у недельных и календарных оно
    // нерегулярно), сдвиги посчитаны здесь заново от дат сеттлментов.
    const pointsFor = (timing, n) => {
      const sched = settlementSchedule(timing, H);
      const firstBars = Math.max(1, Math.round(sched.days[0] / spBase.barDays));
      const key = `${firstBars}:${sched.days.map((d) => Math.round((d - sched.days[0]) / spBase.barDays)).join(',')}`;
      let dists = pointDists.get(key);
      if (!dists) {
        dists = [];
        for (let k = 0; k < n; k++) {
          const bar = Math.min(spBase.bars, firstBars + Math.round((sched.days[k] - sched.days[0]) / spBase.barDays));
          const vals = new Float64Array(spBase.paths);
          for (let p = 0; p < spBase.paths; p++) vals[p] = spBase.ratio[p * spBase.width + bar];
          vals.sort();
          dists.push(vals);
        }
        pointDists.set(key, dists);
      }
      return dists;
    };
    let cmp = 0;
    let higher = 0;
    let worst = 0;
    for (const r of withH) {
      const n = r.horizonInfo?.cycles ?? 0;
      if (n < 2 || !(r.pExitHorizon > 0)) continue;
      const dists = pointsFor(r.timing, n);
      const ratio = r.strike / spot;
      let survive = 1;
      for (let k = 0; k < n; k++) survive *= empiricalCdf(dists[k], ratio);
      const bound = 1 - survive;
      if (!(bound > 0)) continue;
      cmp++;
      const gap = r.pExitHorizon - bound;
      if (gap > 1e-9) higher++;
      worst = Math.min(worst, gap);
    }
    ok(
      'оценка по траекториям не выше независимой границы с маргиналами циклов',
      higher === 0,
      `сравнено ${cmp}, выше у ${higher}, максимальное занижение ${(worst * 100).toFixed(1)} п.п.`,
    );

    // Ожидаемое время до выхода: тождества и границы.
    const withT = analyzed.filter((r) => Number.isFinite(r.expExitDays) && r.horizonInfo?.cycles > 0);
    // Нижняя граница — τ, а не цикл: первый сеттлмент наступает раньше полного
    // оборота, и после правки сетки самый быстрый выход занимает именно τ.
    ok(
      'ожидание выхода не короче времени до первого сеттлмента и не длиннее горизонта',
      withT.every((r) => r.expExitDays >= r.timing.tauDays - 1e-9 && r.expExitDays <= H + r.timing.cycleDays),
      `строк ${withT.length}`,
    );
    // Наблюдение, а не проверка кода: зависит от того, как далеко цена покупки.
    console.log(`  инфо выход быстрее полного оборота: строк ${withT.filter((r) => r.expExitDays < r.timing.cycleDays - 1e-9).length} из ${withT.length}`);
    // Чем дальше страйк, тем дольше ждать.
    let waitMono = 0;
    const wg = new Map();
    for (const r of withT) {
      if (!wg.has(r.productId)) wg.set(r.productId, []);
      wg.get(r.productId).push(r);
    }
    for (const list of wg.values()) {
      const srt = [...list].sort((a, b) => a.strike - b.strike);
      for (let k = 1; k < srt.length; k++) if (srt[k].expExitDays < srt[k - 1].expExitDays - 1e-9) waitMono++;
    }
    ok('ожидание выхода растёт со страйком', waitMono === 0, `нарушений ${waitMono}`);
    ok(
      'скорость выхода = прибыль к выходу × шанс × 365 / H',
      withT.every((r) => Math.abs(r.exitSpeed - (r.profitAtExit * r.pExitHorizon * 365) / H) < 1e-9),
      `знаменатель — полный горизонт ${H} дней, а не длина цикла`,
    );
    // Накопление процента: прибыль к выходу не может быть меньше прибыли за
    // один цикл, и строго больше там, где выход случается не на первом.
    ok(
      'прибыль к выходу не меньше прибыли за один цикл',
      withT.every((r) => r.profitAtExit >= r.profitPct - 1e-12),
      `строк ${withT.length}`,
    );
    const later = withT.filter((r) => r.expExitDays > r.timing.cycleDays * 1.5);
    ok(
      'при выходе не на первом цикле накопление строго увеличивает прибыль',
      later.every((r) => r.profitAtExit > r.profitPct - 1e-12),
      `таких строк ${later.length}`,
    );

    // Карточки берут срез по всему фронту, а не его край.
    const cards = pickBestSell({ rows: analyzed });
    const steps0 = exitFrontier(analyzed);
    // Фронт — в пределах шанса от 20%: дальше карточки намеренно не заходят.
    if (cards.mode === 'exit' && steps0.filter((r) => r.pExitHorizon >= 0.2).length > 6) {
      const seen = steps0.filter((r) => r.pExitHorizon >= 0.2);
      const span = Math.max(...cards.rows.map((r) => r.profitAxis)) - Math.min(...cards.rows.map((r) => r.profitAxis));
      const full = Math.max(...seen.map((r) => r.profitAxis)) - Math.min(...seen.map((r) => r.profitAxis));
      ok(
        'карточки покрывают размах фронта, а не его край',
        span > full * 0.8,
        `размах карточек ${pc(span)} против ${pc(full)} у фронта`,
      );
    }

    // Нереализуемая прибыль не должна садиться на край фронта.
    ok(
      'оферты с нулевым шансом выйти исключены из фронта',
      exitFrontier(analyzed).every((r) => r.pExitHorizon > 0),
      `таких оферт среди безубыточных ${analyzed.filter((r) => r.profitable && !(r.pExitHorizon > 0)).length}`,
    );

    // Фронт выхода упорядочен и цена шага пересчитана верно.
    const steps = exitFrontier(analyzed);
    ok('фронт выхода упорядочен по убыванию шанса', steps.every((r, k) => k === 0 || r[r.exitAxis] <= steps[k - 1][r.exitAxis] + 1e-12));
    ok('прибыль вдоль фронта выхода не убывает', steps.every((r, k) => k === 0 || r.profitAxis >= steps[k - 1].profitAxis - 1e-12));
    let margBad = 0;
    for (let k = 0; k < steps.length; k++) {
      const prev = steps.slice(0, k).filter((x) => x.duration === steps[k].duration).pop();
      const want = prev ? (steps[k].profitAxis - prev.profitAxis) / (prev[steps[k].exitAxis] - steps[k][steps[k].exitAxis]) : NaN;
      if (Number.isFinite(want) ? Math.abs(steps[k].marginal - want) > 1e-9 : steps[k].marginal != null) margBad++;
    }
    ok('цена шага на фронте выхода пересчитана верно', margBad === 0, `строк ${steps.length}`);
  }

  const flaggedSell = sell.filter((r) => r.laddered).length;
  ok(
    'перекосы лестницы Sell High помечены',
    flaggedSell >= ladderBad.length,
    `нарушений ${ladderBad.length}, помечено ${flaggedSell}`,
  );

  console.log(
    `       себестоимость ${basis.toFixed(2)} при споте ${spot.toFixed(2)} · безубыточных ${analyzed.filter((r) => r.profitable).length} из ${analyzed.length} · режим ${best.mode}`,
  );
}

// ─────────────────────────────────────────── 11. Глубина конвертации

console.log('\n── 11. Глубина конвертации: величина потери рядом с частотой');
{
  const withDepth = buy.filter((r) => r.depth && r.lossRN);
  ok(
    'глубина посчитана для всех строк с волатильностью',
    withDepth.length === buy.filter((r) => r.sigma > 0).length,
    `${withDepth.length} из ${buy.length}`,
  );

  // Тождество меры: условная потеря — это безусловная, делённая на вероятность
  // той же меры (из улыбки).
  let idBad = 0;
  for (const r of buy) {
    if (!r.lossRN?.conditional || !(r.pRN > 1e-9)) continue;
    if (Math.abs(r.lossRN.conditional * r.pRN - r.lossRN.expected) > 1e-12) idBad++;
  }
  ok('условная × вероятность = безусловная под мерой Q', idBad === 0, `нарушений ${idBad}`);

  // Монте-Карло по той же мере: и потеря, и её квантиль.
  const probe = buy.filter((r) => r.sigma > 0 && r.pRN > 0.02 && r.pRN < 0.6).slice(0, 4);
  let maxLossErr = 0;
  for (const r of probe) {
    const mc = monteCarloLoss({ F: r.forward, K: r.strike, sigma: r.sigma, T: r.Teff });
    maxLossErr = Math.max(maxLossErr, Math.abs(mc.loss - r.lossRN.expected));
  }
  ok('ожидаемая потеря против Монте-Карло', maxLossErr < 1e-3, `максимум расхождения ${(maxLossErr * 100).toFixed(4)} п.п.`);
  // Потеря в худших 5% — по всей улыбке. Независимый путь, без границы q: формула
  // Рокафеллара — Урясева, минимум по c от (K − c) + Put(c)/5%, перебором c по
  // сетке; для Sell High — (c − K) + Call(c)/5%. Цены — на σ своего c.
  const live = surfaceAt(surface, now);
  const esBySearch = (r) => {
    const T = r.timing.tauDays / YEAR_DAYS;
    const putSide = r.direction === 'BuyLow';
    let best = Infinity;
    for (let k = 0; k <= 4000; k++) {
      const c = putSide ? r.strike * (0.15 + (0.85 * k) / 4000) : r.strike * (1 + (3 * k) / 4000);
      const s = volAt(live, spot, c, T);
      const price = putSide ? black76Put(r.forward, c, s, r.Teff) : black76Call(r.forward, c, s, r.Teff);
      best = Math.min(best, Math.abs(r.strike - c) + price / 0.05);
    }
    return best / (putSide ? r.strike : spot);
  };
  let maxStressErr = 0;
  let stressRow = '';
  let compared = 0;
  for (const r of [...buy, ...sell]) {
    if (!(r.sigma > 0) || r.isVip) continue;
    const want = esBySearch(r);
    const err = Math.abs(want - r.lossRN.stress);
    compared++;
    if (err > maxStressErr) [maxStressErr, stressRow] = [err, `${r.direction} ${r.duration}/${r.strike}: ${pc(r.lossRN.stress)} против ${pc(want)}`];
  }
  ok('потеря в худших 5% по всей улыбке — против перебора границы', maxStressErr < 3e-3, `строк ${compared}, максимум ${(maxStressErr * 100).toFixed(3)} п.п., ${stressRow}`);
  const cautiousRows = buy.filter((r) => r.lossRN && r.pRN <= 0.045);
  ok(
    'у оферт с P ниже 5% потеря в худших 5% = ожидаемая / 5%',
    cautiousRows.every((r) => Math.abs(r.lossRN.stress - r.lossRN.expected / 0.05) < 1e-12),
    `строк ${cautiousRows.length}`,
  );

  // Внутри продукта потеря обязана расти со страйком в каждой серии — как и
  // вероятность. Рабочая глубина берётся целиком из той серии, где хуже
  // вероятность, и на страйке, где серия меняется, может сделать шаг назад:
  // это свойство правила «одна серия на строку», а не ошибка счёта.
  let mono = 0;
  let switches = 0;
  const grp = new Map();
  for (const r of buy) {
    if (!r.depth) continue;
    if (!grp.has(r.productId)) grp.set(r.productId, []);
    grp.get(r.productId).push(r);
  }
  for (const list of grp.values()) {
    const srt = [...list].sort((a, b) => a.strike - b.strike);
    for (let k = 1; k < srt.length; k++) {
      for (const key of ['lossRN', 'lossHistScaled']) {
        const a = srt[k - 1][key];
        const b = srt[k][key];
        if (a && b && b.expected < a.expected - 1e-12) mono++;
      }
      if ((srt[k].depth === srt[k].lossRN) !== (srt[k - 1].depth === srt[k - 1].lossRN)) switches++;
    }
  }
  ok('ожидаемая потеря растёт со страйком внутри продукта в каждой серии', mono === 0, `нарушений ${mono}, смен серии вдоль лестниц ${switches}`);

  // Осторожный режим: глубина целиком из той серии, откуда взята рабочая
  // вероятность (худшая из двух по вероятности), на тонкой выборке — рынок.
  let pickBad = 0;
  for (const r of buy) {
    if (!r.depth || !r.lossRN) continue;
    const thin = r.histInfo != null && r.histInfo.independent < MIN_INDEPENDENT_WINDOWS;
    const h = r.lossHistScaled ?? r.lossHist;
    const hp = r.pHistScaled ?? r.pHist;
    const useHist = !thin && h && hp != null && hp > r.pRN;
    const want = useHist ? h : r.lossRN;
    if (r.depth !== want) pickBad++;
    if (Math.abs(r.pConv - (useHist ? hp : r.pRN)) > 1e-15) pickBad++;
  }
  ok('осторожная глубина — из той же серии, что и вероятность', pickBad === 0, `нарушений ${pickBad}`);

  // Ради чего всё затевалось: при одной вероятности глубина разная.
  const band = buy.filter((r) => r.pRN > 0.05 && r.pRN < 0.1 && r.depth);
  if (band.length > 2) {
    const lo = band.reduce((a, b) => (b.depth.expected < a.depth.expected ? b : a));
    const hi = band.reduce((a, b) => (b.depth.expected > a.depth.expected ? b : a));
    ok(
      'при одной вероятности глубина различается в разы',
      hi.depth.expected > lo.depth.expected * 3,
      `${lo.duration} ${pc(lo.depth.expected, 3)} против ${hi.duration} ${pc(hi.depth.expected, 3)} при P около 7%`,
    );
  }
}

// ─────────────────────────────────────────── 12. Согласованность серий

console.log('\n── 12. Две согласованные серии вместо смеси двух миров');
{
  let martBad = 0;
  let cdfBad = 0;
  let evBad = 0;
  let checked = 0;
  for (const r of buy) {
    // Нормированная серия одна на срок: растянута под σ «на деньгах».
    const sc = history.scaled(r.timing.tauDays, r.sigmaAtm, r.Teff, r.forward / spot);
    if (!sc?.length) continue;
    checked++;
    // Мартингальность: среднее самой цены равно форварду, а не медиана.
    const mg = empiricalMeanGross(sc);
    if (Math.abs(mg / (r.forward / spot) - 1) > 1e-9) martBad++;
    // Вероятность строки взята из этой же серии.
    const want = empiricalCdf(sc, Math.log(r.strike / spot));
    if (Math.abs(want - r.pHistScaled) > 1e-12) cdfBad++;
    // И ожидаемая доходность тоже.
    const sf = empiricalLossProfile(sc, spot, r.strike, 'BuyLow');
    const ev = (((1 + r.i) * (1 - sf.expected) - 1) * YEAR_DAYS) / r.timing.lockDays;
    if (!(Math.abs(ev - r.expNetAprScaled) < 1e-9)) evBad++;
  }
  ok('нормированная серия мартингальна: E[S_T] = F', martBad === 0, `проверено ${checked}, нарушений ${martBad}`);
  ok('вероятность взята из нормированной серии', cdfBad === 0, `нарушений ${cdfBad}`);
  ok('ожидаемая доходность взята из той же серии, что и вероятность', evBad === 0, `нарушений ${evBad}`);

  // Скрытый дрейф: до поправки среднее уезжало выше форварда тем сильнее, чем
  // длиннее срок. Проверяем, что поправка действительно что-то делает.
  const longRow = buy.filter((r) => r.timing.tauDays > 120).sort((a, b) => b.timing.tauDays - a.timing.tauDays)[0];
  if (longRow) {
    const h = history.returns(longRow.timing.tauDays);
    const k = (longRow.sigmaAtm * Math.sqrt(longRow.Teff)) / h.sigma;
    const drift = Math.log(longRow.forward / spot);
    const naive = h.sorted.map((x) => (x - h.mean) * k + drift);
    const bias = empiricalMeanGross(naive) / (longRow.forward / spot) - 1;
    ok(
      'без мартингальной поправки в меру попадал бы скрытый рост',
      bias > 0.005,
      `на ${longRow.duration} смещение цены +${(bias * 100).toFixed(2)}%, то есть ` +
        `+${((annualize(1 + bias, longRow.timing.tauDays) ?? 0) * 100).toFixed(1)}% годовых молчаливого прогноза`,
    );
    ok('поправка это смещение убирает', Math.abs(martingaleShift(naive, longRow.forward / spot)) > 1e-4);
  }

  // Смена меры обязана менять ВСЮ серию, а не одну величину.
  const rowsRn = buildRows({ ...opts, direction: 'BuyLow', measure: 'rn' });
  const rowsHist = buildRows({ ...opts, direction: 'BuyLow', measure: 'hist' });
  ok('мера rn: вероятность рыночная', rowsRn.every((r) => r.pRN == null || Math.abs(r.pConv - r.pRN) < 1e-15));
  ok('мера rn: глубина рыночная', rowsRn.every((r) => !r.lossRN || Math.abs(r.depth.expected - r.lossRN.expected) < 1e-15));
  ok('мера hist: вероятность сырая', rowsHist.every((r) => r.pHist == null || Math.abs(r.pConv - r.pHist) < 1e-15));
  ok('мера hist: глубина сырая', rowsHist.every((r) => !r.lossHist || Math.abs(r.depth.expected - r.lossHist.expected) < 1e-15));
  ok('мера hist: ожидаемая доходность сырая', rowsHist.every((r) => r.expNetApr == null || Math.abs(r.expNet - r.expNetApr) < 1e-15));
}

// ─────────────────────────────────────────── 13. Траекторный слой

console.log('\n── 13. Траектории: попутевые ряды против отсортированных');
{
  const cycles = [...new Set(buy.map((r) => r.timing.cycleDays))].sort((a, b) => a - b);
  let sortBad = 0;
  let hitBad = 0;
  let checked = 0;
  for (const c of cycles) {
    // Сетка начинается с τ; для сводной проверки берём типичный τ этого цикла.
    const tau = buy.find((r) => r.timing.cycleDays === c)?.timing.tauDays ?? c;
    const paths = history.pathSeries(tau, c, 90);
    const ext = history.pathExtremes(tau, c, 90);
    if (!paths || !ext) continue;
    checked++;
    const n = paths.cycles;
    const direct = [];
    for (let p = 0; p < paths.paths; p++) direct.push(paths.runMax[p * n + n - 1]);
    direct.sort((a, b) => a - b);
    const stride = Math.max(1, Math.floor(direct.length / 50));
    for (let k = 0; k < direct.length; k += stride) {
      if (Math.abs(direct[k] - ext.maxima[k]) > 1e-12) sortBad++;
    }
    for (const target of [0.9, 1.0, 1.05, 1.2]) {
      const bySorted = 1 - empiricalCdf(ext.maxima, target);
      let hits = 0;
      for (let p = 0; p < paths.paths; p++) if (paths.runMax[p * n + n - 1] > target) hits++;
      if (Math.abs(bySorted - hits / paths.paths) > 1e-12) hitBad++;
    }
  }
  ok('отсортированные ряды согласованы с попутевыми', sortBad === 0, `циклов проверено ${checked}`);
  ok('вероятность из двоичного поиска совпадает с прямым счётом', hitBad === 0, `нарушений ${hitBad}`);

  // Число — у оферт, которые рассчитаются внутри горизонта (90 дней в opts);
  // у остальных риск наступает после горизонта, и числа нет.
  ok(
    'риск за горизонт: число у рассчитывающихся, у остальных числа нет',
    buy.every((r) => (r.timing.tauDays <= opts.horizonDays ? Number.isFinite(r.pHorizon) : r.pHorizon == null)),
    `без числа ${buy.filter((r) => r.pHorizon == null).length} из ${buy.length}`,
  );
  ok('риск за горизонт лежит в [0,1]', buy.filter((r) => r.pHorizon != null).every((r) => r.pHorizon >= 0 && r.pHorizon <= 1));
  let hMono = 0;
  const grp = new Map();
  for (const r of buy) {
    if (!grp.has(r.productId)) grp.set(r.productId, []);
    grp.get(r.productId).push(r);
  }
  for (const list of grp.values()) {
    const srt = [...list].sort((a, b) => a.strike - b.strike);
    for (let k = 1; k < srt.length; k++) if (srt[k].pHorizon < srt[k - 1].pHorizon - 1e-12) hMono++;
  }
  ok('риск за горизонт растёт со страйком', hMono === 0, `нарушений ${hMono}`);

  // Главный смысл горизонтной меры: у коротких продуктов риск за сделку мал, а
  // за горизонт — нет. Именно эта разница и была невидима.
  const shortRows = buy.filter((r) => r.timing.cycleDays <= 2 && r.pConv < 0.1 && r.pHorizon > 0);
  if (shortRows.length) {
    const worst = shortRows.reduce((a, b) => (b.pHorizon - b.pConv > a.pHorizon - a.pConv ? b : a));
    ok(
      'у коротких оферт риск за горизонт кратно выше риска за сделку',
      worst.pHorizon > worst.pConv * 3,
      `${worst.duration}/${worst.strike}: за сделку ${pc(worst.pConv)}, за 90 дней ${pc(worst.pHorizon)}`,
    );
  }

  const anyInfo = buy.find((r) => r.horizonInfo?.independent)?.horizonInfo;
  if (anyInfo) {
    const span = (history.raw.D.series.length * history.raw.D.stepMs) / MS_DAY;
    ok(
      'независимых наблюдений считается по горизонту, а не по длине цикла',
      Math.abs(anyInfo.independent - span / 90) < 1e-6,
      `${anyInfo.independent.toFixed(1)} при истории ${span.toFixed(0)} дней`,
    );
  }
}

// ─────────────────────────────────────────── 14. Режим стратегии

console.log('\n── 14. Стратегия до выбранной даты');
{
  const HS = 90;
  const rows = buildRows({ ...opts, direction: 'BuyLow', horizonDays: HS });
  const res = computeStrategy({ rows, history, spot, horizonDays: HS, riskFree });
  ok('стратегия посчитана', res != null && res.rows.length > 0, `фронт ${res?.rows.length}`);
  ok('базы сравнения посчитаны', Number.isFinite(res.btcAnnual) && Number.isFinite(res.btcAnnualMedian));
  ok(
    'среднее удержание BTC выше медианного: распределение скошено вправо',
    res.btcAnnual > res.btcAnnualMedian,
    `среднее ${pc(res.btcAnnual, 1)}, медиана ${pc(res.btcAnnualMedian, 1)}`,
  );

  // Риск стратегии и риск за горизонт — одна величина, посчитанная двумя
  // путями: через отсортированные ряды и через попутевые.
  let riskBad = 0;
  for (const r of rows) {
    if (!r.strategy || !Number.isFinite(r.pHorizon)) continue;
    if (Math.abs(r.strategy.pEndBtc - r.pHorizon) > 1e-12) riskBad++;
  }
  ok('шанс закончить в BTC совпадает с риском за горизонт', riskBad === 0, `нарушений ${riskBad}`);

  // Полный перебор стоимости для нескольких строк — своим кодом: своё расписание
  // (скользящие — τ + k·цикл, календарные — по датам последних пятниц, найденным
  // перебором дней), своя лестница по удалению и линейный поиск по ней.
  const lastFri = (y, m) => {
    let best = null;
    for (let d = 1; d <= 31; d++) {
      const t = new Date(Date.UTC(y, m, d));
      if (t.getUTCMonth() !== m) break;
      if (t.getUTCDay() === 5) best = d;
    }
    return best;
  };
  const scheduleOf = (r) => {
    const t = r.timing;
    const out = [{ d: t.tauDays, a: t.yieldDays, c: t.tauDays }];
    let prev = t.settle;
    for (let k = 1; k < 500; k++) {
      let next;
      if (t.cycleKind === 'weekly') next = prev + 7 * MS_DAY;
      else if (t.cycleKind === 'monthly' || t.cycleKind === 'quarterly') {
        const d0 = new Date(prev);
        const m = d0.getUTCMonth() + (t.cycleKind === 'monthly' ? 1 : 3);
        const y = d0.getUTCFullYear() + Math.floor(m / 12);
        const mm = m % 12;
        next = Date.UTC(y, mm, lastFri(y, mm), d0.getUTCHours(), d0.getUTCMinutes(), d0.getUTCSeconds());
      } else next = prev + t.cycleDays * MS_DAY;
      const d = t.tauDays + (next - t.settle) / MS_DAY;
      if (d > HS + 1e-9) break;
      out.push({ d, a: (next - prev) / MS_DAY - 1, c: (next - prev) / MS_DAY });
      prev = next;
    }
    return out;
  };
  const sp = history.scenarioPaths(HS);
  let valBad = 0;
  for (const r of rows.filter((x) => x.strategy).slice(0, 12)) {
    const sch = scheduleOf(r);
    const book = rows.filter((x) => x.productId === r.productId).sort((a, b) => a.strike - b.strike);
    // Процент за цикл в узлах лестницы: волатильность оферты, сдвинутая вместе с
    // рыночной «на деньгах» на срок цикла, — своей записью формулы.
    const nodes = new Map();
    const ladderFor = (c, a) => {
      const id = c.toFixed(4);
      if (nodes.has(id)) return nodes.get(id);
      const T = c / YEAR_DAYS;
      const fwd = forwardAt(surface, spot, T);
      const atm = volAt(surface, spot, fwd, T);
      const df = Math.exp((-riskFree * (c + 20 / 1440)) / YEAR_DAYS);
      const list = book.map((x) => {
        const plain = (x.apy * a) / YEAR_DAYS;
        if (!(x.offerVol > 0)) return [x.strike / spot, plain];
        const put = black76Put(fwd, x.strike, (x.offerVol * atm) / x.sigmaAtm, twapEffectiveT(T)) / x.strike;
        return [x.strike / spot, 1 / (df - put) - 1];
      });
      nodes.set(id, list);
      return list;
    };
    const gainAt = (m, lad) => {
      // Страйк «в деньгах» (K ≥ S) Bybit не предлагает — подписки нет.
      if (m >= 1) return null;
      if (m < lad[0][0]) return null;
      if (m >= lad[lad.length - 1][0]) return lad[lad.length - 1][1];
      for (let j = 1; j < lad.length; j++) {
        if (m <= lad[j][0]) return lad[j - 1][1] + ((m - lad[j - 1][0]) / (lad[j][0] - lad[j - 1][0])) * (lad[j][1] - lad[j - 1][1]);
      }
      return lad[lad.length - 1][1];
    };
    const K = r.strike / spot;
    const fb = Math.max(1, Math.round(sch[0].d / sp.barDays));
    const tailDays = HS - sch[sch.length - 1].d;
    let acc = 0;
    let hits = 0;
    for (let p = 0; p < sp.paths; p++) {
      const at = (d) => sp.ratio[p * sp.width + Math.min(sp.bars, Math.max(1, fb + Math.round((d - sch[0].d) / sp.barDays)))];
      let g = 1;
      let prev = 1;
      let hit = false;
      for (let k = 0; k < sch.length; k++) {
        const gain = k === 0 ? (r.apy * sch[0].a) / YEAR_DAYS : gainAt(K / prev, ladderFor(sch[k].c, sch[k].a));
        const x = at(sch[k].d);
        if (gain == null) g *= 1 + (riskFree * sch[k].c) / YEAR_DAYS;
        else {
          g *= 1 + gain;
          if (x <= K) {
            hit = true;
            break;
          }
        }
        prev = x;
      }
      const term = sp.ratio[p * sp.width + sp.bars];
      acc += hit ? (g * term) / K : g * (1 + (riskFree * tailDays) / YEAR_DAYS);
      if (hit) hits++;
    }
    if (Math.abs(acc / sp.paths - r.strategy.value) > 1e-9 * r.strategy.value) valBad++;
    if (Math.abs(hits / sp.paths - r.strategy.pEndBtc) > 1e-12) valBad++;
  }
  ok('стоимость стратегии и риск совпадают с полным перебором (ставка на срок цикла, расписание серии)', valBad === 0, `нарушений ${valBad}`);

  // Фронт стратегии — полным перебором.
  // Фронт строится по геометрическому: капитал складывается по периодам.
  // USDT — точка фронта при нулевом риске, в геометрическом эквиваленте за горизонт.
  const usdtGeo = (1 + ((riskFree ?? 0) * HS) / YEAR_DAYS) ** (YEAR_DAYS / HS) - 1;
  const usable = rows.filter((r) => Number.isFinite(r.stratGeo) && Number.isFinite(r.stratRisk) && r.stratGeo >= usdtGeo);
  ok('на фронте стратегии нет строк дешевле USDT', res.rows.every((r) => r.stratGeo >= usdtGeo), `USDT ${pc(usdtGeo)}`);
  const dominated = (a) =>
    usable.some(
      (b) =>
        b !== a &&
        b.stratGeo >= a.stratGeo &&
        b.stratRisk <= a.stratRisk &&
        (b.stratGeo > a.stratGeo || b.stratRisk < a.stratRisk),
    );
  const brute = usable.filter((r) => !dominated(r));
  ok(
    'фронт стратегии совпадает с полным перебором',
    brute.length === res.rows.length && brute.every((r) => r.stratPareto),
    `перебор ${brute.length}, модель ${res.rows.length}`,
  );
  ok('фронт стратегии упорядочен по риску', res.rows.every((r, k) => k === 0 || r.stratRisk >= res.rows[k - 1].stratRisk));
  ok(
    'геометрическая доходность вдоль фронта не убывает',
    res.rows.every((r, k) => k === 0 || r.stratGeo >= res.rows[k - 1].stratGeo - 1e-12),
  );
  ok(
    'геометрическое не выше арифметического ни на одной строке',
    res.rows.every((r) => r.stratGeo <= r.stratAnnual + 1e-9),
    `строк ${res.rows.length}`,
  );
  ok(
    'медиана стоимости посчитана',
    res.rows.every((r) => Number.isFinite(r.strategy.annualMedian)),
    `строк ${res.rows.length}`,
  );

  // Главный результат: две постановки дают разные ответы, и панель обязана
  // показывать обе, а не молча выбирать одну.
  const single = rows.filter((r) => r.pareto);
  const durOf = (list) => [...new Set(list.map((r) => r.duration))].sort((a, b) => durDays(a) - durDays(b));
  const same = res.rows.filter((r) => single.includes(r)).length;
  console.log(
    `       фронт подписки: ${durOf(single).join(' ')} (${single.length} строк) · ` +
      `фронт стратегии: ${durOf(res.rows).join(' ')} (${res.rows.length} строк) · общих ${same}`,
  );
  // Насколько расходятся ответы — свойство рынка, а не кода: при альт. ставке
  // как точке фронта (строки дешевле USDT на фронт не идут) фронт стратегии на
  // сыром ряду бывает из двух строк, и обе — на фронте подписки. Поэтому это
  // информационная строка, а не проверка (как и плоская срочная структура).
  console.log(
    `  инфо две постановки: совпадает ${same} оферт из ${Math.min(single.length, res.rows.length)} ` +
      `(${same < Math.min(single.length, res.rows.length) * 0.7 ? 'ответы существенно разные' : 'ответы близки'})`,
  );
}

// ─────────────────────────────────────────── 15. Сетка контрольных точек

console.log('\n── 15. Первый сеттлмент: сетка против реального расписания продукта');
{
  // Ключевой момент: проверка НЕ замкнута на себя. Первая контрольная точка
  // сверяется с датой сеттлмента, взятой прямо из полей продукта, а не с той же
  // сеткой, по которой считает модель. Прежний тест сравнивал computeStrategy с
  // перебором по ОДНОЙ И ТОЙ ЖЕ сетке и такую ошибку поймать не мог в принципе.
  const H = 90;
  let bad = [];
  let checked = 0;
  for (const p of products.filter((x) => x.status === 'Available')) {
    const t = productTiming(p, now);
    if (!t.open) continue;
    const sched = settlementSchedule(t, H);
    if (!sched.n) continue;
    checked++;
    // Первая точка обязана отстоять на время до сеттлмента ЭТОГО продукта.
    const wantTau = (Number(p.settlementTime) - now) / MS_DAY;
    if (Math.abs(sched.days[0] - wantTau) > 1e-9) bad.push(`${p.duration}: сетка ${sched.days[0].toFixed(4)} против расписания ${wantTau.toFixed(4)}`);
    // Следующие — по серии: скользящая через цикл, недельная через 7 суток,
    // календарные — по последним пятницам. Все сеттлменты — в то же время суток.
    for (let k = 1; k < sched.n; k++) {
      const at = new Date(now + sched.days[k] * MS_DAY);
      if (t.cycleKind !== 'rolling' && at.getUTCDay() !== 5) bad.push(`${p.duration}: сеттлмент ${k} не в пятницу`);
      if (t.cycleKind === 'rolling' && Math.abs(sched.days[k] - sched.days[k - 1] - t.cycleDays) > 1e-9) bad.push(`${p.duration}: шаг ${k}`);
    }
    // Последний смоделированный сеттлмент не должен выходить за горизонт.
    if (sched.days[sched.n - 1] > H + 1e-9) bad.push(`${p.duration}: последний сеттлмент на ${sched.days[sched.n - 1].toFixed(1)} при горизонте ${H}`);
  }
  ok('первая контрольная точка совпадает с датой сеттлмента продукта', bad.length === 0, bad.slice(0, 3).join(' · ') || `проверено ${checked} продуктов`);

  // Сдвиг сетки действительно живой: у продуктов, купленных не в момент
  // закрытия окна, τ строго меньше цикла.
  const shifts = [];
  for (const p of products.filter((x) => x.status === 'Available')) {
    const t = productTiming(p, now);
    // Только скользящие серии: у календарных цикл короче срока оферты.
    if (t.open && t.cycleKind === 'rolling') shifts.push(t.cycleDays - t.tauDays);
  }
  const minShift = Math.min(...shifts);
  const maxShift = Math.max(...shifts);
  ok(
    'τ строго меньше цикла, пока окно подписки открыто',
    minShift > 0 && maxShift <= 1 + 1e-9,
    `сдвиг от ${minShift.toFixed(3)} до ${maxShift.toFixed(3)} суток`,
  );

  // Насколько правка вообще меняет числа. Сравниваем с прежней сеткой «с цикла».
  let maxDp = 0;
  let worst = null;
  let differing = 0;
  for (const r of buy) {
    const a = history.pathExtremes(r.timing.tauDays, r.timing.cycleDays, H);
    const b = history.pathExtremes(r.timing.cycleDays, r.timing.cycleDays, H);
    if (!a || !b) continue;
    const ratio = r.strike / spot;
    const d = Math.abs(empiricalCdf(a.minima, ratio) - empiricalCdf(b.minima, ratio));
    if (d > 1e-12) differing++;
    if (d > maxDp) {
      maxDp = d;
      worst = r;
    }
  }
  // Инвариант, не зависящий от времени суток: первая контрольная точка равна
  // округлённому до баров τ. Разница с прежней сеткой «от цикла» исчезает сразу
  // после открытия окна подписки, когда τ и цикл округляются в один бар, —
  // поэтому требовать её всегда нельзя.
  //
  // Половины бара мало: у восьмичасового продукта τ живёт в (0, 0.333], и когда
  // оно опускается ниже половины суток, округление даёт ноль, а сетка обязана
  // зажать точку до первого бара. Прежняя формулировка теста этого не учитывала
  // и падала ровно половину каждого восьмичасового окна — то есть была ровно
  // такой же зависимой от времени суток, какой была версия до неё.
  let gridBad = 0;
  let clamped = 0;
  let sample = null;
  for (const r of buy) {
    const ps = history.pathSeries(r.timing.tauDays, r.timing.cycleDays, H);
    if (!ps) continue;
    if (!sample) sample = ps;
    const half = ps.barDays / 2 + 1e-9;
    const dF = Math.abs(ps.firstCheckpointDays - ps.firstDays);
    // Зажатие до первого бара законно ровно тогда, когда сам τ короче половины
    // бара: ближе ряд поставить точку не может физически.
    if (dF > half) {
      if (ps.firstCheckpointDays === ps.barDays && ps.firstDays < half) clamped++;
      else gridBad++;
    }
    if (Math.abs(ps.cycleCheckpointDays - ps.cycleDays) > half) gridBad++;
  }
  ok(
    'контрольные точки садятся на расписание с точностью до бара ряда',
    gridBad === 0,
    `нарушений ${gridBad}, зажато до первого бара ${clamped}` +
      (sample ? `, пример: τ ${sample.firstDays.toFixed(2)} → точка ${sample.firstCheckpointDays.toFixed(2)} сут` : ''),
  );

  // Цена этого зажатия, измеренная, а не предположенная: сдвиг всего расписания
  // на один бар — верхняя граница фазовой ошибки для самых коротких продуктов.
  {
    let maxShift = 0;
    let worstRow = null;
    for (const r of buy) {
      const a = history.pathExtremes(r.timing.tauDays, r.timing.cycleDays, H);
      const b = history.pathExtremes(r.timing.tauDays + 1, r.timing.cycleDays, H);
      if (!a || !b) continue;
      const ratio = r.strike / spot;
      const d = Math.abs(empiricalCdf(a.minima, ratio) - empiricalCdf(b.minima, ratio));
      if (d > maxShift) {
        maxShift = d;
        worstRow = r;
      }
    }
    ok(
      'сдвиг расписания на целый бар почти не двигает риск за горизонт',
      maxShift < 0.03,
      `максимум ${(maxShift * 100).toFixed(2)} п.п.` + (worstRow ? ` (${worstRow.duration}/${worstRow.strike})` : ''),
    );
  }
  // Наблюдение, а не проверка: у недельных и месячных серий, где до расчёта ближе
  // или дальше цикла, расхождение бывает любым и зависит от дня месяца.
  console.log(`  инфо сетка «с цикла» вместо «с τ» сдвинула бы риск за горизонт до ${(maxDp * 100).toFixed(2)} п.п. у ${differing} строк`);

  // Ожидание выхода на стороне Sell High тоже считает первый оборот по τ.
  const basisT = basisFromConversion(spot * 1.06, 0.4, 1);
  const anT = analyzeSellHigh({ rows: sell, basis: basisT, qty: 0.2, spot, history, measure: 'max', horizonDays: H, riskFree });
  let waitBad = 0;
  for (const r of anT) {
    if (!Number.isFinite(r.expExitDays)) continue;
    if (r.expExitDays < r.timing.tauDays - 1e-9) waitBad++;
  }
  ok('ожидание выхода не короче времени до первого сеттлмента', waitBad === 0, `нарушений ${waitBad}`);
}

// ─────────────────────────────────────────── 16. Внутридневная стационарность

console.log('\n── 16. Допущение: час суток контрольных точек не влияет на оценку');
{
  // Контрольные точки берутся по границам баров, а сеттлмент идёт в 08:00 UTC.
  // Синхронизации нет, и это допущение о внутридневной стационарности. Меряем,
  // отличим ли эффект от ошибки выборки — если да, допущение придётся чинить.
  const h1 = history.raw['60'];
  const bars = h1?.series ?? [];
  const cycleBars = 24;
  const horizonBars = 30 * 24;
  const target = 0.95;
  const byAnchor = [];
  for (const hour of [0, 4, 8, 12, 16, 20]) {
    const mins = [];
    for (let i = 0; i + horizonBars < bars.length; i++) {
      if (new Date(bars[i][0]).getUTCHours() !== hour) continue;
      const s0 = bars[i][1];
      if (!(s0 > 0)) continue;
      let lo = Infinity;
      for (let k = 1; k * cycleBars <= horizonBars; k++) {
        const v = bars[i + k * cycleBars][1] / s0;
        if (v < lo) lo = v;
      }
      mins.push(lo);
    }
    mins.sort((a, b) => a - b);
    if (mins.length) byAnchor.push({ hour, p: empiricalCdf(mins, target), n: mins.length });
  }
  if (byAnchor.length >= 2) {
    const ps = byAnchor.map((x) => x.p);
    const spread = Math.max(...ps) - Math.min(...ps);
    const nObs = byAnchor[0].n;
    const pBar = ps.reduce((a, b) => a + b, 0) / ps.length;
    // Ошибка выборки при этом размере. Окна перекрываются, поэтому это ещё и
    // оптимистичная оценка: независимых наблюдений здесь меньше двух.
    const se = Math.sqrt((pBar * (1 - pBar)) / nObs);
    ok(
      'размах между часами суток неотличим от ошибки выборки',
      spread < 3 * se,
      `размах ${(spread * 100).toFixed(2)} п.п. при ошибке ${(se * 100).toFixed(2)} п.п. ` +
        `(${nObs} перекрывающихся окон, ${(((h1.series.length * h1.stepMs) / MS_DAY) / 30).toFixed(1)} независимых)`,
    );
    // И заодно фиксируем цену предлагаемого «лечения».
    const spanH = (h1.series.length * h1.stepMs) / MS_DAY;
    const spanD = (history.raw.D.series.length * history.raw.D.stepMs) / MS_DAY;
    ok(
      'переход на часовой ряд стоил бы кратной потери глубины выборки',
      spanD / spanH > 5,
      `дневной ${spanD.toFixed(0)} суток против часового ${spanH.toFixed(0)}: ` +
        `${(spanD / 90).toFixed(1)} независимых окон на горизонт 90 дней против ${(spanH / 90).toFixed(1)}`,
    );
  }
}

// ─────────────────────────────────────────── 17. Свежесть котировок

console.log('\n── 17. Протухшие котировки не участвуют в рекомендациях');
{
  ok('счётчик протухших приложен к набору', Number.isFinite(buy.staleCount), `${buy.staleCount} из ${buy.length}`);
  ok('на живом потоке протухших нет', buy.staleCount === 0 && sell.staleCount === 0, `Buy ${buy.staleCount}, Sell ${sell.staleCount}`);

  // Подделываем устаревание самой заманчивой оферты и проверяем, что она
  // выпадает из всех рекомендательных поверхностей сразу.
  const victim = buy.filter((r) => Number.isFinite(r.aprEff)).reduce((a, b) => (b.aprEff > a.aprEff ? b : a));
  const faked = buy.map((r) => (r === victim ? { ...r, quoteStale: true } : r));
  const bestFake = pickBest({ rows: faked, maxP: 1 });
  ok('и из карточек', !bestFake.some((r) => r.quoteStale), `карточек ${bestFake.length}`);
  const anchorsFake = pickAnchors(faked);
  ok('и из якорей', Object.values(anchorsFake).every((a) => !a || !a.row.quoteStale));
  ok('живые оферты при этом остаются', bestFake.length > 0 && Object.values(anchorsFake).some(Boolean));

  // Когда протухло всё, рекомендаций не остаётся — это и есть пауза.
  const allStale = buy.map((r) => ({ ...r, quoteStale: true }));
  ok('при полностью устаревшем снимке карточек нет', pickBest({ rows: allStale, maxP: 1 }).length === 0);
  ok(
    'и якорей нет',
    Object.values(pickAnchors(allStale)).every((a) => !a),
  );
  const stratStale = computeStrategy({ rows: allStale, history, spot, horizonDays: 90, riskFree });
  ok('и фронт стратегии пуст', stratStale.rows.length === 0, `учтено ${stratStale.counted}, устарело ${stratStale.stale}`);
}

// ─────────────────────────────────────────── 18. Сценарный слой на живых данных

console.log('\n── 18. Предпосылки о рынке: кривая волатильности и рост центральной линии');
{
  const H = 90;
  const curve = atmVarianceCurve(surface);
  ok('кривая накопленной дисперсии собрана', curve != null && curve.points.length >= 5, curve ? `${curve.points.length} экспираций, починено провалов ${curve.repaired}` : 'кривая вырождена');
  // Вырожденная кривая обязана отдаваться как отсутствие данных, а не как
  // нулевая волатильность: иначе риск обнулился бы у всех оферт разом.
  ok('пустая поверхность не выдаётся за нулевую волатильность', atmVarianceCurve({ expiries: [] }) === null);
  ok(
    'после починки кривая не убывает',
    curve.points.every((p, k) => k === 0 || p.w >= curve.points[k - 1].w - 1e-15),
  );
  const near7 = forwardVol(curve, 0, 7 / 365);
  const far = forwardVol(curve, 90 / 365, 365 / 365);
  // Это наблюдение за рынком, а не проверка кода: кривая бывает и почти плоской
  // (28.10.2026 — 37.6% против 39.2%), и тогда «провал» означал бы лишь, что
  // сегодня одного числа хватило бы. Поэтому информационная строка, а не ok().
  console.log(
    `  инфо срочная структура: первая неделя ${pc(near7, 1)}, участок 90–365 дней ${pc(far, 1)} ` +
      `(${Math.abs(far / near7 - 1) > 0.1 ? 'различаются больше чем на 10%' : 'почти плоская'})`,
  );

  const auto = sampleCagr(history);
  ok('рост центральной линии выборки посчитан', Number.isFinite(auto), `${pc(auto, 1)} годовых`);

  // Предпосылка о рынке обязана быть свойством данных, а не положения ползунка
  // горизонта. Прежняя оценка усредняла по окнам длиной H и на этом же ряду
  // давала 10.2% при 90, 8.1% при 180 и 18.9% при 365 — переключение горизонта
  // молча меняло мир, в котором считается стратегия.
  ok('оценка роста не зависит от горизонта', sampleCagr.length === 1, `аргументов у функции: ${sampleCagr.length}`);
  {
    const d = history.raw.D.series;
    const edge = (Math.log(d[d.length - 1][1] / d[0][1]) * 365) / (d.length - 1);
    ok(
      'оценка роста совпадает с ростом ряда от края до края',
      Math.abs(Math.log(1 + auto) - edge) < 1e-9,
      `${pc(auto, 2)} против ${pc(Math.exp(edge) - 1, 2)}`,
    );
  }

  history.useScenario({ cagr: auto, curve, id: 'audit' });
  const sp = history.scenarioPaths(H);
  ok('сценарные траектории построены', sp && sp.paths > 100, `${sp.paths} траекторий ряда ${sp.series}`);

  let accLog = 0;
  for (let p = 0; p < sp.paths; p++) accLog += Math.log(sp.ratio[p * sp.width + sp.bars]);
  const geo = Math.exp(accLog / sp.paths) ** (365 / H) - 1;
  ok('геометрический рост траекторий равен заданному', Math.abs(geo - auto) < 1e-9, `${pc(geo, 3)} против ${pc(auto, 3)}`);

  // Разброс по траекториям накопленного логарифма ln(S_t/S_0) на контрольных
  // днях против рыночной w(t). Прежняя проверка сверяла сумму квадратов дневных
  // приращений и не видела, что тренды истории расширяют разброс за горизонт.
  {
    const days = [...new Set([1, 7, 30, Math.round(sp.bars / 2), sp.bars])].filter((d) => d >= 1 && d <= sp.bars);
    let worst = 0;
    const shown = [];
    for (const j of days) {
      let m = 0;
      for (let p = 0; p < sp.paths; p++) m += Math.log(sp.ratio[p * sp.width + j]);
      m /= sp.paths;
      let v = 0;
      for (let p = 0; p < sp.paths; p++) v += (Math.log(sp.ratio[p * sp.width + j]) - m) ** 2;
      v /= sp.paths;
      const t = (j * sp.barDays) / 365;
      const w = totalVariance(curve, t);
      worst = Math.max(worst, Math.abs(v / w - 1));
      shown.push(`д${j} ${pc(Math.sqrt(v / t), 1)}/${pc(Math.sqrt(w / t), 1)}`);
    }
    ok('разброс траекторий на контрольных днях равен рыночной w(t)', worst < 1e-9, `${shown.join(' · ')}; максимум |Var/w − 1| ${worst.toExponential(2)}`);
  }
  // Наблюдение за рынком: после обвала опционы ждут больше, чем было за пять лет.
  console.log(`  инфо волатильность: рынок ждёт ${pc(sp.scenarioVol, 1)}, за пять лет было ${pc(sp.histVol, 1)}`);

  // Все оферты — на одном наборе траекторий.
  const rowsS = buildRows({ ...opts, direction: 'BuyLow', horizonDays: H });
  const byDur = new Map();
  for (const r of rowsS) if (!byDur.has(r.duration)) byDur.set(r.duration, r);
  const list = [...byDur.values()].map((r) => history.pathSeries(r.timing.tauDays, r.timing.cycleDays, H)).filter(Boolean);
  const same =
    list.length > 1 &&
    list.every((p) => p.paths === list[0].paths) &&
    list.every((p) => Math.abs(p.terminal[0] - list[0].terminal[0]) < 1e-15 && Math.abs(p.terminal[7] - list[0].terminal[7]) < 1e-15);
  ok('все сроки считаются на одном наборе траекторий', same, `сроков ${list.length}`);

  // Базы сравнения и фронт в трёх статистиках.
  const res = computeStrategy({ rows: rowsS, history, spot, horizonDays: H, riskFree });
  ok('базы сравнения посчитаны в трёх видах', [res.btcAnnual, res.btcAnnualMedian, res.btcAnnualGeo].every(Number.isFinite));
  ok(
    'среднее удержания BTC выше геометрического: это эффект волатильности, а не роста',
    res.btcAnnual > res.btcAnnualGeo,
    `среднее ${pc(res.btcAnnual, 1)}, геометрическое ${pc(res.btcAnnualGeo, 1)}, медиана ${pc(res.btcAnnualMedian, 1)}`,
  );
  ok(
    'геометрический рост базы BTC близок к заданной предпосылке',
    Math.abs(res.btcAnnualGeo - auto) < 0.02,
    `${pc(res.btcAnnualGeo, 2)} против ${pc(auto, 2)}`,
  );
  const negGeo = res.rows.filter((r) => r.stratGeo < 0).length;
  const negMean = res.rows.filter((r) => r.stratAnnual < 0).length;
  console.log(
    `       фронт ${res.rows.length} строк: отрицательных по геометрическому ${negGeo}, по арифметическому ${negMean}` +
      ` · состав ${[...new Set(res.rows.map((r) => r.duration))].join(' ')}`,
  );
  history.useScenario({ cagr: null, curve: null, id: '' });
}

console.log(`\nИтого: ${passed} успешно, ${failed} провалено`);
if (problems.length) {
  console.log('\nПроблемы:');
  for (const p of problems) console.log(`  · ${p}`);
}
process.exit(failed ? 1 : 0);
