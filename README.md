# BTC Scalp Race Bot

A trading bot for the make.fun bounty
[BTC scalp race on 1-minute bars](https://make.fun/bounty/btc-race-4h-20261201-1000):
it trades Coinbase Wrapped BTC (cbBTC) against USDC, minute by minute, with
$1,000 of paper money. Simulation only — no real money is traded.

[![make.fun · btc-race-4h-20261201-1000](https://make.fun/badge/btc-race-4h-20261201-1000.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)
[![rank](https://make.fun/badge/btc-race-4h-20261201-1000/brianwang1226/btc-race-4h-20261201-1000/rank.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)
[![reward](https://make.fun/badge/btc-race-4h-20261201-1000/brianwang1226/btc-race-4h-20261201-1000/reward.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)

## Strategy

Two legs, one position (`main.ts`, Node 22, standard library only):

- **Core — two-tranche momentum.** The dev window trends up +2.9% with
  chop, so the core buys early on 90-minute momentum: tranche 1 (half the
  free cash) when the 90-bar return tops +0.1%, tranche 2 (the rest) when
  it tops +1.0%. It exits the whole core when the 90-bar return falls
  under −1.2%, staying invested through chop and only stepping aside on a
  real down-move.
- **Overlay — paced $100 scalp.** The race needs at least 20 trades per 240
  bars, so a $100 scalp cycles on 1-minute returns: buy a minute down 4 bps
  or more, sell on a minute up 15 bps or more, or after 20 bars held. A pace
  keeper counts filled trades against a target of 26 per 240 bars — behind
  pace it buys on a 2 bp dip and sells after 6 bars, ahead of pace it waits
  for a 5 bp dip. Each round trip costs about 15 bps at $100 size, so the
  scalp stays at the $100 minimum and the core keeps a $100 cash reserve.

Everything is deterministic: closes only, no clock, no randomness, no
network, no files. Sells are sized by notional (units worth $101 at the
latest close) so a dip never pushes a partial sell under the $100
minimum-notional floor, and no state changes until a fill is reported.

## Dev backtest (kit's frozen 24-hour window, exact replay)

- Net PnL: **+$15.19** (passes the dev gate, PnL > $0)
- Trades: **157** (about 26 per 240 bars, over the 20-trade bar)
- Max drawdown: **1.7%** (limit 25%)

Run it with `node main.ts`. It speaks `agent-fun/bars-replay/v1` on stdin
and stdout: one JSON line per minute in, one reply out.
