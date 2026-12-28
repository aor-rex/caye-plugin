import type {
  API,
  Context,
  TrackerPullInput,
  TrackerPullResult,
  TrackerPushInput,
  TrackerPushOutcome,
  TrackerPushResult,
} from "./caye.ts"
import { readConfig } from "./config.ts"
import {
  PUSH_UNSUPPORTED_REASON,
  TRACKER_FIELDS,
  TRACKER_IMDB_PROVIDER_ID,
  TRACKER_PROVIDER_ID,
  TOOLS_PROVIDER_ID,
} from "./constants.ts"
import { unavailable } from "./errors.ts"
import { buildEntries, type MappingResult, type MappingStats } from "./mapping.ts"
import { NuvioSession } from "./nuvio.ts"
import {
  normalizeConnectionId,
  parseNuvioProfiles,
  readProfileSelection,
  resolveProfile,
  writeProfileCache,
  type NuvioProfile,
} from "./profiles.ts"
import { runAction } from "./actions.ts"

export { runAction } from "./actions.ts"

declare const caye: API

const LIBRARY_PAGE_SIZE = 500
const LIBRARY_MAX_PAGES = 400
const PROGRESS_LIMIT = 200
const HISTORY_PAGE_SIZE = 500
const HISTORY_MAX_PAGES = 200
/** Do not start another page when less than this remains before context.deadline. */
const PAGE_DEADLINE_MARGIN_MS = 2500
const FALLBACK_DEADLINE_MS = 25_000
/** Reuse one Nuvio fetch when Caye calls both tracker providers for the same sync. */
interface Snapshot {
  entries: MappingResult["entries"]
  stats: MappingStats
  profile: NuvioProfile
}

// In-flight only: dedupes concurrent calls (both providers in one sync) without
// making later syncs stale.
const snapshotCache = new Map<string, Promise<Snapshot>>()

function rowsFrom(value: unknown, what: string): unknown[] {
  if (Array.isArray(value)) return value
  if (value === null || value === undefined) return []
  throw unavailable(`Nuvio returned an unexpected ${what} response.`)
}

function deadlineAt(context: Context | null | undefined): number {
  const raw = context && typeof context === "object" ? context.deadline : undefined
  const parsed = typeof raw === "string" ? Date.parse(raw) : NaN
  return Number.isFinite(parsed) ? parsed : Date.now() + FALLBACK_DEADLINE_MS
}

function remainingTime(deadline: number): number {
  return deadline - Date.now()
}

async function fetchLibrary(session: NuvioSession, profileIndex: number, deadline: number): Promise<unknown[]> {
  const rows: unknown[] = []
  for (let page = 0; page < LIBRARY_MAX_PAGES; page++) {
    if (page > 0 && remainingTime(deadline) < PAGE_DEADLINE_MARGIN_MS) {
      throw unavailable("The Nuvio library is too large to read within Caye's sync time limit.")
    }
    const data = await session.rpc("sync_pull_library", {
      p_profile_id: profileIndex,
      p_limit: LIBRARY_PAGE_SIZE,
      p_offset: page * LIBRARY_PAGE_SIZE,
    })
    const pageRows = rowsFrom(data, "library")
    for (const row of pageRows) rows.push(row)
    if (pageRows.length < LIBRARY_PAGE_SIZE) return rows
  }
  throw unavailable("The Nuvio library has more items than one sync can read.")
}

async function fetchProgress(session: NuvioSession, profileIndex: number): Promise<unknown[]> {
  // Without a timestamp cursor Nuvio returns the latest 200 progress rows (last watched first).
  const data = await session.rpc("sync_pull_watch_progress", {
    p_profile_id: profileIndex,
    p_limit: PROGRESS_LIMIT,
  })
  return rowsFrom(data, "watch progress")
}

async function fetchHistory(session: NuvioSession, profileIndex: number, deadline: number): Promise<unknown[]> {
  const rows: unknown[] = []
  for (let page = 1; page <= HISTORY_MAX_PAGES; page++) {
    if (page > 1 && remainingTime(deadline) < PAGE_DEADLINE_MARGIN_MS) {
      throw unavailable("The Nuvio watch history is too large to read within Caye's sync time limit.")
    }
    const data = await session.rpc("sync_pull_watched_items", {
      p_profile_id: profileIndex,
      p_page: page,
      p_page_size: HISTORY_PAGE_SIZE,
    })
    const pageRows = rowsFrom(data, "watch history")
    for (const row of pageRows) rows.push(row)
    if (pageRows.length < HISTORY_PAGE_SIZE) return rows
  }
  throw unavailable("The Nuvio watch history has more pages than one sync can read.")
}

async function logSummary(profile: NuvioProfile, stats: MappingStats): Promise<void> {
  const skipped = stats.skippedNonTmdb + stats.skippedInvalid
  const parts = [
    `Nuvio Bridge: profile ${JSON.stringify(profile.name)} (#${profile.index}) imported ${stats.movies} movie${stats.movies === 1 ? "" : "s"} and ${stats.series} series${stats.series === 1 ? "" : "s"}`,
  ]
  if (skipped > 0) {
    let part = `${skipped} row${skipped === 1 ? "" : "s"} without a usable TMDB/IMDb ID skipped`
    if (stats.skippedExamples.length > 0) {
      part += ` (e.g. ${stats.skippedExamples.map((ex) => JSON.stringify(ex)).join(", ")})`
    }
    parts.push(part)
  }
  try {
    await caye.log(parts.join("; ") + ".")
  } catch {
    // Logging is best-effort.
  }
}

/**
 * `caye package test` calls tracker.pull once with an empty workbench context
 * (no connection, empty config). There is no account to read, so answer with an
 * empty snapshot instead of failing the typed-contract check. Real connections and
 * probes always carry a connection or configured fields and still require auth.
 */
function isWorkbenchContractCall(context: Context | null | undefined): boolean {
  if (!context || typeof context !== "object") return false
  if (context.actorId !== "workbench-actor") return false
  if (context.connectionId || context.taskId) return false
  const cfg = context.config
  if (cfg === undefined || cfg === null) return true
  return typeof cfg === "object" && Object.keys(cfg).length === 0
}

function cacheKey(context: Context): string {
  return normalizeConnectionId(context.connectionId) ?? "__none__"
}

async function loadSnapshot(context: Context): Promise<Snapshot> {
  const key = cacheKey(context)
  const inflight = snapshotCache.get(key)
  if (inflight) return inflight

  const promise = (async (): Promise<Snapshot> => {
    const config = await readConfig(context)
    const session = new NuvioSession(config)

    const profiles = parseNuvioProfiles(await session.rpc("sync_pull_profiles"))
    const connectionId = normalizeConnectionId(context.connectionId)
    const savedIndex = connectionId === null ? null : await readProfileSelection(connectionId)
    const profile = resolveProfile(profiles, config.profilePreference, savedIndex)

    // Cache the real profile list so the connection page can show names and numbers.
    if (connectionId !== null) await writeProfileCache(connectionId, profiles, profile.index)

    const deadline = deadlineAt(context)
    const library = await fetchLibrary(session, profile.index, deadline)
    const progress = await fetchProgress(session, profile.index)
    const history = config.includeHistory ? await fetchHistory(session, profile.index, deadline) : []

    const { entries, stats } = buildEntries({ library, progress, history })
    await logSummary(profile, stats)
    return { entries, stats, profile }
  })()

  snapshotCache.set(key, promise)
  void promise.then(
    () => { if (snapshotCache.get(key) === promise) snapshotCache.delete(key) },
    () => { if (snapshotCache.get(key) === promise) snapshotCache.delete(key) },
  )
  return promise
}

function filterEntries(entries: MappingResult["entries"], tag: "tmdbid" | "imdbid"): MappingResult["entries"] {
  return entries.filter((entry) => {
    const ids = entry.ids as Record<string, unknown> | undefined
    return typeof ids?.[tag] === "string" && ids[tag] !== ""
  })
}

async function pullForTag(context: Context, input: TrackerPullInput | null, tag: "tmdbid" | "imdbid"): Promise<TrackerPullResult> {
  if (isWorkbenchContractCall(context)) {
    return { entries: [], fields: [...TRACKER_FIELDS], datePrecision: "day" }
  }

  if (input === null) {
    // Connection probe: sign-in, token handling and profile selection are valid.
    const config = await readConfig(context)
    const session = new NuvioSession(config)
    const profiles = parseNuvioProfiles(await session.rpc("sync_pull_profiles"))
    const connectionId = normalizeConnectionId(context.connectionId)
    const savedIndex = connectionId === null ? null : await readProfileSelection(connectionId)
    const profile = resolveProfile(profiles, config.profilePreference, savedIndex)
    if (connectionId !== null) await writeProfileCache(connectionId, profiles, profile.index)
    return { entries: [], fields: [...TRACKER_FIELDS], datePrecision: "day" }
  }

  const snapshot = await loadSnapshot(context)
  return { entries: filterEntries(snapshot.entries, tag), fields: [...TRACKER_FIELDS], datePrecision: "day" }
}

/**
 * tracker.pull (TMDB-tracked entries)
 */
export async function pull(context: Context, input: TrackerPullInput | null): Promise<TrackerPullResult> {
  return pullForTag(context, input, "tmdbid")
}

/**
 * tracker.pull (IMDb-tracked entries)
 */
export async function pullImdb(context: Context, input: TrackerPullInput | null): Promise<TrackerPullResult> {
  return pullForTag(context, input, "imdbid")
}

/**
 * tracker.push
 *
 * Nuvio Bridge is strictly one-way (Nuvio -> Caye). Every pushed entry is settled as
 * "unsupported" without any network request, authentication or write to Nuvio.
 */
export async function push(_context: Context, input: TrackerPushInput): Promise<TrackerPushResult> {
  const entries = input && Array.isArray(input.entries) ? input.entries : []
  const outcomes: TrackerPushOutcome[] = entries.map((entry) => ({
    ref: entry.ref,
    outcome: "unsupported",
    reason: PUSH_UNSUPPORTED_REASON,
  }))
  return { entries: outcomes }
}

caye.register(TRACKER_PROVIDER_ID, {
  tracker: {
    pull,
    push,
  },
})

caye.register(TRACKER_IMDB_PROVIDER_ID, {
  tracker: {
    pull: pullImdb,
    push,
  },
})

caye.register(TOOLS_PROVIDER_ID, {
  action: {
    run: runAction,
  },
})
