import { bollingerBands, rsi } from '../indicators.js';

/**
 * Mean Reversion Bot Strategy
 * Enters long when price stretches below the lower Bollinger Band AND RSI is oversold.
 * Exits when price reverts to the middle/upper band or RSI reaches overbought,
 * protected by a hard breakout stop-loss.
 */

export const MEAN_REVERSION_DEFAULTS = {
  bbPeriod: 20,
  bbStdDev: 2.0,
  rsiPeriod: 14,
  rsiOversold: 32,
  rsiOverbought: 68,
  exitAtMiddleBand: true,
  stopLossPct: 3.5,
  positionSizePct: 95,
};

export function evaluateMeanReversion({ price, candles, position, bot, state }) {
  const cfg = { ...MEAN_REVERSION_DEFAULTS, ...(bot.config || {}) };
  const nextState = { ...(state || {}) };
  const actions = [];

  if (!candles || candles.length < Math.max(cfg.bbPeriod, cfg.rsiPeriod) + 2) {
    return { actions, state: nextState, metrics: { ready: false } };
  }

  const closes = candles.map((c) => c.close);
  const bb = bollingerBands(closes, cfg.bbPeriod, cfg.bbStdDev);
  const rsiSeries = rsi(closes, cfg.rsiPeriod);

  const i = closes.length - 1;
  const upper = bb.upper[i];
  const middle = bb.middle[i];
  const lower = bb.lower[i];
  const curRsi = rsiSeries[i];

  if (upper === null || middle === null || lower === null || curRsi === null) {
    return { actions, state: nextState, metrics: { ready: false } };
  }

  const hasPosition = position.quantity > 1e-12;

  if (!hasPosition) {
    if (price <= lower && curRsi <= cfg.rsiOversold) {
      const quoteQty = bot.allocatedUsdt * ((cfg.positionSizePct || 95) / 100);
      if (quoteQty >= 1) {
        actions.push({
          side: 'BUY',
          quoteQty,
          reason: `Mean-reversion buy: price ${price.toFixed(2)} <= lower BB ${lower.toFixed(2)}, RSI ${curRsi.toFixed(1)}`,
        });
        nextState.entryPrice = price;
      }
    }
  } else {
    const entry = position.avgEntryPrice || nextState.entryPrice || price;
    const slPrice = entry * (1 - (cfg.stopLossPct || 3.5) / 100);
    const targetBand = cfg.exitAtMiddleBand ? middle : upper;

    if (cfg.stopLossPct > 0 && price <= slPrice) {
      actions.push({
        side: 'SELL',
        quantity: position.quantity,
        reason: `Mean-reversion stop-loss triggered at ${price.toFixed(2)} (-${cfg.stopLossPct}%)`,
      });
      nextState.entryPrice = null;
    } else if (price >= targetBand || curRsi >= cfg.rsiOverbought) {
      actions.push({
        side: 'SELL',
        quantity: position.quantity,
        reason: `Mean-reversion exit: price ${price.toFixed(2)} vs band ${targetBand.toFixed(2)}, RSI ${curRsi.toFixed(1)}`,
      });
      nextState.entryPrice = null;
    }
  }

  return {
    actions,
    state: nextState,
    metrics: {
      ready: true,
      rsi: Number(curRsi.toFixed(2)),
      bbUpper: Number(upper.toFixed(4)),
      bbMiddle: Number(middle.toFixed(4)),
      bbLower: Number(lower.toFixed(4)),
    },
  };
}
