import type { TrackerEntry, TrackerStatus } from "./caye.ts"
import { MOVIE_COMPLETE_RATIO, TRACKER_PROVIDER_ID } from "./constants.ts"

export type ContentKind = "movie" | "series"

export interface MappingInput {
  /** Rows from sync_pull_library (may contain unknown / non-TMDB rows). */
  library: unknown[]
  /** Rows from sync_pull_watch_progress. */
  progress: unknown[]
  /** Rows from sync_pull_watched_items; empty when watch history is disabled. */
  history?: unknown[]
}

export interface MappingStats {
  movies: number
  series: number
  /** Rows whose content_id was not a usable tmdb:<id> / IMDb tt<id> pair. */
  skippedNonTmdb: number
  /** Rows with an unusable shape or content_type. */
  skippedInvalid: number
  /** First few distinct skipped content_id values, for diagnosing unknown ID formats in logs. */
  skippedExamples: string[]
}

/** External ID a Nuvio row is keyed by: TMDB numeric id, or IMDb tt id. */
export interface ContentIdentity {
  tag: "tmdbid" | "imdbid"
  id: string
}

export interface MappingResult {
  entries: TrackerEntry[]
  stats: MappingStats
}

interface MergedItem {
  kind: ContentKind
  identity: ContentIdentity
  inLibrary: boolean
  title?: string
  poster?: string
  year?: number
  lastWatched: number
  /** Explicit Nuvio library status (row.status), mapped to Caye's vocabulary. */
  libraryStatus?: TrackerStatus
  /** Epoch ms when the library status was last changed on Nuvio (status_updated_at). */
  statusUpdatedAt: number
  /** A root watch-history marker (no season/episode) means the series was fully watched. */
  fullyWatched: boolean
  /** Any movie progress row carried a playback position above zero. */
  movieStarted: boolean
  /** A movie progress row reached Nuvio's 90% completion threshold. */
  movieFinished: boolean
  /** Watch history lists this movie as watched. */
  historyFinished: boolean
  /** Distinct watched episodes for a series, keyed "season:episode". */
  episodes: Map<string, number>
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (typeof value === "object" && value !== null && !Array.isArray(value)) {
    return value as Record<string, unknown>
  }
  return null
}

function finiteNumber(value: unknown): number | null {
  if (typeof value === "number") return Number.isFinite(value) ? value : null
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value)
    return Number.isFinite(parsed) ? parsed : null
  }
  return null
}

function integerValue(value: unknown): number | null {
  const parsed = finiteNumber(value)
  if (parsed === null || !Number.isInteger(parsed)) return null
  return parsed
}

function cleanText(value: unknown, maxLength: number): string | undefined {
  if (typeof value !== "string") return undefined
  const text = value.replace(/\s+/g, " ").trim()
  if (!text) return undefined
  return text.length > maxLength ? text.slice(0, maxLength).trim() : text
}

function httpsUrl(value: unknown, maxLength = 1000): string | undefined {
  if (typeof value !== "string") return undefined
  const url = value.trim()
  if (!url || url.length > maxLength) return undefined
  if (!/^https:\/\/[^\s]+$/i.test(url)) return undefined
  return url
}

/**
 * Nuvio content_id values seen in the wild:
 * - "tmdb:<id>" for TMDB-backed items
 * - bare IMDb ids ("tt0137523", optionally with an ":season:episode" suffix on
 *   progress rows) or "imdb:tt0137523" for Stremio/Cinemeta-backed items
 * Everything else (trakt:, simkl:, kitsu:, addon-specific ids) is skipped and
 * sampled into the sync log so new formats can be recognised.
 */
export function parseContentIdentity(value: unknown): ContentIdentity | null {
  if (typeof value !== "string") return null
  const text = value.trim()
  const tmdb = /^tmdb:(\d{1,12})$/i.exec(text)
  if (tmdb) {
    const id = Number(tmdb[1])
    if (!Number.isSafeInteger(id) || id <= 0) return null
    return { tag: "tmdbid", id: String(id) }
  }
  const imdb = /^(?:imdb:)?(tt\d{7,10})(?::.*)?$/i.exec(text)
  if (imdb) return { tag: "imdbid", id: imdb[1].toLowerCase() }
  return null
}

/** Backwards-compatible TMDB-only view of parseContentIdentity. */
export function parseTmdbContentId(value: unknown): string | null {
  const identity = parseContentIdentity(value)
  return identity && identity.tag === "tmdbid" ? identity.id : null
}

/** Display-safe sample of a skipped content_id for the sync log. */
export function skippedExample(value: unknown): string | null {
  if (typeof value !== "string") return null
  const text = value.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim()
  if (!text) return null
  const characters = Array.from(text)
  return characters.length > 48 ? characters.slice(0, 48).join("") : text
}

function contentIdOf(row: Record<string, unknown>): unknown {
  return row.content_id ?? row.contentId ?? row.id
}

function contentKindOf(row: Record<string, unknown>): unknown {
  return row.content_type ?? row.contentType ?? row.type
}

export function parseContentKind(value: unknown): ContentKind | null {
  if (typeof value !== "string") return null
  const kind = value.trim().toLowerCase()
  if (kind === "movie") return "movie"
  if (kind === "series") return "series"
  return null
}

/**
 * Nuvio library statuses on the wire (see Nuvio's own clients):
 * watching / plantowatch / hold / completed / dropped.
 */
export function parseLibraryStatus(value: unknown): TrackerStatus | undefined {
  if (typeof value !== "string") return undefined
  switch (value.trim().toLowerCase()) {
    case "watching":
    case "in-progress":
      return "in-progress"
    case "plantowatch":
    case "planning":
      return "planning"
    case "hold":
    case "paused":
      return "paused"
    case "completed":
      return "completed"
    case "dropped":
      return "dropped"
    default:
      return undefined
  }
}

function statusUpdatedAtOf(row: Record<string, unknown>): number {
  return finiteNumber(row.status_updated_at ?? row.statusUpdatedAt) ?? 0
}

/** Extracts the first release year from Nuvio's release_info ("1999", "2008–2013", ...). */
export function parseYear(value: unknown): number | undefined {
  if (typeof value !== "string") return undefined
  const match = /\b(1[89]\d{2}|2[01]\d{2})\b/.exec(value)
  if (!match) return undefined
  const year = Number(match[1])
  return year >= 1800 && year <= 2199 ? year : undefined
}

/** Episode coordinates are valid when season >= 0 and episode >= 1. */
export function parseEpisodeKey(seasonRaw: unknown, episodeRaw: unknown): string | null {
  const season = integerValue(seasonRaw)
  const episode = integerValue(episodeRaw)
  if (season === null || episode === null) return null
  if (season < 0 || season > 999 || episode < 1 || episode > 9999) return null
  return `${season}:${episode}`
}

function entryUrl(kind: ContentKind, identity: ContentIdentity): string {
  if (identity.tag === "imdbid") return `https://www.imdb.com/title/${identity.id}`
  return `https://www.themoviedb.org/${kind === "movie" ? "movie" : "tv"}/${identity.id}`
}

/**
 * Stable opaque revision describing everything Nuvio Bridge reports for an entry.
 * Changing status, episode count or last-watched time produces a new revision.
 */
export function buildRevision(kind: ContentKind, identity: ContentIdentity, status: TrackerStatus, progress: number, lastWatched: number): string {
  const watched = Math.max(0, Math.trunc(lastWatched))
  return `nuvio.v2:${kind}:${identity.tag}:${identity.id}:${status}:${progress}:${watched}`
}

/**
 * Merges Nuvio library, watch progress and optional watch history rows into Caye
 * tracker entries keyed by TMDB ID.
 *
 * Rules:
 * - Only tmdb:<digits> and IMDb tt<digits> content IDs with content_type movie|series are imported.
 * - Library-only titles are "planning".
 * - A movie is "completed" when Nuvio's watch progress reached 90% or watch history
 *   lists it; partial progress makes it "in-progress".
 * - A series is "in-progress" once at least one of its episodes was watched, otherwise
 *   "planning" when it is in the library. A root watch-history marker (no season/episode)
 *   means Nuvio considers the series fully watched, so it completes.
 * - An explicit Nuvio library status (watching/plantowatch/hold/completed/dropped)
 *   wins unless watch activity is newer than the status timestamp.
 * - Series progress is the count of distinct watched episodes (season + episode).
 */
export function buildEntries(input: MappingInput): MappingResult {
  const items = new Map<string, MergedItem>()
  const stats: MappingStats = { movies: 0, series: 0, skippedNonTmdb: 0, skippedInvalid: 0, skippedExamples: [] }

  const noteSkipped = (value: unknown): void => {
    const example = skippedExample(value)
    if (example && !stats.skippedExamples.includes(example) && stats.skippedExamples.length < 3) {
      stats.skippedExamples.push(example)
    }
  }

  const getItem = (kind: ContentKind, identity: ContentIdentity): MergedItem => {
    const key = `${kind}:${identity.tag}:${identity.id}`
    let item = items.get(key)
    if (!item) {
      item = {
        kind,
        identity,
        inLibrary: false,
        lastWatched: 0,
        statusUpdatedAt: 0,
        fullyWatched: false,
        movieStarted: false,
        movieFinished: false,
        historyFinished: false,
        episodes: new Map<string, number>(),
      }
      items.set(key, item)
    }
    return item
  }

  const resolveRow = (raw: unknown): { item: MergedItem; row: Record<string, unknown> } | null => {
    const row = asRecord(raw)
    if (!row) {
      stats.skippedInvalid += 1
      return null
    }
    const rawContentId = contentIdOf(row)
    const identity = parseContentIdentity(rawContentId)
    if (!identity) {
      stats.skippedNonTmdb += 1
      noteSkipped(rawContentId)
      return null
    }
    const kind = parseContentKind(contentKindOf(row))
    if (!kind) {
      stats.skippedInvalid += 1
      return null
    }
    return { item: getItem(kind, identity), row }
  }

  const rowsOf = (value: unknown): unknown[] => (Array.isArray(value) ? value : [])

  for (const raw of rowsOf(input.library)) {
    const resolved = resolveRow(raw)
    if (!resolved) continue
    const { item, row } = resolved
    item.inLibrary = true
    const libraryStatus = parseLibraryStatus(row.status)
    if (libraryStatus) {
      item.libraryStatus = libraryStatus
      item.statusUpdatedAt = statusUpdatedAtOf(row)
    }
    const title = cleanText(row.name ?? row.title, 300)
    if (title) item.title = title
    const poster = httpsUrl(row.poster)
    if (poster) item.poster = poster
    const year = parseYear(row.release_info)
    if (year !== undefined) item.year = year
  }

  for (const raw of rowsOf(input.progress)) {
    const resolved = resolveRow(raw)
    if (!resolved) continue
    const { item, row } = resolved
    const position = finiteNumber(row.position) ?? 0
    const duration = finiteNumber(row.duration) ?? 0
    const lastWatched = finiteNumber(row.last_watched) ?? 0
    if (lastWatched > item.lastWatched) item.lastWatched = lastWatched

    if (item.kind === "movie") {
      if (position > 0) {
        item.movieStarted = true
        if (duration > 0 && position / duration >= MOVIE_COMPLETE_RATIO) {
          item.movieFinished = true
        }
      }
      continue
    }

    const episodeKey = parseEpisodeKey(row.season, row.episode)
    if (episodeKey && position > 0) {
      const previous = item.episodes.get(episodeKey) ?? 0
      if (lastWatched >= previous) item.episodes.set(episodeKey, lastWatched)
    }
  }

  for (const raw of rowsOf(input.history)) {
    const resolved = resolveRow(raw)
    if (!resolved) continue
    const { item, row } = resolved
    const watchedAt = finiteNumber(row.watched_at) ?? 0
    if (watchedAt > item.lastWatched) item.lastWatched = watchedAt

    if (!item.title) {
      const title = cleanText(row.title ?? row.name, 300)
      if (title) item.title = title
    }

    if (item.kind === "movie") {
      item.historyFinished = true
      continue
    }

    if (row.season === null || row.season === undefined) {
      // No season/episode at all: Nuvio's fully-watched root marker for a series.
      if ((row.episode === null || row.episode === undefined) && item.kind === "series") {
        item.fullyWatched = true
      }
      continue
    }
    const episodeKey = parseEpisodeKey(row.season, row.episode)
    if (episodeKey) {
      const previous = item.episodes.get(episodeKey) ?? 0
      if (watchedAt >= previous) item.episodes.set(episodeKey, watchedAt)
    }
  }

  const entries: TrackerEntry[] = []
  for (const item of items.values()) {
    const entry = toEntry(item)
    if (!entry) continue
    entries.push(entry)
    if (item.kind === "movie") stats.movies += 1
    else stats.series += 1
  }

  entries.sort((a, b) => {
    if (a.ref.type !== b.ref.type) return a.ref.type === "movie" ? -1 : 1
    return Number(a.ref.nativeId) - Number(b.ref.nativeId)
  })

  return { entries, stats }
}

function toEntry(item: MergedItem): TrackerEntry | null {
  let inferred: TrackerStatus | null = null
  let progress = 0

  if (item.kind === "movie") {
    if (item.movieFinished || item.historyFinished) inferred = "completed"
    else if (item.movieStarted) inferred = "in-progress"
    else if (item.inLibrary) inferred = "planning"
  } else {
    progress = item.episodes.size
    if (item.fullyWatched) inferred = "completed"
    else if (progress > 0) inferred = "in-progress"
    else if (item.inLibrary) inferred = "planning"
    else if (item.libraryStatus) inferred = item.libraryStatus
  }
  if (!inferred && !item.libraryStatus) return null

  // Nuvio's own clients let newer watch activity override a stale library
  // status: activity after status_updated_at wins over the explicit status.
  const activityNewerThanStatus =
    item.libraryStatus !== undefined && item.lastWatched > item.statusUpdatedAt
  const status: TrackerStatus =
    item.libraryStatus !== undefined && !activityNewerThanStatus
      ? item.libraryStatus
      : (inferred ?? item.libraryStatus!)

  const entry: TrackerEntry = {
    ref: { providerId: TRACKER_PROVIDER_ID, type: item.kind, nativeId: item.identity.id },
    revision: buildRevision(item.kind, item.identity, status, progress, item.lastWatched),
    status,
    ids: { [item.identity.tag]: item.identity.id },
    url: entryUrl(item.kind, item.identity),
  }

  if (status === "completed") {
    const completedAt = Math.max(
      item.libraryStatus === "completed" ? item.statusUpdatedAt : 0,
      item.movieFinished || item.historyFinished || item.fullyWatched ? item.lastWatched : 0,
    )
    // Caye entry dates must be YYYY, YYYY-MM, or YYYY-MM-DD (full datetimes are rejected).
    if (completedAt > 0) entry.completed = new Date(completedAt).toISOString().slice(0, 10)
  }

  if (item.kind === "series") entry.progress = progress
  if (item.title) entry.title = item.title
  if (item.poster) entry.imageUrl = item.poster
  if (item.year !== undefined) entry.year = item.year

  return entry
}
