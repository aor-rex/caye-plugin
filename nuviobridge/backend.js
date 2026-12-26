/*! Nuvio Bridge v0.1.0 — MIT License */
"use strict";
(() => {
  // src/errors.ts
  function providerError(code, message, extra) {
    return Object.assign(new Error(message), { code, ...extra ?? {} });
  }
  function needsAuth(message) {
    return providerError("needs-auth", message);
  }
  function unavailable(message) {
    return providerError("unavailable", message);
  }
  function rateLimited(retryAfterSeconds2) {
    const seconds = Number.isFinite(retryAfterSeconds2) && retryAfterSeconds2 > 0 ? Math.ceil(retryAfterSeconds2) : 60;
    return providerError("rate-limited", `Nuvio rate limit reached. Try again in ${Math.max(1, seconds)} seconds.`, {
      retry_after: Math.max(1, seconds)
    });
  }
  function errorCode(error) {
    if (typeof error === "object" && error !== null && typeof error.code === "string") {
      return error.code;
    }
    return "";
  }
  function isHostInterruption(error) {
    const code = errorCode(error);
    return code === "cancelled" || code === "deadline" || code === "canceled";
  }

  // src/config.ts
  var MIN_PROFILE_INDEX = 1;
  var MAX_PROFILE_INDEX = 6;
  var DEFAULT_PROFILE_INDEX = 1;
  function parseProfileIndex(raw) {
    if (raw === void 0 || raw === null) return DEFAULT_PROFILE_INDEX;
    if (typeof raw === "number") {
      return Number.isInteger(raw) && raw >= MIN_PROFILE_INDEX && raw <= MAX_PROFILE_INDEX ? raw : null;
    }
    if (typeof raw !== "string") return null;
    const trimmed = raw.trim();
    if (!trimmed) return DEFAULT_PROFILE_INDEX;
    if (!/^\d+$/.test(trimmed)) return null;
    const value = Number(trimmed);
    return Number.isInteger(value) && value >= MIN_PROFILE_INDEX && value <= MAX_PROFILE_INDEX ? value : null;
  }
  function parseBoolean(raw, fallback) {
    if (typeof raw === "boolean") return raw;
    if (typeof raw !== "string") return fallback;
    const value = raw.trim().toLowerCase();
    if (!value) return fallback;
    if (value === "true" || value === "1" || value === "yes" || value === "on") return true;
    if (value === "false" || value === "0" || value === "no" || value === "off") return false;
    return fallback;
  }
  async function readConfig(context) {
    const raw = context && typeof context === "object" && context.config && typeof context.config === "object" ? context.config : {};
    const email = typeof raw.email === "string" ? raw.email.trim() : "";
    if (!email) throw needsAuth("Add your Nuvio email to this connection.");
    if (/\s/.test(email) || !email.includes("@")) {
      throw needsAuth("The Nuvio email saved on this connection does not look like an email address.");
    }
    const profileIndex = parseProfileIndex(raw.profile);
    if (profileIndex === null) {
      throw needsAuth(`Choose a Nuvio profile from ${MIN_PROFILE_INDEX} to ${MAX_PROFILE_INDEX} on this connection.`);
    }
    const includeHistory = parseBoolean(raw.watchHistory, false);
    const handle = typeof raw.password === "string" ? raw.password : "";
    if (!handle) throw needsAuth("Add your Nuvio password to this connection.");
    let password = "";
    try {
      password = await caye.secret(handle) ?? "";
    } catch {
      throw needsAuth("Caye could not read the saved Nuvio password. Edit this connection and enter it again.");
    }
    if (!password) throw needsAuth("Add your Nuvio password to this connection.");
    return { email, password, profileIndex, includeHistory };
  }
  async function sessionRecordKey(email, password) {
    const digest = await caye.crypto.hash({
      algorithm: "sha256",
      data: `${email.trim().toLowerCase()}
${password}`,
      encoding: "text",
      output: "hex"
    });
    return `nuvio-session:${String(digest.value).slice(0, 40)}`;
  }

  // src/constants.ts
  var PLUGIN_ID = "com.aorrex.nuviobridge";
  var TRACKER_PROVIDER_ID = `${PLUGIN_ID}:tracker`;
  var TRACKER_FIELDS = ["status", "progress"];
  var MOVIE_COMPLETE_RATIO = 0.9;
  var PUSH_UNSUPPORTED_REASON = "Nuvio Bridge is one-way (Nuvio to Caye) and never writes to Nuvio.";

  // src/mapping.ts
  function asRecord(value) {
    if (typeof value === "object" && value !== null && !Array.isArray(value)) {
      return value;
    }
    return null;
  }
  function finiteNumber(value) {
    if (typeof value === "number") return Number.isFinite(value) ? value : null;
    if (typeof value === "string" && value.trim() !== "") {
      const parsed = Number(value);
      return Number.isFinite(parsed) ? parsed : null;
    }
    return null;
  }
  function integerValue(value) {
    const parsed = finiteNumber(value);
    if (parsed === null || !Number.isInteger(parsed)) return null;
    return parsed;
  }
  function cleanText(value, maxLength) {
    if (typeof value !== "string") return void 0;
    const text = value.replace(/\s+/g, " ").trim();
    if (!text) return void 0;
    return text.length > maxLength ? text.slice(0, maxLength).trim() : text;
  }
  function httpsUrl(value, maxLength = 1e3) {
    if (typeof value !== "string") return void 0;
    const url = value.trim();
    if (!url || url.length > maxLength) return void 0;
    if (!/^https:\/\/[^\s]+$/i.test(url)) return void 0;
    return url;
  }
  function parseTmdbContentId(value) {
    if (typeof value !== "string") return null;
    const match = /^tmdb:(\d{1,12})$/i.exec(value.trim());
    if (!match) return null;
    const id = Number(match[1]);
    if (!Number.isSafeInteger(id) || id <= 0) return null;
    return String(id);
  }
  function parseContentKind(value) {
    if (typeof value !== "string") return null;
    const kind = value.trim().toLowerCase();
    if (kind === "movie") return "movie";
    if (kind === "series") return "series";
    return null;
  }
  function parseYear(value) {
    if (typeof value !== "string") return void 0;
    const match = /\b(1[89]\d{2}|2[01]\d{2})\b/.exec(value);
    if (!match) return void 0;
    const year = Number(match[1]);
    return year >= 1800 && year <= 2199 ? year : void 0;
  }
  function parseEpisodeKey(seasonRaw, episodeRaw) {
    const season = integerValue(seasonRaw);
    const episode = integerValue(episodeRaw);
    if (season === null || episode === null) return null;
    if (season < 0 || season > 999 || episode < 1 || episode > 9999) return null;
    return `${season}:${episode}`;
  }
  function tmdbPageUrl(kind, tmdbId) {
    return `https://www.themoviedb.org/${kind === "movie" ? "movie" : "tv"}/${tmdbId}`;
  }
  function buildRevision(kind, tmdbId, status, progress, lastWatched) {
    const watched = Math.max(0, Math.trunc(lastWatched));
    return `nuvio.v1:${kind}:${tmdbId}:${status}:${progress}:${watched}`;
  }
  function buildEntries(input) {
    const items = /* @__PURE__ */ new Map();
    const stats = { movies: 0, series: 0, skippedNonTmdb: 0, skippedInvalid: 0 };
    const getItem = (kind, tmdbId) => {
      const key = `${kind}:${tmdbId}`;
      let item = items.get(key);
      if (!item) {
        item = {
          kind,
          tmdbId,
          inLibrary: false,
          lastWatched: 0,
          movieStarted: false,
          movieFinished: false,
          historyFinished: false,
          episodes: /* @__PURE__ */ new Map()
        };
        items.set(key, item);
      }
      return item;
    };
    const resolveRow = (raw) => {
      const row = asRecord(raw);
      if (!row) {
        stats.skippedInvalid += 1;
        return null;
      }
      const tmdbId = parseTmdbContentId(row.content_id);
      if (!tmdbId) {
        stats.skippedNonTmdb += 1;
        return null;
      }
      const kind = parseContentKind(row.content_type);
      if (!kind) {
        stats.skippedInvalid += 1;
        return null;
      }
      return { item: getItem(kind, tmdbId), row };
    };
    const rowsOf = (value) => Array.isArray(value) ? value : [];
    for (const raw of rowsOf(input.library)) {
      const resolved = resolveRow(raw);
      if (!resolved) continue;
      const { item, row } = resolved;
      item.inLibrary = true;
      const title = cleanText(row.name, 300);
      if (title) item.title = title;
      const poster = httpsUrl(row.poster);
      if (poster) item.poster = poster;
      const year = parseYear(row.release_info);
      if (year !== void 0) item.year = year;
    }
    for (const raw of rowsOf(input.progress)) {
      const resolved = resolveRow(raw);
      if (!resolved) continue;
      const { item, row } = resolved;
      const position = finiteNumber(row.position) ?? 0;
      const duration = finiteNumber(row.duration) ?? 0;
      const lastWatched = finiteNumber(row.last_watched) ?? 0;
      if (lastWatched > item.lastWatched) item.lastWatched = lastWatched;
      if (item.kind === "movie") {
        if (position > 0) {
          item.movieStarted = true;
          if (duration > 0 && position / duration >= MOVIE_COMPLETE_RATIO) {
            item.movieFinished = true;
          }
        }
        continue;
      }
      const episodeKey = parseEpisodeKey(row.season, row.episode);
      if (episodeKey && position > 0) {
        const previous = item.episodes.get(episodeKey) ?? 0;
        if (lastWatched >= previous) item.episodes.set(episodeKey, lastWatched);
      }
    }
    for (const raw of rowsOf(input.history)) {
      const resolved = resolveRow(raw);
      if (!resolved) continue;
      const { item, row } = resolved;
      const watchedAt = finiteNumber(row.watched_at) ?? 0;
      if (watchedAt > item.lastWatched) item.lastWatched = watchedAt;
      if (!item.title) {
        const title = cleanText(row.title, 300);
        if (title) item.title = title;
      }
      if (item.kind === "movie") {
        item.historyFinished = true;
        continue;
      }
      const episodeKey = parseEpisodeKey(row.season, row.episode);
      if (episodeKey) {
        const previous = item.episodes.get(episodeKey) ?? 0;
        if (watchedAt >= previous) item.episodes.set(episodeKey, watchedAt);
      }
    }
    const entries = [];
    for (const item of items.values()) {
      const entry = toEntry(item);
      if (!entry) continue;
      entries.push(entry);
      if (item.kind === "movie") stats.movies += 1;
      else stats.series += 1;
    }
    entries.sort((a, b) => {
      if (a.ref.type !== b.ref.type) return a.ref.type === "movie" ? -1 : 1;
      return Number(a.ref.nativeId) - Number(b.ref.nativeId);
    });
    return { entries, stats };
  }
  function toEntry(item) {
    let status;
    let progress = 0;
    if (item.kind === "movie") {
      if (item.movieFinished || item.historyFinished) status = "completed";
      else if (item.movieStarted) status = "in-progress";
      else if (item.inLibrary) status = "planning";
      else return null;
    } else {
      progress = item.episodes.size;
      if (progress > 0) status = "in-progress";
      else if (item.inLibrary) status = "planning";
      else return null;
    }
    const entry = {
      ref: { providerId: TRACKER_PROVIDER_ID, type: item.kind, nativeId: item.tmdbId },
      revision: buildRevision(item.kind, item.tmdbId, status, progress, item.lastWatched),
      status,
      ids: { tmdbid: item.tmdbId },
      url: tmdbPageUrl(item.kind, item.tmdbId)
    };
    if (item.kind === "series") entry.progress = progress;
    if (item.title) entry.title = item.title;
    if (item.poster) entry.imageUrl = item.poster;
    if (item.year !== void 0) entry.year = item.year;
    return entry;
  }

  // src/nuvio.ts
  var NUVIO_BASE_URL = "https://api.nuvio.tv";
  var NUVIO_PUBLISHABLE_KEY = "sb_publishable_1Clq8rlTVACkdcZuqr6_AD__xUUC_EN";
  var REQUEST_TIMEOUT_MS = 15e3;
  var EXPIRY_MARGIN_MS = 6e4;
  var SESSION_REJECTED = "Nuvio rejected this session. Check the email and password saved on this connection.";
  function headerValue(headers, name) {
    if (!headers) return "";
    const wanted = name.toLowerCase();
    for (const [key, value] of Object.entries(headers)) {
      if (key.toLowerCase() === wanted && typeof value === "string") return value.trim();
    }
    return "";
  }
  function retryAfterSeconds(headers, now = Date.now()) {
    const retryAfter = headerValue(headers, "retry-after");
    if (/^\d+$/.test(retryAfter)) return Math.max(1, parseInt(retryAfter, 10));
    if (retryAfter) {
      const at = Date.parse(retryAfter);
      if (Number.isFinite(at) && at > now) return Math.max(1, Math.ceil((at - now) / 1e3));
    }
    const reset = headerValue(headers, "x-ratelimit-reset");
    if (reset) {
      const value = Number(reset);
      if (Number.isFinite(value) && value > 0) {
        if (value > 1e9) {
          const at = value > 1e12 ? value : value * 1e3;
          return Math.max(1, Math.ceil((at - now) / 1e3));
        }
        return Math.max(1, Math.ceil(value));
      }
    }
    return 60;
  }
  function parseTokenResponse(body, now, fallbackRefresh = "") {
    if (!body) return null;
    let data;
    try {
      data = JSON.parse(body);
    } catch {
      return null;
    }
    if (typeof data !== "object" || data === null) return null;
    const record = data;
    const access = typeof record.access_token === "string" ? record.access_token.trim() : "";
    if (!access) return null;
    const refreshRaw = typeof record.refresh_token === "string" ? record.refresh_token.trim() : "";
    const refresh = refreshRaw || fallbackRefresh;
    const expiresIn = typeof record.expires_in === "number" && Number.isFinite(record.expires_in) && record.expires_in > 0 ? record.expires_in : 3600;
    return { access, refresh, expiresAt: now + expiresIn * 1e3 };
  }
  function parseStoredToken(text) {
    if (!text) return null;
    let data;
    try {
      data = JSON.parse(text);
    } catch {
      return null;
    }
    if (typeof data !== "object" || data === null) return null;
    const record = data;
    const access = typeof record.access === "string" ? record.access.trim() : "";
    if (!access) return null;
    const refresh = typeof record.refresh === "string" ? record.refresh : "";
    const expiresAt = typeof record.expiresAt === "number" && Number.isFinite(record.expiresAt) ? record.expiresAt : 0;
    return { access, refresh, expiresAt };
  }
  function upstreamErrorDetail(body) {
    if (!body) return "";
    const text = body.trim();
    if (!text || text.startsWith("<")) return "";
    try {
      const data = JSON.parse(text);
      if (typeof data === "object" && data !== null) {
        const record = data;
        for (const key of ["message", "msg", "error_description", "error", "hint", "details"]) {
          const value = record[key];
          if (typeof value === "string" && value.trim()) {
            return value.replace(/\s+/g, " ").trim().slice(0, 160);
          }
        }
      }
    } catch {
    }
    return "";
  }
  var NuvioSession = class {
    constructor(config) {
      this.token = null;
      this.tokenFresh = false;
      this.cacheKey = null;
      this.config = config;
    }
    /** Calls a read-only sync RPC, refreshing auth once on a 401. */
    async rpc(name, body) {
      let response = await this.rpcOnce(name, body);
      if (response.status === 401) {
        if (this.tokenFresh) {
          await this.forgetCachedToken();
          throw needsAuth(SESSION_REJECTED);
        }
        await this.reauthenticate();
        response = await this.rpcOnce(name, body);
        if (response.status === 401) {
          await this.forgetCachedToken();
          throw needsAuth(SESSION_REJECTED);
        }
      }
      return this.readRpcResponse(name, response);
    }
    async rpcOnce(name, body) {
      const access = await this.accessToken();
      return this.send("POST", `/rest/v1/rpc/${name}`, { access, body });
    }
    readRpcResponse(name, response) {
      if (response.status === 429) throw rateLimited(retryAfterSeconds(response.headers));
      if (response.status === 401) throw needsAuth(SESSION_REJECTED);
      if (response.status < 200 || response.status >= 300) {
        const detail = upstreamErrorDetail(response.body);
        throw unavailable(`Nuvio request ${name} failed (HTTP ${response.status})${detail ? `: ${detail}` : "."}`);
      }
      const text = (response.body ?? "").trim();
      if (!text) return null;
      try {
        return JSON.parse(text);
      } catch {
        throw unavailable(`Nuvio returned an unreadable response to ${name}.`);
      }
    }
    async accessToken() {
      const now = Date.now();
      if (this.token && this.token.expiresAt > now + EXPIRY_MARGIN_MS) return this.token.access;
      const cached = await this.readCachedToken();
      if (cached && cached.expiresAt > now + EXPIRY_MARGIN_MS) {
        this.token = cached;
        this.tokenFresh = false;
        return cached.access;
      }
      this.token = null;
      this.tokenFresh = false;
      if (cached && cached.refresh) {
        const refreshed = await this.tryRefresh(cached.refresh);
        if (refreshed) {
          this.token = refreshed;
          this.tokenFresh = true;
          await this.persistToken(refreshed);
          return refreshed.access;
        }
      }
      const token = await this.signIn();
      return token.access;
    }
    /** Called after a cached token was rejected with 401: refresh, or sign in again. */
    async reauthenticate() {
      const current = this.token ?? await this.readCachedToken();
      this.token = null;
      this.tokenFresh = false;
      if (current && current.refresh) {
        const refreshed = await this.tryRefresh(current.refresh);
        if (refreshed) {
          this.token = refreshed;
          this.tokenFresh = true;
          await this.persistToken(refreshed);
          return;
        }
      }
      await this.signIn();
    }
    async signIn() {
      const response = await this.send("POST", "/auth/v1/token?grant_type=password", {
        body: { email: this.config.email, password: this.config.password }
      });
      if (response.status === 429) throw rateLimited(retryAfterSeconds(response.headers));
      if (response.status === 400 || response.status === 401 || response.status === 403 || response.status === 422) {
        throw needsAuth("Nuvio did not accept the email or password saved on this connection. Edit the connection and try again.");
      }
      if (response.status < 200 || response.status >= 300) {
        throw unavailable(`Nuvio sign-in failed (HTTP ${response.status}).`);
      }
      const token = parseTokenResponse(response.body, Date.now());
      if (!token) throw unavailable("Nuvio sign-in returned an unexpected response.");
      this.token = token;
      this.tokenFresh = true;
      await this.persistToken(token);
      return token;
    }
    async tryRefresh(refreshToken) {
      const response = await this.send("POST", "/auth/v1/token?grant_type=refresh_token", {
        body: { refresh_token: refreshToken }
      });
      if (response.status === 429) throw rateLimited(retryAfterSeconds(response.headers));
      if (response.status < 200 || response.status >= 300) return null;
      return parseTokenResponse(response.body, Date.now(), refreshToken);
    }
    async send(method, path, options) {
      const headers = {
        Accept: "application/json",
        apikey: NUVIO_PUBLISHABLE_KEY
      };
      if (options.access) headers.Authorization = `Bearer ${options.access}`;
      let body;
      if (options.body !== void 0) {
        headers["Content-Type"] = "application/json";
        body = JSON.stringify(options.body);
      }
      const input = {
        url: `${NUVIO_BASE_URL}${path}`,
        method,
        headers,
        timeoutMs: REQUEST_TIMEOUT_MS,
        redirect: "follow"
      };
      if (body !== void 0) input.body = body;
      let response;
      try {
        response = await caye.http(input);
      } catch (error) {
        if (isHostInterruption(error)) throw error;
        if (errorCode(error) === "rate_limited") {
          throw providerError("rate-limited", "Caye is busy right now. Nuvio will be retried shortly.", { retry_after: 1 });
        }
        throw unavailable("Nuvio did not answer. Check this server's connection and try again.");
      }
      if (!response || typeof response.status !== "number") throw unavailable("Nuvio did not answer.");
      return response;
    }
    async recordKey() {
      if (!this.cacheKey) this.cacheKey = await sessionRecordKey(this.config.email, this.config.password);
      return this.cacheKey;
    }
    async readCachedToken() {
      try {
        const record = await caye.records.get({ key: await this.recordKey(), scope: "connection" });
        const value = record ? record.value : void 0;
        if (!value || value.kind !== "text") return null;
        return parseStoredToken(value.text);
      } catch {
        return null;
      }
    }
    async persistToken(token) {
      try {
        await caye.records.set({
          key: await this.recordKey(),
          value: { kind: "text", text: JSON.stringify(token) },
          scope: "connection",
          label: "Nuvio session",
          schemaVersion: 1
        });
      } catch {
      }
    }
    async forgetCachedToken() {
      this.token = null;
      this.tokenFresh = false;
      try {
        await caye.records.delete({ key: await this.recordKey(), scope: "connection" });
      } catch {
      }
    }
  };

  // src/index.ts
  var LIBRARY_PAGE_SIZE = 500;
  var LIBRARY_MAX_PAGES = 400;
  var PROGRESS_LIMIT = 200;
  var HISTORY_PAGE_SIZE = 500;
  var HISTORY_MAX_PAGES = 200;
  var PAGE_DEADLINE_MARGIN_MS = 2500;
  var FALLBACK_DEADLINE_MS = 25e3;
  function profileExists(profiles, index) {
    if (!Array.isArray(profiles)) throw unavailable("Nuvio returned an unexpected profile list.");
    return profiles.some((raw) => {
      if (typeof raw !== "object" || raw === null) return false;
      const value = raw.profile_index;
      const numeric = typeof value === "number" ? value : typeof value === "string" && value.trim() !== "" ? Number(value) : NaN;
      return Number.isInteger(numeric) && numeric === index;
    });
  }
  function rowsFrom(value, what) {
    if (Array.isArray(value)) return value;
    if (value === null || value === void 0) return [];
    throw unavailable(`Nuvio returned an unexpected ${what} response.`);
  }
  function deadlineAt(context) {
    const raw = context && typeof context === "object" ? context.deadline : void 0;
    const parsed = typeof raw === "string" ? Date.parse(raw) : NaN;
    return Number.isFinite(parsed) ? parsed : Date.now() + FALLBACK_DEADLINE_MS;
  }
  function remainingTime(deadline) {
    return deadline - Date.now();
  }
  async function fetchLibrary(session, profileIndex, deadline) {
    const rows = [];
    for (let page = 0; page < LIBRARY_MAX_PAGES; page++) {
      if (page > 0 && remainingTime(deadline) < PAGE_DEADLINE_MARGIN_MS) {
        throw unavailable("The Nuvio library is too large to read within Caye's sync time limit.");
      }
      const data = await session.rpc("sync_pull_library", {
        p_profile_id: profileIndex,
        p_limit: LIBRARY_PAGE_SIZE,
        p_offset: page * LIBRARY_PAGE_SIZE
      });
      const pageRows = rowsFrom(data, "library");
      for (const row of pageRows) rows.push(row);
      if (pageRows.length < LIBRARY_PAGE_SIZE) return rows;
    }
    throw unavailable("The Nuvio library has more items than one sync can read.");
  }
  async function fetchProgress(session, profileIndex) {
    const data = await session.rpc("sync_pull_watch_progress", {
      p_profile_id: profileIndex,
      p_limit: PROGRESS_LIMIT
    });
    return rowsFrom(data, "watch progress");
  }
  async function fetchHistory(session, profileIndex, deadline) {
    const rows = [];
    for (let page = 1; page <= HISTORY_MAX_PAGES; page++) {
      if (page > 1 && remainingTime(deadline) < PAGE_DEADLINE_MARGIN_MS) {
        throw unavailable("The Nuvio watch history is too large to read within Caye's sync time limit.");
      }
      const data = await session.rpc("sync_pull_watched_items", {
        p_profile_id: profileIndex,
        p_page: page,
        p_page_size: HISTORY_PAGE_SIZE
      });
      const pageRows = rowsFrom(data, "watch history");
      for (const row of pageRows) rows.push(row);
      if (pageRows.length < HISTORY_PAGE_SIZE) return rows;
    }
    throw unavailable("The Nuvio watch history has more pages than one sync can read.");
  }
  async function logSummary(profileIndex, stats) {
    const skipped = stats.skippedNonTmdb + stats.skippedInvalid;
    const parts = [
      `Nuvio Bridge: profile ${profileIndex} imported ${stats.movies} movie${stats.movies === 1 ? "" : "s"} and ${stats.series} series${stats.series === 1 ? "" : "s"}`
    ];
    if (skipped > 0) parts.push(`${skipped} row${skipped === 1 ? "" : "s"} without a usable TMDB ID skipped`);
    try {
      await caye.log(parts.join("; ") + ".");
    } catch {
    }
  }
  function isWorkbenchContractCall(context) {
    if (!context || typeof context !== "object") return false;
    if (context.actorId !== "workbench-actor") return false;
    if (context.connectionId || context.taskId) return false;
    const cfg = context.config;
    if (cfg === void 0 || cfg === null) return true;
    return typeof cfg === "object" && Object.keys(cfg).length === 0;
  }
  async function pull(context, input) {
    if (isWorkbenchContractCall(context)) {
      return { entries: [], fields: [...TRACKER_FIELDS] };
    }
    const config = await readConfig(context);
    const session = new NuvioSession(config);
    const profiles = await session.rpc("sync_pull_profiles");
    if (!profileExists(profiles, config.profileIndex)) {
      throw needsAuth(
        `Nuvio profile ${config.profileIndex} was not found on this account. Edit the connection and choose a profile that exists.`
      );
    }
    if (input === null) {
      return { entries: [], fields: [...TRACKER_FIELDS] };
    }
    const deadline = deadlineAt(context);
    const library = await fetchLibrary(session, config.profileIndex, deadline);
    const progress = await fetchProgress(session, config.profileIndex);
    const history = config.includeHistory ? await fetchHistory(session, config.profileIndex, deadline) : [];
    const { entries, stats } = buildEntries({ library, progress, history });
    await logSummary(config.profileIndex, stats);
    return { entries, fields: [...TRACKER_FIELDS] };
  }
  async function push(_context, input) {
    const entries = input && Array.isArray(input.entries) ? input.entries : [];
    const outcomes = entries.map((entry) => ({
      ref: entry.ref,
      outcome: "unsupported",
      reason: PUSH_UNSUPPORTED_REASON
    }));
    return { entries: outcomes };
  }
  caye.register(TRACKER_PROVIDER_ID, {
    tracker: {
      pull,
      push
    }
  });
})();
//# sourceMappingURL=backend.js.map
