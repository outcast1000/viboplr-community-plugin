// The same likes and saved items on every device: one engine over the
// member's private store (PUT /v1/me/saved + GET /v1/me/saved/changes). Likes
// are items of "core/likes", applied with api.library.applyLikes; plugins'
// saved items (api.saved) with api.saved.sync.apply. Newest change wins.
const test = require("node:test");
const assert = require("node:assert/strict");
const { loadPlugin } = require("./harness/sandbox");
const { makeHost } = require("./harness/host");

const SIGNED_IN = { token: "vcom_tok", user: { login: "alice" } };
const NOW = Date.now();
const NOW_S = Math.floor(NOW / 1000);
const FAV = "live-radio/favorites";
const fold = (s) => String(s || "").trim().toLowerCase().normalize("NFD").replace(/\p{M}/gu, "");

// The server, as the real one behaves: newest change kept per (collection,
// key), the key of a "core/likes" item recomputed from its value, `publish`
// honoured only when the item was stored.
function fakeServer() {
  const server = { items: [], puts: [], published: [], failPuts: false };
  let seq = 0;
  const likeKey = (v) => (v.kind === "track" || v.kind === "album" ? `${v.kind}:${fold(v.artistName)}:${fold(v.name)}` : `${v.kind}:${fold(v.name)}`);
  server.put = (i, deviceId) => {
    const key = i.collection === "core/likes" ? likeKey(i.value) : i.key;
    const have = server.items.find((x) => x.collection === i.collection && x.key === key);
    if (have && have.changedAt >= i.changedAt) return false;
    server.items = server.items.filter((x) => x !== have);
    server.items.push({ collection: i.collection, key, value: i.value, changedAt: i.changedAt, deviceId, seq: ++seq });
    return true;
  };
  server.like = (value, changedAt, deviceId = "phone") => server.put({ collection: "core/likes", key: "", value, changedAt }, deviceId);
  server.route = (u, init) => {
    if (u.pathname === "/v1/me/saved" && init.method === "PUT") {
      if (server.failPuts) return { status: 503, body: { error: "down" } };
      const body = JSON.parse(init.body);
      server.puts.push(body);
      let stored = 0;
      let published = 0;
      for (const i of body.items) {
        if (!server.put(i, body.deviceId)) continue;
        stored++;
        if (i.publish) { server.published.push(i.value); published++; }
      }
      return { body: { stored, older: body.items.length - stored, skipped: 0, published } };
    }
    if (u.pathname === "/v1/me/saved/changes") {
      const after = Number(u.searchParams.get("after"));
      const exclude = u.searchParams.get("excludeDevice");
      const rows = server.items.filter((i) => i.seq > after && i.deviceId !== exclude).sort((a, b) => a.seq - b.seq);
      return { body: { items: rows.map(({ deviceId, ...i }) => i), latest: seq, hasMore: false } };
    }
    if (u.pathname === "/v1/likes") return { body: { subject: null, liked: true, rating: "like" } };
    return undefined;
  };
  server.putItems = () => server.puts.flatMap((p) => p.items);
  return server;
}

const flush = async () => {
  for (let i = 0; i < 12; i++) await new Promise((r) => setImmediate(r));
};

async function setup(t, { stored = {}, server = fakeServer(), likes = true, saved = true, localLikes = [], localSaved = [], publicLikes = false } = {}) {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  const plugin = loadPlugin();
  const host = makeHost({ likes, saved, route: server.route });
  host.storage.set("session", SIGNED_IN);
  host.storage.set("deviceId", "mac");
  host.storage.set("syncLikes", publicLikes);
  for (const [k, v] of Object.entries(stored)) host.storage.set(k, v);
  for (const l of localLikes) host.likeStore.set(host.likeKey(l.kind, l.name, l.artistName), l);
  for (const i of localSaved) host.savedStore.set(i.collection + "\n" + i.key, i);
  await plugin.activate(host.api);
  t.after(() => plugin.deactivate());
  await flush();
  return { plugin, host, server };
}

const MERGED = { likesSavedMerged: true, savedMerged: true };

test("the first sync merges both kinds: this device's go up, the others' come down", async (t) => {
  const server = fakeServer();
  server.like({ kind: "album", name: "Homogenic", artistName: "Björk", rating: 1 }, NOW - 900000);
  server.like({ kind: "tag", name: "trip hop", artistName: null, rating: -1 }, NOW - 800000);
  server.put({ collection: FAV, key: "uuid-2", value: { name: "FIP" }, changedAt: NOW - 700000 }, "phone");
  const { host } = await setup(t, {
    server,
    localLikes: [{ kind: "artist", name: "Björk", artistName: null, liked: 1, updatedAt: NOW_S - 500 }],
    localSaved: [{ collection: FAV, key: "uuid-1", value: { name: "Jazz" }, changedAt: NOW - 500 }],
  });
  const sent = server.putItems();
  assert.deepEqual(sent.find((i) => i.collection === "core/likes"), {
    collection: "core/likes", key: "artist:bjork", value: { kind: "artist", name: "Björk", artistName: null, rating: 1 }, changedAt: (NOW_S - 500) * 1000,
  });
  assert.ok(sent.some((i) => i.collection === FAV && i.key === "uuid-1"));
  assert.ok(server.puts.every((p) => p.deviceId === "mac"));
  assert.deepEqual(host.appliedLikes.flat().map((l) => l.name).sort(), ["Homogenic", "trip hop"], "its own like isn't applied back");
  assert.equal([...host.likeStore.values()].find((l) => l.name === "trip hop").liked, -1);
  assert.equal(host.appliedLikes.flat().find((l) => l.name === "Homogenic").updatedAt, Math.floor((NOW - 900000) / 1000), "milliseconds back to seconds");
  assert.deepEqual(host.appliedSaved.flat().map((i) => i.key), ["uuid-2"]);
  assert.equal(host.storage.get("likesSavedMerged"), true);
  assert.equal(host.storage.get("savedMerged"), true);
  assert.equal(host.storage.get("syncCursor"), 3);
});

test("a like made here goes up with its time; one made elsewhere comes in", async (t) => {
  const server = fakeServer();
  const { host } = await setup(t, { server, stored: MERGED });
  await host.likeChanged({ kind: "track", name: "Jóga", artistName: "Björk", albumTitle: "Homogenic", albumArtistName: "Björk", liked: -1, previous: 1 });
  assert.equal(host.storage.get("syncOutbox").length, 1, "waits in the outbox, saved");
  t.mock.timers.tick(3000);
  await flush();
  const item = server.putItems().at(-1);
  assert.equal(item.key, "track:bjork:joga");
  assert.deepEqual(item.value, { kind: "track", name: "Jóga", artistName: "Björk", rating: -1, albumName: "Homogenic", albumArtistName: "Björk" });
  assert.ok(Math.abs(item.changedAt - Date.now()) < 5000);
  assert.equal(item.publish, undefined, "Send my likes is off");
  assert.deepEqual(host.storage.get("syncOutbox"), []);

  server.like({ kind: "track", name: "Hunter", artistName: "Björk", rating: 0 }, NOW + 10);
  const hunter = host.likeKey("track", "Hunter", "Björk");
  host.likeStore.set(hunter, { kind: "track", name: "Hunter", artistName: "Björk", liked: 1, updatedAt: NOW_S - 100 });
  t.mock.timers.tick(5 * 60 * 1000);
  await flush();
  assert.ok(!host.likeStore.has(hunter), "the phone's newer no-rating removed the like");
});

test("with Send my likes on, a like is sent once, published by the server", async (t) => {
  const server = fakeServer();
  const { host } = await setup(t, { server, stored: MERGED, publicLikes: true });
  await host.likeChanged({ kind: "artist", name: "Björk", artistName: null, albumTitle: null, albumArtistName: null, liked: 1, previous: 0 });
  // A tag isn't a Community subject: private only.
  await host.likeChanged({ kind: "tag", name: "dub", artistName: null, albumTitle: null, albumArtistName: null, liked: 1, previous: 0 });
  t.mock.timers.tick(3000);
  await flush();
  assert.equal(host.requests.filter((r) => r.url.endsWith("/v1/likes")).length, 0, "no second request");
  const items = server.putItems();
  assert.equal(items.find((i) => i.value.name === "Björk").publish, true);
  assert.equal(items.find((i) => i.value.name === "dub").publish, undefined);
  assert.deepEqual(server.published.map((v) => v.name), ["Björk"]);
});

test("with the same likes off, Send my likes still sends the public like itself", async (t) => {
  const server = fakeServer();
  const { host } = await setup(t, { server, stored: { ...MERGED, sameLikes: false }, publicLikes: true });
  await host.likeChanged({ kind: "artist", name: "Björk", artistName: null, albumTitle: null, albumArtistName: null, liked: 1, previous: 0 });
  await flush();
  assert.equal(host.requests.filter((r) => r.url.endsWith("/v1/likes")).length, 1);
  assert.deepEqual(server.putItems().filter((i) => i.collection === "core/likes"), []);
});

test("a saved item changed here goes up, a removal as null; one changed elsewhere comes in", async (t) => {
  const server = fakeServer();
  const { host } = await setup(t, { server, stored: MERGED });
  host.savedChanged({ collection: FAV, key: "uuid-1", value: { name: "Jazz" }, changedAt: NOW });
  host.savedChanged({ collection: FAV, key: "uuid-1", value: null, changedAt: NOW + 1 });
  assert.equal(host.storage.get("syncOutbox").length, 1, "the latest change of an item is the one kept");
  t.mock.timers.tick(3000);
  await flush();
  assert.deepEqual(server.putItems().at(-1), { collection: FAV, key: "uuid-1", value: null, changedAt: NOW + 1 });
  server.put({ collection: FAV, key: "uuid-9", value: { name: "Radio 9" }, changedAt: NOW + 5 }, "phone");
  t.mock.timers.tick(5 * 60 * 1000);
  await flush();
  assert.ok(host.savedStore.has(FAV + "\nuuid-9"));
  assert.equal(host.appliedLikes.length, 0, "a saved item is never applied as a like");
});

test("nothing comes in over a change here that can't be sent yet", async (t) => {
  const server = fakeServer();
  server.failPuts = true;
  server.like({ kind: "track", name: "Jóga", artistName: "Björk", rating: 1 }, NOW - 50000);
  server.put({ collection: FAV, key: "uuid-1", value: { name: "Jazz" }, changedAt: NOW - 50 }, "phone");
  const outbox = [
    { collection: "core/likes", key: "track:bjork:joga", value: { kind: "track", name: "Jóga", artistName: "Björk", rating: 0 }, changedAt: NOW - 20000 },
    { collection: FAV, key: "uuid-1", value: null, changedAt: NOW - 20 },
  ];
  const { host } = await setup(t, { server, stored: { ...MERGED, syncOutbox: outbox } });
  assert.deepEqual(host.appliedLikes, [], "the old like must not come back over the removal waiting here");
  assert.deepEqual(host.appliedSaved, []);
  assert.equal(host.storage.get("syncOutbox").length, 2);
  assert.match(JSON.stringify(host.lastView()), /trying again in a few minutes/);
});

test("likes waiting from the ratings era go the new way", async (t) => {
  const server = fakeServer();
  const old = [{ kind: "track", name: "Jóga", artistName: "Björk", rating: 1, changedAt: NOW_S - 30 }];
  await setup(t, { server, stored: { ...MERGED, likesOutbox: old } });
  const sent = server.putItems().find((i) => i.collection === "core/likes");
  assert.deepEqual(sent.value, { kind: "track", name: "Jóga", artistName: "Björk", rating: 1 });
  assert.equal(sent.changedAt, (NOW_S - 30) * 1000);
});

test("a device merged in the ratings era merges its likes once more into the new store", async (t) => {
  const server = fakeServer();
  await setup(t, {
    server,
    stored: { likesMerged: true, savedMerged: true },
    localLikes: [{ kind: "artist", name: "Björk", artistName: null, liked: 1, updatedAt: NOW_S - 500 }],
  });
  assert.ok(server.putItems().some((i) => i.key === "artist:bjork"));
});

test("each kind switches off on its own, forgets what waited, and merges again when back on", async (t) => {
  const server = fakeServer();
  const { host } = await setup(t, { server, stored: MERGED });
  await host.actions["toggle-same-likes"]({ value: false });
  assert.equal(host.storage.get("sameLikes"), false);
  assert.equal(host.storage.get("likesSavedMerged"), false);
  await host.likeChanged({ kind: "tag", name: "dub", artistName: null, albumTitle: null, albumArtistName: null, liked: 1, previous: 0 });
  host.savedChanged({ collection: FAV, key: "uuid-1", value: { name: "Jazz" }, changedAt: NOW });
  assert.deepEqual(host.storage.get("syncOutbox").map((e) => e.collection), [FAV], "likes off records no like; saved items still go");
  server.like({ kind: "artist", name: "Massive Attack", artistName: null, rating: 1 }, NOW + 5);
  t.mock.timers.tick(5 * 60 * 1000);
  await flush();
  assert.deepEqual(host.appliedLikes, [], "nor applies one");
  host.likeStore.set(host.likeKey("tag", "dub"), { kind: "tag", name: "dub", artistName: null, liked: 1, updatedAt: NOW_S });
  await host.actions["toggle-same-likes"]({ value: true });
  await flush();
  assert.ok(server.putItems().some((i) => i.key === "tag:dub"), "the merge sends what changed while off");
  assert.ok(host.appliedLikes.flat().some((l) => l.name === "Massive Attack"), "and reads the feed again from the start");
});

test("an app without the like or saved APIs shows what it can and sends nothing", async (t) => {
  const server = fakeServer();
  const { host } = await setup(t, { server, likes: false, saved: false });
  assert.equal(server.puts.length, 0);
  assert.doesNotMatch(JSON.stringify(host.lastView() || {}), /Same saved items/);
});

// The panel splits what stays between your own devices from what others see.
test("settings: the same likes and saved items sit under Between my devices, Send my likes under Shared with everyone", async (t) => {
  const { host } = await setup(t);
  const view = host.lastView();
  const sections = [];
  (function walk(n) {
    if (!n || typeof n !== "object") return;
    if (n.type === "section") sections.push(n);
    (n.children || []).forEach(walk);
  })(view);
  const labels = (title) => {
    const s = sections.find((x) => x.title === title);
    return s ? s.children.filter((c) => c.type === "settings-row").map((r) => r.label) : [];
  };
  assert.deepEqual(sections.map((s) => s.title).slice(0, 2), ["Account", "Between my devices · only you see this"]);
  assert.ok(labels("Between my devices · only you see this").includes("Same likes on all my devices"));
  assert.ok(labels("Between my devices · only you see this").includes("Same saved items on all my devices"));
  assert.ok(labels("Shared with everyone").includes("Send my likes to Community"));
});

test("a like queued to be published goes up private only once Send my likes is off", async (t) => {
  const server = fakeServer();
  server.failPuts = true;
  const { host } = await setup(t, { server, stored: MERGED, publicLikes: true });
  await host.likeChanged({ kind: "artist", name: "Björk", artistName: null, albumTitle: null, albumArtistName: null, liked: 1, previous: 0 });
  t.mock.timers.tick(3000);
  await flush();
  assert.equal(host.storage.get("syncOutbox")[0].publish, true, "waits to be published");
  await host.actions["toggle-sync-likes"]({ value: false });
  server.failPuts = false;
  t.mock.timers.tick(5 * 60 * 1000);
  await flush();
  const sent = server.putItems().find((i) => i.value && i.value.name === "Björk");
  assert.ok(sent, "still kept privately");
  assert.equal(sent.publish, undefined);
  assert.deepEqual(server.published, []);
});

test("a kind switched off and on while its first merge runs merges again next time", async (t) => {
  const server = fakeServer();
  let release;
  const gate = new Promise((r) => (release = r));
  const route = server.route;
  server.route = (u, init) => (u.pathname === "/v1/me/saved/changes" ? gate.then(() => route(u, init)) : route(u, init));
  const { host } = await setup(t, { server, stored: { likesSavedMerged: true } });
  await host.actions["toggle-same-saved"]({ value: false });
  await host.actions["toggle-same-saved"]({ value: true });
  release();
  await flush();
  t.mock.timers.tick(3000);
  await flush();
  assert.notEqual(host.storage.get("savedMerged"), true, "the merge that ran across the switch doesn't count");
});

test("the old likes outbox stays until the new outbox holds its likes", async (t) => {
  const old = [{ kind: "track", name: "Jóga", artistName: "Björk", rating: 0, changedAt: NOW_S - 30 }];
  const plugin = loadPlugin();
  const server = fakeServer();
  server.failPuts = true;
  const host = makeHost({ likes: true, saved: true, route: server.route });
  for (const [k, v] of Object.entries({ session: SIGNED_IN, deviceId: "mac", ...MERGED, likesOutbox: old })) host.storage.set(k, v);
  const set = host.api.storage.set;
  host.api.storage.set = (k, v) => (k === "syncOutbox" ? Promise.reject(new Error("disk full")) : set(k, v));
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  await plugin.activate(host.api);
  t.after(() => plugin.deactivate());
  await flush();
  assert.deepEqual(host.storage.get("likesOutbox"), old, "the no-rating waiting there isn't lost");
});
