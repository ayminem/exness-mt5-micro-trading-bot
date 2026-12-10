import { ema, atr, macd } from '../indicators.js';

/**
 * Trend-Following Bot Strategy
 * Enters long when fast EMA crosses above slow EMA with positive MACD histogram momentum.
 * Uses ATR-based dynamic stop-loss, trailing stop, and bearish EMA crossover exit.
 */

export const TREND_DEFAULTS = {
  fastPeriod: 9,
  slowPeriod: 21,
  atrPeriod: 14,
  atrStopMult: 2.0,
  atrTakeProfitMult: 4.0,
  trailingStopPct: 2.5,
  positionSizePct: 95, // % of bot allocatedUsdt per trade
};

export function evaluateTrend({ price, candles, position, bot, state }) {
  const cfg = { ...TREND_DEFAULTS, ...(bot.config || {}) };
  const nextState = {
    highestPrice: 0,
    stopPrice: 0,
    takeProfitPrice: 0,
    ...(state || {}),
  };
  const actions = [];

  if (!candles || candles.length < Math.max(cfg.slowPeriod + 5, 35)) {
    return { actions, state: nextState, metrics: { ready: false } };
  }

  const closes = candles.map((c) => c.close);
  const fastEma = ema(closes, cfg.fastPeriod);
  const slowEma = ema(closes, cfg.slowPeriod);
  const atrSeries = atr(candles, cfg.atrPeriod);
  const { histogram } = macd(closes);

  const i = closes.length - 1;
  const prev = i - 1;

  const fastNow = fastEma[i];
  const slowNow = slowEma[i];
  const fastPrev = fastEma[prev];
  const slowPrev = slowEma[prev];
  const curAtr = atrSeries[i] || price * 0.01;
  const histNow = histogram[i] ?? 0;

  if (fastNow === null || slowNow === null || fastPrev === null || slowPrev === null) {
    return { actions, state: nextState, metrics: { ready: false } };
  }

  const bullishCross = fastPrev <= slowPrev && fastNow > slowNow;
  const bullishTrend = fastNow > slowNow && histNow > 0;
  const bearishCross = fastPrev >= slowPrev && fastNow < slowNow;
  const hasPosition = position.quantity > 1e-12;

  if (!hasPosition) {
    if (bullishCross || (bullishTrend && histNow > (histogram[prev] ?? 0) && (fastNow - slowNow) / slowNow > 0.0015)) {
      const quoteQty = bot.allocatedUsdt * ((cfg.positionSizePct || 95) / 100);
      if (quoteQty >= 1) {
        actions.push({
          side: 'BUY',
          quoteQty,
          reason: `Trend entry: EMA(${cfg.fastPeriod})>${cfg.slowPeriod} & MACD hist ${histNow.toFixed(2)}`,
        });
        nextState.highestPrice = price;
        nextState.stopPrice = price - curAtr * cfg.atrStopMult;
        nextState.takeProfitPrice = price + curAtr * cfg.atrTakeProfitMult;
      }
    }
  } else {
    // Update trailing stop
    if (price > (nextState.highestPrice || 0)) {
      nextState.highestPrice = price;
      if (cfg.trailingStopPct > 0) {
        const trailStop = price * (1 - cfg.trailingStopPct / 100);
        nextState.stopPrice = Math.max(nextState.stopPrice || 0, trailStop);
      }
    }

    if (nextState.stopPrice > 0 && price <= nextState.stopPrice) {
      actions.push({
        side: 'SELL',
        quantity: position.quantity,
        reason: `Trend stop-loss/trailing stop hit at ${price.toFixed(2)} (stop ${nextState.stopPrice.toFixed(2)})`,
      });
      nextState.highestPrice = 0;
      nextState.stopPrice = 0;
      nextState.takeProfitPrice = 0;
    } else if (nextState.takeProfitPrice > 0 && price >= nextState.takeProfitPrice) {
      actions.push({
        side: 'SELL',
        quantity: position.quantity,
        reason: `Trend ATR take-profit hit at ${price.toFixed(2)}`,
      });
      nextState.highestPrice = 0;
      nextState.stopPrice = 0;
      nextState.takeProfitPrice = 0;
    } else if (bearishCross) {
      actions.push({
        side: 'SELL',
        quantity: position.quantity,
        reason: `Trend exit: bearish EMA(${cfg.fastPeriod}/${cfg.slowPeriod}) crossover`,
      });
      nextState.highestPrice = 0;
      nextState.stopPrice = 0;
      nextState.takeProfitPrice = 0;
    }
  }

  return {
    actions,
    state: nextState,
    metrics: {
      ready: true,
      fastEma: Number(fastNow.toFixed(4)),
      slowEma: Number(slowNow.toFixed(4)),
      atr: Number(curAtr.toFixed(4)),
      macdHist: Number(histNow.toFixed(4)),
      stopPrice: nextState.stopPrice ? Number(nextState.stopPrice.toFixed(4)) : null,
    },
  };
}
