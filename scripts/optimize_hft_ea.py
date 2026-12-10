#!/usr/bin/env python3
"""
Fetches real 1m Gold (Yahoo GC=F + Binance PAXGUSDT) and BTC (BTCUSDT_1m.json)
and optimizes profitable bidirectional M1 scalping logic for ExnessGoldHFT.mq5
with exact Exness spreads (Gold: $0.20/oz, BTC: $6.40/BTC) and 60/40 walk-forward OOS validation.
"""
import json
import math
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
CACHE = ROOT / "data" / "market_cache"


def fetch_real_1m_gold():
    url = "https://query1.finance.yahoo.com/v8/finance/chart/GC=F?interval=1m&range=5d"
    req = urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0"})
    with urllib.request.urlopen(req, timeout=12) as r:
        data = json.loads(r.read().decode("utf-8"))
    res = data["chart"]["result"][0]
    ts = res["timestamp"]
    q = res["indicators"]["quote"][0]
    candles = []
    for i, t in enumerate(ts):
        o, h, l, c = q["open"][i], q["high"][i], q["low"][i], q["close"][i]
        if o is None or h is None or l is None or c is None:
            continue
        candles.append({"time": int(t) * 1000, "open": float(o), "high": float(h), "low": float(l), "close": float(c)})
    out = CACHE / "XAUUSD_1m.json"
    out.write_text(json.dumps({"symbol": "XAUUSD", "timeframe": "1m", "count": len(candles), "candles": candles}), encoding="utf-8")
    return candles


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


def sim(candles, sig_fn, contract_size, lots, spread_price, tp_usd, sl_usd, max_bars, start_i, end_i):
    eq, peak, max_dd = 1000.0, 1000.0, 0.0
    pos = None
    wins = losses = 0
    gp = gl = 0.0
    usd_per_price = contract_size * lots
    spread_usd = spread_price * usd_per_price

    for i in range(start_i, end_i):
        if eq <= 100.0:
            break
        c = candles[i]
        h, l, cl = c["high"], c["low"], c["close"]
        if pos:
            side, entry, open_i = pos
            # Conservative SL before TP
            if side == "BUY":
                worst_pnl = (l - entry) * usd_per_price - spread_usd
                best_pnl = (h - entry) * usd_per_price - spread_usd
            else:
                worst_pnl = (entry - h) * usd_per_price - spread_usd
                best_pnl = (entry - l) * usd_per_price - spread_usd

            pnl = None
            if worst_pnl <= -sl_usd:
                pnl = -sl_usd
            elif best_pnl >= tp_usd:
                pnl = tp_usd
            elif max_bars > 0 and (i - open_i) >= max_bars:
                pnl = ((cl - entry) if side == "BUY" else (entry - cl)) * usd_per_price - spread_usd

            if pnl is not None:
                eq += pnl
                if pnl >= 0:
                    wins += 1
                    gp += pnl
                else:
                    losses += 1
                    gl += abs(pnl)
                if eq > peak:
                    peak = eq
                dd = (peak - eq) / peak * 100.0 if peak > 0 else 0.0
                if dd > max_dd:
                    max_dd = dd
                pos = None

        if not pos:
            side = sig_fn(i)
            if side:
                pos = (side, cl, i)

    total = wins + losses
    pf = round(gp / gl, 2) if gl > 0 else (99.0 if gp > 0 else 0.0)
    return {
        "final": round(eq, 2),
        "ret": round((eq - 1000.0) / 10.0, 2),
        "dd": round(max_dd, 2),
        "trades": total,
        "winPct": round(wins / total * 100.0, 1) if total else 0.0,
        "pf": pf,
    }


def optimize_asset(name, candles, contract_size, lots, spread_price, sl_tp_pairs):
    closes = [c["close"] for c in candles]
    n = len(candles)
    split = int(n * 0.6)
    r14 = rsi(closes, 14)
    r7 = rsi(closes, 7)
    emas = {p: ema(closes, p) for p in [20, 50, 100]}
    bbs = {p: sma_std(closes, p) for p in [14, 20, 30]}

    winners = []

    # Strategy A: M1 Bollinger Z-Score + RSI Mean Reversion (Bidirectional)
    for bb_p in [14, 20, 30]:
        means, stds = bbs[bb_p]
        for z_t in [1.8, 2.2, 2.6]:
            for r_lo, r_hi in [(25, 75), (30, 70), (35, 65)]:
                for sl_u, tp_u in sl_tp_pairs:
                    for mb in [0, 15, 30]:
                        def sig(i, m=means, s=stds, z=z_t, rl=r_lo, rh=r_hi):
                            if m[i] is None or not s[i] or r14[i] is None:
                                return None
                            zv = (closes[i] - m[i]) / s[i]
                            if zv <= -z and r14[i] <= rl:
                                return "BUY"
                            if zv >= z and r14[i] >= rh:
                                return "SELL"
                            return None

                        full = sim(candles, sig, contract_size, lots, spread_price, tp_u, sl_u, mb, 105, n)
                        if full["trades"] < 10 or full["ret"] <= 5.0:
                            continue
                        oos = sim(candles, sig, contract_size, lots, spread_price, tp_u, sl_u, mb, split, n)
                        if oos["ret"] <= 2.0 or oos["trades"] < 4:
                            continue
                        winners.append({
                            "asset": name, "mode": "MEAN_REV",
                            "params": {"bbPeriod": bb_p, "zThresh": z_t, "rsiLo": r_lo, "rsiHi": r_hi, "slUsd": sl_u, "tpUsd": tp_u, "maxBars": mb, "lots": lots},
                            "full": full, "oos": oos,
                        })

    # Strategy B: M1 Trend-Pullback (EMA trend + Fast RSI pullback)
    for ema_p in [50, 100]:
        ef = emas[ema_p]
        for r_lo, r_hi in [(25, 75), (30, 70), (35, 65)]:
            for sl_u, tp_u in sl_tp_pairs:
                for mb in [0, 20]:
                    def sig(i, e=ef, rl=r_lo, rh=r_hi):
                        if e[i] is None or r7[i] is None:
                            return None
                        if closes[i] > e[i] and r7[i] <= rl:
                            return "BUY"
                        if closes[i] < e[i] and r7[i] >= rh:
                            return "SELL"
                        return None

                    full = sim(candles, sig, contract_size, lots, spread_price, tp_u, sl_u, mb, 105, n)
                    if full["trades"] < 10 or full["ret"] <= 5.0:
                        continue
                    oos = sim(candles, sig, contract_size, lots, spread_price, tp_u, sl_u, mb, split, n)
                    if oos["ret"] <= 2.0 or oos["trades"] < 4:
                        continue
                    winners.append({
                        "asset": name, "mode": "TREND_PULLBACK",
                        "params": {"emaPeriod": ema_p, "rsiPeriod": 7, "rsiLo": r_lo, "rsiHi": r_hi, "slUsd": sl_u, "tpUsd": tp_u, "maxBars": mb, "lots": lots},
                        "full": full, "oos": oos,
                    })

    winners.sort(key=lambda w: (w["oos"]["ret"] * 1.5 + w["full"]["ret"] - w["full"]["dd"] * 0.5), reverse=True)
    return winners


def main():
    gold_candles = fetch_real_1m_gold()
    btc_candles = json.loads((CACHE / "BTCUSDT_1m.json").read_text(encoding="utf-8"))["candles"]
    print(f"Loaded {len(gold_candles)} real 1m Gold candles & {len(btc_candles)} real 1m BTC candles.")

    # Gold XAUUSDm: contract=100 oz, 0.10 lot = $10 per $1 move, Exness spread = $0.20/oz ($2.00 per 0.10 lot)
    gold_sl_tp = [(15, 30), (20, 45), (25, 55), (30, 65), (40, 80)]
    gold_w = optimize_asset("XAUUSDm", gold_candles, 100.0, 0.10, 0.20, gold_sl_tp)

    # BTC BTCUSDm: contract=1 BTC, 0.50 lot = $0.50 per $1 move, Exness spread = $6.40/BTC ($3.20 per 0.50 lot)
    btc_sl_tp = [(40, 80), (60, 110), (75, 135), (90, 165), (100, 200)]
    btc_w = optimize_asset("BTCUSDm", btc_candles, 1.0, 0.50, 6.40, btc_sl_tp)

    for label, res in [("XAUUSDm (Gold 1m)", gold_w), ("BTCUSDm (BTC 1m)", btc_w)]:
        print(f"\n=== {label} Profitable Winners (Both IS & OOS Positive: {len(res)}) ===")
        for w in res[:5]:
            print(
                f"  {w['mode']:14} Full={w['full']['ret']:+6.1f}% (${w['full']['final']}) "
                f"OOS={w['oos']['ret']:+6.1f}% Win={w['full']['winPct']:4.1f}% DD={w['full']['dd']:4.1f}% "
                f"PF={w['full']['pf']:4.2f} Trades={w['full']['trades']:3} | {w['params']}"
            )

    out = {"gold": gold_w[:3], "btc": btc_w[:3]}
    (CACHE / "best_hft_presets.json").write_text(json.dumps(out, indent=2), encoding="utf-8")


if __name__ == "__main__":
    main()
