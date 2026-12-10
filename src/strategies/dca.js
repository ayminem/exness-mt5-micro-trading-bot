/**
 * DCA (Dollar-Cost Averaging) Bot Strategy
 * Opens a base order, adds scaled "safety orders" when price drops by configured % steps,
 * and takes profit when price rebounds above average entry + takeProfitPct (with optional stop-loss).
 */

export const DCA_DEFAULTS = {
  baseOrderUsdt: 150,
  safetyOrderUsdt: 150,
  maxSafetyOrders: 4,
  priceDeviationPct: 2.0, // % drop for first safety order
  stepScale: 1.5, // multiplier for subsequent safety order drop distances
  volumeScale: 1.3, // multiplier for subsequent safety order sizes
  takeProfitPct: 2.5,
  stopLossPct: 12.0, // 0 disables stop-loss
  cooldownTicks: 2,
};

export function evaluateDca({ price, position, bot, state }) {
  const cfg = { ...DCA_DEFAULTS, ...(bot.config || {}) };
  const nextState = {
    safetyOrdersUsed: 0,
    dealStartPrice: null,
    nextSafetyPrice: null,
    cooldownLeft: 0,
    ...(state || {}),
  };
  const actions = [];

  if (nextState.cooldownLeft > 0) {
    nextState.cooldownLeft -= 1;
    return { actions, state: nextState, metrics: { phase: 'cooldown', cooldownLeft: nextState.cooldownLeft } };
  }

  const hasPosition = position.quantity > 1e-12;

  // No open deal -> start a new deal with Base Order
  if (!hasPosition) {
    const baseQuote = Math.min(cfg.baseOrderUsdt, bot.allocatedUsdt);
    if (baseQuote >= 1) {
      actions.push({
        side: 'BUY',
        quoteQty: baseQuote,
        reason: `DCA base order opened at ${price.toFixed(2)}`,
      });
      nextState.dealStartPrice = price;
      nextState.safetyOrdersUsed = 0;
      nextState.nextSafetyPrice = price * (1 - cfg.priceDeviationPct / 100);
    }
    return {
      actions,
      state: nextState,
      metrics: { phase: 'opening', nextSafetyPrice: nextState.nextSafetyPrice },
    };
  }

  // Has open position -> check Take Profit first
  const avgEntry = position.avgEntryPrice || nextState.dealStartPrice || price;
  const tpPrice = avgEntry * (1 + cfg.takeProfitPct / 100);
  if (price >= tpPrice) {
    actions.push({
      side: 'SELL',
      quantity: position.quantity,
      reason: `DCA take-profit hit (+${cfg.takeProfitPct}% above avg ${avgEntry.toFixed(2)})`,
    });
    nextState.safetyOrdersUsed = 0;
    nextState.dealStartPrice = null;
    nextState.nextSafetyPrice = null;
    nextState.cooldownLeft = cfg.cooldownTicks || 0;
    return { actions, state: nextState, metrics: { phase: 'take_profit', tpPrice } };
  }

  // Check Stop Loss
  if (cfg.stopLossPct > 0) {
    const slPrice = avgEntry * (1 - cfg.stopLossPct / 100);
    if (price <= slPrice) {
      actions.push({
        side: 'SELL',
        quantity: position.quantity,
        reason: `DCA stop-loss hit (-${cfg.stopLossPct}% below avg ${avgEntry.toFixed(2)})`,
      });
      nextState.safetyOrdersUsed = 0;
      nextState.dealStartPrice = null;
      nextState.nextSafetyPrice = null;
      nextState.cooldownLeft = (cfg.cooldownTicks || 1) * 3;
      return { actions, state: nextState, metrics: { phase: 'stop_loss', slPrice } };
    }
  }

  // Check Safety Order trigger
  if (
    nextState.safetyOrdersUsed < cfg.maxSafetyOrders &&
    nextState.nextSafetyPrice &&
    price <= nextState.nextSafetyPrice
  ) {
    const soIndex = nextState.safetyOrdersUsed;
    const rawQuote = cfg.safetyOrderUsdt * Math.pow(cfg.volumeScale, soIndex);
    const remainingBudget = Math.max(0, bot.allocatedUsdt - position.costBasis);
    const quoteQty = Math.min(rawQuote, remainingBudget);

    if (quoteQty >= 1) {
      actions.push({
        side: 'BUY',
        quoteQty,
        reason: `DCA safety order #${soIndex + 1} filled at ${price.toFixed(2)}`,
      });
      nextState.safetyOrdersUsed += 1;
      const nextStepPct = cfg.priceDeviationPct * Math.pow(cfg.stepScale, nextState.safetyOrdersUsed);
      nextState.nextSafetyPrice = price * (1 - nextStepPct / 100);
    }
  }

  return {
    actions,
    state: nextState,
    metrics: {
      phase: 'active',
      avgEntry,
      tpPrice,
      safetyOrdersUsed: nextState.safetyOrdersUsed,
      nextSafetyPrice: nextState.nextSafetyPrice,
    },
  };
}
