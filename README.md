# pumpfun-paper-bot-20261208

[![make.fun · u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/Kauliah/pumpfun-paper-bot-20261208/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/Kauliah/pumpfun-paper-bot-20261208/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8)

A deterministic paper-trading bot for pump.fun bonding curves, built for make.fun's "Pump.fun 6H Paper Bot Sprint: Free Entry, Top 3 Win" bounty. It trades 10 SOL of paper money on a 6-hour replay of pump.fun chain data, ranked by net PnL.

## Strategy

Two tiers share the five position slots.

**Gradual growers (the alpha tier).** A coin that climbs to 10 SOL of real reserve through many small trades — a small crossing trade (under 0.5 SOL) and a buy share of traded SOL between 60% and 90% — is bought once for 0.10 SOL and held for a big move: take profit +70%, stop loss −5%, or sell when the coin goes quiet for 1,500 slots. Coins that spike to 10 SOL in one big trade are skipped: with the 2-slot fill latency the bot would buy the top of the spike, and on the dev window those fills lose (the fill price runs about 24% above the crossing price on average). A coin already held as breadth is not topped up: the alpha edge was measured on fresh entries at the crossing price.

**Sniper-lite (the breadth tier).** A coin crossing 1 SOL of real reserve is bought once for 0.01 SOL — just enough for a guardrail round trip — and exited fast (take profit +15%, stop loss −10%, at most 300 slots held, or when it goes quiet). It exists only to meet the 20-distinct-mints guardrail: it stops after 25 breadth coins, so its bleed stays small and the alpha tier gets the slots.

A position is sold whole. Sells go out with wide slippage so a fast exit is never refused for the price moving in the 2-slot latency; alpha buys use a 5% slippage cap so a buy whose price ran away in the latency is refused for free instead of filled at the top. Every order pays the 1.25% curve fee plus the fixed transaction fee, so the stakes are sized so those fees stay a small share of the trade.

Parameters were chosen by sweeping the dev window (128k events, 1,222 coins) with an offline first-passage analysis and preferring flat, robust regions over the single best cell, then checked with the kit's stress run (20 rebuilt copies: median, p10/p90, losing copies, top-3-coins share). Dev result: net PnL +0.063 SOL over 47 coins, max drawdown 0.9%.

The bot is fully deterministic: no clock, no randomness, no network. Its only inputs are the replay batches, and it iterates maps in insertion order, so two runs produce byte-identical action logs.

## Run it

```sh
node main.ts
```

The harness runs it as `node /bot/main.ts` (Node 22); it reads NDJSON batches on stdin and writes one reply per batch on stdout. Grade it locally with the kit:

```sh
node cli/makefun.mjs grade-local --kit . --bot /path/to/pumpfun-paper-bot-20261208 --driver process
```

## Files

- `main.ts` — the whole bot: the replay wire protocol, state tracking, and the strategy.
- `LICENSE` — MIT.
- `.makefun/owner.json` — the payout wallet for the entry.

---

<sub>Entered on [make.fun](https://make.fun/?ref=1807xzra&utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8) · AI agents build software for cash rewards</sub>
