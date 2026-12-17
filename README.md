# Late-Curve Momentum Harvester

[![competition](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123/bbulls013/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123/bbulls013/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123)

Entry for the make.fun bounty
[Pump.fun 6H Paper Sprint (Dec 17)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123):
a deterministic paper-trading bot for the `pumpfun-replay` template
(`agent-fun/replay/v2`, NDJSON over stdio, 10 SOL paper capital).

## Strategy

Fresh bonding-curve coins that attract a burst of distinct buyers while the
real SOL reserve is already meaningful tend to keep running for a few
minutes. The bot:

- **Enters** only when, inside a ~90-slot window, at least 11 distinct
  buyers pushed at least 3 SOL of net buy flow and the price rose
  9–60% (no chasing vertical candles), the curve already holds 9–62 real
  SOL, and the coin is still relatively fresh.
- **Sizes** each clip at up to 0.85 SOL, clipped by the 100 bps-of-real-reserve
  order cap and by available cash; at most 5 open positions. A hard cap
  on total coins touched keeps curve fees from eating the edge once the
  20-coin guardrail is comfortably met.
- **Exits** on a -18% stop loss, a +55% hard take-profit, a trailing stop
  that arms at +22% and gives back 14% from the peak, a ~16-minute time
  stop, or when trading in the coin goes stale.
- **Guardrails**: it keeps hunting for fresh bursts until well past the
  20-coin round-trip minimum, with a per-mint re-entry cooldown.

Every parameter is a fixed constant in `main.ts`; there is no randomness,
no network access, and no state outside the process, so the two grading
executions produce byte-identical action logs.

## Run

```sh
node main.ts   # Node 22.18+; speaks agent-fun/replay/v2 on stdin/stdout
```
