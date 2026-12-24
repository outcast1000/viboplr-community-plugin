// viboplr-community-plugin — Viboplr Community client: what Viboplr listeners
// share with each other (cue sheets, servers, and whatever comes next).
//
// Design notes:
//  - BROWSING IS THE WEBSITE'S, AND SO IS "WHAT I SHARED". community.viboplr.com
//    shows everything shared and, on a member's page, everything they added
//    (with Edit and Unpublish). The plugin has no view of its own: it keeps
//    what only the app can do — publish what's on this computer (right-click,
//    or a song's Community tab), take a shared item into the app (a share
//    link's "Open in Vibo", answered with a notice), the Community tab on
//    Viboplr's own pages, and what runs while you listen. Its switches and
//    the sign-in are its settings panel (Extensions → Viboplr Community).
//  - MODULES COME FROM THE SERVER. GET /v1/modules lists what can be shared and
//    names it (the header line's nouns). INTEGRATIONS adds what only app code
//    can do for a known module (import cue sheets and lyrics). See "Modules".
//  - THE SERVER OWNS ACCOUNTS, THE APP OWNS WHAT IT HOLDS. Sign-in happens in
//    the browser (GitHub, through community.viboplr.com); the plugin only ever
//    holds the server's own revocable `vcom_` token. Cue sheets are written
//    through the host's api.cues (the app's own normalizer). A shared server
//    needs no plugin: the website's Add links straight to the app's own Add
//    Server dialog (viboplr://add-collection).
//  - TWO WAYS TO SIGN IN. The usual one is PKCE over a deep link: the server
//    hands a one-time code back through viboplr://plugin/community/auth
//    (scoped, so only this plugin sees it), useless without the verifier,
//    which never leaves this worker. The other is a device code (RFC 8628):
//    the person confirms a short code on the website in any browser and this
//    worker polls until they have. Nothing comes back from the browser, so it
//    works where the deep link can't arrive — a browser a company proxy runs
//    in isolation, or a system where viboplr:// isn't registered.
//  - PROVENANCE LIVES HERE. A sheet file has no "came from the community"
//    field, so the mapping song → community item (+ the local updatedAt at
//    import) is kept in this plugin's storage. That is what tells an untouched
//    import (not ours to republish) from one the user has changed.
//  - A MIXTAPE IS A SAVED PLAYLIST'S TRACK LIST. Only a playlist the user saved
//    is published (not the queue, not the app's own Liked / Disliked / mixes,
//    not one saved from the community), and only title/artist/album/length —
//    never a track's source (a file path names the publisher's home folder; a
//    plugin URI plays only where that plugin is installed). Saved here, every
//    entry is metadata-only and the host's resolvers find a copy. A saved
//    mixtape remembers where it came from in its playlist `metadata`
//    ({ communityId, communityVersion }), so it is told apart from the user's
//    own and a newer version replaces it.
//  - SHARED SYNCED LYRICS TWO WAYS. The plugin is a lyrics provider like any
//    other (Settings → Providers orders it and switches it off): when the
//    providers above it come back empty, it asks Community — anonymously, the
//    song's names and nothing else — for the most-imported synced lyrics that
//    fit the song's length. And an IMPORT is still a one-off write, for picking
//    a particular sheet on the Community tab: api.lyrics.save, like an edit in
//    the app, so it outranks whatever any provider answers later.
//  - MUSIC LIVES ON VIBOPLR'S OWN PAGES. Cue sheets, synced lyrics and likes
//    about a song, album or artist are a "Community" tab on that page (a
//    `plugin_view` information type).
//  - NOTHING IS ASKED WHILE MUSIC PLAYS unless the user switched it on: the
//    Now Playing item names every song played to the server, so it starts off.
//    Two exceptions, both on by default and both described in the settings
//    panel. SHARED SYNCED LYRICS: the plugin is a lyrics provider, and Now
//    Playing fetches lyrics for what plays, so a song no provider ahead of it
//    has synced lyrics for is looked up on Community — anonymously (names
//    only, no token), at most once a day per song (the host caches misses).
//    It is switched off in Settings → Providers, not here: one switch per
//    decision. And SHARED WAVEFORMS (signed in, "Share waveforms" on
//    by default): the app asks only when it has no waveform of its own for
//    the song, and that ask is also how the copy's format (codec, rate,
//    depth) is counted in the public format stats. It goes as the member, so
//    Community keeps a private record of which songs they hold in what
//    format (Settings says so; Delete my play history removes it).

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------
var SERVER = "https://community.viboplr.com";
// The settings panel (manifest `settingsPanel`): Extensions → Viboplr Community.
var PANEL = "community-settings";
var TIMEOUT_MS = 15000;
// A waveform lookup sits in front of the app computing one, and the app gives
// up on it after about three seconds: answer (or fail) before that.
var WAVEFORM_LOOKUP_TIMEOUT_MS = 2500;
// Of that, at most this long waiting for the session to be read back at
// startup, and never less than this left for the request itself.
var WAVEFORM_RESTORE_WAIT_MS = 1000;
var WAVEFORM_LOOKUP_MIN_MS = 1500;
var AUTH_TTL_MS = 10 * 60 * 1000;
// Device sign-in, when the server doesn't say: RFC 8628's defaults.
var DEVICE_POLL_DEFAULT_SECS = 5;
var DEVICE_TTL_DEFAULT_SECS = 600;
var LINK_PREFIX = "viboplr://plugin/community/";
var USER_AGENT = "Viboplr-Community-Plugin/1.0(+https://github.com/outcast1000/viboplr-community-plugin)";
var MAX_AUTHOR_CHARS = 64;
var FIRST_LOAD_DELAY_MS = 3000;
// The Community tab on each kind of page (information type ids: one per
// entity kind, since a plugin's type ids are unique).
var TAB_TYPES = { track: "community_track", album: "community_album", artist: "community_artist" };

var api = null;
var state = null; // set up in activate() — BUILTIN_MODULES must exist first
var firstLoadTimer = null;

function freshState() {
  return {
    token: null,
    user: null,
    // In-flight sign-in. Through the browser's deep link:
    // { mode: "link", state, verifier, at }. With a device code:
    // { mode: "device", deviceCode, userCode, url, intervalMs, expiresAt, timer }.
    auth: null,
    // What can be shared (GET /v1/modules); BUILTIN_MODULES until it answers.
    modules: BUILTIN_MODULES.slice(),
    // Subjects as the server last described them: by id (for opening one) and
    // a one-minute cache of lookups by name (resolveSubject). The header line
    // and the mini player item share its anonymous entries; the tab
    // always asks again, as the member, and caches that apart.
    subjectsById: {},
    subjectLookups: {},
    // The Community tab's data per page, by tabKey(entity).
    tabs: {},
    // Send the likes made in the app to Community. On by default (owner
    // decision, 2026-10-11): only an explicit switch-off is stored as false.
    syncLikes: true,
    // The same likes on every device: this device's likes, dislikes and "no
    // rating"s kept in step with the member's other devices through their
    // private ratings on Community (PUT /v1/me/ratings + its feed). On by
    // default (owner decision, 2026-12-17): only a switch-off is stored.
    sameLikes: true,
    // Changes made here not yet on Community, saved: { kind, name,
    // artistName, rating, changedAt }. Pulled changes wait until it's empty.
    likesOutbox: [],
    // The ratings feed read up to (saved), and whether this device's whole
    // like store was merged in once (saved; false again after a switch-off).
    likesCursor: 0,
    likesMerged: false,
    // The same saved items on every device (api.saved: Live Radio's favorite
    // stations, …) through the member's private store on Community
    // (PUT /v1/me/saved + its feed). On by default, like the same likes: only
    // a switch-off is stored.
    sameSaved: true,
    // Changes made here not yet on Community, saved: { collection, key,
    // value (null = removed), changedAt (ms) }. Pulled changes wait until
    // it's empty for the items in it.
    savedOutbox: [],
    savedCursor: 0,
    savedMerged: false,
    // Keep a private record of what this computer plays (PUT /v1/me/session),
    // so Vibo Mobile can offer to continue it. On by default, like likes:
    // only an explicit switch-off is stored as false.
    shareSession: true,
    // This installation's id in that record, made once and saved.
    deviceId: null,
    // Ask Community for a waveform the app doesn't have, and share one it
    // computed. On by default: only an explicit switch-off is stored as false.
    shareWaveforms: true,
    // Publish synced lyrics and cue sheets as they land (see Auto-publish).
    // On by default: only an explicit switch-off is stored as false.
    autoPublish: true,
    // Waiting jobs, saved: { key, kind: "lyrics" | "cues", title, artist, … }.
    autoQueue: [],
    // What was last sent per song (autoKey → lyrics text hash or the cue
    // sheet's updatedAt), saved, so nothing is published twice.
    autoSent: {},
    // Not saved: the job running, its timer, the 429 wait, the last outcome.
    autoBusy: false,
    autoTimer: null,
    autoBlockedUntil: 0,
    autoLast: null,
    // Shared cue sheets in Now Playing: "off" | "notify" | "auto".
    cueSuggest: "notify",
    // Songs already checked (song key → when), so each is offered once.
    cueAsked: {},
    // Songs being checked right now (song key → true), so a context change
    // and a track start arriving together ask once. Not saved.
    cueChecking: {},
    // What each "shared cue sheet" toast offers, by song key → { id, title }.
    cueSuggestions: {},
    // activate()'s storage restore, which a handler the app may call before
    // it finishes (the waveform lookup) waits for.
    restored: null,
    // Scrobbling (on/off is the app's Settings → Scrobbling): plays not yet
    // sent, saved across restarts. `scrobble` is the old opt-in switch, read
    // only on a Viboplr that doesn't own scrobbling (hostOwnsScrobbling).
    scrobble: false,
    playQueue: [],
    // A shared history: bring the plays this member's other devices sent into
    // this device's history (GET /v1/me/plays/feed). On by default (owner
    // decision, 2026-12-16): only an explicit switch-off is stored as false.
    pullPlays: true,
    // The feed id read up to, saved; null until this device starts following
    // (it starts at the newest — older plays are the merge button's).
    playsCursor: null,
    // The last "Merge past plays": { at, sent, already, received }, saved.
    historyMerged: null,
    // --- cue sheets ---
    // songKey → { id, version, updatedAt } for sheets imported from the community.
    imports: {},
    // What the latest notices ask, answered by their buttons (askInNotice):
    // `open` a share link's "Import this?" / "Save this?", `replace` "Replace
    // yours?". Each { kind, id, title, artist, by, ... } (see confirmMessage).
    pending: { open: null, replace: null },
    lastPublishedUrl: null,
    // --- mixtapes ---
    // api.playlists.list() rows; null until read.
    playlists: null,
    // --- synced lyrics ---
    // songKey → { id, version, title, artist, by, url } for lyrics imported
    // from the community (the text itself is the app's, via api.lyrics.save).
    lyricsImports: {},
  };
}

// ---------------------------------------------------------------------------
// Pure helpers (exported for tests)
// ---------------------------------------------------------------------------

// The app's entity-key fold (db/likes.rs norm_segment): lowercase, strip
// combining marks. Björk and Bjork are one song, as they are to the app.
function fold(s) {
  return String(s || "").trim().toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "");
}

function songKey(title, artist) {
  return "track:" + fold(artist) + ":" + fold(title);
}

function base64url(bytes) {
  var alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
  var out = "";
  for (var i = 0; i < bytes.length; i += 3) {
    var n = (bytes[i] << 16) | ((bytes[i + 1] || 0) << 8) | (bytes[i + 2] || 0);
    var chars = Math.min(3, bytes.length - i) + 1;
    for (var j = 0; j < chars; j++) out += alphabet[(n >> (18 - 6 * j)) & 63];
  }
  return out;
}

function queryString(params) {
  var parts = [];
  Object.keys(params).forEach(function (k) {
    var v = params[k];
    if (v === undefined || v === null || v === "") return;
    parts.push(encodeURIComponent(k) + "=" + encodeURIComponent(String(v)));
  });
  return parts.join("&");
}

// `viboplr://plugin/community/<path>?<params>` → { path, params }, else null.
function parseLink(url) {
  if (typeof url !== "string" || url.indexOf(LINK_PREFIX) !== 0) return null;
  var rest = url.slice(LINK_PREFIX.length);
  var q = rest.indexOf("?");
  var path = (q === -1 ? rest : rest.slice(0, q)).replace(/\/+$/, "");
  var params = {};
  if (q !== -1) {
    new URLSearchParams(rest.slice(q + 1)).forEach(function (v, k) {
      params[k] = v;
    });
  }
  return { path: path, params: params };
}

// The byline an imported sheet carries: its own author plus who shared it.
function importAuthor(item) {
  var by = item && item.publisher && item.publisher.login ? "@" + item.publisher.login : null;
  var own = item && typeof item.author === "string" && item.author.trim() ? item.author.trim() : null;
  var label = own && by ? own + " · via " + by : own || by || "Viboplr Community";
  return label.slice(0, MAX_AUTHOR_CHARS);
}

// Whether a Community login is the signed-in member's.
function isMe(login) {
  return !!(login && state.user && state.user.login && login === state.user.login);
}

// The publisher an imported cue sheet came from: recorded at import (`by`),
// or — for imports from before that — read back from the author label
// importAuthor wrote ("@login", or "Author · via @login").
function importedFrom(rec, row) {
  if (rec && rec.by) return rec.by;
  var m = /(?:^|· via )@([A-Za-z0-9-]+)$/.exec((row && row.author) || "");
  return m ? m[1] : null;
}

// The author to publish an own sheet under after a round trip through the
// community: importAuthor's " · via @me" (or a bare "@me") comes off again.
function ownAuthor(author) {
  if (typeof author !== "string") return author;
  var me = state.user && state.user.login;
  if (!me) return author;
  if (author === "@" + me) return undefined;
  var suffix = " · via @" + me;
  return author.slice(-suffix.length) === suffix ? author.slice(0, -suffix.length) : author;
}

function plural(n, one, many) {
  return n + " " + (n === 1 ? one : many);
}

function errorText(e) {
  if (!e) return "Unknown error";
  return e.message || String(e);
}

// ---------------------------------------------------------------------------
// Modules
// ---------------------------------------------------------------------------
//
// What the server says can be shared. Here it only names things (the header
// line's "2 cue sheets"); a song's Community tab lists the items of the
// modules it knows, and INTEGRATIONS, keyed by kind, adds their import rows.

// Until the server answers (or when it can't be reached on a first start).
var BUILTIN_MODULES = [
  {
    kind: "cue_sheet",
    slug: "cue-sheets",
    name: "Cue sheets",
    singular: "cue sheet",
    plural: "cue sheets",
    notice: "",
    popularLabel: "Most imported",
    useNoun: ["import", "imports"],
    url: SERVER + "/cue-sheets",
    shareUrl: null,
    area: "music",
  },
  {
    kind: "synced_lyrics",
    slug: "lyrics",
    name: "Synced lyrics",
    singular: "lyric sheet",
    plural: "synced lyrics",
    notice: "",
    popularLabel: "Most imported",
    useNoun: ["import", "imports"],
    url: SERVER + "/lyrics",
    shareUrl: null,
    area: "music",
  },
  {
    kind: "mixtape",
    slug: "mixtapes",
    name: "Mixtapes",
    singular: "mixtape",
    plural: "mixtapes",
    notice: "A mixtape is a track list, not music: songs you can't get anywhere are skipped.",
    popularLabel: "Most played",
    useNoun: ["play", "plays"],
    url: SERVER + "/mixtapes",
    shareUrl: null,
    area: "mixtapes",
  },
  {
    kind: "subsonic_server",
    slug: "servers",
    name: "Subsonic servers",
    singular: "Subsonic server",
    plural: "Subsonic servers",
    notice: "Listings carry their owner's shared login in plain text. Treat them as public.",
    popularLabel: "Most added",
    useNoun: ["add", "adds"],
    url: SERVER + "/servers",
    shareUrl: SERVER + "/servers/new",
    membersOnly: true,
    area: "servers",
  },
];

// A module's plural inside a sentence. Servers that predate `plural` only send
// `name`; lowercasing it is the fallback, not the rule, since it would turn
// "Subsonic servers" into "subsonic servers".
function pluralOf(m) {
  return typeof m.plural === "string" && m.plural ? m.plural : m.name.toLowerCase();
}

// Only modules whose description is usable; anything else is ignored rather
// than breaking the counts.
function validModules(list) {
  if (!Array.isArray(list)) return [];
  return list.filter(function (m) {
    return m && typeof m.kind === "string" && typeof m.name === "string" && typeof m.url === "string";
  });
}

function moduleFor(kind) {
  for (var i = 0; i < state.modules.length; i++) if (state.modules[i].kind === kind) return state.modules[i];
  return null;
}

// The module as the server describes it, else as this build knows it.
function knownModule(kind) {
  var m = moduleFor(kind);
  if (m) return m;
  for (var i = 0; i < BUILTIN_MODULES.length; i++) if (BUILTIN_MODULES[i].kind === kind) return BUILTIN_MODULES[i];
  return null;
}

function uses(m, n) {
  var noun = m && Array.isArray(m.useNoun) ? m.useNoun[n === 1 ? 0 : 1] : n === 1 ? "use" : "uses";
  return n + " " + noun;
}

// Row actions render as small round buttons, which only fit a glyph; the
// label becomes the button's tooltip. An action without one keeps its label.
var ACTION_ICONS = {
  page: "↗",
};

function withIcons(actions) {
  return actions.map(function (a) {
    return ACTION_ICONS[a.id] && !a.icon ? Object.assign({}, a, { icon: ACTION_ICONS[a.id] }) : a;
  });
}

// Something the signed-in user published. There is at most one per song per
// kind: publishing again updates it in place.
function isMine(item) {
  return !!(state.user && item && item.publisher && item.publisher.login === state.user.login);
}

function mineOf(items) {
  return (items || []).filter(isMine)[0] || null;
}

// Your own shared item: nothing to import, it is yours already.
function mineRow(row) {
  row.badge = { label: "Yours", variant: "success" };
  row.actions = ["page"];
  return row;
}

// Any item → a row, from its card alone. An integration may then adjust it.
function cardRow(m, item) {
  var card = item.card || { title: item.title, facts: [] };
  var bits = (card.facts || []).slice();
  if (item.publisher && item.publisher.login) bits.push("@" + item.publisher.login);
  if (item.importCount) bits.push(uses(m, item.importCount));
  var row = { id: item.id, title: card.title || item.title, subtitle: bits.join(" · "), actions: ["page"] };
  var integration = INTEGRATIONS[m.kind];
  return integration && integration.row ? integration.row(item, row) : row;
}

// ---------------------------------------------------------------------------
// Integrations: what app code does for a known module
// ---------------------------------------------------------------------------
//
//   row        (item, row) → row: badges, and which actions this row shows in
//              a song's Community tab ("import" / "update" / "page"; tabItems
//              maps them onto the tab's own actions)

var INTEGRATIONS = {
  cue_sheet: {
    row: function (item, row) {
      row.artistName = item.artistName || null;
      row.albumTitle = item.albumName || null;
      if (isMine(item)) return mineRow(row);
      var imported = state.imports[songKey(item.title, item.artistName)];
      if (imported && imported.id === item.id) {
        if (imported.version < item.version) {
          row.badge = { label: "Update", variant: "accent" };
          row.actions = ["update", "page"];
        } else {
          row.badge = { label: "Imported", variant: "success" };
          row.actions = ["page"];
        }
      } else {
        row.actions = ["import", "page"];
      }
      return row;
    },
  },
  synced_lyrics: {
    row: function (item, row) {
      row.artistName = item.artistName || null;
      row.albumTitle = item.albumName || null;
      if (isMine(item)) return mineRow(row);
      var imported = state.lyricsImports[songKey(item.title, item.artistName)];
      if (imported && imported.id === item.id) {
        if (imported.version < item.version) {
          row.badge = { label: "Update", variant: "accent" };
          row.actions = ["update-lyrics", "page"];
        } else {
          row.badge = { label: "Imported", variant: "success" };
          row.actions = ["page"];
        }
      } else {
        row.actions = ["import-lyrics", "page"];
      }
      return row;
    },
  },
};

// ---------------------------------------------------------------------------
// Host plumbing
// ---------------------------------------------------------------------------

function randomBytes(n) {
  var bytes = new Uint8Array(n);
  crypto.getRandomValues(bytes);
  return bytes;
}

function pkceChallenge(verifier) {
  return crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)).then(function (buf) {
    return base64url(new Uint8Array(buf));
  });
}

function notify(message, options) {
  if (api) api.ui.showNotification(message, options);
}

function fail(what, e) {
  if (!api) return; // deactivated mid-request
  api.log("error", what + ": " + errorText(e));
  notify(what + ": " + errorText(e));
}

// `code` is the server's machine-readable `error`, where it has one (the
// device sign-in answers: authorization_pending, slow_down, expired_token).
function requestError(message, status, code) {
  var e = new Error(message);
  e.status = status;
  e.code = code || null;
  return e;
}

// One request to the server. `auth` adds the bearer token and turns a 401 into
// a signed-out state (the token was revoked or the account suspended).
// `timeoutMs` shortens the usual wait, for a caller someone is waiting on.
function request(method, path, body, auth, timeoutMs) {
  var headers = { Accept: "application/json", "User-Agent": USER_AGENT };
  if (auth) {
    if (!state.token) return Promise.reject(requestError("Sign in with GitHub first.", 401));
    headers.Authorization = "Bearer " + state.token;
  }
  var init = { method: method, headers: headers, timeoutMs: timeoutMs || TIMEOUT_MS };
  if (body !== undefined) {
    headers["Content-Type"] = "application/json";
    init.body = JSON.stringify(body);
  }
  return api.network.fetch(SERVER + path, init).then(function (resp) {
    if (resp.status === 204) return null;
    return resp.text().then(function (text) {
      var data = null;
      try {
        data = text ? JSON.parse(text) : null;
      } catch (e) {
        data = null;
      }
      if (resp.status === 401 && auth) {
        sessionLost();
        throw requestError("Your Viboplr Community sign-in has ended. Sign in again.", 401);
      }
      if (resp.status >= 400) {
        throw requestError((data && data.error) || "Viboplr Community answered HTTP " + resp.status, resp.status, data && data.error);
      }
      // A 3xx here is a redirect the host refused to follow (it leads off
      // community.viboplr.com — a captive portal or a filtering proxy), and a
      // 2xx without JSON is nobody we know. Either way, say what came back.
      if (resp.status >= 300 || data === null) {
        api.log("warn", "Unexpected answer to " + method + " " + path + " (HTTP " + resp.status + "): " + String(text || "").slice(0, 200));
        var where = resp.headers && resp.headers.location ? " to " + resp.headers.location : "";
        throw requestError(
          resp.status >= 300
            ? "the request was redirected" + where + " (HTTP " + resp.status + ") — something on your network may be blocking community.viboplr.com"
            : /^\s*</.test(text || "")
              ? "a web page came back instead of Viboplr Community — a company proxy or filter on your network is intercepting community.viboplr.com"
              : "the server's answer wasn't readable (HTTP " + resp.status + ")",
          resp.status
        );
      }
      return data;
    });
  });
}

function saveSession() {
  return api.storage.set("session", state.token ? { token: state.token, user: state.user } : null);
}

function sessionLost() {
  stopHistoryWatch();
  stopLikesWatch();
  stopSavedWatch();
  state.token = null;
  state.user = null;
  saveSession().catch(function (e) {
    api.log("error", "Couldn't clear the stored session: " + errorText(e));
  });
  render();
  redrawTabs(false);
}

// ---------------------------------------------------------------------------
// Sign-in
// ---------------------------------------------------------------------------

// The usual sign-in: the browser hands a one-time code back over the deep link.
function signIn() {
  if (state.auth && state.auth.mode === "link" && Date.now() - state.auth.at < AUTH_TTL_MS) {
    notify("Finish signing in in your browser, or cancel and start again.");
    return Promise.resolve();
  }
  stopSignIn();
  var verifier = base64url(randomBytes(32));
  var nonce = base64url(randomBytes(16));
  return pkceChallenge(verifier)
    .then(function (challenge) {
      state.auth = { mode: "link", state: nonce, verifier: verifier, at: Date.now() };
      render();
      return api.network.openUrl(
        SERVER + "/auth/github/start?" + queryString({ client: "app", state: nonce, code_challenge: challenge, code_challenge_method: "S256" })
      );
    })
    .catch(function (e) {
      stopSignIn();
      render();
      fail("Couldn't start signing in", e);
    });
}

function finishSignIn(params) {
  var pending = state.auth;
  if (!pending || pending.mode !== "link" || params.state !== pending.state) {
    api.log("warn", "Ignored a sign-in link that doesn't match a sign-in started here");
    return Promise.resolve();
  }
  state.auth = null;
  if (params.error) {
    render();
    notify("Sign-in cancelled.");
    return Promise.resolve();
  }
  if (Date.now() - pending.at > AUTH_TTL_MS || !params.code) {
    render();
    notify("That sign-in took too long. Start again.");
    return Promise.resolve();
  }
  return request("POST", "/auth/exchange", { code: params.code, verifier: pending.verifier, label: "Viboplr app" }).then(completeSignIn, function (e) {
    render();
    fail("Couldn't finish signing in", e);
  });
}

// The other sign-in, for when the deep link can't reach the app: a short code
// confirmed on the website, in any browser on any device.
function signInWithCode() {
  // Already waiting on a code: show the page again (its tab may be closed).
  if (state.auth && state.auth.mode === "device") return openSignInPage();
  // Waiting on the browser's link instead: that one is given up.
  stopSignIn();
  return request("POST", "/auth/device", { label: "Viboplr app" })
    .then(function (d) {
      if (!d || !d.deviceCode || !d.userCode) throw new Error("the server's answer had no sign-in code");
      var interval = Number(d.interval);
      var ttl = Number(d.expiresIn);
      state.auth = {
        mode: "device",
        deviceCode: d.deviceCode,
        userCode: d.userCode,
        url: d.verificationUriComplete || d.verificationUri || SERVER + "/device",
        intervalMs: (isFinite(interval) && interval >= 0 ? interval : DEVICE_POLL_DEFAULT_SECS) * 1000,
        expiresAt: Date.now() + (ttl > 0 ? ttl : DEVICE_TTL_DEFAULT_SECS) * 1000,
        timer: null,
      };
      render();
      schedulePoll(state.auth);
      return openSignInPage();
    })
    .catch(function (e) {
      stopSignIn();
      render();
      fail("Couldn't start signing in", e);
    });
}

// The code is in the settings panel too, so a browser that won't open isn't the end:
// the person can type it at community.viboplr.com/device on any device.
function openSignInPage() {
  if (!state.auth || state.auth.mode !== "device") return Promise.resolve();
  return Promise.resolve(api.network.openUrl(state.auth.url)).catch(function (e) {
    fail("Couldn't open your browser", e);
  });
}

function stopSignIn() {
  if (state.auth && state.auth.timer) clearTimeout(state.auth.timer);
  state.auth = null;
}

function schedulePoll(pending) {
  pending.timer = setTimeout(function () {
    pending.timer = null;
    pollSignIn(pending);
  }, pending.intervalMs);
}

function expireSignIn() {
  stopSignIn();
  render();
  notify("The sign-in code expired. Sign in again for a new one.");
}

// One "has it been confirmed?" Every answer but a token means wait or stop;
// a sign-in cancelled (or restarted) meanwhile drops whatever comes back.
function pollSignIn(pending) {
  if (!api || state.auth !== pending) return Promise.resolve();
  if (Date.now() > pending.expiresAt) {
    expireSignIn();
    return Promise.resolve();
  }
  return request("POST", "/auth/device/token", { deviceCode: pending.deviceCode }).then(
    function (data) {
      if (!api || state.auth !== pending) return;
      state.auth = null;
      return completeSignIn(data);
    },
    function (e) {
      if (!api || state.auth !== pending) return;
      if (e.code === "authorization_pending") return schedulePoll(pending);
      if (e.code === "slow_down") {
        pending.intervalMs += DEVICE_POLL_DEFAULT_SECS * 1000;
        return schedulePoll(pending);
      }
      if (e.code === "expired_token") return expireSignIn();
      // Offline for a moment, or the server restarting: keep asking until the
      // code expires. Anything else (a proxy's page, a refusal) won't improve.
      if (!e.status || e.status >= 500) {
        api.log("warn", "Couldn't check the sign-in, trying again: " + errorText(e));
        return schedulePoll(pending);
      }
      stopSignIn();
      render();
      fail("Couldn't finish signing in", e);
    }
  );
}

function completeSignIn(data) {
  if (!data || !data.token || !data.user) {
    render();
    fail("Couldn't finish signing in", new Error("the server's answer had no session"));
    return Promise.resolve();
  }
  state.token = data.token;
  state.user = data.user;
  return saveSession()
    .then(function () {
      notify("Signed in to Viboplr Community as @" + state.user.login + ".");
      render();
      kickAutoPublish(0);
      startSessionWatch();
      startHistoryWatch();
      startLikesWatch();
      startSavedWatch();
      if (sessionPlayed) sendSessionNow();
      return Promise.all([redrawTabs(true), sendPlaysAndReport()]);
    })
    .catch(function (e) {
      render();
      fail("Couldn't finish signing in", e);
    });
}

function signOut() {
  var revoke = state.token ? request("DELETE", "/v1/tokens/current", undefined, true) : Promise.resolve();
  return revoke
    .catch(function (e) {
      // Signing out locally still happens; the website's account page can
      // revoke the session later.
      api.log("warn", "Couldn't revoke the server session: " + errorText(e));
    })
    .then(function () {
      stopSessionWatch();
      stopHistoryWatch();
      stopLikesWatch();
      stopSavedWatch();
      sessionPublished = false;
      sessionLastSent = null;
      state.token = null;
      state.user = null;
      return saveSession();
    })
    .then(function () {
      notify("Signed out of Viboplr Community.");
      render();
      return redrawTabs(false);
    });
}

// ---------------------------------------------------------------------------
// Loading
// ---------------------------------------------------------------------------

// Ask the server what can be shared; keep the answer for the next start.
function loadModules() {
  return request("GET", "/v1/modules")
    .then(function (data) {
      var mods = validModules(data && data.modules);
      if (!mods.length) return;
      state.modules = mods;
      return api.storage.set("modules", mods);
    })
    .catch(function (e) {
      api.log("warn", "Couldn't load the module list, using the last known one: " + errorText(e));
    });
}

function knownItem(id) {
  var lists = [];
  Object.keys(state.tabs).forEach(function (k) {
    var t = state.tabs[k];
    lists.push(t.cues || [], t.lyrics || []);
  });
  for (var i = 0; i < lists.length; i++) {
    for (var j = 0; j < lists[i].length; j++) if (lists[i][j].id === id) return lists[i][j];
  }
  return null;
}

// An item's page on the website (every item's JSON carries its own `url`).
function pageFor(id) {
  var item = knownItem(id);
  return item ? item.url : SERVER;
}

// ---------------------------------------------------------------------------
// What's shared about a song
// ---------------------------------------------------------------------------
//
// One call (GET /v1/subjects/resolve) says how many of each kind exist for a
// song. It is asked only when someone looks: the track page's header line, or
// the Now Playing item — which is off until the user switches it on, because
// with it on every song played is named to the server.

// "Nothing shared" is an answer too, so the cache holds empties.
var SUBJECT_TTL_MS = 60 * 1000;

function lookupKey(kind, name, artist) {
  return kind + ":" + (kind === "artist" ? "" : fold(artist)) + ":" + fold(name);
}

// What the server knows about one song, album (by its album artist) or artist,
// or null when nothing was ever shared about it (404 — or a server from before
// subjects, which answers 404 to the route itself). Cached briefly and shared,
// in flight too: a page open asks for its header line and its Community tab at
// once.
//
// Anonymous unless `asMember`: the header line and the Now Playing item look
// songs up as they play, and with a token attached the
// server could tie every song played to the signed-in account. Only the
// Community tab — which the user opened, and which shows whether they like it —
// asks as a member. The two are cached apart, since only one carries `liked`.
function resolveSubject(kind, name, artist, fresh, asMember) {
  var member = !!(asMember && state.token);
  var key = (member ? "member|" : "") + lookupKey(kind, name, artist);
  var hit = state.subjectLookups[key];
  if (!fresh && hit && Date.now() - hit.at < SUBJECT_TTL_MS) return hit.promise;
  var q = kind === "track" ? { kind: kind, title: name, artist: artist } : kind === "album" ? { kind: kind, name: name, artist: artist } : { kind: kind, name: name };
  var promise = request("GET", "/v1/subjects/resolve?" + queryString(q), undefined, member)
    .then(function (data) {
      var s = (data && data.subject) || null;
      if (s) state.subjectsById[s.id] = s;
      return s;
    })
    .catch(function (e) {
      if (e && e.status === 404) return null;
      delete state.subjectLookups[key];
      throw e;
    });
  state.subjectLookups[key] = { at: Date.now(), promise: promise };
  return promise;
}

function forgetSubject(kind, name, artist) {
  var key = lookupKey(kind, name, artist);
  delete state.subjectLookups[key];
  delete state.subjectLookups["member|" + key];
}

// { [kind]: n } for one song; {} when nothing is shared.
function songCounts(title, artist) {
  return resolveSubject("track", title, artist).then(function (s) {
    return s ? Object.assign({}, s.counts || {}, s.likes ? { _likes: s.likes } : {}, s.plays ? { _plays: s.plays } : {}) : {};
  });
}

// The counts in the server's module order, named the way the module names
// itself; kinds this build has never heard of are left out.
function countParts(counts) {
  var parts = [];
  var kinds = state.modules.map(function (m) {
    return m.kind;
  });
  Object.keys(counts || {}).forEach(function (k) {
    if (kinds.indexOf(k) < 0 && k.charAt(0) !== "_") kinds.push(k);
  });
  kinds.forEach(function (kind) {
    var n = Number(counts && counts[kind]);
    var m = knownModule(kind);
    if (!m || !(n > 0)) return;
    parts.push({ n: n, noun: n === 1 ? m.singular || m.name : pluralOf(m) });
  });
  return parts;
}

// Now Playing: "Community: 2 cue sheets · 1 lyric sheet", or "" for none.
function countsText(counts) {
  var parts = countParts(counts);
  if (!parts.length) return "";
  return (
    "Community: " +
    parts
      .map(function (p) {
        return p.n + " " + p.noun;
      })
      .join(" · ")
  );
}

// The track page's header line (`title_line`): "♥ 128 · 2 cue sheets · 1 lyric
// sheet on Community", or null for none.
function countsTitleLine(counts) {
  var parts = countParts(counts);
  var likes = Number(counts && counts._likes) || 0;
  var plays = Number(counts && counts._plays) || 0;
  if (!parts.length && !likes && !plays) return null;
  var items = parts.map(function (p) {
    return { value: p.n, label: p.noun };
  });
  if (plays) items.unshift({ value: plays, label: plays === 1 ? "play" : "plays" });
  if (likes) items.unshift({ value: "♥ " + likes, label: "" });
  items[items.length - 1].label += (items[items.length - 1].label ? " " : "") + "on Community";
  return { items: items };
}

function registerSongCounts() {
  if (api.informationTypes && typeof api.informationTypes.onFetch === "function") {
    api.informationTypes.onFetch("community_shared", function (entity) {
      if (!entity || !entity.name) return Promise.resolve({ status: "not_found" });
      return songCounts(entity.name, entity.artistName || null)
        .then(function (counts) {
          var value = countsTitleLine(counts);
          return value ? { status: "ok", value: value } : { status: "not_found" };
        })
        .catch(function (e) {
          api.log("warn", "Couldn't read what's shared for a song: " + errorText(e));
          return { status: "error" };
        });
    });
  }
  if (api.nowPlayingInfo && typeof api.nowPlayingInfo.registerItem === "function") {
    api.nowPlayingInfo.registerItem({ id: "shared", label: "Shared on Community", priority: 200, defaultEnabled: false });
    api.nowPlayingInfo.onFetch("shared", function (track) {
      if (!track || !track.title) return Promise.resolve({ status: "empty" });
      return songCounts(track.title, track.artist_name || null)
        .then(function (counts) {
          var text = countsText(counts);
          return text ? { status: "ok", text: text } : { status: "empty" };
        })
        .catch(function (e) {
          api.log("warn", "Couldn't read what's shared for the playing song: " + errorText(e));
          return { status: "error" };
        });
    });
  }
}

// ---------------------------------------------------------------------------
// Cue sheets
// ---------------------------------------------------------------------------

// Import a community sheet. Asks first when it would replace a local sheet
// that isn't this same item, untouched. A suggested sheet (`opts.suggestion`:
// "toast" for the toast's Import, "auto" for Import automatically) never asks:
// the user didn't pick it on its page, so when the song has a sheet by now it
// is left alone — and the toast path says so. Resolves with what happened:
// "imported", "own" (skipped: the song has a sheet), "confirm" (a notice asks
// whether to replace it) or "failed".
function importItem(id, confirmed, opts) {
  var suggestion = (opts && opts.suggestion) || null;
  return request("GET", "/v1/items/" + encodeURIComponent(id))
    .then(function (data) {
      if (!api) return "failed";
      var item = data.item;
      var key = songKey(item.title, item.artistName);
      return api.cues.get(item.title, item.artistName).then(function (existing) {
        if (!api) return "failed";
        if (existing && suggestion) {
          if (suggestion === "toast") notify("You have your own cue sheet for “" + item.title + "” now — nothing was imported.");
          return "own";
        }
        var rec = state.imports[key];
        var sameImport = rec && existing && rec.id === item.id && rec.updatedAt === existing.updatedAt;
        if (existing && !confirmed && !sameImport) {
          askInNotice({ kind: "replace", id: item.id, title: item.title, artist: item.artistName, by: item.publisher.login });
          return "confirm";
        }
        var meta = { author: importAuthor(item) };
        if (item.albumName) meta.albumName = item.albumName;
        if (item.durationSecs) meta.durationSecs = item.durationSecs;
        return api.cues
          .set(item.title, item.artistName, item.payload, meta)
          .then(function (row) {
            state.imports[key] = { id: item.id, version: item.version, updatedAt: row.updatedAt, by: (item.publisher && item.publisher.login) || null };
            return api ? api.storage.set("imports", state.imports) : null;
          })
          .then(function () {
            if (!api) return "imported";
            countUse(item.id);
            notify("Imported the cue sheet for “" + item.title + "”. It plays in Now Playing.");
            return "imported";
          });
      });
    })
    .catch(function (e) {
      fail("Couldn't import that cue sheet", e);
      return "failed";
    });
}

function countUse(id) {
  request("POST", "/v1/items/" + encodeURIComponent(id) + "/imported").catch(function (e) {
    api.log("warn", "Couldn't count the use: " + errorText(e));
  });
}

function requireSignIn(what) {
  if (state.token) return true;
  notify("Sign in with GitHub to " + what + ".", { action: { label: "Sign in", id: "sign-in" } });
  return false;
}

// The album artist of a song's album, so a compilation track files under
// "Various Artists" — the album the app's own album page asks about — rather
// than under its performer. The playing track carries it; otherwise the
// library copy does. Null when neither knows (the server then uses the
// track's artist, as before).
function albumArtistFor(title, artist, album) {
  if (!album) return Promise.resolve(null);
  var want = songKey(title, artist);
  var now = api.playback && typeof api.playback.getCurrentTrack === "function" ? api.playback.getCurrentTrack() : null;
  if (now && songKey(now.title, now.artist_name) === want && fold(now.album_title) === fold(album)) {
    return Promise.resolve(now.album_artist_name || null);
  }
  if (!api.library || typeof api.library.ftsTracks !== "function") return Promise.resolve(null);
  return api.library
    .ftsTracks(title, { limit: 25 })
    .then(function (rows) {
      var hit = (rows || []).filter(function (t) {
        return songKey(t.title, t.artist_name) === want && fold(t.album_title) === fold(album);
      })[0];
      return (hit && hit.album_artist_name) || null;
    })
    .catch(function (e) {
      api.log("warn", "Couldn't look up the album artist of “" + title + "”: " + errorText(e));
      return null;
    });
}

// The album to publish a song under, and that album's artist: the one the
// sheet names, else the library's — the playing copy if it is this song, else
// the only album the library has the song on. A song on several albums (the
// original and a compilation) gets none rather than a guess. Without an album
// the server files the song under no album, so the artist's page lists none.
function albumFor(title, artist, album) {
  if (album) {
    return albumArtistFor(title, artist, album).then(function (albumArtist) {
      return { album: album, albumArtist: albumArtist };
    });
  }
  var none = { album: null, albumArtist: null };
  var want = songKey(title, artist);
  var now = api.playback && typeof api.playback.getCurrentTrack === "function" ? api.playback.getCurrentTrack() : null;
  if (now && now.album_title && songKey(now.title, now.artist_name) === want) {
    return Promise.resolve({ album: now.album_title, albumArtist: now.album_artist_name || null });
  }
  if (!api.library || typeof api.library.ftsTracks !== "function") return Promise.resolve(none);
  return api.library
    .ftsTracks(title, { limit: 25 })
    .then(function (rows) {
      var hits = (rows || []).filter(function (t) {
        return t.album_title && songKey(t.title, t.artist_name) === want;
      });
      var albums = {};
      hits.forEach(function (t) {
        var k = fold(t.album_title);
        if (!albums[k]) albums[k] = t; // the library's first spelling
      });
      var keys = Object.keys(albums);
      if (keys.length !== 1) return none;
      var hit = albums[keys[0]];
      return { album: hit.album_title, albumArtist: hit.album_artist_name || null };
    })
    .catch(function (e) {
      api.log("warn", "Couldn't look up the album of “" + title + "”: " + errorText(e));
      return none;
    });
}

// How far apart two lengths of a song may be and still be one recording —
// Community's own rule for what counts as the same version of a sheet.
var SAME_CUT_SECS = 3;

// The length of the recording a sheet is timed to. Community requires it: a
// cue sheet's or lyric sheet's timings fit one cut only, and a live take
// needs its own. The sheet's own length when it has one, else the playing
// copy's when it is this song, else the library's — when every copy of the
// song it has (on the album named, if one is) is the same length. Null when
// that can't be told: the song isn't in the library, or is there at
// several lengths and none of them is playing.
function songLength(title, artist, album, own) {
  if (knownDuration(own) != null) return Promise.resolve(own);
  var want = songKey(title, artist);
  var now = api.playback && typeof api.playback.getCurrentTrack === "function" ? api.playback.getCurrentTrack() : null;
  if (now && songKey(now.title, now.artist_name) === want && knownDuration(now.duration_secs) != null) {
    return Promise.resolve(now.duration_secs);
  }
  if (!api.library || typeof api.library.ftsTracks !== "function") return Promise.resolve(null);
  return api.library
    .ftsTracks(title, { limit: 50 })
    .then(function (rows) {
      var hits = (rows || []).filter(function (t) {
        return songKey(t.title, t.artist_name) === want && knownDuration(t.duration_secs) != null;
      });
      if (album) {
        var onAlbum = hits.filter(function (t) {
          return fold(t.album_title) === fold(album);
        });
        if (onAlbum.length) hits = onAlbum;
      }
      if (!hits.length) return null;
      var lengths = hits.map(function (t) {
        return t.duration_secs;
      });
      return Math.max.apply(null, lengths) - Math.min.apply(null, lengths) <= SAME_CUT_SECS ? lengths[0] : null;
    })
    .catch(function (e) {
      api.log("warn", "Couldn't look up the length of “" + title + "”: " + errorText(e));
      return null;
    });
}

// What to say when songLength can't tell.
function noLengthMessage(title) {
  return (
    "Couldn't tell which recording of “" + title + "” this is timed to: it isn't in your library, or it is there at several lengths. " +
    "Play the copy it's timed to, then publish again."
  );
}

// Publish the song's own cue sheet. The core reports instead of toasting, so
// the menu item and the assistant tool share it: it resolves
// { status: "published" | "updated", item } or { status: "no-sheet" |
// "from-community" | "no-length" } (no-length: which recording it's timed to
// can't be told; see songLength), and rejects when it can't try or the server
// says no (signed out, network, a 4xx).
function publishCuesCore(title, artist) {
  if (!state.token) return Promise.reject(requestError("Sign in with GitHub first.", 401));
  return api.cues.get(title, artist).then(function (row) {
    if (!row) return { status: "no-sheet" };
    var rec = state.imports[songKey(row.title, row.artistName)];
    // An import left as it came is someone else's shared sheet already. One
    // the member published themselves (imported back, say, on another
    // computer) is still theirs to publish.
    var untouched = rec && rec.updatedAt === row.updatedAt;
    var mine = untouched && isMe(importedFrom(rec, row));
    if (untouched && !mine) return { status: "from-community", title: row.title };
    return Promise.all([
      albumFor(row.title, row.artistName, row.albumName),
      songLength(row.title, row.artistName, row.albumName, row.durationSecs),
    ])
      .then(function (got) {
        var found = got[0];
        if (got[1] == null) return null;
        return request(
          "POST",
          "/v1/items",
          {
            kind: "cue_sheet",
            title: row.title,
            artistName: row.artistName,
            albumName: found.album || undefined,
            albumArtistName: found.albumArtist || undefined,
            durationSecs: got[1],
            author: mine ? ownAuthor(row.author) : row.author,
            sheet: row.sheet,
          },
          true
        );
      })
      .then(function (data) {
        if (!data) return { status: "no-length", title: row.title };
        state.lastPublishedUrl = data.item.url;
        return { status: data.created ? "published" : "updated", item: data.item, title: row.title };
      });
  });
}

function publishSong(title, artist) {
  if (!requireSignIn("publish")) return Promise.resolve();
  return publishCuesCore(title, artist)
    .then(function (out) {
      if (out.status === "no-sheet") notify("There's no cue sheet for “" + title + "” yet.");
      else if (out.status === "from-community") notify("This sheet came from the community unchanged, so it isn't yours to publish.");
      else if (out.status === "no-length") notify(noLengthMessage(out.title));
      else {
        notify((out.status === "published" ? "Published “" : "Updated “") + out.title + "” on Viboplr Community.", {
          action: { label: "Open page", id: "open-last-published" },
        });
      }
    })
    .catch(function (e) {
      fail("Couldn't publish", e);
    });
}

// A share link (viboplr://plugin/community/open?id=…), the website's "Open in
// Vibo": a notice asks to import a cue sheet or synced lyrics, or to save a
// mixtape, and its button does it. Unanswered, it waits in the notifications
// list. Anything else (a kind this build doesn't know) has nothing to take
// into the app, so its page opens.
function openShared(id) {
  if (!id) return Promise.resolve();
  return request("GET", "/v1/items/" + encodeURIComponent(id), undefined, !!state.token)
    .then(function (data) {
      var item = data.item;
      var by = item.publisher && item.publisher.login;
      if (item.kind === "mixtape") {
        askInNotice({ kind: "save-mixtape", id: item.id, title: item.title, by: by, count: payloadTracks(item).length });
      } else if (item.kind === "cue_sheet" || item.kind === "synced_lyrics") {
        askInNotice({ kind: item.kind === "synced_lyrics" ? "import-lyrics" : "import", id: item.id, title: item.title, artist: item.artistName, by: by });
      } else {
        return api.network.openUrl(item.url);
      }
    })
    .catch(function (e) {
      if (e && e.status === 404) notify("That isn't in the community any more.");
      else if (e && e.status === 401) notify("That link is for signed-in members. Sign in to Viboplr Community, then open it again.");
      else fail("Couldn't open that link", e);
    });
}

// ---------------------------------------------------------------------------
// Synced lyrics
// ---------------------------------------------------------------------------
//
// Importing is a one-off act: the shared LRC becomes the song's lyrics through
// the host's api.lyrics.save — the same write as editing them in the app — and
// from then on the app shows it like any lyrics it has. It only remembers
// which songs it imported (and which version), for the Imported / Update
// badges and for Undo, which hands the song back to the user's provider chain.
//
// The plugin is also one of the providers in that chain (registerLyricsProvider):
// a song nobody above it in Settings → Providers has lyrics for gets the shared
// synced lyrics that fit it best. What it answers carries `_meta.communityId`,
// so a publish can tell them from the user's own and an import of the same
// sheet doesn't ask to replace itself.

var LYRICS_PROVIDER_NAME = "Viboplr Community";
// How far a shared sheet's recorded length may stray from the song's: the
// same cut give or take an encoder's padding, not a radio edit or a live take.
var LYRICS_FIT_MIN_SECS = 3;
var LYRICS_FIT_RATIO = 0.03;
// Each of the provider's two requests. The host gives a provider no deadline
// of its own, and the providers below this one wait while it runs, so a slow
// server must cost seconds, not the plugin's general 15s twice.
var LYRICS_LOOKUP_TIMEOUT_MS = 5000;

function knownDuration(d) {
  return typeof d === "number" && isFinite(d) && d > 0 ? d : null;
}

// Whether a shared sheet was timed to a copy as long as this song. A sheet
// with no recorded length is judged by its last line: one that runs past the
// end was timed to a longer cut.
function lyricsFit(item, duration) {
  if (duration == null) return true;
  var theirs = knownDuration(item.durationSecs);
  if (theirs != null) return Math.abs(theirs - duration) <= Math.max(LYRICS_FIT_MIN_SECS, duration * LYRICS_FIT_RATIO);
  var last = knownDuration(item.lastLineSecs);
  return last == null || last <= duration + LYRICS_FIT_MIN_SECS;
}

// The provider. The server lists a song's sheets most-imported first, so the
// first that fits is the one most people chose. Anonymous on purpose: with a
// token the server could tie every song looked up to the account.
function fetchSharedLyrics(entity) {
  if (!entity || !entity.name) return Promise.resolve({ status: "not_found" });
  var q = { kind: "synced_lyrics", title: entity.name };
  if (entity.artistName) q.artist = entity.artistName;
  var duration = knownDuration(entity.durationSecs);
  // With a length, the server lists the sheets timed to this cut first and
  // the rest under otherVersions. Its "same cut" is tighter than ours (3s,
  // not 3%), so those stay candidates, after the ones it says fit.
  if (duration != null) q.duration = duration;
  return request("GET", "/v1/items?" + queryString(q), undefined, false, LYRICS_LOOKUP_TIMEOUT_MS)
    .then(function (d) {
      var pick = ((d && d.items) || []).concat((d && d.otherVersions) || []).filter(function (item) {
        return item && item.id && lyricsFit(item, duration);
      })[0];
      if (!pick) return { status: "not_found" };
      return fetchItem(pick.id, LYRICS_LOOKUP_TIMEOUT_MS).then(function (item) {
        var lrc = item && item.payload && item.payload.lrc;
        if (typeof lrc !== "string" || !lrc.trim()) return { status: "not_found" };
        return {
          status: "ok",
          value: {
            text: lrc,
            kind: "synced",
            _meta: {
              providerName: LYRICS_PROVIDER_NAME,
              homepageUrl: item.url,
              communityId: item.id,
              by: (item.publisher && item.publisher.login) || null,
            },
          },
        };
      });
    })
    .catch(function (e) {
      if (e && e.status === 404) return { status: "not_found" };
      api.log("warn", "Couldn't look up shared lyrics for " + entity.name + ": " + errorText(e));
      return { status: "error", message: errorText(e) };
    });
}

function registerLyricsProvider() {
  if (!api.informationTypes || typeof api.informationTypes.onFetch !== "function") return;
  api.informationTypes.onFetch("lyrics", fetchSharedLyrics);
}

// The Community sheet these lyrics came from, when this provider answered them.
function communityIdOf(value) {
  return (value && value._meta && value._meta.communityId) || null;
}

function trackEntity(title, artist, album) {
  var e = { kind: "track", name: title };
  if (artist) e.artistName = artist;
  if (album) e.albumTitle = album;
  return e;
}

function canFetchInfo() {
  return !!(api.informationTypes && typeof api.informationTypes.fetch === "function");
}

function canSaveLyrics() {
  return !!(api.lyrics && typeof api.lyrics.save === "function");
}

// The lyrics the app has for a song (its cache first, else its providers), or null.
//
// A cached answer is used at any age: what the app has is what's shown, and what
// a publish should send, so a stale row must not trigger a provider walk. Only a
// song with no usable cached lyrics at all goes to the providers.
function currentLyrics(title, artist) {
  if (!canFetchInfo()) return Promise.resolve(null);
  var entity = trackEntity(title, artist);
  var cached =
    typeof api.informationTypes.getValue === "function"
      ? api.informationTypes.getValue("lyrics", entity).catch(function (e) {
          api.log("warn", "Couldn't read cached lyrics for " + title + ": " + errorText(e));
          return null;
        })
      : Promise.resolve(null);
  return cached
    .then(function (row) {
      if (row && row.status === "ok" && row.value && typeof row.value.text === "string" && row.value.text.trim()) {
        return { status: "ok", value: row.value };
      }
      return api.informationTypes.fetch("lyrics", entity);
    })
    .then(function (out) {
      return out && out.status === "ok" && out.value ? out.value : null;
    })
    .catch(function (e) {
      api.log("warn", "Couldn't read the lyrics for " + title + ": " + errorText(e));
      return null;
    });
}

function lyricsSource(value) {
  if (value && value.local) return "a lyrics file next to the song";
  return value && value._meta && value._meta.providerName ? value._meta.providerName : null;
}

// Import community lyrics. Asks first when the song already has synced lyrics
// that didn't come from this same item — in a notice, or through
// `ask(confirm)` when the caller shows the question itself (the Community tab).
function importLyrics(id, confirmed, ask) {
  if (!canSaveLyrics()) {
    notify("Importing synced lyrics needs Viboplr 1.0.94 or later.");
    return Promise.resolve();
  }
  return fetchItem(id)
    .then(function (item) {
      var key = songKey(item.title, item.artistName);
      var lrc = item.payload && item.payload.lrc;
      if (!lrc) {
        notify("Those lyrics are empty.");
        return;
      }
      var rec = state.lyricsImports[key];
      var ours = rec && rec.id === item.id;
      var check = confirmed || ours ? Promise.resolve(null) : currentLyrics(item.title, item.artistName);
      return check.then(function (existing) {
        if (existing && existing.kind === "synced" && !confirmed && communityIdOf(existing) !== item.id) {
          var question = {
            kind: "replace-lyrics",
            id: item.id,
            title: item.title,
            artist: item.artistName,
            by: item.publisher.login,
            from: lyricsSource(existing),
          };
          if (ask) ask(question);
          else askInNotice(question);
          return;
        }
        return api.lyrics
          .save({ title: item.title, artistName: item.artistName || null, albumTitle: item.albumName || null }, { text: lrc, kind: "synced" })
          .then(function () {
            state.lyricsImports[key] = {
              id: item.id,
              version: item.version,
              title: item.title,
              artist: item.artistName || null,
              by: item.publisher && item.publisher.login,
              url: item.url,
            };
            return api.storage.set("lyricsImports", state.lyricsImports);
          })
          .then(function () {
            countUse(item.id);
            notify("Imported synced lyrics for “" + item.title + "”. They scroll along in Now Playing.");
          });
      });
    })
    .catch(function (e) {
      if (e && e.status === 404) notify("Those lyrics aren't in the community any more.");
      else fail("Couldn't import those lyrics", e);
    });
}

// Undo an import (the song's Community tab): forget it, and ask the user's
// providers for the song again, so whatever the app would have shown comes back.
function removeLyrics(key) {
  var rec = state.lyricsImports[key];
  if (!rec) return Promise.resolve();
  delete state.lyricsImports[key];
  return api.storage
    .set("lyricsImports", state.lyricsImports)
    .then(function () {
      if (!canFetchInfo()) return null;
      return api.informationTypes.fetch("lyrics", trackEntity(rec.title, rec.artist), { force: true });
    })
    .then(function () {
      notify("Undid the import of “" + rec.title + "”. It shows the lyrics your providers find again.");
    })
    .catch(function (e) {
      fail("Couldn't undo that import", e);
    });
}

// Publish the synced lyrics the app has for a song, wherever they came from —
// a lyrics site, a file next to the song, an edit, an earlier import.
// The core reports instead of toasting, so the menu item and the assistant tool
// share it: it resolves { status: "published" | "updated", item } or
// { status: "no-lyrics" | "plain-only" | "no-length" } (no-length: which
// recording they're timed to can't be told; see songLength), and rejects when it can't try or the
// server says no (signed out, lyrics unreadable, network, a 4xx).
function publishLyricsCore(title, artist, album) {
  if (!state.token) return Promise.reject(requestError("Sign in with GitHub first.", 401));
  if (!canFetchInfo()) return Promise.reject(new Error("This version of Viboplr doesn't let plugins read lyrics."));
  return currentLyrics(title, artist).then(function (value) {
    if (!value || typeof value.text !== "string" || !value.text.trim()) return { status: "no-lyrics" };
    if (value.kind !== "synced") return { status: "plain-only" };
    // Lyrics this provider put in place are someone's shared sheet already:
    // publishing them would put a copy of it under this account.
    // Unless the sheet the provider found is the member's own.
    if (communityIdOf(value) && !isMe(value._meta.by)) return { status: "from-community", url: value._meta.homepageUrl || null };
    return sendLyrics(title, artist, album, value.text, null);
  });
}

// POST one song's synced lyrics: the album and the length of the recording
// they're timed to are filled in here (songLength — `ownLength` when the
// caller already knows it). Resolves { status: "published" | "updated", item }
// or { status: "no-length" }; rejects when the server says no.
function sendLyrics(title, artist, album, lrc, ownLength) {
  var body = { kind: "synced_lyrics", title: title, artistName: artist || undefined, lrc: lrc };
  return Promise.all([albumFor(title, artist, album), songLength(title, artist, album, ownLength)])
    .then(function (got) {
      var found = got[0];
      if (got[1] == null) return null;
      if (found.album) body.albumName = found.album;
      if (found.albumArtist) body.albumArtistName = found.albumArtist;
      body.durationSecs = got[1];
      return request("POST", "/v1/items", body, true);
    })
    .then(function (data) {
      if (!data) return { status: "no-length" };
      state.lastPublishedUrl = data.item.url;
      return { status: data.created ? "published" : "updated", item: data.item };
    });
}

function publishLyrics(title, artist, album) {
  if (!requireSignIn("publish")) return Promise.resolve();
  return publishLyricsCore(title, artist, album)
    .then(function (out) {
      if (out.status === "no-lyrics") notify("There are no lyrics for “" + title + "” to publish.");
      else if (out.status === "plain-only") notify("“" + title + "” only has plain lyrics. Only synced lyrics can be shared.");
      else if (out.status === "from-community") notify("The synced lyrics for “" + title + "” came from Viboplr Community already. Edit them in the app first to share your own.");
      else if (out.status === "no-length") notify(noLengthMessage(title));
      else {
        notify((out.status === "published" ? "Published the synced lyrics for “" : "Updated the synced lyrics for “") + title + "”.", {
          action: { label: "Open page", id: "open-last-published" },
        });
      }
    })
    .catch(function (e) {
      fail("Couldn't publish", e);
    });
}

// The spelling the library uses for a song. The app caches lyrics under the
// song's exact title and artist, but an assistant types them from memory
// ("yesterday", no artist), which misses that cache and sends the song back to
// the lyrics providers — possibly publishing a different copy than the one the
// user has. Match loosely (case and accents, as songKey does) and adopt the
// library's own spelling. No artist given and several artists match: ask for one
// rather than guess. Not in the library: use what was given.
function canonicalSong(title, artist, album) {
  var given = { title: title, artist: artist, album: album };
  if (!api.library || typeof api.library.ftsTracks !== "function") return Promise.resolve(given);
  return api.library
    .ftsTracks(title, { limit: 50 })
    .then(function (rows) {
      var hits = (rows || []).filter(function (t) {
        return fold(t.title) === fold(title) && (!artist || fold(t.artist_name) === fold(artist));
      });
      if (!hits.length) return given;
      var artists = {};
      hits.forEach(function (t) {
        artists[fold(t.artist_name)] = true;
      });
      if (Object.keys(artists).length > 1) {
        throw new Error(
          "“" + title + "” is by several artists in Viboplr (" +
            hits.map(function (t) { return t.artist_name; }).filter(function (a, i, all) { return all.indexOf(a) === i; }).join(", ") +
            "). Call again with artistName."
        );
      }
      var hit = hits[0];
      var wantAlbum = album ? hits.filter(function (t) { return fold(t.album_title) === fold(album); })[0] : null;
      return { title: hit.title, artist: hit.artist_name || artist, album: (wantAlbum && wantAlbum.album_title) || album || hit.album_title || null };
    })
    .catch(function (e) {
      if (e && /several artists/.test(e.message)) throw e;
      api.log("warn", "Couldn't look up “" + title + "” in the library: " + errorText(e));
      return given;
    });
}

// The assistant's version: request/response, so the caller learns what happened.
// It publishes only what the app already has for the song — it never takes
// lyrics from the caller — and the "Plugin actions" switch gates it.
function publishLyricsTool(args) {
  var title = args && typeof args.title === "string" ? args.title.trim() : "";
  if (!title) throw new Error("title is required.");
  var artist = args && typeof args.artistName === "string" && args.artistName.trim() ? args.artistName.trim() : null;
  var album = args && typeof args.albumName === "string" && args.albumName.trim() ? args.albumName.trim() : null;
  if (!state.token) {
    throw new Error(
      "Not signed in to Viboplr Community. Ask the user to sign in with GitHub in Extensions → Viboplr Community (or from a song's Community tab); you can't do that for them."
    );
  }
  return canonicalSong(title, artist, album).then(function (song) {
    title = song.title;
    return publishLyricsCore(song.title, song.artist, song.album);
  }).then(function (out) {
    if (out.status === "no-lyrics") throw new Error("Viboplr has no lyrics for “" + title + "”. Nothing was published.");
    if (out.status === "plain-only") throw new Error("“" + title + "” only has plain lyrics in Viboplr; only synced lyrics can be shared. Nothing was published.");
    if (out.status === "no-length") {
      throw new Error(
        "Viboplr Community needs the length of the recording the lyrics for “" + title + "” are timed to, and it can't be told: the song isn't in the library, or is there at several lengths. Nothing was published; ask the user to play the copy the lyrics fit, then call again."
      );
    }
    if (out.status === "from-community") throw new Error("The synced lyrics Viboplr shows for “" + title + "” came from Viboplr Community already" + (out.url ? " (" + out.url + ")" : "") + ". Nothing was published; to share your own, save edited lyrics for the song in Viboplr first.");
    return { status: out.status, id: out.item.id, url: out.item.url };
  });
}

// The assistant's cue sheet publish, like publish_lyrics: it shares only the
// sheet the song already has in Viboplr — never one the caller sends (to
// share one you wrote, save it with cue_sheet first) — and the "Plugin
// actions" switch gates it.
function publishCueSheetTool(args) {
  var title = args && typeof args.title === "string" ? args.title.trim() : "";
  if (!title) throw new Error("title is required.");
  var artist = args && typeof args.artistName === "string" && args.artistName.trim() ? args.artistName.trim() : null;
  if (!state.token) {
    throw new Error(
      "Not signed in to Viboplr Community. Ask the user to sign in with GitHub in Extensions → Viboplr Community (or from a song's Community tab); you can't do that for them."
    );
  }
  return canonicalSong(title, artist, null)
    .then(function (song) {
      title = song.title;
      return publishCuesCore(song.title, song.artist);
    })
    .then(function (out) {
      if (out.status === "no-sheet") throw new Error("Viboplr has no cue sheet for “" + title + "”. Nothing was published; save one with cue_sheet first.");
      if (out.status === "from-community") {
        throw new Error("The cue sheet for “" + title + "” was imported from Viboplr Community and is unchanged, so it isn't the user's to publish. Nothing was published.");
      }
      if (out.status === "no-length") {
        throw new Error(
          "Viboplr Community needs the length of the recording the cue sheet for “" + title + "” is timed to, and it can't be told: the sheet has none, and the song isn't in the library or is there at several lengths and isn't playing. Nothing was published; ask the user to play the copy the sheet fits, then call again."
        );
      }
      return { status: out.status, id: out.item.id, url: out.item.url };
    });
}

// Read-only assistant tools over the shared waveforms and the format stats.
// They read only — sending is the app's own on-play lookup/share, so what is
// shared is always something Viboplr measured, never what a model typed — and
// they ask anonymously, like the header line, so a question about a song isn't
// tied to the signed-in account.

function toolText(args, key) {
  return args && typeof args[key] === "string" && args[key].trim() ? args[key].trim() : null;
}

// Library spelling when the song is there (what Community was told on play),
// else the names as given.
function toolSong(args) {
  var title = toolText(args, "title");
  if (!title) throw new Error("title is required.");
  return canonicalSong(title, toolText(args, "artistName"), null);
}

function getFormatsTool(args) {
  var kind = toolText(args, "kind") || "all";
  if (["all", "track", "album", "artist"].indexOf(kind) < 0) throw new Error("kind must be one of all, track, album, artist.");
  if (kind === "all") {
    return request("GET", "/v1/formats").then(function (stats) {
      return Object.assign({ found: true }, stats);
    });
  }
  var lookup;
  if (kind === "track") {
    lookup = toolSong(args).then(function (song) {
      return resolveSubject("track", song.title, song.artist);
    });
  } else {
    var name = toolText(args, "name");
    if (!name) throw new Error("name is required for kind=" + kind + ".");
    lookup = resolveSubject(kind, name, kind === "album" ? toolText(args, "artistName") : null);
  }
  return lookup.then(function (subject) {
    if (!subject) return { found: false, copies: 0 };
    return request("GET", "/v1/formats?" + queryString({ subject: subject.id })).then(
      function (stats) {
        return Object.assign({ found: true }, stats);
      },
      function (e) {
        // Known as a subject, but no copy of it counted yet.
        if (e && e.status === 404) return { found: false, copies: 0 };
        throw e;
      }
    );
  });
}

// my_likes: the signed-in member's own likes (or dislikes) on Community, read
// back by name — so an installation sees what was rated on another one
// (ratings only go app → Community).
var MY_LIKES_PAGE = 500;
// notInLibrary checks at most this many likes per call (each one a library
// lookup), then hands back a cursor: one call over a large account must stay
// within what an assistant tool call is given.
var MY_LIKES_SCAN_WINDOW = 1000;

// A positive whole number from a tool argument, else the fallback.
function toolCount(args, key, fallback, max) {
  var v = args && typeof args[key] === "number" && isFinite(args[key]) ? Math.floor(args[key]) : NaN;
  if (!(v >= 1)) return fallback;
  return max ? Math.min(v, max) : v;
}

function likeRow(kind, l) {
  var s = (l && l.subject) || {};
  var row = { rating: l.rating === "dislike" ? "dislike" : "like", likedAt: l.likedAt, url: s.url || null };
  if (kind === "track") {
    row.title = s.name;
    row.artistName = s.artistName || null;
    row.albumName = l.albumName || null;
  } else {
    row.name = s.name;
    if (kind === "album") row.artistName = s.artistName || null;
  }
  return row;
}

// Whether the library has a copy, by the app's own name match (accents and
// case folded). Any copy counts: the album isn't passed, so a song filed on a
// compilation still reads as owned. null when it can't be told (an app before
// api.library.findTrack, or a song with no artist).
function ownsSong(row) {
  if (!api.library || typeof api.library.findTrack !== "function" || !row.title || !row.artistName) {
    return Promise.resolve(null);
  }
  return api.library.findTrack({ title: row.title, artist: row.artistName }).then(
    function (copies) {
      return Array.isArray(copies) && copies.length > 0;
    },
    function (e) {
      console.error("community: library lookup failed for " + row.artistName + " – " + row.title + ":", e);
      return null;
    }
  );
}

// A few lookups at a time: a scan can name thousands of songs.
function markOwned(rows) {
  var i = 0;
  function worker() {
    if (i >= rows.length) return Promise.resolve();
    var row = rows[i++];
    return ownsSong(row).then(function (owned) {
      row.inLibrary = owned;
      return worker();
    });
  }
  var workers = [];
  for (var w = 0; w < 8; w++) workers.push(worker());
  return Promise.all(workers).then(function () {
    return rows;
  });
}

function fetchLikesPage(kind, rating, offset, limit) {
  return request("GET", "/v1/me/likes?" + queryString({ kind: kind, rating: rating, offset: offset, limit: limit }), undefined, true);
}

function myLikesTool(args) {
  var kind = toolText(args, "kind") || "track";
  if (["track", "album", "artist"].indexOf(kind) < 0) throw new Error("kind must be one of track, album, artist.");
  var rating = toolText(args, "rating") || "like";
  if (["like", "dislike", "all"].indexOf(rating) < 0) throw new Error("rating must be one of like, dislike, all.");
  var notInLibrary = !!(args && args.notInLibrary === true);
  if (notInLibrary && kind !== "track") throw new Error("notInLibrary works for kind=track only.");
  if (notInLibrary && rating !== "like") throw new Error("notInLibrary works for liked songs only (rating=like).");
  var limit = toolCount(args, "limit", 100, MY_LIKES_PAGE);
  var offset = toolCount(args, "offset", 0);
  var cursor = toolCount(args, "cursor", 0);
  if (!state.token) {
    throw new Error(
      "Not signed in to Viboplr Community. Ask the user to sign in with GitHub in Extensions → Viboplr Community; you can't do that for them."
    );
  }

  if (!notInLibrary) {
    return fetchLikesPage(kind, rating, offset, limit).then(function (page) {
      var rows = (page.likes || []).map(function (l) {
        return likeRow(kind, l);
      });
      var marked = kind === "track" ? markOwned(rows) : Promise.resolve(rows);
      return marked.then(function (likes) {
        return { kind: kind, rating: rating, total: page.total, offset: offset, hasMore: !!page.hasMore, likes: likes };
      });
    });
  }

  // One window of the like list from `cursor` (a position in the newest-first
  // list), then only what the library lacks in it. The next call goes on
  // from `nextCursor`; paging the filtered list by the server's offset would
  // mean nothing.
  var batch = [];
  function scan(at) {
    var want = Math.min(MY_LIKES_PAGE, MY_LIKES_SCAN_WINDOW - batch.length);
    return fetchLikesPage(kind, "like", at, want).then(function (page) {
      var got = page.likes || [];
      got.forEach(function (l) {
        batch.push(likeRow(kind, l));
      });
      var more = !!page.hasMore && got.length > 0;
      if (more && batch.length < MY_LIKES_SCAN_WINDOW) return scan(at + got.length);
      return { total: page.total, more: more };
    });
  }
  return scan(cursor).then(function (scanned) {
    return markOwned(batch).then(function (rows) {
      var missing = rows.filter(function (r) {
        return r.inLibrary === false;
      });
      var unknown = rows.filter(function (r) {
        return r.inLibrary === null;
      }).length;
      var next = scanned.more ? cursor + rows.length : null;
      return {
        kind: kind,
        rating: "like",
        total: scanned.total,
        cursor: cursor,
        checked: rows.length,
        missingCount: missing.length,
        unknownCount: unknown,
        hasMore: next !== null,
        nextCursor: next,
        likes: missing,
      };
    });
  });
}

function hasWaveformTool(args) {
  return toolSong(args).then(function (song) {
    return resolveSubject("track", song.title, song.artist, true).then(function (subject) {
      var rows = (subject && Array.isArray(subject.waveforms) ? subject.waveforms : []).map(function (w) {
        // Who shared it isn't said: the server doesn't tell.
        return { durationSecs: w.durationSecs };
      });
      return { title: song.title, artistName: song.artist, shared: rows.length > 0, waveforms: rows };
    });
  });
}

// ---------------------------------------------------------------------------
// Mixtapes
// ---------------------------------------------------------------------------

// Any track shape we hold (a playlist row, a published track) → what a
// mixtape carries. Metadata only: no path, URI or image, ever.
function mixtapeTracks(tracks) {
  var out = [];
  (tracks || []).forEach(function (t) {
    var title = t && typeof t.title === "string" ? t.title.trim() : "";
    if (!title) return;
    var artist = t.artistName !== undefined ? t.artistName : t.artist_name;
    var album = t.albumName !== undefined ? t.albumName : t.album_title;
    var secs = t.durationSecs !== undefined ? t.durationSecs : t.duration_secs;
    out.push({
      title: title,
      artistName: artist || null,
      albumName: album || null,
      durationSecs: typeof secs === "number" && secs > 0 ? secs : null,
    });
  });
  return out;
}

function hasPlaylistsApi() {
  return !!(api.playlists && typeof api.playlists.list === "function");
}

// Read every time it's needed: playlists change in the app behind our back
// (a saved mixtape deleted, a new playlist made).
function loadPlaylists() {
  if (!hasPlaylistsApi()) {
    state.playlists = [];
    return Promise.resolve();
  }
  return api.playlists
    .list()
    .then(function (rows) {
      state.playlists = rows || [];
    })
    .catch(function (e) {
      // Not fatal: saving then can't tell a newer version from a first save.
      api.log("error", "Couldn't read your playlists: " + errorText(e));
      state.playlists = [];
    });
}

function communityMeta(playlist) {
  var m = playlist && playlist.metadata;
  return m && typeof m.communityId === "string" ? m : null;
}

function savedVersion(playlist) {
  var m = communityMeta(playlist);
  return m && typeof m.communityVersion === "number" ? m.communityVersion : 0;
}

function savedPlaylistFor(id) {
  var rows = state.playlists || [];
  for (var i = 0; i < rows.length; i++) {
    var m = communityMeta(rows[i]);
    if (m && m.communityId === id) return rows[i];
  }
  return null;
}

function fetchItem(id, timeoutMs) {
  return request("GET", "/v1/items/" + encodeURIComponent(id), undefined, false, timeoutMs).then(function (data) {
    return data.item;
  });
}

function payloadTracks(item) {
  return mixtapeTracks(item && item.payload && item.payload.tracks);
}

// Save a community mixtape as a playlist. A newer version replaces the copy
// saved before (the new one is written first, so a failure loses nothing).
function saveMixtape(id) {
  if (!hasPlaylistsApi() || typeof api.playlists.save !== "function") {
    notify("This version of Viboplr can't save playlists from a plugin.");
    return Promise.resolve();
  }
  return Promise.all([fetchItem(id), loadPlaylists()])
    .then(function (vals) {
      var item = vals[0];
      var previous = savedPlaylistFor(item.id);
      if (previous && savedVersion(previous) >= item.version) {
        notify("“" + item.title + "” is already in your Playlists.");
        return;
      }
      var tracks = payloadTracks(item);
      if (!tracks.length) {
        notify("That mixtape has no tracks.");
        return;
      }
      var by = item.publisher && item.publisher.login ? item.publisher.login : null;
      return api.playlists
        .save({
          name: item.title,
          description: (item.payload && item.payload.description) || undefined,
          metadata: { communityId: item.id, communityVersion: item.version, communityBy: by },
          tracks: tracks.map(function (t) {
            return { title: t.title, artistName: t.artistName || undefined, albumName: t.albumName || undefined, durationSecs: t.durationSecs || undefined };
          }),
        })
        .then(function () {
          return previous ? api.playlists.delete(previous.id) : null;
        })
        .then(function () {
          if (!previous) countUse(item.id);
          notify((previous ? "Updated “" : "Saved “") + item.title + "” in your Playlists.");
        });
    })
    .catch(function (e) {
      if (e && e.status === 404) notify("That mixtape isn't in the community any more.");
      else fail("Couldn't save that mixtape", e);
    });
}

function publishMixtape(name, description, tracks) {
  var list = mixtapeTracks(tracks);
  if (!list.length) {
    notify("There's nothing to publish: “" + name + "” has no tracks.");
    return Promise.resolve();
  }
  return request("POST", "/v1/items", { kind: "mixtape", title: name, description: description || undefined, tracks: list }, true).then(function (data) {
    state.lastPublishedUrl = data.item.url;
    notify((data.created ? "Published “" : "Updated “") + name + "” on Viboplr Community.", {
      action: { label: "Open page", id: "open-last-published" },
    });
  });
}

function playlistById(id) {
  var rows = state.playlists || [];
  for (var i = 0; i < rows.length; i++) if (String(rows[i].id) === String(id)) return rows[i];
  return null;
}

// Only a playlist the user saved is published: never the queue, never one of
// the app's own (Liked / Disliked, the mixes it regenerates), and never a
// mixtape saved from the community.
function publishPlaylist(id) {
  if (!requireSignIn("publish")) return Promise.resolve();
  if (!hasPlaylistsApi()) {
    notify("This version of Viboplr doesn't let plugins read playlists.");
    return Promise.resolve();
  }
  return loadPlaylists()
    .then(function () {
      var playlist = playlistById(id);
      if (!playlist) {
        notify("Couldn't find that playlist in your Playlists, so nothing was published.");
        return;
      }
      if (isSpecialPlaylist(playlist)) {
        notify("“" + playlist.name + "” is made by Viboplr, so it can't be published. Save the songs as a playlist of your own to share them.");
        return;
      }
      if (communityMeta(playlist)) {
        notify("This playlist came from the community, so it isn't yours to publish.");
        return;
      }
      return api.playlists.getTracks(Number(id)).then(function (tracks) {
        return publishMixtape(playlist.name, playlist.description, tracks);
      });
    })
    .catch(function (e) {
      fail("Couldn't publish", e);
    });
}

// The app's own playlists: Liked / Disliked (seeded under these names, which
// the app doesn't let anyone edit) and the mixes it regenerates, which all
// carry a `recipe` in their metadata. The host doesn't say which is which, so
// this is how the plugin tells.
var SPECIAL_PLAYLIST_NAMES = ["Liked Tracks", "Disliked Tracks"];

function isSpecialPlaylist(p) {
  var m = p && p.metadata;
  if (m && typeof m.recipe === "string") return true;
  return !m && SPECIAL_PLAYLIST_NAMES.indexOf(p && p.name) !== -1;
}

// ---------------------------------------------------------------------------
// Opening Viboplr's own pages
// ---------------------------------------------------------------------------

// A song, album or artist page in Viboplr, on its Community tab. Something not
// in the library still gets its page, built from the name. Older apps open the
// page without choosing the tab.
function openInApp(kind, name, artistName, albumTitle) {
  if (!name) return;
  var ref = { name: name };
  if (artistName) ref.artistName = artistName;
  if (albumTitle) ref.albumTitle = albumTitle;
  if (typeof api.ui.navigateToEntity === "function") {
    api.ui.navigateToEntity(kind, ref, { tab: TAB_TYPES[kind] });
    return;
  }
  api.ui.requestAction("navigate-to-" + kind, ref);
}

function openSubject(s) {
  if (s) openInApp(s.kind, s.name, s.kind === "artist" ? null : s.artistName);
}

// viboplr://plugin/community/subject?id=… — the website's "Open in Viboplr".
function openSubjectLink(id) {
  if (!id) return Promise.resolve();
  return request("GET", "/v1/subjects/" + encodeURIComponent(id))
    .then(function (data) {
      state.subjectsById[data.subject.id] = data.subject;
      openSubject(data.subject);
    })
    .catch(function (e) {
      if (e && e.status === 404) notify("That isn't on Viboplr Community any more.");
      else fail("Couldn't open that link", e);
    });
}

// ---------------------------------------------------------------------------
// Rows for songs, albums and artists (a page's Community tab lists them)
// ---------------------------------------------------------------------------

var KIND_LABELS = { track: "Song", album: "Album", artist: "Artist" };

// "2 cue sheets · ♥ 12" for a subject.
function subjectFacts(s) {
  var bits = countParts(s.counts).map(function (p) {
    return p.n + " " + p.noun;
  });
  if (s.likes) bits.push("♥ " + s.likes);
  return bits;
}

// The subject's picture as the server matched it (a song's is its album's
// cover, else its artist's photo): the small thumbnail, and only one served
// by Community itself. Without one the row keeps the host's own art for the
// names (artwork: "cached"), else none.
function subjectArt(s) {
  var url = s && s.art && s.art.small;
  return typeof url === "string" && url.indexOf(SERVER + "/art/") === 0 ? url : undefined;
}

function subjectRow(s) {
  var lead = [KIND_LABELS[s.kind] || s.kind];
  if (s.kind !== "artist" && s.artistName) lead.push(s.artistName);
  return {
    id: "subject:" + s.id,
    title: s.name,
    subtitle: lead.concat(subjectFacts(s)).join(" · "),
    artistName: s.kind === "artist" ? s.name : s.artistName || null,
    albumTitle: s.kind === "album" ? s.name : null,
    imageUrl: subjectArt(s),
    action: "open-subject",
  };
}

function rowsNode(items, actions) {
  return {
    type: "track-row-list",
    selectable: true,
    selectionMode: "single",
    openOnClick: true,
    artwork: "cached",
    contextMenu: false,
    actions: withIcons(actions || []),
    items: items,
  };
}

// ---------------------------------------------------------------------------
// The Community tab on song, album and artist pages
// ---------------------------------------------------------------------------
//
// A `plugin_view` information type: the page's tab is drawn from the tree this
// returns, and its buttons reach the ACTIONS below with the page's entity in the
// payload. After an import or a publish the tab is redrawn in place with
// api.informationTypes.setSectionData — no refetch of the whole page.

function tabKey(entity) {
  return entity.kind + ":" + (entity.kind === "artist" ? "" : fold(entity.artistName)) + ":" + fold(entity.name);
}

function entityOf(p) {
  var e = p && p.entity;
  return e && e.kind && e.name ? { kind: e.kind, name: e.name, artistName: e.artistName || null, albumTitle: e.albumTitle || null } : null;
}

// The tab an action came from, loaded if this plugin has never seen it: the
// host draws a tab from its own cache while that is fresh (the manifest `ttl`),
// across restarts and plugin reloads, without asking onFetch — so the tab on
// screen can be one `state.tabs` knows nothing about. Null only for a payload
// that names no entity.
function ensureTab(p) {
  var e = entityOf(p);
  if (!e) return Promise.resolve(null);
  var key = tabKey(e);
  if (state.tabs[key]) return Promise.resolve(state.tabs[key]);
  return loadTabData(e).then(function (data) {
    state.tabs[key] = data;
    return data;
  });
}

// A tab action, run on the tab's state. A failed load is said, not swallowed:
// the button the user pressed would otherwise just do nothing.
function withTab(p, run) {
  return ensureTab(p).then(
    function (t) {
      return t ? run(t) : undefined;
    },
    function (e) {
      fail("Couldn't load the Community tab", e);
    }
  );
}

// Everything the tab shows, fetched together. A subject nobody ever shared
// anything about is null: the tab still shows, inviting the first share.
function loadTabData(entity) {
  return resolveSubject(entity.kind, entity.name, entity.artistName, true, true).then(function (subject) {
    var data = {
      entity: entity,
      subject: subject,
      cues: null,
      lyrics: null,
      children: null,
      localSheet: false,
      confirm: null,
      fetchedAt: Date.now(),
    };
    var loads = [];
    if (entity.kind === "track") {
      loads.push(
        api.cues
          .get(entity.name, entity.artistName)
          .then(function (row) {
            data.localSheet = !!row;
          })
          .catch(function (e) {
            // Only decides whether "Publish my cue sheet" shows.
            api.log("warn", "Couldn't read the cue sheet for " + entity.name + ": " + errorText(e));
            data.localSheet = false;
          })
      );
    }
    if (!subject) return Promise.all(loads).then(function () {
      return data;
    });
    var id = encodeURIComponent(subject.id);
    if (entity.kind === "track") {
      var q = { title: entity.name, artist: entity.artistName };
      if ((subject.counts || {}).cue_sheet) {
        loads.push(
          request("GET", "/v1/items?" + queryString(Object.assign({ kind: "cue_sheet" }, q))).then(function (d) {
            data.cues = d.items;
          })
        );
      }
      if ((subject.counts || {}).synced_lyrics) {
        loads.push(
          request("GET", "/v1/items?" + queryString(Object.assign({ kind: "synced_lyrics" }, q))).then(function (d) {
            data.lyrics = d.items;
          })
        );
      }
    } else {
      loads.push(
        request("GET", "/v1/subjects/" + id + "/children").then(function (d) {
          data.children = d;
          (d.tracks || []).concat(d.albums || []).forEach(function (s) {
            state.subjectsById[s.id] = s;
          });
        })
      );
    }
    return Promise.all(loads).then(function () {
      return data;
    });
  });
}

// The likes, read-only: a song, album or artist is liked with Viboplr's own
// heart, which reaches Community through "Send my likes". A second heart here
// would like it on Community only, and the two would drift apart.
function likeCount(subject) {
  if (!subject) return null;
  var text = "♥ " + (subject.likes || 0) + " on Community" + (subject.liked ? " · you like it" : "");
  return { type: "text", className: "ds-muted", content: text };
}

// A shared item list in the tab: the module's own row (Imported / Update
// badges), with the tab's import actions.
function tabItems(kind, items, localSheet) {
  var m = knownModule(kind);
  var importId = kind === "cue_sheet" ? "tab-import" : "tab-import-lyrics";
  return {
    type: "track-row-list",
    selectable: true,
    selectionMode: "single",
    artwork: "cached",
    contextMenu: false,
    actions: withIcons([
      { id: importId, label: kind === "cue_sheet" && localSheet ? "Use instead of yours" : "Import", icon: "⬇" },
      { id: kind === "cue_sheet" ? "tab-update" : "tab-update-lyrics", label: "Update", icon: "↻" },
      { id: "page", label: "Open page" },
    ]),
    items: items.map(function (item) {
      var row = cardRow(m, item);
      row.actions = row.actions.map(function (a) {
        if (a === "import" || a === "import-lyrics") return importId;
        if (a === "update") return "tab-update";
        if (a === "update-lyrics") return "tab-update-lyrics";
        return a;
      });
      return row;
    }),
  };
}

function childRows(list) {
  return rowsNode(list.map(subjectRow));
}

function tabTree(data) {
  var e = data.entity;
  var s = data.subject;
  var noun = e.kind === "track" ? "song" : e.kind;
  var top = [];
  var like = likeCount(s);
  if (like) top.push(like);
  if (s) top.push({ type: "button", label: "Open the " + noun + "'s page", action: "tab-page", variant: "secondary" });
  if (e.kind === "track" && state.token) {
    // What you shared already is updated in place, so the button says so.
    var sheetShared = !!mineOf(data.cues);
    var lyricsShared = !!mineOf(data.lyrics);
    if (data.localSheet) top.push({ type: "button", label: sheetShared ? "Update my shared cue sheet" : "Publish my cue sheet", action: "tab-publish-sheet", variant: "secondary" });
    top.push({ type: "button", label: lyricsShared ? "Update my shared synced lyrics" : "Publish my synced lyrics", action: "tab-publish-lyrics", variant: "secondary" });
  }
  // Here rather than on the imported row: it works after those lyrics have
  // left the community too, and needs no sign-in.
  if (e.kind === "track" && state.lyricsImports[songKey(e.name, e.artistName)]) {
    top.push({ type: "button", label: "Undo lyrics import", action: "tab-undo-lyrics", variant: "secondary" });
  }
  var children = [];
  // A question the tab asked (replace the song's synced lyrics?) comes first,
  // where the button that raised it was pressed.
  if (data.confirm) {
    children.push(Object.assign({}, confirmNode(data.confirm), { confirmAction: "tab-confirm-replace-lyrics", cancelAction: "tab-cancel-confirm" }));
  }
  if (top.length) children.push({ type: "layout", direction: "horizontal", children: top });
  if (!s) {
    children.push({
      type: "text",
      content:
        "Nothing on Viboplr Community about this " + noun + " yet." +
        (e.kind === "track" ? " Publish your cue sheet or synced lyrics for it and it gets a page others can like." : ""),
    });
    if (!state.token && e.kind === "track") children.push(banner("Sign in with GitHub to share.", "muted", [{ type: "button", label: "Sign in", action: "tab-sign-in", variant: "accent" }]));
    return { type: "layout", direction: "vertical", children: children };
  }
  if (e.kind === "track") {
    if (!state.token) children.push(banner("Sign in with GitHub to share.", "muted", [{ type: "button", label: "Sign in", action: "tab-sign-in", variant: "accent" }]));
    if (data.cues && data.cues.length) children.push({ type: "section", title: "Cue sheets · " + data.cues.length, children: [tabItems("cue_sheet", data.cues, data.localSheet)] });
    if (data.lyrics && data.lyrics.length) children.push({ type: "section", title: "Synced lyrics · " + data.lyrics.length, children: [tabItems("synced_lyrics", data.lyrics)] });
  } else {
    var kids = data.children || {};
    if (e.kind === "album" && kids.tracks && kids.tracks.length) children.push({ type: "section", title: "What's shared per track", children: [childRows(kids.tracks)] });
    if (e.kind === "artist" && kids.albums && kids.albums.length) children.push({ type: "section", title: "Albums", children: [childRows(kids.albums)] });
    if (e.kind === "artist" && kids.tracks && kids.tracks.length) children.push({ type: "section", title: "Songs with something shared", children: [childRows(kids.tracks)] });
  }
  return { type: "layout", direction: "vertical", children: children };
}

// Redraw an open tab: from what we have (`reload` false — a like), or after
// asking the server again (a post, an import).
function refreshTab(entity, reload) {
  var key = tabKey(entity);
  var ready = reload || !state.tabs[key] ? loadTabData(entity) : Promise.resolve(state.tabs[key]);
  return ready
    .then(function (data) {
      state.tabs[key] = data;
      if (api.informationTypes && typeof api.informationTypes.setSectionData === "function") {
        return api.informationTypes.setSectionData(TAB_TYPES[entity.kind], entity, tabTree(data));
      }
    })
    .catch(function (e) {
      api.log("warn", "Couldn't refresh the Community tab: " + errorText(e));
    });
}

// How long the host keeps a tab's tree (the manifest's `ttl` on the three
// community_* types). A tab older than this is redrawn by the host itself, by
// asking onFetch again.
var TAB_TTL_MS = 300 * 1000;

// Signing in or out changes what every tab shows — the publish buttons,
// `liked` itself — but the host
// keeps drawing the tree it cached. So each tab the host may still be showing
// from that cache is redrawn: from what we have after a sign-out (a signed-out
// tree reads nothing member-only), asked again after a sign-in (only the member
// answer carries `liked`). Older ones are dropped; the host asks for them anew.
function redrawTabs(signedIn) {
  var now = Date.now();
  return Promise.all(
    Object.keys(state.tabs).map(function (k) {
      var t = state.tabs[k];
      if (now - t.fetchedAt > TAB_TTL_MS) {
        delete state.tabs[k];
        return null;
      }
      return refreshTab(t.entity, signedIn);
    })
  );
}

function registerTabs() {
  if (!api.informationTypes || typeof api.informationTypes.onFetch !== "function") return;
  Object.keys(TAB_TYPES).forEach(function (kind) {
    api.informationTypes.onFetch(TAB_TYPES[kind], function (entity) {
      if (!entity || !entity.name) return Promise.resolve({ status: "not_found" });
      var e = { kind: kind, name: entity.name, artistName: entity.artistName || null, albumTitle: entity.albumTitle || null };
      return loadTabData(e)
        .then(function (data) {
          state.tabs[tabKey(e)] = data;
          return { status: "ok", value: tabTree(data) };
        })
        .catch(function (err) {
          api.log("warn", "Couldn't load the Community tab: " + errorText(err));
          return { status: "error" };
        });
    });
  });
}

function itemIdOf(p, prefix) {
  var id = rowId(p);
  if (typeof id !== "string") return null;
  return prefix && id.indexOf(prefix) === 0 ? id.slice(prefix.length) : id;
}

var TAB_ACTIONS = {
  "tab-sign-in": function () {
    return signIn();
  },
  "tab-page": function (p) {
    return withTab(p, function (t) {
      return api.network.openUrl(t.subject ? t.subject.url : SERVER);
    });
  },
  "tab-import": function (p) {
    return tabImport(p);
  },
  "tab-update": function (p) {
    return tabImport(p);
  },
  "tab-import-lyrics": function (p) {
    return tabImportLyrics(p);
  },
  "tab-update-lyrics": function (p) {
    return tabImportLyrics(p);
  },
  "tab-confirm-replace-lyrics": function (p) {
    return withTab(p, function (t) {
      t.confirm = null;
      return importLyrics(p && p.id, true).then(function () {
        return refreshTab(t.entity, false);
      });
    });
  },
  "tab-cancel-confirm": function (p) {
    return withTab(p, function (t) {
      t.confirm = null;
      return refreshTab(t.entity, false);
    });
  },
  "tab-publish-sheet": function (p) {
    var e = entityOf(p);
    return e ? publishSong(e.name, e.artistName).then(function () {
      return refreshTab(e, true);
    }) : Promise.resolve();
  },
  "tab-publish-lyrics": function (p) {
    var e = entityOf(p);
    return e ? publishLyrics(e.name, e.artistName, e.albumTitle).then(function () {
      return refreshTab(e, true);
    }) : Promise.resolve();
  },
  "tab-undo-lyrics": function (p) {
    var e = entityOf(p);
    return e ? removeLyrics(songKey(e.name, e.artistName)).then(function () {
      return refreshTab(e, false);
    }) : Promise.resolve();
  },
  "open-subject": function (p) {
    var id = itemIdOf(p, "subject:");
    openSubject(id && state.subjectsById[id]);
  },
};

// A cue sheet from the tab: the button's own label says what happens ("Use
// instead of yours" when the song has a sheet), so it doesn't stop to ask again.
// Reloaded afterwards, so "Publish my cue sheet" follows the sheet now in place.
function tabImport(p) {
  var id = rowId(p);
  if (!id) return Promise.resolve();
  return withTab(p, function (t) {
    return importItem(id, true).then(function () {
      return refreshTab(t.entity, true);
    });
  });
}

// Synced lyrics from the tab. Their button says only "Import", so replacing
// synced lyrics the song already has — which may be the user's own edit, and
// Undo can't bring back — asks first, in the tab itself, where the button was
// pressed.
function tabImportLyrics(p) {
  var id = rowId(p);
  if (!id) return Promise.resolve();
  return withTab(p, function (t) {
    t.confirm = null;
    return importLyrics(id, false, function (c) {
      t.confirm = c;
    }).then(function () {
      return refreshTab(t.entity, false);
    });
  });
}

// ---------------------------------------------------------------------------
// Your likes: the app's likes, sent to Community
// ---------------------------------------------------------------------------
//
// One direction only (owner decision): a like, dislike or un-rate made in the
// app (api.library.onLikeChanged) becomes the same rating here, from the
// moment the switch is on — nothing already rated is sent. Like, dislike and
// no rating mirror the app's three states: PUT /v1/likes with rating "like" /
// "dislike", DELETE for no rating (a dislike is the member's own on
// Community — never counted or shown to others). A rating on something
// nothing was shared about creates its subject on the server. Tags aren't
// Community subjects.

var LIKE_KINDS = { track: true, album: true, artist: true };

function canSyncLikes() {
  return !!(api.library && typeof api.library.onLikeChanged === "function");
}

function ratingOf(v) {
  return v === 1 ? 1 : v === -1 ? -1 : 0;
}

// What a change becomes on Community: { method: "PUT", rating } for a like or
// a dislike, { method: "DELETE" } for no rating, or null (nothing to send — a
// tag, an album without its artist, a repeat).
function likeRequest(change) {
  if (!change || !LIKE_KINDS[change.kind] || !change.name) return null;
  if (change.kind === "album" && !change.artistName) return null;
  var now = ratingOf(change.liked);
  if (now === ratingOf(change.previous)) return null;
  if (now === 1) return { method: "PUT", rating: "like" };
  if (now === -1) return { method: "PUT", rating: "dislike" };
  return { method: "DELETE" };
}

// Likes go out one at a time, in the order they were made, so a quick like
// then un-like can't land the other way round.
var likeChain = Promise.resolve();

// A server from before dislikes ignores `rating` and stores every PUT as a
// like — a dislike would land as a public like. It is recognised by its reply
// (no `rating` field): the like it just made is taken back at once, and until
// the plugin restarts a dislike is sent the old way, as an un-like.
var dislikesUnsupported = false;

function sendRating(method, body) {
  var dislike = body.rating === "dislike";
  if (dislike && dislikesUnsupported) {
    var plain = Object.assign({}, body);
    delete plain.rating;
    return request("DELETE", "/v1/likes", plain, true);
  }
  return request(method, "/v1/likes", body, true).then(function (reply) {
    if (!dislike || (reply && typeof reply === "object" && "rating" in reply)) return reply;
    dislikesUnsupported = true;
    api.log("warn", "Viboplr Community doesn't take dislikes yet; it stored one as a like, which is being taken back. Dislikes are sent as un-likes until Viboplr restarts.");
    var undo = Object.assign({}, body);
    delete undo.rating;
    return request("DELETE", "/v1/likes", undo, true);
  });
}

function onLikeChanged(change) {
  if (state) queueLikeForDevices(change);
  if (!state || !state.syncLikes || !state.token) return;
  var send = likeRequest(change);
  if (!send) return;
  var method = send.method;
  var body = { kind: change.kind, name: change.name, artistName: change.artistName || null };
  if (change.kind === "track") {
    body.albumName = change.albumTitle || null;
    body.albumArtistName = change.albumArtistName || null;
  }
  if (send.rating) body.rating = send.rating;
  var entity = { kind: change.kind, name: change.name, artistName: change.artistName || null, albumTitle: change.albumTitle || null };
  likeChain = likeChain
    .then(function () {
      if (!api || !state.syncLikes || !state.token) return;
      return sendRating(method, body).then(function () {
        forgetSubject(entity.kind, entity.name, entity.artistName);
        // A Community tab showing it would show the old count until its TTL.
        if (state.tabs[tabKey(entity)]) return refreshTab(entity, true);
      });
    })
    .catch(function (e) {
      // Background work the user didn't wait on: the log, not a toast.
      api.log("warn", "Couldn't send a like to Viboplr Community (" + change.kind + " " + JSON.stringify(change.name) + "): " + errorText(e));
    });
  return likeChain;
}

// ---------------------------------------------------------------------------
// The same likes on every device
// ---------------------------------------------------------------------------
//
// Private, and apart from the public likes above: every like, dislike and
// "no rating" this device makes (songs, albums, artists and tags) is kept in
// the member's own ratings on Community (PUT /v1/me/ratings), with the time
// it was made; each device reads the changes the others sent
// (GET /v1/me/ratings/changes, its own left out) and applies them
// (api.library.applyLikes) — the newest change wins on the server and on
// every device. Applying fires no like:changed, so nothing comes back.
//
// The first time (and after the switch was off) the whole like store is sent
// and the whole feed applied: an automatic merge (owner decision,
// 2026-12-17). Changes made here wait in a saved outbox, and pulled changes
// are applied only once it's empty — the app keeps no record of a "no
// rating", so a remote like older than a removal still on its way here would
// otherwise bring the like back.

var LIKES_SYNC_INTERVAL_MS = 5 * 60 * 1000;
var LIKES_SYNC_DEBOUNCE_MS = 3000;
var LIKES_BATCH = 500; // the server's per-request maximum
var LIKES_OUTBOX_MAX = 5000;
var likesTimer = null;
var likesDebounce = null;
var likesRunning = null;
// The last sync, for the settings line: { at, applied } or { at, error }.
var likesLast = null;

function canShareLikes() {
  return !!(api.library && typeof api.library.listLikes === "function" && typeof api.library.applyLikes === "function");
}

function sameLikesOn() {
  return !!(api && state && state.sameLikes && state.token && state.deviceId && canShareLikes());
}

var SHARED_LIKE_KINDS = { track: true, album: true, artist: true, tag: true };

function likeKey(kind, name, artistName) {
  return kind + "\n" + foldName(name) + "\n" + (kind === "track" || kind === "album" ? foldName(artistName) : "");
}

function queueLikeForDevices(change) {
  if (!state.sameLikes || !canShareLikes() || !change || !SHARED_LIKE_KINDS[change.kind] || !change.name) return;
  var rating = ratingOf(change.liked);
  if (rating === ratingOf(change.previous)) return;
  var withArtist = change.kind === "track" || change.kind === "album";
  var entry = { kind: change.kind, name: change.name, artistName: withArtist ? change.artistName || null : null, rating: rating, changedAt: Math.floor(Date.now() / 1000) };
  var k = likeKey(entry.kind, entry.name, entry.artistName);
  // One entry per thing: the latest change is the one that counts.
  state.likesOutbox = state.likesOutbox.filter(function (e) {
    return likeKey(e.kind, e.name, e.artistName) !== k;
  });
  state.likesOutbox.push(entry);
  if (state.likesOutbox.length > LIKES_OUTBOX_MAX) state.likesOutbox.splice(0, state.likesOutbox.length - LIKES_OUTBOX_MAX);
  api.storage.set("likesOutbox", state.likesOutbox).catch(function (e) {
    api.log("error", "Couldn't save the likes waiting for your other devices: " + errorText(e));
  });
  if (likesDebounce) clearTimeout(likesDebounce);
  likesDebounce = setTimeout(function () {
    likesDebounce = null;
    syncLikesNow();
  }, LIKES_SYNC_DEBOUNCE_MS);
}

function putRatings(ratings) {
  var i = 0;
  function next() {
    if (!api || i >= ratings.length) return Promise.resolve();
    var batch = ratings.slice(i, i + LIKES_BATCH);
    return request("PUT", "/v1/me/ratings", { deviceId: state.deviceId, ratings: batch }, true).then(function () {
      i += batch.length;
      return next();
    });
  }
  return next();
}

// Send what waits here; entries made while it was being sent stay.
function flushLikesOutbox() {
  var sending = state.likesOutbox.slice();
  if (!sending.length) return Promise.resolve();
  return putRatings(sending).then(function () {
    if (!api) return;
    state.likesOutbox = state.likesOutbox.filter(function (e) {
      return sending.indexOf(e) < 0;
    });
    return api.storage.set("likesOutbox", state.likesOutbox);
  });
}

// Apply the other devices' changes since the cursor. Resolves with how many
// changed something here.
function pullRatings() {
  var applied = 0;
  function step() {
    var path = "/v1/me/ratings/changes?after=" + state.likesCursor + "&excludeDevice=" + encodeURIComponent(state.deviceId) + "&limit=" + LIKES_BATCH;
    return request("GET", path, undefined, true).then(function (d) {
      if (!api) return;
      var latest = Number(d && d.latest) || 0;
      if (state.likesCursor > latest) {
        state.likesCursor = 0;
        return api.storage.set("likesCursor", 0).then(step);
      }
      var rows = d && Array.isArray(d.ratings) ? d.ratings : [];
      if (!rows.length) return;
      // A thing changed here meanwhile keeps this device's change.
      var waiting = {};
      state.likesOutbox.forEach(function (e) {
        waiting[likeKey(e.kind, e.name, e.artistName)] = true;
      });
      var likes = rows
        .filter(function (r) {
          return r && SHARED_LIKE_KINDS[r.kind] && r.name && !waiting[likeKey(r.kind, r.name, r.artistName)];
        })
        .map(function (r) {
          return { kind: r.kind, name: r.name, artistName: r.artistName || null, liked: ratingOf(r.rating), updatedAt: Math.floor(Number(r.changedAt) || 0) };
        });
      var apply = likes.length ? api.library.applyLikes(likes) : Promise.resolve(0);
      return apply
        .then(function (n) {
          applied += Number(n) || 0;
          state.likesCursor = Number(rows[rows.length - 1].seq) || latest;
          return api.storage.set("likesCursor", state.likesCursor);
        })
        .then(function () {
          if (api && d.hasMore) return step();
        });
    });
  }
  return step().then(function () {
    return applied;
  });
}

// The first time: every like and dislike here goes up (the server keeps the
// newer of each), then the whole feed comes down.
function mergeAllLikes() {
  return api.library.listLikes().then(function (rows) {
    if (!api) return;
    var mine = (Array.isArray(rows) ? rows : [])
      .filter(function (r) {
        return r && SHARED_LIKE_KINDS[r.kind] && r.name && (r.liked === 1 || r.liked === -1) && isFinite(r.updatedAt);
      })
      .map(function (r) {
        var withArtist = r.kind === "track" || r.kind === "album";
        return { kind: r.kind, name: r.name, artistName: withArtist ? r.artistName || null : null, rating: r.liked, changedAt: Math.floor(r.updatedAt) };
      });
    state.likesCursor = 0;
    return putRatings(mine).then(function () {
      api.log("info", "Sent " + plural(mine.length, "like", "likes") + " to keep your devices the same.");
    });
  });
}

function syncLikesNow() {
  if (likesRunning) return likesRunning;
  if (!sameLikesOn()) return Promise.resolve();
  var first = !state.likesMerged;
  likesRunning = Promise.resolve(state.restored)
    .then(function () {
      if (!api) return;
      return (first ? mergeAllLikes() : Promise.resolve())
        .then(flushLikesOutbox)
        .then(pullRatings)
        .then(function (applied) {
          if (!api) return;
          likesLast = { at: Date.now(), applied: applied };
          if (applied) api.log("info", "Applied " + plural(applied, "like", "likes") + " from your other devices.");
          if (first) {
            state.likesMerged = true;
            return api.storage.set("likesMerged", true);
          }
        });
    })
    .catch(function (e) {
      if (!api) return;
      likesLast = { at: Date.now(), error: errorText(e) };
      if (e.status !== 401) api.log("warn", "Couldn't keep your likes the same on your other devices: " + errorText(e));
    })
    .then(function () {
      likesRunning = null;
      render();
    });
  return likesRunning;
}

function startLikesWatch() {
  if (likesTimer || !sameLikesOn()) return;
  likesTimer = setInterval(syncLikesNow, LIKES_SYNC_INTERVAL_MS);
  syncLikesNow();
}

function stopLikesWatch() {
  if (likesTimer) clearInterval(likesTimer);
  likesTimer = null;
  if (likesDebounce) clearTimeout(likesDebounce);
  likesDebounce = null;
}

// Off forgets what waited and asks for a whole merge when it comes back on:
// changes made while off were never recorded.
function setSameLikes(on) {
  state.sameLikes = !!on;
  var saves = [api.storage.set("sameLikes", state.sameLikes)];
  if (!state.sameLikes) {
    stopLikesWatch();
    state.likesOutbox = [];
    state.likesMerged = false;
    saves.push(api.storage.set("likesOutbox", []), api.storage.set("likesMerged", false));
  }
  return Promise.all(saves).then(function () {
    if (state.sameLikes) startLikesWatch();
    render();
  });
}

function sameLikesNodes() {
  if (!canShareLikes()) {
    return [{ type: "text", className: "ds-muted", content: "Keeping your likes the same on every device needs a newer Viboplr." }];
  }
  var nodes = [
    {
      type: "settings-row",
      label: "Same likes on all my devices",
      description:
        "Songs, albums, artists and tags you like or dislike here are liked or disliked on your other devices signed in to this account, and the other way round; No rating clears them everywhere. The newest change wins. The first time, the likes you already have are merged. This copy is private, apart from Send my likes.",
      control: { type: "toggle", label: "", action: "toggle-same-likes", checked: state.sameLikes && !!state.token, disabled: !state.token },
    },
  ];
  if (!state.token) {
    nodes.push({ type: "text", className: "ds-muted", content: "Sign in to keep your likes the same on every device." });
  } else if (state.sameLikes && likesLast && likesLast.error) {
    nodes.push({ type: "text", className: "ds-muted", content: "Couldn't reach Viboplr Community, trying again in a few minutes: " + likesLast.error });
  } else if (state.sameLikes && likesRunning && !state.likesMerged) {
    nodes.push({ type: "text", className: "ds-muted", content: "Merging your likes with your other devices…" });
  }
  return nodes;
}


// ---------------------------------------------------------------------------
// The same saved items on every device
// ---------------------------------------------------------------------------
//
// What plugins save for the member through the host (api.saved: Live Radio's
// favorite stations, and whatever a plugin keeps there later) goes to the
// member's private store on Community (PUT /v1/me/saved), and each device
// applies what the others sent (GET /v1/me/saved/changes, its own left out;
// api.saved.sync.apply). The newest change of an item wins, on the server and
// on every device; a removal travels as value null. This plugin never reads
// into the values. Same machinery as the same likes above: a saved outbox, a
// cursor, and a merge of everything the first time.

var SAVED_SYNC_INTERVAL_MS = 5 * 60 * 1000;
var SAVED_SYNC_DEBOUNCE_MS = 3000;
var SAVED_BATCH = 500; // the server's per-request maximum
var SAVED_OUTBOX_MAX = 5000;
var savedTimer = null;
var savedDebounce = null;
var savedRunning = null;
// The last sync, for the settings line: { at, applied } or { at, error }.
var savedLast = null;

function canShareSaved() {
  return !!(
    api &&
    api.saved &&
    api.saved.sync &&
    typeof api.saved.sync.listAll === "function" &&
    typeof api.saved.sync.apply === "function" &&
    typeof api.saved.sync.onLocalChange === "function"
  );
}

function sameSavedOn() {
  return !!(api && state && state.sameSaved && state.token && state.deviceId && canShareSaved());
}

function savedKey(item) {
  return item.collection + "\n" + item.key;
}

function savedEntry(item) {
  return {
    collection: String(item.collection),
    key: String(item.key),
    value: item.value === undefined ? null : item.value,
    changedAt: Math.floor(Number(item.changedAt) || 0),
  };
}

function onSavedLocalChange(item) {
  if (!state.sameSaved || !item || !item.collection || !item.key) return;
  var entry = savedEntry(item);
  var k = savedKey(entry);
  // One entry per item: the latest change is the one that counts.
  state.savedOutbox = state.savedOutbox.filter(function (e) {
    return savedKey(e) !== k;
  });
  state.savedOutbox.push(entry);
  if (state.savedOutbox.length > SAVED_OUTBOX_MAX) state.savedOutbox.splice(0, state.savedOutbox.length - SAVED_OUTBOX_MAX);
  api.storage.set("savedOutbox", state.savedOutbox).catch(function (e) {
    api.log("error", "Couldn't save the changes waiting for your other devices: " + errorText(e));
  });
  if (savedDebounce) clearTimeout(savedDebounce);
  savedDebounce = setTimeout(function () {
    savedDebounce = null;
    syncSavedNow();
  }, SAVED_SYNC_DEBOUNCE_MS);
}

function putSaved(items) {
  var i = 0;
  var skipped = 0;
  function next() {
    if (!api || i >= items.length) return Promise.resolve(skipped);
    var batch = items.slice(i, i + SAVED_BATCH);
    return request("PUT", "/v1/me/saved", { deviceId: state.deviceId, items: batch }, true).then(function (d) {
      skipped += Number(d && d.skipped) || 0;
      i += batch.length;
      return next();
    });
  }
  return next().then(function (n) {
    // Over the server's limit, or an item it refused: kept on this device only.
    if (n && api) api.log("warn", "Viboplr Community didn't keep " + plural(n, "saved item", "saved items") + " (too many, or not valid); they stay on this device.");
  });
}

function flushSavedOutbox() {
  var sending = state.savedOutbox.slice();
  if (!sending.length) return Promise.resolve();
  return putSaved(sending).then(function () {
    if (!api) return;
    state.savedOutbox = state.savedOutbox.filter(function (e) {
      return sending.indexOf(e) < 0;
    });
    return api.storage.set("savedOutbox", state.savedOutbox);
  });
}

// Apply the other devices' changes since the cursor. Resolves with how many
// changed something here.
function pullSaved() {
  var applied = 0;
  function step() {
    var path = "/v1/me/saved/changes?after=" + state.savedCursor + "&excludeDevice=" + encodeURIComponent(state.deviceId) + "&limit=" + SAVED_BATCH;
    return request("GET", path, undefined, true).then(function (d) {
      if (!api) return;
      var latest = Number(d && d.latest) || 0;
      if (state.savedCursor > latest) {
        state.savedCursor = 0;
        return api.storage.set("savedCursor", 0).then(step);
      }
      var rows = d && Array.isArray(d.items) ? d.items : [];
      if (!rows.length) return;
      // An item changed here meanwhile keeps this device's change.
      var waiting = {};
      state.savedOutbox.forEach(function (e) {
        waiting[savedKey(e)] = true;
      });
      var items = rows
        .filter(function (r) {
          return r && r.collection && r.key && !waiting[savedKey(r)];
        })
        .map(savedEntry);
      var apply = items.length ? api.saved.sync.apply(items) : Promise.resolve(0);
      return apply
        .then(function (n) {
          applied += Number(n) || 0;
          state.savedCursor = Number(rows[rows.length - 1].seq) || latest;
          return api.storage.set("savedCursor", state.savedCursor);
        })
        .then(function () {
          if (api && d.hasMore) return step();
        });
    });
  }
  return step().then(function () {
    return applied;
  });
}

// The first time: everything saved here goes up (the server keeps the newer
// of each), then the whole feed comes down.
function mergeAllSaved() {
  return api.saved.sync.listAll().then(function (rows) {
    if (!api) return;
    var mine = (Array.isArray(rows) ? rows : [])
      .filter(function (r) {
        return r && r.collection && r.key && isFinite(r.changedAt);
      })
      .map(savedEntry);
    state.savedCursor = 0;
    return putSaved(mine);
  });
}

function syncSavedNow() {
  if (savedRunning) return savedRunning;
  if (!sameSavedOn()) return Promise.resolve();
  var first = !state.savedMerged;
  savedRunning = Promise.resolve(state.restored)
    .then(function () {
      if (!api) return;
      return (first ? mergeAllSaved() : Promise.resolve())
        .then(flushSavedOutbox)
        .then(pullSaved)
        .then(function (applied) {
          if (!api) return;
          savedLast = { at: Date.now(), applied: applied };
          if (applied) api.log("info", "Applied " + plural(applied, "saved item", "saved items") + " from your other devices.");
          if (first) {
            state.savedMerged = true;
            return api.storage.set("savedMerged", true);
          }
        });
    })
    .catch(function (e) {
      if (!api) return;
      savedLast = { at: Date.now(), error: errorText(e) };
      if (e.status !== 401) api.log("warn", "Couldn't keep your saved items the same on your other devices: " + errorText(e));
    })
    .then(function () {
      savedRunning = null;
      render();
    });
  return savedRunning;
}

function startSavedWatch() {
  if (savedTimer || !sameSavedOn()) return;
  savedTimer = setInterval(syncSavedNow, SAVED_SYNC_INTERVAL_MS);
  syncSavedNow();
}

function stopSavedWatch() {
  if (savedTimer) clearInterval(savedTimer);
  savedTimer = null;
  if (savedDebounce) clearTimeout(savedDebounce);
  savedDebounce = null;
}

// Off forgets what waited and asks for a whole merge when it comes back on:
// changes made while off were never recorded.
function setSameSaved(on) {
  state.sameSaved = !!on;
  var saves = [api.storage.set("sameSaved", state.sameSaved)];
  if (!state.sameSaved) {
    stopSavedWatch();
    state.savedOutbox = [];
    state.savedMerged = false;
    saves.push(api.storage.set("savedOutbox", []), api.storage.set("savedMerged", false));
  }
  return Promise.all(saves).then(function () {
    if (state.sameSaved) startSavedWatch();
    render();
  });
}

function sameSavedNodes() {
  if (!canShareSaved()) return [];
  var nodes = [
    {
      type: "settings-row",
      label: "Same saved items on all my devices",
      description:
        "What your plugins save for you, such as your favorite radio stations, is the same on your other devices signed in to this account. The newest change wins, and removing something removes it everywhere. The first time, what you already have is merged. Private: nobody else can read it.",
      control: { type: "toggle", label: "", action: "toggle-same-saved", checked: state.sameSaved && !!state.token, disabled: !state.token },
    },
  ];
  if (!state.token) {
    nodes.push({ type: "text", className: "ds-muted", content: "Sign in to keep your saved items the same on every device." });
  } else if (state.sameSaved && savedLast && savedLast.error) {
    nodes.push({ type: "text", className: "ds-muted", content: "Couldn't reach Viboplr Community, trying again in a few minutes: " + savedLast.error });
  } else if (state.sameSaved && savedRunning && !state.savedMerged) {
    nodes.push({ type: "text", className: "ds-muted", content: "Merging your saved items with your other devices…" });
  }
  return nodes;
}

// ---------------------------------------------------------------------------
// Your plays: a scrobbler, like Last.fm's
// ---------------------------------------------------------------------------
//
// Every song the app counts as played (its scrobble threshold: half the song
// or four minutes, never under 30 seconds) and hands to this plugin is sent
// to POST /v1/plays. Whether it hands them over is Viboplr's Settings →
// Scrobbling, the only on/off: the manifest's `scrobbler.defaultEnabled:
// false` starts this scrobbler off there until the user turns it on. Community
// shows only totals — a song's plays and listeners, the charts; a member's own
// list is theirs alone. Plays wait in a queue saved to plugin storage until
// they're sent, so a play made offline (or signed out, or while the server is
// down) goes later, at its own time. Each play's outcome goes back to the app
// as a scrobble report — the handler's return value, and `reportScrobble`
// when a queued batch is sent later — which is the status line under the row.

var PLAY_BATCH = 50; // the server's per-request maximum
var PLAY_QUEUE_MAX = 2000; // past this, the oldest wait in vain
var PLAY_MAX_AGE_SECS = 14 * 24 * 60 * 60; // the server refuses older plays
var PLAY_RETRY_MS = 5 * 60 * 1000;
var playRetryTimer = null;
var playSending = null;
// Why the last send didn't land (null when it did), and a batch the server
// refused outright, reported once.
var playError = null;
var playRefused = 0;
var playExpired = 0;

function canScrobble() {
  return !!(api.playback && typeof api.playback.onTrackScrobbled === "function");
}

// A Viboplr that owns scrobbling (Settings → Scrobbling is the on/off, and it
// honours `scrobbler.defaultEnabled: false`) has reportScrobble. An older one
// would hand every play over by default, so there the plugin keeps its own
// opt-in switch, as before 1.4.0 — sending plays must never start unasked.
function hostOwnsScrobbling() {
  return !!(api.playback && typeof api.playback.reportScrobble === "function");
}

function scrobblingOn() {
  return hostOwnsScrobbling() || state.scrobble;
}

// What happened to the plays, as the app's Settings → Scrobbling shows it.
function playReport() {
  var waiting = state.playQueue.length;
  if (playRefused) {
    var refused = playRefused;
    playRefused = 0;
    return { status: "failed", message: "Viboplr Community refused " + plural(refused, "play", "plays"), pending: waiting };
  }
  if (playExpired) {
    var expired = playExpired;
    playExpired = 0;
    return { status: "failed", message: plural(expired, "play was", "plays were") + " over two weeks old, too old to send", pending: waiting };
  }
  if (!waiting) return { status: "sent", pending: 0 };
  if (!state.token) return { status: "queued", pending: waiting, message: "Sign in to Viboplr Community to send" };
  if (playError) return { status: "queued", pending: waiting, message: "Couldn't reach Viboplr Community, trying again soon: " + playError };
  return { status: "queued", pending: waiting };
}

// A send the handler isn't waiting for (a retry, a restart, signing in):
// tell the app how it went. Only when there was something to send.
function sendPlaysAndReport() {
  if (!state.playQueue.length) return sendPlays();
  return Promise.resolve(sendPlays()).then(function () {
    if (api && api.playback && typeof api.playback.reportScrobble === "function") {
      api.playback.reportScrobble(playReport());
    }
  });
}

function onTrackScrobbled(track) {
  if (!state || !track || !scrobblingOn()) return;
  if (!track.title || !track.artist_name) return { status: "skipped", message: "Viboplr Community needs an artist and a title" };
  state.playQueue.push({
    title: track.title,
    artistName: track.artist_name,
    albumName: track.album_title || null,
    albumArtistName: track.album_artist_name || null,
    playedAt: playStartedAt(track),
  });
  if (state.playQueue.length > PLAY_QUEUE_MAX) state.playQueue.splice(0, state.playQueue.length - PLAY_QUEUE_MAX);
  return savePlayQueue().then(sendPlays).then(playReport);
}

// When the play started (unix seconds). A host that hands a play over later
// than it counted (Vibo Mobile, whose plays wait while the app sleeps) says
// so in `played_at`; otherwise the event comes at the threshold, mid-song,
// and the position says how far in.
function playStartedAt(track) {
  var at = Number(track && track.played_at);
  if (isFinite(at) && at > 0) return Math.floor(at);
  var nowSecs = Math.floor(Date.now() / 1000);
  var pos = typeof api.playback.getPosition === "function" ? Number(api.playback.getPosition()) : 0;
  return nowSecs - (isFinite(pos) && pos > 0 ? Math.floor(pos) : 0);
}

// Every change to what's waiting comes through here, and the settings panel
// says how many plays wait, so it is redrawn too.
function savePlayQueue() {
  render();
  return api.storage.set("playQueue", state.playQueue).catch(function (e) {
    api.log("error", "Couldn't save the plays waiting to be sent: " + errorText(e));
  });
}

function retryPlaysLater() {
  if (playRetryTimer) return;
  playRetryTimer = setTimeout(function () {
    playRetryTimer = null;
    if (api) sendPlaysAndReport();
  }, PLAY_RETRY_MS);
}

// Send what's queued, a batch at a time; one send at a time. A batch the
// server took (or refused as malformed) leaves the queue; one that couldn't be
// sent stays, and is tried again in a few minutes or with the next play.
function sendPlays() {
  if (playSending) return playSending;
  // Not before this device's id is restored: a play sent without it would
  // come back to this device as another's (the shared history's feed).
  // activate() sends what waits once it is.
  if (!scrobblingOn() || !state.token || !state.deviceId || !state.playQueue.length) return Promise.resolve();
  var oldest = Math.floor(Date.now() / 1000) - PLAY_MAX_AGE_SECS;
  var fresh = state.playQueue.filter(function (p) {
    return p.playedAt >= oldest;
  });
  if (fresh.length !== state.playQueue.length) {
    api.log("info", "Dropped " + (state.playQueue.length - fresh.length) + " plays older than two weeks: Viboplr Community no longer takes them.");
    playExpired += state.playQueue.length - fresh.length;
    state.playQueue = fresh;
  }
  var batch = state.playQueue.slice(0, PLAY_BATCH);
  if (!batch.length) return savePlayQueue();
  playSending = request("POST", "/v1/plays", { deviceId: state.deviceId, plays: batch }, true)
    .then(
      function () {
        playError = null;
        return true;
      },
      function (e) {
        // 400: nothing in it will ever be taken. Anything else is worth a retry.
        if (e.status === 400) {
          api.log("warn", "Viboplr Community refused " + batch.length + " plays, dropping them: " + errorText(e));
          playError = null;
          playRefused += batch.length;
          return true;
        }
        // 401 signed us out; the report says to sign in instead.
        playError = e.status === 401 ? null : errorText(e);
        if (e.status !== 401) api.log("warn", "Couldn't send plays to Viboplr Community, trying again later: " + errorText(e));
        retryPlaysLater();
        return false;
      }
    )
    .then(function (done) {
      playSending = null;
      if (!done || !api) return;
      state.playQueue = state.playQueue.slice(batch.length);
      return savePlayQueue().then(function () {
        if (state.playQueue.length) return sendPlays();
      });
    });
  return playSending;
}

// The old switch, for a Viboplr that doesn't own scrobbling yet. Off drops
// what was still waiting, and a pending retry.
function setScrobble(on) {
  state.scrobble = !!on;
  if (!state.scrobble) {
    state.playQueue = [];
    if (playRetryTimer) clearTimeout(playRetryTimer);
    playRetryTimer = null;
  }
  return Promise.all([api.storage.set("scrobble", state.scrobble), savePlayQueue()]).then(function () {
    render();
  });
}

// On a Viboplr that owns scrobbling there is no switch here: its Settings →
// Scrobbling turns this on and off, and shows what happened to the last play.
function scrobbleNodes() {
  if (!canScrobble()) {
    return [{ type: "text", className: "ds-muted", content: "Sending your plays needs a newer Viboplr." }];
  }
  var owned = hostOwnsScrobbling();
  var waiting = state.playQueue.length;
  var row = {
    type: "settings-row",
    label: "Send my plays to Community",
    description:
      "Like a Last.fm scrobbler: each song you play past halfway (or four minutes) is sent to Viboplr Community. Your list of plays is only yours to see; Community shows only totals, like how often a song was played and by how many people. " +
      (owned ? "Turn it on or off in Viboplr's Settings → Scrobbling, which also shows how the last play went. " : "") +
      "Songs you already played aren't sent.",
  };
  if (!owned) {
    row.control = { type: "toggle", label: "", action: "toggle-scrobble", checked: state.scrobble && !!state.token, disabled: !state.token };
  }
  var nodes = [row];
  if (!owned && !state.scrobble) {
    if (!state.token) nodes.push({ type: "text", className: "ds-muted", content: "Sign in to send your plays." });
    return nodes;
  }
  if (!state.token) {
    nodes.push({
      type: "text",
      className: "ds-muted",
      content: "Sign in to send your plays." + (waiting ? " " + plural(waiting, "play", "plays") + " waiting to be sent." : ""),
    });
    return nodes;
  }
  nodes.push({
    type: "layout",
    direction: "horizontal",
    children: [
      { type: "text", className: "ds-muted", content: waiting ? plural(waiting, "play", "plays") + " waiting to be sent." : "All your plays are sent." },
      { type: "button", label: "See your plays", action: "open-my-plays", variant: "secondary" },
    ],
  });
  return nodes;
}

function setSyncLikes(on) {
  state.syncLikes = !!on;
  return api.storage.set("syncLikes", state.syncLikes).then(function () {
    render();
  });
}

function likeSyncNodes() {
  if (!canSyncLikes()) {
    return [{ type: "text", className: "ds-muted", content: "Sending your likes needs a newer Viboplr." }];
  }
  var row = {
    type: "settings-row",
    label: "Send my likes to Community",
    description:
      "From now on, a song, album or artist you like or dislike in Viboplr is rated the same on Viboplr Community, and No rating clears it there. Likes there are public; dislikes are yours alone, never shown to anyone else. Ratings you already have aren't sent.",
    control: { type: "toggle", label: "", action: "toggle-sync-likes", checked: state.syncLikes && !!state.token, disabled: !state.token },
  };
  var nodes = [row];
  if (!state.token) nodes.push({ type: "text", className: "ds-muted", content: "Sign in to send your likes." });
  return nodes;
}

// ---------------------------------------------------------------------------
// Continue on another device: the listening session
// ---------------------------------------------------------------------------
//
// A private record of what this computer is playing — the playing song, up to
// 30 entries each side of it, where it sits in the queue, playing or paused
// and where — so Vibo Mobile can offer "Continue from Mac". One per member on
// the server, the newest write wins (PUT /v1/me/session); nobody else reads it.
//
// Sent when the queue changes (another song starts, or the queue is edited;
// debounced, so a run of edits is one send) and on pause, which carries the
// exact position — plus once on resume, so a record never says "paused at
// 2:13" while this computer plays on. No heartbeat: a song started from the
// record's position is at most one song out. Nothing is sent until this run
// has actually played something: the queue restored at launch is not
// listening, and publishing it would replace what the phone left to continue.
// A server track (subsonic:// or jellyfin://) carries its server's address
// and item id, so the phone plays that same item on the same server; anything
// else is matched there by name. Only title, artist, album, length and kind
// are sent otherwise — never a file path or a plugin's URI.

var SESSION_AROUND = 30; // entries each side of the playing one (the server's cap)
var SESSION_DEBOUNCE_MS = 3000;
var SESSION_POLL_MS = 2000; // checking for a pause: a local read, no request
var sessionTimer = null;
var sessionPoll = null;
var sessionChain = Promise.resolve();
// Whether this run has played anything (onTrackStarted), whether it was
// playing at the last check, and the last record sent (to skip repeats).
var sessionPlayed = false;
var sessionWasPlaying = false;
var sessionLastSent = null;
var sessionPublished = false;

function canShareSession() {
  return !!(api.playback && typeof api.playback.getQueue === "function" && typeof api.playback.onQueueChanged === "function" && typeof api.playback.isPlaying === "function");
}

function sessionOn() {
  return !!(api && state && state.shareSession && state.token && canShareSession());
}

function newDeviceId() {
  return base64url(randomBytes(12));
}

// What the record calls this computer.
function deviceName() {
  var ua = typeof navigator !== "undefined" && navigator && navigator.userAgent ? String(navigator.userAgent) : "";
  if (/Macintosh|Mac OS X/.test(ua)) return "Vibo on Mac";
  if (/Windows/.test(ua)) return "Vibo on Windows";
  if (/Linux/.test(ua)) return "Vibo on Linux";
  return "Vibo desktop";
}

// A server track's path: subsonic://host[:port][/path]/<id> (the app's
// PATH_EXPR). The scheme isn't kept there, which is why the server compares
// addresses without one.
function serverRef(path) {
  var m = /^(subsonic|jellyfin):\/\/(.+)\/([^\/]+)$/.exec(String(path || ""));
  return m ? { kind: m[1], address: m[2], itemId: m[3] } : null;
}

function sessionEntry(t, servers) {
  var title = t.title || (t.path ? String(t.path).split(/[\/\\]/).pop() : "") || "Untitled";
  var entry = {
    title: title,
    artistName: t.artist_name || null,
    albumName: t.album_title || null,
    albumArtistName: t.album_artist_name || null,
    durationSecs: typeof t.duration_secs === "number" && t.duration_secs > 0 ? t.duration_secs : null,
  };
  if (t.media_type === "video" || t.media_type === "audio") entry.mediaType = t.media_type;
  var ref = serverRef(t.path);
  if (ref) {
    var key = ref.kind + "|" + ref.address.toLowerCase();
    var server = servers.byKey[key];
    if (!server) {
      server = { ref: "s" + (servers.list.length + 1), kind: ref.kind, address: ref.address };
      servers.byKey[key] = server;
      servers.list.push(server);
    }
    entry.server = { ref: server.ref, itemId: ref.itemId };
  }
  return entry;
}

// The record for the queue as it stands, or null when nothing is playing.
function buildSession(q, playing, position) {
  var tracks = q && Array.isArray(q.tracks) ? q.tracks : [];
  var index = q && typeof q.index === "number" ? q.index : -1;
  if (!tracks.length || index < 0 || index >= tracks.length) return null;
  var start = Math.max(0, index - SESSION_AROUND);
  var end = Math.min(tracks.length, index + SESSION_AROUND + 1);
  var servers = { list: [], byKey: {} };
  var entries = tracks.slice(start, end).map(function (t) {
    return sessionEntry(t, servers);
  });
  var pos = Number(position);
  return {
    deviceId: state.deviceId,
    deviceName: deviceName(),
    state: playing ? "playing" : "paused",
    positionSecs: isFinite(pos) && pos > 0 ? Math.min(pos, 86400) : 0,
    index: index - start,
    queueIndex: index,
    queueLength: tracks.length,
    servers: servers.list,
    entries: entries,
  };
}

// What makes two records the same send: a playing one's position moves on
// by itself, so it isn't part of it.
function sessionSignature(body) {
  var copy = Object.assign({}, body);
  if (copy.state === "playing") delete copy.positionSecs;
  return JSON.stringify(copy);
}

function sendSessionNow() {
  if (sessionTimer) clearTimeout(sessionTimer);
  sessionTimer = null;
  sessionChain = sessionChain
    .then(function () {
      if (!sessionOn() || !sessionPlayed) return;
      var playing = api.playback.isPlaying();
      var body = buildSession(api.playback.getQueue(), playing, api.playback.getPosition());
      if (!body) return forgetSession();
      var sig = sessionSignature(body);
      if (sig === sessionLastSent) return;
      return request("PUT", "/v1/me/session", body, true).then(function () {
        sessionLastSent = sig;
        sessionPublished = true;
      });
    })
    .catch(function (e) {
      // Background work nobody waits on: the log, not a toast.
      api && api.log("warn", "Couldn't update your listening session on Viboplr Community: " + errorText(e));
    });
  return sessionChain;
}

function scheduleSession() {
  if (!sessionOn() || !sessionPlayed) return;
  if (sessionTimer) clearTimeout(sessionTimer);
  sessionTimer = setTimeout(sendSessionNow, SESSION_DEBOUNCE_MS);
}

// The queue was cleared, or the switch turned off: drop this computer's
// record — only if it is still this computer's, so another device's stays.
function forgetSession() {
  if (!state.token || !state.deviceId || !sessionPublished) return Promise.resolve();
  sessionPublished = false;
  sessionLastSent = null;
  return request("DELETE", "/v1/me/session?deviceId=" + encodeURIComponent(state.deviceId), undefined, true).then(function () {});
}

// Pause and resume: a local read every two seconds while the switch is on.
function checkSessionPause() {
  if (!sessionOn()) return;
  var playing = !!api.playback.isPlaying();
  if (playing === sessionWasPlaying) return;
  sessionWasPlaying = playing;
  if (sessionPlayed) sendSessionNow();
}

function startSessionWatch() {
  if (sessionPoll || !sessionOn()) return;
  sessionWasPlaying = !!api.playback.isPlaying();
  sessionPoll = setInterval(checkSessionPause, SESSION_POLL_MS);
}

function stopSessionWatch() {
  if (sessionPoll) clearInterval(sessionPoll);
  sessionPoll = null;
  if (sessionTimer) clearTimeout(sessionTimer);
  sessionTimer = null;
}

function onSessionTrackStarted() {
  sessionPlayed = true;
  sessionWasPlaying = true;
  scheduleSession();
}

function setShareSession(on) {
  state.shareSession = !!on;
  return api.storage.set("shareSession", state.shareSession).then(function () {
    if (state.shareSession) {
      startSessionWatch();
      if (sessionPlayed) sendSessionNow();
    } else {
      stopSessionWatch();
      sessionChain = sessionChain.then(forgetSession).catch(function (e) {
        api && api.log("warn", "Couldn't remove your listening session from Viboplr Community: " + errorText(e));
      });
    }
    render();
  });
}

// The other side: a session another of the member's devices left, for the
// host's "Continue from …" card (api.continuity — Vibo Mobile's Home). Asked
// as the member; null when signed out, when there is none, or when it is this
// device's own.
function canOfferSession() {
  return !!(api.continuity && typeof api.continuity.onFetch === "function");
}

function fetchContinuity() {
  return Promise.resolve(state.restored)
    .catch(function () {})
    .then(function () {
      if (!api || !state.token) return null;
      return request("GET", "/v1/me/session", undefined, true, TIMEOUT_MS).then(function (data) {
        var s = data && data.session;
        if (!s || !Array.isArray(s.entries) || !s.entries.length) return null;
        if (state.deviceId && s.deviceId === state.deviceId) return null;
        return s;
      });
    });
}

function sessionNodes() {
  if (!canShareSession()) {
    return [{ type: "text", className: "ds-muted", content: "Continuing on another device needs a newer Viboplr." }];
  }
  var nodes = [
    {
      type: "settings-row",
      label: "Continue on my other devices",
      description:
        "Keeps a private note on Viboplr Community of what this computer is playing — the song, where you paused, and up to 30 songs either side of it — so Vibo Mobile can pick up where you left off. Only you can see it. It's updated when the song changes, the queue is edited, or you pause, and forgotten after a day.",
      control: { type: "toggle", label: "", action: "toggle-share-session", checked: state.shareSession && !!state.token, disabled: !state.token },
    },
  ];
  if (!state.token) nodes.push({ type: "text", className: "ds-muted", content: "Sign in to continue on your other devices." });
  return nodes;
}

// ---------------------------------------------------------------------------
// Shared history
// ---------------------------------------------------------------------------
// Each of the member's devices sends its plays (Send my plays, above) naming
// itself; each reads back the plays the others sent (GET /v1/me/plays/feed,
// its own left out) and adds them to its own history
// (api.library.recordHistoryPlaysBatch), so Most played, the mixes and
// radio's taste count everything the member listened to. A play written here
// fires no scrobble, so nothing is sent back or scrobbled twice.
//
// Following starts at the newest play: older ones come in only through
// "Merge past plays", which also sends this device's whole history
// (POST /v1/me/plays/import) — only when the member presses it (owner
// decision, 2026-12-16). Deletes aren't shared, and the history doesn't
// record which device a play came from.
//
// The same play can reach the history twice under two times — the host
// stamps its own when it counted, a scrobble carries its start; and plays
// sent before devices were named come back to their own device — so a play
// within SAME_PLAY_SECS of one the history has of the same song is skipped.

var PULL_INTERVAL_MS = 5 * 60 * 1000;
var PULL_PAGE = 500;
var MERGE_FEED_PAGE = 1000; // the feed's maximum
var MERGE_SEND_BATCH = 500; // the import's maximum
var MERGE_READ_PAGE = 5000;
var MERGE_TIMEOUT_MS = 60000;
var SAME_PLAY_SECS = 300;
var pullTimer = null;
var pullRunning = null;
// The last pull, for the settings line: { at, count } or { at, error }.
var pullLast = null;
// The merge under way: { phase: "reading" | "sending" | "receiving", done, total }.
var mergeProgress = null;
var mergeError = null;

function canShareHistory() {
  return !!(api.library && typeof api.library.recordHistoryPlaysBatch === "function" && typeof api.library.getHistoryPlaysPage === "function");
}

function historyOn() {
  return !!(api && state && state.pullPlays && state.token && state.deviceId && canShareHistory());
}

// The history's own folding of a name (lowercase, accents off).
function foldName(s) {
  return String(s || "")
    .toLowerCase()
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .trim();
}

function historyKey(artist, title) {
  return foldName(artist) + "\n" + foldName(title);
}

function indexPlay(index, artist, title, at) {
  var k = historyKey(artist, title);
  (index[k] || (index[k] = [])).push(at);
}

// This device's history from `from` to `to` (unix seconds), newest first,
// as getHistoryPlaysPage pages it. `onRow` sees each play.
function readHistory(from, to, onRow) {
  function page(beforeTs, beforeId) {
    return api.library.getHistoryPlaysPage({ beforeTs: beforeTs, beforeId: beforeId, limit: MERGE_READ_PAGE }).then(function (rows) {
      if (!api) return;
      rows = Array.isArray(rows) ? rows : [];
      var last = null;
      for (var i = 0; i < rows.length; i++) {
        var r = rows[i];
        if (!r || !isFinite(r.played_at)) continue;
        if (r.played_at < from) return;
        if (r.played_at <= to) onRow(r);
        last = r;
      }
      if (rows.length < MERGE_READ_PAGE || !last) return;
      return page(last.played_at, last.id);
    });
  }
  return page(isFinite(to) ? to + 1 : null, null);
}

// Add the plays another device sent to this history, skipping the ones it
// already has (see SAME_PLAY_SECS). `index` (folded song → times) is read
// from the history around the plays when not given. Resolves with how many
// were new.
function recordPulled(plays, index) {
  var rows = plays.filter(function (p) {
    return p && p.title && isFinite(p.playedAt);
  });
  if (!rows.length) return Promise.resolve(0);
  var ready;
  if (index) {
    ready = Promise.resolve(index);
  } else {
    var min = Infinity;
    var max = -Infinity;
    rows.forEach(function (p) {
      min = Math.min(min, p.playedAt);
      max = Math.max(max, p.playedAt);
    });
    var around = {};
    ready = readHistory(min - SAME_PLAY_SECS, max + SAME_PLAY_SECS, function (r) {
      indexPlay(around, r.display_artist, r.display_title, r.played_at);
    }).then(function () {
      return around;
    });
  }
  return ready.then(function (have) {
    if (!api) return 0;
    var fresh = rows.filter(function (p) {
      var times = have[historyKey(p.artistName, p.title)];
      return !(times && times.some(function (t) {
        return Math.abs(t - p.playedAt) <= SAME_PLAY_SECS;
      }));
    });
    if (!fresh.length) return 0;
    fresh.forEach(function (p) {
      indexPlay(have, p.artistName, p.title, Math.floor(p.playedAt));
    });
    return api.library
      .recordHistoryPlaysBatch(
        fresh.map(function (p) {
          return { artist: p.artistName || "", track: p.title, playedAt: Math.floor(p.playedAt) };
        })
      )
      .then(function (r) {
        return (r && r.imported) || 0;
      });
  });
}

function feedPage(after, limit, timeoutMs) {
  return request("GET", "/v1/me/plays/feed?after=" + after + "&excludeDevice=" + encodeURIComponent(state.deviceId) + "&limit=" + limit, undefined, true, timeoutMs);
}

function saveCursor(id) {
  state.playsCursor = id;
  return api.storage.set("playsCursor", id);
}

// Bring in what the other devices sent since the last time. One at a time,
// and not while a merge runs (it reads the same feed).
function pullPlays() {
  if (pullRunning) return pullRunning;
  if (!historyOn() || mergeProgress) return Promise.resolve();
  var count = 0;
  function step() {
    return feedPage(state.playsCursor, PULL_PAGE).then(function (d) {
      if (!api) return;
      var latest = Number(d && d.latest) || 0;
      // Past the newest: the plays were deleted. Read again from the start
      // (what's left is new since), the history skipping what it has.
      if (state.playsCursor > latest) return saveCursor(0).then(step);
      var plays = d && Array.isArray(d.plays) ? d.plays : [];
      if (!plays.length) return;
      return recordPulled(plays).then(function (n) {
        count += n;
        return saveCursor(Number(plays[plays.length - 1].id) || latest);
      }).then(function () {
        if (api && d.hasMore) return step();
      });
    });
  }
  // The first time: start at the newest — the past is the merge button's.
  var run =
    state.playsCursor === null
      ? feedPage(0, 0).then(function (d) {
          if (api) return saveCursor(Number(d && d.latest) || 0);
        })
      : step();
  pullRunning = run
    .then(
      function () {
        pullLast = { at: Date.now(), count: count };
        if (count) api.log("info", "Added " + plural(count, "play", "plays") + " from your other devices to the history.");
      },
      function (e) {
        if (!api) return;
        pullLast = { at: Date.now(), error: errorText(e) };
        if (e.status !== 401) api.log("warn", "Couldn't bring in plays from your other devices: " + errorText(e));
      }
    )
    .then(function () {
      pullRunning = null;
      render();
    });
  return pullRunning;
}

function startHistoryWatch() {
  if (pullTimer || !historyOn()) return;
  pullTimer = setInterval(pullPlays, PULL_INTERVAL_MS);
  pullPlays();
}

function stopHistoryWatch() {
  if (pullTimer) clearInterval(pullTimer);
  pullTimer = null;
}

function setPullPlays(on) {
  state.pullPlays = !!on;
  return api.storage.set("pullPlays", state.pullPlays).then(function () {
    if (state.pullPlays) startHistoryWatch();
    else stopHistoryWatch();
    render();
  });
}

// "Merge past plays": send every play in this history (the server keeps one
// of each), then bring in everything the other devices ever sent. Runs only
// when the member presses it; pressing it again is harmless.
function mergePastPlays() {
  if (mergeProgress || !state.token || !state.deviceId || !canShareHistory()) return Promise.resolve();
  mergeProgress = { phase: "reading", done: 0, total: 0 };
  mergeError = null;
  render();
  var index = {};
  var mine = [];
  var result = { at: 0, sent: 0, already: 0, received: 0 };
  return Promise.resolve(pullRunning)
    .then(function () {
      return readHistory(-Infinity, Infinity, function (r) {
        indexPlay(index, r.display_artist, r.display_title, r.played_at);
        // Community files a play under its artist: one without can't go.
        if (r.display_title && r.display_artist) mine.push({ title: r.display_title, artistName: r.display_artist, playedAt: r.played_at });
      });
    })
    .then(function () {
      mergeProgress = { phase: "sending", done: 0, total: mine.length };
      render();
      function send(i) {
        if (!api || i >= mine.length) return;
        var batch = mine.slice(i, i + MERGE_SEND_BATCH);
        return request("POST", "/v1/me/plays/import", { deviceId: state.deviceId, plays: batch }, true, MERGE_TIMEOUT_MS).then(function (d) {
          result.sent += (d && d.accepted) || 0;
          result.already += (d && d.already) || 0;
          mergeProgress.done = i + batch.length;
          render();
          return send(i + batch.length);
        });
      }
      return send(0);
    })
    .then(function () {
      if (!api) return;
      mergeProgress = { phase: "receiving", done: 0, total: 0 };
      render();
      var after = 0;
      function step() {
        return feedPage(after, MERGE_FEED_PAGE, MERGE_TIMEOUT_MS).then(function (d) {
          if (!api) return;
          var plays = d && Array.isArray(d.plays) ? d.plays : [];
          if (!plays.length) return;
          after = Number(plays[plays.length - 1].id) || after;
          return recordPulled(plays, index).then(function (n) {
            result.received += n;
            mergeProgress.done += plays.length;
            render();
            if (d.hasMore) return step();
          });
        });
      }
      return step().then(function () {
        // Following goes on from here.
        if (api && after > (state.playsCursor || 0)) return saveCursor(after);
      });
    })
    .then(
      function () {
        if (!api) return;
        result.at = Date.now();
        state.historyMerged = result;
        api.log("info", "Merged past plays: sent " + result.sent + " (" + result.already + " already there), brought in " + result.received + ".");
        return api.storage.set("historyMerged", result);
      },
      function (e) {
        if (!api) return;
        mergeError = errorText(e);
        api.log("warn", "Couldn't merge past plays: " + mergeError);
      }
    )
    .then(function () {
      mergeProgress = null;
      render();
    });
}

function mergeProgressText() {
  var m = mergeProgress;
  if (m.phase === "reading") return "Reading this device's history…";
  if (m.phase === "sending") return "Sending this device's plays: " + m.done.toLocaleString() + " of " + m.total.toLocaleString() + "…";
  return "Bringing in your other devices' plays" + (m.done ? ": " + m.done.toLocaleString() + " read…" : "…");
}

function historyNodes() {
  if (!canShareHistory()) {
    return [{ type: "text", className: "ds-muted", content: "Sharing your history between devices needs a newer Viboplr." }];
  }
  var nodes = [
    {
      type: "settings-row",
      label: "Bring in plays from my other devices",
      description:
        "Songs you play on your other devices signed in to this account are added to this device's history, so Most played, your mixes and radio count them too. A device's plays reach the others when it sends them (Send my plays). From now on only — Merge past plays brings in the older ones.",
      control: { type: "toggle", label: "", action: "toggle-pull-plays", checked: state.pullPlays && !!state.token, disabled: !state.token },
    },
  ];
  if (!state.token) {
    nodes.push({ type: "text", className: "ds-muted", content: "Sign in to share your history between devices." });
    return nodes;
  }
  if (state.pullPlays && pullLast && pullLast.error) {
    nodes.push({ type: "text", className: "ds-muted", content: "Couldn't bring in plays from your other devices: " + pullLast.error });
  }
  nodes.push({
    type: "settings-row",
    label: "Merge past plays",
    description:
      "Sends every play in this device's history to your Viboplr Community history, and brings in the plays your other devices sent before. Only when you press it; plays already there aren't counted twice. Merged plays are yours alone: Community's public totals and charts don't count them.",
    control: { type: "button", label: mergeProgress ? "Merging…" : "Merge past plays", action: "merge-past-plays", variant: "secondary", disabled: !!mergeProgress },
  });
  if (mergeProgress) {
    nodes.push({ type: "text", className: "ds-muted", content: mergeProgressText() });
  } else if (mergeError) {
    nodes.push({ type: "text", className: "ds-muted", content: "Couldn't finish merging: " + mergeError + " Press Merge past plays again to finish: nothing is counted twice." });
  } else if (state.historyMerged) {
    var h = state.historyMerged;
    nodes.push({
      type: "text",
      className: "ds-muted",
      content:
        "Merged " + new Date(h.at).toLocaleDateString() + ": sent " + plural(h.sent, "play", "plays") + (h.already ? " (" + h.already.toLocaleString() + " were already there)" : "") +
        ", brought in " + plural(h.received, "play", "plays") + ".",
    });
  }
  return nodes;
}

// ---------------------------------------------------------------------------
// Shared cue sheets in Now Playing
// ---------------------------------------------------------------------------
// While Now Playing is on screen (api.ui.getContext — the window visible, not
// just the view selected), signed in, and the song has no cue sheet of yours,
// ask Community whether one is shared that fits this recording, and offer it
// (a toast with Import) or import it, per the setting. Asked without the
// account token, like every other on-play lookup: being signed in is the gate,
// not something the server is told. Each song is checked once, ever, once the
// check has an answer — an ignored offer isn't repeated on the next play, but
// a lookup that failed is.

var CUE_SUGGEST_MODES = ["off", "notify", "auto"];
// How far a sheet's timing may be from the playing copy and still fit: a
// sheet timed to the album take puts every card in the wrong place on a live one.
var CUE_FIT_TOLERANCE_SECS = 3;
var CUE_ASKED_MAX = 1000;
// Cue cards play over the audio Now Playing view only.
var VIDEO_FORMATS = ["mp4", "m4v", "mkv", "webm", "mov", "avi", "wmv"];

function canSuggestCues() {
  return !!(api && api.ui && typeof api.ui.getContext === "function" && typeof api.ui.onContextChanged === "function" && api.cues);
}

function nowPlayingOnScreen(ctx) {
  return !!(ctx && ctx.nowPlaying && ctx.nowPlaying.visible && ctx.window && ctx.window.visible);
}

function isVideoTrack(track) {
  var f = (track.format || "").toLowerCase();
  if (f) return VIDEO_FORMATS.indexOf(f) >= 0;
  var m = /\.([a-z0-9]+)(?:[?#].*)?$/i.exec(track.path || "");
  return !!m && VIDEO_FORMATS.indexOf(m[1].toLowerCase()) >= 0;
}

// The shared sheets for the playing copy, split by how sure the fit is:
// `exact` were timed within the tolerance of `durationSecs`; `unknown` can't
// be checked, because the playing copy or the sheet has no length. Only an
// exact fit is ever imported on its own; an unknown one may be offered, saying so.
function fittingSheets(items, durationSecs) {
  var out = { exact: [], unknown: [] };
  (items || []).forEach(function (it) {
    if (!(durationSecs > 0) || !(it.durationSecs > 0)) out.unknown.push(it);
    else if (Math.abs(it.durationSecs - durationSecs) <= CUE_FIT_TOLERANCE_SECS) out.exact.push(it);
  });
  return out;
}

function rememberCueAsked(key) {
  if (!api) return Promise.resolve();
  state.cueAsked[key] = Date.now();
  var keys = Object.keys(state.cueAsked);
  if (keys.length > CUE_ASKED_MAX) {
    keys.sort(function (a, b) { return state.cueAsked[a] - state.cueAsked[b]; });
    keys.slice(0, keys.length - CUE_ASKED_MAX).forEach(function (k) { delete state.cueAsked[k]; });
  }
  return api.storage.set("cueAsked", state.cueAsked).catch(function (e) {
    if (api) api.log("warn", "Couldn't remember which songs were checked for cue sheets: " + errorText(e));
  });
}

// What the toast offers, for its Import (keyed by song: see "import-suggested-cue").
var CUE_SUGGESTIONS_MAX = 20;

function rememberCueSuggestion(key, item) {
  delete state.cueSuggestions[key];
  state.cueSuggestions[key] = { id: item.id, title: item.title };
  var keys = Object.keys(state.cueSuggestions);
  keys.slice(0, Math.max(0, keys.length - CUE_SUGGESTIONS_MAX)).forEach(function (k) {
    delete state.cueSuggestions[k];
  });
}

function currentTrack() {
  return api.playback && typeof api.playback.getCurrentTrack === "function" ? api.playback.getCurrentTrack() : null;
}

function playingSongKey() {
  var now = currentTrack();
  return now && now.title ? songKey(now.title, now.artist_name) : null;
}

// A song counts as asked (and isn't asked again) only once the check has an
// answer: the user has a sheet of their own, nothing fits, or one was offered
// or imported. A failed lookup, a failed import or a song that stopped
// playing meanwhile leaves it unasked, so a later look tries again.
function checkSharedCues(ctx) {
  if (!api || !canSuggestCues() || state.cueSuggest === "off" || !state.token) return Promise.resolve();
  if (!nowPlayingOnScreen(ctx)) return Promise.resolve();
  var track = currentTrack();
  if (!track || !track.title || !track.artist_name || isVideoTrack(track)) return Promise.resolve();
  var title = track.title;
  var artist = track.artist_name;
  var key = songKey(title, artist);
  if (state.cueAsked[key] || state.cueChecking[key]) return Promise.resolve();
  state.cueChecking[key] = true;
  return api.cues
    .get(title, artist)
    .then(function (own) {
      if (own) return rememberCueAsked(key); // the user's own sheet always wins
      var q = { kind: "cue_sheet", title: title, artist: artist };
      if (knownDuration(track.duration_secs) != null) q.duration = track.duration_secs;
      return request("GET", "/v1/items?" + queryString(q)).then(function (data) {
        if (!api || playingSongKey() !== key) return; // moved on meanwhile: ask again next time
        // Never offer the user a sheet they published themselves. With a
        // length the server splits off other cuts; fittingSheets judges all.
        var me = state.user && state.user.login;
        var items = ((data && data.items) || []).concat((data && data.otherVersions) || []).filter(function (it) {
          return !(me && it.publisher && it.publisher.login === me);
        });
        // The server lists the most imported first, newest on a tie.
        var fits = fittingSheets(items, track.duration_secs);
        if (state.cueSuggest === "auto") {
          if (!fits.exact.length) return rememberCueAsked(key);
          return importItem(fits.exact[0].id, false, { suggestion: "auto" }).then(function (result) {
            if (result === "imported" || result === "own") return rememberCueAsked(key);
          });
        }
        var best = fits.exact[0] || fits.unknown[0];
        if (!best) return rememberCueAsked(key);
        rememberCueSuggestion(key, best);
        var by = best.publisher && best.publisher.login ? " by @" + best.publisher.login : "";
        var unchecked = fits.exact.length ? "" : " (its timing couldn't be checked against this copy)";
        var others = fits.exact.length + fits.unknown.length - 1;
        var more = others > 0 ? " (" + others + " more on its Community tab)" : "";
        notify("A cue sheet" + by + " is shared for “" + title + "”" + unchecked + more + ".", {
          action: { label: "Import", id: "import-suggested-cue" },
        });
        return rememberCueAsked(key);
      });
    })
    .catch(function (e) {
      if (api) api.log("warn", "Couldn't check Community for a shared cue sheet: " + errorText(e));
    })
    .then(function () {
      delete state.cueChecking[key];
    });
}

// The toast's Import. The host runs a toast's button as the plugin's UI action
// with no payload, and a UI action can't be unregistered, so one fixed action
// serves every toast: it imports what was offered for the song playing NOW,
// and nothing when that song has no offer (a stale toast from an earlier song).
function importSuggestedCue() {
  var key = playingSongKey();
  var offer = key ? state.cueSuggestions[key] : null;
  if (!offer) {
    notify("That cue sheet was for a song that isn't playing any more. Find it on the song's Community tab.");
    return Promise.resolve();
  }
  delete state.cueSuggestions[key];
  return importItem(offer.id, false, { suggestion: "toast" }).then(function (result) {
    // A failed import can be tried again from the same toast.
    if (result === "failed" && api) state.cueSuggestions[key] = offer;
  });
}

function checkSharedCuesNow() {
  if (!canSuggestCues()) return Promise.resolve();
  return Promise.resolve(api.ui.getContext())
    .then(checkSharedCues)
    .catch(function (e) {
      if (api) api.log("warn", "Couldn't read what's on screen: " + errorText(e));
    });
}

function setCueSuggest(mode) {
  state.cueSuggest = CUE_SUGGEST_MODES.indexOf(mode) >= 0 ? mode : "notify";
  return api.storage.set("cueSuggest", state.cueSuggest).then(function () {
    render();
    // Switched on while Now Playing is up: the playing song is the first one.
    if (state.cueSuggest !== "off") return checkSharedCuesNow();
  });
}

function cueSuggestNodes() {
  if (!canSuggestCues()) {
    return [{ type: "text", className: "ds-muted", content: "Shared cue sheets in Now Playing need a newer Viboplr." }];
  }
  var nodes = [
    {
      type: "settings-row",
      label: "Shared cue sheets in Now Playing",
      description:
        "While Now Playing is on screen and a song has no cue sheet of yours, Viboplr Community is asked whether one is shared that fits this recording. Each song is asked about once. Your own cue sheet always wins.",
      control: {
        type: "select",
        label: "",
        action: "set-cue-suggest",
        value: state.cueSuggest,
        options: [
          { value: "off", label: "Off" },
          { value: "notify", label: "Notify me" },
          { value: "auto", label: "Import automatically" },
        ],
      },
    },
  ];
  if (!state.token) nodes.push({ type: "text", className: "ds-muted", content: "Sign in to get shared cue sheets in Now Playing." });
  return nodes;
}

// ---------------------------------------------------------------------------
// Shared waveforms
// ---------------------------------------------------------------------------
// The app asks (onLookup) only when it has no waveform of its own for the
// song, before computing one, and shares (onShare) only one it just computed
// after every lookup missed. So nothing here dedupes, queues or retries: a
// missed share just means the next member computes it. On the wire a waveform
// is one byte per second, rms / max(rms) as 0..255, in standard base64.

var B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

// The facts the server takes, in the order it documents them.
var WAVEFORM_FACTS = ["title", "artistName", "albumName", "albumArtistName", "durationSecs", "codec", "sampleRate", "bitDepth", "channels", "bitrateKbps"];

function canShareWaveforms() {
  return !!(api && api.waveforms && typeof api.waveforms.onLookup === "function" && typeof api.waveforms.onShare === "function");
}

function base64Encode(bytes) {
  var out = "";
  for (var i = 0; i < bytes.length; i += 3) {
    var left = bytes.length - i;
    var n = (bytes[i] << 16) | ((left > 1 ? bytes[i + 1] : 0) << 8) | (left > 2 ? bytes[i + 2] : 0);
    out += B64[(n >> 18) & 63] + B64[(n >> 12) & 63] + (left > 1 ? B64[(n >> 6) & 63] : "=") + (left > 2 ? B64[n & 63] : "=");
  }
  return out;
}

// Standard base64 → byte values; null for anything that isn't base64.
function base64Decode(text) {
  var clean = String(text).replace(/\s+/g, "").replace(/=+$/, "");
  if (clean.length % 4 === 1 || /[^A-Za-z0-9+/]/.test(clean)) return null;
  var out = [];
  var bits = 0;
  var acc = 0;
  for (var i = 0; i < clean.length; i++) {
    acc = ((acc << 6) | B64.indexOf(clean[i])) & 0xffff;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      out.push((acc >> bits) & 255);
    }
  }
  return out;
}

// The facts as the server takes them: only the fields that are set, or null
// when the song can't be named (no title, artist or length).
function waveformFacts(facts) {
  if (!facts || !facts.title || !facts.artistName) return null;
  if (typeof facts.durationSecs !== "number" || !(facts.durationSecs > 0)) return null;
  var body = {};
  WAVEFORM_FACTS.forEach(function (k) {
    if (facts[k] !== undefined && facts[k] !== null && facts[k] !== "") body[k] = facts[k];
  });
  return body;
}

function waveformsOn() {
  return !!(state && state.shareWaveforms && state.token);
}

// Raw per-second RMS → the wire's base64, or null when it's all silence (or
// unreadable), which isn't worth sharing.
function encodeWaveform(rms) {
  if (!Array.isArray(rms) || !rms.length) return null;
  var max = 0;
  rms.forEach(function (v) {
    if (typeof v === "number" && isFinite(v) && v > max) max = v;
  });
  if (!(max > 0)) return null;
  return base64Encode(
    rms.map(function (v) {
      return typeof v === "number" && isFinite(v) && v > 0 ? Math.min(255, Math.round((255 * v) / max)) : 0;
    })
  );
}

// The app can ask before activate() has read the session and the switch back
// from storage (the song that was playing when the app started): wait for that,
// but no longer than `maxMs`, so the lookup still answers inside its budget.
function whenRestored(maxMs) {
  var restored = state && state.restored;
  if (!restored) return Promise.resolve();
  return new Promise(function (resolve) {
    var timer = setTimeout(resolve, maxMs);
    var done = function () {
      clearTimeout(timer);
      resolve();
    };
    restored.then(done, done);
  });
}

// A lookup or share that failed for the usual reasons — offline, a timeout,
// the server busy (429) or down (5xx) — is routine and logs as a warning;
// anything else (a 4xx the server shouldn't send us) is an error.
function routineFailure(e) {
  var status = e && e.status;
  return !status || status === 401 || status === 408 || status === 429 || status >= 500;
}

// Never throws to the app: anything that goes wrong is a miss.
function onWaveformLookup(facts) {
  var started = Date.now();
  return whenRestored(WAVEFORM_RESTORE_WAIT_MS).then(function () {
    var body = api && waveformsOn() ? waveformFacts(facts) : null;
    if (!body) return null;
    var left = Math.max(WAVEFORM_LOOKUP_MIN_MS, WAVEFORM_LOOKUP_TIMEOUT_MS - (Date.now() - started));
    return request("POST", "/v1/waveforms/lookup", body, true, left)
      .then(function (data) {
        var bytes = data && typeof data.waveform === "string" ? base64Decode(data.waveform) : null;
        if (!bytes || !bytes.length) return null;
        return {
          rms: bytes.map(function (b) {
            return b / 255;
          }),
        };
      })
      .catch(function (e) {
        if (api) api.log(routineFailure(e) ? "warn" : "error", "Couldn't look up a shared waveform: " + errorText(e));
        return null;
      });
  });
}

function onWaveformShare(facts, rms) {
  return whenRestored(WAVEFORM_RESTORE_WAIT_MS).then(function () {
    var body = api && waveformsOn() ? waveformFacts(facts) : null;
    var waveform = body ? encodeWaveform(rms) : null;
    if (!waveform) return;
    body.waveform = waveform;
    return request("PUT", "/v1/waveforms", body, true)
      .then(function () {})
      .catch(function (e) {
        if (api) api.log(routineFailure(e) ? "warn" : "error", "Couldn't share a waveform: " + errorText(e));
      });
  });
}

function setShareWaveforms(on) {
  state.shareWaveforms = !!on;
  return api.storage.set("shareWaveforms", state.shareWaveforms).then(function () {
    render();
  });
}

function waveformNodes() {
  if (!canShareWaveforms()) {
    return [{ type: "text", className: "ds-muted", content: "Sharing waveforms needs a newer Viboplr." }];
  }
  var nodes = [
    {
      type: "settings-row",
      label: "Share waveforms",
      description:
        "When you play a song Viboplr has no waveform for, it asks Viboplr Community for one. If nobody has shared it yet and Viboplr works it out itself, it's shared for the next listener. Each ask and each share is sent under your Community account, and Community keeps a record of which songs you hold and in what format (codec, sample rate, bit depth). That record is private to you, and Delete my play history on the website removes it. Your copy's format is also counted, without your name, in Community's public format stats. File names and sizes are never sent.",
      control: { type: "toggle", label: "", action: "toggle-share-waveforms", checked: state.shareWaveforms && !!state.token, disabled: !state.token },
    },
  ];
  if (!state.token) nodes.push({ type: "text", className: "ds-muted", content: "Sign in to share waveforms." });
  return nodes;
}

// ---------------------------------------------------------------------------
// Auto-publish
// ---------------------------------------------------------------------------
//
// Synced lyrics and cue sheets are published as they land in the app, while
// the member is signed in and hasn't switched it off (on by default — owner
// decision, 2026-11-21: only an explicit switch-off is stored as false).
// Lyrics: every synced lyric put in place (`api.lyrics.onChanged`) — the
// member's edits, the assistant's saves, and lyrics a provider found —
// except the ones this plugin's own provider served, which are someone's
// shared sheet already. Cue sheets: every save by the assistant or another
// plugin (`api.cues.onChanged`); this plugin's imports never come back here.
//
// Publishing spends Community's write budget (60 an hour per member), so the
// work goes through one queue, one at a time, and nothing is sent twice: a
// song's text (lyrics) or `updatedAt` (cue sheet) is remembered once sent, and
// before a lyric is posted the server is asked whether this member already
// has the same text up — reads cost no budget. A 429 parks the queue until
// the window reopens. The queue is saved, so an edit made just before
// quitting still goes out.

var AUTO_GAP_MS = 3000;
var AUTO_RATE_WAIT_MS = 10 * 60 * 1000;
var AUTO_RETRY_MS = 5 * 60 * 1000;
var AUTO_MAX_TRIES = 3;
var AUTO_QUEUE_MAX = 500;
var AUTO_SENT_MAX = 5000;

// A short fingerprint of a text, to tell "the same lyrics again" from new ones.
function textHash(s) {
  var h = 5381;
  for (var i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) | 0;
  return (h >>> 0).toString(36) + ":" + s.length;
}

function autoKey(kind, title, artist) {
  return kind + "|" + songKey(title, artist);
}

function canAutoPublishLyrics() {
  return !!(api && api.lyrics && typeof api.lyrics.onChanged === "function");
}

function canAutoPublishCues() {
  return !!(api && api.cues && typeof api.cues.onChanged === "function");
}

function autoPublishOn() {
  return !!(state && state.autoPublish && state.token);
}

function saveAutoState() {
  return Promise.all([api.storage.set("autoQueue", state.autoQueue), api.storage.set("autoSent", state.autoSent)]).catch(function (e) {
    api.log("warn", "Couldn't save the auto-publish queue: " + errorText(e));
  });
}

function rememberSent(key, mark) {
  delete state.autoSent[key];
  state.autoSent[key] = mark;
  var keys = Object.keys(state.autoSent);
  for (var i = 0; i < keys.length - AUTO_SENT_MAX; i++) delete state.autoSent[keys[i]];
}

// Add a job, replacing one already waiting for the same song (the newer text
// or sheet is the one to send).
function enqueueAuto(job) {
  state.autoQueue = state.autoQueue.filter(function (j) {
    return j.key !== job.key;
  });
  state.autoQueue.push(job);
  if (state.autoQueue.length > AUTO_QUEUE_MAX) state.autoQueue.splice(0, state.autoQueue.length - AUTO_QUEUE_MAX);
  saveAutoState();
  kickAutoPublish(0);
}

function onLyricsChanged(change) {
  if (!autoPublishOn() || !change || change.kind !== "synced" || !change.title || typeof change.text !== "string") return;
  // Lyrics this plugin's provider served are a member's shared sheet.
  if (change.origin === "provider" && typeof change.provider === "string" && change.provider.split("/")[0] === "community") return;
  var key = autoKey("lyrics", change.title, change.artistName);
  var hash = textHash(change.text.trim());
  if (state.autoSent[key] === hash) return;
  enqueueAuto({
    key: key,
    kind: "lyrics",
    title: change.title,
    artist: change.artistName || null,
    album: change.albumTitle || null,
    durationSecs: knownDuration(change.durationSecs),
    text: change.text,
    hash: hash,
    tries: 0,
  });
}

function onCuesChanged(change) {
  if (!autoPublishOn() || !change || change.action !== "saved" || !change.title) return;
  var key = autoKey("cues", change.title, change.artistName);
  if (change.updatedAt != null && state.autoSent[key] === change.updatedAt) return;
  enqueueAuto({ key: key, kind: "cues", title: change.title, artist: change.artistName || null, tries: 0 });
}

function kickAutoPublish(delayMs) {
  if (!api || state.autoBusy || state.autoTimer || !autoPublishOn() || !state.autoQueue.length) return;
  var wait = Math.max(delayMs || 0, state.autoBlockedUntil - Date.now());
  state.autoTimer = setTimeout(function () {
    state.autoTimer = null;
    runAutoPublish();
  }, Math.max(0, wait));
}

// The member's own copy of a song's lyrics, when its text is this one.
function sameLyricsPublished(job) {
  var q = { kind: "synced_lyrics", title: job.title, artist: job.artist };
  return request("GET", "/v1/items?" + queryString(q), undefined, true).then(function (data) {
    var mine = ((data && data.items) || []).filter(function (it) {
      return it.publisher && isMe(it.publisher.login);
    });
    if (!mine.length) return false;
    return Promise.all(
      mine.map(function (it) {
        return fetchItem(it.id).then(function (item) {
          return !!(item && item.payload && typeof item.payload.lrc === "string" && item.payload.lrc.trim() === job.text.trim());
        });
      })
    ).then(function (same) {
      return same.indexOf(true) >= 0;
    });
  });
}

function publishAutoJob(job) {
  if (job.kind === "cues") {
    return publishCuesCore(job.title, job.artist).then(function (out) {
      if (out.status === "published" || out.status === "updated") {
        return api.cues.get(job.title, job.artist).then(function (row) {
          if (row) rememberSent(job.key, row.updatedAt);
          return out;
        });
      }
      return out;
    });
  }
  // The length first: a song that isn't in the library (or is there at several
  // lengths) can't be published, and finding that out costs no request.
  return songLength(job.title, job.artist, job.album, job.durationSecs).then(function (length) {
    if (length == null) return { status: "no-length" };
    return sameLyricsPublished(job).then(function (same) {
      if (same) {
        rememberSent(job.key, job.hash);
        return { status: "already" };
      }
      return sendLyrics(job.title, job.artist, job.album, job.text, length).then(function (out) {
        if (out.status === "published" || out.status === "updated") rememberSent(job.key, job.hash);
        return out;
      });
    });
  });
}

function autoOutcomeText(job, out) {
  var what = (job.kind === "cues" ? "the cue sheet for “" : "synced lyrics for “") + job.title + "”";
  if (out.status === "published") return "Published " + what + ".";
  if (out.status === "updated") return "Updated " + what + ".";
  if (out.status === "already") return "Already shared: " + what + ".";
  if (out.status === "no-length") return "Skipped " + what + ": it isn't in your library at one length, so the recording it's timed to can't be told.";
  if (out.status === "from-community") return "Skipped " + what + ": it came from Viboplr Community unchanged.";
  if (out.status === "no-sheet") return "Skipped " + what + ": it was deleted.";
  return "Skipped " + what + ".";
}

function runAutoPublish() {
  if (!api || !autoPublishOn() || !state.autoQueue.length) return Promise.resolve();
  var job = state.autoQueue[0];
  state.autoBusy = true;
  return publishAutoJob(job)
    .then(
      function (out) {
        state.autoQueue.shift();
        state.autoLast = { text: autoOutcomeText(job, out), error: false, at: Date.now() };
        api.log("info", "Auto-publish: " + state.autoLast.text);
        return AUTO_GAP_MS;
      },
      function (e) {
        var status = e && e.status;
        if (status === 429) {
          // Community's hourly budget is spent: wait for the window, keep the job.
          state.autoBlockedUntil = Date.now() + AUTO_RATE_WAIT_MS;
          state.autoLast = { text: "Community's hourly limit is reached; the rest goes out later.", error: false, at: Date.now() };
          api.log("warn", "Auto-publish: rate limited, waiting " + AUTO_RATE_WAIT_MS / 60000 + " minutes");
          return 0;
        }
        if (status === 401) return 0; // signed out (sessionLost ran); the queue waits for a sign-in
        job.tries = (job.tries || 0) + 1;
        var again = routineFailure(e) && job.tries < AUTO_MAX_TRIES;
        if (!again) state.autoQueue.shift();
        state.autoLast = { text: "Couldn't publish “" + job.title + "”: " + errorText(e), error: true, at: Date.now() };
        api.log(again ? "warn" : "error", "Auto-publish: " + state.autoLast.text + (again ? " (will try again)" : ""));
        if (again) state.autoBlockedUntil = Date.now() + AUTO_RETRY_MS;
        return AUTO_GAP_MS;
      }
    )
    .then(function (gap) {
      state.autoBusy = false;
      saveAutoState();
      render();
      kickAutoPublish(gap);
    });
}

function setAutoPublish(on) {
  state.autoPublish = !!on;
  return api.storage.set("autoPublish", state.autoPublish).then(function () {
    render();
    kickAutoPublish(0);
  });
}

function autoPublishNodes() {
  if (!canAutoPublishLyrics() && !canAutoPublishCues()) {
    return [{ type: "text", className: "ds-muted", content: "Publishing automatically needs a newer Viboplr." }];
  }
  var nodes = [
    {
      type: "settings-row",
      label: "Publish synced lyrics and cue sheets automatically",
      description:
        "Synced lyrics are published to Viboplr Community under your account as Viboplr gets them — the ones you edit or the assistant saves, and the ones a lyrics provider finds — and so are cue sheets as you or the assistant write them. Lyrics and sheets imported from Community aren't published again, and something already shared isn't sent twice. A song must be in your library at one length, so the recording it's timed to is known." +
        (canAutoPublishCues() ? "" : " Cue sheets need a newer Viboplr; only lyrics are published."),
      control: { type: "toggle", label: "", action: "toggle-auto-publish", checked: state.autoPublish && !!state.token, disabled: !state.token },
    },
  ];
  if (!state.token) {
    nodes.push({ type: "text", className: "ds-muted", content: "Sign in to publish automatically." });
    return nodes;
  }
  if (state.autoQueue.length) {
    nodes.push({
      type: "text",
      className: "ds-muted",
      content: plural(state.autoQueue.length, "song", "songs") + " waiting to be published (Community takes 60 an hour)." + (state.autoPublish ? "" : " Switch it on to send them."),
    });
  }
  if (state.autoLast) nodes.push({ type: "text", className: "ds-muted", content: "Last: " + state.autoLast.text });
  return nodes;
}

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------

function banner(text, variant, buttons) {
  return {
    type: "layout",
    direction: "horizontal",
    className: "ds-banner ds-banner--" + (variant || "warning"),
    children: [{ type: "text", content: text }].concat(buttons || []),
  };
}

// The account: who's signed in, or the two ways to sign in, and a sign-in on
// its way (the device code must stay readable here, in case the browser didn't
// open). Then the way to everything you added, which lives on the website.
function accountNodes() {
  var nodes = [];
  if (state.auth && state.auth.mode === "link") {
    nodes.push(
      banner("Finish signing in in your browser. Viboplr will pick it up when you're done. If it doesn't, sign in with a code instead.", "muted", [
        { type: "button", label: "Use a code instead", action: "sign-in-code", variant: "secondary" },
        { type: "button", label: "Cancel", action: "cancel-sign-in", variant: "secondary" },
      ])
    );
  } else if (state.auth) {
    nodes.push(
      banner(
        "To sign in, confirm the code " + state.auth.userCode + " in your browser, or enter it at " + SERVER.replace(/^https?:\/\//, "") + "/device on any device. Viboplr signs you in as soon as you do.",
        "muted",
        [
          { type: "button", label: "Open page", action: "open-sign-in-page", variant: "accent" },
          { type: "button", label: "Cancel", action: "cancel-sign-in", variant: "secondary" },
        ]
      )
    );
  } else if (state.user) {
    nodes.push({
      type: "settings-row",
      label: "Signed in as @" + state.user.login,
      description: "What you publish and like, and the plays, likes and waveforms Viboplr sends, go under this GitHub account.",
      control: { type: "button", label: "Sign out", action: "sign-out", variant: "secondary" },
    });
  } else {
    nodes.push({
      type: "settings-row",
      label: "Signed out",
      description:
        "Sign in with GitHub to publish and like, and to send your plays, likes and waveforms. Importing needs no account. If your browser can't hand the sign-in back to Viboplr (some company networks), sign in with a code.",
    });
    nodes.push({
      type: "layout",
      direction: "horizontal",
      children: [
        { type: "button", label: "Sign in with GitHub", action: "sign-in", variant: "accent" },
        { type: "button", label: "Sign in with a code", action: "sign-in-code", variant: "secondary" },
      ],
    });
  }
  nodes.push({
    type: "layout",
    direction: "horizontal",
    children: [
      {
        type: "text",
        className: "ds-muted",
        content: "Everything shared is on the website, and so is everything you added — to edit, unpublish or delete.",
      },
      state.user
        ? { type: "button", label: "Open my page", action: "open-my-page", variant: "secondary" }
        : { type: "button", label: "Open website", action: "open-site", variant: "secondary" },
    ],
  });
  return nodes;
}

// What the lyrics provider sends, and where it is switched off. There is no
// switch here on purpose: the provider's on/off and its place in the chain are
// Settings → Providers', and a second switch would disagree with it.
function lyricsProviderNodes() {
  return [
    {
      type: "settings-row",
      label: "Shared synced lyrics",
      description:
        "When a song has no synced lyrics from the lyrics providers ahead of Viboplr Community, Viboplr looks for synced lyrics shared on Community, and shows the most-imported ones timed to a copy as long as yours. Only the song's title and artist are sent, never your account, and a song with nothing shared is asked about at most once a day. Turn it off, or move it, in Settings → Providers → Lyrics.",
    },
  ];
}

// The settings panel: the account, then every switch the plugin has.
function settingsNodes() {
  return [
    { type: "section", title: "Account", children: accountNodes() },
    { type: "section", title: "While you listen", children: lyricsProviderNodes().concat(cueSuggestNodes()) },
    { type: "section", title: "Send from Viboplr", children: scrobbleNodes().concat(likeSyncNodes(), sessionNodes()) },
    { type: "section", title: "Your history on every device", children: historyNodes().concat(sameLikesNodes(), sameSavedNodes()) },
    { type: "section", title: "Share with Viboplr Community", children: autoPublishNodes().concat(waveformNodes()) },
  ];
}

// What a question says: a title, the details, and its button's label. Asked in
// a notice (askInNotice), or in a song's Community tab (confirmNode).
function confirmMessage(c) {
  var forSong = "“" + c.title + "”" + (c.artist ? " by " + c.artist : "");
  if (c.kind === "import-lyrics") {
    return { title: "Import these synced lyrics?", message: "@" + c.by + "'s synced lyrics for " + forSong + " will scroll along in Now Playing.", label: "Import" };
  }
  if (c.kind === "replace-lyrics") {
    return {
      title: "Use these synced lyrics instead?",
      message:
        forSong + " already has synced lyrics" + (c.from ? " (from " + c.from + ")" : "") + ". Importing @" + c.by +
        "'s shows theirs instead — Undo lyrics import on the song's Community tab brings yours back.",
      label: "Import",
    };
  }
  if (c.kind === "save-mixtape") {
    return { title: "Save this mixtape?", message: "@" + c.by + "'s mixtape “" + c.title + "” (" + plural(c.count, "track", "tracks") + ") will be added to your Playlists.", label: "Save to Playlists" };
  }
  if (c.kind === "replace") {
    return { title: "Replace your cue sheet?", message: "You already have a cue sheet for " + forSong + ". Importing @" + c.by + "'s replaces it.", label: "Replace" };
  }
  return { title: "Import this cue sheet?", message: "@" + c.by + "'s cue sheet for " + forSong + " will play over that song in Now Playing.", label: "Import" };
}

// The tab's own question (replace the song's synced lyrics?); tabTree names
// the actions.
function confirmNode(c) {
  var m = confirmMessage(c);
  return { type: "confirm", title: m.title, message: m.message, confirmLabel: m.label, data: { id: c.id } };
}

// Questions that replace something the user has, and those that only add.
var REPLACING = ["replace", "replace-lyrics"];

// Ask in a notice; its button answers. A notice's button carries no payload,
// so the latest question of its sort is the one a button answers — and the
// two sorts have their own button, so an "Import" left over from an earlier
// link can never be what replaces a sheet. Unanswered, a notice with a button
// waits in the notifications list.
function askInNotice(q) {
  var replacing = REPLACING.indexOf(q.kind) >= 0;
  var m = confirmMessage(q);
  if (replacing) state.pending.replace = q;
  else state.pending.open = q;
  notify(m.title + " " + m.message, replacing ? { action: { label: m.label, id: "answer-replace" }, kind: "warning" } : { action: { label: m.label, id: "answer-open" } });
}

function answerNotice(slot) {
  var q = state.pending[slot];
  state.pending[slot] = null;
  if (!q) {
    notify("That was already answered.");
    return Promise.resolve();
  }
  if (q.kind === "save-mixtape") return saveMixtape(q.id);
  var done = q.kind === "import-lyrics" || q.kind === "replace-lyrics" ? importLyrics(q.id, q.kind === "replace-lyrics") : importItem(q.id, q.kind === "replace");
  // The song's Community tab, if it was loaded, shows the import (its badge,
  // Undo lyrics import) now rather than when the host's cache runs out.
  return done.then(function () {
    var song = trackEntity(q.title, q.artist || null);
    if (api && state.tabs[tabKey(song)]) return refreshTab(song, true);
  });
}

function render() {
  if (!api) return;
  api.ui.setViewData(PANEL, { type: "layout", direction: "vertical", children: settingsNodes() });
}

// ---------------------------------------------------------------------------
// Actions
// ---------------------------------------------------------------------------

function rowId(payload) {
  return payload && (payload.itemId || (payload.selectedIds && payload.selectedIds[0]));
}

var ACTIONS = {
  // A shared item's page (a row on a song's Community tab).
  page: function (p) {
    return api.network.openUrl(pageFor(rowId(p)));
  },
  // --- settings ---
  "toggle-scrobble": function (p) {
    if (!state.token || hostOwnsScrobbling()) return Promise.resolve(render());
    return setScrobble(p && p.value);
  },
  "open-my-plays": function () {
    return api.network.openUrl(SERVER + "/me?tab=plays");
  },
  "toggle-sync-likes": function (p) {
    if (!state.token) return Promise.resolve(render());
    return setSyncLikes(p && p.value);
  },
  "toggle-share-session": function (p) {
    if (!state.token) return Promise.resolve(render());
    return setShareSession(p && p.value);
  },
  "toggle-same-likes": function (p) {
    if (!state.token) return Promise.resolve(render());
    return setSameLikes(p && p.value);
  },
  "toggle-same-saved": function (p) {
    if (!state.token) return Promise.resolve(render());
    return setSameSaved(p && p.value);
  },
  "toggle-pull-plays": function (p) {
    if (!state.token) return Promise.resolve(render());
    return setPullPlays(p && p.value);
  },
  "merge-past-plays": function () {
    return mergePastPlays();
  },
  "toggle-share-waveforms": function (p) {
    if (!state.token) return Promise.resolve(render());
    return setShareWaveforms(p && p.value);
  },
  "toggle-auto-publish": function (p) {
    if (!state.token) return Promise.resolve(render());
    return setAutoPublish(p && p.value);
  },
  "set-cue-suggest": function (p) {
    return setCueSuggest(p && p.value);
  },
  "open-my-page": function () {
    return api.network.openUrl(SERVER + "/me");
  },
  // --- notices' buttons ---
  // The "shared cue sheet" toast's.
  "import-suggested-cue": function () {
    return importSuggestedCue();
  },
  // A share link's "Import" / "Save to Playlists".
  "answer-open": function () {
    return answerNotice("open");
  },
  // "Replace" / "Import" over something the song already has.
  "answer-replace": function () {
    return answerNotice("replace");
  },
  "open-last-published": function () {
    return state.lastPublishedUrl ? api.network.openUrl(state.lastPublishedUrl) : Promise.resolve();
  },
  // --- account ---
  "sign-in": function () {
    return signIn();
  },
  "sign-in-code": function () {
    return signInWithCode();
  },
  "open-sign-in-page": function () {
    return openSignInPage();
  },
  "cancel-sign-in": function () {
    stopSignIn();
    render();
  },
  "sign-out": function () {
    return signOut();
  },
  "open-site": function () {
    return api.network.openUrl(SERVER);
  },
};

function onDeepLink(url) {
  var link = parseLink(url);
  if (!link) return;
  if (link.path === "auth") finishSignIn(link.params);
  else if (link.path === "open") openShared(link.params.id);
  else if (link.path === "subject") openSubjectLink(link.params.id);
}

// ---------------------------------------------------------------------------
// Lifecycle
// ---------------------------------------------------------------------------

function activate(pluginApi) {
  api = pluginApi;
  state = freshState();
  Object.keys(ACTIONS).forEach(function (id) {
    api.ui.onAction(id, ACTIONS[id]);
  });
  Object.keys(TAB_ACTIONS).forEach(function (id) {
    api.ui.onAction(id, TAB_ACTIONS[id]);
  });
  // The song's own page, on its Community tab.
  api.contextMenu.onAction("show-on-community", function (target) {
    if (!target || !target.title) return;
    openInApp("track", target.title, target.artistName || null, target.albumTitle || null);
  });
  api.contextMenu.onAction("publish-cues", function (target) {
    if (!target || !target.title) return;
    return publishSong(target.title, target.artistName || null);
  });
  if (api.assistant && typeof api.assistant.onTool === "function") {
    api.assistant.onTool("publish_lyrics", publishLyricsTool);
    api.assistant.onTool("publish_cue_sheet", publishCueSheetTool);
    api.assistant.onTool("get_formats", getFormatsTool);
    api.assistant.onTool("has_waveform", hasWaveformTool);
    api.assistant.onTool("my_likes", myLikesTool);
  }
  api.contextMenu.onAction("publish-lyrics", function (target) {
    if (!target || !target.title) return;
    return publishLyrics(target.title, target.artistName || null, target.albumTitle || null);
  });
  api.contextMenu.onAction("publish-mixtape", function (target) {
    if (!target || target.playlistId === undefined || target.playlistId === null) return;
    return publishPlaylist(target.playlistId);
  });
  api.network.onDeepLink(onDeepLink);
  registerSongCounts();
  registerLyricsProvider();
  registerTabs();
  if (api.playback && typeof api.playback.onTrackStarted === "function") {
    api.playback.onTrackStarted(function () {
      // A new song while Now Playing is already up.
      checkSharedCuesNow();
      if (canShareSession()) onSessionTrackStarted();
    });
  }
  if (canShareSession()) {
    // A host that lists the method without serving it (Vibo Mobile answers
    // NOT_YET_ON_MOBILE) rejects: the queue-change trigger is then missing,
    // and the song-start and pause ones still work.
    Promise.resolve(api.playback.onQueueChanged(scheduleSession)).catch(function (e) {
      api && api.log("info", "Queue changes aren't reported by this Viboplr; the listening session follows song changes and pauses only: " + errorText(e));
    });
  }
  if (canOfferSession()) api.continuity.onFetch(fetchContinuity);
  // Now Playing coming on screen (the view, fullscreen, or the window returning).
  if (canSuggestCues()) api.ui.onContextChanged(checkSharedCues);
  if (canSyncLikes()) api.library.onLikeChanged(onLikeChanged);
  if (canShareSaved()) {
    // A host that lists the method without serving it rejects: nothing to send then.
    Promise.resolve(api.saved.sync.onLocalChange(onSavedLocalChange)).catch(function (e) {
      api && api.log("info", "Saved items aren't shared by this Viboplr: " + errorText(e));
    });
  }
  if (canScrobble()) api.playback.onTrackScrobbled(onTrackScrobbled);
  if (canAutoPublishLyrics()) api.lyrics.onChanged(onLyricsChanged);
  if (canAutoPublishCues()) api.cues.onChanged(onCuesChanged);
  // An older Viboplr has no api.waveforms and simply never asks.
  if (canShareWaveforms()) {
    api.waveforms.onLookup(onWaveformLookup);
    api.waveforms.onShare(onWaveformShare);
  }

  var restored = Promise.all([
    api.storage.get("session"),
    api.storage.get("imports"),
    api.storage.get("modules"),
    api.storage.get("lyricsImports"),
    api.storage.get("syncLikes"),
    api.storage.get("playQueue"),
    api.storage.get("scrobble"),
    api.storage.get("shareWaveforms"),
    api.storage.get("cueSuggest"),
    api.storage.get("cueAsked"),
    api.storage.get("autoPublish"),
    api.storage.get("autoQueue"),
    api.storage.get("autoSent"),
    api.storage.get("shareSession"),
    api.storage.get("deviceId"),
    api.storage.get("pullPlays"),
    api.storage.get("playsCursor"),
    api.storage.get("historyMerged"),
    api.storage.get("sameLikes"),
    api.storage.get("likesOutbox"),
    api.storage.get("likesCursor"),
    api.storage.get("likesMerged"),
    api.storage.get("sameSaved"),
    api.storage.get("savedOutbox"),
    api.storage.get("savedCursor"),
    api.storage.get("savedMerged"),
  ]).then(function (vals) {
    var session = vals[0];
    if (session && session.token) {
      state.token = session.token;
      state.user = session.user || null;
    }
    state.imports = vals[1] || {};
    var cached = validModules(vals[2]);
    if (cached.length) state.modules = cached;
    state.lyricsImports = vals[3] || {};
    state.syncLikes = vals[4] !== false;
    // A play counted while storage was being read joins the saved ones.
    state.playQueue = (Array.isArray(vals[5]) ? vals[5] : []).concat(state.playQueue);
    state.scrobble = vals[6] === true;
    state.shareWaveforms = vals[7] !== false;
    state.cueSuggest = CUE_SUGGEST_MODES.indexOf(vals[8]) >= 0 ? vals[8] : "notify";
    // A song checked before this run started stays checked.
    state.cueAsked = Object.assign(vals[9] && typeof vals[9] === "object" ? vals[9] : {}, state.cueAsked);
    state.autoPublish = vals[10] !== false;
    // A change heard while storage was being read joins the saved ones.
    var savedQueue = Array.isArray(vals[11]) ? vals[11] : [];
    var heard = state.autoQueue.map(function (j) {
      return j.key;
    });
    state.autoQueue = savedQueue
      .filter(function (j) {
        return j && j.key && heard.indexOf(j.key) < 0;
      })
      .concat(state.autoQueue);
    state.autoSent = Object.assign(vals[12] && typeof vals[12] === "object" ? vals[12] : {}, state.autoSent);
    state.shareSession = vals[13] !== false;
    state.pullPlays = vals[15] !== false;
    state.playsCursor = typeof vals[16] === "number" && vals[16] >= 0 ? vals[16] : null;
    state.historyMerged = vals[17] && typeof vals[17] === "object" ? vals[17] : null;
    state.sameLikes = vals[18] !== false;
    // A change made while storage was being read joins the saved ones.
    state.likesOutbox = (Array.isArray(vals[19]) ? vals[19] : []).concat(state.likesOutbox);
    state.likesCursor = typeof vals[20] === "number" && vals[20] >= 0 ? vals[20] : 0;
    state.likesMerged = vals[21] === true;
    state.sameSaved = vals[22] !== false;
    // A change made while storage was being read joins the saved ones.
    state.savedOutbox = (Array.isArray(vals[23]) ? vals[23] : []).concat(state.savedOutbox);
    state.savedCursor = typeof vals[24] === "number" && vals[24] >= 0 ? vals[24] : 0;
    state.savedMerged = vals[25] === true;
    if (typeof vals[14] === "string" && vals[14]) {
      state.deviceId = vals[14];
    } else {
      state.deviceId = newDeviceId();
      return api.storage.set("deviceId", state.deviceId);
    }
  });
  // The waveform handlers above can be called before this lands.
  state.restored = restored;
  restored.then(function () {
    // Now Playing may already be on screen (enabled or updated mid-song).
    if (api) checkSharedCuesNow();
    // Plays left waiting by the last run (offline, or the app closed).
    if (api) sendPlaysAndReport();
    // Lyrics and cue sheets left waiting by the last run.
    if (api) kickAutoPublish(FIRST_LOAD_DELAY_MS);
    // Watch for pauses; nothing is sent until something plays.
    if (api) startSessionWatch();
    // The other devices' plays since the last run.
    if (api) startHistoryWatch();
    // The same likes everywhere: a merge the first time, then changes.
    if (api) startLikesWatch();
    // The same saved items everywhere, likewise.
    if (api) startSavedWatch();
  });
  restored
    .catch(function (e) {
      api.log("error", "Couldn't restore the plugin's state: " + errorText(e));
    })
    .then(function () {
      render();
      // Refresh the module list shortly after launch rather than inside it:
      // activation runs before the app is idle.
      firstLoadTimer = setTimeout(function () {
        firstLoadTimer = null;
        if (api) loadModules();
      }, FIRST_LOAD_DELAY_MS);
    });
  return restored;
}

function deactivate() {
  if (firstLoadTimer) clearTimeout(firstLoadTimer);
  firstLoadTimer = null;
  if (playRetryTimer) clearTimeout(playRetryTimer);
  playRetryTimer = null;
  stopSessionWatch();
  stopHistoryWatch();
  stopLikesWatch();
  likesRunning = null;
  likesLast = null;
  stopSavedWatch();
  savedRunning = null;
  savedLast = null;
  pullRunning = null;
  pullLast = null;
  mergeProgress = null;
  mergeError = null;
  sessionPlayed = false;
  sessionPublished = false;
  sessionLastSent = null;
  if (state && state.autoTimer) clearTimeout(state.autoTimer);
  if (state) state.autoTimer = null;
  playSending = null;
  if (state) stopSignIn();
  api = null;
}

return {
  activate: activate,
  deactivate: deactivate,
  // Exposed for tests.
  _songKey: songKey,
  _base64url: base64url,
  _base64Encode: base64Encode,
  _base64Decode: base64Decode,
  _encodeWaveform: encodeWaveform,
  _parseLink: parseLink,
  _importAuthor: importAuthor,
  _cardRow: function (m, item) {
    return cardRow(m, item);
  },
  _mixtapeTracks: mixtapeTracks,
  _countsText: countsText,
  _countsTitleLine: countsTitleLine,
  _tabTree: tabTree,
  _subjectRow: subjectRow,
  _builtinModules: BUILTIN_MODULES,
  _loadModules: function () {
    return loadModules();
  },
  _state: function () {
    return state;
  },
  _buildSession: buildSession,
  _serverRef: serverRef,
  _fetchContinuity: function () {
    return fetchContinuity();
  },
};
