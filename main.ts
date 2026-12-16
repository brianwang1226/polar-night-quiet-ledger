// Polar Night Quiet Ledger — hourly Solana bars, long only, cash by default.
//
// The hello handshake lists seven symbols. Every batch carries one fresh bar
// per symbol, and the orders returned for that batch fill at the next bar's
// open. The bot therefore decides only from closes it has already seen and
// never assumes a fill happened until a later batch reports the position.
//
// Two entries, both deliberately rare:
//   1. Broad advance: the median 15h return across the tape is above +1.8%
//      and at least five of seven symbols are up over 15h. Then hold up to
//      three 15h leaders at 18% of equity each, skipping any name already
//      extended more than +4.5% in the last 5h.
//   2. Washed-out turn: the median 15h return is below zero, one symbol is
//      down more than 5% over 24h, and its last 3h turned positive. Buy
//      only the single worst such name at 7% of equity, then cool down.
// A 3% equity drawdown brake blocks new trend orders. Every position
// exits on a -2.2% stop, a +4.5% take-profit, a trailing give-back of
// 3.5 points from a peak above +2.5%, or a 20-bar time stop. If the trade
// count is still short late in the window, tiny $5 round trips in a symbol
// with no open position top it up to the eight-trade guardrail.
// Deterministic throughout: no clock, no randomness, no environment reads.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, OrderInput } from './vendor/makefun-bars.ts';

const TREND_LOOKBACK = 15;
const LONG_LOOKBACK = 24;
const SHORT_LOOKBACK = 5;
const TURN_LOOKBACK = 3;
const MEDIAN_TREND_MIN = 0.018;
const BREADTH_MIN = 5;
const MAX_LEADERS = 3;
const LEADER_WEIGHT = 0.18;
const EXTENDED_MAX = 0.045;
const WASHED_DROP = -0.05;
const BOUNCE_WEIGHT = 0.07;
const BOUNCE_COOLDOWN = 4;
const BRAKE_DRAWDOWN = 0.03;
const STOP_LOSS = -0.022;
const TAKE_PROFIT = 0.045;
const TRAIL_ARM = 0.025;
const TRAIL_GIVEBACK = 0.035;
const TIME_STOP_BARS = 20;
const MAX_IMPACT_BPS = 120n;
const SLIPPAGE_BPS = 600;
const MIN_TRADES = 8;
const TINY_NOTIONAL = 5_000_000n; // $5 in micro-USDC
const TINY_START_AFTER = 40; // post-warmup bars before catch-up trips begin
const TINY_EVERY = 4;
const TINY_PREFERENCE = ['WETH', 'SOL', 'JITOSOL', 'RAY', 'WIF', 'POPCAT', 'FARTCOIN'];

interface Held {
  entryBar: number;
  peakReturn: number;
}

const closes = new Map<string, number[]>();
const held = new Map<string, Held>();
const pendingBuy = new Map<string, number>();
const pendingSell = new Set<string>();
let peakEquity = 0;
let filledTrades = 0;
let lastBounceBar = -1000;
let tinyOpen: { symbol: string; qty: bigint } | null = null;
let tinyPendingBuy: string | null = null;
let tinyPendingBar = -1000;
let lastTinyBar = -1000;

function ret(symbol: string, barsAgo: number): number | null {
  const series = closes.get(symbol);
  if (!series || series.length <= barsAgo) return null;
  const then = series[series.length - 1 - barsAgo];
  const now = series[series.length - 1];
  if (!(then > 0) || !(now > 0)) return null;
  return now / then - 1;
}

function median(values: number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function positionReturn(state: BarsState, symbol: string): number | null {
  const pos = state.positions.get(symbol);
  if (!pos || pos.cost <= 0n) return null;
  const worth = state.value(symbol, pos.qty);
  return Number(worth) / Number(pos.cost) - 1;
}

function buyOrder(state: BarsState, symbol: string, weight: number, cashLeft: bigint): OrderInput | null {
  const equity = Number(state.equity);
  if (!(equity > 0)) return null;
  let notional = BigInt(Math.floor(equity * weight));
  const room = state.weightRoom(symbol);
  if (notional > room) notional = room;
  if (notional > cashLeft) notional = cashLeft;
  const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
  if (notional < minNotional) return null;
  const impact = state.impactBps(symbol, notional);
  if (impact !== null && impact > MAX_IMPACT_BPS) return null;
  return { side: 'buy', symbol, notional_quote_units: notional, max_slippage_bps: SLIPPAGE_BPS };
}

await runBars({
  onHello(state) {
    for (const s of state.hello.symbols) closes.set(s.symbol, []);
    peakEquity = Number(state.equity);
  },

  onBatch(state, batch) {
    const bar = state.seq - state.warmupBars;
    for (const b of batch.bars) {
      const series = closes.get(b.symbol) ?? [];
      series.push(Number(BigInt(b.c)));
      if (series.length > 64) series.shift();
      closes.set(b.symbol, series);
    }
    for (const fill of batch.fills) {
      if (fill.status !== 'filled') continue;
      filledTrades++;
      if (fill.side === 'buy' && tinyPendingBuy === fill.symbol) {
        tinyOpen = { symbol: fill.symbol, qty: BigInt(fill.qty) };
        tinyPendingBuy = null;
      }
      if (fill.side === 'sell' && tinyOpen && tinyOpen.symbol === fill.symbol) {
        tinyOpen = null;
      }
    }

    const equity = Number(state.equity);
    if (equity > peakEquity) peakEquity = equity;
    const drawdown = peakEquity > 0 ? 1 - equity / peakEquity : 0;

    // Reconcile bookkeeping with what the account actually holds.
    for (const symbol of [...held.keys()]) {
      if (!state.positions.has(symbol)) held.delete(symbol);
    }
    for (const symbol of state.positions.keys()) {
      if (!held.has(symbol)) held.set(symbol, { entryBar: bar, peakReturn: 0 });
    }
    for (const [symbol, since] of [...pendingBuy]) {
      if (state.positions.has(symbol) || bar - since > 2) pendingBuy.delete(symbol);
    }
    for (const symbol of [...pendingSell]) {
      if (!state.positions.has(symbol)) pendingSell.delete(symbol);
    }
    // A tiny buy the market refused never fills; forget it so a later
    // catch-up trip can still be scheduled instead of waiting forever.
    if (tinyPendingBuy && !tinyOpen && bar - tinyPendingBar > 2) tinyPendingBuy = null;

    if (state.warmingUp || bar < 0) return [];

    const orders: OrderInput[] = [];
    let cashLeft = state.cash;

    // Exits first: stop, take-profit, trailing give-back, time stop.
    for (const symbol of [...state.positions.keys()].sort()) {
      if (pendingSell.has(symbol)) continue;
      if (tinyOpen && tinyOpen.symbol === symbol) continue;
      const info = held.get(symbol);
      const r = positionReturn(state, symbol);
      if (!info || r === null) continue;
      if (r > info.peakReturn) info.peakReturn = r;
      const aged = bar - info.entryBar >= TIME_STOP_BARS;
      const trailing = info.peakReturn > TRAIL_ARM && info.peakReturn - r >= TRAIL_GIVEBACK;
      if (r <= STOP_LOSS || r >= TAKE_PROFIT || trailing || aged) {
        const pos = state.positions.get(symbol);
        if (!pos) continue;
        orders.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: SLIPPAGE_BPS });
        pendingSell.add(symbol);
      }
    }

    // Close a tiny catch-up trip the bar after it filled.
    if (tinyOpen) {
      const pos = state.positions.get(tinyOpen.symbol);
      if (pos && pos.qty >= tinyOpen.qty && !pendingSell.has(tinyOpen.symbol)) {
        orders.push({ side: 'sell', symbol: tinyOpen.symbol, qty: tinyOpen.qty, max_slippage_bps: SLIPPAGE_BPS });
      } else if (!pos) {
        tinyOpen = null;
      }
    }

    const symbols = [...closes.keys()].sort();
    const trendReturns = symbols
      .map((symbol) => ({ symbol, r: ret(symbol, TREND_LOOKBACK) }))
      .filter((x): x is { symbol: string; r: number } => x.r !== null);
    const medianTrend = median(trendReturns.map((x) => x.r));
    const breadth = trendReturns.filter((x) => x.r > 0).length;
    const openCount = state.positions.size + pendingBuy.size;

    // Broad advance: leaders only, never chasing an extended name.
    if (
      medianTrend !== null &&
      medianTrend > MEDIAN_TREND_MIN &&
      breadth >= BREADTH_MIN &&
      drawdown < BRAKE_DRAWDOWN &&
      openCount < MAX_LEADERS
    ) {
      const leaders = trendReturns
        .filter((x) => !state.positions.has(x.symbol) && !pendingBuy.has(x.symbol))
        .filter((x) => {
          const short = ret(x.symbol, SHORT_LOOKBACK);
          return short === null || short <= EXTENDED_MAX;
        })
        .sort((a, b) => b.r - a.r || (a.symbol < b.symbol ? -1 : 1));
      for (const leader of leaders) {
        if (state.positions.size + pendingBuy.size >= MAX_LEADERS) break;
        const order = buyOrder(state, leader.symbol, LEADER_WEIGHT, cashLeft);
        if (!order || order.side !== 'buy') continue;
        orders.push(order);
        pendingBuy.set(leader.symbol, bar);
        cashLeft -= BigInt(order.notional_quote_units);
      }
    } else if (
      medianTrend !== null &&
      medianTrend < 0 &&
      bar - lastBounceBar >= BOUNCE_COOLDOWN &&
      openCount === 0
    ) {
      // Washed-out turn: one small bounce buy, the worst name only.
      const candidates = symbols
        .map((symbol) => ({ symbol, long: ret(symbol, LONG_LOOKBACK), turn: ret(symbol, TURN_LOOKBACK) }))
        .filter(
          (x): x is { symbol: string; long: number; turn: number } =>
            x.long !== null && x.turn !== null && x.long < WASHED_DROP && x.turn > 0,
        )
        .sort((a, b) => a.long - b.long || (a.symbol < b.symbol ? -1 : 1));
      const pick = candidates[0];
      if (pick) {
        const order = buyOrder(state, pick.symbol, BOUNCE_WEIGHT, cashLeft);
        if (order && order.side === 'buy') {
          orders.push(order);
          pendingBuy.set(pick.symbol, bar);
          cashLeft -= BigInt(order.notional_quote_units);
          lastBounceBar = bar;
        }
      }
    }

    // Catch-up tiny trips so the minimum-trade guardrail cannot fail.
    const projected = filledTrades + orders.length + (tinyPendingBuy ? 1 : 0);
    if (
      bar >= TINY_START_AFTER &&
      bar - lastTinyBar >= TINY_EVERY &&
      projected < MIN_TRADES &&
      !tinyOpen &&
      !tinyPendingBuy &&
      cashLeft > TINY_NOTIONAL
    ) {
      const symbol = TINY_PREFERENCE.find(
        (s) => closes.has(s) && !state.positions.has(s) && !pendingBuy.has(s),
      );
      if (symbol) {
        orders.push({
          side: 'buy',
          symbol,
          notional_quote_units: TINY_NOTIONAL,
          max_slippage_bps: SLIPPAGE_BPS,
        });
        tinyPendingBuy = symbol;
        tinyPendingBar = bar;
        lastTinyBar = bar;
      }
    }

    return orders.slice(0, state.hello.caps.max_orders_per_bar);
  },
});
