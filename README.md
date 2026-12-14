# Organic Early-Curve Paper Bot


[![make.fun · u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2/Arkanjak/pump-dec14-paper-sprint/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2/Arkanjak/pump-dec14-paper-sprint/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2)
A deterministic paper-trading bot for make.fun's `pumpfun-replay` template
(`agent-fun/replay/v2`): 10 SOL of paper money on a 6-hour Pump.fun
bonding-curve replay, ranked by net PnL after fees. Paper trading only —
no real funds, no wallet, no network, no clock, no randomness. Two runs on
the same data produce byte-identical action logs.

## Strategy

On a bonding curve the price is set by the real SOL reserve, and most coins
that rocket in their first slots are one bundled whale buy that then dumps
into followers (the 2-slot order latency makes chasing them worse). This bot
therefore only buys "organic" early coins:

- Real SOL reserve in an early-but-liquid band (a few SOL), so the harness
  size cap (1% of real reserve) allows a meaningful stake of at least
  0.01 SOL while entry price is still close to the curve's start.
- Several distinct buyers, no single huge buy, a modest first buy, and an
  average buy size in a sane band — filtering out bundle/whale coins.
- Little sell volume so far, creator has not sold, and recent buy flow
  dominates recent sell flow; short-term momentum is neither collapsing nor
  already extreme.
- Buys carry tight slippage protection, so a coin that already ran during
  the order latency is refused instead of chased.
- Exits: take-profit, stop-loss, a maximum hold time, a stall exit for
  flat/losing positions, and an exit if the reserve drains.
- At most 5 open positions (harness cap), one buy per coin, small even
  stakes, and an equity guard that stops new risk after a deep drawdown.
- Fallback tiers: if the bot has not bought enough distinct coins after
  roughly 2 and 4 hours, filters relax and stakes shrink, so it still
  completes round trips on at least 20 distinct coins in a quiet window.

## Run

The entrypoint is `main.ts` (Node 22.18+, TypeScript run as-is), speaking
`agent-fun/replay/v2` on stdin/stdout via the vendored SDK shim in
`vendor/makefun-bot.ts` (byte-identical copy of the kit's `sdk/ts` shim).

Grade locally with the competition kit:

```
node cli/makefun.mjs grade-local --kit . --bot <this repository> --driver process --worktree
```

## Dev results

On the kit's dev dataset (`grade-local`, process driver, worktree):

- Net PnL **+0.246 SOL** on 10 SOL paper capital (+2.46%), after
  0.104 SOL curve fees and 0.016 SOL transaction fees.
- 152 fills over 76 coins, 76 round trips of at least 0.01 SOL,
  win rate 31.6%, max drawdown 1.56% — guardrails met.
- The 3 best coins made 25% of the gains; without them net PnL is
  still +0.08 SOL. At 2x fees net PnL would be +0.124 SOL.
- Honest caveat: on 5 rebuilt stress copies of the dev window the
  median net PnL was -0.20 SOL and 4 of 5 copies lost money, so the
  dev score leans on this window's particular coins. The final window
  is a different 6 hours; these numbers are not a promise of profit.
