#!/usr/bin/env python3
"""Build a single-file Streaming Catalog page with the feed embedded.

Usage: tools/build-streaming-standalone.py [--feed PATH] [--out PATH]
Defaults: components/streaming-catalog-table/feed.json.gz ->
~/workspace/your_files/streaming-catalog/streaming-catalog.html
The feed stays private (IMDb dataset terms); this file is for
personal viewing, e.g. as a chat attachment. Poster images and
title links still load from the network; everything else is inline.
"""
import argparse
import base64
import gzip
import json
from datetime import date
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent


def main():
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument("--feed", default=str(
        ROOT / "components/streaming-catalog-table/feed.json.gz"))
    ap.add_argument("--out", default=str(
        Path.home() / "workspace/your_files/streaming-catalog"
        / "streaming-catalog.html"))
    args = ap.parse_args()

    base = (ROOT / "shared/component-base.js").read_text().replace(
        "export class WebComponent", "class WebComponent")
    comp = (ROOT / "components/streaming-catalog-table"
            / "streaming-catalog-table.js").read_text()
    comp = comp.replace(
        "import { WebComponent } from '../../shared/component-base.js';", "")
    comp = comp.replace("export class StreamingCatalogTable",
                        "class StreamingCatalogTable")
    feed_bytes = Path(args.feed).read_bytes()
    count = len(json.loads(gzip.decompress(feed_bytes))["items"])
    feed_b64 = base64.b64encode(feed_bytes).decode()
    html = f"""<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Streaming Catalog</title>
<style>body{{margin:0;background:#f5f5f5;color:#222;font-family:system-ui,sans-serif}}
.page{{max-width:1200px;margin:0 auto;padding:16px}}
streaming-catalog-table{{--streaming-accent:#1a73e8}}</style></head>
<body><div class="page">
<streaming-catalog-table id="app">
<div slot="header"><h1 style="margin:0 0 4px">Streaming Catalog</h1>
<p style="color:#555;margin:0 0 8px">US catalogs for Netflix, Prime Video, Hulu, Disney+, Max, Apple TV+, Paramount+ and Peacock (subscription + free + ad-supported), ordered by IMDb rating. {count:,} titles, generated {date.today().isoformat()}; refreshes monthly.</p></div>
<p slot="footer" style="color:#777;font-size:13px">Catalog data from TMDB (not endorsed or certified by TMDB); streaming availability provided by JustWatch via TMDB. IMDb ratings: information courtesy of IMDb (https://www.imdb.com), used with permission. Personal use only — do not republish.</p>
</streaming-catalog-table></div>
<script id="feed" type="text/plain">{feed_b64}</script>
<script>
{base}
{comp}
(async () => {{
  const b64 = document.getElementById('feed').textContent.trim();
  const bytes = Uint8Array.from(atob(b64), c => c.charCodeAt(0));
  const stream = new Blob([bytes]).stream()
    .pipeThrough(new DecompressionStream('gzip'));
  const feed = JSON.parse(await new Response(stream).text());
  document.querySelector('.page').dispatchEvent(new CustomEvent(
    'streaming:data', {{detail: {{feed}}, bubbles: true, composed: true}}));
}})();
</script></body></html>"""
    out = Path(args.out)
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(html)
    print(f"Wrote {out}: {len(html)/1e6:.1f} MB, {count:,} titles")


if __name__ == "__main__":
    main()
