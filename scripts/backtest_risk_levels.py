#!/usr/bin/env python3
"""
Backtests the live Exness Pro Bidirectional (LONG + SHORT) BTCUSDm & ETHUSDm
strategies across 6%, 25%, 50%, and 80% risk per trade on 1,000 real historical candles,
stopping automatically when equity hits the $2,000 target (matching live autopilot).
"""
import json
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


def backtest(candles, spread_usd, risk_pct, sl_pct, tp_pct, ema_fast, ema_slow, don_p, max_lots, target=2000.0):
    closes = [c["close"] for c in candles]
    highs = [c["high"] for c in candles]
    lows = [c["low"] for c in candles]
    ef, es, rs = ema(closes, ema_fast), ema(closes, ema_slow), rsi(closes, 14)

    eq, peak, max_dd = 1000.0, 1000.0, 0.0
    pos = None
    wins = losses = 0
    hit_2k_trade = None
    blown = False
    start = max(ema_slow + 2, don_p + 2, 20)

    for i in range(start, len(candles)):
        if eq <= 20.0:
            blown = True
            break
        h, l, cl = highs[i], lows[i], closes[i]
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
                if pnl >= 0:
                    wins += 1
                else:
                    losses += 1
                if eq > peak:
                    peak = eq
                dd = (peak - eq) / peak * 100.0 if peak > 0 else 0.0
                if dd > max_dd:
                    max_dd = dd
                pos = None
                if hit_2k_trade is None and eq >= target:
                    hit_2k_trade = wins + losses
                    break

        if not pos and ef[i] is not None and es[i] is not None and rs[i] is not None:
            dh = max(highs[i - don_p : i])
            dl = min(lows[i - don_p : i])
            side = None
            if cl >= dh and ef[i] > es[i] and rs[i] >= 50:
                side = "BUY"
            elif cl <= dl and ef[i] < es[i] and rs[i] <= 50:
                side = "SELL"
            if side:
                sl_dist = cl * (sl_pct / 100.0)
                lots = min(max_lots, max(0.01, (eq * (risk_pct / 100.0)) / sl_dist))
                sl = cl * (1.0 - sl_pct / 100.0) if side == "BUY" else cl * (1.0 + sl_pct / 100.0)
                tp = cl * (1.0 + tp_pct / 100.0) if side == "BUY" else cl * (1.0 - tp_pct / 100.0)
                pos = (side, cl, lots, sl, tp)

    total = wins + losses
    return {
        "final": round(eq, 2),
        "ret": round((eq - 1000.0) / 10.0, 2),
        "dd": round(max_dd, 2),
        "trades": total,
        "winPct": round(wins / total * 100.0, 1) if total else 0.0,
        "hit2k": hit_2k_trade,
        "blown": blown,
    }


def main():
    configs = [
        ("BTCUSDm", "15m", "BTCUSDT_15m.json", 20.0, 0.45, 1.15, 8, 80, 6, 1.5),
        ("BTCUSDm", "1h", "BTCUSDT_1h.json", 20.0, 1.50, 3.75, 8, 80, 6, 1.5),
        ("ETHUSDm", "15m", "ETHUSDT_15m.json", 1.50, 0.60, 1.50, 8, 60, 6, 15.0),
        ("ETHUSDm", "1h", "ETHUSDT_1h.json", 1.50, 2.00, 6.00, 8, 60, 8, 15.0),
    ]
    print(f"{'Symbol':8} {'TF':4} {'Risk%':6} {'Final $':10} {'Return%':9} {'MaxDD%':7} {'Trades':7} {'Win%':6} {'Hit$2k@':8} {'Blown'}")
    print("-" * 85)
    for sym, tf, fn, sp, sl, tp, ef, es, dp, ml in configs:
        candles = json.loads((CACHE / fn).read_text(encoding="utf-8"))["candles"]
        for r in [6, 25, 50, 80]:
            res = backtest(candles, sp, r, sl, tp, ef, es, dp, ml)
            hit = f"Trade #{res['hit2k']}" if res["hit2k"] else "-"
            print(
                f"{sym:8} {tf:4} {r:5}% ${res['final']:9.2f} {res['ret']:8.1f}% "
                f"{res['dd']:6.1f}% {res['trades']:7} {res['winPct']:5.1f}% {hit:8} {res['blown']}"
            )


if __name__ == "__main__":
    main()
