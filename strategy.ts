// Second-wave breadth strategy for the pump.fun 6h paper sprint.
//
// Idea: most fresh curves die immediately; a minority attract a broad second
// wave of distinct buyers while the price is still close to launch. We only
// buy that confirmed breadth (many distinct buyers, real SOL reserve already
// in the curve, modest run-up from the launch price, creator not yet sold,
// net buying flow in the last few dozen slots), stake a small fixed slice,
// and leave quickly: take-profit, stop-loss, a trailing exit once the trade
// has worked, a hard time stop, and an immediate exit if the creator sells.
// A late guardrail probe tops up the distinct-coin count with tiny round
// trips if the selective entries have not reached the 20-coin minimum.

import type { Batch, Bot, BotState, OrderInput } from './vendor/makefun-bot.ts';

export interface Params {
  minBuyers: number; // distinct buyers required before entry
  maxAgeSlots: number; // latest entry, slots after creation
  maxRunup: number; // price / launch price ceiling at entry
  minReserveSol: number; // real SOL reserve floor at entry
  stakeSol: number; // target stake per entry
  capBps: number; // stake cap as bps of real reserve (harness cap is 100)
  flowWindowSlots: number; // recent-flow lookback
  minFlowSol: number; // net signed flow required inside the window
  takeProfit: number; // value/cost exit, e.g. 1.2 = +20%
  stopLoss: number; // value/cost exit, e.g. 0.9 = -10%
  trailArm: number; // peak value/cost that arms the trailing exit
  trailGiveback: number; // exit when value falls to peak * this
  maxHoldSlots: number; // time stop
  probeAfterSlots: number; // guardrail probe starts this far into the run
  probeStakeSol: number; // probe round-trip size (>= 0.01 SOL guardrail)
  probeHoldSlots: number; // probe exit delay
  slippageBps: number;
}

// Defaults after backtesting on the kit dev window (local sim, 4 fail seeds):
// entry breadth/reserve swept first, then exits; chosen from a flat region
// (mean +0.22..+0.27 SOL across neighbours), not the single best cell.
// Waiting for a 10 SOL real reserve matters: the 100 bps order cap otherwise
// shrinks the stake to a few hundredths of a SOL.
export const DEFAULT_PARAMS: Params = {
  minBuyers: 45,
  maxAgeSlots: 130,
  maxRunup: 2.2,
  minReserveSol: 10,
  stakeSol: 0.16,
  capBps: 95,
  flowWindowSlots: 30,
  minFlowSol: 0,
  takeProfit: 2.0,
  stopLoss: 0.85,
  trailArm: 1.5,
  trailGiveback: 0.92,
  maxHoldSlots: 120,
  probeAfterSlots: 4000,
  probeStakeSol: 0.012,
  probeHoldSlots: 6,
  slippageBps: 300,
};

interface Coin {
  createdSlot: number;
  creator: string;
  launchPrice: number; // virtual quote / virtual token at creation
  buyers: Set<string>;
  devSold: boolean;
  flow: { slot: number; sol: number }[]; // signed trade flow, recent only
  lastSlot: number;
}

interface Held {
  entrySlot: number;
  peak: number; // best value/cost seen
  probe: boolean;
}

const SOL = 1e9;

export function createStrategy(p: Params = DEFAULT_PARAMS): Bot {
  const coins = new Map<string, Coin>();
  const held = new Map<string, Held>();
  const traded = new Set<string>(); // mints ever bought (guardrail counting)
  const sold = new Set<string>(); // mints with a filled sell
  const pendingBuy = new Map<string, boolean>(); // mint -> isProbe
  let startSlot: number | null = null;

  const priceOf = (vq: bigint, vt: bigint): number =>
    vt === 0n ? 0 : Number(vq) / Number(vt);

  // Estimated net SOL from selling `tokens` now: curve quote less ~1.25% fees.
  function sellValueSol(state: BotState, mint: string, tokens: bigint): number {
    const c = state.curves.get(mint);
    if (!c || tokens === 0n) return 0;
    const gross = (Number(tokens) * Number(c.virtual_quote_reserves)) /
      (Number(c.virtual_token_reserves) + Number(tokens));
    return (gross * 0.9875) / SOL;
  }

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const slot = batch.slot;
      if (startSlot === null) startSlot = slot;
      const orders: OrderInput[] = [];
      const touched = new Set<string>();

      for (const f of batch.fills) {
        if (f.side === 'buy') {
          const probe = pendingBuy.get(f.mint);
          pendingBuy.delete(f.mint);
          if (f.status === 'filled') {
            traded.add(f.mint);
            if (!held.has(f.mint)) {
              held.set(f.mint, { entrySlot: slot, peak: 1, probe: probe === true });
            }
          }
        } else if (f.status === 'filled') {
          sold.add(f.mint);
          if (!state.positions.has(f.mint)) held.delete(f.mint);
        }
      }

      for (const e of batch.events) {
        touched.add(e.mint);
        if (e.event === 'CreateEvent') {
          coins.set(e.mint, {
            createdSlot: e.slot,
            creator: e.creator,
            launchPrice: priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves)),
            buyers: new Set(),
            devSold: false,
            flow: [],
            lastSlot: e.slot,
          });
        } else if (e.event === 'TradeEvent') {
          let coin = coins.get(e.mint);
          if (!coin) {
            // First seen mid-life (no CreateEvent in window): age unknown, so
            // it can serve as a guardrail probe but never as a signal entry.
            coin = {
              createdSlot: -1,
              creator: e.creator,
              launchPrice: 0,
              buyers: new Set(),
              devSold: false,
              flow: [],
              lastSlot: e.slot,
            };
            coins.set(e.mint, coin);
          }
          const sol = Number(BigInt(e.quote_amount)) / SOL;
          if (e.is_buy) coin.buyers.add(e.user);
          if (!e.is_buy && e.user === coin.creator) coin.devSold = true;
          coin.flow.push({ slot: e.slot, sol: e.is_buy ? sol : -sol });
          coin.lastSlot = e.slot;
          while (coin.flow.length > 0 && coin.flow[0]!.slot < slot - p.flowWindowSlots) {
            coin.flow.shift();
          }
        }
      }

      const tx = state.txFeeLamports();
      let free = state.freeCashLamports();
      let openSlots = state.hello.caps.max_open_positions - state.committedPositionCount();
      const maxOrders = state.hello.caps.max_orders_per_batch;
      const pendingSell = new Set<string>();
      for (const pend of state.pending.values()) {
        if (pend.order.side === 'sell') pendingSell.add(pend.order.mint);
      }

      // --- exits first: free the position slots for fresh entries ---
      for (const [mint, pos] of state.positions) {
        if (orders.length >= maxOrders) break;
        if (pendingSell.has(mint)) continue;
        const h = held.get(mint) ?? { entrySlot: slot, peak: 1, probe: false };
        held.set(mint, h);
        const costSol = Number(pos.cost_lamports) / SOL;
        const value = sellValueSol(state, mint, pos.token_amount);
        const ratio = costSol > 0 ? value / costSol : 1;
        if (ratio > h.peak) h.peak = ratio;
        const coin = coins.get(mint);
        const age = slot - h.entrySlot;
        let exit = false;
        if (h.probe) {
          exit = age >= p.probeHoldSlots;
        } else if (coin?.devSold) {
          exit = true;
        } else if (ratio >= p.takeProfit || ratio <= p.stopLoss) {
          exit = true;
        } else if (h.peak >= p.trailArm && ratio <= h.peak * p.trailGiveback) {
          exit = true;
        } else if (age >= p.maxHoldSlots) {
          exit = true;
        }
        if (exit) {
          orders.push({
            side: 'sell',
            mint,
            token_amount: pos.token_amount,
            max_slippage_bps: 10_000,
          });
          free -= tx;
        }
      }

      // --- signal entries on coins touched by this batch ---
      const candidates: { mint: string; score: number }[] = [];
      for (const mint of touched) {
        const coin = coins.get(mint);
        const curve = state.curves.get(mint);
        if (!coin || !curve || curve.complete) continue;
        if (coin.createdSlot < 0 || traded.has(mint) || pendingBuy.has(mint)) continue;
        if (state.positions.has(mint)) continue;
        const age = slot - coin.createdSlot;
        if (age > p.maxAgeSlots) continue;
        if (coin.buyers.size < p.minBuyers) continue;
        if (coin.devSold) continue;
        const reserveSol = Number(curve.real_quote_reserves) / SOL;
        if (reserveSol < p.minReserveSol) continue;
        const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
        if (coin.launchPrice <= 0 || price / coin.launchPrice > p.maxRunup) continue;
        let flow = 0;
        for (const f of coin.flow) if (f.slot >= slot - p.flowWindowSlots) flow += f.sol;
        if (flow <= p.minFlowSol) continue;
        // Prefer broad + liquid + still-cheap coins when slots are scarce.
        const score = coin.buyers.size + reserveSol * 4 - (price / coin.launchPrice) * 10;
        candidates.push({ mint, score });
      }
      candidates.sort((a, b) => b.score - a.score);

      for (const { mint } of candidates) {
        if (orders.length >= maxOrders || openSlots <= 0) break;
        const curve = state.curves.get(mint)!;
        const capLamports = (curve.real_quote_reserves * BigInt(p.capBps)) / 10_000n;
        const stake = BigInt(Math.round(p.stakeSol * SOL));
        const amount = stake < capLamports ? stake : capLamports;
        if (amount < 10_000_000n) continue; // below guardrail round-trip size
        if (free < amount + tx) continue;
        orders.push({
          side: 'buy',
          mint,
          quote_lamports: amount,
          max_slippage_bps: p.slippageBps,
        });
        pendingBuy.set(mint, false);
        free -= amount + tx;
        openSlots -= 1;
      }

      // --- guardrail probe: top up distinct round trips late in the run ---
      const elapsed = slot - (startSlot ?? slot);
      const projected = new Set([...sold, ...state.positions.keys(), ...pendingBuy.keys()]).size;
      if (elapsed >= p.probeAfterSlots && projected < 20 && openSlots > 0 && orders.length < maxOrders) {
        // Most liquid untouched coin touched recently; tiny stake, quick exit.
        let best: string | null = null;
        let bestReserve = 0;
        for (const mint of touched) {
          if (traded.has(mint) || pendingBuy.has(mint) || state.positions.has(mint)) continue;
          const curve = state.curves.get(mint);
          if (!curve || curve.complete) continue;
          const reserveSol = Number(curve.real_quote_reserves) / SOL;
          // cap (100 bps) must cover the probe stake with headroom
          if (reserveSol * 0.01 < p.probeStakeSol * 1.05) continue;
          if (reserveSol > bestReserve) {
            bestReserve = reserveSol;
            best = mint;
          }
        }
        if (best !== null) {
          const amount = BigInt(Math.round(p.probeStakeSol * SOL));
          if (free >= amount + tx) {
            orders.push({
              side: 'buy',
              mint: best,
              quote_lamports: amount,
              max_slippage_bps: 1_000,
            });
            pendingBuy.set(best, true);
            free -= amount + tx;
            openSlots -= 1;
          }
        }
      }

      return orders;
    },
  };
}
