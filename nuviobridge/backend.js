/*! Nuvio Bridge v0.1.5 — MIT License */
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
  var MAX_TYPED_PROFILE_NAME_LENGTH = 100;
  function parseProfilePreference(raw) {
    if (raw === void 0 || raw === null) return { kind: "auto" };
    if (typeof raw === "number") {
      return Number.isInteger(raw) && raw >= MIN_PROFILE_INDEX && raw <= MAX_PROFILE_INDEX ? { kind: "index", index: raw } : null;
    }
    if (typeof raw !== "string") return null;
    const trimmed = raw.trim();
    if (!trimmed) return { kind: "auto" };
    if (/^\d+$/.test(trimmed)) {
      const value = Number(trimmed);
      return value >= MIN_PROFILE_INDEX && value <= MAX_PROFILE_INDEX ? { kind: "index", index: value } : null;
    }
    if (trimmed.length > MAX_TYPED_PROFILE_NAME_LENGTH || /[\u0000-\u001f\u007f]/.test(trimmed)) return null;
    return { kind: "name", name: trimmed };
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
    const profilePreference = parseProfilePreference(raw.profile);
    if (profilePreference === null) {
      throw needsAuth("Enter a Nuvio profile name or number from 1 to 6 on this connection, or leave the profile field blank.");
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
    return { email, password, profilePreference, includeHistory };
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
  var TRACKER_IMDB_PROVIDER_ID = `${PLUGIN_ID}:tracker-imdb`;
  var TOOLS_PROVIDER_ID = `${PLUGIN_ID}:tools`;
  var LIST_PROFILES_ACTION_ID = `${PLUGIN_ID}:profiles`;
  var SELECT_PROFILE_ACTION_ID = `${PLUGIN_ID}:select-profile`;
  var TRACKER_FIELDS = ["status", "progress", "completed"];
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
  function parseContentIdentity(value) {
    if (typeof value !== "string") return null;
    const text = value.trim();
    const tmdb = /^tmdb:(\d{1,12})$/i.exec(text);
    if (tmdb) {
      const id = Number(tmdb[1]);
      if (!Number.isSafeInteger(id) || id <= 0) return null;
      return { tag: "tmdbid", id: String(id) };
    }
    const imdb = /^(?:imdb:)?(tt\d{7,10})(?::.*)?$/i.exec(text);
    if (imdb) return { tag: "imdbid", id: imdb[1].toLowerCase() };
    return null;
  }
  function skippedExample(value) {
    if (typeof value !== "string") return null;
    const text = value.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim();
    if (!text) return null;
    const characters = Array.from(text);
    return characters.length > 48 ? characters.slice(0, 48).join("") : text;
  }
  function contentIdOf(row) {
    return row.content_id ?? row.contentId ?? row.id;
  }
  function contentKindOf(row) {
    return row.content_type ?? row.contentType ?? row.type;
  }
  function parseContentKind(value) {
    if (typeof value !== "string") return null;
    const kind = value.trim().toLowerCase();
    if (kind === "movie") return "movie";
    if (kind === "series") return "series";
    return null;
  }
  function parseLibraryStatus(value) {
    if (typeof value !== "string") return void 0;
    switch (value.trim().toLowerCase()) {
      case "watching":
      case "in-progress":
        return "in-progress";
      case "plantowatch":
      case "planning":
        return "planning";
      case "hold":
      case "paused":
        return "paused";
      case "completed":
        return "completed";
      case "dropped":
        return "dropped";
      default:
        return void 0;
    }
  }
  function statusUpdatedAtOf(row) {
    return finiteNumber(row.status_updated_at ?? row.statusUpdatedAt) ?? 0;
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
  function entryUrl(kind, identity) {
    if (identity.tag === "imdbid") return `https://www.imdb.com/title/${identity.id}`;
    return `https://www.themoviedb.org/${kind === "movie" ? "movie" : "tv"}/${identity.id}`;
  }
  function buildRevision(kind, identity, status, progress, lastWatched) {
    const watched = Math.max(0, Math.trunc(lastWatched));
    return `nuvio.v2:${kind}:${identity.tag}:${identity.id}:${status}:${progress}:${watched}`;
  }
  function buildEntries(input) {
    const items = /* @__PURE__ */ new Map();
    const stats = { movies: 0, series: 0, skippedNonTmdb: 0, skippedInvalid: 0, skippedExamples: [] };
    const noteSkipped = (value) => {
      const example = skippedExample(value);
      if (example && !stats.skippedExamples.includes(example) && stats.skippedExamples.length < 3) {
        stats.skippedExamples.push(example);
      }
    };
    const getItem = (kind, identity) => {
      const key = `${kind}:${identity.tag}:${identity.id}`;
      let item = items.get(key);
      if (!item) {
        item = {
          kind,
          identity,
          inLibrary: false,
          lastWatched: 0,
          statusUpdatedAt: 0,
          fullyWatched: false,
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
      const rawContentId = contentIdOf(row);
      const identity = parseContentIdentity(rawContentId);
      if (!identity) {
        stats.skippedNonTmdb += 1;
        noteSkipped(rawContentId);
        return null;
      }
      const kind = parseContentKind(contentKindOf(row));
      if (!kind) {
        stats.skippedInvalid += 1;
        return null;
      }
      return { item: getItem(kind, identity), row };
    };
    const rowsOf = (value) => Array.isArray(value) ? value : [];
    for (const raw of rowsOf(input.library)) {
      const resolved = resolveRow(raw);
      if (!resolved) continue;
      const { item, row } = resolved;
      item.inLibrary = true;
      const libraryStatus = parseLibraryStatus(row.status);
      if (libraryStatus) {
        item.libraryStatus = libraryStatus;
        item.statusUpdatedAt = statusUpdatedAtOf(row);
      }
      const title = cleanText(row.name ?? row.title, 300);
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
        const title = cleanText(row.title ?? row.name, 300);
        if (title) item.title = title;
      }
      if (item.kind === "movie") {
        item.historyFinished = true;
        continue;
      }
      if (row.season === null || row.season === void 0) {
        if ((row.episode === null || row.episode === void 0) && item.kind === "series") {
          item.fullyWatched = true;
        }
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
    let inferred = null;
    let progress = 0;
    if (item.kind === "movie") {
      if (item.movieFinished || item.historyFinished) inferred = "completed";
      else if (item.movieStarted) inferred = "in-progress";
      else if (item.inLibrary) inferred = "planning";
    } else {
      progress = item.episodes.size;
      if (item.fullyWatched) inferred = "completed";
      else if (progress > 0) inferred = "in-progress";
      else if (item.inLibrary) inferred = "planning";
      else if (item.libraryStatus) inferred = item.libraryStatus;
    }
    if (!inferred && !item.libraryStatus) return null;
    const activityNewerThanStatus = item.libraryStatus !== void 0 && item.lastWatched > item.statusUpdatedAt;
    const status = item.libraryStatus !== void 0 && !activityNewerThanStatus ? item.libraryStatus : inferred ?? item.libraryStatus;
    const entry = {
      ref: { providerId: TRACKER_PROVIDER_ID, type: item.kind, nativeId: item.identity.id },
      revision: buildRevision(item.kind, item.identity, status, progress, item.lastWatched),
      status,
      ids: { [item.identity.tag]: item.identity.id },
      url: entryUrl(item.kind, item.identity)
    };
    if (status === "completed") {
      const completedAt = Math.max(
        item.libraryStatus === "completed" ? item.statusUpdatedAt : 0,
        item.movieFinished || item.historyFinished || item.fullyWatched ? item.lastWatched : 0
      );
      if (completedAt > 0) entry.completed = new Date(completedAt).toISOString().slice(0, 10);
    }
    if (item.kind === "series") entry.progress = progress;
    if (item.title) entry.title = item.title;
    if (item.poster) entry.imageUrl = item.poster;
    if (item.year !== void 0) entry.year = item.year;
    return entry;
  }

  // src/nuvio.ts
  var NUVIO_BASE_URL = "https://api.nuvio.tv";
  var NUVIO_PUBLISHABLE_KEY = "sb_publishable_1Clq8rlTVACkdcZuqr6_AD__xUUC_EN";
  var REQUEST_TIMEOUT_MS = 8e3;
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

  // src/profiles.ts
  var MIN_PROFILE_INDEX2 = 1;
  var MAX_PROFILE_INDEX2 = 6;
  var MAX_PROFILE_NAME_LENGTH = 60;
  var MAX_CONNECTION_ID_LENGTH = 200;
  var CACHE_KEY_PREFIX = "nuvio.profiles.";
  var SELECTION_KEY_PREFIX = "nuvio.profile-choice.";
  var CACHE_SCHEMA_VERSION = 1;
  function toProfileIndex(raw) {
    let value = NaN;
    if (typeof raw === "number") value = raw;
    else if (typeof raw === "string" && /^\d+$/.test(raw.trim())) value = Number(raw.trim());
    if (!Number.isInteger(value) || value < MIN_PROFILE_INDEX2 || value > MAX_PROFILE_INDEX2) return null;
    return value;
  }
  function cleanProfileName(raw, index) {
    const text = typeof raw === "string" ? raw : "";
    const cleaned = text.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim();
    if (!cleaned) return `Profile ${index}`;
    const characters = Array.from(cleaned);
    return characters.length > MAX_PROFILE_NAME_LENGTH ? characters.slice(0, MAX_PROFILE_NAME_LENGTH).join("") : cleaned;
  }
  function parseNuvioProfiles(raw) {
    if (!Array.isArray(raw)) throw unavailable("Nuvio returned an unexpected profile list.");
    const byIndex = /* @__PURE__ */ new Map();
    for (const item of raw) {
      if (typeof item !== "object" || item === null) continue;
      const row = item;
      const index = toProfileIndex(row.profile_index);
      if (index === null || byIndex.has(index)) continue;
      byIndex.set(index, { index, name: cleanProfileName(row.name, index) });
    }
    if (byIndex.size === 0) {
      if (raw.length === 0) return [{ index: 1, name: "Profile 1" }];
      throw unavailable("Nuvio returned an unexpected profile list.");
    }
    return [...byIndex.values()].sort((a, b) => a.index - b.index);
  }
  function formatProfile(profile) {
    return `#${profile.index} ${profile.name}`;
  }
  function describeProfiles(profiles) {
    return profiles.map(formatProfile).join(", ");
  }
  function resolveProfile(profiles, preference, savedIndex) {
    if (savedIndex !== null) {
      const saved = profiles.find((profile) => profile.index === savedIndex);
      if (saved) return saved;
    }
    if (preference.kind === "index") {
      const chosen = profiles.find((profile) => profile.index === preference.index);
      if (chosen) return chosen;
      throw needsAuth(
        `Nuvio profile ${preference.index} does not exist on this account. Available profiles: ${describeProfiles(profiles)}. Choose a profile on this connection's page or edit the profile field.`
      );
    }
    if (preference.kind === "name") {
      const wanted = preference.name.toLowerCase();
      const matches = profiles.filter((profile) => profile.name.toLowerCase() === wanted);
      if (matches.length === 1) return matches[0];
      if (matches.length > 1) {
        throw needsAuth(
          `More than one Nuvio profile is named "${preference.name}". Pick the profile by number or on this connection's page. Available profiles: ${describeProfiles(profiles)}.`
        );
      }
      throw needsAuth(
        `Nuvio profile "${preference.name}" was not found on this account. Available profiles: ${describeProfiles(profiles)}.`
      );
    }
    return profiles[0];
  }
  function normalizeConnectionId(raw) {
    if (typeof raw !== "string") return null;
    const id = raw.trim();
    if (!id || id.length > MAX_CONNECTION_ID_LENGTH) return null;
    if (/[\u0000-\u001f\u007f]/.test(id)) return null;
    return id;
  }
  function cacheKey(connectionId) {
    return `${CACHE_KEY_PREFIX}${connectionId}`;
  }
  function selectionKey(connectionId) {
    return `${SELECTION_KEY_PREFIX}${connectionId}`;
  }
  function parseStoredProfiles(raw) {
    if (!Array.isArray(raw)) return [];
    const byIndex = /* @__PURE__ */ new Map();
    for (const item of raw) {
      if (typeof item !== "object" || item === null) continue;
      const row = item;
      const index = toProfileIndex(row.index);
      if (index === null || byIndex.has(index) || typeof row.name !== "string") continue;
      byIndex.set(index, { index, name: cleanProfileName(row.name, index) });
    }
    return [...byIndex.values()].sort((a, b) => a.index - b.index);
  }
  function parseCacheText(text) {
    if (typeof text !== "string" || !text) return null;
    let data;
    try {
      data = JSON.parse(text);
    } catch {
      return null;
    }
    if (typeof data !== "object" || data === null) return null;
    const record = data;
    const profiles = parseStoredProfiles(record.profiles);
    if (profiles.length === 0) return null;
    const candidate = toProfileIndex(record.activeIndex);
    const activeIndex = candidate !== null && profiles.some((profile) => profile.index === candidate) ? candidate : null;
    return { profiles, activeIndex };
  }
  function parseSelectionText(text) {
    if (typeof text !== "string" || !text) return null;
    let data;
    try {
      data = JSON.parse(text);
    } catch {
      return null;
    }
    if (typeof data !== "object" || data === null) return null;
    return toProfileIndex(data.profileIndex);
  }
  async function readProfileCache(connectionId) {
    try {
      const item = await caye.records.get({ key: cacheKey(connectionId), scope: "personal" });
      if (!item || item.value.kind !== "text") return null;
      return parseCacheText(item.value.text);
    } catch {
      return null;
    }
  }
  async function readProfileSelection(connectionId) {
    try {
      const item = await caye.records.get({ key: selectionKey(connectionId), scope: "personal" });
      if (!item || item.value.kind !== "text") return null;
      return parseSelectionText(item.value.text);
    } catch {
      return null;
    }
  }
  async function writeProfileCache(connectionId, profiles, activeIndex) {
    try {
      await caye.records.set({
        key: cacheKey(connectionId),
        value: {
          kind: "text",
          text: JSON.stringify({ v: CACHE_SCHEMA_VERSION, profiles, activeIndex })
        },
        scope: "personal",
        label: "Nuvio profiles",
        schemaVersion: CACHE_SCHEMA_VERSION
      });
    } catch {
    }
  }
  async function saveProfileSelection(connectionId, profileIndex) {
    await caye.records.set({
      key: selectionKey(connectionId),
      value: { kind: "text", text: JSON.stringify({ profileIndex }) },
      scope: "personal",
      label: "Nuvio profile choice",
      schemaVersion: 1
    });
  }
  async function readProfileState(connectionId) {
    const cache = await readProfileCache(connectionId);
    if (!cache) return { profiles: [], activeIndex: null, loaded: false };
    const saved = await readProfileSelection(connectionId);
    const activeIndex = saved !== null && cache.profiles.some((profile) => profile.index === saved) ? saved : cache.activeIndex;
    return { profiles: cache.profiles, activeIndex, loaded: true };
  }
  async function chooseProfile(connectionId, profileIndex) {
    const cache = await readProfileCache(connectionId);
    if (!cache) {
      return {
        profiles: [],
        activeIndex: null,
        loaded: false,
        error: "Test or sync this connection once so Caye can read its Nuvio profiles."
      };
    }
    const current = await readProfileState(connectionId);
    if (!cache.profiles.some((profile) => profile.index === profileIndex)) {
      return {
        ...current,
        error: `Nuvio profile #${profileIndex} is not on this account. Available profiles: ${describeProfiles(cache.profiles)}.`
      };
    }
    try {
      await saveProfileSelection(connectionId, profileIndex);
    } catch {
      return { ...current, error: "Caye could not save the profile choice. Try again." };
    }
    await writeProfileCache(connectionId, cache.profiles, profileIndex);
    return { profiles: cache.profiles, activeIndex: profileIndex, loaded: true };
  }

  // src/actions.ts
  var MISSING_CONNECTION_MESSAGE = "Open the Nuvio profiles card on a Nuvio Bridge connection page to choose a profile.";
  function profileStateValue(state) {
    const object = {
      loaded: { kind: "boolean", boolean: state.loaded },
      profiles: {
        kind: "list",
        list: state.profiles.map((profile) => ({
          kind: "object",
          object: {
            index: { kind: "number", number: profile.index },
            name: { kind: "text", text: profile.name }
          }
        }))
      },
      activeIndex: state.activeIndex === null ? { kind: "empty" } : { kind: "number", number: state.activeIndex }
    };
    if (state.error) object.error = { kind: "text", text: state.error };
    return { kind: "object", object };
  }
  function inputObject(input) {
    const value = input?.input;
    if (!value || value.kind !== "object" || !value.object || typeof value.object !== "object") return {};
    return value.object;
  }
  function connectionIdFromInput(input) {
    const field = inputObject(input).connectionId;
    if (!field || field.kind !== "text") return null;
    return normalizeConnectionId(field.text);
  }
  function profileIndexFromInput(input) {
    const field = inputObject(input).profileIndex;
    let numeric = NaN;
    if (field?.kind === "number") numeric = field.number;
    else if (field?.kind === "text" && /^\d+$/.test(field.text.trim())) numeric = Number(field.text.trim());
    return Number.isInteger(numeric) ? numeric : null;
  }
  function missingConnectionState() {
    return { profiles: [], activeIndex: null, loaded: false, error: MISSING_CONNECTION_MESSAGE };
  }
  async function listProfiles(_context, input) {
    const connectionId = connectionIdFromInput(input);
    if (connectionId === null) return profileStateValue(missingConnectionState());
    return profileStateValue(await readProfileState(connectionId));
  }
  async function selectProfile(_context, input) {
    const connectionId = connectionIdFromInput(input);
    if (connectionId === null) return profileStateValue(missingConnectionState());
    const profileIndex = profileIndexFromInput(input);
    if (profileIndex === null || profileIndex < MIN_PROFILE_INDEX2 || profileIndex > MAX_PROFILE_INDEX2) {
      return profileStateValue({
        ...await readProfileState(connectionId),
        error: `Choose a Nuvio profile by number from ${MIN_PROFILE_INDEX2} to ${MAX_PROFILE_INDEX2}.`
      });
    }
    return profileStateValue(await chooseProfile(connectionId, profileIndex));
  }
  async function runAction(context, input) {
    const actionId = typeof input?.actionId === "string" ? input.actionId : "";
    if (actionId === LIST_PROFILES_ACTION_ID) return listProfiles(context, input);
    if (actionId === SELECT_PROFILE_ACTION_ID) return selectProfile(context, input);
    if (!actionId) return { kind: "empty" };
    throw unavailable(`Unknown Nuvio Bridge action: ${actionId}.`);
  }

  // src/index.ts
  var LIBRARY_PAGE_SIZE = 500;
  var LIBRARY_MAX_PAGES = 400;
  var PROGRESS_LIMIT = 200;
  var HISTORY_PAGE_SIZE = 500;
  var HISTORY_MAX_PAGES = 200;
  var PAGE_DEADLINE_MARGIN_MS = 2500;
  var FALLBACK_DEADLINE_MS = 25e3;
  var snapshotCache = /* @__PURE__ */ new Map();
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
  async function logSummary(profile, stats) {
    const skipped = stats.skippedNonTmdb + stats.skippedInvalid;
    const parts = [
      `Nuvio Bridge: profile ${JSON.stringify(profile.name)} (#${profile.index}) imported ${stats.movies} movie${stats.movies === 1 ? "" : "s"} and ${stats.series} series${stats.series === 1 ? "" : "s"}`
    ];
    if (skipped > 0) {
      let part = `${skipped} row${skipped === 1 ? "" : "s"} without a usable TMDB/IMDb ID skipped`;
      if (stats.skippedExamples.length > 0) {
        part += ` (e.g. ${stats.skippedExamples.map((ex) => JSON.stringify(ex)).join(", ")})`;
      }
      parts.push(part);
    }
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
  function cacheKey2(context) {
    return normalizeConnectionId(context.connectionId) ?? "__none__";
  }
  async function loadSnapshot(context) {
    const key = cacheKey2(context);
    const inflight = snapshotCache.get(key);
    if (inflight) return inflight;
    const promise = (async () => {
      const config = await readConfig(context);
      const session = new NuvioSession(config);
      const profiles = parseNuvioProfiles(await session.rpc("sync_pull_profiles"));
      const connectionId = normalizeConnectionId(context.connectionId);
      const savedIndex = connectionId === null ? null : await readProfileSelection(connectionId);
      const profile = resolveProfile(profiles, config.profilePreference, savedIndex);
      if (connectionId !== null) await writeProfileCache(connectionId, profiles, profile.index);
      const deadline = deadlineAt(context);
      const library = await fetchLibrary(session, profile.index, deadline);
      const progress = await fetchProgress(session, profile.index);
      const history = config.includeHistory ? await fetchHistory(session, profile.index, deadline) : [];
      const { entries, stats } = buildEntries({ library, progress, history });
      await logSummary(profile, stats);
      return { entries, stats, profile };
    })();
    snapshotCache.set(key, promise);
    void promise.then(
      () => {
        if (snapshotCache.get(key) === promise) snapshotCache.delete(key);
      },
      () => {
        if (snapshotCache.get(key) === promise) snapshotCache.delete(key);
      }
    );
    return promise;
  }
  function filterEntries(entries, tag) {
    return entries.filter((entry) => {
      const ids = entry.ids;
      return typeof ids?.[tag] === "string" && ids[tag] !== "";
    });
  }
  async function pullForTag(context, input, tag) {
    if (isWorkbenchContractCall(context)) {
      return { entries: [], fields: [...TRACKER_FIELDS], datePrecision: "day" };
    }
    if (input === null) {
      const config = await readConfig(context);
      const session = new NuvioSession(config);
      const profiles = parseNuvioProfiles(await session.rpc("sync_pull_profiles"));
      const connectionId = normalizeConnectionId(context.connectionId);
      const savedIndex = connectionId === null ? null : await readProfileSelection(connectionId);
      const profile = resolveProfile(profiles, config.profilePreference, savedIndex);
      if (connectionId !== null) await writeProfileCache(connectionId, profiles, profile.index);
      return { entries: [], fields: [...TRACKER_FIELDS], datePrecision: "day" };
    }
    const snapshot = await loadSnapshot(context);
    return { entries: filterEntries(snapshot.entries, tag), fields: [...TRACKER_FIELDS], datePrecision: "day" };
  }
  async function pull(context, input) {
    return pullForTag(context, input, "tmdbid");
  }
  async function pullImdb(context, input) {
    return pullForTag(context, input, "imdbid");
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
  caye.register(TRACKER_IMDB_PROVIDER_ID, {
    tracker: {
      pull: pullImdb,
      push
    }
  });
  caye.register(TOOLS_PROVIDER_ID, {
    action: {
      run: runAction
    }
  });
})();
//# sourceMappingURL=backend.js.map
