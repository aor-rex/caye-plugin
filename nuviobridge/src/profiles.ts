import type { API } from "./caye.ts"
import type { ProfilePreference } from "./config.ts"
import { needsAuth, unavailable } from "./errors.ts"

declare const caye: API

export const MIN_PROFILE_INDEX = 1
export const MAX_PROFILE_INDEX = 6

const MAX_PROFILE_NAME_LENGTH = 60
const MAX_CONNECTION_ID_LENGTH = 200
const CACHE_KEY_PREFIX = "nuvio.profiles."
const SELECTION_KEY_PREFIX = "nuvio.profile-choice."
const CACHE_SCHEMA_VERSION = 1

export interface NuvioProfile {
  /** Nuvio's own profile_index (1-6). Gaps are normal when a profile was deleted. */
  index: number
  name: string
}

export interface ProfileCache {
  profiles: NuvioProfile[]
  /** Profile the last connection test or sync actually read. */
  activeIndex: number | null
}

export interface ProfileState extends ProfileCache {
  /** False until the connection has been tested or synced once. */
  loaded: boolean
  error?: string
}

function toProfileIndex(raw: unknown): number | null {
  let value = NaN
  if (typeof raw === "number") value = raw
  else if (typeof raw === "string" && /^\d+$/.test(raw.trim())) value = Number(raw.trim())
  if (!Number.isInteger(value) || value < MIN_PROFILE_INDEX || value > MAX_PROFILE_INDEX) return null
  return value
}

/** Display-safe profile name: single line, trimmed, bounded; falls back to Nuvio's own default label. */
function cleanProfileName(raw: unknown, index: number): string {
  const text = typeof raw === "string" ? raw : ""
  const cleaned = text
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
  if (!cleaned) return `Profile ${index}`
  const characters = Array.from(cleaned)
  return characters.length > MAX_PROFILE_NAME_LENGTH
    ? characters.slice(0, MAX_PROFILE_NAME_LENGTH).join("")
    : cleaned
}

/**
 * Turns Nuvio's `sync_pull_profiles` rows into a stable list ordered by the
 * real profile_index. A brand-new Nuvio account has no stored profiles yet and
 * every official Nuvio client shows an implicit first profile, so mirror that.
 */
export function parseNuvioProfiles(raw: unknown): NuvioProfile[] {
  if (!Array.isArray(raw)) throw unavailable("Nuvio returned an unexpected profile list.")

  const byIndex = new Map<number, NuvioProfile>()
  for (const item of raw) {
    if (typeof item !== "object" || item === null) continue
    const row = item as Record<string, unknown>
    const index = toProfileIndex(row.profile_index)
    if (index === null || byIndex.has(index)) continue
    byIndex.set(index, { index, name: cleanProfileName(row.name, index) })
  }

  if (byIndex.size === 0) {
    if (raw.length === 0) return [{ index: 1, name: "Profile 1" }]
    throw unavailable("Nuvio returned an unexpected profile list.")
  }
  return [...byIndex.values()].sort((a, b) => a.index - b.index)
}

export function formatProfile(profile: NuvioProfile): string {
  return `#${profile.index} ${profile.name}`
}

export function describeProfiles(profiles: NuvioProfile[]): string {
  return profiles.map(formatProfile).join(", ")
}

/**
 * Picks the profile to read: a choice saved from the connection page wins,
 * then the typed connection field (number or name), then the first profile.
 * Any miss is reported with the account's actual profile names and numbers.
 */
export function resolveProfile(
  profiles: NuvioProfile[],
  preference: ProfilePreference,
  savedIndex: number | null,
): NuvioProfile {
  if (savedIndex !== null) {
    const saved = profiles.find((profile) => profile.index === savedIndex)
    if (saved) return saved
  }

  if (preference.kind === "index") {
    const chosen = profiles.find((profile) => profile.index === preference.index)
    if (chosen) return chosen
    throw needsAuth(
      `Nuvio profile ${preference.index} does not exist on this account. Available profiles: ${describeProfiles(profiles)}. Choose a profile on this connection's page or edit the profile field.`,
    )
  }

  if (preference.kind === "name") {
    const wanted = preference.name.toLowerCase()
    const matches = profiles.filter((profile) => profile.name.toLowerCase() === wanted)
    if (matches.length === 1) return matches[0]
    if (matches.length > 1) {
      throw needsAuth(
        `More than one Nuvio profile is named "${preference.name}". Pick the profile by number or on this connection's page. Available profiles: ${describeProfiles(profiles)}.`,
      )
    }
    throw needsAuth(
      `Nuvio profile "${preference.name}" was not found on this account. Available profiles: ${describeProfiles(profiles)}.`,
    )
  }

  return profiles[0]
}

/** Connection IDs become personal-record key suffixes, so keep them short and single-line. */
export function normalizeConnectionId(raw: unknown): string | null {
  if (typeof raw !== "string") return null
  const id = raw.trim()
  if (!id || id.length > MAX_CONNECTION_ID_LENGTH) return null
  if (/[\u0000-\u001f\u007f]/.test(id)) return null
  return id
}

function cacheKey(connectionId: string): string {
  return `${CACHE_KEY_PREFIX}${connectionId}`
}

function selectionKey(connectionId: string): string {
  return `${SELECTION_KEY_PREFIX}${connectionId}`
}

function parseStoredProfiles(raw: unknown): NuvioProfile[] {
  if (!Array.isArray(raw)) return []
  const byIndex = new Map<number, NuvioProfile>()
  for (const item of raw) {
    if (typeof item !== "object" || item === null) continue
    const row = item as Record<string, unknown>
    const index = toProfileIndex(row.index)
    if (index === null || byIndex.has(index) || typeof row.name !== "string") continue
    byIndex.set(index, { index, name: cleanProfileName(row.name, index) })
  }
  return [...byIndex.values()].sort((a, b) => a.index - b.index)
}

function parseCacheText(text: unknown): ProfileCache | null {
  if (typeof text !== "string" || !text) return null
  let data: unknown
  try {
    data = JSON.parse(text)
  } catch {
    return null
  }
  if (typeof data !== "object" || data === null) return null
  const record = data as Record<string, unknown>
  const profiles = parseStoredProfiles(record.profiles)
  if (profiles.length === 0) return null
  const candidate = toProfileIndex(record.activeIndex)
  const activeIndex = candidate !== null && profiles.some((profile) => profile.index === candidate) ? candidate : null
  return { profiles, activeIndex }
}

function parseSelectionText(text: unknown): number | null {
  if (typeof text !== "string" || !text) return null
  let data: unknown
  try {
    data = JSON.parse(text)
  } catch {
    return null
  }
  if (typeof data !== "object" || data === null) return null
  return toProfileIndex((data as Record<string, unknown>).profileIndex)
}

/** Cached Nuvio profile list for the connection page. Failures simply mean "nothing cached yet". */
export async function readProfileCache(connectionId: string): Promise<ProfileCache | null> {
  try {
    const item = await caye.records.get({ key: cacheKey(connectionId), scope: "personal" })
    if (!item || item.value.kind !== "text") return null
    return parseCacheText(item.value.text)
  } catch {
    return null
  }
}

/** Profile chosen on the connection page, if any. Read failures behave as "no saved choice". */
export async function readProfileSelection(connectionId: string): Promise<number | null> {
  try {
    const item = await caye.records.get({ key: selectionKey(connectionId), scope: "personal" })
    if (!item || item.value.kind !== "text") return null
    return parseSelectionText(item.value.text)
  } catch {
    return null
  }
}

/** Best-effort cache of the real profile list so the connection page can show it. */
export async function writeProfileCache(
  connectionId: string,
  profiles: NuvioProfile[],
  activeIndex: number,
): Promise<void> {
  try {
    await caye.records.set({
      key: cacheKey(connectionId),
      value: {
        kind: "text",
        text: JSON.stringify({ v: CACHE_SCHEMA_VERSION, profiles, activeIndex }),
      },
      scope: "personal",
      label: "Nuvio profiles",
      schemaVersion: CACHE_SCHEMA_VERSION,
    })
  } catch {
    // Showing the profile list is a convenience; never fail a sync over it.
  }
}

async function saveProfileSelection(connectionId: string, profileIndex: number): Promise<void> {
  await caye.records.set({
    key: selectionKey(connectionId),
    value: { kind: "text", text: JSON.stringify({ profileIndex }) },
    scope: "personal",
    label: "Nuvio profile choice",
    schemaVersion: 1,
  })
}

/** State shown by the connection page's Nuvio profiles card. */
export async function readProfileState(connectionId: string): Promise<ProfileState> {
  const cache = await readProfileCache(connectionId)
  if (!cache) return { profiles: [], activeIndex: null, loaded: false }
  const saved = await readProfileSelection(connectionId)
  const activeIndex =
    saved !== null && cache.profiles.some((profile) => profile.index === saved) ? saved : cache.activeIndex
  return { profiles: cache.profiles, activeIndex, loaded: true }
}

/** Saves a profile picked on the connection page; the next sync and every later one use it. */
export async function chooseProfile(connectionId: string, profileIndex: number): Promise<ProfileState> {
  const cache = await readProfileCache(connectionId)
  if (!cache) {
    return {
      profiles: [],
      activeIndex: null,
      loaded: false,
      error: "Test or sync this connection once so Caye can read its Nuvio profiles.",
    }
  }
  const current = await readProfileState(connectionId)
  if (!cache.profiles.some((profile) => profile.index === profileIndex)) {
    return {
      ...current,
      error: `Nuvio profile #${profileIndex} is not on this account. Available profiles: ${describeProfiles(cache.profiles)}.`,
    }
  }
  try {
    await saveProfileSelection(connectionId, profileIndex)
  } catch {
    return { ...current, error: "Caye could not save the profile choice. Try again." }
  }
  await writeProfileCache(connectionId, cache.profiles, profileIndex)
  return { profiles: cache.profiles, activeIndex: profileIndex, loaded: true }
}
