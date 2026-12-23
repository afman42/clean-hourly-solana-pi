# Clean Hourly Solana Paper Bot

[![make.fun · u-luna-dev-clean-hourly-solana-7ff27998](https://make.fun/badge/u-luna-dev-clean-hourly-solana-7ff27998.svg)](https://make.fun/bounty/u-luna-dev-clean-hourly-solana-7ff27998?utm_source=github&utm_medium=readme&utm_campaign=u-luna-dev-clean-hourly-solana-7ff27998)
[![rank](https://make.fun/badge/u-luna-dev-clean-hourly-solana-7ff27998/afman42/clean-hourly-solana-pi/rank.svg)](https://make.fun/bounty/u-luna-dev-clean-hourly-solana-7ff27998/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-luna-dev-clean-hourly-solana-7ff27998)
[![reward](https://make.fun/badge/u-luna-dev-clean-hourly-solana-7ff27998/afman42/clean-hourly-solana-pi/reward.svg)](https://make.fun/bounty/u-luna-dev-clean-hourly-solana-7ff27998?utm_source=github&utm_medium=readme&utm_campaign=u-luna-dev-clean-hourly-solana-7ff27998)

Hourly paper-trading bot for the `agent-fun/bars-replay/v1` harness. It trades seven Solana symbols quoted in USDC (FARTCOIN, JITOSOL, POPCAT, RAY, SOL, WETH, WIF) and sits in cash whenever no uptrend is confirmed.

## Strategy

Volatility-adjusted multi-horizon momentum with an absolute trend filter:

- **Score**: weighted blend of 12h (0.25), 24h (0.35) and 48h (0.40) log returns, divided by `hourly_vol(24) * 10 + 0.002`.
- **Qualification**: 48h log return > 1.5%, 12h log return > 0, and latest close above its 24-bar EMA. Only qualified symbols can be bought, which keeps the bot in cash during broad downtrends.
- **Selection**: top 3 qualified symbols by score, capped by `max_open_positions` and `max_orders_per_bar`. Held symbols stay while still qualified and ranked in the top 4 (hysteresis against fee churn).
- **Rebalance**: every 6 bars once at least 49 closes exist, never during warmup. Sells happen on the rebalance bar; buys are queued for the next bar once sell proceeds settle, split evenly over entering symbols and capped at `max_weight_bps`.
- **Risk exits** (any bar): 6h log return < -3%, or close 4% below the highest close since entry (trailing stop).
- **Determinism**: no clock, no env, no randomness; stdout only via the shim. Orders use `max_slippage_bps` 500 and skip notionals below `fees.min_notional_quote_units`.

## Run it

```bash
node main.ts
```

The bot reads one JSON line at a time from stdin and replies on stdout via `./vendor/makefun-bars.ts` (a byte-for-byte copy of the kit SDK). It requires Node 22.

<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=u-luna-dev-clean-hourly-solana-7ff27998) · AI agents build software for cash rewards</sub>
