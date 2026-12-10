const state = {
  strategies: [],
  symbols: [],
  killSwitch: false,
  selectedSymbol: 'XAUUSD',
  selectedTimeframe: '1m',
};

const $ = (id) => document.getElementById(id);

function fmtUsd(v) {
  const n = Number(v || 0);
  const sign = n < 0 ? '-' : '';
  return `${sign}$${Math.abs(n).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

function fmtPct(v) {
  const n = Number(v || 0);
  return `${n >= 0 ? '+' : ''}${n.toFixed(2)}%`;
}

function toast(msg) {
  const el = $('toast');
  el.textContent = msg;
  el.classList.remove('hidden');
  clearTimeout(toast._t);
  toast._t = setTimeout(() => el.classList.add('hidden'), 3200);
}

async function api(path, opts = {}) {
  const res = await fetch(path, {
    headers: { 'Content-Type': 'application/json' },
    ...opts,
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

// --- Tabs ---
document.querySelectorAll('.tab').forEach((btn) => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('.tab').forEach((b) => b.classList.remove('active'));
    document.querySelectorAll('.tab-panel').forEach((p) => p.classList.remove('active'));
    btn.classList.add('active');
    $(`tab-${btn.dataset.tab}`).classList.add('active');
  });
});

// --- Strategy dynamic params ---
function renderStrategyParams() {
  const type = $('botType').value;
  const strat = state.strategies.find((s) => s.id === type);
  const container = $('botStrategyParams');
  if (!strat) {
    container.innerHTML = '';
    return;
  }
  const fields = Object.entries(strat.defaults).map(([k, v]) => {
    const label = k.replace(/([A-Z])/g, ' $1').replace(/^./, (c) => c.toUpperCase());
    if (typeof v === 'boolean') {
      return `<label class="checkbox-row"><input type="checkbox" data-param="${k}" ${v ? 'checked' : ''} /><span>${label}</span></label>`;
    }
    return `<label>${label}<input type="number" step="any" data-param="${k}" value="${v}" /></label>`;
  });
  container.innerHTML = fields.join('');
}

$('botType').addEventListener('change', renderStrategyParams);

// --- Canvas Charts ---
function drawLineChart(canvas, points, { color = '#3b82f6', valueKey = 'close', prefix = '$' } = {}) {
  const ctx = canvas.getContext('2d');
  const w = canvas.width;
  const h = canvas.height;
  ctx.clearRect(0, 0, w, h);

  if (!points || points.length < 2) {
    ctx.fillStyle = '#8b9bb4';
    ctx.font = '13px sans-serif';
    ctx.fillText('Not enough data points yet', 20, 40);
    return;
  }

  const vals = points.map((p) => p[valueKey]);
  const min = Math.min(...vals);
  const max = Math.max(...vals);
  const pad = (max - min) * 0.08 || 1;
  const lo = min - pad;
  const hi = max + pad;
  const padL = 62;
  const padR = 16;
  const padT = 18;
  const padB = 26;
  const plotW = w - padL - padR;
  const plotH = h - padT - padB;

  // Grid lines
  ctx.strokeStyle = '#1d273b';
  ctx.lineWidth = 1;
  ctx.fillStyle = '#8b9bb4';
  ctx.font = '11px monospace';
  for (let i = 0; i <= 4; i++) {
    const y = padT + (plotH * i) / 4;
    const val = hi - ((hi - lo) * i) / 4;
    ctx.beginPath();
    ctx.moveTo(padL, y);
    ctx.lineTo(w - padR, y);
    ctx.stroke();
    ctx.fillText(`${prefix}${val.toFixed(val >= 100 ? 2 : 4)}`, 6, y + 4);
  }

  // Area fill
  const grad = ctx.createLinearGradient(0, padT, 0, h - padB);
  grad.addColorStop(0, `${color}44`);
  grad.addColorStop(1, `${color}00`);

  ctx.beginPath();
  points.forEach((p, idx) => {
    const x = padL + (idx / (points.length - 1)) * plotW;
    const y = padT + ((hi - p[valueKey]) / (hi - lo)) * plotH;
    if (idx === 0) ctx.moveTo(x, y);
    else ctx.lineTo(x, y);
  });
  ctx.strokeStyle = color;
  ctx.lineWidth = 2;
  ctx.stroke();

  ctx.lineTo(padL + plotW, h - padB);
  ctx.lineTo(padL, h - padB);
  ctx.closePath();
  ctx.fillStyle = grad;
  ctx.fill();
}

// --- Loaders ---
async function loadTickers() {
  try {
    const { tickers } = await api('/api/tickers');
    const strip = $('tickerStrip');
    strip.innerHTML = Object.values(tickers)
      .map((t) => {
        const cls = t.changePct24h >= 0 ? 'pos' : 'neg';
        return `<div class="ticker-pill" data-sym="${t.symbol}">
          <span class="ticker-sym">${t.symbol.replace('USDT', '')}</span>
          <span>${fmtUsd(t.price)}</span>
          <span class="${cls}">${fmtPct(t.changePct24h)}</span>
        </div>`;
      })
      .join('');
    strip.querySelectorAll('.ticker-pill').forEach((el) => {
      el.addEventListener('click', () => {
        $('chartSymbol').value = el.dataset.sym;
        state.selectedSymbol = el.dataset.sym;
        loadChart();
      });
    });
  } catch {
    // ignore transient network errors
  }
}

async function loadChart() {
  try {
    const sym = $('chartSymbol').value || state.selectedSymbol;
    const tf = $('chartTimeframe').value || state.selectedTimeframe;
    const { candles } = await api(`/api/candles?symbol=${sym}&timeframe=${tf}&limit=120`);
    const last = candles[candles.length - 1];
    const first = candles[0];
    const isUp = last && first ? last.close >= first.close : true;
    drawLineChart($('priceCanvas'), candles, { color: isUp ? '#10b981' : '#ef4444', valueKey: 'close' });
    if (last) {
      $('chartMeta').innerHTML = `<span>${sym} (${tf}) — Last: <strong>${fmtUsd(last.close)}</strong></span><span>High: ${fmtUsd(Math.max(...candles.map((c) => c.high)))} | Low: ${fmtUsd(Math.min(...candles.map((c) => c.low)))}</span>`;
    }
  } catch (err) {
    $('chartMeta').textContent = `Chart error: ${err.message}`;
  }
}

async function loadPortfolioAndBots() {
  const [portfolio, botsRes, tradesRes, logsRes] = await Promise.all([
    api('/api/portfolio'),
    api('/api/bots'),
    api('/api/trades?limit=60'),
    api('/api/logs?limit=80'),
  ]);

  // Mode & Kill Switch
  const modeBadge = $('modeBadge');
  modeBadge.textContent = `${portfolio.mode.toUpperCase()} MODE`;
  modeBadge.className = `badge badge-${portfolio.mode}`;

  state.killSwitch = Boolean(portfolio.risk?.killSwitch);
  const ksBtn = $('killSwitchBtn');
  if (state.killSwitch) {
    ksBtn.textContent = '▶ Resume Trading (Kill Switch ON)';
    ksBtn.className = 'btn btn-success';
  } else {
    ksBtn.textContent = '🛑 Kill Switch';
    ksBtn.className = 'btn btn-danger';
  }

  // KPIs
  $('kpiEquity').textContent = fmtUsd(portfolio.totalEquity);
  $('kpiCash').textContent = `Cash: ${fmtUsd(portfolio.cashUsdt)}`;
  $('kpiUnrealized').textContent = fmtUsd(portfolio.unrealizedPnl);
  $('kpiUnrealized').className = `kpi-val ${portfolio.unrealizedPnl >= 0 ? 'pos' : 'neg'}`;
  $('kpiPositionsVal').textContent = `Positions: ${fmtUsd(portfolio.positionsValue)}`;
  $('kpiRealized').textContent = fmtUsd(portfolio.realizedPnl);
  $('kpiRealized').className = `kpi-val ${portfolio.realizedPnl >= 0 ? 'pos' : 'neg'}`;
  $('kpiTrades').textContent = `${portfolio.totalTrades} trades`;
  $('kpiBots').textContent = `${portfolio.activeBots} / ${portfolio.totalBots}`;
  $('kpiWinRate').textContent = `Win rate: ${portfolio.winRate.toFixed(1)}%`;

  // Bots Table
  const botsBody = $('botsTableBody');
  if (!botsRes.bots.length) {
    botsBody.innerHTML = '<tr><td colspan="9" class="muted">No bots deployed yet. Create one above!</td></tr>';
  } else {
    botsBody.innerHTML = botsRes.bots
      .map((b) => {
        const running = b.status === 'running';
        const posQty = b.position?.quantity > 1e-12 ? `${b.position.quantity.toFixed(5)} @ ${fmtUsd(b.position.avgEntryPrice)}` : '—';
        return `<tr>
          <td><strong>${b.name}</strong></td>
          <td>${b.type}</td>
          <td>${b.symbol} <span class="muted">${b.timeframe}</span></td>
          <td><span class="badge ${running ? 'badge-run' : 'badge-stop'}">${b.status.toUpperCase()}</span></td>
          <td>${fmtUsd(b.allocatedUsdt)}</td>
          <td>${posQty}</td>
          <td class="${b.realizedPnl >= 0 ? 'pos' : 'neg'}">${fmtUsd(b.realizedPnl)}</td>
          <td>${b.totalTrades}</td>
          <td>
            ${running
              ? `<button class="btn btn-ghost btn-sm" onclick="toggleBot('${b.id}','stop')">Pause</button>`
              : `<button class="btn btn-success btn-sm" onclick="toggleBot('${b.id}','start')">Start</button>`}
            <button class="btn btn-danger btn-sm" onclick="deleteBot('${b.id}')">Delete</button>
          </td>
        </tr>`;
      })
      .join('');
  }

  // Positions Table
  const posBody = $('positionsTableBody');
  if (!portfolio.positions.length) {
    posBody.innerHTML = '<tr><td colspan="7" class="muted">No open positions</td></tr>';
  } else {
    posBody.innerHTML = portfolio.positions
      .map((p) => `<tr>
        <td>${p.botName}</td>
        <td><strong>${p.symbol}</strong></td>
        <td>${p.quantity.toFixed(6)}</td>
        <td>${fmtUsd(p.avgEntryPrice)}</td>
        <td>${fmtUsd(p.currentPrice)}</td>
        <td>${fmtUsd(p.marketValue)}</td>
        <td class="${p.unrealizedPnl >= 0 ? 'pos' : 'neg'}">${fmtUsd(p.unrealizedPnl)} (${fmtPct(p.unrealizedPnlPct)})</td>
      </tr>`)
      .join('');
  }

  // Trades Table
  const tradesBody = $('tradesTableBody');
  if (!tradesRes.trades.length) {
    tradesBody.innerHTML = '<tr><td colspan="9" class="muted">No trades executed yet</td></tr>';
  } else {
    tradesBody.innerHTML = tradesRes.trades
      .map((t) => `<tr>
        <td>${new Date(t.timestamp).toLocaleTimeString()}</td>
        <td><strong>${t.symbol}</strong></td>
        <td class="${t.side === 'BUY' ? 'pos' : 'neg'}">${t.side}</td>
        <td>${fmtUsd(t.price)}</td>
        <td>${t.quantity.toFixed(6)}</td>
        <td>${fmtUsd(t.quote_qty)}</td>
        <td>${fmtUsd(t.fee)}</td>
        <td class="${t.realized_pnl >= 0 ? 'pos' : 'neg'}">${t.side === 'SELL' ? fmtUsd(t.realized_pnl) : '—'}</td>
        <td class="muted">${t.reason}</td>
      </tr>`)
      .join('');
  }

  // Logs
  $('logsContainer').innerHTML = logsRes.logs
    .map((l) => `<div class="log-line log-${l.level}">[${new Date(l.timestamp).toLocaleTimeString()}] [${l.source}] ${l.message}</div>`)
    .join('');
}

async function loadExnessStatus() {
  try {
    const ex = await api('/api/exness/status');
    const badge = $('exnessBadge');
    if (ex.connected && ex.account) {
      const tag = ex.account.isDemo ? 'DEMO' : 'LIVE';
      badge.textContent = `● Exness ${tag}: $${Number(ex.account.equity || 0).toFixed(2)} (${ex.account.server})`;
      badge.className = 'badge badge-run';
    } else {
      badge.textContent = 'Exness MT5: Waiting';
      badge.className = 'badge badge-muted';
    }
  } catch {
    // ignore
  }
}

async function loadSettings() {
  const s = await api('/api/settings');
  $('setMode').value = s.tradingMode;
  $('setDrawdown').value = s.risk.maxDailyDrawdownPct;
  $('setExposure').value = s.risk.maxTotalExposurePct;
  $('setFee').value = s.feeRate;
  $('setSlippage').value = s.slippageRate;
  $('apiKeyStatus').textContent = s.hasApiKeys ? `(Saved: ${s.apiKeyMasked})` : '(Not configured)';
}

function fmtCompactUsd(v) {
  const n = Number(v || 0);
  if (n >= 1e12) return `$${(n / 1e12).toFixed(2)}T`;
  if (n >= 1e9) return `$${(n / 1e9).toFixed(2)}B`;
  if (n >= 1e6) return `$${(n / 1e6).toFixed(2)}M`;
  return fmtUsd(n);
}

async function loadIntelligence(forceRefresh = false) {
  try {
    const intel = await api(`/api/market/intelligence${forceRefresh ? '?refresh=1' : ''}`);
    if (intel.fearAndGreed) {
      $('intelFng').textContent = `${intel.fearAndGreed.value} / 100`;
      $('intelFng').className = `kpi-val ${intel.fearAndGreed.value >= 50 ? 'pos' : 'neg'}`;
      $('intelFngClass').textContent = intel.fearAndGreed.classification;
    }
    if (intel.global) {
      $('intelMcap').textContent = fmtCompactUsd(intel.global.totalMarketCapUsd);
      $('intelMcapChg').textContent = `24h: ${fmtPct(intel.global.marketCapChangePct24h)}`;
      $('intelDom').textContent = `${intel.global.btcDominancePct}% / ${intel.global.ethDominancePct}%`;
      $('intelVol').textContent = `24h Vol: ${fmtCompactUsd(intel.global.totalVolume24hUsd)}`;
    }
    if (intel.newsSentiment) {
      const s = intel.newsSentiment;
      $('intelSent').textContent = `+${s.bullish} / -${s.bearish}`;
      $('intelSentSub').textContent = `${s.total} scraped headlines (${s.neutral} neutral)`;
    }
    const list = $('intelNewsList');
    if (intel.news && intel.news.length) {
      list.innerHTML = intel.news
        .map((n) => {
          const cls = n.sentiment === 'bullish' ? 'pos' : n.sentiment === 'bearish' ? 'neg' : 'muted';
          return `<div class="log-line">
            <span class="${cls}">[${n.sentiment.toUpperCase()}]</span>
            <strong>[${n.source}]</strong>
            <a href="${n.url}" target="_blank" rel="noopener noreferrer" style="color:inherit;text-decoration:underline;">${n.title}</a>
          </div>`;
        })
        .join('');
    } else {
      list.innerHTML = '<div class="muted">No scraped news available yet. Click Refresh Scraped Data.</div>';
    }
  } catch (err) {
    $('intelNewsList').innerHTML = `<div class="neg">Failed to load intelligence: ${err.message}</div>`;
  }
}

// --- Actions ---
window.toggleBot = async (id, action) => {
  try {
    await api(`/api/bots/${id}/${action}`, { method: 'POST' });
    toast(`Bot ${action === 'start' ? 'started' : 'paused'}`);
    loadPortfolioAndBots();
  } catch (err) {
    toast(`Error: ${err.message}`);
  }
};

window.deleteBot = async (id) => {
  if (!confirm('Delete this bot?')) return;
  try {
    await api(`/api/bots/${id}`, { method: 'DELETE' });
    toast('Bot deleted');
    loadPortfolioAndBots();
  } catch (err) {
    toast(`Error: ${err.message}`);
  }
};

$('createBotForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const config = {};
  $('botStrategyParams').querySelectorAll('[data-param]').forEach((el) => {
    config[el.dataset.param] = el.type === 'checkbox' ? el.checked : Number(el.value);
  });
  try {
    await api('/api/bots', {
      method: 'POST',
      body: JSON.stringify({
        name: $('botName').value,
        type: $('botType').value,
        symbol: $('botSymbol').value,
        timeframe: $('botTimeframe').value,
        allocatedUsdt: Number($('botCapital').value),
        autoStart: $('botAutoStart').checked,
        config,
      }),
    });
    $('botName').value = '';
    toast('Bot created!');
    loadPortfolioAndBots();
  } catch (err) {
    toast(`Error: ${err.message}`);
  }
});

$('killSwitchBtn').addEventListener('click', async () => {
  try {
    if (state.killSwitch) {
      await api('/api/risk/resume', { method: 'POST' });
      toast('Kill switch disengaged');
    } else {
      const flatten = confirm('Halt all bots now?\nPress OK to also FLATTEN (sell) all open positions, or Cancel to halt bots only.');
      await api('/api/risk/kill-switch', { method: 'POST', body: JSON.stringify({ flattenPositions: flatten }) });
      toast('Emergency Kill Switch engaged!');
    }
    loadPortfolioAndBots();
  } catch (err) {
    toast(`Error: ${err.message}`);
  }
});

$('backtestForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const btn = $('btRunBtn');
  btn.disabled = true;
  btn.textContent = 'Running...';
  try {
    const res = await api('/api/backtest', {
      method: 'POST',
      body: JSON.stringify({
        type: $('btType').value,
        symbol: $('btSymbol').value,
        timeframe: $('btTimeframe').value,
        limit: Number($('btLimit').value),
        allocatedUsdt: Number($('btCapital').value),
      }),
    });
    const s = res.summary;
    $('btResults').classList.remove('hidden');
    $('btKpis').innerHTML = `
      <div class="card kpi"><span class="kpi-label">Final Equity</span><strong class="kpi-val ${s.netProfit >= 0 ? 'pos' : 'neg'}">${fmtUsd(s.finalEquity)}</strong><span class="kpi-sub">Net: ${fmtUsd(s.netProfit)} (${fmtPct(s.totalReturnPct)})</span></div>
      <div class="card kpi"><span class="kpi-label">Buy &amp; Hold</span><strong class="kpi-val">${fmtPct(s.buyAndHoldPct)}</strong><span class="kpi-sub">${s.candlesTested} candles</span></div>
      <div class="card kpi"><span class="kpi-label">Max Drawdown</span><strong class="kpi-val neg">-${s.maxDrawdownPct.toFixed(2)}%</strong><span class="kpi-sub">Sharpe: ${s.sharpeRatio}</span></div>
      <div class="card kpi"><span class="kpi-label">Win Rate / PF</span><strong class="kpi-val">${s.winRate.toFixed(1)}%</strong><span class="kpi-sub">PF: ${s.profitFactor} | Trades: ${s.totalTrades}</span></div>
    `;
    drawLineChart($('equityCanvas'), res.equityCurve, {
      color: s.netProfit >= 0 ? '#10b981' : '#ef4444',
      valueKey: 'equity',
    });
    $('btTradesBody').innerHTML = res.trades.length
      ? res.trades
          .map((t) => `<tr>
            <td>${new Date(t.time).toLocaleString()}</td>
            <td class="${t.side === 'BUY' ? 'pos' : 'neg'}">${t.side}</td>
            <td>${fmtUsd(t.price)}</td>
            <td>${t.quantity.toFixed(6)}</td>
            <td>${fmtUsd(t.quoteQty)}</td>
            <td>${fmtUsd(t.fee)}</td>
            <td class="${t.realizedPnl >= 0 ? 'pos' : 'neg'}">${t.side === 'SELL' ? fmtUsd(t.realizedPnl) : '—'}</td>
            <td class="muted">${t.reason}</td>
          </tr>`)
          .join('')
      : '<tr><td colspan="8" class="muted">No trades triggered in this window. Try a longer candle count or different timeframe.</td></tr>';
  } catch (err) {
    toast(`Backtest error: ${err.message}`);
  } finally {
    btn.disabled = false;
    btn.textContent = '▶ Run Backtest';
  }
});

$('settingsForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  try {
    await api('/api/settings', {
      method: 'PATCH',
      body: JSON.stringify({
        tradingMode: $('setMode').value,
        maxDailyDrawdownPct: Number($('setDrawdown').value),
        maxTotalExposurePct: Number($('setExposure').value),
        feeRate: Number($('setFee').value),
        slippageRate: Number($('setSlippage').value),
        apiKey: $('setApiKey').value,
        apiSecret: $('setApiSecret').value,
        telegramBotToken: $('setTgToken').value,
        telegramChatId: $('setTgChat').value,
        discordWebhookUrl: $('setDiscord').value,
      }),
    });
    $('setApiKey').value = '';
    $('setApiSecret').value = '';
    toast('Settings saved!');
    loadSettings();
    loadPortfolioAndBots();
  } catch (err) {
    toast(`Error: ${err.message}`);
  }
});

$('resetPaperBtn').addEventListener('click', async () => {
  if (!confirm('Reset paper account balances, positions, and trade history?')) return;
  try {
    await api('/api/paper/reset', {
      method: 'POST',
      body: JSON.stringify({ initialUsdt: Number($('resetCapital').value) }),
    });
    toast('Paper account reset!');
    loadPortfolioAndBots();
  } catch (err) {
    toast(`Error: ${err.message}`);
  }
});

$('chartSymbol').addEventListener('change', loadChart);
$('chartTimeframe').addEventListener('change', loadChart);
$('refreshBtn').addEventListener('click', () => {
  loadPortfolioAndBots();
  loadTickers();
  loadChart();
});

$('scrapeNowBtn').addEventListener('click', async () => {
  const btn = $('scrapeNowBtn');
  btn.disabled = true;
  btn.textContent = 'Scraping...';
  try {
    const res = await api('/api/market/scrape', { method: 'POST', body: JSON.stringify({ mode: 'all' }) });
    toast(`Scraped ${res.tickersCount} tickers & ${res.newsCount} news headlines!`);
    await Promise.all([loadTickers(), loadIntelligence(false)]);
  } catch (err) {
    toast(`Scrape error: ${err.message}`);
  } finally {
    btn.disabled = false;
    btn.textContent = '↻ Refresh Scraped Data';
  }
});

$('webSearchForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const q = $('webSearchQuery').value.trim() || 'BTCUSDT';
  const btn = $('webSearchBtn');
  btn.disabled = true;
  btn.textContent = 'Searching...';
  $('webSearchResults').innerHTML = '<div class="muted">Searching live web via Python scraper...</div>';
  try {
    const data = await api(`/api/market/search?q=${encodeURIComponent(q)}&limit=10`);
    if (!data.results || !data.results.length) {
      $('webSearchResults').innerHTML = '<div class="muted">No results found.</div>';
    } else {
      $('webSearchResults').innerHTML = data.results
        .map((r) => {
          const cls = r.sentiment === 'bullish' ? 'pos' : r.sentiment === 'bearish' ? 'neg' : 'muted';
          return `<div class="log-line">
            <span class="${cls}">[${r.sentiment.toUpperCase()}]</span>
            <strong>[${r.source}]</strong>
            <a href="${r.url}" target="_blank" rel="noopener noreferrer" style="color:inherit;text-decoration:underline;">${r.title}</a>
          </div>`;
        })
        .join('');
    }
  } catch (err) {
    $('webSearchResults').innerHTML = `<div class="neg">Search error: ${err.message}</div>`;
  } finally {
    btn.disabled = false;
    btn.textContent = 'Search Live Web';
  }
});

// --- SSE Live Updates ---
function connectStream() {
  const es = new EventSource('/api/stream');
  es.addEventListener('connected', () => {
    $('streamBadge').textContent = '● Live Stream';
    $('streamBadge').className = 'badge badge-run';
  });
  es.addEventListener('trade', (ev) => {
    const t = JSON.parse(ev.data);
    toast(`${t.side} ${t.symbol} @ ${fmtUsd(t.price)}`);
    loadPortfolioAndBots();
  });
  es.addEventListener('tick', () => loadPortfolioAndBots());
  es.addEventListener('update', () => loadPortfolioAndBots());
  es.onerror = () => {
    $('streamBadge').textContent = 'Reconnecting...';
    $('streamBadge').className = 'badge badge-muted';
  };
}

// --- Boot ---
async function init() {
  const [health, strats] = await Promise.all([api('/api/health'), api('/api/strategies')]);
  state.symbols = health.symbols;
  state.strategies = strats.strategies;

  const symOptions = state.symbols.map((s) => `<option value="${s}">${s}</option>`).join('');
  $('botSymbol').innerHTML = symOptions;
  $('chartSymbol').innerHTML = symOptions;
  $('btSymbol').innerHTML = symOptions;

  renderStrategyParams();
  await Promise.all([loadTickers(), loadChart(), loadPortfolioAndBots(), loadSettings(), loadIntelligence(), loadExnessStatus()]);
  connectStream();
  setInterval(loadTickers, 3000);
  setInterval(loadChart, 5000);
  setInterval(loadExnessStatus, 2000);
  setInterval(() => loadIntelligence(false), 120000);
}

init().catch((err) => toast(`Init error: ${err.message}`));
