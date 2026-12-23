#!/usr/bin/env python3
"""Проверка формулы «шанс, что цена коснётся страйка до даты расчёта» (web/pay.js, touchProbability).

    python touch.py --data ПАПКА

Лимитный ордер исполняется от касания, оферта — по цене в момент расчёта. Панель считает касание так:
вероятность расчёта за страйком по улыбке × отношение «касание / расчёт» логнормального мира с σ этого страйка.
Здесь эта формула на реальных улыбках декабря 2024 — декабря 2026 сверяется с часовыми минимумами и максимумами.
"""
import argparse
from need import *


def touch_ratio(S, K, s, T, mu_b, call):
    """Отношение вероятности касания к вероятности расчёта за барьером: принцип отражения со сносом."""
    v, m = s * np.sqrt(T), (mu_b - s * s / 2) * T
    x = np.log(K / S)
    sg = -1 if call else 1
    end = ndtr(sg * (x - m) / v)
    return (end + np.exp(2 * m * x / (v * v)) * ndtr(sg * (x + m) / v)) / np.maximum(end, 1e-12)


ap = argparse.ArgumentParser()
ap.add_argument('--data', required=True)
o = ap.parse_args()
h, dv, fits, _ = load(o.data)
px = Prices(h)
for call in (False, True):
    print('\nпродажа сверху' if call else 'покупка снизу', '— сделок; для каждой P: расчёт за страйком факт · касание: формула / факт, %')
    for name, lo, hi, ref, block in TENORS:
        g = []
        for day, T, a, b, c in fits:
            if lo <= T * 365 < hi:
                t0 = utc(dt.date.fromisoformat(day), ENTRY_HOUR)
                i0, i1 = px.i.get(int(t0 - HOUR)), px.i.get(int(t0 + T * YEAR - HOUR + 1))
                i1 = i1 if i1 is not None else px.i.get(int(round((t0 + T * YEAR) / HOUR) * HOUR - HOUR))
                if i0 is not None and i1 is not None:
                    g.append((T, a, b, c, px.close[i0], px.close[i1], px.low[i0 + 1:i1 + 1].min(), px.high[i0 + 1:i1 + 1].max()))
        T, a, b, c, S0, ST, lo_, hi_ = np.array(g).T
        F = S0 * np.exp(BASIS * T)
        cells = []
        for p in P[1:]:
            K = strike_for(p, F, T, a, b, c * a, call)
            z = np.clip(np.log(K / F) / np.sqrt(T), -2.6, 2.6)
            s = np.maximum(.05, a + b * z + c * z * z)
            model = np.minimum(1, p * touch_ratio(S0, K, s, T, BASIS, call))
            fact = (hi_ >= K) if call else (lo_ <= K)
            end = (ST >= K) if call else (ST <= K)
            cells.append(f'P {p*100:g}: {end.mean()*100:4.1f} · {model.mean()*100:4.1f} / {fact.mean()*100:4.1f}')
        print(f'{name:4} {len(g):5} | ' + ' | '.join(cells))
