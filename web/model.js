// Сборка строк таблицы: из сырых котировок, опционной поверхности и истории
// цен получаются готовые к показу оферты со всеми метриками риска и доходности.
// Модуль без DOM — его же используют скрипты записи истории.

import {
  productTiming,
  interestRate,
  effectiveApr,
  chainedApr,
  valueOffer,
  fairAprEffective,
  moneynessZ,
  twapEffectiveT,
  logReturns,
  empiricalCdf,
  empiricalShortfall,
  empiricalMeanGross,
  empiricalLossProfile,
  rnLossProfile,
  martingaleShift,
  scaleToPut,
  black76Put,
  black76Call,
  digitalProbability,
  prepareSample,
  sampleCdf,
  sampleLossProfile,
  percentileFromQuantiles,
  bucketKey,
  paretoFront,
  settlementSchedule,
  geoMean,
  apyFromE8,
  basisFromConversion,
  breakevenStrike,
  cyclesToRecover,
  median,
  STRESS_LEVEL,
  YEAR_DAYS,
} from './quant.js';
import { volAt, volSlopeAt, forwardAt, hasExactExpiry, hasQuotes, forwardVol, totalVariance, surfaceAt } from './surface.js';
import { smileTail, stressFromTail, tabulateSmiles, smileQuantiles } from './smile.js';
import { payFor, sizeFor, isStale, MIN_STRATEGY_SPANS, NOTIONAL_BTC, NOTIONAL_USDT } from './pay.js';

/**
 * Снимок опционов старше этого — такие же протухшие данные, как истёкшая
 * котировка: σ, форвард и вероятность стоят на рынке момента загрузки. Опционы
 * перезагружаются раз в минуту, три минуты — это два пропущенных обновления.
 */
export const OPTIONS_MAX_AGE_MS = 180_000;

/**
 * Оферта хуже бездействия: её эффективный APR ниже альтернативной ставки, или
 * за свой срок она платит меньше этой ставки с учётом начисления (σ оферты
 * нет). Второе — то же сравнение со сложным процентом за срок блокировки; оба
 * признака берутся, чтобы строка не оказалась на фронте с пометкой «ниже альт.
 * ставки».
 */
export function belowAltRate(r, riskFree) {
  return Boolean(r?.belowRiskFree) || (Number.isFinite(riskFree) && Number.isFinite(r?.aprEff) && r.aprEff < riskFree);
}

export { isStale } from './pay.js';

/**
 * Строка не идёт в советы: она непригодна или в неё не помещается введённая
 * сумма. В таблицах такая строка остаётся с пометкой.
 */
export function isOut(r) {
  return isStale(r) || r?.fits === false;
}

/** Безубыточный выход Sell High с шансом ниже этого — ещё не режим выхода. */
export const EXIT_MIN_CHANCE = 0.2;

/**
 * Первый цикл, на котором нарастающий максимум траектории дотянулся до цели.
 * Ряд не убывает по k, поэтому двоичный поиск. Возвращает 0-индекс цикла или −1.
 */
function firstHitUp(runMax, base, n, target) {
  if (!(runMax[base + n - 1] >= target)) return -1;
  let lo = 0;
  let hi = n - 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (runMax[base + mid] >= target) hi = mid;
    else lo = mid + 1;
  }
  return lo;
}

/**
 * Стоимость за горизонт, приведённая к году. Геометрически, а не умножением на
 * 365/H: сравниваются именно множители капитала, и на длинных горизонтах разница
 * между двумя способами доходит до десятков процентных пунктов.
 */
export function annualize(value, horizonDays) {
  if (!(value > 0) || !(horizonDays > 0)) return null;
  return value ** (YEAR_DAYS / horizonDays) - 1;
}

/** Номер ближайшей к сроку days контрольной даты траекторий. */
function barAt(base, days) {
  if (!base.times) return Math.max(1, Math.round(days / base.barDays));
  const t = base.times;
  let lo = 1;
  let hi = t.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (t[mid] < days) lo = mid + 1;
    else hi = mid;
  }
  return lo > 1 && days - t[lo - 1] < t[lo] - days ? lo - 1 : lo;
}

/** То же для нарастающего минимума: ряд не возрастает, цель снизу. */
function firstHitDown(runMin, base, n, target) {
  if (!(runMin[base + n - 1] <= target)) return -1;
  let lo = 0;
  let hi = n - 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (runMin[base + mid] <= target) hi = mid;
    else lo = mid + 1;
  }
  return lo;
}

/**
 * Историческое распределение доходностей.
 *
 * Ряды разной частоты покрывают разную глубину: часовой — месяцы,
 * четырёхчасовой — год-полтора, дневной — пять лет. Перекрывающиеся окна
 * создают иллюзию большой выборки: тысяча часовых окон по шесть дней внутри
 * трёхмесячного ряда — это порядка десятка независимых наблюдений и, по сути,
 * замер тренда последних месяцев. Поэтому ряд выбирается по максимальной
 * глубине истории при достаточном разрешении горизонта (не менее четырёх шагов),
 * а не по числу окон.
 */
let historySerial = 0;

export class History {
  constructor(series) {
    // Номер экземпляра: по нему траекторный слой отличает одну историю от
    // другой (после перезагрузки свечей ключ сценария может совпасть).
    this.uid = ++historySerial;
    // series: { '60': {stepMs, series:[[ts,close]]}, '240': {...}, 'D': {...} }
    this.raw = series;
    // Ключи здесь приведены к дискретным величинам — номерам баров и срокам, —
    // поэтому карта не растёт: она меняется, только когда меняется сам бар.
    this.cache = new Map();
  }

  pick(tauDays) {
    const candidates = [];
    for (const key of ['60', '240', 'D']) {
      const s = this.raw[key];
      if (!s || !s.series?.length || !s.stepMs) continue;
      const bars = Math.round((tauDays * 86_400_000) / s.stepMs);
      if (bars < 1) continue;
      const spanDays = (s.series.length * s.stepMs) / 86_400_000;
      candidates.push({ key, bars, spanDays, windows: s.series.length - bars, stepMs: s.stepMs });
    }
    if (!candidates.length) return null;
    // Разрешение: горизонт должен укладываться хотя бы в четыре шага ряда,
    // иначе округление до целых баров искажает сам горизонт.
    const resolved = candidates.filter((c) => c.bars >= 4 && c.windows > 30);
    const pool = resolved.length ? resolved : candidates.filter((c) => c.windows > 30);
    if (!pool.length) return null;
    return pool.sort((a, b) => b.spanDays - a.spanDays)[0];
  }

  /**
   * Попутевые ряды: для каждого исторического старта — нарастающие минимум и
   * максимум отношения цены к стартовой по контрольным точкам внутри горизонта
   * и цена в конце горизонта.
   *
   * Контрольные точки — моменты сеттлмента: τ, τ + c, τ + 2c, … пока
   * укладываются в H. Первая отстоит не на цикл, а на τ — время до сеттлмента
   * ИМЕННО ЭТОЙ оферты, которое короче цикла на остаток окна подписки. Ставить
   * первую точку на полный цикл значило бы пропускать реальный первый
   * сеттлмент и сдвигать по фазе все последующие; ошибка растёт к закрытию
   * окна, то есть ровно к тому моменту, когда панель и советует покупать.
   * Замер: до 1.5 п.п. по риску за горизонт и до 1.9 п.п. по годовой стоимости
   * стратегии, две фронтовые строки из двадцати.
   *
   * Тот же порядок уже соблюдается в cyclesToRecover, где первый оборот идёт по
   * сроку блокировки, а последующие по циклу.
   *
   * Оговорка: на дневном ряду τ округляется до целых суток, поэтому у
   * восьмичасового продукта (τ ≈ 0.5 суток) поправка вырождается — первая точка
   * и так приходится на первый бар.
   *
   * Считать вероятность как 1 − (1 − p)^n нельзя: соседние циклы сильно
   * зависимы, и если рынок ушёл вниз и там остался, промахи идут подряд. Замер
   * на пяти годах BTC: формула независимости завышает шанс на 10–22 процентных
   * пункта. Поэтому всё берётся прямо по траекториям.
   *
   * Хранение попутевое, а не отсортированное: сортированные ряды отвечают на
   * «какова вероятность», а для стоимости стратегии нужно другое — на каком
   * именно цикле сработал страйк у этой траектории и чего стоила монета в
   * конце. Обе формы строятся из одного прохода и кэшируются.
   */
  /**
   * Сценарий рынка: во что мы верим про будущее, вместо «прошлое повторится».
   *
   * История даёт порядок событий — какие падения идут подряд и чем кончаются. Но
   * её дрейф и размах относятся к прожитому режиму, а не к сегодняшнему, поэтому
   * два параметра задаются явно:
   *
   *   cagr    — рост центральной линии: средний логарифм цены на каждую дату.
   *             null — без прогноза: с ценами опционов средняя цена на каждую
   *             дату равна форварду, распределение целиком рыночное;
   *   surface — цены опционов: распределение цены на каждую дату, вся улыбка
   *             (spot и now — цена и момент, от которых оно считается).
   *   curve   — запасной вход без улыбки: только ATM-дисперсия по срокам.
   *
   * Смена сценария сбрасывает траекторные кэши: они целиком от него зависят.
   */
  useScenario({ cagr = null, curve = null, surface = null, spot = null, now = null, id = '' } = {}) {
    const key = `${cagr == null ? 'raw' : cagr.toFixed(6)}|${surface ? 'smile' : curve ? 'atm' : 'none'}|${id}`;
    if (this.scenarioKey === key) return this;
    this.scenarioKey = key;
    this.scenario = { cagr, curve, surface, spot, now };
    for (const k of [...this.cache.keys()]) {
      if (k.startsWith('scen:') || k.startsWith('paths:') || k.startsWith('sorted:') || k.startsWith('hold:')) {
        this.cache.delete(k);
      }
    }
    return this;
  }

  /**
   * Общий набор траекторий на горизонт — один на все оферты сразу. Одна матрица
   * цен, и каждая оферта лишь снимает с неё свои контрольные точки: иначе две
   * оферты сравнивались бы на разных мирах.
   */
  scenarioPaths(horizonDays) {
    if (!(horizonDays > 0)) return null;
    const id = `scen:${horizonDays}`;
    const cached = this.cache.get(id);
    if (cached !== undefined) return cached;
    const it = this.buildScenario(horizonDays);
    let step = it.next();
    while (!step.done) step = it.next();
    this.cache.set(id, step.value);
    return step.value;
  }

  /** Реализованная волатильность за всю историю дневных закрытий, годовых. */
  yearlyVol() {
    const s = this.raw.D;
    if (!s?.series?.length || !s.stepMs) return null;
    let v = this.cache.get('vol');
    if (v === undefined) {
      const lr = [];
      for (let i = 1; i < s.series.length; i++) if (s.series[i][1] > 0 && s.series[i - 1][1] > 0) lr.push(Math.log(s.series[i][1] / s.series[i - 1][1]));
      const m = lr.reduce((a, b) => a + b, 0) / lr.length;
      v = lr.length > 30 ? Math.sqrt(lr.reduce((a, b) => a + (b - m) ** 2, 0) / (lr.length - 1) / (s.stepMs / 86_400_000 / YEAR_DAYS)) : null;
      this.cache.set('vol', v);
    }
    return v;
  }

  /** Самый глубокий ряд, в который горизонт помещается целиком. */
  deepSeries(horizonDays) {
    let best = null;
    for (const key of ['60', '240', 'D']) {
      const s = this.raw[key];
      if (!s?.series?.length || !s.stepMs) continue;
      const bars = Math.round((horizonDays * 86_400_000) / s.stepMs);
      if (bars < 1 || s.series.length <= bars + 1) continue;
      const spanDays = (s.series.length * s.stepMs) / 86_400_000;
      if (!best || spanDays > best.spanDays) best = { key, bars, spanDays, series: s.series, stepMs: s.stepMs };
    }
    return best;
  }

  /**
   * Порядок траекторий на каждый день: место каждой среди всех по накопленному
   * движению за j дней истории. От сценария не зависит, поэтому считается один
   * раз на историю. Генератор: управление отдаётся после каждого дня.
   */
  *pathOrder(best, bars) {
    const id = `order:${best.key}:${bars}`;
    const cached = this.cache.get(id);
    if (cached) return cached;
    const logs = Float64Array.from(best.series, (r) => (r[1] > 0 ? Math.log(r[1]) : NaN));
    const starts = [];
    for (let i = 0; i + bars < logs.length; i++) if (Number.isFinite(logs[i])) starts.push(i);
    const paths = starts.length;
    const rank = new Uint16Array(paths * (bars + 1));
    const idx = new Uint16Array(paths);
    const v = new Float64Array(paths);
    for (let j = 1; j <= bars; j++) {
      for (let p = 0; p < paths; p++) {
        idx[p] = p;
        const x = logs[starts[p] + j] - logs[starts[p]];
        v[p] = Number.isFinite(x) ? x : 0;
      }
      idx.sort((x, y) => v[x] - v[y] || x - y);
      for (let k = 0; k < paths; k++) rank[idx[k] * (bars + 1) + j] = k;
      yield;
    }
    const hit = { rank, paths };
    this.cache.set(id, hit);
    return hit;
  }

  /**
   * Построение траекторий — генератором: панель гоняет его кусками, чтобы не
   * держать страницу (на 365 днях это сотни тысяч точек).
   *
   * С ценами опционов. На каждую дату расчёта (08:00 UTC, и конец горизонта)
   * распределение цены берётся из всей улыбки: значения — его квантили, а какая
   * траектория какой квантиль получит, решает порядок из истории. Рост не задан —
   * средняя цена даты равна форварду, и у оферты с одним расчётом внутри
   * горизонта «закончить в BTC» — это та же вероятность, что «P рын.». Рост
   * задан — все логарифмы даты сдвигаются так, чтобы их среднее равнялось
   * ln(1 + рост)·t. «Вровень с T-bill» — тоже прогноз: при
   * волатильности 76% центральная линия +4,5% — это средняя цена +33% в год.
   *
   * Без улыбки, но с кривой ATM — прежняя подгонка по дням: приращение каждого
   * дня умножается на λ_j так, чтобы разброс накопленного логарифма равнялся
   * w(t_j). Без опционов вовсе ряд остаётся историческим.
   */
  *buildScenario(horizonDays) {
    const best = this.deepSeries(horizonDays);
    if (!best) return null;
    const sc = this.scenario ?? {};
    // Падение на сто процентов и глубже — не сценарий, а неверный ввод:
    // логарифм ушёл бы в минус бесконечность и все траектории стали бы NaN.
    const asked = sc.cagr ?? null;
    const cagr = asked != null && asked > -1 && Number.isFinite(asked) ? asked : null;

    const closes = best.series.map((r) => r[1]);
    const lr = [];
    for (let i = 1; i < closes.length; i++) {
      lr.push(closes[i] > 0 && closes[i - 1] > 0 ? Math.log(closes[i] / closes[i - 1]) : 0);
    }
    const mean = lr.reduce((a, b) => a + b, 0) / lr.length;
    const varBar = lr.reduce((a, b) => a + (b - mean) ** 2, 0) / (lr.length - 1);
    const barDays = best.stepMs / 86_400_000;
    const barYears = barDays / YEAR_DAYS;
    const info = {
      barDays,
      horizonDays,
      spanDays: best.spanDays,
      series: best.key,
      histVol: Math.sqrt(varBar / barYears),
      cagr,
      independent: best.spanDays / horizonDays,
    };

    const smile = sc.surface?.expiries?.length && sc.spot > 0 && barDays === 1 ? sc : null;
    const built = smile
      ? yield* this.smilePaths(best, horizonDays, smile, cagr)
      : this.varPaths(best, { closes, lr, mean, barYears, curve: sc.curve ?? null, cagr });
    if (!built) return null;
    const base = { ...info, ...built };
    // «Волатильность сценария» — разброс конечного логарифма, приведённый к году.
    if (smile) {
      let m = 0;
      let v = 0;
      for (let p = 0; p < base.paths; p++) m += Math.log(base.ratio[p * base.width + base.bars]);
      m /= base.paths;
      for (let p = 0; p < base.paths; p++) v += (Math.log(base.ratio[p * base.width + base.bars]) - m) ** 2;
      base.scenarioVol = Math.sqrt(v / base.paths / (horizonDays / YEAR_DAYS));
    } else {
      base.scenarioVol = sc.curve ? forwardVol(sc.curve, 0, horizonDays / YEAR_DAYS) : info.histVol;
    }
    base.hold = holdStats(base);
    // Рост центральной линии, который вышел: заданный или, без прогноза, рыночный.
    base.growth = Math.exp(base.meanLog[base.bars] / (horizonDays / YEAR_DAYS)) - 1;
    return base;
  }

  *smilePaths(best, horizonDays, { surface, spot, now }, cagr) {
    // Даты: ближайшие 08:00 UTC и дальше через сутки, последняя — конец горизонта.
    // Первая — не раньше чем через треть суток: раньше ни одна оферта не
    // рассчитывается (8h, купленная в последнюю минуту).
    const DAY = 86_400_000;
    const at = Number.isFinite(now) ? now : surface.now;
    let first = (((8 * 3_600_000 - (at % DAY)) % DAY) + DAY) % DAY / DAY;
    if (first < 0.33) first += 1;
    const times = [0];
    for (let t = first; t < horizonDays - 1e-6; t += 1) times.push(t);
    times.push(horizonDays);
    const bars = times.length - 1;
    if (best.series.length <= bars + 1) return null;
    const { rank, paths } = yield* this.pathOrder(best, bars);
    if (!paths) return null;
    const tables = yield* tabulateSmiles(surfaceAt(surface, at), spot);
    const width = bars + 1;
    const ratio = new Float64Array(paths * width);
    for (let p = 0; p < paths; p++) ratio[p * width] = 1;
    const surf = surfaceAt(surface, at);
    const meanLog = new Float64Array(width);
    const meanGross = new Float64Array(width).fill(1);
    const forwardGross = new Float64Array(width).fill(1);
    const touch = touchTracker(paths);
    for (let j = 1; j <= bars; j++) {
      const T = times[j] / YEAR_DAYS;
      const q = smileQuantiles(tables, surf, spot, T, paths);
      if (!q) return null;
      let m = 0;
      for (let k = 0; k < paths; k++) m += q[k];
      m /= paths;
      let gross = 0;
      for (let k = 0; k < paths; k++) gross += Math.exp(q[k]);
      gross /= paths;
      // Без прогноза средняя цена — точно форвард: сетка квантилей обрезает хвосты
      // и сама по себе недобирает 0,1% на 90 днях.
      forwardGross[j] = forwardAt(surf, spot, T) / spot;
      const shift = cagr != null ? Math.log(1 + cagr) * T - m : Math.log(forwardGross[j] / gross);
      meanLog[j] = m + shift;
      meanGross[j] = gross * Math.exp(shift);
      for (let k = 0; k < paths; k++) q[k] = Math.exp(q[k] + shift);
      for (let p = 0; p < paths; p++) ratio[p * width + j] = q[rank[p * width + j]];
      touch.step(ratio, width, j);
      yield;
    }
    return { ratio, width, paths, bars, times: Float64Array.from(times), smile: true, meanLog, meanGross, forwardGross, touchUp: touch.sorted() };
  }

  varPaths(best, { closes, lr, mean, barYears, curve, cagr }) {
    const hb = best.bars;
    const drift = cagr == null ? mean : Math.log(1 + cagr) * barYears;
    const starts = [];
    for (let i = 0; i + hb < closes.length; i++) if (closes[i] > 0) starts.push(i);
    const paths = starts.length;
    if (!paths) return null;

    // Множители по дням. Без кривой (опционов нет) — единица: ряд исторический.
    const lam = new Float64Array(hb + 1).fill(1);
    if (curve) {
      // Первый проход — только подбор λ: накопленный логарифм X по траекториям
      // ведётся отдельным вектором, матрица строится вторым проходом ниже.
      const X = new Float64Array(paths);
      for (let j = 1; j <= hb; j++) {
        let me = 0;
        let mx = 0;
        for (let p = 0; p < paths; p++) {
          me += lr[starts[p] + j - 1] - mean;
          mx += X[p];
        }
        me /= paths;
        mx /= paths;
        let a = 0;
        let cov = 0;
        let vx = 0;
        for (let p = 0; p < paths; p++) {
          const de = lr[starts[p] + j - 1] - mean - me;
          const dx = X[p] - mx;
          a += de * de;
          cov += de * dx;
          vx += dx * dx;
        }
        a /= paths;
        const b = (2 * cov) / paths;
        const c = vx / paths - totalVariance(curve, j * barYears);
        let l = 1;
        if (a > 1e-18) {
          const disc = b * b - 4 * a * c;
          l = Math.max(0, disc >= 0 ? (-b + Math.sqrt(disc)) / (2 * a) : -b / (2 * a));
        }
        lam[j] = l;
        for (let p = 0; p < paths; p++) X[p] += (lr[starts[p] + j - 1] - mean) * l + drift;
      }
    }

    const width = hb + 1;
    const logs = new Float64Array(paths * width);
    for (let p = 0; p < paths; p++) {
      const i0 = starts[p];
      let cum = 0;
      for (let j = 1; j <= hb; j++) {
        cum += (lr[i0 + j - 1] - mean) * lam[j] + drift;
        logs[p * width + j] = cum;
      }
    }
    // Точная посадка геометрического среднего на цель. Только когда цель
    // задана: без сценария ряд должен оставаться ровно тем, что пришло с биржи,
    // иначе «сырой» режим перестал бы быть сырым.
    let resid = 0;
    if (cagr != null) {
      let acc = 0;
      for (let p = 0; p < paths; p++) acc += logs[p * width + hb];
      resid = hb * drift - acc / paths;
    }
    const ratio = new Float64Array(paths * width);
    const meanLog = new Float64Array(width);
    const meanGross = new Float64Array(width);
    meanGross[0] = 1;
    for (let p = 0; p < paths; p++) {
      ratio[p * width] = 1;
      for (let j = 1; j <= hb; j++) {
        const x = logs[p * width + j] + (resid * j) / hb;
        meanLog[j] += x / paths;
        ratio[p * width + j] = Math.exp(x);
        meanGross[j] += ratio[p * width + j] / paths;
      }
    }
    const touch = touchTracker(paths);
    for (let j = 1; j <= hb; j++) touch.step(ratio, width, j);
    return { ratio, width, paths, bars: hb, meanLog, meanGross, touchUp: touch.sorted() };
  }

  pathSeries(firstDays, cycleDays, horizonDays) {
    if (!(cycleDays > 0) || !(firstDays > 0)) return null;
    // Сколько сеттлментов помещается в горизонт: первый через τ, дальше через
    // цикл. Если до первого дальше, чем весь горизонт, оферта не рассчитается
    // ни разу.
    const n = horizonDays < firstDays ? 0 : 1 + Math.floor((horizonDays - firstDays) / cycleDays);
    if (!(n >= 1)) return null;

    // Траектории общие для всех оферт: здесь мы только снимаем с них свои
    // контрольные точки. Первая — на τ, дальше через цикл; всё округляется до
    // баров ряда, потому что доли своего шага ряд не разрешает.
    const base = this.scenarioPaths(horizonDays);
    if (!base) return null;
    const paths = base.paths;
    const cycleBars = Math.max(1, Math.round(cycleDays / base.barDays));
    const firstBars = barAt(base, firstDays);
    if (firstBars > base.bars) return null;

    // Ключ кэша строится по УЖЕ ОКРУГЛЁННЫМ барам, а не по сырым суткам.
    // τ убывает непрерывно, и ключ вида firstDays.toFixed(4) менялся каждые
    // восемь секунд: за час набегали сотни матриц по несколько мегабайт, и все
    // оставались в памяти. По барам ключ стабилен целые сутки.
    const id = `paths:${horizonDays}:${firstBars}:${cycleBars}:${n}`;
    let heavy = this.cache.get(id);
    if (heavy === undefined) {
      const runMin = new Float64Array(paths * n);
      const runMax = new Float64Array(paths * n);
      const terminal = new Float64Array(paths);
      for (let p = 0; p < paths; p++) {
        const row = p * base.width;
        let lo = Infinity;
        let hi = -Infinity;
        for (let k = 0; k < n; k++) {
          const v = base.ratio[row + Math.min(base.bars, firstBars + k * cycleBars)];
          if (v < lo) lo = v;
          if (v > hi) hi = v;
          runMin[p * n + k] = lo;
          runMax[p * n + k] = hi;
        }
        terminal[p] = base.ratio[row + base.bars];
      }
      heavy = { runMin, runMax, terminal };
      this.cache.set(id, heavy);
    }

    // Тяжёлые массивы кэшируются по барам, а точные в сутках величины считаются
    // на каждый вызов: они дёшевы, а округлять их до бара было бы враньём.
    return {
      runMin: heavy.runMin,
      runMax: heavy.runMax,
      terminal: heavy.terminal,
      paths,
      cycles: n,
      firstDays,
      cycleDays,
      horizonDays,
      // Когда случается последний смоделированный сеттлмент и сколько после
      // него остаётся незакрытого хвоста горизонта.
      modeledDays: firstDays + (n - 1) * cycleDays,
      tailDays: Math.max(0, horizonDays - (firstDays + (n - 1) * cycleDays)),
      // Куда контрольные точки легли после округления до баров ряда. Рядом с
      // firstDays это показывает, какое разрешение реально доступно: на дневном
      // ряду τ = 1.2 суток и τ = 0.8 суток дают одну и ту же первую точку.
      firstCheckpointDays: firstBars * base.barDays,
      cycleCheckpointDays: cycleBars * base.barDays,
      barDays: base.barDays,
      // Вес выборки меряется горизонтом, а не длиной цикла: наблюдение здесь —
      // это целое окно длиной H, и непересекающихся окон в истории ровно
      // столько, сколько горизонтов в неё помещается.
      independent: base.independent,
      spanDays: base.spanDays,
      series: base.series,
    };
  }

  /**
   * Те же контрольные точки, но отсортированные: running[k] — распределение
   * нарастающего максимума за первые k+1 циклов, runningDown[k] — минимума.
   * Вероятность для любого страйка после этого — один двоичный поиск.
   */
  pathExtremes(firstDays, cycleDays, horizonDays) {
    const base = this.pathSeries(firstDays, cycleDays, horizonDays);
    if (!base) return null;
    // Ключ, как и у попутевых рядов, по округлённым барам: сортированные ряды
    // выводятся из них однозначно.
    const id = `sorted:${horizonDays}:${Math.round(base.firstCheckpointDays / base.barDays)}:${Math.round(
      base.cycleCheckpointDays / base.barDays,
    )}:${base.cycles}`;
    const cached = this.cache.get(id);
    if (cached !== undefined) return cached;
    const n = base.cycles;
    const running = [];
    const runningDown = [];
    for (let k = 0; k < n; k++) {
      const up = new Float64Array(base.paths);
      const down = new Float64Array(base.paths);
      for (let p = 0; p < base.paths; p++) {
        up[p] = base.runMax[p * n + k];
        down[p] = base.runMin[p * n + k];
      }
      up.sort();
      down.sort();
      running.push(up);
      runningDown.push(down);
    }
    const hit = {
      running,
      runningDown,
      maxima: running[n - 1],
      minima: runningDown[n - 1],
      cycles: n,
      firstDays,
      cycleDays,
      paths: base.paths,
      spanDays: base.spanDays,
      series: base.series,
      independent: base.independent,
    };
    this.cache.set(id, hit);
    return hit;
  }

  /**
   * Множитель цены за горизонт при простом удержании BTC — база сравнения,
   * без которой стоимость любой стратегии нечитаема: на пятилетней выборке
   * биткоин сам по себе рос, и часть результата любой конфигурации это просто
   * он. Считается по самому глубокому ряду.
   */
  holdGross(horizonDays) {
    // База считается по ТЕМ ЖЕ траекториям, что и стратегии, иначе сравнение
    // велось бы с другим рынком.
    return this.scenarioPaths(horizonDays)?.hold ?? null;
  }

  /**
   * Историческая выборка, приведённая к сегодняшнему рынку: пут «на деньгах» по
   * ней стоит столько же, сколько на рынке опционов (scaleToPut), а среднее цены
   * равно форварду. Строки продукта отличаются только страйком — выборка одна.
   */
  scaled(tauDays, sigma, Teff, gross) {
    const hist = this.returns(tauDays);
    if (!hist?.sorted.length || !(sigma > 0) || !(hist.sigma > 0) || !(Teff > 0) || !(gross > 0)) return null;
    // Намеренно без кэша результата: он зависит от времени до сеттлмента и от
    // спота, ключ был бы новым на каждом кадре, и карта росла бы неограниченно
    // (замер: девять гигабайт за час работы вкладки). Запоминается только масштаб
    // прошлого кадра — одно число, с которого начинается поиск нового.
    const target = black76Put(1, 1, sigma, Teff);
    const plain = sigma * Math.sqrt(Teff);
    const fit = scaleToPut(hist.std, target, plain * (hist.stretch ?? 1.1));
    if (!fit) return null;
    hist.stretch = fit.s / plain;
    // Среднее цены садится на форвард точно: деление на M внутри scaleToPut и
    // есть мартингальная поправка.
    const drift = Math.log(gross / fit.mean);
    const out = new Float64Array(hist.std.length);
    for (let j = 0; j < out.length; j++) out[j] = hist.std[j] * fit.s + drift;
    return out;
  }

  /** Отсортированные логарифмические доходности на горизонте tauDays. */
  returns(tauDays) {
    const p = this.pick(tauDays);
    if (!p) return null;
    const id = `${p.key}:${p.bars}`;
    let hit = this.cache.get(id);
    if (!hit) {
      const closes = this.raw[p.key].series.map((r) => r[1]);
      const sorted = logReturns(closes, p.bars);
      // Среднее и разброс самой выборки: по ним она приводится к сегодняшнему
      // рынку. Считаем один раз вместе с рядом, чтобы не пересчитывать на
      // каждую строку таблицы.
      const mean = sorted.length ? sorted.reduce((a, b) => a + b, 0) / sorted.length : 0;
      const variance =
        sorted.length > 1 ? sorted.reduce((a, b) => a + (b - mean) ** 2, 0) / (sorted.length - 1) : 0;
      hit = {
        sorted,
        // Та же выборка, подготовленная к ответам за O(log n) на строку.
        prep: prepareSample(sorted),
        mean,
        sigma: Math.sqrt(variance),
        // Выборка без среднего в единицах своего отклонения: её растягивает scaled.
        std: variance > 0 ? Float64Array.from(sorted, (r) => (r - mean) / Math.sqrt(variance)) : null,
        key: p.key,
        bars: p.bars,
        spanDays: p.spanDays,
        // Сколько в выборке непересекающихся окон — честная мера её веса.
        independent: tauDays > 0 ? p.spanDays / tauDays : null,
      };
      this.cache.set(id, hit);
    }
    return hit;
  }
}

/**
 * Наибольшая цена каждой траектории с учётом движения внутри суток. Траектория
 * известна в суточных точках, а лимитный ордер срабатывает в любой момент;
 * непрерывный максимум выше суточного в среднем на 0,5826 отклонения шага
 * (Бродье — Глассерман — Коу, 1997). Отклонение — по движениям самих траекторий.
 */
const DISCRETE_TOUCH = 0.5826;
function touchTracker(paths) {
  const max = new Float64Array(paths);
  return {
    step(ratio, width, j) {
      let m = 0;
      let q = 0;
      for (let p = 0; p < paths; p++) {
        const x = Math.log(ratio[p * width + j] / ratio[p * width + j - 1]);
        m += x;
        q += x * x;
      }
      m /= paths;
      const up = Math.exp(DISCRETE_TOUCH * Math.sqrt(Math.max(0, q / paths - m * m)));
      for (let p = 0; p < paths; p++) {
        const v = ratio[p * width + j] * up;
        if (v > max[p]) max[p] = v;
      }
    },
    sorted: () => max.sort(),
  };
}

/** Простое удержание BTC на тех же траекториях: среднее, медиана, геометрическое. */
function holdStats(base) {
  const all = new Float64Array(base.paths);
  let acc = 0;
  let accLog = 0;
  for (let p = 0; p < base.paths; p++) {
    const v = base.ratio[p * base.width + base.bars];
    all[p] = v;
    acc += v;
    accLog += Math.log(v);
  }
  return {
    gross: acc / base.paths,
    grossMedian: median(all),
    // Геометрическое — то, во что превратится капитал при удержании, а не
    // среднее по эпизодам. Именно оно сопоставимо с геометрическим стратегий.
    grossGeo: Math.exp(accLog / base.paths),
    n: base.paths,
    series: base.series,
    spanDays: base.spanDays,
  };
}

const SERIES_LABEL = { 60: '1ч', 240: '4ч', D: '1д' };

/**
 * Рост центральной линии выборки: среднее логарифмического прироста за бар,
 * приведённое к году. Одно число на всю историю, одинаковое на любом горизонте.
 *
 * Именно логарифмическое среднее, а не арифметическое и не наклон регрессии.
 * Арифметическое на скошенном распределении завышено на всю волатильность: на
 * живых данных оно даёт 29.6% годовых там, где логарифмическое даёт 13.5%.
 * Лог-регрессия на пятилетнем окне непригодна — 31% при R² около 0.5 и линия на
 * 36% выше сегодняшней цены. Наклон Тейла — Сена на этих данных даёт 33%: медиана
 * попарных наклонов ловит короткие отрезки внутри роста 2024–26, потому что
 * выборка начинается в медвежьей фазе, а кончается в бычьей.
 *
 * ПОЧЕМУ БОЛЬШЕ НЕ ПО ОКНАМ ДЛИНОЙ С ГОРИЗОНТ. Прежняя версия усредняла прирост
 * по перекрывающимся окнам длиной H. В замкнутой форме это
 *
 *     (Σ последних H логов цены − Σ первых H логов) / (N − H),
 *
 * то есть наклон между средним лог-уровнем первых H дней и последних H дней,
 * делённый на расстояние между центрами окон, — двухточечная оценка со
 * сглаженными концами, а вовсе не среднее по многим наблюдениям. Отсюда
 * зависимость от H, и она оказалась разрушительной: на одном и том же ряду
 * 13.0% при H=30, 8.1% при 180, 18.9% при 365, 29.0% при 500. Переключение
 * горизонта меняло не срок расчёта, а предпосылку о рынке, и числа блока
 * стратегии прыгали 21.7 → 17.6 → 27.1 без всякого содержательного повода.
 *
 * Замена не точнее: стандартная ошибка ЛЮБОЙ оценки дрейфа на этой выборке
 * равна σ/√T = 52.5%/√5.09 = 23.3% годовых, и весь прежний разброс укладывался
 * в 0.9 этой ошибки. Смысл замены в другом: величина не должна меняться, когда
 * пользователь двигает посторонний регулятор. Побочно ушёл и свободный параметр —
 * длина окна сглаживания, выбор которой был произволен (30 дней дают 13.0%,
 * 60 дней — 9.7%).
 *
 * Считается по сырой истории, без сценария: это отправная точка, от которой
 * пользователь задаёт свой взгляд, а не результат его же взгляда.
 */
export function sampleCagr(history) {
  // Самый глубокий доступный ряд: оценке дрейфа нужна длина выборки, а не
  // разрешение. Часовой ряд покрывает считанные месяцы и описал бы последний
  // режим рынка, а не пятилетний.
  let best = null;
  for (const key of ['60', '240', 'D']) {
    const s = history?.raw?.[key];
    if (!s?.series?.length || s.series.length < 3 || !s.stepMs) continue;
    const spanDays = (s.series.length * s.stepMs) / 86_400_000;
    if (!best || spanDays > best.spanDays) best = { spanDays, series: s.series, stepMs: s.stepMs };
  }
  if (!best) return null;
  let acc = 0;
  let n = 0;
  for (let i = 1; i < best.series.length; i++) {
    const a = best.series[i - 1][1];
    const b = best.series[i][1];
    if (a > 0 && b > 0) {
      acc += Math.log(b / a);
      n++;
    }
  }
  if (!n) return null;
  const barYears = best.stepMs / 86_400_000 / YEAR_DAYS;
  return Math.exp(acc / n / barYears) - 1;
}

// Ключ корзины сводки перцентилей теперь один на весь проект — bucketKey из
// quant.js. Три независимые копии «которые обязаны совпадать побайтово» жили
// в этом файле, в web/archive.js и в scripts/record.mjs.
export { bucketKey as statsBucketKey };

/**
 * То, что у всех строк одного продукта общее: форвард на дату сеттлмента,
 * σ «на деньгах» срока и две исторические выборки — сырая (кэш History, по
 * барам) и нормированная под σ ATM и форвард (только на этот вызов: она зависит
 * от непрерывных величин, и долгоживущий кэш по ним был бы течью).
 */
function productSide({ memo, timing, surface, spot, history, T, Teff }) {
  // Всё это зависит только от даты расчёта: обычный и VIP-продукт одной даты делят расчёт.
  const key = timing.tauDays;
  const hit = memo?.get(key);
  if (hit) return hit;
  const forward = surface ? forwardAt(surface, spot, T) : spot;
  const sigmaAtm = surface ? volAt(surface, spot, forward, T) : null;
  const hist = history ? history.returns(timing.tauDays) : null;
  const scaled = hist && sigmaAtm > 0 && spot > 0 ? history.scaled(timing.tauDays, sigmaAtm, Teff, forward / spot) : null;
  // Граница худших 5% исходов — одна на дату, по всей улыбке.
  const tail = surface ? smileTail(surface, spot, T) : null;
  const out = { forward, sigmaAtm, hist, tail, scaledPrep: scaled?.length ? prepareSample(scaled) : null };
  memo?.set(key, out);
  return out;
}

/**
 * Полный расчёт одной оферты (страйк + направление внутри продукта).
 */
export function buildRow({ product, level, direction, now, spot, surface, history, riskFree, riskFreeBtc, amount, bad = 0, stats, memo = null }) {
  const timing = productTiming(product, now);
  const strike = Number(level.selectPrice);
  const apy = apyFromE8(level.apyE8);
  const i = interestRate(apy, timing.yieldDays);
  const aprEff = effectiveApr(apy, timing.yieldDays, timing.lockDays);
  // APR в цикле — по первому следующему циклу: у недельных и календарных серий
  // его начисление короче срока самой оферты.
  const aprChained = chainedApr(apy, timing.nextYieldDays, timing.cycleDays);

  const T = Math.max(timing.tauDays, 0) / YEAR_DAYS;
  const Teff = twapEffectiveT(T);
  const sigma = surface ? volAt(surface, spot, strike, T) : null;
  // Наклон улыбки в точке страйка: без него вероятность — логнормальная N(∓d₂).
  const skew = surface && sigma > 0 ? volSlopeAt(surface, spot, strike, T) : null;

  // Всё, что одно на продукт, считается один раз: форвард, σ «на деньгах» и
  // нормированная историческая выборка. Память живёт один вызов buildRows.
  const perProduct = productSide({ memo, timing, surface, spot, history, T, Teff });
  const { forward, hist, scaledPrep } = perProduct;

  // Оценка зовётся и без волатильности: признак «ниже альтернативной ставки»
  // от σ не зависит, а цены и премии без неё просто остаются пустыми.
  const valued = valueOffer({ direction, strike, apy, timing, forward, sigma, riskFree, riskFreeBtc, skew });

  // Глубина конвертации под мерой рынка опционов. Это та же цена опциона, но
  // выраженная не как вероятность события, а как доля капитала: сколько теряется
  // в среднем, сколько теряется в самих случаях конвертации и насколько глубоко
  // уходит цена в худших пяти процентах исходов. Условная потеря делится на
  // вероятность из улыбки — ту же, что показана в «P рын.».
  // Потеря в худших 5% — по всей улыбке: граница этих исходов одна на дату.
  const stress = stressFromTail({
    direction,
    strike,
    price: valued.optionPrice,
    base: direction === 'BuyLow' ? strike : spot,
    tail: direction === 'BuyLow' ? perProduct.tail?.low : perProduct.tail?.high,
  });
  const lossRN = sigma > 0 ? rnLossProfile({ direction, forward, strike, sigma, Teff, spot, p: valued.pTriggerRN, stress }) : null;

  // Историческая частота срабатывания на том же горизонте.
  //
  // Сырая частота описывает мир, в котором BTC ходил с волатильностью около 52%
  // годовых и рос на 12% в год. Сегодня рынок опционов оценивает ближайшие дни
  // в 17–25%. Подставлять в решение о завтрашней оферте распределение
  // пятилетней давности — значит мерить не сегодняшний риск, а средний за пять
  // лет. Поэтому рядом всегда живёт вторая серия: та же выборка, приведённая к
  // сегодняшней волатильности и центрированная на сегодняшний форвард. От
  // истории в ней остаётся то, ради чего её и берут, — форма распределения,
  // толстые хвосты и асимметрия, которых нет у логнормального приближения.
  //
  // Важно, что серии именно две и целиком: вероятность, ожидаемая потеря и
  // ожидаемая доходность внутри одной серии считаются по одному распределению.
  // Раньше вероятность бралась из нормированного мира, а потеря — из сырого, и
  // одна карточка описывала два разных рынка сразу.
  //
  // Нормированная серия одна на срок: выборка растягивается под σ «на деньгах»
  // этого срока, а не под σ своего страйка. Улыбка уже несёт рыночную надбавку
  // за толстый хвост, история — свой; растягивать историю под σ дальнего страйка
  // значило учесть хвост дважды. Тот же принцип уже работает в траекторном слое.
  let pHist = null;
  let pHistScaled = null;
  let shortfall = null;
  let shortfallScaled = null;
  let lossHist = null;
  let lossHistScaled = null;
  if (hist?.prep) {
    const x = Math.log(strike / spot);
    const below = sampleCdf(hist.prep, x);
    pHist = direction === 'BuyLow' ? below : 1 - below;
    lossHist = sampleLossProfile(hist.prep, spot, strike, direction);
    shortfall = lossHist?.expected ?? null;
    if (scaledPrep) {
      const belowScaled = sampleCdf(scaledPrep, x);
      pHistScaled = direction === 'BuyLow' ? belowScaled : 1 - belowScaled;
      lossHistScaled = sampleLossProfile(scaledPrep, spot, strike, direction);
      shortfallScaled = lossHistScaled?.expected ?? null;
    }
  }

  // Ставка, которую платил бы рынок опционов за тот же риск, в тех же единицах
  // (эффективный APR). Разница с фактической офертой — это и есть премия Bybit.
  // Со стоимостью денег: деньги за срок блокировки заработали бы и без риска.
  const fairAprEff = fairAprEffective({
    direction,
    optionPrice: valued.optionPrice,
    strike,
    forward,
    df: valued.df,
    lockDays: timing.lockDays,
  });

  // Ожидаемая чистая доходность по историческому распределению.
  //
  // Buy Low: выплата на вложенный доллар равна (1+i)·min(1, S/K), а её
  // ожидание — (1+i)(1 − E[(K−S)⁺]/K). Здесь единица берётся из того, что
  // вложен ровно доллар, и это точно.
  //
  // Sell High считается относительно другой базы: вложен BTC, стоящий сегодня
  // spot, а выплата равна (1+i)·min(S, K). Ожидание в долях сегодняшней
  // стоимости — (1+i)(E[S]/spot − E[(S−K)⁺]/spot). Подставлять сюда единицу
  // вместо E[S]/spot нельзя: это молча приравнивает ожидаемую цену BTC к
  // текущей и на длинных сроках занижает результат на весь исторический дрейф.
  const expNetFrom = (sf, prep) => {
    if (sf == null || !(timing.lockDays > 0)) return null;
    let value = null;
    if (direction === 'BuyLow') {
      value = (1 + i) * (1 - sf);
    } else if (prep) {
      value = (1 + i) * (prep.meanGross - sf);
    }
    return value == null ? null : ((value - 1) * YEAR_DAYS) / timing.lockDays;
  };
  const expNetApr = expNetFrom(shortfall, hist?.prep);
  const expNetAprScaled = expNetFrom(shortfallScaled, scaledPrep);

  // Сколько Bybit платит за риск и сколько нужно по истории.
  const pay = payFor(
    { direction, i, fairAprEff, pRN: valued.pTriggerRN, timing },
    direction === 'BuyLow' ? riskFree : (riskFreeBtc ?? 0),
  );

  // Сумма, с которой считаются деньги строки: введённая, урезанная до плохого
  // исхода и до лимита биржи.
  const maxInvest = Number(level.maxInvestmentAmount);
  const size = sizeFor({
    amount,
    bad: direction === 'BuyLow' ? bad : 0,
    stress: lossRN?.stress ?? null,
    cap: maxInvest,
    notional: direction === 'BuyLow' ? NOTIONAL_USDT : NOTIONAL_BTC,
  });

  // Где доля платы за риск стоит относительно того, что предлагалось раньше на
  // таком же сроке и таком же расстоянии от спота. Не ставка: после обвала
  // ставки растут вместе с волатильностью, и перцентиль ставки зеленел бы
  // почти везде, хотя платят за риск не больше. В отбор величина не входит.
  const moneyness = strike / spot - 1;
  let aprPercentile = null;
  let aprPercentileClamp = '';
  let aprBucketN = null;
  let aprBucketDays = null;
  if (stats?.kind === 'share' && stats.buckets && pay) {
    const key = bucketKey(timing.yieldDays, product.isVipProduct, direction, moneyness);
    const bucket = key ? stats.buckets[key] : null;
    if (bucket) {
      const at = percentileFromQuantiles(stats.quantileLevels, bucket.q, pay.paid);
      // null здесь означает «сравнивать не с чем» — ряд без разброса. Раньше
      // такой случай молча печатался как нижний край шкалы.
      if (at) {
        aprPercentile = at.p;
        aprPercentileClamp = at.clamp;
        aprBucketN = bucket.n;
        aprBucketDays = bucket.days ?? null;
      }
    }
  }

  return {
    productId: product.productId,
    duration: product.duration,
    isVip: !!product.isVipProduct,
    direction,
    strike,
    apy,
    i,
    aprEff,
    aprChained,
    timing,
    maxInvest,
    // Помещается ли сумма и на какую сумму посчитаны деньги.
    fits: size.fits,
    size,
    sum: size.sum,
    pay,
    optionPrice: valued.optionPrice,
    quoteExpiresAt: Number(level.expiredAt),
    // Ставка живёт 2–55 секунд, дальше биржа пересчитает её по-своему. Пока
    // поток жив, не протухает ничего; когда он встал, рекомендовать цену,
    // которой больше нет, нельзя — такую строку показываем, но из отбора
    // исключаем. Отсутствие поля не наказываем.
    quoteStale: Number.isFinite(Number(level.expiredAt)) && Number(level.expiredAt) > 0 && Number(level.expiredAt) < now,
    spot,
    forward,
    sigma,
    sigmaAtm: perProduct.sigmaAtm,
    skew,
    Teff,
    exactExpiry: surface ? hasExactExpiry(surface, timing.settle) : false,
    pRN: valued.pTriggerRN,
    // Логнормальная вероятность без наклона улыбки — для справки и проверок.
    pLognormal: valued.pLognormal,
    pHist,
    pHistScaled,
    histInfo: hist
      ? {
          series: SERIES_LABEL[hist.key] || hist.key,
          n: hist.sorted.length,
          spanDays: hist.spanDays,
          independent: hist.independent,
        }
      : null,
    z: moneynessZ(spot, strike, sigma, Teff),
    moneyness,
    aprPercentile,
    aprPercentileClamp,
    aprBucketN,
    aprBucketDays,
    offerVol: valued.offerVol,
    // Оферта платит меньше альтернативной ставки за свой срок: σ оферты нет.
    belowRiskFree: valued.belowRiskFree,
    volEdge: valued.volEdge,
    edgeApr: valued.edgeApr,
    fairValue: valued.fairValue,
    fairAprEff,
    shortfall,
    shortfallScaled,
    expNetApr,
    expNetAprScaled,
    // Глубина конвертации тремя числами в каждой из мер: средняя потеря,
    // потеря в случаях конвертации и потеря в худших STRESS_LEVEL исходов.
    lossRN,
    lossHist,
    lossHistScaled,
    // Деньги — на сумму, которая реально помещается. bad — средний итог худших
    // 5% исходов в USDT (у Sell High — упущенный рост), gain — преимущество к
    // T-bill (у Sell High — к удержанию BTC) за одну сделку.
    money: withRisk(computeMoney({ direction, amount: size.sum, strike, i, spot }), {
      unit: direction === 'BuyLow' ? size.sum : size.sum * spot,
      stress: lossRN?.stress,
      pay,
    }),
  };
}

function withRisk(money, { unit, stress, pay }) {
  if (!money) return null;
  return {
    ...money,
    bad: Number.isFinite(stress) ? stress * unit : null,
    base: pay ? pay.i0 * unit : null,
    gain: pay?.gain == null ? null : pay.gain * unit,
  };
}

function computeMoney({ direction, amount, strike, i, spot }) {
  if (!(amount > 0)) return null;
  if (direction === 'BuyLow') {
    const payout = amount * (1 + i);
    return {
      interest: payout - amount,
      payoutUsdt: payout,
      btcIfConverted: payout / strike,
      // Сколько стоит полученный BTC по сегодняшней цене — мера «бумажного» убытка,
      // если бы конвертация случилась прямо сейчас по этому страйку.
      btcValueAtSpot: (payout / strike) * spot,
    };
  }
  // Sell High: сумма задаётся в BTC.
  const payoutBtc = amount * (1 + i);
  return {
    interest: payoutBtc - amount,
    payoutBtc,
    usdtIfSold: payoutBtc * strike,
    btcValueAtSpot: payoutBtc * spot,
  };
}

// Ниже этого числа независимых окон историческая частота перестаёт быть
// оценкой чего-либо. При 8 наблюдениях стандартная ошибка вероятности около
// 10 процентных пунктов — такой оценке нельзя позволять управлять отбором.
export const MIN_INDEPENDENT_WINDOWS = 30;

/**
 * Мера задаёт не одно число, а целую серию: вероятность, глубина потери и
 * ожидаемая доходность обязаны считаться по одному распределению. Здесь
 * решается, какая историческая серия работает и есть ли под ней выборка.
 */
function histSide(row, measure) {
  const raw = measure === 'hist';
  // На длинных сроках выборки нет: 237-дневных окон в пяти годах помещается
  // восемь штук, и «худшая из двух» превращалась бы в «случайная из двух».
  const thin = row.histInfo != null && row.histInfo.independent < MIN_INDEPENDENT_WINDOWS;
  return { raw, thin };
}

/**
 * Какая серия рабочая: рынок опционов ('rn') или историческая выборка ('hist').
 *
 * В мере «худшая из двух» серия выбирается по вероятности, и из неё же берутся
 * все три числа глубины. Прежде глубина собиралась покомпонентным максимумом из
 * двух распределений и описывала мир, которого нет ни в одной из мер.
 *
 * cautious — в какую сторону осторожно: 'max' (конвертация — риск) или 'min'
 * (срабатывание желанно: безубыточный выход Sell High).
 */
export function pickSeries(row, measure, cautious = 'max') {
  if (measure === 'rn') return 'rn';
  if (measure === 'hist' || measure === 'hist-scaled') return 'hist';
  const { raw, thin } = histSide(row, measure);
  const a = row.pRN;
  const b = raw ? row.pHist : (row.pHistScaled ?? row.pHist);
  if (a == null) return b == null ? 'rn' : 'hist';
  if (b == null || thin) return 'rn';
  return (cautious === 'min' ? b < a : b > a) ? 'hist' : 'rn';
}

/** Какую вероятность считать рабочей. */
export function pickProbability(row, measure, cautious = 'max') {
  const { raw } = histSide(row, measure);
  return pickSeries(row, measure, cautious) === 'rn' ? row.pRN : raw ? row.pHist : (row.pHistScaled ?? row.pHist);
}

/**
 * Глубина конвертации в той же мере и той же серии, что и рабочая вероятность.
 *
 * Без неё порог вероятности не ограничивает деньги: при одной и той же
 * вероятности около 7% суточная оферта теряет 0.11% капитала, а 236-дневная —
 * 1.57%, то есть в пятнадцать раз больше. Частота говорит «как часто», глубина —
 * «сколько», и решение требует обеих.
 */
export function pickDepth(row, measure, cautious = 'max') {
  const { raw } = histSide(row, measure);
  const h = raw ? row.lossHist : (row.lossHistScaled ?? row.lossHist);
  return pickSeries(row, measure, cautious) === 'rn' ? row.lossRN : h;
}

/**
 * Ожидаемая чистая доходность. Величина по своей природе живёт под реальной
 * мерой, у рынка опционов аналога нет: под Q ожидание любой оферты равно её
 * справедливой цене, и весь ответ уже сидит в премии. Поэтому во всех режимах,
 * кроме «историческая как есть», берётся нормированная серия — та же, из
 * которой считается вероятность в этих режимах.
 */
export function pickExpNet(row, measure) {
  const { raw } = histSide(row, measure);
  return raw ? row.expNetApr : (row.expNetAprScaled ?? row.expNetApr);
}

// ──────────────────────────────────────── прогон оферты по траекториям

/**
 * Сегодняшние лестницы ставок — форма «ставка как функция удаления страйка от
 * цены», по одной на продукт и направление.
 *
 * Лестница Bybit привязана к цене: страйки котируются на заданных удалениях от
 * спота, и неизменная лестница означает неизменную ставку ПО УДАЛЕНИЮ, а не за
 * абсолютным страйком. Прежде траекторный слой начислял сегодняшнюю ставку
 * страйка на каждом цикле, куда бы ни ушла цена: 1d «на деньгах» под 246%
 * продолжал получать 246%, оказавшись на −9% от цены, где лестницы нет вовсе.
 * Строится по всем строкам продукта текущего кадра: это форма, а не котировка.
 *
 * cycleGain(k) — процент за следующий цикл в узлах лестницы. Сегодняшняя ставка
 * отражает риск остатка первого срока (за три часа до закрытия окна у 1d это одни
 * сутки), а следующий цикл длится полностью. Поэтому переносится не ставка, а
 * волатильность оферты: σ узла, сдвинутая вместе с рыночной σ «на деньгах» на
 * срок цикла, даёт цену опциона на весь цикл, а она — процент:
 *   1/(1 + i) = DF − цена(σ, срок цикла)/база.
 * Без σ (нет опционов или оферта ниже альт. ставки) — ставка × дни начисления.
 * market = { surface, riskFree, riskFreeBtc } — без него всё по ставке.
 */
export function laddersFrom(rows, spot, market = null) {
  const groups = new Map();
  for (const r of rows) {
    if (!(r.strike > 0) || !Number.isFinite(r.apy) || !(spot > 0)) continue;
    const key = `${r.productId}|${r.direction}`;
    let list = groups.get(key);
    if (!list) groups.set(key, (list = []));
    list.push(r);
  }
  const out = new Map();
  for (const [key, list] of groups) {
    // Направление по ключу: всё, что не Sell High, — лестница Buy Low.
    const buy = !key.endsWith('|SellHigh');
    list.sort((a, b) => a.strike - b.strike);
    const m = Float64Array.from(list, (r) => r.strike / spot);
    const apy = Float64Array.from(list, (r) => r.apy);
    const memo = new Map();
    const cycle = (cycleDays, accrualDays, lift = 1) => {
      const id = `${cycleDays.toFixed(4)}|${accrualDays.toFixed(4)}|${lift.toFixed(6)}`;
      let hit = memo.get(id);
      if (!hit) memo.set(id, (hit = repriced({ list, m, apy, buy, spot, market, cycleDays, accrualDays, lift })));
      return hit;
    };
    out.set(key, {
      m,
      apy,
      buy,
      cycleGain: (c, a) => cycle(c, a).gain,
      cycleUnder: (c, a, lift) => cycle(c, a, lift).under,
      // Недоплата первой сделки Sell High, в долях сегодняшней цены: по цене её
      // собственного колла, а при вписанном росте — колла при этом росте.
      firstUnder: (r, gain, lift) => {
        const flat = Math.abs(lift - 1) < 1e-9 || !market?.surface;
        const T = r.timing.tauDays / YEAR_DAYS;
        const K = r.strike / lift;
        const price = flat ? r.optionPrice : lift * black76Call(r.forward, K, volAt(market.surface, spot, K, T), twapEffectiveT(T));
        const F = flat ? r.forward : r.forward * lift;
        return ((1 + gain) * (F - price) - F) / spot;
      },
    });
  }
  return out;
}

/**
 * lift — во сколько раз средняя цена за цикл растёт быстрее форварда: 1 без прогноза,
 * при вписанном росте — по нему. Распределение растягивается целиком, поэтому колл
 * стоит lift·Call(f, m/lift) с волатильностью страйка m/lift.
 */
function repriced({ list, m, apy, buy, spot, market, cycleDays, accrualDays, lift = 1 }) {
  const gain = new Float64Array(m.length);
  // Sell High: сколько за цикл не доплачено против цены колла, в долях цены начала цикла.
  const under = buy ? null : new Float64Array(m.length);
  const T = cycleDays / YEAR_DAYS;
  const surface = market?.surface;
  const f = surface ? forwardAt(surface, spot, T) / spot : 1;
  const atm = surface ? volAt(surface, spot, spot * f, T) : null;
  // Деньги заперты от сеттлмента до сеттлмента и ещё до зачисления.
  const lock = cycleDays + 20 / 1440;
  const df = Math.exp((-((buy ? market?.riskFree : market?.riskFreeBtc) ?? 0) * lock) / YEAR_DAYS);
  const Teff = twapEffectiveT(T);
  for (let j = 0; j < m.length; j++) {
    const r = list[j];
    gain[j] = (apy[j] * accrualDays) / YEAR_DAYS;
    if (atm > 0 && r.sigmaAtm > 0 && r.offerVol > 0) {
      const s = r.offerVol * (atm / r.sigmaAtm);
      const price = buy ? black76Put(f, m[j], s, Teff) / m[j] : black76Call(f, m[j], s, Teff) / f;
      const den = df - price;
      if (den > 0) gain[j] = 1 / den - 1;
    }
    if (under) {
      const k = m[j] / lift;
      const own = lift === 1 || !surface ? r.sigma : volAt(surface, spot, spot * k, r.timing.tauDays / YEAR_DAYS);
      under[j] = atm > 0 && r.sigmaAtm > 0 && own > 0 ? lift * ((1 + gain[j]) * (f - black76Call(f, k, own * (atm / r.sigmaAtm), Teff)) - f) : NaN;
    }
  }
  return { gain, under };
}

/**
 * Ставка следующего цикла для удаления m = K/S от цены прошлого сеттлмента.
 *   между страйками лестницы — линейно по m;
 *   ближе к цене, чем ближний страйк (но вне денег), — ставка ближнего края;
 *   дальше от цены, чем дальний страйк, — −1: такой подписки нет;
 *   страйк «в деньгах» (Buy Low: m ≥ 1, Sell High: m ≤ 1) — −1: Bybit таких
 *   страйков не предлагает.
 */
export function ladderRate(L, m) {
  const n = L.m.length;
  if (!n) return -1;
  if (L.buy) {
    if (m >= 1 || m < L.m[0]) return -1;
    if (m >= L.m[n - 1]) return L.apy[n - 1];
  } else {
    if (m <= 1 || m > L.m[n - 1]) return -1;
    if (m <= L.m[0]) return L.apy[0];
  }
  let lo = 0;
  let hi = n - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (L.m[mid] <= m) lo = mid;
    else hi = mid;
  }
  const w = (m - L.m[lo]) / (L.m[hi] - L.m[lo]);
  return L.apy[lo] + w * (L.apy[hi] - L.apy[lo]);
}

/**
 * Одна оферта, повторяемая на всём горизонте, на каждой траектории сценария.
 *
 *  Цикл 0 — сама оферта: её ставка, её срок, её сеттлмент через τ.
 *  Цикл k ≥ 1 — подписка на тот же страйк того же продукта. Ставка — из
 *    сегодняшней лестницы по удалению K/S, где S — цена прошлого сеттлмента
 *    (ladderRate). Если страйк ушёл за дальний край лестницы или оказался «в
 *    деньгах» (после цикла без подписки цена прошла за страйк), подписки в этом
 *    цикле нет: у Buy Low деньги лежат под альтернативную ставку весь цикл и
 *    конвертироваться не могут, у Sell High монета лежит без процента и продана
 *    быть не может.
 *  Сеттлменты — по расписанию серии (settlementSchedule), процент цикла —
 *    ставка × дни его начисления / 365.
 *
 * Buy Low: конвертация на сеттлменте k, если S_k ≤ K; дальше монета держится до
 *   конца горизонта. Без конвертации — капитал плюс процент по остатку горизонта.
 * Sell High: выход на сеттлменте k, если S_k ≥ K; выручка лежит под
 *   альтернативную ставку до конца горизонта. Без выхода — монеты по цене конца.
 *   Итог к удержанию BTC (vsHold) — сумма недоплат: на каждом цикле с подпиской
 *   монета меняется на (1 + i)·min(S, K), а рынок опционов ценит это в
 *   (1 + i)·(F − колл), и до F не хватает столько-то. Траектории решают, сколько
 *   циклов будет и при какой цене. Прямая разница «выручка минус монета в конце»
 *   по траекториям несла случай: независимых отрезков истории десяток-другой, и
 *   оферта с половиной справедливой платы выходила «лучше удержания».
 *   Величины Sell High считаются без себестоимости (w = стоимость в USDT), она
 *   входит делением: так один прогон годится для любой введённой цены покупки.
 */
export function runOffer({ row, base, sched, ladder, spot, horizonDays, riskFree = 0 }) {
  return runProduct({ rows: [row], base, sched, ladder, spot, horizonDays, riskFree })[0];
}

/**
 * Тот же прогон для всех строк одного продукта и направления сразу.
 *
 * Порядок циклов важен для скорости, а не для ответа: внешний цикл — по
 * траекториям, внутренний — по строкам продукта. Цены на сеттлментах одной
 * траектории читаются из матрицы один раз на продукт, а не один раз на строку:
 * матрица на горизонте 365 занимает ~4.6 МБ, и прежний порядок «строка снаружи»
 * прогонял её через память шестьсот девяносто раз за кадр.
 */
export function runProduct({ rows, base, sched, ladder, spot, horizonDays, riskFree = 0, growth = null, keepValues = false }) {
  const n = sched?.n ?? 0;
  const R = rows.length;
  const out = new Array(R).fill(null);
  if (!n || !base || !(spot > 0)) return out;
  const { ratio, width, paths, bars, barDays } = base;
  const firstBars = barAt(base, sched.days[0]);
  if (firstBars > bars) return out;
  const bar = new Int32Array(n);
  const accr = new Float64Array(n);
  const idle = new Float64Array(n);
  for (let k = 0; k < n; k++) {
    // У траекторий по улыбке даты совпадают с датами расчёта, у запасных —
    // шаг ряда от первой точки.
    bar[k] = base.times ? barAt(base, sched.days[k]) : Math.min(bars, Math.max(1, firstBars + Math.round((sched.days[k] - sched.days[0]) / barDays)));
    accr[k] = sched.accrual[k] / YEAR_DAYS;
    // Цикл без подписки: деньги Buy Low весь цикл лежат под альтернативную ставку.
    idle[k] = 1 + (riskFree * sched.cycle[k]) / YEAR_DAYS;
  }
  const tail = 1 + (riskFree * sched.tailDays) / YEAR_DAYS;
  const last = n - 1;
  const days = Float64Array.from(sched.days);
  // Простой выручки Sell High после выхода на сеттлменте k — под альт. ставку.
  const afterExit = new Float64Array(n);
  for (let k = 0; k < n; k++) afterExit[k] = 1 + (riskFree * Math.max(0, horizonDays - days[k])) / YEAR_DAYS;

  // Во сколько раз в среднем вырастет монета от сеттлмента k до конца горизонта.
  const toEnd = new Float64Array(n);
  for (let k = 0; k < n; k++) toEnd[k] = base.meanGross ? base.meanGross[bars] / base.meanGross[bar[k]] : 1;

  // Во сколько раз средняя цена за цикл k опережает форвард: рост, вписанный руками.
  const lifts = new Float64Array(n).fill(1);
  if (base.forwardGross) {
    for (let k = 0, prev = 1; k < n; k++) {
      const now = base.meanGross[bar[k]] / base.forwardGross[bar[k]];
      const x = now / prev;
      lifts[k] = Math.abs(x - 1) < 1e-9 ? 1 : x;
      prev = now;
    }
  }

  // Лестница в координатах цены прошлого сеттлмента x = S/S₀: удаление
  // m = K/S = target/x, поэтому границы m_j переходят в xs_j = target/m_j
  // (по убыванию). Две проверки отсекают «за краем» и «ближе края», и только
  // внутри лестницы нужны двоичный поиск и одно деление. Ответ тот же, что у
  // ladderRate (проверяется тестом против отдельного перебора).
  const nl = ladder ? ladder.m.length : 0;
  const lm = ladder ? ladder.m : null;
  // Процент за цикл в узлах лестницы и его наклон по удалению — на каждый цикл:
  // у месячных и квартальных серий циклы разной длины.
  const gains = new Array(n);
  const slopes = new Array(n);
  const unders = new Array(n);
  for (let k = 1; k < n && nl; k++) {
    unders[k] = ladder.cycleUnder?.(sched.cycle[k], sched.accrual[k], lifts[k]) ?? null;
    const la = ladder.cycleGain ? ladder.cycleGain(sched.cycle[k], sched.accrual[k]) : ladder.apy.map((a) => a * accr[k]);
    if (k > 1 && gains[k - 1] === la) slopes[k] = slopes[k - 1];
    else {
      const slope = new Float64Array(nl);
      for (let j = 0; j + 1 < nl; j++) slope[j] = (la[j + 1] - la[j]) / (lm[j + 1] - lm[j]);
      slopes[k] = slope;
    }
    gains[k] = la;
  }
  // Другой рост BTC — тот же набор траекторий, сдвинутый на каждую дату.
  const lean = new Float64Array(n + 1).fill(1);
  if (growth != null) {
    for (let k = 0; k < n; k++) lean[k] = growthLean(base, growth, bar[k]);
    lean[n] = growthLean(base, growth, bars);
  }
  const spec = rows.map((row) => {
    const ok = row.strike > 0 && Number.isFinite(row.apy);
    const target = row.strike / spot;
    const xs = new Float64Array(nl);
    for (let j = 0; j < nl; j++) xs[j] = target / lm[j];
    const buy = row.direction !== 'SellHigh';
    return {
      ok,
      buy,
      target,
      strike: row.strike,
      apy: row.apy,
      g0: 1 + row.apy * accr[0],
      xs,
      // Buy Low: за краем — x > xs[0]; ближе края — x ≤ xs[nl−1].
      // Sell High: за краем — x < xs[nl−1]; ближе края — x ≥ xs[0].
      xFirst: nl ? xs[0] : 0,
      xLast: nl ? xs[nl - 1] : 0,
      near: buy ? nl - 1 : 0,
      hits: 0,
      acc: 0,
      accExitG: 0,
      under0: !buy && ladder?.firstUnder ? ladder.firstUnder(row, row.apy * accr[0], lifts[0]) : NaN,
      accHold: 0,
      accDays: 0,
    };
  });
  const values = new Float64Array(R * paths);
  const xk = new Float64Array(n);
  // Нарастающие с конца минимум и максимум цен сеттлментов и произведения
  // множителей простоя: если до конца горизонта цена уже ни разу не вернётся к
  // лестнице, оставшиеся циклы без подписки сворачиваются в одно умножение.
  // Таких «хвостов» больше половины всех серий без подписки.
  const sufMin = new Float64Array(n);
  const sufMax = new Float64Array(n);
  const idleTo = new Float64Array(n); // ∏ idle[1..k]
  idleTo[0] = 1;
  for (let k = 1; k < n; k++) idleTo[k] = idleTo[k - 1] * idle[k];

  for (let p = 0; p < paths; p++) {
    const o = p * width;
    for (let k = 0; k < n; k++) xk[k] = ratio[o + bar[k]] * lean[k];
    // Шаг k опирается на цену прошлого сеттлмента x[k−1], поэтому хвосты — по
    // индексам 0…n−2.
    let lo = Infinity;
    let hi = -Infinity;
    for (let k = n - 2; k >= 0; k--) {
      if (xk[k] < lo) lo = xk[k];
      if (xk[k] > hi) hi = xk[k];
      sufMin[k] = lo;
      sufMax[k] = hi;
    }
    const term = ratio[o + bars] * lean[n];
    for (let r = 0; r < R; r++) {
      const c = spec[r];
      if (!c.ok) continue;
      const { buy, target, xs, xFirst, xLast, near } = c;
      let g = c.g0;
      let x = xk[0];
      let hit = -1;
      // Направления разведены по двум циклам: в горячем месте не должно быть
      // ветвлений на направление. Три четверти шагов — циклы без подписки
      // (страйк за краем лестницы), поэтому они вынесены в самую короткую ветку.
      if (!nl) {
        // Без лестницы — прежняя модель: ставка оферты на каждом цикле.
        if (buy ? x <= target : x >= target) hit = 0;
        for (let k = 1; hit < 0 && k < n; k++) {
          g *= 1 + c.apy * accr[k];
          x = xk[k];
          if (buy ? x <= target : x >= target) hit = k;
        }
      } else if (buy) {
        if (x <= target) hit = 0;
        for (let k = 1; hit < 0 && k < n; k++) {
          if (x > xFirst) {
            // До конца горизонта цена выше дальнего края: подписок больше нет,
            // деньги лежат под альтернативную ставку.
            if (sufMin[k - 1] > xFirst) {
              g *= idleTo[n - 1] / idleTo[k - 1];
              break;
            }
            g *= idle[k];
            x = xk[k];
            continue;
          }
          if (x <= target) {
            // Страйк «в деньгах» (K ≥ S): после цикла без подписки цена прошла
            // под страйк, а такого Buy Low Bybit не предлагает — подписки нет.
            g *= idle[k];
            x = xk[k];
            continue;
          }
          const la = gains[k];
          let gain = la[near];
          if (x > xLast) {
            let lo = 0;
            let hi = nl - 1;
            while (hi - lo > 1) {
              const mid = (lo + hi) >> 1;
              if (xs[mid] >= x) lo = mid;
              else hi = mid;
            }
            gain = la[lo] + (target / x - lm[lo]) * slopes[k][lo];
          }
          g *= 1 + gain;
          x = xk[k];
          if (x <= target) hit = k;
        }
      } else {
        if (x >= target) hit = 0;
        c.accHold += c.under0 * toEnd[0];
        for (let k = 1; hit < 0 && k < n; k++) {
          if (x < xLast) {
            // До конца горизонта цена ниже дальнего края: продаж больше нет.
            if (sufMax[k - 1] < xLast) break;
            x = xk[k];
            continue;
          }
          if (x >= target) {
            // Страйк «в деньгах» (K ≤ S): такого Sell High нет — подписки нет.
            x = xk[k];
            continue;
          }
          const la = gains[k];
          let gain = la[near];
          const un = unders[k];
          let und = un ? un[near] : NaN;
          if (x < xFirst) {
            let lo = 0;
            let hi = nl - 1;
            while (hi - lo > 1) {
              const mid = (lo + hi) >> 1;
              if (xs[mid] >= x) lo = mid;
              else hi = mid;
            }
            const w = target / x - lm[lo];
            gain = la[lo] + w * slopes[k][lo];
            und = un ? un[lo] + (w / (lm[lo + 1] - lm[lo])) * (un[lo + 1] - un[lo]) : NaN;
          }
          c.accHold += g * x * und * toEnd[k];
          g *= 1 + gain;
          x = xk[k];
          if (x >= target) hit = k;
        }
      }
      let v;
      if (buy) {
        v = hit >= 0 ? (g * term) / target : g * tail;
      } else if (hit >= 0) {
        v = g * c.strike * afterExit[hit];
        c.accExitG += g;
        // После продажи доллары растут под T-bill, монета — вместе с форвардом.
        c.accHold += (v * (1 - toEnd[hit] / afterExit[hit])) / spot;
        c.accDays += days[hit];
      } else {
        v = g * term * spot;
        c.accDays += days[last];
      }
      if (hit >= 0) c.hits++;
      values[r * paths + p] = v;
      c.acc += v;
    }
  }

  const scratch = new Float64Array(paths);
  for (let r = 0; r < R; r++) {
    const c = spec[r];
    if (!c.ok) continue;
    const own = values.subarray(r * paths, (r + 1) * paths);
    const common = {
      cycles: n,
      pHit: c.hits / paths,
      paths,
      modeledDays: days[last],
      tailDays: sched.tailDays,
      independent: base.independent,
      series: base.series,
    };
    out[r] = c.buy
      ? {
          ...common,
          value: c.acc / paths,
          valueMedian: median(own, scratch),
          valueGeo: geoMean(own),
          ...(keepValues ? { values: own.slice() } : {}),
        }
      : {
          ...common,
          // Ожидание времени до выхода, ограниченное последним сеттлментом горизонта.
          expExitDays: c.accDays / paths,
          // Средний множитель монет к моменту выхода — по траекториям, где выход был.
          exitGrossMean: c.hits ? c.accExitG / c.hits : null,
          wMean: c.acc / paths,
          // Итог против «держать BTC», в долях сегодняшней цены; без цен опционов — null.
          vsHold: nl && Number.isFinite(c.accHold) ? c.accHold / paths : null,
          wMedian: median(own, scratch),
        };
  }
  return out;
}

/**
 * Во сколько раз цены контрольной даты bar выше при центральной линии growth —
 * так же, как если бы этот рост ввели в поле: средний логарифм даты ln(1 + g)·t.
 */
function growthLean(base, growth, bar) {
  const days = base.times ? base.times[bar] : bar * base.barDays;
  return Math.exp((Math.log(1 + growth) * days) / YEAR_DAYS - base.meanLog[bar]);
}

/**
 * Траекторный слой для набора строк — один прогон на строку, общий для риска за
 * горизонт, стоимости стратегии и блока выхода. Результат кладётся на строку
 * (r.path) с ключом входов: строки пересобираются каждый кадр, так что живёт он
 * один кадр, а внутри кадра второй вызов с теми же входами ничего не считает.
 */
export function pathLayer(rows, { history, spot, horizonDays, riskFree = 0, market = null }) {
  const key = `${horizonDays}|${riskFree}|${history?.uid ?? ''}:${history?.scenarioKey ?? ''}|${spot}`;
  // Строки, которым прогон нужен, — по группам «продукт, направление, τ»:
  // у группы общие сеттлменты и лестница.
  const groups = new Map();
  for (const r of rows) {
    // Ключ строки — входы слоя и сама оферта: копия строки с другим страйком не
    // должна унаследовать чужой прогон.
    const rowKey = `${key}|${r.productId}|${r.direction}|${r.strike}|${r.apy}|${r.timing?.tauDays}`;
    // Прогон, приложенный панелью из своего кэша (frame.js), не пересчитывается:
    // там он обновляется не каждый кадр, а раз в несколько секунд.
    if (r.pathPinned && r.path !== undefined) continue;
    if (r.pathKey === rowKey && r.path !== undefined) continue;
    r.pathKey = rowKey;
    r.path = null;
    if (!history || !(horizonDays > 0)) continue;
    const gk = `${r.productId}|${r.direction}|${r.timing.tauDays}`;
    let g = groups.get(gk);
    if (!g) groups.set(gk, (g = []));
    g.push(r);
  }
  // Траектории строятся, только если есть что по ним прогонять: у панели слой
  // приложен готовым, и синхронного построения здесь быть не должно.
  const base = groups.size ? history.scenarioPaths(horizonDays) : null;
  if (!base) return rows;
  const ladders = laddersFrom(rows, spot, market);
  for (const list of groups.values()) {
    const r0 = list[0];
    const sched = settlementSchedule(r0.timing, horizonDays);
    const res = runProduct({ rows: list, base, sched, ladder: ladders.get(`${r0.productId}|${r0.direction}`), spot, horizonDays, riskFree });
    list.forEach((r, j) => (r.path = res[j]));
  }
  return rows;
}

/**
 * Риск, приведённый к общему горизонту: вероятность того, что при непрерывном
 * повторении этой же оферты страйк сработает хотя бы раз за H дней.
 *
 * Вероятность за одну покупку несравнима между сроками: 7% за 1.6 суток и 7% за
 * 237 суток — это разные вещи, и первая при непрерывном катании означает почти
 * гарантированную конвертацию в течение месяца. Частота берётся по траекториям
 * сценария, поэтому зависимость соседних циклов учтена; циклы без подписки
 * (страйк за краем лестницы) сработать не могут.
 */
export function markHorizonRisk(rows, history, spot, horizonDays, riskFree = 0, market = null) {
  pathLayer(rows, { history, spot, horizonDays, riskFree, market });
  for (const r of rows) {
    if (!r.path) {
      // До сеттлмента дальше, чем весь горизонт: оферта не рассчитается ни разу.
      // Риск у неё наступает после горизонта, и «0% за H дней» читался бы как
      // безопасность, поэтому числа нет.
      r.pHorizon = null;
      r.horizonInfo = { cycles: 0, n: 0, independent: 0, series: null };
      continue;
    }
    r.pHorizon = r.path.pHit;
    r.horizonInfo = { cycles: r.path.cycles, n: r.path.paths, independent: r.path.independent, series: r.path.series };
  }
  return rows;
}

/**
 * Сборка всех строк по направлению с учётом фильтров интерфейса.
 */
export function buildRows({
  products,
  quotes,
  direction,
  now,
  spot,
  surface,
  history,
  riskFree,
  riskFreeBtc,
  amount,
  bad = 0,
  vip,
  measure,
  stats,
  horizonDays = 0,
  // Траекторный слой можно не считать здесь: панель считает его отдельно и не
  // каждый кадр (frame.js), скрипты — сразу.
  paths = true,
}) {
  const rows = [];
  // Поверхность на текущий момент: время до экспираций — от now, а не от
  // момента загрузки. Снимок старше трёх минут (или его отсутствие) делает
  // непригодными все строки сразу — так же, как истёкшая котировка.
  const surf = surface ? surfaceAt(surface, now) : null;
  const optionsAge = surface ? now - (surface.builtAt ?? surface.now) : Infinity;
  const optionsStale = !(optionsAge <= OPTIONS_MAX_AGE_MS);
  // Общее на продукт считается один раз за вызов (см. productSide).
  const memo = new Map();
  for (const product of products) {
    if (product.status !== 'Available') continue;
    if (product.isVipProduct && !vip) continue;
    const timing = productTiming(product, now);
    if (!timing.open) continue;
    // Расхождение метки срока и окна начисления означает, что модель тайминга
    // не описывает продукт. Показывать по нему доходность нельзя.
    if (!timing.labelMatches) continue;

    const quote = quotes.get(String(product.productId));
    if (!quote) continue;
    const levels = direction === 'BuyLow' ? quote.buyLowPrice : quote.sellHighPrice;
    for (const level of levels || []) {
      const row = buildRow({ product, level, direction, now, spot, surface: surf, history, riskFree: riskFree ?? 0, riskFreeBtc, amount, bad, stats, memo });
      // Альтернативная ставка неизвестна — сравнивать не с чем: совета нет.
      row.noRate = riskFree == null;
      row.optionsStale = optionsStale;
      // Дата расчёта вне котируемых опционами: волатильность была бы выдумкой.
      row.noQuotes = !hasQuotes(surf, timing.settle);
      row.pConv = pickProbability(row, measure);
      row.depth = pickDepth(row, measure);
      row.expNet = pickExpNet(row, measure);
      row.excess = row.aprEff != null && riskFree != null ? row.aprEff - riskFree : null;
      rows.push(row);
    }
  }
  // Риск за горизонт нужен обеим сторонам, но на стороне Sell High его считает
  // analyzeSellHigh вместе с остальной механикой выхода — здесь не дублируем.
  if (horizonDays > 0 && history && direction === 'BuyLow' && paths) markHorizonRisk(rows, history, spot, horizonDays, riskFree ?? 0, { surface: surf, riskFree: riskFree ?? 0, riskFreeBtc });
  // Альтернативная ставка — точка фронта при нулевом риске: оферту, которая
  // платит меньше неё, доминирует простое «держать USDT». Такая строка не идёт
  // ни на фронт, ни в карточки, а в полной таблице приглушена.
  for (const r of rows) r.belowAlt = belowAltRate(r, riskFree);
  markSubscriptionFront(rows);
  markLadderInversions(rows);
  // Счётчик — по котировкам: устаревшие опционы показываются отдельной строкой.
  rows.staleCount = rows.filter((r) => r.quoteStale).length;
  rows.optionsStale = optionsStale;
  rows.optionsAgeMs = optionsAge;
  rows.noRate = riskFree == null;
  return rows;
}

/**
 * Фронт подписки: (эффективный APR ↑, P(конв) ↓) среди живых строк не ниже
 * альт. ставки (r.belowAlt проставляет buildRows). Отдельной функцией, потому
 * что панель зовёт её второй раз после фильтра сроков: фронт, посчитанный до
 * фильтра, среди оставшихся строк мог не найти ни одной своей точки.
 *
 * Фронт строится только по живым котировкам: он питает и карточки, и якоря,
 * и график, поэтому протухшая строка, попав на него, расползлась бы по всем
 * рекомендательным блокам сразу. В полных таблицах она остаётся, приглушённая.
 */
export function markSubscriptionFront(rows) {
  const fresh = rows.filter((r) => !isOut(r) && !r.belowAlt);
  const front = paretoFront(fresh, 'aprEff', 'pConv');
  for (const r of rows) r.pareto = front.has(r);
  return rows;
}

/**
 * Перекосы внутри одной лестницы страйков.
 *
 * По смыслу инструмента ставка обязана расти по мере приближения страйка к
 * рынку: ближе страйк — выше шанс конвертации — выше плата за риск. На длинных
 * сроках Bybit это правило регулярно нарушает, и тогда соседний страйк даёт
 * одновременно меньший риск и большую ставку. Такая оферта бессмысленна:
 * тот же продукт, тот же срок, тот же сеттлмент — просто хуже по обоим
 * параметрам. Помечаем её и запоминаем, чем именно она побита.
 */
export function markLadderInversions(rows) {
  const byProduct = new Map();
  for (const r of rows) {
    if (!byProduct.has(r.productId)) byProduct.set(r.productId, []);
    byProduct.get(r.productId).push(r);
  }
  for (const list of byProduct.values()) {
    for (const a of list) {
      // Для Buy Low безопаснее меньший страйк, для Sell High — больший.
      const safer = (b) => (a.direction === 'BuyLow' ? b.strike < a.strike : b.strike > a.strike);
      let best = null;
      for (const b of list) {
        if (b === a || !safer(b)) continue;
        if (b.apy >= a.apy - 1e-12 && (!best || b.apy > best.apy)) best = b;
      }
      a.laddered = best ? { strike: best.strike, apy: best.apy, row: best } : null;
    }
  }
  return rows;
}

/**
 * Ярлык оферты с лучшим преимуществом «платят − нужно» среди карточек. Карточки —
 * только фронт, а утверждение читается как сказанное обо всём рынке, поэтому:
 *   «наибольшее преимущество» — если среди пригодных того же порога (fit) нет большего,
 *   иначе с уточнением «на фронте»;
 *   «ближе всех к окупаемости» — если не ближе ни одна пригодная оферта из all;
 *   иначе ярлыка нет.
 */
export function payTag(top, fit, all) {
  const best = (rows) => rows.every((r) => isStale(r) || r.laddered || !Number.isFinite(r.pay?.edge) || r.pay.edge <= top.pay.edge);
  if (top.pay.edge > 0) return best(fit) ? 'наибольшее преимущество' : 'наибольшее преимущество на фронте';
  return best(all) ? 'ближе всех к окупаемости' : null;
}

/** Строка с наибольшим преимуществом; без оценки «нужно» строка не участвует. */
function bestPaid(rows) {
  const pool = rows.filter((r) => Number.isFinite(r.pay?.edge));
  return pool.length ? pool.reduce((a, b) => (b.pay.edge > a.pay.edge ? b : a)) : null;
}

/**
 * Отбор в блок «оптимальные варианты».
 * Порог риска задаёт пользователь; внутри порога берём фронт Парето —
 * набор, который нельзя улучшить по доходности, не увеличив риск.
 */
export function pickBest({ rows, maxP, limit = 6 }) {
  const eligible = rows.filter((r) => !isOut(r) && !r.belowAlt && r.pConv != null && r.pConv <= maxP && r.aprEff != null);
  const front = paretoFront(eligible, 'aprEff', 'pConv');
  // Только фронт и ничего кроме фронта. Добор доминируемых оферт «для полноты»
  // противоречил самому назначению блока: показанная там оферта заведомо хуже
  // другой показанной оферты сразу по доходности и по риску.
  const list = eligible.filter((r) => front.has(r)).sort((a, b) => a.pConv - b.pConv);
  // Сбрасываем подписи на всём наборе, а не только на фронте: при повторном
  // вызове с другим порогом строка может выпасть из списка и унести с собой
  // подпись от прошлого расчёта.
  for (const r of rows) r.bestTag = null;
  if (!list.length) return [];

  // Шесть карточек подряд с верхнего края фронта — это шесть самых рискованных
  // точек разрешённого диапазона, и при подъёме порога блок терял из вида все
  // осторожные варианты. Поэтому берём два содержательных ответа и равномерный
  // срез между ними: та же логика уже работает в блоке Sell High.
  const out = [];
  const take = (r, tag) => {
    if (!r) return;
    // Одна и та же оферта бывает и самой доходной, и лучшей по цене риска.
    // Тогда карточка одна, но обе причины на ней должны быть названы — иначе
    // вторая молча пропадает и выглядит, будто её не нашли.
    if (out.includes(r)) {
      if (tag && r.bestTag && !r.bestTag.includes(tag)) r.bestTag += ` · ${tag}`;
      else if (tag && !r.bestTag) r.bestTag = tag;
      return;
    }
    r.bestTag = tag;
    out.push(r);
  };
  take(
    list.reduce((a, b) => (b.aprEff > a.aprEff ? b : a)),
    'максимум доходности',
  );
  const top = bestPaid(list);
  if (top) take(top, payTag(top, eligible, rows));
  // Равномерный срез по фронту от осторожного к доходному; уже взятые точки
  // пропускаем, поэтому срез не вырождается в дубликаты.
  const need = limit - out.length;
  if (need > 0) {
    for (let k = 0; k < need; k++) {
      const idx = need === 1 ? 0 : Math.round((k * (list.length - 1)) / (need - 1));
      take(list[idx], null);
    }
    for (const r of list) {
      if (out.length >= limit) break;
      take(r, null);
    }
  }
  return out.sort((a, b) => a.pConv - b.pConv).slice(0, limit);
}

/**
 * Карточки режима стратегии: самый осторожный, самый доходный, с наибольшим
 * преимуществом «платят − нужно» и равномерный срез фронта. Одна оферта
 * может отвечать на два вопроса — тогда карточка одна, а ярлыки склеиваются.
 * Берутся только строки фронта: строки дешевле USDT на него не попадают.
 */
export function pickStrategyCards(frontRows, limit = 6, all = frontRows) {
  const byRisk = [...frontRows].sort((a, b) => a.stratRisk - b.stratRisk);
  for (const r of byRisk) r.bestTag = null;
  const picks = [];
  const take = (r, tag) => {
    if (!r) return;
    if (picks.includes(r)) {
      if (tag && r.bestTag && !r.bestTag.includes(tag)) r.bestTag += ` · ${tag}`;
      else if (tag && !r.bestTag) r.bestTag = tag;
      return;
    }
    r.bestTag = tag;
    picks.push(r);
  };
  if (!byRisk.length) return [];
  take(byRisk[0], 'минимум риска');
  take(
    byRisk.reduce((a, b) => (b.stratGeo > a.stratGeo ? b : a)),
    'максимум стоимости',
  );
  const top = bestPaid(byRisk);
  if (top) take(top, payTag(top, byRisk, all));
  for (let k = 0; picks.length < limit && k < byRisk.length; k++) {
    take(byRisk[Math.round((k * (byRisk.length - 1)) / (limit - 1))], null);
  }
  return picks.sort((a, b) => a.stratRisk - b.stratRisk);
}

/**
 * Посчитан ли у строк Sell High траекторный слой: тогда у каждой есть
 * horizonInfo (у не рассчитывающихся за горизонт — с нулём циклов).
 */
function hasHorizonLayer(rows) {
  return rows.some((r) => r.horizonInfo != null);
}

/**
 * Что даёт Sell High за горизонт независимо от цены покупки: шанс продать, сколько
 * ждать, итог против «просто держать BTC» и шанс лимитной продажи на той же цене.
 * Всё — на одних траекториях. Одна функция на обе таблицы задачи «Продать»: до ввода
 * цены покупки и после под подписью «к держать BTC» стоит одна и та же величина.
 *
 * Траекторий нет (история не загрузилась) — чисел нет, horizonInfo пуст: не считали.
 * Расчёт позже горизонта — чисел нет, horizonInfo.cycles = 0.
 */
export function sellHorizon({ base, spot, horizonDays, qty = 0 }) {
  const hold = base?.hold ?? null;
  const touch = horizonTouch(base, spot);
  const none = { settles: false, pExitHorizon: null, horizonInfo: null, expExitDays: null, vsHold: null, vsHoldMoney: null, vsHoldMedian: null, pTouchHorizon: null };
  return (r) => {
    if (!base || !hold || !(horizonDays > 0)) return none;
    const path = r.path;
    // До первого сеттлмента дальше, чем весь горизонт: оферта не рассчитается ни разу.
    if (!path) return { ...none, horizonInfo: { cycles: 0, n: 0, independent: 0, series: null }, pTouchHorizon: touch(r.strike) };
    // Итог против «просто держать BTC» — в долях СЕГОДНЯШНЕЙ цены. От цены
    // покупки он не зависит: уже случившийся убыток не меняется от того, какую
    // оферту выбрать. Средняя цена на траекториях по умолчанию равна форварду,
    // поэтому это недоплата Bybit, а не ставка на рост (runOffer).
    const vsHold = path.vsHold ?? path.wMean / spot - hold.gross;
    // Деньги итога — на количество, которое реально помещается в лимит.
    const sold = r.sum > 0 ? r.sum : qty > 0 ? qty : NOTIONAL_BTC;
    return {
      settles: true,
      pExitHorizon: path.pHit,
      horizonInfo: { cycles: path.cycles, n: path.paths, independent: path.independent, series: path.series },
      // Ожидаемое время до выхода, ограниченное горизонтом: первый выход
      // наступает через τ, дальше — по расписанию сеттлментов серии.
      expExitDays: path.expExitDays,
      vsHold,
      vsHoldMoney: vsHold * spot * sold,
      vsHoldMedian: path.wMedian / spot - hold.grossMedian,
      pTouchHorizon: touch(r.strike),
    };
  };
}

/**
 * Подбор Sell High под конкретную позицию в BTC.
 * basis — фактическая цена, по которой BTC попал на баланс. Порог безубытка
 * ниже себестоимости на величину начисляемого процента.
 */
export function analyzeSellHigh({ rows, basis, qty, spot, history, measure = 'max', horizonDays = 90, riskFree = 0, market = null, base: givenBase = undefined }) {
  // Траектории панель передаёт вместе с готовым слоем, скрипты берут из истории.
  const base = givenBase !== undefined ? givenBase : history && basis > 0 ? history.scenarioPaths(horizonDays) : null;
  const hold = base?.hold ?? null;
  // Траекторный слой — один прогон на строку; если панель уже приложила его к
  // строкам с теми же входами, здесь ничего не пересчитывается.
  if (history && basis > 0) pathLayer(rows, { history, spot, horizonDays, riskFree, market });
  const view = sellHorizon({ base, spot, horizonDays, qty });
  const out = rows.map((r) => {
    const be = breakevenStrike(basis, r.apy, r.timing.yieldDays);
    const payoutBtc = qty > 0 ? qty * (1 + r.i) : null;
    const usdtIfSold = payoutBtc != null ? payoutBtc * r.strike : null;
    const spent = qty > 0 ? qty * basis : null;
    const rec = cyclesToRecover(
      basis,
      spot,
      r.apy,
      r.timing.yieldDays,
      r.timing.lockDays,
      r.timing.cycleDays,
      400,
      r.timing.nextYieldDays,
    );

    // Шанс выйти за общий горизонт, если крутить именно эту оферту.
    //
    // Без приведения к общему горизонту вероятности несравнимы: 47% за цикл в
    // 55 дней и 41% за цикл в 237 дней — это совершенно разные вещи, а фронт,
    // построенный по такой оси, механически вытаскивает наверх самые длинные
    // продукты. Всё берётся из одного прогона по траекториям сценария
    // (runOffer): зависимость соседних циклов учтена, ставка следующих циклов —
    // по удалению страйка от цены, а циклы за краем лестницы продажи не дают.
    const own = view(r);
    const path = own.settles ? r.path : null;
    let profitAtExit = null;
    let exitSpeed = null;
    let fullValue = null;
    let fullRate = null;
    let fullMedian = null;
    let fullMedianRate = null;
    if (path && basis > 0) {
      // Если выход случился на цикле k, процент в биткоине накопился за все
      // циклы до него. Ветка «выход не состоялся» тоже стоит денег: на руках
      // монеты по цене конца горизонта. Себестоимость входит делением.
      profitAtExit = path.exitGrossMean == null ? null : (path.exitGrossMean * r.strike) / basis - 1;
      fullValue = path.wMean / basis;
      fullMedian = path.wMedian / basis;
      // Стоимость за горизонт приводится к году геометрически — так же, как в
      // режиме стратегии и у баз сравнения.
      fullRate = annualize(fullValue, horizonDays);
      fullMedianRate = annualize(fullMedian, horizonDays);
      // Скорость безубыточного выхода: прибыль, которую выход реально
      // приносит, взвешенная шансом его дождаться и приведённая к полному
      // горизонту. Знаменатель именно H, а не n·цикл.
      exitSpeed = ((profitAtExit ?? 0) * own.pExitHorizon * YEAR_DAYS) / horizonDays;
    }

    return {
      ...r,
      breakeven: be,
      profitable: r.strike >= be,
      ...own,
      // Прибыль, накопленная к фактическому циклу выхода, — она же ось фронта.
      profitAtExit,
      // Скорость безубыточного выхода. Это НЕ ожидаемая доходность стратегии:
      // считается только ветвь, ради которой всё и затевается.
      exitSpeed,
      // А это — полное матожидание обеих ветвей, для честного сравнения.
      fullValue,
      fullRate,
      fullMedian,
      fullMedianRate,
      // Запас над порогом безубытка в процентах цены.
      cushion: be > 0 ? r.strike / be - 1 : null,
      payoutBtc,
      usdtIfSold,
      profitUsdt: usdtIfSold != null && spent != null ? usdtIfSold - spent : null,
      // Доходность выхода не зависит от размера позиции: продаётся (1+i) монеты
      // по цене K против себестоимости basis. Раньше она считалась только при
      // введённом количестве, из-за чего отбор до ввода количества был слеп.
      profitPct: basis > 0 ? ((1 + r.i) * r.strike) / basis - 1 : null,
      recovery: rec,
    };
  });

  // Режим определяется по живым офертам: если безубыточный выход есть только в
  // протухшей котировке, его на самом деле нет.
  const profitable = out.filter((r) => r.profitable && !isOut(r));

  // Осторожная оценка вероятности меняет направление вместе со смыслом
  // срабатывания — у каждой строки свой. Безубыточная строка (страйк не ниже
  // порога): продажа — желанный исход, осторожно брать меньшую из двух
  // вероятностей. Убыточная: срабатывание — продажа в убыток, осторожно брать
  // большую. Прежде знак был один на весь блок (есть ли где-то безубыток), и
  // убыточные строки рядом с безубыточными получали оптимистичную оценку.
  // Глубина берётся из той же серии, что и вероятность.
  if (measure === 'max') {
    for (const r of out) {
      const cautious = r.profitable ? 'min' : 'max';
      r.pConv = pickProbability(r, measure, cautious);
      r.depth = pickDepth(r, measure, cautious);
    }
  }

  // Фронт выхода строится по паре «прибыль от продажи — вероятность продажи».
  //
  // Раньше здесь стоял эффективный APR, механически перенесённый со стороны
  // Buy Low. Это была ошибка. Вдоль лестницы Sell High ставка и вероятность
  // срабатывания движутся в одну сторону: чем ниже страйк, тем и APR выше, и
  // продажа вероятнее. Пара из двух согласованных величин фронта почти не даёт
  // (на живых данных из 186 безубыточных оферт на нём оказывались две) и всегда
  // тянет к самому низкому страйку, то есть к минимальной выручке.
  //
  // Настоящий компромисс выхода другой: выше страйк — больше денег на руки, но
  // меньше шанс, что продажа состоится. Прибыль и вероятность действительно
  // тянут в разные стороны, и фронт по ним содержателен: те же данные дают 16
  // недоминируемых оферт с выручкой от долей процента до 36%.
  // Фронт строится по шансу выйти за общий горизонт, а не по вероятности за
  // цикл: только так оферты разных сроков сравнимы между собой.
  // Есть траекторный слой — ось за горизонт; по одной вероятности за цикл
  // только пока истории нет.
  const axis = hasHorizonLayer(out) ? 'pExitHorizon' : 'pConv';
  // Ось прибыли — накопленная к фактическому циклу выхода, а не за один цикл.
  for (const r of out) r.profitAxis = r.profitAtExit ?? r.profitPct;
  // Оферты с нулевым шансом выйти за горизонт исключаются до построения фронта.
  // Формально самая прибыльная из них недоминируема — по прибыли её никто не
  // превосходит, — и она садилась на край фронта с обещанием +36% при шансе
  // получить их, равном нулю. Недоминируемость здесь вырождена: реализовать
  // такую прибыль за горизонт нельзя ни при каком исходе.
  const reachable = axis === 'pExitHorizon' ? profitable.filter((r) => r.pExitHorizon > 0) : profitable;
  const front = paretoFront(reachable, 'profitAxis', axis, false);
  for (const r of out) r.sellPareto = front.has(r);

  // Без базы сравнения полное матожидание нечитаемо — оно почти всегда отрицательно просто
  // потому, что рынок ушёл ниже себестоимости, и вопрос не в знаке, а в том,
  // лучше ли это бездействия.
  const holdValue = hold && basis > 0 ? (hold.gross * spot) / basis : null;
  const holdMedian = hold?.grossMedian > 0 && basis > 0 ? (hold.grossMedian * spot) / basis : null;
  // Убыточные уходят вниз: они не решают задачу выхода, даже если ставка выше.
  const sorted = out.sort(
    (a, b) => Number(b.profitable) - Number(a.profitable) || (b.aprEff ?? -1) - (a.aprEff ?? -1),
  );
  sorted.baseline =
    holdValue == null
      ? null
      : {
          horizonDays,
          holdValue,
          holdRate: annualize(holdValue, horizonDays),
          holdMedian,
          holdMedianRate: annualize(holdMedian, horizonDays),
          gross: hold.gross,
          n: hold.n,
          series: hold.series,
        };
  return sorted;
}

/**
 * Фронт Парето целиком, от минимального риска к максимальному, с ценой шага.
 *
 * Цена шага — сколько процентных пунктов эффективного APR добавляет один
 * процентный пункт вероятности конвертации. Считается ТОЛЬКО между строками
 * одного срока: там доходность и вероятность относятся к одному и тому же сроку.
 * Между сроками число обманывало — шаг с 8d на 1d назывался «почти бесплатным»,
 * хотя риск за 90 дней вырастал с 30 до 65%, — и поэтому не считается.
 */
export function frontierWithMargins(rows) {
  const front = rows.filter((r) => r.pareto && Number.isFinite(r.pConv) && Number.isFinite(r.aprEff));
  front.sort((a, b) => a.pConv - b.pConv);
  const last = new Map();
  return front.map((r) => {
    const prev = last.get(r.duration) ?? null;
    last.set(r.duration, r);
    const dP = prev ? r.pConv - prev.pConv : null;
    const dA = prev ? r.aprEff - prev.aprEff : null;
    return { ...r, marginal: dP > 1e-9 ? dA / dP : null, gainApr: dA, gainP: dP };
  });
}

/**
 * Шанс, что цена хотя бы раз за горизонт дойдёт до страйка сверху, — на тех же
 * траекториях, что шанс самой оферты. Поэтому он не бывает ниже: цена расчёта
 * выше страйка — значит, лимитный ордер на той же цене уже сработал.
 */
function horizonTouch(base, spot) {
  const up = base?.touchUp;
  if (!up?.length || !(spot > 0)) return null;
  return (strike) => {
    if (strike <= spot) return 1;
    const x = strike / spot;
    let lo = 0;
    let hi = up.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (up[mid] >= x) hi = mid;
      else lo = mid + 1;
    }
    return (up.length - lo) / up.length;
  };
}

/**
 * Ответы на вопрос «что лучше всего в целом», не привязанные к ползунку.
 * Единственного ответа нет, поэтому каждый назван своим вопросом:
 *
 *  edge   — наибольшее преимущество: (платят − нужно) × плата за риск, в годовых.
 *           Это и есть главный фильтр панели.
 *  paid   — где Bybit отдаёт наибольшую долю рыночной платы за риск. Доля
 *           сравнима между сроками; пункты волатильности — нет: пункт σ на одном
 *           дне стоит в годовых вчетверо дороже, чем на 36 днях.
 *  money  — премия к цене опциона, в годовой доходности на вложенное.
 *  expected — максимум ожидаемой чистой доходности по исторической мере.
 *  yield  — максимум эффективного APR: осмысленно, если покупка BTC по страйку
 *           вас устраивает.
 *
 * measure — выбранная мера: от неё зависит, допускается ли к матожиданию
 * короткая историческая выборка. riskFree — альтернативная ставка: матожидание
 * ниже неё помечается (belowAlt).
 */
export function pickAnchors(allRows, { measure = 'max', riskFree = null } = {}) {
  // Якорь — это рекомендация, поэтому протухшие котировки сюда не допускаются.
  // Не допускаются и оферты ниже альтернативной ставки: их доминирует простое
  // «держать деньги под эту ставку», и называть такую оферту лучшей по какому
  // угодно критерию нельзя.
  const rows = allRows.filter((r) => !isOut(r) && !r.belowRiskFree);
  // Матожидание считается по исторической выборке, и на короткой (меньше
  // MIN_INDEPENDENT_WINDOWS независимых окон) управлять отбором ей нельзя — то
  // же правило, что у вероятности. Кроме меры «историческая, как есть»: её
  // пользователь выбрал сам.
  const expPool = measure === 'hist' ? rows : rows.filter((r) => !histSide(r, measure).thin);
  const read = (r, key) => (key === 'edge' || key === 'paid' ? r.pay?.[key] : r[key]);
  const top = (key, from = rows) => {
    const pool = from.filter((r) => Number.isFinite(read(r, key)));
    return pool.length ? pool.reduce((a, b) => (read(b, key) > read(a, key) ? b : a)) : null;
  };

  // Якорь может оказаться доминируемой офертой: критерии у него свои, а пара
  // «доходность — вероятность» устроена иначе. Это не ошибка, но пользователь
  // обязан это видеть, поэтому ищем, чем именно якорь побит.
  const usable = rows.filter((r) => Number.isFinite(r.pConv) && Number.isFinite(r.aprEff));
  const dominatorOf = (r) => {
    if (!r || !Number.isFinite(r.pConv)) return null;
    const better = usable.filter(
      (b) => b !== r && b.aprEff >= r.aprEff && b.pConv <= r.pConv && (b.aprEff > r.aprEff || b.pConv < r.pConv),
    );
    return better.length ? better.reduce((a, b) => (b.aprEff > a.aprEff ? b : a)) : null;
  };

  const out = {};
  for (const [id, key] of [
    ['edge', 'edge'],
    ['paid', 'paid'],
    ['money', 'edgeApr'],
    ['expected', 'expNet'],
    ['yield', 'aprEff'],
  ]) {
    const row = id === 'expected' ? top(key, expPool) : top(key);
    out[id] = row ? { row, key, value: read(row, key), dominator: dominatorOf(row) } : null;
  }
  // Лучшее матожидание может не дотягивать до бездействия: пометка рядом с
  // числом, сама оферта остаётся ответом на свой вопрос.
  if (out.expected && Number.isFinite(riskFree) && out.expected.value < riskFree) {
    out.expected.belowAlt = true;
    out.expected.riskFree = riskFree;
  }
  return out;
}

/**
 * Фронт выхода целиком, от самого вероятного к самому дорогому, с ценой шага.
 *
 * Цена шага здесь — сколько процентных пунктов прибыли добавляет отказ от
 * одного процентного пункта шанса выйти за горизонт. Зеркальный аналог цены
 * шага на стороне Buy Low, только платят здесь не риском, а вероятностью
 * того, что сделка вообще состоится.
 */
export function exitFrontier(rows, { limit = 0 } = {}) {
  const front = rows.filter((r) => r.profitable && r.sellPareto && Number.isFinite(r.profitAxis));
  const key = front.some((r) => Number.isFinite(r.pExitHorizon)) ? 'pExitHorizon' : 'pConv';
  const sorted = [...front].sort((a, b) => b[key] - a[key]);
  // Цена шага — только между строками одного срока, как на стороне Buy Low.
  const last = new Map();
  const out = sorted.map((r) => {
    const prev = last.get(r.duration) ?? null;
    last.set(r.duration, r);
    const dP = prev ? prev[key] - r[key] : null;
    const dProfit = prev ? r.profitAxis - prev.profitAxis : null;
    const step = { ...r, exitAxis: key, gainProfit: dProfit, costP: dP, marginal: dP > 1e-9 ? dProfit / dP : null };
    return step;
  });
  return limit > 0 ? out.slice(0, limit) : out;
}

/**
 * Именованные ответы блока выхода, не привязанные к паре осей фронта.
 *
 * Фронт выхода строится по паре «прибыль к моменту выхода — шанс выйти», и
 * максимум любой величины, монотонно растущей по обеим осям, гарантированно
 * лежит на нём. Скорость выхода — как раз такая: это произведение осей. А вот
 * полное матожидание и его медиана к осям не монотонны, и их максимумы регулярно
 * оказываются вне фронта: сегодня лучшая медиана у страйка, который побит по
 * паре осей соседней строкой, но отвечает на другой вопрос — не «когда я выйду»,
 * а «сколько у меня останется, если выход не состоится».
 *
 * Поэтому такие ответы место не на карточках (там правило «только фронт»), а
 * рядом с полным фронтом — ровно как якоря на стороне Buy Low, с пометкой, чем
 * именно якорь побит.
 */
export function pickExitAnchors(rows) {
  const pool = rows.filter((r) => r.profitable && !isOut(r));
  const read = (r, key) => (key === 'paid' ? r.pay?.paid : r[key]);
  const top = (key) => {
    const p = pool.filter((r) => Number.isFinite(read(r, key)));
    return p.length ? p.reduce((a, b) => (read(b, key) > read(a, key) ? b : a)) : null;
  };

  // Доминирование считается по той же паре, что и фронт: здесь обе величины
  // максимизируются, поэтому «побит» означает «есть оферта не хуже по прибыли и
  // не хуже по шансу выйти, и хотя бы по одной строго лучше».
  const axis = hasHorizonLayer(rows) ? 'pExitHorizon' : 'pConv';
  const usable = pool.filter((r) => Number.isFinite(r.profitAxis) && Number.isFinite(r[axis]));
  const dominatorOf = (r) => {
    if (!r || !Number.isFinite(r.profitAxis) || !Number.isFinite(r[axis])) return null;
    const better = usable.filter(
      (b) =>
        b !== r &&
        b.profitAxis >= r.profitAxis &&
        b[axis] >= r[axis] &&
        (b.profitAxis > r.profitAxis || b[axis] > r[axis]),
    );
    return better.length ? better.reduce((a, b) => (b.profitAxis > a.profitAxis ? b : a)) : null;
  };

  const out = {};
  for (const [id, key] of [
    ['hold', 'vsHold'],
    ['median', 'vsHoldMedian'],
    ['paid', 'paid'],
  ]) {
    const row = top(key);
    out[id] = row ? { row, key, value: read(row, key), axis, dominator: dominatorOf(row) } : null;
  }
  return out;
}

/** Оферта, которая за риск почти не платит: предлагать её незачем. */
export function isJunkSell(r) {
  return Boolean(r.belowRiskFree) || (Number.isFinite(r.pay?.paid) && r.pay.paid < SELL_MIN_PAID);
}

/** Меньше этой доли рыночной платы за проданный колл — не карточка, только таблица. */
export const SELL_MIN_PAID = 0.25;

/**
 * Отбор карточек Sell High.
 *
 * Два набора с противоположным смыслом продажи:
 *   выход    — страйк не ниже порога безубытка: продажа желанна. Карточки — с
 *              фронта «прибыль — шанс выйти за горизонт»;
 *   ожидание — страйк ниже порога: продажа фиксирует убыток. Карточки — с фронта
 *              «ставка — шанс такой продажи».
 *
 * Режим выхода включается, когда хотя бы одна безубыточная оферта выводит с
 * шансом EXIT_MIN_CHANCE и больше: тогда показывается только он. Шанс есть, но
 * меньше, — показываются оба набора (mode 'both'). Прежде режим выхода включала
 * единственная бросовая оферта с шансом 5,6% и прятала режим ожидания.
 *
 * Ярлыки названы тем, что измеряют: «быстрее всего» — наименьшее ожидание среди
 * оферт с шансом не ниже порога, а максимум «прибыль × шанс» — это «наибольшая
 * ожидаемая прибыль». Именованные ответы берутся первыми, остаток — равномерно
 * по оси, чтобы середина фронта не пропадала.
 */
export function pickBestSell({ rows, limit = 6 }) {
  // Подписи сбрасываем на всём наборе, а не только на отобранных: при повторном
  // вызове строка может выпасть из отбора и унести с собой ярлык прошлого расчёта.
  for (const r of rows) {
    r.bestTag = null;
    r.waitPareto = false;
  }
  // С траекторным слоем обе оси считаются за горизонт, и в отбор идут только
  // оферты, которые рассчитаются внутри него хотя бы раз.
  const layered = hasHorizonLayer(rows);
  const settles = (r) => !layered || r.horizonInfo?.cycles > 0;
  const key = layered ? 'pExitHorizon' : 'pConv';
  const usable = rows.filter((r) => !isOut(r));
  const live = usable.filter((r) => !isJunkSell(r));

  const picker = (size) => {
    const out = [];
    const take = (r, tag) => {
      if (!r) return;
      // Одна и та же оферта бывает и самой вероятной, и самой быстрой. Тогда
      // карточка одна, но обе причины на ней должны быть названы.
      if (out.includes(r)) {
        if (tag && r.bestTag && !r.bestTag.includes(tag)) r.bestTag += ` · ${tag}`;
        else if (tag && !r.bestTag) r.bestTag = tag;
        return;
      }
      r.bestTag = tag;
      out.push(r);
    };
    const fill = (pool) => {
      const vals = pool.map((r) => r[key]).filter(Number.isFinite);
      if (!vals.length) return;
      const lo = Math.min(...vals);
      const hi = Math.max(...vals);
      const need = size - out.length;
      for (let k = 1; k <= need; k++) {
        const rest = pool.filter((r) => !out.includes(r) && Number.isFinite(r[key]));
        if (!rest.length) break;
        const target = lo + ((hi - lo) * k) / (need + 1);
        take(
          rest.reduce((a, b) => (Math.abs(b[key] - target) < Math.abs(a[key] - target) ? b : a)),
          null,
        );
      }
      for (const r of pool) {
        if (out.length >= size) break;
        take(r, null);
      }
    };
    return { out, take, fill };
  };
  const most = (pool, k, sign = 1) => {
    const p = pool.filter((r) => Number.isFinite(r[k]));
    return p.length ? p.reduce((a, b) => (sign * (b[k] - a[k]) > 0 ? b : a)) : null;
  };

  // ── выход
  const canExit = (r) => r.profitable && Number.isFinite(r.profitAxis) && (!layered || r.pExitHorizon > 0);
  const exitPool = live.filter(canExit);
  const best = Math.max(0, ...exitPool.map((r) => r[key]).filter(Number.isFinite));
  const real = best >= EXIT_MIN_CHANCE;
  // В режиме выхода карточки — только с разумным шансом: «дороже всего» под
  // шанс 5% — это обещание, а не выход.
  const reachable = real ? exitPool.filter((r) => r[key] >= EXIT_MIN_CHANCE) : exitPool;
  const exitCards = (size) => {
    const front = reachable.filter((r) => r.sellPareto).sort((a, b) => b[key] - a[key]);
    if (!front.length) return [];
    const { out, take, fill } = picker(size);
    take(front[0], 'вернее всего выйти');
    if (real) take(most(reachable, 'expExitDays', -1), 'быстрее всего');
    take(most(front, 'exitSpeed'), 'наибольшая ожидаемая прибыль');
    take(most(front, 'vsHold'), 'меньше всего теряет к удержанию');
    if (real) take(most(front, 'profitAxis'), 'дороже всего');
    fill(front);
    return out.sort((a, b) => b[key] - a[key]).slice(0, size);
  };
  // ── ожидание: продажа — убыток, её шанс минимизируется
  const waitCards = (pool, size) => {
    const usable = pool.filter((r) => settles(r) && Number.isFinite(r.aprEff) && Number.isFinite(r[key]));
    const front = paretoFront(usable, 'aprEff', key, true);
    const ranked = usable.filter((r) => front.has(r)).sort((a, b) => a[key] - b[key]);
    for (const r of ranked) r.waitPareto = true;
    if (!ranked.length) return [];
    const { out, take, fill } = picker(size);
    take(ranked[0], 'минимум риска');
    take(most(ranked, 'aprEff'), 'максимум ставки');
    take(most(ranked, 'vsHold'), 'меньше всего теряет к удержанию');
    fill(ranked);
    return out.sort((a, b) => a[key] - b[key]).slice(0, size);
  };

  if (real) return { mode: 'exit', axis: key, rows: exitCards(limit), wait: [], chance: best };
  // Выйти можно, но единственные такие оферты за риск почти не платят: карточки
  // из них нет, зато такая оферта названа (junk) — на её цене хватит лимитного ордера.
  const junk = best > 0 ? null : most(usable.filter((r) => canExit(r) && isJunkSell(r)), key);
  if (best > 0 || junk) {
    const half = Math.max(1, Math.round(limit / 2));
    const exit = exitCards(half);
    return { mode: 'both', axis: key, rows: exit, wait: waitCards(live.filter((r) => !r.profitable), half), chance: junk ? junk[key] : best, junk };
  }
  return { mode: 'wait', axis: key, rows: waitCards(live, limit), wait: [], chance: 0 };
}

/**
 * Вторая постановка: стратегия до выбранной даты.
 *
 * Блок «Текущая подписка» отвечает на вопрос про одну сделку: сколько даёт
 * именно эта покупка и с какой вероятностью именно она конвертируется. Вопрос
 * законный, но его две оси устроены по-разному. Эффективный APR осмыслен как
 * доходность только если капитал переразмещается после разблокировки — иначе
 * восьмичасовая сделка на 0.2% не даёт 123% годовых. А вероятность относится
 * ровно к одной сделке. То есть ось доходности неявно предполагает сотни
 * повторений, а ось риска — одно, и из-за деления только одной оси на срок
 * фронт механически тянет к самым коротким продуктам.
 *
 * Здесь обе оси построены на одном горизонте H и на одних траекториях:
 *
 *   капитал катает эту же оферту, пока цена не уйдёт ниже страйка;
 *   после конвертации биткоин просто держится до конца горизонта;
 *   если конвертации не было — на руках (1+i)^n USDT плюс процент по остатку.
 *
 * Политика после конвертации — `hold` из бэктеста: обратная нога Sell High
 * консервативно считается нулевой. Основание в docs/БЭКТЕСТ.md: безубыточного
 * страйка нет от 69% до 91% времени, проведённого в биткоине, а когда он есть,
 * то добавляет 3–9% годовых в монетах. То есть модель занижает ценность
 * конвертации, и это осознанный запас в сторону осторожности, а не пропуск.
 *
 * Что модель принимает на веру: лестница ставок — сегодняшняя, как функция
 * удаления страйка от цены (ставка следующих циклов берётся по удалению страйка
 * от цены прошлого сеттлмента; за краем лестницы подписки нет), а траектории
 * цены — сценарные. Поэтому рядом всегда показываются две базы сравнения:
 * удержание USDT и удержание BTC на тех же самых траекториях.
 */
export function computeStrategy({ rows, history, spot, horizonDays, riskFree = 0, market = null, base = null }) {
  if (!history || !(spot > 0) || !(horizonDays > 0)) return null;

  pathLayer(rows, { history, spot, horizonDays, riskFree, market });
  for (const r of rows) {
    r.strategy = null;
    r.stratAnnual = null;
    r.stratGeo = null;
    r.stratRisk = null;
    r.stratPareto = false;
    const path = r.path;
    if (!path || !Number.isFinite(path.value)) continue;
    // Три статистики, и они отвечают на разные вопросы.
    //
    // Среднее арифметическое — ожидание ОДНОГО эпизода. На скошенном вправо
    // распределении оно задаётся правым хвостом.
    // Геометрическое — во что превратится капитал, если политику ПОВТОРЯТЬ.
    // Именно оно складывается по периодам, и именно по нему строится фронт.
    // Медиана — типичный исход. Разрыв со средним и есть мера скошенности.
    r.strategy = {
      value: path.value,
      annual: annualize(path.value, horizonDays),
      valueMedian: path.valueMedian,
      annualMedian: annualize(path.valueMedian, horizonDays),
      valueGeo: path.valueGeo,
      annualGeo: annualize(path.valueGeo, horizonDays),
      pEndBtc: path.pHit,
      cycles: path.cycles,
      modeledDays: path.modeledDays,
      tailDays: path.tailDays,
      paths: path.paths,
      independent: path.independent,
      series: path.series,
    };
    r.stratAnnual = r.strategy.annual;
    r.stratGeo = r.strategy.annualGeo;
    r.stratRisk = r.strategy.pEndBtc;
  }

  // Фронт стратегии — рекомендация, поэтому строится только по живым котировкам.
  // Ось доходности — геометрическая: капитал складывается по периодам, а не
  // усредняется по эпизодам.
  // Держать USDT — точка фронта при нулевом риске: та же альтернативная ставка
  // в геометрическом эквиваленте за горизонт. Строка дешевле неё доминирована
  // бездействием и на фронт и в карточки не идёт; «минимум риска» поэтому не
  // может оказаться хуже USDT.
  const usdtGeo = annualize(1 + (riskFree * horizonDays) / YEAR_DAYS, horizonDays);
  for (const r of rows) r.stratBelowUsdt = Number.isFinite(r.stratGeo) && usdtGeo != null && r.stratGeo < usdtGeo;
  const usable = rows.filter(
    (r) => !isOut(r) && !r.stratBelowUsdt && Number.isFinite(r.stratGeo) && Number.isFinite(r.stratRisk),
  );
  const scen = base ?? history.scenarioPaths(horizonDays);
  // На горизонте, который укладывается в историю меньше десяти раз, порядок
  // оферт на фронте решает случай: фронта нет, базы сравнения остаются.
  const thin = scen != null && scen.independent < MIN_STRATEGY_SPANS;
  const front = thin ? new Set() : paretoFront(usable, 'stratGeo', 'stratRisk');
  for (const r of usable) r.stratPareto = front.has(r);

  const hold = scen?.hold ?? null;
  // Почему фронт пуст, если он пуст: это разные ответы, и путать их нельзя.
  const live = rows.filter((r) => !isStale(r));
  const priced = live.filter((r) => Number.isFinite(r.stratGeo));
  const reason = !scen ? 'history' : !live.length ? 'options' : !priced.length ? 'horizon' : thin ? 'thin' : !front.size ? 'usdt' : '';
  // Ближайшие к USDT — чтобы было видно, сколько до него не хватает.
  const near = reason === 'usdt' ? priced.filter((r) => !isOut(r) && Number.isFinite(r.stratRisk)).sort((a, b) => b.stratGeo - a.stratGeo).slice(0, 3) : [];
  // Сроки, первый расчёт которых позже горизонта: они в сравнении не участвуют.
  const skipped = [...new Map(rows.filter((r) => r.timing.tauDays > horizonDays).map((r) => [r.duration, r.timing.tauDays])).entries()]
    .sort((a, b) => a[1] - b[1])
    .map(([duration, tauDays]) => ({ duration, tauDays }));
  return {
    horizonDays,
    reason,
    near,
    skipped,
    rows: usable.filter((r) => front.has(r)).sort((a, b) => a.stratRisk - b.stratRisk),
    usdtAnnual: riskFree,
    usdtGeo,
    btcAnnual: hold ? annualize(hold.gross, horizonDays) : null,
    btcAnnualMedian: hold ? annualize(hold.grossMedian, horizonDays) : null,
    btcAnnualGeo: hold ? annualize(hold.grossGeo, horizonDays) : null,
    scenario: scen
      ? {
          cagr: scen.cagr,
          growth: scen.growth,
          histVol: scen.histVol,
          scenarioVol: scen.scenarioVol,
          series: scen.series,
          paths: scen.paths,
          independent: scen.independent,
        }
      : null,
    btcInfo: hold ? { n: hold.n, series: hold.series, spanDays: hold.spanDays } : null,
    counted: usable.length,
    stale: rows.filter((r) => isStale(r)).length,
  };
}

// ───────────────────────── при каком росте BTC стратегия лучше USDT и смеси

/**
 * Росты BTC, на которых сравниваются стратегия, USDT и смесь (в год): от −60 до +120%
 * через 2 пункта. С шагом 20–40 граница ошибалась до 13 пунктов.
 */
export const GROWTH_GRID = Array.from({ length: 91 }, (_, j) => (2 * j - 60) / 100);

/** Среднее худших level значений набора. */
function worstMean(values, level = STRESS_LEVEL) {
  const s = Float64Array.from(values).sort();
  const m = level * s.length;
  const whole = Math.floor(m);
  let acc = 0;
  for (let j = 0; j < whole; j++) acc += s[j];
  if (whole < s.length) acc += (m - whole) * s[whole];
  return acc / m;
}

/**
 * Смесь «доля w в BTC, остальное в USDT до конца горизонта» с той же средней
 * потерей в худших 5%, что у стратегии. Итог смеси растёт с ценой BTC, поэтому
 * худшие исходы у неё — худшие исходы BTC, и доля находится сразу:
 *   (1 − w)·U + w·B₅ = V₅   ⇒   w = (U − V₅)/(U − B₅).
 */
function mixGeo(term, v5, usdt) {
  const b5 = worstMean(term);
  const w = b5 >= usdt ? 1 : Math.min(1, Math.max(0, (usdt - v5) / (usdt - b5)));
  let acc = 0;
  for (let p = 0; p < term.length; p++) acc += Math.log(w * term[p] + (1 - w) * usdt);
  return { w, geo: Math.exp(acc / term.length) };
}

/**
 * Для каждой строки: при каком росте BTC её геометрический итог выше, чем у USDT
 * и чем у смеси BTC и USDT с той же потерей в худших 5%. Те же траектории
 * сдвигаются на разный рост центральной линии — в тех же единицах, что поле
 * «Рост BTC»; порядок и разброс не меняются.
 *
 * Возвращает по строке:
 *   usdtFrom — с какого роста лучше USDT (null — ни при каком в пределах сетки);
 *   from, to — где лучше и USDT, и смеси; нет такого роста — null;
 *   here     — на предпосылке: доля BTC в смеси, её итог, худшие 5% стратегии;
 *   se       — ошибка годового итога: разброс, делённый на корень из числа
 *              независимых отрезков истории.
 * Генератор: управление отдаётся после каждого роста, иначе на 365 днях один
 * продукт держал бы страницу дольше 50 мс.
 */
export function* growthBands({ rows, base, ladder, spot, horizonDays, riskFree }) {
  const sched = settlementSchedule(rows[0].timing, horizonDays);
  if (!sched.n || !base) return rows.map(() => null);
  const usdt = 1 + (riskFree * horizonDays) / YEAR_DAYS;
  const at = (growth) => {
    const res = runProduct({ rows, base, sched, ladder, spot, horizonDays, riskFree, growth, keepValues: true });
    const k = growth == null ? 1 : growthLean(base, growth, base.bars);
    const term = new Float64Array(base.paths);
    for (let p = 0; p < base.paths; p++) term[p] = base.ratio[p * base.width + base.bars] * k;
    return res.map((x) => {
      if (!x) return null;
      const v5 = worstMean(x.values);
      const mix = mixGeo(term, v5, usdt);
      return { geo: x.valueGeo, v5, mix, vsUsdt: Math.log(x.valueGeo / usdt), vsMix: Math.log(x.valueGeo / mix.geo), values: x.values };
    });
  };
  const table = [];
  for (const g of GROWTH_GRID) {
    table.push(at(g));
    yield;
  }
  const here = at(null);
  // Граница между соседними узлами — линейно по разнице логарифмов.
  const cross = (j, r, key) => {
    const a = table[j][r][key];
    const b = table[j + 1][r][key];
    return GROWTH_GRID[j] + (a / (a - b)) * (GROWTH_GRID[j + 1] - GROWTH_GRID[j]);
  };
  return rows.map((_, r) => {
    if (!here[r]) return null;
    const J = GROWTH_GRID.length;
    let usdtFrom = null;
    for (let j = 0; j < J; j++) {
      if (table[j][r].vsUsdt > 0) {
        usdtFrom = j === 0 ? -Infinity : cross(j - 1, r, 'vsUsdt');
        break;
      }
    }
    // Лучше обоих: минимум двух разниц положителен. Берётся самый длинный отрезок.
    const both = (j) => Math.min(table[j][r].vsUsdt, table[j][r].vsMix);
    const edge = (j) => {
      const a = both(j);
      const b = both(j + 1);
      return GROWTH_GRID[j] + (a / (a - b)) * (GROWTH_GRID[j + 1] - GROWTH_GRID[j]);
    };
    let from = null;
    let to = null;
    for (let j = 0; j < J; j++) {
      if (!(both(j) > 1e-9)) continue;
      const a = j === 0 ? -Infinity : edge(j - 1);
      let e = j;
      while (e + 1 < J && both(e + 1) > 1e-9) e++;
      const b = e === J - 1 ? Infinity : edge(e);
      if (from == null || b - a > to - from) {
        from = a;
        to = b;
      }
      j = e;
    }
    const x = here[r];
    let m = 0;
    let q = 0;
    for (const v of x.values) {
      const l = Math.log(Math.max(v, 1e-12));
      m += l;
      q += l * l;
    }
    m /= x.values.length;
    const sd = Math.sqrt(Math.max(0, q / x.values.length - m * m));
    const year = YEAR_DAYS / horizonDays;
    return {
      usdtFrom,
      from,
      to,
      worst: x.v5 - 1,
      mixShare: x.mix.w,
      mixGeo: x.mix.geo ** year - 1,
      betterThanMix: x.vsMix > 0,
      se: base.independent > 0 ? (sd * year) / Math.sqrt(base.independent) : null,
    };
  });
}
