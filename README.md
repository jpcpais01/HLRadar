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

| Tab | What it shows |
|---|---|
| **Signals** | Consensus of the wallets **you follow** (☆ on any wallet row or in the wallet view; saved in `data/follows.json`). A signal is 2+ independent followed traders holding the same asset on the same side: their avg entry, how far price has moved since, each wallet's size, entry and open time, who is on the other side (contested), and whether they got in within `signals.clusterMinutes` (15) of each other. Also recent clustered entries from fills, every followed position, and the followed-wallets list. A **Consensus / Copy mode** toggle switches to a feed of every open, add, close and flip by followed wallets (filter by wallet, action, min size), with mark now, move since their fill, and whether they still hold it, plus all their open positions. **Stocks & ETFs only** (on by default) hides every non-stock trade and position in both modes. **Re-analyse & refresh followed** re-runs the full analysis for followed wallets only (those older than `signals.reanalyzeAfterHours`), through the same rate limiter as the scan, then refreshes their positions |
| **Traders** (home) | Wallets that mostly trade stocks, stock indices (Nasdaq-100, S&P 500) and ETFs on the HIP-3 dexes, with intraday to 3-week holds. **Find stock traders** samples live trades on every stock/ETF market to find them (they are mostly missing from the leaderboard), then screens and deep-scans them. Same gates as Finalists plus the stocks gate; per-wallet stocks share, stocks PnL, hold and top stocks |
| **All-asset radar** | The original all-asset radar (with its trade feed) (its own **Run all-asset leaderboard scan** button; the top bar's Run scan finds stock traders). The filter funnel (how many wallets survive each gate) and the ranked finalists, plus near misses that failed exactly one gate |
| **Wallets** | Every deep-scanned wallet and which gates it failed. Paste any address to analyse it |
| **Settings** | The methodology, and every threshold, editable. Saving re-ranks instantly from cached data |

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
