// Фильтр сроков, который переживает смену меток.
//
// Метка продукта («64d») — это дни до даты расчёта, и завтра тот же продукт
// называется «63d». Поэтому короткие скользящие сроки (до 5 суток) помнятся по
// метке — такой же выходит каждый день, — а календарные по дате расчёта.

import { parseDuration } from './quant.js';

const SHORT_DAYS = 5;

/** Ключ срока: 'd:1d' у коротких, 's:2027-01-29' у календарных. */
export function termKey(duration, settle) {
  const days = parseDuration(duration);
  if (days == null) return null;
  return days <= SHORT_DAYS ? `d:${duration}` : `s:${new Date(Number(settle)).toISOString().slice(0, 10)}`;
}

export function matchTerms(terms, duration, timing) {
  return terms.has(termKey(duration, timing.settle));
}

/** Сроки на бирже сейчас: ключ и метка, по возрастанию. */
export function listTerms(products) {
  const out = new Map();
  for (const p of products) {
    const key = termKey(p.duration, p.settlementTime);
    if (key && !out.has(key)) out.set(key, { key, label: p.duration, days: parseDuration(p.duration) });
  }
  return [...out.values()].sort((a, b) => a.days - b.days);
}

/**
 * Привести сохранённый выбор к сегодняшним продуктам.
 * saved — ключи, legacy — старые метки прошлой версии («64d»): те, что ещё
 * встречаются, переводятся в ключи. Чего на бирже уже нет — снимается.
 * Возвращает { terms, dropped } — dropped называет снятые сроки.
 */
export function reviveTerms({ saved = [], legacy = [], products }) {
  const list = listTerms(products);
  if (!list.length) return { terms: saved, dropped: [], ready: false };
  const alive = new Set(list.map((t) => t.key));
  const terms = [];
  const dropped = [];
  for (const k of saved) (alive.has(k) ? terms : dropped).push(k);
  for (const label of legacy) {
    const hit = list.find((t) => t.label === label);
    if (hit) terms.push(hit.key);
    else dropped.push(label);
  }
  return { terms: [...new Set(terms)], dropped, ready: true };
}

/**
 * Продукт для графика лестницы после переката: тот же срок и та же версия
 * (обычная или VIP), если прежний продукт снят.
 */
export function liveProduct(products, prev, now) {
  const open = (p) => p.status === 'Available' && Number(p.subscribeEndAt) > now + 60_000;
  const same = products.find((p) => p.productId === prev?.productId);
  if (same && open(same)) return same;
  if (!prev) return null;
  const pool = products.filter((p) => open(p) && Boolean(p.isVipProduct) === Boolean(prev.isVipProduct));
  const key = termKey(prev.duration, prev.settlementTime);
  return pool.find((p) => termKey(p.duration, p.settlementTime) === key)
    ?? pool.sort((a, b) => Math.abs(parseDuration(a.duration) - parseDuration(prev.duration)) - Math.abs(parseDuration(b.duration) - parseDuration(prev.duration)))[0]
    ?? null;
}
