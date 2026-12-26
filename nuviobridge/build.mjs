import { readFile } from "node:fs/promises"
import { build } from "esbuild"

const pkg = JSON.parse(await readFile(new URL("./package.json", import.meta.url), "utf8"))
const manifest = JSON.parse(await readFile(new URL("./manifest.json", import.meta.url), "utf8"))

if (pkg.version !== manifest.version) {
  throw new Error(`package.json version ${pkg.version} does not match manifest.json version ${manifest.version}`)
}

await build({
  entryPoints: ["src/index.ts"],
  outfile: "backend.js",
  bundle: true,
  format: "iife",
  target: "es2020",
  platform: "neutral",
  mainFields: ["module", "main"],
  sourcemap: "linked",
  legalComments: "none",
  banner: { js: `/*! ${manifest.name} v${manifest.version} — ${manifest.license} License */` },
  logLevel: "info",
})

console.log(`Built backend.js and backend.js.map for ${manifest.id} v${manifest.version}`)
