// The same saved items on every device: what plugins save through the host
// (api.saved) goes to the member's private store (PUT /v1/me/saved), the other
// devices' changes come back from its feed and are applied
// (api.saved.sync.apply), newest change winning; a removal is value null.
const test = require("node:test");
const assert = require("node:assert/strict");
const { loadPlugin } = require("./harness/sandbox");
const { makeHost } = require("./harness/host");

const SIGNED_IN = { token: "vcom_tok", user: { login: "alice" } };
const NOW = Date.now();
const FAV = "live-radio/favorites";

// The server: newest change kept per (collection, key), as the real one does.
function fakeServer() {
  const server = { items: [], puts: [], failPuts: false };
  let seq = 0;
  server.put = (i, deviceId) => {
    const have = server.items.find((x) => x.collection === i.collection && x.key === i.key);
    if (have && have.changedAt >= i.changedAt) return false;
    server.items = server.items.filter((x) => x !== have);
    server.items.push({ ...i, deviceId, seq: ++seq });
    return true;
  };
  server.route = (u, init) => {
    if (u.pathname === "/v1/me/saved" && init.method === "PUT") {
      if (server.failPuts) return { status: 503, body: { error: "down" } };
      const body = JSON.parse(init.body);
      server.puts.push(body);
      let stored = 0;
      for (const i of body.items) if (server.put(i, body.deviceId)) stored++;
      return { body: { stored, older: body.items.length - stored, skipped: 0 } };
    }
    if (u.pathname === "/v1/me/saved/changes") {
      const after = Number(u.searchParams.get("after"));
      const exclude = u.searchParams.get("excludeDevice");
      const rows = server.items.filter((i) => i.seq > after && i.deviceId !== exclude).sort((a, b) => a.seq - b.seq);
      return { body: { items: rows.map(({ deviceId, ...i }) => i), latest: seq, hasMore: false } };
    }
    return undefined;
  };
  return server;
}

const flush = async () => {
  for (let i = 0; i < 12; i++) await new Promise((r) => setImmediate(r));
};

async function setup(t, { stored = {}, server = fakeServer(), local = [], saved = true } = {}) {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  const plugin = loadPlugin();
  const host = makeHost({ saved, route: server.route });
  host.storage.set("session", SIGNED_IN);
  host.storage.set("deviceId", "mac");
  host.storage.set("syncLikes", false);
  host.storage.set("sameLikes", false); // the likes are another test's
  for (const [k, v] of Object.entries(stored)) host.storage.set(k, v);
  for (const i of local) host.savedStore.set(i.collection + "\n" + i.key, i);
  await plugin.activate(host.api);
  t.after(() => plugin.deactivate());
  await flush();
  return { plugin, host, server };
}

test("the first sync merges: this device's items go up, the others' come down", async (t) => {
  const server = fakeServer();
  server.put({ collection: FAV, key: "uuid-2", value: { name: "FIP" }, changedAt: NOW - 900 }, "phone");
  const { host } = await setup(t, {
    server,
    local: [{ collection: FAV, key: "uuid-1", value: { name: "Jazz" }, changedAt: NOW - 500 }],
  });
  assert.deepEqual(server.puts[0].items, [{ collection: FAV, key: "uuid-1", value: { name: "Jazz" }, changedAt: NOW - 500 }]);
  assert.equal(server.puts[0].deviceId, "mac");
  assert.deepEqual(host.appliedSaved.flat().map((i) => i.key), ["uuid-2"], "its own item isn't applied back");
  assert.ok(host.savedStore.has(FAV + "\nuuid-2"));
  assert.equal(host.storage.get("savedMerged"), true);
  assert.equal(host.storage.get("savedCursor"), 1, "read up to the last change it was given");
});

test("a change made here goes up, a removal as null; one made elsewhere comes in", async (t) => {
  const server = fakeServer();
  const { host } = await setup(t, { server, stored: { savedMerged: true } });
  host.savedChanged({ collection: FAV, key: "uuid-1", value: { name: "Jazz" }, changedAt: NOW });
  host.savedChanged({ collection: FAV, key: "uuid-1", value: null, changedAt: NOW + 1 });
  assert.equal(host.storage.get("savedOutbox").length, 1, "the latest change of an item is the one kept");
  t.mock.timers.tick(3000);
  await flush();
  assert.deepEqual(server.puts.at(-1).items, [{ collection: FAV, key: "uuid-1", value: null, changedAt: NOW + 1 }]);
  assert.deepEqual(host.storage.get("savedOutbox"), []);

  server.put({ collection: FAV, key: "uuid-9", value: { name: "Radio 9" }, changedAt: NOW + 5 }, "phone");
  t.mock.timers.tick(5 * 60 * 1000);
  await flush();
  assert.ok(host.savedStore.has(FAV + "\nuuid-9"));
});

test("nothing comes in over a change here that can't be sent yet", async (t) => {
  const server = fakeServer();
  server.failPuts = true;
  server.put({ collection: FAV, key: "uuid-1", value: { name: "Jazz" }, changedAt: NOW - 50 }, "phone");
  const outbox = [{ collection: FAV, key: "uuid-1", value: null, changedAt: NOW - 20 }];
  const { host } = await setup(t, { server, stored: { savedMerged: true, savedOutbox: outbox } });
  assert.deepEqual(host.appliedSaved, [], "the old favorite must not come back over the removal waiting here");
  assert.equal(host.storage.get("savedOutbox").length, 1);
});

test("switched off, it forgets what waited and merges again when back on", async (t) => {
  const server = fakeServer();
  const { host } = await setup(t, { server, stored: { savedMerged: true } });
  await host.actions["toggle-same-saved"]({ value: false });
  assert.equal(host.storage.get("sameSaved"), false);
  assert.equal(host.storage.get("savedMerged"), false);
  host.savedChanged({ collection: FAV, key: "uuid-1", value: { name: "Jazz" }, changedAt: NOW });
  assert.deepEqual(host.storage.get("savedOutbox"), [], "off records nothing");
  host.savedStore.set(FAV + "\nuuid-1", { collection: FAV, key: "uuid-1", value: { name: "Jazz" }, changedAt: NOW });
  await host.actions["toggle-same-saved"]({ value: true });
  await flush();
  assert.ok(server.items.some((i) => i.key === "uuid-1"), "merged when back on");
});

test("an app without saved items shows no switch and sends nothing", async (t) => {
  const server = fakeServer();
  const { host } = await setup(t, { server, saved: false });
  assert.equal(server.puts.length, 0);
  assert.doesNotMatch(JSON.stringify(host.lastView() || {}), /Same saved items/);
});
