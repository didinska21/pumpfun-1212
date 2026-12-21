# Broad-Demand Ladder: 8+ buyer gate, earned hammer adds, staged banks (dev +9.87 SOL, 568 fills, 50 coins)

[![make.fun](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a/didinska21/pumpfun-1212/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a/didinska21/pumpfun-1212/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a)

Entry for the make.fun competition [u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a): a deterministic Node 22 paper-trading bot for the pumpfun-replay template (10 SOL paper, 6h forward window, ranked by net PnL, top 10 above the house baseline paid).

## Strategy

Entries demand broad real demand on a mature curve: age at least 800 slots, real reserve 4-20 SOL, net inflow at least 2.5 SOL in 40 slots from at least 8 distinct buyers (none over 65% of flow), price up 10-35% and pinned near the window high. Size is earned: a 0.25 SOL probe, then per-order-cap hammer adds every batch while the tape is not in outflow shock, capped at 5.5 SOL / 55% of running equity per coin. Staged banks take 35% at +90% and 40% at +220%, 70% near graduation; exits are a -20% stop, a 20% trailing stop armed at +8%, an 800-slot max hold, a stale cut, and an outflow-shock cut. Tiny guardrail probes keep the distinct-coin minimum. In short, the bot only scales into demand that many independent buyers have already proven, and it banks gains in stages instead of waiting for a single perfect exit. No clock, no randomness, no network. The implementation is organised as a single stateful ladder object whose four decision passes run in a fixed order every batch: protect and bank existing holdings first, then press proven positions with hammer adds, then open fresh crowd-confirmed entries, and finally sprinkle the guardrail probes.

## Dev-window practice

Grade-local on the kit dev window, best of an 8-variant tournament (tighter/looser demand gates, smaller/bigger position caps, earlier banks, gain-gated adds, probe sizes): +9.875 SOL net (hold-cash baseline 0, equal-weight -0.019, pilot momentum -9.39), max drawdown 7.8%, 568 fills over 50 coins, +1.681 SOL at 2x fees, guardrails met. Honest caveat: the top 3 coins made 86% of the gains (without them -0.08 SOL), the dec-17 final paid top 10 at +4.50 SOL with only 676 of 3,264 entries positive, and final grading is a forward 6h window — these are practice numbers, not a promise. Qualification (net above 0 after fees) is the realistic first bar; a paid top-10 place needs a runner coin like the dev window's best three.
