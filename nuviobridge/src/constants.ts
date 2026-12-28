import type { TrackerField } from "./caye.ts"

export const PLUGIN_ID = "com.aorrex.nuviobridge"
export const TRACKER_PROVIDER_ID = `${PLUGIN_ID}:tracker`
export const TRACKER_IMDB_PROVIDER_ID = `${PLUGIN_ID}:tracker-imdb`
export const TOOLS_PROVIDER_ID = `${PLUGIN_ID}:tools`
export const LIST_PROFILES_ACTION_ID = `${PLUGIN_ID}:profiles`
export const SELECT_PROFILE_ACTION_ID = `${PLUGIN_ID}:select-profile`

/**
 * Only fields Nuvio can actually supply. Nuvio exposes no ratings and no episode
 * totals, so ratings and totals are deliberately absent. Completion dates come
 * from watch history timestamps and Nuvio's own status timestamps.
 */
export const TRACKER_FIELDS: TrackerField[] = ["status", "progress", "completed"]

/** Nuvio's own completion threshold is 90% of the movie duration. */
export const MOVIE_COMPLETE_RATIO = 0.9

export const PUSH_UNSUPPORTED_REASON = "Nuvio Bridge is one-way (Nuvio to Caye) and never writes to Nuvio."
