# Nuvio Bridge

A [Caye](https://usecaye.com/) personal tracker plugin that imports your Nuvio Cloud library and watch progress into Caye. Sync is **one-way only: Nuvio → Caye**. Nothing is ever written, deleted or marked in your Nuvio account.

- Provider: `com.aorrex.nuviobridge:tracker` (tracker)
- Plugin ID: `com.aorrex.nuviobridge`
- SDK: `^1.0.0`

## What it imports

- Your Nuvio library and watch progress for one Nuvio profile per Caye connection. After the first connection test or sync, the connection page lists your real Nuvio profiles with their name and number (for example `#1 Main`, `#2 Kids`).
- Optional watch history (off by default), used to mark movies as completed and count watched episodes.
- Entries are matched by TMDB ID (`tmdbid`) or IMDb ID (`imdbid`) for movies and series. Rows with other ID formats (e.g. `trakt:…`) are skipped; the sync log shows a few sample skipped IDs so new formats can be recognised.
- Your Nuvio library status is honoured (watching / plan to watch / on hold / completed / dropped), unless newer watch activity postdates it; completed entries carry their completion date, and fully-watched series markers in watch history complete the series.

Caye's tracker protocol carries status and progress only, so ratings, total episode counts and exact millisecond resume positions are not included in this version.

## Install in Caye

1. In Caye open **Plugins → Add plugin** and either:
   - add the repository `aor-rex/caye-plugin` (Caye reads the root `index.json`, which lists this plugin), or
   - paste the release download link, or upload the `nuviobridge-<version>.caye.zip` file from [Releases](../../releases/latest).
2. Review and approve the permissions:
   - `http:https://api.nuvio.tv` — talks only to the official Nuvio Cloud API
   - `secrets.read` — reads the Nuvio password stored on the connection
   - `records` — caches the Nuvio refresh token and the profile list / chosen profile in plugin records
3. Open **Connections → Add connection → Nuvio** and enter:
   - Nuvio email and password
   - **Nuvio profile** (optional): a profile name such as `Kids` or a number from `1` to `6`; leave it blank to use the first profile or pick one on the connection page
   - **Include watch history** only if you want it read
4. Save and test the connection. The connection's details page then shows a **Nuvio profiles** card with the account's real profiles; click one to switch this connection to it.
5. Set the sync direction to **Only get from the tracker** (Nuvio → Caye), then run a preview and import.

Use one Caye connection per Nuvio profile you want to sync. A profile picked on the connection page overrides the profile field on the connection. Releases are currently unsigned, so Caye shows the standard unsigned-package warning.

## Development

Requires Node.js 26 (or another release that runs TypeScript directly).

```sh
npm ci
npm run check   # build (esbuild) + typecheck (src and tests) + unit tests (node:test)
npm run pack    # writes dist/nuviobridge-<version>.caye.zip
```

Source layout:

- `src/nuvio.ts` — Nuvio Cloud auth, token cache/refresh and read-only RPC client
- `src/config.ts` — connection field validation and secret resolution
- `src/profiles.ts` — real Nuvio profile list parsing, profile resolution and cached profile/selection records
- `src/mapping.ts` — Nuvio rows → Caye `TrackerEntry` mapping
- `src/index.ts` — `tracker.pull` and one-way no-op `tracker.push` handlers
- `src/actions.ts` — profile list and profile selection actions used by the connection page card
- `assets/profiles.html` — isolated **Nuvio profiles** card shown on connection details pages
- `tests/` — unit and integration tests against an in-memory Caye host and fake Nuvio HTTP server

### Releasing

Nuvio Bridge is the `nuviobridge` plugin folder in the [`aor-rex/caye-plugin`](https://github.com/aor-rex/caye-plugin) repository.

1. Bump `version` in both `manifest.json` and `package.json`, and update `releaseNotes` in `manifest.json`.
2. Commit and push to `main`.
3. Push a matching tag from the repository root, for example `git tag nuviobridge-v0.1.1 && git push origin nuviobridge-v0.1.1`.

The **Release plugin** GitHub Actions workflow runs the build, typecheck and tests, packs the `.caye.zip`, creates a GitHub release with the archive attached, and updates the root `index.json` with the new version, download URL and SHA-256 digest.

## License

MIT
