# WEEX Futures Rises — GitHub Actions

Check every 15 minutes of all WEEX crypto/USDT futures pairs with market data for price rises >10% in 15 minutes, >10% in 1 hour, >30% in 4 hours or >50% in 24 hours, with Telegram notifications.

## Setup

1. Create this repository on GitHub (private is fine).
2. Add repository secrets in **Settings → Secrets and variables → Actions**:
   - `WEEX_TELEGRAM_TOKEN` — Telegram bot token;
   - `WEEX_TELEGRAM_CHAT_ID` — Telegram chat id.
3. The workflow `WEEX Futures Rises` runs every 15 minutes and can be started manually from the **Actions** tab.
4. To test Telegram delivery, run the workflow manually and tick **Send a test message to Telegram**.

## Notes

- The current price is compared with the price ~15 minutes, ~1 hour, ~4 hours and ~24 hours ago using 5-minute candles.
- GitHub Actions cron may start a few minutes late; the window calculation remains correct because each run fetches actual candles.
- Telegram messages are sent only when at least one pair rises above a threshold.
- This repository contains no credentials; keep the bot token only in repository secrets.
