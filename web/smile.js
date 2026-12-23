// Распределение цены BTC на дату, которое несут цены опционов: вся улыбка, а не
// одна волатильность. Отсюда берутся потеря в худших 5% и траектории стратегии.
// Модуль без DOM. Формулы — docs/МАТЕМАТИКА.md, разделы 4а и 7б.

import { black76Call, black76Put, digitalProbability, twapEffectiveT, STRESS_LEVEL } from './quant.js';
import { smileSlope, volAt, volSlopeAt, forwardAt } from './surface.js';

/** Вероятность, что цена к сроку T окажется ниже K, — та же, что «P рын.» у Buy Low. */
function below(surface, spot, F, K, T, Teff) {
  const sigma = volAt(surface, spot, K, T);
  if (!(sigma > 0)) return null;
  return digitalProbability({ direction: 'BuyLow', forward: F, strike: K, sigma, Teff, skew: volSlopeAt(surface, spot, K, T) });
}

/**
 * Граница худших исходов: цена q, за которой лежат level исходов, и цена опциона
 * со страйком q. Одна на продукт: худшие 5% цен на одну дату у всех страйков
 * одни и те же. low — для Buy Low (цена ниже q), high — для Sell High (выше q).
 */
export function smileTail(surface, spot, T, level = STRESS_LEVEL) {
  if (!surface || !(spot > 0) || !(T > 0)) return null;
  const F = forwardAt(surface, spot, T);
  const Teff = twapEffectiveT(T);
  const atm = volAt(surface, spot, F, T);
  if (!(atm > 0)) return null;
  const step = 0.15 * atm * Math.sqrt(Teff);
  const find = (sign) => {
    // Доля исходов дальше цены F·e^{sign·x}: от цены к хвосту она убывает.
    const beyond = (x) => {
      const p = below(surface, spot, F, F * Math.exp(sign * x), T, Teff);
      return p == null ? null : sign < 0 ? p : 1 - p;
    };
    let a = 0;
    let b = step;
    for (let k = 0; k < 80; k++, a = b, b += step) {
      const p = beyond(b);
      if (p == null) return null;
      if (p < level) break;
    }
    for (let k = 0; k < 40; k++) {
      const m = (a + b) / 2;
      if (beyond(m) < level) b = m;
      else a = m;
    }
    const q = F * Math.exp((sign * (a + b)) / 2);
    const sigma = volAt(surface, spot, q, T);
    return { q, price: sign < 0 ? black76Put(F, q, sigma, Teff) : black76Call(F, q, sigma, Teff) };
  };
  return { low: find(-1), high: find(1), level };
}

/**
 * Средняя потеря в худших level исходов в долях base:
 *   страйк за границей q  — вся потеря лежит в худших исходах: цена/level;
 *   страйк ближе границы  — (цена(q) + |K − q|·level)/level.
 * price — цена опциона своего страйка, tail — сторона из smileTail.
 */
export function stressFromTail({ direction, strike, price, base, tail, level = STRESS_LEVEL }) {
  if (!tail || !(base > 0) || !Number.isFinite(price)) return null;
  const { q } = tail;
  const beyond = direction === 'BuyLow' ? strike <= q : strike >= q;
  const loss = beyond ? price : tail.price + Math.abs(strike - q) * level;
  return Math.max(0, loss) / level / base;
}

// ────────────────────────────── распределение на каждую дату для траекторий

// Сетка по y = ln(K/спот): шаг и край. Край ±3 — это цена в 20 раз ниже и выше.
const Y_STEP = 0.0025;
const Y_MAX = 3;
const Y_N = Math.round((2 * Y_MAX) / Y_STEP) + 1;

/**
 * Улыбки экспираций на общей сетке страйков: полная дисперсия w = σ²T и её
 * наклон по K. Считается один раз на снимок опционов, дальше любой день — это
 * линейная смесь двух соседних экспираций, как в volAt и volSlopeAt.
 * Генератор: отдаёт управление после каждой экспирации.
 */
export function* tabulateSmiles(surface, spot) {
  const out = [];
  for (const e of surface.expiries) {
    if (!(e.T > 0) || !e.smile.length) continue;
    const iv = new Float64Array(Y_N);
    const slope = new Float64Array(Y_N);
    let flat = false;
    const s = e.smile;
    const shift = Math.log(spot / e.forward);
    let k = 1;
    for (let j = 0; j < Y_N; j++) {
      const y = -Y_MAX + j * Y_STEP;
      const x = y + shift;
      if (x <= s[0].x) iv[j] = s[0].iv;
      else if (x >= s[s.length - 1].x) iv[j] = s[s.length - 1].iv;
      else {
        while (k < s.length - 1 && s[k].x < x) k++;
        const a = s[k - 1];
        const b = s[k];
        iv[j] = a.iv + ((x - a.x) / (b.x - a.x)) * (b.iv - a.iv);
      }
      const g = smileSlope(e, x);
      if (g == null) flat = true;
      // Наклон по K: (∂σ/∂x)/K.
      slope[j] = g == null ? 0 : g / (spot * Math.exp(y));
    }
    // Наклон не считается хотя бы в одной точке — вся экспирация без него, как
    // откат на N(∓d₂) у вероятности страйка.
    if (flat) slope.fill(0);
    out.push({ T: e.T, iv, slope });
    yield;
  }
  return out;
}

/**
 * Квантили ln(S_T/спот) на срок T: n значений на уровнях (k + ½)/n.
 * Функция распределения — вероятность из улыбки в каждой точке сетки, сделанная
 * неубывающей; между точками сетки — линейно.
 */
export function smileQuantiles(tables, surface, spot, T, n) {
  if (!tables.length || !(T > 0)) return null;
  const F = forwardAt(surface, spot, T);
  const Teff = twapEffectiveT(T);
  const rootT = Math.sqrt(Teff);
  let a = tables[0];
  let b = null;
  let u = 0;
  if (T >= tables[tables.length - 1].T) a = tables[tables.length - 1];
  else if (T > a.T) {
    for (let k = 1; k < tables.length; k++) {
      if (T <= tables[k].T) {
        a = tables[k - 1];
        b = tables[k];
        u = (T - a.T) / (b.T - a.T);
        break;
      }
    }
  }
  const atm = Math.sqrt(varianceAt(a, b, u, T, Math.round((Math.log(F / spot) + Y_MAX) / Y_STEP)));
  // За восемью с половиной отклонениями исходов нет; шаг по сетке — не крупнее
  // 1/16 отклонения, поэтому длинные сроки считаются по прореженной сетке.
  const half = Math.min(Y_MAX, 8.5 * atm * rootT + 0.05);
  const stride = Math.max(1, Math.floor((atm * rootT) / 16 / Y_STEP));
  const mid = Math.log(F / spot);
  const j0 = Math.max(0, Math.floor((mid - half + Y_MAX) / Y_STEP));
  const j1 = Math.min(Y_N - 1, Math.ceil((mid + half + Y_MAX) / Y_STEP));
  const out = new Float64Array(n);
  let k = 0;
  let prevC = 0;
  let prevY = -Y_MAX + j0 * Y_STEP;
  const lnF = Math.log(F / spot);
  for (let j = j0; j <= j1 && k < n; j += stride) {
    const y = -Y_MAX + j * Y_STEP;
    const sigma = Math.sqrt(varianceAt(a, b, u, T, j));
    const slope = b ? ((1 - u) * a.iv[j] * a.slope[j] * a.T + u * b.iv[j] * b.slope[j] * b.T) / (sigma * T) : a.slope[j];
    const p = digitalProbability({ direction: 'BuyLow', forward: F, strike: spot * Math.exp(y), sigma, Teff, skew: slope });
    const c = Math.max(prevC, p);
    while (k < n && (k + 0.5) / n <= c) {
      const q = (k + 0.5) / n;
      out[k++] = c > prevC ? prevY + ((q - prevC) / (c - prevC)) * (y - prevY) : y;
    }
    prevC = c;
    prevY = y;
  }
  const edge = Math.min(Y_MAX, lnF + half);
  while (k < n) out[k++] = edge;
  return out;
}

/** σ² на срок T в точке сетки j — как volAt: между экспирациями линейно по σ²T. */
function varianceAt(a, b, u, T, j) {
  if (!b) return a.iv[j] * a.iv[j];
  const w = (1 - u) * a.iv[j] * a.iv[j] * a.T + u * b.iv[j] * b.iv[j] * b.T;
  return Math.max(w, 1e-12) / T;
}
