#!/usr/bin/env node
import { config } from './config.js';
import { TradingDB } from './db/database.js';
import { MarketDataClient } from './exchange/marketData.js';
import { runBacktest } from './backtest/backtester.js';
import { listStrategyMetadata } from './strategies/index.js';

const [, , cmd, ...args] = process.argv;

function parseFlags(arr) {
  const flags = {};
  for (let i = 0; i < arr.length; i++) {
    if (arr[i].startsWith('--')) {
      const key = arr[i].slice(2);
      const next = arr[i + 1];
      if (!next || next.startsWith('--')) {
        flags[key] = true;
      } else {
        flags[key] = next;
        i++;
      }
    }
  }
  return flags;
}

async function main() {
  const flags = parseFlags(args);

  if (!cmd || cmd === 'help' || cmd === '--help') {
    console.log(`
Zero-Cost Crypto Trading Bot CLI
Usage:
  npm run cli -- price [SYMBOL]
  npm run cli -- backtest --type <grid|dca|trend|mean_reversion> --symbol BTCUSDT --timeframe 15m --limit 300 --capital 1000
  npm run cli -- status
  npm run cli -- bots
  npm run cli -- strategies
  npm run cli -- reset-paper --capital 10000
`);
    return;
  }

  if (cmd === 'strategies') {
    console.table(listStrategyMetadata().map((s) => ({ id: s.id, name: s.name, description: s.description })));
    return;
  }

  if (cmd === 'price') {
    const symbol = (args[0] || 'BTCUSDT').toUpperCase();
    const md = new MarketDataClient({ exchange: config.exchange });
    const price = await md.getPrice(symbol);
    console.log(`${symbol}: $${price.toLocaleString(undefined, { maximumFractionDigits: 4 })}`);
    return;
  }

  if (cmd === 'backtest') {
    const type = flags.type || 'trend';
    const symbol = (flags.symbol || 'BTCUSDT').toUpperCase();
    const timeframe = flags.timeframe || '15m';
    const limit = Number(flags.limit || 300);
    const capital = Number(flags.capital || 1000);
    const md = new MarketDataClient({ exchange: config.exchange });
    console.log(`Fetching ${limit} ${timeframe} candles for ${symbol} (${config.exchange})...`);
    const candles = await md.getCandles(symbol, timeframe, limit);
    const res = runBacktest({
      type,
      symbol,
      candles,
      allocatedUsdt: capital,
      feeRate: config.feeRate,
      slippageRate: config.slippageRate,
    });
    console.log('\nBacktest Summary:');
    console.table([res.summary]);
    return;
  }

  const db = new TradingDB(config.dbPath);

  if (cmd === 'status') {
    const bal = db.getBalance('USDT');
    const bots = db.listBots();
    const positions = db.listPositions();
    console.log('Paper USDT:', bal.free.toFixed(2));
    console.log('Bots:', bots.length, `(${bots.filter((b) => b.status === 'running').length} running)`);
    console.log('Open Positions:', positions.length);
    if (positions.length) console.table(positions);
    db.close();
    return;
  }

  if (cmd === 'bots') {
    const bots = db.listBots();
    if (!bots.length) console.log('No bots configured yet. Start the dashboard with `npm start` to create one.');
    else console.table(bots.map((b) => ({ id: b.id, name: b.name, type: b.type, symbol: b.symbol, status: b.status, allocated: b.allocatedUsdt, pnl: b.realizedPnl.toFixed(2) })));
    db.close();
    return;
  }

  if (cmd === 'reset-paper') {
    const capital = Number(flags.capital || config.paperInitialUsdt);
    db.resetPaperAccount(capital);
    console.log(`Paper account reset to $${capital} USDT.`);
    db.close();
    return;
  }

  console.error(`Unknown command: ${cmd}. Run \`npm run cli -- help\`.`);
  process.exit(1);
}

main().catch((err) => {
  console.error('CLI Error:', err.message);
  process.exit(1);
});
