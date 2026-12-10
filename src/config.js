import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const ROOT_DIR = path.resolve(__dirname, '..');

function loadEnvFile() {
  const envPath = path.join(ROOT_DIR, '.env');
  if (!fs.existsSync(envPath)) return;
  const lines = fs.readFileSync(envPath, 'utf8').split(/\r?\n/);
  for (const raw of lines) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq === -1) continue;
    const key = line.slice(0, eq).trim();
    const val = line.slice(eq + 1).trim().replace(/^["']|["']$/g, '');
    if (!(key in process.env)) {
      process.env[key] = val;
    }
  }
}

loadEnvFile();

export const config = {
  port: Number(process.env.PORT || 4000),
  host: process.env.HOST || '127.0.0.1',
  tradingMode: (process.env.TRADING_MODE || 'exness_demo').toLowerCase(),
  exchange: (process.env.EXCHANGE || 'exness_mt5').toLowerCase(),
  paperInitialUsdt: Number(process.env.PAPER_INITIAL_USDT || 10),
  feeRate: Number(process.env.FEE_RATE || 0),
  slippageRate: Number(process.env.SLIPPAGE_RATE || 0),
  maxDailyDrawdownPct: Number(process.env.MAX_DAILY_DRAWDOWN_PCT || 25),
  maxTotalExposurePct: Number(process.env.MAX_TOTAL_EXPOSURE_PCT || 100),
  maxCapitalPerBotPct: Number(process.env.MAX_CAPITAL_PER_BOT_PCT || 100),
  engineTickMs: Number(process.env.ENGINE_TICK_MS || 250),
  apiKey: process.env.EXCHANGE_API_KEY || '',
  apiSecret: process.env.EXCHANGE_API_SECRET || '',
  telegramBotToken: process.env.TELEGRAM_BOT_TOKEN || '',
  telegramChatId: process.env.TELEGRAM_CHAT_ID || '',
  discordWebhookUrl: process.env.DISCORD_WEBHOOK_URL || '',
  dbPath: process.env.DB_PATH || path.join(ROOT_DIR, 'data', 'trading.db'),
};
