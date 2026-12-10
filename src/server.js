import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { ROOT_DIR } from './config.js';
import { SUPPORTED_SYMBOLS, SUPPORTED_TIMEFRAMES } from './exchange/marketData.js';
import { listStrategyMetadata, getStrategy } from './strategies/index.js';
import { runBacktest } from './backtest/backtester.js';

const PUBLIC_DIR = path.join(ROOT_DIR, 'public');

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
};

function sendJson(res, status, data) {
  const payload = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': '*',
    'Cache-Control': 'no-store',
  });
  res.end(payload);
}

async function readBody(req) {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', (chunk) => {
      raw += chunk;
      if (raw.length > 1_000_000) {
        reject(new Error('Payload too large'));
        req.destroy();
      }
    });
    req.on('end', () => {
      if (!raw.trim()) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(new Error('Invalid JSON body'));
      }
    });
    req.on('error', reject);
  });
}

export function createServer({ db, marketData, broker, riskManager, engine, envConfig, exnessBridge = null }) {
  const sseClients = new Set();

  const broadcast = (event, data) => {
    const msg = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const res of sseClients) {
      try {
        res.write(msg);
      } catch {
        sseClients.delete(res);
      }
    }
  };

  engine.on('tick', (payload) => broadcast('tick', payload));
  engine.on('trade', (trade) => broadcast('trade', trade));
  engine.on('update', (payload) => broadcast('update', payload));

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
      const pathname = url.pathname;
      const method = req.method.toUpperCase();

      if (method === 'OPTIONS') {
        res.writeHead(204, {
          'Access-Control-Allow-Origin': '*',
          'Access-Control-Allow-Methods': 'GET,POST,PATCH,DELETE,OPTIONS',
          'Access-Control-Allow-Headers': 'Content-Type',
        });
        return res.end();
      }

      // --- Server-Sent Events Stream ---
      if (method === 'GET' && pathname === '/api/stream') {
        res.writeHead(200, {
          'Content-Type': 'text/event-stream',
          'Cache-Control': 'no-cache',
          Connection: 'keep-alive',
          'Access-Control-Allow-Origin': '*',
        });
        res.write(`event: connected\ndata: ${JSON.stringify({ ok: true, ts: Date.now() })}\n\n`);
        sseClients.add(res);
        req.on('close', () => sseClients.delete(res));
        return;
      }

      // --- Health & Metadata ---
      if (method === 'GET' && pathname === '/api/health') {
        return sendJson(res, 200, {
          ok: true,
          mode: broker.getTradingMode(),
          exchange: 'exness_mt5',
          exness: exnessBridge ? exnessBridge.getStatus() : { connected: false },
          uptimeSec: Math.floor(process.uptime()),
          symbols: marketData.getSymbols(),
          timeframes: SUPPORTED_TIMEFRAMES,
        });
      }

      // --- Exness MT5 Bridge Endpoints ---
      if (method === 'GET' && pathname === '/api/exness/status') {
        return sendJson(res, 200, exnessBridge ? exnessBridge.getStatus() : { connected: false });
      }

      if (method === 'POST' && pathname === '/api/exness/heartbeat') {
        if (!exnessBridge) return sendJson(res, 503, { error: 'Exness bridge unavailable' });
        const body = await readBody(req);
        const nextCmd = exnessBridge.handleHeartbeat(body);
        return sendJson(res, 200, nextCmd);
      }

      if (method === 'POST' && pathname === '/api/exness/fill') {
        if (!exnessBridge) return sendJson(res, 503, { error: 'Exness bridge unavailable' });
        const body = await readBody(req);
        const ack = exnessBridge.handleFill(body);
        if (body.ok) {
          db.addLog('info', 'exness', `Exness MT5 filled ${body.mt5Symbol} @ ${body.execPrice} (${body.lots} lots, ticket #${body.ticket})`);
        } else {
          db.addLog('error', 'exness', `Exness MT5 order failed: ${body.error}`);
        }
        broadcast('update', { type: 'exness_fill', fill: body });
        return sendJson(res, 200, ack);
      }

      if (method === 'GET' && pathname === '/api/strategies') {
        return sendJson(res, 200, { strategies: listStrategyMetadata() });
      }

      // --- Market Data ---
      if (method === 'GET' && pathname === '/api/tickers') {
        const tickers = await marketData.getTickers();
        return sendJson(res, 200, { tickers });
      }

      if (method === 'GET' && pathname === '/api/candles') {
        const symbol = (url.searchParams.get('symbol') || 'XAUUSD').toUpperCase();
        const timeframe = url.searchParams.get('timeframe') || '1m';
        const limit = Number(url.searchParams.get('limit') || 120);
        const candles = await marketData.getCandles(symbol, timeframe, limit);
        return sendJson(res, 200, { symbol, timeframe, candles });
      }

      if (method === 'GET' && pathname === '/api/market/intelligence') {
        const forceRefresh = url.searchParams.get('refresh') === '1';
        const intel = await marketData.getMarketIntelligence({ forceRefresh });
        return sendJson(res, 200, intel);
      }

      if (method === 'POST' && pathname === '/api/market/scrape') {
        const body = await readBody(req);
        const result = await marketData.runPythonScraper({
          mode: body.mode || 'all',
          symbols: body.symbols,
          timeframes: body.timeframes,
          limit: body.limit,
        });
        db.addLog('info', 'scraper', `Python scraper refreshed real market data (${result.tickersCount} tickers, ${result.newsCount} news)`);
        broadcast('update', { type: 'market_scraped', result });
        return sendJson(res, 200, result);
      }

      if (method === 'GET' && pathname === '/api/market/search') {
        const query = url.searchParams.get('q') || 'BTCUSDT';
        const limit = Math.min(Math.max(Number(url.searchParams.get('limit') || 8), 1), 20);
        const data = await marketData.searchCryptoWeb(query, limit);
        return sendJson(res, 200, data);
      }

      // --- Portfolio ---
      if (method === 'GET' && pathname === '/api/portfolio') {
        const summary = await engine.getPortfolioSummary();
        return sendJson(res, 200, summary);
      }

      if (method === 'GET' && pathname === '/api/equity') {
        const limit = Number(url.searchParams.get('limit') || 200);
        return sendJson(res, 200, { snapshots: db.listEquitySnapshots(limit) });
      }

      if (method === 'GET' && pathname === '/api/trades') {
        const limit = Number(url.searchParams.get('limit') || 100);
        const botId = url.searchParams.get('botId') || null;
        return sendJson(res, 200, { trades: db.listTrades(limit, botId) });
      }

      if (method === 'GET' && pathname === '/api/orders') {
        const limit = Number(url.searchParams.get('limit') || 100);
        return sendJson(res, 200, { orders: db.listOrders(limit) });
      }

      if (method === 'GET' && pathname === '/api/logs') {
        const limit = Number(url.searchParams.get('limit') || 100);
        return sendJson(res, 200, { logs: db.listLogs(limit) });
      }

      // --- Bots CRUD & Lifecycle ---
      if (method === 'GET' && pathname === '/api/bots') {
        const bots = db.listBots().map((b) => ({
          ...b,
          position: db.getPosition(b.id),
          metrics: engine.lastMetrics.get(b.id) || null,
        }));
        return sendJson(res, 200, { bots });
      }

      if (method === 'POST' && pathname === '/api/bots') {
        const body = await readBody(req);
        const strat = getStrategy(body.type);
        const id = `bot_${crypto.randomUUID().slice(0, 8)}`;
        const allocatedUsdt = Math.max(5, Number(body.allocatedUsdt || 1000));
        const bot = db.createBot({
          id,
          name: (body.name || `${strat.name} ${(body.symbol || 'XAUUSD').toUpperCase()}`).trim(),
          type: strat.id,
          symbol: (body.symbol || 'XAUUSD').toUpperCase(),
          timeframe: body.timeframe || '1m',
          status: body.autoStart ? 'running' : 'stopped',
          allocatedUsdt,
          config: { ...strat.defaults, ...(body.config || {}) },
        });
        db.addLog('info', 'api', `Created bot "${bot.name}" (${bot.type} on ${bot.symbol}, $${bot.allocatedUsdt})`);
        broadcast('update', { type: 'bot_created', bot });
        return sendJson(res, 201, { bot });
      }

      const botMatch = pathname.match(/^\/api\/bots\/([^/]+)(?:\/(start|stop))?$/);
      if (botMatch) {
        const [, botId, action] = botMatch;
        const existing = db.getBot(botId);
        if (!existing) return sendJson(res, 404, { error: 'Bot not found' });

        if (method === 'POST' && action === 'start') {
          if (riskManager.getLimits().killSwitch) {
            return sendJson(res, 400, { error: 'Cannot start bot while Global Kill Switch is active' });
          }
          const bot = db.updateBot(botId, { status: 'running' });
          db.addLog('info', 'api', `Started bot "${bot.name}"`);
          engine.tick().catch(() => {});
          broadcast('update', { type: 'bot_started', bot });
          return sendJson(res, 200, { bot });
        }

        if (method === 'POST' && action === 'stop') {
          const bot = db.updateBot(botId, { status: 'stopped' });
          db.addLog('info', 'api', `Stopped bot "${bot.name}"`);
          broadcast('update', { type: 'bot_stopped', bot });
          return sendJson(res, 200, { bot });
        }

        if (method === 'PATCH' && !action) {
          const body = await readBody(req);
          const bot = db.updateBot(botId, {
            name: body.name,
            allocatedUsdt: body.allocatedUsdt !== undefined ? Number(body.allocatedUsdt) : undefined,
            timeframe: body.timeframe,
            config: body.config ? { ...existing.config, ...body.config } : undefined,
          });
          broadcast('update', { type: 'bot_updated', bot });
          return sendJson(res, 200, { bot });
        }

        if (method === 'DELETE' && !action) {
          db.deleteBot(botId);
          db.addLog('info', 'api', `Deleted bot "${existing.name}"`);
          broadcast('update', { type: 'bot_deleted', botId });
          return sendJson(res, 200, { ok: true });
        }
      }

      // --- Backtesting ---
      if (method === 'POST' && pathname === '/api/backtest') {
        const body = await readBody(req);
        const type = body.type || 'gold_scalper';
        const symbol = (body.symbol || 'XAUUSD').toUpperCase();
        const timeframe = body.timeframe || '1m';
        const limit = Math.min(Math.max(Number(body.limit || 300), 50), 1000);
        const allocatedUsdt = Math.max(5, Number(body.allocatedUsdt || 1000));
        const candles = await marketData.getCandles(symbol, timeframe, limit);
        const result = runBacktest({
          type,
          symbol,
          candles,
          allocatedUsdt,
          config: body.config || {},
          feeRate: broker.getFeeRate(),
          slippageRate: broker.getSlippageRate(),
        });
        return sendJson(res, 200, result);
      }

      // --- Risk & Kill Switch ---
      if (method === 'POST' && pathname === '/api/risk/kill-switch') {
        const body = await readBody(req);
        const out = await engine.emergencyKillSwitch({ flattenPositions: Boolean(body.flattenPositions) });
        return sendJson(res, 200, out);
      }

      if (method === 'POST' && pathname === '/api/risk/resume') {
        riskManager.updateLimits({ killSwitch: false });
        db.addLog('info', 'risk', 'Kill switch disengaged — trading resumed');
        broadcast('update', { type: 'kill_switch_off' });
        return sendJson(res, 200, { killSwitch: false });
      }

      // --- Paper Reset ---
      if (method === 'POST' && pathname === '/api/paper/reset') {
        const body = await readBody(req);
        const initialUsdt = Math.max(5, Number(body.initialUsdt || envConfig.paperInitialUsdt || 10000));
        db.resetPaperAccount(initialUsdt);
        db.addLog('info', 'paper', `Paper account reset to $${initialUsdt.toFixed(2)} USDT`);
        broadcast('update', { type: 'paper_reset', initialUsdt });
        return sendJson(res, 200, { ok: true, initialUsdt });
      }

      // --- Settings ---
      if (method === 'GET' && pathname === '/api/settings') {
        const apiKey = db.getSetting('apiKey', envConfig.apiKey || '');
        const apiSecret = db.getSetting('apiSecret', envConfig.apiSecret || '');
        return sendJson(res, 200, {
          tradingMode: broker.getTradingMode(),
          exchange: marketData.exchange,
          feeRate: broker.getFeeRate(),
          slippageRate: broker.getSlippageRate(),
          risk: riskManager.getLimits(),
          hasApiKeys: Boolean(apiKey && apiSecret),
          apiKeyMasked: apiKey ? `${apiKey.slice(0, 4)}...${apiKey.slice(-4)}` : '',
          hasTelegram: Boolean(db.getSetting('telegramBotToken', envConfig.telegramBotToken)),
          hasDiscord: Boolean(db.getSetting('discordWebhookUrl', envConfig.discordWebhookUrl)),
        });
      }

      if (method === 'PATCH' && pathname === '/api/settings') {
        const body = await readBody(req);
        if (body.tradingMode && ['paper', 'testnet', 'live', 'exness_demo', 'exness_live'].includes(body.tradingMode)) {
          db.setSetting('tradingMode', body.tradingMode);
          marketData.tradingMode = body.tradingMode;
        }
        if (body.feeRate !== undefined) db.setSetting('feeRate', Number(body.feeRate));
        if (body.slippageRate !== undefined) db.setSetting('slippageRate', Number(body.slippageRate));
        if (body.apiKey !== undefined && body.apiKey !== '') db.setSetting('apiKey', body.apiKey.trim());
        if (body.apiSecret !== undefined && body.apiSecret !== '') db.setSetting('apiSecret', body.apiSecret.trim());
        if (body.telegramBotToken !== undefined) db.setSetting('telegramBotToken', body.telegramBotToken.trim());
        if (body.telegramChatId !== undefined) db.setSetting('telegramChatId', body.telegramChatId.trim());
        if (body.discordWebhookUrl !== undefined) db.setSetting('discordWebhookUrl', body.discordWebhookUrl.trim());
        riskManager.updateLimits({
          maxDailyDrawdownPct: body.maxDailyDrawdownPct,
          maxTotalExposurePct: body.maxTotalExposurePct,
          maxCapitalPerBotPct: body.maxCapitalPerBotPct,
        });
        db.addLog('info', 'settings', 'Updated system settings');
        broadcast('update', { type: 'settings_updated' });
        return sendJson(res, 200, { ok: true });
      }

      // --- Static Dashboard Files ---
      if (method === 'GET' && !pathname.startsWith('/api/')) {
        const relPath = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
        const filePath = path.resolve(PUBLIC_DIR, relPath);
        if (!filePath.startsWith(PUBLIC_DIR) || !fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
          const fallback = path.join(PUBLIC_DIR, 'index.html');
          if (fs.existsSync(fallback)) {
            res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
            return fs.createReadStream(fallback).pipe(res);
          }
          return sendJson(res, 404, { error: 'Not found' });
        }
        const ext = path.extname(filePath);
        res.writeHead(200, { 'Content-Type': MIME_TYPES[ext] || 'application/octet-stream' });
        return fs.createReadStream(filePath).pipe(res);
      }

      return sendJson(res, 404, { error: 'Route not found' });
    } catch (err) {
      return sendJson(res, 500, { error: err.message || 'Internal server error' });
    }
  });

  return server;
}
