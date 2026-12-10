#!/usr/bin/env python3
"""
Rolling 60-Minute (+100% in <1 Hour) Sprint Backtester on Real 1m Exness Data.
Tests aggressive 1m bidirectional strategies across ALL rolling 60-minute (60-candle)
windows in our 1,000 real 1m candles for BTCUSDm and ETHUSDm, measuring:
  - % of 1-hour windows that actually hit +100% ($1,000 -> $2,000+)
  - % of 1-hour windows that blow up (< $150)
  - Best 1-hour window return & exact minutes to hit +100%
  - Average final equity across ALL 1-hour windows (expectancy)
"""
import json
import math
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
CACHE = ROOT / "data" / "market_cache"


def ema(vals, p):
    out = [None] * len(vals)
    if len(vals) < p:
        return out
    k = 2.0 / (p + 1)
    out[p - 1] = sum(vals[:p]) / p
    for i in range(p, len(vals)):
        out[i] = vals[i] * k + out[i - 1] * (1.0 - k)
    return out


def sma_std(vals, p):
    means = [None] * len(vals)
    stds = [None] * len(vals)
    for i in range(p - 1, len(vals)):
        w = vals[i - p + 1 : i + 1]
        m = sum(w) / p
        v = sum((x - m) ** 2 for x in w) / p
        means[i] = m
        stds[i] = math.sqrt(v)
    return means, stds


def rsi(vals, p=14):
    out = [None] * len(vals)
    if len(vals) <= p:
        return out
    gains, losses = [], []
    for i in range(1, p + 1):
        d = vals[i] - vals[i - 1]
        gains.append(max(d, 0.0))
        losses.append(max(-d, 0.0))
    ag, al = sum(gains) / p, sum(losses) / p
    out[p] = 100.0 if al == 0 else 100.0 - 100.0 / (1.0 + ag / al)
    for i in range(p + 1, len(vals)):
        d = vals[i] - vals[i - 1]
        ag = (ag * (p - 1) + max(d, 0.0)) / p
        al = (al * (p - 1) + max(-d, 0.0)) / p
        out[i] = 100.0 if al == 0 else 100.0 - 100.0 / (1.0 + ag / al)
    return out


def sim_window(candles, sig_fn, start_i, end_i, spread_usd, risk_pct, sl_pct, tp_pct, max_lots):
    eq = 1000.0
    pos = None
    trades = 0
    hit_min = None
    for i in range(start_i, end_i):
        if eq <= 150.0:
            break
        c = candles[i]
        h, l, cl = c["high"], c["low"], c["close"]
        if pos:
            side, entry, lots, sl, tp = pos
            ex = None
            if side == "BUY":
                if l <= sl:
                    ex = sl
                elif h >= tp:
                    ex = tp
            else:
                if h >= sl:
                    ex = sl
                elif l <= tp:
                    ex = tp
            if ex is not None:
                pnl = ((ex - entry) if side == "BUY" else (entry - ex)) * lots - spread_usd * lots
                eq += pnl
                trades += 1
                pos = None
                if eq >= 2000.0:
                    hit_min = i - start_i
                    break
        if not pos:
            side = sig_fn(i)
            if side:
                sl_dist = cl * (sl_pct / 100.0)
                lots = min(max_lots, max(0.01, (eq * (risk_pct / 100.0)) / sl_dist))
                sl = cl * (1.0 - sl_pct / 100.0) if side == "BUY" else cl * (1.0 + sl_pct / 100.0)
                tp = cl * (1.0 + tp_pct / 100.0) if side == "BUY" else cl * (1.0 - tp_pct / 100.0)
                pos = (side, cl, lots, sl, tp)
    # Mark-to-market open position at 60m end
    if pos and eq > 150.0:
        side, entry, lots, sl, tp = pos
        cl = candles[end_i - 1]["close"]
        eq += ((cl - entry) if side == "BUY" else (entry - cl)) * lots - spread_usd * lots
    return eq, hit_min, trades


def evaluate_symbol(sym, filename, spread_usd, max_lots):
    candles = json.loads((CACHE / filename).read_text(encoding="utf-8"))["candles"]
    closes = [c["close"] for c in candles]
    highs = [c["high"] for c in candles]
    lows = [c["low"] for c in candles]
    n = len(candles)

    r14 = rsi(closes, 14)
    means20, stds20 = sma_std(closes, 20)
    ef5, es21 = ema(closes, 5), ema(closes, 21)

    # Non-overlapping + half-overlapping 60-minute windows (every 30 mins)
    windows = [(s, s + 60) for s in range(60, n - 60, 30)]
    results = []

    # 1. 1m BB + RSI Mean Reversion (various risk & SL/TP)
    for z_t in [1.6, 2.0, 2.4]:
        for sl_p, tp_p in [(0.20, 0.45), (0.25, 0.55), (0.30, 0.70)]:
            for risk_p in [35, 55, 80]:
                def sig(i, z=z_t):
                    if means20[i] is None or not stds20[i] or r14[i] is None:
                        return None
                    zv = (closes[i] - means20[i]) / stds20[i]
                    if zv <= -z and r14[i] <= 32:
                        return "BUY"
                    if zv >= z and r14[i] >= 68:
                        return "SELL"
                    return None

                eqs, hits, blown, fastest = [], 0, 0, None
                for s, e in windows:
                    eq, hm, tr = sim_window(candles, sig, s, e, spread_usd, risk_p, sl_p, tp_p, max_lots)
                    eqs.append(eq)
                    if eq >= 2000.0:
                        hits += 1
                        if hm is not None and (fastest is None or hm < fastest):
                            fastest = hm
                    if eq <= 150.0:
                        blown += 1
                results.append({
                    "sym": sym, "strat": "1m_BB_MeanRev",
                    "cfg": f"z={z_t},sl={sl_p}%,tp={tp_p}%,risk={risk_p}%",
                    "params": {"bbPeriod": 20, "zThresh": z_t, "rsiLo": 32, "rsiHi": 68, "slPct": sl_p, "tpPct": tp_p, "riskPerTradePct": risk_p},
                    "windows": len(windows),
                    "hit2k": hits,
                    "hitRate": round(hits / len(windows) * 100, 1),
                    "blown": blown,
                    "blownRate": round(blown / len(windows) * 100, 1),
                    "avgEq": round(sum(eqs) / len(eqs), 2),
                    "maxEq": round(max(eqs), 2),
                    "fastestMin": fastest,
                })

    # 2. 1m Momentum Breakout (EMA 5/21 + 5-bar Donchian)
    for sl_p, tp_p in [(0.20, 0.50), (0.25, 0.65), (0.35, 0.85)]:
        for risk_p in [35, 55, 80]:
            def sig(i):
                if ef5[i] is None or es21[i] is None or r14[i] is None:
                    return None
                dh = max(highs[i - 5 : i])
                dl = min(lows[i - 5 : i])
                if closes[i] >= dh and ef5[i] > es21[i] and r14[i] >= 55:
                    return "BUY"
                if closes[i] <= dl and ef5[i] < es21[i] and r14[i] <= 45:
                    return "SELL"
                return None

            eqs, hits, blown, fastest = [], 0, 0, None
            for s, e in windows:
                eq, hm, tr = sim_window(candles, sig, s, e, spread_usd, risk_p, sl_p, tp_p, max_lots)
                eqs.append(eq)
                if eq >= 2000.0:
                    hits += 1
                    if hm is not None and (fastest is None or hm < fastest):
                        fastest = hm
                if eq <= 150.0:
                    blown += 1
            results.append({
                "sym": sym, "strat": "1m_Momentum",
                "cfg": f"don=5,sl={sl_p}%,tp={tp_p}%,risk={risk_p}%",
                "params": {"breakoutPeriod": 5, "slPct": sl_p, "tpPct": tp_p, "riskPerTradePct": risk_p},
                "windows": len(windows),
                "hit2k": hits,
                "hitRate": round(hits / len(windows) * 100, 1),
                "blown": blown,
                "blownRate": round(blown / len(windows) * 100, 1),
                "avgEq": round(sum(eqs) / len(eqs), 2),
                "maxEq": round(max(eqs), 2),
                "fastestMin": fastest,
            })

    results.sort(key=lambda r: (r["avgEq"], r["hitRate"], -r["blownRate"]), reverse=True)
    return results


def main():
    for sym, fn, sp, ml in [("BTCUSDm", "BTCUSDT_1m.json", 20.0, 2.5), ("ETHUSDm", "ETHUSDT_1m.json", 1.50, 25.0)]:
        res = evaluate_symbol(sym, fn, sp, ml)
        print(f"\n=== {sym} Rolling 60-Minute Sprint Results ({res[0]['windows']} 1-hour windows tested) ===")
        print(f"{'Strategy':14} {'Hit+100%':9} {'Blown':8} {'AvgEq$':9} {'BestEq$':9} {'Fastest':8} Config")
        print("-" * 100)
        for r in res[:6]:
            fm = f"{r['fastestMin']}m" if r["fastestMin"] is not None else "-"
            print(
                f"{r['strat']:14} {r['hit2k']:2}/{r['windows']}({r['hitRate']:4.1f}%) "
                f"{r['blown']:2}({r['blownRate']:4.1f}%) ${r['avgEq']:8.2f} ${r['maxEq']:8.2f} {fm:8} {r['cfg']}"
            )


if __name__ == "__main__":
    main()
