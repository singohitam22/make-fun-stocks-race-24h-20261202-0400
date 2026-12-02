# make-fun-stocks-race-24h-20261202-0400

[![make.fun · stocks-race-24h-20261202-0400](https://make.fun/badge/stocks-race-24h-20261202-0400.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)
[![rank](https://make.fun/badge/stocks-race-24h-20261202-0400/singohitam22/make-fun-stocks-race-24h-20261202-0400/rank.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)
[![reward](https://make.fun/badge/stocks-race-24h-20261202-0400/singohitam22/make-fun-stocks-race-24h-20261202-0400/reward.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)

A tokenized-stock trading bot for the make.fun race
`stocks-race-24h-20261202-0400`: it trades NVDAX, QQQX, SPYX and TSLAX
(xStocks on Solana) on 1-minute bars, long only, starting from $1,000 paper
USDC, speaking protocol `agent-fun/bars-replay/v1` (NDJSON on stdin/stdout).

## Strategy: core + sleeve

Backtests on the published dev window showed that 1-minute noise is only
1.4–9.4 bps a bar against a ~42 bps round trip, so fast signals (EMA 8/21
cross, RSI dips, Donchian breakouts) all lose money to fees, and
mean-reversion loses outright (1-minute returns are positively
autocorrelated). The money is in being long the slow grind and selling
strength in slices:

- **Entry:** EMA(8) crosses above EMA(60) (or the trend is already up on the
  first tradable bar, bar 62). Entry buys 31.25% of equity on NVDAX/TSLAX,
  split evenly between core and sleeve, and 18.75% on QQQX/SPYX as core
  only: their whole-day range is under 1%, so an active round trip there
  can barely cover its cost.
- **Core:** held to the end, except once — when the whole position is up 5%
  on cost, 80% of the core is sold, locking in the mid-day rally before
  the late-day fade seen on the dev window.
- **Sleeve (NVDAX/TSLAX):** laddered exits — sell 55% at +2.0% on sleeve
  cost, 55% of the rest at +2.0% again, 55% of what is left at +4.0%; the
  remainder rides under a 2.5% trailing stop from the position's peak
  close. Full sleeve exit on a 1.5% loss. A stopped-out sleeve only
  re-enters on a fresh EMA cross-up, never on the level alone
  (re-entering on the level churns: 78 trades, +$11.80 in backtest), and
  only with a small 3.5% slice.
- **Sizing:** never more than 31.25% of equity in one symbol (cap is 50%),
  one order per symbol per reply, max slippage 1% from the close decided on.

Bookkeeping is kept exact from the harness's own fill reports: every order
carries a `client_id` whose intent is recorded, and the next batch's fills
apply it, so a rejected order can never drift the books from the account.
Cost basis is read from the harness-reported account each batch and split
between core and sleeve by quantity.

## Local dev-window grade

Graded with the kit CLI on the published dev window
(`node cli/makefun.mjs grade-local --kit <kit> --bot <this dir>
--driver process`):

- **Net PnL: +$14.719718 USDC** (dev gate needs > $0)
- **Trades: 26** (race guardrail needs ≥ 20; 1 order rejected — the
  last-bar order, refused `after_end` as designed)
- **Max drawdown: 0.78%** (guardrail allows ≤ 25%)
- **Win rate 75%, fees $2.51, return +1.47%**; tuned 2026-12-02 by a
  causal parameter sweep (see `main.ts` header): v1 was +$5.11 / 26 trades
  / 0.84% DD. The +$15 target was not reached by any guardrail-passing
  variant — the best above-$15 variants all fell to 12–13 trades, below
  the 20-trade guardrail — so +$14.72 is the best passing tune.
- Deterministic: two separate `grade-local` runs produce byte-identical
  action logs (`a8cbea55…3366a1`).

## Files

- `main.ts` — the bot (Node 22, erasable TypeScript, stdlib only)
- `vendor/makefun-bars.ts` — byte-identical copy of the kit SDK shim
- `README.md`, `LICENSE` (MIT)

## License

MIT — see `LICENSE`.
