// Continue on another device: the private listening session this computer
// keeps on Community (PUT /v1/me/session) for Vibo Mobile to pick up.
const test = require("node:test");
const assert = require("node:assert/strict");
const { loadPlugin } = require("./harness/sandbox");
const { makeHost } = require("./harness/host");

const SIGNED_IN = { token: "vcom_tok", user: { login: "alice" } };

function track(i, extra = {}) {
  return { key: "q:" + i, title: "Song " + i, artist_name: "Artist", album_title: "Album", album_artist_name: null, duration_secs: 200, path: "file:///music/" + i + ".flac", ...extra };
}

async function setup(t, { signedIn = true, queue = [track(0), track(1), track(2)], stored = {} } = {}) {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  const plugin = loadPlugin();
  const host = makeHost({ listening: true, queue, route: (u, init) => (u.pathname === "/v1/me/session" ? { body: init.method === "DELETE" ? { deleted: true } : { updatedAt: 1 } } : undefined) });
  if (signedIn) host.storage.set("session", SIGNED_IN);
  for (const [k, v] of Object.entries(stored)) host.storage.set(k, v);
  await plugin.activate(host.api);
  t.after(() => plugin.deactivate());
  return { plugin, host };
}

const sessionPuts = (host) => host.requests.filter((r) => r.url.endsWith("/v1/me/session") && r.init.method === "PUT").map((r) => JSON.parse(r.init.body));
const flush = () => new Promise((r) => setImmediate(r));

async function settle(t, ms) {
  t.mock.timers.tick(ms);
  for (let i = 0; i < 5; i++) await flush();
}

test("nothing is sent until something plays: the queue restored at launch isn't listening", async (t) => {
  const { host } = await setup(t);
  host.queueChanged(); // the restore
  host.playing = false;
  await settle(t, 10_000);
  assert.equal(sessionPuts(host).length, 0);
});

test("a song starting sends the session once, after the debounce; a pause sends the exact position", async (t) => {
  const { host } = await setup(t);
  host.playing = true;
  host.queueIndex = 1;
  host.trackStarted(track(1));
  host.queueChanged(); // the index moved: one send, not two
  await settle(t, 1000);
  assert.equal(sessionPuts(host).length, 0, "debounced");
  await settle(t, 3000);
  const [first] = sessionPuts(host);
  assert.equal(sessionPuts(host).length, 1);
  assert.equal(first.state, "playing");
  assert.deepEqual([first.index, first.queueIndex, first.queueLength], [1, 1, 3]);
  assert.equal(first.entries[1].title, "Song 1");
  assert.ok(first.deviceId && first.deviceName);
  // No file path ever leaves the machine.
  assert.ok(!JSON.stringify(first).includes("file://"));

  host.position = 133.4;
  host.playing = false;
  await settle(t, 2000); // the pause check
  const paused = sessionPuts(host)[1];
  assert.equal(paused.state, "paused");
  assert.equal(paused.positionSecs, 133.4);
  // The same paused state isn't sent again.
  await settle(t, 6000);
  assert.equal(sessionPuts(host).length, 2);
});

test("only 30 entries each side of the playing one are sent, with its place in the whole queue", async (t) => {
  const queue = Array.from({ length: 200 }, (_, i) => track(i));
  const { host } = await setup(t, { queue });
  host.playing = true;
  host.queueIndex = 100;
  host.trackStarted(track(100));
  await settle(t, 3000);
  const [s] = sessionPuts(host);
  assert.equal(s.entries.length, 61);
  assert.deepEqual([s.index, s.queueIndex, s.queueLength], [30, 100, 200]);
  assert.equal(s.entries[0].title, "Song 70");
  assert.equal(s.entries[60].title, "Song 130");
});

test("a server track names its server once and its item id; the address keeps no scheme", async (t) => {
  const queue = [
    track(0, { path: "subsonic://music.example.com:4533/navi/tr-1" }),
    track(1, { path: "subsonic://music.example.com:4533/navi/tr-2" }),
    track(2, { path: "jellyfin://jf.example.com/abc123", media_type: "video" }),
    track(3, { path: "ytdlp://https%3A%2F%2Fexample.com" }),
  ];
  const { host } = await setup(t, { queue });
  host.playing = true;
  host.trackStarted(queue[0]);
  await settle(t, 3000);
  const [s] = sessionPuts(host);
  assert.deepEqual(s.servers, [
    { ref: "s1", kind: "subsonic", address: "music.example.com:4533/navi" },
    { ref: "s2", kind: "jellyfin", address: "jf.example.com" },
  ]);
  assert.deepEqual(s.entries.map((e) => e.server || null), [{ ref: "s1", itemId: "tr-1" }, { ref: "s1", itemId: "tr-2" }, { ref: "s2", itemId: "abc123" }, null]);
  assert.equal(s.entries[2].mediaType, "video");
  // A plugin's URI is never sent.
  assert.ok(!JSON.stringify(s).includes("ytdlp"));
});

test("clearing the queue forgets this computer's session, naming the device", async (t) => {
  const { host } = await setup(t);
  host.playing = true;
  host.trackStarted(track(0));
  await settle(t, 3000);
  host.queue = [];
  host.queueChanged();
  await settle(t, 3000);
  const del = host.requests.find((r) => r.init.method === "DELETE");
  assert.ok(del, "a DELETE was sent");
  assert.match(del.url, /\/v1\/me\/session\?deviceId=/);
});

test("switched off, or signed out, nothing is sent; switching off forgets what was sent", async (t) => {
  const { host } = await setup(t, { stored: { shareSession: false } });
  host.playing = true;
  host.trackStarted(track(0));
  await settle(t, 5000);
  assert.equal(sessionPuts(host).length, 0);

  await host.actions["toggle-share-session"]({ value: true });
  await settle(t, 100);
  assert.equal(sessionPuts(host).length, 1, "turning it on sends what plays now");
  await host.actions["toggle-share-session"]({ value: false });
  await settle(t, 100);
  assert.ok(host.requests.some((r) => r.init.method === "DELETE"));
  assert.equal(host.storage.get("shareSession"), false);
});

test("signed out, nothing is sent", async (t) => {
  const { host } = await setup(t, { signedIn: false });
  host.playing = true;
  host.trackStarted(track(0));
  await settle(t, 5000);
  assert.equal(sessionPuts(host).length, 0);
});

test("the device id is made once and kept", async (t) => {
  const { host } = await setup(t);
  const id = host.storage.get("deviceId");
  assert.match(id, /^[A-Za-z0-9_-]{8,64}$/);
  host.playing = true;
  host.trackStarted(track(0));
  await settle(t, 3000);
  assert.equal(sessionPuts(host)[0].deviceId, id);
});

test("the other side: a session another device left is handed to the host's Continue card; this device's own isn't", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  const plugin = loadPlugin();
  let stored = null;
  const host = makeHost({ route: (u) => (u.pathname === "/v1/me/session" ? { body: { session: stored } } : undefined) });
  let handler = null;
  host.api.continuity = { onFetch: (h) => ((handler = h), () => {}) };
  host.storage.set("session", SIGNED_IN);
  host.storage.set("deviceId", "this-phone");
  await plugin.activate(host.api);
  t.after(() => plugin.deactivate());
  assert.equal(typeof handler, "function");

  assert.equal(await handler(), null, "none stored");
  stored = { deviceId: "the-mac", deviceName: "Vibo on Mac", entries: [{ title: "Jóga" }], index: 0 };
  assert.equal((await handler()).deviceName, "Vibo on Mac");
  const req = host.requests.find((r) => r.url.endsWith("/v1/me/session"));
  assert.equal(req.init.headers.Authorization, "Bearer vcom_tok");
  stored = { deviceId: "this-phone", deviceName: "Vibo on Android", entries: [{ title: "Jóga" }], index: 0 };
  assert.equal(await handler(), null, "its own session isn't offered back");
});

test("a host that lists onQueueChanged without serving it doesn't break the plugin", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  const plugin = loadPlugin();
  const host = makeHost({ listening: true, queue: [track(0)], route: (u) => (u.pathname === "/v1/me/session" ? { body: { updatedAt: 1 } } : undefined) });
  host.api.playback.onQueueChanged = () => Promise.reject(new Error("NOT_YET_ON_MOBILE: playback.onQueueChanged"));
  host.storage.set("session", SIGNED_IN);
  await plugin.activate(host.api);
  t.after(() => plugin.deactivate());
  await flush();
  host.playing = true;
  host.trackStarted(track(0));
  t.mock.timers.tick(3000);
  for (let i = 0; i < 5; i++) await flush();
  assert.equal(host.requests.filter((r) => r.init.method === "PUT").length, 1, "song changes still publish");
  assert.ok(host.logs.some((l) => /Queue changes aren't reported/.test(l.message)));
});
