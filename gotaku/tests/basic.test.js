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

test("find returns Caye source tracks with kind", async () => {
  const res = await mod.find({}, { nativeId: "a5c0j6/pzcaix/1" })
  assert.equal(res.items.length, 3)
  for (const item of res.items) {
    assert.equal(item.origin, "hls")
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
