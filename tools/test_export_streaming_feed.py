#!/usr/bin/env python3
"""Unit tests for export-streaming-feed.py (fake TMDB client, no network).

Run: python3 -m unittest tools/test_export_streaming_feed.py
"""
import importlib.util
import unittest
from pathlib import Path

spec = importlib.util.spec_from_file_location(
    "export_streaming_feed",
    Path(__file__).with_name("export-streaming-feed.py"))
exporter = importlib.util.module_from_spec(spec)
spec.loader.exec_module(exporter)


class FakeClient:
    """Scripted TMDB responses keyed by (path, frozenset-of-relevant-params)."""

    def __init__(self, handler):
        self.handler = handler
        self.calls = []

    def get(self, path, params=None):
        params = params or {}
        self.calls.append((path, dict(params)))
        return self.handler(path, params)


class DiscoverTest(unittest.TestCase):
    def test_splits_oversized_catalog_by_date(self):
        # Full range reports 20,000 results; each half fits.
        def handler(path, params):
            gte = params["primary_release_date.gte"]
            lte = params["primary_release_date.lte"]
            if gte == "1900-01-01" and lte == "2035-12-31":
                return {"total_results": 20000, "total_pages": 1000,
                        "results": [{"id": 1}]}
            return {"total_results": 2, "total_pages": 1,
                    "results": [{"id": hash((gte, lte)) % 100000},
                                {"id": hash((lte, gte)) % 100000}]}

        client = FakeClient(handler)
        found = exporter.discover_provider_titles(
            client, "movie", 9, "US", "flatrate")
        self.assertEqual(len(found), 4)
        # One oversized probe + two half-range queries.
        self.assertEqual(len(client.calls), 3)

    def test_paginates_within_cap(self):
        def handler(path, params):
            page = params["page"]
            return {"total_results": 45, "total_pages": 3,
                    "results": [{"id": page * 100 + i} for i in range(15)]}

        client = FakeClient(handler)
        found = exporter.discover_provider_titles(
            client, "tv", 8, "US", "flatrate")
        self.assertEqual(len(found), 45)


class BuildFeedTest(unittest.TestCase):
    def detail(self, title, imdb_id, provider_ids, media="movie",
               genres=("Drama",), language="en", countries=("US",)):
        return {
            "title": title, "name": title,
            "release_date": "1994-09-23", "first_air_date": "2008-01-20",
            "imdb_id": imdb_id, "overview": f"About {title}.",
            "poster_path": "/p.jpg",
            "genres": [{"name": g} for g in genres],
            "original_language": language,
            "origin_country": list(countries),
            "production_countries": [{"iso_3166_1": c} for c in countries],
            "watch/providers": {"results": {"US": {
                "flatrate": [{"provider_id": pid} for pid in provider_ids],
                "rent": [{"provider_id": 999}],
            }}},
        }

    def test_dedupes_services_joins_ratings_and_sorts(self):
        details = {
            ("movie", 278): self.detail("Shawshank", "tt0111161", [1899, 9]),
            ("tv", 1396): self.detail("Breaking Bad", "tt0903747", [8], "tv"),
            ("movie", 1): self.detail("Unrated", None, [8]),
            ("movie", 2): self.detail("Gone", "tt0000002", [12345]),
        }
        provider_ids = {"Netflix": 8, "Amazon Prime Video": 9, "HBO Max": 1899}
        ratings = {"tt0111161": (9.3, 2900000), "tt0903747": (9.5, 2200000)}
        feed = exporter.build_feed(details, provider_ids, "US",
                                   "flatrate", ratings)
        titles = [it["title"] for it in feed["items"]]
        # "Gone" dropped (no selected service), unrated last.
        self.assertEqual(titles, ["Breaking Bad", "Shawshank", "Unrated"])
        shawshank = feed["items"][1]
        self.assertEqual(shawshank["services"], ["Prime Video", "Max"])
        self.assertEqual(shawshank["imdb_rating"], 9.3)
        self.assertEqual(shawshank["poster"],
                         "https://image.tmdb.org/t/p/w185/p.jpg")
        counts = {s["name"]: s["count"] for s in feed["services"]}
        self.assertEqual(counts, {"Netflix": 2, "Prime Video": 1, "Max": 1})


class CategoryTest(unittest.TestCase):
    def test_categories_and_english_only_movies(self):
        details = {
            ("movie", 1): BuildFeedTest().detail(
                "Korean Film", "tt1", [8], language="ko", countries=("KR",)),
            ("movie", 2): BuildFeedTest().detail(
                "Anime Film", "tt2", [8], genres=("Animation",),
                language="ja", countries=("JP",)),
            ("movie", 3): BuildFeedTest().detail(
                "Toon Film", "tt3", [8], genres=("Animation",)),
            ("tv", 4): BuildFeedTest().detail(
                "German Series", "tt4", [8], media="tv",
                language="de", countries=("DE",)),
            ("tv", 5): BuildFeedTest().detail(
                "Anime Series", "tt5", [8], media="tv",
                genres=("Animation",), language="ja", countries=("JP",)),
        }
        feed = exporter.build_feed(details, {"Netflix": 8}, "US",
                                   "flatrate", {})
        by_title = {it["title"]: it["category"] for it in feed["items"]}
        self.assertEqual(by_title, {
            "Anime Film": "anime",
            "Toon Film": "animated-movies",
            "German Series": "series",
            "Anime Series": "anime",
        })  # Korean live-action movie excluded by English-only rule
        feed_all = exporter.build_feed(details, {"Netflix": 8}, "US",
                                       "flatrate", {},
                                       english_movies_only=False)
        self.assertEqual(len(feed_all["items"]), 5)


class ResolveProvidersTest(unittest.TestCase):
    def test_resolves_by_name_and_rejects_unknown(self):
        def handler(path, params):
            return {"results": [
                {"provider_name": "Netflix", "provider_id": 8},
                {"provider_name": "Hulu", "provider_id": 15},
            ]}

        client = FakeClient(handler)
        self.assertEqual(
            exporter.resolve_providers(client, ["Netflix", "Hulu"], "US"),
            {"Netflix": 8, "Hulu": 15})
        with self.assertRaises(SystemExit):
            exporter.resolve_providers(client, ["NopeFlix"], "US")


if __name__ == "__main__":
    unittest.main()
