# Nuvio Bridge — Caye Plugin Plan

One-way sync of Nuvio watch progress + library into Caye.

## Decisions (locked)

- **Target:** Caye plugin (`caye-package` TypeScript SDK).
- **Source:** Official Nuvio Cloud API `https://api.nuvio.tv` only. No local `.properties`
  parsing, no reverse-engineered constants, no self-host.
- **Auth:** Email + password.
- **Direction:** Nuvio -> Caye only (no write-back to Nuvio).
- **Scope:** Watch progress + library (watch history optional, off by default).
- **Profiles:** Configurable per-profile mapping in plugin Settings.
- **Host:** Caye runs on the PC; Nuvio runs on mobile/TV. Because the source is the public
  cloud API, no Nuvio files need to be on the Caye host.

## Nuvio public API reference (v1.3)

Authoritative doc: `https://nuvio.tv/docs/nuvio-public-api.md`

- **Base URL:** `https://api.nuvio.tv`
- **Publishable key (public):** `sb_publishable_1Clq8rlTVACkdcZuqr6_AD__xUUC_EN`
- **Auth:**
  - Sign in: `POST /auth/v1/token?grant_type=password` with `{ "email", "password" }`
    -> `access_token` (1h) + `refresh_token`
  - Refresh: `POST /auth/v1/token?grant_type=refresh_token` with `{ "refresh_token" }`
  - Every call: `Authorization: Bearer <access_token>` + `apikey: <publishable_key>`
- **Reachability (verified 2026-12-14 from this PC):**
  - `GET /functions/v1/health-check` -> `{"status":"healthy","database":"connected",...}`
  - `POST /rest/v1/rpc/health_ping` -> `true`

### Endpoints used

| Purpose | RPC |
| --- | --- |
| List profiles | `sync_pull_profiles` |
| Library snapshot | `sync_pull_library` (`p_profile_id`, `p_limit`, `p_offset`) |
| Library delta cursor | `sync_get_library_delta_cursor` |
| Library delta | `sync_pull_library_delta` (`p_since_event_id`, `p_limit`) |
| Watch progress snapshot | `sync_pull_watch_progress` (`p_since_last_watched`, `p_limit`) |
| Watch progress delta cursor | `sync_get_watch_progress_delta_cursor` |
| Watch progress delta | `sync_pull_watch_progress_delta` (`p_since_event_id`, `p_limit`) |
| Watch history (optional) | `sync_pull_watched_items` (+ delta/cursor) |
| Status / dry-run counts | `get_sync_overview` |

### Data shapes

- `content_id` is `tmdb:<id>` (e.g. `tmdb:550`); `content_type` is `movie` or `series`.
- Watch progress: `season`, `episode`, `position` (ms), `duration` (ms), `last_watched` (epoch ms),
  `progress_key` (`<content_id>` for movies, `<content_id>_s{season}e{episode}` for series).
- Library item: `content_id`, `content_type`, `name`, `poster`, `background`, `release_info`,
  `genres`, `added_at`.
- Page sizes: library 500, delta 1000. Rate guideline: <= 100 req/s.

## Caye plugin design

### Configuration (Settings page)

| Setting | Notes |
| --- | --- |
| Nuvio email / password | Stored in Caye secure plugin config. Never logged. |
| Outbound domain permission | `api.nuvio.tv` declared in manifest. |
| Profile mapping table | Rows: Nuvio profile (index 1-6, name) -> Caye user/profile dropdown + Enable toggle. |
| Scope toggles | Watch progress (on), Library (on), Watch history (off). |
| Schedule | e.g. every 15 min, plus manual "Sync now". |
| Dry run | Pull + map, report only, write nothing. |

### Sync pipeline (per mapped profile)

1. **Authenticate:** sign in, or refresh cached `refresh_token` on 401. Cache tokens securely.
2. **Bootstrap (first run):** capture delta cursors -> page full snapshot -> pull delta after
   cursor -> persist highest `event_id`s.
3. **Incremental (later runs):** delta pulls only, applied in `event_id` ascending order.
4. **Resolve:** Nuvio `tmdb:<id>` (+ type, season/episode) -> Caye item via TMDB ID /
   external-ID lookup. Cache `tmdb:... -> cayeId` map for idempotency.
5. **Apply to Caye:** upsert watch progress (`position`/`duration`/`last_watched`, S/E) and add
   library items to the mapped Caye user (target collection/list decided in Phase 0).
6. **Report:** counts pulled / matched / skipped / failed per profile. No writes back to Nuvio.

## Phases

- **Phase 0 - Discovery (blocker):** Requires Caye alpha access. Install Caye, read
  `caye-package` SDK, confirm REST endpoints for user/profile list, progress upsert,
  library/collection add, external-ID lookup, and background-job scheduling.
- **Phase 1 - Nuvio client:** Auth + refresh, profiles, snapshot/delta pullers for library +
  progress. Unit-tested against recorded fixtures.
- **Phase 2 - Mapping/apply:** Resolver + applier + idempotency store (cursors + ID map),
  dry-run report.
- **Phase 3 - Plugin packaging:** Manifest (permissions incl. `api.nuvio.tv`), Settings UI,
  schedule, hot-reload test, initial dry-run -> live sync.

## Risks / contingencies

- **Caye closed alpha** - only remaining hard blocker; build starts once access + SDK exist.
- **Passwordless (TV-only) Nuvio account:** if password sign-in is rejected, set a password via
  the Nuvio account portal, or fall back to pasting a `refresh_token` from a logged-in web
  session (config change only; pipeline unchanged).
- **Unmatched TMDB IDs:** logged in dry-run report and skipped - never auto-guessed by title in v1.

## Status

- Plan finalized and approved.
- Next action: Phase 0 discovery once Caye alpha access is available.
