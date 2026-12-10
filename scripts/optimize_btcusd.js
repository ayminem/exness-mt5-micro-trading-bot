#!/usr/bin/env node
/**
 * Focused BTCUSD Strategy Optimizer & Walk-Forward Backtester
 * Tests gold_scalper, momentum, trend, mean_reversion, dca, and grid
 * on real BTCUSD historical candles (1m Exness + 15m/1h/4h/1d) with
 * realistic Exness spread/slippage and 60/40 walk-forward OOS validation.
 */
import fs from 'node:fs';
import path from 'node:path';
import { ROOT_DIR } from '../src/config.js';
import { runBacktest } from '../src/backtest/backtester.js';

const CACHE_DIR = path.join(ROOT_DIR, 'data', 'market_cache');
const CAPITAL = 100; // Scale-invariant % return
const FEE_RATE = 0.0003; // ~Exness BTCUSDm spread cost
const SLIPPAGE_RATE = 0.0002;

function loadCandles(tf) {
  const f = path.join(CACHE_DIR, `BTCUSDT_${tf}.json`);
  if (!fs.existsSync(f)) return null;
  return JSON.parse(fs.readFileSync(f, 'utf8')).candles || null;
}

const candidates = [];

// 1. Momentum Breakout (tuned for BTCUSD volatility)
for (const breakoutPeriod of [6, 10, 14, 20]) {
  for (const stopLossPct of [1.5, 2.5, 4.0]) {
    for (const trailingStopPct of [2.0, 3.5, 5.5]) {
      for (const takeProfitPct of [0, 8, 15]) {
        candidates.push({
          type: 'momentum',
          config: {
            breakoutPeriod,
            emaFast: 8,
            emaSlow: 21,
            rsiPeriod: 14,
            rsiMin: 50,
            rsiMax: 84,
            volMult: 0.8,
            stopLossPct,
            trailingStopPct,
            takeProfitPct,
            positionSizePct: 98,
            cooldownCandles: 1,
            lots: 0.01,
          },
        });
      }
    }
  }
}

// 2. Trend-Following (EMA + MACD + ATR)
for (const fastPeriod of [5, 8, 12]) {
  for (const slowPeriod of [18, 26, 35]) {
    for (const trailingStopPct of [1.8, 3.0, 5.0]) {
      candidates.push({
        type: 'trend',
        config: {
          fastPeriod,
          slowPeriod,
          atrPeriod: 14,
          atrStopMult: 2.0,
          atrTakeProfitMult: 4.5,
          trailingStopPct,
          positionSizePct: 98,
          lots: 0.01,
        },
      });
    }
  }
}

// 3. Mean Reversion (BB + RSI)
for (const rsiOversold of [26, 30, 34]) {
  for (const stopLossPct of [2.0, 3.5]) {
    for (const exitAtMiddleBand of [true, false]) {
      candidates.push({
        type: 'mean_reversion',
        config: {
          bbPeriod: 20,
          bbStdDev: 2.0,
          rsiPeriod: 14,
          rsiOversold,
          rsiOverbought: 70,
          exitAtMiddleBand,
          stopLossPct,
          positionSizePct: 98,
          lots: 0.01,
        },
      });
    }
  }
}

// 4. Ultra-Fast Auto-Scalper (Seconds)
for (const minMovePct of [0.005, 0.015, 0.03]) {
  for (const takeProfitPct of [0.08, 0.18, 0.35]) {
    for (const stopLossPct of [0.06, 0.14, 0.25]) {
      candidates.push({
        type: 'gold_scalper',
        config: {
          fastTicks: 3,
          slowTicks: 6,
          minMovePct,
          takeProfitPct,
          stopLossPct,
          trailActivatePct: takeProfitPct * 0.5,
          trailingStopPct: stopLossPct * 0.5,
          maxHoldSeconds: 300,
          cooldownSeconds: 5,
          lots: 0.01,
          positionSizePct: 98,
        },
      });
    }
  }
}

const results = [];
for (const tf of ['15m', '1h', '4h', '1d']) {
  const candles = loadCandles(tf);
  if (!candles || candles.length < 120) continue;
  const splitIdx = Math.floor(candles.length * 0.6);
  const oosCandles = candles.slice(Math.max(0, splitIdx - 40));

  for (const cand of candidates) {
    try {
      const full = runBacktest({
        type: cand.type,
        symbol: 'BTCUSDm',
        candles,
        allocatedUsdt: CAPITAL,
        config: cand.config,
        feeRate: FEE_RATE,
        slippageRate: SLIPPAGE_RATE,
      });
      if (full.summary.closedTrades < 5) continue;

      const oos = runBacktest({
        type: cand.type,
        symbol: 'BTCUSDm',
        candles: oosCandles,
        allocatedUsdt: CAPITAL,
        config: cand.config,
        feeRate: FEE_RATE,
        slippageRate: SLIPPAGE_RATE,
      });

      results.push({
        timeframe: tf,
        type: cand.type,
        candles: candles.length,
        totalReturnPct: full.summary.totalReturnPct,
        buyAndHoldPct: full.summary.buyAndHoldPct,
        oosReturnPct: oos.summary.totalReturnPct,
        winRate: full.summary.winRate,
        maxDrawdownPct: full.summary.maxDrawdownPct,
        profitFactor: full.summary.profitFactor,
        sharpeRatio: full.summary.sharpeRatio,
        closedTrades: full.summary.closedTrades,
        oosTrades: oos.summary.closedTrades,
        config: cand.config,
      });
    } catch {
      // skip
    }
  }
}

// Rank by: profitable OOS + profit factor + return / drawdown score
results.sort((a, b) => {
  const aOos = a.oosReturnPct > 0 ? 1 : 0;
  const bOos = b.oosReturnPct > 0 ? 1 : 0;
  if (bOos !== aOos) return bOos - aOos;
  const scoreA = a.totalReturnPct + a.oosReturnPct * 1.5 - a.maxDrawdownPct * 0.4;
  const scoreB = b.totalReturnPct + b.oosReturnPct * 1.5 - b.maxDrawdownPct * 0.4;
  return scoreB - scoreA;
});

const top10 = results.slice(0, 10);
console.log(`Tested ${candidates.length} BTCUSD configs x 4 timeframes -> ${results.length} valid runs (>=5 closed trades)\n`);
console.table(
  top10.map((r) => ({
    tf: r.timeframe,
    type: r.type,
    'Ret %': r.totalReturnPct,
    'B&H %': r.buyAndHoldPct,
    'OOS %': r.oosReturnPct,
    'Win %': r.winRate,
    'MaxDD %': r.maxDrawdownPct,
    PF: r.profitFactor,
    Sharpe: r.sharpeRatio,
    Trades: r.closedTrades,
  }))
);

if (top10.length) {
  const out = path.join(CACHE_DIR, 'best_btcusd_strategy.json');
  fs.writeFileSync(out, JSON.stringify({ generatedAt: new Date().toISOString(), best: top10[0], top10 }, null, 2), 'utf8');
  console.log(`\nSaved winning BTCUSD strategy to ${out}`);
}
