import { test, beforeEach } from "node:test"
import assert from "node:assert/strict"
import { mock, setupConnection, config, context, expectProviderError } from "./harness.ts"
import { readConfig, parseProfileIndex, parseBoolean, sessionRecordKey } from "../src/config.ts"
import { FakeNuvio } from "./fake-nuvio.ts"

beforeEach(() => {
  setupConnection(new FakeNuvio())
})

test("reads email, resolved secret, profile index and watch history toggle", async () => {
  const parsed = await readConfig(context({ email: "  Viewer@Example.com ", profile: "3", watchHistory: "true" }))
  assert.deepEqual(parsed, {
    email: "Viewer@Example.com",
    password: "hunter2-password",
    profileIndex: 3,
    includeHistory: true,
  })
})

test("defaults watch history to off and profile to 1", async () => {
  const parsed = await readConfig(context({ profile: undefined, watchHistory: undefined }))
  assert.equal(parsed.profileIndex, 1)
  assert.equal(parsed.includeHistory, false)
})

test("missing or invalid connection settings raise needs-auth", async () => {
  for (const overrides of [
    { email: undefined },
    { email: "" },
    { email: "not-an-email" },
    { email: "two words@example.com" },
    { password: undefined },
    { password: "" },
    { profile: "0" },
    { profile: "7" },
    { profile: "abc" },
    { profile: "1.5" },
  ]) {
    const error = await expectProviderError(readConfig(context(overrides)))
    assert.equal(error.code, "needs-auth", `overrides: ${JSON.stringify(overrides)}`)
  }
  const error = await expectProviderError(readConfig(null))
  assert.equal(error.code, "needs-auth")
})

test("unresolvable or empty secret raises needs-auth without leaking the handle", async () => {
  mock.secretError = Object.assign(new Error("secret handle is gone"), { code: "not_found" })
  const missing = await expectProviderError(readConfig(context()))
  assert.equal(missing.code, "needs-auth")
  assert.ok(!missing.message.includes("secret:pw"))

  mock.secretError = null
  mock.secrets["secret:empty"] = ""
  const empty = await expectProviderError(readConfig(context({ password: "secret:empty" })))
  assert.equal(empty.code, "needs-auth")
})

test("profile and boolean parsers are strict where it matters", () => {
  assert.equal(parseProfileIndex(undefined), 1)
  assert.equal(parseProfileIndex(""), 1)
  assert.equal(parseProfileIndex(" 6 "), 6)
  assert.equal(parseProfileIndex(4), 4)
  assert.equal(parseProfileIndex("1"), 1)
  assert.equal(parseProfileIndex("0"), null)
  assert.equal(parseProfileIndex("7"), null)
  assert.equal(parseProfileIndex(7), null)
  assert.equal(parseProfileIndex("03x"), null)
  assert.equal(parseProfileIndex({}), null)

  assert.equal(parseBoolean("true", false), true)
  assert.equal(parseBoolean("TRUE", false), true)
  assert.equal(parseBoolean("1", false), true)
  assert.equal(parseBoolean("false", true), false)
  assert.equal(parseBoolean(true, false), true)
  assert.equal(parseBoolean(undefined, false), false)
  assert.equal(parseBoolean("nonsense", true), true)
})

test("session record key is derived from credentials and hides them", async () => {
  const first = await sessionRecordKey("Viewer@Example.com", "pw-one")
  const same = await sessionRecordKey("viewer@example.com", "pw-one")
  const different = await sessionRecordKey("viewer@example.com", "pw-two")
  assert.equal(first, same)
  assert.notEqual(first, different)
  assert.ok(first.startsWith("nuvio-session:"))
  assert.ok(first.length <= 100)
  assert.ok(!first.includes("viewer") && !first.includes("pw-"))
})
