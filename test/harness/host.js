// A stand-in for the app's plugin API: just the parts this plugin calls, with
// everything it does recorded for assertions. `route(url, init)` answers
// network.fetch with `{ status, body }` (body is JSON-encoded) or undefined
// for a 404.

// `waveforms: false` is an app from before api.waveforms (it never asks).
// `listening: true` adds what the listening session reads (isPlaying,
// onQueueChanged, the queue's index); off by default, since the plugin then
// polls for pauses and a test that never deactivates would never exit.
// `history: true` adds the play history (getHistoryPlaysPage,
// recordHistoryPlaysBatch) over `host.history`; off by default, since the
// plugin then pulls on an interval.
function makeHost({ route, current = null, queue = [], appVersion = "1.0.94", waveforms = true, uiContext = null, changeEvents = true, listening = false, history = false, likes = false, saved = false, account = true } = {}) {
  const host = {
    requests: [],
    // What the plugin reported through api.account.set, in order
    // (`account: false` is an app from before api.account).
    accountStates: [],
    opened: [],
    notices: [],
    views: [],
    headers: [],
    logs: [],
    actions: {},
    menu: {},
    deepLink: null,
    storage: new Map(),
    cues: new Map(),
    navigated: [],
    addRequests: [],
    // id → { id, name, description, metadata, tracks }
    playlists: new Map(),
    plays: [],
    owned: new Set(),
    findTrackCalls: [],
    queue,
    // A small model of the host's lyrics: the user's provider chain
    // (`webLyrics`) and the one cache Now Playing reads, which
    // api.lyrics.save writes like the lyrics editor does.
    lyricsCache: new Map(),
    webLyrics: new Map(),
    infoFetches: [],
    infoReads: [],
    lyricsSaves: [],
    // name → handler, as api.assistant.onTool registers them.
    tools: {},
    // typeId → handler, as api.informationTypes.onFetch registers them.
    infoProviders: {},
    // Now Playing info: registered items and their fetch handlers.
    npItems: [],
    npHandlers: {},
    // Host APIs from app 1.0.97: tab redraws, seek-bar markers,
    // page opens, and the track-started handler.
    sectionData: [],
    markers: [],
    scrobbleReports: [],
    entityOpens: [],
    requestedActions: [],
    trackStarted: null,
    position: 0,
    // What api.library.ftsTracks finds (library Track rows).
    libraryTracks: [],
    // The play history, with `history: true`: { id, played_at, display_title, display_artist }.
    history: [],
    // The like store, with `likes: true`: key → { kind, name, artistName, liked, updatedAt },
    // and every applyLikes call.
    likeStore: new Map(),
    appliedLikes: [],
    // api.saved, with `saved: true`: "collection\nkey" → { collection, key,
    // value (null = removed), changedAt }, and every sync.apply call.
    savedStore: new Map(),
    appliedSaved: [],
  };
  let nextPlaylistId = 1;
  const key = (title, artist) =>
    `track:${String(artist || "").toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "")}:${String(title).toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "")}`;
  let clock = 1000;
  // The like store's key for a thing (with `likes: true`).
  host.likeKey = (kind, name, artistName) => kind + ":" + key(name, kind === "track" || kind === "album" ? artistName : "");

  host.api = {
    appVersion,
    ...(saved
      ? {
          saved: {
            sync: {
              listAll: async () => [...host.savedStore.values()].map((i) => ({ ...i })),
              // The app's newer-wins apply.
              apply: async (items) => {
                host.appliedSaved.push(items);
                let n = 0;
                for (const i of items) {
                  const k = i.collection + "\n" + i.key;
                  const have = host.savedStore.get(k);
                  if (have && have.changedAt >= i.changedAt) continue;
                  if (JSON.stringify(have ? have.value : null) !== JSON.stringify(i.value)) n++;
                  host.savedStore.set(k, { ...i });
                }
                return n;
              },
              // The test plays a plugin: host.savedChanged(item) is a change made here.
              onLocalChange: (handler) => {
                host.savedChanged = handler;
                return () => {};
              },
            },
          },
        }
      : {}),
    log: (level, message) => host.logs.push({ level, message }),
    network: {
      fetch: async (url, init = {}) => {
        host.requests.push({ url, init });
        const answer = route ? await route(new URL(url), init) : undefined;
        const status = answer ? answer.status ?? 200 : 404;
        const body = answer && answer.body !== undefined ? JSON.stringify(answer.body) : status === 404 ? '{"error":"not found"}' : "";
        return { status, headers: {}, text: async () => body, json: async () => JSON.parse(body) };
      },
      openUrl: async (url) => {
        host.opened.push(url);
      },
      onDeepLink: (handler) => {
        host.deepLink = handler;
        return () => {};
      },
    },
    storage: {
      get: async (k) => (host.storage.has(k) ? structuredClone(host.storage.get(k)) : null),
      set: async (k, v) => {
        host.storage.set(k, structuredClone(v));
      },
      delete: async (k) => {
        host.storage.delete(k);
      },
    },
    cues: {
      get: async (title, artist) => host.cues.get(key(title, artist)) || null,
      list: async () => [...host.cues.values()].sort((a, b) => b.updatedAt - a.updatedAt),
      set: async (title, artist, sheet, meta = {}) => {
        const prev = host.cues.get(key(title, artist));
        clock += 1;
        const row = {
          title,
          artistName: artist ?? null,
          albumName: meta.albumName ?? null,
          durationSecs: meta.durationSecs ?? null,
          author: meta.author ?? null,
          version: prev ? prev.version + 1 : 1,
          createdAt: prev ? prev.createdAt : clock,
          updatedAt: clock,
          sheet,
        };
        host.cues.set(key(title, artist), row);
        return row;
      },
      delete: async (title, artist) => host.cues.delete(key(title, artist)),
    },
    playback: {
      getPosition: () => host.position,
      setMarkers: (trackKey, markers) => host.markers.push({ trackKey, markers }),
      onTrackStarted: (handler) => {
        host.trackStarted = handler;
        return () => {};
      },
      // host.trackScrobbled(track): the app counting a play (and handing it
      // over — Settings → Scrobbling has it on). Resolves with the report.
      onTrackScrobbled: (handler) => {
        host.trackScrobbled = handler;
        return () => {};
      },
      // Later outcomes, newest last.
      reportScrobble: (report) => host.scrobbleReports.push(report),
      getCurrentTrack: () => host.current,
      getQueue: () => ({ tracks: host.queue, index: 0 }),
      playTracks: (tracks, startIndex, context) => host.plays.push({ tracks, startIndex, context }),
    },
    library: {
      ...(history
        ? {
            // Newest first, keyset-paged like the app's get_history_plays_page.
            getHistoryPlaysPage: async ({ beforeTs = null, beforeId = null, limit = 20000 } = {}) =>
              host.history
                .filter((p) => beforeTs === null || p.played_at < beforeTs || (p.played_at === beforeTs && beforeId !== null && p.id < beforeId))
                .sort((a, b) => b.played_at - a.played_at || b.id - a.id)
                .slice(0, limit)
                .map((p) => ({ ...p })),
            // The app's import: a play already there at that exact time is skipped.
            recordHistoryPlaysBatch: async (plays) => {
              let imported = 0;
              let skipped = 0;
              for (const p of plays) {
                const k = key(p.track, p.artist);
                if (host.history.some((h) => key(h.display_title, h.display_artist) === k && h.played_at === p.playedAt)) {
                  skipped++;
                  continue;
                }
                host.history.push({ id: host.history.length + 1, played_at: p.playedAt, display_title: p.track, display_artist: p.artist || null });
                imported++;
              }
              return { imported, skipped };
            },
          }
        : {}),
      ...(likes
        ? {
            listLikes: async () => [...host.likeStore.values()].map((l) => ({ ...l })),
            // The app's newer-wins apply: no rating removes an older like.
            applyLikes: async (rows) => {
              host.appliedLikes.push(rows);
              let n = 0;
              for (const r of rows) {
                const k = host.likeKey(r.kind, r.name, r.artistName);
                const have = host.likeStore.get(k);
                if (have && have.updatedAt >= r.updatedAt) continue;
                if (r.liked === 0) {
                  if (have) { host.likeStore.delete(k); n++; }
                  continue;
                }
                if (!have || have.liked !== r.liked) n++;
                host.likeStore.set(k, { kind: r.kind, name: r.name, artistName: r.artistName ?? null, liked: r.liked, updatedAt: r.updatedAt });
              }
              return n;
            },
          }
        : {}),
      ftsTracks: async () => structuredClone(host.libraryTracks),
      // The app's name match, folded like it is: host.owned holds "artist|title".
      findTrack: async ({ title, artist }) => {
        const fold = (s) => String(s).normalize("NFD").replace(/\p{M}/gu, "").toLowerCase().trim();
        host.findTrackCalls.push({ title, artist });
        return host.owned.has(fold(artist) + "|" + fold(title)) ? [{ id: 1, title, artist_name: artist }] : [];
      },
      // The test plays the app: host.likeChanged(change) is a like the user made.
      onLikeChanged: (handler) => {
        host.likeChanged = handler;
        return () => {};
      },
    },
    playlists: {
      list: async () =>
        [...host.playlists.values()].map((p) => ({
          id: p.id,
          name: p.name,
          source: null,
          savedAt: p.id,
          imagePath: null,
          trackCount: p.tracks.length,
          description: p.description ?? null,
          metadata: p.metadata ? structuredClone(p.metadata) : null,
        })),
      save: async (data) => {
        const id = nextPlaylistId++;
        host.playlists.set(id, { id, ...structuredClone(data) });
        return id;
      },
      delete: async (id) => {
        host.playlists.delete(id);
      },
      getTracks: async (id) =>
        (host.playlists.get(id)?.tracks || []).map((t) => ({
          title: t.title,
          artistName: t.artistName ?? null,
          albumName: t.albumName ?? null,
          durationSecs: t.durationSecs ?? null,
          source: t.source ?? null,
          imagePath: null,
        })),
    },
    assistant: {
      onTool: (name, handler) => {
        host.tools[name] = handler;
        return () => {};
      },
    },
    informationTypes: {
      // Cache only, any age — never walks the providers.
      getValue: async (typeId, entity) => {
        host.infoReads.push({ typeId, entity });
        const k = key(entity.name, entity.artistName);
        return host.lyricsCache.has(k) ? { typeId, status: "ok", value: host.lyricsCache.get(k), fetchedAt: 0 } : null;
      },
      fetch: async (typeId, entity, opts = {}) => {
        host.infoFetches.push({ typeId, entity, opts });
        const k = key(entity.name, entity.artistName);
        if (!opts.force && host.lyricsCache.has(k)) {
          return { typeId, status: "ok", source: "cache", value: host.lyricsCache.get(k) };
        }
        const web = host.webLyrics.get(k);
        if (web) host.lyricsCache.set(k, web);
        else host.lyricsCache.delete(k);
        return { typeId, status: web ? "ok" : "not_found", source: "fetch", value: web || null };
      },
      onFetch: (typeId, handler) => {
        host.infoProviders[typeId] = handler;
        return () => {};
      },
      setSectionData: async (typeId, entity, data) => {
        host.sectionData.push({ typeId, entity, data });
      },
    },
    nowPlayingInfo: {
      registerItem: (descriptor) => {
        host.npItems.push(descriptor);
        return () => {};
      },
      onFetch: (id, handler) => {
        host.npHandlers[id] = handler;
        return () => {};
      },
    },
    lyrics: {
      save: async (track, lyrics) => {
        host.lyricsSaves.push({ track, lyrics });
        host.lyricsCache.set(key(track.title, track.artistName), { text: lyrics.text, kind: lyrics.kind });
      },
    },
    collections: {
      requestAdd: async (source) => {
        host.addRequests.push(source);
      },
    },
    ui: {
      setViewData: (id, data) => host.views.push({ id, data }),
      setViewHeader: (id, header) => host.headers.push({ id, header }),
      showNotification: (message, options) => host.notices.push({ message, options }),
      onAction: (id, handler) => {
        host.actions[id] = handler;
        return () => {};
      },
      navigateToView: (id) => host.navigated.push(id),
      navigateToEntity: (kind, ref, opts) => host.entityOpens.push([kind, ref, opts]),
      requestAction: (action, payload) => host.requestedActions.push([action, payload]),
    },
    contextMenu: {
      onAction: (id, handler) => {
        host.menu[id] = handler;
        return () => {};
      },
    },
  };

  // The app's waveform chain: host.waveformLookup(facts) is a local miss
  // before computing, host.waveformShare(facts, rms) one it just computed.
  // Each resolves with what the plugin's handler did.
  host.waveformLookupHandler = null;
  host.waveformShareHandler = null;
  if (waveforms) {
    host.api.waveforms = {
      onLookup: (handler) => {
        host.waveformLookupHandler = handler;
        return () => {
          host.waveformLookupHandler = null;
        };
      },
      onShare: (handler) => {
        host.waveformShareHandler = handler;
        return () => {
          host.waveformShareHandler = null;
        };
      },
    };
  }
  host.waveformLookup = (facts) => Promise.resolve(host.waveformLookupHandler ? host.waveformLookupHandler(facts) : null);
  host.waveformShare = (facts, rms) => Promise.resolve(host.waveformShareHandler ? host.waveformShareHandler(facts, rms) : undefined);

  // What the user is looking at (api.ui.getContext). `uiContext: false` is an
  // app from before it. host.setContext(ctx) changes it and tells the plugin.
  host.context = uiContext || null;
  host.contextHandler = null;
  if (uiContext !== false) {
    host.api.ui.getContext = async () => host.context;
    host.api.ui.onContextChanged = (handler) => {
      host.contextHandler = handler;
      return () => {
        host.contextHandler = null;
      };
    };
  }
  host.setContext = (ctx) => {
    host.context = ctx;
    return Promise.resolve(host.contextHandler ? host.contextHandler(ctx) : undefined);
  };

  // Lyrics and cue-sheet change events (api.lyrics.onChanged /
  // api.cues.onChanged). `changeEvents: false` is an app from before them.
  // host.lyricsChanged(change) / host.cuesChanged(change) play the app.
  host.lyricsChangedHandler = null;
  host.cuesChangedHandler = null;
  if (changeEvents) {
    host.api.lyrics.onChanged = (handler) => {
      host.lyricsChangedHandler = handler;
      return () => {};
    };
    host.api.cues.onChanged = (handler) => {
      host.cuesChangedHandler = handler;
      return () => {};
    };
  }
  host.lyricsChanged = (change) => host.lyricsChangedHandler && host.lyricsChangedHandler(change);
  host.cuesChanged = (change) => host.cuesChangedHandler && host.cuesChangedHandler(change);

  // The listening session's reads: host.playing, host.queueIndex, and
  // host.queueChanged() playing the app's coalesced queue:changed.
  host.playing = false;
  host.queueIndex = 0;
  host.queueChangedHandler = null;
  if (listening) {
    host.api.playback.isPlaying = () => host.playing;
    host.api.playback.getQueue = () => ({ tracks: host.queue, index: host.queueIndex });
    host.api.playback.onQueueChanged = (handler) => {
      host.queueChangedHandler = handler;
      return () => {};
    };
  }
  host.queueChanged = () => host.queueChangedHandler && host.queueChangedHandler();

  if (account) {
    host.api.account = { set: (state) => { host.accountStates.push(JSON.parse(JSON.stringify(state))); } };
  }
  host.lastAccount = () => host.accountStates[host.accountStates.length - 1];

  host.current = current;
  host.lastView =() => host.views[host.views.length - 1].data;
  host.lastHeader = () => host.headers[host.headers.length - 1].header;
  host.lastNotice = () => host.notices[host.notices.length - 1];
  host.addSheet = (title, artist, sheet, extra = {}) => host.api.cues.set(title, artist, sheet, extra);
  host.addPlaylist = (name, tracks, extra = {}) => host.api.playlists.save({ name, tracks, ...extra });
  return host;
}

module.exports = { makeHost };
