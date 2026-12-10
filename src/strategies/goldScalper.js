/**
 * Ultra-Fast Gold (XAUUSD) Tick-Scalping Strategy
 * Opens and closes trades automatically in seconds:
 * - Tracks a rolling sub-second tick tape of XAUUSD prices
 * - Auto-enters when micro-momentum bursts upward (fast tick avg > slow tick avg & velocity > minMovePct)
 * - Auto-exits in seconds via tight Take-Profit, tight Stop-Loss, micro Trailing Stop, or Max Hold Time (seconds)
 * - Automatically compounds realized profits on every scalp
 */

export const GOLD_SCALPER_DEFAULTS = {
  fastTicks: 3,            // Fast micro-MA over last 3 price changes
  slowTicks: 6,            // Slow micro-MA over last 6 price changes
  minMovePct: 0.0015,      // Minimum micro-burst move % (~$0.05 on Gold)
  takeProfitPct: 0.025,    // Quick scalp TP (+0.025% ≈ +$0.90 move, clears ~$0.20 Exness spread)
  stopLossPct: 0.02,       // Tight scalp SL (-0.02% ≈ -$0.71 move on Gold)
  trailActivatePct: 0.012, // Activate trailing stop once +0.012% in profit
  trailingStopPct: 0.008,  // Trail 0.008% behind peak price
  maxHoldSeconds: 25,      // Auto-close after 25 seconds max
  cooldownSeconds: 3,      // Wait 3 seconds between scalps
  lots: 0.01,              // Exness MT5 Gold lot size
  positionSizePct: 98,     // Compounding capital allocation %
};

export function evaluateGoldScalper({ price, candles, position, bot, state, availableCash, nowTs }) {
  const cfg = { ...GOLD_SCALPER_DEFAULTS, ...(bot.config || {}) };
  const ts = nowTs || (candles && candles.length ? candles[candles.length - 1].time : Date.now());
  const nextState = {
    ticks: [],
    entryPrice: 0,
    entryTs: 0,
    highestPrice: 0,
    stopPrice: 0,
    takeProfitPrice: 0,
    lastExitTs: 0,
    ...(state || {}),
  };
  const actions = [];

  // Record unique price changes so quiet 250ms polls don't flatten the micro-MA
  const ticks = Array.isArray(nextState.ticks) ? nextState.ticks.slice(-40) : [];
  if (!ticks.length || ticks[ticks.length - 1].price !== price) {
    ticks.push({ price, ts });
  }
  nextState.ticks = ticks;

  const hasPosition = position.quantity > 1e-12;

  if (!hasPosition) {
    // Respect short cooldown between scalps
    if (nextState.lastExitTs > 0 && ts - nextState.lastExitTs < (cfg.cooldownSeconds || 3) * 1000) {
      return {
        actions,
        state: nextState,
        metrics: { phase: 'cooldown', ticksCollected: ticks.length, lastPrice: price },
      };
    }

    const needed = Math.max(cfg.slowTicks || 7, 4);
    if (ticks.length < needed) {
      return {
        actions,
        state: nextState,
        metrics: { phase: 'warming_up', ticksCollected: ticks.length, needed },
      };
    }

    const fastSlice = ticks.slice(-(cfg.fastTicks || 3));
    const slowSlice = ticks.slice(-needed);
    const fastAvg = fastSlice.reduce((s, t) => s + t.price, 0) / fastSlice.length;
    const slowAvg = slowSlice.reduce((s, t) => s + t.price, 0) / slowSlice.length;
    const prevTickPrice = ticks[ticks.length - 2].price;
    const burstPct = slowAvg > 0 ? ((price - slowAvg) / slowAvg) * 100 : 0;

    // Micro-momentum entry: fast average above slow average, uptick confirmation, velocity above threshold
    const upwardBurst = fastAvg > slowAvg && price >= prevTickPrice && burstPct >= (cfg.minMovePct || 0.004);

    if (upwardBurst) {
      const compoundedBase =
        typeof availableCash === 'number'
          ? availableCash
          : Math.max(bot.allocatedUsdt, bot.allocatedUsdt + Math.max(0, bot.realizedPnl || 0));
      const quoteQty = compoundedBase * ((cfg.positionSizePct || 98) / 100);

      if (quoteQty >= 1) {
        actions.push({
          side: 'BUY',
          quoteQty,
          reason: `Gold scalp BUY @ ${price.toFixed(2)} (burst +${burstPct.toFixed(4)}%)`,
        });
        nextState.entryPrice = price;
        nextState.entryTs = ts;
        nextState.highestPrice = price;
        nextState.stopPrice = price * (1 - (cfg.stopLossPct || 0.025) / 100);
        nextState.takeProfitPrice = price * (1 + (cfg.takeProfitPct || 0.035) / 100);
      }
    }

    return {
      actions,
      state: nextState,
      metrics: {
        phase: 'scanning',
        fastAvg: Number(fastAvg.toFixed(2)),
        slowAvg: Number(slowAvg.toFixed(2)),
        burstPct: Number(burstPct.toFixed(4)),
        ticksCollected: ticks.length,
      },
    };
  }

  // Open position -> manage fast auto-exit in seconds
  const entry = position.avgEntryPrice || nextState.entryPrice || price;
  const heldSec = nextState.entryTs > 0 ? (ts - nextState.entryTs) / 1000 : 0;
  const pnlPct = entry > 0 ? ((price - entry) / entry) * 100 : 0;

  if (price > (nextState.highestPrice || 0)) {
    nextState.highestPrice = price;
    if (pnlPct >= (cfg.trailActivatePct || 0.015) && cfg.trailingStopPct > 0) {
      const trailStop = price * (1 - cfg.trailingStopPct / 100);
      nextState.stopPrice = Math.max(nextState.stopPrice || 0, trailStop);
    }
  }

  let exitReason = null;
  if (nextState.takeProfitPrice > 0 && price >= nextState.takeProfitPrice) {
    exitReason = `Gold scalp TP (+${pnlPct.toFixed(3)}%) in ${heldSec.toFixed(1)}s`;
  } else if (nextState.stopPrice > 0 && price <= nextState.stopPrice) {
    exitReason = `Gold scalp SL/Trail (${pnlPct >= 0 ? '+' : ''}${pnlPct.toFixed(3)}%) in ${heldSec.toFixed(1)}s`;
  } else if (cfg.maxHoldSeconds > 0 && heldSec >= cfg.maxHoldSeconds) {
    exitReason = `Gold scalp time-exit (${heldSec.toFixed(1)}s, ${pnlPct >= 0 ? '+' : ''}${pnlPct.toFixed(3)}%)`;
  }

  if (exitReason) {
    actions.push({
      side: 'SELL',
      quantity: position.quantity,
      reason: exitReason,
    });
    nextState.entryPrice = 0;
    nextState.entryTs = 0;
    nextState.highestPrice = 0;
    nextState.stopPrice = 0;
    nextState.takeProfitPrice = 0;
    nextState.lastExitTs = ts;
  }

  return {
    actions,
    state: nextState,
    metrics: {
      phase: exitReason ? 'closed' : 'in_trade',
      heldSec: Number(heldSec.toFixed(1)),
      pnlPct: Number(pnlPct.toFixed(4)),
      stopPrice: nextState.stopPrice ? Number(nextState.stopPrice.toFixed(2)) : null,
      takeProfitPrice: nextState.takeProfitPrice ? Number(nextState.takeProfitPrice.toFixed(2)) : null,
    },
  };
}
