import { MockCayeApi } from "./mock-caye.ts"

export const mock = new MockCayeApi()
;(globalThis as any).caye = mock

const plugin = await import("../src/index.ts")
export const find = plugin.find
