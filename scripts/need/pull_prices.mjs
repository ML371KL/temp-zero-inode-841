// Часовые свечи BTCUSDT спот Bybit с июля 2021 и DVOL по дням с марта 2021.
import { writeFileSync } from 'node:fs';
const rows = new Map();
let end = Date.now();
const get = async (u) => { for (let a = 0; a < 5; a++) { try { return await (await fetch(u, { signal: AbortSignal.timeout(20000) })).json(); } catch { await new Promise((r) => setTimeout(r, 1000 * (a + 1))); } } throw new Error(u); };
for (let p = 0; p < 60; p++) {
  const j = await get(`https://api.bybit.com/v5/market/kline?category=spot&symbol=BTCUSDT&interval=60&limit=1000&end=${end}`);
  const l = j.result?.list ?? []; if (!l.length) break;
  for (const r of l) rows.set(+r[0], [+r[0], +r[1], +r[2], +r[3], +r[4]]);
  end = +l[l.length - 1][0] - 1; if (l.length < 1000) break;
}
const h = [...rows.values()].sort((a, b) => a[0] - b[0]);
writeFileSync('h1.json', JSON.stringify(h));
console.log('часов', h.length, new Date(h[0][0]).toISOString(), new Date(h[h.length - 1][0]).toISOString());
const dv = new Map();
let e2 = Date.now(); const s0 = Date.UTC(2021, 2, 24);
for (let p = 0; p < 10; p++) {
  const j = await get(`https://www.deribit.com/api/v2/public/get_volatility_index_data?currency=BTC&start_timestamp=${s0}&end_timestamp=${e2}&resolution=1D`);
  const d = j.result?.data ?? []; if (!d.length) break; for (const r of d) dv.set(r[0], r); if (!j.result.continuation) break; e2 = j.result.continuation;
}
const dvol = [...dv.values()].sort((a, b) => a[0] - b[0]); writeFileSync('dvol.json', JSON.stringify(dvol));
console.log('DVOL дней', dvol.length, new Date(dvol[0][0]).toISOString(), 'последние', JSON.stringify(dvol.slice(-2)));
