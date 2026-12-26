#!/usr/bin/env node
// Updates the root Caye plugin repository index.json from a packed plugin archive.
// Usage: node scripts/update-index.mjs --plugin nuviobridge --tag nuviobridge-v0.1.0 [--repo aor-rex/caye-plugin]
import { createHash } from "node:crypto"
import { existsSync, readFileSync, writeFileSync } from "node:fs"
import { basename, join, relative, resolve, sep } from "node:path"
import { fileURLToPath } from "node:url"

const repoRoot = resolve(fileURLToPath(new URL("..", import.meta.url)))

function fail(message) {
  console.error(`update-index: ${message}`)
  process.exit(1)
}

function argValue(flag) {
  const i = process.argv.indexOf(flag)
  return i >= 0 ? process.argv[i + 1] : undefined
}

const pluginArg = argValue("--plugin")
if (!pluginArg) fail("--plugin <folder> is required")
const pluginDir = resolve(repoRoot, pluginArg)
const pluginRel = relative(repoRoot, pluginDir)
if (!pluginRel || pluginRel.startsWith("..") || pluginRel.includes(`..${sep}`)) {
  fail(`plugin folder must be inside the repository: ${pluginArg}`)
}
const pluginFolder = pluginRel.split(sep).join("/")

const manifestPath = join(pluginDir, "manifest.json")
const pkgPath = join(pluginDir, "package.json")
if (!existsSync(manifestPath) || !existsSync(pkgPath)) {
  fail(`missing manifest.json or package.json in ${pluginFolder}`)
}
const manifest = JSON.parse(readFileSync(manifestPath, "utf8"))
const pkg = JSON.parse(readFileSync(pkgPath, "utf8"))

if (pkg.version !== manifest.version) {
  fail(`${pluginFolder}: package.json version ${pkg.version} does not match manifest.json version ${manifest.version}`)
}

const tag = argValue("--tag") ?? `${pluginFolder}-v${manifest.version}`
const expectedTag = `${pluginFolder}-v${manifest.version}`
if (tag !== expectedTag) {
  fail(`tag ${tag} does not match plugin folder and version (${expectedTag})`)
}

const repo = argValue("--repo") ?? process.env.GITHUB_REPOSITORY ?? "aor-rex/caye-plugin"
const zipName = `${pkg.name}-${manifest.version}.caye.zip`
const zipPath = resolve(pluginDir, argValue("--zip") ?? join("dist", zipName))
if (!existsSync(zipPath)) fail(`archive not found: ${zipPath}`)

const digest = createHash("sha256").update(readFileSync(zipPath)).digest("hex")
const rawBase = `https://raw.githubusercontent.com/${repo}/main`
const indexPath = join(repoRoot, "index.json")
const index = existsSync(indexPath)
  ? JSON.parse(readFileSync(indexPath, "utf8"))
  : { publisher: manifest.publisher, releases: [] }

const release = {
  pluginId: manifest.id,
  name: manifest.name,
  version: manifest.version,
  url: `https://github.com/${repo}/releases/download/${tag}/${basename(zipPath)}`,
  digest,
  publisher: manifest.publisher,
  sdk: manifest.sdk,
  notes: manifest.releaseNotes ?? "",
  description: manifest.description ?? "",
  tags: manifest.tags ?? [],
  capabilities: ["integration"],
}
if (manifest.icon) release.icon = `${rawBase}/${pluginFolder}/${manifest.icon}`

index.publisher ??= manifest.publisher
index.releases = [...(index.releases ?? []).filter((r) => r.pluginId !== manifest.id), release].sort((a, b) =>
  String(a.pluginId).localeCompare(String(b.pluginId)),
)
writeFileSync(indexPath, JSON.stringify(index, null, 2) + "\n")
console.log(`Updated index.json for ${manifest.id} v${manifest.version} (${digest})`)
