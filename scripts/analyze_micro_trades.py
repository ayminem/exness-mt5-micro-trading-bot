#!/usr/bin/env python3
r"""
Live Sub-Minute Micro-Trade Telemetry Analyzer (Post-Trade Execution Auditor)
Reads MetaQuotes\Terminal\Common\Files\micro_journal.csv written live by ExnessMicroExec.ex5
and reports:
  - Win rate, Net PnL, Profit Factor, Avg Hold Seconds, Spread-Normalized EV
  - MFE (Max Favorable Excursion) vs Realized PnL (detects green->red reversals!)
  - MAE (Max Adverse Excursion) vs Stop-Loss
  - Breakdown by Symbol/Mode, Impulse Size (pts), Hold Duration (s), and Exit Reason
  - Counterfactual Green-Floor Lock simulation & actionable tuning recommendations
"""
import csv
import os
import statistics
import sys
from collections import defaultdict
from pathlib import Path

DEFAULT_JOURNAL = (
    Path(os.environ.get("APPDATA", Path.home() / "AppData" / "Roaming"))
    / "MetaQuotes"
    / "Terminal"
    / "Common"
    / "Files"
    / "micro_journal.csv"
)


def main():
    path = Path(sys.argv[1]) if len(sys.argv) > 1 else DEFAULT_JOURNAL
    if not path.exists():
        print(f"No live micro-trade journal yet at: {path}")
        print("Attach ExnessMicroExec.ex5 to your live Exness Demo chart and let it execute a few trades, then re-run:")
        print("  python scripts/analyze_micro_trades.py")
        return

    rows = []
    with path.open("r", encoding="utf-8", errors="ignore", newline="") as f:
        for r in csv.DictReader(f):
            try:
                lots = float(r["lots"])
                sp_pts = float(r["entrySpreadPts"])
                # Approximate spread cost in USD (XAUUSDm 100 pts = $10/lot -> 0.10 * sp_pts * lots)
                sp_usd = max(0.05, 0.10 * sp_pts * lots)
                pnl = float(r["pnlUsd"])
                mfe = float(r["mfeUsd"])
                mae = float(r["maeUsd"])
                rows.append(
                    {
                        "ts": r["timestamp"],
                        "symbol": r["symbol"],
                        "side": r["side"],
                        "lots": lots,
                        "mode": r["mode"],
                        "spread": sp_pts,
                        "imp": abs(float(r["entryImpulsePts"])),
                        "held": int(float(r["heldSec"])),
                        "mfe": mfe,
                        "mae": mae,
                        "pnl": pnl,
                        "reason": r["exitReason"],
                        "sp_usd": sp_usd,
                        "pnl_sp": pnl / sp_usd,
                        "mfe_sp": mfe / sp_usd,
                        "mae_sp": mae / sp_usd,
                    }
                )
            except Exception:
                continue

    if not rows:
        print(f"Journal {path} is empty.")
        return

    n = len(rows)
    wins = [r for r in rows if r["pnl"] > 0]
    losses = [r for r in rows if r["pnl"] <= 0]
    wr = len(wins) / n * 100.0
    net = sum(r["pnl"] for r in rows)
    gw = sum(r["pnl"] for r in wins)
    gl = abs(sum(r["pnl"] for r in losses))
    pf = gw / gl if gl > 0 else float("inf")
    avg_hold = statistics.mean(r["held"] for r in rows)
    avg_ev_sp = statistics.mean(r["pnl_sp"] for r in rows)
    green_turned_red = sum(1 for r in losses if r["mfe_sp"] >= 0.5)

    print(f"=== LIVE SUB-MINUTE MICRO-TRADE AUDIT ({n} trades) ===")
    print(f"  Win Rate:        {wr:.1f}% ({len(wins)}W / {len(losses)}L)")
    print(f"  Net PnL:         ${net:+.2f} (Gross +${gw:.2f} / -${gl:.2f} | PF: {pf:.2f})")
    print(f"  Spread-Norm EV:  {avg_ev_sp:+.2f}x spread per trade (Avg Hold: {avg_hold:.1f}s)")
    if wins:
        print(
            f"  Winners (med):   +{statistics.median(r['pnl_sp'] for r in wins):.2f}x sp | "
            f"MFE +{statistics.median(r['mfe_sp'] for r in wins):.2f}x | "
            f"MAE {statistics.median(r['mae_sp'] for r in wins):.2f}x"
        )
    if losses:
        print(
            f"  Losers  (med):   {statistics.median(r['pnl_sp'] for r in losses):.2f}x sp | "
            f"MFE +{statistics.median(r['mfe_sp'] for r in losses):.2f}x | "
            f"MAE {statistics.median(r['mae_sp'] for r in losses):.2f}x"
        )
    print(f"  Green -> Red:    {green_turned_red} losing trades reached >= +0.5x spread green before losing")

    print("\n=== BY IMPULSE SIZE (pts) ===")
    for lo, hi in [(0, 320), (320, 420), (420, 550), (550, 750), (750, 99999)]:
        b = [r for r in rows if lo <= r["imp"] < hi]
        if not b:
            continue
        bw = sum(1 for r in b if r["pnl"] > 0)
        bev = statistics.mean(r["pnl_sp"] for r in b)
        bpnl = sum(r["pnl"] for r in b)
        label = f"{lo}-{hi}" if hi < 99999 else f"{lo}+"
        print(f"  {label:10s} pts: n={len(b):3d} | WR={bw/len(b)*100:5.1f}% | AvgEV={bev:+.2f}x sp | PnL=${bpnl:+8.2f}")

    print("\n=== BY HOLD DURATION (sec) ===")
    for lo, hi in [(0, 5), (5, 10), (10, 20), (20, 40), (40, 999)]:
        b = [r for r in rows if lo <= r["held"] < hi]
        if not b:
            continue
        bw = sum(1 for r in b if r["pnl"] > 0)
        bev = statistics.mean(r["pnl_sp"] for r in b)
        bpnl = sum(r["pnl"] for r in b)
        label = f"{lo}-{hi}s" if hi < 999 else f"{lo}s+"
        print(f"  {label:8s}: n={len(b):3d} | WR={bw/len(b)*100:5.1f}% | AvgEV={bev:+.2f}x sp | PnL=${bpnl:+8.2f}")

    print("\n=== BY EXIT REASON ===")
    by_reason = defaultdict(list)
    for r in rows:
        key = r["reason"].split()[0] if r["reason"] else "OTHER"
        if r["reason"].startswith("EXHAUSTION"):
            key = "EXHAUSTION"
        elif r["reason"].startswith("PEAK"):
            key = "PEAK_LOCK"
        elif r["reason"].startswith("GREEN"):
            key = "GREEN_FLOOR"
        elif r["reason"].startswith("HARD"):
            key = "HARD_TP"
        elif r["reason"].startswith("STALL"):
            key = "STALL_EXIT"
        elif r["reason"].startswith("TIME"):
            key = "TIME_CAP"
        elif r["reason"].startswith("SL"):
            key = "STOP_LOSS"
        by_reason[key].append(r)
    for k, b in sorted(by_reason.items(), key=lambda x: -len(x[1])):
        bev = statistics.mean(r["pnl_sp"] for r in b)
        bpnl = sum(r["pnl"] for r in b)
        print(f"  {k:12s}: n={len(b):3d} ({len(b)/n*100:4.1f}%) | AvgEV={bev:+.2f}x sp | PnL=${bpnl:+8.2f}")

    print("\n=== MFE REACH RATE & COUNTERFACTUAL GREEN-FLOOR LOCK ===")
    for k in [0.25, 0.50, 0.75, 1.00, 1.50]:
        hit = sum(1 for r in rows if r["mfe_sp"] >= k)
        sim_w = 0
        sim_ev = 0.0
        for r in rows:
            if r["pnl"] > 0:
                sim_w += 1
                sim_ev += r["pnl_sp"]
            elif r["mfe_sp"] >= k:
                sim_w += 1
                sim_ev += 0.40 * k
            else:
                sim_ev += r["pnl_sp"]
        print(
            f"  MFE >= +{k:.2f}x sp: reached {hit:3d}/{n} ({hit/n*100:5.1f}%) | "
            f"If locked -> WR={sim_w/n*100:5.1f}%, AvgEV={sim_ev/n:+.2f}x sp"
        )


if __name__ == "__main__":
    main()
