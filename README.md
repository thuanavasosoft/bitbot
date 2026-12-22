# bitbot

Live futures trading bot. It trades breakouts on 1-minute candles with an ATR trailing stop, runs one
instance per symbol, and is controlled and monitored through Telegram.

Its sibling project, `../backtest-dashboard`, backtests the same strategy. Settings are tuned there and copied
here as env variables. `../backtest-dashboard/CLAUDE.md` documents the strategy parameters in depth.

**Contents:** [Before you run it](#before-you-run-it) · [Quick start](#quick-start) ·
[How a trade works](#how-a-trade-works) · [Virtual closes](#virtual-closes) ·
[Reoptimization](#reoptimization) · [Restart](#restart) · [Position size](#position-size) ·
[Minority prevention](#minority-prevention) · [Configuration](#configuration) ·
[Telegram commands](#telegram-commands) · [Estimated PnL](#estimated-pnl-in-telegram-messages) ·
[Code map](#code-map) · [Keeping in sync with the dashboard](#keeping-in-sync-with-the-dashboard)

## Before you run it

- **It places real market orders** unless `IS_TESTNET=true` (Binance only).
- **Stops are not on the exchange.** Stop loss, take profit and trailing stops are checked by the running process,
  which then sends a market order. If the process is down, an open position has no stop.
- **State is in memory.** A restart loses PnL history, paper balance and every change made through Telegram. The open
  position is worked out again from the backtest, see [Restart](#restart). Until that is done it has no stop.
- **Use Binance One-way position mode.** Orders are sent without a position side.
- **Don't trade a bot symbol by hand on the same account.** A bot close uses the full live position on that symbol.
- **Close with `/close_pos`, not on the exchange.** After a manual close on the exchange, the bot records the PnL but
  that symbol does not look for new entries again (known issue). `/pause_symbol` then `/resume_symbol` restarts it.
- **Use one Telegram bot token per process.** Two processes on one token conflict (error 409).
- **Kraken is not ready for live trading.** The adapter has no live trade feed, so the bot never sees an entry.

## Quick start

Needs Node.js and a Telegram bot token.

```bash
yarn install
cp .env.example .env      # then fill it in, see Configuration
yarn start                # build, then run
```

| Command | What it does |
|---|---|
| `yarn build` | Compile to `dist/` |
| `yarn start:prod` | Run the existing build |
| `npx tsc --noEmit` | Type-check only |

There are no unit tests. `ecosystem.config.cjs` has one pm2 app per account, each pointing to a file in
`env-files/` (not in git). `autorestart` is off, so a crashed bot stays down until someone starts it.

## How a trade works

**ROM** (return on margin) is the price move from entry × leverage, in %. At 20x, a 1% price move is 20% ROM.
Every "% of margin" setting is a ROM.

Each symbol moves through these states:

```
starting ──▶ waiting for a breakout ──▶ managing the position ──┐
   ▲                                                            │
   └────────────────────────────────────────────────────────────┘
stopped: paused, removed, or a fatal problem
```

### 1. Starting

Checks that the free USDT balance covers the margin, sets leverage and isolated margin, loads the symbol's rules,
and picks the first trail multiplier.

### 2. Entry

- **Resistance** is the highest high and **support** the lowest low of the last `N` 1-minute candles.
- **Long** when the last price reaches `resistance × (1 − buffer)`. **Short** when it reaches `support × (1 + buffer)`.
- An entry filter can skip the breakout, and [minority prevention](#minority-prevention) can block it.
- After a close, the next entry waits for the next minute and fresh support and resistance.

### 3. While the position is open

| Rule | When it acts | Checked |
|---|---|---|
| Trailing stop | Price reaches the highest close since entry − multiplier × ATR (short: lowest close + the same distance), moved closer by the buffer | Every trade, plus the last two closed candles |
| Stop loss | ROM reaches −`MARGIN_STOP_LOSS` | Every trade |
| Take profit | ROM reaches `HARD_TAKE_PROFIT_PCT` | Every trade |
| Virtual trail (`/virt_tm`) | Price reaches a tighter trail that you set | Every trade |
| Trail cut | Its filters passed earlier, and price then reaches the tighter stop | Filters each minute, stop on every trade |
| Entry filter, `virtual_close` | The entry matched the filter, and profit then passes its gate | Each minute |
| Partial take profit | Wide support/resistance range and strong ROC: closes part, buys it back if ROM falls to the re-add level | Each minute |
| Scale-in | ROM is above the trigger: adds margin, once per position | Each minute |
| Reoptimization | It is due and `PREVENT_REOPT_CLOSE` is off: closes the position | On schedule |

These rules keep reading the original entry price after a scale-in or a buy-back. A scale-in can bring the
liquidation price closer than the stop loss. The stop loss then moves to 0.1% in front of the liquidation.

Liquidations and positions closed by hand on the exchange are detected, and their PnL is recorded.

## Virtual closes

This is the least obvious part of the bot.

Only the **trailing stop**, a **liquidation**, a **reoptimization close** or a close made directly on the exchange
ends a trade completely. Every other exit is a **virtual close**: stop loss, take profit, trail cut, virtual trail,
`virtual_close` filters, minority prevention and `/close_pos`.

A virtual close **does close the real position on the exchange**. The bot then keeps following the breakout as if it
were still open, and takes no new entry on that symbol until the trailing stop is hit (or a reoptimization clears it).
This stops it from re-entering the same move, and matches the backtest.

Two cases follow a breakout virtually without ever opening a real position: a `skip_virtual_open` filter and an
entry blocked by minority prevention.

The dashboard uses the same terms: its **virtual PnL** is what this bot trades. Its **natural PnL** shows what
holding to the trailing stop would have made.

## Reoptimization

Every `UPDATE_INTERVAL_MINUTES`, the bot backtests each multiplier from `TRAIL_MULTIPLIER_BOUNDS_MIN` to `MAX` on the
last `OPTIMIZATION_WINDOW_MINUTES` and uses the most profitable one. A tie goes to the smaller multiplier.

- The test covers entries, the trailing stop, liquidation and fees. It ignores stop loss, take profit, filters, trail
  cut, partial take profit and scale-in.
- `OPTIMIZATION_LOOP_START_TIME` fixes the schedule, so restarts don't shift it. Set it to match the backtest.
- `PREVENT_REOPT_CLOSE=false` (default) closes an open position first. With `true`, the position stays open with its
  old multiplier, and the new one starts with the next position.

## Restart

The bot keeps its position in memory, so after a restart it works out which position it should have. Each symbol replays
the backtest from `OPTIMIZATION_LOOP_START_TIME` to now with its own settings, then compares the result with the exchange:

| Backtest | Exchange | What the bot does |
|---|---|---|
| No position | No position | Waits for a breakout |
| Open | Same side | Manages the exchange position again |
| Open | No position | Follows it virtually, with no order, until it ends |
| Closed virtually or skipped by a filter | No position | Follows it virtually until it ends |
| Anything else | Open position | **Pauses the symbol and sends an alert.** It does not close or manage the position |

While a position is followed virtually, the symbol takes no new entry.

**After an alert, act quickly: the position has no stop.** Close it on the exchange, then send
`/resume_symbol {SYMBOL}` in the general channel. The check then runs again.

### Setup

1. For each symbol, set the same values as the backtest you follow:

   ```bash
   COMB_BOT_1_OPTIMIZATION_LOOP_START_TIME=2026-01-01T00:00:00.000Z   # start date of the backtest
   COMB_BOT_1_PREVENT_REOPT_CLOSE=true                                # true if the backtest keeps positions at reoptimization
   ```

   Without a start time there is nothing to replay: the symbol starts empty, or pauses if the exchange has a position.
   If any strategy setting differs from the backtest, the restored position can differ too.

2. Optional, for a faster first start: read old candles from the dashboard database. Use the dashboard backend's values,
   without `sslmode` or `sslrootcert` in the URL, because they override the two SSL variables.

   ```bash
   DATABASE_URL=postgresql://user:password@host:5432/backtest_dashboard
   DATABASE_SSL=require
   DATABASE_SSL_REJECT_UNAUTHORIZED=false
   ```

   `false` keeps the connection encrypted but does not check the server's certificate. A self-signed certificate needs
   it. Use `true` if the certificate comes from a public CA. The bot only reads; a read-only user is enough.

### How long it takes

An open position has **no stop until the replay is done**.

| `PREVENT_REOPT_CLOSE` | What is replayed | Time per symbol |
|---|---|---|
| `false` | Since the last reoptimization | A few seconds |
| `true` | The whole history, because a position can last through several reoptimizations | First start about 30–40 s with the database, several minutes without. Later starts about 10–20 s |

These times are from about two years of candles. Replays run one symbol at a time, so several symbols add up.
Candles and multipliers are cached in `.cache/comb-restore/`. It is safe to delete: the next start loads them again.

### Limits

- The last day of candles and any holes always come from the exchange. Without the database, or if it fails, everything
  does. The database is not used on testnet or Kraken.
- If the replay fails three times, the symbol starts empty with a warning, or pauses if the exchange has a position.
- A scale-in or partial buy-back that the backtest did while the bot was down is not repeated.
- `percent_balance` starts again from `STARTING_BALANCE`.
- Minority prevention is not in the backtest, so a restart can differ from it there.

### Check it against the dashboard

`scripts/verify-restore-parity.ts` replays a stored dashboard run and compares every trade, plus the open position at
random times. It only reads the database. Run it from `backtest-dashboard/apps/backend`:

```bash
npx tsx --tsconfig ../../../bitbot/tsconfig.json ../../../bitbot/scripts/verify-restore-parity.ts <run id> 12
```

## Position size

| `MARGIN_TRADE_MODE` | Margin per trade | Balance |
|---|---|---|
| `fixed` | Always `MARGIN` | Starts at `STARTING_BALANCE` (default 10 × `MARGIN`). Losses lower it, and profits refill it only up to the start. The symbol stops when it drops below `MARGIN`. |
| `percent_balance` | `MARGIN_PERCENT_OF_BALANCE` % of the balance (default `MARGIN ÷ STARTING_BALANCE`) | Starts at `STARTING_BALANCE` (required) and compounds with every trade |

This balance is tracked per symbol by the bot. It is not the exchange balance.

## Minority prevention

On by default (`COMBINATION_BOT_IS_PREVENT_MINORITY`). It avoids holding a few positions against the majority:

- An entry is blocked when two or more symbols are active in the opposite direction.
- After an entry, if one side has at least two positions and outnumbers the other, the smaller side is closed.

A position that was closed virtually but is still followed counts as active, unless minority prevention closed or
blocked it or a filter skipped it.

## Configuration

`.env.example` has an example with comments. Never commit real values.

### General

| Variable | Meaning |
|---|---|
| `BOT_MODE` | Must be `combination_bot` |
| `EXCHANGE_ADAPTER` | `binance` (default) or `kraken` |
| `API_KEY`, `API_SECRET` | Exchange keys |
| `IS_TESTNET`, `TESTNET_API_KEY`, `TESTNET_API_SECRET` | Binance Futures testnet |
| `TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID` | Bot token, and the chat for startup errors |
| `COMB_BOT_GENERAL_CHAT_ID` | General channel. Add more with `_1`, `_2`, … |
| `COMB_BOT_LABEL` | Name shown in messages |
| `COMBINATION_BOT_IS_PREVENT_MINORITY` | Minority prevention, default `true` |
| `BACKTEST_DASHBOARD_URL`, `_USERNAME`, `_PASSWORD` | Only for `/trigger_tools_rc` |
| `DATABASE_URL`, `DATABASE_SSL`, `DATABASE_SSL_REJECT_UNAUTHORIZED` | Optional. Dashboard Postgres, read only, for the candles used after a [restart](#restart). Same values as the dashboard backend |

### Per symbol

Prefix each one with `COMB_BOT_<n>_`. Number symbols from 1 without gaps: the bot stops looking at the first missing
`COMB_BOT_<n>_SYMBOL`.

**Required**

| Variable | Meaning |
|---|---|
| `SYMBOL`, `LEVERAGE`, `MARGIN` | Symbol, leverage, and margin in USDT |
| `MARGIN_TRADE_MODE` | `fixed` or `percent_balance` |
| `TRIGGER_BUFFER_PERCENTAGE` | Buffer on entry triggers and trailing stops. `0.1` = 0.1% |
| `N_SIGNAL_AND_ATR_LENGTH` | Candles for support and resistance (`N`) |
| `UPDATE_INTERVAL_MINUTES`, `OPTIMIZATION_WINDOW_MINUTES` | Reoptimization interval and history |
| `TRAIL_MULTIPLIER_BOUNDS_MIN`, `TRAIL_MULTIPLIER_BOUNDS_MAX`, `TRAIL_BOUND_STEP_SIZE` | Multipliers to test |
| `TELEGRAM_CHAT_ID` | This symbol's chat. Add more with `_1`, `_2`, … |

**Optional**

| Variable | Meaning |
|---|---|
| `STARTING_BALANCE`, `MARGIN_PERCENT_OF_BALANCE` | See [Position size](#position-size) |
| `TRAILING_ATR_LENGTH` | ATR length and lookback of the trailing stop. Default `N` |
| `OPTIMIZATION_LOOP_START_TIME`, `PREVENT_REOPT_CLOSE` | See [Reoptimization](#reoptimization) |
| `MARGIN_STOP_LOSS`, `HARD_TAKE_PROFIT_PCT` | Stop loss and take profit, % of margin. Empty or 0 = off |
| `BAD_ENTRY_FILTERS` | See [Entry filters](#entry-filters) |
| `PARTIAL_TP_AMOUNT_PERCENT`, `PARTIAL_TP_SR_RANGE_PERCENT`, `PARTIAL_TP_ROC_THRESHOLD`, `PARTIAL_TP_READD_ROM_PERCENT` | Partial take profit. All four are needed |
| `PARTIAL_TP_REPEAT_CYCLE` | Default `true`. `false` = one cycle per position |
| `SCALE_IN_MIN_UNREALIZED_PNL_PERCENT`, `SCALE_IN_MARGIN_PERCENT` | Scale-in trigger (ROM) and size (% of the entry margin). Both are needed |
| `TRAIL_CUT_PERCENT`, `TRAIL_CUT_MODE` | Trail cut, 0–100. `extreme` locks that % of the best profit, `multiplier` shrinks the trail by that % |
| `TRAIL_CUT_MIN_MFE_PERCENT`, `TRAIL_CUT_STALL_MINUTES`, `TRAIL_CUT_MAX_ROC_CLOSE_PCT` | Trail cut filters: best ROM so far, minutes without a new extreme, maximum ROC. At least one is needed, and all that are set must pass |

**Watch the ROC units.** `BAD_ENTRY_FILTERS` and `PARTIAL_TP_ROC_THRESHOLD` use fractions (`0.006` = 0.6%).
`TRAIL_CUT_MAX_ROC_CLOSE_PCT` and `/set_partial_tp` use percent (`0.6` = 0.6%).

### Entry filters

`BAD_ENTRY_FILTERS` is a JSON array. Each filter is matched once, at entry. If a filter sets several kinds of
condition (ROC, range, standard deviation), all of them must match.

| Field | Meaning |
|---|---|
| `action` | `skip_virtual_open`: don't open. `virtual_close`: open, then take a quick profit |
| `longHighThreshold`, `shortLowThreshold` | Matches when the breakout ROC is stronger than this |
| `longHighMinThreshold`, `shortLowMinThreshold` | Matches when the breakout ROC is weaker than this |
| `rocBetween` | `true`: matches only when ROC is between the two values |
| `minSRPct`, `maxSRPct` | Matches when the support/resistance range is **below** min or **above** max, in % |
| `stdDevMinPercent`, `stdDevMaxPercent` | Matches when the standard deviation is inside this band, in % |
| `minUnrealizedPnlPercent` | `virtual_close` only: close once ROM is above this |
| `requireConsolidation` | `virtual_close` only: also wait for price to consolidate. Default `true` |
| `mfePullbackPercent` | `virtual_close` only: after the gate passes, close when ROM falls to this % of its peak. 100 or empty = close at once |

An invalid value in the env is dropped without an error. `/set_entry_filters` checks strictly and reports every
problem, so use it to validate a list, and `/full_update` to see what is active.

## Telegram commands

The **general channel** controls every symbol. Each **symbol chat** shows and controls its own symbol. `/help` lists
the commands for the chat you are in. Changes made here are lost on restart, so also update the env.

**In both** (in the general channel, add `all` or a symbol to the last three)

| Command | What it does |
|---|---|
| `/fit_update`, `/full_update` | Short or full status |
| `/pnl_graph` | PnL chart |
| `/chat_id`, `/help` | This chat's id, and the command list |
| `/close_pos` | Close the position. The symbol keeps running (see [Virtual closes](#virtual-closes)) |
| `/virt_tm {num} [dynamic]` | Add a tighter trail with a lower multiplier. Fixed price unless `dynamic`. `0` removes it |
| `/prevent_reopt_close [off]` | Keep positions open through reoptimization |

**General channel** (`{T}` is `all` or a symbol)

| Command | What it does |
|---|---|
| `/un_pnl` | Net unrealized PnL per symbol, and the total |
| `/reopt_ls` | Time until each reoptimization |
| `/set_margin {T} fixed {usdt}` | Fixed size. Also resets the balance to 10 × that amount |
| `/set_margin {T} percent_balance {percent} {equity}` | Size as a % of the balance |
| `/set_leverage {T} {x}` | Leverage. With a real position open, the exchange is updated after it closes |
| `/set_sl {T} {percent}`, `/set_tp {T} {percent}` | Stop loss and take profit, % of margin. `0` = off |
| `/set_partial_tp {T} {amount} {sr_pct} {roc_pct} {readd_rom} [repeat\|once]` | Partial take profit, or `off` |
| `/set_entry_filters {T} {json\|off}` | Replace all entry filters. Without JSON it shows them |
| `/update_trail_cut {T} {lock\|cut} {percent} {min_mfe} {stall_minutes} {max_roc}` | Trail cut (`lock` = `extreme`). `-1` disables a filter. `{T} off` turns it off |
| `/pause_symbol {S}`, `/resume_symbol {S}` | Pause or resume. An open position is managed until it ends |
| `/add_symbol …` | Add a symbol until the next restart. `/help` shows the arguments. Other settings, such as filters and trail cut, are copied from the first symbol |
| `/remove_symbol {S}` | Remove a symbol once its position ends |
| `/trigger_tools_rc {T}` | Start a dashboard backtest with the live settings, from the bot's start until now |

`/restart` and `/restart_all` are disabled. A symbol that stopped because of an error needs a process restart.

## Estimated PnL in Telegram messages

Every estimated PnL answers one question: what would be left if the position closed at this price?

```
exit price = price moved 0.1% against the position, rounded to the tick
fees       = (entry notional + exit notional) × 0.05%
net PnL    = (exit price − average entry) × size − fees     (sign flipped for shorts)
```

Example: a $10,000 position with price still at entry shows about -$20 ($10 slippage + $10 fees).

Entry slippage needs no allowance on a real position, because the average entry is the actual fill.

### Where it is used

| Message | Figures |
|---|---|
| `/un_pnl` | Net PnL per symbol, and the total of positions still open on the exchange |
| `/fit_update` | Net PnL, net ROM, and the expected PnL at the trail |
| General status, symbol list | Net ROM |
| Chart status | Net PnL, and both net and gross ROM |
| Trail, trail cut and virtual trail stops | "expected pnl" if the stop is hit |
| End of tracking after an early close | "If held to…" (uses the closed trade's recorded fees when available) |

### Not included

- Funding.
- PnL and fees of any part of the position that was already closed.
- Slippage beyond 0.1%. It is a fixed assumption, and a fast market can cost more.

### Net figures are display only

Stop loss, take profit, entry filters, partial take-profit and scale-in do not use the net PnL or net ROM.
Keep it that way: they must match the dashboard backtest. So the net ROM in a message is lower than
the gross ROM (about 2 percentage points at 10x leverage).

PnL of closed trades comes from the actual fills, not from this estimate.

### Code

In `src/bot/combination-bot/comb-bot-instance.ts`:

- `estimateNetPnlAt(price)`: net PnL in USDT
- `netRomFromEntry(price)`: net ROM in % of margin
- `formatExpectedPnl(price)`: the "expected pnl" text at a stop
- `ADVERSE_SLIPPAGE_FRAC` (0.1%) and `DASHBOARD_FEE_RATE` (0.05%): shared with simulated fills and
  trading rules, so changing them affects more than the messages

Use these helpers for any new estimate. `calc_UnrealizedPnl` alone is gross.

## Code map

| Path | Purpose |
|---|---|
| `index.ts` | Entry point |
| `src/bot/combination-bot/combination-bot.ts` | Config loading, all symbols, Telegram commands, minority prevention |
| `…/comb-bot-instance.ts` | One symbol: state, sizing, stop levels, partial take profit, scale-in, closing |
| `…/comb-states/` | Starting, waiting for a signal, managing a position, stopped |
| `…/comb-candle-watcher.ts` | Work done each minute: chart, support/resistance, filters, partial take profit, scale-in |
| `…/comb-order-executor.ts` | Market orders, with retries and fill detection |
| `…/comb-optimization-loop.ts`, `…/comb-trail-backtest*.ts` | Reoptimization schedule and multiplier search (worker threads) |
| `…/comb-position-restore.ts`, `…/comb-backtest-replay*.ts`, `…/comb-replay-candles.ts`, `…/comb-candle-db.ts` | Position after a restart: compare with the exchange, replay, candles |
| `…/comb-bad-entry-filters.ts` | Entry filter parsing and matching |
| `…/dashboard-engine/` | Generated copy of the dashboard's backtest engine. **Don't edit** |
| `src/services/exchange-service/` | Common exchange interface, with Binance and Kraken adapters |
| `src/services/telegram.service.ts` | Message queue and command registration |

Present but not used by the running bot: copy trading (`comb-services/`, `AMQP_*`, `COMB_WS_PORT`), the database
(`db/`, `DATABASE_*`) and Grok (`GROKAI_API_KEY`).

## Keeping in sync with the dashboard

Live trading only matches a backtest if both follow the same rules. After changing the engine in
`../backtest-dashboard/apps/backend/src/backtest`:

1. Run `scripts/sync-dashboard-engine.sh`.
2. Compare `dashboard-engine/backtest/DASHBOARD_DEFAULTS.txt` with the constants in `comb-trail-backtest.ts`.
3. From `../backtest-dashboard/apps/backend`, check a fresh run:
   `npx tsx ../../../bitbot/scripts/verify-objective-parity.ts <run-id>`.
   Every reoptimization must give the same multiplier and PnL.
4. Rebuild bitbot.

This covers the multiplier search only. Live entries, exits, filters, partial take profit and scale-in are separate
code in `src/bot/combination-bot/`, so change them by hand to match the dashboard.
