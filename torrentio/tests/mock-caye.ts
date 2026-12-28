export class MockCayeApi {
  recordStore = new Map<string, unknown>()
  logs: string[] = []
  httpHandler: ((req: any) => Promise<any>) | null = null
  requests: any[] = []

  reset() {
    this.recordStore.clear()
    this.logs = []
    this.requests = []
    this.httpHandler = null
  }

  register(_providerId: string, _handlers: Record<string, unknown>) {}

  async log(message: string) {
    this.logs.push(String(message))
  }

  async http(req: any) {
    this.requests.push(req)
    if (!this.httpHandler) throw new Error("no http handler")
    return this.httpHandler(req)
  }
}
