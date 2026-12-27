import type { API, Context } from "./caye.ts"
import { needsAuth } from "./errors.ts"

declare const caye: API

export type ProfilePreference =
  | { kind: "auto" }
  | { kind: "index"; index: number }
  | { kind: "name"; name: string }

export const MIN_PROFILE_INDEX = 1
export const MAX_PROFILE_INDEX = 6
const MAX_TYPED_PROFILE_NAME_LENGTH = 100

export interface NuvioConfig {
  /** Nuvio account email (trimmed). */
  email: string
  /** Resolved Nuvio account password. Never log or persist this value. */
  password: string
  /** Profile typed on the connection (number 1-6 or name); "auto" uses the first profile. */
  profilePreference: ProfilePreference
  /** When true, also read Nuvio watch history (off by default). */
  includeHistory: boolean
}

/**
 * Parses the optional profile field. Blank means "first profile" (or the profile
 * picked on the connection page); digits are a profile number; anything else is
 * treated as a profile name and matched after Nuvio's real profile list is loaded.
 */
export function parseProfilePreference(raw: unknown): ProfilePreference | null {
  if (raw === undefined || raw === null) return { kind: "auto" }
  if (typeof raw === "number") {
    return Number.isInteger(raw) && raw >= MIN_PROFILE_INDEX && raw <= MAX_PROFILE_INDEX
      ? { kind: "index", index: raw }
      : null
  }
  if (typeof raw !== "string") return null
  const trimmed = raw.trim()
  if (!trimmed) return { kind: "auto" }
  if (/^\d+$/.test(trimmed)) {
    const value = Number(trimmed)
    return value >= MIN_PROFILE_INDEX && value <= MAX_PROFILE_INDEX ? { kind: "index", index: value } : null
  }
  if (trimmed.length > MAX_TYPED_PROFILE_NAME_LENGTH || /[\u0000-\u001f\u007f]/.test(trimmed)) return null
  return { kind: "name", name: trimmed }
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

  const profilePreference = parseProfilePreference(raw.profile)
  if (profilePreference === null) {
    throw needsAuth("Enter a Nuvio profile name or number from 1 to 6 on this connection, or leave the profile field blank.")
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

  return { email, password, profilePreference, includeHistory }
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
