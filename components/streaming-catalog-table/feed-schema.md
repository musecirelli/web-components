# Streaming catalog feed schema

Produced by `tools/export-streaming-feed.py`; rendered by
`<streaming-catalog-table>`. Plain JSON or gzipped JSON.

```jsonc
{
  "generated": "2026-12-28T21:27:31+00:00", // ISO timestamp of the pull
  "region": "US",                            // availability region
  "sample": true,                            // optional; sample data banner
  "services": [                              // catalogs included, in order
    { "name": "Netflix", "count": 8685 }
  ],
  "attribution": ["…"],                      // source credits for display
  "items": [                                 // one row per title, deduped
    {
      "id": "movie:278",                     // "<media_type>:<tmdb_id>"
      "title": "The Shawshank Redemption",
      "media_type": "movie",                 // "movie" | "tv"
      "year": 1994,                          // or null
      "imdb_id": "tt0111161",                // or null
      "imdb_rating": 9.3,                    // or null when unrated
      "imdb_votes": 2900000,                 // or null
      "poster": "https://…/w185/….jpg",      // thumbnail URL or null
      "poster_full": "https://…/w500/….jpg", // lightbox URL or null
      "url": "https://www.imdb.com/title/tt0111161/", // or null
      "services": ["Max", "Prime Video"],    // display names, feed order
      "service_types": {"Max": ["flatrate"]}, // flatrate|free|ads per service
      "genres": ["Drama", "Crime"],
      "category": "movies",                  // movies | series |
                                             // animated-movies |
                                             // animated-series | anime
      "original_language": "en",             // ISO 639-1, or null
      "origin_countries": ["US"],            // ISO 3166-1 list
      "description": "Imprisoned banker Andy Dufresne …"
    }
  ]
}
```

Categories are mutually exclusive: anime is Japanese animation (movie
or series); Movies/Series are live-action. The exporter excludes
non-English movies (anime excepted) unless `--include-foreign-movies`
is passed; the component enforces the same rule for feeds that carry
`original_language`. Items are sorted by IMDb rating descending (votes descending as
tiebreak, unrated last) in the file; the component re-sorts client-side
for its filters, so producers only need the fields above.
