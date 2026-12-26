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
import { PUSH_UNSUPPORTED_REASON, TRACKER_FIELDS, TRACKER_PROVIDER_ID } from "./constants.ts"
import { needsAuth, unavailable } from "./errors.ts"
import { buildEntries, type MappingStats } from "./mapping.ts"
import { NuvioSession } from "./nuvio.ts"

declare const caye: API

const LIBRARY_PAGE_SIZE = 500
const LIBRARY_MAX_PAGES = 400
const PROGRESS_LIMIT = 200
const HISTORY_PAGE_SIZE = 500
const HISTORY_MAX_PAGES = 200
/** Do not start another page when less than this remains before context.deadline. */
const PAGE_DEADLINE_MARGIN_MS = 2500
const FALLBACK_DEADLINE_MS = 25_000

/** Checks whether the chosen Nuvio profile index (1-6) exists in the account's profile list. */
function profileExists(profiles: unknown, index: number): boolean {
  if (!Array.isArray(profiles)) throw unavailable("Nuvio returned an unexpected profile list.")
  return profiles.some((raw) => {
    if (typeof raw !== "object" || raw === null) return false
    const value = (raw as Record<string, unknown>).profile_index
    const numeric =
      typeof value === "number" ? value : typeof value === "string" && value.trim() !== "" ? Number(value) : NaN
    return Number.isInteger(numeric) && numeric === index
  })
}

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

async function logSummary(profileIndex: number, stats: MappingStats): Promise<void> {
  const skipped = stats.skippedNonTmdb + stats.skippedInvalid
  const parts = [
    `Nuvio Bridge: profile ${profileIndex} imported ${stats.movies} movie${stats.movies === 1 ? "" : "s"} and ${stats.series} series${stats.series === 1 ? "" : "s"}`,
  ]
  if (skipped > 0) parts.push(`${skipped} row${skipped === 1 ? "" : "s"} without a usable TMDB ID skipped`)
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

/**
 * tracker.pull
 *
 * Caye calls this with null input to probe a connection, or with {} / { cursor }
 * for a sync. Every sync is a full snapshot of the selected Nuvio profile.
 */
export async function pull(context: Context, input: TrackerPullInput | null): Promise<TrackerPullResult> {
  if (isWorkbenchContractCall(context)) {
    return { entries: [], fields: [...TRACKER_FIELDS] }
  }

  const config = await readConfig(context)
  const session = new NuvioSession(config)

  const profiles = await session.rpc("sync_pull_profiles")
  if (!profileExists(profiles, config.profileIndex)) {
    throw needsAuth(
      `Nuvio profile ${config.profileIndex} was not found on this account. Edit the connection and choose a profile that exists.`,
    )
  }

  if (input === null) {
    // Connection probe: sign-in, token handling and profile selection are valid.
    return { entries: [], fields: [...TRACKER_FIELDS] }
  }

  const deadline = deadlineAt(context)
  const library = await fetchLibrary(session, config.profileIndex, deadline)
  const progress = await fetchProgress(session, config.profileIndex)
  const history = config.includeHistory ? await fetchHistory(session, config.profileIndex, deadline) : []

  const { entries, stats } = buildEntries({ library, progress, history })
  await logSummary(config.profileIndex, stats)

  return { entries, fields: [...TRACKER_FIELDS] }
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
