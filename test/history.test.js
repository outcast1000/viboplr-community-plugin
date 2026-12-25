// A shared history: each device adds the plays the member's other devices
// sent to its own history (GET /v1/me/plays/feed), and "Merge past plays"
// sends this device's past and brings in the others' (POST /v1/me/plays/import).
const test = require("node:test");
const assert = require("node:assert/strict");
const { loadPlugin } = require("./harness/sandbox");
const { makeHost } = require("./harness/host");

const SIGNED_IN = { token: "vcom_tok", user: { login: "alice" } };
const NOW = Math.floor(Date.now() / 1000);

// The server's plays: { id, playedAt, title, artistName, deviceId }, and the
// imports it was sent.
function fakeServer() {
  const server = { plays: [], imports: [], feedReads: [] };
  server.add = (title, playedAt, deviceId = "phone") => {
    server.plays.push({ id: server.plays.length + 1, playedAt, title, artistName: "Björk", deviceId });
  };
  server.route = (u, init) => {
    if (u.pathname === "/v1/me/plays/feed") {
      const after = Number(u.searchParams.get("after"));
      const limit = Number(u.searchParams.get("limit"));
      const exclude = u.searchParams.get("excludeDevice");
      server.feedReads.push({ after, limit });
      const rows = server.plays.filter((p) => p.id > after && p.deviceId !== exclude);
      const latest = server.plays.length ? server.plays[server.plays.length - 1].id : 0;
      return {
        body: {
          plays: rows.slice(0, limit).map(({ id, playedAt, title, artistName }) => ({ id, playedAt, title, artistName })),
          latest,
          hasMore: rows.length > limit,
        },
      };
    }
    if (u.pathname === "/v1/me/plays/import") {
      const body = JSON.parse(init.body);
      server.imports.push(body);
      for (const p of body.plays) server.add(p.title, p.playedAt, body.deviceId);
      return { body: { accepted: body.plays.length, already: 0, skipped: 0 } };
    }
    return undefined;
  };
  return server;
}

const flush = async () => {
  for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r));
};

async function setup(t, { stored = {}, history = true, server = fakeServer() } = {}) {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  const plugin = loadPlugin();
  const host = makeHost({ history, route: server.route });
  host.storage.set("session", SIGNED_IN);
  host.storage.set("deviceId", "mac");
  for (const [k, v] of Object.entries(stored)) host.storage.set(k, v);
  await plugin.activate(host.api);
  t.after(() => plugin.deactivate());
  await flush();
  return { plugin, host, server };
}

const titles = (host) => host.history.map((p) => p.display_title).sort();

test("following starts at the newest play: the past is left to the merge button", async (t) => {
  const server = fakeServer();
  server.add("Jóga", NOW - 9000);
  server.add("Hunter", NOW - 8000);
  const { host } = await setup(t, { server });
  assert.deepEqual(host.history, []);
  assert.equal(host.storage.get("playsCursor"), 2);
});

test("the other devices' plays come into the history, a play it already has stays single", async (t) => {
  const server = fakeServer();
  const { host } = await setup(t, { server, stored: { playsCursor: 0 } });
  // A play from before devices were named, which is this Mac's own: the
  // history stamped it when it counted, two minutes after it started.
  host.history.push({ id: 1, played_at: NOW - 3000 + 120, display_title: "Joga", display_artist: "bjork" });
  server.add("Jóga", NOW - 3000, null);
  server.add("Hunter", NOW - 2000);
  server.add("Bachelorette", NOW - 1000, "mac"); // its own: the feed leaves it out
  t.mock.timers.tick(5 * 60 * 1000);
  await flush();
  assert.deepEqual(titles(host), ["Hunter", "Joga"]);
  assert.equal(host.history.find((p) => p.display_title === "Hunter").played_at, NOW - 2000);
  assert.equal(host.storage.get("playsCursor"), 2, "read up to the last play it was given");

  // The next pull reads on from there.
  server.add("Isobel", NOW - 500);
  t.mock.timers.tick(5 * 60 * 1000);
  await flush();
  assert.deepEqual(titles(host), ["Hunter", "Isobel", "Joga"]);
  assert.equal(server.feedReads[server.feedReads.length - 1].after, 2);
});

test("a deleted history on Community is read again from the start", async (t) => {
  const server = fakeServer();
  server.add("Hunter", NOW - 100);
  const { host } = await setup(t, { server, stored: { playsCursor: 40 } });
  assert.deepEqual(titles(host), ["Hunter"]);
  assert.equal(host.storage.get("playsCursor"), 1);
});

test("switched off, nothing is brought in, and the choice is kept", async (t) => {
  const server = fakeServer();
  const { host } = await setup(t, { server, stored: { playsCursor: 0 } });
  await host.actions["toggle-pull-plays"]({ value: false });
  assert.equal(host.storage.get("pullPlays"), false);
  server.add("Hunter", NOW - 100);
  const reads = server.feedReads.length;
  t.mock.timers.tick(15 * 60 * 1000);
  await flush();
  assert.equal(server.feedReads.length, reads);
  assert.deepEqual(host.history, []);
});

test("Merge past plays sends this history and brings in the others' past", async (t) => {
  const server = fakeServer();
  server.add("Hunter", NOW - 400 * 86400); // the phone's, a year and more ago
  const { host } = await setup(t, { server });
  assert.equal(host.storage.get("playsCursor"), 1, "following started at the newest");
  for (let i = 0; i < 1203; i++) host.history.push({ id: i + 1, played_at: NOW - 1_000_000 + i * 600, display_title: "Song " + i, display_artist: "Björk" });
  host.history.push({ id: 2000, played_at: NOW - 50, display_title: "No artist", display_artist: null });
  await host.actions["merge-past-plays"]();
  await flush();
  assert.deepEqual(
    server.imports.map((b) => b.plays.length),
    [500, 500, 203],
    "in batches of the server's maximum; a play without an artist can't go"
  );
  assert.ok(server.imports.every((b) => b.deviceId === "mac"));
  assert.ok(host.history.some((p) => p.display_title === "Hunter"), "the phone's old play came in");
  assert.equal(host.history.length, 1205, "its own merged plays didn't come back");
  assert.equal(host.storage.get("playsCursor"), 1, "following goes on after the last play read");
  const merged = host.storage.get("historyMerged");
  assert.deepEqual({ sent: merged.sent, already: merged.already, received: merged.received }, { sent: 1203, already: 0, received: 1 });
  assert.match(JSON.stringify(host.lastView()), /brought in 1 play/);
});

test("an app without the history API hides the rows and asks nothing", async (t) => {
  const server = fakeServer();
  const { host } = await setup(t, { server, history: false });
  assert.equal(server.feedReads.length, 0);
  const view = JSON.stringify(host.lastView());
  assert.ok(!view.includes("Bring in plays") && !view.includes("Merge past plays"));
  assert.doesNotMatch(view, /needs a newer Viboplr/);
});
