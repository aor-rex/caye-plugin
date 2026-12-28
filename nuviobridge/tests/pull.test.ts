import { test, beforeEach } from "node:test"
import assert from "node:assert/strict"
import { jsonResponse, providerFailure } from "./mock-caye.ts"
import { FakeNuvio, type FakeRow } from "./fake-nuvio.ts"
import { NUVIO_BASE_URL, NUVIO_PUBLISHABLE_KEY, retryAfterSeconds } from "../src/nuvio.ts"
import { parseStoredToken, parseTokenResponse } from "../src/nuvio.ts"
import { mock, pull, pullImdb, setupConnection, context, expectProviderError } from "./harness.ts"
import { sessionRecordKey } from "../src/config.ts"
import type { TrackerPullResult } from "../src/caye.ts"

const EMAIL = "viewer@example.com"
const PASSWORD = "hunter2-password"
const ALLOWED_RPCS = new Set([
  "sync_pull_profiles",
  "sync_pull_library",
  "sync_pull_watch_progress",
  "sync_pull_watched_items",
])

let fake: FakeNuvio

beforeEach(() => {
  ;({ fake } = setupConnection(new FakeNuvio()))
})

async function tokenRecordKey(): Promise<string> {
  return sessionRecordKey(EMAIL, PASSWORD)
}

async function readTokenRecord(): Promise<Record<string, unknown> | null> {
  const item = mock.recordStore.get(await tokenRecordKey())
  if (!item) return null
  const value = item.value as { kind?: string; text?: string }
  if (value.kind !== "text" || typeof value.text !== "string") return null
  return JSON.parse(value.text) as Record<string, unknown>
}

async function writeTokenRecord(data: unknown): Promise<void> {
  const key = await tokenRecordKey()
  const existing = mock.recordStore.get(key)
  mock.recordStore.set(key, {
    key,
    revision: existing?.revision ?? "manual",
    value: { kind: "text", text: typeof data === "string" ? data : JSON.stringify(data) },
  })
}

function movie(id: number, extra: FakeRow = {}): FakeRow {
  return {
    content_id: `tmdb:${id}`,
    content_type: "movie",
    name: `Movie ${id}`,
    poster: `https://image.tmdb.org/t/p/w500/${id}.jpg`,
    release_info: "2020-01-01",
    ...extra,
  }
}

function series(id: number, extra: FakeRow = {}): FakeRow {
  return {
    content_id: `tmdb:${id}`,
    content_type: "series",
    name: `Series ${id}`,
    release_info: "2019–2022",
    ...extra,
  }
}

test("first sync signs in, caches the session, pulls the selected profile and maps entries", async () => {
  fake.library = [
    movie(550, { name: "Fight Club", release_info: "1999-10-15" }),
    series(1396),
    movie(999, { content_id: "imdb:tt0000999" }),
  ]
  fake.progress = [
    { content_id: "tmdb:550", content_type: "movie", position: 5000, duration: 5400, last_watched: 123 },
    { content_id: "tmdb:1396", content_type: "series", season: 1, episode: 1, position: 100, duration: 3000, last_watched: 124 },
    { content_id: "tmdb:1396", content_type: "series", season: 1, episode: 2, position: 100, duration: 3000, last_watched: 125 },
  ]

  const ctx = context()
  // Both tracker providers are called for the same sync; concurrent calls share one fetch.
  const [result, imdbResult] = await Promise.all([pull(ctx, {}), pullImdb(ctx, {})])
  assert.deepEqual(result.fields, ["status", "progress", "completed"])
  assert.ok(!("cursor" in result), "full snapshots do not use a cursor")

  const movieEntry = result.entries.find((entry) => entry.ref.nativeId === "550")
  assert.equal(movieEntry?.status, "completed")
  assert.equal(movieEntry?.progress, undefined)
  const seriesEntry = result.entries.find((entry) => entry.ref.nativeId === "1396")
  assert.equal(seriesEntry?.status, "in-progress")
  assert.equal(seriesEntry?.progress, 2)
  assert.equal(result.entries.length, 2, "TMDB provider returns only TMDB-keyed rows")
  assert.ok(result.entries.every((entry) => entry.ids && "tmdbid" in (entry.ids as object)))

  // IMDb-keyed rows are served by the dedicated IMDb tracker provider (Caye allows
  // one tracked tag per type per provider).
  assert.equal(imdbResult.entries.length, 1, "IMDb provider returns only IMDb-keyed rows")
  const imdbEntry = imdbResult.entries[0]
  assert.deepEqual(imdbEntry?.ids, { imdbid: "tt0000999" })
  assert.equal(imdbEntry?.status, "planning")

  // Auth request shape.
  assert.equal(fake.signIns, 1)
  const authRequest = mock.requests[0]
  assert.equal(authRequest.url, `${NUVIO_BASE_URL}/auth/v1/token?grant_type=password`)
  assert.equal(authRequest.method, "POST")
  assert.equal(authRequest.headers.apikey, NUVIO_PUBLISHABLE_KEY)
  assert.equal(authRequest.headers["Content-Type"], "application/json")
  assert.equal(authRequest.headers.Authorization, undefined)
  assert.deepEqual(JSON.parse(authRequest.body ?? "{}"), { email: EMAIL, password: PASSWORD })
  assert.equal(fake.authBodies[0]?.grant, "password")

  // Profile probe and library/progress RPCs.
  const profilesCall = fake.callsTo("sync_pull_profiles")[0]
  assert.ok(profilesCall)
  assert.equal(profilesCall.body, undefined, "profiles RPC is sent without a body")
  assert.equal(profilesCall.headers["authorization"], "Bearer access-1")
  assert.equal(profilesCall.headers["apikey"], NUVIO_PUBLISHABLE_KEY)

  const libraryCalls = fake.callsTo("sync_pull_library")
  assert.equal(libraryCalls.length, 1)
  assert.deepEqual(libraryCalls[0]?.body, { p_profile_id: 1, p_limit: 500, p_offset: 0 })
  assert.equal(libraryCalls[0]?.headers["content-type"], "application/json")

  const progressCalls = fake.callsTo("sync_pull_watch_progress")
  assert.equal(progressCalls.length, 1)
  assert.deepEqual(progressCalls[0]?.body, { p_profile_id: 1, p_limit: 200 })
  assert.equal(fake.callsTo("sync_pull_watched_items").length, 0, "watch history is opt-in")

  // Every HTTP request is a POST to api.nuvio.tv; only read RPCs are ever called.
  assert.ok(mock.requests.length > 0)
  for (const request of mock.requests) {
    assert.equal(new URL(request.url).origin, "https://api.nuvio.tv")
    assert.equal(request.method, "POST")
  }
  const rpcNames = fake.rpcCalls.map((call) => call.name)
  assert.ok(rpcNames.length > 0)
  for (const name of rpcNames) {
    assert.ok(ALLOWED_RPCS.has(name), `unexpected RPC ${name}`)
    assert.ok(!/push|delete|insert|update/i.test(name.replace(/^sync_pull_/, "")), `write RPC called: ${name}`)
  }

  // Token cache record lives in the connection scope under a hashed key.
  const recordKey = await tokenRecordKey()
  assert.ok(recordKey.startsWith("nuvio-session:"))
  assert.ok(recordKey.length <= 100)
  assert.ok(!recordKey.includes(EMAIL) && !recordKey.includes(PASSWORD))
  const token = await readTokenRecord()
  assert.equal(token?.access, "access-1")
  assert.equal(token?.refresh, "refresh-1")
  assert.equal(typeof token?.expiresAt, "number")
  assert.deepEqual(Object.keys(token ?? {}).sort(), ["access", "expiresAt", "refresh"])
  assert.ok(mock.recordSets.includes(recordKey))

  // Logs and results carry counts only, never credentials or tokens.
  const logText = mock.logs.join("\n")
  assert.equal(mock.logs.length, 1)
  assert.match(logText, /profile "Main" \(#1\)/)
  assert.match(logText, /2 movies and 1 series/)
  assert.doesNotMatch(logText, /without a usable TMDB\/IMDb ID skipped/)
  assert.ok(mock.logs.every((line) => Buffer.byteLength(line, "utf8") <= 1024))
  const serialized = JSON.stringify(result)
  for (const secret of [EMAIL, PASSWORD, "access-1", "refresh-1"]) {
    assert.ok(!logText.includes(secret), `log leaked ${secret}`)
    assert.ok(!serialized.includes(secret), `result leaked ${secret}`)
  }
})

test("a valid cached session is reused without signing in again", async () => {
  fake.library = [movie(550)]
  await pull(context(), {})
  assert.equal(fake.signIns, 1)
  assert.equal(fake.authBodies.length, 1)

  const requestsAfterFirst = mock.requests.length
  const result = await pull(context(), { cursor: "ignored-cursor" })
  assert.equal(result.entries.length, 1)
  assert.equal(fake.signIns, 1)
  assert.equal(fake.authBodies.length, 1, "no auth request on the second sync")
  const secondRequests = mock.requests.slice(requestsAfterFirst)
  assert.ok(secondRequests.length >= 3)
  assert.ok(secondRequests.every((request) => !request.url.includes("/auth/v1/token")))
  assert.ok(fake.rpcCalls.slice(-3).every((call) => call.access === "access-1"))
})

test("a cached token close to expiry is refreshed and the cache is updated", async () => {
  await pull(context(), {})
  await writeTokenRecord({ access: "stale-access", refresh: "refresh-1", expiresAt: Date.now() + 1_000 })
  const authCount = fake.authBodies.length

  const result = await pull(context(), {})
  assert.equal(result.entries.length, 0)
  assert.equal(fake.signIns, 1, "refresh replaces password sign-in")
  assert.equal(fake.refreshes, 1)
  const newAuth = fake.authBodies.slice(authCount)
  assert.equal(newAuth.length, 1)
  assert.equal(newAuth[0]?.grant, "refresh_token")
  assert.deepEqual(newAuth[0]?.body, { refresh_token: "refresh-1" })

  const token = await readTokenRecord()
  assert.equal(token?.access, "access-2")
  assert.equal(token?.refresh, "refresh-2")
  assert.ok((token?.expiresAt as number) > Date.now() + 3_000_000)
  assert.ok(fake.rpcCalls.slice(-3).every((call) => call.access === "access-2"))
})

test("a rejected refresh token falls back to password sign-in", async () => {
  await pull(context(), {})
  await writeTokenRecord({ access: "stale-access", refresh: "not-a-real-refresh", expiresAt: Date.now() + 1_000 })
  const authCount = fake.authBodies.length

  await pull(context(), {})
  assert.equal(fake.signIns, 2)
  assert.equal(fake.refreshes, 0)
  const newAuth = fake.authBodies.slice(authCount)
  assert.deepEqual(newAuth.map((entry) => entry.grant), ["refresh_token", "password"])
  const token = await readTokenRecord()
  assert.notEqual(token?.access, "stale-access")
})

test("a 401 on a cached token refreshes once and retries the RPC", async () => {
  await pull(context(), {})
  fake.revokeAccessTokens()
  const profilesBefore = fake.callsTo("sync_pull_profiles").length

  const result = await pull(context(), {})
  assert.equal(result.fields.length, 3)
  assert.equal(fake.signIns, 1)
  assert.equal(fake.refreshes, 1, "used the refresh token instead of the password")

  const token = await readTokenRecord()
  assert.equal(token?.access, "access-2")
  assert.equal(fake.callsTo("sync_pull_profiles").length, profilesBefore + 2, "profiles retried after refresh")
  assert.ok(fake.rpcCalls.slice(-3).every((call) => call.access === "access-2"))
})

test("a second 401 after refreshing raises needs-auth and drops the cached session", async () => {
  await pull(context(), {})
  const recordKey = await tokenRecordKey()
  fake.override = (_request, _fake, path) => {
    if (path === "/rest/v1/rpc/sync_pull_profiles") return jsonResponse(401, { message: "JWT expired" })
    return undefined
  }

  const error = await expectProviderError(pull(context(), {}))
  assert.equal(error.code, "needs-auth")
  assert.equal(fake.refreshes, 1)
  assert.equal(fake.signIns, 1)
  assert.equal(mock.recordStore.has(recordKey), false, "rejected session record is removed")
  assert.ok(mock.recordDeletes.includes(recordKey))
})

test("a 401 right after a fresh sign-in raises needs-auth without looping", async () => {
  fake.override = (_request, _fake, path) => {
    if (path === "/rest/v1/rpc/sync_pull_profiles") return jsonResponse(401, { message: "JWT expired" })
    return undefined
  }
  const error = await expectProviderError(pull(context(), null))
  assert.equal(error.code, "needs-auth")
  assert.equal(fake.signIns, 1)
  assert.equal(fake.callsTo("sync_pull_profiles").length, 1)
  assert.equal(mock.recordStore.size, 0)
})

test("wrong credentials raise needs-auth without leaking them or caching a token", async () => {
  fake.password = "a-different-password"
  const error = await expectProviderError(pull(context(), {}))
  assert.equal(error.code, "needs-auth")
  assert.ok(!error.message.includes(PASSWORD))
  assert.ok(!error.message.includes(EMAIL))
  assert.equal(mock.recordStore.size, 0)
  assert.equal(mock.recordSets.length, 0)
  assert.equal(fake.callsTo("sync_pull_profiles").length, 0)
})

test("sign-in rate limits map to rate-limited with retry_after", async () => {
  fake.override = (_request, _fake, path) => {
    if (path === "/auth/v1/token") return jsonResponse(429, { message: "slow down" }, { "retry-after": "30" })
    return undefined
  }
  const error = await expectProviderError(pull(context(), {}))
  assert.equal(error.code, "rate-limited")
  assert.equal(error.retry_after, 30)
})

test("RPC rate limits map to rate-limited using x-ratelimit-reset", async () => {
  const reset = Math.ceil(Date.now() / 1000) + 40
  fake.override = (_request, _fake, path) => {
    if (path === "/rest/v1/rpc/sync_pull_profiles") {
      return jsonResponse(429, { message: "too many requests" }, { "x-ratelimit-reset": String(reset) })
    }
    return undefined
  }
  const error = await expectProviderError(pull(context(), {}))
  assert.equal(error.code, "rate-limited")
  assert.ok((error.retry_after ?? 0) >= 38 && (error.retry_after ?? 0) <= 41, `retry_after=${error.retry_after}`)
})

test("upstream 5xx errors become unavailable with a short detail", async () => {
  fake.override = (_request, _fake, path) => {
    if (path === "/rest/v1/rpc/sync_pull_library") return jsonResponse(502, { message: "upstream is down" })
    return undefined
  }
  const error = await expectProviderError(pull(context(), {}))
  assert.equal(error.code, "unavailable")
  assert.match(error.message, /HTTP 502/)
  assert.match(error.message, /upstream is down/)
  assert.equal(mock.logs.length, 0, "failed syncs do not log a summary")
})

test("malformed or non-JSON responses become unavailable", async () => {
  fake.override = (_request, _fake, path) => {
    if (path === "/rest/v1/rpc/sync_pull_library") return jsonResponse(200, { unexpected: true })
    return undefined
  }
  const notArray = await expectProviderError(pull(context(), {}))
  assert.equal(notArray.code, "unavailable")

  ;({ fake } = setupConnection())
  fake.override = (_request, _fake, path) => {
    if (path === "/rest/v1/rpc/sync_pull_library") return { status: 200, body: "<html>not json</html>" }
    return undefined
  }
  const badJson = await expectProviderError(pull(context(), {}))
  assert.equal(badJson.code, "unavailable")
})

test("transport failures become unavailable while host cancellations propagate", async () => {
  setupConnection()
  mock.responder = () => {
    throw new Error("socket hang up")
  }
  const network = await expectProviderError(pull(context(), {}))
  assert.equal(network.code, "unavailable")

  setupConnection()
  mock.responder = () => {
    throw providerFailure("deadline", "invocation deadline reached")
  }
  const deadline = await expectProviderError(pull(context(), {}))
  assert.equal(deadline.code, "deadline")

  setupConnection()
  mock.responder = () => {
    throw providerFailure("cancelled", "cancelled by user")
  }
  const cancelled = await expectProviderError(pull(context(), {}))
  assert.equal(cancelled.code, "cancelled")

  setupConnection()
  mock.responder = () => {
    throw providerFailure("rate_limited", "host slots busy")
  }
  const busy = await expectProviderError(pull(context(), {}))
  assert.equal(busy.code, "rate-limited")
  assert.equal(busy.retry_after, 1)
})

test("choosing a profile that does not exist raises needs-auth before any library read", async () => {
  const error = await expectProviderError(pull(context({ profile: "4" }), {}))
  assert.equal(error.code, "needs-auth")
  assert.match(error.message, /profile 4/i)
  assert.match(error.message, /#1 Main/)
  assert.match(error.message, /#2 Kids/)
  assert.equal(fake.callsTo("sync_pull_library").length, 0)
  assert.equal(fake.callsTo("sync_pull_watch_progress").length, 0)
  assert.equal(mock.logs.length, 0)
})

test("the selected profile index is used for every RPC and only its rows are imported", async () => {
  fake.library = [
    movie(10, { profile_id: 1 }),
    movie(20, { profile_id: 2 }),
    series(30, { profile_id: 2 }),
  ]
  fake.progress = [
    { content_id: "tmdb:20", content_type: "movie", profile_id: 2, position: 10, duration: 100, last_watched: 1 },
    { content_id: "tmdb:10", content_type: "movie", profile_id: 1, position: 10, duration: 100, last_watched: 1 },
  ]
  const result = await pull(context({ profile: "2" }), {})
  assert.deepEqual(result.entries.map((entry) => entry.ref.nativeId).sort(), ["20", "30"])
  const movieEntry = result.entries.find((entry) => entry.ref.nativeId === "20")
  assert.equal(movieEntry?.status, "in-progress")

  for (const call of fake.rpcCalls) {
    if (call.name === "sync_pull_profiles") continue
    assert.equal(call.body.p_profile_id, 2, `${call.name} used the wrong profile`)
  }
})

test("probe input null authenticates and validates the profile without reading data", async () => {
  const result = await pull(context({ profile: "2" }), null)
  assert.deepEqual(result, { entries: [], fields: ["status", "progress", "completed"], datePrecision: "day" })
  assert.equal(fake.signIns, 1)
  assert.deepEqual(fake.rpcCalls.map((call) => call.name), ["sync_pull_profiles"])
  assert.equal(mock.logs.length, 0)
})

test("probe still surfaces authentication and profile failures", async () => {
  const wrongProfile = await expectProviderError(pull(context({ profile: "6" }), null))
  assert.equal(wrongProfile.code, "needs-auth")

  const { fake: other } = setupConnection()
  other.password = "changed"
  const wrongPassword = await expectProviderError(pull(context(), null))
  assert.equal(wrongPassword.code, "needs-auth")
})

test("the local workbench contract call returns an empty snapshot without auth or network", async () => {
  const workbenchContext = {
    pluginId: "com.aorrex.nuviobridge",
    version: "0.1.5",
    actorId: "workbench-actor",
    invocationId: "workbench-tracker.pull",
    abilities: [],
    deadline: new Date(Date.now() + 25_000).toISOString(),
    config: {},
  }
  const result = await pull(workbenchContext, {})
  assert.deepEqual(result, { entries: [], fields: ["status", "progress", "completed"], datePrecision: "day" })
  assert.equal(mock.requests.length, 0)
  assert.equal(mock.recordGets.length, 0)
  assert.equal(mock.logs.length, 0)

  // A configured connection with missing fields is still rejected.
  const missing = await expectProviderError(pull(context({ email: "" }), {}))
  assert.equal(missing.code, "needs-auth")
})

test("missing email or password resolves through the connection as needs-auth", async () => {
  const missingEmail = await expectProviderError(pull(context({ email: "" }), {}))
  assert.equal(missingEmail.code, "needs-auth")
  const missingPassword = await expectProviderError(pull(context({ password: "" }), {}))
  assert.equal(missingPassword.code, "needs-auth")
  assert.equal(mock.requests.length, 0)
})

test("library pagination advances p_offset until a short page arrives", async () => {
  fake.library = Array.from({ length: 1001 }, (_, index) => movie(index + 1, { profile_id: 1 }))
  const result = await pull(context(), {})
  assert.equal(result.entries.length, 1001)
  const offsets = fake.callsTo("sync_pull_library").map((call) => call.body.p_offset)
  assert.deepEqual(offsets, [0, 500, 1000])
  assert.ok(fake.callsTo("sync_pull_library").every((call) => call.body.p_limit === 500 && call.body.p_profile_id === 1))
})

test("an exact multiple of the library page size ends after the empty page", async () => {
  fake.library = Array.from({ length: 500 }, (_, index) => movie(index + 1))
  const result = await pull(context(), {})
  assert.equal(result.entries.length, 500)
  const offsets = fake.callsTo("sync_pull_library").map((call) => call.body.p_offset)
  assert.deepEqual(offsets, [0, 500])
})

test("watch history is read only when enabled and is paged from 1", async () => {
  fake.library = [movie(550)]
  fake.history = Array.from({ length: 501 }, (_, index) => ({
    content_id: `tmdb:${1000 + index}`,
    content_type: "movie",
    title: `Watched ${index + 1}`,
    watched_at: 1000 - index,
    profile_id: 1,
  }))
  fake.history.unshift({ content_id: "tmdb:9001", content_type: "series", season: 1, episode: 7, watched_at: 2000 })
  // 502 rows: pages of 500 + 2.

  const result = await pull(context({ watchHistory: "true" }), {})
  const historyCalls = fake.callsTo("sync_pull_watched_items")
  assert.deepEqual(historyCalls.map((call) => call.body), [
    { p_profile_id: 1, p_page: 1, p_page_size: 500 },
    { p_profile_id: 1, p_page: 2, p_page_size: 500 },
  ])
  assert.equal(result.entries.length, 503)
  const seriesEntry = result.entries.find((entry) => entry.ref.nativeId === "9001")
  assert.equal(seriesEntry?.status, "in-progress")
  assert.equal(seriesEntry?.progress, 1)
  const fromHistory = result.entries.find((entry) => entry.ref.nativeId === "1000")
  assert.equal(fromHistory?.status, "completed")
  assert.equal(fromHistory?.title, "Watched 1")
})

test("history pagination stops on a short page and respects the page cap", async () => {
  fake.history = Array.from({ length: 500 }, (_, index) => ({
    content_id: `tmdb:${2000 + index}`,
    content_type: "movie",
    watched_at: index + 1,
  }))
  const short = await pull(context({ watchHistory: "true" }), {})
  assert.equal(short.entries.length, 500)
  assert.deepEqual(fake.callsTo("sync_pull_watched_items").map((call) => call.body.p_page), [1, 2])

  // More than the page cap (200 pages * 500) can never finish inside one sync.
  ;({ fake } = setupConnection())
  // Return full pages forever so the page cap is reached quickly.
  fake.override = (_request, _fake, path) => {
    if (path === "/rest/v1/rpc/sync_pull_watched_items") {
      const rows = Array.from({ length: 500 }, () => ({ content_id: "tmdb:777", content_type: "movie", watched_at: 1 }))
      return jsonResponse(200, rows)
    }
    return undefined
  }
  const capped = await expectProviderError(pull(context({ watchHistory: "true" }), {}))
  assert.equal(capped.code, "unavailable")
  assert.equal(fake.callsTo("sync_pull_watched_items").length, 200)
})

test("expired invocation deadlines stop multi-page reads before starting a new page", async () => {
  fake.library = Array.from({ length: 700 }, (_, index) => movie(index + 1))
  const past = new Date(Date.now() - 5_000).toISOString()
  const library = await expectProviderError(pull(context({}, { deadline: past }), {}))
  assert.equal(library.code, "unavailable")
  assert.match(library.message, /time limit/i)
  assert.equal(fake.callsTo("sync_pull_library").length, 1)

  ;({ fake } = setupConnection(fake))
  fake.library = []
  fake.history = Array.from({ length: 700 }, (_, index) => ({
    content_id: `tmdb:${3000 + index}`,
    content_type: "movie",
    watched_at: index + 1,
  }))
  const history = await expectProviderError(pull(context({ watchHistory: "true" }, { deadline: past }), {}))
  assert.equal(history.code, "unavailable")
  assert.match(history.message, /time limit/i)
  assert.equal(fake.callsTo("sync_pull_watched_items").length, 1)
})

test("sync still succeeds when record storage is unavailable", async () => {
  mock.failRecordReads = true
  mock.failRecordWrites = true
  mock.failRecordDeletes = true
  fake.library = [movie(550)]
  const first = await pull(context(), {})
  assert.equal(first.entries.length, 1)
  assert.equal(fake.signIns, 1)

  // Nothing was cached, so the next sync signs in again but still works.
  const second = await pull(context(), {})
  assert.equal(second.entries.length, 1)
  assert.equal(fake.signIns, 2)
})

test("an unreadable cached record is ignored and replaced by a fresh sign-in", async () => {
  await pull(context(), {})
  await writeTokenRecord("not json at all")
  fake.revokeAccessTokens()
  const result = await pull(context(), {})
  assert.equal(result.entries.length, 0)
  assert.equal(fake.signIns, 2)
  const token = await readTokenRecord()
  assert.equal(token?.access, "access-2")
})

test("a 401 on the library read after sign-in requires re-authentication", async () => {
  await pull(context(), {})
  fake.override = (_request, _fake, path) => {
    if (path === "/rest/v1/rpc/sync_pull_library") return jsonResponse(401, { message: "JWT expired" })
    return undefined
  }
  const error = await expectProviderError(pull(context(), {}))
  assert.equal(error.code, "needs-auth")
  // Cached session was refreshed, retried, rejected again, then cleared.
  assert.equal(fake.refreshes, 1)
  assert.equal(mock.recordStore.has(await tokenRecordKey()), false)
  assert.ok(mock.recordDeletes.includes(await tokenRecordKey()))
})

test("token response parsers tolerate missing fields and garbage", () => {
  const now = 1_700_000_000_000
  const parsed = parseTokenResponse(
    JSON.stringify({ access_token: " a ", refresh_token: "", expires_in: 120 }),
    now,
    "old-refresh",
  )
  assert.deepEqual(parsed, { access: "a", refresh: "old-refresh", expiresAt: now + 120_000 })
  assert.equal(parseTokenResponse(JSON.stringify({ access_token: "a" }), now)?.expiresAt, now + 3_600_000)
  assert.equal(parseTokenResponse(JSON.stringify({ refresh_token: "r" }), now), null)
  assert.equal(parseTokenResponse("not json", now), null)
  assert.equal(parseTokenResponse("", now), null)
  assert.equal(parseTokenResponse("null", now), null)

  assert.deepEqual(parseStoredToken(JSON.stringify({ access: "a", refresh: "r", expiresAt: 42 })), {
    access: "a",
    refresh: "r",
    expiresAt: 42,
  })
  assert.equal(parseStoredToken("{}"), null)
  assert.equal(parseStoredToken("garbage"), null)
  assert.equal(parseStoredToken(""), null)
})

test("retryAfterSeconds reads Retry-After and X-RateLimit-Reset", () => {
  const now = 1_700_000_000_000
  assert.equal(retryAfterSeconds({ "retry-after": "7" }, now), 7)
  assert.equal(retryAfterSeconds({ "retry-after": "0" }, now), 1)
  assert.equal(retryAfterSeconds({ "retry-after": "not-a-date" }, now), 60)
  assert.equal(retryAfterSeconds({ "Retry-After": "12" }, now), 12)
  assert.equal(retryAfterSeconds({}, now), 60)
  assert.equal(retryAfterSeconds(undefined, now), 60)

  const inThirty = new Date(now + 30_000).toUTCString()
  const fromDate = retryAfterSeconds({ "retry-after": inThirty }, now)
  assert.ok(fromDate >= 28 && fromDate <= 31, `fromDate=${fromDate}`)

  assert.equal(retryAfterSeconds({ "x-ratelimit-reset": "45" }, now), 45)
  const epochSeconds = Math.ceil(now / 1000) + 20
  const fromEpoch = retryAfterSeconds({ "x-ratelimit-reset": String(epochSeconds) }, now)
  assert.ok(fromEpoch >= 19 && fromEpoch <= 21, `fromEpoch=${fromEpoch}`)
  const epochMs = now + 25_000
  const fromMs = retryAfterSeconds({ "x-ratelimit-reset": String(epochMs) }, now)
  assert.equal(fromMs, 25)
})

async function writeSelectionRecord(profileIndex: number, key = "nuvio.profile-choice.connection-1"): Promise<void> {
  mock.recordStore.set(key, {
    key,
    revision: "manual",
    value: { kind: "text", text: JSON.stringify({ profileIndex }) },
  })
}

function readProfileCacheRecord(key = "nuvio.profiles.connection-1"): Record<string, unknown> | null {
  const item = mock.recordStore.get(key)
  if (!item) return null
  const value = item.value as { kind?: string; text?: string }
  if (value.kind !== "text" || typeof value.text !== "string") return null
  return JSON.parse(value.text) as Record<string, unknown>
}

test("a typed profile name selects the matching real Nuvio profile", async () => {
  fake.library = [movie(10, { profile_id: 1 }), movie(20, { profile_id: 2 })]
  const result = await pull(context({ profile: "  kids  " }), {})
  assert.deepEqual(result.entries.map((entry) => entry.ref.nativeId), ["20"])
  for (const call of fake.rpcCalls) {
    if (call.name === "sync_pull_profiles") continue
    assert.equal(call.body.p_profile_id, 2, `${call.name} used the wrong profile`)
  }
  assert.equal(mock.logs.length, 1)
  assert.match(mock.logs[0]!, /profile "Kids" \(#2\)/)
})

test("blank profile uses the account's first real profile even with gaps in numbering", async () => {
  fake.profiles = [
    { id: "p5", profile_index: 5, name: "Guest" },
    { id: "p2", profile_index: 2, name: "Kids" },
  ]
  await pull(context({ profile: "" }), {})
  for (const call of fake.rpcCalls) {
    if (call.name === "sync_pull_profiles") continue
    assert.equal(call.body.p_profile_id, 2, `${call.name} used the wrong profile`)
  }
  assert.match(mock.logs[0]!, /profile "Kids" \(#2\)/)

  // Numbers are Nuvio's own profile_index, not the position in the list.
  await pull(context({ profile: "5" }), {})
  for (const call of fake.rpcCalls.slice(-2)) assert.equal(call.body.p_profile_id, 5)
  assert.match(mock.logs[1]!, /profile "Guest" \(#5\)/)
})

test("an unknown or ambiguous profile name is rejected with the account's real profiles", async () => {
  const unknown = await expectProviderError(pull(context({ profile: "Teens" }), {}))
  assert.equal(unknown.code, "needs-auth")
  assert.match(unknown.message, /"Teens"/)
  assert.match(unknown.message, /#1 Main/)
  assert.match(unknown.message, /#2 Kids/)
  assert.equal(fake.callsTo("sync_pull_library").length, 0)
  assert.equal(fake.callsTo("sync_pull_watch_progress").length, 0)
  assert.equal(mock.logs.length, 0)

  fake.profiles = [
    { id: "p1", profile_index: 1, name: "Main" },
    { id: "p2", profile_index: 2, name: "Kids" },
    { id: "p3", profile_index: 3, name: "kids" },
  ]
  const ambiguous = await expectProviderError(pull(context({ profile: "Kids" }), {}))
  assert.equal(ambiguous.code, "needs-auth")
  assert.match(ambiguous.message, /More than one/)
  assert.match(ambiguous.message, /#3 kids/)
  assert.equal(fake.callsTo("sync_pull_library").length, 0)
  assert.equal(mock.logs.length, 0)
})

test("a connection probe caches the real profile list in a personal record", async () => {
  await pull(context(), null)
  const cache = readProfileCacheRecord()
  assert.deepEqual(cache?.profiles, [
    { index: 1, name: "Main" },
    { index: 2, name: "Kids" },
  ])
  assert.equal(cache?.activeIndex, 1)
  assert.equal(cache?.v, 1)
  assert.equal(mock.recordStore.get("nuvio.profiles.connection-1")?.scope, "personal")
  assert.equal(mock.logs.length, 0, "probes do not log an import summary")
})

test("a profile chosen on the connection page wins over the typed profile field", async () => {
  fake.library = [movie(10, { profile_id: 1 }), movie(20, { profile_id: 2 })]
  await writeSelectionRecord(2)
  const result = await pull(context({ profile: "1" }), {})
  assert.deepEqual(result.entries.map((entry) => entry.ref.nativeId), ["20"])
  assert.match(mock.logs[0]!, /profile "Kids" \(#2\)/)
  assert.equal(readProfileCacheRecord()?.activeIndex, 2)
  assert.ok(mock.recordGets.includes("nuvio.profile-choice.connection-1"))
})

test("a saved selection that no longer exists falls back to the typed profile", async () => {
  await writeSelectionRecord(4)
  await pull(context({ profile: "Kids" }), null)
  for (const call of fake.rpcCalls) {
    if (call.name === "sync_pull_profiles") continue
    assert.equal(call.body.p_profile_id, 2)
  }
  assert.equal(readProfileCacheRecord()?.activeIndex, 2)
})

test("successful syncs update the cached list and active profile", async () => {
  await writeSelectionRecord(2)
  fake.profiles = [
    { id: "p1", profile_index: 1, name: "Main" },
    { id: "p3", profile_index: 3, name: "Studio" },
  ]
  await pull(context({ profile: "Main" }), null)
  const cache = readProfileCacheRecord()
  assert.deepEqual(cache?.profiles, [
    { index: 1, name: "Main" },
    { index: 3, name: "Studio" },
  ])
  // Saved selection 2 is gone, so the typed profile "Main" is used.
  assert.equal(cache?.activeIndex, 1)
})

test("syncs without a connection ID resolve profiles but skip profile records", async () => {
  await pull(context({ profile: "Kids" }, { connectionId: undefined }), {})
  assert.ok(!mock.recordSets.some((key) => key.startsWith("nuvio.profiles.")))
  assert.ok(!mock.recordGets.some((key) => key.startsWith("nuvio.profile-choice.")))
  assert.match(mock.logs[0]!, /profile "Kids" \(#2\)/)
})

test("an account without stored profiles uses Nuvio's implicit first profile", async () => {
  fake.profiles = []
  await pull(context({ profile: "" }), {})
  for (const call of fake.rpcCalls) {
    if (call.name === "sync_pull_profiles") continue
    assert.equal(call.body.p_profile_id, 1)
  }
  assert.match(mock.logs[0]!, /profile "Profile 1" \(#1\)/)
  assert.deepEqual(readProfileCacheRecord()?.profiles, [{ index: 1, name: "Profile 1" }])
})

test("an unexpected profile response is reported as unavailable", async () => {
  fake.override = (_request, _fake, path) => {
    if (path === "/rest/v1/rpc/sync_pull_profiles") return jsonResponse(200, { unexpected: true })
    return undefined
  }
  const error = await expectProviderError(pull(context({ profile: "Main" }), {}))
  assert.equal(error.code, "unavailable")
  assert.equal(fake.callsTo("sync_pull_library").length, 0)
  assert.equal(mock.logs.length, 0)
})
