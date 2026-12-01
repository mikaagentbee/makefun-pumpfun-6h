// Six-Hour Pump.fun Paper Trading Sprint — trailing-stop rider.
//
// What the dev window taught us (measured on the kit's own replay, 1,222 coins):
// - Most new pump.fun coins bleed: the median coin ends ~14% below the price
//   where its real SOL first hits 1, and its pump, when it comes, ends in a
//   cliff dump that gives no warning — a trailing stop cannot save a position
//   from a 2-slot crash, so the only durable edge is to ride the pump while it
//   lasts and let the trail bank the gain on the way down.
// - 28 of the 35 coins that complete (migrate at 85 SOL real) do it inside a
//   single slot, so they are unbuyable by any bot; the ~7 buyable ones are
//   sustained runners with hundreds of trades over hundreds of slots.
// - Stop-losses and forced time exits are net losers here: they realise the
//   bleed on the ~80% of coins that never pump, while the winners need room.
//   The configuration that stayed positive on the dev window is therefore:
//   buy early and small-ish, no stop-loss, no take-profit, no time limit —
//   only a trailing stop that arms once the position is up 10% and exits on a
//   15% pullback from its best value. Positions that never pump are simply
//   held to the replay's flatten/complete close.
// - Stake is 0.1 SOL: big enough that the 0.000105 SOL tx fee per order is a
//   small share, small enough that five open positions risk little, and it
//   only buys once the 1%-of-real-reserve cap allows a full 0.1 SOL buy
//   (real SOL >= 10), which also filters for coins with real buying behind
//   them. One buy per coin, never re-entered. A coin that already ran >2x
//   from its first trade before the cap allows the buy is skipped: buying
//   that top lost money on the dev window, and skipping it also steadied
//   the window's second half from -0.22 SOL to ~breakeven.
//
// Deterministic by construction: no clock, no environment, no randomness;
// iteration only over insertion-ordered maps fed by the batch stream.

import { LAMPORTS_PER_SOL, runBot, type Batch, type BotState, type OrderInput, type Pubkey } from './vendor/makefun-bot.ts';

/** SOL staked into one position (single buy, no adds). */
const STAKE_LAMPORTS = LAMPORTS_PER_SOL / 10n;
/** Trailing stop: exit on a fall of this share from the position's best value. */
const TRAIL = 0.15;
/** The trailing stop arms once the position's value reaches cost * (1 + ARM). */
const ARM = 0.1;
/** Never buy a coin that already ran this far above its first-trade price:
// by the time the size cap allows a 0.1 SOL buy, a coin up >2x from its
// first trade is a top being bought, not a runner being caught — on the dev
// window the two such buys were both losers, and skipping them also turned
// the window's second half from -0.22 SOL to ~breakeven. */
const MAX_ENTRY_MULT = 2;
/** Curve fee (protocol 95 bps + creator 30 bps) used to value a position. */
const CURVE_FEE = 0.0125;

const LAMPORTS = 1e9;

interface Held {
  /** Best net sell value seen so far (SOL). */
  peakValue: number;
  /** A sell is already decided for this position. */
  exiting: boolean;
  /** Some buy of this position filled. */
  filled: boolean;
}

/** Coins bought already (one entry per coin, ever). */
const entered = new Set<Pubkey>();
/** Open positions, by mint. */
const held = new Map<Pubkey, Held>();
/** First-trade price per coin (virtual quote / virtual token), for the entry cap. */
const firstPrice = new Map<Pubkey, number>();

await runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    const orders: OrderInput[] = [];
    const cap = state.hello.caps.max_orders_per_batch;
    const tx = Number(state.txFeeLamports()) / LAMPORTS;
    // Record every coin's first-trade price up front, on its own pass: the
    // entry loop below can break early when the position slots are full, and
    // a first price recorded late (after the coin already pumped) would make
    // the entry cap compare against the pumped price and never fire.
    for (const e of batch.events) {
      if (e.event !== 'TradeEvent') continue;
      if (!firstPrice.has(e.mint)) {
        firstPrice.set(e.mint, Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves));
      }
    }
    const marks = new Map(batch.marks.map((m) => [m.mint, m] as const));
    const pendingByMint = new Set<Pubkey>();
    for (const po of state.pending.values()) pendingByMint.add(po.order.mint);

    // --- Exits: trailing stop only. ---
    for (const [mint, h] of held) {
      const pos = state.positions.get(mint);
      const curve = state.curves.get(mint);
      if (pos === undefined) {
        // Position gone (sold, completed, flattened): forget it unless a buy
        // is still in flight, in which case keep the record.
        if (!pendingByMint.has(mint)) held.delete(mint);
        continue;
      }
      h.filled = true;
      if (curve === undefined || curve.complete) continue;
      const mk = marks.get(mint);
      const vq = mk ? Number(mk.virtual_quote_reserves) : Number(curve.virtual_quote_reserves);
      const vt = mk ? Number(mk.virtual_token_reserves) : Number(curve.virtual_token_reserves);
      const tokens = Number(pos.token_amount);
      // Net SOL the position would pay if sold now (curve fees + tx fee off).
      const value = ((tokens * vq) / (vt + tokens) / LAMPORTS) * (1 - CURVE_FEE) - tx;
      const cost = Number(pos.cost_lamports) / LAMPORTS;
      if (value > h.peakValue) h.peakValue = value;
      // Exit once the trailing stop is armed and the value pulled back from
      // its best. `exiting` stays set so a rejected sell is retried next batch.
      let exit = h.exiting;
      if (!exit && h.peakValue >= cost * (1 + ARM) && value < h.peakValue * (1 - TRAIL)) exit = true;
      if (!exit) continue;
      h.exiting = true;
      let sellPending = false;
      for (const po of state.pending.values()) {
        if (po.order.mint === mint && po.order.side === 'sell') sellPending = true;
      }
      if (sellPending) continue;
      if (orders.length >= cap) break;
      orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
    }

    // --- Entries: buy a fresh coin once the size cap allows the full stake. ---
    let free = Number(state.freeCashLamports()) / LAMPORTS;
    let slotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();
    for (const e of batch.events) {
      if (orders.length >= cap || slotsLeft <= 0) break;
      if (e.event !== 'TradeEvent') continue;
      const mint = e.mint;
      if (entered.has(mint) || held.has(mint) || pendingByMint.has(mint)) continue;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      // Entry price is the curve's latest reserves (the whole batch folded
      // in), not this one trade's — a coin can run far inside a single batch.
      const price = Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
      if (price > firstPrice.get(mint)! * MAX_ENTRY_MULT) continue;
      if (state.maxBuyLamports(mint) < STAKE_LAMPORTS) continue;
      if (free < 0.1 + tx) continue;
      orders.push({ side: 'buy', mint, quote_lamports: STAKE_LAMPORTS, max_slippage_bps: 10_000 });
      entered.add(mint);
      held.set(mint, { peakValue: 0, exiting: false, filled: false });
      free -= 0.1 + tx;
      slotsLeft -= 1;
    }
    return orders;
  },
});
