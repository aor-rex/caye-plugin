import { test, beforeEach } from "node:test"
import assert from "node:assert/strict"
import {
  context,
  expectProviderError,
  mock,
  pull,
  REGISTERED_PROVIDER_ID,
  runAction,
  setupConnection,
  TOOLS_PROVIDER_ID,
} from "./harness.ts"
import { FakeNuvio, type FakeRow } from "./fake-nuvio.ts"
import {
  LIST_PROFILES_ACTION_ID,
  PLUGIN_ID,
  SELECT_PROFILE_ACTION_ID,
} from "../src/constants.ts"
import type { ActionInput, Context, Value } from "../src/caye.ts"

let fake: FakeNuvio

beforeEach(() => {
  ;({ fake } = setupConnection(new FakeNuvio()))
})

const actionContext = { pluginId: PLUGIN_ID } as Context

function actionInput(fields: Record<string, unknown> = {}): Value {
  const object: Record<string, Value> = {}
  for (const [key, value] of Object.entries(fields)) {
    if (typeof value === "string") object[key] = { kind: "text", text: value }
    else if (typeof value === "number") object[key] = { kind: "number", number: value }
    else if (typeof value === "boolean") object[key] = { kind: "boolean", boolean: value }
  }
  return { kind: "object", object }
}

function inputFor(actionId: string, fields: Record<string, unknown> = {}): ActionInput {
  return { actionId, targetIds: [], input: actionInput(fields) }
}

/** Unwraps a strict Value so tests can compare the connection-page state directly. */
function decode(value: unknown): unknown {
  if (!value || typeof value !== "object") return value
  const typed = value as Record<string, unknown>
  switch (typed.kind) {
    case "empty":
      return null
    case "text":
      return typed.text
    case "number":
      return typed.number
    case "boolean":
      return typed.boolean
    case "list":
      return Array.isArray(typed.list) ? typed.list.map(decode) : []
    case "object": {
      const out: Record<string, unknown> = {}
      const source = (typed.object ?? {}) as Record<string, unknown>
      for (const key of Object.keys(source)) out[key] = decode(source[key])
      return out
    }
    default:
      return null
  }
}

async function listState(fields: Record<string, unknown> = { connectionId: "connection-1" }) {
  const value = await runAction(actionContext, inputFor(LIST_PROFILES_ACTION_ID, fields))
  assert.equal(value.kind, "object", "action results are strict Values with a top-level kind")
  return decode(value) as {
    loaded: boolean
    profiles: Array<{ index: number; name: string }>
    activeIndex: number | null
    error?: string
  }
}

async function selectState(fields: Record<string, unknown>) {
  const value = await runAction(actionContext, inputFor(SELECT_PROFILE_ACTION_ID, fields))
  assert.equal(value.kind, "object")
  return decode(value) as {
    loaded: boolean
    profiles: Array<{ index: number; name: string }>
    activeIndex: number | null
    error?: string
  }
}

function movie(id: number, profileId: number): FakeRow {
  return {
    content_id: `tmdb:${id}`,
    content_type: "movie",
    name: `Movie ${id}`,
    release_info: "2020-01-01",
    profile_id: profileId,
  }
}

test("the tools provider registers the action handler alongside the tracker provider", () => {
  const tools = mock.providers.get(TOOLS_PROVIDER_ID)
  assert.ok(tools?.action, "tools provider has an action handler")
  assert.equal(typeof tools.action?.run, "function")
  assert.equal(tools.tracker, undefined)
  const tracker = mock.providers.get(REGISTERED_PROVIDER_ID)
  assert.equal(tracker?.tracker?.pull, pull)
  assert.equal(tracker?.action, undefined)
})

test("an empty action ID answers the package contract check without work", async () => {
  const value = await runAction(actionContext, { actionId: "", targetIds: [], input: { kind: "empty" } })
  assert.deepEqual(value, { kind: "empty" })
  assert.equal(mock.requests.length, 0)
  assert.equal(mock.recordGets.length, 0)
  assert.equal(mock.logs.length, 0)
})

test("an unknown action ID raises unavailable", async () => {
  const error = await expectProviderError(
    runAction(actionContext, inputFor(`${PLUGIN_ID}:nope`)),
  )
  assert.equal(error.code, "unavailable")
  assert.match(error.message, /Unknown Nuvio Bridge action/)
})

test("listing without a connection ID explains where to open the card", async () => {
  const state = await listState({})
  assert.equal(state.loaded, false)
  assert.deepEqual(state.profiles, [])
  assert.equal(state.activeIndex, null)
  assert.match(state.error ?? "", /Nuvio Bridge connection page/)
  assert.equal(mock.recordGets.length, 0)
  assert.equal(mock.requests.length, 0)
})

test("listing before the first probe or sync returns an empty, unloaded state", async () => {
  const state = await listState()
  assert.deepEqual(state, { loaded: false, profiles: [], activeIndex: null })
  assert.equal(mock.requests.length, 0)
  assert.equal(mock.logs.length, 0)
})

test("listing after a probe returns the cached real profiles without network access", async () => {
  await pull(context({ profile: "Kids" }), null)
  const requestsBefore = mock.requests.length
  const secretsBefore = JSON.stringify(mock.secrets)

  const state = await listState()
  assert.deepEqual(state, {
    loaded: true,
    profiles: [
      { index: 1, name: "Main" },
      { index: 2, name: "Kids" },
    ],
    activeIndex: 2,
  })
  assert.equal(mock.requests.length, requestsBefore, "listing uses cached records only")
  assert.equal(JSON.stringify(mock.secrets), secretsBefore)
})

test("selecting a profile saves it and the next sync imports that profile", async () => {
  await pull(context({ profile: "1" }), null)
  fake.library = [movie(10, 1), movie(20, 2)]

  const selected = await selectState({ connectionId: "connection-1", profileIndex: 2 })
  assert.equal(selected.loaded, true)
  assert.equal(selected.activeIndex, 2)
  assert.equal(selected.error, undefined)
  assert.equal(selected.profiles.length, 2)

  const record = mock.recordStore.get("nuvio.profile-choice.connection-1")
  assert.ok(record, "selection is saved in a personal record keyed by connection ID")
  assert.equal(record.scope, "personal")
  assert.deepEqual(JSON.parse((record.value as { text: string }).text), { profileIndex: 2 })

  const result = await pull(context({ profile: "1" }), {})
  assert.deepEqual(result.entries.map((entry) => entry.ref.nativeId), ["20"])
  assert.match(mock.logs[0]!, /profile "Kids" \(#2\)/)
})

test("selecting the already active profile is idempotent", async () => {
  await pull(context({ profile: "1" }), null)
  const selected = await selectState({ connectionId: "connection-1", profileIndex: 1 })
  assert.equal(selected.activeIndex, 1)
  assert.equal(selected.error, undefined)
})

test("selecting an unknown profile returns the real list and saves nothing", async () => {
  await pull(context({ profile: "1" }), null)
  const selected = await selectState({ connectionId: "connection-1", profileIndex: 4 })
  assert.equal(selected.loaded, true)
  assert.equal(selected.activeIndex, 1)
  assert.match(selected.error ?? "", /#4 is not on this account/)
  assert.match(selected.error ?? "", /#1 Main, #2 Kids/)
  assert.equal(mock.recordStore.has("nuvio.profile-choice.connection-1"), false)
})

test("selecting before the first probe or sync explains what to do", async () => {
  const selected = await selectState({ connectionId: "connection-1", profileIndex: 2 })
  assert.equal(selected.loaded, false)
  assert.deepEqual(selected.profiles, [])
  assert.match(selected.error ?? "", /Test or sync this connection once/)
  assert.equal(mock.recordStore.has("nuvio.profile-choice.connection-1"), false)
  assert.equal(mock.requests.length, 0)
})

test("selecting requires a whole profile number", async () => {
  await pull(context({ profile: "1" }), null)
  for (const profileIndex of [undefined, "abc", 2.5, 0, 7]) {
    const selected = await selectState({ connectionId: "connection-1", profileIndex })
    assert.match(selected.error ?? "", /by number/, `profileIndex: ${String(profileIndex)}`)
    assert.equal(selected.activeIndex, 1)
  }
  assert.equal(mock.recordStore.has("nuvio.profile-choice.connection-1"), false)
})

test("a failing record write keeps the previous selection and reports the problem", async () => {
  await pull(context({ profile: "1" }), null)
  mock.failRecordWrites = true

  const selected = await selectState({ connectionId: "connection-1", profileIndex: 2 })
  assert.equal(selected.loaded, true)
  assert.equal(selected.activeIndex, 1)
  assert.equal(selected.profiles.length, 2)
  assert.match(selected.error ?? "", /could not save the profile choice/i)
  assert.equal(mock.recordStore.has("nuvio.profile-choice.connection-1"), false)

  mock.failRecordWrites = false
  assert.equal((await listState()).activeIndex, 1)
})

test("connection IDs with control characters are rejected before any record access", async () => {
  const selected = await selectState({ connectionId: "bad\nid", profileIndex: 2 })
  assert.equal(selected.loaded, false)
  assert.match(selected.error ?? "", /Nuvio Bridge connection page/)
  assert.equal(mock.recordGets.length, 0)
  assert.equal(mock.recordSets.length, 0)
  assert.equal(mock.recordStore.size, 0)
})

test("listing uses a fresh cached list after a later sync updates the profiles", async () => {
  await pull(context({ profile: "1" }), null)
  fake.profiles = [
    { id: "p1", profile_index: 1, name: "Main" },
    { id: "p3", profile_index: 3, name: "Studio" },
  ]
  await pull(context({ profile: "3" }), null)
  const state = await listState()
  assert.deepEqual(state.profiles, [
    { index: 1, name: "Main" },
    { index: 3, name: "Studio" },
  ])
  assert.equal(state.activeIndex, 3)
})
