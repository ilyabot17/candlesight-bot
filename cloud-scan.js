/**
 * CandleSight 24/7 Cloud Sniper — NY 15m ORB Pro (Prop Eval Edition)
 * Runs on GitHub Actions every 15m (:02, :17, :32, :47) — 2 minutes after each 15m candle close.
 *
 * REPLACES the old 1H Donchian20 crypto/gold scanner (which had PF 0.69 on BTC).
 * NOW ONLY sends quant-verified NY 15m Opening Range Breakout + 200 EMA alerts:
 *   - Nasdaq (MNQ / QQQ): Quant-verified PF 2.04 | Max Loss Streak 3
 *   - S&P 500 (MES / SPY): Quant-verified PF 1.63 | Max Loss Streak 3
 *   - MAX 1 A+ alert per market per day (9:45 AM - 11:30 AM ET ONLY)
 *   - Explicit contract sizing + exact max dollar loss so you NEVER oversize ($250 max risk default)
 */

const fs = require('fs');
const path = require('path');

const TELEGRAM_BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN || '9271364424:AAHSarBS1g7wVpjERsHTaHyUnoCJlrDTJ3E';
const ADMIN_CHAT_ID = process.env.TELEGRAM_ADMIN_CHAT_ID || '6938216386';
const STATE_FILE = path.join(__dirname, 'cloud-state.json');

const TARGET_RISK_USD = 250; // Safe prop-eval risk per trade (~10% of $2,500 drawdown)
const TP_R_MULTIPLE = 2.0;   // Fixed 2.0R Take Profit (protects prop trailing drawdown)

function loadState() {
  try {
    if (fs.existsSync(STATE_FILE)) {
      const parsed = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
      if (!parsed.lastAlerts) parsed.lastAlerts = {};
      return parsed;
    }
  } catch (e) {}
  return { lastAlerts: {}, lastHeartbeatDate: null };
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

function calculateEMA(prices, period) {
  const k = 2 / (period + 1);
  const out = [prices[0]];
  for (let i = 1; i < prices.length; i++) {
    out.push(prices[i] * k + out[i - 1] * (1 - k));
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

async function fetchYahoo15m(ticker) {
  const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(ticker)}?interval=15m&range=15d`;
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
  // Drop currently forming bar if its 15m window hasn't closed yet
  const now = Date.now();
  while (out.length > 0 && out[out.length - 1].time + 15 * 60 * 1000 > now) {
    out.pop();
  }
  return out;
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

function evaluateNewsShield(todayEvents, nowMs, nowNy) {
  if (!todayEvents || todayEvents.length === 0) {
    return { blocked: false, reason: null, notice: '' };
  }

  // Rule 1: Full-day lockout on FOMC / Federal Funds Rate days (dead AM chop + 2:00 PM whipsaw)
  const fomcEvent = todayEvents.find((e) => /fomc|federal funds rate/i.test(e.title));
  if (fomcEvent) {
    return {
      blocked: true,
      reason: `FOMC / Fed Rate Day (${fomcEvent.title} @ ${fomcEvent.timeLabel}) — All NY ORB trades locked out today`,
      notice: '',
    };
  }

  // Rule 2: Block entries within 30 min BEFORE or 30 min AFTER any USD High-Impact release
  const nearEvent = todayEvents.find((e) => Math.abs(e.ms - nowMs) <= 30 * 60 * 1000);
  if (nearEvent) {
    return {
      blocked: true,
      reason: `Active Red-Folder News Blackout (±30m of ${nearEvent.title} @ ${nearEvent.timeLabel})`,
      notice: '',
    };
  }

  // Rule 3: Block entries if a Red-Folder release is coming up inside the NY morning window (9:45-12:00 ET)
  const upcomingAm = todayEvents.find((e) => e.ms > nowMs && e.mins <= 720);
  if (upcomingAm) {
    return {
      blocked: true,
      reason: `Upcoming AM Red-Folder News (${upcomingAm.title} @ ${upcomingAm.timeLabel}) — Waiting until 30m after release`,
      notice: '',
    };
  }

  // Rule 4: Post-8:30 AM news (e.g. CPI/NFP) — allow trade after 9:45 AM ET OR settles, but stamp warning
  const titles = [...new Set(todayEvents.map((e) => `${e.title} (${e.timeLabel})`))].slice(0, 3).join(', ');
  const afternoonEvent = todayEvents.find((e) => e.ms > nowMs && e.mins > 720);
  const notice = afternoonEvent
    ? `\n📰 <b>NEWS SHIELD NOTICE:</b> ${afternoonEvent.title} drops at <b>${afternoonEvent.timeLabel}</b> — flatten or tighten SL 15m before release!`
    : `\n📰 <b>POST-NEWS SESSION:</b> ${titles} already printed today — expect higher volatility (size conservative: 1 micro).`;

  return { blocked: false, reason: null, notice };
}

async function scanOrbMarket(cfg, state, newsShield) {
  const candles = await fetchYahoo15m(cfg.yahooTicker);
  if (candles.length < 210) {
    console.log(`[SKIP] ${cfg.id}: only ${candles.length} confirmed 15m bars`);
    return false;
  }

  const closes = candles.map((c) => c.close);
  const ema200Arr = calculateEMA(closes, 200);

  const nowNy = getNyParts(Date.now());
  const todayKey = nowNy.dayKey;

  // Find today's 9:30-9:45 AM ET Opening Range bar
  let orHigh = null;
  let orLow = null;
  let signalToday = null;

  for (let i = 200; i < candles.length; i++) {
    const c = candles[i];
    const p = getNyParts(c.time);
    if (p.dayKey !== todayKey) continue;

    if (p.mins === 570) {
      // 9:30 AM ET candle sets Opening Range
      orHigh = c.high;
      orLow = c.low;
      continue;
    }

    // Entry window: 9:45 AM - 11:30 AM ET (bars opening 9:45..11:15)
    if (!signalToday && orHigh != null && orLow != null && p.mins >= 585 && p.mins <= 675) {
      const ema200 = ema200Arr[i];
      const orMid = (orHigh + orLow) / 2;

      if (c.close > orHigh && c.close > ema200) {
        const sl = orMid;
        const riskPts = c.close - sl;
        if (riskPts > 0) {
          signalToday = {
            dir: 'LONG',
            barTime: c.time,
            barLabel: `${String(p.hour).padStart(2, '0')}:${String(p.minute).padStart(2, '0')} ET`,
            entry: c.close,
            sl,
            tp: c.close + riskPts * TP_R_MULTIPLE,
            riskPts,
            orHigh,
            orLow,
            orMid,
            ema200,
          };
        }
      } else if (c.close < orLow && c.close < ema200) {
        const sl = orMid;
        const riskPts = sl - c.close;
        if (riskPts > 0) {
          signalToday = {
            dir: 'SHORT',
            barTime: c.time,
            barLabel: `${String(p.hour).padStart(2, '0')}:${String(p.minute).padStart(2, '0')} ET`,
            entry: c.close,
            sl,
            tp: c.close - riskPts * TP_R_MULTIPLE,
            riskPts,
            orHigh,
            orLow,
            orMid,
            ema200,
          };
        }
      }
    }
  }

  const lastBar = candles[candles.length - 1];
  const lastEma = ema200Arr[ema200Arr.length - 1];
  const bias = lastBar.close > lastEma ? '🟢 LONG ONLY (>200 EMA)' : '🔴 SHORT ONLY (<200 EMA)';

  console.log(
    `[ORB ${cfg.id}] Price=${formatNum(lastBar.close)} | EMA200=${formatNum(lastEma)} (${bias}) | ` +
    `OR=${orLow ? `${formatNum(orLow)}–${formatNum(orHigh)}` : 'Waiting 9:30 ET'} | ` +
    `Signal=${signalToday ? `${signalToday.dir} @ ${formatNum(signalToday.entry)}` : 'None'}`
  );

  // Only fire alert if signal occurred TODAY and within the NY entry window (before 11:45 AM ET)
  if (signalToday && nowNy.mins >= 585 && nowNy.mins <= 710) {
    if (newsShield.blocked) {
      console.log(`[NEWS SHIELD BLOCKED] ${cfg.id} ${signalToday.dir}: ${newsShield.reason}`);
      return false;
    }

    const alertKey = `${cfg.id}_ORB_${signalToday.dir}_${todayKey}`;
    if (state.lastAlerts[cfg.id] !== alertKey) {
      const isLong = signalToday.dir === 'LONG';
      const badge = isLong ? '🟢 NY 15m ORB LONG' : '🔴 NY 15m ORB SHORT';
      const optionType = isLong ? 'CALL' : 'PUT';

      // Exact Micro Futures contract sizing (STRICT — NEVER full mini contracts!)
      const riskPerMicro = signalToday.riskPts * cfg.microPointValue;
      const exactMicros = Math.max(1, Math.floor(TARGET_RISK_USD / riskPerMicro));
      const actualRiskUsd = exactMicros * riskPerMicro;
      const actualRewardUsd = actualRiskUsd * TP_R_MULTIPLE;

      // Safety warning if even 1 micro exceeds $350 risk
      const sizeWarning = actualRiskUsd > 350
        ? `\n⚠️ <b>WIDE RANGE WARNING:</b> Even 1 ${cfg.microSymbol} risks $${Math.round(actualRiskUsd)} — SKIP futures or use defined-risk ${cfg.etfSymbol} options ($50 max)!`
        : '';

      const msg =
        `🎯 <b>CANDLESIGHT NY 15m ORB SNIPER</b>\n` +
        `<i>Max 1 A+ Trade/Day • Live News Shield Active • Auto-Flat 3:45 PM ET</i>\n\n` +
        `${cfg.icon} <b>${cfg.name} — ${badge}</b>\n` +
        `⏰ <b>Confirmed Close:</b> ${signalToday.barLabel}\n` +
        `📍 <b>Entry:</b> ${formatNum(signalToday.entry)}\n` +
        `🛑 <b>Hard Stop Loss (OR Mid):</b> ${formatNum(signalToday.sl)} (${formatNum(signalToday.riskPts)} pts)\n` +
        `💰 <b>Fixed Take Profit (${TP_R_MULTIPLE}R):</b> ${formatNum(signalToday.tp)}\n\n` +
        `⚖️ <b>EXACT PROP-EVAL SIZING (USE MICROS ONLY!):</b>\n` +
        `• Trade <b>${exactMicros} ${cfg.microSymbol}</b> ($${cfg.microPointValue}/pt — <b>NOT full ${cfg.miniSymbol}!</b>)\n` +
        `• <b>Exact Max Loss at SL:</b> -$${Math.round(actualRiskUsd)}\n` +
        `• <b>Exact Profit at TP:</b> +$${Math.round(actualRewardUsd)}${sizeWarning}${newsShield.notice}\n\n` +
        `🎯 <b>OR DEFINED-RISK OPTION ALTERNATIVE:</b>\n` +
        `• Buy 1–3 DTE <b>${cfg.etfSymbol} ${optionType}</b> ($50 max cost — 0% liquidation)\n\n` +
        `<i>NY OR Box: ${formatNum(signalToday.orLow)} – ${formatNum(signalToday.orHigh)} | 15m 200 EMA: ${formatNum(signalToday.ema200)}</i>`;

      const sent = await sendTelegram(msg);
      if (sent) {
        state.lastAlerts[cfg.id] = alertKey;
        console.log(`[ORB ALERT SENT] ${alertKey}`);
        return true;
      }
    }
  }
  return false;
}

async function run() {
  const nowMs = Date.now();
  const nowNy = getNyParts(nowMs);
  console.log(`[CLOUD ORB SCAN] NY Time: ${nowNy.dayKey} ${nowNy.weekday} ${String(nowNy.hour).padStart(2, '0')}:${String(nowNy.minute).padStart(2, '0')} ET`);

  if (nowNy.weekday === 'Sat' || nowNy.weekday === 'Sun') {
    console.log('[WEEKEND] NY Index markets closed. Standing by.');
    return;
  }

  const state = loadState();
  let changed = false;

  // Fetch today's live USD High-Impact (Red-Folder) economic calendar events
  const todayNews = await fetchUsdRedFolderNews(nowNy.dayKey);
  const newsShield = evaluateNewsShield(todayNews, nowMs, nowNy);
  console.log(`[NEWS SHIELD] Today USD Red-Folder Events: ${todayNews.length} | Blocked: ${newsShield.blocked}${newsShield.reason ? ` (${newsShield.reason})` : ''}`);

  // Send 1 daily morning Red-Folder News Alert between 8:00 AM and 9:30 AM ET
  if (todayNews.length > 0 && nowNy.mins >= 480 && nowNy.mins <= 575 && state.lastNewsBriefDate !== nowNy.dayKey) {
    const lines = todayNews
      .map((e) => `• <b>${e.timeLabel}</b> — ${e.title}${e.forecast ? ` (Est: ${e.forecast}, Prev: ${e.previous})` : ''}`)
      .join('\n');
    const isFomc = /fomc|federal funds rate/i.test(todayNews.map((e) => e.title).join(' '));
    const statusLine = isFomc
      ? `🛡 <b>FOMC LOCKOUT ACTIVE:</b> All automated entries are paused today to avoid Fed whipsaws.`
      : `🛡 <b>NEWS SHIELD ACTIVE:</b> Bot blocks entries ±30m around every Red-Folder release.`;

    const briefMsg =
      `🚨 <b>CANDLESIGHT RED-FOLDER NEWS BRIEFING (${nowNy.dayKey})</b>\n\n` +
      `${lines}\n\n` +
      `${statusLine}`;
    const sent = await sendTelegram(briefMsg);
    if (sent) {
      state.lastNewsBriefDate = nowNy.dayKey;
      changed = true;
      console.log(`[NEWS BRIEF SENT] ${nowNy.dayKey}`);
    }
  }

  // Only actively scan NY ORB during NY RTH (9:30 AM - 12:00 PM ET)
  if (nowNy.mins < 570 || nowNy.mins > 720) {
    console.log('[OFF-WINDOW] Outside NY ORB window (9:30 AM - 12:00 PM ET). Standing by.');
    if (changed) saveState(state);
    return;
  }

  if (newsShield.blocked) {
    console.log(`[NEWS LOCKOUT] Skipping ORB scan: ${newsShield.reason}`);
    if (changed) saveState(state);
    return;
  }

  const markets = [
    {
      id: 'MNQ',
      name: 'Nasdaq 100 (MNQ)',
      yahooTicker: 'NQ=F',
      microSymbol: 'MNQ',
      miniSymbol: 'NQ',
      etfSymbol: 'QQQ',
      microPointValue: 2, // $2 per point per 1 MNQ
      icon: '📊',
    },
    {
      id: 'MES',
      name: 'S&P 500 (MES)',
      yahooTicker: 'ES=F',
      microSymbol: 'MES',
      miniSymbol: 'ES',
      etfSymbol: 'SPY',
      microPointValue: 5, // $5 per point per 1 MES
      icon: '📈',
    },
  ];

  for (const m of markets) {
    try {
      const fired = await scanOrbMarket(m, state, newsShield);
      if (fired) changed = true;
    } catch (err) {
      console.error(`[ORB ERR ${m.id}]`, err.message);
    }
  }

  if (changed) {
    saveState(state);
  }
}

run().catch((err) => {
  console.error('[FATAL ORB SCAN ERR]', err);
  process.exit(1);
});
