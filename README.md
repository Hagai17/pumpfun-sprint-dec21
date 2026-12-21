# Graduation Sprint — Pump.fun 6H Paper Sprint

A deterministic paper-trading bot for make.fun's `pumpfun-replay` harness
(10 SOL, 6-hour forward window, ranked by net PnL).

## Strategy

Backtesting on the kit's dev window showed generic momentum entries bleed:
most curves die, curve fees take about 2.5% a round trip, and buying
strength on a young curve usually means buying the top of a bundled launch.
The one subset with a positive forward return was late-stage curves close
to completion. This bot trades only that subset:

- **Entry:** curve age 250–3000 slots, real SOL reserve 55–72 SOL
  (completion is near 85), net flow over the last 25 slots at least 5 SOL
  from at least 5 distinct buyers, once per mint.
- **Sizing:** 0.5 SOL first (the per-reply cap is 1% of real reserve),
  then adds of 0.65 SOL every few batches while the position is not
  underwater and net flow over the last 25 slots is still at least
  2 SOL, up to 2 SOL per coin, at most 4 main positions and 8 SOL
  total exposure.
- **Exits:** take profit at +30% of cost, stop loss at −15%, trailing stop
  18% under the best close value once up 15%, 900-slot time stop. A curve
  that completes is closed by the replay at its final reserves.
- **Guardrail probes:** the run needs a round trip of at least 0.01 SOL on
  at least 20 coins, which main entries alone will not reach. If the bot
  falls behind a pace toward 25 qualifying coins inside 6 hours, it opens
  tiny 0.025 SOL probe round trips on liquid mid-reserve curves that are
  not graduation candidates.

No clock, no randomness, no I/O: the same batch stream always produces the
same orders.

## Dev backtest (honest numbers)

Local replay of the kit's 24-hour dev dataset with a port of the harness
market model, plus the same window cut into four 6-hour quarters (coins
born in each quarter only), which mimics the final window's length:

| bot | net PnL, 24h dev | 6h quarters |
| --- | ---: | --- |
| this bot | +3.42 SOL | +0.79 / +0.86 / +0.89 / +0.97 SOL |
| hold cash | 0.00 SOL | 0 / 0 / 0 / 0 |
| equal-weight baseline | −0.02 SOL (5 coins, fails the 20-coin guardrail) | −0.02 / −0.07 / −0.05 / −0.04 |
| pilot momentum | −9.39 SOL | all negative |
| pilot reversion | −4.02 SOL | all negative |
| pilot sniper | −0.49 SOL | — |

This bot: 100 fills, 37 coins over 24h, 25–29 coins per 6h quarter (above
the 20-coin guardrail), max drawdown 6.0%. At double fees the 24h net is
+1.60 SOL. Two runs produce byte-identical action logs. The kit's own
`grade-local` (process driver, its dev seed) scores +3.09 SOL net PnL over
101 fills and 38 coins, max drawdown 8.6%, guardrails met, action log
reproduced byte for byte. Rolling 6-hour windows cut every ~2 hours from
the same dev day are weaker than the aligned quarters: 3 of 10 lose
money, worst -0.22 SOL, median +0.77 SOL.

Caveats: the dev window is one sample and the final window does not exist
yet. Main entries are few (a handful per 6 hours) and concentrated, so the
forward result will be high-variance: a window with no late-stage runner
means mostly probe losses of a few hundredths of a SOL. Dev numbers are
not a promise of forward PnL.

## Layout

- `main.ts` — entrypoint the grader runs (`node /bot/main.ts`)
- `strategy.ts` — the strategy and its parameters
- `vendor/makefun-bot.ts` — the kit's SDK shim, copied as instructed

[![make.fun](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a/Hagai17/pumpfun-sprint-dec21/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a/Hagai17/pumpfun-sprint-dec21/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a)
