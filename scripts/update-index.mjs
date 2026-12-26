#!/usr/bin/env node
// Updates the Caye plugin repository index.json from the built release archive.
// Usage: node scripts/update-index.mjs --tag v0.1.0 [--repo aor-rex/nuviobridge]
import { createHash } from "node:crypto"
import { existsSync, readFileSync, writeFileSync } from "node:fs"
import { basename, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const root = resolve(fileURLToPath(new URL("..", import.meta.url)))
const manifest = JSON.parse(readFileSync(join(root, "manifest.json"), "utf8"))
const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"))

function argValue(flag) {
  const i = process.argv.indexOf(flag)
  return i >= 0 ? process.argv[i + 1] : undefined
}

const tag = argValue("--tag") ?? `v${manifest.version}`
const repo = argValue("--repo") ?? process.env.GITHUB_REPOSITORY ?? "aor-rex/nuviobridge"
const zipName = `${pkg.name}-${manifest.version}.caye.zip`
const zipPath = resolve(root, argValue("--zip") ?? join("dist", zipName))

if (!existsSync(zipPath)) {
  console.error(`update-index: archive not found: ${zipPath}`)
  process.exit(1)
}
if (tag !== `v${manifest.version}`) {
  console.error(`update-index: tag ${tag} does not match manifest version ${manifest.version}`)
  process.exit(1)
}

const digest = createHash("sha256").update(readFileSync(zipPath)).digest("hex")
const rawBase = `https://raw.githubusercontent.com/${repo}/main`
const indexPath = join(root, "index.json")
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
if (manifest.icon) release.icon = `${rawBase}/${manifest.icon}`

index.publisher = manifest.publisher
index.releases = [...(index.releases ?? []).filter((r) => r.pluginId !== manifest.id), release]
writeFileSync(indexPath, JSON.stringify(index, null, 2) + "\n")
console.log(`Updated index.json for ${manifest.id} v${manifest.version} (${digest})`)
