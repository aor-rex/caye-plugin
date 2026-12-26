import type { TrackerField } from "./caye.ts"

export const PLUGIN_ID = "com.aorrex.nuviobridge"
export const TRACKER_PROVIDER_ID = `${PLUGIN_ID}:tracker`

/**
 * Only fields Nuvio can actually supply. Nuvio exposes no ratings and no episode
 * totals, so ratings, totals and dates are deliberately absent.
 */
export const TRACKER_FIELDS: TrackerField[] = ["status", "progress"]

/** Nuvio's own completion threshold is 90% of the movie duration. */
export const MOVIE_COMPLETE_RATIO = 0.9

export const PUSH_UNSUPPORTED_REASON = "Nuvio Bridge is one-way (Nuvio to Caye) and never writes to Nuvio."
