// Тексты и разметка первого экрана и трёх задач. Чистые функции: на входе кадр и
// настройки, на выходе строки — поэтому решение словами проверяется тестом.

import { fmtMoney, fmtPct, fmtSigned, fmtSpan, fmtUsd, fmtBtc, listWords, plural, termName, NB } from './format.js';
import { EDGE_MIN, LIMIT_FACT, NEED_MAX_DAYS, NOTIONAL_USDT, versusLimit } from './pay.js';
import { NEED } from './need.js';
import { volAt } from './surface.js';
import { YEAR_DAYS } from './quant.js';

const offer = (r) => `${r.isVip ? 'VIP, ' : ''}${termName(r.duration)}, страйк${NB}${fmtUsd(r.strike)}`;
/** Цена, по которой реально достанется BTC: процент тоже конвертируется. */
const entry = (r) => r.strike / (1 + r.i);
const pp = (x) => `${fmtUsd(Math.abs(x) * 100, 1)}${NB}п.п.`;
const vip = (r) => (r.isVip ? `<span class="vip" title="VIP-оферта">VIP</span> ` : '');

/** «на 10 000 USDT» — и пометка, если сумма не введена. */
function onSum(r) {
  return `${r.size?.example ? 'На каждые' : 'На'} ${fmtUsd(r.sum)}${NB}USDT`;
}

/** Самый длинный срок, до которого включительно не окупается ничего. */
export function deadTerms(scale) {
  let last = null;
  for (const g of scale) {
    if (g.long) break;
    if (g.row?.pay.edge > 0) break;
    last = g;
  }
  return last && scale.some((g) => g.row?.pay.edge > 0) ? last : null;
}

/**
 * Решение словами. Выводится правилом из decide(): меньше 3 п.п. сверх T-bill —
 * держать USDT, больше — оферта и сумма; нет данных — совета нет.
 */
export function decisionWords(frame, ui) {
  const d = frame.decision;
  if (d.state === 'wait') {
    const why = {
      'нет цены BTC': 'Не приходит цена BTC с Bybit.',
      'нет оферт': 'Bybit не отдал ни одной открытой оферты.',
      'неизвестна ставка T-bill': 'Не ответил ни один источник ставки T-bill, сравнивать не с чем. Её можно вписать руками в настройках.',
      'нет свежих цен опционов': 'Цены опционов старше трёх минут или не загрузились: риск оценить нечем.',
      'котировки устарели': 'Поток котировок остановился, показанных ставок уже нет.',
      'в выбранных сроках нет оферт': 'В выбранных сроках открытых оферт нет. Снимите фильтр сроков в настройках.',
    }[d.reason] ?? d.reason;
    return { tone: 'off', status: 'Совета сейчас нет', eye: 'Лучшая оферта сверх T-bill', big: '—', cap: d.reason, todo: ['Подождать данных'], act: why };
  }
  const best = d.best;
  if (d.state === 'take') {
    return {
      tone: 'good',
      status: 'Bybit платит за риск достаточно',
      eye: 'Лучшая оферта сверх T-bill',
      big: fmtSigned(best.pay.edge, 1),
      cap: `годовых: ${offer(best)}`,
      todo: [`Взять ${best.isVip ? 'VIP ' : ''}${termName(best.duration)} со${NB}страйком ${fmtUsd(best.strike)}`, best.size?.example ? 'Сумма — по плохому исходу' : `Вложить ${fmtUsd(best.sum)}${NB}USDT`],
      act:
        `${onSum(best)} сверх T-bill выходит около ${fmtMoney(best.money.gain)} за ${termName(best.duration)}, погрешность ±${pp(best.pay.edgeSd)} годовых. ` +
        `Шанс ${fmtPct(best.pConv, 0)} получить BTC по${NB}${fmtUsd(entry(best))}, плохой исход — минус ${fmtMoney(best.money.bad)}.`,
    };
  }
  if (d.kind === 'small') {
    const dead = deadTerms(frame.scale);
    return {
      tone: 'warn',
      status: 'Bybit платит за риск мало',
      eye: 'Лучшая оферта сверх T-bill',
      big: fmtSigned(best.pay.edge, 1),
      cap: `годовых: ${offer(best)}`,
      todo: ['Держать USDT', 'Сделка почти ничего не добавит'],
      act:
        `${onSum(best)} выходит около ${fmtMoney(best.money.gain)} за ${termName(best.duration)} при шансе ${fmtPct(best.pConv, 0)} получить BTC по${NB}${fmtUsd(best.strike)}. ` +
        (dead ? `Сроки до ${genitive(dead.duration)} не брать: платят меньше, чем стоит риск.` : `Погрешность оценки ±${pp(best.pay.edgeSd)} годовых.`),
    };
  }
  // Ничего не прошло: не окупается вовсе или не подходит по порогу и сумме.
  const near = frame.scale.map((g) => g.row).filter(Boolean).reduce((a, b) => (a && a.pay.edge >= b.pay.edge ? a : b), null);
  const cut = [];
  if (d.overP) cut.push(`у ${d.overP} шанс получить BTC выше ${fmtPct(ui.maxP, 0)}`);
  if (d.overCap) cut.push(`в ${d.overCap} не помещается ваша сумма`);
  return {
    tone: 'warn',
    status: 'Bybit платит за риск мало',
    eye: d.pays ? 'Лучшая из подходящих сверх T-bill' : 'Лучшая оферта к T-bill',
    big: near && !(near.pay.edge > 0) ? fmtSigned(near.pay.edge, 1) : '—',
    cap: near && !(near.pay.edge > 0) ? `годовых: ${offer(near)}` : 'подходящих оферт нет',
    todo: ['Держать USDT', d.pays ? 'Подходящей оферты нет' : 'Ни одна оферта не окупается'],
    act: d.pays
      ? `Окупаются ${d.pays} ${plural(d.pays, 'оферта', 'оферты', 'оферт')} из ${d.live}, но ${listWords(cut)}.`
      : `За риск платят меньше, чем нужно по истории с ${NEED.from.slice(0, 4)} года, — на всех сроках.` + (near ? ` Ближе всех ${offer(near)}: в пересчёте на год минус ${pp(near.pay.edge)} к T-bill.` : ''),
  };
}

function genitive(duration) {
  const m = /^(\d+)([hd])$/i.exec(duration);
  if (!m) return duration;
  const n = Number(m[1]);
  const one = n % 10 === 1 && n % 100 !== 11;
  return `${n}${NB}${m[2].toLowerCase() === 'h' ? (one ? 'часа' : 'часов') : one ? 'дня' : 'дней'}`;
}

/** Шкала «платят / нужно» по срокам. */
export function scaleHtml(frame, ui) {
  const list = frame.scale;
  if (!list.length || frame.decision.state === 'wait') return '';
  // Край шкалы — 100% или больше, если «нужно» выше цены рынка.
  const top = Math.max(1, ...list.map((g) => g.row?.pay.need ?? 0));
  const end = Math.min(2, Math.ceil(top * 4 - 1e-9) / 4);
  const x = (v) => `${(Math.min(end, Math.max(0, v)) / end) * 100}%`;
  const ticks = [];
  for (let t = 0; t <= end + 1e-9; t += end > 1.25 ? 0.5 : 0.25) ticks.push(t);
  const axis = `<div class="pb ax"><span></span><div class="ticks">${ticks.map((t) => `<i style="left:${x(t)}">${fmtUsd(t * 100)}</i>`).join('')}</div><span></span></div>`;
  const rows = list.map((g) => {
    const name = `<span>${termName(g.duration)}</span>`;
    if (!g.row) {
      const why = g.long ? 'мало истории' : `нет до ${fmtPct(ui.maxP, 0)}`;
      return `<div class="pb none">${name}<div class="bar"></div><em>${why}</em></div>`;
    }
    const { paid, need } = g.row.pay;
    const ok = paid > need;
    const gap = Math.max(1, Math.round((need - paid) * 100));
    const tip = `${offer(g.row)}: платят ${fmtPct(paid, 0)}, нужно ${fmtPct(need, 0)}, шанс ${fmtPct(g.row.pConv, 0)}`;
    return `<div class="pb" title="${tip}">${name}<div class="bar"><b class="${ok ? 'ok' : 'no'}" style="width:${x(paid)}"></b><u style="left:${x(need)}"></u></div><em class="${ok ? 'vok' : ''}">${ok ? 'хватает' : `не${NB}хватает${NB}${gap}`}</em></div>`;
  });
  return axis + rows.join('');
}

/** Четыре факта под шкалой. */
export function facts(frame, ui, { rate, histVol }) {
  const d = frame.decision;
  const live = frame.buy.filter((r) => !(r.quoteStale || r.optionsStale || r.noRate));
  const pays = live.filter((r) => r.pay?.edge > 0 && !r.belowAlt && !r.laddered);
  const terms = [...new Map(pays.map((r) => [r.duration, r.timing.yieldDays])).entries()].sort((a, b) => a[1] - b[1]).map(([t]) => t);
  const T = 30 / YEAR_DAYS;
  const spot = live[0]?.spot;
  const vol = frame.surface && spot ? volAt(frame.surface, spot, spot, T) : null;
  const caps = (pays.length ? pays : live).map((r) => r.maxInvest).filter((x) => x > 0);
  const sum = Number(ui.amount) || 0;
  const fit = pays.filter((r) => r.fits !== false).length;
  return [
    {
      name: rate?.source === 'typed' ? 'Альтернативная ставка' : rate?.label ?? 'T-bill',
      value: rate ? fmtPct(rate.rate, 2) : '—',
      text: !rate ? 'Ставка не загрузилась.' : rate.warn ? `${rate.warn[0].toUpperCase()}${rate.warn.slice(1)}.` : rate.source === 'typed' ? 'Задана вами. Всё, что ниже, не предлагается.' : 'Планка: всё, что ниже, не предлагается.',
      warn: !rate || Boolean(rate.warn),
    },
    {
      name: 'Окупаются',
      value: d.state === 'wait' ? '—' : `${pays.length} из ${live.length}`,
      text: d.state === 'wait' ? 'Считать пока не из чего.' : pays.length ? `Только ${termList(terms)}.` : 'Ни на одном сроке.',
    },
    {
      name: 'Ждут от BTC',
      value: vol > 0 ? `±${fmtPct(vol * Math.sqrt(T), 0)} за${NB}месяц` : '—',
      text: vol > 0 ? `Волатильность опционов ${fmtPct(vol, 0)}` + (histVol > 0 ? `, за 5 лет было ${fmtPct(histVol, 0)}.` : '.') : 'Нет цен опционов.',
    },
    {
      name: 'Лимит на оферту',
      value: caps.length ? `от ${fmtUsd(Math.floor(Math.min(...caps) / 10) * 10)}${NB}USDT` : '—',
      text: !caps.length ? '' : !pays.length ? 'Больше биржа по такой оферте не примет.' : sum > 0 ? `На ${fmtUsd(sum)} годятся ${fit} из ${pays.length} окупающихся.` : `У окупающихся — до ${fmtUsd(Math.floor(Math.max(...caps) / 10) * 10)}${NB}USDT.`,
    },
  ];
}

/** «8 часов, 36 и 64 дня» — единица у последнего срока одного вида. */
function termList(terms) {
  const days = terms.filter((t) => /d$/i.test(t));
  const hours = terms.filter((t) => /h$/i.test(t)).map(termName);
  const tail = days.map((t, k) => (k === days.length - 1 ? termName(t) : t.replace(/d$/i, '')));
  return listWords([...hours, ...tail]);
}

/** Таблица, которая на телефоне складывается в карточки: у ячеек есть подписи. */
export function cardTable(columns, rows, { attrs = () => '' } = {}) {
  const head = columns.map((c) => `<th>${c.name}</th>`).join('');
  const body = rows
    .map((r) => `<tr ${attrs(r)}>${columns.map((c, k) => `<td${k ? ` data-l="${c.short ?? c.name}"` : ''}${c.cls ? ` class="${c.cls(r)}"` : ''}>${c.cell(r)}</td>`).join('')}</tr>`)
    .join('');
  return `<div class="tw"><table class="ct"><thead><tr>${head}</tr></thead><tbody>${body}</tbody></table></div>`;
}

const paidOf = (r) => (r.pay?.need == null ? '—' : `${fmtPct(r.pay.paid, 0)} / ${fmtPct(r.pay.need, 0)}`);
const tone = (x) => (x > 0 ? 'pos' : x < 0 ? 'neg' : '');

// ─────────────────────────────────────────────── задача 1: припарковать USDT

export function parkHtml(frame, ui) {
  const d = frame.decision;
  if (d.state === 'wait') return `<p class="note">${decisionWords(frame, ui).act}</p>`;
  let rows = d.list.slice(0, 6);
  let lead = '';
  if (!rows.length) {
    rows = frame.scale.map((g) => g.row).filter(Boolean).sort((a, b) => b.pay.edge - a.pay.edge).slice(0, 3);
    if (!rows.length) return `<p class="note">С шансом получить BTC до ${fmtPct(ui.maxP, 0)} оферт сейчас нет.</p>`;
    lead = `<p class="note">Подходящих нет. Ближе всех к окупаемости:</p>`;
  }
  const sums = new Set(rows.map((r) => Math.round(r.sum)));
  const one = sums.size === 1;
  const cols = [
    { name: 'Оферта', cell: (r) => `${vip(r)}<b>${termName(r.duration)} · ${fmtUsd(r.strike)}</b>${r.fits === false ? ' <span class="warn">не помещается</span>' : ''}` },
    ...(one ? [] : [{ name: 'Вложить, USDT', cell: (r) => fmtUsd(r.sum) }]),
    { name: one ? `Процент на ${fmtUsd(rows[0].sum)}` : 'Процент', short: 'Процент', cell: (r) => fmtMoney(r.money.interest) },
    { name: 'T-bill за тот же срок', cell: (r) => fmtMoney(r.money.base) },
    { name: 'Шанс получить BTC', cell: (r) => fmtPct(r.pConv, 0) },
    { name: 'По какой цене', cell: (r) => `${fmtUsd(entry(r))} <span class="soft">${fmtSigned(entry(r) / r.spot - 1, 0)}</span>` },
    { name: 'Плохой исход', cell: (r) => fmtMoney(-r.money.bad) },
    { name: 'Платят / нужно', cell: paidOf },
    { name: 'Сверх T-bill', cell: (r) => fmtMoney(r.money.gain, true), cls: (r) => tone(r.money.gain) },
  ];
  const example = rows[0].size?.example ? `Сумма не введена — деньги на ${fmtUsd(NOTIONAL_USDT)} USDT. ` : '';
  return (
    lead +
    cardTable(cols, rows, { attrs: (r) => `data-product="${r.productId}"` }) +
    `<p class="note">${example}Плохой исход — средняя потеря в худших 5${NB}% случаев. Ставка при покупке может сдвинуться до 5${NB}%.</p>`
  );
}

// ───────────────────────────────────────────── задача 2: купить BTC дешевле

/** Какая цена берётся: введённая или, пока поле пусто, на 5% ниже рынка. */
export function buyTarget(ui, spot) {
  const typed = Number(ui.buyPrice);
  if (typed > 0) return { price: typed, example: false };
  return { price: Math.round((spot * 0.95) / 500) * 500, example: true };
}

/**
 * По одному страйку на срок — ближайший к желаемой цене (не дальше 2% от неё и
 * ниже рынка) и сравнение с лимитным ордером на той же цене до той же даты.
 */
export function buyPlan(rows, target, spot) {
  const by = new Map();
  for (const r of rows) {
    if (r.quoteStale || r.optionsStale || r.noRate || !(r.strike < spot) || Math.abs(r.strike / target - 1) > 0.02) continue;
    const prev = by.get(r.duration);
    const gap = Math.abs(r.strike - target);
    const old = prev ? Math.abs(prev.strike - target) : Infinity;
    // Из двух продуктов с одним страйком — тот, что платит больше (VIP).
    if (gap < old - 1e-9 || (gap <= old + 1e-9 && r.i > prev.i)) by.set(r.duration, r);
  }
  return [...by.values()]
    .sort((a, b) => a.timing.tauDays - b.timing.tauDays)
    .map((r) => {
      const v = versusLimit(r, { spot });
      return v ? { ...r, vs: v, diffMoney: v.diff * r.sum } : null;
    })
    .filter(Boolean);
}

/** Вывод из сравнения одной фразой: чей итог лучше и насколько. */
export function limitVerdict(plan, word = 'Buy Low') {
  // Куда сумма не помещается, то в вывод не идёт.
  plan = plan.filter((r) => r.fits !== false);
  if (!plan.length) return 'Ваша сумма не помещается ни в одну оферту — остаётся лимитный ордер';
  const wins = plan.filter((r) => r.diffMoney > 0);
  if (wins.length === plan.length) return 'Лимитный ордер лучше на всех сроках: чаще покупает и в среднем выгоднее';
  if (!wins.length) return `${word} лучше на всех сроках: процент перевешивает`;
  const names = plan.filter((r) => !(r.diffMoney > 0)).map((r) => termName(r.duration));
  return `${word} лучше только на сроках: ${listWords(names)}. На остальных — лимитный ордер`;
}

export function buyHtml(frame, ui, spot) {
  if (frame.decision.state === 'wait' && frame.missing) return `<p class="note">${decisionWords(frame, ui).act}</p>`;
  const t = buyTarget(ui, spot);
  if (t.price >= spot) return `<p class="lead">Рынок уже не дороже ${fmtUsd(t.price)} — ждать нечего, BTC покупается сразу</p>`;
  const plan = buyPlan(frame.buy, t.price, spot);
  if (!plan.length) return `<p class="lead">Страйков около ${fmtUsd(t.price)} сейчас нет — остаётся лимитный ордер</p>`;
  const one = new Set(plan.map((r) => Math.round(r.sum))).size === 1;
  const cols = [
    { name: 'Срок и страйк', cell: (r) => `${vip(r)}<b>${termName(r.duration)} · ${fmtUsd(r.strike)}</b>${r.fits === false ? ' <span class="warn">не помещается</span>' : ''}` },
    ...(one ? [] : [{ name: 'Сумма, USDT', cell: (r) => fmtUsd(r.sum) }]),
    { name: 'Купит Buy Low', cell: (r) => fmtPct(r.vs.pSettle, 0) },
    { name: 'Купит лимит', cell: (r) => fmtPct(r.vs.pTouch, 0) },
    { name: `Процент Buy Low`, cell: (r) => fmtMoney(r.money.interest) },
    { name: 'Цена с процентом', cell: (r) => fmtUsd(entry(r)) },
    { name: 'Лимит выгоднее на', cell: (r) => fmtMoney(r.diffMoney, true), cls: (r) => tone(r.diffMoney) },
  ];
  return (
    `<p class="lead">${limitVerdict(plan)}</p>` +
    cardTable(cols, plan, { attrs: (r) => `data-product="${r.productId}"` }) +
    `<p class="note">${t.example ? `Цена не введена — показано для ${fmtUsd(t.price)}, это на 5${NB}% ниже рынка. ` : ''}` +
    `${one ? `Деньги на ${fmtUsd(plan[0].sum)}${NB}USDT, по` : 'По'} ценам опционов, без прогноза. Под лимитным ордером USDT процента не приносят, комиссия 0,1${NB}% учтена.</p>`
  );
}

// ──────────────────────────────────────────────────── задача 3: продать BTC

/** Сравнение Sell High с лимитной продажей на той же цене — за срок оферты. */
export function sellLimit(r, spot) {
  const v = versusLimit(r, { spot });
  return v ? { ...v, money: v.diff * spot * r.sum } : null;
}

const tagLine = (r) => (r.bestTag ? `<span class="soft sm">${r.bestTag}</span>` : '');

/** Колонки карточек Sell High с ценой покупки: всё за выбранный горизонт. */
function sellColumns(ui, spot, wait) {
  const H = ui.horizon;
  return [
    { name: 'Срок и страйк', cell: (r) => `${vip(r)}<b>${termName(r.duration)} · ${fmtUsd(r.strike)}</b>${tagLine(r)}` },
    { name: `${wait ? 'Шанс продать' : 'Шанс выйти'} за ${H} дн.`, cell: (r) => fmtPct(r.pExitHorizon, 0) },
    { name: 'У лимитного ордера', cell: (r) => fmtPct(r.pTouchHorizon, 0) },
    { name: 'Ждать, не дольше горизонта', short: 'Ждать', cell: (r) => fmtSpan(Math.round(r.expExitDays)) },
    { name: wait ? 'Итог продажи к цене покупки' : 'Прибыль к цене покупки', short: 'К цене покупки', cell: (r) => fmtSigned(r.profitAtExit, 1), cls: (r) => tone(r.profitAtExit) },
    { name: 'Платят / нужно', cell: paidOf },
    { name: 'К «держать BTC»', cell: (r) => `${fmtMoney(r.vsHoldMoney, true)} <span class="soft">${fmtSigned(r.vsHold, 1)}</span>`, cls: (r) => tone(r.vsHold) },
  ];
}

export function sellHtml(frame, ui, spot) {
  if (frame.missing) return `<p class="note">${decisionWords(frame, ui).act}</p>`;
  const live = frame.sell.filter((r) => !(r.quoteStale || r.optionsStale || r.noRate));
  const pays = live.filter((r) => r.pay?.edge > 0 && r.fits !== false && !r.laddered);
  const verdict = pays.length
    ? `Против «просто держать BTC» окупаются ${pays.length} из ${live.length} оферт Sell High`
    : 'Sell High сейчас не окупается ни на одном сроке: выгоднее держать BTC или поставить лимитный ордер на продажу';
  const lead = `<p class="lead">${verdict}</p>`;
  if (!frame.basis) {
    // Без цены покупки: по одной оферте на срок, ближе всех к окупаемости.
    const by = new Map();
    for (const r of live) {
      if (r.pay?.edge == null || r.laddered || r.fits === false || !(r.strike > spot)) continue;
      if (!by.has(r.duration) || by.get(r.duration).pay.edge < r.pay.edge) by.set(r.duration, r);
    }
    const rows = [...by.values()].sort((a, b) => a.timing.tauDays - b.timing.tauDays).map((r) => ({ ...r, vs: sellLimit(r, spot) })).filter((r) => r.vs);
    if (!rows.length) return `${lead}<p class="note">Подходящих оферт Sell High нет.</p>`;
    const cols = [
      { name: 'Срок и страйк', cell: (r) => `${vip(r)}<b>${termName(r.duration)} · ${fmtUsd(r.strike)}</b>` },
      { name: 'Продаст Sell High', cell: (r) => fmtPct(r.vs.pSettle, 0) },
      { name: 'Продаст лимит', cell: (r) => fmtPct(r.vs.pTouch, 0) },
      { name: 'Процент', cell: (r) => fmtMoney(r.money.interest * spot) },
      { name: 'Платят / нужно', cell: paidOf },
      { name: 'К «держать BTC»', cell: (r) => fmtMoney(r.money.gain, true), cls: (r) => tone(r.money.gain) },
      { name: 'Лимит выгоднее на', cell: (r) => fmtMoney(r.vs.money, true), cls: (r) => tone(r.vs.money) },
    ];
    return `${lead}${cardTable(cols, rows, { attrs: (r) => `data-product="${r.productId}"` })}<p class="note">За одну сделку, на ${fmtBtc(rows[0].sum, 4).replace(/,?0+$/, '')}${NB}BTC. Введите цену покупки — появятся порог безубытка и шанс выйти за ${ui.horizon} дней.</p>`;
  }
  if (!frame.bestSell) return `${lead}<p class="note">Считаются траектории…</p>`;
  const b = frame.bestSell;
  const attrs = { attrs: (r) => `data-product="${r.productId}"` };
  const exit = b.rows.length && b.mode !== 'wait' ? cardTable(sellColumns(ui, spot, false), b.rows, attrs) : '';
  const waitRows = b.mode === 'wait' ? b.rows : b.wait;
  const wait = waitRows.length ? cardTable(sellColumns(ui, spot, true), waitRows, attrs) : '';
  const parts = [lead];
  if (b.mode === 'exit') parts.push('<h3>Выход без убытка</h3>', exit);
  if (b.mode === 'both') {
    parts.push(`<h3>Выход без убытка <span class="soft">— шанс за ${ui.horizon} дней не выше ${fmtPct(b.chance, 0)}</span></h3>`);
    // Без убытка выводит только оферта, которая за риск почти не платит.
    if (b.junk) parts.push(`<p class="note">${offer(b.junk)}: за риск платят ${fmtPct(b.junk.pay?.paid, 0)} рыночной цены, брать незачем. Лимитный ордер на той же цене сработает с шансом ${fmtPct(b.junk.pTouchHorizon, 0)}.</p>`);
    parts.push(exit);
    if (wait) parts.push('<h3>Процент, пока BTC ниже цены покупки <span class="soft">— если сработает, продажа в убыток</span></h3>', wait);
  }
  if (b.mode === 'wait') {
    parts.push(`<h3>Без убытка за ${ui.horizon} дней не выйти <span class="soft">— ниже процент на ожидании; если сработает, продажа в убыток</span></h3>`, wait || '<p class="note">Подходящих оферт нет.</p>');
  }
  if (b.rows.length || waitRows.length) parts.push(`<p class="note">«К держать BTC» — разница за ${ui.horizon} дней на ${fmtBtc((b.rows[0] ?? waitRows[0])?.sum, 4).replace(/,?0+$/, '')}${NB}BTC и в процентах от сегодняшней цены.</p>`);
  return parts.join('');
}

// ─────────────────────────────────────────────────────────────── «почему»

/** Итог года по срокам: оферта с шансом ближе всего к 15%, без порогов владельца. */
export function yearByTerm(rows) {
  const by = new Map();
  for (const r of rows) {
    if (r.quoteStale || r.optionsStale || r.noRate || r.pay?.edge == null || r.laddered || !(r.pRN >= 0.08 && r.pRN <= 0.25)) continue;
    const prev = by.get(r.duration);
    if (!prev || Math.abs(r.pRN - 0.15) < Math.abs(prev.pRN - 0.15)) by.set(r.duration, r);
  }
  return [...by.values()].sort((a, b) => a.timing.yieldDays - b.timing.yieldDays);
}

export function whyHtml(frame, ui) {
  const rows = yearByTerm(frame.buy);
  const A = Number(ui.amount) > 0 ? Number(ui.amount) : NOTIONAL_USDT;
  const top = Math.max(1e-9, ...rows.map((r) => Math.abs(r.pay.edge)));
  const bars = rows
    .map((r) => {
      const v = r.pay.edge;
      return `<div class="br"><span>${termName(r.duration)}</span><div><i class="${v > 0 ? 'ok' : ''}" style="width:${Math.max(1.5, (Math.abs(v) / top) * 100)}%"></i></div><em>${fmtMoney(v * A, true)}</em></div>`;
    })
    .join('');
  const f = LIMIT_FACT;
  return (
    `<div><h2>Какие сроки окупаются</h2><p>Итог к T-bill на ${fmtUsd(A)}${NB}USDT в пересчёте на год, оферты с шансом около 15${NB}%. Сегодняшние ставки, риск — по истории с июля 2021.</p>` +
    (bars || '<p>Пока нет свежих котировок.</p>') +
    `</div><div><h2>Buy Low или лимитный ордер</h2><p>Лимитный ордер срабатывает от касания, оферта — только по цене в 08:00${NB}UTC. Поэтому он покупает вдвое чаще.</p>` +
    `<div class="br"><span>Лимит</span><div><i class="ok" style="width:100%"></i></div><em>${f.touch} из 100</em></div>` +
    `<div class="br"><span>Buy Low</span><div><i style="width:${(f.settle / f.touch) * 100}%"></i></div><em>${f.settle} из 100</em></div>` +
    `<p class="sm">Страйк на ${fmtUsd(f.away * 100, 1)}${NB}% ниже цены, срок до двух суток, ${f.n} ${plural(f.n, 'сделка', 'сделки', 'сделок')} за ${f.years} годы.</p></div>`
  );
}

export { EDGE_MIN, NEED_MAX_DAYS };
