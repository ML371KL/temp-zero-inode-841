// Самопроверка ядра расчётов: аналитические тождества, воспроизведение
// документированного примера Bybit и инварианты на живых данных биржи.
//
//   node scripts/selftest.mjs          — полный прогон
//   node scripts/selftest.mjs --offline — без обращений к бирже

import {
  normCdf,
  normInv,
  black76Put,
  black76Call,
  impliedVol,
  parseDuration,
  productTiming,
  interestRate,
  effectiveApr,
  chainedApr,
  valueOffer,
  fairAprEffective,
  digitalProbability,
  settlementSchedule,
  prepareSample,
  sampleCdf,
  sampleLossProfile,
  empiricalMeanGross,
  logReturns,
  empiricalCdf,
  empiricalShortfall,
  empiricalLossProfile,
  rnLossProfile,
  martingaleShift,
  median,
  paretoFront,
  basisFromConversion,
  breakevenStrike,
  cyclesToRecover,
  twapEffectiveT,
  apyFromE8,
  truncate,
  percentileFromQuantiles,
  quantiles,
  bucketKey,
  summarizeBuckets,
  summarizeAggregates,
  tenorFromKey,
  QUANTILE_LEVELS,
  MS_DAY,
} from '../web/quant.js';
import { History, annualize, computeStrategy, analyzeSellHigh, pickBest, pickAnchors, buildRows, sampleCagr, pickDepth, pickProbability, markHorizonRisk, pickStrategyCards, pickBestSell, laddersFrom, ladderRate, runProduct } from '../web/model.js';
import { buildSurface, parseOptionSymbol, volAt, forwardAt, hasExactExpiry, atmVarianceCurve, totalVariance, forwardVol, surfaceAt, smileSlope, volSlopeAt } from '../web/surface.js';
import { readFileSync } from 'node:fs';
import { run as regress } from './regress.mjs';
import { computeFrame, createFrameState, runPathSlice, PATH_REFRESH_MS } from '../web/frame.js';
import { samplePoints, migrateSamples, wantedKeys, buildStats } from '../web/archive.js';
import { gunzipSync } from 'node:zlib';
import { fetchProducts, fetchQuote, fetchOptionTickers, fetchSpot, rolloverDelay, hasOpenProducts, UnknownProducts, pruneQuotes, SpotWatchdog } from '../web/feeds.js';

let failed = 0;
let passed = 0;

function ok(name, cond, detail = '') {
  if (cond) {
    passed++;
    console.log(`  ok   ${name}${detail ? ' — ' + detail : ''}`);
  } else {
    failed++;
    console.log(`  FAIL ${name}${detail ? ' — ' + detail : ''}`);
  }
}

function near(name, actual, expected, tol, unit = '') {
  const diff = Math.abs(actual - expected);
  ok(name, diff <= tol, `получено ${actual}${unit}, ожидалось ${expected}${unit}, разница ${diff.toExponential(2)}`);
}

function section(title) {
  console.log(`\n── ${title}`);
}

// ────────────────────────────────────────────── 1. Функция распределения

section('Нормальное распределение');
near('N(0)', normCdf(0), 0.5, 1e-15);
near('N(1)', normCdf(1), 0.8413447460685429, 1e-14);
near('N(-3)', normCdf(-3), 0.001349898031630095, 1e-16);
{
  // В дальнем хвосте важна относительная, а не абсолютная точность.
  const got = normCdf(-6);
  const want = 9.865876450376946e-10;
  ok('N(-6) хвост', Math.abs(got / want - 1) < 1e-8, `относительная ошибка ${(got / want - 1).toExponential(2)}`);
}
ok('N монотонна', normCdf(-0.5) < normCdf(0) && normCdf(0) < normCdf(0.5));

{
  // Обратная функция нужна для стресс-квантиля: «куда уйдёт цена в худших 5%».
  // Проверяем не саму формулу, а тождество N(N⁻¹(p)) = p, в том числе в хвостах.
  let worst = 0;
  let worstP = null;
  for (let p = 1e-7; p < 1; p *= 1.3) {
    const err = Math.abs(normCdf(normInv(p)) / p - 1);
    if (err > worst) {
      worst = err;
      worstP = p;
    }
  }
  ok('N(N⁻¹(p)) = p во всём диапазоне', worst < 1e-10, `максимум ${worst.toExponential(2)} при p=${worstP.toExponential(1)}`);
  near('N⁻¹(0.5) = 0', normInv(0.5), 0, 1e-12);
  near('N⁻¹(0.05)', normInv(0.05), -1.6448536269514729, 1e-9);
  ok('N⁻¹ монотонна', normInv(0.01) < normInv(0.5) && normInv(0.5) < normInv(0.99));
}

// ────────────────────────────────────────────── 2. Блэк-76

section('Блэк-76');
{
  const F = 63000;
  const K = 62000;
  const s = 0.55;
  const T = 3 / 365;
  const call = black76Call(F, K, s, T);
  const put = black76Put(F, K, s, T);
  // Паритет без дисконтирования: C − P = F − K.
  near('паритет колл-пут', call - put, F - K, 1e-8);
  const ivBack = impliedVol(put, F, K, T, false);
  near('обратная задача по волатильности', ivBack, s, 1e-6);
  ok('пут дорожает с волатильностью', black76Put(F, K, 0.9, T) > put);
  ok('пут дорожает со сроком', black76Put(F, K, s, T * 4) > put);
  // Глубоко вне денег цена стремится к нулю, но не становится отрицательной.
  const deep = black76Put(F, 20000, s, T);
  ok('глубокий OTM неотрицателен и мал', deep >= 0 && deep < 1e-6, `${deep}`);
}

// ────────────────────────────────────────────── 3. Поправка на усреднение

section('Усреднение цены сеттлмента');
{
  const T = 1 / 365;
  const eff = twapEffectiveT(T);
  ok('усреднение сокращает срок', eff < T && eff > 0.9 * T, `T=${T.toExponential(3)} → ${eff.toExponential(3)}`);
  const long = 237 / 365;
  ok('на длинных сроках поправка ничтожна', Math.abs(twapEffectiveT(long) / long - 1) < 1e-3);
}

// ────────────────────────────────────────────── 4. Тайминг и проценты

section('Тайминг продукта и начисление');
near('разбор 8h', parseDuration('8h'), 1 / 3, 1e-12);
near('разбор 1d', parseDuration('1d'), 1, 0);
near('разбор 237d', parseDuration('237d'), 237, 0);
ok('мусор не разбирается', parseDuration('1w') === null && parseDuration('') === null);

{
  // Пример из документации Bybit (Get Position Info):
  // 20 USDT, apy 9.027, срок 3d → ожидаемая выплата 21.4838 USDT.
  const i = interestRate(9.027, 3);
  const payout = 20 * (1 + i);
  near('выплата из примера документации', payout, 21.48389, 1e-5, ' USDT');
  // Биржа усекает до точности монеты: 21.48389… → 21.4838, а не 21.4839.
  ok('усечение воспроизводит цифру Bybit', truncate(payout, 4) === 21.4838, `${truncate(payout, 4)}`);
}

{
  // Синтетический продукт: подписка закрывается через сутки, сеттлмент ещё через сутки.
  const now = Date.UTC(2026, 6, 31, 17, 52);
  const p = {
    subscribeStartAt: String(Date.UTC(2026, 6, 31, 8, 0)),
    subscribeEndAt: String(Date.UTC(2026, 7, 1, 8, 0)),
    settlementTime: String(Date.UTC(2026, 7, 2, 8, 0)),
    expectReceiveAt: String(Date.UTC(2026, 7, 2, 8, 20)),
    duration: '1d',
  };
  const t = productTiming(p, now);
  near('окно начисления равно номиналу', t.yieldDays, 1, 1e-12, ' сут');
  ok('метка срока совпадает с окном', t.labelMatches);
  near('реальная блокировка', t.lockDays, 1 + (14 * 60 + 28) / 1440, 1e-9, ' сут');
  near('мёртвое время', t.idleDays, t.lockDays - 1, 1e-12, ' сут');
  ok('подписка открыта', t.open);
  const apy = 0.4;
  const eff = effectiveApr(apy, t.yieldDays, t.lockDays);
  ok('эффективный APR ниже заявленного', eff < apy, `${(eff * 100).toFixed(2)}% против ${(apy * 100).toFixed(0)}%`);
  near('эффективный APR = APY × D / L', eff, (apy * t.yieldDays) / t.lockDays, 1e-15);
  near('разбавление = D / L', t.dilution, t.yieldDays / t.lockDays, 1e-15);

  // Непрерывное повторение: продукт выпускается раз в сутки, поэтому цикл
  // «подписка — сеттлмент — следующая подписка» для суточного продукта равен двум суткам.
  near('цикл суточного продукта', t.cycleDays, 2, 1e-9, ' сут');
  near('APR в цикле вдвое ниже заявленного', chainedApr(0.4, t.yieldDays, t.cycleDays), 0.2, 1e-12);
  ok(
    'APR в цикле не выше эффективного при покупке сейчас',
    chainedApr(0.4, t.yieldDays, t.cycleDays) <= effectiveApr(0.4, t.yieldDays, t.lockDays) + 1e-12,
  );

  // Тот же продукт, купленный в последнюю минуту окна подписки: разбавления почти нет.
  const late = productTiming(p, Date.UTC(2026, 7, 1, 7, 59));
  ok(
    'покупка перед закрытием окна почти не разбавляет',
    late.dilution > t.dilution && late.dilution > 0.98,
    `${t.dilution.toFixed(3)} → ${late.dilution.toFixed(3)}`,
  );
}

// ────────────────────────────────────────────── 5. Оценка оферты

section('Оценка оферты и премия сверх справедливой');
{
  const now = Date.UTC(2026, 6, 31, 8, 0);
  const p = {
    subscribeStartAt: String(now),
    subscribeEndAt: String(now),
    settlementTime: String(now + 7 * MS_DAY),
    expectReceiveAt: String(now + 7 * MS_DAY + 20 * 60_000),
    duration: '7d',
  };
  const timing = productTiming(p, now);
  const F = 63000;
  const K = 60000;
  const sigma = 0.5;
  const T = timing.tauDays / 365;
  const Teff = twapEffectiveT(T);

  // Ставка, при которой оферта ровно справедлива: премия пута равна K·i/(1+i).
  const putFair = black76Put(F, K, sigma, Teff);
  const iFair = putFair / K / (1 - putFair / K);
  const apyFair = (iFair * 365) / timing.yieldDays;

  const fair = valueOffer({ direction: 'BuyLow', strike: K, apy: apyFair, timing, forward: F, sigma });
  near('справедливая оферта стоит номинал', fair.fairValue, 1, 1e-9);
  near('справедливая оферта даёт нулевую премию', fair.edgeApr, 0, 1e-7);
  near('волатильность оферты равна рыночной', fair.offerVol, sigma, 1e-5);
  near('премия по волатильности нулевая', fair.volEdge, 0, 1e-5);

  const rich = valueOffer({ direction: 'BuyLow', strike: K, apy: apyFair * 1.5, timing, forward: F, sigma });
  ok('щедрая оферта даёт положительную премию', rich.edgeApr > 0 && rich.volEdge > 0);
  const poor = valueOffer({ direction: 'BuyLow', strike: K, apy: apyFair * 0.5, timing, forward: F, sigma });
  ok('скупая оферта даёт отрицательную премию', poor.edgeApr < 0 && poor.volEdge < 0);

  // Вероятность срабатывания под мерой Q: у Buy Low растёт вместе со страйком.
  const near_ = valueOffer({ direction: 'BuyLow', strike: 62500, apy: 0.4, timing, forward: F, sigma });
  const far = valueOffer({ direction: 'BuyLow', strike: 55000, apy: 0.4, timing, forward: F, sigma });
  ok(
    'ближний страйк рискованнее дальнего',
    near_.pTriggerRN > far.pTriggerRN,
    `${(near_.pTriggerRN * 100).toFixed(1)}% против ${(far.pTriggerRN * 100).toFixed(1)}%`,
  );

  // Sell High: симметрия. Продажа колла на том же расстоянии сверху.
  const sh = valueOffer({ direction: 'SellHigh', strike: 66000, apy: 0.4, timing, forward: F, sigma });
  ok('Sell High: вероятность продажи в разумных пределах', sh.pTriggerRN > 0 && sh.pTriggerRN < 1);
  const shFairCall = black76Call(F, 66000, sigma, Teff);
  const iFairSh = shFairCall / F / (1 - shFairCall / F);
  const shFair = valueOffer({
    direction: 'SellHigh',
    strike: 66000,
    apy: (iFairSh * 365) / timing.yieldDays,
    timing,
    forward: F,
    sigma,
  });
  near('справедливый Sell High стоит номинал', shFair.fairValue, 1, 1e-9);

  // Дисконтирование по безрисковой ставке снижает ценность, но не переворачивает знак.
  const disc = valueOffer({ direction: 'BuyLow', strike: K, apy: apyFair, timing, forward: F, sigma, riskFree: 0.0166 });
  ok('учёт безрисковой ставки уменьшает премию', disc.edgeApr < fair.edgeApr);
  near('премия падает примерно на безрисковую ставку', fair.edgeApr - disc.edgeApr, 0.0166, 5e-4);

  // Дисконтирование у направлений разное, и это принципиально.
  //
  // Sell High вложен в биткоин, а его выплата уже нормирована на форвард —
  // деление на F само по себе содержит долларовый дисконт. Умножать сверху ещё
  // и на долларовую ставку значит применить её дважды. Здесь проверяется, что
  // ставка USDT на Sell High больше не влияет вовсе, а влияет ставка по монете.
  const shArgs = { direction: 'SellHigh', strike: 66000, apy: 0.4, timing, forward: F, sigma };
  const shPlain = valueOffer({ ...shArgs });
  const shUsdt = valueOffer({ ...shArgs, riskFree: 0.05 });
  const shBtc = valueOffer({ ...shArgs, riskFreeBtc: 0.05 });
  near('ставка USDT не входит в оценку Sell High', shUsdt.fairValue, shPlain.fairValue, 1e-15);
  ok('ставка по биткоину входит и снижает оценку', shBtc.fairValue < shPlain.fairValue);
  near(
    'её вклад равен простою монеты под этой ставкой',
    shBtc.fairValue / shPlain.fairValue,
    Math.exp((-0.05 * timing.lockDays) / 365),
    1e-12,
  );
  // А у Buy Low всё наоборот: долларовая ставка входит, ставка по монете — нет.
  const blBtc = valueOffer({ direction: 'BuyLow', strike: K, apy: apyFair, timing, forward: F, sigma, riskFreeBtc: 0.05 });
  near('ставка по биткоину не входит в оценку Buy Low', blBtc.fairValue, fair.fairValue, 1e-15);
}

// ────────────────────────────────────────────── 5a. σ оферты со стоимостью денег

section('σ оферты и справедливая ставка со стоимостью денег');
{
  // Независимый источник: свой Блэк-76 на функции распределения Абрамовица —
  // Стиган 26.2.17 (ошибка до 7.5e-8) и своя бисекция. Ни normCdf, ни
  // impliedVol панели здесь не используются.
  const phiAS = (x) => {
    const z = Math.abs(x);
    const t = 1 / (1 + 0.2316419 * z);
    const poly = t * (0.31938153 + t * (-0.356563782 + t * (1.781477937 + t * (-1.821255978 + t * 1.330274429))));
    const tail = (Math.exp((-z * z) / 2) / Math.sqrt(2 * Math.PI)) * poly;
    return x >= 0 ? 1 - tail : tail;
  };
  const putAS = (F, K, s, T) => {
    const v = s * Math.sqrt(T);
    const d1 = (Math.log(F / K) + (v * v) / 2) / v;
    return K * phiAS(-(d1 - v)) - F * phiAS(-d1);
  };
  const callAS = (F, K, s, T) => putAS(F, K, s, T) + F - K;
  const solve = (fn, target) => {
    let lo = 1e-4;
    let hi = 5;
    for (let k = 0; k < 200; k++) {
      const mid = (lo + hi) / 2;
      if (fn(mid) < target) lo = mid;
      else hi = mid;
    }
    return (lo + hi) / 2;
  };

  const now = Date.UTC(2026, 6, 31, 8, 0);
  const p = {
    subscribeStartAt: String(now),
    subscribeEndAt: String(now),
    settlementTime: String(now + 30 * MS_DAY),
    expectReceiveAt: String(now + 30 * MS_DAY + 20 * 60_000),
    duration: '30d',
  };
  const timing = productTiming(p, now);
  const F = 63000;
  const K = 55000;
  const sigma = 0.45;
  const Teff = twapEffectiveT(timing.tauDays / 365);
  const rf = 0.05;
  const DF = Math.exp((-rf * timing.lockDays) / 365);

  // Оферта, справедливая при σ с учётом ставки: 1/(1+i) = DF − Put/K.
  const put = putAS(F, K, sigma, Teff);
  const iFair = 1 / (DF - put / K) - 1;
  const apy = (iFair * 365) / timing.yieldDays;
  const v = valueOffer({ direction: 'BuyLow', strike: K, apy, timing, forward: F, sigma, riskFree: rf });
  near('σ оферты решает Put/K = DF − 1/(1+i) (отдельный решатель)', v.offerVol, sigma, 2e-5);
  ok('справедливая со ставкой оферта не помечена «ниже альт. ставки»', v.belowRiskFree === false);

  // Та же оферта без учёта ставки выглядела бы дороже рынка: часть процента —
  // просто стоимость денег. Это и был дефект.
  const v0 = valueOffer({ direction: 'BuyLow', strike: K, apy, timing, forward: F, sigma, riskFree: 0 });
  ok('без ставки та же оферта кажется щедрее рынка', v0.volEdge > 0.01, `σ-премия без ставки ${(v0.volEdge * 100).toFixed(2)} п.`);
  const indep0 = solve((s) => putAS(F, K, s, Teff), (K * iFair) / (1 + iFair));
  near('при нулевой ставке уравнение прежнее: Put/K = i/(1+i)', v0.offerVol, indep0, 2e-5);

  // Оферта, которая платит меньше ставки за свой срок: σ не существует.
  const iLow = Math.exp((rf * timing.lockDays) / 365) - 1 - 1e-5;
  const low = valueOffer({ direction: 'BuyLow', strike: K, apy: (iLow * 365) / timing.yieldDays, timing, forward: F, sigma, riskFree: rf });
  ok('оферта ниже альт. ставки помечена', low.belowRiskFree === true);
  ok('у неё нет σ оферты и σ-премии', low.offerVol === null && low.volEdge === null);
  const justAbove = valueOffer({ direction: 'BuyLow', strike: K, apy: ((iLow + 2e-5) * 365) / timing.yieldDays, timing, forward: F, sigma, riskFree: rf });
  ok('чуть выше альт. ставки σ уже есть', justAbove.belowRiskFree === false && justAbove.offerVol > 0);

  // Справедливая ставка восстанавливает цену опциона по тому же уравнению.
  const fairApr = fairAprEffective({ direction: 'BuyLow', optionPrice: v.optionPrice, strike: K, forward: F, df: v.df, lockDays: timing.lockDays });
  const iBack = (fairApr * timing.lockDays) / 365;
  near('справедливая ставка: K·(DF − 1/(1+i)) = Put (независимая цена)', K * (DF - 1 / (1 + iBack)), put, 0.02, ' USDT');
  near('у справедливой оферты эффективный APR равен справедливому', (apy * timing.yieldDays) / timing.lockDays, fairApr, 1e-6);

  // Sell High: та же логика со ставкой по биткоину и базой F.
  const Ks = 70000;
  const rfb = 0.01;
  const DFb = Math.exp((-rfb * timing.lockDays) / 365);
  const call = callAS(F, Ks, sigma, Teff);
  const iFs = 1 / (DFb - call / F) - 1;
  const vs = valueOffer({ direction: 'SellHigh', strike: Ks, apy: (iFs * 365) / timing.yieldDays, timing, forward: F, sigma, riskFreeBtc: rfb });
  near('σ оферты Sell High решает Call/F = DF_btc − 1/(1+i)', vs.offerVol, sigma, 2e-5);
  const fairS = fairAprEffective({ direction: 'SellHigh', optionPrice: vs.optionPrice, strike: Ks, forward: F, df: vs.df, lockDays: timing.lockDays });
  near('справедливая ставка Sell High', fairS, (iFs * 365) / timing.lockDays, 1e-6);

  // Якорь не берёт оферту ниже альт. ставки, даже если по другой мере она лучшая.
  const anchors = pickAnchors([
    { productId: 'a', duration: '30d', strike: 1, aprEff: 0.03, pConv: 0.01, volEdge: null, edgeApr: -0.001, expNet: 0.02, belowRiskFree: true },
    { productId: 'b', duration: '1d', strike: 2, aprEff: 0.5, pConv: 0.3, volEdge: -0.05, edgeApr: -0.2, expNet: -0.1, belowRiskFree: false },
  ]);
  ok('якорь «в деньгах» не берёт оферту ниже альт. ставки', anchors.money?.row.productId === 'b');
  ok('и якорь матожидания тоже', anchors.expected?.row.productId === 'b');

  // Матожидание по короткой выборке (13 независимых окон) — не якорь, кроме
  // меры «историческая, как есть». Ниже альт. ставки — пометка.
  const exp = [
    { productId: 'thin', duration: '149d', strike: 1, aprEff: 0.06, pConv: 0.12, expNet: 0.038, histInfo: { independent: 13 } },
    { productId: 'thick', duration: '30d', strike: 2, aprEff: 0.05, pConv: 0.06, expNet: 0.025, histInfo: { independent: 64.7 } },
  ];
  const aMax = pickAnchors(exp, { measure: 'max', riskFree: 0.0422 });
  ok('матожидание: короткая выборка не становится якорем', aMax.expected?.row.productId === 'thick', aMax.expected?.row.productId);
  ok('матожидание ниже альт. ставки помечено', aMax.expected?.belowAlt === true && aMax.expected.riskFree === 0.0422);
  ok('и при мере «к текущей волатильности» тоже', pickAnchors(exp, { measure: 'hist-scaled' }).expected?.row.productId === 'thick');
  const aRaw = pickAnchors(exp, { measure: 'hist', riskFree: 0.02 });
  ok('при мере «историческая, как есть» короткая выборка допускается', aRaw.expected?.row.productId === 'thin');
  ok('выше альт. ставки — без пометки', !aRaw.expected.belowAlt);
}

// ────────────────────────────────────────────── 5b. Вероятность из улыбки

section('Вероятность конвертации из улыбки');
{
  // Независимая проверка: на улыбке, точно квадратичной по x = ln(K/F), любая
  // локальная квадратичная регрессия воспроизводит её без ошибки, а истинная
  // вероятность — конечная разность цен опциона по страйку с σ(K) из этой же
  // квадратичной формулы. Ни smileSlope, ни digitalProbability в эталоне нет.
  const t0 = Date.UTC(2026, 6, 31, 8, 0);
  const F = 62000;
  const quad = (x, T) => 0.42 - 0.35 * x + 1.4 * x * x + 0.05 * T; // перекос к путам, как у BTC
  const mk = (d, mon, T) =>
    Array.from({ length: 25 }, (_, k) => 45000 + k * 1000).map((K) => ({
      symbol: `BTC-${d}${mon}26-${K}-P-USDT`,
      markIv: String(quad(Math.log(K / F), T)),
      underlyingPrice: String(F),
      indexPrice: String(F),
    }));
  const Ta = (Date.UTC(2026, 7, 7, 8) - t0) / MS_DAY / 365;
  const Tb = (Date.UTC(2026, 7, 28, 8) - t0) / MS_DAY / 365;
  const surface = buildSurface([...mk(7, 'AUG', Ta), ...mk(28, 'AUG', Tb)], t0);
  const smileVol = (K, T) => {
    // σ на произвольный срок — полная дисперсия при фиксированном K, как в volAt,
    // но от точной квадратичной улыбки, а не от марок.
    const wa = quad(Math.log(K / F), Ta) ** 2 * Ta;
    const wb = quad(Math.log(K / F), Tb) ** 2 * Tb;
    if (T <= Ta) return quad(Math.log(K / F), Ta);
    const u = (T - Ta) / (Tb - Ta);
    return Math.sqrt(((1 - u) * wa + u * wb) / T);
  };
  let worst = 0;
  let worstLn = 0;
  for (const T of [Ta, (Ta + Tb) / 2, Tb]) {
    const Teff = twapEffectiveT(T);
    for (const K of [52000, 56000, 60000, 64000, 68000]) {
      const h = 0.5;
      const fd = (black76Put(F, K + h, smileVol(K + h, T), Teff) - black76Put(F, K - h, smileVol(K - h, T), Teff)) / (2 * h);
      const sigma = volAt(surface, F, K, T);
      const skew = volSlopeAt(surface, F, K, T);
      const p = digitalProbability({ direction: 'BuyLow', forward: F, strike: K, sigma, Teff, skew });
      const pLn = digitalProbability({ direction: 'BuyLow', forward: F, strike: K, sigma, Teff });
      worst = Math.max(worst, Math.abs(p - fd));
      worstLn = Math.max(worstLn, Math.abs(pLn - fd));
      // Sell High — та же производная с другим знаком: P(S>K) = 1 − P(S<K).
      const ps = digitalProbability({ direction: 'SellHigh', forward: F, strike: K, sigma, Teff, skew });
      worst = Math.max(worst, Math.abs(ps - (1 - fd)));
    }
  }
  ok('P рын. = ∂Put/∂K по улыбке (конечная разность цен)', worst < 2e-6, `максимум расхождения ${worst.toExponential(2)} на трёх сроках и пяти страйках`);
  ok('логнормальная N(−d₂) от неё заметно отличается', worstLn > 0.01, `до ${(worstLn * 100).toFixed(2)} п.п.`);
  near('без наклона — откат на N(−d₂)', digitalProbability({ direction: 'BuyLow', forward: F, strike: 58000, sigma: 0.5, Teff: 0.05 }), normCdf(-((Math.log(F / 58000) - 0.5 * 0.5 * 0.05 / 2) / (0.5 * Math.sqrt(0.05)))), 1e-15);
  ok('вероятность зажата в [0, 1]', digitalProbability({ direction: 'BuyLow', forward: F, strike: 40000, sigma: 0.5, Teff: 0.05, skew: -1 }) === 0);
  ok('за краями котировок наклон нулевой', smileSlope(surface.expiries[0], Math.log(30000 / F)) === 0);
  ok('на редкой улыбке наклона нет', smileSlope({ smile: [{ x: 0, iv: 0.4 }, { x: 0.1, iv: 0.4 }] }, 0.05) === null);

  // Условная потеря делится на ту же вероятность из улыбки.
  const K = 58000;
  const T = Ta;
  const Teff = twapEffectiveT(T);
  const sigma = volAt(surface, F, K, T);
  const pSmile = digitalProbability({ direction: 'BuyLow', forward: F, strike: K, sigma, Teff, skew: volSlopeAt(surface, F, K, T) });
  const loss = rnLossProfile({ direction: 'BuyLow', forward: F, strike: K, sigma, Teff, spot: F, p: pSmile });
  near('условная потеря = Put/K ÷ вероятность из улыбки', loss.conditional, black76Put(F, K, sigma, Teff) / K / pSmile, 1e-15);

  // Подготовленная выборка отвечает так же, как прямой проход.
  let seed = 4242;
  const rnd = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff - 0.5);
  const sample = Array.from({ length: 3000 }, () => 0.3 * rnd() + 0.05 * rnd() ** 3).sort((a, b) => a - b);
  const prep = prepareSample(sample);
  let diff = 0;
  for (const strike of [40, 47, 50, 53, 61]) {
    for (const dir of ['BuyLow', 'SellHigh']) {
      const a = empiricalLossProfile(sample, 50, strike, dir);
      const b = sampleLossProfile(prep, 50, strike, dir);
      diff = Math.max(diff, Math.abs(a.expected - b.expected), Math.abs((a.conditional ?? 0) - (b.conditional ?? 0)), Math.abs(a.stress - b.stress));
    }
    diff = Math.max(diff, Math.abs(empiricalCdf(sample, Math.log(strike / 50)) - sampleCdf(prep, Math.log(strike / 50))));
  }
  diff = Math.max(diff, Math.abs(empiricalMeanGross(sample) - prep.meanGross));
  ok('подготовленная выборка совпадает с прямым проходом', diff < 1e-12, `максимум ${diff.toExponential(2)}`);
}

// ────────────────────────────────────────────── 5c. Срез из репозитория

section('Срез рынка из репозитория: вероятность и лестницы');
{
  // docs/snapshot.json.gz — живые котировки 01.08.2026, лежат в репозитории и
  // проверяются без сети.
  const snap = JSON.parse(gunzipSync(readFileSync(new URL('../docs/snapshot.json.gz', import.meta.url))).toString());
  const surface = buildSurface(snap.options, snap.now);
  const history = new History(snap.klines);
  const common = {
    products: snap.products,
    quotes: new Map(Object.entries(snap.quotes)),
    now: snap.now,
    spot: snap.spot,
    surface,
    history,
    riskFree: snap.riskFree,
    riskFreeBtc: snap.riskFreeBtc,
    amount: 1000,
    vip: true,
    measure: 'max',
  };
  const buy = buildRows({ ...common, direction: 'BuyLow' });
  const sell = buildRows({ ...common, direction: 'SellHigh' });
  ok('строки среза построены', buy.length > 100 && sell.length > 100, `Buy Low ${buy.length}, Sell High ${sell.length}`);

  // Порядок вероятностей внутри каждой лестницы: у Buy Low растёт со страйком,
  // у Sell High убывает. И у рыночной, и у нормированной исторической.
  let pairs = 0;
  let bad = 0;
  for (const rows of [buy, sell]) {
    const by = new Map();
    for (const r of rows) {
      if (!by.has(r.productId)) by.set(r.productId, []);
      by.get(r.productId).push(r);
    }
    for (const list of by.values()) {
      const s = [...list].sort((a, b) => a.strike - b.strike);
      for (let k = 1; k < s.length; k++) {
        for (const key of ['pRN', 'pHistScaled']) {
          const a = s[k - 1][key];
          const b = s[k][key];
          if (a == null || b == null) continue;
          pairs++;
          if (s[k].direction === 'BuyLow' ? b < a - 1e-12 : b > a + 1e-12) bad++;
        }
      }
    }
  }
  ok('вероятности монотонны внутри каждой лестницы', bad === 0 && pairs > 300, `пар соседей ${pairs}, нарушений ${bad}`);

  // Против конечной разности цен по улыбке, сглаженной ОТДЕЛЬНО: невзвешенная
  // квадратичная регрессия по десяти ближайшим котировкам (в панели — трикуб).
  // Окно по числу точек, а не по ширине x: у суточных сроков вся улыбка умещается
  // в ±0.1 по x, и широкое окно сгладило бы её форму целиком.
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
  let worst = 0;
  let checked = 0;
  for (const r of buy.filter((x) => x.exactExpiry && x.sigma > 0 && !x.isVip)) {
    const e = surface.expiries.reduce((a, b) => (Math.abs(b.expiry - r.timing.settle) < Math.abs(a.expiry - r.timing.settle) ? b : a));
    const xK = Math.log(r.strike / e.forward);
    if (xK < e.smile[0].x || xK > e.smile[e.smile.length - 1].x) continue;
    const pts = [...e.smile].sort((a, b) => Math.abs(a.x - xK) - Math.abs(b.x - xK)).slice(0, 10);
    const f = fitQuad(pts, xK);
    // Уровень — марки панели, форма — свой сглаживатель.
    const shift = r.sigma - f(xK);
    const px = (k) => black76Put(r.forward, k, f(Math.log(k / e.forward)) + shift, r.Teff);
    const h = r.strike * 1e-4;
    const fd = (px(r.strike + h) - px(r.strike - h)) / (2 * h);
    worst = Math.max(worst, Math.abs(fd - r.pRN));
    checked++;
  }
  ok('P рын. близка к производной цены по отдельно сглаженной улыбке', checked > 20 && worst < 0.005, `строк ${checked}, максимум ${(worst * 100).toFixed(2)} п.п.`);

  // Нормированная история — одна выборка на срок, растянутая под σ ATM.
  let histBad = 0;
  const seen = new Set();
  for (const r of buy) {
    if (seen.has(r.productId) || !(r.sigmaAtm > 0)) continue;
    seen.add(r.productId);
    const sc = history.scaled(r.timing.tauDays, r.sigmaAtm, r.Teff, r.forward / snap.spot);
    const want = empiricalCdf(sc, Math.log(r.strike / snap.spot));
    if (Math.abs(want - r.pHistScaled) > 1e-12) histBad++;
    near(`σ ATM ${r.duration}${r.isVip ? ' VIP' : ''} — σ при K = F`, r.sigmaAtm, volAt(surfaceAt(surface, snap.now), snap.spot, r.forward, r.timing.tauDays / 365), 1e-15);
    if (seen.size >= 3) break;
  }
  ok('P ист. норм. взята из выборки, растянутой под σ ATM срока', histBad === 0);
}

// ────────────────────────────────────────────── 6. Эмпирика

section('Эмпирическое распределение');
{
  // Ряд с известным поведением: детерминированный рост на 1% за шаг.
  const closes = Array.from({ length: 200 }, (_, k) => 100 * 1.01 ** k);
  const r5 = logReturns(closes, 5);
  ok('число окон = N − h', r5.length === 195);
  near('доходность окна', r5[0], Math.log(1.01 ** 5), 1e-12);
  near('вероятность падения на растущем ряду', empiricalCdf(r5, -1e-9), 0, 0);
  near('вероятность не превысить рост', empiricalCdf(r5, 1), 1, 0);

  const flat = Array.from({ length: 500 }, (_, k) => 100 * (k % 2 ? 1.02 : 1));
  const r1 = logReturns(flat, 1);
  near('чередующийся ряд: половина окон вниз', empiricalCdf(r1, -1e-9), 0.5, 0.01);

  // Недобор страйка не создаёт убытка, перебор — создаёт.
  const s0 = 100;
  ok('ниже страйка убытка нет', empiricalShortfall(r5, s0, 50, 'BuyLow') === 0);
  ok('выше страйка убыток положителен', empiricalShortfall(r5, s0, 200, 'BuyLow') > 0);
  ok('Sell High: упущенный рост положителен', empiricalShortfall(r5, s0, 100, 'SellHigh') > 0);
}

// ────────────────────────────────────────────── 7. Парето

section('Множество Парето');
{
  const rows = [
    { id: 'a', aprEff: 0.1, pConv: 0.01 },
    { id: 'b', aprEff: 0.2, pConv: 0.05 }, // лучше a по доходности, хуже по риску → на фронте
    { id: 'c', aprEff: 0.15, pConv: 0.08 }, // хуже b по обоим → вне фронта
    { id: 'd', aprEff: 0.05, pConv: 0.02 }, // хуже a по обоим → вне фронта
    { id: 'e', aprEff: 0.4, pConv: 0.3 },
  ];
  const front = paretoFront(rows);
  const ids = rows.filter((r) => front.has(r)).map((r) => r.id).sort();
  ok('фронт найден верно', JSON.stringify(ids) === JSON.stringify(['a', 'b', 'e']), ids.join(','));
  ok('доминируемые исключены', !ids.includes('c') && !ids.includes('d'));
}

// ────────────────────────────────────────────── 8. Себестоимость и Sell High

section('Себестоимость после конвертации');
{
  const K = 62000;
  const apy = 0.4;
  const D = 1;
  const i = interestRate(apy, D);
  const basis = basisFromConversion(K, apy, D);
  ok('себестоимость ниже страйка', basis < K, `${basis.toFixed(2)} против ${K}`);
  // За 1000 USDT приходит 1000(1+i)/K биткоинов; цена = 1000 / это количество.
  const qty = (1000 * (1 + i)) / K;
  near('себестоимость = потрачено / получено', basis, 1000 / qty, 1e-9);

  const be = breakevenStrike(basis, 0.3, 3);
  ok('порог безубытка ниже себестоимости', be < basis, `${be.toFixed(2)} против ${basis.toFixed(2)}`);
  near('порог безубытка = basis/(1+i)', be, basis / (1 + interestRate(0.3, 3)), 1e-12);

  const rec = cyclesToRecover(62000, 60000, 0.4, 1, 1.6);
  ok('циклы до окупаемости считаются', rec.cycles > 0 && rec.days > 0, `${rec.cycles} циклов ≈ ${rec.days.toFixed(1)} сут`);

  // Между циклами капитал простаивает, поэтому длительность считается по
  // полному обороту, а не по сроку блокировки первой оферты.
  const chained = cyclesToRecover(62000, 60000, 0.4, 1, 1.6, 2);
  ok('простой между циклами удлиняет возврат', chained.days > rec.days, `${chained.days.toFixed(1)} против ${rec.days.toFixed(1)} сут`);
  near('длительность = первая блокировка плюс остальные обороты', chained.days, 1.6 + (chained.cycles - 1) * 2, 1e-12, ' сут');
  const none = cyclesToRecover(60000, 62000, 0.4, 1, 1.6);
  ok('рынок выше себестоимости — циклы не нужны', none.cycles === 0);
}

// ────────────────────────────────────────────── 8a. Глубина конвертации

section('Глубина конвертации');
{
  const F = 63000;
  const K = 58000;
  const sigma = 0.5;
  const T = 30 / 365;
  const p = rnLossProfile({ direction: 'BuyLow', forward: F, strike: K, sigma, Teff: T, spot: 62000 });
  // Безусловная потеря — это цена пута в долях страйка, условная — она же,
  // делённая на вероятность конвертации. Тождество обязано выполняться точно.
  const put = black76Put(F, K, sigma, T);
  const v = sigma * Math.sqrt(T);
  const d2 = (Math.log(F / K) + (v * v) / 2) / v - v;
  near('безусловная потеря = Put/K', p.expected, put / K, 1e-15);
  near('условная потеря = безусловная / P(конв)', p.conditional, put / K / normCdf(-d2), 1e-12);
  ok('условная потеря больше безусловной', p.conditional > p.expected);
  ok('потеря в худших 5% не меньше условной при P(конв) > 5%', p.stress >= p.conditional, `${(p.stress * 100).toFixed(2)}% против ${(p.conditional * 100).toFixed(2)}%`);

  // Далёкий страйк: в худших 5% исходов цена до него всё равно не доходит.
  const far = rnLossProfile({ direction: 'BuyLow', forward: F, strike: 30000, sigma, Teff: T, spot: 62000 });
  // Далёкий страйк: P(конв) < 5%, поэтому все потери лежат в худших 5% исходов,
  // и средняя потеря там — ожидаемая потеря / 5%. Квантиль здесь давал ноль.
  near('на далёком страйке потеря в худших 5% = ожидаемая / 5%', far.stress, far.expected / 0.05, 1e-18);
  ok('и она не нулевая, в отличие от квантиля', far.stress > 0);

  // Независимая сверка средней потери в худших 5% под логнормальной мерой:
  // численное интегрирование по нормальной переменной, без формул ES. Худшие
  // 5% — это z ниже N⁻¹(0.05) у Buy Low и выше N⁻¹(0.95) у Sell High,
  // S(z) = F·exp(σ√T·z − σ²T/2); ES = ∫ потеря·φ(z) dz / 0.05.
  const esNumeric = (dir, Kx) => {
    const n = 400000;
    const a = dir === 'BuyLow' ? -14 : normInv(0.95);
    const b = dir === 'BuyLow' ? normInv(0.05) : 14;
    const h = (b - a) / n;
    let acc = 0;
    for (let j = 0; j < n; j++) {
      const z = a + (j + 0.5) * h;
      const S = F * Math.exp(v * z - (v * v) / 2);
      const loss = dir === 'BuyLow' ? Math.max(0, Kx - S) / Kx : Math.max(0, S - Kx) / 62000;
      acc += (loss * Math.exp((-z * z) / 2)) / Math.sqrt(2 * Math.PI);
    }
    return (acc * h) / 0.05;
  };
  near('ES Buy Low против численного интегрирования', p.stress, esNumeric('BuyLow', K), 2e-6);
  near('ES далёкого страйка против интегрирования', far.stress, esNumeric('BuyLow', 30000), 1e-10);
  const shES = rnLossProfile({ direction: 'SellHigh', forward: F, strike: 66000, sigma, Teff: T, spot: 62000 });
  near('ES Sell High против численного интегрирования', shES.stress, esNumeric('SellHigh', 66000), 2e-6);
  // Эмпирическая: подготовленная выборка против прямого перебора (свой код).
  {
    let seed = 99;
    const rnd = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff - 0.5);
    const sample = Array.from({ length: 1999 }, () => 0.25 * rnd()).sort((a, b) => a - b);
    const prep = prepareSample(sample);
    for (const [dir, Kx] of [['BuyLow', 90], ['BuyLow', 70], ['SellHigh', 110], ['SellHigh', 140]]) {
      const losses = sample
        .map((r) => (dir === 'BuyLow' ? Math.max(0, Kx - 100 * Math.exp(r)) : Math.max(0, 100 * Math.exp(r) - Kx)))
        .sort((a, b) => b - a);
      const m = 0.05 * losses.length;
      let acc = 0;
      for (let j = 0; j < Math.floor(m); j++) acc += losses[j];
      acc += (m - Math.floor(m)) * losses[Math.floor(m)];
      const want = acc / m / (dir === 'BuyLow' ? Kx : 100);
      near(`эмпирическая ES ${dir} ${Kx}: выборка против перебора`, sampleLossProfile(prep, 100, Kx, dir).stress, want, 1e-12);
    }
  }

  // Чем ближе страйк к рынку, тем больше теряется в среднем.
  const near_ = rnLossProfile({ direction: 'BuyLow', forward: F, strike: 62000, sigma, Teff: T, spot: 62000 });
  ok('ближний страйк теряет больше дальнего', near_.expected > p.expected);

  // Sell High: потеря считается от стоимости монеты, а не от страйка.
  const sh = rnLossProfile({ direction: 'SellHigh', forward: F, strike: 66000, sigma, Teff: T, spot: 62000 });
  near('Sell High: безусловная потеря = Call/spot', sh.expected, black76Call(F, 66000, sigma, T) / 62000, 1e-15);

  // Эмпирический профиль на ряде с известным поведением.
  const closes = Array.from({ length: 400 }, (_, k) => 100 * 1.01 ** k);
  const r5 = logReturns(closes, 5);
  const emp = empiricalLossProfile(r5, 100, 90, 'BuyLow');
  ok('на растущем ряду ниже страйка потерь нет', emp.expected === 0 && emp.stress === 0);
  const emp2 = empiricalLossProfile(r5, 100, 200, 'BuyLow');
  ok('выше страйка потери есть и условная больше безусловной', emp2.expected > 0 && emp2.conditional >= emp2.expected);

  // Мера «худшая из двух»: все три числа глубины — из той серии, откуда взята
  // рабочая вероятность, а не покомпонентный максимум двух распределений.
  const lossA = { expected: 0.01, conditional: 0.2, stress: 0.05 };
  const lossB = { expected: 0.02, conditional: 0.1, stress: 0.3 };
  const rowHistWorse = { pRN: 0.05, pHistScaled: 0.08, lossRN: lossA, lossHistScaled: lossB, histInfo: { independent: 100 } };
  ok('история хуже по вероятности — глубина целиком из истории', pickDepth(rowHistWorse, 'max') === lossB && pickProbability(rowHistWorse, 'max') === 0.08);
  const rowRnWorse = { ...rowHistWorse, pRN: 0.09 };
  ok('рынок хуже — глубина целиком рыночная', pickDepth(rowRnWorse, 'max') === lossA && pickProbability(rowRnWorse, 'max') === 0.09);
  const rowThin = { ...rowHistWorse, histInfo: { independent: 5 } };
  ok('на тонкой выборке — рыночная', pickDepth(rowThin, 'max') === lossA && pickProbability(rowThin, 'max') === 0.05);
  // Знак осторожности 'min' — для желанного срабатывания (выход Sell High).
  ok('осторожно для желанного выхода — меньшая и её серия', pickProbability(rowHistWorse, 'max', 'min') === 0.05 && pickDepth(rowHistWorse, 'max', 'min') === lossA);
}

// ────────────────────────────────────────────── 8b. Мартингальное центрирование

section('Приведение истории к рынку');
{
  // Выпуклость экспоненты: если центрировать логарифмы на ln(F/S), то среднее
  // самой цены окажется выше форварда, и в меру риска попадёт скрытый прогноз
  // роста. Поправка обязана убирать это ровно.
  const raw = Array.from({ length: 2001 }, (_, k) => (k - 1000) / 1000);
  const target = 1.03;
  const shifted = raw.map((r) => r + Math.log(target));
  const meanBefore = shifted.reduce((a, x) => a + Math.exp(x), 0) / shifted.length;
  ok('без поправки среднее цены выше форварда', meanBefore > target, `${meanBefore.toFixed(5)} против ${target}`);
  const fix = martingaleShift(shifted, target);
  const after = shifted.map((r) => r + fix);
  const meanAfter = after.reduce((a, x) => a + Math.exp(x), 0) / after.length;
  near('после поправки E[S_T] = F', meanAfter, target, 1e-12);
  ok('поправка отрицательна', fix < 0, `${fix.toFixed(6)}`);
  ok('порядок выборки сохранён', after.every((x, k) => k === 0 || x >= after[k - 1]));
}

// ────────────────────────────────────────────── 8c. Приведение к году

section('Приведение стоимости к году');
{
  near('удвоение за полгода', annualize(2, 182.5), 3, 1e-9);
  near('горизонт в год не меняет число', annualize(1.25, 365), 0.25, 1e-12);
  ok('падение даёт отрицательную ставку', annualize(0.9, 90) < 0);
  ok('нулевая стоимость не считается', annualize(0, 90) === null && annualize(1.1, 0) === null);
  near('медиана нечётного набора', median([3, 1, 2]), 2, 0);
  near('медиана чётного набора', median([4, 1, 2, 3]), 2.5, 0);
}

// ────────────────────────────────────────────── 8d. Траектории и стратегия

section('Траектории, накопление процента и стратегия');
{
  // Детерминированный ряд: 0.1% в сутки. На нём известен каждый ответ.
  const step = MS_DAY;
  const series = Array.from({ length: 400 }, (_, k) => [k * step, 100 * 1.001 ** k]);
  const hist = new History({ D: { stepMs: step, series } });

  // Первая контрольная точка — на τ, дальше через цикл. Здесь τ = 2 = цикл,
  // то есть классическая сетка как частный случай.
  const paths = hist.pathSeries(2, 2, 20);
  ok('циклов внутри горизонта', paths.cycles === 10, `${paths.cycles}`);
  ok('хвост горизонта пуст при кратном цикле', paths.tailDays === 0);
  near('терминальная цена берётся на горизонте, а не на последнем цикле', paths.terminal[0], 1.001 ** 20, 1e-12);
  near('нарастающий минимум растущего ряда — первая контрольная точка', paths.runMin[9], 1.001 ** 2, 1e-12);
  near('нарастающий максимум — последняя', paths.runMax[9], 1.001 ** 20, 1e-12);

  const ext = hist.pathExtremes(2, 2, 20);
  ok('сортированные ряды согласованы с попутевыми', ext.paths === paths.paths && ext.cycles === paths.cycles);
  near('вероятность уйти ниже первой точки равна нулю', empiricalCdf(ext.minima, 1.001 ** 2 - 1e-9), 0, 0);
  near('вероятность дойти до последней точки равна единице', 1 - empiricalCdf(ext.maxima, 1.001 ** 20 - 1e-9), 1, 0);

  // Хвост: горизонт 21 день при цикле 2 оставляет один день незакрытым.
  const odd = hist.pathSeries(2, 2, 21);
  ok('хвост горизонта посчитан', odd.cycles === 10 && odd.tailDays === 1, `циклов ${odd.cycles}, хвост ${odd.tailDays}`);

  // ── Главное: сетка начинается с τ, а не с цикла.
  //
  // Проверяется не согласованность реализации с самой собой, а попадание
  // первой контрольной точки в дату сеттлмента. Прежний тест сверял модель с
  // перебором по ТОЙ ЖЕ сетке и такую ошибку поймать не мог в принципе.
  {
    const tau = 1; // сеттлмент через сутки, а полный оборот — через двое
    const cycle = 2;
    const p = hist.pathSeries(tau, cycle, 20);
    ok('первая точка отстоит на τ, а не на цикл', p != null);
    near('первая контрольная точка — цена через τ', p.runMin[0], 1.001 ** tau, 1e-12);
    const naive = hist.pathSeries(cycle, cycle, 20);
    ok(
      'сетка от τ отличается от сетки от цикла',
      Math.abs(p.runMin[0] - naive.runMin[0]) > 1e-9,
      `${p.runMin[0].toFixed(6)} против ${naive.runMin[0].toFixed(6)}`,
    );
    // Число сеттлментов: первый через τ, остальные через цикл.
    ok('число сеттлментов = 1 + ⌊(H − τ)/цикл⌋', p.cycles === 1 + Math.floor((20 - tau) / cycle), `${p.cycles}`);
    near('последний сеттлмент = τ + (n−1)·цикл', p.modeledDays, tau + (p.cycles - 1) * cycle, 1e-12);
    // Оферта, которая не успевает рассчитаться ни разу.
    ok('горизонт короче τ означает отсутствие сеттлментов', hist.pathSeries(30, 2, 20) === null);
    // Сдвиг сетки не должен ломать соответствие сортированных рядов попутевым.
    const e2 = hist.pathExtremes(tau, cycle, 20);
    near('сортированный ряд согласован со сдвинутой сеткой', e2.minima[0], p.runMin[(p.cycles - 1)], 1e-12);
  }

  // Продукт «1d», купленный за 0.483 суток до закрытия окна: сеттлмент через
  // 1.483 суток, а полный оборот — через двое. Контрольные точки на дневном
  // ряду ложатся на бары 1, 3, 5, …
  const TAU = 1.483;
  const CYC = 2;
  const FIRST = Math.max(1, Math.round(TAU)); // бар первой контрольной точки
  const timing = { tauDays: TAU, cycleDays: CYC, yieldDays: 1, lockDays: TAU + 20 / 1440 };
  const mkRow = (strike, i, productId = 'x') => ({ strike, i, apy: (i * 365) / 1, aprEff: 0.1, duration: '1d', productId, direction: 'BuyLow', timing });
  // Широкая плоская лестница того же продукта: страйки далеко от цены с той же
  // ставкой. С ней удаление страйка никогда не уходит за край, и ставка любого
  // цикла равна сегодняшней — частный случай, в котором верна прежняя модель.
  const flatLadder = (i, productId) => [50, 60, 70, 80].map((k) => mkRow(k, i, productId));
  const N = 1 + Math.floor((20 - TAU) / CYC);
  // Первый цикл, на котором ряд с шагом g достигает цели — считается из
  // определения ряда, а не из проверяемой функции.
  const hitAt = (g, target, down) => {
    for (let k = 0; k < N; k++) {
      const v = g ** (FIRST + k * CYC);
      if (down ? v <= target : v >= target) return k;
    }
    return -1;
  };

  // Стратегия: страйк ниже любой контрольной точки — конвертации нет никогда.
  const safe = mkRow(90, 0.001, 'flat');
  computeStrategy({ rows: [safe, ...flatLadder(0.001, 'flat')], history: hist, spot: 100, horizonDays: 20, riskFree: 0 });
  ok('без конвертации риск нулевой', safe.strategy.pEndBtc === 0);
  near('без конвертации при широкой лестнице стоимость = (1+i)^n', safe.strategy.value, 1.001 ** N, 1e-12);
  near('среднее и медиана совпадают на детерминированном ряду', safe.strategy.valueMedian, safe.strategy.value, 1e-12);

  // Главное правило: страйк, ушедший от цены дальше дальнего края лестницы,
  // подписки не получает. Здесь лестница из одного страйка, цена растёт, и уже
  // после первого сеттлмента страйк дальше края: процент только за первый цикл,
  // дальше деньги лежат под альтернативную ставку.
  const lone = mkRow(90, 0.001, 'lone');
  computeStrategy({ rows: [lone], history: hist, spot: 100, horizonDays: 20, riskFree: 0.365 });
  const tailLone = 20 - (TAU + (N - 1) * CYC);
  near(
    'страйк за краем лестницы: процент только за первый цикл, дальше альт. ставка',
    lone.strategy.value,
    1.001 * (1 + (0.365 * CYC) / 365) ** (N - 1) * (1 + (0.365 * tailLone) / 365),
    1e-12,
  );

  // Для конвертации цена обязана уйти ВНИЗ, поэтому падающий ряд: 0.1% в сутки.
  // Страйк здесь приближается к цене — ставка ближнего края, подписка есть.
  const down = Array.from({ length: 400 }, (_, k) => [k * step, 100 * 0.999 ** k]);
  const histDown = new History({ D: { stepMs: step, series: down } });
  const hot = mkRow(99.95, 0.001);
  computeStrategy({ rows: [hot], history: histDown, spot: 100, horizonDays: 20, riskFree: 0 });
  const kHot = hitAt(0.999, 99.95 / 100, true);
  ok('конвертация случается на каждой траектории', hot.strategy.pEndBtc === 1);
  ok('конвертация приходится на первый же сеттлмент', kHot === 0);
  near(
    'после конвертации капитал равен (1+i)^k·S_H/K',
    hot.strategy.value,
    (1.001 ** (kHot + 1) * (0.999 ** 20 * 100)) / 99.95,
    1e-12,
  );
  // Более глубокий страйк пробивается позже, значит процент успевает начислиться
  // больше раз — но и монета достаётся дешевле.
  const deep = mkRow(99.0, 0.001);
  computeStrategy({ rows: [deep], history: histDown, spot: 100, horizonDays: 20, riskFree: 0 });
  const kDeep = hitAt(0.999, 0.99, true);
  ok('глубокий страйк пробивается позже ближнего', kDeep > kHot, `цикл ${kDeep + 1} против ${kHot + 1}`);
  near(
    'конвертация на более глубоком страйке считает больше циклов процента',
    deep.strategy.value,
    (1.001 ** (kDeep + 1) * (0.999 ** 20 * 100)) / 99.0,
    1e-12,
  );

  // Хвост горизонта приносит безрисковый процент только если конвертации не было.
  const withTail = mkRow(90, 0.001, 'tail');
  computeStrategy({ rows: [withTail, ...flatLadder(0.001, 'tail')], history: hist, spot: 100, horizonDays: 21, riskFree: 0.365 });
  const nTail = 1 + Math.floor((21 - TAU) / CYC);
  const tailDays = 21 - (TAU + (nTail - 1) * CYC);
  near(
    'хвост горизонта оплачен по безрисковой ставке',
    withTail.strategy.value,
    1.001 ** nTail * (1 + (0.365 * tailDays) / 365),
    1e-12,
  );

  // Sell High: процент накапливается по числу циклов до выхода. Цена растёт к
  // страйку — удаление сокращается, ставка ближнего края, подписка есть.
  const sellRow = {
    strike: 100.3,
    i: 0.001,
    apy: 0.365,
    aprEff: 0.1,
    duration: '1d',
    productId: 's',
    direction: 'SellHigh',
    timing,
    shortfall: null,
    pRN: 0.5,
    pHist: 0.5,
    histInfo: { independent: 999 },
  };
  const an = analyzeSellHigh({ rows: [sellRow], basis: 100, qty: 1, spot: 100, history: hist, horizonDays: 20, riskFree: 0 });
  const s = an[0];
  const kSell = hitAt(1.001, 1.003, false);
  ok('выход состоялся на всех траекториях', s.pExitHorizon === 1);
  ok('выход приходится не на первый сеттлмент', kSell > 0, `цикл ${kSell + 1}`);
  near('прибыль за один цикл считает один процент', s.profitPct, (1.001 * 100.3) / 100 - 1, 1e-12);
  near('прибыль к выходу считает процент за все циклы до него', s.profitAtExit, (1.001 ** (kSell + 1) * 100.3) / 100 - 1, 1e-12);
  ok('накопление увеличивает прибыль', s.profitAtExit > s.profitPct);
  near('скорость выхода = прибыль × шанс × 365 / H', s.exitSpeed, (s.profitAtExit * s.pExitHorizon * 365) / 20, 1e-12);
  near('ожидание выхода = τ + (циклов−1)·цикл', s.expExitDays, TAU + kSell * CYC, 1e-12);
  ok('полное матожидание посчитано по обеим ветвям', Number.isFinite(s.fullRate) && Number.isFinite(s.fullMedianRate));
  ok('база сравнения приложена к результату', an.baseline != null && Number.isFinite(an.baseline.holdRate));

  // Sell High при падении: страйк уходит от цены за дальний край лестницы —
  // монета лежит без процента и продана быть не может.
  const sellFar = { ...sellRow, productId: 'sf', strike: 100.05 };
  const anFar = analyzeSellHigh({ rows: [sellFar], basis: 100, qty: 1, spot: 100, history: histDown, horizonDays: 20, riskFree: 0 });
  near(
    'Sell High за краем лестницы: процент только за первый цикл',
    anFar[0].fullValue,
    1.001 * 0.999 ** 20,
    1e-12,
  );
}

// ────────────────────────────────────────────── 8d2. Движок против перебора

section('Траекторный движок против отдельного перебора');
{
  // Эталон написан здесь с нуля: своя сетка сеттлментов (τ + k·цикл), своё
  // округление до баров, свой линейный поиск по лестнице, своя медиана
  // сортировкой и геометрическое среднее суммой логарифмов. От движка панели он
  // берёт только траектории сценария — общий вход, а не проверяемый код.
  let seed = 2026;
  const rnd = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff - 0.5);
  const series = [];
  let px = 60000;
  for (let k = 0; k < 900; k++) {
    px *= Math.exp(0.0002 + 0.035 * rnd());
    series.push([k * MS_DAY, px]);
  }
  const hist = new History({ D: { stepMs: MS_DAY, series } });
  hist.useScenario({ cagr: 0.12, curve: null, id: 'brute' });
  const H = 60;
  const spot = 60000;
  const rf = 0.04;
  // Лестница Buy Low с неровными ставками (есть и перекос) и Sell High.
  const mkT = (tau, cyc, yieldDays) => ({ tauDays: tau, cycleDays: cyc, yieldDays, lockDays: tau + 0.014 });
  const tBL = mkT(2.6, 3, 2);
  const tSH = mkT(4.3, 5, 4);
  const bl = [
    [54000, 0.06],
    [55500, 0.1],
    [57000, 0.18],
    [58000, 0.17],
    [59000, 0.35],
    [59800, 0.8],
  ].map(([strike, apy]) => ({ productId: 'b', direction: 'BuyLow', strike, apy, i: (apy * 2) / 365, timing: tBL, aprEff: 0.1 }));
  const sh = [
    [60300, 0.7],
    [61500, 0.3],
    [63000, 0.12],
    [66000, 0.05],
  ].map(([strike, apy]) => ({ productId: 's', direction: 'SellHigh', strike, apy, i: (apy * 4) / 365, timing: tSH, aprEff: 0.1, pRN: 0.3, pHist: 0.3, histInfo: { independent: 999 } }));
  // Узкие лестницы у самой цены: страйк часто уходит за дальний край, а на
  // следующем сеттлменте цена оказывается за страйком — случай «в деньгах».
  bl.push(
    ...[
      [59000, 0.2],
      [59400, 0.4],
      [59800, 0.9],
    ].map(([strike, apy]) => ({ productId: 'bn', direction: 'BuyLow', strike, apy, i: (apy * 2) / 365, timing: tBL, aprEff: 0.1 })),
  );
  sh.push(
    ...[
      [60200, 0.9],
      [60600, 0.4],
      [61000, 0.2],
    ].map(([strike, apy]) => ({ productId: 'sn', direction: 'SellHigh', strike, apy, i: (apy * 4) / 365, timing: tSH, aprEff: 0.1, pRN: 0.3, pHist: 0.3, histInfo: { independent: 999 } })),
  );
  const sameProduct = (rows, r) => rows.filter((x) => x.productId === r.productId);

  const base = hist.scenarioPaths(H);
  // Сколько раз перебор встретил страйк «в деньгах» на момент подписки: без
  // таких случаев правило «подписки нет» осталось бы непроверенным.
  const itmSeen = { BuyLow: 0, SellHigh: 0 };
  const brute = (row, ladderRows) => {
    const t = row.timing;
    const days = [];
    for (let d = t.tauDays; d <= H + 1e-9; d += t.cycleDays) days.push(d);
    const n = days.length;
    const fb = Math.max(1, Math.round(t.tauDays / base.barDays));
    const bars = days.map((d) => Math.min(base.bars, Math.max(1, fb + Math.round((d - t.tauDays) / base.barDays))));
    const lad = ladderRows.map((r) => [r.strike / spot, r.apy]).sort((a, b) => a[0] - b[0]);
    const rateAt = (m) => {
      const buy = row.direction === 'BuyLow';
      // Страйк «в деньгах» (Buy Low: K ≥ S, Sell High: K ≤ S) Bybit не
      // предлагает — подписки нет.
      if (buy ? m >= 1 : m <= 1) {
        itmSeen[row.direction]++;
        return null;
      }
      const far = buy ? m < lad[0][0] : m > lad[lad.length - 1][0];
      if (far) return null;
      if (buy && m >= lad[lad.length - 1][0]) return lad[lad.length - 1][1];
      if (!buy && m <= lad[0][0]) return lad[0][1];
      for (let j = 1; j < lad.length; j++) {
        if (m <= lad[j][0]) return lad[j - 1][1] + ((m - lad[j - 1][0]) / (lad[j][0] - lad[j - 1][0])) * (lad[j][1] - lad[j - 1][1]);
      }
      return lad[lad.length - 1][1];
    };
    const K = row.strike / spot;
    const vals = [];
    let hits = 0;
    let gExit = 0;
    let waitDays = 0;
    for (let p = 0; p < base.paths; p++) {
      const at = (b) => base.ratio[p * base.width + b];
      let g = 1;
      let prev = 1;
      let hit = -1;
      for (let k = 0; k < n; k++) {
        const rate = k === 0 ? row.apy : rateAt(K / prev);
        const x = at(bars[k]);
        if (rate == null) {
          if (row.direction === 'BuyLow') g *= 1 + (rf * t.cycleDays) / 365;
        } else {
          g *= 1 + (rate * (k === 0 ? t.yieldDays : t.cycleDays - (t.cycleDays - t.yieldDays))) / 365;
          if (row.direction === 'BuyLow' ? x <= K : x >= K) {
            hit = k;
            break;
          }
        }
        prev = x;
      }
      const term = at(base.bars);
      let v;
      if (row.direction === 'BuyLow') {
        v = hit >= 0 ? (g * term) / K : g * (1 + (rf * (H - days[n - 1])) / 365);
      } else if (hit >= 0) {
        v = g * row.strike * (1 + (rf * (H - days[hit])) / 365);
        gExit += g;
      } else {
        v = g * term * spot;
      }
      waitDays += days[hit >= 0 ? hit : n - 1];
      if (hit >= 0) hits++;
      vals.push(v);
    }
    const sorted = [...vals].sort((a, b) => a - b);
    const mid = sorted.length >> 1;
    return {
      p: hits / base.paths,
      mean: vals.reduce((a, b) => a + b, 0) / vals.length,
      median: sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2,
      geo: Math.exp(vals.reduce((a, b) => a + Math.log(b), 0) / vals.length),
      gExit: hits ? gExit / hits : null,
      wait: waitDays / base.paths,
      n,
    };
  };

  computeStrategy({ rows: bl, history: hist, spot, horizonDays: H, riskFree: rf });
  markHorizonRisk(bl, hist, spot, H, rf);
  let worst = 0;
  let inactiveSeen = false;
  for (const r of bl) {
    const b = brute(r, sameProduct(bl, r));
    const rel = (x, y) => Math.abs(x - y) / Math.max(1e-12, Math.abs(y));
    worst = Math.max(worst, rel(r.strategy.value, b.mean), rel(r.strategy.valueMedian, b.median), rel(r.strategy.valueGeo, b.geo), Math.abs(r.strategy.pEndBtc - b.p), Math.abs(r.pHorizon - b.p));
    if (r.strategy.cycles !== b.n) worst = Infinity;
    if (b.p < 0.999) inactiveSeen = true;
  }
  ok('Buy Low: стоимость, медиана, геометрическое и риск совпадают с перебором', worst < 1e-12, `максимум отклонения ${worst.toExponential(2)} по ${bl.length} строкам`);
  ok('в проверке есть траектории без конвертации', inactiveSeen);

  const basis = 61000;
  const an = analyzeSellHigh({ rows: sh, basis, qty: 1, spot, history: hist, horizonDays: H, riskFree: rf });
  let worstS = 0;
  for (const r of an) {
    const b = brute(r, sameProduct(sh, r));
    const rel = (x, y) => Math.abs(x - y) / Math.max(1e-12, Math.abs(y));
    worstS = Math.max(
      worstS,
      Math.abs(r.pExitHorizon - b.p),
      rel(r.fullValue, b.mean / basis),
      rel(r.fullMedian, b.median / basis),
      rel(r.expExitDays, b.wait),
      b.gExit == null ? (r.profitAtExit == null ? 0 : Infinity) : rel(r.profitAtExit, (b.gExit * r.strike) / basis - 1),
    );
  }
  ok('Sell High: шанс выйти, ожидание, прибыль к выходу и матожидание совпадают с перебором', worstS < 1e-12, `максимум отклонения ${worstS.toExponential(2)} по ${an.length} строкам`);
  ok(
    'в проверке есть подписки на страйк «в деньгах» с обеих сторон, и их нет',
    itmSeen.BuyLow > 0 && itmSeen.SellHigh > 0,
    `Buy Low ${itmSeen.BuyLow}, Sell High ${itmSeen.SellHigh}`,
  );

  // Кэш траекторного слоя живёт на строке и не плодит записей в History.
  const before = hist.cache.size;
  for (let f = 0; f < 30; f++) {
    const rows = bl.map((r) => ({ ...r, path: undefined, pathKey: undefined, timing: { ...r.timing, tauDays: r.timing.tauDays - f * 1e-5 } }));
    computeStrategy({ rows, history: hist, spot: spot * (1 + f * 1e-5), horizonDays: H, riskFree: rf });
  }
  ok('траекторный слой не растит кэш History от кадра к кадру', hist.cache.size <= before + 1, `было ${before}, стало ${hist.cache.size}`);
}

section('Страйк «в деньгах» на момент подписки — подписки нет');
{
  // Одна траектория, числа считаются прямо здесь. Сеттлменты на днях 1, 3, 5:
  // после цикла без подписки (страйк за дальним краем) цена уходит за страйк, и
  // такой страйк Bybit уже не предлагает. Прежде движок давал ему ставку
  // ближнего края и тут же засчитывал конвертацию или продажу.
  const spot = 100;
  const rf = 0.04;
  const timing = { tauDays: 1, yieldDays: 1, cycleDays: 2, gapDays: 1, cycleKind: 'rolling' };
  const sched = settlementSchedule(timing, 5);
  const one = (ratio) => ({ ratio: Float64Array.from(ratio), width: 6, paths: 1, bars: 5, barDays: 1, independent: 1, series: 'D' });

  // Buy Low: лестница 97/98/99 под 10/50/200%; оферта — страйк 97.
  const bl = [97, 98, 99].map((K, j) => ({ productId: 'P', direction: 'BuyLow', strike: K, apy: [0.1, 0.5, 2.0][j], timing }));
  const lb = laddersFrom(bl, spot).get('P|BuyLow');
  // День 1 — 102 (страйк дальше края), день 3 — 96 (страйк выше цены), день 5 — 96.5.
  const [rb] = runProduct({ rows: [bl[0]], base: one([1, 1.02, 1, 0.96, 0.96, 0.965]), sched, ladder: lb, spot, horizonDays: 5, riskFree: rf });
  ok('Buy Low: страйк выше цены не подписывается — конвертации нет', rb.pHit === 0, `pHit ${rb.pHit}`);
  near('Buy Low: оба цикла без подписки лежат под альт. ставку', rb.value, (1 + 0.1 / 365) * (1 + (rf * 2) / 365) ** 2, 1e-15);
  ok('ставка лестницы для страйка выше цены — подписки нет', ladderRate(lb, 97 / 96) === -1 && ladderRate(lb, 1) === -1);
  near('ближе ближнего страйка, но вне денег — ставка ближнего края', ladderRate(lb, 0.995), 2.0, 0);

  // Sell High: лестница 101/102/103 под 200/50/10%; оферта — страйк 103.
  const sh = [101, 102, 103].map((K, j) => ({ productId: 'S', direction: 'SellHigh', strike: K, apy: [2.0, 0.5, 0.1][j], timing }));
  const ls = laddersFrom(sh, spot).get('S|SellHigh');
  // День 1 — 98 (страйк дальше края), день 3 — 104 (страйк ниже цены), день 5 — 103.5.
  const [rs] = runProduct({ rows: [sh[2]], base: one([1, 0.98, 1, 1.04, 1.04, 1.035]), sched, ladder: ls, spot, horizonDays: 5, riskFree: rf });
  ok('Sell High: страйк ниже цены не подписывается — продажи нет', rs.pHit === 0, `pHit ${rs.pHit}`);
  near('Sell High: монета без процента до конца горизонта', rs.wMean, (1 + 0.1 / 365) * 1.035 * spot, 1e-12);
  ok('ставка лестницы для страйка ниже цены — подписки нет', ladderRate(ls, 103 / 104) === -1 && ladderRate(ls, 1) === -1);
  near('выше ближнего страйка, но вне денег — ставка ближнего края', ladderRate(ls, 1.005), 2.0, 0);
}

// ────────────────────────────────────────────── 8d3. Расписание серий

section('Расписание сеттлментов: скользящие, недельные, месячные, квартальные');
{
  // Эталон дат — перебором дней календаря, без формул проверяемого кода.
  const lastFriday = (y, m) => {
    let best = null;
    for (let d = 1; d <= 31; d++) {
      const t = Date.UTC(y, m, d, 7, 59, 59);
      if (new Date(t).getUTCMonth() !== m) break;
      if (new Date(t).getUTCDay() === 5) best = t;
    }
    return best;
  };
  const mk = (subEnd, settle, duration) => ({
    subscribeStartAt: String(subEnd - MS_DAY),
    subscribeEndAt: String(subEnd),
    settlementTime: String(settle),
    expectReceiveAt: String(settle + 20 * 60_000),
    duration,
  });
  const now = Date.UTC(2026, 9, 28, 4, 42);
  const subEnd = Date.UTC(2026, 9, 28, 7, 59, 59);
  const at = (y, m, d) => Date.UTC(y, m, d, 7, 59, 59);

  const w = productTiming(mk(subEnd, at(2026, 10, 6), '9d'), now);
  ok('9d с сеттлментом в пятницу — недельная серия', w.cycleKind === 'weekly');
  near('цикл недельной серии — 7 суток', w.cycleDays, 7, 1e-9, ' сут');
  near('начисление следующего цикла — 6 суток', w.nextYieldDays, 6, 1e-9, ' сут');
  near('APR в цикле — по следующему циклу: APY·6/7', chainedApr(0.5, w.nextYieldDays, w.cycleDays), (0.5 * 6) / 7, 1e-15);
  const sw = settlementSchedule(w, 90);
  ok('за 90 дней у 9d двенадцать сеттлментов', sw.n === 12, `${sw.n}`);
  ok('все циклы недельной серии по 7 суток и 6 начисления', sw.cycle.slice(1).every((c) => Math.abs(c - 7) < 1e-9) && sw.accrual.slice(1).every((a) => Math.abs(a - 6) < 1e-9));

  const mo = productTiming(mk(subEnd, at(2026, 10, 27), '30d'), now);
  ok('30d в последнюю пятницу ноября — месячная серия', mo.cycleKind === 'monthly');
  near('следующий сеттлмент — последняя пятница декабря', mo.settle + mo.cycleDays * MS_DAY, lastFriday(2026, 11), 1e-3, ' мс');
  const smo = settlementSchedule(mo, 200);
  const wantMonths = [lastFriday(2026, 10), lastFriday(2026, 11), lastFriday(2027, 0), lastFriday(2027, 1), lastFriday(2027, 2), lastFriday(2027, 3), lastFriday(2027, 4)];
  const gotMonths = smo.days.map((d) => now + d * MS_DAY);
  ok(
    'месячная цепочка идёт по последним пятницам',
    gotMonths.every((t, k) => Math.abs(t - wantMonths[k]) < 1),
    gotMonths.map((t) => new Date(t).toISOString().slice(0, 10)).join(' '),
  );
  ok('начисление каждого цикла = цикл − 1 сутки', smo.accrual.slice(1).every((a, k) => Math.abs(a - (smo.cycle[k + 1] - 1)) < 1e-9));

  const q = productTiming(mk(subEnd, at(2026, 11, 25), '58d'), now);
  ok('58d в последнюю пятницу декабря — квартальная серия', q.cycleKind === 'quarterly');
  near('следующий сеттлмент — последняя пятница марта', q.settle + q.cycleDays * MS_DAY, lastFriday(2027, 2), 1e-3, ' мс');
  const q2 = productTiming(mk(subEnd, at(2027, 2, 26), '149d'), now);
  near('149d → последняя пятница июня', q2.settle + q2.cycleDays * MS_DAY, lastFriday(2027, 5), 1e-3, ' мс');

  // Короткий срок в последнюю пятницу квартала — не квартальный: срок решает.
  const shortQ = productTiming(mk(at(2026, 11, 18), at(2026, 11, 25), '7d'), at(2026, 11, 18) - 3600_000);
  ok('7d в последнюю пятницу квартала — недельная серия', shortQ.cycleKind === 'weekly');
  const mid = productTiming(mk(at(2026, 11, 1), at(2026, 11, 25), '24d'), at(2026, 11, 1) - 3600_000);
  ok('24d в последнюю пятницу декабря — месячная, не квартальная', mid.cycleKind === 'monthly');
  const roll = productTiming(mk(subEnd, at(2026, 9, 30), '2d'), now);
  ok('2d — скользящая серия', roll.cycleKind === 'rolling' && Math.abs(roll.cycleDays - 3) < 1e-9 && Math.abs(roll.nextYieldDays - 2) < 1e-9);
  const fivePlusNotFriday = productTiming(mk(subEnd, at(2026, 10, 3), '6d'), now);
  ok('срок больше 5 суток не в пятницу — как скользящая', fivePlusNotFriday.cycleKind === 'rolling');

  // Возврат к безубытку у недельной серии: первый цикл начисляет 9 суток,
  // следующие — по 6. Ставка та же, цена на месте.
  const rec = cyclesToRecover(101, 100, 0.2, 9, 9.2, 7, 400, 6);
  const i0 = (0.2 * 9) / 365;
  const i1 = (0.2 * 6) / 365;
  let c = 1;
  let g = 1 + i0;
  while (g < 101 / 100) {
    g *= 1 + i1;
    c++;
  }
  ok('циклы до безубытка: первый по сроку оферты, дальше по следующему начислению', rec.cycles === c, `${rec.cycles} против перебора ${c}`);
}

// ────────────────────────────────────────────── 8e. Отбор в блок «оптимальные»

section('Отбор карточек');
{
  const mk = (id, aprEff, pConv, volEdge) => ({
    productId: id,
    duration: '1d',
    strike: 1,
    aprEff,
    pConv,
    volEdge,
    pay: { edge: volEdge },
    moneyness: -0.01,
  });
  // Фронт из семи точек: доходность растёт вместе с риском.
  const rows = Array.from({ length: 7 }, (_, k) => mk(`p${k}`, 0.02 * (k + 1), 0.02 * (k + 1), -0.1 + 0.01 * (k === 2 ? 9 : k)));
  const best = pickBest({ rows, maxP: 0.5 });
  ok('карточек не больше лимита', best.length <= 6, `${best.length}`);
  ok('максимум доходности показан и подписан', best.some((r) => (r.bestTag ?? '').includes('максимум доходности') && r.aprEff === 0.14));
  // Преимущество здесь отрицательно у всех, и ярлык обязан это сказать.
  ok('ближе всех к окупаемости показана и подписана', best.some((r) => (r.bestTag ?? '').includes('ближе всех к окупаемости') && r.productId === 'p2'));
  ok('ярлык «наибольшее преимущество» при убытке не ставится', !best.some((r) => (r.bestTag ?? '').includes('наибольшее преимущество')));
  const rich = rows.map((r) => ({ ...r, pay: { edge: r.pay.edge + 0.2 } }));
  const bestRich = pickBest({ rows: rich, maxP: 0.5 });
  ok('при выгоде — «наибольшее преимущество»', bestRich.some((r) => (r.bestTag ?? '').includes('наибольшее преимущество') && r.productId === 'p2'));
  // Главное: блок больше не состоит из одного края фронта.
  const span = Math.max(...best.map((r) => r.pConv)) - Math.min(...best.map((r) => r.pConv));
  const full = Math.max(...rows.map((r) => r.pConv)) - Math.min(...rows.map((r) => r.pConv));
  ok('срез покрывает размах фронта, а не его край', span >= full * 0.9, `${(span * 100).toFixed(1)} из ${(full * 100).toFixed(1)} п.п.`);
  ok('карточки упорядочены от осторожных к доходным', best.every((r, k) => k === 0 || r.pConv >= best[k - 1].pConv));
}

// ────────────────────────────────────────────── 8e2. Сценарный слой

section('Срочная структура волатильности и сценарные траектории');
{
  // Кривая с техническим провалом: на 0.2 года накопленная дисперсия ниже, чем
  // на 0.1. Такого не бывает — форвардная дисперсия была бы отрицательной.
  const fake = {
    expiries: [
      { T: 0.1, smile: [{ x: -0.1, iv: 0.5 }, { x: 0.1, iv: 0.5 }] },
      { T: 0.2, smile: [{ x: -0.1, iv: 0.2 }, { x: 0.1, iv: 0.2 }] },
      { T: 0.5, smile: [{ x: -0.1, iv: 0.4 }, { x: 0.1, iv: 0.4 }] },
    ],
  };
  const curve = atmVarianceCurve(fake);
  ok('провал монотонности найден и починен', curve.repaired === 1, `починено ${curve.repaired}`);
  near('дисперсия на первой экспирации', curve.points[0].w, 0.25 * 0.1, 1e-15);
  near('провал подтянут до предыдущего уровня', curve.points[1].w, 0.25 * 0.1, 1e-15);
  ok('после починки кривая не убывает', curve.points.every((p, k) => k === 0 || p.w >= curve.points[k - 1].w - 1e-15));
  ok('форвардная волатильность неотрицательна на почищенном участке', forwardVol(curve, 0.1, 0.2) === 0);
  near('форвардная волатильность участка', forwardVol(curve, 0.2, 0.5), Math.sqrt((0.08 - 0.025) / 0.3), 1e-12);
  near('накопленная дисперсия линейна внутри участка', totalVariance(curve, 0.35), 0.025 + 0.5 * (0.08 - 0.025), 1e-12);

  // Ряд со случайным блужданием: детерминированный генератор ради повторяемости.
  let seed = 12345;
  const rnd = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff - 0.5);
  const step = MS_DAY;
  const series = [];
  let px = 60000;
  for (let k = 0; k < 900; k++) {
    px *= Math.exp(0.0004 + 0.03 * rnd());
    series.push([k * step, px]);
  }
  const hist = new History({ D: { stepMs: step, series } });
  const H = 90;

  // Для проверки накопленной изменчивости нужна кривая БЕЗ починенных участков:
  // на плоском участке рынок как бы обещает ноль дополнительной дисперсии, а
  // ноль на десятках дней BTC физически невозможен, поэтому такой участок
  // намеренно остаётся историческим — и равенство с кривой там не выполняется.
  const clean = atmVarianceCurve({
    expiries: [
      { T: 0.1, smile: [{ x: -0.1, iv: 0.4 }, { x: 0.1, iv: 0.4 }] },
      { T: 0.3, smile: [{ x: -0.1, iv: 0.45 }, { x: 0.1, iv: 0.45 }] },
      { T: 0.6, smile: [{ x: -0.1, iv: 0.5 }, { x: 0.1, iv: 0.5 }] },
    ],
  });
  ok('чистая кривая не требует починки', clean.repaired === 0);

  hist.useScenario({ cagr: 0.11, curve: clean, id: 'clean' });
  const sp = hist.scenarioPaths(H);
  ok('сценарные траектории построены', sp != null && sp.paths > 100, `${sp?.paths} траекторий`);

  // Геометрическое среднее конечных значений обязано в точности равняться цели.
  let accLog = 0;
  for (let p = 0; p < sp.paths; p++) accLog += Math.log(sp.ratio[p * sp.width + sp.bars]);
  const geo = Math.exp(accLog / sp.paths) ** (365 / H) - 1;
  near('геометрический рост траекторий равен заданному CAGR', geo, 0.11, 1e-9);

  // Разброс по траекториям накопленного логарифма на каждый день обязан
  // совпасть с рыночной кривой w(t). Считается прямо по матрице цен: дисперсия
  // ln(S_j/S_0) по траекториям, без множителей модели.
  const spread = (s, crv) => {
    let worst = 0;
    let at = 0;
    for (let j = 1; j <= s.bars; j++) {
      let m = 0;
      for (let p = 0; p < s.paths; p++) m += Math.log(s.ratio[p * s.width + j]);
      m /= s.paths;
      let v = 0;
      for (let p = 0; p < s.paths; p++) v += (Math.log(s.ratio[p * s.width + j]) - m) ** 2;
      v /= s.paths;
      const dev = Math.abs(v / totalVariance(crv, (j * s.barDays) / 365) - 1);
      if (dev > worst) {
        worst = dev;
        at = j;
      }
    }
    return { worst, at };
  };
  const sv = spread(sp, clean);
  ok('разброс траекторий на каждый день равен рыночной w(t)', sv.worst < 1e-9, `максимум |Var/w − 1| ${sv.worst.toExponential(2)} (день ${sv.at})`);

  // Ряд с трендами: приращения автокоррелированы, и разброс за горизонт шире
  // суммы дневных. Подбор по дневным движениям давал здесь траектории шире
  // рынка; подбор по накопленному разбросу — ровно рынок.
  {
    let s2 = 4242;
    const rnd2 = () => ((s2 = (s2 * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff - 0.5);
    const trend = [];
    let px2 = 60000;
    let mom = 0;
    for (let k = 0; k < 900; k++) {
      mom = 0.9 * mom + 0.01 * rnd2();
      px2 *= Math.exp(mom + 0.02 * rnd2());
      trend.push([k * step, px2]);
    }
    const ht = new History({ D: { stepMs: step, series: trend } });
    ht.useScenario({ cagr: 0.11, curve: clean, id: 'trend' });
    const st = spread(ht.scenarioPaths(H), clean);
    ok('на ряду с трендами разброс тоже равен рыночному', st.worst < 1e-9, `максимум |Var/w − 1| ${st.worst.toExponential(2)} (день ${st.at})`);
  }

  // Кривая с починенным (плоским) участком: разброс следует за ней и на
  // плоском участке не растёт — рынок не обещает там новой дисперсии.
  hist.useScenario({ cagr: 0.11, curve, id: 'repaired' });
  const sr = spread(hist.scenarioPaths(H), curve);
  ok('на починенной кривой разброс тоже равен рыночному', sr.worst < 1e-9, `максимум |Var/w − 1| ${sr.worst.toExponential(2)} (день ${sr.at})`);
  hist.useScenario({ cagr: 0.11, curve: clean, id: 'clean' });

  // Все оферты обязаны считаться на ОДНОМ наборе траекторий.
  const a = hist.pathSeries(1.5, 2, H);
  const b = hist.pathSeries(26.5, 27, H);
  ok('разные оферты берут одинаковое число траекторий', a.paths === b.paths, `${a.paths} и ${b.paths}`);
  let sameTerminal = true;
  for (let p = 0; p < a.paths; p += 37) if (Math.abs(a.terminal[p] - b.terminal[p]) > 1e-15) sameTerminal = false;
  ok('и одинаковые конечные цены: набор траекторий общий', sameTerminal);
  ok('контрольные точки при этом свои у каждой', a.cycles !== b.cycles, `${a.cycles} против ${b.cycles}`);

  // Смена сценария обязана сбрасывать кэш.
  const before = sp.ratio[sp.bars];
  hist.useScenario({ cagr: 0.4, curve: clean, id: 'clean' });
  const sp2 = hist.scenarioPaths(H);
  ok('смена сценария меняет траектории', Math.abs(sp2.ratio[sp2.bars] - before) > 1e-9);
  hist.useScenario({ cagr: 0.11, curve: clean, id: 'clean' });
  near('возврат к прежнему сценарию воспроизводит траектории', hist.scenarioPaths(H).ratio[sp.bars], before, 1e-15);

  // Без сценария ряд обязан остаться ровно тем, что пришло с биржи.
  const raw = new History({ D: { stepMs: step, series } });
  const rp = raw.scenarioPaths(H);
  near('без сценария траектория повторяет исходный ряд', rp.ratio[rp.width + 10], series[10 + 1][1] / series[1][1], 1e-12);

  // Рост центральной линии выборки считается геометрически и БЕЗ горизонта.
  const auto = sampleCagr(raw);
  ok('рост выборки посчитан', Number.isFinite(auto), `${(auto * 100).toFixed(2)}% годовых`);

  // Главное свойство новой оценки: она не зависит от горизонта. Прежняя версия
  // усредняла по окнам длиной H и на одном и том же ряду давала 8% при H=180 и
  // 29% при H=500, из-за чего переключение горизонта меняло предпосылку о рынке.
  ok(
    'оценка роста не принимает горизонт вовсе',
    sampleCagr.length === 1,
    `аргументов у функции: ${sampleCagr.length}`,
  );

  // И сходится с тем, что даёт сам траекторный слой без сценария: там дрейф —
  // это среднее логарифмического прироста того же ряда. Раньше «авто» и «без
  // сценария» были двумя разными мирами.
  const drift = Math.log(series[series.length - 1][1] / series[0][1]) / (series.length - 1);
  near('рост выборки равен росту от края до края', Math.log(1 + auto) / 365, drift, 1e-12);
}

// ────────────────────────────────────────────── 8e3. Кэш и вырожденный ввод

section('Кэш не растёт, вырожденный ввод не выдаётся за ответ');
{
  // Регрессия, которую прежние тесты поймать не могли: они считали один кадр,
  // а течь проявляется только на череде кадров с непрерывно меняющимися
  // временем до сеттлмента и спотом. Замер до починки: 8059 записей за 60
  // кадров и девять гигабайт за час работы вкладки.
  const step = MS_DAY;
  let seed = 999;
  const rnd = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff - 0.5);
  const series = [];
  let px = 60000;
  for (let k = 0; k < 700; k++) {
    px *= Math.exp(0.0003 + 0.02 * rnd());
    series.push([k * step, px]);
  }
  const hist = new History({ D: { stepMs: step, series } });
  const curve = atmVarianceCurve({
    expiries: [
      { T: 0.1, smile: [{ x: -0.1, iv: 0.4 }, { x: 0.1, iv: 0.4 }] },
      { T: 0.5, smile: [{ x: -0.1, iv: 0.5 }, { x: 0.1, iv: 0.5 }] },
    ],
  });
  hist.useScenario({ cagr: 0.1, curve, id: 'cache' });

  const H = 90;
  // Сорок кадров: τ убывает посекундно, как в проде.
  for (let f = 0; f < 40; f++) {
    const tau = 5.4 - f * 0.00002;
    hist.pathSeries(tau, 6, H);
    hist.pathExtremes(tau, 6, H);
    hist.scaled(5.4, 0.4 + f * 1e-6, 0.0147, 1.001 + f * 1e-7);
  }
  ok(
    'кэш не растёт от кадра к кадру',
    hist.cache.size < 20,
    `записей ${hist.cache.size} после 40 кадров — ключи привязаны к барам, а не к суткам`,
  );
  const heavy = [...hist.cache.keys()].filter((k) => k.startsWith('paths:') || k.startsWith('sorted:'));
  ok('тяжёлых сеток ровно по одной на конфигурацию', heavy.length <= 2, `${heavy.join(', ')}`);
  ok('нормированные серии не кэшируются вовсе', ![...hist.cache.keys()].some((k) => k.startsWith('scaled:')));

  // Вырожденная поверхность обязана отдаваться как отсутствие данных.
  ok('пустая поверхность → null, а не нулевая волатильность', atmVarianceCurve({ expiries: [] }) === null);
  ok(
    'одной экспирации мало для кривой',
    atmVarianceCurve({ expiries: [{ T: 0.1, smile: [{ x: 0, iv: 0.4 }] }] }) === null,
  );
  {
    // Без кривой участок остаётся историческим, а не нулевым: риск не обнуляется.
    const h2 = new History({ D: { stepMs: step, series } });
    h2.useScenario({ cagr: 0.1, curve: null, id: 'nocurve' });
    const sp = h2.scenarioPaths(H);
    const t = [];
    for (let p = 0; p < sp.paths; p++) t.push(sp.ratio[p * sp.width + sp.bars]);
    ok('без кривой траектории всё равно расходятся', Math.max(...t) - Math.min(...t) > 0.05, `размах ${(Math.max(...t) - Math.min(...t)).toFixed(3)}`);
  }

  // Невозможный сценарий роста не должен рождать нечисла.
  for (const bad of [-1, -1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
    const h3 = new History({ D: { stepMs: step, series } });
    h3.useScenario({ cagr: bad, curve, id: `bad${bad}` });
    const sp = h3.scenarioPaths(H);
    const finite = sp && [...sp.ratio.slice(0, 500)].every(Number.isFinite);
    ok(`рост ${bad} не рождает нечисел`, finite === true);
  }
}

// ────────────────────────────────────────────── 8f. Свежесть котировок

section('Свежесть котировок');
{
  const now = Date.UTC(2026, 6, 31, 12, 0);
  const product = {
    productId: '1',
    duration: '1d',
    status: 'Available',
    isVipProduct: false,
    subscribeStartAt: String(now - 3600_000),
    subscribeEndAt: String(now + 6 * 3600_000),
    settlementTime: String(now + 30 * 3600_000),
    expectReceiveAt: String(now + 30 * 3600_000 + 20 * 60_000),
  };
  const level = (strike, apyE8, expiredAt) => ({ selectPrice: String(strike), apyE8: String(apyE8), maxInvestmentAmount: '1000000', expiredAt: String(expiredAt) });
  // Минимальная поверхность волатильности: без неё у строк нет вероятности, и
  // фронт оказался бы пуст по причине, не имеющей отношения к свежести.
  const tickers = [];
  for (const [d, m, y] of [
    [2, 7, 26],
    [10, 7, 26],
  ]) {
    for (const K of [55000, 58000, 61000, 64000, 67000]) {
      tickers.push({
        symbol: `BTC-${d}AUG${y}-${K}-P-USDT`,
        markIv: '0.45',
        underlyingPrice: '61100',
        indexPrice: '61000',
      });
    }
  }
  const surface = buildSurface(tickers, now);
  const quotes = new Map([
    [
      '1',
      {
        productId: '1',
        buyLowPrice: [
          level(60000, 40e8, now + 30_000), // живая, ставка выше
          level(58000, 10e8, now + 30_000), // живая, осторожная
          level(62000, 90e8, now - 5_000), // ПРОТУХШАЯ и самая заманчивая
        ],
        sellHighPrice: [],
      },
    ],
  ]);
  const rows = buildRows({
    products: [product],
    quotes,
    direction: 'BuyLow',
    now,
    spot: 61000,
    surface,
    history: null,
    riskFree: 0.02,
    amount: 1000,
    vip: false,
    measure: 'rn',
  });
  ok('строки построены', rows.length === 3, `${rows.length}`);
  ok('вероятность посчитана по синтетической поверхности', rows.every((r) => Number.isFinite(r.pConv)));
  const stale = rows.filter((r) => r.quoteStale);
  ok('протухшая котировка помечена', stale.length === 1 && stale[0].strike === 62000);
  ok('счётчик протухших приложен к набору', rows.staleCount === 1, `${rows.staleCount}`);
  ok('протухшая строка не попадает на фронт Парето', stale[0].pareto === false);
  ok('живые строки на фронт попадают', rows.filter((r) => r.pareto).length > 0);

  // Самая доходная оферта здесь протухшая: она обязана быть исключена из
  // рекомендаций, иначе панель советует цену, которой больше нет.
  const best = pickBest({ rows, maxP: 0.99 });
  ok('протухшая оферта не попадает в карточки', !best.some((r) => r.quoteStale), `карточек ${best.length}`);
  ok('карточки не пусты, пока есть живые оферты', best.length > 0);
  const anchors = pickAnchors(rows);
  ok(
    'протухшая оферта не становится якорем',
    Object.values(anchors).every((a) => !a || !a.row.quoteStale),
  );

  // Когда протухло всё, рекомендаций не остаётся вовсе — это и есть пауза.
  const allStale = buildRows({
    products: [product],
    quotes: new Map([['1', { productId: '1', buyLowPrice: [level(60000, 40e8, now - 1)], sellHighPrice: [] }]]),
    direction: 'BuyLow',
    now,
    spot: 61000,
    surface,
    history: null,
    riskFree: 0.02,
    amount: 1000,
    vip: false,
    measure: 'rn',
  });
  ok('при полностью устаревшем снимке фронт пуст', allStale.every((r) => !r.pareto));
  ok('и карточек нет', pickBest({ rows: allStale, maxP: 0.99 }).length === 0);
  ok('счётчик показывает, что устарело всё', allStale.staleCount === allStale.length);

  // Отсутствие поля не наказываем: у уровня без expiredAt котировка живая.
  const noField = buildRows({
    products: [product],
    quotes: new Map([['1', { productId: '1', buyLowPrice: [{ selectPrice: '60000', apyE8: '4000000000', maxInvestmentAmount: '1' }], sellHighPrice: [] }]]),
    direction: 'BuyLow',
    now,
    spot: 61000,
    surface,
    history: null,
    riskFree: 0.02,
    amount: 1000,
    vip: false,
    measure: 'rn',
  });
  ok('уровень без срока истечения считается живым', noField.every((r) => !r.quoteStale));

  // Устаревший снимок опционов — та же порча, что истёкшая котировка.
  const liveQuotes = new Map([['1', { productId: '1', buyLowPrice: [level(60000, 40e8, now + 600_000), level(58000, 10e8, now + 600_000)], sellHighPrice: [] }]]);
  const args = { products: [product], quotes: liveQuotes, direction: 'BuyLow', spot: 61000, history: null, riskFree: 0.02, amount: 1000, vip: false, measure: 'rn' };
  const fresh2 = buildRows({ ...args, now: now + 170_000, surface });
  ok('снимок опционов младше трёх минут годен', fresh2.every((r) => !r.optionsStale) && fresh2.some((r) => r.pareto));
  const old = buildRows({ ...args, now: now + 181_000, surface });
  ok('снимок старше трёх минут помечает все строки', old.length === 2 && old.every((r) => r.optionsStale) && old.optionsStale === true);
  ok('и выводит их из фронта', old.every((r) => !r.pareto));
  ok('и из карточек', pickBest({ rows: old, maxP: 0.99 }).length === 0);
  ok('и из якорей', Object.values(pickAnchors(old)).every((a) => !a));
  ok('счётчик котировок при этом не трогается', old.staleCount === 0);
  const none = buildRows({ ...args, now, surface: null });
  ok('без снимка опционов рекомендаций нет', none.every((r) => r.optionsStale && !r.pareto));
}

// ────────────────────────────────────────────── 8g. Форвард от индекса снимка

section('Форвард следует за живым спотом');
{
  const t0 = Date.UTC(2026, 6, 31, 8, 0);
  const expiry = Date.UTC(2026, 7, 10, 8, 0);
  const tickers = [55000, 60000, 65000].map((K) => ({
    symbol: `BTC-10AUG26-${K}-P-USDT`,
    markIv: '0.4',
    underlyingPrice: '61500',
    indexPrice: '61000',
  }));
  const surface = buildSurface(tickers, t0);
  ok('момент снимка сохранён', surface.builtAt === t0);
  const T0 = (expiry - t0) / MS_DAY / 365;
  // Ожидание выписано руками: на экспирации форвард = живой спот × (F/индекс) снимка.
  near('на экспирации при том же споте — форвард снимка', forwardAt(surface, 61000, T0), 61500, 1e-6);
  near('спот +0.3% двигает форвард на те же +0.3%', forwardAt(surface, 61000 * 1.003, T0), 61500 * 1.003, 1e-6);
  // Половина срока: та же ставка базиса, половина её вклада.
  near('на половине срока — половина базиса', forwardAt(surface, 61183, T0 / 2), 61183 * Math.sqrt(61500 / 61000), 1e-6);
  // Без индекса — прежнее поведение: базис от переданного спота.
  const noIndex = { ...surface, index: null };
  near('без индекса базис считается от спота', forwardAt(noIndex, 61183, T0), 61500, 1e-6);

  // Время до экспирации считается от текущего момента, а не от загрузки.
  const later = surfaceAt(surface, t0 + 2 * MS_DAY);
  near('срок экспирации пересчитан от текущего момента', later.expiries[0].T, (expiry - t0 - 2 * MS_DAY) / MS_DAY / 365, 1e-15);
  ok('исходный снимок не изменён', surface.expiries[0].T === T0);
  ok('прошедшая экспирация отброшена', surfaceAt(surface, expiry + 1).expiries.length === 0);
}

// ────────────────────────────────────────────── 8g2. Альтернативная ставка — точка фронта

section('Альтернативная ставка — точка фронта при нулевом риске');
{
  const snap = JSON.parse(gunzipSync(readFileSync(new URL('../docs/snapshot.json.gz', import.meta.url))).toString());
  const surface = buildSurface(snap.options, snap.now);
  const history = new History(snap.klines);
  // Высокая альтернативная ставка, чтобы на срезе нашлись оферты ниже неё.
  const rf = 0.08;
  const rows = buildRows({
    products: snap.products, quotes: new Map(Object.entries(snap.quotes)), direction: 'BuyLow', now: snap.now, spot: snap.spot,
    surface, history, riskFree: rf, riskFreeBtc: snap.riskFreeBtc, amount: 1000, vip: true, measure: 'max', horizonDays: 90,
  });
  const below = rows.filter((r) => r.aprEff < rf);
  ok('на срезе есть оферты ниже альт. ставки', below.length > 5, `${below.length} из ${rows.length}`);
  ok('они не на фронте', below.every((r) => !r.pareto));
  ok('и не в карточках', pickBest({ rows, maxP: 1 }).every((r) => r.aprEff >= rf));
  // Перебор: фронт = недоминируемые среди живых строк вместе с точкой «USDT»
  // (P = 0, APR = альт. ставка); саму точку из ответа выкидываем.
  const usdt = { aprEff: rf, pConv: 0, belowRiskFree: false };
  const pool = [usdt, ...rows.filter((r) => Number.isFinite(r.aprEff) && Number.isFinite(r.pConv) && !r.belowRiskFree)];
  const dom = (a) => pool.some((b) => b !== a && b.aprEff >= a.aprEff && b.pConv <= a.pConv && (b.aprEff > a.aprEff || b.pConv < a.pConv));
  const brute = pool.filter((r) => r !== usdt && !dom(r));
  ok('фронт совпадает с перебором вместе с точкой USDT', brute.length === rows.filter((r) => r.pareto).length && brute.every((r) => r.pareto), `перебор ${brute.length}`);

  // Стратегия: строки дешевле USDT за горизонт (в геометрическом эквиваленте)
  // не на фронте; «минимум риска» не хуже USDT.
  // Ставка пониже, чтобы фронт стратегии не был пуст, но часть строк ушла под неё.
  const H = 90;
  const rfS = 0.005;
  const res = computeStrategy({ rows, history, spot: snap.spot, horizonDays: H, riskFree: rfS });
  const usdtGeo = (1 + (rfS * H) / 365) ** (365 / H) - 1;
  near('база USDT — геометрический эквивалент альт. ставки за горизонт', res.usdtGeo, usdtGeo, 1e-15);
  ok('на фронте стратегии нет строк дешевле USDT', res.rows.length > 0 && res.rows.every((r) => r.stratGeo >= usdtGeo), `фронт ${res.rows.length}`);
  ok('такие строки на срезе есть и помечены', rows.some((r) => r.stratBelowUsdt) && rows.filter((r) => r.stratBelowUsdt).every((r) => r.stratGeo < usdtGeo));
  const cards = pickStrategyCards(res.rows);
  const safest = cards.find((r) => (r.bestTag ?? '').includes('минимум риска'));
  ok('«минимум риска» не хуже USDT', safest && safest.stratGeo >= usdtGeo, safest ? `${safest.duration} ${safest.strike}: ${(safest.stratGeo * 100).toFixed(2)}%` : 'фронт пуст');
  // Склейка ярлыков: одна строка — два ответа.
  const one = [{ productId: 'a', stratRisk: 0.1, stratGeo: 0.2, pay: { edge: -0.01 } }];
  const c1 = pickStrategyCards(one);
  ok('ярлыки стратегии склеиваются', c1.length === 1 && c1[0].bestTag.includes('минимум риска') && c1[0].bestTag.includes('максимум стоимости') && c1[0].bestTag.includes('ближе всех к окупаемости'), c1[0]?.bestTag);
}

section('Отбор за горизонт: оферты, которые не рассчитаются внутри него');
{
  const snap = JSON.parse(gunzipSync(readFileSync(new URL('../docs/snapshot.json.gz', import.meta.url))).toString());
  const quotes = new Map(Object.entries(snap.quotes));
  for (const q of quotes.values()) for (const l of [...(q.buyLowPrice || []), ...(q.sellHighPrice || [])]) l.expiredAt = String(snap.now + 3_600_000);
  const surface = buildSurface(snap.options, snap.now);
  const history = new History(snap.klines);
  const H = 90;
  const rf = 0.04;
  const common = { products: snap.products, quotes, now: snap.now, spot: snap.spot, surface, history, riskFree: rf, riskFreeBtc: snap.riskFreeBtc, vip: false, measure: 'max', horizonDays: H };
  // Определение, а не поле модели: первый сеттлмент наступает внутри горизонта.
  const settles = (r) => r.timing.tauDays <= H;

  const buy = buildRows({ ...common, direction: 'BuyLow', amount: 1000 });
  ok('на срезе есть оферты с первым сеттлментом за горизонтом', buy.some((r) => !settles(r)) && buy.some(settles));
  ok(
    'Buy Low: риск за горизонт — число у рассчитывающихся, у остальных числа нет',
    buy.every((r) => (settles(r) ? Number.isFinite(r.pHorizon) : r.pHorizon == null)),
    `без числа ${buy.filter((r) => r.pHorizon == null).length} из ${buy.length}`,
  );

  const sell = buildRows({ ...common, direction: 'SellHigh', amount: 1 });
  const an = (basis) => analyzeSellHigh({ rows: sell, basis, qty: 1, spot: snap.spot, history, measure: 'max', horizonDays: H, riskFree: rf });

  // Себестоимость выше любого страйка: режим ожидания. Перебор фронта ожидания
  // по (ставка ↑, риск продажи за горизонт ↓) — только среди рассчитывающихся.
  const deep = an(120000);
  const w = pickBestSell({ rows: deep });
  ok('Sell High: шанс за горизонт — число у рассчитывающихся, у остальных числа нет', deep.every((r) => (settles(r) ? Number.isFinite(r.pExitHorizon) : r.pExitHorizon == null)));
  ok('ожидание: все карточки рассчитаются за горизонт', w.mode === 'wait' && w.rows.length > 0 && w.rows.every(settles), w.rows.map((r) => r.duration).join(' '));
  const pool = deep.filter((r) => settles(r) && Number.isFinite(r.aprEff));
  const dom = (a) => pool.some((b) => b !== a && b.aprEff >= a.aprEff && b.pExitHorizon <= a.pExitHorizon && (b.aprEff > a.aprEff || b.pExitHorizon < a.pExitHorizon));
  const front = pool.filter((r) => !dom(r));
  ok('фронт ожидания совпадает с перебором', front.length === deep.filter((r) => r.waitPareto).length && front.every((r) => r.waitPareto), `перебор ${front.length}`);
  const safest = front.reduce((a, b) => (b.pExitHorizon < a.pExitHorizon ? b : a));
  const tagged = w.rows.find((r) => (r.bestTag ?? '').includes('минимум риска'));
  ok('«минимум риска» — перебором среди рассчитывающихся за горизонт', tagged === safest, `${safest.duration} ${safest.strike}: ${(safest.pExitHorizon * 100).toFixed(1)}%`);

  // Безубыточные есть, но все — за горизонтом: режим ожидания с карточками, а
  // не пустой режим выхода.
  const mid = an(80000);
  const prof = mid.filter((r) => r.profitable);
  ok('на срезе безубыточны только оферты за горизонтом', prof.length > 0 && prof.every((r) => !settles(r)), `${prof.length}: ${[...new Set(prof.map((r) => r.duration))].join(' ')}`);
  const m = pickBestSell({ rows: mid });
  ok('безубыточные не успевают за горизонт — режим ожидания с карточками', m.mode === 'wait' && m.rows.length > 0 && m.rows.every(settles), `${m.mode}, карточек ${m.rows.length}`);

  // Безубыточный выход внутри горизонта есть — режим выхода, карточки с шансом выйти.
  const near = an(snap.spot * 1.03);
  const e = pickBestSell({ rows: near });
  ok('безубыточный выход за горизонт есть — режим выхода с карточками', e.mode === 'exit' && e.rows.length > 0 && e.rows.every((r) => settles(r) && r.pExitHorizon > 0), `карточек ${e.rows.length}`);
}

section('Фильтр сроков: фронт подписки среди оставшихся строк');
{
  const snap = JSON.parse(gunzipSync(readFileSync(new URL('../docs/snapshot.json.gz', import.meta.url))).toString());
  const quotes = new Map(Object.entries(snap.quotes));
  for (const q of quotes.values()) for (const l of [...(q.buyLowPrice || []), ...(q.sellHighPrice || [])]) l.expiredAt = String(snap.now + 3_600_000);
  const fs = createFrameState();
  const inp = {
    products: snap.products, quotes, now: snap.now, spot: snap.spot, surface: buildSurface(snap.options, snap.now), optionsAt: snap.now,
    history: new History(snap.klines), riskFree: 0.04, riskFreeBtc: snap.riskFreeBtc, stats: null, basis: null,
    ui: { vip: false, amount: 1000, maxP: 0.3, measure: 'max', mode: 'single', horizon: '90', cagr: '', terms: ['s:2026-08-28'], convQty: '' },
  };
  let f = computeFrame(fs, inp);
  while (fs.job) runPathSlice(fs, 1e9);
  f = computeFrame(fs, inp);
  ok('после фильтра остались строки одного срока', f.ready && f.buy.length > 5 && f.buy.every((r) => r.duration === '26d'), `${f.buy.length}`);
  // Перебор: недоминируемые по (APR ↑, P ↓) среди живых строк не ниже альт. ставки.
  const pool = f.buy.filter((r) => !r.quoteStale && !r.optionsStale && !r.belowAlt && Number.isFinite(r.aprEff) && Number.isFinite(r.pConv));
  const dom = (a) => pool.some((b) => b !== a && b.aprEff >= a.aprEff && b.pConv <= a.pConv && (b.aprEff > a.aprEff || b.pConv < a.pConv));
  const brute = pool.filter((r) => !dom(r));
  ok(
    'фронт подписки пересчитан среди отфильтрованных — совпадает с перебором',
    brute.length > 1 && brute.length === f.buy.filter((r) => r.pareto).length && brute.every((r) => r.pareto),
    `перебор ${brute.length}, помечено ${f.buy.filter((r) => r.pareto).length}`,
  );
  ok('таблица фронта не пуста и равна перебору', f.frontier.length === brute.length, `${f.frontier.length}`);
}

// ────────────────────────────────────────────── 8h. Кадр панели и кэш траекторного слоя

section('Кадр панели: траекторный слой не каждый кадр');
{
  const snap = JSON.parse(gunzipSync(readFileSync(new URL('../docs/snapshot.json.gz', import.meta.url))).toString());
  const quotes = new Map(Object.entries(snap.quotes));
  // Котировки живут, пока идут кадры.
  for (const q of quotes.values()) for (const l of [...(q.buyLowPrice || []), ...(q.sellHighPrice || [])]) l.expiredAt = String(snap.now + 3_600_000);
  const surface = buildSurface(snap.options, snap.now);
  const history = new History(snap.klines);
  const ui = { vip: true, amount: 1000, maxP: 0.15, measure: 'max', mode: 'strategy', horizon: '90', cagr: '', terms: [], convQty: '0.1' };
  const inputAt = (t, extra = {}) => ({
    products: snap.products,
    quotes,
    now: t,
    spot: snap.spot,
    surface,
    optionsAt: snap.now,
    history,
    riskFree: 0.04,
    riskFreeBtc: snap.riskFreeBtc,
    stats: null,
    ui,
    basis: snap.spot * 1.03,
    ...extra,
  });
  const fs = createFrameState();
  const drain = () => {
    let n = 0;
    while (fs.job) {
      runPathSlice(fs, 1e9);
      n++;
    }
    return n;
  };

  const first = computeFrame(fs, inputAt(snap.now));
  ok('первый кадр не готов, пока слой не посчитан', first.ready === false && fs.job != null);
  drain();
  const t1 = snap.now + 1000;
  const f1 = computeFrame(fs, inputAt(t1));
  ok('после фоновой задачи кадр готов', f1.ready === true && fs.job?.kind !== 'paths');
  // Следом сама ставится задача «при каком росте BTC лучше» — для показанных строк.
  drain();

  // Эталон: те же строки, но траекторный слой посчитан напрямую, без кэша.
  // Кэш построен по строкам момента snap.now, эталон — по ним же.
  const direct = buildRows({
    products: snap.products, quotes, direction: 'BuyLow', now: snap.now, spot: snap.spot, surface, history,
    riskFree: 0.04, riskFreeBtc: snap.riskFreeBtc, amount: 1000, vip: true, measure: 'max', horizonDays: 90,
  });
  computeStrategy({ rows: direct, history, spot: snap.spot, horizonDays: 90, riskFree: 0.04 });
  let diff = 0;
  let compared = 0;
  for (const r of f1.buy) {
    const d = direct.find((x) => x.productId === r.productId && x.strike === r.strike);
    if (!d?.strategy || !r.strategy) continue;
    compared++;
    diff = Math.max(diff, Math.abs(d.strategy.value - r.strategy.value), Math.abs(d.pHorizon - r.pHorizon), Math.abs(d.strategy.valueGeo - r.strategy.valueGeo));
  }
  ok('слой из кэша совпадает с прямым расчётом на тех же входах', compared > 50 && diff < 1e-12, `строк ${compared}, расхождение ${diff.toExponential(2)}`);

  // Секунды идут — слой не пересчитывается, пока не прошло 10 с.
  let jobs = fs.stats.jobs;
  for (let k = 2; k < 9; k++) computeFrame(fs, inputAt(snap.now + k * 1000, { spot: snap.spot * (1 + k * 1e-4) }));
  ok('в пределах 10 с слой не пересчитывается', fs.stats.jobs === jobs && !fs.job);
  computeFrame(fs, inputAt(snap.now + PATH_REFRESH_MS + 1000));
  ok('через 10 с ставится фоновый пересчёт', fs.stats.jobs === jobs + 1 && fs.job != null);
  const fWhile = computeFrame(fs, inputAt(snap.now + PATH_REFRESH_MS + 2000));
  ok('пока он идёт, кадр показывает прошлый результат', fWhile.ready === true && fWhile.buy.some((r) => r.strategy));
  drain();

  // Смена горизонта — входа, от которого слой зависит целиком: прошлый
  // результат не годится, кадр не готов до конца задачи.
  ui.horizon = '180';
  const fH = computeFrame(fs, inputAt(snap.now + 13_000));
  ok('смена горизонта: кадр не готов, ставится пересчёт', fH.ready === false && fs.job != null);
  const slices = drain();
  const fH2 = computeFrame(fs, inputAt(snap.now + 13_500));
  ok('после пересчёта слой — на новом горизонте', fH2.ready && fH2.buy.some((r) => r.strategy && r.horizonInfo?.cycles > 0) && fH2.strategy?.horizonDays === 180, `кусков ${slices}`);
  ui.horizon = '90';
  computeFrame(fs, inputAt(snap.now + 14_000));
  drain();

  // Новый страйк в лестнице досчитывается сразу, без фоновой задачи.
  const pid = snap.products.find((p) => p.status === 'Available' && !p.isVipProduct && Number(p.subscribeEndAt) > snap.now)?.productId;
  const q0 = quotes.get(String(pid));
  const extra = { ...q0.buyLowPrice[q0.buyLowPrice.length - 1] };
  extra.selectPrice = String(Number(extra.selectPrice) - 250);
  const quotes2 = new Map(quotes);
  quotes2.set(String(pid), { ...q0, buyLowPrice: [...q0.buyLowPrice, extra] });
  const syncBefore = fs.stats.syncRows;
  const fNew = computeFrame(fs, inputAt(snap.now + 15_000, { quotes: quotes2 }));
  const added = fNew.buy.find((r) => r.productId === pid && r.strike === Number(extra.selectPrice));
  ok('новый страйк досчитан сразу и кадр готов', fNew.ready && added?.path != null && fs.stats.syncRows === syncBefore + 1);

  // Кэш не растёт от кадра к кадру: в нём ровно строки последнего пересчёта.
  for (let k = 0; k < 40; k++) computeFrame(fs, inputAt(snap.now + 16_000 + k * 1000, { spot: snap.spot * (1 + Math.sin(k) * 1e-3) }));
  drain();
  const sizes = Object.values(fs.sides).map((x) => x?.results.size ?? 0);
  ok('кэш слоя не растёт с кадрами', sizes.every((n) => n <= 600), `строк в кэше по сторонам: ${sizes.join(', ')}`);
  ok('кэш History не растёт с кадрами', history.cache.size < 30, `${history.cache.size}`);
}

// ────────────────────────────────────────────── 8i. Перекат продуктов

section('Перекат в 08:00 UTC');
{
  const now = Date.UTC(2026, 9, 28, 7, 50);
  const end = Date.UTC(2026, 9, 28, 7, 59, 59);
  const prod = (id, start, finish) => ({ productId: id, status: 'Available', subscribeStartAt: String(start), subscribeEndAt: String(finish) });
  const old = [prod('1', end - 86_400_000, end), prod('2', end - 86_400_000, end), prod('8h', now - 3600_000, end - 8 * 3600_000 + 86_400_000)];
  ok('запрос продуктов — через 5 с после ближайшего закрытия подписки', rolloverDelay(old, now) === end - now + 5_000, `${rolloverDelay(old, now)} мс`);
  ok('после закрытия всех окон открытых продуктов нет', !hasOpenProducts(old.slice(0, 2), end + 1_000));
  ok('новые продукты с открытым окном распознаются', hasOpenProducts([...old.slice(0, 2), prod('3', end + 1, end + 86_400_000)], end + 30_000));
  ok('окно, закрывающееся через минуту, открытым не считается', !hasOpenProducts([prod('4', now, now + 30_000)], now));

  const u = new UnknownProducts(60_000);
  const known = new Set(['1', '2']);
  ok('свои productId запроса не вызывают', !u.shouldFetch(['1', '2'], known, now));
  ok('незнакомый productId вызывает запрос', u.shouldFetch(['1', '2', 'eth-9'], known, now));
  ok('пока запрос не завершён, второй не ставится', !u.shouldFetch(['1', 'eth-9', 'x'], known, now + 1));
  u.settle(new Set(['1', '2']));
  ok('чужая монета после запроса больше запроса не вызывает', !u.shouldFetch(['1', 'eth-9'], known, now + 120_000));
  ok('и не чаще раза в минуту', !u.shouldFetch(['btc-new'], known, now + 30_000) && u.shouldFetch(['btc-new'], known, now + 61_000));

  // Котировки прошедших продуктов удаляются после обновления списка.
  const quotes = new Map([['1', {}], ['2', {}], ['8h', {}], ['old', {}]]);
  const removed = pruneQuotes(quotes, [prod('1', 0, 1), prod('8h', 0, 1), prod('3', 0, 1)]);
  ok('котировки продуктов вне списка удалены', removed === 2 && [...quotes.keys()].join(',') === '1,8h', [...quotes.keys()].join(','));
  ok('пустой список ничего не стирает', pruneQuotes(quotes, []) === 0 && quotes.size === 2);
}

section('Сторож потока спота');
{
  const w = new SpotWatchdog({ quietMs: 30_000, everyMs: 15_000 });
  ok('до запуска потока сторож молчит', !w.quiet(1e9) && !w.due(1e9));
  w.start(0);
  ok('поток жив — REST не нужен', !w.due(10_000) && !w.due(30_000));
  ok('тишина дольше 30 с — спот по REST', w.quiet(30_001) && w.due(30_001));
  ok('не чаще раза в 15 с', !w.due(40_000) && w.due(45_001));
  w.heard(50_000);
  ok('поток ожил — REST прекращается', !w.quiet(70_000) && !w.due(70_000));
  ok('снова замолчал — снова REST', w.due(80_001));
}

// ────────────────────────────────────────────── 9. Разбор символов опционов

section('Опционные символы');
{
  const p = parseOptionSymbol('BTC-25JUN27-30000-P-USDT');
  ok('символ разобран', p && p.strike === 30000 && p.kind === 'P');
  ok('экспирация в 08:00 UTC', new Date(p.expiry).toISOString() === '2027-06-25T08:00:00.000Z', new Date(p.expiry).toISOString());
  ok('мусор отсеян', parseOptionSymbol('BTC-XXX-1-P') === null);
}

// ────────────────────────────────────────────── 10. Живые данные

const offline = process.argv.includes('--offline');
if (!offline) {
  section('Живые данные Bybit');
  try {
    const [products, options, spot] = await Promise.all([fetchProducts(), fetchOptionTickers(), fetchSpot()]);
    const now = Date.now();
    ok('продукты BTC/USDT получены', products.length > 0, `${products.length} шт`);
    ok('спот получен', spot > 0, `${spot}`);

    let mismatches = 0;
    let receiveGaps = new Set();
    for (const p of products) {
      const t = productTiming(p, now);
      if (!t.labelMatches) mismatches++;
      receiveGaps.add(Number(p.expectReceiveAt) - Number(p.settlementTime));
    }
    ok('метка срока = окно начисления у всех продуктов', mismatches === 0, `расхождений: ${mismatches}`);
    ok(
      'задержка выдачи после сеттлмента одинакова',
      receiveGaps.size === 1,
      [...receiveGaps].map((g) => `${g / 60000} мин`).join(', '),
    );

    const vip = products.filter((p) => p.isVipProduct).length;
    ok('есть обычные и VIP продукты', vip > 0 && vip < products.length, `VIP: ${vip} из ${products.length}`);

    const surface = buildSurface(options, now);
    ok('поверхность волатильности собрана', surface.expiries.length >= 3, `${surface.expiries.length} экспираций`);
    const nearest = surface.expiries[0];
    ok('улыбка непустая', nearest.smile.length >= 5, `${nearest.smile.length} страйков на ближней дате`);

    // Интерполяция обязана попадать в котируемую точку.
    const mid = nearest.smile[Math.floor(nearest.smile.length / 2)];
    const iv = volAt(surface, spot, mid.K, nearest.T);
    near('интерполяция воспроизводит котируемую IV', iv, mid.iv, 2e-3);

    const fwd = forwardAt(surface, spot, nearest.T);
    ok('форвард рядом со спотом', Math.abs(fwd / spot - 1) < 0.2, `${fwd.toFixed(0)} против ${spot.toFixed(0)}`);

    // Полный расчёт одной оферты на живых котировках.
    const short = products.filter((p) => p.status === 'Available').sort((a, b) => Number(a.settlementTime) - Number(b.settlementTime))[0];
    const quote = await fetchQuote(short.productId);
    ok('лестница страйков получена', quote && quote.buyLowPrice.length > 0, `${quote?.buyLowPrice.length} уровней Buy Low`);
    ok('точное совпадение с экспирацией опционов', hasExactExpiry(surface, Number(short.settlementTime)));

    const timing = productTiming(short, now);
    const level = quote.buyLowPrice[quote.buyLowPrice.length - 1];
    const apy = apyFromE8(level.apyE8);
    const K = Number(level.selectPrice);
    const T = timing.tauDays / 365;
    const sigma = volAt(surface, spot, K, T);
    const F = forwardAt(surface, spot, T);
    const v = valueOffer({ direction: 'BuyLow', strike: K, apy, timing, forward: F, sigma });
    ok('оценка живой оферты посчитана', Number.isFinite(v.edgeApr) && Number.isFinite(v.pTriggerRN));

    // Циклы у живых продуктов: суточный обязан давать ровно двое суток на оборот,
    // восьмичасовой — ровно сутки, иначе модель расписания разошлась с биржей.
    const byDur = new Map();
    for (const p of products) byDur.set(p.duration + (p.isVipProduct ? ':vip' : ''), productTiming(p, now));
    const day1 = byDur.get('1d');
    const h8 = byDur.get('8h');
    if (day1) near('цикл живого 1d', day1.cycleDays, 2, 1e-6, ' сут');
    if (h8) near('цикл живого 8h', h8.cycleDays, 1, 1e-6, ' сут');
    console.log(
      `       ${short.duration} страйк ${K}: APY ${(apy * 100).toFixed(2)}%, ` +
        `эффективный ${(effectiveApr(apy, timing.yieldDays, timing.lockDays) * 100).toFixed(2)}%, ` +
        `P(конв) ${(v.pTriggerRN * 100).toFixed(2)}%, σ рынка ${(sigma * 100).toFixed(1)}%, ` +
        `σ оферты ${v.offerVol ? (v.offerVol * 100).toFixed(1) : '—'}%, премия ${(v.edgeApr * 100).toFixed(2)}%`,
    );
    ok('котировка живёт считанные секунды', Number(level.expiredAt) - now < 120_000, `${((Number(level.expiredAt) - now) / 1000).toFixed(0)} с`);
  } catch (e) {
    failed++;
    console.log(`  FAIL живые данные — ${e.message}`);
  }
}

// ───────────────────────────────────────────── архив ставок и перцентиль
//
// До этого набора web/archive.js не импортировался ни одним скриптом, и ни одна
// из 282 проверок selftest+audit не касалась ключа корзины, квантилей и
// перцентиля. Дефект «неподвижная ставка печатается как нижний край шкалы»
// прожил в проде именно поэтому.

console.log('\nАрхив ставок и перцентиль');

{
  const L = QUANTILE_LEVELS;

  // 1. Вырожденный ряд: сравнивать не с чем.
  const flat = [0.05, 0.05, 0.05, 0.05, 0.05, 0.05, 0.05];
  ok('неподвижная ставка не даёт перцентиля', percentileFromQuantiles(L, flat, 0.05) === null);
  ok('неподвижная ставка не даёт перцентиля и ниже ряда', percentileFromQuantiles(L, flat, 0.01) === null);

  // 2. Упоры помечаются, а не выдаются за ранг.
  const q = [1, 2, 3, 4, 5, 6, 7];
  const lo = percentileFromQuantiles(L, q, 0.5);
  const hi = percentileFromQuantiles(L, q, 99);
  ok('значение ниже сетки — упор снизу', lo?.clamp === 'low' && lo.p === L[0]);
  ok('значение выше сетки — упор сверху', hi?.clamp === 'high' && hi.p === L[L.length - 1]);
  ok('равенство минимуму — тоже упор, а не точный ранг', percentileFromQuantiles(L, q, 1)?.clamp === 'low');
  const mid = percentileFromQuantiles(L, q, 4);
  ok('медиана ряда даёт 50-й перцентиль без упора', mid?.clamp === '' && Math.abs(mid.p - 0.5) < 1e-12, `${mid?.p}`);
  const between = percentileFromQuantiles(L, q, 4.5);
  ok('между узлами интерполируется линейно', Math.abs(between.p - 0.625) < 1e-12, `${between?.p}`);

  // 3. Квантили на известном ряду.
  const ten = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10];
  const qq = quantiles(ten, [0, 0.5, 1]);
  ok('квантили: край, медиана, край', qq[0] === 1 && Math.abs(qq[1] - 5.5) < 1e-12 && qq[2] === 10);

  // 4. Ключ корзины переживает суточный перекат меток срока.
  //    Наблюдение 2026-08-08: у семи продуктов из десяти метка сменилась за один
  //    такт, при этом дата сеттлмента осталась прежней.
  const roll = [
    [20, 19],
    [13, 12],
    [83, 82],
    [139, 138],
    [230, 229],
  ];
  let pooled = 0;
  for (const [before, after] of roll) {
    const k1 = bucketKey(before, true, 'BuyLow', -0.05);
    const k2 = bucketKey(after, true, 'BuyLow', -0.05);
    const obs = [];
    for (let i = 0; i < 30; i++) obs.push({ key: k1, value: 0.1 + i * 1e-4, day: 1 + (i % 3) });
    for (let i = 0; i < 30; i++) obs.push({ key: k2, value: 0.1 + i * 1e-4, day: 4 + (i % 3) });
    const b = summarizeBuckets(obs);
    if (b[k2] && b[k2].n === 60 && b[k2].days === 6) pooled++;
  }
  ok('вчерашняя метка срока попадает в сегодняшнюю корзину', pooled === roll.length, `${pooled} из ${roll.length}`);

  // 5. Далёкие сроки в одну корзину НЕ сливаются: 3d и 6d это ×2 по сроку.
  {
    const k3 = bucketKey(3, false, 'BuyLow', -0.02);
    const k6 = bucketKey(6, false, 'BuyLow', -0.02);
    const obs = [];
    for (let i = 0; i < 40; i++) obs.push({ key: k3, value: 0.5 + i * 1e-4, day: 1 + (i % 4) });
    for (let i = 0; i < 40; i++) obs.push({ key: k6, value: 0.1 + i * 1e-4, day: 1 + (i % 4) });
    const b = summarizeBuckets(obs);
    ok('соседняя корзина не подмешивает вдвое более длинный срок', b[k3]?.n === 40 && b[k6]?.n === 40);
  }

  // 6. Порог считается в РАЗНЫХ сутках, а не в наблюдениях.
  {
    const k = bucketKey(20, false, 'SellHigh', 0.03);
    const oneDay = Array.from({ length: 200 }, (_, i) => ({ key: k, value: 0.1 + i * 1e-4, day: 7 }));
    ok('двести наблюдений за одни сутки корзины не дают', summarizeBuckets(oneDay)[k] === undefined);
    const threeDays = Array.from({ length: 30 }, (_, i) => ({ key: k, value: 0.1 + i * 1e-4, day: 7 + (i % 3) }));
    ok('тридцать наблюдений за трое суток корзину дают', summarizeBuckets(threeDays)[k]?.days === 3);
  }

  // 7. Ключ различает то, что обязан различать.
  {
    const base = bucketKey(20, false, 'BuyLow', -0.05);
    ok('ключ различает VIP', bucketKey(20, true, 'BuyLow', -0.05) !== base);
    ok('ключ различает направление', bucketKey(20, false, 'SellHigh', -0.05) !== base);
    ok('ключ различает удаление от спота', bucketKey(20, false, 'BuyLow', -0.06) !== base);
    ok('ячейка удаления шириной полпроцента', bucketKey(20, false, 'BuyLow', -0.0505) === base);
    ok('нечисловой срок ключа не даёт', bucketKey(NaN, false, 'BuyLow', -0.05) === null);
  }
}

// ───────────────────────────────────────────── архив агрегатами «корзина, сутки»

console.log('\nАрхив агрегатами');
{
  // Синтетические наблюдения: несколько корзин, у календарных срок сокращается
  // посуточно, значения — целые ставки ×1e8, как их отдаёт биржа.
  let seed = 31337;
  const rnd = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
  const obs = [];
  for (let day = 100; day < 112; day++) {
    for (let s2 = 0; s2 < 20; s2++) {
      for (const [tenor0, half] of [[1, -2], [1, -3], [30, -4], [30, -5], [58, 3]]) {
        const tenor = tenor0 > 5 ? tenor0 - (day - 100) : tenor0;
        const k = bucketKey(tenor, false, half < 0 ? 'BuyLow' : 'SellHigh', half / 200);
        const e8 = Math.round(1e7 + rnd() * 3e7);
        obs.push({ key: k, value: e8 / 1e8, day, e8 });
      }
    }
  }
  // Агрегаты так же, как их пишет архив: значения корзины за сутки вместе.
  const byId = new Map();
  for (const o of obs) {
    const id = `${o.day}|${o.key}`;
    if (!byId.has(id)) byId.set(id, { k: o.key, day: o.day, list: [] });
    byId.get(id).list.push(o.e8);
  }
  const aggs = [...byId.values()].map((a) => ({ k: a.k, day: a.day, v: Int32Array.from(a.list) }));
  const fromAggs = summarizeAggregates(aggs, { scale: 1e8 });
  const fromObs = summarizeBuckets(obs);
  const keysA = Object.keys(fromAggs).sort();
  const keysO = Object.keys(fromObs).sort();
  ok('агрегаты дают те же корзины, что сырые точки', JSON.stringify(keysA) === JSON.stringify(keysO), `${keysA.length} корзин`);
  let worst = 0;
  for (const k of keysO) {
    const a = fromAggs[k];
    const b = fromObs[k];
    if (a.n !== b.n || a.days !== b.days) worst = Infinity;
    for (let j = 0; j < b.q.length; j++) worst = Math.max(worst, Math.abs(a.q[j] - b.q[j]));
  }
  ok('и те же квантили, число наблюдений и суток', worst === 0, `максимум расхождения ${worst}`);

  // Прямой подсчёт квантилей своим кодом: окно срока ±15%, порядковые статистики.
  const key = keysO.find((k) => tenorFromKey(k) > 20);
  const t0 = tenorFromKey(key);
  const rest = key.slice(key.indexOf('|'));
  const pool = obs.filter((o) => o.key.endsWith(rest) && Math.abs(Math.log(tenorFromKey(o.key) / t0)) <= 0.15).map((o) => o.value).sort((x, y) => x - y);
  const qAt = (q) => {
    const pos = (pool.length - 1) * q;
    const lo = Math.floor(pos);
    return pool[lo] + (pool[Math.min(lo + 1, pool.length - 1)] - pool[lo]) * (pos - lo);
  };
  ok(
    'корзина календарного срока — прямой подсчёт по соседним срокам',
    fromAggs[key].n === pool.length && QUANTILE_LEVELS.every((q, j) => Math.abs(fromAggs[key].q[j] - qAt(q)) < 1e-15),
    `${key}: ${pool.length} наблюдений`,
  );

  // Ставка хранится целым ×1e8 без потерь.
  const pts = samplePoints(
    [
      { apy: 2.45996626, moneyness: -0.0002, isVip: false, direction: 'BuyLow', timing: { yieldDays: 1 } },
      { apy: 0.03658412, moneyness: -0.234, isVip: true, direction: 'BuyLow', timing: { yieldDays: 58 } },
    ],
    Date.UTC(2026, 9, 28, 4, 42),
  );
  ok('точка снимка хранит ставку точно', pts.length === 2 && pts[0].e8[0] / 1e8 === 2.45996626 && pts[1].e8[0] / 1e8 === 0.03658412);

  // Перенос версии 2: прореживание до сетки снимков раз в 10 минут.
  const t0ms = Date.UTC(2026, 9, 1, 0, 0);
  const old = [];
  for (let m = 0; m < 60; m++) {
    for (const k of ['1.000|0|B|-2', '30.000|0|B|-4']) old.push({ ts: t0ms + m * 60_000, k, a: 0.1 + m * 1e-4 });
  }
  const moved = migrateSamples(old);
  ok('перенос: снимки раз в 10 минут', moved.days.length === 1 && moved.days[0].samples === 6, `${moved.days[0]?.samples}`);
  ok('перенос: по агрегату на корзину и сутки', moved.aggs.length === 2 && moved.aggs.every((a) => a.v.length === 6));
  ok('перенос: значения сохранены точно', moved.aggs[0].v[1] === Math.round((0.1 + 10 * 1e-4) * 1e8));

  // Сводка нужна текущим корзинам и тем же на сутки короче (перекат).
  const wanted = wantedKeys(aggs, 111);
  ok('нужные корзины — свежие и на сутки короче', wanted.has(bucketKey(19, false, 'BuyLow', -4 / 200)) && wanted.has(bucketKey(18, false, 'BuyLow', -4 / 200)) && !wanted.has(bucketKey(30, false, 'BuyLow', -4 / 200)));
  const st = buildStats(aggs, [{ day: 100, samples: 20, first: Date.UTC(1970, 0, 101) }, { day: 111, samples: 20, first: Date.UTC(1970, 0, 112) }], Date.UTC(1970, 0, 112, 12));
  ok('сводка в прежнем формате', st.source === 'local' && st.snapshots === 40 && st.days === 12 && Array.isArray(st.quantileLevels) && typeof st.buckets === 'object');
  // 58-дневная серия: сегодня срок 47, завтра 46 — корзина 46 собирается из
  // соседних сроков 47…53 за семь суток ещё до первого снимка с ним.
  ok('и в ней есть корзина завтрашнего срока', st.buckets[bucketKey(46, false, 'SellHigh', 3 / 200)] != null);
}

await regress({ ok, section });

console.log(`\nИтого: ${passed} успешно, ${failed} провалено`);
process.exit(failed ? 1 : 0);
