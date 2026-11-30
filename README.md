# HL Radar

Find Hyperliquid traders who look **skilled rather than lucky**, then watch what they hold together.

HL Radar crawls Hyperliquid's public data (leaderboard, vaults, fills, orders, transfers, positions), pushes every candidate wallet through a stack of filters designed to separate real edge from survivorship and luck, and turns the survivors ("finalists") into a dashboard of consensus positions, clustered entries and big new trades.

It does not place trades.

## Quick start

Requires Node.js 18.17+ (no npm dependencies).

```bash
npm start            # http://localhost:8787
```

The focus is **stocks, stock indices (Nasdaq-100, S&P 500) and ETFs** on Hyperliquid's HIP-3 markets. On first start with an empty `data/` folder it starts the stock-trader finder automatically (same as the top bar's **Run scan**): about 12 min checking leaderboard wallets for money on the stock markets, 20 min watching live stock trades, then screening and deep-scanning what it found, within Hyperliquid's API rate limit (1200 weight/min per IP; we use 1000). Results appear in the Stocks & ETFs tab as wallets are analysed. Later runs skip wallets checked in the last 24h. The original all-asset leaderboard scan is still on the Finalists tab.

Other commands:

```bash
npm run scan -- 100                 # headless scan of the top 100 candidates, prints funnel + finalists
node server/cli.js reanalyze        # recompute all metrics from saved raw data (no network)
npm test                            # unit + synthetic end-to-end tests
```

Environment variables: `PORT` (default 8787), `HL_DATA_DIR` (default `./data`), `HL_AUTOSCAN` (`1` always scan on start, `0` never), `HL_LIVE_MS` (finalist position refresh, default 120000). Behind an HTTPS proxy on Node 22+, set `NODE_USE_ENV_PROXY=1`.

## The dashboard

Dark, hairline-ruled layout in the same visual language as the Oazy AI Research pages (Outfit / Inter / JetBrains Mono).

Three pages. Explanations sit in hover tooltips (the small ? marks and column headers).

| Page | What it shows |
|---|---|
| **Traders** (home) | A **Check a wallet** box: paste any address to download its full history and run every Traders check on it (opens the wallet view, about a minute; longer while a search runs). One list of wallets that mostly trade stocks, stock indices (Nasdaq-100, S&P 500) and ETFs and pass every check, each with a Follow button. Two search buttons (also on Settings): **Check leaderboard** checks every sizeable, profitable leaderboard wallet for stock trading and analyses those that trade stocks (1-2 h); **Watch 24 hours** does that, then watches every live stock trade for 24 h and analyses each new wallet it sees (finds traders who are not on the leaderboard or trade rarely). Stop ends either. "Almost made it" and "How these were picked" (the funnel) are closed fold-outs |
| **Copy** | For the wallets you follow (saved in `data/follows.json`), stocks and ETFs only: what they hold now, their latest trades (30, or all), and the followed list. **Where they agree** switches to assets 2+ independent followed traders hold on the same side. **Live**: new fills of followed wallets are pushed from Hyperliquid's websocket (`userFills`) the moment they happen and appear at the top of the page within about a second, with the delay shown; positions re-read right after. HL streams at most 10 wallets per IP, so wallets past 10 are polled every 4 s. **Alerts on** adds a beep and a desktop notification per stock trade. **Update now** re-analyses followed wallets; positions also refresh every 2 min, even during a search |
| **Settings** | The Traders checks in plain terms: a **stock share slider** (minimum % of trading volume in stocks/indices/ETFs, coins and commodities excluded), hold range, stock trades, track record, largest drop, leverage, account size, luck check. Changes re-rank instantly. Everything else (all gates, search settings, and the older all-asset crypto radar with its own gates) is under **Advanced**. The radar and the every-wallet list are at `#radar` and `#wallets` |

Click any wallet for its full profile: realized equity curve, monthly returns, each gate with its numbers, skill-score breakdown, asset mix, stop-loss stats, funding counterparties, open positions and recent trades.

## How the filtering works

Short version: ~48k leaderboard wallets → size/volume/profit prefilter → cheap screen → deep scan → **16 hard gates** in three layers → survivors ranked by a skill score → up to 25 core + 100 extended finalists.

1. **Data & style**: enough trades, ≥ 60 days of history, still active, intraday to few-day holding period (rejects market makers and HODLers), serious volume.
2. **Your filters**: not a memecoin gambler (TradFi and majors rewarded), uses stop-losses at sane distances, optionally funded by large wallets.
3. **Skill vs luck**: **Deflated Sharpe Ratio** (Sharpe judged against what the luckiest of ~8,000 zero-skill traders would show), consistency across months plus a first-half vs second-half out-of-sample check, drawdown cap, profit not from one trade, healthy win/payoff (no "picking up pennies"), sane leverage with no liquidations, and no large hidden open losses.

Wallets that fund each other are merged into one trader, so one person with several wallets can't fake a consensus.

The full explanation, with every threshold and the formulas, is in **[docs/FILTERS.md](docs/FILTERS.md)**.

## Code map

```
server/hl.js          Hyperliquid API client: weight-based rate limiter, retries, disk cache
server/analyze.js     Pure analysis: round trips, closing events, TP/SL detection, flows, metrics
server/mtm.js         Mark-to-market replay of fills vs hourly candles (bag-holding detection)
server/prices.js      Hourly/4h candle cache per coin, shared across wallets
server/stats.js       Sharpe, Sortino, PSR, Deflated Sharpe, drawdown, normal cdf/inverse
server/assets.js      Asset-class classification (incl. HIP-3 markets like xyz:NVDA)
server/filters.js     Default config, the 16 gates, skill score, funnel
server/consensus.js   Consensus per asset, trade events, clustered-entry alerts
server/scanner.js     Orchestration: universe -> quick screen -> two-pass deep scan -> live tracking
server/index.js       HTTP server (JSON API + static dashboard)
public/               Dashboard (vanilla JS + SVG charts, no build step)
test/                 node:test suite
```

Data lives in `data/` (git-ignored): `universe.json`, `wallets/*.json` (computed analyses), `raw/*.json.gz` (raw API data for offline re-analysis), `config.json` (your threshold overrides), `prices/` (cached candles).

## Caveats

This is a research tool. Strong historical stats reduce, but never remove, the chance that a wallet was lucky, and the edge of a real winner can decay or be front-run. Copying positions also means copying them late. See "Known limits" in [docs/FILTERS.md](docs/FILTERS.md).
