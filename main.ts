// BTC scalp race bot — btc-race-4h-20261201-1000
//
// Two independent legs share one long-only CBBTC position against $1,000 paper
// USDC. Every amount is an integer in micro-USDC (quote units); every price is
// an integer at the symbol's price scale. No network, no wall clock, no
// randomness: the same bars always produce the same orders.
//
// Leg A — trend rider. Watches the return over the last 90 closed bars.
//   * return above +0.10%  -> deploy half of the deployable cash
//   * return above +1.00%  -> deploy the rest of the deployable cash
//   * return below -1.20%  -> liquidate the whole trend leg
//   In between it sits still, riding chop instead of churning on it.
// Leg B — paced dip scalper. Buys exactly $100 whenever a single minute
// drops hard enough, sells on a quick pop or after a fixed hold. A pace
// keeper compares filled trades against 26 per 240 bars and loosens or
// tightens the dip trigger so the bot stays near that cadence.
//
// Sells are sized by notional: a sell is always worth at least $101 at the
// latest close, so a dip can never push a partial sell under the $100
// minimum-notional floor. When the position hits zero the scalper's state
// resets, so a trend exit can never strand it in "holding" with nothing
// left to sell.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

const TICKER = 'CBBTC';

// --- tuned constants (bps unless noted) ------------------------------------
const LOOKBACK = 90; // bars behind the 90-bar trend return
const RIDER_FIRST = 10; // +0.10%: first tranche trigger
const RIDER_SECOND = 100; // +1.00%: second tranche trigger
const RIDER_ABANDON = -120; // -1.20%: liquidate the trend leg
const DIP_NORMAL = 4; // scalp buy: minute down 4 bps or more
const DIP_BEHIND = 2; // behind pace: buy on a 2 bp dip
const DIP_AHEAD = 5; // ahead of pace: wait for a 5 bp dip
const POP_NORMAL = 15; // scalp sell: minute up 15 bps or more
const HOLD_NORMAL = 20; // scalp sell: after 20 bars held
const HOLD_BEHIND = 6; // behind pace: sell after 6 bars held
const PACE_PER = 26; // target fills ...
const PACE_WINDOW = 240; // ... per this many scored bars
const SCALP_TICKET = 100_000_000n; // $100 per scalp buy, in quote units
const CASH_BUFFER = 100_000_000n; // $100 the trend leg never touches
const SELL_FLOOR = 101_000_000n; // a sell is worth at least $101
const MAX_SLIP = 200; // max slippage allowed on any order, bps

// --- per-run bookkeeping ----------------------------------------------------
const closes: bigint[] = []; // latest closes, oldest first (capped)
let fillsDone = 0; // filled orders so far (drives the pace keeper)
let scoredBars = 0; // non-warmup batches answered
let trendQty = 0n; // units bought by the trend leg, still held
let trendStep = 0; // 0 flat, 1 first tranche in, 2 fully in
let scalpQty = 0n; // units bought by the scalper, still held
let scalpHolding = false; // scalper currently owns a ticket
let scalpAge = 0; // bars since the scalper's ticket filled
let idCounter = 0; // client ids: "t<n>" trend, "s<n>" scalp

function nextId(prefix: string): string {
  idCounter += 1;
  return `${prefix}${idCounter}`;
}

/** Return of `now` against `then`, in basis points (truncated toward zero). */
function returnBps(now: bigint, then: bigint): bigint {
  if (then <= 0n) return 0n;
  return ((now - then) * 10_000n) / then;
}

/** Units of the symbol worth `notional` quote units at `price`. */
function unitsFor(state: BarsState, notional: bigint, price: bigint): bigint {
  const sym = state.symbols.get(TICKER);
  if (sym === undefined || price <= 0n) return 0n;
  const up = 10n ** BigInt(sym.qty_scale + sym.price_scale);
  const down = price * 10n ** BigInt(state.hello.capital.quote_scale);
  return (notional * up) / down;
}

/** How much of the symbol the account holds right now, in units. */
function heldUnits(state: BarsState): bigint {
  return state.positions.get(TICKER)?.qty ?? 0n;
}

/**
 * Fold this batch's fills into the leg bookkeeping. Fills are the only source
 * of truth for what each leg owns: an order is never assumed filled until the
 * harness reports it, and a rejection changes nothing.
 */
function absorbFills(state: BarsState, batch: Batch): void {
  for (const fill of batch.fills) {
    if (fill.symbol !== TICKER || fill.status !== 'filled') continue;
    fillsDone += 1;
    const qty = BigInt(fill.qty);
    if (fill.side === 'buy') {
      if (fill.client_id.startsWith('t')) {
        trendQty += qty;
        trendStep = trendStep < 2 ? trendStep + 1 : 2;
      } else if (fill.client_id.startsWith('s')) {
        scalpQty += qty;
        scalpHolding = true;
        scalpAge = 0;
      }
    } else {
      // A sell spends the named leg first, then the other leg if it must.
      let rest = qty;
      if (fill.client_id.startsWith('t')) {
        const fromTrend = trendQty < rest ? trendQty : rest;
        trendQty -= fromTrend;
        rest -= fromTrend;
        if (trendQty === 0n) trendStep = 0;
        scalpQty -= rest < scalpQty ? rest : scalpQty;
      } else {
        const fromScalp = scalpQty < rest ? scalpQty : rest;
        scalpQty -= fromScalp;
        rest -= fromScalp;
        trendQty -= rest < trendQty ? rest : trendQty;
        if (trendQty === 0n) trendStep = 0;
      }
    }
  }
  // Self-heal: the legs must add up to the real position, and an empty
  // position means both legs are flat — including the scalper's state.
  const total = heldUnits(state);
  if (total === 0n) {
    trendQty = 0n;
    scalpQty = 0n;
    trendStep = 0;
    scalpHolding = false;
    scalpAge = 0;
  } else {
    if (scalpQty > total) scalpQty = total;
    trendQty = total - scalpQty;
    if (trendQty === 0n) trendStep = 0;
    scalpHolding = scalpQty > 0n;
  }
}

/** Decide this batch's orders. One reply, at most a few orders. */
function decide(state: BarsState, batch: Batch): OrderInput[] {
  absorbFills(state, batch);
  const bar = batch.bars.find((b) => b.symbol === TICKER);
  if (bar === undefined) return []; // CBBTC absent this minute: sit out
  if (state.warmingUp) {
    closes.push(BigInt(bar.c));
    if (closes.length > LOOKBACK + 1) closes.shift();
    return []; // warm-up bars build history; orders on them are rejected
  }
  scoredBars += 1;

  const close = BigInt(bar.c);
  const prevClose = closes.length > 0 ? closes[closes.length - 1] : close;
  closes.push(close);
  if (closes.length > LOOKBACK + 1) closes.shift();

  const minuteMove = returnBps(close, prevClose);
  const trendMove =
    closes.length > LOOKBACK
      ? returnBps(close, closes[closes.length - 1 - LOOKBACK])
      : 0n;

  if (scalpHolding) scalpAge += 1;

  // Pace keeper: how many fills should have happened by now, versus how
  // many did. A one-trade deadband around the target keeps the scalper from
  // flipping between "behind" and "ahead" on fractional expectations early
  // in the window, when a single fill swings the comparison either way.
  const expectedFills = (scoredBars * PACE_PER) / PACE_WINDOW;
  const behind = fillsDone < expectedFills - 1;
  const ahead = fillsDone > expectedFills + 1;

  const orders: OrderInput[] = [];
  const total = heldUnits(state);
  const cash = state.cash;

  // --- Leg A: trend rider ---------------------------------------------------
  if (trendQty > 0n && trendMove < BigInt(RIDER_ABANDON)) {
    // Liquidate the whole trend leg. If its value slipped under the sell
    // floor, take the rest of the position with it so the sell stays legal.
    let sellQty = trendQty;
    if (state.value(TICKER, sellQty, close) < SELL_FLOOR) sellQty = total;
    orders.push({ side: 'sell', symbol: TICKER, qty: sellQty, max_slippage_bps: MAX_SLIP, client_id: nextId('t') });
  } else if (trendStep === 0 && trendMove > BigInt(RIDER_FIRST)) {
    const deployable = cash > CASH_BUFFER ? cash - CASH_BUFFER : 0n;
    const ticket = deployable / 2n;
    if (ticket >= SCALP_TICKET) {
      orders.push({ side: 'buy', symbol: TICKER, notional_quote_units: ticket, max_slippage_bps: MAX_SLIP, client_id: nextId('t') });
    }
  } else if (trendStep === 1 && trendMove > BigInt(RIDER_SECOND)) {
    const deployable = cash > CASH_BUFFER ? cash - CASH_BUFFER : 0n;
    if (deployable >= SCALP_TICKET) {
      orders.push({ side: 'buy', symbol: TICKER, notional_quote_units: deployable, max_slippage_bps: MAX_SLIP, client_id: nextId('t') });
    }
  }

  // --- Leg B: paced dip scalper ---------------------------------------------
  const dipTrigger = behind ? DIP_BEHIND : ahead ? DIP_AHEAD : DIP_NORMAL;
  const holdLimit = behind ? HOLD_BEHIND : HOLD_NORMAL;
  if (scalpHolding) {
    const pop = minuteMove >= BigInt(POP_NORMAL);
    const stale = scalpAge >= holdLimit;
    if (pop || stale) {
      // Sell the scalper's ticket. If it is worth less than the floor, size
      // the sell up to $101 so it clears the minimum-notional rule.
      let sellQty = scalpQty;
      if (state.value(TICKER, sellQty, close) < SELL_FLOOR) {
        sellQty = unitsFor(state, SELL_FLOOR, close);
        if (sellQty > total) sellQty = total;
      }
      if (sellQty > 0n) {
        orders.push({ side: 'sell', symbol: TICKER, qty: sellQty, max_slippage_bps: MAX_SLIP, client_id: nextId('s') });
      }
    }
  } else if (minuteMove <= BigInt(-dipTrigger)) {
    // One fresh $100 ticket, only if the cash is actually there. The trend
    // leg's second tranche leaves exactly the buffer behind, so a scalp buy
    // and a trend buy in the same reply can never overspend the cash.
    const spent = orders.reduce((sum, o) => (o.side === 'buy' ? sum + BigInt(o.notional_quote_units) : sum), 0n);
    if (cash - spent >= SCALP_TICKET) {
      orders.push({ side: 'buy', symbol: TICKER, notional_quote_units: SCALP_TICKET, max_slippage_bps: MAX_SLIP, client_id: nextId('s') });
    }
  }

  return orders;
}

await runBars({
  onBatch(state, batch) {
    return decide(state, batch);
  },
});
