#!/usr/bin/env python3
"""
Parse an Exness MetaTrader 5 Strategy Tester HTML report (UTF-16 or UTF-8)
and print a concise summary + per-symbol breakdown.

Usage:
  python scripts/parse_mt5_report.py [path/to/Report.htm]
"""
import os
import re
import sys
from collections import defaultdict
from pathlib import Path


def find_default_report() -> Path | None:
    appdata = Path(os.environ.get("APPDATA", Path.home() / "AppData" / "Roaming"))
    terminals = appdata / "MetaQuotes" / "Terminal"
    if not terminals.exists():
        return None
    candidates = sorted(
        terminals.glob("*/ExnessMultiMicro_Report.htm"),
        key=lambda p: p.stat().st_mtime,
        reverse=True,
    )
    return candidates[0] if candidates else None


def main() -> None:
    report = Path(sys.argv[1]) if len(sys.argv) > 1 else find_default_report()
    if report is None or not report.exists():
        print("No MT5 Strategy Tester HTML report found.")
        print("Usage: python scripts/parse_mt5_report.py <path/to/Report.htm>")
        sys.exit(1)

    raw = report.read_bytes()
    text = raw.decode("utf-16", errors="ignore") if b"\x00" in raw[:200] else raw.decode("utf-8", errors="ignore")

    plain = re.sub(r"<[^>]+>", "\n", text[:60000])
    lines = [l.strip() for l in plain.splitlines() if l.strip()]
    keys = {
        "Initial Deposit:",
        "Total Net Profit:",
        "Gross Profit:",
        "Gross Loss:",
        "Profit Factor:",
        "Recovery Factor:",
        "Sharpe Ratio:",
        "Total Trades:",
        "Profit Trades (% of total):",
        "Loss Trades (% of total):",
        "Short Trades (won %):",
        "Long Trades (won %):",
        "Equity Drawdown Relative:",
    }
    print(f"=== MT5 BACKTEST SUMMARY ({report.name}) ===")
    for i, l in enumerate(lines):
        if l in keys:
            val = lines[i + 1] if i + 1 < len(lines) else ""
            print(f"  {l:28} {val}")

    sym_stats = defaultdict(lambda: [0, 0, 0.0])
    idx = text.find("Deals")
    if idx != -1:
        rows = re.findall(r"<tr[^>]*>(.*?)</tr>", text[idx:], re.S)
        for r in rows:
            cols = [re.sub(r"<[^>]+>", "", c).strip() for c in re.findall(r"<td[^>]*>(.*?)</td>", r, re.S)]
            if len(cols) >= 11 and cols[4] in ("out", "in/out") and cols[2]:
                sym = cols[2]
                try:
                    pnl = float(cols[10].replace(" ", ""))
                except ValueError:
                    continue
                sym_stats[sym][2] += pnl
                if pnl >= 0:
                    sym_stats[sym][0] += 1
                else:
                    sym_stats[sym][1] += 1

    print("\n=== PER-SYMBOL BREAKDOWN ===")
    for sym, (w, l, pnl) in sorted(sym_stats.items(), key=lambda kv: kv[1][2], reverse=True):
        tot = w + l
        wr = (w / tot * 100.0) if tot else 0.0
        print(f"  {sym:10} Trades={tot:4} | Wins={w:4} | Losses={l:4} | WinRate={wr:5.1f}% | NetPnL=${pnl:+8.2f}")


if __name__ == "__main__":
    main()
