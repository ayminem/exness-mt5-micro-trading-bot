import crypto from 'node:crypto';

/**
 * 100% Exness MetaTrader 5 Execution Broker (Gold XAUUSD ONLY)
 * - In 'exness_demo' mode: routes all BUY/SELL/CLOSE orders directly to Exness MT5 Demo
 *   and refuses execution if the connected terminal is a REAL account.
 * - In 'exness_live' mode: routes orders to the connected Exness MT5 Live account.
 * Zero paper/fake simulation, zero Binance.
 */
export class ExecutionBroker {
  constructor(db, envConfig, exnessBridge = null) {
    this.db = db;
    this.envConfig = envConfig;
    this.exnessBridge = exnessBridge;
  }

  getTradingMode() {
    const mode = this.db.getSetting('tradingMode', this.envConfig.tradingMode || 'exness_demo');
    return mode === 'exness_live' ? 'exness_live' : 'exness_demo';
  }

  getFeeRate() {
    return Number(this.db.getSetting('feeRate', this.envConfig.feeRate ?? 0));
  }

  getSlippageRate() {
    return Number(this.db.getSetting('slippageRate', this.envConfig.slippageRate ?? 0));
  }

  async executeMarketOrder({ botId, symbol = 'XAUUSD', side, price, quoteQty, quantity, lots = 0.01, reason = '' }) {
    const mode = this.getTradingMode();
    const upperSide = side.toUpperCase();
    const upperSym = symbol.toUpperCase();
    const orderId = `ord_${crypto.randomUUID().slice(0, 12)}`;
    const tradeId = `trd_${crypto.randomUUID().slice(0, 12)}`;
    const now = Date.now();

    if (!this.exnessBridge || !this.exnessBridge.isConnected()) {
      throw new Error('Exness MT5 is not connected. Attach ExnessGoldBridge EA to your XAUUSDm chart.');
    }

    if (mode === 'exness_demo' && this.exnessBridge.account && this.exnessBridge.account.isDemo === false) {
      throw new Error('Safety block: Bot is in exness_demo mode, but connected Exness MT5 terminal is a REAL account!');
    }

    const res = await this.exnessBridge.executeOrder({
      symbol: upperSym,
      side: upperSide,
      lots: Number(lots || quantity || 0.01),
      reason,
    });

    const execPrice = Number(res.execPrice || price || this.exnessBridge.getPrice(upperSym) || 0);
    const filledLots = Number(res.lots || lots || 0.01);
    const isClose = upperSide === 'CLOSE' || upperSide === 'SELL';
    const realizedPnl = isClose ? Number(res.profit || 0) : 0;
    const totalQuote = Number(quoteQty || filledLots * execPrice);

    // Mirror position locally for strategy state tracking
    if (upperSide === 'BUY' || upperSide === 'OPEN_BUY' || upperSide === 'OPEN_SELL') {
      this.db.upsertPosition(botId, upperSym, filledLots, execPrice, totalQuote);
    } else {
      this.db.upsertPosition(botId, upperSym, 0, 0, 0);
    }

    this.db.insertOrder({
      id: orderId,
      botId,
      symbol: upperSym,
      side: upperSide,
      type: 'MARKET',
      price: execPrice,
      quantity: filledLots,
      filledQuantity: filledLots,
      fee: 0,
      status: 'FILLED',
      reason: `${reason} [MT5 #${res.ticket || ''}]`.trim(),
      createdAt: now,
    });

    const trade = {
      id: tradeId,
      orderId,
      botId,
      symbol: upperSym,
      side: upperSide,
      price: execPrice,
      quantity: filledLots,
      quoteQty: totalQuote,
      fee: 0,
      realizedPnl,
      reason: `${reason} [MT5 #${res.ticket || ''}]`.trim(),
      timestamp: now,
    };
    this.db.insertTrade(trade);

    if (botId) {
      const bot = this.db.getBot(botId);
      if (bot) {
        const isWin = (upperSide === 'SELL' || upperSide === 'CLOSE') && realizedPnl > 0 ? 1 : 0;
        this.db.updateBot(botId, {
          realizedPnl: bot.realizedPnl + realizedPnl,
          totalTrades: bot.totalTrades + 1,
          winningTrades: bot.winningTrades + isWin,
        });
      }
    }

    return trade;
  }
}
