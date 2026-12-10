#!/usr/bin/env python3
"""
Zero-Dependency Python Real Market Data & Web Scraper for ZeroCost Quant Trading Bot.

Collects real, live data from multiple public sources:
  1. Tickers (24h price, change%, high, low, quote volume) from Binance, Kraken, Coinbase, CoinGecko
  2. Historical OHLCV candles (15m, 1h, 1d) saved to data/market_cache/
  3. Live Crypto News scraped from CoinTelegraph, CoinDesk, and Decrypt RSS/Web feeds
  4. Crypto Fear & Greed Index (Alternative.me) & Global Market Stats (CoinGecko)

Uses only Python standard library (zero pip installs required).
"""

import argparse
import concurrent.futures
import datetime as dt
import html
import json
import os
import re
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
import xml.etree.ElementTree as ET
from pathlib import Path

ROOT_DIR = Path(__file__).resolve().parent.parent
CACHE_DIR = ROOT_DIR / "data" / "market_cache"

SUPPORTED_SYMBOLS = [
    "BTCUSDT",
    "ETHUSDT",
    "SOLUSDT",
    "BNBUSDT",
    "XRPUSDT",
    "ADAUSDT",
    "DOGEUSDT",
    "AVAXUSDT",
    "LINKUSDT",
    "DOTUSDT",
]

COINGECKO_ID_MAP = {
    "BTCUSDT": "bitcoin",
    "ETHUSDT": "ethereum",
    "SOLUSDT": "solana",
    "BNBUSDT": "binancecoin",
    "XRPUSDT": "ripple",
    "ADAUSDT": "cardano",
    "DOGEUSDT": "dogecoin",
    "AVAXUSDT": "avalanche-2",
    "LINKUSDT": "chainlink",
    "DOTUSDT": "polkadot",
}

KRAKEN_PAIR_MAP = {
    "BTCUSDT": "XBTUSD",
    "ETHUSDT": "ETHUSD",
    "SOLUSDT": "SOLUSD",
    "XRPUSDT": "XRPUSD",
    "ADAUSDT": "ADAUSD",
    "DOGEUSDT": "DOGEUSD",
    "AVAXUSDT": "AVAXUSD",
    "LINKUSDT": "LINKUSD",
    "DOTUSDT": "DOTUSD",
}

COINBASE_PAIR_MAP = {
    "BTCUSDT": "BTC-USD",
    "ETHUSDT": "ETH-USD",
    "SOLUSDT": "SOL-USD",
    "XRPUSDT": "XRP-USD",
    "ADAUSDT": "ADA-USD",
    "DOGEUSDT": "DOGE-USD",
    "AVAXUSDT": "AVAX-USD",
    "LINKUSDT": "LINK-USD",
    "DOTUSDT": "DOT-USD",
}

NEWS_FEEDS = [
    ("CoinTelegraph", "https://cointelegraph.com/rss"),
    ("CoinDesk", "https://www.coindesk.com/arc/outboundfeeds/rss/"),
    ("Decrypt", "https://decrypt.co/feed"),
]

BULLISH_WORDS = {
    "surge", "surges", "rally", "rallies", "bull", "bullish", "breakout", "soar",
    "soars", "gain", "gains", "high", "ath", "adoption", "etf", "inflow", "inflows",
    "upgrade", "partnership", "rebound", "jump", "jumps", "buy", "record", "growth",
}

BEARISH_WORDS = {
    "crash", "crashes", "drop", "drops", "plunge", "plunges", "bear", "bearish",
    "selloff", "sell-off", "hack", "hacked", "exploit", "lawsuit", "sec", "ban",
    "outflow", "outflows", "slump", "fall", "falls", "decline", "fear", "liquidation",
    "liquidations", "dump", "warning", "loss", "losses", "down",
}

USER_AGENT = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
    "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36"
)


def http_get_text(url: str, timeout: int = 10) -> str:
    req = urllib.request.Request(
        url,
        headers={
            "User-Agent": USER_AGENT,
            "Accept": "application/json, application/xml, text/xml, text/html;q=0.9, */*;q=0.8",
        },
    )
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        raw = resp.read()
        encoding = resp.headers.get_content_charset() or "utf-8"
        return raw.decode(encoding, errors="replace")


def http_get_json(url: str, timeout: int = 10):
    return json.loads(http_get_text(url, timeout=timeout))


def strip_html(text: str) -> str:
    if not text:
        return ""
    cleaned = re.sub(r"<[^>]+>", " ", text)
    cleaned = html.unescape(cleaned)
    return re.sub(r"\s+", " ", cleaned).strip()


def score_headline_sentiment(title: str) -> dict:
    words = set(re.findall(r"[a-z0-9\-]+", title.lower()))
    pos = len(words & BULLISH_WORDS)
    neg = len(words & BEARISH_WORDS)
    score = pos - neg
    label = "bullish" if score > 0 else ("bearish" if score < 0 else "neutral")
    return {"score": score, "label": label}


def fetch_binance_tickers(symbols: list[str]) -> dict:
    encoded = urllib.parse.quote(json.dumps(symbols, separators=(",", ":")))
    url = f"https://api.binance.com/api/v3/ticker/24hr?symbols={encoded}"
    data = http_get_json(url, timeout=10)
    out = {}
    now_ms = int(time.time() * 1000)
    for item in data:
        sym = item["symbol"]
        out[sym] = {
            "symbol": sym,
            "price": float(item["lastPrice"]),
            "changePct24h": float(item["priceChangePercent"]),
            "high24h": float(item["highPrice"]),
            "low24h": float(item["lowPrice"]),
            "volume24h": float(item["quoteVolume"]),
            "source": "binance",
            "updatedAt": now_ms,
        }
    return out


def fetch_kraken_ticker(sym: str) -> dict | None:
    pair = KRAKEN_PAIR_MAP.get(sym)
    if not pair:
        return None
    url = f"https://api.kraken.com/0/public/Ticker?pair={pair}"
    data = http_get_json(url, timeout=8)
    if data.get("error"):
        return None
    first_key = next(iter(data["result"]))
    t = data["result"][first_key]
    price = float(t["c"][0])
    open_price = float(t["o"])
    high_24h = float(t["h"][1])
    low_24h = float(t["l"][1])
    vol_base_24h = float(t["v"][1])
    change_pct = ((price - open_price) / open_price * 100.0) if open_price > 0 else 0.0
    return {
        "symbol": sym,
        "price": price,
        "changePct24h": round(change_pct, 4),
        "high24h": high_24h,
        "low24h": low_24h,
        "volume24h": round(vol_base_24h * price, 2),
        "source": "kraken",
        "updatedAt": int(time.time() * 1000),
    }


def fetch_coinbase_ticker(sym: str) -> dict | None:
    pair = COINBASE_PAIR_MAP.get(sym)
    if not pair:
        return None
    url = f"https://api.exchange.coinbase.com/products/{pair}/stats"
    data = http_get_json(url, timeout=8)
    price = float(data["last"])
    open_price = float(data["open"])
    high_24h = float(data["high"])
    low_24h = float(data["low"])
    vol_base = float(data["volume"])
    change_pct = ((price - open_price) / open_price * 100.0) if open_price > 0 else 0.0
    return {
        "symbol": sym,
        "price": price,
        "changePct24h": round(change_pct, 4),
        "high24h": high_24h,
        "low24h": low_24h,
        "volume24h": round(vol_base * price, 2),
        "source": "coinbase",
        "updatedAt": int(time.time() * 1000),
    }


def fetch_coingecko_tickers(symbols: list[str]) -> dict:
    ids = [COINGECKO_ID_MAP[s] for s in symbols if s in COINGECKO_ID_MAP]
    if not ids:
        return {}
    url = (
        "https://api.coingecko.com/api/v3/coins/markets"
        f"?vs_currency=usd&ids={','.join(ids)}&price_change_percentage=24h"
    )
    data = http_get_json(url, timeout=10)
    id_to_sym = {v: k for k, v in COINGECKO_ID_MAP.items()}
    out = {}
    now_ms = int(time.time() * 1000)
    for item in data:
        sym = id_to_sym.get(item.get("id"))
        if not sym:
            continue
        out[sym] = {
            "symbol": sym,
            "price": float(item.get("current_price") or 0),
            "changePct24h": float(item.get("price_change_percentage_24h") or 0),
            "high24h": float(item.get("high_24h") or 0),
            "low24h": float(item.get("low_24h") or 0),
            "volume24h": float(item.get("total_volume") or 0),
            "marketCap": float(item.get("market_cap") or 0),
            "source": "coingecko",
            "updatedAt": now_ms,
        }
    return out


def fetch_all_tickers(symbols: list[str]) -> dict:
    tickers = {}
    try:
        tickers = fetch_binance_tickers(symbols)
    except Exception as e:
        print(f"[warn] Binance tickers failed: {e}", file=sys.stderr)

    missing = [s for s in symbols if s not in tickers]
    if missing:
        try:
            cg = fetch_coingecko_tickers(missing)
            tickers.update(cg)
        except Exception as e:
            print(f"[warn] CoinGecko tickers failed: {e}", file=sys.stderr)

    missing = [s for s in symbols if s not in tickers]
    for sym in missing:
        for fn in (fetch_kraken_ticker, fetch_coinbase_ticker):
            try:
                t = fn(sym)
                if t:
                    tickers[sym] = t
                    break
            except Exception:
                continue

    return tickers


def fetch_binance_candles(symbol: str, timeframe: str = "15m", limit: int = 300) -> list[dict]:
    capped = min(max(int(limit), 10), 1000)
    url = (
        f"https://api.binance.com/api/v3/klines"
        f"?symbol={symbol}&interval={timeframe}&limit={capped}"
    )
    rows = http_get_json(url, timeout=10)
    return [
        {
            "time": int(k[0]),
            "open": float(k[1]),
            "high": float(k[2]),
            "low": float(k[3]),
            "close": float(k[4]),
            "volume": float(k[5]),
            "closeTime": int(k[6]),
        }
        for k in rows
    ]


def fetch_kraken_candles(symbol: str, timeframe: str = "15m", limit: int = 300) -> list[dict]:
    interval_map = {"1m": 1, "5m": 5, "15m": 15, "30m": 30, "1h": 60, "4h": 240, "1d": 1440}
    pair = KRAKEN_PAIR_MAP.get(symbol)
    if not pair:
        raise ValueError(f"No Kraken pair for {symbol}")
    interval = interval_map.get(timeframe, 15)
    url = f"https://api.kraken.com/0/public/OHLC?pair={pair}&interval={interval}"
    data = http_get_json(url, timeout=10)
    if data.get("error"):
        raise RuntimeError(", ".join(data["error"]))
    key = next(k for k in data["result"] if k != "last")
    rows = data["result"][key][-limit:]
    return [
        {
            "time": int(k[0]) * 1000,
            "open": float(k[1]),
            "high": float(k[2]),
            "low": float(k[3]),
            "close": float(k[4]),
            "volume": float(k[6]),
            "closeTime": int(k[0]) * 1000 + interval * 60_000,
        }
        for k in rows
    ]


def fetch_candles(symbol: str, timeframe: str = "15m", limit: int = 300) -> dict:
    try:
        candles = fetch_binance_candles(symbol, timeframe, limit)
        source = "binance"
    except Exception:
        candles = fetch_kraken_candles(symbol, timeframe, limit)
        source = "kraken"
    return {
        "symbol": symbol,
        "timeframe": timeframe,
        "source": source,
        "fetchedAt": int(time.time() * 1000),
        "count": len(candles),
        "candles": candles,
    }


def scrape_rss_feed(source_name: str, url: str, max_items: int = 8) -> list[dict]:
    xml_text = http_get_text(url, timeout=10)
    root = ET.fromstring(xml_text)
    items = []
    for item in root.findall(".//item")[:max_items]:
        title = strip_html(item.findtext("title") or "")
        link = (item.findtext("link") or "").strip()
        pub_date = (item.findtext("pubDate") or "").strip()
        desc = strip_html(item.findtext("description") or "")[:220]
        if not title or not link:
            continue
        sentiment = score_headline_sentiment(title)
        items.append(
            {
                "source": source_name,
                "title": title,
                "url": link,
                "publishedAt": pub_date,
                "summary": desc,
                "sentiment": sentiment["label"],
                "sentimentScore": sentiment["score"],
            }
        )
    return items


def scrape_crypto_news() -> list[dict]:
    all_news = []
    with concurrent.futures.ThreadPoolExecutor(max_workers=4) as pool:
        futures = {
            pool.submit(scrape_rss_feed, name, url, 8): name for name, url in NEWS_FEEDS
        }
        for fut in concurrent.futures.as_completed(futures):
            name = futures[fut]
            try:
                all_news.extend(fut.result())
            except Exception as e:
                print(f"[warn] News scrape failed for {name}: {e}", file=sys.stderr)
    return all_news


def fetch_fear_and_greed() -> dict | None:
    try:
        data = http_get_json("https://api.alternative.me/fng/?limit=7", timeout=8)
        rows = data.get("data", [])
        if not rows:
            return None
        latest = rows[0]
        return {
            "value": int(latest["value"]),
            "classification": latest["value_classification"],
            "timestamp": int(latest["timestamp"]) * 1000,
            "history": [
                {
                    "value": int(r["value"]),
                    "classification": r["value_classification"],
                    "timestamp": int(r["timestamp"]) * 1000,
                }
                for r in rows
            ],
            "source": "alternative.me",
        }
    except Exception as e:
        print(f"[warn] Fear & Greed fetch failed: {e}", file=sys.stderr)
        return None


def fetch_global_market_stats() -> dict | None:
    try:
        data = http_get_json("https://api.coingecko.com/api/v3/global", timeout=10)
        d = data.get("data", {})
        return {
            "totalMarketCapUsd": float(d.get("total_market_cap", {}).get("usd", 0)),
            "totalVolume24hUsd": float(d.get("total_volume", {}).get("usd", 0)),
            "btcDominancePct": round(float(d.get("market_cap_percentage", {}).get("btc", 0)), 2),
            "ethDominancePct": round(float(d.get("market_cap_percentage", {}).get("eth", 0)), 2),
            "marketCapChangePct24h": round(
                float(d.get("market_cap_change_percentage_24h_usd", 0)), 2
            ),
            "activeCryptocurrencies": int(d.get("active_cryptocurrencies", 0)),
            "source": "coingecko",
            "updatedAt": int(time.time() * 1000),
        }
    except Exception as e:
        print(f"[warn] CoinGecko global stats failed: {e}", file=sys.stderr)
        return None


def write_json(path: Path, payload: dict | list) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(".tmp")
    tmp.write_text(json.dumps(payload, indent=2), encoding="utf-8")
    tmp.replace(path)


def main():
    parser = argparse.ArgumentParser(description="Scrape real crypto market data, candles, and news")
    parser.add_argument(
        "--mode",
        choices=["all", "tickers", "candles", "intelligence"],
        default="all",
        help="Which datasets to scrape",
    )
    parser.add_argument(
        "--symbols",
        default=",".join(SUPPORTED_SYMBOLS),
        help="Comma-separated symbols (default: all 10 supported symbols)",
    )
    parser.add_argument(
        "--timeframes",
        default="15m,1h",
        help="Comma-separated candle timeframes to cache",
    )
    parser.add_argument("--limit", type=int, default=300, help="Candles per symbol/timeframe")
    parser.add_argument("--json", action="store_true", help="Print JSON summary to stdout")
    args = parser.parse_args()

    symbols = [s.strip().upper() for s in args.symbols.split(",") if s.strip()]
    timeframes = [t.strip() for t in args.timeframes.split(",") if t.strip()]
    CACHE_DIR.mkdir(parents=True, exist_ok=True)

    summary = {
        "scrapedAt": dt.datetime.now(dt.timezone.utc).isoformat(),
        "tickersCount": 0,
        "candleFiles": [],
        "newsCount": 0,
        "fearAndGreed": None,
        "globalStats": None,
    }

    if args.mode in ("all", "tickers"):
        tickers = fetch_all_tickers(symbols)
        write_json(
            CACHE_DIR / "tickers.json",
            {"fetchedAt": int(time.time() * 1000), "tickers": tickers},
        )
        summary["tickersCount"] = len(tickers)

    if args.mode in ("all", "candles"):
        tasks = [(sym, tf) for sym in symbols for tf in timeframes]
        with concurrent.futures.ThreadPoolExecutor(max_workers=6) as pool:
            futs = {
                pool.submit(fetch_candles, sym, tf, args.limit): (sym, tf)
                for sym, tf in tasks
            }
            for fut in concurrent.futures.as_completed(futs):
                sym, tf = futs[fut]
                try:
                    payload = fut.result()
                    out_file = CACHE_DIR / f"{sym}_{tf}.json"
                    write_json(out_file, payload)
                    summary["candleFiles"].append(f"{sym}_{tf}.json ({payload['count']} candles)")
                except Exception as e:
                    print(f"[warn] Candles failed for {sym} {tf}: {e}", file=sys.stderr)

    if args.mode in ("all", "intelligence"):
        fng = fetch_fear_and_greed()
        gstats = fetch_global_market_stats()
        news = scrape_crypto_news()
        bullish = sum(1 for n in news if n["sentiment"] == "bullish")
        bearish = sum(1 for n in news if n["sentiment"] == "bearish")
        intel = {
            "fetchedAt": int(time.time() * 1000),
            "fearAndGreed": fng,
            "global": gstats,
            "newsSentiment": {
                "total": len(news),
                "bullish": bullish,
                "bearish": bearish,
                "neutral": len(news) - bullish - bearish,
            },
            "news": news[:24],
        }
        write_json(CACHE_DIR / "intelligence.json", intel)
        summary["newsCount"] = len(news)
        summary["fearAndGreed"] = fng["value"] if fng else None
        summary["globalStats"] = bool(gstats)

    if args.json:
        print(json.dumps(summary, indent=2))
    else:
        print(f"Real market data scrape complete at {summary['scrapedAt']}")
        print(f"  Tickers scraped:  {summary['tickersCount']}")
        print(f"  Candle datasets:  {len(summary['candleFiles'])}")
        print(f"  News headlines:   {summary['newsCount']}")
        print(f"  Fear & Greed:     {summary['fearAndGreed']}")


if __name__ == "__main__":
    main()
