#!/usr/bin/env node
/**
 * WEEX USDT-фьючерсы: поиск пар с резким ростом цены.
 *
 * Проверяет все активные крипто-пары к USDT (underlyingType === "COIN") на WEEX
 * и печатает отчёт по парам, у которых:
 *   - цена выросла за последние 15 минут более чем на 10%
 *   - цена выросла за последний 1 час более чем на 10%
 *   - цена выросла за последние 4 часа более чем на 30%
 *   - цена выросла за последние 24 часа более чем на 50%
 *
 * Цена «сейчас» берётся из 24h-тикера (lastPrice), цена 1ч/4ч назад — из
 * 5-минутных свечей. История запрашивается заново при каждом запуске, поэтому
 * пропущенные запуски не ломают расчёт.
 *
 * Запуск:  node weex-move-monitor.mjs
 * Публичный API, ключи не нужны.
 */

import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const API_BASE = 'https://api-contract.weex.com/capi/v3';
const KLINE_INTERVAL = '5m';
const KLINE_LIMIT = 300; // 300 * 5m = 25h истории
const BUCKET_MS = 5 * 60 * 1000;
const THRESH_1H = 0.10;
const THRESH_4H = 0.30;
const THRESH_15M = 0.10;
const THRESH_24H = 0.50;
const REQUEST_TIMEOUT_MS = 20_000;
const CONCURRENCY = 8;
const RATE_PER_SECOND = 25; // лимит WEEX: 500 weight / 10 сек; держимся с запасом
const SOUND_ENABLED = !process.argv.includes('--no-sound');
const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const TELEGRAM_CONFIG_PATH = join(SCRIPT_DIR, 'telegram.config.json');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

class RateLimiter {
  constructor(ratePerSecond) {
    this.capacity = ratePerSecond;
    this.tokens = ratePerSecond;
    this.ratePerSecond = ratePerSecond;
    this.last = Date.now();
  }

  async acquire() {
    for (;;) {
      const now = Date.now();
      this.tokens = Math.min(
        this.capacity,
        this.tokens + ((now - this.last) / 1000) * this.ratePerSecond,
      );
      this.last = now;
      if (this.tokens >= 1) {
        this.tokens -= 1;
        return;
      }
      await sleep(50);
    }
  }
}

const limiter = new RateLimiter(RATE_PER_SECOND);

/**
 * Звуковой сигнал при срабатывании: «экстренный» будильник ОС — два прохода
 * Alarm01.wav с чередующимися высокими бипами между ними. Ждём завершения
 * сигнала, чтобы его не оборвал выход процесса; на отчёт не влияет.
 */
function playAlertSound() {
  return new Promise((resolve) => {
    try {
      if (process.platform === 'win32') {
        const candidates = [
          'C:\\Windows\\Media\\Alarm01.wav',
          'C:\\Windows\\Media\\Windows Notify System Generic.wav',
          'C:\\Windows\\Media\\chimes.wav',
        ];
        const wav = candidates.find((file) => existsSync(file));
        const command = wav
          ? [
              "$ErrorActionPreference='SilentlyContinue'",
              `$p=New-Object System.Media.SoundPlayer '${wav}'`,
              '$p.PlaySync()',
              'for($i=0;$i -lt 4;$i++){try{[console]::Beep(1400,250);[console]::Beep(800,250)}catch{}}',
              '$p.PlaySync()',
              'for($i=0;$i -lt 4;$i++){try{[console]::Beep(1600,200);[console]::Beep(900,200)}catch{}}',
            ].join('; ')
          : 'for($i=0;$i -lt 10;$i++){try{[console]::Beep(1200,250);[console]::Beep(700,250)}catch{}}';
        const child = spawn(
          'powershell.exe',
          ['-NoProfile', '-NonInteractive', '-Command', command],
          { stdio: 'ignore', windowsHide: true },
        );
        const timer = setTimeout(() => {
          try {
            child.kill();
          } catch {}
          resolve();
        }, 30_000);
        child.on('error', () => {
          clearTimeout(timer);
          resolve();
        });
        child.on('exit', () => {
          clearTimeout(timer);
          resolve();
        });
        return;
      }
      if (process.platform === 'darwin') {
        const child = spawn('afplay', ['/System/Library/Sounds/Glass.aiff'], {
          stdio: 'ignore',
        });
        child.on('error', () => resolve());
        child.on('exit', () => resolve());
        return;
      }
      process.stdout.write('\x07'); // терминальный bell в Linux
      resolve();
    } catch {
      // Звук — необязательная часть: отчёт всё равно должен быть выведен.
      resolve();
    }
  });
}

/** Настройки Telegram: telegram.config.json рядом со скриптом или переменные окружения. */
function loadTelegramConfig() {
  let token = (process.env.WEEX_TELEGRAM_TOKEN ?? '').trim();
  let chatId = (process.env.WEEX_TELEGRAM_CHAT_ID ?? '').trim();
  if (existsSync(TELEGRAM_CONFIG_PATH)) {
    try {
      const cfg = JSON.parse(readFileSync(TELEGRAM_CONFIG_PATH, 'utf8'));
      token = token || String(cfg.token ?? '').trim();
      chatId = chatId || String(cfg.chatId ?? '').trim();
    } catch (err) {
      return { error: `не удалось прочитать telegram.config.json: ${err?.message ?? err}` };
    }
  }
  if (!token || !chatId) return {};
  return { token, chatId };
}

async function sendTelegram(text) {
  const cfg = loadTelegramConfig();
  if (cfg.error) return { ok: false, reason: cfg.error };
  if (!cfg.token) return { ok: false, skipped: true };
  try {
    const res = await fetch(`https://api.telegram.org/bot${cfg.token}/sendMessage`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ chat_id: cfg.chatId, text, disable_notification: false }),
      signal: AbortSignal.timeout(20_000),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || data.ok === false) {
      return { ok: false, reason: data.description || `HTTP ${res.status}` };
    }
    return { ok: true };
  } catch (err) {
    return { ok: false, reason: err?.message ?? String(err) };
  }
}

function buildTelegramMessage(now, alerts, checked) {
  const rows = alerts.map((a) => {
    const flags = [a.hit15 ? '15м' : null, a.hit1 ? '1ч' : null, a.hit4 ? '4ч' : null, a.hit24 ? '24ч' : null].filter(Boolean).join('+');
    return `${a.symbol}: ${fmtPrice(a.price)} | 15м ${fmtPct(a.chg15)} | 1ч ${fmtPct(a.chg1)} | 4ч ${fmtPct(a.chg4)} | 24ч ${fmtPct(a.chg24)} | ${flags}`;
  });
  let text = [
    `🔔 WEEX Futures: выросло пар — ${alerts.length} (проверено ${checked})`,
    `${fmtTime(now, 'Asia/Saigon')} (UTC+7)`,
    'Порог: рост > 10% за 15м, > 10% за 1ч, > 30% за 4ч или > 50% за 24ч',
    '',
    ...rows,
  ].join('\n');
  if (text.length > 4000) text = `${text.slice(0, 3950)}\n… (обрезано)`;
  return text;
}

async function requestJson(path) {
  let lastError;
  for (let attempt = 1; attempt <= 4; attempt++) {
    await limiter.acquire();
    try {
      const res = await fetch(API_BASE + path, {
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        headers: { accept: 'application/json' },
      });
      if (res.status === 429) {
        lastError = new Error('HTTP 429 (rate limit)');
        await sleep(10_500);
        continue;
      }
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      if (data && !Array.isArray(data) && data.error) throw new Error(String(data.error));
      return data;
    } catch (err) {
      lastError = err;
      if (attempt < 4) await sleep(700 * attempt);
    }
  }
  throw lastError;
}

function parseKlines(rows) {
  const byCloseTime = new Map();
  for (const row of rows) {
    if (!Array.isArray(row) || row.length < 7) continue;
    const openTime = Number(row[0]);
    const close = Number(row[4]);
    const closeTime = Number(row[6]);
    if (!Number.isFinite(openTime) || !Number.isFinite(close) || !Number.isFinite(closeTime)) continue;
    if (close <= 0) continue;
    byCloseTime.set(closeTime, { openTime, close, closeTime });
  }
  return [...byCloseTime.values()].sort((a, b) => a.openTime - b.openTime);
}

/** Цена на момент targetCloseTime: close последней свечи, закрывшейся не позже цели. */
function priceAt(klines, targetCloseTime, toleranceMs = 15 * 60 * 1000) {
  let best = null;
  for (const candle of klines) {
    if (candle.closeTime <= targetCloseTime) best = candle;
    else break;
  }
  if (!best) return null;
  // Нет данных у самой границы (дыра/только что листинг) — не считаем движение.
  if (targetCloseTime - best.closeTime > toleranceMs) return null;
  return best.close;
}

function fmtPrice(value) {
  if (!Number.isFinite(value)) return '—';
  if (value >= 1000) return value.toLocaleString('en-US', { maximumFractionDigits: 2 });
  if (value >= 1) return value.toLocaleString('en-US', { maximumFractionDigits: 4 });
  if (value >= 0.01) return value.toLocaleString('en-US', { maximumFractionDigits: 6 });
  return value.toLocaleString('en-US', { maximumFractionDigits: 10 });
}

function fmtPct(ratio) {
  if (ratio === null || ratio === undefined) return 'н/д';
  const pct = ratio * 100;
  return `${pct > 0 ? '+' : ''}${pct.toFixed(2)}%`;
}

function fmtTime(ms, timeZone) {
  return new Intl.DateTimeFormat('ru-RU', {
    timeZone,
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  }).format(new Date(ms));
}

async function main() {
  if (process.argv.includes('--test-sound')) {
    console.log('🔔 Проверка звукового сигнала: если слышите звук, всё работает.');
    await playAlertSound();
    return;
  }
  if (process.argv.includes('--test-telegram')) {
    const result = await sendTelegram(
      `🔔 WEEX монитор: тестовое уведомление. ${fmtTime(Date.now(), 'Asia/Saigon')} (UTC+7). ` +
        'Если вы это видите, уведомления на телефон настроены.',
    );
    if (result.ok) {
      console.log('📲 Тестовое сообщение отправлено в Telegram.');
    } else if (result.skipped) {
      console.error('Telegram не настроен: нет токена и/или chatId.');
      process.exitCode = 1;
    } else {
      console.error(`⚠️ Telegram: ${result.reason}`);
      process.exitCode = 1;
    }
    return;
  }

  // Время сервера, чтобы границы 5-минутных свечей совпадали с биржей.
  let now = Date.now();
  try {
    const time = await requestJson('/market/time');
    const serverTime = Number(time?.serverTime ?? time?.data?.serverTime ?? time);
    if (Number.isFinite(serverTime) && serverTime > 0) now = serverTime;
  } catch {
    // fallback: локальное время
  }

  const [symbols, tickers, exchangeInfo] = await Promise.all([
    requestJson('/market/apiTradingSymbols'),
    requestJson('/market/ticker/24hr'),
    requestJson('/market/exchangeInfo'),
  ]);

  const active = new Set(Array.isArray(symbols) ? symbols : []);
  const cryptoUsdt = new Set(
    (Array.isArray(exchangeInfo?.symbols) ? exchangeInfo.symbols : [])
      .filter((s) => s && s.quoteAsset === 'USDT' && s.underlyingType === 'COIN')
      .map((s) => s.symbol),
  );
  const tickerBySymbol = new Map(
    (Array.isArray(tickers) ? tickers : []).map((t) => [t.symbol, t]),
  );

  const selected = [...active]
    .filter((symbol) => cryptoUsdt.has(symbol))
    .map((symbol) => ({ symbol, ticker: tickerBySymbol.get(symbol) }))
    .filter((item) => item.ticker && Number(item.ticker.lastPrice) > 0);

  const currentBucket = Math.floor(now / BUCKET_MS) * BUCKET_MS;
  const target15m = currentBucket - 15 * 60 * 1000;
  const target1h = currentBucket - 60 * 60 * 1000;
  const target4h = currentBucket - 4 * 60 * 60 * 1000;
  const target24h = currentBucket - 24 * 60 * 60 * 1000;

  const failures = [];
  let historyMissing = 0;
  const alerts = [];
  let checked = 0;

  let cursor = 0;
  async function worker() {
    for (;;) {
      const index = cursor++;
      if (index >= selected.length) return;
      const { symbol, ticker } = selected[index];
      try {
        const rows = await requestJson(
          `/market/klines?symbol=${encodeURIComponent(symbol)}&interval=${KLINE_INTERVAL}&limit=${KLINE_LIMIT}`,
        );
        const klines = parseKlines(rows);
        const lastPrice = Number(ticker.lastPrice);
        const p15 = priceAt(klines, target15m, 5 * 60 * 1000);
        const p1 = priceAt(klines, target1h);
        const p4 = priceAt(klines, target4h);
        const p24 = priceAt(klines, target24h);
        checked += 1;

        const chg15 = p15 ? (lastPrice - p15) / p15 : null;
        const chg1 = p1 ? (lastPrice - p1) / p1 : null;
        const chg4 = p4 ? (lastPrice - p4) / p4 : null;
        const chg24 = p24 ? (lastPrice - p24) / p24 : null;
        if (chg15 === null || chg1 === null || chg4 === null || chg24 === null) historyMissing += 1;

        const hit15 = chg15 !== null && chg15 > THRESH_15M;
        const hit1 = chg1 !== null && chg1 > THRESH_1H;
        const hit4 = chg4 !== null && chg4 > THRESH_4H;
        const hit24 = chg24 !== null && chg24 > THRESH_24H;
        if (hit15 || hit1 || hit4 || hit24) {
          alerts.push({
            symbol,
            price: lastPrice,
            chg15,
            chg1,
            chg4,
            chg24,
            hit15,
            hit1,
            hit4,
            hit24,
            score: Math.max(
              chg15 === null ? 0 : Math.max(0, chg15) / THRESH_15M,
              chg1 === null ? 0 : Math.max(0, chg1) / THRESH_1H,
              chg4 === null ? 0 : Math.max(0, chg4) / THRESH_4H,
              chg24 === null ? 0 : Math.max(0, chg24) / THRESH_24H,
            ),
          });
        }
      } catch (err) {
        failures.push({ symbol, reason: err?.message ?? String(err) });
      }
    }
  }

  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, selected.length || 1) }, worker));

  if (checked === 0) {
    throw new Error(
      `не удалось проверить ни одной пары (ошибок: ${failures.length}, первая: ${
        failures[0] ? `${failures[0].symbol}: ${failures[0].reason}` : 'нет данных'
      })`,
    );
  }

  alerts.sort((a, b) => b.score - a.score);

  const lines = [];
  lines.push('📊 WEEX Futures (USDT) — резкий рост цены');
  lines.push(`Время проверки: ${fmtTime(now, 'Asia/Saigon')} (UTC+7) / ${fmtTime(now, 'UTC')} UTC`);
  lines.push(
    `Порог: рост > ${THRESH_15M * 100}% за 15мин, > ${THRESH_1H * 100}% за 1ч, > ${THRESH_4H * 100}% за 4ч или > ${THRESH_24H * 100}% за 24ч. ` +
      `Проверено крипто-пар: ${checked}.`,
  );
  lines.push('');

  if (alerts.length === 0) {
    lines.push(
      'Срабатываний нет: ни одна пара не выросла больше чем на 10% за 15 минут, больше чем на 10% за 1 час, больше чем на 30% за 4 часа или больше чем на 50% за 24 часа.',
    );
  } else {
    lines.push(`🔔 Выросло пар: ${alerts.length}`);
    lines.push('');
    lines.push('| Пара | Цена | За 15м | За 1ч | За 4ч | За 24ч | Сработало |');
    lines.push('|---|---:|---:|---:|---:|---:|---|');
    for (const a of alerts) {
      const reason = [a.hit15 ? '15м > 10%' : null, a.hit1 ? '1ч > 10%' : null, a.hit4 ? '4ч > 30%' : null, a.hit24 ? '24ч > 50%' : null]
        .filter(Boolean)
        .join(', ');
      lines.push(
        `| ${a.symbol} | ${fmtPrice(a.price)} | ${fmtPct(a.chg15)} | ${fmtPct(a.chg1)} | ${fmtPct(a.chg4)} | ${fmtPct(a.chg24)} | ${reason} |`,
      );
    }
    lines.push('');
    lines.push('Рост считается от цены ~15 минут, ~1 час, ~4 часа и ~24 часа назад по 5-минутным свечам до последней цены.');
  }

  const notes = [];
  if (historyMissing > 0) notes.push(`недостаточно истории 15м/1ч/4ч/24ч: ${historyMissing} пар`);
  if (failures.length > 0) {
    notes.push(
      `ошибки запроса: ${failures.length} пар (${failures
        .slice(0, 5)
        .map((f) => f.symbol)
        .join(', ')}${failures.length > 5 ? ', …' : ''})`,
    );
  }
  if (notes.length > 0) {
    lines.push('');
    lines.push(`ℹ️ Неполные данные: ${notes.join('; ')}.`);
  }

  console.log(lines.join('\n'));
  if (alerts.length > 0) {
    const tg = await sendTelegram(buildTelegramMessage(now, alerts, checked));
    if (tg.ok) console.log('📲 Уведомление отправлено в Telegram.');
    else if (!tg.skipped) console.log(`⚠️ Telegram: ${tg.reason}`);
    if (SOUND_ENABLED) await playAlertSound();
  }
}

main().catch((err) => {
  console.error(`❌ Ошибка мониторинга WEEX: ${err?.message ?? err}`);
  process.exit(1);
});
