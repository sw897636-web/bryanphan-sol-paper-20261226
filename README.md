# Solana 1H Bar Paper Sprint Bot

[![make.fun](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-00ada55c.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-00ada55c)
[![rank](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-00ada55c/sw897636-web/bryanphan-sol-paper-20261226/rank.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-00ada55c)
[![reward](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-00ada55c/sw897636-web/bryanphan-sol-paper-20261226/reward.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-00ada55c)

A deterministic paper-trading bot built for the make.fun bounty
[Solana 1H Bar Paper Sprint (Dec 26)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-00ada55c)
on the house `solana-bars-1h` template (`bars-forward-72h`, ranked by net PnL).
Paper money only; no real funds are traded.

## Strategy

- Universe: FARTCOIN, JITOSOL, POPCAT, RAY, SOL, WETH, WIF on 1-hour bars,
  10,000 USDC paper capital, long only, max 25% weight per name.
- Every 8 bars (after ~13 bars of history) each symbol is scored by
  volatility-adjusted momentum: the 6h/12h/24h returns averaged and damped
  by recent hourly volatility.
- The top 4 qualifying names are held at about 23% each. Entry needs a
  score above +0.15%; a held name is kept down to -0.15% (hysteresis), so
  the book does not churn on noise and fees stay low.
- An exposure governor scales the whole book down (to 55%, then 35%) when
  the universe median 12h return is negative, and further when the book
  itself is in drawdown — the aim is to beat buy-and-hold in falling tapes
  without sitting out rising ones.
- Each position has a 6% stop-loss with a 12-bar re-entry cooldown.
- When nothing qualifies, a small 5% probe in the two least-bad names keeps
  some upside exposure; if even those are falling hard, the bot holds cash.
- Buys are shrunk when pool price impact would exceed about 60 bps, dust
  adjustments under 60 USDC are skipped, and a late-window rotation guard
  makes sure the 8-trade minimum guardrail is met.

The bot is fully deterministic: no clock, no randomness, no environment
reads. The same bars always produce the same orders.

## Layout

- `main.ts` — the strategy (Node 22, erasable TypeScript).
- `vendor/makefun-bars.ts` — the make.fun bars-replay SDK shim, copied
  unchanged from the competition kit.
- `LICENSE` — MIT.
