import { test, beforeEach } from "node:test"
import assert from "node:assert/strict"
import { mock, find } from "./harness.ts"

beforeEach(() => {
  mock.reset()
})

test("empty query returns empty complete page", async () => {
  const result = await find({ config: {} } as any, {})
  assert.deepEqual(result, { items: [], state: "complete" })
})

test("returns empty when imdb cannot be resolved", async () => {
  mock.httpHandler = async () => ({ status: 200, headers: {}, body: JSON.stringify({ results: [] }) })
  const result = await find({ config: {} } as any, { text: "No Such Show 2099" })
  assert.deepEqual(result, { items: [], state: "complete" })
})

test("parses torrentio streams into DownloadOptions", async () => {
  mock.httpHandler = async (req: any) => {
    const url = String(req.url)
    if (url.includes("/search/movie")) {
      return { status: 200, headers: {}, body: JSON.stringify({ results: [{ id: 27205, title: "Inception" }] }) }
    }
    if (url.includes("/movie/27205?")) {
      return { status: 200, headers: {}, body: JSON.stringify({ id: 27205, external_ids: { imdb_id: "tt1375666" } }) }
    }
    if (url.includes("/stream/movie/tt1375666")) {
      return {
        status: 200,
        headers: {},
        body: JSON.stringify({
          streams: [
            {
              name: "Torrentio\n1080p",
              title: "Inception 2010 1080p BluRay\n👤 120 💾 12.5 GB ⚙️ rarbg\n",
              infoHash: "abcdef0123456789abcdef0123456789abcdef01",
              sources: ["tracker:udp://tracker.example.com:80"],
            },
          ],
        }),
      }
    }
    return { status: 404, headers: {}, body: "" }
  }

  const result = await find({ config: {} } as any, { text: "Inception 2010", limit: 5 })
  assert.equal(result.state, "complete")
  assert.equal(result.items.length, 1)
  const item = result.items[0]!
  assert.equal(item.kind, "torrent")
  assert.equal(item.infoHash, "abcdef0123456789abcdef0123456789abcdef01")
  assert.equal(item.seeders, 120)
  assert.equal(item.size, 13421772800)
  assert.equal(item.resolution, "1080p")
  assert.match(item.magnet || "", /tracker\.example\.com/)
})
