import type { API, Context } from "./caye.ts"
import { needsAuth } from "./errors.ts"

declare const caye: API

export const MIN_PROFILE_INDEX = 1
export const MAX_PROFILE_INDEX = 6
export const DEFAULT_PROFILE_INDEX = 1

export interface NuvioConfig {
  /** Nuvio account email (trimmed). */
  email: string
  /** Resolved Nuvio account password. Never log or persist this value. */
  password: string
  /** Nuvio profile index, 1 through 6. */
  profileIndex: number
  /** When true, also read Nuvio watch history (off by default). */
  includeHistory: boolean
}

/** Parses the connection's profile choice. Missing/empty falls back to profile 1; garbage is rejected. */
export function parseProfileIndex(raw: unknown): number | null {
  if (raw === undefined || raw === null) return DEFAULT_PROFILE_INDEX
  if (typeof raw === "number") {
    return Number.isInteger(raw) && raw >= MIN_PROFILE_INDEX && raw <= MAX_PROFILE_INDEX ? raw : null
  }
  if (typeof raw !== "string") return null
  const trimmed = raw.trim()
  if (!trimmed) return DEFAULT_PROFILE_INDEX
  if (!/^\d+$/.test(trimmed)) return null
  const value = Number(trimmed)
  return Number.isInteger(value) && value >= MIN_PROFILE_INDEX && value <= MAX_PROFILE_INDEX ? value : null
}

/** Connection boolean fields arrive as "true"/"false" strings; accept native booleans too for tests. */
export function parseBoolean(raw: unknown, fallback: boolean): boolean {
  if (typeof raw === "boolean") return raw
  if (typeof raw !== "string") return fallback
  const value = raw.trim().toLowerCase()
  if (!value) return fallback
  if (value === "true" || value === "1" || value === "yes" || value === "on") return true
  if (value === "false" || value === "0" || value === "no" || value === "off") return false
  return fallback
}

/**
 * Reads and validates the connection settings. Every failure here is something the
 * person fixes by editing the Caye connection, so it is reported as needs-auth.
 */
export async function readConfig(context: Context | null | undefined): Promise<NuvioConfig> {
  const raw =
    context && typeof context === "object" && context.config && typeof context.config === "object"
      ? (context.config as Record<string, unknown>)
      : {}

  const email = typeof raw.email === "string" ? raw.email.trim() : ""
  if (!email) throw needsAuth("Add your Nuvio email to this connection.")
  if (/\s/.test(email) || !email.includes("@")) {
    throw needsAuth("The Nuvio email saved on this connection does not look like an email address.")
  }

  const profileIndex = parseProfileIndex(raw.profile)
  if (profileIndex === null) {
    throw needsAuth(`Choose a Nuvio profile from ${MIN_PROFILE_INDEX} to ${MAX_PROFILE_INDEX} on this connection.`)
  }

  const includeHistory = parseBoolean(raw.watchHistory, false)

  const handle = typeof raw.password === "string" ? raw.password : ""
  if (!handle) throw needsAuth("Add your Nuvio password to this connection.")

  let password = ""
  try {
    password = (await caye.secret(handle)) ?? ""
  } catch {
    throw needsAuth("Caye could not read the saved Nuvio password. Edit this connection and enter it again.")
  }
  if (!password) throw needsAuth("Add your Nuvio password to this connection.")

  return { email, password, profileIndex, includeHistory }
}

/** Stable, non-reversible record key: the hash changes when the email or password changes. */
export async function sessionRecordKey(email: string, password: string): Promise<string> {
  const digest = await caye.crypto.hash({
    algorithm: "sha256",
    data: `${email.trim().toLowerCase()}\n${password}`,
    encoding: "text",
    output: "hex",
  })
  return `nuvio-session:${String(digest.value).slice(0, 40)}`
}
