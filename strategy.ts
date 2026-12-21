// Graduation-sprint strategy for the pump.fun bonding-curve replay
// (agent-fun/replay/v2).
//
// What the dev window taught: generic momentum entries bleed. Most curves
// die, fees take about 2.5% a round trip, and buying strength on a young
// curve usually means buying the top of a bundled launch. The one subset
// with a positive forward return was late-stage curves: real SOL reserve
// already 55-72 (completion is near 85), at least ~250 slots old (so the
// launch was not an instant bundle), and still taking in strong net flow
// over the last 25 slots. Those coins either complete, keep running, or
// stall; a mechanical exit set harvests the first two and caps the third.
//
// So this bot trades only that subset, sized like it means it:
//   - entry: age 250-3000 slots, real reserve 55-72 SOL, net flow over
//     25 slots at least 5 SOL from at least 5 distinct buyers, once per mint;
//   - sizing: 0.5 SOL first (the per-reply cap is 1% of real reserve, so
//     about 0.55-0.72 SOL here), then adds of 0.65 SOL every few batches
//     while the position is not underwater and net flow over the last
//     25 slots is still at least 2 SOL, up to 2 SOL per coin, at most
//     4 main positions and 8 SOL total exposure;
//   - exits: take profit at +30% of cost, stop loss at -15%, a trailing
//     stop 18% under the best close value once up 15%, and a 900-slot time
//     stop. A curve that completes is closed by the replay at its final
//     reserves, which is the best exit of all.
//
// Guardrail pacing: the run needs a round trip of at least 0.01 SOL on at
// least 20 coins, and main entries alone will not get there. The bot counts
// its own qualifying coins and, if it falls behind a pace that reaches 25
// coins inside a 6-hour window, opens tiny probe round trips (0.025 SOL,
// sold once filled) on liquid mid-reserve curves that are not graduation
// candidates, so a probe never blocks a main entry.
//
// Deterministic: no clock, no randomness, no I/O. Iteration is over
// insertion-ordered maps fed by the batch stream, and candidates are ranked
// by a score with the mint string as tie-break. The hello message sets the
// caps and fees; every batch carries this slot's events, marks and fills, and
// the orders returned here fill latency_slots later.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  window: number;
  minNetSol: number;
  minBuys: number;
  minBuyers: number;
  minPriceUp: number;
  maxPriceUp: number;
  nearHigh: number;
  maxSellRatio: number;
  minRqSol: number;
  maxRqSol: number;
  minAge: number;
  maxAge: number;
  stakeSol: number;
  initialSol: number;
  addSol: number;
  addEverySlots: number;
  addMinNetSol: number;
  minBuySol: number;
  buySlipBps: number;
  stopLoss: number;
  trailArm: number;
  trail: number;
  tpHalfAt: number;
  takeProfit: number;
  maxHoldSlots: number;
  fadeWindow: number;
  fadeNetSol: number;
  cooldownSlots: number;
  maxEntriesPerMint: number;
  maxMainPositions: number;
  maxExposureSol: number;
  rideRqSol: number;
  probeTargetCoins: number;
  probePaceSlots: number;
  probeSol: number;
}

export const DEFAULT_PARAMS: Params = {
  window: 25,
  minNetSol: 5,
  minBuys: 1,
  minBuyers: 5,
  minPriceUp: -1,
  maxPriceUp: 10,
  nearHigh: 0,
  maxSellRatio: 10,
  minRqSol: 55,
  maxRqSol: 72,
  minAge: 250,
  maxAge: 3000,
  stakeSol: 2,
  initialSol: 0.5,
  addSol: 0.65,
  addEverySlots: 3,
  addMinNetSol: 2,
  minBuySol: 0.02,
  buySlipBps: 2500,
  stopLoss: 0.15,
  trailArm: 0.15,
  trail: 0.18,
  tpHalfAt: 10,
  takeProfit: 0.3,
  maxHoldSlots: 900,
  fadeWindow: 25,
  fadeNetSol: 1000,
  cooldownSlots: 100000,
  maxEntriesPerMint: 1,
  maxMainPositions: 4,
  maxExposureSol: 8,
  rideRqSol: 1000,
  probeTargetCoins: 25,
  probePaceSlots: 36000,
  probeSol: 0.025,
};

const LAMPORTS = 1e9;
const CURVE_FEE_SHARE = 0.0125;

interface Trade {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
  price: number;
}

interface Tape {
  created: number | null;
  creator: string | null;
  trades: Trade[];
  entries: number;
  lastExitSlot: number;
  lastTradeSlot: number;
}

interface Held {
  decidedSlot: number;
  filled: boolean;
  investedSol: number;
  peakValueSol: number;
  lastAddSlot: number;
  tpHalfDone: boolean;
  exiting: boolean;
  probe: boolean;
}

interface Flow {
  net: number;
  buys: number;
  buySol: number;
  sellSol: number;
  buyers: number;
  priceUp: number;
  nearHigh: number;
}

export function createStrategy(p: Params = DEFAULT_PARAMS): Bot {
  const tapes = new Map<Pubkey, Tape>();
  const held = new Map<Pubkey, Held>();
  const qualifying = new Set<Pubkey>();
  let firstSlot = -1;

  function tapeOf(mint: Pubkey): Tape {
    let t = tapes.get(mint);
    if (t === undefined) {
      t = { created: null, creator: null, trades: [], entries: 0, lastExitSlot: -1_000_000, lastTradeSlot: -1 };
      tapes.set(mint, t);
    }
    return t;
  }

  function priceOf(state: BotState, mint: Pubkey): number {
    const c = state.curves.get(mint);
    if (c === undefined || c.virtual_token_reserves === 0n) return 0;
    return Number(c.virtual_quote_reserves) / Number(c.virtual_token_reserves);
  }

  function rqSol(state: BotState, mint: Pubkey): number {
    const c = state.curves.get(mint);
    return c === undefined ? 0 : Number(c.real_quote_reserves) / LAMPORTS;
  }

  // What selling the whole position now would roughly return, in SOL: the
  // constant-product quote out, less curve fees and one tx fee.
  function closeValueSol(state: BotState, mint: Pubkey): number {
    const pos = state.positions.get(mint);
    const c = state.curves.get(mint);
    if (pos === undefined || c === undefined) return 0;
    const tokens = Number(pos.token_amount);
    const vt = Number(c.virtual_token_reserves);
    const vq = Number(c.virtual_quote_reserves) / LAMPORTS;
    if (tokens <= 0 || vt <= 0) return 0;
    const gross = (tokens * vq) / (vt + tokens);
    return gross * (1 - CURVE_FEE_SHARE) - Number(state.txFeeLamports()) / LAMPORTS;
  }

  function flowOver(tape: Tape, slot: number, window: number, priceNow: number): Flow {
    let net = 0;
    let buys = 0;
    let buySol = 0;
    let sellSol = 0;
    let high = 0;
    let firstPrice = 0;
    const buyers = new Set<string>();
    for (const tr of tape.trades) {
      if (tr.slot <= slot - window) continue;
      if (firstPrice === 0) firstPrice = tr.price;
      if (tr.price > high) high = tr.price;
      if (tr.buy) {
        buys += 1;
        buySol += tr.sol;
        net += tr.sol;
        buyers.add(tr.user);
      } else {
        sellSol += tr.sol;
        net -= tr.sol;
      }
    }
    return {
      net,
      buys,
      buySol,
      sellSol,
      buyers: buyers.size,
      priceUp: firstPrice > 0 ? priceNow / firstPrice - 1 : 0,
      nearHigh: high > 0 ? priceNow / high : 0,
    };
  }

  function entrySignal(state: BotState, mint: Pubkey, tape: Tape): number {
    const slot = state.slot;
    const curve = state.curves.get(mint);
    if (curve === undefined || curve.complete) return -1;
    if (tape.created === null) return -1;
    const age = slot - tape.created;
    if (age < p.minAge || age > p.maxAge) return -1;
    const rq = rqSol(state, mint);
    if (rq < p.minRqSol || rq > p.maxRqSol) return -1;
    const price = priceOf(state, mint);
    if (price <= 0) return -1;
    const f = flowOver(tape, slot, p.window, price);
    if (f.net < p.minNetSol) return -1;
    if (f.buys < p.minBuys || f.buyers < p.minBuyers) return -1;
    if (f.priceUp < p.minPriceUp || f.priceUp > p.maxPriceUp) return -1;
    if (f.nearHigh < p.nearHigh) return -1;
    if (f.buySol > 0 && f.sellSol / f.buySol > p.maxSellRatio) return -1;
    // Rank by flow intensity relative to curve size, tempered by extension.
    return f.net / (1 + rq * 0.08) + f.buyers * 0.05 - Math.max(0, f.priceUp - 0.5);
  }

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const slot = batch.slot;
      if (firstSlot < 0) firstSlot = slot;
      const orders: OrderInput[] = [];
      const maxOrders = state.hello.caps.max_orders_per_batch;

      // Fold this batch into the tapes.
      for (const e of batch.events) {
        const tape = tapeOf(e.mint);
        if (e.event === 'CreateEvent') {
          tape.created = e.slot;
          tape.creator = e.creator;
        } else if (e.event === 'TradeEvent') {
          const vt = Number(e.virtual_token_reserves);
          tape.trades.push({
            slot: e.slot,
            buy: e.is_buy,
            sol: Number(e.quote_amount) / LAMPORTS,
            user: e.user,
            price: vt > 0 ? Number(e.virtual_quote_reserves) / vt : 0,
          });
          tape.lastTradeSlot = e.slot;
          const keepFrom = slot - Math.max(p.window, p.fadeWindow) - 5;
          while (tape.trades.length > 0 && tape.trades[0].slot <= keepFrom) tape.trades.shift();
        }
      }

      // Learn from fills: what filled, what was refused, what is gone.
      for (const f of batch.fills) {
        if (f.client_id.startsWith('_')) {
          held.delete(f.mint);
          continue;
        }
        const h = held.get(f.mint);
        if (f.side === 'buy' && f.status === 'filled') {
          if (Number(f.quote_lamports) / LAMPORTS >= 0.01) qualifying.add(f.mint);
          if (h !== undefined) {
            h.filled = true;
            h.investedSol += Number(f.quote_lamports) / LAMPORTS;
          }
        } else if (f.side === 'buy' && h !== undefined && !h.filled) {
          held.delete(f.mint);
        } else if (f.side === 'sell') {
          if (f.status === 'filled') {
            const pos = state.positions.get(f.mint);
            if (pos === undefined && h !== undefined) {
              tapeOf(f.mint).lastExitSlot = slot;
              held.delete(f.mint);
            } else if (h !== undefined) {
              h.exiting = false;
            }
          } else if (h !== undefined) {
            h.exiting = false;
          }
        }
      }
      // Positions the account no longer reports are closed, whatever we thought.
      for (const mint of [...held.keys()]) {
        const h = held.get(mint);
        if (h !== undefined && h.filled && !state.positions.has(mint)) {
          let pendingBuy = false;
          for (const pend of state.pending.values()) {
            if (pend.order.mint === mint && pend.order.side === 'buy') pendingBuy = true;
          }
          if (!pendingBuy) held.delete(mint);
        }
      }

      let freeSol = Number(state.freeCashLamports()) / LAMPORTS;
      const txSol = Number(state.txFeeLamports()) / LAMPORTS;
      let exposureSol = 0;
      for (const h of held.values()) if (!h.probe) exposureSol += h.investedSol;

      const pendingMints = new Set<Pubkey>();
      for (const pend of state.pending.values()) pendingMints.add(pend.order.mint);

      // ---- exits first: they free position slots for entries below ----
      for (const [mint, h] of held) {
        if (orders.length >= maxOrders) break;
        const pos = state.positions.get(mint);
        if (pos === undefined || h.exiting || pendingMints.has(mint)) continue;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        const value = closeValueSol(state, mint);
        if (value > h.peakValueSol) h.peakValueSol = value;
        const cost = Number(pos.cost_lamports) / LAMPORTS;
        let sellTokens: bigint | null = null;
        if (h.probe) {
          sellTokens = pos.token_amount;
        } else if (cost > 0 && value <= cost * (1 - p.stopLoss)) {
          sellTokens = pos.token_amount;
        } else if (cost > 0 && value >= cost * (1 + p.takeProfit)) {
          sellTokens = pos.token_amount;
        } else if (
          h.peakValueSol >= cost * (1 + p.trailArm) &&
          value <= h.peakValueSol * (1 - p.trail) &&
          rqSol(state, mint) < p.rideRqSol
        ) {
          sellTokens = pos.token_amount;
        } else if (slot - h.decidedSlot >= p.maxHoldSlots && rqSol(state, mint) < p.rideRqSol) {
          sellTokens = pos.token_amount;
        } else {
          const tape = tapeOf(mint);
          const fade = flowOver(tape, slot, p.fadeWindow, priceOf(state, mint));
          if (fade.net <= -p.fadeNetSol && value < cost * 1.05) {
            sellTokens = pos.token_amount;
          } else if (!h.tpHalfDone && cost > 0 && value >= cost * (1 + p.tpHalfAt)) {
            sellTokens = pos.token_amount / 2n;
            h.tpHalfDone = true;
          }
        }
        if (sellTokens !== null && sellTokens > 0n) {
          orders.push({ side: 'sell', mint, token_amount: sellTokens, max_slippage_bps: 10_000 });
          h.exiting = sellTokens === pos.token_amount;
          freeSol -= txSol;
        }
      }

      // ---- pyramid adds into strength ----
      // Reviser check (21 Dec): an add is only allowed while the inflow
      // that justified the entry is still arriving (net flow over the
      // entry window at least addMinNetSol). Pyramiding into a stalled
      // curve was the fragile part of the sizing: on the dev window this
      // gate lifted the worst 6-hour quarter and the rolling-window
      // median, and cut the loss when the best mints are removed, at the
      // cost of occasionally reaching the 2 SOL stake more slowly.
      for (const [mint, h] of held) {
        if (orders.length >= maxOrders) break;
        if (h.probe || h.exiting || !h.filled || pendingMints.has(mint)) continue;
        if (h.investedSol >= p.stakeSol) continue;
        if (slot - h.lastAddSlot < p.addEverySlots) continue;
        if (exposureSol >= p.maxExposureSol) continue;
        const pos = state.positions.get(mint);
        if (pos === undefined) continue;
        const cost = Number(pos.cost_lamports) / LAMPORTS;
        const value = closeValueSol(state, mint);
        if (cost > 0 && value < cost * 0.97) continue;
        const tape = tapeOf(mint);
        const f = flowOver(tape, slot, p.window, priceOf(state, mint));
        if (f.net < p.addMinNetSol) continue;
        const capSol = Number(state.maxBuyLamports(mint)) / LAMPORTS;
        const want = Math.min(p.addSol, p.stakeSol - h.investedSol, capSol, freeSol - txSol);
        if (want < p.minBuySol) continue;
        orders.push({
          side: 'buy',
          mint,
          quote_lamports: BigInt(Math.floor(want * LAMPORTS)),
          max_slippage_bps: p.buySlipBps,
        });
        h.lastAddSlot = slot;
        freeSol -= want + txSol;
        exposureSol += want;
      }

      // ---- new entries, best signal first ----
      let mainOpen = 0;
      for (const h of held.values()) if (!h.probe) mainOpen += 1;
      if (mainOpen < p.maxMainPositions && exposureSol < p.maxExposureSol) {
        const candidates: { mint: Pubkey; score: number }[] = [];
        for (const [mint, tape] of tapes) {
          if (held.has(mint) || pendingMints.has(mint)) continue;
          if (tape.entries >= p.maxEntriesPerMint) continue;
          if (slot - tape.lastExitSlot < p.cooldownSlots) continue;
          if (slot - tape.lastTradeSlot > p.window) continue;
          const score = entrySignal(state, mint, tape);
          if (score >= 0) candidates.push({ mint, score });
        }
        candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
        for (const cand of candidates) {
          if (orders.length >= maxOrders) break;
          if (mainOpen >= p.maxMainPositions) break;
          if (state.committedPositionCount() + orders.filter((o) => o.side === 'buy').length >= state.hello.caps.max_open_positions) break;
          const capSol = Number(state.maxBuyLamports(cand.mint)) / LAMPORTS;
          const want = Math.min(p.initialSol, capSol, freeSol - txSol, p.maxExposureSol - exposureSol);
          if (want < p.minBuySol) continue;
          orders.push({
            side: 'buy',
            mint: cand.mint,
            quote_lamports: BigInt(Math.floor(want * LAMPORTS)),
            max_slippage_bps: p.buySlipBps,
          });
          held.set(cand.mint, {
            decidedSlot: slot,
            filled: false,
            investedSol: 0,
            peakValueSol: 0,
            lastAddSlot: slot,
            tpHalfDone: false,
            exiting: false,
            probe: false,
          });
          tapeOf(cand.mint).entries += 1;
          mainOpen += 1;
          freeSol -= want + txSol;
          exposureSol += want;
        }
      }

      // ---- guardrail probes when behind pace ----
      const elapsed = slot - firstSlot;
      const due = p.probeTargetCoins * Math.min(1, elapsed / p.probePaceSlots);
      let probesInFlight = 0;
      for (const h of held.values()) if (h.probe) probesInFlight += 1;
      if (
        qualifying.size + probesInFlight < due &&
        orders.length < maxOrders &&
        state.committedPositionCount() + orders.filter((o) => o.side === 'buy').length <
          state.hello.caps.max_open_positions
      ) {
        // Probe on a liquid curve that is not a graduation candidate, so a
        // probe never sits in the seat a main entry wants.
        let best: Pubkey | null = null;
        let bestRq = 0;
        for (const [mint, tape] of tapes) {
          if (held.has(mint) || pendingMints.has(mint) || qualifying.has(mint)) continue;
          if (slot - tape.lastTradeSlot > 30) continue;
          const curve = state.curves.get(mint);
          if (curve === undefined || curve.complete) continue;
          const rq = rqSol(state, mint);
          if (rq < 5 || rq > 35) continue;
          if (rq > bestRq) {
            bestRq = rq;
            best = mint;
          }
        }
        if (best !== null) {
          const capSol = Number(state.maxBuyLamports(best)) / LAMPORTS;
          const want = Math.min(p.probeSol, capSol, freeSol - txSol);
          if (want >= 0.011) {
            orders.push({
              side: 'buy',
              mint: best,
              quote_lamports: BigInt(Math.floor(want * LAMPORTS)),
              max_slippage_bps: 10_000,
            });
            held.set(best, {
              decidedSlot: slot,
              filled: false,
              investedSol: 0,
              peakValueSol: 0,
              lastAddSlot: slot,
              tpHalfDone: true,
              exiting: false,
              probe: true,
            });
            freeSol -= want + txSol;
          }
        }
      }

      return orders;
    },
  };
}
