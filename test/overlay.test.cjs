const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const { once } = require("node:events");
const fs = require("node:fs/promises");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");
const vm = require("node:vm");

const root = path.resolve(__dirname, "..");

test("overlay API projects the saved board and follows live quest and ranking changes", async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "quest-board-test-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  await fs.cp(path.join(root, "dist"), path.join(dir, "dist"), { recursive: true });
  const stateFile = path.join(dir, "state.json");
  const users = ["bob", "alice", "carol", "dan", "eve", "frank"];
  const initial = {
    quests: [],
    leaderboard: Object.fromEntries(users.map((user) => [user, 1])),
    seenChatters: users,
    events: ["older event"],
  };
  await fs.writeFile(stateFile, JSON.stringify(initial, null, 2));

  const listener = net.createServer().listen(0, "127.0.0.1");
  await once(listener, "listening");
  const { port } = listener.address();
  await new Promise((resolve) => listener.close(resolve));
  const child = spawn(process.execPath, [path.join(dir, "dist", "server.js")], {
    env: {
      ...process.env,
      NODE_PATH: path.join(root, "node_modules"),
      PORT: String(port),
      TWITCH_BOT_USERNAME: "",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const exited = once(child, "exit");
  t.after(async () => {
    child.kill();
    await exited;
  });
  await Promise.race([
    once(child.stdout, "data"),
    exited.then(([code]) => assert.fail(`Server exited during startup (${code})`)),
  ]);

  async function request(route, body) {
    const res = await fetch(`http://127.0.0.1:${port}${route}`, body && {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    assert.equal(res.status, 200);
    return res.json();
  }

  const before = await request("/api/overlay");
  assert.deepEqual(before, { quest: null, leaderboard: Object.entries(initial.leaderboard).slice(0, 5) });
  assert.deepEqual(await request("/api/state"), initial);
  await request("/api/quests/start", { type: "chat-race", goal: 2 });
  assert.deepEqual(await request("/api/overlay"), {
    quest: { title: "Chat Race", goal: 2, progress: 0, participantCount: 0 },
    leaderboard: before.leaderboard,
  });
  await request("/api/test/chat", { username: "Frank", message: "hello" });
  assert.deepEqual(await request("/api/overlay"), {
    quest: { title: "Chat Race", goal: 2, progress: 1, participantCount: 1 },
    leaderboard: [["frank", 2], ...before.leaderboard.slice(0, 4)],
  });

  const completed = await request("/api/test/chat", { username: "FRANK", message: "again" });
  assert.equal(completed.reply, "Quest complete! Chat Race finished by 1 players.");
  assert.deepEqual(completed.state.quests[0].participants, ["frank"]);
  assert.equal(completed.state.quests[0].status, "completed");
  assert.match(completed.state.events[0], /Quest completed: Chat Race/);
  assert.deepEqual(JSON.parse(await fs.readFile(stateFile, "utf8")), completed.state);
  assert.deepEqual(await request("/api/overlay"), {
    quest: null,
    leaderboard: [["frank", 3], ...before.leaderboard.slice(0, 4)],
  });
  await request("/api/quests/reset", {});
  assert.deepEqual(await request("/api/overlay"), { quest: null, leaderboard: [] });
});

test("overlay only updates its markup when the displayed snapshot changes", async () => {
  const html = await fs.readFile(path.join(root, "public", "overlay.html"), "utf8");
  const script = html.match(/<script>([\s\S]*?)<\/script>/)[1];
  const writes = [];
  let tick;
  let snapshot = { quest: null, leaderboard: [] };
  vm.runInNewContext(script, {
    fetch: async (route) => {
      assert.equal(route, "/api/overlay");
      return { ok: true, text: async () => JSON.stringify(snapshot) };
    },
    document: {
      getElementById: (id) => ({ set innerHTML(value) { writes.push([id, value]); } }),
    },
    setInterval: (fn) => { tick = fn; },
  });
  await new Promise(setImmediate);
  assert.equal(writes.length, 2);
  await tick();
  assert.equal(writes.length, 2);
  snapshot = {
    quest: { title: "Chat Race", goal: 2, progress: 1, participantCount: 1 },
    leaderboard: [["frank", 2]],
  };
  await tick();
  assert.equal(writes.length, 4);
  assert.match(writes[2][1], /1 \/ 2 — 1 players/);
  assert.match(writes[3][1], /1\. frank — 2/);
});
