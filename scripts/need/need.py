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


def load(folder):
    h = json.load(open(os.path.join(folder, 'h1.json')))
    dv = {dt.datetime.fromtimestamp(r[0] / 1000, dt.timezone.utc).strftime('%Y-%m-%d'): r[1] / 100
          for r in json.load(open(os.path.join(folder, 'dvol.json')))}   # r[1] — открытие дня, 00:00 UTC
    p = os.path.join(folder, 'fits.pkl')
    if os.path.exists(p):
        fits = [(f[0], float(f[2]), float(f[3]), float(f[4]), float(f[5])) for f in pickle.load(open(p, 'rb'))]   # день, T, σ у денег, наклон, кривизна
    else:
        with gzip.open(os.path.join(os.path.dirname(os.path.abspath(__file__)), 'fits.csv.gz'), 'rt') as fh:
            fits = [(r['day'], float(r['T']), float(r['a']), float(r['b']), float(r['c'])) for r in csv.DictReader(fh)]
    return h, dv, fits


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


def outcome(p, T, S0, ST, a, b, c, call, basis):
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
    # Итог: (1 + i0 + s·(fair − i0))·keep − hold.
    return ((1 + i0) * keep - hold) / L * 365, (fair - i0) * keep / L * 365, hit, K


def common(px, dv, fits, model, lo, hi, ref):
    """Сделки общего отрезка (12.2024–12.2026): настоящая улыбка дня и модельная σ того же дня."""
    out = []
    for day, T, a, b, c in fits:
        if not lo <= T * 365 < hi or day not in dv:
            continue
        t0 = utc(dt.date.fromisoformat(day), ENTRY_HOUR)
        t1 = round((t0 + T * YEAR) / HOUR) * HOUR
        S0, ST = px.at(t0), px.at(t1)
        if S0 and ST:
            out.append((T, S0, ST, a, b, c * a, dv[day] * math.exp(model[0] @ np.array(features(px, dv, day, t0, T, ref))), t0, t1))
    return np.array(out).T


def level(deals, model, call, block, boots, basis, pick=None):
    """Поправка таблицы на настоящие улыбки: «нужно» по ним, делённое на «нужно» по модели, на одних и тех же сделках.

    Модель даёт σ «обычного» дня, а в дни событий опционы дороже и цена ходит дальше: средняя плата за риск по
    модели занижена (kb), средняя потеря завышена (ka) — страйк в такие дни стоит слишком близко. Поправка — ka/kb.
    Где на общем отрезке меньше MIN_EVENTS независимых конвертаций, она берётся с соседней, более рискованной
    ступени; нет и там — поправки нет.
    """
    T, S0, ST, a, b, c, am, t0, t1 = deals if pick is None else deals[:, pick]
    day = ((t0 - t0.min()) / DAY).astype(int)
    nd = day.max() + 1
    rng = np.random.default_rng(841)
    idx = (rng.integers(0, nd, (boots, max(1, nd // block)))[:, :, None] + np.arange(block)) % nd
    res = []
    for p in P:
        Ar, Br, hit, _ = outcome(p, T, S0, ST, a, b, c, call, basis)
        Am, Bm, *_ = outcome(p, T, S0, ST, am, model[1], model[2], call, basis)
        x = dict(p=p, events=episodes(hit, t0, t1), real=-Ar.sum() / Br.sum(), model=-Am.sum() / Bm.sum(), k=1., sd=0.)
        if x['events'] >= MIN_EVENTS:
            by = [np.bincount(day, v, nd)[idx].sum(axis=(1, 2)) for v in (Ar, Br, Am, Bm)]
            with np.errstate(all='ignore'):
                q = by[0] / by[2] * by[3] / by[1]
            x.update(ka=Ar.sum() / Am.sum(), kb=Br.sum() / Bm.sum(), k=x['real'] / x['model'], sd=float(np.std(np.log(q[q > 0]))))
        res.append(x)
    for j in range(len(P) - 2, -1, -1):
        if res[j]['events'] < MIN_EVENTS:
            res[j]['k'], res[j]['sd'] = res[j + 1]['k'], res[j + 1]['sd']
    return res


def table(px, dv, fits, call, boots, basis=BASIS):
    rng = np.random.default_rng(841)
    res = []
    for name, lo, hi, ref, block in TENORS:
        model = smile_model(px, dv, fits, lo, hi, ref)
        deals = common(px, dv, fits, model, lo, hi, ref)
        fix = level(deals, model, call, block, boots, basis)
        a, T, S0, ST, t0, t1 = sample(px, dv, model, name, ref)
        b, c = model[1], model[2]
        row = dict(name=name, T=float(np.median(T) * 365), n=len(T), fits=model[3], err=model[4], cells=[])
        n = len(T)
        k = max(1, n // block)
        idx = (rng.integers(0, n, (boots, k))[:, :, None] + np.arange(block)) % n
        noise = rng.standard_normal(boots)
        for p, f in zip(P, fix):
            A, B, hit, K = outcome(p, T, S0, ST, a, b, c, call, basis)
            need = -A.mean() / B.mean() * f['k']
            bs = -A[idx].mean(axis=(1, 2)) / B[idx].mean(axis=(1, 2))
            # Погрешность поправки — отдельный источник: она оценена на двух годах.
            bs = np.sort(bs * f['k'] * np.exp(f['sd'] * noise))
            row['cells'].append(dict(p=p, need=need, lo=float(np.quantile(bs, .05)), hi=float(np.quantile(bs, .95)), sd=float(bs.std()), fix=f,
                                     fact=float(hit.mean()), events=episodes(hit, t0, t1), market=float(A.mean() + B.mean()), pay=float(B.mean()), m=float(np.median(K / S0 - 1))))
        # Мало независимых случаев — своей оценки нет: берётся доля с соседней, более
        # рискованной ступени, если она выше. Иначе «почти не бывало» читалось бы как «бесплатно».
        for c in row['cells']:
            c['raw'] = c['need']
        for j in range(len(P) - 2, -1, -1):
            c, up = row['cells'][j], row['cells'][j + 1]
            if c['events'] < MIN_EVENTS and up['need'] > c['need']:
                c['need'], c['sd'] = up['need'], max(c['sd'], up['sd'])
        res.append(row)
    return res


def show(title, t):
    print(f'\n{title}')
    print('срок   T, сут  сделок подгонок | ' + ' | '.join(f'P {p*100:g}%: факт, нужно (5–95 %), случаев' for p in P))
    for r in t:
        print(f"{r['name']:5} {r['T']:6.2f} {r['n']:6} {r['fits']:6}   | " + ' | '.join(
            f"{c['fact']*100:4.1f}  {c['need']*100:4.0f}{'*' if c['raw'] != c['need'] else ' '} ({c['lo']*100:.0f}…{c['hi']*100:.0f}) {c['events']}" for c in r['cells']))


def show_level(title, t):
    """Общий отрезок: «нужно» по настоящим улыбкам, по модели и после поправки; сама поправка (из неё потеря и плата)."""
    print(f'\n{title}')
    worst = 0
    for r in t:
        s = []
        for c in r['cells']:
            f = c['fix']
            err = (f['model'] * f['k'] - f['real']) * 100
            own = f['events'] >= MIN_EVENTS
            worst = max(worst, abs(err))
            s.append(f"P {f['p']*100:g}%: {f['real']*100:.0f} / {f['model']*100:.0f} → {f['model']*f['k']*100:.0f} (×{f['k']:.2f}±{f['k']*f['sd']:.2f}" + (f" = {f['ka']:.2f}/{f['kb']:.2f}" if own else ', соседняя') + f", случаев {f['events']})" + ('  !' if abs(err) > 5 else ''))
        print(f"{r['name']:4} " + ' | '.join(s))
    print(f'наибольшее расхождение {worst:.0f} п.')


def cross(px, dv, fits, call, basis=BASIS):
    """Проверка вне выборки: поправка — с одних кварталов, сверка — на других (по очереди). Ошибки «нужно», пункты."""
    for name, lo, hi, ref, block in TENORS:
        model = smile_model(px, dv, fits, lo, hi, ref)
        deals = common(px, dv, fits, model, lo, hi, ref)
        half = ((deals[7] - deals[7].min()) / DAY // 91) % 2
        e = np.zeros((2, 3, len(P)))
        for g in (0, 1):
            f, o = (level(deals, model, call, block, 50, basis, half == x) for x in (g, 1 - g))
            for j in range(len(P)):
                kb = f[j].get('kb', 1)
                e[g, :, j] = [(o[j]['model'] * k - o[j]['real']) * 100 for k in (1, 1 / kb, f[j]['k'])]
        e = np.sqrt((e ** 2).mean(axis=0))
        print(f'{name:4} ' + ' | '.join(f'P {p*100:g}%: {e[0, j]:.0f} → {e[1, j]:.0f} → {e[2, j]:.0f}' for j, p in enumerate(P)))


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
// Уровень приведён к настоящим улыбкам 12.2024–12.2026 (README, «Поправка»).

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
    h, dv, fits = load(o.data)
    px = Prices(h)
    buy = table(px, dv, fits, False, o.boot, o.basis)
    sell = table(px, dv, fits, True, o.boot, o.basis)
    show('BUY LOW: доля платы, при которой сделки вышли в ноль к T-bill', buy)
    show('SELL HIGH: доля платы, при которой сделки вышли в ноль к удержанию BTC', sell)
    show_level('Поправка на настоящие улыбки, BUY LOW (12.2024–12.2026): по улыбкам / по модели → после поправки', buy)
    show_level('Поправка на настоящие улыбки, SELL HIGH', sell)
    print('\nВне выборки, ошибка «нужно» в пунктах: без поправки → только плата → плата и потеря')
    for call in (False, True):
        print('SELL HIGH' if call else 'BUY LOW')
        cross(px, dv, fits, call, o.basis)
    if o.out:
        open(o.out, 'w').write(js(buy, sell, h))
        print('записано', o.out)
