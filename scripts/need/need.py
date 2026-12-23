#!/usr/bin/env python3
"""Таблица «сколько Bybit должен платить за риск, чтобы такие сделки вышли в ноль».

Запуск (нужны numpy и scipy):
    python need.py --data ПАПКА [--out ../../web/need.js] [--boot 1000]

В папке --data лежат:
    h1.json    — часовые свечи BTCUSDT спот Bybit   (pull_prices.mjs)
    dvol.json  — индекс волатильности DVOL по дням   (pull_prices.mjs)
    fits.pkl   — дневные улыбки по сделкам Deribit   (pull_trades.mjs, затем fit.py);
                 если его нет, берётся fits.csv.gz рядом с этим файлом.

Как считается — README.md рядом.
"""
import argparse, csv, datetime as dt, gzip, json, math, os, pickle
import numpy as np
from scipy.special import ndtr

HOUR = 3_600_000
DAY = 86_400_000
YEAR = 365 * DAY
RF = 0.042        # T-bill, средний уровень последних двух лет
RB = 0.001        # ставка по монете
BASIS = 0.05      # базис форварда к споту, годовых
ENTRY_HOUR = 14   # час входа, UTC
MIN_EVENTS = 5    # меньше независимых конвертаций — оценка ступени ненадёжна
FIRST, LAST = dt.date(2021, 7, 20), dt.date(2026, 12, 22)
SPLIT = dt.date(2024, 12, 1)   # с этого дня есть настоящие улыбки каждого дня
MIN_DAYS = 20         # меньше дней — отношение платы ненадёжно
MAX_RATIO_SD = .10    # погрешность отношения больше — тоже
MAX_NOISE = .5

P = [.025, .05, .10, .15, .25, .40, .50]
# имя срока, границы срока подгонок в сутках, опорный срок регрессии, длина блока бутстрапа (наблюдений)
TENORS = [('8h', .5, 1.2, .75, 10), ('1d', 1.2, 2.2, 1, 10), ('8d', 5, 10, 8, 21),
          ('36d', 22, 45, 30, 60), ('64d', 45, 80, 60, 100), ('92d', 80, 130, 90, 150)]


def utc(d, hour=0):
    return dt.datetime(d.year, d.month, d.day, hour, tzinfo=dt.timezone.utc).timestamp() * 1000


def last_friday(y, m):
    last = dt.date(y + (m == 12), m % 12 + 1, 1) - dt.timedelta(days=1)
    return last - dt.timedelta(days=(last.weekday() - 4) % 7)


def expiry(name, d):
    """Дата расчёта оферты, купленной в день d в 14:00 UTC."""
    if name == '8h':
        return d + dt.timedelta(days=1)
    if name == '1d':
        return d + dt.timedelta(days=2)
    if name == '8d':
        e = d + dt.timedelta(days=5)
        return e + dt.timedelta(days=(4 - e.weekday()) % 7)
    # Месячные и квартальные серии рассчитываются в последнюю пятницу месяца: берётся
    # та, что ближе всего к сроку ступени. Поэтому средний срок ступени и есть её имя.
    target = int(name[:-1])
    months = [(d.year + (d.month + k - 1) // 12, (d.month + k - 1) % 12 + 1) for k in range(6)]
    return min((last_friday(y, m) for y, m in months), key=lambda e: abs((e - d).days - target))


def read(name):
    with gzip.open(os.path.join(os.path.dirname(os.path.abspath(__file__)), name), 'rt') as fh:
        return [(r['day'], float(r['T']), float(r['a']), float(r['b']), float(r['c'])) for r in csv.DictReader(fh)]


def load(folder):
    h = json.load(open(os.path.join(folder, 'h1.json')))
    dv = {dt.datetime.fromtimestamp(r[0] / 1000, dt.timezone.utc).strftime('%Y-%m-%d'): r[1] / 100
          for r in json.load(open(os.path.join(folder, 'dvol.json')))}   # r[1] — открытие дня, 00:00 UTC
    p = os.path.join(folder, 'fits.pkl')
    if os.path.exists(p):
        fits = [(f[0], float(f[2]), float(f[3]), float(f[4]), float(f[5])) for f in pickle.load(open(p, 'rb'))]   # день, T, σ у денег, наклон, кривизна
    else:
        fits = read('fits.csv.gz')
    # Улыбки первых чисел месяцев 08.2021–11.2024 — по открытым выборкам сделок Tardis (README).
    old = read('fits_2021_2024.csv.gz')
    return h, dv, fits, [x for x in old if x[0] < SPLIT.isoformat()]


class Prices:
    def __init__(self, h):
        self.t = np.array([r[0] for r in h], float)
        self.close = np.array([r[4] for r in h])
        self.low = np.array([r[3] for r in h])
        self.high = np.array([r[2] for r in h])
        self.i = {int(r[0]): k for k, r in enumerate(h)}
        lr = np.diff(np.log(self.close), prepend=math.log(self.close[0]))
        self.c2 = np.concatenate([[0], np.cumsum(lr * lr)])

    def at(self, ts):
        """Цена на момент ts — закрытие часовой свечи, кончающейся в ts."""
        k = self.i.get(int(ts - HOUR))
        return None if k is None else self.close[k]

    def rv(self, ts, days):
        """Реализованная волатильность за последние days суток до ts."""
        i = np.searchsorted(self.t, ts - HOUR)
        a = max(1, i - 24 * days + 1)
        return math.sqrt((self.c2[i + 1] - self.c2[a]) / (i + 1 - a) * 24 * 365)


def features(px, dv, day, ts, T, ref):
    return [1, math.log(px.rv(ts, 3) / dv[day]), math.log(px.rv(ts, 14) / dv[day]), math.log(T * 365 / ref)]


def smile_model(px, dv, fits, lo, hi, ref):
    """σ у денег = DVOL × exp(регрессия); наклон и кривизна — медианы. Без забегания вперёд: DVOL на открытие дня."""
    X, Y, B, C = [], [], [], []
    for day, T, a, b, c in fits:
        if lo <= T * 365 < hi and day in dv:
            X.append(features(px, dv, day, utc(dt.date.fromisoformat(day), ENTRY_HOUR), T, ref))
            Y.append(math.log(a / dv[day]))
            B.append(b)
            C.append(c * a)
    co, *_ = np.linalg.lstsq(np.array(X), np.array(Y), rcond=None)
    res = np.array(Y) - np.array(X) @ co
    return co, float(np.median(B)), float(np.median(C)), len(Y), float(np.median(np.abs(res)))


def sample(px, dv, model, name, ref):
    co, b, c, *_ = model
    out = []
    d = FIRST
    while d < LAST:
        day, dd = d.isoformat(), d
        d += dt.timedelta(days=1)
        e = expiry(name, dd)
        if day not in dv:
            continue
        t0, t1 = utc(dd, ENTRY_HOUR), utc(e, 8)
        S0, ST = px.at(t0), px.at(t1)
        if not S0 or not ST:
            continue
        T = (t1 - t0) / YEAR
        out.append((dv[day] * math.exp(co @ np.array(features(px, dv, day, t0, T, ref))), T, S0, ST, t0, t1))
    return np.array(out).T


def quote(F, K, T, a, b, c, call):
    """Вероятность конвертации и цена опциона на улыбке σ(z) = a + b·z + (c/a)·z², z = ln(K/F)/√T."""
    q = np.sqrt(T)
    z = np.clip(np.log(K / F) / q, -2.6, 2.6)
    s = np.maximum(.05, a + b * z + c / a * z * z)
    v = s * q
    d1 = (np.log(F / K) + v * v / 2) / v
    skew = F * np.exp(-d1 * d1 / 2) / math.sqrt(2 * math.pi) * (b + 2 * c / a * z) / K
    if call:
        return np.clip(ndtr(d1 - v) - skew, 0, 1), F * ndtr(d1) - K * ndtr(d1 - v)
    return np.clip(ndtr(v - d1) + skew, 0, 1), K * ndtr(v - d1) - F * ndtr(-d1)


def strike_for(p, F, T, a, b, c, call):
    w = np.maximum(a, .2) * np.sqrt(T)
    lo, hi = (F * np.exp(-w), F * np.exp(3.6 * w)) if call else (F * np.exp(-3.6 * w), F * np.exp(w))
    for _ in range(50):
        m = (lo + hi) / 2
        x = quote(F, m, T, a, b, c, call)[0]
        up = x > p if call else x < p
        lo, hi = np.where(up, m, lo), np.where(up, hi, m)
    return (lo + hi) / 2


def episodes(hit, t0, t1):
    """Сколько раз конвертация случалась независимо: следующий счёт — со сделки, купленной после прошлого расчёта."""
    n, last = 0, -math.inf
    for h, a, b in zip(hit, t0, t1):
        if h and a > last:
            n, last = n + 1, b
    return n


def outcome(p, T, S0, ST, a, b, c, call, basis, price_only=False):
    """Сделка с шансом p на улыбке (a, b, c). Итог при доле платы s, годовых: A + s·B, где A — потеря, B — плата за риск."""
    F = S0 * np.exp(basis * T)
    L = T * 365 + 20 / 1440
    K = strike_for(p, F, T, a, b, c, call)
    price = quote(F, K, T, a, b, c, call)[1]
    if call:
        i0 = np.exp(RB * L / 365) - 1
        fair = 1 / (np.exp(-RB * L / 365) - price / F) - 1
        keep, hold, hit = np.minimum(ST, K) / S0, ST / S0, ST >= K
    else:
        i0 = np.exp(RF * L / 365) - 1
        fair = 1 / (np.exp(-RF * L / 365) - price / K) - 1
        keep, hold, hit = np.minimum(1, ST / K), 1 + i0, ST <= K
    if price_only:
        keep = 1.
    # Итог: (1 + i0 + s·(fair − i0))·keep − hold.
    return ((1 + i0) * keep - hold) / L * 365, (fair - i0) * keep / L * 365, hit, K


def premium_ratio(px, dv, model, fits, call, lo, hi, ref, basis, boots=1000):
    """Плата за риск по настоящим улыбкам, делённая на плату по модели, — на одних и тех же днях и датах расчёта.

    Возвращает по сетке P: (отношение, его погрешность в долях, дней). Погрешность — отбор дней с возвратом.
    """
    d = []
    for day, T, a, b, c in fits:
        if lo <= T * 365 < hi and day in dv:
            t0 = utc(dt.date.fromisoformat(day), ENTRY_HOUR)
            S0 = px.at(t0)
            if S0:
                d.append((T, S0, a, b, c * a, dv[day] * math.exp(model[0] @ np.array(features(px, dv, day, t0, T, ref))), dt.date.fromisoformat(day).toordinal()))
    if not d:
        return [(1., math.inf, 0)] * len(P)
    T, S0, a, b, c, am, day = np.array(d).T
    _, day = np.unique(day, return_inverse=True)
    n = day.max() + 1
    idx = np.random.default_rng(841).integers(0, n, (boots, n))
    out = []
    for p in P:
        # Плата — цена опциона, от хода цены BTC после покупки не зависит: ST = S0.
        r, m = (np.bincount(day, outcome(p, T, S0, S0, *x, call, basis, True)[1], n) for x in ((a, b, c), (am, model[1], model[2])))
        out.append((r.sum() / m.sum(), float(np.std(r[idx].sum(1) / m[idx].sum(1)) / (r.sum() / m.sum())), n))
    return out


def table(px, dv, fits, old, call, boots, basis=BASIS):
    """«Нужно» по одной сделке в день. День с настоящей улыбкой на эту дату расчёта (с 12.2024) считается по ней;
    остальные — по модели, у которой плата приведена к настоящим улыбкам своих лет (premium_ratio), а потеря — как есть."""
    rng = np.random.default_rng(841)
    real = {(day, round((utc(dt.date.fromisoformat(day), ENTRY_HOUR) + T * YEAR) / HOUR)): (a, b, c * a) for day, T, a, b, c in fits}
    res = []
    for name, lo, hi, ref, block in TENORS:
        model = smile_model(px, dv, fits, lo, hi, ref)
        a, T, S0, ST, t0, t1 = sample(px, dv, model, name, ref)
        n = len(T)
        plain = a
        own = [real.get((dt.datetime.fromtimestamp(x / 1000, dt.timezone.utc).strftime('%Y-%m-%d'), round(y / HOUR))) for x, y in zip(t0, t1)]
        seen = np.array([x is not None for x in own])
        late = t0 >= utc(SPLIT)
        a, b, c = np.array([x or (s, model[1], model[2]) for x, s in zip(own, a)]).T
        ratios = [premium_ratio(px, dv, model, x, call, lo, hi, ref, basis) for x in (old, fits)]
        row = dict(name=name, T=float(np.median(T) * 365), n=n, fits=model[3], err=model[4], seen=int(seen.sum()), late=int(late.sum()), cells=[])
        idx = (rng.integers(0, n, (boots, max(1, n // block)))[:, :, None] + np.arange(block)) % n
        noise = rng.standard_normal((2, boots))
        parts = [~seen & ~late, ~seen & late]
        for j, p in enumerate(P):
            A, B, hit, K = outcome(p, T, S0, ST, a, b, c, call, basis)
            # Случаи — меньшее из двух счётов, по улыбкам и по модели: на грани пяти доля прыгала бы вдвое.
            events = min(episodes(x, t0, t1) for x in (hit, outcome(p, T, S0, ST, plain, model[1], model[2], call, basis)[2]))
            k = [x[j] for x in ratios]
            sumB = [B[m].sum() for m in parts]
            total = lambda ks: -A.sum() / (B[seen].sum() + ks[0] * sumB[0] + ks[1] * sumB[1])
            use = [x[0] for x in k]
            # Мало дней или отношение неточное — берётся более строгое из двух: с поправкой и без неё.
            weak = k[0][2] < MIN_DAYS or k[0][1] > MAX_RATIO_SD
            if weak and total(use) < total([1, use[1]]):
                use[0] = 1.
            sd = [min(x[1], MAX_NOISE) for x in k]
            Ab = A[idx].sum(axis=(1, 2))
            Bb = (B * seen)[idx].sum(axis=(1, 2)) + sum((B * m)[idx].sum(axis=(1, 2)) * u * np.exp(e * z) for m, u, e, z in zip(parts, use, sd, noise))
            bs = np.sort(-Ab / Bb)
            late_ = lambda m: float(-A[m].sum() / B[m].sum())
            row['cells'].append(dict(p=p, need=float(total(use)), lo=float(np.quantile(bs, .05)), hi=float(np.quantile(bs, .95)), sd=float(bs.std()), ratio=k, use=use, weak=weak,
                                     plain=float(total([1, 1])), real=late_(seen), before=float(-A[~late].sum() / (B[~late].sum() * use[0])),
                                     fact=float(hit.mean()), events=events, m=float(np.median(K / S0 - 1))))
        # Мало независимых случаев — своей оценки нет: берётся доля с соседней, более
        # рискованной ступени, если она выше. Иначе «почти не бывало» читалось бы как «бесплатно».
        for x in row['cells']:
            x['raw'] = x['need']
        for j in range(len(P) - 2, -1, -1):
            x, up = row['cells'][j], row['cells'][j + 1]
            if x['events'] < MIN_EVENTS and up['need'] > x['need']:
                x['need'], x['sd'] = up['need'], max(x['sd'], up['sd'])
        res.append(row)
    return res


def show(title, t):
    print(f'\n{title}')
    print('срок   T, сут  сделок подгонок | ' + ' | '.join(f'P {p*100:g}%: факт, нужно (5–95 %), случаев' for p in P))
    for r in t:
        print(f"{r['name']:5} {r['T']:6.2f} {r['n']:6} {r['fits']:6}   | " + ' | '.join(
            f"{c['fact']*100:4.1f}  {c['need']*100:4.0f}{'*' if c['raw'] != c['need'] else ' '} ({c['lo']*100:.0f}…{c['hi']*100:.0f}) {c['events']}" for c in r['cells']))


def show_level(title, t):
    """Из чего сложилось: плата «по улыбкам / по модели» до 12.2024 и «нужно» по отрезкам."""
    print(f'\n{title}')
    for r in t:
        print(f"{r['name']:4} дней с настоящей улыбкой {r['seen']} из {r['late']} после 12.2024 | " + ' | '.join(
            f"P {c['p']*100:g}%: плата ×{c['ratio'][0][0]:.2f}±{c['ratio'][0][1]*100:.0f}% ({c['ratio'][0][2]} дн.{', мало' if c['weak'] else ''}, взято {c['use'][0]:.2f}); "
            f"до {c['before']*100:.0f}, после {c['real']*100:.0f}, без поправки {c['plain']*100:.0f}" for c in r['cells']))


def js(buy, sell, h):
    d = lambda ts: dt.datetime.fromtimestamp(ts / 1000, dt.timezone.utc).strftime('%Y-%m-%d')
    f = lambda x: f'{x:.4f}'.rstrip('0').rstrip('.')
    def side(t):
        rows = ',\n'.join(
            f"      {{ name: '{r['name']}', days: {f(r['T'])}, n: {r['n']},\n        need: [{', '.join(f(c['need']) for c in r['cells'])}],\n"
            f"        sd: [{', '.join(f(c['sd']) for c in r['cells'])}],\n        fact: [{', '.join(f(c['fact']) for c in r['cells'])}],\n        events: [{', '.join(str(c['events']) for c in r['cells'])}] }}" for r in t)
        return f'{{\n    tenors: [\n{rows},\n    ],\n  }}'
    return f"""// Файл собран scripts/need/need.py — руками не править.
//
// Сколько Bybit должен платить за риск (доля справедливой платы, 1 = цена рынка
// опционов), чтобы такие сделки на истории вышли в ноль: Buy Low — против T-bill,
// Sell High — против «просто держать BTC». Описание — scripts/need/README.md.
//   days — срок до расчёта в сутках (медиана по сделкам), n — сделок в расчёте,
//   need — доля по сетке P, sd — её погрешность (блочный бутстрап), fact — доля
//   сделок, где конвертация случилась, events — сколько раз она случалась
//   независимо. Меньше пяти случаев — берётся доля соседней, более рискованной
//   ступени, если она выше.
// С 12.2024 — по настоящим улыбкам каждого дня, раньше — модель по DVOL, плата
// приведена к улыбкам первых чисел месяцев (README, «Откуда уровень»).

export const NEED = {{
  from: '{FIRST.isoformat()}',
  to: '{d(h[-1][0])}',
  p: [{', '.join(f(p) for p in P)}],
  buy: {side(buy)},
  sell: {side(sell)},
}};
"""


if __name__ == '__main__':
    ap = argparse.ArgumentParser()
    ap.add_argument('--data', required=True)
    ap.add_argument('--out')
    ap.add_argument('--boot', type=int, default=1000)
    ap.add_argument('--basis', type=float, default=BASIS)
    o = ap.parse_args()
    h, dv, fits, old = load(o.data)
    px = Prices(h)
    buy = table(px, dv, fits, old, False, o.boot, o.basis)
    sell = table(px, dv, fits, old, True, o.boot, o.basis)
    show('BUY LOW: доля платы, при которой сделки вышли в ноль к T-bill', buy)
    show('SELL HIGH: доля платы, при которой сделки вышли в ноль к удержанию BTC', sell)
    show_level('Из чего сложилось, BUY LOW', buy)
    show_level('Из чего сложилось, SELL HIGH', sell)
    if o.out:
        open(o.out, 'w').write(js(buy, sell, h))
        print('записано', o.out)
