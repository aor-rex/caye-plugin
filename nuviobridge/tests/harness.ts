import type { Context } from "../src/caye.ts"
import { MockCayeApi } from "./mock-caye.ts"
import { FakeNuvio } from "./fake-nuvio.ts"

/** Shared mock host for every test file (each test file runs in its own process). */
export const mock = new MockCayeApi()
;(globalThis as unknown as { caye: MockCayeApi }).caye = mock

// Importing src/index.ts runs caye.register() against the mock installed above.
const plugin = await import("../src/index.ts")

export const pull = plugin.pull
export const pullImdb = plugin.pullImdb
export const push = plugin.push
export const runAction = plugin.runAction

const { NuvioSession } = await import("../src/nuvio.ts")
export { NuvioSession }

// Imported directly so tests can construct one without the host registration side effects.
export const REGISTERED_PROVIDER_ID = "com.aorrex.nuviobridge:tracker"
export const REGISTERED_IMDB_PROVIDER_ID = "com.aorrex.nuviobridge:tracker-imdb"
export const TOOLS_PROVIDER_ID = "com.aorrex.nuviobridge:tools"

/** Resets the mock host and wires it to a fresh FakeNuvio. */
export function setupConnection(fake = new FakeNuvio()): { fake: FakeNuvio } {
  mock.reset()
  mock.responder = fake.handle
  return { fake }
}

export function config(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    email: "viewer@example.com",
    password: "secret:pw",
    profile: "1",
    watchHistory: "false",
    ...overrides,
  }
}

export function context(
  configOverrides: Record<string, unknown> = {},
  contextOverrides: Partial<Context> = {},
): Context {
  return {
    pluginId: "com.aorrex.nuviobridge",
    version: "0.1.5",
    actorId: "actor-1",
    connectionId: "connection-1",
    invocationId: "invocation-1",
    abilities: [],
    deadline: new Date(Date.now() + 25_000).toISOString(),
    ...contextOverrides,
    config: config(configOverrides) as Record<string, string>,
  }
}

export async function expectProviderError(promise: Promise<unknown> | (() => Promise<unknown>)): Promise<{
  code: string
  message: string
  retry_after?: number
}> {
  try {
    await (typeof promise === "function" ? promise() : promise)
  } catch (error) {
    return error as { code: string; message: string; retry_after?: number }
  }
  throw new Error("expected the provider call to fail, but it resolved")
}
