#!/usr/bin/env python3
"""
Zero-Dependency Python Live Crypto Web Search Script.

Searches the live web for real-time news and market catalysts for any crypto
symbol or query by scraping Google News RSS and Bing News RSS, plus filtering
cached crypto RSS feeds, returning structured JSON with sentiment scores.

Usage:
  python scripts/web_search_crypto.py BTCUSDT
  python scripts/web_search_crypto.py "Ethereum ETF" --limit 10
"""

import argparse
import html
import json
import re
import sys
import time
import urllib.parse
import urllib.request
import xml.etree.ElementTree as ET

SYMBOL_NAMES = {
    "BTCUSDT": "Bitcoin BTC",
    "ETHUSDT": "Ethereum ETH",
    "SOLUSDT": "Solana SOL",
    "BNBUSDT": "BNB Binance Coin",
    "XRPUSDT": "XRP Ripple",
    "ADAUSDT": "Cardano ADA",
    "DOGEUSDT": "Dogecoin DOGE",
    "AVAXUSDT": "Avalanche AVAX",
    "LINKUSDT": "Chainlink LINK",
    "DOTUSDT": "Polkadot DOT",
}

BULLISH_WORDS = {
    "surge", "surges", "rally", "rallies", "bull", "bullish", "breakout", "soar",
    "gain", "gains", "high", "ath", "adoption", "etf", "inflow", "inflows",
    "upgrade", "partnership", "rebound", "jump", "buy", "record", "growth",
}

BEARISH_WORDS = {
    "crash", "drop", "drops", "plunge", "bear", "bearish", "selloff", "sell-off",
    "hack", "exploit", "lawsuit", "sec", "ban", "outflow", "slump", "fall",
    "decline", "fear", "liquidation", "dump", "warning", "loss", "down",
}

USER_AGENT = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
    "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36"
)


def strip_html(text: str) -> str:
    if not text:
        return ""
    return re.sub(r"\s+", " ", html.unescape(re.sub(r"<[^>]+>", " ", text))).strip()


def score_sentiment(title: str) -> tuple[str, int]:
    words = set(re.findall(r"[a-z0-9\-]+", title.lower()))
    score = len(words & BULLISH_WORDS) - len(words & BEARISH_WORDS)
    label = "bullish" if score > 0 else ("bearish" if score < 0 else "neutral")
    return label, score


def fetch_rss_search(url: str, engine: str, limit: int) -> list[dict]:
    req = urllib.request.Request(url, headers={"User-Agent": USER_AGENT})
    with urllib.request.urlopen(req, timeout=10) as resp:
        xml_text = resp.read().decode("utf-8", errors="replace")
    root = ET.fromstring(xml_text)
    results = []
    for item in root.findall(".//item")[:limit]:
        title = strip_html(item.findtext("title") or "")
        link = (item.findtext("link") or "").strip()
        pub_date = (item.findtext("pubDate") or "").strip()
        source_el = item.find("source")
        source = source_el.text.strip() if source_el is not None and source_el.text else engine
        if not title or not link:
            continue
        label, score = score_sentiment(title)
        results.append(
            {
                "engine": engine,
                "source": source,
                "title": title,
                "url": link,
                "publishedAt": pub_date,
                "sentiment": label,
                "sentimentScore": score,
            }
        )
    return results


def search_crypto_web(query: str, limit: int = 10) -> dict:
    expanded = SYMBOL_NAMES.get(query.upper(), query)
    q_enc = urllib.parse.quote(f"{expanded} crypto price news")
    sources = [
        ("Google News", f"https://news.google.com/rss/search?q={q_enc}&hl=en-US&gl=US&ceid=US:en"),
        ("Bing News", f"https://www.bing.com/news/search?q={q_enc}&format=rss"),
    ]
    results = []
    seen_titles = set()
    for engine, url in sources:
        try:
            for item in fetch_rss_search(url, engine, limit):
                key = item["title"].lower()[:70]
                if key not in seen_titles:
                    seen_titles.add(key)
                    results.append(item)
        except Exception as e:
            print(f"[warn] {engine} search failed: {e}", file=sys.stderr)

    results = results[:limit]
    bullish = sum(1 for r in results if r["sentiment"] == "bullish")
    bearish = sum(1 for r in results if r["sentiment"] == "bearish")
    return {
        "query": query,
        "expandedQuery": expanded,
        "fetchedAt": int(time.time() * 1000),
        "count": len(results),
        "sentimentSummary": {
            "bullish": bullish,
            "bearish": bearish,
            "neutral": len(results) - bullish - bearish,
        },
        "results": results,
    }


def main():
    parser = argparse.ArgumentParser(description="Search the live web for crypto news and sentiment")
    parser.add_argument("query", nargs="?", default="BTCUSDT", help="Symbol (e.g. BTCUSDT) or search query")
    parser.add_argument("--limit", type=int, default=10, help="Max results")
    args = parser.parse_args()

    payload = search_crypto_web(args.query, limit=args.limit)
    print(json.dumps(payload, indent=2))


if __name__ == "__main__":
    main()
