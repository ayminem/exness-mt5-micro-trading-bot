/**
 * Grid Trading Bot Strategy
 * Places a ladder of virtual buy/sell levels across [lowerPrice, upperPrice].
 * Buys when price crosses down into an unfilled level; sells that lot when price rises by 1 grid step.
 * Includes optional auto-range initialization around current price and lower-bound stop-loss.
 */

export const GRID_DEFAULTS = {
  lowerPrice: 0, // 0 = auto-compute as price * (1 - rangePct/100)
  upperPrice: 0, // 0 = auto-compute as price * (1 + rangePct/100)
  rangePct: 6, // Used when lowerPrice/upperPrice are 0
  gridCount: 8,
  stopLossPct: 4, // % below lowerPrice to flatten and pause
};

function buildLevels(lower, upper, count) {
  const levels = [];
  const step = (upper - lower) / count;
  for (let i = 0; i <= count; i++) {
    levels.push(Number((lower + i * step).toFixed(6)));
  }
  return levels;
}

export function evaluateGrid({ price, position, bot, state }) {
  const cfg = { ...GRID_DEFAULTS, ...(bot.config || {}) };
  const nextState = { ...(state || {}) };
  const actions = [];

  if (!nextState.initialized) {
    const lower = cfg.lowerPrice > 0 ? cfg.lowerPrice : price * (1 - cfg.rangePct / 100);
    const upper = cfg.upperPrice > 0 ? cfg.upperPrice : price * (1 + cfg.rangePct / 100);
    const count = Math.max(3, Math.min(50, Math.floor(cfg.gridCount || 8)));
    nextState.lowerPrice = Number(lower.toFixed(6));
    nextState.upperPrice = Number(upper.toFixed(6));
    nextState.levels = buildLevels(nextState.lowerPrice, nextState.upperPrice, count);
    nextState.stepSize = (nextState.upperPrice - nextState.lowerPrice) / count;
    nextState.orderQuoteUsdt = bot.allocatedUsdt / count;
    // Map of levelIndex -> { buyPrice, qty }
    nextState.openLots = {};
    nextState.lastPrice = price;
    nextState.initialized = true;
    nextState.stoppedBySl = false;
  }

  if (nextState.stoppedBySl) {
    return { actions, state: nextState, metrics: { range: [nextState.lowerPrice, nextState.upperPrice], activeLots: 0 } };
  }

  // Stop-loss below grid lower bound
  const slTrigger = nextState.lowerPrice * (1 - (cfg.stopLossPct || 4) / 100);
  if (cfg.stopLossPct > 0 && price <= slTrigger && position.quantity > 1e-12) {
    actions.push({
      side: 'SELL',
      quantity: position.quantity,
      reason: `Grid stop-loss triggered at ${price.toFixed(2)} (below ${slTrigger.toFixed(2)})`,
    });
    nextState.openLots = {};
    nextState.stoppedBySl = true;
    nextState.lastPrice = price;
    return { actions, state: nextState, metrics: { range: [nextState.lowerPrice, nextState.upperPrice], activeLots: 0 } };
  }

  const levels = nextState.levels;
  const openLots = { ...(nextState.openLots || {}) };

  // 1. Check SELLS: if price >= buyLevel + stepSize for any open lot
  for (const [idxStr, lot] of Object.entries(openLots)) {
    const idx = Number(idxStr);
    const targetPrice = levels[Math.min(idx + 1, levels.length - 1)];
    if (price >= targetPrice && lot.qty > 1e-12) {
      const sellQty = Math.min(lot.qty, position.quantity);
      if (sellQty > 1e-12) {
        actions.push({
          side: 'SELL',
          quantity: sellQty,
          reason: `Grid level #${idx} take-profit hit (${targetPrice.toFixed(2)})`,
        });
      }
      delete openLots[idxStr];
    }
  }

  // 2. Check BUYS: for levels below/at current price (excluding top level) that aren't already filled
  // Buy at most 2 levels per tick to stay orderly on sudden drops
  let buysThisTick = 0;
  for (let i = levels.length - 2; i >= 0; i--) {
    if (buysThisTick >= 2) break;
    const lvlPrice = levels[i];
    if (price <= lvlPrice && !openLots[String(i)]) {
      const quoteQty = nextState.orderQuoteUsdt;
      const estimatedQty = quoteQty / price;
      actions.push({
        side: 'BUY',
        quoteQty,
        reason: `Grid buy triggered at level #${i} (${lvlPrice.toFixed(2)})`,
      });
      openLots[String(i)] = { buyPrice: price, qty: estimatedQty };
      buysThisTick++;
    }
  }

  nextState.openLots = openLots;
  nextState.lastPrice = price;

  return {
    actions,
    state: nextState,
    metrics: {
      lowerPrice: nextState.lowerPrice,
      upperPrice: nextState.upperPrice,
      activeLots: Object.keys(openLots).length,
      gridLevels: levels.length,
    },
  };
}
