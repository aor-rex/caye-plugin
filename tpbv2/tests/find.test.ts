import { test, beforeEach } from "node:test"
import assert from "node:assert/strict"
import { mock, find } from "./harness.ts"

beforeEach(() => {
  mock.reset()
})

test("empty query returns empty complete page", async () => {
  const result = await find({} as any, {})
  assert.deepEqual(result, { items: [], state: "complete" })
  assert.equal(mock.requests.length, 0)
})

test("maps apibay results to DownloadOptions", async () => {
  mock.httpHandler = async () => ({
    status: 200,
    headers: {},
    body: JSON.stringify([
      {
        id: "123",
        name: "Daredevil.S01E01.1080p.WEB.x264-GROUP",
        info_hash: "ABCDEF0123456789ABCDEF0123456789ABCDEF01",
        leechers: "2",
        seeders: "42",
        size: "1073741824",
        username: "uploader",
        added: "1700000000",
        status: "vip",
        category: "205",
        imdb: "tt3322312",
      },
      {
        id: "0",
        name: "No results returned",
        info_hash: "0000000000000000000000000000000000000000",
      },
    ]),
  })

  const result = await find({} as any, { text: "Daredevil 2015", season: 1, number: 1, limit: 10 })
  assert.equal(result.state, "complete")
  assert.equal(result.items.length, 1)
  const item = result.items[0]!
  assert.equal(item.kind, "torrent")
  assert.equal(item.id, "123")
  assert.equal(item.seeders, 42)
  assert.equal(item.size, 1073741824)
  assert.equal(item.resolution, "1080p")
  assert.match(item.magnet || "", /^magnet:\?xt=urn:btih:ABCDEF0123456789ABCDEF0123456789ABCDEF01/)
  assert.equal(item.eligible, true)
  assert.equal(mock.requests.length, 1)
  assert.match(mock.requests[0].url, /apibay\.org\/q\.php\?q=/)
})
