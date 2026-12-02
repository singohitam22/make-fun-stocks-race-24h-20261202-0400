// Core-and-sleeve trend bot for stocks-race-24h-20261202-0400.
//
// Trades NVDAX, QQQX, SPYX and TSLAX (tokenized US stocks / ETFs on Solana)
// on 1-minute bars, long only, $1,000 paper USDC, protocol agent-fun/bars-replay/v1.
//
// Why this shape: on the dev window the four assets grind slowly upward while
// 1-minute noise is only 1.4-9.4 bps a bar against a ~42 bps round trip, so
// fast signals (EMA 8/21 cross, RSI dips, Donchian breakouts) all lose money
// to fees in backtests, and mean reversion loses outright (1-minute returns
// are positively autocorrelated). The money is in being long the grind and
// selling strength in slices. So each asset gets a CORE slice that mostly
// rides the day, plus — only on NVDAX and TSLAX, the two assets whose
// 60-minute swings exceed ~1.5% — an actively managed SLEEVE that takes
// laddered profits and cuts losers with a trailing stop.
//
// Rules, per symbol, on each 1-minute close (fills happen at the next open):
//   - Entry: EMA(8) crosses above EMA(60) (or the trend is already up on the
//     first tradable bar). Entry buys 31.25% of equity on NVDAX / TSLAX,
//     split evenly between core and sleeve, and 18.75% on QQQX / SPYX as
//     core only: their whole-day range is under 1%, so an active round trip
//     there can barely cover its cost.
//   - Core: held to the end, except once, when the whole position is up
//     5% on cost, 80% of the core is sold (locks in the mid-day rally before
//     the late-day fade seen on the dev window).
//   - Sleeve: laddered exits — sell 55% at +2.0% on sleeve cost, 55% of
//     what is left at +2.0% again (it is already there, so this fires on the
//     next bar), then 55% of the rest at +4.0%; the remainder rides under a
//     2.5% trailing stop from the position's peak close. Full sleeve exit on
//     a 1.5% loss on sleeve cost. A sleeve that was stopped out only
//     re-enters on a fresh EMA cross-up, never on the level alone
//     (re-entering on the level churns), and only with a small 3.5% slice.
//   - Sizing never exceeds 31.25% of equity in one symbol (cap is 50%), one
//     order per symbol per reply, max slippage 1% from the close decided on.
//
// Deterministic: float64 EMA math on closes only, bigint ratio checks for
// every exit, no clock, no network, no files, no randomness. Two runs on
// the same bars produce the same orders byte for byte.
//
// Local dev-window grade (kit grade-local, --driver process):
//   net PnL +$14.719718 USDC, 26 trades, max drawdown 0.78% (see README).
//   Tuned 2026-12-02 by causal parameter sweep (harness replay validated
//   against grade-local to the cent on the v1 bot): core 18.75%, core TP
//   +5% selling 80%, sleeve ladder +2%/+2%/+4% selling 55% a rung,
//   sleeve re-entry 3.5%.

import { BPS, runBars, type Bar, type BarsState, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

const FAST_SPAN = 8;
const SLOW_SPAN = 60;
/** First bar the bot may trade on: 60 bars of history for the slow EMA. */
const START_SEQ = 62;
/** Core-only entry size, in bps of equity (18.75%); on NVDAX / TSLAX the
    entry buys CORE_BPS + SLEEVE_BPS and the fill is split evenly between
    core and sleeve, so each holds half of a 31.25% entry. */
const CORE_BPS = 1875n;
/** Sleeve top-up at entry, in bps of equity (12.5%); see CORE_BPS. */
const SLEEVE_BPS = 1250n;
/** Sleeve re-entry slice, in bps of equity (3.5%): small, so a re-entered
    sleeve that gets stopped out again costs little. */
const SLEEVE_RE_BPS = 350n;
/** Sleeve ladder: sell 55% at +2.0% on sleeve cost, 55% of the rest at
    +2.0% again, 55% of what is left at +4.0% (value/cost). */
const TP1_NUM = 102n;
const TP2_NUM = 102n;
const TP3_NUM = 104n;
const TP_DEN = 100n;
/** Core take-profit once: sell 80% of the core at +5.0% on the whole
    position. */
const CORE_TP_NUM = 105n;
const CORE_TP_DEN = 100n;
const CORE_TP_SELL_NUM = 4n;
const CORE_TP_SELL_DEN = 5n;
/** Sleeve trailing stop: 2.5% below the position's peak close. */
const TRAIL_NUM = 25n;
const TRAIL_DEN = 1000n;
/** Sleeve hard stop: -1.5% on sleeve cost. */
const STOP_NUM = 985n;
const STOP_DEN = 1000n;
/** Max slippage vs the close an order was decided on: 1%. */
const MAX_SLIPPAGE_BPS = 100;
/** Only NVDAX and TSLAX move enough per hour for an active sleeve. */
const ACTIVE_SLEEVE = new Set(['NVDAX', 'TSLAX']);

/** One EMA: starts at the first close, then moves 2 / (span + 1) per bar. */
interface Ema {
  span: number;
  value: number | null;
}

interface Series {
  fast: Ema;
  slow: Ema;
  /** fast - slow after the symbol's previous bar, once both are set. */
  prevGap: number | null;
  /** Highest close since the position opened (never reset while held). */
  peak: bigint | null;
  /** Core qty (raw units) still held, and whether its one take-profit fired. */
  coreQty: bigint;
  coreTook: boolean;
  /** Sleeve qty (raw units) and its ladder stage. Cost basis is read from
      the harness-reported account each batch, split by qty. */
  sleeveQty: bigint;
  sleeveStage: number;
}

const series = new Map<string, Series>();

function stepEma(e: Ema, close: number): void {
  if (e.value === null) {
    e.value = close;
    return;
  }
  e.value += (2 / (e.span + 1)) * (close - e.value);
}

function getSeries(symbol: string): Series {
  let s = series.get(symbol);
  if (s === undefined) {
    s = {
      fast: { span: FAST_SPAN, value: null },
      slow: { span: SLOW_SPAN, value: null },
      prevGap: null,
      peak: null,
      coreQty: 0n,
      coreTook: false,
      sleeveQty: 0n,
      sleeveStage: 0,
    };
    series.set(symbol, s);
  }
  return s;
}

/** Update a symbol's EMAs from its bar; returns whether EMA(8) just crossed above EMA(60). */
function pushBar(bar: Bar): { crossUp: boolean; up: boolean } {
  const s = getSeries(bar.symbol);
  const c = Number(bar.c);
  stepEma(s.fast, c);
  stepEma(s.slow, c);
  const gap =
    s.fast.value !== null && s.slow.value !== null ? s.fast.value - s.slow.value : null;
  const crossUp = gap !== null && s.prevGap !== null && gap > 0 && s.prevGap <= 0;
  const up = gap !== null && gap > 0;
  s.prevGap = gap;
  return { crossUp, up };
}

/** Notional (quote units) for one slice of `bps` of equity: equity share, weight room, cash left. */
function sliceNotional(state: BarsState, symbol: string, cashLeft: bigint, bps: bigint): bigint {
  const byEquity = (state.equity * bps) / BPS;
  const byWeight = state.weightRoom(symbol);
  let n = byEquity < byWeight ? byEquity : byWeight;
  if (n > cashLeft) n = cashLeft;
  return n;
}

/**
 * Bookkeeping, kept exact from the harness's own fill reports instead of
 * guessing from sent orders: every order is sent with a client_id whose
 * intent is recorded here, and the next batch's fills apply it. A rejected
 * order changes nothing, so the books can never drift from the account.
 */
type IntentKind = 'entry' | 'sleeve' | 'sellCore' | 'sellSleeve';
interface Intent {
  kind: IntentKind;
  symbol: string;
}
const intents = new Map<string, Intent>();
let orderNo = 0;

function nextId(): string {
  orderNo += 1;
  return `k${orderNo}`;
}

await runBars({
  onBatch(state, batch) {
    const fresh = new Set<string>();
    const signals = new Map<string, { crossUp: boolean; up: boolean }>();
    for (const bar of batch.bars) {
      fresh.add(bar.symbol);
      signals.set(bar.symbol, pushBar(bar));
    }

    // Apply the fills of the orders sent on the previous batch.
    for (const fill of batch.fills) {
      const intent = intents.get(fill.client_id);
      if (intent === undefined) continue;
      intents.delete(fill.client_id);
      if (fill.status !== 'filled') continue;
      const s = getSeries(fill.symbol);
      const qty = BigInt(fill.qty);
      if (intent.kind === 'entry') {
        if (ACTIVE_SLEEVE.has(fill.symbol)) {
          const core = qty / 2n;
          s.coreQty += core;
          s.sleeveQty += qty - core;
        } else {
          s.coreQty += qty;
        }
        s.sleeveStage = 0;
      } else if (intent.kind === 'sleeve') {
        s.sleeveQty += qty;
      } else if (intent.kind === 'sellCore') {
        s.coreQty = s.coreQty > qty ? s.coreQty - qty : 0n;
      } else if (intent.kind === 'sellSleeve') {
        s.sleeveQty = s.sleeveQty > qty ? s.sleeveQty - qty : 0n;
        if (s.sleeveQty === 0n) s.sleeveStage = 0;
      }
    }

    if (batch.seq < START_SEQ) return [];

    const { caps, fees } = state.hello;
    const minNotional = BigInt(fees.min_notional_quote_units);
    const orders: (SellInput | BuyInput)[] = [];
    let cashLeft = state.cash;

    for (const { symbol } of state.hello.symbols) {
      if (!fresh.has(symbol)) continue;
      if (orders.length >= caps.max_orders_per_bar) break;
      const sig = signals.get(symbol)!;
      const s = getSeries(symbol);
      const held = state.positions.get(symbol);
      const close = state.close(symbol)!;

      // --- entry: no position yet -------------------------------------------
      if (held === undefined) {
        // A fully closed position resets the books (defensive; the core is
        // never sold out, so this should not happen mid-run).
        s.coreQty = 0n;
        s.sleeveQty = 0n;
        s.sleeveStage = 0;
        s.coreTook = false;
        s.peak = null;
        if (!sig.crossUp && !(batch.seq === START_SEQ && sig.up)) continue;
        const active = ACTIVE_SLEEVE.has(symbol);
        const frac = active ? CORE_BPS + SLEEVE_BPS : CORE_BPS;
        let n = (state.equity * frac) / BPS;
        const room = state.weightRoom(symbol);
        if (n > room) n = room;
        if (n > cashLeft) n = cashLeft;
        if (n < minNotional) continue;
        const id = nextId();
        intents.set(id, { kind: 'entry', symbol });
        orders.push({ side: 'buy', client_id: id, symbol, notional_quote_units: n, max_slippage_bps: MAX_SLIPPAGE_BPS });
        cashLeft -= n;
        s.peak = close;
        continue;
      }

      // --- peak --------------------------------------------------------------
      if (s.peak === null || close > s.peak) s.peak = close;

      // --- core take-profit (once): whole position up 5% on cost -----------
      const value = state.value(symbol, held.qty);
      if (!s.coreTook && s.coreQty > 0n && held.cost > 0n && value * CORE_TP_DEN >= held.cost * CORE_TP_NUM) {
        const sellCore = (s.coreQty * CORE_TP_SELL_NUM) / CORE_TP_SELL_DEN;
        if (sellCore > 0n) {
          const id = nextId();
          intents.set(id, { kind: 'sellCore', symbol });
          orders.push({ side: 'sell', client_id: id, symbol, qty: sellCore, max_slippage_bps: MAX_SLIPPAGE_BPS });
          s.coreTook = true;
          // Skip sleeve management this bar (same as the tuned backtest).
          continue;
        }
      }

      // --- sleeve management (NVDAX / TSLAX only) ---------------------------
      if (!ACTIVE_SLEEVE.has(symbol)) continue;
      if (s.sleeveQty > 0n && held.qty > 0n) {
        // Split the harness-reported cost basis by qty: core and sleeve
        // were bought at near-identical prices, so this matches the
        // backtest's proportional cost accounting.
        const sleeveCost = (held.cost * s.sleeveQty) / held.qty;
        const sleeveValue = state.value(symbol, s.sleeveQty);
        const trailHit =
          s.peak !== null && (s.peak - close) * TRAIL_DEN >= s.peak * TRAIL_NUM;
        const stopHit = sleeveValue * STOP_DEN <= sleeveCost * STOP_NUM;
        if (trailHit || stopHit) {
          const id = nextId();
          intents.set(id, { kind: 'sellSleeve', symbol });
          orders.push({ side: 'sell', client_id: id, symbol, qty: s.sleeveQty, max_slippage_bps: MAX_SLIPPAGE_BPS });
          continue;
        }
        const tpNum =
          s.sleeveStage === 0 ? TP1_NUM : s.sleeveStage === 1 ? TP2_NUM : s.sleeveStage === 2 ? TP3_NUM : null;
        if (tpNum !== null && sleeveValue * TP_DEN >= sleeveCost * tpNum) {
          const sellQty = (s.sleeveQty * 11n) / 20n;
          if (sellQty > 0n) {
            const id = nextId();
            intents.set(id, { kind: 'sellSleeve', symbol });
            orders.push({ side: 'sell', client_id: id, symbol, qty: sellQty, max_slippage_bps: MAX_SLIPPAGE_BPS });
            s.sleeveStage += 1;
            continue;
          }
        }
      }

      // --- sleeve re-entry: only on a fresh cross-up, small slice ----------
      if (s.sleeveQty === 0n && sig.crossUp) {
        const n = sliceNotional(state, symbol, cashLeft, SLEEVE_RE_BPS);
        if (n < minNotional) continue;
        const id = nextId();
        intents.set(id, { kind: 'sleeve', symbol });
        orders.push({ side: 'buy', client_id: id, symbol, notional_quote_units: n, max_slippage_bps: MAX_SLIPPAGE_BPS });
        cashLeft -= n;
      }
    }
    return orders;
  },
});
