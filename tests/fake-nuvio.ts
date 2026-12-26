import { NUVIO_PUBLISHABLE_KEY } from "../src/nuvio.ts"
import { jsonResponse, type MockResponse, type RecordedRequest } from "./mock-caye.ts"

export type FakeRow = Record<string, unknown>

/**
 * In-memory imitation of the documented Nuvio Cloud API (auth + read-only sync RPCs).
 * It enforces the publishable apikey header, bearer tokens and refresh-token rotation.
 */
export class FakeNuvio {
  email = "viewer@example.com"
  password = "hunter2-password"
  expiresIn = 3600
  profiles: FakeRow[] = [
    { id: "profile-1", user_id: "user-1", profile_index: 1, name: "Main" },
    { id: "profile-2", user_id: "user-1", profile_index: 2, name: "Kids" },
  ]
  library: FakeRow[] = []
  progress: FakeRow[] = []
  history: FakeRow[] = []
  signIns = 0
  refreshes = 0
  tokenCounter = 0
  validAccess = new Set<string>()
  validRefresh = new Set<string>()
  rpcCalls: Array<{ name: string; body: any; access: string; headers: Record<string, string> }> = []
  authBodies: Array<{ grant: string; body: any }> = []
  override: ((request: RecordedRequest, fake: FakeNuvio, path: string, body: any) => MockResponse | undefined) | null = null

  issueTokens(): FakeRow {
    this.tokenCounter += 1
    const access = `access-${this.tokenCounter}`
    const refresh = `refresh-${this.tokenCounter}`
    this.validAccess.add(access)
    this.validRefresh.add(refresh)
    return {
      access_token: access,
      token_type: "bearer",
      expires_in: this.expiresIn,
      refresh_token: refresh,
      user: { id: "user-1", email: this.email },
    }
  }

  /** Makes every previously issued access token fail with 401, as if it expired server-side. */
  revokeAccessTokens(): void {
    this.validAccess.clear()
  }

  handle = (request: RecordedRequest): MockResponse => {
    const url = new URL(request.url)
    const path = url.pathname
    const headers: Record<string, string> = {}
    for (const [key, value] of Object.entries(request.headers ?? {})) headers[key.toLowerCase()] = value
    let body: any
    if (request.body !== undefined) {
      try {
        body = JSON.parse(request.body)
      } catch {
        body = undefined
      }
    }

    if (url.origin !== "https://api.nuvio.tv") return jsonResponse(599, { message: "unexpected host" })
    if (headers["apikey"] !== NUVIO_PUBLISHABLE_KEY) {
      return jsonResponse(401, { message: "No API key found in request" })
    }

    if (path === "/auth/v1/token" && request.method === "POST") {
      const grant = url.searchParams.get("grant_type") ?? ""
      this.authBodies.push({ grant, body })
      const customAuth = this.override?.(request, this, path, body)
      if (customAuth) return customAuth
      if (grant === "password") {
        if (body?.email !== this.email || body?.password !== this.password) {
          return jsonResponse(400, { code: 400, error_code: "invalid_credentials", msg: "Invalid login credentials" })
        }
        this.signIns += 1
        return jsonResponse(200, this.issueTokens())
      }
      if (grant === "refresh_token") {
        const token = typeof body?.refresh_token === "string" ? body.refresh_token : ""
        if (!this.validRefresh.has(token)) {
          return jsonResponse(400, { code: 400, error_code: "invalid_grant", msg: "Invalid Refresh Token" })
        }
        this.validRefresh.delete(token)
        this.refreshes += 1
        return jsonResponse(200, this.issueTokens())
      }
      return jsonResponse(400, { message: "unsupported grant type" })
    }

    if (path.startsWith("/rest/v1/rpc/")) {
      if (request.method !== "POST") return jsonResponse(405, { message: "method not allowed" })
      const name = path.slice("/rest/v1/rpc/".length)
      const authorization = headers["authorization"] ?? ""
      const access = authorization.startsWith("Bearer ") ? authorization.slice("Bearer ".length) : ""
      this.rpcCalls.push({ name, body, access, headers })
      const customRpc = this.override?.(request, this, path, body)
      if (customRpc) return customRpc
      if (!access || !this.validAccess.has(access)) {
        return jsonResponse(401, { code: "PGRST301", message: "JWT expired" })
      }
      return this.rpc(name, body)
    }

    return jsonResponse(404, { message: "not found" })
  }

  rpc(name: string, body: any): MockResponse {
    switch (name) {
      case "sync_pull_profiles":
        return jsonResponse(200, this.profiles)
      case "sync_pull_library": {
        const profile = Number(body?.p_profile_id ?? 1)
        const limit = Number(body?.p_limit ?? 500)
        const offset = Number(body?.p_offset ?? 0)
        const rows = this.library.filter((row) => this.forProfile(row, profile))
        return jsonResponse(200, rows.slice(offset, offset + limit))
      }
      case "sync_pull_watch_progress": {
        const profile = Number(body?.p_profile_id ?? 1)
        const limit = Number(body?.p_limit ?? 200)
        const rows = this.progress.filter((row) => this.forProfile(row, profile))
        return jsonResponse(200, rows.slice(0, limit))
      }
      case "sync_pull_watched_items": {
        const profile = Number(body?.p_profile_id ?? 1)
        const page = Number(body?.p_page ?? 1)
        const size = Number(body?.p_page_size ?? 500)
        const rows = this.history.filter((row) => this.forProfile(row, profile))
        return jsonResponse(200, rows.slice((page - 1) * size, page * size))
      }
      default:
        return jsonResponse(404, { message: `function ${name} not found` })
    }
  }

  forProfile(row: FakeRow, profile: number): boolean {
    return row.profile_id === undefined || row.profile_id === null || Number(row.profile_id) === profile
  }

  callsTo(name: string): Array<{ name: string; body: any; access: string; headers: Record<string, string> }> {
    return this.rpcCalls.filter((call) => call.name === name)
  }
}
