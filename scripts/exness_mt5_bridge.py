#!/usr/bin/env python3
"""
Exness MetaTrader 5 Bridge & Installer Helper for ZeroCost Quant.

Supports two modes:
  1. --install-ea : Copies mt5/ExnessBotBridge.mq5 into your Exness MetaTrader 5
                    MQL5/Experts folder and compiles it with MetaEditor64.exe.
  2. --run        : Direct Python MetaTrader5 bridge (requires Python <=3.12 with
                    `pip install MetaTrader5`). Streams live Exness ticks, candles,
                    account state, and executes queued orders from the bot server.
"""

import argparse
import glob
import json
import os
import shutil
import subprocess
import sys
import time
import urllib.request
from pathlib import Path

ROOT_DIR = Path(__file__).resolve().parent.parent
EA_SOURCE = ROOT_DIR / "mt5" / "ExnessGoldBridge.mq5"
MT5_EXNESS_DIR = Path(r"C:\Program Files\MetaTrader 5 EXNESS")


def find_exness_data_dirs() -> list[Path]:
    appdata = Path(os.environ.get("APPDATA", ""))
    terminals = appdata / "MetaQuotes" / "Terminal"
    found = []
    if terminals.exists():
        for d in terminals.iterdir():
            if not d.is_dir():
                continue
            origin = d / "origin.txt"
            if origin.exists():
                txt = origin.read_text(encoding="utf-16", errors="ignore") + origin.read_text(encoding="utf-8", errors="ignore")
                if "EXNESS" in txt.upper():
                    found.append(d)
    return found


def install_and_compile_ea():
    mt5_dir = ROOT_DIR / "mt5"
    ea_files = sorted(mt5_dir.glob("*.mq5"))
    if not ea_files:
        print(f"ERROR: No .mq5 files found in {mt5_dir}", file=sys.stderr)
        sys.exit(1)

    data_dirs = find_exness_data_dirs()
    if not data_dirs:
        print("Exness MT5 AppData folder not found yet.")
        print("Please open MetaTrader 5 EXNESS once and log into your Exness Demo account, then re-run:")
        print("  python scripts/exness_mt5_bridge.py --install-ea")
        print(f"\nOr manually copy {mt5_dir}\\*.mq5 into MT5 -> File -> Open Data Folder -> MQL5\\Experts\\")
        sys.exit(2)

    metaeditor = MT5_EXNESS_DIR / "MetaEditor64.exe"
    presets_src = mt5_dir / "presets"
    for d in data_dirs:
        experts_dir = d / "MQL5" / "Experts"
        presets_dir = d / "MQL5" / "Presets"
        experts_dir.mkdir(parents=True, exist_ok=True)
        presets_dir.mkdir(parents=True, exist_ok=True)

        for src in ea_files:
            dest = experts_dir / src.name
            shutil.copy2(src, dest)
            print(f"Copied EA to: {dest}")
            if metaeditor.exists():
                log_file = experts_dir / f"{src.stem}.log"
                subprocess.run(
                    [str(metaeditor), f"/compile:{dest}", f"/log:{log_file}"],
                    check=False,
                    timeout=30,
                )
                ex5 = dest.with_suffix(".ex5")
                if ex5.exists():
                    print(f"  Compiled: {ex5.name}")
                else:
                    print(f"  Check compile log: {log_file}")

        if presets_src.exists():
            for preset in sorted(presets_src.glob("*.set")):
                shutil.copy2(preset, presets_dir / preset.name)
            print(f"Copied presets to: {presets_dir}")


def run_python_mt5_bridge(bridge_url: str, symbols: list[str], suffix: str, allow_live: bool):
    try:
        import MetaTrader5 as mt5  # type: ignore
    except ImportError:
        print(
            "MetaTrader5 Python package is not installed in this Python version.\n"
            "Note: MetaTrader5 wheels support Python 3.10-3.12 on Windows.\n"
            "Alternative (works with zero Python deps): attach mt5/ExnessBotBridge.mq5 in Exness MT5!\n"
            "Run: python scripts/exness_mt5_bridge.py --install-ea",
            file=sys.stderr,
        )
        sys.exit(1)

    mt5_exe = str(MT5_EXNESS_DIR / "terminal64.exe")
    if not mt5.initialize(path=mt5_exe if MT5_EXNESS_DIR.exists() else None):
        print(f"MT5 initialize() failed: {mt5.last_error()}", file=sys.stderr)
        sys.exit(1)

    print(f"Connected to Exness MT5 -> {mt5.account_info().server} (Login {mt5.account_info().login})")
    last_candle_sync = 0.0

    def post_json(endpoint: str, payload: dict) -> dict:
        req = urllib.request.Request(
            f"{bridge_url}{endpoint}",
            data=json.dumps(payload).encode("utf-8"),
            headers={"Content-Type": "application/json"},
            method="POST",
        )
        with urllib.request.urlopen(req, timeout=5) as r:
            return json.loads(r.read().decode("utf-8"))

    try:
        while True:
            acc = mt5.account_info()
            is_demo = acc.trade_mode == mt5.ACCOUNT_TRADE_MODE_DEMO
            tickers = {}
            candles = {}
            include_candles = (time.time() - last_candle_sync) >= 15
            if include_candles:
                last_candle_sync = time.time()

            for base in symbols:
                mt5_sym = None
                for cand in (base + suffix, base, base + "m", base + "c"):
                    if mt5.symbol_select(cand, True):
                        mt5_sym = cand
                        break
                if not mt5_sym:
                    continue
                tick = mt5.symbol_info_tick(mt5_sym)
                if not tick:
                    continue
                bot_sym = base + "T" if base.endswith("USD") and base not in ("XAUUSD", "EURUSD", "GBPUSD") else base
                tickers[bot_sym] = {
                    "symbol": bot_sym,
                    "mt5Symbol": mt5_sym,
                    "bid": float(tick.bid),
                    "ask": float(tick.ask),
                    "price": float((tick.bid + tick.ask) / 2.0),
                }
                if include_candles:
                    rates = mt5.copy_rates_from_pos(mt5_sym, mt5.TIMEFRAME_M15, 0, 150)
                    if rates is not None and len(rates) > 0:
                        candles[bot_sym] = [
                            [int(r["time"]) * 1000, float(r["open"]), float(r["high"]), float(r["low"]), float(r["close"]), int(r["tick_volume"])]
                            for r in rates
                        ]

            positions = []
            for p in mt5.positions_get() or []:
                positions.append(
                    {
                        "ticket": str(p.ticket),
                        "symbol": p.symbol,
                        "mt5Symbol": p.symbol,
                        "side": "BUY" if p.type == mt5.POSITION_TYPE_BUY else "SELL",
                        "lots": float(p.volume),
                        "openPrice": float(p.price_open),
                        "currentPrice": float(p.price_current),
                        "profit": float(p.profit),
                    }
                )

            resp = post_json(
                "/api/exness/heartbeat",
                {
                    "account": {
                        "login": str(acc.login),
                        "server": acc.server,
                        "currency": acc.currency,
                        "balance": float(acc.balance),
                        "equity": float(acc.equity),
                        "freeMargin": float(acc.margin_free),
                        "profit": float(acc.profit),
                        "leverage": int(acc.leverage),
                        "isDemo": is_demo,
                    },
                    "tickers": tickers,
                    "timeframe": "15m",
                    "candles": candles,
                    "positions": positions,
                },
            )

            if resp.get("orderId"):
                order_id = resp["orderId"]
                if not is_demo and not allow_live:
                    post_json("/api/exness/fill", {"orderId": order_id, "ok": False, "error": "Live account blocked"})
                else:
                    # Execute via mt5.order_send
                    sym = resp["symbol"].replace("USDT", "USD")
                    mt5_sym = next((c for c in (sym + suffix, sym, sym + "m") if mt5.symbol_select(c, True)), None)
                    tick = mt5.symbol_info_tick(mt5_sym) if mt5_sym else None
                    if not mt5_sym or not tick:
                        post_json("/api/exness/fill", {"orderId": order_id, "ok": False, "error": f"Symbol {sym} unavailable"})
                    else:
                        info = mt5.symbol_info(mt5_sym)
                        lots = max(info.volume_min, float(resp.get("lots") or info.volume_min))
                        order_type = mt5.ORDER_TYPE_BUY if resp["side"] == "BUY" else mt5.ORDER_TYPE_SELL
                        price = tick.ask if resp["side"] == "BUY" else tick.bid
                        res = mt5.order_send(
                            {
                                "action": mt5.TRADE_ACTION_DEAL,
                                "symbol": mt5_sym,
                                "volume": lots,
                                "type": order_type,
                                "price": price,
                                "deviation": 30,
                                "magic": 20261126,
                                "comment": str(resp.get("reason") or "ZeroCostQuant")[:30],
                                "type_filling": mt5.ORDER_FILLING_IOC,
                            }
                        )
                        ok = res is not None and res.retcode == mt5.TRADE_RETCODE_DONE
                        post_json(
                            "/api/exness/fill",
                            {
                                "orderId": order_id,
                                "ok": ok,
                                "ticket": str(res.order) if res else "",
                                "mt5Symbol": mt5_sym,
                                "execPrice": float(res.price) if res and res.price else float(price),
                                "lots": float(res.volume) if res and res.volume else float(lots),
                                "error": "" if ok else (res.comment if res else str(mt5.last_error())),
                            },
                        )
            time.sleep(2)
    finally:
        mt5.shutdown()


def main():
    parser = argparse.ArgumentParser(description="Exness MT5 Bridge for ZeroCost Quant")
    parser.add_argument("--install-ea", action="store_true", help="Install & compile ExnessBotBridge.mq5 into Exness MT5")
    parser.add_argument("--run", action="store_true", help="Run direct Python MetaTrader5 bridge")
    parser.add_argument("--url", default="http://127.0.0.1:4000", help="Bot server URL")
    parser.add_argument("--symbols", default="BTCUSD,ETHUSD,SOLUSD,XRPUSD,DOGEUSD,XAUUSD,EURUSD")
    parser.add_argument("--suffix", default="m", help="Exness symbol suffix (e.g. m, c, or empty)")
    parser.add_argument("--allow-live", action="store_true", help="Allow real money accounts (default: Demo only)")
    args = parser.parse_args()

    if args.install_ea:
        install_and_compile_ea()
    elif args.run:
        run_python_mt5_bridge(args.url, [s.strip() for s in args.symbols.split(",") if s.strip()], args.suffix, args.allow_live)
    else:
        parser.print_help()


if __name__ == "__main__":
    main()
