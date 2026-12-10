import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { ROOT_DIR } from '../config.js';

const execFileAsync = promisify(execFile);
const CACHE_DIR = path.join(ROOT_DIR, 'data', 'market_cache');
const WEB_SEARCH_SCRIPT = path.join(ROOT_DIR, 'scripts', 'web_search_crypto.py');

export const SUPPORTED_SYMBOLS = [
  'XAUUSDm',
  'BTCUSDm',
  'ETHUSDm',
  'EURUSDm',
  'GBPUSDm',
  'USDJPYm',
  'USTECm',
  'US30m',
  'USOILm',
  'XAGUSDm',
];
export const SUPPORTED_TIMEFRAMES = ['1m', '5m', '15m', '1h'];

/**
 * 100% Exness MetaTrader 5 Multi-Asset Market Data Client
 * Trades & streams EVERY symbol available in your Exness MT5 Market Watch
 * (Gold, Forex, Crypto, Indices, Oil, Silver, Stocks).
 */
export class MarketDataClient {
  constructor({ exchange = 'exness_mt5', tradingMode = 'exness_demo', exnessBridge = null } = {}) {
    this.exchange = exchange;
    this.tradingMode = tradingMode;
    this.exnessBridge = exnessBridge;
    this.lastKnownPrices = new Map();
  }

  getSymbols() {
    return this.exnessBridge ? this.exnessBridge.getSymbols() : SUPPORTED_SYMBOLS;
  }

  getLastKnownPrice(symbol) {
    const live = this.exnessBridge?.getPrice(symbol);
    if (live !== null && live !== undefined) {
      this.lastKnownPrices.set(symbol.toUpperCase(), live);
      return live;
    }
    return this.lastKnownPrices.get(symbol.toUpperCase()) ?? null;
  }

  async getPrice(symbol) {
    if (!this.exnessBridge || !this.exnessBridge.isConnected()) {
      throw new Error('Exness MT5 not connected — attach ExnessGoldBridge EA to any chart in MetaTrader 5 EXNESS');
    }
    const price = this.exnessBridge.getPrice(symbol);
    if (!Number.isFinite(price) || price <= 0) {
      throw new Error(`No live Exness MT5 quote yet for ${symbol}`);
    }
    this.lastKnownPrices.set(symbol.toUpperCase(), price);
    return price;
  }

  async getTickers() {
    if (!this.exnessBridge || !this.exnessBridge.isConnected()) {
      return {};
    }
    const all = this.exnessBridge.getAllTickers();
    for (const [sym, t] of Object.entries(all)) {
      this.lastKnownPrices.set(sym.toUpperCase(), t.price);
    }
    return all;
  }

  async getCandles(symbol, timeframe = '1m', limit = 120) {
    if (!this.exnessBridge || !this.exnessBridge.isConnected()) {
      throw new Error('Exness MT5 not connected — attach ExnessGoldBridge EA to any chart in MetaTrader 5 EXNESS');
    }
    const candles = this.exnessBridge.getCandles(symbol, limit);
    if (!candles || !candles.length) {
      throw new Error(`Waiting for Exness MT5 ${timeframe} candles for ${symbol}`);
    }
    this.lastKnownPrices.set(symbol.toUpperCase(), candles[candles.length - 1].close);
    return candles;
  }

  async getMarketIntelligence() {
    try {
      const f = path.join(CACHE_DIR, 'intelligence.json');
      if (fs.existsSync(f)) return JSON.parse(fs.readFileSync(f, 'utf8'));
    } catch {
      // ignore
    }
    return { news: [], fearAndGreed: null, global: null };
  }

  async searchCryptoWeb(query = 'XAUUSD Gold', limit = 8) {
    const { stdout } = await execFileAsync(
      'python',
      [WEB_SEARCH_SCRIPT, String(query), '--limit', String(limit)],
      { cwd: ROOT_DIR, timeout: 20_000, maxBuffer: 2 * 1024 * 1024 }
    );
    return JSON.parse(stdout.trim());
  }
}
