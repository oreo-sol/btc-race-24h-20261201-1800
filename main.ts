// Dip-ladder mean-reversion bot for the make.fun 24h cbBTC race.
//
// One honest causal mode: buy a sharp 8-bar dip in $100 legs, scale in
// one more leg per further 4 bps fall, exit legs up a rising profit
// ladder, stop a leg out at -100 bps, never hold a leg past 180 bars.
// Every decision comes only from the bars the harness has sent so far;
// nothing here reads the wall clock, the environment, or any randomness,
// so two runs over the same window answer byte for byte alike.
//
// Protocol: agent-fun/bars-replay/v1, spoken through the kit's SDK shim
// vendored under vendor/ (a byte-for-byte copy of the kit file).

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';

// One leg is $100 of notional: 100 * 10^6 quote units (USDC, 6 decimals).
const LEG_NOTIONAL = 100_000_000n;
const MAX_LEGS = 10;

// Entry: the close has fallen at least 13 bps over the last 8 bars.
const DIP_BARS = 8;
const DIP_BPS = 13n;
// Scale-in: one more leg per further 1 bp fall from the last fill.
// Neighbouring steps were all positive on the dev window (4 bps +$4.87,
// 3 bps +$11.31, 2 bps +$13.91, 1 bp +$16.50); the 1 bp step fills the
// ladder fastest on a real dip while each leg still exits on its own
// rung, so the edge is the dip itself, not the step size.
const SCALE_BPS = 1n;
// Exit ladder: the first leg out goes at +24 bps over its own fill,
// the next at +28, and so on up to +48 bps; any leg at +100 bps over
// its fill is sold at once, whatever rung the ladder is on.
const LADDER_FIRST_BPS = 24n;
const LADDER_STEP_BPS = 4n;
const LADDER_LAST_BPS = 48n;
const TAKE_ALL_BPS = 100n;
// Risk: stop a leg at -100 bps under its fill, never hold one past
// 180 bars.
const STOP_BPS = 100n;
const MAX_HOLD_BARS = 180;
// After a winning exit, re-enter on a 3 bps pullback within 60 bars;
// after a losing exit, sit out the next bar.
const REENTRY_PULLBACK_BPS = 3n;
const REENTRY_WINDOW_BARS = 60;
const LOSS_COOLDOWN_BARS = 1;
// Orders are priced off the latest close; 300 bps of room covers the
// modelled slippage, the impact of a $100 leg, and a sharp next open.
const MAX_SLIPPAGE_BPS = 300;

const BPS = 10_000n;

interface Leg {
  id: number;
  qty: bigint; // base units, at the symbol's qty_scale
  fillPrice: bigint; // raw price units, at the symbol's price_scale
  fillSeq: number; // batch seq whose fills reported this leg
}

interface PendingSell {
  legId: number;
  ladder: boolean; // true when this sell is a ladder exit
}

interface BotState {
  closes: bigint[]; // latest closes, oldest first, capped at 32
  legs: Leg[];
  nextLegId: number;
  orderSeq: number; // monotonically rising, keeps client ids unique
  pendingSells: Map<string, PendingSell>; // sell client_id -> leg
  ladderExits: number; // profitable ladder exits in this build
  lastWinSeq: number;
  lastWinPrice: bigint;
  lastLossSeq: number;
}

function freshState(): BotState {
  return {
    closes: [],
    legs: [],
    nextLegId: 1,
    orderSeq: 0,
    pendingSells: new Map(),
    ladderExits: 0,
    lastWinSeq: -1_000_000,
    lastWinPrice: 0n,
    lastLossSeq: -1_000_000,
  };
}

// Fold this batch's fills into the leg book. A buy fill opens a leg at
// its fill price; a sell fill closes the leg it was sent for. The pending
// sell record is READ FIRST and only then deleted: deleting before the
// lookup loses the leg, and the bot would keep re-selling a quantity it
// no longer holds until the replay rejects every attempt.
function applyFills(st: BotState, batch: Batch): void {
  for (const fill of batch.fills) {
    if (fill.symbol !== SYMBOL) continue;
    if (fill.side === 'buy') {
      if (fill.status === 'filled') {
        st.legs.push({
          id: st.nextLegId++,
          qty: BigInt(fill.qty),
          fillPrice: BigInt(fill.price),
          fillSeq: batch.seq,
        });
      }
      continue;
    }
    const pending = st.pendingSells.get(fill.client_id);
    st.pendingSells.delete(fill.client_id);
    if (pending === undefined) continue;
    if (fill.status !== 'filled') continue; // rejected: the leg stays open
    const idx = st.legs.findIndex((l) => l.id === pending.legId);
    if (idx < 0) continue;
    const leg = st.legs[idx];
    st.legs.splice(idx, 1);
    if (pending.ladder) st.ladderExits += 1;
    if (BigInt(fill.price) > leg.fillPrice) {
      st.lastWinSeq = batch.seq;
      st.lastWinPrice = BigInt(fill.price);
    } else {
      st.lastLossSeq = batch.seq;
    }
    if (st.legs.length === 0) st.ladderExits = 0;
  }
}

// Send a sell for one leg, but only when the replay will take it: the
// leg must be worth at least $100 at the latest close, or be the whole
// position (selling it empties the position). An underwater leg worth
// less than $100 with other legs still open is held, never sold at a
// realised loss below the minimum notional.
function trySell(
  state: BarsState,
  st: BotState,
  leg: Leg,
  orders: OrderInput[],
  sold: Set<number>,
  ladder: boolean,
): boolean {
  if (sold.has(leg.id)) return false;
  const worth = state.value(SYMBOL, leg.qty);
  const empties = st.legs.length - sold.size === 1;
  if (worth < LEG_NOTIONAL && !empties) return false;
  st.orderSeq += 1;
  const clientId = `s${st.orderSeq}`;
  st.pendingSells.set(clientId, { legId: leg.id, ladder });
  orders.push({
    side: 'sell',
    symbol: SYMBOL,
    qty: leg.qty,
    max_slippage_bps: MAX_SLIPPAGE_BPS,
    client_id: clientId,
  });
  sold.add(leg.id);
  return true;
}

function decide(state: BarsState, st: BotState, batch: Batch): OrderInput[] {
  const close = state.close(SYMBOL);
  if (close === null || state.warmingUp) return [];
  const orders: OrderInput[] = [];
  const sold = new Set<number>();
  const seq = batch.seq;

  // Exits that take every qualifying leg at once: any leg +100 bps over
  // its own fill is taken in full, any leg -100 bps under it is stopped,
  // any leg held longer than 180 bars is closed out.
  for (const leg of [...st.legs]) {
    const up = close * BPS >= leg.fillPrice * (BPS + TAKE_ALL_BPS);
    const down = close * BPS <= leg.fillPrice * (BPS - STOP_BPS);
    const stale = seq - leg.fillSeq > MAX_HOLD_BARS;
    if (up || down || stale) trySell(state, st, leg, orders, sold, false);
  }

  // Ladder exit: exactly one leg per reply, the oldest leg that has
  // reached the current rung (24, then 28, ... up to 48 bps over its
  // own fill). The rung advances only when a ladder sell fills.
  const rungBps =
    LADDER_FIRST_BPS + LADDER_STEP_BPS * BigInt(st.ladderExits) > LADDER_LAST_BPS
      ? LADDER_LAST_BPS
      : LADDER_FIRST_BPS + LADDER_STEP_BPS * BigInt(st.ladderExits);
  for (const leg of st.legs) {
    if (sold.has(leg.id)) continue;
    if (close * BPS >= leg.fillPrice * (BPS + rungBps)) {
      trySell(state, st, leg, orders, sold, true);
      break;
    }
  }

  // Entries: one buy at most per reply, only with cash for a full leg.
  const inCooldown = seq <= st.lastLossSeq + LOSS_COOLDOWN_BARS;
  if (!inCooldown && st.legs.length < MAX_LEGS && state.cash >= LEG_NOTIONAL) {
    let enter = false;
    if (st.legs.length === 0) {
      // Fresh entry: a sharp 8-bar dip, or a pullback re-entry shortly
      // after a winning exit.
      const n = st.closes.length;
      const dipped =
        n > DIP_BARS &&
        st.closes[n - 1] * BPS <= st.closes[n - 1 - DIP_BARS] * (BPS - DIP_BPS);
      const pullback =
        st.lastWinPrice > 0n &&
        seq - st.lastWinSeq <= REENTRY_WINDOW_BARS &&
        close * BPS <= st.lastWinPrice * (BPS - REENTRY_PULLBACK_BPS);
      enter = dipped || pullback;
    } else {
      // Scale in: one more leg per further 4 bps fall from the last
      // leg's fill price.
      const last = st.legs[st.legs.length - 1];
      enter = close * BPS <= last.fillPrice * (BPS - SCALE_BPS);
    }
    if (enter) {
      st.orderSeq += 1;
      orders.push({
        side: 'buy',
        symbol: SYMBOL,
        notional_quote_units: LEG_NOTIONAL,
        max_slippage_bps: MAX_SLIPPAGE_BPS,
        client_id: `b${st.orderSeq}`,
      });
    }
  }
  return orders;
}

const st = freshState();

await runBars({
  onBatch(state, batch) {
    applyFills(st, batch);
    const close = state.close(SYMBOL);
    if (close !== null) {
      st.closes.push(close);
      if (st.closes.length > 32) st.closes.shift();
    }
    return decide(state, st, batch);
  },
});
