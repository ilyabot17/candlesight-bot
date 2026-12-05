/**
 * CandleSight 24/7 TRUE CLOUD Scanner (GitHub Actions Serverless Cron)
 * Runs 100% in the cloud — works even when your laptop is closed or on a plane.
 *
 * - Crypto (BTC, ETH, SOL): Exact Binance 1H candles via data-api.binance.vision (1:1 TradingView BINANCE:* match)
 * - Gold (OANDA:XAUUSD) & Nasdaq (NASDAQ:QQQ): Exact TradingView 1H (|60) official scanner endpoints
 * - Deduplicated via cloud-state.json so every confirmed 1H LONG or SHORT fires ONCE with zero spam.
 */

const fs = require('fs');
const path = require('path');

const TELEGRAM_BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN || '9271364424:AAHSarBS1g7wVpjERsHTaHyUnoCJlrDTJ3E';
const ADMIN_CHAT_ID = process.env.TELEGRAM_ADMIN_CHAT_ID || '6938216386';
const STATE_FILE = path.join(__dirname, 'cloud-state.json');
const TARGET_RISK_USD = 50;

function loadState() {
  try {
    if (fs.existsSync(STATE_FILE)) {
      return JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
    }
  } catch (e) {}
  return { lastAlerts: {}, lastHeartbeatDate: null };
}

function saveState(state) {
  fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 2) + '\n', 'utf8');
}

function isWeekendShieldActive() {
  const now = new Date();
  const estString = now.toLocaleString('en-US', { timeZone: 'America/New_York' });
  const estDate = new Date(estString);
  const day = estDate.getDay(); // 0=Sun, 5=Fri, 6=Sat
  const hour = estDate.getHours();
  if (day === 5 && hour >= 17) return true;
  if (day === 6) return true;
  if (day === 0 && hour < 18) return true;
  return false;
}

function formatPrice(p) {
  if (p >= 1000) return '$' + p.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  if (p >= 1) return '$' + p.toFixed(2);
  return '$' + p.toFixed(4);
}

function calculateEMA(prices, period) {
  const k = 2 / (period + 1);
  const ema = [prices[0]];
  for (let i = 1; i < prices.length; i++) {
    ema.push(prices[i] * k + ema[i - 1] * (1 - k));
  }
  return ema;
}

function calculateATR(highs, lows, closes, period = 14) {
  const atr = new Array(closes.length).fill(0);
  const trs = [highs[0] - lows[0]];
  for (let i = 1; i < closes.length; i++) {
    trs.push(Math.max(
      highs[i] - lows[i],
      Math.abs(highs[i] - closes[i - 1]),
      Math.abs(lows[i] - closes[i - 1])
    ));
  }
  let sum = 0;
  for (let i = 0; i < closes.length; i++) {
    if (i < period) {
      sum += trs[i];
      atr[i] = sum / (i + 1);
    } else {
      atr[i] = (atr[i - 1] * (period - 1) + trs[i]) / period;
    }
  }
  return atr;
}

async function sendTelegram(text) {
  const res = await fetch(`https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/sendMessage`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      chat_id: ADMIN_CHAT_ID,
      text,
      parse_mode: 'HTML',
      disable_web_page_preview: true,
    }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.ok) {
    console.error('[TG ERR]', res.status, JSON.stringify(data));
    return false;
  }
  return true;
}

async function fetchBinance1H(symbol) {
  const url = `https://data-api.binance.vision/api/v3/klines?symbol=${symbol}&interval=1h&limit=250`;
  const res = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0' } });
  if (!res.ok) throw new Error(`Binance ${symbol} HTTP ${res.status}`);
  const rows = await res.json();
  if (!Array.isArray(rows) || rows.length < 220) throw new Error(`Binance ${symbol} insufficient candles`);
  // Drop the last element (currently forming unclosed 1H candle) -> 100% confirmed closed 1H bars
  return rows.slice(0, -1).map(r => ({
    time: Number(r[0]),
    open: Number(r[1]),
    high: Number(r[2]),
    low: Number(r[3]),
    close: Number(r[4]),
    vol: Number(r[5]),
  }));
}

async function fetchTradingView1H(endpoint, tickers) {
  const res = await fetch(endpoint, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)'
    },
    body: JSON.stringify({
      symbols: { tickers },
      columns: [
        'close|60', 'open|60', 'high|60', 'low|60', 'close[1]|60',
        'EMA50|60', 'EMA200|60', 'ATR|60',
        'DonchCh20.Upper[1]|60', 'DonchCh20.Lower[1]|60',
        'change'
      ]
    })
  });
  if (!res.ok) return {};
  const data = await res.json();
  const map = {};
  (data?.data || []).forEach(item => {
    const [
      close60, open60, high60, low60, prevClose60,
      ema50, ema200, atr60, prevDonchHigh, prevDonchLow, change
    ] = item.d || [];
    map[item.s] = {
      close: close60,
      open: open60,
      high: high60,
      low: low60,
      prevClose: prevClose60,
      ema50,
      ema200,
      atr: atr60,
      prevDonchHigh,
      prevDonchLow,
      change: Number(change?.toFixed(2)) || 0,
    };
  });
  return map;
}

function formatAlertMessage({ icon, name, tvTicker, type, entry, triggerLevel, sl, trailStop, tp1, tp2, ema200, risk, unit, optionTicker }) {
  const isLong = type === 'BUY';
  const badge = isLong ? '🟢 1H BULLISH BREAKOUT (LONG)' : '🔴 1H BEARISH BREAKDOWN (SHORT)';
  const optionType = isLong ? 'CALL' : 'PUT';
  const rawUnits = risk > 0 ? TARGET_RISK_USD / risk : 0;
  const sizeStr = rawUnits >= 1 ? `${rawUnits.toFixed(1)} ${unit}` : `${rawUnits.toFixed(3)} ${unit}`;

  return (
    `☁️ <b>CANDLESIGHT 24/7 CLOUD 1H ALERT</b>\n\n` +
    `${icon} <b>${name} — ${badge}</b>\n` +
    `📍 <b>Entry:</b> ${formatPrice(entry)} (20H Trigger: ${formatPrice(triggerLevel)})\n` +
    `🛡 <b>Initial Stop (2x ATR):</b> ${formatPrice(sl)}\n` +
    `📈 <b>3x ATR Trail Stop:</b> ${formatPrice(trailStop)}\n` +
    `🎯 <b>Target 1 (+1.5R):</b> ${formatPrice(tp1)}\n` +
    `🎯 <b>Target 2 (+3.0R Runner):</b> ${formatPrice(tp2)}\n\n` +
    `🎯 <b>DEFINED-RISK OPTIONS:</b>\n` +
    `• Buy 3–5 DTE <b>${optionTicker} ${optionType}</b> ($35–$50 max risk)\n\n` +
    `⚖️ <b>SPOT / MICRO SIZING (~$${TARGET_RISK_USD} max risk):</b>\n` +
    `• Size: <b>${sizeStr}</b>\n\n` +
    `<i>Confirmed 1H Feed: ${tvTicker} | 200 EMA: ${formatPrice(ema200)}</i>`
  );
}

async function run() {
  const state = loadState();
  let stateChanged = false;
  const summaryLines = [];

  // 1. Scan Crypto 24/7 using exact Binance 1H closed candles (1:1 TradingView BINANCE:*)
  const cryptoTargets = [
    { id: 'BTC', name: 'Bitcoin', binance: 'BTCUSDT', tvTicker: 'BINANCE:BTCUSDT', icon: '₿', unit: 'BTC', optionTicker: 'IBIT' },
    { id: 'ETH', name: 'Ethereum', binance: 'ETHUSDT', tvTicker: 'BINANCE:ETHUSDT', icon: 'Ξ', unit: 'ETH', optionTicker: 'ETHA' },
    { id: 'SOL', name: 'Solana', binance: 'SOLUSDT', tvTicker: 'BINANCE:SOLUSDT', icon: '◎', unit: 'SOL', optionTicker: 'SOL' },
  ];

  for (const t of cryptoTargets) {
    try {
      const candles = await fetchBinance1H(t.binance);
      const closes = candles.map(c => c.close);
      const highs = candles.map(c => c.high);
      const lows = candles.map(c => c.low);
      const ema200Arr = calculateEMA(closes, 200);
      const ema50Arr = calculateEMA(closes, 50);
      const atrArr = calculateATR(highs, lows, closes, 14);

      const i = candles.length - 1; // Last confirmed CLOSED 1H bar
      const bar = candles[i];
      const prevBar = candles[i - 1];
      const ema200 = ema200Arr[i];
      const ema50 = ema50Arr[i];
      const atr = atrArr[i];

      // Exact Pine Script: ta.highest(high, 20)[1] and ta.lowest(low, 20)[1]
      const highest20H = Math.max(...highs.slice(i - 20, i));
      const lowest20H = Math.min(...lows.slice(i - 20, i));

      const bullTrend = bar.close > ema200;
      const bearTrend = bar.close < ema200;
      const longBreak = bar.close > highest20H && prevBar.close <= highest20H && bullTrend;
      const shortBreak = bar.close < lowest20H && prevBar.close >= lowest20H && bearTrend;

      const bias = longBreak
        ? '🟢 1H LONG BREAKOUT'
        : shortBreak
        ? '🔴 1H SHORT BREAKDOWN'
        : bar.close > ema200 && bar.close > ema50
        ? '🟢 1H BULLISH'
        : bar.close < ema200 && bar.close < ema50
        ? '🔴 1H BEARISH'
        : '⚪️ 1H CONSOLIDATING';

      summaryLines.push(`${t.id}=${formatPrice(bar.close)} (${bias}) [20H: ${formatPrice(lowest20H)}–${formatPrice(highest20H)}]`);

      if (longBreak || shortBreak) {
        const type = longBreak ? 'BUY' : 'SHORT';
        const alertKey = `${t.id}_${type}_${bar.time}`;
        if (state.lastAlerts[t.id] !== alertKey) {
          const risk = atr * 2.0;
          const entry = bar.close;
          const sl = longBreak ? entry - risk : entry + risk;
          const trailStop = longBreak ? entry - atr * 3.0 : entry + atr * 3.0;
          const tp1 = longBreak ? entry + risk * 1.5 : entry - risk * 1.5;
          const tp2 = longBreak ? entry + risk * 3.0 : entry - risk * 3.0;
          const triggerLevel = longBreak ? highest20H : lowest20H;

          const msg = formatAlertMessage({
            icon: t.icon, name: t.name, tvTicker: t.tvTicker, type,
            entry, triggerLevel, sl, trailStop, tp1, tp2, ema200, risk,
            unit: t.unit, optionTicker: t.optionTicker
          });

          const sent = await sendTelegram(msg);
          if (sent) {
            state.lastAlerts[t.id] = alertKey;
            stateChanged = true;
            console.log(`[CLOUD ALERT SENT] ${alertKey} @ ${entry}`);
          }
        }
      }
    } catch (err) {
      console.error(`[CRYPTO SCAN ERR] ${t.id}:`, err.message);
    }
  }

  // 2. Scan Gold (OANDA:XAUUSD) & Nasdaq (NASDAQ:QQQ) via TradingView 1H (|60)
  const [cfd, america] = await Promise.all([
    fetchTradingView1H('https://scanner.tradingview.com/cfd/scan', ['OANDA:XAUUSD']),
    fetchTradingView1H('https://scanner.tradingview.com/america/scan', ['NASDAQ:QQQ']),
  ]);
  const tvMap = { ...cfd, ...america };

  const tvTargets = [
    { id: 'GOLD', name: 'Gold (Spot)', tvTicker: 'OANDA:XAUUSD', icon: '🪙', unit: 'XAU', optionTicker: 'GLD' },
    { id: 'QQQ', name: 'Nasdaq 100 ETF', tvTicker: 'NASDAQ:QQQ', icon: '📊', unit: 'QQQ', optionTicker: 'QQQ' },
  ];

  const weekend = isWeekendShieldActive();
  const hourBucket = Math.floor(Date.now() / 3600000);

  for (const t of tvTargets) {
    const q = tvMap[t.tvTicker];
    if (!q || typeof q.close !== 'number' || typeof q.prevClose !== 'number' || typeof q.ema200 !== 'number') {
      continue;
    }
    const bullTrend = q.close > q.ema200;
    const bearTrend = q.close < q.ema200;
    const longBreak = q.close > q.prevDonchHigh && q.prevClose <= q.prevDonchHigh && bullTrend;
    const shortBreak = q.close < q.prevDonchLow && q.prevClose >= q.prevDonchLow && bearTrend;

    const bias = longBreak
      ? '🟢 1H LONG BREAKOUT'
      : shortBreak
      ? '🔴 1H SHORT BREAKDOWN'
      : q.close > q.ema200 && q.close > (q.ema50 ?? q.close)
      ? '🟢 1H BULLISH'
      : q.close < q.ema200 && q.close < (q.ema50 ?? q.close)
      ? '🔴 1H BEARISH'
      : '⚪️ 1H CONSOLIDATING';

    summaryLines.push(`${t.id}=${formatPrice(q.close)} (${bias})${weekend ? ' [WKND]' : ''}`);

    if (!weekend && (longBreak || shortBreak)) {
      const type = longBreak ? 'BUY' : 'SHORT';
      const alertKey = `${t.id}_${type}_${hourBucket}`;
      if (state.lastAlerts[t.id] !== alertKey) {
        const atr = (typeof q.atr === 'number' && q.atr > 0) ? q.atr : q.close * 0.005;
        const risk = atr * 2.0;
        const entry = q.close;
        const sl = longBreak ? entry - risk : entry + risk;
        const trailStop = longBreak ? entry - atr * 3.0 : entry + atr * 3.0;
        const tp1 = longBreak ? entry + risk * 1.5 : entry - risk * 1.5;
        const tp2 = longBreak ? entry + risk * 3.0 : entry - risk * 3.0;
        const triggerLevel = longBreak ? q.prevDonchHigh : q.prevDonchLow;

        const msg = formatAlertMessage({
          icon: t.icon, name: t.name, tvTicker: t.tvTicker, type,
          entry, triggerLevel, sl, trailStop, tp1, tp2, ema200: q.ema200, risk,
          unit: t.unit, optionTicker: t.optionTicker
        });

        const sent = await sendTelegram(msg);
        if (sent) {
          state.lastAlerts[t.id] = alertKey;
          stateChanged = true;
          console.log(`[CLOUD ALERT SENT] ${alertKey} @ ${entry}`);
        }
      }
    }
  }

  console.log(`[CLOUD SCAN ${new Date().toISOString()}] ${summaryLines.join(' | ')}`);

  if (stateChanged) {
    saveState(state);
  }
}

run().catch(err => {
  console.error('[FATAL CLOUD SCAN ERR]', err);
  process.exit(1);
});
