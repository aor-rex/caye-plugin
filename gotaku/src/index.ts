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

async function httpBytes(url: string, referer = SITE + "/"): Promise<{status:number, bytes:Uint8Array, contentType:string}> {
  const res = await fetch(url, {
    method: "GET",
    headers: {
      accept: "*/*",
      "user-agent": "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
      referer,
    },
  })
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
  if (!titleId) return { installments: [], state: "complete" }
  const payload = await apiGetEncrypted(`/titles/${encodeURIComponent(titleId)}/episodes`)
  const data = asRecord(payload)
  const eps = asArray(data?.data).map((x) => asRecord(x)).filter(Boolean) as AnyRecord[]
  const installments = eps.map((ep) => episodeRef(titleId, ep))
  return { installments, state: "complete" }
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

  const modes: Array<{ id: string; label: string }> = [
    { id: "sub", label: "Sub" },
    { id: "hard_sub", label: "Hardsub" },
    { id: "dub", label: "Dub" },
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
    metadata: { label: m.label, mode: m.id, titleId, episodeId, number },
  }))
  return { items, state: "complete" }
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
