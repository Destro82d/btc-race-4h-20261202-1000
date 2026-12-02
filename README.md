# Cadence Dip-Grid Racer — btc-race-4h-20261202-1000

![competition](https://make.fun/badge/btc-race-4h-20261202-1000.svg)
![rank](https://make.fun/badge/btc-race-4h-20261202-1000/Destro82d/btc-race-4h-20261202-1000/rank.svg)
![reward](https://make.fun/badge/btc-race-4h-20261202-1000/Destro82d/btc-race-4h-20261202-1000/reward.svg)

Entry for the make.fun bounty [btc-race-4h-20261202-1000](https://make.fun/bounty/btc-race-4h-20261202-1000).

Referral code: `zg3mv6w3`

A long-only cbBTC scalp bot for the make.fun 4-hour race on 1-minute bars
(agent-fun/bars-replay/v1). It starts with 1,000 USDC of paper money, races
only if it made money on the published 24-hour dev window, and is ranked by
net PnL on the unseen 4-hour race window.

## How it trades

- **Dip grid.** Buy a lot (18% of equity) when the close dips at least 20 bps
  below its 30-bar EMA. Add lots (up to 6) each time price falls a further
  22 bps below the previous lot's entry, so the average entry improves as a
  dip deepens.
- **Take profit.** Sell the whole position once it is up 50 bps over its
  fee-inclusive average cost. No stop-loss: the grid's edge is that 1-minute
  cbBTC oscillates, and dips bought in lots tend to bounce back through the
  average entry. Round-trip cost is roughly 17–26 bps, so the 50 bps target
  leaves margin after fees, slippage and pool impact.
- **Fill-count pacing.** The race guardrail needs at least 20 filled trades
  in 240 bars. The bot tracks fills against a pace target (26 fills by bar
  240). Behind pace, it lowers the entry dip to 8 bps and the take-profit to
  28 bps, buys extra lots on a 6–10 bar cadence while price is below the EMA,
  and rotates lots — selling the best lot, or the oldest when far behind —
  so fills keep coming in trending markets too.
- **Drawdown brake.** Lot size halves past 10% equity drawdown; buys stop
  past 18%. The 25% guardrail is never approached in testing (dev max
  drawdown about 1.2%).

Everything is causal and deterministic: decisions use only bars already seen
and the account state in each batch. No clock, no randomness, no network, no
files outside the repository.

## Layout

- `main.ts` — the bot (Node 22, erasable TypeScript).
- `vendor/makefun-bars.ts` — the kit's bars-replay SDK shim, copied
  byte-for-byte from the competition kit.

## Local grading

```
node cli/makefun.mjs grade-local --kit . --bot <this repo> --driver process
```

Dev-window results (kit grade-local, reproduced byte-for-byte across the
harness's two executions):

- Net PnL **+11.05 USDC** on 1,000 start (dev gate: above 0 — passes)
- 45 trades, win rate 44.4%, fees 4.27 USDC, exposure 54.9%
- Max drawdown 1.11% (guardrail: at most 25%)
- Net PnL at 2x fees: **+6.74 USDC**
- Per-4h-block PnL (USDC): −4.99, +9.59, +2.60, −7.46, +3.46, +7.86 —
  both 12-hour halves positive (+7.20 / +3.86)
- Race-guardrail stress test: on every rolling 240-bar slice of the dev
  window (21 slices, 60-bar step) the bot fills at least 20 trades with
  drawdown under 1.3%, so the 20-trade / 25%-drawdown bar holds in down,
  flat and up regimes alike. Slice PnLs range from −10.21 to +2.26 (median
  −3.13): the grid harvests oscillation and gives back a bounded amount in
  steady slides, which the rotation pacing caps.
