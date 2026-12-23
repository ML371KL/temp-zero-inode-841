// «Платят / нужно»: какую долю справедливой платы за риск даёт оферта и какая
// доля нужна, чтобы такие сделки на истории вышли в ноль. Отсюда — преимущество
// оферты, размер по плохому исходу и сравнение с лимитным ордером.
// Модуль без DOM. Описание — docs/МАТЕМАТИКА.md, раздел 5а.

import { NEED } from './need.js';
import { YEAR_DAYS, normCdf, twapEffectiveT } from './quant.js';

/** За пределами этого срока истории мало: оценки «нужно» нет, в советы оферта не идёт. */
export const NEED_MAX_DAYS = 130;
/** Комиссия спота Bybit без VIP — для лимитного ордера. */
export const SPOT_FEE = 0.001;
/** Преимущество, с которого панель советует оферту, а не «держать USDT»: 3 п.п. годовых. */
export const EDGE_MIN = 0.03;
/** Сколько независимых отрезков истории нужно, чтобы строить фронт стратегии. */
export const MIN_STRATEGY_SPANS = 10;

/**
 * Строка непригодна для советов: истекла её котировка, устарел снимок опционов,
 * у её даты расчёта нет цен опционов или неизвестна альтернативная ставка. Одна
 * проверка на все места отбора.
 */
export function isStale(r) {
  return Boolean(r?.quoteStale || r?.optionsStale || r?.noQuotes || r?.noRate);
}

/** На какую сумму показывать деньги, если своя не введена. */
export const NOTIONAL_USDT = 10_000;
export const NOTIONAL_BTC = 0.1;

const lerpAt = (xs, ys, x) => {
  if (x <= xs[0]) return ys[0];
  const last = xs.length - 1;
  if (x >= xs[last]) return ys[last];
  let k = 1;
  while (xs[k] < x) k++;
  return ys[k - 1] + ((x - xs[k - 1]) / (xs[k] - xs[k - 1])) * (ys[k] - ys[k - 1]);
};

/**
 * Доля платы, при которой такие сделки вышли в ноль: по вероятности — линейно,
 * по сроку — линейно по логарифму. sd — погрешность той же оценки.
 * Нет оценки (вероятность ниже 2,5%, срок длиннее 130 дней) — null.
 */
export function needShare(direction, tauDays, p, table = NEED) {
  const side = direction === 'BuyLow' ? table.buy : table.sell;
  if (!(tauDays > 0) || tauDays > NEED_MAX_DAYS || !(p >= table.p[0])) return null;
  const x = side.tenors.map((t) => Math.log(t.days));
  const at = (key) => lerpAt(x, side.tenors.map((t) => lerpAt(table.p, t[key], p)), Math.log(tauDays));
  return { need: at('need'), sd: at('sd') };
}

/**
 * Плата за риск у одной оферты.
 *   i0   — процент T-bill (у Sell High — ставка по монете) за срок блокировки;
 *   risk — справедливая плата за риск: справедливый процент минус i0;
 *   paid — (процент − i0) / risk, need — сколько нужно для нуля;
 *   edge — (paid − need)·risk в годовых, edgeSd — погрешность из-за need;
 *   gain — то же за одну сделку, в долях вложенного.
 */
export function payFor(row, riskFree) {
  const L = row.timing?.lockDays;
  if (!(L > 0) || !Number.isFinite(riskFree) || !Number.isFinite(row.fairAprEff)) return null;
  const i0 = Math.exp((riskFree * L) / YEAR_DAYS) - 1;
  const risk = (row.fairAprEff * L) / YEAR_DAYS - i0;
  if (!(risk > 1e-9)) return null;
  const paid = (row.i - i0) / risk;
  const n = needShare(row.direction, row.timing.tauDays, row.pRN);
  const year = YEAR_DAYS / L;
  if (!n) return { i0, risk, paid, need: null, needSd: null, gain: null, edge: null, edgeSd: null, why: row.timing.tauDays > NEED_MAX_DAYS ? 'срок' : 'шанс' };
  const gain = (paid - n.need) * risk;
  return { i0, risk, paid, need: n.need, needSd: n.sd, gain, edge: gain * year, edgeSd: n.sd * risk * year, why: '' };
}

/**
 * Сумма, на которую считаются деньги строки.
 *   amount — введённая сумма (USDT у Buy Low, BTC у Sell High), 0 — не введена;
 *   bad    — «плохой исход не больше», USDT; 0 — не задан. Только у Buy Low;
 *   stress — средняя потеря в худших 5% в долях суммы;
 *   cap    — лимит биржи на страйк.
 * wanted — сколько хочется положить: введённая сумма, урезанная до плохого
 * исхода. fits — помещается ли она в лимит; без введённой суммы лимит не
 * ограничивает. sum — сколько реально помещается: с неё считаются все деньги.
 */
export function sizeFor({ amount = 0, bad = 0, stress = null, cap = null, notional = NOTIONAL_USDT }) {
  const entered = amount > 0;
  const limit = cap > 0 ? cap : Infinity;
  const byBad = bad > 0 && stress > 0 ? bad / stress : Infinity;
  const wanted = Math.min(entered ? amount : byBad < Infinity ? Infinity : notional, byBad);
  const fits = !entered || wanted <= limit * (1 + 1e-9);
  // Ни суммы, ни плохого исхода: деньги показываются на условную сумму.
  const sum = entered || byBad < Infinity ? Math.min(wanted, limit) : notional;
  return { wanted, fits, sum, byBad: byBad < wanted * (1 + 1e-12) && byBad < Infinity, example: !entered && byBad === Infinity };
}

/**
 * Шанс, что цена коснётся страйка до даты расчёта. Вероятность расчёта за
 * страйком (по улыбке) умножается на отношение «касание / расчёт» логнормального
 * мира с волатильностью этого страйка — принцип отражения со сносом базиса.
 * На улыбках 2024–2026 против часовых минимумов и максимумов: на сроках до 8 дней
 * расхождение до 5 п.п., на длинных до 11 — там на два года всего десяток
 * независимых отрезков и обвал (scripts/need/touch.py).
 */
export function touchProbability({ direction, spot, forward, strike, sigma, T, p }) {
  if (!(sigma > 0) || !(T > 0) || !(spot > 0) || !(strike > 0) || !(p >= 0)) return null;
  const buy = direction === 'BuyLow';
  if (buy ? strike >= spot : strike <= spot) return 1;
  const v = sigma * Math.sqrt(T);
  const m = Math.log(forward / spot) - (v * v) / 2;
  const x = Math.log(strike / spot);
  const sg = buy ? 1 : -1;
  const end = normCdf((sg * (x - m)) / v);
  if (!(end > 1e-12)) return Math.min(1, 2 * p);
  const back = Math.exp((2 * m * x) / (v * v)) * normCdf((sg * (x + m)) / v);
  return Math.min(1, Math.max(p, (p * (end + back)) / end));
}

/**
 * Лимитный ордер на цене страйка до той же даты против этой оферты.
 *
 * Оба счёта — по ценам опционов, без прогноза, в долях вложенного на дату расчёта:
 *   Buy Low   (1 + i)·(1 − Put/K);
 *   лимит     не коснулась — деньги пролежали под wait (гибкий депозит биржи);
 *             коснулась — куплен BTC по K, и до даты он в среднем растёт на базис.
 *   Sell High (1 + i)·(F − Call)/спот;
 *   лимит     не коснулась — BTC остаётся; коснулась — K USDT под wait.
 * Среднее время до касания считается половиной срока. diff > 0 — лимит лучше.
 */
export function versusLimit(row, { spot, waitRate = 0, fee = SPOT_FEE } = {}) {
  const tau = row.timing?.tauDays;
  if (!(row.sigma > 0) || !(tau > 0) || !Number.isFinite(row.optionPrice) || !(spot > 0)) return null;
  const T = tau / YEAR_DAYS;
  const K = row.strike;
  const F = row.forward;
  const pTouch = touchProbability({ direction: row.direction, spot, forward: F, strike: K, sigma: row.sigma, T: twapEffectiveT(T), p: row.pRN });
  const wait = (waitRate * tau) / YEAR_DAYS;
  const carry = F / spot - 1;
  let offer;
  let limit;
  if (row.direction === 'BuyLow') {
    offer = (1 + row.i) * (1 - row.optionPrice / K);
    limit = 1 + (1 - pTouch) * wait + pTouch * (wait / 2 + carry / 2 - fee);
  } else {
    offer = ((1 + row.i) * (F - row.optionPrice)) / spot;
    // До касания — BTC (в среднем растёт на базис), после — USDT под wait.
    limit = F / spot + pTouch * (K / spot) * (wait / 2 - carry / 2 - fee);
  }
  return { pTouch, pSettle: row.pRN, diff: limit - offer };
}

// ───────────────────────────────────────────────────────── решение словами

/** Все поводы не советовать строку, кроме самого преимущества. */
export function adviceBlock(r, maxP = 1) {
  if (isStale(r)) return 'устарела';
  if (r.belowAlt) return 'ниже T-bill';
  if (r.laddered) return 'перекос';
  if (!r.pay || r.pay.edge == null) return r.pay?.why === 'срок' ? 'мало истории' : 'нет оценки';
  if (!(r.pConv <= maxP)) return 'шанс выше порога';
  if (r.fits === false) return 'не помещается';
  return '';
}

/**
 * Преимущество, при котором оферту можно советовать: от 3 п.п. и не меньше двух
 * погрешностей. Оферт сотня, и лучшая из них выбирается по той же неточной таблице:
 * если платят ровно сколько нужно, одна погрешность пропускала бы случайное «взять» в
 * 60% случаев, две — в 8%.
 */
export const EDGE_SDS = 2;
export function worthTaking(pay) {
  return pay?.edge >= EDGE_MIN && !(EDGE_SDS * pay.edgeSd > pay.edge);
}

/** Из двух продуктов с одной датой и страйком (обычный и VIP) — тот, где преимущество больше. */
export function dropTwins(rows) {
  const best = new Map();
  for (const r of rows) {
    const key = `${r.direction}|${r.timing.settle ?? r.duration}|${r.strike}`;
    const prev = best.get(key);
    if (!prev || (r.pay?.edge ?? -Infinity) > (prev.pay?.edge ?? -Infinity)) best.set(key, r);
  }
  return rows.filter((r) => best.get(`${r.direction}|${r.timing.settle ?? r.duration}|${r.strike}`) === r);
}

/**
 * Решение по офертам Buy Low — правилом, а не руками.
 *   wait — нет данных, совета нет (reason — чего не хватает): котировок, цен
 *          опционов, ставки, оценки «нужно» для выбранных сроков;
 *   hold — держать USDT: none — ничего не окупается, small — лучшая добавляет
 *          меньше EDGE_MIN, unsure — больше, но меньше двух погрешностей;
 *   take — оферта best и сумма best.sum.
 * weakRate — вместо T-bill работает депозит Bybit: он ниже настоящей ставки, и
 * «взять» по нему не советуется. «Держать» остаётся: с настоящей ставкой оферты
 * выглядят только хуже.
 * near — ближайшие к окупаемости среди подходящих по шансу и сумме.
 */
export function decide(rows, { maxP = 1, missing = '', weakRate = false } = {}) {
  const live = rows.filter((r) => !isStale(r));
  const wait = (reason, more = {}) => ({ state: 'wait', kind: 'wait', reason, best: null, list: [], near: [], live: live.length, counted: 0, pays: 0, usable: 0, ...more });
  if (missing || !live.length) return wait(missing || 'котировки устарели');
  // «Не окупается» можно сказать только о посчитанных офертах.
  const counted = live.filter((r) => r.pay?.edge != null);
  if (!counted.length) return wait(live.every((r) => r.pay?.why === 'срок') ? 'мало истории для этих сроков' : 'нет оценки для этих оферт');
  const fair = counted.filter((r) => !r.laddered);
  const pays = fair.filter((r) => r.pay.edge > 0 && !r.belowAlt);
  const fit = pays.filter((r) => !adviceBlock(r, maxP));
  const list = dropTwins(fit).sort((a, b) => b.pay.edge - a.pay.edge);
  const take = list.find((r) => worthTaking(r.pay)) ?? null;
  if (take && weakRate) return wait('неизвестна ставка T-bill', { weak: take, counted: counted.length });
  const best = take ?? list[0] ?? null;
  const near = dropTwins(fair.filter((r) => r.pConv <= maxP && r.fits !== false)).sort((a, b) => b.pay.edge - a.pay.edge);
  return {
    state: take ? 'take' : 'hold',
    kind: take ? 'take' : !best ? 'none' : best.pay.edge >= EDGE_MIN ? 'unsure' : 'small',
    reason: '',
    best,
    list,
    near,
    live: live.length,
    counted: counted.length,
    pays: pays.length,
    // Окупающиеся, которые отсёк шанс и отсёк лимит, — чтобы это назвать.
    overP: pays.filter((r) => !(r.pConv <= maxP)).length,
    overCap: pays.filter((r) => r.pConv <= maxP && r.fits === false).length,
    usable: fit.length,
    // Живые сроки, для которых истории мало: «на всех сроках» — не про них.
    long: live.some((r) => r.pay?.why === 'срок'),
  };
}

/**
 * Сколько раз в год повторяется оферта. Короткие выходят раз в свой цикл (8 часов —
 * раз в сутки, 1 день — раз в двое); у календарных следующая покупается сразу
 * после расчёта, и цикл — срок самой блокировки.
 */
export function dealsPerYear(timing) {
  return YEAR_DAYS / Math.max(timing.cycleDays ?? 0, timing.lockDays);
}

/**
 * Шкала по срокам. Из оферт, что проходят порог шанса, у срока берётся одна: если
 * что-то окупается — с наибольшим преимуществом, если нет — та, которой до «нужно»
 * не хватает меньше всего. Лимит здесь не отсекает: он назван рядом отдельно.
 */
/** Окупающаяся лучше неокупающейся; среди первых важны деньги, среди вторых — доля. */
function closer(a, b) {
  if (a.edge > 0 || b.edge > 0) return a.edge > b.edge;
  return a.paid - a.need > b.paid - b.need;
}

export function payScale(rows, { maxP = 1 } = {}) {
  const by = new Map();
  for (const r of rows) {
    if (isStale(r)) continue;
    let g = by.get(r.duration);
    if (!g) by.set(r.duration, (g = { duration: r.duration, days: r.timing.yieldDays, tau: r.timing.tauDays, row: null, long: r.timing.tauDays > NEED_MAX_DAYS }));
    if (r.laddered || r.pay?.edge == null || !(r.pConv <= maxP)) continue;
    if (!g.row || closer(r.pay, g.row.pay)) g.row = r;
  }
  return [...by.values()].sort((a, b) => a.days - b.days);
}

/**
 * Факт истории для блока «почему»: суточный Buy Low с шансом 15% и лимитный ордер
 * на той же цене до той же даты — сколько раз из ста купили (scripts/need/touch.py).
 */
export const LIMIT_FACT = { touch: 33, settle: 16, away: 0.026, n: 747, years: '2024–2026' };
