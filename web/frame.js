// Вычисления одного кадра панели — без DOM. app.js зовёт computeFrame раз в
// секунду и рисует результат; тот же код гоняет замер кадра в Node.
//
// Самое дорогое здесь — траекторный слой: построение траекторий и прогон каждой
// оферты по двум тысячам из них. Каждую секунду он не нужен: его входы за
// секунду почти не меняются. Поэтому слой считается фоновой задачей кусками не
// длиннее PATH_SLICE_MS и хранится в кэше по сторонам. Входы двух видов:
//   — меняющие смысл чисел (горизонт, рост, альтернативная ставка, история):
//     прошлый результат не годится, кадр помечается неготовым, и блоки с
//     траекториями не перерисовываются, пока задача не закончит;
//   — обновляющиеся сами (новый снимок опционов раз в минуту, ставки и цена):
//     слой пересчитывается в фоне, а на экране до конца задачи — прошлый.
//
// Ключ кэша — строка оферты (продукт, страйк), а не непрерывные величины:
// ключ от времени или спота был бы течью, а не кэшем.

import {
  buildRows,
  pickBest,
  pickAnchors,
  frontierWithMargins,
  computeStrategy,
  analyzeSellHigh,
  pickBestSell,
  sellHorizon,
  exitFrontier,
  pickExitAnchors,
  pickStrategyCards,
  markHorizonRisk,
  laddersFrom,
  runProduct,
  growthBands,
  annualize,
  isStale,
  markSubscriptionFront,
} from './model.js';
import { settlementSchedule, YEAR_DAYS } from './quant.js';
import { atmVarianceCurve, surfaceAt } from './surface.js';
import { NEED_MAX_DAYS } from './pay.js';
import { decide, payScale } from './pay.js';
import { termKey, matchTerms } from './terms.js';

/** Как часто обновлять траекторный слой при неизменных входах. */
export const PATH_REFRESH_MS = 10_000;
/** Как часто пересчитывать «при каком росте BTC лучше» у показанных строк. */
export const GROWTH_REFRESH_MS = 60_000;
/** Длина одного куска фоновой задачи. */
export const PATH_SLICE_MS = 25;
/** Сколько новых строк досчитывается сразу, а не фоновой задачей. */
const MISSING_SYNC = 24;
/** У скольких строк стратегии считается рост: карточки и таблица фронта. */
const GROWTH_ROWS = 40;

const SIDES = ['BuyLow', 'SellHigh'];
const now = () => (typeof performance !== 'undefined' ? performance.now() : Date.now());

export function createFrameState() {
  return {
    // По стороне: { sig, soft, at, base, results: Map(ключ строки → прогон) }.
    sides: { BuyLow: null, SellHigh: null },
    // Рост BTC у строк стратегии: { sig, rows: Map(ключ → { at, value }) }.
    growth: { sig: '', rows: new Map() },
    job: null,
    // Замеры: сколько длились куски задачи и сколько раз слой пересчитывался.
    stats: { jobs: 0, slices: 0, maxSliceMs: 0, syncRows: 0 },
  };
}

const rowKey = (r) => `${r.productId}|${r.strike}`;

/** Входы, со сменой которых прошлый результат теряет смысл. */
function signature(ctx) {
  return `${ctx.horizonDays}|${ctx.riskFree}|${ctx.cagr}|${ctx.history?.uid ?? ''}|${ctx.surface ? 'smile' : 'none'}`;
}

/**
 * Задача на пересчёт: снимок строк (только поля, нужные прогону), группы
 * «продукт, τ» и лестницы на момент постановки. Считается кусками: сначала
 * траектории (если снимок опционов новый), потом оферты.
 */
function makeJob(fs, need, ctx, at) {
  const tasks = [];
  const sides = {};
  const market = { surface: ctx.surface, riskFree: ctx.riskFree, riskFreeBtc: ctx.riskFreeBtc };
  for (const { side, rows } of need) {
    const snap = rows.map((r) => ({
      productId: r.productId,
      direction: r.direction,
      strike: r.strike,
      apy: r.apy,
      offerVol: r.offerVol,
      sigmaAtm: r.sigmaAtm,
      sigma: r.sigma,
      forward: r.forward,
      optionPrice: r.optionPrice,
      timing: r.timing,
    }));
    const ladders = laddersFrom(snap, ctx.spot, market);
    const groups = new Map();
    for (const r of snap) {
      const gk = `${r.productId}|${r.timing.tauDays}`;
      let g = groups.get(gk);
      if (!g) groups.set(gk, (g = []));
      g.push(r);
    }
    for (const list of groups.values()) {
      tasks.push({ side, list, ladder: ladders.get(`${list[0].productId}|${side}`) });
    }
    sides[side] = { sig: signature(ctx), soft: ctx.optionsAt, at, base: null, ladders, results: new Map() };
  }
  // Траектории того же снимка опционов уже построены — берутся готовые.
  const ready = SIDES.map((s) => fs.sides[s]).find((e) => e && e.sig === signature(ctx) && e.soft === ctx.optionsAt);
  let build = null;
  if (!ready) {
    ctx.history.useScenario({ cagr: ctx.cagr, surface: ctx.surface, spot: ctx.spot, now: at, id: `${ctx.optionsAt}` });
    build = ctx.history.buildScenario(ctx.horizonDays);
  }
  fs.stats.jobs++;
  return { kind: 'paths', tasks, next: 0, sides, build, base: ready?.base ?? null, spot: ctx.spot, horizonDays: ctx.horizonDays, riskFree: ctx.riskFree };
}

/** Задача «при каком росте BTC стратегия лучше» для показанных строк. */
function makeGrowthJob(fs, rows, ctx, at) {
  const entry = fs.sides.BuyLow;
  const groups = new Map();
  for (const r of rows) {
    let g = groups.get(r.productId);
    if (!g) groups.set(r.productId, (g = []));
    g.push({ productId: r.productId, direction: r.direction, strike: r.strike, apy: r.apy, timing: r.timing });
  }
  return {
    kind: 'growth',
    tasks: [...groups.values()],
    next: 0,
    at,
    sig: signature(ctx),
    out: new Map(),
    base: entry.base,
    ladders: entry.ladders,
    spot: ctx.spot,
    horizonDays: ctx.horizonDays,
    riskFree: ctx.riskFree,
  };
}

/**
 * Один кусок фоновой задачи, пока не вышло время. Возвращает true, когда задача
 * закончена и результат опубликован.
 */
export function runPathSlice(fs, budgetMs = PATH_SLICE_MS) {
  const job = fs.job;
  if (!job) return true;
  const t0 = now();
  const over = () => now() - t0 >= budgetMs;
  let paused = false;
  while (job.build) {
    const step = job.build.next();
    if (step.done) {
      job.base = step.value ?? null;
      job.build = null;
    }
    if (over()) {
      paused = true;
      break;
    }
  }
  while (!paused && job.next < job.tasks.length) {
    const t = job.tasks[job.next];
    if (job.kind === 'growth') {
      const ladder = job.ladders.get(`${t[0].productId}|BuyLow`);
      job.step ??= growthBands({ rows: t, base: job.base, ladder, spot: job.spot, horizonDays: job.horizonDays, riskFree: job.riskFree });
      const res = job.step.next();
      if (res.done) {
        t.forEach((r, j) => job.out.set(rowKey(r), { at: job.at, value: res.value[j] }));
        job.step = null;
        job.next++;
      }
    } else {
      job.next++;
      const sched = settlementSchedule(t.list[0].timing, job.horizonDays);
      const res = job.base
        ? runProduct({ rows: t.list, base: job.base, sched, ladder: t.ladder, spot: job.spot, horizonDays: job.horizonDays, riskFree: job.riskFree })
        : t.list.map(() => null);
      const out = job.sides[t.side].results;
      t.list.forEach((r, j) => out.set(rowKey(r), res[j]));
    }
    if (over()) break;
  }
  const spent = now() - t0;
  fs.stats.slices++;
  fs.stats.maxSliceMs = Math.max(fs.stats.maxSliceMs, spent);
  if (job.build || job.next < job.tasks.length) return false;
  if (job.kind === 'growth') {
    // Держатся только строки последнего запроса: иначе карта росла бы с ценой.
    fs.growth = { sig: job.sig, rows: job.out };
  } else {
    // Публикуется целиком и сразу по обеим сторонам: таблицы и карточки не
    // увидят наполовину обновлённый слой.
    for (const side of Object.keys(job.sides)) fs.sides[side] = { ...job.sides[side], base: job.base };
  }
  fs.job = null;
  return true;
}

/**
 * Приложить кэш к строкам стороны. Возвращает 'ok', 'refresh' (результат
 * есть, но пора обновить) или 'missing' (для этих входов результата нет).
 */
function attach(fs, side, rows, ctx, at) {
  const entry = fs.sides[side];
  if (!entry || entry.sig !== signature(ctx)) return 'missing';
  const lost = [];
  for (const r of rows) {
    const hit = entry.results.get(rowKey(r));
    if (hit === undefined) lost.push(r);
    else {
      r.path = hit;
      r.pathPinned = true;
    }
  }
  if (lost.length > MISSING_SYNC) return 'missing';
  if (lost.length) {
    // Новый страйк в лестнице — досчитать его сразу: это несколько строк.
    // Лестница — по всем строкам кадра, как и в фоновом пересчёте.
    const ladders = laddersFrom(rows, ctx.spot, { surface: ctx.surface, riskFree: ctx.riskFree, riskFreeBtc: ctx.riskFreeBtc });
    const groups = new Map();
    for (const r of lost) {
      const gk = `${r.productId}|${r.timing.tauDays}`;
      let g = groups.get(gk);
      if (!g) groups.set(gk, (g = []));
      g.push(r);
    }
    for (const list of groups.values()) {
      const sched = settlementSchedule(list[0].timing, ctx.horizonDays);
      const res = entry.base
        ? runProduct({ rows: list, base: entry.base, sched, ladder: ladders.get(`${list[0].productId}|${side}`), spot: ctx.spot, horizonDays: ctx.horizonDays, riskFree: ctx.riskFree })
        : list.map(() => null);
      list.forEach((r, j) => {
        r.path = res[j];
        r.pathPinned = true;
        entry.results.set(rowKey(r), res[j]);
      });
    }
    fs.stats.syncRows += lost.length;
  }
  return at - entry.at >= PATH_REFRESH_MS || entry.soft !== ctx.optionsAt ? 'refresh' : 'ok';
}

/**
 * Рост BTC: введённый — рост центральной линии траекторий, в год. Поле пусто — null:
 * прогноза нет, средняя цена на каждую дату равна форварду из опционов. «Рост вровень
 * с T-bill» по центральной линии прогнозом был: средняя цена выходила +33% в год.
 */
export function growthAssumption(cagrText) {
  const typed = cagrText === '' || cagrText == null ? null : Number(cagrText) / 100;
  // Ниже −95% годовых считать нечего; сверху — десятикратный рост.
  const ok = typed != null && Number.isFinite(typed);
  return { cagr: ok ? Math.min(Math.max(typed, -0.95), 10) : null, typed: ok };
}

/**
 * Кадр целиком.
 *
 * inp: products, quotes, now (мс), spot, surface, optionsAt, history,
 *      riskFree (альтернативная ставка; null — неизвестна, советов нет),
 *      rate — она же с источником (pickRate): слова «сверх T-bill» и запрет
 *      советовать «взять» по депозиту Bybit,
 *      riskFreeBtc, stats (сводка перцентилей),
 *      ui: { vip, amount, bad, maxP, measure, mode, horizon, cagr, terms, convQty },
 *      basis — себестоимость BTC (null, если не введена),
 *      paths — false: траекторный слой сейчас никому не нужен и не считается,
 *      sells — слой нужен и офертам Sell High (с введённой ценой покупки — всегда).
 */
export function computeFrame(fs, inp) {
  const { ui } = inp;
  const at = inp.now;
  const horizonDays = Number(ui.horizon) || 90;
  const scenarioInfo = growthAssumption(ui.cagr);
  const surface = inp.surface ? surfaceAt(inp.surface, at) : null;
  const varCurve = surface ? atmVarianceCurve(surface) : null;
  const ctx = {
    history: inp.history,
    spot: inp.spot,
    horizonDays,
    riskFree: inp.riskFree ?? 0,
    riskFreeBtc: inp.riskFreeBtc ?? 0,
    cagr: scenarioInfo.cagr,
    // Вырожденная поверхность (меньше двух экспираций) — это отсутствие данных.
    surface: varCurve ? surface : null,
    optionsAt: inp.optionsAt,
  };

  const build = (direction) => {
    if (!inp.spot || !inp.products?.length) return [];
    return buildRows({
      products: inp.products,
      quotes: inp.quotes,
      direction,
      now: at,
      spot: inp.spot,
      surface: inp.surface,
      history: inp.history,
      riskFree: inp.riskFree,
      riskFreeBtc: inp.riskFreeBtc,
      amount: direction === 'BuyLow' ? Number(ui.amount) || 0 : Number(ui.convQty) || 0,
      bad: Number(ui.bad) || 0,
      vip: ui.vip,
      measure: ui.measure,
      stats: inp.stats,
      horizonDays,
      paths: false,
    });
  };
  // Траекторный слой считается по всем строкам, фильтр сроков — после: иначе
  // каждое нажатие на срок ставило бы новый пересчёт.
  const allBuy = build('BuyLow');
  const allSell = build('SellHigh');
  const basis = inp.basis > 0 ? inp.basis : null;

  let ready = true;
  const need = [];
  // Без цен опционов траекторий нет: ряд «как было» — это прогноз роста и разброса
  // из прошлого, и числа по нему стояли бы рядом с прочерками как настоящие.
  // То же, если снимок опционов оборван: дальние даты пришлось бы тянуть с ближних.
  const torn = [...allBuy, ...allSell].some((r) => r.noQuotes && r.timing.tauDays <= NEED_MAX_DAYS);
  const layered = Boolean(inp.history && ctx.surface && !torn && inp.spot > 0 && inp.paths !== false);
  const sells = Boolean(basis || inp.sells);
  if (layered) {
    const wanted = [{ side: 'BuyLow', rows: allBuy }];
    if (sells) wanted.push({ side: 'SellHigh', rows: allSell });
    let refresh = false;
    for (const w of wanted) {
      if (!w.rows.length) continue;
      const state = attach(fs, w.side, w.rows, ctx, at);
      if (state === 'missing') ready = false;
      if (state !== 'ok') refresh = true;
      need.push(w);
    }
    // Задача ставится, если её нет; если входы сменились, а идёт задача на
    // прежние (или на рост строк) — она заменяется новой.
    const sig = signature(ctx);
    const other = fs.job && (fs.job.kind !== 'paths' || Object.values(fs.job.sides).some((x) => x.sig !== sig) || need.some((w) => !fs.job.sides[w.side]));
    if (need.length && ((refresh && !fs.job) || (!ready && (!fs.job || other)) || (fs.job?.kind === 'paths' && other))) fs.job = makeJob(fs, need, ctx, at);
  }

  // Фильтр сроков. Фронт подписки — заново среди оставшихся строк.
  const terms = new Set(ui.terms ?? []);
  const filtered = (rows) => {
    if (!terms.size) return rows;
    const kept = rows.filter((r) => matchTerms(terms, r.duration, r.timing));
    markSubscriptionFront(kept);
    kept.staleCount = kept.filter((r) => r.quoteStale).length;
    kept.optionsStale = rows.optionsStale;
    kept.optionsAgeMs = rows.optionsAgeMs;
    kept.noRate = rows.noRate;
    return kept;
  };
  const buy = filtered(allBuy);
  const sell = filtered(allSell);

  // Сроки, у чьих дат расчёта нет цен опционов: снимок пришёл не весь.
  const bare = [...new Map([...buy, ...sell].filter((r) => r.noQuotes && r.timing.tauDays <= NEED_MAX_DAYS).map((r) => [r.duration, r.timing.tauDays])).entries()]
    .sort((a, b) => a[1] - b[1])
    .map(([duration]) => duration);
  const missing = !inp.spot
    ? 'нет цены BTC'
    : !inp.products?.length || !allBuy.length
      ? 'нет оферт'
      : inp.riskFree == null
        ? 'неизвестна ставка T-bill'
        : allBuy.optionsStale || !varCurve
          ? 'нет свежих цен опционов'
          : bare.length
            ? 'цены опционов пришли не на все сроки'
            : allBuy.every(isStale)
              ? 'котировки устарели'
              : '';
  const out = {
    ready,
    missing,
    bare,
    // Истории нет: шанса и итога за горизонт не посчитать.
    noHistory: !inp.history,
    // История есть, а цен опционов на горизонт нет: траекторий не будет.
    noPaths: Boolean(inp.history) && inp.paths !== false && !layered,
    buy,
    sell,
    all: allBuy,
    allSell,
    histVol: inp.history?.yearlyVol() ?? null,
    basis,
    horizonDays,
    riskFree: inp.riskFree,
    rate: inp.rate ?? null,
    scenarioInfo,
    varCurve,
    surface,
    // Решение первого экрана и шкала от траекторий не зависят.
    decision: decide(buy, { maxP: ui.maxP, missing: missing || (buy.length ? '' : 'в выбранных сроках нет оферт'), weakRate: inp.rate?.source === 'deposit' }),
    scale: payScale(buy, { maxP: ui.maxP }),
    best: pickBest({ rows: buy, maxP: ui.maxP }),
    anchors: pickAnchors(buy, { measure: ui.measure, riskFree: inp.riskFree }),
    frontier: frontierWithMargins(buy),
  };
  if (!ready) {
    out.jobPending = Boolean(fs.job);
    return out;
  }

  const market = { surface: ctx.surface, riskFree: ctx.riskFree, riskFreeBtc: ctx.riskFreeBtc };
  const base = fs.sides.BuyLow?.base ?? null;
  // Риск за горизонт — из приложенного слоя (pathLayer здесь ничего не считает).
  if (layered) {
    markHorizonRisk(buy, inp.history, inp.spot, horizonDays, ctx.riskFree, market);
    // Строки фронта — копии: риск за горизонт появился только что.
    out.frontier = frontierWithMargins(buy);
  }
  if (base) scenarioInfo.mean = annualize(base.hold.gross, horizonDays);
  if (ui.mode === 'strategy' && inp.history && inp.paths !== false && !layered) {
    out.strategy = { horizonDays, reason: 'options', near: [], skipped: [], rows: [] };
  } else if (ui.mode === 'strategy' && layered) {
    out.strategy = computeStrategy({ rows: buy, history: inp.history, spot: inp.spot, horizonDays, riskFree: ctx.riskFree, market, base });
    if (out.strategy) {
      const list = out.strategy.rows;
      out.strategyCards = pickStrategyCards(list, undefined, buy);
      const shown = [...new Set([...out.strategyCards, ...out.strategy.near, ...list])].slice(0, GROWTH_ROWS);
      const sig = signature(ctx);
      const known = fs.growth.sig === sig ? fs.growth.rows : new Map();
      for (const r of shown) r.growth = known.get(rowKey(r))?.value ?? null;
      const old = shown.some((r) => !known.has(rowKey(r)) || at - known.get(rowKey(r)).at >= GROWTH_REFRESH_MS);
      if (old && base && !fs.job) fs.job = makeGrowthJob(fs, shown, ctx, at);
    }
  }
  const sellBase = layered && sells ? (fs.sides.SellHigh?.base ?? null) : null;
  if (sells && !basis) {
    const view = sellHorizon({ base: sellBase, spot: inp.spot, horizonDays, qty: Number(ui.convQty) || 0 });
    for (const r of sell) Object.assign(r, view(r));
  }
  if (basis) {
    const analyzed = analyzeSellHigh({
      rows: sell,
      basis,
      qty: Number(ui.convQty) || 0,
      spot: inp.spot,
      history: layered ? inp.history : null,
      measure: ui.measure,
      horizonDays,
      riskFree: ctx.riskFree,
      market,
      base: sellBase,
    });
    out.analyzed = analyzed;
    // Без траекторий отбирать нечем: по шансу за одну сделку наверх выходили
    // самые длинные сроки, и это выглядело советом.
    if (sellBase) {
      out.bestSell = pickBestSell({ rows: analyzed });
      out.exitFront = exitFrontier(analyzed);
      out.exitAnchors = pickExitAnchors(analyzed);
    }
  }
  out.jobPending = Boolean(fs.job);
  return out;
}

export { SIDES, termKey };
