// Альтернативная ставка: сколько доллар зарабатывает без риска.
//
// Сайт казначейства США не разрешает чтение из браузера (нет заголовка CORS),
// поэтому кривую раз в сутки кладёт в ветку data задание GitHub
// (.github/workflows/treasury.yml), а страница читает её оттуда. Запас — по
// очереди: последнее удачное значение из этого браузера, ставка SOFR с сайта ФРБ
// Нью-Йорка, гибкий депозит Bybit. Нуля по умолчанию нет: если не ответил никто,
// ставка неизвестна и советов нет.

const DAY = 86_400_000;
/** Кривая старше — уже не годится: берётся следующий источник. */
export const CURVE_MAX_DAYS = 10;
/** Старше — годится, но рядом с числом это написано. */
export const CURVE_WARN_DAYS = 7;

export const TREASURY_URL = 'https://raw.githubusercontent.com/ML371KL/temp-zero-inode-841/data/treasury.json';
const SOFR_URL = 'https://markets.newyorkfed.org/api/rates/secured/sofr/last/1.json';

/** Предел ожидания любого запроса: зависший источник — то же, что не ответивший. */
export const FETCH_TIMEOUT_MS = 10_000;

/** fetch с пределом ожидания; предел действует и на чтение ответа. */
export function timedFetch(url, options = {}, ms = FETCH_TIMEOUT_MS) {
  if (typeof AbortSignal !== 'undefined' && AbortSignal.timeout) return fetch(url, { ...options, signal: AbortSignal.timeout(ms) });
  const stop = new AbortController();
  setTimeout(() => stop.abort(), ms);
  return fetch(url, { ...options, signal: stop.signal });
}

const TENOR_DAYS = { '1 Mo': 30, '2 Mo': 60, '3 Mo': 91, '4 Mo': 121, '6 Mo': 182, '1 Yr': 365, '2 Yr': 730 };

function splitCsvLine(line) {
  const out = [];
  let cur = '';
  let quoted = false;
  for (const ch of line) {
    if (ch === '"') quoted = !quoted;
    else if (ch === ',' && !quoted) {
      out.push(cur.trim());
      cur = '';
    } else cur += ch;
  }
  out.push(cur.trim());
  return out;
}

/** «12/22/2026» → «2026-12-22». */
function isoDate(us) {
  const m = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(us ?? '');
  return m ? `${m[3]}-${m[1].padStart(2, '0')}-${m[2].padStart(2, '0')}` : null;
}

/**
 * Годовой файл казначейства → { date, tenors: { '3 Mo': { days, rate } } } по
 * самой свежей строке. Пустой файл, страница ошибки, строка без ставок — null.
 */
export function parseTreasuryCsv(text) {
  const lines = String(text ?? '').trim().split(/\r?\n/);
  if (lines.length < 2) return null;
  const head = splitCsvLine(lines[0]);
  if (head[0] !== 'Date') return null;
  let best = null;
  for (const line of lines.slice(1)) {
    const row = splitCsvLine(line);
    const date = isoDate(row[0]);
    if (!date || (best && date <= best.date)) continue;
    const tenors = {};
    for (let k = 1; k < head.length; k++) {
      const days = TENOR_DAYS[head[k]];
      const v = Number(row[k]);
      if (days && row[k] !== '' && Number.isFinite(v) && v > 0 && v < 30) tenors[head[k]] = { days, rate: v / 100 };
    }
    if (tenors['3 Mo'] && Object.keys(tenors).length >= 3) best = { date, tenors };
  }
  return best;
}

/** Кривая из файла годится, если у неё есть дата и правдоподобные ставки. */
export function validCurve(c) {
  if (!c || !/^\d{4}-\d{2}-\d{2}$/.test(c.date ?? '') || !c.tenors) return false;
  const list = Object.values(c.tenors);
  return list.length > 0 && list.every((t) => t?.days > 0 && t.rate > 0 && t.rate < 0.3);
}

/** Возраст кривой в сутках — от даты ряда. */
export function curveAge(c, now) {
  return validCurve(c) ? (now - Date.parse(`${c.date}T00:00:00Z`)) / DAY : Infinity;
}

/** Тенор, ближайший к горизонту: 90 дней → 3 месяца, 365 → год. */
export function rateForHorizon(curve, horizonDays) {
  const list = Object.values(curve?.tenors ?? {});
  if (!list.length || !(horizonDays > 0)) return null;
  return list.reduce((a, b) => (Math.abs(b.days - horizonDays) < Math.abs(a.days - horizonDays) ? b : a));
}

export async function fetchTreasuryFile() {
  const res = await timedFetch(TREASURY_URL, { cache: 'no-cache' });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const c = await res.json();
  if (!validCurve(c)) throw new Error('файл без ставок');
  return c;
}

/**
 * SOFR — ставка однодневных займов под казначейские бумаги. Публикуется на год в
 * 360 дней, у T-bill год 365: приводится к нему.
 */
export async function fetchSofr() {
  const res = await timedFetch(SOFR_URL, { cache: 'no-cache' });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const r = (await res.json())?.refRates?.[0];
  const v = Number(r?.percentRate);
  if (!(v > 0) || !(v < 30)) throw new Error('ответ без ставки');
  return { date: r.effectiveDate, rate: ((v / 100) * 365) / 360 };
}

/**
 * Один заход за ставкой. Файл старше CURVE_MAX_DAYS — то же, что сбой: загружаются
 * запасные источники, а следующий заход — через минуты, а не через часы. Прежде SOFR
 * спрашивали, только если файл не открылся, и протухший файл приводил сразу к депозиту
 * Bybit — в 2,7 раза ниже настоящей ставки.
 *
 * load — { file, sofr, deposit }: функции загрузки; now — время; attempt — номер
 * неудачи подряд. Возвращает { file?, sofr?, deposit?, ok, retryMs }: только то, что
 * загрузилось.
 */
export async function refreshRate({ load, now, attempt = 0, needDeposit = true }) {
  const file = await load.file().catch(() => null);
  if (file && curveAge(file, now()) <= CURVE_MAX_DAYS) return { file, ok: true, retryMs: 6 * 3600_000 };
  const out = { ok: false, retryMs: Math.min(600_000, 60_000 * 2 ** attempt) };
  if (file) out.file = file;
  const [sofr, deposit] = await Promise.all([load.sofr().catch(() => null), needDeposit ? load.deposit().catch(() => null) : null]);
  if (sofr) out.sofr = sofr;
  if (deposit != null) out.deposit = deposit;
  return out;
}

/**
 * Рабочая ставка по очереди источников.
 *   typed  — введённая владельцем (старше всех), доля;
 *   file   — кривая из ветки data; cached — последняя удачная из этого браузера;
 *   sofr   — { date, rate }; deposit — гибкий депозит Bybit;
 *   pending — первый заход ещё не кончился: сохранённая ставка берётся без упрёка
 *            источнику, а до депозита очередь не доходит.
 * Возвращает { rate, source, label, days, date, warn } или null: ставка неизвестна.
 * warn — слова рядом с числом: работает запас или данные старше недели.
 */
export function pickRate({ typed = null, file = null, cached = null, sofr = null, deposit = null, horizonDays, now, pending = false }) {
  if (Number.isFinite(typed) && typed >= 0) return { rate: typed, source: 'typed', label: 'задана вами', warn: '' };
  const curve = [
    [file, 'file'],
    [cached, 'cached'],
  ].find(([c]) => curveAge(c, now) <= CURVE_MAX_DAYS);
  if (curve) {
    const [c, source] = curve;
    const t = rateForHorizon(c, horizonDays);
    const age = Math.floor(curveAge(c, now));
    const warn = age > CURVE_WARN_DAYS ? `данные от ${ruDate(c.date)}, ${age} дн. назад` : source === 'cached' && !pending ? `сохранённое значение от ${ruDate(c.date)}: источник не отвечает` : '';
    return { rate: t.rate, source, label: `T-bill на ${tenorName(t.days)}`, days: t.days, date: c.date, warn };
  }
  const old = sofr?.date ? (now - Date.parse(`${sofr.date}T00:00:00Z`)) / DAY > CURVE_MAX_DAYS : false;
  if (sofr?.rate > 0 && !old) return { rate: sofr.rate, source: 'sofr', label: 'SOFR вместо T-bill', date: sofr.date, warn: 'запасной источник: ставка T-bill не загрузилась' };
  if (deposit > 0 && !pending) return { rate: deposit, source: 'deposit', label: 'депозит Bybit вместо T-bill', warn: 'ниже настоящей: ставка T-bill не загрузилась' };
  return null;
}

export function tenorName(days) {
  return { 30: '1 месяц', 60: '2 месяца', 91: '3 месяца', 121: '4 месяца', 182: '6 месяцев', 365: '1 год', 730: '2 года' }[days] ?? `${days} дн.`;
}

function ruDate(iso) {
  const [y, m, d] = String(iso).split('-');
  return `${d}.${m}.${y}`;
}
