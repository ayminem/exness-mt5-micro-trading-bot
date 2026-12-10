import { EventEmitter } from 'node:events';
import { getStrategy } from '../strategies/index.js';

/**
 * Bot Execution Engine
 * Runs a periodic tick loop over all active bots:
 * 1. Fetches live prices & candles
 * 2. Computes portfolio valuation & checks daily drawdown
 * 3. Evaluates each running bot's strategy
 * 4. Passes actions through RiskManager -> ExecutionBroker
 * 5. Emits real-time events for SSE dashboard clients
 */
export class BotEngine extends EventEmitter {
  constructor({ db, marketData, broker, riskManager, alerts, envConfig }) {
    super();
    this.db = db;
    this.marketData = marketData;
    this.broker = broker;
    this.riskManager = riskManager;
    this.alerts = alerts;
    this.envConfig = envConfig;
    this.timer = null;
    this.isTicking = false;
    this.lastMetrics = new Map();
    this.lastSnapshotTs = 0;
  }

  start() {
    if (this.timer) return;
    const intervalMs = Number(this.db.getSetting('engineTickMs', this.envConfig.engineTickMs || 5000));
    this.db.addLog('info', 'engine', `Bot engine started (tick every ${intervalMs}ms)`);
    this.tick().catch(() => {});
    this.timer = setInterval(() => {
      this.tick().catch(() => {});
    }, intervalMs);
  }

  stop() {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
      this.db.addLog('info', 'engine', 'Bot engine stopped');
    }
  }

  async getPortfolioSummary() {
    const bots = this.db.listBots();
    const bridge = this.marketData.exnessBridge;
    const connected = Boolean(bridge?.isConnected());
    const acc = connected ? bridge.account : null;

    const cashUsdt = acc ? Number(acc.balance || 0) : 0;
    const totalEquity = acc ? Number(acc.equity || cashUsdt) : 0;
    const unrealizedPnl = acc ? Number(acc.profit || 0) : 0;

    const enrichedPositions = (connected ? bridge.positions : []).map((p) => ({
      botId: bots[0]?.id || 'exness_mt5',
      botName: `Exness MT5 (#${p.ticket})`,
      symbol: p.symbol || 'XAUUSD',
      mt5Symbol: p.mt5Symbol || 'XAUUSDm',
      side: p.side || 'BUY',
      quantity: Number(p.lots || 0),
      avgEntryPrice: Number(p.openPrice || 0),
      currentPrice: Number(p.currentPrice || p.openPrice || 0),
      marketValue: Number((p.lots || 0) * (p.currentPrice || 0)),
      unrealizedPnl: Number(p.profit || 0),
      unrealizedPnlPct: p.openPrice > 0 ? ((p.currentPrice - p.openPrice) / p.openPrice) * 100 : 0,
    }));

    const positionsValue = enrichedPositions.reduce((s, p) => s + p.marketValue, 0);
    const realizedPnl = bots.reduce((sum, b) => sum + (b.realizedPnl || 0), 0);
    const totalTrades = bots.reduce((s, b) => s + b.totalTrades, 0);
    const winningTrades = bots.reduce((s, b) => s + b.winningTrades, 0);
    const closedTrades = this.db.listTrades(500).filter((t) => t.side === 'SELL' || t.side === 'CLOSE').length;
    const winRate = closedTrades > 0 ? (winningTrades / closedTrades) * 100 : 0;

    return {
      mode: this.broker.getTradingMode(),
      exnessConnected: connected,
      exnessAccount: acc,
      cashUsdt,
      positionsValue,
      totalEquity,
      unrealizedPnl,
      realizedPnl,
      totalTrades,
      winningTrades,
      winRate,
      activeBots: bots.filter((b) => b.status === 'running').length,
      totalBots: bots.length,
      positions: enrichedPositions,
      risk: this.riskManager.getLimits(),
    };
  }

  async tick() {
    if (this.isTicking) return;
    this.isTicking = true;
    try {
      const bridge = this.marketData.exnessBridge;
      if (!bridge || !bridge.isConnected()) {
        if (!this._loggedDisconnected) {
          this.db.addLog('warn', 'exness', 'Waiting for Exness MT5 connection — attach ExnessGoldBridge EA to your XAUUSDm chart');
          this._loggedDisconnected = true;
        }
        return;
      }
      if (this._loggedDisconnected) {
        this.db.addLog('info', 'exness', `Exness MT5 connected (${bridge.account?.server || 'MT5'}, Balance: $${bridge.account?.balance ?? 0})`);
        this._loggedDisconnected = false;
      }

      const portfolio = await this.getPortfolioSummary();
      const targetEquity = Number(this.db.getSetting('targetEquity', 0));
      if (targetEquity > 0 && portfolio.totalEquity >= targetEquity && !portfolio.risk.killSwitch) {
        this.db.addLog('info', 'goal', `TARGET EQUITY REACHED: $${portfolio.totalEquity.toFixed(2)} >= $${targetEquity.toFixed(2)}! Flattening & locking profits.`);
        await this.emergencyKillSwitch({ flattenPositions: true });
        return;
      }

      if (portfolio.totalEquity > 0) {
        const dd = this.riskManager.checkDailyDrawdown(portfolio.totalEquity);
        if (dd.breached && !portfolio.risk.killSwitch) {
          this.riskManager.updateLimits({ killSwitch: true });
          this.db.addLog('error', 'risk', dd.reason);
          await this.alerts.send('RISK CIRCUIT BREAKER', dd.reason);
          this.emit('update', { type: 'risk', message: dd.reason });
        }
      }

      const runningBots = this.db.listBots().filter((b) => b.status === 'running');

      for (const bot of runningBots) {
        try {
          const strat = getStrategy(bot.type);
          const price = await this.marketData.getPrice(bot.symbol);
          const needsCandles = bot.type === 'trend' || bot.type === 'mean_reversion' || bot.type === 'momentum' || bot.type === 'exness_pro' || bot.type === 'mean_rev_1m';
          const candles = needsCandles
            ? await this.marketData.getCandles(bot.symbol, bot.timeframe || '1m', 120)
            : [];

          // Sync live position state from Exness MT5
          const normSym = (s) => String(s || '').toUpperCase().replace(/[MCZR]$/, '');
          const isBidirectional = bot.type === 'exness_pro' || bot.type === 'mean_rev_1m';
          const mt5Pos = bridge.positions.find(
            (p) => normSym(p.mt5Symbol || p.symbol) === normSym(bot.symbol) && (isBidirectional || (p.side || 'BUY') === 'BUY')
          );
          const position = mt5Pos
            ? {
                botId: bot.id,
                symbol: bot.symbol,
                side: mt5Pos.side || 'BUY',
                quantity: Number(mt5Pos.lots || 0),
                avgEntryPrice: Number(mt5Pos.openPrice || 0),
                costBasis: Number(mt5Pos.lots || 0) * Number(mt5Pos.openPrice || 0),
              }
            : { botId: bot.id, symbol: bot.symbol, side: null, quantity: 0, avgEntryPrice: 0, costBasis: 0 };

          const result = strat.evaluate({
            price,
            candles,
            position,
            bot,
            state: bot.state,
            equity: portfolio.totalEquity || 1000,
            nowTs: Date.now(),
          });

          this.lastMetrics.set(bot.id, { ...(result.metrics || {}), lastPrice: price, updatedAt: Date.now() });

          let stateUpdated = result.state;

          for (const action of result.actions || []) {
            const freshPortfolio = await this.getPortfolioSummary();
            const check = this.riskManager.validateOrder({
              side: action.side,
              quoteQty: action.quoteQty || 10,
              bot,
              portfolio: freshPortfolio,
            });

            if (!check.allowed) {
              this.db.addLog('warn', `bot:${bot.name}`, `Order blocked: ${check.reason}`, { action });
              stateUpdated = bot.state;
              continue;
            }

            // Translate long-strategy SELL exits into explicit CLOSE; preserve OPEN_BUY / OPEN_SELL / CLOSE
            const execSide = action.side === 'SELL' ? 'CLOSE' : action.side;
            const trade = await this.broker.executeMarketOrder({
              botId: bot.id,
              symbol: bot.symbol,
              side: execSide,
              price,
              quoteQty: action.quoteQty,
              quantity: action.quantity,
              lots: action.lots || Number(bot.config?.lots || 0.01),
              reason: action.reason,
            });

            const msg = `${trade.side} ${trade.quantity.toFixed(2)} lots ${trade.symbol} @ $${trade.price.toFixed(2)} | ${trade.reason}`;
            this.db.addLog('info', `bot:${bot.name}`, msg, { trade });
            await this.alerts.send(`Exness Trade Executed (${bot.name})`, msg);
            this.emit('trade', trade);
          }

          this.db.updateBot(bot.id, { state: stateUpdated });
        } catch (err) {
          this.db.addLog('error', `bot:${bot.name}`, `Tick error: ${err.message}`);
        }
      }

      // Record equity snapshot every 30s
      if (Date.now() - this.lastSnapshotTs >= 30_000) {
        const snap = await this.getPortfolioSummary();
        this.db.insertEquitySnapshot({
          totalEquity: snap.totalEquity,
          cashUsdt: snap.cashUsdt,
          positionsValue: snap.positionsValue,
          unrealizedPnl: snap.unrealizedPnl,
          realizedPnl: snap.realizedPnl,
        });
        this.lastSnapshotTs = Date.now();
      }

      this.emit('tick', { ts: Date.now() });
    } finally {
      this.isTicking = false;
    }
  }

  async emergencyKillSwitch({ flattenPositions = false } = {}) {
    this.riskManager.updateLimits({ killSwitch: true });
    const bots = this.db.listBots();
    for (const bot of bots) {
      if (bot.status === 'running') {
        this.db.updateBot(bot.id, { status: 'stopped' });
      }
    }

    const flattened = [];
    if (flattenPositions) {
      for (const pos of this.db.listPositions()) {
        try {
          const price = await this.marketData.getPrice(pos.symbol);
          const trade = await this.broker.executeMarketOrder({
            botId: pos.botId,
            symbol: pos.symbol,
            side: 'SELL',
            price,
            quantity: pos.quantity,
            reason: 'Emergency Kill Switch flatten',
          });
          flattened.push(trade);
        } catch (err) {
          this.db.addLog('error', 'risk', `Flatten failed for ${pos.symbol}: ${err.message}`);
        }
      }
    }

    this.db.addLog('warn', 'risk', `Emergency Kill Switch triggered (flatten=${flattenPositions})`);
    await this.alerts.send('EMERGENCY KILL SWITCH', `All bots halted. Flattened positions: ${flattened.length}`);
    this.emit('update', { type: 'kill_switch', flattenPositions, flattenedCount: flattened.length });
    return { killSwitch: true, flattened };
  }
}
