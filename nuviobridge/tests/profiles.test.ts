import { test } from "node:test"
import assert from "node:assert/strict"
import {
  describeProfiles,
  formatProfile,
  parseNuvioProfiles,
  resolveProfile,
  type NuvioProfile,
} from "../src/profiles.ts"

const MAIN: NuvioProfile = { index: 1, name: "Main" }
const KIDS: NuvioProfile = { index: 2, name: "Kids" }
const GUEST: NuvioProfile = { index: 5, name: "Guest" }

test("parseNuvioProfiles sorts by Nuvio's profile_index and ignores bad rows", () => {
  const parsed = parseNuvioProfiles([
    { id: "p5", profile_index: 5, name: "  Guest  " },
    { id: "p2", profile_index: 2, name: "Kids" },
    { id: "p1", profile_index: "1", name: "Main" },
    { id: "dup", profile_index: 2, name: "Duplicate" },
    { id: "zero", profile_index: 0, name: "Zero" },
    { id: "seven", profile_index: 7, name: "Seven" },
    { id: "nan", profile_index: "two", name: "Bad" },
    null,
    "nonsense",
  ])
  assert.deepEqual(parsed, [MAIN, KIDS, GUEST])
})

test("parseNuvioProfiles cleans names and falls back to a default label", () => {
  const parsed = parseNuvioProfiles([
    { profile_index: 1, name: "  Living\n Room  " },
    { profile_index: 2, name: "" },
    { profile_index: 3 },
    { profile_index: 4, name: "x".repeat(80) },
  ])
  assert.deepEqual(parsed[0], { index: 1, name: "Living Room" })
  assert.deepEqual(parsed[1], { index: 2, name: "Profile 2" })
  assert.deepEqual(parsed[2], { index: 3, name: "Profile 3" })
  assert.equal(parsed[3]?.name.length, 60)
})

test("parseNuvioProfiles mirrors Nuvio's implicit first profile for an empty account", () => {
  assert.deepEqual(parseNuvioProfiles([]), [{ index: 1, name: "Profile 1" }])
})

test("parseNuvioProfiles rejects malformed responses", () => {
  assert.throws(() => parseNuvioProfiles(null), { code: "unavailable" })
  assert.throws(() => parseNuvioProfiles({ profiles: [] }), { code: "unavailable" })
  assert.throws(() => parseNuvioProfiles([{ profile_index: 0, name: "Zero" }]), { code: "unavailable" })
  assert.throws(() => parseNuvioProfiles(["bad"]), { code: "unavailable" })
})

test("resolveProfile follows saved page choice, typed number, typed name, then first", () => {
  const profiles = [MAIN, KIDS, GUEST]
  assert.deepEqual(resolveProfile(profiles, { kind: "auto" }, null), MAIN)
  assert.deepEqual(resolveProfile(profiles, { kind: "auto" }, 5), GUEST)
  assert.deepEqual(resolveProfile(profiles, { kind: "index", index: 2 }, null), KIDS)
  assert.deepEqual(resolveProfile(profiles, { kind: "index", index: 2 }, 5), GUEST)
  assert.deepEqual(resolveProfile(profiles, { kind: "name", name: "kids" }, null), KIDS)
  assert.deepEqual(resolveProfile(profiles, { kind: "name", name: "KIDS" }, 1), MAIN)
})

test("resolveProfile reports missing or duplicate names with the real profile list", () => {
  const profiles = [MAIN, KIDS, GUEST]
  assert.throws(
    () => resolveProfile(profiles, { kind: "index", index: 4 }, null),
    (error: { code?: string; message?: string }) =>
      error.code === "needs-auth" &&
      /profile 4 does not exist/i.test(error.message ?? "") &&
      error.message?.includes("#1 Main, #2 Kids, #5 Guest") === true,
  )
  assert.throws(
    () => resolveProfile(profiles, { kind: "name", name: "Teens" }, null),
    (error: { code?: string; message?: string }) =>
      error.code === "needs-auth" &&
      error.message?.includes('"Teens" was not found') === true &&
      error.message?.includes("#1 Main, #2 Kids, #5 Guest") === true,
  )
  const duplicate = [KIDS, { index: 3, name: "kids" }]
  assert.throws(
    () => resolveProfile(duplicate, { kind: "name", name: "Kids" }, null),
    (error: { code?: string; message?: string }) =>
      error.code === "needs-auth" &&
      /More than one/i.test(error.message ?? "") &&
      error.message?.includes("#3 kids") === true,
  )
})

test("a saved page choice that no longer exists is ignored", () => {
  assert.deepEqual(resolveProfile([MAIN, KIDS], { kind: "name", name: "Kids" }, 4), KIDS)
  assert.deepEqual(resolveProfile([MAIN, KIDS], { kind: "auto" }, 4), MAIN)
})

test("formatProfile and describeProfiles show the real number and name", () => {
  assert.equal(formatProfile(KIDS), "#2 Kids")
  assert.equal(describeProfiles([MAIN, KIDS]), "#1 Main, #2 Kids")
})
