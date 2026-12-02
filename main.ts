// Surge Rider + Dip Sleeve: a tokenized-stock trading bot for make.fun's
// "Race a tokenized stock trading bot live for 24 hours" (stocks-race-24h-20261202-0400).
//
// Strategy (long only, $1,000 USDC paper, 1-minute bars, fills at next bar's open):
//   1. IGNITION CORE (profit engine): when an asset's 60-minute return reaches
//      +100 bps while its 15-minute return is still positive and its close sits
//      above its 240-minute average (a real uptrend, not a dead-cat bounce), buy
//      in two legs (25% of equity each, second leg only if the surge is still
//      alive a few bars later). Entries buy strength only — the close must sit
//      within 25 bps of its 60-bar high — and a re-entry needs a fresh surge
//      plus an hour since the last core exit in that symbol, so the bot never
//      chases a move that already peaked after being stopped out of it. Exit
//      half at +150 bps, the rest when the close falls under its 60-minute
//      average, at +300 bps, or at -80 bps.
//   2. DIP SLEEVE (mean reversion, trade-count engine): when an asset's close
//      sits 2 standard deviations under its 30-minute mean, the 60-minute
//      trend is no worse than -20 bps, and the asset is actually moving
//      (30-minute range over 40 bps), buy a small slice (2.5% of equity). Exit
//      at the mean, +40 bps, -30 bps, or after 15 bars, then wait 30 bars
//      before the next dip in that symbol. It never fires while a surge is
//      building, and it exits at once when an ignition fires, so a dip can
//      never block the core. Small on purpose: dips are the noisiest signal
//      here, so the sleeve is sized to buy guardrail trades cheaply, not to
//      carry the PnL.
//   3. DRAWDOWN GOVERNOR: past 5% drawdown every new size is halved; past 10%
//      no new entries at all. A 15-bar cooldown follows every exit so one bad
//      signal cannot churn the account.
//
// Everything is deterministic: no clock, no environment, no randomness. The bot
// speaks agent-fun/bars-replay/v1 (NDJSON on stdin/stdout) with only the Node
// standard library. All money math is BigInt micro-USDC; all signal math is
// scale-free ratios of raw closes, so it works for any price scale the hello
// message carries.

import { createInterface } from 'node:readline';

// ------------------------------------------------------------------ tuning

/** 60-minute surge that arms the ignition core, in basis points. */
const IGN60_BPS = 100;
/** 15-minute return that must still be positive at ignition, in basis points. */
const IGN15_BPS = 30;
/** An ignition re-entry only counts while the surge is fresh: the 60-minute
    return must have crossed above IGN60_BPS within this many bars. */
const IGN_FRESH_BARS = 5;
/** An ignition entry only buys strength: the close must sit within this many
    basis points of the highest close of the last 60 bars (a fresh high, not a
    bounce well under the high — the losing late entries on the dev window
    bought bounces 80+ bps under the high). */
const BREAKOUT_TOL_BPS = 25;
/** After a core exit, no new core entry in that symbol for this many bars:
    being stopped out of a surge means the surge is done; only a genuinely new
    setup an hour later counts. */
const CORE_REENTRY_COOLDOWN_BARS = 60;
/** A dip entry never fires while a surge is building (60-minute return at or
    above this, in bps): the slot stays free for the ignition core, which a dip
    position would otherwise block. */
const DIP_SURGE_BLOCK_BPS = 70;
/** 60-minute return that must still hold when the second leg is added, in bps. */
const LEG2_60_BPS = 80;
/** Bars between the two legs of one ignition entry. */
const LEG_GAP_BARS = 3;
/** Each ignition leg, as basis points of equity (two legs = 50% max). */
const LEG_BPS = 2500;
/** Take half the ignition position off at this gain, in basis points. */
const HALF_TP_BPS = 150;
/** Hard take-profit on an ignition position, in basis points. */
const CORE_TP_BPS = 300;
/** Hard stop on an ignition position, in basis points. */
const CORE_SL_BPS = -80;
/** Dip sleeve entry: z-score of the close under its 30-minute mean. */
const DIP_Z = -2.0;
/** Dip sleeve entry needs a 30-minute range of at least this many basis points. */
const DIP_MIN_RANGE_BPS = 40;
/** Dip sleeve entry needs the 60-minute trend no worse than this, in bps. */
const DIP_TREND_MIN_BPS = -20;
/** Cooldown after a dip exit before the next dip entry in the same symbol. */
const DIP_COOLDOWN_BARS = 30;
/** Dip sleeve size, as basis points of equity. */
const DIP_BPS = 250;
/** Dip sleeve exits. */
const DIP_TP_BPS = 40;
const DIP_SL_BPS = -30;
const DIP_MAX_HOLD_BARS = 15;
/** Cooldown after any exit of a symbol, in bars. */
const EXIT_COOLDOWN_BARS = 15;
/** Dip re-arm: the z-score must recover above this before a new dip entry. */
const DIP_REARM_Z = -1.0;
/** Drawdown governor thresholds, in basis points of peak equity. */
const DD_HALF_BPS = 500;
const DD_STOP_BPS = 1000;
/** Per-order slippage cap, in basis points past the close it was decided on. */
const MAX_SLIPPAGE_BPS = 100;
/** History kept per symbol (covers the 240-bar trend filter). */
const HISTORY_BARS = 300;

// ------------------------------------------------------------------ types

type U64 = string;

interface HelloSymbol {
  symbol: string;
  mint: string;
  price_scale: number;
  qty_scale: number;
}

interface Hello {
  type: 'hello';
  protocol: string;
  seed: U64;
  symbols: HelloSymbol[];
  capital: { quote: string; quote_scale: number; quote_units: U64 };
  bar_interval: string;
  first_close_ms: number;
  caps: {
    max_open_positions: number;
    max_orders_per_bar: number;
    max_weight_bps: number;
    shorts: boolean;
    leverage: boolean;
  };
  fees: { fee_bps: number; slippage_bps: number; min_notional_quote_units: U64 };
  latency_bars: number;
  warmup_bars?: number;
}

interface Bar {
  symbol: string;
  t: number;
  o: U64;
  h: U64;
  l: U64;
  c: U64;
  v: U64 | null;
  o_depth: U64[];
  c_depth: U64[];
}

interface Fill {
  client_id: string;
  symbol: string;
  side: 'buy' | 'sell';
  status: 'filled' | 'rejected';
  reason: string | null;
  decided_bar: number;
  fill_bar: number;
  price: U64;
  qty: U64;
  notional_quote_units: U64;
  fee_quote_units: U64;
}

interface Position {
  symbol: string;
  qty: U64;
  cost_quote_units: U64;
}

interface Account {
  cash_quote_units: U64;
  positions: Position[];
  equity_quote_units: U64;
}

interface Batch {
  type: 'batch';
  seq: number;
  t: number;
  bars: Bar[];
  fills: Fill[];
  account: Account;
}

interface Order {
  side: 'buy' | 'sell';
  client_id: string;
  symbol: string;
  notional_quote_units?: U64;
  qty?: U64;
  max_slippage_bps: number;
}

// ------------------------------------------------------------------ state

const BPS = 10000n;

interface SymState {
  /** Raw closes, oldest first, capped at HISTORY_BARS. */
  closes: number[];
  /** Average entry price (raw units) of the open position, or null. */
  entry: number | null;
  /** 'core' or 'dip': which sleeve opened the current position. */
  kind: 'core' | 'dip' | null;
  /** Bars since the current position opened. */
  heldBars: number;
  /** Ignition legs still to add for the current core position. */
  legsLeft: number;
  /** Next bar index at which a leg may be added. */
  legNextBar: number;
  /** Whether the half take-profit has already fired for this position. */
  halfTaken: boolean;
  /** Last bar index at which this symbol exited a position. */
  lastExitBar: number;
  /** Dip sleeve re-arm flag: false until the z-score recovers above DIP_REARM_Z. */
  dipArmed: boolean;
  /** Recent 60-minute returns (basis points), oldest first, for freshness. */
  r60History: number[];
  /** Whether this symbol already had an ignition entry this run. */
  coreTraded: boolean;
  /** Last bar index at which this symbol exited a core position. */
  lastCoreExitBar: number;
  /** Last bar index at which this symbol exited a dip position. */
  lastDipExitBar: number;
}

const syms = new Map<string, SymState>();

function symState(symbol: string): SymState {
  let s = syms.get(symbol);
  if (s === undefined) {
    s = {
      closes: [],
      entry: null,
      kind: null,
      heldBars: 0,
      legsLeft: 0,
      legNextBar: 0,
      halfTaken: false,
      lastExitBar: -1000000,
      dipArmed: true,
      r60History: [],
      coreTraded: false,
      lastCoreExitBar: -1000000,
      lastDipExitBar: -1000000,
    };
    syms.set(symbol, s);
  }
  return s;
}

let hello: Hello | null = null;
let seq = -1;
let barIndex = 0;
let cash = 0n;
let equity = 0n;
let peakEquity = 0n;
let orderCounter = 1;

const positions = new Map<string, { qty: bigint; cost: bigint }>();
const priceScale = new Map<string, number>();
const qtyScale = new Map<string, number>();
let quoteScale = 6;

// ------------------------------------------------------------------ helpers

function sma(values: number[], n: number): number | null {
  if (values.length < n) return null;
  let sum = 0;
  for (let i = values.length - n; i < values.length; i++) sum += values[i];
  return sum / n;
}

function retBps(values: number[], n: number): number | null {
  if (values.length <= n) return null;
  const now = values[values.length - 1];
  const then = values[values.length - 1 - n];
  if (then <= 0) return null;
  return ((now - then) / then) * 10000;
}

function rangeBps(values: number[], n: number): number | null {
  if (values.length < n) return null;
  let hi = -Infinity;
  let lo = Infinity;
  for (let i = values.length - n; i < values.length; i++) {
    if (values[i] > hi) hi = values[i];
    if (values[i] < lo) lo = values[i];
  }
  if (lo <= 0) return null;
  return ((hi - lo) / lo) * 10000;
}

/** Highest close of the last n bars, or null. */
function maxClose(values: number[], n: number): number | null {
  if (values.length < n) return null;
  let hi = -Infinity;
  for (let i = values.length - n; i < values.length; i++) {
    if (values[i] > hi) hi = values[i];
  }
  return hi;
}

/** The raw ignition signal for a symbol: a strong 60-minute surge, still
    rising, above the 240-minute average, at a fresh 60-bar high. Entry gating
    (re-entry cooldowns, freshness) is applied by the caller on top. */
function ignitionSignal(st: SymState): boolean {
  if (st.closes.length < 240) return false;
  const close = st.closes[st.closes.length - 1];
  const r60 = retBps(st.closes, 60);
  const r15 = retBps(st.closes, 15);
  const sma240 = sma(st.closes, 240);
  const hi60 = maxClose(st.closes, 60);
  if (r60 === null || r15 === null || sma240 === null || hi60 === null) return false;
  const nearHigh = ((hi60 - close) / hi60) * 10000 <= BREAKOUT_TOL_BPS;
  return r60 >= IGN60_BPS && r15 >= IGN15_BPS && close > sma240 && nearHigh;
}

function zScore(values: number[], n: number): number | null {
  if (values.length < n) return null;
  const window = values.slice(values.length - n);
  const mean = window.reduce((a, x) => a + x, 0) / n;
  let variance = 0;
  for (const x of window) variance += (x - mean) * (x - mean);
  variance /= n;
  const sd = Math.sqrt(variance);
  if (sd === 0) return null;
  return (values[values.length - 1] - mean) / sd;
}

/** Value of qty raw units at the latest close, in micro-USDC. */
function valueOf(symbol: string, qty: bigint): bigint {
  const st = syms.get(symbol);
  const ps = priceScale.get(symbol);
  const qs = qtyScale.get(symbol);
  if (st === undefined || ps === undefined || qs === undefined) return 0n;
  if (st.closes.length === 0) return 0n;
  const price = BigInt(Math.trunc(st.closes[st.closes.length - 1]));
  const numerator = qty * price * 10n ** BigInt(quoteScale);
  const denominator = 10n ** BigInt(qs + ps);
  return numerator / denominator;
}

function drawdownBps(): number {
  if (peakEquity <= 0n) return 0;
  const dd = ((peakEquity - equity) * BPS) / peakEquity;
  return Number(dd);
}

function nextClientId(): string {
  return `o${orderCounter++}`;
}

// ------------------------------------------------------------------ decisions

function decide(batch: Batch): Order[] {
  const orders: Order[] = [];
  if (hello === null) return orders;
  const { caps, fees } = hello;
  const warmupBars = hello.warmup_bars ?? 0;
  if (seq < warmupBars) return orders;

  const fresh = new Set(batch.bars.map((b) => b.symbol));
  const dd = drawdownBps();
  const sizeFactor = dd >= DD_HALF_BPS ? 2n : 1n;
  const mayEnter = dd < DD_STOP_BPS;
  const minNotional = BigInt(fees.min_notional_quote_units);

  for (const { symbol } of hello.symbols) {
    if (orders.length >= caps.max_orders_per_bar) break;
    if (!fresh.has(symbol)) continue;
    const st = symState(symbol);
    const held = positions.get(symbol);
    const close = st.closes[st.closes.length - 1];

    // --- exits first: a position we hold is managed before any new entry.
    if (held !== undefined && st.entry !== null && st.kind !== null) {
      const gainBps = ((close - st.entry) / st.entry) * 10000;
      if (st.kind === 'core') {
        const sma60 = sma(st.closes, 60);
        const trendBroken = sma60 !== null && close < sma60;
        const exitAll = gainBps >= CORE_TP_BPS || gainBps <= CORE_SL_BPS || trendBroken;
        if (exitAll) {
          orders.push({ side: 'sell', client_id: nextClientId(), symbol, qty: held.qty.toString(), max_slippage_bps: MAX_SLIPPAGE_BPS });
          st.lastExitBar = barIndex;
          st.lastCoreExitBar = barIndex;
          continue;
        }
        if (!st.halfTaken && gainBps >= HALF_TP_BPS) {
          const halfQty = held.qty / 2n;
          if (halfQty > 0n && valueOf(symbol, halfQty) >= minNotional) {
            orders.push({ side: 'sell', client_id: nextClientId(), symbol, qty: halfQty.toString(), max_slippage_bps: MAX_SLIPPAGE_BPS });
            st.halfTaken = true;
          }
        }
        // Second ignition leg: add while the surge is still alive.
        if (st.legsLeft > 0 && barIndex >= st.legNextBar) {
          const r60 = retBps(st.closes, 60);
          const s60 = sma(st.closes, 60);
          if (r60 !== null && r60 >= LEG2_60_BPS && s60 !== null && close > s60) {
            const room = (BigInt(caps.max_weight_bps) * equity) / BPS - valueOf(symbol, held.qty);
            let leg = (BigInt(LEG_BPS) * equity) / BPS / sizeFactor;
            if (leg > room) leg = room;
            if (leg > cash && leg > 0n) leg = cash;
            if (leg >= minNotional && leg > 0n) {
              orders.push({ side: 'buy', client_id: nextClientId(), symbol, notional_quote_units: leg.toString(), max_slippage_bps: MAX_SLIPPAGE_BPS });
              st.legsLeft -= 1;
              st.legNextBar = barIndex + LEG_GAP_BARS;
            }
          }
        }
      } else {
        // Dip sleeve exit: back at the mean, at target/stop, after max hold —
        // or at once when an ignition fires, so the dip never blocks the core.
        const mean30 = sma(st.closes, 30);
        const atMean = mean30 !== null && close >= mean30;
        const ignitionNow = ignitionSignal(st);
        if (gainBps >= DIP_TP_BPS || gainBps <= DIP_SL_BPS || atMean || st.heldBars >= DIP_MAX_HOLD_BARS || ignitionNow) {
          orders.push({ side: 'sell', client_id: nextClientId(), symbol, qty: held.qty.toString(), max_slippage_bps: MAX_SLIPPAGE_BPS });
          st.lastExitBar = barIndex;
          st.lastDipExitBar = barIndex;
          st.dipArmed = false;
          continue;
        }
      }
      continue;
    }

    // --- entries (only when flat in this symbol).
    if (!mayEnter) continue;
    if (barIndex - st.lastExitBar < EXIT_COOLDOWN_BARS) continue;
    if (positions.size >= caps.max_open_positions) continue;

    const r60 = retBps(st.closes, 60);
    const r15 = retBps(st.closes, 15);
    const sma240 = sma(st.closes, 240);

    // Ignition core: a strong 60-minute surge, still rising, above the long
    // trend, at a fresh high. A RE-ENTRY additionally needs a fresh surge and
    // an hour since the last core exit, so the bot never chases a move that
    // already peaked after being stopped out of it.
    const crossedRecently = st.r60History.slice(0, -1).some((r) => r < IGN60_BPS);
    const reentryOk = !st.coreTraded || (crossedRecently && barIndex - st.lastCoreExitBar >= CORE_REENTRY_COOLDOWN_BARS);
    if (ignitionSignal(st) && reentryOk) {
      const room = (BigInt(caps.max_weight_bps) * equity) / BPS;
      let leg = (BigInt(LEG_BPS) * equity) / BPS / sizeFactor;
      if (leg > room) leg = room;
      if (leg > cash) leg = cash;
      if (leg >= minNotional && leg > 0n) {
        orders.push({ side: 'buy', client_id: nextClientId(), symbol, notional_quote_units: leg.toString(), max_slippage_bps: MAX_SLIPPAGE_BPS });
        st.legsLeft = 1;
        st.legNextBar = barIndex + LEG_GAP_BARS;
        st.coreTraded = true;
        continue;
      }
    }

    // Dip sleeve: a 2-sigma dip inside a roughly flat-or-better trend, on an
    // asset that is actually moving. Paced by its own 30-bar cooldown so one
    // choppy stretch cannot churn the account.
    const z = zScore(st.closes, 30);
    const r60trend = r60;
    if (z !== null && z < DIP_Z) {
      // Re-arm tracking: a fresh dip only counts once the z-score has recovered.
      if (!st.dipArmed && z > DIP_REARM_Z) st.dipArmed = true;
      if (st.dipArmed && barIndex - st.lastDipExitBar >= DIP_COOLDOWN_BARS) {
        const range = rangeBps(st.closes, 30);
        const trendOk = r60trend !== null && r60trend > DIP_TREND_MIN_BPS;
        const noSurgeBuilding = r60trend === null || r60trend < DIP_SURGE_BLOCK_BPS;
        if (range !== null && range >= DIP_MIN_RANGE_BPS && trendOk && noSurgeBuilding) {
          let size = (BigInt(DIP_BPS) * equity) / BPS / sizeFactor;
          if (size > cash) size = cash;
          if (size >= minNotional && size > 0n) {
            orders.push({ side: 'buy', client_id: nextClientId(), symbol, notional_quote_units: size.toString(), max_slippage_bps: MAX_SLIPPAGE_BPS });
          }
        }
      }
    } else if (z !== null && z > DIP_REARM_Z) {
      st.dipArmed = true;
    }
  }

  return orders;
}

// ------------------------------------------------------------------ wire loop

function applyBatch(batch: Batch): void {
  seq = batch.seq;
  barIndex = batch.seq;
  for (const bar of batch.bars) {
    const st = symState(bar.symbol);
    st.closes.push(Number(bar.c));
    if (st.closes.length > HISTORY_BARS) st.closes.shift();
    const r60 = retBps(st.closes, 60);
    if (r60 !== null) {
      st.r60History.push(r60);
      if (st.r60History.length > IGN_FRESH_BARS + 1) st.r60History.shift();
    }
  }
  // Fold fills in: track average entry price and which sleeve opened the trade.
  for (const fill of batch.fills) {
    if (fill.status !== 'filled') continue;
    const st = symState(fill.symbol);
    const price = Number(fill.price);
    const qty = BigInt(fill.qty);
    if (fill.side === 'buy') {
      const held = positions.get(fill.symbol);
      if (held !== undefined && st.entry !== null) {
        const oldQty = held.qty;
        const total = oldQty + qty;
        if (total > 0n) st.entry = (st.entry * Number(oldQty) + price * Number(qty)) / Number(total);
      } else {
        st.entry = price;
      }
      if (st.kind === null) {
        // The sleeve is inferred from the size of the buy relative to equity:
        // ignition legs are ~22.5% of equity, dip buys ~4%.
        const notional = BigInt(fill.notional_quote_units);
        st.kind = notional * BPS >= 1500n * equity ? 'core' : 'dip';
        st.heldBars = 0;
        st.halfTaken = false;
      }
    }
  }
  // Fold the account in.
  cash = BigInt(batch.account.cash_quote_units);
  equity = BigInt(batch.account.equity_quote_units);
  if (equity > peakEquity) peakEquity = equity;
  positions.clear();
  for (const p of batch.account.positions) {
    positions.set(p.symbol, { qty: BigInt(p.qty), cost: BigInt(p.cost_quote_units) });
  }
  // A symbol whose position is gone has no entry tracking any more.
  for (const [symbol, st] of syms) {
    if (!positions.has(symbol)) {
      st.entry = null;
      st.kind = null;
      st.heldBars = 0;
      st.legsLeft = 0;
      st.halfTaken = false;
    } else {
      st.heldBars += 1;
    }
  }
}

async function main(): Promise<void> {
  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
  for await (const line of lines) {
    if (line.trim() === '') continue;
    const msg = JSON.parse(line) as { type: string };
    if (msg.type === 'hello') {
      hello = msg as unknown as Hello;
      quoteScale = hello.capital.quote_scale;
      cash = BigInt(hello.capital.quote_units);
      equity = cash;
      peakEquity = cash;
      for (const s of hello.symbols) {
        priceScale.set(s.symbol, s.price_scale);
        qtyScale.set(s.symbol, s.qty_scale);
        symState(s.symbol);
      }
    } else if (msg.type === 'batch') {
      const batch = msg as unknown as Batch;
      applyBatch(batch);
      const orders = decide(batch);
      process.stdout.write(`${JSON.stringify({ type: 'reply', seq: batch.seq, orders })}\n`);
    } else if (msg.type === 'done') {
      break;
    } else {
      throw new Error(`unknown message type ${msg.type}`);
    }
  }
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.stack ?? err.message : String(err));
  process.exit(1);
});
