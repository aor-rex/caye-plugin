// Minimal local declarations for the Caye plugin SDK host surface this plugin uses.
// Caye does not publish an npm SDK package, so the contract lives here.

export type TrackerStatus = "planning" | "in-progress" | "paused" | "completed" | "dropped"

export type TrackerField = "status" | "rating" | "progress" | "started" | "completed" | "repeats"

export interface Ref {
  providerId: string
  type: string
  nativeId: string
  scope?: string
}

export interface TrackerEntry {
  ref: Ref
  revision: string
  status?: TrackerStatus
  rating?: number
  progress?: number
  total?: number
  repeats?: number
  started?: string
  completed?: string
  title?: string
  altTitles?: string[]
  details?: string[]
  imageUrl?: string
  url?: string
  year?: number
  ids?: Record<string, string>
}

export interface TrackerPullInput {
  cursor?: string
}

export interface TrackerPullResult {
  entries: TrackerEntry[]
  cursor?: string
  fields: TrackerField[]
  ratingStep?: number
  ratingMax?: number
  datePrecision?: "day" | "month" | "year"
  skipped?: string[]
  pushBatch?: number
}

export interface TrackerPushEntry {
  ref: Ref
  baseRevision: string
  fields: Partial<Record<TrackerField, string | number | null>>
  ids?: Record<string, string>
}

export interface TrackerPushInput {
  key: string
  entries: TrackerPushEntry[]
}

export type TrackerPushOutcome =
  | { ref: Ref; outcome: "applied"; revision: string }
  | { ref: Ref; outcome: "conflict"; remote: TrackerEntry }
  | { ref: Ref; outcome: "unsupported"; reason?: string }
  | { ref: Ref; outcome: "unknown"; reason?: string }
  | { ref: Ref; outcome: "skipped" }

export interface TrackerPushResult {
  entries: TrackerPushOutcome[]
}

export type ProviderErrorCode = "needs-auth" | "rate-limited" | "unavailable" | "unsupported" | "challenge"

export interface ProviderError extends Error {
  code: ProviderErrorCode
  retry_after?: number
  url?: string
}

export interface Context {
  pluginId: string
  version: string
  actorId: string
  connectionId?: string
  taskId?: string
  invocationId: string
  abilities: string[]
  deadline: string
  config: Record<string, string>
  shared?: Record<string, string>
  background?: boolean
}

export interface HTTPInput {
  url: string
  method?: string
  headers?: Record<string, string>
  body?: string
  mode?: "text" | "base64" | "handle"
  timeoutMs?: number
  redirect?: "follow" | "manual"
}

export interface HTTPOutput {
  status: number
  headers?: Record<string, string>
  body?: string
  bodyBase64?: string
  url?: string
  redirected?: boolean
}

export type Scope = "personal" | "server" | "connection"

export type Value =
  | { kind: "empty" }
  | { kind: "text"; text: string }
  | { kind: "object"; object: Record<string, unknown> }
  | { kind: "boolean"; boolean: boolean }
  | { kind: "number"; number: number }
  | { kind: "list"; list: Value[] }

export interface RecordItem {
  key: string
  revision: string
  value: Value
  label?: string
  schemaVersion?: number
}

export interface TrackerProviderHandlers {
  pull(context: Context, input: TrackerPullInput | null): Promise<TrackerPullResult>
  push(context: Context, input: TrackerPushInput): Promise<TrackerPushResult>
}

export interface ActionInput {
  actionId: string
  targetIds: string[]
  targets?: unknown[]
  /** Connection selected for this run, when the caller supplied one. */
  connectionId?: string
  input: Value
  checkpoint?: Value
}

export interface ActionHandlers {
  run(context: Context, input: ActionInput): Promise<Value>
}

export interface ProviderRegistration {
  tracker?: TrackerProviderHandlers
  action?: ActionHandlers
}

export interface API {
  register(providerId: string, provider: ProviderRegistration): void
  http(input: HTTPInput): Promise<HTTPOutput>
  secret(handle: string): Promise<string>
  crypto: {
    hash(input: {
      algorithm: "sha1" | "sha256" | "sha512" | "md5"
      data: string
      encoding?: "text" | "base64" | "hex"
      output?: "hex" | "base64"
    }): Promise<{ value: string }>
  }
  records: {
    get(input: { key: string; scope?: Scope; connectionId?: string }): Promise<RecordItem>
    set(input: {
      key: string
      value: Value
      scope?: Scope
      connectionId?: string
      label?: string
      schemaVersion?: number
      expectedRevision?: string
    }): Promise<RecordItem>
    delete(input: { key: string; scope?: Scope; connectionId?: string }): Promise<void>
  }
  log(message: string): Promise<void>
}
