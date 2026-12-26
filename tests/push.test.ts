import { test, beforeEach } from "node:test"
import assert from "node:assert/strict"
import { mock, push, setupConnection } from "./harness.ts"
import { PUSH_UNSUPPORTED_REASON, PLUGIN_ID, TRACKER_PROVIDER_ID } from "../src/constants.ts"
import { FakeNuvio } from "./fake-nuvio.ts"
import type { Context } from "../src/caye.ts"

const ctx = { pluginId: PLUGIN_ID } as Context

beforeEach(() => {
  setupConnection(new FakeNuvio())
})

test("push reports unsupported for every entry in order without touching the network", async () => {
  const refs = [
    { providerId: TRACKER_PROVIDER_ID, type: "movie", nativeId: "550" },
    { providerId: TRACKER_PROVIDER_ID, type: "series", nativeId: "1396" },
    { providerId: "caye.movies-shows:movie", type: "movie", nativeId: "tt0137523" },
  ]
  const result = await push(ctx, {
    key: "8b1a9953-4c3f-4f6f-9f6a-000000000001",
    entries: refs.map((ref) => ({
      ref,
      baseRevision: "old-revision",
      fields: { status: "completed", progress: 12 },
    })),
  })

  assert.equal(result.entries.length, 3)
  result.entries.forEach((outcome, index) => {
    assert.equal(outcome.outcome, "unsupported")
    assert.deepEqual(outcome.ref, refs[index])
    assert.equal((outcome as { reason?: string }).reason, PUSH_UNSUPPORTED_REASON)
    assert.ok(!("revision" in outcome), "unsupported outcomes do not carry a revision")
  })
})

test("push handles empty and missing entry lists", async () => {
  assert.deepEqual(await push(ctx, { key: "k", entries: [] }), { entries: [] })
  assert.deepEqual(await push(ctx, { key: "k" } as never), { entries: [] })
  assert.deepEqual(await push(ctx, null as never), { entries: [] })
})

test("push never performs HTTP, record, secret or log work", async () => {
  await push(ctx, {
    key: "k",
    entries: [
      { ref: { providerId: TRACKER_PROVIDER_ID, type: "movie", nativeId: "1" }, baseRevision: "r", fields: {} },
    ],
  })
  assert.equal(mock.requests.length, 0)
  assert.equal(mock.recordGets.length, 0)
  assert.equal(mock.recordSets.length, 0)
  assert.equal(mock.recordDeletes.length, 0)
  assert.equal(mock.logs.length, 0)
})
