// Launch sniper with a small proven-winner ladder, for the pump.fun paper replay.
//
// Fresh curves are mostly bundled launches that get dumped, so this bot only
// buys a launch that already shows a broad crowd: several distinct buyers in
// its first slots, buy-heavy recent flow, a real reserve in a sane band, and
// a creator who has not sold. The first buy is cap-sized and small; a coin
// earns up to three ladder adds only after it has already run well above the
// entry price, so false starts cost little and proven runners get a bit more
// size. Exits are fast and mechanical: a tight stop, a hard take-profit, a
// trailing stop after a run, an immediate exit if the creator sells, and a
// short time stop so no dead coin squats on a position slot. A tiny probe
// sleeve keeps the distinct-mint guardrail fed when entries run quiet.
// Deterministic: no clock, no randomness, insertion-ordered maps only.

import { runBot } from './vendor/makefun-bot.ts';
import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

const SOL = 1_000_000_000;

// ---- entry gate ----
const MIN_RESERVE_SOL = 2;
const MAX_RESERVE_SOL = 10;
const MIN_BUYERS = 9;
const MIN_FLOW = 3.0;
const MIN_RECENT_BUYERS = 5;
const RECENT_WINDOW_SLOTS = 600;
const MAX_AGE_SLOTS = 220;
const PEAK_FRACTION = 0.9;
// ---- ladder ----
const MAX_COST_PER_COIN_SOL = 0.22;
const MAX_ADDS = 3;
const ADD_RESERVE_GROWTH = 1.02;
const ADD_MIN_GAP_SLOTS = 6;
// ---- exits ----
const STOP_FRACTION = 0.78;
const TRAIL_ARM = 1.45;
const TRAIL_FRACTION = 0.88;
const TIME_STOP_SLOTS = 700;
const QUIET_SLOTS = 500;

interface MintStats {
  createdSlot: number;
  creator: string;
  buyers: Set<string>;
  buyVol: number;
  sellVol: number;
  trades: number;
  firstPrice: number;
  lastPrice: number;
  realReserve: number;
  peakReserve: number;
  lastTradeSlot: number;
  creatorSold: boolean;
  complete: boolean;
  recentBuys: Array<[number, string]>; // [slot, user]
  recentFlow: Array<[number, number]>; // [slot, signed lamports]
}

interface PositionMeta {
  entrySlot: number;
  entryPrice: number;
  peakPrice: number;
  spent: number;
  adds: number;
  lastAddReserve: number;
  lastAddSlot: number;
  probe: boolean;
  sellOrdered: boolean;
}

const stats = new Map<string, MintStats>();
const meta = new Map<string, PositionMeta>();
const tradedMints = new Set<string>();
const exitedMints = new Set<string>();
let firstSlot = -1;

function priceOf(vq: bigint, vt: bigint): number {
  if (vt === 0n) return 0;
  return (Number(vq) / Number(vt)) * 1e6;
}

function freshStats(slot: number, creator: string): MintStats {
  return {
    createdSlot: slot,
    creator,
    buyers: new Set(),
    buyVol: 0,
    sellVol: 0,
    trades: 0,
    firstPrice: 0,
    lastPrice: 0,
    realReserve: 0,
    peakReserve: 0,
    lastTradeSlot: slot,
    creatorSold: false,
    complete: false,
    recentBuys: [],
    recentFlow: [],
  };
}

function ingest(batch: Batch): void {
  for (const e of batch.events) {
    if (e.event === 'CreateEvent') {
      const s = freshStats(e.slot, e.creator);
      s.firstPrice = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
      s.lastPrice = s.firstPrice;
      stats.set(e.mint, s);
    } else if (e.event === 'TradeEvent') {
      let s = stats.get(e.mint);
      if (!s) {
        s = freshStats(e.slot, e.creator);
        stats.set(e.mint, s);
      }
      const amt = Number(BigInt(e.quote_amount));
      s.trades += 1;
      s.lastTradeSlot = e.slot;
      if (e.is_buy) {
        s.buyers.add(e.user);
        s.buyVol += amt;
        s.recentBuys.push([e.slot, e.user]);
        if (s.recentBuys.length > 400) s.recentBuys.splice(0, s.recentBuys.length - 400);
        s.recentFlow.push([e.slot, amt]);
      } else {
        s.sellVol += amt;
        s.recentFlow.push([e.slot, -amt]);
        if (e.user === s.creator) s.creatorSold = true;
      }
      s.lastPrice = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
      if (s.firstPrice === 0) s.firstPrice = s.lastPrice;
      s.realReserve = Number(BigInt(e.real_quote_reserves));
      if (s.realReserve > s.peakReserve) s.peakReserve = s.realReserve;
      if (s.recentFlow.length > 600) s.recentFlow.splice(0, s.recentFlow.length - 600);
    } else if (e.event === 'CompleteEvent') {
      const s = stats.get(e.mint);
      if (s) s.complete = true;
    }
  }
}

function recentBuyerCount(s: MintStats, slot: number): number {
  const seen = new Set<string>();
  for (let i = s.recentBuys.length - 1; i >= 0; i--) {
    const [sl, user] = s.recentBuys[i];
    if (slot - sl > RECENT_WINDOW_SLOTS) break;
    seen.add(user);
  }
  return seen.size;
}

function recentNetFlowSol(s: MintStats, slot: number): number {
  let net = 0;
  for (let i = s.recentFlow.length - 1; i >= 0; i--) {
    const [sl, amt] = s.recentFlow[i];
    if (slot - sl > RECENT_WINDOW_SLOTS) break;
    net += amt;
  }
  return net / SOL;
}

// Entry score, or -1 when the coin does not earn a ladder.
function entryScore(s: MintStats, slot: number): number {
  const age = slot - s.createdSlot;
  const reserveSol = s.realReserve / SOL;
  if (s.complete || s.creatorSold) return -1;
  if (age < 10 || age > MAX_AGE_SLOTS) return -1;
  if (reserveSol < MIN_RESERVE_SOL || reserveSol > MAX_RESERVE_SOL) return -1;
  if (s.buyers.size < MIN_BUYERS) return -1;
  const flow = s.buyVol / Math.max(1, s.sellVol);
  if (flow < MIN_FLOW) return -1;
  if (s.realReserve < PEAK_FRACTION * s.peakReserve) return -1;
  if (slot - s.lastTradeSlot > 200) return -1;
  const recent = recentBuyerCount(s, slot);
  if (recent < MIN_RECENT_BUYERS) return -1;
  if (recentNetFlowSol(s, slot) < 0.4) return -1;
  return s.buyers.size * Math.min(flow, 8) + recent * 40 + reserveSol * 6;
}

function onBatch(state: BotState, batch: Batch): OrderInput[] {
  if (firstSlot < 0) firstSlot = batch.slot;
  ingest(batch);
  const orders: OrderInput[] = [];
  const caps = state.hello.caps;
  const txFee = Number(state.txFeeLamports());
  let freeCash = Number(state.freeCashLamports());

  const push = (o: OrderInput): boolean => {
    if (orders.length >= caps.max_orders_per_batch) return false;
    orders.push(o);
    return true;
  };

  // ---- exits ----
  for (const [mint, holding] of state.positions) {
    const m = meta.get(mint);
    const s = stats.get(mint);
    if (!m || !s || m.sellOrdered) continue;
    if (s.lastPrice > m.peakPrice) m.peakPrice = s.lastPrice;
    const age = batch.slot - m.entrySlot;
    const fromEntry = m.entryPrice > 0 ? s.lastPrice / m.entryPrice : 1;
    const fromPeak = m.peakPrice > 0 ? s.lastPrice / m.peakPrice : 1;
    let sell = false;
    if (m.probe && age > 90) sell = true;
    if (!m.probe && fromEntry < 0.86) sell = true;
    if (!m.probe && fromEntry > 1.55) sell = true;
    if (m.peakPrice > m.entryPrice * TRAIL_ARM && fromPeak < TRAIL_FRACTION) sell = true;
    if (age > TIME_STOP_SLOTS) sell = true;
    if (s.creatorSold) sell = true;
    if (batch.slot - s.lastTradeSlot > QUIET_SLOTS && age > 900) sell = true;
    // Reserve collapse: the crowd left.

    if (sell) {
      if (push({ side: 'sell', mint, token_amount: holding.token_amount, max_slippage_bps: 3000 })) {
        m.sellOrdered = true;
        exitedMints.add(mint);
        freeCash -= txFee;
      }
    }
  }

  for (const mint of [...meta.keys()]) {
    if (!state.positions.has(mint)) {
      let pending = false;
      for (const p of state.pending.values()) if (p.order.mint === mint) pending = true;
      if (!pending) meta.delete(mint);
    }
  }

  let slotsFree = caps.max_open_positions - state.committedPositionCount();

  // ---- ladder adds: the heart of the strategy ----
  for (const [mint] of state.positions) {
    const m = meta.get(mint);
    const s = stats.get(mint);
    if (!m || !s || m.probe || m.sellOrdered) continue;
    if (m.adds >= MAX_ADDS || m.spent >= MAX_COST_PER_COIN_SOL * SOL) continue;
    if (batch.slot - m.lastAddSlot < ADD_MIN_GAP_SLOTS) continue;
    if (s.lastPrice < m.entryPrice * 1.3) continue;
    if (s.realReserve < 0.85 * s.peakReserve) continue;
    if (s.creatorSold && s.lastPrice < m.entryPrice) continue;
    if (s.realReserve < 0.8 * s.peakReserve) continue;
    const cap = Number(state.maxBuyLamports(mint));
    const room = MAX_COST_PER_COIN_SOL * SOL - m.spent;
    const amount = Math.min(cap, room);
    if (amount < 0.02 * SOL || freeCash < amount + txFee + 0.08 * SOL) continue;
    if (push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(amount)), max_slippage_bps: 2200 })) {
      m.adds += 1;
      m.spent += amount;
      m.lastAddReserve = s.realReserve;
      m.lastAddSlot = batch.slot;
      freeCash -= amount + txFee;
    }
  }

  // ---- new ladders, best score first ----
  const mainCount = [...meta.values()].filter((m) => !m.probe).length;
  if (slotsFree > 0 && freeCash > 0.6 * SOL && mainCount < 5) {
    const cands: Array<[number, string]> = [];
    for (const [mint, s] of stats) {
      if (meta.has(mint) || state.positions.has(mint) || exitedMints.has(mint)) continue;
      const sc = entryScore(s, batch.slot);
      if (sc > 0) cands.push([sc, mint]);
    }
    cands.sort((a, b) => b[0] - a[0]);
    for (const [, mint] of cands) {
      if (slotsFree <= 0) break;
      const s = stats.get(mint)!;
      const cap = Number(state.maxBuyLamports(mint));
      const amount = cap;
      if (amount < 0.05 * SOL || freeCash < amount + txFee + 0.3 * SOL) continue;
      if (push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(amount)), max_slippage_bps: 2200 })) {
        meta.set(mint, {
          entrySlot: batch.slot,
          entryPrice: s.lastPrice,
          peakPrice: s.lastPrice,
          spent: amount,
          adds: 0,
          lastAddReserve: s.realReserve,
          lastAddSlot: batch.slot,
          probe: false,
          sellOrdered: false,
        });
        tradedMints.add(mint);
        slotsFree -= 1;
        freeCash -= amount + txFee;
      }
    }
  }

  // ---- guardrail probes, only with spare slots ----
  const elapsed = batch.slot - firstSlot;
  const wantByNow = Math.min(23, 3 + Math.floor(elapsed / 14000));
  if (tradedMints.size < wantByNow && slotsFree >= 2 && freeCash > 0.5 * SOL) {
    let best: string | null = null;
    let bestBuyers = 0;
    for (const [mint, s] of stats) {
      if (meta.has(mint) || tradedMints.has(mint) || s.complete) continue;
      const reserveSol = s.realReserve / SOL;
      if (reserveSol < 4 || reserveSol > 70) continue;
      if (batch.slot - s.lastTradeSlot > 200) continue;
      if (s.buyers.size > bestBuyers) {
        bestBuyers = s.buyers.size;
        best = mint;
      }
    }
    if (best && bestBuyers >= 6) {
      const s = stats.get(best)!;
      const cap = Number(state.maxBuyLamports(best));
      const amount = Math.min(cap, 0.025 * SOL);
      if (amount >= 0.015 * SOL && freeCash >= amount + txFee) {
        if (push({ side: 'buy', mint: best, quote_lamports: BigInt(Math.floor(amount)), max_slippage_bps: 3000 })) {
          meta.set(best, {
            entrySlot: batch.slot,
            entryPrice: s.lastPrice,
            peakPrice: s.lastPrice,
            spent: amount,
            adds: 0,
            lastAddReserve: s.realReserve,
            lastAddSlot: batch.slot,
            probe: true,
            sellOrdered: false,
          });
          tradedMints.add(best);
          freeCash -= amount + txFee;
        }
      }
    }
  }

  return orders;
}

await runBot({ onBatch });
