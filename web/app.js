// Оркестровка панели: сбор данных, пересчёт раз в секунду, отрисовка.
// Расчёт кадра — frame.js, тексты первого экрана и задач — view.js.

import {
  fetchProducts,
  fetchQuote,
  fetchOptionTickers,
  fetchSpot,
  fetchRiskFree,
  fetchKlines,
  fetchAprStats,
  OfferStream,
  SpotStream,
  SpotWatchdog,
  pruneQuotes,
  normalizeWsOffer,
  rolloverDelay,
  hasOpenProducts,
  UnknownProducts,
  clock,
} from './feeds.js';
import { fetchTreasuryFile, fetchSofr, pickRate, refreshRate, validCurve } from './rates.js';
import { buildSurface } from './surface.js';
import { computeFrame, createFrameState, runPathSlice } from './frame.js';
import { Archive, STATS_INTERVAL_MS, PRUNE_INTERVAL_MS } from './archive.js';
import { History, isStale, OPTIONS_MAX_AGE_MS, MIN_INDEPENDENT_WINDOWS } from './model.js';
import { basisFromConversion, interestRate, parseDuration, MS_DAY } from './quant.js';
import { needShare, MIN_STRATEGY_SPANS } from './pay.js';
import { smileTail } from './smile.js';
import { listTerms, reviveTerms, followLadder, subscriptionWindow } from './terms.js';
import { scatterChart, ladderChart } from './charts.js';
import { fmtEdge, fmtLimit, fmtPct, fmtSigned, fmtUsd, fmtMoney, fmtBtc, fmtSpan, fmtGrowth, termName, plural, listWords, NB } from './format.js';
import { decisionWords, scaleHtml, facts, parkHtml, buyHtml, sellHtml, whyHtml, waitSpan } from './view.js';

// ───────────────────────────────────────────────────────── состояние

const state = {
  products: [],
  quotes: new Map(),
  spot: null,
  surface: null,
  history: null,
  // Альтернативная ставка по источникам: файл ветки data, последнее удачное
  // значение этого браузера, SOFR, депозит Bybit. Рабочую выбирает pickRate.
  treasury: null,
  treasuryCached: null,
  sofr: null,
  bybitUsdt: null,
  rate: null,
  // Первый заход за ставкой закончен: до этого «источник не отвечает» — неправда.
  rateTried: false,
  // Ставка по BTC нужна отдельно: Sell High запирает монету, и стоимость этого
  // простоя измеряется ставкой по монете, а не по доллару.
  riskFreeBtc: null,
  scenarioInfo: null,
  varCurve: null,
  stats: null,
  archive: null,
  // Архив открывается в фоне с самого запуска; до готовности — «открывается».
  archiveOpening: true,
  wsStatus: 'connecting',
  lastQuoteAt: 0,
  lastOptionsAt: 0,
  errors: [],
  // Выбранный для графика лестницы продукт — целиком, а не номером: после переката
  // по нему находится такой же новый. ladderShown — что на графике сейчас.
  ladder: null,
  ladderShown: null,
  termsDropped: [],
  frame: null,
};

// Кэш траекторного слоя и фоновая задача его пересчёта (frame.js).
const frameState = createFrameState();
// Сторож потока спота: молчит дольше 30 с — спот по REST.
const spotWatch = new SpotWatchdog();

const PREF_KEY = 'dual-assets-radar-ui';
const RATE_KEY = 'dual-assets-radar-treasury';
const ui = {
  task: 'park',
  vip: false,
  // Пятница: VIP включается сам. Здесь день, на который это выключили руками.
  vipOffDay: '',
  amount: 10000,
  bad: '',
  buyPrice: '',
  maxP: 0.15,
  measure: 'max',
  // Два вида фронта: «одна сделка» и «стратегия до даты».
  mode: 'single',
  sort: 'edge',
  // Сроки — ключами, которые переживают смену меток (terms.js). durations —
  // метки прошлой версии: переводятся в ключи при первой загрузке продуктов.
  terms: [],
  durations: [],
  tz: 'local',
  theme: null,
  // Пустая строка означает «взять автоматическое значение».
  cagr: '',
  rfOpp: '',
  convPrice: '',
  convQty: '',
  convWasDual: true,
  convApy: '',
  convDuration: '1',
  horizon: '90',
  // Раскрытые разделы, таблицы целиком и таблицы со всеми колонками.
  open: {},
  expanded: {},
  cols: {},
};

// Сколько строк показывать в длинной таблице до нажатия «показать все».
const ROW_PREVIEW = 8;

const SORT_KEYS = new Set(['edge', 'aprEff', 'edgeApr', 'expNet', 'pConv', 'pHorizon', 'settle']);
const TASKS = new Set(['park', 'buy', 'sell']);

function loadPrefs() {
  try {
    Object.assign(ui, JSON.parse(localStorage.getItem(PREF_KEY) || '{}'));
  } catch {
    /* повреждённые настройки не должны мешать запуску */
  }
  if (!SORT_KEYS.has(ui.sort)) ui.sort = 'edge';
  if (ui.mode !== 'single' && ui.mode !== 'strategy') ui.mode = 'single';
  if (!TASKS.has(ui.task)) ui.task = 'park';
  if (!(ui.maxP > 0 && ui.maxP <= 1)) ui.maxP = 0.15;
  if (!['90', '180', '365'].includes(String(ui.horizon))) ui.horizon = '90';
  for (const k of ['open', 'expanded', 'cols']) if (!ui[k] || typeof ui[k] !== 'object') ui[k] = {};
  for (const k of ['terms', 'durations']) if (!Array.isArray(ui[k])) ui[k] = [];
  try {
    const c = JSON.parse(localStorage.getItem(RATE_KEY) || 'null');
    if (validCurve(c)) state.treasuryCached = c;
  } catch {
    /* нет сохранённой кривой */
  }
}

function savePrefs() {
  try {
    localStorage.setItem(PREF_KEY, JSON.stringify(ui));
  } catch {
    /* приватный режим — просто не сохраняем */
  }
}

// ───────────────────────────────────────────────────────── мелочи отрисовки

const $ = (id) => document.getElementById(id);

/** Разметка меняется, только если стала другой: страница не дёргается под курсором. */
const painted = new WeakMap();
function setHtml(el, html) {
  if (painted.get(el) === html) return;
  painted.set(el, html);
  el.innerHTML = html;
}

function fmtTime(ms) {
  const d = new Date(ms);
  const two = (x) => String(x).padStart(2, '0');
  return ui.tz === 'utc'
    ? `${two(d.getUTCDate())}.${two(d.getUTCMonth() + 1)} ${two(d.getUTCHours())}:${two(d.getUTCMinutes())}`
    : `${two(d.getDate())}.${two(d.getMonth() + 1)} ${two(d.getHours())}:${two(d.getMinutes())}`;
}

const cls = (x) => (x == null || !Number.isFinite(x) ? 'muted' : x > 0 ? 'pos' : x < 0 ? 'neg' : '');
const DASH = '<span class="muted">—</span>';

// ───────────────────────────────────────────────────────── загрузка данных

async function loadProducts() {
  try {
    state.products = await fetchProducts();
    clearError('продукты:');
    // Котировки прошедших продуктов больше не нужны.
    pruneQuotes(state.quotes, state.products);
    syncTerms();
    renderTerms();
  } catch (e) {
    pushError(`продукты: ${e.message}`);
  }
}

/**
 * Перекат в 08:00 UTC: продукты запрашиваются сразу после ближайшего закрытия
 * подписки и потом каждые 20 секунд, пока не появятся открытые (не дольше пяти
 * минут — дальше работает обычное обновление списка).
 */
let rolloverTimer = null;
function scheduleRollover() {
  clearTimeout(rolloverTimer);
  const delay = rolloverDelay(state.products, clock.now());
  rolloverTimer = setTimeout(() => rolloverCheck(0), delay ?? 20_000);
}

async function rolloverCheck(attempt) {
  await loadProducts();
  if (hasOpenProducts(state.products, clock.now()) || attempt >= 15) {
    await bootstrapQuotes();
    render();
    scheduleRollover();
    return;
  }
  rolloverTimer = setTimeout(() => rolloverCheck(attempt + 1), 20_000);
}

async function bootstrapQuotes() {
  // Первичное заполнение по REST, чтобы таблица не пустовала до первого снимка потока.
  // Каждая лестница ложится сразу: одна зависшая не держит остальные.
  await Promise.allSettled(
    state.products.map(async (p) => {
      const q = await fetchQuote(p.productId);
      if (!q) return;
      state.quotes.set(String(q.productId), q);
      state.lastQuoteAt = clock.now();
      if (!state.booted) render();
    }),
  );
}

async function loadOptions() {
  try {
    const surface = buildSurface(await fetchOptionTickers(), clock.now());
    // Меньше двух дат — это не снимок рынка: остаётся прошлый, пока не устареет.
    if (surface.expiries.length < 2) throw new Error('пришли без цен');
    state.surface = surface;
    state.lastOptionsAt = clock.now();
    clearError('опционы:');
  } catch (e) {
    pushError(`опционы: ${e.message}`);
  }
}

// Сбой загрузки истории повторяется через минуту, а не ждёт получасового
// обновления: без истории нет ни стратегии, ни метрик выхода Sell High.
let historyRetry = null;
async function loadHistory() {
  try {
    // Три сетки разной глубины: часовая покрывает несколько месяцев,
    // четырёхчасовая — больше года, дневная — всю доступную историю пары.
    const [h1, h4, d1] = await Promise.all([fetchKlines('60', 4), fetchKlines('240', 3), fetchKlines('D', 3)]);
    state.history = new History({ 60: h1, 240: h4, D: d1 });
    clearError('история цен:');
  } catch (e) {
    pushError(`история цен: ${e.message}`);
    if (!historyRetry) {
      historyRetry = setTimeout(() => {
        historyRetry = null;
        loadHistory().then(render);
      }, 60_000);
    }
  }
}

/**
 * Ставка T-bill. Файл ветки data — раз в шесть часов; пока он не отвечает или
 * протух — повтор через минуту, потом реже (до десяти минут), а рядом загружаются
 * SOFR и депозит Bybit. Порядок — в rates.js.
 */
let rateTimer = null;
async function loadTreasury(attempt = 0) {
  clearTimeout(rateTimer);
  const got = await refreshRate({
    load: { file: fetchTreasuryFile, sofr: fetchSofr, deposit: () => fetchRiskFree('USDT') },
    now: clock.now,
    attempt,
    needDeposit: state.bybitUsdt == null,
  });
  if (got.file) state.treasury = got.file;
  if (got.sofr) state.sofr = got.sofr;
  if (got.deposit != null) state.bybitUsdt = got.deposit;
  if (got.ok) {
    state.treasuryCached = got.file;
    try {
      localStorage.setItem(RATE_KEY, JSON.stringify(got.file));
    } catch {
      /* приватный режим */
    }
  }
  state.rateTried = true;
  rateTimer = setTimeout(() => loadTreasury(got.ok ? 0 : attempt + 1), got.retryMs);
  render();
}

function pushError(msg) {
  state.errors = [msg, ...state.errors.filter((m) => m !== msg)].slice(0, 3);
}

/** Источник снова ответил — его прежняя ошибка больше не актуальна. */
function clearError(prefix) {
  state.errors = state.errors.filter((m) => !m.startsWith(prefix));
}

/** Сводка с ветки data появляется, только если архив наполняют извне. */
async function loadRemoteStats() {
  if (!state.treasury?.hasStats) return;
  const s = await fetchAprStats();
  if (s?.kind !== 'share') return;
  state.stats = s;
  state.statsRemote = true;
}

// ───────────────────────────────────────────────────────── расчёт

const horizonDays = () => Number(ui.horizon) || 90;

/** Рабочая альтернативная ставка с названием источника; null — неизвестна. */
function currentRate() {
  return pickRate({
    typed: ui.rfOpp === '' || ui.rfOpp == null ? null : Number(ui.rfOpp) / 100,
    file: state.treasury,
    cached: state.treasuryCached,
    sofr: state.sofr,
    deposit: state.bybitUsdt,
    horizonDays: horizonDays(),
    now: clock.now(),
    pending: !state.rateTried,
  });
}

/**
 * VIP сейчас. По пятницам (UTC) VIP-оферты открыты всем, поэтому включаются сами.
 * Галочка в пятницу действует только на этот день: сохранённую настройку не меняет.
 */
function vipNow(now = clock.now()) {
  const d = new Date(now);
  const day = d.toISOString().slice(0, 10);
  const friday = d.getUTCDay() === 5;
  const off = friday && ui.vipOffDay === day;
  return { on: (Boolean(ui.vip) || friday) && !off, auto: friday && !ui.vip && !off, friday, day };
}

const isOpen = (key) => Boolean(ui.open[key]);

/** Себестоимость BTC по введённым параметрам покупки. */
function conversionBasis() {
  const price = Number(ui.convPrice);
  if (!(price > 0)) return null;
  if (!ui.convWasDual) return { basis: price, note: '' };
  const apy = Number(ui.convApy) / 100;
  const days = Number(ui.convDuration);
  if (!(apy > 0) || !(days > 0)) return { basis: price, note: 'процент Buy Low не учтён: не введена его ставка' };
  return { basis: basisFromConversion(price, apy, days), note: `страйк ${fmtUsd(price)} с учётом процента ${fmtPct(interestRate(apy, days), 2)}` };
}

/**
 * Кадр: все вычисления без DOM — в frame.js. Траекторный слой нужен не всегда:
 * без раскрытых фронтов, таблиц и задачи «Продать» он не считается вовсе.
 */
function computeCurrentFrame() {
  const info = conversionBasis();
  const fronts = isOpen('fronts') || isOpen('charts');
  const sells = ui.task === 'sell' || isOpen('sells');
  const frame = computeFrame(frameState, {
    products: state.products,
    quotes: state.quotes,
    now: clock.now(),
    spot: state.spot,
    surface: state.surface,
    optionsAt: state.lastOptionsAt,
    history: state.history,
    riskFree: state.rate?.rate ?? null,
    rate: state.rate,
    riskFreeBtc: state.riskFreeBtc,
    stats: state.stats,
    ui: { ...ui, vip: vipNow().on, mode: fronts ? ui.mode : 'single' },
    basis: sells ? (info?.basis ?? null) : null,
    sells,
    paths: fronts || isOpen('offers') || sells,
  });
  state.scenarioInfo = frame.scenarioInfo;
  state.varCurve = frame.varCurve;
  if (frameState.job) schedulePathJob();
  return frame;
}

/**
 * Фоновый пересчёт траекторного слоя — кусками через setTimeout, вне кадра.
 * Закончив, задача перерисовывает панель.
 */
let pathJobScheduled = false;
function schedulePathJob() {
  if (pathJobScheduled) return;
  pathJobScheduled = true;
  setTimeout(function step() {
    let done = false;
    try {
      done = runPathSlice(frameState);
    } catch (e) {
      pushError(`траектории: ${e.message}`);
      console.error('траектории', e);
      frameState.job = null;
      done = true;
    }
    if (!done) {
      setTimeout(step, 0);
      return;
    }
    pathJobScheduled = false;
    render();
  }, 0);
}

function sortRows(rows) {
  const key = ui.sort;
  if (key === 'edge') return [...rows].sort((a, b) => (b.pay?.edge ?? -Infinity) - (a.pay?.edge ?? -Infinity));
  const copy = [...rows];
  if (key === 'settle') return copy.sort((a, b) => a.timing.settle - b.timing.settle || b.aprEff - a.aprEff);
  // Риск сортируем по возрастанию: сверху самое осторожное.
  if (key === 'pConv' || key === 'pHorizon') return copy.sort((a, b) => (a[key] ?? 9) - (b[key] ?? 9));
  return copy.sort((a, b) => (b[key] ?? -Infinity) - (a[key] ?? -Infinity));
}

// ───────────────────────────────────────────────────────── ячейки таблиц

const BELOW_RF = '<span class="neg">ниже T-bill</span>';

const termCell = (r) => `${r.isVip ? '<span class="vip">VIP</span> ' : ''}${r.duration}`;

/** Перекос лестницы: соседний страйк того же продукта безопаснее и платит не меньше. */
function strikeCell(r) {
  if (!r.laddered) return fmtUsd(r.strike, r.strike % 1 ? 1 : 0);
  return `${fmtUsd(r.strike, r.strike % 1 ? 1 : 0)} <span class="flag" title="страйк ${fmtUsd(r.laddered.strike)} безопаснее и платит ${fmtPct(r.laddered.apy)} против ${fmtPct(r.apy)}">⚠</span>`;
}

/** Историческая вероятность вместе с весом выборки: тонкая приглушена. */
function histCell(r) {
  const value = r.pHistScaled ?? r.pHist;
  if (value == null) return DASH;
  const ind = r.histInfo?.independent;
  const thin = ind != null && ind < MIN_INDEPENDENT_WINDOWS;
  return `<span class="${thin ? 'muted' : ''}" title="независимых окон ${Math.round(ind ?? 0)}, без нормировки ${fmtPct(r.pHist)}">${fmtPct(value)}${thin ? ' · мало окон' : ''}</span>`;
}

/** Перцентиль доли платы среди собранного архивом. */
function percentileCell(r) {
  if (r.aprPercentile == null) return DASH;
  const p = Math.round(r.aprPercentile * 100);
  const sign = r.aprPercentileClamp === 'low' ? '≤' : r.aprPercentileClamp === 'high' ? '≥' : '';
  return `<span class="${p >= 75 ? 'pos' : p <= 25 ? 'neg' : ''}" title="${r.aprBucketN} ${plural(r.aprBucketN, 'наблюдение', 'наблюдения', 'наблюдений')} за ${r.aprBucketDays} дн.">${sign}${p}</span>`;
}

const paidCell = (r) => (r.pay == null ? DASH : `${fmtPct(r.pay.paid, 0)} / ${r.pay.need == null ? '—' : fmtPct(r.pay.need, 0)}`);
const edgeCell = (r) => (r.pay?.edge == null ? DASH : `<span class="${cls(r.pay.edge)}" title="погрешность ±${fmtPct(r.pay.edgeSd, 1)}">${fmtEdge(r.pay.edge)}</span>`);
const volEdgeCell = (r) => (r.belowRiskFree ? BELOW_RF : `<span class="${cls(r.volEdge)}">${fmtSigned(r.volEdge, 1)}</span>`);
const depthCell = (r, field, digits = 2) => (Number.isFinite(r.depth?.[field]) ? fmtPct(r.depth[field], digits) : DASH);
const stressCell = (r) => fmtPct(r.lossRN?.stress, 1);

/** Лимит биржи на страйк; в USDT у Buy Low, в BTC у Sell High. */
function limitCell(r) {
  if (!(r.maxInvest > 0)) return DASH;
  const text = r.direction === 'BuyLow' ? fmtUsd(r.maxInvest) : fmtBtc(r.maxInvest, 4);
  return r.fits === false ? `<span class="warn" title="введённая сумма не помещается">${text}</span>` : text;
}

/** Сколько ещё живёт котировка. */
function quoteCell(r) {
  if (!(r.quoteExpiresAt > 0)) return DASH;
  const left = (r.quoteExpiresAt - clock.now()) / 1000;
  return left < 0 ? '<span class="neg">истекла</span>' : `${left.toFixed(0)} с`;
}

/** Сколько циклов процента закроют разрыв с ценой покупки — и шанс продать раньше. */
function recoveryCell(r) {
  if (!r.recovery) return DASH;
  if (r.recovery.cycles === 0) return 'не нужно';
  const n = r.recovery.cycles == null ? 'больше 400' : `${r.recovery.cycles} · ${fmtSpan(Math.round(r.recovery.days))}`;
  return r.pExitHorizon == null ? n : `${n} <span class="muted">продадут раньше: ${fmtPct(r.pExitHorizon, 0)}</span>`;
}

/** Цена шага: сколько п.п. доходности за п.п. риска; только внутри срока. */
function stepCell(x) {
  return x == null || !Number.isFinite(x) ? DASH : x >= 100 ? '≫' : fmtUsd(x, 2);
}

const settleCell = (r) => fmtTime(r.timing.settle);
const closesCell = (r) => fmtTime(r.timing.subEnd);

// Третий элемент — колонка видна сразу; остальные — по кнопке «все колонки».
const BUY_COLUMNS = [
  ['Срок', termCell, 1],
  ['Страйк', strikeCell, 1],
  ['От цены', (r) => fmtSigned(r.moneyness, 1), 1],
  ['APR с блокировкой', (r) => fmtPct(r.aprEff, 1), 1],
  ['Шанс получить BTC', (r) => fmtPct(r.pConv, 1), 1],
  ['Платят / нужно', paidCell, 1],
  ['Преимущество, год', edgeCell, 1],
  ['Плохой исход, $', (r) => fmtUsd(r.money?.bad), 1],
  ['Процент, $', (r) => fmtUsd(r.money?.interest, 2), 1],
  ['Лимит, USDT', limitCell, 1],
  ['Сумма, USDT', (r) => fmtUsd(r.sum)],
  ['APR заявленный', (r) => fmtPct(r.apy)],
  ['APR в цикле', (r) => fmtPct(r.aprChained)],
  ['Перцентиль платы', percentileCell],
  ['Блокировка', (r) => fmtSpan(r.timing.lockDays)],
  ['Без процента', (r) => fmtSpan(r.timing.idleDays)],
  ['Шанс рыночный', (r) => fmtPct(r.pRN)],
  ['Шанс по истории', histCell],
  ['Риск за горизонт', (r) => fmtPct(r.pHorizon, 1)],
  ['Средняя потеря', (r) => depthCell(r, 'expected', 3)],
  ['Потеря при покупке BTC', (r) => depthCell(r, 'conditional')],
  ['Худшие 5\u00a0%', stressCell],
  ['σ рынка', (r) => fmtPct(r.sigma, 1)],
  ['σ оферты', (r) => (r.belowRiskFree ? BELOW_RF : fmtPct(r.offerVol, 1))],
  ['Премия σ', volEdgeCell],
  ['Премия к опционам, год', (r) => `<span class="${cls(r.edgeApr)}">${fmtSigned(r.edgeApr, 1)}</span>`],
  ['Ожидаемый чистый', (r) => `<span class="${cls(r.expNet)}">${fmtSigned(r.expNet, 1)}</span>`],
  ['BTC при покупке', (r) => fmtBtc(r.money?.btcIfConverted, 6)],
  ['Котировка', quoteCell],
  ['Подписка до', closesCell],
  ['Расчёт', settleCell],
];

const SELL_COLUMNS = [
  ['Срок', termCell, 1],
  ['Страйк', strikeCell, 1],
  ['От цены', (r) => fmtSigned(r.moneyness, 1), 1],
  ['APR с блокировкой', (r) => fmtPct(r.aprEff, 1), 1],
  ['Шанс продать', (r) => fmtPct(r.pConv, 1), 1],
  ['Платят / нужно', paidCell, 1],
  ['Шанс за горизонт', (r) => fmtPct(r.pExitHorizon, 1), 1],
  ['Прибыль к выходу', (r) => `<span class="${cls(r.profitAtExit)}">${fmtSigned(r.profitAtExit, 1)}</span>`, 1],
  ['К «держать BTC», $', (r) => `<span class="${cls(r.vsHold)}">${fmtUsd(r.vsHoldMoney)}</span>`, 1],
  ['Лимит, BTC', limitCell, 1],
  ['APR заявленный', (r) => fmtPct(r.apy)],
  ['APR в цикле', (r) => fmtPct(r.aprChained)],
  ['Блокировка', (r) => fmtSpan(r.timing.lockDays)],
  ['Порог безубытка', (r) => fmtUsd(r.breakeven, 0)],
  ['Запас', (r) => `<span class="${cls(r.cushion)}">${fmtSigned(r.cushion, 1)}</span>`],
  ['Выручка, USDT', (r) => fmtUsd(r.usdtIfSold)],
  ['Прибыль, USDT', (r) => `<span class="${cls(r.profitUsdt)}">${fmtUsd(r.profitUsdt)}</span>`],
  ['Прибыль за цикл', (r) => `<span class="${cls(r.profitPct)}">${fmtSigned(r.profitPct, 2)}</span>`],
  ['Лимитный ордер за горизонт', (r) => fmtPct(r.pTouchHorizon, 1)],
  ['Ждать, не дольше горизонта', (r) => waitSpan(r.expExitDays)],
  ['Прибыль × шанс, год', (r) => fmtPct(r.exitSpeed, 1)],
  ['К «держать», типично', (r) => `<span class="${cls(r.vsHoldMedian)}">${fmtSigned(r.vsHoldMedian, 1)}</span>`],
  ['Упущенный рост, худшие 5\u00a0%', stressCell],
  ['Премия σ', volEdgeCell],
  ['Циклов до безубытка', recoveryCell],
  ['Котировка', quoteCell],
  ['Подписка до', closesCell],
  ['Расчёт', settleCell],
];

const FRONTIER_COLUMNS = [
  ['Срок', termCell],
  ['Страйк', strikeCell],
  ['От цены', (r) => fmtSigned(r.moneyness, 1)],
  ['Шанс получить BTC', (r) => fmtPct(r.pConv, 1)],
  ['APR с блокировкой', (r) => fmtPct(r.aprEff, 1)],
  ['APR в цикле', (r) => fmtPct(r.aprChained, 1)],
  ['Риск за горизонт', (r) => fmtPct(r.pHorizon, 1)],
  ['Платят / нужно', paidCell],
  ['Преимущество, год', edgeCell],
  ['Цена шага внутри срока', (r) => stepCell(r.marginal)],
  ['Процент, $', (r) => fmtUsd(r.money?.interest, 2)],
  ['Расчёт', settleCell],
];

const EXIT_FRONT_COLUMNS = [
  ['Срок', termCell],
  ['Страйк', strikeCell],
  ['От цены', (r) => fmtSigned(r.moneyness, 1)],
  ['Прибыль к выходу', (r) => fmtSigned(r.profitAtExit, 1)],
  ['Шанс за горизонт', (r) => fmtPct(r.pExitHorizon, 1)],
  ['Лимитный ордер', (r) => fmtPct(r.pTouchHorizon, 1)],
  ['Циклов', (r) => (r.horizonInfo ? String(r.horizonInfo.cycles) : '—')],
  ['Ждать, не дольше горизонта', (r) => waitSpan(r.expExitDays)],
  ['Прибыль × шанс, год', (r) => fmtPct(r.exitSpeed, 1)],
  ['К «держать BTC»', (r) => `<span class="${cls(r.vsHold)}">${fmtSigned(r.vsHold, 1)}</span>`],
  ['Платят / нужно', paidCell],
  ['Цена шага внутри срока', (r) => stepCell(r.marginal)],
  ['Расчёт', settleCell],
];

/** Рост BTC, при котором стратегия лучше USDT и лучше смеси, — словами. */
function growthWords(g) {
  if (!g) return { usdt: '…', both: '…' };
  const lo = '−60', hi = '+120';
  const edge = (x) => (x === -Infinity ? `${lo}${NB}%` : x === Infinity ? `${hi}${NB}%` : fmtGrowth(x));
  return {
    usdt: g.usdtFrom == null ? `ни при каком до ${hi}${NB}%` : `от ${edge(g.usdtFrom)}`,
    both: g.from == null ? 'такого роста нет' : `от ${edge(g.from)} до ${edge(g.to)}`,
  };
}

const STRATEGY_COLUMNS = [
  ['Срок', termCell],
  ['Страйк', strikeCell],
  ['От цены', (r) => fmtSigned(r.moneyness, 1)],
  ['Закончить в BTC', (r) => fmtPct(r.stratRisk, 1)],
  ['Шанс за сделку', (r) => fmtPct(r.pRN, 1)],
  ['Итог, год', (r) => `<span class="${cls(r.stratGeo)}">${fmtSigned(r.stratGeo, 1)}</span>${r.growth?.se ? ` <span class="muted">±${fmtUsd(r.growth.se * 100, 0)}</span>` : ''}`],
  ['Худшие 5\u00a0%', (r) => fmtPct(r.growth?.worst, 0)],
  ['Лучше USDT при росте BTC', (r) => growthWords(r.growth).usdt],
  ['Лучше и USDT, и смеси', (r) => growthWords(r.growth).both],
  ['Смесь с тем же риском', (r) => (r.growth ? `${fmtPct(r.growth.mixShare, 0)} BTC → ${fmtSigned(r.growth.mixGeo, 1)}` : '…')],
  ['Среднее, год', (r) => fmtSigned(r.stratAnnual, 1)],
  ['Медиана, год', (r) => fmtSigned(r.strategy?.annualMedian, 1)],
  ['Циклов', (r) => (r.strategy ? String(r.strategy.cycles) : '—')],
  ['Платят / нужно', paidCell],
  ['Лимит, USDT', limitCell],
];

/** Таблица с обрезкой длинного хвоста и кнопкой «показать все». */
function renderTable(key, table, columns, rows, rowClass = () => '') {
  const all = columns.some((c) => c[2]) && !ui.cols[key] ? columns.filter((c) => c[2]) : columns;
  const shown = ui.expanded[key] ? rows : rows.slice(0, ROW_PREVIEW);
  setHtml(table.querySelector('thead'), `<tr>${all.map(([name]) => `<th>${name}</th>`).join('')}</tr>`);
  setHtml(
    table.querySelector('tbody'),
    shown.length
      ? shown.map((r) => `<tr class="${rowClass(r)}" data-product="${r.productId}">${all.map(([, fn]) => `<td>${fn(r)}</td>`).join('')}</tr>`).join('')
      : `<tr><td colspan="${all.length}" class="muted">пусто</td></tr>`,
  );
  const more = document.querySelector(`[data-more="${key}"]`);
  if (more) {
    more.hidden = rows.length <= ROW_PREVIEW;
    more.textContent = ui.expanded[key] ? `Свернуть до ${ROW_PREVIEW} строк` : `Показать все ${rows.length}`;
  }
  const cols = document.querySelector(`[data-cols="${key}"]`);
  if (cols) cols.textContent = ui.cols[key] ? 'Только главные колонки' : `Все колонки: ${columns.length}`;
}

// ───────────────────────────────────────────────────────── отрисовка

/** Сохранённые сроки — к сегодняшним продуктам; рассчитавшиеся снимаются. */
function syncTerms() {
  const res = reviveTerms({ saved: ui.terms, legacy: ui.durations, products: state.products });
  if (!res.ready) return;
  if (res.dropped.length) state.termsDropped = res.dropped.map((k) => (k.startsWith('s:') ? k.slice(8).split('-').reverse().join('.') : k.replace(/^d:/, '')));
  if (ui.durations.length || res.terms.length !== ui.terms.length) {
    ui.terms = res.terms;
    ui.durations = [];
    savePrefs();
  }
}

function renderTerms() {
  const list = listTerms(state.products);
  const chip = (key, label, on) => `<button class="chip${on ? ' on' : ''}" data-term="${key}" aria-pressed="${on}">${label}</button>`;
  setHtml($('durations'), chip('', 'все', !ui.terms.length) + list.map((t) => chip(t.key, t.label, ui.terms.includes(t.key))).join(''));
  setHtml($('terms-note'), state.termsDropped.length ? `Снят с фильтра, на бирже его уже нет: ${state.termsDropped.join(', ')}` : '');
  // Подсказки к полю «срок той оферты» — из тех же продуктов.
  setHtml($('conv-duration-list'), list.map((t) => `<option value="${Number(t.days.toFixed(4))}">${t.label}</option>`).join(''));
}

function renderHead(frame) {
  $('spot').textContent = state.spot ? `${fmtUsd(state.spot)}${NB}$` : '—';
  const dot = $('ws-dot');
  const age = state.lastQuoteAt ? (clock.now() - state.lastQuoteAt) / 1000 : null;
  const { stale = 0, total = 0, options = false } = frame?.freshness ?? {};
  let tone = '';
  let text = 'котировок пока нет';
  if (options) [tone, text] = ['warn', 'опционы устарели'];
  else if (total && stale >= total) [tone, text] = ['bad', 'котировки устарели'];
  else if (stale) [tone, text] = ['warn', `устарели ${stale} из ${total}`];
  else if (age != null && age < 60 && total) [tone, text] = ['live', 'котировки живые'];
  else if (age != null) [tone, text] = ['warn', 'поток молчит'];
  dot.className = `dot ${tone}`;
  $('ws-text').textContent = text;
  const w = subscriptionWindow(state.products, frame?.decision?.best?.productId ?? null, clock.now());
  const closes = $('closes');
  closes.textContent = w ? `${w.product ? `подписка на ${termName(w.product.duration)} закроется` : 'окно закроется'} через ${fmtSpan((w.at - clock.now()) / MS_DAY)}` : '';
  // У 8-часового окно своё, на часы раньше остальных: оно в подсказке.
  const by = new Map();
  for (const p of state.products) if (p.status === 'Available' && Number(p.subscribeEndAt) > clock.now()) by.set(Number(p.subscribeEndAt), [...new Set([...(by.get(Number(p.subscribeEndAt)) ?? []), termName(p.duration)])]);
  closes.title = [...by.entries()].sort((a, b) => a[0] - b[0]).map(([at, names]) => `${listWords(names)}: до ${fmtTime(at)}`).join('\n');
}

/**
 * Чего ещё ждёт запуск; пусто — всё пришло. По части лестниц решать рано: на полсекунды
 * вспыхнуло бы «не окупается ничего». Отказавший источник запуск не держит: booted.
 */
function loadingWhat() {
  if (!state.rate && !state.rateTried) return state.booted || (state.surface && quotesFull()) ? 'Загружается ставка T-bill' : 'Загружаются котировки';
  return state.booted || (state.surface && state.spot && quotesFull()) ? '' : 'Загружаются котировки';
}
const quotesFull = () => state.products.length > 0 && state.products.every((p) => p.status !== 'Available' || state.quotes.has(String(p.productId)));

function renderHero(frame) {
  const w = decisionWords(frame, ui);
  const waiting = loadingWhat();
  const loading = waiting !== '';
  $('hero').dataset.tone = loading ? 'off' : w.tone;
  $('d-status').textContent = loading ? waiting : w.status;
  $('d-eye').textContent = w.eye;
  $('d-big').textContent = loading ? '…' : w.big;
  $('d-cap').textContent = loading ? '' : w.cap;
  setHtml($('d-todo'), loading ? 'Идёт расчёт' : w.todo.join('<br>'));
  $('d-act').textContent = loading ? '' : w.act;
  const scale = scaleHtml(frame, ui);
  $('scale-box').hidden = loading || !scale;
  if (scale) setHtml($('scale'), scale);
  const list = facts(frame, ui, { rate: state.rate, histVol: frame.histVol });
  setHtml($('facts'), loading ? '' : list.map((f) => `<div><h4>${f.name}</h4><b>${f.value}</b><p class="${f.warn ? 'warn' : ''}">${f.text}</p></div>`).join(''));
}

/** Переключатель задач и поля, которые относятся к выбранной. */
function applyTask() {
  for (const b of document.querySelectorAll('[data-task]')) b.setAttribute('aria-pressed', String(b.dataset.task === ui.task));
  for (const el of document.querySelectorAll('[data-for]')) {
    el.hidden = !el.dataset.for.split(' ').includes(ui.task) || (el.hasAttribute('data-dual') && !ui.convWasDual);
  }
}

function renderTask(frame) {
  const line = $('basis-line');
  const info = ui.task === 'sell' ? conversionBasis() : null;
  line.hidden = !info;
  if (info) {
    const gap = state.spot ? state.spot / info.basis - 1 : null;
    line.textContent = `BTC достался по ${fmtUsd(info.basis)}${info.note ? ` (${info.note})` : ''}` + (gap == null ? '' : `, сейчас цена ${gap < 0 ? 'ниже' : 'выше'} на ${fmtPct(Math.abs(gap), 1)}.`);
  }
  if (ui.task !== 'sell') state.taskShown = null;
  if (ui.task === 'park') return setHtml($('task-body'), parkHtml(frame, ui));
  if (ui.task === 'buy') return setHtml($('task-body'), buyHtml(frame, ui, state.spot));
  // Продажа считается по траекториям: пока слой не готов, на
  // экране остаётся прошлый ответ этой же задачи.
  const key = `sell|${frame.basis}|${ui.horizon}`;
  const historyFailed = state.errors.some((e) => e.startsWith('история цен'));
  if (frame.ready || state.taskShown !== key) setHtml($('task-body'), sellHtml(frame, ui, state.spot, { historyFailed }));
  state.taskShown = frame.ready ? key : state.taskShown === key ? key : null;
  return undefined;
}

function renderSettings() {
  const v = vipNow();
  $('vip').checked = v.on;
  $('vip-note').textContent = v.auto ? '— пятница, открыты всем' : v.friday && !v.on ? '— сегодня открыты всем, выключены вами' : '';
  const own = [
    ui.horizon !== '90' ? `горизонт ${ui.horizon} дней` : '',
    v.on ? (v.auto ? 'VIP открыты: пятница' : 'VIP включены') : '',
    ui.rfOpp !== '' ? `ставка ${fmtPct(Number(ui.rfOpp) / 100, 2)}` : '',
    ui.cagr !== '' ? `рост BTC ${fmtPct(Number(ui.cagr) / 100, 1)}` : '',
    ui.measure !== 'max' ? 'своя мера вероятности' : '',
    ui.terms.length ? `сроки: ${ui.terms.length}` : '',
  ].filter(Boolean);
  $('settings-note').textContent = own.length ? `— ${own.join(', ')}` : '';
  $('cagr').placeholder = 'без прогноза';
  $('rf-opp').placeholder = state.rate && state.rate.source !== 'typed' ? `авто: ${fmtUsd(state.rate.rate * 100, 2)}` : 'авто';
}

// ───────────────────────────────────────────────────────── фронты и стратегия

function applyMode() {
  for (const b of document.querySelectorAll('[data-mode]')) b.setAttribute('aria-pressed', String(b.dataset.mode === ui.mode));
  const strategy = ui.mode === 'strategy';
  $('best-panel').hidden = strategy;
  $('strategy-panel').hidden = !strategy;
  $('mode-note').textContent = strategy
    ? `Одна и та же оферта повторяется, пока цена не уйдёт ниже страйка; дальше BTC держится до конца ${ui.horizon} дней.`
    : 'Сегодняшняя покупка: процент с учётом блокировки против шанса получить BTC. Это карта рынка, а не совет: совет — вверху страницы. Ставка при покупке может сдвинуться до 5\u00a0%.';
}

const whyLine = (r) => `<div class="why">${r.isVip ? '<span class="vip">VIP</span> ' : ''}${r.bestTag ?? ''}</div>`;

function cardFor(r) {
  return `
    <article class="card" data-product="${r.productId}">
      ${whyLine(r)}
      <div class="apr">${fmtPct(r.aprEff, 1)}<small>${termName(r.duration)}, страйк ${fmtUsd(r.strike)} (${fmtSigned(r.moneyness, 1)})</small></div>
      <dl class="kv">
        <dt>Шанс получить BTC</dt><dd>${fmtPct(r.pConv, 1)}</dd>
        <dt>Платят / нужно</dt><dd>${paidCell(r)}</dd>
        <dt>Преимущество, год</dt><dd>${edgeCell(r)}</dd>
        <dt>Процент</dt><dd>${fmtMoney(r.money?.interest)}</dd>
        <dt>Плохой исход</dt><dd>${fmtMoney(r.money?.bad == null ? null : -r.money.bad)}</dd>
        <dt>Риск за ${ui.horizon} дней</dt><dd>${fmtPct(r.pHorizon, 0)}</dd>
        <dt>Лимит, USDT</dt><dd>${limitCell(r)}</dd>
      </dl>
    </article>`;
}

function strategyCardFor(r) {
  const g = growthWords(r.growth);
  return `
    <article class="card" data-product="${r.productId}">
      ${whyLine(r)}
      <div class="apr">${fmtSigned(r.stratGeo, 1)}<small>в год${r.growth?.se ? `, ошибка ±${fmtUsd(r.growth.se * 100, 0)}${NB}п.п.` : ''} · ${termName(r.duration)}, страйк ${fmtUsd(r.strike)}</small></div>
      <dl class="kv">
        <dt>Закончить в BTC</dt><dd>${fmtPct(r.stratRisk, 1)}</dd>
        <dt>Худшие 5${NB}% за горизонт</dt><dd>${fmtPct(r.growth?.worst, 0)}</dd>
        <dt>Лучше USDT при росте BTC</dt><dd>${g.usdt}</dd>
        <dt>Лучше и USDT, и смеси</dt><dd>${g.both}</dd>
        <dt>Платят / нужно</dt><dd>${paidCell(r)}</dd>
        <dt>Лимит, USDT</dt><dd>${limitCell(r)}</dd>
      </dl>
    </article>`;
}

const ANCHORS = {
  edge: ['Наибольшее преимущество', (v) => fmtEdge(v), 'в год к T-bill'],
  paid: ['Больше всего платят за риск', (v) => fmtPct(v, 0), 'рыночной платы'],
  money: ['Ближе всех к цене опциона', (v) => fmtSigned(v, 1), 'в год'],
  expected: ['Лучшее матожидание по истории', (v) => fmtSigned(v, 1), 'в год'],
  yield: ['Самый высокий процент', (v) => fmtPct(v, 0), 'годовых'],
};
const EXIT_ANCHORS = {
  hold: ['Меньше всего теряет к удержанию', (v) => fmtSigned(v, 1), 'от сегодняшней цены'],
  median: ['Лучший типичный исход к удержанию', (v) => fmtSigned(v, 1), 'от сегодняшней цены'],
  paid: ['Больше всего платят за риск', (v) => fmtPct(v, 0), 'рыночной платы'],
};

function anchorsHtml(meta, anchors, line) {
  return Object.entries(meta)
    .map(([id, [title, fmt, unit]]) => {
      const a = anchors?.[id];
      if (!a) return '';
      const r = a.row;
      return `
      <article class="anchor" data-product="${r.productId}">
        <div class="anchor-title">${title}${a.dominator ? ' · вне фронта' : ''}</div>
        <div class="anchor-value">${fmt(a.value)} <span class="soft sm">${a.belowAlt ? 'ниже T-bill' : unit}</span></div>
        <div class="anchor-line">${r.isVip ? 'VIP ' : ''}${termName(r.duration)}, страйк ${fmtUsd(r.strike)}</div>
        <div class="anchor-line soft">${line(r)}</div>
      </article>`;
    })
    .join('') || '<p class="empty">Выбирать не из чего</p>';
}

function renderFronts(frame) {
  if (ui.mode === 'strategy') return renderStrategy(frame);
  setHtml($('best'), frame.best.map(cardFor).join('') || `<p class="empty">С шансом до ${fmtLimit(ui.maxP)} оферт на фронте нет</p>`);
  setHtml($('anchors'), anchorsHtml(ANCHORS, frame.anchors, (r) => `шанс ${fmtPct(r.pConv, 0)}, платят ${paidCell(r)}`));
  renderTable('frontier', $('frontier-table'), FRONTIER_COLUMNS, frame.frontier);
  const below = frame.buy.filter((r) => r.belowAlt && !isStale(r)).length;
  const tight = frame.buy.filter((r) => r.fits === false).length;
  $('frontier-note').textContent = [
    below ? `Платят меньше T-bill и сюда не попали: ${below}.` : '',
    tight ? `Не помещается ваша сумма: ${tight}.` : '',
    'Цена шага — сколько процентных пунктов APR добавляет пункт шанса; между сроками её не считают.',
  ].filter(Boolean).join(' ');
  return undefined;
}

function renderStrategy(frame) {
  const s = frame.strategy;
  const H = frame.horizonDays;
  const lead = !state.history
    ? state.errors.some((e) => e.startsWith('история цен')) ? 'История цен не загрузилась, повтор через минуту' : 'История цен ещё загружается'
    : !s
      ? 'Считаются траектории…'
      : {
          history: 'Истории цен не хватает на этот горизонт',
          options: frame.missing === 'котировки устарели' ? 'Котировки устарели — сравнивать нечего' : frame.missing ? `Совета нет: ${frame.missing}` : 'Нет свежих цен опционов — сравнивать не с чем',
          thin: `Фронт стратегии на ${H} дней не строится: в истории всего ${Math.round(s.scenario?.independent ?? 0)} независимых отрезков такой длины, нужно хотя бы ${MIN_STRATEGY_SPANS}. Порядок оферт решал бы случай`,
          horizon: `Все сроки длиннее горизонта: за ${H} дней ни одна оферта не рассчитается`,
          usdt: `Держать USDT под ${fmtPct(s.usdtGeo, 2)}: за ${H} дней лучше нет ни одной оферты`,
        }[s.reason] ?? `Лучше USDT под ${fmtPct(s.usdtGeo, 2)} за ${H} дней: ${s.rows.length} ${plural(s.rows.length, 'оферта', 'оферты', 'оферт')} на фронте`;
  $('strategy-lead').textContent = lead;
  const usdt = s?.reason === 'usdt';
  const rows = usdt ? s.near : (s?.rows ?? []);
  setHtml($('strategy-best'), (usdt ? s.near : (frame.strategyCards ?? [])).map(strategyCardFor).join(''));
  $('strategy-title').textContent = usdt ? 'Ближе всех к USDT' : 'Весь фронт стратегии';
  $('strategy-title').hidden = !rows.length;
  $('strategy-table').parentElement.hidden = !rows.length;
  renderTable('strategy', $('strategy-table'), STRATEGY_COLUMNS, rows);
  const note = [];
  if (s) {
    if (s.btcAnnual != null) {
      note.push(`Для сравнения на тех же траекториях: USDT ${fmtPct(s.usdtGeo, 2)} в год, BTC в среднем ${fmtSigned(s.btcAnnual, 1)}, типичный исход ${fmtSigned(s.btcAnnualMedian, 0)}.`);
      const line = fmtSigned(s.scenario?.growth, 0);
      note.push(
        state.scenarioInfo?.typed
          ? `Рост BTC ${line} в год задан вами: это рост центральной линии, средняя цена при таком разбросе растёт быстрее.`
          : 'Без прогноза: средняя цена BTC как в опционах.',
      );
      if (rows.length && !state.scenarioInfo?.typed) {
        note.push(`«При росте BTC» в карточках — рост центральной линии, как в настройках. Без прогноза она ${line} в год при средней цене ${fmtSigned(s.btcAnnual, 1)}: глубокие падения тянут её вниз сильнее, чем такие же росты — вверх.`);
      }
    }
    if (s.skipped.length) note.push(`Не участвуют, расчёт позже горизонта: ${listWords(s.skipped.map((x) => termName(x.duration)))}.`);
    if (s.scenario) note.push(`Траекторий ${fmtUsd(s.scenario.paths)}, независимых отрезков истории — около ${Math.round(s.scenario.independent)}.`);
  }
  $('strategy-note').textContent = note.join(' ');
}

function renderCharts(frame) {
  const strategy = ui.mode === 'strategy' && frame.strategy?.scenario && frame.strategy.reason !== 'thin';
  const durations = [...new Set(state.products.map((p) => p.duration))].sort((a, b) => parseDuration(a) - parseDuration(b));
  $('scatter-title').textContent = strategy ? `Итог стратегии и шанс закончить ${ui.horizon} дней в BTC` : 'Процент и шанс получить BTC';
  $('scatter-hint').textContent = 'Линия — фронт: лучше сразу по обеим осям оферты нет.';
  scatterChart($('scatter'), frame.buy, strategy
    ? { durations, onHover: showTip, xKey: 'stratRisk', yKey: 'stratGeo', frontKey: 'stratPareto', xLabel: 'шанс закончить в BTC', yLabel: 'итог, годовых', showThreshold: false }
    : { durations, maxP: ui.maxP, onHover: showTip, xLabel: 'шанс получить BTC', yLabel: 'APR с учётом блокировки' });
  const p = state.ladderShown;
  ladderChart($('ladder'), frame.all.filter((r) => r.productId === p?.productId), { title: p ? `${termName(p.duration)}${p.isVipProduct ? ' · VIP' : ''}` : '', onHover: showTip });
}

/** Продукт на графике: выбранный, после переката — такой же новый; выбора не было — лучший. */
function pickLadder(frame) {
  const best = frame.decision.best ?? frame.decision.near[0] ?? frame.all?.[0];
  const fallback = state.products.find((x) => x.productId === best?.productId) ?? null;
  const { wanted, shown } = followLadder({ products: state.products, wanted: state.ladder, now: clock.now(), fallback });
  state.ladder = wanted;
  state.ladderShown = shown;
}

function renderOffers(frame) {
  const dim = (r) => (isStale(r) || r.belowAlt || r.fits === false ? 'dim' : r.pareto ? 'pareto' : '');
  renderTable('buy', $('buy-table'), BUY_COLUMNS, sortRows(frame.buy), dim);
  const bent = frame.buy.filter((r) => r.laddered).length;
  $('buy-note').textContent =
    `Приглушены устаревшие, ниже T-bill и те, куда не помещается сумма.` + (bent ? ` ⚠ — у ${bent} ${plural(bent, 'оферты', 'оферт', 'оферт')} есть соседний страйк безопаснее и не дешевле.` : '');
}

function renderSells(frame) {
  const rows = frame.analyzed ?? [...frame.sell].sort((a, b) => (b.pay?.edge ?? -Infinity) - (a.pay?.edge ?? -Infinity));
  $('exit-box').hidden = !frame.exitFront;
  if (frame.exitFront) {
    setHtml($('exit-anchors'), anchorsHtml(EXIT_ANCHORS, frame.exitAnchors, (r) => `прибыль ${fmtSigned(r.profitAtExit, 1)}, шанс ${fmtPct(r.pExitHorizon, 0)}`));
    renderTable('exitfront', $('exit-front-table'), EXIT_FRONT_COLUMNS, frame.exitFront);
    const late = frame.analyzed.filter((r) => r.profitable && r.horizonInfo?.cycles === 0).length;
    const b = frame.analyzed.baseline;
    $('exit-front-note').textContent = [
      late ? `Безубыточных, но с расчётом позже ${ui.horizon} дней: ${late}.` : '',
      b ? `«Держать BTC» за это время — ${fmtSigned(b.gross - 1, 1)} от сегодняшней цены в среднем.` : '',
    ].filter(Boolean).join(' ');
  }
  renderTable('sell', $('sell-table'), SELL_COLUMNS, rows, (r) => (isStale(r) || r.fits === false || r.profitable === false ? 'dim' : r.sellPareto ? 'pareto' : ''));
}

// ───────────────────────────────────────────────────────── состояние данных

/** Сколько котировок устарело и годятся ли опционы. */
function freshness(frame) {
  const buy = frame.buy ?? [];
  const sell = frame.sell ?? [];
  return {
    stale: (buy.staleCount || 0) + (sell.staleCount || 0),
    total: buy.length + sell.length,
    options: Boolean(buy.optionsStale || sell.optionsStale) && buy.length + sell.length > 0,
  };
}

function renderState(frame) {
  const { stale, total, options } = frame.freshness;
  const age = state.lastOptionsAt ? Math.round((clock.now() - state.lastOptionsAt) / 60_000) : null;
  const lines = [];
  if (frame.bare?.length && !options) lines.push(`Нет цен опционов для сроков: ${frame.bare.map(termName).join(', ')}.`);
  if (options) lines.push(`Опционы устарели: ${age == null ? 'снимка нет' : `снимок ${age} мин назад`}, порог ${OPTIONS_MAX_AGE_MS / 60_000} мин. Советы приостановлены.`);
  if (stale) lines.push(stale >= total ? 'Устарели все котировки, советы приостановлены.' : `Устарели ${stale} котировок из ${total}, в советы они не идут.`);
  if (state.rate?.warn) lines.push(`${state.rate.label}: ${state.rate.warn}.`);
  if (!lines.length) lines.push(total ? `Котировки живые: ${total} оферт.` : 'Оферт пока нет.');
  $('stale-short').textContent = options || stale || state.rate?.warn || state.errors.length ? '— есть замечания' : '— всё свежее';
  if (!isOpen('diag')) return;
  $('stale-banner').textContent = lines.join(' ');

  const parts = [`продуктов ${state.products.length}`, `котировок ${state.quotes.size}`];
  if (spotWatch.quiet(clock.now())) parts.push('цена BTC — запросами: поток молчит');
  if (state.surface) parts.push(`дат опционов ${state.surface.expiries.length}`);
  if (state.lastOptionsAt) parts.push(`опционы от ${fmtTime(state.lastOptionsAt)}`);
  if (state.history) {
    const span = (k) => {
      const s = state.history.raw[k];
      return s?.series?.length ? `${Math.round((s.series.length * s.stepMs) / MS_DAY)} дн.` : '—';
    };
    parts.push(`история: часы ${span(60)}, 4 часа ${span(240)}, дни ${span('D')}`);
  } else parts.push('история загружается');
  if (state.rate) parts.push(`ставка ${fmtPct(state.rate.rate, 2)}: ${state.rate.label}${state.rate.date ? ` от ${state.rate.date}` : ''}`);
  if (state.bybitUsdt != null) parts.push(`депозит Bybit: USDT ${fmtPct(state.bybitUsdt, 2)}`);
  if (state.riskFreeBtc != null) parts.push(`BTC ${fmtPct(state.riskFreeBtc, 2)}`);
  if (state.varCurve?.repaired) parts.push(`починено провалов кривой волатильности ${state.varCurve.repaired}`);
  if (state.archiveBlocked) parts.push('архив ставок ждёт, пока закроют вкладку со старой версией панели');
  else if (state.stats?.kind === 'share') {
    const n = Object.keys(state.stats.buckets).length;
    parts.push(`архив платы за риск: ${state.stats.days} дн.${n ? '' : ', перцентиль появится после трёх разных дней'}`);
  } else parts.push(state.archiveOpening ? 'архив открывается' : state.archive ? 'архив платы за риск копится' : 'архив недоступен');
  if (Math.abs(clock.skew) > 30_000) parts.push(`часы компьютера ${clock.skew < 0 ? 'спешат' : 'отстают'} на ${Math.round(Math.abs(clock.skew) / 1000)} с, время взято с Bybit`);
  parts.push(ui.tz === 'utc' ? 'время UTC' : 'время местное');
  setHtml($('diag'), parts.join(' · ') + (state.errors.length ? `<br><span class="neg">${state.errors.join(' · ')}</span>` : ''));
}

let renderScheduled = false;
function render() {
  if (renderScheduled) return;
  renderScheduled = true;
  // Именно setTimeout, а не requestAnimationFrame: в фоновой вкладке кадры не
  // компонуются, и панель переставала бы обновляться, пока на неё не посмотрят.
  setTimeout(() => {
    renderScheduled = false;
    // Каждый блок рисуется в своей защите: падает только пострадавший.
    const step = (name, fn) => {
      try {
        return fn();
      } catch (e) {
        pushError(`${name}: ${e.message}`);
        console.error(name, e);
        return null;
      }
    };
    state.rate = step('альтернативная ставка', currentRate);
    const frame = step('расчёт', computeCurrentFrame);
    if (!frame) {
      step('состояние', () => renderState({ freshness: { stale: 0, total: 0, options: false } }));
      return;
    }
    frame.freshness = freshness(frame);
    state.frame = frame;
    step('шапка', () => renderHead(frame));
    step('решение', () => renderHero(frame));
    step('задача', () => renderTask(frame));
    step('настройки', renderSettings);
    step('почему', () => setHtml($('why'), whyHtml(frame, ui)));
    $('buy-count').textContent = frame.buy.length ? `— ${frame.buy.length}` : '';
    $('sell-count').textContent = frame.sell.length ? `— ${frame.sell.length}` : '';
    // Разделы с траекториями рисуются, когда слой готов для текущих входов: пока
    // фоновая задача считает, на экране остаётся прошлый кадр.
    if (frame.ready) {
      step('график: продукт', () => pickLadder(frame));
      if (isOpen('fronts')) step('фронты', () => renderFronts(frame));
      if (isOpen('charts')) step('графики', () => renderCharts(frame));
      if (isOpen('offers')) step('оферты Buy Low', () => renderOffers(frame));
      if (isOpen('sells')) step('оферты Sell High', () => renderSells(frame));
    } else if (isOpen('fronts') && ui.mode === 'strategy' && !$('strategy-lead').textContent) {
      step('стратегия', () => renderStrategy(frame));
    }
    // Архив пополняется тем же срезом, который только что показан, не чаще раза в
    // 10 минут. Пишется весь рынок, а не выбранные сроки.
    step('архив', () => {
      if (state.archive && frame.all.length) state.archive.sample([...frame.all, ...frame.allSell]);
    });
    step('состояние', () => renderState(frame));
  }, 0);
}

// ───────────────────────────────────────────────────────── подсказка

function showTip(row, event) {
  const node = $('tip');
  node.hidden = !row;
  if (!row) return;
  node.innerHTML =
    `<b>${row.isVip ? 'VIP ' : ''}${termName(row.duration)}, страйк ${fmtUsd(row.strike)}</b><br>` +
    `APR с блокировкой ${fmtPct(row.aprEff, 1)}, заявлен ${fmtPct(row.apy, 1)}<br>` +
    `шанс по опционам ${fmtPct(row.pRN, 1)}, по истории ${fmtPct(row.pHistScaled ?? row.pHist, 1)}<br>` +
    `платят ${fmtPct(row.pay?.paid, 0)}, нужно ${fmtPct(row.pay?.need, 0)}`;
  node.style.left = `${Math.max(8, Math.min(event.clientX + 14, window.innerWidth - 300))}px`;
  node.style.top = `${Math.min(event.clientY + 14, window.innerHeight - 120)}px`;
}

// ───────────────────────────────────────────────────────── события интерфейса

function bindControls() {
  const set = (key, value) => {
    ui[key] = value;
    savePrefs();
    render();
  };
  for (const [id, key] of [
    ['amount', 'amount'],
    ['bad', 'bad'],
    ['buy-price', 'buyPrice'],
    ['conv-price', 'convPrice'],
    ['conv-qty', 'convQty'],
    ['conv-apy', 'convApy'],
    ['conv-duration', 'convDuration'],
    ['cagr', 'cagr'],
    ['rf-opp', 'rfOpp'],
  ]) {
    $(id).value = ui[key] ?? '';
    $(id).oninput = (e) => set(key, e.target.value);
  }

  $('maxp').value = ui.maxP * 100;
  $('maxp-view').textContent = fmtLimit(ui.maxP);
  $('maxp').oninput = (e) => {
    const p = Number(e.target.value) / 100;
    $('maxp-view').textContent = fmtLimit(p);
    set('maxP', p);
  };

  $('vip').onchange = (e) => {
    const v = vipNow();
    if (v.friday) {
      // В пятницу галочка меняет только этот день, настройка остаётся.
      ui.vipOffDay = e.target.checked ? '' : v.day;
    } else ui.vip = e.target.checked;
    savePrefs();
    render();
  };

  for (const [id, key] of [['measure', 'measure'], ['sort', 'sort'], ['horizon', 'horizon']]) {
    $(id).value = ui[key];
    $(id).onchange = (e) => {
      set(key, e.target.value);
      applyMode();
    };
  }

  $('conv-was-dual').checked = ui.convWasDual;
  $('conv-was-dual').onchange = (e) => {
    set('convWasDual', e.target.checked);
    applyTask();
  };

  const tzText = () => ($('tz-toggle').textContent = ui.tz === 'utc' ? 'UTC' : 'местное');
  tzText();
  $('tz-toggle').onclick = () => {
    set('tz', ui.tz === 'utc' ? 'local' : 'utc');
    tzText();
  };

  // Тема уже стоит: её ставит ранний скрипт из <head> вместе с вечерним правилом
  // (с 20:00 до 07:00 — тёмная). Присваивать её из ui.theme здесь нельзя — это
  // отменило бы правило.
  const themeText = () => ($('theme-toggle').textContent = document.documentElement.dataset.theme === 'dark' ? 'Светлая' : 'Тёмная');
  themeText();
  $('theme-toggle').onclick = () => {
    const next = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
    document.documentElement.dataset.theme = next;
    themeText();
    // Вечерний выбор НЕ попадает в ui: настройки сохраняются целиком и при любой
    // другой правке, и вечерняя тема уехала бы в постоянную память заодно с ней.
    if (window.__theme.remember(next)) {
      ui.theme = next;
      savePrefs();
    }
  };

  // Раскрытые разделы помнятся; закрытые не считаются и не рисуются.
  for (const d of document.querySelectorAll('details[data-open]')) {
    d.open = isOpen(d.dataset.open);
    d.addEventListener('toggle', () => {
      if (isOpen(d.dataset.open) === d.open) return;
      ui.open[d.dataset.open] = d.open;
      savePrefs();
      render();
    });
  }
  // Ссылка на свёрнутый раздел раскрывает его.
  const reveal = () => {
    const d = location.hash.length > 1 ? document.getElementById(location.hash.slice(1)) : null;
    if (d?.tagName === 'DETAILS') d.open = true;
  };
  addEventListener('hashchange', reveal);
  reveal();

  document.body.addEventListener('click', (e) => {
    const hit = (sel) => e.target.closest(sel);
    let el;
    if ((el = hit('[data-task]'))) {
      set('task', el.dataset.task);
      applyTask();
    } else if ((el = hit('[data-mode]'))) {
      set('mode', el.dataset.mode);
      applyMode();
    } else if ((el = hit('[data-term]'))) {
      const k = el.dataset.term;
      state.termsDropped = [];
      set('terms', !k ? [] : ui.terms.includes(k) ? ui.terms.filter((x) => x !== k) : [...ui.terms, k]);
      renderTerms();
    } else if ((el = hit('[data-more]'))) {
      ui.expanded[el.dataset.more] = !ui.expanded[el.dataset.more];
      set('expanded', ui.expanded);
    } else if ((el = hit('[data-cols]'))) {
      ui.cols[el.dataset.cols] = !ui.cols[el.dataset.cols];
      set('cols', ui.cols);
    } else if ((el = hit('[data-product]'))) {
      // Щелчок по строке или карточке переключает график лестницы на этот продукт.
      state.ladder = state.products.find((p) => p.productId === el.dataset.product) ?? state.ladder;
      render();
    }
  });

  applyTask();
  applyMode();
}

// ───────────────────────────────────────────────────────── запуск

/**
 * Проверка, что модули приехали одной версией. Браузер кэширует каждый файл
 * отдельно, и свежий app.js может встретиться со старым модулем: числа останутся
 * правдоподобными, а формулы — вчерашними. Проверяется поведением, а не номером.
 */
function checkModuleConsistency() {
  const problems = [];
  const far = needShare('BuyLow', 36, 0.1);
  if (!(far?.need > 0) || needShare('BuyLow', 200, 0.1) !== null) problems.push('pay.js');
  if (typeof smileTail !== 'function') problems.push('smile.js');
  // Рабочая ставка без единого источника — неизвестна, а не ноль.
  if (pickRate({ horizonDays: 90, now: clock.now() }) !== null) problems.push('rates.js');
  if (problems.length) {
    pushError(`несогласованные модули (${problems.join(', ')}) — обновите страницу с очисткой кэша`);
    console.error('Несогласованные модули:', problems);
  }
}

async function main() {
  loadPrefs();
  bindControls();
  checkModuleConsistency();

  // Каждый источник загружается сам по себе, и страница рисуется по мере прихода:
  // зависший запрос не держит остальные. Предел ожидания — в rates.js (timedFetch).
  const paint = () => render();
  fetchSpot().then((p) => (state.spot ??= p)).catch(() => {}).then(paint);
  loadTreasury().then(loadRemoteStats);
  fetchRiskFree('USDT').then((r) => (state.bybitUsdt = r ?? state.bybitUsdt)).then(paint);
  // Ставка по монете нужна для Sell High: там заперт биткоин, и стоимость этого
  // простоя измеряется ставкой по биткоину, а не по доллару.
  fetchRiskFree('BTC').then((r) => (state.riskFreeBtc = r)).then(paint);
  loadHistory().then(paint);
  const quotes = loadProducts().then(() => {
    scheduleRollover();
    render();
    return bootstrapQuotes();
  });
  Promise.allSettled([quotes, loadOptions().then(paint)]).then(() => {
    state.booted = true;
    render();
  });
  render();

  // Архив открывается в фоне и запуск не держит. Если базу занимает вкладка со
  // старой версией панели, открытие ждёт, пока её закроют.
  const archive = new Archive();
  archive
    .init({
      onBlocked: () => {
        state.archiveBlocked = true;
        render();
      },
    })
    .then(async (ok) => {
      state.archiveBlocked = false;
      state.archiveOpening = false;
      if (!ok) return;
      state.archive = archive;
      // Сводка — раз в 15 минут, вне отрисовки; чистка — раз в сутки.
      const refresh = async () => {
        const st = await archive.stats();
        if (st && !state.statsRemote) state.stats = st;
      };
      await refresh();
      setInterval(refresh, STATS_INTERVAL_MS);
      setInterval(() => archive.prune(), PRUNE_INTERVAL_MS);
      render();
    });
  // Незнакомый productId в потоке — возможно, вышли новые продукты: список
  // запрашивается сразу, не дожидаясь пятиминутного обновления.
  const unknownIds = new UnknownProducts();
  const offers = new OfferStream({
    onSnapshot: (data) => {
      const wanted = new Set(state.products.map((p) => String(p.productId)));
      const ids = [];
      for (const row of data) {
        ids.push(String(row.p));
        if (!wanted.has(String(row.p))) continue;
        state.quotes.set(String(row.p), normalizeWsOffer(row));
      }
      state.lastQuoteAt = clock.now();
      // Пока списка нет, незнакомы все: его уже запрашивает запуск.
      if (wanted.size && unknownIds.shouldFetch(ids, wanted, clock.now())) {
        loadProducts().then(() => {
          unknownIds.settle(new Set(state.products.map((p) => String(p.productId))));
          render();
        });
      }
    },
    onStatus: (s) => {
      state.wsStatus = s;
    },
  });
  offers.start();

  const applySpot = (price) => {
    const first = state.spot == null;
    state.spot = price;
    if (first) render();
  };
  // Соединение может остаться открытым и замолчать: тогда спот тянется по REST
  // раз в 15 секунд, пока поток не оживёт.
  spotWatch.start(clock.now());
  new SpotStream((price) => {
    spotWatch.heard(clock.now());
    applySpot(price);
  }).start();
  setInterval(() => {
    if (!spotWatch.due(clock.now())) return;
    fetchSpot()
      .then((price) => {
        if (price > 0 && spotWatch.quiet(clock.now())) applySpot(price);
      })
      .catch(() => {});
  }, 5_000);

  // Единый такт пересчёта: раз в секунду хватает, чтобы видеть таяние срока,
  // и не мешает потоку котировок обновлять состояние между кадрами.
  setInterval(render, 1000);
  setInterval(loadOptions, 60_000);
  setInterval(async () => {
    await loadProducts();
    await bootstrapQuotes();
  }, 5 * 60_000);
  // Пока жив поток, котировки приходят каждые несколько секунд и добирать их по
  // REST незачем. Как только поток встал, пятиминутного цикла мало: ставка живёт
  // меньше минуты, и блоки рекомендаций мигали бы — живые полминуты из каждых
  // пяти. Поэтому при тишине в потоке тянем лестницы чаще.
  setInterval(() => {
    const quiet = state.wsStatus !== 'open' || clock.now() - state.lastQuoteAt > 40_000;
    if (quiet) bootstrapQuotes();
  }, 40_000);
  setInterval(loadHistory, 30 * 60_000);
  setInterval(loadRemoteStats, 15 * 60_000);
}

main();
