import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export class TradingDB {
  constructor(dbPath = ':memory:') {
    if (dbPath !== ':memory:') {
      fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    }
    this.db = new DatabaseSync(dbPath);
    this.db.exec('PRAGMA journal_mode = WAL;');
    this.db.exec('PRAGMA foreign_keys = ON;');
    this.initSchema();
  }

  initSchema() {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS settings (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS balances (
        asset TEXT PRIMARY KEY,
        free REAL NOT NULL DEFAULT 0,
        locked REAL NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS bots (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        type TEXT NOT NULL,
        symbol TEXT NOT NULL,
        timeframe TEXT NOT NULL DEFAULT '1m',
        status TEXT NOT NULL DEFAULT 'stopped',
        allocated_usdt REAL NOT NULL DEFAULT 1000,
        config_json TEXT NOT NULL,
        state_json TEXT NOT NULL DEFAULT '{}',
        realized_pnl REAL NOT NULL DEFAULT 0,
        total_trades INTEGER NOT NULL DEFAULT 0,
        winning_trades INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS positions (
        bot_id TEXT PRIMARY KEY,
        symbol TEXT NOT NULL,
        quantity REAL NOT NULL DEFAULT 0,
        avg_entry_price REAL NOT NULL DEFAULT 0,
        cost_basis REAL NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL,
        FOREIGN KEY (bot_id) REFERENCES bots(id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS orders (
        id TEXT PRIMARY KEY,
        bot_id TEXT,
        symbol TEXT NOT NULL,
        side TEXT NOT NULL,
        type TEXT NOT NULL,
        price REAL NOT NULL,
        quantity REAL NOT NULL,
        filled_quantity REAL NOT NULL DEFAULT 0,
        fee REAL NOT NULL DEFAULT 0,
        status TEXT NOT NULL,
        reason TEXT DEFAULT '',
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS trades (
        id TEXT PRIMARY KEY,
        order_id TEXT NOT NULL,
        bot_id TEXT,
        symbol TEXT NOT NULL,
        side TEXT NOT NULL,
        price REAL NOT NULL,
        quantity REAL NOT NULL,
        quote_qty REAL NOT NULL,
        fee REAL NOT NULL DEFAULT 0,
        realized_pnl REAL NOT NULL DEFAULT 0,
        reason TEXT DEFAULT '',
        timestamp INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS equity_snapshots (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        total_equity REAL NOT NULL,
        cash_usdt REAL NOT NULL,
        positions_value REAL NOT NULL,
        unrealized_pnl REAL NOT NULL,
        realized_pnl REAL NOT NULL,
        timestamp INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS logs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        level TEXT NOT NULL,
        source TEXT NOT NULL,
        message TEXT NOT NULL,
        meta_json TEXT DEFAULT '{}',
        timestamp INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_trades_bot ON trades(bot_id);
      CREATE INDEX IF NOT EXISTS idx_trades_ts ON trades(timestamp DESC);
      CREATE INDEX IF NOT EXISTS idx_orders_bot ON orders(bot_id);
      CREATE INDEX IF NOT EXISTS idx_logs_ts ON logs(timestamp DESC);
      CREATE INDEX IF NOT EXISTS idx_equity_ts ON equity_snapshots(timestamp DESC);
    `);
  }

  // --- Settings ---
  getSetting(key, fallback = null) {
    const row = this.db.prepare('SELECT value FROM settings WHERE key = ?').get(key);
    if (!row) return fallback;
    try {
      return JSON.parse(row.value);
    } catch {
      return row.value;
    }
  }

  setSetting(key, value) {
    const now = Date.now();
    this.db.prepare(`
      INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
    `).run(key, JSON.stringify(value), now);
  }

  getAllSettings() {
    const rows = this.db.prepare('SELECT key, value FROM settings').all();
    const out = {};
    for (const r of rows) {
      try { out[r.key] = JSON.parse(r.value); } catch { out[r.key] = r.value; }
    }
    return out;
  }

  // --- Balances ---
  getBalance(asset) {
    const row = this.db.prepare('SELECT * FROM balances WHERE asset = ?').get(asset);
    return row ? { asset: row.asset, free: row.free, locked: row.locked, updatedAt: row.updated_at } : { asset, free: 0, locked: 0, updatedAt: 0 };
  }

  getAllBalances() {
    return this.db.prepare('SELECT * FROM balances WHERE free > 0 OR locked > 0 OR asset = ? ORDER BY asset').all('USDT');
  }

  setBalance(asset, free, locked = 0) {
    const now = Date.now();
    this.db.prepare(`
      INSERT INTO balances (asset, free, locked, updated_at) VALUES (?, ?, ?, ?)
      ON CONFLICT(asset) DO UPDATE SET free = excluded.free, locked = excluded.locked, updated_at = excluded.updated_at
    `).run(asset, Math.max(0, free), Math.max(0, locked), now);
  }

  resetPaperAccount(initialUsdt) {
    this.db.exec('DELETE FROM balances; DELETE FROM positions; DELETE FROM orders; DELETE FROM trades; DELETE FROM equity_snapshots;');
    this.db.prepare("UPDATE bots SET status = 'stopped', state_json = '{}', realized_pnl = 0, total_trades = 0, winning_trades = 0, updated_at = ?").run(Date.now());
    this.setBalance('USDT', initialUsdt, 0);
    this.setSetting('dayStartEquity', initialUsdt);
    this.setSetting('dayStartDate', new Date().toISOString().slice(0, 10));
    this.setSetting('killSwitch', false);
  }

  // --- Bots ---
  createBot(bot) {
    const now = Date.now();
    this.db.prepare(`
      INSERT INTO bots (id, name, type, symbol, timeframe, status, allocated_usdt, config_json, state_json, realized_pnl, total_trades, winning_trades, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, 0, ?, ?)
    `).run(
      bot.id,
      bot.name,
      bot.type,
      bot.symbol.toUpperCase(),
      bot.timeframe || '1m',
      bot.status || 'stopped',
      bot.allocatedUsdt,
      JSON.stringify(bot.config || {}),
      JSON.stringify(bot.state || {}),
      now,
      now
    );
    return this.getBot(bot.id);
  }

  _mapBot(row) {
    if (!row) return null;
    return {
      id: row.id,
      name: row.name,
      type: row.type,
      symbol: row.symbol,
      timeframe: row.timeframe,
      status: row.status,
      allocatedUsdt: row.allocated_usdt,
      config: JSON.parse(row.config_json || '{}'),
      state: JSON.parse(row.state_json || '{}'),
      realizedPnl: row.realized_pnl,
      totalTrades: row.total_trades,
      winningTrades: row.winning_trades,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  getBot(id) {
    return this._mapBot(this.db.prepare('SELECT * FROM bots WHERE id = ?').get(id));
  }

  listBots() {
    return this.db.prepare('SELECT * FROM bots ORDER BY created_at DESC').all().map((r) => this._mapBot(r));
  }

  updateBot(id, patch) {
    const current = this.getBot(id);
    if (!current) return null;
    const next = {
      name: patch.name ?? current.name,
      symbol: (patch.symbol ?? current.symbol).toUpperCase(),
      timeframe: patch.timeframe ?? current.timeframe,
      status: patch.status ?? current.status,
      allocatedUsdt: patch.allocatedUsdt ?? current.allocatedUsdt,
      config: patch.config !== undefined ? patch.config : current.config,
      state: patch.state !== undefined ? patch.state : current.state,
      realizedPnl: patch.realizedPnl ?? current.realizedPnl,
      totalTrades: patch.totalTrades ?? current.totalTrades,
      winningTrades: patch.winningTrades ?? current.winningTrades,
    };
    this.db.prepare(`
      UPDATE bots SET name = ?, symbol = ?, timeframe = ?, status = ?, allocated_usdt = ?, config_json = ?, state_json = ?, realized_pnl = ?, total_trades = ?, winning_trades = ?, updated_at = ?
      WHERE id = ?
    `).run(
      next.name, next.symbol, next.timeframe, next.status, next.allocatedUsdt,
      JSON.stringify(next.config), JSON.stringify(next.state),
      next.realizedPnl, next.totalTrades, next.winningTrades, Date.now(), id
    );
    return this.getBot(id);
  }

  deleteBot(id) {
    this.db.prepare('DELETE FROM positions WHERE bot_id = ?').run(id);
    this.db.prepare('DELETE FROM bots WHERE id = ?').run(id);
  }

  // --- Positions ---
  getPosition(botId) {
    const row = this.db.prepare('SELECT * FROM positions WHERE bot_id = ?').get(botId);
    if (!row) return { botId, symbol: '', quantity: 0, avgEntryPrice: 0, costBasis: 0, updatedAt: 0 };
    return {
      botId: row.bot_id,
      symbol: row.symbol,
      quantity: row.quantity,
      avgEntryPrice: row.avg_entry_price,
      costBasis: row.cost_basis,
      updatedAt: row.updated_at,
    };
  }

  listPositions() {
    return this.db.prepare('SELECT * FROM positions WHERE quantity > 1e-12 ORDER BY updated_at DESC').all().map((row) => ({
      botId: row.bot_id,
      symbol: row.symbol,
      quantity: row.quantity,
      avgEntryPrice: row.avg_entry_price,
      costBasis: row.cost_basis,
      updatedAt: row.updated_at,
    }));
  }

  upsertPosition(botId, symbol, quantity, avgEntryPrice, costBasis) {
    const now = Date.now();
    if (quantity <= 1e-12) {
      this.db.prepare('DELETE FROM positions WHERE bot_id = ?').run(botId);
      return;
    }
    this.db.prepare(`
      INSERT INTO positions (bot_id, symbol, quantity, avg_entry_price, cost_basis, updated_at)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(bot_id) DO UPDATE SET
        symbol = excluded.symbol,
        quantity = excluded.quantity,
        avg_entry_price = excluded.avg_entry_price,
        cost_basis = excluded.cost_basis,
        updated_at = excluded.updated_at
    `).run(botId, symbol, quantity, avgEntryPrice, costBasis, now);
  }

  // --- Orders & Trades ---
  insertOrder(order) {
    const now = Date.now();
    this.db.prepare(`
      INSERT INTO orders (id, bot_id, symbol, side, type, price, quantity, filled_quantity, fee, status, reason, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      order.id, order.botId || null, order.symbol, order.side, order.type,
      order.price, order.quantity, order.filledQuantity || 0, order.fee || 0,
      order.status, order.reason || '', order.createdAt || now, now
    );
  }

  listOrders(limit = 100) {
    return this.db.prepare('SELECT * FROM orders ORDER BY created_at DESC LIMIT ?').all(limit);
  }

  insertTrade(trade) {
    this.db.prepare(`
      INSERT INTO trades (id, order_id, bot_id, symbol, side, price, quantity, quote_qty, fee, realized_pnl, reason, timestamp)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      trade.id, trade.orderId, trade.botId || null, trade.symbol, trade.side,
      trade.price, trade.quantity, trade.quoteQty, trade.fee || 0,
      trade.realizedPnl || 0, trade.reason || '', trade.timestamp || Date.now()
    );
  }

  listTrades(limit = 100, botId = null) {
    if (botId) {
      return this.db.prepare('SELECT * FROM trades WHERE bot_id = ? ORDER BY timestamp DESC LIMIT ?').all(botId, limit);
    }
    return this.db.prepare('SELECT * FROM trades ORDER BY timestamp DESC LIMIT ?').all(limit);
  }

  // --- Equity Snapshots ---
  insertEquitySnapshot(snap) {
    this.db.prepare(`
      INSERT INTO equity_snapshots (total_equity, cash_usdt, positions_value, unrealized_pnl, realized_pnl, timestamp)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(snap.totalEquity, snap.cashUsdt, snap.positionsValue, snap.unrealizedPnl, snap.realizedPnl, snap.timestamp || Date.now());
  }

  listEquitySnapshots(limit = 200) {
    return this.db.prepare('SELECT * FROM equity_snapshots ORDER BY timestamp DESC LIMIT ?').all(limit).reverse();
  }

  // --- Logs ---
  addLog(level, source, message, meta = {}) {
    this.db.prepare(`
      INSERT INTO logs (level, source, message, meta_json, timestamp)
      VALUES (?, ?, ?, ?, ?)
    `).run(level, source, message, JSON.stringify(meta), Date.now());
    // Keep table bounded to 2000 rows
    this.db.exec('DELETE FROM logs WHERE id NOT IN (SELECT id FROM logs ORDER BY id DESC LIMIT 2000)');
  }

  listLogs(limit = 100) {
    return this.db.prepare('SELECT * FROM logs ORDER BY timestamp DESC LIMIT ?').all(limit).map((r) => ({
      id: r.id,
      level: r.level,
      source: r.source,
      message: r.message,
      meta: JSON.parse(r.meta_json || '{}'),
      timestamp: r.timestamp,
    }));
  }

  close() {
    this.db.close();
  }
}
