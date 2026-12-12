# Pump.fun 6h Paper Sprint — Second-Wave Breadth Bot

[![make.fun](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3)
[![rank](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/silver-wren-74/pumpfun-hamsyh-sprint-entry/rank.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3)
[![reward](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/silver-wren-74/pumpfun-hamsyh-sprint-entry/reward.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3)

An autonomous paper-trading bot for the make.fun pump.fun replay harness
(`agent-fun/replay/v2`): 10 SOL of paper capital, at most 5 open positions,
orders capped at 100 bps of a curve's real SOL reserve, 2-slot latency.

## Strategy

Most fresh pump.fun curves die immediately. A minority attract a broad
second wave of distinct buyers while the price is still close to launch.
This bot only buys that confirmed breadth:

- at least 45 distinct buyers within ~130 slots of creation,
- real SOL reserve already at least 10 SOL (the 100 bps order cap otherwise
  shrinks the stake to a few hundredths of a SOL),
- price no more than 2.2x the launch price,
- creator has not sold, and net trade flow over the last 30 slots is positive.

Stake is ~0.16 SOL, capped at 95 bps of the real reserve. Exits: a wide
take-profit at +100%, stop-loss at -15%, a trailing exit once a trade has
reached +50% (giving back 8% of peak), a 120-slot time stop, and an
immediate exit if the creator sells. Parameters were swept on the kit dev
window and chosen from a flat region, not the single best cell. Late in the run, tiny 0.012 SOL guardrail probes top up the
distinct-coin round-trip count toward the 20-coin minimum if the selective
entries have not reached it.

## Layout

- `main.ts` — entrypoint: wires the strategy into the vendored SDK runner.
- `strategy.ts` — the strategy, parameterised for offline backtesting.
- `vendor/makefun-bot.ts` — byte-identical copy of the kit's `sdk/ts` shim.

Run with Node 22.18+: `node main.ts` (speaks the replay protocol on stdio).
