# HL Radar

Find Hyperliquid traders who trade **stocks, stock indices and ETFs** and look **skilled rather than lucky**, follow them, and see their trades live.

HL Radar finds stock traders on Hyperliquid's HIP-3 markets (leaderboard sweep plus live trades), pushes every candidate wallet through a stack of filters designed to separate real edge from survivorship and luck, and shows the trades and positions of the wallets you follow as they happen.

It does not place trades.

## Quick start

Requires Node.js 18.17+ (no npm dependencies).

```bash
npm start            # http://localhost:8787
```

On first start with an empty `data/` folder it runs **Check leaderboard** automatically: it checks leaderboard wallets for money on the stock markets, then screens and deep-scans the ones it found, within Hyperliquid's API rate limit (1200 weight/min per IP; we use 1000). Results appear on Traders as wallets are analysed. Later runs skip wallets checked recently.

`npm test` runs the unit and synthetic end-to-end tests.

Environment variables: `PORT` (default 8787), `HL_DATA_DIR` (default `./data`), `HL_AUTOSCAN` (`1` always scan on start, `0` never), `HL_LIVE_MS` (position refresh of followed wallets and finalists, default 120000). Behind an HTTPS proxy on Node 22+, set `NODE_USE_ENV_PROXY=1`.

## The dashboard

Dark, hairline-ruled layout in the same visual language as the Oazy AI Research pages (Outfit / Inter / JetBrains Mono).

Three pages. Explanations sit in hover tooltips (the small ? marks and column headers).

| Page | What it shows |
|---|---|
| **Traders** (home) | Only wallets that pass every check are listed; the looser "extended" tier (misses a check but passes a softer version of it) shows under Almost made it. A **Check a wallet** box: paste any address to download its full history and run every Traders check on it (opens the wallet view, about a minute; longer while a search runs). One list of wallets that mostly trade stocks, stock indices (Nasdaq-100, S&P 500) and ETFs and pass every check, each with a Follow button. Two search buttons (also on Settings): **Check leaderboard** checks every sizeable, profitable leaderboard wallet for stock trading and analyses those that trade stocks (1-2 h); **Watch 24 hours** does that, then watches every live stock trade for 24 h and analyses each new wallet it sees (finds traders who are not on the leaderboard or trade rarely). Stop ends either. "Almost made it" and "How these were picked" (the funnel) are closed fold-outs |
| **Copy** | "What to copy", for the wallets you follow (saved in `data/follows.json`), stocks and ETFs only. **Open now**: every position they hold, newest first, with entry, price now, P&L %, % of their wallet and size (positions under $100 or 0.5% of the wallet are hidden as leftovers). **Latest moves**: every trade in plain words (Opened, Added to, Trimmed, Closed, Flipped to), with separate fills of one trade (same wallet, asset, side and action within 15 min of each other) joined into one row marked ×N; latest 30 or all. Then the followed list. **Live**: new fills of followed wallets are pushed from Hyperliquid's websocket (`userFills`) the moment they happen and appear at the top of the page within about a second, with the delay shown; positions re-read right after. HL streams at most 10 wallets per IP, so wallets past 10 are polled every 4 s. **Alerts on** adds a beep and a desktop notification per stock trade. **Update now** re-reads followed wallets' positions (seconds) and re-analyses those last analysed over a day ago; positions also refresh every 2 min, even during a search |
| **Settings** | The Traders checks in plain terms: a **stock share slider** (minimum % of trading volume in stocks/indices/ETFs, coins and commodities excluded), hold range, stock trades, track record, largest drop, leverage, account size, luck check. Changes re-rank instantly. Everything else (all gates and the search settings) is under **Advanced**, plus **Unfollow all**, **Delete all data** (wipes every found and analysed wallet, the search pool and all caches; keeps followed wallets with their analyses, settings and the AWS key) and **Import from Hyperliquid's archive** (below) |

### Import from Hyperliquid's archive

Hyperliquid publishes every fill on S3 (`s3://hl-mainnet-node-data/node_fills_by_block/hourly/YYYYMMDD/H.lz4`, requester pays). The app lists each day folder, or asks for each hour's file directly if the key may not list. On Settings, paste an AWS access key (read-only S3 is enough), pick the days, press **Estimate** (lists the files: size and price, costs a fraction of a cent) and then **Download and check**. The app downloads each hour, keeps only the wallets that traded a stock market, adds them to the search pool and checks each one like any other search. About 0.9 GB per day of fills, so a week is about 6 GB: about $0.70 at AWS's $0.114/GB out of Tokyo, and free within the 100 GB/month AWS gives every account. The check then runs through every archive wallet, biggest stock traders first, with one running count at the top (checked, out at the quick check, deep-checked, passed). It takes many hours for tens of thousands of wallets at Hyperliquid's rate limit. If the app restarts, it picks up where it stopped without downloading again; after Stop, **Continue checking** on the import card does the same. The key is stored only in `data/aws.json`. Step-by-step for Windows: [docs/AWS_IMPORT.md](docs/AWS_IMPORT.md).

Click any wallet for its full profile: realized equity curve, monthly returns, each gate with its numbers, skill-score breakdown, asset mix, stop-loss stats, funding counterparties, open positions and recent trades.

## How the filtering works

Short version: stock traders found on the leaderboard and in live trades → size/profit/turnover prefilter → cheap screen → deep scan → **hard gates** in three layers (including the stocks gate) → survivors ranked by a skill score → up to 25 core + 100 extended finalists.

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
server/stream.js      Live fills of followed wallets (HL websocket -> SSE)
server/aws.js         Minimal S3 client (Signature V4, requester pays)
server/lz4.js         LZ4 frame decoder for the S3 archive
server/s3import.js    Stock traders from Hyperliquid's fill archive
server/index.js       HTTP server (JSON API + static dashboard)
public/               Dashboard (vanilla JS + SVG charts, no build step)
test/                 node:test suite
```

Data lives in `data/` (git-ignored): `universe.json`, `wallets/*.json` (computed analyses), `raw/*.json.gz` (raw API data for offline re-analysis), `config.json` (your threshold overrides), `prices/` (cached candles).

## Caveats

This is a research tool. Strong historical stats reduce, but never remove, the chance that a wallet was lucky, and the edge of a real winner can decay or be front-run. Copying positions also means copying them late. See "Known limits" in [docs/FILTERS.md](docs/FILTERS.md).
