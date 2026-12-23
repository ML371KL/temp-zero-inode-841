// Кривая доходностей казначейства США → treasury.json ветки data.
//
//   node scripts/treasury.mjs --out <каталог ветки data>
//
// Файл пишется, только если пришла строка не старше уже лежащей. Выходные,
// праздники, пустой январский файл и сбой сайта ничего не портят: остаётся
// последний хороший файл. Ошибкой (код 1) кончается лишь случай, когда свежих
// данных нет, а лежащие старше недели или их нет вовсе, — тогда GitHub пришлёт письмо.

import { access, mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { parseTreasuryCsv, validCurve, curveAge, CURVE_WARN_DAYS } from '../web/rates.js';

const url = (year) =>
  `https://home.treasury.gov/resource-center/data-chart-center/interest-rates/daily-treasury-rates.csv/${year}/all` +
  `?type=daily_treasury_yield_curve&field_tdr_date_value=${year}&_format=csv`;

async function yearFile(year, load) {
  for (let k = 0; k < 3; k++) {
    try {
      const res = await load(url(year));
      // 404 — файла нового года ещё нет: это не сбой, повторять незачем.
      if (res.status === 404) return null;
      if (res.ok) return parseTreasuryCsv(await res.text());
      console.log(`${year}: HTTP ${res.status}`);
    } catch (e) {
      console.log(`${year}: ${e.message}`);
    }
    if (k < 2) await new Promise((r) => setTimeout(r, load === fetch ? 5000 * (k + 1) : 0));
  }
  return null;
}

/** Обновить treasury.json в каталоге. Возвращает { ok, changed, curve, note }. */
export async function update(dir, { now = Date.now(), load = fetch } = {}) {
  const file = path.join(dir, 'treasury.json');
  let prev = null;
  try {
    prev = JSON.parse(await readFile(file, 'utf8'));
  } catch {
    /* файла ещё нет */
  }
  if (!validCurve(prev)) prev = null;
  // В первые дни января файл нового года пуст или отвечает 404 — берётся прошлый.
  const year = new Date(now).getUTCFullYear();
  const got = (await yearFile(year, load)) ?? (await yearFile(year - 1, load));
  if (got && (!prev || got.date > prev.date || (got.date === prev.date && JSON.stringify(got.tenors) !== JSON.stringify(prev.tenors)))) {
    // Есть ли рядом сводка архива ставок: страница не запрашивает файл, которого нет.
    const hasStats = await access(path.join(dir, 'apr-stats.json')).then(() => true, () => false);
    const curve = { date: got.date, tenors: got.tenors, takenAt: new Date(now).toISOString(), source: 'home.treasury.gov', hasStats };
    await mkdir(dir, { recursive: true });
    await writeFile(file, `${JSON.stringify(curve, null, 1)}\n`);
    return { ok: true, changed: true, curve, note: `записана кривая от ${curve.date}` };
  }
  const age = curveAge(prev, now);
  return {
    ok: age <= CURVE_WARN_DAYS,
    changed: false,
    curve: prev,
    note: prev ? `новой строки нет, остаётся кривая от ${prev.date} (${Math.floor(age)} дн.)` : 'ни новой кривой, ни прежнего файла',
  };
}

if (process.argv[1]?.endsWith('treasury.mjs')) {
  const k = process.argv.indexOf('--out');
  const res = await update(k >= 0 ? process.argv[k + 1] : 'data-branch');
  console.log(res.note);
  if (res.curve) console.log(Object.entries(res.curve.tenors).map(([n, t]) => `${n} ${(t.rate * 100).toFixed(2)}%`).join(' · '));
  process.exit(res.ok ? 0 : 1);
}
