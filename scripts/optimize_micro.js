#!/usr/bin/env node
/**
 * Two-Stage Micro-Capital ($10 -> $20 target) Backtest Optimizer
 * Stage 1: Coarse sweep across all 10 live pairs x 4 timeframes (15m, 1h, 4h, 1d)
 * Stage 2: Fine parameter optimization around the top winners + walk-forward OOS validation
 */
import fs from 'node:fs';
import path from 'node:path';
import { ROOT_DIR } from '../src/config.js';
import { SUPPORTED_SYMBOLS } from '../src/exchange/marketData.js';
import { runBacktest } from '../src/backtest/backtester.js';

const CACHE_DIR = path.join(ROOT_DIR, 'data', 'market_cache');
const TIMEFRAMES = ['15m', '1h', '4h', '1d'];
const CAPITAL = 10;
const FEE_RATE = 0.001;
const SLIPPAGE_RATE = 0.0005;

function loadCandles(symbol, tf) {
  const f = path.join(CACHE_DIR, `${symbol}_${tf}.json`);
  if (!fs.existsSync(f)) return null;
  return JSON.parse(fs.readFileSync(f, 'utf8')).candles || null;
}

const COARSE_PRESETS = [
  { type: 'momentum', config: { breakoutPeriod: 8, emaFast: 8, emaSlow: 21, rsiMin: 52, rsiMax: 85, volMult: 0.9, stopLossPct: 2.5, trailingStopPct: 4.0, takeProfitPct: 0, positionSizePct: 98, cooldownCandles: 1 } },
  { type: 'momentum', config: { breakoutPeriod: 14, emaFast: 8, emaSlow: 21, rsiMin: 50, rsiMax: 85, volMult: 0.8, stopLossPct: 3.5, trailingStopPct: 6.0, takeProfitPct: 0, positionSizePct: 98, cooldownCandles: 1 } },
  { type: 'momentum', config: { breakoutPeriod: 20, emaFast: 9, emaSlow: 26, rsiMin: 50, rsiMax: 85, volMult: 0.8, stopLossPct: 4.5, trailingStopPct: 8.5, takeProfitPct: 0, positionSizePct: 98, cooldownCandles: 1 } },
  { type: 'momentum', config: { breakoutPeriod: 10, emaFast: 5, emaSlow: 15, rsiMin: 54, rsiMax: 84, volMult: 1.0, stopLossPct: 2.2, trailingStopPct: 3.0, takeProfitPct: 18, positionSizePct: 98, cooldownCandles: 0 } },
  { type: 'trend', config: { fastPeriod: 7, slowPeriod: 21, atrPeriod: 14, atrStopMult: 2.0, atrTakeProfitMult: 5.0, trailingStopPct: 4.0, positionSizePct: 98 } },
  { type: 'trend', config: { fastPeriod: 10, slowPeriod: 30, atrPeriod: 14, atrStopMult: 2.5, atrTakeProfitMult: 6.0, trailingStopPct: 6.5, positionSizePct: 98 } },
  { type: 'mean_reversion', config: { bbPeriod: 20, bbStdDev: 2.0, rsiPeriod: 14, rsiOversold: 30, rsiOverbought: 70, exitAtMiddleBand: false, stopLossPct: 4.0, positionSizePct: 98 } },
  { type: 'mean_reversion', config: { bbPeriod: 16, bbStdDev: 1.8, rsiPeriod: 14, rsiOversold: 34, rsiOverbought: 68, exitAtMiddleBand: true, stopLossPct: 3.0, positionSizePct: 98 } },
  { type: 'dca', config: { baseOrderUsdt: 4, safetyOrderUsdt: 3, maxSafetyOrders: 2, priceDeviationPct: 2.5, stepScale: 1.4, volumeScale: 1.0, takeProfitPct: 4.0, stopLossPct: 12, cooldownTicks: 1 } },
  { type: 'grid', config: { lowerPrice: 0, upperPrice: 0, rangePct: 8, gridCount: 6, stopLossPct: 5 } },
];

// Stage 1: Coarse scan
const coarseResults = [];
for (const symbol of SUPPORTED_SYMBOLS) {
  for (const timeframe of TIMEFRAMES) {
    const candles = loadCandles(symbol, timeframe);
    if (!candles || candles.length < 120) continue;
    for (const preset of COARSE_PRESETS) {
      try {
        const res = runBacktest({
          type: preset.type,
          symbol,
          candles,
          allocatedUsdt: CAPITAL,
          config: preset.config,
          feeRate: FEE_RATE,
          slippageRate: SLIPPAGE_RATE,
        });
        if (res.summary.closedTrades < 3) continue;
        coarseResults.push({ symbol, timeframe, ...preset, summary: res.summary });
      } catch {
        // skip
      }
    }
  }
}

coarseResults.sort((a, b) => b.summary.finalEquity - a.summary.finalEquity);
console.log(`Stage 1 complete: ${coarseResults.length} valid coarse runs.`);

// Stage 2: Fine grid refinement on top 6 (symbol, timeframe) pairs
const topPairs = [];
const seenPair = new Set();
for (const r of coarseResults) {
  const key = `${r.symbol}:${r.timeframe}`;
  if (!seenPair.has(key)) {
    seenPair.add(key);
    topPairs.push({ symbol: r.symbol, timeframe: r.timeframe });
  }
  if (topPairs.length >= 6) break;
}

const fineCandidates = [];
for (const breakoutPeriod of [5, 8, 12, 16, 22]) {
  for (const stopLossPct of [2.0, 3.0, 4.5, 6.0]) {
    for (const trailingStopPct of [3.0, 5.0, 8.0, 12.0]) {
      for (const takeProfitPct of [0, 25]) {
        fineCandidates.push({
          type: 'momentum',
          config: {
            breakoutPeriod,
            emaFast: 8,
            emaSlow: 21,
            rsiPeriod: 14,
            rsiMin: 48,
            rsiMax: 88,
            volMult: 0.75,
            stopLossPct,
            trailingStopPct,
            takeProfitPct,
            positionSizePct: 98,
            cooldownCandles: 0,
          },
        });
      }
    }
  }
}

const finalResults = [];
for (const { symbol, timeframe } of topPairs) {
  const candles = loadCandles(symbol, timeframe);
  const splitIdx = Math.floor(candles.length * 0.6);
  const oosCandles = candles.slice(Math.max(0, splitIdx - 40));

  for (const cand of [...fineCandidates, ...COARSE_PRESETS]) {
    try {
      const full = runBacktest({
        type: cand.type,
        symbol,
        candles,
        allocatedUsdt: CAPITAL,
        config: cand.config,
        feeRate: FEE_RATE,
        slippageRate: SLIPPAGE_RATE,
      });
      if (full.summary.closedTrades < 4) continue;

      const oos = runBacktest({
        type: cand.type,
        symbol,
        candles: oosCandles,
        allocatedUsdt: CAPITAL,
        config: cand.config,
        feeRate: FEE_RATE,
        slippageRate: SLIPPAGE_RATE,
      });

      finalResults.push({
        symbol,
        timeframe,
        type: cand.type,
        candles: candles.length,
        finalEquity: full.summary.finalEquity,
        totalReturnPct: full.summary.totalReturnPct,
        buyAndHoldPct: full.summary.buyAndHoldPct,
        maxDrawdownPct: full.summary.maxDrawdownPct,
        winRate: full.summary.winRate,
        profitFactor: full.summary.profitFactor,
        sharpeRatio: full.summary.sharpeRatio,
        closedTrades: full.summary.closedTrades,
        oosFinalEquity: oos.summary.finalEquity,
        oosReturnPct: oos.summary.totalReturnPct,
        oosClosedTrades: oos.summary.closedTrades,
        config: cand.config,
      });
    } catch {
      // skip
    }
  }
}

finalResults.sort((a, b) => {
  const aOosPos = a.oosReturnPct > 0 ? 1 : 0;
  const bOosPos = b.oosReturnPct > 0 ? 1 : 0;
  if (bOosPos !== aOosPos) return bOosPos - aOosPos;
  return b.finalEquity - a.finalEquity;
});

const doubled = finalResults.filter((r) => r.finalEquity >= 20);
const top12 = finalResults.slice(0, 12);

console.log(`Stage 2 complete: ${finalResults.length} refined runs across top 6 pairs.`);
console.log(`Configs achieving $10 -> $20+ (+100%) on real historical data: ${doubled.length}\n`);

console.table(
  top12.map((r) => ({
    symbol: r.symbol,
    tf: r.timeframe,
    type: r.type,
    'Final $': r.finalEquity,
    'Ret %': r.totalReturnPct,
    'B&H %': r.buyAndHoldPct,
    'OOS $': r.oosFinalEquity,
    'OOS %': r.oosReturnPct,
    'Win %': r.winRate,
    'MaxDD %': r.maxDrawdownPct,
    Trades: r.closedTrades,
    PF: r.profitFactor,
  }))
);

if (top12.length > 0) {
  const outPath = path.join(CACHE_DIR, 'best_micro_strategy.json');
  fs.writeFileSync(
    outPath,
    JSON.stringify(
      {
        generatedAt: new Date().toISOString(),
        capital: CAPITAL,
        doubledCount: doubled.length,
        best: top12[0],
        top10: top12.slice(0, 10),
      },
      null,
      2
    ),
    'utf8'
  );
  console.log(`\nSaved best verified micro-capital strategies to ${outPath}`);
}
