// BTC scalp bot for agent-fun/bars-replay/v1: long-only CBBTC on 1-minute bars.
//
// Strategy, in one paragraph: a core position is opened on either of two
// entries -- a dip of at least 15 bps under the 40-bar simple moving average,
// or a 30-bar breakout close -- sized at 65% of equity and split into chunks
// of about 120 USDC (splitting costs nothing extra: impact is charged on the
// sum at one open, and the fee is a percentage). The core exits whole at
// +60 bps over its cost, -80 bps under it, or after 240 bars. A cadence
// backstop keeps the bot trading through quiet stretches: after 34 bars with
// no filled order it either trims and rebuys a 110 USDC slice of a held core,
// or, when flat, takes a 100 USDC scalp that exits three bars later. Every
// decision reads only bar closes, fills and the account: no clock, no random,
// no environment, so two runs on the same bars answer byte for byte alike.

import { runBars, type BarsState, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
const SMA_BARS = 40;
const DIP_BPS = 15;
const BREAKOUT_BARS = 30;
const SIZE_BPS = 4500;
const CHUNK_UNITS = 120_000_000n;
const SLICE_UNITS = 110_000_000n;
const SCALP_UNITS = 100_000_000n;
const TP_NUM = 1006n;
const SL_NUM = 992n;
const MAX_HOLD_BARS = 240;
const COOLDOWN_BARS = 5;
const CADENCE_BARS = 34;
const SCALP_HOLD_BARS = 3;
const CORE_SLIPPAGE_BPS = 150;
const SIDE_SLIPPAGE_BPS = 100;

const closes: number[] = [];
let barsSinceTrade = 0;
let entryBar = -1;
let cooldownUntil = -1;
let rebuySlice = false;
let scalpExitBar = -1;
let scalpActive = false;

function sma(bars: number): number | null {
  if (closes.length < bars) return null;
  let sum = 0;
  for (let i = closes.length - bars; i < closes.length; i++) sum += closes[i];
  return sum / bars;
}

function splitBuys(total: bigint, minNotional: bigint): BuyInput[] {
  if (total < minNotional) return [];
  let chunks = Number(total / CHUNK_UNITS);
  if (chunks < 1) chunks = 1;
  if (chunks > 8) chunks = 8;
  const each = total / BigInt(chunks);
  const orders: BuyInput[] = [];
  let left = total;
  for (let i = 0; i < chunks; i++) {
    const amount = i === chunks - 1 ? left : each;
    if (amount < minNotional) break;
    orders.push({ side: 'buy', symbol: SYMBOL, notional_quote_units: amount, max_slippage_bps: CORE_SLIPPAGE_BPS });
    left -= amount;
  }
  return orders;
}

function splitSells(state: BarsState, qty: bigint, minNotional: bigint): SellInput[] {
  const value = state.value(SYMBOL, qty);
  if (value <= 0n) return [];
  let chunks = Number(value / CHUNK_UNITS);
  if (chunks < 1) chunks = 1;
  if (chunks > 8) chunks = 8;
  const orders: SellInput[] = [];
  let leftQty = qty;
  for (let i = 0; i < chunks && leftQty > 0n; i++) {
    const slice = i === chunks - 1 ? leftQty : qty / BigInt(chunks);
    if (slice <= 0n) break;
    const sliceValue = state.value(SYMBOL, slice);
    if (sliceValue < minNotional && slice !== leftQty) break;
    orders.push({ side: 'sell', symbol: SYMBOL, qty: slice, max_slippage_bps: CORE_SLIPPAGE_BPS });
    leftQty -= slice;
  }
  return orders;
}

await runBars({
  onBatch(state, batch) {
    let sawBar = false;
    for (const bar of batch.bars) {
      if (bar.symbol !== SYMBOL) continue;
      closes.push(Number(bar.c));
      sawBar = true;
    }
    let traded = false;
    for (const fill of batch.fills) {
      if (fill.status === 'filled' && !fill.client_id.startsWith('_')) traded = true;
    }
    if (traded) barsSinceTrade = 0;
    else if (sawBar) barsSinceTrade += 1;
    if (!sawBar || state.warmingUp) return [];

    const held = state.positions.get(SYMBOL);
    const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
    const seq = batch.seq;

    if (held !== undefined && entryBar < 0) entryBar = seq;
    if (held === undefined) {
      entryBar = -1;
      scalpActive = false;
      scalpExitBar = -1;
      rebuySlice = false;
    }

    if (held !== undefined) {
      const value = state.value(SYMBOL, held.qty);
      const takeProfit = value * 1000n >= held.cost * TP_NUM;
      const stopLoss = value * 1000n <= held.cost * SL_NUM;
      const timedOut = entryBar >= 0 && seq - entryBar >= MAX_HOLD_BARS;
      const scalpDone = scalpActive && scalpExitBar >= 0 && seq >= scalpExitBar;
      if (takeProfit || stopLoss || timedOut || scalpDone) {
        cooldownUntil = seq + COOLDOWN_BARS;
        scalpActive = false;
        scalpExitBar = -1;
        rebuySlice = false;
        return splitSells(state, held.qty, minNotional);
      }
      if (rebuySlice) {
        rebuySlice = false;
        const room = state.weightRoom(SYMBOL);
        const amount = SLICE_UNITS < state.cash ? SLICE_UNITS : state.cash;
        const capped = amount < room ? amount : room;
        if (capped >= minNotional) {
          return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: capped, max_slippage_bps: SIDE_SLIPPAGE_BPS }];
        }
        return [];
      }
      if (barsSinceTrade >= CADENCE_BARS && value >= SLICE_UNITS * 2n) {
        const sliceQty = (held.qty * SLICE_UNITS) / value;
        if (sliceQty > 0n && state.value(SYMBOL, sliceQty) >= minNotional) {
          rebuySlice = true;
          return [{ side: 'sell', symbol: SYMBOL, qty: sliceQty, max_slippage_bps: SIDE_SLIPPAGE_BPS }];
        }
      }
      return [];
    }

    if (seq < cooldownUntil) return [];
    const close = closes[closes.length - 1];
    const average = sma(SMA_BARS);
    let entry = false;
    if (average !== null && close * 10000 < average * (10000 - DIP_BPS)) entry = true;
    if (!entry && closes.length > BREAKOUT_BARS && average !== null && close > average) {
      let highest = 0;
      for (let i = closes.length - 1 - BREAKOUT_BARS; i < closes.length - 1; i++) {
        if (closes[i] > highest) highest = closes[i];
      }
      if (close >= highest) entry = true;
    }
    if (entry) {
      let target = (state.equity * BigInt(SIZE_BPS)) / 10000n;
      if (target > state.cash) target = state.cash;
      const room = state.weightRoom(SYMBOL);
      if (target > room) target = room;
      return splitBuys(target, minNotional);
    }
    if (barsSinceTrade >= CADENCE_BARS && closes.length > SMA_BARS) {
      const room = state.weightRoom(SYMBOL);
      const amount = SCALP_UNITS < state.cash ? SCALP_UNITS : state.cash;
      const capped = amount < room ? amount : room;
      if (capped >= minNotional) {
        scalpActive = true;
        scalpExitBar = seq + SCALP_HOLD_BARS;
        return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: capped, max_slippage_bps: SIDE_SLIPPAGE_BPS }];
      }
    }
    return [];
  },
});
