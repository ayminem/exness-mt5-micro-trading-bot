import { evaluateGrid, GRID_DEFAULTS } from './grid.js';
import { evaluateDca, DCA_DEFAULTS } from './dca.js';
import { evaluateTrend, TREND_DEFAULTS } from './trend.js';
import { evaluateMeanReversion, MEAN_REVERSION_DEFAULTS } from './meanReversion.js';
import { evaluateMomentum, MOMENTUM_DEFAULTS } from './momentum.js';
import { evaluateGoldScalper, GOLD_SCALPER_DEFAULTS } from './goldScalper.js';
import { evaluateExnessPro, EXNESS_PRO_DEFAULTS } from './exnessPro.js';
import { evaluateMeanRev1m, MEAN_REV_1M_DEFAULTS } from './meanRev1m.js';

export const STRATEGIES = {
  mean_rev_1m: {
    id: 'mean_rev_1m',
    name: '1m Bidirectional Mean-Reversion (BB + RSI)',
    description: 'Backtest-proven 1m strategy (+40.9% OOS on BTCUSDm): fades extreme 1m Z-score + RSI spikes both LONG and SHORT with 1.8R SL/TP.',
    defaults: MEAN_REV_1M_DEFAULTS,
    evaluate: evaluateMeanRev1m,
  },
  exness_pro: {
    id: 'exness_pro',
    name: 'Exness Pro Bidirectional (LONG + SHORT)',
    description: 'Trades both upward breakouts and downward breakdowns with dynamic compounding lot sizing, tight SL/TP, and trailing stops.',
    defaults: EXNESS_PRO_DEFAULTS,
    evaluate: evaluateExnessPro,
  },
  gold_scalper: {
    id: 'gold_scalper',
    name: 'Gold Auto-Scalper (Seconds)',
    description: 'Ultra-fast XAUUSD tick scalper that automatically opens and closes trades in seconds with tight SL/TP, trailing stop, and max hold timer.',
    defaults: GOLD_SCALPER_DEFAULTS,
    evaluate: evaluateGoldScalper,
  },
  grid: {
    id: 'grid',
    name: 'Grid Bot',
    description: 'Places a ladder of buy/sell levels across a price range to harvest sideways oscillations.',
    defaults: GRID_DEFAULTS,
    evaluate: evaluateGrid,
  },
  dca: {
    id: 'dca',
    name: 'DCA Bot',
    description: 'Opens a base order, adds scaled safety orders on dips, and takes profit on rebounds.',
    defaults: DCA_DEFAULTS,
    evaluate: evaluateDca,
  },
  trend: {
    id: 'trend',
    name: 'Trend-Following Bot',
    description: 'Uses EMA crossover + MACD momentum with ATR stop-loss and trailing take-profit.',
    defaults: TREND_DEFAULTS,
    evaluate: evaluateTrend,
  },
  mean_reversion: {
    id: 'mean_reversion',
    name: 'Mean Reversion Bot',
    description: 'Buys oversold Bollinger Band + RSI stretches and exits when price snaps back to the mean.',
    defaults: MEAN_REVERSION_DEFAULTS,
    evaluate: evaluateMeanReversion,
  },
  momentum: {
    id: 'momentum',
    name: 'Momentum Breakout (High-Risk Compounding)',
    description: 'Aggressive Donchian breakout + RSI + Volume surge strategy with profit compounding and trailing stops.',
    defaults: MOMENTUM_DEFAULTS,
    evaluate: evaluateMomentum,
  },
};

export function getStrategy(type) {
  const strat = STRATEGIES[type];
  if (!strat) throw new Error(`Unknown strategy type: ${type}`);
  return strat;
}

export function listStrategyMetadata() {
  return Object.values(STRATEGIES).map(({ id, name, description, defaults }) => ({
    id,
    name,
    description,
    defaults,
  }));
}
