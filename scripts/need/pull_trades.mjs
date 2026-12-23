// Сделки с опционами BTC на Deribit: окно 09:00–14:00 UTC (до часа входа), до 1000 сделок в сутки. Публичные данные, без ключа.
import { writeFileSync, readFileSync, existsSync, mkdirSync } from 'node:fs';
import { gzipSync, gunzipSync } from 'node:zlib';
const DAY = 86400000;
const from = Date.parse(process.argv[2] + 'T00:00:00Z'), to = Date.parse(process.argv[3] + 'T00:00:00Z');
const shard = Number(process.argv[4] ?? 0), shards = Number(process.argv[5] ?? 1);
mkdirSync('trades', { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const M = { JAN: 0, FEB: 1, MAR: 2, APR: 3, MAY: 4, JUN: 5, JUL: 6, AUG: 7, SEP: 8, OCT: 9, NOV: 10, DEC: 11 };
let got = 0, empty = 0;
let i = 0;
for (let d = from; d < to; d += DAY, i++) {
  if (i % shards !== shard) continue;
  const name = `trades/${new Date(d).toISOString().slice(0, 10)}.json.gz`;
  if (existsSync(name)) continue;
  const rows = [];
  for (const [h0, h1] of [[9, 14]]) {
    for (let a = 0; a < 4; a++) {
      try {
        const u = `https://history.deribit.com/api/v2/public/get_last_trades_by_currency_and_time?currency=BTC&kind=option&start_timestamp=${d + h0 * 3600000}&end_timestamp=${d + h1 * 3600000}&count=1000&include_old=true`;
        const j = await (await fetch(u, { signal: AbortSignal.timeout(20000) })).json();
        for (const t of j.result?.trades ?? []) {
          const [, e, k, cp] = t.instrument_name.split('-'); const m = /^(\d{1,2})([A-Z]{3})(\d{2})$/.exec(e); if (!m) continue;
          rows.push([t.timestamp, Date.UTC(2000 + +m[3], M[m[2]], +m[1], 8), +k, cp, t.iv, t.index_price, t.amount, t.price]);
        }
        break;
      } catch (e) { await sleep(1500 * (a + 1)); }
    }
    await sleep(120);
  }
  if (rows.length) { writeFileSync(name, gzipSync(Buffer.from(JSON.stringify(rows)))); got++; } else empty++;
}
console.log('shard', shard, 'дней', got, 'пустых', empty);
