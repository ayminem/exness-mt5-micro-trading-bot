import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';

const DEFAULT_COMMON_DIR = path.join(
  process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'),
  'MetaQuotes',
  'Terminal',
  'Common',
  'Files',
  'exness_gold'
);

/**
 * 100% Exness MetaTrader 5 Multi-Asset Bridge (FILE_COMMON IPC)
 * Streams live Bid/Ask ticks, M1 candles, account equity/balance, and open positions
 * for ALL Exness MT5 Market Watch symbols (Gold, Forex, Crypto, Indices, Oil, Silver, etc.)
 * and executes BUY / SELL / CLOSE orders on ANY symbol in milliseconds.
 */
export class ExnessMT5Bridge extends EventEmitter {
  constructor({ bridgeDir = process.env.EXNESS_BRIDGE_DIR || DEFAULT_COMMON_DIR, autoPoll = true } = {}) {
    super();
    this.bridgeDir = bridgeDir;
    this.stateFile = path.join(bridgeDir, 'state.json');
    this.cmdFile = path.join(bridgeDir, 'command.json');
    this.cmdTmpFile = path.join(bridgeDir, 'command.tmp');
    this.fillFile = path.join(bridgeDir, 'fill.json');

    this.lastHeartbeatAt = 0;
    this.lastFileMtimeMs = 0;
    this.account = null;
    this.tickers = new Map(); // exact upper symbol -> ticker obj
    this.candles = new Map(); // exact upper symbol -> candles[]
    this.positions = [];
    this.inflightOrders = new Map();
    this.pendingQueue = [];
    this.pollTimer = null;

    fs.mkdirSync(this.bridgeDir, { recursive: true });
    if (autoPoll) this.startPolling();
  }

  startPolling(intervalMs = 150) {
    if (this.pollTimer) return;
    this._pollFiles();
    this.pollTimer = setInterval(() => this._pollFiles(), intervalMs);
  }

  stopPolling() {
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
  }

  _pollFiles() {
    try {
      if (fs.existsSync(this.stateFile)) {
        const stat = fs.statSync(this.stateFile);
        if (stat.mtimeMs !== this.lastFileMtimeMs && Date.now() - stat.mtimeMs < 30_000) {
          const raw = fs.readFileSync(this.stateFile, 'utf8');
          if (raw && raw.trim().startsWith('{')) {
            const data = JSON.parse(raw);
            this.lastFileMtimeMs = stat.mtimeMs;
            this._ingestState(data, stat.mtimeMs);
          }
        }
      }
    } catch {
      // Transient atomic rename race
    }

    try {
      if (fs.existsSync(this.fillFile)) {
        const raw = fs.readFileSync(this.fillFile, 'utf8');
        if (raw && raw.trim().startsWith('{')) {
          const fill = JSON.parse(raw);
          try {
            fs.unlinkSync(this.fillFile);
          } catch {
            // ignore
          }
          this.handleFill(fill);
        }
      }
    } catch {
      // ignore
    }
  }

  _recordTicker(symKey, rawT, observedAt) {
    const price = Number(rawT.price || rawT.bid || rawT.ask || 0);
    if (!Number.isFinite(price) || price <= 0) return;
    const key = symKey.toUpperCase();
    const prev = this.tickers.get(key);
    const openRef = prev?.openRef || price;
    this.tickers.set(key, {
      symbol: rawT.symbol || symKey,
      mt5Symbol: rawT.mt5Symbol || symKey,
      bid: Number(rawT.bid || price),
      ask: Number(rawT.ask || price),
      price,
      spreadPoints: Number(rawT.spreadPoints || 0),
      point: Number(rawT.point || 0.01),
      openRef,
      changePct24h: openRef > 0 ? Number((((price - openRef) / openRef) * 100).toFixed(3)) : 0,
      high24h: Math.max(prev?.high24h || price, price),
      low24h: Math.min(prev?.low24h || price, price),
      volume24h: 0,
      source: 'exness_mt5',
      updatedAt: observedAt,
    });
  }

  _recordCandles(symKey, rows) {
    if (!Array.isArray(rows) || !rows.length) return;
    const key = symKey.toUpperCase();
    const parsed = rows.map((r) => ({
      time: Number(r[0]),
      open: Number(r[1]),
      high: Number(r[2]),
      low: Number(r[3]),
      close: Number(r[4]),
      volume: Number(r[5] || 0),
      closeTime: Number(r[0]) + 60_000,
    }));
    this.candles.set(key, parsed);

    const t = this.tickers.get(key);
    if (t && parsed.length > 1) {
      const firstOpen = parsed[0].open;
      t.openRef = firstOpen;
      t.changePct24h = firstOpen > 0 ? Number((((t.price - firstOpen) / firstOpen) * 100).toFixed(3)) : 0;
      t.high24h = Math.max(...parsed.map((c) => c.high), t.price);
      t.low24h = Math.min(...parsed.map((c) => c.low), t.price);
    }
  }

  _ingestState(data, observedAt = Date.now()) {
    this.lastHeartbeatAt = observedAt;

    if (data.account) {
      this.account = { ...data.account, updatedAt: observedAt };
    }

    // v3 multi-symbol tickers map
    if (data.tickers && typeof data.tickers === 'object') {
      for (const [sym, t] of Object.entries(data.tickers)) {
        this._recordTicker(sym, t, observedAt);
      }
    }

    // Backwards-compatible v2 single tick
    if (data.tick && Number(data.tick.price) > 0) {
      this._recordTicker(data.tick.mt5Symbol || data.tick.symbol || 'XAUUSD', data.tick, observedAt);
    }

    // v3 multi-symbol candles map
    if (data.candlesMap && typeof data.candlesMap === 'object') {
      for (const [sym, rows] of Object.entries(data.candlesMap)) {
        this._recordCandles(sym, rows);
      }
    }

    // Backwards-compatible v2 single candles array
    if (Array.isArray(data.candles) && data.candles.length > 0) {
      this._recordCandles(data.tick?.mt5Symbol || 'XAUUSD', data.candles);
    }

    if (Array.isArray(data.positions)) {
      this.positions = data.positions;
    }

    this.emit('heartbeat', this.getStatus());
  }

  _resolveKey(symbol) {
    if (!symbol) return null;
    const upper = symbol.toUpperCase();
    if (this.tickers.has(upper)) return upper;
    for (const suffix of ['M', 'C', 'Z', 'R']) {
      if (this.tickers.has(upper + suffix)) return upper + suffix;
    }
    const stripped = upper.replace(/[MCZR]$/, '');
    if (this.tickers.has(stripped)) return stripped;
    for (const suffix of ['M', 'C', 'Z', 'R']) {
      if (this.tickers.has(stripped + suffix)) return stripped + suffix;
    }
    // Match BTCUSDT -> BTCUSDM
    if (upper.endsWith('USDT')) {
      const usd = upper.slice(0, -1);
      if (this.tickers.has(usd)) return usd;
      if (this.tickers.has(usd + 'M')) return usd + 'M';
    }
    return null;
  }

  isConnected(maxAgeMs = 10_000) {
    return this.lastHeartbeatAt > 0 && Date.now() - this.lastHeartbeatAt <= maxAgeMs;
  }

  getSymbols() {
    if (!this.tickers.size) return ['XAUUSDm', 'BTCUSDm', 'ETHUSDm', 'EURUSDm', 'GBPUSDm', 'USDJPYm', 'USTECm', 'US30m'];
    return Array.from(this.tickers.values()).map((t) => t.mt5Symbol);
  }

  getStatus() {
    const symbols = this.getSymbols();
    const firstTick = this.tickers.size ? this.tickers.values().next().value : null;
    return {
      connected: this.isConnected(),
      transport: 'MT5 FILE_COMMON IPC',
      bridgeDir: this.bridgeDir,
      lastHeartbeatAt: this.lastHeartbeatAt,
      account: this.account,
      tick: firstTick,
      symbols,
      symbolCount: this.tickers.size,
      openPositions: this.positions.length,
      positions: this.positions,
      candleSymbols: Array.from(this.candles.keys()),
    };
  }

  getPrice(symbol) {
    if (!this.isConnected()) return null;
    const key = this._resolveKey(symbol);
    if (!key) return null;
    const t = this.tickers.get(key);
    return t && Number.isFinite(t.price) && t.price > 0 ? t.price : null;
  }

  getTicker(symbol) {
    if (!this.isConnected()) return null;
    const key = this._resolveKey(symbol);
    return key ? this.tickers.get(key) : null;
  }

  getAllTickers() {
    if (!this.isConnected()) return {};
    const out = {};
    for (const t of this.tickers.values()) {
      out[t.mt5Symbol] = t;
    }
    return out;
  }

  getCandles(symbol, limit = 120) {
    if (!this.isConnected()) return null;
    const key = this._resolveKey(symbol);
    if (!key) return null;
    const list = this.candles.get(key);
    if (!list || !list.length) return null;
    return list.slice(-limit);
  }

  handleHeartbeat(payload = {}) {
    this._ingestState(payload, Date.now());
    if (this.pendingQueue.length > 0) return this.pendingQueue.shift();
    return { ok: true };
  }

  handleFill(payload = {}) {
    const { orderId } = payload;
    const inflight = this.inflightOrders.get(orderId);
    if (!inflight) return { ok: true, matched: false };

    clearTimeout(inflight.timer);
    this.inflightOrders.delete(orderId);

    if (payload.ok) {
      inflight.resolve(payload);
    } else {
      inflight.reject(new Error(payload.error || 'Exness MT5 order rejected'));
    }
    this.emit('fill', payload);
    return { ok: true, matched: true };
  }

  executeOrder({ symbol, side, lots = 0.01, reason = '', timeoutMs = 10_000 }) {
    if (!this.isConnected()) {
      return Promise.reject(
        new Error('Exness MT5 is not connected. Attach ExnessGoldBridge EA to any chart in MetaTrader 5 EXNESS.')
      );
    }
    const resolvedKey = this._resolveKey(symbol);
    const mt5Sym = resolvedKey ? this.tickers.get(resolvedKey)?.mt5Symbol : symbol;
    const orderId = `exn_${crypto.randomUUID().slice(0, 12)}`;
    const cmd = {
      orderId,
      symbol: mt5Sym,
      side: side.toUpperCase(),
      lots: Number(lots || 0.01),
      reason: String(reason || '').slice(0, 36),
    };

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.inflightOrders.delete(orderId);
        reject(new Error(`Exness MT5 order ${orderId} timed out waiting for terminal fill`));
      }, timeoutMs);

      this.inflightOrders.set(orderId, { resolve, reject, timer });

      try {
        fs.writeFileSync(this.cmdTmpFile, JSON.stringify(cmd), 'utf8');
        fs.renameSync(this.cmdTmpFile, this.cmdFile);
      } catch (err) {
        clearTimeout(timer);
        this.inflightOrders.delete(orderId);
        reject(new Error(`Failed to write MT5 command file: ${err.message}`));
      }
    });
  }
}
