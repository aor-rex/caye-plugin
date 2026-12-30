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

test("list returns audio choices for Caye source selection", async () => {
  globalThis.fetch = async (url) => {
    if (String(url).includes("/episodes")) {
      return jsonFetchResponse({ data: [
        { id: "e1", number: 1, name: "Ep 1", sub: true, dub: false },
        { id: "e2", number: 2, name: "Ep 2", sub: true, dub: true },
      ] })
    }
    throw new Error(`unexpected fetch: ${url}`)
  }
  globalThis.caye.http = async () => ({ status: 200, body: "", headers: {} })
  const res = await mod.list({}, { nativeId: "yvjik6" })
  assert.equal(res.state, "complete")
  assert.equal(res.installments.length, 2)
  assert.deepEqual(res.choices, {
    audio: [
      { id: "sub", label: "Sub" },
      { id: "hard_sub", label: "Hardsub" },
      { id: "dub", label: "Dub" },
    ],
  })
})

test("find returns Caye source tracks with kind and audio choices", async () => {
  const res = await mod.find({}, { nativeId: "a5c0j6/pzcaix/1" })
  assert.equal(res.items.length, 3)
  assert.deepEqual(res.items.map((item) => item.id), ["sub", "hard_sub", "dub"])
  for (const item of res.items) {
    assert.equal(item.origin, "hls")
    assert.equal(item.choices?.audio, item.id)
    assert.deepEqual(item.tracks, [
      { id: "auto", kind: "video", language: "und", role: "main", label: "Video" },
    ])
  }
})

function jsonFetchResponse(obj) {
  const body = Buffer.from(JSON.stringify(obj), "utf8")
  return {
    status: 200,
    headers: { get: (name) => (name.toLowerCase() === "content-type" ? "application/json" : null) },
    arrayBuffer: async () => body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength),
  }
}

function mockEmbedFetch(embedUrl = "https://embed.test/e/1") {
  globalThis.fetch = async (url) => {
    if (String(url).includes("/episodes/")) {
      return jsonFetchResponse({ data: { url: embedUrl } })
    }
    throw new Error(`unexpected fetch: ${url}`)
  }
}

test("resolve returns the inner caye.http handle, not the response wrapper", async () => {
  mockEmbedFetch()
  const inner = {
    id: "handle-1",
    mediaType: "text/html",
    size: 42,
    expiresAt: "2027-01-01T00:00:00Z",
  }
  globalThis.caye.http = async (opts) => {
    if (opts.mode === "handle") {
      return { status: 200, url: "https://embed.test/e/1", headers: { "content-type": "text/html" }, body: "<html>", handle: inner }
    }
    return { status: 200, body: "<html>no manifest here</html>", headers: {} }
  }

  const res = await mod.resolve({}, { ref: { nativeId: "t/e/1" }, sourceId: "dub" })
  assert.equal(res.id, "dub")
  assert.equal(res.origin, "http")
  assert.equal(res.expiresAt, inner.expiresAt)
  assert.deepEqual(res.handle, inner)
})

const MANIFEST_KEY = new Uint8Array([
  69, 142, 84, 3, 196, 10, 115, 51, 39, 6, 223, 64, 97, 147, 221, 107,
  4, 10, 46, 169, 122, 107, 181, 155, 82, 178, 148, 166, 16, 6, 230, 239,
])
const MANIFEST_INFO = new TextEncoder().encode("manifest-resp|v1")

function b64urlEncode(bytes) {
  return Buffer.from(bytes).toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "")
}

function b64urlDecode(text) {
  const b64 = text.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((text.length + 3) % 4)
  return new Uint8Array(Buffer.from(b64, "base64"))
}

async function encryptManifestResponse(nonce, manifest) {
  const imported = await crypto.subtle.importKey("raw", MANIFEST_KEY, "HKDF", false, ["deriveBits"])
  const bits = await crypto.subtle.deriveBits(
    { name: "HKDF", hash: "SHA-256", salt: nonce, info: MANIFEST_INFO },
    imported,
    256,
  )
  const key = await crypto.subtle.importKey("raw", new Uint8Array(bits), "AES-GCM", false, ["encrypt"])
  const iv = crypto.getRandomValues(new Uint8Array(12))
  const plain = new TextEncoder().encode(JSON.stringify(manifest))
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, plain))
  const packed = new Uint8Array(iv.length + ct.length)
  packed.set(iv)
  packed.set(ct, iv.length)
  return b64urlEncode(packed)
}

async function decryptManifestToken(token) {
  const packed = b64urlDecode(token)
  const iv = packed.subarray(0, 12)
  const ct = packed.subarray(12)
  const key = await crypto.subtle.importKey("raw", MANIFEST_KEY, "AES-GCM", false, ["decrypt"])
  const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv }, key, ct)
  return JSON.parse(new TextDecoder().decode(plain))
}

test("resolve hls returns the issued handle from res.handle with its expiry", async () => {
  mockEmbedFetch("https://embed.test/e/2")
  const base = "https://manifest.test/m"
  const stamp = "stamp-123"
  const streamUrl = "https://stream.test/master.m3u8"
  const inner = {
    id: "handle-2",
    mediaType: "application/vnd.apple.mpegurl",
    size: 1022,
    expiresAt: "2027-01-02T03:04:05Z",
  }
  let handleCalls = 0
  globalThis.caye.http = async (opts) => {
    if (opts.mode === "handle") {
      handleCalls += 1
      assert.equal(opts.url, streamUrl)
      return { status: 200, url: streamUrl, headers: {}, body: "", handle: inner }
    }
    if (opts.url === "https://embed.test/e/2") {
      return {
        status: 200,
        body: `<div data-manifest-base="${base}" data-manifest-stamp="${stamp}"></div>`,
        headers: {},
      }
    }
    if (opts.url.startsWith(`${base}/`)) {
      const payload = await decryptManifestToken(opts.url.slice(base.length + 1))
      assert.equal(payload.stamp, stamp)
      const nonce = b64urlDecode(payload.nonce)
      const body = await encryptManifestResponse(nonce, { source: streamUrl, title: "Ep 2", expiresAt: 12345 })
      return { status: 200, body, headers: {} }
    }
    throw new Error(`unexpected caye.http url: ${opts.url}`)
  }

  const res = await mod.resolve({}, { ref: { nativeId: "t/e/2" }, sourceId: "sub" })
  assert.equal(handleCalls, 1)
  assert.equal(res.id, "sub")
  assert.equal(res.origin, "hls")
  assert.equal(res.expiresAt, inner.expiresAt)
  assert.deepEqual(res.handle, inner)
  assert.equal(res.metadata.title, "Ep 2")
})

function binaryFetchResponse(bytes, contentType = "application/octet-stream") {
  const body = Buffer.from(bytes)
  return {
    status: 200,
    headers: { get: (name) => (name.toLowerCase() === "content-type" ? contentType : null) },
    arrayBuffer: async () => body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength),
  }
}

async function hkdfPlaylistKey(keySeedBytes, token) {
  const imported = await crypto.subtle.importKey("raw", keySeedBytes, "HKDF", false, ["deriveBits"])
  const bits = await crypto.subtle.deriveBits(
    { name: "HKDF", hash: "SHA-256", salt: new TextEncoder().encode(token), info: new TextEncoder().encode("pl|v1") },
    imported,
    256,
  )
  return new Uint8Array(bits)
}

async function encryptPlaylist(keySeedBytes, token, text) {
  const key = await hkdfPlaylistKey(keySeedBytes, token)
  const imported = await crypto.subtle.importKey("raw", key, "AES-GCM", false, ["encrypt"])
  const iv = crypto.getRandomValues(new Uint8Array(12))
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv }, imported, new TextEncoder().encode(text)))
  const out = new Uint8Array(iv.length + ct.length)
  out.set(iv)
  out.set(ct, iv.length)
  return out
}

function segmentCounter(segmentUrl) {
  const pathname = new URL(segmentUrl).pathname
  const parts = pathname.split("/").filter(Boolean)
  const t6 = parts.slice(2).join("/").replace(/\.[^./]*$/, "")
  return t6
}

async function aesCtrWithT6(keySeedBytes, segmentUrl, data) {
  const t6 = segmentCounter(segmentUrl)
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(t6)))
  const counter = new Uint8Array(16)
  counter.set(digest.subarray(0, 8), 0)
  const key = await crypto.subtle.importKey("raw", keySeedBytes, "AES-CTR", false, ["encrypt", "decrypt"])
  return new Uint8Array(await crypto.subtle.encrypt({ name: "AES-CTR", counter, length: 128 }, key, data))
}

function parseRouteQuery(routeUrl) {
  const q = routeUrl.split("?")[1]
  const params = new URLSearchParams(q)
  return { d: params.get("d"), sig: params.get("sig") }
}

test("resolve stages a rewritten master playlist and the stream route decrypts playlists and segments", async () => {
  const embedUrl = "https://embed.test/e/3"
  const base = "https://manifest.test/m"
  const stamp = "stamp-route"
  const keySeedBytes = crypto.getRandomValues(new Uint8Array(32))
  const keySeed = b64urlEncode(keySeedBytes)
  const token = "pl-token-1"
  const streamUrl = `https://stream.test/p/1/123/${token}/master`
  const variant360 = `https://stream.test/p/1/123/${token}/v360`
  const variant720 = `https://stream.test/p/1/123/${token}/v720`
  const variant1080 = `https://stream.test/p/1/123/${token}/v1080`
  const segmentUrl = "https://cdn.test/s/1/seg0.ts"

  const masterText = [
    "#EXTM3U",
    "#EXT-X-VERSION:4",
    "#EXT-X-STREAM-INF:BANDWIDTH=563200,RESOLUTION=640x360",
    variant360,
    "#EXT-X-STREAM-INF:BANDWIDTH=2048000,RESOLUTION=1280x720",
    variant720,
    "#EXT-X-STREAM-INF:BANDWIDTH=3891200,RESOLUTION=1920x1080",
    variant1080,
    "",
  ].join("\n")
  const variantText = [
    "#EXTM3U",
    "#EXT-X-VERSION:3",
    "#EXT-X-TARGETDURATION:5",
    "#EXT-X-MEDIA-SEQUENCE:0",
    "#EXT-X-PLAYLIST-TYPE:VOD",
    "#EXTINF:5.000000,",
    segmentUrl,
    "#EXT-X-ENDLIST",
    "",
  ].join("\n")

  const masterBlob = await encryptPlaylist(keySeedBytes, token, masterText)
  const variantBlob = await encryptPlaylist(keySeedBytes, token, variantText)

  const plainSegment = new Uint8Array(8192 + 128)
  for (let i = 0; i < plainSegment.length; i++) plainSegment[i] = i % 251
  const encryptedHead = await aesCtrWithT6(keySeedBytes, segmentUrl, plainSegment.subarray(0, 8192))
  const encryptedSegment = new Uint8Array(plainSegment.length)
  encryptedSegment.set(encryptedHead)
  encryptedSegment.set(plainSegment.subarray(8192), 8192)

  const records = new Map()
  let stagedText = ""
  globalThis.caye.records = {
    async get({ key }) {
      if (!records.has(key)) throw { code: "not_found" }
      return { revision: "1", value: { kind: "text", text: records.get(key) } }
    },
    async set({ key, value }) {
      records.set(key, value.text)
      return { revision: "1", value }
    },
  }
  globalThis.caye.stage = async ({ data, mediaType, final }) => {
    assert.equal(final, true)
    assert.equal(mediaType, "application/vnd.apple.mpegurl")
    stagedText = Buffer.from(data, "base64").toString("utf8")
    return {
      handle: { id: "handle-staged", size: Buffer.from(data, "base64").length, mediaType, expiresAt: "2027-01-03T00:00:00Z" },
    }
  }
  globalThis.caye.http = async (opts) => {
    if (opts.url === embedUrl) {
      return {
        status: 200,
        body: `<div data-manifest-base="${base}" data-manifest-stamp="${stamp}"></div>`,
        headers: {},
      }
    }
    if (opts.url.startsWith(`${base}/`)) {
      const payload = await decryptManifestToken(opts.url.slice(base.length + 1))
      const nonce = b64urlDecode(payload.nonce)
      const body = await encryptManifestResponse(nonce, {
        source: streamUrl,
        keySeed,
        token,
        title: "Ep 3",
        expiresAt: 12345,
        obf: { segmentBytes: 8192, version: 1, mode: "encrypted" },
      })
      return { status: 200, body, headers: {} }
    }
    return { status: 404, body: "", headers: {} }
  }
  globalThis.fetch = async (url) => {
    if (String(url).includes("/episodes/")) {
      return jsonFetchResponse({ data: { url: embedUrl } })
    }
    if (url === streamUrl) return binaryFetchResponse(masterBlob)
    if (url === variant360) return binaryFetchResponse(variantBlob)
    if (url === segmentUrl) return binaryFetchResponse(encryptedSegment)
    throw new Error(`unexpected fetch: ${url}`)
  }

  const resolved = await mod.resolve({}, { ref: { nativeId: "t/e/3" }, sourceId: "sub" })
  assert.equal(resolved.origin, "artifact")
  assert.equal(resolved.handle.id, "handle-staged")
  assert.equal(resolved.expiresAt, "2027-01-03T00:00:00Z")
  assert.equal((stagedText.match(/#EXT-X-STREAM-INF/g) || []).length, 3)
  const variantLines = stagedText.split("\n").filter((l) => l.startsWith("/p/com.aorrex.gotaku/stream/v?"))
  assert.equal(variantLines.length, 3)

  const vq = parseRouteQuery(variantLines[0])
  const variantRes = await mod.handleStreamRoute({ method: "GET", path: "/stream/v", query: vq, headers: {} })
  assert.equal(variantRes.status, 200)
  assert.equal(variantRes.headers["content-type"], "application/vnd.apple.mpegurl")
  assert.ok(variantRes.body.includes("#EXTINF:5.000000,"))
  const segmentLines = variantRes.body.split("\n").filter((l) => l.startsWith("/p/com.aorrex.gotaku/stream/s?"))
  assert.equal(segmentLines.length, 1)

  const sq = parseRouteQuery(segmentLines[0])
  const segmentRes = await mod.handleStreamRoute({ method: "GET", path: "/stream/s", query: sq, headers: {} })
  assert.equal(segmentRes.status, 200)
  assert.equal(segmentRes.headers["content-type"], "video/mp2t")
  const decrypted = new Uint8Array(Buffer.from(segmentRes.bodyBase64, "base64"))
  assert.deepEqual(decrypted, plainSegment)

  const bad = await mod.handleStreamRoute({ method: "GET", path: "/stream/v", query: { d: vq.d, sig: "tampered" }, headers: {} })
  assert.equal(bad.status, 403)
})
