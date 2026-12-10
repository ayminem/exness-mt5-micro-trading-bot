import { ema, rsi, atr } from '../indicators.js';

/**
 * Aggressive Momentum Breakout & Compounding Strategy
 * Designed for high-beta volatile crypto pairs and micro-capital compounding:
 * - Enters long on Donchian high breakout OR fast EMA momentum surge with RSI confirmation & volume expansion
 * - Automatically compounds realized profits into subsequent position sizes
 * - Protects capital with tight ATR/hard stop-loss and ratcheting trailing stop to capture explosive runs
 */

export const MOMENTUM_DEFAULTS = {
  breakoutPeriod: 12,     // Donchian channel lookback
  emaFast: 8,
  emaSlow: 21,
  rsiPeriod: 14,
  rsiMin: 52,             // Minimum momentum to enter
  rsiMax: 82,             // Avoid extreme blow-off tops
  volMult: 1.1,           // Current volume >= avgVol * volMult
  stopLossPct: 2.2,       // Tight hard stop-loss %
  trailingStopPct: 3.0,   // Trailing stop from highest price reached
  takeProfitPct: 12.0,    // High-R target (0 disables cap and relies on trailing stop)
  positionSizePct: 98,    // Full compounding allocation
  cooldownCandles: 1,
};

export function evaluateMomentum({ price, candles, position, bot, state, availableCash }) {
  const cfg = { ...MOMENTUM_DEFAULTS, ...(bot.config || {}) };
  const nextState = {
    highestPrice: 0,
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
  const volumes = candles.map((c) => c.volume || 0);

  const fastEma = ema(closes, cfg.emaFast);
  const slowEma = ema(closes, cfg.emaSlow);
  const rsiSeries = rsi(closes, cfg.rsiPeriod);
  const atrSeries = atr(candles, 14);

  const i = closes.length - 1;
  const fastNow = fastEma[i];
  const slowNow = slowEma[i];
  const curRsi = rsiSeries[i];
  const curAtr = atrSeries[i] || price * 0.015;

  if (fastNow === null || slowNow === null || curRsi === null) {
    return { actions, state: nextState, metrics: { ready: false } };
  }

  // Previous N-candle Donchian high (excluding current candle)
  const lookbackStart = Math.max(0, i - cfg.breakoutPeriod);
  let donchianHigh = -Infinity;
  let volSum = 0;
  let volCount = 0;
  for (let k = lookbackStart; k < i; k++) {
    if (highs[k] > donchianHigh) donchianHigh = highs[k];
    volSum += volumes[k];
    volCount++;
  }
  const avgVol = volCount > 0 ? volSum / volCount : 0;
  const curVol = volumes[i] || 0;
  const volOk = avgVol <= 0 || curVol >= avgVol * (cfg.volMult || 1.0);

  const hasPosition = position.quantity > 1e-12;

  if (!hasPosition) {
    if (nextState.cooldownLeft > 0) {
      nextState.cooldownLeft -= 1;
      return {
        actions,
        state: nextState,
        metrics: { ready: true, phase: 'cooldown', cooldownLeft: nextState.cooldownLeft },
      };
    }

    const breakout = price >= donchianHigh;
    const trendAligned = fastNow > slowNow;
    const rsiOk = curRsi >= cfg.rsiMin && curRsi <= cfg.rsiMax;

    if (breakout && trendAligned && rsiOk && volOk) {
      // Compounding capital: use availableCash in backtester or allocatedUsdt + positive realizedPnl live
      const compoundedBase =
        typeof availableCash === 'number'
          ? availableCash
          : Math.max(bot.allocatedUsdt, bot.allocatedUsdt + Math.max(0, bot.realizedPnl || 0));
      const quoteQty = compoundedBase * ((cfg.positionSizePct || 98) / 100);
      if (quoteQty >= 1) {
        actions.push({
          side: 'BUY',
          quoteQty,
          reason: `Momentum breakout > ${donchianHigh.toFixed(4)} | RSI ${curRsi.toFixed(1)} | EMA(${cfg.emaFast})>${cfg.emaSlow}`,
        });
        nextState.highestPrice = price;
        const pctStop = price * (1 - (cfg.stopLossPct || 2.2) / 100);
        const atrStop = price - curAtr * 1.8;
        nextState.stopPrice = Math.max(pctStop, atrStop);
        nextState.takeProfitPrice =
          cfg.takeProfitPct > 0 ? price * (1 + cfg.takeProfitPct / 100) : 0;
      }
    }
  } else {
    // Ratchet trailing stop upward as price makes new highs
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
        reason: `Momentum stop/trail hit at ${price.toFixed(4)} (stop ${nextState.stopPrice.toFixed(4)})`,
      });
      nextState.highestPrice = 0;
      nextState.stopPrice = 0;
      nextState.takeProfitPrice = 0;
      nextState.cooldownLeft = cfg.cooldownCandles || 0;
    } else if (nextState.takeProfitPrice > 0 && price >= nextState.takeProfitPrice) {
      actions.push({
        side: 'SELL',
        quantity: position.quantity,
        reason: `Momentum take-profit hit (+${cfg.takeProfitPct}%) at ${price.toFixed(4)}`,
      });
      nextState.highestPrice = 0;
      nextState.stopPrice = 0;
      nextState.takeProfitPrice = 0;
      nextState.cooldownLeft = cfg.cooldownCandles || 0;
    }
  }

  return {
    actions,
    state: nextState,
    metrics: {
      ready: true,
      donchianHigh: Number(donchianHigh.toFixed(4)),
      rsi: Number(curRsi.toFixed(2)),
      fastEma: Number(fastNow.toFixed(4)),
      slowEma: Number(slowNow.toFixed(4)),
      stopPrice: nextState.stopPrice ? Number(nextState.stopPrice.toFixed(4)) : null,
    },
  };
}
