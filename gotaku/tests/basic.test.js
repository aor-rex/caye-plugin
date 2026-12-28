import test from "node:test"
import assert from "node:assert/strict"

globalThis.caye = { register() {}, http: async () => ({ status: 500, body: "" }) }

const mod = await import("../src/index.ts")

test("exports source methods", () => {
  assert.equal(typeof mod.search, "function")
  assert.equal(typeof mod.read, "function")
  assert.equal(typeof mod.list, "function")
  assert.equal(typeof mod.find, "function")
  assert.equal(typeof mod.resolve, "function")
})

test("search returns empty for blank query", async () => {
  const res = await mod.search({}, { q: "  " })
  assert.deepEqual(res, { items: [], state: "complete" })
})
