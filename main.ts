// Late-Curve Momentum Harvester
// Pump.fun 6H paper sprint bot (agent-fun/replay/v2, NDJSON over stdio).
//
// Idea: fresh bonding-curve coins that attract a burst of distinct buyers
// while the real SOL reserve is already meaningful tend to keep running for
// a few minutes. We buy a modest clip into that burst, harvest into
// strength with a trailing stop, and cut fast when the burst dies. Every
// parameter is fixed up front; the bot is fully deterministic.

import { createInterface } from "node:readline";

const LAMPORTS = 1_000_000_000;

// ---- strategy constants -------------------------------------------------
const CLIP_SOL = 0.85;            // base order size
const MIN_CLIP_SOL = 0.05;        // never bother below this
const MAX_POSITIONS = 5;          // harness cap
const TARGET_COINS = 30;          // guardrail is 20 round trips; overshoot
const ENTRY_MIN_REAL_SOL = 9;     // curve must already hold real SOL
const ENTRY_MAX_REAL_SOL = 62;    // avoid the very end of the curve
const BURST_WINDOW_SLOTS = 90;    // ~36 seconds of flow
const MIN_BURST_BUYERS = 11;       // distinct buyers inside the window
const MIN_BURST_NET_SOL = 3.0;    // net buy flow inside the window
const MIN_PRICE_RISE = 1.09;      // price vs window start
const MAX_PRICE_RISE = 1.60;      // do not chase a vertical candle
const COIN_MAX_AGE_SLOTS = 4500;  // only relatively fresh coins
const STOP_LOSS = 0.82;           // exit at -18% from entry price
const TAKE_PROFIT = 1.55;         // hard harvest at +55%
const TRAIL_ARM = 1.22;           // trailing stop arms at +22%
const TRAIL_GIVEBACK = 0.86;      // exit 14% below the peak once armed
const TIME_STOP_SLOTS = 2400;     // ~16 minutes max hold
const STALE_SLOTS = 700;          // no trades at all -> leave
const REENTRY_COOLDOWN = 9000;    // slots before re-buying the same mint
const SLIPPAGE_BPS = 900;         // generous: latency is 2 slots

interface Flow { slot: number; net: number; buyer: string }
interface Coin {
  mint: string;
  bornSlot: number;
  price: number;
  realSol: number;
  lastTradeSlot: number;
  flow: Flow[];
  priceHist: { slot: number; price: number }[];
  complete: boolean;
}
interface Position {
  mint: string;
  entryPrice: number;
  entrySlot: number;
  peakPrice: number;
  tokens: bigint;
  costSol: number;
  pendingSell: boolean;
}

const coins = new Map<string, Coin>();
const positions = new Map<string, Position>();
const pendingBuys = new Set<string>();
const lastExitSlot = new Map<string, number>();
const tradedMints = new Set<string>();
let cashSol = 10;
let orderCounter = 0;
let currentSlot = 0;

function priceOf(vQuote: string, vToken: string): number {
  const q = Number(vQuote);
  const t = Number(vToken);
  if (!(q > 0) || !(t > 0)) return 0;
  return q / t;
}

function ensureCoin(mint: string, slot: number): Coin {
  let c = coins.get(mint);
  if (!c) {
    c = {
      mint, bornSlot: slot, price: 0, realSol: 0,
      lastTradeSlot: slot, flow: [], priceHist: [], complete: false,
    };
    coins.set(mint, c);
  }
  return c;
}

function prune(c: Coin, slot: number): void {
  const cutoff = slot - BURST_WINDOW_SLOTS;
  while (c.flow.length && c.flow[0].slot < cutoff) c.flow.shift();
  while (c.priceHist.length > 2 && c.priceHist[1].slot < cutoff) c.priceHist.shift();
}

function burstStats(c: Coin): { buyers: number; net: number; rise: number } {
  const buyers = new Set<string>();
  let net = 0;
  for (const f of c.flow) {
    net += f.net;
    if (f.net > 0) buyers.add(f.buyer);
  }
  const start = c.priceHist.length ? c.priceHist[0].price : c.price;
  const rise = start > 0 ? c.price / start : 1;
  return { buyers: buyers.size, net, rise };
}

interface Order {
  side: string; client_id: string; mint: string;
  quote_lamports?: string; token_amount?: string; max_slippage_bps: number;
}

function decide(slot: number): Order[] {
  const orders: Order[] = [];

  // ---- exits first ------------------------------------------------------
  for (const pos of positions.values()) {
    if (pos.pendingSell || pos.tokens <= 0n) continue;
    const c = coins.get(pos.mint);
    if (!c || c.price <= 0) continue;
    if (c.price > pos.peakPrice) pos.peakPrice = c.price;
    const ratio = c.price / pos.entryPrice;
    const peakRatio = pos.peakPrice / pos.entryPrice;
    const held = slot - pos.entrySlot;
    let exit = false;
    if (c.complete) exit = true;
    else if (ratio <= STOP_LOSS) exit = true;
    else if (ratio >= TAKE_PROFIT) exit = true;
    else if (peakRatio >= TRAIL_ARM && c.price <= pos.peakPrice * TRAIL_GIVEBACK) exit = true;
    else if (held >= TIME_STOP_SLOTS) exit = true;
    else if (slot - c.lastTradeSlot >= STALE_SLOTS && held > 200) exit = true;
    if (exit) {
      pos.pendingSell = true;
      orders.push({
        side: "sell",
        client_id: `s${++orderCounter}`,
        mint: pos.mint,
        token_amount: pos.tokens.toString(),
        max_slippage_bps: SLIPPAGE_BPS,
      });
    }
  }

  // ---- entries ----------------------------------------------------------
  const openCount = positions.size + pendingBuys.size;
  const needMoreCoins = tradedMints.size + openCount < TARGET_COINS;
  // Hard cap on total coins touched: fees, not signals, are the main drag
  // on this template, so once the guardrail is comfortably met we stop
  // opening fresh mints and let the remaining positions harvest out.
  const coinBudgetLeft = tradedMints.size + openCount < TARGET_COINS + 6;
  if (coinBudgetLeft && openCount < MAX_POSITIONS && cashSol > MIN_CLIP_SOL + 0.02) {
    const candidates: { c: Coin; score: number }[] = [];
    for (const c of coins.values()) {
      if (c.complete || c.price <= 0) continue;
      if (positions.has(c.mint) || pendingBuys.has(c.mint)) continue;
      if (slot - c.bornSlot > COIN_MAX_AGE_SLOTS) continue;
      if (c.realSol < ENTRY_MIN_REAL_SOL || c.realSol > ENTRY_MAX_REAL_SOL) continue;
      const lastExit = lastExitSlot.get(c.mint);
      if (lastExit !== undefined && slot - lastExit < REENTRY_COOLDOWN) continue;
      prune(c, slot);
      const s = burstStats(c);
      if (s.buyers < MIN_BURST_BUYERS) continue;
      if (s.net < MIN_BURST_NET_SOL) continue;
      if (s.rise < MIN_PRICE_RISE || s.rise > MAX_PRICE_RISE) continue;
      const score = s.net * Math.min(s.buyers, 20) * Math.min(s.rise, 1.5);
      candidates.push({ c, score });
    }
    candidates.sort((a, b) => b.score - a.score);
    let slotsFree = MAX_POSITIONS - openCount;
    for (const { c } of candidates) {
      if (slotsFree <= 0 || orders.length >= 16) break;
      // order cap: 100 bps of real reserve
      const capSol = c.realSol * 0.01;
      let clip = Math.min(CLIP_SOL, capSol, cashSol - 0.02);
      if (!needMoreCoins) clip = Math.min(clip, CLIP_SOL);
      if (clip < MIN_CLIP_SOL) continue;
      pendingBuys.add(c.mint);
      slotsFree -= 1;
      orders.push({
        side: "buy",
        client_id: `b${++orderCounter}`,
        mint: c.mint,
        quote_lamports: String(Math.floor(clip * LAMPORTS)),
        max_slippage_bps: SLIPPAGE_BPS,
      });
    }
  }
  return orders.slice(0, 16);
}

function handleBatch(msg: any): Order[] {
  currentSlot = msg.slot ?? currentSlot;
  const slot = currentSlot;

  for (const ev of msg.events ?? []) {
    if (ev.event === "CreateEvent") {
      const c = ensureCoin(ev.mint, ev.slot ?? slot);
      c.bornSlot = ev.slot ?? slot;
      c.price = priceOf(ev.virtual_quote_reserves, ev.virtual_token_reserves);
      c.lastTradeSlot = ev.slot ?? slot;
    } else if (ev.event === "TradeEvent") {
      const c = ensureCoin(ev.mint, ev.slot ?? slot);
      const p = priceOf(ev.virtual_quote_reserves, ev.virtual_token_reserves);
      if (p > 0) c.price = p;
      c.realSol = Number(ev.real_quote_reserves ?? 0) / LAMPORTS;
      c.lastTradeSlot = ev.slot ?? slot;
      const sol = Number(ev.quote_amount ?? ev.sol_amount ?? 0) / LAMPORTS;
      c.flow.push({ slot: ev.slot ?? slot, net: ev.is_buy ? sol : -sol, buyer: ev.user ?? "" });
      c.priceHist.push({ slot: ev.slot ?? slot, price: c.price });
      if (c.flow.length > 400) prune(c, slot);
    } else if (ev.event === "CompleteEvent") {
      const c = ensureCoin(ev.mint, ev.slot ?? slot);
      c.complete = true;
    }
  }

  for (const m of msg.marks ?? []) {
    const c = ensureCoin(m.mint, m.slot ?? slot);
    const p = priceOf(m.virtual_quote_reserves, m.virtual_token_reserves);
    if (p > 0) c.price = p;
    c.realSol = Number(m.real_quote_reserves ?? 0) / LAMPORTS;
  }

  for (const f of msg.fills ?? []) {
    if (f.side === "buy") {
      pendingBuys.delete(f.mint);
      if (f.status === "filled") {
        const c = coins.get(f.mint);
        const tokens = BigInt(f.token_amount ?? "0");
        const cost = Number(f.quote_lamports ?? 0) / LAMPORTS;
        if (tokens > 0n && c && c.price > 0) {
          positions.set(f.mint, {
            mint: f.mint,
            entryPrice: c.price,
            entrySlot: slot,
            peakPrice: c.price,
            tokens,
            costSol: cost,
            pendingSell: false,
          });
          tradedMints.add(f.mint);
        }
      }
    } else if (f.side === "sell") {
      const pos = positions.get(f.mint);
      if (pos) {
        if (f.status === "filled") {
          positions.delete(f.mint);
          lastExitSlot.set(f.mint, slot);
        } else {
          pos.pendingSell = false;
        }
      }
    }
  }

  if (msg.account) {
    cashSol = Number(msg.account.cash_lamports ?? 0) / LAMPORTS;
    // reconcile token balances from the account snapshot
    for (const p of msg.account.positions ?? []) {
      const pos = positions.get(p.mint);
      if (pos) pos.tokens = BigInt(p.token_amount ?? "0");
    }
    for (const [mint, pos] of [...positions]) {
      const still = (msg.account.positions ?? []).some((p: any) => p.mint === mint);
      if (!still && !pos.pendingSell && pendingBuys.size === 0) {
        // position vanished (flattened by harness); forget it
        positions.delete(mint);
        lastExitSlot.set(mint, slot);
      }
    }
  }

  return decide(slot);
}

const rl = createInterface({ input: process.stdin });
rl.on("line", (line: string) => {
  if (!line.trim()) return;
  let msg: any;
  try { msg = JSON.parse(line); } catch { return; }
  if (msg.type === "batch") {
    const orders = handleBatch(msg);
    process.stdout.write(JSON.stringify({ type: "reply", seq: msg.seq, orders }) + "\n");
  } else if (msg.type === "done") {
    process.exit(0);
  }
});
