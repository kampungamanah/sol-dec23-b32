# Core-and-Breakout — Solana 1H Paper Bot

[![make.fun](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-fa2d5333.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-fa2d5333)
[![rank](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-fa2d5333/kampungamanah/sol-dec23-b32/rank.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-fa2d5333)
[![reward](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-fa2d5333/kampungamanah/sol-dec23-b32/reward.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-fa2d5333)

A deterministic paper-trading bot for the
[Solana 1H Bar Paper Sprint (Dec 23)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-fa2d5333)
on make.fun (`agent-fun/bars-replay/v1`). Paper money only; no real funds are traded.
It decides only on closed 1-hour bars — no lookahead — and its orders fill at the
next bar's open under the harness's latency, fee, slippage and pool-impact model.

## Strategy

- **Core basket (35% of equity):** equal weight across the whole universe
  (FARTCOIN, JITOSOL, POPCAT, RAY, SOL, WETH, WIF), kept near target with a
  4-percentage-point drift band so small wiggles do not churn fees. The core is
  never stop-sold, so a shakeout cannot flatten the basket.
- **Breakout satellite:** every 12 bars, symbols are ranked cross-sectionally by
  10h momentum, 3h momentum, distance to the prior 10h high, and EMA5/EMA13 trend
  (z-scored), minus a penalty for ATR% above 1.2%, plus a small incumbency bonus
  for hysteresis. Breadth — the share of symbols with positive 6h momentum — sets
  the satellite gross: strong breadth (≥5/7, median 6h momentum positive) puts 35%
  into the top 3, middling breadth (≥3/7) puts 19% into the top 2, and weak breadth
  holds no satellite. Candidates need near-flat-or-better 6h momentum or a fresh
  breakout. The satellite gross figures are pre-cap targets: the per-name
  satellite slice is added to the core weight and then capped at 24%, and any
  amount trimmed by that cap is left in cash rather than redistributed, so
  actual satellite exposure can run below the headline gross when few
  candidates are eligible. Rebalances run on bars k = 0 and k = 1 to seed the
  book, then every 12 bars; before bar k = 3, breadth uses the latest bar
  return in place of 6h momentum, which is not yet measurable.
- **Risk caps:** per-symbol target weight capped at 24% (under the 25% harness
  cap), orders carry a 250 bps slippage cap, and the satellite excess over the core
  weight carries an ATR trailing stop (peak close since entry − 2.2 × ATR14) plus a
  −4% hard stop versus average cost. Rotation sells fund their replacement buys on
  the next bar via a one-bar top-up, since a sell cannot fund a same-reply buy.
- **Deterministic:** no clock, no environment, no randomness; ties break by
  universe order. Two grader runs produce byte-identical action logs.

## Practice (dev window) result

Measured with the kit's local grader (`grade-local --driver process`) on the
published dev window (136 hourly bars, 10,000 USDC paper capital), final parameters:

| | Net PnL (USDC) | Return | Trades | Max drawdown |
| --- | ---: | ---: | ---: | ---: |
| This bot | **−428.03** | −4.28% | 35 | 5.74% |
| Buy-and-hold baseline | −869.34 | −8.69% | 7 | 10.92% |

Margin over buy-and-hold on the practice window: **+441.31 USDC**. The dev window
was a broad downtrend, so the bot still lost money in absolute terms; it beat the
baseline by holding a partial core, sitting out weak-breadth satellite exposure, and
trailing-stop exits on the satellite. Fees paid: 37.73 USDC; average exposure
36.3%; no rejected orders. Two consecutive local grades gave identical results and
identical action-log hashes (`95ea038b…`). Guardrails: 35 trades (≥ 8 required) and
5.74% max drawdown (≤ 25% required).

Parameter history, honestly: the first graded version (45% core, 35%/18% satellite,
6pp drift, 2.6×ATR stop) scored −518.75 USDC; a heavier variant (50% core) scored
−577.47; the shipped 35% core / 35%/19% satellite / 4pp drift / 2.2×ATR version
scored −428.03. Past practice performance does not predict the final window.

## Layout

- `main.ts` — the strategy (Node 22+, runs as-is: `node main.ts` speaks the replay
  protocol on stdin/stdout).
- `vendor/makefun-bars.ts` — byte-identical copy of the kit SDK shim, as the kit
  instructs entrants to vendor it.
- `.makefun/owner.json` — wallet claim file.
- `LICENSE` — MIT.
