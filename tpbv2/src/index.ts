import type { AcquisitionPage, AcquisitionQuery, Context, DownloadOption } from "./caye.ts"

declare const caye: any

const PROVIDER_ID = "com.aorrex.tpbv2:acquisition"
const API_BASE = "https://apibay.org"

const SERIES_CATS = [205, 208, 212]
const MOVIE_CATS = [201, 202, 204, 207, 211]
const VIDEO_CATS = new Set([...SERIES_CATS, ...MOVIE_CATS])

type TpbTorrent = {
  id?: string
  name?: string
  info_hash?: string
  leechers?: string
  seeders?: string
  size?: string
  username?: string
  added?: string
  status?: string
  category?: string
  imdb?: string
}

function cleanText(value: unknown, max = 500): string {
  if (typeof value !== "string") return ""
  const text = value.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim()
  return text.length > max ? text.slice(0, max).trim() : text
}

function sanitizeQuery(q: string): string {
  return q
    .toLowerCase()
    .replace(/['’":]/g, "")
    .replace(/\s+-\s+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
}

function extractResolution(name: string): string | undefined {
  const m = name.match(/(\b\d{3,4}p\b|\b[48]K\b)/i)
  return m ? m[1].toLowerCase() : undefined
}

function isVideoCategory(cat: unknown): boolean {
  return VIDEO_CATS.has(Number(cat))
}

function isBatchName(name: string): boolean {
  if (/(^|\b)(batch|complete)(\b|$)/i.test(name)) return true
  if (/\bS\d{1,2}(?![\dE])/i.test(name)) return true
  if (/\bseason\s+\d{1,2}\b/i.test(name) && !hasEpisodeMarker(name)) return true
  return /\b\d{1,3}\s*-\s*\d{1,3}\b/.test(name)
}

function hasEpisodeMarker(name: string): boolean {
  if (/\bS\d{1,2}E\d{1,3}\b/i.test(name)) return true
  if (/\b(?:Episode|EP)\s*#?\s*\d{1,3}\b/i.test(name)) return true
  return /(?:^|[.\s-])E\d{1,3}(?:[.\s-]|$)/i.test(name)
}

function formatBytes(size: number): number | undefined {
  if (!Number.isFinite(size) || size <= 0) return undefined
  return Math.round(size)
}

function buildMagnet(infoHash: string, name: string): string {
  const trackers = [
    "udp://tracker.opentrackr.org:1337/announce",
    "udp://open.stealth.si:80/announce",
    "udp://tracker.torrent.eu.org:451/announce",
    "udp://tracker.dler.org:6969/announce",
    "udp://public.popcorn-tracker.org:6969/announce",
    "udp://open.demonii.com:1337/announce",
    "udp://glotorrents.pw:6969/announce",
    "udp://exodus.desync.com:6969",
    "udp://tracker.internetwarriors.net:1337",
    "udp://p4p.arenabg.com:1337",
    "udp://torrent.gresille.org:80/announce",
    "udp://tracker.bittor.pw:1337",
  ]
  const tr = trackers.map((t) => `&tr=${encodeURIComponent(t)}`).join("")
  return `magnet:?xt=urn:btih:${infoHash}&dn=${encodeURIComponent(name)}${tr}`
}

function pad2(n: number): string {
  return n < 10 ? `0${n}` : String(n)
}

function buildSearchText(query: AcquisitionQuery): string {
  const base = cleanText(query.text, 200)
  if (!base) return ""
  const season = typeof query.season === "number" && Number.isFinite(query.season) ? Math.trunc(query.season) : undefined
  const episode = typeof query.number === "number" && Number.isFinite(query.number) ? Math.trunc(query.number) : undefined
  if (query.batch) {
    if (season && season > 0) return `${base} S${pad2(season)}`
    return base
  }
  if (season && season > 0 && episode && episode > 0) return `${base} S${pad2(season)}E${pad2(episode)}`
  if (season && season > 0) return `${base} S${pad2(season)}`
  return base
}

function resolutionWanted(name: string, wanted: string | undefined): boolean {
  if (!wanted) return true
  const w = wanted.toLowerCase().replace(/p$/, "")
  const r = (extractResolution(name) || "").toLowerCase().replace(/p$/, "").replace("4k", "2160")
  if (!r) return false
  return r.includes(w)
}

function toOption(t: TpbTorrent): DownloadOption | null {
  const name = cleanText(t.name, 500)
  const infoHash = cleanText(t.info_hash, 128)
  if (!name || !infoHash || infoHash === "0000000000000000000000000000000000000000") return null
  const id = cleanText(t.id, 100) || infoHash.toLowerCase()
  const sizeNum = Number(t.size)
  const seedNum = Number(t.seeders)
  const magnet = buildMagnet(infoHash, name)
  const resolution = extractResolution(name)
  const publishedAt = (() => {
    const added = Number(t.added)
    if (!Number.isFinite(added) || added <= 0) return undefined
    return new Date(added * 1000).toISOString()
  })()
  return {
    id,
    name,
    kind: "torrent",
    uri: magnet,
    magnet,
    infoHash: infoHash.toLowerCase(),
    size: formatBytes(sizeNum),
    seeders: Number.isFinite(seedNum) && seedNum >= 0 ? Math.round(seedNum) : undefined,
    publishedAt,
    resolution,
    group: cleanText(t.username, 100) || undefined,
    pageUrl: `https://thepiratebay.org/description.php?id=${encodeURIComponent(id)}`,
    availability: "available",
    eligible: true,
    reasons: [],
  }
}

export async function find(_context: Context, query: AcquisitionQuery | null | undefined): Promise<AcquisitionPage> {
  const q = query ?? {}
  const text = buildSearchText(q)
  if (!text) return { items: [], state: "complete" }

  const limit = typeof q.limit === "number" && Number.isFinite(q.limit) ? Math.max(1, Math.min(200, Math.trunc(q.limit))) : 50
  const wantsBatch = q.batch === true
  const wantsEpisode = !wantsBatch && typeof q.number === "number" && Number.isFinite(q.number) && q.number > 0
  const wantsSeason = typeof q.season === "number" && Number.isFinite(q.season) && q.season > 0

  const url = `${API_BASE}/q.php?q=${encodeURIComponent(sanitizeQuery(text))}&cat=0`
  let body = ""
  try {
    const res = await caye.http({ url, method: "GET", headers: { accept: "application/json" } })
    if (res.status < 200 || res.status >= 300) {
      return { items: [], state: "complete" }
    }
    body = typeof res.body === "string" ? res.body : ""
  } catch {
    return { items: [], state: "complete" }
  }

  let data: unknown
  try {
    data = JSON.parse(body)
  } catch {
    return { items: [], state: "complete" }
  }
  if (!Array.isArray(data)) return { items: [], state: "complete" }

  // apibay returns [{id:"0", name:"No results returned..."}] for empty searches
  const rows = (data as TpbTorrent[]).filter((t) => t && t.id !== "0" && isVideoCategory(t.category))

  const items: DownloadOption[] = []
  const seen = new Set<string>()
  for (const row of rows) {
    const name = cleanText(row.name, 500)
    if (!name) continue

    if (wantsBatch) {
      if (!isBatchName(name)) continue
      if (wantsSeason) {
        // If the name has a season marker, require it to match; if not, allow (can't disprove).
        const sMarker = name.match(/\bS(\d{1,2})(?![\dE])/i) || name.match(/\bseason\s+(\d{1,2})\b/i)
        if (sMarker && Number(sMarker[1]) !== Math.trunc(q.season as number)) continue
      }
    } else if (wantsEpisode && wantsSeason) {
      const s = Math.trunc(q.season as number)
      const e = Math.trunc(q.number as number)
      const epRe = new RegExp(`\\bS${pad2(s)}E${pad2(e)}\\b`, "i")
      const loose = new RegExp(`(?:^|[.\\s-])E${pad2(e)}(?:[.\\s-]|$)`, "i")
      const hasSeason = new RegExp(`\\bS${pad2(s)}\\b`, "i").test(name)
      if (!epRe.test(name) && !(hasSeason && loose.test(name)) && !(!/\bS\d{1,2}/i.test(name) && loose.test(name))) {
        // also allow plain "Episode N" / " 01 " when no season marker exists
        const epWord = new RegExp(`\\b(?:episode|ep)\\s*#?\\s*${e}\\b`, "i")
        if (!epWord.test(name)) continue
      }
    }

    if (q.resolution && !resolutionWanted(name, q.resolution)) continue

    const opt = toOption(row)
    if (!opt) continue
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
