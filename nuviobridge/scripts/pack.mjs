#!/usr/bin/env node
// Builds the distributable Caye plugin archive without needing the Caye binary.
// Archive layout follows https://usecaye.com/docs/plugins/ (manifest.json, backend.js,
// backend.js.map, LICENSE, and declared/optional assets).
import { createHash } from "node:crypto"
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs"
import { dirname, join, relative, resolve, sep } from "node:path"
import { fileURLToPath } from "node:url"
import { crc32, deflateRawSync } from "node:zlib"

const root = resolve(fileURLToPath(new URL("..", import.meta.url)))
const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"))
const manifest = JSON.parse(readFileSync(join(root, "manifest.json"), "utf8"))

function fail(message) {
  console.error(`pack: ${message}`)
  process.exit(1)
}

if (pkg.version !== manifest.version) {
  fail(`package.json version ${pkg.version} does not match manifest.json version ${manifest.version}`)
}

const MAX_BACKEND_BYTES = 2 * 1024 * 1024
const MAX_SOURCE_MAP_BYTES = 1 * 1024 * 1024
const MAX_ARCHIVE_BYTES = 32 * 1024 * 1024
const MAX_UNPACKED_BYTES = 64 * 1024 * 1024
const MAX_FILES = 128

const files = new Map() // normalized relative path -> Buffer

function readProjectFile(rel) {
  const normalized = rel.split(sep).join("/")
  const abs = join(root, normalized)
  let stat
  try {
    stat = lstatSync(abs)
  } catch {
    fail(`missing required package file: ${normalized}`)
  }
  if (stat.isSymbolicLink()) fail(`package files must not be symlinks: ${normalized}`)
  if (!stat.isFile()) fail(`package entry is not a regular file: ${normalized}`)
  files.set(normalized, readFileSync(abs))
}

for (const required of ["manifest.json", "backend.js", "LICENSE"]) readProjectFile(required)

const backendSource = files.get("backend.js").toString("utf8")
if (manifest.sourceMap) {
  if (!existsSync(join(root, manifest.sourceMap))) fail(`declared source map is missing: ${manifest.sourceMap}`)
  readProjectFile(manifest.sourceMap)
  const directive = `//# sourceMappingURL=${manifest.sourceMap}`
  if (!backendSource.trimEnd().endsWith(directive)) {
    fail(`backend.js must end with ${directive} when manifest.json declares sourceMap`)
  }
} else if (/\/\/# sourceMappingURL=/.test(backendSource)) {
  fail("backend.js has a sourceMappingURL directive but manifest.json does not declare sourceMap")
}

if (manifest.icon) readProjectFile(manifest.icon)
for (const surface of manifest.surfaces ?? []) {
  if (surface?.asset) readProjectFile(surface.asset)
}

function addDirectory(relDir) {
  const absDir = join(root, relDir)
  if (!existsSync(absDir)) return
  const entries = readdirSync(absDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))
  for (const entry of entries) {
    const rel = join(relDir, entry.name)
    if (entry.isSymbolicLink()) fail(`package files must not be symlinks: ${rel}`)
    if (entry.isDirectory()) addDirectory(rel)
    else if (entry.isFile()) readProjectFile(rel)
  }
}

for (const dir of ["assets", "bin", "sources"]) addDirectory(dir)
if (existsSync(join(root, "signature.json"))) readProjectFile("signature.json")

const sortedPaths = [...files.keys()].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))

if (sortedPaths.length > MAX_FILES) fail(`too many files (${sortedPaths.length} > ${MAX_FILES})`)
if (files.get("backend.js").length > MAX_BACKEND_BYTES) fail("backend.js exceeds 2 MiB")
if (manifest.sourceMap && files.get(manifest.sourceMap).length > MAX_SOURCE_MAP_BYTES) {
  fail(`${manifest.sourceMap} exceeds 1 MiB`)
}

let totalUnpacked = 0
for (const data of files.values()) totalUnpacked += data.length
if (totalUnpacked > MAX_UNPACKED_BYTES) fail("unpacked package exceeds 64 MiB")

// Fixed timestamp keeps the archive reproducible and matches Caye's own packer.
const FIXED_MTIME_SECONDS = 1767225600 // 2026-01-01T00:00:00Z
const DOS_DATE = ((2026 - 1980) << 9) | (1 << 5) | 1
const DOS_TIME = 0
const EXTRA = Buffer.alloc(9)
EXTRA.writeUInt16LE(0x5455, 0) // "UT" extended timestamp
EXTRA.writeUInt16LE(5, 2)
EXTRA.writeUInt8(1, 4) // modification time present
EXTRA.writeUInt32LE(FIXED_MTIME_SECONDS, 5)

const localParts = []
const centralParts = []
let offset = 0

for (const path of sortedPaths) {
  const data = files.get(path)
  const name = Buffer.from(path, "utf8")
  const compressed = deflateRawSync(data, { level: 9 })
  const checksum = crc32(data) >>> 0

  const local = Buffer.alloc(30)
  local.writeUInt32LE(0x04034b50, 0)
  local.writeUInt16LE(20, 4) // version needed to extract: 2.0
  local.writeUInt16LE(0, 6) // flags
  local.writeUInt16LE(8, 8) // deflate
  local.writeUInt16LE(DOS_TIME, 10)
  local.writeUInt16LE(DOS_DATE, 12)
  local.writeUInt32LE(checksum, 14)
  local.writeUInt32LE(compressed.length, 18)
  local.writeUInt32LE(data.length, 22)
  local.writeUInt16LE(name.length, 26)
  local.writeUInt16LE(EXTRA.length, 28)

  const localHeaderOffset = offset
  localParts.push(local, name, EXTRA, compressed)
  offset += local.length + name.length + EXTRA.length + compressed.length

  const central = Buffer.alloc(46)
  central.writeUInt32LE(0x02014b50, 0)
  central.writeUInt16LE(20, 4) // version made by
  central.writeUInt16LE(20, 6) // version needed
  central.writeUInt16LE(0, 8) // flags
  central.writeUInt16LE(8, 10) // deflate
  central.writeUInt16LE(DOS_TIME, 12)
  central.writeUInt16LE(DOS_DATE, 14)
  central.writeUInt32LE(checksum, 16)
  central.writeUInt32LE(compressed.length, 20)
  central.writeUInt32LE(data.length, 24)
  central.writeUInt16LE(name.length, 28)
  central.writeUInt16LE(EXTRA.length, 30)
  central.writeUInt16LE(0, 32) // comment length
  central.writeUInt16LE(0, 34) // disk number start
  central.writeUInt16LE(0, 36) // internal attributes
  central.writeUInt32LE(0, 38) // external attributes
  central.writeUInt32LE(localHeaderOffset, 42)
  centralParts.push(central, name, EXTRA)
}

const centralDirectory = Buffer.concat(centralParts)
const end = Buffer.alloc(22)
end.writeUInt32LE(0x06054b50, 0)
end.writeUInt16LE(0, 4) // disk number
end.writeUInt16LE(0, 6) // central directory start disk
end.writeUInt16LE(sortedPaths.length, 8)
end.writeUInt16LE(sortedPaths.length, 10)
end.writeUInt32LE(centralDirectory.length, 12)
end.writeUInt32LE(offset, 16)
end.writeUInt16LE(0, 20) // comment length

const archive = Buffer.concat([...localParts, centralDirectory, end])
if (archive.length > MAX_ARCHIVE_BYTES) fail("archive exceeds 32 MiB")

function argValue(flag) {
  const i = process.argv.indexOf(flag)
  return i >= 0 ? process.argv[i + 1] : undefined
}

const outPath = resolve(root, argValue("--out") ?? join("dist", `${pkg.name}-${manifest.version}.caye.zip`))
mkdirSync(dirname(outPath), { recursive: true })
writeFileSync(outPath, archive)

const digest = createHash("sha256").update(archive).digest("hex")
console.log(`Packed ${manifest.id} v${manifest.version}`)
console.log(`  Files:   ${sortedPaths.length} (${totalUnpacked} bytes unpacked)`)
console.log(`  Archive: ${relative(root, outPath)} (${archive.length} bytes)`)
console.log(`  SHA-256: ${digest}`)
