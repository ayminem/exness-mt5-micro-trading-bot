import { config } from './config.js';
import { TradingDB } from './db/database.js';
import { MarketDataClient } from './exchange/marketData.js';
import { ExnessMT5Bridge } from './exchange/exnessBridge.js';
import { RiskManager } from './risk/riskManager.js';
import { ExecutionBroker } from './execution/broker.js';
import { AlertService } from './utils/alerts.js';
import { BotEngine } from './engine/botEngine.js';
import { createServer } from './server.js';

export function bootstrap(overrides = {}) {
  const envConfig = { ...config, ...overrides };
  const db = new TradingDB(envConfig.dbPath);

  // Initialize default paper balance on first launch
  const existingUsdt = db.getBalance('USDT');
  if (existingUsdt.updatedAt === 0) {
    db.resetPaperAccount(envConfig.paperInitialUsdt);
    db.addLog('info', 'system', `Initialized $0-cost paper account with $${envConfig.paperInitialUsdt} USDT`);
  }

  const exnessBridge = new ExnessMT5Bridge();
  const marketData = new MarketDataClient({
    exchange: envConfig.exchange,
    tradingMode: db.getSetting('tradingMode', envConfig.tradingMode),
    exnessBridge,
  });
  const riskManager = new RiskManager(db, envConfig);
  const broker = new ExecutionBroker(db, envConfig, exnessBridge);
  const alerts = new AlertService(db, envConfig);
  const engine = new BotEngine({ db, marketData, broker, riskManager, alerts, envConfig });
  const server = createServer({ db, marketData, broker, riskManager, engine, envConfig, exnessBridge });

  return { db, marketData, exnessBridge, riskManager, broker, alerts, engine, server, envConfig };
}

// Start directly when run via `node src/index.js`
const isMain = process.argv[1] && process.argv[1].endsWith('index.js');
if (isMain) {
  const { server, engine, envConfig } = bootstrap();
  engine.start();
  server.listen(envConfig.port, envConfig.host, () => {
    console.log(`\n🚀 Zero-Cost Crypto Trading Bot Suite running!`);
    console.log(`   Dashboard: http://${envConfig.host}:${envConfig.port}`);
    console.log(`   Mode:      ${envConfig.tradingMode.toUpperCase()} (Exchange feed: ${envConfig.exchange.toUpperCase()})`);
    console.log(`   Press Ctrl+C to stop.\n`);
  });

  process.on('SIGINT', () => {
    engine.stop();
    server.close(() => process.exit(0));
  });
}
