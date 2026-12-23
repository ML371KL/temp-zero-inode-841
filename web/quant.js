// Ядро расчётов Dual Assets BTC/USDT.
// Модуль без DOM и без сети: одинаково исполняется в браузере и в Node (scripts/*.mjs).
// Все формулы задокументированы в docs/МАТЕМАТИКА.md — правки держать синхронными.

export const MS_DAY = 86_400_000;
export const YEAR_DAYS = 365;

// Окно усреднения цены сеттлмента: Bybit берёт среднюю спот-цену за 30 минут до 08:00 UTC.
export const TWAP_WINDOW_DAYS = 30 / (24 * 60);

// ────────────────────────────────────────────────────────────── статистика

// Нормальная функция распределения, алгоритм Hart (1968).
// Взят ради относительной точности в хвостах: наивные приближения дают 1e-7
// абсолютной ошибки, а нас интересуют вероятности порядка 1e-3 и меньше.
export function normCdf(x) {
  const z = Math.abs(x);
  let c;
  if (z > 37) {
    c = 0;
  } else {
    const e = Math.exp((-z * z) / 2);
    if (z < 7.071067811865475) {
      let b = 0.0352624965998911 * z + 0.700383064443688;
      b = b * z + 6.37396220353165;
      b = b * z + 33.912866078383;
      b = b * z + 112.079291497871;
      b = b * z + 221.213596169931;
      b = b * z + 220.206867912376;
      let d = 0.0883883476483184 * z + 1.75566716318264;
      d = d * z + 16.064177579207;
      d = d * z + 86.7807322029461;
      d = d * z + 296.564248779674;
      d = d * z + 637.333633378831;
      d = d * z + 793.826512519948;
      d = d * z + 440.413735824752;
      c = (e * b) / d;
    } else {
      let f = z + 0.65;
      f = z + 4 / f;
      f = z + 3 / f;
      f = z + 2 / f;
      f = z + 1 / f;
      c = e / (f * 2.506628274631);
    }
  }
  return x > 0 ? 1 - c : c;
}

/**
 * Обратная функция распределения: рациональное приближение Acklam плюс один
 * шаг уточнения Галлея по normCdf. Нужна для границы худших 5% исходов под мерой Q —
 * «насколько глубоко уйдёт цена в худших 5% исходов». Без уточнения Acklam
 * даёт относительную ошибку 1e-9, с уточнением — машинную точность.
 */
const ACK_A = [-3.969683028665376e1, 2.209460984245205e2, -2.759285104469687e2, 1.38357751867269e2, -3.066479806614716e1, 2.506628277459239];
const ACK_B = [-5.447609879822406e1, 1.615858368580409e2, -1.556989798598866e2, 6.680131188771972e1, -1.328068155288572e1];
const ACK_C = [-7.784894002430293e-3, -3.223964580411365e-1, -2.400758277161838, -2.549732539343734, 4.374664141464968, 2.938163982698783];
const ACK_D = [7.784695709041462e-3, 3.224671290700398e-1, 2.445134137142996, 3.754408661907416];

export function normInv(p) {
  if (!(p > 0) || !(p < 1)) return p <= 0 ? -Infinity : Infinity;
  const low = 0.02425;
  let x;
  if (p < low) {
    const q = Math.sqrt(-2 * Math.log(p));
    x =
      (((((ACK_C[0] * q + ACK_C[1]) * q + ACK_C[2]) * q + ACK_C[3]) * q + ACK_C[4]) * q + ACK_C[5]) /
      ((((ACK_D[0] * q + ACK_D[1]) * q + ACK_D[2]) * q + ACK_D[3]) * q + 1);
  } else if (p <= 1 - low) {
    const q = p - 0.5;
    const r = q * q;
    x =
      ((((((ACK_A[0] * r + ACK_A[1]) * r + ACK_A[2]) * r + ACK_A[3]) * r + ACK_A[4]) * r + ACK_A[5]) * q) /
      (((((ACK_B[0] * r + ACK_B[1]) * r + ACK_B[2]) * r + ACK_B[3]) * r + ACK_B[4]) * r + 1);
  } else {
    const q = Math.sqrt(-2 * Math.log(1 - p));
    x =
      -(((((ACK_C[0] * q + ACK_C[1]) * q + ACK_C[2]) * q + ACK_C[3]) * q + ACK_C[4]) * q + ACK_C[5]) /
      ((((ACK_D[0] * q + ACK_D[1]) * q + ACK_D[2]) * q + ACK_D[3]) * q + 1);
  }
  // Шаг Галлея: e — невязка по функции распределения, u — по плотности.
  const e = normCdf(x) - p;
  const u = e * Math.sqrt(2 * Math.PI) * Math.exp((x * x) / 2);
  return x - u / (1 + (x * u) / 2);
}

// ────────────────────────────────────────────────────────────── Блэк-76

// Цены без дисконтирования: это математическое ожидание выплаты под мерой Q.
// Дисконт применяется отдельно, на уровне оценки сделки, потому что срок
// удержания денег (до expectReceiveAt) не совпадает со сроком опциона (до settlementTime).
export function black76Put(F, K, sigma, T) {
  if (!(T > 0) || !(sigma > 0)) return Math.max(0, K - F);
  const v = sigma * Math.sqrt(T);
  const d1 = (Math.log(F / K) + (v * v) / 2) / v;
  const d2 = d1 - v;
  return K * normCdf(-d2) - F * normCdf(-d1);
}

export function black76Call(F, K, sigma, T) {
  if (!(T > 0) || !(sigma > 0)) return Math.max(0, F - K);
  const v = sigma * Math.sqrt(T);
  const d1 = (Math.log(F / K) + (v * v) / 2) / v;
  const d2 = d1 - v;
  return F * normCdf(d1) - K * normCdf(d2);
}

// Обратная задача: какая волатильность оправдывает данную премию.
// Цена монотонна по sigma, поэтому обычная бисекция надёжнее Ньютона на краях.
export function impliedVol(price, F, K, T, isCall) {
  const intrinsic = isCall ? Math.max(0, F - K) : Math.max(0, K - F);
  const upper = isCall ? F : K;
  if (!(T > 0) || !(price > intrinsic + 1e-12) || price >= upper) return null;
  const priceOf = (s) => (isCall ? black76Call(F, K, s, T) : black76Put(F, K, s, T));
  let lo = 1e-4;
  let hi = 5;
  if (priceOf(hi) < price) return null;
  for (let i = 0; i < 200; i++) {
    const mid = (lo + hi) / 2;
    if (priceOf(mid) < price) lo = mid;
    else hi = mid;
    if (hi - lo < 1e-10) break;
  }
  return (lo + hi) / 2;
}

// Дисперсия среднего по хвосту траектории меньше дисперсии точечной цены.
// Для среднего геометрического броуновского движения на отрезке [T-Δ, T]
// дисперсия логарифма ≈ σ²(T − 2Δ/3). На 8-часовых продуктах поправка
// срезает около 4% срока, на длинных незаметна, но считаем честно.
export function twapEffectiveT(T_years, windowDays = TWAP_WINDOW_DAYS) {
  const delta = windowDays / YEAR_DAYS;
  return Math.max(T_years - (2 * delta) / 3, T_years * 0.05, 1e-9);
}

// ────────────────────────────────────────────────────────────── тайминг продукта

const DURATION_RE = /^(\d+(?:\.\d+)?)([hd])$/i;

export function parseDuration(text) {
  const m = DURATION_RE.exec(String(text || '').trim());
  if (!m) return null;
  const n = Number(m[1]);
  return m[2].toLowerCase() === 'h' ? n / 24 : n;
}

/**
 * Разбор тайминга продукта — ключевое место всей панели.
 *
 * Проценты начисляются строго в окне [subscribeEndAt, settlementTime] и равны
 * номинальному сроку продукта, независимо от того, когда вы подписались.
 * Деньги при этом заперты с момента покупки и до expectReceiveAt
 * (сеттлмент + ~20 минут на перевод). Разница между этими двумя интервалами —
 * мёртвое время, за которое процент не платят.
 */
export function productTiming(product, now) {
  const subStart = Number(product.subscribeStartAt);
  const subEnd = Number(product.subscribeEndAt);
  const settle = Number(product.settlementTime);
  const receive = Number(product.expectReceiveAt);

  // Момент, с которого деньги реально уходят из-под контроля.
  const entry = Math.max(now, subStart);

  const yieldDays = (settle - subEnd) / MS_DAY; // окно начисления процентов
  const labelDays = parseDuration(product.duration);
  const lockDays = (receive - entry) / MS_DAY; // реальная блокировка капитала
  const tauDays = (settle - entry) / MS_DAY; // горизонт ценового риска
  const idleDays = lockDays - yieldDays; // мёртвое время

  // Длина цикла при непрерывном повторении оферты.
  //
  // Деньги, вернувшиеся после сеттлмента, не могут сразу зайти в следующую
  // оферту: надо дождаться закрытия очередного окна подписки (дедлайн общий у
  // всех продуктов, раз в сутки). Для суточного продукта это цикл в двое суток
  // на одни сутки начисления.
  //
  // Какой продукт будет следующим, зависит от серии. Скользящие (до 5 суток)
  // выходят каждый день с тем же сроком. Недельные, месячные и квартальные
  // привязаны к пятницам: после 9d с сеттлментом в пятницу следующий недельный
  // рассчитается через 7 суток, и начисление в нём — 6 суток, а не 9.
  const k = Math.max(1, Math.ceil((receive - subEnd) / MS_DAY));
  const nextWindow = subEnd + k * MS_DAY;
  const kind = cycleKind(settle, yieldDays);
  const nextSettle = kind === 'rolling' ? nextWindow + yieldDays * MS_DAY : nextCalendarSettle(settle, kind);
  const cycleDays = (nextSettle - settle) / MS_DAY;
  // Начисление следующего цикла: от дедлайна его подписки до его сеттлмента.
  const nextYieldDays = (nextSettle - nextWindow) / MS_DAY;

  return {
    cycleDays,
    cycleKind: kind,
    nextYieldDays,
    // Сколько от сеттлмента до дедлайна следующей подписки: простой без процента.
    gapDays: (nextWindow - settle) / MS_DAY,
    entry,
    subStart,
    subEnd,
    settle,
    receive,
    yieldDays,
    labelDays,
    lockDays,
    tauDays,
    idleDays,
    // Доля срока, за которую действительно платят. 1.0 — идеал, 0.62 — типичный «1d».
    dilution: lockDays > 0 ? yieldDays / lockDays : 0,
    // Подписка ещё открыта? Даём 60 секунд запаса на дорогу ордера.
    open: now >= subStart && now < subEnd - 60_000,
    msToClose: subEnd - now,
    // Метка срока и фактическое окно начисления должны совпадать; расхождение —
    // повод не доверять расчёту, а не молча подставлять метку.
    labelMatches: labelDays == null ? false : Math.abs(labelDays - yieldDays) < 1e-6,
  };
}

// ───────────────────────────────────────────────── расписание сеттлментов

const QUARTER_MONTHS = new Set([2, 5, 8, 11]); // март, июнь, сентябрь, декабрь

/** Последняя пятница месяца (смещение month от месяца ts) в то же время суток UTC, что ts. */
function lastFridayAfter(ts, months) {
  const d = new Date(ts);
  const tod = ts - Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
  // Нулевой день следующего месяца — последний день нужного.
  const last = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + months + 1, 0));
  const back = (last.getUTCDay() - 5 + 7) % 7;
  return Date.UTC(last.getUTCFullYear(), last.getUTCMonth(), last.getUTCDate() - back) + tod;
}

/**
 * Серия продукта по дате сеттлмента и сроку:
 *  срок ≤ 5 сут — скользящий, выходит каждый день с тем же сроком;
 *  сеттлмент в пятницу и срок > 5 сут:
 *    последняя пятница квартального месяца и срок > 45 сут — квартальный;
 *    последняя пятница месяца и срок > 13 сут — месячный;
 *    иначе — недельный;
 *  всё прочее — как скользящий.
 */
export function cycleKind(settle, yieldDays) {
  if (!(yieldDays > 5)) return 'rolling';
  const d = new Date(settle);
  if (d.getUTCDay() !== 5) return 'rolling';
  const lastFriday = new Date(settle + 7 * MS_DAY).getUTCMonth() !== d.getUTCMonth();
  if (lastFriday && QUARTER_MONTHS.has(d.getUTCMonth()) && yieldDays > 45) return 'quarterly';
  if (lastFriday && yieldDays > 13) return 'monthly';
  return 'weekly';
}

/** Следующий сеттлмент календарной серии. */
export function nextCalendarSettle(settle, kind) {
  if (kind === 'weekly') return settle + 7 * MS_DAY;
  if (kind === 'monthly') return lastFridayAfter(settle, 1);
  if (kind === 'quarterly') return lastFridayAfter(settle, 3);
  return null;
}

/**
 * Сеттлменты непрерывного повторения оферты внутри горизонта, в сутках от
 * момента входа: первый — этой оферты (через τ), дальше по расписанию серии.
 * accrual[k] — дни начисления цикла k: у первого — срок оферты, у следующих —
 * от дедлайна их подписки (сеттлмент + простой) до их сеттлмента. cycle[k] —
 * длина цикла k (у первого — τ).
 */
export function settlementSchedule(timing, horizonDays) {
  const days = [];
  const accrual = [];
  const cycle = [];
  if (!(timing?.tauDays > 0) || !(horizonDays >= timing.tauDays) || !(timing.cycleDays > 0)) {
    return { days, accrual, cycle, n: 0, tailDays: horizonDays };
  }
  days.push(timing.tauDays);
  accrual.push(timing.yieldDays);
  cycle.push(timing.tauDays);
  const calendar = timing.cycleKind && timing.cycleKind !== 'rolling' && Number.isFinite(timing.settle);
  // Простой между сеттлментом и дедлайном следующей подписки; без явного поля —
  // как у скользящей серии: цикл минус срок.
  const gap = Number.isFinite(timing.gapDays) ? timing.gapDays : timing.cycleDays - timing.yieldDays;
  let prev = calendar ? timing.settle : 0;
  for (let k = 1; k < 10_000; k++) {
    // Скользящая серия — постоянный цикл в сутках; календарная — по датам.
    const next = calendar ? nextCalendarSettle(prev, timing.cycleKind) : prev + timing.cycleDays;
    const len = calendar ? (next - prev) / MS_DAY : timing.cycleDays;
    const d = days[days.length - 1] + len;
    if (!(d <= horizonDays + 1e-9)) break;
    days.push(d);
    cycle.push(len);
    accrual.push(len - gap);
    prev = next;
  }
  return { days, accrual, cycle, n: days.length, tailDays: Math.max(0, horizonDays - days[days.length - 1]) };
}

// Простые проценты за номинальный срок: payout = amount × (1 + apy × D/365).
export function interestRate(apy, yieldDays) {
  return (apy * yieldDays) / YEAR_DAYS;
}

// Главная метрика панели: доходность, приведённая к реальному сроку блокировки.
export function effectiveApr(apy, yieldDays, lockDays) {
  if (!(lockDays > 0)) return null;
  return (apy * yieldDays) / lockDays;
}

/**
 * Доходность стратегии, которую крутят непрерывно: та же ставка, но
 * приведённая к длине полного цикла «подписка — сеттлмент — следующая подписка».
 * Отвечает на вопрос «сколько это даст в год, если делать так всё время»,
 * тогда как эффективный APR отвечает на вопрос «сколько даст эта конкретная
 * покупка прямо сейчас».
 */
export function chainedApr(apy, yieldDays, cycleDays) {
  if (!(cycleDays > 0)) return null;
  return (apy * yieldDays) / cycleDays;
}

// ────────────────────────────────────────────────────────────── оценка оферты

/**
 * Экономика одной оферты.
 *
 * Buy Low на сумму A USDT: к сеттлменту начислено A(1+i).
 *   S_T > K  → возвращают A(1+i) USDT
 *   S_T ≤ K  → возвращают A(1+i)/K биткоинов, что в USDT стоит A(1+i)·S_T/K
 * То есть выплата = A(1+i)·min(1, S_T/K) — это в точности проданный обеспеченный
 * пут со страйком K в количестве A(1+i)/K штук.
 *
 * Sell High на Q BTC: к сеттлменту начислено Q(1+i) BTC.
 *   S_T < K  → остаются Q(1+i) BTC
 *   S_T ≥ K  → возвращают Q(1+i)·K USDT
 * Выплата в USDT = Q(1+i)·min(S_T, K) — проданный колл со страйком K.
 */
/**
 * Вероятность конвертации, которую несут цены опционов: производная
 * недисконтированной цены по страйку (Бриден — Литценбергер),
 *   Buy Low:   P(S<K) = ∂Put/∂K  =  N(−d₂) + вега·∂σ/∂K,
 *   Sell High: P(S>K) = −∂Call/∂K =  N(d₂) − вега·∂σ/∂K,
 * где вега = F·φ(d₁)·√T. N(∓d₂) на σ своего страйка — это вероятность
 * логнормального мира с плоской улыбкой; у BTC σ растёт к дальним путам, и без
 * поправки на наклон вероятность дальних страйков завышена. Без наклона —
 * откат на N(∓d₂). Результат зажат в [0, 1].
 */
export function digitalProbability({ direction, forward, strike, sigma, Teff, skew = null }) {
  if (!(sigma > 0) || !(Teff > 0) || !(forward > 0) || !(strike > 0)) return null;
  const v = sigma * Math.sqrt(Teff);
  const d1 = (Math.log(forward / strike) + (v * v) / 2) / v;
  const d2 = d1 - v;
  const base = direction === 'BuyLow' ? normCdf(-d2) : normCdf(d2);
  if (skew == null || !Number.isFinite(skew)) return base;
  const vega = forward * Math.exp((-d1 * d1) / 2) * Math.sqrt(Teff / (2 * Math.PI));
  const p = direction === 'BuyLow' ? base + vega * skew : base - vega * skew;
  return clamp(p, 0, 1);
}

export function valueOffer({ direction, strike, apy, timing, forward, sigma, riskFree = 0, riskFreeBtc = 0, skew = null }) {
  const i = interestRate(apy, timing.yieldDays);
  const T = Math.max(timing.tauDays, 0) / YEAR_DAYS;
  const Teff = twapEffectiveT(T);
  const K = strike;
  const F = forward;

  // Дисконтирование у двух направлений разное, и это не косметика.
  //
  // Buy Low вложен в USDT и в USDT же возвращается: ожидание выплаты надо
  // привести к сегодняшнему дню по долларовой ставке, причём на срок реального
  // удержания денег, а не на срок опциона — простой между сеттлментом и
  // зачислением тоже стоит денег.
  //
  // Sell High вложен в BTC, а его выплата нормируется на форвард. Деление на F
  // уже содержит рыночный дисконт: при нулевой ставке заимствования монеты
  // DF_T·F = S, то есть (F−C)/F — это и есть стоимость в долях сегодняшнего
  // биткоина. Умножать это ещё и на долларовый дисконт значит применить его
  // дважды. Правильная поправка здесь — ставка, под которую можно было бы
  // отдать сам биткоин, и только на срок, пока он заперт.
  const df =
    direction === 'BuyLow'
      ? Math.exp((-riskFree * Math.max(timing.lockDays, 0)) / YEAR_DAYS)
      : Math.exp((-riskFreeBtc * Math.max(timing.lockDays, 0)) / YEAR_DAYS);

  let fairPerUnit; // ожидание выплаты под Q, в единицах вложенного капитала
  let optionPrice = null;
  let pTrigger = null; // вероятность конвертации под мерой Q — из улыбки
  let pLognormal = null; // она же без наклона улыбки, N(∓d₂)

  if (sigma > 0 && Teff > 0) {
    if (direction === 'BuyLow') {
      optionPrice = black76Put(F, K, sigma, Teff);
      fairPerUnit = (1 + i) * (1 - optionPrice / K);
    } else {
      optionPrice = black76Call(F, K, sigma, Teff);
      fairPerUnit = ((1 + i) * (F - optionPrice)) / F;
    }
    pLognormal = digitalProbability({ direction, forward: F, strike: K, sigma, Teff });
    pTrigger = digitalProbability({ direction, forward: F, strike: K, sigma, Teff, skew });
  }

  // Оферта, переведённая в волатильность: при какой sigma премия ровно справедлива.
  // Сравнение с рыночной sigma — самый чистый ответ на вопрос «дорого или дёшево».
  //
  // Процент оферты — не только плата за проданный опцион: часть его те же деньги
  // заработали бы и без риска за срок блокировки. Альтернатива оферте — продать
  // тот же опцион по его цене и положить выручку вместе с суммой под ту же
  // ставку, что и в df. Отсюда уравнение
  //   Buy Low:   Put(σ)/K  = DF − 1/(1+i),
  //   Sell High: Call(σ)/F = DF_btc − 1/(1+i).
  // Если правая часть не превышает внутреннюю стоимость (у оферты вне денег —
  // не больше нуля), оферта платит меньше альтернативной ставки, и никакая σ
  // её не оправдывает: σ нет, а строка помечается belowRiskFree.
  let offerVol = null;
  let belowRiskFree = false;
  if (Teff > 0 && K > 0 && F > 0) {
    const rhs = df - 1 / (1 + i);
    const unit = direction === 'BuyLow' ? K : F;
    const intrinsic = direction === 'BuyLow' ? Math.max(0, K - F) : Math.max(0, F - K);
    if (!(rhs * unit > intrinsic + 1e-12)) belowRiskFree = true;
    else offerVol = impliedVol(rhs * unit, F, K, Teff, direction !== 'BuyLow');
  }

  const fairValue = fairPerUnit == null ? null : fairPerUnit * df;
  // Премия сверх справедливой цены, приведённая к годовым на срок блокировки.
  const edgeApr =
    fairValue == null || !(timing.lockDays > 0)
      ? null
      : ((fairValue - 1) * YEAR_DAYS) / timing.lockDays;

  return {
    i,
    T,
    Teff,
    df,
    optionPrice,
    pTriggerRN: pTrigger,
    pLognormal,
    offerVol,
    belowRiskFree,
    marketVol: sigma ?? null,
    volEdge: offerVol != null && sigma > 0 ? offerVol - sigma : null,
    fairValue,
    edgeApr,
  };
}

/**
 * Ставка, которую платил бы рынок опционов за тот же риск, в единицах
 * эффективного APR — то же уравнение, что у σ оферты, решённое относительно i:
 *   1/(1+i) = DF − цена/база  ⇒  i = 1/(DF − цена/база) − 1,
 * где база — страйк у Buy Low и форвард у Sell High. Пунктир на графике лестницы.
 */
export function fairAprEffective({ direction, optionPrice, strike, forward, df, lockDays }) {
  if (optionPrice == null || !(lockDays > 0) || !(df > 0)) return null;
  const ratio = direction === 'BuyLow' ? optionPrice / strike : optionPrice / forward;
  const den = df - ratio;
  if (!(den > 0)) return null;
  return ((1 / den - 1) * YEAR_DAYS) / lockDays;
}

// Расстояние до страйка в стандартных отклонениях. Отрицательное для Buy Low.
export function moneynessZ(spot, strike, sigma, Teff) {
  if (!(sigma > 0) || !(Teff > 0)) return null;
  return Math.log(strike / spot) / (sigma * Math.sqrt(Teff));
}

// ────────────────────────────────────────────────────────── эмпирика по свечам

/**
 * Эмпирическое распределение логарифмических доходностей на горизонте.
 * closes — равномерный ряд цен закрытия (по возрастанию времени),
 * bars — горизонт в шагах ряда. Окна перекрывающиеся: это смещает оценку
 * стандартной ошибки, но не саму частоту, а нам нужна именно частота.
 */
export function logReturns(closes, bars) {
  const out = [];
  for (let k = bars; k < closes.length; k++) {
    const a = closes[k - bars];
    const b = closes[k];
    if (a > 0 && b > 0) out.push(Math.log(b / a));
  }
  out.sort((x, y) => x - y);
  return out;
}

// Доля выборки не выше x. Возвращает частоту, а не сглаженную оценку.
export function empiricalCdf(sorted, x) {
  if (!sorted.length) return null;
  let lo = 0;
  let hi = sorted.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (sorted[mid] <= x) lo = mid + 1;
    else hi = mid;
  }
  return lo / sorted.length;
}

/**
 * Ожидаемая величина конвертационного убытка по эмпирическому распределению.
 * Для Buy Low: E[(K − S_T)⁺]/K — доля вложенного капитала, теряемая на разнице
 * между страйком и рынком (BTC оценивается по рыночной цене сеттлмента).
 * Для Sell High симметрично: E[(S_T − K)⁺]/S — упущенный рост.
 */
export function empiricalShortfall(sorted, spot, strike, direction) {
  if (!sorted.length) return null;
  let acc = 0;
  for (const r of sorted) {
    const s = spot * Math.exp(r);
    acc += direction === 'BuyLow' ? Math.max(0, strike - s) : Math.max(0, s - strike);
  }
  const mean = acc / sorted.length;
  return direction === 'BuyLow' ? mean / strike : mean / spot;
}

// ─────────────────────────────────────────────────── глубина конвертации
//
// Вероятность конвертации отвечает только на вопрос «как часто», и этого мало.
// При одной и той же вероятности 7% восьмичасовая оферта теряет 0.04% капитала,
// а 236-дневная — 1.6%: у первой страйк в проценте от рынка, у второй в половине.
// Поэтому рядом с частотой нужна величина: сколько именно теряется в среднем,
// сколько теряется в тех случаях, когда конвертация всё-таки случилась, и
// насколько глубоко уходит цена в неудачных пяти процентах исходов.
//
// Для Buy Low потеря считается в долях вложенного USDT: конвертация отдаёт BTC
// по страйку, а рынок оценивает его в S_T, значит теряется (K − S_T)/K.
// Для Sell High симметрично — упущенный рост (S_T − K) в долях сегодняшней
// стоимости монеты.

export const STRESS_LEVEL = 0.05;

/**
 * Профиль глубины под мерой Q: аналитически из тех же цен опционов.
 * p — вероятность конвертации той же меры (из улыбки); условная потеря — это
 * безусловная, делённая на неё. Без p берётся логнормальная N(∓d₂).
 */
export function rnLossProfile({ direction, forward, strike, sigma, Teff, spot, level = STRESS_LEVEL, p: pGiven = null, stress = null }) {
  if (!(sigma > 0) || !(Teff > 0) || !(strike > 0) || !(forward > 0)) return null;
  const v = sigma * Math.sqrt(Teff);
  const d1 = (Math.log(forward / strike) + (v * v) / 2) / v;
  const d2 = d1 - v;
  const base = direction === 'BuyLow' ? strike : spot > 0 ? spot : forward;
  const price = direction === 'BuyLow' ? black76Put(forward, strike, sigma, Teff) : black76Call(forward, strike, sigma, Teff);
  const p = Number.isFinite(pGiven) ? pGiven : direction === 'BuyLow' ? normCdf(-d2) : normCdf(d2);
  // Потеря в худших level исходов — средняя, а не квантиль (ожидаемый дефицит).
  // Панель передаёт готовое число по всей улыбке (stress, см. smile.js): глубокие
  // падения рынок оценивает дороже, чем волатильность одного страйка, и число
  // ниже было занижено на 22–39%. Без улыбки — логнормальный мир на σ страйка.
  // Квантиль у осторожных оферт всегда нуль: при P(конв) ≤ 5% в худшие 5% исходов
  // страйк не попадает вовсе, и число ничего не говорило. Логнормально, как
  // прежний квантиль: граница худших исходов q = F·exp(σ√T·z − σ²T/2).
  //   Buy Low, K ≤ q (P(конв) ≤ level): ES = Put/K / level;
  //            K > q: ES = (K·level − F·N(z − σ√T)) / (level·K);
  //   Sell High зеркально: ES = Call/base / level или (F·N(σ√T − z) − K·level) / (level·base).
  const z = normInv(direction === 'BuyLow' ? level : 1 - level);
  const q = forward * Math.exp(v * z - (v * v) / 2);
  let tail;
  if (direction === 'BuyLow') {
    tail = strike <= q ? price : strike * level - forward * normCdf(z - v);
  } else {
    tail = strike >= q ? price : forward * normCdf(v - z) - strike * level;
  }
  return {
    expected: price / base,
    conditional: p > 1e-9 ? price / base / p : null,
    // Поле по-прежнему зовётся stress, но это средняя потеря в худших level.
    stress: Number.isFinite(stress) ? stress : Math.max(0, tail) / level / base,
  };
}

/** Профиль глубины по эмпирической выборке логарифмических доходностей. */
export function empiricalLossProfile(sorted, spot, strike, direction, level = STRESS_LEVEL) {
  if (!sorted?.length || !(spot > 0) || !(strike > 0)) return null;
  const base = direction === 'BuyLow' ? strike : spot;
  let acc = 0;
  let hits = 0;
  for (const r of sorted) {
    const s = spot * Math.exp(r);
    const loss = direction === 'BuyLow' ? Math.max(0, strike - s) : Math.max(0, s - strike);
    acc += loss;
    if (loss > 0) hits++;
  }
  const mean = acc / sorted.length;
  const p = hits / sorted.length;
  // Средняя потеря в худших level исходов выборки: потери по убыванию, сумма
  // первых level·n (с дробной долей следующей), делённая на level·n. Если
  // конвертаций меньше level·n, это просто ожидаемая потеря / level.
  const losses = sorted.map((r) => {
    const s = spot * Math.exp(r);
    return direction === 'BuyLow' ? Math.max(0, strike - s) : Math.max(0, s - strike);
  });
  losses.sort((a, b) => b - a);
  const m = level * sorted.length;
  const whole = Math.floor(m);
  let worst = 0;
  for (let j = 0; j < whole; j++) worst += losses[j];
  if (whole < losses.length) worst += (m - whole) * losses[whole];
  return { expected: mean / base, conditional: p > 1e-9 ? mean / base / p : null, stress: worst / m / base };
}

/**
 * Выборка, подготовленная к ответам за O(log n): отсортированные логарифмы,
 * множители цены e^r в том же порядке и их нарастающие суммы. Раньше каждая
 * строка таблицы проходила всю выборку заново (тысячи экспонент на строку,
 * сотни строк на кадр) — это была почти половина времени кадра. Ответы те же,
 * что у empiricalCdf / empiricalLossProfile / empiricalMeanGross, до порядка
 * суммирования.
 */
export function prepareSample(sorted) {
  const n = sorted?.length ?? 0;
  if (!n) return null;
  const logs = sorted instanceof Float64Array ? sorted : Float64Array.from(sorted);
  const gross = new Float64Array(n);
  const cum = new Float64Array(n + 1);
  for (let j = 0; j < n; j++) {
    gross[j] = Math.exp(logs[j]);
    cum[j + 1] = cum[j] + gross[j];
  }
  return { logs, gross, cum, n, meanGross: cum[n] / n };
}

/** Число элементов отсортированного массива, строго меньших x (или ≤ x при orEqual). */
function countBelow(arr, x, orEqual) {
  let lo = 0;
  let hi = arr.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (orEqual ? arr[mid] <= x : arr[mid] < x) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/** Доля выборки не выше x (в логарифмах) — то же, что empiricalCdf. */
export function sampleCdf(prep, x) {
  return prep ? countBelow(prep.logs, x, true) / prep.n : null;
}

/**
 * Профиль глубины по подготовленной выборке — то же, что empiricalLossProfile:
 * ожидаемая потеря, условная (на случаи с потерей) и средняя потеря в худших
 * level исходов.
 */
export function sampleLossProfile(prep, spot, strike, direction, level = STRESS_LEVEL) {
  if (!prep || !(spot > 0) || !(strike > 0)) return null;
  const { gross, cum, n } = prep;
  const k = strike / spot;
  let acc;
  let hits;
  if (direction === 'BuyLow') {
    // Потеря есть там, где цена сеттлмента строго ниже страйка.
    hits = countBelow(gross, k, false);
    acc = hits * strike - spot * cum[hits];
  } else {
    const below = countBelow(gross, k, true);
    hits = n - below;
    acc = spot * (cum[n] - cum[below]) - hits * strike;
  }
  const base = direction === 'BuyLow' ? strike : spot;
  const mean = Math.max(0, acc) / n;
  const p = hits / n;
  // Средняя потеря в худших level исходов: худшие — с нижнего края выборки у
  // Buy Low и с верхнего у Sell High; суммы берутся из нарастающих сумм.
  const m = level * n;
  const whole = Math.min(Math.floor(m), n);
  const w = Math.min(whole, hits);
  let worst;
  let next = 0;
  if (direction === 'BuyLow') {
    worst = w * strike - spot * cum[w];
    if (whole < hits) next = strike - spot * gross[whole];
  } else {
    worst = spot * (cum[n] - cum[n - w]) - w * strike;
    if (whole < hits) next = spot * gross[n - 1 - whole] - strike;
  }
  worst += (m - whole) * Math.max(0, next);
  return { expected: mean / base, conditional: p > 1e-9 ? mean / base / p : null, stress: Math.max(0, worst) / m / base };
}

/**
 * Сдвиг, приводящий выборку логарифмических доходностей к мартингалу:
 * после него E[S_T] = F, а не медиана. Без него центрирование на ln(F/S)
 * оставляет в распределении положительный снос: из-за выпуклости экспоненты
 * E[e^r] > e^{E[r]}, и на 236 днях среднее уезжает выше форварда на 5%, то
 * есть в меру риска молча зашивается прогноз роста BTC на 13% годовых.
 */
export function martingaleShift(shifted, targetGross) {
  if (!shifted?.length || !(targetGross > 0)) return 0;
  let acc = 0;
  for (const r of shifted) acc += Math.exp(r);
  const mean = acc / shifted.length;
  return mean > 0 ? Math.log(targetGross / mean) : 0;
}

/**
 * Масштаб исторической выборки по цене пута «на деньгах».
 *
 * σ опциона — это цена, а не стандартное отклонение. У BTC много мелких движений
 * и редкие крупные: выборка, растянутая до стандартного отклонения, равного σ,
 * оценивает пут у цены на 9–15% дешевле рынка (сроки до 8 дней), и «ожидаемый
 * чистый» показывал плюс там, где минус. Поэтому масштаб s ищется из условия
 *   E[(1 − e^{s·a}/M)⁺] = target,   M = E[e^{s·a}],
 * где a — выборка без среднего в единицах своего отклонения, target — цена пута
 * со страйком F в долях F. Метод Ньютона с производной по s; guess — масштаб
 * прошлого кадра (хватает одного-двух шагов).
 * std — стандартизованная ОТСОРТИРОВАННАЯ выборка. Возвращает { s, mean: M }.
 */
export function scaleToPut(std, target, guess) {
  const n = std?.length ?? 0;
  if (!n || !(target > 0) || !(target < 1) || !(guess > 0)) return null;
  const at = (s) => {
    let m = 0;
    let dm = 0;
    for (let j = 0; j < n; j++) {
      const e = Math.exp(std[j] * s);
      m += e;
      dm += std[j] * e;
    }
    m /= n;
    dm /= n;
    // Пут платит на левом краю: выборка отсортирована, дальше первого e ≥ M — ноль.
    let v = 0;
    let dv = 0;
    for (let j = 0; j < n; j++) {
      const e = Math.exp(std[j] * s);
      if (e >= m) break;
      v += 1 - e / m;
      dv -= (e / m) * (std[j] - dm / m);
    }
    return { v: v / n, dv: dv / n, m };
  };
  let lo = 0;
  let hi = Infinity;
  let s = guess;
  for (let k = 0; k < 60; k++) {
    const f = at(s);
    const err = f.v - target;
    if (Math.abs(err) <= 1e-12 * Math.max(1, target)) return { s, mean: f.m };
    if (err > 0) hi = s;
    else lo = s;
    let next = f.dv > 0 ? s - err / f.dv : NaN;
    // Цена пута растёт с масштабом: шаг Ньютона вне вилки заменяется делением.
    if (!(next > lo) || !(next < hi)) next = Number.isFinite(hi) ? (lo + hi) / 2 : s * 2;
    if (Math.abs(next - s) <= 1e-14 * s) return { s, mean: f.m };
    s = next;
  }
  return { s, mean: at(s).m };
}

// Среднее значение множителя цены на горизонте: E[S_T]/S_0 по выборке.
export function empiricalMeanGross(sorted) {
  if (!sorted.length) return null;
  let acc = 0;
  for (const r of sorted) acc += Math.exp(r);
  return acc / sorted.length;
}

/**
 * Положение значения в распределении, заданном набором квантилей.
 *
 * Возвращает `{ p, clamp }` либо null, если сказать нечего.
 *
 * Два места, где раньше выдавалась уверенность на пустом месте:
 *
 * 1. Вырожденный ряд. Если ставка за всё время наблюдений ни разу не сдвинулась,
 *    все квантили равны между собой, и прежнее `x <= values[0]` возвращало
 *    нижний уровень шкалы. То есть «оферта на минимуме за месяц» печаталось
 *    ровно там, где на самом деле «сравнивать не с чем». Замерено на живой
 *    доске: у оферт со ставкой ниже 0.5% годовых так вырождено до 40% корзин —
 *    далёкие страйки стоят на минимальной котировке биржи и не двигаются.
 *    Теперь такой ряд честно даёт null.
 *
 * 2. Упоры шкалы. За краями сетки квантилей вернуть можно только сам край,
 *    и «5» там означает «пятый перцентиль или ниже», а не ранг. Признак
 *    `clamp` доносит это до подписи, чтобы упор не выдавался за измерение.
 */
export function percentileFromQuantiles(levels, values, x) {
  if (!levels?.length || !values?.length || levels.length !== values.length) return null;
  const lo = values[0];
  const hi = values[values.length - 1];
  // Ряд без разброса не задаёт распределения: любое значение в нём и минимум,
  // и максимум одновременно.
  if (!(hi > lo)) return null;
  if (x <= lo) return { p: levels[0], clamp: 'low' };
  if (x >= hi) return { p: levels[levels.length - 1], clamp: 'high' };
  for (let k = 1; k < values.length; k++) {
    if (x <= values[k]) {
      const span = values[k] - values[k - 1];
      const w = span > 0 ? (x - values[k - 1]) / span : 0;
      return { p: levels[k - 1] + w * (levels[k] - levels[k - 1]), clamp: '' };
    }
  }
  return { p: levels[levels.length - 1], clamp: 'high' };
}

// ────────────────────────────────────────────── корзины архива ставок

/** Уровни, по которым считается сводка. */
export const QUANTILE_LEVELS = [0.05, 0.1, 0.25, 0.5, 0.75, 0.9, 0.95];

/** Квантили по порядковым статистикам с линейной интерполяцией. */
export function quantiles(sorted, levels = QUANTILE_LEVELS) {
  return levels.map((q) => {
    const pos = (sorted.length - 1) * q;
    const lo = Math.floor(pos);
    const hi = Math.ceil(pos);
    return sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo);
  });
}

/**
 * Ключ корзины сводки перцентилей — ОДНА реализация на весь проект.
 *
 * Раньше их было три (web/archive.js, web/model.js, scripts/record.mjs) с
 * припиской «должны совпадать побайтово». Совпадение, которое держится на
 * дисциплине, рано или поздно ломается молча: сводка просто не находится.
 *
 * Срок берётся В СУТКАХ, а не меткой продукта, и это не косметика. Метка
 * `duration` — это дни до ФИКСИРОВАННОЙ даты сеттлмента, а дедлайн подписки
 * общий и сдвигается каждые сутки. Наблюдение на перекате 2026-08-08: из
 * десяти меток семь сменились за один такт (6d→5d, 13d→12d, 20d→19d, 48d→47d,
 * 83d→82d, 139d→138d, 230d→229d). На строковом ключе весь накопленный архив
 * этих продуктов осиротевал ежесуточно и сравнивать было не с чем.
 */
export function bucketKey(tenorDays, isVip, direction, moneyness) {
  const t = Number(tenorDays);
  if (!Number.isFinite(t) || t <= 0) return null;
  const half = Math.max(-60, Math.min(60, Math.round(moneyness * 200)));
  const dir = direction === 'BuyLow' || direction === 'B' ? 'B' : 'S';
  return `${t.toFixed(3)}|${isVip ? 1 : 0}|${dir}|${half}`;
}

/** Срок из ключа корзины — нужен, чтобы собирать соседние сроки вместе. */
export function tenorFromKey(key) {
  const t = Number(String(key).split('|')[0]);
  return Number.isFinite(t) ? t : null;
}

/**
 * Допуск по сроку при сборке корзины, в логарифме отношения.
 *
 * Замерено на живой доске (500 строк, снимок 2026-08-08): при ±15% в корзину
 * не подмешивается НИ ОДНОГО чужого продукта, а при ±20% подмешивание идёт у
 * 36 строк с разбросом ставки до ×2.41. При этом суточный сдвиг метки покрыт
 * с запасом: 20d→19d это 5.1%, 13d→12d 8.0%, 83d→82d 1.2%.
 *
 * Проверялись и более широкие постановки — полосы срока и переход с ставки на
 * σ-премию. Обе отвергнуты замером: полоса 3–7d смешивает 3d/5d/6d с разбросом
 * до ×5.7, а σ-премия внутри такой корзины расходится на 3–22 пункта
 * волатильности при медиане по доске −5.1. Узкая корзина плюс сбор соседних
 * сроков на сводке оказались единственным вариантом, который остаётся
 * однородным.
 */
export const TENOR_TOLERANCE = 0.15;

/**
 * Сводка перцентилей из сырых наблюдений.
 *
 * obs: [{ key, value, day }], где day — номер суток (UTC), чтобы порог считался
 * в РАЗНЫХ днях, а не в наблюдениях. Двадцать наблюдений подряд — это двадцать
 * минут открытой вкладки, и перцентиль по ним меряет не щедрость оферты, а то,
 * куда качнулся спот: замерено, что весь путь от 5-го до 95-го перцентиля на
 * таком архиве составляет 17 базисных пунктов ставки.
 */
export function summarizeBuckets(obs, { levels = QUANTILE_LEVELS, minN = 30, minDays = 3, tol = TENOR_TOLERANCE } = {}) {
  // Группируем по всему, кроме срока: внутри группы сроки соседствуют.
  const groups = new Map();
  for (const o of obs) {
    if (!o?.key || !Number.isFinite(o.value)) continue;
    const t = tenorFromKey(o.key);
    if (t == null) continue;
    const rest = o.key.slice(o.key.indexOf('|'));
    let g = groups.get(rest);
    if (!g) groups.set(rest, (g = []));
    g.push({ t, value: o.value, day: o.day, key: o.key });
  }

  const buckets = {};
  for (const list of groups.values()) {
    for (const key of new Set(list.map((o) => o.key))) {
      const t0 = tenorFromKey(key);
      const values = [];
      const days = new Set();
      for (const o of list) {
        if (Math.abs(Math.log(o.t / t0)) > tol) continue;
        values.push(o.value);
        days.add(o.day);
      }
      if (values.length < minN || days.size < minDays) continue;
      values.sort((a, b) => a - b);
      buckets[key] = { n: values.length, days: days.size, q: quantiles(values, levels) };
    }
  }
  return buckets;
}

/**
 * Та же сводка, что summarizeBuckets, но из агрегатов «корзина, сутки».
 *
 * Архив в браузере больше не хранит сырые точки: за 60 дней круглосуточно
 * открытой вкладки с VIP их были бы миллионы, и пересборка по ним занимала
 * секунды и гигабайты. Агрегат — все значения одной корзины за одни сутки.
 * Сводка из них та же: окно срока ±tol, пороги minN наблюдений и minDays
 * разных суток, те же квантили по порядковым статистикам.
 *
 * aggs: [{ k: ключ корзины, day: сутки UTC, v: значения }], v — числа или
 * целые в единицах 1/scale (ставка ×1e8 у архива: так значения хранятся точно).
 * keys — для каких корзин считать; без него — для всех встреченных.
 */
export function summarizeAggregates(aggs, { levels = QUANTILE_LEVELS, minN = 30, minDays = 3, tol = TENOR_TOLERANCE, keys = null, scale = 1 } = {}) {
  // По ключу: срок, сутки и куски значений.
  const byKey = new Map();
  for (const a of aggs) {
    if (!a?.k || !a.v?.length) continue;
    let e = byKey.get(a.k);
    if (!e) {
      const t = tenorFromKey(a.k);
      if (t == null) continue;
      byKey.set(a.k, (e = { t, rest: a.k.slice(a.k.indexOf('|')), days: new Set(), chunks: [], n: 0 }));
    }
    e.days.add(a.day);
    e.chunks.push(a.v);
    e.n += a.v.length;
  }
  // Внутри группы (всё, кроме срока) сроки соседствуют.
  const groups = new Map();
  for (const e of byKey.values()) {
    let g = groups.get(e.rest);
    if (!g) groups.set(e.rest, (g = []));
    g.push(e);
  }
  const buckets = {};
  let scratch = new Float64Array(1024);
  for (const key of keys ?? byKey.keys()) {
    const t0 = tenorFromKey(key);
    if (t0 == null) continue;
    const list = groups.get(key.slice(key.indexOf('|')));
    if (!list) continue;
    let n = 0;
    const days = new Set();
    const near = [];
    for (const e of list) {
      if (Math.abs(Math.log(e.t / t0)) > tol) continue;
      near.push(e);
      n += e.n;
      for (const d of e.days) days.add(d);
    }
    if (n < minN || days.size < minDays) continue;
    if (scratch.length < n) scratch = new Float64Array(n * 2);
    let j = 0;
    for (const e of near) for (const c of e.chunks) for (let i = 0; i < c.length; i++) scratch[j++] = c[i] / scale;
    const values = scratch.subarray(0, n);
    values.sort();
    buckets[key] = { n, days: days.size, q: quantiles(values, levels) };
  }
  return buckets;
}

/** Номер суток UTC — единица счёта «разных дней» в пороге корзины. */
export function utcDay(ts) {
  return Math.floor(ts / 86_400_000);
}

// ─────────────────────────────────────────────────────────────── ранжирование

/**
 * Множество Парето по двум критериям.
 * По умолчанию: эффективный APR максимизируем, вероятность срабатывания
 * минимизируем — это ответ на «максимум доходности при минимуме риска»,
 * любая оферта вне фронта строго хуже какой-то оферты на фронте по обоим осям.
 *
 * Для уже конвертированной позиции знак второго критерия меняется: там
 * срабатывание Sell High означает желанный выход в USDT, и его вероятность
 * тоже максимизируется (minimizeSecond = false).
 */
export function paretoFront(rows, aprKey = 'aprEff', riskKey = 'pConv', minimizeSecond = true) {
  const usable = rows.filter((r) => Number.isFinite(r[aprKey]) && Number.isFinite(r[riskKey]));
  const sign = minimizeSecond ? 1 : -1;
  const sorted = [...usable].sort((a, b) => sign * (a[riskKey] - b[riskKey]) || b[aprKey] - a[aprKey]);
  const front = [];
  let best = -Infinity;
  for (const r of sorted) {
    if (r[aprKey] > best + 1e-12) {
      front.push(r);
      best = r[aprKey];
    }
  }
  return new Set(front);
}

// ────────────────────────────────────────────────────── себестоимость и Sell High

/**
 * Себестоимость BTC, полученного из сработавшего Buy Low.
 * Конвертируется не только тело, но и начисленный процент, поэтому фактическая
 * цена покупки ниже страйка: за A USDT приходит A(1+i)/K биткоинов,
 * то есть цена = K/(1+i).
 */
export function basisFromConversion(strike, apy, yieldDays) {
  const i = interestRate(apy, yieldDays);
  return strike / (1 + i);
}

/**
 * Минимальный страйк Sell High, при котором выход в USDT не убыточен.
 * Продаётся Q(1+i) BTC по цене K, выручка Q(1+i)K должна покрыть Q·basis,
 * отсюда K ≥ basis/(1+i). Проценты позволяют выходить и ниже себестоимости.
 */
export function breakevenStrike(basis, apy, yieldDays) {
  return basis / (1 + interestRate(apy, yieldDays));
}

/**
 * Сколько подряд идущих циклов Sell High при текущей ставке нужно, чтобы
 * накопленный процент в BTC закрыл разрыв между рынком и себестоимостью.
 * Считаем консервативно: цена стоит на месте, продажа не срабатывает,
 * растёт только количество BTC.
 */
export function cyclesToRecover(basis, spot, apy, yieldDays, lockDays, cycleDays = lockDays, maxCycles = 400, nextYieldDays = yieldDays) {
  const i = interestRate(apy, yieldDays);
  // У недельных и календарных серий следующие циклы начисляют меньше дней, чем
  // срок первой оферты (9d → 6 суток), поэтому процент первого цикла и
  // следующих разный. Ставка при этом та же: цена стоит на месте.
  const i1 = interestRate(apy, nextYieldDays);
  if (!(i > 0) || !(i1 > 0) || !(spot > 0) || !(basis > spot)) return { cycles: 0, days: 0 };
  const gap = Math.log(basis / spot);
  const n = gap <= Math.log(1 + i) ? 1 : 1 + (gap - Math.log(1 + i)) / Math.log(1 + i1);
  const cycles = i1 === i ? Math.ceil(gap / Math.log(1 + i)) : Math.ceil(n - 1e-12);
  if (!Number.isFinite(cycles) || cycles > maxCycles) return { cycles: null, days: null };
  // Первый цикл идёт от сегодняшнего дня до зачисления, а каждый следующий —
  // полный оборот с простоем между окнами подписки. Считать все циклы по
  // сроку блокировки значило бы выбросить этот простой и обещать возврат
  // к безубытку заметно раньше, чем он наступит.
  return { cycles, days: lockDays + (cycles - 1) * cycleDays };
}

// ─────────────────────────────────────────────────────────────── утилиты

export function apyFromE8(e8) {
  return Number(e8) / 1e8;
}

// Bybit усекает выплату до точности монеты, а не округляет: в примере из
// документации 21.48389… превращается в 21.4838. Разница копеечная, но
// сверять расчёт с биржей нужно именно так.
export function truncate(x, digits) {
  const f = 10 ** digits;
  return Math.floor(x * f + 1e-9) / f;
}

export function clamp(x, lo, hi) {
  return Math.min(hi, Math.max(lo, x));
}

/**
 * Медиана набора. Рядом со средним она обязательна везде, где считается
 * стоимость по историческим траекториям BTC: распределение годовых исходов
 * настолько скошено, что среднее задаёт правый хвост. На пяти годах среднее
 * годовое удержание биткоина даёт +42%, а медианное — заметно меньше, и
 * показывать только первое значит обещать типичный исход по нетипичному.
 */
export function median(values, scratch = null) {
  if (!values?.length) return null;
  // Копия обязательна: перестановка на месте испортила бы попутевый порядок,
  // из которого стоимость и считалась. Полная сортировка не нужна — хватает
  // выбора k-го элемента: на кадре это сотни медиан по полторы тысячи траекторий.
  const n = values.length;
  const a = scratch && scratch.length >= n ? scratch.subarray(0, n) : new Float64Array(n);
  a.set(values);
  const mid = n >> 1;
  const hi = selectKth(a, mid);
  if (n % 2) return hi;
  // После выбора слева от mid лежит всё, что не больше a[mid].
  let lo = -Infinity;
  for (let j = 0; j < mid; j++) if (a[j] > lo) lo = a[j];
  return (lo + hi) / 2;
}

/** k-й по величине элемент (с нуля), перестановкой на месте — выбор Хоара. */
function selectKth(a, k) {
  let lo = 0;
  let hi = a.length - 1;
  while (hi > lo) {
    const mid = (lo + hi) >> 1;
    // Медиана трёх как опорный: на почти упорядоченных данных без неё выбор
    // вырождается в квадратичный.
    if (a[mid] < a[lo]) [a[mid], a[lo]] = [a[lo], a[mid]];
    if (a[hi] < a[lo]) [a[hi], a[lo]] = [a[lo], a[hi]];
    if (a[hi] < a[mid]) [a[hi], a[mid]] = [a[mid], a[hi]];
    const pivot = a[mid];
    let i = lo;
    let j = hi;
    while (i <= j) {
      while (a[i] < pivot) i++;
      while (a[j] > pivot) j--;
      if (i <= j) {
        const t = a[i];
        a[i] = a[j];
        a[j] = t;
        i++;
        j--;
      }
    }
    if (k <= j) hi = j;
    else if (k >= i) lo = i;
    else return a[k];
  }
  return a[k];
}

/**
 * Среднее геометрическое положительных значений. Логарифм берётся не от
 * каждого значения, а от произведений небольших пачек — на кадре это десятки
 * тысяч логарифмов вместо миллиона. Значения ниже 1e-12 зажимаются, как раньше.
 */
export function geoMean(values) {
  const n = values?.length ?? 0;
  if (!n) return null;
  let logSum = 0;
  let acc = 1;
  for (let j = 0; j < n; j++) {
    acc *= values[j] > 1e-12 ? values[j] : 1e-12;
    if ((j & 31) === 31 || acc > 1e150 || acc < 1e-150) {
      logSum += Math.log(acc);
      acc = 1;
    }
  }
  logSum += Math.log(acc);
  return Math.exp(logSum / n);
}
