import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { sma, ema, rsi, bollingerBands, atr, macd } from '../src/indicators.js';
import { evaluateGoldScalper } from '../src/strategies/goldScalper.js';
import { runBacktest } from '../src/backtest/backtester.js';
import { TradingDB } from '../src/db/database.js';
import { ExecutionBroker } from '../src/execution/broker.js';
import { RiskManager } from '../src/risk/riskManager.js';
import { MarketDataClient } from '../src/exchange/marketData.js';
import { ExnessMT5Bridge } from '../src/exchange/exnessBridge.js';

function makeTempBridgeDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'exness_gold_test_'));
}

test('ExnessMT5Bridge FILE_COMMON IPC ingests live Gold state, executes BUY/SELL fills, and blocks REAL accounts in exness_demo mode', async () => {
  const dir = makeTempBridgeDir();
  const bridge = new ExnessMT5Bridge({ bridgeDir: dir, autoPoll: false });
  const db = new TradingDB(':memory:');
  db.setSetting('tradingMode', 'exness_demo');

  // Simulate ExnessGoldBridge.mq5 writing state.json
  const statePayload = {
    ts: Date.now(),
    account: { login: '12345678', server: 'Exness-MT5Trial-Demo', currency: 'USD', balance: 100, equity: 100, freeMargin: 98, profit: 0, leverage: 2000, isDemo: true },
    tick: { symbol: 'XAUUSD', mt5Symbol: 'XAUUSDm', bid: 3593.2, ask: 3593.5, price: 3593.35, spreadPoints: 30, point: 0.01 },
    positions: [],
    candles: Array.from({ length: 60 }, (_, i) => [Date.now() - (60 - i) * 60_000, 3590 + i * 0.05, 3591 + i * 0.05, 3589.5 + i * 0.05, 3590.5 + i * 0.05, 120]),
  };
  fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify(statePayload), 'utf8');
  bridge._pollFiles();

  assert.equal(bridge.isConnected(), true);
  assert.equal(bridge.getPrice('XAUUSD'), 3593.35);

  const md = new MarketDataClient({ exnessBridge: bridge });
  assert.equal(await md.getPrice('XAUUSD'), 3593.35);
  const candles = await md.getCandles('XAUUSD', '1m', 50);
  assert.equal(candles.length, 50);

  // Indicators work on Exness M1 Gold candles
  const closes = candles.map((c) => c.close);
  assert.ok(sma(closes, 5).at(-1) > 3500);
  assert.ok(ema(closes, 5).at(-1) > 3500);
  assert.ok(rsi(closes, 14).at(-1) >= 0);
  assert.ok(bollingerBands(closes, 20, 2).upper.at(-1) > 3500);
  assert.ok(atr(candles, 14).at(-1) > 0);
  assert.ok(macd(closes).macdLine.at(-1) !== null);

  // Execute BUY via FILE_COMMON command.json -> fill.json
  const broker = new ExecutionBroker(db, { tradingMode: 'exness_demo' }, bridge);
  const bot = db.createBot({ id: 'gold1', name: 'Gold Scalper', type: 'gold_scalper', symbol: 'XAUUSD', allocatedUsdt: 10, config: {} });

  const orderPromise = broker.executeMarketOrder({
    botId: bot.id,
    symbol: 'XAUUSD',
    side: 'BUY',
    price: 3593.5,
    lots: 0.01,
    reason: 'Gold scalp BUY',
  });

  // Verify command.json was written for ExnessGoldBridge.mq5
  const cmdFile = path.join(dir, 'command.json');
  assert.equal(fs.existsSync(cmdFile), true);
  const cmd = JSON.parse(fs.readFileSync(cmdFile, 'utf8'));
  assert.equal(cmd.side, 'BUY');
  assert.equal(cmd.lots, 0.01);

  // Simulate ExnessGoldBridge.mq5 writing fill.json
  fs.writeFileSync(
    path.join(dir, 'fill.json'),
    JSON.stringify({ orderId: cmd.orderId, ok: true, ticket: '778899', mt5Symbol: 'XAUUSDm', execPrice: 3593.5, lots: 0.01, profit: 0, error: '' }),
    'utf8'
  );
  bridge._pollFiles();

  const trade = await orderPromise;
  assert.equal(trade.side, 'BUY');
  assert.equal(trade.price, 3593.5);
  assert.equal(trade.quantity, 0.01);

  // Safety lock: refuse to trade if MT5 switches to a REAL account while bot is in exness_demo mode
  bridge.account.isDemo = false;
  await assert.rejects(
    () => broker.executeMarketOrder({ botId: bot.id, symbol: 'XAUUSD', side: 'BUY', price: 3593.5, lots: 0.01 }),
    /REAL account/
  );

  bridge.stopPolling();
  db.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('Gold Auto-Scalper opens and closes trades automatically in seconds & RiskManager enforces kill switch', () => {
  const db = new TradingDB(':memory:');
  const risk = new RiskManager(db, { maxDailyDrawdownPct: 25, maxTotalExposurePct: 100 });
  const bot = { id: 'gold1', symbol: 'XAUUSD', allocatedUsdt: 10, realizedPnl: 0, config: { fastTicks: 3, slowTicks: 6, minMovePct: 0.004, takeProfitPct: 0.03, stopLossPct: 0.025, maxHoldSeconds: 20, cooldownSeconds: 2 } };
  let state = {};
  let pos = { quantity: 0, avgEntryPrice: 0, costBasis: 0 };
  const t0 = Date.now();
  const baseGold = 3593.0;

  // Sub-second upward Gold burst (250ms ticks)
  const offsets = [0, 0.05, 0.1, 0.18, 0.3, 0.5, 0.75];
  let bought = false;
  let buyTs = 0;
  for (let i = 0; i < offsets.length; i++) {
    const p = baseGold + offsets[i];
    const ts = t0 + i * 250;
    const res = evaluateGoldScalper({ price: p, candles: [], position: pos, bot, state, availableCash: 10, nowTs: ts });
    state = res.state;
    if (res.actions.some((a) => a.side === 'BUY')) {
      bought = true;
      buyTs = ts;
      pos = { quantity: 0.01, avgEntryPrice: p, costBasis: 10 };
      break;
    }
  }
  assert.equal(bought, true);

  // Auto-close on TP 3 seconds later
  const tpRes = evaluateGoldScalper({ price: pos.avgEntryPrice * 1.0004, candles: [], position: pos, bot, state, availableCash: 10, nowTs: buyTs + 3000 });
  assert.equal(tpRes.actions.length, 1);
  assert.equal(tpRes.actions[0].side, 'SELL');
  assert.match(tpRes.actions[0].reason, /TP.*3\.0s/);

  // RiskManager kill switch blocks new BUY orders
  risk.updateLimits({ killSwitch: true });
  const check = risk.validateOrder({ side: 'BUY', quoteQty: 10, bot, portfolio: { totalEquity: 100, cashUsdt: 100, exnessConnected: true, exnessAccount: { freeMargin: 100 } } });
  assert.equal(check.allowed, false);

  // Backtester runs gold_scalper cleanly
  const candles = Array.from({ length: 80 }, (_, i) => ({
    time: t0 + i * 60_000,
    open: baseGold + Math.sin(i / 4) * 3,
    high: baseGold + Math.sin(i / 4) * 3 + 1,
    low: baseGold + Math.sin(i / 4) * 3 - 1,
    close: baseGold + Math.sin(i / 4) * 3 + 0.5,
    volume: 100,
    closeTime: t0 + (i + 1) * 60_000,
  }));
  const bt = runBacktest({ type: 'gold_scalper', symbol: 'XAUUSD', candles, allocatedUsdt: 10 });
  assert.equal(bt.summary.strategy, 'gold_scalper');
  assert.ok(Number.isFinite(bt.summary.finalEquity));

  db.close();
});
