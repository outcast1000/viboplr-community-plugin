// The same likes on every device: this device's likes go to the member's
// private ratings (PUT /v1/me/ratings), the other devices' come back from its
// feed and are applied (api.library.applyLikes), newest change winning.
const test = require("node:test");
const assert = require("node:assert/strict");
const { loadPlugin } = require("./harness/sandbox");
const { makeHost } = require("./harness/host");

const SIGNED_IN = { token: "vcom_tok", user: { login: "alice" } };
const NOW = Math.floor(Date.now() / 1000);

// The server: { seq, kind, name, artistName, rating, changedAt, deviceId },
// newest change kept per thing, as the real one does.
function fakeServer() {
  const server = { ratings: [], puts: [], failPuts: false };
  const keyOf = (r) => r.kind + "|" + String(r.name).toLowerCase().normalize("NFD").replace(/\p{M}/gu, "") + "|" + String(r.artistName || "").toLowerCase().normalize("NFD").replace(/\p{M}/gu, "");
  let seq = 0;
  server.put = (r, deviceId) => {
    const have = server.ratings.find((x) => keyOf(x) === keyOf(r));
    if (have && have.changedAt >= r.changedAt) return;
    server.ratings = server.ratings.filter((x) => x !== have);
    server.ratings.push({ ...r, deviceId, seq: ++seq });
  };
  server.route = (u, init) => {
    if (u.pathname === "/v1/me/ratings" && init.method === "PUT") {
      if (server.failPuts) return { status: 503, body: { error: "down" } };
      const body = JSON.parse(init.body);
      server.puts.push(body);
      for (const r of body.ratings) server.put(r, body.deviceId);
      return { body: { stored: body.ratings.length, older: 0, skipped: 0 } };
    }
    if (u.pathname === "/v1/me/ratings/changes") {
      const after = Number(u.searchParams.get("after"));
      const exclude = u.searchParams.get("excludeDevice");
      const rows = server.ratings.filter((r) => r.seq > after && r.deviceId !== exclude).sort((a, b) => a.seq - b.seq);
      return { body: { ratings: rows.map(({ deviceId, ...r }) => r), latest: seq, hasMore: false } };
    }
    return undefined;
  };
  return server;
}

const flush = async () => {
  for (let i = 0; i < 12; i++) await new Promise((r) => setImmediate(r));
};

async function setup(t, { stored = {}, likes = true, server = fakeServer(), local = [] } = {}) {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  const plugin = loadPlugin();
  const host = makeHost({ likes, route: server.route });
  host.storage.set("session", SIGNED_IN);
  host.storage.set("deviceId", "mac");
  host.storage.set("syncLikes", false); // the public likes are another test's
  for (const [k, v] of Object.entries(stored)) host.storage.set(k, v);
  for (const l of local) host.likeStore.set(host.likeKey(l.kind, l.name, l.artistName), l);
  await plugin.activate(host.api);
  t.after(() => plugin.deactivate());
  await flush();
  return { plugin, host, server };
}

test("the first sync merges: this device's likes go up, the others' come down", async (t) => {
  const server = fakeServer();
  server.put({ kind: "album", name: "Homogenic", artistName: "Björk", rating: 1, changedAt: NOW - 900 }, "phone");
  server.put({ kind: "tag", name: "trip hop", artistName: null, rating: -1, changedAt: NOW - 800 }, "phone");
  const { host } = await setup(t, {
    server,
    local: [{ kind: "artist", name: "Björk", artistName: null, liked: 1, updatedAt: NOW - 500 }],
  });
  assert.deepEqual(server.puts[0].ratings, [{ kind: "artist", name: "Björk", artistName: null, rating: 1, changedAt: NOW - 500 }]);
  assert.equal(server.puts[0].deviceId, "mac");
  const applied = host.appliedLikes.flat().map((l) => l.name).sort();
  assert.deepEqual(applied, ["Homogenic", "trip hop"], "its own like isn't applied back");
  assert.equal([...host.likeStore.values()].find((l) => l.name === "trip hop").liked, -1);
  assert.equal(host.storage.get("likesMerged"), true);
  assert.equal(host.storage.get("likesCursor"), 2, "read up to the last change it was given");
});

test("a like made here goes up with its time; a like made elsewhere comes in", async (t) => {
  const server = fakeServer();
  const { host } = await setup(t, { server, stored: { likesMerged: true, likesCursor: 0 } });
  await host.likeChanged({ kind: "track", name: "Jóga", artistName: "Björk", albumTitle: null, albumArtistName: null, liked: -1, previous: 1 });
  assert.equal(host.storage.get("likesOutbox").length, 1, "waits in the outbox, saved");
  t.mock.timers.tick(3000);
  await flush();
  const put = server.puts.at(-1);
  assert.equal(put.ratings[0].rating, -1);
  assert.ok(Math.abs(put.ratings[0].changedAt - NOW) <= 2);
  assert.deepEqual(host.storage.get("likesOutbox"), []);

  server.put({ kind: "track", name: "Hunter", artistName: "Björk", rating: 0, changedAt: NOW - 10 }, "phone");
  const hunter = host.likeKey("track", "Hunter", "Björk");
  host.likeStore.set(hunter, { kind: "track", name: "Hunter", artistName: "Björk", liked: 1, updatedAt: NOW - 100 });
  t.mock.timers.tick(5 * 60 * 1000);
  await flush();
  assert.ok(!host.likeStore.has(hunter), "the phone's newer no-rating removed the like");
});

test("nothing is pulled while a change here can't be sent", async (t) => {
  const server = fakeServer();
  server.failPuts = true;
  server.put({ kind: "track", name: "Jóga", artistName: "Björk", rating: 1, changedAt: NOW - 50 }, "phone");
  const outbox = [{ kind: "track", name: "Jóga", artistName: "Björk", rating: 0, changedAt: NOW - 20 }];
  const { host } = await setup(t, { server, stored: { likesMerged: true, likesOutbox: outbox } });
  assert.deepEqual(host.appliedLikes, [], "the old like must not come back over the removal waiting here");
  assert.equal(host.storage.get("likesOutbox").length, 1);
  assert.match(JSON.stringify(host.lastView()), /trying again in a few minutes/);
});

test("switched off, it forgets what waited and merges again when back on", async (t) => {
  const server = fakeServer();
  const { host } = await setup(t, { server, stored: { likesMerged: true } });
  await host.actions["toggle-same-likes"]({ value: false });
  assert.equal(host.storage.get("sameLikes"), false);
  assert.equal(host.storage.get("likesMerged"), false);
  await host.likeChanged({ kind: "tag", name: "dub", artistName: null, albumTitle: null, albumArtistName: null, liked: 1, previous: 0 });
  assert.deepEqual(host.storage.get("likesOutbox"), [], "off records nothing");
  host.likeStore.set(host.likeKey("tag", "dub"), { kind: "tag", name: "dub", artistName: null, liked: 1, updatedAt: NOW });
  await host.actions["toggle-same-likes"]({ value: true });
  await flush();
  assert.ok(server.puts.at(-1).ratings.some((r) => r.name === "dub"), "the merge sends what changed while off");
});

test("an app without the like APIs says so and asks nothing", async (t) => {
  const server = fakeServer();
  await setup(t, { server, likes: false });
  assert.equal(server.puts.length, 0);
});
