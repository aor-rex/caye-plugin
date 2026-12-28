import { test } from "node:test"
import assert from "node:assert/strict"
import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { fileURLToPath } from "node:url"

const root = fileURLToPath(new URL("..", import.meta.url))
const manifest = JSON.parse(readFileSync(join(root, "manifest.json"), "utf8"))
const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"))
const lock = JSON.parse(readFileSync(join(root, "package-lock.json"), "utf8"))

test("manifest, package.json and lockfile versions match", () => {
  assert.equal(manifest.version, "0.1.5")
  assert.equal(pkg.version, manifest.version)
  assert.equal(lock.version, manifest.version)
  assert.equal(lock.packages[""].version, manifest.version)
})

test("the plugin icon is the square Nuvio logo PNG and fits Caye's limits", () => {
  assert.equal(manifest.icon, "assets/icon.png")
  assert.equal(existsSync(join(root, "assets/icon.svg")), false, "the old custom SVG icon is removed")
  const bytes = readFileSync(join(root, manifest.icon))
  assert.ok(bytes.length <= 256 * 1024, `icon is ${bytes.length} bytes`)
  assert.deepEqual(
    [...bytes.subarray(0, 8)],
    [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a],
    "icon has a PNG signature",
  )
  const width = bytes.readUInt32BE(16)
  const height = bytes.readUInt32BE(20)
  assert.equal(width, height, "icon is square")
  assert.equal(width, 512)
})

test("tracker tracks are split by tag because Caye allows one tracked tag per type per provider", () => {
  const tmdb = manifest.providers.find((provider: { id: string }) => provider.id === "com.aorrex.nuviobridge:tracker")
  const imdb = manifest.providers.find((provider: { id: string }) => provider.id === "com.aorrex.nuviobridge:tracker-imdb")
  assert.ok(tmdb)
  assert.ok(imdb)
  assert.deepEqual(
    tmdb.tracks.map((track: { type: string; tag: string }) => `${track.type}:${track.tag}`).sort(),
    ["movie:tmdbid", "series:tmdbid"],
  )
  assert.deepEqual(
    imdb.tracks.map((track: { type: string; tag: string }) => `${track.type}:${track.tag}`).sort(),
    ["movie:imdbid", "series:imdbid"],
  )
  for (const provider of [tmdb, imdb]) {
    assert.deepEqual(provider.methods, ["tracker.pull", "tracker.push"])
    assert.deepEqual(provider.connectionScopes, ["personal"])
  }
})

test("the profile connection field is optional free text, not a static choice list", () => {
  const field = manifest.connectionFields.find((entry: { id: string }) => entry.id === "profile")
  assert.ok(field, "profile connection field exists")
  assert.equal(field.kind, "text")
  assert.equal(field.required, false)
  assert.equal("options" in field, false)
  assert.equal("default" in field, false)
  assert.ok(!manifest.connectionFields.some((entry: { kind: string }) => entry.kind === "choice"))
})

test("actions are declared on the tools provider with granted top-level permissions", () => {
  assert.deepEqual(
    manifest.actions.map((action: { id: string }) => action.id),
    ["com.aorrex.nuviobridge:profiles", "com.aorrex.nuviobridge:select-profile"],
  )
  const tools = manifest.providers.find((provider: { id: string }) => provider.id === "com.aorrex.nuviobridge:tools")
  assert.ok(tools, "tools provider exists")
  assert.deepEqual(tools.methods, ["action.run"])
  assert.ok(
    manifest.providers.some((provider: { id: string }) => provider.id === "com.aorrex.nuviobridge:tracker"),
    "tmdb tracker provider is still declared",
  )
  assert.ok(
    manifest.providers.some((provider: { id: string }) => provider.id === "com.aorrex.nuviobridge:tracker-imdb"),
    "imdb tracker provider is still declared",
  )
  for (const action of manifest.actions) {
    assert.equal(action.providerId, tools.id)
    assert.equal(action.target, "none")
    assert.equal(action.durable, false)
    assert.ok(action.id.startsWith(`${manifest.id}:`))
    assert.ok(action.permissions.length > 0)
    for (const permission of action.permissions) {
      assert.ok(manifest.permissions.includes(permission), `top-level permission for ${permission}`)
    }
  }
})

test("the connection details surface is self-contained and wired to the declared actions", () => {
  const surface = manifest.surfaces.find(
    (entry: { placement: string }) => entry.placement === "connection_details",
  )
  assert.ok(surface, "connection_details surface exists")
  assert.equal(surface.id, "com.aorrex.nuviobridge:profiles")
  assert.equal(surface.uiMode, "isolated")
  assert.ok(surface.asset.startsWith("assets/"))

  const html = readFileSync(join(root, surface.asset), "utf8")
  for (const action of manifest.actions) assert.ok(html.includes(action.id), `surface calls ${action.id}`)
  assert.ok(!/https?:\/\//.test(html), "surface has no external URLs")
  assert.ok(!/<script[^>]+src=/i.test(html), "surface loads no external scripts")
  assert.ok(!/<link[^>]+href=/i.test(html), "surface loads no external stylesheets")
  assert.ok(html.includes('name === "context"'), "surface reads the connection context")
  assert.ok(html.includes('name === "theme"'), "surface follows Caye's theme")
  assert.ok(html.includes("resize"), "surface reports its height")
})
