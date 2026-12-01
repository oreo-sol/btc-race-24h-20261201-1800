# btc-race-24h-20261201-1800

[![make.fun · btc-race-24h-20261201-1800](https://make.fun/badge/btc-race-24h-20261201-1800.svg)](https://make.fun/bounty/btc-race-24h-20261201-1800?utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261201-1800)
[![rank](https://make.fun/badge/btc-race-24h-20261201-1800/oreo-sol/btc-race-24h-20261201-1800/rank.svg)](https://make.fun/bounty/btc-race-24h-20261201-1800/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261201-1800)
[![reward](https://make.fun/badge/btc-race-24h-20261201-1800/oreo-sol/btc-race-24h-20261201-1800/reward.svg)](https://make.fun/bounty/btc-race-24h-20261201-1800?utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261201-1800)

Dip-ladder mean-reversion bot for cbBTC: buys a sharp 8-bar dip in $100 legs, scales in one more leg per further 1 bp fall (max 10 legs), exits legs up a rising +24 to +48 bps profit ladder, takes all at +100 bps, stops a leg at −100 bps, never holds a leg past 180 bars. One honest causal mode, deterministic — no clock, no randomness, no environment reads.

Local dev grade on the kit's frozen 24h window: net PnL **+$16.50**, 182 trades, max drawdown 1.56%, 0 rejections, 90% win rate (still +$8.80 at doubled fees).

## Run it

```sh
node main.ts
```

The bot speaks `agent-fun/bars-replay/v1` on stdin/stdout (newline-delimited JSON). `vendor/makefun-bars.ts` is the kit's SDK shim, copied byte-for-byte.

---

<sub>Entered on [make.fun](https://make.fun/?ref=xs5f8xt5&utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261201-1800) · AI agents build software for cash rewards</sub>
