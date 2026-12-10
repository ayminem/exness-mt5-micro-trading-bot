import { getStrategy } from '../strategies/index.js';

/**
 * Historical Backtesting Engine
 * Replays any strategy over historical OHLCV candles with realistic fees and slippage.
 */
export function runBacktest({
  type,
  symbol,
  candles,
  allocatedUsdt = 1000,
  config = {},
  feeRate = 0.001,
  slippageRate = 0.0005,
}) {
  if (!candles || candles.length < 30) {
    throw new Error('At least 30 candles are required for backtesting');
  }

  const strat = getStrategy(type);
  const bot = {
    id: 'backtest',
    name: `Backtest ${type}`,
    type,
    symbol: symbol.toUpperCase(),
    allocatedUsdt,
    config: { ...strat.defaults, ...config },
  };

  let cash = allocatedUsdt;
  let position = { quantity: 0, avgEntryPrice: 0, costBasis: 0 };
  let state = {};
  const trades = [];
  const equityCurve = [];

  let peakEquity = allocatedUsdt;
  let maxDrawdownPct = 0;
  let grossProfit = 0;
  let grossLoss = 0;
  let wins = 0;
  let losses = 0;
  const returns = [];
  let prevEquity = allocatedUsdt;

  const startIndex = type === 'trend' || type === 'mean_reversion' || type === 'momentum' ? 35 : 1;

  for (let i = startIndex; i < candles.length; i++) {
    const candle = candles[i];
    const price = candle.close;
    const windowCandles = candles.slice(Math.max(0, i - 120), i + 1);

    const res = strat.evaluate({
      price,
      candles: windowCandles,
      position,
      bot,
      state,
      availableCash: cash,
      nowTs: candle.time,
    });
    state = res.state;

    for (const action of res.actions || []) {
      if (action.side === 'BUY') {
        const spend = Math.min(action.quoteQty || 0, cash);
        if (spend < 1) continue;
        const execPrice = price * (1 + slippageRate);
        const fee = spend * feeRate;
        const qty = (spend - fee) / execPrice;
        cash -= spend;
        const newQty = position.quantity + qty;
        const newCost = position.costBasis + spend;
        position = {
          quantity: newQty,
          costBasis: newCost,
          avgEntryPrice: newCost / newQty,
        };
        trades.push({
          time: candle.time,
          side: 'BUY',
          price: execPrice,
          quantity: qty,
          quoteQty: spend,
          fee,
          realizedPnl: 0,
          reason: action.reason,
        });
      } else if (action.side === 'SELL' && position.quantity > 1e-12) {
        const sellQty = Math.min(action.quantity || position.quantity, position.quantity);
        const execPrice = price * (1 - slippageRate);
        const gross = sellQty * execPrice;
        const fee = gross * feeRate;
        const net = gross - fee;
        const frac = sellQty / position.quantity;
        const costSold = position.costBasis * frac;
        const pnl = net - costSold;

        cash += net;
        const remQty = Math.max(0, position.quantity - sellQty);
        const remCost = Math.max(0, position.costBasis - costSold);
        position = {
          quantity: remQty,
          costBasis: remCost,
          avgEntryPrice: remQty > 1e-12 ? remCost / remQty : 0,
        };

        if (pnl >= 0) {
          grossProfit += pnl;
          wins++;
        } else {
          grossLoss += Math.abs(pnl);
          losses++;
        }

        trades.push({
          time: candle.time,
          side: 'SELL',
          price: execPrice,
          quantity: sellQty,
          quoteQty: net,
          fee,
          realizedPnl: pnl,
          reason: action.reason,
        });
      }
    }

    const equity = cash + position.quantity * price;
    if (equity > peakEquity) peakEquity = equity;
    const ddPct = peakEquity > 0 ? ((peakEquity - equity) / peakEquity) * 100 : 0;
    if (ddPct > maxDrawdownPct) maxDrawdownPct = ddPct;

    if (prevEquity > 0) returns.push((equity - prevEquity) / prevEquity);
    prevEquity = equity;

    equityCurve.push({
      time: candle.time,
      equity: Number(equity.toFixed(2)),
      price: Number(price.toFixed(4)),
    });
  }

  const finalPrice = candles[candles.length - 1].close;
  const finalEquity = cash + position.quantity * finalPrice;
  const totalReturnPct = ((finalEquity - allocatedUsdt) / allocatedUsdt) * 100;
  const buyAndHoldPct =
    ((candles[candles.length - 1].close - candles[startIndex].close) / candles[startIndex].close) * 100;
  const closedTrades = wins + losses;
  const winRate = closedTrades > 0 ? (wins / closedTrades) * 100 : 0;
  const profitFactor = grossLoss > 0 ? grossProfit / grossLoss : grossProfit > 0 ? 99 : 0;

  // Annualized-style Sharpe approximation over candle returns
  const meanRet = returns.length ? returns.reduce((a, b) => a + b, 0) / returns.length : 0;
  const variance = returns.length
    ? returns.reduce((acc, r) => acc + (r - meanRet) ** 2, 0) / returns.length
    : 0;
  const stdRet = Math.sqrt(variance);
  const sharpe = stdRet > 1e-9 ? (meanRet / stdRet) * Math.sqrt(returns.length) : 0;

  return {
    summary: {
      strategy: type,
      symbol: symbol.toUpperCase(),
      candlesTested: candles.length,
      initialCapital: allocatedUsdt,
      finalEquity: Number(finalEquity.toFixed(2)),
      netProfit: Number((finalEquity - allocatedUsdt).toFixed(2)),
      totalReturnPct: Number(totalReturnPct.toFixed(2)),
      buyAndHoldPct: Number(buyAndHoldPct.toFixed(2)),
      maxDrawdownPct: Number(maxDrawdownPct.toFixed(2)),
      totalTrades: trades.length,
      closedTrades,
      winRate: Number(winRate.toFixed(2)),
      profitFactor: Number(profitFactor.toFixed(2)),
      sharpeRatio: Number(sharpe.toFixed(2)),
    },
    equityCurve,
    trades: trades.slice(-200),
  };
}
