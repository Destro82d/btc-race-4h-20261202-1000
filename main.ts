// Cadence dip-grid racer for cbBTC 1-minute bars (agent-fun/bars-replay/v1).
//
// Shape: an EMA-anchored dip grid with split lots. Buy a lot when price dips
// below its 30-bar EMA, add lots on deeper dips, and sell the whole position
// once it is up a fixed number of basis points over its average cost. A
// fill-count pacing layer watches the race guardrail (at least 20 filled
// trades in 240 bars): when fills fall behind pace it lowers the entry dip
// and the take-profit, buys on a cadence, and rotates lots (selling the best
// lot, or the oldest when far behind) so fills keep coming in any regime.
// A drawdown brake halves lot size past 10% drawdown and stops buys past 18%.
//
// Everything is causal: decisions use only bars already seen and the account
// state the harness reports. No clock, no randomness, no files.

import { runBars, type BarsState, type Batch, type OrderInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
const QUOTE_SCALE = 6; // USDC micro-units per USDC (hello.capital.quote_scale)

// Strategy constants (basis points unless noted).
const EMA_SPAN = 30;
const WARM_BARS = 20;
const DIP_BPS = 20; // first lot: close this far below the EMA
const SPACING_BPS = 22; // add a lot this far below the previous lot's entry
const LOTS_MAX = 6;
const LOT_FRAC = 0.18; // of equity per lot
const TP_AVG_BPS = 50; // sell all at this gain over average cost
const PACE_TARGET_FILLS = 26; // fills aimed for by bar 240
const PACE_TP_BPS = 28;
const PACE_DIP_BPS = 8;
const PACE_CADENCE_BARS = 10;
const PACE_CADENCE_FAST = 6;
const ROT_BARS = 18; // best-lot rotation age under pacing
const ROT_MIN_BPS = -20; // best lot may rotate at this loss or better
const ROT_HARD_BARS = 34; // oldest lot rotates at this age under pacing
const ROT_DEFICIT_HARD = 5; // far behind pace: rotate oldest regardless
const DD_HALF = 0.1;
const DD_STOP = 0.18;
const SLIP_BUY_BPS = 60;
const SLIP_SELL_BPS = 400;
const MIN_NOTIONAL = 100_000_000n; // 100 USDC in micro-units

interface Lot {
  entry: number; // fill price, USDC
  qty: bigint; // raw qty units
  bar: number; // seq of the bar the buy filled on
}

let ema: number | null = null;
let barsSeen = 0;
let fillsCount = 0;
let lots: Lot[] = [];
let peakEquity = 1000;
let lastBuyBar = -1_000_000_000;

function priceOf(state: BarsState, raw: bigint): number {
  const sym = state.symbols.get(SYMBOL);
  const scale = sym ? sym.price_scale : 5;
  return Number(raw) / 10 ** scale;
}

function qtyFloat(state: BarsState, raw: bigint): number {
  const sym = state.symbols.get(SYMBOL);
  const scale = sym ? sym.qty_scale : 8;
  return Number(raw) / 10 ** scale;
}

function equityUsdc(state: BarsState): number {
  return Number(state.equity) / 10 ** QUOTE_SCALE;
}

function cashUsdc(state: BarsState): number {
  return Number(state.cash) / 10 ** QUOTE_SCALE;
}

/** Fold this batch's fills into the lot book (buys append, sells consume FIFO). */
function applyFills(state: BarsState, batch: Batch): void {
  for (const fill of batch.fills) {
    if (fill.status !== 'filled') continue;
    fillsCount += 1;
    const qty = BigInt(fill.qty);
    if (fill.side === 'buy') {
      lots.push({ entry: priceOf(state, BigInt(fill.price)), qty, bar: batch.seq });
      lastBuyBar = batch.seq;
    } else {
      let rem = qty;
      while (rem > 0n && lots.length > 0) {
        const take = rem < lots[0]!.qty ? rem : lots[0]!.qty;
        lots[0]!.qty -= take;
        rem -= take;
        if (lots[0]!.qty <= 0n) lots.shift();
      }
    }
  }
}

function buyOrder(state: BarsState, dd: number): OrderInput[] {
  const eq = equityUsdc(state);
  const cash = cashUsdc(state);
  let frac = LOT_FRAC * (dd >= DD_HALF ? 0.5 : 1);
  let size = Math.min(frac * eq, cash);
  if (size < 100) size = cash >= 100 ? 100 : 0;
  if (size < 100) return [];
  const notional = BigInt(Math.floor(size * 10 ** QUOTE_SCALE));
  if (notional < MIN_NOTIONAL || notional > state.cash) return [];
  return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: notional, max_slippage_bps: SLIP_BUY_BPS }];
}

function sellAll(state: BarsState): OrderInput[] {
  const held = state.positions.get(SYMBOL);
  if (!held || held.qty <= 0n) return [];
  return [{ side: 'sell', symbol: SYMBOL, qty: held.qty, max_slippage_bps: SLIP_SELL_BPS }];
}

function sellLot(state: BarsState, lot: Lot, close: number): OrderInput[] {
  const held = state.positions.get(SYMBOL);
  if (!held || held.qty <= 0n) return [];
  const qty = lot.qty < held.qty ? lot.qty : held.qty;
  if (qty <= 0n) return [];
  const worth = qtyFloat(state, qty) * close;
  if (worth < 100 && lots.length > 1) return [];
  return [{ side: 'sell', symbol: SYMBOL, qty, max_slippage_bps: SLIP_SELL_BPS }];
}

await runBars({
  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    applyFills(state, batch);
    const bar = batch.bars.find((b) => b.symbol === SYMBOL);
    if (!bar) return [];
    const close = priceOf(state, BigInt(bar.c));
    barsSeen += 1;
    const kEma = 2 / (EMA_SPAN + 1);
    ema = ema === null ? close : ema + kEma * (close - ema);

    const eq = equityUsdc(state);
    if (eq > peakEquity) peakEquity = eq;
    const dd = peakEquity > 0 ? (peakEquity - eq) / peakEquity : 0;

    if (barsSeen < WARM_BARS || ema === null) return [];
    if (state.warmingUp) return [];

    const k = batch.seq;
    const target = PACE_TARGET_FILLS * Math.min(1, (k + 1) / 240);
    const deficit = target - fillsCount;
    const pacing = deficit > 1;
    const dipBps = ((ema - close) / ema) * 10_000;

    const held = state.positions.get(SYMBOL);
    const qty = held ? held.qty : 0n;

    if (qty > 0n) {
      const avgEntry = Number(held!.cost) / 10 ** QUOTE_SCALE / qtyFloat(state, qty);
      const pnlBps = (close / avgEntry - 1) * 10_000;
      const tp = pacing ? PACE_TP_BPS : TP_AVG_BPS;
      if (pnlBps >= tp) return sellAll(state);

      if (pacing && lots.length > 0) {
        let best = lots[0]!;
        let bestPnl = (close / best.entry - 1) * 10_000;
        for (const lot of lots) {
          const p = (close / lot.entry - 1) * 10_000;
          if (p > bestPnl) {
            best = lot;
            bestPnl = p;
          }
        }
        const oldest = lots[0]!;
        const oldestPnl = (close / oldest.entry - 1) * 10_000;
        // Late in a 240-bar window with the 20-fill guardrail still unmet,
        // rotate sooner and accept a deeper bounded loss per lot.
        const late = k >= 190 && fillsCount < 21;
        const rotBars = late ? 6 : ROT_BARS;
        const rotMin = late ? -45 : ROT_MIN_BPS;
        let rot: Lot | null = null;
        if (k >= 215 && fillsCount < 20 && k - oldest.bar >= 6) rot = oldest;
        else if (deficit >= ROT_DEFICIT_HARD && k - oldest.bar >= 15) rot = oldest;
        else if (k - best.bar >= rotBars && bestPnl >= rotMin) rot = best;
        else if (k - oldest.bar >= ROT_HARD_BARS && oldestPnl >= -10_000) rot = oldest;
        if (rot !== null) {
          const orders = sellLot(state, rot, close);
          if (orders.length > 0) return orders;
        }
      }

      if (lots.length < LOTS_MAX && dd < DD_STOP) {
        let cadenceBars = deficit >= 3 ? PACE_CADENCE_FAST : PACE_CADENCE_BARS;
        if (k >= 220 && fillsCount < 20) cadenceBars = 4;
        const cadenceBuy = pacing && k - lastBuyBar >= cadenceBars && dipBps >= 3;
        const spacingBuy =
          lots.length > 0 && close <= lots[lots.length - 1]!.entry * (1 - SPACING_BPS / 10_000);
        if (spacingBuy || cadenceBuy) return buyOrder(state, dd);
      }
      return [];
    }

    if (dd >= DD_STOP) return [];
    let dipReq = pacing ? PACE_DIP_BPS : DIP_BPS;
    if (k >= 205 && fillsCount < 20) dipReq = -5;
    if (dipBps >= dipReq) return buyOrder(state, dd);
    return [];
  },
});
