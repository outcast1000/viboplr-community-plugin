// The account contract (api.account.set, contributes.account): the plugin
// tells the app who is signed in, so its Accounts list (desktop Settings,
// Vibo Mobile) can show it and run Sign in / Sign out.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { loadPlugin } = require("./harness/sandbox");
const { makeHost } = require("./harness/host");

const manifest = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "manifest.json"), "utf8"));
const ALICE = { login: "alice", avatar_url: "https://avatars.githubusercontent.com/u/1?v=4" };
const ALICE_ACCOUNT = { name: "alice", url: "https://community.viboplr.com/me", avatarUrl: ALICE.avatar_url };
const flush = () => new Promise((r) => setTimeout(r, 0));

async function setup(route, opts = {}) {
  const plugin = loadPlugin();
  const host = makeHost({ route, ...opts });
  if (opts.session) host.storage.set("session", opts.session);
  await plugin.activate(host.api);
  return { plugin, host };
}

test("declares the account with its own Sign in / Sign out actions", async () => {
  assert.deepEqual(manifest.contributes.account, {
    label: "Viboplr Community",
    signInAction: "sign-in",
    signOutAction: "sign-out",
  });
  const { host } = await setup();
  assert.equal(typeof host.actions["sign-in"], "function");
  assert.equal(typeof host.actions["sign-out"], "function");
});

test("reports signed out at activation without a session", async () => {
  const { host } = await setup();
  assert.deepEqual(host.accountStates, [{ state: "signedOut" }]);
});

test("reports the stored user at activation, with picture and page", async () => {
  const { host } = await setup(undefined, { session: { token: "vcom_tok", user: ALICE } });
  assert.deepEqual(host.accountStates, [{ state: "signedIn", user: ALICE_ACCOUNT }]);
});

test("reports the user once signed in", async () => {
  const { host } = await setup((u) => {
    if (u.pathname === "/auth/exchange") return { body: { token: "vcom_tok", user: ALICE } };
    if (u.pathname === "/v1/me/items") return { body: { items: [] } };
    if (u.pathname === "/v1/items/search") return { body: { items: [], hasMore: false } };
  });
  await host.actions["sign-in"]();
  const st = new URL(host.opened[0]).searchParams.get("state");
  await host.deepLink(`viboplr://plugin/community/auth?code=one-time&state=${st}`);
  for (let i = 0; i < 5; i++) await flush();
  assert.deepEqual(host.lastAccount(), { state: "signedIn", user: ALICE_ACCOUNT });
});

test("Sign out reports signed out", async () => {
  const { host } = await setup(
    (u) => (u.pathname === "/v1/tokens/current" ? { body: { revoked: true } } : undefined),
    { session: { token: "vcom_tok", user: ALICE } }
  );
  await host.actions["sign-out"]();
  await flush();
  assert.deepEqual(host.lastAccount(), { state: "signedOut" });
});

test("a session the server refuses (401) is reported expired, keeping the user", async () => {
  const { host } = await setup(
    (u) => (u.pathname === "/v1/items" ? { status: 401, body: { error: "sign in required" } } : undefined),
    { session: { token: "vcom_revoked", user: ALICE } }
  );
  await host.addSheet("Song", "Band", { cues: [{ at: 0, text: "hi" }] }, { durationSecs: 200 });
  await host.menu["publish-cues"]({ kind: "track", title: "Song", artistName: "Band" });
  const last = host.lastAccount();
  assert.equal(last.state, "expired");
  assert.deepEqual(last.user, ALICE_ACCOUNT);
  assert.match(last.message, /sign in again/);
});

test("runs on an app without api.account", async () => {
  const { host } = await setup(undefined, { account: false, session: { token: "vcom_tok", user: ALICE } });
  assert.equal(host.api.account, undefined);
  assert.deepEqual(host.accountStates, []);
});
