import { test } from "node:test"
import assert from "node:assert/strict"
import {
  buildEntries,
  buildRevision,
  parseEpisodeKey,
  parseContentIdentity,
  parseLibraryStatus,
  parseTmdbContentId,
  parseYear,
} from "../src/mapping.ts"
import { TRACKER_PROVIDER_ID } from "../src/constants.ts"

function movieLibrary(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    content_id: "tmdb:550",
    content_type: "movie",
    name: "Fight Club",
    poster: "https://image.tmdb.org/t/p/w500/poster.jpg",
    release_info: "1999-10-15",
    ...overrides,
  }
}

function seriesLibrary(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    content_id: "tmdb:1396",
    content_type: "series",
    name: "Breaking Bad",
    poster: "https://image.tmdb.org/t/p/w500/bb.jpg",
    release_info: "2008–2013",
    ...overrides,
  }
}

test("library-only rows become planning entries keyed by TMDB id", () => {
  const { entries, stats } = buildEntries({
    library: [movieLibrary(), seriesLibrary()],
    progress: [],
  })

  assert.deepEqual(stats, { movies: 1, series: 1, skippedNonTmdb: 0, skippedInvalid: 0, skippedExamples: [] })
  assert.equal(entries.length, 2)

  const movie = entries.find((entry) => entry.ref.type === "movie")
  assert.ok(movie)
  assert.deepEqual(movie.ref, { providerId: TRACKER_PROVIDER_ID, type: "movie", nativeId: "550" })
  assert.equal(movie.status, "planning")
  assert.equal(movie.progress, undefined, "movies omit progress")
  assert.equal(movie.title, "Fight Club")
  assert.equal(movie.imageUrl, "https://image.tmdb.org/t/p/w500/poster.jpg")
  assert.equal(movie.year, 1999)
  assert.equal(movie.url, "https://www.themoviedb.org/movie/550")
  assert.deepEqual(movie.ids, { tmdbid: "550" })
  assert.equal(movie.total, undefined)
  assert.equal(movie.rating, undefined)
  assert.ok(movie.revision.length > 0 && movie.revision.length <= 200)

  const series = entries.find((entry) => entry.ref.type === "series")
  assert.ok(series)
  assert.equal(series.status, "planning")
  assert.equal(series.progress, 0)
  assert.equal(series.year, 2008)
  assert.equal(series.url, "https://www.themoviedb.org/tv/1396")
  assert.equal(series.title, "Breaking Bad")
})

test("movies are in-progress below 90% and completed at or above 90%", () => {
  const started = buildEntries({
    library: [],
    progress: [{ content_id: "tmdb:550", content_type: "movie", position: 1800, duration: 5400, last_watched: 10 }],
  }).entries[0]
  assert.equal(started.status, "in-progress")
  assert.equal(started.progress, undefined)
  assert.equal(started.title, undefined)

  const belowThreshold = buildEntries({
    library: [movieLibrary()],
    progress: [{ content_id: "tmdb:550", content_type: "movie", position: 4859, duration: 5400, last_watched: 10 }],
  }).entries[0]
  assert.equal(belowThreshold.status, "in-progress")

  const atThreshold = buildEntries({
    library: [movieLibrary()],
    progress: [{ content_id: "tmdb:550", content_type: "movie", position: 4860, duration: 5400, last_watched: 10 }],
  }).entries[0]
  assert.equal(atThreshold.status, "completed")

  const zeroDuration = buildEntries({
    library: [],
    progress: [{ content_id: "tmdb:550", content_type: "movie", position: 500, duration: 0, last_watched: 10 }],
  }).entries[0]
  assert.equal(zeroDuration.status, "in-progress")

  const zeroPosition = buildEntries({
    library: [movieLibrary()],
    progress: [{ content_id: "tmdb:550", content_type: "movie", position: 0, duration: 5400, last_watched: 10 }],
  }).entries[0]
  assert.equal(zeroPosition.status, "planning")
})

test("movies completion ignores progress without duration but honors exact 0.9 ratio", () => {
  const exact = buildEntries({
    library: [],
    progress: [{ content_id: "tmdb:1", content_type: "movie", position: 90, duration: 100, last_watched: 5 }],
  }).entries[0]
  assert.equal(exact.status, "completed")

  const justUnder = buildEntries({
    library: [],
    progress: [{ content_id: "tmdb:1", content_type: "movie", position: 89.9, duration: 100, last_watched: 5 }],
  }).entries[0]
  assert.equal(justUnder.status, "in-progress")
})

test("series progress counts distinct watched episodes and is never auto-completed", () => {
  const progress = [
    { content_id: "tmdb:1396", content_type: "series", season: 1, episode: 1, position: 300, duration: 3000, last_watched: 100 },
    { content_id: "tmdb:1396", content_type: "series", season: 1, episode: 1, position: 2900, duration: 3000, last_watched: 200 },
    { content_id: "tmdb:1396", content_type: "series", season: 1, episode: 2, position: 10, duration: 3000, last_watched: 300 },
    { content_id: "tmdb:1396", content_type: "series", season: "2", episode: "1", position: 1, duration: 3000, last_watched: 400 },
    // Zero position does not count.
    { content_id: "tmdb:1396", content_type: "series", season: 2, episode: 2, position: 0, duration: 3000, last_watched: 500 },
    // Invalid episode coordinates do not count.
    { content_id: "tmdb:1396", content_type: "series", season: 2, episode: 0, position: 500, duration: 3000, last_watched: 600 },
    { content_id: "tmdb:1396", content_type: "series", season: 2, episode: null, position: 500, duration: 3000, last_watched: 700 },
  ]

  const entry = buildEntries({ library: [seriesLibrary()], progress }).entries[0]
  assert.equal(entry.ref.type, "series")
  assert.equal(entry.status, "in-progress")
  assert.equal(entry.progress, 3)
  assert.equal(entry.total, undefined)

  // Even if every episode were watched, series never become completed.
  const many = Array.from({ length: 50 }, (_, index) => ({
    content_id: "tmdb:1396",
    content_type: "series",
    season: 1,
    episode: index + 1,
    position: 100,
    duration: 100,
    last_watched: index,
  }))
  const full = buildEntries({ library: [], progress: many }).entries[0]
  assert.equal(full.status, "in-progress")
  assert.equal(full.progress, 50)
})

test("watch history completes movies and contributes watched series episodes", () => {
  const { entries } = buildEntries({
    library: [movieLibrary(), seriesLibrary()],
    progress: [],
    history: [
      { content_id: "tmdb:550", content_type: "movie", watched_at: 50 },
      { content_id: "tmdb:1396", content_type: "series", season: 1, episode: 1, watched_at: 10 },
      { content_id: "tmdb:1396", content_type: "series", season: 1, episode: 1, watched_at: 20 },
      { content_id: "tmdb:1396", content_type: "series", season: 1, episode: 2, watched_at: 30 },
      // In history but not in library or progress: still imported.
      { content_id: "tmdb:999", content_type: "movie", title: "History Only", watched_at: 40 },
    ],
  })

  assert.equal(entries.length, 3, "550, 1396 and the history-only 999")
  const movie = entries.find((entry) => entry.ref.nativeId === "550")
  assert.equal(movie?.status, "completed")
  const series = entries.find((entry) => entry.ref.nativeId === "1396")
  assert.equal(series?.status, "in-progress")
  assert.equal(series?.progress, 2)
  const historyOnly = entries.find((entry) => entry.ref.nativeId === "999")
  assert.equal(historyOnly?.status, "completed")
  assert.equal(historyOnly?.title, "History Only")
})

test("a history-only series root marker completes the series even without a library row", () => {
  const { entries } = buildEntries({
    library: [],
    progress: [],
    history: [{ content_id: "tmdb:1396", content_type: "series", title: "No Episodes", watched_at: 5 }],
  })
  assert.equal(entries.length, 1)
  assert.equal(entries[0]?.status, "completed")
  assert.equal(entries[0]?.progress, 0)
  assert.equal(entries[0]?.title, "No Episodes")
})

test("same TMDB number as movie and series stays two entries, movies sorted first", () => {
  const { entries } = buildEntries({
    library: [
      seriesLibrary({ content_id: "tmdb:100", name: "Series 100" }),
      movieLibrary({ content_id: "tmdb:100", name: "Movie 100" }),
      movieLibrary({ content_id: "tmdb:2", name: "Movie 2" }),
    ],
    progress: [],
  })
  assert.deepEqual(
    entries.map((entry) => `${entry.ref.type}:${entry.ref.nativeId}`),
    ["movie:2", "movie:100", "series:100"],
  )
})

test("non-TMDB rows are skipped, invalid rows are counted, and no entry is emitted for them", () => {
  const { entries, stats } = buildEntries({
    library: [
      movieLibrary({ content_id: "trakt:999" }),
      movieLibrary({ content_id: "kitsu:123" }),
      movieLibrary({ content_id: "tmdb:abc" }),
      movieLibrary({ content_id: "tmdb:0" }),
      movieLibrary({ content_id: "tmdb:" }),
      movieLibrary({ content_id: 550 }),
      movieLibrary({ content_id: "tmdb:550", content_type: "anime" }),
      movieLibrary({ content_id: "tmdb:551", content_type: "tv" }),
    ],
    progress: [
      { content_id: "tmdb:550", content_type: "invalid", position: 100, duration: 100 },
    ],
  })
  assert.equal(entries.length, 0)
  assert.equal(stats.skippedNonTmdb, 6)
  assert.equal(stats.skippedInvalid, 3)
})

test("revision is stable for identical data and changes with status, progress or watch time", () => {
  const base = buildEntries({ library: [seriesLibrary()], progress: [] }).entries[0]
  const again = buildEntries({ library: [seriesLibrary()], progress: [] }).entries[0]
  assert.equal(base.revision, again.revision)

  assert.notEqual(
    buildRevision("series", { tag: "tmdbid", id: "1396" }, "planning", 0, 0),
    buildRevision("series", { tag: "tmdbid", id: "1396" }, "in-progress", 1, 0),
  )
  assert.notEqual(
    buildRevision("movie", { tag: "tmdbid", id: "550" }, "in-progress", 0, 5),
    buildRevision("movie", { tag: "tmdbid", id: "550" }, "completed", 0, 5),
  )
  assert.notEqual(
    buildRevision("series", { tag: "tmdbid", id: "1396" }, "in-progress", 1, 100),
    buildRevision("series", { tag: "tmdbid", id: "1396" }, "in-progress", 1, 200),
  )

  const earlier = buildEntries({
    library: [seriesLibrary()],
    progress: [{ content_id: "tmdb:1396", content_type: "series", season: 1, episode: 1, position: 50, duration: 100, last_watched: 100 }],
  }).entries[0]
  const rewatched = buildEntries({
    library: [seriesLibrary()],
    progress: [{ content_id: "tmdb:1396", content_type: "series", season: 1, episode: 1, position: 50, duration: 100, last_watched: 300 }],
  }).entries[0]
  assert.equal(earlier.progress, rewatched.progress)
  assert.notEqual(earlier.revision, rewatched.revision)
  assert.ok(earlier.revision.length <= 200)
})

test("optional metadata is sanitized", () => {
  const { entries } = buildEntries({
    library: [
      movieLibrary({
        name: `  ${"A".repeat(400)}  `,
        poster: "http://insecure.example/poster.jpg",
        release_info: "no year here",
      }),
      seriesLibrary({
        content_id: "tmdb:200",
        name: "   ",
        poster: "https://image.tmdb.org/t/p/w500/ok.jpg?x=1",
        release_info: "Aired 2019-05-01",
      }),
    ],
    progress: [],
  })

  const first = entries.find((entry) => entry.ref.nativeId === "550")
  assert.ok(first)
  assert.equal(first.title?.length, 300)
  assert.equal(first.imageUrl, undefined, "non-https poster is dropped")
  assert.equal(first.year, undefined)

  const second = entries.find((entry) => entry.ref.nativeId === "200")
  assert.ok(second)
  assert.equal(second.title, undefined)
  assert.equal(second.imageUrl, "https://image.tmdb.org/t/p/w500/ok.jpg?x=1")
  assert.equal(second.year, 2019)
})

test("parsers handle edge cases", () => {
  assert.deepEqual(parseContentIdentity("tmdb:550"), { tag: "tmdbid", id: "550" })
  assert.deepEqual(parseContentIdentity("tt0137523"), { tag: "imdbid", id: "tt0137523" })
  assert.deepEqual(parseContentIdentity("imdb:tt0137523"), { tag: "imdbid", id: "tt0137523" })
  assert.deepEqual(parseContentIdentity("tt0137523:1:2"), { tag: "imdbid", id: "tt0137523" })
  assert.equal(parseContentIdentity("trakt:999"), null)
  assert.equal(parseContentIdentity("simkl:123"), null)
  assert.equal(parseContentIdentity("kitsu:123"), null)
  assert.equal(parseContentIdentity("tt123"), null)
  assert.equal(parseLibraryStatus("watching"), "in-progress")
  assert.equal(parseLibraryStatus("plantowatch"), "planning")
  assert.equal(parseLibraryStatus("hold"), "paused")
  assert.equal(parseLibraryStatus("COMPLETED"), "completed")
  assert.equal(parseLibraryStatus("dropped"), "dropped")
  assert.equal(parseLibraryStatus(""), undefined)
  assert.equal(parseLibraryStatus(undefined), undefined)
  assert.equal(parseTmdbContentId("tmdb:550"), "550")
  assert.equal(parseTmdbContentId("TMDB:00550"), "550")
  assert.equal(parseTmdbContentId("tmdb:9999999999999"), null)
  assert.equal(parseTmdbContentId("tmdb:550 "), "550")
  assert.equal(parseTmdbContentId("tmdb:-1"), null)
  assert.equal(parseTmdbContentId(null), null)

  assert.equal(parseYear("2008–2013"), 2008)
  assert.equal(parseYear("Release 1999"), 1999)
  assert.equal(parseYear("123"), undefined)
  assert.equal(parseYear(undefined), undefined)

  assert.equal(parseEpisodeKey(1, 2), "1:2")
  assert.equal(parseEpisodeKey("0", "1"), "0:1")
  assert.equal(parseEpisodeKey(1, 0), null)
  assert.equal(parseEpisodeKey(1.5, 2), null)
  assert.equal(parseEpisodeKey("", 2), null)
})

test("IMDb tt ids import as imdbid entries keyed separately from TMDB ids", () => {
  const { entries, stats } = buildEntries({
    library: [
      movieLibrary({ content_id: "tt0137523", name: "Fight Club" }),
      seriesLibrary({ content_id: "imdb:tt0903747", name: "Breaking Bad" }),
      movieLibrary({ content_id: "tmdb:550", name: "Fight Club (TMDB)" }),
    ],
    progress: [
      { content_id: "tt0137523:1:1", content_type: "movie", position: 950, duration: 1000, last_watched: 100 },
      { content_id: "tt0903747", content_type: "series", season: 1, episode: 1, position: 50, duration: 100, last_watched: 100 },
      { content_id: "tt0903747", content_type: "series", season: 1, episode: 2, position: 50, duration: 100, last_watched: 100 },
    ],
  })
  assert.equal(stats.movies, 2)
  assert.equal(stats.series, 1)
  assert.equal(stats.skippedNonTmdb, 0)

  const imdbMovie = entries.find((entry) => entry.ref.nativeId === "tt0137523")
  assert.ok(imdbMovie)
  assert.deepEqual(imdbMovie.ids, { imdbid: "tt0137523" })
  assert.equal(imdbMovie.status, "completed")
  assert.equal(imdbMovie.url, "https://www.imdb.com/title/tt0137523")

  const imdbSeries = entries.find((entry) => entry.ref.nativeId === "tt0903747")
  assert.ok(imdbSeries)
  assert.deepEqual(imdbSeries.ids, { imdbid: "tt0903747" })
  assert.equal(imdbSeries.status, "in-progress")
  assert.equal(imdbSeries.progress, 2)

  const tmdbMovie = entries.find((entry) => entry.ref.nativeId === "550")
  assert.ok(tmdbMovie)
  assert.deepEqual(tmdbMovie.ids, { tmdbid: "550" })
  assert.equal(tmdbMovie.status, "planning", "IMDb and TMDB twins stay separate entries")
})

test("skipped rows sample their content ids for the sync log", () => {
  const { stats } = buildEntries({
    library: [
      movieLibrary({ content_id: "trakt:999" }),
      movieLibrary({ content_id: "trakt:999" }),
      movieLibrary({ content_id: "simkl:123" }),
      movieLibrary({ content_id: "kitsu:456" }),
      movieLibrary({ content_id: "anidb:789" }),
    ],
    progress: [],
  })
  assert.equal(stats.skippedNonTmdb, 5)
  assert.deepEqual(stats.skippedExamples, ["trakt:999", "simkl:123", "kitsu:456"])
})

test("camelCase row fields from some Nuvio clients are accepted", () => {
  const { entries } = buildEntries({
    library: [{ contentId: "tt0137523", contentType: "movie", title: "Fight Club" }],
    progress: [],
  })
  assert.equal(entries.length, 1)
  assert.equal(entries[0]?.title, "Fight Club")
})

test("explicit Nuvio library statuses map to Caye statuses", () => {
  const cases: Array<[string, string]> = [
    ["watching", "in-progress"],
    ["plantowatch", "planning"],
    ["hold", "paused"],
    ["completed", "completed"],
    ["dropped", "dropped"],
  ]
  for (const [wire, expected] of cases) {
    const { entries } = buildEntries({
      library: [movieLibrary({ status: wire, status_updated_at: 5000 })],
      progress: [],
    })
    assert.equal(entries.length, 1, wire)
    assert.equal(entries[0]?.status, expected, wire)
  }
})

test("an explicit completed status carries its completion date", () => {
  const { entries } = buildEntries({
    library: [movieLibrary({ status: "completed", status_updated_at: 1700000000000 })],
    progress: [],
  })
  assert.equal(entries[0]?.status, "completed")
  assert.equal(entries[0]?.completed, new Date(1700000000000).toISOString())
})

test("newer watch activity overrides a stale library status", () => {
  // Dropped long ago, but finished (95%) after that: completion wins.
  const finished = buildEntries({
    library: [movieLibrary({ status: "dropped", status_updated_at: 100 })],
    progress: [{ content_id: "tmdb:550", content_type: "movie", position: 950, duration: 1000, last_watched: 200 }],
  })
  assert.equal(finished.entries[0]?.status, "completed")
  assert.equal(finished.entries[0]?.completed, new Date(200).toISOString())

  // Planned, then started watching after the status timestamp.
  const started = buildEntries({
    library: [seriesLibrary({ status: "plantowatch", status_updated_at: 100 })],
    progress: [{ content_id: "tmdb:1396", content_type: "series", season: 1, episode: 1, position: 50, duration: 100, last_watched: 300 }],
  })
  assert.equal(started.entries[0]?.status, "in-progress")
  assert.equal(started.entries[0]?.progress, 1)
})

test("a status newer than all watch activity is kept", () => {
  const { entries } = buildEntries({
    library: [movieLibrary({ status: "hold", status_updated_at: 900 })],
    progress: [{ content_id: "tmdb:550", content_type: "movie", position: 950, duration: 1000, last_watched: 200 }],
  })
  assert.equal(entries[0]?.status, "paused")
  assert.equal(entries[0]?.completed, undefined)
})

test("a root watch-history marker completes a series", () => {
  const { entries } = buildEntries({
    library: [seriesLibrary()],
    progress: [],
    history: [
      { content_id: "tmdb:1396", content_type: "series", season: null, episode: null, watched_at: 777 },
      { content_id: "tmdb:1396", content_type: "series", season: 1, episode: 1, watched_at: 100 },
    ],
  })
  assert.equal(entries.length, 1)
  assert.equal(entries[0]?.status, "completed")
  assert.equal(entries[0]?.progress, 1)
  assert.equal(entries[0]?.completed, new Date(777).toISOString())
})

test("rows without a library status keep the inferred behaviour", () => {
  const { entries } = buildEntries({
    library: [movieLibrary({ status: "nonsense", status_updated_at: 5000 })],
    progress: [],
  })
  assert.equal(entries[0]?.status, "planning")
  assert.equal(entries[0]?.completed, undefined)
})
