import type { API, HTTPInput, HTTPOutput } from "./caye.ts"
import { sessionRecordKey, type NuvioConfig } from "./config.ts"
import { errorCode, isHostInterruption, needsAuth, providerError, rateLimited, unavailable } from "./errors.ts"

declare const caye: API

export const NUVIO_BASE_URL = "https://api.nuvio.tv"

/** Nuvio's public publishable key from the official API documentation (client-safe, not a secret). */
export const NUVIO_PUBLISHABLE_KEY = "sb_publishable_1Clq8rlTVACkdcZuqr6_AD__xUUC_EN"

const REQUEST_TIMEOUT_MS = 15_000
const EXPIRY_MARGIN_MS = 60_000
const SESSION_REJECTED = "Nuvio rejected this session. Check the email and password saved on this connection."

export interface TokenState {
  access: string
  refresh: string
  /** Epoch milliseconds after which the access token should no longer be used. */
  expiresAt: number
}

function headerValue(headers: Record<string, string> | undefined, name: string): string {
  if (!headers) return ""
  const wanted = name.toLowerCase()
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === wanted && typeof value === "string") return value.trim()
  }
  return ""
}

/** Reads Retry-After or X-RateLimit-Reset into whole seconds (default 60). */
export function retryAfterSeconds(headers: Record<string, string> | undefined, now = Date.now()): number {
  const retryAfter = headerValue(headers, "retry-after")
  if (/^\d+$/.test(retryAfter)) return Math.max(1, parseInt(retryAfter, 10))
  if (retryAfter) {
    const at = Date.parse(retryAfter)
    if (Number.isFinite(at) && at > now) return Math.max(1, Math.ceil((at - now) / 1000))
  }
  const reset = headerValue(headers, "x-ratelimit-reset")
  if (reset) {
    const value = Number(reset)
    if (Number.isFinite(value) && value > 0) {
      if (value > 1_000_000_000) {
        // Epoch timestamp: seconds normally, milliseconds for some proxies.
        const at = value > 1_000_000_000_000 ? value : value * 1000
        return Math.max(1, Math.ceil((at - now) / 1000))
      }
      return Math.max(1, Math.ceil(value))
    }
  }
  return 60
}

/** Parses a GoTrue token response ({ access_token, refresh_token, expires_in, ... }). */
export function parseTokenResponse(body: string | undefined, now: number, fallbackRefresh = ""): TokenState | null {
  if (!body) return null
  let data: unknown
  try {
    data = JSON.parse(body)
  } catch {
    return null
  }
  if (typeof data !== "object" || data === null) return null
  const record = data as Record<string, unknown>
  const access = typeof record.access_token === "string" ? record.access_token.trim() : ""
  if (!access) return null
  const refreshRaw = typeof record.refresh_token === "string" ? record.refresh_token.trim() : ""
  const refresh = refreshRaw || fallbackRefresh
  const expiresIn =
    typeof record.expires_in === "number" && Number.isFinite(record.expires_in) && record.expires_in > 0
      ? record.expires_in
      : 3600
  return { access, refresh, expiresAt: now + expiresIn * 1000 }
}

export function parseStoredToken(text: string): TokenState | null {
  if (!text) return null
  let data: unknown
  try {
    data = JSON.parse(text)
  } catch {
    return null
  }
  if (typeof data !== "object" || data === null) return null
  const record = data as Record<string, unknown>
  const access = typeof record.access === "string" ? record.access.trim() : ""
  if (!access) return null
  const refresh = typeof record.refresh === "string" ? record.refresh : ""
  const expiresAt = typeof record.expiresAt === "number" && Number.isFinite(record.expiresAt) ? record.expiresAt : 0
  return { access, refresh, expiresAt }
}

/** Best-effort short message from a PostgREST/GoTrue JSON error body. Never echoes HTML. */
function upstreamErrorDetail(body: string | undefined): string {
  if (!body) return ""
  const text = body.trim()
  if (!text || text.startsWith("<")) return ""
  try {
    const data: unknown = JSON.parse(text)
    if (typeof data === "object" && data !== null) {
      const record = data as Record<string, unknown>
      for (const key of ["message", "msg", "error_description", "error", "hint", "details"]) {
        const value = record[key]
        if (typeof value === "string" && value.trim()) {
          return value.replace(/\s+/g, " ").trim().slice(0, 160)
        }
      }
    }
  } catch {
    // Non-JSON error body: ignore it rather than surfacing arbitrary upstream text.
  }
  return ""
}

/**
 * One Nuvio Cloud API session for a single tracker invocation.
 *
 * Authentication is email + password against the official API. Tokens are cached in
 * a connection-scoped record keyed by a hash of the credentials, refreshed when close
 * to expiry (or after a 401), and replaced by a fresh sign-in when refresh fails.
 * Nuvio Bridge only ever calls read endpoints and the auth token endpoints.
 */
export class NuvioSession {
  private readonly config: NuvioConfig
  private token: TokenState | null = null
  private tokenFresh = false
  private cacheKey: string | null = null

  constructor(config: NuvioConfig) {
    this.config = config
  }

  /** Calls a read-only sync RPC, refreshing auth once on a 401. */
  async rpc(name: string, body?: Record<string, unknown>): Promise<unknown> {
    let response = await this.rpcOnce(name, body)
    if (response.status === 401) {
      if (this.tokenFresh) {
        await this.forgetCachedToken()
        throw needsAuth(SESSION_REJECTED)
      }
      await this.reauthenticate()
      response = await this.rpcOnce(name, body)
      if (response.status === 401) {
        await this.forgetCachedToken()
        throw needsAuth(SESSION_REJECTED)
      }
    }
    return this.readRpcResponse(name, response)
  }

  private async rpcOnce(name: string, body?: Record<string, unknown>): Promise<HTTPOutput> {
    const access = await this.accessToken()
    return this.send("POST", `/rest/v1/rpc/${name}`, { access, body })
  }

  private readRpcResponse(name: string, response: HTTPOutput): unknown {
    if (response.status === 429) throw rateLimited(retryAfterSeconds(response.headers))
    if (response.status === 401) throw needsAuth(SESSION_REJECTED)
    if (response.status < 200 || response.status >= 300) {
      const detail = upstreamErrorDetail(response.body)
      throw unavailable(`Nuvio request ${name} failed (HTTP ${response.status})${detail ? `: ${detail}` : "."}`)
    }
    const text = (response.body ?? "").trim()
    if (!text) return null
    try {
      return JSON.parse(text) as unknown
    } catch {
      throw unavailable(`Nuvio returned an unreadable response to ${name}.`)
    }
  }

  private async accessToken(): Promise<string> {
    const now = Date.now()
    if (this.token && this.token.expiresAt > now + EXPIRY_MARGIN_MS) return this.token.access

    const cached = await this.readCachedToken()
    if (cached && cached.expiresAt > now + EXPIRY_MARGIN_MS) {
      this.token = cached
      this.tokenFresh = false
      return cached.access
    }

    this.token = null
    this.tokenFresh = false
    if (cached && cached.refresh) {
      const refreshed = await this.tryRefresh(cached.refresh)
      if (refreshed) {
        this.token = refreshed
        this.tokenFresh = true
        await this.persistToken(refreshed)
        return refreshed.access
      }
    }
    const token = await this.signIn()
    return token.access
  }

  /** Called after a cached token was rejected with 401: refresh, or sign in again. */
  private async reauthenticate(): Promise<void> {
    const current = this.token ?? (await this.readCachedToken())
    this.token = null
    this.tokenFresh = false
    if (current && current.refresh) {
      const refreshed = await this.tryRefresh(current.refresh)
      if (refreshed) {
        this.token = refreshed
        this.tokenFresh = true
        await this.persistToken(refreshed)
        return
      }
    }
    await this.signIn()
  }

  private async signIn(): Promise<TokenState> {
    const response = await this.send("POST", "/auth/v1/token?grant_type=password", {
      body: { email: this.config.email, password: this.config.password },
    })
    if (response.status === 429) throw rateLimited(retryAfterSeconds(response.headers))
    if (response.status === 400 || response.status === 401 || response.status === 403 || response.status === 422) {
      throw needsAuth("Nuvio did not accept the email or password saved on this connection. Edit the connection and try again.")
    }
    if (response.status < 200 || response.status >= 300) {
      throw unavailable(`Nuvio sign-in failed (HTTP ${response.status}).`)
    }
    const token = parseTokenResponse(response.body, Date.now())
    if (!token) throw unavailable("Nuvio sign-in returned an unexpected response.")
    this.token = token
    this.tokenFresh = true
    await this.persistToken(token)
    return token
  }

  private async tryRefresh(refreshToken: string): Promise<TokenState | null> {
    const response = await this.send("POST", "/auth/v1/token?grant_type=refresh_token", {
      body: { refresh_token: refreshToken },
    })
    if (response.status === 429) throw rateLimited(retryAfterSeconds(response.headers))
    if (response.status < 200 || response.status >= 300) return null
    return parseTokenResponse(response.body, Date.now(), refreshToken)
  }

  private async send(
    method: string,
    path: string,
    options: { access?: string; body?: Record<string, unknown> },
  ): Promise<HTTPOutput> {
    const headers: Record<string, string> = {
      Accept: "application/json",
      apikey: NUVIO_PUBLISHABLE_KEY,
    }
    if (options.access) headers.Authorization = `Bearer ${options.access}`
    let body: string | undefined
    if (options.body !== undefined) {
      headers["Content-Type"] = "application/json"
      body = JSON.stringify(options.body)
    }

    const input: HTTPInput = {
      url: `${NUVIO_BASE_URL}${path}`,
      method,
      headers,
      timeoutMs: REQUEST_TIMEOUT_MS,
      redirect: "follow",
    }
    if (body !== undefined) input.body = body

    let response: HTTPOutput
    try {
      response = await caye.http(input)
    } catch (error) {
      if (isHostInterruption(error)) throw error
      if (errorCode(error) === "rate_limited") {
        throw providerError("rate-limited", "Caye is busy right now. Nuvio will be retried shortly.", { retry_after: 1 })
      }
      throw unavailable("Nuvio did not answer. Check this server's connection and try again.")
    }
    if (!response || typeof response.status !== "number") throw unavailable("Nuvio did not answer.")
    return response
  }

  private async recordKey(): Promise<string> {
    if (!this.cacheKey) this.cacheKey = await sessionRecordKey(this.config.email, this.config.password)
    return this.cacheKey
  }

  private async readCachedToken(): Promise<TokenState | null> {
    try {
      const record = await caye.records.get({ key: await this.recordKey(), scope: "connection" })
      const value = record ? record.value : undefined
      if (!value || value.kind !== "text") return null
      return parseStoredToken(value.text)
    } catch {
      return null
    }
  }

  private async persistToken(token: TokenState): Promise<void> {
    try {
      await caye.records.set({
        key: await this.recordKey(),
        value: { kind: "text", text: JSON.stringify(token) },
        scope: "connection",
        label: "Nuvio session",
        schemaVersion: 1,
      })
    } catch {
      // Caching only saves a sign-in on the next call; never fail a sync over it.
    }
  }

  private async forgetCachedToken(): Promise<void> {
    this.token = null
    this.tokenFresh = false
    try {
      await caye.records.delete({ key: await this.recordKey(), scope: "connection" })
    } catch {
      // Already gone or records unavailable.
    }
  }
}
