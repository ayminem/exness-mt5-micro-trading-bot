import { ema, rsi, atr } from '../indicators.js';

/**
 * Exness Pro Bidirectional (LONG + SHORT) Compounding Strategy
 * - Trades BOTH upward breakouts (OPEN_BUY) and downward breakouts (OPEN_SELL)
 * - Uses Donchian Channel Breakout + EMA Trend Alignment + RSI Momentum Filter
 * - Dynamic risk-based lot sizing that automatically compounds as Exness Demo equity grows
 * - Tight stop-loss + ratcheting trailing stop + take-profit target
 */

export const EXNESS_PRO_DEFAULTS = {
  breakoutPeriod: 12,     // Donchian high/low lookback
  emaFast: 8,
  emaSlow: 21,
  rsiPeriod: 14,
  rsiLongMin: 52,         // Min RSI for LONG breakout
  rsiShortMax: 48,        // Max RSI for SHORT breakdown
  stopLossPct: 0.35,      // Tight leveraged SL %
  takeProfitPct: 0.90,    // Asymmetric TP % (~2.5R)
  trailingStopPct: 0.25,  // Trailing stop once in profit
  trailActivatePct: 0.30, // Profit % to activate trailing stop
  riskPerTradePct: 4.0,   // Risk 4% of current Exness Demo equity per trade
  minLots: 0.01,
  maxLots: 0.50,
  cooldownCandles: 1,
};

export function evaluateExnessPro({ price, candles, position, bot, state, equity = 1000 }) {
  const cfg = { ...EXNESS_PRO_DEFAULTS, ...(bot.config || {}) };
  const nextState = {
    side: null, // 'BUY' | 'SELL' | null
    entryPrice: 0,
    extremePrice: 0,
    stopPrice: 0,
    takeProfitPrice: 0,
    cooldownLeft: 0,
    ...(state || {}),
  };
  const actions = [];

  const minCandles = Math.max(cfg.breakoutPeriod + 2, cfg.emaSlow + 5, cfg.rsiPeriod + 2, 30);
  if (!candles || candles.length < minCandles) {
    return { actions, state: nextState, metrics: { ready: false } };
  }

  const closes = candles.map((c) => c.close);
  const highs = candles.map((c) => c.high);
  const lows = candles.map((c) => c.low);

  const fastEma = ema(closes, cfg.emaFast);
  const slowEma = ema(closes, cfg.emaSlow);
  const rsiSeries = rsi(closes, cfg.rsiPeriod);
  const atrSeries = atr(candles, 14);

  const i = closes.length - 1;
  const fastNow = fastEma[i];
  const slowNow = slowEma[i];
  const curRsi = rsiSeries[i];
  const curAtr = atrSeries[i] || price * 0.003;

  if (fastNow === null || slowNow === null || curRsi === null) {
    return { actions, state: nextState, metrics: { ready: false } };
  }

  const lookbackStart = Math.max(0, i - cfg.breakoutPeriod);
  let donchianHigh = -Infinity;
  let donchianLow = Infinity;
  for (let k = lookbackStart; k < i; k++) {
    if (highs[k] > donchianHigh) donchianHigh = highs[k];
    if (lows[k] < donchianLow) donchianLow = lows[k];
  }

  const hasPosition = position.quantity > 1e-12;
  const posSide = position.side || nextState.side || (hasPosition ? 'BUY' : null);

  // Dynamic risk-based compounding lot size:
  // riskUsd = equity * (riskPerTradePct / 100)
  // slDistanceUsdPer1Lot = price * (stopLossPct / 100) (for 1-unit crypto CFD like BTCUSDm/ETHUSDm)
  const calcDynamicLots = () => {
    const riskUsd = Math.max(5, equity * ((cfg.riskPerTradePct || 4.0) / 100));
    const slDist = Math.max(price * ((cfg.stopLossPct || 0.35) / 100), curAtr);
    const rawLots = slDist > 0 ? riskUsd / slDist : cfg.minLots;
    const clamped = Math.min(cfg.maxLots || 0.5, Math.max(cfg.minLots || 0.01, rawLots));
    return Number((Math.floor(clamped * 100) / 100).toFixed(2)) || 0.01;
  };

  if (!hasPosition) {
    nextState.side = null;
    if (nextState.cooldownLeft > 0) {
      nextState.cooldownLeft -= 1;
      return { actions, state: nextState, metrics: { ready: true, phase: 'cooldown', cooldownLeft: nextState.cooldownLeft } };
    }

    const longSignal = price >= donchianHigh && fastNow > slowNow && curRsi >= cfg.rsiLongMin && curRsi <= 85;
    const shortSignal = price <= donchianLow && fastNow < slowNow && curRsi <= cfg.rsiShortMax && curRsi >= 15;

    if (longSignal) {
      const lots = calcDynamicLots();
      actions.push({
        side: 'OPEN_BUY',
        lots,
        quoteQty: lots * price,
        reason: `Pro LONG breakout > ${donchianHigh.toFixed(2)} | RSI ${curRsi.toFixed(1)} | ${lots} lots`,
      });
      nextState.side = 'BUY';
      nextState.entryPrice = price;
      nextState.extremePrice = price;
      nextState.stopPrice = price * (1 - cfg.stopLossPct / 100);
      nextState.takeProfitPrice = cfg.takeProfitPct > 0 ? price * (1 + cfg.takeProfitPct / 100) : 0;
    } else if (shortSignal) {
      const lots = calcDynamicLots();
      actions.push({
        side: 'OPEN_SELL',
        lots,
        quoteQty: lots * price,
        reason: `Pro SHORT breakdown < ${donchianLow.toFixed(2)} | RSI ${curRsi.toFixed(1)} | ${lots} lots`,
      });
      nextState.side = 'SELL';
      nextState.entryPrice = price;
      nextState.extremePrice = price;
      nextState.stopPrice = price * (1 + cfg.stopLossPct / 100);
      nextState.takeProfitPrice = cfg.takeProfitPct > 0 ? price * (1 - cfg.takeProfitPct / 100) : 0;
    }
  } else if (posSide === 'BUY') {
    const entry = position.avgEntryPrice || nextState.entryPrice || price;
    const pnlPct = entry > 0 ? ((price - entry) / entry) * 100 : 0;
    if (price > (nextState.extremePrice || 0)) {
      nextState.extremePrice = price;
      if (pnlPct >= cfg.trailActivatePct && cfg.trailingStopPct > 0) {
        const trail = price * (1 - cfg.trailingStopPct / 100);
        nextState.stopPrice = Math.max(nextState.stopPrice || 0, trail);
      }
    }

    let exitReason = null;
    if (nextState.takeProfitPrice > 0 && price >= nextState.takeProfitPrice) {
      exitReason = `Pro LONG TP hit (+${pnlPct.toFixed(2)}%) @ ${price.toFixed(2)}`;
    } else if (nextState.stopPrice > 0 && price <= nextState.stopPrice) {
      exitReason = `Pro LONG SL/Trail (${pnlPct >= 0 ? '+' : ''}${pnlPct.toFixed(2)}%) @ ${price.toFixed(2)}`;
    }

    if (exitReason) {
      actions.push({ side: 'CLOSE', quantity: position.quantity, reason: exitReason });
      nextState.side = null;
      nextState.entryPrice = 0;
      nextState.extremePrice = 0;
      nextState.stopPrice = 0;
      nextState.takeProfitPrice = 0;
      nextState.cooldownLeft = cfg.cooldownCandles || 1;
    }
  } else if (posSide === 'SELL') {
    const entry = position.avgEntryPrice || nextState.entryPrice || price;
    const pnlPct = entry > 0 ? ((entry - price) / entry) * 100 : 0;
    if (!nextState.extremePrice || price < nextState.extremePrice) {
      nextState.extremePrice = price;
      if (pnlPct >= cfg.trailActivatePct && cfg.trailingStopPct > 0) {
        const trail = price * (1 + cfg.trailingStopPct / 100);
        nextState.stopPrice = nextState.stopPrice > 0 ? Math.min(nextState.stopPrice, trail) : trail;
      }
    }

    let exitReason = null;
    if (nextState.takeProfitPrice > 0 && price <= nextState.takeProfitPrice) {
      exitReason = `Pro SHORT TP hit (+${pnlPct.toFixed(2)}%) @ ${price.toFixed(2)}`;
    } else if (nextState.stopPrice > 0 && price >= nextState.stopPrice) {
      exitReason = `Pro SHORT SL/Trail (${pnlPct >= 0 ? '+' : ''}${pnlPct.toFixed(2)}%) @ ${price.toFixed(2)}`;
    }

    if (exitReason) {
      actions.push({ side: 'CLOSE', quantity: position.quantity, reason: exitReason });
      nextState.side = null;
      nextState.entryPrice = 0;
      nextState.extremePrice = 0;
      nextState.stopPrice = 0;
      nextState.takeProfitPrice = 0;
      nextState.cooldownLeft = cfg.cooldownCandles || 1;
    }
  }

  return {
    actions,
    state: nextState,
    metrics: {
      ready: true,
      side: posSide || 'FLAT',
      donchianHigh: Number(donchianHigh.toFixed(2)),
      donchianLow: Number(donchianLow.toFixed(2)),
      rsi: Number(curRsi.toFixed(1)),
      fastEma: Number(fastNow.toFixed(2)),
      slowEma: Number(slowNow.toFixed(2)),
      stopPrice: nextState.stopPrice ? Number(nextState.stopPrice.toFixed(2)) : null,
      takeProfitPrice: nextState.takeProfitPrice ? Number(nextState.takeProfitPrice.toFixed(2)) : null,
    },
  };
}
