/**
 * Optional $0-cost alert dispatcher (Telegram Bot API & Discord Webhook).
 * Fails silently if unconfigured or unreachable so trading never stalls.
 */
export class AlertService {
  constructor(db, envConfig) {
    this.db = db;
    this.envConfig = envConfig;
  }

  _getCreds() {
    const telegramBotToken = this.db.getSetting('telegramBotToken', this.envConfig.telegramBotToken);
    const telegramChatId = this.db.getSetting('telegramChatId', this.envConfig.telegramChatId);
    const discordWebhookUrl = this.db.getSetting('discordWebhookUrl', this.envConfig.discordWebhookUrl);
    return { telegramBotToken, telegramChatId, discordWebhookUrl };
  }

  async send(title, body) {
    const { telegramBotToken, telegramChatId, discordWebhookUrl } = this._getCreds();
    const tasks = [];

    if (telegramBotToken && telegramChatId) {
      const text = `*${title}*\n${body}`;
      tasks.push(
        fetch(`https://api.telegram.org/bot${telegramBotToken}/sendMessage`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ chat_id: telegramChatId, text, parse_mode: 'Markdown' }),
        }).catch(() => {})
      );
    }

    if (discordWebhookUrl) {
      tasks.push(
        fetch(discordWebhookUrl, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ content: `**${title}**\n${body}` }),
        }).catch(() => {})
      );
    }

    if (tasks.length) {
      await Promise.allSettled(tasks);
    }
  }
}
