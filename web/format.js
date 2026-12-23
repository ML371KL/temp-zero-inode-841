// Числа и сроки словами: одна запись на всю страницу. Модуль без DOM.

const NB = '\u00a0';
const MINUS = '\u2212';
const cache = new Map();

const nf = (digits) => {
  let f = cache.get(digits);
  if (!f) cache.set(digits, (f = new Intl.NumberFormat('ru-RU', { minimumFractionDigits: digits, maximumFractionDigits: digits })));
  return f;
};

const bad = (x) => x == null || !Number.isFinite(x);
/** Округление до нуля не должно печататься как «−0». */
const num = (x, digits) => {
  const s = nf(digits).format(Math.abs(x));
  const zero = !/[1-9]/.test(s);
  return (x < 0 && !zero ? MINUS : '') + s;
};

export function fmtPct(x, digits = 2) {
  return bad(x) ? '—' : `${num(x * 100, digits)}${NB}%`;
}

export function fmtSigned(x, digits = 2) {
  if (bad(x)) return '—';
  const s = num(x * 100, digits);
  return `${x > 0 && /[1-9]/.test(s) ? '+' : ''}${s}${NB}%`;
}

/** Порог шанса: «15 %», но «0,5 %» — половина пункта не должна печататься целым. */
export const fmtLimit = (p) => fmtPct(p, Math.abs(p * 100 - Math.round(p * 100)) > 1e-9 ? 1 : 0);

/**
 * Преимущество в год. Правило «взять» — от floor и выше, поэтому число чуть ниже
 * него округляется вниз: «+3,0 %» рядом с «Держать USDT» спорило бы с решением.
 */
export function fmtEdge(x, floor = 0.03) {
  if (bad(x)) return '—';
  if (Math.abs(x) < 0.0005) return `0${NB}%`;
  return fmtSigned(x < floor && Math.round(x * 1000) >= Math.round(floor * 1000) ? floor - 0.001 : x, 1);
}

export function fmtUsd(x, digits = 0) {
  return bad(x) ? '—' : num(x, digits);
}

/** Деньги со знаком доллара: «108 $», «+16 $»; чем мельче сумма, тем больше знаков. */
export function fmtMoney(x, signed = false) {
  if (bad(x)) return '—';
  const a = Math.abs(x);
  const s = num(x, a < 0.995 ? 2 : a < 9.95 ? 1 : 0);
  return `${signed && x > 0 && /[1-9]/.test(s) ? '+' : ''}${s}${NB}$`;
}

export function fmtBtc(x, digits = 8) {
  return bad(x) ? '—' : num(x, digits);
}

export function plural(n, one, few, many) {
  const k = Math.abs(Math.round(n)) % 100;
  const u = k % 10;
  return k > 10 && k < 20 ? many : u === 1 ? one : u >= 2 && u <= 4 ? few : many;
}

/** «64d» → «64 дня», «8h» → «8 часов». */
export function termName(duration) {
  const m = /^(\d+(?:\.\d+)?)([hd])$/i.exec(String(duration ?? ''));
  if (!m) return String(duration ?? '');
  const n = Number(m[1]);
  return m[2].toLowerCase() === 'h' ? `${n}${NB}${plural(n, 'час', 'часа', 'часов')}` : `${n}${NB}${plural(n, 'день', 'дня', 'дней')}`;
}

/** Срок до события: «36 дней», «15 ч», «40 мин». */
export function fmtSpan(days) {
  if (bad(days)) return '—';
  const total = Math.max(0, Math.round(days * 1440));
  const d = Math.floor(total / 1440);
  const h = Math.floor((total % 1440) / 60);
  const m = total % 60;
  if (d > 0) return h ? `${d}${NB}д ${h}${NB}ч` : `${d}${NB}д`;
  if (h > 0) return m && h < 3 ? `${h}${NB}ч ${m}${NB}мин` : `${h}${NB}ч`;
  return `${m}${NB}мин`;
}

/** Перечисление: «36, 64 и 92». */
export function listWords(items) {
  if (items.length < 2) return items.join('');
  return `${items.slice(0, -1).join(', ')} и${NB}${items[items.length - 1]}`;
}

/** Рост BTC в год: бесконечные края сетки — словами. */
export function fmtGrowth(x) {
  return `${x > 0 ? '+' : ''}${num(x * 100, 0)}${NB}%`;
}

export { NB };
