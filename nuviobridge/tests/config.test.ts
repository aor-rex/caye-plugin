import { test, beforeEach } from "node:test"
import assert from "node:assert/strict"
import { mock, setupConnection, config, context, expectProviderError } from "./harness.ts"
import { readConfig, parseProfilePreference, parseBoolean, sessionRecordKey } from "../src/config.ts"
import { FakeNuvio } from "./fake-nuvio.ts"

beforeEach(() => {
  setupConnection(new FakeNuvio())
})

test("reads email, resolved secret, profile preference and watch history toggle", async () => {
  const parsed = await readConfig(context({ email: "  Viewer@Example.com ", profile: "3", watchHistory: "true" }))
  assert.deepEqual(parsed, {
    email: "Viewer@Example.com",
    password: "hunter2-password",
    profilePreference: { kind: "index", index: 3 },
    includeHistory: true,
  })
})

test("defaults watch history to off and the profile to the account's first profile", async () => {
  const parsed = await readConfig(context({ profile: undefined, watchHistory: undefined }))
  assert.deepEqual(parsed.profilePreference, { kind: "auto" })
  assert.equal(parsed.includeHistory, false)

  const blank = await readConfig(context({ profile: "   " }))
  assert.deepEqual(blank.profilePreference, { kind: "auto" })
})

test("the profile field accepts a name or a number from 1 to 6", async () => {
  const byName = await readConfig(context({ profile: "  Kids  " }))
  assert.deepEqual(byName.profilePreference, { kind: "name", name: "Kids" })

  const byNumber = await readConfig(context({ profile: " 2 " }))
  assert.deepEqual(byNumber.profilePreference, { kind: "index", index: 2 })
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
    { profile: "bad\nname" },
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

test("profile preference parser handles blank, numbers, names and rejects bad values", () => {
  assert.deepEqual(parseProfilePreference(undefined), { kind: "auto" })
  assert.deepEqual(parseProfilePreference(null), { kind: "auto" })
  assert.deepEqual(parseProfilePreference(""), { kind: "auto" })
  assert.deepEqual(parseProfilePreference("   "), { kind: "auto" })
  assert.deepEqual(parseProfilePreference(" 6 "), { kind: "index", index: 6 })
  assert.deepEqual(parseProfilePreference(4), { kind: "index", index: 4 })
  assert.deepEqual(parseProfilePreference("1"), { kind: "index", index: 1 })
  assert.deepEqual(parseProfilePreference("Kids"), { kind: "name", name: "Kids" })
  assert.deepEqual(parseProfilePreference("  Living Room  "), { kind: "name", name: "Living Room" })
  assert.deepEqual(parseProfilePreference("1.5"), { kind: "name", name: "1.5" })
  assert.equal(parseProfilePreference("0"), null)
  assert.equal(parseProfilePreference("7"), null)
  assert.equal(parseProfilePreference(0), null)
  assert.equal(parseProfilePreference(7), null)
  assert.equal(parseProfilePreference(2.5), null)
  assert.equal(parseProfilePreference("bad\nname"), null)
  assert.equal(parseProfilePreference("x".repeat(101)), null)
  assert.equal(parseProfilePreference({}), null)
  assert.equal(parseProfilePreference(true), null)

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
