# Washout Confirm Rotation — Solana 1H Bar Paper Sprint (Dec 22)

![make.fun](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-8d67937f.svg)
![rank](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-8d67937f/hioraeriska/solana-1h-dec22-confirm-v1/rank.svg)
![reward](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-8d67937f/hioraeriska/solana-1h-dec22-confirm-v1/reward.svg)

A deterministic paper-trading bot for the make.fun bounty
[Solana 1H Bar Paper Sprint (Dec 22)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-8d67937f).

## Strategy

Hourly crypto bars mean-revert hardest after a deep multi-hour washout, but
catching the falling knife bar after bar bleeds fees. This bot:

- scores each symbol's washout depth (24h drop plus stretch below its 24h
  mean; 12h scaled while the window is young),
- buys only when the tape confirms a bounce attempt — a green bar closing
  in the upper half of its range — deepest first, at the 25% weight cap,
  at most four concurrent positions,
- banks half at +1.8%, exits fully at +3%, on a trailing give-back after
  +2%, a -6% hard stop, or a 20-bar time exit,
- otherwise holds cash, with two small sleeves for the regimes the washout
  book misses: a breadth-confirmed momentum ride when the whole board
  trends up, and a late idle probe so a quiet window still clears the
  minimum-trades guardrail.

Everything is causal (decisions use only bars already seen, fills land at
the next bar's open), with no clock, randomness, or environment reads, so
two runs produce byte-identical action logs.

## Layout

- `main.ts` — the bot (Node 22, erasable TypeScript, no dependencies)
- `vendor/makefun-bars.ts` — the official kit's bars-replay protocol shim
