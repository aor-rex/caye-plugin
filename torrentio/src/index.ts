import type { AcquisitionPage, AcquisitionQuery, Context, DownloadOption } from "./caye.ts"

declare const caye: any

const PROVIDER_ID = "com.aorrex.torrentio:acquisition"
const TORRENTIO_BASE = "https://torrentio.strem.fun"
const TMDB_API = "https://api.themoviedb.org/3"
const EMBEDDED_TMDB_KEY = "8476a7ab80ad76f0936744df0430e67c"

interface TorrentioStream {
  name?: string
  title?: string
  infoHash?: string
  fileIdx?: number
  behaviorHints?: { bingeGroup?: string; filename?: string }
  sources?: string[]
}

function cleanText(value: unknown, max = 500): string {
  if (typeof value !== "string") return ""
  const text = value.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim()
  return text.length > max ? text.slice(0, max).trim() : text
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (typeof value === "object" && value !== null && !Array.isArray(value)) return value as Record<string, unknown>
  return null
}

function parseSizeToBytes(text: string): number | undefined {
  const m = text.match(/([\d.]+)\s*(B|KB|MB|GB|TB)/i)
  if (!m) return undefined
  const value = parseFloat(m[1])
  if (!Number.isFinite(value) || value <= 0) return undefined
  const unit = m[2].toUpperCase()
  const mult: Record<string, number> = { B: 1, KB: 1024, MB: 1048576, GB: 1073741824, TB: 1099511627776 }
  return Math.round(value * (mult[unit] || 1))
}

function firstLine(s: string): string {
  return (s || "").split("\n")[0].trim()
}

function parseStreamMeta(title: string): { seeders?: number; sizeBytes?: number; source?: string } {
  const seedM = title.match(/👤\s*(\d+)/)
  const sizeM = title.match(/💾\s*([\d.]+\s*(?:B|KB|MB|GB|TB))/i)
  const srcM = title.match(/⚙️\s*([^\n]+)/)
  const seeders = seedM ? parseInt(seedM[1], 10) : NaN
  return {
    seeders: Number.isFinite(seeders) && seeders >= 0 ? seeders : undefined,
    sizeBytes: sizeM ? parseSizeToBytes(sizeM[1]) : undefined,
    source: srcM ? cleanText(srcM[1], 100) : undefined,
  }
}

function buildMagnet(infoHash: string, displayName: string, sources: string[] | undefined): string {
  let magnet = "magnet:?xt=urn:btih:" + infoHash
  if (displayName) magnet += "&dn=" + encodeURIComponent(displayName)
  for (const s of sources || []) {
    if (s.indexOf("tracker:") === 0) magnet += "&tr=" + encodeURIComponent(s.slice("tracker:".length))
  }
  return magnet
}

function detectBatch(name: string): boolean {
  const n = name.toLowerCase()
  if (/\b(batch|complete|collection)\b/.test(n)) return true
  if (/s\d{1,2}\s*[-~]\s*s\d{1,2}/i.test(name)) return true
  const range = name.match(/\b(\d{1,3})\s*[-~]\s*(\d{1,3})\b/)
  if (range && parseInt(range[2], 10) > parseInt(range[1], 10)) return true
  return false
}

function detectStreamBatch(s: TorrentioStream): boolean {
  if (typeof s.fileIdx === "number" && s.fileIdx > 0) return true
  const lines = (s.title || "").split("\n")
  if (lines.length > 1 && lines[1].indexOf("/") !== -1) return true
  return detectBatch(firstLine(s.title || "") || s.name || "")
}

function parseResolution(name: string): string | undefined {
  const m = name.match(/(2160p|1080p|720p|480p|360p|4k)/i)
  return m ? m[1].toLowerCase() : undefined
}

function resolutionMatches(resolution: string | undefined, wanted: string | undefined): boolean {
  if (!wanted) return true
  if (!resolution) return false
  const w = wanted.toLowerCase().replace(/p$/, "").replace("4k", "2160")
  const r = resolution.toLowerCase().replace(/p$/, "").replace("4k", "2160")
  return r.includes(w)
}

function pad2(n: number): string {
  return n < 10 ? `0${n}` : String(n)
}

function getConfig(context: Context): Record<string, string> {
  const c = context && typeof context === "object" ? (context as any).config : null
  return c && typeof c === "object" ? c : {}
}

function splitCsv(value: unknown): string[] {
  if (typeof value !== "string") return []
  return value.split(",").map((s) => s.trim().toLowerCase()).filter(Boolean)
}

function buildOptionsPath(config: Record<string, string>): string {
  const parts: string[] = []
  const sort = cleanText(config.sort, 30) || "quality"
  parts.push(`sort=${encodeURIComponent(sort)}`)
  const lang = splitCsv(config.language)
  if (lang.length > 0) parts.push(`language=${encodeURIComponent(lang.join(","))}`)
  const qf = splitCsv(config.qualityExclude)
  if (qf.length > 0) parts.push(`qualityfilter=${encodeURIComponent(qf.join(","))}`)
  const providers = splitCsv(config.providers)
  if (providers.length > 0) parts.push(`providers=${encodeURIComponent(providers.join(","))}`)
  const limit = cleanText(config.limit, 10)
  if (limit && /^\d+$/.test(limit)) parts.push(`limit=${encodeURIComponent(limit)}`)
  return parts.length > 0 ? parts.join("|") + "/" : ""
}

async function fetchJson(url: string): Promise<unknown> {
  const res = await caye.http({ url, method: "GET", headers: { accept: "application/json" } })
  if (res.status < 200 || res.status >= 300) return null
  try { return JSON.parse(typeof res.body === "string" ? res.body : "") } catch { return null }
}

async function resolveImdbFromTmdbSearch(
  text: string,
  hint: "movie" | "series" | "any",
  config: Record<string, string>,
): Promise<{ imdb: string; type: "movie" | "series" } | null> {
  const apiKey = cleanText(config.tmdbApiKey, 200) || EMBEDDED_TMDB_KEY
  if (!apiKey) return null
  const types: Array<"movie" | "tv"> =
    hint === "movie" ? ["movie"] : hint === "series" ? ["tv"] : ["movie", "tv"]
  for (const type of types) {
    const url = `${TMDB_API}/search/${type}?api_key=${encodeURIComponent(apiKey)}&query=${encodeURIComponent(text)}&include_adult=false&language=en-US&page=1`
    const data = asRecord(await fetchJson(url))
    const results = Array.isArray(data?.results) ? data!.results : []
    const first = asRecord(results[0])
    const tmdbId = typeof first?.id === "number" ? first!.id : NaN
    if (!Number.isFinite(tmdbId) || tmdbId <= 0) continue
    const details = asRecord(await fetchJson(`${TMDB_API}/${type}/${tmdbId}?api_key=${encodeURIComponent(apiKey)}&append_to_response=external_ids`))
    const ext = asRecord(details?.external_ids)
    const imdb = cleanText(ext?.imdb_id, 20) || cleanText(details?.imdb_id, 20)
    if (/^tt\d{5,10}$/i.test(imdb)) return { imdb: imdb.toLowerCase(), type: type === "movie" ? "movie" : "series" }
  }
  return null
}

function streamToOption(stream: TorrentioStream): DownloadOption | null {
  const infoHash = cleanText(stream.infoHash, 128)
  if (!infoHash) return null
  const title = typeof stream.title === "string" ? stream.title : ""
  const name = cleanText(firstLine(title) || stream.name || infoHash, 500)
  if (!name) return null
  const meta = parseStreamMeta(title)
  const magnet = buildMagnet(infoHash, name, stream.sources)
  const resolution = parseResolution(name) || parseResolution(stream.name || "")
  return {
    id: infoHash.toLowerCase(),
    name,
    kind: "torrent",
    uri: magnet,
    magnet,
    infoHash: infoHash.toLowerCase(),
    size: meta.sizeBytes,
    seeders: meta.seeders,
    resolution,
    group: meta.source,
    availability: "available",
    eligible: true,
    reasons: [],
  }
}

export async function find(context: Context, query: AcquisitionQuery | null | undefined): Promise<AcquisitionPage> {
  const q = query ?? {}
  const text = cleanText(q.text, 200)
  if (!text) return { items: [], state: "complete" }

  const config = getConfig(context)
  const limit = typeof q.limit === "number" && Number.isFinite(q.limit) ? Math.max(1, Math.min(200, Math.trunc(q.limit))) : 50
  const wantsBatch = q.batch === true
  const wantsSeason = typeof q.season === "number" && Number.isFinite(q.season) && Math.trunc(q.season) > 0
  const wantsEpisode = !wantsBatch && typeof q.number === "number" && Number.isFinite(q.number) && Math.trunc(q.number) > 0
  const season = wantsSeason ? Math.trunc(q.season as number) : undefined
  const episode = wantsEpisode ? Math.trunc(q.number as number) : undefined

  const isSeriesHint = wantsBatch || wantsSeason || wantsEpisode
  const hint: "movie" | "series" | "any" = isSeriesHint ? "series" : "any"

  // Try to resolve TMDB->IMDb for better Torrentio results.
  let imdbId: string | null = null
  let resolvedType: "movie" | "series" = isSeriesHint ? "series" : "movie"
  const imdbMatch = text.match(/\b(tt\d{5,10})\b/i)
  if (imdbMatch) {
    imdbId = imdbMatch[1].toLowerCase()
  } else {
    const clean = text.replace(/\bS\d{1,2}(E\d{1,3})?\b/ig, "").replace(/\b(19|20)\d{2}\b/g, " ").replace(/\s+/g, " ").trim()
    const resolved = await resolveImdbFromTmdbSearch(clean || text, hint, config)
    if (resolved) {
      imdbId = resolved.imdb
      resolvedType = resolved.type
    }
  }

  const opts = buildOptionsPath(config)
  let url = ""
  if (imdbId) {
    if (resolvedType === "movie" && !isSeriesHint) {
      url = `${TORRENTIO_BASE}/${opts}stream/movie/${encodeURIComponent(imdbId)}.json`
    } else if (season && episode) {
      url = `${TORRENTIO_BASE}/${opts}stream/series/${encodeURIComponent(imdbId)}:${season}:${episode}.json`
    } else if (season) {
      url = `${TORRENTIO_BASE}/${opts}stream/series/${encodeURIComponent(imdbId)}:${season}:1.json`
    } else {
      // No explicit season/episode but treated as series; default to S01E01 search.
      url = `${TORRENTIO_BASE}/${opts}stream/series/${encodeURIComponent(imdbId)}:1:1.json`
    }
  } else {
    // No IMDB resolved; no stable Torrentio plain-text endpoint.
    return { items: [], state: "complete" }
  }

  const data = asRecord(await fetchJson(url))
  const streams = Array.isArray(data?.streams) ? (data!.streams as TorrentioStream[]) : []
  if (streams.length === 0) return { items: [], state: "complete" }

  const items: DownloadOption[] = []
  const seen = new Set<string>()
  for (const s of streams) {
    const opt = streamToOption(s)
    if (!opt) continue
    if (q.resolution && !resolutionMatches(opt.resolution, q.resolution)) continue
    if (wantsBatch && !detectStreamBatch(s)) continue
    if (!wantsBatch && wantsEpisode && detectStreamBatch(s)) continue
    const key = (opt.infoHash || opt.id).toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    items.push(opt)
    if (items.length >= limit) break
  }

  return { items, state: "complete" }
}

caye.register(PROVIDER_ID, {
  acquisition: {
    find,
  },
})
