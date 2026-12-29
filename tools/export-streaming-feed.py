#!/usr/bin/env python3
"""Build the streaming-catalog feed: TMDB catalogs + IMDb ratings.

None of the major streaming services expose a public full-catalog API, so
availability comes from TMDB's watch-provider data (provided by JustWatch;
attribution required), which also supplies poster, overview, genres and
the IMDb id. IMDb rating + vote count come from IMDb's official
non-commercial dataset (title.ratings.tsv.gz, refreshed daily) — no
scraping of either site.

Licensing notes that shape the defaults:
- TMDB API: free for non-commercial use with attribution; cache <= 6 months.
- IMDb datasets: personal, non-commercial use only; the data must not be
  republished as a public movie database. The generated feed is therefore
  gitignored — serve it privately, or get Steve's explicit call before
  publishing it.

Pipeline (stdlib only, resumable):
  1. Resolve the requested services to TMDB provider ids by name.
  2. Discover every movie/TV title per provider (US, subscription
     "flatrate" by default). TMDB caps discover at 500 pages / 10,000
     results per query, so oversized catalogs (Prime Video) are split
     recursively by release-date range.
  3. Fetch per-title details (external ids + watch providers) with a
     disk cache, so re-runs only fetch new titles; this also gives the
     full service list per title for deduplication.
  4. Join IMDb ratings, sort by rating desc / votes desc, write
     feed JSON (optionally gzipped).

Usage:
  TMDB_API_KEY=... tools/export-streaming-feed.py \
      --out components/streaming-catalog-table/feed.json.gz
  TMDB_API_KEY=... tools/export-streaming-feed.py --limit 50 --out /tmp/f.json
"""

import argparse
import csv
import gzip
import http.client
import io
import json
import os
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone
from pathlib import Path

TMDB_BASE = "https://api.themoviedb.org/3"
IMDB_RATINGS_URL = "https://datasets.imdbws.com/title.ratings.tsv.gz"
POSTER_BASE = "https://image.tmdb.org/t/p"

# Display name -> TMDB provider names (tiers/variants fold into one service).
# Verified against the live US provider list 2026-12-28: there is no
# "Apple TV Plus" or plain "Paramount Plus" provider; ad tiers are
# separate providers (Netflix Standard with Ads, Prime Video with Ads).
SERVICE_PROVIDERS = {
    "Netflix": ["Netflix", "Netflix Standard with Ads"],
    "Prime Video": ["Amazon Prime Video", "Amazon Prime Video with Ads",
                    "Amazon Prime Video Free with Ads"],
    "Hulu": ["Hulu"],
    "Disney+": ["Disney Plus"],
    "Max": ["HBO Max"],
    "Apple TV+": ["Apple TV"],
    "Paramount+": ["Paramount Plus Essential", "Paramount Plus Premium"],
    "Peacock": ["Peacock Premium", "Peacock Premium Plus"],
}
DEFAULT_SERVICES = list(SERVICE_PROVIDERS)
DISPLAY_NAMES = {
    provider: display
    for display, providers in SERVICE_PROVIDERS.items()
    for provider in providers
}

DISCOVER_PAGE_CAP = 500
DISCOVER_RESULT_CAP = 9500  # stay safely under the 10,000-result window


class TmdbClient:
    """Minimal TMDB v3 client: bearer token or api_key, retry with backoff."""

    def __init__(self, api_key, opener=None, sleep=time.sleep, max_retries=5):
        self.api_key = api_key
        self.opener = opener or urllib.request.urlopen
        self.sleep = sleep
        self.max_retries = max_retries
        self.request_count = 0

    def get(self, path, params=None):
        params = dict(params or {})
        # A long JWT-looking credential is a v4 read access token (Bearer);
        # a 32-char hex string is a v3 api_key query parameter.
        headers = {"accept": "application/json"}
        if len(self.api_key) > 64:
            headers["Authorization"] = f"Bearer {self.api_key}"
        else:
            params["api_key"] = self.api_key
        url = f"{TMDB_BASE}{path}?{urllib.parse.urlencode(params)}"
        for attempt in range(self.max_retries + 1):
            self.request_count += 1
            try:
                req = urllib.request.Request(url, headers=headers)
                with self.opener(req, timeout=30) as resp:
                    return json.loads(resp.read().decode("utf-8"))
            except urllib.error.HTTPError as err:
                if err.code not in (429, 500, 502, 503, 504) or attempt == self.max_retries:
                    raise
                retry_after = err.headers.get("Retry-After") if err.headers else None
                delay = float(retry_after) if retry_after else 2 ** attempt
                self.sleep(min(delay, 60))
            except (urllib.error.URLError, TimeoutError, OSError,
                    http.client.HTTPException):
                if attempt == self.max_retries:
                    raise
                self.sleep(min(2 ** attempt, 60))


def resolve_providers(client, service_names, region):
    """Map requested service names to TMDB provider ids (movie + TV lists)."""
    by_name = {}
    for media_type in ("movie", "tv"):
        data = client.get(
            f"/watch/providers/{media_type}",
            {"language": "en-US", "watch_region": region},
        )
        for provider in data.get("results", []):
            by_name.setdefault(provider["provider_name"], provider["provider_id"])
    resolved, missing = {}, []
    for name in service_names:
        # A display name expands to its tier/variant providers; a raw
        # TMDB provider name resolves to itself. A missing variant is
        # only fatal if the service resolves to nothing at all.
        found = [provider for provider in SERVICE_PROVIDERS.get(name, [name])
                 if provider in by_name]
        if not found:
            missing.append(name)
        for provider in found:
            resolved[provider] = by_name[provider]
    if missing:
        available = ", ".join(sorted(by_name))
        raise SystemExit(
            f"Unknown TMDB provider(s) for region {region}: {missing}\n"
            f"Available: {available}"
        )
    return resolved


def discover_provider_titles(client, media_type, provider_id, region,
                             monetization, date_from="1900-01-01",
                             date_to="2035-12-31", limit=None):
    """All discover results for one provider, splitting by date if needed.

    Returns {tmdb_id: discover_result}. Splitting is recursive: any query
    reporting more than DISCOVER_RESULT_CAP results is halved by release
    date until each slice fits TMDB's 500-page window.
    """
    date_field = "primary_release_date" if media_type == "movie" else "first_air_date"
    params = {
        "language": "en-US",
        "watch_region": region,
        "with_watch_providers": provider_id,
        "with_watch_monetization_types": monetization,
        "sort_by": "popularity.desc",
        "include_adult": "false",
        f"{date_field}.gte": date_from,
        f"{date_field}.lte": date_to,
        "page": 1,
    }
    first = client.get(f"/discover/{media_type}", params)
    total = first.get("total_results", 0)
    if total > DISCOVER_RESULT_CAP and date_from < date_to:
        mid_year = (int(date_from[:4]) + int(date_to[:4])) // 2
        if mid_year <= int(date_from[:4]):
            raise RuntimeError(
                f"Discover slice {date_from}..{date_to} still has {total} "
                "results; cannot split further by year."
            )
        merged = {}
        for lo, hi in ((date_from, f"{mid_year}-12-31"),
                       (f"{mid_year + 1}-01-01", date_to)):
            merged.update(discover_provider_titles(
                client, media_type, provider_id, region, monetization,
                lo, hi, limit))
            if limit and len(merged) >= limit:
                break
        return merged

    results = {r["id"]: r for r in first.get("results", [])}
    total_pages = min(first.get("total_pages", 1), DISCOVER_PAGE_CAP)
    for page in range(2, total_pages + 1):
        if limit and len(results) >= limit:
            break
        data = client.get(f"/discover/{media_type}", {**params, "page": page})
        for r in data.get("results", []):
            results[r["id"]] = r
    return results


class DetailCache:
    """Append-only JSONL cache of per-title TMDB details, keyed media:id."""

    def __init__(self, path):
        self.path = Path(path) if path else None
        self.entries = {}
        if self.path and self.path.exists():
            with self.path.open(encoding="utf-8") as fh:
                for line in fh:
                    line = line.strip()
                    if not line:
                        continue
                    entry = json.loads(line)
                    self.entries[entry["key"]] = entry["detail"]
        self._fh = None

    def get(self, key):
        return self.entries.get(key)

    def put(self, key, detail):
        self.entries[key] = detail
        if self.path:
            if self._fh is None:
                self.path.parent.mkdir(parents=True, exist_ok=True)
                self._fh = self.path.open("a", encoding="utf-8")
            self._fh.write(json.dumps({"key": key, "detail": detail}) + "\n")
            self._fh.flush()

    def close(self):
        if self._fh:
            self._fh.close()
            self._fh = None


def fetch_details(client, wanted, cache, workers=8):
    """wanted: {(media_type, tmdb_id)} -> {(media_type, tmdb_id): detail}."""
    details, missing = {}, []
    for media_type, tmdb_id in sorted(wanted):
        cached = cache.get(f"{media_type}:{tmdb_id}")
        if cached is not None:
            details[(media_type, tmdb_id)] = cached
        else:
            missing.append((media_type, tmdb_id))
    if missing:
        print(f"Fetching details for {len(missing)} new titles "
              f"({len(details)} cached)…", file=sys.stderr)

        def fetch(item):
            media_type, tmdb_id = item
            return item, client.get(
                f"/{media_type}/{tmdb_id}",
                {"language": "en-US",
                 "append_to_response": "external_ids,watch/providers"},
            )

        with ThreadPoolExecutor(max_workers=workers) as pool:
            for (media_type, tmdb_id), detail in pool.map(fetch, missing):
                cache.put(f"{media_type}:{tmdb_id}", detail)
                details[(media_type, tmdb_id)] = detail
    return details


def load_imdb_ratings(cache_dir, opener=None):
    """{imdb_id: (rating, votes)} from IMDb's non-commercial dataset."""
    cache_path = Path(cache_dir) / "title.ratings.tsv.gz" if cache_dir else None
    if cache_path and cache_path.exists() and \
            time.time() - cache_path.stat().st_mtime < 24 * 3600:
        raw = cache_path.read_bytes()
    else:
        print("Downloading IMDb ratings dataset…", file=sys.stderr)
        opener = opener or urllib.request.urlopen
        with opener(IMDB_RATINGS_URL, timeout=120) as resp:
            raw = resp.read()
        if cache_path:
            cache_path.parent.mkdir(parents=True, exist_ok=True)
            cache_path.write_bytes(raw)
    ratings = {}
    text = gzip.decompress(raw).decode("utf-8")
    for row in csv.DictReader(io.StringIO(text), delimiter="\t"):
        try:
            ratings[row["tconst"]] = (float(row["averageRating"]),
                                       int(row["numVotes"]))
        except (KeyError, TypeError, ValueError):
            continue
    return ratings


def category_of(media_type, genres, original_language, origin_countries):
    """Mutually exclusive tab category for a title.

    Anime (Japanese animation, movie or series) is its own category and
    is excluded from the animated tabs; Movies/Series are live-action.
    """
    animated = "Animation" in genres
    japanese = original_language == "ja" or "JP" in origin_countries
    if animated and japanese:
        return "anime"
    if media_type == "tv":
        return "animated-series" if animated else "series"
    return "animated-movies" if animated else "movies"


def build_feed(details, provider_ids, region, monetization, ratings,
               english_movies_only=True):
    """Assemble feed items from TMDB details + IMDb ratings."""
    id_to_display = {
        pid: DISPLAY_NAMES.get(name, name) for name, pid in provider_ids.items()
    }
    monetization_types = monetization.split("|")
    items = []
    for (media_type, tmdb_id), detail in details.items():
        providers = (
            detail.get("watch/providers", {}).get("results", {})
            .get(region, {})
        )
        service_names = []
        service_types = {}
        for mtype in monetization_types:
            for provider in providers.get(mtype, []) or []:
                display = id_to_display.get(provider.get("provider_id"))
                if display:
                    if display not in service_names:
                        service_names.append(display)
                    service_types.setdefault(display, [])
                    if mtype not in service_types[display]:
                        service_types[display].append(mtype)
        if not service_names:
            continue  # left the catalogs since discovery
        genres = [g["name"] for g in detail.get("genres", [])]
        original_language = detail.get("original_language")
        origin_countries = detail.get("origin_country") or [
            c.get("iso_3166_1") for c in detail.get("production_countries", [])
        ]
        category = category_of(media_type, genres, original_language,
                               origin_countries)
        # Movies are English-only; anime is the exception. Series of any
        # original language are kept.
        if (english_movies_only and media_type == "movie"
                and category != "anime"
                and original_language not in (None, "en")):
            continue
        service_names.sort(
            key=lambda n: list(id_to_display.values()).index(n)
            if n in id_to_display.values() else 99)

        imdb_id = detail.get("imdb_id") or \
            (detail.get("external_ids") or {}).get("imdb_id")
        rating, votes = ratings.get(imdb_id, (None, None)) if imdb_id else (None, None)
        date = detail.get("release_date") or detail.get("first_air_date") or ""
        poster_path = detail.get("poster_path")
        items.append({
            "id": f"{media_type}:{tmdb_id}",
            "title": detail.get("title") or detail.get("name") or "",
            "media_type": media_type,
            "year": int(date[:4]) if date[:4].isdigit() else None,
            "imdb_id": imdb_id,
            "imdb_rating": rating,
            "imdb_votes": votes,
            "poster": f"{POSTER_BASE}/w185{poster_path}" if poster_path else None,
            "poster_full": f"{POSTER_BASE}/w500{poster_path}" if poster_path else None,
            "url": f"https://www.imdb.com/title/{imdb_id}/" if imdb_id else None,
            "services": service_names,
            "service_types": service_types,
            "genres": genres,
            "category": category,
            "original_language": original_language,
            "origin_countries": origin_countries,
            "description": detail.get("overview") or "",
        })
    # IMDb rating desc, votes desc; unrated last.
    items.sort(key=lambda it: (
        it["imdb_rating"] is None,
        -(it["imdb_rating"] or 0),
        -(it["imdb_votes"] or 0),
        it["title"].lower(),
    ))
    counts = {}
    for it in items:
        for name in it["services"]:
            counts[name] = counts.get(name, 0) + 1
    return {
        "generated": datetime.now(timezone.utc).isoformat(),
        "region": region,
        "services": [
            {"name": display, "count": counts.get(display, 0)}
            for display in dict.fromkeys(
                DISPLAY_NAMES.get(name, name) for name in provider_ids)
        ],
        "attribution": [
            "Catalog, poster and description data from TMDB. "
            "This product uses the TMDB API but is not endorsed or "
            "certified by TMDB.",
            "Streaming availability data provided by JustWatch via TMDB.",
            "IMDb ratings: information courtesy of IMDb "
            "(https://www.imdb.com). Used with permission.",
        ],
        "items": items,
    }


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--out", required=True,
                        help="feed output path (.json or .json.gz)")
    parser.add_argument("--region", default="US")
    parser.add_argument("--services", default=",".join(DEFAULT_SERVICES),
                        help="comma-separated service display names")
    parser.add_argument("--monetization", default="flatrate|free|ads",
                        help="TMDB monetization types, pipe-separated "
                             "(flatrate|free|ads|rent|buy)")
    parser.add_argument("--cache-dir",
                        default=str(Path.home() / ".cache" / "streaming-catalog"))
    parser.add_argument("--workers", type=int, default=8)
    parser.add_argument("--include-foreign-movies", action="store_true",
                        help="keep non-English movies (default: English-only "
                             "movies, anime excepted; series unrestricted)")
    parser.add_argument("--limit", type=int, default=None,
                        help="cap titles per provider/media type (smoke test)")
    args = parser.parse_args(argv)

    api_key = os.environ.get("TMDB_API_KEY")
    if not api_key:
        raise SystemExit("Set TMDB_API_KEY (v3 api key or v4 read token).")

    client = TmdbClient(api_key)
    service_names = [s.strip() for s in args.services.split(",") if s.strip()]
    provider_ids = resolve_providers(client, service_names, args.region)
    print(f"Providers: {provider_ids}", file=sys.stderr)

    wanted = set()
    for name, provider_id in provider_ids.items():
        for media_type in ("movie", "tv"):
            found = discover_provider_titles(
                client, media_type, provider_id, args.region,
                args.monetization, limit=args.limit)
            print(f"{name} {media_type}: {len(found)} titles", file=sys.stderr)
            wanted.update((media_type, tmdb_id) for tmdb_id in found)
    print(f"Unique titles: {len(wanted)}", file=sys.stderr)

    cache = DetailCache(Path(args.cache_dir) / "tmdb-details.jsonl")
    try:
        details = fetch_details(client, wanted, cache, workers=args.workers)
    finally:
        cache.close()
    ratings = load_imdb_ratings(args.cache_dir)
    feed = build_feed(details, provider_ids, args.region,
                      args.monetization, ratings,
                      english_movies_only=not args.include_foreign_movies)

    out = Path(args.out)
    out.parent.mkdir(parents=True, exist_ok=True)
    payload = json.dumps(feed, ensure_ascii=False, separators=(",", ":"))
    if out.suffix == ".gz":
        out.write_bytes(gzip.compress(payload.encode("utf-8"), compresslevel=9))
    else:
        out.write_text(payload, encoding="utf-8")
    rated = sum(1 for it in feed["items"] if it["imdb_rating"] is not None)
    print(f"Wrote {out}: {len(feed['items'])} titles ({rated} IMDb-rated), "
          f"{out.stat().st_size:,} bytes, {client.request_count} TMDB requests",
          file=sys.stderr)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
