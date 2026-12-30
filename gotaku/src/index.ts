import type { Context } from "./caye.ts"

declare const caye: any

const PROVIDER_ID = "com.aorrex.gotaku:source"
const API = "https://gotaku.to/api/v1"
const SITE = "https://gotaku.to"
const K = 11

const G8_1 = [56,128,218,248,116,126,162,56,192,137,83,214,121,83,205,121,104,115,213,119,54,162,65,14,92,77,47,165,180,36,202,87]
const G8_2 = [205,140,255,53,176,133,53,116,80,35,157,160,253,107,67,35,12,33,196,96,177,217,234,132,104,96,208,170,130,180,227,80]
const KEY_MATERIAL = Uint8Array.from(G8_2, (b, i) => b ^ G8_1[i])
const INFO = new TextEncoder().encode("api-seal|v1")

// gotakuplay manifest crypto (extracted from embed session bundle)
const MANIFEST_KEY = new Uint8Array([69,142,84,3,196,10,115,51,39,6,223,64,97,147,221,107,4,10,46,169,122,107,181,155,82,178,148,166,16,6,230,239])
const MANIFEST_INFO = new TextEncoder().encode("manifest-resp|v1")

type AnyRecord = Record<string, unknown>

function cleanText(value: unknown, max = 500): string {
  if (typeof value !== "string") return ""
  const text = value.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim()
  return text.length > max ? text.slice(0, max).trim() : text
}
function asRecord(value: unknown): AnyRecord | null {
  if (typeof value === "object" && value !== null && !Array.isArray(value)) return value as AnyRecord
  return null
}
function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : []
}
function num(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined
}
function str(value: unknown): string | undefined {
  const s = cleanText(value, 4000)
  return s || undefined
}

async function httpText(url: string, referer = SITE + "/"): Promise<{status:number, body:string, headers:Record<string,string>}> {
  const res = await caye.http({
    url,
    method: "GET",
    headers: {
      accept: "application/json, text/plain, */*",
      "user-agent": "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
      referer,
    },
  })
  return { status: res.status, body: typeof res.body === "string" ? res.body : "", headers: (res.headers || {}) as Record<string,string> }
}

async function httpBytes(url: string, referer = SITE + "/", origin?: string, accept = "*/*"): Promise<{status:number, bytes:Uint8Array, contentType:string}> {
  const headers: Record<string,string> = {
    accept,
    "user-agent": "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
    referer,
  }
  if (origin) headers.origin = origin
  const res = await fetch(url, { method: "GET", headers })
  const bytes = new Uint8Array(await res.arrayBuffer())
  const ct = String(res.headers.get("content-type") || "").toLowerCase()
  return { status: res.status, bytes, contentType: ct }
}

let cachedAesKey: Uint8Array | null = null
function getAesKey(): Uint8Array {
  if (cachedAesKey) return cachedAesKey
  const cc = (globalThis as any).caye?.crypto
  if (cc?.deriveKey) {
    cachedAesKey = cc.deriveKey({
      algorithm: "hkdf",
      secret: KEY_MATERIAL,
      salt: new Uint8Array(),
      info: INFO,
      hash: "sha256",
      length: 32,
    })
    return cachedAesKey as Uint8Array
  }
  throw new Error("Gotaku: no crypto available")
}

async function getAesKeyWebCrypto(): Promise<CryptoKey> {
  const imported = await crypto.subtle.importKey("raw", KEY_MATERIAL, "HKDF", false, ["deriveKey"])
  return crypto.subtle.deriveKey(
    { name: "HKDF", hash: "SHA-256", salt: new Uint8Array() as any, info: INFO as any },
    imported,
    { name: "AES-GCM", length: 256 },
    false,
    ["decrypt"],
  )
}

async function inflateDeflate(data: Uint8Array): Promise<Uint8Array> {
  const comp = (globalThis as any).caye?.compress
  if (comp?.decompress) {
    for (const fmt of ["deflate", "zlib", "gzip"]) {
      try {
        const out = comp.decompress(fmt, data)
        if (out instanceof Uint8Array) return out
        if (out instanceof ArrayBuffer) return new Uint8Array(out)
        if (ArrayBuffer.isView(out)) return new Uint8Array((out as any).buffer, (out as any).byteOffset, (out as any).byteLength)
        if (out && typeof out === "object" && (out as any).bytes instanceof Uint8Array) return (out as any).bytes
      } catch {}
    }
  }
  if (typeof DecompressionStream !== "undefined") {
    const ds = new DecompressionStream("deflate")
    const stream = new Blob([data as any]).stream().pipeThrough(ds)
    const ab = await new Response(stream).arrayBuffer()
    return new Uint8Array(ab)
  }
  throw new Error("Gotaku: no deflate decompressor available")
}

async function decryptPayload(buf: Uint8Array): Promise<unknown> {
  if (buf.length <= 29 || buf[0] !== K) throw new Error("Gotaku: sealed payload invalid")
  const iv = buf.slice(1, 13)
  const ct = buf.slice(13)
  let decrypted: Uint8Array
  const cc = (globalThis as any).caye?.crypto
  if (cc?.decrypt) {
    const key = getAesKey()
    decrypted = cc.decrypt({ algorithm: "aes-gcm", key, data: ct, iv })
  } else {
    const key = await getAesKeyWebCrypto()
    decrypted = new Uint8Array(await crypto.subtle.decrypt({ name: "AES-GCM", iv: iv as any }, key, ct as any))
  }
  const inflated = await inflateDeflate(decrypted)
  const text = new TextDecoder().decode(inflated)
  return JSON.parse(text)
}

async function apiGetJson(path: string): Promise<unknown> {
  const { status, body } = await httpText(`${API}${path}`)
  if (status < 200 || status >= 300) throw new Error(`Gotaku: http ${status}`)
  return body ? JSON.parse(body) : null
}

async function apiGetEncrypted(path: string): Promise<unknown> {
  const url = `${API}${path}${path.includes("?") ? "&" : "?"}k=${K}`
  const { status, bytes, contentType } = await httpBytes(url)
  if (status < 200 || status >= 300) throw new Error(`Gotaku: http ${status}`)
  if (contentType.includes("application/octet-stream") || (bytes.length > 0 && bytes[0] === K)) {
    return decryptPayload(bytes)
  }
  const text = new TextDecoder().decode(bytes)
  return text ? JSON.parse(text) : null
}

function b64urlEncode(bytes: Uint8Array): string {
  let bin = ""
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i])
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "")
}
function b64urlDecode(s: string): Uint8Array {
  const b64 = s.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((s.length + 3) % 4)
  const bin = atob(b64)
  const out = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i)
  return out
}
function bytesToBase64(bytes: Uint8Array): string {
  const chunk = 0x8000
  let bin = ""
  for (let i = 0; i < bytes.length; i += chunk) {
    bin += String.fromCharCode.apply(null, Array.from(bytes.subarray(i, i + chunk)) as any)
  }
  return btoa(bin)
}
function bytesToB64url(bytes: Uint8Array): string {
  return bytesToBase64(bytes).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "")
}
function hexToBytes(hex: string): Uint8Array {
  const out = new Uint8Array(Math.floor(hex.length / 2))
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16)
  return out
}
function randomHex(byteCount: number): string {
  const raw = new Uint8Array(byteCount)
  crypto.getRandomValues(raw)
  let out = ""
  for (let i = 0; i < raw.length; i++) out += raw[i].toString(16).padStart(2, "0")
  return out
}

function syncCrypto(): any {
  return (globalThis as any).caye?.crypto
}
async function hkdfDerive(secret: Uint8Array, salt: Uint8Array, info: Uint8Array, length = 32): Promise<Uint8Array> {
  const cc = syncCrypto()
  if (cc?.deriveKey) {
    return cc.deriveKey({ algorithm: "hkdf", secret, salt, info, hash: "sha256", length })
  }
  const imported = await crypto.subtle.importKey("raw", secret as any, "HKDF", false, ["deriveBits"])
  const bits = await crypto.subtle.deriveBits(
    { name: "HKDF", hash: "SHA-256", salt: salt as any, info: info as any },
    imported,
    length * 8,
  )
  return new Uint8Array(bits)
}
async function aesGcmDecrypt(key: Uint8Array, iv: Uint8Array, data: Uint8Array): Promise<Uint8Array> {
  const cc = syncCrypto()
  if (cc?.decrypt) {
    return cc.decrypt({ algorithm: "aes-gcm", key, data, iv })
  }
  const imported = await crypto.subtle.importKey("raw", key as any, "AES-GCM", false, ["decrypt"])
  return new Uint8Array(await crypto.subtle.decrypt({ name: "AES-GCM", iv: iv as any }, imported, data as any))
}
async function aesCtrDecrypt(key: Uint8Array, counter: Uint8Array, data: Uint8Array): Promise<Uint8Array> {
  const cc = syncCrypto()
  if (cc?.decrypt) {
    return cc.decrypt({ algorithm: "aes-ctr", key, data, iv: counter })
  }
  const imported = await crypto.subtle.importKey("raw", key as any, "AES-CTR", false, ["decrypt"])
  return new Uint8Array(await crypto.subtle.decrypt({ name: "AES-CTR", counter: counter as any, length: 128 }, imported, data as any))
}
async function sha256Bytes(data: Uint8Array): Promise<Uint8Array> {
  const cc = syncCrypto()
  if (cc?.digest) {
    return cc.digest("sha256", data)
  }
  return new Uint8Array(await crypto.subtle.digest("SHA-256", data as any))
}
async function hmacSha256(key: Uint8Array, data: string): Promise<Uint8Array> {
  const payload = new TextEncoder().encode(data)
  const cc = syncCrypto()
  if (cc?.mac) {
    return cc.mac("sha256", key, payload)
  }
  const imported = await crypto.subtle.importKey("raw", key as any, { name: "HMAC", hash: "SHA-256" }, false, ["sign"])
  return new Uint8Array(await crypto.subtle.sign("HMAC", imported, payload as any))
}

function urlPathname(url: string): string {
  const match = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^/?#]*(.*)$/.exec(url)
  let rest = match ? match[1] : url
  const cut = rest.search(/[?#]/)
  if (cut >= 0) rest = rest.slice(0, cut)
  return rest || "/"
}
function urlPathParts(url: string): string[] {
  return urlPathname(url).split("/").filter(Boolean)
}
function playlistToken(url: string): string {
  return urlPathParts(url)[3] || ""
}
function segmentT6(url: string): string {
  return urlPathParts(url).slice(2).join("/").replace(/\.[^./]*$/, "")
}
function resolveUrl(base: string, ref: string): string {
  if (/^https?:\/\//i.test(ref)) return ref
  if (ref.startsWith("//")) return "https:" + ref
  if (ref.startsWith("/")) {
    const host = /^(https?:\/\/[^/]+)/i.exec(base)
    return (host ? host[1] : "") + ref
  }
  const slash = base.split(/[?#]/)[0].lastIndexOf("/")
  return base.slice(0, slash + 1) + ref
}

async function decryptPlaylistText(keySeed: string, token: string, raw: Uint8Array): Promise<string> {
  if (raw.length >= 4 && raw[0] === 0x23 && raw[1] === 0x45 && raw[2] === 0x58 && raw[3] === 0x54) {
    return new TextDecoder().decode(raw)
  }
  if (raw.length < 29) throw new Error("Gotaku: playlist payload invalid")
  const key = await hkdfDerive(
    b64urlDecode(keySeed),
    new TextEncoder().encode(token),
    new TextEncoder().encode("pl|v1"),
    32,
  )
  const iv = raw.subarray(0, 12)
  const ciphertext = raw.subarray(12)
  const plain = await aesGcmDecrypt(key, iv, ciphertext)
  return new TextDecoder().decode(plain)
}

const STREAM_ROUTE_BASE = "/p/com.aorrex.gotaku/stream"
const STREAM_SECRET_KEY = "stream-signing-secret"
const STREAM_URL_TTL_SECONDS = 6 * 60 * 60
const STREAM_REFERER_ORIGIN = "https://gotakuplay.nl"
const STREAM_HEADERS: Record<string, string> = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET, HEAD, OPTIONS",
  "access-control-allow-headers": "*",
}

interface StreamPayload {
  u: string
  k: string
  n: number
  r?: string
  e: number
}

async function readStreamSecret(): Promise<string> {
  try {
    const rec = await caye.records.get({ key: STREAM_SECRET_KEY, scope: "server" })
    const value = asRecord(rec?.value)
    if (value?.kind === "text" && typeof value.text === "string" && /^[0-9a-f]{64}$/.test(value.text)) {
      return value.text
    }
  } catch {}
  return ""
}
async function getStreamSecret(): Promise<string> {
  const existing = await readStreamSecret()
  if (existing) return existing
  for (let attempt = 0; attempt < 3; attempt++) {
    const secret = randomHex(32)
    try {
      await caye.records.set({
        key: STREAM_SECRET_KEY,
        scope: "server",
        label: "Gotaku stream signing secret",
        expectedRevision: "0",
        value: { kind: "text", text: secret },
      })
      return secret
    } catch (err) {
      const current = await readStreamSecret()
      if (current) return current
      if (attempt === 2) throw err
    }
  }
  throw new Error("Gotaku: unable to create stream signing secret")
}
function stringConstantTimeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false
  let diff = 0
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i)
  return diff === 0
}
async function makeStreamUrl(kind: "v" | "s", payload: StreamPayload): Promise<string> {
  const secret = hexToBytes(await getStreamSecret())
  const encoded = bytesToB64url(new TextEncoder().encode(JSON.stringify(payload)))
  const signature = bytesToB64url(await hmacSha256(secret, `${kind}.${encoded}`))
  return `${STREAM_ROUTE_BASE}/${kind}?d=${encoded}&sig=${signature}`
}
async function readStreamPayload(kind: "v" | "s", d: string, sig: string): Promise<StreamPayload | null> {
  if (!d || !sig) return null
  const secretHex = await readStreamSecret()
  if (!secretHex) return null
  const expected = bytesToB64url(await hmacSha256(hexToBytes(secretHex), `${kind}.${d}`))
  if (!stringConstantTimeEqual(expected, sig)) return null
  try {
    const parsed = asRecord(JSON.parse(new TextDecoder().decode(b64urlDecode(d))))
    if (!parsed) return null
    const u = typeof parsed.u === "string" ? parsed.u : ""
    const k = typeof parsed.k === "string" ? parsed.k : ""
    const n = typeof parsed.n === "number" && parsed.n > 0 ? Math.trunc(parsed.n) : 8192
    const e = typeof parsed.e === "number" ? parsed.e : 0
    const r = typeof parsed.r === "string" ? parsed.r : undefined
    if (!/^https?:\/\//i.test(u) || !k || e < Math.floor(Date.now() / 1000)) return null
    return { u, k, n, r, e }
  } catch {
    return null
  }
}
function routeQueryValue(req: any, name: string): string {
  const value = req?.query?.[name]
  if (typeof value === "string") return value
  if (Array.isArray(value) && typeof value[0] === "string") return value[0]
  return ""
}
async function decryptSegmentBytes(keySeed: string, segmentUrl: string, bytes: Uint8Array, segmentBytes: number): Promise<Uint8Array> {
  const n = Math.max(0, Math.min(segmentBytes, bytes.length))
  if (n === 0) return bytes
  const digest = await sha256Bytes(new TextEncoder().encode(segmentT6(segmentUrl)))
  const counter = new Uint8Array(16)
  counter.set(digest.subarray(0, 8), 0)
  const plain = await aesCtrDecrypt(b64urlDecode(keySeed), counter, bytes.subarray(0, n))
  const out = new Uint8Array(bytes.length)
  out.set(plain, 0)
  out.set(bytes.subarray(n), n)
  return out
}
function textError(status: number, message: string): any {
  return { status, headers: { ...STREAM_HEADERS, "content-type": "text/plain; charset=utf-8" }, body: message }
}
async function rewriteVariantPlaylist(payload: StreamPayload): Promise<any> {
  const res = await httpBytes(payload.u, payload.r || SITE + "/", STREAM_REFERER_ORIGIN)
  if (res.status < 200 || res.status >= 300) return textError(502, `upstream playlist returned ${res.status}`)
  const token = playlistToken(payload.u)
  if (!token) return textError(502, "upstream playlist token missing")
  let text: string
  try {
    text = await decryptPlaylistText(payload.k, token, res.bytes)
  } catch {
    return textError(502, "upstream playlist could not be decrypted")
  }
  const expiresAt = Math.floor(Date.now() / 1000) + STREAM_URL_TTL_SECONDS
  const lines = text.split(/\r?\n/)
  const out: string[] = []
  for (const line of lines) {
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith("#")) {
      out.push(line)
      continue
    }
    const segmentUrl = resolveUrl(payload.u, trimmed)
    const signed = await makeStreamUrl("s", {
      u: segmentUrl,
      k: payload.k,
      n: payload.n,
      r: payload.r,
      e: expiresAt,
    })
    out.push(signed)
  }
  return {
    status: 200,
    headers: { ...STREAM_HEADERS, "content-type": "application/vnd.apple.mpegurl", "cache-control": "no-store" },
    body: out.join("\n"),
  }
}
async function serveSegment(payload: StreamPayload): Promise<any> {
  const res = await httpBytes(payload.u, payload.r || SITE + "/", STREAM_REFERER_ORIGIN)
  if (res.status < 200 || res.status >= 300) return textError(502, `upstream segment returned ${res.status}`)
  let bytes = res.bytes
  try {
    bytes = await decryptSegmentBytes(payload.k, payload.u, bytes, payload.n)
  } catch {
    return textError(502, "upstream segment could not be decrypted")
  }
  return {
    status: 200,
    headers: { ...STREAM_HEADERS, "content-type": "video/mp2t", "cache-control": "no-store" },
    bodyBase64: bytesToBase64(bytes),
  }
}
export async function handleStreamRoute(req: any): Promise<any> {
  const method = String(req?.method || "GET").toUpperCase()
  if (method === "OPTIONS") return { status: 204, headers: STREAM_HEADERS }
  if (method !== "GET" && method !== "HEAD") return textError(405, "method not allowed")
  const path = String(req?.path || "")
  const kind = path.endsWith("/v") ? "v" : path.endsWith("/s") ? "s" : ""
  if (!kind) return textError(404, "not found")
  const payload = await readStreamPayload(kind, routeQueryValue(req, "d"), routeQueryValue(req, "sig"))
  if (!payload) return textError(403, "invalid or expired stream link")
  if (method === "HEAD") {
    return {
      status: 200,
      headers: {
        ...STREAM_HEADERS,
        "content-type": kind === "v" ? "application/vnd.apple.mpegurl" : "video/mp2t",
        "cache-control": "no-store",
      },
    }
  }
  return kind === "v" ? rewriteVariantPlaylist(payload) : serveSegment(payload)
}

async function decryptManifestResponse(nonce: Uint8Array, bodyText: string): Promise<any> {
  const enc = b64urlDecode(bodyText.trim())
  const iv = enc.subarray(0, 12)
  const ct = enc.subarray(12)
  const cc = (globalThis as any).caye?.crypto
  let plain: Uint8Array
  if (cc?.deriveKey && cc?.decrypt) {
    const keyBytes = cc.deriveKey({
      algorithm: "hkdf",
      secret: MANIFEST_KEY,
      salt: nonce,
      info: MANIFEST_INFO,
      hash: "sha256",
      length: 32,
    })
    plain = cc.decrypt({ algorithm: "aes-gcm", key: keyBytes, data: ct, iv })
  } else {
    const imported = await crypto.subtle.importKey("raw", MANIFEST_KEY, "HKDF", false, ["deriveBits"])
    const bits = await crypto.subtle.deriveBits(
      { name: "HKDF", hash: "SHA-256", salt: nonce as any, info: MANIFEST_INFO as any },
      imported,
      256,
    )
    const key = await crypto.subtle.importKey("raw", new Uint8Array(bits), "AES-GCM", false, ["decrypt"])
    plain = new Uint8Array(await crypto.subtle.decrypt({ name: "AES-GCM", iv: iv as any }, key, ct as any))
  }
  return JSON.parse(new TextDecoder().decode(plain))
}

async function buildManifestToken(nonce: Uint8Array, stamp: string): Promise<string> {
  const payload = JSON.stringify({ nonce: b64urlEncode(nonce), stamp })
  const iv = crypto.getRandomValues(new Uint8Array(12))
  const cc = (globalThis as any).caye?.crypto
  let ciphertext: Uint8Array
  if (cc?.encrypt) {
    ciphertext = cc.encrypt({ algorithm: "aes-gcm", key: MANIFEST_KEY, data: new TextEncoder().encode(payload), iv })
  } else {
    const key = await crypto.subtle.importKey("raw", MANIFEST_KEY, "AES-GCM", false, ["encrypt"])
    ciphertext = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv: iv as any }, key, new TextEncoder().encode(payload) as any))
  }
  const packed = new Uint8Array(iv.length + ciphertext.length)
  packed.set(iv)
  packed.set(ciphertext, iv.length)
  return b64urlEncode(packed)
}

function parseEmbedPage(html: string): { base: string; stamp: string } | null {
  const base = (html.match(/data-manifest-base="([^"]+)"/i) || [])[1]
  const stamp = (html.match(/data-manifest-stamp="([^"]+)"/i) || [])[1]
  if (!base || !stamp) return null
  return { base, stamp }
}

async function resolveEmbedManifest(embedUrl: string): Promise<any | null> {
  try {
    const { status, body } = await httpText(embedUrl, SITE + "/")
    if (status < 200 || status >= 300 || !body) return null
    const meta = parseEmbedPage(body)
    if (!meta) return null
    const nonce = crypto.getRandomValues(new Uint8Array(16))
    const token = await buildManifestToken(nonce, meta.stamp)
    const manifestUrl = `${meta.base}/${token}`
    const res = await httpText(manifestUrl, embedUrl)
    if (res.status < 200 || res.status >= 300 || !res.body) return null
    return await decryptManifestResponse(nonce, res.body)
  } catch (err) {
    try { await caye.log(`Gotaku: manifest resolve failed: ${err instanceof Error ? err.message : String(err)}`) } catch {}
    return null
  }
}

function titleToRef(t: AnyRecord): AnyRecord {
  const id = str(t.id) || ""
  const name = str(t.name) || str(t.name_romaji) || "Unknown"
  const episodes = asRecord(t.episodes)
  const latestSub = num(episodes?.latest_sub)
  const latestDub = num(episodes?.latest_dub)
  const total = num(episodes?.total)
  const poster = str(t.poster_url)
  const banner = str(t.banner_url) || str(t.backdrop_url)
  return {
    ref: { providerId: PROVIDER_ID, type: "series", nativeId: id },
    kindId: "caye:video",
    name,
    summary: str(t.synopsis),
    artwork: [
      ...(poster ? [{ role: "cover", mediaType: "image", url: poster }] : []),
      ...(banner ? [{ role: "banner", mediaType: "image", url: banner }] : []),
    ],
    fields: {
      ...(str(t.format) ? { format: str(t.format) } : {}),
      ...(num(t.year) ? { year: num(t.year) } : {}),
      ...(str(t.status) ? { status: str(t.status) } : {}),
      ...(num(t.score) ? { score: num(t.score) } : {}),
      ...(latestSub !== undefined ? { latestSub } : {}),
      ...(latestDub !== undefined ? { latestDub } : {}),
      ...(total !== undefined ? { episodes: total } : {}),
    },
  }
}

export async function search(_context: Context, query: any): Promise<any> {
  const q = cleanText(query?.q ?? query?.text ?? "", 200)
  if (!q) return { items: [], state: "complete" }
  const limit = typeof query?.limit === "number" && query.limit > 0 ? Math.min(50, Math.trunc(query.limit)) : 20
  const data = asRecord(await apiGetJson(`/titles?q=${encodeURIComponent(q)}&limit=${limit}`))
  const items = asArray(data?.data).map((x) => asRecord(x)).filter(Boolean).map((t) => titleToRef(t as AnyRecord))
  return { items, state: "complete" }
}

export async function read(_context: Context, ref: any): Promise<any> {
  const id = cleanText(ref?.nativeId, 100)
  if (!id) throw new Error("Gotaku: missing title id")
  const data = asRecord(await apiGetJson(`/titles/${encodeURIComponent(id)}`))
  const inner = asRecord(data?.data)
  const title = asRecord(inner?.title) || inner
  if (!title) throw new Error("Gotaku: title not found")
  return titleToRef(title)
}

function episodeRef(titleId: string, ep: AnyRecord): AnyRecord {
  const epId = str(ep.id) || ""
  const number = num(ep.number) ?? 0
  const label = str(ep.label) || String(number || "")
  const name = str(ep.name) || `Episode ${label}`
  const fullName = `${label}. ${name}`.replace(/^\.\s*/, name)
  return {
    ref: { providerId: PROVIDER_ID, type: "episode", nativeId: `${titleId}/${epId}/${number}` },
    number,
    name: fullName,
    kindId: "caye:video",
    artwork: str(ep.thumbnail_url) ? [{ role: "thumbnail", mediaType: "image", url: str(ep.thumbnail_url) }] : [],
    fields: {
      number,
      ...(str(ep.aired_at) ? { airedAt: str(ep.aired_at) } : {}),
      ...(ep.is_filler === true ? { filler: true } : {}),
      sub: ep.sub === true,
      dub: ep.dub === true,
    },
  }
}

export async function list(_context: Context, ref: any): Promise<any> {
  const titleId = cleanText(ref?.nativeId, 100)
  if (!titleId) return { installments: [], choices: { audio: [] }, state: "complete" }
  const payload = await apiGetEncrypted(`/titles/${encodeURIComponent(titleId)}/episodes`)
  const data = asRecord(payload)
  const eps = asArray(data?.data).map((x) => asRecord(x)).filter(Boolean) as AnyRecord[]
  const installments = eps.map((ep) => episodeRef(titleId, ep))
  const hasSub = eps.some((ep) => ep.sub === true)
  const hasDub = eps.some((ep) => ep.dub === true)
  const audio = [
    ...(hasSub ? [{ id: "sub", label: "Sub" }] : []),
    { id: "hard_sub", label: "Hardsub" },
    ...(hasDub ? [{ id: "dub", label: "Dub" }] : []),
  ]
  // If flags were missing, still expose all modes.
  const finalAudio = audio.length > 0 ? audio : [
    { id: "sub", label: "Sub" },
    { id: "hard_sub", label: "Hardsub" },
    { id: "dub", label: "Dub" },
  ]
  return { installments, choices: { audio: finalAudio }, state: "complete" }
}

function parseEpisodeNativeId(nativeId: string): { titleId: string; episodeId: string; number: number } {
  const parts = nativeId.split("/")
  const titleId = parts[0] || ""
  const episodeId = parts[1] || ""
  const number = Number(parts[2] || "0") || 0
  return { titleId, episodeId, number }
}

export async function find(_context: Context, ref: any): Promise<any> {
  const nativeId = cleanText(ref?.nativeId, 200)
  const { titleId, episodeId, number } = parseEpisodeNativeId(nativeId)
  if (!episodeId) return { items: [], state: "complete" }

  const modes: Array<{ id: string; label: string; audio: string }> = [
    { id: "sub", label: "Sub", audio: "sub" },
    { id: "hard_sub", label: "Hardsub", audio: "hard_sub" },
    { id: "dub", label: "Dub", audio: "dub" },
  ]
  const expiresAt = new Date(Date.now() + 30 * 60 * 1000).toISOString()
  const items = modes.map((m) => ({
    id: m.id,
    name: m.label,
    origin: "hls",
    capabilities: ["video"],
    expiresAt,
    tracks: [{ id: "auto", kind: "video", language: "und", role: "main", label: "Video" }],
    ranges: [],
    choices: { audio: m.audio },
    metadata: { label: m.label, mode: m.id, titleId, episodeId, number },
  }))
  return { items, state: "complete" }
}

async function rewriteMasterPlaylist(text: string, streamUrl: string, keySeed: string, segmentBytes: number, referer: string): Promise<string> {
  const expiresAt = Math.floor(Date.now() / 1000) + STREAM_URL_TTL_SECONDS
  const lines = text.split(/\r?\n/)
  const out: string[] = []
  for (const line of lines) {
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith("#")) {
      out.push(line)
      continue
    }
    const variantUrl = resolveUrl(streamUrl, trimmed)
    const signed = await makeStreamUrl("v", {
      u: variantUrl,
      k: keySeed,
      n: segmentBytes,
      r: referer,
      e: expiresAt,
    })
    out.push(signed)
  }
  return out.join("\n")
}

export async function resolve(_context: Context, input: any): Promise<any> {
  const ref = asRecord(input?.ref) || {}
  const nativeId = cleanText(ref.nativeId, 200)
  const sourceId = cleanText(input?.sourceId, 50) || "sub"
  const { episodeId } = parseEpisodeNativeId(nativeId)
  if (!episodeId) throw new Error("Gotaku: missing episode id")

  const type = sourceId === "dub" ? "dub" : sourceId === "hard_sub" ? "hard_sub" : "sub"
  const payload = await apiGetEncrypted(`/episodes/${encodeURIComponent(episodeId)}/embed?type=${encodeURIComponent(type)}`)
  const data = asRecord(asRecord(payload)?.data)
  const embedUrl = str(data?.url)
  if (!embedUrl) throw new Error("Gotaku: no embed url")

  // Resolve the actual HLS manifest from gotakuplay embed page.
  const manifest = await resolveEmbedManifest(embedUrl)
  const streamUrl = str(manifest?.source)
  const keySeed = str(manifest?.keySeed)
  const obf = asRecord(manifest?.obf)
  const segmentBytes = num(obf?.segmentBytes) || 8192
  if (streamUrl && keySeed) {
    const token = str(manifest?.token) || playlistToken(streamUrl)
    if (token) {
      const masterRes = await httpBytes(streamUrl, embedUrl, STREAM_REFERER_ORIGIN)
      if (masterRes.status >= 200 && masterRes.status < 300 && masterRes.bytes.length > 0) {
        const masterText = await decryptPlaylistText(keySeed, token, masterRes.bytes)
        const rewritten = await rewriteMasterPlaylist(masterText, streamUrl, keySeed, segmentBytes, embedUrl)
        const staged = await caye.stage({
          data: bytesToBase64(new TextEncoder().encode(rewritten)),
          mediaType: "application/vnd.apple.mpegurl",
          final: true,
        })
        const handle = asRecord(staged?.handle)
        if (handle) {
          const handleExp = str(handle.expiresAt) || new Date(Date.now() + 5 * 60 * 1000).toISOString()
          return {
            id: sourceId,
            origin: "artifact",
            capabilities: ["video"],
            expiresAt: handleExp,
            tracks: [{ id: "auto", kind: "video", language: "und", role: "main", label: "Video" }],
            ranges: [],
            handle,
            metadata: {
              title: str(manifest?.title),
              expiresAt: num(manifest?.expiresAt),
            },
          }
        }
      }
    }
  }
  if (streamUrl) {
    const res = await caye.http({
      url: streamUrl,
      method: "GET",
      mode: "handle",
      headers: {
        "user-agent": "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
        referer: embedUrl,
        origin: "https://gotakuplay.nl",
      },
    })
    const handle = asRecord((res as any)?.handle)
    if (!handle) throw new Error("Gotaku: no stream handle")
    const handleExp = str(handle.expiresAt) || new Date(Date.now() + 30 * 60 * 1000).toISOString()
    return {
      id: sourceId,
      origin: "hls",
      capabilities: ["video"],
      expiresAt: handleExp,
      tracks: [{ id: "auto", kind: "video", language: "und", role: "main", label: "Video" }],
      ranges: [],
      handle,
      metadata: {
        title: str(manifest?.title),
        expiresAt: num(manifest?.expiresAt),
      },
    }
  }

  // Fallback: return embed page handle (may not be directly playable)
  const res = await caye.http({
    url: embedUrl,
    method: "GET",
    mode: "handle",
    headers: {
      "user-agent": "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
      referer: SITE + "/",
    },
  })
  const handle = asRecord((res as any)?.handle)
  if (!handle) throw new Error("Gotaku: no stream handle")
  const handleExp = str(handle.expiresAt) || new Date(Date.now() + 30 * 60 * 1000).toISOString()
  return {
    id: sourceId,
    origin: "http",
    capabilities: ["video"],
    expiresAt: handleExp,
    tracks: [{ id: "auto", kind: "video", language: "und", role: "main", label: "Video" }],
    ranges: [],
    handle,
  }
}

caye.register(PROVIDER_ID, {
  source: { search, read, list, find, resolve },
})

if (typeof (caye as any).route === "function") {
  caye.route("stream", handleStreamRoute)
}
