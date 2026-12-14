// Paper-trading bot for the pumpfun-replay template (agent-fun/replay/v2).
// Deterministic: decisions depend only on hello/batch data. No clock, no
// randomness, no network, no wallet. Paper money only.
//
// Idea: on a bonding curve the price is set by the real SOL reserve, and
// most coins that rocket in the first slots are one bundled whale buy that
// dumps into followers. So this bot only buys "organic" early coins:
// real reserve already a few SOL, several distinct buyers, no single huge
// buy, a modest first buy, average buy size in a sane band, little sell
// volume so far, and the creator has not sold. Buys use tight slippage so
// a coin that already ran during the 2-slot latency is refused for free
// instead of chased. Exits are take-profit / stop-loss / time based.
// A late fallback relaxes the filters (small stakes) so the bot still
// completes round trips on at least 20 distinct coins in a quiet window.

import { LAMPORTS_PER_SOL, runBot, type OrderInput } from './vendor/makefun-bot.ts';

const SOL = Number(LAMPORTS_PER_SOL);

// ---- strategy parameters (v2: wider liquid band, quicker exits; dev-tuned
// only coarsely, every value stays in a plausible range for a fresh window) ----
const ENTRY_REAL_MIN = 4.0; // SOL of real reserve
const ENTRY_REAL_MAX = 12.0;
const ENTRY_AGE_MAX = 3000; // slots since CreateEvent (~20 min)
const MIN_TRADES = 6;
const MIN_BUYERS = 4;
const MAX_SINGLE_BUY = 2.2; // SOL: reject whale/bundle coins
const MAX_FIRST_BUY = 1.2; // SOL
const AVG_BUY_MIN = 0.3;
const AVG_BUY_MAX = 1.25;
const MAX_SELL_SHARE = 0.35; // sell volume / buy volume so far
const STAKE_MAX = 0.12; // SOL per trade, also capped by harness size cap
const STAKE_MIN = 0.03;
const BUY_SLIPPAGE_BPS = 600;
const SELL_SLIPPAGE_BPS = 1200;
const TAKE_PROFIT = 0.35;
const STOP_LOSS = -0.12;
const MAX_HOLD_SLOTS = 2250; // ~15 min
const STALL_SLOTS = 750; // exit a flat/losing position after ~5 min
const MAX_ATTEMPTS_PER_MINT = 2;
const RETRY_COOLDOWN_SLOTS = 60;
// Fallback tiers (elapsed slots since the first batch) to reach 20+ coins.
// Pace-based: only relax when distinct buys lag what a 6 h window needs.
const FALLBACK1_SLOT = 18000; // ~2 h
const FALLBACK1_COINS = 14;
const FALLBACK2_SLOT = 36000; // ~4 h
const TARGET_COINS = 22;

interface MintStats {
  createdSlot: number;
  creator: string;
  trades: number;
  buyers: Set<string>;
  buyVol: number; // SOL
  sellVol: number; // SOL
  maxBuy: number; // SOL
  firstBuy: number; // SOL, -1 until seen
  creatorSold: boolean;
  recent: { slot: number; buy: number; sell: number }[];
  priceHist: { slot: number; price: number }[];
  attempts: number;
  lastAttemptSlot: number;
  bought: boolean;
}

const stats = new Map<string, MintStats>();
const pendingSell = new Set<string>();
const boughtMints = new Set<string>();
const roundTripMints = new Set<string>();
const entrySlot = new Map<string, number>();
let firstSlot = -1;

function newStats(slot: number, creator: string): MintStats {
  return {
    createdSlot: slot,
    creator,
    trades: 0,
    buyers: new Set(),
    buyVol: 0,
    sellVol: 0,
    maxBuy: 0,
    firstBuy: -1,
    creatorSold: false,
    recent: [],
    priceHist: [],
    attempts: 0,
    lastAttemptSlot: -1000000,
    bought: false,
  };
}

function priceOf(vq: bigint, vt: bigint): number {
  if (vt <= 0n) return 0;
  return Number(vq) / Number(vt);
}

await runBot({
  onBatch(state, batch) {
    if (firstSlot < 0) firstSlot = batch.slot;
    const elapsed = batch.slot - firstSlot;
    const orders: OrderInput[] = [];
    const maxOrders = state.hello.caps.max_orders_per_batch;

    // Fills: clear pending sells, remember entries and round trips.
    for (const f of batch.fills) {
      if (f.side === 'sell') {
        pendingSell.delete(f.mint);
        if (f.status === 'filled') roundTripMints.add(f.mint);
      }
      if (f.side === 'buy' && f.status === 'filled') {
        boughtMints.add(f.mint);
        if (!entrySlot.has(f.mint)) entrySlot.set(f.mint, f.slot);
        const s = stats.get(f.mint);
        if (s) s.bought = true;
      }
    }

    // Fold this batch's events into per-mint statistics.
    const touched: string[] = [];
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        if (!stats.has(e.mint)) stats.set(e.mint, newStats(e.slot, e.creator));
        continue;
      }
      if (e.event !== 'TradeEvent') continue;
      let s = stats.get(e.mint);
      if (!s) {
        s = newStats(e.slot, e.creator);
        stats.set(e.mint, s);
      }
      const amt = Number(BigInt(e.quote_amount)) / SOL;
      s.trades += 1;
      if (e.is_buy) {
        s.buyers.add(e.user);
        s.buyVol += amt;
        if (amt > s.maxBuy) s.maxBuy = amt;
        if (s.firstBuy < 0) s.firstBuy = amt;
        s.recent.push({ slot: e.slot, buy: amt, sell: 0 });
      } else {
        s.sellVol += amt;
        if (e.user === s.creator) s.creatorSold = true;
        s.recent.push({ slot: e.slot, buy: 0, sell: amt });
      }
      const p = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
      if (p > 0) s.priceHist.push({ slot: e.slot, price: p });
      // Keep only the last ~400 slots of flow/price history.
      while (s.recent.length > 0 && s.recent[0].slot < e.slot - 400) s.recent.shift();
      while (s.priceHist.length > 2 && s.priceHist[0].slot < e.slot - 400) s.priceHist.shift();
      if (!touched.includes(e.mint)) touched.push(e.mint);
    }

    // ---- exits first: they free position slots ----
    for (const [mint, holding] of state.positions) {
      if (orders.length >= maxOrders) break;
      if (pendingSell.has(mint)) continue;
      const curve = state.curves.get(mint);
      if (!curve || curve.complete) continue;
      const tokens = Number(holding.token_amount);
      const vq = Number(curve.virtual_quote_reserves);
      const vt = Number(curve.virtual_token_reserves);
      if (tokens <= 0 || vt <= 0) continue;
      // Estimated SOL back from selling everything (curve impact + ~1.25% fees).
      const estOut = (tokens * vq) / (vt + tokens) * 0.9875;
      const cost = Number(holding.cost_lamports);
      const pnl = cost > 0 ? estOut / cost - 1 : 0;
      const held = batch.slot - (entrySlot.get(mint) ?? batch.slot);
      const realSol = Number(curve.real_quote_reserves) / SOL;
      const exit =
        pnl >= TAKE_PROFIT ||
        pnl <= STOP_LOSS ||
        held >= MAX_HOLD_SLOTS ||
        (held >= STALL_SLOTS && pnl < 0) ||
        realSol < 0.7;
      if (exit) {
        orders.push({
          side: 'sell',
          mint,
          token_amount: holding.token_amount,
          max_slippage_bps: SELL_SLIPPAGE_BPS,
        });
        pendingSell.add(mint);
      }
    }

    // ---- entries ----
    const fallback = elapsed >= FALLBACK2_SLOT && boughtMints.size < TARGET_COINS
      ? 2
      : elapsed >= FALLBACK1_SLOT && boughtMints.size < FALLBACK1_COINS
        ? 1
        : 0;
    let slotsFree = state.hello.caps.max_open_positions - state.committedPositionCount();
    let free = state.freeCashLamports();
    const tx = state.txFeeLamports();
    // Equity guard: stop opening new risk after a deep drawdown.
    let equity = Number(state.cash);
    for (const [mint, holding] of state.positions) {
      const curve = state.curves.get(mint);
      if (!curve) continue;
      const tokens = Number(holding.token_amount);
      const vt = Number(curve.virtual_token_reserves);
      if (vt > 0) equity += (tokens * Number(curve.virtual_quote_reserves)) / (vt + tokens);
    }
    const equitySol = equity / SOL;

    for (const mint of touched) {
      if (orders.length >= maxOrders || slotsFree <= 0) break;
      const s = stats.get(mint);
      const curve = state.curves.get(mint);
      if (!s || !curve || curve.complete) continue;
      if (s.bought || state.positions.has(mint)) continue;
      if (s.attempts >= MAX_ATTEMPTS_PER_MINT) continue;
      if (batch.slot - s.lastAttemptSlot < RETRY_COOLDOWN_SLOTS) continue;
      const realSol = Number(curve.real_quote_reserves) / SOL;
      const age = batch.slot - s.createdSlot;
      const capSol = Number(state.maxBuyLamports(mint)) / SOL;
      const avgBuy = s.buyers.size > 0 ? s.buyVol / Math.max(1, s.trades) : 0;
      let recentBuy = 0;
      let recentSell = 0;
      for (const r of s.recent) {
        if (r.slot >= batch.slot - 300) {
          recentBuy += r.buy;
          recentSell += r.sell;
        }
      }
      let mom = 0;
      if (s.priceHist.length >= 2) {
        const now = s.priceHist[s.priceHist.length - 1].price;
        let old = s.priceHist[0].price;
        for (const h of s.priceHist) {
          if (h.slot <= batch.slot - 150) old = h.price;
          else break;
        }
        if (old > 0) mom = now / old - 1;
      }

      let stake = 0;
      if (fallback === 0) {
        if (equitySol < 8.5) continue;
        if (realSol < ENTRY_REAL_MIN || realSol > ENTRY_REAL_MAX) continue;
        if (age > ENTRY_AGE_MAX || s.trades < MIN_TRADES) continue;
        if (s.buyers.size < MIN_BUYERS) continue;
        if (s.maxBuy > MAX_SINGLE_BUY || s.firstBuy > MAX_FIRST_BUY) continue;
        if (avgBuy < AVG_BUY_MIN || avgBuy > AVG_BUY_MAX) continue;
        if (s.buyVol > 0 && s.sellVol / s.buyVol > MAX_SELL_SHARE) continue;
        if (s.creatorSold) continue;
        if (recentBuy < 1.5 * recentSell) continue;
        if (mom < -0.05 || mom > 0.6) continue;
        stake = Math.min(capSol, STAKE_MAX);
        if (stake < STAKE_MIN) continue;
      } else if (fallback === 1) {
        if (realSol < 1.2 || realSol > 12) continue;
        if (s.buyers.size < 3 || s.maxBuy > 3.5 || s.creatorSold) continue;
        stake = Math.min(capSol, 0.05);
        if (stake < 0.012) continue;
      } else {
        if (realSol < 1.0 || realSol > 20) continue;
        if (s.buyers.size < 2) continue;
        stake = Math.min(capSol, 0.03);
        if (stake < 0.011) continue;
      }

      const amount = BigInt(Math.floor(stake * SOL));
      if (amount < 10_000_000n) continue; // round-trip minimum 0.01 SOL
      if (free < amount + tx) continue;
      orders.push({
        side: 'buy',
        mint,
        quote_lamports: amount,
        max_slippage_bps: BUY_SLIPPAGE_BPS,
      });
      s.attempts += 1;
      s.lastAttemptSlot = batch.slot;
      free -= amount + tx;
      slotsFree -= 1;
    }

    // Prune stale stats so a long window stays light (held mints kept).
    if (stats.size > 4000) {
      for (const [mint, s] of stats) {
        if (!state.positions.has(mint) && batch.slot - s.createdSlot > 30000) stats.delete(mint);
      }
    }
    return orders;
  },
});
