import { createHash } from "node:crypto"

export interface RecordedRequest {
  url: string
  method: string
  headers: Record<string, string>
  body?: string
}

export interface MockResponse {
  status: number
  headers?: Record<string, string>
  body?: string
}

export type HttpResponder = (request: RecordedRequest, api: MockCayeApi) => MockResponse | Promise<MockResponse>

export function jsonResponse(status: number, data: unknown, headers: Record<string, string> = {}): MockResponse {
  return { status, headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(data) }
}

export function providerFailure(code: string, message = "failure", extra: Record<string, unknown> = {}): Error {
  return Object.assign(new Error(message), { code, ...extra })
}

/** In-memory stand-in for the `caye` host global, with only the APIs this plugin uses. */
export class MockCayeApi {
  requests: RecordedRequest[] = []
  recordStore = new Map<
    string,
    { key: string; revision: string; value: unknown; label?: string; schemaVersion?: number; scope?: string }
  >()
  recordGets: string[] = []
  recordSets: string[] = []
  recordDeletes: string[] = []
  logs: string[] = []
  secrets: Record<string, string> = { "secret:pw": "hunter2-password" }
  providers = new Map<string, { tracker?: { pull: Function; push: Function }; action?: { run: Function } }>()
  responder: HttpResponder = () => ({ status: 500, body: "" })
  failRecordReads = false
  failRecordWrites = false
  failRecordDeletes = false
  secretError: unknown = null
  revisionCounter = 0

  async http(input: { url: string; method?: string; headers?: Record<string, string>; body?: string }): Promise<{
    status: number
    headers: Record<string, string>
    body?: string
  }> {
    const request: RecordedRequest = {
      url: input.url,
      method: input.method ?? "GET",
      headers: { ...(input.headers ?? {}) },
      body: input.body,
    }
    this.requests.push(request)
    const response = await this.responder(request, this)
    return { status: response.status, headers: response.headers ?? {}, body: response.body }
  }

  async secret(handle: string): Promise<string> {
    if (this.secretError) throw this.secretError
    if (!(handle in this.secrets)) throw providerFailure("not_found", "secret not found")
    return this.secrets[handle]
  }

  crypto = {
    hash: async (input: { algorithm: string; data: string; encoding?: string; output?: string }): Promise<{ value: string }> => {
      if (input.encoding && input.encoding !== "text") {
        throw new Error(`mock hash only supports text input, got ${input.encoding}`)
      }
      const digest = createHash(input.algorithm).update(input.data, "utf8")
      return { value: digest.digest(input.output === "base64" ? "base64" : "hex") }
    },
  }

  records = {
    get: async (input: { key: string; scope?: string }): Promise<unknown> => {
      this.recordGets.push(input.key)
      if (this.failRecordReads) throw providerFailure("capability_unsupported", "records unavailable")
      const item = this.recordStore.get(input.key)
      if (!item) throw providerFailure("not_found", "record not found")
      return { ...item }
    },
    set: async (input: {
      key: string
      value: unknown
      scope?: string
      label?: string
      schemaVersion?: number
    }): Promise<unknown> => {
      this.recordSets.push(input.key)
      if (this.failRecordWrites) throw providerFailure("capability_unsupported", "records unavailable")
      this.revisionCounter += 1
      const stored = {
        key: input.key,
        revision: String(this.revisionCounter),
        value: input.value,
        label: input.label,
        schemaVersion: input.schemaVersion,
        scope: input.scope,
      }
      this.recordStore.set(input.key, stored)
      return { ...stored }
    },
    delete: async (input: { key: string; scope?: string }): Promise<void> => {
      this.recordDeletes.push(input.key)
      if (this.failRecordDeletes) throw providerFailure("capability_unsupported", "records unavailable")
      if (!this.recordStore.has(input.key)) throw providerFailure("not_found", "record not found")
      this.recordStore.delete(input.key)
    },
  }

  log = async (message: string): Promise<void> => {
    this.logs.push(message)
  }

  register(
    providerId: string,
    provider: { tracker?: { pull: Function; push: Function }; action?: { run: Function } },
  ): void {
    this.providers.set(providerId, provider)
  }

  reset(): void {
    this.requests = []
    this.recordStore.clear()
    this.recordGets = []
    this.recordSets = []
    this.recordDeletes = []
    this.logs = []
    this.recordStore.clear()
    this.failRecordReads = false
    this.failRecordWrites = false
    this.failRecordDeletes = false
    this.secretError = null
    this.revisionCounter = 0
  }
}
