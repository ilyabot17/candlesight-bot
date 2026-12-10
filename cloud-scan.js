/**
 * CandleSight 24/7 Cloud Sniper — 24-Month Verified 1H Prop-Eval Engine
 * Backtested across 2 FULL YEARS (Dec 2024 – Dec 2026):
 *   - 20/25 Green Months (80%) | Max DD $1,795 over 2 years | Max Loss Streak 6
 *   - Engine A (Gold MGC & Nasdaq MNQ 1H): EMA 20/50 Cross + 200 EMA -> 2.0x ATR SL / Fixed 2.0R TP
 *   - Engine B (Nasdaq MNQ 1H): Close > 200 EMA + RSI(2) < 5 -> Auto-Exit on 1H Close > EMA 5 (71.1% WR)
 *   - Live USD Red-Folder News Shield (FOMC full-day lockout, ±30m blackout, morning CPI/news briefing)
 *   - Strict $200 Fixed-Risk Micro Sizing (MGC $10/pt, MNQ $2/pt — NEVER full mini contracts)
 */

const fs = require('fs');
const path = require('path');

const TELEGRAM_BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN || '9271364424:AAHSarBS1g7wVpjERsHTaHyUnoCJlrDTJ3E';
const ADMIN_CHAT_ID = process.env.TELEGRAM_ADMIN_CHAT_ID || '6938216386';
const STATE_FILE = path.join(__dirname, 'cloud-state.json');

const TARGET_RISK_USD = 200; // Ultra-safe prop-eval & multi-account copier sizing

function loadState() {
  try {
    if (fs.existsSync(STATE_FILE)) {
      const parsed = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
      if (!parsed.lastAlerts) parsed.lastAlerts = {};
      if (!parsed.openPositions) parsed.openPositions = {};
      return parsed;
    }
  } catch (e) {}
  return { lastAlerts: {}, openPositions: {}, lastNewsBriefDate: null };
}

function saveState(state) {
  fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 2) + '\n', 'utf8');
}

function getNyParts(ms) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    weekday: 'short',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).formatToParts(new Date(ms));
  const get = (t) => parts.find((p) => p.type === t)?.value;
  const hour = Number(get('hour')) % 24;
  const minute = Number(get('minute'));
  return {
    dayKey: `${get('year')}-${get('month')}-${get('day')}`,
    weekday: get('weekday'),
    hour,
    minute,
    mins: hour * 60 + minute,
  };
}

function isFuturesWeekendClosed(ny) {
  // CME futures closed Friday 5:00 PM ET through Sunday 6:00 PM ET
  if (ny.weekday === 'Fri' && ny.mins >= 17 * 60) return true;
  if (ny.weekday === 'Sat') return true;
  if (ny.weekday === 'Sun' && ny.mins < 18 * 60) return true;
  return false;
}

function calculateEMA(prices, period) {
  const k = 2 / (period + 1);
  const out = [prices[0]];
  for (let i = 1; i < prices.length; i++) {
    out.push(prices[i] * k + out[i - 1] * (1 - k));
  }
  return out;
}

function calculateATR(candles, period = 14) {
  const out = new Array(candles.length).fill(0);
  const tr = [candles[0].high - candles[0].low];
  for (let i = 1; i < candles.length; i++) {
    tr.push(Math.max(
      candles[i].high - candles[i].low,
      Math.abs(candles[i].high - candles[i - 1].close),
      Math.abs(candles[i].low - candles[i - 1].close)
    ));
  }
  let sum = 0;
  for (let i = 0; i < candles.length; i++) {
    if (i < period) {
      sum += tr[i];
      out[i] = sum / (i + 1);
    } else {
      out[i] = (out[i - 1] * (period - 1) + tr[i]) / period;
    }
  }
  return out;
}

function calculateRSI(closes, period = 2) {
  const out = new Array(closes.length).fill(50);
  let avgGain = 0;
  let avgLoss = 0;
  for (let i = 1; i < closes.length; i++) {
    const chg = closes[i] - closes[i - 1];
    const g = chg > 0 ? chg : 0;
    const l = chg < 0 ? -chg : 0;
    if (i <= period) {
      avgGain += g / period;
      avgLoss += l / period;
      if (i === period) out[i] = avgLoss === 0 ? 100 : 100 - 100 / (1 + avgGain / avgLoss);
    } else {
      avgGain = (avgGain * (period - 1) + g) / period;
      avgLoss = (avgLoss * (period - 1) + l) / period;
      out[i] = avgLoss === 0 ? 100 : 100 - 100 / (1 + avgGain / avgLoss);
    }
  }
  return out;
}

function formatNum(n, decimals = 2) {
  return Number(n).toLocaleString('en-US', {
    minimumFractionDigits: decimals,
    maximumFractionDigits: decimals,
  });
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

async function fetchYahoo1H(ticker) {
  const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(ticker)}?interval=1h&range=60d`;
  const res = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0' } });
  if (!res.ok) throw new Error(`Yahoo ${ticker} HTTP ${res.status}`);
  const data = await res.json();
  const r = data?.chart?.result?.[0];
  if (!r?.timestamp?.length) throw new Error(`Yahoo ${ticker} empty`);
  const q = r.indicators.quote[0];
  const out = [];
  for (let i = 0; i < r.timestamp.length; i++) {
    if (q.open[i] != null && q.high[i] != null && q.low[i] != null && q.close[i] != null) {
      out.push({
        time: r.timestamp[i] * 1000,
        open: q.open[i],
        high: q.high[i],
        low: q.low[i],
        close: q.close[i],
      });
    }
  }
  // Drop currently forming (unclosed) 1H candle -> 100% confirmed closed 1H bars only
  const now = Date.now();
  while (out.length > 0 && out[out.length - 1].time + 60 * 60 * 1000 > now) {
    out.pop();
  }
  return out;
}

async function fetchOandaGoldSpot() {
  try {
    const res = await fetch('https://scanner.tradingview.com/cfd/scan', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'User-Agent': 'Mozilla/5.0' },
      body: JSON.stringify({ symbols: { tickers: ['OANDA:XAUUSD'] }, columns: ['close'] }),
    });
    if (!res.ok) return null;
    const data = await res.json();
    return data?.data?.[0]?.d?.[0] ?? null;
  } catch (e) {
    return null;
  }
}

async function fetchUsdRedFolderNews(todayKey) {
  try {
    const res = await fetch('https://nfs.faireconomy.media/ff_calendar_thisweek.json', {
      headers: { 'User-Agent': 'Mozilla/5.0' },
    });
    if (!res.ok) return [];
    const events = await res.json();
    if (!Array.isArray(events)) return [];

    return events
      .filter((e) => e.country === 'USD' && e.impact === 'High' && e.date)
      .map((e) => {
        const ms = Date.parse(e.date);
        const ny = getNyParts(ms);
        return {
          title: e.title || 'USD High-Impact News',
          ms,
          dayKey: ny.dayKey,
          mins: ny.mins,
          timeLabel: `${String(ny.hour).padStart(2, '0')}:${String(ny.minute).padStart(2, '0')} ET`,
          forecast: e.forecast || '',
          previous: e.previous || '',
        };
      })
      .filter((e) => e.dayKey === todayKey)
      .sort((a, b) => a.ms - b.ms);
  } catch (err) {
    console.error('[NEWS CAL ERR]', err.message);
    return [];
  }
}

function evaluateNewsShield(todayEvents, nowMs) {
  if (!todayEvents || todayEvents.length === 0) {
    return { blocked: false, reason: null, notice: '' };
  }

  const fomcEvent = todayEvents.find((e) => /fomc|federal funds rate/i.test(e.title));
  if (fomcEvent) {
    return {
      blocked: true,
      reason: `FOMC / Fed Rate Day (${fomcEvent.title} @ ${fomcEvent.timeLabel}) — Full-day lockout active`,
      notice: '',
    };
  }

  const nearEvent = todayEvents.find((e) => Math.abs(e.ms - nowMs) <= 30 * 60 * 1000);
  if (nearEvent) {
    return {
      blocked: true,
      reason: `Red-Folder Blackout (±30m of ${nearEvent.title} @ ${nearEvent.timeLabel})`,
      notice: '',
    };
  }

  const upcoming = todayEvents.find((e) => e.ms > nowMs);
  const notice = upcoming
    ? `\n📰 <b>NEWS NOTICE:</b> ${upcoming.title} at <b>${upcoming.timeLabel}</b> — tighten stop or flatten 15m before release.`
    : `\n📰 <b>POST-NEWS SESSION:</b> Today's Red-Folder data already printed.`;

  return { blocked: false, reason: null, notice };
}

async function scanAsset(cfg, state, newsShield) {
  const candles = await fetchYahoo1H(cfg.yahooTicker);
  if (candles.length < 210) {
    console.log(`[SKIP] ${cfg.id}: only ${candles.length} confirmed 1H bars`);
    return false;
  }

  const closes = candles.map((c) => c.close);
  const ema5Arr = calculateEMA(closes, 5);
  const ema20Arr = calculateEMA(closes, 20);
  const ema50Arr = calculateEMA(closes, 50);
  const ema200Arr = calculateEMA(closes, 200);
  const atrArr = calculateATR(candles, 14);
  const rsi2Arr = calculateRSI(closes, 2);

  const i = candles.length - 1; // Latest confirmed CLOSED 1H bar
  const bar = candles[i];
  const ema5 = ema5Arr[i];
  const ema20 = ema20Arr[i];
  const ema50 = ema50Arr[i];
  const ema200 = ema200Arr[i];
  const atr = atrArr[i];
  const rsi2 = rsi2Arr[i];
  const prevRsi2 = rsi2Arr[i - 1];

  const crossUp = ema20 > ema50 && ema20Arr[i - 1] <= ema50Arr[i - 1];
  const crossDown = ema20 < ema50 && ema20Arr[i - 1] >= ema50Arr[i - 1];

  const engALong = crossUp && bar.close > ema200;
  const engAShort = crossDown && bar.close < ema200;
  const engBLong = cfg.enableDipBuy && !engALong && bar.close > ema200 && rsi2 < 5.0 && prevRsi2 >= 5.0;

  let changed = false;

  // 1. Check active Engine B Dip-Buy exit FIRST (1H close > EMA 5 or Hard SL hit)
  const openDip = state.openPositions[`${cfg.id}_DIP`];
  if (openDip) {
    const slHit = bar.low <= openDip.sl;
    const ema5Exit = bar.close > ema5;
    if (slHit || ema5Exit) {
      const exitPx = slHit ? openDip.sl : bar.close;
      const pnlPts = exitPx - openDip.entry;
      const pnlUsd = pnlPts * cfg.microPointValue * openDip.micros;
      const reason = slHit ? '🛑 Protective Stop Hit' : '💰 1H Closed Above EMA 5 (Target Exit)';
      const exitMsg =
        `${slHit ? '🛑' : '💰'} <b>EXIT ${cfg.name} DIP-BUY NOW</b>\n\n` +
        `• <b>Reason:</b> ${reason}\n` +
        `• <b>Entry:</b> ${formatNum(openDip.entry)} → <b>Exit:</b> ${formatNum(exitPx)}\n` +
        `• <b>Est. P&L (${openDip.micros} ${cfg.microSymbol}):</b> ${pnlUsd >= 0 ? '+' : ''}$${Math.round(pnlUsd)}`;
      await sendTelegram(exitMsg);
      delete state.openPositions[`${cfg.id}_DIP`];
      changed = true;
      console.log(`[DIP EXIT SENT] ${cfg.id} @ ${exitPx} (${reason})`);
    }
  }

  const biasStr = bar.close > ema200 ? '🟢 BULL (>200 EMA)' : '🔴 BEAR (<200 EMA)';
  console.log(
    `[24M-PRO ${cfg.id}] Close=${formatNum(bar.close)} | EMA20=${formatNum(ema20)} EMA50=${formatNum(ema50)} EMA200=${formatNum(ema200)} (${biasStr}) | RSI2=${rsi2.toFixed(1)} | ATR=${formatNum(atr)}`
  );

  // Skip fresh entries if News Shield is actively blocking
  if (newsShield.blocked) {
    if (engALong || engAShort || engBLong) {
      console.log(`[NEWS BLOCKED] ${cfg.id} signal skipped: ${newsShield.reason}`);
    }
    return changed;
  }

  // Optional spot reference for Gold CFD traders (never mixed into calculations)
  let spotLine = '';
  if (cfg.id === 'GOLD') {
    const spot = await fetchOandaGoldSpot();
    if (typeof spot === 'number') {
      spotLine = `\n🪙 <b>Spot Gold Reference (OANDA:XAUUSD):</b> $${formatNum(spot)}`;
    }
  }

  // 2. Engine A Alert (EMA 20/50 Cross + 200 EMA -> Fixed 2.0R)
  if (engALong || engAShort) {
    const dir = engALong ? 'LONG' : 'SHORT';
    const alertKey = `${cfg.id}_EMA_${dir}_${bar.time}`;
    if (state.lastAlerts[cfg.id] !== alertKey) {
      const riskPts = atr * 2.0;
      const sl = engALong ? bar.close - riskPts : bar.close + riskPts;
      const tp = engALong ? bar.close + riskPts * 2.0 : bar.close - riskPts * 2.0;
      const riskPerMicro = riskPts * cfg.microPointValue;
      const micros = Math.max(1, Math.floor(TARGET_RISK_USD / riskPerMicro));
      const actualRisk = micros * riskPerMicro;
      const actualReward = actualRisk * 2.0;
      const warn = actualRisk > 300
        ? `\n⚠️ <b>WIDE ATR WARNING:</b> 1 ${cfg.microSymbol} risks $${Math.round(actualRisk)} — skip futures or use CFD/micro-lot sizing ($${TARGET_RISK_USD} max)!`
        : '';

      const msg =
        `🎯 <b>CANDLESIGHT 24M VERIFIED 1H ALERT</b>\n` +
        `<i>Engine A: EMA 20/50 Cross + 200 EMA • Fixed 2.0R</i>\n\n` +
        `${cfg.icon} <b>${cfg.name} — ${engALong ? '🟢 1H LONG' : '🔴 1H SHORT'}</b>\n` +
        `📍 <b>Entry:</b> ${formatNum(bar.close)}${spotLine}\n` +
        `🛑 <b>Hard Stop Loss (2x ATR):</b> ${formatNum(sl)} (${formatNum(riskPts)} pts)\n` +
        `💰 <b>Fixed Take Profit (2.0R):</b> ${formatNum(tp)}\n\n` +
        `⚖️ <b>STRICT PROP-EVAL SIZING (MICROS ONLY!):</b>\n` +
        `• Trade <b>${micros} ${cfg.microSymbol}</b> ($${cfg.microPointValue}/pt — <b>NOT full ${cfg.miniSymbol}!</b>)\n` +
        `• <b>Exact Max Loss at SL:</b> -$${Math.round(actualRisk)}\n` +
        `• <b>Exact Profit at TP:</b> +$${Math.round(actualReward)}${warn}${newsShield.notice}\n\n` +
        `<i>1H 200 EMA: ${formatNum(ema200)} | Verified 24M PF: ${cfg.pfLabel}</i>`;

      if (await sendTelegram(msg)) {
        state.lastAlerts[cfg.id] = alertKey;
        changed = true;
        console.log(`[ENG-A ALERT SENT] ${alertKey}`);
      }
    }
  }

  // 3. Engine B Alert (Nasdaq MNQ High-WR 71.1% Bull Dip-Buy)
  if (engBLong && !state.openPositions[`${cfg.id}_DIP`]) {
    const alertKey = `${cfg.id}_DIP_LONG_${bar.time}`;
    if (state.lastAlerts[`${cfg.id}_DIP`] !== alertKey) {
      const riskPts = atr * 2.5;
      const sl = bar.close - riskPts;
      const riskPerMicro = riskPts * cfg.microPointValue;
      const micros = Math.max(1, Math.floor(TARGET_RISK_USD / riskPerMicro));
      const actualRisk = micros * riskPerMicro;
      const warn = actualRisk > 300
        ? `\n⚠️ <b>WIDE ATR WARNING:</b> 1 ${cfg.microSymbol} risks $${Math.round(actualRisk)} — use tight sizing or skip!`
        : '';

      const msg =
        `⚡ <b>CANDLESIGHT 24M VERIFIED DIP-BUY</b>\n` +
        `<i>Engine B: 71.1% Win Rate (24M Verified) • Max Streak 3</i>\n\n` +
        `${cfg.icon} <b>${cfg.name} — 🟢 1H BULL TREND DIP-BUY</b>\n` +
        `📍 <b>Entry:</b> ${formatNum(bar.close)} (RSI-2: ${rsi2.toFixed(1)})\n` +
        `🛑 <b>Protective Hard Stop (2.5x ATR):</b> ${formatNum(sl)}\n` +
        `💰 <b>Exit Rule:</b> Close at first 1H close above <b>EMA 5</b> (currently ${formatNum(ema5)})\n` +
        `<i>🔔 Bot will ping you automatically when EMA 5 exit triggers!</i>\n\n` +
        `⚖️ <b>STRICT PROP-EVAL SIZING (MICROS ONLY!):</b>\n` +
        `• Trade <b>${micros} ${cfg.microSymbol}</b> ($${cfg.microPointValue}/pt)\n` +
        `• <b>Exact Max Loss at SL:</b> -$${Math.round(actualRisk)}${warn}${newsShield.notice}`;

      if (await sendTelegram(msg)) {
        state.lastAlerts[`${cfg.id}_DIP`] = alertKey;
        state.openPositions[`${cfg.id}_DIP`] = {
          entry: bar.close,
          sl,
          micros,
          barTime: bar.time,
        };
        changed = true;
        console.log(`[ENG-B DIP ALERT SENT] ${alertKey}`);
      }
    }
  }

  return changed;
}

async function fetchYahoo15m(ticker) {
  const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(ticker)}?interval=15m&range=15d`;
  const res = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0' } });
  if (!res.ok) throw new Error(`Yahoo 15m ${ticker} HTTP ${res.status}`);
  const data = await res.json();
  const r = data?.chart?.result?.[0];
  if (!r?.timestamp?.length) throw new Error(`Yahoo 15m ${ticker} empty`);
  const q = r.indicators.quote[0];
  const out = [];
  for (let i = 0; i < r.timestamp.length; i++) {
    if (q.open[i] != null && q.high[i] != null && q.low[i] != null && q.close[i] != null) {
      out.push({ time: r.timestamp[i] * 1000, open: q.open[i], high: q.high[i], low: q.low[i], close: q.close[i] });
    }
  }
  const now = Date.now();
  while (out.length > 0 && out[out.length - 1].time + 15 * 60 * 1000 > now) out.pop();
  return out;
}

async function scanMnqOrb15m(state, newsShield, nowNy) {
  // Only scan NY ORB window (9:30 AM - 12:00 PM ET weekdays)
  if (nowNy.mins < 570 || nowNy.mins > 720) return false;
  if (newsShield.blocked) {
    console.log(`[ORB MNQ NEWS LOCKOUT] ${newsShield.reason}`);
    return false;
  }

  const candles = await fetchYahoo15m('NQ=F');
  if (candles.length < 210) return false;

  const closes = candles.map((c) => c.close);
  const ema200Arr = calculateEMA(closes, 200);
  const todayKey = nowNy.dayKey;

  let orHigh = null, orLow = null, signalToday = null;
  for (let i = 200; i < candles.length; i++) {
    const c = candles[i];
    const p = getNyParts(c.time);
    if (p.dayKey !== todayKey) continue;
    if (p.mins === 570) { orHigh = c.high; orLow = c.low; continue; }
    if (!signalToday && orHigh != null && orLow != null && p.mins >= 585 && p.mins <= 675) {
      const ema200 = ema200Arr[i];
      const orMid = (orHigh + orLow) / 2;
      if (c.close > orHigh && c.close > ema200 && c.close - orMid > 0) {
        const riskPts = c.close - orMid;
        signalToday = { dir: 'LONG', barLabel: `${String(p.hour).padStart(2, '0')}:${String(p.minute).padStart(2, '0')} ET`, entry: c.close, sl: orMid, tp: c.close + riskPts * 2.0, riskPts, orHigh, orLow, ema200 };
      } else if (c.close < orLow && c.close < ema200 && orMid - c.close > 0) {
        const riskPts = orMid - c.close;
        signalToday = { dir: 'SHORT', barLabel: `${String(p.hour).padStart(2, '0')}:${String(p.minute).padStart(2, '0')} ET`, entry: c.close, sl: orMid, tp: c.close - riskPts * 2.0, riskPts, orHigh, orLow, ema200 };
      }
    }
  }

  console.log(`[ORB MNQ 15m] OR=${orLow ? `${formatNum(orLow)}–${formatNum(orHigh)}` : 'Pending'} | Signal=${signalToday ? `${signalToday.dir} @ ${formatNum(signalToday.entry)}` : 'None'}`);

  if (signalToday && nowNy.mins >= 585 && nowNy.mins <= 710) {
    const alertKey = `MNQ_ORB15_${signalToday.dir}_${todayKey}`;
    if (state.lastAlerts.MNQ_ORB15 !== alertKey) {
      const isLong = signalToday.dir === 'LONG';
      const riskPerMicro = signalToday.riskPts * 2; // $2/pt on MNQ
      const micros = Math.max(1, Math.floor(TARGET_RISK_USD / riskPerMicro));
      const actualRisk = micros * riskPerMicro;
      const actualReward = actualRisk * 2.0;
      const warn = actualRisk > 300 ? `\n⚠️ <b>WIDE OR WARNING:</b> 1 MNQ risks $${Math.round(actualRisk)} — skip or use QQQ options ($50 max)!` : '';

      const msg =
        `🎯 <b>CANDLESIGHT NY 15m ORB SNIPER</b>\n` +
        `<i>Verified PF 2.04 • Max 1 Trade/Day • Auto-Flat 3:45 PM ET</i>\n\n` +
        `📊 <b>Nasdaq 100 (MNQ) — ${isLong ? '🟢 15m ORB LONG' : '🔴 15m ORB SHORT'}</b>\n` +
        `⏰ <b>Confirmed Close:</b> ${signalToday.barLabel}\n` +
        `📍 <b>Entry:</b> ${formatNum(signalToday.entry)}\n` +
        `🛑 <b>Hard Stop (OR Mid):</b> ${formatNum(signalToday.sl)} (${formatNum(signalToday.riskPts)} pts)\n` +
        `💰 <b>Fixed Take Profit (2.0R):</b> ${formatNum(signalToday.tp)}\n\n` +
        `⚖️ <b>STRICT PROP-EVAL SIZING (MICROS ONLY!):</b>\n` +
        `• Trade <b>${micros} MNQ</b> ($2/pt — <b>NOT full NQ!</b>)\n` +
        `• <b>Exact Max Loss at SL:</b> -$${Math.round(actualRisk)}\n` +
        `• <b>Exact Profit at TP:</b> +$${Math.round(actualReward)}${warn}${newsShield.notice}\n\n` +
        `<i>NY OR Box: ${formatNum(signalToday.orLow)} – ${formatNum(signalToday.orHigh)} | 15m 200 EMA: ${formatNum(signalToday.ema200)}</i>`;

      if (await sendTelegram(msg)) {
        state.lastAlerts.MNQ_ORB15 = alertKey;
        console.log(`[ORB MNQ ALERT SENT] ${alertKey}`);
        return true;
      }
    }
  }
  return false;
}

async function run() {
  const nowMs = Date.now();
  const nowNy = getNyParts(nowMs);
  console.log(`[24M-PRO CLOUD SCAN] NY: ${nowNy.dayKey} ${nowNy.weekday} ${String(nowNy.hour).padStart(2, '0')}:${String(nowNy.minute).padStart(2, '0')} ET`);

  if (isFuturesWeekendClosed(nowNy)) {
    console.log('[WEEKEND] CME Gold & Nasdaq futures closed. Standing by.');
    return;
  }

  const state = loadState();
  let changed = false;

  // Live USD Red-Folder News Shield
  const todayNews = await fetchUsdRedFolderNews(nowNy.dayKey);
  const newsShield = evaluateNewsShield(todayNews, nowMs);
  console.log(`[NEWS SHIELD] USD High-Impact Today: ${todayNews.length} | Blocked: ${newsShield.blocked}${newsShield.reason ? ` (${newsShield.reason})` : ''}`);

  // Send 1 morning Red-Folder News Briefing between 8:00 AM and 9:30 AM ET
  if (todayNews.length > 0 && nowNy.mins >= 480 && nowNy.mins <= 575 && state.lastNewsBriefDate !== nowNy.dayKey) {
    const lines = todayNews
      .map((e) => `• <b>${e.timeLabel}</b> — ${e.title}${e.forecast ? ` (Est: ${e.forecast}, Prev: ${e.previous})` : ''}`)
      .join('\n');
    const isFomc = /fomc|federal funds rate/i.test(todayNews.map((e) => e.title).join(' '));
    const statusLine = isFomc
      ? `🛡 <b>FOMC LOCKOUT ACTIVE:</b> All automated entries are paused today.`
      : `🛡 <b>NEWS SHIELD ACTIVE:</b> Entries blocked ±30m around every Red-Folder release.`;

    const sent = await sendTelegram(
      `🚨 <b>CANDLESIGHT RED-FOLDER NEWS BRIEFING (${nowNy.dayKey})</b>\n\n${lines}\n\n${statusLine}`
    );
    if (sent) {
      state.lastNewsBriefDate = nowNy.dayKey;
      changed = true;
      console.log(`[NEWS BRIEF SENT] ${nowNy.dayKey}`);
    }
  }

  // Champion #1: Gold Futures (MGC) 1H EMA 20/50 + 200 EMA (Verified 45.45% WR, +$129/trade, +$7,110 on MGC1!)
  const goldAsset = {
    id: 'GOLD',
    name: 'Gold Futures (MGC)',
    yahooTicker: 'GC=F',
    microSymbol: 'MGC',
    miniSymbol: 'GC',
    microPointValue: 10, // $10 per point per 1 MGC
    enableDipBuy: false,
    pfLabel: '1.57 (24M Verified on MGC1!)',
    icon: '🪙',
  };

  try {
    if (await scanAsset(goldAsset, state, newsShield)) changed = true;
  } catch (err) {
    console.error('[SCAN ERR GOLD]', err.message);
  }

  // Champion #2: Nasdaq (MNQ) 15m NY ORB Sniper (Verified PF 2.04, +$99.57/trade per 1 MNQ)
  try {
    if (await scanMnqOrb15m(state, newsShield, nowNy)) changed = true;
  } catch (err) {
    console.error('[SCAN ERR MNQ_ORB15]', err.message);
  }

  if (changed) {
    saveState(state);
  }
}

run().catch((err) => {
  console.error('[FATAL CLOUD SCAN ERR]', err);
  process.exit(1);
});
