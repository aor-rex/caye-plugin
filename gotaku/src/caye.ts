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
}

export interface AcquisitionQuery {
  text?: string
  itemId?: string
  resolution?: string
  batch?: boolean
  best?: boolean
  limit?: number
  season?: number
  number?: number
  absolute?: number
  native?: Array<{ itemId: string; entry: string; number: number }>
}

export interface DownloadOption {
  id: string
  name: string
  kind: "torrent" | "nzb" | "direct" | "debrid" | "external"
  uri?: string
  magnet?: string
  size?: number
  seeders?: number
  publishedAt?: string
  resolution?: string
  group?: string
  pageUrl?: string
  infoHash?: string
  availability: "ready" | "available" | "unknown" | "unavailable"
  cached?: boolean
  eligible: boolean
  reasons: string[]
  best?: boolean
  confirmed?: boolean
}

export interface AcquisitionPage {
  items: DownloadOption[]
  state: "complete" | "partial"
}

export interface HttpResponse {
  status: number
  headers: Record<string, string>
  body?: string
  bodyBase64?: string
  handle?: { expiresAt: string }
  url?: string
}

export interface RouteRequest {
  method: string
  path: string
  query: Record<string, string | string[] | undefined>
  headers: Record<string, string>
  body?: string
  bodyBase64?: string
}

export interface RouteResponse {
  status?: number
  headers?: Record<string, string>
  body?: string
  bodyBase64?: string
}

export interface StagedHandle {
  id: string
  size: number
  mediaType: string
  expiresAt: string
}

export interface API {
  register(providerId: string, handlers: Record<string, unknown>): void
  route(routeId: string, handler: (req: RouteRequest) => Promise<RouteResponse> | RouteResponse): void
  http(input: { url: string; method?: string; headers?: Record<string, string>; body?: string; mode?: string }): Promise<HttpResponse>
  stage(input: { id?: string; data?: string; mediaType?: string; final?: boolean }): Promise<{ id?: string; handle?: StagedHandle }>
  records: {
    get(input: { key: string; scope?: string }): Promise<{ revision: string; value: any }>
    set(input: { key: string; scope?: string; value: any; expectedRevision?: string; label?: string }): Promise<{ revision: string; value: any }>
    delete(input: { key: string; scope?: string }): Promise<void>
  }
  log(message: string): Promise<void> | void
}

declare global {
  const caye: API
}
