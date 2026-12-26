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
  /** Rows whose content_id was not a usable tmdb:<id> pair. */
  skippedNonTmdb: number
  /** Rows with an unusable shape or content_type. */
  skippedInvalid: number
}

export interface MappingResult {
  entries: TrackerEntry[]
  stats: MappingStats
}

interface MergedItem {
  kind: ContentKind
  tmdbId: string
  inLibrary: boolean
  title?: string
  poster?: string
  year?: number
  lastWatched: number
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

/** Nuvio content_id values are "tmdb:<id>" for TMDB-backed items; everything else is skipped in v1. */
export function parseTmdbContentId(value: unknown): string | null {
  if (typeof value !== "string") return null
  const match = /^tmdb:(\d{1,12})$/i.exec(value.trim())
  if (!match) return null
  const id = Number(match[1])
  if (!Number.isSafeInteger(id) || id <= 0) return null
  return String(id)
}

export function parseContentKind(value: unknown): ContentKind | null {
  if (typeof value !== "string") return null
  const kind = value.trim().toLowerCase()
  if (kind === "movie") return "movie"
  if (kind === "series") return "series"
  return null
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

function tmdbPageUrl(kind: ContentKind, tmdbId: string): string {
  return `https://www.themoviedb.org/${kind === "movie" ? "movie" : "tv"}/${tmdbId}`
}

/**
 * Stable opaque revision describing everything Nuvio Bridge reports for an entry.
 * Changing status, episode count or last-watched time produces a new revision.
 */
export function buildRevision(kind: ContentKind, tmdbId: string, status: TrackerStatus, progress: number, lastWatched: number): string {
  const watched = Math.max(0, Math.trunc(lastWatched))
  return `nuvio.v1:${kind}:${tmdbId}:${status}:${progress}:${watched}`
}

/**
 * Merges Nuvio library, watch progress and optional watch history rows into Caye
 * tracker entries keyed by TMDB ID.
 *
 * Rules (approved v1):
 * - Only tmdb:<digits> content IDs with content_type movie|series are imported.
 * - Library-only titles are "planning".
 * - A movie is "completed" when Nuvio's watch progress reached 90% or watch history
 *   lists it; partial progress makes it "in-progress".
 * - A series is "in-progress" once at least one of its episodes was watched, otherwise
 *   "planning" when it is in the library. Series are never inferred complete because
 *   Nuvio exposes no episode totals through these endpoints.
 * - Series progress is the count of distinct watched episodes (season + episode).
 */
export function buildEntries(input: MappingInput): MappingResult {
  const items = new Map<string, MergedItem>()
  const stats: MappingStats = { movies: 0, series: 0, skippedNonTmdb: 0, skippedInvalid: 0 }

  const getItem = (kind: ContentKind, tmdbId: string): MergedItem => {
    const key = `${kind}:${tmdbId}`
    let item = items.get(key)
    if (!item) {
      item = {
        kind,
        tmdbId,
        inLibrary: false,
        lastWatched: 0,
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
    const tmdbId = parseTmdbContentId(row.content_id)
    if (!tmdbId) {
      stats.skippedNonTmdb += 1
      return null
    }
    const kind = parseContentKind(row.content_type)
    if (!kind) {
      stats.skippedInvalid += 1
      return null
    }
    return { item: getItem(kind, tmdbId), row }
  }

  const rowsOf = (value: unknown): unknown[] => (Array.isArray(value) ? value : [])

  for (const raw of rowsOf(input.library)) {
    const resolved = resolveRow(raw)
    if (!resolved) continue
    const { item, row } = resolved
    item.inLibrary = true
    const title = cleanText(row.name, 300)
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
      const title = cleanText(row.title, 300)
      if (title) item.title = title
    }

    if (item.kind === "movie") {
      item.historyFinished = true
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
  let status: TrackerStatus
  let progress = 0

  if (item.kind === "movie") {
    if (item.movieFinished || item.historyFinished) status = "completed"
    else if (item.movieStarted) status = "in-progress"
    else if (item.inLibrary) status = "planning"
    else return null
  } else {
    progress = item.episodes.size
    if (progress > 0) status = "in-progress"
    else if (item.inLibrary) status = "planning"
    else return null
  }

  const entry: TrackerEntry = {
    ref: { providerId: TRACKER_PROVIDER_ID, type: item.kind, nativeId: item.tmdbId },
    revision: buildRevision(item.kind, item.tmdbId, status, progress, item.lastWatched),
    status,
    ids: { tmdbid: item.tmdbId },
    url: tmdbPageUrl(item.kind, item.tmdbId),
  }

  if (item.kind === "series") entry.progress = progress
  if (item.title) entry.title = item.title
  if (item.poster) entry.imageUrl = item.poster
  if (item.year !== undefined) entry.year = item.year

  return entry
}
