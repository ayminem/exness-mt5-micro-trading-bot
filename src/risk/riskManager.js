/**
 * Risk Manager
 * Enforces global kill switch, max daily drawdown circuit breaker,
 * max portfolio exposure %, and per-bot capital allocation limits.
 */
export class RiskManager {
  constructor(db, envConfig) {
    this.db = db;
    this.envConfig = envConfig;
  }

  getLimits() {
    return {
      killSwitch: Boolean(this.db.getSetting('killSwitch', false)),
      maxDailyDrawdownPct: Number(this.db.getSetting('maxDailyDrawdownPct', this.envConfig.maxDailyDrawdownPct)),
      maxTotalExposurePct: Number(this.db.getSetting('maxTotalExposurePct', this.envConfig.maxTotalExposurePct)),
      maxCapitalPerBotPct: Number(this.db.getSetting('maxCapitalPerBotPct', this.envConfig.maxCapitalPerBotPct)),
    };
  }

  updateLimits(patch) {
    if (patch.killSwitch !== undefined) this.db.setSetting('killSwitch', Boolean(patch.killSwitch));
    if (patch.maxDailyDrawdownPct !== undefined) this.db.setSetting('maxDailyDrawdownPct', Number(patch.maxDailyDrawdownPct));
    if (patch.maxTotalExposurePct !== undefined) this.db.setSetting('maxTotalExposurePct', Number(patch.maxTotalExposurePct));
    if (patch.maxCapitalPerBotPct !== undefined) this.db.setSetting('maxCapitalPerBotPct', Number(patch.maxCapitalPerBotPct));
    return this.getLimits();
  }

  checkDailyDrawdown(currentEquity) {
    const today = new Date().toISOString().slice(0, 10);
    const savedDate = this.db.getSetting('dayStartDate', null);
    let dayStartEquity = Number(this.db.getSetting('dayStartEquity', 0));

    if (savedDate !== today || dayStartEquity <= 0) {
      dayStartEquity = currentEquity;
      this.db.setSetting('dayStartDate', today);
      this.db.setSetting('dayStartEquity', currentEquity);
    }

    const drawdownPct = dayStartEquity > 0 ? ((dayStartEquity - currentEquity) / dayStartEquity) * 100 : 0;
    const limits = this.getLimits();
    if (limits.maxDailyDrawdownPct > 0 && drawdownPct >= limits.maxDailyDrawdownPct) {
      return {
        breached: true,
        drawdownPct,
        reason: `Daily drawdown ${drawdownPct.toFixed(2)}% exceeded limit ${limits.maxDailyDrawdownPct}%`,
      };
    }
    return { breached: false, drawdownPct };
  }

  validateOrder({ side, quoteQty, bot, portfolio }) {
    const limits = this.getLimits();

    if (limits.killSwitch) {
      return { allowed: false, reason: 'Global kill switch is active' };
    }

    // Always allow SELL / CLOSE orders to reduce exposure / exit risk
    if (side === 'SELL' || side === 'CLOSE') {
      return { allowed: true };
    }

    const dd = this.checkDailyDrawdown(portfolio.totalEquity);
    if (dd.breached) {
      this.db.setSetting('killSwitch', true);
      return { allowed: false, reason: `${dd.reason} — kill switch engaged` };
    }

    if (portfolio.exnessConnected) {
      // Exness MT5 leveraged account: validate free margin > 0
      const freeMargin = Number(portfolio.exnessAccount?.freeMargin ?? portfolio.cashUsdt ?? 0);
      if (freeMargin <= 0) {
        return { allowed: false, reason: `Insufficient Exness free margin ($${freeMargin.toFixed(2)})` };
      }
      return { allowed: true };
    }

    if (quoteQty < 1) {
      return { allowed: false, reason: 'Order notional below minimum ($1)' };
    }

    if (quoteQty > portfolio.cashUsdt) {
      return { allowed: false, reason: `Insufficient USDT balance ($${portfolio.cashUsdt.toFixed(2)})` };
    }

    const projectedExposure = portfolio.positionsValue + quoteQty;
    const exposurePct = portfolio.totalEquity > 0 ? (projectedExposure / portfolio.totalEquity) * 100 : 100;
    if (exposurePct > limits.maxTotalExposurePct) {
      return {
        allowed: false,
        reason: `Exposure ${exposurePct.toFixed(1)}% exceeds max ${limits.maxTotalExposurePct}%`,
      };
    }

    const pos = this.db.getPosition(bot.id);
    const effectiveAllocation = Math.max(bot.allocatedUsdt, bot.allocatedUsdt + Math.max(0, bot.realizedPnl || 0));
    if (pos.costBasis + quoteQty > effectiveAllocation * 1.02) {
      return {
        allowed: false,
        reason: `Bot allocation limit ($${effectiveAllocation.toFixed(2)}) exceeded`,
      };
    }

    return { allowed: true };
  }
}
