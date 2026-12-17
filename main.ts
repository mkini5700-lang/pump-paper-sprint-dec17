// Breadth-confirmed reserve-milestone ladder for pumpfun-replay/v2.
//
// The entry signal is who is buying, not how far price has already run.
// A coin is bought only once it is already substantial (15-40 SOL of real
// reserve) AND the buying behind it is broad and organic: at least 16
// distinct wallets, no single wallet above 35% of all buy volume, sells
// still a minority of flow, the creator not distributing, fresh buyers
// arriving in the last 250 slots with buy volume at least twice sell
// volume, and -- the filter that mattered most in local backtests -- the
// price NOT having run up more than ~30% inside that recent window.
// Chasing a vertical move, however broad, was consistently losing; the
// same breadth arriving calmly was not. Bundled launches and single-
// whale pumps fail the breadth tests even at identical reserve.
//
// Size follows reserve milestones, not excitement. The first buy is
// 0.12 SOL; a further 0.05 SOL tranche is unlocked only when the real
// reserve has grown ~1.5x since the previous tranche while the distinct
// buyer base keeps widening and price holds near its highs, up to
// 0.30 SOL per coin. Half the position is banked at ~2x average cost,
// the remainder trails at 65% of peak so a completion run is not
// clipped, and positions are cut on a hard stop, on creator dumping,
// on breadth stalling (no new buyer for ~2500 slots while under water),
// or on a clock if the move never develops. Ratios use the filled
// position's average cost, because decision-time prices are stale by
// the two slots of latency exactly when it matters, and buy slippage
// limits refuse fills that ran away during that latency. Because the
// entry bar is deliberately high, whole windows can pass with only a
// handful of main-book trades; that selectivity is the point, and the
// compliance book below is what guarantees the mint floor regardless.
//
// Compliance (a round trip with >= 0.01 SOL of buys on >= 20 distinct
// mints, buys capped per reply at 1% of real reserve, drawdown <= 50%)
// runs on a pacing calendar reaching 24 projected counted mints -- a
// margin over the 20 floor, but not so high that probe fees eat the
// book. Behind pace, 0.012 SOL probes go into the most liquid
// not-yet-counted mints still near their peak price, with a short clock
// exit. The widening is deficit-aware in stages: a moderate deficit
// relaxes the liquidity floor and peak filter, and a large or late
// deficit drops them almost entirely (floor 0.08 SOL, any age, price
// down to 30% of peak) and lets sub-floor buys accumulate patiently
// across replies into one counting round trip, because missing the
// 20-mint floor ranks below every compliant entry. In local stress
// (6-hour windows with only 25% of mints kept) this still counted 24
// mints on every seed tried.

import { runBot, type Batch, type BotState, type OrderInput } from './vendor/makefun-bot.ts';

const COUNT_FLOOR = 10_000_000n;
const PROBE_SIZE = 12_000_000n;

export interface Params {
  minReserve: number; maxReserve: number; maxAge: number;
  minBuyers: number; maxTopShare: number; maxSellRatio: number;
  recentSlots: number; minRecentBuyers: number; maxRecentRunup: number;
  stake: number; addStake: number; maxMintCost: number; milestone: number;
  bankRatio: number; bankFrac: number; trail: number; stop: number;
  clock: number; stallSlots: number;
}
export const DEFAULT_PARAMS: Params = {
  minReserve: 15, maxReserve: 40, maxAge: 4000,
  minBuyers: 16, maxTopShare: 0.35, maxSellRatio: 0.35,
  recentSlots: 250, minRecentBuyers: 5, maxRecentRunup: 0.3,
  stake: 0.12, addStake: 0.05, maxMintCost: 0.3, milestone: 1.5,
  bankRatio: 2, bankFrac: 0.5, trail: 0.65, stop: 0.78,
  clock: 8000, stallSlots: 2500,
};

interface Tape {
  createdSlot: number; creator: string;
  peakPrice: number; lastPrice: number;
  buyByWallet: Map<string, number>; totalBuy: number; totalSell: number;
  creatorBought: number; creatorSold: number;
  recent: { slot: number; user: string; buy: number; sell: number; price: number }[];
  lastNewBuyerSlot: number; entered: boolean; lastAttempt: number;
}
interface Held {
  kind: 'breadth' | 'probe';
  entrySlot: number; lastTrancheReserve: number; buyersAtEntry: number;
  peakPrice: number; banked: boolean; tranches: number;
  exitSent: boolean; buysLamports: bigint; patient: boolean;
}

function px(vq: bigint, vt: bigint): number { return vt === 0n ? 0 : Number(vq) / Number(vt); }

export function createStrategy(params: Params = DEFAULT_PARAMS) {
  const P = params;
  const tapes = new Map<string, Tape>();
  const held = new Map<string, Held>();
  const counted = new Set<string>();
  const tripBuys = new Map<string, bigint>();
  let firstSlot = -1;
  let startCash = 0n;

  function tape(mint: string, slot: number): Tape {
    let t = tapes.get(mint);
    if (!t) {
      t = {
        createdSlot: slot, creator: '', peakPrice: 0, lastPrice: 0,
        buyByWallet: new Map(), totalBuy: 0, totalSell: 0,
        creatorBought: 0, creatorSold: 0, recent: [],
        lastNewBuyerSlot: slot, entered: false, lastAttempt: -1000,
      };
      tapes.set(mint, t);
    }
    return t;
  }
  function projected(): number {
    const s = new Set(counted);
    for (const [mint, h] of held) if (h.buysLamports >= COUNT_FLOOR) s.add(mint);
    return s.size;
  }
  // Pace schedule: 24 projected counted mints by ~40k elapsed slots,
  // a margin over the 20 floor without paying for probes we do not need.
  function paceTarget(elapsed: number): number {
    if (elapsed < 5000) return 5;
    if (elapsed < 10000) return 9;
    if (elapsed < 18000) return 14;
    if (elapsed < 28000) return 18;
    if (elapsed < 40000) return 22;
    return 24;
  }
  function topShare(t: Tape): number {
    let top = 0;
    for (const v of t.buyByWallet.values()) if (v > top) top = v;
    return t.totalBuy > 0 ? top / t.totalBuy : 1;
  }
  function recentStats(t: Tape, slot: number): { buyers: number; buy: number; sell: number; runup: number } {
    const wallets = new Set<string>();
    let buy = 0, sell = 0, firstPrice = 0;
    for (const r of t.recent) {
      if (r.slot < slot - P.recentSlots) continue;
      if (firstPrice === 0) firstPrice = r.price;
      if (r.buy > 0) { wallets.add(r.user); buy += r.buy; }
      sell += r.sell;
    }
    return { buyers: wallets.size, buy, sell, runup: firstPrice > 0 ? t.lastPrice / firstPrice - 1 : 0 };
  }

  function onBatch(state: BotState, batch: Batch): OrderInput[] {
    if (firstSlot < 0) { firstSlot = batch.slot; startCash = state.cash; }
    const elapsed = batch.slot - firstSlot;
    const orders: OrderInput[] = [];
    const tx = state.txFeeLamports();
    let free = state.freeCashLamports();
    const maxOrders = state.hello.caps.max_orders_per_batch;
    const maxPositions = state.hello.caps.max_open_positions;

    for (const f of batch.fills) {
      if (f.status !== 'filled') continue;
      if (f.side === 'buy') {
        tripBuys.set(f.mint, (tripBuys.get(f.mint) ?? 0n) + BigInt(f.quote_lamports));
        const h = held.get(f.mint);
        if (h) h.buysLamports += BigInt(f.quote_lamports);
      } else {
        if ((tripBuys.get(f.mint) ?? 0n) >= COUNT_FLOOR) counted.add(f.mint);
        if (!state.positions.has(f.mint)) { tripBuys.delete(f.mint); held.delete(f.mint); }
      }
    }

    const touched = new Set<string>();
    for (const e of batch.events) {
      const t = tape(e.mint, batch.slot);
      touched.add(e.mint);
      if (e.event === 'CreateEvent') {
        t.createdSlot = e.slot; t.creator = e.creator;
        t.lastPrice = px(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
        t.peakPrice = t.lastPrice;
      } else if (e.event === 'TradeEvent') {
        const p = px(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
        t.lastPrice = p;
        if (p > t.peakPrice) t.peakPrice = p;
        const amt = Number(BigInt(e.quote_amount)) / 1e9;
        if (e.is_buy) {
          if (!t.buyByWallet.has(e.user)) t.lastNewBuyerSlot = e.slot;
          t.buyByWallet.set(e.user, (t.buyByWallet.get(e.user) ?? 0) + amt);
          t.totalBuy += amt;
        } else {
          t.totalSell += amt;
        }
        if (e.user === t.creator) { if (e.is_buy) t.creatorBought += amt; else t.creatorSold += amt; }
        t.recent.push({ slot: e.slot, user: e.user, buy: e.is_buy ? amt : 0, sell: e.is_buy ? 0 : amt, price: p });
        while (t.recent.length && t.recent[0]!.slot < batch.slot - P.recentSlots - 50) t.recent.shift();
      }
    }

    let equity = Number(state.cash) / 1e9;
    for (const [mint, pos] of state.positions) {
      const t = tapes.get(mint);
      if (t) equity += Number(pos.token_amount) * t.lastPrice / 1e9;
    }
    const startSol = Number(startCash) / 1e9;
    const riskScale = equity < startSol * 0.78 ? 0.45 : equity < startSol * 0.9 ? 0.7 : 1;
    const pendingMints = new Set<string>();
    for (const p of state.pending.values()) pendingMints.add(p.order.mint);
    let committed = state.committedPositionCount();
    const behind = paceTarget(elapsed) - projected();

    // --- held positions: bank, trail, stall-cut, milestone adds ---
    for (const [mint, pos] of state.positions) {
      const curve = state.curves.get(mint);
      const t = tapes.get(mint);
      if (!curve || curve.complete || !t) continue;
      let h = held.get(mint);
      if (!h) {
        h = {
          kind: 'breadth', entrySlot: batch.slot,
          lastTrancheReserve: Number(curve.real_quote_reserves) / 1e9,
          buyersAtEntry: t.buyByWallet.size, peakPrice: t.lastPrice,
          banked: false, tranches: 1, exitSent: false,
          buysLamports: tripBuys.get(mint) ?? 0n, patient: false,
        };
        held.set(mint, h);
      }
      const p = px(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      if (p > h.peakPrice) h.peakPrice = p;
      if (h.exitSent || pendingMints.has(mint)) continue;
      const reserve = Number(curve.real_quote_reserves) / 1e9;
      const avgCost = pos.token_amount > 0n ? Number(pos.cost_lamports) / Number(pos.token_amount) : p;
      const ratio = avgCost > 0 ? p / avgCost : 1;
      const age = batch.slot - h.entrySlot;

      if (h.kind === 'probe') {
        // top up toward a counting round trip; patient probes (sent
        // under a strained/desperate deficit) accumulate sub-floor buys
        // for much longer instead of giving up on a thin curve
        const accumulateFor = h.patient ? 2500 : 300;
        if (h.buysLamports < PROBE_SIZE && age < accumulateFor && orders.length < maxOrders) {
          const cap = state.maxBuyLamports(mint);
          const want = PROBE_SIZE - h.buysLamports;
          const amt = cap < want ? cap : want;
          if (amt >= (h.patient ? 700_000n : 2_000_000n) && free >= amt + tx) {
            orders.push({ side: 'buy', mint, quote_lamports: amt, max_slippage_bps: 1500 });
            free -= amt + tx;
            continue;
          }
        }
        const clockOut = h.patient && h.buysLamports < COUNT_FLOOR ? 2500 : 300;
        if ((age >= clockOut || ratio >= 1.16 || ratio <= 0.82) && orders.length < maxOrders && free >= tx) {
          orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10000 });
          free -= tx; h.exitSent = true;
        }
        continue;
      }

      const creatorDumping = t.creatorSold > Math.max(0.4, t.creatorBought * 0.8);
      const breadthStalled = batch.slot - t.lastNewBuyerSlot > P.stallSlots && ratio < 1.05;
      let exit = false;
      if (ratio <= P.stop) exit = true;
      else if (creatorDumping && ratio < 1.2) exit = true;
      else if (h.banked && p <= h.peakPrice * P.trail) exit = true;
      else if (!h.banked && ratio >= 1.25 && p <= h.peakPrice * 0.8) exit = true;
      else if (breadthStalled) exit = true;
      else if (age >= P.clock && ratio < 1.15) exit = true;
      else if (age >= 16000) exit = true;
      if (exit && orders.length < maxOrders && free >= tx) {
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10000 });
        free -= tx; h.exitSent = true;
        continue;
      }
      if (!h.banked && ratio >= P.bankRatio && orders.length < maxOrders && free >= tx) {
        const part = BigInt(Math.floor(Number(pos.token_amount) * P.bankFrac));
        if (part > 0n) {
          orders.push({ side: 'sell', mint, token_amount: part, max_slippage_bps: 6000 });
          free -= tx; h.banked = true;
          continue;
        }
      }
      // milestone add: reserve up ~1.5x since the last tranche, buyer
      // base still widening, price holding near its highs
      if (h.tranches < 6 && reserve >= h.lastTrancheReserve * P.milestone
        && t.buyByWallet.size >= h.buyersAtEntry + 4 * h.tranches
        && p >= h.peakPrice * 0.75 && ratio >= 0.95
        && Number(h.buysLamports) / 1e9 < P.maxMintCost
        && orders.length < maxOrders) {
        const cap = state.maxBuyLamports(mint);
        const stake = BigInt(Math.floor(P.addStake * riskScale * 1e9));
        const amt = cap < stake ? cap : stake;
        if (amt >= COUNT_FLOOR && free >= amt + tx) {
          orders.push({ side: 'buy', mint, quote_lamports: amt, max_slippage_bps: 1000 });
          free -= amt + tx;
          h.tranches += 1;
          h.lastTrancheReserve = reserve;
        }
      }
    }

    // --- breadth entries ---
    const entrySlotCap = behind > 3 ? maxPositions - 1 : maxPositions;
    interface Cand { mint: string; score: number; reserve: number; buyers: number }
    const cands: Cand[] = [];
    for (const mint of touched) {
      if (state.positions.has(mint) || pendingMints.has(mint)) continue;
      const curve = state.curves.get(mint);
      const t = tapes.get(mint)!;
      if (!curve || curve.complete || t.entered) continue;
      const reserve = Number(curve.real_quote_reserves) / 1e9;
      const age = batch.slot - t.createdSlot;
      if (reserve < P.minReserve || reserve > P.maxReserve || age > P.maxAge) continue;
      const buyers = t.buyByWallet.size;
      if (buyers < P.minBuyers) continue;
      if (topShare(t) > P.maxTopShare) continue;
      if (t.totalBuy > 0 && t.totalSell / t.totalBuy > P.maxSellRatio) continue;
      if (t.creatorSold > Math.max(0.25, t.creatorBought * 0.5)) continue;
      if (t.peakPrice > 0 && t.lastPrice < t.peakPrice * 0.72) continue;
      const rs = recentStats(t, batch.slot);
      if (rs.buyers < P.minRecentBuyers || rs.buy < 2 * Math.max(rs.sell, 0.02)) continue;
      if (rs.runup > P.maxRecentRunup) continue;
      if (batch.slot - t.lastAttempt < 20) continue;
      const score = Math.min(2, buyers / 12) + Math.min(1, rs.buyers / 8)
        - topShare(t) - Math.max(0, rs.runup) * 0.4;
      cands.push({ mint, score, reserve, buyers });
    }
    cands.sort((a, b) => b.score - a.score);
    for (const c of cands) {
      if (orders.length >= maxOrders || committed >= entrySlotCap) break;
      const cap = state.maxBuyLamports(c.mint);
      const stake = BigInt(Math.floor(P.stake * riskScale * 1e9));
      const amt = cap < stake ? cap : stake;
      if (amt < COUNT_FLOOR || free < amt + tx) continue;
      const t = tapes.get(c.mint)!;
      orders.push({ side: 'buy', mint: c.mint, quote_lamports: amt, max_slippage_bps: 900 });
      free -= amt + tx;
      committed += 1;
      t.entered = true;
      t.lastAttempt = batch.slot;
      held.set(c.mint, {
        kind: 'breadth', entrySlot: batch.slot, lastTrancheReserve: c.reserve,
        buyersAtEntry: c.buyers, peakPrice: t.lastPrice, banked: false,
        tranches: 1, exitSent: false, buysLamports: 0n, patient: false,
      });
    }

    // --- compliance probes when behind pace, widening with the deficit ---
    if (behind > 0 && committed < maxPositions && orders.length < maxOrders) {
      const desperate = behind >= 5 || (elapsed > 24000 && behind >= 3);
      const strained = !desperate && behind >= 3;
      const floor = desperate ? 0.08
        : strained ? 0.5
        : 3 * (elapsed > 40000 ? 0.35
          : elapsed > 28000 ? 0.6
          : elapsed > 18000 ? 1.0
          : elapsed > 10000 ? 1.5 : 2.5);
      const probePeak = desperate ? 0.3 : strained ? 0.55 : 0.85;
      const probeMaxAge = desperate ? 90000 : strained ? 60000 : 30000;
      const probeMaxReserve = desperate ? 85 : 70;
      const pool: { mint: string; reserve: number }[] = [];
      for (const [mint, curve] of state.curves) {
        if (curve.complete || state.positions.has(mint) || pendingMints.has(mint)) continue;
        if (counted.has(mint) || held.has(mint)) continue;
        const t = tapes.get(mint);
        if (!t) continue;
        const reserve = Number(curve.real_quote_reserves) / 1e9;
        if (reserve < floor || reserve > probeMaxReserve) continue;
        if (batch.slot - t.createdSlot > probeMaxAge) continue;
        if (t.peakPrice > 0 && t.lastPrice < t.peakPrice * probePeak) continue;
        pool.push({ mint, reserve });
      }
      pool.sort((a, b) => b.reserve - a.reserve);
      let need = behind;
      for (const c of pool) {
        if (need <= 0 || orders.length >= maxOrders || committed >= maxPositions) break;
        const cap = state.maxBuyLamports(c.mint);
        const amt = cap < PROBE_SIZE ? cap : PROBE_SIZE;
        if (amt < (desperate || strained ? 700_000n : 3_000_000n) || free < amt + tx) continue;
        const t = tapes.get(c.mint)!;
        orders.push({ side: 'buy', mint: c.mint, quote_lamports: amt, max_slippage_bps: 1500 });
        free -= amt + tx;
        committed += 1;
        need -= 1;
        held.set(c.mint, {
          kind: 'probe', entrySlot: batch.slot, lastTrancheReserve: c.reserve,
          buyersAtEntry: t.buyByWallet.size, peakPrice: t.lastPrice,
          banked: false, tranches: 1, exitSent: false, buysLamports: 0n,
          patient: desperate || strained,
        });
      }
    }

    return orders.slice(0, maxOrders);
  }

  return { onBatch };
}

const isMain = process.argv[1] !== undefined && import.meta.url === new URL(`file://${process.argv[1]}`).href;
if (isMain) {
  const s = createStrategy();
  await runBot({ onBatch: s.onBatch });
}
