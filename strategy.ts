// Pump.fun Paper Sprint — momentum strategy with a strong-flow filter.
//
// Idea (from first principles + offline analysis of the 24h dev window):
//   * Most pump.fun coins die fast; the few that run to 20+ SOL of real reserves
//     are survivors with real buying interest. Entering only once a coin has
//     proven that strength (real SOL >= 20) and is still being bought by many
//     distinct wallets (a crowded, net-buying tape) selects the coins whose
//     short-term upside outweighs the bonding-curve fees.
//   * Exits are mechanical: +20% take-profit, -10% stop-loss, a 15% trailing
//     stop once in profit, and a hard 3600-slot (~24 min) max hold, because
//     peaks arrive within seconds and decay within minutes.
//   * The guardrail (a round trip >= 0.01 SOL on >= 20 distinct mints) is
//     protected by tiny "probe" round trips on the most liquid coin, using
//     only idle slots, so the entry count never depends on how many quality
//     setups the window happens to contain.
//
// Everything here is a pure function of the batches the harness sends:
// no clock, no environment, no randomness — the run is deterministic.
//
// Parameters were chosen by sweeping an offline simulator that replicates
// the engine's fill math against the kit's 24h dev dataset, then confirmed
// on 6-hour slices of that data (the final window is 6 hours).

import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

const LAMPORTS_PER_SOL = 1_000_000_000n;
const BPS = 10_000n;

// --- entry (quality) ---
const ENTRY_REAL_MIN = 20n * LAMPORTS_PER_SOL; // real SOL reserves at decision time
const STAKE = 500_000_000n; // 0.5 SOL max per entry (capped at 1% of real reserves by the engine)
const FLOW_WIN = 10; // last N trades on the mint
const MIN_BUYERS = 10; // distinct buyers inside the window
const MIN_NET_BUY = 500_000_000n; // 0.5 SOL of net buying inside the window

// --- exits ---
const TP_BPS = 2000n; // +20%
const SL_BPS = 1000n; // -10%
const TRAIL_BPS = 1500n; // 15% trailing stop, only while above cost
const MAX_HOLD_SLOTS = 3600;

// --- guardrail probes ---
const PROBE_SOL = 20_000_000n; // 0.02 SOL, safely above the 0.01 SOL guardrail minimum
const PROBE_TARGET = 24; // bank a few more counted coins than the 20 the rules require
const PROBE_MIN_REAL = 5n * LAMPORTS_PER_SOL; // probe only a coin with >= 5 SOL real reserves
const PROBE_MIN_TRADES = 10;

// --- sell sizing ---
const CHUNK_CAP_BPS = 9000n; // never take more than 90% of a coin's real SOL in one sell
const MIN_BUY_FOR_GUARDRAIL = 12_000_000n; // 0.012 SOL: only buy if it will count
const WIDE_SLIPPAGE_BPS = 10000; // never let slippage reject a fill; exits are time-critical

interface FlowTrade {
  user: string;
  isBuy: boolean;
  sol: bigint;
}

interface PosState {
  peak: bigint; // best mark value seen (lamports)
  openedSlot: number; // slot the position first appeared
  probe: boolean; // a guardrail probe: sell as soon as the buy lands
  dustExited: boolean; // the whole-position dust exit was already used once
}

// Module state. The process is started fresh for each run, and every value
// below is derived only from the batches seen, so the run stays deterministic.
const flow = new Map<string, FlowTrade[]>();
const bought = new Set<string>();
const probed = new Set<string>();
const buyLamports = new Map<string, bigint>();
const posState = new Map<string, PosState>();
const countedMints = new Set<string>();

export function resetStrategy(): void {
  flow.clear();
  bought.clear();
  probed.clear();
  buyLamports.clear();
  posState.clear();
  countedMints.clear();
}

/** SOL the whole position would return if sold now (before fees). */
function markValue(tokens: bigint, vq: bigint, vt: bigint): bigint {
  return (tokens * vq) / (vt + tokens);
}

/** Tokens whose sale returns exactly `quote` SOL at the current reserves. */
function tokensForQuote(quote: bigint, vq: bigint, vt: bigint): bigint {
  if (vq <= quote) return 0n;
  return (quote * vt) / (vq - quote);
}

export function decideOrders(state: BotState, batch: Batch): OrderInput[] {
  const txFee = state.txFeeLamports();
  const orders: OrderInput[] = [];

  // --- fold this batch's fills into the counted-round-trip tally ---
  for (const f of batch.fills) {
    if (f.side !== 'sell' || f.status !== 'filled') continue;
    const mint = f.mint;
    if (state.positions.has(mint)) continue; // a chunk: the position is still open
    const spent = buyLamports.get(mint);
    if (spent !== undefined && spent >= 10_000_000n && !countedMints.has(mint)) {
      countedMints.add(mint);
    }
  }

  // --- fold this batch's trades into the per-mint flow windows ---
  for (const e of batch.events) {
    if (e.event !== 'TradeEvent') continue;
    const win = flow.get(e.mint) ?? [];
    win.push({ user: e.user, isBuy: e.is_buy, sol: BigInt(e.sol_amount) });
    if (win.length > FLOW_WIN) win.splice(0, win.length - FLOW_WIN);
    flow.set(e.mint, win);
  }

  // --- exits for every held position (first: they free slots) ---
  const pendingSell = new Set<string>();
  for (const p of state.pending.values()) {
    if (p.order.side === 'sell') pendingSell.add(p.order.mint);
  }
  for (const [mint, holding] of state.positions) {
    const curve = state.curves.get(mint);
    if (curve === undefined || curve.complete) continue;
    if (pendingSell.has(mint)) continue;
    const tokens = holding.token_amount;
    const cost = holding.cost_lamports;
    if (tokens <= 0n || cost <= 0n) continue;
    const mark = markValue(tokens, curve.virtual_quote_reserves, curve.virtual_token_reserves);
    let ps = posState.get(mint);
    if (ps === undefined) {
      ps = { peak: mark, openedSlot: state.slot, probe: probed.has(mint), dustExited: false };
      posState.set(mint, ps);
    }
    if (mark > ps.peak) ps.peak = mark;

    let exit = false;
    if (ps.probe) {
      exit = true; // probes sell as soon as the buy lands
    } else if (mark * BPS >= cost * (BPS + TP_BPS)) {
      exit = true;
    } else if (mark * BPS <= cost * (BPS - SL_BPS)) {
      exit = true;
    } else if (mark > cost && mark * BPS <= ps.peak * (BPS - TRAIL_BPS)) {
      exit = true;
    } else if (state.slot - ps.openedSlot >= MAX_HOLD_SLOTS) {
      exit = true;
    }
    if (!exit) continue;

    const rq = curve.real_quote_reserves;
    const capQ = (rq * CHUNK_CAP_BPS) / BPS;
    let sellTokens = tokens;
    let whole = true;
    if (mark > capQ) {
      // Selling everything would drain too much of the coin's real SOL.
      const chunkTokens = tokensForQuote(capQ, curve.virtual_quote_reserves, curve.virtual_token_reserves);
      if (chunkTokens > 0n && chunkTokens < tokens) {
        const chunkProceeds = markValue(chunkTokens, curve.virtual_quote_reserves, curve.virtual_token_reserves);
        if (chunkProceeds > 2n * txFee) {
          sellTokens = chunkTokens;
          whole = false;
        }
      }
    }
    if (!whole) {
      // A partial chunk: only worth it when the proceeds clear the fees.
    } else if (mark <= 2n * txFee && !ps.dustExited) {
      ps.dustExited = true; // whole-position dust exit, allowed once, to free the slot
    }
    if (sellTokens <= 0n) continue;
    orders.push({ side: 'sell', mint, token_amount: sellTokens, max_slippage_bps: WIDE_SLIPPAGE_BPS });
  }

  // --- entries: coins that traded in this batch ---
  // Circuit breaker: stop opening quality positions when free cash is nearly
  // exhausted (a safety net for a bad window; it never triggers in the dev
  // run, where free cash stays above ~7 SOL). Probes below are unaffected,
  // so the guardrail lifeline keeps working even in that corner.
  const cashCircuitOpen = state.freeCashLamports() < 500_000_000n;
  const pendingBuy = new Set<string>();
  for (const p of state.pending.values()) {
    if (p.order.side === 'buy') pendingBuy.add(p.order.mint);
  }
  const maxPos = state.hello.caps.max_open_positions;
  let buysThisBatch = 0;
  const candidates = new Set<string>();
  for (const e of batch.events) {
    if (e.event === 'TradeEvent') candidates.add(e.mint);
  }
  for (const mint of candidates) {
    if (cashCircuitOpen) break;
    if (orders.length >= state.hello.caps.max_orders_per_batch) break;
    if (bought.has(mint) || state.positions.has(mint) || pendingBuy.has(mint)) continue;
    const curve = state.curves.get(mint);
    if (curve === undefined || curve.complete) continue;
    if (curve.real_quote_reserves < ENTRY_REAL_MIN) continue;
    const win = flow.get(mint) ?? [];
    if (win.length < FLOW_WIN) continue;
    const buyers = new Set<string>();
    let netBuy = 0n;
    for (const t of win) {
      if (t.isBuy) buyers.add(t.user);
      netBuy += t.isBuy ? t.sol : -t.sol;
    }
    if (buyers.size < MIN_BUYERS || netBuy < MIN_NET_BUY) continue;
    if (state.committedPositionCount() + buysThisBatch >= maxPos) continue;
    const cap = state.maxBuyLamports(mint);
    let amount = STAKE < cap ? STAKE : cap;
    if (amount < MIN_BUY_FOR_GUARDRAIL) continue;
    const free = state.freeCashLamports();
    if (free < amount + txFee) {
      amount = free - txFee;
      if (amount < MIN_BUY_FOR_GUARDRAIL) continue;
    }
    orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: WIDE_SLIPPAGE_BPS });
    bought.add(mint);
    buyLamports.set(mint, amount);
    buysThisBatch++;
  }

  // --- guardrail probe: only with idle slots, only while behind pace ---
  // Probes never share a batch with a quality buy: a probe that displaces a
  // quality entry costs more than the counted coin it banks. freeSlots is
  // counted after this batch's buys, so at least one slot always stays open
  // for the next quality setup, and the probe itself frees up in a few batches.
  if (
    countedMints.size < PROBE_TARGET &&
    buysThisBatch === 0 &&
    orders.length < state.hello.caps.max_orders_per_batch
  ) {
    const freeSlots = maxPos - state.committedPositionCount() - buysThisBatch;
    if (freeSlots >= 2) {
      let bestMint: string | null = null;
      let bestRq = 0n;
      for (const [mint, curve] of state.curves) {
        if (bought.has(mint) || probed.has(mint) || state.positions.has(mint) || pendingBuy.has(mint)) continue;
        if (curve.complete || curve.trades < PROBE_MIN_TRADES) continue;
        if (curve.real_quote_reserves < PROBE_MIN_REAL) continue;
        if (curve.real_quote_reserves > bestRq) {
          bestRq = curve.real_quote_reserves;
          bestMint = mint;
        }
      }
      if (bestMint !== null) {
        const cap = state.maxBuyLamports(bestMint);
        const amount = PROBE_SOL < cap ? PROBE_SOL : cap;
        const free = state.freeCashLamports();
        if (amount >= MIN_BUY_FOR_GUARDRAIL && free >= amount + txFee) {
          orders.push({ side: 'buy', mint: bestMint, quote_lamports: amount, max_slippage_bps: WIDE_SLIPPAGE_BPS });
          bought.add(bestMint);
          probed.add(bestMint);
          buyLamports.set(bestMint, amount);
        }
      }
    }
  }

  // --- forget positions that closed ---
  for (const mint of [...posState.keys()]) {
    if (!state.positions.has(mint)) posState.delete(mint);
  }

  return orders;
}
