# Strategy: breadth-confirmed reserve-milestone ladder

## Guardrails (kit competition.yaml, pumpfun-replay/v2)
- Capital 10 SOL, max 5 open positions, buy cap per reply 1% of real
  reserve, latency 2 slots, curve fees ~125bps + 0.000105 SOL tx fee per
  order, ~2% seeded tx failures.
- Qualification: round trip with buys totalling >= 0.01 SOL on >= 20
  distinct mints (min_distinct_mints), max drawdown <= 50%, net PnL > 0
  to be prize-eligible (hold-cash baseline = 0 SOL).

## Design (distinct from the Dec 16 washout-reclaim and tidy Dec 17
## late-ladder entries)
- Entry signal is buyer breadth, not price momentum or dip depth: buy
  0.12 SOL only at 15-40 SOL real reserve with >= 16 distinct buyers,
  top wallet <= 35% of buy volume, sell volume <= 35% of buy volume,
  creator not distributing, >= 5 distinct buyers in the last 250 slots
  with buy volume >= 2x sell volume, and price up no more than ~30%
  inside that recent window. The anti-vertical filter was the single
  biggest improvement in local backtests (dev PnL went from negative
  to positive when chasing calm breadth instead of vertical breadth).
- Adds are reserve-milestone tranches (+0.05 SOL when real reserve is
  ~1.5x the previous tranche and the buyer base keeps widening, max
  0.30 SOL/coin), not dip pyramids or promotion hammers. Half banked
  at ~2x cost, remainder trails at 65% of peak; hard stop 0.78x cost,
  creator-dump and breadth-stall exits, clock exit.
- Compliance on a pacing calendar reaching 24 projected counted mints
  by ~40k elapsed slots. Behind pace: 0.012 SOL probes on liquid
  not-yet-counted mints near their peak. Widening is deficit-aware:
  moderate deficit relaxes floor/peak filters; large or late deficit
  drops them (0.08 SOL floor, any age, 30% of peak) and lets sub-floor
  buys accumulate patiently across replies into one counting round
  trip. A higher pace target (32) was tested and rejected: probe fees
  ate more PnL than the extra margin was worth.

## Local backtest (own simulator ported from the kit pilot sim, on kit
## dev events; 6h windows = 100,800 slots, half-overlapping)
- Dev window (full 24h dataset): net PnL +0.1175 SOL, counted mints
  24, fills 75, max drawdown 0.7%. Baseline hold-cash: 0 SOL.
- Seven 6h windows PnL (SOL): +0.118, -0.009, -0.025, -0.013, -0.118,
  -0.125, +0.017. Median -0.013, range -0.125..+0.118, counted mints
  24-25 in every window (floor 20).
- Sparse stress, 6h windows, random mints kept, 5 seeds each:
  - 50% kept: counted 24 on every seed; PnL median -0.022, range
    -0.046..+0.096.
  - 25% kept: counted 24 on every seed (lowest = 24, margin +4 over
    the floor); PnL median -0.027, range -0.043..+0.105.
- Extra harsh check, shorter windows at 25% kept: 72k slots counted
  22-24; 54k slots counted 18-24 (two seeds below 20 -- that slice
  contains only ~25 created mints in total, roughly 1/16 of normal
  6h flow, so it is beyond the plausible stress range, but it is the
  known failure mode if final-window flow collapses).

## Official local grade (grade-local, process driver, dev window)
- Net PnL -0.0378 SOL, counted mints 25, fills 67, max drawdown 1.7%,
  guardrails met, two executions reproduced byte for byte. The local
  simulator's dev number (+0.118) does NOT match the official grader:
  one main-book coin worth ~+0.11 SOL in the simulator path is absent
  or smaller in the official path, and changing only the simulator's
  failed-tx seed moved its dev PnL between +0.007 and +0.118. Treat
  simulator PnL as approximate and path-sensitive; counted-mint and
  drawdown numbers matched closely (24-25, <=1.7%).
- Official grade-local --stress timed out locally after 3 of 6 copies:
  -0.02, -0.10, +0.03 SOL. Same picture: small negative median,
  occasional positive copy.

## Caveats
- Median 6h PnL is slightly negative: most windows the selective main
  book trades only a handful of times and compliance-probe fees
  (~0.01-0.03 SOL) dominate. The case for the entry is the upside
  tail (+0.10..+0.12 SOL in the best simulated windows) against a
  bounded downside, in a top-10-paid ranking where only PnL > 0 pays.
  On the official dev grade the entry is below the 0 SOL hold-cash
  baseline, so no prize eligibility is claimed on dev evidence.
- The dev window is one sample and the final window is unseen.
  No win is claimed.
