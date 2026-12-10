# Exness MT5 Micro-Trading Suite

A **zero-external-dependency** algorithmic trading suite built for **Exness MetaTrader 5 (MT5)** combining:

- **Native MQL5 Expert Advisors** (`mt5/*.mq5`) with Demo-first safety locks (`AllowLiveAccount = false`), broker-side pending limit execution, and sub-minute tick-level microstructure telemetry.
- **Node.js ESM Bridge, Risk Engine & Web Dashboard** (`src/`, `public/`) communicating with MT5 via zero-dependency `FILE_COMMON` JSON IPC (`Common\Files\exness_gold\`) and built-in `node:sqlite`.
- **Zero-Dependency Python Analytics & Tooling** (`scripts/`) for live sub-minute MFE/MAE post-trade auditing, MT5 Strategy Tester HTML report parsing, and automated EA/preset installation.

> **Risk Disclaimer:** This project is open-source software for **educational and Demo-account research purposes only**. All Expert Advisors ship with `AllowLiveAccount = false` by default. Trading leveraged CFDs (Gold, FX, Crypto) carries substantial risk of loss. Never deploy untested parameters on a live funded account.

---

## Architecture

```text
├── mt5/
│   ├── ExnessMultiMicro.mq5        # Multi-symbol M5 pending-limit micro-trading EA (H1 EMA50 + BB + RSI)
│   ├── ExnessMicroExec.mq5         # v3.0 Sub-minute (<60s) spike-fade EA with live CSV MFE/MAE telemetry
│   ├── ExnessGoldProSystem.mq5     # XAUUSD broker-side pending-limit system with Kill Zones, auto-BE & partial TP
│   ├── ExnessGoldHFT.mq5           # M1 Bollinger Z-Score + RSI(14) mean-reversion scalper
│   ├── ExnessGoldBridge.mq5        # FILE_COMMON JSON IPC bridge connecting MT5 to the Node.js dashboard
│   ├── presets/                    # Ready-to-load .set parameter files for Standard & Raw Spread accounts
│   └── tester_multi_micro.ini      # Headless MT5 Strategy Tester config template
├── src/
│   ├── exchange/exnessBridge.js    # FILE_COMMON IPC polling & order execution with REAL-account safety block
│   ├── engine/botEngine.js         # Multi-bot execution loop
│   ├── risk/riskManager.js         # Daily drawdown & kill-switch guardrails
│   ├── strategies/                 # Modular JS strategies (goldScalper, exnessPro, meanRev1m, grid, dca, trend)
│   ├── backtest/backtester.js      # Local candle backtesting engine
│   ├── db/database.js              # Built-in node:sqlite persistence (zero npm dependencies)
│   └── server.js                   # Local HTTP API + real-time dashboard server
├── public/                         # Vanilla HTML/CSS/JS web dashboard
├── scripts/
│   ├── analyze_micro_trades.py     # Forensic MFE/MAE & spread-normalized EV auditor for live sub-minute trades
│   ├── parse_mt5_report.py         # UTF-16/UTF-8 MT5 Strategy Tester HTML report parser
│   ├── exness_mt5_bridge.py        # One-command EA + preset installer & MetaEditor compiler
│   └── scrape_market_data.py       # Public market data fetcher (zero Python dependencies)
└── tests/
    └── trading.test.js             # Node built-in test runner suite (IPC, safety lock, scalper, risk, backtester)
```

---

## Included Expert Advisors (MQL5)

| EA | Strategy & Execution Style | Account Focus | Safety Lock |
|---|---|---|---|
| **`ExnessMultiMicro.mq5`** | Multi-symbol (`XAUUSDm`, `EURUSDm`) H1 EMA(50) trend filter + M5 `BUY_LIMIT`/`SELL_LIMIT` at extreme Bollinger sweeps + RSI confirmation + early profit-lock BE | Standard / Raw | `AllowLiveAccount = false` |
| **`ExnessMicroExec.mq5` (v3.0)** | Sub-minute (<30s) tick-tape spike-fade engine with turn-tick confirmation, `+0.50×` spread Green-Floor lock, anti-knife-catch same-side loss lockout, and live CSV telemetry (`micro_journal.csv`) | Standard / Raw | `AllowLiveAccount = false` |
| **`ExnessGoldProSystem.mq5`** | Gold (`XAUUSDm` / `XAUUSD`) broker-side pending limit orders with server-side SL/TP, London/NY kill zones, auto-BE, and partial close | Standard / Raw | `AllowLiveAccount = false` |
| **`ExnessGoldHFT.mq5`** | M1 Bollinger Z-Score + RSI(14) mean-reversion scalper | Standard / Raw | `AllowLiveAccount = false` |
| **`ExnessGoldBridge.mq5`** | Low-latency `FILE_COMMON` JSON bridge (`state.json`, `command.json`, `fill.json`) for the Node.js dashboard | Demo / Bridge | `AllowLiveAccount = false` |

---

## Quickstart

### Prerequisites
- **Node.js `>= 22.5.0`** (uses built-in `node:sqlite` and `node:test` — **zero `npm install` required**)
- **Python 3.10+** (standard library only — **zero `pip install` required**)
- **MetaTrader 5 EXNESS** (Windows) logged into an **Exness Demo** account

### 1. Clone & Verify Tests
```bash
git clone https://github.com/ayminem/exness-mt5-micro-trading-bot.git
cd exness-mt5-micro-trading-bot
npm test
```

### 2. Install & Compile All MT5 Expert Advisors + Presets
Open MetaTrader 5 EXNESS at least once so its Data Folder exists, then run:
```bash
npm run exness:install
```
This copies all `mt5/*.mq5` files into `MQL5/Experts/`, compiles them with `MetaEditor64.exe`, and installs all `mt5/presets/*.set` files into `MQL5/Presets/`.

*(Or manually copy `mt5/*.mq5` into MT5 → `File → Open Data Folder → MQL5\Experts\` and compile in MetaEditor.)*

### 3. Run the Live Sub-Minute Telemetry Workflow (`ExnessMicroExec v3.0`)
Because sub-minute (<60s) trades depend on live tick velocity, spread spikes, and execution latency, historical bar backtests are unreliable. Instead:
1. Attach **`ExnessMicroExec`** to a Demo `XAUUSDm` chart (and optionally load `ExnessMicroExec_XAUUSDm.set`).
2. Every closed live trade is automatically logged to `MetaQuotes\Terminal\Common\Files\micro_journal.csv` with `entrySpreadPts`, `entryImpulsePts`, `heldSec`, `mfeUsd`, `maeUsd`, `pnlUsd`, and `exitReason`.
3. Run the forensic post-trade analyzer:
```bash
npm run analyze:micro
```
The analyzer breaks down win rate, spread-normalized EV, impulse buckets, hold-time buckets, exit reasons, and counterfactual Green-Floor lock performance so you can tune parameters from real execution data.

### 4. Parse MT5 Strategy Tester Reports
After running a Strategy Tester backtest (for example with `mt5/tester_multi_micro.ini`), parse the UTF-16 HTML report with:
```bash
npm run parse:report
# or pass a specific report path:
python scripts/parse_mt5_report.py path/to/Report.htm
```

### 5. Optional: Run the Node.js Web Dashboard & Bridge
```bash
cp .env.example .env
npm start
```
Then open `http://127.0.0.1:4000` and attach `ExnessGoldBridge` in MT5 to stream live ticks and positions into the dashboard.

---

## License

[MIT](LICENSE)
